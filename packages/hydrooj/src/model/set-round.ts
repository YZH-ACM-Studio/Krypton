import { createHash } from 'node:crypto';
import { ObjectId } from 'mongodb';
import {
    effectiveJudgeMax, examPaperCloseReason, examPaperPersonalEnd, findLatestOpenedRound, formalSetEnd, isExamPaperFinalized, pointsForIssuedRound,
    resolveRoundCloseReason,
    type FeedbackOpenedFacts, type RoundCloseReason, type SetPaperPoints, planHandIn, planOfficialSave, planRoundEntry, planRoundStart, readStoredSetConfig, scoreboardRoundMaximum, STATUS,
    roundEffectiveEnd, roundPersonalEnd, roundTotal, selectRound, SetDrawShortageError, setRoundMessage, stableAnswerBody, storedSetConfigOrNull,
    type CodeAttempt, type OfficialAnswer, type ProblemKind, type SaveApply,
    type SavePlanItem, type SetSettings,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { Context } from '../context';
import { isActiveSupplementRound } from '../lib/set-round-supplement';
import { withContestTeamReadBoundary } from './contest-team-gate';
import { releaseSupplement } from './vigil-supplement';
import { requireReady } from './exam-readiness';
import { localizedErrorText, ProblemNotFoundError, ValidationError } from '../error';
import type { ProblemDict, RecordDoc, Tdoc } from '../interface';
import { captureIssuedStatements, registerIssuedStatements } from '../lib/issued-paper';
import { replayLegacyAcm } from '../lib/legacy-acm';
import { parseProblemConfigObject } from '../lib/problem-config';
import { gradeSetAnswer, validateSetAnswerPrecheck } from '../lib/set-answer-grading';
import { setValidationError } from '../lib/set-config-error';
import { judgedSetAttempts, answersWithManualGrades, setRecordAcceptedAt } from '../lib/set-judged-attempts';
import { participantKey, withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { judgedProblemIds, loadPaperProblemFacts, loadSetProblemFacts } from '../lib/set-paper-facts';
import { setProblemFact } from '../lib/set-problem-fact';
import type { SetResultVisibility } from '../lib/set-result-visibility';
import { legacyAcmWrongAttempts } from '../lib/set-scoreboard';
import { countSetSubmission, includeRoundProblem, type ParticipantProblemCounts } from '../lib/set-scoreboard-stats';
import type { ReplayRound } from '../lib/virtual-contest-replay';
import {
    roundScoreProjection, scoreParticipantRounds, setParticipantProjection, setRoundDetail,
    type ScoreAnswer, type ScoredSetRound, type SetParticipantProjection,
} from '../lib/set-score-projection';
import * as contest from './contest';
import { isTeamBatchFinalizationPending } from './contest-participation';
import { settleDomainCleanupOperations } from './domain-lifecycle-boundary';
import ProblemModel from './problem';
import record from './record';
import db from '../service/db';

const logger = new Logger('set-round');

export interface MidExamAppendBatchDoc {
    _id: ObjectId;
    domainId: string;
    tid: ObjectId;
    batchId: string;
    order: number;
    addedAt: Date;
    actorUid: number;
    pids: number[];
    points: Record<number, { points: number; rawMax: number }>;
    items?: Array<{ pid: number; points?: number; hintOverride?: 'on' | 'off' }>;
    issuedStatements?: Record<number, string>;
    paperVersion: string;
    requestFingerprint: string;
    contestUpdated: boolean;
    completedAt: Date | null;
    affectedRoundCount: number;
    supplementRoundCount: number;
    skippedForcedCount: number;
    lockedSkippedCount: number;
}

export interface RoundDoc extends ScoredSetRound {
    finishOperationId?: string;
    domainId: string;
    tid: ObjectId;
    participantKey: string;
    openSlot?: string;
    issuedStatements?: Record<number, string>;
    feedbackOpenedFacts?: Partial<FeedbackOpenedFacts>;
    reopenedAt?: Date;
    reopenHistory?: Array<{
        at: Date;
        by: number;
        action: string;
        operationId: string;
        previousClosedAt: Date | null;
        previousCloseReason: RoundCloseReason;
        newDeadline: Date;
    }>;
    appliedBatchIds?: string[];
    skippedAppendBatchIds?: string[];
    paperVersion?: string;
    appendHistory?: Array<{
        batchId: string;
        order: number;
        addedAt: Date;
        appliedAt: Date;
        pids: number[];
        asSupplement: boolean;
    }>;
    legacy?: {
        sourceRule: string;
        sourceStatusId: ObjectId;
        missingRounds: number;
        incompleteHistory: boolean;
        scoreLocked: boolean;
        incompleteReasons?: string[];
    };
}

interface StoredAnswer extends OfficialAnswer {
    domainId: string;
    roundId: ObjectId;
}

export interface OfficialSaveResult {
    changed: number[];
    unchanged: number[];
    versions: Record<number, number>;
}

export interface OfficialSaveRequest {
    domainId: string;
    tid: ObjectId;
    roundId: ObjectId;
    uid: number;
    contestTeamId?: ObjectId | null;
    kind: ProblemKind;
    operationId: string;
    expectedControlVersion?: number;
    items: readonly Pick<SavePlanItem, 'pid' | 'body' | 'baseVersion'>[];
}

interface AnswerOperationDoc {
    domainId: string;
    tid: ObjectId;
    roundId: ObjectId;
    participantKey: string;
    uid: number;
    contestTeamId?: ObjectId | null;
    operationId: string;
    kind: ProblemKind;
    fingerprint: string;
    acceptedAt: Date;
    state: 'pending' | 'complete';
    planned: SaveApply;
    result: OfficialSaveResult;
}

const rounds = db.collection<RoundDoc>('contest.rounds');
const answers = db.collection<StoredAnswer>('contest.answers');
const operations = db.collection<AnswerOperationDoc>('contest.answerOperations');
export const midExamAppendBatches = db.collection<MidExamAppendBatchDoc>('contest.midExamAppendBatches');

export async function listMidExamAppendBatches(
    domainId: string,
    tid: ObjectId,
    tdoc?: { midExamAppendCount?: number },
): Promise<MidExamAppendBatchDoc[]> {
    if (tdoc && (typeof tdoc.midExamAppendCount !== 'number' || tdoc.midExamAppendCount <= 0)) {
        return [];
    }
    const raw = await midExamAppendBatches.find({ domainId, tid }).toArray();
    return raw
        .filter((doc): doc is MidExamAppendBatchDoc => Boolean(
            doc && typeof doc.batchId === 'string' && typeof doc.order === 'number' && Array.isArray(doc.pids),
        ))
        .sort((left, right) => left.order - right.order);
}

export function isMidExamBatchCommittedToContest(
    batch: Pick<MidExamAppendBatchDoc, 'contestUpdated' | 'pids'>,
    tdoc?: { pids?: readonly number[] } | null,
): boolean {
    if (batch.contestUpdated) return true;
    if (!tdoc || !Array.isArray(tdoc.pids) || batch.pids.length === 0) return false;
    return batch.pids.every((pid) => tdoc.pids!.includes(pid));
}

export function appendedFixedPidsFromBatches(
    batches: readonly Pick<MidExamAppendBatchDoc, 'contestUpdated' | 'pids'>[],
    activePids: readonly number[],
): number[] {
    if (!batches.length) return [];
    const active = new Set(activePids);
    const seen = new Set<number>();
    const out: number[] = [];
    for (const batch of batches) {
        if (!batch.contestUpdated && (batch.pids.length === 0 || !batch.pids.every((pid) => active.has(pid)))) continue;
        for (const pid of batch.pids) {
            if (!active.has(pid) || seen.has(pid)) continue;
            seen.add(pid);
            out.push(pid);
        }
    }
    return out;
}

export interface MidExamBatchSyncStats {
    changed: boolean;
    affected: number;
    supplemented: number;
    skippedForced: number;
    skippedLocked: number;
}

export { isActiveSupplementRound };

/**
 * Idempotently synchronize all committed mid-exam fixed-problem batches onto this
 * participant's latest opened round (never earlier rounds, never forced-hand-in rounds).
 * Caller MUST hold `withSetParticipantBoundary`.
 */
export async function syncMidExamBatchesForParticipantInside(
    domainId: string,
    tid: ObjectId,
    key: string,
    tdoc: Tdoc,
    existing: RoundDoc[],
    now: Date,
    preloadedBatches?: readonly MidExamAppendBatchDoc[],
): Promise<MidExamBatchSyncStats> {
    const empty: MidExamBatchSyncStats = { changed: false, affected: 0, supplemented: 0, skippedForced: 0, skippedLocked: 0 };
    if (!existing.length) return empty;
    const batches = (preloadedBatches ?? await listMidExamAppendBatches(domainId, tid, tdoc as { midExamAppendCount?: number }))
        .filter((batch) => isMidExamBatchCommittedToContest(batch, tdoc));
    if (!batches.length) return empty;
    const latest = findLatestOpenedRound(existing);
    if (!latest) return empty;

    let changed = false;
    let affected = 0;
    let supplemented = 0;
    let skippedForced = 0;
    let skippedLocked = 0;
    const appliedSet = new Set(latest.appliedBatchIds ?? []);
    const skippedSet = new Set(latest.skippedAppendBatchIds ?? []);

    const config = storedSetConfigOrNull(tdoc);
    const effectiveDeadline = config && tdoc.endAt instanceof Date
        ? roundEffectiveEnd(config.settings, tdoc.endAt, latest)
        : null;

    for (const batch of batches) {
        if (appliedSet.has(batch.batchId)) continue;
        const closeReason = latest.state === 'closed' ? resolveRoundCloseReason(latest.closeReason) : null;
        const canSupplementClosed = latest.state === 'closed'
            && !latest.legacy?.scoreLocked
            && closeReason === 'student_hand_in'
            && (effectiveDeadline === null || now.getTime() < effectiveDeadline.getTime());
        const skipClosedNonSupplementable = latest.state === 'closed' && !canSupplementClosed;

        if (skippedSet.has(batch.batchId)) {
            if (latest.legacy?.scoreLocked) {
                skippedLocked++;
                continue;
            }
            if (skipClosedNonSupplementable) {
                if (closeReason === 'admin_force_hand_in') skippedForced++;
                continue;
            }
            // Round was previously skipped while closed (e.g. timeout), then reopened via reopen_timeout_round:
            // proceed to sync this batch onto the now-active round and drop it from skippedAppendBatchIds.
            skippedSet.delete(batch.batchId);
        }
        if (latest.legacy?.scoreLocked) {
            skippedLocked++;
            skippedSet.add(batch.batchId);
            const nextSkipped = [...skippedSet];
            await rounds.updateOne(
                { _id: latest._id, domainId, tid, participantKey: key },
                { $set: { skippedAppendBatchIds: nextSkipped } },
            );
            latest.skippedAppendBatchIds = nextSkipped;
            continue;
        }
        if (skipClosedNonSupplementable) {
            if (closeReason === 'admin_force_hand_in') skippedForced++;
            skippedSet.add(batch.batchId);
            const nextSkipped = [...skippedSet];
            await rounds.updateOne(
                { _id: latest._id, domainId, tid, participantKey: key },
                { $set: { skippedAppendBatchIds: nextSkipped } },
            );
            latest.skippedAppendBatchIds = nextSkipped;
            continue;
        }

        const addPids = batch.pids.filter((pid) => !latest.paperPids.includes(pid));
        const nextPaperPids = [...latest.paperPids, ...addPids];
        let nextIssuedStatements: Record<number, string> | undefined;
        if (latest.issuedStatements !== undefined) {
            nextIssuedStatements = { ...latest.issuedStatements };
            const missingStatements: number[] = [];
            for (const pid of addPids) {
                const edition = batch.issuedStatements?.[pid];
                if (edition) nextIssuedStatements[pid] = edition;
                else if (!nextIssuedStatements[pid]) missingStatements.push(pid);
            }
            if (missingStatements.length) {
                const captured = await captureIssuedStatements(tdoc, missingStatements);
                Object.assign(nextIssuedStatements, captured);
            }
        }
        const asSupplement = canSupplementClosed;
        const nextSupplementPids = asSupplement
            ? [...new Set([...(latest.supplementPids ?? []), ...addPids])]
            : latest.supplementPids;
        const nextApplied = [...appliedSet, batch.batchId];
        const nextSkipped = [...skippedSet];
        const nextHistory = [
            ...(latest.appendHistory ?? []),
            {
                batchId: batch.batchId,
                order: batch.order,
                addedAt: batch.addedAt,
                appliedAt: now,
                pids: [...addPids],
                asSupplement,
            },
        ];

        const updated = await rounds.updateOne(
            { _id: latest._id, domainId, tid, participantKey: key, appliedBatchIds: { $ne: batch.batchId } },
            {
                $set: {
                    paperPids: nextPaperPids,
                    ...(nextIssuedStatements ? { issuedStatements: nextIssuedStatements } : {}),
                    ...(asSupplement ? { supplementPids: nextSupplementPids } : {}),
                    appliedBatchIds: nextApplied,
                    ...(nextSkipped.length ? { skippedAppendBatchIds: nextSkipped } : {}),
                    paperVersion: batch.paperVersion,
                    appendHistory: nextHistory,
                    scoreDirty: true,
                    statusDirty: true,
                },
                ...(nextSkipped.length === 0 && latest.skippedAppendBatchIds?.length
                    ? { $unset: { skippedAppendBatchIds: '' } }
                    : {}),
            },
        );
        if (updated.matchedCount !== 1) continue;

        appliedSet.add(batch.batchId);
        latest.paperPids = nextPaperPids;
        if (nextIssuedStatements) latest.issuedStatements = nextIssuedStatements;
        if (asSupplement) latest.supplementPids = nextSupplementPids;
        latest.appliedBatchIds = nextApplied;
        if (nextSkipped.length) latest.skippedAppendBatchIds = nextSkipped;
        else delete latest.skippedAppendBatchIds;
        latest.paperVersion = batch.paperVersion;
        latest.appendHistory = nextHistory;
        latest.scoreDirty = true;
        latest.statusDirty = true;
        changed = true;
        affected++;
        if (asSupplement) supplemented++;
    }
    return { changed, affected, supplemented, skippedForced, skippedLocked };
}

/** Read one contest's score history in batches. Replay needs scores and times, never answer bodies or source code. */
export async function loadReplayRounds(domainId: string, tid: ObjectId): Promise<Map<string, ReplayRound[]>> {
    const docs = await rounds.find({ domainId, tid }).sort({ roundNo: 1 }).toArray();
    const byRound = new Map<string, ReplayRound>();
    const byParticipant = new Map<string, ReplayRound[]>();
    for (const round of docs) {
        const history: ReplayRound = { round, attempts: [], answers: [] };
        byRound.set(round._id.toHexString(), history);
        const participant = byParticipant.get(round.participantKey) ?? [];
        participant.push(history);
        byParticipant.set(round.participantKey, participant);
    }
    const ids = docs.filter((round) => !round.legacy?.scoreLocked).map((round) => round._id);
    if (!ids.length) return byParticipant;
    const filter = { domainId, roundId: { $in: ids } };
    const [records, saved, changes] = await Promise.all([
        record.coll.find({ domainId, setRoundId: { $in: ids } }, { projection: {
            _id: 1, setRoundId: 1, pid: 1, status: 1, score: 1, judgeMaxScore: 1, subtasks: 1, judgeAt: 1, setAcceptedAt: 1, setLegacyAcmOrder: 1, setAnswerVersion: 1,
        } }).toArray(),
        answers.find(filter, { projection: { roundId: 1, pid: 1, version: 1, rawScore: 1, judgeMaxScore: 1, acceptedAt: 1, status: 1, rid: 1 } }).toArray(),
        operations.find({ ...filter, tid, state: 'complete' }, { projection: { roundId: 1,
            'planned.changed.pid': 1, 'planned.changed.version': 1, 'planned.changed.rawScore': 1, 'planned.changed.judgeMaxScore': 1,
            'planned.changed.acceptedAt': 1, 'planned.changed.status': 1, 'planned.changed.rid': 1 } }).toArray(),
    ]);
    const roundRecords = new Map<string, typeof records>();
    for (const row of records) {
        const id = row.setRoundId!.toHexString();
        if (!roundRecords.has(id)) roundRecords.set(id, []);
        roundRecords.get(id)!.push(row);
    }
    // Migrated answers can predate the operation journal. Keep their proven version alongside later saves.
    for (const answer of saved) byRound.get(answer.roundId.toHexString())!.answers.push(answer);
    for (const operation of changes) byRound.get(operation.roundId.toHexString())!.answers.push(...operation.planned.changed);
    for (const [id, history] of byRound) {
        const rows = roundRecords.get(id) ?? [];
        history.attempts = judgedSetAttempts(rows);
        history.answers = answersWithManualGrades(history.answers, rows);
    }
    return byParticipant;
}

function deny(code: string): never {
    throw setValidationError('round', setRoundMessage(code));
}

export { participantKey };

export function scoringRoundPapers(domainId: string, tid: ObjectId, ids: ObjectId[]) {
    return rounds.find({ domainId, tid, _id: { $in: ids } })
        .project<Pick<RoundDoc, '_id' | 'participantKey' | 'paperPids' | 'issuedWithPaperPoints'>>({ participantKey: 1, paperPids: 1, issuedWithPaperPoints: 1 }).toArray();
}

export async function listRounds(domainId: string, tid: ObjectId | ObjectId[], key: string): Promise<RoundDoc[]> {
    return rounds.find({ domainId, tid: Array.isArray(tid) ? { $in: tid } : tid, participantKey: key }).sort({ roundNo: 1 }).toArray();
}

const CONTROL_STATUS_ROUND_PROJECTION = {
    _id: 1,
    roundNo: 1,
    state: 1,
    startedAt: 1,
    closedAt: 1,
    baseDeadlineAt: 1,
    effectiveDeadlineAt: 1,
    closeReason: 1,
    supplementPids: 1,
    paperVersion: 1,
    appliedBatchIds: 1,
    'appendHistory.order': 1,
    'legacy.scoreLocked': 1,
    passed: 1,
    judgePending: 1,
} as const;

/** Minimal read-only round query for the high-frequency student control-status poll path (CORE-09). */
export async function listRoundsForControlStatus(domainId: string, tid: ObjectId, key: string): Promise<RoundDoc[]> {
    return rounds.find(
        { domainId, tid, participantKey: key },
        { projection: CONTROL_STATUS_ROUND_PROJECTION },
    ).sort({ roundNo: 1 }).toArray();
}

/** Count a formal save or code submission even while its judge result is pending. */
export async function listSubmittedPids(domainId: string, ids: ObjectId[]): Promise<Map<string, Set<number>>> {
    const byRound = new Map<string, Set<number>>();
    if (!ids.length) return byRound;
    const [saved, submitted] = await Promise.all([
        answers.find({ domainId, roundId: { $in: ids } }).project<{ roundId: ObjectId; pid: number }>({ _id: 0, roundId: 1, pid: 1 }).toArray(),
        record.coll.aggregate<{ _id: { roundId: ObjectId; pid: number } }>([
            { $match: { domainId, setRoundId: { $in: ids } } },
            { $group: { _id: { roundId: '$setRoundId', pid: '$pid' } } },
        ]).toArray(),
    ]);
    for (const { roundId, pid } of [...saved, ...submitted.map((row) => row._id)]) {
        const id = roundId.toHexString();
        const pids = byRound.get(id) ?? new Set<number>();
        pids.add(pid);
        byRound.set(id, pids);
    }
    return byRound;
}

function operationScope(operation: Pick<AnswerOperationDoc, 'domainId' | 'tid' | 'roundId' | 'participantKey' | 'operationId'>) {
    return { domainId: operation.domainId, tid: operation.tid, roundId: operation.roundId,
        participantKey: operation.participantKey, operationId: operation.operationId };
}

function saveFingerprint(input: Pick<OfficialSaveRequest, 'kind' | 'items'>): string {
    return createHash('sha256').update(stableAnswerBody({ kind: input.kind,
        items: input.items.map(({ pid, body, baseVersion }) => ({ pid, body, baseVersion })) })).digest('hex');
}

/** Call under the participant boundary after a save fails; inspect only this exact request's acceptance metadata. */
export async function wasOfficialSaveAccepted(input: OfficialSaveRequest): Promise<boolean> {
    const operation = await operations.findOne({ domainId: input.domainId, tid: input.tid, roundId: input.roundId,
        participantKey: participantKey(input.uid, input.contestTeamId), operationId: input.operationId,
        kind: input.kind, fingerprint: saveFingerprint(input) }, { projection: { _id: 0, state: 1 } });
    if (!operation) return false;
    if (operation.state !== 'pending' && operation.state !== 'complete') throw new TypeError('set_answer_operation_invalid');
    return true;
}

/** Resume only an already accepted exact request. This never reads browser drafts. */
async function finishOperation(operation: AnswerOperationDoc): Promise<OfficialSaveResult> {
    if (operation.state === 'complete') return operation.result;
    await markRoundScoreDirty(operation.domainId, operation.tid, operation.roundId);
    for (const answer of operation.planned.changed) {
        if (operation.kind === 'subjective') {
            if (!answer.rid) throw new Error('set_answer_record_missing');
            await record.ensureManualSetAnswerRecord({ domainId: operation.domainId, tid: operation.tid,
                roundId: operation.roundId, uid: operation.uid, contestTeamId: operation.contestTeamId,
                pid: answer.pid, answerVersion: answer.version, operationId: operation.operationId,
                rid: new ObjectId(answer.rid), acceptedAt: answer.acceptedAt, body: answer.body });
        }
        const filter = { domainId: operation.domainId, roundId: operation.roundId, pid: answer.pid };
        const current = await answers.findOne(filter);
        if (current?.operationId === operation.operationId && current.version === answer.version
            && stableAnswerBody(current.body) === stableAnswerBody(answer.body)) continue;
        if ((current?.version ?? 0) !== answer.version - 1) deny('set_round_conflict');
        if (current) {
            const update = answer.judgeMaxScore === undefined
                ? { $set: answer, $unset: { judgeMaxScore: '' as const } }
                : { $set: answer };
            const written = await answers.updateOne({ ...filter, version: current.version }, update);
            if (written.matchedCount !== 1) deny('set_round_conflict');
        } else {
            try {
                await answers.insertOne({ ...answer, domainId: operation.domainId, roundId: operation.roundId });
            } catch (error) {
                if ((error as { code?: number }).code === 11000) deny('set_round_conflict');
                throw error;
            }
        }
    }
    const complete = await operations.updateOne({ ...operationScope(operation), state: 'pending' }, { $set: { state: 'complete' } });
    if (complete.matchedCount !== 1) deny('set_round_conflict');
    return operation.result;
}

async function finishPending(round: RoundDoc): Promise<boolean> {
    const pending = await operations.find({ domainId: round.domainId, tid: round.tid, roundId: round._id,
        participantKey: round.participantKey, state: 'pending' }).sort({ acceptedAt: 1 }).toArray();
    for (const operation of pending) await finishOperation(operation);
    return pending.length > 0;
}

function closeFeedbackLatch(settings: SetSettings, existing?: Partial<FeedbackOpenedFacts>): Partial<FeedbackOpenedFacts> | undefined {
    const { objective, code, gradesReleased } = settings.feedback;
    const objectiveNew = objective.reveal !== 'none'
        && (objective.when === 'after_round' || (objective.when === 'after_release' && gradesReleased));
    const codeNew = code.reveal !== 'none'
        && (code.when === 'after_round' || (code.when === 'after_release' && gradesReleased));
    if (!objectiveNew && !codeNew && !existing) return undefined;
    return {
        ...(existing ?? {}),
        ...(objectiveNew ? { objectiveNewFeedbackOpened: true } : {}),
        ...(codeNew ? { codeNewFeedbackOpened: true } : {}),
    };
}

async function settleInside(domainId: string, tid: ObjectId, key: string, settings: SetSettings, endAt: Date, now: Date) {
    const existing = await listRounds(domainId, tid, key);
    let changed = false;
    for (const round of existing) {
        if (await finishPending(round)) {
            round.scoreDirty = true;
            changed = true;
        }
        if (round.state !== 'open') continue;
        const deadline = roundEffectiveEnd(settings, endAt, round);
        if (now < deadline) continue;
        const latchedFeedback = closeFeedbackLatch(settings, round.feedbackOpenedFacts);
        const result = await rounds.updateOne({ domainId, tid, _id: round._id, state: 'open' },
            {
                $set: {
                    state: 'closed',
                    closedAt: deadline,
                    closeReason: 'timeout',
                    statusDirty: true,
                    ...(latchedFeedback ? { feedbackOpenedFacts: latchedFeedback } : {}),
                },
                $unset: { openSlot: '', supplementPids: '' },
            });
        if (result.matchedCount !== 1) deny('set_round_conflict');
        round.state = 'closed';
        round.closedAt = deadline;
        round.closeReason = 'timeout';
        if (latchedFeedback) round.feedbackOpenedFacts = latchedFeedback;
        round.statusDirty = true;
        delete round.openSlot;
        delete round.supplementPids;
        changed = true;
        logger.info('problem set round expired domain=%s tid=%s key=%s round=%d', domainId, tid.toHexString(), key, round.roundNo);
    }
    return { existing, changed };
}

/** Read the settings, settle pending work and select the result under the same participant boundary. */
export async function settleParticipant(domainId: string, tid: ObjectId, uid: number,
    { contestTeamId, now = new Date(), requirePublished = false }: { contestTeamId?: ObjectId | null; now?: Date; requirePublished?: boolean } = {}) {
    const key = participantKey(uid, contestTeamId);
    return withSetParticipantBoundary(domainId, tid, key, async () => {
        const tdoc = await contest.get(domainId, tid);
        const config = readStoredSetConfig(tdoc);
        if (requirePublished && config.publication !== 'published') throw new ValidationError('contest', null, localizedErrorText`请先发布题目集。`);
        const { existing, changed: expiredChanged } = await settleInside(domainId, tid, key, config.settings, tdoc.endAt, now);
        const synced = await syncMidExamBatchesForParticipantInside(domainId, tid, key, tdoc, existing, now);
        const changed = expiredChanged || synced.changed;
        const refresh = existing.filter((round) => !round.legacy?.scoreLocked
            && (round.scoreDirty || round.scoreRevision !== config.revision));
        await refreshScores(domainId, tdoc.score, config, refresh, tdoc.setPoints);
        const chosen = selectRound(config.settings, existing);
        const projection = setParticipantProjection(chosen, config.revision);
        if (changed || refresh.length || existing.some((round) => round.statusDirty)) {
            await contest.persistSetParticipantStatus(domainId, tid, uid, contestTeamId, projection);
            for (const round of existing) round.statusDirty = false;
        }
        return { tdoc, config, rounds: existing, chosen, projection };
    });
}

export async function settleParticipantRounds(domainId: string, tid: ObjectId, uid: number, contestTeamId?: ObjectId | null, now = new Date()) {
    return (await settleParticipant(domainId, tid, uid, { contestTeamId, now })).rounds;
}

/**
 * Settle natural timeout and apply any unapplied mid-exam fixed-problem batches for one
 * participant key under `withSetParticipantBoundary`. Preserves contest -> participant lock order.
 */
export async function settleAndSyncMidExamBatchForParticipant(
    domainId: string,
    tid: ObjectId,
    key: string,
    tdoc: Tdoc,
    now: Date,
    preloadedBatches?: readonly MidExamAppendBatchDoc[],
): Promise<MidExamBatchSyncStats> {
    const config = readStoredSetConfig(tdoc);
    const sync = () => withSetParticipantBoundary(domainId, tid, key, async () => {
        const { existing } = await settleInside(domainId, tid, key, config.settings, tdoc.endAt, now);
        const stats = await syncMidExamBatchesForParticipantInside(domainId, tid, key, tdoc, existing, now, preloadedBatches);
        const latest = findLatestOpenedRound(existing);
        if (tdoc.vigilEnabled && latest && isActiveSupplementRound(latest, config.settings, tdoc.endAt, now) && latest.finishOperationId) {
            const addition = latest.appendHistory?.findLast((item) => item.asSupplement);
            const batches = preloadedBatches ?? await listMidExamAppendBatches(domainId, tid, tdoc);
            const batch = batches.find((item) => item.batchId === addition?.batchId);
            if (!batch) throw new Error('supplement_batch_missing');
            const uid = key.startsWith('t:')
                ? (await (require('./contest-team') as typeof import('./contest-team')).getTeam(domainId, tid, new ObjectId(key.slice(2))))?.captainUid
                : Number(key.slice(2));
            if (!uid || !Number.isSafeInteger(uid) || uid < 1) throw new Error('supplement_participant_missing');
            await releaseSupplement(db, latest, batch, uid);
        }
        return stats;
    });
    return key.startsWith('t:') ? withContestTeamReadBoundary(domainId, tid, sync) : sync();
}

/** Clear only after the selected projection has reached its persistent participant status. */
export async function acknowledgeParticipantStatus(domainId: string, tid: ObjectId, uid: number,
    contestTeamId?: ObjectId | null): Promise<void> {
    const key = participantKey(uid, contestTeamId);
    await withSetParticipantBoundary(domainId, tid, key, async () => {
        const dirty = await rounds.find({ domainId, tid, participantKey: key, statusDirty: true }).toArray();
        for (const round of dirty) {
            const result = await rounds.updateOne({ domainId, tid, _id: round._id, statusDirty: true }, { $set: { statusDirty: false } });
            if (result.matchedCount !== 1) deny('set_round_conflict');
        }
    });
}

/** Mark before changing accepted facts so an interrupted projection can be repaired on the next read. */
export async function markRoundScoreDirty(domainId: string, tid: ObjectId, roundId: ObjectId): Promise<void> {
    const round = await rounds.findOne({ domainId, tid, _id: roundId });
    if (!round) deny('set_round_problem');
    if (round.legacy?.scoreLocked) throw new Error('set_round_legacy_score_locked');
    await withSetParticipantBoundary(domainId, tid, round.participantKey, async () => {
        const current = await rounds.findOne({ domainId, tid, _id: roundId });
        if (!current) deny('set_round_conflict');
        if (current.legacy?.scoreLocked) throw new Error('set_round_legacy_score_locked');
        const result = await rounds.updateOne({ domainId, tid, _id: roundId }, { $set: { scoreDirty: true } });
        if (result.matchedCount !== 1) deny('set_round_conflict');
    });
}

/** Read the current paper without settling scores during an authorization or scoreboard projection. */
export async function readParticipantPaper(domainId: string, tid: ObjectId, uid: number, contestTeamId?: ObjectId | null): Promise<number[] | null> {
    const existing = await listRounds(domainId, tid, participantKey(uid, contestTeamId));
    const round = existing.find((value) => value.state === 'open') ?? existing.at(-1);
    return round ? [...round.paperPids] : null;
}

export async function readParticipantRound(domainId: string, tid: ObjectId, uid: number, contestTeamId?: ObjectId | null, roundId?: ObjectId): Promise<RoundDoc | null> {
    const existing = await settleParticipantRounds(domainId, tid, uid, contestTeamId);
    if (roundId) return existing.find((round) => round._id.equals(roundId)) ?? null;
    return existing.find((round) => round.state === 'open') ?? existing[existing.length - 1] ?? null;
}

export async function getOfficialAnswers(domainId: string, round: RoundDoc): Promise<OfficialAnswer[]> {
    if (round.domainId !== domainId) deny('set_round_problem');
    return answers.find({ domainId, roundId: round._id }).toArray();
}

export async function openOrResumeRound(input: {
    domainId: string; tid: ObjectId; uid: number; contestTeamId?: ObjectId | null;
    settings: SetSettings; beginAt: Date; endAt: Date; clock?: () => Date; issuedWithPaperPoints?: true;
    expectedControlVersion?: number;
    poolPids: number[]; poolKinds: ReadonlyMap<number, ProblemKind>; randomInt: (maxExclusive: number) => number;
}): Promise<RoundDoc> {
    const key = participantKey(input.uid, input.contestTeamId);
    return withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
        const clock = input.clock ?? (() => new Date());
        const { rounds: existing, tdoc } = await settleParticipant(input.domainId, input.tid, input.uid, {
            contestTeamId: input.contestTeamId, now: clock(),
        });
        if (!input.contestTeamId) {
            const examControl = require('./exam-control') as typeof import('./exam-control');
            const hasOpen = existing.some((round) => round.state === 'open');
            await examControl.assertParticipantCanOpenRound(input.domainId, input.tid, input.uid, {
                expectedControlVersion: input.expectedControlVersion,
                resumingExistingOpenRound: hasOpen,
            });
        }
        const opened = existing.find((round) => round.state === 'open');
        const expected = opened
            ? { roundId: opened._id.toHexString(), roundNo: opened.roundNo }
            : { roundId: null, roundNo: (existing.at(-1)?.roundNo ?? 0) + 1 };
        const verify = () => requireReady(input.domainId, input.tid.toHexString(), input.uid, expected, input.expectedControlVersion);
        await verify();
        const activeBatches = (await listMidExamAppendBatches(input.domainId, input.tid, tdoc as { midExamAppendCount?: number }))
            .filter((batch) => isMidExamBatchCommittedToContest(batch, tdoc));
        const appendedPids = appendedFixedPidsFromBatches(activeBatches, input.poolPids);
        const appendedSet = new Set(appendedPids);
        const drawPoolPids = appendedPids.length
            ? input.poolPids.filter((pid) => !appendedSet.has(pid))
            : input.poolPids;
        let decision: ReturnType<typeof planRoundStart>;
        try {
            decision = planRoundStart(input.settings, { beginAt: input.beginAt, endAt: input.endAt, now: clock() }, existing,
                drawPoolPids, input.poolKinds, input.randomInt);
        } catch (error) {
            if (!(error instanceof SetDrawShortageError)) throw error;
            logger.warn('problem set draw rejected domain=%s tid=%s key=%s issued=%d shortages=%o',
                input.domainId, input.tid.toHexString(), key, existing.length, error.shortages);
            const missing = error.shortages.reduce((sum, pool) => sum + pool.missing, 0);
            throw new ValidationError('draw', null, localizedErrorText`本轮抽题还缺 ${missing} 道题，请联系老师补充题池。`);
        }
        if (decision.action === 'deny') deny(decision.code);
        const confirmEntry = () => {
            const now = clock();
            const entry = planRoundEntry(input.settings, { beginAt: input.beginAt, endAt: input.endAt, now }, existing);
            if (entry.action === 'deny') deny(entry.code);
            if (entry.action !== decision.action || entry.roundNo !== decision.roundNo) deny('set_round_conflict');
            return now;
        };
        if (decision.action === 'resume') {
            const open = existing.find((round) => round.roundNo === decision.roundNo);
            if (!open) deny('set_round_closed');
            const remember = await verify();
            confirmEntry();
            if (remember) await remember({ roundId: open._id.toHexString(), roundNo: open.roundNo });
            return open;
        }
        const finalPaperPids = appendedPids.length
            ? [...decision.paperPids, ...appendedPids.filter((pid) => !decision.paperPids.includes(pid))]
            : decision.paperPids;
        const latestBatch = activeBatches.at(-1);
        const issuedStatements = !input.contestTeamId && input.settings.codePolicy !== 'acm'
            ? await captureIssuedStatements(tdoc, finalPaperPids) : undefined;
        const remember = await verify();
        const startedAt = confirmEntry();
        const doc: RoundDoc = {
            _id: new ObjectId(), domainId: input.domainId, tid: input.tid, participantKey: key,
            roundNo: decision.roundNo, state: 'open', startedAt, closedAt: null,
            baseDeadlineAt: roundPersonalEnd(input.settings, input.endAt, startedAt),
            ...(issuedStatements && { issuedStatements }),
            ...(input.issuedWithPaperPoints ? { issuedWithPaperPoints: true } : {}),
            ...(activeBatches.length ? { appliedBatchIds: activeBatches.map((b) => b.batchId) } : {}),
            ...(latestBatch ? { paperVersion: latestBatch.paperVersion } : {}),
            paperPids: finalPaperPids, total: 0, passed: false, detail: {}, accept: 0, penaltySeconds: 0, openSlot: key, scoreDirty: true,
        };
        await rounds.insertOne(doc);
        if (remember) await remember({ roundId: doc._id.toHexString(), roundNo: doc.roundNo });
        if (existing.some((prior) => Array.isArray(prior.supplementPids) && prior.supplementPids.length > 0)) {
            await rounds.updateMany(
                { domainId: input.domainId, tid: input.tid, participantKey: key, _id: { $ne: doc._id }, supplementPids: { $exists: true } },
                { $unset: { supplementPids: '' } },
            );
        }
        logger.info('problem set round opened domain=%s tid=%s key=%s round=%d problems=%d', input.domainId, input.tid.toHexString(), key, doc.roundNo, doc.paperPids.length);
        return doc;
    });
}

