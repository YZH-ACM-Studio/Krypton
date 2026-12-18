import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';
import { MAX_TESTDATA_CONFIG_BYTES, readProblemTestdataConfig } from '../src/lib/problem-testdata-upload';

const Module = require('node:module');
const originalLoad = Module._load;
(global as any).Hydro ||= { model: {}, ui: {}, module: {}, script: {}, locale: {} };
(global as any).Hydro.model ||= {};
(global as any).Hydro.ui ||= {};

function loadIsolated<T>(modulePath: string, hook: (request: string, parent: NodeModule) => unknown): T {
    const resolved = require.resolve(modulePath);
    const saved = require.cache[resolved];
    delete require.cache[resolved];
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === resolved) {
            const stub = hook(request, parent);
            if (stub !== undefined) return stub;
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require(resolved) as T;
    } finally {
        Module._load = originalLoad;
        if (saved) require.cache[resolved] = saved;
        else delete require.cache[resolved];
    }
}

describe('PERF-326 task Consumer wake, lifecycle cleanup, bounded poll, and judge concurrency clamp', () => {
    it('tracks active consumers, wakes immediately on add/addMany, cleans up app/exit listener, and uses concurrency-independent backoff', async () => {
        const queue: any[] = [];
        const exitListeners = new Set<() => void>();
        const scheduledDelays: number[] = [];

        const taskColl = {
            async findOneAndDelete() {
                return queue.shift() ?? null;
            },
            async insertOne(doc: any) {
                queue.push(doc);
                return { insertedId: doc._id };
            },
            async insertMany(docs: any[]) {
                queue.push(...docs);
                return { insertedIds: docs.map((d) => d._id) };
            },
        };

        const busStub = {
            on(event: string, listener: () => void) {
                if (event === 'app/exit') exitListeners.add(listener);
                return () => exitListeners.delete(listener);
            },
        };

        const taskMod = loadIsolated<typeof import('../src/model/task')>('../src/model/task.ts', (request) => {
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: (name: string) => (name === 'task' ? taskColl : {}),
                    },
                };
            }
            if (request === '../service/bus') return { __esModule: true, default: busStub };
            if (request === '../logger') {
                return { Logger: class { debug() {} info() {} warn() {} error() {} } };
            }
            if (request === '../context') return { Context: class {} };
            return undefined;
        });

        const savedCi = process.env.CI;
        delete process.env.CI;

        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        const pendingTimers = new Set<{ fn: () => void; delay: number }>();

        (global as any).setTimeout = (fn: () => void, delay?: number) => {
            if (typeof delay === 'number' && delay >= 250) {
                scheduledDelays.push(delay);
                const handle = { fn, delay };
                pendingTimers.add(handle);
                return handle as any;
            }
            return origSetTimeout(fn, delay);
        };
        (global as any).clearTimeout = (handle: any) => {
            if (pendingTimers.has(handle)) {
                pendingTimers.delete(handle);
                return;
            }
            origClearTimeout(handle);
        };

        try {
            const handled: any[] = [];
            const consumer = taskMod.default.consume(
                { type: 'judge' },
                async (t) => {
                    handled.push(t);
                },
                true,
                256,
            );
            assert.equal(exitListeners.size, 1, 'should register app/exit listener');

            // Let initial idle poll register timer (250ms, independent of concurrency=256)
            await new Promise((r) => origSetTimeout(r, 15));
            assert.deepEqual(scheduledDelays, [250]);

            // Trigger 3 idle timeouts to verify bounded backoff 250 -> 500 -> 1000 -> 1000
            for (const expectedNext of [500, 1000, 1000]) {
                const [timer] = [...pendingTimers];
                assert.ok(timer, 'expected an idle poll timer');
                pendingTimers.delete(timer);
                timer.fn();
                await new Promise((r) => origSetTimeout(r, 15));
                assert.equal(scheduledDelays.at(-1), expectedNext);
            }

            // Same-process TaskModel.add immediately wakes the consumer and clears stale timer + resets backoff to 250
            const id1 = await taskMod.default.add({ type: 'judge', rid: new ObjectId(), domainId: 'd' } as any);
            await new Promise((r) => origSetTimeout(r, 15));
            assert.equal(handled.length, 1);
            assert.equal(String(handled[0]._id), String(id1));
            assert.equal(scheduledDelays.at(-1), 250, 'backoff must reset to 250ms after wake/task');

            // Same-process TaskModel.addMany wakes immediately as well
            await taskMod.default.addMany([
                { _id: new ObjectId(), priority: 0, type: 'judge', rid: new ObjectId(), domainId: 'd' } as any,
                { _id: new ObjectId(), priority: 0, type: 'judge', rid: new ObjectId(), domainId: 'd' } as any,
            ]);
            await new Promise((r) => origSetTimeout(r, 15));
            assert.equal(handled.length, 3);

            // Firing app/exit runs bound destroy(), removes listener, clears notify and pending timers
            const [exitHandler] = [...exitListeners];
            exitHandler();
            await new Promise((r) => origSetTimeout(r, 15));
            assert.equal(consumer.consuming, false);
            assert.equal(consumer.notify, undefined);
            assert.equal(exitListeners.size, 0, 'destroy must unsubscribe app/exit listener');
            assert.equal(pendingTimers.size, 0, 'destroy must clear active idle timer');
        } finally {
            (global as any).setTimeout = origSetTimeout;
            (global as any).clearTimeout = origClearTimeout;
            if (savedCi !== undefined) process.env.CI = savedCi;
        }
    });

    it('re-inserts a popped task and wakes sibling consumers when destroy() runs during in-flight getFirst', async () => {
        const queue: any[] = [];
        const reinserted: any[] = [];
        const loggedErrors: any[] = [];
        let holdNextPop = true;
        let failNextInsert = false;
        let releasePop!: (doc: any) => void;
        const popGate = new Promise<any>((r) => { releasePop = r; });

        const taskColl = {
            async findOneAndDelete() {
                if (holdNextPop) {
                    holdNextPop = false;
                    return await popGate;
                }
                return queue.shift() ?? null;
            },
            async insertOne(doc: any) {
                if (failNextInsert) {
                    failNextInsert = false;
                    throw new Error('db shutting down');
                }
                reinserted.push(doc);
                queue.push(doc);
                return { insertedId: doc._id };
            },
            async insertMany(docs: any[]) {
                queue.push(...docs);
                return { insertedIds: docs.map((d) => d._id) };
            },
        };

        const taskMod = loadIsolated<typeof import('../src/model/task')>('../src/model/task.ts', (request) => {
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: { collection: (name: string) => (name === 'task' ? taskColl : {}) },
                };
            }
            if (request === '../service/bus') return { __esModule: true, default: { on: () => () => true } };
            if (request === '../logger') {
                return {
                    Logger: class {
                        debug() {}
                        info() {}
                        warn() {}
                        error(...args: any[]) { loggedErrors.push(args); }
                    },
                };
            }
            if (request === '../context') return { Context: class {} };
            return undefined;
        });

        const savedCi = process.env.CI;
        delete process.env.CI;
        try {
            const destroyedHandled: any[] = [];
            const siblingHandled: any[] = [];
            const consumer1 = taskMod.default.consume({ type: 'judge' }, async (t) => { destroyedHandled.push(t); }, true, 1);
            const consumer2 = taskMod.default.consume({ type: 'judge' }, async (t) => { siblingHandled.push(t); }, true, 1);

            try {
                // Allow consumer1 to enter in-flight findOneAndDelete and consumer2 to enter idle sleep
                await new Promise((r) => setTimeout(r, 15));

                // Destroy consumer1 while its getFirst() is in flight
                await consumer1.destroy();

                // Now resolve consumer1's in-flight findOneAndDelete with a popped task
                const poppedTask = { _id: new ObjectId(), priority: 0, type: 'judge', rid: new ObjectId(), domainId: 'd' };
                releasePop(poppedTask);

                await new Promise((r) => setTimeout(r, 40));

                assert.equal(destroyedHandled.length, 0, 'destroyed consumer must not execute popped task');
                assert.equal(reinserted.length, 1, 'popped task must be re-inserted into coll');
                assert.equal(String(reinserted[0]._id), String(poppedTask._id));
                assert.equal(siblingHandled.length, 1, 'sibling active consumer must be woken and pick up re-inserted task');
                assert.equal(String(siblingHandled[0]._id), String(poppedTask._id));
                assert.equal(loggedErrors.length, 0);

                // Also verify DB error during shutdown re-insert is logged explicitly rather than unhandled
                holdNextPop = true;
                failNextInsert = true;
                let releaseSecondPop!: (doc: any) => void;
                const secondGate = new Promise<any>((r) => { releaseSecondPop = r; });
                taskColl.findOneAndDelete = async () => {
                    if (holdNextPop) {
                        holdNextPop = false;
                        return await secondGate;
                    }
                    return null;
                };
                const consumer3 = taskMod.default.consume({ type: 'judge' }, async () => {}, true, 1);
                await new Promise((r) => setTimeout(r, 15));
                await consumer3.destroy();
                releaseSecondPop({ _id: new ObjectId(), priority: 0, type: 'judge', rid: new ObjectId(), domainId: 'd' });
                await new Promise((r) => setTimeout(r, 30));
                assert.equal(loggedErrors.length, 1, 're-insert DB error during shutdown must be logged');
            } finally {
                await consumer1.destroy();
                await consumer2.destroy();
            }
        } finally {
            if (savedCi !== undefined) process.env.CI = savedCi;
        }
    });

    it('clamps msg.concurrency in JudgeConnectionHandler config and start', async () => {
        const consumedArgs: any[] = [];
        const concurrencyUpdates: number[] = [];
        const decorator = () => () => undefined;

        const judgeMod = loadIsolated<typeof import('../src/handler/judge')>('../src/handler/judge.ts', (request) => {
            if (request === '../model/builtin') return { STATUS };
            if (request === '../model/task') {
                return {
                    __esModule: true,
                    default: {
                        consume(query: any, cb: any, destroyOnError: boolean, concurrency: number) {
                            consumedArgs.push({ query, destroyOnError, concurrency });
                            return {
                                setConcurrency(n: number) { concurrencyUpdates.push(n); },
                                setQuery() {},
                                destroy() {},
                            };
                        },
                    },
                    Consumer: class {},
                };
            }
            if (request === '../service/server') {
                return { Handler: class {}, ConnectionHandler: class {}, post: decorator, subscribe: decorator, Types: {} };
            }
            if (request === '../logger') {
                return { Logger: class { debug() {} info() {} warn() {} error() {} } };
            }
            if (request.startsWith('../')) return {};
            return undefined;
        });

        assert.equal(judgeMod.clampJudgeConcurrency(10000), 256);
        assert.equal(judgeMod.clampJudgeConcurrency(1), 1);
        assert.equal(judgeMod.clampJudgeConcurrency(3.9), 3);
        assert.equal(judgeMod.clampJudgeConcurrency(0.5), 1);
        assert.equal(judgeMod.clampJudgeConcurrency(0), null);
        assert.equal(judgeMod.clampJudgeConcurrency(-4), null);
        assert.equal(judgeMod.clampJudgeConcurrency(Number.NaN), null);
        assert.equal(judgeMod.clampJudgeConcurrency(Number.POSITIVE_INFINITY), null);
        assert.equal(judgeMod.clampJudgeConcurrency('8'), null);

        const handler = Object.assign(Reflect.construct(judgeMod.JudgeConnectionHandler, []), {
            query: { type: { $in: ['judge', 'generate'] } },
            concurrency: 1,
            consumer: null,
            tasks: {},
            request: { ip: '127.0.0.1' },
        }) as InstanceType<typeof judgeMod.JudgeConnectionHandler>;

        await handler.message({ key: 'config', concurrency: 9999 });
        assert.equal(handler.concurrency, 256);

        await handler.message({ key: 'config', concurrency: -10 });
        assert.equal(handler.concurrency, 256);

        await handler.message({ key: 'start' });
        assert.equal(consumedArgs.length, 1);
        assert.equal(consumedArgs[0].concurrency, 256);

        await handler.message({ key: 'config', concurrency: 500 });
        assert.equal(handler.concurrency, 256);
        assert.deepEqual(concurrencyUpdates, [256]);

        await handler.message({ key: 'config', concurrency: 12.7 });
        assert.equal(handler.concurrency, 12);
        assert.deepEqual(concurrencyUpdates, [256, 12]);

        await handler.message({ key: 'config', concurrency: Number.NaN });
        assert.equal(handler.concurrency, 12);
        assert.deepEqual(concurrencyUpdates, [256, 12]);
    });
});

