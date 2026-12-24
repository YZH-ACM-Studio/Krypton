// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  parseStudentCalendar,
  schoolWeekStart,
  studentCalendarUrl,
  type ContestRow,
} from '@/pages/problem-sets/model';

const FROM = '2026-10-19T00:00:00+08:00';
const TO = '2026-10-26T00:00:00.000Z';
const EXAM_HREF = '/contest/64b8000000000000000000a1';
const HOMEWORK_HREF = '/homework/64b8000000000000000000a2';
const PRACTICE_HREF = '/problem-sets/64b8000000000000000000b1';
const TEAM_HREF = '/teams/batch-1';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SAMPLE_WEDNESDAY_MS = Date.parse('2026-10-21T06:32:00Z');
const SAMPLE_MONDAY_MS = Date.parse('2026-10-18T16:00:00Z');

function contestRow(overrides: Partial<ContestRow> & Pick<ContestRow, 'kind' | 'flavor'>): ContestRow {
  return {
    id: '64b8000000000000000000a1',
    title: '数据结构期中考试',
    href: EXAM_HREF,
    beginAt: '2026-10-23T11:00:00+08:00',
    endAt: '2026-10-23T13:00:00+08:00',
    dueAt: null,
    durationMinutes: 120,
    startAt: '2026-10-23T11:05:00+08:00',
    personalEndAt: null,
    attended: true,
    clientRequired: true,
    team: false,
    problemCount: 20,
    progress: null,
    finalized: false,
    done: false,
    ...overrides,
  };
}

function examRow(): ContestRow {
  return contestRow({ kind: 'exam', flavor: 'paper' });
}

function homeworkRow(): ContestRow {
  return contestRow({
    kind: 'homework',
    flavor: 'homework',
    id: '64b8000000000000000000a2',
    title: '第 3 章 循环结构',
    href: HOMEWORK_HREF,
    beginAt: '2026-10-14T00:00:00+08:00',
    endAt: '2026-10-22T15:59:00.000Z',
    dueAt: '2026-10-22T15:59:00.000Z',
    durationMinutes: null,
    startAt: null,
    personalEndAt: '2026-10-22T07:00:00+08:00',
    attended: true,
    clientRequired: false,
    problemCount: 12,
    progress: { answered: 8 },
    finalized: true,
    done: true,
  });
}

function practiceRow(): Record<string, unknown> {
  return {
    kind: 'practice',
    description: '练习简介',
    enrolled: true,
    participantCount: 12,
    sourceLabels: ['课程'],
    stages: [{ id: 1, title: '阶段一', status: 'open' as const }],
    id: '64b8000000000000000000b1',
    title: 'PAT 甲级训练集',
    href: PRACTICE_HREF,
    stageCount: 3,
    problemCount: 120,
    doneCount: 0,
    sourceLabel: '全站公开',
  };
}

function teamRow(): Record<string, unknown> {
  return {
    kind: 'team',
    id: 'batch-1',
    title: '2026 秋季校赛组队',
    href: TEAM_HREF,
    description: '',
    myState: 'none',
    inviteCount: 0,
    memberCount: null,
  };
}

function calendarBody(rows: unknown): Record<string, unknown> {
  return {
    view: 'calendar',
    from: FROM,
    to: TO,
    rows,
  };
}

