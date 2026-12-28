import { isRecord, parseProblemKind } from '@hydrooj/common';
import type {
  TeachExportProblem, TeachExportStudent, TeachExportSubmission, TeachStudentExport, TeachStudentExportRequest, TeachStudentExportRoster,
} from '@hydrooj/common';
import { postJson } from './api';
import type { TeachContainerSummary } from './model';

type Target = Pick<TeachContainerSummary, 'type' | 'id'>;

function isId(input: unknown): input is number {
  return typeof input === 'number' && Number.isSafeInteger(input) && input > 0;
}

function strings(input: unknown): input is string[] {
  return Array.isArray(input) && input.every((value) => typeof value === 'string');
}

function score(input: unknown): input is number | null {
  return input === null || (typeof input === 'number' && Number.isFinite(input));
}

function isSubmission(input: unknown): input is TeachExportSubmission {
  return isRecord(input) && typeof input.rid === 'string' && input.rid !== ''
    && typeof input.lang === 'string' && typeof input.code === 'string'
    && score(input.score) && strings(input.subtasks);
}

function isProblem(input: unknown, papers: boolean): input is TeachExportProblem {
  if (!isRecord(input) || !isId(input.pid) || typeof input.title !== 'string'
    || (input.displayPid !== undefined && typeof input.displayPid !== 'string')
    || (input.label !== undefined && typeof input.label !== 'string')
    || !score(input.score) || !score(input.maxScore)
    || (input.withdrawn !== undefined && (input.withdrawn !== true || input.score !== null || input.maxScore !== null))
    || (input.status !== 'answered' && input.status !== 'unanswered' && input.status !== 'grading' && input.status !== 'judging')) {
    return false;
  }
  parseProblemKind(input.kind);
  if (!papers) return !Object.hasOwn(input, 'paper');
  const { paper } = input;
  return isRecord(paper) && typeof paper.statement === 'string'
    && (paper.statementSource === undefined || paper.statementSource === 'current' || paper.statementSource === 'issued')
    && (paper.options === null || strings(paper.options))
    && (paper.answer === null || typeof paper.answer === 'string')
    && Array.isArray(paper.submissions) && paper.submissions.every(isSubmission);
}

function isRosterStudent(input: unknown, groups: Set<string>): input is Record<string, unknown> & TeachStudentExportRoster['students'][number] {
  return isRecord(input) && isId(input.uid) && typeof input.uname === 'string' && typeof input.studentId === 'string'
    && typeof input.realName === 'string' && strings(input.groupIds) && input.groupIds.every((id) => groups.has(id))
    && new Set(input.groupIds).size === input.groupIds.length
    && (input.state === 'unstarted' || input.state === 'open' || input.state === 'closed');
}

function isStudent(input: unknown, groups: Set<string>, papers: boolean): input is TeachExportStudent {
  if (!isRosterStudent(input, groups)
    || !score(input.total) || !score(input.maxScore) || !Array.isArray(input.problems)) return false;
  if (input.state === 'unstarted') {
    return input.roundNo === null && input.total === null && input.maxScore === null && input.problems.length === 0;
  }
  if (!isId(input.roundNo) || input.total === null) return false;
  const seen = new Set<number>();
  for (const problem of input.problems) {
    if (!isProblem(problem, papers) || seen.has(problem.pid)) return false;
    seen.add(problem.pid);
  }
  return true;
}

const CHANGED = '导出名单已变化，请重新打开导出窗口核对。';

function parseGroups(raw: unknown[]) {
  const ids = new Set<string>();
  const groups = raw.map((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || !item.name
      || ids.has(item.id)) throw new TypeError('导出结果中的用户组无效。');
    ids.add(item.id);
    return { id: item.id, name: item.name };
  });
  return { ids, groups };
}

export async function loadStudentPreview(target: Target): Promise<TeachStudentExportRoster> {
  const raw = await postJson(`/teach/${target.type}/${target.id}/student-export`, { kind: 'preview' }, '读取导出名单失败。');
  if (!isRecord(raw) || raw.kind !== 'preview' || typeof raw.title !== 'string'
    || !Array.isArray(raw.students) || !Array.isArray(raw.groups)) throw new TypeError('导出名单格式无效。');
  const { ids, groups } = parseGroups(raw.groups);
  const seen = new Set<number>();
  const students = raw.students.map((entry: unknown) => {
    if (!isRosterStudent(entry, ids) || seen.has(entry.uid)) throw new TypeError('导出名单中的学生重复或信息不完整。');
    seen.add(entry.uid);
    return entry;
  });
  return { title: raw.title, groups, students };
}