export async function saveOfficialKind(input: OfficialSaveRequest & {
    round: RoundDoc;
    settings: SetSettings; operationId: string; now: Date; finalEnd: Date;
}): Promise<OfficialSaveResult> {
    if (!input.operationId || !input.roundId.equals(input.round._id) || input.round.domainId !== input.domainId
        || !input.round.tid.equals(input.tid)) deny('set_round_conflict');
    const key = input.round.participantKey;
    if (key !== participantKey(input.uid, input.contestTeamId)) deny('set_round_conflict');
    const scope = { domainId: input.domainId, tid: input.tid, roundId: input.roundId,
        participantKey: key, operationId: input.operationId };
    const fingerprint = saveFingerprint(input);
    return withSetParticipantBoundary(input.domainId, input.tid, key, async () => {
        const stored = await operations.findOne({ domainId: input.domainId, operationId: input.operationId });
        if (stored) {
            if (!stored.tid.equals(input.tid) || !stored.roundId.equals(input.roundId) || stored.participantKey !== key
                || stored.kind !== input.kind || stored.fingerprint !== fingerprint) deny('set_round_conflict');
            return finishOperation(stored);
        }
        let round = await rounds.findOne({ _id: input.roundId, domainId: input.domainId, tid: input.tid, participantKey: key });
        if (!round) deny('set_round_closed');
        if (round.legacy?.scoreLocked) throw new Error('set_round_legacy_score_locked');
        const tdoc = await contest.get(input.domainId, input.tid);
        const config = readStoredSetConfig(tdoc);
        if (config.publication !== 'published') deny('set_round_closed');
        const rawAppendCount = (tdoc as { midExamAppendCount?: unknown }).midExamAppendCount;
        if (typeof rawAppendCount === 'number' && rawAppendCount > 0) {
            const existing = await listRounds(input.domainId, input.tid, key);
            const synced = await syncMidExamBatchesForParticipantInside(input.domainId, input.tid, key, tdoc, existing, input.now);
            if (synced.changed) {
                round = await rounds.findOne({ _id: input.roundId, domainId: input.domainId, tid: input.tid, participantKey: key });
                if (!round) deny('set_round_closed');
            }
        }
        const finalEnd = tdoc.endAt;
        const deadline = roundEffectiveEnd(config.settings, finalEnd, round);
        let supplementPids: readonly number[] | undefined;
        if (round.state !== 'open') {
            if (round.state === 'closed' && Array.isArray(round.supplementPids) && round.supplementPids.length > 0) {
                const reason = resolveRoundCloseReason(round.closeReason);
                if (reason === 'admin_force_hand_in') {
                    const { ExamControlActionError } = require('./exam-control') as typeof import('./exam-control');
                    throw new ExamControlActionError('exam_control_force_hand_in_irreversible');
                }
                if (reason !== 'student_hand_in') deny('set_round_closed');
            }
            if (!isActiveSupplementRound(round, config.settings, finalEnd, input.now)) deny('set_round_closed');
            supplementPids = round.supplementPids!;
        }
        await finishPending(round);
        if (input.contestTeamId) {
            await requireReady(input.domainId, input.tid.toHexString(), input.uid,
                { roundId: round._id.toHexString(), roundNo: round.roundNo }, input.expectedControlVersion);
        }
        if (!input.contestTeamId) {
            const examControl = require('./exam-control') as typeof import('./exam-control');
            await examControl.assertParticipantCanWrite(input.domainId, input.tid, input.uid, {
                roundState: round.state,
                closeReason: round.closeReason,
                now: input.now,
                effectiveDeadline: deadline,
                expectedControlVersion: input.expectedControlVersion,
                ...(supplementPids ? { supplementPids } : {}),
            });
        } else if (input.now >= deadline) {
            deny('set_round_closed');
        }
        if (!input.items.length || new Set(input.items.map((item) => item.pid)).size !== input.items.length) deny('set_round_problem');
        for (const item of input.items) {
            if (tdoc.setPoints?.[item.pid]?.excluded) throw new ValidationError('pid', null, localizedErrorText`这道题已从本卷剔除。`);
            if (!round.paperPids.includes(item.pid) || !Number.isSafeInteger(item.baseVersion) || item.baseVersion < 0) deny('set_round_problem');
        }
        if (supplementPids) {
            // A66: Mixed batch containing any original locked PID MUST reject atomically before any lock or write.
            const allowedSet = new Set(supplementPids);
            for (const item of input.items) {
                if (!allowedSet.has(item.pid)) {
                    const { ExamControlActionError } = require('./exam-control') as typeof import('./exam-control');
                    throw new ExamControlActionError('exam_control_original_problem_locked');
                }
            }
        }
        let pdict: ProblemDict;
        try {
            pdict = await ProblemModel.getList(
                input.domainId,
                input.items.map((item) => item.pid),
                true,
                true,
                ['docId', 'problemKind', 'config'],
                true,
            );
        } catch (error) {
            if (error instanceof ProblemNotFoundError) deny('set_round_problem');
            throw error;
        }
        for (const item of input.items) {
            const pdoc = pdict[item.pid];
            if (!pdoc) deny('set_round_problem');
            const fact = setProblemFact({ ...pdoc, config: parseProblemConfigObject(pdoc) });
            // getList's config has been through parseConfig, which removes objective answers
            // and private templates. Kind and stripped-surface prechecks reject bad saves
            // before claiming any structure lock; grading still uses the canonical document.
            if (fact.kind !== input.kind || fact.judged) deny('set_round_problem');
            validateSetAnswerPrecheck(pdoc, item.body);
        }
        const current = await getOfficialAnswers(input.domainId, round);
        const planned = planOfficialSave({ operationId: input.operationId, now: input.now, deadline,
            paperPids: round.paperPids, current, items: input.items.map((item) => ({ ...item, rawScore: 0 })) });
        if ('code' in planned) deny(planned.code);
        for (const answer of planned.changed) {
            const canonical = await ProblemModel.claimStructureLockForSubmission(input.domainId, answer.pid, true, input.uid);
            const fact = setProblemFact({ ...canonical, config: parseProblemConfigObject(canonical) });
            if (fact.kind !== input.kind || fact.judged) deny('set_round_problem');
            const grade = gradeSetAnswer(canonical, answer.body);
            answer.rawScore = grade.rawScore;
            answer.status = grade.status;
            answer.judgeResult = grade.judgeResult;
            if (grade.judgeMaxScore !== undefined && grade.judgeMaxScore > 0) answer.judgeMaxScore = grade.judgeMaxScore;
            else delete answer.judgeMaxScore;
        }
        if (input.kind === 'subjective') {
            for (const answer of planned.changed) {
                answer.rid = new ObjectId().toHexString();
                answer.status = STATUS.STATUS_WAITING;
                answer.rawScore = 0;
            }
        }
        const versions = Object.fromEntries(current.filter((answer) => planned.unchanged.includes(answer.pid)).map((answer) => [answer.pid, answer.version]));
        for (const answer of planned.changed) versions[answer.pid] = answer.version;
        const result = { changed: planned.changed.map((answer) => answer.pid), unchanged: planned.unchanged, versions };
        await markRoundScoreDirty(input.domainId, input.tid, round._id);
        const acceptedAt = new Date(Math.max(Date.now(), input.now.getTime()));
        if (acceptedAt >= deadline) deny('set_round_closed');
        for (const answer of planned.changed) answer.acceptedAt = acceptedAt;
        const operation: AnswerOperationDoc = { ...scope, kind: input.kind, fingerprint,
            uid: input.uid, contestTeamId: input.contestTeamId,
            acceptedAt, state: 'pending', planned, result };
        await operations.insertOne(operation);
        try {
            await finishOperation(operation);
        } catch (error) {
            logger.error('problem set kind save incomplete domain=%s tid=%s round=%s operation=%s error=%s',
                input.domainId, input.tid.toHexString(), round._id.toHexString(), input.operationId,
                error instanceof Error ? error.message : String(error));
            throw error;
        }
        logger.info('problem set kind saved domain=%s tid=%s round=%s changed=%d unchanged=%d', input.domainId, input.tid.toHexString(), round._id.toHexString(), result.changed.length, result.unchanged.length);
        return result;
    });
}

