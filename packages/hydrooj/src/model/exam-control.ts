import { createHash } from 'node:crypto';
import { type Collection, type Document, ObjectId } from 'mongodb';
import {
    asExamPaperDate,
    buildRoundTimeSnapshot,
    canAcceptStudentWrite,
    canReopenOrUndoRound,
    computeExtendedDeadline,
    contestBufferEndAt,
    deriveFeedbackOpenedFacts,
    effectiveRoundDeadline,
    emptyFeedbackOpenedFacts,
    evaluateContestAfterDeadline,
    examAttemptsUsed,
    examControlMessage,
    examPaperBasePersonalEnd,
    examPaperCloseReason,
    examPaperDurationMs,
    examPaperPersonalEnd,
    examShowsVerdict,
    findLatestOpenedRound,
    formalSetEnd,
    isExamControlAction,
    isExamPaperFinalized,
    isExamPaperStarted,
    mergeFeedbackOpenedFacts,
    NO_NETWORK_WAIT,
    personalLimitMs,
    readStoredSetConfig,
    resolveNetworkWaitState,
    resolvePostEndAccess,
    resolvePostEndPracticeKind,
    resolveRoundCloseReason,
    roundEffectiveEnd,
    roundPersonalEnd,
    stableAnswerBody,
    storedSetConfigOrNull,
    validateReducedDeadline,
    type ContestAfterDeadlineEvaluation,
    type ExamControlAction,
    type ExamControlErrorCode,
    type ExamControlOperationResult,
    type FeedbackOpenedFacts,
    type NetworkWaitState,
    type ParticipantAfterDeadlineFact,
    type PostExamBufferConfig,
    type RoundCloseReason,
    type RoundSummaryForReopen,
    type RoundTimeSnapshot,
    type StudentEntryStage,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Context } from '../context';
