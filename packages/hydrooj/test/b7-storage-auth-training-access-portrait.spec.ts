import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { createDraftConfig } from '@hydrooj/common';
import { param, post as postParam } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';
import { CoursePortraitConflictError, TrainingNotFoundError, ValidationError } from '../src/error';
import { canonicalProblemSetAudience } from '../src/lib/problem-set-audience';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {}, ui: {} };
(global as any).Hydro.model ||= {};
(global as any).Hydro.module ||= {};

const { PERM, PRIV } = require('../src/model/builtin.ts') as typeof import('../src/model/builtin');

function makeDeferred<T = void>() {
    let resolveFn!: (value: T | PromiseLike<T>) => void;
    let rejectFn!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolveFn = res;
        rejectFn = rej;
    });
    return { promise, resolve: resolveFn, reject: rejectFn };
}

function loadIsolated<T>(
    targetPath: string,
    intercept: (request: string, parent: NodeModule | undefined) => unknown | undefined,
): T {
    const original = Module._load;
    delete require.cache[targetPath];
    Module._load = function patched(request: string, parent: NodeModule, isMain: boolean) {
        const stub = intercept(request, parent);
        if (stub !== undefined) return stub;
        return original.call(this, request, parent, isMain);
    };
    try {
        return require(targetPath) as T;
    } finally {
        Module._load = original;
        delete require.cache[targetPath];
    }
}

