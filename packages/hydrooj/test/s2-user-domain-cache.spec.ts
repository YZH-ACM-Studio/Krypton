import { expect } from 'chai';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Context } from 'cordis';

const hydro = {
    model: {} as Record<string, any>,
    script: {},
    locales: {},
    ui: {},
    error: {},
    module: { hash: {} },
};
(global as any).Hydro = hydro;
const { PERM, PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');

const Module = require('module');

const events: string[] = [];
let failNextDbWrite: string | null = null;
let groupFindCount = 0;

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        const value = doc[key];
        if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
            if ('$in' in expected) return expected.$in.includes(value);
            if ('$exists' in expected) return (value !== undefined) === Boolean(expected.$exists);
        }
        if (Array.isArray(value) && !Array.isArray(expected)) {
            return value.includes(expected);
        }
        return value === expected;
    });
}

class TrackingCollection {
    docs: Record<string, any>[] = [];
    constructor(private readonly name: string) {}

    private maybeFail(op: string) {
        if (failNextDbWrite === `${this.name}.${op}`) {
            failNextDbWrite = null;
            throw new Error(`simulated db failure on ${this.name}.${op}`);
        }
    }

    async findOne(filter: Record<string, any>) {
        const found = this.docs.find((d) => matchesFilter(d, filter));
        return found ? structuredClone(found) : null;
    }

    find(filter: Record<string, any> = {}) {
        const name = this.name;
        const rows = this.docs.filter((d) => matchesFilter(d, filter)).map((d) => structuredClone(d));
        const cursor: any = {
            project() {
                return cursor;
            },
            sort() {
                return cursor;
            },
            limit() {
                return cursor;
            },
            async toArray() {
                if (name === 'user.group') groupFindCount++;
                return rows;
            },
        };
        return cursor;
    }

    async insertOne(doc: Record<string, any>) {
        this.maybeFail('insertOne');
        events.push(`db:${this.name}.insertOne`);
        this.docs.push(structuredClone(doc));
        return { acknowledged: true, insertedId: doc._id };
    }

    async updateOne(filter: Record<string, any>, update: Record<string, any>, options?: { upsert?: boolean }) {
        this.maybeFail('updateOne');
        events.push(`db:${this.name}.updateOne`);
        let found = this.docs.find((d) => matchesFilter(d, filter));
        if (!found && options?.upsert) {
            found = { ...filter };
            this.docs.push(found);
        }
        if (!found) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        if (update.$set) Object.assign(found, structuredClone(update.$set));
        if (update.$unset) {
            for (const key of Object.keys(update.$unset)) delete found[key];
        }
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }

    async updateMany(filter: Record<string, any>, update: Record<string, any>, options?: { upsert?: boolean }) {
        this.maybeFail('updateMany');
        events.push(`db:${this.name}.updateMany`);
        const matched = this.docs.filter((d) => matchesFilter(d, filter));
        for (const doc of matched) {
            if (update.$set) Object.assign(doc, structuredClone(update.$set));
            if (update.$inc) {
                for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + (v as number);
            }
        }
        if (!matched.length && options?.upsert && filter.uid?.$in) {
            for (const uid of filter.uid.$in) {
                const created = { domainId: filter.domainId, uid, ...(update.$set ? structuredClone(update.$set) : {}) };
                this.docs.push(created);
            }
        }
        return { matchedCount: matched.length, modifiedCount: matched.length };
    }

