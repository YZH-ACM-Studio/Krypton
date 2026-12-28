import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import { BSON, MongoClient, ObjectId, type Db, type Document } from 'mongodb';
import {
    assertExamPaperPoolSatisfiesQuotas,
    assertSetCombination,
    LEGACY_CONTEST_RULES,
    parseFrozenExamPaperPids,
    mapLegacyContest,
    proveLegacyRound,
    roundPassed,
    roundTotal,
    stableAnswerBody,
    STATUS,
    type CodeAttempt,
    type LegacyContestRule,
    type OfficialAnswer,
    type ProblemKind,
    type SetProblemFact,
    type SetConfig,
} from '@hydrooj/common';
import { judgedSetAttempts, setRecordAcceptedAt } from './set-judged-attempts';
import { replayLegacyAcm } from './legacy-acm';
import { resolveLegacyIssuedPids } from './legacy-paper-start';
import { setProblemFact } from './set-problem-fact';
import { legacyAcmWrongAttempts } from './set-scoreboard';

export const SET_MIGRATE_COLLECTIONS = [
    'document', 'document.status', 'record', 'vigil.paper_draft',
    'contest.teams', 'contest.teamStatuses', 'contest.rounds', 'contest.answers', 'contest.answerOperations',
] as const;
export type MigrationCollection = typeof SET_MIGRATE_COLLECTIONS[number];
export type MigrationSnapshot = Record<MigrationCollection, Document[]>;
export interface MigrationScope { domainId: string; tids: ObjectId[] }
export interface MigrationMutation { collection: MigrationCollection; id: ObjectId; before: Document | null; after: Document }
export interface MigrationDiagnostic { tid: string; participantKey?: string; code: string }
export interface MigrationParticipant {
    tid: string;
    participantKey: string;
    roundNo: number;
    missingRounds: number;
    scoreLocked: boolean;
    total: number;
}
export interface MigratePlan {
    schemaVersion: 1;
    databaseName: string;
    connectionFingerprint: string;
    scope: MigrationScope;
    now: Date;
    diagnostics: MigrationDiagnostic[];
    participants: MigrationParticipant[];
    mutations: MigrationMutation[];
    protected: Record<MigrationCollection, { count: number; hash: string }>;
    fingerprint: string;
}
export interface MigrateStore {
    databaseName: string;
    connectionFingerprint: string;
    snapshot(): Promise<MigrationSnapshot>;
    compareAndSwap(mutation: MigrationMutation): Promise<boolean>;
    planFromStream?(
        scope: MigrationScope,
        identity: Pick<MigrateStore, 'databaseName' | 'connectionFingerprint'>,
        now: Date,
    ): Promise<MigratePlan>;
    inspectStateFromStream?(
        plan: MigratePlan,
        afterOnly: boolean,
    ): Promise<Map<MigrationCollection, Map<string, Document>>>;
}
export interface MigrationGates {
    fingerprint: string;
    confirm: string;
    backupConfirmed: string;
    serviceStopped: boolean;
}

function fail(code: string): never { throw new TypeError(code); }
function object(value: unknown, field: string): Document {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`set_migrate_invalid_${field}`);
    return value as Document;
}
function number(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`set_migrate_invalid_${field}`);
    return value;
}
function oid(value: unknown, field: string): ObjectId {
    if (!(value instanceof ObjectId)) fail(`set_migrate_invalid_${field}`);
    return value;
}
function ids(value: unknown, field: string): number[] {
    if (!Array.isArray(value) || value.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)
        || new Set(value).size !== value.length) fail(`set_migrate_invalid_${field}`);
    return value;
}
function pushIndexed<K>(map: Map<K, Document[]>, key: K, doc: Document): void {
    let list = map.get(key);
    if (!list) {
        list = [];
        map.set(key, list);
    }
    list.push(doc);
}
async function closeCursor(cursor: { close?: () => Promise<void> }): Promise<void> {
    if (typeof cursor.close === 'function') await cursor.close();
}
function ordered(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(ordered);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, ordered(item)]));
    return value;
}
export function migrationHash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(ordered(BSON.EJSON.serialize(value, { relaxed: false })))).digest('hex');
}
function same(left: unknown, right: unknown): boolean { return migrationHash(left) === migrationHash(right); }
function deterministicId(...scope: string[]): ObjectId { return new ObjectId(migrationHash(scope).slice(0, 24)); }
function protectedFacts(
    snapshot: MigrationSnapshot,
    mutations: readonly MigrationMutation[],
    extraProtectedHashes?: Partial<Record<MigrationCollection, readonly string[]>>,
): MigratePlan['protected'] {
    const targetsByCollection = new Map<MigrationCollection, Set<string>>(
        SET_MIGRATE_COLLECTIONS.map((collection) => [collection, new Set<string>()]),
    );
    for (const item of mutations) targetsByCollection.get(item.collection)!.add(item.id.toHexString());
    return Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((collection) => {
        const targets = targetsByCollection.get(collection)!;
        const hashes: string[] = extraProtectedHashes?.[collection] ? [...extraProtectedHashes[collection]!] : [];
        for (const row of snapshot[collection]) {
            if (!(row._id instanceof ObjectId) || !targets.has(row._id.toHexString())) {
                hashes.push(migrationHash(row));
            }
        }
        hashes.sort();
        return [collection, { count: hashes.length, hash: migrationHash(hashes) }];
    })) as MigratePlan['protected'];
}
export function migrationFingerprint(plan: Omit<MigratePlan, 'fingerprint'> | MigratePlan): string {
    const { fingerprint: _fingerprint, ...body } = plan as MigratePlan;
    return migrationHash(body);
}
function mutation(collection: MigrationCollection, before: Document | null, after: Document): MigrationMutation {
    return { collection, id: oid(after._id, '_id'), before, after };
}
function uniqueBy(rows: Document[], key: (row: Document) => string, label: string): Map<string, Document> {
    const result = new Map<string, Document>();
    for (const row of rows) {
        const value = key(row);
        if (result.has(value)) fail(`set_migrate_duplicate_${label}:${value}`);
        result.set(value, row);
    }
    return result;
}
function recordTime(row: Document): Date { return setRecordAcceptedAt(oid(row._id, 'record_id'), row.setAcceptedAt); }
function recordLowerBound(row: Document, date: Date): number {
    return row.setAcceptedAt === undefined ? Math.floor(+date / 1000) * 1000 : +date;
}
function parsedConfig(doc: Document): Document {
    let config: unknown;
    try {
        config = typeof doc.config === 'string' ? yaml.load(doc.config) : doc.config;
    } catch (cause) {
        throw new TypeError(`set_migrate_problem_config_parse_invalid:${doc.docId}`, { cause });
    }
    return object(config, 'problem_config');
}
function officialBody(record: Document, kind: string): unknown {
    if (typeof record.code !== 'string') fail('set_migrate_official_body_missing');
    if (kind === 'subjective') return { main: record.code };
    let body: unknown;
    try {
        body = kind === 'program_fill' ? JSON.parse(record.code) : yaml.load(record.code);
    } catch (cause) {
        throw new TypeError(`set_migrate_official_body_parse_invalid:${record._id}`, { cause });
    }
    const answer = object(body, 'official_body');
    if (Object.values(answer).some((value) => typeof value !== 'string' && (!Array.isArray(value) || !value.every((part) => typeof part === 'string')))) {
        fail('set_migrate_official_body_invalid');
    }
    return answer;
}

