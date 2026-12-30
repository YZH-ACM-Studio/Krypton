import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useVigilPage, visibleTarget } from '../../src/lib/vigil-page';
import { EntryForm, VigilEntryPage } from '../../src/pages/exam-mode/entry';

const nonce = 'b'.repeat(32);
const pageData = vi.hoisted(() => ({ nonce: '' }));
vi.mock('@/lib/bootstrap', async (original) => ({
  ...await original<typeof import('@/lib/bootstrap')>(), useBootstrap: () => ({ page: { data: pageData } }),
}));
const login = () => {
  fireEvent.change(screen.getByLabelText('学号'), { target: { value: '2026' } });
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '学生甲' } });
  fireEvent.click(screen.getByRole('button', { name: '登录考试' }));
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('dedicated exam login', () => {
  it('announces only the authenticated bootstrap to the native entry surface', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ status: 'ready' })));
    const page = render(<VigilEntryPage />);
    expect(document.querySelector('[data-vigil-entry-ready=true]')).toBeNull();
    pageData.nonce = nonce;
    page.rerender(<VigilEntryPage />);
    await screen.findByLabelText('学号');
    expect(document.querySelector('[data-vigil-entry-ready=true]')).toBeTruthy();
    pageData.nonce = '';
  });
  it('restores approval on a fresh view without sending identity twice and aborts on unmount', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ status: 'pending_approval' }));
    vi.stubGlobal('fetch', fetcher);
    const page = render(<EntryForm nonce={nonce} />);
    await screen.findByText('正在等待监考教师审批');
    expect(screen.queryByLabelText('姓名')).toBeNull();
    const [, options] = fetcher.mock.calls[0];
    expect(JSON.parse(options.body)).toEqual({ nonce, action: 'status' });
    page.unmount();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('requires an explicit takeover decision and never submits an arbitrary target', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ status: 'ready' }))
      .mockResolvedValueOnce(Response.json({ status: 'takeover_required' }))
      .mockResolvedValueOnce(Response.json({ status: 'opening' }));
    vi.stubGlobal('fetch', fetcher);
    render(<EntryForm nonce={nonce} />);
    await screen.findByLabelText('学号');
    login();
    await screen.findByText('确认换机');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ action: 'login', studentIdInput: '2026', realNameInput: '学生甲', nonce });
    fireEvent.click(screen.getByRole('button', { name: '确认换机' }));
    await screen.findByText('正在进入考试');
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ nonce, action: 'confirm' });
  });

  it('rechecks status after a lost reply and refuses an expired grant', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ status: 'ready' }))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ status: 'error', reason: 'entry_expired' }, { status: 403 }));
    vi.stubGlobal('fetch', fetcher);
    render(<EntryForm nonce={nonce} />);
    await screen.findByLabelText('学号');
    login();
    fireEvent.click(await screen.findByRole('button', { name: '重新查询' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('重新连接'));
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ nonce, action: 'status' });
    expect(screen.queryByLabelText('学号')).toBeNull();
  });
});

const target = {
  domainId: 'lab', tid: 'a'.repeat(24), sessionTag: 'b'.repeat(64), trace: '8'.repeat(16),
  page: Date.now(), bindingEpoch: 1, uid: 42, stage: 'waitingVisible',
};
function Marker({ page = target, tid = target.tid }) {
  useVigilPage({ vigilPage: page }, 'lab', 42, tid);
  return <main>开始考试</main>;
}
it('requires the matching document after paint and an acknowledged OJ response', async () => {
  const path = `/d/lab/paper/${target.tid}`;
  window.history.pushState({}, '', path);
  const steps: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => steps.push(callback));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ confirmed: true, page: target.page, trace: target.trace }));
  vi.stubGlobal('fetch', fetcher);
  for (const changed of [{ domainId: 'other' }, { uid: 7 }, { stage: 'selectorVisible' }, { tid: 'b'.repeat(24) }]) {
    render(<Marker page={{ ...target, ...changed }} />).unmount();
  }
  expect(steps).toHaveLength(0);
  const page = render(<Marker />);
  steps.shift()?.(1);
  expect(fetcher).not.toHaveBeenCalled();
  steps.shift()?.(2);
  await waitFor(() => expect(document.documentElement.dataset.vigilVisible).toEqual(JSON.stringify(target)));
  expect(fetcher.mock.calls[0][0]).toBe('/d/lab/api/exam-mode/visible');
  page.unmount();
  expect(document.documentElement.dataset.vigilVisible).toBeUndefined();
  window.history.replaceState({}, '', '/');
});

it('shows every upcoming exam with its entry time when no room is open yet', async () => {
  const waitUntil = '2026-12-30T05:00:00Z';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ status: 'ready' }))
    .mockResolvedValueOnce(Response.json({ status: 'too_early', waitUntil, upcoming: [
      { title: '模拟考', waitUntil }, { title: '程序设计', waitUntil },
    ] })));
  render(<EntryForm nonce={nonce} />);
  await screen.findByLabelText('学号');
  login();
  await screen.findByText('模拟考');
  expect(screen.getByText('程序设计')).toBeDefined();
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
});

it('keeps content and finish markers scoped to the bound exam across section navigation', () => {
  const base = `/d/lab/exam-mode/${target.tid}`;
  for (const path of ['discussion', 'discussion/create', 'print', 'problem/324', 'record/ab7', 'ranking/live']) {
    expect(visibleTarget(target, 'lab', 42, target.tid, `${base}/${path}`)).toBe(true);
  }
  for (const path of [`${base}/../admin`, `${base}//print`, `${base}/%2fprint`, `${base}a/print`,
    `/d/other/exam-mode/${target.tid}/print`, `/paper/${target.tid}/draft`, '/record/xyz']) {
    expect(visibleTarget(target, 'lab', 42, target.tid, path)).toBe(false);
  }
});
