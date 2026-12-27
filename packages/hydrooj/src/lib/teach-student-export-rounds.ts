import {
    activePaperPids, codeScoreBreakdown, paperAward, paperPointEntry, paperProblemMaximum, pointsForIssuedRound,
    roundPersonalEnd, roundTotal, scaleByContestProblemScore, scoreboardRoundMaximum, selectRound, STATUS,
    type CodeAttempt, type OfficialAnswer, type SetConfig, type TeachExportProblem, type TeachExportStudent,
    type TeachExportSubmission, type TeachStudentExportRequest,
} from '@hydrooj/common';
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
import { readExportRows, readLockedJournals, type SavedAnswer } from './teach-student-export-facts';

interface ExportRound extends RoundDoc {
    saved: OfficialAnswer[];
    records: RecordDoc[];
    recordPids: Map<string, number>;
    attempts: CodeAttempt[];
    unknownMaxima?: Set<number>;
}

interface ExportFacts {
    problems: Map<number, ExportProblemInfo>;
    weights: Map<number, number>;
    judged: Set<number>;
    journals: Awaited<ReturnType<typeof readLockedJournals>>;
}

function incomplete(round: RoundDoc, pid: number): never {
    throw new ValidationError('pid', null, localizedErrorText`第 ${round.roundNo} 轮题目 ${pid} 的正式作答或代码记录缺失，无法生成完整答卷。`);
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
    // Recomputing a score from only the surviving records can silently select a different submission or round.
    for (const { pid, rid } of Object.values(round.detail ?? {})) {
        if (rid && recordPids.get(rid.toHexString()) !== pid) incomplete(round, pid);
    }
    const deadline = roundPersonalEnd(settings, tdoc.endAt, round.startedAt);
    if (round.state === 'open' && now >= deadline) {
        projected.state = 'closed';
        projected.closedAt = deadline;
    }
    projected.saved = answersWithManualGrades(saved, records);
    // A withdrawal affects the score only. The exported answers and their labels follow the issued paper.
    const scored = roundTotal(settings, activePaperPids(round.paperPids, tdoc.setPoints), projected.saved, attempts, facts.weights, facts.judged,
        round.scoreStartedAt ?? round.startedAt, pointsForIssuedRound(tdoc.setPoints, round));
    return { ...projected, total: scored.total, detail: setRoundDetail(scored) };
}

function compareRecords(a: RecordDoc, b: RecordDoc) {
    return +setRecordAcceptedAt(a._id, a.setAcceptedAt) - +setRecordAcceptedAt(b._id, b.setAcceptedAt)
        || a._id.toHexString().localeCompare(b._id.toHexString());
}

/** The final submission and every contribution used for historical scoring must have a verifiable source. */
function checkLockedHistory(
    round: ExportRound, pid: number, facts: ExportFacts, latest: boolean, lastRid: string | undefined,
) {
    const legacy = round.legacy;
    if (!legacy?.scoreLocked) return;
    const detail = round.detail?.[pid];
    if (!latest && lastRid && !detail?.rid) incomplete(round, pid);
    if (latest && detail?.rid && (!lastRid || detail.rid.toHexString() > lastRid)) incomplete(round, pid);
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
        if (bound ? !bound.delete(rid) : !lastRid || rid > lastRid) incomplete(round, pid);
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
    journal: ReturnType<typeof checkLockedHistory>,
): TeachExportSubmission[] {
    const attempts = round.attempts.filter((attempt) => attempt.pid === pid);
    const locked = round.legacy?.scoreLocked;
    const rule = locked && round.legacy?.sourceRule;
    const { scores, subtasks } = rule === 'strictioi' || rule === 'ledo'
        ? legacyCodeScoreBreakdown({ codePolicy: rule === 'strictioi' ? 'subtask_best' : 'retry_decay', late: { enabled: false } },
            attempts, journal)
        : codeScoreBreakdown(config.settings, attempts);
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
    const answer = saved ? formatExportAnswer(kind, saved.body) : null;
    const rows = judged ? round.records.filter((row) => row.pid === pid && row.setAnswerVersion === undefined
        && row.status !== STATUS.STATUS_CANCELED && row.status !== STATUS.STATUS_IGNORED).sort(compareRecords) : [];
    const pending = rows.some((row) => !isJudgedSetStatus(row.status) || row.judgeAt == null);
    const grading = kind === 'subjective' && !!saved && saved.status === STATUS.STATUS_WAITING;
    const locked = round.legacy?.scoreLocked;
    const hasAnswer = rows.length > 0 || answer !== null || (locked && !!(detail?.rid || detail?.acceptedAt || detail?.score));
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
    const journal = checkLockedHistory(round, pid, facts, latest, judged ? rows.at(-1)?._id.toHexString() : saved?.rid);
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
    const [problems, { answers, records }, journals] = await Promise.all([
        loadExportProblems(tdoc, pids, request.kind === 'papers' && rounds.some((round) => round.issuedStatements === undefined)),
        readExportRows(tdoc, rounds),
        readLockedJournals(tdoc, request.kind === 'papers' ? rounds : []),
    ]);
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