function equivalentScore(left: number, right: number, terms = 1): boolean {
    // Legacy and current scoring multiply/divide and sum in different orders.
    return Math.abs(left - right) <= Number.EPSILON * Math.max(1, Math.abs(left), Math.abs(right)) * Math.max(1, terms) * 4;
}

/** Legacy displayed totals use three different fields; normalize once, retaining the source field in provenance. */
function historicalScore(contest: Document, status: Document, pids: number[], hasFacts: boolean) {
    const rule = contest.rule as LegacyContestRule;
    const sourceScoreField = rule === 'homework' ? 'penaltyScore' : rule === 'acm' ? 'accept' : 'score';
    const rawDetail = status.detail === undefined && !hasFacts ? {} : object(status.detail, 'status_detail');
    const total = status[sourceScoreField] === undefined && !hasFacts ? 0 : number(status[sourceScoreField], `status_${sourceScoreField}`);
    const detail: Record<number, Document> = {};
    for (const [key, value] of Object.entries(rawDetail)) {
        const item = object(value, 'status_detail_item');
        const pid = Number(key);
        if (!pids.includes(pid) || item.pid !== pid) fail('set_migrate_detail_pid_conflict');
        const statusCode = number(item.status, 'detail_status');
        const weight = contest.score?.[pid] || 100;
        const score = rule === 'acm' ? Number(statusCode === STATUS.STATUS_ACCEPTED)
            : rule === 'homework' ? number(item.penaltyScore, 'detail_penaltyScore')
                : rule === 'ledo' ? (number(item.penaltyScore, 'detail_penaltyScore') * weight) / 100
                    : (number(item.score, 'detail_score') * weight) / 100;
        const rid = oid(item.rid, 'detail_rid');
        const acceptedAt = rule === 'exam' || rule === 'homework' ? setRecordAcceptedAt(rid, item.setAcceptedAt) : rid.getTimestamp();
        detail[pid] = { pid, score, status: statusCode, rid, acceptedAt };
        if (rule === 'acm') {
            detail[pid].penalty = number(item.penalty, 'detail_penalty');
            detail[pid].real = number(item.real, 'detail_real');
            const naccept = legacyAcmWrongAttempts(item.penalty, item.naccept);
            if (naccept === null) fail('set_migrate_stored_penalty_conflict');
            detail[pid].naccept = naccept;
        }
    }
    if (!equivalentScore(Object.values(detail).reduce((sum, item) => sum + item.score, 0), total, pids.length)) fail('set_migrate_stored_score_detail_conflict');
    const accept = rule === 'acm' ? total : 0;
    const penaltySeconds = rule === 'acm' ? (status.time === undefined && !hasFacts ? 0 : number(status.time, 'status_time')) : 0;
    if (rule === 'acm' && Object.values(detail).reduce((sum, item) => sum + (item.score ? item.penalty + item.real : 0), 0) !== penaltySeconds) {
        fail('set_migrate_stored_penalty_conflict');
    }
    return { total, detail, accept, penaltySeconds, sourceScoreField };
}

