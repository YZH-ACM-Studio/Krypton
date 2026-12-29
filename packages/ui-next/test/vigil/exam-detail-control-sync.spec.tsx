import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VigilEventMessage } from '@/hooks/use-vigil-socket';
import type { VigilExamStudentControlsResponse } from '@/lib/exam-control-api';
import type { VigilStudentCard, VigilStudentListResponse } from '@/lib/vigil-api';
import { AdminVigilExamDetailPage } from '@/pages/vigil';

const state = vi.hoisted(() => ({
  examId: 'exam-e1',
  examTitle: '机考 E1',
}));

const vigilApiMocks = vi.hoisted(() => ({
  fetchApprovals: vi.fn(),
  fetchEvents: vi.fn(),
  fetchExamSessions: vi.fn(),
  listContestEvents: vi.fn(),
  listContestRecordings: vi.fn(),
  listContestStudents: vi.fn(),
  listStudentEvents: vi.fn(),
  sendProctorCommandV2: vi.fn(),
}));

const examControlMocks = vi.hoisted(() => ({
  fetchVigilExamStudentControls: vi.fn(),
}));

const socket = vi.hoisted(() => ({
  subscribeContest: vi.fn(),
  emit: (_msg: VigilEventMessage) => {},
  reconnect: () => {},
}));

const sheetPropsLog = vi.hoisted(() => ({
  latestExamControlContext: null as unknown,
}));

vi.mock('@/lib/vigil-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/vigil-api')>(),
  ...vigilApiMocks,
}));

vi.mock('@/lib/exam-control-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/exam-control-api')>(),
  fetchVigilExamStudentControls: examControlMocks.fetchVigilExamStudentControls,
}));

vi.mock('@/lib/bootstrap', () => ({
  useBootstrap: () => ({
    page: { data: { examId: state.examId, examTitle: state.examTitle } },
    user: { id: 2, signedIn: true },
  }),
}));

vi.mock('@/components/admin/admin-page', () => ({
  AdminPage: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/hooks/use-vigil-socket', () => ({
  useVigilSocket: ({ onMessage, onReconnect }: { onMessage: (msg: VigilEventMessage) => void; onReconnect: () => void }) => {
    socket.emit = onMessage;
    socket.reconnect = onReconnect;
    return socket;
  },
}));

vi.mock('@/pages/vigil/media-node-badge', () => ({ MediaNodeBadge: () => null }));

vi.mock('@/pages/vigil/student-detail-sheet', () => ({
  StudentDetailSheet: ({
    student,
    examControlContext,
  }: {
    student: VigilStudentCard | null;
    examControlContext?: unknown;
  }) => {
    sheetPropsLog.latestExamControlContext = examControlContext ?? null;
    return (
      <div data-testid="mock-detail-sheet">
        <span>{student?.name ?? ''}</span>
        <span data-testid="sheet-control-context">{JSON.stringify(examControlContext ?? null)}</span>
      </div>
    );
  },
}));

function makeListResp(items: VigilStudentCard[]): VigilStudentListResponse {
  return {
    page: 1,
    pageSize: 30,
    total: items.length,
    counters: {
      online: items.length,
      anomaly: 0,
      offline: 0,
      disconnected: 0,
      locked: 0,
      ended: 0,
      total: items.length,
    },
    audienceCounts: { all: items.length, online: items.length, anomaly: 0 },
    items,
  };
}

function makeControlsResp(examId: string, domainId: string, uid = 42, version = 2): VigilExamStudentControlsResponse {
  return {
    examId,
    contestDomainId: domainId,
    contestType: 'exam',
    contestRule: 'exam',
    contestEndAt: '2026-12-25T03:00:00.000Z',
    entryMode: 'client_required',
    clientLoginBlockAfterMinutes: 30,
    canManageExamAnswers: true,
    seatRosterStatus: 'published',
    byUid: {
      [String(uid)]: {
        contestId: examId,
        domainId,
        uid,
        effectiveDeadlineAt: '2026-12-25T03:00:00.000Z',
        baseDeadlineAt: '2026-12-25T03:00:00.000Z',
        contestEndAt: '2026-12-25T03:00:00.000Z',
        browserUnlockAt: '2026-12-25T03:30:00.000Z',
        paused: false,
        controlVersion: version,
        roundNo: 1,
        roundState: 'open',
        closeReason: null,
        entryStage: 'answering',
        clientFinished: false,
        seatLabel: 'A05',
        classroomName: '东楼 301',
        sourceSeatId: 's5',
        canEnterAfterContestEnd: true,
        vigilSync: null,
      },
    },
  };
}

