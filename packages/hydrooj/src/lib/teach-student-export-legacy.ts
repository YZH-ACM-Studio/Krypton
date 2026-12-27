import yaml from 'js-yaml';
import { ObjectId } from 'mongodb';
import {
    EXAM_ATTEMPT_PENDING_STATUSES, LEGACY_CONTEST_RULES, paperProblemMaximum, proveLegacyRound, scaleByContestProblemScore, STATUS,
    type TeachExportProblem, type TeachExportStudent, type TeachStudentExportRequest,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ValidationError } from '../error';
import type { RecordDoc, Tdoc } from '../interface';
import * as document from '../model/document';
import { coll as draftCollection, type PaperDraft } from '../model/paper-draft';
import record from '../model/record';
import { examStatusAcceptsJournalRid } from './exam-paper';
import { restoreIssuedStatements } from './issued-paper';
import { legacyPaperOrder } from './legacy-paper-start';
import { canonicalJson } from './homework-kind-submit';
import { legacyCodeScoreBreakdown, setRecordAcceptedAt } from './set-judged-attempts';
import type { TeachParticipant } from './teach-participants';
import {
    exportIdentity, formatExportAnswer, loadExportProblems, submittedCode, unstartedStudent, type ExportProblemInfo,
} from './teach-student-export-content';

const logger = new Logger('teach-student-export');

interface Detail {
    pid: number;
    rid: ObjectId;
    status: number;
    score: number;
    penaltyScore?: number;
    setAcceptedAt?: Date;
}

interface LegacyStatus {
    uid: number;
    startAt?: Date;
    paperFinalizedAt?: Date;
    examJournalAfter?: ObjectId;
    examAttemptsUsed?: number;
    examPaperPids?: number[];
    issuedStatements?: Record<number, string>;
    issuedPaperPids?: number[];
    hasIssuedPaper?: boolean;
    hasScoreEvidence?: boolean;
    detail?: Record<number, Detail>;
    journal?: Pick<Detail, 'pid' | 'status' | 'rid' | 'setAcceptedAt'>[];
    score?: number;
    penaltyScore?: number;
}

type Fact = Pick<RecordDoc, '_id' | 'uid' | 'pid' | 'status' | 'score' | 'manualPending' | 'subtasks' | 'setAcceptedAt'>;
type Body = Pick<RecordDoc, '_id' | 'uid' | 'pid' | 'code' | 'lang' | 'files' | 'setAcceptedAt'>;
type Saved = Pick<PaperDraft, 'uid' | 'pid' | 'answers' | 'submittedAnswers' | 'submittedRid' | 'contentAcceptedAt' | 'createdAt' | 'updatedAt'>;
interface Selection { fact: Fact; subtasks: string[]; score: number | null }

function pending(item: Fact | Detail) {
    return (EXAM_ATTEMPT_PENDING_STATUSES as readonly number[]).includes(item.status);
}

function points(tdoc: Tdoc, pid: number, entry?: Detail) {
    if (!entry) return 0;
    const value = tdoc.rule === 'homework' || tdoc.rule === 'ledo' ? entry.penaltyScore : entry.score;
    if (entry.pid !== pid || typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ValidationError('detail', null, localizedErrorText`旧试卷题目 ${pid} 的计分明细无效。`);
    }
    // Homework already stores the weighted, late-adjusted points. Ledo stores a penalized percentage.
    return tdoc.rule === 'homework' ? value : scaleByContestProblemScore(tdoc, pid, value);
}

type Receipt = Pick<Fact, '_id' | 'setAcceptedAt'>;

function compareAccepted(a: Receipt, b: Receipt) {
    return +setRecordAcceptedAt(a._id, a.setAcceptedAt) - +setRecordAcceptedAt(b._id, b.setAcceptedAt)
        || a._id.toHexString().localeCompare(b._id.toHexString());
}

/** An ObjectId supplies only a second. An exact time inside that second cannot order the two receipts. */
function overlapsAcceptance(a: Receipt, b: Receipt) {
    if ((a.setAcceptedAt === undefined) === (b.setAcceptedAt === undefined)) return false;
    return Math.floor(+setRecordAcceptedAt(a._id, a.setAcceptedAt) / 1000)
        === Math.floor(+setRecordAcceptedAt(b._id, b.setAcceptedAt) / 1000);
}

