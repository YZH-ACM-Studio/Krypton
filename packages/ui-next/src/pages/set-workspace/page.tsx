import { isOnePerPageKind, isRecord, resolveAutoSaveAction } from '@hydrooj/common';
import { Lock, Monitor, PenLine, type LucideIcon } from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { requestVigilFinish, VigilFinishDialog } from '@/components/layout/vigil-finish';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { useMediaQuery } from '@/components/ui/media';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { useVigilPage } from '@/lib/vigil-page';
import {
  controlBannerInfo,
  isControlReadOnly,
  useExamControlPoller,
  type ExamControlSnapshot,
  type StudentExamControlStatus,
} from '@/lib/exam-control-poller';
import {
  scheduleClockTarget,
  useAnchoredExamClock,
  useClockDayNow,
  useClockMinuteNow,
  useExamClock,
  type ExamServerClock,
} from '@/lib/exam-server-clock';
import { durationText, formatMoment } from '@/pages/problem-sets/model';
import { getJson, postForm, postJson } from '@/pages/teach/api';
import { AnswerChips, AnswerColumn } from './answer-column';
import { parseDraftList, SAVE_HAS_NEW_EDITS } from './answers';
import { endSaveDue, hasPendingEndCodeDrafts, saveEndCodeDrafts } from './end-save';
import {
  activeSupplementPids,
  firstOpenTarget,
  firstSupplementTarget,
  isContestPostPractice,
  isSupplementMode,
  parseSetWorkspace,
  parseWorkspaceProblems,
  readSection,
  sectionHref,
} from './model';
import type {
  DraftMap, OpenTarget, SectionQuery, SetWorkspace, WorkspaceProblem, WsDraft, WsGroup, WsItem, WsPhase,
} from './model';
import type { ObjectiveAnswerActions, ObjectivePreservedState } from './objective-page';
import type { TextFillMemory } from './program-page';
import { useWorkspaceRecovery } from './recovery-dialog';
import { useRecovery } from './recovery-drafts';
import { SetWorkspaceShell } from './shell';
import { postWorkspaceStart } from './start';

const loadSections = () => import('./sections');
const LazyObjectiveKindPage = lazy(() => import('./objective-page').then((mod) => ({ default: mod.ObjectiveKindPage })));
const LazyWorkspaceOverview = lazy(() => import('./overview').then((mod) => ({ default: mod.WorkspaceOverview })));
const LazyProgramProblemPage = lazy(() => import('./program-page').then((mod) => ({ default: mod.ProgramProblemPage })));
const LazyClarifySection = lazy(() => loadSections().then((mod) => ({ default: mod.ClarifySection })));
const LazyNoticeSection = lazy(() => loadSections().then((mod) => ({ default: mod.NoticeSection })));
const LazyPrintSection = lazy(() => loadSections().then((mod) => ({ default: mod.PrintSection })));
const LazyRankingSection = lazy(() => loadSections().then((mod) => ({ default: mod.RankingSection })));
const LazyRecordsSection = lazy(() => loadSections().then((mod) => ({ default: mod.RecordsSection })));

const MINUTE_MS = 60_000;
const COLUMN_COLLAPSED = '1';
const NARROW_QUERY = '(max-width: 1023px)';
const DRAFT_FALLBACK = '加载草稿失败。';
const ATTEND_FALLBACK = '开始做作业失败。';
const FINALIZE_FALLBACK = '交卷失败。';
const UNSAVED_NOTE = '还有未保存的修改。请先保存本题型答案，或放弃这些修改后再交卷。交卷不会自动保存。';
const CLIENT_TITLE = '请在机房客户端进入';
const CLIENT_NOTE = '这场考试只能在机房电脑上的 Krypton 客户端里作答';
const NEED_START = '点「开始作答」后才能看到题目';
const NEED_ATTEND = '点「开始做作业」后才能看到题目';
const CONTEST_LOCK = '报名后，比赛开始时这里出现题目';
const VIEW_CLOSED = '比赛结束后不能查看题目。';

interface ObjectiveFocus {
  mode: 'objective';
  group: WsGroup;
  currentPid: number | null;
}

interface ProgramFocus {
  mode: 'program';
  group: WsGroup;
  item: WsItem;
}

type ProblemFocus = ObjectiveFocus | ProgramFocus;

function clientRound(ws: SetWorkspace, recovery = false) {
  if (ws.officialRound) {
    return { id: ws.officialRound.id, mode: isSupplementMode(ws) ? 'supplement' as const : 'regular' as const };
  }
  if (ws.officialRound !== undefined) return null;
  if (recovery && ws.legacyRecoveryRoundId) return { id: ws.legacyRecoveryRoundId, mode: 'regular' as const };
  if (!ws.urls.finalize) return null;
  const attempt = new URL(ws.urls.finalize, window.location.href).searchParams.get('examAttempt');
  return attempt ? { id: `legacy.${attempt}`, mode: 'regular' as const } : null;
}

function pageRecord(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new TypeError('page data must be an object');
  return raw;
}

function field(record: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(record, key)) return undefined;
  return Reflect.get(record, key) as unknown;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  throw error;
}

function parseLangRange(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new TypeError('langRange must be an object of strings');
  const range: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') throw new TypeError(`langRange.${key} must be a string`);
    range[key] = value;
  }
  return range;
}

function shouldLoadDrafts(ws: SetWorkspace): boolean {
  if (!ws.urls.draftList || ws.locked !== null || ws.officialRound === null) return false;
  if (ws.examControl?.obscurePaper) return false;
  if (ws.kind === 'paper' && ws.mode !== 'preview' && ws.window.startAt === null) return false;
  return true;
}

function columnStorageKey(tid: string): string {
  return `ws-col:${tid}`;
}

function storageDetail(detail: unknown): { key: string; value: unknown } | null {
  if (!isRecord(detail) || !Object.hasOwn(detail, 'key') || !Object.hasOwn(detail, 'value')) return null;
  const key = detail.key;
  if (typeof key !== 'string') return null;
  return { key, value: detail.value };
}

function useColumnCollapsed(tid: string): boolean {
  const key = columnStorageKey(tid);
  const [collapsed, setCollapsed] = useState(() => window.localStorage.getItem(key) === COLUMN_COLLAPSED);
  useEffect(() => {
    setCollapsed(window.localStorage.getItem(key) === COLUMN_COLLAPSED);
    const onCustom = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = storageDetail(event.detail);
      if (!detail || detail.key !== key) return;
      setCollapsed(detail.value === COLUMN_COLLAPSED);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key) return;
      setCollapsed(event.newValue === COLUMN_COLLAPSED);
    };
    window.addEventListener('ws-storage', onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('ws-storage', onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }, [key]);
  return collapsed;
}

function personallyTimed(ws: SetWorkspace): boolean {
  const minutes = ws.window.durationMinutes;
  return minutes !== null && minutes > 0;
}

function requireMinutes(ws: SetWorkspace): number {
  const minutes = ws.window.durationMinutes;
  if (minutes === null || minutes <= 0) throw new TypeError('personal duration is missing');
  return minutes;
}