describe('PERF-155 & ARCH-050: StorageModel put/del/cleanFiles/apply invariants', () => {
    function setupStorageModel(options?: {
        initialDocs?: Array<Record<string, any>>;
        systemSettings?: Record<string, unknown>;
        storagePut?: (id: string, file: unknown, meta: unknown) => Promise<void>;
        storageGetMeta?: (id: string) => Promise<{ metaData: unknown; size: number; etag: string }>;
        storageDel?: (id: string) => Promise<void>;
        insertOne?: (doc: Record<string, any>) => Promise<void>;
    }) {
        const docs: Array<Record<string, any>> = (options?.initialDocs || []).map((d) => ({ ...d }));
        const events: string[] = [];
        const findFilters: Array<Record<string, any>> = [];
        const ensureIndexCalls: Array<Array<Record<string, any>>> = [];
        const deletedBlobs: string[] = [];

        function matchFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
            for (const [k, cond] of Object.entries(filter)) {
                const val = doc[k];
                if (cond === null) {
                    if (val !== undefined && val !== null) return false;
                    continue;
                }
                if (cond instanceof RegExp) {
                    if (typeof val !== 'string' || !cond.test(val)) return false;
                    continue;
                }
                if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof ObjectId)) {
                    if ('$in' in cond && !cond.$in.includes(val)) return false;
                    if ('$nin' in cond && cond.$nin.includes(val)) return false;
                    if ('$lt' in cond && (!(val instanceof Date) || val >= cond.$lt)) return false;
                    if ('$lte' in cond && (!(val instanceof Date) || val > cond.$lte)) return false;
                    if ('$type' in cond && cond.$type === 'date' && !(val instanceof Date)) return false;
                    continue;
                }
                if (val !== cond) return false;
            }
            return true;
        }

        const coll = {
            async findOne(filter: Record<string, any>) {
                return docs.find((d) => matchFilter(d, filter)) || null;
            },
            find(filter: Record<string, any>) {
                findFilters.push(filter);
                let result = docs.filter((d) => matchFilter(d, filter));
                const cursor = {
                    sort(spec: Record<string, 1 | -1>) {
                        const entries = Object.entries(spec);
                        result = [...result].sort((a, b) => {
                            for (const [key, dir] of entries) {
                                const va = a[key] instanceof Date ? a[key].getTime() : a[key];
                                const vb = b[key] instanceof Date ? b[key].getTime() : b[key];
                                if (va < vb) return dir === 1 ? -1 : 1;
                                if (va > vb) return dir;
                            }
                            return 0;
                        });
                        return cursor;
                    },
                    limit(n: number) {
                        result = result.slice(0, n);
                        return cursor;
                    },
                    async toArray() {
                        return result.map((d) => ({ ...d }));
                    },
                };
                return cursor;
            },
            async insertOne(doc: Record<string, any>) {
                events.push(`insert:${doc._id}`);
                if (options?.insertOne) {
                    await options.insertOne(doc);
                }
                docs.push({ ...doc });
                return { insertedId: doc._id };
            },
            async updateOne(filter: Record<string, any>, update: Record<string, any>) {
                const hit = docs.find((d) => matchFilter(d, filter));
                if (hit && update.$set) Object.assign(hit, update.$set);
                return { matchedCount: hit ? 1 : 0 };
            },
            async updateMany(filter: Record<string, any>, update: Record<string, any>) {
                const hits = docs.filter((d) => matchFilter(d, filter));
                events.push(`softDelete:${hits.map((h) => h._id).join(',')}`);
                for (const hit of hits) {
                    if (update.$set) Object.assign(hit, update.$set);
                    if (update.$push?.operator !== undefined) {
                        hit.operator = [...(hit.operator || []), update.$push.operator];
                    }
                }
                return { matchedCount: hits.length, modifiedCount: hits.length };
            },
            async deleteMany(filter: Record<string, any>) {
                const removedIds: string[] = [];
                for (let i = docs.length - 1; i >= 0; i--) {
                    if (matchFilter(docs[i], filter)) {
                        removedIds.push(docs[i]._id);
                        docs.splice(i, 1);
                    }
                }
                events.push(`deleteRows:${removedIds.sort().join(',')}`);
                return { deletedCount: removedIds.length };
            },
        };

        const storageSvc = {
            async put(id: string, file: unknown, meta: unknown) {
                events.push(`blobPut:${id}`);
                if (options?.storagePut) return options.storagePut(id, file, meta);
            },
            async getMeta(id: string) {
                events.push(`blobMeta:${id}`);
                if (options?.storageGetMeta) return options.storageGetMeta(id);
                return { metaData: { 'Content-Type': 'text/plain' }, size: 12, etag: 'etag-new' };
            },
            async del(id: string) {
                events.push(`blobDel:${id}`);
                deletedBlobs.push(id);
                if (options?.storageDel) return options.storageDel(id);
            },
        };

        const settings = options?.systemSettings || {};
        const storagePath = require.resolve('../src/model/storage.ts');
        const mod = loadIsolated<typeof import('../src/model/storage')>(storagePath, (request, parent) => {
            if (parent?.filename !== storagePath) return undefined;
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => coll,
                        async ensureIndexes(_c: unknown, ...indexes: Array<Record<string, any>>) {
                            ensureIndexCalls.push(indexes);
                        },
                    },
                };
            }
            if (request === '../service/storage') {
                return { __esModule: true, default: storageSvc, encodeRFC5987ValueChars: (s: string) => s };
            }
            if (request === './schedule') {
                return { __esModule: true, default: { count: async () => 1, add: async () => undefined } };
            }
            if (request === './system') {
                return { __esModule: true, default: { get: (key: string) => settings[key] } };
            }
            return undefined;
        });

        return { mod, docs, events, findFilters, ensureIndexCalls, deletedBlobs };
    }

    it('inserts new row before retiring old live rows via excludeIds and keeps new row live', async () => {
        const { mod, docs, events } = setupStorageModel({
            initialDocs: [{ _id: 'old/file.txt', path: 'problem/sys/1/a.in', size: 5 }],
        });
        mod.default.generateId = () => 'new/file.txt';

        await mod.default.put('problem/sys/1/a.in', Buffer.from('hello'), 7);

        expect(events).to.deep.equal([
            'blobPut:new/file.txt',
            'blobMeta:new/file.txt',
            'insert:new/file.txt',
            'softDelete:old/file.txt',
        ]);
        const oldRow = docs.find((d) => d._id === 'old/file.txt');
        const newRow = docs.find((d) => d._id === 'new/file.txt');
        expect(oldRow?.autoDelete).to.be.instanceOf(Date);
        expect(oldRow?.operator).to.deep.equal([7]);
        expect(newRow?.autoDelete).to.equal(undefined);
    });

    it('cleans up orphan blob and preserves old live row when meta validation or insertOne fails', async () => {
        for (const failureMode of ['readMeta', 'invalidMeta', 'insertOne'] as const) {
            const { mod, docs, deletedBlobs, events } = setupStorageModel({
                initialDocs: [{ _id: 'live/old.in', path: 'problem/sys/1/data.in', size: 10 }],
                storageGetMeta: async () => {
                    if (failureMode === 'readMeta') throw new Error('head failed');
                    if (failureMode === 'invalidMeta') {
                        return { metaData: { nested: { forbidden: true } }, size: 10, etag: 'e' };
                    }
                    return { metaData: { 'Content-Type': 'text/plain' }, size: 10, etag: 'e' };
                },
                insertOne: async () => {
                    if (failureMode === 'insertOne') throw new Error('mongo insert failed');
                },
            });
            mod.default.generateId = () => 'orphan/new.in';

            const err = await mod.default.put('problem/sys/1/data.in', Buffer.from('data'), 9).catch((e) => e);
            expect(err, failureMode).to.be.instanceOf(Error);
            expect(deletedBlobs, failureMode).to.deep.equal(['orphan/new.in']);
            expect(events.some((e) => e.startsWith('softDelete:'))).to.equal(false);
            expect(docs).to.have.length(1);
            expect(docs[0]._id).to.equal('live/old.in');
            expect(docs[0].autoDelete).to.equal(undefined);
        }
    });

    it('indexes linked rows via Map in StorageModel.del and respects excludeIds', async () => {
        const { mod, docs } = setupStorageModel({
            initialDocs: [
                { _id: 'p1', path: 'a.txt', size: 1 },
                { _id: 'p2', path: 'b.txt', size: 2 },
                { _id: 'keep', path: 'a.txt', size: 3 },
                { _id: 'link-p1', path: 'copy-a.txt', link: 'p1', size: 1 },
                { _id: 'link-p2', path: 'copy-b.txt', link: 'p2', size: 2 },
            ],
        });

        await mod.default.del(['a.txt', 'b.txt'], 42, { excludeIds: ['keep'] });

        // keep was excluded so it remains live
        expect(docs.find((d) => d._id === 'keep')?.autoDelete).to.equal(undefined);
        // p1 and p2 were swapped with link-p1 and link-p2, so link-p1 and link-p2 get soft-deleted while p1/p2 carry the surviving paths
        expect(docs.find((d) => d._id === 'p1')?.path).to.equal('copy-a.txt');
        expect(docs.find((d) => d._id === 'p1')?.autoDelete).to.equal(undefined);
        expect(docs.find((d) => d._id === 'link-p1')?.autoDelete).to.be.instanceOf(Date);
        expect(docs.find((d) => d._id === 'p2')?.path).to.equal('copy-b.txt');
        expect(docs.find((d) => d._id === 'link-p2')?.autoDelete).to.be.instanceOf(Date);
    });

    it('registers autoDeleteAt partial index without colliding with autoDelete', async () => {
        const prevInstance = process.env.NODE_APP_INSTANCE;
        process.env.NODE_APP_INSTANCE = '0';
        try {
            const { mod, ensureIndexCalls } = setupStorageModel();
            await mod.apply({
                on() {},
                async inject(_deps: unknown, cb: (c: { worker: { addHandler: () => void } }) => void) {
                    cb({ worker: { addHandler() {} } });
                },
            } as any);
            expect(ensureIndexCalls).to.have.length(1);
            const names = ensureIndexCalls[0].map((idx) => idx.name);
            expect(names).to.include('autoDelete');
            expect(names).to.include('autoDeleteAt');
            const partial = ensureIndexCalls[0].find((idx) => idx.name === 'autoDeleteAt');
            expect(partial).to.deep.equal({
                key: { autoDelete: 1 },
                name: 'autoDeleteAt',
                partialFilterExpression: { autoDelete: { $type: 'date' } },
            });
        } finally {
            if (prevInstance === undefined) delete process.env.NODE_APP_INSTANCE;
            else process.env.NODE_APP_INSTANCE = prevInstance;
        }
    });

    it('cleanFiles skips soft-deleted submissions and deletes expired blobs before DB rows without leaking on per-doc failure', async () => {
        const past = new Date(Date.now() - 3600_000);
        const future = new Date(Date.now() + 3600_000);
        const oldSubDate = new Date(Date.now() - 40 * 86400_000);
        const { mod, docs, events, findFilters } = setupStorageModel({
            systemSettings: { 'submission.saveDays': 30, 'server.keepFiles': false },
            initialDocs: [
                { _id: 'sub-live', path: 'submission/1/a.cpp', lastModified: oldSubDate },
                { _id: 'sub-already-soft', path: 'submission/1/b.cpp', lastModified: oldSubDate, autoDelete: future },
                { _id: 'exp-ok', path: 'old/1.in', autoDelete: past },
                { _id: 'exp-fail', path: 'old/2.in', autoDelete: past },
                { _id: 'exp-link', path: 'old/3.in', link: 'live-target', autoDelete: past },
                { _id: 'future-row', path: 'old/4.in', autoDelete: future },
            ],
            storageDel: async (id) => {
                if (id === 'exp-fail') throw new Error('transient s3 error');
            },
        });

        await mod.cleanFiles();

        // submission.saveDays query must filter autoDelete: null
        expect(findFilters[0]).to.deep.include({ autoDelete: null });
        // exp-ok physical blob deleted BEFORE DB deleteMany
        const blobDelIdx = events.indexOf('blobDel:exp-ok');
        const rowDelIdx = events.findIndex((e) => e.startsWith('deleteRows:'));
        expect(blobDelIdx).to.be.greaterThan(-1);
        expect(rowDelIdx).to.be.greaterThan(blobDelIdx);
        // exp-link did NOT call storage.del because it has a link, yet its DB row was removed
        expect(events).not.to.include('blobDel:exp-link');
        // exp-ok and exp-link were deleted; exp-fail DB row was PRESERVED for retry; future-row stayed
        expect(docs.find((d) => d._id === 'exp-ok')).to.equal(undefined);
        expect(docs.find((d) => d._id === 'exp-link')).to.equal(undefined);
        expect(docs.find((d) => d._id === 'exp-fail')).to.not.equal(undefined);
        expect(docs.find((d) => d._id === 'future-row')).to.not.equal(undefined);
        // sub-live was newly soft-deleted, sub-already-soft was untouched
        expect(docs.find((d) => d._id === 'sub-live')?.autoDelete).to.be.instanceOf(Date);
        expect(docs.find((d) => d._id === 'sub-already-soft')?.autoDelete).to.equal(future);
    });
});

