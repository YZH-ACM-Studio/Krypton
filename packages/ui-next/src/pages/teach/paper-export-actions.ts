import { domainPath } from '@/lib/domain-path';
import type { TeachType } from '@hydrooj/common';
import { parseTeachType } from '@hydrooj/common';
import { buildDocx } from '@/lib/docx';
import { downloadBlob } from '@/lib/download-zip';
import { getJson } from './api';
import { paperDocxBlocks, parseTeachPaperExport } from './paper-export-model';

const EXPORT_FAILED = '导出试卷失败。';

export function paperExportPath(type: TeachType, id: string, answers: boolean): string {
  const path = domainPath(`/teach/${parseTeachType(type)}/${id}/paper`);
  if (!answers) return path;
  return `${path}?answers=1`;
}

export function openPaperPrint(type: TeachType, id: string, answers: boolean): void {
  window.open(paperExportPath(type, id, answers), '_blank');
}

export function paperExportErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return EXPORT_FAILED;
}

export async function exportPaperWord(type: TeachType, id: string, answers: boolean): Promise<void> {
  const raw = await getJson(paperExportPath(type, id, answers), EXPORT_FAILED);
  const exported = parseTeachPaperExport(raw);
  const blocks = await paperDocxBlocks(exported, new Map());
  const blob = await buildDocx(blocks);
  const suffix = answers ? '答案卷' : '空白卷';
  downloadBlob(`${exported.title}-${suffix}.docx`, blob);
}
