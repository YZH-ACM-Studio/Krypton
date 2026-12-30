import {
  DISCONNECT_READONLY_MS,
  EXAM_CONTROL_TEXT,
  isDisconnectReadOnly,
  isRecord,
  NETWORK_WAIT_REASONS,
  parseVigilReadinessView,
  VIGIL_CHECK_LABEL,
  type VigilReadinessView,
  ROUND_CLOSE_REASONS,
  STUDENT_ENTRY_STAGES,
  type ExamControlErrorCode,
  type NetworkWaitReason,
  type RoundCloseReason,
  type StudentEntryStage,
} from '@hydrooj/common';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { domainPath } from '@/lib/domain-path';
import type { AnchoredExamClock } from '@/lib/exam-server-clock';
import { getJson } from '@/pages/teach/api';

export const DEFAULT_CONTROL_POLL_MS = 5_000;
export const CONTROL_REQUEST_TIMEOUT_MS = 4_000;
export const DISCONNECT_THRESHOLD_MS = DISCONNECT_READONLY_MS;

export interface StudentExamControlNetworkWait {
  waiting: boolean;
  reason: NetworkWaitReason;
  obscurePaper: boolean;
  confirmedLockUntil: string | null;
}

export interface StudentExamControlStatus {
  domainId: string;
  tid: string;
  serverNow: string;
  controlVersion: number;
  paused: boolean;
  pausedAt: string | null;
  networkWait: StudentExamControlNetworkWait;
  entryStage: StudentEntryStage;
  roundId: string | null;
  roundNo: number | null;
  roundState: 'open' | 'closed' | null;
  closeReason: RoundCloseReason | null;
  startedAt: string | null;
  contestEndAt: string;
  baseDeadlineAt: string | null;
  effectiveDeadlineAt: string | null;
  paperVersion: number | null;
  supplementPids: number[];
  canWrite: boolean;
  canStart: boolean;
  obscurePaper: boolean;
  earlyHandInAllowed: boolean;
  statusUrl: string;
  blockReason: ExamControlErrorCode | null;
  readiness?: VigilReadinessView;
}

export interface ExamControlSnapshot {
  status: StudentExamControlStatus;
  disconnectedReadOnly: boolean;
  unconfirmedMs: number;
  lastOjConfirmedMonoMs: number;
  lastPollError: string | null;
  initialBootObscured: boolean;
  reloadRequired: boolean;
}

export interface ExamControlBannerInfo {
  tone: 'warning' | 'danger' | 'info';
  title: string;
  detail: string;
}

export interface ExamControlContextValue {
  snapshot: ExamControlSnapshot;
  clock: AnchoredExamClock;
  controlReadOnly: boolean;
  pollNow: () => Promise<void>;
}

export const ExamControlContext = createContext<ExamControlContextValue | null>(null);

export function useExamControlContext(): ExamControlContextValue | null {
  return useContext(ExamControlContext);
}

function hasKey(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new TypeError(`${path} must be a string`);
  return value;
}

function requireIso(value: unknown, path: string): string {
  const text = requireString(value, path);
  if (!Number.isFinite(Date.parse(text))) throw new TypeError(`${path} must be an ISO timestamp`);
  return text;
}

function requireNullableIso(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  return requireIso(value, path);
}

function requireNullableString(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  return requireString(value, path);
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${path} must be a boolean`);
  return value;
}

function requireNonNegInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${path} must be a non-negative integer`);
  }
  return value;
}

function requireNullableInt(value: unknown, path: string): number | null {
  if (value === null || value === undefined) return null;
  return requireNonNegInt(value, path);
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new TypeError(`${path} has invalid value`);
  }
  return value as T;
}

function isExamControlErrorCode(value: unknown): value is ExamControlErrorCode {
  return typeof value === 'string' && Object.hasOwn(EXAM_CONTROL_TEXT, value);
}