/**
 * Strict IOI mutates journal scores into cumulative values. Ledo applies a retry penalty.
 * Use the original records to recover individual submission scores in both cases.
 */
function selectSubmissions(tdoc: Tdoc, status: LegacyStatus, pid: number, attempts: Fact[], request: TeachStudentExportRequest): Selection[] {
    if (request.kind === 'grades') return [];
    const detail = status.detail?.[pid];
    const latest = attempts.at(-1);
    const chooseLast = request.round === 'latest' || !detail;
    const contributors = !chooseLast && tdoc.rule === 'strictioi' && detail.score > 0;
    const retryPenalty = chooseLast && tdoc.rule === 'ledo' && latest && !pending(latest) && !detail?.rid.equals(latest._id);
    if (chooseLast && latest && attempts.some((item) => overlapsAcceptance(item, latest))) {
        throw new ValidationError('record', null,
            localizedErrorText`用户 ${status.uid} 的题目 ${pid} 缺少可核实的同秒提交顺序，无法确认最后一次作答。`);
    }
    if (chooseLast || contributors) {
        const present = new Set(attempts.map((item) => item._id.toHexString()));
        const missing = (entry: Pick<Detail, 'rid' | 'setAcceptedAt'>) => {
            if (present.has(entry.rid.toHexString())) return false;
            if (contributors || retryPenalty || !latest) return true;
            const receipt = { _id: entry.rid, setAcceptedAt: entry.setAcceptedAt };
            return overlapsAcceptance(receipt, latest) || compareAccepted(receipt, latest) > 0;
        };
        if ((detail && missing(detail)) || status.journal?.some((entry) => entry.pid === pid
            && entry.status !== STATUS.STATUS_CANCELED && entry.status !== STATUS.STATUS_IGNORED
            && examStatusAcceptsJournalRid(status, entry.rid) && missing(entry))) throw missingRecord(status.uid, pid);
    }
    if (!latest && !detail) return [];
    const selections = new Map<string, string[]>();
    const breakdown = contributors || retryPenalty ? legacyCodeScoreBreakdown({
        codePolicy: tdoc.rule === 'strictioi' ? 'subtask_best' : 'retry_decay', late: { enabled: false },
    }, attempts.filter((item) => !pending(item)).map((item) => ({
        pid, acceptedAt: item._id.getTimestamp(), score: item.score, status: item.status,
        recordId: item._id.toHexString(), subtasks: item.subtasks,
    })), status.journal) : null;
    if (contributors) {
        let total = 0;
        for (const [id, winner] of breakdown.subtasks) {
            if (!winner.score) continue;
            if (!status.journal && attempts.some((item) => !pending(item) && item._id.toHexString() !== winner.recordId
                && +item._id.getTimestamp() === +winner.acceptedAt && item.subtasks?.[id]?.score === winner.score)) {
                throw new ValidationError('journal', null,
                    localizedErrorText`用户 ${status.uid} 的题目 ${pid} 缺少同秒同分提交的原始计分顺序，无法确认计分代码。`);
            }
            total += winner.score;
            if (!selections.has(winner.recordId)) selections.set(winner.recordId, []);
            selections.get(winner.recordId).push(id);
        }
        if (Math.abs(total - detail.score) > 1e-9) {
            throw new ValidationError('subtasks', null, localizedErrorText`题目 ${pid} 缺少与计分结果一致的子任务提交。`);
        }
    } else {
        const selected = chooseLast ? latest?._id : detail.rid;
        if (!selected) throw missingRecord(status.uid, pid);
        selections.set(selected.toHexString(), []);
    }
    return [...selections].map(([rid, subtasks]) => {
        const fact = attempts.find((item) => item._id.toHexString() === rid);
        if (!fact) throw missingRecord(status.uid, pid);
        const score = pending(fact) ? null
            : tdoc.rule !== 'strictioi' && detail?.rid.equals(fact._id) ? points(tdoc, pid, detail)
                : scaleByContestProblemScore(tdoc, pid, breakdown?.scores.get(rid) ?? fact.score);
        return { fact, subtasks, score };
    });
}

