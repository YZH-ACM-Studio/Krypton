// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDraftConfig, type ProblemKind, type TeachType } from '@hydrooj/common';
import {
  applyMidExamAppendRequest,
  createMidExamBatchId,
  parseMidExamAppendContext,
  previewMidExamAppendRequest,
  saveComposition,
} from '@/pages/teach/compose/save';
import { parseContestSnapshot, parseHomeworkSnapshot, parsePracticeSnapshot } from '@/pages/teach/legacy-forms';
import { paperChangeCount, paperFromPayload, paperIssues, paperQuotas, paperScores, setPaperHint, setItemScore } from '@/pages/teach/paper';
import type { PaperItem, PaperStage, PaperState } from '@/pages/teach/paper';

const transport = vi.hoisted(() => ({
  reason: vi.fn<(options: unknown) => Promise<string | null>>(),
  getJson: vi.fn<(path: string, fallback: string) => Promise<unknown>>(),
  postForm: vi.fn<(path: string, body: URLSearchParams, fallback: string) => Promise<Record<string, unknown>>>(),
  postJson: vi.fn<(path: string, body: Record<string, unknown>, fallback: string) => Promise<Record<string, unknown>>>(),
}));

vi.mock('@/components/ui/dialog', () => ({ promptDialog: transport.reason }));

vi.mock('@/pages/teach/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/pages/teach/api')>();
  return {
    ...actual,
    getJson: transport.getJson,
    postForm: transport.postForm,
    postJson: transport.postJson,
  };
});

const ROUTE_ID = 'route-id';
const SNAPSHOT_ID = 'snapshot-doc';
const BLOCKED = '试卷还有问题没解决，不能保存';
const SERVER_ERROR = '标题不能为空';
const COMPETITION_VERSION = 'b'.repeat(64);

type PaperIssueCode = 'quota_exceeds_pool' | 'mixed_scores_in_draw' | 'quota_invalid';

function item(docId: number, kind: ProblemKind, score: number | null, stageId: number | null = null): PaperItem {
  return {
    docId,
    pid: `P${docId}`,
    title: `题目 ${docId}`,
    kind,
    score,
    hidden: false,
    stageId,
  };
}

function paperState(
  type: TeachType,
  rule: string,
  items: PaperItem[],
  draw = false,
  quotas: Partial<Record<ProblemKind, number>> = {},
  stages: PaperStage[] | null = null,
): PaperState {
  return {
    type,
    rule,
    items,
    stages,
    draw,
    quotas,
  };
}

function contestPayload(rule: string, quotas: Record<string, number> | null): Record<string, unknown> {
  const tdoc: Record<string, unknown> = {
    _id: SNAPSHOT_ID,
    title: '期末卷',
    content: '闭卷',
    rule,
    pids: [8, 9],
    score: { 8: 10, 9: 20 },
    rated: true,
  };
  if (quotas) tdoc.examPaperQuotas = quotas;
  return {
    page_name: 'contest_edit',
    inviteCode: 'invite-1',
    duration: 3,
    beginAt: '2026-10-16T06:30:00.000Z',
    participationRevision: 4,
    activeTeamCount: 0,
    recordCount: 1,
    canAutoHideProblems: false,
    canManageTeamBatches: false,
    canUpdatePlannedTeamBatch: false,
    teamBatches: [],
    scopeSchools: [],
    scopeGroups: [],
    pids: '8,9',
    tdoc,
  };
}

function homeworkPayload(): Record<string, unknown> {
  return {
    page_name: 'homework_edit',
    extensionDays: 1,
    dateBeginText: '2026-10-17',
    timeBeginText: '08:00',
    datePenaltyText: '2026-10-24',
    timePenaltyText: '23:59',
    penaltyRules: { 1: 0.9 },
    scopeGroups: [],
    participantScopeMode: 'groups',
    participantGroupIds: ['g1'],
    pids: [8, 9],
    tdoc: {
      _id: SNAPSHOT_ID,
      title: '函数作业',
      content: '写出过程',
      pids: [8, 9],
      score: { 8: 1, 9: 2 },
      rated: false,
      maintainer: [7],
      assign: ['class-a'],
      langs: ['py.py3'],
    },
  };
}

function practicePayload(): Record<string, unknown> {
  return {
    page_name: 'problem_set_edit',
    groups: [],
    audience: { public: false, groupIds: ['g1'] },
    dag: [
      { _id: 1, title: '旧阶段', requireNids: [], pids: [9] },
    ],
    tdoc: {
      _id: SNAPSHOT_ID,
      title: '循环练习',
      content: '说明',
      description: '简介',
      pin: false,
    },
  };
}

