import { omit } from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import { Context } from '../context';
import { localizeError, ContestNotFoundError, DiscussionNodeNotFoundError, DocumentNotFoundError, NotAssignedError, TrainingNotFoundError, ValidationError } from '../error';
import { isProblemSetKind } from '../lib/training-kind';
import { DiscussionHistoryDoc, DiscussionReplyDoc, DiscussionTailReplyDoc, Document } from '../interface';
import bus from '../service/bus';
import db from '../service/db';
import { NumberKeys } from '../typeutils';
import { buildProjection } from '../utils';
import { PERM, PRIV } from './builtin';
import * as contest from './contest';
import { assertSetDiscussion, isSetManager } from '../lib/set-permissions';
import { projectCurrentSetTdoc } from '../lib/set-problem-access';
import { decideContainerVisibility } from '../lib/container-visibility';
import * as document from './document';
import { settleDomainCleanupOperations } from './domain-lifecycle-boundary';
import problem from './problem';
import { assertHomeworkAccess, canBypassHomeworkAccess } from './homework-access';
import { problemSetAccessService } from './problem-set-access';
import * as training from './training';
import { User } from './user';

export interface DiscussionDoc extends Document {}
export type Field = keyof DiscussionDoc;

export const PROJECTION_LIST: Field[] = [
    '_id',
    'domainId',
    'docType',
    'docId',
    'highlight',
    'nReply',
    'views',
    'pin',
    'updateAt',
    'owner',
    'parentId',
    'parentType',
    'title',
    'hidden',
];
export const PROJECTION_PUBLIC: Field[] = [...PROJECTION_LIST, 'content', 'edited', 'react', 'maintainer', 'lock'];
export const HISTORY_PROJECTION_PUBLIC: (keyof DiscussionHistoryDoc)[] = ['title', 'content', 'docId', 'uid', 'time'];

export const typeDisplay = {
    [document.TYPE_PROBLEM]: 'problem',
    [document.TYPE_CONTEST]: 'contest',
    [document.TYPE_DISCUSSION_NODE]: 'node',
    [document.TYPE_TRAINING]: 'training',
};

export const coll = db.collection('discussion.history');

export async function add(
    domainId: string,
    parentType: number,
    parentId: ObjectId | number | string,
    owner: number,
    title: string,
    content: string,
    ip: string | null = null,
    highlight: boolean,
    pin: boolean,
    hidden = false,
): Promise<ObjectId> {
    const time = new Date();
    const payload: Partial<DiscussionDoc> = {
        domainId,
        content,
        owner,
        editor: owner,
        parentType,
        parentId,
        title,
        ip,
        nReply: 0,
        highlight,
        pin,
        updateAt: time,
        views: 0,
        sort: 100,
        hidden,
    };
    await bus.parallel('discussion/before-add', payload);
    const res = await document.add(
        payload.domainId!,
        payload.content!,
        payload.owner!,
        document.TYPE_DISCUSSION,
        null,
        payload.parentType,
        payload.parentId,
        omit(payload, ['domainId', 'content', 'owner', 'parentType', 'parentId']),
    );
    await coll.insertOne({
        domainId,
        docId: res,
        content,
        uid: owner,
        ip,
        time: new Date(),
    });
    payload.docId = res;
    await bus.parallel('discussion/add', payload);
    return payload.docId;
}

export async function get<T extends Field>(
    domainId: string,
    did: ObjectId,
    projection: T[] = PROJECTION_PUBLIC as any,
): Promise<Pick<DiscussionDoc, T>> {
    return await document.get(domainId, document.TYPE_DISCUSSION, did, projection);
}

export async function edit(domainId: string, did: ObjectId, $set: Partial<DiscussionDoc>) {
    if ($set.content) {
        await coll.insertOne({
            domainId,
            docId: did,
            content: $set.content,
            uid: $set.editor,
            ip: $set.ip,
            time: new Date(),
        });
    }
    return document.set(domainId, document.TYPE_DISCUSSION, did, $set);
}

export function inc(domainId: string, did: ObjectId, key: NumberKeys<DiscussionDoc>, value: number): Promise<DiscussionDoc | null> {
    return document.inc(domainId, document.TYPE_DISCUSSION, did, key, value);
}