describe('ARCH-045: auth-token, crawler & paper-draft index lock, startup fail-fast & single-RTT autosave', () => {
    it('ensureAuthTokenIndexes shares in-flight promise across concurrent callers and retries after failure', async () => {
        let calls = 0;
        let currentGate = makeDeferred<void>();
        const authTokenPath = require.resolve('../src/lib/auth-token.ts');
        const mod = loadIsolated<typeof import('../src/lib/auth-token')>(authTokenPath, (request, parent) => {
            if (parent?.filename !== authTokenPath) return undefined;
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => ({}),
                        async ensureIndexes() {
                            calls++;
                            await currentGate.promise;
                        },
                    },
                };
            }
            if (request === '../model/user') return { __esModule: true, default: {}, User: class {} };
            if (request === '../service/server') return { Handler: class {} };
            return undefined;
        });

        let p1Done = false;
        let p2Done = false;
        const p1 = mod.ensureAuthTokenIndexes().then(() => {
            p1Done = true;
        });
        const p2 = mod.ensureAuthTokenIndexes().then(() => {
            p2Done = true;
        });
        await Promise.resolve();
        // Neither caller may resolve before the index build finishes
        expect(calls).to.equal(1);
        expect(p1Done).to.equal(false);
        expect(p2Done).to.equal(false);

        // First attempt fails -> both callers reject and lock resets for retry
        currentGate.reject(new Error('index build transient error'));
        const [e1, e2] = await Promise.all([p1.catch((e) => e), p2.catch((e) => e)]);
        expect(e1).to.be.instanceOf(Error);
        expect(e2).to.be.instanceOf(Error);

        // Retry succeeds and caches resolved promise
        currentGate = makeDeferred<void>();
        const p3 = mod.ensureAuthTokenIndexes();
        const p4 = mod.ensureAuthTokenIndexes();
        expect(calls).to.equal(2);
        currentGate.resolve();
        await Promise.all([p3, p4]);
        await mod.ensureAuthTokenIndexes();
        expect(calls).to.equal(2);
    });

    it('authtoken.apply and crawler.apply fail fast when index creation rejects', async () => {
        const authHandlerPath = require.resolve('../src/handler/authtoken.ts');
        const authMod = loadIsolated<typeof import('../src/handler/authtoken')>(authHandlerPath, (request, parent) => {
            if (parent?.filename !== authHandlerPath) return undefined;
            if (request === 'hydrooj') {
                return {
                    Context: class {},
                    Handler: class {},
                    OplogModel: {},
                    param: () => (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                    PERM: {},
                    PRIV: { PRIV_EDIT_SYSTEM: 1 },
                    Types: new Proxy({}, { get: () => () => ({}) }),
                    UserModel: {},
                };
            }
            if (request === '../lib/auth-token') {
                return {
                    ensureAuthTokenIndexes: async () => {
                        throw new Error('authtoken index failure');
                    },
                };
            }
            return undefined;
        });
        const authRoutes: string[] = [];
        const authErr = await authMod
            .apply({
                Route(name: string) {
                    authRoutes.push(name);
                },
            } as any)
            .catch((e) => e);
        expect(authErr).to.be.instanceOf(Error);
        expect(authErr.message).to.equal('authtoken index failure');
        expect(authRoutes).to.deep.equal([]);

        const crawlerPath = require.resolve('../src/handler/crawler.ts');
        const crawlerMod = loadIsolated<typeof import('../src/handler/crawler')>(crawlerPath, (request, parent) => {
            if (parent?.filename !== crawlerPath) return undefined;
            if (request === 'hydrooj') {
                return {
                    Context: class {},
                    Handler: class {},
                    OplogModel: {},
                    param: () => (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                    PERM: {},
                    PermissionError: class extends Error {},
                    Types: new Proxy({}, { get: () => () => ({}) }),
                };
            }
            if (request === '../lib/auth-token') return { requireAuthToken: async () => ({}) };
            if (request === '../logger') return { Logger: class {} };
            if (request === '../model/problem') return { __esModule: true, default: {} };
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => ({}),
                        ensureIndexes: async () => {
                            throw new Error('crawler index failure');
                        },
                    },
                };
            }
            return undefined;
        });
        const crawlerRoutes: string[] = [];
        const crawlerErr = await crawlerMod
            .apply({
                Route(name: string) {
                    crawlerRoutes.push(name);
                },
            } as any)
            .catch((e) => e);
        expect(crawlerErr).to.be.instanceOf(Error);
        expect(crawlerErr.message).to.equal('crawler index failure');
        expect(crawlerRoutes).to.deep.equal([]);
    });

    it('paper-draft drops redundant prefix index, shares in-flight index promise, wires apply(ctx) domain/delete cleanup, and uses single-RTT findOneAndUpdate', async () => {
        const createdIndexes: Array<{ spec: Record<string, number>; opts?: Record<string, unknown> }> = [];
        const deletedDomains: string[] = [];
        let findOneAndUpdateCalls = 0;
        let updateOneCalls = 0;
        let findOneCalls = 0;
        let shouldFailIndex = true;
        let indexGate = makeDeferred<void>();

        const coll = {
            async createIndex(spec: Record<string, number>, opts?: Record<string, unknown>) {
                await indexGate.promise;
                if (shouldFailIndex) throw new Error('draft index failed');
                createdIndexes.push({ spec, opts });
            },
            async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>, opts: Record<string, any>) {
                findOneAndUpdateCalls++;
                expect(opts.returnDocument).to.equal('after');
                return {
                    ...update.$setOnInsert,
                    ...filter,
                    ...update.$set,
                    lockedKinds: update.$addToSet?.lockedKinds ? [update.$addToSet.lockedKinds] : [],
                };
            },
            async updateOne() {
                updateOneCalls++;
                return { matchedCount: 1 };
            },
            async findOne() {
                findOneCalls++;
                return null;
            },
            async deleteMany(filter: { domainId: string }) {
                deletedDomains.push(filter.domainId);
                return { deletedCount: 1 };
            },
        };

        const paperDraftPath = require.resolve('../src/model/paper-draft.ts');
        const mod = loadIsolated<typeof import('../src/model/paper-draft')>(paperDraftPath, (request, parent) => {
            if (parent?.filename !== paperDraftPath) return undefined;
            if (request === '../service/db') {
                return { __esModule: true, default: { collection: () => coll } };
            }
            return undefined;
        });

        // Concurrent ensureIndexes waits and retries after failure
        const f1 = mod.ensureIndexes();
        const f2 = mod.ensureIndexes();
        indexGate.resolve();
        const [err1, err2] = await Promise.all([f1.catch((e) => e), f2.catch((e) => e)]);
        expect(err1).to.be.instanceOf(Error);
        expect(err2).to.be.instanceOf(Error);

        shouldFailIndex = false;
        indexGate = makeDeferred<void>();
        const listeners: Record<string, (domainId: string) => Promise<void>> = {};
        const applyPromise = mod.apply({
            on(event: string, fn: (domainId: string) => Promise<void>) {
                listeners[event] = fn;
            },
        } as any);
        indexGate.resolve();
        await applyPromise;

        // Only 2 indexes (unique + { uid: 1, tid: 1 }); redundant { domainId: 1, tid: 1 } dropped
        expect(createdIndexes).to.deep.equal([
            { spec: { domainId: 1, tid: 1, uid: 1, pid: 1 }, opts: { unique: true } },
            { spec: { uid: 1, tid: 1 }, opts: undefined },
        ]);

        // domain/delete listener cleans up via settleDomainCleanupOperations
        expect(typeof listeners['domain/delete']).to.equal('function');
        await listeners['domain/delete']('school-x');
        expect(deletedDomains).to.deep.equal(['school-x']);

        // Single-RTT autosave & lockKind via findOneAndUpdate
        const tid = new ObjectId();
        const saved = await mod.upsertDraft('school-x', tid, 1001, 42, {
            answers: { q1: 'A' },
            problemFingerprint: 'fp-1',
        });
        expect(saved.answers).to.deep.equal({ q1: 'A' });
        const locked = await mod.lockKind('school-x', tid, 1001, 42, 'single');
        expect(locked).to.deep.equal(['single']);
        expect(findOneAndUpdateCalls).to.equal(2);
        expect(updateOneCalls).to.equal(0);
        expect(findOneCalls).to.equal(0);
    });
});

