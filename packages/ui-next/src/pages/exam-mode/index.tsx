/**
 * /exam-mode index — exam selector inside the standalone exam shell.
 *
 * Students with multiple eligible exams choose here. Clicking an eligible exam calls `POST /api/exam-mode/select`
 * to bind/switch the active Vigil + OJ client session, supporting:
 *  - `bound`: redirects straight into the exam workspace/paper
 *  - `pending_approval`: displays waiting UI and polls `GET /api/exam-mode/select-status`
 *  - `takeover_required`: opens confirmation dialog and retries with `takeoverSessionId`
 *  - `rejected` / errors: renders actionable Chinese error feedback
 *
 * Boundary times (`entryReadyAt`, `beginAt`, `max(endAt, personalEndAt)`) are
 * scheduled via `scheduleClockTarget` so waiting students automatically refresh
 * the moment an exam opens or closes.
 */
import { formatDuration, isRecord } from '@hydrooj/common';
import { Calendar, ChevronRight, Clock, Hourglass, Lock, Shield, Swords } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EXAM_SELECT_FALLBACK_ERROR,
  ExamHomeShell,
  formatExamSelectErrorMessage,
  resolveSafeExamRedirect,
} from '@/components/layout/exam-shell';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DateTime } from '@/components/ui/datetime';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel } from '@/components/ui/panel';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { useVigilPage } from '@/lib/vigil-page';
import { fetchHydroResponse, formatHydroErrorResponse } from '@/lib/error-presenter';
import { scheduleClockTarget, useExamClock } from '@/lib/exam-server-clock';

export { formatExamSelectErrorMessage as formatSelectErrorMessage };

export interface ExamCardData {
  _id: string;
  docId: string;
  title: string;
  rule?: string;
  entryMode?: 'open' | 'client_required';
  beginAt: string;
  endAt: string;
  personalEndAt?: string | null;
  entryReadyAt?: string | null;
  approvalMode?: 'strict' | 'auto';
  lockdownMode: boolean;
  networkLockdownMode: boolean;
  pids: number[];
  attended: boolean;
  isClientFinished: boolean;
  inWindow: boolean;
  entryReady: boolean;
  isCurrentBound: boolean;
}

export interface ExamHomePageData {
  exams: ExamCardData[];
  isAdmin: boolean;
  hasClientSession: boolean;
  currentContestId: string | null;
  user: { name: string; studentId?: string; realName?: string };
}

type ExamCardPhase = 'current' | 'continuing' | 'live' | 'waiting_room' | 'upcoming' | 'finished';

interface ResolvedExamState {
  phase: ExamCardPhase;
  effectiveEndAt: string;
  hasPersonalExtension: boolean;
  canStudentEnter: boolean;
  inWaitingRoom: boolean;
  finishedByHandIn: boolean;
}

interface PendingApprovalState {
  tid: string;
  examTitle: string;
  requestId: string;
  message: string | null;
  pollError: string | null;
}

interface TakeoverPromptState {
  tid: string;
  title: string;
  takeoverSessionId: string;
  previousMachineId: string | null;
  message: string | null;
}

const APPROVAL_POLL_INTERVAL_MS = 2500;
const STATUS_FALLBACK_ERROR = '查询审批状态失败，请重新点击进入考试。';
const CJK_RE = /[\u4E00-\u9FFF]/;

const RULE_LABEL: Record<string, string> = {
  exam: '考试',
  acm: 'XCPC',
  oi: 'OI',
  ioi: 'IOI',
  strictioi: 'IOI Strict',
  ledo: 'Ledo',
  homework: '作业',
};

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveEffectiveEnd(exam: ExamCardData): {
  effectiveEndAt: string;
  effectiveEndMs: number | null;
  hasPersonalExtension: boolean;
} {
  const endMs = parseTimestamp(exam.endAt);
  const personalEndMs = parseTimestamp(exam.personalEndAt);
  if (personalEndMs !== null && (endMs === null || personalEndMs > endMs)) {
    return {
      effectiveEndAt: exam.personalEndAt ?? exam.endAt,
      effectiveEndMs: personalEndMs,
      hasPersonalExtension: endMs !== null && personalEndMs > endMs,
    };
  }
  return {
    effectiveEndAt: exam.endAt,
    effectiveEndMs: endMs,
    hasPersonalExtension: false,
  };
}