import {
    localizeError,
    LocalizedErrorText,
    localizedErrorText,
    PermissionError,
    ValidationError,
} from '../error';
import type { Tdoc } from '../interface';
import { withContestEditBoundary } from '../lib/contest-edit-boundary';
import { participantKey, withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { isRoundActiveAt } from '../lib/set-result-visibility';
import type { TeachActor } from '../lib/teach-permissions';
import type {
    VigilSingleMachineWindowExecutionStatus,
    VigilSingleMachineWindowProjection,
} from '../service/vigil-bridge';
import type {
    ExamNetworkExecutionDoc,
    ExamSingleMachineNetworkWindowDoc,
} from './exam-network-execution';

export { isRoundActiveAt };

const logger = new Logger('exam-control');

interface ExamControlDbLike {
    collection<T extends Document = Document>(name: string): Collection<T>;
}

let overrideDb: ExamControlDbLike | null = null;
let boundDb: ExamControlDbLike | null = null;

export function setExamControlDbForTest(dbLike: ExamControlDbLike | null): void {
    overrideDb = dbLike;
}

function getRuntimeDb(): ExamControlDbLike | null {
    if (overrideDb) return overrideDb;
    if (boundDb) return boundDb;
    const globalApp = (globalThis as { app?: { get?: (name: string) => unknown } }).app;
    const appDb = globalApp?.get?.('db') as ExamControlDbLike | undefined;
    if (appDb && typeof appDb.collection === 'function') return appDb;
    try {
        const dbId = require.resolve('../service/db');
        const cached = require.cache[dbId]?.exports as { default?: ExamControlDbLike } | undefined;
        if (cached?.default) {
            const fn = cached.default.collection;
            if (typeof fn === 'function') return cached.default;
        }
    } catch (error) {
        if (!(error instanceof ReferenceError)) throw error;
    }
    return null;
}

function getOptionalColl<T extends Document = Document>(name: string): Collection<T> | null {
    const dbService = getRuntimeDb();
    if (!dbService) return null;
    try {
        const c = dbService.collection<T>(name);
        if (!c || typeof c.find !== 'function' || typeof c.findOne !== 'function') return null;
        return c;
    } catch (error) {
        if (error instanceof ReferenceError) return null;
        throw error;
    }
}

function requireColl<T extends Document = Document>(name: string): Collection<T> {
    const dbService = getRuntimeDb();
    if (!dbService) {
        throw new Error(`exam-control collection ${name} is unavailable because db service is not booted`);
    }
    return dbService.collection<T>(name);
}

export class ExamControlActionError extends ValidationError {
    readonly controlCode: ExamControlErrorCode;

    constructor(controlCode: ExamControlErrorCode, field = 'examControl') {
        const message = examControlMessage(controlCode);
        super(field, null, new LocalizedErrorText([message], []));
        this.controlCode = controlCode;
    }
}

export interface ExamControlVigilSyncRecord {
    syncStatus: 'not_required' | 'synced' | 'pending' | 'failed';
    stage: 'not_required' | 'synced' | 'session_mismatch' | 'vigil_sync_failed';
    expectedControlVersion: number;
    sessionId: string | null;
    machineId: string | null;
    clientConfirmed: false;
    deliveryState: 'session_updated' | 'no_active_session_cached' | 'stale_ignored' | null;
    conflictDetail: string | null;
    errorReason: string | null;
    httpStatus: number | null;
    updatedAt: Date;
}

export interface ExamControlNetworkWindowRecord {
    activityId: string;
    eventId: string;
    executionId: string;
    endpointId: string;
    networkPolicyRevision: number;
    desiredOperation: 'adjust' | 'release';
    desiredWindowRevision: number;
    confirmedWindowRevision: number;
    baseHardEndAt: Date;
    desiredHardEndAt: Date;
    confirmedLockUntil: Date | null;
    executionStatus: VigilSingleMachineWindowExecutionStatus;
    clientConfirmed: boolean;
    lastCommandId: string | null;
    failureReason: string | null;
    retryCount: number;
    alertSuppressedCount: number;
    projectionRevision: number;
    switchPending?: boolean;
    updatedAt: Date;
}

export type ExamControlActionResult = ExamControlOperationResult & {
    vigilSync?: ExamControlVigilSyncRecord | null;
    networkWindow?: ExamControlNetworkWindowRecord | null;
};

export interface ExamParticipantControlDoc {
    _id: ObjectId;
    domainId: string;
    tid: ObjectId;
    uid: number;
    firstEnteredAt: Date | null;
    paused: boolean;
    pausedAt: Date | null;
    pausedBy: number | null;
    controlVersion: number;
    lastMachineId?: string | null;
    pendingReleaseEndpoints?: string[];
    networkWait: NetworkWaitState;
    networkWindow?: ExamControlNetworkWindowRecord | null;
    vigilSync?: ExamControlVigilSyncRecord | null;
    roundFeedbackFacts?: Record<string, Partial<FeedbackOpenedFacts>>;
    updatedAt: Date;
    updatedBy: number | null;
}

export interface ExamControlStateSummary {
    paused: boolean;
    controlVersion: number;
    roundNo: number | null;
    roundState: 'open' | 'closed' | null;
    closeReason: RoundCloseReason | null;
    effectiveDeadline: Date | null;
}

export interface ExamControlOperationDoc {
    _id: ObjectId;
    domainId: string;
    tid: ObjectId;
    uid: number;
    operationId: string;
    action: ExamControlAction;
    fingerprint: string;
    actorUid: number;
    expectedControlVersion: number;
    expectedRoundNo: number | null;
    expectedSessionId?: string | null;
    extendMinutes?: number;
    targetDeadline?: Date;
    appliedAt: Date;
    beforeState: ExamControlStateSummary;
    afterState: ExamControlStateSummary;
    result: ExamControlOperationResult;
}

export interface ExamContestFeedbackFactsDoc {
    _id: ObjectId;
    domainId: string;
    tid: ObjectId;
    facts: Partial<FeedbackOpenedFacts>;
    updatedAt: Date;
}

export interface ParticipantControlView {
    firstEnteredAt: Date | null;
    paused: boolean;
    pausedAt: Date | null;
    pausedBy: number | null;
    controlVersion: number;
    lastMachineId?: string | null;
    pendingReleaseEndpoints?: string[];
    networkWait: NetworkWaitState;
    networkWindow?: ExamControlNetworkWindowRecord | null;
    vigilSync?: ExamControlVigilSyncRecord | null;
    roundFeedbackFacts: Record<string, Partial<FeedbackOpenedFacts>>;
}

export interface StudentControlSnapshot {
    domainId: string;
    tid: string;
    uid: number;
    firstEnteredAt: Date | null;
    paused: boolean;
    pausedAt: Date | null;
    pausedBy: number | null;
    controlVersion: number;
    networkWait: NetworkWaitState;
    networkWindow: ExamControlNetworkWindowRecord | null;
    vigilSync: ExamControlVigilSyncRecord | null;
    entryStage: StudentEntryStage;
    roundNo: number | null;
    roundState: 'open' | 'closed' | null;
    closeReason: RoundCloseReason | null;
    timeSnapshot: RoundTimeSnapshot;
    allowedActions: ExamControlAction[];
    feedbackFacts: FeedbackOpenedFacts;
    recentOps: Array<{
        operationId: string;
        action: ExamControlAction;
        actorUid: number;
        appliedAt: Date;
        expectedRoundNo: number | null;
        extendMinutes?: number;
        targetDeadline?: Date;
        expectedSessionId?: string | null;
        beforeState: ExamControlStateSummary;
        afterState: ExamControlStateSummary;
    }>;
}

export interface ApplyExamControlInput {
    domainId: string;
    tid: ObjectId;
    actor: TeachActor;
    targetUid: number;
    operationId: string;
    action: ExamControlAction;
    expectedControlVersion: number;
    expectedRoundNo: number | null;
    extendMinutes?: number;
    targetDeadline?: Date;
    expectedSessionId?: string | null;
    now?: Date;
    answersPublished?: boolean;
    oplogHandler?: unknown;
}

const controlsColl = () => requireColl<ExamParticipantControlDoc>('contest.examControls');
const controlOpsColl = () => requireColl<ExamControlOperationDoc>('contest.examControlOps');
const contestFeedbackColl = () => requireColl<ExamContestFeedbackFactsDoc>('contest.examFeedbackFacts');

function defaultControlView(): ParticipantControlView {
    return {
        firstEnteredAt: null,
        paused: false,
        pausedAt: null,
        pausedBy: null,
        controlVersion: 0,
        lastMachineId: null,
        pendingReleaseEndpoints: [],
        networkWait: { ...NO_NETWORK_WAIT },
        networkWindow: null,
        vigilSync: null,
        roundFeedbackFacts: {},
    };
}

function cloneDateSafe(value: Date | string | null | undefined): Date | null {
    if (value === null || value === undefined) return null;
    const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(String(value));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function cloneNetworkWindowRecord(
    raw: ExamControlNetworkWindowRecord | null | undefined,
): ExamControlNetworkWindowRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const baseHardEndAt = cloneDateSafe(raw.baseHardEndAt);
    const desiredHardEndAt = cloneDateSafe(raw.desiredHardEndAt);
    if (!baseHardEndAt || !desiredHardEndAt) return null;
    return {
        activityId: raw.activityId,
        eventId: raw.eventId,
        executionId: raw.executionId,
        endpointId: raw.endpointId,
        networkPolicyRevision: raw.networkPolicyRevision,
        desiredOperation: raw.desiredOperation,
        desiredWindowRevision: raw.desiredWindowRevision,
        confirmedWindowRevision: raw.confirmedWindowRevision,
        baseHardEndAt,
        desiredHardEndAt,
        confirmedLockUntil: cloneDateSafe(raw.confirmedLockUntil),
        executionStatus: raw.executionStatus,
        clientConfirmed: raw.clientConfirmed === true,
        lastCommandId: raw.lastCommandId ?? null,
        failureReason: raw.failureReason ?? null,
        retryCount: raw.retryCount ?? 0,
        alertSuppressedCount: raw.alertSuppressedCount ?? 0,
        projectionRevision: raw.projectionRevision ?? 0,
        ...(raw.switchPending === true ? { switchPending: true } : {}),
        updatedAt: cloneDateSafe(raw.updatedAt) ?? new Date(0),
    };
}

export function networkSyncStateFromWindowStatus(
    status: VigilSingleMachineWindowExecutionStatus,
): NonNullable<ExamControlOperationResult['networkSyncState']> {
    if (status === 'applied' || status === 'released') return 'applied';
    if (status === 'unknown') return 'unknown';
    if (status === 'failed' || status === 'capability_not_supported') return 'failed';
    return 'pending';
}

export function computeEffectiveNetworkWait(
    control: Pick<ParticipantControlView, 'networkWait' | 'networkWindow' | 'pendingReleaseEndpoints'>,
    effectiveDeadline: Date | null,
    now: Date,
): NetworkWaitState {
    const oldPending =
        control.networkWait.oldEndpointReleasePending === true
        || (Array.isArray(control.pendingReleaseEndpoints) && control.pendingReleaseEndpoints.length > 0);
    const win = control.networkWindow;
    if (effectiveDeadline && now.getTime() >= effectiveDeadline.getTime()) {
        return {
            waiting: false,
            reason: 'none',
            obscurePaper: false,
            confirmedLockUntil: win?.confirmedLockUntil
                ? new Date(win.confirmedLockUntil.getTime())
                : (control.networkWait.confirmedLockUntil
                    ? new Date(control.networkWait.confirmedLockUntil.getTime())
                    : null),
            endpointId: win?.endpointId ?? control.networkWait.endpointId ?? null,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    const isSwitchPending =
        control.networkWait.waiting
        && control.networkWait.reason === 'switch_machine_lock_pending';
    if (!win || !effectiveDeadline) {
        return {
            ...control.networkWait,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    if (
        isSwitchPending
        && control.networkWait.endpointId
        && win.endpointId !== control.networkWait.endpointId
    ) {
        return {
            ...control.networkWait,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    const lastApplyFailed =
        win.executionStatus === 'failed' || win.executionStatus === 'capability_not_supported';
    // Q10: After machine switch (roster or qualified spare), student MUST wait & obscure paper
    // until the new machine genuinely confirms network lock enforcement (clientConfirmed === true),
    // even if now < baseHardEndAt!
    const requiresSwitchConfirm = isSwitchPending || win.switchPending === true;
    if (requiresSwitchConfirm && !win.clientConfirmed) {
        return {
            waiting: true,
            reason: lastApplyFailed ? 'lock_apply_failed' : 'switch_machine_lock_pending',
            obscurePaper: true,
            confirmedLockUntil: win.confirmedLockUntil ? new Date(win.confirmedLockUntil.getTime()) : null,
            endpointId: win.endpointId,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    if (win.confirmedLockUntil === null) {
        if (!win.clientConfirmed) {
            return {
                waiting: true,
                reason: requiresSwitchConfirm
                    ? (lastApplyFailed ? 'lock_apply_failed' : 'switch_machine_lock_pending')
                    : (lastApplyFailed ? 'lock_apply_failed' : 'extend_lock_expired_pending'),
                obscurePaper: true,
                confirmedLockUntil: null,
                endpointId: win.endpointId,
                ...(oldPending ? { oldEndpointReleasePending: true } : {}),
            };
        }
        return {
            waiting: false,
            reason: 'none',
            obscurePaper: false,
            confirmedLockUntil: null,
            endpointId: win.endpointId,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    const resolved = resolveNetworkWaitState({
        networkLockActive: true,
        confirmedLockUntil: win.confirmedLockUntil,
        effectiveDeadline,
        now,
        lastApplyFailed,
        endpointId: win.endpointId,
        oldEndpointReleasePending: oldPending,
    });
    if (resolved.waiting && requiresSwitchConfirm && !lastApplyFailed) {
        return {
            ...resolved,
            reason: 'switch_machine_lock_pending',
        };
    }
    return resolved;
}

function cloneVigilSyncRecord(raw: ExamControlVigilSyncRecord | null | undefined): ExamControlVigilSyncRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const updatedAt = raw.updatedAt instanceof Date && !Number.isNaN(raw.updatedAt.getTime())
        ? new Date(raw.updatedAt.getTime())
        : new Date(String(raw.updatedAt ?? 0));
    return {
        syncStatus: raw.syncStatus,
        stage: raw.stage,
        expectedControlVersion: raw.expectedControlVersion,
        sessionId: raw.sessionId ?? null,
        machineId: raw.machineId ?? null,
        clientConfirmed: false,
        deliveryState: raw.deliveryState ?? null,
        conflictDetail: raw.conflictDetail ?? null,
        errorReason: raw.errorReason ?? null,
        httpStatus: raw.httpStatus ?? null,
        updatedAt: Number.isNaN(updatedAt.getTime()) ? new Date(0) : updatedAt,
    };
}

function toControlView(doc: ExamParticipantControlDoc | null): ParticipantControlView {
    if (!doc) return defaultControlView();
    return {
        firstEnteredAt: doc.firstEnteredAt instanceof Date ? new Date(doc.firstEnteredAt.getTime()) : null,
        paused: doc.paused === true,
        pausedAt: doc.pausedAt instanceof Date ? new Date(doc.pausedAt.getTime()) : null,
        pausedBy: typeof doc.pausedBy === 'number' ? doc.pausedBy : null,
        controlVersion: typeof doc.controlVersion === 'number' && Number.isSafeInteger(doc.controlVersion) && doc.controlVersion >= 0
            ? doc.controlVersion : 0,
        lastMachineId: typeof doc.lastMachineId === 'string' && doc.lastMachineId.trim() ? doc.lastMachineId.trim() : null,
        pendingReleaseEndpoints: Array.isArray(doc.pendingReleaseEndpoints)
            ? doc.pendingReleaseEndpoints.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : [],
        networkWait: doc.networkWait ? { ...doc.networkWait } : { ...NO_NETWORK_WAIT },
        networkWindow: cloneNetworkWindowRecord(doc.networkWindow),
        vigilSync: cloneVigilSyncRecord(doc.vigilSync),
        roundFeedbackFacts: doc.roundFeedbackFacts ? { ...doc.roundFeedbackFacts } : {},
    };
}

function bufferConfigOf(tdoc: Tdoc): PostExamBufferConfig {
    return {
        entryMode: (tdoc as { entryMode?: unknown }).entryMode,
        clientLoginBlockAfterMinutes: (tdoc as { clientLoginBlockAfterMinutes?: unknown }).clientLoginBlockAfterMinutes,
        postExamBufferMinutes: (tdoc as { postExamBufferMinutes?: unknown }).postExamBufferMinutes,
    };
}

function contestFormalEnd(tdoc: Tdoc): Date {
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) {
        throw new ValidationError('endAt', null, localizedErrorText`当前题目集尚未设置有效的截止时间，暂不支持单人作答控制。`);
    }
    try {
        const config = storedSetConfigOrNull(tdoc);
        if (config) return formalSetEnd(config.settings.late, tdoc.endAt);
        const legacy = (tdoc as { legacyDeadline?: { late: Parameters<typeof formalSetEnd>[0] } }).legacyDeadline;
        if (legacy) return formalSetEnd(legacy.late, tdoc.endAt);
        return new Date(tdoc.endAt.getTime());
    } catch {
        throw new ValidationError('endAt', null, localizedErrorText`当前题目集尚未设置有效的截止时间，暂不支持单人作答控制。`);
    }
}

function assertContestSupportsExamControl(tdoc: Tdoc): ReturnType<typeof storedSetConfigOrNull> {
    const participation = require('./contest-participation') as typeof import('./contest-participation');
    if (participation.getParticipationMode(tdoc) === 'team') {
        throw new ValidationError('contest', null, localizedErrorText`团队赛不支持单人作答控制操作。`);
    }
    if ((tdoc as { rule?: unknown }).rule === 'practice') {
        throw new ValidationError('contest', null, localizedErrorText`练习不支持单人作答控制。`);
    }
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        if (config.publication !== 'published') {
            throw new ValidationError('contest', null, localizedErrorText`请先发布题目集后再管理考生作答。`);
        }
    } else if (tdoc.rule !== 'exam') {
        throw new ValidationError('contest', null, localizedErrorText`当前题目集不支持单人作答控制。`);
    }
    contestFormalEnd(tdoc);
    return config;
}

function assertValidNow(value: Date): Date {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
        throw new ExamControlActionError('exam_control_time_invalid');
    }
    return value;
}

/** Read-only participant control projection. Missing records never backfill on read. */
export async function getParticipantControl(
    domainId: string,
    tid: ObjectId,
    uid: number,
): Promise<ParticipantControlView> {
    const coll = getOptionalColl<ExamParticipantControlDoc>('contest.examControls');
    if (!coll) return defaultControlView();
    const doc = await coll.findOne({ domainId, tid, uid });
    return toControlView(doc);
}

/** Batch read participant controls for ROOM.2/ROOM.3 rosters without writing missing rows. */
export async function listParticipantControls(
    domainId: string,
    tid: ObjectId,
    uids?: readonly number[],
): Promise<Map<number, ParticipantControlView>> {
    const coll = getOptionalColl<ExamParticipantControlDoc>('contest.examControls');
    if (!coll) return new Map();
    const filter: Record<string, unknown> = { domainId, tid };
    if (uids) {
        if (!uids.length) return new Map();
        filter.uid = { $in: [...new Set(uids)] };
    }
    const rows = await coll.find(filter).toArray();
    const map = new Map<number, ParticipantControlView>();
    for (const row of rows) {
        map.set(row.uid, toControlView(row));
    }
    return map;
}

/**
 * Q27: Record the student's first authorized entry into the waiting/prep page.
 * Idempotent: refreshing, re-logging in, or switching machines preserves the original timestamp
 * and never starts a round, consumes attempts, or modifies pause/controlVersion.
 */
export async function recordExamParticipantEntry(
    domainId: string,
    tid: ObjectId,
    uid: number,
    now = new Date(),
): Promise<{ entered: true; firstEnteredAt: Date; newlyRecorded: boolean }> {
    const at = assertValidNow(now);
    return withSetParticipantBoundary(domainId, tid, participantKey(uid), async () => {
        const existing = await controlsColl().findOne({ domainId, tid, uid });
        if (existing?.firstEnteredAt instanceof Date && !Number.isNaN(existing.firstEnteredAt.getTime())) {
            return {
                entered: true,
                firstEnteredAt: new Date(existing.firstEnteredAt.getTime()),
                newlyRecorded: false,
            };
        }
        if (existing) {
            const updated = await controlsColl().updateOne(
                { _id: existing._id, domainId, tid, uid, firstEnteredAt: null },
                { $set: { firstEnteredAt: at, updatedAt: at } },
            );
            if (updated.matchedCount === 1) {
                return { entered: true, firstEnteredAt: new Date(at.getTime()), newlyRecorded: true };
            }
            const reread = await controlsColl().findOne({ domainId, tid, uid });
            const recorded = reread?.firstEnteredAt instanceof Date ? reread.firstEnteredAt : at;
            return { entered: true, firstEnteredAt: new Date(recorded.getTime()), newlyRecorded: false };
        }
        const doc: ExamParticipantControlDoc = {
            _id: new ObjectId(),
            domainId,
            tid,
            uid,
            firstEnteredAt: at,
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 0,
            networkWait: { ...NO_NETWORK_WAIT },
            updatedAt: at,
            updatedBy: null,
        };
        await controlsColl().insertOne(doc);
        logger.info('exam participant entry recorded domain=%s tid=%s uid=%d', domainId, tid.toHexString(), uid);
        return { entered: true, firstEnteredAt: new Date(at.getTime()), newlyRecorded: true };
    });
}

/**
 * Q18 / §3.2: Monotonically latch per-round feedback opened facts so hiding feedback later
 * can never re-enable reopening or undoing that round. Reusable by POST.2.
 */
export async function markRoundFeedbackOpened(
    domainId: string,
    tid: ObjectId,
    uid: number,
    roundNo: number,
    patch: Partial<FeedbackOpenedFacts>,
    now = new Date(),
): Promise<FeedbackOpenedFacts> {
    const at = assertValidNow(now);
    if (!Number.isSafeInteger(roundNo) || roundNo < 1) {
        throw new ExamControlActionError('exam_control_round_not_found');
    }
    return withSetParticipantBoundary(domainId, tid, participantKey(uid), async () => {
        const roundKey = String(roundNo);
        const existing = await controlsColl().findOne({ domainId, tid, uid });
        const prior = existing?.roundFeedbackFacts?.[roundKey];
        const merged = mergeFeedbackOpenedFacts(
            mergeFeedbackOpenedFacts(emptyFeedbackOpenedFacts(), prior),
            patch,
        );
        if (existing) {
            const nextMap = { ...(existing.roundFeedbackFacts ?? {}), [roundKey]: merged };
            await controlsColl().updateOne(
                { _id: existing._id, domainId, tid, uid },
                { $set: { roundFeedbackFacts: nextMap, updatedAt: at } },
            );
        } else {
            await controlsColl().insertOne({
                _id: new ObjectId(),
                domainId,
                tid,
                uid,
                firstEnteredAt: null,
                paused: false,
                pausedAt: null,
                pausedBy: null,
                controlVersion: 0,
                networkWait: { ...NO_NETWORK_WAIT },
                roundFeedbackFacts: { [roundKey]: merged },
                updatedAt: at,
                updatedBy: null,
            });
        }
        return merged;
    });
}

/** Q13 / Q18 / §3.2: Monotonically latch contest-level post-deadline feedback/practice/answers opening. */
export async function markContestFeedbackOpened(
    domainId: string,
    tid: ObjectId,
    patch: Partial<FeedbackOpenedFacts>,
    now = new Date(),
): Promise<FeedbackOpenedFacts> {
    const at = assertValidNow(now);
    const existing = await contestFeedbackColl().findOne({ domainId, tid });
    const merged = mergeFeedbackOpenedFacts(
        mergeFeedbackOpenedFacts(emptyFeedbackOpenedFacts(), existing?.facts),
        patch,
    );
    if (existing) {
        await contestFeedbackColl().updateOne(
            { _id: existing._id, domainId, tid },
            { $set: { facts: merged, updatedAt: at } },
        );
    } else {
        await contestFeedbackColl().insertOne({
            _id: new ObjectId(),
            domainId,
            tid,
            facts: merged,
            updatedAt: at,
        });
    }
    return merged;
}

/** Update per-student network-wait state (for LINK.2 / LINK.3). */
export async function updateParticipantNetworkWait(
    domainId: string,
    tid: ObjectId,
    uid: number,
    networkWait: NetworkWaitState,
    actorUid: number | null = null,
    now = new Date(),
): Promise<ParticipantControlView> {
    const at = assertValidNow(now);
    return withSetParticipantBoundary(domainId, tid, participantKey(uid), async () => {
        const existing = await controlsColl().findOne({ domainId, tid, uid });
        if (existing) {
            await controlsColl().updateOne(
                { _id: existing._id, domainId, tid, uid },
                { $set: { networkWait: { ...networkWait }, updatedAt: at, updatedBy: actorUid } },
            );
            return toControlView({ ...existing, networkWait: { ...networkWait }, updatedAt: at, updatedBy: actorUid });
        }
        const doc: ExamParticipantControlDoc = {
            _id: new ObjectId(),
            domainId,
            tid,
            uid,
            firstEnteredAt: null,
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 0,
            networkWait: { ...networkWait },
            updatedAt: at,
            updatedBy: actorUid,
        };
        await controlsColl().insertOne(doc);
        return toControlView(doc);
    });
}

/**
 * LINK.2 (A08/A12-A15/A33-A35/X17): Shared projection reconciler invoked identically
 * by Vigil's async webhook callback (`/api/vigil/exam-network/window-projection`) and
 * active status queries (`/api/admin/exam-events/:eventId/network-execution/window-status`).
 *
 * Strictly monotonic on `projectionRevision`; NEVER mutates round state or deadlines
 * so a late receipt after a student's deadline can never reopen an ended exam (A13).
 */
export async function reconcileParticipantNetworkWindowProjection(
    projection: VigilSingleMachineWindowProjection,
    options: { now?: Date } = {},
): Promise<{ changed: boolean; updatedUids: number[]; record: ExamControlNetworkWindowRecord }> {
    const at = assertValidNow(options.now ?? new Date());
    if (
        !ObjectId.isValid(projection.contestId)
        || !ObjectId.isValid(projection.eventId)
        || !ObjectId.isValid(projection.executionId)
    ) {
        throw new ValidationError('projection', null, localizedErrorText`单机网络窗口投影标识无效。`);
    }
    const tid = new ObjectId(projection.contestId);
    const eventId = new ObjectId(projection.eventId);
    const executionId = new ObjectId(projection.executionId);
    const record: ExamControlNetworkWindowRecord = {
        activityId: projection.activityId,
        eventId: projection.eventId,
        executionId: projection.executionId,
        endpointId: projection.endpointId,
        networkPolicyRevision: projection.networkPolicyRevision,
        desiredOperation: projection.desiredOperation,
        desiredWindowRevision: projection.desiredWindowRevision,
        confirmedWindowRevision: projection.confirmedWindowRevision,
        baseHardEndAt: new Date(projection.baseHardEndAt),
        desiredHardEndAt: new Date(projection.desiredHardEndAt),
        confirmedLockUntil: projection.confirmedLockUntil ? new Date(projection.confirmedLockUntil) : null,
        executionStatus: projection.executionStatus,
        clientConfirmed: projection.clientConfirmed,
        lastCommandId: projection.lastCommandId,
        failureReason: projection.failureReason,
        retryCount: projection.retryCount,
        alertSuppressedCount: projection.alertSuppressedCount,
        projectionRevision: projection.projectionRevision,
        updatedAt: new Date(projection.updatedAt),
    };

    let windowChanged = false;
    const windowsColl = getOptionalColl<ExamSingleMachineNetworkWindowDoc>('exam.networkWindows');
    if (windowsColl) {
        const existingWin = await windowsColl.findOne({
            domainId: projection.domainId,
            activityId: projection.activityId,
            endpointId: projection.endpointId,
        });
        if (!existingWin) {
            await windowsColl.insertOne({
                _id: new ObjectId(),
                domainId: projection.domainId,
                contestId: tid,
                eventId,
                executionId,
                activityId: projection.activityId,
                endpointId: projection.endpointId,
                networkPolicyRevision: projection.networkPolicyRevision,
                desiredOperation: projection.desiredOperation,
                desiredWindowRevision: projection.desiredWindowRevision,
                confirmedWindowRevision: projection.confirmedWindowRevision,
                baseHardEndAt: record.baseHardEndAt,
                desiredHardEndAt: record.desiredHardEndAt,
                confirmedLockUntil: record.confirmedLockUntil,
                executionStatus: record.executionStatus,
                clientConfirmed: record.clientConfirmed,
                lastCommandId: record.lastCommandId,
                failureReason: record.failureReason,
                retryCount: record.retryCount,
                alertSuppressedCount: record.alertSuppressedCount,
                projectionRevision: record.projectionRevision,
                online: projection.online,
                affectedUids: [...projection.affectedUids],
                updatedAt: record.updatedAt,
            });
            windowChanged = true;
        } else if (projection.projectionRevision > existingWin.projectionRevision) {
            const updatedWin = await windowsColl.findOneAndUpdate(
                {
                    domainId: projection.domainId,
                    activityId: projection.activityId,
                    endpointId: projection.endpointId,
                    projectionRevision: existingWin.projectionRevision,
                },
                {
                    $set: {
                        networkPolicyRevision: record.networkPolicyRevision,
                        desiredOperation: record.desiredOperation,
                        desiredWindowRevision: record.desiredWindowRevision,
                        confirmedWindowRevision: record.confirmedWindowRevision,
                        baseHardEndAt: record.baseHardEndAt,
                        desiredHardEndAt: record.desiredHardEndAt,
                        confirmedLockUntil: record.confirmedLockUntil,
                        executionStatus: record.executionStatus,
                        clientConfirmed: record.clientConfirmed,
                        lastCommandId: record.lastCommandId,
                        failureReason: record.failureReason,
                        retryCount: record.retryCount,
                        alertSuppressedCount: record.alertSuppressedCount,
                        projectionRevision: record.projectionRevision,
                        online: projection.online,
                        affectedUids: [...projection.affectedUids],
                        updatedAt: record.updatedAt,
                    },
                },
                { returnDocument: 'after' },
            );
            windowChanged = Boolean(updatedWin);
        }
    }

    const uids = new Set<number>(projection.affectedUids);
    const ctrlColl = getOptionalColl<ExamParticipantControlDoc>('contest.examControls');
    if (ctrlColl) {
        const boundControls = await ctrlColl.find({
            domainId: projection.domainId,
            tid,
            'networkWindow.endpointId': projection.endpointId,
        } as never).toArray();
        for (const doc of boundControls) {
            if (typeof doc.uid === 'number' && doc.uid > 0) uids.add(doc.uid);
        }
    }

    const updatedUids: number[] = [];
    if (ctrlColl) {
        for (const uid of uids) {
            await withSetParticipantBoundary(projection.domainId, tid, participantKey(uid), async () => {
                const existing = await ctrlColl.findOne({ domainId: projection.domainId, tid, uid });
                const priorWindow = existing?.networkWindow;
                const existingPending = new Set<string>(
                    Array.isArray(existing?.pendingReleaseEndpoints)
                        ? existing.pendingReleaseEndpoints.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
                        : [],
                );
                const isOtherEndpoint = Boolean(
                    (priorWindow && priorWindow.endpointId !== record.endpointId)
                    || (
                        existing?.lastMachineId
                        && existing.lastMachineId !== record.endpointId
                        && record.desiredOperation === 'release'
                    ),
                );
                if (isOtherEndpoint && existing) {
                    // A14 / X19: A projection arriving for a PREVIOUS machine (e.g. old machine
                    // reconnecting and releasing) MUST NEVER overwrite the student's current
                    // active machine's networkWindow or clear/re-trigger its wait state!
                    if (record.desiredOperation !== 'release' && !existingPending.has(record.endpointId)) {
                        return;
                    }
                    const hadEndpoint = existingPending.has(record.endpointId);
                    if (record.executionStatus === 'released' && record.clientConfirmed) {
                        existingPending.delete(record.endpointId);
                    } else if (
                        record.desiredOperation === 'release'
                        && (
                            record.executionStatus === 'awaiting_release'
                            || record.executionStatus === 'sent'
                            || record.executionStatus === 'failed'
                            || record.executionStatus === 'unknown'
                            || record.executionStatus === 'not_sent'
                        )
                    ) {
                        existingPending.add(record.endpointId);
                    }
                    const nextPending = Array.from(existingPending).sort();
                    const prevOldFlag = existing.networkWait?.oldEndpointReleasePending === true;
                    const nextOldFlag = nextPending.length > 0;
                    if (
                        hadEndpoint === existingPending.has(record.endpointId)
                        && prevOldFlag === nextOldFlag
                    ) {
                        return;
                    }
                    const nextWait: NetworkWaitState = {
                        ...(existing.networkWait ?? { ...NO_NETWORK_WAIT }),
                    };
                    if (nextOldFlag) {
                        nextWait.oldEndpointReleasePending = true;
                    } else {
                        delete nextWait.oldEndpointReleasePending;
                    }
                    await ctrlColl.updateOne(
                        { _id: existing._id, domainId: projection.domainId, tid, uid },
                        {
                            $set: {
                                pendingReleaseEndpoints: nextPending,
                                networkWait: nextWait,
                                updatedAt: at,
                            },
                        },
                    );
                    updatedUids.push(uid);
                    return;
                }
                if (
                    priorWindow
                    && priorWindow.activityId === record.activityId
                    && priorWindow.endpointId === record.endpointId
                    && (
                        priorWindow.projectionRevision > record.projectionRevision
                        || (
                            priorWindow.projectionRevision === record.projectionRevision
                            && priorWindow.executionStatus === record.executionStatus
                            && priorWindow.clientConfirmed === record.clientConfirmed
                            && priorWindow.desiredWindowRevision === record.desiredWindowRevision
                            && priorWindow.confirmedWindowRevision === record.confirmedWindowRevision
                        )
                    )
                ) {
                    return;
                }
                const nextView = toControlView(existing);
                const preserveSwitchPending = Boolean(
                    priorWindow
                    && priorWindow.endpointId === record.endpointId
                    && priorWindow.switchPending === true
                    && !record.clientConfirmed,
                );
                const nextRecord: ExamControlNetworkWindowRecord = {
                    ...record,
                    ...(preserveSwitchPending ? { switchPending: true } : {}),
                };
                nextView.networkWindow = nextRecord;
                const effectiveWait = computeEffectiveNetworkWait(nextView, nextRecord.desiredHardEndAt, at);
                if (existing) {
                    await ctrlColl.updateOne(
                        { _id: existing._id, domainId: projection.domainId, tid, uid },
                        {
                            $set: {
                                networkWindow: nextRecord,
                                networkWait: effectiveWait,
                                updatedAt: at,
                            },
                        },
                    );
                } else {
                    await ctrlColl.insertOne({
                        _id: new ObjectId(),
                        domainId: projection.domainId,
                        tid,
                        uid,
                        firstEnteredAt: null,
                        paused: false,
                        pausedAt: null,
                        pausedBy: null,
                        controlVersion: 0,
                        networkWait: effectiveWait,
                        networkWindow: nextRecord,
                        updatedAt: at,
                        updatedBy: null,
                    });
                }
                updatedUids.push(uid);
            });
        }
    }

    return { changed: windowChanged || updatedUids.length > 0, updatedUids, record };
}

/** Q1 / Q10 / Q12 / Q28: Gate before opening a new round (never starts a round or personal limit while paused/waiting). */
export async function assertParticipantCanOpenRound(
    domainId: string,
    tid: ObjectId,
    uid: number,
    options: {
        expectedControlVersion?: number;
        resumingExistingOpenRound?: boolean;
        now?: Date;
        effectiveDeadline?: Date | null;
    } = {},
): Promise<ParticipantControlView> {
    const control = await getParticipantControl(domainId, tid, uid);
    if (
        options.expectedControlVersion !== undefined
        && options.expectedControlVersion !== control.controlVersion
    ) {
        throw new ExamControlActionError('exam_control_stale_version');
    }
    const effectiveWait = computeEffectiveNetworkWait(
        control,
        options.effectiveDeadline ?? control.networkWindow?.desiredHardEndAt ?? null,
        options.now ?? new Date(),
    );
    if (effectiveWait.waiting) {
        throw new ExamControlActionError('exam_control_network_wait');
    }
    if (control.paused && !options.resumingExistingOpenRound) {
        throw new ExamControlActionError('exam_control_paused');
    }
    return { ...control, networkWait: effectiveWait };
}

/** Q1 / Q2 / Q10 / Q12 / Q30 / Q34: Gate formal writes (save, code submit, student hand-in) under participant boundary. */
export async function assertParticipantCanWrite(
    domainId: string,
    tid: ObjectId,
    uid: number,
    input: {
        roundState: 'open' | 'closed';
        closeReason?: RoundCloseReason | null;
        now: Date;
        effectiveDeadline: Date;
        expectedControlVersion?: number;
        alreadyAccepted?: boolean;
        supplementPids?: readonly number[];
        targetPid?: number;
    },
): Promise<{ mode: 'idempotent_replay' | 'resume_current' | 'supplement_added'; control: ParticipantControlView }> {
    const control = await getParticipantControl(domainId, tid, uid);
    const effectiveWait = computeEffectiveNetworkWait(control, input.effectiveDeadline, input.now);
    const decision = canAcceptStudentWrite({
        roundState: input.roundState,
        closeReason: input.closeReason,
        now: input.now,
        effectiveDeadline: input.effectiveDeadline,
        paused: control.paused,
        networkWait: effectiveWait,
        currentControlVersion: control.controlVersion,
        expectedControlVersion: input.expectedControlVersion,
        alreadyAccepted: input.alreadyAccepted,
        supplementPids: input.supplementPids,
        targetPid: input.targetPid,
    });
    if ('code' in decision) {
        throw new ExamControlActionError(decision.code);
    }
    return { mode: decision.mode, control: { ...control, networkWait: effectiveWait } };
}

/** Q1 / Q10 / Q12 / Q30: Block contest pretests while paused, waiting network lock, or using stale control version. */
export async function assertParticipantCanPretestInContest(
    domainId: string,
    tid: ObjectId,
    uid: number,
    contestTeamId?: ObjectId | null,
    options: { now?: Date; expectedControlVersion?: number; effectiveDeadline?: Date | null } = {},
): Promise<void> {
    if (contestTeamId) return;
    const control = await getParticipantControl(domainId, tid, uid);
    if (
        options.expectedControlVersion !== undefined
        && options.expectedControlVersion !== control.controlVersion
    ) {
        throw new ExamControlActionError('exam_control_stale_version');
    }
    const effectiveWait = computeEffectiveNetworkWait(
        control,
        options.effectiveDeadline ?? control.networkWindow?.desiredHardEndAt ?? null,
        options.now ?? new Date(),
    );
    if (effectiveWait.waiting) {
        throw new ExamControlActionError('exam_control_network_wait');
    }
    if (control.paused) {
        throw new ExamControlActionError('exam_control_paused');
    }
}

async function reloadLiveContestDoc(domainId: string, tid: ObjectId, fallback: Tdoc): Promise<Tdoc> {
    const contestId = require.resolve('./contest');
    const cachedContest = require.cache[contestId]?.exports as typeof import('./contest') | undefined;
    if (typeof cachedContest?.get === 'function') {
        return (await cachedContest.get(domainId, tid)) ?? fallback;
    }
    const docColl = getOptionalColl<Tdoc>('document');
    if (docColl) {
        const live = await docColl.findOne({ domainId, docType: 30, docId: tid });
        if (live) return live;
    }
    return fallback;
}

/** Compute live contest after-deadline open state across all formal participants (Q4, Q5, Q14, Q16, Q34). */
export async function computeContestAfterDeadlineState(
    domainId: string,
    tid: ObjectId,
    now = new Date(),
    preloadedTdoc?: Tdoc,
): Promise<ContestAfterDeadlineEvaluation> {
    const at = assertValidNow(now);
    const tdoc = preloadedTdoc ?? await (require('./contest') as typeof import('./contest')).get(domainId, tid);
    const contestEndAt = contestFormalEnd(tdoc);
    const bufferConfig = bufferConfigOf(tdoc);
    const config = storedSetConfigOrNull(tdoc);
    const participants: ParticipantAfterDeadlineFact[] = [];

    if (config) {
        const roundsColl = getOptionalColl<import('./set-round').RoundDoc>('contest.rounds');
        if (roundsColl) {
            const roundDocs = await roundsColl.find({ domainId, tid }).toArray();
            const controlDocs = await listParticipantControls(domainId, tid);
            for (const round of roundDocs) {
                const uid = round.participantKey.startsWith('u:') ? Number(round.participantKey.slice(2)) : null;
                const ctrl = uid !== null && Number.isSafeInteger(uid) ? controlDocs.get(uid) : undefined;
                const deadline = roundEffectiveEnd(config.settings, contestEndAt, round);
                const closeReason = round.state === 'closed' ? resolveRoundCloseReason(round.closeReason) : null;
                const hasPendingSupplement = round.state === 'closed'
                    && closeReason === 'student_hand_in'
                    && !round.legacy?.scoreLocked
                    && Array.isArray(round.supplementPids)
                    && round.supplementPids.length > 0;
                if (round.state === 'open' || hasPendingSupplement) {
                    participants.push({
                        roundState: round.state,
                        effectiveDeadline: deadline,
                        hasPendingSupplement,
                        closeReason,
                        paused: ctrl?.paused === true,
                        networkWait: ctrl ? computeEffectiveNetworkWait(ctrl, deadline, at) : undefined,
                    });
                }
            }
        }
    } else if (tdoc.rule === 'exam') {
        const statusColl = getOptionalColl<Record<string, unknown>>('document.status');
        if (statusColl) {
            const formalDoc = { ...tdoc, endAt: contestEndAt };
            const statusDocs = await statusColl.find({
                domainId,
                docType: 30,
                docId: tid,
                startAt: { $exists: true },
                paperFinalizedAt: { $exists: false },
            }).toArray();
            const controlDocs = await listParticipantControls(domainId, tid);
            for (const status of statusDocs) {
                const statusClock = status as unknown as import('@hydrooj/common').ExamPaperStatusClock;
                if (!isExamPaperStarted(statusClock) || isExamPaperFinalized(statusClock)) continue;
                const uid = typeof status.uid === 'number' ? status.uid : null;
                const ctrl = uid !== null ? controlDocs.get(uid) : undefined;
                const personalEnd = examPaperPersonalEnd(formalDoc, statusClock);
                participants.push({
                    roundState: 'open',
                    effectiveDeadline: personalEnd,
                    paused: ctrl?.paused === true,
                    networkWait: ctrl ? computeEffectiveNetworkWait(ctrl, personalEnd, at) : undefined,
                });
            }
        }
    }

    return evaluateContestAfterDeadline({
        contestEndAt,
        bufferConfig,
        now: at,
        participants,
    });
}

/** Check whether a single user still holds an active personal extension past `tdoc.endAt` (for `authorization.afterEnd = false`). */
export async function hasActiveExtendedRoundForUser(
    tdoc: Tdoc,
    uid: number,
    now = new Date(),
): Promise<boolean> {
    const at = assertValidNow(now);
    const participation = require('./contest-participation') as typeof import('./contest-participation');
    if (participation.getParticipationMode(tdoc) === 'team') return false;
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        if (config.publication !== 'published' || !(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) {
            return false;
        }
        const formalEnd = contestFormalEnd(tdoc);
        const roundsColl = getOptionalColl<import('./set-round').RoundDoc>('contest.rounds');
        if (!roundsColl) return false;
        const rounds = await roundsColl.find({
            domainId: tdoc.domainId,
            tid: tdoc.docId,
            participantKey: participantKey(uid),
        }).toArray();
        return rounds.some((round) => isRoundActiveAt(config.settings, formalEnd, round, at));
    }
    if (tdoc.rule === 'exam' && tdoc.endAt instanceof Date && !Number.isNaN(tdoc.endAt.getTime())) {
        const statusColl = getOptionalColl<Record<string, unknown>>('document.status');
        if (!statusColl) return false;
        const status = await statusColl.findOne({
            domainId: tdoc.domainId,
            docType: 30,
            docId: tdoc.docId,
            uid,
        }) as Record<string, unknown> | null;
        if (!status || !isExamPaperStarted(status) || isExamPaperFinalized(status)) return false;
        const formalDoc = { ...tdoc, endAt: contestFormalEnd(tdoc) };
        return at.getTime() < examPaperPersonalEnd(formalDoc, status).getTime();
    }
    return false;
}

const BLOCKING_FEEDBACK_KEYS = [
    'afterDeadlineFeedbackOpened',
    'freePracticeOpened',
    'answersOpened',
    'objectiveNewFeedbackOpened',
    'codeNewFeedbackOpened',
] as const;

function pickBlockingFeedbackPatch(facts: FeedbackOpenedFacts): Partial<FeedbackOpenedFacts> {
    const patch: Partial<FeedbackOpenedFacts> = {};
    for (const key of BLOCKING_FEEDBACK_KEYS) {
        if (facts[key]) patch[key] = true;
    }
    return patch;
}

function hasBlockingFeedbackPatch(patch: Partial<FeedbackOpenedFacts>): boolean {
    return BLOCKING_FEEDBACK_KEYS.some((key) => patch[key] === true);
}

function hasUnlatchedFacts(existing: Partial<FeedbackOpenedFacts> | null | undefined, patch: Partial<FeedbackOpenedFacts>): boolean {
    return BLOCKING_FEEDBACK_KEYS.some((key) => patch[key] === true && existing?.[key] !== true);
}

function deriveContestLevelFeedbackPatch(
    tdoc: Tdoc,
    afterDeadlineOpen: boolean,
    now: Date,
): Partial<FeedbackOpenedFacts> {
    const config = storedSetConfigOrNull(tdoc);
    const freePracticeEnabled = isFreePracticeConfigured(tdoc);
    if (config) {
        if (config.publication !== 'published') return {};
        const derived = deriveFeedbackOpenedFacts({
            feedback: config.settings.feedback,
            roundClosedAt: null,
            now,
            contestAfterDeadlineOpen: afterDeadlineOpen,
            freePracticeEnabled,
            answersPublished: false,
            answersAfterDeadlineEnabled: Boolean((tdoc as { answersAfterDeadline?: boolean }).answersAfterDeadline),
        });
        return pickBlockingFeedbackPatch(derived);
    }
    if (!afterDeadlineOpen) return {};
    const patch: Partial<FeedbackOpenedFacts> = {};
    if (tdoc.rule === 'exam' || tdoc.rule === 'oi' || tdoc.rule === 'ledo' || tdoc.rule === 'strictioi') {
        patch.afterDeadlineFeedbackOpened = true;
    }
    if (freePracticeEnabled) patch.freePracticeOpened = true;
    return patch;
}

/**
 * Q4 / Q5 / Q13 / Q14 / Q16 / Q18 / X13:
 * Unified runtime check for global after-deadline open state.
 * When `open === true` and post-deadline feedback/practice has not yet been latched,
 * re-evaluates and monotonically latches `contest.examFeedbackFacts` under `withContestEditBoundary`
 * so concurrent `reopen_timeout_round`/`undo_hand_in` calls serialize strictly (never both open and reopen).
 */
export async function resolveContestAfterDeadlineState(
    domainId: string,
    tid: ObjectId,
    now = new Date(),
    preloadedTdoc?: Tdoc,
    options: { latch?: boolean; insideEditBoundary?: boolean } = {},
): Promise<ContestAfterDeadlineEvaluation> {
    const at = assertValidNow(now);
    const tdoc = preloadedTdoc ?? await (require('./contest') as typeof import('./contest')).get(domainId, tid);
    if (tdoc.endAt === undefined || tdoc.endAt === null) {
        return { open: false, bufferEndAt: at, blockingCount: 0, latestBlockingDeadline: null };
    }
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) {
        if (storedSetConfigOrNull(tdoc)?.publication === 'draft') {
            return { open: false, bufferEndAt: at, blockingCount: 0, latestBlockingDeadline: null };
        }
    }
    const contestEndAt = contestFormalEnd(tdoc);
    const bufferEndAt = contestBufferEndAt(contestEndAt, bufferConfigOf(tdoc));
    if (at.getTime() < bufferEndAt.getTime()) {
        return { open: false, bufferEndAt, blockingCount: 0, latestBlockingDeadline: null };
    }
    const initial = await computeContestAfterDeadlineState(domainId, tid, at, tdoc);
    if (!initial.open || options.latch === false) return initial;

    const candidatePatch = deriveContestLevelFeedbackPatch(tdoc, true, at);
    if (!hasBlockingFeedbackPatch(candidatePatch)) return initial;

    const feedbackColl = getOptionalColl<ExamContestFeedbackFactsDoc>('contest.examFeedbackFacts');
    if (!feedbackColl) return initial;
    const existingDoc = await feedbackColl.findOne({ domainId, tid });
    if (!hasUnlatchedFacts(existingDoc?.facts, candidatePatch)) return initial;

    const confirmAndLatch = async (): Promise<ContestAfterDeadlineEvaluation> => {
        const liveTdoc = await reloadLiveContestDoc(domainId, tid, tdoc);
        const fresh = await computeContestAfterDeadlineState(domainId, tid, at, liveTdoc);
        if (!fresh.open) return fresh;
        const freshPatch = deriveContestLevelFeedbackPatch(liveTdoc, true, at);
        if (hasBlockingFeedbackPatch(freshPatch)) {
            await markContestFeedbackOpened(domainId, tid, freshPatch, at);
            logger.info(
                'exam_control after_deadline feedback latched domain=%s tid=%s facts=%j',
                domainId,
                tid.toHexString(),
                Object.keys(freshPatch),
            );
        }
        return fresh;
    };

    if (options.insideEditBoundary) return confirmAndLatch();
    return withContestEditBoundary(domainId, tid, confirmAndLatch, 'write');
}

/**
 * X13 / A22 / A23:
 * Call INSIDE `withContestEditBoundary` BEFORE persisting settings changes.
 * Latches any contest-level or per-round feedback/practice facts that were already open under `beforeTdoc`
 * at `now` (even if zero students visited or timed-out rounds have not yet been settled), so hiding
 * feedback or pushing deadlines forward cannot retroactively enable reopen/undo.
 */
export async function latchContestFeedbackBeforeSettingsChange(
    domainId: string,
    tid: ObjectId,
    beforeTdoc: Tdoc,
    now = new Date(),
): Promise<void> {
    const at = assertValidNow(now);
    if (!(beforeTdoc.endAt instanceof Date) || Number.isNaN(beforeTdoc.endAt.getTime())) return;
    const beforeConfig = storedSetConfigOrNull(beforeTdoc);
    if (beforeConfig && beforeConfig.publication !== 'published') return;
    if (!getOptionalColl<ExamContestFeedbackFactsDoc>('contest.examFeedbackFacts')) return;

    const beforeFormalEnd = contestFormalEnd(beforeTdoc);
    const beforeBufferEnd = contestBufferEndAt(beforeFormalEnd, bufferConfigOf(beforeTdoc));
    const beforeAfterDeadlineOpen = at.getTime() >= beforeBufferEnd.getTime()
        ? (await computeContestAfterDeadlineState(domainId, tid, at, beforeTdoc)).open
        : false;
    const beforeContestPatch = deriveContestLevelFeedbackPatch(beforeTdoc, beforeAfterDeadlineOpen, at);
    if (hasBlockingFeedbackPatch(beforeContestPatch)) {
        await markContestFeedbackOpened(domainId, tid, beforeContestPatch, at);
        logger.info(
            'exam_control feedback latched before settings change domain=%s tid=%s facts=%j',
            domainId,
            tid.toHexString(),
            Object.keys(beforeContestPatch),
        );
    }

    if (beforeConfig) {
        const { objective, code } = beforeConfig.settings.feedback;
        const objAfterRound = objective.reveal !== 'none' && objective.when === 'after_round';
        const codeAfterRound = code.reveal !== 'none' && code.when === 'after_round';
        if (objAfterRound || codeAfterRound) {
            const formalEnd = contestFormalEnd(beforeTdoc);
            const roundsColl = getOptionalColl<import('./set-round').RoundDoc>('contest.rounds');
            const roundDocs = roundsColl ? await roundsColl.find({ domainId, tid }).toArray() : [];
            const ops: Array<{ updateOne: { filter: Record<string, unknown>; update: Record<string, unknown> } }> = [];
            for (const round of roundDocs) {
                const isClosedAtNow = round.state === 'closed'
                    ? (!round.closedAt || round.closedAt.getTime() <= at.getTime())
                    : at.getTime() >= roundEffectiveEnd(beforeConfig.settings, formalEnd, round).getTime();
                if (!isClosedAtNow) continue;
                const existingLatch = (round as { feedbackOpenedFacts?: Partial<FeedbackOpenedFacts> }).feedbackOpenedFacts;
                const nextLatch: Partial<FeedbackOpenedFacts> = {
                    ...(existingLatch ?? {}),
                    ...(objAfterRound ? { objectiveNewFeedbackOpened: true } : {}),
                    ...(codeAfterRound ? { codeNewFeedbackOpened: true } : {}),
                };
                const changed = (objAfterRound && existingLatch?.objectiveNewFeedbackOpened !== true)
                    || (codeAfterRound && existingLatch?.codeNewFeedbackOpened !== true);
                if (!changed) continue;
                ops.push({
                    updateOne: {
                        filter: { _id: round._id, domainId, tid },
                        update: { $set: { feedbackOpenedFacts: nextLatch } },
                    },
                });
            }
            if (roundsColl && ops.length) {
                await roundsColl.bulkWrite(ops);
                logger.info(
                    'exam_control round feedback latched before settings change domain=%s tid=%s rounds=%d',
                    domainId,
                    tid.toHexString(),
                    ops.length,
                );
            }
        }
    } else if (beforeTdoc.rule === 'exam' && examShowsVerdict(beforeTdoc)) {
        const statusColl = getOptionalColl<Record<string, unknown>>('document.status');
        if (!statusColl) return;
        const statuses = await statusColl.find({
            domainId,
            docType: 30,
            docId: tid,
            paperFinalizedAt: { $exists: true },
        }).toArray();
        for (const status of statuses) {
            const uid = typeof status.uid === 'number' ? status.uid : null;
            if (uid === null) continue;
            const roundNo = Math.max(1, examAttemptsUsed(status as unknown as import('@hydrooj/common').ExamPaperStatusClock));
            await markRoundFeedbackOpened(domainId, tid, uid, roundNo, { objectiveNewFeedbackOpened: true }, at);
        }
    }
}

/**
 * X13 / A22 / A23:
 * Call INSIDE `withContestEditBoundary` AFTER persisting settings changes.
 * Immediately latches newly opened facts (e.g. `gradesReleased: true` or newly open `after_deadline`/`practice`)
 * before releasing the edit boundary so queued reopen/undo actions observe the release monotonically.
 */
export async function latchContestFeedbackAfterSettingsChange(
    domainId: string,
    tid: ObjectId,
    afterTdoc: Tdoc,
    now = new Date(),
): Promise<void> {
    const at = assertValidNow(now);
    if (!(afterTdoc.endAt instanceof Date) || Number.isNaN(afterTdoc.endAt.getTime())) return;
    const afterConfig = storedSetConfigOrNull(afterTdoc);
    if (afterConfig && afterConfig.publication !== 'published') return;
    if (!getOptionalColl<ExamContestFeedbackFactsDoc>('contest.examFeedbackFacts')) return;

    const afterFormalEnd = contestFormalEnd(afterTdoc);
    const afterBufferEnd = contestBufferEndAt(afterFormalEnd, bufferConfigOf(afterTdoc));
    const afterDeadlineOpen = at.getTime() >= afterBufferEnd.getTime()
        ? (await computeContestAfterDeadlineState(domainId, tid, at, afterTdoc)).open
        : false;
    const afterContestPatch = deriveContestLevelFeedbackPatch(afterTdoc, afterDeadlineOpen, at);
    if (hasBlockingFeedbackPatch(afterContestPatch)) {
        await markContestFeedbackOpened(domainId, tid, afterContestPatch, at);
        logger.info(
            'exam_control feedback latched after settings change domain=%s tid=%s facts=%j',
            domainId,
            tid.toHexString(),
            Object.keys(afterContestPatch),
        );
    }
}

function isFreePracticeConfigured(tdoc: Tdoc): boolean {
    const participation = require('./contest-participation') as typeof import('./contest-participation');
    const config = storedSetConfigOrNull(tdoc);
    const practiceKind = resolvePostEndPracticeKind({
        purpose: config?.purpose ?? null,
        rule: tdoc.rule,
        participationMode: participation.getParticipationMode(tdoc),
    });
    const late = config
        ? config.settings.late
        : ((tdoc as { legacyDeadline?: { late?: Parameters<typeof resolvePostEndAccess>[0]['late'] } }).legacyDeadline?.late ?? null);
    return resolvePostEndAccess({
        practiceKind,
        allowPostContestView: tdoc.allowPostContestView,
        allowPostContestPractice: tdoc.allowPostContestPractice,
        allowPostContestSubmit: tdoc.allowPostContestSubmit,
        late,
    }) === 'practice';
}

interface LegacyRoundProjection {
    roundNo: number | null;
    roundState: 'open' | 'closed' | null;
    startedAt: Date | null;
    closedAt: Date | null;
    closeReason: RoundCloseReason | null;
    baseDeadline: Date | null;
    effectiveDeadline: Date | null;
    summary: RoundSummaryForReopen | null;
    rawStatus: Record<string, unknown> | null;
}

function projectLegacyExamRound(
    tdoc: Tdoc,
    status: Record<string, unknown> | null,
    now: Date,
): LegacyRoundProjection {
    const formalEnd = contestFormalEnd(tdoc);
    const formalDoc = { ...tdoc, endAt: formalEnd };
    const started = isExamPaperStarted(status);
    if (!started || !status) {
        return {
            roundNo: null,
            roundState: null,
            startedAt: null,
            closedAt: null,
            closeReason: null,
            baseDeadline: null,
            effectiveDeadline: null,
            summary: null,
            rawStatus: status,
        };
    }
    const startedAt = asExamPaperDate(status.startAt)!;
    const finalized = isExamPaperFinalized(status);
    const baseDeadline = examPaperBasePersonalEnd(formalDoc, status);
    const effectiveDeadline = examPaperPersonalEnd(formalDoc, status);
    const used = examAttemptsUsed(status);
    const roundNo = finalized ? Math.max(1, used) : used + 1;

    if (finalized) {
        const closedAt = asExamPaperDate(status.paperFinalizedAt)!;
        const closeReason = examPaperCloseReason(status);
        return {
            roundNo,
            roundState: 'closed',
            startedAt,
            closedAt,
            closeReason,
            baseDeadline,
            effectiveDeadline,
            summary: {
                roundNo,
                state: 'closed',
                startedAt,
                closedAt,
                closeReason,
                effectiveDeadline,
            },
            rawStatus: status,
        };
    }

    if (now.getTime() >= effectiveDeadline.getTime()) {
        return {
            roundNo,
            roundState: 'closed',
            startedAt,
            closedAt: effectiveDeadline,
            closeReason: 'timeout',
            baseDeadline,
            effectiveDeadline,
            summary: {
                roundNo,
                state: 'closed',
                startedAt,
                closedAt: effectiveDeadline,
                closeReason: 'timeout',
                effectiveDeadline,
            },
            rawStatus: status,
        };
    }

    return {
        roundNo,
        roundState: 'open',
        startedAt,
        closedAt: null,
        closeReason: null,
        baseDeadline,
        effectiveDeadline,
        summary: {
            roundNo,
            state: 'open',
            startedAt,
            closedAt: null,
            closeReason: null,
            effectiveDeadline,
        },
        rawStatus: status,
    };
}

function resolveEntryStage(
    control: ParticipantControlView,
    roundState: 'open' | 'closed' | null,
    hasSupplement: boolean,
    now: Date,
    effectiveDeadline: Date | null,
): StudentEntryStage {
    if (roundState === 'open' && effectiveDeadline && now.getTime() < effectiveDeadline.getTime()) {
        return 'answering';
    }
    if (roundState === 'closed') {
        if (hasSupplement && effectiveDeadline && now.getTime() < effectiveDeadline.getTime()) {
            return 'supplement_answering';
        }
        return 'finished';
    }
    if (roundState === 'open') return 'finished';
    return control.firstEnteredAt ? 'entered_not_started' : 'not_entered';
}

async function resolveFeedbackFactsForRound(input: {
    domainId: string;
    tid: ObjectId;
    tdoc: Tdoc;
    control: ParticipantControlView;
    targetRoundNo: number | null;
    roundClosedAt: Date | null;
    roundStoredLatch?: Partial<FeedbackOpenedFacts> | null;
    legacyFinalized?: boolean;
    afterDeadlineOpen: boolean;
    now: Date;
    answersPublished?: boolean;
}): Promise<FeedbackOpenedFacts> {
    const contestLatchDoc = await contestFeedbackColl().findOne({ domainId: input.domainId, tid: input.tid });
    const roundKey = input.targetRoundNo !== null ? String(input.targetRoundNo) : null;
    const perRoundControlLatch = roundKey ? input.control.roundFeedbackFacts[roundKey] : undefined;
    let historical = mergeFeedbackOpenedFacts(emptyFeedbackOpenedFacts(), contestLatchDoc?.facts);
    historical = mergeFeedbackOpenedFacts(historical, perRoundControlLatch);
    historical = mergeFeedbackOpenedFacts(historical, input.roundStoredLatch);

    const config = storedSetConfigOrNull(input.tdoc);
    const freePracticeEnabled = isFreePracticeConfigured(input.tdoc);
    if (config) {
        return deriveFeedbackOpenedFacts({
            feedback: config.settings.feedback,
            roundClosedAt: input.roundClosedAt,
            now: input.now,
            contestAfterDeadlineOpen: input.afterDeadlineOpen,
            freePracticeEnabled,
            answersPublished: Boolean(input.answersPublished),
            answersAfterDeadlineEnabled: Boolean((input.tdoc as { answersAfterDeadline?: boolean }).answersAfterDeadline),
            historical,
        });
    }

    const legacyObjectiveRevealedOnClose = Boolean(
        input.tdoc.rule === 'exam' && input.legacyFinalized && examShowsVerdict(input.tdoc),
    );
    return mergeFeedbackOpenedFacts({
        afterDeadlineFeedbackOpened: input.afterDeadlineOpen,
        freePracticeOpened: input.afterDeadlineOpen && freePracticeEnabled,
        answersOpened: Boolean(input.answersPublished),
        objectiveNewFeedbackOpened: legacyObjectiveRevealedOnClose,
        codeNewFeedbackOpened: false,
    }, historical);
}

function computeAllowedActions(input: {
    paused: boolean;
    latestRoundNo: number | null;
    roundState: 'open' | 'closed' | null;
    baseDeadline: Date | null;
    effectiveDeadline: Date | null;
    roundsForReopen: readonly RoundSummaryForReopen[];
    feedbackFacts: FeedbackOpenedFacts;
    now: Date;
}): ExamControlAction[] {
    const allowed: ExamControlAction[] = [];
    if (input.paused) allowed.push('resume');
    else allowed.push('pause');

    const isOpenActive = input.roundState === 'open'
        && input.effectiveDeadline !== null
        && input.now.getTime() < input.effectiveDeadline.getTime();
    if (isOpenActive) {
        allowed.push('extend_deadline');
        if (
            input.baseDeadline !== null
            && input.effectiveDeadline !== null
            && input.effectiveDeadline.getTime() > input.baseDeadline.getTime()
            && input.effectiveDeadline.getTime() > input.now.getTime() + 1
        ) {
            allowed.push('reduce_deadline');
        }
    }

    if (input.latestRoundNo !== null && input.roundState === 'closed') {
        const reopen = canReopenOrUndoRound({
            action: 'reopen_timeout_round',
            targetRoundNo: input.latestRoundNo,
            rounds: input.roundsForReopen,
            now: input.now,
            feedbackFacts: input.feedbackFacts,
        });
        if (reopen.allowed) allowed.push('reopen_timeout_round');

        const undo = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: input.latestRoundNo,
            rounds: input.roundsForReopen,
            now: input.now,
            feedbackFacts: input.feedbackFacts,
        });
        if (undo.allowed) allowed.push('undo_hand_in');
    }

    return allowed;
}

function buildOperationFingerprint(input: {
    targetUid: number;
    action: ExamControlAction;
    expectedControlVersion: number;
    expectedRoundNo: number | null;
    extendMinutes?: number;
    targetDeadline?: Date;
    expectedSessionId?: string | null;
}): string {
    return createHash('sha256').update(stableAnswerBody({
        targetUid: input.targetUid,
        action: input.action,
        expectedControlVersion: input.expectedControlVersion,
        expectedRoundNo: input.expectedRoundNo,
        extendMinutes: input.extendMinutes ?? null,
        targetDeadline: input.targetDeadline ? input.targetDeadline.toISOString() : null,
        expectedSessionId: input.expectedSessionId ?? null,
    })).digest('hex');
}

function buildControlSnapshotForConfigured(
    tdoc: Tdoc,
    rounds: readonly import('./set-round').RoundDoc[],
    now: Date,
) {
    const config = readStoredSetConfig(tdoc);
    const contestEndAt = contestFormalEnd(tdoc);
    const bufferConfig = bufferConfigOf(tdoc);
    const latest = findLatestOpenedRound(rounds);
    const baseDeadline = latest
        ? (latest.baseDeadlineAt instanceof Date ? new Date(latest.baseDeadlineAt.getTime()) : roundPersonalEnd(config.settings, contestEndAt, latest.startedAt))
        : null;
    const effectiveDeadline = latest
        ? effectiveRoundDeadline(baseDeadline!, latest.effectiveDeadlineAt)
        : null;
    const roundSummaries: RoundSummaryForReopen[] = rounds.map((round) => {
        const d0 = round.baseDeadlineAt instanceof Date
            ? new Date(round.baseDeadlineAt.getTime())
            : roundPersonalEnd(config.settings, contestEndAt, round.startedAt);
        const eff = effectiveRoundDeadline(d0, round.effectiveDeadlineAt);
        return {
            roundNo: round.roundNo,
            state: round.state,
            startedAt: round.startedAt,
            closedAt: round.closedAt,
            closeReason: round.closeReason ?? null,
            effectiveDeadline: eff,
        };
    });
    const timeSnapshot = buildRoundTimeSnapshot({
        serverNow: now,
        contestEndAt,
        bufferConfig,
        startedAt: latest?.startedAt ?? null,
        personalLimitMs: personalLimitMs(config.settings),
        overrideDeadline: effectiveDeadline,
    });
    return { config, contestEndAt, bufferConfig, latest, baseDeadline, effectiveDeadline, roundSummaries, timeSnapshot };
}

/** Read single-student exam control state for workbench/Vigil action panel (Q24 / Q25). */
export async function readStudentControlSnapshot(
    domainId: string,
    tid: ObjectId,
    uid: number,
    options: { now?: Date; answersPublished?: boolean } = {},
): Promise<StudentControlSnapshot> {
    const now = assertValidNow(options.now ?? new Date());
    const contest = require('./contest') as typeof import('./contest');
    const setRound = require('./set-round') as typeof import('./set-round');
    const tdoc = await contest.get(domainId, tid);
    const configuredConfig = assertContestSupportsExamControl(tdoc);
    const control = await getParticipantControl(domainId, tid, uid);
    const afterDeadlineState = await computeContestAfterDeadlineState(domainId, tid, now, tdoc);
    const ops = await controlOpsColl().find({ domainId, tid, uid }).sort({ appliedAt: -1 }).limit(20).toArray();

    const recentOps = ops.map((op) => ({
        operationId: op.operationId,
        action: op.action,
        actorUid: op.actorUid,
        appliedAt: op.appliedAt,
        expectedRoundNo: op.expectedRoundNo,
        ...(op.extendMinutes !== undefined ? { extendMinutes: op.extendMinutes } : {}),
        ...(op.targetDeadline !== undefined ? { targetDeadline: op.targetDeadline } : {}),
        ...(op.expectedSessionId !== undefined ? { expectedSessionId: op.expectedSessionId } : {}),
        beforeState: op.beforeState,
        afterState: op.afterState,
    }));

    if (configuredConfig) {
        const rounds = await setRound.listRounds(domainId, tid, participantKey(uid));
        const view = buildControlSnapshotForConfigured(tdoc, rounds, now);
        const latest = view.latest;
        const effectiveState: 'open' | 'closed' | null = latest
            ? (latest.state === 'open' && view.effectiveDeadline && now.getTime() >= view.effectiveDeadline.getTime() ? 'closed' : latest.state)
            : null;
        const effectiveCloseReason: RoundCloseReason | null = latest
            ? (effectiveState === 'closed'
                ? (latest.state === 'open' ? 'timeout' : resolveRoundCloseReason(latest.closeReason))
                : null)
            : null;
        const roundClosedAt = latest
            ? (latest.state === 'open' && effectiveState === 'closed' ? view.effectiveDeadline : latest.closedAt)
            : null;
        const summariesForRead = view.roundSummaries.map((item) => (
            latest && item.roundNo === latest.roundNo && latest.state === 'open' && effectiveState === 'closed'
                ? { ...item, state: 'closed' as const, closedAt: view.effectiveDeadline, closeReason: 'timeout' as const }
                : item
        ));
        const feedbackFacts = await resolveFeedbackFactsForRound({
            domainId,
            tid,
            tdoc,
            control,
            targetRoundNo: latest?.roundNo ?? null,
            roundClosedAt,
            roundStoredLatch: (latest as { feedbackOpenedFacts?: Partial<FeedbackOpenedFacts> } | null)?.feedbackOpenedFacts,
            afterDeadlineOpen: afterDeadlineState.open,
            now,
            answersPublished: options.answersPublished,
        });
        const hasSupplement = effectiveState === 'closed'
            && effectiveCloseReason === 'student_hand_in'
            && !latest?.legacy?.scoreLocked
            && Boolean(latest?.supplementPids?.length);
        const allowedActions = computeAllowedActions({
            paused: control.paused,
            latestRoundNo: latest?.roundNo ?? null,
            roundState: effectiveState,
            baseDeadline: view.baseDeadline,
            effectiveDeadline: view.effectiveDeadline,
            roundsForReopen: summariesForRead,
            feedbackFacts,
            now,
        });
        return {
            domainId,
            tid: tid.toHexString(),
            uid,
            firstEnteredAt: control.firstEnteredAt,
            paused: control.paused,
            pausedAt: control.pausedAt,
            pausedBy: control.pausedBy,
            controlVersion: control.controlVersion,
            networkWait: computeEffectiveNetworkWait(control, view.effectiveDeadline, now),
            networkWindow: control.networkWindow ?? null,
            vigilSync: control.vigilSync ?? null,
            entryStage: resolveEntryStage(control, effectiveState, hasSupplement, now, view.effectiveDeadline),
            roundNo: latest?.roundNo ?? null,
            roundState: effectiveState,
            closeReason: effectiveCloseReason,
            timeSnapshot: view.timeSnapshot,
            allowedActions,
            feedbackFacts,
            recentOps,
        };
    }

    const status = await contest.getStatus(domainId, tid, uid) as Record<string, unknown> | null;
    const legacy = projectLegacyExamRound(tdoc, status, now);
    const contestEndAt = contestFormalEnd(tdoc);
    const timeSnapshot = buildRoundTimeSnapshot({
        serverNow: now,
        contestEndAt,
        bufferConfig: bufferConfigOf(tdoc),
        startedAt: legacy.startedAt,
        personalLimitMs: examPaperDurationMs(tdoc),
        overrideDeadline: legacy.effectiveDeadline,
    });
    const feedbackFacts = await resolveFeedbackFactsForRound({
        domainId,
        tid,
        tdoc,
        control,
        targetRoundNo: legacy.roundNo,
        roundClosedAt: legacy.closedAt,
        legacyFinalized: isExamPaperFinalized(status),
        afterDeadlineOpen: afterDeadlineState.open,
        now,
        answersPublished: options.answersPublished,
    });
    const allowedActions = computeAllowedActions({
        paused: control.paused,
        latestRoundNo: legacy.roundNo,
        roundState: legacy.roundState,
        baseDeadline: legacy.baseDeadline,
        effectiveDeadline: legacy.effectiveDeadline,
        roundsForReopen: legacy.summary ? [legacy.summary] : [],
        feedbackFacts,
        now,
    });
    return {
        domainId,
        tid: tid.toHexString(),
        uid,
        firstEnteredAt: control.firstEnteredAt,
        paused: control.paused,
        pausedAt: control.pausedAt,
        pausedBy: control.pausedBy,
        controlVersion: control.controlVersion,
        networkWait: computeEffectiveNetworkWait(control, legacy.effectiveDeadline, now),
        networkWindow: control.networkWindow ?? null,
        vigilSync: control.vigilSync ?? null,
        entryStage: resolveEntryStage(control, legacy.roundState, false, now, legacy.effectiveDeadline),
        roundNo: legacy.roundNo,
        roundState: legacy.roundState,
        closeReason: legacy.closeReason,
        timeSnapshot,
        allowedActions,
        feedbackFacts,
        recentOps,
    };
}

/**
 * Unified serialized write service for all exam answer control actions (TIME.2):
 * pause, resume (with optional extendMinutes), extend_deadline, reduce_deadline,
 * reopen_timeout_round, undo_hand_in.
 *
 * Lock order: contest boundary -> participant boundary (never reversed, §3.2).
 */
export async function applyExamControlAction(input: ApplyExamControlInput): Promise<ExamControlActionResult> {
    if (typeof input.domainId !== 'string' || !input.domainId.trim()) {
        throw new ValidationError('domainId', null, localizedErrorText`域无效。`);
    }
    if (!(input.tid instanceof ObjectId)) {
        throw new ValidationError('tid', null, localizedErrorText`题目集编号无效。`);
    }
    if (!Number.isSafeInteger(input.targetUid) || input.targetUid <= 0) {
        throw new ValidationError('targetUid', null, localizedErrorText`目标学生编号无效。`);
    }
    if (typeof input.operationId !== 'string' || !input.operationId.trim() || input.operationId.trim().length > 128) {
        throw new ExamControlActionError('exam_control_operation_id_invalid', 'operationId');
    }
    if (!isExamControlAction(input.action)) {
        throw new ExamControlActionError('exam_control_action_invalid', 'action');
    }
    if (!Number.isSafeInteger(input.expectedControlVersion) || input.expectedControlVersion < 0) {
        throw new ExamControlActionError('exam_control_stale_version', 'expectedControlVersion');
    }
    if (input.expectedRoundNo !== null && (!Number.isSafeInteger(input.expectedRoundNo) || input.expectedRoundNo < 1)) {
        throw new ExamControlActionError('exam_control_round_not_found', 'expectedRoundNo');
    }
    const operationId = input.operationId.trim();
    const now = assertValidNow(input.now ?? new Date());
    if (input.targetDeadline !== undefined) assertValidNow(input.targetDeadline);
    if (input.action === 'pause' && (input.extendMinutes !== undefined || input.targetDeadline !== undefined)) {
        throw new ValidationError('action', null, localizedErrorText`暂停操作不接受时间调整参数。`);
    }
    if (input.action === 'resume' && input.targetDeadline !== undefined) {
        throw new ValidationError('targetDeadline', null, localizedErrorText`恢复作答仅支持附加延时分钟数，不支持直接指定目标截止时间。`);
    }
    if (input.action === 'extend_deadline' && input.targetDeadline !== undefined) {
        throw new ValidationError('targetDeadline', null, localizedErrorText`延长截止时间请传入延时分钟数。`);
    }
    if (input.action === 'reduce_deadline' && input.extendMinutes !== undefined) {
        throw new ValidationError('extendMinutes', null, localizedErrorText`调减截止时间请指定目标截止时间。`);
    }
    if ((input.action === 'reopen_timeout_round' || input.action === 'undo_hand_in') && input.targetDeadline !== undefined) {
        throw new ValidationError('targetDeadline', null, localizedErrorText`恢复原卷请使用延时分钟数参数。`);
    }

    const contest = require('./contest') as typeof import('./contest');
    const permissions = require('../lib/teach-permissions') as typeof import('../lib/teach-permissions');
    const setRound = require('./set-round') as typeof import('./set-round');
    const document = require('./document') as typeof import('./document');
    const oplog = require('./oplog') as typeof import('./oplog');

    const initialTdoc = await contest.get(input.domainId, input.tid);
    const initialAccess = await permissions.resolveTeachCapabilitiesForContestDoc(input.domainId, input.actor, initialTdoc);
    if (!initialAccess.canManageExamAnswers) {
        throw localizeError(new PermissionError(), '你没有管理本场考生作答的权限。');
    }
    assertContestSupportsExamControl(initialTdoc);

    const needsContestWriteBoundary = input.action !== 'pause' && (input.action !== 'resume' || input.extendMinutes !== undefined);
    const fingerprint = buildOperationFingerprint({
        targetUid: input.targetUid,
        action: input.action,
        expectedControlVersion: input.expectedControlVersion,
        expectedRoundNo: input.expectedRoundNo,
        extendMinutes: input.extendMinutes,
        targetDeadline: input.targetDeadline,
        expectedSessionId: input.expectedSessionId,
    });

    const key = participantKey(input.targetUid);
    const committed = await withContestEditBoundary(
        input.domainId,
        input.tid,
        () => withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
            const liveTdoc = await contest.get(input.domainId, input.tid);
            const liveAccess = await permissions.resolveTeachCapabilitiesForContestDoc(input.domainId, input.actor, liveTdoc);
            if (!liveAccess.canManageExamAnswers) {
                throw localizeError(new PermissionError(), '你没有管理本场考生作答的权限。');
            }
            const liveConfig = assertContestSupportsExamControl(liveTdoc);

            // Idempotency lookup under boundary
            const existingOp = await controlOpsColl().findOne({ domainId: input.domainId, tid: input.tid, operationId });
            if (existingOp) {
                if (
                    existingOp.uid !== input.targetUid
                    || existingOp.action !== input.action
                    || existingOp.fingerprint !== fingerprint
                ) {
                    logger.warn(
                        'exam control op conflict domain=%s tid=%s uid=%d actor=%d op=%s action=%s',
                        input.domainId, input.tid.toHexString(), input.targetUid, input.actor._id, operationId, input.action,
                    );
                    throw new ExamControlActionError('exam_control_operation_conflict', 'operationId');
                }
                logger.info(
                    'exam control op replayed domain=%s tid=%s uid=%d actor=%d op=%s action=%s version=%d',
                    input.domainId, input.tid.toHexString(), input.targetUid, input.actor._id, operationId, input.action, existingOp.result.controlVersion,
                );
                const replayControlDoc = await controlsColl().findOne({ domainId: input.domainId, tid: input.tid, uid: input.targetUid });
                const replayVigilSync = cloneVigilSyncRecord(replayControlDoc?.vigilSync);
                const replayNetworkWindow = cloneNetworkWindowRecord(replayControlDoc?.networkWindow);
                return {
                    result: {
                        ...existingOp.result,
                        idempotentReplay: true,
                        ...(replayVigilSync ? { vigilSync: replayVigilSync } : {}),
                        ...(replayNetworkWindow
                            ? {
                                networkWindow: replayNetworkWindow,
                                networkSyncState: networkSyncStateFromWindowStatus(replayNetworkWindow.executionStatus),
                            }
                            : {}),
                    },
                    postCommitSync: null,
                };
            }

            if (input.expectedSessionId && liveTdoc.vigilEnabled) {
                const sessionsColl = getOptionalColl<{
                    vigilSessionId: string;
                    domainId: string;
                    contestId: ObjectId;
                    uid: number;
                    machineId?: string;
                    active?: boolean;
                    expiresAt?: Date;
                }>('vigil.client_sessions');
                if (sessionsColl) {
                    const isReopenAction = input.action === 'reopen_timeout_round' || input.action === 'undo_hand_in';
                    const isLiveBound = (doc: { active?: boolean; expiresAt?: Date } | null | undefined): boolean => {
                        if (!doc) return false;
                        if (doc.active === false) return false;
                        if (doc.expiresAt instanceof Date && !Number.isNaN(doc.expiresAt.getTime()) && doc.expiresAt.getTime() <= now.getTime()) {
                            return false;
                        }
                        return true;
                    };
                    const bound = await sessionsColl.findOne({ vigilSessionId: input.expectedSessionId });
                    if (
                        bound
                        && (
                            bound.domainId !== input.domainId
                            || String(bound.contestId) !== input.tid.toHexString()
                            || bound.uid !== input.targetUid
                        )
                    ) {
                        throw new ValidationError(
                            'expectedSessionId',
                            null,
                            localizedErrorText`目标会话已变化，请重新核对考生后再操作。`,
                        );
                    }
                    if (!isReopenAction) {
                        if (!bound || !isLiveBound(bound)) {
                            throw new ValidationError(
                                'expectedSessionId',
                                null,
                                localizedErrorText`目标会话已失效或已结束，请重新核对考生后再操作。`,
                            );
                        }
                    } else {
                        if (bound && bound.active === false) {
                            throw new ValidationError(
                                'expectedSessionId',
                                null,
                                localizedErrorText`目标会话已失效或已更换，请重新核对考生后再操作。`,
                            );
                        }
                        const otherActiveForUser = await sessionsColl.find({
                            domainId: input.domainId,
                            contestId: input.tid,
                            uid: input.targetUid,
                            active: true,
                            vigilSessionId: { $ne: input.expectedSessionId },
                        } as never).toArray();
                        if (otherActiveForUser.some((doc) => isLiveBound(doc))) {
                            throw new ValidationError(
                                'expectedSessionId',
                                null,
                                localizedErrorText`该考生已建立新的监考会话，请刷新后重新核对再操作。`,
                            );
                        }
                    }
                    if (bound?.machineId) {
                        const occupants = await sessionsColl.find({
                            domainId: input.domainId,
                            contestId: input.tid,
                            machineId: bound.machineId,
                            active: true,
                            uid: { $ne: input.targetUid },
                        } as never).toArray();
                        if (occupants.some((doc) => isLiveBound(doc))) {
                            throw new ValidationError(
                                'expectedSessionId',
                                null,
                                localizedErrorText`目标机位已更换考生，请重新核对考生后再操作。`,
                            );
                        }
                    }
                }
            }

            const existingControlDoc = await controlsColl().findOne({ domainId: input.domainId, tid: input.tid, uid: input.targetUid });
            const control = toControlView(existingControlDoc);
            if (control.controlVersion !== input.expectedControlVersion) {
                throw new ExamControlActionError('exam_control_stale_version', 'expectedControlVersion');
            }

            const isConfigured = liveConfig !== null;
            if (input.action === 'pause' && control.paused) {
                throw new ValidationError('action', null, localizedErrorText`该学生当前已处于暂停状态。`);
            }
            if (input.action === 'resume' && !control.paused) {
                throw new ValidationError('action', null, localizedErrorText`该学生当前未处于暂停状态。`);
            }

            let beforeState: ExamControlStateSummary;
            let afterPaused = control.paused;
            let afterPausedAt = control.pausedAt;
            let afterPausedBy = control.pausedBy;
            let afterRoundNo: number | null = null;
            let afterRoundState: 'open' | 'closed' | null = null;
            let afterCloseReason: RoundCloseReason | null = null;
            let afterBaseDeadline: Date | null = null;
            let afterEffectiveDeadline: Date | null = null;
            let afterStartedAt: Date | null = null;
            let afterPersonalLimitMs: number | null = null;
            let afterRoundsForAllowed: RoundSummaryForReopen[] = [];
            let afterFeedbackFacts: FeedbackOpenedFacts = emptyFeedbackOpenedFacts();
            let afterHasSupplement = false;

            if (isConfigured) {
                // Settle naturally timed-out rounds at `now` so closeReason='timeout' is authoritative
                await setRound.settleParticipant(input.domainId, input.tid, input.targetUid, { now });
                const rounds = await setRound.listRounds(input.domainId, input.tid, key);
                const view = buildControlSnapshotForConfigured(liveTdoc, rounds, now);
                const latest = view.latest;
                afterPersonalLimitMs = personalLimitMs(view.config.settings);

                beforeState = {
                    paused: control.paused,
                    controlVersion: control.controlVersion,
                    roundNo: latest?.roundNo ?? null,
                    roundState: latest?.state ?? null,
                    closeReason: latest?.state === 'closed' ? resolveRoundCloseReason(latest.closeReason) : null,
                    effectiveDeadline: view.effectiveDeadline,
                };

                // Target round verification (Q19 / Q25 / §3.2)
                if (input.expectedRoundNo === null) {
                    if (latest !== null) throw new ExamControlActionError('exam_control_not_latest_round', 'expectedRoundNo');
                } else {
                    if (!rounds.length) throw new ExamControlActionError('exam_control_no_round_to_reopen', 'expectedRoundNo');
                    const requestedExists = rounds.some((r) => r.roundNo === input.expectedRoundNo);
                    if (!requestedExists) throw new ExamControlActionError('exam_control_round_not_found', 'expectedRoundNo');
                    if (!latest || latest.roundNo !== input.expectedRoundNo) {
                        throw new ExamControlActionError('exam_control_not_latest_round', 'expectedRoundNo');
                    }
                }

                afterRoundNo = latest?.roundNo ?? null;
                afterRoundState = latest?.state ?? null;
                afterCloseReason = latest?.state === 'closed' ? resolveRoundCloseReason(latest.closeReason) : null;
                afterBaseDeadline = view.baseDeadline;
                afterEffectiveDeadline = view.effectiveDeadline;
                afterStartedAt = latest?.startedAt ?? null;
                afterRoundsForAllowed = view.roundSummaries;
                afterHasSupplement = latest?.state === 'closed'
                    && afterCloseReason === 'student_hand_in'
                    && !latest.legacy?.scoreLocked
                    && Boolean(latest.supplementPids?.length);

                const roundsColl = requireColl<import('./set-round').RoundDoc>('contest.rounds');

                if (input.action === 'pause') {
                    afterPaused = true;
                    afterPausedAt = now;
                    afterPausedBy = input.actor._id;
                } else if (input.action === 'resume') {
                    afterPaused = false;
                    afterPausedAt = null;
                    afterPausedBy = null;
                    if (input.extendMinutes !== undefined) {
                        if (!latest || latest.state !== 'open' || !view.effectiveDeadline || !view.baseDeadline) {
                            throw new ExamControlActionError('exam_control_round_not_open');
                        }
                        const ext = computeExtendedDeadline({
                            currentDeadline: view.effectiveDeadline,
                            now,
                            extendMinutes: input.extendMinutes,
                            operationId,
                            targetRoundNo: latest.roundNo,
                        });
                        if ('code' in ext) throw new ExamControlActionError(ext.code, 'extendMinutes');
                        const updated = await roundsColl.updateOne(
                            { _id: latest._id, domainId: input.domainId, tid: input.tid, participantKey: key, state: 'open' },
                            { $set: { baseDeadlineAt: view.baseDeadline, effectiveDeadlineAt: ext.deadline } },
                        );
                        if (updated.matchedCount !== 1) throw new ExamControlActionError('exam_control_stale_version');
                        afterEffectiveDeadline = ext.deadline;
                    }
                } else if (input.action === 'extend_deadline') {
                    if (!latest || latest.state !== 'open' || !view.effectiveDeadline || !view.baseDeadline) {
                        if (latest?.state === 'closed' && resolveRoundCloseReason(latest.closeReason) === 'admin_force_hand_in') {
                            throw new ExamControlActionError('exam_control_force_hand_in_irreversible');
                        }
                        throw new ExamControlActionError('exam_control_round_not_open');
                    }
                    if (input.extendMinutes === undefined) {
                        throw new ExamControlActionError('exam_control_extend_minutes_invalid', 'extendMinutes');
                    }
                    const ext = computeExtendedDeadline({
                        currentDeadline: view.effectiveDeadline,
                        now,
                        extendMinutes: input.extendMinutes,
                        operationId,
                        targetRoundNo: latest.roundNo,
                    });
                    if ('code' in ext) throw new ExamControlActionError(ext.code, 'extendMinutes');
                    const updated = await roundsColl.updateOne(
                        { _id: latest._id, domainId: input.domainId, tid: input.tid, participantKey: key, state: 'open' },
                        { $set: { baseDeadlineAt: view.baseDeadline, effectiveDeadlineAt: ext.deadline } },
                    );
                    if (updated.matchedCount !== 1) throw new ExamControlActionError('exam_control_stale_version');
                    afterEffectiveDeadline = ext.deadline;
                } else if (input.action === 'reduce_deadline') {
                    if (!latest || !view.effectiveDeadline || !view.baseDeadline) {
                        throw new ExamControlActionError('exam_control_round_not_open');
                    }
                    if (!input.targetDeadline) {
                        throw new ExamControlActionError('exam_control_time_invalid', 'targetDeadline');
                    }
                    const validated = validateReducedDeadline({
                        baseDeadline: view.baseDeadline,
                        currentDeadline: view.effectiveDeadline,
                        targetDeadline: input.targetDeadline,
                        now,
                        roundState: latest.state,
                    });
                    if ('code' in validated) throw new ExamControlActionError(validated.code, 'targetDeadline');
                    const updated = await roundsColl.updateOne(
                        { _id: latest._id, domainId: input.domainId, tid: input.tid, participantKey: key, state: 'open' },
                        { $set: { baseDeadlineAt: view.baseDeadline, effectiveDeadlineAt: validated.deadline } },
                    );
                    if (updated.matchedCount !== 1) throw new ExamControlActionError('exam_control_stale_version');
                    afterEffectiveDeadline = validated.deadline;
                } else if (input.action === 'reopen_timeout_round' || input.action === 'undo_hand_in') {
                    if (!latest || input.expectedRoundNo === null || !view.baseDeadline || !view.effectiveDeadline) {
                        throw new ExamControlActionError('exam_control_no_round_to_reopen');
                    }
                    const afterDeadlineState = await computeContestAfterDeadlineState(input.domainId, input.tid, now, liveTdoc);
                    if (afterDeadlineState.open) {
                        const openPatch = deriveContestLevelFeedbackPatch(liveTdoc, true, now);
                        if (hasBlockingFeedbackPatch(openPatch)) {
                            await markContestFeedbackOpened(input.domainId, input.tid, openPatch, now);
                        }
                    }
                    const feedbackFacts = await resolveFeedbackFactsForRound({
                        domainId: input.domainId,
                        tid: input.tid,
                        tdoc: liveTdoc,
                        control,
                        targetRoundNo: latest.roundNo,
                        roundClosedAt: latest.closedAt,
                        roundStoredLatch: (latest as { feedbackOpenedFacts?: Partial<FeedbackOpenedFacts> }).feedbackOpenedFacts,
                        afterDeadlineOpen: afterDeadlineState.open,
                        now,
                        answersPublished: input.answersPublished,
                    });
                    const eligibility = canReopenOrUndoRound({
                        action: input.action,
                        targetRoundNo: input.expectedRoundNo,
                        rounds: view.roundSummaries,
                        now,
                        feedbackFacts,
                        extendMinutes: input.extendMinutes ?? null,
                        enforceExtension: true,
                    });
                    if ('code' in eligibility) throw new ExamControlActionError(eligibility.code);
                    if (rounds.some((r) => r.state === 'open')) {
                        throw new ExamControlActionError('exam_control_round_already_open');
                    }
                    const nextDeadline = eligibility.newDeadline ?? view.effectiveDeadline;
                    const existingHistory: NonNullable<import('./set-round').RoundDoc['reopenHistory']> =
                        Array.isArray(latest.reopenHistory) ? latest.reopenHistory : [];
                    const updated = await roundsColl.updateOne(
                        { _id: latest._id, domainId: input.domainId, tid: input.tid, participantKey: key, state: 'closed' },
                        {
                            $set: {
                                state: 'open',
                                closedAt: null,
                                openSlot: key,
                                baseDeadlineAt: view.baseDeadline,
                                effectiveDeadlineAt: nextDeadline,
                                scoreDirty: true,
                                statusDirty: true,
                                reopenedAt: now,
                                reopenHistory: [
                                    ...existingHistory,
                                    {
                                        at: now,
                                        by: input.actor._id,
                                        action: input.action,
                                        operationId,
                                        previousClosedAt: latest.closedAt,
                                        previousCloseReason: resolveRoundCloseReason(latest.closeReason),
                                        newDeadline: nextDeadline,
                                    },
                                ],
                            },
                            $unset: { closeReason: '' },
                        },
                    );
                    if (updated.matchedCount !== 1) throw new ExamControlActionError('exam_control_stale_version');
                    if (contest.isClientRequired(liveTdoc) && typeof contest.clearClientFinished === 'function') {
                        await contest.clearClientFinished(input.domainId, input.tid, input.targetUid);
                    }
                    const projection = await setRound.projectParticipantStatus(input.domainId, input.tid, input.targetUid, null, latest._id, now);
                    await contest.persistSetParticipantStatus(input.domainId, input.tid, input.targetUid, null, projection);

                    afterRoundState = 'open';
                    afterCloseReason = null;
                    afterEffectiveDeadline = nextDeadline;
                    afterHasSupplement = false;
                }

                // Recompute post-write allowedActions & feedbackFacts
                const postAfterDeadline = await computeContestAfterDeadlineState(input.domainId, input.tid, now, liveTdoc);
                afterFeedbackFacts = await resolveFeedbackFactsForRound({
                    domainId: input.domainId,
                    tid: input.tid,
                    tdoc: liveTdoc,
                    control,
                    targetRoundNo: afterRoundNo,
                    roundClosedAt: afterRoundState === 'closed' ? (latest?.closedAt ?? null) : null,
                    roundStoredLatch: (latest as { feedbackOpenedFacts?: Partial<FeedbackOpenedFacts> } | null)?.feedbackOpenedFacts,
                    afterDeadlineOpen: postAfterDeadline.open,
                    now,
                    answersPublished: input.answersPublished,
                });
                afterRoundsForAllowed = view.roundSummaries.map((item) => (
                    afterRoundNo !== null && item.roundNo === afterRoundNo && afterEffectiveDeadline !== null
                        ? {
                            ...item,
                            state: afterRoundState ?? item.state,
                            closedAt: afterRoundState === 'open' ? null : item.closedAt,
                            closeReason: afterRoundState === 'open' ? null : afterCloseReason,
                            effectiveDeadline: afterEffectiveDeadline,
                        }
                        : item
                ));
            } else {
                // Legacy rule='exam' path
                const status = await contest.getStatus(input.domainId, input.tid, input.targetUid) as Record<string, unknown> | null;
                const legacy = projectLegacyExamRound(liveTdoc, status, now);
                afterPersonalLimitMs = examPaperDurationMs(liveTdoc);

                beforeState = {
                    paused: control.paused,
                    controlVersion: control.controlVersion,
                    roundNo: legacy.roundNo,
                    roundState: legacy.roundState,
                    closeReason: legacy.closeReason,
                    effectiveDeadline: legacy.effectiveDeadline,
                };

                if (input.expectedRoundNo === null) {
                    if (legacy.roundNo !== null) throw new ExamControlActionError('exam_control_not_latest_round', 'expectedRoundNo');
                } else {
                    if (legacy.roundNo === null) throw new ExamControlActionError('exam_control_no_round_to_reopen', 'expectedRoundNo');
                    if (legacy.roundNo !== input.expectedRoundNo) {
                        throw new ExamControlActionError('exam_control_not_latest_round', 'expectedRoundNo');
                    }
                }

                afterRoundNo = legacy.roundNo;
                afterRoundState = legacy.roundState;
                afterCloseReason = legacy.closeReason;
                afterBaseDeadline = legacy.baseDeadline;
                afterEffectiveDeadline = legacy.effectiveDeadline;
                afterStartedAt = legacy.startedAt;

                if (input.action === 'pause') {
                    afterPaused = true;
                    afterPausedAt = now;
                    afterPausedBy = input.actor._id;
                } else if (input.action === 'resume') {
                    afterPaused = false;
                    afterPausedAt = null;
                    afterPausedBy = null;
                    if (input.extendMinutes !== undefined) {
                        if (legacy.roundState !== 'open' || !legacy.effectiveDeadline || !status) {
                            throw new ExamControlActionError('exam_control_round_not_open');
                        }
                        const ext = computeExtendedDeadline({
                            currentDeadline: legacy.effectiveDeadline,
                            now,
                            extendMinutes: input.extendMinutes,
                            operationId,
                            targetRoundNo: legacy.roundNo ?? undefined,
                        });
                        if ('code' in ext) throw new ExamControlActionError(ext.code, 'extendMinutes');
                        await document.collStatus.updateOne(
                            { domainId: input.domainId, docType: document.TYPE_CONTEST, docId: input.tid, uid: input.targetUid },
                            { $set: { effectiveDeadlineAt: ext.deadline } },
                        );
                        afterEffectiveDeadline = ext.deadline;
                    }
                } else if (input.action === 'extend_deadline') {
                    if (legacy.roundState !== 'open' || !legacy.effectiveDeadline || !status) {
                        if (legacy.closeReason === 'admin_force_hand_in') {
                            throw new ExamControlActionError('exam_control_force_hand_in_irreversible');
                        }
                        throw new ExamControlActionError('exam_control_round_not_open');
                    }
                    if (input.extendMinutes === undefined) {
                        throw new ExamControlActionError('exam_control_extend_minutes_invalid', 'extendMinutes');
                    }
                    const ext = computeExtendedDeadline({
                        currentDeadline: legacy.effectiveDeadline,
                        now,
                        extendMinutes: input.extendMinutes,
                        operationId,
                        targetRoundNo: legacy.roundNo ?? undefined,
                    });
                    if ('code' in ext) throw new ExamControlActionError(ext.code, 'extendMinutes');
                    await document.collStatus.updateOne(
                        { domainId: input.domainId, docType: document.TYPE_CONTEST, docId: input.tid, uid: input.targetUid },
                        { $set: { effectiveDeadlineAt: ext.deadline } },
                    );
                    afterEffectiveDeadline = ext.deadline;
                } else if (input.action === 'reduce_deadline') {
                    if (legacy.roundState !== 'open' || !legacy.baseDeadline || !legacy.effectiveDeadline || !status) {
                        throw new ExamControlActionError('exam_control_round_not_open');
                    }
                    if (!input.targetDeadline) {
                        throw new ExamControlActionError('exam_control_time_invalid', 'targetDeadline');
                    }
                    const validated = validateReducedDeadline({
                        baseDeadline: legacy.baseDeadline,
                        currentDeadline: legacy.effectiveDeadline,
                        targetDeadline: input.targetDeadline,
                        now,
                        roundState: legacy.roundState,
                    });
                    if ('code' in validated) throw new ExamControlActionError(validated.code, 'targetDeadline');
                    await document.collStatus.updateOne(
                        { domainId: input.domainId, docType: document.TYPE_CONTEST, docId: input.tid, uid: input.targetUid },
                        { $set: { effectiveDeadlineAt: validated.deadline } },
                    );
                    afterEffectiveDeadline = validated.deadline;
                } else if (input.action === 'reopen_timeout_round' || input.action === 'undo_hand_in') {
                    if (!legacy.summary || input.expectedRoundNo === null || !legacy.effectiveDeadline || !status) {
                        throw new ExamControlActionError('exam_control_no_round_to_reopen');
                    }
                    const afterDeadlineState = await computeContestAfterDeadlineState(input.domainId, input.tid, now, liveTdoc);
                    if (afterDeadlineState.open) {
                        const openPatch = deriveContestLevelFeedbackPatch(liveTdoc, true, now);
                        if (hasBlockingFeedbackPatch(openPatch)) {
                            await markContestFeedbackOpened(input.domainId, input.tid, openPatch, now);
                        }
                    }
                    const feedbackFacts = await resolveFeedbackFactsForRound({
                        domainId: input.domainId,
                        tid: input.tid,
                        tdoc: liveTdoc,
                        control,
                        targetRoundNo: legacy.roundNo,
                        roundClosedAt: legacy.closedAt,
                        legacyFinalized: isExamPaperFinalized(status),
                        afterDeadlineOpen: afterDeadlineState.open,
                        now,
                        answersPublished: input.answersPublished,
                    });
                    const eligibility = canReopenOrUndoRound({
                        action: input.action,
                        targetRoundNo: input.expectedRoundNo,
                        rounds: [legacy.summary],
                        now,
                        feedbackFacts,
                        extendMinutes: input.extendMinutes ?? null,
                        enforceExtension: true,
                    });
                    if ('code' in eligibility) throw new ExamControlActionError(eligibility.code);
                    const nextDeadline = eligibility.newDeadline ?? legacy.effectiveDeadline;
                    const wasFinalized = isExamPaperFinalized(status);
                    const nextUsed = wasFinalized ? Math.max(0, examAttemptsUsed(status) - 1) : examAttemptsUsed(status);
                    const updateFilter: Record<string, unknown> = {
                        domainId: input.domainId,
                        docType: document.TYPE_CONTEST,
                        docId: input.tid,
                        uid: input.targetUid,
                        ...(wasFinalized ? { paperFinalizedAt: status.paperFinalizedAt } : { paperFinalizedAt: { $exists: false } }),
                    };
                    const updated = await document.collStatus.updateOne(
                        updateFilter,
                        {
                            $set: {
                                effectiveDeadlineAt: nextDeadline,
                                examAttemptsUsed: nextUsed,
                                reopenedAt: now,
                            },
                            $unset: {
                                paperFinalizedAt: '',
                                closeReason: '',
                                clientFinishedAt: '',
                                clientFinishedReason: '',
                                clientFinishedSessionId: '',
                                clientFinishedMachineId: '',
                                clientFinishedStudentIdInput: '',
                                clientFinishedRealNameInput: '',
                            },
                        },
                    );
                    if (updated.matchedCount !== 1) throw new ExamControlActionError('exam_control_stale_version');
                    afterRoundState = 'open';
                    afterCloseReason = null;
                    afterEffectiveDeadline = nextDeadline;
                }

                const postAfterDeadline = await computeContestAfterDeadlineState(input.domainId, input.tid, now, liveTdoc);
                afterFeedbackFacts = await resolveFeedbackFactsForRound({
                    domainId: input.domainId,
                    tid: input.tid,
                    tdoc: liveTdoc,
                    control,
                    targetRoundNo: afterRoundNo,
                    roundClosedAt: afterRoundState === 'closed' ? legacy.closedAt : null,
                    legacyFinalized: afterRoundState === 'closed' && isExamPaperFinalized(status),
                    afterDeadlineOpen: postAfterDeadline.open,
                    now,
                    answersPublished: input.answersPublished,
                });
                afterRoundsForAllowed = legacy.summary && afterEffectiveDeadline
                    ? [{
                        ...legacy.summary,
                        state: afterRoundState ?? legacy.summary.state,
                        closedAt: afterRoundState === 'open' ? null : legacy.summary.closedAt,
                        closeReason: afterRoundState === 'open' ? null : afterCloseReason,
                        effectiveDeadline: afterEffectiveDeadline,
                    }]
                    : [];
            }

            const nextControlVersion = control.controlVersion + 1;
            if (existingControlDoc) {
                const saved = await controlsColl().updateOne(
                    {
                        _id: existingControlDoc._id,
                        domainId: input.domainId,
                        tid: input.tid,
                        uid: input.targetUid,
                        controlVersion: control.controlVersion,
                    },
                    {
                        $set: {
                            paused: afterPaused,
                            pausedAt: afterPausedAt,
                            pausedBy: afterPausedBy,
                            controlVersion: nextControlVersion,
                            updatedAt: now,
                            updatedBy: input.actor._id,
                        },
                    },
                );
                if (saved.matchedCount !== 1) throw new ExamControlActionError('exam_control_stale_version');
            } else {
                await controlsColl().insertOne({
                    _id: new ObjectId(),
                    domainId: input.domainId,
                    tid: input.tid,
                    uid: input.targetUid,
                    firstEnteredAt: null,
                    paused: afterPaused,
                    pausedAt: afterPausedAt,
                    pausedBy: afterPausedBy,
                    controlVersion: nextControlVersion,
                    networkWait: { ...NO_NETWORK_WAIT },
                    updatedAt: now,
                    updatedBy: input.actor._id,
                });
            }

            const contestEndAt = contestFormalEnd(liveTdoc);
            const timeSnapshot = buildRoundTimeSnapshot({
                serverNow: now,
                contestEndAt,
                bufferConfig: bufferConfigOf(liveTdoc),
                startedAt: afterStartedAt,
                personalLimitMs: afterPersonalLimitMs,
                overrideDeadline: afterEffectiveDeadline,
            });
            const allowedActions = computeAllowedActions({
                paused: afterPaused,
                latestRoundNo: afterRoundNo,
                roundState: afterRoundState,
                baseDeadline: afterBaseDeadline,
                effectiveDeadline: afterEffectiveDeadline,
                roundsForReopen: afterRoundsForAllowed,
                feedbackFacts: afterFeedbackFacts,
                now,
            });
            const entryStage = resolveEntryStage(control, afterRoundState, afterHasSupplement, now, afterEffectiveDeadline);

            const afterState: ExamControlStateSummary = {
                paused: afterPaused,
                controlVersion: nextControlVersion,
                roundNo: afterRoundNo,
                roundState: afterRoundState,
                closeReason: afterCloseReason,
                effectiveDeadline: afterEffectiveDeadline,
            };

            const result: ExamControlOperationResult = {
                ok: true,
                action: input.action,
                operationId,
                appliedAt: now,
                controlVersion: nextControlVersion,
                idempotentReplay: false,
                entryStage,
                paused: afterPaused,
                roundNo: afterRoundNo,
                closeReason: afterCloseReason,
                timeSnapshot,
                allowedActions,
                networkSyncState: 'not_required',
            };

            await controlOpsColl().insertOne({
                _id: new ObjectId(),
                domainId: input.domainId,
                tid: input.tid,
                uid: input.targetUid,
                operationId,
                action: input.action,
                fingerprint,
                actorUid: input.actor._id,
                expectedControlVersion: input.expectedControlVersion,
                expectedRoundNo: input.expectedRoundNo,
                ...(input.expectedSessionId !== undefined ? { expectedSessionId: input.expectedSessionId } : {}),
                ...(input.extendMinutes !== undefined ? { extendMinutes: input.extendMinutes } : {}),
                ...(input.targetDeadline !== undefined ? { targetDeadline: input.targetDeadline } : {}),
                appliedAt: now,
                beforeState,
                afterState,
                result,
            });

            logger.info(
                'exam control applied domain=%s tid=%s uid=%d round=%s actor=%d op=%s action=%s ver=%d->%d paused=%s->%s deadline=%s->%s',
                input.domainId,
                input.tid.toHexString(),
                input.targetUid,
                String(afterRoundNo ?? 'none'),
                input.actor._id,
                operationId,
                input.action,
                beforeState.controlVersion,
                afterState.controlVersion,
                String(beforeState.paused),
                String(afterState.paused),
                beforeState.effectiveDeadline?.toISOString() ?? 'none',
                afterState.effectiveDeadline?.toISOString() ?? 'none',
            );

            if (input.oplogHandler) {
                await oplog.log(input.oplogHandler as never, `exam_control.${input.action}`, {
                    tid: input.tid,
                    uid: input.targetUid,
                    operationId,
                    action: input.action,
                    expectedControlVersion: input.expectedControlVersion,
                    controlVersion: nextControlVersion,
                    roundNo: afterRoundNo,
                    beforeState,
                    afterState,
                });
            }

            return {
                result,
                postCommitSync: {
                    vigilEnabled: Boolean(liveTdoc.vigilEnabled),
                    baseDeadline: afterBaseDeadline,
                    effectiveDeadline: afterEffectiveDeadline,
                    paused: afterPaused,
                    controlVersion: nextControlVersion,
                    roundNo: afterRoundNo,
                    closeReason: afterCloseReason,
                    clearStudentFinished: input.action === 'undo_hand_in' || input.action === 'reopen_timeout_round',
                },
            };
        }),
        needsContestWriteBoundary ? 'write' : 'read',
    );

    let vigilSyncRecord: ExamControlVigilSyncRecord | undefined;
    let networkWindowRecord: ExamControlNetworkWindowRecord | undefined;
    let networkSyncState: ExamControlOperationResult['networkSyncState'] = committed.result.networkSyncState;
    if (committed.postCommitSync) {
        const vigilBridge = require('../service/vigil-bridge') as typeof import('../service/vigil-bridge');
        const syncOutcome = await vigilBridge.syncExamControlChangeWithVigil({
            domainId: input.domainId,
            contestId: input.tid.toHexString(),
            ojUserId: input.targetUid,
            vigilEnabled: committed.postCommitSync.vigilEnabled,
            operationId,
            action: input.action,
            expectedSessionId: input.expectedSessionId,
            effectiveDeadlineAt: committed.postCommitSync.effectiveDeadline,
            baseDeadlineAt: committed.postCommitSync.baseDeadline,
            paused: committed.postCommitSync.paused,
            controlVersion: committed.postCommitSync.controlVersion,
            roundNo: committed.postCommitSync.roundNo,
            closeReason: committed.postCommitSync.closeReason,
            clearStudentFinished: committed.postCommitSync.clearStudentFinished,
            actorUid: input.actor._id,
        });
        vigilSyncRecord = {
            syncStatus: syncOutcome.syncStatus,
            stage: syncOutcome.stage,
            expectedControlVersion: syncOutcome.expectedControlVersion,
            sessionId: syncOutcome.sessionId,
            machineId: syncOutcome.machineId,
            clientConfirmed: false,
            deliveryState: syncOutcome.deliveryState,
            conflictDetail: syncOutcome.conflictDetail ?? null,
            errorReason: syncOutcome.failure?.reason ?? null,
            httpStatus: syncOutcome.failure?.httpStatus ?? null,
            updatedAt: new Date(),
        };
        if (committed.postCommitSync.vigilEnabled) {
            // Persist vigilSync outcome monotonically under participant boundary only
            // (never re-acquires contest boundary and never holds locks across HTTP).
            await withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
                const latestDoc = await controlsColl().findOne({
                    domainId: input.domainId,
                    tid: input.tid,
                    uid: input.targetUid,
                });
                if (!latestDoc) return;
                const existingVer = latestDoc.vigilSync?.expectedControlVersion ?? -1;
                if (vigilSyncRecord!.expectedControlVersion < existingVer) return;
                await controlsColl().updateOne(
                    {
                        _id: latestDoc._id,
                        domainId: input.domainId,
                        tid: input.tid,
                        uid: input.targetUid,
                    },
                    { $set: { vigilSync: vigilSyncRecord } },
                );
            });
        }

        // LINK.2 (A08/A12-A15/A33-A35/X17): When a lab ExamEvent has an active full-event
        // network execution, dispatch single-machine window adjustment ONLY for this student's
        // endpoint without mutating full-event `hardEndAt` or `targetRef`.
        const deadlineChanged =
            committed.postCommitSync.effectiveDeadline !== null
            && (
                input.action === 'extend_deadline'
                || input.action === 'reduce_deadline'
                || input.action === 'reopen_timeout_round'
                || input.action === 'undo_hand_in'
                || (input.action === 'resume' && input.extendMinutes !== undefined)
            );
        if (deadlineChanged && committed.postCommitSync.vigilEnabled) {
            const eventsColl = getOptionalColl<{
                _id: ObjectId;
                domainId: string;
                schoolId: ObjectId;
                contestId?: ObjectId;
                lifecycle?: string;
            }>('exam.events');
            const executionsColl = getOptionalColl<ExamNetworkExecutionDoc>('exam.networkExecutions');
            if (eventsColl && executionsColl) {
                let targetEndpointId = syncOutcome.machineId;
                if (!targetEndpointId) {
                    const sessionsColl = getOptionalColl<{
                        domainId: string;
                        contestId: ObjectId;
                        uid: number;
                        machineId?: string;
                        active?: boolean;
                        expiresAt?: Date;
                    }>('vigil.client_sessions');
                    if (sessionsColl) {
                        const liveSessions = await sessionsColl.find({
                            domainId: input.domainId,
                            contestId: input.tid,
                            uid: input.targetUid,
                            active: true,
                        } as never).toArray();
                        const live = liveSessions.find((s) =>
                            Boolean(s.machineId)
                            && (!(s.expiresAt instanceof Date) || s.expiresAt.getTime() > now.getTime()),
                        );
                        targetEndpointId = live?.machineId ?? null;
                    }
                }
                const linkedEvents = targetEndpointId
                    ? await eventsColl.find({
                        domainId: input.domainId,
                        contestId: input.tid,
                        lifecycle: 'scheduled',
                    } as never).toArray()
                    : [];
                const activeExecutions = linkedEvents.length
                    ? await executionsColl.find({
                        domainId: input.domainId,
                        eventId: { $in: linkedEvents.map((ev) => ev._id) },
                        desiredState: 'active',
                    } as never).toArray()
                    : [];
                const preDispatchCtrl = activeExecutions.length
                    ? await controlsColl().findOne({
                        domainId: input.domainId,
                        tid: input.tid,
                        uid: input.targetUid,
                    })
                    : null;
                const priorWindow = cloneNetworkWindowRecord(preDispatchCtrl?.networkWindow);
                let activeExecution: ExamNetworkExecutionDoc | null = null;
                if (targetEndpointId && activeExecutions.length > 0) {
                    activeExecution = activeExecutions.find((exec) =>
                        Boolean(exec.projection?.items.some((item) => item.endpointId === targetEndpointId)),
                    ) ?? null;
                    if (!activeExecution && priorWindow && priorWindow.endpointId === targetEndpointId) {
                        activeExecution = activeExecutions.find(
                            (exec) => exec.activityId === priorWindow.activityId,
                        ) ?? null;
                    }
                    if (!activeExecution && activeExecutions.length === 1) {
                        activeExecution = activeExecutions[0];
                    }
                    if (!activeExecution && activeExecutions.length > 1) {
                        const netConfigForTarget = require('./exam-network-config') as typeof import('./exam-network-config');
                        for (const exec of activeExecutions) {
                            try {
                                const targetRev = await netConfigForTarget.loadExamTargetRevisionByFrozenRef({
                                    domainId: input.domainId,
                                    eventId: exec.eventId,
                                    schoolId: exec.schoolId,
                                    reference: exec.targetRef,
                                });
                                if (targetRev.endpointIds.includes(targetEndpointId)) {
                                    activeExecution = exec;
                                    break;
                                }
                            } catch {
                                /* continue checking remaining executions */
                            }
                        }
                        if (!activeExecution) {
                            logger.warn(
                                'single-machine network window skipped ambiguous multi-event execution domain=%s tid=%s uid=%d endpoint=%s count=%d',
                                input.domainId,
                                input.tid.toHexString(),
                                input.targetUid,
                                targetEndpointId,
                                activeExecutions.length,
                            );
                        }
                    }
                }
                const linkedEvent = activeExecution
                    ? linkedEvents.find((ev) => ev._id.equals(activeExecution!._id ? activeExecution!.eventId : ev._id)) ?? null
                    : null;
                if (linkedEvent && activeExecution && targetEndpointId) {
                    const effectiveDeadline = committed.postCommitSync.effectiveDeadline!;
                    const exceedsBaseLock = effectiveDeadline.getTime() > activeExecution.hardEndAt.getTime();
                    const hasActiveExtendedWindowForExecution = Boolean(
                        priorWindow
                        && priorWindow.activityId === activeExecution.activityId
                        && priorWindow.endpointId === targetEndpointId
                        && (
                            priorWindow.desiredHardEndAt.getTime() > activeExecution.hardEndAt.getTime()
                            || (
                                priorWindow.confirmedLockUntil !== null
                                && priorWindow.confirmedLockUntil.getTime() > activeExecution.hardEndAt.getTime()
                            )
                        ),
                    );
                    if (exceedsBaseLock || hasActiveExtendedWindowForExecution) {
                        const targetHardEndAt = new Date(
                            Math.max(activeExecution.hardEndAt.getTime(), effectiveDeadline.getTime()),
                        );
                        const baseItem = activeExecution.projection?.items.find(
                            (item) => item.endpointId === targetEndpointId,
                        );
                        const baseConfirmedLockUntil = (
                            baseItem
                            && baseItem.status === 'applied'
                            && baseItem.appliedPolicyRevision === activeExecution.networkPolicyRevision
                        )
                            ? new Date(activeExecution.hardEndAt.getTime())
                            : null;
                        const preDispatchProjRev = priorWindow?.projectionRevision ?? 0;
                        const netConfig = require('./exam-network-config') as typeof import('./exam-network-config');
                        try {
                            const frozenPolicy = await netConfig.loadExamPolicyRevisionByFrozenRef({
                                domainId: input.domainId,
                                schoolId: activeExecution.schoolId,
                                reference: activeExecution.policyRef,
                            });
                            const windowProjection = await vigilBridge.dispatchSingleMachineNetworkWindowOnVigil({
                                requestId: `win:${operationId}`,
                                idempotencyKey: `win:${activeExecution._id.toHexString()}:${targetEndpointId}:${operationId}`,
                                domainId: input.domainId,
                                contestId: input.tid.toHexString(),
                                eventId: linkedEvent._id.toHexString(),
                                executionId: activeExecution._id.toHexString(),
                                activityId: activeExecution.activityId,
                                networkPolicyRevision: activeExecution.networkPolicyRevision,
                                endpointId: targetEndpointId,
                                ojUserId: input.targetUid,
                                controlVersion: committed.postCommitSync.controlVersion,
                                operation: 'adjust',
                                startAt: activeExecution.startAt.toISOString(),
                                baseHardEndAt: activeExecution.hardEndAt.toISOString(),
                                targetHardEndAt: targetHardEndAt.toISOString(),
                                policy: frozenPolicy.policy,
                                ...(syncOutcome.sessionId ? { expectedSessionId: syncOutcome.sessionId } : {}),
                            });
                            const reconciled = await reconcileParticipantNetworkWindowProjection(
                                {
                                    ...windowProjection,
                                    confirmedLockUntil:
                                        windowProjection.confirmedLockUntil
                                        ?? (
                                            priorWindow?.endpointId === targetEndpointId && priorWindow.confirmedLockUntil
                                                ? priorWindow.confirmedLockUntil.toISOString()
                                                : (baseConfirmedLockUntil ? baseConfirmedLockUntil.toISOString() : null)
                                        ),
                                    affectedUids: Array.from(new Set([...windowProjection.affectedUids, input.targetUid])),
                                },
                                { now },
                            );
                            networkWindowRecord = reconciled.record;
                            networkSyncState = networkSyncStateFromWindowStatus(reconciled.record.executionStatus);
                        } catch (windowError) {
                            const failure = vigilBridge.classifyVigilBridgeFailure(windowError);
                            const status: VigilSingleMachineWindowExecutionStatus = failure.deliveryUnknown
                                ? 'unknown'
                                : 'failed';
                            let resolvedFallback: ExamControlNetworkWindowRecord | null = null;
                            await withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
                                const latestDoc = await controlsColl().findOne({
                                    domainId: input.domainId,
                                    tid: input.tid,
                                    uid: input.targetUid,
                                });
                                if (!latestDoc) return;
                                const latestWin = cloneNetworkWindowRecord(latestDoc.networkWindow);
                                if (latestWin && latestWin.projectionRevision > preDispatchProjRev) {
                                    resolvedFallback = latestWin;
                                    return;
                                }
                                const fallbackRecord: ExamControlNetworkWindowRecord = {
                                    activityId: activeExecution!.activityId,
                                    eventId: linkedEvent._id.toHexString(),
                                    executionId: activeExecution!._id.toHexString(),
                                    endpointId: targetEndpointId!,
                                    networkPolicyRevision: activeExecution!.networkPolicyRevision,
                                    desiredOperation: 'adjust',
                                    desiredWindowRevision: (latestWin?.desiredWindowRevision ?? 0) + 1,
                                    confirmedWindowRevision: latestWin?.confirmedWindowRevision ?? 0,
                                    baseHardEndAt: new Date(activeExecution!.hardEndAt.getTime()),
                                    desiredHardEndAt: targetHardEndAt,
                                    confirmedLockUntil: latestWin?.confirmedLockUntil ?? baseConfirmedLockUntil,
                                    executionStatus: status,
                                    clientConfirmed: false,
                                    lastCommandId: latestWin?.lastCommandId ?? null,
                                    failureReason: failure.reason,
                                    retryCount: latestWin?.retryCount ?? 0,
                                    alertSuppressedCount: latestWin?.alertSuppressedCount ?? 0,
                                    projectionRevision: latestWin?.projectionRevision ?? 0,
                                    updatedAt: now,
                                };
                                const view = toControlView(latestDoc);
                                view.networkWindow = fallbackRecord;
                                const waitState = computeEffectiveNetworkWait(view, effectiveDeadline, now);
                                await controlsColl().updateOne(
                                    { _id: latestDoc._id, domainId: input.domainId, tid: input.tid, uid: input.targetUid },
                                    { $set: { networkWindow: fallbackRecord, networkWait: waitState } },
                                );
                                resolvedFallback = fallbackRecord;
                            });
                            if (resolvedFallback) {
                                const persisted: ExamControlNetworkWindowRecord = resolvedFallback;
                                networkWindowRecord = persisted;
                                networkSyncState = networkSyncStateFromWindowStatus(persisted.executionStatus);
                            } else {
                                networkSyncState = networkSyncStateFromWindowStatus(status);
                            }
                            logger.warn(
                                'single-machine network window dispatch failed domain=%s tid=%s uid=%d endpoint=%s status=%s reason=%s',
                                input.domainId,
                                input.tid.toHexString(),
                                input.targetUid,
                                targetEndpointId,
                                status,
                                failure.reason,
                            );
                        }
                    }
                }
            }
        }
    }

    return {
        ...committed.result,
        networkSyncState,
        ...(vigilSyncRecord ? { vigilSync: vigilSyncRecord } : {}),
        ...(networkWindowRecord ? { networkWindow: networkWindowRecord } : {}),
    };
}

