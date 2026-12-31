import {
    examPaperDurationMs, formalSetEnd, hasTeachPaperScores, isExamPaperDrawEnabled, isPlainObject, normalizeExamPaperPids, resolveExamPaperPids,
    STATUS, type ExamPaperStatusClock,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { ContestNotLiveError, localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { requireReady } from '../model/exam-readiness';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';

const logger = new Logger('legacy-paper-start');

export function hasIndividualPaper(tdoc: Tdoc) {
    return !tdoc.setConfig && tdoc.participationMode !== 'team' && hasTeachPaperScores(tdoc.rule);
}

/** Rebuilding an existing journal also needs canceled records to invalidate their previous verdicts. */
export function legacyPersonalRecordScope(tid: ObjectId) {
    return {
        contest: tid,
        contestTeamId: { $exists: false }, virtualAttemptId: { $exists: false }, setRoundId: { $exists: false },
        setPractice: { $exists: false }, setPracticePretest: { $exists: false }, input: { $exists: false },
        hackTarget: { $exists: false },
    };
}

export function legacyOfficialRecordFilter(tid: ObjectId) {
    return {
        ...legacyPersonalRecordScope(tid),
        status: { $nin: [STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED] }, scoreCancellation: { $exists: false },
    };
}

// A zero score alone is also present on an empty status. A per-question detail, even worth zero, is evidence.
export const legacyStatusAnswerEvidence = [
    { paperFinalizedAt: { $exists: true } }, { 'journal.0': { $exists: true } },
    { detail: { $exists: true, $nin: [null, {}] } },
    { score: { $exists: true, $nin: [null, 0] } }, { penaltyScore: { $exists: true, $nin: [null, 0] } },
];

/** Saved answers and queued submissions can predate the first status journal entry. */
export async function hasLegacyAnswer(tdoc: Tdoc, uid: number | { $nin: number[] }) {
    const { domainId, docId: tid } = tdoc;
    const scope = { domainId, uid, pid: { $in: tdoc.pids } };
    const options = { projection: { _id: 1 } };
    const { default: record } = require('../model/record') as typeof import('../model/record');
    const [submission, draft] = await Promise.all([
        record.coll.findOne({ ...scope, ...legacyOfficialRecordFilter(tid) }, options),
        tdoc.rule === 'homework' || tdoc.rule === 'exam'
            ? (require('../model/paper-draft') as typeof import('../model/paper-draft')).coll.findOne({
                ...scope, tid, answers: { $exists: true },
            }, options) : null,
    ]);
    return Boolean(submission || draft);
}

function effectiveLegacyEndAt(tdoc: Pick<Tdoc, 'endAt' | 'legacyDeadline'>): Date {
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) return tdoc.endAt;
    const late = (tdoc as { legacyDeadline?: { late?: Parameters<typeof formalSetEnd>[0] } }).legacyDeadline?.late;
    return late ? formalSetEnd(late, tdoc.endAt) : tdoc.endAt;
}

/** Direct entry can serve the full statement before the participant visits the problem list. */
export async function openLegacyPaperOnEntry(
    domainId: string, tdoc: Tdoc, tsdoc: { attend?: number; startAt?: Date; endAt?: Date } | null | undefined,
    uid: number, contest: Pick<typeof import('../model/contest'), 'isOngoing' | 'setStatus'>,
) {
    const endAt = effectiveLegacyEndAt(tdoc);
    const formalTdoc = endAt === tdoc.endAt ? tdoc : { ...tdoc, endAt };
    if (!hasIndividualPaper(tdoc) || tdoc.rule === 'exam' || tsdoc?.attend !== 1 || !contest.isOngoing(formalTdoc)) return false;
    const duration = examPaperDurationMs(tdoc);
    if (tdoc.rule === 'homework' && duration !== null) return false;
    if (tdoc.rule !== 'homework' && tsdoc.startAt) return false;
    const { startAt, wroteStart } = await startLegacyClock(domainId, formalTdoc, uid, contest.setStatus, tsdoc.startAt);
    if (!wroteStart && tsdoc.startAt?.getTime() === startAt.getTime()) return false;
    tsdoc.startAt = startAt;
    if (duration !== null) tsdoc.endAt = new Date(Math.min(+endAt, +startAt + duration));
    return true;
}

export async function captureLegacyPaper(domainId: string, tdoc: Tdoc, pids: number[]) {
    if (tdoc.domainId !== domainId || !hasIndividualPaper(tdoc)) throw new ValidationError('contest');
    const issuedPaperPids = normalizeExamPaperPids(pids);
    if (issuedPaperPids.length !== pids.length) throw new ValidationError('pids');
    const { captureIssuedStatements } = require('./issued-paper') as typeof import('./issued-paper');
    const issuedStatements = await captureIssuedStatements(tdoc, issuedPaperPids);
    return { issuedPaperPids, issuedStatements };
}

/** The container can reorder a fixed paper. A drawn paper already has an independent frozen order. */
export function resolveLegacyIssuedPids(
    expected: number[], status: { issuedPaperPids?: unknown; issuedStatements?: unknown }, drawn: boolean,
): number[] {
    const { issuedPaperPids, issuedStatements } = status;
    if (issuedPaperPids === undefined && issuedStatements === undefined) return expected;
    if (!Array.isArray(issuedPaperPids) || !isPlainObject(issuedStatements)) throw new TypeError('legacy_paper_edition_incomplete');
    const issued = normalizeExamPaperPids(issuedPaperPids);
    const allowed = new Set(expected);
    if (issued.length !== issuedPaperPids.length || issued.length !== expected.length || issued.length !== Object.keys(issuedStatements).length
        || issued.some((pid, index) => !allowed.has(pid) || (drawn && expected[index] !== pid)
            || typeof issuedStatements[pid] !== 'string' || !issuedStatements[pid])) {
        throw new TypeError('legacy_paper_edition_conflict');
    }
    return issued;
}

export function legacyPaperOrder(
    tdoc: Tdoc, status: ExamPaperStatusClock & { issuedPaperPids?: unknown; issuedStatements?: unknown },
) {
    const drawn = tdoc.rule === 'exam' && isExamPaperDrawEnabled(tdoc);
    const expected = drawn ? resolveExamPaperPids(tdoc, status) : normalizeExamPaperPids(tdoc.pids);
    return resolveLegacyIssuedPids(expected, status, drawn);
}

/** Two entry points can open the same homework or contest concurrently. Only the first write owns the paper. */
export async function startLegacyClock(
    domainId: string, tdoc: Tdoc, uid: number, setStatus: typeof import('../model/contest').setStatus,
    visitAt?: Date,
) {
    if (!hasIndividualPaper(tdoc)) {
        await requireReady(domainId, tdoc.docId.toHexString(), uid);
        const startAt = new Date();
        await setStatus(domainId, tdoc.docId, uid, { startAt });
        return { startAt, wroteStart: true };
    }
    if (tdoc.domainId !== domainId || tdoc.rule === 'exam') throw new ValidationError('contest');
    return withContestTeamReadBoundary(domainId, tdoc.docId, () => issueLegacyClock(domainId, tdoc, uid, visitAt));
}

async function issueLegacyClock(domainId: string, tdoc: Tdoc, uid: number, visitAt?: Date) {
    const document = require('../model/document') as typeof import('../model/document');
    const live = await document.get(domainId, document.TYPE_CONTEST, tdoc.docId);
    if (!live || !hasIndividualPaper(live) || live.rule !== tdoc.rule || live.pids.join(',') !== tdoc.pids.join(',')) {
        throw new ValidationError('pids', null, localizedErrorText`试卷已修改，请刷新后重新进入。`);
    }
    if (live.rule === 'homework' && examPaperDurationMs(live) !== examPaperDurationMs(tdoc)) {
        throw new ValidationError('duration', null, localizedErrorText`作业个人限时已修改，请刷新后重新进入。`);
    }
    const liveEndAt = effectiveLegacyEndAt(live);
    const checkedStart = () => {
        const now = new Date();
        const open = live.beginAt <= now && now < liveEndAt;
        if (!open) throw new ContestNotLiveError(domainId, tdoc.docId);
        return now;
    };
    checkedStart();
    const scope = { domainId, docType: document.TYPE_CONTEST, docId: tdoc.docId, uid, attend: 1 };
    const readClock = async () => {
        const current = await document.collStatus.findOne(scope, { projection: { startAt: 1 } });
        if (!(current?.startAt instanceof Date) || !Number.isFinite(current.startAt.getTime())) {
            throw new ValidationError('startAt', null, localizedErrorText`开卷状态已变化，请刷新后重新进入。`);
        }
        return { startAt: current.startAt, wroteStart: false };
    };
    // Older untimed homework recorded a visit without issuing a paper. Match that exact visit again at the write.
    const unissued = { ...scope, startAt: visitAt ?? null, issuedStatements: { $exists: false }, issuedPaperPids: { $exists: false } };
    const unanswered = { ...unissued, $nor: legacyStatusAnswerEvidence };
    if (visitAt) {
        if (live.rule !== 'homework' || examPaperDurationMs(live) !== null
            || !(visitAt instanceof Date) || !Number.isFinite(visitAt.getTime())) {
            throw new ValidationError('startAt');
        }
        if (!await document.collStatus.findOne(unanswered, { projection: { _id: 1 } })) return readClock();
    }
    const previousAnswer = await hasLegacyAnswer(live, uid);
    if (!previousAnswer) {
        const issued = await captureLegacyPaper(domainId, live, live.pids);
        await requireReady(domainId, tdoc.docId.toHexString(), uid);
        const startAt = checkedStart();
        const result = await document.collStatus.updateOne(unanswered, { $set: { startAt, ...issued } });
        if (result.matchedCount === 1) {
            if (visitAt) {
                logger.info('homework issued domain=%s tid=%s uid=%d visit=%s start=%s',
                    domainId, live.docId, uid, visitAt.toISOString(), startAt.toISOString());
            }
            return { startAt, wroteStart: true };
        }
    }
    // A pre-existing answer has no provable statement edition. Retain only its visit time.
    if (visitAt) return readClock();
    await requireReady(domainId, tdoc.docId.toHexString(), uid);
    const startAt = checkedStart();
    const resumed = await document.collStatus.updateOne(
        { ...unissued, ...(previousAnswer ? {} : { $or: legacyStatusAnswerEvidence }) }, { $set: { startAt } },
    );
    if (resumed.matchedCount === 1) return { startAt, wroteStart: true };
    return readClock();
}

/** Participant-facing status deliberately omits edition keys. Read them only for the same personal start. */
export async function readLegacyWorkspaceEdition(tdoc: Tdoc, uid: number, startAt: Date) {
    const document = require('../model/document') as typeof import('../model/document');
    const status = await document.collStatus.findOne({
        domainId: tdoc.domainId, docType: document.TYPE_CONTEST, docId: tdoc.docId, uid, startAt,
    }, { projection: { issuedPaperPids: 1, issuedStatements: 1, examPaperPids: 1 } });
    if (!status) throw new ValidationError('startAt', null, localizedErrorText`开卷状态已变化，请刷新后重新进入。`);
    if (status.issuedPaperPids === undefined && status.issuedStatements === undefined) return null;
    try {
        return { paperPids: legacyPaperOrder(tdoc, { ...status, startAt }), issuedStatements: status.issuedStatements };
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        logger.error('resume failed domain=%s tid=%s uid=%d reason=%s', tdoc.domainId, tdoc.docId, uid, error.message);
        throw new ValidationError('paperPids', null, localizedErrorText`无法还原已发试卷的题单，请联系老师核对。`);
    }
}
