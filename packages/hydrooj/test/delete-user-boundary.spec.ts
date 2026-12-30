import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { describe, it } from 'node:test';
import { ValidationError } from '../src/error';

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

const TYPE_PROBLEM = 10;
const TYPE_PROBLEM_SOLUTION = 11;
const TYPE_PROBLEM_LIST = 12;
const TYPE_DISCUSSION_NODE = 20;
const TYPE_DISCUSSION = 21;
const TYPE_DISCUSSION_REPLY = 22;
const TYPE_CONTEST = 30;
const TYPE_CONTEST_CLARIFICATION = 31;
const TYPE_CONTEST_PRINT = 32;
const TYPE_TRAINING = 40;

interface Store {
    document: Array<Record<string, any>>;
    'document.status': Array<Record<string, any>>;
    'domain.user': Array<Record<string, any>>;
    'user.group': Array<Record<string, any>>;
    record: Array<Record<string, any>>;
    'record.stat': Array<Record<string, any>>;
    'record.history': Array<Record<string, any>>;
    message: Array<Record<string, any>>;
}

function sameValue(a: unknown, b: unknown): boolean {
    if (a instanceof ObjectId || b instanceof ObjectId) return String(a) === String(b);
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, idx) => sameValue(item, b[idx]));
    }
    return a === b;
}

function matchesField(actual: unknown, cond: unknown): boolean {
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof ObjectId)) {
        const ops = cond as Record<string, any>;
        let matched = true;
        if ('$in' in ops) {
            const list = ops.$in as unknown[];
            matched = matched && (Array.isArray(actual) ? actual.some((v) => list.some((x) => sameValue(v, x))) : list.some((x) => sameValue(actual, x)));
        }
        if ('$eq' in ops) {
            matched = matched && sameValue(actual, ops.$eq);
        }
        if ('$size' in ops) {
            matched = matched && Array.isArray(actual) && actual.length === ops.$size;
        }
        if ('$not' in ops) {
            const sub = ops.$not as Record<string, any>;
            if ('$type' in sub && sub.$type === 'array') {
                matched = matched && !Array.isArray(actual);
            }
        }
        return matched;
    }
    if (Array.isArray(cond)) {
        return sameValue(actual, cond);
    }
    if (Array.isArray(actual)) {
        return actual.some((item) => sameValue(item, cond));
    }
    return sameValue(actual, cond);
}

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
    return Object.entries(filter).every(([key, value]) => {
        if (key === '$or') return (value as Array<Record<string, any>>).some((sub) => matchesFilter(doc, sub));
        return matchesField(doc[key], value);
    });
}

function makeDb(store: Store, opLog: string[]) {
    return {
        collection(name: keyof Store) {
            const rows = () => store[name];
            return {
                async findOne(filter: Record<string, any>) {
                    const found = rows().find((doc) => matchesFilter(doc, filter));
                    return found ? { ...found } : null;
                },
                find(filter: Record<string, any>) {
                    const matched = rows().filter((doc) => matchesFilter(doc, filter)).map((doc) => ({ ...doc }));
                    return {
                        async toArray() {
                            return matched;
                        },
                        async *[Symbol.asyncIterator]() {
                            for (const item of matched) yield item;
                        },
                    };
                },
                async deleteMany(filter: Record<string, any>) {
                    opLog.push(`${name}.deleteMany`);
                    const before = rows().length;
                    store[name] = rows().filter((doc) => !matchesFilter(doc, filter));
                    return { deletedCount: before - store[name].length };
                },
                async updateMany(filter: Record<string, any>, update: Record<string, any>) {
                    opLog.push(`${name}.updateMany`);
                    let modifiedCount = 0;
                    for (const doc of rows()) {
                        if (!matchesFilter(doc, filter)) continue;
                        if (update.$pull) {
                            for (const [field, val] of Object.entries(update.$pull)) {
                                if (Array.isArray(doc[field])) {
                                    const before = doc[field].length;
                                    doc[field] = doc[field].filter((item: unknown) => !sameValue(item, val));
                                    if (doc[field].length !== before) modifiedCount++;
                                }
                            }
                        }
                    }
                    return { modifiedCount };
                },
            };
        },
    };
}

