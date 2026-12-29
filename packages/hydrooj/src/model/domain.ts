import { Dictionary, escapeRegExp } from 'lodash';
import { LRUCache } from 'lru-cache';
import { Filter } from 'mongodb';
import { Context } from '../context';
import { ForbiddenError, localizedErrorText } from '../error';
import { DomainDoc } from '../interface';
import { Logger } from '../logger';
import bus, { parallelAllSettled } from '../service/bus';
import db from '../service/db';
import { MaybeArray, NumberKeys } from '../typeutils';
import { ArgMethod } from '../utils';
import { BUILTIN_ROLES, PRIV } from './builtin';
import { settleDeletedDomainOperations, withDomainLifecycleDeletion } from './domain-lifecycle-boundary';
import UserModel, { deleteUserCache } from './user';

const coll = db.collection('domain');
const collUser = db.collection('domain.user');
const cache = new LRUCache<string, DomainDoc>({ max: 1000, ttl: 300 * 1000 });
const logger = new Logger('model/domain');

function normalizeHosts(host: string | string[] | undefined | null): string[] {
    if (Array.isArray(host)) return host.filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (typeof host === 'string' && host.length > 0) return [host];
    return [];
}

function evictLocalDomainCache(domainId: string, extraHosts: string[] = []) {
    const lower = domainId.toLowerCase();
    const cached = cache.get(`id::${lower}`);
    const hosts = new Set<string>(extraHosts);
    for (const host of normalizeHosts(cached?.host)) hosts.add(host);
    for (const [key, value] of cache.entries()) {
        if (key.startsWith('host::') && value && (value.lower === lower || value._id?.toLowerCase() === lower)) {
            cache.delete(key);
        }
    }
    for (const host of hosts) {
        cache.delete(`host::${host}`);
    }
    cache.delete(`id::${lower}`);
}

function invalidateDomainCache(domainId: string, extraHosts: string[] = []) {
    const lower = domainId.toLowerCase();
    const hosts = Array.from(new Set(normalizeHosts(extraHosts)));
    evictLocalDomainCache(lower, hosts);
    if (hosts.length) (bus.broadcast as any)('domain/delete-cache', lower, hosts);
    else bus.broadcast('domain/delete-cache', lower);
}

interface DomainUserArg {
    _id: number;
    priv: number;
}

