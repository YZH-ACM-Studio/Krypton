/**
 * Typed Vigil dashboard client. Calls Vigil server's REST endpoints.
 *
 * Token + base URL come from OJ's `/api/admin/vigil/dashboard-token` (see
 * packages/hydrooj/src/handler/vigil-integration.ts:VigilDashboardTokenHandler).
 * We fetch a short-lived token on first use and cache it for the page session.
 *
 * Error model:
 *   - `VigilOfflineError`: server unreachable, misconfigured, or returning
 *     non-JSON (e.g. OJ SPA fallback HTML when the path is wrong). Pages
 *     should detect this and render a friendly "service offline" empty state
 *     INSTEAD of raw error text.
 *   - Other Error: real business error (4xx with parseable JSON body).
 */

import { isRecord } from '@hydrooj/common';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';

export class VigilOfflineError extends Error {
  readonly reason: 'not_configured' | 'auth_error' | 'network' | 'non_json' | 'token_failed' | 'server_5xx';
  readonly detail?: string;
  readonly status?: number;
  constructor(reason: VigilOfflineError['reason'], detail?: string, status?: number) {
    super(`Vigil offline: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'VigilOfflineError';
    this.reason = reason;
    this.detail = detail;
    this.status = status;
  }
}

export interface VigilDashboardCredentials {
  token: string;
  vigilBaseUrl: string;
  vigilWsUrl: string;
  expiresAt: number;
}

let cached: VigilDashboardCredentials | null = null;
let inFlightToken: Promise<VigilDashboardCredentials> | null = null;
let tokenGeneration = 0;

/** Narrow an unknown caught value down to a human-readable detail string. */
function errorDetail(e: unknown): string | undefined {
  return e instanceof Error ? e.message : undefined;
}

export function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError';
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function assertNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw createAbortError();
}

function looksLikeUrl(v: string | null | undefined): boolean {
  if (!v || typeof v !== 'string') return false;
  return /^https?:\/\//i.test(v.trim());
}

function looksLikeWsUrl(v: string | null | undefined): boolean {
  if (!v || typeof v !== 'string') return false;
  return /^wss?:\/\//i.test(v.trim());
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  assertNotAborted(signal);
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function fetchDashboardToken(): Promise<VigilDashboardCredentials> {
  const generation = tokenGeneration;
  let res: Response;
  try {
    res = await fetchHydroResponse('/api/admin/vigil/dashboard-token', {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
  } catch (e) {
    throw new VigilOfflineError('token_failed', errorDetail(e));
  }
  if (!res.ok) {
    const detail = await readHydroResponseError(res, 'OJ 访问令牌获取失败');
    if (res.status === 401 || res.status === 403) {
      throw new VigilOfflineError('auth_error', detail, res.status);
    }
    throw new VigilOfflineError('token_failed', detail, res.status);
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new VigilOfflineError('token_failed', 'non-JSON token response');
  }
  if (!isRecord(raw)) {
    throw new VigilOfflineError('token_failed', 'invalid token response');
  }
  const vigilBaseUrl = typeof raw.vigilBaseUrl === 'string' ? raw.vigilBaseUrl.trim() : '';
  if (!looksLikeUrl(vigilBaseUrl)) {
    throw new VigilOfflineError('not_configured', 'vigilBaseUrl is empty or invalid');
  }
  if (typeof raw.token !== 'string') {
    throw new VigilOfflineError('token_failed', 'token is missing');
  }
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : Date.now() + 300_000;
  const vigilWsUrl = typeof raw.vigilWsUrl === 'string' ? raw.vigilWsUrl.trim() : '';
  const credentials: VigilDashboardCredentials = {
    token: raw.token,
    vigilBaseUrl,
    vigilWsUrl,
    expiresAt,
  };
  if (generation !== tokenGeneration) throw createAbortError();
  cached = credentials;
  return credentials;
}

async function getToken(signal?: AbortSignal): Promise<VigilDashboardCredentials> {
  assertNotAborted(signal);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached;
  if (!inFlightToken) {
    const pending = fetchDashboardToken().finally(() => {
      if (inFlightToken === pending) {
        inFlightToken = null;
      }
    });
    inFlightToken = pending;
  }
  return await raceWithAbort(inFlightToken, signal);
}

/**
 * Fetch and validate dashboard credentials (including the `ws://` / `wss://`
 * WebSocket URL) via the shared single-flight token cache.
 */
export async function getVigilDashboardCredentials(signal?: AbortSignal): Promise<VigilDashboardCredentials> {
  const credentials = await getToken(signal);
  if (!looksLikeWsUrl(credentials.vigilWsUrl)) {
    throw new VigilOfflineError('not_configured', 'vigilWsUrl is empty or invalid');
  }
  return credentials;
}

function stripHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export class VigilHttpError extends Error {
  constructor(method: string, path: string, readonly status: number, readonly detail: string) {
    super(`Vigil ${method} ${path}: ${status} ${detail.slice(0, 200)}`);
  }
}

async function vigilFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const signal = init.signal ?? undefined;
  assertNotAborted(signal);
  const tk = await getToken(signal);
  assertNotAborted(signal);
  const url = `${tk.vigilBaseUrl}${path}`;
  let res: Response;
  try {
    res = await fetchHydroResponse(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-KVS-Token': tk.token,
        ...(init.headers || {}),
      },
    });
  } catch (e) {
    if (isAbortError(e) || signal?.aborted) {
      throw isAbortError(e) ? e : createAbortError();
    }
    // Reset cached token: maybe baseUrl changed.
    invalidateVigilTokenCache();
    throw new VigilOfflineError('network', errorDetail(e));
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    // Likely OJ fallback HTML — treat as offline.
    invalidateVigilTokenCache();
    throw new VigilOfflineError('non_json', `content-type=${contentType.slice(0, 40)}`);
  }

  if (res.status >= 500) {
    let body = '';
    try {
      body = await res.text();
    } catch (error) {
      body = errorDetail(error) ?? '无法读取错误响应';
    }
    throw new VigilOfflineError('server_5xx', stripHtml(body));
  }

  if (!res.ok) {
    if ((res.status === 401 || res.status === 403) && cached === tk) invalidateVigilTokenCache();
    let bodyMsg = '';
    try {
      const body: unknown = await res.json();
      const detail = isRecord(body) ? body.detail ?? body.message : undefined;
      bodyMsg = typeof detail === 'string' ? detail : JSON.stringify(body);
    } catch (error) {
      bodyMsg = errorDetail(error) ?? '无法解析错误响应';
    }
    throw new VigilHttpError(init.method || 'GET', path, res.status, bodyMsg);
  }

  return await res.json();
}

// ─── Read APIs ────────────────────────────────────────────────────────────

export interface VigilClient {
  client_id: string;
  hostname?: string;
  status: string;
  last_seen_at: string;
  exam_session_id?: string;
}

export interface VigilEvent {
  event_id: string;
  client_id: string;
  exam_session_id: string | null;
  category: string;
  severity: string;
  message: string;
  occurrence_count: number;
  status: string;
  first_seen_at: string;
  last_seen_at: string;
}