export function parseStudentExamControl(raw: unknown): StudentExamControlStatus {
  if (!isRecord(raw)) throw new TypeError('examControl must be an object');
  const nwRaw = raw.networkWait;
  if (!isRecord(nwRaw)) throw new TypeError('examControl.networkWait must be an object');
  const roundStateRaw = raw.roundState;
  if (roundStateRaw !== null && roundStateRaw !== 'open' && roundStateRaw !== 'closed') {
    throw new TypeError('examControl.roundState is invalid');
  }
  const closeReasonRaw = raw.closeReason;
  const closeReason = closeReasonRaw === null || closeReasonRaw === undefined
    ? null
    : requireEnum(closeReasonRaw, ROUND_CLOSE_REASONS, 'examControl.closeReason');
  const blockReasonRaw = raw.blockReason;
  if (blockReasonRaw !== null && blockReasonRaw !== undefined && !isExamControlErrorCode(blockReasonRaw)) {
    throw new TypeError('examControl.blockReason is invalid');
  }
  const rawSupplements = hasKey(raw, 'supplementPids') ? raw.supplementPids : [];
  if (!Array.isArray(rawSupplements)) throw new TypeError('examControl.supplementPids must be an array');
  const supplementPids = rawSupplements.map((pid, index) => {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
      throw new TypeError(`examControl.supplementPids.${index} must be a positive integer`);
    }
    return pid;
  });

  return {
    domainId: requireString(raw.domainId, 'examControl.domainId'),
    tid: requireString(raw.tid, 'examControl.tid'),
    serverNow: requireIso(raw.serverNow, 'examControl.serverNow'),
    controlVersion: requireNonNegInt(raw.controlVersion, 'examControl.controlVersion'),
    paused: requireBoolean(raw.paused, 'examControl.paused'),
    pausedAt: requireNullableIso(raw.pausedAt, 'examControl.pausedAt'),
    networkWait: {
      waiting: requireBoolean(nwRaw.waiting, 'examControl.networkWait.waiting'),
      reason: requireEnum(nwRaw.reason, NETWORK_WAIT_REASONS, 'examControl.networkWait.reason'),
      obscurePaper: requireBoolean(nwRaw.obscurePaper, 'examControl.networkWait.obscurePaper'),
      confirmedLockUntil: requireNullableIso(nwRaw.confirmedLockUntil, 'examControl.networkWait.confirmedLockUntil'),
    },
    entryStage: requireEnum(raw.entryStage, STUDENT_ENTRY_STAGES, 'examControl.entryStage'),
    roundId: requireNullableString(raw.roundId, 'examControl.roundId'),
    roundNo: requireNullableInt(raw.roundNo, 'examControl.roundNo'),
    roundState: roundStateRaw,
    closeReason,
    startedAt: requireNullableIso(raw.startedAt, 'examControl.startedAt'),
    contestEndAt: requireIso(raw.contestEndAt, 'examControl.contestEndAt'),
    baseDeadlineAt: requireNullableIso(raw.baseDeadlineAt, 'examControl.baseDeadlineAt'),
    effectiveDeadlineAt: requireNullableIso(raw.effectiveDeadlineAt, 'examControl.effectiveDeadlineAt'),
    paperVersion: requireNullableInt(raw.paperVersion, 'examControl.paperVersion'),
    supplementPids,
    canWrite: requireBoolean(raw.canWrite, 'examControl.canWrite'),
    canStart: requireBoolean(raw.canStart, 'examControl.canStart'),
    obscurePaper: requireBoolean(raw.obscurePaper, 'examControl.obscurePaper'),
    earlyHandInAllowed: requireBoolean(raw.earlyHandInAllowed, 'examControl.earlyHandInAllowed'),
    statusUrl: requireString(raw.statusUrl, 'examControl.statusUrl'),
    blockReason: blockReasonRaw ?? null,
    ...(raw.readiness === undefined ? {} : { readiness: parseVigilReadinessView(raw.readiness) }),
  };
}