function missingRecord(uid: number, pid: number) {
    return new ValidationError('record', null, localizedErrorText`用户 ${uid} 的题目 ${pid} 缺少对应的正式提交正文，无法生成完整答卷。`);
}

function preferSavedAnswer(tdoc: Tdoc, body: Body, saved: Saved, submitted: unknown, onlySubmission: boolean): boolean {
    const snapshot = canonicalJson(submitted);
    if (canonicalJson(saved.answers) === snapshot) return true;

    // Old record IDs have second precision. Locking, grading and marking a submission also touch updatedAt.
    const earliest = +setRecordAcceptedAt(body._id, body.setAcceptedAt);
    const latest = body.setAcceptedAt === undefined ? earliest + 999 : earliest;
    const savedBy = saved.contentAcceptedAt ?? saved.updatedAt;
    const savedSince = saved.contentAcceptedAt ?? saved.createdAt;
    if (savedBy instanceof Date && +savedBy < earliest) return false;
    if (savedSince instanceof Date && +savedSince > latest) return true;

    // Older snapshots have no record ID. Identical answers can occur in multiple submissions.
    const matches = saved.submittedRid === undefined ? onlySubmission : body._id.equals(saved.submittedRid);
    if (tdoc.rule === 'homework' && matches && saved.submittedAnswers && canonicalJson(saved.submittedAnswers) === snapshot) return true;
    logger.error('legacy export domain=%s tid=%s uid=%d pid=%d rid=%s stage=restore-answer reason=ambiguous_order',
        tdoc.domainId, tdoc.docId, body.uid, body.pid, body._id);
    throw new ValidationError('answers', null,
        localizedErrorText`用户 ${body.uid} 的题目 ${body.pid} 缺少可核实的保存时间或提交快照，无法确定最后一次作答。`);
}

function exportProblem(
    tdoc: Tdoc, status: LegacyStatus, pid: number, info: ExportProblemInfo,
    attempts: Fact[], selection: Selection[], saved: Saved | undefined, bodies: Map<string, Body>, request: TeachStudentExportRequest,
): TeachExportProblem {
    const detail = status.detail?.[pid];
    const latest = attempts.at(-1);
    const awaiting = latest && pending(latest) ? latest : detail && pending(detail) ? detail : null;
    const savedAnswer = !info.judged && saved?.answers ? formatExportAnswer(info.kind, saved.answers) : null;
    const problem: TeachExportProblem = {
        pid, kind: info.kind, title: info.title, ...(info.displayPid ? { displayPid: info.displayPid } : {}),
        maxScore: paperProblemMaximum(tdoc, pid, info.rawMax),
        score: awaiting && (!detail || pending(detail)) ? null : points(tdoc, pid, detail),
        status: awaiting ? (info.kind === 'subjective' || latest?.manualPending ? 'grading' : 'judging')
            : latest || detail || savedAnswer ? 'answered' : 'unanswered',
    };
    if (request.kind === 'grades') return problem;
    const paper: NonNullable<TeachExportProblem['paper']> = {
        statement: info.statement, options: info.options, answer: savedAnswer, submissions: [],
    };
    for (const { fact, subtasks, score } of selection) {
        const body = bodies.get(fact._id.toHexString());
        if (!body || body.uid !== status.uid || body.pid !== pid || body.files?.code || typeof body.code !== 'string' || (info.judged && !body.code)) {
            throw missingRecord(status.uid, pid);
        }
        if (info.judged) {
            paper.submissions.push({
                rid: body._id.toHexString(), lang: body.lang, code: submittedCode(info.kind, body.code),
                score, subtasks,
            });
        } else {
            // Homework/exam submissions store plain subjective text, region JSON, or a YAML map of objective answers.
            const answer = info.kind === 'subjective' ? { main: body.code } : info.kind === 'program_fill'
                ? JSON.parse(body.code) : yaml.load(body.code, { schema: yaml.FAILSAFE_SCHEMA });
            const submitted = formatExportAnswer(info.kind, answer);
            const onlySubmission = attempts.length === 1 && !status.journal?.some((entry) => entry.pid === pid && !entry.rid.equals(body._id));
            paper.answer = request.round === 'latest' && saved && preferSavedAnswer(tdoc, body, saved, answer, onlySubmission)
                ? savedAnswer : submitted;
        }
    }
    problem.paper = paper;
    return problem;
}

