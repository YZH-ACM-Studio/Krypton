import { parseProblemKind } from '@hydrooj/common';
import type { ProblemKind } from '@hydrooj/common';
import type { DocxBlock } from '@/lib/docx';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse } from '@/lib/error-presenter';
import type { MdBlock, MdInline } from '@/lib/markdown-blocks';
import { markdownBlocks } from '@/lib/markdown-blocks';

const PAPER_TYPES = ['homework', 'exam', 'acm', 'oi', 'practice'] as const;
const PAPER_KEYS = ['title', 'type', 'answers', 'grouped', 'sections'] as const;
const SECTION_KEYS = ['kind', 'heading', 'drawNote', 'items'] as const;
const ITEM_KEYS = ['label', 'pid', 'title', 'score', 'kind', 'statement', 'options', 'answer'] as const;
const ANSWER_MARK = '\uFF1A';
const WRITING_LINE_COUNT = 3;
const NO_STANDARD_ANSWER = new Set<ProblemKind>(['programming', 'program_fill', 'function', 'subjective']);
// handler/after injects this count on every templated body for PRIV_EDIT_SYSTEM, including JSON.
const INJECTED_BODY_FIELD = 'pendingBindingRequests';
// MarkdownView picks a language pack in this order, then the first key. Empty text does not count.
const STATEMENT_LANG_ORDER = ['zh', 'zh-CN', 'zh_CN', 'en'] as const;

export const PAPER_IDENTITY_LINE = `姓名 ${'_'.repeat(6)}  学号 ${'_'.repeat(6)}  班级 ${'_'.repeat(6)}`;
export const PAPER_JUDGE_BLANK = '（\u3000\u3000）';
export const PAPER_NO_ANSWER = '（无标准答案）';
export const PAPER_IMAGE_FETCH_CONCURRENCY = 5;
export const PAPER_IMAGE_FETCH_TIMEOUT_MS = 10_000;

export type TeachPaperContainerType = (typeof PAPER_TYPES)[number];

export type PaperReference =
  | { status: 'denied' }
  | { status: 'missing' }
  | { status: 'available'; snippets: string[] };

export interface TeachPaperItem {
  label: string;
  pid: number;
  title: string;
  score: number | null;
  kind: ProblemKind;
  statement: string;
  options: string[] | null;
  answer: string | null;
  reference?: PaperReference;
}

export interface TeachPaperSection {
  kind: ProblemKind | null;
  heading: string;
  drawNote: string | null;
  items: TeachPaperItem[];
}

export interface TeachPaperExport {
  title: string;
  type: TeachPaperContainerType;
  answers: boolean;
  grouped: boolean;
  sections: TeachPaperSection[];
  sampleId?: string;
}

export interface PaperExportImage {
  data: Uint8Array;
  contentType: 'image/png' | 'image/jpeg' | 'image/gif';
  widthPx: number;
  heightPx: number;
}

export interface PaperDocxOptions {
  concurrency?: number;
  imageTimeoutMs?: number;
  requireImages?: boolean;
}

type JsonRecord = Record<string, unknown>;

function invalid(path: string): never {
  throw new TypeError(`teach_paper_invalid:${path}`);
}

function join(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

function asRecord(value: unknown, path: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(path);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(path);
  return value as JsonRecord;
}

function assertKeys(record: JsonRecord, keys: readonly string[], path: string): void {
  const present = Object.keys(record);
  if (present.length !== keys.length) invalid(path);
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) invalid(`${path}.${key}`);
  }
}

function readRequired(record: JsonRecord, key: string, parent: string): unknown {
  const path = join(parent, key);
  if (!Object.hasOwn(record, key)) invalid(path);
  return record[key];
}

function readString(record: JsonRecord, key: string, parent: string): string {
  const path = join(parent, key);
  const value = readRequired(record, key, parent);
  if (typeof value !== 'string') invalid(path);
  return value;
}

