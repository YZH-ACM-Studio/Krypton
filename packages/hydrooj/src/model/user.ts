import { escapeRegExp, omit, pick, uniq } from 'lodash';
import { LRUCache } from 'lru-cache';
import { Collection, Filter, ObjectId } from 'mongodb';
import { nanoid } from 'nanoid';
import {
    AccountStateConflictError,
    ForbiddenError,
    localizedErrorText,
    LoginError,
    UserAlreadyExistError,
    UserNotFoundError,
    ValidationError,
} from '../error';
import { Authenticator, BaseUserDict, FileInfo, GDoc, OwnerInfo, Udict, Udoc, VUdoc } from '../interface';
import avatar from '../lib/avatar';
import pwhash from '../lib/hash.hydro';
import { loadAndCommitWhenGenerationIsStable, UserCacheGenerationTracker } from '../lib/user-cache-generation';
import { renameUsernameRecord } from '../lib/user-rename';
import bus from '../service/bus';
import db from '../service/db';
import { Value } from '../typeutils';
import { ArgMethod, buildProjection, randomstring, sleep } from '../utils';
import { BUILTIN_ROLES, PERM, PRIV } from './builtin';
import domain from './domain';
import * as setting from './setting';
import system from './system';
import token from './token';

export const coll: Collection<Udoc> = db.collection('user');
// Virtual user, only for display in contest.
export const collV: Collection<VUdoc> = db.collection('vuser');
export const collGroup: Collection<GDoc> = db.collection('user.group');
interface UserCacheIdentity {
    _id: number;
    uname?: string;
    mail?: string;
    unameLower?: string;
    mailLower?: string;
}
type DeleteUserCacheTarget = UserCacheIdentity | readonly UserCacheIdentity[] | string | true | undefined | null;

const cacheKeysByIdentity = new Map<string, Set<string>>();
const cacheKeysByDomain = new Map<string, Set<string>>();
const cacheBroadcastOrigin = nanoid();
let activeSelfBroadcastPayload: string | null = null;

function parseUserCacheKey(cacheKey: string): { identityKey: string; domainId: string } | null {
    const sep = cacheKey.lastIndexOf('/');
    if (sep <= 0 || sep >= cacheKey.length - 1) return null;
    return {
        identityKey: cacheKey.slice(0, sep),
        domainId: cacheKey.slice(sep + 1),
    };
}

function indexUserCacheKey(cacheKey: string) {
    const parsed = parseUserCacheKey(cacheKey);
    if (!parsed) return;
    let identitySet = cacheKeysByIdentity.get(parsed.identityKey);
    if (!identitySet) {
        identitySet = new Set();
        cacheKeysByIdentity.set(parsed.identityKey, identitySet);
    }
    identitySet.add(cacheKey);
    let domainSet = cacheKeysByDomain.get(parsed.domainId);
    if (!domainSet) {
        domainSet = new Set();
        cacheKeysByDomain.set(parsed.domainId, domainSet);
    }
    domainSet.add(cacheKey);
}

function unindexUserCacheKey(cacheKey: string) {
    const parsed = parseUserCacheKey(cacheKey);
    if (!parsed) return;
    const identitySet = cacheKeysByIdentity.get(parsed.identityKey);
    if (identitySet) {
        identitySet.delete(cacheKey);
        if (!identitySet.size) cacheKeysByIdentity.delete(parsed.identityKey);
    }
    const domainSet = cacheKeysByDomain.get(parsed.domainId);
    if (domainSet) {
        domainSet.delete(cacheKey);
        if (!domainSet.size) cacheKeysByDomain.delete(parsed.domainId);
    }
}

const cache = new LRUCache<string, User>({
    max: 10000,
    ttl: 300 * 1000,
    dispose: (_value, key, reason) => {
        if (reason === 'set') return;
        unindexUserCacheKey(key);
    },
});
const rawCacheSet = cache.set.bind(cache);
cache.set = ((key: string, value: User, options?: any) => {
    const result = rawCacheSet(key, value, options);
    if (value !== undefined) indexUserCacheKey(key);
    else unindexUserCacheKey(key);
    return result;
}) as typeof cache.set;
const rawCacheClear = cache.clear.bind(cache);
cache.clear = (() => {
    rawCacheClear();
    cacheKeysByIdentity.clear();
    cacheKeysByDomain.clear();
}) as typeof cache.clear;
const cacheGeneration = new UserCacheGenerationTracker();

function identityCacheKeys(udoc: UserCacheIdentity) {
    const keys: string[] = [];
    if (udoc._id !== undefined && udoc._id !== null) keys.push(`id/${udoc._id}`);
    const unameLower = udoc.unameLower || (typeof udoc.uname === 'string' ? udoc.uname.trim().toLowerCase() : '');
    if (unameLower) keys.push(`name/${unameLower}`);
    const mailLower = udoc.mailLower || (typeof udoc.mail === 'string' && udoc.mail.length > 0 ? handleMailLower(udoc.mail) : '');
    if (mailLower) keys.push(`mail/${mailLower}`);
    return keys;
}

