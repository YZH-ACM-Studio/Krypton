import type { OfficialAnswer } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { RecordDoc, Tdoc } from '../interface';
import record from '../model/record';
import { participantKey, type RoundDoc } from '../model/set-round';
import db from '../service/db';
import { withSetParticipantBoundary } from './set-participant-boundary';

const logger = new Logger('teach-student-export');

export interface SavedAnswer extends OfficialAnswer {
    domainId: string;
    roundId: ObjectId;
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

async function readRows({ domainId, docId: tid }: Tdoc, rounds: RoundDoc[]): Promise<RoundRows> {
    const ids = rounds.map((round) => round._id);
    const [pending, answers, records] = await Promise.all([
        db.collection<PendingSave>('contest.answerOperations').find({
            domainId, tid, roundId: { $in: ids }, participantKey: { $in: rounds.map((round) => round.participantKey) }, state: 'pending',
        }, { projection: { roundId: 1, participantKey: 1 } }).toArray(),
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
export async function readExportRows(tdoc: Tdoc, rounds: RoundDoc[]): Promise<RoundRows> {
    const closed = rounds.filter((round) => round.state === 'closed');
    const open = rounds.filter((round) => round.state === 'open')
        .sort((left, right) => left.participantKey.localeCompare(right.participantKey));
    if (open.length + closed.length !== rounds.length) throw new TypeError('teach_export_round_state');
    const result: RoundRows = closed.length ? await readRows(tdoc, closed) : { answers: [], records: [] };
    const batchSize = 16;
    for (let start = 0; start < open.length; start += batchSize) {
        const batch = open.slice(start, start + batchSize);
        const read = (index: number): Promise<RoundRows> => index === batch.length
            ? readRows(tdoc, batch)
            : withSetParticipantBoundary(tdoc.domainId, tdoc.docId, batch[index].participantKey, () => read(index + 1));
        const { answers, records } = await read(0);
        for (const answer of answers) result.answers.push(answer);
        for (const row of records) result.records.push(row);
    }
    return result;
}

interface SourceStatus {
    _id: ObjectId;
    domainId: string;
    docId: ObjectId;
    uid: number;
    journal?: { pid: number; rid: ObjectId; status: number }[];
}

/** A locked migration may have preserved a journal entry without a corresponding Record. */
export async function readLockedJournals(tdoc: Tdoc, rounds: RoundDoc[]) {
    const sources = rounds.filter((round) => round.legacy?.scoreLocked && round.legacy.sourceStatusId);
    const journals = new Map<string, SourceStatus['journal']>();
    if (!sources.length) return journals;
    const rows = await db.collection<SourceStatus>('document.status').find({
        domainId: tdoc.domainId, docId: tdoc.docId, _id: { $in: sources.map((round) => round.legacy!.sourceStatusId) },
    }, { projection: { _id: 1, uid: 1, 'journal.pid': 1, 'journal.rid': 1, 'journal.status': 1 } }).toArray();
    const byId = new Map(rows.map((row) => [row._id.toHexString(), row]));
    const lastRound = new Map(rounds.map((round) => [round.participantKey, round]));
    for (const round of sources) {
        const status = byId.get(round.legacy!.sourceStatusId.toHexString());
        if (status && participantKey(status.uid) !== round.participantKey) throw new TypeError('teach_export_journal_scope');
        // The same status journal also receives submissions from later retakes.
        const closedAt = round.closedAt;
        const hasLaterRound = lastRound.get(round.participantKey)!.roundNo > round.roundNo;
        const entries = hasLaterRound && closedAt
            ? status?.journal?.filter((item) => item.rid.getTimestamp() <= closedAt) : status?.journal;
        journals.set(round._id.toHexString(), entries);
    }
    return journals;
}