function callAt(calls: ReadonlyArray<ReadonlyArray<unknown>>, index: number): ReadonlyArray<unknown> {
  const call = calls[index];
  expect(call, `call ${index}`).toBeTruthy();
  if (!call) throw new TypeError(`missing call ${index}`);
  return call;
}

function requiredParam(body: URLSearchParams, name: string): string {
  const value = body.get(name);
  expect(value, name).not.toBeNull();
  if (value === null) throw new TypeError(`missing ${name}`);
  return value;
}

function postedForm(fetchSnapshot = true): { path: string; body: URLSearchParams } {
  expect(transport.getJson).toHaveBeenCalledTimes(fetchSnapshot ? 1 : 0);
  expect(transport.postForm).toHaveBeenCalledTimes(1);
  const posted = callAt(transport.postForm.mock.calls, 0);
  expect(posted[2]).toBe('保存失败');
  if (!(posted[1] instanceof URLSearchParams) || typeof posted[0] !== 'string') throw new TypeError('save request');
  if (fetchSnapshot) {
    expect(transport.getJson.mock.invocationCallOrder[0]).toBeLessThan(transport.postForm.mock.invocationCallOrder[0] ?? 0);
    expect(posted[0]).toBe(transport.getJson.mock.calls[0]?.[0]);
  }
  return { path: posted[0], body: posted[1] };
}

function allowSave(payload: unknown): void {
  transport.getJson.mockResolvedValue(payload);
  transport.postForm.mockResolvedValue({ revision: 2 });
}

async function rejectedError(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new TypeError('expected an Error');
    return error;
  }
  throw new Error('expected the save to fail');
}

