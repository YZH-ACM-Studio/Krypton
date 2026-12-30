import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import Schema from 'schemastery';
import { Context } from '../context';
import { localizedErrorText, ValidationError } from '../error';
import { PRIV } from '../model/builtin';
import * as document from '../model/document';
import TokenModel from '../model/token';
import user, { deleteUserCache } from '../model/user';
import db from '../service/db';

const logger = new Logger('delete-user');

const collDocument = db.collection('document');
const collDocumentStatus = db.collection('document.status');
const collDomainUser = db.collection('domain.user');
const collUserGroup = db.collection('user.group');
const collRecord = db.collection('record');
const collRecordStat = db.collection('record.stat');
const collRecordHistory = db.collection('record.history');
const collMessage = db.collection('message');

export const SHARED_ASSET_DOC_TYPES = [
    document.TYPE_PROBLEM,
    document.TYPE_CONTEST,
    document.TYPE_TRAINING,
    document.TYPE_DISCUSSION_NODE,
] as const;

export const DELETABLE_USER_DOC_TYPES = [
    document.TYPE_PROBLEM_SOLUTION,
    document.TYPE_PROBLEM_LIST,
    document.TYPE_DISCUSSION,
    document.TYPE_DISCUSSION_REPLY,
    document.TYPE_CONTEST_CLARIFICATION,
    document.TYPE_CONTEST_PRINT,
] as const;

const RECORD_HISTORY_DELETE_BATCH_SIZE = 1000;

export async function findUserOwnedSharedAsset(uid: number) {
    if (!Number.isSafeInteger(uid) || uid <= 0) {
        throw new ValidationError('uid', null, localizedErrorText`无效的用户 ID。`);
    }
    return collDocument.findOne(
        { owner: uid, docType: { $in: [...SHARED_ASSET_DOC_TYPES] } },
        { projection: { _id: 1, domainId: 1, docType: 1, docId: 1 } },
    );
}

export async function assertUserHasNoSharedAssets(uid: number): Promise<void> {
    const owned = await findUserOwnedSharedAsset(uid);
    if (owned) {
        logger.warn(
            'Blocked user deletion due to owned shared asset uid=%d domain=%s docType=%d docId=%s',
            uid,
            owned.domainId,
            owned.docType,
            String(owned.docId),
        );
        throw new ValidationError(
            'uid',
            null,
            localizedErrorText`该账号仍拥有题目、比赛/作业、训练/课程或讨论节点等共享资产，请先转移所有权后再删除账号。`,
        );
    }
}

async function deleteRecordHistoryForUser(uid: number): Promise<void> {
    const cursor = collRecord.find({ uid }, { projection: { _id: 1 } });
    let batch: ObjectId[] = [];
    const flush = async () => {
        if (!batch.length) return;
        const rids = batch;
        batch = [];
        await collRecordHistory.deleteMany({ rid: { $in: rids } });
    };
    if (typeof (cursor as any)[Symbol.asyncIterator] === 'function') {
        for await (const row of cursor) {
            if (row?._id) batch.push(row._id);
            if (batch.length >= RECORD_HISTORY_DELETE_BATCH_SIZE) await flush();
        }
    } else {
        const rows = await cursor.toArray();
        for (const row of rows) {
            if (row?._id) batch.push(row._id);
            if (batch.length >= RECORD_HISTORY_DELETE_BATCH_SIZE) await flush();
        }
    }
    await flush();
}

export async function runCleanUserEffect({ uid }: { uid: number }) {
    await assertUserHasNoSharedAssets(uid);
    const udoc = await user.getById('system', uid);
    const affectedDomains = new Set<string>();
    if (!udoc) {
        const [domainUsers, userGroups] = await Promise.all([
            collDomainUser.find({ uid }, { projection: { domainId: 1 } }).toArray(),
            collUserGroup.find({ uids: uid }, { projection: { domainId: 1 } }).toArray(),
        ]);
        for (const row of [...domainUsers, ...userGroups]) {
            if (typeof row?.domainId === 'string' && row.domainId.length > 0) affectedDomains.add(row.domainId);
        }
    }

    await collDocument.deleteMany({ owner: uid, docType: { $in: [...DELETABLE_USER_DOC_TYPES] } });
    await collDocumentStatus.deleteMany({ uid });
    await deleteRecordHistoryForUser(uid);
    await collRecordStat.deleteMany({ uid });
    await collRecord.deleteMany({ uid });
    await collDomainUser.deleteMany({ uid });
    await collUserGroup.updateMany({ uids: uid }, { $pull: { uids: uid } as any });
    if (udoc) {
        deleteUserCache(udoc);
    } else {
        for (const domainId of affectedDomains) deleteUserCache(domainId);
    }
    await collMessage.deleteMany({
        $or: [
            { from: uid },
            { to: [uid] },
            { to: { $eq: uid, $not: { $type: 'array' } } },
        ],
    });
    await collMessage.updateMany({ to: uid }, { $pull: { to: uid, readBy: uid } as any });
    await collMessage.updateMany({ readBy: uid }, { $pull: { readBy: uid } as any });
    await collMessage.deleteMany({ to: { $size: 0 } });
    await TokenModel.delByUid(uid);
    const updated = await user.setPriv(uid, PRIV.PRIV_NONE);
    if (updated) deleteUserCache(updated);
    logger.info('Completed user deletion cleanup uid=%d', uid);
    return true;
}

export const apply = (ctx: Context) => {
    ctx.addScript(
        'cleanUserEffect',
        'clear user effects',
        Schema.object({
            uid: Schema.number(),
        }),
        runCleanUserEffect,
    );
    ctx.inject(['worker'], (c) => {
        c.worker.addHandler('script', async (task: { _id?: unknown; id?: string; args?: { uid?: number } }) => {
            if (task?.id !== 'cleanUserEffect' || typeof task.args?.uid !== 'number') return;
            const udoc = await user.getById('system', task.args.uid);
            const delId = udoc?.del ?? udoc?._udoc?.del;
            if (!udoc || !delId) return;
            if (task._id && String(delId) !== String(task._id)) return;
            await runCleanUserEffect({ uid: task.args.uid });
        });
    });
};
