// @vitest-environment node
import type { ProblemKind } from '@hydrooj/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocxBlock } from '@/lib/docx';
import {
  paperDocxBlocks,
  paperStatementDocxBlocks,
  parseTeachPaperExport,
  type PaperExportImage,
  type TeachPaperExport,
  type TeachPaperItem,
} from '@/pages/teach/paper-export-model';

const TITLE = '一次函数测验';
const IDENTITY_LINE = `姓名 ${'_'.repeat(6)}  学号 ${'_'.repeat(6)}  班级 ${'_'.repeat(6)}`;
const JUDGE_BLANK = '（\u3000\u3000）';
const ANSWER_B = '答案\uFF1AB';
const ANSWER_MULTI = '答案\uFF1AA, C';
const ANSWER_TRUE = '答案\uFF1A对';
const ANSWER_BLANK = '答案\uFF1AO(1)';
const NO_ANSWER = '（无标准答案）';
const DRAW_NOTE = '每人抽 2 道';
const IMAGE_URL = 'https://files.example/diagram.png';
const IMAGE_ALT = '[图片\uFF1A示意图]';
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const TRUE_FALSE_HEADING = '一、判断题（每题 2 分，共 2 分）';
const SINGLE_HEADING = '二、单选题（每题 5 分，共 5 分）';
const MULTI_HEADING = '三、多选题（每题 4 分，共 4 分）';
const BLANK_HEADING = '四、填空题（每题 3 分，共 3 分）';
const PROGRAM_HEADING = '七、编程题（共 10 分）';
const SUBJECTIVE_HEADING = '八、主观题（共 8 分）';
const PROGRAM_STATEMENT = '实现一个栈。\n\n```cpp\nint a;\n```';

type PaperImages = ReadonlyMap<string, PaperExportImage>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function blockText(block: DocxBlock): string {
  if (block.kind === 'title' || block.kind === 'heading' || block.kind === 'code') return block.text;
  if (block.kind === 'paragraph') return block.inlines.map((inline) => inline.text).join('');
  return '';
}

function position(blocks: readonly DocxBlock[], needle: string): number {
  return blocks.findIndex((block) => blockText(block).includes(needle));
}

function between(blocks: readonly DocxBlock[], startNeedle: string, endNeedle: string | null): DocxBlock[] {
  const start = position(blocks, startNeedle);
  if (start < 0) throw new TypeError(`missing ${startNeedle}`);
  if (endNeedle === null) return blocks.slice(start + 1);
  const end = blocks.findIndex((block, index) => index > start && blockText(block).includes(endNeedle));
  if (end < 0) throw new TypeError(`missing ${endNeedle} after ${startNeedle}`);
  return blocks.slice(start + 1, end);
}

function scoredLabel(label: string, score: number): string {
  return `${label}（${score} 分）`;
}

function expectScoredLabel(blocks: readonly DocxBlock[], label: string, score: number): void {
  const text = scoredLabel(label, score);
  expect(blocks.some((block) => block.kind === 'paragraph' && blockText(block) === text)).toBe(true);
}

function blankLineCount(blocks: readonly DocxBlock[]): number | null {
  const found = blocks.filter((block) => block.kind === 'blankLines');
  if (found.length !== 1) return null;
  const block = found[0];
  return block && block.kind === 'blankLines' ? block.count : null;
}

function item(fields: TeachPaperItem): TeachPaperItem {
  return fields;
}