function windowRemaining(ws: SetWorkspace, now: number): number {
  const endAt = Date.parse(ws.window.endAt);
  if (!Number.isFinite(endAt)) throw new TypeError('endAt is not a timestamp');
  return endAt - now;
}

function limitTooShort(ws: SetWorkspace, now: number): boolean {
  if (!personallyTimed(ws)) return false;
  return windowRemaining(ws, now) < requireMinutes(ws) * MINUTE_MS;
}

function startDialogText(ws: SetWorkspace, now: number): string {
  const minutes = requireMinutes(ws);
  const endLabel = formatMoment(ws.window.endAt, now);
  if (limitTooShort(ws, now)) {
    return `现在开始只剩 ${durationText(Math.max(0, windowRemaining(ws, now)))}，${endLabel} 统一截止。`;
  }
  return `开始后计时 ${minutes} 分钟，中途不能暂停；${endLabel} 统一截止。`;
}

function locate(ws: SetWorkspace, pid: number): { group: WsGroup; item: WsItem } | null {
  for (const group of ws.groups) {
    const item = group.items.find((candidate) => candidate.pid === pid);
    if (item) return { group, item };
  }
  return null;
}

function objectiveFocus(group: WsGroup, currentPid: number | null): ObjectiveFocus {
  return { mode: 'objective', group, currentPid };
}

function programFocus(group: WsGroup, item: WsItem): ProgramFocus {
  return { mode: 'program', group, item };
}

function focusForGroup(group: WsGroup, currentPid: number | null): ProblemFocus | null {
  if (isOnePerPageKind(group.kind)) {
    const picked = currentPid === null ? undefined : group.items.find((item) => item.pid === currentPid);
    const item = picked ?? group.items[0];
    if (!item) return null;
    return programFocus(group, item);
  }
  return objectiveFocus(group, currentPid);
}

function focusForTarget(ws: SetWorkspace, target: OpenTarget): ProblemFocus {
  if (target.q !== null) {
    const found = locate(ws, target.q);
    if (!found) throw new TypeError(`open target ${target.q} is missing`);
    return programFocus(found.group, found.item);
  }
  const group = ws.groups.find((candidate) => candidate.kind === target.kind);
  if (!group) throw new TypeError(`open target kind ${target.kind} is missing`);
  const focus = focusForGroup(group, null);
  if (!focus) throw new TypeError(`open target kind ${target.kind} has no problems`);
  return focus;
}

function resolveFocus(ws: SetWorkspace, query: SectionQuery): ProblemFocus | null {
  if (query.q !== null) {
    const found = locate(ws, query.q);
    if (found) {
      if (isOnePerPageKind(found.item.kind)) return programFocus(found.group, found.item);
      return objectiveFocus(found.group, found.item.pid);
    }
  }
  if (query.kind !== null) {
    const group = ws.groups.find((candidate) => candidate.kind === query.kind);
    if (group) return focusForGroup(group, null);
  }
  const target = firstOpenTarget(ws);
  if (target) return focusForTarget(ws, target);
  const first = ws.groups[0];
  if (!first) return null;
  return focusForGroup(first, null);
}

function derivePhaseFromControl(ws: SetWorkspace, status: StudentExamControlStatus, nowMs: number): WsPhase {
  const contestEndMs = Date.parse(status.contestEndAt);
  const effectiveEndMs = status.effectiveDeadlineAt ? Date.parse(status.effectiveDeadlineAt) : Number.NaN;
  if (status.roundState === 'open') return 'answering';
  if (status.roundState === 'closed') {
    if (
      status.closeReason === 'student_hand_in'
      && status.supplementPids.length > 0
      && Number.isFinite(effectiveEndMs)
      && nowMs < effectiveEndMs
    ) {
      return 'answering';
    }
    if (status.closeReason === 'student_hand_in' || status.closeReason === 'admin_force_hand_in') {
      return 'submitted';
    }
    if (ws.kind === 'paper' && Number.isFinite(contestEndMs) && nowMs < contestEndMs) {
      return 'submitted';
    }
    return 'ended';
  }
  const beginMs = Date.parse(ws.window.beginAt);
  if (Number.isFinite(beginMs) && nowMs < beginMs) return 'upcoming';
  if (Number.isFinite(contestEndMs) && nowMs >= contestEndMs) return 'ended';
  return 'ready';
}

function deriveEffectiveWorkspace(
  base: SetWorkspace,
  snapshot: ExamControlSnapshot | null,
  nowMs: number,
): SetWorkspace {
  if (!snapshot) return base;
  const st = snapshot.status;
  const disconnected = snapshot.disconnectedReadOnly;
  const phase = derivePhaseFromControl(base, st, nowMs);
  const supplementActive = st.roundState === 'closed'
    && st.closeReason === 'student_hand_in'
    && st.supplementPids.length > 0
    && phase === 'answering';
  const structuralEligible = base.mode !== 'preview'
    && !base.practice
    && base.team?.role !== 'member'
    && base.locked === null;
  const postPracticeAllowed = isContestPostPractice({ ...base, phase })
    && !disconnected
    && !st.paused
    && !st.networkWait.waiting;
  const canStart = !disconnected
    && st.canStart
    && Boolean(base.urls.start)
    && base.mode !== 'preview'
    && !base.action.invitationRequired
    && (base.team?.role !== 'member' || (base.mode === 'client' && base.officialRound === undefined));
  const canSubmit = (structuralEligible && !disconnected && st.canWrite) || postPracticeAllowed;
  const canFinalize = structuralEligible
    && !disconnected
    && st.canWrite
    && Boolean(base.urls.finalize)
    && ((st.roundState === 'open' && st.earlyHandInAllowed) || supplementActive);
  const canRetake = base.action.canRetake && canStart;
  const locked = base.mode === 'client' && phase === 'ready'
    && (base.locked?.reason === 'not_started' || base.locked?.reason === 'not_open')
    ? { reason: 'need_start' as const }
    : base.locked;
  const nextOfficialRound = base.officialRound
    ? {
        ...base.officialRound,
        ...(supplementActive ? { supplementPids: [...st.supplementPids] } : { supplementPids: undefined }),
      }
    : base.officialRound;
  return {
    ...base,
    phase,
    locked,
    ...(base.officialRound !== undefined ? { officialRound: nextOfficialRound } : {}),
    window: {
      ...base.window,
      endAt: st.contestEndAt,
      startAt: st.startedAt ?? base.window.startAt,
      personalEndAt: st.effectiveDeadlineAt ?? base.window.personalEndAt,
    },
    action: {
      ...base.action,
      canStart,
      canSubmit,
      canFinalize,
      canRetake,
    },
    examControl: st,
  };
}

function LockScreen({
  icon: Icon,
  title,
  description,
  action,
  error,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
  error?: string | null;
}): ReactElement {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center">
      <div className="grid justify-items-center gap-3">
        <EmptyState icon={<Icon aria-hidden="true" />} title={title} description={description} action={action} />
        {error ? <Alert tone="danger" className="max-w-sm">{error}</Alert> : null}
      </div>
    </div>
  );
}