/** A grade for an older manual Record stays historical and never changes a later saved answer. */
export async function applyManualAnswerGrade(domainId: string, tid: ObjectId, roundId: ObjectId,
    pid: number, rid: ObjectId, version: number, rawScore: number, status: number): Promise<boolean> {
    const round = await rounds.findOne({ domainId, tid, _id: roundId });
    if (!round) deny('set_round_problem');
    if (!Number.isFinite(rawScore) || rawScore < 0 || rawScore > 100 || !Number.isInteger(status)
        || !Number.isSafeInteger(version) || version < 1) throw new TypeError('set_answer_grade_invalid');
    return withSetParticipantBoundary(domainId, tid, round.participantKey, async () => {
        await markRoundScoreDirty(domainId, tid, roundId);
        const changed = await answers.updateOne({ domainId, roundId, pid, rid: rid.toHexString(), version },
            { $set: { rawScore, status } });
        logger.info('problem set manual grade domain=%s tid=%s round=%s pid=%d version=%d current=%s',
            domainId, tid.toHexString(), roundId.toHexString(), pid, version, String(changed.matchedCount === 1));
        return changed.matchedCount === 1;
    });
}

export async function handInRound(
    round: RoundDoc,
    settings: SetSettings,
    now: Date,
    finalEnd: Date,
    options: {
        closeReason?: Extract<RoundCloseReason, 'timeout' | 'student_hand_in' | 'admin_force_hand_in'>;
        expectedControlVersion?: number;
        bypassControlChecks?: boolean;
        finishOperationId?: string;
    } = {},
): Promise<void> {
    return withSetParticipantBoundary(round.domainId, round.tid, round.participantKey, async () => {
        const current = await rounds.findOne({ domainId: round.domainId, tid: round.tid, _id: round._id, participantKey: round.participantKey });
        if (!current) deny('set_round_closed');
        const deadline = roundEffectiveEnd(settings, finalEnd, current);
        const requestedReason = options.closeReason ?? 'student_hand_in';
        const proof = options.finishOperationId ? { finishOperationId: options.finishOperationId } : {};
        if (current.state === 'closed') {
            if (!Array.isArray(current.supplementPids) || current.supplementPids.length === 0) return;
            const currentReason = resolveRoundCloseReason(current.closeReason);
            if (requestedReason === 'admin_force_hand_in') {
                await finishPending(current);
                const updated = await rounds.updateOne(
                    { _id: current._id, state: 'closed' },
                    { $unset: { supplementPids: '' }, $set: { closeReason: 'admin_force_hand_in', statusDirty: true, scoreDirty: true } },
                );
                if (updated.matchedCount !== 1) deny('set_round_conflict');
                logger.info('problem set supplement force-closed domain=%s tid=%s round=%s',
                    round.domainId, round.tid.toHexString(), round._id.toHexString());
                return;
            }
            if (currentReason === 'admin_force_hand_in') {
                if (!options.bypassControlChecks) {
                    const { ExamControlActionError } = require('./exam-control') as typeof import('./exam-control');
                    throw new ExamControlActionError('exam_control_force_hand_in_irreversible');
                }
                return;
            }
            if (currentReason !== 'student_hand_in') return;
            if (
                requestedReason === 'student_hand_in'
                && !options.bypassControlChecks
                && current.participantKey.startsWith('u:')
            ) {
                const uid = Number(current.participantKey.slice(2));
                if (Number.isSafeInteger(uid) && uid > 0) {
                    const examControl = require('./exam-control') as typeof import('./exam-control');
                    await examControl.assertParticipantCanWrite(round.domainId, round.tid, uid, {
                        roundState: 'closed',
                        closeReason: current.closeReason,
                        now,
                        effectiveDeadline: deadline,
                        expectedControlVersion: options.expectedControlVersion,
                        supplementPids: current.supplementPids,
                    });
                }
            }
            await finishPending(current);
            const updated = await rounds.updateOne(
                { _id: current._id, state: 'closed' },
                { $unset: { supplementPids: '' }, $set: { statusDirty: true, scoreDirty: true, ...proof } },
            );
            if (updated.matchedCount !== 1) deny('set_round_conflict');
            logger.info('problem set supplement closed domain=%s tid=%s round=%s',
                round.domainId, round.tid.toHexString(), round._id.toHexString());
            return;
        }
        if (
            requestedReason === 'student_hand_in'
            && !options.bypassControlChecks
            && current.participantKey.startsWith('u:')
            && now.getTime() < deadline.getTime()
        ) {
            const uid = Number(current.participantKey.slice(2));
            if (Number.isSafeInteger(uid) && uid > 0) {
                const examControl = require('./exam-control') as typeof import('./exam-control');
                await examControl.assertParticipantCanWrite(round.domainId, round.tid, uid, {
                    roundState: current.state,
                    closeReason: current.closeReason,
                    now,
                    effectiveDeadline: deadline,
                    expectedControlVersion: options.expectedControlVersion,
                });
            }
        }
        const decision = planHandIn(settings, current.state, now, deadline);
        if (decision !== 'close') deny(decision);
        await finishPending(current);
        const closedAt = new Date(Math.min(now.getTime(), deadline.getTime()));
        const effectiveCloseReason: Extract<RoundCloseReason, 'timeout' | 'student_hand_in' | 'admin_force_hand_in'> =
            requestedReason === 'student_hand_in' && now.getTime() >= deadline.getTime() ? 'timeout' : requestedReason;
        const latchedFeedback = closeFeedbackLatch(settings, current.feedbackOpenedFacts);
        const updated = await rounds.updateOne({ _id: current._id, state: 'open' },
            {
                $set: {
                    state: 'closed',
                    closedAt,
                    closeReason: effectiveCloseReason,
                    ...proof,
                    statusDirty: true,
                    ...(latchedFeedback ? { feedbackOpenedFacts: latchedFeedback } : {}),
                },
                $unset: { openSlot: '', supplementPids: '' },
            });
        if (updated.matchedCount !== 1) deny('set_round_conflict');
        logger.info('problem set round closed domain=%s tid=%s round=%s reason=%s',
            round.domainId, round.tid.toHexString(), round._id.toHexString(), effectiveCloseReason);
    });
}

