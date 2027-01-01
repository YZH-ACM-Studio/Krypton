// @vitest-environment node
import type { ProblemKind, TeachType } from '@hydrooj/common';
import { describe, expect, it } from 'vitest';
import { readZip } from '../lib/read-zip';
import { buildXlsx } from '@/lib/xlsx';
import { gradesSheet } from '@/pages/teach/grades-load';
import {
  buildGrades,
  gradesCsv,
  parseScoreboard,
  type GradeColumn,
  type GradeRow,
  type PracticeRosterMember,
} from '@/pages/teach/grades-model';
import { summarySheets } from '@/pages/teach/grades-summary';
import type { TeachPaper, TeachParticipant, TeachParticipantsPayload } from '@/pages/teach/model';
import { paperFromPayload, type PaperState } from '@/pages/teach/paper';

const DASH = '\u2014';
const DOT = '\u00B7';
const CHECK = '<span class="icon icon-check"></span>\n00:01:02';

/** lockAt pending markup written by contest scoreboard rows. */
function pendingMarkup(count: number): string {
  return `<span style="color:orange">+${count}</span>`;
}

interface BoardCell {
  type: string;
  value?: string | number;
  raw?: unknown;
  score?: number;
  formalSubmitted?: boolean;
  hover?: string;
  team?: { name: string; captainUid: number; memberUids: number[] };
}

/** P15 journal facts. Keys are the numeric problem id (`String(docId)`), not the display pid. */
interface ProblemFact {
  submits: number;
  late: boolean;
}

type GradePerson = TeachParticipant & {
  problems: Record<string, ProblemFact>;
};

function problem(docId: number, kind: ProblemKind, score: number | null, title = `题目 ${docId}`): TeachPaper['problems'][number] {
  return {
    docId,
    pid: `P${docId}`,
    title,
    kind,
    score,
    hidden: false,
    mine: false,
    difficulty: null,
  };
}

function stage(id: number, title: string, pids: number[]): NonNullable<TeachPaper['stages']>[number] {
  return { id, title, requireIds: [], pids };
}

function paperOf(
  type: TeachType,
  rule: string,
  problems: TeachPaper['problems'],
  stages: TeachPaper['stages'] = null,
  quotas: TeachPaper['examPaperQuotas'] = null,
): PaperState {
  return paperFromPayload({ problems, stages, examPaperQuotas: quotas }, { type, rule });
}

function person(partial: Pick<TeachParticipant, 'uid' | 'studentId' | 'realName'> & Partial<GradePerson>): GradePerson {
  return {
    uname: `user${partial.uid}`,
    groupIds: [],
    attended: true,
    startAt: null,
    finalizedAt: null,
    lastSubmitAt: null,
    late: false,
    problems: {},
    ...partial,
  };
}

function people(list: TeachParticipant[], groups: TeachParticipantsPayload['groups'] = []): TeachParticipantsPayload {
  return { participants: list, groups };
}

function scoreCell(value: string, score?: number): BoardCell {
  // Real scoreboard record cells also carry hover. A parser must tolerate it.
  const cell: BoardCell = { type: 'record', value, hover: '' };
  if (score !== undefined) cell.score = score;
  return cell;
}

function scoreboard(rows: BoardCell[][]): { rows: BoardCell[][] } {
  return { rows };
}

function requireColumn(columns: GradeColumn[], header: string): GradeColumn {
  const column = columns.find((item) => item.header === header);
  expect(column, header).toBeTruthy();
  if (!column) throw new TypeError(`missing column ${header}`);
  return column;
}

function cellText(row: GradeRow, columns: GradeColumn[], header: string): string {
  const column = requireColumn(columns, header);
  expect(Object.hasOwn(row.cells, column.key), header).toBe(true);
  return row.cells[column.key] ?? '';
}

function toneAt(row: GradeRow, columns: GradeColumn[], header: string): 'success' | 'danger' | null {
  const column = requireColumn(columns, header);
  return row.tones[column.key] ?? null;
}

function columnBy(columns: GradeColumn[], pattern: RegExp): GradeColumn {
  const found = columns.filter((column) => pattern.test(column.header));
  expect(found, pattern.source).toHaveLength(1);
  const column = found[0];
  if (!column) throw new TypeError(`missing column ${pattern.source}`);
  return column;
}

function cellBy(row: GradeRow, columns: GradeColumn[], pattern: RegExp): string {
  const column = columnBy(columns, pattern);
  expect(Object.hasOwn(row.cells, column.key), pattern.source).toBe(true);
  return row.cells[column.key] ?? '';
}

function toneBy(row: GradeRow, columns: GradeColumn[], pattern: RegExp): 'success' | 'danger' | null {
  const column = columnBy(columns, pattern);
  return row.tones[column.key] ?? null;
}

/** Score cells may keep a second display line; the graded value is the first line. */
function scoreOf(text: string): string {
  return (text.split('\n')[0] ?? '').trim();
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? '';
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === ',') {
      cells.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells;
}

function rowNamed(rows: GradeRow[], name: string): GradeRow {
  const row = rows.find((item) => item.name === name);
  expect(row, name).toBeTruthy();
  if (!row) throw new TypeError(`missing row ${name}`);
  return row;
}

function headers(columns: GradeColumn[]): string[] {
  return columns.map((column) => column.header);
}

function penalty(solved: string, time: string): string {
  return `${solved} ${DOT} ${time}`;
}

function gradesFor(input: {
  type: TeachType;
  rule: string;
  paper: PaperState;
  participants: TeachParticipantsPayload | null;
  board: { rows: BoardCell[][] } | null;
  roster: unknown | null;
  groupsById: Map<string, string>;
}): { columns: GradeColumn[]; rows: GradeRow[] } {
  const board = input.board === null ? null : parseScoreboard(input.board);
  return buildGrades({
    type: input.type,
    rule: input.rule,
    paper: input.paper,
    participants: input.participants,
    board,
    roster: input.roster,
    groupsById: input.groupsById,
  });
}

function csvBody(csv: string): string {
  expect(csv.charCodeAt(0)).toBe(0xfeff);
  return csv.slice(1).replaceAll('\r\n', '\n');
}

