import { randomInt } from 'node:crypto';
import { ObjectId } from 'mongodb';
import {
    asExamPaperDate,
    canRetakeExamPaper as canRetakeAtCurrentScore,
    drawExamPaperPids as drawExamPaperPidsWithRng,
    EXAM_ATTEMPT_PENDING_STATUSES,
    examAttemptsUsed,
    isExamPaperFinalized,
    type ExamPaperContestClock,
    type ExamPaperQuotas,
    type ExamPaperStatusClock,
    type ProblemKind,
} from '@hydrooj/common';

export {
    asExamPaperDate,
    assertExamPaperPoolSatisfiesQuotas,
    assertExamPassScoreFitsPaper,
    assignContestProblemScores,
    canOpenExamPaperAfterFail,
    canStartExamPaper,
    contestProblemScoreWeight,
    countExamPaperPoolByKind,
    EXAM_ATTEMPT_PENDING_STATUSES,
    EXAM_PAPER_FINALIZE_GRACE_MS,
    EXAM_PAPER_HOUR_MS,
    examAttemptScore,
    examAttemptsUsed,
    examDefinitePaperMax,
    examDrawUnitContributions,
    examPaperContributions,
    examPaperDurationMs,
    examPaperPersonalEnd,
    examPaperPidsForCompletion,
    examPaperQuotasEqual,
    examPaperQuotaTotal,
    examScoresForPool,
    examShowsVerdict,
    isExamAttemptJudgePending,
    isExamAttemptPassed,
    isExamPaperDrawEnabled,
    isExamPaperFinalized,
    isExamPaperInWindow,
    isExamPaperStarted,
    isExamPaperUnstartedClosed,
    isExamPaperWindowClosed,
    minContributionsToReach,
    minProblemsToPass,
    minRemainingProblemsToPass,
    normalizeExamPaperPids,
    parseContestProblemScores,
    parseExamAttemptLimit,
    parseExamPaperQuotas,
    parseExamPassScore,
    parseFrozenExamPaperPids,
    projectStudentContestTdoc,
    readExamAttemptLimit,
    readExamPaperQuotas,
    readExamPassScore,
    resolveExamPaperPids,
    scaleByContestProblemScore,
    studentContestProblemPids,
} from '@hydrooj/common';
export type { ExamPaperContestClock, ExamPaperQuotas, ExamPaperStatusClock } from '@hydrooj/common';

/** The workspace and independent submission page bind requests to the same displayed attempt. */
export function legacyExamAttemptTag(status?: ExamPaperStatusClock | null): string | null {
    const startAt = asExamPaperDate(status?.startAt);
    return startAt ? `${startAt.getTime()}.${examAttemptsUsed(status)}` : null;
}

export function legacyExamRoundId(status?: ExamPaperStatusClock | null): string | null {
    const tag = legacyExamAttemptTag(status);
    return tag ? `legacy.${tag}` : null;
}

export function canRetakeExamPaper(
    tdoc: ExamPaperContestClock & { statusRecalcToken?: string }, status: ExamPaperStatusClock | null | undefined, now: Date,
) {
    return tdoc.statusRecalcToken === undefined && canRetakeAtCurrentScore(tdoc, status, now);
}

interface ExamAttemptIdentity {
    startAt?: unknown;
    examJournalAfter?: unknown;
    examAttemptsUsed?: unknown;
    examDraftsClearing?: unknown;
}

export function isExamDraftsClearing(status: { examDraftsClearing?: unknown } | null | undefined): boolean {
    return status?.examDraftsClearing !== undefined;
}

/** A judge update can change the status revision without changing the student's attempt. */
export function isSameExamAttempt(prior: ExamAttemptIdentity | null | undefined, latest: ExamAttemptIdentity | null | undefined): boolean {
    return !isExamDraftsClearing(latest) && matchesExamAttemptIdentity(prior, latest);
}

