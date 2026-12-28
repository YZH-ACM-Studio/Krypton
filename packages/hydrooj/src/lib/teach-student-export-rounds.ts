import {
    activePaperPids, codeScoreBreakdown, paperAward, paperPointEntry, paperProblemMaximum, pointsForIssuedRound,
    roundPersonalEnd, roundTotal, scaleByContestProblemScore, scoreboardRoundMaximum, selectRound, STATUS,
    type CodeAttempt, type SetConfig, type TeachExportProblem, type TeachExportStudent,
    type TeachExportSubmission, type TeachStudentExportRequest,
} from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { RecordDoc, Tdoc } from '../interface';
import { restoreIssuedStatements } from './issued-paper';
import record from '../model/record';
import { participantKey, type RoundDoc } from '../model/set-round';
import db from '../service/db';
import { answersWithManualGrades, isJudgedSetStatus, judgedSetAttempts, legacyCodeScoreBreakdown, setRecordAcceptedAt } from './set-judged-attempts';
import { setRoundDetail } from './set-score-projection';
import type { TeachParticipant } from './teach-participants';
import {
    exportIdentity, formatExportAnswer, loadExportProblems, submittedCode, unstartedStudent, type ExportProblemInfo,
} from './teach-student-export-content';
import { readExportJournals, readExportRows, type ExportJournalEntry, type SavedAnswer } from './teach-student-export-facts';

interface ExportRound extends RoundDoc {
    saved: SavedAnswer[];
    records: RecordDoc[];
    recordPids: Map<string, number>;
    attempts: CodeAttempt[];
    unknownMaxima?: Set<number>;
}

interface ExportFacts {
    problems: Map<number, ExportProblemInfo>;
    weights: Map<number, number>;
    judged: Set<number>;
    journals: Map<string, ExportJournalEntry[]>;
}

function incomplete(round: RoundDoc, pid: number): never {
    throw new ValidationError('pid', null, localizedErrorText`用户 ${round.participantKey.slice(2)} 第 ${round.roundNo} 轮题目 ${pid} 的正式作答或代码记录缺失，无法生成完整答卷。`);
}

/** A stored detail identifies only one record, even if several contributed to the score. */
function checkScoringSources(tdoc: Tdoc, round: ExportRound, facts: ExportFacts) {
    const journal = facts.journals.get(round._id.toHexString());
    const logged = new Map<string, ExportJournalEntry>();
    for (const entry of journal ?? []) {
        const { pid, status } = entry;
        const rid = entry.rid.toHexString();
        const boundPid = round.recordPids.get(rid);
        if (boundPid !== undefined && boundPid !== pid) incomplete(round, boundPid);
        if (!facts.judged.has(pid) || !round.paperPids.includes(pid)) continue;
        if (logged.has(rid)) {
            throw new ValidationError('journal', null, localizedErrorText`用户 ${round.participantKey.slice(2)} 第 ${round.roundNo} 轮题目 ${pid} 的原始提交日志重复，无法核实计分顺序。`);
        }
        logged.set(rid, entry);
        if (status === STATUS.STATUS_CANCELED || status === STATUS.STATUS_IGNORED) continue;
        if (boundPid === undefined) incomplete(round, pid);
    }
    for (const { pid, rid, acceptedAt, score } of Object.values(round.detail ?? {})) {
        if (rid && round.recordPids.get(rid.toHexString()) !== pid) incomplete(round, pid);
        if (!facts.judged.has(pid) && (rid || acceptedAt || score) && !round.saved.some((answer) => answer.pid === pid)) incomplete(round, pid);
    }
    for (const row of round.records) {
        const { pid, status } = row;
        if (!facts.judged.has(pid) || status === STATUS.STATUS_CANCELED || status === STATUS.STATUS_IGNORED) continue;
        if (row.setAnswerVersion !== undefined) incomplete(round, pid);
        const entry = logged.get(row._id.toHexString());
        const complete = isJudgedSetStatus(status) && row.judgeAt != null;
        if (round.legacy && complete && !entry) incomplete(round, pid);
        if (!complete && !tdoc.setPoints?.[pid]?.excluded && (row.rejudged || round.detail?.[pid]?.rid?.equals(row._id)
            || (entry && isJudgedSetStatus(entry.status)))) {
            throw new ValidationError('record', null, localizedErrorText`用户 ${row.uid} 第 ${round.roundNo} 轮题目 ${pid} 的原计分记录尚未完成评测，请稍后重试导出。`);
        }
    }
}