export type ContestSwitchEndpointRejectionReason =
    | 'endpoint_not_registered'
    | 'endpoint_seat_binding_required'
    | 'endpoint_school_mismatch'
    | 'exam_network_execution_ambiguous';

export interface ContestSwitchEndpointEventRef {
    _id: ObjectId;
    domainId: string;
    schoolId: ObjectId;
    contestId?: ObjectId;
    lifecycle?: string;
}

export interface ContestSwitchEndpointEligibilityResult {
    eligible: boolean;
    networkLockActive: boolean;
    isSpare: boolean;
    execution: ExamNetworkExecutionDoc | null;
    event: ContestSwitchEndpointEventRef | null;
    reason: ContestSwitchEndpointRejectionReason | null;
    message: string | null;
}

async function endpointHasValidRegistration(endpointId: string, now: Date): Promise<boolean> {
    const registrationsColl = getOptionalColl<{
        domainId?: string;
        endpointId?: string;
        registeredAt?: Date;
    }>('endpoint.registrations');
    if (registrationsColl) {
        const reg = await registrationsColl.findOne({ endpointId });
        if (
            reg
            && reg.endpointId === endpointId
            && (!(reg.registeredAt instanceof Date) || reg.registeredAt.getTime() <= now.getTime())
        ) {
            return true;
        }
    }
    const batchesColl = getOptionalColl<{
        claims?: Array<{ endpointId?: string; finalizedAt?: Date }>;
    }>('endpoint.enrollmentBatches');
    if (batchesColl) {
        const batches = await batchesColl.find({ 'claims.endpointId': endpointId } as never).toArray();
        for (const batch of batches) {
            const claims = Array.isArray(batch.claims) ? batch.claims : [];
            if (
                claims.some(
                    (claim) =>
                        claim.endpointId === endpointId
                        && claim.finalizedAt instanceof Date
                        && Number.isFinite(claim.finalizedAt.getTime())
                        && claim.finalizedAt.getTime() <= now.getTime(),
                )
            ) {
                return true;
            }
        }
    }
    return false;
}

