import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERM, PRIV, PRIV_DESCRIPTIONS } from '@hydrooj/common/permission';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { shouldForceBindSubject } from '../../krypton-userbind/src/force-bind';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

type StoredUser = Record<string, any> & { _id: number; uname: string; unameLower: string; mail: string; mailLower: string; priv: number };

const storedUsers = new Map<number, StoredUser>();
const storedDomainUsers: Array<Record<string, any>> = [];
const storedProblems: Array<Record<string, any>> = [];
const storedTokens = new Map<string, Record<string, any>>();
const storedAuthTokens = new Map<string, Record<string, any>>();
const oplogRows: Record<string, unknown>[] = [];
const indexCalls: Array<{ spec: unknown; options: unknown }> = [];
const deletedCacheTargets: unknown[] = [];
const sentMessages: Array<{ from: number; to: number; content: string }> = [];
let forceNextPrimaryIdCollision = false;
let mindmapSummariesByUid: Record<number, Array<{ id: string; title: string; description?: string; order?: number; updatedAt?: string }>> | null =
    null;

function getFieldValue(doc: Record<string, any>, key: string): unknown {
    if (!key.includes('.')) return doc[key];
    let cur: any = doc;
    for (const part of key.split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        if (Array.isArray(cur)) {
            return cur.map((item) => (item && typeof item === 'object' ? item[part] : undefined));
        }
        cur = cur[part];
    }
    return cur;
}