function readStringOrNull(record: JsonRecord, key: string, parent: string): string | null {
  const path = join(parent, key);
  const value = readRequired(record, key, parent);
  if (value === null) return null;
  if (typeof value !== 'string') invalid(path);
  return value;
}

function readBoolean(record: JsonRecord, key: string, parent: string): boolean {
  const path = join(parent, key);
  const value = readRequired(record, key, parent);
  if (typeof value !== 'boolean') invalid(path);
  return value;
}

function readInteger(record: JsonRecord, key: string, parent: string): number {
  const path = join(parent, key);
  const value = readRequired(record, key, parent);
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(path);
  return value;
}

function readScore(record: JsonRecord, key: string, parent: string): number | null {
  const path = join(parent, key);
  const value = readRequired(record, key, parent);
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(path);
  return value;
}

function readUnion<T extends string>(record: JsonRecord, key: string, parent: string, allowed: readonly T[]): T {
  const path = join(parent, key);
  const value = readRequired(record, key, parent);
  if (typeof value !== 'string') invalid(path);
  for (const option of allowed) {
    if (value === option) return option;
  }
  invalid(path);
}

function readKind(value: unknown, path: string): ProblemKind {
  try {
    return parseProblemKind(value);
  } catch (error) {
    if (error instanceof TypeError) invalid(path);
    throw error;
  }
}

function readSectionKind(value: unknown, path: string, grouped: boolean): ProblemKind | null {
  if (!grouped) {
    if (value !== null) invalid(path);
    return null;
  }
  return readKind(value, path);
}

function readOptions(value: unknown, path: string): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) invalid(path);
  return value.map((item, index) => {
    if (typeof item !== 'string') invalid(`${path}[${index}]`);
    return item;
  });
}

function readAnswer(value: unknown, path: string, answers: boolean): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') invalid(path);
  if (!answers) invalid(path);
  return value;
}

function readReference(raw: unknown, path: string, kind: ProblemKind, answers: boolean): PaperReference {
  if (!answers || !['programming', 'program_fill', 'function'].includes(kind)) invalid(path);
  const record = asRecord(raw, path);
  const status = readUnion(record, 'status', path, ['denied', 'missing', 'available'] as const);
  if (status !== 'available') {
    assertKeys(record, ['status'], path);
    return { status };
  }
  assertKeys(record, ['status', 'snippets'], path);
  const snippets = readOptions(record.snippets, join(path, 'snippets'));
  if (!snippets?.length || (kind === 'programming' && snippets.length !== 1)) invalid(path);
  return { status, snippets };
}

function readItem(value: unknown, path: string, answers: boolean): TeachPaperItem {
  const record = asRecord(value, path);
  const hasReference = Object.hasOwn(record, 'reference');
  assertKeys(record, hasReference ? [...ITEM_KEYS, 'reference'] : ITEM_KEYS, path);
  const kind = readKind(readRequired(record, 'kind', path), join(path, 'kind'));
  return {
    label: readString(record, 'label', path),
    pid: readInteger(record, 'pid', path),
    title: readString(record, 'title', path),
    score: readScore(record, 'score', path),
    kind,
    statement: readString(record, 'statement', path),
    options: readOptions(readRequired(record, 'options', path), join(path, 'options')),
    answer: readAnswer(readRequired(record, 'answer', path), join(path, 'answer'), answers),
    ...(hasReference ? { reference: readReference(record.reference, join(path, 'reference'), kind, answers) } : {}),
  };
}

function readSection(value: unknown, path: string, grouped: boolean, answers: boolean): TeachPaperSection {
  const record = asRecord(value, path);
  assertKeys(record, SECTION_KEYS, path);
  const itemsValue = readRequired(record, 'items', path);
  if (!Array.isArray(itemsValue)) invalid(join(path, 'items'));
  return {
    kind: readSectionKind(readRequired(record, 'kind', path), join(path, 'kind'), grouped),
    heading: readString(record, 'heading', path),
    drawNote: readStringOrNull(record, 'drawNote', path),
    items: itemsValue.map((item, index) => readItem(item, `${join(path, 'items')}[${index}]`, answers)),
  };
}

