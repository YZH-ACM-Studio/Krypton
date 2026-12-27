import { domainPath } from '@/lib/domain-path';
import type { TeachType } from '@hydrooj/common';
import { parseTeachType } from '@hydrooj/common';
import { buildDocx } from '@/lib/docx';
import { downloadBlob } from '@/lib/download-zip';
import { getJson } from './api';
import { parseTeachPaperExport, preparePaperDocx } from './paper-export-model';

const EXPORT_FAILED = '导出试卷失败。';

export interface PaperExportOptions {
  scope?: 'sample' | 'pool';
  referenceCode?: boolean;
}

// Keep only the draw input and public layout fingerprint in this page, never an answer or a reference.
interface PaperSample {
  seed: string;
  sampleId?: string;
}

const samples = new Map<string, PaperSample>();

function paperPath(type: TeachType, id: string): string {
  return domainPath(`/teach/${parseTeachType(type)}/${id}/paper`);
}

function currentSample(path: string): PaperSample {
  let sample = samples.get(path);
  if (!sample) {
    sample = { seed: String(crypto.getRandomValues(new Uint32Array(1))[0]) };
    samples.set(path, sample);
  }
  return sample;
}

export function redrawPaperSample(type: TeachType, id: string): void {
  samples.delete(paperPath(type, id));
}

export function paperExportPath(type: TeachType, id: string, answers: boolean, options?: PaperExportOptions): string {
  const path = paperPath(type, id);
  const query = new URLSearchParams();
  if (answers) query.set('answers', '1');
  if (answers && options?.referenceCode) query.set('referenceCode', '1');
  if (options?.scope === 'pool') {
    query.set('scope', 'pool');
  } else if (type !== 'practice') {
    const sample = currentSample(path);
    query.set('sampleSeed', sample.seed);
    if (sample.sampleId) query.set('sampleId', sample.sampleId);
  }
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

export function openPaperPrint(type: TeachType, id: string, answers: boolean, options?: PaperExportOptions): void {
  window.open(paperExportPath(type, id, answers, options), '_blank');
}

export function paperExportErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return EXPORT_FAILED;
}

export async function buildPaperWords(
  type: TeachType,
  id: string,
  variant: 'blank' | 'answers' | 'both',
  options?: PaperExportOptions,
): Promise<Array<{ filename: string; blob: Blob }>> {
  const answers = variant === 'answers' || variant === 'both';
  const sample = type !== 'practice' && options?.scope !== 'pool' ? currentSample(paperPath(type, id)) : undefined;
  const raw = await getJson(paperExportPath(type, id, answers, options), EXPORT_FAILED);
  const exported = parseTeachPaperExport(raw);
  if (exported.type !== type || exported.answers !== answers) throw new Error('试卷与请求的导出内容不符。');
  if (sample?.sampleId && sample.sampleId !== exported.sampleId) throw new Error('组卷内容已变化，请重新抽取样卷。');
  if (sample && exported.sampleId) sample.sampleId = exported.sampleId;
  const render = await preparePaperDocx(exported, new Map(), { requireImages: true });
  const scope = options?.scope === 'pool' ? '-完整题池' : '';
  const files = [];
  for (const withAnswers of variant === 'both' ? [false, true] : [answers]) {
    const suffix = withAnswers ? '答案卷' : '空白卷';
    files.push({ filename: `${exported.title}${scope}-${suffix}.docx`, blob: await buildDocx(render(withAnswers)) });
  }
  return files;
}

export async function buildPaperWord(type: TeachType, id: string, answers: boolean, options?: PaperExportOptions) {
  const [file] = await buildPaperWords(type, id, answers ? 'answers' : 'blank', options);
  return file;
}

export async function exportPaperWord(type: TeachType, id: string, answers: boolean, options?: PaperExportOptions): Promise<void> {
  const { filename, blob } = await buildPaperWord(type, id, answers, options);
  downloadBlob(filename, blob);
}