describe('compose save', () => {
  beforeEach(() => {
    transport.reason.mockReset();
    transport.getJson.mockReset();
    transport.postForm.mockReset();
    transport.postJson.mockReset();
  });

  it('saves overrides only on the selected exam, preserving them across edits and explicitly clearing the last one', async () => {
    const row = (docId: number, kind: ProblemKind) => ({
      ...item(docId, kind, 10), mine: false, difficulty: null,
    });
    const source = {
      revision: 2, target: null, stages: null, examPaperQuotas: null,
      problems: [
        { ...row(1, 'function'), hintOverride: 'off' as const },
        { ...row(2, 'program_fill'), compiledFill: true },
        row(3, 'program_fill'),
      ],
    };
    const container = { type: 'exam' as const, rule: 'contest', setPurpose: 'exam' as const, setCodePolicy: 'highest' as const };
    const paper = paperFromPayload(source, container);
    const next = setPaperHint(paper, 2, 'on');
    expect(paperChangeCount(paper, next)).toBe(1);
    expect(paper.items[1]?.hintOverride).toBeUndefined();
    expect(() => setPaperHint(paper, 3, 'on')).toThrow('paper_hint_unavailable');
    const contest = paperFromPayload(source, { ...container, setPurpose: 'contest' });
    expect(() => setPaperHint(contest, 1, 'off')).toThrow('paper_hint_unavailable');
    allowSave({});
    await saveComposition({ type: 'exam', id: ROUTE_ID, current: setItemScore(next, 2, 12) });
    expect(JSON.parse(requiredParam(postedForm(false).body, 'paperEdit'))).toMatchObject({
      revision: 2, hintOverrides: { 1: 'off', 2: 'on' }, points: { 1: 10, 2: 12, 3: 10 },
    });
    transport.postForm.mockClear();
    await saveComposition({ type: 'exam', id: ROUTE_ID, current: setPaperHint(paper, 1, undefined) });
    expect(JSON.parse(requiredParam(postedForm(false).body, 'paperEdit')).hintOverrides).toEqual({});
  });

  it('carries the hint revision without posting scores for an ACM-scored exam', async () => {
    const payload = contestPayload('contest', null);
    const doc = payload.tdoc;
    if (typeof doc !== 'object' || doc === null) throw new Error('missing contest document');
    const config = createDraftConfig('exam');
    config.settings.codePolicy = 'acm';
    Reflect.set(doc, 'setConfig', config);
    const paper = paperFromPayload({
      hintRevision: config.revision, stages: null, examPaperQuotas: null,
      problems: [{ ...item(8, 'programming', null), mine: false, difficulty: null }],
    }, { type: 'exam', rule: 'contest', setCodePolicy: 'acm', setPurpose: 'exam' });
    allowSave(payload);
    const current = setPaperHint(paper, 8, 'on');
    await expect(saveComposition({ type: 'exam', id: ROUTE_ID, current })).resolves.toBe(2);
    const { body } = postedForm();
    expect(body.get('hintRevision')).toBe(String(config.revision));
    expect(body.get('hintOverrides')).toBe('{"8":"on"}');
    expect(body.has('problemScores')).toBe(false);
  });

  it.each([['exam', 'contest'], ['acm', 'acm'], ['oi', 'ledo']] as const)('saves configured %s/%s scores through the real snapshot and form serializers', async (type, rule) => {
    const payload = contestPayload(rule, null);
    const doc = payload.tdoc;
    if (typeof doc !== 'object' || doc === null) throw new Error('missing contest document');
    Reflect.set(doc, 'setConfig', createDraftConfig('homework'));
    expect(parseContestSnapshot(payload).state.setCodePolicy).toBe('highest');
    const current = { ...paperState(type, rule, [item(8, 'single', 35), item(9, 'programming', 65)]), setCodePolicy: 'highest' as const, revision: 1 };
    allowSave(payload);
    await saveComposition({ type, id: ROUTE_ID, current });
    const { body } = postedForm(false);
    expect(JSON.parse(requiredParam(body, 'paperEdit'))).toEqual({ revision: 1, points: { 8: 35, 9: 65 }, target: null, quotas: null, excluded: [] });
    expect(body.get('operation')).toBe('update_problems');
    expect([...body.keys()].sort()).toEqual(['operation', 'paperEdit', 'pids']);
  });

  it('shows the impact once, posts the reason and preserves fractional points and excluded questions', async () => {
    const sent: Record<string, unknown>[] = [];
    transport.postForm.mockImplementation(async (_path, body) => {
      sent.push(JSON.parse(requiredParam(body, 'paperEdit')));
      return sent.length === 1 ? { confirmation: { fingerprint: 'preview', participants: 3, changes: ['100 → 90'], locked: 1, passScore: 60 } } : { revision: 8 };
    });
    transport.reason.mockResolvedValue('更正题目');
    const current = { ...paperState('exam', 'exam', [item(8, 'single', 2.55), { ...item(9, 'programming', 10), excluded: true }]),
      revision: 7, target: 100, setCodePolicy: 'highest' as const };
    await expect(saveComposition({ type: 'exam', id: ROUTE_ID, current })).resolves.toBe(8);
    expect(transport.reason).toHaveBeenCalledOnce();
    expect(sent[0]).toEqual({ revision: 7, points: { 8: 2.55, 9: 10 }, excluded: [9], target: 100, quotas: null });
    expect(sent[1]).toEqual({ ...sent[0], confirm: 'preview', reason: '更正题目' });
  });

  it('refuses a score save if the canonical policy changed after the composer was opened', async () => {
    const payload = contestPayload('contest', null);
    const doc = payload.tdoc;
    if (typeof doc !== 'object' || doc === null) throw new Error('missing contest document');
    const config = createDraftConfig('contest');
    config.settings.codePolicy = 'acm';
    Reflect.set(doc, 'setConfig', config);
    allowSave(payload);
    transport.postForm.mockRejectedValueOnce(new Error('试卷已被修改'));
    await expect(saveComposition({ type: 'exam', id: ROUTE_ID, current: { ...paperState('exam', 'contest', [item(8, 'programming', 100)]), setCodePolicy: 'highest', revision: 1 } })).rejects.toThrow('试卷已被修改');
  });

  it('refuses a homework save when a stale ACM composer no longer matches the scoring policy', async () => {
    const payload = homeworkPayload();
    const doc = payload.tdoc;
    if (typeof doc !== 'object' || doc === null) throw new Error('missing homework document');
    Reflect.set(doc, 'setConfig', createDraftConfig('homework'));
    allowSave(payload);
    await expect(saveComposition({ type: 'homework', id: ROUTE_ID, current: { ...paperState('homework', 'homework', [item(8, 'programming', null)]), setCodePolicy: 'acm' } })).rejects.toThrow('题目集设置已变更');
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it('saves a configured homework paper without confirming projected default dates or changing audience', async () => {
    const payload = homeworkPayload();
    const doc = payload.tdoc;
    if (typeof doc !== 'object' || doc === null) throw new Error('missing homework document');
    Reflect.set(doc, 'setConfig', createDraftConfig('homework'));
    allowSave(payload);
    await saveComposition({ type: 'homework', id: ROUTE_ID, current: { ...paperState('homework', 'homework', [item(8, 'single', 15)]), setCodePolicy: 'highest', revision: 1 } });
    const { body } = postedForm(false);
    expect([...body.keys()].sort()).toEqual(['operation', 'paperEdit', 'pids']);
    expect(JSON.parse(requiredParam(body, 'paperEdit')).points).toEqual({ 8: 15 });
  });

  it('posts an acm paper in the new order without exam scores', async () => {
    const payload = { ...contestPayload('acm', null), legacyPaperVersion: COMPETITION_VERSION };
    const parsed = parseContestSnapshot(payload);
    expect(parsed.state.pids).toEqual([8, 9]);
    expect(parsed.state.scores).toEqual({ 8: 10, 9: 20 });
    const current = { ...paperState('acm', 'acm', [
      item(21, 'programming', null),
      item(8, 'function', null),
    ]), legacyPaperVersion: COMPETITION_VERSION };
    expect(paperIssues(current)).toEqual([]);
    allowSave(payload);
    transport.postForm.mockResolvedValueOnce({ legacyPaperVersion: 'c'.repeat(64) });

    await saveComposition({ type: 'acm', id: ROUTE_ID, current });

    const { path, body } = postedForm();
    expect(path).toBe(`/contest/${ROUTE_ID}/edit`);
    expect(body.get('pids')).toBe('21,8');
    expect(body.has('examScores')).toBe(false);
    expect(body.get('title')).toBe('期末卷');
    expect(body.get('code')).toBe('invite-1');
    expect(body.get('rule')).toBe('acm');
    expect(body.get('legacyPaperVersion')).toBe(COMPETITION_VERSION);
  });

  it('posts oi exam scores as json from the paper', async () => {
    const payload = { ...contestPayload('oi', null), legacyPaperVersion: COMPETITION_VERSION };
    expect(parseContestSnapshot(payload).state.scores).toEqual({ 8: 10, 9: 20 });
    const current = { ...paperState('oi', 'oi', [
      item(21, 'programming', 30),
      item(8, 'programming', 70),
    ]), legacyPaperVersion: COMPETITION_VERSION };
    expect(paperScores(current)).toEqual({ 21: 30, 8: 70 });
    expect(paperIssues(current)).toEqual([]);
    allowSave(payload);
    const saved = 'c'.repeat(64);
    transport.postForm.mockResolvedValueOnce({ legacyPaperVersion: saved });

    await expect(saveComposition({ type: 'oi', id: ROUTE_ID, current })).resolves.toEqual({ version: saved, pending: false });

    const { path, body } = postedForm();
    expect(path).toBe(`/contest/${ROUTE_ID}/edit`);
    expect(body.get('pids')).toBe('21,8');
    expect(JSON.parse(requiredParam(body, 'examScores'))).toEqual({ 21: 30, 8: 70 });
    expect(body.get('title')).toBe('期末卷');
    expect(body.get('rule')).toBe('oi');
    expect(body.get('legacyPaperVersion')).toBe(COMPETITION_VERSION);
    transport.getJson.mockResolvedValueOnce({ ...payload, legacyPaperVersion: saved });
    transport.postForm.mockResolvedValueOnce({ legacyPaperVersion: 'd'.repeat(64) });
    await saveComposition({ type: 'oi', id: ROUTE_ID, current: { ...setItemScore(current, 21, 40), legacyPaperVersion: saved } });
    expect(transport.postForm.mock.calls[1]?.[1].get('legacyPaperVersion')).toBe(saved);
  });

  it('blocks stale OI composition after a score changed under the same rule', async () => {
    const current = paperState('oi', 'oi', [item(8, 'programming', 30), item(9, 'programming', 70)]);
    allowSave({ ...contestPayload('oi', null), legacyPaperVersion: 'a'.repeat(64) });
    for (const legacyPaperVersion of [COMPETITION_VERSION, undefined]) {
      await expect(saveComposition({ type: 'oi', id: ROUTE_ID, current: { ...current, legacyPaperVersion } })).rejects.toThrow('刷新');
    }
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it.each(['oi', 'acm'] as const)('resumes only the exact pending %s composition without posting unrelated settings', async (type) => {
    const saved = 'c'.repeat(64);
    const pending = {
      ...contestPayload(type, null), legacyPaperVersion: saved, legacyPaperRetryVersion: COMPETITION_VERSION,
    };
    const current = { ...paperState(type, type, [
      item(8, 'programming', type === 'oi' ? 10 : null), item(9, 'programming', type === 'oi' ? 20 : null),
    ]), legacyPaperVersion: COMPETITION_VERSION };
    allowSave(pending);
    const save = (paper: PaperState) => saveComposition({ type, id: ROUTE_ID, current: paper });
    await expect(save({ ...current, legacyPaperVersion: 'd'.repeat(64) })).rejects.toThrow('刷新');
    await expect(save({ ...current, items: [...current.items].reverse() })).rejects.toThrow('刷新');
    if (type === 'oi') await expect(save(setItemScore(current, 8, 27))).rejects.toThrow('刷新');
    expect(transport.postForm).not.toHaveBeenCalled();
    transport.getJson.mockClear();
    transport.postForm.mockResolvedValueOnce({ legacyPaperVersion: saved });
    await expect(save(current)).resolves.toEqual({ version: saved, pending: false });
    expect(Object.fromEntries(postedForm().body)).toEqual({
      operation: 'resume_paper', legacyPaperVersion: COMPETITION_VERSION, savedPaperVersion: saved,
    });
  });

  it('blocks stale OI composition after another teacher switches to a drawn legacy exam', async () => {
    const current = paperState('oi', 'oi', [item(8, 'programming', 30), item(21, 'function', 70)]);
    allowSave({ ...contestPayload('exam', { programming: 1 }), legacyPaperVersion: 'a'.repeat(64) });
    await expect(saveComposition({ type: 'oi', id: ROUTE_ID, current: { ...current, legacyPaperVersion: COMPETITION_VERSION } }))
      .rejects.toThrow('请刷新后重新组卷');
    expect(transport.getJson).toHaveBeenCalledOnce();
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it('sends only the legacy exam paper and carries the confirmed version into a second save', async () => {
    const payload = contestPayload('exam', { single: 9 });
    expect(parseContestSnapshot(payload).state.examPaperQuotas).toEqual({ single: 9 });
    const items = [item(11, 'single', 2), item(12, 'single', 2)];
    const drawn = { ...paperState('exam', 'exam', items, true, { single: 2, true_false: 0 }), legacyPaperVersion: 'first', hintEditor: {} };
    const closed = paperState('exam', 'exam', items, false, { single: 2 });
    expect(paperQuotas(drawn)).toEqual({ single: 2 });
    expect(paperQuotas(closed)).toBeNull();
    expect(paperIssues(drawn)).toEqual([]);
    expect(paperIssues(closed)).toEqual([]);

    transport.postForm.mockResolvedValueOnce({ legacyPaperVersion: 'second' }).mockResolvedValueOnce({ legacyPaperVersion: 'third' });
    await expect(saveComposition({ type: 'exam', id: ROUTE_ID, current: drawn })).resolves.toEqual({ version: 'second', pending: false });
    const drawnPost = postedForm(false);
    expect(drawnPost.path).toBe(`/contest/${ROUTE_ID}/edit`);
    expect(drawnPost.body.get('pids')).toBe('11,12');
    expect([...drawnPost.body.keys()].sort()).toEqual(['hintOverrides', 'operation', 'paperEdit', 'pids']);
    expect(drawnPost.body.get('operation')).toBe('update_problems');
    expect(JSON.parse(requiredParam(drawnPost.body, 'paperEdit'))).toEqual({
      version: 'first', scores: { 11: 2, 12: 2 }, quotas: { single: 2 },
    });

    transport.getJson.mockClear();
    transport.postForm.mockClear();
    await saveComposition({ type: 'exam', id: ROUTE_ID, current: { ...closed, legacyPaperVersion: 'second', hintEditor: {} } });
    const closedPost = postedForm(false);
    expect(closedPost.path).toBe(`/contest/${ROUTE_ID}/edit`);
    expect(JSON.parse(requiredParam(closedPost.body, 'paperEdit'))).toEqual({
      version: 'second', scores: { 11: 2, 12: 2 }, quotas: null,
    });
    expect(closedPost.body.get('pids')).toBe('11,12');
  });

  it('requires the original homework version and keeps deadline and audience fields out of the paper write', async () => {
    const payload = homeworkPayload();
    const parsed = parseHomeworkSnapshot(payload);
    expect(parsed.state.pids).toEqual([8, 9]);
    expect(parsed.state.scores).toEqual({ 8: 1, 9: 2 });
    const current = paperState('homework', 'homework', [
      item(31, 'single', 5),
      item(32, 'blank', 8),
    ]);
    expect(paperScores(current)).toEqual({ 31: 5, 32: 8 });
    expect(paperIssues(current)).toEqual([]);
    await expect(saveComposition({ type: 'homework', id: ROUTE_ID, current })).rejects.toThrow('请刷新组卷页');
    expect(transport.postForm).not.toHaveBeenCalled();
    transport.postForm.mockResolvedValue({ legacyPaperVersion: 'next', legacyPaperPending: true });

    await expect(saveComposition({ type: 'homework', id: ROUTE_ID, current: { ...current, legacyPaperVersion: 'first', hintEditor: {} } }))
      .resolves.toEqual({ version: 'next', pending: true });

    const { path, body } = postedForm(false);
    expect(path).toBe(`/homework/${ROUTE_ID}/edit`);
    expect(body.get('pids')).toBe('31,32');
    expect(JSON.parse(requiredParam(body, 'paperEdit'))).toEqual({ version: 'first', scores: { 31: 5, 32: 8 }, quotas: null });
    expect([...body.keys()].sort()).toEqual(['hintOverrides', 'operation', 'paperEdit', 'pids']);
  });

  it('posts practice stage pids in the dag', async () => {
    const payload = practicePayload();
    const parsed = parsePracticeSnapshot(payload);
    expect(parsed.state.stages.map((stage) => stage.pids)).toEqual([[9]]);
    const stages: PaperStage[] = [
      { id: 1, title: '基础', requireIds: [] },
      { id: 2, title: '提高', requireIds: [1] },
    ];
    const current = paperState('practice', 'practice', [
      item(3, 'programming', null, 1),
      item(4, 'function', null, 2),
      item(5, 'programming', null, 1),
    ], false, {}, stages);
    expect(paperIssues(current)).toEqual([]);
    allowSave(payload);

    await saveComposition({ type: 'practice', id: ROUTE_ID, current });

    const { path, body } = postedForm();
    expect(path).toBe(`/problem-sets/${ROUTE_ID}/edit`);
    expect(JSON.parse(requiredParam(body, 'dag'))).toEqual([
      { _id: 1, title: '基础', requireNids: [], pids: [3, 5] },
      { _id: 2, title: '提高', requireNids: [1], pids: [4] },
    ]);
    expect(body.get('title')).toBe('循环练习');
    expect(body.get('audienceGroupIds')).toBe('g1');
  });

  it('refuses to post while the paper still has issues', async () => {
    const cases: Array<{ issue: PaperIssueCode; current: PaperState }> = [
      {
        issue: 'quota_exceeds_pool',
        current: paperState('exam', 'exam', [item(11, 'single', 2)], true, { single: 4 }),
      },
      {
        issue: 'mixed_scores_in_draw',
        current: paperState('exam', 'exam', [item(11, 'single', 2), item(12, 'single', 4)], true, { single: 2 }),
      },
      {
        issue: 'quota_invalid',
        current: paperState('exam', 'exam', [item(11, 'single', 2)], true, { single: 0 }),
      },
    ];
    for (const entry of cases) {
      expect(paperIssues(entry.current).some((issue) => issue.issue === entry.issue), entry.issue).toBe(true);
    }

    for (const entry of cases) {
      transport.getJson.mockClear();
      transport.postForm.mockClear();
      const error = await rejectedError(() => saveComposition({ type: 'exam', id: ROUTE_ID, current: entry.current }));
      expect(Object.getPrototypeOf(error), entry.issue).toBe(Error.prototype);
      expect(error.message, entry.issue).toBe(BLOCKED);
      expect(transport.getJson, entry.issue).not.toHaveBeenCalled();
      expect(transport.postForm, entry.issue).not.toHaveBeenCalled();
    }
  });

  it('posts every cross-chapter reference back to the legacy endpoint without changing other fields', async () => {
    const stages = [
      { id: 32, title: '2022秋', requireIds: [], pids: [2854, 2855] },
      { id: 28, title: '2021秋', requireIds: [32], pids: [2854] },
      { id: 27, title: '2021夏', requireIds: [], pids: [2854] },
      { id: 26, title: '2021春', requireIds: [], pids: [2854] },
    ];
    const dag = stages.map((stage) => ({ _id: stage.id, title: stage.title, requireNids: stage.requireIds, pids: stage.pids }));
    const snapshot = { ...practicePayload(), dag };
    transport.getJson.mockResolvedValue(snapshot);
    const current = paperFromPayload({
      stages,
      examPaperQuotas: null,
      problems: stages.flatMap((stage) => stage.pids.map((docId) => ({
        ...item(docId, 'programming', null), mine: true, difficulty: null,
      }))),
    }, { type: 'practice', rule: 'problem_set' });
    await saveComposition({ type: 'practice', id: ROUTE_ID, current });
    const { path, body } = postedForm();
    expect(path).toBe(`/problem-sets/${ROUTE_ID}/edit`);
    expect(JSON.parse(requiredParam(body, 'dag'))).toEqual(dag);
    expect(body.get('title')).toBe('循环练习');
    expect(body.get('content')).toBe('说明');
    expect(body.get('audienceGroupIds')).toBe('g1');
    expect(snapshot.dag).toEqual(dag);
  });

  it('throws the server message when the post fails', async () => {
    const payload = { ...contestPayload('acm', null), legacyPaperVersion: COMPETITION_VERSION };
    const current = { ...paperState('acm', 'acm', [item(21, 'programming', null)]), legacyPaperVersion: COMPETITION_VERSION };
    expect(paperIssues(current)).toEqual([]);
    transport.getJson.mockResolvedValue(payload);
    transport.postForm.mockRejectedValue(new Error(SERVER_ERROR));

    const error = await rejectedError(() => saveComposition({ type: 'acm', id: ROUTE_ID, current }));

    expect(error.message).toBe(SERVER_ERROR);
    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect(transport.getJson).toHaveBeenCalledTimes(1);
    expect(transport.postForm).toHaveBeenCalledTimes(1);
    const posted = callAt(transport.postForm.mock.calls, 0);
    expect(posted[0]).toBe(`/contest/${ROUTE_ID}/edit`);
    expect(posted[2]).toBe('保存失败');
  });

  it('sends syncRawMax in paperEdit and includes sync count in confirmation prompt', async () => {
    const current: PaperState = {
      ...paperState('oi', 'oi', [
        { ...item(3661, 'programming', 20), rawMax: 25, currentRawMax: 20, syncRawMax: true },
        { ...item(3664, 'programming', 25), rawMax: 25, currentRawMax: 25 },
      ]),
      setCodePolicy: 'highest',
      revision: 9,
      target: 45,
    };
    transport.postForm
      .mockResolvedValueOnce({
        confirmation: { fingerprint: 'fp-sync-1', participants: 42, changes: [], locked: 0, passScore: null },
      })
      .mockResolvedValueOnce({ revision: 10 });
    transport.reason.mockResolvedValueOnce('同步题库测试点满分');

    await saveComposition({ type: 'oi', id: ROUTE_ID, current });

    const first = callAt(transport.postForm.mock.calls, 0);
    expect(first[1]).toBeInstanceOf(URLSearchParams);
    if (!(first[1] instanceof URLSearchParams)) throw new TypeError('expected URLSearchParams');
    const firstEdit = JSON.parse(requiredParam(first[1], 'paperEdit')) as Record<string, unknown>;
    expect(firstEdit.syncRawMax).toEqual([3661]);
    expect(transport.reason).toHaveBeenCalledTimes(1);
    const promptMessage = transport.reason.mock.calls[0]?.[0];
    expect(String(promptMessage)).toContain('将同步 1 道题的历史评测满分基数。');
    const second = callAt(transport.postForm.mock.calls, 1);
    expect(second[1]).toBeInstanceOf(URLSearchParams);
    if (!(second[1] instanceof URLSearchParams)) throw new TypeError('expected URLSearchParams');
    const secondEdit = JSON.parse(requiredParam(second[1], 'paperEdit')) as Record<string, unknown>;
    expect(secondEdit.syncRawMax).toEqual([3661]);
    expect(secondEdit.confirm).toBe('fp-sync-1');
    expect(secondEdit.reason).toBe('同步题库测试点满分');
  });

  it('omits excluded items from syncRawMax payload and confirmation message (P2-6)', async () => {
    const current: PaperState = {
      ...paperState('oi', 'oi', [
        { ...item(3661, 'programming', 20), rawMax: 25, currentRawMax: 20, excluded: true, syncRawMax: true },
        { ...item(3664, 'programming', 25), rawMax: 25, currentRawMax: 25 },
      ]),
      setCodePolicy: 'highest',
      revision: 9,
      target: 25,
    };
    transport.postForm
      .mockResolvedValueOnce({
        confirmation: { fingerprint: 'fp-excl-1', participants: 12, changes: [], locked: 0, passScore: null },
      })
      .mockResolvedValueOnce({ revision: 10 });
    transport.reason.mockResolvedValueOnce('剔除错题');

    await saveComposition({ type: 'oi', id: ROUTE_ID, current });

    const first = callAt(transport.postForm.mock.calls, 0);
    if (!(first[1] instanceof URLSearchParams)) throw new TypeError('expected URLSearchParams');
    const firstEdit = JSON.parse(requiredParam(first[1], 'paperEdit')) as Record<string, unknown>;
    expect(firstEdit.syncRawMax).toBeUndefined();
    expect(String(transport.reason.mock.calls[0]?.[0])).not.toContain('历史评测满分基数');
  });

  it('generates Chrome-86-safe UUID batch IDs without crypto.randomUUID and parses mid-exam append requests/responses (ADD.1)', async () => {
    const originalRandomUUID = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID');
    Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: undefined });
    try {
      const batchA = createMidExamBatchId();
      const batchB = createMidExamBatchId();
      expect(batchA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(batchB).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(batchA).not.toBe(batchB);
    } finally {
      if (originalRandomUUID) Object.defineProperty(globalThis.crypto, 'randomUUID', originalRandomUUID);
    }

    expect(parseMidExamAppendContext({})).toBeNull();
    const parsedMeta = parseMidExamAppendContext({
      midExamAppend: {
        linkedToExamEvent: true,
        startedRoundCount: 4,
        revision: 3,
        eligible: true,
        blockedReason: null,
        batches: [{
          batchId: 'b-1',
          order: 1,
          addedAt: '2026-10-17T02:10:00.000Z',
          pids: [99],
          items: [{ pid: 99, points: 10 }],
          completedAt: '2026-10-17T02:10:01.000Z',
          affectedRoundCount: 3,
          supplementRoundCount: 1,
          skippedForcedCount: 1,
          paperVersion: 'pv-1',
        }],
        pendingBatch: null,
      },
    });
    expect(parsedMeta?.linkedToExamEvent).toBe(true);
    expect(parsedMeta?.batches[0]?.pids).toEqual([99]);

    transport.postJson.mockResolvedValueOnce({
      ok: true,
      preview: {
        eligible: true,
        revision: 3,
        fingerprint: 'fp-mid-1',
        items: [{ pid: 11, kind: 'programming', rawMax: 100, points: 10 }],
        addedPoints: 10,
        answeringCount: 2,
        closedSupplementableCount: 1,
        forcedSkippedCount: 1,
        lockedSkippedCount: 0,
        totalExistingParticipants: 4,
        maxScoreChanges: ['100 → 110'],
        newPaperMaxBefore: 100,
        newPaperMaxAfter: 110,
        passScore: 60,
      },
    });
    const preview = await previewMidExamAppendRequest({
      type: 'exam',
      id: ROUTE_ID,
      expectedRevision: 3,
      items: [{ pid: 11, points: 10 }],
    });
    expect(preview.fingerprint).toBe('fp-mid-1');
    expect(preview.answeringCount).toBe(2);
    expect(preview.forcedSkippedCount).toBe(1);
    expect(transport.postJson).toHaveBeenCalledWith(
      `/teach/exam/${ROUTE_ID}/mid-exam-append/preview`,
      { expectedRevision: 3, items: [{ pid: 11, points: 10 }] },
      '考中追加预检失败',
    );

    transport.postJson.mockResolvedValueOnce({
      ok: true,
      idempotentReplay: false,
      resumed: false,
      revision: 4,
      batch: {
        batchId: 'batch-uuid-1',
        order: 2,
        addedAt: '2026-10-17T02:15:00.000Z',
        pids: [11],
        items: [{ pid: 11, points: 10 }],
        completedAt: '2026-10-17T02:15:01.000Z',
        affectedRoundCount: 3,
        supplementRoundCount: 1,
        skippedForcedCount: 1,
        paperVersion: 'pv-2',
      },
    });
    const applied = await applyMidExamAppendRequest({
      type: 'exam',
      id: ROUTE_ID,
      batchId: 'batch-uuid-1',
      expectedRevision: 3,
      items: [{ pid: 11, points: 10 }],
      confirmFingerprint: 'fp-mid-1',
    });
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.revision).toBe(4);
      expect(applied.batch.order).toBe(2);
    }
    expect(transport.postJson).toHaveBeenLastCalledWith(
      `/teach/exam/${ROUTE_ID}/mid-exam-append`,
      {
        batchId: 'batch-uuid-1',
        expectedRevision: 3,
        items: [{ pid: 11, points: 10 }],
        confirmFingerprint: 'fp-mid-1',
      },
      '考中追加失败',
    );
  });
});
