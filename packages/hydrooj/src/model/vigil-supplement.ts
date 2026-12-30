import { NO_NETWORK_WAIT } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Collection, Document, ObjectId } from 'mongodb';
import type { ExamParticipantControlDoc, FinishRevocation } from './exam-control';
import type { MidExamAppendBatchDoc, RoundDoc } from './set-round';

const log = new Logger('vigil-supplement');

interface Db {
    collection<T extends Document = Document>(name: string): Collection<T>;
}

type ClosedRound = Pick<RoundDoc, 'domainId' | 'tid' | '_id' | 'roundNo' | 'state' | 'closeReason'
    | 'closedAt' | 'supplementPids' | 'finishOperationId' | 'legacy'>;

/** Called under the participant lock, after the append is durable. A retry may find only the proof persisted. */
export async function releaseSupplement(
    db: Db, round: ClosedRound, batch: Pick<MidExamAppendBatchDoc, '_id' | 'actorUid'>, uid: number,
) {
    if (round.state !== 'closed' || round.closeReason !== 'student_hand_in' || !round.supplementPids?.length
        || round.legacy?.scoreLocked || !round.finishOperationId || !(round.closedAt instanceof Date)) return false;
    const { domainId, tid, roundNo } = round;
    const statuses = db.collection<{
        domainId: string; docType: number; docId: ObjectId; uid: number; clientFinishedReason: string;
        clientFinishedAt: Date; clientFinishedSessionId: string; clientFinishedOperationId: string;
    }>('document.status');
    const stamp = {
        domainId, docType: 30, docId: tid, uid, clientFinishedReason: 'student_submit',
        clientFinishedOperationId: round.finishOperationId,
    };
    const status = await statuses.findOne(stamp, { projection: { clientFinishedSessionId: 1, clientFinishedAt: 1 } });
    if (!status) return false;
    const sessionId = status.clientFinishedSessionId;
    if (!sessionId || !(status.clientFinishedAt instanceof Date)) throw new Error('supplement_finish_identity_missing');
    const controls = db.collection<ExamParticipantControlDoc>('contest.examControls');
    const key = { domainId, tid, uid };
    const current = await controls.findOne(key);
    const operationId = `supplement.${batch._id}.${uid}`;
    const roundId = round._id.toHexString();
    const closedAt = round.closedAt.toISOString();
    const prior = current?.finishRevocation;
    if (prior?.operationId === operationId) {
        if (prior.sessionId !== sessionId || prior.roundId !== roundId || prior.roundNo !== roundNo
            || prior.closedAt !== closedAt || prior.closeReason !== 'student_hand_in') throw new Error('supplement_finish_changed');
    } else {
        const controlVersion = (current?.controlVersion ?? 0) + 1;
        const finishRevocation: FinishRevocation = {
            operationId, sessionId, roundNo, roundId, closedAt, controlVersion, closeReason: 'student_hand_in',
        };
        const patch = { controlVersion, finishRevocation, updatedAt: new Date(), updatedBy: batch.actorUid };
        const result = await controls.updateOne({
            ...key, ...(current ? { _id: current._id, controlVersion: current.controlVersion } : { controlVersion: { $exists: false } }),
        }, {
            $set: patch,
            $setOnInsert: { firstEnteredAt: null, paused: false, pausedAt: null, pausedBy: null, networkWait: { ...NO_NETWORK_WAIT } },
        }, { upsert: !current });
        if (!result.matchedCount && !result.upsertedCount) throw new Error('supplement_control_changed');
    }
    const cleared = await statuses.updateOne({
        ...stamp, _id: status._id, clientFinishedAt: status.clientFinishedAt, clientFinishedSessionId: sessionId,
    }, { $unset: {
        clientFinishedAt: '', clientFinishedOperationId: '', clientFinishedReason: '', clientFinishedSessionId: '',
        clientFinishedMachineId: '', clientFinishedStudentIdInput: '', clientFinishedRealNameInput: '',
    } });
    if (!cleared.matchedCount) throw new Error('supplement_finish_changed');
    log.info('operation=%s round=%s actor=%d uid=%d items=%d', operationId, roundId, batch.actorUid, uid, round.supplementPids.length);
    return true;
}