/** Recovery must verify the attempt even when it still has an outstanding draft clear. */
export function matchesExamAttemptIdentity(prior: ExamAttemptIdentity | null | undefined, latest: ExamAttemptIdentity | null | undefined): boolean {
    if (!prior || !latest || prior.examAttemptsUsed !== latest.examAttemptsUsed) return false;
    const start = asExamPaperDate(prior.startAt);
    if (!start || start.getTime() !== asExamPaperDate(latest.startAt)?.getTime()) return false;
    if (prior.examJournalAfter === undefined) return latest.examJournalAfter === undefined;
    return prior.examJournalAfter instanceof ObjectId && latest.examJournalAfter instanceof ObjectId
        && latest.examJournalAfter.equals(prior.examJournalAfter);
}

/** Before retakes had a clearing flag, an older draft could survive. Locks and grades also move updatedAt. */
export function examStatusAcceptsDraft(
    status: ExamPaperStatusClock | null | undefined,
    draft: { contentAcceptedAt?: Date; createdAt?: Date; updatedAt?: Date },
) {
    const start = asExamPaperDate(status?.startAt);
    if (!start) return true;
    const original = examAttemptsUsed(status) === (isExamPaperFinalized(status) ? 1 : 0);
    const accepted = draft.contentAcceptedAt ?? draft.createdAt ?? (original ? draft.updatedAt : undefined);
    if (accepted === undefined) return original;
    return accepted instanceof Date && accepted >= start;
}

export function examStatusAcceptsJournalRid(tsdoc: { examJournalAfter?: unknown } | null | undefined, rid: ObjectId): boolean {
    const floor = tsdoc?.examJournalAfter;
    if (!(floor instanceof ObjectId)) return true;
    return rid.toHexString() > floor.toHexString();
}

export function examJournalFloorFilter(tsdoc: { examJournalAfter?: unknown } | null | undefined): Record<string, unknown> {
    const floor = tsdoc?.examJournalAfter;
    if (floor instanceof ObjectId) return { examJournalAfter: floor };
    return { examJournalAfter: { $exists: false } };
}

export interface ExamJournalEntry {
    setAcceptedAt?: Date;
    rid: ObjectId;
    pid: number;
    status: number;
    score: number;
    subtasks?: unknown;
    lang?: string;
    manual?: true;
}

export interface ExamJournalRecordFact {
    setAcceptedAt?: Date;
    manualPending?: boolean;
    manualGrade?: unknown;
    _id: ObjectId;
    uid: number;
    pid: unknown;
    status: unknown;
    score?: unknown;
    subtasks?: unknown;
    lang?: unknown;
    contest?: unknown;
}

export function isExamJournalPendingStatus(status: unknown): boolean {
    return typeof status === 'number' && (EXAM_ATTEMPT_PENDING_STATUSES as readonly number[]).includes(status);
}

function assertExamJournalPid(pid: unknown): asserts pid is number {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('exam_journal_pid_invalid');
}

function assertSameRid(left: ObjectId, right: ObjectId): void {
    if (!(left instanceof ObjectId) || !(right instanceof ObjectId) || !left.equals(right)) {
        throw new TypeError('exam_journal_rid_mismatch');
    }
}

export function examJournalEntryFromRecord(rdoc: ExamJournalRecordFact, manual?: boolean): ExamJournalEntry {
    if (!(rdoc._id instanceof ObjectId)) throw new TypeError('exam_journal_rid_invalid');
    assertExamJournalPid(rdoc.pid);
    if (typeof rdoc.status !== 'number' || !Number.isSafeInteger(rdoc.status)) {
        throw new TypeError('exam_journal_status_invalid');
    }
    return {
        rid: rdoc._id,
        ...(rdoc.setAcceptedAt ? { setAcceptedAt: rdoc.setAcceptedAt } : {}),
        pid: rdoc.pid,
        status: rdoc.status,
        score: typeof rdoc.score === 'number' && Number.isFinite(rdoc.score) ? rdoc.score : 0,
        ...(rdoc.subtasks !== undefined ? { subtasks: rdoc.subtasks } : {}),
        ...(typeof rdoc.lang === 'string' ? { lang: rdoc.lang } : {}),
        ...(manual === true || rdoc.manualPending === true || rdoc.manualGrade != null ? { manual: true as const } : {}),
    };
}