export async function del(domainId: string, did: ObjectId): Promise<void> {
    const [ddoc, drdocs] = await Promise.all([
        document.get(domainId, document.TYPE_DISCUSSION, did),
        document
            .getMulti(domainId, document.TYPE_DISCUSSION_REPLY, {
                parentType: document.TYPE_DISCUSSION,
                parentId: did,
            })
            .project<{ _id: ObjectId; docId?: ObjectId; reply?: Array<{ _id: ObjectId }> }>({ _id: 1, docId: 1, 'reply._id': 1 })
            .toArray(),
    ]);
    const historyIdsByKey = new Map<string, ObjectId>();
    const addHistoryId = (id: ObjectId | undefined | null) => {
        if (id) historyIdsByKey.set(String(id), id);
    };
    if (ddoc?._id) addHistoryId(ddoc._id);
    if (ddoc?.docId) addHistoryId(ddoc.docId);
    addHistoryId(did);
    const drids: ObjectId[] = [];
    for (const drdoc of drdocs) {
        addHistoryId(drdoc._id);
        if (drdoc.docId) addHistoryId(drdoc.docId);
        drids.push(drdoc.docId ?? drdoc._id);
        for (const tail of drdoc.reply || []) addHistoryId(tail._id);
    }
    const historyDocIds = Array.from(historyIdsByKey.values());
    const ops: Promise<unknown>[] = [
        // document.deleteOne already deletes matching document.status rows for TYPE_DISCUSSION.
        document.deleteOne(domainId, document.TYPE_DISCUSSION, did),
        document.deleteMulti(domainId, document.TYPE_DISCUSSION_REPLY, {
            parentType: document.TYPE_DISCUSSION,
            parentId: did,
        }),
        coll.deleteMany({ domainId, docId: { $in: historyDocIds } }),
    ];
    if (drids.length) {
        ops.push(document.deleteMultiStatus(domainId, document.TYPE_DISCUSSION_REPLY, { docId: { $in: drids } }));
    }
    await Promise.all(ops);
}

export function count(domainId: string, query: Filter<DiscussionDoc>) {
    return document.count(domainId, document.TYPE_DISCUSSION, query);
}

export function getMulti(domainId: string, query: Filter<DiscussionDoc> = {}, projection = PROJECTION_LIST) {
    return document
        .getMulti(domainId, document.TYPE_DISCUSSION, query)
        .sort({ pin: -1, docId: -1 })
        .project<DiscussionDoc>(buildProjection(projection));
}

export async function addReply(domainId: string, did: ObjectId, owner: number, content: string, ip: string): Promise<ObjectId> {
    const time = new Date();
    const [drid] = await Promise.all([
        document.add(domainId, content, owner, document.TYPE_DISCUSSION_REPLY, null, document.TYPE_DISCUSSION, did, { ip, editor: owner }),
        document.incAndSet(domainId, document.TYPE_DISCUSSION, did, 'nReply', 1, { updateAt: time }),
    ]);
    await coll.insertOne({
        domainId,
        docId: drid,
        content,
        uid: owner,
        ip,
        time,
    });
    return drid;
}

export function getReply(domainId: string, drid: ObjectId): Promise<DiscussionReplyDoc | null> {
    return document.get(domainId, document.TYPE_DISCUSSION_REPLY, drid);
}

export async function editReply(domainId: string, drid: ObjectId, content: string, uid: number, ip: string): Promise<DiscussionReplyDoc | null> {
    await coll.insertOne({
        domainId,
        docId: drid,
        content,
        uid,
        ip,
        time: new Date(),
    });
    return document.set(domainId, document.TYPE_DISCUSSION_REPLY, drid, { content, edited: true, editor: uid });
}

export async function delReply(domainId: string, drid: ObjectId) {
    const drdoc = await getReply(domainId, drid);
    if (!drdoc) throw localizeError(new DocumentNotFoundError(domainId, drid), 'Document {0} not found.', drid);
    return await Promise.all([
        document.deleteOne(domainId, document.TYPE_DISCUSSION_REPLY, drid),
        document.inc(domainId, document.TYPE_DISCUSSION, drdoc.parentId, 'nReply', -1),
        coll.deleteMany({ domainId, docId: { $in: [drid, ...(drdoc.reply?.map((i) => i._id) || [])] } }),
    ]);
}

