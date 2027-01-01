import { effectiveProblemKind, STATUS, type ContestAfterDeadlineEvaluation } from '@hydrooj/common';
import type { Collection, ObjectId } from 'mongodb';
import type { BaseUserDict, ProblemDict, RecordDoc, ScoreboardNode, ScoreboardRow, Tdoc } from '../interface';
import * as contest from '../model/contest';
import record from '../model/record';
import { participantKey, scoringRoundPapers } from '../model/set-round';
import user from '../model/user';
import { parsePracticeConfigObject } from './problem-config';
import { canSubmitSetPractice, setPracticeAward } from './set-problem-fact';
import { practicePaperFromRound } from './set-practice';
import { practicePurpose } from './set-publication';

type Cell = NonNullable<ScoreboardNode['practice']>;
interface PracticeScoreCandidate {
    score: number;
    judgeMaxScore: number | null;
}

interface Best {
    _id: { uid: number; paper: string; pid: number };
    best: number | null;
    candidates?: PracticeScoreCandidate[];
    pending: number;
    accepted: number;
}

export function practiceBests(records: Pick<Collection<RecordDoc>, 'aggregate'>, tdoc: Tdoc, pids: number[], uids?: number[]) {
    const pending = [STATUS.STATUS_WAITING, STATUS.STATUS_FETCHED, STATUS.STATUS_COMPILING, STATUS.STATUS_JUDGING];
    const valid = [STATUS.STATUS_ACCEPTED, STATUS.STATUS_WRONG_ANSWER, STATUS.STATUS_TIME_LIMIT_EXCEEDED, STATUS.STATUS_MEMORY_LIMIT_EXCEEDED,
        STATUS.STATUS_OUTPUT_LIMIT_EXCEEDED, STATUS.STATUS_RUNTIME_ERROR, STATUS.STATUS_COMPILE_ERROR, STATUS.STATUS_FORMAT_ERROR];
    return records.aggregate<Best>([
        { $match: { domainId: tdoc.domainId, 'setPractice.tid': tdoc.docId, pid: { $in: pids }, scoreCancellation: { $exists: false },
            ...(uids && { uid: { $in: uids } }),
            $or: [{ judgeAt: null, status: { $in: pending } }, { judgeAt: { $type: 'date' }, status: { $in: valid } }] } },
        { $group: {
            _id: {
                uid: '$uid',
                paper: '$setPractice.paperKey',
                pid: '$pid',
                judgeMaxScore: {
                    $cond: [
                        { $and: [{ $isNumber: '$judgeMaxScore' }, { $gt: ['$judgeMaxScore', 0] }] },
                        '$judgeMaxScore',
                        null,
                    ],
                },
            },
            best: { $max: { $cond: [{ $in: ['$status', valid] }, '$score', null] } },
            accepted: { $max: { $cond: [{ $eq: ['$status', STATUS.STATUS_ACCEPTED] }, 1, 0] } },
            pending: { $max: { $cond: [{ $in: ['$status', pending] }, 1, 0] } },
        } },
        { $group: {
            _id: { uid: '$_id.uid', paper: '$_id.paper', pid: '$_id.pid' },
            best: { $max: '$best' },
            candidates: {
                $push: {
                    $cond: [
                        { $ne: ['$best', null] },
                        { score: '$best', judgeMaxScore: '$_id.judgeMaxScore' },
                        '$$REMOVE',
                    ],
                },
            },
            accepted: { $max: '$accepted' },
            pending: { $max: '$pending' },
        } },
    ]).toArray();
}

/** Read X from the visible official cell. Legacy homework prints the discounted score before its raw score. */
function displayedFormal(cell: ScoreboardNode, acm: boolean): Cell['formal'] {
    const source = cell.type === 'records' ? cell.raw?.[0] : cell;
    if (!source) return null;
    const label = String(source.value ?? '').trim();
    if (acm) return label.startsWith('+') ? 1 : label.startsWith('-') && label.length > 1 ? 0 : null;
    if (!/^\d+(?:\.\d+)?(?:\s|\/|$)/.test(label)) return null;
    const value = Number.parseFloat(label);
    return Number.isFinite(value) ? value : null;
}