async function assertNoVirtualAccountTargets(uid: MaybeArray<number>): Promise<void> {
    const ids = (Array.isArray(uid) ? [...new Set(uid)] : [uid]).filter(
        (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0,
    );
    if (!ids.length) return;
    const userColl = (UserModel as { coll?: { findOne?: (...args: any[]) => Promise<any> } })?.coll;
    if (typeof userColl?.findOne === 'function') {
        const virtual = await userColl.findOne({ _id: { $in: ids }, isVirtual: true }, { projection: { _id: 1 } });
        if (virtual) {
            throw new ForbiddenError(localizedErrorText`虚拟账号不可加入域或修改域角色`);
        }
        return;
    }
    const dbUserColl = db.collection('user') as { findOne?: (...args: any[]) => Promise<any> };
    if (typeof dbUserColl?.findOne === 'function') {
        const virtual = await dbUserColl.findOne({ _id: { $in: ids }, isVirtual: true }, { projection: { _id: 1 } });
        if (virtual) {
            throw new ForbiddenError(localizedErrorText`虚拟账号不可加入域或修改域角色`);
        }
        return;
    }
    if (typeof UserModel?.getMulti === 'function') {
        const cursor = UserModel.getMulti({ _id: { $in: ids }, isVirtual: true } as any, ['_id', 'isVirtual'] as any);
        const rows =
            typeof cursor?.project === 'function' ? await cursor.project({ _id: 1, isVirtual: 1 }).toArray() : await cursor.toArray();
        if (Array.isArray(rows) && rows.some((row: any) => row?.isVirtual === true)) {
            throw new ForbiddenError(localizedErrorText`虚拟账号不可加入域或修改域角色`);
        }
    }
}

class DomainModel {
    static coll = coll;
    static collUser = collUser;

    static JOIN_METHOD_NONE = 0;
    static JOIN_METHOD_ALL = 1;
    static JOIN_METHOD_CODE = 2;

    static JOIN_METHOD_RANGE = {
        [DomainModel.JOIN_METHOD_NONE]: 'No user is allowed to join this domain',
        [DomainModel.JOIN_METHOD_ALL]: 'Any user is allowed to join this domain',
        [DomainModel.JOIN_METHOD_CODE]: 'Any user is allowed to join this domain with an invitation code',
    };

    static JOIN_EXPIRATION_KEEP_CURRENT = 0;
    static JOIN_EXPIRATION_UNLIMITED = -1;

    static JOIN_EXPIRATION_RANGE = {
        [DomainModel.JOIN_EXPIRATION_KEEP_CURRENT]: 'Keep current expiration',
        3: 'In 3 hours',
        24: 'In 1 day',
        [24 * 3]: 'In 3 days',
        [24 * 7]: 'In 1 week',
        [24 * 30]: 'In 1 month',
        [DomainModel.JOIN_EXPIRATION_UNLIMITED]: 'Never expire',
    };

    @ArgMethod
    static async add(domainId: string, owner: number, name: string, bulletin: string) {
        const ddoc: DomainDoc = {
            _id: domainId,
            lower: domainId.toLowerCase(),
            owner,
            name,
            bulletin,
            roles: {},
            avatar: '',
        };
        await bus.parallel('domain/create', ddoc);
        await coll.insertOne(ddoc);
        await DomainModel.setUserRole(domainId, owner, 'root', true);
        return domainId;
    }

    @ArgMethod
    static async get(domainId: string): Promise<DomainDoc | null> {
        domainId = domainId.toLowerCase();
        const key = `id::${domainId}`;
        if (cache.has(key)) return cache.get(key);
        const query: Filter<DomainDoc> = { lower: domainId };
        await bus.parallel('domain/before-get', query);
        const result = await coll.findOne(query);
        if (result) {
            await bus.parallel('domain/get', result);
            cache.set(key, result);
        }
        return result;
    }

    @ArgMethod
    static async getByHost(host: string): Promise<DomainDoc | null> {
        const key = `host::${host}`;
        // Note: cache by host might not be updated immediately
        if (cache.has(key)) return cache.get(key);
        const query: Filter<DomainDoc> = { host };
        await bus.parallel('domain/before-get', query);
        const result = await coll.findOne(query);
        if (result) {
            await bus.parallel('domain/get', result);
            cache.set(key, result);
        } else {
            cache.set(key, null);
        }
        return result;
    }

    static getMulti(query: Filter<DomainDoc> = {}) {
        return coll.find(query);
    }

    static async edit(domainId: string, $set: Partial<DomainDoc>) {
        domainId = domainId.toLowerCase();
        await bus.parallel('domain/before-update', domainId, $set);
        const before = Object.hasOwn($set, 'host')
            ? await coll.findOne({ lower: domainId }, { projection: { host: 1 } })
            : null;
        const result = await coll.findOneAndUpdate({ lower: domainId }, { $set }, { returnDocument: 'after' });
        if (result) {
            const affectedHosts = Array.from(
                new Set([
                    ...normalizeHosts(before?.host),
                    ...normalizeHosts(result.host),
                    ...normalizeHosts($set.host),
                ]),
            );
            await bus.parallel('domain/update', domainId, $set, result);
            invalidateDomainCache(domainId, affectedHosts);
        }
        return result;
    }

    @ArgMethod
    static async inc(domainId: string, field: NumberKeys<DomainDoc>, n: number): Promise<number | null> {
        domainId = domainId.toLowerCase();
        const value = await coll.findOneAndUpdate({ _id: domainId }, { $inc: { [field]: n } as any }, { returnDocument: 'after' });
        invalidateDomainCache(domainId);
        return value?.[field];
    }

    @ArgMethod
    static async getList(domainIds: string[]) {
        const r: Record<string, DomainDoc | null> = {};
        await Promise.all(
            domainIds.map((domainId) =>
                DomainModel.get(domainId).then((ddoc) => {
                    r[domainId] = ddoc;
                }),
            ),
        );
        return r;
    }

    static async countUser(domainId: string, role?: string) {
        if (role) return await collUser.countDocuments({ domainId, role, join: true });
        return await collUser.countDocuments({ domainId, join: true });
    }

    @ArgMethod
    static async setUserRole(domainId: string, uid: MaybeArray<number>, role: string, autojoin = false) {
        await assertNoVirtualAccountTargets(uid);
        const update = { $set: { role, ...(autojoin ? { join: true } : {}) } };
        if (!Array.isArray(uid)) {
            const res = await collUser.findOneAndUpdate({ domainId, uid }, update, {
                upsert: true,
                returnDocument: 'after',
                includeResultMetadata: true,
            });
            const udoc = await UserModel.getById(domainId, uid);
            deleteUserCache(udoc);
            return res;
        }
        if (!uid.length) return undefined;
        const uniqueUids = [...new Set(uid)];
        const res = await collUser.bulkWrite(
            uniqueUids.map((id) => ({
                updateOne: {
                    filter: { domainId, uid: id },
                    update,
                    upsert: true,
                },
            })),
        );
        const affected = await UserModel.getMulti({ _id: { $in: uniqueUids } })
            .project<{ _id: number; mail: string; uname: string }>({ mail: 1, uname: 1 })
            .toArray();
        deleteUserCache(affected);
        return res;
    }

    static async setJoin(domainId: string, uid: MaybeArray<number>, join: boolean) {
        await assertNoVirtualAccountTargets(uid);
        if (!Array.isArray(uid)) {
            await DomainModel.updateUserInDomain(domainId, uid, { $set: { join } });
            return;
        }
        await collUser.updateMany({ domainId, uid: { $in: uid } }, { $set: { join } });
        deleteUserCache(domainId);
    }

    static async getRoles(domainId: string, count?: boolean): Promise<any[]>;
    static async getRoles(domain: DomainDoc, count?: boolean): Promise<any[]>;
    @ArgMethod
    static async getRoles(arg: string | DomainDoc, count: boolean = false) {
        let ddoc: DomainDoc;
        if (typeof arg === 'string') ddoc = await DomainModel.get(arg);
        else ddoc = arg;
        const roles = [];
        const r = [];
        for (const role in ddoc.roles) {
            roles.push({ _id: role, perm: role === 'root' ? BUILTIN_ROLES.root : BigInt(ddoc.roles[role]) });
            r.push(role);
        }
        for (const role in BUILTIN_ROLES) {
            if (!r.includes(role)) {
                roles.push({ _id: role, perm: BUILTIN_ROLES[role] });
            }
        }
        if (count) {
            await Promise.all(
                roles
                    .filter((i) => i._id !== 'guest')
                    .map(async (role) => {
                        role.count = await DomainModel.countUser(ddoc._id, role._id);
                    }),
            );
        }
        return roles;
    }

    static async setRoles(domainId: string, roles: Dictionary<bigint | string>) {
        const current = await DomainModel.get(domainId);
        const nextRoles = { ...current.roles };
        for (const role in roles) {
            nextRoles[role] = roles[role].toString();
        }
        const res = await coll.updateOne({ _id: domainId }, { $set: { roles: nextRoles } });
        deleteUserCache(domainId);
        invalidateDomainCache(domainId);
        return res;
    }

    static async compareAndSetRolePermission(domainId: string, role: string, expected: bigint, next: bigint) {
        if (role === 'root') return { state: 'conflict' as const, current: BUILTIN_ROLES.root };
        const current = await DomainModel.get(domainId);
        const stored = Object.hasOwn(current.roles, role);
        const effective = stored ? BigInt(current.roles[role]) : BUILTIN_ROLES[role];
        if (effective === undefined) return { state: 'missing' as const };
        if (effective !== expected) return { state: 'conflict' as const, current: effective };
        const path = `roles.${role}`;
        const filter = { _id: domainId, [path]: stored ? current.roles[role] : { $exists: false } } as any;
        const result = await coll.updateOne(filter, { $set: { [path]: next.toString() } });
        if (!result.matchedCount) return { state: 'conflict' as const };
        deleteUserCache(domainId);
        invalidateDomainCache(domainId);
        return { state: 'updated' as const };
    }

    /**
     * 删除本域对内置角色（BUILTIN_ROLES 里的、不是 root）存储的权限值，回到代码默认。
     * 只在存储值仍等于 expected（十进制字符串）时删除；不改任何 domain.user 的 role。
     */
    static async resetBuiltinRolePermission(
        domainId: string,
        role: string,
        expected: string,
    ): Promise<{ state: 'reset' } | { state: 'missing' } | { state: 'conflict' } | { state: 'not_builtin' }> {
        if (role === 'root' || !Object.hasOwn(BUILTIN_ROLES, role)) {
            logger.info('Domain builtin role reset domain=%s role=%s stage=gate result=not_builtin', domainId, role);
            return { state: 'not_builtin' };
        }
        const current = await DomainModel.get(domainId);
        if (!Object.hasOwn(current.roles, role)) {
            logger.info('Domain builtin role reset domain=%s role=%s stage=read result=missing', domainId, role);
            return { state: 'missing' };
        }
        const stored = current.roles[role];
        if (stored !== expected) {
            logger.warn('Domain builtin role reset domain=%s role=%s stage=compare result=conflict', domainId, role);
            return { state: 'conflict' };
        }
        const path = `roles.${role}`;
        const removed = await coll.updateOne(
            { _id: domainId, [path]: stored } as any,
            { $unset: { [path]: '' } },
        );
        if (!removed.matchedCount) {
            logger.warn('Domain builtin role reset domain=%s role=%s stage=unset result=conflict', domainId, role);
            return { state: 'conflict' };
        }
        deleteUserCache(domainId);
        invalidateDomainCache(domainId);
        logger.info('Domain builtin role reset domain=%s role=%s stage=unset result=reset', domainId, role);
        return { state: 'reset' };
    }

    static async addRoleFromDefault(domainId: string, name: string, expectedDefault: bigint) {
        const current = await DomainModel.get(domainId);
        if (Object.hasOwn(current.roles, name) || Object.hasOwn(BUILTIN_ROLES, name)) {
            return { state: 'exists' as const };
        }
        const defaultStored = Object.hasOwn(current.roles, 'default');
        const effectiveDefault = defaultStored ? BigInt(current.roles.default) : BUILTIN_ROLES.default;
        if (effectiveDefault !== expectedDefault) return { state: 'conflict' as const };
        const rolePath = `roles.${name}`;
        const defaultPath = 'roles.default';
        const filter = {
            _id: domainId,
            [rolePath]: { $exists: false },
            [defaultPath]: defaultStored ? current.roles.default : { $exists: false },
        } as any;
        const result = await coll.updateOne(filter, { $set: { [rolePath]: expectedDefault.toString() } });
        if (!result.matchedCount) {
            const latest = await coll.findOne({ _id: domainId }, { projection: { roles: 1 } });
            if (latest?.roles && Object.hasOwn(latest.roles, name)) return { state: 'exists' as const };
            return { state: 'conflict' as const };
        }
        deleteUserCache(domainId);
        invalidateDomainCache(domainId);
        return { state: 'created' as const };
    }

    static async deleteRoleWithFallback(domainId: string, role: string) {
        const current = await DomainModel.get(domainId);
        if (!Object.hasOwn(current.roles, role)) return { state: 'missing' as const };
        const path = `roles.${role}`;
        const removed = await coll.updateOne(
            { _id: domainId, [path]: current.roles[role] } as any,
            { $unset: { [path]: '' } },
        );
        if (!removed.matchedCount) return { state: 'conflict' as const };
        deleteUserCache(domainId);
        invalidateDomainCache(domainId);
        let reassigned;
        try {
            reassigned = await collUser.updateMany({ domainId, role }, { $set: { role: 'default' } });
        } catch (error) {
            logger.error(
                'Domain role deletion partially applied domain=%s role=%s stage=member-fallback result=failed error=%o',
                domainId,
                role,
                error,
            );
            throw error;
        }
        deleteUserCache(domainId);
        return { state: 'deleted' as const, affectedUsers: reassigned.modifiedCount };
    }

    static async addRole(domainId: string, name: string, permission: bigint) {
        const current = await DomainModel.get(domainId);
        const nextRoles = { ...current.roles, [name]: permission.toString() };
        const res = await coll.updateOne({ _id: domainId }, { $set: { roles: nextRoles } });
        deleteUserCache(domainId);
        invalidateDomainCache(domainId);
        return res;
    }

    static async deleteRoles(domainId: string, roles: string[]) {
        const current = await DomainModel.get(domainId);
        const nextRoles = { ...current.roles };
        for (const role of roles) delete nextRoles[role];
        await Promise.all([
            coll.updateOne({ _id: domainId }, { $set: { ...current, roles: nextRoles } }),
            collUser.updateMany({ domainId, role: { $in: roles } }, { $set: { role: 'default' } }),
        ]);
        deleteUserCache(domainId);
        invalidateDomainCache(domainId);
    }

    static async getDomainUser(domainId: string, udoc: DomainUserArg) {
        let dudoc = await collUser.findOne({ domainId, uid: udoc._id });
        dudoc ||= { domainId, uid: udoc._id };
        if (!(udoc.priv & PRIV.PRIV_USER_PROFILE)) dudoc.role = 'guest';
        if (!dudoc.join && !(udoc.priv & PRIV.PRIV_VIEW_ALL_DOMAIN)) dudoc.role = 'guest';
        if (udoc.priv & PRIV.PRIV_MANAGE_ALL_DOMAIN) dudoc.role = 'root';
        dudoc.role ||= 'default';
        const ddoc = await DomainModel.get(domainId);
        dudoc.perm = dudoc.role === 'root' ? BUILTIN_ROLES.root : ddoc?.roles[dudoc.role] ? BigInt(ddoc.roles[dudoc.role]) : BUILTIN_ROLES[dudoc.role];
        return dudoc;
    }

    static getDomainUserMulti(domainId: string, uids: number[]) {
        return collUser.find({ domainId, uid: { $in: uids } });
    }

    static async setMultiUserInDomain(domainId: string, query: any, params: any) {
        const res = await collUser.updateMany({ domainId, ...query }, { $set: params }, { upsert: true });
        deleteUserCache(domainId);
        return res;
    }

    static getMultiUserInDomain(domainId: string, query: any = {}) {
        return collUser.find({ domainId, ...query });
    }

    static async setUserInDomain(domainId: string, uid: number, params: any) {
        const res = await collUser.updateOne({ domainId, uid }, { $set: params }, { upsert: true });
        const udoc = await UserModel.getById(domainId, uid);
        deleteUserCache(udoc);
        return res;
    }

    static async updateUserInDomain(domainId: string, uid: number, update: any) {
        const res = await collUser.updateOne({ domainId, uid }, update, { upsert: true });
        const udoc = await UserModel.getById(domainId, uid);
        deleteUserCache(udoc);
        return res;
    }

    @ArgMethod
    static async incUserInDomain(domainId: string, uid: number, field: string, n: number = 1) {
        // @ts-ignore
        const dudoc = await DomainModel.getDomainUser(domainId, { _id: uid });
        const updated = await collUser.findOneAndUpdate({ domainId, uid }, { $inc: { [field]: n } }, { upsert: true, returnDocument: 'after' });
        dudoc[field] = updated[field];
        deleteUserCache(await UserModel.getById(domainId, uid));
        return dudoc;
    }

    @ArgMethod
    static async getDictUserByDomainId(uid: number) {
        const dudocs = await collUser.find({ uid, join: true }).toArray();
        const dudict: Record<string, any> = {};
        for (const dudoc of dudocs) dudict[dudoc.domainId] = dudoc;
        return dudict;
    }

    static getJoinSettings(ddoc: DomainDoc, roles: string[]) {
        if (!ddoc._join) return null;
        const joinSettings = ddoc._join;
        if (joinSettings.method === DomainModel.JOIN_METHOD_NONE) return null;
        if (!roles.includes(joinSettings.role)) return null;
        if (joinSettings.expire && joinSettings.expire < new Date()) return null;
        return joinSettings;
    }

    @ArgMethod
    static async getPrefixSearch(prefix: string, limit: number = 50) {
        const $regex = new RegExp(escapeRegExp(prefix), 'im');
        const ddocs = await coll
            .find({
                $or: [{ _id: { $regex } }, { name: { $regex } }],
            })
            .limit(limit)
            .toArray();
        return ddocs;
    }

    @ArgMethod
    static async del(domainId: string) {
        await withDomainLifecycleDeletion(domainId, async () => {
            const before = await coll.findOne({ _id: domainId }, { projection: { host: 1 } });
            await coll.deleteOne({ _id: domainId });
            await settleDeletedDomainOperations(
                domainId,
                () => collUser.deleteMany({ domainId }),
                () => parallelAllSettled('domain/delete', domainId),
                () => {
                    deleteUserCache(domainId);
                    invalidateDomainCache(domainId, normalizeHosts(before?.host));
                },
            );
        });
    }
}

export async function apply(ctx: Context) {
    ctx.on('domain/delete-cache', (domainId: string, ...rest: unknown[]) => {
        const extraHosts = Array.isArray(rest[0]) ? normalizeHosts(rest[0] as string[]) : [];
        evictLocalDomainCache(domainId, extraHosts);
    });
    await Promise.all([
        db.ensureIndexes(coll, { key: { lower: 1 }, name: 'lower', unique: true }, { key: { host: 1 }, name: 'host', sparse: true }),
        db.ensureIndexes(
            collUser,
            { key: { domainId: 1, uid: 1 }, name: 'uid', unique: true },
            { key: { domainId: 1, rp: -1, uid: 1 }, name: 'rp', sparse: true },
            { key: { uid: 1, join: 1 }, name: 'uidJoin' },
            { key: { domainId: 1, join: 1, uid: 1 }, name: 'domainJoinUid' },
            { key: { domainId: 1, role: 1, join: 1 }, name: 'domainRoleJoin' },
        ),
    ]);
}
export default DomainModel;
global.Hydro.model.domain = DomainModel;
