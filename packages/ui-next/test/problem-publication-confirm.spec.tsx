import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '../src/components/ui/dialog';
import { ProblemEditPage } from '../src/pages/problem-edit';
import { ProblemReviewPage } from '../src/pages/problem-review';
import { ProblemsPage } from '../src/pages/problems';

const problem = {
  docId: 42, pid: 'P42', title: '已保存的标题', structureRevision: 3, hidden: true, authoringMode: 'managed',
  problemKind: 'programming', content: '题面', sourceMeta: { template: 'self' }, knowledgeMapId: 'map-1',
  managedAuthoring: { metadataStatus: 'draft', workingTitle: '工作标题', selectedMindmapNodeIds: [] as string[] },
};
const reviewQueryState = { qs: '', status: 'all' as 'all' | 'draft' | 'confirmed', page: 1, mindmapOptions: [] as Array<{ id: string; mapId: string; mapTitle: string; label: string; tags: string[] }> };
const pending: { uid: number; scope: string }[] = [];
vi.mock('@/lib/bootstrap', () => ({
  useBootstrap: () => ({
    domain: { id: 'class-a' },
    user: { id: 1, signedIn: true, canBrowseProblemBank: true },
    urls: { problems: '/d/class-a/p', problemDetail: '/d/class-a/p/__PID__' },
    page: {
      data: {
        pdocs: [problem], pdoc: problem, problemReviewUrl: '/d/class-a/p/review',
        qs: reviewQueryState.qs, status: reviewQueryState.status, page: reviewQueryState.page, ppcount: 3,
        knowledgeMindmapOptions: reviewQueryState.mindmapOptions,
        problemAuthoringCapabilities: { canEditContent: true, canEditDraftMetadata: true },
        canAssignManagedTraining: true,
        managedSourceTemplates: [{ id: 'self', label: '自命题', fields: [], fixedTags: ['自命题'] }],
        managedTrainingOptions: [{ id: 'training-1', title: '基础训练', templates: ['self'], chapters: [{ id: 7, title: '数组' }] }],
        problemCreationCapabilities: { canCreateAny: false, canImport: false },
        managedReviewableByDocId: { 42: true },
        pendingContributionsByDocId: { 42: pending },
        pendingContributionFingerprintByDocId: { 42: pending.length ? 'snapshot-1' : '' },
        contributionUdict: { 8: { _id: 8, uname: '协作者' } },
      },
    },
  }),
}));

const submissions: Record<string, FormDataEntryValue>[] = [];
function captureSubmission(event: Event) {
  if (event.defaultPrevented || !(event.target instanceof HTMLFormElement)) return;
  event.preventDefault();
  submissions.push(Object.fromEntries(new FormData(event.target)));
}

afterEach(() => {
  document.removeEventListener('submit', captureSubmission);
  problem.managedAuthoring.metadataStatus = 'draft';
  problem.managedAuthoring.selectedMindmapNodeIds = [];
  reviewQueryState.qs = '';
  reviewQueryState.status = 'all';
  reviewQueryState.page = 1;
  reviewQueryState.mindmapOptions = [];
  pending.length = 0;
  submissions.length = 0;
});

it('编辑托管草稿缺章节时不发请求，补选后带原版本和训练一起保存', async () => {
  const user = userEvent.setup();
  const calls: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init: RequestInit) => {
    calls.push(init.body as URLSearchParams);
    return Response.json({
      error: {
        name: 'ProblemStructureConflictError', errorCode: 'ProblemStructureConflictError',
        code: 409, status: 409, message: '题面版本冲突', params: ['P42'],
      },
    }, { status: 409 });
  });
  const failure = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<ProblemEditPage />);
  await user.click(screen.getByLabelText('待挂训练（可选）'));
  await user.click(await screen.findByRole('option', { name: '基础训练' }));
  const save = screen.getAllByRole('button', { name: '保存修改' })[0];
  fireEvent.click(save);
  expect(await screen.findByText(/请选择训练章节/)).toBeVisible();
  expect(calls).toEqual([]);
  await user.click(screen.getByLabelText('现有章节'));
  await user.click(await screen.findByRole('option', { name: '数组' }));
  fireEvent.click(save);
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(Object.fromEntries(calls[0])).toMatchObject({ trainingId: 'training-1', chapterId: '7', expectedStructureRevision: '3' });
  expect(await screen.findByText(/题目已更新或已锁定/)).toBeVisible();
  expect(failure).toHaveBeenCalledTimes(1);
});