function sameNumberArray(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function statusMeaningfullyChanged(prev: StudentExamControlStatus, next: StudentExamControlStatus): boolean {
  return prev.controlVersion !== next.controlVersion
    || prev.paused !== next.paused
    || prev.pausedAt !== next.pausedAt
    || prev.networkWait.waiting !== next.networkWait.waiting
    || prev.networkWait.reason !== next.networkWait.reason
    || prev.networkWait.obscurePaper !== next.networkWait.obscurePaper
    || prev.networkWait.confirmedLockUntil !== next.networkWait.confirmedLockUntil
    || prev.entryStage !== next.entryStage
    || prev.roundId !== next.roundId
    || prev.roundNo !== next.roundNo
    || prev.roundState !== next.roundState
    || prev.closeReason !== next.closeReason
    || prev.startedAt !== next.startedAt
    || prev.contestEndAt !== next.contestEndAt
    || prev.baseDeadlineAt !== next.baseDeadlineAt
    || prev.effectiveDeadlineAt !== next.effectiveDeadlineAt
    || prev.paperVersion !== next.paperVersion
    || !sameNumberArray(prev.supplementPids, next.supplementPids)
    || prev.canWrite !== next.canWrite
    || prev.canStart !== next.canStart
    || prev.obscurePaper !== next.obscurePaper
    || prev.earlyHandInAllowed !== next.earlyHandInAllowed
    || prev.blockReason !== next.blockReason
    || JSON.stringify(prev.readiness) !== JSON.stringify(next.readiness);
}

const CONTROL_MESSAGE_SET = new Set<string>(
  Object.values(EXAM_CONTROL_TEXT).map((entry) => entry.zh),
);

/** Detect whether an error message corresponds to a server exam-control rejection. */
export function isControlErrorMessage(error: unknown): boolean {
  if (!(error instanceof Error) || !error.message) return false;
  if (error.message.includes('exam_control_')) return true;
  if (CONTROL_MESSAGE_SET.has(error.message)) return true;
  return error.message.includes('暂停') || error.message.includes('网络锁') || error.message.includes('作答状态已变更');
}

export function isSupplementModeActive(status: StudentExamControlStatus): boolean {
  return status.roundState === 'closed'
    && status.closeReason === 'student_hand_in'
    && status.supplementPids.length > 0;
}

export function isProblemLockedBySupplement(
  snapshot: ExamControlSnapshot | null,
  pid: number | string | null | undefined,
): boolean {
  if (!snapshot) return false;
  const st = snapshot.status;
  if (!isSupplementModeActive(st)) return false;
  const numericPid = typeof pid === 'number'
    ? pid
    : typeof pid === 'string' && /^\d+$/.test(pid.trim())
      ? Number(pid.trim())
      : Number.NaN;
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) return true;
  return !st.supplementPids.includes(numericPid);
}

export function isControlReadOnly(snapshot: ExamControlSnapshot | null): boolean {
  if (!snapshot) return false;
  const st = snapshot.status;
  return snapshot.disconnectedReadOnly
    || st.paused
    || st.networkWait.waiting
    || st.obscurePaper
    || (st.roundState === 'open' && !st.canWrite);
}

export function isProblemControlReadOnly(
  snapshot: ExamControlSnapshot | null,
  pid: number | string | null | undefined,
): boolean {
  return isControlReadOnly(snapshot) || isProblemLockedBySupplement(snapshot, pid);
}

export function supplementLockedBannerInfo(
  snapshot: ExamControlSnapshot | null,
  pid: number | string | null | undefined,
): ExamControlBannerInfo | null {
  if (!isProblemLockedBySupplement(snapshot, pid)) return null;
  const count = snapshot?.status.supplementPids.length ?? 0;
  return {
    tone: 'info',
    title: '补答模式：原题已锁定只读',
    detail: `当前仅可补答教师考中追加的 ${count} 道新增题，原题不可编辑、自测或提交；请返回题单选择新增题作答。`,
  };
}

