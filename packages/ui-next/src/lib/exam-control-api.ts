import {
  EXAM_CONTROL_TEXT,
  isExamControlAction,
  isRoundCloseReason,
  type ExamControlAction,
  type FeedbackOpenedFacts,
  type NetworkWaitReason,
  type RoundCloseReason,
  type StudentEntryStage,
  type TeachType,
} from '@hydrooj/common';
import type { BadgeTone } from '@/components/ui/badge';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, presentHydroResponseError } from '@/lib/error-presenter';

export type ExamControlVigilSyncStatus = 'not_required' | 'synced' | 'pending' | 'failed';
export type ExamControlVigilSyncStage = 'not_required' | 'synced' | 'session_mismatch' | 'vigil_sync_failed';
export type ExamControlVigilDeliveryState = 'session_updated' | 'no_active_session_cached' | 'stale_ignored';

export interface ExamControlVigilSyncRecord {
  syncStatus: ExamControlVigilSyncStatus;
  stage: ExamControlVigilSyncStage;
  expectedControlVersion: number;
  sessionId: string | null;
  machineId: string | null;
  clientConfirmed: boolean;
  deliveryState: ExamControlVigilDeliveryState | null;
  conflictDetail: string | null;
  errorReason: string | null;
  httpStatus: number | null;
  updatedAt: string;
}

export interface ExamControlNetworkWait {
  waiting: boolean;
  reason: NetworkWaitReason;
  obscurePaper: boolean;
  confirmedLockUntil: string | null;
  endpointId: string | null;
  oldEndpointReleasePending: boolean;
}

export interface ExamControlTimeSnapshot {
  serverNow: string;
  contestEndAt: string;
  postExamBufferMs: number;
  contestBufferEndAt: string;
  baseDeadline: string | null;
  effectiveDeadline: string | null;
  browserUnlockAt: string | null;
  remainingMs: number;
}

export interface ExamControlStateSummaryJson {
  paused: boolean;
  controlVersion: number;
  roundNo: number | null;
  roundState: 'open' | 'closed' | null;
  closeReason: RoundCloseReason | null;
  effectiveDeadline: string | null;
}

export interface ExamControlRecentOp {
  operationId: string;
  action: ExamControlAction;
  actorUid: number;
  appliedAt: string;
  expectedRoundNo: number | null;
  extendMinutes?: number;
  targetDeadline?: string;
  expectedSessionId?: string | null;
  beforeState: ExamControlStateSummaryJson;
  afterState: ExamControlStateSummaryJson;
}

export interface StudentControlSnapshot {
  domainId: string;
  tid: string;
  uid: number;
  firstEnteredAt: string | null;
  paused: boolean;
  pausedAt: string | null;
  pausedBy: number | null;
  controlVersion: number;
  networkWait: ExamControlNetworkWait;
  vigilSync: ExamControlVigilSyncRecord | null;
  entryStage: StudentEntryStage;
  roundNo: number | null;
  roundState: 'open' | 'closed' | null;
  closeReason: RoundCloseReason | null;
  timeSnapshot: ExamControlTimeSnapshot;
  allowedActions: ExamControlAction[];
  feedbackFacts: FeedbackOpenedFacts;
  recentOps: ExamControlRecentOp[];
}

export interface ExamControlActionResultJson {
  ok: boolean;
  action: ExamControlAction;
  uid?: number;
  targetUid?: number;
  operationId: string;
  appliedAt: string;
  controlVersion: number;
  idempotentReplay?: boolean;
  entryStage: StudentEntryStage;
  paused: boolean;
  roundNo: number | null;
  closeReason: RoundCloseReason | null;
  timeSnapshot: ExamControlTimeSnapshot;
  allowedActions: ExamControlAction[];
  denyCode?: string;
  denyMessage?: string;
  networkSyncState?: 'not_required' | 'pending' | 'applied' | 'failed' | 'unknown';
  vigilSync?: ExamControlVigilSyncRecord | null;
}

export interface ExamControlActionResponse {
  ok: boolean;
  targetUid?: number;
  result: ExamControlActionResultJson;
  /** Omitted (undefined) when server response did not include vigilSync; preserves previous snapshot sync state. */
  vigilSync?: ExamControlVigilSyncRecord | null;
}

export interface VigilStudentControlProjection {
  contestId: string;
  domainId: string;
  uid: number;
  effectiveDeadlineAt: string | null;
  baseDeadlineAt: string | null;
  contestEndAt: string | null;
  browserUnlockAt: string | null;
  paused: boolean;
  controlVersion: number;
  roundNo: number | null;
  roundState: 'open' | 'closed' | null;
  closeReason: string | null;
  entryStage: string;
  clientFinished: boolean;
  seatLabel: string | null;
  classroomName: string | null;
  sourceSeatId: string | null;
  canEnterAfterContestEnd: boolean;
  vigilSync: ExamControlVigilSyncRecord | null;
}

export interface VigilExamStudentControlsResponse {
  examId: string;
  contestDomainId: string;
  contestType: TeachType | null;
  contestRule: string | null;
  contestEndAt: string | null;
  entryMode: string | null;
  clientLoginBlockAfterMinutes: number;
  canManageExamAnswers: boolean;
  examControlSupported?: boolean;
  canAdjustClientPerformance?: boolean;
  canApproveOpenException?: boolean;
  seatRosterStatus: string;
  byUid: Record<string, VigilStudentControlProjection>;
}

export type ExamControlErrorKind =
  | 'network_unknown'
  | 'permission_denied'
  | 'session_mismatch'
  | 'stale_conflict'
  | 'validation'
  | 'server';

export class ExamControlRequestError extends Error {
  readonly kind: ExamControlErrorKind;
  readonly status: number | null;
  readonly retryableWithSameOperationId: boolean;

  constructor(
    kind: ExamControlErrorKind,
    message: string,
    status: number | null = null,
    retryableWithSameOperationId = false,
  ) {
    super(message);
    this.name = 'ExamControlRequestError';
    this.kind = kind;
    this.status = status;
    this.retryableWithSameOperationId = retryableWithSameOperationId;
  }
}

