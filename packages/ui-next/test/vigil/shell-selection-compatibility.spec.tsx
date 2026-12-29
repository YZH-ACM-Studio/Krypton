import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VigilEventMessage } from '@/hooks/use-vigil-socket';
import type {
  VigilApproval,
  VigilEvent,
  VigilExamSession,
  VigilStudentCard,
  VigilStudentListResponse,
} from '@/lib/vigil-api';
import {
  AdminVigilExamDetailPage,
  AdminVigilOverviewPage,
  groupByExam,
  isSessionSwitchedOutOfExam,
  isUnselectedShellSession,
  mergeLocalVigilContests,
  parseSessionLifecycleMessage,
} from '@/pages/vigil';

const bootstrapState = vi.hoisted(() => ({
  pageData: { examId: 'examA', examTitle: '机考 A' } as Record<string, unknown>,
  userId: 2,
}));

const vigilApiMocks = vi.hoisted(() => ({
  fetchApprovals: vi.fn(),
  fetchClients: vi.fn(),
  fetchEvents: vi.fn(),
  fetchExamSessions: vi.fn(),
  invalidateExamSession: vi.fn(),
  listContestEvents: vi.fn(),
  listContestRecordings: vi.fn(),
  listContestStudents: vi.fn(),
  listStudentEvents: vi.fn(),
  sendProctorCommandV2: vi.fn(),
}));

const examControlMocks = vi.hoisted(() => ({
  fetchVigilExamStudentControls: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));

const socket = vi.hoisted(() => ({
  enabled: true,
  subscribeContest: vi.fn(),
  emit: (_msg: VigilEventMessage) => {},
  reconnect: () => {},
}));

vi.mock('@/lib/vigil-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/vigil-api')>(),
  ...vigilApiMocks,
}));

vi.mock('@/lib/exam-control-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/exam-control-api')>(),
  fetchVigilExamStudentControls: examControlMocks.fetchVigilExamStudentControls,
}));

vi.mock('@/components/ui/toast', () => ({
  toast: toastMocks,
}));

vi.mock('@/lib/bootstrap', () => ({
  useBootstrap: () => ({
    page: { data: bootstrapState.pageData },
    user: { id: bootstrapState.userId, signedIn: true },
  }),
}));

vi.mock('@/components/admin/admin-page', () => ({
  AdminPage: ({ title, children }: { title?: string; children: ReactNode }) => (
    <div>
      {title ? <h1>{title}</h1> : null}
      {children}
    </div>
  ),
}));

vi.mock('@/hooks/use-vigil-socket', () => ({
  useVigilSocket: ({
    enabled = true,
    onMessage,
    onReconnect,
  }: {
    enabled?: boolean;
    onMessage: (msg: VigilEventMessage) => void;
    onReconnect: () => void;
  }) => {
    socket.enabled = enabled;
    socket.emit = onMessage;
    socket.reconnect = onReconnect;
    return {
      connected: enabled,
      lastSnapshot: null,
      subscribeContest: socket.subscribeContest,
    };
  },
}));

vi.mock('@/pages/vigil/media-node-badge', () => ({ MediaNodeBadge: () => null }));

vi.mock('@/pages/vigil/student-detail-sheet', () => ({
  StudentDetailSheet: ({ student }: { student: VigilStudentCard | null }) => (
    <div data-testid="mock-detail-sheet">
      <span>{student?.name ?? ''}</span>
      <span data-testid="sheet-session-id">{student?.examSessionId ?? ''}</span>
    </div>
  ),
}));