    async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>, options?: { upsert?: boolean; returnDocument?: string }) {
        this.maybeFail('findOneAndUpdate');
        events.push(`db:${this.name}.findOneAndUpdate`);
        let found = this.docs.find((d) => matchesFilter(d, filter));
        if (!found && options?.upsert) {
            found = { ...filter };
            this.docs.push(found);
        }
        if (!found) return null;
        if (update.$set) Object.assign(found, structuredClone(update.$set));
        if (update.$unset) {
            for (const key of Object.keys(update.$unset)) delete found[key];
        }
        if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) found[k] = (found[k] || 0) + (v as number);
        }
        return structuredClone(found);
    }

    async deleteOne(filter: Record<string, any>) {
        this.maybeFail('deleteOne');
        events.push(`db:${this.name}.deleteOne`);
        const idx = this.docs.findIndex((d) => matchesFilter(d, filter));
        if (idx < 0) return { deletedCount: 0 };
        this.docs.splice(idx, 1);
        return { deletedCount: 1 };
    }

    async deleteMany(filter: Record<string, any>) {
        this.maybeFail('deleteMany');
        events.push(`db:${this.name}.deleteMany`);
        const countBefore = this.docs.length;
        this.docs = this.docs.filter((d) => !matchesFilter(d, filter));
        return { deletedCount: countBefore - this.docs.length };
    }

    async bulkWrite(ops: Array<{ updateOne?: { filter: Record<string, any>; update: Record<string, any>; upsert?: boolean } }>) {
        this.maybeFail('bulkWrite');
        events.push(`db:${this.name}.bulkWrite`);
        let modifiedCount = 0;
        let upsertedCount = 0;
        for (const op of ops) {
            if (!op.updateOne) continue;
            const { filter, update, upsert } = op.updateOne;
            let found = this.docs.find((d) => matchesFilter(d, filter));
            if (!found && upsert) {
                found = { ...filter };
                this.docs.push(found);
                upsertedCount++;
            } else if (found) {
                modifiedCount++;
            }
            if (found && update.$set) Object.assign(found, structuredClone(update.$set));
        }
        return { acknowledged: true, modifiedCount, upsertedCount };
    }

    async countDocuments(filter: Record<string, any>) {
        return this.docs.filter((d) => matchesFilter(d, filter)).length;
    }
}

const collections = new Map<string, TrackingCollection>();
function getColl(name: string) {
    let c = collections.get(name);
    if (!c) {
        c = new TrackingCollection(name);
        collections.set(name, c);
    }
    return c;
}

const app = new Context() as any;
app.broadcast = (event: string, ...args: unknown[]) => {
    events.push(`broadcast:${event}`);
    return app.parallel(event, ...args);
};
(global as any).app = app;

const dbPath = require.resolve('../src/service/db.ts');
const busPath = require.resolve('../src/service/bus.ts');
const userPath = require.resolve('../src/model/user.ts');
const domainPath = require.resolve('../src/model/domain.ts');
const settingPath = require.resolve('../src/model/setting.ts');
const systemPath = require.resolve('../src/model/system.ts');
const tokenPath = require.resolve('../src/model/token.ts');