/**
 * LINK.3 (Q9 / A11 / X19): Dual-stage endpoint verification invoked at BOTH
 * approval/login time and actual session activation time.
 *
 * - Contests without an active lab network execution pass cleanly (`networkLockActive: false`).
 * - Roster endpoints in the execution's immutable frozen target pass as `isSpare: false`.
 * - Out-of-roster spare endpoints MUST pass all three fail-closed checks:
 *   1. Valid active endpoint registration (`endpoint.registrations` or finalized enrollment batch),
 *   2. Current active seat binding (`exam.endpointSeatBindings`, `status: 'active'`),
 *   3. Same domain and same school (`binding.schoolId === execution.schoolId`).
 */
export async function verifyContestSwitchEndpointEligibility(input: {
    domainId: string;
    tid: ObjectId;
    endpointId: string;
    now?: Date;
}): Promise<ContestSwitchEndpointEligibilityResult> {
    const at = assertValidNow(input.now ?? new Date());
    const endpointId = input.endpointId.trim();
    const eventsColl = getOptionalColl<ContestSwitchEndpointEventRef>('exam.events');
    const executionsColl = getOptionalColl<ExamNetworkExecutionDoc>('exam.networkExecutions');
    if (!eventsColl || !executionsColl) {
        return {
            eligible: true,
            networkLockActive: false,
            isSpare: false,
            execution: null,
            event: null,
            reason: null,
            message: null,
        };
    }

    const linkedEvents = await eventsColl.find({
        domainId: input.domainId,
        contestId: input.tid,
        lifecycle: 'scheduled',
    } as never).toArray();
    if (!linkedEvents.length) {
        return {
            eligible: true,
            networkLockActive: false,
            isSpare: false,
            execution: null,
            event: null,
            reason: null,
            message: null,
        };
    }

    const activeExecutions = await executionsColl.find({
        domainId: input.domainId,
        eventId: { $in: linkedEvents.map((ev) => ev._id) },
        desiredState: 'active',
    } as never).toArray();
    if (!activeExecutions.length) {
        return {
            eligible: true,
            networkLockActive: false,
            isSpare: false,
            execution: null,
            event: null,
            reason: null,
            message: null,
        };
    }

    if (!endpointId) {
        return {
            eligible: false,
            networkLockActive: true,
            isSpare: true,
            execution: null,
            event: null,
            reason: 'endpoint_not_registered',
            message: '缺少有效的终端标识，不能进入已启用机房网络锁的考试。',
        };
    }

    const findEventForExec = (exec: ExamNetworkExecutionDoc): ContestSwitchEndpointEventRef | null =>
        linkedEvents.find((ev) => ev._id.equals(exec.eventId)) ?? null;

    // 1. Check whether endpointId is in an active execution's immutable target roster.
    let rosterExecution: ExamNetworkExecutionDoc | null =
        activeExecutions.find((exec) =>
            Boolean(exec.projection?.items.some((item) => item.endpointId === endpointId)),
        ) ?? null;
    if (!rosterExecution) {
        const netConfig = require('./exam-network-config') as typeof import('./exam-network-config');
        if (typeof netConfig?.loadExamTargetRevisionByFrozenRef === 'function') {
            for (const exec of activeExecutions) {
                try {
                    const targetRev = await netConfig.loadExamTargetRevisionByFrozenRef({
                        domainId: input.domainId,
                        eventId: exec.eventId,
                        schoolId: exec.schoolId,
                        reference: exec.targetRef,
                    });
                    if (targetRev.endpointIds.includes(endpointId)) {
                        rosterExecution = exec;
                        break;
                    }
                } catch {
                    /* continue checking remaining active executions */
                }
            }
        }
    }

    const seatBindingsColl = getOptionalColl<{
        domainId: string;
        schoolId: ObjectId;
        classroomId: ObjectId;
        sourceSeatId: string;
        status: string;
        endpointId?: string;
    }>('exam.endpointSeatBindings');

    if (rosterExecution) {
        if (seatBindingsColl) {
            const activeBinding = await seatBindingsColl.findOne({ endpointId, status: 'active' });
            if (
                activeBinding
                && (
                    activeBinding.domainId !== input.domainId
                    || !activeBinding.schoolId.equals(rosterExecution.schoolId)
                )
            ) {
                return {
                    eligible: false,
                    networkLockActive: true,
                    isSpare: false,
                    execution: null,
                    event: null,
                    reason: 'endpoint_school_mismatch',
                    message: '该终端当前绑定座位不属于本场考试所属学校，禁止跨校换机。',
                };
            }
        }
        return {
            eligible: true,
            networkLockActive: true,
            isSpare: false,
            execution: rosterExecution,
            event: findEventForExec(rosterExecution),
            reason: null,
            message: null,
        };
    }

    // 2. Out-of-roster spare machine: fail-closed verification of registration, seat binding, and same school!
    const registered = await endpointHasValidRegistration(endpointId, at);
    if (!registered) {
        return {
            eligible: false,
            networkLockActive: true,
            isSpare: true,
            execution: null,
            event: null,
            reason: 'endpoint_not_registered',
            message: '该备用机尚未完成终端注册，不能作为本场考试的换机终端。',
        };
    }

    if (!seatBindingsColl) {
        return {
            eligible: false,
            networkLockActive: true,
            isSpare: true,
            execution: null,
            event: null,
            reason: 'endpoint_seat_binding_required',
            message: '该备用机尚未绑定有效座位，不能作为本场考试的换机终端。',
        };
    }
    const activeBinding = await seatBindingsColl.findOne({ endpointId, status: 'active' });
    if (!activeBinding) {
        return {
            eligible: false,
            networkLockActive: true,
            isSpare: true,
            execution: null,
            event: null,
            reason: 'endpoint_seat_binding_required',
            message: '该备用机尚未绑定有效座位，不能作为本场考试的换机终端。',
        };
    }
    if (activeBinding.domainId !== input.domainId) {
        return {
            eligible: false,
            networkLockActive: true,
            isSpare: true,
            execution: null,
            event: null,
            reason: 'endpoint_school_mismatch',
            message: '该备用机不属于本场考试所属学校，禁止跨校换机。',
        };
    }
    const sameSchoolExecutions = activeExecutions.filter((exec) =>
        exec.schoolId.equals(activeBinding.schoolId),
    );
    if (!sameSchoolExecutions.length) {
        return {
            eligible: false,
            networkLockActive: true,
            isSpare: true,
            execution: null,
            event: null,
            reason: 'endpoint_school_mismatch',
            message: '该备用机不属于本场考试所属学校，禁止跨校换机。',
        };
    }
    if (sameSchoolExecutions.length > 1) {
        return {
            eligible: false,
            networkLockActive: true,
            isSpare: true,
            execution: null,
            event: null,
            reason: 'exam_network_execution_ambiguous',
            message: '本场考试存在多个同校网络锁执行实例，无法确定备用机归属。',
        };
    }

    const matchedExec = sameSchoolExecutions[0];
    return {
        eligible: true,
        networkLockActive: true,
        isSpare: true,
        execution: matchedExec,
        event: findEventForExec(matchedExec),
        reason: null,
        message: null,
    };
}