function makeSession(overrides: Partial<VigilExamSession> & Pick<VigilExamSession, 'id'>): VigilExamSession {
  return {
    machine_id: 'm1-1234567890',
    oj_user_id: 42,
    oj_contest_id: 'examA',
    status: 'active',
    began_at: '2026-12-25T01:00:00Z',
    closed_at: null,
    is_temporary_user: false,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<VigilApproval> & Pick<VigilApproval, 'id'>): VigilApproval {
  return {
    machine_id: 'm1-1234567890',
    oj_contest_id: 'examA',
    student_id_input: '20260001',
    real_name_input: '张三',
    matched_oj_user_id: 42,
    is_unknown: false,
    status: 'pending',
    created_at: '2026-12-25T01:00:00Z',
    ...overrides,
  };
}

function makeEvent(overrides: Partial<VigilEvent> & Pick<VigilEvent, 'event_id'>): VigilEvent {
  return {
    client_id: 'm1-1234567890',
    exam_session_id: 's1',
    category: 'window.foreground_changed',
    severity: 'warning',
    message: '切屏',
    occurrence_count: 1,
    status: 'open',
    first_seen_at: '2026-12-25T01:05:00Z',
    last_seen_at: '2026-12-25T01:05:00Z',
    ...overrides,
  };
}

function makeListResp(items: VigilStudentCard[]): VigilStudentListResponse {
  const activeCount = items.filter((item) => item.status !== 'ended').length;
  const endedCount = items.length - activeCount;
  return {
    page: 1,
    pageSize: 30,
    total: items.length,
    counters: {
      online: activeCount,
      anomaly: 0,
      offline: 0,
      disconnected: 0,
      locked: 0,
      ended: endedCount,
      total: items.length,
    },
    audienceCounts: { all: activeCount, online: activeCount, anomaly: 0 },
    items,
  };
}

describe('groupByExam and mergeLocalVigilContests unselected-shell compatibility', () => {
  it('excludes unselected shell sessions (empty or whitespace oj_contest_id), their events, and empty approvals', () => {
    const sessions: VigilExamSession[] = [
      makeSession({ id: 's-shell-active', oj_contest_id: '', status: 'active' }),
      makeSession({ id: 's-shell-blank', oj_contest_id: '   ', status: 'closed', closed_at: '2026-12-25T01:30:00Z' }),
      makeSession({ id: 's-bound-a', oj_contest_id: ' examA ', status: 'active', began_at: '2026-12-25T01:10:00Z' }),
      makeSession({
        id: 's-ended-b',
        oj_contest_id: 'examB',
        status: 'closed',
        began_at: '2026-12-24T01:00:00Z',
        closed_at: '2026-12-24T03:00:00Z',
      }),
    ];
    const approvals: VigilApproval[] = [
      makeApproval({ id: 'a-empty', oj_contest_id: '' }),
      makeApproval({ id: 'a-blank', oj_contest_id: '   ' }),
      makeApproval({ id: 'a-valid', oj_contest_id: 'examA' }),
    ];
    const events: VigilEvent[] = [
      makeEvent({ event_id: 'e-shell-active', exam_session_id: 's-shell-active' }),
      makeEvent({ event_id: 'e-shell-blank', exam_session_id: 's-shell-blank' }),
      makeEvent({ event_id: 'e-bound-a', exam_session_id: 's-bound-a' }),
    ];

    expect(isUnselectedShellSession(sessions[0])).toBe(true);
    expect(isUnselectedShellSession(sessions[1])).toBe(true);
    expect(isUnselectedShellSession(sessions[2])).toBe(false);

    const groups = groupByExam(sessions, approvals, events);
    expect(groups.map((g) => g.examId)).toEqual(['examA', 'examB']);
    expect(groups[0].isActive).toBe(true);
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['s-bound-a']);
    expect(groups[0].approvals.map((a) => a.id)).toEqual(['a-valid']);
    expect(groups[0].events.map((e) => e.event_id)).toEqual(['e-bound-a']);
    expect(groups[1].isActive).toBe(false);
    expect(groups[1].sessions.map((s) => s.id)).toEqual(['s-ended-b']);
  });

  it('ignores blank examIds in mergeLocalVigilContests and merges trimmed ids without duplication', () => {
    const groups = groupByExam([makeSession({ id: 's-a', oj_contest_id: 'examA' })], [], []);
    const merged = mergeLocalVigilContests(groups, [
      { domainId: 'system', examId: '', title: '空场次', beginAt: '2026-12-25T01:00:00Z', endAt: '2026-12-25T03:00:00Z' },
      { domainId: 'system', examId: '   ', title: '空白场次', beginAt: '2026-12-25T01:00:00Z', endAt: '2026-12-25T03:00:00Z' },
      { domainId: 'system', examId: ' examA ', title: '机考 A', beginAt: '2026-12-25T01:00:00Z', endAt: '2026-12-25T03:00:00Z' },
      { domainId: 'system', examId: 'examC', title: '机考 C', beginAt: '2026-12-25T02:00:00Z', endAt: '2026-12-25T04:00:00Z' },
    ]);

    expect(merged.map((g) => g.examId)).toEqual(['examC', 'examA']);
    const examA = merged.find((g) => g.examId === 'examA');
    expect(examA?.localContest?.title).toBe('机考 A');
    expect(examA?.sessions).toHaveLength(1);
  });
});

