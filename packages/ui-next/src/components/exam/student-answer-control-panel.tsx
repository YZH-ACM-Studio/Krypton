import {
  computeExtendedDeadline,
  contestSupportsExamAnswerControl,
  validateReducedDeadline,
  type ExamControlAction,
  type TeachType,
} from '@hydrooj/common';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Timer,
} from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/display';
import { toast } from '@/components/ui/toast';
import {
  applyActionResponseToSnapshot,
  createExamControlOperationId,
  describeRecoveryRestrictions,
  describeVigilSync,
  ExamControlRequestError,
  fetchStudentControlSnapshot,
  formatExamControlDateTime,
  formatLocalDateTimeInput,
  resolveReduceTargetDate,
  shouldAcceptControlVersion,
  submitExamControlAction,
  translateCloseReason,
  translateEntryStage,
  translateExamControlAction,
  translateNetworkWaitReason,
  type StudentControlSnapshot,
} from '@/lib/exam-control-api';
import { describeNetworkWindowBadge } from '@/pages/vigil/i18n';

export interface StudentAnswerControlTarget {
  uid: number;
  name: string;
  studentId?: string | null;
  uname?: string | null;
  seatLabel?: string | null;
  classroomName?: string | null;
  machineId?: string | null;
}

export interface StudentAnswerControlReadonlyHint {
  paused?: boolean;
  personalEndAt?: string | null;
  baseEndAt?: string | null;
  controlVersion?: number | null;
  roundNo?: number | null;
  roundCloseReason?: string | null;
  deadlineSyncStatus?: string | null;
  deadlineSyncError?: string | null;
  clientConfirmed?: boolean;
  networkWindowStatus?: string | null;
  networkDesiredLockUntil?: string | null;
  networkConfirmedLockUntil?: string | null;
  networkClientConfirmed?: boolean;
  networkFailureReason?: string | null;
  oldEndpointReleasePending?: boolean;
}

export interface StudentAnswerControlPanelProps {
  surface: 'workbench' | 'vigil';
  contestId: string;
  contestType: TeachType | null;
  contestRule?: string | null;
  contestTitle?: string | null;
  contestDomainId?: string | null;
  contestEndAt?: Date | string | null;
  participationMode?: 'individual' | 'team' | null;
  setPublication?: 'draft' | 'published' | null;
  actorUid?: number | null;
  student: StudentAnswerControlTarget;
  canManageExamAnswers: boolean;
  examControlSupported?: boolean;
  /** Locked Vigil session ID captured when the proctor opens the drawer (A41). */
  expectedSessionId?: string | null;
  /** Set true when the machine/session switched away from the locked target (A41). */
  sessionChanged?: boolean;
  /** External controlVersion signal (e.g. from Vigil WS) triggering controlled refresh. */
  externalControlVersion?: number | null;
  /** Preloaded summary shown while read-only or before full snapshot arrives. */
  readonlyHint?: StudentAnswerControlReadonlyHint;
  onRequestClose?: () => void;
  onStateSynced?: (snapshot: StudentControlSnapshot) => void;
}

interface PendingRetryAction {
  targetKey: string;
  targetUid: number;
  operationId: string;
  action: ExamControlAction;
  expectedControlVersion: number;
  expectedRoundNo: number | null;
  extendMinutes?: number;
  targetDeadline?: string;
  expectedSessionId?: string | null;
  summaryLabel: string;
}

interface ReduceConfirmState {
  targetDate: Date;
  targetIso: string;
}

const PRESET_MINUTES: readonly number[] = [5, 10, 15, 30];
const MAX_TIMEOUT_MS = 2_147_483_647;

function readMonotonicNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    const now = performance.now();
    if (Number.isFinite(now)) return now;
  }
  return Date.now();
}

function computeAdvancingServerNowMs(serverNowIso: string, fetchedMonoMs: number): number {
  const baseMs = Date.parse(serverNowIso);
  if (!Number.isFinite(baseMs)) return Number.NaN;
  const elapsed = readMonotonicNowMs() - fetchedMonoMs;
  return baseMs + (Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0);
}

function parsePositiveIntMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1) return null;
  return num;
}

function formatSeatDisplay(student: StudentAnswerControlTarget): string {
  const seat = student.seatLabel?.trim() || '';
  const room = student.classroomName?.trim() || '';
  if (room && seat) return `${room} · ${seat}`;
  if (seat) return seat;
  if (room) return room;
  return '未排座';
}

function isExtendedDeadline(baseIso: string | null, effectiveIso: string | null): boolean {
  if (!baseIso || !effectiveIso) return false;
  const baseMs = Date.parse(baseIso);
  const effMs = Date.parse(effectiveIso);
  return Number.isFinite(baseMs) && Number.isFinite(effMs) && effMs > baseMs;
}

function entryStageTone(stage: StudentControlSnapshot['entryStage']): BadgeTone {
  switch (stage) {
    case 'answering':
      return 'success';
    case 'entered_not_started':
    case 'supplement_answering':
      return 'info';
    case 'finished':
    case 'not_entered':
    default:
      return 'neutral';
  }
}

function readonlySyncLabel(hint: StudentAnswerControlReadonlyHint | undefined): {
  label: string;
  tone: BadgeTone;
} | null {
  if (!hint?.deadlineSyncStatus || hint.deadlineSyncStatus === 'not_required') return null;
  const confirmed = hint.clientConfirmed === true;
  if (hint.deadlineSyncStatus === 'failed') {
    return { label: '监考同步失败（客户端未确认）', tone: 'danger' };
  }
  if (hint.deadlineSyncStatus === 'pending') {
    return { label: '监考同步等待中（客户端未确认）', tone: 'warning' };
  }
  if (hint.deadlineSyncStatus === 'synced') {
    return confirmed
      ? { label: '监考已同步 · 客户端已确认', tone: 'success' }
      : { label: '监考服务端已同步（客户端未确认）', tone: 'info' };
  }
  return null;
}

