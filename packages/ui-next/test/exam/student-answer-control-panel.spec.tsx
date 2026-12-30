import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyActionResponseToSnapshot,
  createExamControlOperationId,
  examControlTargetPath,
  shouldAcceptControlVersion,
  type ExamControlActionResponse,
  type StudentControlSnapshot,
} from '@/lib/exam-control-api';
import { StudentAnswerControlPanel } from '@/components/exam/student-answer-control-panel';

const CONTEST_ID = '64b7c3a2e4b0f96d1a2c3d88';
const STUDENT_UID = 301;

function makeSnapshot(overrides: Partial<StudentControlSnapshot> = {}): StudentControlSnapshot {
  return {
    domainId: 'system',
    tid: CONTEST_ID,
    uid: STUDENT_UID,
    firstEnteredAt: '2026-12-25T02:00:00.000Z',
    paused: false,
    pausedAt: null,
    pausedBy: null,
    controlVersion: 2,
    networkWait: {
      waiting: false,
      reason: 'none',
      obscurePaper: false,
      confirmedLockUntil: null,
      endpointId: null,
      oldEndpointReleasePending: false,
    },
    vigilSync: {
      syncStatus: 'synced',
      stage: 'synced',
      expectedControlVersion: 2,
      sessionId: 'sess-locked-1',
      machineId: 'machine-a1',
      clientConfirmed: false,
      deliveryState: 'session_updated',
      conflictDetail: null,
      errorReason: null,
      httpStatus: 200,
      updatedAt: '2026-12-25T02:10:00.000Z',
    },
    entryStage: 'answering',
    roundNo: 1,
    roundState: 'open',
    closeReason: null,
    timeSnapshot: {
      serverNow: '2026-12-25T02:10:00.000Z', // 10:10 CST
      contestEndAt: '2026-12-25T03:00:00.000Z', // 11:00 CST
      postExamBufferMs: 1_800_000,
      contestBufferEndAt: '2026-12-25T03:30:00.000Z',
      baseDeadline: '2026-12-25T03:00:00.000Z', // 11:00 CST (D0)
      effectiveDeadline: '2026-12-25T03:30:00.000Z', // 11:30 CST (D, extended +30m)
      browserUnlockAt: '2026-12-25T04:00:00.000Z',
      remainingMs: 4_800_000,
    },
    allowedActions: ['pause', 'extend_deadline', 'reduce_deadline'],
    feedbackFacts: {
      afterDeadlineFeedbackOpened: false,
      freePracticeOpened: false,
      answersOpened: false,
      objectiveNewFeedbackOpened: false,
      codeNewFeedbackOpened: false,
    },
    recentOps: [
      {
        operationId: 'ec-prev-1',
        action: 'extend_deadline',
        actorUid: 10,
        appliedAt: '2026-12-25T02:05:00.000Z',
        expectedRoundNo: 1,
        extendMinutes: 30,
        beforeState: {
          paused: false,
          controlVersion: 1,
          roundNo: 1,
          roundState: 'open',
          closeReason: null,
          effectiveDeadline: '2026-12-25T03:00:00.000Z',
        },
        afterState: {
          paused: false,
          controlVersion: 2,
          roundNo: 1,
          roundState: 'open',
          closeReason: null,
          effectiveDeadline: '2026-12-25T03:30:00.000Z',
        },
      },
    ],
    ...overrides,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function hydroErrorRes(message: string, status = 400, name = 'ValidationError'): Response {
  return jsonRes({
    error: {
      name,
      errorCode: name,
      code: status,
      status,
      params: [],
      message,
    },
  }, status);
}

const DEFAULT_STUDENT = {
  uid: STUDENT_UID,
  name: '李明',
  studentId: '20260301',
  uname: 'liming',
  seatLabel: 'A08',
  classroomName: '北楼 203',
  machineId: 'machine-a1',
};

describe('exam-control-api utilities', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('generates Chrome 86+ safe operationIds via crypto.getRandomValues without randomUUID', () => {
    const fakeCrypto = {
      getRandomValues: (bytes: Uint8Array) => {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = i + 1;
        return bytes;
      },
    };
    const opId = createExamControlOperationId(fakeCrypto);
    expect(opId).toMatch(/^ec-[0-9a-f]{32}$/);
    expect(opId).toBe('ec-0102030405060708090a0b0c0d0e0f10');
  });

  it('preserves /d/:domainId/ paths and targets cross-domain contests from Vigil safely', () => {
    window.history.replaceState(null, '', '/d/cs101/teach/exam/abc');
    expect(examControlTargetPath('exam', 'abc', 42)).toBe('/d/cs101/teach/exam/abc/exam-control/42');
    expect(examControlTargetPath('exam', 'abc')).toBe('/d/cs101/teach/exam/abc/exam-control');

    window.history.replaceState(null, '', '/admin/vigil/exams/abc');
    expect(examControlTargetPath('exam', 'abc', 42, 'cs101')).toBe('/d/cs101/teach/exam/abc/exam-control/42');
    expect(examControlTargetPath('exam', 'abc', 42, 'system')).toBe('/teach/exam/abc/exam-control/42');

    window.history.replaceState(null, '', '/d/other/admin/vigil/exams/abc');
    expect(examControlTargetPath('exam', 'abc', 42, 'system')).toBe('/d/system/teach/exam/abc/exam-control/42');
  });

  it('enforces monotonic controlVersion acceptance', () => {
    expect(shouldAcceptControlVersion(null, 0)).toBe(true);
    expect(shouldAcceptControlVersion(2, 2)).toBe(true);
    expect(shouldAcceptControlVersion(2, 3)).toBe(true);
    expect(shouldAcceptControlVersion(2, 1)).toBe(false);
  });
});

describe('studentAnswerControlPanel (shared across Workbench & Vigil)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('shows complete pre-action facts, vigilSync without false clientConfirmed, and recentOps actor attribution (A01/A40/X15)', async () => {
    const snapshot = makeSnapshot();
    const fetchMock = vi.fn<typeof fetch>(async () => jsonRes(snapshot));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        contestTitle="数据结构期末机考"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText('李明')).toBeVisible();
    expect(screen.getByText(/20260301/)).toBeVisible();
    expect(screen.getByText('数据结构期末机考')).toBeVisible();
    expect(screen.getByText(/北楼 203 · A08/)).toBeVisible();
    expect(screen.getByText('作答中')).toBeVisible();
    expect(screen.getByText('第 1 轮')).toBeVisible();
    expect(screen.getByText('已个别延时')).toBeVisible();
    // Base deadline D0 (11:00) and effective deadline D (11:30)
    expect(screen.getAllByText(/2026-12-25 11:00:00/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/2026-12-25 11:30:00/).length).toBeGreaterThanOrEqual(1);
    // vigilSync must clearly distinguish OJ applied vs client NOT confirmed
    expect(screen.getAllByText(/OJ 已生效/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/客户端未确认/).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/客户端已确认/)).toBeNull();
    // Recent op attribution
    expect(screen.getByText(/UID 10/)).toBeVisible();
    expect(screen.getByText(/延长截止时间/)).toBeVisible();
  });

  it('supports pause before student entry (not_entered / entered_not_started) and atomic resume+extend in a single POST (Q28/A47/A48)', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];
    const preEntrySnap = makeSnapshot({
      firstEnteredAt: null,
      entryStage: 'not_entered',
      roundNo: null,
      roundState: null,
      controlVersion: 0,
      vigilSync: null,
      timeSnapshot: {
        serverNow: '2026-12-25T02:10:00.000Z',
        contestEndAt: '2026-12-25T03:00:00.000Z',
        postExamBufferMs: 0,
        contestBufferEndAt: '2026-12-25T03:00:00.000Z',
        baseDeadline: null,
        effectiveDeadline: null,
        browserUnlockAt: null,
        remainingMs: 0,
      },
      allowedActions: ['pause'],
      recentOps: [],
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return jsonRes(preEntrySnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'pause',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:11:00.000Z',
          controlVersion: 1,
          entryStage: 'not_entered',
          paused: true,
          roundNo: null,
          closeReason: null,
          timeSnapshot: preEntrySnap.timeSnapshot,
          allowedActions: ['resume'],
        },
        vigilSync: null,
      });
    }));

    const { unmount } = render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText('未入场')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '暂停作答' }));
    await waitFor(() => {
      expect(postedBodies).toHaveLength(1);
    });
    expect(postedBodies[0]).toMatchObject({
      targetUid: STUDENT_UID,
      action: 'pause',
      expectedControlVersion: 0,
      expectedRoundNo: null,
    });
    expect(await screen.findByText('已暂停')).toBeVisible();

    unmount();

    // Now test atomic resume + extend in a SINGLE POST
    const pausedOpenSnap = makeSnapshot({
      paused: true,
      pausedAt: '2026-12-25T02:08:00.000Z',
      pausedBy: 10,
      controlVersion: 3,
      allowedActions: ['resume', 'extend_deadline', 'reduce_deadline'],
    });
    postedBodies.length = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return jsonRes(pausedOpenSnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'resume',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:12:00.000Z',
          controlVersion: 4,
          entryStage: 'answering',
          paused: false,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: {
            ...pausedOpenSnap.timeSnapshot,
            effectiveDeadline: '2026-12-25T03:45:00.000Z',
          },
          allowedActions: ['pause', 'extend_deadline', 'reduce_deadline'],
        },
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText('已暂停')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '恢复并延时 15 分钟' }));
    await waitFor(() => {
      expect(postedBodies).toHaveLength(1);
    });
    expect(postedBodies[0]).toMatchObject({
      targetUid: STUDENT_UID,
      action: 'resume',
      extendMinutes: 15,
      expectedControlVersion: 3,
      expectedRoundNo: 1,
    });
  });

  it('validates reduce_deadline bounds (D0 <= target < D and target > now) and enforces secondary confirmation dialog (A33/A34)', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];
    const snap = makeSnapshot(); // D0=11:00 CST, D=11:30 CST, now=10:10 CST
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return jsonRes(snap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'reduce_deadline',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:12:00.000Z',
          controlVersion: 3,
          entryStage: 'answering',
          paused: false,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: {
            ...snap.timeSnapshot,
            effectiveDeadline: String(body.targetDeadline),
          },
          allowedActions: ['pause', 'extend_deadline', 'reduce_deadline'],
        },
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    const targetInput = await screen.findByLabelText('目标截止时间');
    // 1. Target earlier than D0 (10:50 < 11:00) -> blocked client-side, no POST, no dialog
    await user.clear(targetInput);
    await user.type(targetInput, '2026-12-25T10:50');
    await user.click(screen.getByRole('button', { name: '调减截止时间' }));
    expect(await screen.findByText(/不能早于本轮原始截止时间/)).toBeVisible();
    expect(postedBodies).toHaveLength(0);
    expect(screen.queryByRole('dialog')).toBeNull();

    // 2. Valid target (11:15 CST: 11:00 <= 11:15 < 11:30 and > 10:10) -> opens mandatory secondary confirmation dialog first!
    await user.clear(targetInput);
    await user.type(targetInput, '2026-12-25T11:15');
    await user.click(screen.getByRole('button', { name: '调减截止时间' }));
    expect(postedBodies).toHaveLength(0);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/确认调减截止时间/)).toBeVisible();
    expect(within(dialog).getByText(/李明/)).toBeVisible();
    expect(within(dialog).getByText(/2026-12-25 11:15:00/)).toBeVisible();

    await user.click(within(dialog).getByRole('button', { name: '确认调减' }));
    await waitFor(() => {
      expect(postedBodies).toHaveLength(1);
    });
    expect(postedBodies[0]).toMatchObject({
      targetUid: STUDENT_UID,
      action: 'reduce_deadline',
      expectedControlVersion: 2,
      expectedRoundNo: 1,
    });
    expect(typeof postedBodies[0].targetDeadline).toBe('string');
  });

  it('shows admin_force_hand_in irreversibility and feedbackFacts restriction reasons clearly (A21/Q18)', async () => {
    const blockedSnap = makeSnapshot({
      entryStage: 'finished',
      roundNo: 1,
      roundState: 'closed',
      closeReason: 'admin_force_hand_in',
      allowedActions: [],
      feedbackFacts: {
        afterDeadlineFeedbackOpened: true,
        freePracticeOpened: false,
        answersOpened: true,
        objectiveNewFeedbackOpened: false,
        codeNewFeedbackOpened: false,
      },
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonRes(blockedSnap)));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText(/管理员强制交卷不可撤销/)).toBeVisible();
    expect(screen.getByText(/截止后反馈已开放/)).toBeVisible();
    expect(screen.getByText(/题目答案已开放/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /撤销交卷/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /恢复原卷/ })).toBeNull();
  });

  it('supports reopen_timeout_round with extendMinutes and undo_hand_in requiring extendMinutes after deadline', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];
    const expiredHandInSnap = makeSnapshot({
      entryStage: 'finished',
      roundNo: 1,
      roundState: 'closed',
      closeReason: 'student_hand_in',
      timeSnapshot: {
        serverNow: '2026-12-25T03:05:00.000Z',
        contestEndAt: '2026-12-25T03:00:00.000Z',
        postExamBufferMs: 1_800_000,
        contestBufferEndAt: '2026-12-25T03:30:00.000Z',
        baseDeadline: '2026-12-25T03:00:00.000Z',
        effectiveDeadline: '2026-12-25T03:00:00.000Z',
        browserUnlockAt: '2026-12-25T03:30:00.000Z',
        remainingMs: 0,
      },
      allowedActions: ['undo_hand_in'],
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(expiredHandInSnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'undo_hand_in',
          operationId: body.operationId,
          appliedAt: '2026-12-25T03:05:10.000Z',
          controlVersion: 3,
          entryStage: 'answering',
          paused: false,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: {
            ...expiredHandInSnap.timeSnapshot,
            effectiveDeadline: '2026-12-25T03:20:00.000Z',
          },
          allowedActions: ['pause', 'extend_deadline', 'reduce_deadline'],
        },
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText(/该轮次已到达截止时间/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: /撤销交卷并延时/ }));
    await waitFor(() => {
      expect(postedBodies).toHaveLength(1);
    });
    expect(postedBodies[0]).toMatchObject({
      action: 'undo_hand_in',
      extendMinutes: 15,
      expectedRoundNo: 1,
    });
  });

  it('ignores stale GET responses with an older controlVersion after a newer write completes (monotonic guard)', async () => {
    const user = userEvent.setup();
    let resolveSlowRefresh!: (res: Response) => void;
    let getCount = 0;

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        getCount += 1;
        if (getCount === 1) {
          return jsonRes(makeSnapshot({ controlVersion: 2, paused: false }));
        }
        return new Promise<Response>((resolve) => {
          resolveSlowRefresh = resolve;
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'pause',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:11:00.000Z',
          controlVersion: 3,
          entryStage: 'answering',
          paused: true,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: makeSnapshot().timeSnapshot,
          allowedActions: ['resume', 'extend_deadline', 'reduce_deadline'],
        },
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText('v2')).toBeVisible();

    // Start a slow refresh (which will eventually return stale v1)
    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    // Meanwhile execute pause -> advances local state to v3 & paused=true
    await user.click(screen.getByRole('button', { name: '暂停作答' }));
    expect(await screen.findByText('v3')).toBeVisible();
    expect(screen.getByText('已暂停')).toBeVisible();

    // Now resolve the slow refresh with stale v1 (paused=false) -> MUST be ignored!
    resolveSlowRefresh(jsonRes(makeSnapshot({ controlVersion: 1, paused: false })));
    await waitFor(() => {
      expect(screen.getByText('v3')).toBeVisible();
    });
    expect(screen.getByText('已暂停')).toBeVisible();
    expect(screen.queryByText('v1')).toBeNull();
  });

  it('preserves the EXACT same operationId on network-unknown failure for idempotent retry and prevents double-submit', async () => {
    const user = userEvent.setup();
    const postedOpIds: string[] = [];
    let postAttempt = 0;

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return jsonRes(makeSnapshot({ controlVersion: 2 }));
      postAttempt += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedOpIds.push(String(body.operationId));
      if (postAttempt === 1) {
        throw new TypeError('Failed to fetch');
      }
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'extend_deadline',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:12:00.000Z',
          controlVersion: 3,
          idempotentReplay: true,
          entryStage: 'answering',
          paused: false,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: {
            ...makeSnapshot().timeSnapshot,
            effectiveDeadline: '2026-12-25T03:40:00.000Z',
          },
          allowedActions: ['pause', 'extend_deadline', 'reduce_deadline'],
        },
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    await screen.findByText('v2');
    await user.click(screen.getByRole('button', { name: '延长 10 分钟' }));

    expect(await screen.findByText(/网络请求未能确认结果/)).toBeVisible();
    expect(postedOpIds).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: /按原操作重试/ }));
    await waitFor(() => {
      expect(postedOpIds).toHaveLength(2);
    });
    expect(postedOpIds[1]).toBe(postedOpIds[0]);
    expect(await screen.findByText('v3')).toBeVisible();
  });

  it('locks actions when permission is revoked (403, A37) or Vigil session changes (A41) and always sends expectedSessionId on Vigil', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(makeSnapshot());
      postedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return hydroErrorRes('你没有管理本场考生作答的权限。', 403, 'PermissionError');
    }));

    const { rerender } = render(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
      />,
    );

    await screen.findByText('v2');
    await user.click(screen.getByRole('button', { name: '暂停作答' }));
    expect(await screen.findByText(/你没有管理本场考生作答的权限/)).toBeVisible();
    expect(postedBodies[0]?.expectedSessionId).toBe('sess-locked-1');
    expect(screen.getByRole('button', { name: '暂停作答' })).toBeDisabled();

    // Session switch on Vigil blocks actions immediately with explicit Chinese prompt (A41)
    rerender(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
        sessionChanged
      />,
    );
    expect(screen.getByText(/目标考生或机位会话已变更/)).toBeVisible();
    expect(screen.getByRole('button', { name: '暂停作答' })).toBeDisabled();
  });

  it('renders read-only explanation and issues zero exam-control requests when canManageExamAnswers is false (A36)', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers={false}
        readonlyHint={{
          paused: true,
          personalEndAt: '2026-12-25T03:30:00.000Z',
          baseEndAt: '2026-12-25T03:00:00.000Z',
          controlVersion: 2,
          deadlineSyncStatus: 'synced',
          clientConfirmed: false,
        }}
      />,
    );

    expect(screen.getByText(/未获授本场「管理考生作答」权限/)).toBeVisible();
    expect(screen.getByText('已暂停')).toBeVisible();
    expect(screen.getByText(/客户端未确认/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '暂停作答' })).toBeNull();
    expect(screen.queryByRole('button', { name: /恢复作答/ })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prevents double-submit while in-flight and displays networkWait + failed vigilSync without leaking snake_case', async () => {
    const user = userEvent.setup();
    let resolvePost!: (res: Response) => void;
    let postCalls = 0;

    const waitSnap = makeSnapshot({
      networkWait: {
        waiting: true,
        reason: 'extend_lock_expired_pending',
        obscurePaper: true,
        confirmedLockUntil: '2026-12-25T03:00:00.000Z',
        endpointId: 'ep-1',
        oldEndpointReleasePending: true,
      },
      vigilSync: {
        syncStatus: 'failed',
        stage: 'vigil_sync_failed',
        expectedControlVersion: 2,
        sessionId: 'sess-locked-1',
        machineId: 'machine-a1',
        clientConfirmed: false,
        deliveryState: null,
        conflictDetail: null,
        errorReason: 'vigil_offline',
        httpStatus: 503,
        updatedAt: '2026-12-25T02:10:00.000Z',
      },
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(waitSnap);
      postCalls += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Promise<Response>((resolve) => {
        resolvePost = (r) => resolve(r);
        void body;
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText(/原网络锁已到期，正等待延长网络锁生效确认/)).toBeVisible();
    expect(screen.getByText(/旧机当前离线/)).toBeVisible();
    expect(screen.getByText('监考同步失败')).toBeVisible();
    expect(screen.queryByText(/vigil_offline/)).toBeNull();
    expect(screen.queryByText(/extend_lock_expired_pending/)).toBeNull();

    const pauseBtn = screen.getByRole('button', { name: '暂停作答' });
    await user.click(pauseBtn);
    expect(pauseBtn).toBeDisabled();
    await user.click(pauseBtn);
    expect(postCalls).toBe(1);

    resolvePost(jsonRes({
      ok: true,
      result: {
        ok: true,
        action: 'pause',
        operationId: 'ec-in-flight',
        appliedAt: '2026-12-25T02:12:00.000Z',
        controlVersion: 3,
        entryStage: 'answering',
        paused: true,
        roundNo: 1,
        closeReason: null,
        timeSnapshot: waitSnap.timeSnapshot,
        allowedActions: ['resume', 'extend_deadline', 'reduce_deadline'],
      },
    }));
    expect(await screen.findByText('v3')).toBeVisible();
  });

  it('supports reopen_timeout_round with required extendMinutes and undo_hand_in before deadline without forcing extension', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];
    const timeoutSnap = makeSnapshot({
      entryStage: 'finished',
      roundNo: 1,
      roundState: 'closed',
      closeReason: 'timeout',
      allowedActions: ['reopen_timeout_round'],
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(timeoutSnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: body.action,
          operationId: body.operationId,
          appliedAt: '2026-12-25T03:05:00.000Z',
          controlVersion: 3,
          entryStage: 'answering',
          paused: false,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: timeoutSnap.timeSnapshot,
          allowedActions: ['pause', 'extend_deadline'],
        },
      });
    }));

    const { unmount } = render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    await user.click(await screen.findByRole('button', { name: '恢复原卷并延时 15 分钟' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]).toMatchObject({ action: 'reopen_timeout_round', extendMinutes: 15, expectedRoundNo: 1 });
    unmount();

    // Unexpired student_hand_in allows direct undo without forcing extension
    postedBodies.length = 0;
    const unexpiredHandInSnap = makeSnapshot({
      entryStage: 'finished',
      roundNo: 1,
      roundState: 'closed',
      closeReason: 'student_hand_in',
      allowedActions: ['undo_hand_in'],
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(unexpiredHandInSnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'undo_hand_in',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:12:00.000Z',
          controlVersion: 3,
          entryStage: 'answering',
          paused: false,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: unexpiredHandInSnap.timeSnapshot,
          allowedActions: ['pause', 'extend_deadline', 'reduce_deadline'],
        },
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    await user.click(await screen.findByRole('button', { name: '撤销交卷并恢复原卷' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]).toMatchObject({ action: 'undo_hand_in', expectedRoundNo: 1 });
    expect(postedBodies[0]?.extendMinutes).toBeUndefined();
  });

  it('triggers controlled refresh when externalControlVersion advances past current snapshot version (cross-surface sync)', async () => {
    let getCalls = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      getCalls += 1;
      if (getCalls === 1) return jsonRes(makeSnapshot({ controlVersion: 2, paused: false }));
      return jsonRes(makeSnapshot({ controlVersion: 4, paused: true, allowedActions: ['resume', 'extend_deadline'] }));
    }));

    const view = render(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
        externalControlVersion={2}
      />,
    );

    expect(await screen.findByText('v2')).toBeVisible();
    expect(getCalls).toBe(1);

    // Same or older externalControlVersion does NOT trigger unnecessary reload
    view.rerender(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
        externalControlVersion={1}
      />,
    );
    expect(getCalls).toBe(1);

    // Strictly newer externalControlVersion triggers controlled refresh and updates to v4
    view.rerender(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
        externalControlVersion={4}
      />,
    );
    expect(await screen.findByText('v4')).toBeVisible();
    expect(screen.getByText('已暂停')).toBeVisible();
    expect(getCalls).toBe(2);
  });

  it('preserves exact baseDeadline seconds and milliseconds when reducing deadline to D0 (P1 #113 / A33)', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];
    const exactD0 = '2026-12-25T03:05:27.456Z'; // 11:05:27.456 CST
    const extendedD = '2026-12-25T03:25:27.456Z'; // 11:25:27.456 CST
    const personalLimitSnap = makeSnapshot({
      timeSnapshot: {
        serverNow: '2026-12-25T02:10:00.000Z', // 10:10:00 CST
        contestEndAt: '2026-12-25T04:00:00.000Z',
        postExamBufferMs: 1_800_000,
        contestBufferEndAt: '2026-12-25T04:30:00.000Z',
        baseDeadline: exactD0,
        effectiveDeadline: extendedD,
        browserUnlockAt: '2026-12-25T04:30:00.000Z',
        remainingMs: 4_527_456,
      },
      allowedActions: ['pause', 'extend_deadline', 'reduce_deadline'],
    });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(personalLimitSnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'reduce_deadline',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:12:00.000Z',
          controlVersion: 3,
          entryStage: 'answering',
          paused: false,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: {
            ...personalLimitSnap.timeSnapshot,
            effectiveDeadline: exactD0,
          },
          allowedActions: ['pause', 'extend_deadline'],
        },
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    const targetInput = await screen.findByLabelText('目标截止时间');
    expect(targetInput).toHaveAttribute('step', '1');
    expect((targetInput as HTMLInputElement).value).toMatch(/^2026-12-25T11:05:27(?:\.000)?$/);

    // 1 second earlier than D0 must still be rejected
    await user.clear(targetInput);
    await user.type(targetInput, '2026-12-25T11:05:26');
    await user.click(screen.getByRole('button', { name: '调减截止时间' }));
    expect(await screen.findByText(/不能早于本轮原始截止时间/)).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();

    // Clicking 「填入原始截止」 restores exact D0 (including .456ms) and succeeds!
    await user.click(screen.getByRole('button', { name: '填入原始截止' }));
    expect((targetInput as HTMLInputElement).value).toMatch(/^2026-12-25T11:05:27(?:\.000)?$/);
    await user.click(screen.getByRole('button', { name: '调减截止时间' }));

    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '确认调减' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]?.targetDeadline).toBe(exactD0);
  });

  it('does not mislabel vigilSync=null as web-only / not_required and preserves existing vigilSync when action omits it (P1 #113)', async () => {
    const user = userEvent.setup();
    const initialNullSyncSnap = makeSnapshot({
      controlVersion: 0,
      vigilSync: null,
      recentOps: [],
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonRes(initialNullSyncSnap)));

    const { unmount } = render(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
      />,
    );

    expect(await screen.findByText('尚未触发同步')).toBeVisible();
    expect(screen.queryByText(/无需监考同步/)).toBeNull();
    expect(screen.queryByText(/普通网页作答/)).toBeNull();
    expect(screen.queryByText(/本场未启用机房监考同步/)).toBeNull();
    unmount();

    // When action response omits vigilSync (undefined), preserve existing vigilSync record
    const existingSyncSnap = makeSnapshot({
      controlVersion: 2,
      vigilSync: {
        syncStatus: 'failed',
        stage: 'vigil_sync_failed',
        expectedControlVersion: 2,
        sessionId: 'sess-locked-1',
        machineId: 'machine-a1',
        clientConfirmed: false,
        deliveryState: null,
        conflictDetail: null,
        errorReason: 'vigil_offline',
        httpStatus: 503,
        updatedAt: '2026-12-25T02:10:00.000Z',
      },
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(existingSyncSnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'pause',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:11:00.000Z',
          controlVersion: 3,
          idempotentReplay: true,
          entryStage: 'answering',
          paused: true,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: existingSyncSnap.timeSnapshot,
          allowedActions: ['resume', 'extend_deadline'],
        },
        // intentionally omit vigilSync
      });
    }));

    render(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
      />,
    );

    expect(await screen.findByText('监考同步失败')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '暂停作答' }));
    expect(await screen.findByText('v3')).toBeVisible();
    // Preserved previous vigilSync instead of overwriting with null
    expect(screen.getByText('监考同步失败')).toBeVisible();
    expect(screen.queryByText(/普通网页作答/)).toBeNull();
  });

  it('rejects team and draft contests inside StudentAnswerControlPanel without issuing GET /exam-control (P2 #113)', () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="acm"
        participationMode="team"
        setPublication="published"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );
    expect(screen.getByText(/当前活动不支持单人作答控制/)).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        participationMode="individual"
        setPublication="draft"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );
    expect(screen.getByText(/当前活动不支持单人作答控制/)).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders single-machine network lock status, unsupported old client, and oldEndpointReleasePending in Chinese (LINK.3)', async () => {
    const snap = makeSnapshot({
      networkWait: {
        waiting: false,
        reason: 'none',
        obscurePaper: false,
        confirmedLockUntil: '2026-12-25T03:30:00.000Z',
        endpointId: 'ep-18',
        oldEndpointReleasePending: true,
      },
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonRes(snap)));

    const { rerender } = render(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
        expectedSessionId="sess-locked-1"
        readonlyHint={{
          networkWindowStatus: 'applied',
          networkClientConfirmed: true,
          networkConfirmedLockUntil: '2026-12-25T03:30:00.000Z',
          networkDesiredLockUntil: '2026-12-25T03:30:00.000Z',
          oldEndpointReleasePending: true,
        }}
      />,
    );

    expect(await screen.findByText('本机网络锁已生效')).toBeVisible();
    expect(screen.getByText(/旧机当前离线/)).toBeVisible();

    rerender(
      <StudentAnswerControlPanel
        surface="vigil"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers={false}
        readonlyHint={{
          networkWindowStatus: 'capability_not_supported',
          networkClientConfirmed: false,
          networkFailureReason: 'capability_not_supported',
        }}
      />,
    );

    expect(screen.getByText('旧客户端不支持')).toBeVisible();
    expect(screen.queryByText('capability_not_supported')).toBeNull();
  });

  it('rejects mismatched or missing target uid in applyActionResponseToSnapshot (UI-02)', () => {
    const snapB = makeSnapshot({ uid: 102, controlVersion: 0, paused: false });
    const responseForA: ExamControlActionResponse = {
      ok: true,
      result: {
        ok: true,
        action: 'pause',
        operationId: 'ec-for-a',
        appliedAt: '2026-12-25T02:12:00.000Z',
        controlVersion: 1,
        entryStage: 'answering',
        paused: true,
        roundNo: 1,
        closeReason: null,
        timeSnapshot: snapB.timeSnapshot,
        allowedActions: ['resume'],
      },
    };
    const applyFn = applyActionResponseToSnapshot as (
      current: StudentControlSnapshot | null,
      response: ExamControlActionResponse,
      actorUid?: number | null,
      requestTargetUid?: number | null,
    ) => StudentControlSnapshot | null;

    // Request was sent for student A (101) while current snapshot is student B (102) -> MUST reject!
    expect(applyFn(snapB, responseForA, 10, 101)).toBeNull();
    // Missing requestTargetUid and missing response targetUid -> fail closed!
    expect(applyFn(snapB, responseForA, 10)).toBeNull();
    // Matching targetUid applies cleanly
    const applied = applyFn(snapB, responseForA, 10, 102);
    expect(applied).not.toBeNull();
    expect(applied?.uid).toBe(102);
    expect(applied?.paused).toBe(true);
    expect(applied?.controlVersion).toBe(1);
  });

  it('isolates in-flight command response, submitting lock, and pendingRetry when switching students mid-flight (UI-02)', async () => {
    const user = userEvent.setup();
    const studentA = { ...DEFAULT_STUDENT, uid: 101, name: '考生甲', studentId: '20260101' };
    const studentB = { ...DEFAULT_STUDENT, uid: 102, name: '考生乙', studentId: '20260102' };
    const snapA = makeSnapshot({ uid: 101, controlVersion: 0, paused: false, allowedActions: ['pause'] });
    const snapB = makeSnapshot({ uid: 102, controlVersion: 0, paused: false, allowedActions: ['pause'] });

    let resolvePostA!: (res: Response) => void;
    let rejectPostANetwork!: (err: unknown) => void;
    let postACalls = 0;
    const postedByUid: Array<{ targetUid: number; operationId: string }> = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        if (url.endsWith('/101')) return jsonRes(snapA);
        if (url.endsWith('/102')) return jsonRes(snapB);
        throw new Error(`unexpected GET ${url}`);
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const targetUid = Number(body.targetUid);
      postedByUid.push({ targetUid, operationId: String(body.operationId) });
      if (targetUid === 101) {
        postACalls += 1;
        if (postACalls === 1) {
          return new Promise<Response>((resolve) => {
            resolvePostA = resolve;
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          rejectPostANetwork = reject;
        });
      }
      return jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'pause',
          operationId: body.operationId,
          appliedAt: '2026-12-25T02:13:00.000Z',
          controlVersion: 1,
          entryStage: 'answering',
          paused: true,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: snapB.timeSnapshot,
          allowedActions: ['resume'],
        },
      });
    }));

    const onStateSynced = vi.fn();
    const view = render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        actorUid={10}
        student={studentA}
        canManageExamAnswers
        onStateSynced={onStateSynced}
      />,
    );

    expect(await screen.findByText('考生甲')).toBeVisible();
    expect(await screen.findByText('v0')).toBeVisible();

    // Start pause on student A (stays in-flight)
    await user.click(screen.getByRole('button', { name: '暂停作答' }));
    await waitFor(() => expect(postedByUid).toHaveLength(1));

    // Switch to student B while student A's POST is still in-flight
    view.rerender(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        actorUid={10}
        student={studentB}
        canManageExamAnswers
        onStateSynced={onStateSynced}
      />,
    );

    expect(await screen.findByText('考生乙')).toBeVisible();
    // Student B's pause button MUST NOT be stuck disabled from student A's in-flight command!
    const pauseBtnB = await screen.findByRole('button', { name: '暂停作答' });
    expect(pauseBtnB).toBeEnabled();

    // Now resolve student A's stale POST (v1, paused=true) -> MUST be discarded, NOT pollute student B!
    await act(async () => {
      resolvePostA(jsonRes({
        ok: true,
        result: {
          ok: true,
          action: 'pause',
          operationId: postedByUid[0]!.operationId,
          appliedAt: '2026-12-25T02:12:00.000Z',
          controlVersion: 1,
          entryStage: 'answering',
          paused: true,
          roundNo: 1,
          closeReason: null,
          timeSnapshot: snapA.timeSnapshot,
          allowedActions: ['resume'],
        },
      }));
      await Promise.resolve();
    });

    expect(screen.getByText('v0')).toBeVisible();
    expect(screen.queryByText('已暂停')).toBeNull();
    expect(onStateSynced).not.toHaveBeenCalled();

    // Now switch back to A, start a 2nd in-flight POST that will fail with network_unknown, switch to B
    view.rerender(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        actorUid={10}
        student={studentA}
        canManageExamAnswers
        onStateSynced={onStateSynced}
      />,
    );
    await screen.findByText('考生甲');
    await user.click(await screen.findByRole('button', { name: '暂停作答' }));
    await waitFor(() => expect(postedByUid).toHaveLength(2));

    view.rerender(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        actorUid={10}
        student={studentB}
        canManageExamAnswers
        onStateSynced={onStateSynced}
      />,
    );
    await screen.findByText('考生乙');

    await act(async () => {
      rejectPostANetwork(new TypeError('Failed to fetch'));
      await Promise.resolve();
    });

    // Student B MUST NOT receive student A's pendingRetry banner or operationId!
    expect(screen.queryByRole('button', { name: /按原操作重试/ })).toBeNull();
    expect(screen.queryByText(/网络请求未能确认结果/)).toBeNull();
  });

  it('advances server clock with elapsed time for undoRequiresExtension and reduce_deadline validation (UI-10)', async () => {
    vi.useFakeTimers();
    try {
      const fetchTimeIso = '2026-12-25T02:00:00.000Z'; // 10:00:00 CST
      const deadlineIso = '2026-12-25T02:02:00.000Z'; // 10:02:00 CST
      vi.setSystemTime(Date.parse(fetchTimeIso));

      // Part 1: undo_hand_in becomes expired after drawer sits open 3 minutes
      const handInSnap = makeSnapshot({
        entryStage: 'finished',
        roundNo: 1,
        roundState: 'closed',
        closeReason: 'student_hand_in',
        timeSnapshot: {
          serverNow: fetchTimeIso,
          contestEndAt: deadlineIso,
          postExamBufferMs: 1_800_000,
          contestBufferEndAt: '2026-12-25T02:32:00.000Z',
          baseDeadline: deadlineIso,
          effectiveDeadline: deadlineIso,
          browserUnlockAt: '2026-12-25T02:32:00.000Z',
          remainingMs: 120_000,
        },
        allowedActions: ['undo_hand_in'],
      });
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonRes(handInSnap)));

      const { unmount } = render(
        <StudentAnswerControlPanel
          surface="workbench"
          contestId={CONTEST_ID}
          contestType="exam"
          student={DEFAULT_STUDENT}
          canManageExamAnswers
        />,
      );

      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      // At 10:00:00 (< 10:02:00), direct undo without extension is shown
      expect(screen.getByRole('button', { name: '撤销交卷并恢复原卷' })).toBeVisible();

      // Advance 3 minutes -> live server clock is now 10:03:00 (> 10:02:00)
      await act(async () => {
        vi.advanceTimersByTime(180_000);
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      // Must switch to requiring extension minutes instead of stale direct undo!
      expect(screen.queryByRole('button', { name: '撤销交卷并恢复原卷' })).toBeNull();
      expect(screen.getByRole('button', { name: /撤销交卷并延时/ })).toBeVisible();
      unmount();

      // Part 2: reduce_deadline rejects target earlier than live server clock even if > frozen serverNow
      vi.setSystemTime(Date.parse(fetchTimeIso));
      const reduceSnap = makeSnapshot({
        entryStage: 'answering',
        roundNo: 1,
        roundState: 'open',
        closeReason: null,
        timeSnapshot: {
          serverNow: fetchTimeIso, // 10:00:00 CST
          contestEndAt: '2026-12-25T02:00:30.000Z', // 10:00:30 CST
          postExamBufferMs: 1_800_000,
          contestBufferEndAt: '2026-12-25T02:30:30.000Z',
          baseDeadline: '2026-12-25T02:00:30.000Z', // 10:00:30 CST
          effectiveDeadline: '2026-12-25T02:10:00.000Z', // 10:10:00 CST
          browserUnlockAt: '2026-12-25T02:40:00.000Z',
          remainingMs: 600_000,
        },
        allowedActions: ['reduce_deadline'],
      });
      const posted: unknown[] = [];
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(reduceSnap);
        posted.push(init?.body);
        return jsonRes({ ok: true });
      }));

      render(
        <StudentAnswerControlPanel
          surface="workbench"
          contestId={CONTEST_ID}
          contestType="exam"
          student={DEFAULT_STUDENT}
          canManageExamAnswers
        />,
      );
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      // Sit idle for 3 minutes -> live server clock is now 10:03:00 CST
      await act(async () => {
        vi.advanceTimersByTime(180_000);
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      // Enter 10:01:00 CST (between D0=10:00:30 and D=10:10:00, > frozen 10:00:00, but < live 10:03:00!)
      const input = screen.getByLabelText('目标截止时间');
      fireEvent.change(input, { target: { value: '2026-12-25T10:01:00' } });
      fireEvent.click(screen.getByRole('button', { name: '调减截止时间' }));

      // Must reject client-side and NOT open confirmation dialog or POST
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByText(/调减后的截止时间必须晚于当前时间/)).toBeVisible();
      expect(posted).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports reduce_deadline confirmation and atomic resume+extend while paused during supplement_answering', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];
    const supplementPausedSnap = makeSnapshot({
      entryStage: 'supplement_answering',
      roundNo: 1,
      roundState: 'closed',
      closeReason: 'student_hand_in',
      paused: true,
      pausedAt: '2026-12-25T02:08:00.000Z',
      pausedBy: 10,
      controlVersion: 4,
      allowedActions: ['resume', 'extend_deadline', 'reduce_deadline'],
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET') return jsonRes(supplementPausedSnap);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postedBodies.push(body);
      return jsonRes({ ok: true, result: { ...supplementPausedSnap, controlVersion: 5 } });
    }));

    render(
      <StudentAnswerControlPanel
        surface="workbench"
        contestId={CONTEST_ID}
        contestType="exam"
        student={DEFAULT_STUDENT}
        canManageExamAnswers
      />,
    );

    expect(await screen.findByText('恢复并同时延长截止时间（单次原子操作）')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '恢复并延时 15 分钟' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]).toMatchObject({
      targetUid: STUDENT_UID,
      action: 'resume',
      extendMinutes: 15,
      expectedControlVersion: 4,
      expectedRoundNo: 1,
    });

    const input = screen.getByLabelText('目标截止时间');
    fireEvent.change(input, { target: { value: '2026-12-25T11:15:00' } });
    await user.click(screen.getByRole('button', { name: '调减截止时间' }));

    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /确认调减/ }));
    await waitFor(() => expect(postedBodies).toHaveLength(2));
    expect(postedBodies[1]).toMatchObject({
      targetUid: STUDENT_UID,
      action: 'reduce_deadline',
      expectedControlVersion: 4,
      expectedRoundNo: 1,
    });
  });
});