function planParticipant(
    problemsByPid: Map<number, Document[]>, contest: Document, config: SetConfig, status: Document,
    key: string, allRecords: Document[], statusCollection: 'document.status' | 'contest.teamStatuses', now: Date,
): { mutations: MigrationMutation[]; participant?: MigrationParticipant } {
    const tid = oid(contest.docId, 'contest_docId');
    const pool = ids(contest.pids, 'contest_pids');
    const journal: Document[] = status.journal === undefined ? [] : Array.isArray(status.journal)
        ? status.journal.map((row) => object(row, 'journal')) : fail('set_migrate_invalid_journal');
    const floor = status.examJournalAfter;
    if (floor !== undefined) oid(floor, 'examJournalAfter');
    const currentRecords = allRecords.filter((row) => !floor || oid(row._id, 'record_id').toHexString() > floor.toHexString());
    const frozenAcm = contest.rule === 'acm' && contest.lockAt instanceof Date && contest.lockAt < now && !contest.unlocked;
    const hasFacts = currentRecords.length > 0 || journal.length > 0 || Object.keys(status.detail ?? {}).length > 0
        || (frozenAcm && Object.keys(status.display ?? {}).length > 0)
        || ['score', 'penaltyScore', 'accept', 'time'].some((field) => status[field] !== undefined && number(status[field], `status_${field}`) !== 0);
    const proof = proveLegacyRound({
        rule: contest.rule, beginAt: contest.beginAt, endAt: contest.endAt, now,
        startAt: status.startAt, finalizedAt: status.paperFinalizedAt, attemptsUsed: status.examAttemptsUsed,
        hasIssuedPaper: status.issuedPaperPids !== undefined || status.issuedStatements !== undefined,
        personalLimitHours: config.settings.personalLimit.hours, hasOfficialFacts: hasFacts, hasJournalFloor: floor instanceof ObjectId,
    });
    if (!proof) return { mutations: [] };
    const expected = config.settings.draw.enabled && config.settings.draw.quotas
        ? parseFrozenExamPaperPids(status.examPaperPids, config.settings.draw.quotas) : pool;
    const pids = resolveLegacyIssuedPids(expected, status, config.settings.draw.enabled);
    if (pids.some((pid) => !pool.includes(pid))) fail('set_migrate_paper_outside_pool');
    const roundId = deterministicId('set-round-v1', contest.domainId, tid.toHexString(), key, String(proof.roundNo));
    const recordsById = uniqueBy(currentRecords, (row) => oid(row._id, 'record_id').toHexString(), 'record');
    const journalById = uniqueBy(journal, (row) => oid(row.rid, 'journal_rid').toHexString(), 'journal');
    const team = statusCollection === 'contest.teamStatuses';
    const source = frozenAcm && hasFacts
        ? replayLegacyAcm({ beginAt: contest.beginAt, pids }, journal, status, team, contest.lockAt, proof.closedAt ?? now)
        : status;
    if (!source) fail('set_migrate_frozen_acm_journal_conflict');
    const history = historicalScore(contest, source, pids, hasFacts);
    // Individual ACM ties followed journal insertion order. Team ties already use the Record ID.
    const acmOrder = contest.rule === 'acm' && !team
        ? new Map([...journalById.keys()].map((rid, index) => [rid, index])) : null;
    const incompleteReasons = new Set<string>();
    for (const item of journal) {
        if (floor && oid(item.rid, 'journal_rid').toHexString() <= floor.toHexString()) fail('set_migrate_journal_before_floor');
        const record = recordsById.get(item.rid.toHexString());
        if (!record) {
            incompleteReasons.add('missing_record');
            continue;
        }
        // Older exam writers left pid-0 waiting placeholders after grading. Keep the
        // stored grade locked; migration must not silently repair historical marks.
        if (contest.rule === 'exam' && item.pid === 0 && item.status === STATUS.STATUS_WAITING && item.score === 0
            && item.subtasks == null && item.lang == null && item.manual !== true
            && !Object.values(history.detail).some((detail) => detail.rid.equals(item.rid))) {
            incompleteReasons.add('exam_waiting_placeholder');
            continue;
        }
        // Strict IOI's legacy stat mutates journal entries into accumulated subtask scores.
        // ACM journals retain verdicts; their raw points and subtasks were not used.
        if (record.pid !== item.pid || (contest.rule !== 'strictioi' && (record.status !== item.status
            || (contest.rule !== 'acm' && (record.score !== item.score || !same(record.subtasks ?? {}, item.subtasks ?? {})))))) {
            fail('set_migrate_record_journal_conflict');
        }
    }
    for (const item of Object.values(history.detail)) if (!recordsById.has(item.rid.toHexString())) incompleteReasons.add('missing_record');
    const mutations: MigrationMutation[] = [];
    const recordMutationById = new Map<string, MigrationMutation>();
    const attempts: CodeAttempt[] = [];
    const answers: OfficialAnswer[] = [];
    const unboundRecordIds = new Set<string>();
    const codePids = new Set<number>();
    const weights = new Map<number, number>();
    const problemByPid = new Map<string, Document>();
    for (const pid of pids) {
        const list = problemsByPid.get(pid);
        if (!list || !list.length) continue;
        if (list.length > 1) fail(`set_migrate_duplicate_problem:${pid}`);
        problemByPid.set(String(pid), list[0]);
    }
    const facts = new Map<number, ReturnType<typeof setProblemFact>>();
    for (const pid of pids) {
        const problem = problemByPid.get(String(pid));
        if (!problem) fail(`set_migrate_problem_missing:${pid}`);
        const fact = setProblemFact({ ...problem, config: problem.problemKind === 'program_fill' ? parsedConfig(problem) : problem.config });
        facts.set(pid, fact);
        if (fact.judged) codePids.add(pid);
        weights.set(pid, contest.score?.[pid] === undefined ? 100 : number(contest.score[pid], 'problem_weight'));
    }
    const precisePids = new Set(currentRecords.filter((row) => row.setAcceptedAt !== undefined).map((row) => row.pid));
    for (const record of currentRecords) {
        if (!Number.isSafeInteger(record.pid) || record.pid <= 0) fail('set_migrate_record_pid_invalid');
        if (record.setRoundId !== undefined || record.setLegacyAcmOrder !== undefined
            || record.setAnswerVersion !== undefined || record.setAnswerOperationId !== undefined
            || record.setCodeOperation !== undefined || record.setAutoSaveId !== undefined || record.setAutoSaveHash !== undefined
            || (record.setAcceptedAt !== undefined && contest.rule !== 'exam' && contest.rule !== 'homework')) {
            fail('set_migrate_record_already_bound');
        }
        const entry = journalById.get(record._id.toHexString());
        if (!entry) fail('set_migrate_record_missing_from_journal');
        const manualPending = record.manualPending === true && facts.get(record.pid)?.kind === 'subjective'
            && record.status === STATUS.STATUS_WAITING && record.score === 0 && record.manualGrade === undefined;
        if (record.manualPending && !manualPending) fail('set_migrate_manual_pending_invalid');
        if (!manualPending && [STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED].includes(record.status)) {
            fail('set_migrate_pending_record');
        }
        const acceptedAt = recordTime(record);
        if (record.setAcceptedAt !== undefined) {
            const selected = history.detail[record.pid]?.rid.equals(record._id);
            const receipts = [entry.setAcceptedAt, selected ? status.detail[record.pid].setAcceptedAt : undefined];
            if (receipts.some((time) => time !== undefined && +setRecordAcceptedAt(record._id, time) !== +acceptedAt)) {
                fail('set_migrate_record_time_conflict');
            }
            if (selected) history.detail[record.pid].acceptedAt = acceptedAt;
        }
        number(record.score, 'record_score');
        number(record.status, 'record_status');
        const beforeWindow = acceptedAt.getTime() < recordLowerBound(record, contest.beginAt);
        if (beforeWindow && proof.state === 'closed' && contest.rule !== 'exam'
            && config.settings.personalLimit.hours === null && status.startAt instanceof Date
            && recordLowerBound(record, status.startAt) <= acceptedAt.getTime()) {
            // The current schedule cannot prove the window of these older submissions.
            // Keep their original rows and score without inventing a new start time.
            incompleteReasons.add('record_before_current_window');
            unboundRecordIds.add(record._id.toHexString());
            continue;
        }
        if (beforeWindow || acceptedAt.getTime() < recordLowerBound(record, proof.startedAt) || acceptedAt > now
            || (proof.closedAt && acceptedAt > proof.closedAt)) fail('set_migrate_record_time_conflict');
        if (!pids.includes(record.pid)) {
            if (config.settings.draw.enabled) fail('set_migrate_record_outside_paper');
            // Removed historical questions have no provable place in today's paper.
            // Preserve these Records unchanged and lock the closed stored result.
            incompleteReasons.add('record_outside_paper');
            unboundRecordIds.add(record._id.toHexString());
            continue;
        }
        // With mixed precision a missing timestamp must stay missing. A whole second cannot order a same-second exact receipt.
        const recordMutation = mutation('record', record, { ...record, setRoundId: roundId,
            ...(acmOrder ? { setLegacyAcmOrder: acmOrder.get(record._id.toHexString()) } : {}),
            ...(precisePids.has(record.pid) ? {} : { setAcceptedAt: acceptedAt }) });
        if (codePids.has(record.pid)) {
            const eligible = judgedSetAttempts([recordMutation.after]);
            if (!eligible.length && record.status !== STATUS.STATUS_CANCELED) incompleteReasons.add('missing_judge_completion');
            attempts.push(...eligible);
        }
        mutations.push(recordMutation);
        recordMutationById.set(record._id.toHexString(), recordMutation);
    }
    const submittedByPid = new Map<number, Document[]>();
    for (const record of currentRecords) {
        if (record.status === STATUS.STATUS_CANCELED || unboundRecordIds.has(record._id.toHexString())) continue;
        pushIndexed(submittedByPid, record.pid, record);
    }
    for (const [pid, fact] of facts) {
        if (fact.judged) continue;
        const selected = history.detail[pid];
        if (!selected) continue;
        const selectedRecord = recordsById.get(selected.rid.toHexString());
        if (!selectedRecord) {
            incompleteReasons.add('missing_record');
            continue;
        }
        if (unboundRecordIds.has(selectedRecord._id.toHexString())) continue;
        const submitted = (submittedByPid.get(pid) ?? [])
            .sort((a, b) => +recordTime(a) - +recordTime(b) || a._id.toHexString().localeCompare(b._id.toHexString()));
        // The new manual-save answer is the current formal body. A frozen or best-only
        // legacy detail cannot silently replace a later, different formal submission.
        if (!submitted.length || !selectedRecord._id.equals(submitted[submitted.length - 1]._id)) fail('set_migrate_official_selection_not_latest');
        let historyRecords: Document[];
        if (config.settings.codePolicy === 'highest') {
            historyRecords = [];
            let bestScore = -Infinity;
            for (const record of submitted) {
                if (!historyRecords.length || record.score > bestScore) {
                    historyRecords.push(record);
                    bestScore = record.score;
                }
            }
        } else {
            historyRecords = submitted;
        }
        if (!historyRecords[historyRecords.length - 1]?._id.equals(selectedRecord._id)) fail('set_migrate_official_selection_ambiguous');
        for (const [index, record] of historyRecords.entries()) {
            const version = index + 1;
            const operationId = `migration:${roundId.toHexString()}:${pid}:${record._id.toHexString()}`;
            const answer: OfficialAnswer = {
                pid, body: officialBody(record, fact.kind), rawScore: record.score, status: record.status, rid: record._id.toHexString(),
                acceptedAt: recordTime(record), version, operationId,
            };
            const recordChange = recordMutationById.get(record._id.toHexString());
            if (!recordChange) fail('set_migrate_answer_record_missing');
            recordChange.after.setAnswerVersion = version;
            recordChange.after.setAnswerOperationId = operationId;
            const fingerprint = createHash('sha256').update(stableAnswerBody({ kind: fact.kind,
                items: [{ pid, body: answer.body, baseVersion: version - 1 }] })).digest('hex');
            mutations.push(mutation('contest.answerOperations', null, {
                _id: deterministicId('set-answer-operation-v1', operationId),
                domainId: contest.domainId, tid, roundId, participantKey: key, uid: record.uid,
                operationId, kind: fact.kind, fingerprint, acceptedAt: answer.acceptedAt, state: 'complete',
                planned: { changed: [answer], unchanged: [] }, result: { changed: [pid], unchanged: [], versions: { [pid]: version } },
            }));
            if (record._id.equals(selectedRecord._id)) {
                answers.push(answer);
                mutations.push(mutation('contest.answers', null, {
                    _id: deterministicId('set-answer-v1', roundId.toHexString(), String(pid)),
                    domainId: contest.domainId, roundId, ...answer,
                }));
            }
        }
    }
    const complete = incompleteReasons.size === 0;
    if (!complete && proof.state === 'open') fail('set_migrate_open_round_incomplete');
    if (complete) {
        const score = roundTotal(config.settings, pids, answers, attempts, weights, codePids, contest.rule === 'acm' ? contest.beginAt : proof.startedAt);
        if (!equivalentScore(score.total, history.total, pids.length) || score.accept !== history.accept || score.penaltySeconds !== history.penaltySeconds
            || score.problems.some((problem) => !equivalentScore(problem.score, history.detail[problem.pid]?.score ?? 0))) {
            fail('set_migrate_score_not_equivalent');
        }
    }
    const round: Document = {
        _id: roundId, domainId: contest.domainId, tid, participantKey: key,
        roundNo: proof.roundNo, state: proof.state, startedAt: proof.startedAt, closedAt: proof.closedAt,
        ...(proof.state === 'open' ? { openSlot: key } : {}),
        ...(contest.rule === 'acm' ? { scoreStartedAt: contest.beginAt } : {}),
        ...(status.issuedStatements !== undefined ? { issuedStatements: status.issuedStatements } : {}),
        paperPids: pids, total: history.total, detail: history.detail, accept: history.accept,
        judgePending: answers.some((answer) => answer.status === STATUS.STATUS_WAITING),
        penaltySeconds: history.penaltySeconds, scoreRevision: config.revision, passed: roundPassed(config.settings, history.total),
        legacy: {
            sourceRule: contest.rule, sourceStatusId: status._id, sourceScoreField: history.sourceScoreField,
            startedAtSource: proof.startedAtSource, missingRounds: proof.missingRounds,
            incompleteHistory: !complete, scoreLocked: !complete,
            ...(complete ? {} : { incompleteReasons: [...incompleteReasons].sort() }),
        },
    };
    mutations.push(mutation('contest.rounds', null, round));
    mutations.push(mutation(statusCollection, status, {
        ...status,
        setRoundId: roundId, setRoundNo: proof.roundNo, setRoundClosedAt: proof.closedAt, setScoreRevision: config.revision,
        score: history.total, accept: history.accept, time: history.penaltySeconds, detail: history.detail, display: { ...history.detail },
    }));
    return {
        mutations,
        participant: { tid: tid.toHexString(), participantKey: key, roundNo: proof.roundNo, missingRounds: proof.missingRounds, scoreLocked: !complete, total: history.total },
    };
}

