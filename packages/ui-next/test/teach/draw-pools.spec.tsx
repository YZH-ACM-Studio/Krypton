import { useReducer, useState } from 'react';
import { DndContext } from '@dnd-kit/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { BankPane } from '@/pages/teach/compose/bank-pane';
import { composeReducer, initialComposeState, type ComposeAction } from '@/pages/teach/compose/draft';
import { PaperPane } from '@/pages/teach/compose/paper-pane';
import { saveComposition } from '@/pages/teach/compose/save';
import type { TeachBankItem } from '@/pages/teach/model';
import {
  paperChangeCount, paperFromPayload, paperFullScore, paperIssues, paperQuotas, paperScores, paperSummary, type PaperItem, type PaperState,
} from '@/pages/teach/paper';
import { convertQuotas, poolShortages } from '@/pages/teach/paper-pools';
import { PaperView } from '@/pages/teach/paper-view';

const api = vi.hoisted(() => ({
  getJson: vi.fn<(path: string) => Promise<unknown>>(),
  postForm: vi.fn<(path: string, body: URLSearchParams) => Promise<Record<string, unknown>>>(),
}));
vi.mock('@/pages/teach/api', async (original) => ({ ...await original<typeof import('@/pages/teach/api')>(), ...api }));

const item = (docId: number, score: number): PaperItem => ({
  docId, pid: `P${docId}`, kind: 'single', title: `单选 ${docId}`, hidden: false, stageId: null, score,
});
const target = { beforeDocId: null, stageId: null };
function paper(): PaperState {
  return {
    type: 'homework', rule: 'homework', setCodePolicy: 'highest', revision: 5, stages: null, draw: true, drawRounds: 3,
    quotas: {}, items: [item(1, 4), ...[2, 3, 4, 5, 6].map((id) => item(id, 3)), item(7, 5), item(8, 5)],
    pools: [
      { id: 'array', name: '数组', kind: 'single', count: 2, pids: [2, 3, 4, 5, 6] },
      { id: 'loop', name: '循环', kind: 'single', count: 1, pids: [7, 8] },
    ],
  };
}

function edit(initial: PaperState, ...actions: ComposeAction[]) {
  return actions.reduce(composeReducer, initialComposeState(initial, 'upcoming')).current;
}