describe('student calendar model', () => {
  it('parses a calendar body into the same two contest rows', async () => {
    const exam = examRow();
    const homework = homeworkRow();
    const parsed = parseStudentCalendar(calendarBody([exam, homework]));
    expect(parsed.from).toBe(FROM);
    expect(parsed.to).toBe(TO);
    expect(parsed.rows).toEqual([exam, homework]);
  });

  it('throws when the payload is not an object', async () => {
    expect(() => parseStudentCalendar(null)).toThrow(TypeError);
    expect(() => parseStudentCalendar('calendar')).toThrow(TypeError);
  });

  it('throws when view is missing', async () => {
    const { view: _view, ...rest } = calendarBody([examRow(), homeworkRow()]);
    expect(() => parseStudentCalendar(rest)).toThrow(TypeError);
  });

  it('throws when view is not calendar', async () => {
    expect(() => parseStudentCalendar({ ...calendarBody([examRow()]), view: 'list' })).toThrow(TypeError);
  });

  it('throws when rows is not an array', async () => {
    expect(() => parseStudentCalendar(calendarBody({}))).toThrow(TypeError);
  });

  it('throws when a row is a practice', async () => {
    expect(() => parseStudentCalendar(calendarBody([examRow(), practiceRow()]))).toThrow(TypeError);
  });

  it('throws when a row is a team', async () => {
    expect(() => parseStudentCalendar(calendarBody([homeworkRow(), teamRow()]))).toThrow(TypeError);
  });

  it('throws when from or to is not a string', async () => {
    const { from: _from, ...missingFrom } = calendarBody([examRow()]);
    expect(() => parseStudentCalendar(missingFrom)).toThrow(TypeError);
    expect(() => parseStudentCalendar({ ...calendarBody([examRow()]), from: SAMPLE_MONDAY_MS })).toThrow(TypeError);
    expect(() => parseStudentCalendar({ ...calendarBody([examRow()]), to: null })).toThrow(TypeError);
  });

  it('throws when a contest row is missing a required field', async () => {
    const broken: Record<string, unknown> = { ...examRow() };
    delete broken.title;
    expect(() => parseStudentCalendar(calendarBody([broken]))).toThrow(TypeError);
  });

  it('maps beijing wednesday afternoon to monday midnight', async () => {
    expect(schoolWeekStart(SAMPLE_WEDNESDAY_MS)).toBe(SAMPLE_MONDAY_MS);
    expect(SAMPLE_WEDNESDAY_MS).toBe(Date.parse('2026-10-21T06:32:00Z'));
    expect(SAMPLE_MONDAY_MS).toBe(Date.parse('2026-10-18T16:00:00Z'));
  });

  it('maps beijing sunday 23:59 to that week monday', async () => {
    expect(schoolWeekStart(Date.parse('2026-10-25T23:59:00+08:00'))).toBe(Date.parse('2026-10-19T00:00:00+08:00'));
    expect(schoolWeekStart(Date.parse('2026-11-08T23:59:00+08:00'))).toBe(Date.parse('2026-11-02T00:00:00+08:00'));
  });

  it('maps beijing monday 00:00 to that same instant', async () => {
    const monday = Date.parse('2026-10-19T00:00:00+08:00');
    const laterMonday = Date.parse('2026-11-02T00:00:00+08:00');
    expect(schoolWeekStart(monday)).toBe(monday);
    expect(schoolWeekStart(laterMonday)).toBe(laterMonday);
    expect(monday).toBe(SAMPLE_MONDAY_MS);
  });

  it('builds a calendar url from epoch milliseconds', async () => {
    const fromMs = SAMPLE_MONDAY_MS;
    const toMs = SAMPLE_MONDAY_MS + WEEK_MS;
    const params = new URLSearchParams();
    params.set('view', 'calendar');
    params.set('from', new Date(fromMs).toISOString());
    params.set('to', new Date(toMs).toISOString());
    const expected = `/problem-sets?${params.toString()}`;
    expect(expected).toBe(
      '/problem-sets?view=calendar&from=2026-10-18T16%3A00%3A00.000Z&to=2026-10-25T16%3A00%3A00.000Z',
    );
    expect(studentCalendarUrl(fromMs, toMs)).toBe(expected);
  });

  it('maps the other beijing weekdays onto that week monday', async () => {
    const monday = Date.parse('2026-10-19T00:00:00+08:00');
    const instants = [
      '2026-10-20T15:00:00+08:00',
      '2026-10-22T08:00:00+08:00',
      '2026-10-23T23:00:00+08:00',
      '2026-10-24T12:00:00+08:00',
    ];
    for (const iso of instants) {
      expect(schoolWeekStart(Date.parse(iso))).toBe(monday);
    }
  });

  it('maps the millisecond before beijing monday to the previous week', async () => {
    const monday = Date.parse('2026-10-19T00:00:00+08:00');
    expect(schoolWeekStart(monday - 1)).toBe(Date.parse('2026-10-12T00:00:00+08:00'));
  });

  it('throws when now is not a finite timestamp', async () => {
    expect(() => schoolWeekStart(Number.NaN)).toThrow(TypeError);
    expect(() => schoolWeekStart(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => schoolWeekStart(Number.NEGATIVE_INFINITY)).toThrow(TypeError);
  });

  it('throws when a calendar bound is not a finite timestamp', async () => {
    const toMs = SAMPLE_MONDAY_MS + WEEK_MS;
    expect(() => studentCalendarUrl(Number.NaN, toMs)).toThrow(TypeError);
    expect(() => studentCalendarUrl(SAMPLE_MONDAY_MS, Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });

  it('throws when view is not exactly calendar', async () => {
    expect(() => parseStudentCalendar({ ...calendarBody([examRow()]), view: 'Calendar' })).toThrow(TypeError);
    expect(() => parseStudentCalendar({ ...calendarBody([examRow()]), view: 'CALENDAR' })).toThrow(TypeError);
  });

  it('throws when the calendar payload is an array', async () => {
    const listed: object = [];
    Object.assign(listed, calendarBody([examRow()]));
    expect(() => parseStudentCalendar(listed)).toThrow(TypeError);
  });
});