export function controlBannerInfo(snapshot: ExamControlSnapshot | null): ExamControlBannerInfo | null {
  if (!snapshot) return null;
  if (snapshot.disconnectedReadOnly) {
    return {
      tone: 'danger',
      title: '与服务器失联已超过 15 秒，当前已切为只读',
      detail: '本地未保存修改已保留，请勿刷新页面。恢复连接后将按服务器最新状态自动继续，倒计时不会顺延。',
    };
  }
  const st = snapshot.status;
  if (st.networkWait.waiting && st.networkWait.obscurePaper) {
    return {
      tone: 'warning',
      title: '正在等待终端确认网络锁生效',
      detail: st.networkWait.reason === 'extend_lock_expired_pending'
        ? '延时后的网络锁尚未确认生效，确认前试题已暂时遮蔽，本地修改已保留。'
        : '换机或终端网络锁确认期间试题已暂时遮蔽，确认后自动恢复。',
    };
  }
  if (st.paused && st.roundState === null) {
    return {
      tone: 'warning',
      title: '开考前已被教师暂停',
      detail: '恢复前不能开始作答或查看试题，个人计时尚未启动。',
    };
  }
  if (st.paused) {
    return {
      tone: 'warning',
      title: '教师已暂停作答',
      detail: '当前可继续阅读题面，编辑、保存、提交、自测与交卷已禁用；本地修改已保留，解除暂停后无需刷新自动恢复。',
    };
  }
  if (st.readiness?.blocking.length) {
    const names = st.readiness.blocking.map((item) => VIGIL_CHECK_LABEL[item]).join('、');
    return {
      tone: 'warning',
      title: '等待考试设备就绪',
      detail: `${names}尚未通过，复测通过后自动放行。${st.roundState === 'open' ? '本轮继续计时。' : '开卷前不启动个人计时。'}`,
    };
  }
  if (st.readiness?.warnings.length) {
    return {
      tone: 'info',
      title: '设备提醒',
      detail: `${st.readiness.warnings.map((item) => VIGIL_CHECK_LABEL[item]).join('、')}需要复查。可以继续作答，请告知监考教师。`,
    };
  }
  return null;
}

function wakeStorageKey(domainId: string, tid: string): string {
  return `krypton:exam-ctrl-wake:${domainId}:${tid}`;
}

export interface ExamControlPollerOptions {
  initialStatus: StudentExamControlStatus;
  clock: AnchoredExamClock;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  disconnectThresholdMs?: number;
  hasInitialProblems?: boolean;
  fetcher?: (url: string, signal: AbortSignal) => Promise<unknown>;
  onChange: (snapshot: ExamControlSnapshot) => void;
}

/**
 * Single authoritative lightweight control-status poller per page.
 * Only HTTP 200 OJ control-status confirmations reset the 15s disconnect timer;
 * video streams, local wall clocks, and cross-tab storage never count as confirmation.
 */
export class ExamControlPoller {
  private readonly initialDomainId: string;
  private readonly initialTid: string;
  private readonly clock: AnchoredExamClock;
  private readonly pollIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly disconnectThresholdMs: number;
  private readonly hasInitialProblems: boolean;
  private readonly initiallyUnopened: boolean;
  private readonly fetcher: (url: string, signal: AbortSignal) => Promise<unknown>;
  private readonly onChange: (snapshot: ExamControlSnapshot) => void;

  private snapshot: ExamControlSnapshot;
  private highestServerMs: number;
  private requestSeq = 0;
  private lastAcceptedSeq = 0;
  private started = false;
  private stopped = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private activeAbort: AbortController | null = null;
  private activeTimeout: ReturnType<typeof setTimeout> | null = null;
  private activeRequestSeq = 0;
  private inflight: Promise<void> | null = null;
  private removeBrowserListeners: (() => void) | null = null;

  constructor(options: ExamControlPollerOptions) {
    this.initialDomainId = options.initialStatus.domainId;
    this.initialTid = options.initialStatus.tid;
    this.clock = options.clock;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CONTROL_POLL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? CONTROL_REQUEST_TIMEOUT_MS;
    this.disconnectThresholdMs = options.disconnectThresholdMs ?? DISCONNECT_THRESHOLD_MS;
    this.hasInitialProblems = options.hasInitialProblems ?? true;
    this.initiallyUnopened = options.initialStatus.roundState === null;
    this.fetcher = options.fetcher ?? ((url, signal) => getJson(url, '获取作答控制状态失败。', { signal }));
    this.onChange = options.onChange;

    const initialMono = this.clock.monotonicNow();
    this.highestServerMs = Date.parse(options.initialStatus.serverNow);
    this.snapshot = {
      status: options.initialStatus,
      disconnectedReadOnly: false,
      unconfirmedMs: 0,
      lastOjConfirmedMonoMs: initialMono,
      lastPollError: null,
      initialBootObscured: options.initialStatus.obscurePaper,
      reloadRequired: false,
    };
  }

