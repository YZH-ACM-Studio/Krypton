import {
    activePaperPids, codeScoreBreakdown, paperAward, paperPointEntry, paperProblemMaximum, pointsForIssuedRound,
    roundPersonalEnd, roundTotal, scaleByContestProblemScore, scoreboardRoundMaximum, selectRound, STATUS,
    type CodeAttempt, type OfficialAnswer, type SetConfig, type TeachExportProblem, type TeachExportStudent,
    type TeachExportSubmission, type TeachStudentExportRequest,
} from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { RecordDoc, Tdoc } from '../interface';
import record from '../model/record';
import { participantKey, type RoundDoc } from '../model/set-round';
import db from '../service/db';
import { answersWithManualGrades, isJudgedSetStatus, judgedSetAttempts, setRecordAcceptedAt } from './set-judged-attempts';
import { setRoundDetail } from './set-score-projection';
import type { TeachParticipant } from './teach-participants';
import {
    exportIdentity, formatExportAnswer, loadExportProblems, submittedCode, unstartedStudent, type ExportProblemInfo,
} from './teach-student-export-content';

interface SavedAnswer extends OfficialAnswer {
    domainId: string;
    roundId: ObjectId;
}

interface ExportRound extends RoundDoc {
    saved: OfficialAnswer[];
    records: RecordDoc[];
    attempts: CodeAttempt[];
}

interface ExportFacts {
    problems: Map<number, ExportProblemInfo>;
    weights: Map<number, number>;
    judged: Set<number>;
}

function incomplete(round: RoundDoc, pid: number): never {
    throw new ValidationError('pid', null, localizedErrorText`第 ${round.roundNo} 轮题目 ${pid} 的正式作答或代码记录缺失，无法生成完整答卷。`);
}

/** Same live scoring inputs as the scoreboard. Never settle, open, save or close a stored round here. */
function projectRound(
    tdoc: Tdoc, config: SetConfig, facts: ExportFacts, round: RoundDoc, saved: SavedAnswer[], records: RecordDoc[], now: Date,
): ExportRound {
    const { settings } = config;
    const locked = round.legacy?.scoreLocked;
    const paperPids = locked ? round.paperPids : activePaperPids(round.paperPids, tdoc.setPoints);
    const assigned = new Set(round.paperPids);
    if (assigned.size !== round.paperPids.length || saved.some((answer) => !assigned.has(answer.pid))
        || new Set(saved.map((answer) => answer.pid)).size !== saved.length
        || records.some((row) => !assigned.has(row.pid) || participantKey(row.uid) !== round.participantKey)) {
        throw new TypeError(`teach_export_round_scope:${round._id}`);
    }
    const attempts = judgedSetAttempts(records);
    const projected = { ...round, paperPids, records, saved, attempts };
    projected.maxPoints = scoreboardRoundMaximum(tdoc, round, (pid) => facts.problems.get(pid)?.rawMax);
    if (locked) return projected;
    const deadline = roundPersonalEnd(settings, tdoc.endAt, round.startedAt);
    if (round.state === 'open' && now >= deadline) {
        projected.state = 'closed';
        projected.closedAt = deadline;
    }
    projected.saved = answersWithManualGrades(saved, records);
    const scored = roundTotal(settings, paperPids, projected.saved, attempts, facts.weights, facts.judged,
        round.scoreStartedAt ?? round.startedAt, pointsForIssuedRound(tdoc.setPoints, round));
    return { ...projected, total: scored.total, detail: setRoundDetail(scored) };
}