function evictCachedIdentities(identities: readonly string[]) {
    for (const identityKey of identities) {
        const keys = cacheKeysByIdentity.get(identityKey);
        if (!keys) continue;
        for (const cacheKey of Array.from(keys)) {
            cache.delete(cacheKey);
        }
    }
}

function broadcastUserDelcache(payload: unknown) {
    const serialized = JSON.stringify(payload);
    const prevPayload = activeSelfBroadcastPayload;
    activeSelfBroadcastPayload = serialized;
    try {
        bus.broadcast('user/delcache', serialized, cacheBroadcastOrigin);
    } finally {
        activeSelfBroadcastPayload = prevPayload;
    }
}

export function deleteUserCache(udoc: DeleteUserCacheTarget, receiver = false) {
    if (!udoc) return false;
    if (udoc === true) {
        cacheGeneration.invalidateAll();
        cache.clear();
        if (!receiver) broadcastUserDelcache(true);
        return true;
    }
    if (typeof udoc === 'string') {
        cacheGeneration.invalidateDomain(udoc);
        // is domainId
        const domainKeys = cacheKeysByDomain.get(udoc);
        if (domainKeys) {
            for (const key of Array.from(domainKeys)) cache.delete(key);
        }
        if (!receiver) broadcastUserDelcache(udoc);
        return true;
    }
    if (Array.isArray(udoc)) {
        const items = (udoc as readonly UserCacheIdentity[]).filter((item): item is UserCacheIdentity => !!item);
        if (!items.length) return false;
        const identities: string[] = [];
        const seen = new Set<string>();
        for (const item of items) {
            for (const key of identityCacheKeys(item)) {
                if (!seen.has(key)) {
                    seen.add(key);
                    identities.push(key);
                }
            }
        }
        cacheGeneration.invalidateIdentities(identities);
        evictCachedIdentities(identities);
        if (!receiver) {
            broadcastUserDelcache(items.map((item) => pick(item, ['uname', 'mail', '_id'])));
        }
        return true;
    }
    const single = udoc as UserCacheIdentity;
    const id = identityCacheKeys(single);
    cacheGeneration.invalidateIdentities(id);
    evictCachedIdentities(id);
    if (!receiver) {
        broadcastUserDelcache(pick(single, ['uname', 'mail', '_id']));
    }
    return true;
}
bus.on('user/delcache', (content, origin) => {
    if (origin === cacheBroadcastOrigin) return;
    if (origin === undefined && typeof content === 'string' && content === activeSelfBroadcastPayload) return;
    deleteUserCache(typeof content === 'string' ? JSON.parse(content) : content, true);
});

export class User {
    _id: number;
    _isPrivate = false;

    _udoc: Udoc;
    _dudoc: any;
    _salt: string;
    _hash: string;
    _regip: string;
    _loginip: string;
    _tfa: string;
    _authenticators: Authenticator[];
    _privateFields: string[] = [];
    _publicFields: string[] = [];

    mail: string;
    uname: string;
    hashType: string;
    priv: number;
    regat: Date;
    loginat: Date;
    perm: bigint;
    role: string;
    scope: bigint;
    _files: FileInfo[];
    tfa: boolean;
    authn: boolean;
    isVirtual: boolean;
    virtualDisabledAt: Date | null;
    group: string[];
    [key: string]: any;

    constructor(udoc: Udoc, dudoc, scope = PERM.PERM_ALL) {
        this._id = udoc._id;

        this._udoc = udoc;
        this._dudoc = dudoc;
        this._salt = udoc.salt;
        this._hash = udoc.hash;
        this._regip = udoc.ip?.[0] || '';
        this._loginip = udoc.loginip;
        this._files = udoc._files || [];
        this._tfa = udoc.tfa;
        this._authenticators = udoc.authenticators || [];

        this.mail = udoc.mail;
        this.uname = udoc.uname;
        this.hashType = udoc.hashType || 'hydro';
        this.priv = udoc.priv;
        this.regat = udoc.regat;
        this.loginat = udoc.loginat;
        this.perm = dudoc.perm || 0n; // This is a fallback for unknown user
        this.scope = typeof scope === 'string' ? BigInt(scope) : scope;
        this.role = dudoc.role || 'default';
        this.domains = udoc.domains || [];
        this.tfa = !!udoc.tfa;
        this.authn = !!udoc.authenticators?.length;
        this.isVirtual = udoc.isVirtual === true;
        this.virtualDisabledAt = udoc.virtualDisabledAt instanceof Date ? udoc.virtualDisabledAt : null;
        this.group = Array.isArray(dudoc.group) ? [...dudoc.group] : [];
        const load = (settings: Record<string, ReturnType<typeof setting.Setting>>, source: any) => {
            for (const key in settings) {
                this[key] = source[key] ?? (settings[key].value || system.get(`preference.${key}`));
                if (settings[key].flag & setting.FLAG_PUBLIC) this._publicFields.push(key);
                if (settings[key].flag & setting.FLAG_PRIVATE) this._privateFields.push(key);
            }
        };
        load(setting.SETTINGS_BY_KEY, udoc);
        load(setting.DOMAIN_USER_SETTINGS_BY_KEY, dudoc);
    }

