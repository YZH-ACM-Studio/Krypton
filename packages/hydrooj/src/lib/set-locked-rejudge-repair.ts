import { MongoClient, ObjectId, type Db, type Document } from 'mongodb';
import {
    formalSetEnd,
    judgePointMaximum,
    paperProblemMaximum,
    readStoredSetConfig,
    roundPaperPoints,
    roundPassed,
    roundTotal,
    STATUS,
} from '@hydrooj/common';
import { isJudgedSetStatus, judgedSetAttempts } from './set-judged-attempts';
import { assertMigrationConnection, migrationHash } from './set-migrate-tool';
import { setProblemFact } from './set-problem-fact';
import { setRoundDetail, type SetScoreDetail } from './set-score-projection';
import { parseConfig } from './testdataConfig';

export const SET_LOCKED_REPAIR_COLLECTIONS = [
    'document', 'document.status', 'record', 'contest.rounds', 'contest.answers',
] as const;

export type LockedRepairCollection = typeof SET_LOCKED_REPAIR_COLLECTIONS[number];
export type LockedRepairTargetCollection = 'contest.rounds' | 'document.status';
export type LockedRepairSnapshot = Record<LockedRepairCollection, Document[]>;

export interface LockedRepairScope {
    domainId: string;
    tids: ObjectId[];
}

export interface LockedRepairMutation {
    collection: LockedRepairTargetCollection;
    id: ObjectId;
    before: Document;
    after: Document;
}

export interface LockedRepairDiagnostic {
    tid: string;
    participantKey?: string;
    code: string;
}

export interface LockedRepairParticipant {
    tid: string;
    participantKey: string;
    roundId: string;
    beforeTotal: number;
    afterTotal: number;
    paperMax: number;
    repairedPids: number[];
}

export interface LockedRepairPlan {
    schemaVersion: 1;
    tool: 'set-repair-locked-scores';
    databaseName: string;
    connectionFingerprint: string;
    scope: LockedRepairScope;
    now: Date;
    diagnostics: LockedRepairDiagnostic[];
    participants: LockedRepairParticipant[];
    unchangedLockedRounds: number;
    mutations: LockedRepairMutation[];
    protected: Record<LockedRepairCollection, { count: number; hash: string }>;
    fingerprint: string;
}

export interface LockedRepairStore {
    databaseName: string;
    connectionFingerprint: string;
    snapshot(scope: LockedRepairScope): Promise<LockedRepairSnapshot>;
    compareAndSwap(mutation: LockedRepairMutation): Promise<boolean>;
}

export interface LockedRepairGates {
    fingerprint: string;
    confirm: string;
    backupConfirmed: string;
    serviceStopped: boolean;
}

const PENDING_STATUSES = new Set<number>([
    STATUS.STATUS_WAITING,
    STATUS.STATUS_JUDGING,
    STATUS.STATUS_COMPILING,
    STATUS.STATUS_FETCHED,
]);

const SCORE_EPSILON = 1e-6;

function fail(code: string): never {
    throw new TypeError(code);
}

function oid(value: unknown, field: string): ObjectId {
    if (!(value instanceof ObjectId)) fail(`set_locked_repair_invalid_${field}`);
    return value;
}

function sameId(left: unknown, right: ObjectId): boolean {
    return left instanceof ObjectId && left.equals(right);
}

function same(left: unknown, right: unknown): boolean {
    return migrationHash(left) === migrationHash(right);
}

function finiteDate(value: unknown, field: string): Date {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) fail(`set_locked_repair_invalid_${field}`);
    return value;
}

function positiveIds(value: unknown, field: string): number[] {
    if (!Array.isArray(value) || !value.length || value.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)
        || new Set(value).size !== value.length) fail(`set_locked_repair_invalid_${field}`);
    return value;
}

function collectionFacts(rows: Document[]): { count: number; hash: string } {
    return { count: rows.length, hash: migrationHash(rows.map((row) => migrationHash(row)).sort()) };
}

