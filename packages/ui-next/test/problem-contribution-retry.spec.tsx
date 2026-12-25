import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemEditPage } from '../src/pages/problem-edit';
import { ProblemsPage } from '../src/pages/problems';

const problems = [42, 43, 44].map((docId) => ({
  docId, pid: `P${docId}`, title: `P${docId}`, structureRevision: docId - 40, content: '题面',
}));

vi.mock('@/lib/bootstrap', () => ({
  useBootstrap: () => ({
    domain: { id: 'class-a' },
    user: { id: 1, signedIn: true, canBrowseProblemBank: true },
    urls: { problems: '/d/class-a/p', problemDetail: '/d/class-a/p/__PID__' },
    page: {
      data: {
        pdocs: problems, pdoc: problems[0],
        problemCreationCapabilities: { canCreateAny: false, canImport: false },
        canManageContributionsByDocId: { 42: true, 43: true, 44: true },
        problemAuthoringCapabilities: { canManageContributions: true },
      },
    },
  }),
}));
vi.mock('@/components/ui/multi-select', () => ({
  MultiSelect: ({ onChange, disabled }: { onChange: (users: { _id: number }[]) => void; disabled: boolean }) => (
    <button type="button" disabled={disabled} onClick={() => onChange([{ _id: 8 }])}>选择用户</button>
  ),
}));

function partial(requestId: string, succeededPids: number[], failed: unknown[]) {
  return Response.json({
    success: false, requestId, succeededPids, failed,
    error: {
      name: 'ProblemContributionBatchError', errorCode: 'ProblemContributionBatchError',
      code: 500, status: 500, message: '部分分配失败', params: [requestId],
    },
  }, { status: 500 });
}

function stubBatch(...responses: Array<(id: string) => Response>) {
  const calls: Record<string, FormDataEntryValue>[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/d/class-a/p/42/collaborators') {
      return Response.json({
        collaborators: [],
        udict: {},
        grantablePresets: [],
        canManageCollaborators: false,
        canManageContributions: true,
        canManageMaintainers: false,
        managed: false,
        hasActiveAuthor: false,
      });
    }
    if (url === '/d/class-a/p/42/contributions') return Response.json({ contributions: [] });
    expect(url).toBe('/d/class-a/problem-contributions/bulk');
    const fields = Object.fromEntries((init.body as FormData).entries());
    calls.push(fields);
    const requestId = String(fields.requestId);
    const next = responses.shift();
    if (next) return next(requestId);
    return Response.json({ success: true, requestId, succeededPids: String(fields.pids).split(',').map(Number), failed: [] });
  });
  return calls;
}

async function submitDialog() {
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.click(dialog.getByText('选择用户'));
  fireEvent.click(dialog.getByLabelText('标签贡献者'));
  fireEvent.change(dialog.getByPlaceholderText(/进入任务箱|补齐边界/), { target: { value: 'check' } });
  fireEvent.click(dialog.getByRole('button', { name: '确认分配' }));
  return dialog;
}

function renderBatch() {
  history.replaceState({}, '', '/d/class-a/p');
  render(<ProblemsPage />);
  for (const problem of problems) {
    fireEvent.click(screen.getAllByLabelText(`选择 ${problem.title} 进行协作分配`)[0]);
  }
  fireEvent.click(screen.getByRole('button', { name: /批量分配协作/ }));
}

afterEach(() => history.replaceState({}, '', '/'));

describe('contribution assignment retries', () => {
  it('keeps only failed and unattempted scopes across a mixed batch', async () => {
    const calls = stubBatch(
      (id) => partial(id, [42], [
        { pid: 43, publicPid: 'P43', completedScopes: ['data'], scope: 'tag' },
        { pid: 44, publicPid: 'P44', completedScopes: [], scope: 'data' },
      ]),
      (id) => partial(id, [43], [{ pid: 44, publicPid: 'P44', completedScopes: ['data'], scope: 'tag' }]),
    );
    renderBatch();
    const dialog = await submitDialog();
    expect(await dialog.findByRole('alert')).toHaveTextContent('P43（标签）、P44（数据、标签）');
    expect(dialog.getByText('选择用户')).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: '重试失败项' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('P44（标签）');
    fireEvent.click(dialog.getByRole('button', { name: '重试失败项' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toEqual([
      { uid: '8', note: 'check', pids: '42,43,44', scopes: 'data,tag', expectedRevisions: '{"42":2,"43":3,"44":4}', requestId: expect.any(String) },
      { uid: '8', note: 'check', pids: '43,44', scopesByPid: '{"43":"tag","44":"data,tag"}', expectedRevisions: '{"43":3,"44":4}', requestId: calls[0].requestId },
      { uid: '8', note: 'check', pids: '44', scopes: 'tag', expectedRevisions: '{"44":4}', requestId: calls[0].requestId },
    ]);
  });

  it('allows a fresh assignment after the initial preflight rejects the selection', async () => {
    const calls = stubBatch(() => Response.json({
      error: { name: 'ValidationError', errorCode: 'ValidationError', code: 400, status: 400, message: '目标用户不存在', params: [] },
    }, { status: 400 }));
    renderBatch();
    const dialog = await submitDialog();
    expect(await dialog.findByRole('alert')).toHaveTextContent('目标用户不存在');
    expect(dialog.getByText('选择用户')).toBeEnabled();
    fireEvent.click(dialog.getByLabelText('标签贡献者'));
    fireEvent.click(dialog.getByRole('button', { name: '确认分配' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls[1].requestId).not.toBe(calls[0].requestId);
    expect(calls[1].scopes).toBe('data');
  });

  it('the editor retries just the outstanding tag and retains the original request id', async () => {
    const calls = stubBatch((id) => partial(id, [], [{ pid: 42, publicPid: 'P42', completedScopes: ['data'], scope: 'tag' }]));
    history.replaceState({}, '', '/d/class-a/p/P42/edit?section=collaboration');
    render(<ProblemEditPage />);
    const open = screen.getByRole('button', { name: '分配贡献任务' });
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    const dialog = await submitDialog();
    const retry = await dialog.findByRole('button', { name: '重试失败项' });
    expect(dialog.getByLabelText('数据贡献者')).not.toBeChecked();
    expect(dialog.getByLabelText('标签贡献者')).toBeChecked();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls[0]).toMatchObject({ scopes: 'data,tag', pids: '42', expectedRevisions: '{"42":2}' });
    expect(calls[1]).toEqual({ ...calls[0], scopes: 'tag' });
  });

  it.each([
    ['lost response', () => { throw new TypeError('interrupted'); }],
    ['invalid JSON', () => new Response('upstream html')],
    ['stale id', () => partial('wrong', [42, 43], [{ pid: 44, publicPid: 'P44', completedScopes: [], scope: 'data' }])],
    ['missing result', (id: string) => partial(id, [42], [{ pid: 44, publicPid: 'P44', completedScopes: [], scope: 'data' }])],
    ['wrong scope order', (id: string) => partial(id, [42, 43], [{ pid: 44, publicPid: 'P44', completedScopes: ['tag'], scope: 'data' }])],
  ] as const)('replays the same request after %s', async (_name, first) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = stubBatch(first);
    renderBatch();
    const dialog = await submitDialog();
    expect(await dialog.findByRole('alert')).not.toHaveTextContent('upstream html');
    fireEvent.click(dialog.getByRole('button', { name: '重试失败项' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });
});