export async function attachPracticeScores(
    tdoc: Tdoc, rows: ScoreboardRow[], users: BaseUserDict | { accounts: ReadonlyMap<number, string> }, pdict: ProblemDict,
    scoringRounds: ReadonlyMap<number, ObjectId | null>,
    options: { afterDeadline?: ContestAfterDeadlineEvaluation } = {},
) {
    const header = rows[0];
    if (!header || !practicePurpose(tdoc)) return;
    const afterDeadline = options.afterDeadline
        ?? await (require('../model/exam-control') as typeof import('../model/exam-control')).resolveContestAfterDeadlineState(
            tdoc.domainId, tdoc.docId, new Date(), tdoc, { latch: false },
        );
    if (!afterDeadline.open) return;
    const problems = new Map<number, number>();
    for (const [i, cell] of header.entries()) {
        if (cell.type !== 'problem') continue;
        const pid = Number(cell.raw);
        if (!pdict[pid]) throw new Error('set_practice_board_problem_missing');
        cell.practiceColumn = canSubmitSetPractice(effectiveProblemKind(pdict[pid]), parsePracticeConfigObject(pdict[pid])) ? 'code' : 'readonly';
        problems.set(pid, i);
    }
    if (!problems.size) return;
    const acm = tdoc.setConfig?.settings.codePolicy === 'acm';
    const existing = new Map<number, ScoreboardRow>();
    for (const row of rows.slice(1)) {
        const student = row.find((cell) => cell.type === 'user');
        if (!student) continue;
        existing.set(student.raw, row);
        for (const column of problems.values()) row[column].practice = { formal: displayedFormal(row[column], acm), best: null, pending: false };
    }
    const byUid = new Map<number, Best[]>();
    // Teacher grades must stay inside the authorized roster, including practice-only homework rows.
    const accounts = 'accounts' in users ? users.accounts : undefined;
    for (const result of await practiceBests(record.coll, tdoc, [...problems.keys()], accounts && [...accounts.keys()])) {
        if (accounts && !accounts.has(result._id.uid)) continue;
        const entries = byUid.get(result._id.uid) ?? [];
        entries.push(result); byUid.set(result._id.uid, entries);
    }
    const uids = [...new Set([...existing.keys(), ...byUid.keys()])];
    const legacy = !tdoc.setConfig && uids.length ? await contest.getMultiStatus(tdoc.domainId, { docId: tdoc.docId, uid: { $in: uids } })
        .project<Awaited<ReturnType<typeof contest.getStatus>>>({ uid: 1, paperFinalizedAt: 1, startAt: 1, examPaperPids: 1, 'journal.rid': 1 }).toArray() : [];
    const statuses = new Map(legacy.map((status) => [status.uid, status]));
    const ids = [...scoringRounds.values()].filter((id): id is ObjectId => !!id);
    const issued = ids.length ? await scoringRoundPapers(tdoc.domainId, tdoc.docId, ids) : [];
    const papers = new Map(issued.map((round) => [round._id.toHexString(), round]));
    const missed: number[] = [];
    for (const uid of uids) {
        const status = statuses.get(uid);
        const selected = scoringRounds.get(uid);
        const round = selected && papers.get(selected.toHexString());
        if (selected && (!round || round.participantKey !== participantKey(uid))) throw new Error('set_practice_scoring_round_missing');
        const paper = practicePaperFromRound(tdoc, status, round);
        let row = existing.get(uid);
        if (row) {
            row.find((cell) => cell.type === 'user').formalSubmitted = tdoc.setConfig ? !!selected
                : tdoc.rule === 'exam' ? !!status?.paperFinalizedAt : !!status?.journal?.length;
            for (const [pid, column] of problems) {
                if (!paper?.pids.includes(pid)) row[column].practice.onPaper = false;
            }
        }
        if (!paper) continue;
        const current = (byUid.get(uid) ?? []).filter(({ _id }) => _id.paper === paper.key && paper.pids.includes(_id.pid));
        if (!current.length) continue;
        const only = paper.key === 'fixed' && !status?.journal?.length;
        if (only) {
            if (row) rows.splice(rows.indexOf(row), 1);
            row = header.map((cell): ScoreboardNode => cell.type === 'user' ? { type: 'user', value: accounts?.get(uid) ?? '', raw: uid, practiceOnly: true, formalSubmitted: false }
                : cell.type === 'problem' ? { type: 'record', value: '', practice: { formal: null, best: null, pending: false } }
                : { type: cell.type, value: '' });
            rows.push(row);
            existing.set(uid, row); missed.push(uid);
        }
        if (!row) continue;
        for (const result of current) {
            const cell = row[problems.get(result._id.pid)];
            const raw = result.best;
            if (raw === null && (!result.candidates || result.candidates.length === 0)) {
                cell.practice.best = null;
            } else if (acm) {
                cell.practice.best = result.accepted;
            } else if (result.candidates?.length) {
                cell.practice.best = Math.max(
                    ...result.candidates.map((candidate) =>
                        setPracticeAward(tdoc, paper.points, result._id.pid, candidate.score, candidate.judgeMaxScore),
                    ),
                );
            } else {
                cell.practice.best = raw === null ? null : setPracticeAward(tdoc, paper.points, result._id.pid, raw);
            }
            cell.practice.pending = result.pending === 1;
        }
    }
    if (missed.length && !('accounts' in users)) {
        const missing = missed.filter((uid) => !users[uid]);
        if (missing.length) Object.assign(users, await user.getListForRender(tdoc.domainId, missing));
        for (const uid of missed) existing.get(uid).find((cell) => cell.type === 'user').value = users[uid].uname;
    }
}