describe('ARCH-042: atomic problemSetAudience validation & persistence in TrainingEditHandler', () => {
    it('deduplicates canonical group IDs case-insensitively and rejects invalid IDs', () => {
        const oid = new ObjectId('64b0000000000000000000a1');
        const normalized = canonicalProblemSetAudience({
            public: false,
            groupIds: [oid.toHexString().toUpperCase(), oid, oid.toHexString()],
        });
        expect(normalized.public).to.equal(false);
        expect(normalized.groupIds.map((id) => id.toHexString())).to.deep.equal([oid.toHexString()]);
        expect(() => canonicalProblemSetAudience({ public: false, groupIds: ['not-an-oid'] })).to.throw(TypeError);
    });

    it('rejects invalid audienceGroupIds with 400 ValidationError before writing and persists audience atomically in training.add/edit', async () => {
        const addCalls: Array<{ extra?: Record<string, unknown> }> = [];
        const editCalls: Array<Record<string, unknown>> = [];
        let setAudienceCalls = 0;
        const createdId = new ObjectId('64b0000000000000000000c1');
        const existingId = new ObjectId('64b0000000000000000000c2');
        const groupId = new ObjectId('64b0000000000000000000d1');

        const trainingPath = require.resolve('../src/handler/training.ts');
        const routes = new Map<string, any>();
        const mod = loadIsolated<typeof import('../src/handler/training')>(trainingPath, (request, parent) => {
            if (parent?.filename !== trainingPath) return undefined;
            if (request === '../model/problem') return { __esModule: true, default: { assertProblemAclDomain() {} } };
            if (request === '../model/problem-access') return { assertProblemBankSelection: async () => undefined };
            if (request === '../lib/container-problem-kinds') return { assertContainerProblemKinds: async () => undefined };
            if (request === '../model/problem-set-access') {
                return { canManageProblemSet: () => true, problemSetAccessService: { assertAccessible: async () => undefined } };
            }
            if (request === '../model/training') {
                return {
                    getPids: () => [],
                    async get() {
                        return { docId: existingId, kind: 'problem_set', owner: 2, pin: 0, dag: [] };
                    },
                    async add(_d: string, _t: string, _c: string, _o: number, _dag: unknown, _desc: string, _pin: number, extra?: Record<string, unknown>) {
                        addCalls.push({ extra });
                        return createdId;
                    },
                    async edit(_d: string, _tid: ObjectId, set: Record<string, unknown>) {
                        editCalls.push(set);
                    },
                    async setProblemSetAudience() {
                        setAudienceCalls++;
                    },
                };
            }
            if (request === '../model/contextual-completion') return { contextualCompletionService: {} };
            if (request === '../model/oplog') return { log: async () => undefined };
            if (request === '../model/practice-integrity') return { practiceIntegrityService: {} };
            if (request === '../model/storage') return { __esModule: true, default: {} };
            if (request === '../model/system') return { __esModule: true, default: { get: () => 0 } };
            if (request === '../model/user') return { __esModule: true, default: {} };
            if (request === '../service/server') return { Handler: class {}, param, post: postParam, Types };
            if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
            if (request === './problem-reference') return { normalizeProblemDocIds: (v: number[]) => v, getVisibleReferencedProblems: async () => ({}) };
            if (request === '../lib/practice-roster-load') return { loadCompletedPidsByUid: async () => new Map() };
            if (request === '../logger') return { logger: { info() {} } };
            return undefined;
        });

        await mod.apply({
            Route(name: string, _path: string, Ctor: any) {
                routes.set(name, Ctor);
            },
        });

        const makeEditor = () => {
            const Ctor = routes.get('training_edit');
            const h = new Ctor();
            h.domain = { _id: 'system' };
            h.user = {
                _id: 2,
                hasPerm: () => true,
                hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM,
                own: () => true,
            };
            h.response = {};
            h.checkPerm = () => {};
            h.url = () => '/problem-sets/next';
            return h;
        };

        const dag = '[{"_id":1,"title":"Stage 1","requireNids":[],"pids":[]}]';

        // 1. Invalid group ID (both JSON boolean false and form '0') -> ValidationError BEFORE any add/edit write
        for (const pubValue of [false, '0'] as const) {
            const invalidHandler = makeEditor();
            const invalidErr = await invalidHandler
                .post({
                    domainId: 'system',
                    title: '私密题集',
                    dag,
                    pin: 0,
                    audiencePublic: pubValue,
                    audienceGroupIds: ['bad-group-id'],
                })
                .catch((e: unknown) => e);
            expect(invalidErr).to.be.instanceOf(ValidationError);
            expect((invalidErr as InstanceType<typeof ValidationError>).params[0]).to.equal('audienceGroupIds');
        }
        expect(addCalls).to.have.length(0);
        expect(editCalls).to.have.length(0);
        expect(setAudienceCalls).to.equal(0);

        // 2. Create with private group audience -> single atomic training.add write (never temporarily public)
        const createHandler = makeEditor();
        await createHandler.post({
            domainId: 'system',
            title: '班级专属题集',
            dag,
            pin: 0,
            audiencePublic: false,
            audienceGroupIds: [groupId.toHexString().toUpperCase(), groupId.toHexString()],
        });
        expect(addCalls).to.have.length(1);
        expect(setAudienceCalls).to.equal(0);
        const createdAudience = addCalls[0].extra?.problemSetAudience as { public: boolean; groupIds: ObjectId[] };
        expect(createdAudience.public).to.equal(false);
        expect(createdAudience.groupIds.map((id) => id.toHexString())).to.deep.equal([groupId.toHexString()]);

        // 3. Edit with private group audience -> single atomic training.edit write
        const editHandler = makeEditor();
        await editHandler.prepare({ domainId: 'system', tid: existingId.toHexString() });
        await editHandler.post({
            domainId: 'system',
            tid: existingId.toHexString(),
            title: '班级专属题集（已改）',
            dag,
            pin: 0,
            audiencePublic: false,
            audienceGroupIds: [groupId.toHexString()],
        });
        expect(editCalls).to.have.length(1);
        expect(setAudienceCalls).to.equal(0);
        const editedAudience = editCalls[0].problemSetAudience as { public: boolean; groupIds: ObjectId[] };
        expect(editedAudience.public).to.equal(false);
        expect(editedAudience.groupIds.map((id) => id.toHexString())).to.deep.equal([groupId.toHexString()]);
    });
});