/** Same live scoring inputs as the scoreboard. Never settle, open, save or close a stored round here. */
function projectRound(
    tdoc: Tdoc, config: SetConfig, facts: ExportFacts, round: RoundDoc, saved: SavedAnswer[], records: RecordDoc[], now: Date,
): ExportRound {
    const { settings } = config;
    const assigned = new Set(round.paperPids);
    if (assigned.size !== round.paperPids.length || saved.some((answer) => !assigned.has(answer.pid))
        || new Set(saved.map((answer) => answer.pid)).size !== saved.length
        || records.some((row) => !assigned.has(row.pid) || participantKey(row.uid) !== round.participantKey)) {
        throw new TypeError(`teach_export_round_scope:${round._id}`);
    }
    const attempts = judgedSetAttempts(records);
    const recordPids = new Map(records.map((row) => [row._id.toHexString(), row.pid]));
    const projected: ExportRound = { ...round, records, recordPids, saved, attempts };
    projected.maxPoints = scoreboardRoundMaximum(tdoc, round, (pid) => facts.problems.get(pid)?.rawMax);
    if (round.legacy?.scoreLocked) {
        // A waiting placeholder can preserve a zero grade even when the original submission scored above today's scale.
        const unknown = new Set<number>();
        for (const attempt of attempts) {
            const rawMax = tdoc.setPoints?.[attempt.pid]?.rawMax ?? facts.problems.get(attempt.pid)?.rawMax;
            if (rawMax === undefined || attempt.score > rawMax + 1e-6) unknown.add(attempt.pid);
        }
        projected.unknownMaxima = unknown;
        if (unknown.size && round.maxPoints === undefined) projected.maxPoints = undefined;
        return projected;
    }
    checkScoringSources(tdoc, projected, facts);
    const deadline = roundPersonalEnd(settings, tdoc.endAt, round.startedAt);
    if (round.state === 'open' && now >= deadline) {
        projected.state = 'closed';
        projected.closedAt = deadline;
    }
    projected.saved = answersWithManualGrades(saved, records);
    // A withdrawal affects the score only. The exported answers and their labels follow the issued paper.
    const scored = roundTotal(settings, activePaperPids(round.paperPids, tdoc.setPoints), projected.saved, attempts, facts.weights, facts.judged,
        round.scoreStartedAt ?? round.startedAt, pointsForIssuedRound(tdoc.setPoints, round));
    const detail = setRoundDetail(scored);
    if (!round.scoreDirty && round.scoreRevision === config.revision) {
        const originalIOI = settings.codePolicy === 'highest' && round.legacy?.sourceRule === 'ioi'
            ? new Map(attempts.map((attempt) => [attempt.recordId, attempt])) : null;
        for (const item of Object.values(detail)) {
            const stored = round.detail?.[item.pid];
            if (!stored || !facts.judged.has(item.pid)) continue;
            if (settings.codePolicy === 'subtask_best' && stored.score > item.score + 1e-9) incomplete(round, item.pid);
            // The migration verified marks, not the RID used to break a same-second tie.
            if (!originalIOI || !stored.rid || !item.rid || item.rid.equals(stored.rid) || Math.abs(stored.score - item.score) > 1e-9) continue;
            const original = originalIOI.get(stored.rid.toHexString());
            const picked = originalIOI.get(item.rid.toHexString());
            if (original && picked && original.status === stored.status && original.score === picked.score
                && +original.acceptedAt === +picked.acceptedAt && +original.acceptedAt === stored.acceptedAt?.getTime()) {
                item.rid = stored.rid;
                item.status = original.status;
            }
        }
    }
    return { ...projected, total: scored.total, detail };
}

function compareRecords(a: RecordDoc, b: RecordDoc) {
    return +setRecordAcceptedAt(a._id, a.setAcceptedAt) - +setRecordAcceptedAt(b._id, b.setAcceptedAt)
        || a._id.toHexString().localeCompare(b._id.toHexString());
}

/** A historical whole-second receipt cannot be ordered against an exact receipt in that second. */
function checkLastReceipt(round: ExportRound, pid: number, codeRows: RecordDoc[], saved?: SavedAnswer) {
    if (round.legacy?.sourceRule !== 'exam' && round.legacy?.sourceRule !== 'homework') return;
    const receipts = saved ? round.records.filter((row) => row.pid === pid
        && row.status !== STATUS.STATUS_CANCELED && row.status !== STATUS.STATUS_IGNORED) : codeRows;
    const last = saved ? receipts.find((row) => row._id.toHexString() === saved.rid) : codeRows.at(-1);
    if (!last) return;
    const second = (row: RecordDoc) => Math.floor(+setRecordAcceptedAt(row._id, row.setAcceptedAt) / 1000);
    if (receipts.some((row) => (row.setAcceptedAt === undefined) !== (last.setAcceptedAt === undefined) && second(row) === second(last))) {
        throw new ValidationError('record', null, localizedErrorText`用户 ${last.uid} 第 ${round.roundNo} 轮题目 ${pid} 的同秒提交缺少精确受理时间，无法确认末次作答。`);
    }
}