function LockedProblems({
  ws,
  clock,
  attendError,
  attendPending,
  startError,
  startPending,
  onStart,
  onAttend,
}: {
  ws: SetWorkspace;
  clock: ExamServerClock;
  attendError: string | null;
  attendPending: boolean;
  startError: string | null;
  startPending: boolean;
  onStart: () => void;
  onAttend: () => void;
}): ReactElement {
  const now = useClockDayNow(clock);
  const reason = ws.locked?.reason;
  if (!reason) throw new TypeError('locked problem list is missing a reason');
  if (reason !== 'client_only' && ws.action.invitationRequired) {
    return <LockScreen icon={Lock} title="输入邀请码后参加" action={<Button variant="primary" asChild><a href={sectionHref(ws, 'overview')}>去概览输入邀请码</a></Button>} />;
  }
  if (reason !== 'client_only' && ws.officialRound !== undefined && ws.team?.role === 'member') {
    return <LockScreen icon={Lock} title="等待队长开始作答" description="队员跟随队长的作答轮次，可以查看团队答卷。" />;
  }
  const control = ws.examControl;
  if (reason !== 'client_only' && control?.networkWait.waiting && control.networkWait.obscurePaper) {
    return (
      <LockScreen
        icon={Lock}
        title="正在等待终端确认网络锁生效"
        description="确认完成前不能查看试题或开始作答，确认后会自动恢复。"
      />
    );
  }
  const opened = formatMoment(ws.window.beginAt, now);
  switch (reason) {
    case 'not_started':
      return <LockScreen icon={Lock} title="开始后才能看到题目" description={opened} />;
    case 'not_open':
      return <LockScreen icon={Lock} title="开放后才能看到题目" description={opened} />;
    case 'need_start':
    case 'retry_retake': {
      const preStartPaused = control?.paused === true && control.roundState === null;
      return (
        <LockScreen
          icon={Lock}
          title={preStartPaused ? '候考等待中' : reason === 'retry_retake' ? '补考准备未完成' : NEED_START}
          description={preStartPaused
            ? '教师恢复后即可点「开始作答」。'
            : reason === 'retry_retake'
              ? '本轮已开始计时，重试会保留原试卷和截止时间。'
              : undefined}
          error={startError}
          action={(
            <Button type="button" variant="primary" disabled={!ws.action.canStart} loading={startPending} onClick={onStart}>
              {reason === 'retry_retake' ? '继续准备本轮' : '开始作答'}
            </Button>
          )}
        />
      );
    }
    case 'need_attend':
      if (ws.kind === 'homework') {
        return (
          <LockScreen
            icon={Lock}
            title={NEED_ATTEND}
            error={attendError}
            action={(
              <Button type="button" variant="primary" loading={attendPending} onClick={onAttend}>
                开始做作业
              </Button>
            )}
          />
        );
      }
      if (ws.kind === 'contest') {
        return (
          <LockScreen
            icon={Lock}
            title={CONTEST_LOCK}
            action={(
              <Button variant="secondary" asChild>
                <a href={sectionHref(ws, 'overview')}>去概览报名</a>
              </Button>
            )}
          />
        );
      }
      throw new TypeError(`need_attend is not defined for ${ws.kind}`);
    case 'client_only':
      return <LockScreen icon={Monitor} title={CLIENT_TITLE} description={CLIENT_NOTE} />;
    case 'view_closed':
      return <LockScreen icon={Lock} title={VIEW_CLOSED} />;
    default: {
      const unexpected: never = reason;
      throw new TypeError(`unknown lock ${String(unexpected)}`);
    }
  }
}