function readRound(input: Parameters<typeof proveLegacyRound>[0], tdoc: Tdoc, status: LegacyStatus, preview: boolean) {
    try {
        const round = proveLegacyRound(input);
        if (!round) return null;
        if (preview) return { round, pids: [] };
        return { round, pids: legacyPaperOrder(tdoc, status) };
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        logger.error('legacy export domain=%s tid=%s uid=%d stage=restore-paper reason=%s',
            tdoc.domainId, tdoc.docId, status.uid, error.message);
        throw new ValidationError('paperPids', null, localizedErrorText`用户 ${status.uid} 的旧试卷或作答轮次记录不完整，无法还原。`);
    }
}

/** Old exams reuse the same draft key across attempts. A retake replaces the journal floor before clearing drafts. */
async function assertSameExamAttempts(tdoc: Tdoc, rows: LegacyStatus[]) {
    const latest = await document.getMultiStatus(tdoc.domainId, document.TYPE_CONTEST, {
        docId: tdoc.docId, uid: { $in: rows.map(({ uid }) => uid) }, attend: 1,
    }).project<LegacyStatus>({
        uid: 1, startAt: 1, examJournalAfter: 1, examAttemptsUsed: 1, paperFinalizedAt: 1,
    }).toArray();
    const current = new Map(latest.map((row) => [row.uid, row]));
    if (current.size !== latest.length) throw new ValidationError('participants');
    const sameTime = (prior?: Date, next?: Date) => prior === undefined
        ? next === undefined : prior instanceof Date && next instanceof Date && +prior === +next;
    for (const prior of rows) {
        const next = current.get(prior.uid);
        if (next && sameTime(prior.startAt, next.startAt) && sameTime(prior.paperFinalizedAt, next.paperFinalizedAt)
            && next.examAttemptsUsed === prior.examAttemptsUsed
            && (prior.examJournalAfter === undefined ? next.examJournalAfter === undefined
                : next.examJournalAfter instanceof ObjectId && next.examJournalAfter.equals(prior.examJournalAfter))) continue;
        logger.warn('legacy export domain=%s tid=%s uid=%d stage=read-answers reason=attempt_changed',
            tdoc.domainId, tdoc.docId, prior.uid);
        throw new ValidationError('startAt', null, localizedErrorText`用户 ${prior.uid} 的作答轮次或交卷状态已变化，请重新导出。`);
    }
}