function readInitialPendingApproval(exams: readonly ExamCardData[]): PendingApprovalState | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const requestId = readNonEmptyString(params.get('pendingRequestId'));
  const tid = readNonEmptyString(params.get('pendingTid'));
  if (!requestId || !tid) return null;
  const matched = exams.find((item) => item.docId === tid || item._id === tid);
  return {
    tid,
    examTitle: matched?.title || '目标考试',
    requestId,
    message: null,
    pollError: null,
  };
}

export function parseExamHomeData(raw: unknown): ExamHomePageData {
  if (!isRecord(raw)) {
    return {
      exams: [],
      isAdmin: false,
      hasClientSession: false,
      currentContestId: null,
      user: { name: '' },
    };
  }
  const currentContestId = readNonEmptyString(raw.currentContestId);
  const rawExams = Array.isArray(raw.exams)
    ? raw.exams
    : Array.isArray(raw.contests)
      ? raw.contests
      : [];
  const exams: ExamCardData[] = [];
  for (const item of rawExams) {
    if (!isRecord(item)) continue;
    const id = typeof item._id === 'string' ? item._id.trim() : String(item._id ?? '').trim();
    const docId = readNonEmptyString(item.docId) ?? id;
    if (!docId) continue;
    const title = typeof item.title === 'string' ? item.title : '';
    const beginAt = typeof item.beginAt === 'string' ? item.beginAt : '';
    const endAt = typeof item.endAt === 'string' ? item.endAt : '';
    const personalEndAt = readNonEmptyString(item.personalEndAt);
    const entryReadyAt = readNonEmptyString(item.entryReadyAt);
    const rule = readNonEmptyString(item.rule) ?? undefined;
    const entryMode = item.entryMode === 'open' || item.entryMode === 'client_required' ? item.entryMode : undefined;
    const pids = Array.isArray(item.pids)
      ? item.pids.filter((p): p is number => typeof p === 'number' && Number.isFinite(p))
      : [];
    const approvalMode = item.approvalMode === 'strict' || item.approvalMode === 'auto' ? item.approvalMode : undefined;
    const isCurrentBound =
      item.isCurrentBound === true
      || (currentContestId !== null && (docId === currentContestId || id === currentContestId));
    exams.push({
      _id: id || docId,
      docId,
      title,
      ...(rule ? { rule } : {}),
      ...(entryMode ? { entryMode } : {}),
      beginAt,
      endAt,
      personalEndAt,
      entryReadyAt,
      approvalMode,
      lockdownMode: item.lockdownMode === true,
      networkLockdownMode: item.networkLockdownMode === true,
      pids,
      attended: item.attended === true,
      isClientFinished: item.isClientFinished === true,
      inWindow: item.inWindow === true,
      entryReady: item.entryReady === true,
      isCurrentBound,
    });
  }
  const rawUser = isRecord(raw.user) ? raw.user : {};
  return {
    exams,
    isAdmin: raw.isAdmin === true,
    hasClientSession: raw.hasClientSession === true,
    currentContestId,
    user: {
      name: typeof rawUser.name === 'string' ? rawUser.name : '',
      ...(typeof rawUser.studentId === 'string' ? { studentId: rawUser.studentId } : {}),
      ...(typeof rawUser.realName === 'string' ? { realName: rawUser.realName } : {}),
    },
  };
}

export function nextExamHomeBoundaryMs(exams: readonly ExamCardData[], now: number): number | null {
  let earliest: number | null = null;
  const considerMs = (ms: number | null) => {
    if (ms === null || ms <= now) return;
    if (earliest === null || ms < earliest) earliest = ms;
  };
  for (const exam of exams) {
    if (exam.isClientFinished) continue;
    if (!exam.entryReady && !exam.inWindow) {
      considerMs(parseTimestamp(exam.entryReadyAt));
    }
    considerMs(parseTimestamp(exam.beginAt));
    considerMs(resolveEffectiveEnd(exam).effectiveEndMs);
  }
  return earliest;
}