    async init() {
        await bus.parallel('user/get', this);
        return this;
    }

    own<T extends OwnerInfo>(doc: T, checkPerm: bigint): boolean;
    own<T extends OwnerInfo>(doc: T, exact: boolean): boolean;
    own<T extends OwnerInfo>(doc: T): boolean;
    own<T extends { owner: number; maintainer?: number[] }>(doc: T): boolean;
    own(doc: any, arg1: any = false): boolean {
        if (typeof arg1 === 'bigint' && !this.hasPerm(arg1)) return false;
        return typeof arg1 === 'boolean' && arg1 ? doc.owner === this._id : doc.owner === this._id || (doc.maintainer || []).includes(this._id);
    }

    hasPerm(...perms: bigint[]) {
        return perms.some((perm) => (this.perm & this.scope & perm) === perm);
    }

    hasPriv(...privs: number[]) {
        return privs.some((priv) => (this.priv & priv) === priv);
    }

    async checkPassword(password: string) {
        if (this.isVirtual || this._udoc?.isVirtual === true) {
            throw new LoginError(this.uname);
        }
        const h = global.Hydro.module.hash[this.hashType];
        if (!h) throw new Error('Unknown hash method');
        const result = await h(password, this._salt, this);
        if (result !== true && result !== this._hash) {
            throw new LoginError(this.uname);
        }
        if (this.hashType !== 'hydro') {
            UserModel.setPassword(this._id, password);
        }
    }

    async private() {
        const user = await new User(this._udoc, this._dudoc, this.scope).init();
        user.avatarUrl = avatar(user.avatar, 128);
        if (user.pinnedDomains instanceof Array) {
            const result = await Promise.allSettled(user.pinnedDomains.slice(0, 10).map((i) => domain.get(i)));
            user.domains = result
                .map((i) => (i.status === 'fulfilled' ? i.value : null))
                .filter((i) => i)
                .map((i) => pick(i, ['_id', 'name', 'avatar']));
        }
        user._isPrivate = true;
        return user;
    }

    getFields(type: 'public' | 'private' = 'public') {
        const fields = ['_id', 'uname', 'mail', 'perm', 'role', 'priv', 'regat', 'loginat', 'avatar', 'avatarUrl'].concat(this._publicFields);
        return type === 'public' ? fields : fields.concat(this._privateFields);
    }

    serialize(h?) {
        if (this._isPrivate) {
            const result: any = {};
            for (const key of Object.keys(this)) {
                if (key.startsWith('_') && key !== '_id') continue;
                result[key] = this[key];
            }
            return result;
        }
        return pick(this, this.getFields(h?.user?.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO) ? 'private' : 'public'));
    }
}

declare module '@hydrooj/framework' {
    interface UserModel extends User {}
}

export function handleMailLower(mail: string) {
    const [n, d] = mail.trim().toLowerCase().split('@');
    const [name] = n.split('+');
    return `${name.replace(/\./g, '')}@${d === 'googlemail.com' ? 'gmail.com' : d}`;
}

const RESERVED_VIRTUAL_EMAIL_DOMAIN = 'virtual.krypton.invalid';

function assertNotReservedVirtualEmail(mail: string): void {
    const trimmed = String(mail || '').trim().toLowerCase();
    const at = trimmed.lastIndexOf('@');
    if (at <= 0) return;
    const mailDomain = trimmed.slice(at + 1);
    if (mailDomain === RESERVED_VIRTUAL_EMAIL_DOMAIN || mailDomain.endsWith(`.${RESERVED_VIRTUAL_EMAIL_DOMAIN}`)) {
        throw new ValidationError('mail', null, localizedErrorText`该邮箱域名为系统保留域，不可用于普通账号`);
    }
}

function normalizeScope(scope: bigint | string = PERM.PERM_ALL): bigint {
    return typeof scope === 'string' ? BigInt(scope) : scope;
}

async function initializeUser(udoc: Udoc, dudoc, scope: bigint = PERM.PERM_ALL) {
    return new User(udoc, dudoc, scope).init();
}

async function loadInitializedUser(domainId: string, udoc: Udoc) {
    const [dudoc, groups] = await Promise.all([domain.getDomainUser(domainId, udoc), UserModel.listGroup(domainId, udoc._id)]);
    dudoc.group = groups.map((i) => i.name);
    const initialized = await initializeUser(udoc, dudoc, PERM.PERM_ALL);
    return { udoc, dudoc, initialized };
}