function compareComparable(actual: unknown, expected: unknown): number | null {
    if (actual instanceof Date && expected instanceof Date) return actual.getTime() - expected.getTime();
    if (typeof actual === 'number' && typeof expected === 'number') return actual - expected;
    return null;
}

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$and' && Array.isArray(expected)) {
            if (!expected.every((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        if (key === '$or' && Array.isArray(expected)) {
            if (!expected.some((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        const actual = getFieldValue(doc, key);
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
            continue;
        }
        if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
            const expr = expected as Record<string, any>;
            if ('$in' in expr && Array.isArray(expr.$in)) {
                const hit = Array.isArray(actual)
                    ? actual.some((item) =>
                          expr.$in.some((candidate) => (candidate instanceof ObjectId && item instanceof ObjectId ? item.equals(candidate) : item === candidate)),
                      )
                    : expr.$in.some((candidate) => (candidate instanceof ObjectId && actual instanceof ObjectId ? actual.equals(candidate) : actual === candidate));
                if (!hit) return false;
            }
            if ('$nin' in expr && Array.isArray(expr.$nin)) {
                const hit = Array.isArray(actual)
                    ? actual.some((item) =>
                          expr.$nin.some((candidate) => (candidate instanceof ObjectId && item instanceof ObjectId ? item.equals(candidate) : item === candidate)),
                      )
                    : expr.$nin.some((candidate) => (candidate instanceof ObjectId && actual instanceof ObjectId ? actual.equals(candidate) : actual === candidate));
                if (hit) return false;
            }
            if ('$ne' in expr) {
                const candidate = expr.$ne;
                const same = Array.isArray(actual)
                    ? actual.some((item) => (candidate instanceof ObjectId && item instanceof ObjectId ? item.equals(candidate) : item === candidate))
                    : candidate instanceof ObjectId && actual instanceof ObjectId
                      ? actual.equals(candidate)
                      : actual === candidate;
                if (same) return false;
            }
            if ('$gt' in expr) {
                const cmp = compareComparable(actual, expr.$gt);
                if (cmp === null || cmp <= 0) return false;
            }
            if ('$gte' in expr) {
                const cmp = compareComparable(actual, expr.$gte);
                if (cmp === null || cmp < 0) return false;
            }
            if ('$lte' in expr) {
                const cmp = compareComparable(actual, expr.$lte);
                if (cmp === null || cmp > 0) return false;
            }
            if ('$exists' in expr) {
                if (Boolean(expr.$exists) !== (actual !== undefined)) return false;
            }
            if ('$type' in expr) {
                if (expr.$type === 'date' && !(actual instanceof Date)) return false;
                if (expr.$type === 'string' && typeof actual !== 'string') return false;
            }
            if ('$regex' in expr) {
                const re = expr.$regex instanceof RegExp ? expr.$regex : new RegExp(String(expr.$regex), expr.$options || '');
                if (typeof actual !== 'string' || !re.test(actual)) return false;
            }
            continue;
        }
        if (expected === null) {
            if (actual !== null && actual !== undefined) return false;
            continue;
        }
        if (Array.isArray(actual)) {
            if (!actual.includes(expected)) return false;
            continue;
        }
        if (actual !== expected) return false;
    }
    return true;
}

function makeCursor<T extends Record<string, any>>(rows: T[]) {
    const items = rows.map((row) => ({ ...row }));
    let limitCount: number | null = null;
    let skipCount = 0;
    const cursor: any = {
        sort(spec: Record<string, number>) {
            const entries = Object.entries(spec);
            items.sort((left, right) => {
                for (const [field, dir] of entries) {
                    const a = left[field];
                    const b = right[field];
                    if (a === b) continue;
                    if (typeof a === 'number' && typeof b === 'number') return (a - b) * dir;
                    if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b) * dir;
                    if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : -1) * dir;
                }
                return 0;
            });
            return cursor;
        },
        project() {
            return cursor;
        },
        skip(n: number) {
            skipCount = n;
            return cursor;
        },
        limit(n: number) {
            limitCount = n;
            return cursor;
        },
        async toArray() {
            const sliced = items.slice(skipCount, limitCount === null ? undefined : skipCount + limitCount);
            return sliced.map((row) => ({ ...row }));
        },
    };
    return cursor;
}

const fakeUserColl = {
    createIndex: async (spec: unknown, options?: unknown) => {
        indexCalls.push({ spec, options });
        return 'ok';
    },
    findOne: async (filter: Record<string, any>) => {
        for (const row of storedUsers.values()) {
            if (matchesFilter(row, filter)) return { ...row };
        }
        return null;
    },
    find: (filter: Record<string, any> = {}) => {
        const rows = [...storedUsers.values()].filter((row) => matchesFilter(row, filter));
        return makeCursor(rows);
    },
    countDocuments: async (filter: Record<string, any> = {}) => {
        return [...storedUsers.values()].filter((row) => matchesFilter(row, filter)).length;
    },
    updateOne: async (filter: Record<string, any>, update: { $set?: Record<string, any>; $addToSet?: Record<string, any> }) => {
        for (const [uid, row] of storedUsers.entries()) {
            if (!matchesFilter(row, filter)) continue;
            const next = { ...row };
            if (update.$set) Object.assign(next, update.$set);
            storedUsers.set(uid, next);
            return { matchedCount: 1, modifiedCount: 1 };
        }
        return { matchedCount: 0, modifiedCount: 0 };
    },
    insertOne: async (doc: StoredUser) => {
        if (forceNextPrimaryIdCollision) {
            forceNextPrimaryIdCollision = false;
            const err = new Error('E11000 duplicate key error on _id') as Error & { code: number; keyPattern: Record<string, number> };
            err.code = 11000;
            err.keyPattern = { _id: 1 };
            throw err;
        }
        if (storedUsers.has(doc._id)) {
            const err = new Error('E11000 duplicate key error on _id') as Error & { code: number; keyPattern: Record<string, number> };
            err.code = 11000;
            err.keyPattern = { _id: 1 };
            throw err;
        }
        for (const existing of storedUsers.values()) {
            if (existing.unameLower === doc.unameLower) {
                const err = new Error('E11000 duplicate key error on unameLower') as Error & { code: number; keyPattern: Record<string, number> };
                err.code = 11000;
                err.keyPattern = { unameLower: 1 };
                throw err;
            }
            if (existing.mailLower === doc.mailLower) {
                const err = new Error('E11000 duplicate key error on mailLower') as Error & { code: number; keyPattern: Record<string, number> };
                err.code = 11000;
                err.keyPattern = { mailLower: 1 };
                throw err;
            }
        }
        storedUsers.set(doc._id, { ...doc });
        return { insertedId: doc._id };
    },
    findOneAndUpdate: async (
        filter: Record<string, any>,
        update: { $set?: Record<string, any>; $unset?: Record<string, any>; $inc?: Record<string, number> },
    ) => {
        for (const [uid, row] of storedUsers.entries()) {
            if (!matchesFilter(row, filter)) continue;
            const next = { ...row };
            if (update.$set) Object.assign(next, update.$set);
            if (update.$unset) {
                for (const key of Object.keys(update.$unset)) delete next[key];
            }
            if (update.$inc) {
                for (const [field, delta] of Object.entries(update.$inc)) {
                    next[field] = Number(next[field] || 0) + delta;
                }
            }
            for (const [otherUid, otherRow] of storedUsers.entries()) {
                if (otherUid !== uid && otherRow.unameLower === next.unameLower) {
                    const err = new Error('E11000 duplicate key error on unameLower') as Error & { code: number; keyPattern: Record<string, number> };
                    err.code = 11000;
                    err.keyPattern = { unameLower: 1 };
                    throw err;
                }
            }
            storedUsers.set(uid, next);
            return { ...next };
        }
        return null;
    },
};

const fakeAuthTokenColl = {
    findOne: async (filter: Record<string, any>) => {
        for (const row of storedAuthTokens.values()) {
            if (matchesFilter(row, filter)) return { ...row };
        }
        return null;
    },
    updateOne: async () => ({ matchedCount: 1 }),
};

const fakeDomainUserColl = {
    find: (filter: Record<string, any> = {}) => makeCursor(storedDomainUsers.filter((row) => matchesFilter(row, filter))),
    findOne: async (filter: Record<string, any>) => storedDomainUsers.find((row) => matchesFilter(row, filter)) || null,
    countDocuments: async (filter: Record<string, any> = {}) => storedDomainUsers.filter((row) => matchesFilter(row, filter)).length,
    updateOne: async () => ({ matchedCount: 1 }),
};

function makeActor(
    uid: number,
    opts: {
        admin?: boolean;
        guest?: boolean;
        priv?: number;
        perm?: bigint;
        isVirtual?: boolean;
        aclLoaded?: boolean;
        aclDomainId?: string;
        fencedPids?: number[];
    } = {},
) {
    const priv =
        opts.priv ?? (opts.guest ? 0 : opts.admin ? PRIV.PRIV_USER_PROFILE | PRIV.PRIV_EDIT_SYSTEM : PRIV.PRIV_USER_PROFILE);
    const perm = opts.perm ?? (opts.guest ? PERM.PERM_VIEW | PERM.PERM_VIEW_PROBLEM : PERM.PERM_DEFAULT);
    const aclLoaded = opts.aclLoaded ?? true;
    const aclDomainId = opts.aclDomainId ?? 'system';
    return {
        _id: uid,
        uname: `actor_${uid}`,
        priv,
        perm,
        role: opts.guest ? 'guest' : opts.admin ? 'root' : 'default',
        isVirtual: opts.isVirtual === true,
        _udoc: { _id: uid, priv, isVirtual: opts.isVirtual === true },
        _problemAclLoaded: aclLoaded,
        _pidNamespaceAclLoaded: aclLoaded,
        _problemAclDomainId: aclDomainId,
        _pidNamespaceAclDomainId: aclDomainId,
        _aclFencedPids: new Set<number>(opts.fencedPids || []),
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _dataContributionPids: new Set<number>(),
        _tagContributionPids: new Set<number>(),
        _pidNamespaceManagerIds: new Set<string>(),
        _pidNamespaceEditAllIds: new Set<string>(),
        _ownsLegacyProblems: false,
        hasPriv: (...privs: number[]) => privs.some((p) => (priv & p) === p),
        hasPerm: (...perms: bigint[]) => perms.some((p) => (perm & p) === p),
        checkPassword: async () => undefined,
    };
}

function hydrateUserFromStore(doc: StoredUser) {
    return {
        _id: doc._id,
        _udoc: { ...doc },
        _dudoc: { domainId: 'system', uid: doc._id, role: doc.priv & PRIV.PRIV_USER_PROFILE ? 'default' : 'guest' },
        uname: doc.uname,
        mail: doc.mail,
        priv: doc.priv,
        regat: doc.regat,
        loginat: doc.loginat,
        avatar: doc.avatar || '',
        bio: doc.bio || '',
        tfa: !!doc.tfa,
        authn: !!doc.authenticators?.length,
        _authenticators: doc.authenticators || [],
        isVirtual: doc.isVirtual === true,
        virtualDisabledAt: doc.virtualDisabledAt instanceof Date ? doc.virtualDisabledAt : null,
        role: doc.priv & PRIV.PRIV_USER_PROFILE ? 'default' : 'guest',
        perm: doc.priv & PRIV.PRIV_USER_PROFILE ? PERM.PERM_DEFAULT : 0n,
        hasPriv: (...privs: number[]) => privs.some((p) => (doc.priv & p) === p),
        hasPerm: (...perms: bigint[]) => perms.some((p) => ((doc.priv & PRIV.PRIV_USER_PROFILE ? PERM.PERM_DEFAULT : 0n) & p) === p),
        checkPassword: async () => {
            if (doc.isVirtual === true) {
                const { LoginError } = requireFromTest('../src/error');
                throw new LoginError(doc.uname);
            }
        },
        async private() {
            return this;
        },
        serialize() {
            return { _id: this._id, uname: this.uname, mail: this.mail, role: this.role };
        },
    };
}

const savedHydro = (global as any).Hydro;
const savedCache = new Map<string, NodeModule | undefined>();

function stubModule(resolvedPath: string, exportsValue: unknown) {
    if (!savedCache.has(resolvedPath)) savedCache.set(resolvedPath, requireFromTest.cache[resolvedPath]);
    requireFromTest.cache[resolvedPath] = {
        id: resolvedPath,
        filename: resolvedPath,
        loaded: true,
        exports: exportsValue,
    } as NodeModule;
}

(global as any).Hydro = {
    ...(savedHydro || {}),
    ui: { nodes: {}, ...(savedHydro?.ui || {}) },
    model: {
        ...(savedHydro?.model || {}),
        system: {
            get: (key: string) => (key === 'avatar.gravatar_url' ? 'https://gravatar.example/' : ''),
        },
        user: {
            _deleteUserCache: (target: unknown) => {
                deletedCacheTargets.push(target);
            },
        },
        rp: {},
    },
    module: {
        ...(savedHydro?.module || {}),
        hash: {
            hydro: (pw: string, salt: string) => `hydro:${salt}:${pw}`,
        },
    },
};

stubModule(requireFromTest.resolve('../src/service/db'), {
    __esModule: true,
    default: {
        collection: (name: string) => {
            if (name === 'user') return fakeUserColl;
            if (name === 'domain.user') return fakeDomainUserColl;
            if (name === 'authtoken.tokens') return fakeAuthTokenColl;
            if (name === 'userbind.students') return { distinct: async () => [], find: () => makeCursor([]) };
            return { find: () => makeCursor([]), findOne: async () => null, countDocuments: async () => 0, updateOne: async () => ({ matchedCount: 1 }) };
        },
        ensureIndexes: async (_coll: unknown, ...defs: Array<{ key: unknown; name?: string; partialFilterExpression?: unknown }>) => {
            for (const def of defs) indexCalls.push({ spec: def.key, options: def });
        },
    },
});
stubModule(requireFromTest.resolve('../src/model/oplog'), {
    __esModule: true,
    coll: {
        find: (filter: Record<string, any> = {}) => makeCursor(oplogRows.filter((row) => matchesFilter(row, filter))),
        updateOne: async () => ({ matchedCount: 1 }),
    },
    add: async (row: Record<string, unknown>) => {
        oplogRows.push({ ...row });
        return new ObjectId();
    },
    log: async (_h: unknown, type: string, args: Record<string, unknown>) => {
        oplogRows.push({ type, ...args });
        return new ObjectId();
    },
});
stubModule(requireFromTest.resolve('../src/service/server'), {
    __esModule: true,
    Handler: class FakeHandler {
        domain: any = { _id: 'system' };
        args: any = { domainId: 'system' };
        user: any = makeActor(2, { admin: true });
        session: any = {};
        request: any = { body: {}, query: {}, headers: {}, ip: '127.0.0.1', path: '/' };
        response: any = { body: {}, addHeader: () => undefined };
        context: any = { HydroContext: {} };
        UiContext: any = {};
        ctx: any = {
            setting: { get: () => 20 },
            serial: async () => undefined,
            oauth: {
                providers: {},
                coll: { find: () => makeCursor([]), distinct: async () => [] },
                get: async () => null,
                set: async () => undefined,
                list: async () => [],
            },
        };

        checkPriv(priv: number) {
            if (!this.user?.hasPriv?.(priv)) {
                const { PrivilegeError } = requireFromTest('../src/error');
                throw new PrivilegeError(priv);
            }
        }

        checkPerm(perm: bigint) {
            if (!this.user?.hasPerm?.(perm)) {
                const { PermissionError } = requireFromTest('../src/error');
                throw new PermissionError(perm);
            }
        }

        async limitRate() {
            await Promise.resolve();
        }

        url(name: string, ...kwargsList: Record<string, any>[]) {
            const query = new URLSearchParams();
            for (const kwargs of kwargsList) {
                for (const [key, value] of Object.entries((kwargs?.query as Record<string, unknown>) || {})) {
                    if (value !== undefined) query.set(key, String(value));
                }
            }
            const qs = query.toString();
            return qs ? `/${name}?${qs}` : `/${name}`;
        }

        back(body?: any) {
            if (body) this.response.body = body;
        }

        collectUser() {
            return undefined;
        }
    },
    param: () => () => undefined,
    post: () => () => undefined,
    query: () => () => undefined,
    requireSudo: () => undefined,
    Query: (_schema: unknown, fn: unknown) => fn,
    Mutation: (_schema: unknown, fn: unknown) => fn,
    Types: {
        String: ['String', (v: unknown) => typeof v === 'string'],
        Boolean: ['Boolean', (v: unknown) => typeof v === 'boolean'],
        PositiveInt: ['PositiveInt', (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0],
        Int: ['Int', (v: unknown) => Number.isSafeInteger(v)],
        NumericArray: ['NumericArray', () => true],
        Name: ['Name', () => true],
        ObjectId: ['ObjectId', () => true],
        Username: ['Username', (v: unknown) => typeof v === 'string' && v.length > 0],
        Email: ['Email', (v: unknown) => typeof v === 'string' && v.includes('@')],
        Password: ['Password', (v: unknown) => typeof v === 'string' && v.length >= 6],
        AnyOf: () => ['AnyOf', () => true],
        Key: ['Key', () => true],
        Content: ['Content', () => true],
        ArrayOf: () => ['ArrayOf', () => true],
        Range: () => ['Range', () => true],
        Role: ['Role', () => true],
        DomainId: ['DomainId', () => true],
        Set: () => ['Set', () => true],
    },
});

const fakeUserModelBridge = {
    coll: fakeUserColl,
    collGroup: { find: () => makeCursor([]), findOne: async () => null },
    getById: async (_domainId: string, uid: number) => {
        const doc = storedUsers.get(uid);
        return doc ? hydrateUserFromStore(doc) : null;
    },
    getByUname: async (_domainId: string, uname: string) => {
        const key = uname.trim().toLowerCase();
        for (const doc of storedUsers.values()) {
            if (doc.unameLower === key) return hydrateUserFromStore(doc);
        }
        return null;
    },
    getByEmail: async (_domainId: string, mail: string) => {
        const key = mail.trim().toLowerCase();
        for (const doc of storedUsers.values()) {
            if (doc.mailLower === key) return hydrateUserFromStore(doc);
        }
        return null;
    },
    getList: async (_domainId: string, uids: number[]) => {
        const out: Record<number, any> = {};
        for (const uid of uids) {
            const doc = storedUsers.get(uid);
            out[uid] = doc ? hydrateUserFromStore(doc) : hydrateUserFromStore({ _id: 0, uname: 'Guest', unameLower: 'guest', mail: '', mailLower: '', priv: 0 });
        }
        return out;
    },
    getMulti: (filter: Record<string, any> = {}) => fakeUserColl.find(filter),
    getPrefixList: async (_domainId: string, prefix: string) => {
        const needle = prefix.toLowerCase();
        return [...storedUsers.values()]
            .filter((doc) => doc.unameLower.startsWith(needle) && doc.isVirtual !== true)
            .map(hydrateUserFromStore);
    },
    setById: async (uid: number, $set?: Record<string, any>) => {
        const doc = storedUsers.get(uid);
        if (!doc) return null;
        if ($set) Object.assign(doc, $set);
        return doc;
    },
    setPassword: async (uid: number) => {
        const doc = storedUsers.get(uid);
        if (doc?.isVirtual === true) {
            const { ForbiddenError } = requireFromTest('../src/error');
            throw new ForbiddenError('virtual');
        }
        return doc || null;
    },
    setPriv: async (uid: number, priv: number) => {
        const doc = storedUsers.get(uid);
        if (doc?.isVirtual === true && priv !== 0) {
            const { ForbiddenError } = requireFromTest('../src/error');
            throw new ForbiddenError('virtual');
        }
        if (doc) doc.priv = priv;
        return doc || null;
    },
    _deleteUserCache: (target: unknown) => {
        deletedCacheTargets.push(target);
    },
};

after(() => {
    for (const [key, previous] of savedCache.entries()) {
        if (previous) requireFromTest.cache[key] = previous;
        else delete requireFromTest.cache[key];
    }
    if (savedHydro === undefined) delete (global as any).Hydro;
    else (global as any).Hydro = savedHydro;
});

function seedRegularUsers() {
    const now = new Date('2026-12-01T00:00:00.000Z');
    storedUsers.set(0, {
        _id: 0,
        uname: 'Guest',
        unameLower: 'guest',
        mail: 'guest@local',
        mailLower: 'guest@local',
        priv: PRIV.PRIV_REGISTER_USER,
        regat: now,
        loginat: now,
        ip: [],
        loginip: '',
    });
    storedUsers.set(2, {
        _id: 2,
        uname: 'root',
        unameLower: 'root',
        mail: 'root@local',
        mailLower: 'root@local',
        priv: PRIV.PRIV_ALL,
        regat: now,
        loginat: now,
        ip: [],
        loginip: '',
    });
    storedUsers.set(10, {
        _id: 10,
        uname: 'alice',
        unameLower: 'alice',
        mail: 'alice@example.com',
        mailLower: 'alice@example.com',
        priv: PRIV.PRIV_DEFAULT,
        regat: now,
        loginat: now,
        ip: ['127.0.0.1'],
        loginip: '127.0.0.1',
    });
}

describe('Wave 1: PRIV_MANAGE_PUBLIC_MINDMAP + non-login virtual accounts', () => {
    beforeEach(() => {
        storedUsers.clear();
        storedDomainUsers.length = 0;
        storedProblems.length = 0;
        storedTokens.clear();
        storedAuthTokens.clear();
        oplogRows.length = 0;
        indexCalls.length = 0;
        deletedCacheTargets.length = 0;
        sentMessages.length = 0;
        forceNextPrimaryIdCollision = false;
        mindmapSummariesByUid = null;
        seedRegularUsers();
        (global as any).Hydro.model.user = fakeUserModelBridge;
        delete (global as any).Hydro.model.mindmap;
    });

    it('defines PRIV_MANAGE_PUBLIC_MINDMAP = 1 << 26 cleanly without colliding with other PRIV bits', () => {
        expect(PRIV.PRIV_MANAGE_PUBLIC_MINDMAP).to.equal(1 << 26);
        expect(PRIV.PRIV_MANAGE_PUBLIC_MINDMAP).to.be.greaterThan(0);
        expect((PRIV.PRIV_DEFAULT & PRIV.PRIV_MANAGE_PUBLIC_MINDMAP) === 0).to.equal(true);
        const bitEntries = Object.entries(PRIV).filter(
            ([key, val]) => typeof val === 'number' && val > 0 && !['PRIV_DEFAULT', 'PRIV_NEVER'].includes(key),
        );
        const sameValueKeys = bitEntries.filter(([, val]) => val === PRIV.PRIV_MANAGE_PUBLIC_MINDMAP).map(([key]) => key);
        expect(sameValueKeys).to.deep.equal(['PRIV_MANAGE_PUBLIC_MINDMAP']);
        expect(PRIV_DESCRIPTIONS.PRIV_MANAGE_PUBLIC_MINDMAP?.zh).to.be.a('string');
        expect(PRIV_DESCRIPTIONS.PRIV_MANAGE_PUBLIC_MINDMAP?.zh.length).to.be.greaterThan(0);
        expect(PRIV_DESCRIPTIONS.PRIV_MANAGE_PUBLIC_MINDMAP?.en).to.be.a('string');
        expect(PRIV_DESCRIPTIONS.PRIV_MANAGE_PUBLIC_MINDMAP?.en.length).to.be.greaterThan(0);
    });

    it('creates, updates, toggles virtual accounts in user collection with real UIDs, CAS, cache eviction, and oplog audit', async () => {
        const mod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        await mod.apply();
        expect(indexCalls.some((entry) => JSON.stringify(entry.spec).includes('isVirtual'))).to.equal(true);
        expect((global as any).Hydro.model.virtualAccount).to.equal(mod.virtualAccountModel);

        const admin = makeActor(2, { admin: true });
        const teacher = makeActor(10);

        // Non-admin cannot create
        let createDenied: Error | null = null;
        try {
            await mod.createVirtualAccount({ domainId: 'system', actor: teacher, uname: '算法课程组' });
        } catch (err) {
            createDenied = err as Error;
        }
        expect(createDenied?.name).to.equal('PrivilegeError');

        // Primary ID collision retry allocates next real UID
        forceNextPrimaryIdCollision = true;
        const created = await mod.createVirtualAccount({
            domainId: 'system',
            actor: admin,
            uname: '  算法课程组  ',
            bio: '  负责算法公开题库与公共导图\r\n维护  ',
        });
        expect(created.uid).to.equal(12); // max(10) + 1 = 11 collided -> retried to 12
        expect(created.uname).to.equal('算法课程组');
        expect(created.bio).to.equal('负责算法公开题库与公共导图\n维护');
        expect(created.active).to.equal(true);
        expect(created.revision).to.equal(1);
        expect(created.disabledAt).to.equal(null);

        const raw = storedUsers.get(created.uid)!;
        expect(raw.isVirtual).to.equal(true);
        expect(raw.priv).to.equal(0);
        expect(raw.mail).to.equal(`virtual-${created.uid}@virtual.krypton.invalid`);
        expect(raw.hashType).to.equal('virtual-disabled');
        expect(raw.salt).to.be.a('string');
        expect(raw.salt.length).to.be.greaterThan(0);
        expect(raw.hash).to.be.a('string');
        expect(raw.hash.length).to.be.greaterThan(0);
        expect(mod.isVirtualAccountDoc(raw)).to.equal(true);
        expect(mod.isVirtualAccountDoc(storedUsers.get(10))).to.equal(false);
        expect(oplogRows.at(-1)?.type).to.equal('virtual_account.create');
        expect(oplogRows.at(-1)?.operator).to.equal(2);
        expect(oplogRows.at(-1)?.result).to.equal('success');
        expect(deletedCacheTargets.length).to.be.greaterThan(0);

        // Pre-occupied mailLower collision on next UID retries uid++ instead of throwing duplicate username
        const collidingUid = created.uid + 1;
        storedUsers.set(999, {
            _id: 999,
            uname: 'legacy_holder',
            unameLower: 'legacy_holder',
            mail: `virtual-${collidingUid}@virtual.krypton.invalid`,
            mailLower: `virtual-${collidingUid}@virtual.krypton.invalid`,
            priv: PRIV.PRIV_DEFAULT,
            regat: new Date(),
            loginat: new Date(),
            ip: [],
            loginip: '',
        });
        // Lower max UID back so candidate starts at collidingUid
        storedUsers.delete(999);
        storedUsers.set(created.uid - 1, {
            _id: created.uid - 1,
            uname: 'legacy_holder',
            unameLower: 'legacy_holder',
            mail: `virtual-${collidingUid}@virtual.krypton.invalid`,
            mailLower: `virtual-${collidingUid}@virtual.krypton.invalid`,
            priv: PRIV.PRIV_DEFAULT,
            regat: new Date(),
            loginat: new Date(),
            ip: [],
            loginip: '',
        });
        const retriedOnMail = await mod.createVirtualAccount({
            domainId: 'system',
            actor: admin,
            uname: '邮箱占位重试组',
            ip: '10.0.0.8',
            ua: 'test-agent/1.0',
        });
        expect(retriedOnMail.uid).to.equal(collidingUid + 1);
        expect(oplogRows.at(-1)?.result).to.equal('success');
        expect(oplogRows.at(-1)?.operateIp).to.equal('10.0.0.8');
        expect(oplogRows.at(-1)?.ua).to.equal('test-agent/1.0');
        storedUsers.delete(created.uid - 1);
        storedUsers.delete(retriedOnMail.uid);

        // Duplicate name rejected against both virtual and regular accounts
        for (const dupName of ['算法课程组', 'ALICE']) {
            let dupErr: Error | null = null;
            try {
                await mod.createVirtualAccount({ domainId: 'system', actor: admin, uname: dupName });
            } catch (err) {
                dupErr = err as Error;
            }
            expect(dupErr?.name, `dupName=${dupName}`).to.equal('ValidationError');
        }

        // Assignable check succeeds for active virtual account, rejects regular user
        expect((await mod.requireAssignableVirtualAccount(created.uid)).uid).to.equal(created.uid);
        let nonVirtualAssignErr: Error | null = null;
        try {
            await mod.requireAssignableVirtualAccount(10);
        } catch (err) {
            nonVirtualAssignErr = err as Error;
        }
        expect(nonVirtualAssignErr?.name).to.equal('ValidationError');

        // Stale revision rejected on update
        let staleErr: Error | null = null;
        try {
            await mod.updateVirtualAccount({
                domainId: 'system',
                actor: admin,
                uid: created.uid,
                uname: '数据结构与算法课程组',
                expectedRevision: 99,
            });
        } catch (err) {
            staleErr = err as Error;
        }
        expect(staleErr?.name).to.equal('ValidationError');

        // Valid update changes name & bio, bumps revision, records oplog
        const updated = await mod.updateVirtualAccount({
            domainId: 'system',
            actor: admin,
            uid: created.uid,
            uname: '数据结构与算法课程组',
            bio: '新简介',
            expectedRevision: 1,
        });
        expect(updated.uname).to.equal('数据结构与算法课程组');
        expect(updated.bio).to.equal('新简介');
        expect(updated.revision).to.equal(2);
        expect(oplogRows.at(-1)?.type).to.equal('virtual_account.update');

        // Batch lookup returns Map<number, VirtualAccountView>
        const lookupMap = await mod.getVirtualAccountsByUids([created.uid, 10, null, undefined]);
        expect(lookupMap.size).to.equal(1);
        expect(lookupMap.get(created.uid)?.uname).to.equal('数据结构与算法课程组');

        // Disable blocks new assignment while preserving lookup & includeInactive list
        const disabled = await mod.setVirtualAccountActive({
            domainId: 'system',
            actor: admin,
            uid: created.uid,
            active: false,
            expectedRevision: 2,
        });
        expect(disabled.active).to.equal(false);
        expect(disabled.disabledAt).to.be.a('string');
        expect(disabled.revision).to.equal(3);
        expect(storedUsers.get(created.uid)?.priv).to.equal(0);
        expect(oplogRows.at(-1)?.type).to.equal('virtual_account.toggle');

        let disabledAssignErr: Error | null = null;
        try {
            await mod.requireAssignableVirtualAccount(created.uid);
        } catch (err) {
            disabledAssignErr = err as Error;
        }
        expect(disabledAssignErr?.name).to.equal('ValidationError');
        expect(await mod.listVirtualAccounts()).to.deep.equal([]);
        expect((await mod.listVirtualAccounts({ includeInactive: true })).map((item) => item.uid)).to.deep.equal([created.uid]);

        // Re-enable keeps priv=0 and makes assignable again
        const reenabled = await mod.setVirtualAccountActive({
            domainId: 'system',
            actor: admin,
            uid: created.uid,
            active: true,
            expectedRevision: 3,
        });
        expect(reenabled.active).to.equal(true);
        expect(reenabled.disabledAt).to.equal(null);
        expect(reenabled.revision).to.equal(4);
        expect(storedUsers.get(created.uid)?.priv).to.equal(0);
        expect((await mod.requireAssignableVirtualAccount(created.uid)).active).to.equal(true);
    });

    it('gates /api/virtual-accounts and /admin/accounts/virtual properly for guest, signed-in teacher, and admin', async () => {
        const handlerMod = requireFromTest('../src/handler/virtual-account') as typeof import('../src/handler/virtual-account');
        const routes: Record<string, any> = {};
        await handlerMod.apply({
            Route: (name: string, _path: string, HandlerClass: any) => {
                routes[name] = HandlerClass;
            },
        });
        const VirtualApiHandler = routes.virtual_account_api;
        const AdminVirtualHandler = routes.admin_virtual_accounts;
        expect(VirtualApiHandler).to.be.a('function');
        expect(AdminVirtualHandler).to.be.a('function');

        const adminH = new AdminVirtualHandler();
        adminH.user = makeActor(2, { admin: true });
        await adminH.postCreate('system', '程序设计课程组', '公共基础课');
        const createdUid = adminH.response.body.item.uid;
        await adminH.postCreate('system', '停用教研组', '');
        const second = adminH.response.body.item;
        await adminH.postToggle('system', second.uid, false, second.revision);

        // Guest gets ONLY active virtual accounts in minimal summary shape
        const guestApi = new VirtualApiHandler();
        guestApi.user = makeActor(0, { guest: true });
        await guestApi.get('system', true);
        expect(guestApi.response.body.canManage).to.equal(false);
        expect(guestApi.response.body.items).to.deep.equal([
            { uid: createdUid, uname: '程序设计课程组', bio: '公共基础课', active: true },
        ]);

        // Signed-in teacher can request includeInactive, gets minimal summary without revision/timestamps
        const teacherApi = new VirtualApiHandler();
        teacherApi.user = makeActor(10);
        await teacherApi.get('system', true);
        expect(teacherApi.response.body.canManage).to.equal(false);
        expect(teacherApi.response.body.items).to.have.lengthOf(2);
        expect(teacherApi.response.body.items[0]).not.to.have.property('revision');

        // Admin gets full VirtualAccountView with revision and canManage: true
        const adminApi = new VirtualApiHandler();
        adminApi.user = makeActor(2, { admin: true });
        await adminApi.get('system', true);
        expect(adminApi.response.body.canManage).to.equal(true);
        expect(adminApi.response.body.items[0]).to.have.property('revision');

        // Admin can clear bio via POST /admin/accounts/virtual even when decorator strips bio: '' to undefined
        adminH.request = {
            body: { uid: createdUid, expectedRevision: 1, bio: '' },
            headers: { 'user-agent': 'va-handler-ua' },
            ip: '10.1.2.3',
            path: '/admin/accounts/virtual',
        };
        await adminH.postUpdate('system', createdUid, 1, undefined, undefined);
        expect(adminH.response.body.item.bio).to.equal('');
        expect(adminH.response.body.item.revision).to.equal(2);
        expect(oplogRows.at(-1)?.result).to.equal('success');
        expect(oplogRows.at(-1)?.operateIp).to.equal('10.1.2.3');
        expect(oplogRows.at(-1)?.ua).to.equal('va-handler-ua');

        // Re-set bio then update uname without bio key in request.body -> preserves bio
        adminH.request = { body: { bio: '保留简介' }, headers: {}, ip: '10.1.2.3', path: '/admin/accounts/virtual' };
        await adminH.postUpdate('system', createdUid, 2, undefined, '保留简介');
        adminH.request = { body: { uname: '程序设计课程组改名' }, headers: {}, ip: '10.1.2.3', path: '/admin/accounts/virtual' };
        await adminH.postUpdate('system', createdUid, 3, '程序设计课程组改名', undefined);
        expect(adminH.response.body.item.uname).to.equal('程序设计课程组改名');
        expect(adminH.response.body.item.bio).to.equal('保留简介');

        // Teacher cannot call admin endpoint
        const teacherAdminH = new AdminVirtualHandler();
        teacherAdminH.user = makeActor(10);
        let denied: Error | null = null;
        try {
            await teacherAdminH.postCreate('system', '非法创建', '');
        } catch (err) {
            denied = err as Error;
        }
        expect(denied?.name).to.equal('PrivilegeError');
    });

    it('blocks all authentication paths (login, webauthn, lostpass, oauth, session layer, auth-token) and projects /user/:uid + UserApi for virtual accounts', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: '计算机基础教研室',
            bio: '统一维护计算机公共基础题库',
        });
        const virtualRaw = storedUsers.get(created.uid)!;

        // Stub dependencies needed by handler/user.ts, service/layers/user.ts, lib/auth-token.ts
        stubModule(requireFromTest.resolve('../src/model/user'), {
            __esModule: true,
            default: fakeUserModelBridge,
            User: class FakeUser {
                constructor(public _udoc: any, public _dudoc: any) {}
                async init() {
                    return this;
                }
            },
            deleteUserCache: fakeUserModelBridge._deleteUserCache,
            handleMailLower: (m: string) => m.trim().toLowerCase(),
        });
        stubModule(requireFromTest.resolve('../src/model/system'), {
            __esModule: true,
            default: {
                get: (key: string) => {
                    if (key === 'server.login') return true;
                    if (key === 'smtp.user') return 'noreply@example.com';
                    if (key === 'avatar.gravatar_url') return 'https://gravatar.example/';
                    return '';
                },
            },
        });
        stubModule(requireFromTest.resolve('../src/model/token'), {
            __esModule: true,
            default: {
                TYPE_WEBAUTHN: 1,
                TYPE_LOSTPASS: 2,
                TYPE_OAUTH: 3,
                TYPE_REGISTRATION: 4,
                get: async (id: string) => storedTokens.get(id) || null,
                del: async (id: string) => {
                    storedTokens.delete(id);
                },
                add: async () => ['tok'],
                getMostRecentSessionByUid: async () => {
                    throw new Error('virtual profile must not read session history');
                },
            },
        });
        const { buildProblemBankScope, canBrowseProblemBank } = requireFromTest(
            '../src/lib/problem-access-scope',
        ) as typeof import('../src/lib/problem-access-scope');
        stubModule(requireFromTest.resolve('../src/model/problem'), {
            __esModule: true,
            PROJECTION_LIST: ['docId', 'pid', 'title', 'tag', 'hidden', 'owner'],
            default: {
                PROJECTION_LIST: ['docId', 'pid', 'title', 'tag', 'hidden', 'owner'],
                canBrowseProblemBank,
                buildProblemBankScope,
                getMulti: (_domainId: string, filter: Record<string, any>) =>
                    makeCursor(storedProblems.filter((row) => matchesFilter(row, filter))),
                count: async (_domainId: string, filter: Record<string, any>) =>
                    storedProblems.filter((row) => matchesFilter(row, filter)).length,
                getMultiStatus: () => makeCursor([]),
                getListViewableAuthorized: async () => ({}),
            },
        });
        stubModule(requireFromTest.resolve('../src/model/record'), {
            __esModule: true,
            default: {
                RECORD_PRETEST: new ObjectId(),
                RECORD_GENERATE: new ObjectId(),
                RECORD_VERIFY: new ObjectId(),
                coll: {
                    aggregate: () => {
                        throw new Error('virtual profile must not aggregate submission records');
                    },
                },
            },
        });
        stubModule(requireFromTest.resolve('../src/model/contest'), {
            __esModule: true,
            getMultiStatus: () => makeCursor([]),
            getMulti: () => makeCursor([]),
        });
        stubModule(requireFromTest.resolve('../src/model/training'), {
            __esModule: true,
            getMulti: () => makeCursor([]),
            getListStatus: async () => ({}),
            getPids: () => [],
        });
        stubModule(requireFromTest.resolve('../src/model/domain'), {
            __esModule: true,
            default: {
                collUser: fakeDomainUserColl,
                getMultiUserInDomain: (domainId: string, filter: Record<string, any>) =>
                    fakeDomainUserColl.find({ domainId, ...filter }),
                get: async () => ({ _id: 'system', roles: {} }),
                getRoles: async () => [],
            },
        });
        stubModule(requireFromTest.resolve('../src/model/solution'), { __esModule: true, default: {} });
        stubModule(requireFromTest.resolve('../src/model/schedule'), { __esModule: true, default: {} });
        stubModule(requireFromTest.resolve('../src/model/blacklist'), { __esModule: true, default: { get: async () => null } });
        stubModule(requireFromTest.resolve('../src/model/contextual-completion'), { __esModule: true, contextualCompletionService: {} });
        stubModule(requireFromTest.resolve('../src/model/practice-integrity'), { __esModule: true, practiceIntegrityService: {} });
        stubModule(requireFromTest.resolve('../src/model/problem-set-access'), { __esModule: true, problemSetAccessService: {} });
        stubModule(requireFromTest.resolve('../src/script/deleteUser'), { __esModule: true, assertUserHasNoSharedAssets: async () => undefined });
        stubModule(requireFromTest.resolve('../src/service/student-directory'), {
            __esModule: true,
            studentDirectory: () => ({
                searchBoundStudents: async () => [],
                findStudentsByUserIds: async () => ({}),
            }),
        });

        const userHandlerPath = requireFromTest.resolve('../src/handler/user');
        delete requireFromTest.cache[userHandlerPath];
        const userHandlerMod = requireFromTest(userHandlerPath) as typeof import('../src/handler/user');
        const routes: Record<string, any> = {};
        let providedApi: any = null;
        await userHandlerMod.apply({
            Route: (name: string, _path: string, HandlerClass: any) => {
                routes[name] = HandlerClass;
            },
            oauth: { provide: () => undefined, providers: {} },
            inject: async (_deps: string[], fn: (c: any) => void) => {
                fn({ api: { provide: (api: any) => (providedApi = api) } });
            },
        } as any);

        const LoginHandlerCtor = routes.user_login;
        const RegisterHandlerCtor = routes.user_register;
        const LostPassHandlerCtor = routes.user_lostpass;
        const LostPassCodeHandlerCtor = routes.user_lostpass_with_code;
        const OauthCallbackHandlerCtor = routes.user_oauth_callback;
        const UserDetailHandlerCtor = routes.user_detail;

        // 0. Public registration rejects reserved @virtual.krypton.invalid domain
        const regH = new RegisterHandlerCtor();
        for (const reservedMail of ['virtual-99@virtual.krypton.invalid', 'someone@sub.virtual.krypton.invalid']) {
            let regErr: Error | null = null;
            try {
                await regH.post({}, reservedMail);
            } catch (err) {
                regErr = err as Error;
            }
            expect(regErr?.name, reservedMail).to.equal('ValidationError');
        }

        // 1. Password login rejected
        const loginH = new LoginHandlerCtor();
        let loginErr: Error | null = null;
        try {
            await loginH.post('system', created.uname, 'AnyPassword123', false);
        } catch (err) {
            loginErr = err as Error;
        }
        expect(loginErr?.name).to.equal('ForbiddenError');

        // 2. Lostpass & lostpass-with-code rejected (and token deleted)
        const lostH = new LostPassHandlerCtor();
        let lostErr: Error | null = null;
        try {
            await lostH.post('system', virtualRaw.mail);
        } catch (err) {
            lostErr = err as Error;
        }
        expect(lostErr?.name).to.equal('ForbiddenError');

        storedTokens.set('reset-tok', { _id: 'reset-tok', uid: created.uid, expireAt: new Date(Date.now() + 60_000) });
        const lostCodeH = new LostPassCodeHandlerCtor();
        let lostCodeErr: Error | null = null;
        try {
            await lostCodeH.post('system', 'reset-tok', 'NewPass123', 'NewPass123');
        } catch (err) {
            lostCodeErr = err as Error;
        }
        expect(lostCodeErr?.name).to.equal('ForbiddenError');
        expect(storedTokens.has('reset-tok')).to.equal(false);

        // 3. OAuth callback rejected (both bound uid and email match)
        const oauthH = new OauthCallbackHandlerCtor();
        oauthH.ctx.oauth = {
            providers: {
                github: {
                    callback: async () => ({ _id: 'gh-1', email: virtualRaw.mail }),
                },
            },
            get: async () => created.uid,
            set: async () => undefined,
        };
        let oauthErr: Error | null = null;
        try {
            await oauthH.get({ type: 'github', domainId: 'system' });
        } catch (err) {
            oauthErr = err as Error;
        }
        expect(oauthErr?.name).to.equal('ForbiddenError');

        oauthH.ctx.oauth.get = async () => null;
        let oauthMailErr: Error | null = null;
        try {
            await oauthH.get({ type: 'github', domainId: 'system' });
        } catch (err) {
            oauthMailErr = err as Error;
        }
        expect(oauthMailErr?.name).to.equal('ForbiddenError');

        // 4. Session layer drops virtual uid back to Guest (uid=0)
        const userLayerPath = requireFromTest.resolve('../src/service/layers/user');
        delete requireFromTest.cache[userLayerPath];
        const userLayer = requireFromTest(userLayerPath).default;
        const koaCtx: any = {
            HydroContext: { domain: { _id: 'system' } },
            session: { uid: created.uid, scope: PERM.PERM_ALL.toString() },
            request: { ip: '127.0.0.1' },
        };
        let nextCalled = false;
        await userLayer(koaCtx, async () => {
            nextCalled = true;
        });
        expect(nextCalled).to.equal(true);
        expect(koaCtx.session.uid).to.equal(0);
        expect(koaCtx.HydroContext.user._id).to.equal(0);

        // 5. Auth token bound to virtual account rejected even if priv were forged
        const authTokenPath = requireFromTest.resolve('../src/lib/auth-token');
        delete requireFromTest.cache[authTokenPath];
        const authTokenMod = requireFromTest(authTokenPath) as typeof import('../src/lib/auth-token');
        const tokenHash = authTokenMod.hashToken('kat_virtual_test');
        storedAuthTokens.set(tokenHash, {
            _id: new ObjectId(),
            hash: tokenHash,
            display: 'kat_virtual…',
            domainId: 'system',
            uid: created.uid,
            channels: ['tagger'],
            scopeMask: null,
            scopeFilters: {},
            revoked: false,
            expiresAt: null,
        });
        let katErr: Error | null = null;
        try {
            await authTokenMod.resolveAuthToken({
                domain: { _id: 'system' },
                request: { headers: { 'x-service-token': 'kat_virtual_test' } },
            } as any);
        } catch (err) {
            katErr = err as Error;
        }
        expect(katErr?.name).to.equal('AuthTokenRejectedError');

        // 6. /user/:uid profile projection for virtual account (honoring PERM_VIEW_PROBLEM / PRIV_EDIT_SYSTEM + ACL domain/fences/locks without author-workbench buildProblemBankScope collapse)
        storedProblems.push(
            { docId: 101, pid: 'P101', title: '公开题', tag: ['基础'], hidden: false, owner: created.uid },
            { docId: 102, pid: 'P102', title: '隐藏题', tag: ['隐藏'], hidden: true, owner: created.uid },
            { docId: 103, pid: 'P103', title: '已归档题', tag: [], hidden: false, archivedAt: new Date(), owner: created.uid },
            { docId: 104, pid: 'P104', title: '被围栏隔离的公开题', tag: [], hidden: false, owner: created.uid },
            {
                docId: 105,
                pid: 'P105',
                title: '存在针对10号用户写锁的公开题',
                tag: [],
                hidden: false,
                owner: created.uid,
                aclMutationLocks: [{ uid: 10 }],
            },
        );

        // 6a. Real PERM_TEACHER role (includes PERM_CREATE_PROBLEM & PERM_VIEW_PROBLEM_BANK & PERM_VIEW_PROBLEM, non-admin)
        // must see public non-archived problems (excluding locks for self & _aclFencedPids), never collapsing to []
        const teacherDetailH = new UserDetailHandlerCtor();
        teacherDetailH.user = makeActor(10, { perm: PERM.PERM_TEACHER });
        await teacherDetailH.get('system', created.uid);
        expect(teacherDetailH.response.body.virtualProblems.map((p: any) => p.docId)).to.deep.equal([101, 104]);
        expect(teacherDetailH.response.body.virtualProblemTotal).to.equal(2);

        const fencedTeacherH = new UserDetailHandlerCtor();
        fencedTeacherH.user = makeActor(10, { perm: PERM.PERM_TEACHER, fencedPids: [104] });
        await fencedTeacherH.get('system', created.uid);
        expect(fencedTeacherH.response.body.virtualProblems.map((p: any) => p.docId)).to.deep.equal([101]);
        expect(fencedTeacherH.response.body.virtualProblemTotal).to.equal(1);

        // 6b. Ordinary student (PERM_DEFAULT & PERM_STUDENT, both include PERM_VIEW_PROBLEM) sees public problems with fences & locks enforced
        const defaultStudentH = new UserDetailHandlerCtor();
        defaultStudentH.user = makeActor(10, { perm: PERM.PERM_DEFAULT });
        await defaultStudentH.get('system', created.uid);
        expect(defaultStudentH.response.body.isVirtualAccount).to.equal(true);
        expect(defaultStudentH.response.body.udoc.role).to.equal('virtual');
        expect(defaultStudentH.response.body.udoc.role).to.not.equal('guest');
        expect(defaultStudentH.response.body.canSendMessage).to.equal(false);
        expect(defaultStudentH.response.body.profileStats).to.equal(null);
        expect(defaultStudentH.response.body.sdoc).to.equal(null);
        expect(defaultStudentH.response.body.pdocs).to.deep.equal([]);
        expect(defaultStudentH.response.body.virtualMindmaps).to.deep.equal([]);
        expect(defaultStudentH.response.body.virtualProblems.map((p: any) => p.docId)).to.deep.equal([101, 104]);
        expect(defaultStudentH.response.body.virtualProblemTotal).to.equal(2);

        const fencedStudentH = new UserDetailHandlerCtor();
        fencedStudentH.user = makeActor(10, { perm: PERM.PERM_STUDENT, fencedPids: [104] });
        await fencedStudentH.get('system', created.uid);
        expect(fencedStudentH.response.body.virtualProblems.map((p: any) => p.docId)).to.deep.equal([101]);
        expect(fencedStudentH.response.body.virtualProblemTotal).to.equal(1);

        // 6c. Caller lacking PERM_VIEW_PROBLEM (non-admin) or missing/mismatched ACL fails closed with [] and 0
        const noViewPermH = new UserDetailHandlerCtor();
        noViewPermH.user = makeActor(10, { perm: PERM.PERM_VIEW });
        await noViewPermH.get('system', created.uid);
        expect(noViewPermH.response.body.virtualProblems).to.deep.equal([]);
        expect(noViewPermH.response.body.virtualProblemTotal).to.equal(0);

        const unloadedAclTeacherH = new UserDetailHandlerCtor();
        unloadedAclTeacherH.user = makeActor(10, { perm: PERM.PERM_TEACHER, aclLoaded: false });
        await unloadedAclTeacherH.get('system', created.uid);
        expect(unloadedAclTeacherH.response.body.virtualProblems).to.deep.equal([]);
        expect(unloadedAclTeacherH.response.body.virtualProblemTotal).to.equal(0);

        const wrongDomainAclAdminH = new UserDetailHandlerCtor();
        wrongDomainAclAdminH.user = makeActor(2, { admin: true, aclDomainId: 'other-domain' });
        await wrongDomainAclAdminH.get('system', created.uid);
        expect(wrongDomainAclAdminH.response.body.virtualProblems).to.deep.equal([]);
        expect(wrongDomainAclAdminH.response.body.virtualProblemTotal).to.equal(0);

        // 6d. Admin with PRIV_EDIT_SYSTEM (even with perm=0n) sees all unfenced public problems (101, 104, 105) and respects _aclFencedPids
        const adminDetailH = new UserDetailHandlerCtor();
        adminDetailH.user = makeActor(2, { admin: true, perm: 0n });
        await adminDetailH.get('system', created.uid);
        expect(adminDetailH.response.body.virtualProblems.map((p: any) => p.docId)).to.deep.equal([101, 104, 105]);
        expect(adminDetailH.response.body.virtualProblemTotal).to.equal(3);

        const fencedAdminDetailH = new UserDetailHandlerCtor();
        fencedAdminDetailH.user = makeActor(2, { admin: true, perm: 0n, fencedPids: [104] });
        await fencedAdminDetailH.get('system', created.uid);
        expect(fencedAdminDetailH.response.body.virtualProblems.map((p: any) => p.docId)).to.deep.equal([101, 105]);
        expect(fencedAdminDetailH.response.body.virtualProblemTotal).to.equal(2);

        mindmapSummariesByUid = {
            [created.uid]: [{ id: new ObjectId().toHexString(), title: '计算机基础公共导图', order: 1 }],
        };
        (global as any).Hydro.model.mindmap = {
            listPublicMindmapsByOwnerUid: async (targetUid: number) => mindmapSummariesByUid?.[targetUid] || [],
        };
        const detailWithMap = new UserDetailHandlerCtor();
        detailWithMap.user = makeActor(10);
        await detailWithMap.get('system', created.uid);
        expect(detailWithMap.response.body.virtualMindmaps).to.have.lengthOf(1);
        expect(detailWithMap.response.body.virtualMindmaps[0].title).to.equal('计算机基础公共导图');

        // 7. UserApi.users excludes virtual accounts in search and auto
        const searchResults = await providedApi.users(
            { domain: { _id: 'system' }, user: makeActor(10) },
            { domainId: 'system', search: '计算机基础', exact: false, limit: 10 },
        );
        expect(searchResults).to.deep.equal([]);
        const exactUidSearch = await providedApi.users(
            { domain: { _id: 'system' }, user: makeActor(10) },
            { domainId: 'system', search: String(created.uid), exact: true, limit: 10 },
        );
        expect(exactUidSearch).to.deep.equal([]);
    });

    it('excludes virtual accounts from force-bind and ranking (RP + activity boards)', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: '榜单排除虚拟号',
        });

        // Force-bind exempts virtual accounts
        expect(
            shouldForceBindSubject({
                uid: created.uid,
                role: 'default',
                isTemporary: false,
                isVirtual: true,
                hasEditSystem: false,
                bound: false,
            }),
        ).to.equal(false);
        expect(
            shouldForceBindSubject({
                uid: 10,
                role: 'default',
                isTemporary: false,
                isVirtual: false,
                hasEditSystem: false,
                bound: false,
            }),
        ).to.equal(true);

        // Even if a rogue domain.user row exists for the virtual UID, DomainRankHandler excludes it on RP + activity boards
        storedDomainUsers.push(
            { domainId: 'system', uid: 10, rp: 100, rank: 2, nAccept: 5, join: true },
            { domainId: 'system', uid: created.uid, rp: 9999, rank: 1, nAccept: 99, join: true },
        );
        const { rankingDay } = requireFromTest('@hydrooj/common/activity-ranking');
        const today = rankingDay(new Date());
        stubModule(requireFromTest.resolve('../src/model/activity-ranking'), {
            __esModule: true,
            readPublicActivity: async () => ({
                updatedAt: new Date(),
                users: new Map([
                    [10, new Map([[1, today]])],
                    [created.uid, new Map([[1, today], [2, today]])],
                ]),
            }),
        });
        stubModule(requireFromTest.resolve('../src/model/domain'), {
            __esModule: true,
            default: {
                collUser: fakeDomainUserColl,
                getMultiUserInDomain: (domainId: string, filter: Record<string, any>) =>
                    fakeDomainUserColl.find({ domainId, ...filter }),
            },
        });
        stubModule(requireFromTest.resolve('../src/model/user'), {
            __esModule: true,
            default: fakeUserModelBridge,
        });
        (global as any).Hydro.model.virtualAccount = vaMod.virtualAccountModel;

        const rankingPath = requireFromTest.resolve('../src/handler/ranking');
        delete requireFromTest.cache[rankingPath];
        const { DomainRankHandler } = requireFromTest(rankingPath) as typeof import('../src/handler/ranking');
        const DomainRankHandlerCtor = DomainRankHandler as unknown as new () => InstanceType<typeof DomainRankHandler>;

        const rpH = new DomainRankHandlerCtor();
        rpH.user = makeActor(10) as unknown as InstanceType<typeof DomainRankHandler>['user'];
        rpH.args = { board: 'rp' };
        await rpH.get('system', 1);
        expect(rpH.response.body.udocs.map((row: any) => row._id)).to.deep.equal([10]);
        expect(rpH.response.body.ucount).to.equal(1);

        const solvesH = new DomainRankHandlerCtor();
        solvesH.user = makeActor(10) as unknown as InstanceType<typeof DomainRankHandler>['user'];
        solvesH.args = { board: 'solves' };
        await solvesH.get('system', 1);
        expect(solvesH.response.body.activity.rows.map((row: any) => row.uid)).to.deep.equal([10]);
    });

    it('rejects regular admin-account mutations on virtual accounts while exposing virtual operations & PRIV_MANAGE_PUBLIC_MINDMAP in admin-account', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: '教务虚拟组',
        });

        stubModule(requireFromTest.resolve('../src/model/user'), {
            __esModule: true,
            default: fakeUserModelBridge,
            handleMailLower: (m: string) => m.trim().toLowerCase(),
        });
        stubModule(requireFromTest.resolve('../src/model/system'), {
            __esModule: true,
            default: {
                get: (key: string) => (key === 'default.priv' ? PRIV.PRIV_DEFAULT : ''),
            },
        });
        stubModule(requireFromTest.resolve('../src/model/token'), {
            __esModule: true,
            default: {
                getAccountSessionListByUid: async () => [],
                delAccountAccessByUid: async () => ({ deletedCount: 0 }),
            },
        });
        stubModule(requireFromTest.resolve('../src/lib/auth-token'), {
            __esModule: true,
            listAuthTokens: async () => [],
            revokeAuthTokensByUid: async () => 0,
        });
        stubModule(requireFromTest.resolve('../src/model/document'), {
            __esModule: true,
            TYPE_PROBLEM: 10,
            coll: { countDocuments: async () => 0 },
        });
        stubModule(requireFromTest.resolve('../src/model/record'), {
            __esModule: true,
            default: { coll: { countDocuments: async () => 0 } },
        });
        stubModule(requireFromTest.resolve('../src/model/domain'), {
            __esModule: true,
            default: {
                collUser: fakeDomainUserColl,
                getMulti: () => makeCursor([{ _id: 'system', name: 'System' }]),
                get: async () => ({ _id: 'system', name: 'System', roles: {} }),
                getRoles: async () => [{ _id: 'default' }],
            },
        });
        stubModule(requireFromTest.resolve('../src/service/student-directory'), {
            __esModule: true,
            studentDirectory: () => ({
                searchBoundStudents: async () => [],
                findStudentsByUserIds: async () => ({}),
            }),
        });

        const adminPath = requireFromTest.resolve('../src/handler/admin-account');
        delete requireFromTest.cache[adminPath];
        const adminMod = requireFromTest(adminPath) as typeof import('../src/handler/admin-account');
        const { AdminAccountsHandler } = adminMod;
        const adminRoutes: Record<string, any> = {};
        await adminMod.apply({
            Route: (name: string, _path: string, cls: any) => {
                adminRoutes[name] = cls;
            },
        } as any);
        const AdminAccountsHandlerCtor = AdminAccountsHandler as unknown as new () => InstanceType<typeof AdminAccountsHandler>;
        const AdminAccountDetailHandlerCtor = adminRoutes.admin_account_detail;

        const adminH = new AdminAccountsHandlerCtor();
        adminH.user = makeActor(2, { admin: true }) as unknown as InstanceType<typeof AdminAccountsHandler>['user'];
        adminH.request = { ip: '192.168.1.9', headers: { 'user-agent': 'admin-browser/1.0' }, path: '/admin/accounts' } as any;

        // List metadata exposes PRIV_MANAGE_PUBLIC_MINDMAP automatically
        await adminH.get({ domainId: 'system' });
        const privKeys = adminH.response.body.metadata.privileges.map((entry: { key: string }) => entry.key);
        expect(privKeys).to.include('PRIV_MANAGE_PUBLIC_MINDMAP');

        // loginTo filter excludes virtual accounts with loginat=new Date(0)
        await adminH.get({ domainId: 'system', loginTo: '2026-12-31' });
        expect(adminH.response.body.accounts.some((row: any) => row.uid === created.uid)).to.equal(false);
        expect(adminH.response.body.accounts.some((row: any) => row.uid === 10)).to.equal(true);

        // Legacy detail redirect preserves accountType in returnTo
        const redirectH = new AdminAccountsHandlerCtor();
        redirectH.user = makeActor(2, { admin: true }) as unknown as InstanceType<typeof AdminAccountsHandler>['user'];
        await redirectH.get({ domainId: 'system', uid: String(created.uid), accountType: 'virtual', status: 'enabled' });
        expect(redirectH.response.redirect).to.include('accountType%3Dvirtual');

        // postCreate, postImportPreview, postUpdateProfile reject @virtual.krypton.invalid
        let createReservedErr: Error | null = null;
        try {
            await adminH.postCreate({
                username: 'bad_reserved',
                email: 'virtual-99@virtual.krypton.invalid',
                __accountPassword: 'Password123!',
                password: 'admin-password',
            });
        } catch (err) {
            createReservedErr = err as Error;
        }
        expect(createReservedErr?.name).to.equal('ValidationError');

        await adminH.postImportPreview({ __users: 'virtual-88@virtual.krypton.invalid,u88,Password123!' });
        expect(adminH.response.body.rows[0].status).to.equal('invalid');

        let editReservedErr: Error | null = null;
        try {
            await adminH.postUpdateProfile({
                uid: 10,
                username: 'alice',
                email: 'alice@virtual.krypton.invalid',
                password: 'admin-password',
            });
        } catch (err) {
            editReservedErr = err as Error;
        }
        expect(editReservedErr?.name).to.equal('ValidationError');

        // Granting PRIV_MANAGE_PUBLIC_MINDMAP to regular user passes KNOWN_PRIV_MASK validation
        await adminH.postPrivilege({
            uid: 10,
            priv: PRIV.PRIV_DEFAULT | PRIV.PRIV_MANAGE_PUBLIC_MINDMAP,
            expectedPriv: PRIV.PRIV_DEFAULT,
            password: 'admin-password',
        });
        expect((storedUsers.get(10)!.priv & PRIV.PRIV_MANAGE_PUBLIC_MINDMAP) === PRIV.PRIV_MANAGE_PUBLIC_MINDMAP).to.equal(true);

        // Regular account mutations refuse virtual account target
        let privVirtualErr: Error | null = null;
        try {
            await adminH.postPrivilege({
                uid: created.uid,
                priv: PRIV.PRIV_DEFAULT,
                expectedPriv: 0,
                password: 'admin-password',
            });
        } catch (err) {
            privVirtualErr = err as Error;
        }
        expect(privVirtualErr?.name).to.equal('BadRequestError');

        let impersonateVirtualErr: Error | null = null;
        try {
            await adminH.postImpersonate({ uid: created.uid, password: 'admin-password' });
        } catch (err) {
            impersonateVirtualErr = err as Error;
        }
        expect(impersonateVirtualErr?.name).to.equal('BadRequestError');

        // Virtual operations on AdminAccountsHandler succeed with CAS and write audit metadata visible in AdminAccountDetailHandler
        await adminH.postUpdateVirtual({ uid: created.uid, uname: '教务公共组', bio: '更新简介', expectedRevision: 1 });
        expect(adminH.response.body.item.uname).to.equal('教务公共组');
        await adminH.postToggleVirtual({ uid: created.uid, active: false, expectedRevision: 2 });
        expect(adminH.response.body.item.active).to.equal(false);

        const detailH = new AdminAccountDetailHandlerCtor();
        detailH.user = makeActor(2, { admin: true });
        await detailH.get({ domainId: 'system', returnTo: '/admin/accounts?accountType=virtual&page=2' }, created.uid);
        expect(detailH.response.body.returnTo).to.equal('/admin/accounts?accountType=virtual&page=2');
        const auditTypes = detailH.response.body.detail.audit.map((entry: any) => entry.type);
        expect(auditTypes).to.include('virtual_account.create');
        expect(auditTypes).to.include('virtual_account.update');
        expect(auditTypes).to.include('virtual_account.toggle');
        const updateAudit = detailH.response.body.detail.audit.find((entry: any) => entry.type === 'virtual_account.update');
        expect(updateAudit?.result).to.equal('success');
        expect(updateAudit?.operateIp).to.equal('192.168.1.9');
        expect(updateAudit?.ua).to.equal('admin-browser/1.0');
    });

    it('enforces real UserModel guards (checkPassword, setPassword, setPriv, getPrefixList) on virtual accounts', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: 'virt_guard_test',
        });

        stubModule(requireFromTest.resolve('../src/service/bus'), {
            __esModule: true,
            default: {
                on: () => undefined,
                broadcast: () => undefined,
                parallel: async () => undefined,
            },
        });
        stubModule(requireFromTest.resolve('../src/model/setting'), {
            __esModule: true,
            SETTINGS_BY_KEY: {},
            DOMAIN_USER_SETTINGS_BY_KEY: {},
            FLAG_PUBLIC: 1,
            FLAG_PRIVATE: 2,
        });
        stubModule(requireFromTest.resolve('../src/model/domain'), {
            __esModule: true,
            default: {
                collUser: fakeDomainUserColl,
                getDomainUser: async (domainId: string, udoc: any) => ({ domainId, uid: udoc._id, role: udoc.priv & PRIV.PRIV_USER_PROFILE ? 'default' : 'guest', perm: 0n }),
                getDomainUserMulti: () => makeCursor([]),
                getMultiUserInDomain: () => makeCursor([]),
                get: async () => ({ _id: 'system', roles: {} }),
            },
        });

        const realUserModelPath = requireFromTest.resolve('../src/model/user');
        delete requireFromTest.cache[realUserModelPath];
        const userMod = requireFromTest(realUserModelPath) as typeof import('../src/model/user');
        const RealUserModel = userMod.default;
        const RealUser = userMod.User;

        const virtualUser = new RealUser(storedUsers.get(created.uid) as any, { domainId: 'system', uid: created.uid, role: 'guest', perm: 0n });
        expect(virtualUser.isVirtual).to.equal(true);

        // User.checkPassword always rejects virtual accounts
        let pwErr: Error | null = null;
        try {
            await virtualUser.checkPassword('anything');
        } catch (err) {
            pwErr = err as Error;
        }
        expect(pwErr?.name).to.equal('LoginError');

        // UserModel.setPassword refuses virtual account
        let setPwErr: Error | null = null;
        try {
            await RealUserModel.setPassword(created.uid, 'NewSecret123');
        } catch (err) {
            setPwErr = err as Error;
        }
        expect(setPwErr?.name).to.equal('ForbiddenError');

        // UserModel.setPriv refuses granting non-zero priv to virtual account
        let setPrivErr: Error | null = null;
        try {
            await RealUserModel.setPriv(created.uid, PRIV.PRIV_USER_PROFILE);
        } catch (err) {
            setPrivErr = err as Error;
        }
        expect(setPrivErr?.name).to.equal('ForbiddenError');
        expect(storedUsers.get(created.uid)?.priv).to.equal(0);

        // UserModel.getPrefixList excludes virtual account
        const prefixMatches = await RealUserModel.getPrefixList('system', 'virt_guard', 10);
        expect(prefixMatches).to.deep.equal([]);

        // UserModel.updateGroup and addUserToGroup reject virtual accounts fail-closed
        let updateGroupErr: Error | null = null;
        try {
            await RealUserModel.updateGroup('system', 'class-a', [10, created.uid]);
        } catch (err) {
            updateGroupErr = err as Error;
        }
        expect(updateGroupErr?.name).to.equal('ForbiddenError');

        let addGroupErr: Error | null = null;
        try {
            await RealUserModel.addUserToGroup('system', 'class-a', created.uid);
        } catch (err) {
            addGroupErr = err as Error;
        }
        expect(addGroupErr?.name).to.equal('ForbiddenError');

        // UserModel.create and UserModel.setEmail reject reserved @virtual.krypton.invalid domain
        let createReservedModelErr: Error | null = null;
        try {
            await RealUserModel.create('virtual-77@virtual.krypton.invalid', 'bad_user', 'Secret123');
        } catch (err) {
            createReservedModelErr = err as Error;
        }
        expect(createReservedModelErr?.name).to.equal('ValidationError');

        let setEmailReservedErr: Error | null = null;
        try {
            await RealUserModel.setEmail(10, 'alice@virtual.krypton.invalid');
        } catch (err) {
            setEmailReservedErr = err as Error;
        }
        expect(setEmailReservedErr?.name).to.equal('ValidationError');

        // Real DomainModel.setUserRole and DomainModel.setJoin reject virtual accounts (single and array)
        const realDomainModelPath = requireFromTest.resolve('../src/model/domain');
        delete requireFromTest.cache[realDomainModelPath];
        stubModule(requireFromTest.resolve('../src/model/user'), {
            __esModule: true,
            default: fakeUserModelBridge,
            deleteUserCache: fakeUserModelBridge._deleteUserCache,
        });
        const DomainModelReal = requireFromTest(realDomainModelPath).default as typeof import('../src/model/domain').default;

        for (const call of [
            () => DomainModelReal.setUserRole('system', created.uid, 'teacher', true),
            () => DomainModelReal.setUserRole('system', [10, created.uid], 'teacher', true),
            () => DomainModelReal.setJoin('system', created.uid, true),
            () => DomainModelReal.setJoin('system', [10, created.uid], true),
        ]) {
            let domainErr: Error | null = null;
            try {
                await call();
            } catch (err) {
                domainErr = err as Error;
            }
            expect(domainErr?.name).to.equal('ForbiddenError');
        }
    });

    it('excludes virtual accounts from userbind search/import/binding and krypton-tasks candidate search', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: '花名册排除虚拟号',
        });
        // Even if someone forcibly tainted studentId/realName on a virtual user doc, userbind must still exclude it
        storedUsers.get(created.uid)!.studentId = '20269999';
        storedUsers.get(created.uid)!.realName = '虚拟学生';
        storedUsers.get(10)!.studentId = '20260001';
        storedUsers.get(10)!.realName = '真实学生';

        const schoolId = new ObjectId();
        const studentDocs: Array<Record<string, any>> = [];
        const fakeSchoolsColl = {
            findOne: async (filter: Record<string, any>) =>
                matchesFilter({ _id: schoolId, domainId: 'system', name: '测试学校' }, filter)
                    ? { _id: schoolId, domainId: 'system', name: '测试学校' }
                    : null,
        };
        const fakeStudentsColl = {
            findOne: async (filter: Record<string, any>) => studentDocs.find((d) => matchesFilter(d, filter)) || null,
            find: (filter: Record<string, any> = {}) => makeCursor(studentDocs.filter((d) => matchesFilter(d, filter))),
            insertMany: async (docs: Array<Record<string, any>>) => {
                studentDocs.push(...docs);
                return { insertedCount: docs.length };
            },
            updateOne: async () => ({ matchedCount: 1 }),
            findOneAndUpdate: async (filter: Record<string, any>, update: { $set?: Record<string, any> }) => {
                const idx = studentDocs.findIndex((d) => matchesFilter(d, filter));
                if (idx === -1) return null;
                if (update.$set) Object.assign(studentDocs[idx], update.$set);
                return { ...studentDocs[idx] };
            },
        };

        stubModule(requireFromTest.resolve('hydrooj'), {
            __esModule: true,
            ObjectId,
            UserModel: fakeUserModelBridge,
            ValidationError: requireFromTest('../src/error').ValidationError,
            NotFoundError: requireFromTest('../src/error').NotFoundError,
            ForbiddenError: requireFromTest('../src/error').ForbiddenError,
            localizedErrorText: requireFromTest('../src/error').localizedErrorText,
            PRIV,
            PERM,
        });
        stubModule(requireFromTest.resolve('../../krypton-userbind/src/db'), {
            __esModule: true,
            schoolsColl: fakeSchoolsColl,
            studentsColl: fakeStudentsColl,
            userGroupsColl: { findOne: async () => null },
            bindingRequestsColl: { findOne: async () => null },
            tokensColl: { findOne: async () => null },
            syncSourcesColl: { findOne: async () => null },
            withStudentWrites: async (_ids: unknown, fn: () => Promise<unknown>) => fn(),
        });

        const ubModelPath = requireFromTest.resolve('../../krypton-userbind/src/model');
        delete requireFromTest.cache[ubModelPath];
        const ubModel = requireFromTest(ubModelPath) as typeof import('../../krypton-userbind/src/model');

        const bindable = await ubModel.searchBindableUsers('system', schoolId, '2026', 20);
        expect(bindable.map((item) => item._id)).to.deep.equal([10]);

        const ubBindingPath = requireFromTest.resolve('../../krypton-userbind/src/binding');
        delete requireFromTest.cache[ubBindingPath];
        const ubBinding = requireFromTest(ubBindingPath) as typeof import('../../krypton-userbind/src/binding');
        let bindVirtualErr: Error | null = null;
        try {
            await ubBinding.bindMatchedStudent(
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    schoolId,
                    studentId: '20269999',
                    realName: '虚拟学生',
                    groupIds: [],
                    boundUserId: null,
                    boundAt: null,
                    createdAt: new Date(),
                    createdBy: 2,
                } as any,
                created.uid,
            );
        } catch (err) {
            bindVirtualErr = err as Error;
        }
        expect(bindVirtualErr?.name).to.equal('ValidationError');

        // Userbind importUsersToSchool also ignores virtual accounts
        const importReport = await ubModel.importUsersToSchool('system', schoolId, [created.uid, 10], 2);
        expect(importReport.inserted).to.equal(1);
        expect(studentDocs.map((d) => d.studentId)).to.deep.equal(['20260001']);
        expect(studentDocs[0].boundUserId).to.equal(10);
    });

    it('rejects private messages to virtual accounts and excludes them from homepage ranking', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: '私信排除虚拟号',
        });
        (global as any).Hydro.model.virtualAccount = vaMod.virtualAccountModel;

        storedDomainUsers.push(
            { domainId: 'system', uid: 10, rp: 50, join: true },
            { domainId: 'system', uid: created.uid, rp: 500, join: true },
        );

        stubModule(requireFromTest.resolve('../src/model/domain'), {
            __esModule: true,
            default: {
                collUser: fakeDomainUserColl,
                getMultiUserInDomain: (domainId: string, filter: Record<string, any>) =>
                    fakeDomainUserColl.find({ domainId, ...filter }),
                get: async () => ({ _id: 'system', roles: {} }),
            },
        });
        stubModule(requireFromTest.resolve('../src/model/user'), {
            __esModule: true,
            default: fakeUserModelBridge,
        });

        stubModule(requireFromTest.resolve('../src/model/message'), {
            __esModule: true,
            default: {
                FLAG_UNREAD: 1,
                send: async (from: number, to: number, content: string) => {
                    sentMessages.push({ from, to, content });
                    return { _id: new ObjectId(), from, to, content };
                },
            },
        });
        stubModule(requireFromTest.resolve('../src/model/discussion'), { __esModule: true, getMulti: () => makeCursor([]) });
        stubModule(requireFromTest.resolve('../src/handler/contest'), { __esModule: true, canBrowseAssignRestrictedContests: () => false });
        stubModule(requireFromTest.resolve('../src/model/homework-access'), {
            __esModule: true,
            buildHomeworkListAccessFilter: () => ({}),
            canBypassHomeworkAccess: () => false,
            getHomeworkUserGroupIds: async () => [],
            participantGroupObjectIds: () => [],
        });

        const homePath = requireFromTest.resolve('../src/handler/home');
        delete requireFromTest.cache[homePath];
        const homeMod = requireFromTest(homePath) as typeof import('../src/handler/home');
        const homeRoutes: Record<string, any> = {};
        homeMod.apply({
            Route: (name: string, _path: string, HandlerClass: any) => {
                homeRoutes[name] = HandlerClass;
            },
            on: () => undefined,
        } as any);

        const HomepageHandlerCtor = homeRoutes.homepage;
        const HomeMessagesHandlerCtor = homeRoutes.home_messages;

        const homeH = new HomepageHandlerCtor();
        homeH.user = makeActor(10);
        const rankedUids = await homeH.getRanking('system', 10);
        expect(rankedUids).to.deep.equal([10]);

        const msgH = new HomeMessagesHandlerCtor();
        msgH.user = makeActor(10, { priv: PRIV.PRIV_DEFAULT });
        let msgErr: Error | null = null;
        try {
            await msgH.postSend({}, created.uid, 'hello virtual');
        } catch (err) {
            msgErr = err as Error;
        }
        expect(msgErr?.name).to.equal('ForbiddenError');
        expect(sentMessages).to.deep.equal([]);
    });

    it('rejects virtual account targets in DomainUserHandler (set_users, kick), DomainUserGroupHandler, and DomainApi domain.group', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: '域写入口拦截虚拟号',
        });

        let setUserRoleCalls = 0;
        let setJoinCalls = 0;
        let updateGroupCalls = 0;
        stubModule(requireFromTest.resolve('../src/model/domain'), {
            __esModule: true,
            default: {
                collUser: fakeDomainUserColl,
                get: async () => ({ _id: 'system', name: 'System', owner: 2, roles: {} }),
                getRoles: async () => [{ _id: 'default' }, { _id: 'teacher' }],
                getMultiUserInDomain: (domainId: string, filter: Record<string, any>) =>
                    fakeDomainUserColl.find({ domainId, ...filter }),
                setUserRole: async () => {
                    setUserRoleCalls += 1;
                },
                setJoin: async () => {
                    setJoinCalls += 1;
                },
            },
        });
        stubModule(requireFromTest.resolve('../src/model/user'), {
            __esModule: true,
            default: {
                ...fakeUserModelBridge,
                updateGroup: async () => {
                    updateGroupCalls += 1;
                    return { upsertedCount: 1 };
                },
                delGroup: async () => ({ deletedCount: 1 }),
                listGroup: async () => [],
            },
        });
        stubModule(requireFromTest.resolve('../src/model/message'), {
            __esModule: true,
            default: {
                FLAG_UNREAD: 1,
                FLAG_RICHTEXT: 4,
                send: async (from: number, to: number, content: string) => {
                    sentMessages.push({ from, to, content });
                    return { _id: new ObjectId(), from, to, content };
                },
            },
        });
        stubModule(requireFromTest.resolve('../src/model/system'), {
            __esModule: true,
            default: {
                get: (key: string) => (key === 'server.allowInvite' ? true : ''),
            },
        });
        stubModule(requireFromTest.resolve('../src/model/setting'), {
            __esModule: true,
            DOMAIN_SETTINGS: [],
            DOMAIN_SETTINGS_BY_KEY: {},
            FLAG_DISABLED: 2,
            FLAG_SECRET: 4,
            FLAG_HIDDEN: 1,
        });
        stubModule(requireFromTest.resolve('../src/model/discussion'), {
            __esModule: true,
            flushNodes: async () => undefined,
            getNode: async () => null,
            addNode: async () => undefined,
        });

        const domainHandlerPath = requireFromTest.resolve('../src/handler/domain');
        delete requireFromTest.cache[domainHandlerPath];
        const domainHandlerMod = requireFromTest(domainHandlerPath) as typeof import('../src/handler/domain');
        const domainRoutes: Record<string, any> = {};
        let providedDomainApi: any = null;
        await domainHandlerMod.apply({
            Route: (name: string, _path: string, cls: any) => {
                domainRoutes[name] = cls;
            },
            inject: async (_deps: string[], fn: (c: any) => void) => {
                fn({ api: { provide: (api: any) => (providedDomainApi = api) } });
            },
        } as any);

        const DomainUserHandlerCtor = domainRoutes.domain_user;
        const DomainUserGroupHandlerCtor = domainRoutes.domain_group;
        const domainAdmin = makeActor(10, { perm: PERM.PERM_EDIT_DOMAIN });

        const duH = new DomainUserHandlerCtor();
        duH.domain = { _id: 'system', name: 'System', owner: 2 };
        duH.user = domainAdmin;
        const oplogBefore = oplogRows.length;

        let setUsersErr: Error | null = null;
        try {
            await duH.postSetUsers('system', [created.uid], 'teacher', true);
        } catch (err) {
            setUsersErr = err as Error;
        }
        expect(setUsersErr?.name).to.equal('ForbiddenError');
        expect(setUserRoleCalls).to.equal(0);
        expect(setJoinCalls).to.equal(0);
        expect(oplogRows.length).to.equal(oplogBefore);

        storedDomainUsers.push({ domainId: 'system', uid: created.uid, role: 'teacher', join: true });
        let kickErr: Error | null = null;
        try {
            await duH.postKick({ domainId: 'system' }, [created.uid]);
        } catch (err) {
            kickErr = err as Error;
        }
        expect(kickErr?.name).to.equal('ForbiddenError');
        expect(setUserRoleCalls).to.equal(0);
        expect(setJoinCalls).to.equal(0);
        expect(sentMessages).to.deep.equal([]);

        const grpH = new DomainUserGroupHandlerCtor();
        grpH.domain = { _id: 'system', name: 'System', owner: 2 };
        grpH.user = domainAdmin;
        let grpErr: Error | null = null;
        try {
            await grpH.postUpdate('system', 'team-a', [10, created.uid]);
        } catch (err) {
            grpErr = err as Error;
        }
        expect(grpErr?.name).to.equal('ForbiddenError');
        expect(updateGroupCalls).to.equal(0);

        let apiGrpErr: Error | null = null;
        try {
            await providedDomainApi['domain.group'](
                { domain: { _id: 'system' }, user: domainAdmin },
                { name: 'team-a', uids: [10, created.uid] },
            );
        } catch (err) {
            apiGrpErr = err as Error;
        }
        expect(apiGrpErr?.name).to.equal('ForbiddenError');
        expect(updateGroupCalls).to.equal(0);
    });

    it('rejects virtual account targets in setPidNamespaceMember, CourseEditHandler.postAssign, assignCourseOwnership, and ProblemModel draft/import paths', async () => {
        const vaMod = requireFromTest('../src/model/virtual-account') as typeof import('../src/model/virtual-account');
        const created = await vaMod.createVirtualAccount({
            domainId: 'system',
            actor: makeActor(2, { admin: true }),
            uname: '禁止协作虚拟号',
        });
        (global as any).Hydro.model.virtualAccount = vaMod.virtualAccountModel;
        const admin = makeActor(2, { admin: true, perm: PERM.PERM_ALL });

        // 1) setPidNamespaceMember rejects virtual targetUid
        const nsDocs: any[] = [
            {
                _id: new ObjectId(),
                domainId: 'system',
                namespaceId: 'ns-test',
                kind: 'custom',
                name: '测试空间',
                enabled: true,
                revision: 1,
                members: [],
                prefix: 'TST',
                start: 1,
                createdBy: 2,
                createdAt: new Date(),
                updatedAt: new Date(),
            },
        ];
        stubModule(requireFromTest.resolve('../src/service/db'), {
            __esModule: true,
            default: {
                collection: (name: string) => {
                    if (name === 'user') return fakeUserColl;
                    if (name === 'problem.pid_namespaces') {
                        return {
                            findOne: async (f: any) => nsDocs.find((d) => matchesFilter(d, f)) || null,
                            findOneAndUpdate: async () => {
                                throw new Error('must not mutate namespace');
                            },
                        };
                    }
                    return { find: () => makeCursor([]), findOne: async () => null, countDocuments: async () => 0 };
                },
            },
        });
        const nsPath = requireFromTest.resolve('../src/model/problem-pid-namespace');
        delete requireFromTest.cache[nsPath];
        const nsMod = requireFromTest(nsPath) as typeof import('../src/model/problem-pid-namespace');
        let nsErr: Error | null = null;
        try {
            await nsMod.setPidNamespaceMember({
                domainId: 'system',
                namespaceId: 'ns-test',
                expectedRevision: 1,
                targetUid: created.uid,
                role: 'author',
                editAll: false,
                user: admin as any,
                requestId: 'ns-virtual',
            });
        } catch (err) {
            nsErr = err as Error;
        }
        expect(nsErr?.name).to.equal('ValidationError');

        // 2) assignCourseOwnership & CourseEditHandler.postAssign reject virtual owner or maintainer
        const courseDoc = { _id: new ObjectId(), docId: new ObjectId(), domainId: 'system', docType: 40, kind: 'course', owner: 10, maintainer: [] as number[] };
        let courseUpdateCalls = 0;
        stubModule(requireFromTest.resolve('../src/model/document'), {
            __esModule: true,
            TYPE_TRAINING: 40,
            TYPE_CONTEST: 30,
            TYPE_PROBLEM: 10,
            coll: {
                findOneAndUpdate: async () => {
                    courseUpdateCalls += 1;
                    return courseDoc;
                },
            },
            get: async () => courseDoc,
            getMulti: () => makeCursor([]),
        });
        stubModule(requireFromTest.resolve('../src/model/teach-collaborator'), { __esModule: true });
        const trainingPath = requireFromTest.resolve('../src/model/training');
        delete requireFromTest.cache[trainingPath];
        const trainingMod = requireFromTest(trainingPath) as typeof import('../src/model/training');
        for (const badAssign of [
            { expectedOwner: 10, owner: created.uid, maintainer: [] },
            { expectedOwner: 10, owner: 10, maintainer: [created.uid] },
        ]) {
            let assignErr: Error | null = null;
            try {
                await trainingMod.assignCourseOwnership('system', courseDoc.docId, badAssign);
            } catch (err) {
                assignErr = err as Error;
            }
            expect(assignErr?.name).to.equal('ValidationError');
        }
        expect(courseUpdateCalls).to.equal(0);

        stubModule(requireFromTest.resolve('../src/model/user'), { __esModule: true, default: fakeUserModelBridge });
        stubModule(requireFromTest.resolve('../src/model/problem'), {
            __esModule: true,
            default: { assertProblemAclDomain: () => undefined },
        });
        stubModule(requireFromTest.resolve('../src/model/problem-access'), {
            __esModule: true,
            assertProblemBankSelection: async () => undefined,
        });
        stubModule(requireFromTest.resolve('../src/model/contest'), { __esModule: true });
        stubModule(requireFromTest.resolve('../src/model/storage'), { __esModule: true, default: {} });
        stubModule(requireFromTest.resolve('../src/model/system'), { __esModule: true, default: { get: () => '' } });
        stubModule(requireFromTest.resolve('../src/model/contextual-completion'), { __esModule: true, contextualCompletionService: {} });
        stubModule(requireFromTest.resolve('../src/model/course-portrait'), { __esModule: true, deleteCoursePortrait: async () => {}, isCoursePortraitPublished: async () => false });
        stubModule(requireFromTest.resolve('../src/model/course-video-progress'), { __esModule: true, deleteCourseVideoProgress: async () => {}, loadUserCourseProgress: async () => ({}) });
        stubModule(requireFromTest.resolve('../src/model/practice-integrity'), { __esModule: true, practiceIntegrityService: {} });
        stubModule(requireFromTest.resolve('../src/lib/course-access'), { __esModule: true, assertCourseAccessible: async () => {}, canManageCourse: () => true, courseAssignsUserGroups: () => false, courseUserGroupIds: () => [], isCourseHidden: () => false });
        stubModule(requireFromTest.resolve('../src/lib/teach-access'), { __esModule: true, canCreateTeachType: () => true, canManageTeachContainer: () => true });
        const courseHandlerPath = requireFromTest.resolve('../src/handler/course');
        delete requireFromTest.cache[courseHandlerPath];
        const courseRoutes: Record<string, any> = {};
        await (requireFromTest(courseHandlerPath) as typeof import('../src/handler/course')).apply({
            Route: (name: string, _path: string, cls: any) => {
                courseRoutes[name] = cls;
            },
        } as any);
        const CourseEditCtor = courseRoutes.course_edit;
        for (const [nextOwner, nextMaintainers] of [
            [created.uid, []],
            [10, [created.uid]],
        ] as Array<[number, number[]]>) {
            const ch = new CourseEditCtor();
            ch.domain = { _id: 'system' };
            ch.user = admin;
            let chErr: Error | null = null;
            try {
                await ch.postAssign('system', courseDoc.docId, 10, nextOwner, nextMaintainers);
            } catch (err) {
                chErr = err as Error;
            }
            expect(chErr?.name).to.equal('ValidationError');
        }
        expect(courseUpdateCalls).to.equal(0);
    });
});