describe.each([
  ['题库列表', ProblemsPage],
  ['审核队列', ProblemReviewPage],
] as const)('%s 发布', (_, Page) => {
  function mountForm() {
    document.addEventListener('submit', captureSubmission);
    const { container } = render(<><Page /><DialogHost /></>);
    const input = container.querySelector<HTMLInputElement>('[name="formalTitle"]')!;
    const form = input.form!;
    expect(form.method).toBe('post');
    if (Page === ProblemReviewPage) expect(form.getAttribute('action')).toBe('/d/class-a/p');
    return { input, controls: within(form) };
  }

  it('无待办时一次提交标题、难度和当前版本', () => {
    const { input, controls } = mountForm();
    fireEvent.change(input, { target: { value: '新标题' } });
    fireEvent.click(controls.getByRole('button', { name: '确认并发布' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(submissions).toEqual([{
      operation: 'managedPublish', pid: '42', expectedStructureRevision: '3',
      formalTitle: '新标题', difficulty: '0', pendingContributionsConfirmed: 'false', pendingContributionFingerprint: '',
      ...(Page === ProblemReviewPage ? { returnTo: '/d/class-a/p/review' } : {}),
    }]);
  });

  it('按当前标题和隐藏设置确认待办，取消后可重新选择公开并只提交一次', async () => {
    pending.push({ uid: 8, scope: 'tag' });
    const { input, controls } = mountForm();
    fireEvent.change(input, { target: { value: '修改后的标题' } });
    fireEvent.click(controls.getByRole('switch'));
    fireEvent.click(controls.getByRole('button', { name: '审核并保持隐藏' }));
    const hidden = await screen.findByRole('dialog', { name: '审核「修改后的标题」并保持隐藏？' });
    expect(hidden).toHaveAttribute('aria-modal', 'true');
    expect(hidden).toHaveTextContent('协作者 · 标签贡献');
    fireEvent.click(within(hidden).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(submissions).toEqual([]);
    fireEvent.change(input, { target: { value: '公开标题' } });
    fireEvent.click(controls.getByRole('switch'));
    fireEvent.click(controls.getByRole('button', { name: '确认并发布' }));
    const open = await screen.findByRole('dialog', { name: '确认公开「公开标题」？' });
    fireEvent.click(within(open).getByRole('button', { name: '确认公开' }));
    await waitFor(() => expect(submissions).toEqual([{
      operation: 'managedPublish', pid: '42', expectedStructureRevision: '3',
      formalTitle: '公开标题', difficulty: '0', pendingContributionsConfirmed: 'true', pendingContributionFingerprint: 'snapshot-1',
      ...(Page === ProblemReviewPage ? { returnTo: '/d/class-a/p/review' } : {}),
    }]));
  });

  it('确认后提交保持隐藏的选项及待办快照', async () => {
    pending.push({ uid: 8, scope: 'data' });
    const { controls } = mountForm();
    fireEvent.click(controls.getByRole('switch'));
    fireEvent.click(controls.getByRole('button', { name: '审核并保持隐藏' }));
    const dialog = await screen.findByRole('dialog', { name: '审核「工作标题」并保持隐藏？' });
    expect(dialog).toHaveTextContent('协作者 · 数据贡献');
    fireEvent.click(within(dialog).getByRole('button', { name: '审核并保持隐藏' }));
    await waitFor(() => expect(submissions).toEqual([expect.objectContaining({
      finalHidden: 'true', pendingContributionsConfirmed: 'true', pendingContributionFingerprint: 'snapshot-1',
    })]));
  });

  it('已审核题目重新公开时保留正式标题并移除隐藏开关', () => {
    problem.managedAuthoring.metadataStatus = 'confirmed';
    const { input, controls } = mountForm();
    expect(input.type).toBe('hidden');
    expect(controls.queryByRole('switch')).toBeNull();
    expect(controls.getByText(/重新公开不会改正式标题/)).toBeVisible();
    fireEvent.click(controls.getByRole('button', { name: '重新公开' }));
    expect(submissions).toEqual([expect.objectContaining({ formalTitle: problem.title })]);
  });
});

it('审核队列合为单表单单难度，一次确认并发布同传 knowledgeNodeIds 与 returnTo，保存审核信息与退回也保留筛选页码 (F31.4)', async () => {
  const user = userEvent.setup();
  reviewQueryState.qs = '图论';
  reviewQueryState.status = 'draft';
  reviewQueryState.page = 2;
  reviewQueryState.mindmapOptions = [
    { id: 'node-graph', mapId: 'map-1', mapTitle: '算法导图', label: '图论 / 最短路', tags: ['最短路'] },
    { id: 'node-dp', mapId: 'map-1', mapTitle: '算法导图', label: '动态规划', tags: ['DP'] },
  ];
  problem.managedAuthoring.selectedMindmapNodeIds = ['node-graph'];
  document.addEventListener('submit', captureSubmission);

  const { container } = render(<><ProblemReviewPage /><DialogHost /></>);
  const article = container.querySelector('article')!;
  // Only one visible difficulty select per problem card (no duplicate review/publish forms)
  expect(article.querySelectorAll('[name="difficulty"]')).toHaveLength(2); // 1 visible select + 1 hidden review-save mirror
  expect(within(article).getAllByLabelText('难度')).toHaveLength(1);

  const titleInput = within(article).getByLabelText('正式标题');
  fireEvent.change(titleInput, { target: { value: '单表正式标题' } });
  await user.click(within(article).getByLabelText('难度'));
  await user.click(await screen.findByRole('option', { name: '5' }));

  const mindmapInput = within(article)
    .getAllByRole('textbox')
    .find((el) => el !== titleInput)!;
  fireEvent.focus(mindmapInput);
  fireEvent.click(await screen.findByRole('button', { name: /动态规划/ }));

  const expectedReturnTo = '/d/class-a/p/review?q=%E5%9B%BE%E8%AE%BA&status=draft&page=2';

  fireEvent.click(within(article).getByRole('button', { name: '确认并发布' }));
  expect(submissions).toHaveLength(1);
  expect(submissions[0]).toEqual({
    operation: 'managedPublish',
    pid: '42',
    expectedStructureRevision: '3',
    formalTitle: '单表正式标题',
    difficulty: '5',
    knowledgeNodeIds: 'node-graph,node-dp',
    returnTo: expectedReturnTo,
    pendingContributionsConfirmed: 'false',
    pendingContributionFingerprint: '',
  });

  // Saving review draft without publishing also preserves current returnTo and synced fields
  fireEvent.click(within(article).getByRole('button', { name: '保存审核信息' }));
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toEqual({
    operation: 'managedReview',
    pid: '42',
    expectedStructureRevision: '3',
    workingTitle: '单表正式标题',
    difficulty: '5',
    knowledgeNodeIds: 'node-graph,node-dp',
    returnTo: expectedReturnTo,
  });

  // Returning with note also carries returnTo
  fireEvent.click(within(article).getByRole('button', { name: '退回修改' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('退回说明'), { target: { value: '请补充样例说明' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认退回' }));
  expect(submissions).toHaveLength(3);
  expect(submissions[2]).toMatchObject({
    operation: 'managedReview',
    returnNote: '请补充样例说明',
    returnTo: expectedReturnTo,
  });
});
