import type { CodeAttempt, OfficialAnswer } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { RecordDoc, Tdoc } from '../interface';
import record from '../model/record';
import { participantKey, type RoundDoc } from '../model/set-round';
import db from '../service/db';
import { setRecordAcceptedAt } from './set-judged-attempts';
import { withSetParticipantBoundary } from './set-participant-boundary';
import { exportAnswerPresence } from './teach-student-export-content';

const logger = new Logger('teach-student-export');

export interface SavedAnswer extends Pick<OfficialAnswer, 'pid' | 'rawScore' | 'judgeMaxScore' | 'acceptedAt' | 'version' | 'rid' | 'status'> {
    domainId: string;
    roundId: ObjectId;
    body?: unknown;
    hasAnswer?: boolean | null;
    textBody?: boolean;
}

interface PendingSave {
    domainId: string;
    tid: ObjectId;
    roundId: ObjectId;
    participantKey: string;
    state: 'pending';
}

interface RoundRows {
    records: RecordDoc[];
    answers: SavedAnswer[];
}

async function readRows({ domainId, docId: tid }: Tdoc, rounds: RoundDoc[], includeBody: boolean): Promise<RoundRows> {
    const ids = rounds.map((round) => round._id);
    const [pending, answers, records] = await Promise.all([
        db.collection<PendingSave>('contest.answerOperations').find({
            domainId, tid, roundId: { $in: ids }, participantKey: { $in: rounds.map((round) => round.participantKey) }, state: 'pending',
        }, { projection: { roundId: 1, participantKey: 1 } }).toArray(),
        db.collection<SavedAnswer>('contest.answers').find({ domainId, roundId: { $in: ids } }, {
            projection: {
                roundId: 1, pid: 1, rawScore: 1, judgeMaxScore: 1, acceptedAt: 1, version: 1, rid: 1, status: 1,
                ...(includeBody ? { body: 1 } : { hasAnswer: exportAnswerPresence('$body'), textBody: { $eq: [{ $type: '$body' }, 'string'] } }),
            },
        }).toArray(),
        record.coll.find({
            domainId, contest: tid, setRoundId: { $in: ids }, contestTeamId: { $exists: false },
            virtualAttemptId: { $exists: false }, setPractice: { $exists: false }, setPracticePretest: { $exists: false },
            input: { $exists: false }, hackTarget: { $exists: false },
        }, { projection: {
            _id: 1, uid: 1, pid: 1, setRoundId: 1, setAcceptedAt: 1, setAnswerVersion: 1,
            lang: 1, status: 1, score: 1, judgeMaxScore: 1, subtasks: 1, judgeAt: 1, rejudged: 1, manualGrade: 1,
        } }).toArray(),
    ]);
    if (pending.length) {
        const round = rounds.find((row) => row._id.equals(pending[0].roundId) && row.participantKey === pending[0].participantKey);
        if (!round) throw new TypeError('teach_export_pending_scope');
        logger.warn('student export domain=%s tid=%s round=%s stage=read-facts reason=pending-save', domainId, tid, round._id);
        throw new ValidationError('round', null, localizedErrorText`第 ${round.roundNo} 轮有已受理的答案尚未保存完成，请稍后重试导出。`);
    }
    return { answers, records };
}

/**
 * Read the operation state and all answers under the same boundary used for official saves.
 * Closed rounds need only one batch. Limit open batches and always acquire keys in the same order.
 */
