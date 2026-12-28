import { isRecord } from '@hydrooj/common';
import { gradeCellValue, xlsxSheetName } from '@/lib/xlsx';
import type { XlsxSheet } from '@/lib/xlsx';
import { getJson, teachApi } from '@/pages/teach/api';
import {
  buildGrades,
  buildPracticeGrades,
  parsePracticeRoster,
  parseScoreboard,
} from '@/pages/teach/grades-model';
import type { GradeColumn, GradeRow, PracticePassProblem, PracticeRosterMember } from '@/pages/teach/grades-model';
import { effectiveTeachCapabilities, parseTeachParticipants, usesAcmScoring } from '@/pages/teach/model';
import type { TeachParticipant, TeachParticipantsPayload, TeachWorkbenchPayload } from '@/pages/teach/model';
import { paperFromPayload } from '@/pages/teach/paper';

const LOAD_FAILED = '读取成绩失败';

export interface NamedGroup {
  id: string;
  name: string;
}

export interface PracticeGradeFacts {
  membersByUid: Map<number, PracticeRosterMember>;
  problems: PracticePassProblem[];
}

export interface ReadyGrades {
  columns: GradeColumn[];
  rows: GradeRow[];
  groups: NamedGroup[];
  truncated: boolean;
  practice: PracticeGradeFacts | null;
}

/** `parseTeachParticipants` drops P15 `problems`. Grades still need those facts. */
function attachProblemFacts(raw: unknown, parsed: TeachParticipantsPayload): TeachParticipantsPayload {
  if (!isRecord(raw) || !Array.isArray(raw.participants)) return parsed;
  const byUid = new Map<number, unknown>();
  for (const item of raw.participants) {
    if (!isRecord(item) || typeof item.uid !== 'number' || !Number.isSafeInteger(item.uid)) continue;
    if (Object.hasOwn(item, 'problems')) byUid.set(item.uid, item.problems);
  }
  if (byUid.size === 0) return parsed;
  const participants = parsed.participants.map((person): TeachParticipant => {
    if (!byUid.has(person.uid)) return person;
    const copy = { ...person };
    Reflect.set(copy, 'problems', byUid.get(person.uid));
    return copy;
  });
  return { ...parsed, participants };
}

function uniqueGroups(groups: readonly NamedGroup[]): NamedGroup[] {
  const known = new Map<string, string>();
  const ordered: NamedGroup[] = [];
  for (const group of groups) {
    const existing = known.get(group.id);
    if (existing === undefined) {
      known.set(group.id, group.name);
      ordered.push(group);
      continue;
    }
    if (existing !== group.name) throw new TypeError(`用户组 ${group.id} 的名称不一致`);
  }
  return ordered;
}

function rosterGroups(members: readonly PracticeRosterMember[]): NamedGroup[] {
  const pairs: NamedGroup[] = [];
  for (const member of members) {
    member.groupIds.forEach((id, index) => {
      const name = member.groups[index];
      if (name === undefined || name === '') throw new TypeError(`花名册用户组 ${id} 没有名称`);
      pairs.push({ id, name });
    });
  }
  return uniqueGroups(pairs);
}

function accountColumns(columns: GradeColumn[], team: boolean): GradeColumn[] {
  return columns.filter(({ key }) => key !== 'studentId' && key !== 'group').map((column) =>
    column.key === 'name' ? { ...column, header: team ? '队伍' : '用户名' } : column);
}