describe('adminVigilExamDetailPage control metadata & WS projection cache (UI-07)', () => {
  beforeEach(() => {
    state.examId = 'exam-e1';
    state.examTitle = '机考 E1';
    sheetPropsLog.latestExamControlContext = null;
    window.history.replaceState(null, '', '/admin/vigil/exams/exam-e1');
    vigilApiMocks.fetchApprovals.mockReset().mockResolvedValue([]);
    vigilApiMocks.fetchEvents.mockReset().mockResolvedValue([]);
    vigilApiMocks.fetchExamSessions.mockReset().mockResolvedValue([]);
    vigilApiMocks.listContestEvents.mockReset().mockResolvedValue({ items: [] });
    vigilApiMocks.listContestRecordings.mockReset().mockResolvedValue([]);
    vigilApiMocks.listContestStudents.mockReset();
    vigilApiMocks.listStudentEvents.mockReset().mockResolvedValue([]);
    examControlMocks.fetchVigilExamStudentControls.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('clears previous exam controlMeta and controlMetaError when switching to an exam with no bound UIDs', async () => {
    const user = userEvent.setup();
    vigilApiMocks.listContestStudents.mockImplementation(async (cid: string) => {
      if (cid === 'exam-e1') {
        return makeListResp([{
          machineId: 'm1',
          examSessionId: 's1',
          uid: 42,
          name: '考生一',
          studentId: '20260001',
          status: 'online',
          eventCount: 0,
          controlVersion: 2,
          answerPaused: false,
        } as VigilStudentCard]);
      }
      // exam-e2 has only an unbound session (no uid) -> studentUidsKey === ''
      return makeListResp([{
        machineId: 'm2',
        examSessionId: 's2',
        uid: undefined,
        name: '未绑定考生',
        studentId: 'TMP001',
        status: 'online',
        eventCount: 0,
      } as VigilStudentCard]);
    });
    examControlMocks.fetchVigilExamStudentControls.mockResolvedValue(makeControlsResp('exam-e1', 'd1', 42, 2));

    const view = render(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('考生一')).toBeInTheDocument();
    await waitFor(() => expect(examControlMocks.fetchVigilExamStudentControls).toHaveBeenCalledTimes(1));

    await user.click(screen.getByText('考生一'));
    expect(await screen.findByTestId('sheet-control-context')).toHaveTextContent('"contestDomainId":"d1"');
    expect(screen.getByTestId('sheet-control-context')).toHaveTextContent('"canManageExamAnswers":true');

    // Switch examId from exam-e1 to exam-e2 (no bound UIDs)
    state.examId = 'exam-e2';
    state.examTitle = '机考 E2';
    view.rerender(<AdminVigilExamDetailPage />);

    expect(await screen.findByText('未绑定考生')).toBeInTheDocument();
    // Should NOT query E2 student-controls using E1's stale UIDs
    expect(examControlMocks.fetchVigilExamStudentControls).toHaveBeenCalledTimes(1);

    await user.click(screen.getByText('未绑定考生'));
    // E2 MUST NOT retain E1's contestDomainId='d1' or canManageExamAnswers=true!
    expect(await screen.findByTestId('sheet-control-context')).toHaveTextContent('null');

    // Also verify controlMetaError from E3 does not leak when switching to E2
    examControlMocks.fetchVigilExamStudentControls.mockRejectedValueOnce(new Error('E3 控制接口不可用'));
    vigilApiMocks.listContestStudents.mockImplementation(async (cid: string) => {
      if (cid === 'exam-e3') {
        return makeListResp([{
          machineId: 'm3',
          examSessionId: 's3',
          uid: 43,
          name: '考生三',
          studentId: '20260003',
          status: 'online',
          eventCount: 0,
        } as VigilStudentCard]);
      }
      return makeListResp([{
        machineId: 'm2',
        examSessionId: 's2',
        uid: undefined,
        name: '未绑定考生',
        studentId: 'TMP001',
        status: 'online',
        eventCount: 0,
      } as VigilStudentCard]);
    });
    state.examId = 'exam-e3';
    state.examTitle = '机考 E3';
    view.rerender(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('考生三')).toBeInTheDocument();
    await waitFor(() => expect(examControlMocks.fetchVigilExamStudentControls).toHaveBeenCalledTimes(2));
    await user.click(screen.getByText('考生三'));
    expect(await screen.findByTestId('sheet-control-context')).toHaveTextContent('E3 控制接口不可用');

    state.examId = 'exam-e2';
    state.examTitle = '机考 E2';
    view.rerender(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('未绑定考生')).toBeInTheDocument();
    await user.click(screen.getByText('未绑定考生'));
    expect(await screen.findByTestId('sheet-control-context')).toHaveTextContent('null');
  });

  it('monotonically syncs WS student_control_update into cachedProjectionsRef so a machine/session switch does not regress to stale HTTP version', async () => {
    const user = userEvent.setup();
    let listCall = 0;
    vigilApiMocks.listContestStudents.mockImplementation(async () => {
      listCall += 1;
      if (listCall === 1) {
        return makeListResp([{
          machineId: 'm1',
          examSessionId: 's1',
          uid: 42,
          name: '张三',
          studentId: '20260042',
          status: 'online',
          eventCount: 0,
          controlVersion: 2,
          answerPaused: false,
          personalEndAt: '2026-12-25T03:00:00.000Z',
          baseEndAt: '2026-12-25T03:00:00.000Z',
        } as VigilStudentCard]);
      }
      // After switching machines (new examSessionId='s2'), HTTP list has not yet caught up to v3
      return makeListResp([{
        machineId: 'm2',
        examSessionId: 's2',
        uid: 42,
        name: '张三',
        studentId: '20260042',
        status: 'online',
        eventCount: 0,
        controlVersion: 2,
        answerPaused: false,
        personalEndAt: '2026-12-25T03:00:00.000Z',
        baseEndAt: '2026-12-25T03:00:00.000Z',
      } as VigilStudentCard]);
    });
    examControlMocks.fetchVigilExamStudentControls.mockResolvedValue(makeControlsResp('exam-e1', 'd1', 42, 2));

    render(<AdminVigilExamDetailPage />);
    expect(await screen.findByText('张三')).toBeInTheDocument();
    await waitFor(() => expect(examControlMocks.fetchVigilExamStudentControls).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('已暂停')).toBeNull();

    // WS pushes v3 (paused=true, extended to 03:30)
    act(() => {
      socket.emit({
        type: 'student_control_update',
        contestId: 'exam-e1',
        machineId: 'm1',
        examSessionId: 's1',
        uid: 42,
        controlVersion: 3,
        answerPaused: true,
        personalEndAt: '2026-12-25T03:30:00.000Z',
        baseEndAt: '2026-12-25T03:00:00.000Z',
        roundNo: 1,
        roundCloseReason: null,
        deadlineSyncStatus: 'synced',
        clientConfirmed: true,
      } as unknown as VigilEventMessage);
    });
    expect(await screen.findByText('已暂停')).toBeInTheDocument();

    // Stale WS v1 (answerPaused=false) MUST be ignored monotonically
    act(() => {
      socket.emit({
        type: 'student_control_update',
        contestId: 'exam-e1',
        machineId: 'm1',
        examSessionId: 's1',
        uid: 42,
        controlVersion: 1,
        answerPaused: false,
        personalEndAt: '2026-12-25T03:00:00.000Z',
        baseEndAt: '2026-12-25T03:00:00.000Z',
        roundNo: 1,
        roundCloseReason: null,
      } as unknown as VigilEventMessage);
    });
    expect(screen.getByText('已暂停')).toBeInTheDocument();

    // Trigger listContestStudents reload (returns new examSessionId='s2' with stale v2, answerPaused=false)
    await user.click(screen.getByRole('checkbox', { name: '在线' }));
    await waitFor(() => expect(listCall).toBeGreaterThanOrEqual(2));

    // Card on new session s2 MUST keep v3 paused=true from cachedProjectionsRef instead of regressing to v2!
    expect(screen.getByText('已暂停')).toBeInTheDocument();
    expect(screen.getByText('已延时')).toBeInTheDocument();
  });
});