function protectedFacts(snapshot: LockedRepairSnapshot, mutations: readonly LockedRepairMutation[]): LockedRepairPlan['protected'] {
    return Object.fromEntries(SET_LOCKED_REPAIR_COLLECTIONS.map((collection) => {
        const targets = new Set(mutations.filter((item) => item.collection === collection).map((item) => item.id.toHexString()));
        return [collection, collectionFacts(snapshot[collection].filter((row) => !(row._id instanceof ObjectId) || !targets.has(row._id.toHexString())))];
    })) as LockedRepairPlan['protected'];
}

export function lockedRepairFingerprint(plan: Omit<LockedRepairPlan, 'fingerprint'> | LockedRepairPlan): string {
    const { fingerprint: _fingerprint, ...body } = plan as LockedRepairPlan;
    return migrationHash(body);
}

export function lockedRepairConfirmToken(databaseName: string, fingerprint: string): string {
    return `APPLY:set-repair-locked-scores:${databaseName}:${fingerprint}`;
}

function uniqueBy(rows: Document[], key: (row: Document) => string, label: string): Map<string, Document> {
    const result = new Map<string, Document>();
    for (const row of rows) {
        const value = key(row);
        if (result.has(value)) fail(`set_locked_repair_duplicate_${label}:${value}`);
        result.set(value, row);
    }
    return result;
}

function parseUserKey(participantKey: unknown): number {
    if (typeof participantKey !== 'string') fail('set_locked_repair_participant_key_invalid');
    const match = /^u:([1-9]\d*)$/.exec(participantKey);
    if (!match) fail('set_locked_repair_participant_key_invalid');
    const uid = Number(match[1]);
    if (!Number.isSafeInteger(uid) || uid <= 0) fail('set_locked_repair_participant_key_invalid');
    return uid;
}

function roundOrder(left: Document, right: Document): number {
    const keyCompare = String(left.participantKey ?? '').localeCompare(String(right.participantKey ?? ''));
    if (keyCompare !== 0) return keyCompare;
    const noCompare = Number(left.roundNo ?? 0) - Number(right.roundNo ?? 0);
    if (noCompare !== 0) return noCompare;
    const leftId = left._id instanceof ObjectId ? left._id.toHexString() : '';
    const rightId = right._id instanceof ObjectId ? right._id.toHexString() : '';
    return leftId.localeCompare(rightId);
}

function attemptedOnlyDetail(scored: ReturnType<typeof roundTotal>): Record<number, SetScoreDetail> {
    const full = setRoundDetail(scored);
    return Object.fromEntries(Object.entries(full).filter(([, entry]) => entry.rid !== undefined));
}

function readExistingDetailScore(detail: unknown, pid: number): number | null {
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
    const entry = (detail as Record<string, unknown>)[String(pid)];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const score = (entry as Record<string, unknown>).score;
    return typeof score === 'number' && Number.isFinite(score) ? score : null;
}

/**
 * Plan deterministic CAS updates for closed, non-ACM, non-setPoints migrated sets whose
 * `legacy.scoreLocked` rounds became inconsistent after whole-problem rejudges updated
 * `record` scores to a new problem scale. Any unexpected state emits a diagnostic and
 * blocks apply.
 */