export function StudentAnswerControlPanel({
  surface,
  contestId,
  contestType,
  contestRule,
  contestTitle,
  contestDomainId,
  contestEndAt,
  participationMode = null,
  setPublication,
  actorUid = null,
  student,
  canManageExamAnswers,
  examControlSupported,
  expectedSessionId = null,
  sessionChanged = false,
  externalControlVersion = null,
  readonlyHint,
  onRequestClose,
  onStateSynced,
}: StudentAnswerControlPanelProps) {
  const extendInputId = useId();
  const resumeExtendInputId = useId();
  const reduceInputId = useId();
  const reopenInputId = useId();

  const targetKey = `${contestId}:${contestType}:${student.uid}`;
  const activeTargetKeyRef = useRef(targetKey);
  activeTargetKeyRef.current = targetKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [snapshotState, setSnapshotState] = useState<{
    data: StudentControlSnapshot;
    fetchedMonoMs: number;
  } | null>(null);
  const snapshot = snapshotState?.data ?? null;
  const snapshotFetchedMonoMs = snapshotState?.fetchedMonoMs ?? null;
  const snapshotRef = useRef<StudentControlSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const [clockTick, setClockTick] = useState(0);

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [permissionRevoked, setPermissionRevoked] = useState(false);
  const [sessionMismatchBlocked, setSessionMismatchBlocked] = useState(false);
  const [pendingRetry, setPendingRetry] = useState<PendingRetryAction | null>(null);

  const [extendMinutesInput, setExtendMinutesInput] = useState('10');
  const [resumeExtendMinutesInput, setResumeExtendMinutesInput] = useState('15');
  const [reopenMinutesInput, setReopenMinutesInput] = useState('15');
  const [reduceInput, setReduceInput] = useState('');
  const [reduceExactBaseSelected, setReduceExactBaseSelected] = useState(false);
  const [reduceValidationError, setReduceValidationError] = useState<string | null>(null);
  const [reduceConfirm, setReduceConfirm] = useState<ReduceConfirmState | null>(null);

  const requestSeqRef = useRef(0);
  const commandSeqRef = useRef(0);
  const hasExplicitSetPublication = setPublication !== undefined;
  const resolvedRule = contestRule !== undefined ? contestRule : contestType;
  const supported = examControlSupported !== false && contestType !== null && (
    surface === 'vigil' && !hasExplicitSetPublication && contestRule === undefined && contestEndAt === undefined
      ? contestSupportsExamAnswerControl({
          type: contestType,
          rule: 'exam',
          participationMode,
          endAt: new Date(0),
          setPublication: null,
        })
      : contestSupportsExamAnswerControl({
          type: contestType,
          rule: resolvedRule,
          participationMode,
          endAt: contestEndAt === undefined ? new Date(0) : contestEndAt,
          setPublication: setPublication ?? null,
        })
  );
  const effectiveSessionBlocked = sessionChanged || sessionMismatchBlocked;
  const actionsDisabled = submitting || !canManageExamAnswers || permissionRevoked || effectiveSessionBlocked || !supported;

  const commitSnapshotIfNewer = useCallback((incoming: StudentControlSnapshot, notifyParent: boolean) => {
    if (!mountedRef.current || incoming.uid !== student.uid) return false;
    const current = snapshotRef.current;
    if (
      current
      && current.uid === incoming.uid
      && current.tid === incoming.tid
      && !shouldAcceptControlVersion(current.controlVersion, incoming.controlVersion)
    ) {
      return false;
    }
    const fetchedMonoMs = readMonotonicNowMs();
    snapshotRef.current = incoming;
    setSnapshotState({ data: incoming, fetchedMonoMs });
    if (notifyParent) onStateSynced?.(incoming);
    return true;
  }, [onStateSynced, student.uid]);

  const loadSnapshot = useCallback(async (signal?: AbortSignal) => {
    if (!canManageExamAnswers || !supported || !contestType) return;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const loadTargetKey = activeTargetKeyRef.current;
    const loadTargetUid = student.uid;
    setLoading(true);
    setLoadError(null);
    try {
      const fresh = await fetchStudentControlSnapshot({
        type: contestType,
        id: contestId,
        uid: loadTargetUid,
        contestDomainId,
        signal,
      });
      if (
        !mountedRef.current
        || signal?.aborted
        || requestSeqRef.current !== seq
        || activeTargetKeyRef.current !== loadTargetKey
        || fresh.uid !== loadTargetUid
      ) {
        return;
      }
      commitSnapshotIfNewer(fresh, false);
      setPermissionRevoked(false);
      setPendingRetry(null);
      setActionError(null);
      setReduceValidationError(null);
      if (fresh.timeSnapshot.effectiveDeadline && fresh.timeSnapshot.baseDeadline) {
        const formattedBase = formatLocalDateTimeInput(fresh.timeSnapshot.baseDeadline);
        setReduceInput((prev) => {
          if (prev) return prev;
          setReduceExactBaseSelected(true);
          return formattedBase;
        });
      }
      setLoading(false);
    } catch (caught) {
      if (!mountedRef.current || signal?.aborted) return;
      if (caught !== null && typeof caught === 'object' && 'name' in caught && caught.name === 'AbortError') return;
      if (requestSeqRef.current !== seq || activeTargetKeyRef.current !== loadTargetKey) return;
      if (caught instanceof ExamControlRequestError && caught.kind === 'permission_denied') {
        setPermissionRevoked(true);
      }
      setLoadError(caught instanceof Error && caught.message ? caught.message : '无法加载该考生的作答控制状态，请稍后重试。');
      setLoading(false);
    }
  }, [canManageExamAnswers, commitSnapshotIfNewer, contestDomainId, contestId, contestType, student.uid, supported]);

  // Reset local state cleanly when switching target student or contest
  useEffect(() => {
    requestSeqRef.current += 1;
    commandSeqRef.current += 1;
    snapshotRef.current = null;
    submittingRef.current = false;
    setSnapshotState(null);
    setLoading(false);
    setSubmitting(false);
    setLoadError(null);
    setActionError(null);
    setActionNotice(null);
    setPermissionRevoked(false);
    setSessionMismatchBlocked(false);
    setPendingRetry(null);
    setReduceInput('');
    setReduceExactBaseSelected(false);
    setReduceValidationError(null);
    setReduceConfirm(null);
  }, [targetKey]);

  // Initial load when permitted & supported
  useEffect(() => {
    if (!canManageExamAnswers || !supported || !contestType) return undefined;
    const controller = new AbortController();
    void loadSnapshot(controller.signal);
    return () => {
      controller.abort();
    };
  }, [canManageExamAnswers, contestType, loadSnapshot, supported]);

  // Controlled refresh when external Vigil WS signals a strictly newer controlVersion
  const currentSnapshotVersion = snapshot?.controlVersion ?? null;
  useEffect(() => {
    if (!canManageExamAnswers || !supported || externalControlVersion == null) return undefined;
    if (currentSnapshotVersion === null || externalControlVersion <= currentSnapshotVersion) return undefined;
    const controller = new AbortController();
    void loadSnapshot(controller.signal);
    return () => {
      controller.abort();
    };
  }, [canManageExamAnswers, currentSnapshotVersion, externalControlVersion, loadSnapshot, supported]);

  const executeCommand = useCallback(async (params: {
    action: ExamControlAction;
    extendMinutes?: number;
    targetDeadline?: string;
    reuseOperationId?: string;
    expectedControlVersionOverride?: number;
    expectedRoundNoOverride?: number | null;
    summaryLabel: string;
  }) => {
    const commandTargetKey = activeTargetKeyRef.current;
    const commandTargetUid = student.uid;
    const current = snapshotRef.current;
    if (!current || current.uid !== commandTargetUid || !contestType || submittingRef.current || actionsDisabled) return;

    const commandSeq = commandSeqRef.current + 1;
    commandSeqRef.current = commandSeq;
    const isStale = () => (
      !mountedRef.current
      || activeTargetKeyRef.current !== commandTargetKey
      || commandSeqRef.current !== commandSeq
    );

    const operationId = params.reuseOperationId ?? createExamControlOperationId();
    const expectedControlVersion = params.expectedControlVersionOverride ?? current.controlVersion;
    const expectedRoundNo = params.expectedRoundNoOverride !== undefined ? params.expectedRoundNoOverride : current.roundNo;
    const boundSessionId = surface === 'vigil' ? expectedSessionId : null;

    submittingRef.current = true;
    setSubmitting(true);
    setActionError(null);
    setActionNotice(null);

    try {
      const response = await submitExamControlAction({
        type: contestType,
        id: contestId,
        contestDomainId,
        operationId,
        targetUid: commandTargetUid,
        action: params.action,
        expectedControlVersion,
        expectedRoundNo,
        ...(params.extendMinutes !== undefined ? { extendMinutes: params.extendMinutes } : {}),
        ...(params.targetDeadline !== undefined ? { targetDeadline: params.targetDeadline } : {}),
        ...(boundSessionId ? { expectedSessionId: boundSessionId } : {}),
      });

      if (isStale()) return;
      const next = applyActionResponseToSnapshot(snapshotRef.current, response, actorUid, commandTargetUid);
      if (!next) return;
      setPendingRetry(null);
      setReduceConfirm(null);
      commitSnapshotIfNewer(next, true);
      const replaySuffix = response.result.idempotentReplay ? '（已幂等确认原操作，未重复生效）' : '';
      const message = `${params.summaryLabel}已生效${replaySuffix}。`;
      setActionNotice(message);
      toast.success(message);
    } catch (caught) {
      if (isStale()) return;
      if (caught instanceof ExamControlRequestError) {
        if (caught.kind === 'network_unknown' && caught.retryableWithSameOperationId) {
          setPendingRetry({
            targetKey: commandTargetKey,
            targetUid: commandTargetUid,
            operationId,
            action: params.action,
            expectedControlVersion,
            expectedRoundNo,
            ...(params.extendMinutes !== undefined ? { extendMinutes: params.extendMinutes } : {}),
            ...(params.targetDeadline !== undefined ? { targetDeadline: params.targetDeadline } : {}),
            ...(boundSessionId ? { expectedSessionId: boundSessionId } : {}),
            summaryLabel: params.summaryLabel,
          });
          setActionError(caught.message);
        } else if (caught.kind === 'permission_denied') {
          setPermissionRevoked(true);
          setPendingRetry(null);
          setActionError(caught.message);
        } else if (caught.kind === 'session_mismatch') {
          setSessionMismatchBlocked(true);
          setPendingRetry(null);
          setActionError(caught.message);
        } else {
          setPendingRetry(null);
          setActionError(caught.message);
        }
      } else {
        setActionError(caught instanceof Error && caught.message ? caught.message : '作答控制操作提交失败，请核对当前状态后重试。');
      }
    } finally {
      if (!isStale()) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [
    actionsDisabled,
    actorUid,
    commitSnapshotIfNewer,
    contestDomainId,
    contestId,
    contestType,
    expectedSessionId,
    student.uid,
    surface,
  ]);

  const getLiveServerNowMs = useCallback((): number => {
    if (!snapshot || snapshotFetchedMonoMs === null) return Number.NaN;
    return computeAdvancingServerNowMs(snapshot.timeSnapshot.serverNow, snapshotFetchedMonoMs);
  }, [snapshot, snapshotFetchedMonoMs]);

  useEffect(() => {
    if (!snapshot?.timeSnapshot.effectiveDeadline || snapshotFetchedMonoMs === null) return undefined;
    const effMs = Date.parse(snapshot.timeSnapshot.effectiveDeadline);
    if (!Number.isFinite(effMs)) return undefined;
    const nowMs = computeAdvancingServerNowMs(snapshot.timeSnapshot.serverNow, snapshotFetchedMonoMs);
    if (!Number.isFinite(nowMs) || nowMs >= effMs) return undefined;
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, effMs - nowMs));
    const timer = setTimeout(() => {
      setClockTick((tick) => tick + 1);
    }, delay);
    return () => {
      clearTimeout(timer);
    };
  }, [snapshot, snapshotFetchedMonoMs, clockTick]);

  const liveServerNowMs = useMemo(() => {
    void clockTick;
    return getLiveServerNowMs();
  }, [clockTick, getLiveServerNowMs]);

  const extendMinutes = parsePositiveIntMinutes(extendMinutesInput);
  const resumeExtendMinutes = parsePositiveIntMinutes(resumeExtendMinutesInput);
  const reopenMinutes = parsePositiveIntMinutes(reopenMinutesInput);

  const extendPreviewIso = useMemo(() => {
    if (!snapshot?.timeSnapshot.effectiveDeadline || extendMinutes === null || !Number.isFinite(liveServerNowMs)) return null;
    const res = computeExtendedDeadline({
      currentDeadline: new Date(snapshot.timeSnapshot.effectiveDeadline),
      now: new Date(liveServerNowMs),
      extendMinutes,
    });
    return res.ok ? res.deadline.toISOString() : null;
  }, [extendMinutes, liveServerNowMs, snapshot]);

  const resumeExtendPreviewIso = useMemo(() => {
    if (!snapshot?.timeSnapshot.effectiveDeadline || resumeExtendMinutes === null || !Number.isFinite(liveServerNowMs)) return null;
    const res = computeExtendedDeadline({
      currentDeadline: new Date(snapshot.timeSnapshot.effectiveDeadline),
      now: new Date(liveServerNowMs),
      extendMinutes: resumeExtendMinutes,
    });
    return res.ok ? res.deadline.toISOString() : null;
  }, [liveServerNowMs, resumeExtendMinutes, snapshot]);

  const reopenPreviewIso = useMemo(() => {
    if (!snapshot || reopenMinutes === null || !Number.isFinite(liveServerNowMs)) return null;
    const anchor = snapshot.timeSnapshot.effectiveDeadline
      ? new Date(snapshot.timeSnapshot.effectiveDeadline)
      : new Date(liveServerNowMs);
    const res = computeExtendedDeadline({
      currentDeadline: anchor,
      now: new Date(liveServerNowMs),
      extendMinutes: reopenMinutes,
    });
    return res.ok ? res.deadline.toISOString() : null;
  }, [liveServerNowMs, reopenMinutes, snapshot]);

  const undoRequiresExtension = useMemo(() => {
    if (!snapshot?.timeSnapshot.effectiveDeadline) return true;
    const effMs = Date.parse(snapshot.timeSnapshot.effectiveDeadline);
    return !Number.isFinite(liveServerNowMs) || !Number.isFinite(effMs) || liveServerNowMs >= effMs;
  }, [liveServerNowMs, snapshot]);

  const handleRequestReduceConfirm = () => {
    if (!snapshot || !snapshot.timeSnapshot.baseDeadline || !snapshot.timeSnapshot.effectiveDeadline) return;
    const parsedTarget = resolveReduceTargetDate(
      reduceInput,
      snapshot.timeSnapshot.baseDeadline,
      reduceExactBaseSelected,
    );
    if (!parsedTarget) {
      setReduceValidationError('请填写有效的目标截止时间。');
      return;
    }
    const nowMs = getLiveServerNowMs();
    if (!Number.isFinite(nowMs)) {
      setReduceValidationError('无法确认当前服务端时刻，请刷新状态后重试。');
      return;
    }
    const validation = validateReducedDeadline({
      baseDeadline: new Date(snapshot.timeSnapshot.baseDeadline),
      currentDeadline: new Date(snapshot.timeSnapshot.effectiveDeadline),
      targetDeadline: parsedTarget,
      now: new Date(nowMs),
      roundState: snapshot.roundState ?? 'closed',
      hasActiveSupplement: snapshot.entryStage === 'supplement_answering',
    });
    if (!validation.ok) {
      setReduceValidationError(validation.message);
      return;
    }
    setReduceValidationError(null);
    setReduceConfirm({
      targetDate: validation.deadline,
      targetIso: validation.deadline.toISOString(),
    });
  };

  const identityHeader = (
    <div className="space-y-1 rounded-lg border border-line bg-surface-sunken p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-fg">{student.name}</span>
          {student.studentId ? (
            <span className="font-mono text-xs text-fg-subtle tabular">{student.studentId}</span>
          ) : null}
          {student.uname ? (
            <span className="text-xs text-fg-subtle">{student.uname}</span>
          ) : null}
          <span className="font-mono text-2xs text-fg-subtle tabular">{`UID ${student.uid}`}</span>
        </div>
        {snapshot ? (
          <Badge variant="outline" size="sm" className="font-mono tabular">{`v${snapshot.controlVersion}`}</Badge>
        ) : readonlyHint?.controlVersion != null ? (
          <Badge variant="outline" size="sm" className="font-mono tabular">{`v${readonlyHint.controlVersion}`}</Badge>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-muted">
        {contestTitle ? <span>{contestTitle}</span> : null}
        <span>{`座位：${formatSeatDisplay(student)}`}</span>
        {surface === 'vigil' && expectedSessionId ? (
          <span className="font-mono text-2xs text-fg-subtle">{`锁定会话：${expectedSessionId}`}</span>
        ) : null}
      </div>
    </div>
  );

  const networkWindowBadge = describeNetworkWindowBadge({
    status: readonlyHint?.networkWindowStatus,
    clientConfirmed: readonlyHint?.networkClientConfirmed,
    confirmedLockUntil: readonlyHint?.networkConfirmedLockUntil,
    failureReason: readonlyHint?.networkFailureReason,
  });

  if (!supported) {
    return (
      <div className="space-y-3" data-slot="student-answer-control-panel" data-surface={surface}>
        {identityHeader}
        <Alert tone="info">当前活动不支持单人作答控制（例如草稿、练习或团队赛）。</Alert>
      </div>
    );
  }

  // Read-only mode: no manage_exam_answers authorization (A36)
  if (!canManageExamAnswers) {
    const hintSync = readonlySyncLabel(readonlyHint);
    return (
      <div className="space-y-3" data-slot="student-answer-control-panel" data-surface={surface}>
        {identityHeader}
        <Alert tone="info">
          当前账号未获授本场「管理考生作答」权限，仅可查看基本信息，不可执行作答控制操作。
        </Alert>
        {readonlyHint ? (
          <div className="space-y-2 rounded-lg border border-line bg-surface p-3 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              {readonlyHint.paused ? <Badge variant="soft" tone="danger" size="sm">已暂停</Badge> : null}
              {readonlyHint.roundNo != null ? (
                <Badge variant="outline" size="sm">{`第 ${readonlyHint.roundNo} 轮`}</Badge>
              ) : null}
              {hintSync ? (
                <Badge variant="soft" tone={hintSync.tone} size="sm">{hintSync.label}</Badge>
              ) : null}
              {networkWindowBadge ? (
                <Badge variant="soft" tone={networkWindowBadge.tone} size="sm">{networkWindowBadge.label}</Badge>
              ) : null}
              {readonlyHint.oldEndpointReleasePending ? (
                <Badge variant="outline" tone="warning" size="sm">旧机等待解除</Badge>
              ) : null}
            </div>
            {networkWindowBadge?.detail ? (
              <p className="text-fg-muted">{networkWindowBadge.detail}</p>
            ) : null}
            {readonlyHint.personalEndAt ? (
              <p className="text-fg-muted tabular">{`当前有效截止：${formatExamControlDateTime(readonlyHint.personalEndAt)}`}</p>
            ) : null}
            {readonlyHint.baseEndAt ? (
              <p className="text-fg-subtle tabular">{`本轮原始截止：${formatExamControlDateTime(readonlyHint.baseEndAt)}`}</p>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const activePendingRetry = (
    pendingRetry
    && pendingRetry.targetKey === targetKey
    && pendingRetry.targetUid === student.uid
  ) ? pendingRetry : null;

  const vigilSyncView = snapshot ? describeVigilSync(snapshot.vigilSync) : null;
  const restrictions = snapshot ? describeRecoveryRestrictions(snapshot) : [];
  const allowedSet = new Set(snapshot?.allowedActions ?? []);
  const canPause = allowedSet.has('pause');
  const canResume = allowedSet.has('resume');
  const canExtend = allowedSet.has('extend_deadline');
  const canReduce = allowedSet.has('reduce_deadline');
  const canReopenTimeout = allowedSet.has('reopen_timeout_round');
  const canUndoHandIn = allowedSet.has('undo_hand_in');
  const hasExtended = snapshot
    ? isExtendedDeadline(snapshot.timeSnapshot.baseDeadline, snapshot.timeSnapshot.effectiveDeadline)
    : false;

  return (
    <div className="space-y-4" data-slot="student-answer-control-panel" data-surface={surface}>
      {identityHeader}

      {effectiveSessionBlocked ? (
        <Alert
          tone="danger"
          action={onRequestClose ? (
            <Button type="button" size="sm" variant="secondary" onClick={onRequestClose}>
              关闭并重新核对
            </Button>
          ) : undefined}
        >
          目标考生或机位会话已变更，已阻止继续操作。请关闭面板并重新核对目标考生与机位后再进入。
        </Alert>
      ) : null}

      {permissionRevoked ? (
        <Alert tone="danger">
          {actionError || loadError || '你没有管理本场考生作答的权限，请联系题目集所有者核实授权。'}
        </Alert>
      ) : null}

      {loadError && !snapshot && !permissionRevoked ? (
        <Alert
          tone="danger"
          action={(
            <Button type="button" size="sm" variant="secondary" onClick={() => { void loadSnapshot(); }}>
              重试加载
            </Button>
          )}
        >
          {loadError}
        </Alert>
      ) : null}

      {loading && !snapshot ? (
        <div className="space-y-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      ) : null}

      {snapshot ? (
        <>
          {/* Current Status & Deadlines Summary */}
          <div className="space-y-3 rounded-lg border border-line bg-surface p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="soft" tone={entryStageTone(snapshot.entryStage)} size="sm">
                  {translateEntryStage(snapshot.entryStage)}
                </Badge>
                <Badge variant="outline" size="sm">
                  {snapshot.roundNo !== null ? `第 ${snapshot.roundNo} 轮` : '尚未开卷'}
                </Badge>
                {snapshot.roundState === 'open' ? (
                  <Badge variant="soft" tone="success" size="sm">轮次进行中</Badge>
                ) : snapshot.roundState === 'closed' ? (
                  <Badge variant="soft" tone="neutral" size="sm">轮次已关闭</Badge>
                ) : null}
                {snapshot.paused ? <Badge variant="soft" tone="danger" size="sm">已暂停</Badge> : null}
                {hasExtended ? <Badge variant="soft" tone="info" size="sm">已个别延时</Badge> : null}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={loading || submitting}
                onClick={() => { void loadSnapshot(); }}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                刷新状态
              </Button>
            </div>

            {snapshot.paused && snapshot.pausedAt ? (
              <p className="text-xs text-danger-fg tabular">
                {`已于 ${formatExamControlDateTime(snapshot.pausedAt)} 暂停${snapshot.pausedBy !== null ? `（操作人 UID ${snapshot.pausedBy}）` : ''}。`}
              </p>
            ) : null}

            <div className="grid grid-cols-1 gap-2 rounded-md border border-line-subtle bg-surface-sunken p-2.5 text-xs sm:grid-cols-2">
              <div>
                <p className="text-fg-subtle">本轮原始截止（D0）</p>
                <p className="mt-0.5 font-mono font-medium text-fg tabular">
                  {formatExamControlDateTime(snapshot.timeSnapshot.baseDeadline)}
                </p>
              </div>
              <div>
                <p className="text-fg-subtle">当前有效截止（D）</p>
                <p className="mt-0.5 font-mono font-medium text-fg tabular">
                  {formatExamControlDateTime(snapshot.timeSnapshot.effectiveDeadline)}
                </p>
              </div>
              <div>
                <p className="text-fg-subtle">全场统一原截止（T）</p>
                <p className="mt-0.5 font-mono text-fg-muted tabular">
                  {formatExamControlDateTime(snapshot.timeSnapshot.contestEndAt)}
                </p>
              </div>
              <div>
                <p className="text-fg-subtle">服务端当前时刻</p>
                <p className="mt-0.5 font-mono text-fg-muted tabular">
                  {formatExamControlDateTime(snapshot.timeSnapshot.serverNow)}
                </p>
              </div>
              {snapshot.timeSnapshot.browserUnlockAt ? (
                <div className="sm:col-span-2">
                  <p className="text-fg-subtle">普通浏览器解封时刻</p>
                  <p className="mt-0.5 font-mono text-fg-muted tabular">
                    {formatExamControlDateTime(snapshot.timeSnapshot.browserUnlockAt)}
                  </p>
                </div>
              ) : null}
            </div>

            {snapshot.roundState === 'closed' ? (
              <p className="text-xs text-fg-muted">
                {`关闭原因：${translateCloseReason(snapshot.closeReason)}`}
              </p>
            ) : null}

            {snapshot.networkWait.waiting ? (
              <Alert tone="warning">
                <span className="block font-medium">{translateNetworkWaitReason(snapshot.networkWait.reason)}</span>
                {snapshot.networkWait.confirmedLockUntil ? (
                  <span className="mt-1 block font-mono text-2xs tabular">
                    {`终端已确认锁止至：${formatExamControlDateTime(snapshot.networkWait.confirmedLockUntil)}`}
                  </span>
                ) : null}
              </Alert>
            ) : null}

            {snapshot.networkWait.oldEndpointReleasePending || readonlyHint?.oldEndpointReleasePending ? (
              <Alert tone="info">旧机当前离线，原终端网络锁将在重新上线后自动解除（不影响新机作答）。</Alert>
            ) : null}

            {/* Single-machine terminal network lock execution status (LINK.2 / LINK.3) */}
            {networkWindowBadge ? (
              <div className="space-y-1 rounded-md border border-line-subtle bg-surface-sunken p-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="soft" tone={networkWindowBadge.tone} size="sm">{networkWindowBadge.label}</Badge>
                  {readonlyHint?.networkConfirmedLockUntil ? (
                    <span className="font-mono text-2xs text-fg-subtle tabular">
                      {`终端确认锁止至 ${formatExamControlDateTime(readonlyHint.networkConfirmedLockUntil)}`}
                    </span>
                  ) : null}
                </div>
                {networkWindowBadge.detail ? (
                  <p className="text-fg-muted">{networkWindowBadge.detail}</p>
                ) : null}
              </div>
            ) : null}

            {/* Vigil Sync Status Block: explicitly separate OJ applied vs Vigil sync vs client confirmation */}
            {vigilSyncView ? (
              <div className="space-y-1.5 rounded-md border border-line-subtle bg-surface-sunken p-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="soft" tone={vigilSyncView.ojStatusTone} size="sm">{vigilSyncView.ojStatusLabel}</Badge>
                  <Badge variant="soft" tone={vigilSyncView.syncBadgeTone} size="sm">{vigilSyncView.syncBadgeLabel}</Badge>
                  <Badge variant="outline" tone={vigilSyncView.clientStatusTone} size="sm">{vigilSyncView.clientStatusLabel}</Badge>
                </div>
                <p className="text-fg-muted">{vigilSyncView.detail}</p>
              </div>
            ) : null}
          </div>

          {/* Recovery Restrictions */}
          {restrictions.length > 0 ? (
            <Alert tone="warning">
              <p className="font-medium">当前不可恢复原卷或撤销交卷：</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
                {restrictions.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </Alert>
          ) : null}

          {/* Action Feedback / Pending Retry Banner */}
          {actionNotice ? <Alert tone="success">{actionNotice}</Alert> : null}

          {activePendingRetry ? (
            <Alert
              tone="warning"
              action={(
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={actionsDisabled}
                    loading={submitting}
                    onClick={() => {
                      void executeCommand({
                        action: activePendingRetry.action,
                        extendMinutes: activePendingRetry.extendMinutes,
                        targetDeadline: activePendingRetry.targetDeadline,
                        reuseOperationId: activePendingRetry.operationId,
                        expectedControlVersionOverride: activePendingRetry.expectedControlVersion,
                        expectedRoundNoOverride: activePendingRetry.expectedRoundNo,
                        summaryLabel: activePendingRetry.summaryLabel,
                      });
                    }}
                  >
                    按原操作重试（防重复生效）
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={loading || submitting}
                    onClick={() => { void loadSnapshot(); }}
                  >
                    刷新核对最新状态
                  </Button>
                </div>
              )}
            >
              <span className="block">{actionError || '网络请求未能确认结果，原操作可能已在服务端生效。'}</span>
              <span className="mt-1 block font-mono text-2xs text-fg-subtle">{`保留操作标识：${activePendingRetry.operationId}`}</span>
            </Alert>
          ) : actionError && !permissionRevoked ? (
            <Alert
              tone="danger"
              action={(
                <Button type="button" size="sm" variant="secondary" disabled={loading} onClick={() => { void loadSnapshot(); }}>
                  刷新最新状态
                </Button>
              )}
            >
              {actionError}
            </Alert>
          ) : null}

          {/* Pause / Resume (+ Atomic Resume & Extend) */}
          {canPause || canResume ? (
            <div className="space-y-3 rounded-lg border border-line bg-surface p-3.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                {canPause ? <PauseCircle className="size-4 text-warning-fg" aria-hidden="true" /> : <PlayCircle className="size-4 text-success-fg" aria-hidden="true" />}
                <span>暂停与恢复作答</span>
              </div>

              {canPause ? (
                <div className="space-y-2">
                  <p className="text-xs text-fg-muted">
                    暂停后该生不可编辑、保存、提交或主动交卷；未入场或未开卷状态下也可预先暂停。
                  </p>
                  <Button
                    type="button"
                    variant="danger-soft"
                    size="sm"
                    disabled={actionsDisabled}
                    loading={submitting}
                    onClick={() => {
                      void executeCommand({
                        action: 'pause',
                        summaryLabel: '暂停作答',
                      });
                    }}
                  >
                    <PauseCircle className="size-3.5" aria-hidden="true" />
                    暂停作答
                  </Button>
                </div>
              ) : null}

              {canResume ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={actionsDisabled}
                      loading={submitting}
                      onClick={() => {
                        void executeCommand({
                          action: 'resume',
                          summaryLabel: '恢复作答',
                        });
                      }}
                    >
                      <PlayCircle className="size-3.5" aria-hidden="true" />
                      直接恢复作答
                    </Button>
                  </div>

                  {(snapshot.roundState === 'open' || snapshot.entryStage === 'supplement_answering') && snapshot.timeSnapshot.effectiveDeadline ? (
                    <div className="space-y-2 border-t border-line-subtle pt-2.5">
                      <p className="text-xs font-medium text-fg">恢复并同时延长截止时间（单次原子操作）</p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {PRESET_MINUTES.map((m) => (
                          <Button
                            key={`resume-${m}`}
                            type="button"
                            size="sm"
                            variant={resumeExtendMinutes === m ? 'primary' : 'secondary'}
                            disabled={actionsDisabled}
                            onClick={() => setResumeExtendMinutesInput(String(m))}
                          >
                            {`+${m} 分钟`}
                          </Button>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-end gap-2">
                        <FormField label="恢复附带延时（分钟）" htmlFor={resumeExtendInputId} className="w-36">
                          <Input
                            id={resumeExtendInputId}
                            type="number"
                            size="sm"
                            min={1}
                            value={resumeExtendMinutesInput}
                            disabled={actionsDisabled}
                            onChange={(e) => setResumeExtendMinutesInput(e.target.value)}
                          />
                        </FormField>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={actionsDisabled || resumeExtendMinutes === null}
                          loading={submitting}
                          onClick={() => {
                            if (resumeExtendMinutes === null) return;
                            void executeCommand({
                              action: 'resume',
                              extendMinutes: resumeExtendMinutes,
                              summaryLabel: `恢复并延时 ${resumeExtendMinutes} 分钟`,
                            });
                          }}
                        >
                          {resumeExtendMinutes !== null ? `恢复并延时 ${resumeExtendMinutes} 分钟` : '恢复并延时'}
                        </Button>
                      </div>
                      {resumeExtendPreviewIso ? (
                        <p className="text-2xs text-fg-muted tabular">
                          {`预计新截止：${formatExamControlDateTime(resumeExtendPreviewIso)}`}
                        </p>
                      ) : (
                        <p className="text-2xs text-danger-fg">请输入大于 0 的整数分钟数。</p>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Extend Deadline */}
          {canExtend ? (
            <div className="space-y-2.5 rounded-lg border border-line bg-surface p-3.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                <Clock className="size-4 text-info-fg" aria-hidden="true" />
                <span>延长个人截止时间</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {PRESET_MINUTES.map((m) => (
                  <Button
                    key={`extend-${m}`}
                    type="button"
                    size="sm"
                    variant={extendMinutes === m ? 'primary' : 'secondary'}
                    disabled={actionsDisabled}
                    onClick={() => setExtendMinutesInput(String(m))}
                  >
                    {`+${m} 分钟`}
                  </Button>
                ))}
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <FormField label="延长分钟数" htmlFor={extendInputId} className="w-36">
                  <Input
                    id={extendInputId}
                    type="number"
                    size="sm"
                    min={1}
                    value={extendMinutesInput}
                    disabled={actionsDisabled}
                    onChange={(e) => setExtendMinutesInput(e.target.value)}
                  />
                </FormField>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={actionsDisabled || extendMinutes === null}
                  loading={submitting}
                  onClick={() => {
                    if (extendMinutes === null) return;
                    void executeCommand({
                      action: 'extend_deadline',
                      extendMinutes,
                      summaryLabel: `延长 ${extendMinutes} 分钟`,
                    });
                  }}
                >
                  {extendMinutes !== null ? `延长 ${extendMinutes} 分钟` : '延长截止时间'}
                </Button>
              </div>
              {extendPreviewIso ? (
                <p className="text-2xs text-fg-muted tabular">
                  {`调整后有效截止：${formatExamControlDateTime(extendPreviewIso)}`}
                </p>
              ) : (
                <p className="text-2xs text-danger-fg">延时分钟数必须是大于 0 的整数。</p>
              )}
            </div>
          ) : null}

          {/* Reduce Deadline (mandatory preview + secondary confirmation dialog, A33/A34) */}
          {canReduce && snapshot.timeSnapshot.baseDeadline && snapshot.timeSnapshot.effectiveDeadline ? (
            <div className="space-y-2.5 rounded-lg border border-line bg-surface p-3.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                <Timer className="size-4 text-warning-fg" aria-hidden="true" />
                <span>调减已延长的截止时间</span>
              </div>
              <p className="text-xs text-fg-muted">
                {`可在原始截止（${formatExamControlDateTime(snapshot.timeSnapshot.baseDeadline)}）与当前有效截止（${formatExamControlDateTime(snapshot.timeSnapshot.effectiveDeadline)}）之间调减，且须晚于当前时间。`}
              </p>
              <div className="flex flex-wrap items-end gap-2">
                <FormField label="目标截止时间" htmlFor={reduceInputId} className="min-w-48 flex-1" error={reduceValidationError}>
                  <Input
                    id={reduceInputId}
                    type="datetime-local"
                    step={1}
                    size="sm"
                    value={reduceInput}
                    invalid={reduceValidationError !== null}
                    disabled={actionsDisabled}
                    onChange={(e) => {
                      setReduceInput(e.target.value);
                      setReduceExactBaseSelected(false);
                      setReduceValidationError(null);
                    }}
                  />
                </FormField>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={actionsDisabled}
                  onClick={() => {
                    setReduceInput(formatLocalDateTimeInput(snapshot.timeSnapshot.baseDeadline));
                    setReduceExactBaseSelected(true);
                    setReduceValidationError(null);
                  }}
                >
                  填入原始截止
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="danger-soft"
                  disabled={actionsDisabled}
                  onClick={handleRequestReduceConfirm}
                >
                  调减截止时间
                </Button>
              </div>
            </div>
          ) : null}

          {/* Reopen Timeout Round / Undo Student Hand-In */}
          {canReopenTimeout || canUndoHandIn ? (
            <div className="space-y-2.5 rounded-lg border border-line bg-surface p-3.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                <RotateCcw className="size-4 text-info-fg" aria-hidden="true" />
                <span>{canReopenTimeout ? '恢复自然超时轮次' : '撤销学生主动交卷'}</span>
              </div>

              {canReopenTimeout || undoRequiresExtension ? (
                <>
                  <p className="text-xs text-fg-muted">
                    该轮次已到达截止时间，恢复原卷时必须同时指定正整数延时分钟数。
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {PRESET_MINUTES.map((m) => (
                      <Button
                        key={`reopen-${m}`}
                        type="button"
                        size="sm"
                        variant={reopenMinutes === m ? 'primary' : 'secondary'}
                        disabled={actionsDisabled}
                        onClick={() => setReopenMinutesInput(String(m))}
                      >
                        {`+${m} 分钟`}
                      </Button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-end gap-2">
                    <FormField label="恢复延时（分钟）" htmlFor={reopenInputId} className="w-36">
                      <Input
                        id={reopenInputId}
                        type="number"
                        size="sm"
                        min={1}
                        value={reopenMinutesInput}
                        disabled={actionsDisabled}
                        onChange={(e) => setReopenMinutesInput(e.target.value)}
                      />
                    </FormField>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      disabled={actionsDisabled || reopenMinutes === null}
                      loading={submitting}
                      onClick={() => {
                        if (reopenMinutes === null) return;
                        const targetAction: ExamControlAction = canReopenTimeout ? 'reopen_timeout_round' : 'undo_hand_in';
                        const label = canReopenTimeout
                          ? `恢复原卷并延时 ${reopenMinutes} 分钟`
                          : `撤销交卷并延时 ${reopenMinutes} 分钟`;
                        void executeCommand({
                          action: targetAction,
                          extendMinutes: reopenMinutes,
                          summaryLabel: label,
                        });
                      }}
                    >
                      {canReopenTimeout
                        ? (reopenMinutes !== null ? `恢复原卷并延时 ${reopenMinutes} 分钟` : '恢复原卷并延时')
                        : (reopenMinutes !== null ? `撤销交卷并延时 ${reopenMinutes} 分钟` : '撤销交卷并延时')}
                    </Button>
                  </div>
                  {reopenPreviewIso ? (
                    <p className="text-2xs text-fg-muted tabular">
                      {`恢复后新截止：${formatExamControlDateTime(reopenPreviewIso)}`}
                    </p>
                  ) : (
                    <p className="text-2xs text-danger-fg">延时分钟数必须是大于 0 的整数。</p>
                  )}
                </>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-fg-muted">
                    该轮次尚未超过有效截止时间，可直接撤销主动交卷并恢复原卷继续作答。
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={actionsDisabled}
                    loading={submitting}
                    onClick={() => {
                      const effMs = snapshot.timeSnapshot.effectiveDeadline
                        ? Date.parse(snapshot.timeSnapshot.effectiveDeadline)
                        : Number.NaN;
                      const nowMs = getLiveServerNowMs();
                      if (!Number.isFinite(effMs) || !Number.isFinite(nowMs) || nowMs >= effMs) {
                        setClockTick((tick) => tick + 1);
                        return;
                      }
                      void executeCommand({
                        action: 'undo_hand_in',
                        summaryLabel: '撤销交卷并恢复原卷',
                      });
                    }}
                  >
                    撤销交卷并恢复原卷
                  </Button>
                </div>
              )}
            </div>
          ) : null}

          {/* Recent Operations Audit Log (A40) */}
          <div className="space-y-2 rounded-lg border border-line bg-surface p-3.5">
            <p className="text-xs font-semibold text-fg">最近作答控制记录</p>
            {snapshot.recentOps.length === 0 ? (
              <p className="text-xs text-fg-subtle">暂无作答控制操作记录。</p>
            ) : (
              <ul className="space-y-1.5">
                {snapshot.recentOps.map((op) => (
                  <li
                    key={op.operationId}
                    className="rounded-md border border-line-subtle bg-surface-sunken px-2.5 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-fg">
                        {translateExamControlAction(op.action)}
                        {op.extendMinutes !== undefined ? `（+${op.extendMinutes} 分钟）` : ''}
                      </span>
                      <span className="font-mono text-2xs text-fg-subtle tabular">
                        {formatExamControlDateTime(op.appliedAt)}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-fg-muted tabular">
                      <span>{`操作人 UID ${op.actorUid}`}</span>
                      <span>{`版本 v${op.beforeState.controlVersion} → v${op.afterState.controlVersion}`}</span>
                      {op.afterState.effectiveDeadline && op.afterState.effectiveDeadline !== op.beforeState.effectiveDeadline ? (
                        <span>{`新截止 ${formatExamControlDateTime(op.afterState.effectiveDeadline)}`}</span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}

      {/* Mandatory Secondary Confirmation Dialog for Reduce Deadline (A33/A34) */}
      <Dialog
        open={reduceConfirm !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) setReduceConfirm(null);
        }}
      >
        <DialogContent onClose={() => { if (!submitting) setReduceConfirm(null); }}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="size-4 shrink-0 text-warning-fg" aria-hidden="true" />
              <span>确认调减截止时间</span>
            </DialogTitle>
            <DialogDescription>
              确认后将立即缩短该考生的当前有效截止时间，且仅对该考生生效，不影响本场其他考生。
            </DialogDescription>
          </DialogHeader>
          {reduceConfirm && snapshot ? (
            <DialogBody>
              <div className="space-y-2 rounded-md border border-line bg-surface-sunken p-3 text-xs">
                <p className="text-fg">
                  {`考生：${student.name}${student.studentId ? `（${student.studentId}）` : ''} · 第 ${snapshot.roundNo ?? 1} 轮`}
                </p>
                <p className="font-mono text-fg-muted tabular">
                  {`本轮原始截止（D0）：${formatExamControlDateTime(snapshot.timeSnapshot.baseDeadline)}`}
                </p>
                <p className="font-mono text-fg-muted tabular">
                  {`当前有效截止（D）：${formatExamControlDateTime(snapshot.timeSnapshot.effectiveDeadline)}`}
                </p>
                <p className="font-mono font-semibold text-warning-fg tabular">
                  {`调减后截止时间：${formatExamControlDateTime(reduceConfirm.targetIso)}`}
                </p>
              </div>
              <div className="mt-2 flex items-start gap-2 text-xs text-fg-muted">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning-fg" aria-hidden="true" />
                <span>若该生在客户端机房作答，调减后将向该生当前终端下发单机网络锁窗口调减指令，不会解除本场其他考生网络锁。</span>
              </div>
            </DialogBody>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={submitting}
              onClick={() => setReduceConfirm(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={submitting || actionsDisabled || !reduceConfirm}
              loading={submitting}
              onClick={() => {
                if (!reduceConfirm) return;
                void executeCommand({
                  action: 'reduce_deadline',
                  targetDeadline: reduceConfirm.targetIso,
                  summaryLabel: '调减截止时间',
                });
              }}
            >
              确认调减
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
