import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob } from '@/lib/download-zip';
import { buildXlsx } from '@/lib/xlsx';
import {
  downloadTeachingFiles, loadExportPreview, selectPreview, type ExportOptions, type ExportPreview,
} from '@/pages/teach/export-center-model';
import type { TeachWorkbenchPayload } from '@/pages/teach/model';
import { loadGrades } from '@/pages/teach/grades-load';

vi.mock('@/lib/download-zip', async (original) => ({
  ...await original<typeof import('@/lib/download-zip')>(),
  downloadBlob: vi.fn(),
}));
vi.mock('@/lib/xlsx', async (original) => ({
  ...await original<typeof import('@/lib/xlsx')>(),
  buildXlsx: vi.fn(async () => new Blob(['xlsx'])),
}));

const id = '507f1f77bcf86cd799439010';
const alpha = '507f1f77bcf86cd799439011';
const beta = '507f1f77bcf86cd799439012';
const options: ExportOptions = { blank: false, answers: false, grades: true, papers: false, round: 'scored', paper: {} };
const scoreboard = `/contest/${id}/scoreboard`;
const groups = [{ id: '1', name: '一班' }, { id: '2', name: '实验组' }];

function payload(type: 'acm' | 'practice', roster: boolean, teamMode = false): TeachWorkbenchPayload {
  return {
    container: {
      type, id, rule: type, title: '成绩', status: 'ended', participationMode: teamMode ? 'team' : 'individual',
      beginAt: null, endAt: null, durationMinutes: null, penaltySince: null, lockAt: null,
      audience: { mode: 'groups', groupNames: [], schoolNames: [], boundStudentCount: 1 },
      owner: { uid: 5, name: '老师' }, maintainers: [], createdAt: '2026-12-01T00:00:00Z',
      schoolShared: null, copiedFrom: null, examPassScore: null, examAttemptLimit: null,
      vigilEnabled: false, entryMode: 'open',
      links: {
        studentView: '/', scoreboard, manage: null, users: null, clarification: null, grading: null, teams: null,
        balloon: null, print: null, code: null, files: '/', redemption: null,
      },
    },
    paper: { problems: [], stages: null, examPaperQuotas: null },
    stats: {
      participantCount: 1, startedCount: 1, finalizedCount: 1, submittedCount: 1, recordCount: 1,
      audienceCount: 1, problemStats: null,
    },
    capabilities: {
      canDelete: false, canShare: false, canGrade: false, canManageTeamBatches: false,
      isSystemAdmin: false, canPin: false, canViewGrades: true, canViewRoster: roster,
    },
  };
}

function participant(uid: number, roster: boolean) {
  return {
    uid, uname: `account-${uid}`, studentId: roster ? '0010' : '', realName: roster ? '小王' : '',
    groupIds: roster ? ['1', '2'] : [], attended: true, startAt: null, finalizedAt: null, lastSubmitAt: null, late: false,
  };
}

function board(...cells: unknown[]) {
  return {
    participationMode: 'individual',
    rows: [
      [{ type: 'rank', value: '#' }, { type: 'user', value: '用户' }, { type: 'solved', value: '通过' }],
      ...cells.map((cell, i) => [{ type: 'rank', value: String(i + 1) }, cell, { type: 'time', value: '1\n20' }]),
    ],
  };
}

function teamBoard(...cells: unknown[]) {
  return { ...board(...cells), participationMode: 'team' };
}

function team(teamId: string, name: string, memberUids: number[]) {
  return { type: 'user', value: name, raw: memberUids[0], team: { teamId, name, memberUids } };
}

function mockContest(roster: boolean, readBoard: () => ReturnType<typeof board>, participants = [participant(10, roster)]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    expect(url).toBe(`/teach/acm/${id}/participants?grades=${roster ? 'roster' : 'accounts'}&scores=acm`);
    return Response.json({ participants, groups: roster ? groups : [], ...readBoard() });
  }));
}

