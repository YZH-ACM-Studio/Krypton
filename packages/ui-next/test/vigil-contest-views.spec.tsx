import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VigilHttpError, VigilOfflineError } from '@/lib/vigil-api';
import { AdminVigilExamDetailPage, AdminVigilOverviewPage } from '@/pages/vigil';
import type { VigilEventMessage } from '@/hooks/use-vigil-socket';

const api = vi.hoisted(() => ({
  approveRequest: vi.fn(),
  fetchApprovals: vi.fn(),
  fetchEvents: vi.fn(),
  fetchExamSessions: vi.fn(),
  invalidateExamSession: vi.fn(),
  listContestEvents: vi.fn(),
  listContestRecordings: vi.fn(),
  listContestStudents: vi.fn(),
  listStudentEvents: vi.fn(),
  sendProctorCommandV2: vi.fn(),
}));
vi.mock('@/lib/vigil-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/vigil-api')>(),
  ...api,
}));
vi.mock('@/lib/bootstrap', () => ({
  useBootstrap: () => ({ page: { data: { examId: 'current' } }, user: { id: 2 } }),
}));
vi.mock('@/components/admin/admin-page', () => ({ AdminPage: ({ children }: { children: ReactNode }) => children }));
const socket = vi.hoisted(() => ({ subscribeContest: vi.fn(), emit: (_msg: VigilEventMessage) => {}, reconnect: () => {} }));
vi.mock('@/hooks/use-vigil-socket', () => ({
  useVigilSocket: ({ onMessage, onReconnect }: { onMessage: (msg: VigilEventMessage) => void; onReconnect: () => void }) => {
    socket.emit = onMessage;
    socket.reconnect = onReconnect;
    return socket;
  },
}));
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
    api.listContestStudents.mockReset().mockResolvedValue({
      page: 1, total: 0, items: [], counters: {}, audienceCounts: { all: 0, online: 0, anomaly: 0 },
    });
    api.fetchApprovals.mockResolvedValue([]);
    api.fetchEvents.mockResolvedValue([]);
    api.fetchExamSessions.mockResolvedValue([]);
    api.listContestEvents.mockResolvedValue({ items: [] });
    api.listContestRecordings.mockResolvedValue([]);
    api.listStudentEvents.mockResolvedValue([]);
    api.sendProctorCommandV2.mockResolvedValue({ command_ids: ['cmd1'], targets: ['m1'], pushed: [], offline: ['m1'], failed: [], unknown: [], skipped: 0 });
  });

  it('shows whole-exam recipients when the filtered page has no cards', async () => {
    window.history.replaceState(null, '', '/admin/vigil/exams/current?q=missing');
    api.listContestStudents.mockResolvedValue({
      page: 1, items: [], total: 0, counters: { total: 0, online: 0, anomaly: 0 },
      audienceCounts: { all: 42, online: 39, anomaly: 7 },
    });
    render(<AdminVigilExamDetailPage />);
    await screen.findByText('没有匹配当前筛选条件的学生。');
    expect(socket.subscribeContest).toHaveBeenLastCalledWith({
      contestId: 'current', page: 1, pageSize: 30, machineIds: [],
    });
    await userEvent.click(screen.getByRole('button', { name: '全员消息' }));
    await screen.findByText(/本场未结束的学生/);
    expect(screen.getByRole('radio', { name: '全员 42 人' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '仅在线 39 人' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '仅异常 7 人' })).toBeInTheDocument();
  });

  it('preserves anomaly counts during status changes until the server sends an explicit count', async () => {
    const card = { machineId: 'm1', examSessionId: 's1', name: '测试同学', status: 'online', eventCount: 5 };
    api.listContestStudents.mockResolvedValue({
      page: 1, items: [card], total: 1,
      counters: { total: 1, online: 1, anomaly: 1, offline: 0, locked: 0, disconnected: 0, ended: 0 },
      audienceCounts: { all: 1, online: 1, anomaly: 1 },
    });
    render(<AdminVigilExamDetailPage />);
    await screen.findByText('5 异常');
    const msg = { type: 'student_status_update', contestId: 'current', machineId: 'm1', examSessionId: 's1' } as const;
    act(() => socket.emit({ ...msg, status: 'online', contestId: 'other', eventCount: 0 }));
    act(() => socket.emit({ ...msg, status: 'offline', examSessionId: 'previous', eventCount: 0 }));
    expect(screen.getByText('5 异常')).toBeInTheDocument();
    for (const status of ['locked', 'online', 'offline', 'online'] as const) {
      act(() => socket.emit({ ...msg, status }));
      expect(screen.getByText('5 异常')).toBeInTheDocument();
    }
    act(() => socket.emit({ ...msg, status: 'online', eventCount: 0 }));
    expect(screen.queryByText('5 异常')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '全员消息' }));
    expect(await screen.findByRole('radio', { name: '仅异常 0 人' })).toBeInTheDocument();
  });

  it('subscribes to the machine IDs belonging to the page actually displayed', async () => {
    api.listContestStudents.mockImplementation(async (_cid, { page }) => ({
      page, total: 45, counters: { total: 45 }, audienceCounts: { all: 45, online: 45, anomaly: 0 },
      items: [{ machineId: `m${page}`, examSessionId: `s${page}`, name: `学生${page}`, status: 'online', eventCount: 0 }],
    }));
    render(<AdminVigilExamDetailPage />);
    await screen.findByText('学生1');
    expect(socket.subscribeContest).toHaveBeenLastCalledWith({
      contestId: 'current', page: 1, pageSize: 30, machineIds: ['m1'],
    });
    await userEvent.click(screen.getByRole('button', { name: '下一页' }));
    await screen.findByText('学生2');
    expect(socket.subscribeContest).not.toHaveBeenCalledWith(expect.objectContaining({ page: 2, machineIds: ['m1'] }));
    expect(socket.subscribeContest).toHaveBeenLastCalledWith({
      contestId: 'current', page: 2, pageSize: 30, machineIds: ['m2'],
    });
  });

  it('keeps the open student sheet in sync without reloading events on every lock update', async () => {
    api.listContestStudents.mockResolvedValue({
      page: 1, total: 1,
      items: [{ machineId: 'm1', examSessionId: 's1', name: '张三', status: 'online', eventCount: 0 }],
      counters: { total: 1, online: 1, anomaly: 0, locked: 0 },
      audienceCounts: { all: 1, online: 1, anomaly: 0 },
    });
    render(<AdminVigilExamDetailPage />);
    await userEvent.click(await screen.findByText('张三'));
    await screen.findByRole('button', { name: '锁屏' });
    const msg = { type: 'student_status_update', contestId: 'current', machineId: 'm1', examSessionId: 's1' } as const;
    act(() => socket.emit({ ...msg, status: 'locked', examSessionId: 'previous' }));
    expect(screen.getByRole('button', { name: '锁屏' })).toBeInTheDocument();
    act(() => socket.emit({ ...msg, status: 'locked' }));
    await userEvent.click(screen.getByRole('button', { name: '解锁屏幕' }));
    expect(api.sendProctorCommandV2).toHaveBeenCalledWith({
      contestId: 'current', targetMachineId: 'm1', expectedSessionId: 's1', command: 'unlock_screen',
    });
    act(() => socket.emit({ ...msg, status: 'online' }));
    expect(screen.getByRole('button', { name: '锁屏' })).toBeInTheDocument();
    expect(api.listStudentEvents).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: '实时截屏' }));
    expect(api.sendProctorCommandV2).toHaveBeenCalledWith(expect.objectContaining({
      contestId: 'current', targetMachineId: 'm1', expectedSessionId: 's1', command: 'capture_screenshot',
    }));
  });

  it('drops the old selection and its draft when the same machine changes sessions', async () => {
    const card = { machineId: 'm1', status: 'online', eventCount: 0 };
    const page = {
      page: 1, total: 1, counters: { total: 1, online: 1, anomaly: 0 },
      audienceCounts: { all: 1, online: 1, anomaly: 0 },
    };
    api.listContestStudents
      .mockResolvedValueOnce({ ...page, items: [{ ...card, examSessionId: 's1', name: '学生甲' }] })
      .mockResolvedValue({ ...page, items: [{ ...card, examSessionId: 's2', name: '学生乙' }] });
    render(<AdminVigilExamDetailPage />);
    await userEvent.click(await screen.findByText('学生甲'));
    await userEvent.click(await screen.findByRole('button', { name: '发消息' }));
    await userEvent.type(await screen.findByPlaceholderText('发送给学生的消息内容…'), '只发给甲');
    act(() => socket.emit({ type: 'session_opened', sessionId: 's2', payload: { oj_contest_id: 'current' } }));
    await screen.findByText('学生乙');
    expect(screen.queryByText('学生甲')).toBeNull();
    expect(screen.queryByText('向 学生甲 发送消息')).toBeNull();
    expect(screen.queryByRole('button', { name: '发消息' })).toBeNull();
    await userEvent.click(screen.getByText('学生乙'));
    await userEvent.click(await screen.findByRole('button', { name: '发消息' }));
    const box = await screen.findByPlaceholderText('发送给学生的消息内容…');
    expect(box).toHaveValue('');
    await userEvent.type(box, '只发给乙');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(api.sendProctorCommandV2).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetMachineId: 'm1', expectedSessionId: 's2', payload: expect.objectContaining({ body: '只发给乙' }),
    }));
  });

  it('disables commands for an ended session but keeps access to its evidence', async () => {
    api.listContestStudents.mockResolvedValue({
      page: 1, total: 1, counters: { total: 1, ended: 1 }, audienceCounts: { all: 0, online: 0, anomaly: 0 },
      items: [{ machineId: 'm1', examSessionId: 's1', name: '曾同学', status: 'ended', eventCount: 0 }],
    });
    render(<AdminVigilExamDetailPage />);
    await userEvent.click(await screen.findByText('曾同学'));
    act(() => socket.emit({
      type: 'student_status_update', contestId: 'current', machineId: 'm1', examSessionId: 's1', status: 'online',
    }));
    for (const name of ['锁屏', '发消息', '导出日志', '实时截屏', '查看实时画面']) {
      expect(await screen.findByRole('button', { name })).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: '录屏回放' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '打包下载录像' })).toBeEnabled();
  });

  it('reloads authoritative anomaly counts once per burst including the trailing event', async () => {
    const page = (count: number) => ({
      page: 1, total: 1, counters: { total: 1, online: 1, anomaly: 1 },
      items: [{ machineId: 'm1', examSessionId: 's1', name: '张三', status: 'online', eventCount: count }],
      audienceCounts: { all: 1, online: 1, anomaly: 1 },
    });
    api.listContestStudents.mockResolvedValueOnce(page(4)).mockResolvedValueOnce(page(4)).mockResolvedValue(page(5));
    render(<AdminVigilExamDetailPage />);
    await screen.findByText('4 异常');
    const msg = {
      type: 'event_added', contestId: 'current', machineId: 'm1', eventId: 'e1',
      severity: 'warning', eventType: 'focus', summary: '异常', ts: '2026-10-01T11:00Z',
    } as const;
    vi.useFakeTimers();
    try {
      await act(async () => {
        socket.emit(msg);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText('4 异常')).toBeInTheDocument();
      await act(async () => {
        socket.emit(msg);
        socket.emit({ ...msg, eventId: 'e2' });
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(api.listContestStudents).toHaveBeenCalledTimes(3);
      expect(screen.getByText('5 异常')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates the pending approvals from the card wall socket, ignores other contests, and coalesces bursts', async () => {
    await openDetail();
    expect(api.fetchApprovals).toHaveBeenCalledExactlyOnceWith('current', false, { signal: expect.any(AbortSignal) });

    vi.useFakeTimers();
    try {
      // Messages explicitly belonging to another contest must be ignored.
      await act(async () => {
        socket.emit({ type: 'approval_request', approval: { oj_contest_id: 'other' } });
        socket.emit({ type: 'approval_resolved', approvalId: 'req-other', status: 'approved', sessionId: 's-other', oj_contest_id: 'other' });
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(api.fetchApprovals).toHaveBeenCalledTimes(1);

      // Leading event refreshes immediately; burst events within 1500ms coalesce into one trailing refresh.
      await act(async () => {
        socket.emit({ type: 'approval_request', approval: { oj_contest_id: 'current' } });
      });
      expect(api.fetchApprovals).toHaveBeenCalledTimes(2);

      await act(async () => {
        socket.emit({ type: 'approval_request', approval: { oj_contest_id: 'current' } });
        socket.emit({ type: 'approval_resolved', approvalId: 'req1', status: 'approved', sessionId: 's1' });
        socket.emit({ type: 'approval_request', approval: { oj_contest_id: 'current' } });
      });
      expect(api.fetchApprovals).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(api.fetchApprovals).toHaveBeenCalledTimes(3);
      expect(api.fetchApprovals).toHaveBeenLastCalledWith('current', false, { signal: expect.any(AbortSignal) });
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts prior in-flight useVigilData requests on retry and unmount', async () => {
    const signals: AbortSignal[] = [];
    api.fetchApprovals.mockImplementation((_cid: string, _inc: boolean, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      return new Promise(() => {});
    });

    const view = render(<AdminVigilExamDetailPage />);
    await screen.findByText('此比赛暂无学生客户端会话接入。');
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    // Reconnect triggers approvalsQ.retry(), aborting the first in-flight request.
    await act(async () => socket.reconnect());
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    // Unmount aborts the second in-flight request.
    view.unmount();
    expect(signals[1].aborted).toBe(true);
  });

  it('refreshes this contest’s open approvals table after reconnecting', async () => {
    const show = await openDetail();
    await show('审批表');
    await screen.findByText('此考试暂无审批请求。');
    api.fetchApprovals.mockResolvedValueOnce([{
      id: 'req', oj_contest_id: 'current', machine_id: 'machine', status: 'pending',
      real_name_input: '重连后可见', student_id_input: '001', created_at: '2026-05-01T00:00:00Z',
      is_unknown: false, matched_oj_user_id: 17,
    }]);
    await act(async () => socket.reconnect());
    expect(api.fetchApprovals).toHaveBeenLastCalledWith('current', true, { signal: expect.any(AbortSignal) });
    expect(await screen.findByText('重连后可见')).toBeInTheDocument();
  });

  it.each([true, false])('approves a student through the matching account path (unknown = %s)', async (unknown) => {
    api.fetchApprovals.mockResolvedValue([{
      id: 'req', oj_contest_id: 'current', machine_id: 'machine', status: 'pending',
      real_name_input: '学生', student_id_input: '001', created_at: '2026-05-01T00:00:00Z',
      is_unknown: unknown, matched_oj_user_id: unknown ? null : 17,
    }]);
    const show = await openDetail();
    await show('审批表');
    expect(api.fetchApprovals).toHaveBeenLastCalledWith('current', true, { signal: expect.any(AbortSignal) });
    await userEvent.click(await screen.findByRole('button', { name: '批准' }));
    if (unknown) {
      await screen.findByText('未知考生审批');
      expect(screen.queryByRole('button', { name: '直接批准' })).toBeNull();
      expect(api.approveRequest).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: '创建临时账号并批准' }));
    }
    expect(api.approveRequest).toHaveBeenCalledExactlyOnceWith('req', unknown, 2);
  });

  it('requests only the visible lists while keeping the approval counter live', async () => {
    const show = await openDetail();
    expect(api.fetchApprovals).toHaveBeenCalledTimes(1);
    expect(api.fetchExamSessions).not.toHaveBeenCalled();
    expect(api.fetchEvents).not.toHaveBeenCalled();
    expect(api.listContestRecordings).not.toHaveBeenCalled();
    await show('会话表');
    await screen.findByText('此考试暂无会话。');
    expect(api.fetchExamSessions).toHaveBeenCalledExactlyOnceWith('current', { signal: expect.any(AbortSignal) });
    expect(api.listContestEvents).not.toHaveBeenCalled();
    await show('录像');
    await screen.findByText('此比赛暂无录像。');
    expect(api.listContestRecordings).toHaveBeenCalledExactlyOnceWith('current', { signal: expect.any(AbortSignal) });
    expect(api.fetchExamSessions).toHaveBeenCalledTimes(1);
    expect(api.fetchApprovals).toHaveBeenCalledTimes(1);
    expect(api.fetchEvents).not.toHaveBeenCalled();
    await show('审批表');
    await screen.findByText('此考试暂无审批请求。');
    expect(api.fetchApprovals).toHaveBeenCalledTimes(2);
    expect(api.fetchExamSessions).toHaveBeenCalledTimes(1);
    expect(api.listContestRecordings).toHaveBeenCalledTimes(1);
  });

  it('shows pre-login events and pages through the contest without fetching the global lists', async () => {
    const event = {
      event_id: 'e1', client_id: 'seat', exam_session_id: null, category: 'monitoring.focus',
      severity: 'warning', message: '登录前事件', first_seen_at: '2026-01-01T00:00:00',
      last_seen_at: '2026-01-01T00:00:00', occurrence_count: 1, status: 'open',
    };
    const next = { event_id: event.event_id, last_seen_at: event.last_seen_at };
    api.listContestEvents.mockRejectedValueOnce(new Error('查询失败')).mockResolvedValueOnce({ items: [event], next })
      .mockRejectedValueOnce(new Error('翻页失败'))
      .mockResolvedValueOnce({ items: [{ ...event, event_id: 'e2', exam_session_id: 'old', message: '旧会话事件' }] })
      .mockResolvedValueOnce({ items: [event], next });
    const show = await openDetail();
    await show('事件表');
    await screen.findByText('事件加载失败：查询失败');
    expect(screen.queryByText('此考试暂无风险事件。')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('登录前事件');
    expect(api.listContestEvents).toHaveBeenLastCalledWith('current', undefined, { signal: expect.any(AbortSignal) });
    await userEvent.click(screen.getByRole('button', { name: '下一页事件' }));
    await screen.findByText('事件加载失败：翻页失败');
    expect(screen.queryByText('登录前事件')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('旧会话事件');
    expect(api.listContestEvents).toHaveBeenLastCalledWith('current', next, { signal: expect.any(AbortSignal) });
    expect(screen.getByRole('button', { name: '下一页事件' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '上一页事件' }));
    await screen.findByText('登录前事件');
    expect(api.fetchEvents).not.toHaveBeenCalled();
    expect(api.fetchExamSessions).not.toHaveBeenCalled();
  });

  it('dismisses a stale invalidation and refreshes the student finish action', async () => {
    const session = { id: 's1', oj_contest_id: 'current', oj_user_id: 5, machine_id: 'seat', began_at: '2026-01-01T00:00:00' };
    api.fetchExamSessions.mockResolvedValueOnce([{ ...session, status: 'active' }])
      .mockResolvedValueOnce([{ ...session, status: 'student_finished' }]);
    api.invalidateExamSession.mockRejectedValueOnce(new VigilHttpError('POST', '/invalidate', 409, '会话状态已变更，无法作废。'));
    const show = await openDetail();
    await show('会话表');
    await userEvent.click(await screen.findByRole('button', { name: '作废会话' }));
    await userEvent.click(await screen.findByRole('button', { name: '作废' }));
    await screen.findByText('会话状态已变更，无法作废。');
    await userEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(await screen.findByRole('button', { name: '允许重进' })).toBeEnabled();
    await waitFor(() => expect(screen.queryByText('作废 UID 5 的会话？')).toBeNull());
    expect(api.fetchExamSessions).toHaveBeenCalledTimes(2);
  });

  it('directs the student to retry an unconfirmed finish without offering invalidation', async () => {
    api.fetchExamSessions.mockResolvedValueOnce([{
      id: 's1', oj_contest_id: 'current', oj_user_id: 5, machine_id: 'seat', began_at: '2026-01-01T00:00:00',
      status: 'active', close_reason: 'student_finish_pending',
    }]);
    const show = await openDetail();
    await show('会话表');
    await screen.findByText('等待主动结束确认');
    expect(screen.getByText(/请让学生在客户端重试/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '作废会话' })).toBeNull();
    expect(screen.queryByRole('button', { name: '允许重进' })).toBeNull();
  });

  it('keeps the same session and reason for an unconfirmed invalidation retry', async () => {
    const session = { id: 's1', oj_contest_id: 'current', oj_user_id: 5, machine_id: 'seat', began_at: '2026-01-01T00:00:00' };
    api.fetchExamSessions.mockResolvedValueOnce([{ ...session, status: 'active' }])
      .mockResolvedValueOnce([{ ...session, status: 'invalidated' }]);
    api.invalidateExamSession.mockRejectedValueOnce(new Error('OJ 未确认会话关闭')).mockResolvedValueOnce({ ok: true });
    const show = await openDetail();
    await show('会话表');
    await userEvent.click(await screen.findByRole('button', { name: '作废会话' }));
    await userEvent.click(await screen.findByRole('button', { name: '作废' }));
    await screen.findByText('OJ 未确认会话关闭');
    await userEvent.click(screen.getByRole('button', { name: '知道了' }));
    await userEvent.click(await screen.findByRole('button', { name: '作废' }));
    await screen.findByText('已作废');
    expect(api.invalidateExamSession).toHaveBeenCalledTimes(2);
    expect(api.invalidateExamSession.mock.calls[0]).toEqual(['s1', '监考老师作废本次客户端会话', 2]);
    expect(api.invalidateExamSession.mock.calls[1]).toEqual(api.invalidateExamSession.mock.calls[0]);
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

  it('renders unified severity tones across the contest event table and student detail sheet', async () => {
    api.listContestStudents.mockResolvedValue({
      page: 1,
      total: 1,
      counters: { total: 1, online: 1, anomaly: 1 },
      audienceCounts: { all: 1, online: 1, anomaly: 1 },
      items: [{ machineId: 'm1', examSessionId: 's1', name: '张三', status: 'online', eventCount: 4 }],
    });
    api.listContestEvents.mockResolvedValue({
      items: [
        { event_id: 'e1', client_id: 'm1', exam_session_id: 's1', category: 'usb_storage_changed', severity: 'warning', message: 'm-warn', first_seen_at: '2026-01-01T00:00:00', last_seen_at: '2026-01-01T00:00:00', occurrence_count: 1, status: 'open' },
        { event_id: 'e2', client_id: 'm1', exam_session_id: 's1', category: 'usb_storage_changed', severity: 'medium', message: 'm-med', first_seen_at: '2026-01-01T00:00:00', last_seen_at: '2026-01-01T00:00:00', occurrence_count: 1, status: 'open' },
        { event_id: 'e3', client_id: 'm1', exam_session_id: 's1', category: 'process_started_unauthorized', severity: 'error', message: 'm-err', first_seen_at: '2026-01-01T00:00:00', last_seen_at: '2026-01-01T00:00:00', occurrence_count: 1, status: 'open' },
        { event_id: 'e4', client_id: 'm1', exam_session_id: 's1', category: 'process_started_unauthorized', severity: 'high', message: 'm-high', first_seen_at: '2026-01-01T00:00:00', last_seen_at: '2026-01-01T00:00:00', occurrence_count: 1, status: 'open' },
        { event_id: 'e5', client_id: 'm1', exam_session_id: 's1', category: 'lockdown_failed', severity: 'critical', message: 'm-crit', first_seen_at: '2026-01-01T00:00:00', last_seen_at: '2026-01-01T00:00:00', occurrence_count: 1, status: 'open' },
      ],
    });
    api.listStudentEvents.mockResolvedValue([
      { eventId: 'se1', machineId: 'm1', type: 'usb_storage_changed', severity: 'medium', summary: '中危事件', count: 1, firstTs: '2026-01-01T00:00:00', lastTs: '2026-01-01T00:00:00', ts: '2026-01-01T00:00:00' },
      { eventId: 'se2', machineId: 'm1', type: 'process_started_unauthorized', severity: 'high', summary: '高危事件', count: 1, firstTs: '2026-01-01T00:00:00', lastTs: '2026-01-01T00:00:00', ts: '2026-01-01T00:00:00' },
    ]);

    const user = userEvent.setup();
    render(<AdminVigilExamDetailPage />);
    await screen.findByText('张三');

    await user.click(screen.getByLabelText('更多视图'));
    await user.click(await screen.findByRole('option', { name: '事件表' }));
    expect((await screen.findByText('警告')).className).toContain('bg-warning');
    expect(screen.getByText('中').className).toContain('bg-warning');
    expect(screen.getByText('错误').className).toContain('bg-orange-soft');
    expect(screen.getByText('高').className).toContain('bg-orange-soft');
    expect(screen.getByText('严重').className).toContain('bg-danger-soft');

    await user.click(screen.getByText('张三'));
    await screen.findByText(/中危事件/);
    const medRow = screen.getByText(/中危事件/).closest('button')!;
    const highRow = screen.getByText(/高危事件/).closest('button')!;
    expect(medRow.querySelector('.bg-warning')).not.toBeNull();
    expect(highRow.querySelector('.bg-orange')).not.toBeNull();
  });

  it('shows transfer badges and requires explicit confirmation before displacing an online machine', async () => {
    api.fetchApprovals.mockResolvedValue([{
      id: 'req-transfer',
      oj_contest_id: 'current',
      machine_id: 'machine-B-1234',
      status: 'pending',
      real_name_input: '换机考生',
      student_id_input: '20260001',
      created_at: '2026-05-01T00:00:00Z',
      is_unknown: false,
      matched_oj_user_id: 17,
      takeover_session_id: 'ses-old-A',
      is_machine_transfer: true,
      previous_machine_id: 'machine-A-9876',
      previous_machine_online: true,
      previous_machine_last_seen_at: '2026-05-01T00:01:00Z',
    }]);

    const show = await openDetail();
    await show('审批表');

    expect(await screen.findByText('换机申请')).toBeInTheDocument();
    expect(screen.getByText('原机在线')).toBeInTheDocument();
    expect(screen.getByText('原机 machine-A-98…')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '批准' }));
    await screen.findByText('换机登录审批');
    expect(screen.getByText('原机位当前仍在线，请当面核实确为本人换机，防止替考或他人误顶号。')).toBeInTheDocument();
    expect(api.approveRequest).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: '批准换机并踢下旧机' }));
    expect(api.approveRequest).toHaveBeenCalledExactlyOnceWith('req-transfer', false, 2);
  });

  it('shows offline badge for transfer requests when the previous machine is already offline', async () => {
    api.fetchApprovals.mockResolvedValue([{
      id: 'req-transfer-off',
      oj_contest_id: 'current',
      machine_id: 'machine-C-1234',
      status: 'pending',
      real_name_input: '离线换机',
      student_id_input: '20260002',
      created_at: '2026-05-01T00:00:00Z',
      is_unknown: false,
      matched_oj_user_id: 18,
      takeover_session_id: 'ses-old-B',
      is_machine_transfer: true,
      previous_machine_id: 'machine-B-0001',
      previous_machine_online: false,
      previous_machine_last_seen_at: '2026-05-01T00:00:30Z',
    }]);

    const show = await openDetail();
    await show('审批表');

    expect(await screen.findByText('换机申请')).toBeInTheDocument();
    expect(screen.getByText('原机离线')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '批准' }));
    await screen.findByText('换机登录审批');
    expect(screen.queryByText(/原机位当前仍在线/)).toBeNull();
    expect(screen.getByText(/（已离线）/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '批准换机并踢下旧机' }));
    expect(api.approveRequest).toHaveBeenCalledExactlyOnceWith('req-transfer-off', false, 2);
  });
});