export async function findOpenRound(domainId: string, tid: ObjectId, uid: number, contestTeamId?: ObjectId | null): Promise<RoundDoc | null> {
    return (await settleParticipantRounds(domainId, tid, uid, contestTeamId)).find((round) => round.state === 'open') ?? null;
}

/** Binding is checked at the accepted submission time, separately from judge completion. */
export async function bindCodeSubmitToRound(
    domainId: string,
    tid: ObjectId,
    uid: number,
    pid: number,
    contestTeamId?: ObjectId | null,
    now = new Date(),
    legacyDraftAcceptedAt?: Date,
    options: { expectedControlVersion?: number; bypassPauseForAdminForce?: boolean } = {},
): Promise<{ roundId: ObjectId | null; acceptedAt: Date } | null> {
    const key = participantKey(uid, contestTeamId);
    return withSetParticipantBoundary(domainId, tid, key, async () => {
        const tdoc = await contest.get(domainId, tid);
        const config = storedSetConfigOrNull(tdoc);
        if (!config) {
            if (tdoc.rule !== 'homework' && tdoc.rule !== 'exam') return null;
            if (legacyDraftAcceptedAt !== undefined) {
                if (tdoc.rule !== 'exam' || !(legacyDraftAcceptedAt instanceof Date) || !Number.isFinite(+legacyDraftAcceptedAt)
                    || legacyDraftAcceptedAt > now) throw new ValidationError('draft');
                return { roundId: null, acceptedAt: legacyDraftAcceptedAt };
            }
            const acceptedAt = new Date(Math.max(Date.now(), now.getTime()));
            if (tdoc.rule === 'exam' && !contestTeamId && !options.bypassPauseForAdminForce) {
                const tsdoc = await contest.getStatus(domainId, tid, uid);
                const formalEnd = tdoc.legacyDeadline ? formalSetEnd(tdoc.legacyDeadline.late, tdoc.endAt) : tdoc.endAt;
                const deadline = examPaperPersonalEnd({ ...tdoc, endAt: formalEnd }, tsdoc);
                const examControl = require('./exam-control') as typeof import('./exam-control');
                await examControl.assertParticipantCanWrite(domainId, tid, uid, {
                    roundState: isExamPaperFinalized(tsdoc) ? 'closed' : 'open',
                    closeReason: examPaperCloseReason(tsdoc),
                    now: acceptedAt,
                    effectiveDeadline: deadline,
                    expectedControlVersion: options.expectedControlVersion,
                });
                return { roundId: null, acceptedAt };
            }
            if (tdoc.legacyDeadline && acceptedAt >= formalSetEnd(tdoc.legacyDeadline.late, tdoc.endAt)) deny('set_round_closed');
            return { roundId: null, acceptedAt };
        }
        if (config.publication !== 'published') deny('set_round_closed');
        if (isTeamBatchFinalizationPending(tdoc)) throw new ValidationError('round', null, localizedErrorText`队伍还没有定版，不能开始。`);
        const { existing } = await settleInside(domainId, tid, key, config.settings, tdoc.endAt, now);
        await syncMidExamBatchesForParticipantInside(domainId, tid, key, tdoc, existing, now);
        const open = existing.find((round) => round.state === 'open');
        const latest = open ?? findLatestOpenedRound(existing);
        let targetRound: RoundDoc | null = open ?? null;
        let supplementPids: readonly number[] | undefined;
        if (!targetRound && latest && latest.state === 'closed') {
            if (Array.isArray(latest.supplementPids) && latest.supplementPids.length > 0) {
                const reason = resolveRoundCloseReason(latest.closeReason);
                if (reason === 'admin_force_hand_in') {
                    const { ExamControlActionError } = require('./exam-control') as typeof import('./exam-control');
                    throw new ExamControlActionError('exam_control_force_hand_in_irreversible');
                }
                if (isActiveSupplementRound(latest, config.settings, tdoc.endAt, now)) {
                    targetRound = latest;
                    supplementPids = latest.supplementPids;
                }
            }
        }
        if (!targetRound) deny('set_round_not_open');
        if (tdoc.setPoints?.[pid]?.excluded) throw new ValidationError('pid', null, localizedErrorText`这道题已从本卷剔除。`);
        if (!targetRound.paperPids.includes(pid)) deny('set_round_problem');
        const deadline = roundEffectiveEnd(config.settings, tdoc.endAt, targetRound);
        if (contestTeamId && !options.bypassPauseForAdminForce) {
            await requireReady(domainId, tid.toHexString(), uid, { roundId: targetRound._id.toHexString(), roundNo: targetRound.roundNo });
        }
        if (!contestTeamId && !options.bypassPauseForAdminForce) {
            const examControl = require('./exam-control') as typeof import('./exam-control');
            await examControl.assertParticipantCanWrite(domainId, tid, uid, {
                roundState: targetRound.state,
                closeReason: targetRound.closeReason,
                now,
                effectiveDeadline: deadline,
                expectedControlVersion: options.expectedControlVersion,
                ...(supplementPids ? { supplementPids, targetPid: pid } : {}),
            });
        } else if (supplementPids && !supplementPids.includes(pid)) {
            const { ExamControlActionError } = require('./exam-control') as typeof import('./exam-control');
            throw new ExamControlActionError('exam_control_original_problem_locked');
        }
        if (now < targetRound.startedAt || now >= deadline) deny('set_round_closed');
        if (targetRound.legacy?.scoreLocked) throw new Error('set_round_legacy_score_locked');
        await markRoundScoreDirty(domainId, tid, targetRound._id);
        const acceptedAt = new Date(Math.max(Date.now(), now.getTime()));
        if (acceptedAt >= deadline) deny('set_round_closed');
        logger.info('problem set code submit bound domain=%s tid=%s uid=%d pid=%d round=%s supplement=%s',
            domainId, tid.toHexString(), uid, pid, targetRound._id.toHexString(), String(Boolean(supplementPids)));
        return { roundId: targetRound._id, acceptedAt };
    });
}