describe('named random pools in the paper editor', () => {
  beforeEach(() => {
    api.getJson.mockReset();
    api.postForm.mockReset().mockResolvedValue({ revision: 6 });
  });

  it('loads explicit membership, totals fixed and drawn questions and lists every shortage', () => {
    const initial = paper();
    const loaded = paperFromPayload({
      revision: 5, target: null, problems: initial.items.map((row) => ({ ...row, mine: true, difficulty: null })),
      stages: null, examPaperQuotas: null, drawPools: initial.pools, drawRounds: 3,
    }, { type: 'homework', rule: 'homework', setCodePolicy: 'highest' });
    expect(paperSummary(loaded)).toBe('题库 8 道 · 每人 4 道 · 满分 15');
    expect(poolShortages(loaded)).toEqual(['单选题「数组」还缺 1 道', '单选题「循环」还缺 1 道']);
    expect(poolShortages({ ...loaded, drawRounds: 1 })).toEqual([]);
    expect(poolShortages(edit(loaded, { type: 'toggleExcluded', docId: 3 }))[0]).toBe('单选题「数组」还缺 2 道');
    render(<PaperView state={loaded} activeKind="single" onActiveKindChange={vi.fn()} />);
    expect(screen.getByText('固定题区')).toBeVisible();
    expect(screen.getByText('数组')).toBeVisible();
    expect(screen.getByText('循环')).toBeVisible();
    expect(screen.getByText('小计 6 分')).toBeVisible();
  });

  it('only assigns newly added questions, moves atomically, and limits a score edit to its region', async () => {
    const initial = paper();
    const next = edit(initial,
      { type: 'add', items: [item(3, 100), item(9, 7), item(9, 7)], target: { ...target, poolId: 'loop' } },
      { type: 'add', items: [item(10, 8)], target },
      { type: 'assignPool', id: 'array', docId: 7 },
      { type: 'setItemScore', docId: 7, score: 2.5 },
      { type: 'setGroupScore', kind: 'single', score: 1 },
    );
    expect(next.pools?.map((pool) => pool.pids)).toEqual([[2, 3, 4, 5, 6, 7], [8, 9]]);
    expect(paperScores(next)).toEqual({ 1: 1, 10: 1, 2: 2.5, 3: 2.5, 4: 2.5, 5: 2.5, 6: 2.5, 7: 2.5, 8: 5, 9: 5 });
    expect(paperFullScore(next)).toBe(12);
    expect(initial).toEqual(paper());
    const changed = edit(next, { type: 'editPool', id: 'array', patch: { name: '数组遍历' } });
    expect(paperChangeCount(next, changed)).toBe(1);
    expect(await saveComposition({ type: 'homework', current: changed, id: 'abc' })).toBe(6);
    const sent = api.postForm.mock.calls[0]![1];
    expect(sent.get('pids')).toBe('1,10,2,3,4,5,6,7,8,9');
    expect(JSON.parse(sent.get('paperEdit')!)).toMatchObject({ revision: 5, quotas: null, pools: changed.pools, points: paperScores(changed) });
    const stopped = edit(changed, { type: 'setDraw', on: false });
    await saveComposition({ type: 'homework', current: stopped, id: 'abc' });
    expect(JSON.parse(api.postForm.mock.calls[1]![1].get('paperEdit')!)).toMatchObject({ pools: null, quotas: null });
  });

  it('binds the displayed draw count to the save and refuses an unrelated revision', async () => {
    const current = edit(paper(), { type: 'setTarget', target: 20 });
    const save = () => saveComposition({ type: 'homework', current, id: 'abc' });
    await expect(save()).resolves.toBe(6);
    expect(JSON.parse(api.postForm.mock.calls[0]![1].get('paperEdit')!)).toMatchObject({ revision: 5, drawRounds: 3 });
    api.postForm.mockResolvedValueOnce({ revision: 7 });
    await expect(save()).rejects.toThrow('试卷已被修改');
  });

  it('uses the visible drop position in each pool and never duplicates membership on removal', () => {
    const next = edit(paper(),
      { type: 'move', docId: 4, target: { ...target, poolId: 'loop', beforeDocId: 8 } },
      { type: 'add', items: [item(9, 10)], target: { ...target, poolId: 'loop', beforeDocId: 4 } },
      { type: 'remove', docId: 3 },
      { type: 'move', docId: 2, target: { ...target, poolId: null, beforeDocId: 1 } },
    );
    expect(next.items.map((entry) => entry.docId)).toEqual([2, 1, 5, 6, 7, 9, 4, 8]);
    expect(next.pools?.map((pool) => pool.pids)).toEqual([[5, 6], [7, 9, 4, 8]]);
    expect(paperScores(next)?.[4]).toBe(5);
    const removed = edit(next, { type: 'removePool', id: 'loop' });
    expect(removed.items.length).toBe(8);
    expect(removed.items.map((entry) => entry.docId)).toEqual([2, 1, 7, 9, 4, 8, 5, 6]);
    expect(paperFullScore(removed)).toBe(33);
  });

  it('inherits only a uniform destination score when moving or adding to a draft pool', async () => {
    const initial = paper();
    initial.items = initial.items.map((row) => row.docId === 3 ? { ...row, score: 50 } : row);
    const mixed = edit(initial,
      { type: 'move', docId: 7, target: { ...target, poolId: 'array', beforeDocId: 3 } },
      { type: 'assignPool', id: 'array', docId: 1 },
      { type: 'add', items: [item(9, 7)], target: { ...target, poolId: 'array' } },
    );
    expect(mixed.pools?.[0]?.pids).toEqual([2, 7, 3, 4, 5, 6, 1, 9]);
    expect(paperScores(mixed)).toMatchObject({ 1: 4, 2: 3, 3: 50, 7: 5, 9: 7 });
    expect(paperIssues(mixed)).toMatchObject([{ issue: 'mixed_scores_in_draw' }]);
    await expect(saveComposition({ type: 'homework', current: mixed, id: 'abc' })).rejects.toThrow('不能保存');
    expect(api.postForm).not.toHaveBeenCalled();
    const moved = edit(mixed, { type: 'move', docId: 3, target: { ...target, poolId: 'loop' } });
    expect(paperScores(moved)).toMatchObject({ 3: 5, 8: 5 });
  });

  it('rejects malformed pool assignments returned by the workbench', () => {
    const initial = paper();
    const problems = initial.items.map((row) => ({ ...row, mine: true, difficulty: null }));
    const payload = { revision: 5, target: null, problems, stages: null, examPaperQuotas: null };
    const container = { type: 'exam', rule: 'contest', setCodePolicy: 'highest' } as const;
    const pool = initial.pools![0]!;
    expect(() => paperFromPayload({ ...payload, drawPools: [pool, pool] }, container)).toThrow('membership');
    expect(() => paperFromPayload({ ...payload, drawPools: [{ ...pool, kind: 'blank' }] }, container)).toThrow('membership');
    expect(() => paperFromPayload({ ...payload, drawPools: [{ ...pool, pids: [1, 2] }] }, container)).toThrow('score_mixed');
  });

  it('lets a teacher repair a draft with lost marks and a removed candidate without guessing a score', async () => {
    const problems = [item(1, 100), item(2, 50)].map((row) => ({ ...row, mine: true, difficulty: null }));
    const pool = { id: 'x', name: '数组', kind: 'single' as const, pids: [3, 1, 2], count: 1 };
    const payload = { revision: 5, target: null, problems, stages: null, examPaperQuotas: null, drawPools: [pool] };
    const container = { type: 'exam', rule: 'contest', setCodePolicy: 'highest', setPublication: 'draft' } as const;
    const mixed = paperFromPayload({ ...payload, drawPools: [{ ...pool, pids: [1, 2] }] }, container);
    expect(paperIssues(mixed)).toMatchObject([{ issue: 'mixed_scores_in_draw' }]);
    const initial = paperFromPayload(payload, container);
    expect(paperScores(initial)).toEqual({ 1: 100, 2: 50 });
    expect(paperFullScore(initial)).toBeNull();
    await expect(saveComposition({ type: 'exam', current: initial, id: 'abc' })).rejects.toThrow('不能保存');
    const preview = render(<PaperView state={initial} activeKind="single" onActiveKindChange={vi.fn()} />);
    expect(screen.getByText(/「数组」.*分值不一致/)).toBeVisible();
    expect(screen.queryByText('每题 100 分')).toBeNull();
    preview.unmount();

    let edited = initial;
    function Editor() {
      const [state, dispatch] = useReducer(composeReducer, initialComposeState(initial, 'upcoming'));
      edited = state.current;
      return <DndContext><PaperPane state={state} dispatch={dispatch} /></DndContext>;
    }
    const user = userEvent.setup();
    render(<Editor />);
    expect(screen.getByText(/「数组」.*分值不一致/)).toBeVisible();
    expect(screen.getByLabelText('数组每题分值')).toHaveValue(null);
    await user.click(screen.getByRole('button', { name: '清理失效引用' }));
    expect(paperIssues(edited)).toMatchObject([{ issue: 'mixed_scores_in_draw' }]);
    await expect(saveComposition({ type: 'exam', current: edited, id: 'abc' })).rejects.toThrow('不能保存');
    expect(api.postForm).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('数组每题分值'), { target: { value: '100' } });
    expect(paperIssues(edited)).toEqual([]);
    expect(paperFullScore(edited)).toBe(100);
    expect(await saveComposition({ type: 'exam', current: edited, id: 'abc' })).toBe(6);
    const sent = JSON.parse(api.postForm.mock.calls[0]![1].get('paperEdit')!);
    expect(sent).toMatchObject({ points: { 1: 100, 2: 100 }, pools: [{ ...pool, pids: [1, 2] }] });
    expect(() => paperFromPayload(payload, { ...container, setPublication: 'published' })).toThrow('membership');
    expect(() => paperFromPayload({ ...payload, drawPools: [{ ...pool, kind: 'multi' }] }, container)).toThrow('membership');
  });

  it('keeps a draft repair pending across unrelated edits until cleanup is explicitly accepted', () => {
    const pool = { id: 'x', name: '数组', kind: 'single' as const, pids: [3, 1], count: 1 };
    const problems = [{ ...item(1, 10), mine: true, difficulty: null }];
    const initial = paperFromPayload({ revision: 5, target: null, problems, stages: null, examPaperQuotas: null, drawPools: [pool] },
      { type: 'exam', rule: 'contest', setCodePolicy: 'highest', setPublication: 'draft' });
    expect(paperIssues(initial)).toHaveLength(1);
    expect(paperChangeCount(initial, initial)).toBe(0);
    const added = edit(initial, { type: 'add', items: [item(4, 10)], target });
    expect(paperIssues(added)).toHaveLength(1);
    const cleaned = edit(initial, { type: 'removeMissingCandidates' });
    expect(paperIssues(cleaned)).toEqual([]);
    expect(paperChangeCount(initial, cleaned)).toBe(1);
    expect(cleaned.pools?.[0]?.pids).toEqual([1]);
    const restored = edit(initial, { type: 'add', items: [item(3, 20)], target });
    expect(restored.pools?.[0]?.pids).toEqual([1]);
    expect(paperIssues(restored)).toEqual([]);
    expect(paperScores(restored)).toEqual({ 1: 10, 3: 20 });
    const restoredToPool = edit(initial, { type: 'add', items: [item(3, 20)], target: { ...target, poolId: 'x' } });
    expect(restoredToPool.pools?.[0]?.pids).toEqual([1, 3]);
    expect(paperScores(restoredToPool)).toEqual({ 1: 10, 3: 10 });
  });

  it('keeps old quota draws intact and requires an explicit lossless conversion', () => {
    const old: PaperState = { ...paper(), pools: undefined, quotas: { single: 1 }, items: [item(1, 3), item(2, 4)] };
    expect(paperQuotas(old)).toEqual({ single: 1 });
    expect(paperSummary(old)).toContain('满分 3–4');
    expect(convertQuotas(old)).toContain('统一');
    const equal = edit(old, { type: 'setGroupScore', kind: 'single', score: 3 });
    const omitted = edit(equal, { type: 'add', items: [{ ...item(3, 3), kind: 'blank' }], target });
    expect(convertQuotas(omitted)).toContain('原本不抽取');
    expect(paperFullScore(omitted)).toBe(3);
    const named = edit(equal, { type: 'convertQuotas' });
    expect(named.pools).toMatchObject([{ count: 1, kind: 'single', pids: [1, 2] }]);
    expect(paperQuotas(named)).toBeNull();
    expect(paperFullScore(named)).toBe(3);
    expect(() => edit(named, { type: 'add', items: [{ ...item(3, 3), kind: 'blank' }], target: { ...target, poolId: 'single-1' } })).toThrow('invalid_items');
  });

  it('creates editable pools, enforces a name, and shows one score input per pool', async () => {
    function Editor() {
      const [state, dispatch] = useReducer(composeReducer, initialComposeState(paper(), 'upcoming'));
      return <DndContext><PaperPane state={state} dispatch={dispatch} /></DndContext>;
    }
    const user = userEvent.setup();
    render(<Editor />);
    expect(screen.getByLabelText('P2 分值')).toBeDisabled();
    expect(screen.getByLabelText('P1 分值')).toBeEnabled();
    fireEvent.change(screen.getByLabelText('数组每题分值'), { target: { value: '2.5' } });
    expect(screen.getByLabelText('P2 分值')).toHaveValue(2.5);
    expect(screen.getByLabelText('P7 分值')).toHaveValue(5);
    await user.click(screen.getByRole('button', { name: '新建随机池' }));
    const inputs = screen.getAllByLabelText('随机池名称');
    expect(inputs).toHaveLength(3);
    fireEvent.change(inputs[2]!, { target: { value: '指针' } });
    expect(screen.getByLabelText('指针每人抽题数')).toHaveValue(1);
    fireEvent.change(inputs[2]!, { target: { value: '' } });
    expect(screen.getByText('请给每个随机池填写名称。')).toBeVisible();
    const off = edit(paper(), { type: 'setDraw', on: false });
    expect(paperIssues(edit(off, { type: 'setDraw', on: true }))).toMatchObject([{ issue: 'pool_required' }]);
  });

  it('replaces previous checks only when the full filtered selection is ready', () => {
    const manual = composeReducer(initialComposeState(paper(), 'upcoming'), { type: 'select', docId: 11, on: true });
    const filtered = composeReducer(manual, { type: 'selectMany', ids: [9, 10, 9] });
    expect(manual.selection).toEqual([11]);
    expect(filtered.selection).toEqual([9, 10]);
    expect(composeReducer(filtered, { type: 'selectMany', ids: [] }).selection).toEqual([]);
  });

  it('selects every page of the current knowledge filter, skips duplicates and targets a named pool', async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn();
    const bankItem = (id: number): TeachBankItem => ({
      ...item(id, 3), difficulty: null, tags: [], nSubmit: 0, nAccept: 0, mine: true, schoolShared: false,
      ownerName: '教师', courseId: 'c', nodePath: ['数组'],
    });
    api.getJson.mockResolvedValueOnce({ courses: [{ id: 'c', title: '程序设计', hidden: false, total: 3,
      nodes: [{ id: 'arrays', title: '数组知识点', count: 3, children: [] }] }] })
      .mockResolvedValueOnce({ page: 1, pageCount: 2, total: 3, items: [bankItem(1), bankItem(9)] })
      .mockResolvedValueOnce({ page: 2, pageCount: 2, total: 3, items: [bankItem(10)] });
    function Bank() {
      const [selection, setSelection] = useState<number[]>([]);
      return <DndContext><BankPane
        type="exam"
        locked={false}
        pools={paper().pools}
        inPaper={new Set([1])}
        selection={new Set(selection)}
        onSelectMany={setSelection}
        onToggleSelect={vi.fn()}
        onClearSelection={vi.fn()}
        onAdd={onAdd}
        onCreateObjective={vi.fn()}
        onItemsLoaded={vi.fn()}
        refreshToken={0}
      /></DndContext>;
    }
    render(<ToastProvider><Bank /></ToastProvider>);
    await user.click(await screen.findByText('数组知识点'));
    await user.click(await screen.findByRole('button', { name: '全选筛选结果（3）' }));
    expect(await screen.findByText('已选 2 道')).toBeVisible();
    await waitFor(() => expect(screen.getByText(/跳过 1 道重复题/)).toBeVisible());
    const secondPage = new URL(String(api.getJson.mock.calls[2]![0]), 'http://localhost');
    expect(secondPage.pathname).toBe('/teach-api/bank');
    expect(Object.fromEntries(secondPage.searchParams)).toMatchObject({
      type: 'exam', knowledgeSource: 'public', knowledgeMapId: 'c', knowledgeNodeId: 'arrays', page: '2',
    });
    await user.click(screen.getByText('加入随机池'));
    await user.click(await screen.findByText('数组'));
    expect(onAdd).toHaveBeenCalledWith([expect.objectContaining({ docId: 9 }), expect.objectContaining({ docId: 10 })], 'array');
  });
});