export function getMultiReply(domainId: string, did: ObjectId) {
    return document.getMulti(domainId, document.TYPE_DISCUSSION_REPLY, { parentType: document.TYPE_DISCUSSION, parentId: did }).sort('_id', -1);
}

export function getListReply(domainId: string, did: ObjectId): Promise<DiscussionReplyDoc[]> {
    return getMultiReply(domainId, did).toArray();
}

export async function react(domainId: string, docType: keyof document.DocType, did: ObjectId, id: string, uid: number, reverse = false) {
    let doc;
    const sdoc = await document.setIfNotStatus(domainId, docType, did, uid, `react.${id}`, reverse ? 0 : 1, reverse ? 0 : 1, {});
    if (sdoc) doc = await document.inc(domainId, docType, did, `react.${id}`, reverse ? -1 : 1);
    else doc = await document.get(domainId, docType, did, ['react']);
    return [doc, sdoc];
}

export async function getReaction(domainId: string, docType: keyof document.DocType, did: ObjectId, uid: number) {
    const doc = await document.getStatus(domainId, docType, did, uid);
    return doc?.react || {};
}

export async function addTailReply(
    domainId: string,
    drid: ObjectId,
    owner: number,
    content: string,
    ip: string,
): Promise<[DiscussionReplyDoc, ObjectId]> {
    const time = new Date();
    const [drdoc, subId] = await document.push(domainId, document.TYPE_DISCUSSION_REPLY, drid, 'reply', content, owner, { ip, editor: owner });
    await Promise.all([
        coll.insertOne({
            domainId,
            docId: subId,
            content,
            uid: owner,
            ip,
            time: new Date(),
        }),
        document.set(domainId, document.TYPE_DISCUSSION, drdoc.parentId, { updateAt: time }),
    ]);
    return [drdoc, subId];
}

export function getTailReply(
    domainId: string,
    drid: ObjectId,
    drrid: ObjectId,
): Promise<[DiscussionReplyDoc, DiscussionTailReplyDoc] | [null, null]> {
    return document.getSub(domainId, document.TYPE_DISCUSSION_REPLY, drid, 'reply', drrid);
}

export async function editTailReply(
    domainId: string,
    drid: ObjectId,
    drrid: ObjectId,
    content: string,
    uid: number,
    ip: string,
): Promise<DiscussionTailReplyDoc> {
    const [, drrdoc] = await Promise.all([
        coll.insertOne({
            domainId,
            docId: drrid,
            content,
            uid,
            time: new Date(),
            ip,
        }),
        document.setSub(domainId, document.TYPE_DISCUSSION_REPLY, drid, 'reply', drrid, { content, edited: true, editor: uid }),
    ]);
    return drrdoc;
}

export async function delTailReply(domainId: string, drid: ObjectId, drrid: ObjectId) {
    return Promise.all([
        document.deleteSub(domainId, document.TYPE_DISCUSSION_REPLY, drid, 'reply', drrid),
        coll.deleteMany({ domainId, docId: drrid }),
    ]);
}

export function getHistory(domainId: string, docId: ObjectId, query: Filter<DiscussionHistoryDoc> = {}, projection = HISTORY_PROJECTION_PUBLIC) {
    return coll
        .find({ domainId, docId, ...query })
        .sort({ time: -1 })
        .project(buildProjection(projection))
        .toArray();
}

export function setStar(domainId: string, did: ObjectId, uid: number, star: boolean) {
    return document.setStatus(domainId, document.TYPE_DISCUSSION, did, uid, { star });
}

export function getStatus(domainId: string, did: ObjectId, uid: number) {
    return document.getStatus(domainId, document.TYPE_DISCUSSION, did, uid);
}

export function setStatus(domainId: string, did: ObjectId, uid: number, $set) {
    return document.setStatus(domainId, document.TYPE_DISCUSSION, did, uid, $set);
}

export function addNode(domainId: string, _id: string, category: string, args: any = {}) {
    return document.add(domainId, category, 1, document.TYPE_DISCUSSION_NODE, _id, null, null, args);
}