async function refreshScores(domainId: string, score: Record<number, number> | null | undefined,
    config: ReturnType<typeof readStoredSetConfig>, refresh: readonly RoundDoc[], points?: SetPaperPoints) {
    if (!refresh.length) return;
    const pids = [...new Set(refresh.flatMap((round) => round.paperPids))];
    const codePids = judgedProblemIds(await loadSetProblemFacts(ProblemModel, domainId, pids));
    const weights = new Map(pids.map((pid) => [pid, typeof score?.[pid] === 'number' ? score[pid] : 100]));
    const scores = await scoreParticipantRounds(domainId, refresh, config, { weights, codePids, points }, { answers, records: record.coll });
    for (const { round, changed, projection } of scores) {
        for (const answer of changed) {
            const result = await answers.updateOne({ domainId, roundId: round._id, pid: answer.pid, rid: answer.rid, version: answer.version },
                { $set: { rawScore: answer.rawScore, status: answer.status } });
            if (result.matchedCount !== 1) deny('set_round_conflict');
            logger.info('problem set manual grade recovered domain=%s tid=%s round=%s pid=%d version=%d',
                domainId, round.tid.toHexString(), round._id.toHexString(), answer.pid, answer.version);
        }
        await persistRoundScore(round, projection);
        Object.assign(round, projection);
    }
}