function cacheInitializedUser(udoc: Udoc, dudoc, res: User) {
    cache.set(`id/${udoc._id}/${dudoc.domainId}`, res);
    cache.set(`name/${udoc.unameLower}/${dudoc.domainId}`, res);
    cache.set(`mail/${udoc.mailLower}/${dudoc.domainId}`, res);
    return res;
}

async function loadUsersByIds(domainId: string, uids: readonly number[]): Promise<Map<number, User | null>> {
    const resolved = new Map<number, User | null>();
    if (!uids.length) return resolved;

    let pending: number[] = [];
    for (const uid of uniq(uids)) {
        const cached = cache.get(`id/${uid}/${domainId}`);
        if (cached) resolved.set(uid, cached);
        else pending.push(uid);
    }

    for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
        if (attempt > 0) {
            const stillMissing: number[] = [];
            for (const uid of pending) {
                const cached = cache.get(`id/${uid}/${domainId}`);
                if (cached) resolved.set(uid, cached);
                else stillMissing.push(uid);
            }
            pending = stillMissing;
            if (!pending.length) break;
        }

        const snapshots = new Map<number, string>();
        for (const uid of pending) {
            snapshots.set(uid, cacheGeneration.snapshot(`id/${uid}`, domainId));
        }

        const pendingSet = new Set(pending);
        const regularUids = pending.filter((uid) => uid >= -999);
        const virtualUids = pending.filter((uid) => uid < -999);

        const [udocs, vudocs, dudocs, groupDocs] = await Promise.all([
            regularUids.length ? coll.find({ _id: { $in: regularUids } }).toArray() : Promise.resolve([]),
            virtualUids.length ? collV.find({ _id: { $in: virtualUids } }).toArray() : Promise.resolve([]),
            domain.getDomainUserMulti(domainId, pending).toArray(),
            collGroup.find({ domainId, uids: { $in: pending } }).toArray(),
        ]);

        const allUdocs: Udoc[] = [...udocs, ...vudocs];
        const ddoc = allUdocs.length ? await domain.get(domainId) : null;

        const dudocByUid = new Map<number, any>();
        for (const dudoc of dudocs) dudocByUid.set(dudoc.uid, dudoc);

        const groupNamesByUid = new Map<number, string[]>();
        for (const group of groupDocs) {
            if (!Array.isArray(group.uids)) continue;
            const seenInGroup = new Set<number>();
            for (const memberUid of group.uids) {
                if (!pendingSet.has(memberUid) || seenInGroup.has(memberUid)) continue;
                seenInGroup.add(memberUid);
                let names = groupNamesByUid.get(memberUid);
                if (!names) {
                    names = [];
                    groupNamesByUid.set(memberUid, names);
                }
                names.push(group.name);
            }
        }

        const loadedByUid = new Map<number, { udoc: Udoc; dudoc: any; initialized: User }>();
        await Promise.all(
            allUdocs.map(async (udoc) => {
                const rawDudoc = dudocByUid.get(udoc._id);
                const dudoc: any = rawDudoc ? { ...rawDudoc, domainId: rawDudoc.domainId || domainId } : { domainId, uid: udoc._id };
                if (!(udoc.priv & PRIV.PRIV_USER_PROFILE)) dudoc.role = 'guest';
                if (!dudoc.join && !(udoc.priv & PRIV.PRIV_VIEW_ALL_DOMAIN)) dudoc.role = 'guest';
                if (udoc.priv & PRIV.PRIV_MANAGE_ALL_DOMAIN) dudoc.role = 'root';
                dudoc.role ||= 'default';
                dudoc.perm =
                    dudoc.role === 'root'
                        ? BUILTIN_ROLES.root
                        : ddoc?.roles?.[dudoc.role]
                          ? BigInt(ddoc.roles[dudoc.role])
                          : BUILTIN_ROLES[dudoc.role];
                const groupNames = [...(groupNamesByUid.get(udoc._id) || [])];
                if (udoc._id) groupNames.push(udoc._id.toString());
                dudoc.group = groupNames;
                const initialized = await initializeUser(udoc, dudoc, PERM.PERM_ALL);
                loadedByUid.set(udoc._id, { udoc, dudoc, initialized });
            }),
        );

        const nextPending: number[] = [];
        for (const uid of pending) {
            if (snapshots.get(uid) !== cacheGeneration.snapshot(`id/${uid}`, domainId)) {
                nextPending.push(uid);
                continue;
            }
            const entry = loadedByUid.get(uid);
            if (entry) {
                cacheInitializedUser(entry.udoc, entry.dudoc, entry.initialized);
                resolved.set(uid, entry.initialized);
            } else {
                resolved.set(uid, null);
            }
        }
        pending = nextPending;
    }

    if (pending.length) {
        throw new AccountStateConflictError(localizedErrorText`用户资料在读取期间发生变化，请重试`);
    }

    return resolved;
}