interface RandomBytesProvider {
  getRandomValues?: (bytes: Uint8Array) => Uint8Array;
}

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const NETWORK_UNKNOWN_MESSAGE = '网络请求未能确认结果，原操作可能已在服务端生效。请点击「按原操作重试」按同一操作标识幂等重发，或点击「刷新核对状态」确认最新结果。';
const LOAD_FAILED_MESSAGE = '无法加载该考生的作答控制状态，请稍后重试。';
const SUBMIT_FAILED_MESSAGE = '作答控制操作提交失败，请核对当前状态后重试。';
const INVALID_PAYLOAD_MESSAGE = '服务器返回的作答控制数据格式无效，请刷新页面后重试。';

/** Chrome 86+ safe idempotent operationId generator (never relies on crypto.randomUUID). */
export function createExamControlOperationId(
  cryptoApi: RandomBytesProvider | undefined = globalThis.crypto,
): string {
  if (typeof cryptoApi?.getRandomValues !== 'function') {
    throw new TypeError('当前浏览器不支持安全的操作标识生成，请升级浏览器后重试。');
  }
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `ec-${hex}`;
}

export function examControlTargetPath(
  type: TeachType,
  id: string,
  uid?: number,
  contestDomainId?: string | null,
): string {
  const suffix = uid === undefined ? 'exam-control' : `exam-control/${uid}`;
  const base = `/teach/${type}/${encodeURIComponent(id)}/${suffix}`;
  const currentPathname = typeof window === 'undefined' ? '' : window.location.pathname;
  const currentPrefixMatch = /^\/d\/([^/]+)(?=\/)/.exec(currentPathname);
  const currentDomainId = currentPrefixMatch ? decodeURIComponent(currentPrefixMatch[1]) : null;
  if (contestDomainId && contestDomainId.trim() !== '') {
    const normalized = contestDomainId.trim();
    if (currentDomainId !== null) {
      return `/d/${encodeURIComponent(normalized)}${base}`;
    }
    if (normalized !== 'system') {
      return `/d/${encodeURIComponent(normalized)}${base}`;
    }
    return base;
  }
  return domainPath(base);
}

/** Monotonic version acceptance: never let an older controlVersion overwrite a newer one. */
export function shouldAcceptControlVersion(
  currentVersion: number | null | undefined,
  incomingVersion: number,
): boolean {
  if (!Number.isSafeInteger(incomingVersion) || incomingVersion < 0) return false;
  if (currentVersion === null || currentVersion === undefined) return true;
  return incomingVersion >= currentVersion;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new TypeError(`exam_control_invalid:${path}`);
  return value;
}

function readNullableString(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new TypeError(`exam_control_invalid:${path}`);
  return value;
}

function readBool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`exam_control_invalid:${path}`);
  return value;
}

function readNonNegativeInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`exam_control_invalid:${path}`);
  }
  return value;
}

function readNullableNumber(value: unknown, path: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`exam_control_invalid:${path}`);
  }
  return value;
}

function readEntryStage(value: unknown, path: string): StudentEntryStage {
  if (
    value === 'not_entered'
    || value === 'entered_not_started'
    || value === 'answering'
    || value === 'supplement_answering'
    || value === 'finished'
  ) {
    return value;
  }
  throw new TypeError(`exam_control_invalid:${path}`);
}

function readNullableRoundState(value: unknown, path: string): 'open' | 'closed' | null {
  if (value === null || value === undefined) return null;
  if (value === 'open' || value === 'closed') return value;
  throw new TypeError(`exam_control_invalid:${path}`);
}

function readNullableCloseReason(value: unknown, path: string): RoundCloseReason | null {
  if (value === null || value === undefined) return null;
  if (isRoundCloseReason(value)) return value;
  throw new TypeError(`exam_control_invalid:${path}`);
}

function readNetworkWaitReason(value: unknown, path: string): NetworkWaitReason {
  if (
    value === 'none'
    || value === 'switch_machine_lock_pending'
    || value === 'extend_lock_expired_pending'
    || value === 'lock_apply_failed'
  ) {
    return value;
  }
  throw new TypeError(`exam_control_invalid:${path}`);
}

function parseNetworkWait(value: unknown, path: string): ExamControlNetworkWait {
  if (!isPlainRecord(value)) throw new TypeError(`exam_control_invalid:${path}`);
  return {
    waiting: readBool(value.waiting, `${path}.waiting`),
    reason: readNetworkWaitReason(value.reason, `${path}.reason`),
    obscurePaper: readBool(value.obscurePaper, `${path}.obscurePaper`),
    confirmedLockUntil: readNullableString(value.confirmedLockUntil, `${path}.confirmedLockUntil`),
    endpointId: readNullableString(value.endpointId, `${path}.endpointId`),
    oldEndpointReleasePending: Boolean(value.oldEndpointReleasePending),
  };
}

export function parseVigilSyncRecord(value: unknown, path = 'vigilSync'): ExamControlVigilSyncRecord | null {
  if (value === null || value === undefined) return null;
  if (!isPlainRecord(value)) throw new TypeError(`exam_control_invalid:${path}`);
  const syncStatus = value.syncStatus;
  if (
    syncStatus !== 'not_required'
    && syncStatus !== 'synced'
    && syncStatus !== 'pending'
    && syncStatus !== 'failed'
  ) {
    throw new TypeError(`exam_control_invalid:${path}.syncStatus`);
  }
  const stage = value.stage;
  if (
    stage !== 'not_required'
    && stage !== 'synced'
    && stage !== 'session_mismatch'
    && stage !== 'vigil_sync_failed'
  ) {
    throw new TypeError(`exam_control_invalid:${path}.stage`);
  }
  const deliveryRaw = value.deliveryState;
  let deliveryState: ExamControlVigilDeliveryState | null = null;
  if (
    deliveryRaw === 'session_updated'
    || deliveryRaw === 'no_active_session_cached'
    || deliveryRaw === 'stale_ignored'
  ) {
    deliveryState = deliveryRaw;
  } else if (deliveryRaw !== null && deliveryRaw !== undefined) {
    throw new TypeError(`exam_control_invalid:${path}.deliveryState`);
  }
  return {
    syncStatus,
    stage,
    expectedControlVersion: readNonNegativeInt(value.expectedControlVersion, `${path}.expectedControlVersion`),
    sessionId: readNullableString(value.sessionId, `${path}.sessionId`),
    machineId: readNullableString(value.machineId, `${path}.machineId`),
    clientConfirmed: value.clientConfirmed === true,
    deliveryState,
    conflictDetail: readNullableString(value.conflictDetail, `${path}.conflictDetail`),
    errorReason: readNullableString(value.errorReason, `${path}.errorReason`),
    httpStatus: readNullableNumber(value.httpStatus, `${path}.httpStatus`),
    updatedAt: readString(value.updatedAt, `${path}.updatedAt`),
  };
}