function paperRecord(raw: unknown): JsonRecord {
  const record = asRecord(raw, 'paper');
  if (!Object.hasOwn(record, INJECTED_BODY_FIELD)) return record;
  const next: JsonRecord = {};
  for (const key of Object.keys(record)) {
    if (key === INJECTED_BODY_FIELD) continue;
    next[key] = record[key];
  }
  return next;
}

export function parseTeachPaperExport(raw: unknown): TeachPaperExport {
  const record = paperRecord(raw);
  const hasSample = Object.hasOwn(record, 'sampleId');
  assertKeys(record, hasSample ? [...PAPER_KEYS, 'sampleId'] : PAPER_KEYS, 'paper');
  const sampleId = hasSample ? readString(record, 'sampleId', 'paper') : undefined;
  if (sampleId !== undefined && !/^[a-f0-9]{64}$/.test(sampleId)) invalid('paper.sampleId');
  const answers = readBoolean(record, 'answers', 'paper');
  const grouped = readBoolean(record, 'grouped', 'paper');
  const sectionsValue = readRequired(record, 'sections', 'paper');
  if (!Array.isArray(sectionsValue)) invalid('paper.sections');
  return {
    title: readString(record, 'title', 'paper'),
    type: readUnion(record, 'type', 'paper', PAPER_TYPES),
    answers,
    grouped,
    ...(sampleId !== undefined ? { sampleId } : {}),
    sections: sectionsValue.map((section, index) => readSection(section, `paper.sections[${index}]`, grouped, answers)),
  };
}

export function paperItemLabel(item: Pick<TeachPaperItem, 'label' | 'score'>): string {
  if (item.score === null) return item.label;
  return `${item.label}（${item.score} 分）`;
}

export function paperOptionLine(index: number, text: string): string {
  if (!Number.isInteger(index) || index < 0 || index > 25) {
    throw new Error(`试卷选项超出 A–Z：${index}`);
  }
  return `${String.fromCharCode(65 + index)}. ${text}`;
}

export function paperShowsOptions(kind: ProblemKind): boolean {
  return kind === 'single' || kind === 'multi';
}

export function paperShowsJudgeBlank(kind: ProblemKind): boolean {
  return kind === 'true_false';
}

export function paperWritingLines(kind: ProblemKind): number {
  if (kind === 'blank' || kind === 'subjective') return WRITING_LINE_COUNT;
  return 0;
}

export function paperAnswerText(kind: ProblemKind, answer: string | null): string {
  if (NO_STANDARD_ANSWER.has(kind) || answer === null || answer === '') return PAPER_NO_ANSWER;
  return `答案${ANSWER_MARK}${answer}`;
}

export function paperReferenceLabel(ref: PaperReference, index = 0): string {
  if (ref.status === 'denied') return '参考代码（无权查看）';
  if (ref.status === 'missing') return '参考代码（未配置标程）';
  return ref.snippets.length === 1 ? '参考代码' : `参考代码（作答区 ${index + 1}）`;
}

function inlineText(inlines: readonly MdInline[]): string {
  return inlines.map((inline) => inline.text).join('');
}

function copyInlines(inlines: readonly MdInline[]): MdInline[] {
  return inlines.map((inline) => {
    const next: MdInline = { text: inline.text };
    if (inline.bold === true) next.bold = true;
    if (inline.italic === true) next.italic = true;
    if (inline.code === true) next.code = true;
    return next;
  });
}

type SourceImageType = PaperExportImage['contentType'] | 'image/webp' | 'image/bmp';

function imageContentType(header: string | null): SourceImageType | null {
  if (typeof header !== 'string') return null;
  const mime = header.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp' || mime === 'image/bmp') return mime;
  return null;
}