export function getNode(domainId: string, _id: string) {
    return document.get(domainId, document.TYPE_DISCUSSION_NODE, _id);
}

export function flushNodes(domainId: string) {
    return document.deleteMulti(domainId, document.TYPE_DISCUSSION_NODE);
}

function isTrainingDiscussionAccessError(error: unknown): boolean {
    return error instanceof TrainingNotFoundError || (error instanceof Error && error.name === 'TrainingNotFoundError');
}

export async function getVnode(domainId: string, type: number, id: string, userOrUid?: User | number) {
    if (type === document.TYPE_PROBLEM) {
        if (typeof userOrUid !== 'object') throw new TypeError('problem discussion vnode reads require the current user');
        const problemId = Number.isSafeInteger(+id) ? +id : id;
        const pdoc = await problem.getViewableAuthorized(domainId, problemId, userOrUid, problem.PROJECTION_LIST);
        if (!pdoc) throw new DiscussionNodeNotFoundError(domainId, `problem/${id}`);
        return { ...pdoc, type, id: pdoc.docId };
    }
    if (type === document.TYPE_TRAINING) {
        if (typeof userOrUid !== 'object') throw new TypeError('training discussion vnode reads require the current user');
        if (!ObjectId.isValid(id)) throw new DiscussionNodeNotFoundError(domainId, `training/${id}`);
        const _id = new ObjectId(id);
        let tdoc;
        try {
            tdoc = await training.get(domainId, _id);
        } catch (error) {
            if (error instanceof TrainingNotFoundError || (error instanceof Error && error.name === 'TrainingNotFoundError')) {
                throw new DiscussionNodeNotFoundError(domainId, `training/${id}`);
            }
            throw error;
        }
        if (!tdoc) throw new DiscussionNodeNotFoundError(domainId, `training/${id}`);
        if (!isProblemSetKind(tdoc.kind)) throw new DiscussionNodeNotFoundError(domainId, `training/${id}`);
        try {
            await problemSetAccessService.assertAccessible(domainId, userOrUid, tdoc);
        } catch (error) {
            if (isTrainingDiscussionAccessError(error)) throw new DiscussionNodeNotFoundError(domainId, `training/${id}`);
            throw error;
        }
        const tsdoc = await training.getStatus(domainId, _id, userOrUid._id);
        tdoc.attend = tsdoc?.attend || tsdoc?.enroll;
        return {
            ...tdoc,
            type,
            id: _id,
            hidden: false,
        };
    }
    if (type === document.TYPE_CONTEST) {
        if (!ObjectId.isValid(id)) throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
        const _id = new ObjectId(id);
        let tdoc;
        try {
            tdoc = await contest.get(domainId, _id);
        } catch (error) {
            if (error instanceof ContestNotFoundError) throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
            if (error instanceof Error && error.name === 'ContestNotFoundError') {
                throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
            }
            throw error;
        }
        if (!tdoc) throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
        if (tdoc.setConfig) {
            if (typeof userOrUid !== 'object') throw new TypeError('Problem set discussion requires the current user');
            const manager = isSetManager(tdoc, userOrUid);
            try {
                contest.requirePublishedForStudent(tdoc, manager);
                await decideContainerVisibility(domainId, tdoc, userOrUid);
                await assertSetDiscussion(tdoc, userOrUid);
            } catch (error) {
                if (error instanceof ContestNotFoundError || error instanceof ValidationError) {
                    throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
                }
                throw error;
            }
            if (!manager && ((tdoc.assign?.length && !tdoc.assign.some((group) => userOrUid.group.includes(group)))
                || !await contest.studentRecordHitsContestScope(domainId, userOrUid._id, tdoc))) {
                throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
            }
            if (!manager && tdoc._code && !(await contest.getStatus(domainId, _id, userOrUid._id))?.attend) {
                throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
            }
            tdoc = await projectCurrentSetTdoc(tdoc, userOrUid._id, manager);
        }
        if (contest.RULES[tdoc.rule]?.hidden) {
            if (typeof userOrUid !== 'object') throw new TypeError('homework discussion vnode reads require the current user');
            try {
                await assertHomeworkAccess(domainId, tdoc, userOrUid);
            } catch (error) {
                if (
                    error instanceof NotAssignedError
                    || error instanceof ContestNotFoundError
                    || (error instanceof Error && (error.name === 'NotAssignedError' || error.name === 'ContestNotFoundError'))
                ) {
                    throw new DiscussionNodeNotFoundError(domainId, `contest/${id}`);
                }
                throw error;
            }
        }
        const uid = typeof userOrUid === 'number' ? userOrUid : userOrUid?._id;
        if (uid) {
            const tsdoc = await contest.getStatus(domainId, _id, uid);
            tdoc.attend = tsdoc?.attend || tsdoc?.enroll;
        }
        return {
            ...tdoc,
            type,
            id: _id,
            hidden: false,
        };
    }
    return {
        title: id,
        ...(await getNode(domainId, id)),
        type,
        id,
        owner: 1,
    };
}