function parseTimeSnapshot(value: unknown, path: string): ExamControlTimeSnapshot {
  if (!isPlainRecord(value)) throw new TypeError(`exam_control_invalid:${path}`);
  const postExamBufferMs = typeof value.postExamBufferMs === 'number' && Number.isFinite(value.postExamBufferMs)
    ? value.postExamBufferMs
    : 0;
  const remainingMs = typeof value.remainingMs === 'number' && Number.isFinite(value.remainingMs)
    ? value.remainingMs
    : 0;
  return {
    serverNow: readString(value.serverNow, `${path}.serverNow`),
    contestEndAt: readString(value.contestEndAt, `${path}.contestEndAt`),
    postExamBufferMs,
    contestBufferEndAt: readString(value.contestBufferEndAt, `${path}.contestBufferEndAt`),
    baseDeadline: readNullableString(value.baseDeadline, `${path}.baseDeadline`),
    effectiveDeadline: readNullableString(value.effectiveDeadline, `${path}.effectiveDeadline`),
    browserUnlockAt: readNullableString(value.browserUnlockAt, `${path}.browserUnlockAt`),
    remainingMs,
  };
}

function parseAllowedActions(value: unknown, path: string): ExamControlAction[] {
  if (!Array.isArray(value)) throw new TypeError(`exam_control_invalid:${path}`);
  const actions: ExamControlAction[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!isExamControlAction(item)) throw new TypeError(`exam_control_invalid:${path}[${i}]`);
    actions.push(item);
  }
  return actions;
}

function parseFeedbackFacts(value: unknown, path: string): FeedbackOpenedFacts {
  if (!isPlainRecord(value)) throw new TypeError(`exam_control_invalid:${path}`);
  return {
    afterDeadlineFeedbackOpened: readBool(value.afterDeadlineFeedbackOpened, `${path}.afterDeadlineFeedbackOpened`),
    freePracticeOpened: readBool(value.freePracticeOpened, `${path}.freePracticeOpened`),
    answersOpened: readBool(value.answersOpened, `${path}.answersOpened`),
    objectiveNewFeedbackOpened: readBool(value.objectiveNewFeedbackOpened, `${path}.objectiveNewFeedbackOpened`),
    codeNewFeedbackOpened: readBool(value.codeNewFeedbackOpened, `${path}.codeNewFeedbackOpened`),
    ...(value.hadImmediateObjectiveFeedback === true ? { hadImmediateObjectiveFeedback: true } : {}),
    ...(value.hadImmediateCodeFeedback === true ? { hadImmediateCodeFeedback: true } : {}),
  };
}

function parseStateSummary(value: unknown, path: string): ExamControlStateSummaryJson {
  if (!isPlainRecord(value)) throw new TypeError(`exam_control_invalid:${path}`);
  const roundNoRaw = value.roundNo;
  const roundNo = roundNoRaw === null || roundNoRaw === undefined ? null : readNonNegativeInt(roundNoRaw, `${path}.roundNo`);
  return {
    paused: readBool(value.paused, `${path}.paused`),
    controlVersion: readNonNegativeInt(value.controlVersion, `${path}.controlVersion`),
    roundNo,
    roundState: readNullableRoundState(value.roundState, `${path}.roundState`),
    closeReason: readNullableCloseReason(value.closeReason, `${path}.closeReason`),
    effectiveDeadline: readNullableString(value.effectiveDeadline, `${path}.effectiveDeadline`),
  };
}

function parseRecentOps(value: unknown, path: string): ExamControlRecentOp[] {
  if (!Array.isArray(value)) throw new TypeError(`exam_control_invalid:${path}`);
  return value.map((item, idx) => {
    if (!isPlainRecord(item)) throw new TypeError(`exam_control_invalid:${path}[${idx}]`);
    const action = item.action;
    if (!isExamControlAction(action)) throw new TypeError(`exam_control_invalid:${path}[${idx}].action`);
    const expectedRoundRaw = item.expectedRoundNo;
    const expectedRoundNo = expectedRoundRaw === null || expectedRoundRaw === undefined
      ? null
      : readNonNegativeInt(expectedRoundRaw, `${path}[${idx}].expectedRoundNo`);
    const extendMinutes = typeof item.extendMinutes === 'number' && Number.isSafeInteger(item.extendMinutes)
      ? item.extendMinutes
      : undefined;
    const targetDeadline = typeof item.targetDeadline === 'string' ? item.targetDeadline : undefined;
    const expectedSessionId = readNullableString(item.expectedSessionId, `${path}[${idx}].expectedSessionId`);
    return {
      operationId: readString(item.operationId, `${path}[${idx}].operationId`),
      action,
      actorUid: readNonNegativeInt(item.actorUid, `${path}[${idx}].actorUid`),
      appliedAt: readString(item.appliedAt, `${path}[${idx}].appliedAt`),
      expectedRoundNo,
      ...(extendMinutes !== undefined ? { extendMinutes } : {}),
      ...(targetDeadline !== undefined ? { targetDeadline } : {}),
      ...(item.expectedSessionId !== undefined ? { expectedSessionId } : {}),
      beforeState: parseStateSummary(item.beforeState, `${path}[${idx}].beforeState`),
      afterState: parseStateSummary(item.afterState, `${path}[${idx}].afterState`),
    };
  });
}