function readCachedImage(value: PaperExportImage | undefined): PaperExportImage | null {
  if (value === undefined) return null;
  if (!(value.data instanceof Uint8Array)) return null;
  if (value.contentType !== 'image/png' && value.contentType !== 'image/jpeg' && value.contentType !== 'image/gif') return null;
  if (!Number.isFinite(value.widthPx) || !Number.isFinite(value.heightPx) || value.widthPx <= 0 || value.heightPx <= 0) return null;
  return {
    data: value.data,
    contentType: value.contentType,
    widthPx: value.widthPx,
    heightPx: value.heightPx,
  };
}

// Word uses a static PNG for WebP and BMP. Keep the original dimensions and alpha channel.
async function encodePaperPng(bitmap: ImageBitmap, deadline: Promise<never>): Promise<Uint8Array> {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('paper_image_canvas_unavailable');
    context.drawImage(bitmap, 0, 0);
    const encoded = new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    const png = await Promise.race([encoded, deadline]);
    if (!png || png.type !== 'image/png' || !png.size) throw new Error('paper_image_png_encode_failed');
    return new Uint8Array(await Promise.race([png.arrayBuffer(), deadline]));
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

class PaperImageEditionError extends Error {}

async function fetchImage(url: string, timeoutMs: number): Promise<PaperExportImage> {
  const controller = new AbortController();
  let timedOut = false;
  let stage = '加载';
  let conversion = '';
  let rejectTimeout: ((reason: Error) => void) | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout?.(new Error('paper_image_timeout'));
  }, timeoutMs);
  try {
    const response = await Promise.race([
      fetchHydroResponse(domainPath(url), { credentials: 'same-origin', signal: controller.signal }, '试卷图片加载失败'),
      timeoutPromise,
    ]);
    if (response.status === 409 && url.includes('/edition/')) {
      throw new PaperImageEditionError('原卷图片已变更或缺少版本信息，无法导出完整答卷。');
    }
    if (!response.ok) throw new Error(`paper_image_http_${response.status}`);
    const contentType = imageContentType(response.headers.get('content-type'));
    if (contentType === null) throw new Error('paper_image_unsupported_type');
    const buffer = await Promise.race([response.arrayBuffer(), timeoutPromise]);
    const data = new Uint8Array(buffer);
    if (data.byteLength === 0) throw new Error('paper_image_empty');
    stage = '解码';
    const decodePromise = createImageBitmap(new Blob([data], { type: contentType })).then((bitmap) => {
      if (timedOut || controller.signal.aborted) {
        bitmap.close();
        throw new Error('paper_image_timeout');
      }
      return bitmap;
    });
    const bitmap = await Promise.race([decodePromise, timeoutPromise]);
    try {
      const { width: widthPx, height: heightPx } = bitmap;
      if (!Number.isSafeInteger(widthPx) || !Number.isSafeInteger(heightPx) || widthPx <= 0 || heightPx <= 0) {
        throw new Error('paper_image_invalid_dimensions');
      }
      if (contentType === 'image/webp' || contentType === 'image/bmp') {
        stage = '转换';
        conversion = contentType === 'image/webp' ? '（WebP → PNG）' : '（BMP → PNG）';
        const png = await encodePaperPng(bitmap, timeoutPromise);
        return { data: png, contentType: 'image/png', widthPx, heightPx };
      }
      return { data, contentType, widthPx, heightPx };
    } finally {
      bitmap.close();
    }
  } catch (cause) {
    if (cause instanceof PaperImageEditionError) throw cause;
    throw new Error(`图片${stage}${timedOut ? '超时' : '失败'}${conversion}`, { cause });
  } finally {
    clearTimeout(timer);
  }
}