async function persistRoundScore(round: RoundDoc, update: ReturnType<typeof roundScoreProjection>) {
    const written = await rounds.updateOne({ domainId: round.domainId, tid: round.tid, _id: round._id }, { $set: update });
    if (written.matchedCount !== 1) deny('set_round_conflict');
}

export async function writeRoundScore(round: RoundDoc, settings: SetSettings, attempts: readonly CodeAttempt[],
    weights: ReadonlyMap<number, number>, codePids: ReadonlySet<number>, revision = round.scoreRevision ?? 0,
    judgePending = false, points?: SetPaperPoints): Promise<RoundDoc> {
    return withSetParticipantBoundary(round.domainId, round.tid, round.participantKey, async () => {
        if (round.legacy?.scoreLocked) throw new Error('set_round_legacy_score_locked');
        const rows = await getOfficialAnswers(round.domainId, round);
        const update = roundScoreProjection(round, { settings, revision }, { weights, codePids, points }, rows, attempts, judgePending);
        await persistRoundScore(round, update);
        return { ...round, ...update };
    });
}

/** Refresh the affected round before choosing a result; late judging stays attached to its original round. */
export async function projectParticipantStatus(
    domainId: string,
    tid: ObjectId,
    uid: number,
    contestTeamId?: ObjectId | null,
    changedRoundId?: ObjectId,
    now = new Date(),
): Promise<SetParticipantProjection> {
    const key = participantKey(uid, contestTeamId);
    return withSetParticipantBoundary(domainId, tid, key, async () => {
        const tdoc = await contest.get(domainId, tid);
        const config = readStoredSetConfig(tdoc);
        const { existing } = await settleInside(domainId, tid, key, config.settings, tdoc.endAt, now);
        if (changedRoundId && !existing.some((round) => round._id.equals(changedRoundId))) deny('set_round_problem');
        const refresh = existing.filter((round) => !round.legacy?.scoreLocked
            && (!changedRoundId || round._id.equals(changedRoundId) || round.scoreDirty || round.scoreRevision !== config.revision));
        if (changedRoundId && existing.some((round) => round._id.equals(changedRoundId) && round.legacy?.scoreLocked)) {
            throw new Error('set_round_legacy_score_locked');
        }
        await refreshScores(domainId, tdoc.score, config, refresh, tdoc.setPoints);
        const chosen = selectRound(config.settings, existing);
        const projection = setParticipantProjection(chosen, config.revision);
        logger.info('problem set score projected domain=%s tid=%s key=%s round=%s total=%s', domainId, tid.toHexString(), key,
            String(chosen?.roundNo ?? 'none'), String(projection.score));
        return projection;
    });
}

export async function chosenRound(domainId: string, tid: ObjectId, key: string, settings: SetSettings): Promise<RoundDoc | null> {
    return selectRound(settings, await listRounds(domainId, tid, key));
}

export interface SetScoreReadOptions {
    cutoff?: Date;
    visibility?: (round: RoundDoc, pid: number) => Pick<SetResultVisibility, 'score' | 'verdict'>;
}

export type SetParticipantScoreResult = SetParticipantProjection & {
    setRoundStartedAt: Date | null;
    problemStats: ParticipantProblemCounts;
};

interface LegacyStatusJournalDoc {
    _id: ObjectId;
    journal?: { pid: number; rid: ObjectId; status: number }[];
}

interface SetScoreFacts {
    metadata: Awaited<ReturnType<typeof loadPaperProblemFacts>>;
    codePids: Set<number>;
    weights: Map<number, number>;
}

interface PreparedScoreboardRound {
    viewRound: RoundDoc;
    originalClosedAt: Date | null;
    nextRound: RoundDoc | undefined;
    paperPids: number[];
    verdictPids: Set<number>;
    problemInclusions: { pid: number; countable: boolean; incomplete: boolean }[];
}

const SCOREBOARD_RECORD_PROJECTION = {
    _id: 1, setRoundId: 1, pid: 1, status: 1, score: 1, judgeMaxScore: 1, judgeAt: 1, setAcceptedAt: 1, setLegacyAcmOrder: 1, setAnswerVersion: 1, subtasks: 1,
} as const;

const SCOREBOARD_ANSWER_PROJECTION = {
    roundId: 1, pid: 1, version: 1, acceptedAt: 1, rawScore: 1, judgeMaxScore: 1, status: 1, rid: 1,
} as const;

const SCOREBOARD_OPERATION_PROJECTION = {
    roundId: 1, participantKey: 1,
    'planned.changed.pid': 1, 'planned.changed.version': 1, 'planned.changed.acceptedAt': 1,
    'planned.changed.rawScore': 1, 'planned.changed.judgeMaxScore': 1, 'planned.changed.status': 1, 'planned.changed.rid': 1,
} as const;

async function loadSetScoreFacts(tdoc: Tdoc): Promise<SetScoreFacts> {
    const metadata = await loadPaperProblemFacts(ProblemModel, tdoc.domainId, tdoc.pids);
    return {
        metadata,
        codePids: judgedProblemIds(metadata),
        weights: new Map(tdoc.pids.map((pid) => [pid, tdoc.score?.[pid] ?? 100])),
    };
}

function scoreboardParticipantScore(
    selected: RoundDoc | null, revision: number, problemStats: ParticipantProblemCounts,
): SetParticipantScoreResult {
    return { ...setParticipantProjection(selected, revision), setRoundStartedAt: selected?.startedAt ?? null, problemStats };
}

function prepareScoreboardRoundView(
    tdoc: Tdoc,
    config: ReturnType<typeof readStoredSetConfig>,
    facts: SetScoreFacts,
    round: RoundDoc,
    nextRound: RoundDoc | undefined,
    viewAt: Date,
    options: SetScoreReadOptions,
): PreparedScoreboardRound {
    const originalClosedAt = round.closedAt;
    const viewRound: RoundDoc = { ...round };
    if (config.settings.codePolicy !== 'acm') {
        const maxPoints = scoreboardRoundMaximum(tdoc, viewRound, (pid) => facts.metadata.get(pid)?.rawMax);
        if (maxPoints === undefined) delete viewRound.maxPoints;
        else viewRound.maxPoints = maxPoints;
    }
    if (viewRound.closedAt && viewRound.closedAt > viewAt) {
        viewRound.state = 'open';
        viewRound.closedAt = null;
    }
    const deadline = roundEffectiveEnd(config.settings, tdoc.endAt, viewRound);
    if (viewRound.state === 'open' && viewAt >= deadline) {
        viewRound.state = 'closed';
        viewRound.closedAt = deadline;
    }
    const verdictPids = new Set<number>();
    const problemInclusions: { pid: number; countable: boolean; incomplete: boolean }[] = [];
    const incomplete = (viewRound.legacy?.missingRounds ?? 0) > 0;
    const paperPids = viewRound.paperPids.filter((pid) => {
        if (!viewRound.legacy?.scoreLocked && tdoc.setPoints?.[pid]?.excluded) return false;
        const visibility = options.visibility?.(viewRound, pid);
        const scored = !visibility || visibility.score || (config.settings.codePolicy === 'acm' && visibility.verdict);
        const countable = scored && (!visibility || visibility.verdict);
        if (countable) verdictPids.add(pid);
        problemInclusions.push({ pid, countable, incomplete });
        return scored;
    });
    return { viewRound, originalClosedAt, nextRound, paperPids, verdictPids, problemInclusions };
}

function needsAnswerHistory(current: readonly ScoreAnswer[], cutoff: Date | undefined, verdictPids: ReadonlySet<number>): boolean {
    return current.some((answer) => answer.version > 1 && ((cutoff && answer.acceptedAt > cutoff) || (!answer.rid && verdictPids.has(answer.pid))));
}

function resolveAnswersAt(
    current: readonly ScoreAnswer[],
    history: readonly Pick<AnswerOperationDoc, 'planned'>[],
    records: readonly RecordDoc[],
    cutoff: Date | undefined,
    verdictPids: ReadonlySet<number>,
    counts: ParticipantProblemCounts,
): ScoreAnswer[] {
    const byPid = new Map<number, ScoreAnswer>(current.filter((answer) => !cutoff || answer.acceptedAt <= cutoff)
        .map((answer) => [answer.pid, answer]));
    const versions = new Set<string>();
    const visit = (answer: ScoreAnswer) => {
        if (!verdictPids.has(answer.pid) || answer.rid) return; // Record-backed saves were counted with the submissions.
        const key = `${answer.pid}:${answer.version}`;
        if (versions.has(key)) return;
        versions.add(key);
        countSetSubmission(counts, answer.pid, answer.status ?? (answer.rawScore >= effectiveJudgeMax(answer.judgeMaxScore, 100) ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER));
    };
    for (const answer of byPid.values()) visit(answer);
    for (const operation of history) {
        for (const answer of operation.planned.changed) {
            visit(answer);
            if (cutoff && (byPid.get(answer.pid)?.version ?? 0) < answer.version) byPid.set(answer.pid, answer);
        }
    }
    return answersWithManualGrades([...byPid.values()], records);
}