export function parseStudentControlSnapshot(raw: unknown): StudentControlSnapshot {
  if (!isPlainRecord(raw)) throw new TypeError('exam_control_invalid:root');
  const roundNoRaw = raw.roundNo;
  const roundNo = roundNoRaw === null || roundNoRaw === undefined ? null : readNonNegativeInt(roundNoRaw, 'roundNo');
  const pausedByRaw = raw.pausedBy;
  const pausedBy = pausedByRaw === null || pausedByRaw === undefined ? null : readNonNegativeInt(pausedByRaw, 'pausedBy');
  return {
    domainId: readString(raw.domainId, 'domainId'),
    tid: readString(raw.tid, 'tid'),
    uid: readNonNegativeInt(raw.uid, 'uid'),
    firstEnteredAt: readNullableString(raw.firstEnteredAt, 'firstEnteredAt'),
    paused: readBool(raw.paused, 'paused'),
    pausedAt: readNullableString(raw.pausedAt, 'pausedAt'),
    pausedBy,
    controlVersion: readNonNegativeInt(raw.controlVersion, 'controlVersion'),
    networkWait: parseNetworkWait(raw.networkWait, 'networkWait'),
    vigilSync: parseVigilSyncRecord(raw.vigilSync, 'vigilSync'),
    entryStage: readEntryStage(raw.entryStage, 'entryStage'),
    roundNo,
    roundState: readNullableRoundState(raw.roundState, 'roundState'),
    closeReason: readNullableCloseReason(raw.closeReason, 'closeReason'),
    timeSnapshot: parseTimeSnapshot(raw.timeSnapshot, 'timeSnapshot'),
    allowedActions: parseAllowedActions(raw.allowedActions, 'allowedActions'),
    feedbackFacts: parseFeedbackFacts(raw.feedbackFacts, 'feedbackFacts'),
    recentOps: parseRecentOps(raw.recentOps, 'recentOps'),
  };
}

function readOptionalPositiveUid(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`exam_control_action_resp_invalid:${path}`);
  }
  return value;
}

export function parseExamControlActionResponse(raw: unknown): ExamControlActionResponse {
  if (!isPlainRecord(raw)) throw new TypeError('exam_control_action_resp_invalid:root');
  if (!isPlainRecord(raw.result)) throw new TypeError('exam_control_action_resp_invalid:result');
  const r = raw.result;
  const action = r.action;
  if (!isExamControlAction(action)) throw new TypeError('exam_control_action_resp_invalid:result.action');
  const topTargetUid = readOptionalPositiveUid(raw.targetUid, 'targetUid');
  const topUid = readOptionalPositiveUid(raw.uid, 'uid');
  const resultTargetUid = readOptionalPositiveUid(r.targetUid, 'result.targetUid');
  const resultUid = readOptionalPositiveUid(r.uid, 'result.uid');
  const candidateUids = [topTargetUid, topUid, resultTargetUid, resultUid].filter(
    (uid): uid is number => uid !== undefined,
  );
  if (candidateUids.some((uid) => uid !== candidateUids[0])) {
    throw new TypeError('exam_control_action_resp_invalid:targetUid_mismatch');
  }
  const resolvedTargetUid = candidateUids[0];
  const roundNoRaw = r.roundNo;
  const roundNo = roundNoRaw === null || roundNoRaw === undefined ? null : readNonNegativeInt(roundNoRaw, 'result.roundNo');
  const hasTopVigilSync = 'vigilSync' in raw && raw.vigilSync !== undefined;
  const hasNestedVigilSync = 'vigilSync' in r && r.vigilSync !== undefined;
  const vigilSyncProvided = hasTopVigilSync || hasNestedVigilSync;
  const vigilSync = vigilSyncProvided
    ? parseVigilSyncRecord(hasTopVigilSync ? raw.vigilSync : r.vigilSync, 'vigilSync')
    : undefined;
  const networkSyncStateRaw = r.networkSyncState;
  const networkSyncState = (
    networkSyncStateRaw === 'not_required'
    || networkSyncStateRaw === 'pending'
    || networkSyncStateRaw === 'applied'
    || networkSyncStateRaw === 'failed'
    || networkSyncStateRaw === 'unknown'
  )
    ? networkSyncStateRaw
    : undefined;
  return {
    ok: readBool(raw.ok, 'ok'),
    ...(resolvedTargetUid !== undefined ? { targetUid: resolvedTargetUid } : {}),
    result: {
      ok: readBool(r.ok, 'result.ok'),
      action,
      ...(resultUid !== undefined ? { uid: resultUid } : {}),
      ...(resultTargetUid !== undefined ? { targetUid: resultTargetUid } : {}),
      operationId: readString(r.operationId, 'result.operationId'),
      appliedAt: readString(r.appliedAt, 'result.appliedAt'),
      controlVersion: readNonNegativeInt(r.controlVersion, 'result.controlVersion'),
      ...(typeof r.idempotentReplay === 'boolean' ? { idempotentReplay: r.idempotentReplay } : {}),
      entryStage: readEntryStage(r.entryStage, 'result.entryStage'),
      paused: readBool(r.paused, 'result.paused'),
      roundNo,
      closeReason: readNullableCloseReason(r.closeReason, 'result.closeReason'),
      timeSnapshot: parseTimeSnapshot(r.timeSnapshot, 'result.timeSnapshot'),
      allowedActions: parseAllowedActions(r.allowedActions, 'result.allowedActions'),
      ...(typeof r.denyCode === 'string' ? { denyCode: r.denyCode } : {}),
      ...(typeof r.denyMessage === 'string' ? { denyMessage: r.denyMessage } : {}),
      ...(networkSyncState ? { networkSyncState } : {}),
      ...(vigilSyncProvided ? { vigilSync } : {}),
    },
    ...(vigilSyncProvided ? { vigilSync } : {}),
  };
}