/** The final submission and every contribution used for historical scoring must have a verifiable source. */
function checkLockedHistory(
    round: ExportRound, pid: number, facts: ExportFacts, latest: boolean, lastRid: string | undefined, lastAt: Date | undefined,
) {
    const legacy = round.legacy;
    if (!legacy?.scoreLocked) return;
    const detail = round.detail?.[pid];
    const lostLast = (id: ObjectId, acceptedAt?: Date | null) => {
        if (!lastRid) return true;
        const rid = id.toHexString();
        if (rid === lastRid || (facts.judged.has(pid) && round.recordPids.get(rid) === pid)) return false;
        if (lastAt && (legacy.sourceRule === 'exam' || legacy.sourceRule === 'homework')) {
            const time = +setRecordAcceptedAt(id, acceptedAt ?? undefined);
            if (acceptedAt == null && time === Math.floor(+lastAt / 1000) * 1000) return true;
            if (time !== +lastAt) return time > +lastAt;
        }
        return rid > lastRid;
    };
    if (!latest && lastRid && !detail?.rid) incomplete(round, pid);
    if (latest && detail?.rid && lostLast(detail.rid, detail.acceptedAt)) incomplete(round, pid);
    // Strict IOI needs every potential winner. A Ledo retry penalty depends on all earlier attempts.
    const allRequired = facts.judged.has(pid) && ((!latest && legacy.sourceRule === 'strictioi')
        || (latest && legacy.sourceRule === 'ledo' && detail?.rid?.toHexString() !== lastRid));
    if (!latest && !allRequired) return;
    const journal = facts.journals.get(round._id.toHexString());
    if (!journal) {
        throw new ValidationError('journal', null, localizedErrorText`第 ${round.roundNo} 轮缺少原始提交记录，无法核实历史答卷。`);
    }
    const bound = allRequired ? new Set(round.attempts.filter((item) => item.pid === pid).map((item) => item.recordId)) : null;
    if (bound && detail?.rid && !bound.has(detail.rid.toHexString())) incomplete(round, pid);
    const ordered: typeof journal = [];
    for (const item of journal) {
        if (item.status === STATUS.STATUS_CANCELED || item.status === STATUS.STATUS_IGNORED) continue;
        const rid = item.rid.toHexString();
        // Old exam journals omitted the question number. Only the matching formal record can identify it.
        const question = legacy.sourceRule === 'exam' && item.pid === 0 && item.status === STATUS.STATUS_WAITING
            ? round.recordPids.get(rid) : item.pid;
        if (question === undefined) {
            throw new ValidationError('journal', null, localizedErrorText`第 ${round.roundNo} 轮缺少原始提交记录，无法确认等待评测的提交属于哪道题。`);
        }
        if (question !== pid) continue;
        if (bound ? !bound.delete(rid) : lostLast(item.rid, item.setAcceptedAt)) incomplete(round, pid);
        ordered.push(item);
    }
    if (bound?.size) incomplete(round, pid);
    return ordered;
}

/** Fetch source text only for the selected submissions, after determining the counting round and scores. */
interface SelectedSource {
    round: RoundDoc;
    record: RecordDoc;
    kind: TeachExportProblem['kind'];
    submission: TeachExportSubmission;
}