export function mergeExamJournalEntry(existing: ExamJournalEntry | undefined, incoming: ExamJournalEntry): ExamJournalEntry {
    if (!incoming || !(incoming.rid instanceof ObjectId)) throw new TypeError('exam_journal_rid_invalid');
    assertExamJournalPid(incoming.pid);
    if (typeof incoming.status !== 'number' || !Number.isSafeInteger(incoming.status)) {
        throw new TypeError('exam_journal_status_invalid');
    }
    if (!existing) return incoming;
    assertSameRid(existing.rid, incoming.rid);
    if (isExamJournalPendingStatus(incoming.status) && !isExamJournalPendingStatus(existing.status)) {
        const pid = Number.isSafeInteger(existing.pid) && existing.pid > 0 ? existing.pid : incoming.pid;
        assertExamJournalPid(pid);
        return { ...existing, pid };
    }
    return incoming;
}

export function rebuildExamJournalFromRecords(
    tsdoc: { uid?: unknown; examJournalAfter?: unknown; journal?: unknown },
    records: readonly ExamJournalRecordFact[],
    expected: { uid: number; contestId: ObjectId },
): ExamJournalEntry[] {
    if (!Number.isSafeInteger(expected.uid) || expected.uid <= 0) throw new TypeError('exam_journal_uid_invalid');
    if (!(expected.contestId instanceof ObjectId)) throw new TypeError('exam_journal_contest_invalid');
    if (tsdoc.uid !== expected.uid) throw new TypeError('exam_journal_uid_mismatch');

    const byRid = new Map<string, ExamJournalRecordFact>();
    for (const rdoc of records) {
        if (!(rdoc._id instanceof ObjectId)) throw new TypeError('exam_journal_rid_invalid');
        if (rdoc.uid !== expected.uid) throw new TypeError('exam_journal_uid_mismatch');
        if (!(rdoc.contest instanceof ObjectId) || !rdoc.contest.equals(expected.contestId)) {
            throw new TypeError('exam_journal_contest_mismatch');
        }
        byRid.set(rdoc._id.toHexString(), rdoc);
    }

    const journal: ExamJournalEntry[] = [];
    const seen = new Set<string>();
    const existing = Array.isArray(tsdoc.journal) ? tsdoc.journal : [];
    for (const raw of existing) {
        if (!raw || typeof raw !== 'object') throw new TypeError('exam_journal_entry_invalid');
        const rid = (raw as { rid?: unknown }).rid;
        if (!(rid instanceof ObjectId)) throw new TypeError('exam_journal_rid_invalid');
        if (!examStatusAcceptsJournalRid(tsdoc, rid)) continue;
        const rdoc = byRid.get(rid.toHexString());
        if (!rdoc) throw new TypeError(`exam_journal_record_missing:${rid.toHexString()}`);
        journal.push(examJournalEntryFromRecord(rdoc, (raw as { manual?: unknown }).manual === true));
        seen.add(rid.toHexString());
    }
    for (const rdoc of records) {
        const hex = rdoc._id.toHexString();
        if (seen.has(hex)) continue;
        if (!examStatusAcceptsJournalRid(tsdoc, rdoc._id)) continue;
        journal.push(examJournalEntryFromRecord(rdoc));
    }
    return journal.sort(
        (left, right) =>
            left.rid.getTimestamp().getTime() - right.rid.getTimestamp().getTime()
            || left.rid.toHexString().localeCompare(right.rid.toHexString()),
    );
}

export function drawExamPaperPids(
    poolPids: readonly number[],
    kinds: ReadonlyMap<number, ProblemKind>,
    quotas: ExamPaperQuotas,
    randomIntFn: (maxExclusive: number) => number = (maxExclusive) => randomInt(maxExclusive),
): number[] {
    return drawExamPaperPidsWithRng(poolPids, kinds, quotas, randomIntFn);
}