class UserModel {
    static coll = coll;
    static collGroup = collGroup;
    static User = User;
    static cache = cache;
    static defaultUser: Udoc = {
        _id: 0,
        uname: 'Unknown User',
        unameLower: 'unknown user',
        avatar: 'gravatar:unknown@hydro.local',
        mail: 'unknown@hydro.local',
        mailLower: 'unknown@hydro.local',
        salt: '',
        hash: '',
        hashType: 'hydro',
        priv: 0,
        perm: 0n,
        regat: new Date('2000-01-01'),
        loginat: new Date('2000-01-01'),
        ip: ['127.0.0.1'],
        loginip: '127.0.0.1',
    };

    static _handleMailLower = handleMailLower;
    static _deleteUserCache = deleteUserCache;

    @ArgMethod
    static async getById(domainId: string, _id: number, scope: bigint | string = PERM.PERM_ALL): Promise<User> {
        const normalizedScope = normalizeScope(scope);
        const cached = cache.get(`id/${_id}/${domainId}`);
        if (cached) {
            return normalizedScope === PERM.PERM_ALL ? cached : await initializeUser(cached._udoc, cached._dudoc, normalizedScope);
        }
        const base = await loadAndCommitWhenGenerationIsStable(
            () => cacheGeneration.snapshot(`id/${_id}`, domainId),
            async () => {
                const udoc = await (_id < -999 ? collV : coll).findOne({ _id });
                if (!udoc) return null;
                return await loadInitializedUser(domainId, udoc);
            },
            (loaded) => (loaded ? cacheInitializedUser(loaded.udoc, loaded.dudoc, loaded.initialized) : null),
        );
        if (!base) return null;
        return normalizedScope === PERM.PERM_ALL ? base : await initializeUser(base._udoc, base._dudoc, normalizedScope);
    }

    static async getList(domainId: string, uids: number[]): Promise<Udict> {
        const uniqueUids = uniq(uids);
        const loaded = await loadUsersByIds(domainId, uniqueUids);
        const r: Udict = {};
        for (const uid of uniqueUids) {
            r[uid] = loaded.get(uid) || new User(UserModel.defaultUser, {});
        }
        return r;
    }

    @ArgMethod
    static async getByUname(domainId: string, uname: string): Promise<User | null> {
        const unameLower = uname.trim().toLowerCase();
        if (cache.has(`name/${unameLower}/${domainId}`)) return cache.get(`name/${unameLower}/${domainId}`);
        return loadAndCommitWhenGenerationIsStable(
            () => cacheGeneration.snapshot(`name/${unameLower}`, domainId),
            async () => {
                const udoc = (await coll.findOne({ unameLower })) || (await collV.findOne({ unameLower }));
                if (!udoc) return null;
                return await loadInitializedUser(domainId, udoc);
            },
            (loaded) => (loaded ? cacheInitializedUser(loaded.udoc, loaded.dudoc, loaded.initialized) : null),
        );
    }

    @ArgMethod
    static async getByEmail(domainId: string, mail: string): Promise<User> {
        const mailLower = handleMailLower(mail);
        if (cache.has(`mail/${mailLower}/${domainId}`)) return cache.get(`mail/${mailLower}/${domainId}`);
        return loadAndCommitWhenGenerationIsStable(
            () => cacheGeneration.snapshot(`mail/${mailLower}`, domainId),
            async () => {
                const udoc = await coll.findOne({ mailLower });
                if (!udoc) return null;
                return await loadInitializedUser(domainId, udoc);
            },
            (loaded) => (loaded ? cacheInitializedUser(loaded.udoc, loaded.dudoc, loaded.initialized) : null),
        );
    }

    @ArgMethod
    static async setById(uid: number, $set?: Partial<Udoc>, $unset?: Value<Partial<Udoc>, ''>, $push?: any) {
        if (uid < -999) return null;
        const op: any = {};
        if ($set && Object.keys($set).length) op.$set = $set;
        if ($unset && Object.keys($unset).length) op.$unset = $unset;
        if ($push && Object.keys($push).length) op.$push = $push;
        if (op.$set?.loginip) op.$addToSet = { ip: op.$set.loginip };
        const keys = new Set(Object.values(op).flatMap((i) => Object.keys(i)));
        let identityBefore: Udoc | null = null;
        if (keys.has('mailLower') || keys.has('unameLower')) {
            identityBefore = await coll.findOne({ _id: uid });
        }
        const res = await coll.findOneAndUpdate({ _id: uid }, op, { returnDocument: 'after' });
        if (identityBefore && res) deleteUserCache([identityBefore, res]);
        else deleteUserCache(res || identityBefore);
        return res;
    }

    @ArgMethod
    static setUname(uid: number, uname: string) {
        return UserModel.setById(uid, { uname, unameLower: uname.trim().toLowerCase() });
    }