/** A roster only needs evidence of opening. Validate the paper and its scores for the selected students at download. */
async function readLegacyPapers(
    tdoc: Tdoc, students: TeachParticipant[], request: TeachStudentExportRequest | null, now: Date,
) {
    const rule = LEGACY_CONTEST_RULES.find((name) => name === tdoc.rule);
    if (!rule || rule === 'acm' || tdoc.setConfig) throw new ValidationError('rule');
    if (!students.length) return null;
    const { domainId, docId: tid } = tdoc;
    const includePaper = request?.kind === 'papers';
    const rows = await document.getMultiStatus(domainId, document.TYPE_CONTEST, {
        docId: tid, uid: { $in: students.map((student) => student.uid) }, attend: 1,
    }).project<LegacyStatus>({
        uid: 1, startAt: 1, paperFinalizedAt: 1, examJournalAfter: 1, examAttemptsUsed: 1,
        ...(request ? { examPaperPids: 1, detail: 1, score: 1, penaltyScore: 1, issuedPaperPids: 1, issuedStatements: 1 } : {
            hasIssuedPaper: { $or: [
                { $ne: [{ $type: '$issuedPaperPids' }, 'missing'] }, { $ne: [{ $type: '$issuedStatements' }, 'missing'] },
            ] },
            hasScoreEvidence: { $or: [
                { $ne: [{ $ifNull: ['$detail', {}] }, {}] },
                { $ne: [{ $ifNull: ['$score', 0] }, 0] }, { $ne: [{ $ifNull: ['$penaltyScore', 0] }, 0] },
            ] },
        }),
        ...(includePaper && (request.round === 'latest' || rule === 'strictioi')
            ? { 'journal.pid': 1, 'journal.status': 1, 'journal.rid': 1, 'journal.setAcceptedAt': 1 } : {}),
    }).toArray();
    const statuses = new Map(rows.map((row) => [row.uid, row]));
    if (statuses.size !== rows.length) throw new ValidationError('participants');
    if (!rows.length) return null;
    const scope = { uid: { $in: [...statuses.keys()] }, pid: { $in: tdoc.pids } };
    const official = {
        ...scope, contest: tid,
        status: { $nin: [STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED] },
        contestTeamId: { $exists: false }, virtualAttemptId: { $exists: false }, setRoundId: { $exists: false },
        setPractice: { $exists: false }, setPracticePretest: { $exists: false }, input: { $exists: false },
        hackTarget: { $exists: false }, scoreCancellation: { $exists: false },
    };
    // Immediate submissions can be queued before the journal is updated. Query official records including pending ones,
    // then fetch only the selected bodies and only for an authorized Word request.
    const [facts, draftRows]: [Fact[], Saved[]] = await Promise.all([
        record.getMulti(domainId, official).project<Fact>({
            _id: 1, uid: 1,
            ...(request ? { pid: 1, status: 1, score: 1, manualPending: 1, setAcceptedAt: 1 } : {}),
            ...(includePaper && rule === 'strictioi' ? { subtasks: 1 } : {}),
        }).toArray(),
        rule === 'homework' || rule === 'exam' ? draftCollection.find({ domainId, tid, ...scope, answers: { $exists: true } })
            .project<Saved>({
                uid: 1, pid: 1, contentAcceptedAt: 1, updatedAt: 1,
                ...(request ? { answers: 1 } : {}),
                ...(includePaper && request.round === 'latest' ? { createdAt: 1, submittedAnswers: 1, submittedRid: 1 } : {}),
            }).toArray() : [],
    ]);
    const byUser = Map.groupBy(facts.filter((fact) => examStatusAcceptsJournalRid(statuses.get(fact.uid), fact._id)), (fact) => fact.uid);
    const drafts = Map.groupBy(draftRows, (draft) => draft.uid);
    const selectedIds: ObjectId[] = [];
    const issued = students.map((student) => {
        const status = statuses.get(student.uid);
        if (!status) return null;
        if (status.examJournalAfter !== undefined && !(status.examJournalAfter instanceof ObjectId)) {
            throw new ValidationError('examJournalAfter', null, localizedErrorText`用户 ${student.uid} 的旧卷作答轮次边界无效。`);
        }
        const attempts = byUser.get(student.uid) ?? [];
        if (rule === 'exam' && status.journal?.some((entry) => entry.pid === 0 && entry.status === STATUS.STATUS_WAITING
            && examStatusAcceptsJournalRid(status, entry.rid) && !attempts.some((item) => entry.rid.equals(item._id)))) {
            throw new ValidationError('journal', null,
                localizedErrorText`用户 ${student.uid} 的旧试卷缺少原始提交记录，无法确认等待评测的提交属于哪道题。`);
        }
        const saved = new Map((drafts.get(student.uid) ?? []).filter((draft) => {
            // A legacy retake updates the status before clearing the previous drafts.
            return rule !== 'exam' || !status.startAt || (draft.contentAcceptedAt ?? draft.updatedAt) >= status.startAt;
        }).map((draft) => [draft.pid, draft]));
        const paper = readRound({
            rule, beginAt: tdoc.beginAt, endAt: tdoc.endAt, now, startAt: status.startAt,
            finalizedAt: status.paperFinalizedAt, attemptsUsed: status.examAttemptsUsed,
            personalLimitHours: tdoc.duration > 0 ? tdoc.duration : null,
            hasIssuedPaper: status.hasIssuedPaper ?? (status.issuedPaperPids !== undefined || status.issuedStatements !== undefined),
            hasOfficialFacts: !!(attempts.length || saved.size || status.hasScoreEvidence
                || Object.keys(status.detail ?? {}).length || status.score || status.penaltyScore),
            hasJournalFloor: status.examJournalAfter instanceof ObjectId,
        }, tdoc, status, !request);
        if (!paper) return null;
        const { round, pids } = paper;
        if (!request) return { status, round, items: [] };
        if (!pids.length || Object.keys(status.detail ?? {}).some((key) => !pids.includes(Number(key)))) {
            throw new ValidationError('paperPids', null, localizedErrorText`用户 ${student.uid} 的旧试卷与计分题目不一致。`);
        }
        const grouped = Map.groupBy(attempts, (fact) => fact.pid);
        const items = pids.map((pid) => {
            const tries = grouped.get(pid) ?? [];
            tries.sort(compareAccepted);
            const selected = selectSubmissions(tdoc, status, pid, tries, request);
            for (const { fact } of selected) selectedIds.push(fact._id);
            return { pid, tries, selected, draft: saved.get(pid) };
        });
        return { status, round, items };
    });
    if (request && rule === 'exam') await assertSameExamAttempts(tdoc, rows);
    return { rows, statuses, issued, official, selectedIds, rule, includePaper };
}