describe('ARCH-048: revoked PERM_EDIT_*_SELF maintainers cannot bypass manager gates', () => {
    it('assertSetParticipation treats revoked owner/maintainer as non-manager while preserving active managers', async () => {
        const accessPath = require.resolve('../src/lib/set-participation-access.ts');
        const mod = loadIsolated<typeof import('../src/lib/set-participation-access')>(accessPath, (request, parent) => {
            if (parent?.filename !== accessPath) return undefined;
            if (request === '../model/contest') {
                return {
                    requirePublishedForStudent(tdoc: any, manager: boolean) {
                        if (!manager && tdoc.setConfig?.publication === 'draft') {
                            throw new Error('hidden_draft_for_student');
                        }
                    },
                    getStatus: async () => null,
                    isClientRequired: () => false,
                    isClientFinished: () => false,
                    studentRecordHitsContestScope: async () => true,
                };
            }
            if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
            if (request === './container-visibility') return { decideContainerVisibility: async () => 'student' };
            if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
            if (request === './contest-correction') return { allowsPostContestView: () => true };
            return undefined;
        });

        const draftCfg = createDraftConfig('homework');
        const now = Date.now();
        const draftTdoc: any = {
            domainId: 'system',
            docId: new ObjectId(),
            owner: 55,
            maintainer: [],
            rule: 'homework',
            beginAt: new Date(now - 3600_000),
            endAt: new Date(now + 3600_000),
            setConfig: { ...draftCfg, publication: 'draft' },
        };

        // Revoked owner (own() === true, PERM_EDIT_HOMEWORK_SELF revoked) must NOT bypass draft gate as manager
        const revokedOwner = {
            domain: { _id: 'system' },
            session: {},
            user: {
                _id: 55,
                group: [],
                own: () => true,
                hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
                hasPerm: (p: bigint) => p === PERM.PERM_ATTEND_HOMEWORK,
            },
        } as any;
        const revokedErr = await mod.assertSetParticipation(revokedOwner, draftTdoc, false).catch((e) => e);
        expect(revokedErr).to.be.instanceOf(Error);
        expect(revokedErr.message).to.equal('hidden_draft_for_student');

        // Active owner WITH PERM_EDIT_HOMEWORK_SELF IS a manager: can preview draft, blocked from formal writing
        const activeOwner = {
            domain: { _id: 'system' },
            session: {},
            user: {
                _id: 55,
                group: [],
                own: () => true,
                hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
                hasPerm: (p: bigint) => p === PERM.PERM_EDIT_HOMEWORK_SELF,
            },
        } as any;
        await mod.assertSetParticipation(activeOwner, draftTdoc, false);
        const writeAsManagerErr = await mod
            .assertSetParticipation(activeOwner, { ...draftTdoc, setConfig: { ...draftCfg, publication: 'published' } }, true)
            .catch((e) => e);
        expect(writeAsManagerErr).to.be.instanceOf(ValidationError);
    });

    it('practicePaperFor does not misclassify revoked PERM_EDIT_*_SELF owner as manager', async () => {
        const practicePath = require.resolve('../src/lib/set-practice.ts');
        const mod = loadIsolated<typeof import('../src/lib/set-practice')>(practicePath, (request, parent) => {
            if (parent?.filename !== practicePath) return undefined;
            if (request === '../model/contest') return { getStatus: async () => null };
            if (request === '../model/set-round') {
                return {
                    createParticipantScoreReader: () => async () => ({ setRoundId: null }),
                    participantKey: (uid: number) => `u:${uid}`,
                    listRounds: async () => [],
                };
            }
            if (request === './container-visibility') return { decideContainerVisibility: async () => 'student' };
            if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
            if (request === './set-participation-access') return { assertSetAudience: async () => undefined };
            if (request === './set-permissions') return { canUseSetCapability: async () => true };
            return undefined;
        });

        const end = new Date('2026-11-01T10:00Z');
        const cfg = createDraftConfig('homework');
        const tdoc: any = {
            domainId: 'd',
            docId: new ObjectId(),
            owner: 7,
            pids: [1, 2],
            rule: 'homework',
            beginAt: new Date(+end - 3600_000),
            endAt: end,
            setConfig: { ...cfg, publication: 'published', settings: { ...cfg.settings, late: { enabled: false, practice: true } } },
        };

        // Revoked owner (own() === true, NO PERM_EDIT_HOMEWORK_SELF) gets student practice paper
        const revokedOwner: any = {
            domain: { _id: 'd' },
            session: {},
            user: {
                _id: 7,
                group: [],
                own: () => true,
                hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
                hasPerm: (p: bigint) =>
                    [PERM.PERM_SUBMIT_PROBLEM, PERM.PERM_VIEW_HOMEWORK, PERM.PERM_ATTEND_HOMEWORK].includes(p),
            },
        };
        expect(await mod.practicePaperFor(revokedOwner, tdoc, end)).to.deep.equal({ key: 'fixed', pids: [1, 2] });

        // Active owner WITH PERM_EDIT_HOMEWORK_SELF is denied with 'manager'
        const activeOwner: any = {
            domain: { _id: 'd' },
            session: {},
            user: {
                _id: 7,
                group: [],
                own: () => true,
                hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
                hasPerm: (p: bigint) => p === PERM.PERM_EDIT_HOMEWORK_SELF,
            },
        };
        let deniedReason = '';
        expect(await mod.practicePaperFor(activeOwner, tdoc, end, (r) => { deniedReason = r; })).to.equal(null);
        expect(deniedReason).to.equal('manager');
    });
});