function validateMigrationScope(scope: MigrationScope): Set<string> {
    if (!scope.domainId || !scope.tids.length) fail('set_migrate_scope_invalid');
    const tidHexSet = new Set(scope.tids.map((tid) => oid(tid, 'tid').toHexString()));
    if (tidHexSet.size !== scope.tids.length) fail('set_migrate_scope_invalid');
    return tidHexSet;
}

function buildMigrationPlanCore(
    snapshot: MigrationSnapshot,
    scope: MigrationScope,
    identity: Pick<MigrateStore, 'databaseName' | 'connectionFingerprint'>,
    now: Date,
): { plan: MigratePlan; existingIdsByCollection: Record<MigrationCollection, Set<string>> } {
    validateMigrationScope(scope);
    const contestsByTid = new Map<string, Document[]>();
    const problemsByPid = new Map<number, Document[]>();
    for (const row of snapshot.document) {
        if (row.domainId !== scope.domainId) continue;
        if (row.docType === 30 && row.docId instanceof ObjectId) pushIndexed(contestsByTid, row.docId.toHexString(), row);
        else if (row.docType === 10 && typeof row.docId === 'number') pushIndexed(problemsByPid, row.docId, row);
    }
    const roundTids = new Set<string>();
    for (const row of snapshot['contest.rounds']) {
        if (row.domainId === scope.domainId && row.tid instanceof ObjectId) roundTids.add(row.tid.toHexString());
    }
    const docStatusesByTid = new Map<string, Document[]>();
    for (const row of snapshot['document.status']) {
        if (row.domainId === scope.domainId && row.docType === 30 && row.docId instanceof ObjectId) {
            pushIndexed(docStatusesByTid, row.docId.toHexString(), row);
        }
    }
    const teamStatusesByTid = new Map<string, Document[]>();
    for (const row of snapshot['contest.teamStatuses']) {
        if (row.domainId === scope.domainId && row.contestId instanceof ObjectId) {
            pushIndexed(teamStatusesByTid, row.contestId.toHexString(), row);
        }
    }
    const recordsByTid = new Map<string, Document[]>();
    for (const row of snapshot.record) {
        if (row.domainId === scope.domainId && row.contest instanceof ObjectId) {
            pushIndexed(recordsByTid, row.contest.toHexString(), row);
        }
    }
    const teamsByContestTeam = new Map<string, Document[]>();
    for (const row of snapshot['contest.teams']) {
        if (row.domainId === scope.domainId && row.contestId instanceof ObjectId && row.teamId instanceof ObjectId) {
            pushIndexed(teamsByContestTeam, `${row.contestId.toHexString()}:${row.teamId.toHexString()}`, row);
        }
    }
    const existingIdsByCollection = Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((collection) => {
        const idSet = new Set<string>();
        for (const row of snapshot[collection]) {
            if (row._id instanceof ObjectId) idSet.add(row._id.toHexString());
        }
        return [collection, idSet];
    })) as Record<MigrationCollection, Set<string>>;
    const plan: MigratePlan = {
        schemaVersion: 1, databaseName: identity.databaseName, connectionFingerprint: identity.connectionFingerprint, scope, now,
        diagnostics: [], participants: [], mutations: [],
        protected: {} as MigratePlan['protected'], fingerprint: '',
    };
    for (const tid of scope.tids) {
        const tidHex = tid.toHexString();
        try {
            const contests = contestsByTid.get(tidHex) ?? [];
            if (contests.length !== 1) fail('set_migrate_contest_missing_or_duplicate');
            const contest = contests[0];
            if (!LEGACY_CONTEST_RULES.includes(contest.rule)) fail('set_legacy_rule_unknown');
            if (contest.setConfig !== undefined) fail('set_migrate_config_already_present');
            if (roundTids.has(tidHex)) fail('set_migrate_rounds_already_present');
            const config = mapLegacyContest(contest);
            if (!(contest.beginAt instanceof Date) || !(contest.endAt instanceof Date) || !Number.isFinite(contest.beginAt.getTime())
                || !Number.isFinite(contest.endAt.getTime()) || contest.beginAt >= contest.endAt) fail('set_migrate_invalid_window');
            if (contest.rule === 'acm' && contest.lockAt != null && (!(contest.lockAt instanceof Date) || !Number.isFinite(+contest.lockAt))) {
                fail('set_migrate_invalid_lockAt');
            }
            const pool = ids(contest.pids, 'contest_pids');
            const poolKinds = new Map<number, ProblemKind>();
            const poolFacts: SetProblemFact[] = [];
            for (const pid of pool) {
                const problems = problemsByPid.get(pid) ?? [];
                if (problems.length !== 1) fail(`set_migrate_problem_missing_or_duplicate:${pid}`);
                const problem = problems[0];
                const fact = setProblemFact({ ...problem, config: problem.problemKind === 'program_fill' ? parsedConfig(problem) : problem.config });
                poolKinds.set(pid, fact.kind);
                poolFacts.push(fact);
                if (contest.score?.[pid] !== undefined && number(contest.score[pid], 'problem_weight') <= 0) fail('set_migrate_legacy_weight_unmapped');
            }
            assertSetCombination(config.settings, poolFacts);
            if (config.settings.draw.enabled && config.settings.draw.quotas) assertExamPaperPoolSatisfiesQuotas(pool, poolKinds, config.settings.draw.quotas);
            const isTeam = contest.participationMode === 'team';
            if (isTeam && contest.rule !== 'acm') fail('set_migrate_team_rule_invalid');
            const statusCollection = isTeam ? 'contest.teamStatuses' : 'document.status';
            const statuses = (isTeam ? teamStatusesByTid.get(tidHex) : docStatusesByTid.get(tidHex)) ?? [];
            const keyFor = (row: Document) => isTeam ? `t:${oid(row.teamId, 'teamId').toHexString()}` : `u:${number(row.uid, 'uid')}`;
            const byKey = uniqueBy(statuses, keyFor, 'participant');
            const records = recordsByTid.get(tidHex) ?? [];
            const recordsByParticipantKey = new Map<string, Document[]>();
            for (const record of records) {
                const key = isTeam ? `t:${oid(record.contestTeamId, 'contestTeamId').toHexString()}` : `u:${number(record.uid, 'uid')}`;
                if (!byKey.has(key)) fail(`set_migrate_record_status_missing:${key}`);
                pushIndexed(recordsByParticipantKey, key, record);
            }
            for (const [key, status] of byKey) {
                try {
                    if (isTeam) {
                        const teams = teamsByContestTeam.get(`${tidHex}:${oid(status.teamId, 'teamId').toHexString()}`) ?? [];
                        if (teams.length !== 1) fail('set_migrate_team_missing_or_duplicate');
                    }
                    const participantRecords = recordsByParticipantKey.get(key) ?? [];
                    const result = planParticipant(problemsByPid, contest, config, status, key, participantRecords, statusCollection, now);
                    plan.mutations.push(...result.mutations);
                    if (result.participant) plan.participants.push(result.participant);
                } catch (error) {
                    plan.diagnostics.push({ tid: tidHex, participantKey: key, code: error instanceof Error ? error.message : String(error) });
                }
            }
            // Activate canonical config only after all records, answers, rounds and statuses are in place.
            plan.mutations.push(mutation('document', contest, { ...contest, setConfig: config }));
        } catch (error) {
            plan.diagnostics.push({ tid: tidHex, code: error instanceof Error ? error.message : String(error) });
        }
    }
    return { plan, existingIdsByCollection };
}