describe('PERF-292 batched download signing, JudgeFilesDownloadHandler null return, document.incMany, and single-write postJudge', () => {
    it('StorageModel.signDownloadLinks batches find+updateMany and bounds presign concurrency <= 16', async () => {
        const findCalls: any[] = [];
        const updateManyCalls: any[] = [];
        const findOneAndUpdateCalls: any[] = [];
        let activeSigns = 0;
        let maxConcurrentSigns = 0;

        const storageDocs = new Map<string, { _id: string; path: string; link?: string }>();
        for (let i = 0; i < 40; i++) {
            storageDocs.set(`problem/d/1/testdata/${i}.in`, {
                _id: `obj-${i}`,
                path: `problem/d/1/testdata/${i}.in`,
                ...(i % 5 === 0 ? { link: `linked-${i}` } : {}),
            });
        }

        const storageColl = {
            find(filter: any) {
                findCalls.push(filter);
                const paths: string[] = filter.path.$in;
                const matched = paths.map((p) => storageDocs.get(p)).filter(Boolean);
                return { toArray: async () => matched };
            },
            async updateMany(filter: any, update: any) {
                updateManyCalls.push({ filter, update });
                return { modifiedCount: filter.path.$in.length };
            },
            async findOneAndUpdate(filter: any, update: any) {
                findOneAndUpdateCalls.push({ filter, update });
                return storageDocs.get(filter.path) ?? null;
            },
        };

        const storageSvc = {
            async signDownloadLink(target: string, filename?: string, noExpire?: boolean, endpoint?: string) {
                activeSigns++;
                maxConcurrentSigns = Math.max(maxConcurrentSigns, activeSigns);
                await new Promise((r) => setTimeout(r, 5));
                activeSigns--;
                return `https://signed/${target}?fn=${filename ?? ''}&ne=${String(noExpire)}&ep=${endpoint ?? ''}`;
            },
        };

        const storageMod = loadIsolated<typeof import('../src/model/storage')>('../src/model/storage.ts', (request) => {
            if (request === '../service/db') {
                return { __esModule: true, default: { collection: () => storageColl } };
            }
            if (request === '../service/storage') {
                return { __esModule: true, default: storageSvc, encodeRFC5987ValueChars: (s: string) => s };
            }
            if (request === './schedule' || request === './system') return { __esModule: true, default: {} };
            if (request === '../context') return { Context: class {} };
            return undefined;
        });

        const StorageModel = storageMod.StorageModel;

        // Empty targets -> 0 DB queries
        assert.deepEqual(await StorageModel.signDownloadLinks([], true, 'judge'), []);
        assert.equal(findCalls.length, 0);
        assert.equal(updateManyCalls.length, 0);

        // 42 targets (40 in DB + 1 duplicate path + 1 fallback path not in DB)
        const targets = [
            ...Array.from({ length: 40 }, (_, i) => ({
                path: `problem/d/1/testdata/${i}.in`,
                filename: `${i}.in`,
            })),
            { path: 'problem/d/1/testdata/0.in', filename: '0-copy.in' },
            { path: 'problem/d/1/testdata/legacy.in', filename: 'legacy.in' },
        ];

        const links = await StorageModel.signDownloadLinks(targets, true, 'judge');
        assert.equal(links.length, 42);
        assert.equal(findCalls.length, 1, 'must execute a single batched find');
        assert.equal(updateManyCalls.length, 1, 'must execute a single batched updateMany');
        assert.equal(findCalls[0].path.$in.length, 41, 'must deduplicate paths before querying');
        assert.ok(maxConcurrentSigns <= 16, `expected presign concurrency <= 16, got ${maxConcurrentSigns}`);
        assert.ok(maxConcurrentSigns > 1, 'expected concurrent presigning');
        assert.equal(links[0], 'https://signed/linked-0?fn=0.in&ne=true&ep=judge');
        assert.equal(links[1], 'https://signed/obj-1?fn=1.in&ne=true&ep=judge');
        assert.equal(links[40], 'https://signed/linked-0?fn=0-copy.in&ne=true&ep=judge');
        assert.equal(links[41], 'https://signed/problem/d/1/testdata/legacy.in?fn=legacy.in&ne=true&ep=judge');

        // Singular signDownloadLink remains intact
        const single = await StorageModel.signDownloadLink('problem/d/1/testdata/1.in', '1.in', false, 'user');
        assert.equal(single, 'https://signed/obj-1?fn=1.in&ne=false&ep=user');
        assert.equal(findOneAndUpdateCalls.length, 1);
    });

    it('JudgeFilesDownloadHandler.post returns immediately when !pdoc and batches links via signDownloadLinks', async () => {
        const signBatchCalls: any[] = [];
        const signSingleCalls: any[] = [];
        let loadedProblem: any = null;
        const decorator = () => () => undefined;

        const judgeMod = loadIsolated<typeof import('../src/handler/judge')>('../src/handler/judge.ts', (request) => {
            if (request === '../model/builtin') return { STATUS };
            if (request === '../model/problem') {
                return { __esModule: true, default: { get: async () => loadedProblem } };
            }
            if (request === '../model/storage') {
                return {
                    __esModule: true,
                    default: {
                        signDownloadLink: async (...args: any[]) => {
                            signSingleCalls.push(args);
                            return `single:${args[0]}`;
                        },
                        signDownloadLinks: async (targets: Array<{ path: string; filename?: string }>, noExpire: boolean, ep: string) => {
                            signBatchCalls.push({ targets, noExpire, ep });
                            return targets.map((t) => `batch:${t.path}`);
                        },
                    },
                };
            }
            if (request === '../service/server') {
                return { Handler: class {}, ConnectionHandler: class {}, post: decorator, subscribe: decorator, Types: {} };
            }
            if (request === '../logger') {
                return { Logger: class { debug() {} info() {} warn() {} error() {} } };
            }
            if (request.startsWith('../')) return {};
            return undefined;
        });

        const hMissing = Object.assign(Reflect.construct(judgeMod.JudgeFilesDownloadHandler, []), {
            response: { body: {} as any },
        }) as any;
        await hMissing.post('d', '', new Set(['1.in', '1.out']), 1001);
        assert.equal(hMissing.response.body.links, null);
        assert.equal(signBatchCalls.length, 0);
        assert.equal(signSingleCalls.length, 0);

        loadedProblem = { domainId: 'd', docId: 1001 };
        const hFound = Object.assign(Reflect.construct(judgeMod.JudgeFilesDownloadHandler, []), {
            response: { body: {} as any },
        }) as any;
        await hFound.post('d', '', new Set(['1.in', '1.out']), 1001);
        assert.equal(signBatchCalls.length, 1);
        assert.deepEqual(hFound.response.body.links, {
            '1.in': 'batch:problem/d/1001/testdata/1.in',
            '1.out': 'batch:problem/d/1001/testdata/1.out',
        });
    });

    it('document.incMany uses updateOne when !returnDoc, findOneAndUpdate with projection when returnDoc=true, and postJudge merges into 1 atomic write', async () => {
        const updateOneCalls: any[] = [];
        const findOneAndUpdateCalls: any[] = [];
        const collStub = {
            async updateOne(filter: any, update: any) {
                updateOneCalls.push({ filter, update });
                return { matchedCount: 1, modifiedCount: 1 };
            },
            async findOneAndUpdate(filter: any, update: any, opts: any) {
                findOneAndUpdateCalls.push({ filter, update, opts });
                return { domainId: filter.domainId, docId: filter.docId, nAccept: 1 };
            },
            find() {
                return {
                    limit() { return this; },
                    project() { return this; },
                    toArray: async () => [],
                };
            },
        };

        (global as any).Hydro ||= { model: {}, ui: {}, module: {}, script: {}, locale: {} };
        const docMod = loadIsolated<typeof import('../src/model/document')>('../src/model/document.ts', (request) => {
            if (request === '../service/db') {
                return { __esModule: true, default: { collection: () => collStub } };
            }
            if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => undefined } };
            if (request === '../context') return { Context: class {} };
            return undefined;
        });

        const resNoDoc = await docMod.incMany('sys', docMod.TYPE_PROBLEM, 101, { nAccept: 1, 'stats.AC': 1, 'stats.s100': 1 });
        assert.equal(resNoDoc, null);
        assert.equal(updateOneCalls.length, 1);
        assert.equal(findOneAndUpdateCalls.length, 0);
        assert.deepEqual(updateOneCalls[0].update, { $inc: { nAccept: 1, 'stats.AC': 1, 'stats.s100': 1 } });

        const resWithDoc = await docMod.incMany('sys', docMod.TYPE_PROBLEM, 101, { nAccept: 1 }, true, ['docId', 'nAccept']);
        assert.deepEqual(resWithDoc, { domainId: 'sys', docId: 101, nAccept: 1 });
        assert.equal(findOneAndUpdateCalls.length, 1);
        assert.equal(findOneAndUpdateCalls[0].opts.returnDocument, 'after');
        assert.deepEqual({ ...findOneAndUpdateCalls[0].opts.projection }, { docId: true, nAccept: true });

        await assert.rejects(
            docMod.incMany('sys', docMod.TYPE_PROBLEM, 101, { nAccept: Number.NaN }),
            TypeError,
        );

        // Verify ProblemModel.incMany enforces self-check / canonical guards and delegates to document.incMany
        const problemDocIncManyCalls: any[] = [];
        const noopStub = new Proxy({}, { get: () => () => undefined });
        const problemMod = loadIsolated<typeof import('../src/model/problem')>('../src/model/problem.ts', (request) => {
            if (request === './document') {
                return {
                    TYPE_PROBLEM: 10,
                    async incMany(...args: any[]) {
                        problemDocIncManyCalls.push(args);
                        return null;
                    },
                };
            }
            if (request === './builtin') return { PERM: {}, PRIV: {}, STATUS, STATUS_TEXTS: {} };
            if (request === '../context') return { Context: class {}, Service: class {} };
            if (request === '../error') return undefined;
            if (request === './structured-problem-metadata') return undefined;
            if (request === '../service/db') return { __esModule: true, default: { collection: () => noopStub } };
            if (request === '../service/bus') return { __esModule: true, default: noopStub };
            if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
            if (request.startsWith('.')) return { __esModule: true, default: noopStub, ...noopStub };
            return undefined;
        });

        await problemMod.default.incMany('d', 42, { nAccept: 1, 'stats.AC': 1, 'stats.s100': 1 }, false);
        assert.deepEqual(problemDocIncManyCalls, [['d', 10, 42, { nAccept: 1, 'stats.AC': 1, 'stats.s100': 1 }, false, undefined]]);
        await assert.rejects(
            () => Promise.resolve().then(() => problemMod.default.incMany('d', 42, { referenceSolution: 1 } as any)),
            (error: any) => error?.name === 'ValidationError',
        );
        await assert.rejects(
            () => Promise.resolve().then(() => problemMod.default.incMany('d', 42, { authorSelfCheck: 1 } as any)),
            (error: any) => error?.name === 'ValidationError',
        );
        assert.equal(problemDocIncManyCalls.length, 1, 'rejected guarded fields must not reach document.incMany');

        // Verify postJudge merges nAccept + stats into a single problem.incMany call and skips problem.get unless STATUS_HACK_SUCCESSFUL
        const incManyCalls: any[] = [];
        const getCalls: any[] = [];
        const judgeEvents: any[] = [];
        let firstAcceptedFlag = true;
        const decorator = () => () => undefined;

        const savedApp = (global as any).app;
        (global as any).app = {
            async parallel(event: string, ...args: any[]) {
                if (event === 'record/judge') judgeEvents.push(args);
            },
        };
        try {
            const judgeMod = loadIsolated<typeof import('../src/handler/judge')>('../src/handler/judge.ts', (request) => {
                if (request === '../model/builtin') {
                    return {
                        STATUS,
                        STATUS_SHORT_TEXTS: {
                            [STATUS.STATUS_ACCEPTED]: 'AC',
                            [STATUS.STATUS_WRONG_ANSWER]: 'WA',
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            async updateStatus() {
                                return { updated: true, firstAccepted: firstAcceptedFlag };
                            },
                            async incMany(...args: any[]) {
                                incManyCalls.push(args);
                                return null;
                            },
                            async get(...args: any[]) {
                                getCalls.push(args);
                                return { domainId: args[0], docId: args[1], config: 'subtasks: []' };
                            },
                        },
                    };
                }
                if (request === '../model/domain') return { __esModule: true, default: { incUserInDomain: async () => undefined } };
                if (request === '../model/contest') return { updateStatus: async () => undefined };
                if (request === '../service/server') {
                    return { Handler: class {}, ConnectionHandler: class {}, post: decorator, subscribe: decorator, Types: {} };
                }
                if (request === '../logger') {
                    return { Logger: class { debug() {} info() {} warn() {} error() {} } };
                }
                if (request.startsWith('../')) return {};
                return undefined;
            });

            // 1) First AC -> single incMany with nAccept + stats.AC + stats.s100, 0 problem.get
            firstAcceptedFlag = true;
            await judgeMod.JudgeResultCallbackContext.postJudge({
                _id: new ObjectId(),
                domainId: 'd',
                pid: 42,
                uid: 7,
                status: STATUS.STATUS_ACCEPTED,
                score: 100,
            } as any);
            assert.equal(incManyCalls.length, 1);
            assert.deepEqual(incManyCalls[0], ['d', 42, { nAccept: 1, 'stats.AC': 1, 'stats.s100': 1 }, false]);
            assert.equal(getCalls.length, 0);
            assert.equal(judgeEvents.at(-1)[2], null);

            // 2) Repeat WA -> single incMany with stats.WA + stats.s35, 0 problem.get
            firstAcceptedFlag = false;
            await judgeMod.JudgeResultCallbackContext.postJudge({
                _id: new ObjectId(),
                domainId: 'd',
                pid: 42,
                uid: 7,
                status: STATUS.STATUS_WRONG_ANSWER,
                score: 35.9,
            } as any);
            assert.equal(incManyCalls.length, 2);
            assert.deepEqual(incManyCalls[1], ['d', 42, { 'stats.WA': 1, 'stats.s35': 1 }, false]);
            assert.equal(getCalls.length, 0);

            // 3) Pending subjective (STATUS_WAITING, no shortText) -> 0 incMany, 0 problem.get
            await judgeMod.JudgeResultCallbackContext.postJudge({
                _id: new ObjectId(),
                domainId: 'd',
                pid: 42,
                uid: 7,
                status: STATUS.STATUS_WAITING,
                score: 0,
            } as any);
            assert.equal(incManyCalls.length, 2);
            assert.equal(getCalls.length, 0);

            // 4) Non-contest STATUS_HACK_SUCCESSFUL -> 0 incMany, 1 problem.get(..., true)
            await judgeMod.JudgeResultCallbackContext.postJudge({
                _id: new ObjectId(),
                domainId: 'd',
                pid: 42,
                uid: 7,
                status: STATUS.STATUS_HACK_SUCCESSFUL,
                score: 0,
            } as any);
            assert.equal(incManyCalls.length, 2);
            assert.equal(getCalls.length, 1);
            assert.deepEqual(getCalls[0], ['d', 42, undefined, true]);
            assert.equal(judgeEvents.at(-1)[2]?.config, 'subtasks: []');
        } finally {
            (global as any).app = savedApp;
        }
    });
});