export function parseStudentExport(raw: unknown, request: TeachStudentExportRequest): TeachStudentExport {
  if (!isRecord(raw) || raw.kind !== request.kind || raw.round !== request.round || typeof raw.title !== 'string'
    || typeof raw.exportedAt !== 'string' || !Number.isFinite(Date.parse(raw.exportedAt))
    || !Array.isArray(raw.students) || !Array.isArray(raw.groups)) throw new TypeError('导出结果与所选内容或轮次不符。');
  const { ids, groups } = parseGroups(raw.groups);
  const students = new Map<number, TeachExportStudent>();
  for (const entry of raw.students) {
    if (!isStudent(entry, ids, request.kind === 'papers') || students.has(entry.uid)) {
      throw new TypeError('导出结果中的学生重复或作答信息不完整。');
    }
    students.set(entry.uid, { ...entry, exportedAt: raw.exportedAt });
  }
  if (request.uids && (request.uids.length !== students.size || new Set(request.uids).size !== students.size)) {
    throw new Error(CHANGED);
  }
  return {
    kind: request.kind, round: request.round, title: raw.title, exportedAt: raw.exportedAt, groups,
    students: request.uids ? request.uids.map((uid) => {
      const member = students.get(uid);
      if (!member) throw new Error(CHANGED);
      return member;
    }) : [...students.values()],
  };
}

export async function loadStudentExport(target: Target, request: TeachStudentExportRequest): Promise<TeachStudentExport> {
  if (request.uids?.length === 0) throw new TypeError('所选范围内没有学生。');
  const raw = await postJson(`/teach/${target.type}/${target.id}/student-export`, { ...request }, '读取学生导出数据失败。');
  return parseStudentExport(raw, request);
}

/** Legacy exams replace the current paper on a retake. Both downloads must describe that same attempt. */
export function assertSameLegacyExamRounds(papers: TeachStudentExport, grades: TeachStudentExport): void {
  const rounds = new Map(papers.students.map((row) => [row.uid, row.roundNo]));
  for (const row of grades.students) {
    if (rounds.get(row.uid) !== row.roundNo) {
      throw new Error(`用户 ${row.uid} 的作答轮次已变化，请重新导出。`);
    }
  }
}

/** A group filter selects a union of students. Memberships outside that union never enter the files. */
export function selectExportGroups(data: TeachStudentExportRoster, groupIds: readonly string[]): TeachStudentExportRoster {
  if (!groupIds.length) return data;
  const selected = new Set(groupIds);
  const groups = data.groups.filter((group) => selected.has(group.id));
  if (groups.length !== selected.size) throw new Error(CHANGED);
  const students = data.students.flatMap((student) => {
    const matched = student.groupIds.filter((id) => selected.has(id));
    return matched.length ? [{ ...student, groupIds: matched }] : [];
  });
  return { ...data, groups, students };
}

// Each batch gets a fresh server permission check. A partial response cannot become a partial download.
export async function loadSelectedStudents(
  target: Target, request: Omit<TeachStudentExportRequest, 'uids'>, selection: TeachStudentExportRoster,
  groupIds: readonly string[], report?: (done: number, total: number) => void,
): Promise<TeachStudentExport> {
  const size = request.kind === 'papers' ? 32 : selection.students.length;
  const expected = new Map(selection.groups.map((group) => [group.id, group.name]));
  const students: TeachExportStudent[] = [];
  let last: TeachStudentExport | undefined;
  for (let offset = 0; offset < selection.students.length; offset += size) {
    const batch = selection.students.slice(offset, offset + size);
    const data = await loadStudentExport(target, { ...request, uids: batch.map((row) => row.uid) });
    if (data.title !== selection.title) throw new Error(CHANGED);
    const names = new Map(data.groups.map((group) => [group.id, group.name]));
    const relevant = new Set(groupIds);
    for (const [index, student] of data.students.entries()) {
      const original = batch[index];
      const matches = student.groupIds.filter((id) => !relevant.size || relevant.has(id));
      if (matches.length !== original.groupIds.length
        || matches.some((id) => !original.groupIds.includes(id) || expected.get(id) !== names.get(id))
        || student.uname !== original.uname || student.studentId !== original.studentId || student.realName !== original.realName
        || (student.state === 'unstarted') !== (original.state === 'unstarted')) {
        throw new Error(CHANGED);
      }
      students.push({ ...student, groupIds: matches });
    }
    last = data;
    report?.(students.length, selection.students.length);
  }
  if (!last) throw new Error('所选范围内没有学生。');
  return { ...last, groups: selection.groups, students };
}