async function resolveStudentEffectiveDeadlineForSwitch(
    domainId: string,
    tid: ObjectId,
    tdoc: Tdoc,
    uid: number,
): Promise<Date | null> {
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) return null;
    const formalEnd = contestFormalEnd(tdoc);
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        const roundsColl = getOptionalColl<import('./set-round').RoundDoc>('contest.rounds');
        if (roundsColl) {
            const rounds = await roundsColl.find({
                domainId,
                tid,
                participantKey: participantKey(uid),
            }).toArray();
            const latest = findLatestOpenedRound(rounds);
            if (latest) {
                const base = latest.baseDeadlineAt instanceof Date && !Number.isNaN(latest.baseDeadlineAt.getTime())
                    ? new Date(latest.baseDeadlineAt.getTime())
                    : roundPersonalEnd(config.settings, formalEnd, latest.startedAt);
                return effectiveRoundDeadline(base, latest.effectiveDeadlineAt);
            }
        }
        return formalEnd;
    }
    if (tdoc.rule === 'exam') {
        const statusColl = getOptionalColl<Record<string, unknown>>('document.status');
        if (statusColl) {
            const status = await statusColl.findOne({
                domainId,
                docType: 30,
                docId: tid,
                uid,
            });
            if (status) {
                return examPaperPersonalEnd({ ...tdoc, endAt: formalEnd }, status as never);
            }
        }
    }
    return formalEnd;
}