const originalLoad = Module._load;
const cacheBefore = new Set(Object.keys(require.cache));

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const resolved = (() => {
        try {
            return Module._resolveFilename(request, parent, isMain);
        } catch {
            return request;
        }
    })();
    if (resolved === dbPath) {
        return {
            __esModule: true,
            default: {
                collection: getColl,
                ensureIndexes: async () => undefined,
            },
        };
    }
    if (resolved === busPath) {
        return {
            __esModule: true,
            default: app,
            parallelAllSettled: async (event: string, ...args: unknown[]) => app.parallel(event, ...args),
        };
    }
    if (resolved === settingPath) {
        return {
            SETTINGS_BY_KEY: {},
            DOMAIN_USER_SETTINGS_BY_KEY: {},
            FLAG_PUBLIC: 1,
            FLAG_PRIVATE: 2,
        };
    }
    if (resolved === systemPath) {
        return {
            __esModule: true,
            default: { get: () => '' },
        };
    }
    if (resolved === tokenPath) {
        return {
            __esModule: true,
            default: { delByUid: async () => undefined },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let UserModel: typeof import('../src/model/user').default;
let UserClass: typeof import('../src/model/user').User;
let deleteUserCache: typeof import('../src/model/user').deleteUserCache;
let DomainModel: typeof import('../src/model/domain').default;
let applyDomain: typeof import('../src/model/domain').apply;

try {
    for (const p of [userPath, domainPath]) delete require.cache[p];
    const userMod = require(userPath);
    const domainMod = require(domainPath);
    UserModel = userMod.default;
    UserClass = userMod.User;
    deleteUserCache = userMod.deleteUserCache;
    DomainModel = domainMod.default;
    applyDomain = domainMod.apply;
} finally {
    Module._load = originalLoad;
}

after(() => {
    for (const key of Object.keys(require.cache)) {
        if (!cacheBefore.has(key)) delete require.cache[key];
    }
});

function seedFixtures() {
    getColl('domain').docs = [
        {
            _id: 'd1',
            lower: 'd1',
            owner: 42,
            name: 'Domain 1',
            bulletin: '',
            avatar: '',
            roles: {
                default: (PERM.PERM_VIEW | PERM.PERM_EDIT_DOMAIN).toString(),
            },
            host: ['old.oj.test'],
        },
    ];
    getColl('domain.user').docs = [
        { domainId: 'd1', uid: 42, role: 'default', join: true },
        { domainId: 'd1', uid: 43, role: 'default', join: true },
    ];
    getColl('user').docs = [
        {
            _id: 42,
            uname: 'Alice',
            unameLower: 'alice',
            mail: 'alice@example.com',
            mailLower: 'alice@example.com',
            salt: 's',
            hash: 'h',
            hashType: 'hydro',
            priv: PRIV.PRIV_USER_PROFILE,
            regat: new Date(),
            loginat: new Date(),
            ip: ['127.0.0.1'],
            loginip: '127.0.0.1',
            avatar: 'gravatar:alice@example.com',
        },
        {
            _id: 43,
            uname: 'Bob',
            unameLower: 'bob',
            mail: 'bob@example.com',
            mailLower: 'bob@example.com',
            salt: 's',
            hash: 'h',
            hashType: 'hydro',
            priv: PRIV.PRIV_USER_PROFILE,
            regat: new Date(),
            loginat: new Date(),
            ip: ['127.0.0.1'],
            loginip: '127.0.0.1',
            avatar: 'gravatar:bob@example.com',
        },
    ];
    getColl('user.group').docs = [
        { domainId: 'd1', name: 'class-a', uids: [42] },
    ];
}

describe('S2 UserModel and DomainModel cache integrity', () => {
    before(async () => {
        await applyDomain(app);
    });

    beforeEach(async () => {
        events.length = 0;
        failNextDbWrite = null;
        groupFindCount = 0;
        UserModel.cache.clear();
        await app.parallel('domain/delete-cache', 'd1', ['old.oj.test', 'new.oj.test']);
        seedFixtures();
        events.length = 0;
    });

    it('defaults User.group to [] and populates groups on cold-cache getByUname/getByEmail without poisoning id/ cache', async () => {
        const bare = new UserClass(UserModel.defaultUser, {});
        expect(bare.group).to.deep.equal([]);

        // Cold-cache getByUname must load groups and populate cache cleanly
        const byName = await UserModel.getByUname('d1', 'Alice');
        expect(byName).to.not.equal(null);
        expect(byName!.group).to.include('class-a');
        expect(byName!.group).to.include('42');
        expect(groupFindCount).to.equal(1);

        // Subsequent getById hits cache and preserves group membership (no undefined crash)
        const byIdAfterName = await UserModel.getById('d1', 42);
        expect(byIdAfterName.group).to.include('class-a');
        expect(byIdAfterName.group.includes('class-a')).to.equal(true);
        expect(groupFindCount).to.equal(1);

        // Cold-cache getByEmail must also load groups
        deleteUserCache(true);
        const byEmail = await UserModel.getByEmail('d1', 'alice@example.com');
        expect(byEmail.group).to.include('class-a');
        expect(byEmail.group).to.include('42');
        expect(groupFindCount).to.equal(2);
    });

    it('isolates restricted scope in getById from normal PERM_ALL cache in both cold and warm orders', async () => {
        // Order 1: cold cache with restricted scope must NOT poison subsequent PERM_ALL session
        const restrictedCold = await UserModel.getById('d1', 42, PERM.PERM_VIEW);
        expect(restrictedCold.scope).to.equal(PERM.PERM_VIEW);
        expect(restrictedCold.hasPerm(PERM.PERM_VIEW)).to.equal(true);
        expect(restrictedCold.hasPerm(PERM.PERM_EDIT_DOMAIN)).to.equal(false);
        expect(restrictedCold.group).to.include('class-a');

        const fullAfterRestricted = await UserModel.getById('d1', 42, PERM.PERM_ALL);
        expect(fullAfterRestricted.scope).to.equal(PERM.PERM_ALL);
        expect(fullAfterRestricted.hasPerm(PERM.PERM_EDIT_DOMAIN)).to.equal(true);

        // Order 2: warm PERM_ALL cache must NOT bypass restricted scope
        const restrictedWarm = await UserModel.getById('d1', 42, PERM.PERM_VIEW.toString());
        expect(restrictedWarm.scope).to.equal(PERM.PERM_VIEW);
        expect(restrictedWarm.hasPerm(PERM.PERM_VIEW)).to.equal(true);
        expect(restrictedWarm.hasPerm(PERM.PERM_EDIT_DOMAIN)).to.equal(false);

        const zeroScope = await UserModel.getById('d1', 42, '0');
        expect(zeroScope.hasPerm(PERM.PERM_VIEW)).to.equal(false);

        // Base cache remains untouched with full scope
        const fullAgain = await UserModel.getById('d1', 42);
        expect(fullAgain.scope).to.equal(PERM.PERM_ALL);
        expect(fullAgain.hasPerm(PERM.PERM_EDIT_DOMAIN)).to.equal(true);
    });

    it('writes to DB before invalidating cache across UserModel and DomainModel mutations', async () => {
        // Warm cache
        await UserModel.getById('d1', 42);
        await DomainModel.get('d1');

        const checkOrder = async (label: string, fn: () => Promise<unknown>, dbOp: string, broadcastEvent: string) => {
            events.length = 0;
            await fn();
            const dbIdx = events.indexOf(`db:${dbOp}`);
            const bcIdx = events.indexOf(`broadcast:${broadcastEvent}`);
            expect(dbIdx, `${label} db op missing: ${events.join(',')}`).to.be.at.least(0);
            expect(bcIdx, `${label} broadcast missing: ${events.join(',')}`).to.be.at.least(0);
            expect(dbIdx, `${label} invalidated before DB write: ${events.join(',')}`).to.be.lessThan(bcIdx);
        };

        await checkOrder('UserModel.updateGroup', () => UserModel.updateGroup('d1', 'class-b', [42]), 'user.group.updateOne', 'user/delcache');
        await checkOrder('UserModel.delGroup', () => UserModel.delGroup('d1', 'class-b'), 'user.group.deleteOne', 'user/delcache');
        await checkOrder(
            'UserModel.setById(uname)',
            () => UserModel.setUname(42, 'Alice2'),
            'user.findOneAndUpdate',
            'user/delcache',
        );
        await checkOrder(
            'DomainModel.setUserRole(array)',
            () => DomainModel.setUserRole('d1', [42, 43], 'default', true),
            'domain.user.bulkWrite',
            'user/delcache',
        );
        await checkOrder(
            'DomainModel.setRoles',
            () => DomainModel.setRoles('d1', { helper: PERM.PERM_VIEW }),
            'domain.updateOne',
            'domain/delete-cache',
        );
        await checkOrder(
            'DomainModel.addRole',
            () => DomainModel.addRole('d1', 'ta', PERM.PERM_VIEW),
            'domain.updateOne',
            'domain/delete-cache',
        );
        await checkOrder(
            'DomainModel.setMultiUserInDomain',
            () => DomainModel.setMultiUserInDomain('d1', { uid: 42 }, { displayName: 'A' }),
            'domain.user.updateMany',
            'user/delcache',
        );
        await checkOrder(
            'DomainModel.setUserInDomain',
            () => DomainModel.setUserInDomain('d1', 42, { displayName: 'B' }),
            'domain.user.updateOne',
            'user/delcache',
        );
        await checkOrder(
            'DomainModel.updateUserInDomain',
            () => DomainModel.updateUserInDomain('d1', 42, { $set: { displayName: 'C' } }),
            'domain.user.updateOne',
            'user/delcache',
        );

        // If DB write fails, cache must not be invalidated and cached roles must not be mutated in place
        const cachedBefore = await DomainModel.get('d1');
        const rolesSnapshot = { ...cachedBefore!.roles };
        events.length = 0;
        failNextDbWrite = 'domain.updateOne';
        let failed = false;
        try {
            await DomainModel.addRole('d1', 'should-not-persist', PERM.PERM_ALL);
        } catch {
            failed = true;
        }
        expect(failed).to.equal(true);
        expect(events).to.deep.equal([]);
        expect((await DomainModel.get('d1'))!.roles).to.deep.equal(rolesSnapshot);
    });

    it('immediately invalidates old host:: and negatively-cached new host:: when domain.host changes', async () => {
        // Warm positive cache for old host and negative cache (null) for new host
        const oldBefore = await DomainModel.getByHost('old.oj.test');
        expect(oldBefore?._id).to.equal('d1');
        const newBefore = await DomainModel.getByHost('new.oj.test');
        expect(newBefore).to.equal(null);

        // Edit host to new.oj.test
        await DomainModel.edit('d1', { host: ['new.oj.test'] });

        // Old host must immediately stop resolving; new host must immediately resolve
        const oldAfter = await DomainModel.getByHost('old.oj.test');
        expect(oldAfter).to.equal(null);
        const newAfter = await DomainModel.getByHost('new.oj.test');
        expect(newAfter?._id).to.equal('d1');
        expect(newAfter?.host).to.deep.equal(['new.oj.test']);

        // Deleting the domain must also evict host::new.oj.test
        await DomainModel.del('d1');
        expect(await DomainModel.getByHost('new.oj.test')).to.equal(null);
    });
});
