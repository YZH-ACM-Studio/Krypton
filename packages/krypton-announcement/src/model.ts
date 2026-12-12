import { ObjectId } from 'hydrooj';
import type { Filter } from 'mongodb';
import { categoriesColl, docsColl, readStateColl } from './db';
import type { AnnouncementCategory, AnnouncementDoc, AnnouncementReadState } from './types';
import { isEffectivelyVisible } from './types';

/* ---- helpers ---- */

function visibleScope(domainId: string, now = new Date()): Filter<AnnouncementDoc> {
    return {
        hidden: { $ne: true },
        publishAt: { $lte: now },
        $and: [scopeClause(domainId), { $or: [{ unpublishAt: null }, { unpublishAt: { $gt: now } }] }],
    };
}

function scopeClause(domainId: string): Filter<AnnouncementDoc> {
    return {
        $or: [{ scope: 'global' as const }, { scope: 'domain' as const, domainId }],
    };
}

/* ---- documents ---- */

export async function listAnnouncements(
    domainId: string,
    opts: {
        /** Skip visibility filters — for the admin list. */
        includeHidden?: boolean;
        category?: string;
        limit?: number;
        skip?: number;
        /** When set, returns only the rows visible to this user. */
        forUser?: boolean;
        /**
         * Sort direction for non-pinned rows by `publishAt`.
         *   'desc' (default) — newest first
         *   'asc'  — oldest first
         * Pinned rows always come first; within each pin bucket the
         * admin-controlled `sortOrder` still wins, then publishAt.
         */
        sort?: 'asc' | 'desc';
    } = {},
): Promise<{ docs: AnnouncementDoc[]; total: number }> {
    const filter = opts.forUser === false || opts.includeHidden ? scopeClause(domainId) : visibleScope(domainId);
    if (opts.category) filter.category = opts.category;
    const total = await docsColl.countDocuments(filter);
    const publishDir = opts.sort === 'asc' ? 1 : -1;
    const cursor = docsColl
        .find(filter)
        .sort({ pin: -1, sortOrder: 1, publishAt: publishDir })
        .skip(opts.skip || 0)
        .limit(opts.limit || 50);
    const docs = await cursor.toArray();
    return { docs, total };
}

export async function getAnnouncement(domainId: string, aid: ObjectId | string): Promise<AnnouncementDoc | null> {
    const _id = typeof aid === 'string' ? new ObjectId(aid) : aid;
    return docsColl.findOne({ _id, ...scopeClause(domainId) });
}

export async function createAnnouncement(input: {
    title: string;
    content: string;
    category: string;
    scope: 'global' | 'domain';
    domainId: string;
    owner: number;
    pin?: boolean;
    hidden?: boolean;
    publishAt?: Date;
    unpublishAt?: Date | null;
}): Promise<AnnouncementDoc> {
    const now = new Date();
    const doc: AnnouncementDoc = {
        _id: new ObjectId(),
        scope: input.scope,
        domainId: input.domainId,
        owner: input.owner,
        title: input.title.trim(),
        content: input.content,
        category: input.category,
        hidden: !!input.hidden,
        pin: !!input.pin,
        sortOrder: Math.floor(now.getTime() / 1000),
        publishAt: input.publishAt || now,
        unpublishAt: input.unpublishAt ?? null,
        views: 0,
        createdAt: now,
        updatedAt: now,
    };
    await docsColl.insertOne(doc);
    return doc;
}

export async function updateAnnouncement(
    aid: ObjectId | string,
    patch: Partial<Omit<AnnouncementDoc, '_id' | 'createdAt' | 'owner' | 'scope' | 'domainId'>>,
): Promise<void> {
    const _id = typeof aid === 'string' ? new ObjectId(aid) : aid;
    const update: Record<string, unknown> = { ...patch, updatedAt: new Date() };
    await docsColl.updateOne({ _id }, { $set: update });
}

export async function deleteAnnouncement(aid: ObjectId | string): Promise<void> {
    const _id = typeof aid === 'string' ? new ObjectId(aid) : aid;
    await docsColl.deleteOne({ _id });
    await readStateColl.deleteMany({ aid: _id });
}

export async function incrementViews(aid: ObjectId): Promise<void> {
    await docsColl.updateOne({ _id: aid }, { $inc: { views: 1 } });
}