  current(): ExamControlSnapshot {
    return this.snapshot;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.armDisconnectTimer();
    this.scheduleNextPoll(this.pollIntervalMs);
    this.installBrowserListeners();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.disconnectTimer !== null) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    if (this.activeTimeout !== null) {
      clearTimeout(this.activeTimeout);
      this.activeTimeout = null;
    }
    if (this.activeAbort !== null) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.removeBrowserListeners) {
      this.removeBrowserListeners();
      this.removeBrowserListeners = null;
    }
  }

  checkDisconnectNow(): boolean {
    if (this.stopped) return this.snapshot.disconnectedReadOnly;
    const monoNow = this.clock.monotonicNow();
    const elapsed = Math.max(0, monoNow - this.snapshot.lastOjConfirmedMonoMs);
    const shouldBeReadOnly = isDisconnectReadOnly(
      new Date(this.snapshot.lastOjConfirmedMonoMs),
      new Date(this.snapshot.lastOjConfirmedMonoMs + elapsed),
      this.disconnectThresholdMs,
    );
    if (shouldBeReadOnly) {
      if (this.disconnectTimer !== null) {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = null;
      }
      if (!this.snapshot.disconnectedReadOnly) {
        this.snapshot = {
          ...this.snapshot,
          disconnectedReadOnly: true,
          unconfirmedMs: elapsed,
        };
        this.onChange(this.snapshot);
      }
      return true;
    }
    this.armDisconnectTimer();
    return false;
  }

  pollNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.checkDisconnectNow();
    if (this.activeTimeout !== null) {
      clearTimeout(this.activeTimeout);
      this.activeTimeout = null;
    }
    if (this.activeAbort) {
      const prevAbort = this.activeAbort;
      this.activeAbort = null;
      prevAbort.abort();
    }
    const seq = ++this.requestSeq;
    this.activeRequestSeq = seq;
    const url = domainPath(this.snapshot.status.statusUrl);
    const controller = new AbortController();
    this.activeAbort = controller;
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, this.requestTimeoutMs);
    this.activeTimeout = timeoutId;

    const run = (async () => {
      try {
        const raw = await this.fetcher(url, controller.signal);
        if (this.stopped) return;
        const incoming = parseStudentExamControl(raw);
        this.acceptResponse(incoming, seq);
      } catch (error: unknown) {
        if (this.stopped || seq !== this.activeRequestSeq) return;
        const message = error instanceof Error && error.message ? error.message : '获取作答控制状态失败。';
        this.snapshot = {
          ...this.snapshot,
          lastPollError: message,
        };
        this.checkDisconnectNow();
      } finally {
        clearTimeout(timeoutId);
        if (this.activeTimeout === timeoutId) this.activeTimeout = null;
        if (this.activeAbort === controller) this.activeAbort = null;
        if (!this.stopped && seq === this.activeRequestSeq) {
          this.scheduleNextPoll(this.pollIntervalMs);
        }
      }
    })();
    this.inflight = run;
    return run;
  }

  private acceptResponse(incoming: StudentExamControlStatus, seq: number): void {
    if (incoming.domainId !== this.initialDomainId || incoming.tid !== this.initialTid) {
      return;
    }
    const current = this.snapshot.status;
    const incomingServerMs = Date.parse(incoming.serverNow);
    // Monotonic guard: strictly discard out-of-order late stale responses.
    if (incoming.controlVersion < current.controlVersion) return;
    if (incoming.controlVersion === current.controlVersion && incomingServerMs < this.highestServerMs) return;
    if (
      incoming.controlVersion === current.controlVersion
      && incomingServerMs === this.highestServerMs
      && seq < this.lastAcceptedSeq
    ) {
      return;
    }

    const prevVersion = current.controlVersion;
    const prevDisconnected = this.snapshot.disconnectedReadOnly;
    const prevReload = this.snapshot.reloadRequired;
    const changed = statusMeaningfullyChanged(current, incoming);

    this.lastAcceptedSeq = seq;
    if (incomingServerMs > this.highestServerMs) this.highestServerMs = incomingServerMs;
    const confirmedMono = this.clock.monotonicNow();
    this.clock.sync(incoming.serverNow);

    const reloadRequired = prevReload || (
      (this.snapshot.initialBootObscured || (this.initiallyUnopened && incoming.roundId !== null))
      && !this.hasInitialProblems
      && !incoming.obscurePaper
      && !incoming.paused
      && (incoming.roundState === 'open' || isSupplementModeActive(incoming))
    );

    this.snapshot = {
      ...this.snapshot,
      status: incoming,
      disconnectedReadOnly: false,
      unconfirmedMs: 0,
      lastOjConfirmedMonoMs: confirmedMono,
      lastPollError: null,
      reloadRequired,
    };
    this.armDisconnectTimer();

    if (incoming.controlVersion > prevVersion) {
      try {
        window.localStorage.setItem(wakeStorageKey(this.initialDomainId, this.initialTid), String(incoming.controlVersion));
      } catch {
        // Storage wake-up is best-effort only; never blocks status update.
      }
    }

    if (changed || prevDisconnected || reloadRequired !== prevReload) {
      this.onChange(this.snapshot);
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped) return;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollNow();
    }, delayMs);
  }

  private armDisconnectTimer(): void {
    if (this.stopped) return;
    if (this.disconnectTimer !== null) clearTimeout(this.disconnectTimer);
    const elapsed = Math.max(0, this.clock.monotonicNow() - this.snapshot.lastOjConfirmedMonoMs);
    const remaining = Math.max(0, this.disconnectThresholdMs - elapsed);
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      this.checkDisconnectNow();
    }, remaining);
  }

  private installBrowserListeners(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onWake = () => {
      if (this.stopped) return;
      this.checkDisconnectNow();
      void this.pollNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onWake();
    };
    const key = wakeStorageKey(this.initialDomainId, this.initialTid);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key) return;
      // Cross-tab signal only nudges an authoritative OJ poll; never trusted as confirmation.
      onWake();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onWake);
    window.addEventListener('online', onWake);
    window.addEventListener('storage', onStorage);
    this.removeBrowserListeners = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('online', onWake);
      window.removeEventListener('storage', onStorage);
    };
  }
}