export function getNodes(domainId: string) {
    return document.getMulti(domainId, document.TYPE_DISCUSSION_NODE).toArray();
}

export async function getListVnodes(domainId: string, ddocs: any, user: User) {
    const res = {};
    async function task(ddoc: DiscussionDoc) {
        let vnode;
        try {
            vnode = await getVnode(domainId, ddoc.parentType, ddoc.parentId.toString(), user);
        } catch (error) {
            if (error instanceof DiscussionNodeNotFoundError) return;
            throw error;
        }
        res[ddoc.parentType] ||= {};
        if (
            ddoc.parentType !== document.TYPE_PROBLEM
            && vnode.hidden
            && !user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN)
            && !user.hasPerm(PERM.PERM_MOD_BADGE)
        ) return;
        if (!checkVNodeVisibility(ddoc.parentType, vnode, user)) return;
        res[ddoc.parentType][ddoc.parentId] = vnode;
    }
    await Promise.all(ddocs.map((ddoc) => task(ddoc)));
    return res;
}

export function discussionParentVisible(
    ddoc: Pick<DiscussionDoc, 'parentType' | 'parentId'>,
    vndict: Record<string | number, Record<string, unknown>>,
): boolean {
    const byType = vndict[ddoc.parentType];
    if (!byType) return false;
    return !!(byType[ddoc.parentId as any] || byType[String(ddoc.parentId)]);
}

export function filterDiscussionsByVnodes<T extends Pick<DiscussionDoc, 'parentType' | 'parentId'>>(
    ddocs: T[],
    vndict: Record<string | number, Record<string, unknown>>,
): T[] {
    return ddocs.filter((ddoc) => discussionParentVisible(ddoc, vndict));
}

export function checkVNodeVisibility(type: number, vnode: any, user: User) {
    if (type === document.TYPE_PROBLEM) {
        if (!problem.canViewBy(vnode, user)) return false;
    } else if (
        vnode.hidden
        && !user.own(vnode)
        && !user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        && !user.hasPerm(PERM.PERM_MOD_BADGE)
        && (type !== document.TYPE_CONTEST || !user.hasPerm(PERM.PERM_EDIT_CONTEST))
        && (type !== document.TYPE_CONTEST || !contest.RULES[vnode.rule]?.hidden || !canBypassHomeworkAccess(user, vnode))
        && (type !== document.TYPE_TRAINING || !user.hasPerm(PERM.PERM_EDIT_TRAINING))
    ) {
        return false;
    }
    if ([document.TYPE_CONTEST, document.TYPE_TRAINING].includes(type as any)) {
        if (
            user.own(vnode)
            || user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
            || user.hasPerm(PERM.PERM_MOD_BADGE)
            || (type === document.TYPE_CONTEST && user.hasPerm(PERM.PERM_EDIT_CONTEST))
            || (type === document.TYPE_CONTEST && contest.RULES[vnode.rule]?.hidden && canBypassHomeworkAccess(user, vnode))
            || (type === document.TYPE_TRAINING && user.hasPerm(PERM.PERM_EDIT_TRAINING))
        ) return true;
        if (vnode.assign?.length && !new Set(vnode.assign).intersection(new Set(user.group || [])).size) return false;
    }
    return true;
}