function finalizeMigrationPlan(
    plan: MigratePlan,
    snapshot: MigrationSnapshot,
    existingIdsByCollection: Record<MigrationCollection, Set<string>>,
    extraProtectedHashes?: Partial<Record<MigrationCollection, readonly string[]>>,
): MigratePlan {
    const seen = new Set<string>();
    for (const item of plan.mutations) {
        const key = `${item.collection}:${item.id.toHexString()}`;
        if (seen.has(key)) plan.diagnostics.push({ tid: '', code: `set_migrate_duplicate_target:${key}` });
        seen.add(key);
        if (!item.before && existingIdsByCollection[item.collection].has(item.id.toHexString())) {
            plan.diagnostics.push({ tid: '', code: `set_migrate_target_exists:${key}` });
        }
    }
    plan.protected = protectedFacts(snapshot, plan.mutations, extraProtectedHashes);
    plan.fingerprint = migrationFingerprint(plan);
    return plan;
}

/** Reads real source rows. A diagnostic makes the entire plan non-applicable. */
export function planMigration(snapshot: MigrationSnapshot, scope: MigrationScope, identity: Pick<MigrateStore, 'databaseName' | 'connectionFingerprint'>, now: Date): MigratePlan {
    const { plan, existingIdsByCollection } = buildMigrationPlanCore(snapshot, scope, identity, now);
    return finalizeMigrationPlan(plan, snapshot, existingIdsByCollection);
}