function parseTeachTypeOrNull(value: unknown): TeachType | null {
  if (value === 'exam' || value === 'acm' || value === 'oi' || value === 'homework' || value === 'practice') {
    return value;
  }
  return null;
}

export function parseVigilExamStudentControlsResponse(raw: unknown): VigilExamStudentControlsResponse {
  if (!isPlainRecord(raw)) throw new TypeError('vigil_student_controls_invalid:root');
  if (!isPlainRecord(raw.byUid)) throw new TypeError('vigil_student_controls_invalid:byUid');
  const byUid: Record<string, VigilStudentControlProjection> = {};
  for (const key of Object.keys(raw.byUid)) {
    const entry = raw.byUid[key];
    if (!isPlainRecord(entry)) continue;
    const roundNoRaw = entry.roundNo;
    const roundNo = roundNoRaw === null || roundNoRaw === undefined
      ? null
      : readNonNegativeInt(roundNoRaw, `byUid.${key}.roundNo`);
    byUid[key] = {
      contestId: readString(entry.contestId, `byUid.${key}.contestId`),
      domainId: readString(entry.domainId, `byUid.${key}.domainId`),
      uid: readNonNegativeInt(entry.uid, `byUid.${key}.uid`),
      effectiveDeadlineAt: readNullableString(entry.effectiveDeadlineAt, `byUid.${key}.effectiveDeadlineAt`),
      baseDeadlineAt: readNullableString(entry.baseDeadlineAt, `byUid.${key}.baseDeadlineAt`),
      contestEndAt: readNullableString(entry.contestEndAt, `byUid.${key}.contestEndAt`),
      browserUnlockAt: readNullableString(entry.browserUnlockAt, `byUid.${key}.browserUnlockAt`),
      paused: readBool(entry.paused, `byUid.${key}.paused`),
      controlVersion: readNonNegativeInt(entry.controlVersion, `byUid.${key}.controlVersion`),
      roundNo,
      roundState: readNullableRoundState(entry.roundState, `byUid.${key}.roundState`),
      closeReason: readNullableString(entry.closeReason, `byUid.${key}.closeReason`),
      entryStage: readString(entry.entryStage, `byUid.${key}.entryStage`),
      clientFinished: Boolean(entry.clientFinished),
      seatLabel: readNullableString(entry.seatLabel, `byUid.${key}.seatLabel`),
      classroomName: readNullableString(entry.classroomName, `byUid.${key}.classroomName`),
      sourceSeatId: readNullableString(entry.sourceSeatId, `byUid.${key}.sourceSeatId`),
      canEnterAfterContestEnd: Boolean(entry.canEnterAfterContestEnd),
      vigilSync: parseVigilSyncRecord(entry.vigilSync, `byUid.${key}.vigilSync`),
    };
  }
  const blockAfter = typeof raw.clientLoginBlockAfterMinutes === 'number' && Number.isFinite(raw.clientLoginBlockAfterMinutes)
    ? raw.clientLoginBlockAfterMinutes
    : 30;
  return {
    examId: readString(raw.examId, 'examId'),
    contestDomainId: readString(raw.contestDomainId, 'contestDomainId'),
    contestType: parseTeachTypeOrNull(raw.contestType),
    contestRule: readNullableString(raw.contestRule, 'contestRule'),
    contestEndAt: readNullableString(raw.contestEndAt, 'contestEndAt'),
    entryMode: readNullableString(raw.entryMode, 'entryMode'),
    clientLoginBlockAfterMinutes: blockAfter,
    canManageExamAnswers: readBool(raw.canManageExamAnswers, 'canManageExamAnswers'),
    ...(raw.examControlSupported !== undefined && { examControlSupported: readBool(raw.examControlSupported, 'examControlSupported') }),
    ...(raw.canApproveOpenException !== undefined && { canApproveOpenException: readBool(raw.canApproveOpenException, 'canApproveOpenException') }),
    ...(raw.canAdjustClientPerformance !== undefined && { canAdjustClientPerformance: readBool(raw.canAdjustClientPerformance, 'canAdjustClientPerformance') }),
    seatRosterStatus: readString(raw.seatRosterStatus, 'seatRosterStatus'),
    byUid,
  };
}

function isAbortError(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object' && 'name' in cause && cause.name === 'AbortError';
}

function classifyHttpError(status: number, message: string, errorName?: string): ExamControlRequestError {
  if (status === 401 || status === 403 || errorName === 'PermissionError') {
    const clean = message.trim() || '你没有管理本场考生作答的权限，请联系题目集所有者核实授权。';
    return new ExamControlRequestError('permission_denied', clean, status, false);
  }
  if (status >= 500) {
    return new ExamControlRequestError('network_unknown', NETWORK_UNKNOWN_MESSAGE, status, true);
  }
  if (
    message.includes('目标会话')
    || message.includes('目标机位已更换考生')
    || message.includes('新的监考会话')
    || message.includes('session_mismatch')
  ) {
    return new ExamControlRequestError(
      'session_mismatch',
      message.trim() || '目标考生或机位会话已变更，请关闭并重新核对目标考生与机位。',
      status,
      false,
    );
  }
  if (
    status === 409
    || message.includes('作答状态已变更')
    || message.includes('更新的作答轮次')
    || message.includes('操作标识已用于不同参数')
    || message.includes('仍在作答中')
  ) {
    return new ExamControlRequestError('stale_conflict', message.trim() || SUBMIT_FAILED_MESSAGE, status, false);
  }
  return new ExamControlRequestError('validation', message.trim() || SUBMIT_FAILED_MESSAGE, status, false);
}

async function parseJsonOrThrow(response: Response, unknownOnFailure: boolean): Promise<unknown> {
  try {
    const text = await response.text();
    return JSON.parse(text) as unknown;
  } catch {
    if (unknownOnFailure) {
      throw new ExamControlRequestError('network_unknown', NETWORK_UNKNOWN_MESSAGE, response.status, true);
    }
    throw new ExamControlRequestError('server', INVALID_PAYLOAD_MESSAGE, response.status, false);
  }
}