function selectSubmissions(
    tdoc: Tdoc, config: SetConfig, round: ExportRound, pid: number, info: ExportProblemInfo,
    rows: RecordDoc[], latest: boolean, withdrawn: boolean, sources: SelectedSource[],
    journal: ExportJournalEntry[] | undefined,
): TeachExportSubmission[] {
    const attempts = round.attempts.filter((attempt) => attempt.pid === pid);
    const locked = round.legacy?.scoreLocked;
    const rule = locked && round.legacy?.sourceRule;
    const migratedStrict = round.legacy?.sourceRule === 'strictioi' && config.settings.codePolicy === 'subtask_best';
    const { scores, subtasks } = rule === 'strictioi' || rule === 'ledo'
        ? legacyCodeScoreBreakdown({ codePolicy: rule === 'strictioi' ? 'subtask_best' : 'retry_decay', late: { enabled: false } },
            attempts, journal)
        : migratedStrict ? legacyCodeScoreBreakdown(config.settings, attempts, journal) : codeScoreBreakdown(config.settings, attempts);
    const winners = new Map<string, string[]>();
    const detail = round.detail?.[pid];
    if (!latest && !withdrawn && (!locked || rule === 'strictioi')) {
        let total = 0;
        for (const [key, { recordId, score }] of subtasks) {
            if (score === 0) continue;
            total += score;
            const list = winners.get(recordId) ?? [];
            list.push(key);
            winners.set(recordId, list);
        }
        if (locked && Math.abs(scaleByContestProblemScore(tdoc, pid, total) - (detail?.score ?? 0)) > 1e-9) {
            throw new ValidationError('subtasks', null, localizedErrorText`第 ${round.roundNo} 轮题目 ${pid} 缺少与历史计分结果一致的子任务提交。`);
        }
    }
    if (!winners.size) {
        const rid = latest || withdrawn ? rows.at(-1)?._id : detail?.rid ?? rows.at(-1)?._id;
        if (!rid) {
            if (detail?.acceptedAt || detail?.rid || detail?.score) incomplete(round, pid);
            return [];
        }
        winners.set(rid.toHexString(), []);
    }
    const points = !locked && pointsForIssuedRound(tdoc.setPoints, round);
    const selected: TeachExportSubmission[] = [];
    for (const [rid, keys] of winners) {
        const row = rows.find((item) => item._id.toHexString() === rid);
        if (!row) incomplete(round, pid);
        const raw = scores.get(rid);
        const score = locked && rule !== 'strictioi' && detail?.rid?.equals(row._id) ? detail.score
            : withdrawn || raw === undefined ? null
                : points ? paperAward(paperPointEntry(points, pid), raw) : scaleByContestProblemScore(tdoc, pid, raw);
        const submission = { rid, score, code: '', lang: row.lang, subtasks: keys };
        sources.push({ round, record: row, kind: info.kind, submission });
        selected.push(submission);
    }
    return selected;
}

function problemForExport(
    tdoc: Tdoc, config: SetConfig, facts: ExportFacts, round: ExportRound, pid: number,
    request: TeachStudentExportRequest, sources: SelectedSource[],
): TeachExportProblem {
    const info = facts.problems.get(pid);
    if (!info) incomplete(round, pid);
    const { title, kind, judged, displayPid, rawMax, statement, options } = info;
    const detail = round.detail?.[pid];
    const saved = round.saved.find((answer) => answer.pid === pid);
    const answer = saved && request.kind === 'papers' ? formatExportAnswer(kind, saved.body) : null;
    if (saved && request.kind === 'grades' && (typeof saved.hasAnswer !== 'boolean' || typeof saved.textBody !== 'boolean'
        || (saved.textBody && kind !== 'subjective'))) throw new TypeError('teach_export_answer_invalid');
    const rows = judged ? round.records.filter((row) => row.pid === pid && row.setAnswerVersion === undefined
        && row.status !== STATUS.STATUS_CANCELED && row.status !== STATUS.STATUS_IGNORED).sort(compareRecords) : [];
    const pending = rows.some((row) => !isJudgedSetStatus(row.status) || row.judgeAt == null);
    const grading = kind === 'subjective' && !!saved && saved.status === STATUS.STATUS_WAITING;
    const locked = round.legacy?.scoreLocked;
    const hasAnswer = rows.length > 0 || answer !== null || saved?.hasAnswer || (locked && !!(detail?.rid || detail?.acceptedAt || detail?.score));
    const status = pending ? 'judging' : grading ? 'grading' : hasAnswer ? 'answered' : 'unanswered';
    const withdrawn = !locked && tdoc.setPoints?.[pid]?.excluded === true;
    const maximum = locked
        ? paperProblemMaximum({ score: tdoc.score }, pid, tdoc.setPoints?.[pid]?.rawMax ?? rawMax)
        : paperProblemMaximum(tdoc, pid, rawMax);
    const maxScore = withdrawn || (locked && (round.maxPoints === undefined || round.unknownMaxima?.has(pid)
        || (detail?.score ?? 0) > maximum + 1e-6)) ? null : maximum;
    const score = withdrawn || grading || (pending && !detail?.rid) ? null : detail?.score ?? 0;
    const base: TeachExportProblem = {
        pid, title, kind, ...(displayPid ? { displayPid } : {}), maxScore, score, status, ...(withdrawn ? { withdrawn } : {}),
    };
    if (request.kind === 'grades') return base;
    if (locked && !judged && hasAnswer && !saved) incomplete(round, pid);
    const latest = request.round === 'latest';
    const last = rows.at(-1);
    if (latest || withdrawn) checkLastReceipt(round, pid, rows, saved);
    const journal = locked
        ? checkLockedHistory(round, pid, facts, latest, judged ? last?._id.toHexString() : saved?.rid,
            last ? setRecordAcceptedAt(last._id, last.setAcceptedAt) : saved?.acceptedAt)
        : facts.journals.get(round._id.toHexString());
    const submissions = judged ? selectSubmissions(tdoc, config, round, pid, info, rows, latest, withdrawn, sources, journal) : [];
    return { ...base, paper: { statement, options, answer, submissions } };
}

