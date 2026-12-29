import { Filter, ObjectId } from 'mongodb';
import type { Context } from '../context';
import { ForbiddenError, localizedErrorText } from '../error';
import { MessageDoc } from '../interface';
import bus from '../service/bus';
import db from '../service/db';
import { ArgMethod } from '../utils';
import { PRIV } from './builtin';
import system from './system';
import user from './user';

class MessageModel {
    static FLAG_UNREAD = 1;
    static FLAG_ALERT = 2;
    static FLAG_RICHTEXT = 4;
    static FLAG_INFO = 8;
    static FLAG_I18N = 16;

    static coll = db.collection('message');
    static UNREAD_CACHE_TTL_MS = 15_000;
    static UNREAD_CACHE_MAX_SIZE = 10_000;
    private static unreadCache = new Map<number, { count: number; expiresAt: number }>();

    static invalidateUnreadCache(uids?: number | Iterable<number>) {
        if (uids === undefined) {
            MessageModel.unreadCache.clear();
            return;
        }
        if (typeof uids === 'number') {
            MessageModel.unreadCache.delete(uids);
            return;
        }
        for (const uid of uids) {
            if (typeof uid === 'number') MessageModel.unreadCache.delete(uid);
        }
    }

    private static setUnreadCache(uid: number, count: number, now = Date.now()) {
        if (MessageModel.unreadCache.size >= MessageModel.UNREAD_CACHE_MAX_SIZE && !MessageModel.unreadCache.has(uid)) {
            for (const [key, entry] of MessageModel.unreadCache) {
                if (entry.expiresAt <= now) MessageModel.unreadCache.delete(key);
            }
            if (MessageModel.unreadCache.size >= MessageModel.UNREAD_CACHE_MAX_SIZE) {
                const oldest = MessageModel.unreadCache.keys().next().value;
                if (oldest !== undefined) MessageModel.unreadCache.delete(oldest);
            }
        }
        MessageModel.unreadCache.set(uid, { count, expiresAt: now + MessageModel.UNREAD_CACHE_TTL_MS });
    }