describe('parseSessionLifecycleMessage and isSessionSwitchedOutOfExam', () => {
  it('handles missing payload safely and distinguishes in-shell contest switch from same-contest transfer', () => {
    const malformed = parseSessionLifecycleMessage({
      type: 'session_opened',
      sessionId: 's1',
      payload: undefined as unknown as { oj_contest_id?: string },
    });
    expect(malformed).toEqual({
      type: 'session_opened',
      sessionId: 's1',
      contestId: '',
      previousContestId: '',
      newContestId: '',
      machineId: '',
      ojUserId: null,
      reason: '',
    });

    const contestSwitched = parseSessionLifecycleMessage({
      type: 'session_transferred',
      sessionId: 's1',
      payload: {
        machine_id: 'm1',
        oj_user_id: 42,
        oj_contest_id: 'examA',
        previous_contest_id: 'examA',
        new_contest_id: 'examB',
        new_session_id: 's1',
        new_machine_id: 'm1',
        reason: 'contest_switched',
      },
    })!;
    expect(isSessionSwitchedOutOfExam(contestSwitched, 'examA', [{ examSessionId: 's1' }])).toBe(true);
    expect(isSessionSwitchedOutOfExam(contestSwitched, 'examB', [])).toBe(false);
    // Quick switch-back: examB still displays s1 while receiving session_transferred (examA -> examB)
    expect(isSessionSwitchedOutOfExam(contestSwitched, 'examB', [{ examSessionId: 's1' }])).toBe(false);

    const sameContestMachineTransfer = parseSessionLifecycleMessage({
      type: 'session_transferred',
      sessionId: 's1',
      payload: {
        machine_id: 'm1',
        oj_contest_id: 'examA',
        new_session_id: 's2',
        new_machine_id: 'm2',
      },
    })!;
    expect(isSessionSwitchedOutOfExam(sameContestMachineTransfer, 'examA', [{ examSessionId: 's1' }])).toBe(false);

    const unboundShell = parseSessionLifecycleMessage({
      type: 'session_opened',
      sessionId: 's1',
      payload: {
        machine_id: 'm1',
        oj_contest_id: '',
      },
    })!;
    expect(isSessionSwitchedOutOfExam(unboundShell, 'examA', [{ examSessionId: 's1' }])).toBe(true);
    expect(isSessionSwitchedOutOfExam(unboundShell, 'examA', [{ examSessionId: 's-other' }])).toBe(false);
  });
});