export async function loadGrades(payload: TeachWorkbenchPayload, options?: { forExport: boolean }): Promise<ReadyGrades> {
  const { canViewGrades, canViewRoster } = effectiveTeachCapabilities(payload.capabilities);
  if (options?.forExport && !canViewGrades) throw new Error('你没有查看本场成绩的权限。');
  const accountsOnly = canViewGrades && !canViewRoster;
  const query = accountsOnly ? '?grades=accounts' : options?.forExport ? '?grades=roster' : '';
  const paper = paperFromPayload(payload.paper, payload.container);
  if (payload.container.type === 'practice') {
    const raw = await getJson(`/problem-sets/${encodeURIComponent(payload.container.id)}/roster${query}`, LOAD_FAILED);
    const roster = parsePracticeRoster(raw);
    if (accountsOnly && roster.members.some((member) => member.studentId || member.realName || member.groupIds.length)) {
      throw new TypeError('练习进度包含未授权的花名册信息。');
    }
    const groups = rosterGroups(roster.members);
    const built = buildPracticeGrades({
      paper,
      roster,
      groupsById: new Map(groups.map((group) => [group.id, group.name])),
      accountsOnly,
    });
    return {
      ...built,
      columns: accountsOnly ? accountColumns(built.columns, false) : built.columns,
      groups,
      practice: {
        membersByUid: new Map(roster.members.map((member) => [member.uid, member])),
        problems: roster.rosterProblems,
      },
    };
  }
  const path = teachApi.participants(payload.container.type, payload.container.id);
  const acm = usesAcmScoring(payload.container);
  const scores = acm ? 'acm' : payload.container.setCodePolicy != null ? 'paper' : null;
  let participantsRaw: unknown;
  let boardRaw: unknown;
  if (scores) {
    // Student standings can be frozen or hide both the totals and the problem columns.
    participantsRaw = await getJson(`${path}?grades=${accountsOnly ? 'accounts' : 'roster'}&scores=${scores}`, LOAD_FAILED);
    boardRaw = participantsRaw;
  } else {
    const scoreboard = payload.container.links.scoreboard;
    if (!scoreboard) throw new TypeError('成绩页缺少排行榜链接');
    const live = canViewGrades && ['oi', 'ioi', 'exam'].includes(payload.container.rule);
    const boardUrl = live ? `${scoreboard}${scoreboard.includes('?') ? '&' : '?'}realtime=true` : scoreboard;
    [participantsRaw, boardRaw] = await Promise.all([getJson(path + query, LOAD_FAILED), getJson(boardUrl, LOAD_FAILED)]);
  }
  const participants = attachProblemFacts(participantsRaw, parseTeachParticipants(participantsRaw));
  const groups = uniqueGroups(participants.groups);
  const board = parseScoreboard(boardRaw);
  const team = payload.container.participationMode === 'team';
  if (scores && (board.columns.length !== paper.items.length || board.columns.some((column, i) => column.docId !== paper.items[i].docId))) {
    throw new TypeError('题目已变化，请重新打开成绩页。');
  }
  if (scores && (!isRecord(boardRaw) || boardRaw.participationMode !== payload.container.participationMode
    || board.rows.some((row) => (row.teamName !== null) !== team))) {
    throw new TypeError('参赛方式已变化，请重新打开成绩页。');
  }
  if (accountsOnly && (groups.length || participants.participants.some((p) => !p.attended || p.studentId || p.realName || p.groupIds.length))) {
    throw new TypeError('成绩包含未授权的花名册信息。');
  }
  if (accountsOnly && !team) {
    // A scoreboard may display real names. Account labels must come from the grade projection.
    const attending = new Set(participants.participants.map(({ uid }) => uid));
    board.rows = board.rows.filter((row) => row.uid !== null && attending.has(row.uid));
  }
  const built = buildGrades({
    type: payload.container.type,
    rule: payload.container.rule,
    paper,
    participants,
    teamMode: team,
    board,
    accountsOnly,
    roster: null,
    groupsById: new Map(groups.map((group) => [group.id, group.name])),
  });
  return { ...built, columns: accountsOnly ? accountColumns(built.columns, team) : built.columns, groups, practice: null };
}

function columnSpec(column: GradeColumn, index: number): { key: string; header: string } {
  if (typeof column !== 'object' || column === null) throw new TypeError(`成绩列无效：${index + 1}`);
  if (typeof column.key !== 'string' || column.key === '') throw new TypeError(`成绩列无效：${index + 1}`);
  if (typeof column.header !== 'string') throw new TypeError('成绩列表头无效');
  return { key: column.key, header: column.header };
}

function sheetCell(row: GradeRow, key: string): ReturnType<typeof gradeCellValue> {
  if (typeof row !== 'object' || row === null || typeof row.cells !== 'object' || row.cells === null) {
    throw new TypeError(`成绩单元格缺失：${key}`);
  }
  const text = row.cells[key];
  if (typeof text !== 'string') throw new TypeError(`成绩单元格缺失：${key}`);
  if (text === '' || text === '—') return null;
  if (key === 'total') return row.totalScore ?? text;
  if (key === 'late' || key === 'rank' || key === 'formalScore' || key === 'progress'
    || key.startsWith('kind:') || key.startsWith('problem:') || key.startsWith('practiceScore:')) {
    return gradeCellValue(text);
  }
  return text;
}

/** Identifiers and labels stay text even when they consist entirely of digits. */
export function gradesSheet(title: string, columns: GradeColumn[], rows: GradeRow[]): XlsxSheet {
  if (typeof title !== 'string') throw new TypeError('成绩表名无效');
  if (!Array.isArray(columns) || !Array.isArray(rows)) throw new TypeError('成绩导出无效');
  const specs = columns.map((column, index) => columnSpec(column, index));
  return {
    name: xlsxSheetName(title, new Set<string>()),
    rows: [
      specs.map((column) => column.header),
      ...rows.map((row) => specs.map((column) => sheetCell(row, column.key))),
    ],
  };
}