describe('ARCH-055 & ARCH-010: course-portrait boundary serialization, CAS refresh & single-load/projection invariants', () => {
    function setupPortraitModel(options?: {
        initialDoc?: Record<string, any> | null;
        courseExists?: boolean;
        updateMatchedCount?: number;
    }) {
        let stored: Record<string, any> | null = options?.initialDoc ? { ...options.initialDoc } : null;
        let courseExists = options?.courseExists ?? true;
        let findOneCalls = 0;
        let insertCalls = 0;
        const events: string[] = [];

        const coll = {
            async findOne() {
                findOneCalls++;
                return stored ? { ...stored } : null;
            },
            async insertOne(doc: Record<string, any>) {
                insertCalls++;
                events.push('insertOne');
                stored = { ...doc };
                return { insertedId: doc._id };
            },
            async updateOne(_filter: Record<string, any>, update: Record<string, any>) {
                events.push('updateOne');
                const matchedCount = options?.updateMatchedCount ?? (stored ? 1 : 0);
                if (matchedCount === 1 && stored && update.$set) {
                    stored = { ...stored, ...update.$set };
                }
                return { matchedCount, modifiedCount: matchedCount };
            },
            async deleteMany() {
                events.push('deleteMany');
                stored = null;
                return { deletedCount: 1 };
            },
        };

        const portraitPath = require.resolve('../src/model/course-portrait.ts');
        const mod = loadIsolated<typeof import('../src/model/course-portrait')>(portraitPath, (request, parent) => {
            if (parent?.filename !== portraitPath) return undefined;
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => coll,
                        ensureIndexes: async () => undefined,
                    },
                };
            }
            if (request === './training') {
                return {
                    async get(domainId: string, tid: ObjectId) {
                        if (!courseExists) throw new TrainingNotFoundError(domainId, tid);
                        return { docId: tid, domainId, kind: 'course' };
                    },
                };
            }
            return undefined;
        });

        return {
            mod,
            events,
            getStored: () => stored,
            setCourseExists: (next: boolean) => {
                courseExists = next;
            },
            getFindOneCalls: () => findOneCalls,
            getInsertCalls: () => insertCalls,
        };
    }

    it('serializes deleteCoursePortrait inside withCoursePortraitBoundary', async () => {
        const { mod, events } = setupPortraitModel();
        const courseId = new ObjectId();
        const hold = makeDeferred<void>();

        const first = mod.withCoursePortraitBoundary('system', courseId, async () => {
            events.push('work-start');
            await hold.promise;
            events.push('work-end');
        });
        await Promise.resolve();
        const del = mod.deleteCoursePortrait('system', courseId);
        await Promise.resolve();
        expect(events).to.deep.equal(['work-start']);

        hold.resolve();
        await Promise.all([first, del]);
        expect(events).to.deep.equal(['work-start', 'work-end', 'deleteMany']);
    });

    it('refreshCoursePortraitResult throws CoursePortraitConflictError when updateOne matchedCount !== 1', async () => {
        const courseId = new ObjectId();
        const existingDoc = {
            _id: new ObjectId(),
            domainId: 'system',
            courseId,
            config: {
                sources: [],
                requestedK: 'auto' as const,
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
                revision: 3,
                updatedAt: new Date(),
                updatedBy: 2,
            },
            result: { activeStudents: 0, computedAt: new Date() } as any,
        };
        const { mod } = setupPortraitModel({ initialDoc: existingDoc, updateMatchedCount: 0 });
        const err = await mod
            .refreshCoursePortraitResult({
                domainId: 'system',
                courseId,
                actorUid: 2,
                now: new Date(),
                compute: async () => ({ activeStudents: 5, computedAt: new Date() }) as any,
            })
            .catch((e) => e);
        expect(err).to.be.instanceOf(CoursePortraitConflictError);
    });

    it('refreshCoursePortraitResult re-verifies course existence inside boundary before initial insertOne', async () => {
        const courseId = new ObjectId();
        const { mod, setCourseExists, getInsertCalls, getStored } = setupPortraitModel({
            initialDoc: null,
            courseExists: true,
        });

        const err = await mod
            .refreshCoursePortraitResult({
                domainId: 'system',
                courseId,
                actorUid: 2,
                now: new Date(),
                defaultInitialConfig: async () => ({
                    sources: [],
                    requestedK: 'auto',
                    published: false,
                    showSpeedBurstAward: true,
                    archetypeOverrides: {},
                    revision: 1,
                    updatedAt: new Date(),
                    updatedBy: 2,
                }),
                compute: async () => {
                    // Simulate course deletion mid-compute before insertOne
                    setCourseExists(false);
                    return { activeStudents: 0, computedAt: new Date() } as any;
                },
            })
            .catch((e) => e);

        expect(err).to.be.instanceOf(TrainingNotFoundError);
        expect(getInsertCalls()).to.equal(0);
        expect(getStored()).to.equal(null);
    });

    it('saveCoursePortraitCas verifies course existence before compute and before initial insertOne', async () => {
        const courseId = new ObjectId();
        const input = {
            expectedRevision: 0,
            sources: [],
            requestedK: 'auto' as const,
            published: false,
            showSpeedBurstAward: true,
            archetypeOverrides: {},
        };

        // 1. Course already deleted before entering compute -> fails fast before compute & performs 0 inserts
        const beforeCase = setupPortraitModel({ initialDoc: null, courseExists: false });
        let beforeComputeCalls = 0;
        const errBefore = await beforeCase.mod
            .saveCoursePortraitCas({
                domainId: 'system',
                courseId,
                actorUid: 2,
                now: new Date(),
                input,
                compute: async () => {
                    beforeComputeCalls++;
                    return { activeStudents: 0, computedAt: new Date() } as any;
                },
            })
            .catch((e) => e);
        expect(errBefore).to.be.instanceOf(TrainingNotFoundError);
        expect(beforeComputeCalls).to.equal(0);
        expect(beforeCase.getInsertCalls()).to.equal(0);
        expect(beforeCase.getStored()).to.equal(null);

        // 2. Course deleted mid-compute (e.g., across workers) -> fails before insertOne & performs 0 inserts
        const duringCase = setupPortraitModel({ initialDoc: null, courseExists: true });
        const errDuring = await duringCase.mod
            .saveCoursePortraitCas({
                domainId: 'system',
                courseId,
                actorUid: 2,
                now: new Date(),
                input,
                compute: async () => {
                    duringCase.setCourseExists(false);
                    return { activeStudents: 0, computedAt: new Date() } as any;
                },
            })
            .catch((e) => e);
        expect(errDuring).to.be.instanceOf(TrainingNotFoundError);
        expect(duringCase.getInsertCalls()).to.equal(0);
        expect(duringCase.getStored()).to.equal(null);
    });

    it('saveCoursePortraitCas passes full existing doc to compute in one read and handler has no drifted projection duplicate', async () => {
        const courseId = new ObjectId();
        const existingDoc = {
            _id: new ObjectId(),
            domainId: 'system',
            courseId,
            config: {
                sources: [],
                requestedK: 'auto' as const,
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
                revision: 1,
                updatedAt: new Date(),
                updatedBy: 2,
            },
            result: { activeStudents: 9, computedAt: new Date('2026-12-01T00:00:00Z'), clusters: [], students: [] } as any,
        };
        const { mod, getFindOneCalls } = setupPortraitModel({ initialDoc: existingDoc });

        let observedExisting: unknown = null;
        await mod.saveCoursePortraitCas({
            domainId: 'system',
            courseId,
            actorUid: 2,
            now: new Date(),
            input: {
                expectedRevision: 1,
                sources: [],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            },
            compute: async (_cfg, existing) => {
                observedExisting = existing;
                return existing!.result;
            },
        });

        expect(getFindOneCalls()).to.equal(1);
        expect((observedExisting as { result?: { activeStudents?: number } })?.result?.activeStudents).to.equal(9);

        const handlerSource = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/course-portrait.ts'), 'utf8');
        expect(handlerSource).not.to.include('buildSelectedCandidateSources');
        expect(handlerSource).not.to.include('isPortraitSourcePublished');
        expect(handlerSource).not.to.include('portraitSourcePurposeOf');
        expect(handlerSource).not.to.include('hasSubmissions: true');
    });
});