export function assertMigrationPlan(plan: MigratePlan): void {
    if (Number(plan.schemaVersion) !== 1 || migrationFingerprint(plan) !== plan.fingerprint) fail('set_migrate_fingerprint_invalid');
    if (plan.diagnostics.length) fail('set_migrate_plan_has_diagnostics');
}
async function inspectState(store: MigrateStore, plan: MigratePlan, afterOnly: boolean): Promise<Map<MigrationCollection, Map<string, Document>>> {
    assertMigrationPlan(plan);
    if (store.databaseName !== plan.databaseName || store.connectionFingerprint !== plan.connectionFingerprint) fail('set_migrate_connection_mismatch');
    if (store.inspectStateFromStream) return store.inspectStateFromStream(plan, afterOnly);
    const snapshot = await store.snapshot();
    if (!same(protectedFacts(snapshot, plan.mutations), plan.protected)) fail('set_migrate_non_target_changed');
    const indexes = new Map(SET_MIGRATE_COLLECTIONS.map((collection) => [collection,
        uniqueBy(snapshot[collection].filter((row) => row._id instanceof ObjectId), (row) => row._id.toHexString(), 'target'),
    ]));
    for (const item of plan.mutations) {
        const current = indexes.get(item.collection)!.get(item.id.toHexString()) ?? null;
        if (!same(current, item.after) && (afterOnly || !same(current, item.before))) fail(`set_migrate_target_changed:${item.collection}:${item.id.toHexString()}`);
    }
    return indexes;
}
export async function applyMigration(store: MigrateStore, plan: MigratePlan, gates: MigrationGates): Promise<{ written: number; kept: number }> {
    assertMigrationPlan(plan);
    if (gates.serviceStopped !== true || gates.backupConfirmed !== plan.fingerprint || gates.fingerprint !== plan.fingerprint
        || gates.confirm !== `APPLY:set-migrate:${plan.databaseName}:${plan.fingerprint}`) fail('set_migrate_confirmation_required');
    const current = await inspectState(store, plan, false);
    let written = 0;
    let kept = 0;
    for (const item of plan.mutations) {
        const existing = current.get(item.collection)!.get(item.id.toHexString()) ?? null;
        if (same(existing, item.after)) {
            kept += 1;
            continue;
        }
        if (!await store.compareAndSwap(item)) fail(`set_migrate_cas_failed:${item.collection}:${item.id.toHexString()}`);
        written += 1;
    }
    await verifyMigration(store, plan);
    return { written, kept };
}
export async function verifyMigration(store: MigrateStore, plan: MigratePlan): Promise<{ targets: number; participants: number }> {
    await inspectState(store, plan, true);
    return { targets: plan.mutations.length, participants: plan.participants.length };
}

