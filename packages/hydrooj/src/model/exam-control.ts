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

export type ExamControlActionResult = ExamControlOperationResult & {
    vigilSync?: ExamControlVigilSyncRecord | null;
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
    networkWait: NetworkWaitState;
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
    networkWait: NetworkWaitState;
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
        networkWait: { ...NO_NETWORK_WAIT },
        vigilSync: null,
        roundFeedbackFacts: {},
    };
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
        networkWait: doc.networkWait ? { ...doc.networkWait } : { ...NO_NETWORK_WAIT },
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

/** Q1 / Q10 / Q12 / Q28: Gate before opening a new round (never starts a round or personal limit while paused/waiting). */
export async function assertParticipantCanOpenRound(
    domainId: string,
    tid: ObjectId,
    uid: number,
    options: { expectedControlVersion?: number; resumingExistingOpenRound?: boolean } = {},
): Promise<ParticipantControlView> {
    const control = await getParticipantControl(domainId, tid, uid);
    if (
        options.expectedControlVersion !== undefined
        && options.expectedControlVersion !== control.controlVersion
    ) {
        throw new ExamControlActionError('exam_control_stale_version');
    }
    if (control.networkWait.waiting) {
        throw new ExamControlActionError('exam_control_network_wait');
    }
    if (control.paused && !options.resumingExistingOpenRound) {
        throw new ExamControlActionError('exam_control_paused');
    }
    return control;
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
    const decision = canAcceptStudentWrite({
        roundState: input.roundState,
        closeReason: input.closeReason,
        now: input.now,
        effectiveDeadline: input.effectiveDeadline,
        paused: control.paused,
        networkWait: control.networkWait,
        currentControlVersion: control.controlVersion,
        expectedControlVersion: input.expectedControlVersion,
        alreadyAccepted: input.alreadyAccepted,
        supplementPids: input.supplementPids,
        targetPid: input.targetPid,
    });
    if ('code' in decision) {
        throw new ExamControlActionError(decision.code);
    }
    return { mode: decision.mode, control };
}

/** Q1 / Q10 / Q12 / Q30: Block contest pretests while paused, waiting network lock, or using stale control version. */
export async function assertParticipantCanPretestInContest(
    domainId: string,
    tid: ObjectId,
    uid: number,
    contestTeamId?: ObjectId | null,
    options: { now?: Date; expectedControlVersion?: number } = {},
): Promise<void> {
    if (contestTeamId) return;
    const control = await getParticipantControl(domainId, tid, uid);
    if (
        options.expectedControlVersion !== undefined
        && options.expectedControlVersion !== control.controlVersion
    ) {
        throw new ExamControlActionError('exam_control_stale_version');
    }
    if (control.networkWait.waiting) {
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
                const hasPendingSupplement = round.state === 'closed'
                    && Array.isArray(round.supplementPids)
                    && round.supplementPids.length > 0;
                if (round.state === 'open' || hasPendingSupplement) {
                    participants.push({
                        roundState: round.state,
                        effectiveDeadline: deadline,
                        hasPendingSupplement,
                        closeReason: round.closeReason ?? null,
                        paused: ctrl?.paused === true,
                        networkWait: ctrl?.networkWait,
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
                participants.push({
                    roundState: 'open',
                    effectiveDeadline: examPaperPersonalEnd(formalDoc, statusClock),
                    paused: ctrl?.paused === true,
                    networkWait: ctrl?.networkWait,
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
            && Boolean(latest?.supplementPids?.length)
            && effectiveCloseReason !== 'admin_force_hand_in';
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
            networkWait: control.networkWait,
            vigilSync: control.vigilSync,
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
        networkWait: control.networkWait,
        vigilSync: control.vigilSync,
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
                return {
                    result: {
                        ...existingOp.result,
                        idempotentReplay: true,
                        ...(replayVigilSync ? { vigilSync: replayVigilSync } : {}),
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
                    && Boolean(latest.supplementPids?.length)
                    && afterCloseReason !== 'admin_force_hand_in';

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
    }

    return vigilSyncRecord ? { ...committed.result, vigilSync: vigilSyncRecord } : committed.result;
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