export interface UseExamControlPollerOptions {
  enabled?: boolean;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  disconnectThresholdMs?: number;
  hasInitialProblems?: boolean;
}

export function useExamControlPoller(
  initialStatus: StudentExamControlStatus | null,
  clock: AnchoredExamClock | null,
  options: UseExamControlPollerOptions = {},
): { snapshot: ExamControlSnapshot | null; pollNow: () => Promise<void> } {
  const enabled = options.enabled !== false && initialStatus !== null && clock !== null;
  const [snapshot, setSnapshot] = useState<ExamControlSnapshot | null>(() => {
    if (!enabled || !initialStatus || !clock) return null;
    return {
      status: initialStatus,
      disconnectedReadOnly: false,
      unconfirmedMs: 0,
      lastOjConfirmedMonoMs: clock.monotonicNow(),
      lastPollError: null,
      initialBootObscured: initialStatus.obscurePaper,
      reloadRequired: false,
    };
  });
  const pollerRef = useRef<ExamControlPoller | null>(null);
  const pollIntervalMs = options.pollIntervalMs;
  const requestTimeoutMs = options.requestTimeoutMs;
  const disconnectThresholdMs = options.disconnectThresholdMs;
  const hasInitialProblems = options.hasInitialProblems;

  useEffect(() => {
    if (!enabled || !initialStatus || !clock) {
      pollerRef.current = null;
      setSnapshot(null);
      return undefined;
    }
    const poller = new ExamControlPoller({
      initialStatus,
      clock,
      pollIntervalMs,
      requestTimeoutMs,
      disconnectThresholdMs,
      hasInitialProblems,
      onChange: (next) => {
        setSnapshot(next);
      },
    });
    pollerRef.current = poller;
    setSnapshot(poller.current());
    poller.start();
    return () => {
      poller.stop();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [enabled, initialStatus, clock, pollIntervalMs, requestTimeoutMs, disconnectThresholdMs, hasInitialProblems]);

  const pollNow = useCallback(async () => {
    if (!pollerRef.current) return;
    await pollerRef.current.pollNow();
  }, []);

  return { snapshot, pollNow };
}