export interface VigilApproval {
  id: string;
  machine_id: string;
  oj_contest_id: string;
  student_id_input: string;
  real_name_input: string;
  matched_oj_user_id: number | null;
  is_unknown: boolean;
  takeover_session_id?: string | null;
  is_machine_transfer?: boolean;
  previous_machine_id?: string | null;
  previous_machine_online?: boolean | null;
  previous_machine_last_seen_at?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'timed_out';
  created_at: string;
}

export interface VigilExamSession {
  id: string;
  machine_id: string;
  oj_user_id: number;
  oj_contest_id: string;
  oj_domain_id?: string;
  status: string;
  began_at: string;
  closed_at: string | null;
  close_reason?: string | null;
  is_temporary_user: boolean;
}

export interface VigilRequestOptions {
  signal?: AbortSignal;
}

export async function fetchClients(options?: VigilRequestOptions): Promise<VigilClient[]> {
  return await vigilFetch<VigilClient[]>('/api/clients', options?.signal ? { signal: options.signal } : undefined);
}
export async function fetchEvents(params: Record<string, string> = {}, options?: VigilRequestOptions): Promise<VigilEvent[]> {
  const qs = new URLSearchParams(params).toString();
  return await vigilFetch<VigilEvent[]>(`/api/events${qs ? `?${qs}` : ''}`, options?.signal ? { signal: options.signal } : undefined);
}

export type VigilEventCursor = Pick<VigilEvent, 'event_id' | 'last_seen_at'>;

export async function listContestEvents(contestId: string, before?: VigilEventCursor, options?: VigilRequestOptions) {
  const pageSize = 100;
  const query = new URLSearchParams({ limit: String(pageSize + 1) });
  if (before) {
    query.set('beforeId', before.event_id);
    query.set('beforeLastTs', before.last_seen_at);
  }
  const rows = await vigilFetch<VigilEvent[]>(
    `/api/admin/vigil/proctor/contests/${encodeURIComponent(contestId)}/events?${query}`,
    options?.signal ? { signal: options.signal } : undefined,
  );
  const items = rows.slice(0, pageSize);
  const last = items.at(-1);
  const next = rows.length > pageSize && last ? { event_id: last.event_id, last_seen_at: last.last_seen_at } : undefined;
  return { items, next };
}

export interface FetchApprovalsOptions {
  signal?: AbortSignal;
}

export async function fetchApprovals(
  contestId?: string,
  includeResolved = true,
  options: FetchApprovalsOptions = {},
): Promise<VigilApproval[]> {
  const { signal } = options;
  const page = (status: 'pending' | 'resolved', beforeId?: string) => {
    assertNotAborted(signal);
    const query = new URLSearchParams({ status });
    if (contestId !== undefined) query.set('contestId', contestId);
    if (beforeId) query.set('beforeId', beforeId);
    return vigilFetch<VigilApproval[]>(`/api/approvals?${query}`, signal ? { signal } : undefined);
  };
  const pending: VigilApproval[] = [];
  let before: string | undefined;
  for (;;) {
    assertNotAborted(signal);
    const rows = await page('pending', before);
    assertNotAborted(signal);
    pending.push(...rows);
    if (rows.length < 200) break;
    const next = rows.at(-1)?.id;
    if (!next || next === before) throw new Error('审批列表分页未推进');
    before = next;
  }
  if (!includeResolved) return pending;
  assertNotAborted(signal);
  const recent = await page('resolved');
  assertNotAborted(signal);
  const resolvedIds = new Set(recent.map((row) => row.id));
  return [...pending.filter((row) => !resolvedIds.has(row.id)), ...recent];
}
export async function approveRequest(id: string, asTemporary: boolean, reviewerOjUserId?: number): Promise<unknown> {
  return await vigilFetch(`/api/approvals/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: JSON.stringify({ asTemporary, reviewerOjUserId }),
  });
}
export async function rejectRequest(id: string, reason: string, reviewerOjUserId?: number): Promise<unknown> {
  return await vigilFetch(`/api/approvals/${encodeURIComponent(id)}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason, reviewerOjUserId }),
  });
}
export async function fetchExamSessions(contestId?: string, options?: VigilRequestOptions): Promise<VigilExamSession[]> {
  const query = contestId === undefined ? '' : `?oj_contest_id=${encodeURIComponent(contestId)}`;
  return await vigilFetch<VigilExamSession[]>(`/api/exam-sessions${query}`, options?.signal ? { signal: options.signal } : undefined);
}
export async function invalidateExamSession(sessionId: string, reason: string, proctorOjUserId?: number): Promise<unknown> {
  return await vigilFetch(`/api/exam-sessions/${encodeURIComponent(sessionId)}/invalidate`, {
    method: 'POST',
    body: JSON.stringify({ reason, proctorOjUserId }),
  });
}
export async function resetStudentFinishSession(sessionId: string, proctorOjUserId?: number): Promise<unknown> {
  return await vigilFetch('/api/proctor/reset-student-finish', {
    method: 'POST',
    body: JSON.stringify({ sessionId, proctorOjUserId }),
  });
}

/* ─── Phase 1 monitoring extensions ────────────────────────────────────── */
/*
 * The endpoints below are served by vigil-server under
 *   /api/admin/vigil/proctor/*
 * and authenticated with the same dashboard token used by getToken().
 * They are referenced from the new "卡片墙 + 抽屉 + 直播" monitoring UI
 * (pages/vigil/*).
 */

/** UI-friendly status enum surfaced to the card wall. */
export type VigilStudentStatus =
  | 'online'
  | 'anomaly'
  | 'offline'
  | 'disconnected'
  | 'locked'
  /** Terminal session (submitted/invalidated/closed/force_closed/transferred). */
  | 'ended';

/** Severity bands shared by the events / event_added stream / proctor UI. */
export type VigilEventSeverity = 'info' | 'low' | 'medium' | 'warning' | 'high' | 'error' | 'critical';

export function isVigilAnomalySeverity(severity: VigilEventSeverity): boolean {
  return (
    severity === 'medium' ||
    severity === 'warning' ||
    severity === 'high' ||
    severity === 'error' ||
    severity === 'critical'
  );
}

export interface VigilEvidenceStatus {
  pending: number;
  oldestAt: string | null;
  reportedAt: string;
  lowSpace: boolean;
  gapCount: number;
  reviewSince: string | null;
  reviewUntil: string | null;
}