export async function planLockedRoundRepair(
    snapshot: LockedRepairSnapshot,
    scope: LockedRepairScope,
    identity: Pick<LockedRepairStore, 'databaseName' | 'connectionFingerprint'>,
    now: Date,
): Promise<LockedRepairPlan> {
    if (!scope.domainId || !scope.tids.length
        || new Set(scope.tids.map((tid) => oid(tid, 'tid').toHexString())).size !== scope.tids.length) {
        fail('set_locked_repair_scope_invalid');
    }
    finiteDate(now, 'now');
    const plan: LockedRepairPlan = {
        schemaVersion: 1,
        tool: 'set-repair-locked-scores',
        databaseName: identity.databaseName,
        connectionFingerprint: identity.connectionFingerprint,
        scope,
        now,
        diagnostics: [],
        participants: [],
        unchangedLockedRounds: 0,
        mutations: [],
        protected: {} as LockedRepairPlan['protected'],
        fingerprint: '',
    };

    for (const tid of scope.tids) {
        const tidHex = tid.toHexString();
        try {
            const contests = snapshot.document.filter((row) => row.domainId === scope.domainId
                && row.docType === 30 && sameId(row.docId, tid));
            if (contests.length !== 1) fail('set_locked_repair_contest_missing_or_duplicate');
            const contest = contests[0];
            const config = readStoredSetConfig(contest);
            if (contest.participationMode === 'team') fail('set_locked_repair_team_unsupported');
            if (config.settings.codePolicy === 'acm') fail('set_locked_repair_acm_unsupported');
            if (contest.setPoints !== undefined) fail('set_locked_repair_set_points_present');
            const endAt = finiteDate(contest.endAt, 'contest_end');
            if (formalSetEnd(config.settings.late, endAt).getTime() > now.getTime()) fail('set_locked_repair_contest_not_ended');

            const contestRounds = snapshot['contest.rounds'].filter((row) => row.domainId === scope.domainId && sameId(row.tid, tid));
            const roundsByKey = new Map<string, Document[]>();
            for (const round of contestRounds) {
                const key = String(round.participantKey ?? '');
                const list = roundsByKey.get(key) ?? [];
                list.push(round);
                roundsByKey.set(key, list);
            }
            const lockedRounds = contestRounds.filter((row) => row.legacy?.scoreLocked === true).sort(roundOrder);
            if (!lockedRounds.length) continue;

            const neededPids = new Set<number>();
            for (const round of lockedRounds) {
                for (const pid of positiveIds(round.paperPids, 'paper_pids')) neededPids.add(pid);
            }
            const rawMaxByPid = new Map<number, number>();
            const weights = new Map<number, number>();
            const codePids = new Set<number>();
            for (const pid of neededPids) {
                const problems = snapshot.document.filter((row) => row.domainId === scope.domainId
                    && row.docType === 10 && row.docId === pid);
                if (problems.length !== 1) fail(`set_locked_repair_problem_missing_or_duplicate:${pid}`);
                const problem = problems[0];
                const parsed = await parseConfig((problem.config ?? {}) as string | Record<string, any>, []);
                const fact = setProblemFact({ ...problem, config: parsed });
                if (!fact.judged) fail(`set_locked_repair_non_judged_problem:${pid}`);
                const rawMax = judgePointMaximum(fact.kind, parsed);
                if (!Number.isFinite(rawMax) || rawMax <= 0) fail(`set_locked_repair_raw_max_invalid:${pid}`);
                const weight = contest.score?.[pid] === undefined ? 100 : contest.score[pid];
                if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
                    fail(`set_locked_repair_weight_invalid:${pid}`);
                }
                rawMaxByPid.set(pid, rawMax);
                weights.set(pid, weight);
                codePids.add(pid);
            }

            const statuses = snapshot['document.status'].filter((row) => row.domainId === scope.domainId
                && row.docType === 30 && sameId(row.docId, tid));
            const statusByUid = uniqueBy(statuses, (row) => {
                if (!Number.isSafeInteger(row.uid) || row.uid <= 0) fail('set_locked_repair_status_uid_invalid');
                return String(row.uid);
            }, 'status');
            const contestRecords = snapshot.record.filter((row) => row.domainId === scope.domainId && sameId(row.contest, tid));

            for (const round of lockedRounds) {
                const participantKey = typeof round.participantKey === 'string' ? round.participantKey : '';
                try {
                    const roundId = oid(round._id, 'round_id');
                    const uid = parseUserKey(round.participantKey);
                    if (round.state !== 'closed') fail('set_locked_repair_round_not_closed');
                    if (round.maxPoints !== undefined) fail('set_locked_repair_round_max_points_present');
                    if ((roundsByKey.get(round.participantKey)?.length ?? 0) !== 1) fail('set_locked_repair_multiple_rounds');
                    const startedAt = finiteDate(round.startedAt, 'round_started_at');
                    const paperPids = positiveIds(round.paperPids, 'paper_pids');
                    const paperPidSet = new Set(paperPids);

                    const status = statusByUid.get(String(uid));
                    if (!status) fail('set_locked_repair_status_missing');
                    const statusId = oid(status._id, 'status_id');
                    if (round.legacy?.sourceStatusId !== undefined && !sameId(round.legacy.sourceStatusId, statusId)) {
                        fail('set_locked_repair_status_id_mismatch');
                    }
                    if (!sameId(status.setRoundId, roundId)) fail('set_locked_repair_status_round_mismatch');

                    const roundAnswers = snapshot['contest.answers'].filter((row) => row.domainId === scope.domainId
                        && sameId(row.roundId, roundId));
                    if (roundAnswers.length > 0) fail('set_locked_repair_answers_present');

                    if (round.detail !== undefined) {
                        if (!round.detail || typeof round.detail !== 'object' || Array.isArray(round.detail)) {
                            fail('set_locked_repair_detail_invalid');
                        }
                        for (const pidKey of Object.keys(round.detail)) {
                            const pid = Number(pidKey);
                            if (!Number.isSafeInteger(pid) || !paperPidSet.has(pid)) {
                                fail(`set_locked_repair_detail_outside_paper:${pidKey}`);
                            }
                        }
                    }

                    const participantRecords = contestRecords.filter((row) => row.uid === uid);
                    const recordById = uniqueBy(participantRecords, (row) => oid(row._id, 'record_id').toHexString(), 'record');
                    const paperRecords = participantRecords.filter((row) => paperPidSet.has(row.pid));

                    for (const rec of paperRecords) {
                        if (rec.setAnswerVersion !== undefined) fail('set_locked_repair_answer_record_unexpected');
                        if (typeof rec.status !== 'number' || !Number.isInteger(rec.status)) fail('set_locked_repair_record_status_invalid');
                        if (PENDING_STATUSES.has(rec.status)) fail('set_locked_repair_pending_record');
                        if (!isJudgedSetStatus(rec.status)) continue;
                        finiteDate(rec.judgeAt, 'record_judge_at');
                        if (typeof rec.score !== 'number' || !Number.isFinite(rec.score) || rec.score < 0) {
                            fail('set_locked_repair_record_score_invalid');
                        }
                        const currentRawMax = rawMaxByPid.get(rec.pid)!;
                        if (rec.score > currentRawMax + SCORE_EPSILON) {
                            fail(`set_locked_repair_record_exceeds_current_max:${rec.pid}`);
                        }
                    }

                    if (Array.isArray(status.journal)) {
                        for (const entry of status.journal) {
                            if (!entry || typeof entry !== 'object') fail('set_locked_repair_journal_entry_invalid');
                            if (!paperPidSet.has(entry.pid)) continue;
                            if (!(entry.rid instanceof ObjectId) || !recordById.has(entry.rid.toHexString())) {
                                fail('set_locked_repair_journal_record_missing');
                            }
                        }
                    }

                    const attempts = judgedSetAttempts(paperRecords);
                    const scored = roundTotal(
                        config.settings,
                        paperPids,
                        [],
                        attempts,
                        weights,
                        codePids,
                        startedAt,
                    );
                    const nextDetail = attemptedOnlyDetail(scored);
                    const nextRound: Document = {
                        ...round,
                        total: scored.total,
                        passed: roundPassed(config.settings, scored.total),
                        accept: scored.accept,
                        penaltySeconds: scored.penaltySeconds,
                        detail: nextDetail,
                    };
                    const nextJournal = Array.isArray(status.journal)
                        ? status.journal.map((entry: Document) => {
                            const rec = entry.rid instanceof ObjectId ? recordById.get(entry.rid.toHexString()) : undefined;
                            if (!rec || !paperPidSet.has(entry.pid)) return entry;
                            return {
                                ...entry,
                                status: rec.status,
                                score: rec.score,
                                ...(rec.subtasks !== undefined ? { subtasks: rec.subtasks } : {}),
                            };
                        })
                        : undefined;
                    const nextStatus: Document = {
                        ...status,
                        score: scored.total,
                        accept: scored.accept,
                        time: scored.penaltySeconds,
                        detail: nextDetail,
                        display: { ...nextDetail },
                        ...(nextJournal !== undefined ? { journal: nextJournal } : {}),
                    };

                    const roundChanged = !same(round, nextRound);
                    const statusChanged = !same(status, nextStatus);
                    if (!roundChanged && !statusChanged) {
                        plan.unchangedLockedRounds += 1;
                        continue;
                    }
                    if (roundChanged) {
                        plan.mutations.push({ collection: 'contest.rounds', id: roundId, before: round, after: nextRound });
                    }
                    if (statusChanged) {
                        plan.mutations.push({ collection: 'document.status', id: statusId, before: status, after: nextStatus });
                    }
                    const paperMax = roundPaperPoints(paperPids.reduce(
                        (sum, pid) => sum + paperProblemMaximum({ score: contest.score }, pid, rawMaxByPid.get(pid)!),
                        0,
                    ));
                    const repairedPids = paperPids.filter((pid) => {
                        const prev = readExistingDetailScore(round.detail, pid);
                        const next = nextDetail[pid]?.score ?? null;
                        return prev !== next;
                    });
                    plan.participants.push({
                        tid: tidHex,
                        participantKey,
                        roundId: roundId.toHexString(),
                        beforeTotal: typeof round.total === 'number' && Number.isFinite(round.total) ? round.total : 0,
                        afterTotal: scored.total,
                        paperMax,
                        repairedPids,
                    });
                } catch (error) {
                    plan.diagnostics.push({
                        tid: tidHex,
                        participantKey,
                        code: error instanceof Error ? error.message : String(error),
                    });
                }
            }
        } catch (error) {
            plan.diagnostics.push({
                tid: tidHex,
                code: error instanceof Error ? error.message : String(error),
            });
        }
    }

    const seen = new Set<string>();
    for (const item of plan.mutations) {
        const key = `${item.collection}:${item.id.toHexString()}`;
        if (seen.has(key)) plan.diagnostics.push({ tid: '', code: `set_locked_repair_duplicate_target:${key}` });
        seen.add(key);
    }
    plan.protected = protectedFacts(snapshot, plan.mutations);
    plan.fingerprint = lockedRepairFingerprint(plan);
    return plan;
}