describe('PERF-306 testdata config 2 MiB size limit before buffering/yaml.load', () => {
    const assertTooLarge = (error: any) => {
        assert.equal(error?.name, 'ValidationError');
        assert.equal(error?.params?.[0], 'config');
        assert.match(String(error?.params?.[2] || ''), /配置文件过大，上限为 2 MiB/);
        return true;
    };

    it('rejects Buffer larger than 2 MiB and allows valid config up to 2 MiB', async () => {
        const oversized = Buffer.alloc(MAX_TESTDATA_CONFIG_BYTES + 1, 'a');
        await assert.rejects(readProblemTestdataConfig(oversized), assertTooLarge);

        const prefix = 'type: default\n# ';
        const exact = Buffer.from(prefix + 'x'.repeat(MAX_TESTDATA_CONFIG_BYTES - prefix.length));
        assert.equal(exact.byteLength, MAX_TESTDATA_CONFIG_BYTES);
        const parsed = await readProblemTestdataConfig(exact);
        assert.equal(parsed.config.type, 'default');
    });

    it('rejects file path larger than 2 MiB via stat before readFile and preserves missing-file error', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hydro-config-limit-'));
        try {
            const bigFile = join(dir, 'config.yaml');
            await writeFile(bigFile, Buffer.alloc(MAX_TESTDATA_CONFIG_BYTES + 10, 'b'));
            await assert.rejects(readProblemTestdataConfig(bigFile), assertTooLarge);

            await assert.rejects(
                readProblemTestdataConfig(join(dir, 'does-not-exist.yaml')),
                (error: any) => {
                    assert.equal(error?.name, 'ValidationError');
                    assert.equal(error?.params?.[0], 'file');
                    assert.match(String(error?.params?.[2] || ''), /no longer available/);
                    return true;
                },
            );
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('destroys Readable stream immediately when cumulative bytes exceed 2 MiB', async () => {
        let chunksProduced = 0;
        const stream = new Readable({
            read() {
                chunksProduced++;
                if (chunksProduced > 10) {
                    this.push(null);
                    return;
                }
                this.push(Buffer.alloc(512 * 1024, 'c'));
            },
        });
        await assert.rejects(readProblemTestdataConfig(stream), assertTooLarge);
        assert.equal(stream.destroyed, true, 'oversized stream must be destroyed');
        assert.ok(chunksProduced < 10, `expected early abort before reading full stream, read ${chunksProduced} chunks`);
    });
});

describe('MEM-046 CheckService & SystemCheckConnHandler cancel map leak prevention', () => {
    it('tracks active runs, cleans up c[id] on completion/error/cancel, and ignores stale cancel IDs', async () => {
        const checkMod = loadIsolated<typeof import('../src/service/check')>('../src/service/check.ts', (request) => {
            if (request === '../context') {
                return {
                    Context: class {},
                    Service: class {
                        constructor(public ctx: any, public name: string) {}
                    },
                };
            }
            if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
            if (request === './db') return { __esModule: true, default: { collection: () => ({}) } };
            if (request === './storage') return { __esModule: true, default: { status: async () => ({ status: true }) } };
            return undefined;
        });

        const CheckService = checkMod.default;
        const service = new CheckService({} as any);
        // Replace default checkers with deterministic ones
        (service as any).checkers = [];

        const ran: string[] = [];
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((r) => { releaseFirst = r; });

        service.addChecker('first', async () => {
            ran.push('first');
            await firstGate;
        });
        service.addChecker('second', async () => {
            ran.push('second');
        });

        // Stale or empty cancel calls must not leak entries into service.c
        await service.cancel('');
        await service.cancel(undefined as any);
        await service.cancel('unknown-id');
        assert.deepEqual(Object.keys(service.c), []);

        // Mid-run cancel stops second checker and cleans up active + c[id]
        let capturedId = '';
        const runPromise = service.run({}, async () => {}, async () => {}, async () => {}, (id) => {
            capturedId = id;
        });
        assert.equal(service.active.has(capturedId), true);
        await service.cancel(capturedId);
        assert.equal(service.c[capturedId], true);
        releaseFirst();
        await runPromise;

        assert.deepEqual(ran, ['first']);
        assert.equal(service.active.size, 0);
        assert.deepEqual(Object.keys(service.c), []);

        // Post-completion cancel with old ID must be a no-op
        await service.cancel(capturedId);
        assert.deepEqual(Object.keys(service.c), []);

        // Checker throwing still cleans up active + c[id]
        (service as any).checkers = [
            async () => { throw new Error('checker exploded'); },
        ];
        await assert.rejects(
            service.run({}, async () => {}, async () => {}, async () => {}, () => {}),
            /checker exploded/,
        );
        assert.equal(service.active.size, 0);
        assert.deepEqual(Object.keys(service.c), []);
    });

    it('SystemCheckConnHandler clears this.id in finally and skips cancel when idle', async () => {
        const decorator = () => () => undefined;
        const manageMod = loadIsolated<typeof import('../src/handler/manage')>('../src/handler/manage.ts', (request) => {
            if (request === '../service/server') {
                return {
                    Handler: class {},
                    ConnectionHandler: class {},
                    param: decorator,
                    requireSudo: (_t: any, _k: string, d: PropertyDescriptor) => d,
                    Types: { Name: {}, Content: {}, String: {} },
                };
            }
            if (request === '../model/builtin') return { PRIV: { PRIV_EDIT_SYSTEM: 1 }, STATUS: {} };
            if (request === './judge') return { JudgeResultCallbackContext: class {} };
            if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
            if (request.startsWith('../model/')) return { __esModule: true, default: {} };
            return undefined;
        });

        const cancelCalls: string[] = [];
        let releaseRun!: () => void;
        const runGate = new Promise<void>((r) => { releaseRun = r; });

        const handler = Object.assign(Reflect.construct(manageMod.SystemCheckConnHandler, []), {
            send() {},
            ctx: {
                check: {
                    async run(_h: any, _l: any, _w: any, _e: any, cb: (id: string) => void) {
                        cb('run-1');
                        await runGate;
                    },
                    async cancel(id: string) {
                        cancelCalls.push(id);
                    },
                },
            },
        }) as any;

        // cleanup() before check() starts -> no cancel call
        await handler.cleanup();
        assert.deepEqual(cancelCalls, []);

        // cleanup() while check() is running -> calls cancel('run-1') once and clears id
        const running = handler.check();
        assert.equal(handler.id, 'run-1');
        await handler.cleanup();
        assert.deepEqual(cancelCalls, ['run-1']);
        assert.equal(handler.id, '');
        releaseRun();
        await running;
        assert.equal(handler.id, '');

        // cleanup() after completed check() -> no cancel call
        const handler2 = Object.assign(Reflect.construct(manageMod.SystemCheckConnHandler, []), {
            send() {},
            ctx: {
                check: {
                    async run(_h: any, _l: any, _w: any, _e: any, cb: (id: string) => void) {
                        cb('run-2');
                    },
                    async cancel(id: string) {
                        cancelCalls.push(id);
                    },
                },
            },
        }) as any;
        await handler2.check();
        assert.equal(handler2.id, '');
        await handler2.cleanup();
        assert.deepEqual(cancelCalls, ['run-1']);
    });
});

describe('MEM-048 sendProblemAttachment stream cleanup on oplog error, null meta, and client abort', () => {
    function loadAttachmentModule(deps: {
        getMeta: (target: string) => Promise<any>;
        get: (target: string) => Promise<any>;
        oplogLog: (...args: any[]) => Promise<void>;
    }) {
        return loadIsolated<typeof import('../src/lib/problem-attachment')>('../src/lib/problem-attachment.ts', (request) => {
            if (request === '../model/storage') {
                return {
                    __esModule: true,
                    default: {
                        getMeta: deps.getMeta,
                        get: deps.get,
                    },
                    encodeRFC5987ValueChars: (s: string) => encodeURIComponent(s),
                };
            }
            if (request === '../model/oplog') {
                return { log: deps.oplogLog };
            }
            return undefined;
        });
    }

    function makeHandler(res?: any, req?: any) {
        const headers: Record<string, string> = {};
        return {
            context: res || req ? { res, req } : undefined,
            response: {
                body: undefined as unknown,
                type: '',
                disposition: '',
                headers,
                addHeader(k: string, v: string) {
                    headers[k] = v;
                },
            },
        } as any;
    }

    it('destroys open Readable stream when oplog.log throws (both with meta and null meta)', async () => {
        for (const meta of [{ size: 128 }, null]) {
            const stream = new Readable({ read() {} });
            const { sendProblemAttachment } = loadAttachmentModule({
                getMeta: async () => meta,
                get: async () => stream,
                oplogLog: async () => {
                    throw new Error('oplog write failed');
                },
            });
            const handler = makeHandler();
            await assert.rejects(
                sendProblemAttachment(handler, 'problem/d/1/additional_file/a.png', 'a.png', false),
                /oplog write failed/,
            );
            assert.equal(stream.destroyed, true, 'stream must be destroyed when oplog.log throws');
            assert.equal(handler.response.body, undefined);
        }
    });

    it('maps missing file and invalid path errors to NotFoundError without logging oplog', async () => {
        let oplogCalls = 0;
        const { sendProblemAttachment } = loadAttachmentModule({
            getMeta: async () => null,
            get: async (target) => {
                throw new Error(`File not found: ${target}`);
            },
            oplogLog: async () => {
                oplogCalls++;
            },
        });
        await assert.rejects(
            sendProblemAttachment(makeHandler(), 'problem/d/1/additional_file/missing.png', 'missing.png', false),
            (error: any) => error?.name === 'NotFoundError',
        );
        assert.equal(oplogCalls, 0);
    });

    it('destroys stream on already-closed response or early client abort and serves healthy attachments cleanly', async () => {
        const closedStream = new Readable({ read() {} });
        const { sendProblemAttachment: sendClosed } = loadAttachmentModule({
            getMeta: async () => ({ size: 10 }),
            get: async () => closedStream,
            oplogLog: async () => undefined,
        });
        const closedRes = Object.assign(new EventEmitter(), { destroyed: true, closed: true, writableEnded: true, writableFinished: false });
        const closedReq = Object.assign(new EventEmitter(), { aborted: false });
        const hClosed = makeHandler(closedRes, closedReq);
        hClosed.response.body = {};
        await sendClosed(hClosed, 'problem/d/1/additional_file/pic.png', 'pic.png', false);
        assert.equal(closedStream.destroyed, true);
        assert.equal(hClosed.response.body, null);

        const activeStream = new Readable({ read() {} });
        const { sendProblemAttachment: sendActive } = loadAttachmentModule({
            getMeta: async () => ({ size: 20 }),
            get: async () => activeStream,
            oplogLog: async () => undefined,
        });
        const res = Object.assign(new EventEmitter(), { destroyed: false, closed: false, writableEnded: false, writableFinished: false });
        const req = Object.assign(new EventEmitter(), { aborted: false });
        const hActive = makeHandler(res, req);
        await sendActive(hActive, 'problem/d/1/additional_file/pic.svg', 'pic.svg', false);
        assert.equal(hActive.response.body, activeStream);
        assert.equal(hActive.response.type, 'image/svg+xml');
        assert.match(hActive.response.disposition, /^attachment;/);
        assert.equal(hActive.response.headers['X-Content-Type-Options'], 'nosniff');
        assert.equal(activeStream.destroyed, false);
        res.emit('close');
        assert.equal(activeStream.destroyed, true);
    });
});

describe('OVER-025 dead code cleanup in contest.ts and homework.ts', () => {
    it('removes obsolete @param and unreachable dead code in ContestListHandler and HomeworkMainHandler plus verified dead vars', async () => {
        const contestSource = await readFile(resolve(__dirname, '../src/handler/contest.ts'), 'utf8');
        const homeworkSource = await readFile(resolve(__dirname, '../src/handler/homework.ts'), 'utf8');

        const contestList = contestSource.slice(
            contestSource.indexOf('export class ContestListHandler'),
            contestSource.indexOf('export class ContestDetailBaseHandler'),
        );
        assert.ok(contestList.includes("this.response.redirect = this.url('training_main')"));
        assert.ok(!contestList.includes('@param('));
        assert.ok(!contestList.includes('contest_main.html'));
        assert.ok(!contestSource.includes('escapeRegExp'));
        assert.ok(!contestSource.includes('projectStudentContestTdoc'));
        assert.equal((contestSource.match(/entryMode === 'client_required'/g) || []).length, 1);
        assert.ok(!contestSource.includes('const teamIds: Record<number, number> = {}'));

        const homeworkMain = homeworkSource.slice(
            homeworkSource.indexOf('class HomeworkMainHandler'),
            homeworkSource.indexOf('class HomeworkDetailHandler'),
        );
        assert.ok(homeworkMain.includes("this.response.redirect = this.url('training_main')"));
        assert.ok(!homeworkMain.includes('@param('));
        assert.ok(!homeworkMain.includes('homework_main.html'));
        assert.ok(!homeworkSource.includes('escapeRegExp'));
        assert.ok(!homeworkSource.includes('buildHomeworkListAccessFilter'));
        assert.ok(!homeworkSource.includes('canBypassHomeworkAccess'));
        assert.ok(!homeworkSource.includes('getHomeworkUserGroupIds'));
        assert.ok(!homeworkSource.includes('participantGroupObjectIds'));
    });
});
