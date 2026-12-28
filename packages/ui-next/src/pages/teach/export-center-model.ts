import type { TeachStudentExport, TeachStudentExportRoster } from '@hydrooj/common';
import { buildZipBlob, downloadBlob, type ZipDownloadTarget } from '@/lib/download-zip';
import { buildXlsx } from '@/lib/xlsx';
import { gradesSheet, loadGrades, type ReadyGrades } from './grades-load';
import { selectGradeGroups } from './grades-model';
import { usesAcmScoring, type TeachWorkbenchPayload } from './model';
import { buildPaperWords, type PaperExportOptions } from './paper-export-actions';
import { assertSameLegacyExamRounds, loadSelectedStudents, loadStudentPreview, selectExportGroups } from './student-export-client';
import { studentGradeSheets } from './student-grade-sheets';
import { buildStudentPaperFiles } from './student-paper-files';

export interface GradeFilter {
  keys: Set<string>;
  groupId: string | null;
}

export type ExportPreview =
  | { kind: 'individual'; data: TeachStudentExportRoster }
  | { kind: 'table'; data: ReadyGrades };

export interface ExportOptions {
  blank: boolean;
  answers: boolean;
  grades: boolean;
  papers: boolean;
  round: 'scored' | 'latest';
  paper: PaperExportOptions;
}

export function individualScores({ container }: TeachWorkbenchPayload): boolean {
  return container.type !== 'practice' && container.participationMode === 'individual' && !usesAcmScoring(container);
}

export async function loadExportPreview(payload: TeachWorkbenchPayload): Promise<ExportPreview> {
  if (individualScores(payload)) {
    return { kind: 'individual', data: await loadStudentPreview(payload.container) };
  }
  const data = await loadGrades(payload, { forExport: true });
  if (data.truncated) throw new Error('名单已截断，无法导出完整成绩。');
  return { kind: 'table', data };
}

export function selectPreview(preview: ExportPreview, filter: GradeFilter | null, groupIds: string[]): ExportPreview {
  if (preview.kind === 'individual') {
    const data = selectExportGroups(preview.data, groupIds);
    const students = filter ? data.students.filter((row) => filter.keys.has(`user:${row.uid}`)) : data.students;
    return { kind: 'individual', data: { ...data, students } };
  }
  const groups = groupIds.length ? preview.data.groups.filter((group) => groupIds.includes(group.id)) : preview.data.groups;
  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  const rows = preview.data.rows.flatMap((row) => {
    if (filter && !filter.keys.has(row.key)) return [];
    if (!groupIds.length) return [row];
    const selected = selectGradeGroups(row, groupNames);
    return selected ? [selected] : [];
  });
  return { kind: 'table', data: { ...preview.data, rows, groups } };
}

export function selectionCounts(preview: ExportPreview) {
  if (preview.kind === 'table') return { total: preview.data.rows.length, started: 0, files: 0 };
  const started = preview.data.students.filter((student) => student.state !== 'unstarted');
  return {
    total: preview.data.students.length,
    started: started.length,
    files: started.reduce((count, student) => count + Math.max(1, student.groupIds.length), 0),
  };
}

function filename(title: string): string {
  return title.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
}

async function buildGradeFile(
  payload: TeachWorkbenchPayload, selection: ExportPreview, groupIds: string[], papers: TeachStudentExport | undefined,
): Promise<Blob> {
  if (selection.kind === 'table') {
    const fresh = await loadExportPreview(payload);
    if (fresh.kind !== 'table') throw new Error('计分方式已变化，请重新打开导出窗口。');
    if (groupIds.some((id) => !fresh.data.groups.some((group) => group.id === id))) {
      throw new Error('用户组已变化，请重新核对。');
    }
    const keys = new Set(selection.data.rows.map((row) => row.key));
    const current = selectPreview(fresh, { keys, groupId: null }, groupIds);
    if (current.kind !== 'table' || current.data.rows.length !== keys.size) throw new Error('成绩名单已变化，请重新核对。');
    return buildXlsx([gradesSheet(payload.container.title, current.data.columns, current.data.rows)]);
  }
  // A simultaneous scored paper and workbook must use exactly the same scores.
  const scored = papers?.round === 'scored' ? { ...papers, kind: 'grades' as const }
    : await loadSelectedStudents(payload.container, { kind: 'grades', round: 'scored' }, selection.data, groupIds);
  if (papers?.round === 'latest' && payload.container.rule === 'exam' && !payload.container.setCodePolicy) {
    assertSameLegacyExamRounds(papers, scored);
  }
  return buildXlsx(studentGradeSheets(scored));
}

export async function downloadTeachingFiles(
  payload: TeachWorkbenchPayload, options: ExportOptions, selection: ExportPreview | null,
  groupIds: string[], report: (message: string) => void,
): Promise<void> {
  const { container } = payload;
  const title = filename(container.title);
  const files: ZipDownloadTarget[] = [];
  if (options.grades || options.papers) {
    if (!selection || !selectionCounts(selection).total) throw new Error('所选范围内没有学生或队伍。');
    let students: TeachStudentExport | undefined;
    if (options.papers) {
      if (selection.kind !== 'individual' || !selectionCounts(selection).started) throw new Error('所选范围内没有已开卷的学生。');
      report('正在读取已保存的作答…');
      students = await loadSelectedStudents(container, { kind: 'papers', round: options.round }, selection.data, groupIds,
        (done, total) => report(`正在读取答卷 ${done} / ${total}`));
    }
    if (options.grades) {
      report('正在生成 Excel…');
      files.push({
        name: `${title}-${container.type === 'practice' ? '进度' : '成绩'}.xlsx`,
        content: await buildGradeFile(payload, selection, groupIds, students),
      });
    }
    if (students) {
      report('正在生成分组答卷…');
      const papers = await buildStudentPaperFiles(students);
      if (papers.length !== selectionCounts(selection).files) throw new Error('答卷份数与预览不一致，请重新核对名单。');
      for (const paper of papers) files.push({ ...paper, name: filesPrefix(options) + paper.name });
    }
  }
  if (options.blank || options.answers) {
    const variant = options.blank && options.answers ? 'both' : options.answers ? 'answers' : 'blank';
    report(variant === 'both' ? '正在生成空白卷和标准答案卷…' : options.answers ? '正在生成标准答案卷…' : '正在生成空白卷…');
    const papers = await buildPaperWords(container.type, container.id, variant, options.paper);
    for (const file of papers) files.push({ name: filename(file.filename), content: file.blob });
  }
  if (!files.length) throw new Error('请至少选择一项导出内容。');
  if (!options.papers && files.length === 1 && files[0].content instanceof Blob) {
    downloadBlob(files[0].name, files[0].content);
    return;
  }
  report('正在打包文件…');
  downloadBlob(`${title}-${filesPrefix(options) ? '导出资料' : '学生答卷'}.zip`, await buildZipBlob(files));
}

function filesPrefix(options: ExportOptions): string {
  return options.blank || options.answers || options.grades ? '学生答卷/' : '';
}