function isReportTime(value: unknown): value is string {
  return typeof value === 'string' && value.endsWith('Z') && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

function validEvidence(status: VigilEvidenceStatus): boolean {
  return Number.isSafeInteger(status.pending) && status.pending >= 0
    && Number.isSafeInteger(status.gapCount) && status.gapCount >= 0 && typeof status.lowSpace === 'boolean'
    && isReportTime(status.reportedAt) && (status.pending === 0 ? status.oldestAt === null : isReportTime(status.oldestAt))
    && (status.reviewSince === null ? status.reviewUntil === null
      : isReportTime(status.reviewSince) && isReportTime(status.reviewUntil) && status.reviewUntil >= status.reviewSince);
}

export interface VigilStudentCard {
  evidence?: VigilEvidenceStatus | null;
  /** Stable per-machine identity used everywhere else in this API. */
  machineId: string;
  /** Exact Vigil session represented by this card; used for unknown-student evidence scope. */
  examSessionId: string;
  /** Incremented on each contest binding, including returns to the same contest. */
  bindingEpoch?: number;
  /** OJ uid resolved by the server when the student enters. */
  uid?: number;
  /** Display name (real name if available, otherwise login handle). */
  name: string;
  /** Student id (学号). */
  studentId?: string;
  /** Computed status — see §7.4 of CLIENT_PROCTOR_MONITORING_DESIGN. */
  status: VigilStudentStatus;
  /**
   * When status === 'ended', the specific terminal reason in Chinese
   *  (已主动交卷 / 已作废 / 已换机 / 被强制结束 / 已结束). Null otherwise.
   */
  endedReason?: string | null;
  /** Most recent screenshot thumb URL (typed below, in case server omits). */
  recentScreenshotUrl?: string | null;
  /** ISO timestamp of the most recent screenshot. */
  recentScreenshotAt?: string | null;
  /** Recent anomalies for this session and its pre-login monitoring events. */
  eventCount: number;
  /** Wall-clock seconds since the student entered the exam. */
  examSeconds?: number;
  /** Last heartbeat from the client (ISO). */
  lastHeartbeat?: string | null;
  /** Stream state — drives the 屏/摄/录 toggles in the drawer. */
  streamState?: {
    screen?: 'started' | 'stopped' | 'failed';
    camera?: 'started' | 'stopped' | 'failed';
  };
  /** Whether DVR recording is enabled for this contest (mirrors contest field). */
  recordEnabled?: boolean;
  /** 手动录制开关。实际推流状态由监看租约返回。 */
  manualRecording?: boolean;
  /** Locked metadata, when status = "locked". */
  lockedAt?: string | null;
  lockedBy?: number | null;
  /** LINK.1 / ROOM.3 single-student deadline, pause, seat, finish-pending & sync projection. */
  personalEndAt?: string | null;
  baseEndAt?: string | null;
  answerPaused?: boolean;
  controlVersion?: number | null;
  roundNo?: number | null;
  roundCloseReason?: string | null;
  seatLabel?: string | null;
  classroomName?: string | null;
  finishPending?: boolean;
  closeReason?: string | null;
  deadlineSyncStatus?: 'synced' | 'pending' | 'failed' | 'not_required' | null;
  deadlineSyncError?: string | null;
  expectedControlVersion?: number | null;
  /** Never assume true unless real client execution confirmation arrived. */
  clientConfirmed?: boolean;
  /** Latest OJ vigilSync projection if fetched from /student-controls or synced from control panel. */
  vigilSync?: StudentControlProjectionVigilSync | null;
  /** LINK.2 / LINK.3 single-machine network window execution & terminal confirmation projection. */
  networkWindowStatus?: VigilNetworkWindowStatus | null;
  networkDesiredLockUntil?: string | null;
  networkConfirmedLockUntil?: string | null;
  networkWindowRevision?: number | null;
  networkProjectionRevision?: number | null;
  networkClientConfirmed?: boolean;
  networkFailureReason?: string | null;
  oldEndpointReleasePending?: boolean;
  oldEndpointPendingMachines?: string[];
}

export type VigilNetworkWindowStatus =
  | 'not_sent'
  | 'sent'
  | 'unknown'
  | 'failed'
  | 'applied'
  | 'awaiting_release'
  | 'released'
  | 'capability_not_supported';

export interface VigilNetworkWindowUpdateMsg {
  type: 'network_window_update';
  contestId: string;
  machineId: string;
  endpointId: string;
  activityId: string;
  desiredOperation: 'adjust' | 'release' | null;
  executionStatus: VigilNetworkWindowStatus;
  clientConfirmed: boolean;
  desiredWindowRevision: number;
  confirmedWindowRevision: number;
  projectionRevision: number | null;
  baseHardEndAt: string | null;
  desiredHardEndAt: string | null;
  confirmedLockUntil: string | null;
  failureReason: string | null;
  retryCount: number;
  alertSuppressedCount: number;
  affectedUids: number[];
  isAlert: boolean;
}

export interface StudentControlProjectionVigilSync {
  syncStatus: 'synced' | 'pending' | 'failed' | 'not_required';
  stage?: 'not_required' | 'synced' | 'session_mismatch' | 'vigil_sync_failed';
  expectedControlVersion: number;
  sessionId?: string | null;
  machineId?: string | null;
  clientConfirmed: boolean;
  deliveryState?: 'session_updated' | 'no_active_session_cached' | 'stale_ignored' | null;
  conflictDetail?: string | null;
  errorReason: string | null;
  httpStatus?: number | null;
  updatedAt?: string;
}

export interface VigilStudentControlUpdateMsg {
  type: 'student_control_update';
  contestId: string;
  machineId: string | null;
  examSessionId: string | null;
  uid: number;
  personalEndAt: string | null;
  baseEndAt: string | null;
  answerPaused: boolean;
  controlVersion: number;
  roundNo: number | null;
  roundCloseReason: string | null;
  seatLabel: string | null;
  deadlineSyncStatus: 'synced' | 'pending' | 'failed' | 'not_required' | null;
  deadlineSyncError: string | null;
  expectedControlVersion: number | null;
  finishPending: boolean;
  clientConfirmed: boolean;
}

function parseOptionalDeadlineSyncStatus(
  value: unknown,
): 'synced' | 'pending' | 'failed' | 'not_required' | null {
  if (value === 'synced' || value === 'pending' || value === 'failed' || value === 'not_required') {
    return value;
  }
  return null;
}

function parseOptionalNetworkWindowStatus(value: unknown): VigilNetworkWindowStatus | null {
  if (
    value === 'not_sent'
    || value === 'sent'
    || value === 'unknown'
    || value === 'failed'
    || value === 'applied'
    || value === 'awaiting_release'
    || value === 'released'
    || value === 'capability_not_supported'
  ) {
    return value;
  }
  return null;
}

/** Narrow a raw WS message to VigilNetworkWindowUpdateMsg without mutating use-vigil-socket.ts. */
export function parseVigilNetworkWindowUpdate(raw: unknown): VigilNetworkWindowUpdateMsg | null {
  if (!isRecord(raw) || raw.type !== 'network_window_update') return null;
  if (typeof raw.contestId !== 'string' || !raw.contestId.trim()) return null;
  const endpointId =
    typeof raw.endpointId === 'string' && raw.endpointId.trim()
      ? raw.endpointId.trim()
      : (typeof raw.machineId === 'string' && raw.machineId.trim() ? raw.machineId.trim() : '');
  if (!endpointId) return null;
  const executionStatus = parseOptionalNetworkWindowStatus(raw.executionStatus);
  if (!executionStatus) return null;
  if (
    typeof raw.desiredWindowRevision !== 'number'
    || !Number.isSafeInteger(raw.desiredWindowRevision)
    || raw.desiredWindowRevision < 0
  ) {
    return null;
  }
  const confirmedWindowRevision =
    typeof raw.confirmedWindowRevision === 'number'
    && Number.isSafeInteger(raw.confirmedWindowRevision)
    && raw.confirmedWindowRevision >= 0
      ? raw.confirmedWindowRevision
      : 0;
  const rawProjRev = raw.projectionRevision ?? raw.networkProjectionRevision;
  const projectionRevision =
    typeof rawProjRev === 'number'
    && Number.isSafeInteger(rawProjRev)
    && rawProjRev >= 0
      ? rawProjRev
      : null;
  const desiredOperation =
    raw.desiredOperation === 'adjust' || raw.desiredOperation === 'release'
      ? raw.desiredOperation
      : null;
  const affectedUids: number[] = [];
  if (Array.isArray(raw.affectedUids)) {
    for (const item of raw.affectedUids) {
      if (typeof item === 'number' && Number.isSafeInteger(item) && item > 0 && !affectedUids.includes(item)) {
        affectedUids.push(item);
      }
    }
  }
  return {
    type: 'network_window_update',
    contestId: raw.contestId.trim(),
    machineId: endpointId,
    endpointId,
    activityId: typeof raw.activityId === 'string' ? raw.activityId : '',
    desiredOperation,
    executionStatus,
    clientConfirmed: raw.clientConfirmed === true,
    desiredWindowRevision: raw.desiredWindowRevision,
    confirmedWindowRevision,
    projectionRevision,
    baseHardEndAt: typeof raw.baseHardEndAt === 'string' ? raw.baseHardEndAt : null,
    desiredHardEndAt: typeof raw.desiredHardEndAt === 'string' ? raw.desiredHardEndAt : null,
    confirmedLockUntil: typeof raw.confirmedLockUntil === 'string' ? raw.confirmedLockUntil : null,
    failureReason: typeof raw.failureReason === 'string' ? raw.failureReason : null,
    retryCount:
      typeof raw.retryCount === 'number' && Number.isSafeInteger(raw.retryCount) && raw.retryCount >= 0
        ? raw.retryCount
        : 0,
    alertSuppressedCount:
      typeof raw.alertSuppressedCount === 'number'
      && Number.isSafeInteger(raw.alertSuppressedCount)
      && raw.alertSuppressedCount >= 0
        ? raw.alertSuppressedCount
        : 0,
    affectedUids,
    isAlert: raw.isAlert === true,
  };
}

function shouldKeepExistingNetworkWindow(
  existingWindowRev: number | null,
  existingProjRev: number | null,
  incomingWindowRev: number | null,
  incomingProjRev: number | null,
): boolean {
  if (existingWindowRev === null) return false;
  if (incomingWindowRev === null) return true;
  if (existingWindowRev !== incomingWindowRev) {
    return existingWindowRev > incomingWindowRev;
  }
  if (existingProjRev !== null && incomingProjRev !== null) {
    return existingProjRev > incomingProjRev;
  }
  if (existingProjRev !== null && incomingProjRev === null) {
    return true;
  }
  return false;
}

/**
 * Apply a WS network_window_update monotonically to a student card:
 * - Matching machineId updates its own terminal lock status atomically using
 *   (desiredWindowRevision, projectionRevision) ordering (so online drift degrades cleanly).
 * - Another machine releasing this student's lease updates oldEndpointReleasePending cleanly
 *   without touching the current active machine's own lock status (A14).
 */
export function applyNetworkWindowUpdateToCard(
  card: VigilStudentCard,
  msg: VigilNetworkWindowUpdateMsg,
): VigilStudentCard {
  if (card.machineId === msg.endpointId) {
    const existingWindowRev =
      typeof card.networkWindowRevision === 'number' ? card.networkWindowRevision : null;
    const existingProjRev =
      typeof card.networkProjectionRevision === 'number' ? card.networkProjectionRevision : null;
    if (
      shouldKeepExistingNetworkWindow(
        existingWindowRev,
        existingProjRev,
        msg.desiredWindowRevision,
        msg.projectionRevision,
      )
    ) {
      return card;
    }
    return {
      ...card,
      networkWindowStatus: msg.executionStatus,
      networkDesiredLockUntil: msg.desiredHardEndAt ?? card.networkDesiredLockUntil ?? null,
      networkConfirmedLockUntil: msg.confirmedLockUntil,
      networkWindowRevision: msg.desiredWindowRevision,
      networkProjectionRevision: msg.projectionRevision,
      networkClientConfirmed: msg.clientConfirmed === true,
      networkFailureReason: msg.failureReason,
    };
  }
  if (
    msg.desiredOperation === 'release'
    && card.uid != null
    && msg.affectedUids.includes(card.uid)
  ) {
    const existingMachines = Array.isArray(card.oldEndpointPendingMachines)
      ? [...card.oldEndpointPendingMachines]
      : [];
    const hasEndpoint = existingMachines.includes(msg.endpointId);
    let nextMachines = existingMachines;
    if (msg.executionStatus === 'released' && msg.clientConfirmed) {
      if (hasEndpoint) {
        nextMachines = existingMachines.filter((ep) => ep !== msg.endpointId);
      }
    } else if (
      msg.executionStatus === 'awaiting_release'
      || msg.executionStatus === 'sent'
      || msg.executionStatus === 'failed'
      || msg.executionStatus === 'unknown'
      || msg.executionStatus === 'not_sent'
    ) {
      if (!hasEndpoint) {
        nextMachines = [...existingMachines, msg.endpointId].sort();
      }
    }
    const nextPending = nextMachines.length > 0;
    if (
      nextPending === (card.oldEndpointReleasePending === true)
      && nextMachines.length === existingMachines.length
    ) {
      return card;
    }
    return {
      ...card,
      oldEndpointReleasePending: nextPending,
      oldEndpointPendingMachines: nextMachines,
    };
  }
  return card;
}

/** Narrow a raw WS message to VigilStudentControlUpdateMsg without mutating use-vigil-socket.ts. */
export function parseVigilStudentControlUpdate(raw: unknown): VigilStudentControlUpdateMsg | null {
  if (!isRecord(raw) || raw.type !== 'student_control_update') return null;
  if (typeof raw.contestId !== 'string' || !raw.contestId.trim()) return null;
  if (typeof raw.uid !== 'number' || !Number.isSafeInteger(raw.uid) || raw.uid <= 0) return null;
  if (typeof raw.controlVersion !== 'number' || !Number.isSafeInteger(raw.controlVersion) || raw.controlVersion < 0) {
    return null;
  }
  const roundNo = typeof raw.roundNo === 'number' && Number.isSafeInteger(raw.roundNo) && raw.roundNo >= 1
    ? raw.roundNo
    : null;
  const expectedControlVersion = (
    typeof raw.expectedControlVersion === 'number'
    && Number.isSafeInteger(raw.expectedControlVersion)
    && raw.expectedControlVersion >= 0
  )
    ? raw.expectedControlVersion
    : null;
  return {
    type: 'student_control_update',
    contestId: raw.contestId,
    machineId: typeof raw.machineId === 'string' && raw.machineId.trim() ? raw.machineId : null,
    examSessionId: typeof raw.examSessionId === 'string' && raw.examSessionId.trim() ? raw.examSessionId : null,
    uid: raw.uid,
    personalEndAt: typeof raw.personalEndAt === 'string' ? raw.personalEndAt : null,
    baseEndAt: typeof raw.baseEndAt === 'string' ? raw.baseEndAt : null,
    answerPaused: raw.answerPaused === true,
    controlVersion: raw.controlVersion,
    roundNo,
    roundCloseReason: typeof raw.roundCloseReason === 'string' ? raw.roundCloseReason : null,
    seatLabel: typeof raw.seatLabel === 'string' ? raw.seatLabel : null,
    deadlineSyncStatus: parseOptionalDeadlineSyncStatus(raw.deadlineSyncStatus),
    deadlineSyncError: typeof raw.deadlineSyncError === 'string' ? raw.deadlineSyncError : null,
    expectedControlVersion,
    finishPending: raw.finishPending === true,
    clientConfirmed: raw.clientConfirmed === true,
  };
}

/**
 * Apply a WS student_control_update monotonically by controlVersion while
 * strictly respecting examSessionId / machineId binding.
 */
export function applyStudentControlUpdateToCard(
  card: VigilStudentCard,
  msg: VigilStudentControlUpdateMsg,
): VigilStudentCard {
  if (card.uid !== msg.uid) return card;
  if (msg.examSessionId !== null && card.examSessionId !== msg.examSessionId) return card;
  if (msg.examSessionId === null && msg.machineId !== null && card.machineId !== msg.machineId) return card;
  if (typeof card.controlVersion === 'number' && msg.controlVersion < card.controlVersion) return card;
  return {
    ...card,
    personalEndAt: msg.personalEndAt,
    baseEndAt: msg.baseEndAt ?? card.baseEndAt ?? null,
    answerPaused: msg.answerPaused,
    controlVersion: msg.controlVersion,
    roundNo: msg.roundNo !== null ? msg.roundNo : card.roundNo ?? null,
    roundCloseReason: msg.roundCloseReason,
    seatLabel: msg.seatLabel ?? card.seatLabel ?? null,
    deadlineSyncStatus: msg.deadlineSyncStatus ?? card.deadlineSyncStatus ?? null,
    deadlineSyncError: msg.deadlineSyncError,
    expectedControlVersion: msg.expectedControlVersion ?? msg.controlVersion,
    finishPending: msg.finishPending,
    clientConfirmed: msg.clientConfirmed === true,
  };
}

export interface StudentControlProjectionPatch {
  uid: number;
  effectiveDeadlineAt: string | null;
  baseDeadlineAt: string | null;
  paused: boolean;
  controlVersion: number;
  roundNo: number | null;
  closeReason: string | null;
  seatLabel?: string | null;
  classroomName?: string | null;
  vigilSync?: StudentControlProjectionVigilSync | null;
}

/** Monotonically merge OJ /student-controls projection or latest snapshot onto a Vigil card. */
export function applyStudentControlProjectionToCard(
  card: VigilStudentCard,
  projection: StudentControlProjectionPatch,
): VigilStudentCard {
  if (card.uid !== projection.uid) return card;
  if (typeof card.controlVersion === 'number' && projection.controlVersion < card.controlVersion) return card;
  const sameVersion = typeof card.controlVersion === 'number' && projection.controlVersion === card.controlVersion;
  const nextVigilSync = projection.vigilSync
    ? {
      ...projection.vigilSync,
      clientConfirmed: projection.vigilSync.clientConfirmed === true || (sameVersion && card.clientConfirmed === true),
    }
    : (sameVersion ? (card.vigilSync ?? null) : null);
  return {
    ...card,
    personalEndAt: projection.effectiveDeadlineAt,
    baseEndAt: projection.baseDeadlineAt ?? card.baseEndAt ?? null,
    answerPaused: projection.paused,
    controlVersion: projection.controlVersion,
    roundNo: projection.roundNo,
    roundCloseReason: projection.closeReason,
    seatLabel: projection.seatLabel ?? card.seatLabel ?? null,
    classroomName: projection.classroomName ?? card.classroomName ?? null,
    ...(nextVigilSync
      ? {
        vigilSync: nextVigilSync,
        deadlineSyncStatus: nextVigilSync.syncStatus,
        deadlineSyncError: nextVigilSync.errorReason,
        expectedControlVersion: nextVigilSync.expectedControlVersion,
        clientConfirmed: nextVigilSync.clientConfirmed === true,
      }
      : sameVersion
        ? {
          deadlineSyncStatus: card.deadlineSyncStatus ?? null,
          deadlineSyncError: card.deadlineSyncError ?? null,
          expectedControlVersion: card.expectedControlVersion ?? projection.controlVersion,
          clientConfirmed: card.clientConfirmed === true,
        }
        : {}),
  };
}

/**
 * Merge a freshly polled Vigil StudentCard against the previously rendered card
 * for the SAME (examSessionId, uid) and any cached OJ /student-controls projection.
 * Fresh Vigil telemetry (status/heartbeat/examSeconds/events/streamState) always wins,
 * while control fields advance strictly monotonically by controlVersion and preserve
 * OJ-authoritative fields (vigilSync, classroomName, seatLabel) omitted by Vigil.
 */
export function mergeMonotonicStudentListCard(
  incoming: VigilStudentCard,
  existing: VigilStudentCard | undefined,
  cachedProjection?: StudentControlProjectionPatch | null,
): VigilStudentCard {
  let merged: VigilStudentCard = incoming;
  const sameStudentSession = Boolean(
    existing
    && existing.examSessionId === incoming.examSessionId
    && existing.uid === incoming.uid,
  );
  if (sameStudentSession && existing) {
    const existingVer = typeof existing.controlVersion === 'number' ? existing.controlVersion : null;
    const incomingVer = typeof incoming.controlVersion === 'number' ? incoming.controlVersion : null;
    if (existingVer !== null && (incomingVer === null || existingVer > incomingVer)) {
      merged = {
        ...incoming,
        personalEndAt: existing.personalEndAt,
        baseEndAt: existing.baseEndAt,
        answerPaused: existing.answerPaused,
        controlVersion: existing.controlVersion,
        roundNo: existing.roundNo,
        roundCloseReason: existing.roundCloseReason,
        seatLabel: existing.seatLabel ?? incoming.seatLabel ?? null,
        classroomName: existing.classroomName ?? incoming.classroomName ?? null,
        deadlineSyncStatus: existing.deadlineSyncStatus,
        deadlineSyncError: existing.deadlineSyncError,
        expectedControlVersion: existing.expectedControlVersion,
        clientConfirmed: existing.clientConfirmed === true,
        vigilSync: existing.vigilSync ?? null,
      };
    } else if (existingVer !== null && incomingVer === existingVer) {
      merged = {
        ...incoming,
        personalEndAt: incoming.personalEndAt ?? existing.personalEndAt,
        baseEndAt: incoming.baseEndAt ?? existing.baseEndAt,
        answerPaused: incoming.answerPaused ?? existing.answerPaused,
        seatLabel: incoming.seatLabel ?? existing.seatLabel ?? null,
        classroomName: incoming.classroomName ?? existing.classroomName ?? null,
        deadlineSyncStatus: incoming.deadlineSyncStatus ?? existing.deadlineSyncStatus ?? null,
        deadlineSyncError: incoming.deadlineSyncError ?? existing.deadlineSyncError ?? null,
        expectedControlVersion: incoming.expectedControlVersion ?? existing.expectedControlVersion ?? incomingVer,
        clientConfirmed: incoming.clientConfirmed === true || existing.clientConfirmed === true,
        vigilSync: incoming.vigilSync ?? existing.vigilSync ?? null,
      };
    } else if (existing.classroomName && !incoming.classroomName) {
      merged = { ...incoming, classroomName: existing.classroomName };
    }
    const existingNetRev =
      typeof existing.networkWindowRevision === 'number' ? existing.networkWindowRevision : null;
    const existingNetProjRev =
      typeof existing.networkProjectionRevision === 'number' ? existing.networkProjectionRevision : null;
    const incomingNetRev =
      typeof incoming.networkWindowRevision === 'number' ? incoming.networkWindowRevision : null;
    const incomingNetProjRev =
      typeof incoming.networkProjectionRevision === 'number' ? incoming.networkProjectionRevision : null;
    if (
      shouldKeepExistingNetworkWindow(
        existingNetRev,
        existingNetProjRev,
        incomingNetRev,
        incomingNetProjRev,
      )
    ) {
      merged = {
        ...merged,
        networkWindowStatus: existing.networkWindowStatus ?? null,
        networkDesiredLockUntil: existing.networkDesiredLockUntil ?? null,
        networkConfirmedLockUntil: existing.networkConfirmedLockUntil ?? null,
        networkWindowRevision: existingNetRev,
        networkProjectionRevision: existingNetProjRev,
        networkClientConfirmed: existing.networkClientConfirmed === true,
        networkFailureReason: existing.networkFailureReason ?? null,
      };
    } else if (incomingNetRev !== null) {
      merged = {
        ...merged,
        networkWindowStatus: incoming.networkWindowStatus ?? null,
        networkDesiredLockUntil: incoming.networkDesiredLockUntil ?? null,
        networkConfirmedLockUntil: incoming.networkConfirmedLockUntil ?? null,
        networkWindowRevision: incomingNetRev,
        networkProjectionRevision: incomingNetProjRev,
        networkClientConfirmed: incoming.networkClientConfirmed === true,
        networkFailureReason: incoming.networkFailureReason ?? null,
      };
    }
  }
  if (cachedProjection && merged.uid != null && cachedProjection.uid === merged.uid) {
    merged = applyStudentControlProjectionToCard(merged, cachedProjection);
  }
  return merged;
}

/** Monotonically merge a freshly fetched Vigil listContestStudents page with previous items & OJ cache. */
export function mergeMonotonicStudentListResponse(
  incoming: VigilStudentListResponse,
  previous: VigilStudentListResponse | null,
  cachedProjectionsByUid: Readonly<Record<string, StudentControlProjectionPatch>> = {},
): VigilStudentListResponse {
  const prevBySession = new Map<string, VigilStudentCard>();
  if (previous) {
    for (const item of previous.items) {
      prevBySession.set(item.examSessionId, item);
    }
  }
  const items = incoming.items.map((card) => {
    const existing = prevBySession.get(card.examSessionId);
    const cachedProjection = card.uid != null ? cachedProjectionsByUid[String(card.uid)] : undefined;
    return mergeMonotonicStudentListCard(card, existing, cachedProjection);
  });
  return { ...incoming, items };
}

export interface VigilStudentListResponse {
  items: VigilStudentCard[];
  page: number;
  pageSize: number;
  total: number;
  /** Recipients across the entire contest, independent of filters and pagination. */
  audienceCounts: Record<NonNullable<ProctorCommandRequest['audienceFilter']>, number>;
  /** Counts for the filtered card list. */
  counters: {
    online: number;
    anomaly: number;
    offline: number;
    disconnected: number;
    locked: number;
    ended: number;
    total: number;
  };
}

export interface VigilStudentEvent {
  eventId: string;
  machineId: string;
  type: string;
  severity: VigilEventSeverity;
  summary: string;
  payload?: Record<string, unknown>;
  count: number;
  firstTs: string;
  lastTs: string;
  ts: string;
  screenshotId?: string | null;
}

export interface VigilRecording {
  recordingId: string;
  machineId: string;
  uid?: number;
  examSessionId?: string | null;
  streamType: 'screen' | 'camera';
  filename: string;
  url: string;
  size: number;
  durationMs: number;
  startTs: string;
  endTs: string;
}

export function recordingBelongsToStudent(recording: VigilRecording, student: VigilStudentCard): boolean {
  if (student.uid != null) return recording.uid === student.uid;
  return recording.examSessionId === student.examSessionId;
}

export interface RecordingDownloadScope {
  recordingId?: string;
  ojUserId?: number;
  examSessionId?: string;
}

interface RecordingDownloadToken {
  dl: string;
  expiresAt: string;
  href: string;
  count: number;
  totalBytes: number;
}

export async function requestRecordingDownload(
  cid: string,
  scope: RecordingDownloadScope,
  actor: { uid: number; displayName: string },
): Promise<string> {
  const token = await vigilFetch<RecordingDownloadToken>(
    `/api/admin/vigil/proctor/contests/${encodeURIComponent(cid)}/download-token`,
    {
      method: 'POST',
      body: JSON.stringify({ ...scope, actor }),
    },
  );
  const dashboard = await getToken();
  return `${dashboard.vigilBaseUrl}/api/admin/vigil/proctor${token.href}?dl=${encodeURIComponent(token.dl)}`;
}

export function prepareBrowserDownload(): Window {
  const target = window.open('about:blank', '_blank');
  if (!target) throw new Error('浏览器阻止了下载窗口，请允许此站点打开新窗口后重试。');
  target.opener = null;
  target.document.title = '录像下载';
  target.document.body.textContent = '正在准备录像下载；若服务端拒绝请求，错误详情会显示在此页。';
  return target;
}

export function startBrowserDownload(url: string, target: Window): void {
  target.location.replace(url);
}

export interface RecordingDeleteScope {
  cid: string;
  ojUserId?: number;
  examSessionId?: string;
  recordingId?: string;
}

export interface RecordingDeletePreview {
  intent: string;
  expiresAt: string;
  scope: 'contest' | 'student' | 'unknown_session' | 'recording';
  contestTitle: string;
  count: number;
  totalBytes: number;
}

export interface RecordingDeleteResult {
  ok: boolean;
  deleted: number;
  missing: number;
  failures: Array<{ recordingId: string; error: string }>;
}

export async function previewRecordingDelete(scope: RecordingDeleteScope): Promise<RecordingDeletePreview> {
  const query = new URLSearchParams({ cid: scope.cid });
  if (scope.ojUserId != null) query.set('ojUserId', String(scope.ojUserId));
  if (scope.examSessionId) query.set('examSessionId', scope.examSessionId);
  if (scope.recordingId) query.set('recordingId', scope.recordingId);
  const response = await fetchHydroResponse(`/api/admin/vigil/recordings/delete-preview?${query}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, '录像删除预检失败'));
  return await response.json() as RecordingDeletePreview;
}

export async function executeRecordingDelete(
  scope: RecordingDeleteScope,
  intent: string,
  confirmTitle?: string,
): Promise<RecordingDeleteResult> {
  const form = new URLSearchParams({ cid: scope.cid, intent });
  if (scope.ojUserId != null) form.set('ojUserId', String(scope.ojUserId));
  if (scope.examSessionId) form.set('examSessionId', scope.examSessionId);
  if (scope.recordingId) form.set('recordingId', scope.recordingId);
  if (confirmTitle != null) form.set('confirmTitle', confirmTitle);
  const response = await fetchHydroResponse('/api/admin/vigil/recordings/delete', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body: form,
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, '录像删除失败'));
  return await response.json() as RecordingDeleteResult;
}

export function proctorTarget(student: VigilStudentCard) {
  if (!student.bindingEpoch) throw new VigilSessionChangedError();
  return { targetMachineId: student.machineId, expectedSessionId: student.examSessionId, bindingEpoch: student.bindingEpoch };
}

export type ProctorCommand = {
  command: string;
  payload?: Record<string, unknown>;
  reason?: string;
  actor?: { uid?: number; displayName?: string };
} & (
  | { targetMachineId: string; expectedSessionId: string; bindingEpoch: number; audienceFilter?: never }
  | { audienceFilter: 'all' | 'online' | 'anomaly'; targetMachineId?: never }
  | { targetMachineIds: string[]; targetMachineId?: never; audienceFilter?: never }
  | { retryCommandIds: string[]; targetMachineId?: never; audienceFilter?: never }
);

export type ProctorCommandRequest = ProctorCommand & { contestId: string };

export interface ProctorSkippedTarget {
  machine_id: string;
  reason: string;
}

export interface ProctorCommandResponse {
  /** Command IDs correspond positionally to targets. */
  command_ids: string[];
  targets: string[];
  /** Machine IDs reached by the server. Execution results arrive over WebSocket. */
  pushed: string[];
  offline: string[];
  failed: string[];
  unknown: string[];
  skipped: number;
  skipped_targets?: ProctorSkippedTarget[];
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === 'string' && id.length > 0) && new Set(value).size === value.length;
}

function parseSkippedTargets(value: unknown): ProctorSkippedTarget[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError('监考命令响应中的跳过目标格式无效');
  const parsed: ProctorSkippedTarget[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.machine_id !== 'string' || !item.machine_id || typeof item.reason !== 'string' || !item.reason) {
      throw new TypeError('监考命令响应中的跳过目标格式无效');
    }
    parsed.push({ machine_id: item.machine_id, reason: item.reason });
  }
  return parsed;
}

export async function sendProctorCommandV2(body: ProctorCommandRequest, signal?: AbortSignal): Promise<ProctorCommandResponse> {
  if (body.targetMachineId && (!body.expectedSessionId || !body.bindingEpoch)) throw new TypeError('缺少学生考试会话，请刷新后重新选择学生');
  const response = await vigilFetch('/api/admin/vigil/proctor/commands', {
    signal,
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (!isRecord(response)) throw new TypeError('监考命令响应格式错误');
  const { command_ids: ids, targets, pushed, offline, failed, unknown: uncertain, skipped } = response;
  if (!isIdList(ids) || !isIdList(targets) || ids.length !== targets.length) {
    throw new TypeError('监考命令响应中的命令编号与目标列表无效');
  }
  if (!isIdList(pushed) || !isIdList(offline) || !isIdList(failed) || !isIdList(uncertain)) {
    throw new TypeError('监考命令响应缺少推送结果');
  }
  const skippedTargets = parseSkippedTargets(response.skipped_targets);
  if (typeof skipped !== 'number' || skipped < 0) {
    throw new TypeError('监考命令响应中的推送对象与目标不一致');
  }
  const expected = 'retryCommandIds' in body ? body.retryCommandIds.length : targets.length;
  const countedSkips = 'retryCommandIds' in body ? skipped + (skippedTargets?.length ?? 0) : skipped;
  const pending = new Set(targets);
  if (
    targets.length + countedSkips !== expected ||
    (body.targetMachineId && (targets.length !== 1 || targets[0] !== body.targetMachineId)) ||
    [...pushed, ...offline, ...failed, ...uncertain].some((id) => !pending.delete(id)) ||
    pending.size
  ) {
    throw new TypeError('监考命令响应中的推送对象与目标不一致');
  }
  return {
    command_ids: ids,
    targets,
    pushed,
    offline,
    failed,
    unknown: uncertain,
    skipped,
    ...(skippedTargets !== undefined ? { skipped_targets: skippedTargets } : {}),
  };
}

export interface ListStudentsParams {
  page?: number;
  pageSize?: number;
  /** Comma-joined status filter, e.g. "anomaly,offline". */
  status?: string;
  /** Free-text query against name + studentId. */
  q?: string;
  /** Server-side sort key; defaults to "student_id". */
  sort?: 'status_priority' | 'student_id' | 'name' | 'exam_time' | 'event_count';
}

export async function listContestStudents(
  contestId: string,
  params: ListStudentsParams = {},
  options?: VigilRequestOptions,
): Promise<VigilStudentListResponse> {
  const qs = new URLSearchParams();
  if (params.page) qs.set('page', String(params.page));
  if (params.pageSize) qs.set('page_size', String(params.pageSize));
  if (params.status) qs.set('status', params.status);
  if (params.q) qs.set('q', params.q);
  if (params.sort) qs.set('sort', params.sort);
  const suffix = qs.toString() ? `?${qs}` : '';
  const response = await vigilFetch<VigilStudentListResponse>(
    `/api/admin/vigil/proctor/contests/${encodeURIComponent(contestId)}/students${suffix}`,
    options?.signal ? { signal: options.signal } : undefined,
  );
  const counts = response.audienceCounts;
  if (!counts || ![counts.all, counts.online, counts.anomaly].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= counts.all)) {
    throw new TypeError('监考服务返回的本场群发人数无效');
  }
  if (!Array.isArray(response.items) || response.items.some((item) => item.evidence != null && !validEvidence(item.evidence))) {
    throw new TypeError('监考服务返回的证据上传状态无效');
  }
  return response;
}

export interface ListStudentEventsParams {
  expectedSessionId: string;
  bindingEpoch: number;
  signal?: AbortSignal;
  /** ISO timestamp; only events with ts > since are returned. */
  since?: string;
  limit?: number;
}

export async function listStudentEvents(contestId: string, machineId: string, params: ListStudentEventsParams): Promise<VigilStudentEvent[]> {
  if (!params.expectedSessionId || !params.bindingEpoch) throw new VigilSessionChangedError();
  const qs = new URLSearchParams({ expectedSessionId: params.expectedSessionId, bindingEpoch: String(params.bindingEpoch) });
  if (params.since) qs.set('since', params.since);
  if (params.limit) qs.set('limit', String(params.limit));
  try {
    type Row = VigilStudentEvent & { examSessionId: string; bindingEpoch: number };
    const rows = await vigilFetch<Row[]>(
      `/api/admin/vigil/proctor/contests/${encodeURIComponent(contestId)}/students/${encodeURIComponent(machineId)}/events?${qs}`,
      { signal: params.signal },
    );
    if (!Array.isArray(rows) || rows.some((row) => row.machineId !== machineId
      || row.examSessionId !== params.expectedSessionId || row.bindingEpoch !== params.bindingEpoch)) {
      throw new VigilSessionChangedError();
    }
    return rows;
  } catch (error) {
    if (error instanceof VigilHttpError && [404, 409].includes(error.status)) throw new VigilSessionChangedError();
    throw error;
  }
}

export interface ListContestRecordingsOptions {
  signal?: AbortSignal;
  streamType?: string;
}

export async function listContestRecordings(
  contestId: string,
  options: ListContestRecordingsOptions = {},
): Promise<VigilRecording[]> {
  const { signal, streamType } = options;
  const result: VigilRecording[] = [];
  const seen = new Set<string>();
  const query = new URLSearchParams({ limit: '200' });
  if (streamType) query.set('streamType', streamType);
  for (;;) {
    assertNotAborted(signal);
    const page = await vigilFetch<VigilRecording[]>(
      `/api/admin/vigil/proctor/contests/${encodeURIComponent(contestId)}/recordings?${query}`,
      signal ? { signal } : undefined,
    );
    assertNotAborted(signal);
    if (!Array.isArray(page) || page.length > 200) throw new Error('录像列表分页响应无效，请重试。');
    for (const recording of page) {
      if (!recording?.recordingId || seen.has(recording.recordingId)) {
        throw new Error('录像列表分页重复，无法确认完整性，请刷新后重试。');
      }
      seen.add(recording.recordingId);
      result.push(recording);
    }
    if (page.length < 200) return result;
    const last = page[page.length - 1];
    if (!last.startTs || !Number.isFinite(Date.parse(last.startTs))) throw new Error('录像分页时间无效，无法继续加载。');
    query.set('beforeStartTs', last.startTs);
    query.set('beforeRecordingId', last.recordingId);
  }
}

/**
 * Resolve the absolute thumbnail URL for a screenshot on Vigil/Server.
 *
 * Falls back to `/api/screenshots/{sid}/thumbnail` if vigilBaseUrl is not yet
 * cached (caller should ensure a `getToken()` happened first).
 */
export function vigilThumbUrl(screenshotId: string): string {
  const baseUrl = (cached?.vigilBaseUrl || '').replace(/\/+$/, '');
  return `${baseUrl}/api/screenshots/${encodeURIComponent(screenshotId)}/thumbnail`;
}

/** Absolute URL for the full-res screenshot image on Vigil/Server. */
export function vigilScreenshotUrl(screenshotId: string): string {
  const baseUrl = (cached?.vigilBaseUrl || '').replace(/\/+$/, '');
  const token = cached?.token ? `?token=${encodeURIComponent(cached.token)}` : '';
  return `${baseUrl}/api/screenshots/${encodeURIComponent(screenshotId)}/image${token}`;
}

/** Build the URL that the recording playback player should load. */
export function buildRecordingUrl(filename: string): string {
  return `/vigil-hls/recordings/${filename}`;
}

/** Local recordings stay on `/vigil-hls`. A file kept on another origin uses that origin's URL. */
export function recordingPlaybackUrl(recording: { url?: string | null; filename: string }): string {
  const url = recording.url || '';
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  return buildRecordingUrl(recording.filename);
}

/**
 * Returns the currently cached dashboard token base URL — primarily so the
 * live-player can pre-warm the token before opening, since HLS.js fetches
 * happen outside our `vigilFetch` interceptor.
 */
export function getCachedVigilBaseUrl(): string | null {
  return cached?.vigilBaseUrl || null;
}

/** Force a token refresh on next call — used after token failure. */
export function invalidateVigilTokenCache(): void {
  tokenGeneration += 1;
  cached = null;
  inFlightToken = null;
}

/** Pre-fetch the dashboard token, e.g. before opening an HLS player. */
export async function ensureVigilToken(): Promise<string> {
  const tk = await getToken();
  return tk.token;
}

/* ─── On-demand stream leases and media nodes ─────────────────────────── */

export type VigilStreamMode = 'record' | 'manual' | 'watch' | 'legacy';
export type VigilWatchStatus = 'starting' | 'live' | 'failed';
export type VigilWatchFailure =
  | 'client_offline'
  | 'wall_limit'
  | 'live_disabled'
  | 'no_media_node'
  | 'publish_failed'
  | 'no_video_timeout'
  | 'session_changed'
  | 'session_not_active';

export interface VigilWatchState {
  leaseId: string;
  status: VigilWatchStatus;
  reason: VigilWatchFailure | null;
  detail: string;
  mode: VigilStreamMode;
  recording: boolean;
  streams: { screen: string | null; camera: string | null };
  renewAfterMs: number;
  leaseTtlMs: number;
}

export interface VigilMediaNode {
  serverId: string;
  deviceId: string;
  ip: string;
  rtmp: string[];
  http: string[];
  api: string[];
  updatedAt: string | null;
  registered: boolean;
  apiReachable: boolean | null;
  streams: number | null;
  cpuPercent: number | null;
}

export interface VigilMediaNodes {
  configured: boolean;
  healthy: number;
  total: number;
  error: 'redis_unavailable' | null;
  nodes: VigilMediaNode[];
}

export interface VigilActor {
  uid: number;
  displayName: string;
}

export class VigilSessionChangedError extends Error {
  constructor() {
    super('考试会话已变更，请关闭窗口后重新选择考生。');
    this.name = 'VigilSessionChangedError';
  }
}

/** Renew returned 404: the lease is gone and the caller must watch again. */
export class VigilLeaseLostError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'VigilLeaseLostError';
  }
}

export async function watchStudentStream(
  contestId: string,
  machineId: string,
  expectedSessionId: string,
  bindingEpoch: number,
  actor: VigilActor,
): Promise<VigilWatchState> {
  if (!bindingEpoch || !expectedSessionId) throw new VigilSessionChangedError();
  return await vigilFetch<VigilWatchState>('/api/admin/vigil/proctor/streams/watch', {
    method: 'POST',
    body: JSON.stringify({ contestId, machineId, expectedSessionId, bindingEpoch, actor }),
  });
}

export async function renewStudentStream(leaseId: string): Promise<VigilWatchState> {
  try {
    return await vigilFetch<VigilWatchState>(
      `/api/admin/vigil/proctor/streams/watch/${encodeURIComponent(leaseId)}/renew`,
      { method: 'POST' },
    );
  } catch (error) {
    if (error instanceof VigilHttpError && error.status === 404) throw new VigilLeaseLostError('lease_not_found');
    throw error;
  }
}

/** Best-effort. pagehide cannot surface errors, and an unknown lease is success. */
export async function releaseStudentStream(leaseId: string): Promise<void> {
  try {
    await vigilFetch(
      `/api/admin/vigil/proctor/streams/watch/${encodeURIComponent(leaseId)}`,
      { method: 'DELETE', keepalive: true },
    );
  } catch (error) {
    if (error instanceof VigilHttpError && error.status === 404) return;
    console.warn('[vigil.live] lease release failed', {
      reason: error instanceof VigilOfflineError ? error.reason
        : error instanceof VigilHttpError ? error.status : errorDetail(error),
    });
  }
}

export async function setManualRecording(
  contestId: string,
  machineId: string,
  expectedSessionId: string,
  bindingEpoch: number,
  enabled: boolean,
  actor: VigilActor,
): Promise<{ ok: boolean; requested: boolean }> {
  try {
    if (!bindingEpoch || !expectedSessionId) throw new VigilSessionChangedError();
    return await vigilFetch<{ ok: boolean; requested: boolean }>('/api/admin/vigil/proctor/streams/record', {
      method: 'POST',
      body: JSON.stringify({ contestId, machineId, expectedSessionId, bindingEpoch, enabled, actor }),
    });
  } catch (error) {
    if (error instanceof VigilHttpError && (
      (error.status === 409 && error.detail === 'session_changed')
      || (error.status === 404 && error.detail === 'session_not_found')
    )) throw new VigilSessionChangedError();
    throw error;
  }
}

export async function getMediaNodes(): Promise<VigilMediaNodes> {
  return await vigilFetch<VigilMediaNodes>('/api/admin/vigil/proctor/media/nodes');
}