function loadDeleteUserHarness(options: { store: Store; udoc?: Record<string, any> | null }) {
    const deleteUserPath = require.resolve('../src/script/deleteUser.ts');
    const originalLoad = Module._load;
    const opLog: string[] = [];
    const tokenDeleted: number[] = [];
    const privUpdates: Array<{ uid: number; priv: number }> = [];
    const cacheInvalidations: unknown[] = [];

    const dbStub = makeDb(options.store, opLog);
    const userStub = {
        async getById(_domainId: string, uid: number) {
            return options.udoc && options.udoc._id === uid ? options.udoc : null;
        },
        async setPriv(uid: number, priv: number) {
            opLog.push('user.setPriv');
            privUpdates.push({ uid, priv });
            return options.udoc && options.udoc._id === uid ? { ...options.udoc, priv } : null;
        },
    };
    const deleteUserCache = (arg: unknown) => {
        opLog.push('deleteUserCache');
        cacheInvalidations.push(arg);
        return true;
    };

    Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        if (parent?.filename === deleteUserPath) {
            if (request === '../service/db') return { __esModule: true, default: dbStub };
            if (request === '../model/document') {
                return {
                    TYPE_PROBLEM,
                    TYPE_PROBLEM_SOLUTION,
                    TYPE_PROBLEM_LIST,
                    TYPE_DISCUSSION_NODE,
                    TYPE_DISCUSSION,
                    TYPE_DISCUSSION_REPLY,
                    TYPE_CONTEST,
                    TYPE_CONTEST_CLARIFICATION,
                    TYPE_CONTEST_PRINT,
                    TYPE_TRAINING,
                };
            }
            if (request === '../model/builtin') return { PRIV: { PRIV_NONE: 0 } };
            if (request === '../model/token') {
                return {
                    __esModule: true,
                    default: {
                        async delByUid(uid: number) {
                            opLog.push('token.delByUid');
                            tokenDeleted.push(uid);
                        },
                    },
                };
            }
            if (request === '../model/user') {
                return { __esModule: true, default: userStub, deleteUserCache };
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    const saved = require.cache[deleteUserPath];
    delete require.cache[deleteUserPath];
    let mod: typeof import('../src/script/deleteUser');
    try {
        mod = require(deleteUserPath);
    } finally {
        Module._load = originalLoad;
        if (saved) require.cache[deleteUserPath] = saved;
        else delete require.cache[deleteUserPath];
    }

    return { mod, opLog, tokenDeleted, privUpdates, cacheInvalidations };
}

function emptyStore(): Store {
    return {
        document: [],
        'document.status': [],
        'domain.user': [],
        'user.group': [],
        record: [],
        'record.stat': [],
        'record.history': [],
        message: [],
    };
}

describe('ARCH-004 deleteUser shared-asset boundary & complete cleanup', { concurrency: false }, () => {
    it('fails closed in both assertUserHasNoSharedAssets and runCleanUserEffect for every shared asset type', async () => {
        for (const docType of [TYPE_PROBLEM, TYPE_CONTEST, TYPE_TRAINING, TYPE_DISCUSSION_NODE]) {
            const store = emptyStore();
            store.document.push(
                { _id: new ObjectId(), domainId: 'system', docType, docId: 1001, owner: 42 },
                { _id: new ObjectId(), domainId: 'system', docType: TYPE_PROBLEM_SOLUTION, docId: new ObjectId(), owner: 42 },
            );
            store.record.push({ _id: new ObjectId(), domainId: 'system', uid: 42 });
            const { mod, opLog, tokenDeleted, privUpdates } = loadDeleteUserHarness({
                store,
                udoc: { _id: 42, uname: 'alice', mail: 'alice@example.edu' },
            });

            let err: unknown;
            try {
                await mod.runCleanUserEffect({ uid: 42 });
            } catch (caught) {
                err = caught;
            }
            expect(err, `docType=${docType}`).to.be.instanceOf(ValidationError);
            expect(opLog).to.deep.equal([]);
            expect(store.document).to.have.lengthOf(2);
            expect(store.record).to.have.lengthOf(1);
            expect(tokenDeleted).to.deep.equal([]);
            expect(privUpdates).to.deep.equal([]);
        }
    });

    it('deletes only whitelisted personal docs and completely cleans status, records, history, stats, domain.user, user.group, messages, tokens, and privs', async () => {
        const uid = 42;
        const otherUid = 99;
        const rid1 = new ObjectId();
        const rid2 = new ObjectId();
        const otherRid = new ObjectId();
        const store = emptyStore();

        // Personal deletable documents owned by uid + an unknown docType (must NOT be deleted by naked { owner: uid }) + other user's doc
        for (const docType of [
            TYPE_PROBLEM_SOLUTION,
            TYPE_PROBLEM_LIST,
            TYPE_DISCUSSION,
            TYPE_DISCUSSION_REPLY,
            TYPE_CONTEST_CLARIFICATION,
            TYPE_CONTEST_PRINT,
        ]) {
            store.document.push({ _id: new ObjectId(), domainId: 'system', docType, docId: new ObjectId(), owner: uid });
        }
        store.document.push(
            { _id: new ObjectId(), domainId: 'system', docType: 999, docId: new ObjectId(), owner: uid },
            { _id: new ObjectId(), domainId: 'system', docType: TYPE_DISCUSSION, docId: new ObjectId(), owner: otherUid },
        );

        store['document.status'].push(
            { _id: new ObjectId(), domainId: 'system', uid },
            { _id: new ObjectId(), domainId: 'system', uid: otherUid },
        );
        store.record.push(
            { _id: rid1, domainId: 'system', uid },
            { _id: rid2, domainId: 'system', uid },
            { _id: otherRid, domainId: 'system', uid: otherUid },
        );
        store['record.stat'].push(
            { _id: rid1, domainId: 'system', pid: 1, uid },
            { _id: otherRid, domainId: 'system', pid: 1, uid: otherUid },
        );
        store['record.history'].push(
            { _id: new ObjectId(), rid: rid1 },
            { _id: new ObjectId(), rid: rid2 },
            { _id: new ObjectId(), rid: otherRid },
        );
        store['domain.user'].push(
            { _id: new ObjectId(), domainId: 'system', uid, role: 'default' },
            { _id: new ObjectId(), domainId: 'schoolA', uid, role: 'student' },
            { _id: new ObjectId(), domainId: 'system', uid: otherUid, role: 'default' },
        );
        store['user.group'].push(
            { _id: new ObjectId(), domainId: 'system', name: 'class-1', uids: [uid, otherUid] },
            { _id: new ObjectId(), domainId: 'schoolA', name: 'solo', uids: [uid] },
        );
        store.message.push(
            { _id: new ObjectId(), from: uid, to: [otherUid], content: 'sent-by-uid', flag: 1 },
            { _id: new ObjectId(), from: 1, to: [uid], content: 'direct-array-to-uid', flag: 1 },
            { _id: new ObjectId(), from: 1, to: uid, content: 'legacy-scalar-to-uid', flag: 1 },
            { _id: new ObjectId(), from: 1, to: [uid, otherUid], readBy: [uid, otherUid], content: 'broadcast', flag: 1 },
            { _id: new ObjectId(), from: 1, to: [otherUid], readBy: [otherUid], content: 'other-only', flag: 1 },
        );

        const udoc = { _id: uid, uname: 'alice', mail: 'alice@example.edu' };
        const { mod, opLog, tokenDeleted, privUpdates, cacheInvalidations } = loadDeleteUserHarness({ store, udoc });

        const ok = await mod.runCleanUserEffect({ uid });
        expect(ok).to.equal(true);

        // Only unknown docType (999) and otherUid's discussion survive; all 6 personal types deleted
        expect(store.document.map((d) => ({ owner: d.owner, docType: d.docType }))).to.deep.equal([
            { owner: uid, docType: 999 },
            { owner: otherUid, docType: TYPE_DISCUSSION },
        ]);
        expect(store['document.status'].map((d) => d.uid)).to.deep.equal([otherUid]);
        expect(store.record.map((d) => d._id)).to.deep.equal([otherRid]);
        expect(store['record.stat'].map((d) => d.uid)).to.deep.equal([otherUid]);
        expect(store['record.history'].map((d) => d.rid)).to.deep.equal([otherRid]);
        expect(opLog.indexOf('record.history.deleteMany')).to.be.lessThan(opLog.indexOf('record.deleteMany'));

        expect(store['domain.user'].map((d) => d.uid)).to.deep.equal([otherUid]);
        expect(store['user.group'].map((g) => ({ name: g.name, uids: g.uids }))).to.deep.equal([
            { name: 'class-1', uids: [otherUid] },
            { name: 'solo', uids: [] },
        ]);
        expect(cacheInvalidations.length).to.be.at.least(1);

        // Broadcast message must survive for otherUid with uid removed from to and readBy
        expect(store.message.map((m) => ({ content: m.content, to: m.to, readBy: m.readBy }))).to.deep.equal([
            { content: 'broadcast', to: [otherUid], readBy: [otherUid] },
            { content: 'other-only', to: [otherUid], readBy: [otherUid] },
        ]);

        expect(tokenDeleted).to.deep.equal([uid]);
        expect(privUpdates).to.deep.equal([{ uid, priv: 0 }]);
    });

    function loadUserDeleteHandlerHarness() {
        const userHandlerPath = require.resolve('../src/handler/user.ts');
        const originalLoad = Module._load;
        let hasSharedAsset = true;
        let scheduleRecord: unknown = { _id: new ObjectId('64d000000000000000000001') };
        const scheduleAdds: unknown[] = [];
        const scheduleGets: unknown[] = [];
        const userSetCalls: Array<{ uid: number; patch: unknown; unset?: unknown }> = [];

        const noopDecorator = () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
        const fakeModel = new Proxy({}, { get: (_t, key) => (key === '__esModule' ? true : key === 'default' ? {} : () => undefined) });

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === userHandlerPath) {
                if (request === '../script/deleteUser') {
                    return {
                        async assertUserHasNoSharedAssets(uid: number) {
                            if (hasSharedAsset) throw new ValidationError('uid', null, `shared asset owned by ${uid}`);
                        },
                    };
                }
                if (request === '../model/schedule') {
                    return {
                        __esModule: true,
                        default: {
                            async get(id: unknown) {
                                scheduleGets.push(id);
                                return scheduleRecord;
                            },
                            async add(doc: unknown) {
                                scheduleAdds.push(doc);
                                return new ObjectId('64d000000000000000000001');
                            },
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            async setById(uid: number, patch: unknown, unset?: unknown) {
                                userSetCalls.push({ uid, patch, unset });
                            },
                        },
                        deleteUserCache: () => true,
                    };
                }
                if (request === '../service/server') {
                    return {
                        Handler: class Handler {
                            url(name: string) {
                                return name === 'user_delete' ? '/user/delete' : '/';
                            }
                        },
                        param: noopDecorator,
                        post: noopDecorator,
                        Query: noopDecorator,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/builtin') {
                    return { PERM: { PERM_ALL: 1n }, PRIV: { PRIV_USER_PROFILE: 1, PRIV_EDIT_SYSTEM: 2, PRIV_REGISTER_USER: 4 }, STATUS: {} };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return fakeModel;
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const saved = require.cache[userHandlerPath];
        delete require.cache[userHandlerPath];
        let UserDeleteHandler: any;
        try {
            UserDeleteHandler = require(userHandlerPath).UserDeleteHandler;
        } finally {
            Module._load = originalLoad;
            if (saved) require.cache[userHandlerPath] = saved;
            else delete require.cache[userHandlerPath];
        }

        return {
            UserDeleteHandler,
            setHasSharedAsset: (v: boolean) => { hasSharedAsset = v; },
            setScheduleRecord: (v: unknown) => { scheduleRecord = v; },
            scheduleAdds,
            scheduleGets,
            userSetCalls,
        };
    }

    it('blocks UserDeleteHandler.post before creating a schedule or setting user.del when shared assets exist', async () => {
        const { UserDeleteHandler, setHasSharedAsset, setScheduleRecord, scheduleAdds, scheduleGets, userSetCalls } = loadUserDeleteHandlerHarness();

        const makeHandler = (del?: ObjectId) => {
            const h = new UserDeleteHandler();
            h.user = {
                _id: 42,
                del,
                checkPassword: async () => undefined,
            };
            h.response = {};
            return h;
        };

        // 1. User owns shared asset -> rejected before schedule & user.del
        const blocked = makeHandler();
        let caught: unknown;
        try {
            await blocked.post({ password: 'secret' });
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(ValidationError);
        expect(scheduleAdds).to.have.lengthOf(0);
        expect(userSetCalls).to.have.lengthOf(0);

        // 2. User owns no shared asset -> schedules cleanUserEffect and writes user.del
        setHasSharedAsset(false);
        const allowed = makeHandler();
        await allowed.post({ password: 'secret' });
        expect(scheduleAdds).to.have.lengthOf(1);
        expect((scheduleAdds[0] as any).id).to.equal('cleanUserEffect');
        expect((scheduleAdds[0] as any).args).to.deep.equal({ uid: 42 });
        expect(userSetCalls).to.have.lengthOf(1);
        expect(allowed.response.template).to.equal('user_delete_pending.html');

        // 3. Active schedule still exists -> get() & post() preserve pending state without unsetting user.del
        const activeId = new ObjectId('64d000000000000000000002');
        setScheduleRecord({ _id: activeId });
        userSetCalls.length = 0;
        scheduleAdds.length = 0;
        scheduleGets.length = 0;
        const activeGet = makeHandler(activeId);
        await activeGet.get();
        expect(activeGet.response.template).to.equal('user_delete_pending.html');
        expect(userSetCalls).to.have.lengthOf(0);
        const activePost = makeHandler(activeId);
        await activePost.post({ password: 'secret' });
        expect(activePost.response.template).to.equal('user_delete_pending.html');
        expect(scheduleAdds).to.have.lengthOf(0);
        expect(userSetCalls).to.have.lengthOf(0);

        // 4. Stale user.del whose schedule was already consumed/deleted -> get() & post() clear del and recover (#219:G01-02)
        const staleId = new ObjectId('64d000000000000000000009');
        setScheduleRecord(null);
        userSetCalls.length = 0;
        scheduleAdds.length = 0;
        scheduleGets.length = 0;
        const staleGet = makeHandler(staleId);
        await staleGet.get();
        expect(scheduleGets).to.have.lengthOf(1);
        expect(userSetCalls[0]).to.deep.equal({ uid: 42, patch: undefined, unset: { del: '' } });
        expect(staleGet.user.del).to.equal(undefined);
        expect(staleGet.response.template).to.equal('user_delete.html');
        expect(staleGet.response.body.pending).to.equal(false);

        userSetCalls.length = 0;
        scheduleAdds.length = 0;
        scheduleGets.length = 0;
        const stalePost = makeHandler(staleId);
        await stalePost.post({ password: 'secret' });
        expect(scheduleGets).to.have.lengthOf(1);
        expect(userSetCalls[0]).to.deep.equal({ uid: 42, patch: undefined, unset: { del: '' } });
        expect(scheduleAdds).to.have.lengthOf(1);
        expect(userSetCalls[1]).to.deep.equal({ uid: 42, patch: { del: new ObjectId('64d000000000000000000001') }, unset: undefined });
        expect(stalePost.response.template).to.equal('user_delete_pending.html');
    });

    it('rejects worker execution if a user acquired a shared asset during the grace period', async () => {
        const store = emptyStore();
        const taskId = new ObjectId();
        store.document.push({ _id: new ObjectId(), domainId: 'system', docType: TYPE_CONTEST, docId: new ObjectId(), owner: 55 });
        const { mod, opLog } = loadDeleteUserHarness({
            store,
            udoc: { _id: 55, uname: 'bob', mail: 'bob@example.edu', del: taskId },
        });
        let registeredScriptName = '';
        let workerHandler: ((task: any) => Promise<void>) | null = null;
        mod.apply({
            addScript(name: string) {
                registeredScriptName = name;
            },
            inject(_deps: string[], fn: (c: any) => void) {
                fn({
                    worker: {
                        addHandler(type: string, handler: (task: any) => Promise<void>) {
                            if (type === 'script') workerHandler = handler;
                        },
                    },
                });
            },
        } as any);
        expect(registeredScriptName).to.equal('cleanUserEffect');
        expect(workerHandler).to.be.a('function');
        let err: unknown;
        try {
            await workerHandler!({ _id: taskId, id: 'cleanUserEffect', args: { uid: 55 } });
        } catch (caught) {
            err = caught;
        }
        expect(err).to.be.instanceOf(ValidationError);
        expect(opLog).to.deep.equal([]);
    });

    it('reads and clears real User._udoc.del when own user.del is undefined in UserDeleteHandler and cleanUserEffect worker (P49-08)', async () => {
        const { UserDeleteHandler, setHasSharedAsset, setScheduleRecord, scheduleAdds, scheduleGets, userSetCalls } = loadUserDeleteHandlerHarness();
        setHasSharedAsset(false);
        const makeRealShapedUserHandler = (delId?: ObjectId) => {
            const h = new UserDeleteHandler();
            h.user = {
                _id: 42,
                _udoc: delId ? { _id: 42, del: delId } : { _id: 42 },
                checkPassword: async () => undefined,
            };
            h.response = {};
            return h;
        };

        // 1. Active schedule stored on _udoc.del -> get() & post() detect pending without duplicate schedule
        const activeId = new ObjectId('64d000000000000000000012');
        setScheduleRecord({ _id: activeId });
        const activeGet = makeRealShapedUserHandler(activeId);
        await activeGet.get();
        expect(scheduleGets).to.have.lengthOf(1);
        expect(activeGet.response.template).to.equal('user_delete_pending.html');
        expect(activeGet.response.body).to.deep.equal({ pending: true, scheduleId: activeId });
        expect(userSetCalls).to.have.lengthOf(0);

        const activePost = makeRealShapedUserHandler(activeId);
        await activePost.post({ password: 'secret' });
        expect(activePost.response.template).to.equal('user_delete_pending.html');
        expect(scheduleAdds).to.have.lengthOf(0);

        // 2. Stale schedule on _udoc.del -> get() clears MongoDB del + _udoc.del; post() clears and reschedules
        const staleId = new ObjectId('64d000000000000000000019');
        setScheduleRecord(null);
        scheduleGets.length = 0;
        userSetCalls.length = 0;
        const staleGet = makeRealShapedUserHandler(staleId);
        await staleGet.get();
        expect(scheduleGets).to.have.lengthOf(1);
        expect(userSetCalls[0]).to.deep.equal({ uid: 42, patch: undefined, unset: { del: '' } });
        expect(staleGet.user._udoc.del).to.equal(undefined);
        expect(staleGet.response.template).to.equal('user_delete.html');
        expect(staleGet.response.body.pending).to.equal(false);

        scheduleGets.length = 0;
        userSetCalls.length = 0;
        scheduleAdds.length = 0;
        const stalePost = makeRealShapedUserHandler(staleId);
        await stalePost.post({ password: 'secret' });
        expect(scheduleGets).to.have.lengthOf(1);
        expect(userSetCalls[0]).to.deep.equal({ uid: 42, patch: undefined, unset: { del: '' } });
        expect(stalePost.user._udoc.del).to.equal(undefined);
        expect(scheduleAdds).to.have.lengthOf(1);
        expect(userSetCalls[1]).to.deep.equal({ uid: 42, patch: { del: new ObjectId('64d000000000000000000001') }, unset: undefined });
        expect(stalePost.response.template).to.equal('user_delete_pending.html');

        // 3. cleanUserEffect worker with real User shape (_udoc.del set, top-level del undefined)
        const taskId = new ObjectId('64d000000000000000000021');
        const store = emptyStore();
        store['domain.user'].push({ _id: new ObjectId(), domainId: 'system', uid: 77, role: 'default' });
        const { mod, tokenDeleted, privUpdates } = loadDeleteUserHarness({
            store,
            udoc: { _id: 77, uname: 'carol', mail: 'carol@example.edu', _udoc: { _id: 77, del: taskId } },
        });
        let workerHandler: ((task: any) => Promise<void>) | null = null;
        mod.apply({
            addScript() {},
            inject(_deps: string[], fn: (c: any) => void) {
                fn({
                    worker: {
                        addHandler(type: string, handler: (task: any) => Promise<void>) {
                            if (type === 'script') workerHandler = handler;
                        },
                    },
                });
            },
        } as any);
        expect(workerHandler).to.be.a('function');
        await workerHandler!({ _id: new ObjectId('64d000000000000000000099'), id: 'cleanUserEffect', args: { uid: 77 } });
        expect(privUpdates).to.deep.equal([]);
        await workerHandler!({ _id: taskId, id: 'cleanUserEffect', args: { uid: 77 } });
        expect(tokenDeleted).to.deep.equal([77]);
        expect(privUpdates).to.deep.equal([{ uid: 77, priv: 0 }]);
    });
});