export async function fetchStudentControlSnapshot(params: {
  type: TeachType;
  id: string;
  uid: number;
  contestDomainId?: string | null;
  signal?: AbortSignal;
}): Promise<StudentControlSnapshot> {
  const url = examControlTargetPath(params.type, params.id, params.uid, params.contestDomainId);
  let response: Response;
  try {
    response = await fetchHydroResponse(
      url,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        ...(params.signal ? { signal: params.signal } : {}),
      },
      LOAD_FAILED_MESSAGE,
    );
  } catch (cause) {
    if (isAbortError(cause)) throw cause;
    throw new ExamControlRequestError('network_unknown', LOAD_FAILED_MESSAGE, null, false);
  }

  if (!response.ok) {
    const presented = await presentHydroResponseError(response, LOAD_FAILED_MESSAGE);
    throw classifyHttpError(response.status, presented.message, presented.payload?.name);
  }
  const raw = await parseJsonOrThrow(response, false);
  try {
    return parseStudentControlSnapshot(raw);
  } catch {
    throw new ExamControlRequestError('server', INVALID_PAYLOAD_MESSAGE, response.status, false);
  }
}

export interface SubmitExamControlActionInput {
  type: TeachType;
  id: string;
  contestDomainId?: string | null;
  operationId: string;
  targetUid: number;
  action: ExamControlAction;
  expectedControlVersion: number;
  expectedRoundNo: number | null;
  extendMinutes?: number;
  targetDeadline?: string;
  expectedSessionId?: string | null;
  signal?: AbortSignal;
}

export async function submitExamControlAction(
  params: SubmitExamControlActionInput,
): Promise<ExamControlActionResponse> {
  const url = examControlTargetPath(params.type, params.id, undefined, params.contestDomainId);
  const payload: Record<string, unknown> = {
    operationId: params.operationId,
    targetUid: params.targetUid,
    action: params.action,
    expectedControlVersion: params.expectedControlVersion,
    expectedRoundNo: params.expectedRoundNo,
    ...(params.extendMinutes !== undefined ? { extendMinutes: params.extendMinutes } : {}),
    ...(params.targetDeadline !== undefined ? { targetDeadline: params.targetDeadline } : {}),
    ...(params.expectedSessionId !== undefined && params.expectedSessionId !== null
      ? { expectedSessionId: params.expectedSessionId }
      : {}),
  };

  let response: Response;
  try {
    response = await fetchHydroResponse(
      url,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        ...(params.signal ? { signal: params.signal } : {}),
      },
      NETWORK_UNKNOWN_MESSAGE,
    );
  } catch (cause) {
    if (isAbortError(cause)) throw cause;
    throw new ExamControlRequestError('network_unknown', NETWORK_UNKNOWN_MESSAGE, null, true);
  }

  if (!response.ok) {
    const presented = await presentHydroResponseError(response, SUBMIT_FAILED_MESSAGE);
    throw classifyHttpError(response.status, presented.message, presented.payload?.name);
  }

  const raw = await parseJsonOrThrow(response, true);
  let parsed: ExamControlActionResponse;
  try {
    parsed = parseExamControlActionResponse(raw);
  } catch {
    throw new ExamControlRequestError('network_unknown', NETWORK_UNKNOWN_MESSAGE, response.status, true);
  }
  if (parsed.targetUid !== undefined && parsed.targetUid !== params.targetUid) {
    throw new ExamControlRequestError('server', INVALID_PAYLOAD_MESSAGE, response.status, false);
  }
  return {
    ...parsed,
    targetUid: params.targetUid,
  };
}

export async function fetchVigilExamStudentControls(
  examId: string,
  uids?: readonly number[],
  options?: { signal?: AbortSignal },
): Promise<VigilExamStudentControlsResponse> {
  const params = new URLSearchParams();
  if (uids && uids.length > 0) {
    const cleanUids = Array.from(new Set(uids.filter((u) => Number.isSafeInteger(u) && u > 0)));
    if (cleanUids.length > 0) params.set('uids', cleanUids.join(','));
  }
  const query = params.toString();
  const path = domainPath(`/api/admin/vigil/exams/${encodeURIComponent(examId)}/student-controls${query ? `?${query}` : ''}`);
  let response: Response;
  try {
    response = await fetchHydroResponse(
      path,
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        ...(options?.signal ? { signal: options.signal } : {}),
      },
      LOAD_FAILED_MESSAGE,
    );
  } catch (cause) {
    if (isAbortError(cause)) throw cause;
    throw new ExamControlRequestError('network_unknown', LOAD_FAILED_MESSAGE, null, false);
  }
  if (!response.ok) {
    const presented = await presentHydroResponseError(response, LOAD_FAILED_MESSAGE);
    throw classifyHttpError(response.status, presented.message, presented.payload?.name);
  }
  const raw = await parseJsonOrThrow(response, false);
  try {
    return parseVigilExamStudentControlsResponse(raw);
  } catch {
    throw new ExamControlRequestError('server', INVALID_PAYLOAD_MESSAGE, response.status, false);
  }
}