async function prefetchImages(
  requests: readonly { url: string; statementNumber: number }[],
  resolved: Map<string, PaperExportImage>,
  concurrency: number,
  timeoutMs: number,
  requireImages: boolean,
): Promise<void> {
  if (requests.length === 0) return;
  const workerCount = Math.min(concurrency, requests.length);
  let cursor = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped && cursor < requests.length) {
      const index = cursor;
      cursor += 1;
      const request = requests[index];
      if (!request) return;
      const { url, statementNumber } = request;
      try {
        resolved.set(url, await fetchImage(url, timeoutMs));
      } catch (cause) {
        if (cause instanceof PaperImageEditionError) {
          stopped = true;
          throw new Error(`第 ${statementNumber} 份题面的${cause.message}`, { cause });
        }
        const reason = cause instanceof Error ? cause.message : '图片加载失败';
        if (requireImages) {
          stopped = true;
          throw new Error(`第 ${statementNumber} 份题面的${reason}，请检查图片格式和访问权限。`, { cause });
        }
        console.warn('Paper image replaced with alt text', { statementNumber, reason });
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

function imageFallback(alt: string): DocxBlock {
  return { kind: 'paragraph', inlines: [{ text: `[图片${ANSWER_MARK}${alt}]` }] };
}

function convertBlock(
  block: MdBlock,
  resolved: ReadonlyMap<string, PaperExportImage>,
): DocxBlock[] {
  switch (block.kind) {
    case 'heading':
      return [{ kind: 'heading', text: inlineText(block.inlines) }];
    case 'paragraph':
      return [{ kind: 'paragraph', inlines: copyInlines(block.inlines) }];
    case 'list':
      return block.items.map((item, index) => ({
        kind: 'paragraph' as const,
        inlines: [{ text: block.ordered ? `${index + 1}. ` : '- ' }, ...copyInlines(item)],
      }));
    case 'code':
      return [{ kind: 'code', text: block.text }];
    case 'math':
      return [{ kind: 'paragraph', inlines: [{ text: `$$${block.text}$$` }] }];
    case 'image': {
      const image = resolved.get(block.url) ?? null;
      if (!image) return [imageFallback(block.alt)];
      return [{
        kind: 'image',
        data: image.data,
        contentType: image.contentType,
        widthPx: image.widthPx,
        heightPx: image.heightPx,
      }];
    }
    default: {
      const unexpected: never = block;
      throw new Error(`unknown markdown block: ${JSON.stringify(unexpected)}`);
    }
  }
}

function statementMarkdown(statement: string): string {
  const trimmed = statement.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return statement;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return statement;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return statement;
  const keys = Object.keys(parsed);
  if (keys.length === 0) return statement;
  const langs: Record<string, string> = {};
  for (const key of keys) {
    const value: unknown = Reflect.get(parsed, key);
    if (typeof value !== 'string') return statement;
    langs[key] = value;
  }
  for (const lang of STATEMENT_LANG_ORDER) {
    const text = langs[lang];
    if (text) return text;
  }
  const first = keys[0];
  if (first === undefined) return statement;
  return langs[first] ?? '';
}

function statementBlocks(
  parsed: readonly MdBlock[],
  resolved: ReadonlyMap<string, PaperExportImage>,
): DocxBlock[] {
  const blocks: DocxBlock[] = [];
  for (const block of parsed) {
    blocks.push(...convertBlock(block, resolved));
  }
  return blocks;
}

export type PaperBody = Pick<TeachPaperItem, 'statement' | 'options'>;

function paperMarkdown(body: string | PaperBody): MdBlock[] {
  const { statement, options } = typeof body === 'string' ? { statement: body, options: null } : body;
  const blocks = markdownBlocks(statementMarkdown(statement));
  options?.forEach((option, index) => {
    const line = paperOptionLine(index, option);
    const choice = markdownBlocks(line);
    // Plain choices can contain literal operators such as * and **.
    if (choice.some((block) => block.kind === 'image')) blocks.push(...choice);
    else blocks.push({ kind: 'paragraph', inlines: [{ text: line }] });
  });
  return blocks;
}

export async function paperStatementDocxBlocks(
  statements: readonly (string | PaperBody)[],
  images: ReadonlyMap<string, PaperExportImage> = new Map(),
  options?: PaperDocxOptions,
): Promise<DocxBlock[][]> {
  if (!(images instanceof Map)) throw new TypeError('paper images must be a map');
  const concurrency = options?.concurrency ?? PAPER_IMAGE_FETCH_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`paper image fetch concurrency must be a positive integer, received ${concurrency}`);
  }
  const imageTimeoutMs = options?.imageTimeoutMs ?? PAPER_IMAGE_FETCH_TIMEOUT_MS;
  if (!Number.isFinite(imageTimeoutMs) || imageTimeoutMs <= 0) {
    throw new RangeError(`paper image fetch timeout must be positive finite, received ${imageTimeoutMs}`);
  }

  const resolved = new Map<string, PaperExportImage>();
  const seenUrls = new Set<string>();
  const requests: { url: string; statementNumber: number }[] = [];
  const parsedStatements = statements.map((statement, index) => {
    const mdBlocks = paperMarkdown(statement);
    for (const block of mdBlocks) {
      if (block.kind !== 'image' || seenUrls.has(block.url)) continue;
      seenUrls.add(block.url);
      const cached = readCachedImage(images.get(block.url));
      if (cached !== null) {
        resolved.set(block.url, cached);
      } else {
        requests.push({ url: block.url, statementNumber: index + 1 });
      }
    }
    return mdBlocks;
  });

  await prefetchImages(requests, resolved, concurrency, imageTimeoutMs, options?.requireImages !== false);
  return parsedStatements.map((parsed) => statementBlocks(parsed, resolved));
}