function csvLines(csv: string): string[] {
  const lines = csvBody(csv).split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function sheetColumn(key: string, header: string): GradeColumn {
  return { key, header, align: 'left' };
}

function sheetRow(cells: Record<string, string>): GradeRow {
  return {
    key: 'row-1',
    totalScore: null,
    studentId: '',
    name: '',
    groupNames: '',
    groupIds: [],
    searchText: '',
    cells,
    tones: {},
    attempts: {},
  };
}

describe('teach grades model', () => {
  it('exports official points across drawn exams and homework, keeping identities as text', async () => {
    const participants = people([
      person({ uid: 41, studentId: '001', realName: '123', groupIds: ['g'] }),
      person({ uid: 93, studentId: '001', realName: '乙' }),
      person({ uid: 94, studentId: '12345678901234567890', realName: '丙', attended: false }),
    ]);
    const header = [{ type: 'user', value: 'User' }, { type: 'total_score', value: 'Total' }];
    const grades = (type: 'exam' | 'homework', rows: BoardCell[][]) => ({
      ...buildGrades({
        type, rule: type,
        paper: paperOf(type, type, [problem(101, 'programming', 100)], null, type === 'exam' ? { programming: 1 } : null),
        board: parseScoreboard({ rows: [header, ...rows] }),
        participants, roster: null, groupsById: new Map([['g', '002']]),
      }),
      groups: [], practice: null,
    });
    const exam = grades('exam', [
      [{ type: 'user', raw: 41, value: 'first' }, { type: 'total_score', value: '80/100', score: 80 }],
      [{ type: 'user', raw: 93, value: 'second' }, { type: 'total_score', value: '0/75', score: 0 }],
    ]);
    const assignment = grades('homework', [
      [{ type: 'user', raw: 41, value: 'first' }, { type: 'string', value: 50 }],
      [{ type: 'user', raw: 94, value: 'third', formalSubmitted: false }, { type: 'total_score', value: '0/100', score: 0 }],
    ]);
    expect(exam.rows.find((row) => row.key === 'user:41')?.cells.total).toBe('80/100');
    const sheets = summarySheets([{ title: '抽题', grades: exam }, { title: '作业', grades: assignment }]);
    expect(sheets[0].rows).toEqual([
      ['学号', '姓名', '抽题', '作业', '合计'],
      ['001', '123', 80, 50, 130],
      ['001', '乙', 0, null, 0],
      ['12345678901234567890', '丙', null, null, 0],
    ]);
    expect(sheets[1].rows[1]).toEqual(['001', '123', '002', 80, '未开考']);
    expect(assignment.rows.find((row) => row.key === 'user:94')?.totalScore).toBeNull();
    const xml = readZip(new Uint8Array(await (await buildXlsx(sheets)).arrayBuffer())).get('xl/worksheets/sheet2.xml');
    expect(xml).toContain('t="inlineStr"><is><t xml:space="preserve">001</t>');
    expect(xml).toContain('t="inlineStr"><is><t xml:space="preserve">12345678901234567890</t>');
    expect(xml).toContain('<c r="D2"><v>80</v></c>');
  });

  it('exports official ACM solved counts across homework and exams, separating zero, no round and practice only', async () => {
    const participants = people([
      person({ uid: 11, studentId: '001', realName: '甲' }),
      person({ uid: 12, studentId: '002', realName: '乙' }),
      person({ uid: 13, studentId: '003', realName: '丙' }),
      person({ uid: 14, studentId: '004', realName: '丁', attended: false }),
    ]);
    const grades = (type: 'exam' | 'homework') => {
      const practice = type === 'homework';
      const header = [{ type: 'user', value: 'User' }, { type: 'solved', value: 'Solved' }, { type: 'time', value: 'Penalty' },
        { type: 'problem', value: 'A', raw: 101, ...(practice && { practiceColumn: 'code' }) }];
      const entry = (uid: number, solved: number | null, practiceOnly = false) => [
        { type: 'user', raw: uid, value: `user${uid}`, formalSubmitted: solved !== null, practiceOnly },
        { type: 'solved', value: practiceOnly ? '' : String(solved ?? 0) },
        { type: 'time', value: solved ? '00:01:02' : '00:00:00' },
        { type: 'record', value: solved ? '+\n00:01:02' : '', ...(practice && { practice: { formal: solved, best: 1, pending: false } }) },
      ];
      return {
        ...buildGrades({
          type, rule: type, setCodePolicy: 'acm', paper: paperOf(type, type, [problem(101, 'programming', null)]),
          board: parseScoreboard({ rows: [header, entry(11, 1), entry(12, 0), entry(13, null), ...(practice ? [entry(14, null, true)] : [])] }),
          participants, roster: null, groupsById: new Map(),
        }),
        groups: [], practice: null,
      };
    };
    const sheets = summarySheets([{ title: '作业', grades: grades('homework') }, { title: '考试', grades: grades('exam') }]);
    expect(sheets[0].rows).toEqual([
      ['学号', '姓名', '作业', '考试', '合计'],
      ['001', '甲', 1, 1, 2],
      ['002', '乙', 0, 0, 0],
      ['003', '丙', null, null, 0],
      ['004', '丁', null, null, 0],
    ]);
    const workbook = readZip(new Uint8Array(await (await buildXlsx(sheets)).arrayBuffer()));
    const xml = workbook.get('xl/worksheets/sheet1.xml');
    expect(xml).toContain('<c r="C2"><v>1</v></c>');
    expect(xml).toContain('<c r="D3"><v>0</v></c>');
    expect(xml).not.toMatch(/<c r="[CD][45]"><v>/);
  });

  it('rejects malformed official ACM solved counts and keeps IOI points when solved is a tiebreak', () => {
    const header = [{ type: 'user', value: 'User' }, { type: 'solved', value: 'Solved' }];
    const user = { type: 'user', raw: 7, value: 'student7' };
    for (const value of ['', '-1', '0.5', 'x']) {
      expect(() => parseScoreboard({ rows: [header, [user, { type: 'solved', value }]] })).toThrow('通过数');
    }
    const board = parseScoreboard({ rows: [
      [...header, { type: 'total_score', value: 'Total' }],
      [user, { type: 'solved', value: '1' }, { type: 'total_score', value: '97' }],
    ] });
    expect(board.rows[0].totalScore).toBe(97);
  });

  it('reopens a missed student’s CSV and XLSX with a blank official grade and numeric practice score', async () => {
    const header = [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }, { type: 'total_score', value: 'Total' },
      { type: 'problem', value: 'A', raw: 101, practiceColumn: 'code' }];
    const missed = [{ type: 'rank', value: '' }, { type: 'user', value: 'student7', raw: 7, practiceOnly: true, formalSubmitted: false },
      { type: 'total_score', value: '' }, { type: 'record', value: '', practice: { formal: null, best: 100, pending: false } }];
    const table = buildGrades({ type: 'homework', rule: 'homework', paper: paperOf('homework', 'homework', [problem(101, 'programming', 100)]),
      board: parseScoreboard({ rows: [header, missed] }), participants: people([person({ uid: 7, studentId: '070', realName: '小林', attended: false })]),
      roster: null, groupsById: new Map() });
    const keys = ['formalStatus', 'formalScore', 'practiceState:101', 'practiceScore:101'];
    const indexes = keys.map((key) => table.columns.findIndex((c) => c.key === key));
    expect(indexes.every((i) => i >= 0)).toBe(true);
    expect(indexes.every((i) => table.columns[i]?.exportOnly === true)).toBe(true);
    expect(table.rows[0]?.practice?.['problem:101']).toEqual({ formal: null, best: 100, pending: false, onPaper: true });
    expect(table.rows[0]?.practiceSummary).toEqual({ formalSubmitted: false, practiceOnly: true, bestTotal: 100, pending: false });
    const csv = csvLines(gradesCsv(table.columns, table.rows)).map(parseCsvLine);
    expect(indexes.map((i) => csv[1][i])).toEqual(['未交', '', '已补', '100']);
    const sheet = gradesSheet('作业', table.columns, table.rows);
    expect(indexes.map((i) => sheet.rows[1][i])).toEqual(['未交', null, '已补', 100]);
    const book = readZip(new Uint8Array(await (await buildXlsx([sheet])).arrayBuffer()));
    const xml = book.get('xl/worksheets/sheet1.xml');
    expect(xml).toContain('未交');
    expect(xml).toContain('已补');
    expect(xml).toMatch(/<c [^>]*><v>100<\/v><\/c>/);
  });
  it('orders oi columns and rows by numeric rank', () => {
    const groupsById = new Map([['g1', '计科 2401']]);
    const table = gradesFor({
      type: 'oi',
      rule: 'oi',
      paper: paperOf('oi', 'oi', [
        problem(101, 'programming', 100),
        problem(102, 'programming', 100),
        problem(103, 'programming', 100),
      ]),
      participants: people([
        person({ uid: 20, uname: 'wanghao', studentId: '240200', realName: '王浩然', groupIds: ['g1'] }),
        person({ uid: 30, studentId: '240100', realName: '李明' }),
        person({ uid: 40, studentId: '240050', realName: '赵一鸣' }),
        person({ uid: 41, studentId: '240080', realName: '周子涵' }),
      ]),
      board: scoreboard([
        [
          { type: 'rank', value: '#' },
          { type: 'user', value: 'User' },
          { type: 'total_score', value: 'Total Score' },
          { type: 'problem', value: 'A', raw: 101 },
          { type: 'problem', value: 'B', raw: 102 },
          { type: 'problem', value: 'C', raw: 103 },
        ],
        [
          { type: 'rank', value: '2' },
          { type: 'user', value: 'wanghao', raw: 20 },
          { type: 'total_score', value: 100 },
          scoreCell(`100${pendingMarkup(1)}`, 40),
          scoreCell('0', 0),
          scoreCell(`-${pendingMarkup(2)}`),
        ],
        [
          { type: 'rank', value: '10' },
          { type: 'user', value: 'liming', raw: 30 },
          { type: 'total_score', value: 80 },
          scoreCell('40', 40),
          scoreCell('40', 40),
          scoreCell('0', 0),
        ],
        [
          { type: 'rank', value: '1' },
          { type: 'user', value: 'root', raw: 99 },
          { type: 'total_score', value: 100 },
          scoreCell('50', 50),
          scoreCell('50', 50),
          scoreCell('0', 0),
        ],
      ]),
      roster: null,
      groupsById,
    });

    expect(headers(table.columns)).toEqual(['学号', '姓名', '用户组', '#', 'A', 'B', 'C', '总分']);
    expect(table.rows.map((row) => row.name)).toEqual(['root', '王浩然', '李明', '赵一鸣', '周子涵']);
    expect(new Set(table.rows.map((row) => row.key)).size).toBe(table.rows.length);

    const root = rowNamed(table.rows, 'root');
    expect(root.studentId).toBe('');
    expect(root.groupNames).toBe('');
    expect(root.groupIds).toEqual([]);
    expect(cellText(root, table.columns, '#')).toBe('1');

    const wang = rowNamed(table.rows, '王浩然');
    expect(wang.studentId).toBe('240200');
    expect(wang.groupNames).toBe('计科 2401');
    expect(wang.groupIds).toEqual(['g1']);
    expect(cellText(wang, table.columns, '#')).toBe('2');
    expect(cellText(wang, table.columns, 'A')).toBe('100');
    expect(toneAt(wang, table.columns, 'A')).toBe('success');
    expect(cellText(wang, table.columns, 'B')).toBe('0');
    expect(toneAt(wang, table.columns, 'B')).toBe('danger');
    expect(cellText(wang, table.columns, 'C')).toBe(DASH);
    expect(toneAt(wang, table.columns, 'C')).toBeNull();

    expect(cellText(rowNamed(table.rows, '李明'), table.columns, '#')).toBe('10');
    const absent = rowNamed(table.rows, '赵一鸣');
    expect(absent.studentId).toBe('240050');
    expect(cellText(absent, table.columns, 'A')).toBe(DASH);
    expect(cellText(absent, table.columns, 'B')).toBe(DASH);
    expect(cellText(absent, table.columns, '总分')).toBe(DASH);
    expect(toneAt(absent, table.columns, 'A')).toBeNull();
  });

  it('sums undrawn exam kinds into pta columns and shows the hand-in time', () => {
    const started = '2026-10-24T06:10:00.000Z';
    const table = gradesFor({
      type: 'exam',
      rule: 'exam',
      paper: paperOf('exam', 'exam', [
        problem(202, 'single', 5),
        problem(203, 'single', 3),
        problem(201, 'true_false', 2),
        problem(204, 'true_false', 2),
        problem(205, 'multi', 4),
      ]),
      participants: people([
        person({
          uid: 12,
          studentId: '240199',
          realName: '赵一鸣',
          groupIds: ['g1'],
          startAt: started,
          finalizedAt: '2026-10-24T07:00:00.000Z',
        }),
        person({ uid: 10, studentId: '240101', realName: '陈思远', groupIds: ['g1'], startAt: started }),
        person({ uid: 11, studentId: '240050', realName: '林雨桐', groupIds: ['g2'] }),
        person({ uid: 8, studentId: '240080', realName: '周子涵', groupIds: ['g2'] }),
      ], [
        { id: 'g1', name: '计科 2401' },
        { id: 'g2', name: '计科 2402' },
      ]),
      board: scoreboard([
        [
          { type: 'rank', value: '#' },
          { type: 'user', value: 'User' },
          { type: 'total_score', value: 'Total Score' },
          { type: 'problem', value: 'A', raw: 202 },
          { type: 'problem', value: 'B', raw: 203 },
          { type: 'problem', value: 'C', raw: 201 },
          { type: 'problem', value: 'D', raw: 204 },
          { type: 'problem', value: 'E', raw: 205 },
        ],
        [
          { type: 'rank', value: '2' },
          { type: 'user', value: 'chen', raw: 10 },
          { type: 'total_score', value: 5 },
          scoreCell(`5${pendingMarkup(1)}`, 100),
          scoreCell('3', 3),
          scoreCell('2', 2),
          scoreCell(`-${pendingMarkup(1)}`),
          scoreCell(`-${pendingMarkup(3)}`),
        ],
        [
          { type: 'rank', value: '1' },
          { type: 'user', value: 'zhao', raw: 12 },
          { type: 'total_score', value: 16 },
          scoreCell('5', 5),
          scoreCell('3', 3),
          scoreCell('2', 2),
          scoreCell('2', 2),
          scoreCell('4', 4),
        ],
        [
          { type: 'rank', value: '10' },
          { type: 'user', value: 'root', raw: 99 },
          { type: 'total_score', value: 0 },
          scoreCell('0', 0),
          scoreCell('0', 0),
          scoreCell('0', 0),
          scoreCell('0', 0),
          scoreCell('0', 0),
        ],
      ]),
      roster: null,
      groupsById: new Map([['g1', '计科 2401'], ['g2', '计科 2402']]),
    });

    expect(headers(table.columns)[0]).toBe('学生');
    expect(headers(table.columns).join('\n')).toContain('1-1~1-2');
    expect(headers(table.columns).join('\n')).toContain('2-1~2-2');
    expect(headers(table.columns).join('\n')).toContain('3-1~3-1');
    expect(headers(table.columns)).toContain('交卷时间');
    expect(headers(table.columns)).not.toContain('状态');
    expect(headers(table.columns)).not.toContain('学号');
    expect(headers(table.columns)).not.toContain('用户组');
    expect(table.columns.filter((column) => column.header.includes('1-') || column.header.includes('2-') || column.header.includes('3-')).length).toBe(3);
    expect(table.rows.map((row) => row.name)).toEqual(['赵一鸣', '陈思远', 'root', '林雨桐', '周子涵']);

    const full = rowNamed(table.rows, '赵一鸣');
    expect(full.groupNames).toBe('计科 2401');
    expect(full.studentId).toBe('240199');
    expect(scoreOf(cellBy(full, table.columns, /单选题/))).toBe('8');
    expect(toneBy(full, table.columns, /单选题/)).toBe('success');
    expect(scoreOf(cellBy(full, table.columns, /判断题/))).toBe('4');
    expect(toneBy(full, table.columns, /判断题/)).toBe('success');
    expect(scoreOf(cellBy(full, table.columns, /多选题/))).toBe('4');
    expect(toneBy(full, table.columns, /多选题/)).toBe('success');
    expect(scoreOf(cellBy(full, table.columns, /总分/))).toBe('16');
    expect(toneBy(full, table.columns, /总分/)).toBe('success');
    expect(cellBy(full, table.columns, /交卷时间/)).toContain('10-24 15:00');
    expect(cellBy(full, table.columns, /交卷时间/)).not.toContain('已交卷');

    const partial = rowNamed(table.rows, '陈思远');
    expect(scoreOf(cellBy(partial, table.columns, /单选题/))).toBe('8');
    expect(toneBy(partial, table.columns, /单选题/)).toBe('success');
    expect(scoreOf(cellBy(partial, table.columns, /判断题/))).toBe('2');
    expect(toneBy(partial, table.columns, /判断题/)).toBeNull();
    expect(scoreOf(cellBy(partial, table.columns, /多选题/))).toBe(DASH);
    expect(toneBy(partial, table.columns, /多选题/)).toBeNull();
    expect(cellBy(partial, table.columns, /交卷时间/)).not.toContain('作答中');

    const admin = rowNamed(table.rows, 'root');
    expect(admin.studentId).toBe('');
    expect(scoreOf(cellBy(admin, table.columns, /单选题/))).toBe('0');
    expect(toneBy(admin, table.columns, /单选题/)).toBe('danger');
    expect(cellBy(admin, table.columns, /交卷时间/)).not.toContain('未开考');

    const missing = rowNamed(table.rows, '林雨桐');
    expect(scoreOf(cellBy(missing, table.columns, /单选题/))).toBe(DASH);
    expect(scoreOf(cellBy(missing, table.columns, /判断题/))).toBe(DASH);
    expect(scoreOf(cellBy(missing, table.columns, /多选题/))).toBe(DASH);
    expect(scoreOf(cellBy(missing, table.columns, /总分/))).toBe(DASH);
    expect(toneBy(missing, table.columns, /总分/)).toBeNull();

    const sheet = csvLines(gradesCsv(table.columns, table.rows)).map((line) => parseCsvLine(line));
    expect(sheet[0]).toEqual(['学生', '判断题(1-1~1-2)', '单选题(2-1~2-2)', '多选题(3-1~3-1)', '总分', '交卷时间']);
    const exported = sheet.find((line) => line.some((cell) => cell.includes('240199')));
    expect(exported?.[1]).toBe('4');
    expect(exported?.[2]).toBe('8');
    expect(exported?.[3]).toBe('4');
    expect(exported?.[4]).toBe('16');
    expect(exported?.[5]).toContain('15:00');
    expect(exported?.[2]).not.toContain('次');
  });

  it('shows the issued maximum and late count for drawn homework without summing all candidates', () => {
    const paper = paperFromPayload({
      problems: [problem(201, 'single', 4), problem(202, 'single', 5), problem(203, 'single', 5)],
      stages: null, examPaperQuotas: null, drawPools: [{ id: 'a', name: '数组', kind: 'single', pids: [202, 203], count: 1 }],
    }, { type: 'homework', rule: 'homework', setCodePolicy: 'highest' });
    const table = gradesFor({
      type: 'homework', rule: 'homework', paper,
      participants: people([
        person({ uid: 1, studentId: '001', realName: '学生甲', finalizedAt: '2026-10-24T07:00:00.000Z', problems: { 202: { submits: 1, late: true } } }),
        person({ uid: 2, studentId: '002', realName: '学生乙' }),
      ]),
      board: scoreboard([
        [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }, { type: 'total_score', value: 'Total Score' }],
        [{ type: 'rank', value: '1' }, { type: 'user', value: 'student', raw: 1 }, { type: 'total_score', value: 9 }],
      ]),
      roster: null, groupsById: new Map(),
    });
    expect(headers(table.columns)).toEqual(['学号', '姓名', '用户组', '总分', '状态', '迟交']);
    const submitted = rowNamed(table.rows, '学生甲');
    expect(cellText(submitted, table.columns, '总分')).toBe('9');
    expect(toneAt(submitted, table.columns, '总分')).toBe('success');
    expect(cellText(submitted, table.columns, '迟交')).toBe('1');
    expect(cellText(rowNamed(table.rows, '学生乙'), table.columns, '状态')).toBe('未开始');
  });

  it('hides kind columns when the exam draws questions', () => {
    const table = gradesFor({
      type: 'exam',
      rule: 'exam',
      paper: paperOf('exam', 'exam', [problem(202, 'single', 5), problem(203, 'single', 5)], null, { single: 1 }),
      participants: people([
        person({ uid: 2, studentId: '240001', realName: '陈思远', startAt: '2026-10-24T06:10:00.000Z' }),
        person({
          uid: 1,
          studentId: '240002',
          realName: '王浩然',
          startAt: '2026-10-24T06:10:00.000Z',
          finalizedAt: '2026-10-24T07:00:00.000Z',
        }),
        person({ uid: 3, studentId: '240003', realName: '赵一鸣' }),
      ]),
      board: scoreboard([
        [
          { type: 'rank', value: '#' },
          { type: 'user', value: 'User' },
          { type: 'total_score', value: 'Total Score' },
        ],
        [
          { type: 'rank', value: '2' },
          { type: 'user', value: 'wang', raw: 1 },
          { type: 'total_score', value: 80 },
        ],
        [
          { type: 'rank', value: '1' },
          { type: 'user', value: 'chen', raw: 2 },
          { type: 'total_score', value: 90 },
        ],
      ]),
      roster: null,
      groupsById: new Map(),
    });

    expect(headers(table.columns)).toEqual(['学号', '姓名', '用户组', '总分', '状态']);
    expect(headers(table.columns)).not.toContain('单选题');
    expect(table.rows.map((row) => row.name)).toEqual(['陈思远', '王浩然', '赵一鸣']);
    expect(cellText(rowNamed(table.rows, '陈思远'), table.columns, '总分')).toBe('90');
    expect(cellText(rowNamed(table.rows, '陈思远'), table.columns, '状态')).toBe('作答中');
    expect(cellText(rowNamed(table.rows, '王浩然'), table.columns, '状态')).toBe('已交卷');
    expect(cellText(rowNamed(table.rows, '赵一鸣'), table.columns, '总分')).toBe(DASH);
    expect(cellText(rowNamed(table.rows, '赵一鸣'), table.columns, '状态')).toBe('未开考');
    expect(csvLines(gradesCsv(table.columns, table.rows))[0]).toBe('学号,姓名,用户组,总分,状态');
  });

  it('groups ten true-false questions and keeps the function column alone', () => {
    const trueFalse = Array.from({ length: 10 }, (_, index) => problem(101 + index, 'true_false', 2));
    const docIds = [601, ...trueFalse.map((item) => item.docId)];
    const scoresFor = (scores: Record<number, string>): BoardCell[] => docIds.map((docId) => scoreCell(scores[docId] ?? '0'));
    const zhaoFacts: Record<string, ProblemFact> = {};
    for (let docId = 101; docId <= 110; docId += 1) {
      let submits = 1;
      if (docId === 108) submits = 2;
      if (docId === 109) submits = 4;
      zhaoFacts[String(docId)] = { submits, late: docId === 109 || docId === 110 };
    }
    zhaoFacts['601'] = { submits: 3, late: false };
    const chenFacts: Record<string, ProblemFact> = {};
    for (let docId = 101; docId <= 110; docId += 1) chenFacts[String(docId)] = { submits: 1, late: false };
    chenFacts['601'] = { submits: 2, late: false };
    const zhaoScores: Record<number, string> = { 601: '25' };
    for (let docId = 101; docId <= 110; docId += 1) zhaoScores[docId] = docId <= 107 ? '2' : '0';
    const chenScores: Record<number, string> = { 601: '0' };
    for (let docId = 101; docId <= 110; docId += 1) chenScores[docId] = '2';

    const table = gradesFor({
      type: 'homework',
      rule: 'homework',
      paper: paperOf('homework', 'homework', [problem(601, 'function', 25, '删除倒数第 k 个'), ...trueFalse]),
      participants: people([
        person({
          uid: 1,
          studentId: '240002',
          realName: '陈思远',
          problems: chenFacts,
        }),
        person({
          uid: 2,
          studentId: '240003',
          realName: '赵一鸣',
          late: true,
          problems: zhaoFacts,
        }),
        person({ uid: 3, studentId: '240001', realName: '林雨桐' }),
      ]),
      board: scoreboard([
        [
          { type: 'rank', value: 'Rank' },
          { type: 'user', value: 'User' },
          { type: 'total_score', value: 'Score' },
          ...docIds.map((docId) => ({ type: 'problem', value: String(docId), raw: docId })),
        ],
        [
          { type: 'rank', value: '' },
          { type: 'user', value: 'chen', raw: 1 },
          { type: 'string', value: 20 },
          ...scoresFor(chenScores),
        ],
        [
          { type: 'rank', value: '' },
          { type: 'user', value: 'zhao', raw: 2 },
          { type: 'string', value: 39 },
          ...scoresFor(zhaoScores),
        ],
      ]),
      roster: null,
      groupsById: new Map(),
    });

    expect(headers(table.columns)[0]).toBe('学生');
    expect(table.columns.filter((column) => column.header.includes('1-1') || column.header.includes('1-2')).length).toBe(1);
    expect(columnBy(table.columns, /判断题/).header).toContain('1-1~1-10');
    const functionHeader = columnBy(table.columns, /6-1/).header;
    expect(functionHeader).toContain('6-1');
    expect(functionHeader).toContain('删除倒数第 k 个');
    expect(functionHeader).not.toContain('~');
    expect(headers(table.columns)).toContain('迟交');
    expect(headers(table.columns)).not.toContain('提交时间');
    const judgeAt = headers(table.columns).findIndex((header) => header.includes('1-1~1-10'));
    const functionAt = headers(table.columns).findIndex((header) => header.includes('6-1'));
    expect(judgeAt).toBeGreaterThan(0);
    expect(functionAt).toBeGreaterThan(judgeAt);
    expect(table.rows.map((row) => row.name)).toEqual(['林雨桐', '陈思远', '赵一鸣']);

    const early = rowNamed(table.rows, '陈思远');
    expect(scoreOf(cellBy(early, table.columns, /判断题/))).toBe('20');
    expect(toneBy(early, table.columns, /判断题/)).toBe('success');
    expect(scoreOf(cellBy(early, table.columns, /6-1/))).toBe('0');
    expect(toneBy(early, table.columns, /6-1/)).toBe('danger');
    expect(cellBy(early, table.columns, /迟交/)).toBe('0');
    expect(cellBy(early, table.columns, /判断题/)).not.toContain('迟');

    const late = rowNamed(table.rows, '赵一鸣');
    expect(scoreOf(cellBy(late, table.columns, /判断题/))).toBe('14');
    expect(toneBy(late, table.columns, /判断题/)).toBeNull();
    expect(scoreOf(cellBy(late, table.columns, /6-1/))).toBe('25');
    expect(toneBy(late, table.columns, /6-1/)).toBe('success');
    expect(scoreOf(cellBy(late, table.columns, /总分/))).toBe('39');
    expect(cellBy(late, table.columns, /迟交/)).toBe('2');

    const none = rowNamed(table.rows, '林雨桐');
    expect(scoreOf(cellBy(none, table.columns, /判断题/))).toBe(DASH);
    expect(scoreOf(cellBy(none, table.columns, /6-1/))).toBe(DASH);
    expect(scoreOf(cellBy(none, table.columns, /总分/))).toBe(DASH);
    expect(cellBy(none, table.columns, /迟交/)).toBe('0');

    const sheet = csvLines(gradesCsv(table.columns, table.rows)).map((line) => parseCsvLine(line));
    const header = sheet[0] ?? [];
    expect(header).toHaveLength(5);
    expect(header[0]).toBe('学生');
    expect(header[1]).toBe('判断题(1-1~1-10)');
    expect(header[2]).toContain('6-1');
    expect(header[2]).not.toContain('~');
    expect(header[3]).toBe('总分');
    expect(header[4]).toBe('迟交');
    const exported = sheet.find((line) => line.some((cell) => cell.includes('240003')));
    expect(exported?.[1]).toBe('14');
    expect(exported?.[2]).toBe('25');
    expect(exported?.[3]).toBe('39');
    expect(exported?.[4]).toBe('2');
    expect(exported?.[1]).not.toContain('次');
    expect(exported?.[1]).not.toContain('迟');
  });

  it('shows acm markers and the penalty column', () => {
    const problems = [101, 102, 103, 104, 105].map((docId) => problem(docId, 'programming', null));
    const table = gradesFor({
      type: 'acm',
      rule: 'acm',
      paper: paperOf('acm', 'acm', problems),
      participants: people([
        person({ uid: 10, uname: 'chen', studentId: '2401010112', realName: '陈思远', groupIds: ['g1'] }),
      ]),
      // A clean accept is the check icon. The solved header's data cell is type time.
      board: scoreboard([
        [
          { type: 'rank', value: '#' },
          { type: 'user', value: 'User' },
          { type: 'solved', value: 'Solved\nTotal Time' },
          { type: 'problem', value: 'A', raw: 101 },
          { type: 'problem', value: 'B', raw: 102 },
          { type: 'problem', value: 'C', raw: 103 },
          { type: 'problem', value: 'D', raw: 104 },
          { type: 'problem', value: 'E', raw: 105 },
        ],
        [
          { type: 'rank', value: '1' },
          { type: 'user', value: 'chen', raw: 10 },
          { type: 'time', value: '4\n90' },
          scoreCell(CHECK, 100),
          scoreCell('+1\n00:12:03', 100),
          scoreCell('-3', 0),
          scoreCell('\u22122', 0),
          scoreCell('', 0),
        ],
      ]),
      roster: null,
      groupsById: new Map([['g1', '计科 2401']]),
    });

    expect(headers(table.columns)).toEqual(['学号', '姓名', '用户组', '#', 'A', 'B', 'C', 'D', 'E', `通过 ${DOT} 罚时`]);
    const row = rowNamed(table.rows, '陈思远');
    expect(row.studentId).toBe('2401010112');
    expect(cellText(row, table.columns, '#')).toBe('1');
    expect(cellText(row, table.columns, 'A')).toBe('+');
    expect(toneAt(row, table.columns, 'A')).toBe('success');
    expect(cellText(row, table.columns, 'B')).toBe('+1');
    expect(toneAt(row, table.columns, 'B')).toBe('success');
    expect(cellText(row, table.columns, 'C')).toBe('-3');
    expect(toneAt(row, table.columns, 'C')).toBe('danger');
    expect(cellText(row, table.columns, 'D')).toBe('\u22122');
    expect(toneAt(row, table.columns, 'D')).toBe('danger');
    expect(cellText(row, table.columns, 'E')).toBe(DOT);
    expect(toneAt(row, table.columns, 'E')).toBeNull();
    expect(cellText(row, table.columns, `通过 ${DOT} 罚时`)).toBe(penalty('4', '90'));
  });

  it('keeps one row per team and leaves the student columns blank', () => {
    const table = gradesFor({
      type: 'acm',
      rule: 'acm',
      paper: paperOf('acm', 'acm', [problem(101, 'programming', null)]),
      participants: people([
        person({ uid: 10, studentId: '240101', realName: '陈思远', groupIds: ['g1'] }),
        person({ uid: 11, studentId: '240102', realName: '王浩然', groupIds: ['g2'] }),
      ]),
      board: scoreboard([
        [
          { type: 'rank', value: '#' },
          { type: 'string', value: 'Team' },
          { type: 'solved', value: 'Solved\nTotal Time' },
          { type: 'problem', value: 'A', raw: 101 },
        ],
        [
          { type: 'rank', value: '1' },
          {
            type: 'string',
            value: '红队\nCaptain: chen\nMembers: chen / wang',
            raw: '507f1f77bcf86cd799439011',
            team: { name: '红队', captainUid: 10, memberUids: [10, 11] },
          },
          { type: 'time', value: '1\n12' },
          scoreCell('+1\n00:01', 100),
        ],
      ]),
      roster: null,
      groupsById: new Map([['g1', '计科 2401'], ['g2', '计科 2402']]),
    });

    expect(table.rows).toHaveLength(1);
    const row = table.rows[0];
    if (!row) throw new TypeError('missing team row');
    expect(row.name).toBe('红队');
    expect(row.studentId).toBe('');
    expect(row.groupNames).toBe('');
    expect(row.groupIds).toEqual(['g1', 'g2']);
    expect(table.rows.map((item) => item.name)).not.toContain('陈思远');
    expect(table.rows.map((item) => item.name)).not.toContain('王浩然');
    expect(cellText(row, table.columns, 'A')).toBe('+1');
    expect(toneAt(row, table.columns, 'A')).toBe('success');
    expect(cellText(row, table.columns, `通过 ${DOT} 罚时`)).toBe(penalty('1', '12'));
  });

  it('projects the practice roster without a recent submit column', () => {
    const members: PracticeRosterMember[] = [
      {
        uid: 3,
        uname: 'lin',
        realName: '林雨桐',
        studentId: '240003',
        groups: ['计科 2401'],
        groupIds: ['g1'],
        done: 0,
        total: 4,
        completedPids: [],
      },
      {
        uid: 2,
        uname: 'wang',
        realName: '王浩然',
        studentId: '240002',
        groups: ['计科 2402'],
        groupIds: ['g2'],
        done: 4,
        total: 4,
        completedPids: [101, 102, 103, 104],
      },
      {
        uid: 1,
        uname: 'chen',
        realName: '陈思远',
        studentId: '240001',
        groups: ['计科 2401'],
        groupIds: ['g1'],
        done: 2,
        total: 4,
        completedPids: [101, 102],
      },
    ];
    const table = gradesFor({
      type: 'practice',
      rule: 'problem_set',
      paper: paperOf('practice', 'problem_set', [101, 102, 103, 104].map((docId) => problem(docId, 'programming', null)), [
        stage(1, '链表基础', [101, 102]),
        stage(2, '链表进阶', [103]),
        stage(3, '综合', [104]),
      ]),
      participants: null,
      board: null,
      roster: { members, membersTruncated: false, canViewRoster: true, rosterProblems: [101, 102, 103, 104] },
      groupsById: new Map([['g1', '计科 2401'], ['g2', '计科 2402']]),
    });

    expect(headers(table.columns)).toEqual(['学号', '姓名', '当前阶段', '完成', '进度']);
    expect(headers(table.columns)).not.toContain('最近提交');
    expect(table.rows.map((row) => row.name)).toEqual(['陈思远', '王浩然', '林雨桐']);

    const started = rowNamed(table.rows, '陈思远');
    expect(started.studentId).toBe('240001');
    expect(started.groupNames).toBe('计科 2401');
    expect(started.groupIds).toEqual(['g1']);
    expect(cellText(started, table.columns, '当前阶段')).toBe('链表进阶');
    expect(cellText(started, table.columns, '完成')).toBe('2 / 4');
    expect(Number(cellText(started, table.columns, '进度'))).toBe(50);

    const done = rowNamed(table.rows, '王浩然');
    expect(cellText(done, table.columns, '当前阶段')).toBe('综合');
    expect(cellText(done, table.columns, '完成')).toBe('4 / 4');
    expect(Number(cellText(done, table.columns, '进度'))).toBe(100);

    const fresh = rowNamed(table.rows, '林雨桐');
    expect(cellText(fresh, table.columns, '当前阶段')).toBe('链表基础');
    expect(cellText(fresh, table.columns, '完成')).toBe('0 / 4');
    expect(Number(cellText(fresh, table.columns, '进度'))).toBe(0);
  });

  it('reads scoreboard rows and rejects a bad shape', () => {
    const parsed = parseScoreboard(scoreboard([
      [
        { type: 'rank', value: '#' },
        { type: 'user', value: 'User' },
        { type: 'total_score', value: 'Total Score' },
        { type: 'problem', value: 'A', raw: 101 },
        { type: 'problem', value: 'B', raw: 102 },
      ],
      [
        { type: 'rank', value: '1' },
        { type: 'user', value: 'chen', raw: 10 },
        { type: 'total_score', value: 80 },
        scoreCell('30', 30),
        scoreCell('5'),
      ],
    ]));
    expect(parsed.columns.map((column) => ({ docId: column.docId, header: column.header }))).toEqual([
      { docId: 101, header: 'A' },
      { docId: 102, header: 'B' },
    ]);
    const row = parsed.rows[0];
    if (!row) throw new TypeError('missing parsed row');
    expect(row.cells).toBeInstanceOf(Map);
    expect(row.uid).toBe(10);
    expect(row.rank).toBe('1');
    expect(row.total).toBe('80');
    expect(row.teamName).toBeNull();
    expect(row.teamMemberUids).toEqual([]);
    expect(row.solved).toBeNull();
    expect(row.penalty).toBeNull();
    expect(row.cells.get(101)).toEqual({ value: '30', score: 30 });
    expect(row.cells.get(102)).toEqual({ value: '5', score: null });

    const team = parseScoreboard(scoreboard([
      [
        { type: 'rank', value: '#' },
        { type: 'string', value: 'Team' },
        { type: 'solved', value: 'Solved\nTotal Time' },
        { type: 'problem', value: 'A', raw: 101 },
      ],
      [
        { type: 'rank', value: '1' },
        {
          type: 'string',
          value: '红队\nCaptain: chen',
          raw: '507f1f77bcf86cd799439011',
          team: { name: '红队', captainUid: 10, memberUids: [10, 11] },
        },
        { type: 'time', value: '1\n12' },
        scoreCell('+', 100),
      ],
    ]));
    const teamRow = team.rows[0];
    if (!teamRow) throw new TypeError('missing parsed team');
    expect(teamRow.uid).toBeNull();
    expect(teamRow.teamName).toBe('红队');
    expect(teamRow.teamMemberUids).toEqual([10, 11]);
    expect(teamRow.solved).toBe('1');
    expect(teamRow.penalty).toBe('12');

    const bad: unknown[] = [
      null,
      1,
      'rows',
      [],
      { rows: null },
      { rows: {} },
      { rows: [] },
      { rows: [null] },
      { rows: [[{ type: 'problem', value: 'A', raw: '101' }]] },
      {
        rows: [
          [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }],
          [{ type: 'rank', value: '1' }, { type: 'user', value: 'chen', raw: 'nope' }],
        ],
      },
    ];
    for (const value of bad) {
      expect(() => parseScoreboard(value)).toThrow(TypeError);
    }
    expect(() => parseScoreboard({ members: {} })).toThrow(TypeError);
  });

  it('prefixes formula csv cells and quotes special characters', () => {
    const formula = gradesCsv([sheetColumn('total', '总分')], [sheetRow({ total: '=1+1' })]);
    expect(csvLines(formula)).toEqual(['总分', '\u0027=1+1']);
    expect(csvLines(gradesCsv([sheetColumn('mark', '记号')], [sheetRow({ mark: '+1' })]))).toEqual(['记号', '\u0027+1']);
    expect(csvLines(gradesCsv([sheetColumn('mark', '记号')], [sheetRow({ mark: '-3' })]))).toEqual(['记号', '\u0027-3']);
    expect(csvLines(gradesCsv([sheetColumn('mark', '记号')], [sheetRow({ mark: '@cmd' })]))).toEqual(['记号', '\u0027@cmd']);
    expect(csvLines(gradesCsv([sheetColumn('note', '备注')], [sheetRow({ note: 'a,b' })]))).toEqual(['备注', '"a,b"']);
    expect(csvLines(gradesCsv([sheetColumn('note', '备注')], [sheetRow({ note: 'say "hi"' })]))).toEqual(['备注', '"say ""hi"""']);
    expect(csvBody(gradesCsv([sheetColumn('note', '备注')], [sheetRow({ note: 'a\nb' })])).startsWith('备注\n"a\nb"')).toBe(true);
  });

  it('marks absent students as 非本卷 on drawn sets and fixed exams, while keeping 未补 on regular homework', () => {
    const header = [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }, { type: 'total_score', value: 'Total' },
      { type: 'problem', value: '7-1', raw: 101, practiceColumn: 'code' }];
    const present = [{ type: 'rank', value: '1' }, { type: 'user', value: 'student1', raw: 1, formalSubmitted: true },
      { type: 'total_score', value: '100' }, { type: 'record', value: '100', practice: { formal: 100, best: null, pending: false } }];
    const peoplePayload = people([
      person({ uid: 1, uname: 's1', studentId: '001', realName: '同学甲' }),
      person({ uid: 2, uname: 's2', studentId: '002', realName: '同学乙', attended: false }),
    ]);

    const drawnPaper = paperOf('homework', 'homework', [problem(101, 'programming', 100)], null, { programming: 1 });
    const drawnTable = gradesFor({
      type: 'homework', rule: 'homework', paper: drawnPaper,
      board: { rows: [header, present] }, participants: peoplePayload, roster: null, groupsById: new Map(),
    });
    expect(drawnTable.rows.find((r) => r.studentId === '002')?.cells['practiceState:101']).toBe('非本卷');

    const examPaper = paperOf('exam', 'exam', [problem(101, 'programming', 100)]);
    const examTable = gradesFor({
      type: 'exam', rule: 'exam', paper: examPaper,
      board: { rows: [header, present] }, participants: peoplePayload, roster: null, groupsById: new Map(),
    });
    expect(examTable.rows.find((r) => r.studentId === '002')?.cells['practiceState:101']).toBe('非本卷');

    const homeworkTable = gradesFor({
      type: 'homework', rule: 'homework', paper: paperOf('homework', 'homework', [problem(101, 'programming', 100)]),
      board: { rows: [header, present] }, participants: peoplePayload, roster: null, groupsById: new Map(),
    });
    expect(homeworkTable.rows.find((r) => r.studentId === '002')?.cells['practiceState:101']).toBe('未补');
  });

  it('returns null full score for excluded columns, does not paint excluded zeros green, and rounds sumKind totals', () => {
    const excludedItem = { ...problem(101, 'programming', 20), excluded: true };
    const activeItem = problem(102, 'programming', 20);
    const s1 = problem(201, 'single', 12.75);
    const s2 = problem(202, 'single', 12.75);
    const header = [
      { type: 'rank', value: '#' },
      { type: 'user', value: 'User' },
      { type: 'total_score', value: 'Total' },
      { type: 'problem', value: '2-1', raw: 201 },
      { type: 'problem', value: '2-2', raw: 202 },
      { type: 'problem', value: '7-1', raw: 101 },
      { type: 'problem', value: '7-2', raw: 102 },
    ];
    const row = [
      { type: 'rank', value: '1' },
      { type: 'user', value: 's1', raw: 1 },
      { type: 'total_score', value: '45.5/45.5', score: 45.5 },
      scoreCell('12.750000000000002', 12.75),
      scoreCell('12.750000000000002', 12.75),
      scoreCell('0', 0),
      scoreCell('19.9999999', 19.9999999),
    ];
    const peoplePayload = people([person({ uid: 1, uname: 's1', studentId: '001', realName: '同学甲' })]);

    const matrixTable = gradesFor({
      type: 'exam',
      rule: 'exam',
      paper: { ...paperOf('exam', 'exam', [s1, s2, excludedItem, activeItem]), setCodePolicy: 'highest' },
      board: { rows: [header, row] },
      participants: peoplePayload,
      roster: null,
      groupsById: new Map(),
    });
    const excludedCol = matrixTable.columns.find((col) => col.key === 'problem:101');
    const activeCol = matrixTable.columns.find((col) => col.key === 'problem:102');
    const singleCol = matrixTable.columns.find((col) => col.key === 'kind:single');
    expect(excludedCol?.matrix?.full).toBeNull();
    expect(activeCol?.matrix?.full).toBe(20);
    expect(singleCol?.matrix?.full).toBe(25.5);
    const studentRow = matrixTable.rows[0]!;
    expect(studentRow.tones['problem:101']).not.toBe('success');
    expect(studentRow.tones['problem:102']).toBe('success');
    expect(studentRow.cells['kind:single']).toBe('25.5');
    expect(studentRow.tones['kind:single']).toBe('success');

    const oiTable = gradesFor({
      type: 'oi',
      rule: 'oi',
      paper: { ...paperOf('oi', 'oi', [excludedItem, activeItem]), setCodePolicy: 'highest' },
      board: {
        rows: [
          [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }, { type: 'total_score', value: 'Total' },
            { type: 'problem', value: '7-1', raw: 101 }, { type: 'problem', value: '7-2', raw: 102 }],
          [{ type: 'rank', value: '1' }, { type: 'user', value: 's1', raw: 1 }, { type: 'total_score', value: '20/20', score: 20 },
            scoreCell('0', 0), scoreCell('20', 20)],
        ],
      },
      participants: peoplePayload,
      roster: null,
      groupsById: new Map(),
    });
    expect(oiTable.rows[0]?.tones['problem:101']).not.toBe('success');
    expect(oiTable.rows[0]?.tones['problem:102']).toBe('success');
  });
});