function resolveExamState(exam: ExamCardData, now: number, initialNow: number): ResolvedExamState {
  const beginMs = parseTimestamp(exam.beginAt);
  const { effectiveEndAt, effectiveEndMs: endMs, hasPersonalExtension } = resolveEffectiveEnd(exam);
  const entryReadyMs = parseTimestamp(exam.entryReadyAt);

  const crossedEnd = endMs !== null && endMs > initialNow && now >= endMs;
  const crossedBegin = beginMs !== null && beginMs > initialNow && now >= beginMs;
  const crossedEntryReady = entryReadyMs !== null && entryReadyMs > initialNow && now >= entryReadyMs;

  const endedByTime = crossedEnd || (!exam.inWindow && !exam.entryReady && endMs !== null && now >= endMs);
  if (exam.isClientFinished || endedByTime) {
    return {
      phase: 'finished',
      effectiveEndAt,
      hasPersonalExtension,
      canStudentEnter: false,
      inWaitingRoom: false,
      finishedByHandIn: exam.isClientFinished,
    };
  }

  const liveNow = (exam.inWindow || crossedBegin) && !crossedEnd;
  const waitingNow = !liveNow && (exam.entryReady || crossedEntryReady);

  if (exam.isCurrentBound) {
    return {
      phase: 'current',
      effectiveEndAt,
      hasPersonalExtension,
      canStudentEnter: true,
      inWaitingRoom: waitingNow || (!liveNow && beginMs !== null && now < beginMs),
      finishedByHandIn: false,
    };
  }
  if (liveNow) {
    return {
      phase: exam.attended ? 'continuing' : 'live',
      effectiveEndAt,
      hasPersonalExtension,
      canStudentEnter: true,
      inWaitingRoom: false,
      finishedByHandIn: false,
    };
  }
  if (waitingNow) {
    return {
      phase: 'waiting_room',
      effectiveEndAt,
      hasPersonalExtension,
      canStudentEnter: true,
      inWaitingRoom: true,
      finishedByHandIn: false,
    };
  }
  return {
    phase: 'upcoming',
    effectiveEndAt,
    hasPersonalExtension,
    canStudentEnter: false,
    inWaitingRoom: false,
    finishedByHandIn: false,
  };
}

function parseJsonBody(rawText: string): unknown {
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return null;
  }
}