    @ArgMethod
    static async send(from: number, to: number | number[], content: string, flag: number = MessageModel.FLAG_UNREAD) {
        const wasArray = Array.isArray(to);
        const rawRecipients = wasArray ? to : [to];
        const positiveIds = [...new Set(rawRecipients)].filter(
            (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
        );
        let recipients = rawRecipients;
        if (positiveIds.length) {
            const userColl = (user as { coll?: { find?: (...args: any[]) => any } })?.coll;
            const dbUserColl = db.collection('user') as { find?: (...args: any[]) => any };
            let virtualIds: number[] = [];
            if (typeof userColl?.find === 'function') {
                const docs = await userColl
                    .find({ _id: { $in: positiveIds }, isVirtual: true }, { projection: { _id: 1 } })
                    .toArray();
                virtualIds = Array.isArray(docs) ? docs.map((doc: any) => doc._id) : [];
            } else if (typeof dbUserColl?.find === 'function') {
                const docs = await dbUserColl
                    .find({ _id: { $in: positiveIds }, isVirtual: true }, { projection: { _id: 1 } })
                    .toArray();
                virtualIds = Array.isArray(docs) ? docs.map((doc: any) => doc._id) : [];
            } else if (typeof (user as { getMulti?: (...args: any[]) => any })?.getMulti === 'function') {
                const cursor = (user as any).getMulti({ _id: { $in: positiveIds }, isVirtual: true });
                const docs =
                    typeof cursor?.project === 'function'
                        ? await cursor.project({ _id: 1, isVirtual: 1 }).toArray()
                        : await cursor.toArray();
                virtualIds = Array.isArray(docs)
                    ? docs.filter((doc: any) => doc?.isVirtual === true).map((doc: any) => doc._id)
                    : [];
            }
            if (virtualIds.length) {
                if (!wasArray) {
                    throw new ForbiddenError(localizedErrorText`虚拟账号不可接收私信或通知`);
                }
                const virtualSet = new Set(virtualIds);
                recipients = rawRecipients.filter((uid) => !virtualSet.has(uid));
            }
        }
        const base = { from, content, flag, to: recipients };
        if (!recipients.length) return base;
        await MessageModel.coll.insertOne(base);
        MessageModel.invalidateUnreadCache([from, ...recipients]);
        bus.broadcast('user/message', recipients, base);
        return base;
    }

    static async sendInfo(to: number, content: string) {
        const mdoc: MessageDoc = {
            from: 1,
            to,
            content,
            flag: MessageModel.FLAG_INFO | MessageModel.FLAG_I18N,
        };
        bus.broadcast('user/message', [to], mdoc);
    }

    static async get(_id: ObjectId) {
        return await MessageModel.coll.findOne({ _id });
    }

    @ArgMethod
    static async getByUser(uid: number) {
        const messages = await MessageModel.coll
            .aggregate<Omit<MessageDoc, 'readBy'> & { _id: ObjectId; isReadByViewer?: boolean }>([
                { $match: { $or: [{ from: uid }, { to: uid }] } },
                { $sort: { _id: -1 } },
                { $limit: 1000 },
                {
                    $project: {
                        _id: 1,
                        from: 1,
                        content: 1,
                        flag: 1,
                        to: {
                            $cond: [
                                { $eq: ['$from', uid] },
                                '$to',
                                { $cond: [{ $isArray: '$to' }, [uid], uid] },
                            ],
                        },
                        isReadByViewer: {
                            $in: [uid, { $ifNull: ['$readBy', []] }],
                        },
                    },
                },
            ])
            .toArray();
        return messages.map(({ isReadByViewer, ...message }) => ({
            ...message,
            flag: isReadByViewer ? message.flag & ~MessageModel.FLAG_UNREAD : message.flag,
        }));
    }

    static async markRead(uid: number, ids: ObjectId[]) {
        const unread: Filter<MessageDoc> = {
            to: uid,
            from: { $ne: uid },
            flag: { $bitsAllSet: MessageModel.FLAG_UNREAD },
            readBy: { $ne: uid },
        };
        const result = await MessageModel.coll.updateMany(
            { ...unread, _id: { $in: ids } },
            { $addToSet: { readBy: uid } },
        );
        MessageModel.invalidateUnreadCache(uid);
        const unreadMsg = await MessageModel.countUnread(uid);
        return { updated: result.modifiedCount, unreadMsg };
    }

    static async countUnread(uid: number) {
        const now = Date.now();
        const cached = MessageModel.unreadCache.get(uid);
        if (cached && cached.expiresAt > now) return cached.count;
        // Count exactly the same recent-message window the inbox can display.
        const [result] = await MessageModel.coll.aggregate<{ count: number }>([
            { $match: { $or: [{ from: uid }, { to: uid }] } },
            { $sort: { _id: -1 } },
            { $limit: 1000 },
            { $match: { to: uid, from: { $ne: uid }, flag: { $bitsAllSet: MessageModel.FLAG_UNREAD }, readBy: { $ne: uid } } },
            { $count: 'count' },
        ]).toArray();
        const count = result?.count ?? 0;
        MessageModel.setUnreadCache(uid, count, now);
        return count;
    }

    static async getMany(query: Filter<MessageDoc>, sort: any, page: number, limit: number) {
        return await MessageModel.coll
            .find(query)
            .sort(sort)
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray();
    }

    static async del(_id: ObjectId) {
        const existing = await MessageModel.coll.findOne({ _id }, { projection: { from: 1, to: 1 } });
        const result = await MessageModel.coll.deleteOne({ _id });
        if (existing) {
            const affected: number[] = [];
            if (typeof existing.from === 'number') affected.push(existing.from);
            if (Array.isArray(existing.to)) affected.push(...existing.to);
            else if (typeof existing.to === 'number') affected.push(existing.to);
            MessageModel.invalidateUnreadCache(affected);
        }
        return result;
    }

    @ArgMethod
    static count(query: Filter<MessageDoc> = {}) {
        return MessageModel.coll.countDocuments(query);
    }

    static getMulti(uid: number) {
        return MessageModel.coll.find({ $or: [{ from: uid }, { to: uid }] });
    }

    static async sendNotification(message: string, ...args: any[]) {
        const targets = await user
            .getMulti({ priv: { $bitsAllSet: PRIV.PRIV_VIEW_SYSTEM_NOTIFICATION } })
            .project({ _id: 1, viewLang: 1 })
            .toArray();
        return Promise.all(
            targets.map(({ _id, viewLang }) => {
                const msg = app.i18n.translate(message, [viewLang || system.get('server.language')]).format(...args);
                return MessageModel.send(1, _id, msg, MessageModel.FLAG_RICHTEXT);
            }),
        );
    }
}

export async function apply(ctx: Context) {
    ctx.on('user/message', (uids, mdoc) => {
        const affected: number[] = [];
        if (Array.isArray(uids)) affected.push(...uids);
        if (typeof mdoc?.from === 'number') affected.push(mdoc.from);
        if (affected.length) MessageModel.invalidateUnreadCache(affected);
    });
    ctx.on('handler/after', async (handler) => {
        if (handler.response.template && handler.user?._id > 0) {
            handler.user.unreadMsg = await MessageModel.countUnread(handler.user._id);
        }
    });
    ctx.on('handler/error', async (handler) => {
        if (!handler.user || handler.user._id <= 0) return;
        if (handler.request?.json || handler.request?.websocket) return;
        if (handler.response?.template === null) return;
        handler.user.unreadMsg = await MessageModel.countUnread(handler.user._id);
    });
    return db.ensureIndexes(MessageModel.coll, { key: { to: 1, _id: -1 }, name: 'to' }, { key: { from: 1, _id: -1 }, name: 'from' });
}
export default MessageModel;
global.Hydro.model.message = MessageModel;