function ConfirmDialog({
  title,
  description,
  confirmLabel,
  confirmDisabled = false,
  pending,
  error,
  onClose,
  onConfirm,
  discardLabel,
  onDiscard,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
  discardLabel?: string;
  onDiscard?: () => void;
}): ReactElement {
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {error ? <DialogBody><Alert tone="danger">{error}</Alert></DialogBody> : null}
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={pending} onClick={onClose}>取消</Button>
          {onDiscard ? <Button type="button" variant="secondary" disabled={pending || confirmDisabled} onClick={onDiscard}>{discardLabel}</Button> : null}
          <Button type="button" variant="primary" disabled={confirmDisabled} loading={pending} onClick={onConfirm}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function sectionBody(
  ws: SetWorkspace,
  section: SectionQuery['section'],
  clock: ExamServerClock,
  expectedControlVersion: number | undefined,
  onControlRejected: (() => void) | undefined,
  controlObscured: boolean,
): ReactElement | null {
  switch (section) {
    case 'overview':
      return (
        <LazyWorkspaceOverview
          ws={ws}
          clock={clock}
          expectedControlVersion={expectedControlVersion}
          onControlRejected={onControlRejected}
          controlObscured={controlObscured}
        />
      );
    case 'records':
      return <LazyRecordsSection ws={ws} />;
    case 'ranking':
      return <LazyRankingSection ws={ws} />;
    case 'notice':
      return <LazyNoticeSection ws={ws} />;
    case 'clar':
      return <LazyClarifySection ws={ws} />;
    case 'print':
      return <LazyPrintSection ws={ws} />;
    case 'problems':
      return null;
    default: {
      const unexpected: never = section;
      throw new TypeError(`unknown section ${String(unexpected)}`);
    }
  }
}

function ProblemBodyImpl({
  ws,
  clock,
  focus,
  problems,
  langRange,
  drafts,
  onDraftsChange,
  registerObjectiveAnswers,
  expectedControlVersion,
  controlReadOnly,
  controlReadOnlyNote,
  onControlRejected,
  preservedObjectiveRef,
  preservedTextRef,
}: {
  ws: SetWorkspace;
  clock: ExamServerClock;
  focus: ProblemFocus;
  problems: Map<number, WorkspaceProblem>;
  langRange: Record<string, string>;
  drafts: DraftMap;
  onDraftsChange: (drafts: DraftMap) => void;
  registerObjectiveAnswers: (actions: ObjectiveAnswerActions) => () => void;
  expectedControlVersion?: number;
  controlReadOnly: boolean;
  controlReadOnlyNote: string | null;
  onControlRejected?: () => void;
  preservedObjectiveRef: RefObject<ObjectivePreservedState | null>;
  preservedTextRef: RefObject<TextFillMemory | null>;
}): ReactElement {
  if (focus.mode === 'objective') {
    return (
      <LazyObjectiveKindPage
        key={ws.tid}
        ws={ws}
        group={focus.group}
        problems={problems}
        drafts={drafts}
        onDraftsChange={onDraftsChange}
        registerObjectiveAnswers={registerObjectiveAnswers}
        expectedControlVersion={expectedControlVersion}
        controlReadOnly={controlReadOnly}
        controlReadOnlyNote={controlReadOnlyNote}
        onControlRejected={onControlRejected}
        preservedStateRef={preservedObjectiveRef}
      />
    );
  }
  return (
    <LazyProgramProblemPage
      preservedTextRef={preservedTextRef}
      ws={ws}
      clock={clock}
      item={focus.item}
      problems={problems}
      langRange={langRange}
      drafts={drafts}
      onDraftsChange={onDraftsChange}
      registerObjectiveAnswers={registerObjectiveAnswers}
      expectedControlVersion={expectedControlVersion}
      controlReadOnly={controlReadOnly}
      onControlRejected={onControlRejected}
    />
  );
}

function StartConfirmDialog({
  ws,
  clock,
  confirmDisabled,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  ws: SetWorkspace;
  clock: ExamServerClock;
  confirmDisabled?: boolean;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}): ReactElement {
  const now = useClockMinuteNow(clock);
  return (
    <ConfirmDialog
      title="开始作答？"
      description={startDialogText(ws, now)}
      confirmLabel="开始作答"
      confirmDisabled={confirmDisabled}
      pending={pending}
      error={error}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  );
}

function hasPreservedUnsaved(preserved: ObjectivePreservedState | null, text: TextFillMemory | null): boolean {
  if (text && (text.request || text.code !== null || text.saving)) return true;
  if (!preserved) return false;
  if (preserved.unconfirmedDrafts.size > 0) return true;
  for (const keys of preserved.touchedKeys.values()) {
    if (keys.size > 0) return true;
  }
  return false;
}

function EndSaveBanner({
  ws,
  clock,
  owner,
  draftsLoaded,
  objectiveAnswers,
  preservedObjectiveRef,
  preservedTextRef,
  objectiveRegSeq,
  controlSnapshot,
  onControlRejected,
}: {
  ws: SetWorkspace;
  clock: ExamServerClock;
  owner: { domain: { id: string }; user: { id: number } };
  draftsLoaded: boolean;
  objectiveAnswers: RefObject<ObjectiveAnswerActions | null>;
  preservedObjectiveRef: RefObject<ObjectivePreservedState | null>;
  preservedTextRef: RefObject<TextFillMemory | null>;
  objectiveRegSeq: number;
  controlSnapshot: ExamControlSnapshot | null;
  onControlRejected?: () => void;
}): ReactElement {
  const completedDeadlineRef = useRef<string | null>(null);
  const attemptedWindowKeyRef = useRef<string | null>(null);
  const endSaving = useRef(false);
  const recovery = useRecovery();
  const [endSaveState, setEndSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [endSaveError, setEndSaveError] = useState('');
  const [retryClosed, setRetryClosed] = useState(false);

  const deadlineIso = ws.window.personalEndAt ?? ws.window.endAt;
  const endMs = Date.parse(deadlineIso);
  const controlActive = controlSnapshot !== null;
  const pausedOrBlocked = Boolean(
    controlSnapshot
    && (
      controlSnapshot.disconnectedReadOnly
      || controlSnapshot.status.paused
      || controlSnapshot.status.networkWait.waiting
      || controlSnapshot.status.obscurePaper
      || !controlSnapshot.status.canWrite
    ),
  );
  const expectedControlVersion = controlSnapshot?.status.controlVersion;

  const latestDeadlineRef = useRef(deadlineIso);
  latestDeadlineRef.current = deadlineIso;
  const prevDeadlineRef = useRef(deadlineIso);
  useEffect(() => {
    if (prevDeadlineRef.current === deadlineIso) return;
    prevDeadlineRef.current = deadlineIso;
    completedDeadlineRef.current = null;
    attemptedWindowKeyRef.current = null;
    setEndSaveState('idle');
    setEndSaveError('');
    setRetryClosed(false);
  }, [deadlineIso]);

  const hasPendingChanges = useCallback((): boolean => {
    if (objectiveAnswers.current?.hasUnsaved()) return true;
    if (hasPreservedUnsaved(preservedObjectiveRef.current, preservedTextRef.current)) return true;
    return hasPendingEndCodeDrafts(ws, owner);
  }, [ws, owner, objectiveAnswers, preservedObjectiveRef, preservedTextRef]);

  const saveBeforeEnd = useCallback(async () => {
    if (endSaving.current || pausedOrBlocked || !endSaveDue(ws, clock.now())) return;
    endSaving.current = true;
    setEndSaveState('saving');
    setEndSaveError('');
    setRetryClosed(false);
    try {
      const errors: string[] = [];
      const causes: unknown[] = [];
      const saveObjective = async () => {
        const actions = objectiveAnswers.current;
        if (actions?.hasUnsaved() && !await actions.save()) throw new Error(SAVE_HAS_NEW_EDITS);
      };
      // Both snapshots belong to the trigger instant, even if one request takes time.
      const results = await Promise.allSettled([
        saveObjective(),
        saveEndCodeDrafts(ws, owner, postJson, {
          ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
          onControlRejected,
          onAccepted: (row, rid) => {
            recovery?.official(row.pid, { kind: 'program', language: row.lang, body: row.code }, `code.${rid}`);
          },
        }),
      ]);
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') continue;
        const cause: unknown = result.reason;
        causes.push(cause);
        const message = index === 0 ? '结束前保存客观题失败。' : '结束前保存代码失败。';
        errors.push(cause instanceof Error && cause.message !== '' ? cause.message : message);
      }
      if (errors.length > 0) {
        const joined = errors.join('；');
        throw causes.length === 1 && causes[0] instanceof Error && causes[0].message !== ''
          ? causes[0]
          : new Error(joined, { cause: causes });
      }
      if (latestDeadlineRef.current === deadlineIso) {
        completedDeadlineRef.current = deadlineIso;
        setEndSaveState('saved');
      }
    } catch (cause) {
      completedDeadlineRef.current = null;
      console.error('End of round save failed', { tid: ws.tid, round: ws.officialRound?.id, cause });
      setEndSaveState('failed');
      setEndSaveError(errorText(cause));
      onControlRejected?.();
      if (!endSaveDue(ws, clock.now())) setRetryClosed(true);
    } finally {
      endSaving.current = false;
    }
  }, [ws, clock, owner, objectiveAnswers, pausedOrBlocked, expectedControlVersion, deadlineIso, onControlRejected, recovery]);

  const endSaveRef = useRef(saveBeforeEnd);
  endSaveRef.current = saveBeforeEnd;
  const hasPendingRef = useRef(hasPendingChanges);
  hasPendingRef.current = hasPendingChanges;

  const autoSaveEnabled = Boolean(
    ws.rules?.autoSaveBeforeEnd
    && ws.officialRound
    && ws.phase === 'answering'
    && Number.isFinite(endMs),
  );
  const draftsReady = draftsLoaded || !ws.urls.draftList;

  useEffect(() => {
    if (!autoSaveEnabled || !draftsReady || completedDeadlineRef.current === deadlineIso) return undefined;
    const nowMs = clock.now();
    const pendingNow = controlActive ? hasPendingRef.current() : true;
    const decision = resolveAutoSaveAction({
      autoSaveEnabled: true,
      paused: pausedOrBlocked || !ws.action.canSubmit,
      now: new Date(nowMs),
      effectiveDeadline: new Date(endMs),
      hasPendingChanges: pendingNow,
    });
    if (decision.action === 'none' || decision.action === 'suppress') return undefined;
    const attemptKey = `${deadlineIso}:${expectedControlVersion ?? 'legacy'}:${pausedOrBlocked ? 'blocked' : 'open'}`;
    if (decision.action === 'trigger_now') {
      // Wait for the remounted answer editor to register its save action.
      if (hasPreservedUnsaved(preservedObjectiveRef.current, preservedTextRef.current) && objectiveAnswers.current === null) {
        return undefined;
      }
      if (attemptedWindowKeyRef.current === attemptKey) return undefined;
      attemptedWindowKeyRef.current = attemptKey;
      void endSaveRef.current();
      return undefined;
    }
    return scheduleClockTarget(clock, decision.triggerAt.getTime(), () => {
      if (completedDeadlineRef.current === deadlineIso) return;
      if (hasPreservedUnsaved(preservedObjectiveRef.current, preservedTextRef.current) && objectiveAnswers.current === null) {
        return;
      }
      const fireDecision = resolveAutoSaveAction({
        autoSaveEnabled: true,
        paused: pausedOrBlocked || !ws.action.canSubmit,
        now: new Date(clock.now()),
        effectiveDeadline: new Date(endMs),
        hasPendingChanges: controlActive ? hasPendingRef.current() : true,
      });
      if (fireDecision.action === 'trigger_now') {
        attemptedWindowKeyRef.current = attemptKey;
        void endSaveRef.current();
      }
    });
  }, [
    autoSaveEnabled,
    draftsReady,
    clock,
    deadlineIso,
    endMs,
    pausedOrBlocked,
    ws.action.canSubmit,
    expectedControlVersion,
    controlActive,
    objectiveRegSeq,
    objectiveAnswers,
    preservedObjectiveRef,
    preservedTextRef,
  ]);

  useEffect(() => {
    if (endSaveState !== 'failed' || !autoSaveEnabled || retryClosed) return undefined;
    if (!endSaveDue(ws, clock.now())) {
      setRetryClosed(true);
      return undefined;
    }
    return scheduleClockTarget(clock, endMs, () => {
      setRetryClosed(true);
    });
  }, [endSaveState, autoSaveEnabled, retryClosed, ws, clock, endMs]);

  const canRetry = !retryClosed && !pausedOrBlocked && endSaveDue(ws, clock.now());

  return (
    <div className="shrink-0 px-3 py-2 text-xs text-fg-muted" role="status">
      {endSaveState === 'saving'
        ? '正在保存截止前答案…'
        : endSaveState === 'saved'
          ? '截止前答案已保存，之后的修改请手动保存。'
          : endSaveState === 'failed'
            ? (
              <Alert
                tone="danger"
                action={(
                  <Button size="sm" variant="secondary" disabled={!canRetry} onClick={() => { void saveBeforeEnd(); }}>
                    重试
                  </Button>
                )}
              >
                {endSaveError}
              </Alert>
            )
            : '已启用结束前保存：保持页面打开，截止前 30 秒保存届时未提交的答案。'}
    </div>
  );
}

const ProblemBody = memo(ProblemBodyImpl);

/** Inside Suspense so the fallback never counts as a usable first screen. */
function WorkspaceMounted({ tid }: { tid: string }) {
  const bs = useBootstrap();
  useVigilPage(bs.page.data, bs.domain.id, bs.user.id, tid);
  useEffect(() => {
    window.dispatchEvent(new Event('krypton:workspace'));
  }, []);
  return null;
}

function paperSyncKey(status: StudentExamControlStatus | null | undefined): string {
  if (!status) return '';
  return `${status.roundId ?? ''}:${status.paperVersion ?? 'null'}:${status.supplementPids.join(',')}`;
}

function collectWorkspacePids(ws: SetWorkspace): Set<number> {
  const pids = new Set<number>();
  for (const group of ws.groups) {
    for (const item of group.items) pids.add(item.pid);
  }
  return pids;
}

function parseBootstrapWorkspace(raw: unknown): {
  ws: SetWorkspace;
  problems: Map<number, WorkspaceProblem>;
  langRange: Record<string, string>;
} {
  const data = pageRecord(raw);
  return {
    ws: parseSetWorkspace(field(data, 'workspace')),
    problems: parseWorkspaceProblems(field(data, 'workspaceProblems')),
    langRange: parseLangRange(field(data, 'langRange')),
  };
}

export function SetWorkspacePage(): ReactElement {
  const bootstrap = useBootstrap();
  const initialBootstrap = useMemo(() => parseBootstrapWorkspace(bootstrap.page.data), [bootstrap.page.data]);
  const [liveData, setLiveData] = useState(initialBootstrap);
  const prevBootstrapRef = useRef(initialBootstrap);
  if (prevBootstrapRef.current !== initialBootstrap) {
    prevBootstrapRef.current = initialBootstrap;
    setLiveData(initialBootstrap);
  }
  const { ws: baseWs, problems, langRange } = liveData;
  const [appendNotice, setAppendNotice] = useState<{ count: number; supplement: boolean; jumpHref: string | null } | null>(null);
  const [paperSyncError, setPaperSyncError] = useState<string | null>(null);
  const [paperSyncRetrySeq, setPaperSyncRetrySeq] = useState(0);

  const initialControl = initialBootstrap.ws.examControl ?? null;
  const pollerEnabled = Boolean(
    initialControl
    && initialBootstrap.ws.mode !== 'preview'
    && !initialBootstrap.ws.practice
    && initialBootstrap.ws.locked?.reason !== 'client_only',
  );
  const legacyClock = useExamClock(bootstrap.generatedAt);
  const anchoredClock = useAnchoredExamClock(initialControl?.serverNow ?? bootstrap.generatedAt);
  const clock: ExamServerClock = pollerEnabled ? anchoredClock : legacyClock;

  const { snapshot: controlSnapshot, pollNow } = useExamControlPoller(
    pollerEnabled ? initialControl : null,
    pollerEnabled ? anchoredClock : null,
    { enabled: pollerEnabled, hasInitialProblems: initialBootstrap.problems.size > 0 },
  );

  useEffect(() => {
    if (controlSnapshot?.reloadRequired) {
      window.location.reload();
    }
  }, [controlSnapshot?.reloadRequired]);

  const syncedPaperKeyRef = useRef<string>(paperSyncKey(initialControl));
  const liveDataRef = useRef(liveData);
  liveDataRef.current = liveData;
  const activePaperKey = paperSyncKey(controlSnapshot?.status);

  useEffect(() => {
    if (!pollerEnabled || !controlSnapshot) return undefined;
    const st = controlSnapshot.status;
    if (st.obscurePaper || st.roundId === null) return undefined;
    if (activePaperKey === syncedPaperKeyRef.current) return undefined;
    const currentWs = liveDataRef.current.ws;
    const currentPids = collectWorkspacePids(currentWs);
    const hasMissingSupplementPid = st.supplementPids.some((pid) => !currentPids.has(pid));
    const versionChanged = st.paperVersion !== null && st.paperVersion !== (currentWs.examControl?.paperVersion ?? null);
    if (!versionChanged && !hasMissingSupplementPid) {
      syncedPaperKeyRef.current = activePaperKey;
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    void getJson(domainPath(currentWs.urls.overview), '获取最新试卷失败。', { signal: controller.signal })
      .then((raw) => {
        if (!active || controller.signal.aborted) return;
        const parsed = parseBootstrapWorkspace(raw);
        const beforePids = collectWorkspacePids(liveDataRef.current.ws);
        const addedPids: number[] = [];
        for (const group of parsed.ws.groups) {
          for (const item of group.items) {
            if (!beforePids.has(item.pid)) addedPids.push(item.pid);
          }
        }
        const mergedProblems = new Map(liveDataRef.current.problems);
        for (const [pid, prob] of parsed.problems.entries()) mergedProblems.set(pid, prob);
        syncedPaperKeyRef.current = activePaperKey;
        setPaperSyncError(null);
        setLiveData({
          ws: parsed.ws,
          problems: mergedProblems,
          langRange: Object.keys(parsed.langRange).length > 0 ? parsed.langRange : liveDataRef.current.langRange,
        });
        const isSupp = st.roundState === 'closed' && st.closeReason === 'student_hand_in' && st.supplementPids.length > 0;
        const jumpCount = isSupp ? st.supplementPids.length : addedPids.length;
        if (jumpCount > 0) {
          const target = isSupp
            ? firstSupplementTarget(parsed.ws)
            : (() => {
                const firstAdded = addedPids[0];
                const found = firstAdded !== undefined ? locate(parsed.ws, firstAdded) : null;
                if (!found) return null;
                return { kind: found.group.kind, q: isOnePerPageKind(found.group.kind) ? found.item.pid : null };
              })();
          const jumpHref = target
            ? (target.q !== null
                ? sectionHref(parsed.ws, 'problems', { q: target.q })
                : sectionHref(parsed.ws, 'problems', { kind: target.kind }))
            : null;
          setAppendNotice({ count: jumpCount, supplement: isSupp, jumpHref });
        }
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        setPaperSyncError(errorText(error));
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [pollerEnabled, controlSnapshot, activePaperKey, paperSyncRetrySeq]);

  const ws = useMemo(
    () => deriveEffectiveWorkspace(baseWs, controlSnapshot, clock.now()),
    [baseWs, controlSnapshot, clock],
  );
  const controlReadOnly = isControlReadOnly(controlSnapshot);
  const bannerInfo = controlBannerInfo(controlSnapshot);
  const controlObscured = controlSnapshot?.status.obscurePaper === true;
  const expectedControlVersion = controlSnapshot?.status.controlVersion;
  const triggerControlSync = useCallback(() => {
    if (pollerEnabled) void pollNow();
  }, [pollerEnabled, pollNow]);

  const locationSearch = window.location.search;
  const query = useMemo(() => {
    const searchParams = new URLSearchParams(locationSearch);
    if (ws.practice && !searchParams.has('section')) searchParams.set('section', 'problems');
    return readSection(ws.practice ? `?${searchParams.toString()}` : locationSearch);
  }, [ws.practice, locationSearch]);
  const collapsed = useColumnCollapsed(ws.tid);
  const narrow = useMediaQuery(NARROW_QUERY);
  const [drafts, setDrafts] = useState<Map<number, WsDraft>>(() => new Map());
  const [draftsLoaded, setDraftsLoaded] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [startPending, setStartPending] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [finalizePending, setFinalizePending] = useState(false);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const [finalizeUnsaved, setFinalizeUnsaved] = useState(false);
  const [switchHref, setSwitchHref] = useState<string | null>(null);
  const [switchPending, setSwitchPending] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [attendPending, setAttendPending] = useState(false);
  const [attendError, setAttendError] = useState<string | null>(null);
  const startLock = useRef(false);
  const finalizeLock = useRef(false);
  const attendLock = useRef(false);
  const switchLock = useRef(false);
  const objectiveAnswers = useRef<ObjectiveAnswerActions | null>(null);
  const finishingRedirectRef = useRef(false);
  const preservedObjectiveRef = useRef<ObjectivePreservedState | null>(null);
  const preservedTextRef = useRef<TextFillMemory | null>(null);
  const [objectiveRegSeq, setObjectiveRegSeq] = useState(0);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const prevControlReadOnlyRef = useRef(controlReadOnly);

  useEffect(() => {
    const wasReadOnly = prevControlReadOnlyRef.current;
    prevControlReadOnlyRef.current = controlReadOnly;
    if (wasReadOnly && !controlReadOnly && !controlObscured) {
      const target = lastFocusedRef.current;
      if (target && target.isConnected && !target.hasAttribute('disabled')) {
        target.focus();
      }
    }
  }, [controlReadOnly, controlObscured]);

  const registerObjectiveAnswers = useCallback((actions: ObjectiveAnswerActions) => {
    objectiveAnswers.current = actions;
    setObjectiveRegSeq((seq) => seq + 1);
    return () => {
      if (objectiveAnswers.current === actions) objectiveAnswers.current = null;
    };
  }, []);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (finishingRedirectRef.current || !objectiveAnswers.current?.hasUnsaved()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);
  const draftUrl = shouldLoadDrafts(ws) ? ws.urls.draftList : null;
  const waitingForDrafts = draftUrl !== null && !draftsLoaded;
  const recovery = useWorkspaceRecovery(
    isRecord(bootstrap.page.data) ? bootstrap.page.data.vigilPage : null,
    bootstrap.domain.id, bootstrap.user.id, ws.tid,
    ws.mode === 'client' && !ws.practice && ws.team?.role !== 'member' && !ws.locked ? clientRound(ws, true) : null,
    ws.phase === 'answering' && ws.action.canSubmit && !controlReadOnly && !controlObscured && !paperSyncError
      && !waitingForDrafts && !draftError && activePaperKey === syncedPaperKeyRef.current,
    expectedControlVersion, activePaperKey,
  );

  useEffect(() => {
    if (!draftUrl) return undefined;
    let alive = true;
    getJson(draftUrl, DRAFT_FALLBACK).then((raw) => {
      if (!alive) return;
      if (ws.officialRound !== undefined) {
        if (!isRecord(raw) || raw.roundId !== (ws.officialRound?.id ?? null)) throw new TypeError('作答轮次已变化，请刷新页面。');
      }
      const loaded = parseDraftList(raw);
      if (ws.officialRound !== undefined && [...loaded.values()].some((draft) => draft.version === undefined)) throw new TypeError('正式答案缺少版本，请刷新页面。');
      setDrafts(loaded);
      setDraftsLoaded(true);
      setDraftError(null);
    }).catch((error: unknown) => {
      if (!alive) return;
      setDraftError(errorText(error));
    });
    return () => {
      alive = false;
    };
  }, [draftUrl]);

  const onDraftsChange = useCallback((next: DraftMap) => {
    setDrafts(new Map(next));
  }, []);

  const confirmStart = () => {
    if (startLock.current || !ws.action.canStart) return;
    startLock.current = true;
    setStartPending(true);
    setStartError(null);
    void postWorkspaceStart(ws, 'start', { expectedControlVersion }).catch((error: unknown) => {
      triggerControlSync();
      startLock.current = false;
      setStartPending(false);
      setStartError(errorText(error));
    });
  };

  const confirmFinalize = (discard = false) => {
    if (waitingForDrafts || finalizeLock.current || controlReadOnly) return;
    finalizeLock.current = true;
    setFinalizePending(true);
    setFinalizeError(null);
    const url = ws.urls.finalize;
    void (async () => {
      try {
        if (!url) throw new TypeError('finalize url is missing');
        if (discard) objectiveAnswers.current?.discard();
        if (objectiveAnswers.current?.hasUnsaved()) {
          finalizeLock.current = false;
          setFinalizePending(false);
          setFinalizeUnsaved(true);
          setFinalizeError(UNSAVED_NOTE);
          return;
        }
        setFinalizeUnsaved(false);
        if (ws.officialRound !== undefined) {
          if (!ws.officialRound) throw new Error('当前作答轮次已变化，请刷新页面。');
          const body: Record<string, unknown> = expectedControlVersion === undefined
            ? { roundId: ws.officialRound.id }
            : { roundId: ws.officialRound.id, expectedControlVersion };
          await postJson(url, body, FINALIZE_FALLBACK);
        } else {
          const body = new URLSearchParams();
          if (expectedControlVersion !== undefined) body.set('expectedControlVersion', String(expectedControlVersion));
          await postForm(url, body, FINALIZE_FALLBACK);
        }
        window.location.assign(domainPath(sectionHref(ws, 'overview')));
      } catch (error) {
        triggerControlSync();
        finalizeLock.current = false;
        setFinalizePending(false);
        setFinalizeError(errorText(error));
      }
    })();
  };

  const navigateProblem = useCallback((href: string) => {
    if (switchLock.current) return;
    setSwitchError(null);
    if (objectiveAnswers.current?.hasUnsaved()) {
      setSwitchHref(href);
      return;
    }
    if (!recovery?.needsSettlement()) {
      window.location.assign(href);
      return;
    }
    switchLock.current = true;
    setSwitchPending(true);
    void recovery.beforeNavigation().then(() => {
      if (objectiveAnswers.current?.hasUnsaved()) setSwitchHref(href);
      else window.location.assign(href);
    }).catch((error: unknown) => {
      setSwitchError(errorText(error));
      setSwitchHref(href);
    }).finally(() => {
      switchLock.current = false;
      setSwitchPending(false);
    });
  }, [recovery]);

  const confirmSwitch = (save: boolean) => {
    if (switchLock.current || !switchHref) return;
    if (save && controlReadOnly) {
      setSwitchError('当前处于只读状态，不能保存答案。');
      return;
    }
    switchLock.current = true;
    setSwitchPending(true);
    setSwitchError(null);
    const href = switchHref;
    void (async () => {
      try {
        const actions = objectiveAnswers.current;
        if (!actions && !recovery?.needsSettlement()) throw new Error('答题状态已变化，请继续作答后重试。');
        if (save && actions?.hasUnsaved()) {
          if (!await actions.save()) {
            setSwitchError(SAVE_HAS_NEW_EDITS);
            return;
          }
        } else if (!save) actions?.discard();
        if (recovery?.needsSettlement()) {
          await recovery.beforeNavigation();
          if (objectiveAnswers.current?.hasUnsaved()) {
            setSwitchError('切换期间又有新的修改，请确认后再切换。');
            return;
          }
        }
        window.location.assign(href);
      } catch (error) {
        triggerControlSync();
        setSwitchError(errorText(error));
      } finally {
        switchLock.current = false;
        setSwitchPending(false);
      }
    })();
  };

  const startHomework = () => {
    if (attendLock.current) return;
    attendLock.current = true;
    setAttendPending(true);
    setAttendError(null);
    const url = ws.urls.attend;
    void (async () => {
      try {
        if (!url) throw new TypeError('attend url is missing');
        await postForm(url, new URLSearchParams({ operation: 'attend' }), ATTEND_FALLBACK);
        window.location.assign(domainPath(sectionHref(ws, 'problems')));
      } catch (error) {
        attendLock.current = false;
        setAttendPending(false);
        setAttendError(errorText(error));
      }
    })();
  };

  const openFinalize = useCallback(() => {
    const unsaved = objectiveAnswers.current?.hasUnsaved() ?? false;
    setFinalizeUnsaved(unsaved);
    setFinalizeError(unsaved ? UNSAVED_NOTE : null);
    setFinalizeOpen(true);
  }, []);

  const other = useMemo(
    () => sectionBody(ws, query.section, clock, expectedControlVersion, pollerEnabled ? triggerControlSync : undefined, controlObscured),
    [ws, query.section, clock, expectedControlVersion, pollerEnabled, triggerControlSync, controlObscured],
  );
  const focus = useMemo(() => (other === null && ws.locked === null && !controlObscured ? resolveFocus(ws, query) : null), [other, ws, query, controlObscured]);
  const practicePid = focus?.mode === 'program' && !focus.item.excluded ? focus.item.pid : undefined;
  const currentKind = focus?.group.kind ?? null;
  const currentPid = focus ? (focus.mode === 'program' ? focus.item.pid : focus.currentPid) : null;
  const column = useMemo(
    () => (currentKind !== null && !collapsed && !controlObscured ? (
      <AnswerColumn
        ws={ws}
        currentKind={currentKind}
        currentPid={currentPid}
        drafts={drafts}
        onNavigate={navigateProblem}
      />
    ) : null),
    [ws, currentKind, currentPid, drafts, navigateProblem, collapsed, controlObscured],
  );
  const answered = `${ws.totals.answered} / ${ws.totals.problemCount}`;
  const supplementMode = isSupplementMode(ws);
  const supplementPids = activeSupplementPids(ws);
  const showEndSaveBanner = !ws.practice
    && ws.rules?.autoSaveBeforeEnd === true
    && (ws.action.canSubmit || (pollerEnabled && ws.officialRound !== null && ws.officialRound !== undefined && ws.phase === 'answering'));

  let body: ReactElement;
  if (controlSnapshot?.status.readiness?.blocking.length && !controlSnapshot.status.networkWait.waiting) {
    const info = controlBannerInfo(controlSnapshot);
    body = <LockScreen icon={Monitor} title={info?.title ?? '等待考试设备就绪'} description={info?.detail} />;
  } else if (other) body = other;
  else if (ws.locked) {
    body = (
      <LockedProblems
        ws={ws}
        clock={clock}
        attendError={attendError}
        attendPending={attendPending}
        startError={startError}
        startPending={startPending}
        onStart={() => {
          setStartError(null);
          if (ws.locked?.reason !== 'retry_retake' && personallyTimed(ws)) {
            setStartOpen(true);
            return;
          }
          confirmStart();
        }}
        onAttend={startHomework}
      />
    );
  } else if (controlObscured) {
    const preStartPaused = controlSnapshot?.status.paused === true && controlSnapshot.status.roundState === null;
    body = (
      <LockScreen
        icon={Lock}
        title={preStartPaused ? '候考等待中' : '试题已暂时遮蔽'}
        description={preStartPaused
          ? '教师恢复后即可开始作答并查看试题。'
          : '终端网络锁确认期间暂不显示试题，本地修改已保留。'}
      />
    );
  } else if (waitingForDrafts) {
    body = <LockScreen icon={PenLine} title={draftError ? '无法读取已保存答案' : '正在读取已保存答案'} />;
  } else if (!focus) {
    body = <LockScreen icon={PenLine} title="还没有题目" />;
  } else {
    body = (
      <ProblemBody
        ws={ws}
        clock={clock}
        focus={focus}
        problems={problems}
        langRange={langRange}
        drafts={drafts}
        onDraftsChange={onDraftsChange}
        registerObjectiveAnswers={registerObjectiveAnswers}
        expectedControlVersion={expectedControlVersion}
        controlReadOnly={controlReadOnly}
        controlReadOnlyNote={controlReadOnly ? '当前只读，修改已保留' : null}
        onControlRejected={pollerEnabled ? triggerControlSync : undefined}
        preservedObjectiveRef={preservedObjectiveRef}
        preservedTextRef={preservedTextRef}
      />
    );
  }

  const controlBannerNode = bannerInfo ? (
    <div className="shrink-0 border-b border-line px-3 py-2" role="status">
      <Alert tone={bannerInfo.tone} title={bannerInfo.title}>
        {bannerInfo.detail}
      </Alert>
    </div>
  ) : null;

  return (
    <SetWorkspaceShell
      ws={ws}
      clock={clock}
      controlBanner={controlBannerNode}
      recovery={ws.phase === 'answering' ? recovery : null}
      section={query.section}
      practicePid={practicePid}
      onNavigate={navigateProblem}
      column={column}
      onFinalize={waitingForDrafts || controlReadOnly ? undefined : ws.mode === 'client' ? requestVigilFinish : openFinalize}
    >
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        onFocusCapture={(event) => {
          if (event.target instanceof HTMLElement) {
            lastFocusedRef.current = event.target;
          }
        }}
      >
        {draftError ? (
          <Alert tone="danger" action={<Button type="button" variant="secondary" size="sm" onClick={() => window.location.reload()}>刷新重试</Button>}>
            {draftError}
          </Alert>
        ) : null}
        {paperSyncError ? (
          <div className="shrink-0 border-b border-line px-3 py-2" role="status">
            <Alert
              tone="warning"
              action={(
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    syncedPaperKeyRef.current = '';
                    setPaperSyncRetrySeq((seq) => seq + 1);
                    triggerControlSync();
                  }}
                >
                  重试同步
                </Button>
              )}
            >
              {`同步考中新增题目失败：${paperSyncError}`}
            </Alert>
          </div>
        ) : null}
        {appendNotice ? (
          <div className="shrink-0 border-b border-line px-3 py-2" role="status">
            <Alert
              tone="info"
              action={(
                <>
                  {appendNotice.jumpHref ? (
                    <Button type="button" variant="primary" size="sm" onClick={() => navigateProblem(domainPath(appendNotice.jumpHref!))}>
                      {appendNotice.supplement ? '去补答新增题' : '查看新增题'}
                    </Button>
                  ) : null}
                  <Button type="button" variant="ghost" size="sm" onClick={() => setAppendNotice(null)}>
                    知道了
                  </Button>
                </>
              )}
            >
              {appendNotice.supplement
                ? `教师新增了 ${appendNotice.count} 道固定题，原题已锁定，当前仅可补答新增题目。`
                : `教师新增了 ${appendNotice.count} 道固定题，已追加到试卷末尾，原有作答与草稿已保留。`}
            </Alert>
          </div>
        ) : null}
        {supplementMode && query.section === 'problems' && !appendNotice ? (
          <div className="shrink-0 border-b border-info-line bg-info-soft px-3 py-1.5 text-xs text-fg" role="status">
            {`补答模式：原题已锁定只读，当前仅可补答 ${supplementPids.length} 道新增题，完成后请点右上角「交回新增题」。`}
          </div>
        ) : null}
        {showEndSaveBanner ? (
          <EndSaveBanner
            ws={ws}
            clock={clock}
            owner={bootstrap}
            draftsLoaded={draftsLoaded}
            objectiveAnswers={objectiveAnswers}
            preservedObjectiveRef={preservedObjectiveRef}
            preservedTextRef={preservedTextRef}
            objectiveRegSeq={objectiveRegSeq}
            controlSnapshot={controlSnapshot}
            onControlRejected={pollerEnabled ? triggerControlSync : undefined}
          />
        ) : null}
        {currentKind !== null && narrow && !controlObscured ? (
          <div className="shrink-0 border-b border-line bg-surface px-3 py-2">
            <AnswerChips
              ws={ws}
              currentKind={currentKind}
              currentPid={currentPid}
              drafts={drafts}
              onNavigate={navigateProblem}
            />
          </div>
        ) : null}
        <Suspense fallback={<div className="min-h-0 flex-1" aria-busy="true" />}>
          {body}
          {ws.mode === 'client' && (other || !waitingForDrafts) ? <WorkspaceMounted tid={ws.tid} /> : null}
        </Suspense>
      </div>
      {startOpen ? (
        <StartConfirmDialog
          ws={ws}
          clock={clock}
          confirmDisabled={!ws.action.canStart}
          pending={startPending}
          error={startError}
          onClose={() => { if (!startPending) setStartOpen(false); }}
          onConfirm={confirmStart}
        />
      ) : null}
      {ws.mode === 'client' && (
        <VigilFinishDialog
          page={isRecord(bootstrap.page.data) ? bootstrap.page.data.vigilPage : null}
          uid={bootstrap.user.id}
          domainId={bootstrap.domain.id}
          tid={ws.tid}
          round={clientRound(ws)}
          edit={`${expectedControlVersion}:${paperSyncKey(controlSnapshot?.status)}:${ws.phase}`}
          blocked={ws.phase === 'answering' && (waitingForDrafts || controlReadOnly)}
          onContinue={() => {
            finishingRedirectRef.current = true;
            window.location.assign(domainPath(sectionHref(ws, 'overview')));
          }}
        />
      )}
      {finalizeOpen ? (
        <ConfirmDialog
          title={supplementMode ? '交回新增题？' : '交卷？'}
          description={supplementMode
            ? `仅结束本次新增题补答（共 ${supplementPids.length} 题），原卷交卷记录与已锁定的原题作答保持不变，不开启新轮次。`
            : `交卷后不能再修改答案。已作答 ${answered}。`}
          confirmLabel={supplementMode ? '交回新增题' : '交卷'}
          confirmDisabled={controlReadOnly}
          pending={finalizePending}
          error={finalizeError}
          onClose={() => { if (!finalizePending) setFinalizeOpen(false); }}
          onConfirm={() => confirmFinalize()}
          discardLabel={supplementMode ? '放弃未保存修改并交回' : '放弃并交卷'}
          onDiscard={finalizeUnsaved ? () => confirmFinalize(true) : undefined}
        />
      ) : null}
      {switchHref ? (
        <Dialog open onOpenChange={(open) => { if (!open && !switchPending) setSwitchHref(null); }}>
          <DialogContent showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>还有未保存的答案</DialogTitle>
              <DialogDescription>切换前，请保存本题型答案或放弃修改。</DialogDescription>
            </DialogHeader>
            {switchError ? <DialogBody><Alert tone="danger">{switchError}</Alert></DialogBody> : null}
            <DialogFooter>
              <Button type="button" variant="primary" disabled={controlReadOnly} loading={switchPending} onClick={() => confirmSwitch(true)}>保存并切换</Button>
              <Button type="button" variant="secondary" disabled={switchPending} onClick={() => confirmSwitch(false)}>放弃修改并切换</Button>
              <Button type="button" variant="secondary" disabled={switchPending} onClick={() => setSwitchHref(null)}>继续作答</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </SetWorkspaceShell>
  );
}