export function ExamModeHomePage() {
  const bs = useBootstrap();
  useVigilPage(bs.page.data, bs.domain.id, bs.user.id, '');
  const clock = useExamClock(bs.generatedAt);
  const data = useMemo(() => parseExamHomeData(bs.page.data), [bs.page.data]);
  const initialNowRef = useRef<number | null>(null);
  if (initialNowRef.current === null) {
    initialNowRef.current = clock.now();
  }
  const [clockNow, setClockNow] = useState(() => initialNowRef.current ?? clock.now());
  const [selectingTid, setSelectingTid] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalState | null>(
    () => readInitialPendingApproval(data.exams),
  );
  const [takeoverPrompt, setTakeoverPrompt] = useState<TakeoverPromptState | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const busyForReloadRef = useRef(false);
  busyForReloadRef.current = selectingTid !== null || pendingApproval !== null || takeoverPrompt !== null;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (!params.has('pendingRequestId') && !params.has('pendingTid')) return;
    params.delete('pendingRequestId');
    params.delete('pendingTid');
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
    try {
      window.history.replaceState(null, '', nextUrl);
    } catch {
      // Ignore synthetic location origins in tests.
    }
  }, []);

  const isAdminPreview = data.isAdmin && !data.hasClientSession;

  const nextBoundaryMs = useMemo(
    () => nextExamHomeBoundaryMs(data.exams, clockNow),
    [data.exams, clockNow],
  );

  useEffect(() => {
    if (nextBoundaryMs === null) return undefined;
    return scheduleClockTarget(clock, nextBoundaryMs, () => {
      setClockNow(clock.now());
      if (!busyForReloadRef.current) {
        window.location.reload();
      }
    });
  }, [clock, nextBoundaryMs]);

  const submitSelect = useCallback(async (target: { tid: string; title: string }, takeoverSessionId?: string) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSelectingTid(target.tid);
    setErrorMessage(null);

    let navigating = false;
    try {
      const payloadBody: Record<string, string> = { tid: target.tid };
      if (takeoverSessionId) payloadBody.takeoverSessionId = takeoverSessionId;

      const response = await fetchHydroResponse(
        domainPath('/api/exam-mode/select'),
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(payloadBody),
        },
        EXAM_SELECT_FALLBACK_ERROR,
      );
      const rawText = await response.text();
      const parsed = parseJsonBody(rawText);
      const record = isRecord(parsed) ? parsed : null;
      const status = record ? readNonEmptyString(record.status) : null;

      if (status === 'bound') {
        navigating = true;
        setTakeoverPrompt(null);
        setPendingApproval(null);
        const targetUrl = resolveSafeExamRedirect(record?.redirect, `/exam-mode/${target.tid}`);
        window.location.assign(targetUrl);
        return;
      }

      if (status === 'pending_approval') {
        const requestId = readNonEmptyString(record?.requestId);
        setTakeoverPrompt(null);
        if (!requestId) {
          setErrorMessage('审批请求编号缺失，请重试或联系监考教师。');
          return;
        }
        setPendingApproval({
          tid: target.tid,
          examTitle: target.title || '目标考试',
          requestId,
          message: readNonEmptyString(record?.message),
          pollError: null,
        });
        return;
      }

      if (status === 'takeover_required') {
        const nextTakeoverId = readNonEmptyString(record?.takeoverSessionId);
        if (!nextTakeoverId) {
          setErrorMessage('缺少原会话信息，无法确认接管，请联系监考教师。');
          return;
        }
        setPendingApproval(null);
        setTakeoverPrompt({
          tid: target.tid,
          title: target.title || '目标考试',
          takeoverSessionId: nextTakeoverId,
          previousMachineId: readNonEmptyString(record?.previousMachineId),
          message: readNonEmptyString(record?.message),
        });
        return;
      }

      if (status === 'rejected') {
        setTakeoverPrompt(null);
        setErrorMessage(formatExamSelectErrorMessage(record?.reason, record?.message, record?.waitUntil));
        return;
      }

      setTakeoverPrompt(null);
      if (!response.ok) {
        if (record && (record.reason !== undefined || record.message !== undefined)) {
          setErrorMessage(formatExamSelectErrorMessage(record.reason, record.message, record.waitUntil));
        } else {
          setErrorMessage(formatHydroErrorResponse(rawText, response.status, EXAM_SELECT_FALLBACK_ERROR));
        }
        return;
      }
      setErrorMessage('选场响应异常，请刷新页面后重试。');
    } catch (error) {
      setTakeoverPrompt(null);
      const fallback = error instanceof Error && CJK_RE.test(error.message) ? error.message : EXAM_SELECT_FALLBACK_ERROR;
      setErrorMessage(fallback);
    } finally {
      if (!navigating) {
        inFlightRef.current = false;
        setSelectingTid(null);
      }
    }
  }, []);

  const approvalRequestId = pendingApproval?.requestId ?? null;
  const approvalTid = pendingApproval?.tid ?? null;
  const approvalExamTitle = pendingApproval?.examTitle ?? '';
  const examsRef = useRef(data.exams);
  examsRef.current = data.exams;

  useEffect(() => {
    if (!approvalRequestId || !approvalTid) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let activeController: AbortController | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        timer = null;
        void pollOnce();
      }, APPROVAL_POLL_INTERVAL_MS);
    };

    const pollOnce = async () => {
      if (cancelled) return;
      const controller = new AbortController();
      activeController = controller;
      try {
        const url = domainPath(`/api/exam-mode/select-status?requestId=${encodeURIComponent(approvalRequestId)}`);
        const response = await fetchHydroResponse(
          url,
          {
            method: 'GET',
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
            cache: 'no-store',
            signal: controller.signal,
          },
          STATUS_FALLBACK_ERROR,
        );
        if (cancelled) return;

        const rawText = await response.text();
        if (cancelled) return;
        const parsed = parseJsonBody(rawText);
        const record = isRecord(parsed) ? parsed : null;
        const status = record ? readNonEmptyString(record.status) : null;
        const reason = record ? readNonEmptyString(record.reason) : null;

        if (status === 'bound') {
          cancelled = true;
          inFlightRef.current = true;
          setSelectingTid(approvalTid);
          setPendingApproval(null);
          const targetUrl = resolveSafeExamRedirect(record?.redirect, `/exam-mode/${approvalTid}`);
          window.location.assign(targetUrl);
          return;
        }

        if (status === 'pending_approval') {
          setPendingApproval((prev) => (prev && prev.requestId === approvalRequestId ? { ...prev, pollError: null } : prev));
          scheduleNext();
          return;
        }

        if (status === 'takeover_required') {
          const nextTakeoverId = readNonEmptyString(record?.takeoverSessionId);
          setPendingApproval(null);
          if (!nextTakeoverId) {
            setErrorMessage('缺少原会话信息，无法确认接管，请联系监考教师。');
            return;
          }
          const matchedExam = examsRef.current.find((item) => item.docId === approvalTid);
          setTakeoverPrompt({
            tid: approvalTid,
            title: matchedExam?.title || approvalExamTitle || '目标考试',
            takeoverSessionId: nextTakeoverId,
            previousMachineId: readNonEmptyString(record?.previousMachineId),
            message: readNonEmptyString(record?.message),
          });
          return;
        }

        // Retry transient 5xx / Vigil upstream blips before treating `status === 'rejected'` as terminal.
        if (response.status >= 500 && (!reason || reason === 'vigil_unavailable')) {
          setPendingApproval((prev) => (
            prev && prev.requestId === approvalRequestId
              ? { ...prev, pollError: '监考服务暂时繁忙，正在自动重试查询审批状态…' }
              : prev
          ));
          scheduleNext();
          return;
        }

        if (status === 'rejected') {
          setPendingApproval(null);
          setErrorMessage(formatExamSelectErrorMessage(reason, record?.message, record?.waitUntil));
          return;
        }

        setPendingApproval(null);
        if (!response.ok) {
          if (record && (reason !== null || record.message !== undefined)) {
            setErrorMessage(formatExamSelectErrorMessage(reason, record.message, record.waitUntil));
          } else {
            setErrorMessage(formatHydroErrorResponse(rawText, response.status, STATUS_FALLBACK_ERROR));
          }
          return;
        }
        setErrorMessage(STATUS_FALLBACK_ERROR);
      } catch (error) {
        if (cancelled) return;
        if (error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError') return;
        setPendingApproval((prev) => (
          prev && prev.requestId === approvalRequestId
            ? { ...prev, pollError: '网络波动，正在自动重试查询审批状态…' }
            : prev
        ));
        scheduleNext();
      }
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      activeController?.abort();
    };
  }, [approvalRequestId, approvalTid, approvalExamTitle]);

  const initialNow = initialNowRef.current ?? clockNow;
  const classified = useMemo(() => {
    const active: Array<{ exam: ExamCardData; state: ResolvedExamState }> = [];
    const waiting: Array<{ exam: ExamCardData; state: ResolvedExamState }> = [];
    const upcoming: Array<{ exam: ExamCardData; state: ResolvedExamState }> = [];
    const finished: Array<{ exam: ExamCardData; state: ResolvedExamState }> = [];

    for (const exam of data.exams) {
      const state = resolveExamState(exam, clockNow, initialNow);
      if (state.phase === 'current' || state.phase === 'continuing' || state.phase === 'live') {
        active.push({ exam, state });
      } else if (state.phase === 'waiting_room') {
        waiting.push({ exam, state });
      } else if (state.phase === 'upcoming') {
        upcoming.push({ exam, state });
      } else {
        finished.push({ exam, state });
      }
    }

    const phaseOrder: Record<ExamCardPhase, number> = {
      current: 0,
      continuing: 1,
      live: 2,
      waiting_room: 3,
      upcoming: 4,
      finished: 5,
    };
    const byBeginAsc = (a: { exam: ExamCardData; state: ResolvedExamState }, b: { exam: ExamCardData; state: ResolvedExamState }) => {
      const diff = phaseOrder[a.state.phase] - phaseOrder[b.state.phase];
      if (diff !== 0) return diff;
      const ta = parseTimestamp(a.exam.beginAt) ?? Number.POSITIVE_INFINITY;
      const tb = parseTimestamp(b.exam.beginAt) ?? Number.POSITIVE_INFINITY;
      return ta - tb;
    };
    active.sort(byBeginAsc);
    waiting.sort(byBeginAsc);
    upcoming.sort(byBeginAsc);
    finished.sort((a, b) => {
      const ta = parseTimestamp(a.state.effectiveEndAt) ?? 0;
      const tb = parseTimestamp(b.state.effectiveEndAt) ?? 0;
      return tb - ta;
    });

    return { active, waiting, upcoming, finished };
  }, [data.exams, clockNow, initialNow]);

  const enterableCount = classified.active.length + classified.waiting.length;
  const nextUpcoming = classified.upcoming[0]?.exam;
  const interactionLocked = selectingTid !== null || pendingApproval !== null;

  const handleCardSelect = useCallback((exam: ExamCardData) => {
    void submitSelect({ tid: exam.docId, title: exam.title });
  }, [submitSelect]);

  return (
    <ExamHomeShell>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex min-w-0 items-center gap-2">
              <Swords className="size-5 shrink-0 text-fg-subtle" aria-hidden="true" />
              <h2 className="text-lg font-semibold">考试入口</h2>
            </div>
            <p className="text-sm text-fg-muted">
              {enterableCount > 0 ? `当前有 ${enterableCount} 场考试可进入` : '当前没有正在进行的考试'}
            </p>
          </div>
          {data.user.realName ? (
            <div className="max-w-full min-w-0 text-right text-sm">
              <p className="truncate font-semibold text-fg">{data.user.realName}</p>
              <p className="truncate text-xs text-fg-subtle">{data.user.studentId}</p>
            </div>
          ) : null}
        </div>

        {errorMessage ? (
          <Alert tone="danger" title="无法进入考试" onDismiss={() => setErrorMessage(null)}>
            {errorMessage}
          </Alert>
        ) : null}

        {pendingApproval ? (
          <Alert
            tone="info"
            title={pendingApproval.requestId.startsWith('bind_') ? '正在确认考试设置' : '正在等待监考教师审批'}
            action={(
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setPendingApproval(null)}
              >
                取消等待
              </Button>
            )}
          >
            <div className="space-y-1">
              <p>
                {pendingApproval.requestId.startsWith('bind_')
                  ? `客户端确认「${pendingApproval.examTitle}」的考试设置后将自动进入，请保持当前页面开启。`
                  : `已提交「${pendingApproval.examTitle}」入场申请，审批通过后将自动进入考试，请保持当前页面开启。`}
              </p>
              {pendingApproval.message && CJK_RE.test(pendingApproval.message) ? (
                <p className="text-xs text-fg-subtle">{pendingApproval.message}</p>
              ) : null}
              {pendingApproval.pollError ? (
                <p className="text-xs text-warning-fg">{pendingApproval.pollError}</p>
              ) : null}
            </div>
          </Alert>
        ) : null}

        {enterableCount > 0 ? (
          <div className="space-y-6">
            {classified.active.length > 0 ? (
              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-fg">
                  进行中 <span className="text-xs font-normal text-fg-subtle tabular">({classified.active.length})</span>
                </h3>
                <div className="grid w-full min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {classified.active.map(({ exam, state }) => (
                    <ExamCard
                      key={exam._id}
                      exam={exam}
                      state={state}
                      emphasize={enterableCount === 1 || state.phase === 'current'}
                      isAdminPreview={isAdminPreview}
                      submitting={selectingTid === exam.docId}
                      disabled={interactionLocked}
                      onSelect={handleCardSelect}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {classified.waiting.length > 0 ? (
              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-fg">
                  候考中 <span className="text-xs font-normal text-fg-subtle tabular">({classified.waiting.length})</span>
                </h3>
                <div className="grid w-full min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {classified.waiting.map(({ exam, state }) => (
                    <ExamCard
                      key={exam._id}
                      exam={exam}
                      state={state}
                      emphasize={enterableCount === 1}
                      isAdminPreview={isAdminPreview}
                      submitting={selectingTid === exam.docId}
                      disabled={interactionLocked}
                      onSelect={handleCardSelect}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {classified.upcoming.length > 0 ? (
              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-fg">
                  即将开始 <span className="text-xs font-normal text-fg-subtle tabular">({classified.upcoming.length})</span>
                </h3>
                <div className="grid w-full min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {classified.upcoming.map(({ exam, state }) => (
                    <ExamCard
                      key={exam._id}
                      exam={exam}
                      state={state}
                      isAdminPreview={isAdminPreview}
                      submitting={selectingTid === exam.docId}
                      disabled={interactionLocked}
                      onSelect={handleCardSelect}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        ) : (
          <div className="space-y-6">
            <EmptyWaitingState next={nextUpcoming} />
            {classified.upcoming.length > 1 ? (
              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-fg">
                  后续考试 <span className="text-xs font-normal text-fg-subtle tabular">({classified.upcoming.length - 1})</span>
                </h3>
                <div className="grid w-full min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {classified.upcoming.slice(1).map(({ exam, state }) => (
                    <ExamCard
                      key={exam._id}
                      exam={exam}
                      state={state}
                      isAdminPreview={isAdminPreview}
                      submitting={selectingTid === exam.docId}
                      disabled={interactionLocked}
                      onSelect={handleCardSelect}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        )}

        {classified.finished.length > 0 ? (
          <section className="space-y-3">
            <h3 className="text-sm font-semibold text-fg">
              已结束 <span className="text-xs font-normal text-fg-subtle tabular">({classified.finished.length})</span>
            </h3>
            <div className="grid w-full min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {classified.finished.map(({ exam, state }) => (
                <ExamCard
                  key={exam._id}
                  exam={exam}
                  state={state}
                  isAdminPreview={isAdminPreview}
                  submitting={selectingTid === exam.docId}
                  disabled={interactionLocked}
                  onSelect={handleCardSelect}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>

      <Dialog
        open={takeoverPrompt !== null}
        closeOnOverlayClick={selectingTid === null}
        onOpenChange={(open) => {
          if (!open && selectingTid === null) setTakeoverPrompt(null);
        }}
      >
        <DialogContent size="sm" showCloseButton={selectingTid === null}>
          <DialogHeader>
            <DialogTitle>确认切换至当前机器继续考试</DialogTitle>
            <DialogDescription>
              {takeoverPrompt?.message && CJK_RE.test(takeoverPrompt.message)
                ? takeoverPrompt.message
                : `检测到你在另一台机器${takeoverPrompt?.previousMachineId ? `（${takeoverPrompt.previousMachineId}）` : ''}存在本场考试的活跃会话。确认接管后，原机器上的考试会话将立即失效。`}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-2 text-sm text-fg-muted">
            {takeoverPrompt ? (
              <div className="rounded-md bg-surface-sunken px-3 py-2 text-xs">
                <p className="font-medium text-fg">{takeoverPrompt.title}</p>
                {takeoverPrompt.previousMachineId ? (
                  <p className="mt-1 text-fg-subtle">原登录机器：{takeoverPrompt.previousMachineId}</p>
                ) : null}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={selectingTid !== null}
              onClick={() => setTakeoverPrompt(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="danger"
              loading={takeoverPrompt !== null && selectingTid === takeoverPrompt.tid}
              disabled={selectingTid !== null || takeoverPrompt === null}
              onClick={() => {
                if (takeoverPrompt) {
                  void submitSelect(
                    { tid: takeoverPrompt.tid, title: takeoverPrompt.title },
                    takeoverPrompt.takeoverSessionId,
                  );
                }
              }}
            >
              确认接管并进入
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ExamHomeShell>
  );
}

function EmptyWaitingState({ next }: { next: ExamCardData | undefined }) {
  return (
    <Panel>
      <EmptyState
        compact
        icon={<Hourglass />}
        title="等待考试开始"
        description="当前没有可进入的考试。监考服务正常 — 请保持本机器在线，到点会自动可见。"
      />
      {next ? (
        <div className="mx-auto flex w-fit max-w-full items-center gap-3 rounded-md bg-surface-sunken px-4 py-3 text-sm">
          <Clock className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <div className="min-w-0 text-left">
            <p className="text-xs text-fg-subtle">下一场考试</p>
            <p className="truncate font-medium text-fg">{next.title}</p>
            <p className="text-xs text-fg-subtle">
              <DateTime value={next.beginAt} mode="both" />
            </p>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

function examActionLabel(state: ResolvedExamState, isAdminPreview: boolean): string {
  if (isAdminPreview) {
    return state.phase === 'finished' ? '查看详情' : '进入预览';
  }
  switch (state.phase) {
    case 'current':
      return state.inWaitingRoom ? '返回候考' : '继续考试';
    case 'continuing':
      return '继续考试';
    case 'live':
      return '进入考试';
    case 'waiting_room':
      return '进入候考';
    case 'upcoming':
      return '尚未开放';
    case 'finished':
      return state.finishedByHandIn ? '已交卷' : '已结束';
  }
}

function examEntryVariant(state: ResolvedExamState, emphasize: boolean, isAdminPreview: boolean): 'primary' | 'soft' | 'secondary' {
  if (!state.canStudentEnter && !isAdminPreview) return 'secondary';
  if (state.phase === 'finished' || state.phase === 'upcoming') return 'secondary';
  return emphasize ? 'primary' : 'soft';
}

function ExamCard({
  exam,
  state,
  disabled,
  emphasize,
  isAdminPreview,
  submitting,
  onSelect,
}: {
  exam: ExamCardData;
  state: ResolvedExamState;
  disabled?: boolean;
  emphasize?: boolean;
  isAdminPreview: boolean;
  submitting?: boolean;
  onSelect: (exam: ExamCardData) => void;
}) {
  const label = examActionLabel(state, isAdminPreview);
  const variant = disabled && !submitting ? 'secondary' : examEntryVariant(state, emphasize === true, isAdminPreview);
  const ruleLabel = exam.rule ? RULE_LABEL[exam.rule] || exam.rule : null;

  return (
    <Panel className="w-full min-w-0">
      <div className="min-w-0 space-y-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {state.phase === 'current' ? (
              <>
                <Badge variant="soft" tone="brand" size="sm" dot>
                  当前已进入
                </Badge>
                <Badge variant="soft" tone={state.inWaitingRoom ? 'info' : 'success'} size="sm">
                  {state.inWaitingRoom ? '候考中' : '进行中'}
                </Badge>
              </>
            ) : null}
            {state.phase === 'continuing' ? (
              <>
                <Badge variant="soft" tone="success" size="sm" dot>
                  进行中
                </Badge>
                <Badge variant="soft" tone="info" size="sm">
                  已参加
                </Badge>
              </>
            ) : null}
            {state.phase === 'live' ? (
              <Badge variant="soft" tone="success" size="sm" dot>
                进行中
              </Badge>
            ) : null}
            {state.phase === 'waiting_room' ? (
              <Badge variant="soft" tone="info" size="sm" dot>
                候考中
              </Badge>
            ) : null}
            {state.phase === 'upcoming' ? (
              <Badge variant="soft" tone="neutral" size="sm">
                未开始
              </Badge>
            ) : null}
            {state.phase === 'finished' ? (
              <Badge variant="soft" tone="neutral" size="sm">
                {state.finishedByHandIn ? '已交卷' : '已结束'}
              </Badge>
            ) : null}
            {ruleLabel ? (
              <Badge variant="outline" size="sm" className="font-mono">
                {ruleLabel}
              </Badge>
            ) : null}
          </div>
          <h3 className="line-clamp-2 min-w-0 font-semibold text-fg">{exam.title}</h3>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="outline" size="sm">
              <Calendar className="size-3" aria-hidden="true" />
              {exam.pids.length} 题
            </Badge>
            {exam.lockdownMode ? (
              <Badge variant="outline" size="sm">
                <Lock className="size-3" aria-hidden="true" />
                屏幕锁定
              </Badge>
            ) : null}
            {exam.networkLockdownMode ? (
              <Badge variant="outline" size="sm">
                <Shield className="size-3" aria-hidden="true" />
                网络锁
              </Badge>
            ) : null}
            {exam.approvalMode === 'strict' ? (
              <Badge variant="outline" size="sm">
                人工审核
              </Badge>
            ) : null}
            {state.hasPersonalExtension ? (
              <Badge variant="soft" tone="info" size="sm">
                已延时
              </Badge>
            ) : null}
          </div>
        </div>
        <p className="flex items-center gap-1.5 text-xs text-fg-subtle tabular">
          <Clock className="size-3.5 shrink-0" aria-hidden="true" />
          <DateTime value={exam.beginAt} /> · {formatDuration({ from: exam.beginAt, to: state.effectiveEndAt })}
        </p>
        {isAdminPreview ? (
          <Button asChild className="w-full" variant={variant}>
            <a href={domainPath(`/exam-mode/${exam.docId}`)}>
              {label}
              <ChevronRight aria-hidden="true" />
            </a>
          </Button>
        ) : (
          <Button
            type="button"
            className="w-full"
            variant={variant}
            loading={submitting === true}
            disabled={!state.canStudentEnter || disabled === true}
            onClick={() => onSelect(exam)}
          >
            {label}
            <ChevronRight aria-hidden="true" />
          </Button>
        )}
      </div>
    </Panel>
  );
}