/**
 * LINK.3 (Q8–Q11 / A09–A14 / X19): Invoked ONLY AFTER real Vigil session activation proves
 * `newMachineId` belongs to `uid` in this contest (`/api/vigil/notify-session-opened`).
 *
 * - Never mutates full-event immutable `ExamNetworkExecutionDoc.targetRef` or dispatches to peer machines.
 * - Immediately puts `newMachineId` into `switch_machine_lock_pending` (`obscurePaper: true`) until
 *   the new machine genuinely returns `clientConfirmed: true` (Q10).
 * - Precisely releases ONLY this student's extra window on every previous machine (A09/A10/A14),
 *   tracking offline old machines in `pendingReleaseEndpoints` (`oldEndpointReleasePending: true`)
 *   without ever blocking the new machine!
 */
export async function reconcileStudentMachineSwitchNetworkLock(input: {
    domainId: string;
    tid: ObjectId;
    tdoc: Tdoc;
    uid: number;
    sessionId: string;
    newMachineId: string;
    previousMachineIds?: readonly string[];
    now?: Date;
}): Promise<{
    active: boolean;
    isSpare: boolean;
    adjusted: boolean;
    releasedEndpoints: string[];
    pendingReleaseEndpoints: string[];
    networkWindow: ExamControlNetworkWindowRecord | null;
}> {
    const at = assertValidNow(input.now ?? new Date());
    const newMachineId = input.newMachineId.trim();
    const key = participantKey(input.uid);

    const elig = await verifyContestSwitchEndpointEligibility({
        domainId: input.domainId,
        tid: input.tid,
        endpointId: newMachineId,
        now: at,
    });
    if (!elig.eligible) {
        throw new ValidationError(
            'machineId',
            null,
            localizedErrorText`${elig.message || '当前终端不符合本场换机条件。'}`,
        );
    }

    // Always record latest bound machineId under participant boundary so Path (a)
    // (proctor closes old session before student logs in on new machine) preserves prior identity.
    let priorLastMachineId: string | null = null;
    let priorWindow: ExamControlNetworkWindowRecord | null = null;
    let priorControlVersion = 0;
    let priorPendingReleaseEndpoints: string[] = [];
    const ctrlColl = getOptionalColl<ExamParticipantControlDoc>('contest.examControls');
    if (ctrlColl) {
        await withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
            const existing = await ctrlColl.findOne({ domainId: input.domainId, tid: input.tid, uid: input.uid });
            if (existing) {
                priorLastMachineId = typeof existing.lastMachineId === 'string' && existing.lastMachineId.trim()
                    ? existing.lastMachineId.trim()
                    : null;
                priorWindow = cloneNetworkWindowRecord(existing.networkWindow);
                priorControlVersion = existing.controlVersion ?? 0;
                priorPendingReleaseEndpoints = Array.isArray(existing.pendingReleaseEndpoints)
                    ? existing.pendingReleaseEndpoints.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
                    : [];
                if (existing.lastMachineId !== newMachineId) {
                    await ctrlColl.updateOne(
                        { _id: existing._id, domainId: input.domainId, tid: input.tid, uid: input.uid },
                        { $set: { lastMachineId: newMachineId, updatedAt: at } },
                    );
                }
            } else {
                await ctrlColl.insertOne({
                    _id: new ObjectId(),
                    domainId: input.domainId,
                    tid: input.tid,
                    uid: input.uid,
                    firstEnteredAt: null,
                    paused: false,
                    pausedAt: null,
                    pausedBy: null,
                    controlVersion: 0,
                    lastMachineId: newMachineId,
                    pendingReleaseEndpoints: [],
                    networkWait: { ...NO_NETWORK_WAIT },
                    updatedAt: at,
                    updatedBy: null,
                });
            }
        });
    }

    if (!elig.networkLockActive || !elig.execution || !elig.event) {
        return {
            active: false,
            isSpare: false,
            adjusted: false,
            releasedEndpoints: [],
            pendingReleaseEndpoints: priorPendingReleaseEndpoints,
            networkWindow: priorWindow,
        };
    }

    const activeExecution = elig.execution;
    const linkedEvent = elig.event;
    const effectiveDeadline = await resolveStudentEffectiveDeadlineForSwitch(
        input.domainId,
        input.tid,
        input.tdoc,
        input.uid,
    );

    // Gather all previous machines for this student in this activity/contest (excluding newMachineId).
    const oldSet = new Set<string>();
    for (const ep of input.previousMachineIds ?? []) {
        const trimmed = ep.trim();
        if (trimmed && trimmed !== newMachineId) oldSet.add(trimmed);
    }
    if (priorLastMachineId && priorLastMachineId !== newMachineId) {
        oldSet.add(priorLastMachineId);
    }
    if (priorWindow && (priorWindow as ExamControlNetworkWindowRecord).endpointId !== newMachineId) {
        oldSet.add((priorWindow as ExamControlNetworkWindowRecord).endpointId);
    }
    for (const ep of priorPendingReleaseEndpoints) {
        if (ep !== newMachineId) oldSet.add(ep);
    }
    const windowsColl = getOptionalColl<ExamSingleMachineNetworkWindowDoc>('exam.networkWindows');
    if (windowsColl) {
        const studentWindows = await windowsColl.find({
            domainId: input.domainId,
            activityId: activeExecution.activityId,
            affectedUids: input.uid,
        } as never).toArray();
        for (const winDoc of studentWindows) {
            if (
                winDoc.endpointId
                && winDoc.endpointId !== newMachineId
                && (
                    winDoc.desiredOperation === 'adjust'
                    || winDoc.executionStatus === 'awaiting_release'
                    || winDoc.executionStatus === 'applied'
                )
            ) {
                oldSet.add(winDoc.endpointId);
            }
        }
    }
    const oldEndpointIds = Array.from(oldSet).sort();

    const stillBeforeEffectiveDeadline = Boolean(
        effectiveDeadline !== null && at.getTime() < effectiveDeadline.getTime(),
    );
    const hasExtensionBeyondBase = Boolean(
        effectiveDeadline !== null && effectiveDeadline.getTime() > activeExecution.hardEndAt.getTime(),
    );
    const baseExpired = at.getTime() >= activeExecution.hardEndAt.getTime();
    const isMachineSwitch = oldEndpointIds.length > 0;
    const alreadyConfirmedOnNewMachine = Boolean(
        priorWindow
        && (priorWindow as ExamControlNetworkWindowRecord).endpointId === newMachineId
        && (priorWindow as ExamControlNetworkWindowRecord).clientConfirmed
        && (priorWindow as ExamControlNetworkWindowRecord).desiredOperation === 'adjust'
        && (priorWindow as ExamControlNetworkWindowRecord).confirmedLockUntil !== null
        && effectiveDeadline !== null
        && (priorWindow as ExamControlNetworkWindowRecord).confirmedLockUntil!.getTime() >= effectiveDeadline.getTime(),
    );

    const needsAdjustOnNewMachine = Boolean(
        stillBeforeEffectiveDeadline
        && !alreadyConfirmedOnNewMachine
        && (isMachineSwitch || elig.isSpare || hasExtensionBeyondBase || baseExpired),
    );

    if (!needsAdjustOnNewMachine && !oldEndpointIds.length) {
        return {
            active: true,
            isSpare: elig.isSpare,
            adjusted: false,
            releasedEndpoints: [],
            pendingReleaseEndpoints: priorPendingReleaseEndpoints,
            networkWindow: priorWindow,
        };
    }

    const targetHardEndAt = effectiveDeadline
        ? new Date(Math.max(activeExecution.hardEndAt.getTime(), effectiveDeadline.getTime()))
        : new Date(activeExecution.hardEndAt.getTime());

    // Step 1 (Q10 Fail-Closed): Immediately latch switch_machine_lock_pending + obscurePaper
    // BEFORE reading frozen policy or dispatching any remote HTTP calls, so concurrent
    // paper/answer reads never leak questions and any policy/dispatch error stays fail-closed.
    const preDesiredWindowRevision =
        priorWindow && (priorWindow as ExamControlNetworkWindowRecord).endpointId === newMachineId
            ? (priorWindow as ExamControlNetworkWindowRecord).desiredWindowRevision + 1
            : 1;
    if (needsAdjustOnNewMachine && ctrlColl) {
        const preWindow: ExamControlNetworkWindowRecord = {
            activityId: activeExecution.activityId,
            eventId: linkedEvent._id.toHexString(),
            executionId: activeExecution._id.toHexString(),
            endpointId: newMachineId,
            networkPolicyRevision: activeExecution.networkPolicyRevision,
            desiredOperation: 'adjust',
            desiredWindowRevision: preDesiredWindowRevision,
            confirmedWindowRevision: 0,
            baseHardEndAt: new Date(activeExecution.hardEndAt.getTime()),
            desiredHardEndAt: targetHardEndAt,
            confirmedLockUntil: null,
            executionStatus: 'not_sent',
            clientConfirmed: false,
            lastCommandId: null,
            failureReason: null,
            retryCount: 0,
            alertSuppressedCount: 0,
            projectionRevision: 0,
            switchPending: true,
            updatedAt: at,
        };
        const preWait: NetworkWaitState = {
            waiting: true,
            reason: 'switch_machine_lock_pending',
            obscurePaper: true,
            confirmedLockUntil: null,
            endpointId: newMachineId,
            ...(priorPendingReleaseEndpoints.length > 0 ? { oldEndpointReleasePending: true } : {}),
        };
        await withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
            await ctrlColl.updateOne(
                { domainId: input.domainId, tid: input.tid, uid: input.uid },
                {
                    $set: {
                        lastMachineId: newMachineId,
                        networkWindow: preWindow,
                        networkWait: preWait,
                        updatedAt: at,
                    },
                },
            );
        });
    }

    const netConfig = require('./exam-network-config') as typeof import('./exam-network-config');
    const vigilBridge = require('../service/vigil-bridge') as typeof import('../service/vigil-bridge');
    let frozenPolicy: Awaited<ReturnType<typeof netConfig.loadExamPolicyRevisionByFrozenRef>>;
    try {
        frozenPolicy = await netConfig.loadExamPolicyRevisionByFrozenRef({
            domainId: input.domainId,
            schoolId: activeExecution.schoolId,
            reference: activeExecution.policyRef,
        });
    } catch (policyErr) {
        if (needsAdjustOnNewMachine) {
            await latchMachineSwitchLockApplyFailed({
                domainId: input.domainId,
                tid: input.tid,
                uid: input.uid,
                endpointId: newMachineId,
                failureReason: 'policy_load_failed',
                activityId: activeExecution.activityId,
                eventId: linkedEvent._id.toHexString(),
                executionId: activeExecution._id.toHexString(),
                networkPolicyRevision: activeExecution.networkPolicyRevision,
                desiredWindowRevision: preDesiredWindowRevision,
                baseHardEndAt: activeExecution.hardEndAt,
                desiredHardEndAt: targetHardEndAt,
                oldEndpointReleasePending: priorPendingReleaseEndpoints.length > 0,
                now: at,
            });
        }
        logger.warn(
            'machine switch policy load failed domain=%s tid=%s uid=%d endpoint=%s reason=%s',
            input.domainId,
            input.tid.toHexString(),
            input.uid,
            newMachineId,
            policyErr instanceof Error ? policyErr.message : String(policyErr),
        );
        throw policyErr;
    }

    // Step 2: Release ONLY this student's lease on every previous machine (never blocks new machine — A14).
    const pendingReleaseSet = new Set<string>(priorPendingReleaseEndpoints.filter((ep) => ep !== newMachineId));
    const releasedEndpoints: string[] = [];
    for (const oldEp of oldEndpointIds) {
        const opTag = `swrel:${input.sessionId}:${oldEp}`;
        try {
            const relProj = await vigilBridge.dispatchSingleMachineNetworkWindowOnVigil({
                requestId: opTag.slice(0, 128),
                idempotencyKey: `swrel:${activeExecution._id.toHexString()}:${oldEp}:${input.sessionId}`.slice(0, 128),
                domainId: input.domainId,
                contestId: input.tid.toHexString(),
                eventId: linkedEvent._id.toHexString(),
                executionId: activeExecution._id.toHexString(),
                activityId: activeExecution.activityId,
                networkPolicyRevision: activeExecution.networkPolicyRevision,
                endpointId: oldEp,
                ojUserId: input.uid,
                controlVersion: priorControlVersion,
                operation: 'release',
                startAt: activeExecution.startAt.toISOString(),
                baseHardEndAt: activeExecution.hardEndAt.toISOString(),
                targetHardEndAt: null,
                policy: frozenPolicy.policy,
                expectedSessionId: input.sessionId,
            });
            releasedEndpoints.push(oldEp);
            if (relProj.executionStatus === 'released' && relProj.clientConfirmed) {
                pendingReleaseSet.delete(oldEp);
            } else {
                pendingReleaseSet.add(oldEp);
            }
            await reconcileParticipantNetworkWindowProjection(
                {
                    ...relProj,
                    affectedUids: Array.from(new Set([...relProj.affectedUids, input.uid])),
                },
                { now: at },
            );
        } catch (relError) {
            pendingReleaseSet.add(oldEp);
            const failure = vigilBridge.classifyVigilBridgeFailure(relError);
            logger.warn(
                'machine switch old-endpoint release deferred domain=%s tid=%s uid=%d oldEndpoint=%s reason=%s',
                input.domainId,
                input.tid.toHexString(),
                input.uid,
                oldEp,
                failure.reason,
            );
        }
    }

    const pendingReleaseEndpoints = Array.from(pendingReleaseSet).sort();
    if (ctrlColl) {
        await withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
            const latest = await ctrlColl.findOne({ domainId: input.domainId, tid: input.tid, uid: input.uid });
            if (!latest) return;
            const nextWait: NetworkWaitState = { ...(latest.networkWait ?? { ...NO_NETWORK_WAIT }) };
            if (pendingReleaseEndpoints.length > 0) {
                nextWait.oldEndpointReleasePending = true;
            } else {
                delete nextWait.oldEndpointReleasePending;
            }
            await ctrlColl.updateOne(
                { _id: latest._id, domainId: input.domainId, tid: input.tid, uid: input.uid },
                { $set: { pendingReleaseEndpoints, networkWait: nextWait, updatedAt: at } },
            );
        });
    }

    // Step 3: Dispatch single-machine adjust to newMachineId (roster or qualified spare) without touching targetRef.
    let finalWindow: ExamControlNetworkWindowRecord | null = priorWindow;
    if (needsAdjustOnNewMachine) {
        const adjTag = `swadj:${input.sessionId}:${newMachineId}`;
        try {
            const adjProj = await vigilBridge.dispatchSingleMachineNetworkWindowOnVigil({
                requestId: adjTag.slice(0, 128),
                idempotencyKey: `swadj:${activeExecution._id.toHexString()}:${newMachineId}:${input.sessionId}`.slice(0, 128),
                domainId: input.domainId,
                contestId: input.tid.toHexString(),
                eventId: linkedEvent._id.toHexString(),
                executionId: activeExecution._id.toHexString(),
                activityId: activeExecution.activityId,
                networkPolicyRevision: activeExecution.networkPolicyRevision,
                endpointId: newMachineId,
                ojUserId: input.uid,
                controlVersion: priorControlVersion,
                operation: 'adjust',
                startAt: activeExecution.startAt.toISOString(),
                baseHardEndAt: activeExecution.hardEndAt.toISOString(),
                targetHardEndAt: targetHardEndAt.toISOString(),
                policy: frozenPolicy.policy,
                expectedSessionId: input.sessionId,
            });
            const reconciled = await reconcileParticipantNetworkWindowProjection(
                {
                    ...adjProj,
                    affectedUids: Array.from(new Set([...adjProj.affectedUids, input.uid])),
                },
                { now: at },
            );
            finalWindow = reconciled.record;
        } catch (adjError) {
            const failure = vigilBridge.classifyVigilBridgeFailure(adjError);
            const status: VigilSingleMachineWindowExecutionStatus = failure.deliveryUnknown ? 'unknown' : 'failed';
            const fallbackRecord: ExamControlNetworkWindowRecord = {
                activityId: activeExecution.activityId,
                eventId: linkedEvent._id.toHexString(),
                executionId: activeExecution._id.toHexString(),
                endpointId: newMachineId,
                networkPolicyRevision: activeExecution.networkPolicyRevision,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                baseHardEndAt: new Date(activeExecution.hardEndAt.getTime()),
                desiredHardEndAt: targetHardEndAt,
                confirmedLockUntil: null,
                executionStatus: status,
                clientConfirmed: false,
                lastCommandId: null,
                failureReason: failure.reason,
                retryCount: 0,
                alertSuppressedCount: 0,
                projectionRevision: 0,
                switchPending: true,
                updatedAt: at,
            };
            if (ctrlColl) {
                await withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
                    const latest = await ctrlColl.findOne({ domainId: input.domainId, tid: input.tid, uid: input.uid });
                    if (!latest) return;
                    const view = toControlView(latest);
                    view.networkWindow = fallbackRecord;
                    view.pendingReleaseEndpoints = pendingReleaseEndpoints;
                    const waitState = computeEffectiveNetworkWait(view, effectiveDeadline, at);
                    await ctrlColl.updateOne(
                        { _id: latest._id, domainId: input.domainId, tid: input.tid, uid: input.uid },
                        {
                            $set: {
                                networkWindow: fallbackRecord,
                                networkWait: waitState,
                                pendingReleaseEndpoints,
                                updatedAt: at,
                            },
                        },
                    );
                });
            }
            finalWindow = fallbackRecord;
            logger.warn(
                'machine switch new-endpoint network lock failed domain=%s tid=%s uid=%d endpoint=%s status=%s reason=%s',
                input.domainId,
                input.tid.toHexString(),
                input.uid,
                newMachineId,
                status,
                failure.reason,
            );
        }
    }

    return {
        active: true,
        isSpare: elig.isSpare,
        adjusted: needsAdjustOnNewMachine,
        releasedEndpoints,
        pendingReleaseEndpoints,
        networkWindow: finalWindow,
    };
}