async function fillSelectedCode(tdoc: Tdoc, sources: SelectedSource[]) {
    if (!sources.length) return;
    const docs = await record.coll.find({
        domainId: tdoc.domainId, contest: tdoc.docId, _id: { $in: sources.map((source) => source.record._id) },
        status: { $nin: [STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED] },
    }, { projection: { _id: 1, setRoundId: 1, pid: 1, uid: 1, code: 1, 'files.code': 1 } }).toArray();
    const byRid = new Map(docs.map((row) => [row._id.toHexString(), row]));
    for (const { round, record: original, kind, submission } of sources) {
        const row = byRid.get(submission.rid);
        if (!row || !row.setRoundId?.equals(round._id) || row.uid !== original.uid || row.pid !== original.pid) {
            incomplete(round, original.pid);
        }
        if (row.files?.code || typeof row.code !== 'string' || !row.code.length) {
            throw new ValidationError('code', null, localizedErrorText`题目 ${row.pid} 的提交 ${submission.rid} 缺少可导出的代码文本。`);
        }
        submission.code = submittedCode(kind, row.code);
    }
}

export async function configuredStudentExports(
    tdoc: Tdoc, config: SetConfig, students: TeachParticipant[], request: TeachStudentExportRequest, now: Date,
): Promise<TeachExportStudent[]> {
    if (!students.length) return [];
    const { domainId, docId: tid } = tdoc;
    const keys = students.map(({ uid }) => participantKey(uid));
    const available = await db.collection<RoundDoc>('contest.rounds').find({
        domainId, tid, participantKey: { $in: keys },
    }).sort({ roundNo: 1 }).toArray();
    if (!available.length) return students.map(unstartedStudent);
    const rounds = request.round === 'latest'
        ? [...new Map(available.map((row) => [row.participantKey, row])).values()]
        : available;
    const pids = [...new Set(rounds.flatMap((round) => round.paperPids))];
    const [problems, { answers, records }] = await Promise.all([
        loadExportProblems(tdoc, pids, request.kind === 'papers' && rounds.some((round) => round.issuedStatements === undefined)),
        readExportRows(tdoc, rounds, request.kind === 'papers'),
    ]);
    const journals = request.kind === 'grades' && rounds.every((round) => round.legacy?.scoreLocked)
        ? new Map<string, ExportJournalEntry[]>() : await readExportJournals(tdoc, students.map((student) => student.uid), available, rounds, records);
    const facts: ExportFacts = {
        problems, journals,
        judged: new Set(pids.filter((pid) => problems.get(pid)?.judged)),
        weights: new Map(pids.map((pid) => [pid, tdoc.score?.[pid] ?? 100])),
    };
    const answersByRound = Map.groupBy(answers, (answer) => answer.roundId.toHexString());
    const recordsByRound = Map.groupBy(records, (row) => row.setRoundId!.toHexString());
    const byKey = Map.groupBy(rounds, (round) => round.participantKey);
    const sources: SelectedSource[] = [];
    const issued: Parameters<typeof restoreIssuedStatements>[1] = [];
    const result = students.map((student): TeachExportStudent => {
        const existing = byKey.get(participantKey(student.uid));
        if (!existing?.length) return unstartedStudent(student);
        const projected = existing.map((round) => {
            const key = round._id.toHexString();
            return projectRound(tdoc, config, facts, round, answersByRound.get(key) ?? [], recordsByRound.get(key) ?? [], now);
        });
        const round = request.round === 'latest' ? projected.at(-1) : selectRound(config.settings, projected);
        if (!round) throw new TypeError('teach_export_round_invalid');
        const items = round.paperPids.map((pid) => problemForExport(tdoc, config, facts, round, pid, request, sources));
        issued.push({ issuedStatements: round.issuedStatements, problems: items });
        return {
            ...exportIdentity(student),
            roundNo: round.roundNo,
            state: round.state,
            total: round.total,
            maxScore: round.maxPoints ?? null,
            problems: items,
        };
    });
    await restoreIssuedStatements(tdoc, issued);
    await fillSelectedCode(tdoc, sources);
    return result;
}