export function assertMigrationConnection(uri: string, databaseName: string): string {
    if (!uri || !databaseName || !/^[A-Za-z0-9_-]+$/.test(databaseName) || ['admin', 'config', 'local'].includes(databaseName)) fail('set_migrate_database_invalid');
    const parsed = new URL(uri);
    if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol) || decodeURIComponent(parsed.pathname) !== `/${databaseName}`) fail('set_migrate_explicit_database_required');
    return migrationHash({ uri, databaseName });
}
export function mongoMigrateStore(db: Db, connectionFingerprint: string): MigrateStore {
    return {
        databaseName: db.databaseName, connectionFingerprint,
        async snapshot() {
            return Object.fromEntries(await Promise.all(SET_MIGRATE_COLLECTIONS.map(async (name) => [name, await db.collection(name).find({}).toArray()]))) as MigrationSnapshot;
        },
        async planFromStream(scope, identity, now) {
            const scopeTidHexSet = validateMigrationScope(scope);
            const inScopeSnapshot = Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((name) => [name, []])) as MigrationSnapshot;
            const outOfScopeHashes = Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((name) => [name, []])) as Record<MigrationCollection, string[]>;
            const neededPids = new Set<number>();
            const previewCursor = db.collection('document').find({
                docType: 30,
                domainId: scope.domainId,
                docId: { $in: scope.tids },
            });
            try {
                for await (const doc of previewCursor) {
                    if (doc.docType === 30 && doc.domainId === scope.domainId && doc.docId instanceof ObjectId && scopeTidHexSet.has(doc.docId.toHexString())) {
                        if (Array.isArray(doc.pids)) {
                            for (const pid of doc.pids) {
                                if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) neededPids.add(pid);
                            }
                        }
                    }
                }
            } finally {
                await closeCursor(previewCursor);
            }
            const streamInto = async (collection: MigrationCollection, keep: (doc: Document) => boolean) => {
                const cursor = db.collection(collection).find({});
                try {
                    for await (const doc of cursor) {
                        if (keep(doc)) inScopeSnapshot[collection].push(doc);
                        else outOfScopeHashes[collection].push(migrationHash(doc));
                    }
                } finally {
                    await closeCursor(cursor);
                }
            };
            await streamInto('document', (doc) => {
                if (doc.docType === 30 && doc.domainId === scope.domainId && doc.docId instanceof ObjectId && scopeTidHexSet.has(doc.docId.toHexString())) {
                    if (Array.isArray(doc.pids)) {
                        for (const pid of doc.pids) {
                            if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && !neededPids.has(pid)) {
                                fail('set_migrate_source_changed_during_plan');
                            }
                        }
                    }
                    return true;
                }
                return doc.docType === 10 && doc.domainId === scope.domainId && typeof doc.docId === 'number' && neededPids.has(doc.docId);
            });
            await streamInto('document.status', (doc) => (
                doc.docType === 30 && doc.domainId === scope.domainId && doc.docId instanceof ObjectId && scopeTidHexSet.has(doc.docId.toHexString())
            ));
            await streamInto('record', (doc) => (
                doc.domainId === scope.domainId && doc.contest instanceof ObjectId && scopeTidHexSet.has(doc.contest.toHexString())
            ));
            await streamInto('vigil.paper_draft', () => false);
            await streamInto('contest.teams', (doc) => (
                doc.domainId === scope.domainId && doc.contestId instanceof ObjectId && scopeTidHexSet.has(doc.contestId.toHexString())
            ));
            await streamInto('contest.teamStatuses', (doc) => (
                doc.domainId === scope.domainId && doc.contestId instanceof ObjectId && scopeTidHexSet.has(doc.contestId.toHexString())
            ));
            await streamInto('contest.rounds', (doc) => (
                doc.domainId === scope.domainId && doc.tid instanceof ObjectId && scopeTidHexSet.has(doc.tid.toHexString())
            ));
            const { plan, existingIdsByCollection } = buildMigrationPlanCore(inScopeSnapshot, scope, identity, now);
            const roundTargetIds = plan.mutations
                .filter((item) => item.collection === 'contest.rounds' && !item.before)
                .map((item) => item.id);
            if (roundTargetIds.length) {
                const roundTargetIdSet = new Set(roundTargetIds.map((id) => id.toHexString()));
                const collisionCursor = db.collection('contest.rounds').find({ _id: { $in: roundTargetIds } });
                try {
                    for await (const doc of collisionCursor) {
                        if (!(doc._id instanceof ObjectId)) continue;
                        const idHex = doc._id.toHexString();
                        if (!roundTargetIdSet.has(idHex) || existingIdsByCollection['contest.rounds'].has(idHex)) continue;
                        existingIdsByCollection['contest.rounds'].add(idHex);
                        const docHash = migrationHash(doc);
                        const hashIndex = outOfScopeHashes['contest.rounds'].indexOf(docHash);
                        if (hashIndex < 0) fail('set_migrate_source_changed_during_plan');
                        outOfScopeHashes['contest.rounds'].splice(hashIndex, 1);
                    }
                } finally {
                    await closeCursor(collisionCursor);
                }
            }
            for (const collection of ['contest.answers', 'contest.answerOperations'] as const) {
                const targetIds = new Set(
                    plan.mutations.filter((item) => item.collection === collection).map((item) => item.id.toHexString()),
                );
                const cursor = db.collection(collection).find({});
                try {
                    for await (const doc of cursor) {
                        if (doc._id instanceof ObjectId && targetIds.has(doc._id.toHexString())) {
                            existingIdsByCollection[collection].add(doc._id.toHexString());
                        } else {
                            outOfScopeHashes[collection].push(migrationHash(doc));
                        }
                    }
                } finally {
                    await closeCursor(cursor);
                }
            }
            return finalizeMigrationPlan(plan, inScopeSnapshot, existingIdsByCollection, outOfScopeHashes);
        },
        async inspectStateFromStream(plan, afterOnly) {
            assertMigrationPlan(plan);
            if (db.databaseName !== plan.databaseName || connectionFingerprint !== plan.connectionFingerprint) {
                fail('set_migrate_connection_mismatch');
            }
            const targetsByCollection = new Map<MigrationCollection, Set<string>>(
                SET_MIGRATE_COLLECTIONS.map((collection) => [collection, new Set<string>()]),
            );
            for (const item of plan.mutations) targetsByCollection.get(item.collection)!.add(item.id.toHexString());
            const indexes = new Map<MigrationCollection, Map<string, Document>>();
            const computedProtected = {} as MigratePlan['protected'];
            let duplicateTargetId: string | null = null;
            for (const collection of SET_MIGRATE_COLLECTIONS) {
                const targetIds = targetsByCollection.get(collection)!;
                const targetMap = new Map<string, Document>();
                const protectedHashes: string[] = [];
                const cursor = db.collection(collection).find({});
                try {
                    for await (const row of cursor) {
                        if (row._id instanceof ObjectId && targetIds.has(row._id.toHexString())) {
                            const idHex = row._id.toHexString();
                            if (targetMap.has(idHex)) {
                                if (duplicateTargetId === null) duplicateTargetId = idHex;
                            } else {
                                targetMap.set(idHex, row);
                            }
                        } else {
                            protectedHashes.push(migrationHash(row));
                        }
                    }
                } finally {
                    await closeCursor(cursor);
                }
                protectedHashes.sort();
                computedProtected[collection] = { count: protectedHashes.length, hash: migrationHash(protectedHashes) };
                indexes.set(collection, targetMap);
            }
            if (!same(computedProtected, plan.protected)) fail('set_migrate_non_target_changed');
            if (duplicateTargetId !== null) fail(`set_migrate_duplicate_target:${duplicateTargetId}`);
            for (const item of plan.mutations) {
                const current = indexes.get(item.collection)!.get(item.id.toHexString()) ?? null;
                if (!same(current, item.after) && (afterOnly || !same(current, item.before))) {
                    fail(`set_migrate_target_changed:${item.collection}:${item.id.toHexString()}`);
                }
            }
            return indexes;
        },
        async compareAndSwap(item) {
            const collection = db.collection(item.collection);
            if (!item.before) {
                try {
                    await collection.insertOne(item.after);
                    return true;
                } catch (error) {
                    if ((error as { code?: number }).code === 11000) return false;
                    throw error;
                }
            }
            const result = await collection.replaceOne({ _id: item.id, $expr: { $eq: ['$$ROOT', { $literal: item.before }] } }, item.after);
            return result.matchedCount === 1;
        },
    };
}
export async function connectMigrationStore(uri: string, databaseName: string): Promise<MigrateStore & { close(): Promise<void> }> {
    const connectionFingerprint = assertMigrationConnection(uri, databaseName);
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    try {
        await client.connect();
    } catch (error) {
        await client.close();
        throw error;
    }
    return { ...mongoMigrateStore(client.db(databaseName), connectionFingerprint), close: () => client.close() };
}