describe('adminVigilOverviewPage unselected shell sessions', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/admin/vigil');
    bootstrapState.pageData = {
      activeVigilContests: [
        {
          domainId: 'system',
          examId: 'examA',
          title: '机考 A',
          beginAt: '2026-12-25T01:00:00Z',
          endAt: '2026-12-25T03:00:00Z',
        },
      ],
    };
    vigilApiMocks.fetchClients.mockReset().mockResolvedValue([
      { client_id: 'm1-shell', status: 'online', last_seen_at: '2026-12-25T01:05:00Z' },
      { client_id: 'm2-bound', status: 'online', last_seen_at: '2026-12-25T01:05:00Z' },
    ]);
    vigilApiMocks.fetchExamSessions.mockReset().mockResolvedValue([
      makeSession({
        id: 'ses_shell_000001',
        machine_id: 'm1-shell-0001',
        oj_user_id: 77,
        oj_contest_id: '',
        status: 'active',
      }),
      makeSession({
        id: 'ses_shell_ended',
        machine_id: 'm3-shell-0003',
        oj_user_id: 88,
        oj_contest_id: '',
        status: 'closed',
        closed_at: '2026-12-25T01:02:00Z',
      }),
      makeSession({
        id: 'ses_bound_a',
        machine_id: 'm2-bound-0002',
        oj_user_id: 42,
        oj_contest_id: 'examA',
        status: 'active',
      }),
    ]);
    vigilApiMocks.fetchApprovals.mockReset().mockResolvedValue([]);
    vigilApiMocks.fetchEvents.mockReset().mockResolvedValue([
      makeEvent({ event_id: 'e-shell', exam_session_id: 'ses_shell_000001' }),
    ]);
    vigilApiMocks.invalidateExamSession.mockReset().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({})));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('surfaces active unselected shell sessions in a dedicated panel without creating empty exam links or resolve calls', async () => {
    const user = userEvent.setup();
    render(<AdminVigilOverviewPage />);

    expect(await screen.findByText('待选场会话（1）')).toBeInTheDocument();
    expect(screen.getByText('UID 77')).toBeInTheDocument();
    // Closed unselected sessions must not appear in either the waiting panel or the ended exams table.
    expect(screen.queryByText('UID 88')).toBeNull();
    expect(screen.getByText('无历史考试记录。')).toBeInTheDocument();

    // Only real exam links exist — never a broken `/admin/vigil/exams/` link.
    const links = screen.getAllByRole('link');
    expect(links.some((link) => link.getAttribute('href') === '/admin/vigil/exams/examA')).toBe(true);
    expect(links.some((link) => link.getAttribute('href') === '/admin/vigil/exams/')).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // Proctors can invalidate a stuck unselected shell session directly.
    await user.click(screen.getByRole('button', { name: '作废会话' }));
    await user.click(screen.getByRole('button', { name: '作废' }));
    await waitFor(() => {
      expect(vigilApiMocks.invalidateExamSession).toHaveBeenCalledExactlyOnceWith(
        'ses_shell_000001',
        '监考老师作废本次客户端会话',
        2,
      );
    });
  });

  it('omits the waiting-selection panel when all active sessions are bound to contests', async () => {
    vigilApiMocks.fetchExamSessions.mockResolvedValue([
      makeSession({
        id: 'ses_bound_a',
        machine_id: 'm2-bound-0002',
        oj_user_id: 42,
        oj_contest_id: 'examA',
        status: 'active',
      }),
    ]);

    render(<AdminVigilOverviewPage />);
    expect(await screen.findByText('机考 A')).toBeInTheDocument();
    expect(screen.queryByText(/待选场会话/)).toBeNull();
  });
});