export function assertLockedRepairPlan(plan: LockedRepairPlan): void {
    if (Number(plan.schemaVersion) !== 1 || plan.tool !== 'set-repair-locked-scores'
        || lockedRepairFingerprint(plan) !== plan.fingerprint) {
        fail('set_locked_repair_fingerprint_invalid');
    }
    if (plan.diagnostics.length) fail('set_locked_repair_plan_has_diagnostics');
}

async function inspectState(store: LockedRepairStore, plan: LockedRepairPlan, afterOnly: boolean) {
    assertLockedRepairPlan(plan);
    if (store.databaseName !== plan.databaseName || store.connectionFingerprint !== plan.connectionFingerprint) {
        fail('set_locked_repair_connection_mismatch');
    }
    const snapshot = await store.snapshot(plan.scope);
    if (!same(protectedFacts(snapshot, plan.mutations), plan.protected)) {
        fail('set_locked_repair_non_target_changed');
    }
    const indexes = new Map<LockedRepairTargetCollection, Map<string, Document>>([
        ['contest.rounds', uniqueBy(snapshot['contest.rounds'].filter((row) => row._id instanceof ObjectId), (row) => row._id.toHexString(), 'target')],
        ['document.status', uniqueBy(snapshot['document.status'].filter((row) => row._id instanceof ObjectId), (row) => row._id.toHexString(), 'target')],
    ]);
    for (const item of plan.mutations) {
        const current = indexes.get(item.collection)!.get(item.id.toHexString()) ?? null;
        if (!same(current, item.after) && (afterOnly || !same(current, item.before))) {
            fail(`set_locked_repair_target_changed:${item.collection}:${item.id.toHexString()}`);
        }
    }
    return indexes;
}