export function apply(ctx: Context) {
    ctx.on('domain/delete', (domainId: string) =>
        settleDomainCleanupOperations(domainId, [
            () => document.deleteMulti(domainId, document.TYPE_DISCUSSION),
            () => document.deleteMulti(domainId, document.TYPE_DISCUSSION_REPLY),
            () => document.deleteMulti(domainId, document.TYPE_DISCUSSION_NODE),
            () => document.deleteMultiStatus(domainId, document.TYPE_DISCUSSION),
            () => document.deleteMultiStatus(domainId, document.TYPE_DISCUSSION_REPLY),
            () => coll.deleteMany({ domainId }),
        ]),
    );
    ctx.on('problem/delete', async (domainId, docId) => {
        const ddocs = await document
            .getMulti(domainId, document.TYPE_DISCUSSION, { parentType: document.TYPE_PROBLEM, parentId: docId })
            .project<{ _id: ObjectId; docId: ObjectId }>({ _id: 1, docId: 1 })
            .toArray();
        if (!ddocs.length) return [];
        const dids = ddocs.map((ddoc) => ddoc.docId);
        const drdocs = await document
            .getMulti(domainId, document.TYPE_DISCUSSION_REPLY, { parentType: document.TYPE_DISCUSSION, parentId: { $in: dids } })
            .project<{ _id: ObjectId; docId?: ObjectId; reply?: Array<{ _id: ObjectId }> }>({ _id: 1, docId: 1, 'reply._id': 1 })
            .toArray();
        const drids = drdocs.map((drdoc) => drdoc.docId ?? drdoc._id);
        const historyIdsByKey = new Map<string, ObjectId>();
        const addHistoryId = (id: ObjectId | undefined | null) => {
            if (id) historyIdsByKey.set(String(id), id);
        };
        for (const ddoc of ddocs) {
            addHistoryId(ddoc._id);
            addHistoryId(ddoc.docId);
        }
        for (const drdoc of drdocs) {
            addHistoryId(drdoc._id);
            addHistoryId(drdoc.docId);
            for (const tail of drdoc.reply || []) addHistoryId(tail._id);
        }
        const historyDocIds = Array.from(historyIdsByKey.values());
        const ops: Promise<unknown>[] = [
            document.deleteMultiStatus(domainId, document.TYPE_DISCUSSION, { docId: { $in: dids } }),
            document.deleteMulti(domainId, document.TYPE_DISCUSSION, { docId: { $in: dids } }),
        ];
        if (drids.length) {
            ops.push(
                document.deleteMultiStatus(domainId, document.TYPE_DISCUSSION_REPLY, { docId: { $in: drids } }),
                document.deleteMulti(domainId, document.TYPE_DISCUSSION_REPLY, { docId: { $in: drids } }),
            );
        }
        if (historyDocIds.length) {
            ops.push(coll.deleteMany({ domainId, docId: { $in: historyDocIds } }));
        }
        return await Promise.all(ops);
    });
    ctx.on('problem/edit', async (result) => {
        const dids = await document
            .getMulti(result.domainId, document.TYPE_DISCUSSION, { parentType: document.TYPE_PROBLEM, parentId: result.docId })
            .project({ docId: 1 })
            .map((ddoc) => ddoc.docId)
            .toArray();
        return await document.coll.updateMany({ _id: { $in: dids } }, { $set: { hidden: result.hidden } });
    });
}

global.Hydro.model.discussion = {
    coll,
    typeDisplay,
    PROJECTION_LIST,
    PROJECTION_PUBLIC,
    HISTORY_PROJECTION_PUBLIC,

    apply,
    add,
    get,
    inc,
    edit,
    del,
    count,
    getMulti,
    addReply,
    getReply,
    editReply,
    delReply,
    getMultiReply,
    getListReply,
    addTailReply,
    getTailReply,
    editTailReply,
    delTailReply,
    react,
    getReaction,
    getHistory,
    setStar,
    getStatus,
    setStatus,
    addNode,
    getNode,
    flushNodes,
    getNodes,
    getVnode,
    getListVnodes,
    discussionParentVisible,
    filterDiscussionsByVnodes,
    checkVNodeVisibility,
};