describe('adminVigilExamDetailPage unselected sessions and in-shell contest switching', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/admin/vigil/exams/examA');
    bootstrapState.pageData = { examId: 'examA', examTitle: '机考 A' };
    socket.enabled = true;
    socket.subscribeContest.mockReset();
    toastMocks.error.mockReset();
    toastMocks.info.mockReset();
    toastMocks.success.mockReset();
    toastMocks.warning.mockReset();
    vigilApiMocks.fetchApprovals.mockReset().mockResolvedValue([]);
    vigilApiMocks.fetchEvents.mockReset().mockResolvedValue([]);
    vigilApiMocks.fetchExamSessions.mockReset().mockResolvedValue([]);
    vigilApiMocks.listContestEvents.mockReset().mockResolvedValue({ items: [] });
    vigilApiMocks.listContestRecordings.mockReset().mockResolvedValue([]);
    vigilApiMocks.listContestStudents.mockReset().mockResolvedValue(makeListResp([]));
    vigilApiMocks.listStudentEvents.mockReset().mockResolvedValue([]);
    examControlMocks.fetchVigilExamStudentControls.mockReset().mockResolvedValue({
      examId: 'examA',
      contestDomainId: 'system',
      contestType: 'exam',
      contestRule: 'exam',
      contestEndAt: '2026-12-25T03:00:00.000Z',
      entryMode: 'client_required',
      clientLoginBlockAfterMinutes: 30,
      canManageExamAnswers: true,
      seatRosterStatus: 'published',
      byUid: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('fails closed when examId is empty without issuing API requests or subscribing with empty contestId', async () => {
    bootstrapState.pageData = { examId: '   ', examTitle: null };
    render(<AdminVigilExamDetailPage />);

    expect(await screen.findByText('未指定有效的考试场次，请返回总览重新选择。')).toBeInTheDocument();
    expect(socket.enabled).toBe(false);
    expect(socket.subscribeContest).toHaveBeenCalledWith(null);
    expect(vigilApiMocks.listContestStudents).not.toHaveBeenCalled();
    expect(vigilApiMocks.fetchApprovals).not.toHaveBeenCalled();
    expect(examControlMocks.fetchVigilExamStudentControls).not.toHaveBeenCalled();
  });

  it('ignores unselected shell session_opened, empty-contest approval_request, and empty-contest status updates', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents.mockResolvedValue(makeListResp([
      { machineId: 'm1', examSessionId: 's1', uid: 42, name: '考生甲', status: 'online', eventCount: 0 },
    ]));

    render(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('考生甲')).toBeInTheDocument();
    await user.click(screen.getByText('考生甲'));
    expect(await screen.findByTestId('mock-detail-sheet')).toBeInTheDocument();
    expect(vigilApiMocks.listContestStudents).toHaveBeenCalledTimes(1);
    expect(vigilApiMocks.fetchApprovals).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      await act(async () => {
        socket.emit({
          type: 'session_opened',
          sessionId: 's-shell-other',
          payload: {
            machine_id: 'm9',
            oj_user_id: 99,
            oj_contest_id: '',
            is_temporary: false,
            eligible_contest_ids: ['examA', 'examB'],
          },
        });
        socket.emit({
          type: 'approval_request',
          approval: { oj_contest_id: '' },
        });
        socket.emit({
          type: 'student_status_update',
          contestId: '',
          machineId: 'm1',
          examSessionId: 's1',
          status: 'offline',
        });
        await vi.advanceTimersByTimeAsync(2000);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(vigilApiMocks.listContestStudents).toHaveBeenCalledTimes(1);
    expect(vigilApiMocks.fetchApprovals).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mock-detail-sheet')).toBeInTheDocument();
    expect(toastMocks.error).not.toHaveBeenCalled();
    expect(toastMocks.info).not.toHaveBeenCalled();
  });

  it('closes the open detail sheet and reloads when the same session switches from examA to examB in-shell', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([
        { machineId: 'm1', examSessionId: 's1', uid: 42, name: '考生甲', status: 'online', eventCount: 0 },
      ]))
      .mockResolvedValue(makeListResp([]));

    render(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('考生甲')).toBeInTheDocument();
    await user.click(screen.getByText('考生甲'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s1');

    act(() => {
      socket.emit({
        type: 'session_transferred',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_user_id: 42,
          oj_contest_id: 'examA',
          previous_contest_id: 'examA',
          new_contest_id: 'examB',
          new_session_id: 's1',
          new_machine_id: 'm1',
          reason: 'contest_switched',
        },
      });
    });

    expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
    expect(toastMocks.info).toHaveBeenCalledWith('该考生已切换至其他考试场次，已关闭当前详情。');
    expect(toastMocks.error).not.toHaveBeenCalled();
    expect(await screen.findByText('此比赛暂无学生客户端会话接入。')).toBeInTheDocument();
    expect(vigilApiMocks.listContestStudents).toHaveBeenCalledTimes(2);
  });

  it('keeps another student sheet open while reloading when a different student switches out of examA', async () => {
    const user = userEvent.setup();
    const cardA: VigilStudentCard = { machineId: 'm1', examSessionId: 's1', uid: 42, name: '切场同学', status: 'online', eventCount: 0 };
    const cardB: VigilStudentCard = { machineId: 'm2', examSessionId: 's2', uid: 43, name: '留场同学', status: 'online', eventCount: 0 };
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([cardA, cardB]))
      .mockResolvedValue(makeListResp([cardB]));

    render(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('留场同学')).toBeInTheDocument();
    await user.click(screen.getByText('留场同学'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s2');

    act(() => {
      socket.emit({
        type: 'session_transferred',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_user_id: 42,
          oj_contest_id: 'examA',
          previous_contest_id: 'examA',
          new_contest_id: 'examB',
          new_session_id: 's1',
          new_machine_id: 'm1',
          reason: 'contest_switched',
        },
      });
    });

    await waitFor(() => expect(screen.queryByText('切场同学')).toBeNull());
    expect(screen.getByTestId('sheet-session-id')).toHaveTextContent('s2');
    expect(toastMocks.info).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it('closes the open sheet with leave notice when the active session unbinds back to empty oj_contest_id', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([
        { machineId: 'm1', examSessionId: 's1', uid: 42, name: '交卷解绑同学', status: 'online', eventCount: 0 },
      ]))
      .mockResolvedValue(makeListResp([]));

    render(<AdminVigilExamDetailPage />);
    await user.click(await screen.findByText('交卷解绑同学'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s1');

    act(() => {
      socket.emit({
        type: 'session_transferred',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_user_id: 42,
          oj_contest_id: 'examA',
          previous_contest_id: 'examA',
          new_contest_id: '',
          reason: 'contest_unbound',
        },
      });
    });

    expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
    expect(toastMocks.info).toHaveBeenCalledWith('该考生已离开当前考试场次，已关闭当前详情。');
    expect(await screen.findByText('此比赛暂无学生客户端会话接入。')).toBeInTheDocument();
  });

  it('loads a newly bound student when they select examA from the shell selector and refreshes controls', async () => {
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([]))
      .mockResolvedValue(makeListResp([
        { machineId: 'm1', examSessionId: 's1', uid: 55, name: '选场进入同学', status: 'online', eventCount: 0 },
      ]));

    render(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('此比赛暂无学生客户端会话接入。')).toBeInTheDocument();

    act(() => {
      socket.emit({
        type: 'session_opened',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_user_id: 55,
          oj_contest_id: 'examA',
          previous_contest_id: null,
          is_temporary: false,
        },
      });
    });

    expect(await screen.findByText('选场进入同学')).toBeInTheDocument();
    await waitFor(() => {
      expect(examControlMocks.fetchVigilExamStudentControls).toHaveBeenCalledWith(
        'examA',
        [55],
        { signal: expect.any(AbortSignal) },
      );
    });
  });

  it('preserves open sheet on same-contest machine transfer and reloads when an ended machine gets a new active session status', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([
        { machineId: 'm1', examSessionId: 's1', uid: 42, name: '原机位同学', status: 'online', eventCount: 0 },
      ]))
      .mockResolvedValueOnce(makeListResp([
        { machineId: 'm1', examSessionId: 's1', uid: 42, name: '原机位同学', status: 'ended', endedReason: '已换机', eventCount: 0 },
      ]))
      .mockResolvedValue(makeListResp([
        { machineId: 'm1', examSessionId: 's2', uid: 43, name: '新进场同学', status: 'online', eventCount: 0 },
      ]));

    render(<AdminVigilExamDetailPage />);
    await user.click(await screen.findByText('原机位同学'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s1');

    // Same-contest machine takeover keeps s1 inspectable (ended evidence stays accessible).
    act(() => {
      socket.emit({
        type: 'session_transferred',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_contest_id: 'examA',
          new_session_id: 's-other-machine',
          new_machine_id: 'm2',
        },
      });
    });

    await waitFor(() => expect(vigilApiMocks.listContestStudents).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('sheet-session-id')).toHaveTextContent('s1');
    expect(toastMocks.info).not.toHaveBeenCalled();

    // If session_opened for a brand-new active session s2 on ended machine m1 was missed,
    // student_status_update triggers reload and replaces the stale ended card.
    vi.useFakeTimers();
    try {
      await act(async () => {
        socket.emit({
          type: 'student_status_update',
          contestId: 'examA',
          machineId: 'm1',
          examSessionId: 's2',
          status: 'online',
        });
        await vi.advanceTimersByTimeAsync(1600);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(await screen.findByText('新进场同学')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
  });

  it('closes the open sheet with session-changed error when a student switches from examB into examA on the same machine', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([
        { machineId: 'm1', examSessionId: 's-old', uid: 10, name: '上一位考生', status: 'online', eventCount: 0 },
      ]))
      .mockResolvedValue(makeListResp([
        { machineId: 'm1', examSessionId: 's-new', uid: 42, name: '切入考生', status: 'online', eventCount: 0 },
      ]));

    render(<AdminVigilExamDetailPage />);
    await user.click(await screen.findByText('上一位考生'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s-old');

    act(() => {
      socket.emit({
        type: 'session_opened',
        sessionId: 's-new',
        payload: {
          machine_id: 'm1',
          oj_user_id: 42,
          oj_contest_id: 'examA',
          previous_contest_id: 'examB',
          is_temporary: false,
        },
      });
    });

    expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
    expect(toastMocks.error).toHaveBeenCalledWith('目标机位会话已变更，已关闭原考生详情，请重新核对目标考生与机位。');
    expect(await screen.findByText('切入考生')).toBeInTheDocument();
  });

  it('closes the open sheet and reloads if session_opened reports the displayed session moved to another contest', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([
        { machineId: 'm1', examSessionId: 's1', uid: 42, name: '考生甲', status: 'online', eventCount: 0 },
      ]))
      .mockResolvedValue(makeListResp([]));

    render(<AdminVigilExamDetailPage />);
    await user.click(await screen.findByText('考生甲'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s1');

    act(() => {
      socket.emit({
        type: 'session_opened',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_user_id: 42,
          oj_contest_id: 'examB',
          previous_contest_id: 'examA',
        },
      });
    });

    expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
    expect(toastMocks.info).toHaveBeenCalledWith('该考生已切换至其他考试场次，已关闭当前详情。');
    expect(await screen.findByText('此比赛暂无学生客户端会话接入。')).toBeInTheDocument();
  });

  it('does not close the detail sheet on quick switch-back when session_transferred targets the current exam', async () => {
    const user = userEvent.setup();
    bootstrapState.pageData = { examId: 'examB', examTitle: '机考 B' };
    window.history.replaceState(null, '', '/admin/vigil/exams/examB');
    vigilApiMocks.listContestStudents.mockResolvedValue(makeListResp([
      { machineId: 'm1', examSessionId: 's1', uid: 42, name: '快切回考生', status: 'online', eventCount: 0 },
    ]));

    render(<AdminVigilExamDetailPage />);
    await user.click(await screen.findByText('快切回考生'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s1');

    act(() => {
      socket.emit({
        type: 'session_transferred',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_user_id: 42,
          oj_contest_id: 'examA',
          previous_contest_id: 'examA',
          new_contest_id: 'examB',
          new_session_id: 's1',
          new_machine_id: 'm1',
          reason: 'contest_switched',
        },
      });
      socket.emit({
        type: 'session_opened',
        sessionId: 's1',
        payload: {
          machine_id: 'm1',
          oj_user_id: 42,
          oj_contest_id: 'examB',
          previous_contest_id: 'examA',
          is_temporary: false,
        },
      });
    });

    expect(screen.getByTestId('sheet-session-id')).toHaveTextContent('s1');
    expect(toastMocks.info).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it('deduplicates paired session_transferred + session_opened for the same contest switch across same-tick and split-tick arrivals', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([
        { machineId: 'm1', examSessionId: 's1', uid: 42, name: '双广播考生', status: 'online', eventCount: 0 },
      ]))
      .mockResolvedValue(makeListResp([]));

    render(<AdminVigilExamDetailPage />);
    await user.click(await screen.findByText('双广播考生'));
    expect(await screen.findByTestId('sheet-session-id')).toHaveTextContent('s1');
    expect(vigilApiMocks.listContestStudents).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      // Same-tick paired broadcast: only one toast and one reload.
      await act(async () => {
        socket.emit({
          type: 'session_transferred',
          sessionId: 's1',
          payload: {
            machine_id: 'm1',
            oj_user_id: 42,
            oj_contest_id: 'examA',
            previous_contest_id: 'examA',
            new_contest_id: 'examB',
            new_session_id: 's1',
            new_machine_id: 'm1',
            reason: 'contest_switched',
          },
        });
        socket.emit({
          type: 'session_opened',
          sessionId: 's1',
          payload: {
            machine_id: 'm1',
            oj_user_id: 42,
            oj_contest_id: 'examB',
            previous_contest_id: 'examA',
            is_temporary: false,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
      expect(toastMocks.info).toHaveBeenCalledTimes(1);
      expect(vigilApiMocks.listContestStudents).toHaveBeenCalledTimes(2);

      // Split-tick duplicate arrival 50ms after the first setTimeout(..., 0) flushed:
      // must NOT queue a redundant 1500ms reload or second toast.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
        socket.emit({
          type: 'session_opened',
          sessionId: 's1',
          payload: {
            machine_id: 'm1',
            oj_user_id: 42,
            oj_contest_id: 'examB',
            previous_contest_id: 'examA',
            is_temporary: false,
          },
        });
        await vi.advanceTimersByTimeAsync(2000);
      });

      expect(toastMocks.info).toHaveBeenCalledTimes(1);
      expect(vigilApiMocks.listContestStudents).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears switch-out dedup when the session genuinely re-enters examA so a second switch-out still closes the drawer', async () => {
    const card: VigilStudentCard = { machineId: 'm1', examSessionId: 's1', uid: 42, name: '往返切场考生', status: 'online', eventCount: 0 };
    vigilApiMocks.listContestStudents
      .mockResolvedValueOnce(makeListResp([card]))
      .mockResolvedValueOnce(makeListResp([]))
      .mockResolvedValueOnce(makeListResp([card]))
      .mockResolvedValue(makeListResp([]));

    vi.useFakeTimers();
    try {
      render(<AdminVigilExamDetailPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByText('往返切场考生'));
      expect(screen.getByTestId('sheet-session-id')).toHaveTextContent('s1');

      // First switch-out: examA -> examB at t=0
      await act(async () => {
        socket.emit({
          type: 'session_transferred',
          sessionId: 's1',
          payload: {
            machine_id: 'm1',
            oj_user_id: 42,
            oj_contest_id: 'examA',
            previous_contest_id: 'examA',
            new_contest_id: 'examB',
            reason: 'contest_switched',
          },
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
      expect(toastMocks.info).toHaveBeenCalledTimes(1);
      expect(screen.getByText('此比赛暂无学生客户端会话接入。')).toBeInTheDocument();

      // Student genuinely re-enters examA via session_opened at t=100ms
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        socket.emit({
          type: 'session_opened',
          sessionId: 's1',
          payload: {
            machine_id: 'm1',
            oj_user_id: 42,
            oj_contest_id: 'examA',
            previous_contest_id: 'examB',
          },
        });
        await vi.advanceTimersByTimeAsync(1500);
      });
      // Still within the 2000ms dedup window from the first switch-out (t=1600ms < 2000ms)!
      fireEvent.click(screen.getByText('往返切场考生'));
      expect(screen.getByTestId('sheet-session-id')).toHaveTextContent('s1');

      // Second switch-out at t=1600ms (< 2000ms): dedup was cleared on re-entry, so sheet closes and toasts again!
      await act(async () => {
        socket.emit({
          type: 'session_transferred',
          sessionId: 's1',
          payload: {
            machine_id: 'm1',
            oj_user_id: 42,
            oj_contest_id: 'examA',
            previous_contest_id: 'examA',
            new_contest_id: 'examB',
            reason: 'contest_switched',
          },
        });
      });
      expect(screen.queryByTestId('mock-detail-sheet')).toBeNull();
      expect(toastMocks.info).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
