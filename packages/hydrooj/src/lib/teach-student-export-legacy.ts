import yaml from 'js-yaml';
import { ObjectId } from 'mongodb';
import {
    EXAM_ATTEMPT_PENDING_STATUSES, LEGACY_CONTEST_RULES, legacyRoundOpening, paperProblemMaximum, proveLegacyRound,
    scaleByContestProblemScore, STATUS, type TeachExportProblem, type TeachExportStudent, type TeachStudentExportRequest,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ValidationError } from '../error';
import type { RecordDoc, Tdoc } from '../interface';
import { isLocked, RULES } from '../model/contest';
import * as document from '../model/document';
import { coll as draftCollection, type PaperDraft } from '../model/paper-draft';
import record from '../model/record';
import { examStatusAcceptsDraft, examStatusAcceptsJournalRid, isExamDraftsClearing } from './exam-paper';
import { restoreIssuedStatements } from './issued-paper';
import { replayFrozenScores, usesLegacyPaperLock, type FrozenPaperStatus } from './legacy-frozen-scores';
import { legacyOfficialRecordFilter, legacyPaperOrder } from './legacy-paper-start';
import { canonicalJson } from './homework-kind-submit';
import { compareAccepted, legacyCodeScoreBreakdown, legacyJournalOrder, overlapsAcceptance, setRecordAcceptedAt } from './set-judged-attempts';
import { participantKey, withSetParticipantBoundary } from './set-participant-boundary';
import type { TeachParticipant } from './teach-participants';
import {
    exportAnswerPresence, exportIdentity, formatExportAnswer, loadExportProblems, submittedCode, unstartedStudent, type ExportProblemInfo,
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

interface AttemptIdentity {
    uid: number;
    startAt?: Date;
    paperFinalizedAt?: Date;
    examJournalAfter?: ObjectId;
    examAttemptsUsed?: number;
    examDraftsClearing?: true;
}

interface LegacyStatus extends AttemptIdentity {
    examPaperPids?: number[];
    issuedStatements?: Record<number, string>;
    issuedPaperPids?: number[];
    detail?: Record<number, Detail>;
    journal?: FrozenPaperStatus['journal'];
    display?: FrozenPaperStatus['display'];
    score?: number;
    penaltyScore?: number;
}

type Fact = Pick<RecordDoc, '_id' | 'uid' | 'pid' | 'status' | 'score' | 'manualPending' | 'subtasks' | 'setAcceptedAt'>
    & Partial<Pick<RecordDoc, 'rejudged'>>;
type Receipt = Pick<Fact, 'pid' | '_id' | 'setAcceptedAt'>;
type Body = Pick<RecordDoc, '_id' | 'uid' | 'pid' | 'code' | 'lang' | 'setAcceptedAt'> & { files?: { code?: string } };
type DraftTime = Pick<PaperDraft, 'uid' | 'pid' | 'contentAcceptedAt' | 'updatedAt'> & Partial<Pick<PaperDraft, 'createdAt'>>;
type Saved = DraftTime & Pick<PaperDraft, 'answers' | 'submittedAnswers' | 'submittedRid'>;
type Draft = Saved | (DraftTime & { hasAnswer: boolean | null });
interface Selection { fact: Fact; subtasks: string[]; score: number | null }

function pending(item: Pick<Fact, 'status'>) {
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

/** The most recently accepted code need not be the submission selected at hand-in. */
function submissionPoints(tdoc: Tdoc, fact: Fact, detail?: Detail, scores?: Map<string, number>) {
    if (pending(fact)) return null;
    const { pid, _id: rid, score, status, setAcceptedAt } = fact;
    if (tdoc.rule !== 'strictioi' && detail?.rid.equals(rid)) return points(tdoc, pid, detail);
    if ((tdoc.rule === 'exam' && tdoc.legacyDeadline) || (tdoc.rule === 'homework' && (tdoc.legacyDeadline || tdoc.penaltySince))) {
        // Replay one submission through the original rule, including its choice of receipt time and late policy.
        const result = RULES[tdoc.rule].stat({ ...tdoc, unlocked: true }, [{ pid, rid, score, status, setAcceptedAt }]);
        const entry: Detail | undefined = result.detail?.[pid];
        if (!entry) throw new ValidationError('detail', null, localizedErrorText`用户 ${fact.uid} 的题目 ${pid} 无法还原本次提交的分数。`);
        return points(tdoc, pid, entry);
    }
    return scaleByContestProblemScore(tdoc, pid, scores?.get(rid.toHexString()) ?? score);
}

/** A pending rejudge clears the Record before the contest replaces its historical contribution. */
function unresolvedContributor(item: Fact, detail: Detail, journal: LegacyStatus['journal']) {
    if (!pending(item)) return false;
    if (detail.rid.equals(item._id)) return true;
    const delta = +item._id.getTimestamp() - +detail.rid.getTimestamp();
    if (delta > 0 || item.rejudged === false) return false;
    if (!journal) return true;
    const index = journal.findIndex((entry) => entry.rid.equals(item._id));
    if (index < 0 || pending(journal[index])) return false;
    const winner = journal.findIndex((entry) => entry.rid.equals(detail.rid));
    return delta < 0 || winner < 0 || index < winner;
}

function countsAsRetry(item: Fact) {
    return item.status !== STATUS.STATUS_COMPILE_ERROR && item.status !== STATUS.STATUS_FORMAT_ERROR;
}

/**
 * Strict IOI mutates journal scores into cumulative values. Ledo applies a retry penalty.
 * Use the original records to recover individual submission scores in both cases.
 */
function selectSubmissions(
    tdoc: Tdoc, status: LegacyStatus, pid: number, attempts: Fact[], request: TeachStudentExportRequest,
    order: (left: Receipt, right: Receipt) => number,
): Selection[] {
    if (request.kind === 'grades') return [];
    const detail = status.detail?.[pid];
    const latest = attempts.at(-1);
    if (!detail && request.round === 'scored' && attempts.some((item) => !pending(item))) {
        throw new ValidationError('detail', null,
            localizedErrorText`用户 ${status.uid} 的题目 ${pid} 已有评测结果，但缺少计分明细，无法确认计分提交。`);
    }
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
            const receipt = { pid, _id: entry.rid, setAcceptedAt: entry.setAcceptedAt };
            return overlapsAcceptance(receipt, latest) || order(receipt, latest) > 0;
        };
        if ((detail && missing(detail)) || status.journal?.some((entry) => entry.pid === pid
            && entry.status !== STATUS.STATUS_CANCELED && entry.status !== STATUS.STATUS_IGNORED
            && examStatusAcceptsJournalRid(status, entry.rid) && missing(entry))) throw missingRecord(status.uid, pid);
    }
    if (!latest && !detail) return [];
    if (contributors && attempts.some((item) => unresolvedContributor(item, detail, status.journal))) {
        throw new ValidationError('subtasks', null,
            localizedErrorText`用户 ${status.uid} 的题目 ${pid} 有计分记录正在重评，请在评测完成后重新导出。`);
    }
    if (retryPenalty && !status.journal && countsAsRetry(latest) && attempts.some((item) => item !== latest
        && countsAsRetry(item) && +item._id.getTimestamp() === +latest._id.getTimestamp())) {
        throw new ValidationError('journal', null,
            localizedErrorText`用户 ${status.uid} 的题目 ${pid} 缺少同秒提交的原始计分顺序，无法核实重试扣分。`);
    }
    const selections = new Map<string, string[]>();
    const breakdown = contributors || retryPenalty ? legacyCodeScoreBreakdown({
        codePolicy: tdoc.rule === 'strictioi' ? 'subtask_best' : 'retry_decay', late: { enabled: false },
    }, attempts.filter((item) => retryPenalty || !pending(item)).map((item) => ({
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
        const score = submissionPoints(tdoc, fact, detail, breakdown?.scores);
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
    attempts: Fact[], selection: Selection[], draft: Draft | undefined, bodies: Map<string, Body>, request: TeachStudentExportRequest,
): TeachExportProblem {
    const detail = status.detail?.[pid];
    const latest = attempts.at(-1);
    const awaiting = latest && pending(latest) ? latest : detail && pending(detail) ? detail : null;
    let saved: Saved | undefined;
    let savedAnswer: string | null = null;
    let hasAnswer = false;
    if (!info.judged && draft) {
        if (request.kind === 'papers' && 'answers' in draft) {
            saved = draft;
            savedAnswer = formatExportAnswer(info.kind, saved.answers);
            hasAnswer = savedAnswer !== null;
        } else if (request.kind === 'grades' && 'hasAnswer' in draft && typeof draft.hasAnswer === 'boolean') {
            hasAnswer = draft.hasAnswer;
        } else {
            throw new ValidationError('answers', null, localizedErrorText`用户 ${status.uid} 的题目 ${pid} 保存的答案格式无效，无法导出。`);
        }
    }
    const problem: TeachExportProblem = {
        pid, kind: info.kind, title: info.title, ...(info.displayPid ? { displayPid: info.displayPid } : {}),
        maxScore: paperProblemMaximum(tdoc, pid, info.rawMax),
        score: awaiting && (!detail || pending(detail)) ? null : points(tdoc, pid, detail),
        status: awaiting ? (info.kind === 'subjective' || latest?.manualPending ? 'grading' : 'judging')
            : latest || detail || hasAnswer ? 'answered' : 'unanswered',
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

function legacyExportRule(tdoc: Tdoc) {
    const rule = LEGACY_CONTEST_RULES.find((name) => name === tdoc.rule);
    if (!rule || rule === 'acm' || tdoc.setConfig) throw new ValidationError('rule');
    return rule;
}

function readRound(input: Parameters<typeof proveLegacyRound>[0], tdoc: Tdoc, status: LegacyStatus) {
    try {
        const round = proveLegacyRound(input);
        if (!round) return null;
        return { round, pids: legacyPaperOrder(tdoc, status) };
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        logger.error('legacy export domain=%s tid=%s uid=%d stage=restore-paper reason=%s',
            tdoc.domainId, tdoc.docId, status.uid, error.message);
        if (error.message === 'set_migrate_exam_floor_missing') {
            throw new ValidationError('examJournalAfter', null,
                localizedErrorText`用户 ${status.uid} 的旧考试缺少补考前的提交分界，无法确认本轮作答。`);
        }
        if (error.message === 'set_migrate_start_outside_window') {
            throw new ValidationError('startAt', null,
                localizedErrorText`用户 ${status.uid} 的开卷时间超出可核实的作答时段，请核对排期和发卷记录。`);
        }
        throw new ValidationError('paperPids', null, localizedErrorText`用户 ${status.uid} 的旧试卷或作答轮次记录不完整，无法还原。`);
    }
}

/** Old exams reuse the same draft key across attempts. A retake replaces the journal floor before clearing drafts. */
async function assertSameExamAttempts(tdoc: Tdoc, rows: AttemptIdentity[]) {
    const latest = await document.getMultiStatus(tdoc.domainId, document.TYPE_CONTEST, {
        docId: tdoc.docId, uid: { $in: rows.map(({ uid }) => uid) }, attend: 1,
    }).project<AttemptIdentity>({
        uid: 1, startAt: 1, examJournalAfter: 1, examAttemptsUsed: 1, paperFinalizedAt: 1, examDraftsClearing: 1,
    }).toArray();
    const current = new Map(latest.map((row) => [row.uid, row]));
    if (current.size !== latest.length) throw new ValidationError('participants');
    const sameTime = (prior?: Date, next?: Date) => prior === undefined
        ? next === undefined : prior instanceof Date && next instanceof Date && +prior === +next;
    for (const prior of rows) {
        const next = current.get(prior.uid);
        if (isExamDraftsClearing(next)) {
            logger.warn('legacy export domain=%s tid=%s uid=%d stage=read-answers reason=retake_pending',
                tdoc.domainId, tdoc.docId, prior.uid);
            throw new ValidationError('round', null, localizedErrorText`用户 ${prior.uid} 的补考准备尚未完成，请在该学生重新开始本轮后导出。`);
        }
        if (next && sameTime(prior.startAt, next.startAt) && sameTime(prior.paperFinalizedAt, next.paperFinalizedAt)
            && next.examAttemptsUsed === prior.examAttemptsUsed
            && (prior.examJournalAfter === undefined ? next.examJournalAfter === undefined
                : next.examJournalAfter instanceof ObjectId && next.examJournalAfter.equals(prior.examJournalAfter))) continue;
        logger.warn('legacy export domain=%s tid=%s uid=%d stage=read-answers reason=attempt_changed',
            tdoc.domainId, tdoc.docId, prior.uid);
        throw new ValidationError('startAt', null, localizedErrorText`用户 ${prior.uid} 的作答轮次或交卷状态已变化，请重新导出。`);
    }
}

async function readLegacyPapers(
    tdoc: Tdoc, students: TeachParticipant[], request: TeachStudentExportRequest, now: Date,
) {
    const rule = legacyExportRule(tdoc);
    if (!students.length) return null;
    const { domainId, docId: tid } = tdoc;
    if (tdoc.statusRecalcToken !== undefined) {
        logger.warn('legacy export domain=%s tid=%s stage=read-scores reason=recalculation_pending', domainId, tid);
        throw new ValidationError('score', null, localizedErrorText`这份题目集的成绩尚未重算完成，请在重算完成后重新导出。`);
    }
    const includePaper = request.kind === 'papers';
    const frozen = usesLegacyPaperLock(tdoc) && isLocked(tdoc, now);
    const rows = await document.getMultiStatus(domainId, document.TYPE_CONTEST, {
        docId: tid, uid: { $in: students.map((student) => student.uid) }, attend: 1,
    }).project<LegacyStatus>({
        uid: 1, startAt: 1, paperFinalizedAt: 1, examJournalAfter: 1, examAttemptsUsed: 1, examDraftsClearing: 1,
        examPaperPids: 1, detail: 1, score: 1, penaltyScore: 1, issuedPaperPids: 1, issuedStatements: 1,
        ...(includePaper || frozen ? { 'journal.pid': 1, 'journal.status': 1, 'journal.rid': 1, 'journal.setAcceptedAt': 1 } : {}),
        ...(frozen ? { 'journal.score': 1, ...Object.fromEntries(tdoc.pids.map((pid) => [`display.${pid}.npending`, 1])) } : {}),
    }).toArray();
    const statuses = new Map(rows.map((row) => [row.uid, row]));
    if (statuses.size !== rows.length) throw new ValidationError('participants');
    if (!rows.length) return null;
    if (rule === 'exam') {
        // A pending retake already has the new start time but may still have the old answers.
        for (const row of rows.filter(isExamDraftsClearing)) {
            await withSetParticipantBoundary(domainId, tid, participantKey(row.uid), () => assertSameExamAttempts(tdoc, [row]));
        }
    }
    const scope = { uid: { $in: [...statuses.keys()] }, pid: { $in: tdoc.pids } };
    const official = { ...scope, ...legacyOfficialRecordFilter(tid) };
    // Immediate submissions can be queued before the journal is updated. Query official records including pending ones,
    // then fetch only the selected bodies and only for an authorized Word request.
    const [facts, draftRows]: [Fact[], Draft[]] = await Promise.all([
        record.getMulti(domainId, official).project<Fact>({
            _id: 1, uid: 1, pid: 1, status: 1, score: 1, manualPending: 1, setAcceptedAt: 1,
            ...(includePaper && rule === 'strictioi' && request.round === 'scored' ? { subtasks: 1, rejudged: 1 } : {}),
        }).toArray(),
        rule === 'homework' || rule === 'exam' ? draftCollection.find({ domainId, tid, ...scope, answers: { $exists: true } })
            .project<Draft>({
                uid: 1, pid: 1, contentAcceptedAt: 1, updatedAt: 1,
                ...(rule === 'exam' || (includePaper && request.round === 'latest') ? { createdAt: 1 } : {}),
                ...(includePaper ? { answers: 1 } : { hasAnswer: exportAnswerPresence('$answers') }),
                ...(includePaper && request.round === 'latest' ? { submittedAnswers: 1, submittedRid: 1 } : {}),
            }).toArray() : [],
    ]);
    const byUser = Map.groupBy(facts.filter((fact) => examStatusAcceptsJournalRid(statuses.get(fact.uid), fact._id)), (fact) => fact.uid);
    const drafts = Map.groupBy(draftRows, (draft) => draft.uid);
    const selectedIds: ObjectId[] = [];
    const issued = students.map((student) => {
        const stored = statuses.get(student.uid);
        if (!stored) return null;
        if (stored.examJournalAfter !== undefined && !(stored.examJournalAfter instanceof ObjectId)) {
            throw new ValidationError('examJournalAfter', null, localizedErrorText`用户 ${student.uid} 的旧卷作答轮次边界无效。`);
        }
        const attempts = byUser.get(student.uid) ?? [];
        const status: LegacyStatus = frozen ? { ...stored, ...replayFrozenScores(tdoc, RULES[rule], stored, attempts) } : stored;
        if (rule === 'exam' && status.journal?.some((entry) => entry.pid === 0 && entry.status === STATUS.STATUS_WAITING
            && examStatusAcceptsJournalRid(status, entry.rid) && !attempts.some((item) => entry.rid.equals(item._id)))) {
            throw new ValidationError('journal', null,
                localizedErrorText`用户 ${student.uid} 的旧试卷缺少原始提交记录，无法确认等待评测的提交属于哪道题。`);
        }
        const saved = new Map((drafts.get(student.uid) ?? [])
            .filter((draft) => rule !== 'exam' || examStatusAcceptsDraft(status, draft))
            .map((draft) => [draft.pid, draft]));
        const paper = readRound({
            rule, beginAt: tdoc.beginAt, endAt: tdoc.endAt, now, startAt: status.startAt,
            finalizedAt: status.paperFinalizedAt, attemptsUsed: status.examAttemptsUsed,
            personalLimitHours: tdoc.duration > 0 ? tdoc.duration : null,
            hasIssuedPaper: status.issuedPaperPids !== undefined || status.issuedStatements !== undefined,
            hasOfficialFacts: !!(attempts.length || saved.size
                || Object.keys(status.detail ?? {}).length || status.score || status.penaltyScore),
            hasJournalFloor: status.examJournalAfter instanceof ObjectId,
        }, tdoc, status);
        if (!paper) return null;
        const { round, pids } = paper;
        if (!pids.length || Object.keys(status.detail ?? {}).some((key) => !pids.includes(Number(key)))) {
            throw new ValidationError('paperPids', null, localizedErrorText`用户 ${student.uid} 的旧试卷与计分题目不一致。`);
        }
        const grouped = Map.groupBy(attempts, (fact) => fact.pid);
        const order = frozen && rule !== 'exam' ? legacyJournalOrder(status.journal) : compareAccepted;
        const items = pids.map((pid) => {
            const tries = grouped.get(pid) ?? [];
            tries.sort(order);
            const selected = selectSubmissions(tdoc, status, pid, tries, request, order);
            for (const { fact } of selected) selectedIds.push(fact._id);
            return { pid, tries, selected, draft: saved.get(pid) };
        });
        return { status, round, items };
    });
    if (rule === 'exam') await assertSameExamAttempts(tdoc, rows);
    return { rows, statuses, issued, official, selectedIds, rule, includePaper };
}

/** Check only opening evidence here. An incomplete attempt must not prevent selecting other students. */
export async function previewLegacyStudents(tdoc: Tdoc, students: TeachParticipant[], now: Date) {
    const rule = legacyExportRule(tdoc);
    if (!students.length) return [];
    const { domainId, docId: tid, endAt } = tdoc;
    const personalLimitHours = tdoc.duration > 0 ? tdoc.duration : null;
    type Opening = Pick<LegacyStatus, 'uid' | 'startAt' | 'paperFinalizedAt'> & {
        hasIssuedPaper: boolean; hasScoreEvidence: boolean; hasFrozenSubmissions?: boolean;
    };
    const rows = await document.getMultiStatus(domainId, document.TYPE_CONTEST, {
        docId: tid, uid: { $in: students.map(({ uid }) => uid) }, attend: 1,
    }).project<Opening>({
        _id: 0, uid: 1, paperFinalizedAt: 1,
        ...(rule === 'exam' || personalLimitHours !== null ? { startAt: 1 } : {}),
        hasIssuedPaper: { $or: [
            { $ne: [{ $type: '$issuedPaperPids' }, 'missing'] }, { $ne: [{ $type: '$issuedStatements' }, 'missing'] },
        ] },
        hasScoreEvidence: { $or: [
            { $ne: [{ $ifNull: ['$detail', {}] }, {}] },
            { $ne: [{ $ifNull: ['$score', 0] }, 0] }, { $ne: [{ $ifNull: ['$penaltyScore', 0] }, 0] },
        ] },
        ...(usesLegacyPaperLock(tdoc) && isLocked(tdoc, now) ? { hasFrozenSubmissions: { $ne: [{ $ifNull: ['$display', {}] }, {}] } } : {}),
    }).toArray();
    const states = new Map<number, 'open' | 'closed' | null>();
    const unresolved: number[] = [];
    for (const row of rows) {
        if (states.has(row.uid)) throw new ValidationError('participants');
        const opening = legacyRoundOpening({
            rule, endAt, now, personalLimitHours, startAt: row.startAt, finalizedAt: row.paperFinalizedAt,
            hasIssuedPaper: row.hasIssuedPaper, hasOfficialFacts: row.hasScoreEvidence || row.hasFrozenSubmissions === true,
        });
        states.set(row.uid, opening?.state ?? null);
        if (!opening) unresolved.push(row.uid);
    }
    if (unresolved.length) {
        // A saved answer or a queued submission can precede the first score and any recorded personal start.
        const scope = { uid: { $in: unresolved }, pid: { $in: tdoc.pids } };
        const [submitted, saved] = await Promise.all([
            record.getMulti(domainId, { ...scope, ...legacyOfficialRecordFilter(tid) }).project<{ uid: number }>({ _id: 0, uid: 1 }).toArray(),
            rule === 'homework' || rule === 'exam' ? draftCollection.find({ domainId, tid, ...scope, answers: { $exists: true } })
                .project<{ uid: number }>({ _id: 0, uid: 1 }).toArray() : [],
        ]);
        for (const { uid } of [...submitted, ...saved]) states.set(uid, now >= endAt ? 'closed' : 'open');
    }
    return students.map((student) => ({
        ...exportIdentity(student), state: states.get(student.uid) ?? 'unstarted' as const,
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