/**
 * Reorder a set of announcements by writing each one's sortOrder to the
 * provided index in the input array. Called from the drag-and-drop save.
 */
export async function reorderAnnouncements(domainId: string, canEditGlobal: boolean, orderedIds: (ObjectId | string)[]): Promise<void> {
    const scope = canEditGlobal ? scopeClause(domainId) : { scope: 'domain' as const, domainId };
    const ops = orderedIds.map((raw, idx) => {
        const _id = typeof raw === 'string' ? new ObjectId(raw) : raw;
        return { updateOne: { filter: { _id, ...scope }, update: { $set: { sortOrder: idx + 1, updatedAt: new Date() } } } };
    });
    if (ops.length) await docsColl.bulkWrite(ops, { ordered: false });
}

/* ---- categories ---- */

export async function listCategories(opts: { includeHidden?: boolean } = {}): Promise<AnnouncementCategory[]> {
    const filter = opts.includeHidden ? {} : { hidden: { $ne: true } };
    return await categoriesColl.find(filter).sort({ order: 1 }).toArray();
}

export async function getCategory(key: string): Promise<AnnouncementCategory | null> {
    return await categoriesColl.findOne({ key });
}

export async function upsertCategory(input: { key: string; name: string; color: string; order: number; hidden?: boolean }): Promise<void> {
    await categoriesColl.updateOne(
        { key: input.key },
        {
            $set: {
                name: input.name,
                color: input.color,
                order: input.order,
                hidden: !!input.hidden,
            },
            $setOnInsert: { key: input.key, builtin: false },
        },
        { upsert: true },
    );
}

export async function deleteCategory(key: string): Promise<void> {
    const cat = await categoriesColl.findOne({ key });
    if (!cat || cat.builtin) return;
    await categoriesColl.deleteOne({ key, builtin: { $ne: true } });
}

/* ---- read state ---- */

export async function markRead(uid: number, aid: ObjectId | string): Promise<void> {
    const aidObj = typeof aid === 'string' ? new ObjectId(aid) : aid;
    const _id = `${uid}:${aidObj.toString()}`;
    await readStateColl.updateOne({ _id }, { $set: { _id, uid, aid: aidObj, readAt: new Date() } }, { upsert: true });
}

async function unreadFilter(uid: number, domainId: string): Promise<Filter<AnnouncementDoc>> {
    const reads = await readStateColl.find({ uid }).project<Pick<AnnouncementReadState, 'aid'>>({ aid: 1, _id: 0 }).toArray();
    const filter = visibleScope(domainId);
    if (reads.length) filter._id = { $nin: reads.map((r) => r.aid) };
    return filter;
}

const unreadSort = { pin: -1, publishAt: -1, _id: -1 } as const;

export async function unreadSummary(uid: number, domainId: string) {
    type Item = Pick<AnnouncementDoc, '_id' | 'title' | 'category' | 'pin' | 'publishAt'>;
    const [result] = await docsColl.aggregate<{ docs: Item[]; total: { count: number }[] }>([
        { $match: await unreadFilter(uid, domainId) },
        { $facet: {
            docs: [{ $sort: unreadSort }, { $limit: 20 }, { $project: { title: 1, category: 1, pin: 1, publishAt: 1 } }],
            total: [{ $count: 'count' }],
        } },
    ]).toArray();
    return { docs: result.docs, count: result.total[0]?.count ?? 0 };
}

export async function listUnreadForUser(uid: number, domainId: string, limit = 20): Promise<AnnouncementDoc[]> {
    if (!uid) return [];
    return docsColl.find(await unreadFilter(uid, domainId)).sort(unreadSort).limit(limit).toArray();
}

export async function countUnreadForUser(uid: number, domainId: string): Promise<number> {
    if (!uid) return 0;
    return docsColl.countDocuments(await unreadFilter(uid, domainId));
}

/* ---- homepage block ---- */

/**
 * Pinned-first / latest-N selection used by the home page integration.
 * Returns at most `limit` (default 5) effectively-visible announcements.
 */
export async function listForHomepage(domainId: string, limit = 5): Promise<AnnouncementDoc[]> {
    return await docsColl
        .find(visibleScope(domainId))
        .sort({ pin: -1, publishAt: -1, sortOrder: 1 })
        .limit(limit)
        .toArray();
}

/* ---- re-exports ---- */

export { isEffectivelyVisible };