function homeworkPaper(answers: boolean): TeachPaperExport {
  return {
    title: TITLE,
    type: 'homework',
    answers,
    grouped: true,
    sections: [
      {
        kind: 'true_false',
        heading: TRUE_FALSE_HEADING,
        drawNote: null,
        items: [
          item({
            label: '1-1',
            pid: 11,
            title: '栈的基本操作',
            score: 2,
            kind: 'true_false',
            statement: '栈是后进先出。',
            options: null,
            answer: answers ? '对' : null,
          }),
        ],
      },
      {
        kind: 'single',
        heading: SINGLE_HEADING,
        drawNote: DRAW_NOTE,
        items: [
          item({
            label: '2-1',
            pid: 21,
            title: '循环队列长度',
            score: 5,
            kind: 'single',
            statement: '下列哪个是栈？',
            options: ['栈', '队列', '数组'],
            answer: answers ? 'B' : null,
          }),
        ],
      },
      {
        kind: 'multi',
        heading: MULTI_HEADING,
        drawNote: null,
        items: [
          item({
            label: '3-1',
            pid: 31,
            title: '栈的操作',
            score: 4,
            kind: 'multi',
            statement: '哪些是栈的基本操作？',
            options: ['压栈', '弹栈', '查找'],
            answer: answers ? 'A, C' : null,
          }),
        ],
      },
      {
        kind: 'blank',
        heading: BLANK_HEADING,
        drawNote: null,
        items: [
          item({
            label: '4-1',
            pid: 41,
            title: '入栈复杂度',
            score: 3,
            kind: 'blank',
            statement: '入栈的时间复杂度是多少？',
            options: null,
            answer: answers ? 'O(1)' : null,
          }),
        ],
      },
      {
        kind: 'programming',
        heading: PROGRAM_HEADING,
        drawNote: null,
        items: [
          item({
            label: '7-1',
            pid: 71,
            title: '实现栈',
            score: 10,
            kind: 'programming',
            statement: PROGRAM_STATEMENT,
            options: null,
            answer: null,
          }),
        ],
      },
      {
        kind: 'subjective',
        heading: SUBJECTIVE_HEADING,
        drawNote: null,
        items: [
          item({
            label: '8-1',
            pid: 81,
            title: '栈的用途',
            score: 8,
            kind: 'subjective',
            statement: '说明栈的用途。',
            options: null,
            answer: null,
          }),
        ],
      },
    ],
  };
}

function acmPaper(): TeachPaperExport {
  return {
    title: '新生赛',
    type: 'acm',
    answers: false,
    grouped: false,
    sections: [
      {
        kind: null,
        heading: '',
        drawNote: null,
        items: [
          item({
            label: 'A',
            pid: 1,
            title: 'A+B',
            score: null,
            kind: 'programming',
            statement: '计算 A+B。',
            options: null,
            answer: null,
          }),
          item({
            label: 'B',
            pid: 2,
            title: 'A-B',
            score: null,
            kind: 'programming',
            statement: '计算 A-B。',
            options: null,
            answer: null,
          }),
        ],
      },
    ],
  };
}

const NO_STANDARD_KINDS = ['programming', 'program_fill', 'function', 'subjective'] as const;

function singleItemPaper(kind: ProblemKind, answer: string | null, statement: string): TeachPaperExport {
  return {
    title: TITLE,
    type: 'homework',
    answers: true,
    grouped: true,
    sections: [
      {
        kind,
        heading: '一、题目（共 1 分）',
        drawNote: null,
        items: [
          item({
            label: '1-1',
            pid: 11,
            title: '题',
            score: 1,
            kind,
            statement,
            options: null,
            answer,
          }),
        ],
      },
    ],
  };
}

function imagePaper(): TeachPaperExport {
  return {
    title: TITLE,
    type: 'exam',
    answers: false,
    grouped: true,
    sections: [
      {
        kind: 'programming',
        heading: PROGRAM_HEADING,
        drawNote: null,
        items: [
          item({
            label: '7-1',
            pid: 71,
            title: '看图',
            score: 10,
            kind: 'programming',
            statement: `看图作答。\n\n![示意图](${IMAGE_URL})`,
            options: null,
            answer: null,
          }),
        ],
      },
    ],
  };
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

const PNG = decodeBase64(PNG_BASE64);

function requestUrl(input: unknown): URL {
  if (typeof input === 'string') return new URL(input, 'http://krypton.local');
  if (input instanceof URL) return input;
  if (typeof Request !== 'undefined' && input instanceof Request) return new URL(input.url);
  throw new TypeError('unexpected fetch input');
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function renderBlocks(paper: TeachPaperExport, images: PaperImages = new Map()): Promise<DocxBlock[]> {
  return paperDocxBlocks(paper, images);
}

function mockCalls(value: unknown): readonly unknown[][] {
  if ((typeof value !== 'function' && typeof value !== 'object') || value === null) {
    throw new TypeError('expected a vitest mock');
  }
  const mock: unknown = Reflect.get(value, 'mock');
  if (!isRecord(mock) || !Array.isArray(mock.calls)) throw new TypeError('expected a vitest mock');
  return mock.calls.flatMap((call) => (Array.isArray(call) ? [call] : []));
}

function installImageFetch(png: Uint8Array | null): void {
  vi.stubGlobal('fetch', vi.fn((input: unknown) => {
    const url = requestUrl(input);
    if (png && url.href === IMAGE_URL) {
      return Promise.resolve(new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }));
    }
    return Promise.resolve(new Response('missing', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
  }));
  vi.stubGlobal('createImageBitmap', vi.fn(() => {
    if (!png) return Promise.reject(new TypeError('image decode failed'));
    return Promise.resolve({ width: 1, height: 1, close: () => undefined });
  }));
}

function installCanvasImage(mime: string, encode: (done: BlobCallback) => void) {
  const bitmap = { width: 23, height: 17, close: vi.fn() };
  const drawImage = vi.fn();
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({ drawImage })),
    toBlob: vi.fn((done: BlobCallback, format: string): void => {
      expect([canvas.width, canvas.height, format]).toEqual([bitmap.width, bitmap.height, 'image/png']);
      encode(done);
    }),
  };
  vi.stubGlobal('document', { createElement: vi.fn(() => canvas) });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': mime } })));
  const decode = vi.fn(async (_source: Blob) => bitmap);
  vi.stubGlobal('createImageBitmap', decode);
  return { bitmap, canvas, drawImage, decode };
}