export async function readExportRows(tdoc: Tdoc, rounds: RoundDoc[], includeBody: boolean): Promise<RoundRows> {
    const closed = rounds.filter((round) => round.state === 'closed');
    const open = rounds.filter((round) => round.state === 'open')
        .sort((left, right) => left.participantKey.localeCompare(right.participantKey));
    if (open.length + closed.length !== rounds.length) throw new TypeError('teach_export_round_state');
    const result: RoundRows = closed.length ? await readRows(tdoc, closed, includeBody) : { answers: [], records: [] };
    const batchSize = 16;
    for (let start = 0; start < open.length; start += batchSize) {
        const batch = open.slice(start, start + batchSize);
        const read = (index: number): Promise<RoundRows> => index === batch.length
            ? readRows(tdoc, batch, includeBody)
            : withSetParticipantBoundary(tdoc.domainId, tdoc.docId, batch[index].participantKey, () => read(index + 1));
        const { answers, records } = await read(0);
        for (const answer of answers) result.answers.push(answer);
        for (const row of records) result.records.push(row);
    }
    return result;
}

export interface ExportJournalEntry {
    pid: number;
    rid: ObjectId;
    status: number;
    setAcceptedAt?: Date;
    subtasks?: CodeAttempt['subtasks'];
}

interface SourceStatus {
    _id: ObjectId;
    domainId: string;
    docType: 30;
    docId: ObjectId;
    uid: number;
    journal?: ExportJournalEntry[];
}

/** A participant has one journal across retakes. Use record bindings even at a shared second boundary. */
export async function readExportJournals(
    { domainId, docId: tid }: Tdoc, uids: number[], available: RoundDoc[], rounds: RoundDoc[], records: RecordDoc[], needContributors: boolean,
) {
    const selected = new Set(rounds.map((round) => round._id.toHexString()));
    const otherIds = available.filter((round) => !selected.has(round._id.toHexString())).map((round) => round._id);
    const strict = needContributors && rounds.some((round) => round.legacy?.sourceRule === 'strictioi');
    const [rows, others] = await Promise.all([
        db.collection<SourceStatus>('document.status').find({ domainId, docType: 30, docId: tid, uid: { $in: uids } }, {
            projection: {
                _id: 1, uid: 1, 'journal.pid': 1, 'journal.rid': 1, 'journal.status': 1, 'journal.setAcceptedAt': 1,
                ...(strict ? { 'journal.subtasks': 1 } : {}),
            },
        }).toArray(),
        otherIds.length ? record.coll.find({ domainId, contest: tid, setRoundId: { $in: otherIds } }, {
            projection: { _id: 1, setRoundId: 1 },
        }).toArray() : [],
    ]);
    const binding = new Map([...records, ...others].map((row) => [row._id.toHexString(), row.setRoundId!]));
    const owners = new Map(available.map((round) => [round._id.toHexString(), round.participantKey]));
    const statuses = new Map(rows.map((row) => [participantKey(row.uid), row]));
    if (statuses.size !== rows.length) throw new TypeError('teach_export_journal_scope');
    const journals = new Map<string, ExportJournalEntry[]>();
    for (const [key, history] of Map.groupBy(available, (round) => round.participantKey)) {
        const status = statuses.get(key);
        for (const [index, round] of history.entries()) {
            const id = round._id.toHexString();
            if (!selected.has(id)) continue;
            const source = round.legacy?.sourceStatusId;
            if (round.legacy && !source) continue;
            if (source && !source.equals(status?._id)) {
                if (status || rows.some((row) => source.equals(row._id))) throw new TypeError('teach_export_journal_scope');
                continue;
            }
            if (!status?.journal) continue;
            const start = index ? +round.startedAt : -Infinity;
            const end = history[index + 1] && round.closedAt ? +round.closedAt : Infinity;
            journals.set(id, status.journal.filter((entry) => {
                const bound = binding.get(entry.rid.toHexString());
                if (bound) {
                    if (owners.get(bound.toHexString()) !== key) throw new TypeError('teach_export_journal_scope');
                    return bound.equals(round._id);
                }
                // An unbound journal entry is evidence of a gap. Only exclude it if clearly outside this round.
                const time = +setRecordAcceptedAt(entry.rid, entry.setAcceptedAt);
                const latestPossible = entry.setAcceptedAt === undefined ? time + 999 : time;
                return latestPossible >= start && time <= end;
            }));
        }
    }
    return journals;
}