    @ArgMethod
    static renameUname(uid: number, expectedUsername: string, uname: string) {
        return renameUsernameRecord(coll, deleteUserCache, { uid, expectedUsername, username: uname });
    }

    @ArgMethod
    static setEmail(uid: number, mail: string) {
        assertNotReservedVirtualEmail(mail);
        return UserModel.setById(uid, { mail, mailLower: handleMailLower(mail) });
    }

    @ArgMethod
    static async setPassword(uid: number, password: string): Promise<Udoc> {
        const salt = randomstring();
        const res = await coll.findOneAndUpdate(
            { _id: uid, isVirtual: { $ne: true } },
            { $set: { salt, hash: await pwhash(password, salt), hashType: 'hydro' } },
            { returnDocument: 'after' },
        );
        if (!res) {
            const existing = await coll.findOne({ _id: uid }, { projection: { isVirtual: 1 } });
            if (existing?.isVirtual === true) {
                throw new ForbiddenError(localizedErrorText`虚拟账号不支持设置密码`);
            }
        }
        deleteUserCache(res);
        return res;
    }

    @ArgMethod
    static async inc(_id: number | number[], field: string, n: number = 1) {
        const ids = (Array.isArray(_id) ? Array.from(new Set(_id)) : [_id]).filter((i) => i >= -999);
        if (!ids.length) return null;
        const udocs = await coll.find({ _id: { $in: ids } }).toArray();
        if (udocs.length !== ids.length) throw new UserNotFoundError(_id);
        await coll.updateMany({ _id: { $in: ids } }, { $inc: { [field]: n } });
        deleteUserCache(udocs);
        return udocs;
    }

    @ArgMethod
    static async create(
        mail: string,
        uname: string,
        password: string,
        uid?: number,
        regip: string = '127.0.0.1',
        priv: number = system.get('default.priv'),
        temporary?: {
            tempStudentIdInput: string;
            tempRealNameInput: string;
            tempMachineId: string;
            tempContestId: string;
            tempApprovalId?: string;
            tempApprovedBy: number;
            displayName: string;
        },
    ) {
        assertNotReservedVirtualEmail(mail);
        let autoAlloc = false;
        if (typeof uid !== 'number') {
            const [udoc] = await coll.find({}).sort({ _id: -1 }).limit(1).toArray();
            uid = Math.max((udoc?._id || 0) + 1, 2);
            autoAlloc = true;
        }
        const salt = randomstring();
        while (true) {
            try {
                await coll.insertOne({
                    _id: uid,
                    mail,
                    mailLower: handleMailLower(mail),
                    uname,
                    unameLower: uname.trim().toLowerCase(),

                    hash: await pwhash(password.toString(), salt),
                    salt,
                    hashType: 'hydro',
                    regat: new Date(),
                    ip: [regip],
                    loginat: new Date(),
                    loginip: regip,
                    priv,
                    avatar: `gravatar:${mail}`,
                    // Keep the approval binding if joining the domain or loading the user fails.
                    ...(temporary && {
                        isTemporary: true,
                        ...pick(temporary, [
                            'tempStudentIdInput', 'tempRealNameInput', 'tempMachineId', 'tempContestId',
                            'tempApprovalId', 'tempApprovedBy', 'displayName',
                        ]),
                    }),
                });

                await domain.collUser.updateOne({ uid, domainId: 'system' }, { $set: { join: true } }, { upsert: true });
                // make sure user is immediately available after creation
                // give some time for database to sync in replicas
                for (let i = 1; i <= 10; i++) {
                    const udoc = await UserModel.getById('system', uid);
                    if (udoc) break;
                    await sleep(500);
                }
                return uid;
            } catch (e) {
                if (e?.code === 11000) {
                    // Duplicate Key Error
                    if (autoAlloc && JSON.stringify(e.keyPattern) === '{"_id":1}') {
                        uid++;
                        continue;
                    }
                    throw new UserAlreadyExistError(uniq(Object.values(e?.keyValue || {})).join(', ') || uname);
                }
                throw e;
            }
        }
    }

    @ArgMethod
    static async ensureVuser(uname: string) {
        const [[min], current] = await Promise.all([
            collV.find({}).sort({ _id: 1 }).limit(1).toArray(),
            collV.findOne({ unameLower: uname.toLowerCase() }),
        ]);
        if (current) return current._id;
        const uid = min?._id ? min._id - 1 : -1000;
        await collV.insertOne({
            _id: uid,
            mail: `${-uid}@vuser.local`,
            mailLower: `${-uid}@vuser.local`,
            uname,
            unameLower: uname.trim().toLowerCase(),
            hash: '',
            salt: '',
            hashType: 'hydro',
            regat: new Date(),
            ip: ['127.0.0.1'],
            loginat: new Date(),
            loginip: '127.0.0.1',
            priv: 0,
        });
        return uid;
    }