export async function previewLegacyStudents(tdoc: Tdoc, students: TeachParticipant[], now: Date) {
    const data = await readLegacyPapers(tdoc, students, null, now);
    return students.map((student, i) => ({
        ...exportIdentity(student), state: data?.issued[i]?.round.state ?? 'unstarted' as const,
    }));
}

export async function legacyStudentExports(
    tdoc: Tdoc, students: TeachParticipant[], request: TeachStudentExportRequest, now: Date,
): Promise<TeachExportStudent[]> {
    const data = await readLegacyPapers(tdoc, students, request, now);
    if (!data) return students.map(unstartedStudent);
    const { rows, statuses, issued, official, selectedIds, rule, includePaper } = data;
    const { domainId } = tdoc;
    const pids = [...new Set(issued.flatMap((row) => row ? row.items.map(({ pid }) => pid) : []))];
    if (!pids.length) return students.map(unstartedStudent);
    const [info, texts]: [Map<number, ExportProblemInfo>, Body[]] = await Promise.all([
        loadExportProblems(tdoc, pids, includePaper && rows.some((row) => row.issuedStatements === undefined)),
        selectedIds.length ? record.getMulti(domainId, { ...official, _id: { $in: selectedIds } })
            .project<Body>({ _id: 1, uid: 1, pid: 1, code: 1, lang: 1, 'files.code': 1, setAcceptedAt: 1 }).toArray() : [],
    ]);
    const bodies = new Map<string, Body>();
    for (const body of texts) bodies.set(body._id.toHexString(), body);
    const result = students.map((student, i) => {
        const row = issued[i];
        if (!row) return unstartedStudent(student);
        const { status, round, items } = row;
        const problems = items.map(({ pid, tries, selected, draft }) =>
            exportProblem(tdoc, status, pid, info.get(pid), tries, selected, draft, bodies, request));
        const total = rule === 'homework' ? status.penaltyScore : status.score;
        if ((total === undefined && Object.keys(status.detail ?? {}).length) || (total !== undefined && !Number.isFinite(total))) {
            throw new ValidationError('score', null, localizedErrorText`用户 ${student.uid} 的旧卷总分缺失或无效。`);
        }
        return {
            ...exportIdentity(student), roundNo: round.roundNo, state: round.state, total: total ?? 0,
            maxScore: problems.reduce((sum, problem) => {
                if (problem.maxScore === null) throw new ValidationError('score');
                return sum + problem.maxScore;
            }, 0), problems,
        };
    });
    await restoreIssuedStatements(tdoc, result.map((student) => ({
        issuedStatements: statuses.get(student.uid)?.issuedStatements, problems: student.problems,
    })));
    return result;
}