export async function applyLockedRoundRepair(
    store: LockedRepairStore,
    plan: LockedRepairPlan,
    gates: LockedRepairGates,
): Promise<{ written: number; kept: number }> {
    assertLockedRepairPlan(plan);
    if (gates.serviceStopped !== true || gates.backupConfirmed !== plan.fingerprint || gates.fingerprint !== plan.fingerprint
        || gates.confirm !== lockedRepairConfirmToken(plan.databaseName, plan.fingerprint)) {
        fail('set_locked_repair_confirmation_required');
    }
    const current = await inspectState(store, plan, false);
    let written = 0;
    let kept = 0;
    for (const item of plan.mutations) {
        const existing = current.get(item.collection)!.get(item.id.toHexString()) ?? null;
        if (same(existing, item.after)) {
            kept += 1;
            continue;
        }
        if (!await store.compareAndSwap(item)) {
            fail(`set_locked_repair_cas_failed:${item.collection}:${item.id.toHexString()}`);
        }
        written += 1;
    }
    await verifyLockedRoundRepair(store, plan);
    return { written, kept };
}

export async function verifyLockedRoundRepair(
    store: LockedRepairStore,
    plan: LockedRepairPlan,
): Promise<{ targets: number; participants: number }> {
    await inspectState(store, plan, true);
    return { targets: plan.mutations.length, participants: plan.participants.length };
}