function compareRecords(a: RecordDoc, b: RecordDoc) {
    return +setRecordAcceptedAt(a._id, a.setAcceptedAt) - +setRecordAcceptedAt(b._id, b.setAcceptedAt)
        || a._id.toHexString().localeCompare(b._id.toHexString());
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
    rows: RecordDoc[], latest: boolean, sources: SelectedSource[],
): TeachExportSubmission[] {
    const attempts = round.attempts.filter((attempt) => attempt.pid === pid);
    const { scores, subtasks } = codeScoreBreakdown(config.settings, attempts);
    const winners = new Map<string, string[]>();
    const detail = round.detail?.[pid];
    if (!latest && !round.legacy?.scoreLocked) {
        for (const [key, { recordId, score }] of subtasks) {
            if (score === 0) continue;
            const list = winners.get(recordId) ?? [];
            list.push(key);
            winners.set(recordId, list);
        }
    }
    if (!winners.size) {
        const rid = latest ? rows.at(-1)?._id : detail?.rid ?? rows.at(-1)?._id;
        if (!rid) {
            if (detail?.acceptedAt || detail?.rid || detail?.score) incomplete(round, pid);
            return [];
        }
        winners.set(rid.toHexString(), []);
    }
    const points = !round.legacy?.scoreLocked && pointsForIssuedRound(tdoc.setPoints, round);
    const selected: TeachExportSubmission[] = [];
    for (const [rid, keys] of winners) {
        const row = rows.find((item) => item._id.toHexString() === rid);
        if (!row) incomplete(round, pid);
        const raw = scores.get(rid);
        const score = raw === undefined ? null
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
    const maxScore = locked
        ? paperProblemMaximum({ score: tdoc.score }, pid, tdoc.setPoints?.[pid]?.rawMax ?? rawMax)
        : paperProblemMaximum(tdoc, pid, rawMax);
    const score = grading || (pending && !detail?.rid) ? null : detail?.score ?? 0;
    const base: TeachExportProblem = { pid, title, kind, ...(displayPid ? { displayPid } : {}), maxScore, score, status };
    if (request.kind === 'grades') return base;
    if (locked && !judged && hasAnswer && !saved) incomplete(round, pid);
    const submissions = judged ? selectSubmissions(tdoc, config, round, pid, info, rows, request.round === 'latest', sources) : [];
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
    const ids = rounds.map((round) => round._id);
    const pids = [...new Set(rounds.flatMap((round) => round.legacy?.scoreLocked
        ? round.paperPids : activePaperPids(round.paperPids, tdoc.setPoints)))];
    const [problems, answers, records] = await Promise.all([
        loadExportProblems(tdoc, pids, request.kind === 'papers'),
        db.collection<SavedAnswer>('contest.answers').find({ domainId, roundId: { $in: ids } }, {
            projection: { roundId: 1, pid: 1, body: 1, rawScore: 1, acceptedAt: 1, version: 1, rid: 1, status: 1 },
        }).toArray(),
        record.coll.find({
            domainId, contest: tid, setRoundId: { $in: ids }, contestTeamId: { $exists: false },
            virtualAttemptId: { $exists: false }, setPractice: { $exists: false }, setPracticePretest: { $exists: false },
            input: { $exists: false }, hackTarget: { $exists: false },
        }, { projection: {
            _id: 1, uid: 1, pid: 1, setRoundId: 1, setAcceptedAt: 1, setAnswerVersion: 1,
            lang: 1, status: 1, score: 1, subtasks: 1, judgeAt: 1, manualGrade: 1,
        } }).toArray(),
    ]);
    const facts: ExportFacts = {
        problems,
        judged: new Set(pids.filter((pid) => problems.get(pid)?.judged)),
        weights: new Map(pids.map((pid) => [pid, tdoc.score?.[pid] ?? 100])),
    };
    const answersByRound = Map.groupBy(answers, (answer) => answer.roundId.toHexString());
    const recordsByRound = Map.groupBy(records, (row) => row.setRoundId!.toHexString());
    const byKey = Map.groupBy(rounds, (round) => round.participantKey);
    const sources: SelectedSource[] = [];
    const result = students.map((student): TeachExportStudent => {
        const existing = byKey.get(participantKey(student.uid));
        if (!existing?.length) return unstartedStudent(student);
        const projected = existing.map((round) => {
            const key = round._id.toHexString();
            return projectRound(tdoc, config, facts, round, answersByRound.get(key) ?? [], recordsByRound.get(key) ?? [], now);
        });
        const round = request.round === 'latest' ? projected.at(-1) : selectRound(config.settings, projected);
        if (!round) throw new TypeError('teach_export_round_invalid');
        return {
            ...exportIdentity(student),
            roundNo: round.roundNo,
            state: round.state,
            total: round.total,
            maxScore: round.maxPoints ?? null,
            problems: round.paperPids.map((pid) => problemForExport(tdoc, config, facts, round, pid, request, sources)),
        };
    });
    await fillSelectedCode(tdoc, sources);
    return result;
}