describe('parseTeachPaperExport', () => {
  it('reads a grouped homework paper and an ungrouped contest paper', () => {
    const homework = homeworkPaper(false);
    const answered = homeworkPaper(true);
    expect(parseTeachPaperExport(homework)).toEqual(homework);
    expect(parseTeachPaperExport(answered)).toEqual(answered);
    expect(parseTeachPaperExport(acmPaper())).toEqual(acmPaper());
  });

  it('rejects a payload that is not the paper export', () => {
    const homework = homeworkPaper(false);
    const invalid: unknown[] = [
      null,
      [],
      1,
      { ...homework, title: 1 },
      { ...homework, type: 'ioi' },
      { ...homework, answers: 'yes' },
      { ...homework, grouped: 'yes' },
      { ...homework, sections: null },
      { ...homework, sections: [{ ...homework.sections[0], kind: 'essay' }] },
      {
        ...homework,
        sections: [
          {
            kind: 'single',
            heading: SINGLE_HEADING,
            drawNote: null,
            items: [{ ...homework.sections[1]?.items[0], pid: '21' }],
          },
        ],
      },
      {
        ...homework,
        sections: [
          {
            kind: 'single',
            heading: SINGLE_HEADING,
            drawNote: null,
            items: [{ ...homework.sections[1]?.items[0], options: 'A' }],
          },
        ],
      },
      {
        ...homework,
        sections: [
          {
            kind: 'single',
            heading: SINGLE_HEADING,
            drawNote: null,
            items: [{ ...homework.sections[1]?.items[0], score: '5' }],
          },
        ],
      },
      {
        ...homework,
        sections: [
          {
            kind: 'single',
            heading: SINGLE_HEADING,
            drawNote: null,
            items: [{ ...homework.sections[1]?.items[0], answer: 1 }],
          },
        ],
      },
    ];
    for (const raw of invalid) {
      expect(() => parseTeachPaperExport(raw)).toThrow();
    }
  });

  it('rejects a blank paper that still carries an answer', () => {
    const paper = homeworkPaper(false);
    const section = paper.sections[0];
    const first = section?.items[0];
    if (!section || !first) throw new TypeError('fixture missing item');
    section.items = [{ ...first, answer: '对' }];
    expect(() => parseTeachPaperExport(paper)).toThrow();
  });

  it('rejects an ungrouped section whose kind is not null', () => {
    const paper = acmPaper();
    const section = paper.sections[0];
    if (!section) throw new TypeError('fixture missing section');
    section.kind = 'programming';
    expect(() => parseTeachPaperExport(paper)).toThrow();
  });

  it('rejects a paper payload with an unknown field', () => {
    expect(() => parseTeachPaperExport({ ...homeworkPaper(false), note: 'extra' })).toThrow();
  });

  it('rejects code in blank papers and private template fields in references', () => {
    const paper = singleItemPaper('programming', null, '实现函数');
    const code = paper.sections[0]?.items[0];
    if (!code) throw new TypeError('fixture missing programming item');
    code.reference = { status: 'available', snippets: ['return 1;'] };
    expect(() => parseTeachPaperExport({ ...paper, answers: false })).toThrow();
    expect(() => parseTeachPaperExport({ ...paper, sampleId: 'invalid' })).toThrow();
    Object.assign(code.reference, { source: 'private' });
    expect(() => parseTeachPaperExport(paper)).toThrow();
    code.reference = { status: 'denied' };
    Object.assign(code.reference, { snippets: ['private'] });
    expect(() => parseTeachPaperExport(paper)).toThrow();
  });
});