/** Deterministic UTC+8 (Beijing / campus time) timestamp formatting for exam deadlines & logs. */
export function formatExamControlDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const cst = new Date(ms + CST_OFFSET_MS);
  const y = cst.getUTCFullYear();
  const m = String(cst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(cst.getUTCDate()).padStart(2, '0');
  const hh = String(cst.getUTCHours()).padStart(2, '0');
  const mm = String(cst.getUTCMinutes()).padStart(2, '0');
  const ss = String(cst.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

/** Format an ISO instant to second-precision `YYYY-MM-DDTHH:mm:ss` in UTC+8 for `<Input type="datetime-local" step={1} />`. */
export function formatLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const cst = new Date(ms + CST_OFFSET_MS);
  const y = cst.getUTCFullYear();
  const m = String(cst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(cst.getUTCDate()).padStart(2, '0');
  const hh = String(cst.getUTCHours()).padStart(2, '0');
  const mm = String(cst.getUTCMinutes()).padStart(2, '0');
  const ss = String(cst.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}`;
}

/**
 * Resolve the target deadline Date for reduce_deadline:
 * preserves exact millisecond precision of baseDeadline (D0) when the teacher
 * selected 「填入原始截止」 or kept the exact second-formatted D0 string, so
 * non-whole-minute personal-limit rounds are never falsely rejected for ms truncation.
 */
export function resolveReduceTargetDate(
  inputValue: string,
  baseDeadlineIso: string | null | undefined,
  exactBaseSelected = false,
): Date | null {
  if (baseDeadlineIso) {
    const baseMs = Date.parse(baseDeadlineIso);
    if (Number.isFinite(baseMs)) {
      if (
        exactBaseSelected
        || inputValue.trim().replace(/\.000$/, '') === formatLocalDateTimeInput(baseDeadlineIso)
      ) {
        return new Date(baseMs);
      }
    }
  }
  return parseLocalDateTimeInput(inputValue);
}

/** Parse a `YYYY-MM-DDTHH:mm(:ss(.SSS)?)?` string entered in Beijing campus time (UTC+8) to a Date. */
export function parseLocalDateTimeInput(value: string): Date | null {
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const ms = match[7] !== undefined ? Number(match[7].padEnd(3, '0')) : 0;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - CST_OFFSET_MS;
  const date = new Date(utcMs);
  if (Number.isNaN(date.getTime())) return null;
  // Validate no calendar overflow (e.g. Feb 30)
  const check = new Date(utcMs + CST_OFFSET_MS);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
    || check.getUTCMilliseconds() !== ms
  ) {
    return null;
  }
  return date;
}

const ENTRY_STAGE_ZH: Record<StudentEntryStage, string> = {
  not_entered: '未入场',
  entered_not_started: '已入场未开卷',
  answering: '作答中',
  supplement_answering: '补答中',
  finished: '已结束',
};

const CLOSE_REASON_ZH: Record<RoundCloseReason, string> = {
  timeout: '自然超时',
  student_hand_in: '学生主动交卷',
  admin_force_hand_in: '管理员强制交卷（不可撤销）',
  legacy_unknown: '历史记录缺少可证明关闭原因（不可恢复）',
};

const ACTION_ZH: Record<ExamControlAction, string> = {
  pause: '暂停作答',
  resume: '恢复作答',
  extend_deadline: '延长截止时间',
  reduce_deadline: '调减截止时间',
  reopen_timeout_round: '恢复自然超时轮次',
  undo_hand_in: '撤销主动交卷',
};

const NETWORK_WAIT_REASON_ZH: Record<NetworkWaitReason, string> = {
  none: '无网络锁等待',
  switch_machine_lock_pending: '换机网络锁待终端确认，试题已遮蔽等待。',
  extend_lock_expired_pending: '原网络锁已到期，正等待延长网络锁生效确认，试题已遮蔽等待（等待期间不补时）。',
  lock_apply_failed: '终端网络锁下发或续约失败，试题已遮蔽等待（等待期间不补时）。',
};

export function translateEntryStage(stage: StudentEntryStage): string {
  return ENTRY_STAGE_ZH[stage];
}

export function translateCloseReason(reason: RoundCloseReason | null): string {
  if (!reason) return '—';
  return CLOSE_REASON_ZH[reason];
}

export function translateExamControlAction(action: ExamControlAction): string {
  return ACTION_ZH[action];
}

export function translateNetworkWaitReason(reason: NetworkWaitReason): string {
  return NETWORK_WAIT_REASON_ZH[reason];
}

export interface VigilSyncPresentation {
  ojStatusLabel: string;
  ojStatusTone: BadgeTone;
  syncBadgeLabel: string;
  syncBadgeTone: BadgeTone;
  clientStatusLabel: string;
  clientStatusTone: BadgeTone;
  detail: string;
}

function translateSyncErrorReason(reason: string | null): string {
  if (!reason) return '监考服务暂未确认同步结果，可稍后刷新核对。';
  if (reason === 'session_mismatch') return '监考侧当前机位会话与预期会话不一致，请重新核对考生机位。';
  if (reason === 'vigil_offline' || reason === 'network_error') return '与机房监考服务的网络通信失败，请检查监考服务连接后刷新核对。';
  if (reason === 'timeout') return '同步至机房监考服务超时，请刷新确认是否已落盘。';
  if (/^[a-z0-9_.:-]+$/i.test(reason.trim())) {
    return '同步至机房监考服务失败，请刷新核对并在监考台确认终端状态。';
  }
  return reason;
}

export function describeVigilSync(sync: ExamControlVigilSyncRecord | null | undefined): VigilSyncPresentation {
  if (!sync) {
    return {
      ojStatusLabel: 'OJ 状态正常',
      ojStatusTone: 'neutral',
      syncBadgeLabel: '尚未触发同步',
      syncBadgeTone: 'neutral',
      clientStatusLabel: '尚无作答控制同步记录',
      clientStatusTone: 'neutral',
      detail: '当前尚未产生作答控制变更同步记录；执行暂停、延时或恢复等操作后将显示 OJ 生效状态与同步结果。',
    };
  }
  if (sync.syncStatus === 'not_required') {
    return {
      ojStatusLabel: 'OJ 已生效',
      ojStatusTone: 'success',
      syncBadgeLabel: '无需监考同步',
      syncBadgeTone: 'neutral',
      clientStatusLabel: '普通网页作答',
      clientStatusTone: 'neutral',
      detail: 'OJ 已生效；本场未启用机房监考同步，学生端将直接按 OJ 最新状态执行。',
    };
  }
  const clientConfirmed = sync.clientConfirmed === true;
  const clientStatusLabel = clientConfirmed ? '客户端已确认' : '客户端未确认';
  const clientStatusTone: BadgeTone = clientConfirmed ? 'success' : 'warning';

  if (sync.syncStatus === 'synced') {
    const deliveryNote = sync.deliveryState === 'no_active_session_cached'
      ? '当前未发现在线客户端会话，已缓存最新状态，学生重新上线后生效。'
      : clientConfirmed
        ? '监考服务端已同步，且已收到客户端执行确认。'
        : '监考服务端已同步最新作答状态，但尚未收到客户端执行确认。';
    return {
      ojStatusLabel: 'OJ 已生效',
      ojStatusTone: 'success',
      syncBadgeLabel: '监考服务端已同步',
      syncBadgeTone: clientConfirmed ? 'success' : 'info',
      clientStatusLabel,
      clientStatusTone,
      detail: `OJ 已生效 · ${deliveryNote}`,
    };
  }

  if (sync.syncStatus === 'pending') {
    return {
      ojStatusLabel: 'OJ 已生效',
      ojStatusTone: 'success',
      syncBadgeLabel: '监考同步等待中',
      syncBadgeTone: 'warning',
      clientStatusLabel,
      clientStatusTone,
      detail: 'OJ 已生效，正在等待机房监考服务同步并向终端下发；当前客户端未确认。',
    };
  }

  // failed
  if (sync.stage === 'session_mismatch') {
    const extra = sync.conflictDetail && !/^[a-z0-9_.:-]+$/i.test(sync.conflictDetail.trim())
      ? sync.conflictDetail
      : '监考侧记录的当前机位会话与本次操作锁定的会话不一致，请重新核对目标机位。';
    return {
      ojStatusLabel: 'OJ 已生效',
      ojStatusTone: 'success',
      syncBadgeLabel: '监考会话不匹配',
      syncBadgeTone: 'danger',
      clientStatusLabel,
      clientStatusTone,
      detail: `OJ 已生效，但监考同步遇到会话冲突：${extra}`,
    };
  }

  return {
    ojStatusLabel: 'OJ 已生效',
    ojStatusTone: 'success',
    syncBadgeLabel: '监考同步失败',
    syncBadgeTone: 'danger',
    clientStatusLabel,
    clientStatusTone,
    detail: `OJ 已生效，但监考同步失败（客户端未确认）：${translateSyncErrorReason(sync.errorReason)}`,
  };
}

export function describeRecoveryRestrictions(snapshot: StudentControlSnapshot): string[] {
  const reasons: string[] = [];
  if (snapshot.roundState === 'closed') {
    if (snapshot.closeReason === 'admin_force_hand_in') {
      reasons.push(EXAM_CONTROL_TEXT.exam_control_force_hand_in_irreversible.zh);
    } else if (snapshot.closeReason === 'legacy_unknown') {
      reasons.push(EXAM_CONTROL_TEXT.exam_control_close_reason_unknown.zh);
    }
  }
  const f = snapshot.feedbackFacts;
  if (f.afterDeadlineFeedbackOpened) reasons.push(EXAM_CONTROL_TEXT.exam_control_after_deadline_feedback_opened.zh);
  if (f.freePracticeOpened) reasons.push(EXAM_CONTROL_TEXT.exam_control_free_practice_opened.zh);
  if (f.answersOpened) reasons.push(EXAM_CONTROL_TEXT.exam_control_answers_opened.zh);
  if (f.objectiveNewFeedbackOpened) reasons.push(EXAM_CONTROL_TEXT.exam_control_objective_feedback_opened.zh);
  if (f.codeNewFeedbackOpened) reasons.push(EXAM_CONTROL_TEXT.exam_control_code_feedback_opened.zh);
  return reasons;
}

export function applyActionResponseToSnapshot(
  current: StudentControlSnapshot | null,
  response: ExamControlActionResponse,
  actorUid?: number | null,
  requestTargetUid?: number | null,
): StudentControlSnapshot | null {
  if (!current) return null;
  const responseTargetUid = response.targetUid ?? response.result.targetUid ?? response.result.uid ?? null;
  const expectedTargetUid = requestTargetUid ?? responseTargetUid;
  if (
    expectedTargetUid === null
    || !Number.isSafeInteger(expectedTargetUid)
    || expectedTargetUid <= 0
  ) {
    return null;
  }
  if (responseTargetUid !== null && responseTargetUid !== expectedTargetUid) {
    return null;
  }
  if (current.uid !== expectedTargetUid) {
    return null;
  }
  const r = response.result;
  if (!shouldAcceptControlVersion(current.controlVersion, r.controlVersion)) {
    return current;
  }
  const nextRoundState: 'open' | 'closed' | null = r.roundNo === null
    ? null
    : (r.closeReason !== null || r.entryStage === 'finished')
      ? 'closed'
      : 'open';
  const nextVigilSync = response.vigilSync !== undefined ? response.vigilSync : current.vigilSync;
  const alreadyRecorded = current.recentOps.some((op) => op.operationId === r.operationId);
  const appendedOp: ExamControlRecentOp | null = (!alreadyRecorded && actorUid != null && actorUid > 0)
    ? {
      operationId: r.operationId,
      action: r.action,
      actorUid,
      appliedAt: r.appliedAt,
      expectedRoundNo: current.roundNo,
      beforeState: {
        paused: current.paused,
        controlVersion: current.controlVersion,
        roundNo: current.roundNo,
        roundState: current.roundState,
        closeReason: current.closeReason,
        effectiveDeadline: current.timeSnapshot.effectiveDeadline,
      },
      afterState: {
        paused: r.paused,
        controlVersion: r.controlVersion,
        roundNo: r.roundNo,
        roundState: nextRoundState,
        closeReason: r.closeReason,
        effectiveDeadline: r.timeSnapshot.effectiveDeadline,
      },
    }
    : null;

  return {
    ...current,
    paused: r.paused,
    pausedAt: r.paused ? (current.paused ? current.pausedAt : r.appliedAt) : null,
    pausedBy: r.paused ? (current.paused ? current.pausedBy : (actorUid ?? current.pausedBy)) : null,
    controlVersion: r.controlVersion,
    entryStage: r.entryStage,
    roundNo: r.roundNo,
    roundState: nextRoundState,
    closeReason: r.closeReason,
    timeSnapshot: r.timeSnapshot,
    allowedActions: r.allowedActions,
    vigilSync: nextVigilSync,
    recentOps: appendedOp ? [appendedOp, ...current.recentOps].slice(0, 20) : current.recentOps,
  };
}