function legacyJournalLookupTarget(round: RoundDoc, closedAt: Date | null, pids: ReadonlySet<number>) {
    if (!pids.size) return null;
    const legacy = round.legacy!;
    if (legacy.missingRounds !== 0 || !closedAt || !(legacy.sourceStatusId instanceof ObjectId)) return null;
    return { team: round.participantKey.startsWith('t:'), sourceStatusId: legacy.sourceStatusId };
}

/** Apply counts from a locked migrated round's journal when available, or mark affected problems incomplete. */
function applyLockedHistory(
    round: RoundDoc,
    next: RoundDoc | undefined,
    closedAt: Date | null,
    cutoff: Date | undefined,
    pids: ReadonlySet<number>,
    source: Pick<LegacyStatusJournalDoc, 'journal'> | null | undefined,
    counts: ParticipantProblemCounts,
) {
    if (!pids.size) return;
    if (!closedAt || !source?.journal) {
        for (const pid of pids) includeRoundProblem(counts, pid, true, true);
        return;
    }
    const end = Math.min(+closedAt, cutoff ? +cutoff : Infinity);
    const nextSecond = next ? Math.floor(+next.startedAt / 1000) * 1000 : Infinity;
    const seen = new Map<string, number>();
    for (const entry of source.journal) {
        if (!pids.has(entry.pid)) continue;
        const time = +setRecordAcceptedAt(entry.rid, undefined);
        if (time > end || time > nextSecond) continue;
        // An ObjectId has second precision. Do not attribute an ambiguous next-round submission to this round.
        if (time === nextSecond) {
            includeRoundProblem(counts, entry.pid, true, true);
            continue;
        }
        const rid = entry.rid.toHexString();
        if (seen.has(rid)) throw new TypeError('set_scoreboard_duplicate_legacy_record');
        seen.set(rid, entry.pid);
        countSetSubmission(counts, entry.pid, entry.status);
    }
    for (const pid of pids) {
        const entry = round.detail?.[pid];
        if (entry && (!entry.rid || (+entry.rid.getTimestamp() <= end && seen.get(entry.rid.toHexString()) !== pid))) {
            includeRoundProblem(counts, pid, true, true);
        }
    }
}

/** A locked migrated round keeps its original journal even when individual Records were lost. */
async function loadLockedHistory({ viewRound: round, originalClosedAt, verdictPids }: PreparedScoreboardRound) {
    const target = legacyJournalLookupTarget(round, originalClosedAt, verdictPids);
    return target
        ? db.collection<LegacyStatusJournalDoc>(target.team ? 'contest.teamStatuses' : 'document.status')
            .findOne({ _id: target.sourceStatusId, domainId: round.domainId, [target.team ? 'contestId' : 'docId']: round.tid },
                { projection: { 'journal.pid': 1, 'journal.rid': 1, 'journal.status': 1 } })
        : null;
}

function projectLockedRound(
    tdoc: Tdoc,
    prepared: PreparedScoreboardRound,
    codePolicy: SetSettings['codePolicy'],
    cutoff: Date | undefined,
    source: Pick<LegacyStatusJournalDoc, 'journal'> | null,
    counts: ParticipantProblemCounts,
): RoundDoc {
    const { viewRound, nextRound, originalClosedAt, paperPids, verdictPids } = prepared;
    let round = viewRound;
    if (codePolicy === 'acm' && round.legacy?.sourceRule === 'acm' && tdoc.lockAt && verdictPids.size) {
        // Earlier migrations persisted the frozen board. Verify the journal before projecting the official result.
        const consistent = round.total === round.accept
            && Object.values(round.detail ?? {}).every((item) => item.score === Number(item.status === STATUS.STATUS_ACCEPTED));
        const score = consistent && originalClosedAt && replayLegacyAcm(
            { beginAt: round.scoreStartedAt ?? tdoc.beginAt, pids: round.paperPids }, source?.journal,
            { accept: round.accept, time: round.penaltySeconds, detail: round.detail },
            round.participantKey.startsWith('t:'), tdoc.lockAt, originalClosedAt, cutoff,
        );
        if (!score) {
            throw new ValidationError('scores', null, localizedErrorText`第 ${round.roundNo} 轮的旧赛提交日志与通过数或罚时无法核对，无法还原成绩。`);
        }
        round = {
            ...round, total: score.accept, accept: score.accept, penaltySeconds: score.time,
            detail: Object.fromEntries(Object.entries(score.detail).map(([pid, item]) => [pid, {
                ...item, score: Number(item.status === STATUS.STATUS_ACCEPTED), acceptedAt: item.rid.getTimestamp(),
            }])),
        };
    }
    applyLockedHistory(round, nextRound, originalClosedAt, cutoff, verdictPids, source, counts);
    const detail = Object.fromEntries(Object.entries(round.detail ?? {}).filter(([pid, value]) =>
        paperPids.includes(Number(pid)) && (!cutoff || (value.acceptedAt instanceof Date && value.acceptedAt <= cutoff))));
    const fullPaper = !cutoff && paperPids.length === round.paperPids.length;
    const detailTotal = Object.values(detail).reduce((sum, item) => sum + item.score, 0);
    const penaltySeconds = codePolicy === 'acm'
        ? Object.values(detail).filter((item) => item.score === 1).reduce((sum, item) => sum + (item.penalty ?? 0) + (item.real ?? 0), 0)
        : 0;
    if (codePolicy === 'acm' && round.legacy?.sourceRule === 'acm') {
        for (const [pid, item] of Object.entries(detail)) {
            const naccept = legacyAcmWrongAttempts(item.penalty, item.naccept);
            if (naccept === null || typeof item.real !== 'number' || !Number.isFinite(item.real) || item.real < 0
                || item.score !== Number(item.status === STATUS.STATUS_ACCEPTED)) {
                throw new ValidationError('scores', null, localizedErrorText`第 ${round.roundNo} 轮题目 ${pid} 的历史判定或罚时无效，无法还原成绩。`);
            }
            detail[pid] = { ...item, naccept };
        }
        if (fullPaper && (round.total !== detailTotal || round.accept !== detailTotal || round.penaltySeconds !== penaltySeconds)) {
            throw new ValidationError('scores', null, localizedErrorText`第 ${round.roundNo} 轮的历史通过数或罚时与逐题明细不符，无法还原成绩。`);
        }
    }
    const total = fullPaper ? round.total : detailTotal;
    return {
        ...round,
        paperPids,
        detail,
        total,
        accept: codePolicy === 'acm' ? total : 0,
        penaltySeconds,
    };
}

function projectScoredRound(
    tdoc: Tdoc,
    config: ReturnType<typeof readStoredSetConfig>,
    facts: SetScoreFacts,
    prepared: PreparedScoreboardRound,
    roundRecords: readonly RecordDoc[],
    roundAnswers: readonly ScoreAnswer[],
    roundHistory: readonly Pick<AnswerOperationDoc, 'planned'>[],
    cutoff: Date | undefined,
    problemStats: ParticipantProblemCounts,
): RoundDoc {
    const { viewRound, paperPids, verdictPids } = prepared;
    for (const submission of roundRecords) {
        if (!verdictPids.has(submission.pid)) continue;
        if (cutoff && setRecordAcceptedAt(submission._id, submission.setAcceptedAt) > cutoff) continue;
        countSetSubmission(problemStats, submission.pid, submission.status);
    }
    const attempts = judgedSetAttempts(roundRecords).filter((attempt) => !cutoff || attempt.acceptedAt <= cutoff);
    const saved = resolveAnswersAt(roundAnswers, roundHistory, roundRecords, cutoff, verdictPids, problemStats);
    const scored = roundTotal(config.settings, paperPids, saved, attempts,
        facts.weights, facts.codePids, viewRound.scoreStartedAt ?? viewRound.startedAt, pointsForIssuedRound(tdoc.setPoints, viewRound));
    return {
        ...viewRound,
        paperPids,
        total: scored.total,
        accept: scored.accept,
        penaltySeconds: scored.penaltySeconds,
        detail: setRoundDetail(scored),
        scoreRevision: config.revision,
    };
}

/** Share paper metadata for one scoreboard request. Each participant's results still come from live, eligible records. */
function scoreRoundsForSet(tdoc: Tdoc, options: SetScoreReadOptions) {
    const { domainId, docId: tid } = tdoc;
    const config = readStoredSetConfig(tdoc);
    let factLoad: Promise<SetScoreFacts> | undefined;
    return async (key: string, selectedRound?: ObjectId | null): Promise<SetParticipantScoreResult> => {
        const existing = await listRounds(domainId, tid, key);
        if (!existing.length) return scoreboardParticipantScore(null, config.revision, new Map());
        const facts = await (factLoad ??= loadSetScoreFacts(tdoc));
        const publicRounds: RoundDoc[] = [];
        const problemStats: ParticipantProblemCounts = new Map();
        const viewAt = options.cutoff ?? new Date();
        for (const [index, round] of existing.entries()) {
            if (options.cutoff && round.startedAt > options.cutoff) continue;
            const prepared = prepareScoreboardRoundView(tdoc, config, facts, round, existing[index + 1], viewAt, options);
            for (const item of prepared.problemInclusions) includeRoundProblem(problemStats, item.pid, item.countable, item.incomplete);
            if (prepared.viewRound.legacy?.scoreLocked) {
                const source = await loadLockedHistory(prepared);
                publicRounds.push(projectLockedRound(tdoc, prepared, config.settings.codePolicy, options.cutoff, source, problemStats));
                continue;
            }
            const [records, current] = await Promise.all([
                record.coll.find({ domainId, setRoundId: prepared.viewRound._id }, {
                    projection: SCOREBOARD_RECORD_PROJECTION,
                }).toArray(),
                answers.find({ domainId: prepared.viewRound.domainId, roundId: prepared.viewRound._id },
                    { projection: { pid: 1, version: 1, acceptedAt: 1, rawScore: 1, judgeMaxScore: 1, status: 1, rid: 1 } }).toArray(),
            ]);
            // The current answer suffices unless a previous version can affect the frozen score or the submission counts.
            const history = needsAnswerHistory(current, options.cutoff, prepared.verdictPids)
                ? await operations.find({ domainId: prepared.viewRound.domainId, tid: prepared.viewRound.tid, roundId: prepared.viewRound._id,
                    participantKey: prepared.viewRound.participantKey, state: 'complete', ...(options.cutoff ? { acceptedAt: { $lte: options.cutoff } } : {}) },
                { projection: { 'planned.changed.pid': 1, 'planned.changed.version': 1, 'planned.changed.acceptedAt': 1,
                    'planned.changed.rawScore': 1, 'planned.changed.judgeMaxScore': 1, 'planned.changed.status': 1, 'planned.changed.rid': 1 } }).toArray()
                : [];
            publicRounds.push(projectScoredRound(tdoc, config, facts, prepared, records, current, history, options.cutoff, problemStats));
        }
        const selected = selectedRound === undefined ? selectRound(config.settings, publicRounds)
            : publicRounds.find((round) => round._id.equals(selectedRound)) ?? null;
        return scoreboardParticipantScore(selected, config.revision, problemStats);
    };
}