export interface LatchMachineSwitchLockApplyFailedInput {
    domainId: string;
    tid: ObjectId;
    uid: number;
    endpointId: string;
    failureReason: string;
    activityId?: string;
    eventId?: string;
    executionId?: string;
    networkPolicyRevision?: number;
    desiredWindowRevision?: number;
    baseHardEndAt?: Date;
    desiredHardEndAt?: Date;
    oldEndpointReleasePending?: boolean;
    now?: Date;
}

/**
 * Q10 Fail-Closed latch: if pre-dispatch policy loading or switch reconciliation fails on an
 * active-network-lock contest, persist lock_apply_failed + obscurePaper=true so the student
 * can NEVER view or answer problems while the new machine's lock is unconfirmed.
 */
export async function latchMachineSwitchLockApplyFailed(
    input: LatchMachineSwitchLockApplyFailedInput,
): Promise<void> {
    const ctrlColl = getOptionalColl<ExamParticipantControlDoc>('contest.examControls');
    if (!ctrlColl) return;
    const at = input.now ?? new Date();
    const key = participantKey(input.uid);
    const endpointId = input.endpointId.trim();
    const failedWait: NetworkWaitState = {
        waiting: true,
        reason: 'lock_apply_failed',
        obscurePaper: true,
        confirmedLockUntil: null,
        endpointId: endpointId || null,
        ...(input.oldEndpointReleasePending ? { oldEndpointReleasePending: true } : {}),
    };
    await withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
        const existing = await ctrlColl.findOne({
            domainId: input.domainId,
            tid: input.tid,
            uid: input.uid,
        });
        const existingWin = existing?.networkWindow ?? null;
        const failedWindow: ExamControlNetworkWindowRecord | null =
            input.activityId || existingWin
                ? {
                    activityId: input.activityId ?? existingWin!.activityId,
                    eventId: input.eventId ?? existingWin!.eventId,
                    executionId: input.executionId ?? existingWin!.executionId,
                    endpointId: endpointId || existingWin!.endpointId,
                    networkPolicyRevision: input.networkPolicyRevision ?? existingWin?.networkPolicyRevision ?? 1,
                    desiredOperation: 'adjust',
                    desiredWindowRevision:
                        input.desiredWindowRevision
                        ?? (existingWin && existingWin.endpointId === endpointId
                            ? existingWin.desiredWindowRevision
                            : 1),
                    confirmedWindowRevision: 0,
                    baseHardEndAt: new Date(
                        (input.baseHardEndAt ?? existingWin?.baseHardEndAt ?? at).getTime(),
                    ),
                    desiredHardEndAt: new Date(
                        (
                            input.desiredHardEndAt
                            ?? input.baseHardEndAt
                            ?? existingWin?.desiredHardEndAt
                            ?? at
                        ).getTime(),
                    ),
                    confirmedLockUntil: null,
                    executionStatus: 'failed',
                    clientConfirmed: false,
                    lastCommandId: null,
                    failureReason: input.failureReason,
                    retryCount: existingWin && existingWin.endpointId === endpointId
                        ? existingWin.retryCount
                        : 0,
                    alertSuppressedCount: 0,
                    projectionRevision: existingWin && existingWin.endpointId === endpointId
                        ? existingWin.projectionRevision
                        : 0,
                    switchPending: true,
                    updatedAt: at,
                }
                : null;
        if (existing) {
            const setFields: Record<string, unknown> = {
                lastMachineId: endpointId || existing.lastMachineId || null,
                networkWait: failedWait,
                updatedAt: at,
            };
            if (failedWindow) {
                setFields.networkWindow = failedWindow;
            }
            await ctrlColl.updateOne(
                { _id: existing._id, domainId: input.domainId, tid: input.tid, uid: input.uid },
                { $set: setFields },
            );
        } else {
            await ctrlColl.insertOne({
                _id: new ObjectId(),
                domainId: input.domainId,
                tid: input.tid,
                uid: input.uid,
                firstEnteredAt: at,
                paused: false,
                pausedAt: null,
                pausedBy: null,
                controlVersion: 0,
                lastMachineId: endpointId || null,
                pendingReleaseEndpoints: [],
                networkWait: failedWait,
                ...(failedWindow ? { networkWindow: failedWindow } : {}),
                updatedAt: at,
                updatedBy: null,
            });
        }
    });
}

export async function apply(ctx: Context) {
    boundDb = ctx.db as unknown as ExamControlDbLike;
    await ctx.db.ensureIndexes(
        controlsColl(),
        { key: { domainId: 1, tid: 1, uid: 1 }, unique: true, name: 'examControlIdentity' },
        { key: { domainId: 1, tid: 1, updatedAt: -1 }, name: 'examControlContest' },
    );
    await ctx.db.ensureIndexes(
        controlOpsColl(),
        { key: { domainId: 1, tid: 1, operationId: 1 }, unique: true, name: 'examControlOpIdempotency' },
        { key: { domainId: 1, tid: 1, uid: 1, appliedAt: -1 }, name: 'examControlOpParticipant' },
    );
    await ctx.db.ensureIndexes(
        contestFeedbackColl(),
        { key: { domainId: 1, tid: 1 }, unique: true, name: 'examFeedbackFactsContest' },
    );
}
