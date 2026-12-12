import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VigilOfflineError } from '@/lib/vigil-api';
import { AdminVigilExamDetailPage, AdminVigilOverviewPage } from '@/pages/vigil';

const api = vi.hoisted(() => ({
  fetchApprovals: vi.fn(),
  fetchEvents: vi.fn(),
  fetchExamSessions: vi.fn(),
  listContestRecordings: vi.fn(),
  listContestStudents: vi.fn(),
}));
vi.mock('@/lib/vigil-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/vigil-api')>(),
  ...api,
}));
vi.mock('@/lib/bootstrap', () => ({
  useBootstrap: () => ({ page: { data: { examId: 'current' } }, user: { id: 2 } }),
}));
vi.mock('@/components/admin/admin-page', () => ({ AdminPage: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/hooks/use-vigil-socket', () => ({ useVigilSocket: () => ({ subscribeContest: vi.fn() }) }));
vi.mock('@/pages/vigil/media-node-badge', () => ({ MediaNodeBadge: () => null }));

async function openDetail() {
  const user = userEvent.setup();
  render(<AdminVigilExamDetailPage />);
  await screen.findByText('此比赛暂无学生客户端会话接入。');
  return async (name: string) => {
    await user.click(screen.getByLabelText('更多视图'));
    await user.click(await screen.findByRole('option', { name }));
  };
}

describe('contest views in Vigil', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/admin/vigil/exams/current');
    api.listContestStudents.mockResolvedValue({ total: 0, items: [], counters: {} });
    api.fetchApprovals.mockResolvedValue([]);
    api.fetchEvents.mockResolvedValue([]);
    api.fetchExamSessions.mockResolvedValue([]);
    api.listContestRecordings.mockResolvedValue([]);
  });

  it('requests only the visible lists while keeping the approval counter live', async () => {
    const show = await openDetail();
    expect(api.fetchApprovals).toHaveBeenCalledTimes(1);
    expect(api.fetchExamSessions).not.toHaveBeenCalled();
    expect(api.fetchEvents).not.toHaveBeenCalled();
    expect(api.listContestRecordings).not.toHaveBeenCalled();
    await show('会话表');
    await screen.findByText('此考试暂无会话。');
    expect(api.fetchExamSessions).toHaveBeenCalledTimes(1);
    await show('录像');
    await screen.findByText('此比赛暂无录像。');
    expect(api.listContestRecordings).toHaveBeenCalledExactlyOnceWith('current');
    expect(api.fetchExamSessions).toHaveBeenCalledTimes(1);
    expect(api.fetchApprovals).toHaveBeenCalledTimes(1);
    expect(api.fetchEvents).not.toHaveBeenCalled();
    await show('审批表');
    await screen.findByText('此考试暂无审批请求。');
    expect(api.fetchApprovals).toHaveBeenCalledTimes(2);
    expect(api.fetchExamSessions).toHaveBeenCalledTimes(1);
    expect(api.listContestRecordings).toHaveBeenCalledTimes(1);
  });

  it('reports session failures in the event view and retries both inputs for this contest', async () => {
    const event = { last_seen_at: '2026-01-01T00:00:00Z', severity: 'warning', category: 'focus', client_id: 'm' };
    api.fetchExamSessions.mockRejectedValueOnce(new Error('会话查询失败')).mockResolvedValue([
      { id: 's1', oj_contest_id: 'current' },
      { id: 's2', oj_contest_id: 'other' },
    ]);
    api.fetchEvents.mockResolvedValue([
      { ...event, event_id: 'e1', exam_session_id: 's1', message: '本场事件' },
      { ...event, event_id: 'e2', exam_session_id: 's2', message: '其他场次事件' },
    ]);
    const show = await openDetail();
    await show('事件表');
    await screen.findByText('事件加载失败：会话查询失败');
    expect(screen.queryByText('此考试暂无风险事件。')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('本场事件');
    expect(screen.queryByText('其他场次事件')).toBeNull();
    expect(api.fetchExamSessions).toHaveBeenCalledTimes(2);
    expect(api.fetchEvents).toHaveBeenCalledTimes(2);
  });

  it('opens recordings without student cards and clears stale errors on retry', async () => {
    api.listContestRecordings
      .mockRejectedValueOnce(new VigilOfflineError('network'))
      .mockRejectedValueOnce(new Error('列表读取失败'))
      .mockResolvedValueOnce([{
        recordingId: 'r', streamType: 'screen', machineId: 'pc', size: 42,
        url: 'https://media.example/recording.mp4', filename: 'recording.mp4',
      }]);
    const show = await openDetail();
    await show('录像');
    await screen.findByText('反作弊服务暂不可用');
    expect(screen.queryByText('此比赛暂无录像。')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('录像加载失败：列表读取失败');
    expect(screen.queryByText('反作弊服务暂不可用')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('link', { name: '播放' })).toHaveAttribute('href', 'https://media.example/recording.mp4');
    expect(screen.queryByText('录像加载失败：列表读取失败')).toBeNull();
  });

  it('opens a searchable page of contests from the current URL', async () => {
    window.history.replaceState(null, '', '/admin/vigil?view=all&page=2&q=校赛');
    const item = { examId: 'c1', title: '校赛决赛', beginAt: '2026-10-01T12:00Z', endAt: '2026-10-01T13:00Z' };
    const request = vi.fn().mockResolvedValue(Response.json({ items: [item], total: 42, page: 2, pageSize: 30 }));
    vi.stubGlobal('fetch', request);
    render(<AdminVigilOverviewPage />);
    expect(await screen.findByRole('link', { name: /校赛决赛/ })).toHaveAttribute('tabindex', '0');
    expect(screen.getByPlaceholderText('搜索比赛标题')).toHaveValue('校赛');
    expect(screen.getByText('第 2 / 2 页')).toBeInTheDocument();
    const [url, init] = request.mock.calls[0];
    expect(decodeURIComponent(String(url))).toContain('/api/admin/vigil/contests?page=2&q=校赛');
    expect(new Headers(init.headers).get('Accept')).toBe('application/json');
  });

  it('shows the contest list error instead of an empty result', async () => {
    window.history.replaceState(null, '', '/admin/vigil?view=all');
    const error = { name: 'VigilRequestError', errorCode: 'VigilRequestError', code: 503, status: 503, params: [], message: '赛事服务离线' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error }, { status: 503 })));
    render(<AdminVigilOverviewPage />);
    await screen.findByText('比赛列表加载失败：赛事服务离线');
    expect(screen.queryByText('暂无比赛。')).toBeNull();
  });
});