export function mongoLockedRepairStore(db: Db, connectionFingerprint: string): LockedRepairStore {
    return {
        databaseName: db.databaseName,
        connectionFingerprint,
        async snapshot(scope) {
            const contestDocs = await db.collection('document')
                .find({ domainId: scope.domainId, docType: 30, docId: { $in: scope.tids } }).toArray();
            const rounds = await db.collection('contest.rounds')
                .find({ domainId: scope.domainId, tid: { $in: scope.tids } }).toArray();
            const pids = [...new Set<number>([
                ...contestDocs.flatMap((doc) => (Array.isArray(doc.pids) ? doc.pids : [])),
                ...rounds.flatMap((round) => (Array.isArray(round.paperPids) ? round.paperPids : [])),
            ].filter((pid): pid is number => Number.isSafeInteger(pid) && pid > 0))];
            const roundIds = rounds.map((round) => round._id).filter((id): id is ObjectId => id instanceof ObjectId);
            const [problemDocs, statuses, records, answers] = await Promise.all([
                pids.length
                    ? db.collection('document').find({ domainId: scope.domainId, docType: 10, docId: { $in: pids } }).toArray()
                    : Promise.resolve([]),
                db.collection('document.status')
                    .find({ domainId: scope.domainId, docType: 30, docId: { $in: scope.tids } }).toArray(),
                db.collection('record')
                    .find({ domainId: scope.domainId, contest: { $in: scope.tids } }).toArray(),
                roundIds.length
                    ? db.collection('contest.answers').find({ domainId: scope.domainId, roundId: { $in: roundIds } }).toArray()
                    : Promise.resolve([]),
            ]);
            return {
                document: [...contestDocs, ...problemDocs],
                'document.status': statuses,
                record: records,
                'contest.rounds': rounds,
                'contest.answers': answers,
            };
        },
        async compareAndSwap(item) {
            const collection = db.collection(item.collection);
            const result = await collection.replaceOne(
                { _id: item.id, $expr: { $eq: ['$$ROOT', { $literal: item.before }] } },
                item.after,
            );
            return result.matchedCount === 1;
        },
    };
}

export async function connectLockedRepairStore(uri: string, databaseName: string): Promise<LockedRepairStore & { close(): Promise<void> }> {
    const connectionFingerprint = assertMigrationConnection(uri, databaseName);
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    try {
        await client.connect();
    } catch (error) {
        await client.close();
        throw error;
    }
    return { ...mongoLockedRepairStore(client.db(databaseName), connectionFingerprint), close: () => client.close() };
}