    static getMulti(params: Filter<Udoc> = {}, projection?: (keyof Udoc)[]) {
        return projection ? coll.find(params).project<Udoc>(buildProjection(projection)) : coll.find(params);
    }

    static async getListForRender(domainId: string, uids: number[], showPrivateInfo: boolean, extraFields?: string[]): Promise<BaseUserDict>;
    static async getListForRender(domainId: string, uids: number[], extraFields?: string[]): Promise<BaseUserDict>;
    static async getListForRender(domainId: string, uids: number[], arg?: string[] | boolean, extraFields?: string[]) {
        if (!uids.length) return {} as BaseUserDict;
        const uniqueUids = Array.from(new Set(uids));
        const regularUids = uniqueUids.filter((uid) => uid > -1000);
        const virtualUids = uniqueUids.filter((uid) => uid <= -1000);
        const _extraFields = Array.isArray(arg) ? arg : Array.isArray(extraFields) ? extraFields : [];
        const showPrivateInfo = arg === true;
        const includeDisplayName = showPrivateInfo || _extraFields.includes('displayName');
        const privateOnlyFields = new Set(['phone', 'mail', 'studentId', 'school']);
        const baseFields = regularUids.length
            ? (await UserModel.getById('system', 0)).getFields(showPrivateInfo ? 'private' : 'public')
            : [];
        const fields = regularUids.length
            ? Array.from(
                  new Set(
                      showPrivateInfo
                          ? [...baseFields, ..._extraFields]
                          : [...baseFields, ..._extraFields].filter((f) => !privateOnlyFields.has(f)),
                  ),
              )
            : [];
        const domainUserFields = showPrivateInfo ? fields.concat('uid') : includeDisplayName ? ['uid', 'displayName'] : [];
        const [udocs, vudocs, dudocs] = await Promise.all([
            regularUids.length ? UserModel.getMulti({ _id: { $in: regularUids } }, fields).toArray() : Promise.resolve([]),
            virtualUids.length ? collV.find({ _id: { $in: virtualUids } }).toArray() : Promise.resolve([]),
            domainUserFields.length && regularUids.length
                ? domain
                      .getDomainUserMulti(domainId, regularUids)
                      .project(buildProjection(domainUserFields))
                      .toArray()
                : Promise.resolve([]),
        ]);
        const udict = {};
        for (const udoc of udocs) udict[udoc._id] = udoc;
        for (const udoc of vudocs) udict[udoc._id] = udoc;
        if (showPrivateInfo) {
            for (const dudoc of dudocs) {
                if (udict[dudoc.uid]) Object.assign(udict[dudoc.uid], omit(dudoc, ['_id', 'uid']));
            }
        } else if (includeDisplayName) {
            for (const dudoc of dudocs) {
                if (udict[dudoc.uid] && dudoc.displayName !== undefined) udict[dudoc.uid].displayName = dudoc.displayName;
            }
        }
        for (const uid of uniqueUids) udict[uid] ||= { ...UserModel.defaultUser };
        for (const key in udict) {
            if (showPrivateInfo) {
                udict[key].school ||= '';
                udict[key].studentId ||= '';
                udict[key].avatar ||= `gravatar:${udict[key].mail}`;
            } else {
                delete udict[key].phone;
                delete udict[key].mail;
                delete udict[key].studentId;
                delete udict[key].school;
                udict[key].avatar ||= '';
            }
            udict[key].displayName ||= udict[key].uname;
        }
        return udict as BaseUserDict;
    }

    @ArgMethod
    static async getPrefixList(domainId: string, prefix: string, limit: number = 50) {
        const $regex = `^${escapeRegExp(prefix.toLowerCase())}`;
        const [udocs, dudocs] = await Promise.all([
            coll.find({ unameLower: { $regex }, isVirtual: { $ne: true } }).limit(limit).project({ _id: 1 }).toArray(),
            domain.getMultiUserInDomain(domainId, { displayName: { $regex } }).limit(limit).project({ uid: 1 }).toArray(),
        ]);
        const uids = uniq([...udocs.map(({ _id }) => _id), ...dudocs.map(({ uid }) => uid)]);
        const loaded = await loadUsersByIds(domainId, uids);
        return uids
            .map((_id) => loaded.get(_id) ?? null)
            .filter((candidate) => candidate && !candidate.isVirtual && candidate._udoc?.isVirtual !== true);
    }

    @ArgMethod
    static async setPriv(uid: number, priv: number): Promise<Udoc> {
        if (priv !== PRIV.PRIV_NONE) {
            const existing = await coll.findOne({ _id: uid }, { projection: { isVirtual: 1 } });
            if (existing?.isVirtual === true) {
                throw new ForbiddenError(localizedErrorText`虚拟账号不可授予站点权限`);
            }
        }
        const res = await coll.findOneAndUpdate({ _id: uid }, { $set: { priv } }, { returnDocument: 'after' });
        deleteUserCache(res);
        return res;
    }