/** Batch scoreboard scoring across all unique participants in a fixed bounded number of queries. */
export async function readSetScoreboardParticipants(
    tdoc: Tdoc,
    participantKeys: readonly string[],
    options: SetScoreReadOptions = {},
): Promise<Map<string, SetParticipantScoreResult>> {
    const { domainId, docId: tid } = tdoc;
    const config = readStoredSetConfig(tdoc);
    const uniqueKeys = Array.from(new Set(participantKeys));
    const results = new Map<string, SetParticipantScoreResult>();
    if (!uniqueKeys.length) return results;

    const allRounds = await rounds.find({ domainId, tid, participantKey: { $in: uniqueKeys } }).sort({ roundNo: 1 }).toArray();
    const roundsByKey = new Map<string, RoundDoc[]>();
    for (const round of allRounds) {
        let list = roundsByKey.get(round.participantKey);
        if (!list) {
            list = [];
            roundsByKey.set(round.participantKey, list);
        }
        list.push(round);
    }
    for (const key of uniqueKeys) {
        if (!roundsByKey.has(key)) results.set(key, scoreboardParticipantScore(null, config.revision, new Map()));
    }
    if (!allRounds.length) return results;

    const facts = await loadSetScoreFacts(tdoc);
    const viewAt = options.cutoff ?? new Date();
    const preparedByKey = new Map<string, PreparedScoreboardRound[]>();
    const nonLockedIds: ObjectId[] = [];
    const roundOwnerById = new Map<string, string>();
    const teamStatusIds = new Map<string, ObjectId>();
    const individualStatusIds = new Map<string, ObjectId>();

    for (const key of uniqueKeys) {
        const existing = roundsByKey.get(key);
        if (!existing?.length) continue;
        const preparedList: PreparedScoreboardRound[] = [];
        for (const [index, round] of existing.entries()) {
            if (options.cutoff && round.startedAt > options.cutoff) continue;
            const prepared = prepareScoreboardRoundView(tdoc, config, facts, round, existing[index + 1], viewAt, options);
            preparedList.push(prepared);
            if (prepared.viewRound.legacy?.scoreLocked) {
                const target = legacyJournalLookupTarget(prepared.viewRound, prepared.originalClosedAt, prepared.verdictPids);
                if (target) {
                    const idHex = target.sourceStatusId.toHexString();
                    if (target.team) teamStatusIds.set(idHex, target.sourceStatusId);
                    else individualStatusIds.set(idHex, target.sourceStatusId);
                }
            } else {
                nonLockedIds.push(prepared.viewRound._id);
                roundOwnerById.set(prepared.viewRound._id.toHexString(), key);
            }
        }
        preparedByKey.set(key, preparedList);
    }

    const [allRecords, allAnswers] = nonLockedIds.length
        ? await Promise.all([
            record.coll.find({ domainId, setRoundId: { $in: nonLockedIds } }, { projection: SCOREBOARD_RECORD_PROJECTION }).toArray(),
            answers.find({ domainId, roundId: { $in: nonLockedIds } }, { projection: SCOREBOARD_ANSWER_PROJECTION }).toArray(),
        ])
        : [[], []];

    const recordsByRound = new Map<string, RecordDoc[]>();
    for (const submission of allRecords) {
        if (!(submission.setRoundId instanceof ObjectId)) continue;
        const id = submission.setRoundId.toHexString();
        let list = recordsByRound.get(id);
        if (!list) {
            list = [];
            recordsByRound.set(id, list);
        }
        list.push(submission);
    }

    const answersByRound = new Map<string, StoredAnswer[]>();
    for (const answer of allAnswers) {
        const id = answer.roundId.toHexString();
        let list = answersByRound.get(id);
        if (!list) {
            list = [];
            answersByRound.set(id, list);
        }
        list.push(answer);
    }

    const historyRoundIds: ObjectId[] = [];
    for (const preparedList of preparedByKey.values()) {
        for (const prepared of preparedList) {
            if (prepared.viewRound.legacy?.scoreLocked) continue;
            const roundAnswers = answersByRound.get(prepared.viewRound._id.toHexString()) ?? [];
            if (needsAnswerHistory(roundAnswers, options.cutoff, prepared.verdictPids)) {
                historyRoundIds.push(prepared.viewRound._id);
            }
        }
    }

    const [historyOps, teamStatusDocs, individualStatusDocs] = await Promise.all([
        historyRoundIds.length
            ? operations.find(
                { domainId, tid, roundId: { $in: historyRoundIds }, state: 'complete', ...(options.cutoff ? { acceptedAt: { $lte: options.cutoff } } : {}) },
                { projection: SCOREBOARD_OPERATION_PROJECTION },
            ).toArray()
            : Promise.resolve([] as AnswerOperationDoc[]),
        teamStatusIds.size
            ? db.collection<LegacyStatusJournalDoc>('contest.teamStatuses')
                .find({ _id: { $in: Array.from(teamStatusIds.values()) }, domainId, contestId: tid },
                    { projection: { _id: 1, 'journal.pid': 1, 'journal.rid': 1, 'journal.status': 1 } })
                .toArray()
            : Promise.resolve([] as LegacyStatusJournalDoc[]),
        individualStatusIds.size
            ? db.collection<LegacyStatusJournalDoc>('document.status')
                .find({ _id: { $in: Array.from(individualStatusIds.values()) }, domainId, docId: tid },
                    { projection: { _id: 1, 'journal.pid': 1, 'journal.rid': 1, 'journal.status': 1 } })
                .toArray()
            : Promise.resolve([] as LegacyStatusJournalDoc[]),
    ]);

    const historyByRound = new Map<string, Pick<AnswerOperationDoc, 'planned'>[]>();
    for (const operation of historyOps) {
        const id = operation.roundId.toHexString();
        if (operation.participantKey !== roundOwnerById.get(id)) continue;
        let list = historyByRound.get(id);
        if (!list) {
            list = [];
            historyByRound.set(id, list);
        }
        list.push(operation);
    }

    const teamStatusesById = new Map(teamStatusDocs.map((doc) => [doc._id.toHexString(), doc]));
    const individualStatusesById = new Map(individualStatusDocs.map((doc) => [doc._id.toHexString(), doc]));

    for (const [key, preparedList] of preparedByKey) {
        const publicRounds: RoundDoc[] = [];
        const problemStats: ParticipantProblemCounts = new Map();
        for (const prepared of preparedList) {
            for (const item of prepared.problemInclusions) includeRoundProblem(problemStats, item.pid, item.countable, item.incomplete);
            if (prepared.viewRound.legacy?.scoreLocked) {
                const target = legacyJournalLookupTarget(prepared.viewRound, prepared.originalClosedAt, prepared.verdictPids);
                const source = target
                    ? (target.team ? teamStatusesById : individualStatusesById).get(target.sourceStatusId.toHexString()) ?? null
                    : null;
                publicRounds.push(projectLockedRound(tdoc, prepared, config.settings.codePolicy, options.cutoff, source, problemStats));
                continue;
            }
            const id = prepared.viewRound._id.toHexString();
            publicRounds.push(projectScoredRound(
                tdoc,
                config,
                facts,
                prepared,
                recordsByRound.get(id) ?? [],
                answersByRound.get(id) ?? [],
                historyByRound.get(id) ?? [],
                options.cutoff,
                problemStats,
            ));
        }
        const selected = selectRound(config.settings, publicRounds);
        results.set(key, scoreboardParticipantScore(selected, config.revision, problemStats));
    }

    return results;
}

export function createParticipantScoreReader(tdoc: Tdoc, options: SetScoreReadOptions = {}) {
    const read = scoreRoundsForSet(tdoc, options);
    return (uid: number, contestTeamId?: ObjectId | null, selectedRound?: ObjectId | null) => {
        const key = participantKey(uid, contestTeamId);
        return withSetParticipantBoundary(tdoc.domainId, tdoc.docId, key, () => read(key, selectedRound));
    };
}

export function readParticipantScore(domainId: string, tid: ObjectId, uid: number, contestTeamId?: ObjectId | null, options: SetScoreReadOptions = {}) {
    const key = participantKey(uid, contestTeamId);
    return withSetParticipantBoundary(domainId, tid, key, async () => scoreRoundsForSet(await contest.get(domainId, tid), options)(key));
}

export async function apply(ctx: Context) {
    await registerIssuedStatements(ctx);
    await ctx.db.ensureIndexes(rounds,
        { key: { domainId: 1, tid: 1, participantKey: 1, roundNo: 1 }, unique: true, name: 'setRoundIdentity' },
        { key: { domainId: 1, tid: 1, openSlot: 1 }, unique: true, name: 'setRoundOpen', partialFilterExpression: { openSlot: { $exists: true } } });
    await ctx.db.ensureIndexes(answers, { key: { domainId: 1, roundId: 1, pid: 1 }, unique: true, name: 'setAnswerIdentity' });
    await ctx.db.ensureIndexes(operations,
        { key: { domainId: 1, kind: 1, state: 1 }, name: 'activityTextFill', partialFilterExpression: { kind: 'program_fill', state: 'complete' } },
        { key: { domainId: 1, operationId: 1 }, unique: true, name: 'setAnswerOperation' },
        { key: { domainId: 1, tid: 1, roundId: 1, participantKey: 1, acceptedAt: 1 }, name: 'setAnswerOperationRound' });
    await ctx.db.ensureIndexes(midExamAppendBatches,
        { key: { domainId: 1, tid: 1, batchId: 1 }, unique: true, name: 'midExamAppendBatchId' },
        { key: { domainId: 1, tid: 1, order: 1 }, unique: true, name: 'midExamAppendOrder' });
    ctx.on('contest/del', async (domainId, tid) => {
        const roundDocs = await rounds.find({ domainId, tid }, { projection: { _id: 1 } }).toArray();
        const roundIds = roundDocs.map((doc) => doc._id).filter((id): id is ObjectId => id != null);
        if (roundIds.length > 0) {
            await answers.deleteMany({ domainId, roundId: { $in: roundIds } });
        }
        await Promise.all([
            rounds.deleteMany({ domainId, tid }),
            operations.deleteMany({ domainId, tid }),
            midExamAppendBatches.deleteMany({ domainId, tid }),
        ]);
    });
    ctx.on('domain/delete', (domainId: string) => settleDomainCleanupOperations(domainId, [
        () => answers.deleteMany({ domainId }),
        () => rounds.deleteMany({ domainId }),
        () => operations.deleteMany({ domainId }),
        () => midExamAppendBatches.deleteMany({ domainId }),
    ]));
}

global.Hydro = global.Hydro || { model: {} } as typeof global.Hydro;
global.Hydro.model.setRound = {
    openOrResumeRound, saveOfficialKind, handInRound, writeRoundScore, chosenRound, findOpenRound, bindCodeSubmitToRound,
};