export async function paperDocxBlocks(
  paper: TeachPaperExport,
  images: ReadonlyMap<string, PaperExportImage>,
  options?: PaperDocxOptions,
): Promise<DocxBlock[]> {
  const render = await preparePaperDocx(paper, images, options);
  return render(paper.answers);
}

/** Both copies use the same ordered statements, including the bytes of each image. */
export async function preparePaperDocx(
  paper: TeachPaperExport,
  images: ReadonlyMap<string, PaperExportImage>,
  options?: PaperDocxOptions,
): Promise<(answers: boolean) => DocxBlock[]> {
  const statements = paper.sections.flatMap((section) => section.items.map((item) => (
    paperShowsOptions(item.kind) ? { statement: item.statement, options: item.options } : item.statement
  )));
  const rendered = await paperStatementDocxBlocks(statements, images, { requireImages: false, ...options });
  return (answers) => renderPaperDocx(paper, rendered, answers);
}

function renderPaperDocx(paper: TeachPaperExport, rendered: DocxBlock[][], answers: boolean): DocxBlock[] {
  if (answers && !paper.answers) invalid('paper.answers');
  let position = 0;
  const blocks: DocxBlock[] = [{ kind: 'title', text: paper.title }];
  if (!answers) blocks.push({ kind: 'paragraph', inlines: [{ text: PAPER_IDENTITY_LINE }] });
  paper.sections.forEach((section) => {
    if (section.heading !== '') blocks.push({ kind: 'heading', text: section.heading });
    if (section.drawNote) blocks.push({ kind: 'paragraph', inlines: [{ text: section.drawNote }] });
    section.items.forEach((item) => {
      blocks.push({ kind: 'paragraph', inlines: [{ text: paperItemLabel(item), bold: true }] });
      const statement = rendered[position++];
      if (statement === undefined) invalid('paper.statement');
      blocks.push(...statement);
      if (paperShowsJudgeBlank(item.kind)) {
        blocks.push({ kind: 'paragraph', inlines: [{ text: PAPER_JUDGE_BLANK }] });
      }
      const writingLines = paperWritingLines(item.kind);
      if (writingLines > 0) blocks.push({ kind: 'blankLines', count: writingLines });
      if (!answers) return;
      const reference = item.reference;
      if (reference && reference.status === 'available') {
        reference.snippets.forEach((code, index) => {
          blocks.push({ kind: 'paragraph', inlines: [{ text: paperReferenceLabel(reference, index), bold: true }] });
          blocks.push({ kind: 'code', text: code });
        });
      } else {
        blocks.push({ kind: 'paragraph', inlines: [{ text: reference ? paperReferenceLabel(reference) : paperAnswerText(item.kind, item.answer) }] });
      }
    });
  });
  return blocks;
}