    @ArgMethod
    static async setSuperAdmin(uid: number) {
        return await UserModel.setPriv(uid, PRIV.PRIV_ALL);
    }

    @ArgMethod
    static async setJudge(uid: number) {
        return await UserModel.setPriv(
            uid,
            PRIV.PRIV_USER_PROFILE | PRIV.PRIV_JUDGE | PRIV.PRIV_VIEW_ALL_DOMAIN | PRIV.PRIV_READ_PROBLEM_DATA | PRIV.PRIV_UNLIMITED_ACCESS,
        );
    }

    @ArgMethod
    static ban(uid: number, reason = '') {
        return Promise.all([UserModel.setById(uid, { priv: PRIV.PRIV_NONE, banReason: reason }), token.delByUid(uid)]);
    }

    static async listGroup(domainId: string, uid?: number, names?: string[], search?: string, limit?: number) {
        const filter: Filter<GDoc> = { domainId };
        if (typeof uid === 'number') filter.uids = uid;
        const $and: Filter<GDoc>[] = [];
        if (names?.length) $and.push({ name: { $in: names } });
        if (search) $and.push({ name: { $regex: escapeRegExp(search), $options: 'i' } });
        if ($and.length) filter.$and = $and;
        let cursor = collGroup.find(filter);
        if (limit) cursor = cursor.limit(limit);
        const groups = await cursor.toArray();
        if (uid) {
            groups.push({
                _id: new ObjectId(),
                domainId,
                uids: [uid],
                name: uid.toString(),
            });
        }
        return groups;
    }

    static async delGroup(domainId: string, name: string) {
        const res = await collGroup.deleteOne({ domainId, name });
        deleteUserCache(domainId);
        return res;
    }

    static async updateGroup(domainId: string, name: string, uids: number[]) {
        const positiveUids = [...new Set(uids)].filter((id) => Number.isSafeInteger(id) && id > 0);
        if (positiveUids.length && typeof coll?.findOne === 'function') {
            const virtual = await coll.findOne({ _id: { $in: positiveUids }, isVirtual: true }, { projection: { _id: 1 } });
            if (virtual) {
                throw new ForbiddenError(localizedErrorText`虚拟账号不可加入用户组`);
            }
        }
        const res = await collGroup.updateOne({ domainId, name }, { $set: { uids } }, { upsert: true });
        deleteUserCache(domainId);
        return res;
    }

    static async addUserToGroup(domainId: string, name: string, uid: number) {
        if (Number.isSafeInteger(uid) && uid > 0 && typeof coll?.findOne === 'function') {
            const virtual = await coll.findOne({ _id: uid, isVirtual: true }, { projection: { _id: 1 } });
            if (virtual) {
                throw new ForbiddenError(localizedErrorText`虚拟账号不可加入用户组`);
            }
        }
        const res = await collGroup.updateOne({ domainId, name }, { $addToSet: { uids: uid } });
        if (res.matchedCount === 0) throw new ValidationError('group');
        if (res.modifiedCount > 0) {
            const cachedUdoc = cache.get(`id/${uid}/${domainId}`)?._udoc;
            const udoc =
                cachedUdoc ||
                (await (uid < -999 ? collV : coll).findOne(
                    { _id: uid },
                    { projection: { _id: 1, uname: 1, mail: 1, unameLower: 1, mailLower: 1 } },
                ));
            deleteUserCache(udoc || domainId);
        }
        return res;
    }
}

export async function apply() {
    await Promise.all([
        db.ensureIndexes(
            coll,
            { key: { unameLower: 1 }, name: 'uname', unique: true },
            { key: { mailLower: 1 }, name: 'mail', unique: true },
            {
                key: { loginip: 1, _id: 1 },
                name: 'loginip',
                partialFilterExpression: { loginip: { $gt: '' } },
            },
            {
                key: { tempStudentIdInput: 1, tempRealNameInput: 1 },
                name: 'tempStudentLookup',
                partialFilterExpression: { isTemporary: true },
            },
            {
                key: { studentId: 1, realName: 1 },
                name: 'studentIdentityLookup',
                partialFilterExpression: { studentId: { $type: 'string' }, realName: { $type: 'string' } },
            },
            {
                key: { isVirtual: 1, unameLower: 1, _id: 1 },
                name: 'virtualAccountLookup',
                partialFilterExpression: { isVirtual: true },
            },
        ),
        db.ensureIndexes(collV, { key: { unameLower: 1 }, name: 'uname', unique: true }, { key: { mailLower: 1 }, name: 'mail', unique: true }),
        db.ensureIndexes(collGroup, { key: { domainId: 1, name: 1 }, name: 'name', unique: true }, { key: { domainId: 1, uids: 1 }, name: 'uid' }),
    ]);
}
export default UserModel;
global.Hydro.model.user = UserModel;