describe('paperDocxBlocks', () => {
  beforeEach(() => {
    installImageFetch(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('emits only the requested answer regions and distinguishes a missing reference from a denied one', async () => {
    const paper = singleItemPaper('function', null, '实现函数');
    const code = paper.sections[0]?.items[0];
    if (!code) throw new TypeError('fixture missing function item');
    code.reference = { status: 'available', snippets: ['return 1;', 'return 2;'] };
    const blocks = await renderBlocks(parseTeachPaperExport(paper));
    expect(blocks.filter((block) => block.kind === 'code').map(blockText)).toEqual(['return 1;', 'return 2;']);
    expect(blocks.map(blockText)).toContain('参考代码（作答区 2）');
    expect(blocks.map(blockText)).not.toContain(NO_ANSWER);
    code.reference = { status: 'denied' };
    expect((await renderBlocks(paper)).map(blockText)).toContain('参考代码（无权查看）');
    code.reference = { status: 'missing' };
    expect((await renderBlocks(paper)).map(blockText)).toContain('参考代码（未配置标程）');
  });

  it('converts multiple question statements in order and flags unreadable images in complete exports', async () => {
    const blocks = await paperStatementDocxBlocks(['第一题', JSON.stringify({ zh: '第二题' })]);
    expect(blocks.map((parts) => parts.map(blockText))).toEqual([['第一题'], ['第二题']]);
    await expect(paperStatementDocxBlocks(['第一题', `![示意图](${IMAGE_URL})`])).rejects.toThrow('第 2 份题面');
  });

  it('stops on changed or unverifiable issued images instead of embedding a replacement', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 409 })));
    for (const version of ['a'.repeat(64), 'unverified']) {
      const image = `![图](/teach/exam/123/paper/71/edition/${version}/file/diagram.png)`;
      await expect(paperStatementDocxBlocks(['第一题', image])).rejects.toThrow('第 2 份题面的原卷图片已变更或缺少版本信息');
    }
  });

  it('embeds HTML and Markdown images through one issued path, including choices and excluding code', async () => {
    const url = `/teach/exam/123/paper/21/edition/${'b'.repeat(64)}/file/figure%20(1).png`;
    const html = `<IMG data-src="ignored" alt="A > B" SRC = '${url}' />`;
    const paper = homeworkPaper(false);
    const question = paper.sections[1].items[0];
    question.statement = JSON.stringify({ zh: `看图${html}。\n\n\`<img src="literal">\`\n\n~~~html\n<img src="code">\n~~~` });
    question.options = [`![图](${url} (示意图))`, `<img src="${url}">`, '无图'];
    const fetch = vi.fn(async () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }));
    const blocks = await renderBlocks(paper);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'same-origin' }));
    expect(blocks.filter((block) => block.kind === 'image')).toHaveLength(3);
    const text = blocks.map(blockText).join('');
    expect(text).toContain('C. 无图');
    expect(text).toContain('<img src="literal">');
    expect(text).toContain('<img src="code">');
    expect(text).not.toContain('figure%20');
  });

  it('checks the issued image version for HTML src in a language map', async () => {
    const url = '/teach/exam/123/paper/71/edition/unverified/file/diagram.png';
    const statement = JSON.stringify({ en: 'irrelevant', zh: `<img title="图" src="${url}">` });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 409 })));
    await expect(paperStatementDocxBlocks([statement])).rejects.toThrow('第 1 份题面的原卷图片已变更或缺少版本信息');
    expect(globalThis.fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'same-origin' }));
  });

  it.each(['image/webp', 'image/bmp'])('embeds %s once as PNG across multiple statements', async (mime) => {
    const { bitmap, canvas, drawImage, decode } = installCanvasImage(`${mime}; charset=binary`, (done) => {
      done(new Blob([PNG.slice()], { type: 'image/png' }));
    });
    const statement = '![示意图](/p/71/file/diagram)';
    const blocks = await paperStatementDocxBlocks([statement, statement]);
    const image = { kind: 'image', contentType: 'image/png', data: PNG, widthPx: 23, heightPx: 17 };
    expect(blocks).toEqual([[image], [image]]);
    expect(globalThis.fetch).toHaveBeenCalledWith('/p/71/file/diagram', expect.objectContaining({ credentials: 'same-origin' }));
    expect(decode.mock.calls[0]?.[0].type).toBe(mime);
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
    expect(canvas.toBlob).toHaveBeenCalledTimes(1);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('reports the statement and conversion stage when the browser cannot encode PNG', async () => {
    const { bitmap, canvas } = installCanvasImage('image/bmp', (done) => done(null));
    await expect(paperStatementDocxBlocks(['第一题', '![图](/p/71/file/diagram.bmp)'])).rejects.toThrow('第 2 份题面的图片转换失败（BMP → PNG）');
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('includes PNG encoding in the original image deadline and releases the bitmap and canvas', async () => {
    vi.useFakeTimers();
    try {
      const { bitmap, canvas } = installCanvasImage('image/webp', () => undefined);
      const result = paperStatementDocxBlocks(['![图](/p/71/file/diagram.webp)'], new Map(), { imageTimeoutMs: 100 });
      const check = expect(result).rejects.toThrow('图片转换超时（WebP → PNG）');
      await vi.advanceTimersByTimeAsync(100);
      await check;
      expect(bitmap.close).toHaveBeenCalledTimes(1);
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not decode other response types based on a WebP filename', async () => {
    const { decode } = installCanvasImage('text/html', () => undefined);
    await expect(paperStatementDocxBlocks(['![图](/p/71/file/diagram.webp)'])).rejects.toThrow('图片加载失败');
    expect(decode).not.toHaveBeenCalled();
  });

  it('builds a blank paper with the name line and no answers', async () => {
    const blocks = await renderBlocks(homeworkPaper(false));
    expect(blocks.some((block) => block.kind === 'title' && block.text === TITLE)).toBe(true);
    expect(blocks.some((block) => block.kind === 'paragraph' && blockText(block) === IDENTITY_LINE)).toBe(true);
    expect(blocks.map(blockText).join('\n')).not.toContain('答案\uFF1A');
    expect(blocks.map(blockText).join('\n')).not.toContain(NO_ANSWER);
    for (const heading of [TRUE_FALSE_HEADING, SINGLE_HEADING, MULTI_HEADING, BLANK_HEADING, PROGRAM_HEADING, SUBJECTIVE_HEADING]) {
      expect(blocks.some((block) => block.kind === 'heading' && block.text.includes(heading))).toBe(true);
    }
    expect(blocks.map(blockText).join('\n')).toContain(DRAW_NOTE);
    expectScoredLabel(blocks, '1-1', 2);
    expectScoredLabel(blocks, '2-1', 5);
    expectScoredLabel(blocks, '3-1', 4);
    expectScoredLabel(blocks, '4-1', 3);
    expectScoredLabel(blocks, '7-1', 10);
    expectScoredLabel(blocks, '8-1', 8);
    expect(between(blocks, scoredLabel('1-1', 2), scoredLabel('2-1', 5)).map(blockText).join('\n')).toContain(JUDGE_BLANK);
    expect(between(blocks, scoredLabel('2-1', 5), scoredLabel('3-1', 4)).map(blockText).join('\n')).toContain('A. 栈');
    expect(between(blocks, scoredLabel('2-1', 5), scoredLabel('3-1', 4)).map(blockText).join('\n')).toContain('B. 队列');
    expect(between(blocks, scoredLabel('2-1', 5), scoredLabel('3-1', 4)).map(blockText).join('\n')).toContain('C. 数组');
    expect(between(blocks, scoredLabel('3-1', 4), scoredLabel('4-1', 3)).map(blockText).join('\n')).toContain('A. 压栈');
    expect(blankLineCount(between(blocks, scoredLabel('4-1', 3), scoredLabel('7-1', 10)))).toBe(3);
    expect(between(blocks, scoredLabel('7-1', 10), scoredLabel('8-1', 8)).some((block) => block.kind === 'blankLines')).toBe(false);
    expect(between(blocks, scoredLabel('7-1', 10), scoredLabel('8-1', 8)).some((block) => block.kind === 'code' && block.text.includes('int a;'))).toBe(true);
    expect(between(blocks, scoredLabel('7-1', 10), scoredLabel('8-1', 8)).map(blockText).join('\n')).toContain('实现一个栈。');
    expect(blankLineCount(between(blocks, scoredLabel('8-1', 8), null))).toBe(3);
  });

  it('puts choice answers and a no-answer mark on the answer paper', async () => {
    const blocks = await renderBlocks(homeworkPaper(true));
    expect(blocks.some((block) => block.kind === 'paragraph' && blockText(block) === IDENTITY_LINE)).toBe(false);
    expectScoredLabel(blocks, '1-1', 2);
    expectScoredLabel(blocks, '2-1', 5);
    expectScoredLabel(blocks, '3-1', 4);
    expectScoredLabel(blocks, '4-1', 3);
    expectScoredLabel(blocks, '7-1', 10);
    expectScoredLabel(blocks, '8-1', 8);
    expect(position(blocks, scoredLabel('2-1', 5))).toBeGreaterThanOrEqual(0);
    expect(position(blocks, ANSWER_B)).toBeGreaterThan(position(blocks, scoredLabel('2-1', 5)));
    expect(position(blocks, ANSWER_B)).toBeLessThan(position(blocks, scoredLabel('3-1', 4)));
    expect(position(blocks, ANSWER_MULTI)).toBeGreaterThan(position(blocks, scoredLabel('3-1', 4)));
    expect(position(blocks, ANSWER_MULTI)).toBeLessThan(position(blocks, scoredLabel('4-1', 3)));
    expect(position(blocks, ANSWER_TRUE)).toBeGreaterThan(position(blocks, scoredLabel('1-1', 2)));
    expect(position(blocks, ANSWER_TRUE)).toBeLessThan(position(blocks, scoredLabel('2-1', 5)));
    expect(position(blocks, ANSWER_BLANK)).toBeGreaterThan(position(blocks, scoredLabel('4-1', 3)));
    expect(position(blocks, ANSWER_BLANK)).toBeLessThan(position(blocks, scoredLabel('7-1', 10)));
    expect(position(blocks, NO_ANSWER)).toBeGreaterThan(position(blocks, scoredLabel('7-1', 10)));
    expect(position(blocks, NO_ANSWER)).toBeLessThan(position(blocks, scoredLabel('8-1', 8)));
    const afterSubjective = between(blocks, scoredLabel('8-1', 8), null).map(blockText).join('\n');
    expect(afterSubjective).toContain(NO_ANSWER);
    expect(blankLineCount(between(blocks, scoredLabel('4-1', 3), scoredLabel('7-1', 10)))).toBe(3);
  });

  // Word export passes an empty map, so a hit must come from fetch and createImageBitmap.
  it('embeds a fetched png and writes alt text when the image cannot be read', async () => {
    installImageFetch(PNG);
    const embedded = await renderBlocks(imagePaper(), new Map());
    const image = embedded.find((block) => block.kind === 'image');
    expect(mockCalls(globalThis.fetch).map((call) => requestUrl(call[0]).href)).toContain(IMAGE_URL);
    expect(mockCalls(globalThis.createImageBitmap).length).toBeGreaterThan(0);
    expect(image && image.kind === 'image' && image.contentType === 'image/png' && image.widthPx === 1 && image.heightPx === 1 && sameBytes(image.data, PNG)).toBe(true);
    expect(embedded.map(blockText).join('\n')).toContain('看图作答。');

    installImageFetch(null);
    const failed = await renderBlocks(imagePaper(), new Map());
    expect(failed.some((block) => block.kind === 'image')).toBe(false);
    expect(failed.map(blockText).join('\n')).toContain(IMAGE_ALT);
    expect(failed.map(blockText).join('\n')).toContain('看图作答。');
  });

  it('keeps the latex source of a display formula', async () => {
    const blocks = await renderBlocks(singleItemPaper('programming', null, '已知。\n\n$$\na+b\n$$'));
    expect(blocks.map(blockText).join('\n')).toContain('$$a+b$$');
  });

  it('labels a contest item without a score as the letter only', async () => {
    const texts = (await renderBlocks(acmPaper())).map(blockText);
    expect(texts).toContain('A');
    expect(texts).toContain('B');
    expect(texts.join('\n')).not.toContain('分');
  });

  it('marks code and subjective items as having no standard answer', async () => {
    for (const kind of NO_STANDARD_KINDS) {
      const text = (await renderBlocks(singleItemPaper(kind, '参考代码', '题面。'))).map(blockText).join('\n');
      expect(text, kind).toContain(NO_ANSWER);
      expect(text, kind).not.toContain('答案\uFF1A');
    }
  });
});