function table(result: ExportPreview) {
  if (result.kind !== 'table') throw new Error('expected table');
  return result.data;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('table export scope', () => {
  it('loads configured ACM grades and the exported workbook from the teacher projection alone', async () => {
    const p = payload('acm', false);
    Object.assign(p.container, { type: 'exam', rule: 'contest', setCodePolicy: 'acm' });
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe(`/teach/exam/${id}/participants?grades=accounts&scores=acm`);
      return Response.json({ participants: [participant(10, false)], groups: [], ...board({ type: 'user', raw: 10, value: 'account-10' }) });
    });
    vi.stubGlobal('fetch', fetch);
    const grades = await loadGrades(p);
    const preview = await loadExportPreview(p);
    expect(grades.rows).toEqual(table(preview).rows);
    await downloadTeachingFiles(p, options, preview, [], vi.fn());
    expect(vi.mocked(buildXlsx).mock.calls[0][0][0].rows[1]).toEqual(['account-10', 1, '1 · 20']);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('exports only attending accounts, even if the scoreboard includes a real name and extra rows', async () => {
    const p = payload('acm', false);
    mockContest(false, () => board({ type: 'user', raw: 10, value: '小王' }, { type: 'user', raw: 11, value: '小李' }));
    const preview = await loadExportPreview(p);
    expect(table(preview).rows.map(({ name }) => name)).toEqual(['account-10']);
    await downloadTeachingFiles(p, options, preview, [], vi.fn());
    expect(vi.mocked(buildXlsx).mock.calls[0][0][0].rows).toEqual([
      ['用户名', '#', '通过 · 罚时'], ['account-10', 1, '1 · 20'],
    ]);
    p.capabilities.canViewGrades = false;
    await expect(loadExportPreview(p)).rejects.toThrow('权限');
  });

  it('uses the redacted practice projection and refuses roster data on that path', async () => {
    const p = payload('practice', false);
    let realName = '';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(url).toBe(`/problem-sets/${id}/roster?grades=accounts`);
      return Response.json({ members: [{ ...participant(10, false), realName, groups: [], done: 1, total: 2, completedPids: [1] }] });
    }));
    const data = table(await loadExportPreview(p));
    expect(data.columns.map(({ header }) => header)).toEqual(['用户名', '当前阶段', '完成', '进度']);
    expect(data.rows[0].cells).toMatchObject({ name: 'account-10', done: '1 / 2', progress: '50' });
    realName = '小王';
    await expect(loadExportPreview(p)).rejects.toThrow('花名册');
  });

  it('keeps only selected groups in the refreshed workbook without mutating the preview', async () => {
    const p = payload('acm', true);
    mockContest(true, () => board({ type: 'user', raw: 10, value: 'account-10' }));
    const preview = await loadExportPreview(p);
    const selected = selectPreview(preview, { keys: new Set(['user:10']), groupId: '1' }, ['1']);
    expect(table(selected).groups).toEqual([groups[0]]);
    expect(table(selected).rows[0]).toMatchObject({ groupIds: ['1'], groupNames: '一班', cells: { group: '一班' } });
    expect(table(preview).rows[0].cells.group).toBe('一班、实验组');
    await downloadTeachingFiles(p, options, selected, ['1'], vi.fn());
    const rows = vi.mocked(buildXlsx).mock.calls[0][0][0].rows;
    expect(rows[1]).toContain('一班');
    expect(JSON.stringify(rows)).not.toContain('实验组');
  });

  it('rejects stale team mode and mismatched problem columns instead of showing an empty result', async () => {
    const p = payload('acm', false, true);
    mockContest(false, () => board({ type: 'user', raw: 10, value: 'account-10' }));
    await expect(loadGrades(p)).rejects.toThrow('参赛方式');
    const changed = board();
    changed.rows[0].push({ type: 'problem', raw: 10, value: 'A' });
    mockContest(false, () => changed);
    await expect(loadGrades(p)).rejects.toThrow('题目');
  });

  it.each(['team', 'individual'] as const)('rejects an empty teacher board when the workbench changed from %s mode', async (mode) => {
    const p = payload('acm', true, mode === 'team');
    const participationMode = mode === 'team' ? 'individual' : 'team';
    mockContest(true, () => ({ ...board(), participationMode }), [{ ...participant(10, true), attended: false }]);
    await expect(loadGrades(p)).rejects.toThrow('参赛方式');
    await expect(loadExportPreview(p)).rejects.toThrow('参赛方式');
  });

  it('uses the roster for team group filters without adding unassigned classmates as teams', async () => {
    const p = payload('acm', true, true);
    mockContest(true, () => teamBoard(team(alpha, '红队', [10, 11])), [
      { ...participant(10, true), groupIds: ['1'] },
      { ...participant(11, true), groupIds: ['1', '2'], realName: '队员', studentId: '0011' },
      { ...participant(12, true), groupIds: ['1'], realName: '未组队', studentId: '0012', attended: false },
    ]);
    const preview = await loadExportPreview(p);
    expect(table(preview).rows.map((row) => row.key)).toEqual([`team:${alpha}:10,11`]);
    expect(table(preview).rows[0].searchText).toContain('队员');
    expect(table(preview).rows[0].searchText).not.toContain('未组队');
    expect(table(selectPreview(preview, null, ['2'])).rows).toHaveLength(1);
    const selected = selectPreview(preview, null, ['1']);
    await downloadTeachingFiles(p, options, selected, ['1'], vi.fn());
    expect(vi.mocked(buildXlsx).mock.calls[0][0][0].rows.slice(1)).toEqual([[null, '红队', null, 1, '1 · 20']]);
  });

  it('keeps an empty team scoreboard empty even when the roster is populated', async () => {
    const p = payload('acm', true, true);
    mockContest(true, () => teamBoard(), [participant(10, true), participant(11, true), participant(12, true)]);
    const preview = await loadExportPreview(p);
    expect(table(preview).rows).toEqual([]);
    await expect(downloadTeachingFiles(p, options, preview, [], vi.fn())).rejects.toThrow('没有学生或队伍');
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('retains the filtered team when ranks and member order change, but rejects a new lineup', async () => {
    const p = payload('acm', false, true);
    const red = team(alpha, '红队', [10, 11]);
    const blue = team(beta, '蓝队', [12]);
    let scores = teamBoard(red, blue);
    mockContest(false, () => scores);
    const preview = await loadExportPreview(p);
    const redKey = table(preview).rows[0].key;
    expect(redKey).toBe(`team:${alpha}:10,11`);
    const selected = selectPreview(preview, { keys: new Set([redKey]), groupId: null }, []);
    scores = teamBoard(blue, team(alpha, '红队', [11, 10]));
    await downloadTeachingFiles(p, options, selected, [], vi.fn());
    expect(vi.mocked(buildXlsx).mock.calls[0][0][0].rows).toEqual([
      ['队伍', '#', '通过 · 罚时'], ['红队', 2, '1 · 20'],
    ]);
    scores = teamBoard(blue, team(alpha, '红队', [10, 13]));
    await expect(downloadTeachingFiles(p, options, selected, [], vi.fn())).rejects.toThrow('名单');
    expect(downloadBlob).toHaveBeenCalledTimes(1);
  });

  it('requires a new selection when an unseen teammate changes on an account-only team', async () => {
    const p = payload('acm', false, true);
    const red = team(alpha, '红队', [10]);
    let revision = 7;
    mockContest(false, () => teamBoard({ ...red, team: { ...red.team, revision } }));
    const preview = await loadExportPreview(p);
    revision++;
    await expect(downloadTeachingFiles(p, options, preview, [], vi.fn())).rejects.toThrow('名单');
  });
});
