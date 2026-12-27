import { domainPath } from '@/lib/domain-path';
import type { TeachType } from '@hydrooj/common';
import { parseTeachType } from '@hydrooj/common';
import { buildDocx } from '@/lib/docx';
import { downloadBlob } from '@/lib/download-zip';
import { getJson } from './api';
import { paperDocxBlocks, parseTeachPaperExport } from './paper-export-model';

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

export async function buildPaperWord(
  type: TeachType,
  id: string,
  answers: boolean,
  options?: PaperExportOptions,
): Promise<{ filename: string; blob: Blob }> {
  const sample = type !== 'practice' && options?.scope !== 'pool' ? currentSample(paperPath(type, id)) : undefined;
  const raw = await getJson(paperExportPath(type, id, answers, options), EXPORT_FAILED);
  const exported = parseTeachPaperExport(raw);
  if (exported.type !== type || exported.answers !== answers) throw new Error('试卷与请求的导出内容不符。');
  if (sample && exported.sampleId) {
    if (sample.sampleId && sample.sampleId !== exported.sampleId) throw new Error('组卷内容已变化，请重新抽取样卷。');
    sample.sampleId = exported.sampleId;
  }
  const blocks = await paperDocxBlocks(exported, new Map(), { requireImages: true });
  const blob = await buildDocx(blocks);
  const suffix = answers ? '答案卷' : '空白卷';
  const scope = options?.scope === 'pool' ? '-完整题池' : '';
  return { filename: `${exported.title}${scope}-${suffix}.docx`, blob };
}

export async function exportPaperWord(type: TeachType, id: string, answers: boolean, options?: PaperExportOptions): Promise<void> {
  const { filename, blob } = await buildPaperWord(type, id, answers, options);
  downloadBlob(filename, blob);
}
