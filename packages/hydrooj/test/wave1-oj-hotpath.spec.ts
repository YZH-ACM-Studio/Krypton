import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { TextWriter, Uint8ArrayReader, ZipReader } from '@zip.js/zip.js';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createDraftConfig, PERM, PRIV, STATUS } from '@hydrooj/common';
import { PermissionError, TrainingNotFoundError } from '../src/error';
import { postContestPracticeCells } from '../src/lib/contest-problem-status';
import { withStudentDirectory, type StudentDirectory } from '../src/service/student-directory';

const Module = require('node:module');
(global as any).Hydro ||= { model: {}, module: { hash: {} }, ui: {}, lib: {}, service: {} };
(global as any).Hydro.model ||= {};
(global as any).Hydro.ui ||= {};
(global as any).Hydro.module ||= { hash: {} };
(global as any).Hydro.module.hash ||= {};
(global as any).Hydro.lib ||= {};
(global as any).Hydro.service ||= {};
(global as any).app ||= {
    on() {},
    parallel: async () => {},
    get: () => ({ collection: () => ({}) }),
};

async function withStubbedModules<T>(
    stubs: Record<string, any>,
    parentMatch: (filename: string) => boolean,
    fn: () => Promise<T>,
    purgePaths: string[] = [],
): Promise<T> {
    const originalLoad = Module._load;
    const resolvedPurge = purgePaths.map((p) => require.resolve(p));
    for (const p of resolvedPurge) delete require.cache[p];
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename && parentMatch(parent.filename) && Object.hasOwn(stubs, request)) {
            const stub = stubs[request];
            if (stub && typeof stub === 'object' && 'default' in stub && !('__esModule' in stub)) {
                return { __esModule: true, ...stub };
            }
            return stub;
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return await fn();
    } finally {
        Module._load = originalLoad;
        for (const p of resolvedPurge) delete require.cache[p];
    }
}

let mongo: MongoMemoryServer;
let client: MongoClient;
let testDb: Db;

before(async () => {
    mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = new MongoClient(mongo.getUri());
    await client.connect();
    testDb = client.db('wave1_oj_hotpath');
});

after(async () => {
    await client?.close();
    await mongo?.stop();
});

describe('Wave 1 OJ core hotpath optimizations', () => {
    describe('PERF-13: postContestPracticeCells ($group + $max + allowDiskUse, no $sort)', () => {
        it('selects latest AC over later WA, latest WA without AC, and uses allowDiskUse without blocking $sort', async () => {
            const coll = testDb.collection('perf13_records');
            await coll.deleteMany({});
            const endAt = new Date('2026-06-01T12:00:00.000Z');
            const beforeEnd = ObjectId.createFromTime(Math.floor(endAt.getTime() / 1000) - 60);
            const t1 = ObjectId.createFromTime(Math.floor(endAt.getTime() / 1000) + 10);
            const t2 = ObjectId.createFromTime(Math.floor(endAt.getTime() / 1000) + 20);
            const t3 = ObjectId.createFromTime(Math.floor(endAt.getTime() / 1000) + 30);
            const t4 = ObjectId.createFromTime(Math.floor(endAt.getTime() / 1000) + 40);

            await coll.insertMany([
                { _id: beforeEnd, domainId: 'd', uid: 10, pid: 100, status: STATUS.STATUS_ACCEPTED, score: 100 },
                { _id: t1, domainId: 'd', uid: 10, pid: 100, status: STATUS.STATUS_WRONG_ANSWER, score: 40 },
                { _id: t2, domainId: 'd', uid: 10, pid: 100, status: STATUS.STATUS_ACCEPTED, score: 100 },
                { _id: t3, domainId: 'd', uid: 10, pid: 100, status: STATUS.STATUS_WRONG_ANSWER, score: 20 },
                { _id: t1, domainId: 'd', uid: 11, pid: 100, status: STATUS.STATUS_WRONG_ANSWER, score: 10 } as any,
            ].slice(0, 4));
            await coll.insertMany([
                { _id: ObjectId.createFromTime(Math.floor(endAt.getTime() / 1000) + 11), domainId: 'd', uid: 11, pid: 100, status: STATUS.STATUS_WRONG_ANSWER, score: 10 },
                { _id: t4, domainId: 'd', uid: 11, pid: 100, status: STATUS.STATUS_WRONG_ANSWER, score: 65 },
                { _id: ObjectId.createFromTime(Math.floor(endAt.getTime() / 1000) + 50), domainId: 'd', uid: 11, pid: 100, status: STATUS.STATUS_ACCEPTED, score: 100, scoreCancellation: { at: new Date() } },
            ]);

            let capturedPipeline: any[] = [];
            let capturedOptions: any;
            const wrapped = {
                aggregate<T>(pipeline: any[], options?: any) {
                    capturedPipeline = pipeline;
                    capturedOptions = options;
                    return coll.aggregate<T>(pipeline, options);
                },
            };

            const cells = await postContestPracticeCells(wrapped as any, 'd', [10, 11], [100], endAt);
            assert.equal(capturedPipeline.some((stage) => '$sort' in stage), false, 'pipeline must not have a blocking $sort');
            assert.equal(capturedOptions?.allowDiskUse, true, 'must pass allowDiskUse: true');

            const byUid = new Map(cells.map((c) => [c._id.uid, c]));
            assert.equal(byUid.get(10)?.rid.toHexString(), t2.toHexString());
            assert.equal(byUid.get(10)?.score, 100);
            assert.equal(byUid.get(11)?.rid.toHexString(), t4.toHexString());
            assert.equal(byUid.get(11)?.score, 65);
        });
    });

    describe('PERF-05: MessageModel unread cache, write invalidation, error-hook skip & broadcast to[] isolation', () => {
        it('caches countUnread with write invalidation, skips JSON error hooks, and masks broadcast to[] for recipients', async () => {
            const msgColl = testDb.collection('perf05_messages');
            await msgColl.deleteMany({});
            let aggregateCalls = 0;
            const collProxy = new Proxy(msgColl, {
                get(target, prop, receiver) {
                    if (prop === 'aggregate') {
                        return (...args: any[]) => {
                            aggregateCalls++;
                            return (target.aggregate as any)(...args);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === 'function' ? val.bind(target) : val;
                },
            });

            await withStubbedModules(
                {
                    '../service/db': { collection: () => collProxy, ensureIndexes: async () => undefined },
                    '../service/bus': { broadcast: () => undefined },
                    '../utils': { ArgMethod: () => undefined },
                    './system': { get: () => 'zh' },
                    './user': { getMulti: () => ({ project: () => ({ toArray: async () => [] }) }) },
                },
                (f) => f.endsWith('/model/message.ts'),
                async () => {
                    const mod = require('../src/model/message');
                    const MessageModel = mod.default;
                    MessageModel.invalidateUnreadCache();

                    const sent = await MessageModel.send(1, [20, 30, 40], 'broadcast notice', MessageModel.FLAG_UNREAD);
                    assert.ok(sent);

                    // Cache hit: 2 consecutive countUnread calls execute only 1 aggregation
                    aggregateCalls = 0;
                    assert.equal(await MessageModel.countUnread(20), 1);
                    assert.equal(await MessageModel.countUnread(20), 1);
                    assert.equal(aggregateCalls, 1);

                    // Broadcast to[] is masked for recipient 20, preserved for sender 1, readBy omitted
                    const inbox20 = await MessageModel.getByUser(20);
                    assert.equal(inbox20.length, 1);
                    assert.deepEqual(inbox20[0].to, [20]);
                    assert.equal('readBy' in inbox20[0], false);

                    const inbox1 = await MessageModel.getByUser(1);
                    assert.deepEqual(inbox1[0].to, [20, 30, 40]);

                    // markRead invalidates uid 20 cache immediately without touching uid 30
                    assert.equal(await MessageModel.countUnread(30), 1);
                    const res = await MessageModel.markRead(20, [inbox20[0]._id]);
                    assert.deepEqual(res, { updated: 1, unreadMsg: 0 });
                    assert.equal(await MessageModel.countUnread(20), 0);
                    assert.equal(await MessageModel.countUnread(30), 1);

                    // del invalidates affected recipients
                    await MessageModel.del(inbox20[0]._id);
                    assert.equal(await MessageModel.countUnread(30), 0);

                    // handler/error hook skips JSON API & WebSocket errors while projecting HTML error pages
                    const hooks = new Map<string, (...args: any[]) => Promise<void> | void>();
                    await mod.apply({ on: (name: string, cb: any) => hooks.set(name, cb) });
                    await MessageModel.send(1, [50], 'unread for 50', MessageModel.FLAG_UNREAD);
                    aggregateCalls = 0;

                    const jsonErrHandler = { user: { _id: 50, unreadMsg: 999 }, request: { json: true }, response: {} };
                    await hooks.get('handler/error')!(jsonErrHandler);
                    assert.equal(jsonErrHandler.user.unreadMsg, 999);
                    assert.equal(aggregateCalls, 0);

                    const wsErrHandler = { user: { _id: 50, unreadMsg: 999 }, request: { websocket: true }, response: {} };
                    await hooks.get('handler/error')!(wsErrHandler);
                    assert.equal(wsErrHandler.user.unreadMsg, 999);
                    assert.equal(aggregateCalls, 0);

                    const htmlErrHandler = { user: { _id: 50, unreadMsg: 999 }, request: { json: false }, response: { template: 'error.html' } };
                    await hooks.get('handler/error')!(htmlErrHandler);
                    assert.equal(htmlErrHandler.user.unreadMsg, 1);
                    assert.equal(aggregateCalls, 1);
                },
                ['../src/model/message.ts'],
            );
        });

        it('masks broadcast to[] and readBy in both single-recipient and multi-recipient gateway notifyMessage pushes', async () => {
            const events = new Map<string, (...args: any[]) => any>();
            await withStubbedModules(
                {
                    '../model/user': {
                        default: {
                            getById: async (_d: string, uid: number) => ({
                                _id: uid,
                                avatar: 'gravatar:test',
                                serialize: () => ({ _id: uid, uname: `u${uid}` }),
                            }),
                        },
                    },
                    '../lib/avatar': { default: () => '/avatar.png', validate: () => true },
                },
                (f) => f.endsWith('/handler/home.ts'),
                async () => {
                    const home = require('../src/handler/home');
                    home.apply({
                        Route() {},
                        on: (name: string, cb: any) => events.set(name, cb),
                    });

                    const privSent: any[] = [];
                    let privListener: ((uids: number[], mdoc: any) => Promise<void>) | null = null;
                    events.get('subscription/init')!(
                        {
                            ctx: { on: (_e: string, fn: any) => { privListener = fn; } },
                            send: (payload: any) => privSent.push(payload),
                        },
                        true,
                    );
                    assert.ok(privListener);
                    await privListener!([20, 30, 40], { _id: new ObjectId(), from: 1, to: [20, 30, 40], readBy: [20], content: 'hi', flag: 1 });
                    assert.equal(privSent.length, 1);
                    assert.deepEqual(privSent[0].payload.mdoc.to, []);
                    assert.equal('readBy' in privSent[0].payload.mdoc, false);

                    const singleSent: any[] = [];
                    let singleListener: ((uids: number[], mdoc: any) => Promise<void>) | null = null;
                    events.get('subscription/enable')!(
                        'message:30',
                        {
                            ctx: { on: (_e: string, fn: any) => { singleListener = fn; return () => {}; } },
                            send: (payload: any) => singleSent.push(payload),
                        },
                        false,
                        () => {},
                    );
                    assert.ok(singleListener);
                    await singleListener!([20, 30, 40], { _id: new ObjectId(), from: 1, to: [20, 30, 40], readBy: [20], content: 'hi', flag: 1 });
                    assert.equal(singleSent.length, 1);
                    assert.deepEqual(singleSent[0].payload.mdoc.to, [30]);
                    assert.equal('readBy' in singleSent[0].payload.mdoc, false);
                },
                ['../src/handler/home.ts'],
            );
        });
    });

    describe('PERF-07: RecordModel.reset chunking (500) + bulkWrite & RecordModel.update progress fast path', () => {
        it('chunks reset by 500 with insertMany + bulkWrite and skips get/lock on non-terminal progress updates', async () => {
            const recColl = testDb.collection('perf07_record');
            const statColl = testDb.collection('perf07_record_stat');
            const histColl = testDb.collection('perf07_record_history');
            await Promise.all([recColl.deleteMany({}), statColl.deleteMany({}), histColl.deleteMany({})]);

            const bulkSizes: number[] = [];
            const insertManySizes: number[] = [];
            let findOneCalls = 0;

            const recProxy = new Proxy(recColl, {
                get(target, prop, receiver) {
                    if (prop === 'bulkWrite') {
                        return (ops: any[], opts?: any) => {
                            bulkSizes.push(ops.length);
                            return target.bulkWrite(ops, opts);
                        };
                    }
                    if (prop === 'findOne') {
                        return (...args: any[]) => {
                            findOneCalls++;
                            return (target.findOne as any)(...args);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === 'function' ? val.bind(target) : val;
                },
            });
            const histProxy = new Proxy(histColl, {
                get(target, prop, receiver) {
                    if (prop === 'insertMany') {
                        return (docs: any[], opts?: any) => {
                            insertManySizes.push(docs.length);
                            return target.insertMany(docs, opts);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === 'function' ? val.bind(target) : val;
                },
            });

            let setScoreBoundaryCalls = 0;
            await withStubbedModules(
                {
                    '../service/db': {
                        collection: (name: string) => {
                            if (name === 'record') return recProxy;
                            if (name === 'record.stat') return statColl;
                            if (name === 'record.history') return histProxy;
                            return testDb.collection(`perf07_${name}`);
                        },
                    },
                    './task': { default: { deleteMany: async () => undefined }, deleteMany: async () => undefined },
                    './problem': {
                        default: {
                            get: async () => ({ domainId: 'd', docId: 1, config: { type: 'default' } }),
                            assertProblemReadyForUse: () => undefined,
                        },
                    },
                    './set-round': {
                        markRoundScoreDirty: async () => {
                            setScoreBoundaryCalls++;
                        },
                        participantKey: (uid: number) => `u:${uid}`,
                    },
                    '../lib/set-participant-boundary': {
                        withSetParticipantBoundary: async (_d: string, _t: ObjectId, _k: string, work: () => Promise<any>) => work(),
                    },
                },
                (f) => f.endsWith('/model/record.ts'),
                async () => {
                    const RecordModel = require('../src/model/record').default;
                    const now = new Date();
                    const ids = Array.from({ length: 1100 }, () => new ObjectId());
                    await recColl.insertMany(
                        ids.map((id) => ({
                            _id: id,
                            domainId: 'd',
                            uid: 10,
                            pid: 1,
                            lang: 'cc.cc17',
                            code: 'int main(){}',
                            status: STATUS.STATUS_ACCEPTED,
                            score: 100,
                            time: 10,
                            memory: 1024,
                            judgeAt: now,
                            judger: 1,
                            testCases: [],
                            judgeTexts: [],
                            compilerTexts: [],
                        })),
                    );

                    const res = await RecordModel.reset('d', ids, true);
                    assert.equal(res, null);
                    assert.deepEqual(insertManySizes, [500, 500, 100]);
                    assert.deepEqual(bulkSizes, [500, 500, 100]);
                    assert.equal(await histColl.countDocuments({}), 1100);
                    assert.equal(await recColl.countDocuments({ status: STATUS.STATUS_WAITING, rejudged: true }), 1100);

                    // Single rid reset returns updated doc
                    const singleId = ids[0];
                    await recColl.updateOne({ _id: singleId }, { $set: { status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: now } });
                    const singleReset = await RecordModel.reset('d', singleId, true);
                    assert.equal(singleReset?._id.toHexString(), singleId.toHexString());
                    assert.equal(singleReset?.status, STATUS.STATUS_WAITING);

                    // Non-terminal progress update skips findOne & withSetScoreMutation
                    const roundRecId = new ObjectId();
                    await recColl.insertOne({
                        _id: roundRecId,
                        domainId: 'd',
                        uid: 10,
                        pid: 1,
                        contest: new ObjectId(),
                        setRoundId: new ObjectId(),
                        status: STATUS.STATUS_WAITING,
                        score: 0,
                        judgeAt: null,
                    });
                    findOneCalls = 0;
                    setScoreBoundaryCalls = 0;
                    const mid = await RecordModel.update(
                        'd',
                        roundRecId,
                        { status: STATUS.STATUS_JUDGING, progress: 50 },
                        { testCases: { id: 1, status: STATUS.STATUS_ACCEPTED, time: 1, memory: 1, message: '' } as any },
                    );
                    assert.equal(mid?.status, STATUS.STATUS_JUDGING);
                    assert.equal(findOneCalls, 0, 'non-terminal progress tick must skip RecordModel.get / findOne');
                    assert.equal(setScoreBoundaryCalls, 0, 'non-terminal progress tick must skip withSetScoreMutation');

                    // Terminal verdict DOES enter withSetScoreMutation
                    const done = await RecordModel.update('d', roundRecId, { status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: new Date() });
                    assert.equal(done?.status, STATUS.STATUS_ACCEPTED);
                    assert.equal(setScoreBoundaryCalls, 1);
                },
                ['../src/model/record.ts'],
            );
        });

        it('JudgeResultCallbackContext._next skips judgeRun null on non-setPractice tasks so progress ticks avoid findOne (#49:T04C-1)', async () => {
            const recColl = testDb.collection('perf07_judge_next');
            await recColl.deleteMany({});
            let findOneCalls = 0;
            const recProxy = new Proxy(recColl, {
                get(target, prop, receiver) {
                    if (prop === 'findOne') {
                        return (...args: any[]) => {
                            findOneCalls++;
                            return (target.findOne as any)(...args);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === 'function' ? val.bind(target) : val;
                },
            });
            const recId = new ObjectId();
            await recColl.insertOne({
                _id: recId,
                domainId: 'd',
                uid: 10,
                pid: 1,
                status: STATUS.STATUS_WAITING,
                score: 0,
                judgeAt: null,
            });
            await withStubbedModules(
                {
                    '../service/db': {
                        collection: (name: string) => (name === 'record' ? recProxy : testDb.collection(`perf07_j_${name}`)),
                    },
                    './task': { default: { deleteMany: async () => undefined }, deleteMany: async () => undefined },
                    './problem': {
                        default: {
                            get: async () => ({ domainId: 'd', docId: 1, config: { type: 'default' } }),
                            assertProblemReadyForUse: () => undefined,
                        },
                    },
                    './set-round': { markRoundScoreDirty: async () => undefined, participantKey: (uid: number) => `u:${uid}` },
                    '../lib/set-participant-boundary': {
                        withSetParticipantBoundary: async (_d: string, _t: ObjectId, _k: string, work: () => Promise<any>) => work(),
                    },
                    '../model/builtin': { STATUS, STATUS_TEXTS: {} },
                    '../model/contest': { runWithBalloonScheduler: async (_s: unknown, fn: () => Promise<unknown>) => fn() },
                    '../model/domain': { default: {} },
                    '../model/problem': { default: {} },
                    '../model/setting': {},
                    '../model/storage': { default: {} },
                    '../model/system': { default: {} },
                    '../model/task': { default: { add: async () => new ObjectId() } },
                    '../model/user': { default: {} },
                    '../service/bus': { default: { broadcast() {} }, broadcast() {} },
                    '../service/monitor': { updateJudge: async () => undefined },
                    '../service/server': { Handler: class {}, ConnectionHandler: class {}, post: () => () => undefined, subscribe: () => () => undefined, Types: {} },
                    '../lib/rejudge-eligibility': { filterRejudgeRecords: async () => ({ eligible: [], skippedEndedContest: 0, skippedLockedLegacy: 0 }) },
                    '../logger': { Logger: class { info() {} warn() {} error() {} debug() {} } },
                },
                (f) => f.endsWith('/model/record.ts') || f.endsWith('/handler/judge.ts'),
                async () => {
                    const { JudgeResultCallbackContext } = require('../src/handler/judge');
                    const ctx = { broadcast() {} } as any;
                    const cb = new JudgeResultCallbackContext(ctx, {
                        type: 'judge',
                        domainId: 'd',
                        rid: recId,
                        priority: 0,
                        meta: {},
                    } as any);
                    await cb._next({ status: STATUS.STATUS_JUDGING, case: { id: 1, status: 1, time: 1, memory: 1 } });
                    assert.equal(findOneCalls, 0, 'JudgeResultCallbackContext._next on non-practice task must not trigger RecordModel findOne');
                },
                ['../src/model/record.ts', '../src/handler/judge.ts'],
            );
        });
    });

    describe('PERF-08 & P0-49: course-portrait $strLenCP, findOne existence probe & lock staleness recheck', () => {
        it('uses $strLenCP without pulling code strings and probes submission existence via findOne', async () => {
            const recColl = testDb.collection('perf08_record');
            const roundsColl = testDb.collection('perf08_rounds');
            const statusColl = testDb.collection('perf08_status');
            await Promise.all([recColl.deleteMany({}), roundsColl.deleteMany({}), statusColl.deleteMany({})]);

            const tid1 = new ObjectId();
            const tid2 = new ObjectId();
            const tid3 = new ObjectId();
            await recColl.insertMany([
                { _id: new ObjectId(), domainId: 'd', contest: tid1, uid: 10, pid: 1, lang: 'cc.cc17', status: STATUS.STATUS_ACCEPTED, score: 100, code: 'int main() { return 0; }' },
                { _id: new ObjectId(), domainId: 'd', contest: tid1, uid: 10, pid: 2, lang: 'cc.cc17', status: STATUS.STATUS_WRONG_ANSWER, score: 0, code: null },
                { _id: new ObjectId(), domainId: 'd', contest: tid1, uid: 10, pid: 3, lang: 'cc.cc17', status: STATUS.STATUS_WRONG_ANSWER, score: 0 },
                { _id: new ObjectId(), domainId: 'd', contest: tid3, uid: 10, pid: 1, lang: 'cc.cc17', status: STATUS.STATUS_ACCEPTED, score: 100, code: 'ok' },
            ]);
            await statusColl.insertOne({ domainId: 'd', docType: 30, docId: tid1, uid: 10, attend: 1, score: 100 });

            let recordFindCalled = false;
            const recProxy = new Proxy(recColl, {
                get(target, prop, receiver) {
                    if (prop === 'find') {
                        return (...args: any[]) => {
                            if (args[1]?.projection?.code) recordFindCalled = true;
                            return (target.find as any)(...args);
                        };
                    }
                    const val = Reflect.get(target, prop, receiver);
                    return typeof val === 'function' ? val.bind(target) : val;
                },
            });

            const contestDocs = [
                { docId: tid1, domainId: 'd', title: 'C1', rule: 'homework', pids: [1, 2, 3], beginAt: new Date('2026-01-01'), endAt: new Date('2026-01-10') },
                { docId: tid2, domainId: 'd', title: 'C2', rule: 'homework', pids: [1], beginAt: new Date('2026-01-02'), endAt: new Date('2026-01-11') },
                { docId: tid3, domainId: 'd', title: 'C3', rule: 'homework', pids: [1], beginAt: new Date('2026-01-03'), endAt: new Date('2026-01-12') },
            ];
            const makeCursor = (rows: any[]) => {
                const c: any = {
                    sort: () => c,
                    limit: () => c,
                    project: () => c,
                    toArray: async () => rows,
                };
                return c;
            };

            const directory: StudentDirectory = {
                listSchools: async () => [],
                getSchool: async () => null,
                listUserGroups: async () => [],
                findStudentByUserId: async () => null,
                findStudentsByUserIds: async () => ({}),
                searchBoundStudents: async () => [],
                findBoundStudentsByGroupIds: async () => [],
                findStudentsByGroupIds: async () => [],
                loadExamRosterUserbindSnapshot: async () => {
                    throw new Error('unused');
                },
                lookupStudent: async () => ({ found: false, eligibleContestIds: [] }),
            };

            await withStudentDirectory(directory, async () => {
                await withStubbedModules(
                    {
                        './record': { default: { coll: recProxy } },
                        './contest': {
                            getMulti: (_d: string, q: any) => {
                                const ids: ObjectId[] | undefined = q?.docId?.$in;
                                return makeCursor(ids ? contestDocs.filter((c) => ids.some((id) => id.equals(c.docId))) : contestDocs);
                            },
                            getMultiStatus: () => makeCursor([{ docId: tid1, uid: 10, score: 100, attend: 1 }]),
                        },
                        './document': { TYPE_CONTEST: 30 },
                        './problem': { default: {} },
                        './user': { default: { getListForRender: async () => ({ 10: { _id: 10, uname: 's10' } }) } },
                        '../lib/set-paper-facts': { loadPaperProblemFacts: async () => new Map() },
                        '../lib/container-visibility': {
                            loadTeacherContainerScope: async () => ({ courseContestIds: [], courseIds: [], homeworkIds: [], examIds: [] }),
                            teacherSeesContest: () => true,
                        },
                        '../lib/teach-permissions': { canManageTeachContainer: () => true },
                        '../service/db': {
                            collection: (name: string) => {
                                if (name === 'contest.rounds') return roundsColl;
                                if (name === 'document.status') return statusColl;
                                return testDb.collection(`perf08_${name}`);
                            },
                        },
                    },
                    (f) => f.endsWith('/model/course-portrait-data.ts'),
                    async () => {
                        const mod = require('../src/model/course-portrait-data');
                        const actor = { _id: 2, hasPriv: () => true, hasPerm: () => true, own: () => true };
                        const course = { docId: new ObjectId(), owner: 2, dag: [] };

                        const candidates = await mod.listCandidatePortraitSources('d', actor, course, new Date('2026-02-01'));
                        const byTid = new Map(candidates.map((c: any) => [c.tid, c]));
                        assert.equal((byTid.get(tid1.toHexString()) as any)?.hasSubmissions, true);
                        assert.equal((byTid.get(tid2.toHexString()) as any)?.hasSubmissions, false);
                        assert.equal((byTid.get(tid3.toHexString()) as any)?.hasSubmissions, true);

                        const collected = await mod.collectCoursePortraitData({
                            domainId: 'd',
                            course,
                            sources: [{ tid: tid1.toHexString(), optional: false }],
                            now: new Date('2026-02-01'),
                        });
                        assert.equal(recordFindCalled, false, 'must not project raw code via find()');
                        const subs = collected.engineSources[0].submissions;
                        assert.equal(subs.length, 3);
                        assert.deepEqual(
                            subs.map((s: any) => s.codeLength).sort((a: number, b: number) => a - b),
                            [0, 0, 'int main() { return 0; }'.length],
                        );
                    },
                    ['../src/model/course-portrait-data.ts'],
                );
            });
        });

        it('rechecks staleness inside withCoursePortraitBoundary so concurrent refreshes compute only once', async () => {
            const portraitColl = testDb.collection('p049_portraits');
            await portraitColl.deleteMany({});
            const courseId = new ObjectId();
            const staleAt = new Date(Date.now() - 30 * 60_000);
            await portraitColl.insertOne({
                _id: new ObjectId(),
                domainId: 'd',
                courseId,
                config: {
                    sources: [],
                    requestedK: 'auto',
                    published: false,
                    showSpeedBurstAward: true,
                    archetypeOverrides: {},
                    revision: 1,
                    updatedAt: staleAt,
                    updatedBy: 2,
                },
                result: { activeStudents: 0, computedAt: staleAt },
            });

            await withStubbedModules(
                {
                    '../service/db': { collection: () => portraitColl, ensureIndexes: async () => undefined },
                    './training': { get: async () => ({ kind: 'course' }) },
                },
                (f) => f.endsWith('/model/course-portrait.ts'),
                async () => {
                    const mod = require('../src/model/course-portrait');
                    let computeCount = 0;
                    const now = new Date();
                    const run = () =>
                        mod.refreshCoursePortraitResult({
                            domainId: 'd',
                            courseId,
                            actorUid: 2,
                            now,
                            compute: async () => {
                                computeCount++;
                                await new Promise((r) => setTimeout(r, 25));
                                return { activeStudents: 42, computedAt: now };
                            },
                        });
                    const results = await Promise.all([run(), run(), run(), run(), run()]);
                    assert.equal(computeCount, 1, 'concurrent stale refresh must compute exactly once');
                    assert.ok(results.every((doc: any) => doc.result.activeStudents === 42));

                    // Explicit onlyIfStale on fresh doc also skips recompute
                    await mod.refreshCoursePortraitResult({
                        domainId: 'd',
                        courseId,
                        actorUid: 2,
                        now,
                        onlyIfStale: true,
                        compute: async () => {
                            computeCount++;
                            return { activeStudents: 99, computedAt: now };
                        },
                    });
                    assert.equal(computeCount, 1);
                },
                ['../src/model/course-portrait.ts'],
            );
        });
    });

    describe('PERF-09: AdminAccountsHandler MongoDB filter/sort/skip/limit pushdown & page-only hydration', () => {
        it('pushes filters/sort/pagination to MongoDB and hydrates only the current page UIDs', async () => {
            const usersColl = testDb.collection<any>('perf09_users');
            const domainUserColl = testDb.collection('perf09_domain_user');
            const oauthColl = testDb.collection('perf09_oauth');
            const groupColl = testDb.collection('perf09_group');
            const studentsColl = testDb.collection('userbind.students');
            await Promise.all([
                usersColl.deleteMany({}),
                domainUserColl.deleteMany({}),
                oauthColl.deleteMany({}),
                groupColl.deleteMany({}),
                studentsColl.deleteMany({}),
            ]);

            const users = Array.from({ length: 120 }, (_, i) => {
                const uid = i + 2;
                return {
                    _id: uid,
                    uname: `user_${String(uid).padStart(3, '0')}`,
                    unameLower: `user_${String(uid).padStart(3, '0')}`,
                    mail: `u${uid}@example.com`,
                    mailLower: `u${uid}@example.com`,
                    priv: uid === 2 ? -1 : uid % 10 === 0 ? 0 : PRIV.PRIV_USER_PROFILE,
                    regat: new Date(Date.UTC(2026, 0, 1) + uid * 3600_000),
                    loginat: new Date(Date.UTC(2026, 1, 1) + uid * 3600_000),
                    tfa: uid % 7 === 0 ? 'SECRET' : undefined,
                    authenticators: uid % 11 === 0 ? [{ name: 'key' }] : [],
                };
            });
            await usersColl.insertMany(users);
            await domainUserColl.insertMany([
                { domainId: 'system', uid: 25, displayName: '特级展示名', role: 'student', join: true },
                { domainId: 'system', uid: 26, displayName: '普通同学', role: 'teacher', join: true },
            ]);
            await oauthColl.insertMany([{ uid: 25, platform: 'github' }]);
            await studentsColl.insertMany([
                { _id: new ObjectId(), domainId: 'system', schoolId: new ObjectId(), studentId: '20260025', realName: '王小明', groupIds: [], boundUserId: 25, boundAt: new Date() },
                { domainId: 'system', boundUserId: '26' },
                { domainId: 'system', boundUserId: null },
                { domainId: 'other', boundUserId: 27 },
            ]);

            const hydratedBatches: number[][] = [];
            const directory: StudentDirectory = {
                listSchools: async () => [],
                getSchool: async () => null,
                listUserGroups: async () => [],
                findStudentByUserId: async () => null,
                findStudentsByUserIds: async (_d, uids) => {
                    hydratedBatches.push([...uids]);
                    const docs = await studentsColl.find({ domainId: 'system', boundUserId: { $in: uids } }).toArray();
                    return Object.fromEntries(docs.map((doc: any) => [String(doc.boundUserId), doc]));
                },
                searchBoundStudents: async (_d, query) => {
                    const docs = await studentsColl
                        .find({
                            domainId: 'system',
                            boundUserId: { $gt: 0 },
                            $or: [{ studentId: { $regex: query, $options: 'i' } }, { realName: { $regex: query, $options: 'i' } }],
                        })
                        .toArray();
                    return docs.map((d: any) => ({ boundUserId: d.boundUserId, studentId: d.studentId, realName: d.realName }));
                },
                findBoundStudentsByGroupIds: async () => [],
                findStudentsByGroupIds: async () => [],
                loadExamRosterUserbindSnapshot: async () => {
                    throw new Error('unused');
                },
                lookupStudent: async () => ({ found: false, eligibleContestIds: [] }),
            };

            class FakeHandler {
                args: any = { domainId: 'system' };
                session: any = {};
                request: any = { headers: {}, path: '/admin/accounts', ip: '127.0.0.1' };
                response: any = { body: {} };
                user: any = { _id: 2, hasPriv: () => true };
                ctx: any = { oauth: { coll: oauthColl, list: async () => [] } };
                checkPriv() {}
                url(name: string) {
                    return `/${name}`;
                }
            }

            await withStudentDirectory(directory, async () => {
                await withStubbedModules(
                    {
                        '../service/server': {
                            Handler: FakeHandler,
                            param: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                            Types: new Proxy({}, { get: () => [String, () => true] }),
                        },
                        '../service/db': { collection: (name: string) => testDb.collection(name) },
                        '../model/user': {
                            default: { coll: usersColl, collGroup: groupColl },
                            handleMailLower: (m: string) => m.toLowerCase(),
                        },
                        '../model/domain': {
                            default: {
                                collUser: domainUserColl,
                                getMulti: () => ({
                                    project: () => ({ sort: () => ({ toArray: async () => [{ _id: 'system', name: 'System' }] }) }),
                                }),
                                get: async () => ({ _id: 'system', name: 'System' }),
                                getRoles: async () => [{ _id: 'default' }, { _id: 'student' }, { _id: 'teacher' }],
                            },
                        },
                        '../model/system': {
                            default: {
                                get: (key: string) => (key === 'default.priv' ? PRIV.PRIV_USER_PROFILE : 'Asia/Shanghai'),
                            },
                        },
                        '../lib/avatar': { default: () => '/avatar.png' },
                    },
                    (f) => f.endsWith('/handler/admin-account.ts'),
                    async () => {
                        const { AdminAccountsHandler } = require('../src/handler/admin-account');
                        const h = new AdminAccountsHandler();
                        await h.get({ page: 2, pageSize: 20, sort: 'uid', order: 'asc' });

                        assert.equal(h.response.body.total, 120);
                        assert.equal(h.response.body.page, 2);
                        assert.equal(h.response.body.accounts.length, 20);
                        assert.equal(h.response.body.accounts[0].uid, 22);
                        assert.deepEqual(hydratedBatches[0].length, 20, 'must hydrate only the 20 users on page 2');

                        // Admin filter matches superadmin (priv = -1)
                        await h.get({ admin: 'yes', page: 1, pageSize: 20 });
                        assert.deepEqual(h.response.body.accounts.map((a: any) => a.uid), [2]);

                        // Only numeric student bindings from the system domain count.
                        await h.get({ binding: 'bound', page: 1, pageSize: 20 });
                        assert.deepEqual(h.response.body.accounts.map((a: { uid: number }) => a.uid), [25]);
                        await h.get({ binding: 'bound', q: '王小明', page: 1, pageSize: 20 });
                        assert.deepEqual(h.response.body.accounts.map((a: any) => a.uid), [25]);
                        assert.equal(h.response.body.accounts[0].binding?.studentId, '20260025');

                        // Security oauth filter
                        await h.get({ security: 'oauth', page: 1, pageSize: 20 });
                        assert.deepEqual(h.response.body.accounts.map((a: any) => a.uid), [25]);
                    },
                    ['../src/handler/admin-account.ts'],
                );
            });
        });
    });

    describe('OOM-04: ContestCodeHandler streaming ZIP, projection, concurrency <= 4 & abort cleanup', () => {
        it('streams valid zip with max storage concurrency <= 4 and destroys streams on abort', async () => {
            const recColl = testDb.collection('oom04_records');
            await recColl.deleteMany({});
            const tid = new ObjectId();
            const rids = Array.from({ length: 12 }, () => new ObjectId());
            await recColl.insertMany(
                rids.map((id, idx) => ({
                    _id: id,
                    domainId: 'd',
                    uid: 100 + idx,
                    pid: 1,
                    contest: tid,
                    lang: 'cc.cc17',
                    ...(idx < 10 ? { files: { code: `sub_${idx}#main.cpp` } } : { code: `// inline ${idx}` }),
                    testCases: Array.from({ length: 50 }, () => ({ message: 'huge'.repeat(20) })),
                })),
            );

            let inFlight = 0;
            let maxInFlight = 0;
            const createdStreams: Readable[] = [];
            let streamMode: 'normal' | 'abort' | 'prefetch_error' = 'normal';

            const storageStub = {
                async get(key: string) {
                    inFlight++;
                    if (inFlight > maxInFlight) maxInFlight = inFlight;
                    await new Promise((r) => setTimeout(r, 15));
                    inFlight--;
                    let s: Readable;
                    if (streamMode === 'abort') {
                        s = new Readable({
                            read() {
                                this.push(Buffer.from(`chunk-${key}`));
                            },
                        });
                    } else if (streamMode === 'prefetch_error') {
                        if (key.endsWith('sub_0')) {
                            // Slow first stream so sub_1 sits in pending[] while sub_0 is writing.
                            let emitted = false;
                            s = new Readable({
                                read() {
                                    if (emitted) return;
                                    emitted = true;
                                    setTimeout(() => {
                                        this.push(Buffer.from('slow-first'));
                                        this.push(null);
                                    }, 40);
                                },
                            });
                        } else if (key.endsWith('sub_1')) {
                            // Emit error asynchronously while queued in pending[] before Readable.toWeb().
                            s = new Readable({ read() {} });
                            setTimeout(() => {
                                if (!s.destroyed) s.emit('error', new Error('ENOENT: missing object'));
                            }, 5);
                        } else {
                            s = new Readable({ read() {} });
                        }
                    } else {
                        s = Readable.from([Buffer.from(`content:${key}`)]);
                    }
                    createdStreams.push(s);
                    return s;
                },
            };

            class FakeHandler {
                domain = { _id: 'd' };
                user = { _id: 2, own: () => true, hasPerm: () => true, hasPriv: () => true };
                response: any = { body: null };
                context: any = { req: { once() {}, off() {} }, res: { once() {}, off() {}, writableFinished: false } };
                async limitRate() {
                    return undefined;
                }

                checkPerm() {}

                binary(data: any, name?: string) {
                    this.response.body = data;
                    this.response.name = name;
                }
            }

            await withStubbedModules(
                {
                    '../service/server': {
                        Handler: FakeHandler,
                        ConnectionHandler: FakeHandler,
                        param: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                        query: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                        post: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                        subscribe: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    },
                    '../model/contest': {
                        RULES: { oi: { hidden: false, features: ['download'] } },
                        get: async () => ({ docId: tid, domainId: 'd', title: 'Exam1', rule: 'oi', owner: 2 }),
                        requirePublishedForStudent: () => undefined,
                        getParticipationMode: () => 'individual',
                        getAndListStatus: async () => [
                            null,
                            rids.map((id, idx) => ({
                                uid: 100 + idx,
                                detail: { 1: { rid: id, status: STATUS.STATUS_ACCEPTED, score: 100 } },
                            })),
                        ],
                        canShowRecordForUser: async () => true,
                        isDone: () => true,
                    },
                    '../model/record': {
                        default: {
                            getMulti: (_d: string, q: any) => recColl.find(q),
                        },
                    },
                    '../model/storage': { default: storageStub },
                },
                (f) => f.endsWith('/handler/contest.ts'),
                async () => {
                    const { ContestCodeHandler } = require('../src/handler/contest');
                    const h = new ContestCodeHandler();
                    await h.get('d', tid, false);
                    assert.ok(h.response.body instanceof Readable, 'response.body must be a Readable stream');

                    const chunks: Buffer[] = [];
                    for await (const chunk of h.response.body as Readable) {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    }
                    assert.ok(maxInFlight <= 4, `expected storage.get concurrency <= 4, got ${maxInFlight}`);

                    const zr = new ZipReader(new Uint8ArrayReader(new Uint8Array(Buffer.concat(chunks))));
                    const entries = await zr.getEntries();
                    assert.equal(entries.length, 12);
                    const mainEntry = entries.find((e) => e.filename.endsWith('main.cpp'));
                    assert.ok(mainEntry && !mainEntry.directory && 'getData' in mainEntry && typeof mainEntry.getData === 'function');
                    const sample = await mainEntry.getData(new TextWriter());
                    assert.match(sample, /^content:submission\/sub_\d+$/);
                    await zr.close();

                    // Abort mid-stream destroys open storage streams
                    streamMode = 'abort';
                    createdStreams.length = 0;
                    const hAbort = new ContestCodeHandler();
                    await hAbort.get('d', tid, false);
                    const abortStream = hAbort.response.body as Readable;
                    abortStream.once('error', () => {});
                    await new Promise((r) => setTimeout(r, 40));
                    abortStream.destroy();
                    await new Promise((r) => setTimeout(r, 60));
                    assert.ok(createdStreams.every((s) => s.destroyed), 'all open storage streams must be destroyed on abort');

                    // Prefetched stream emitting error while queued in pending[] must not cause uncaught error and must destroy all streams
                    streamMode = 'prefetch_error';
                    createdStreams.length = 0;
                    const hErr = new ContestCodeHandler();
                    await hErr.get('d', tid, false);
                    const errStream = hErr.response.body as Readable;
                    await assert.rejects(async () => {
                        for await (const _chunk of errStream) {
                            // drain until error
                        }
                    }, /ENOENT: missing object/);
                    await new Promise((r) => setTimeout(r, 60));
                    assert.ok(createdStreams.length >= 2);
                    assert.ok(createdStreams.every((s) => s.destroyed), 'all prefetched storage streams must be destroyed after early error');
                },
                ['../src/handler/contest.ts'],
            );
        });
    });

    describe('OOM-11: CourseVideoWriteHandler boundary lock, upsert:false & orphan cleanup', () => {
        it('serializes concurrent uploads without lost updates and never resurrects a deleted course', async () => {
            const docColl = testDb.collection('oom11_document');
            await docColl.deleteMany({});
            const tid = new ObjectId();
            await docColl.insertOne({
                _id: tid,
                domainId: 'd',
                docType: 40,
                docId: tid,
                kind: 'course',
                owner: 2,
                title: 'Course 1',
                dag: [{ _id: 1, title: 'Ch1', requireNids: [], pids: [], videos: [] }],
            });

            const tmpDir = mkdtempSync(join(tmpdir(), 'wave1-video-'));
            const f1 = join(tmpDir, 'a.mp4');
            const f2 = join(tmpDir, 'b.mp4');
            writeFileSync(f1, 'video-bytes-1');
            writeFileSync(f2, 'video-bytes-2');

            const stored = new Set<string>();
            const deleted: string[] = [];
            const storageStub = {
                put: async (key: string) => {
                    await new Promise((r) => setTimeout(r, 20));
                    stored.add(key);
                },
                getMeta: async (key: string) => (stored.has(key) ? { size: 13 } : null),
                del: async (keys: string[]) => {
                    for (const k of keys) {
                        stored.delete(k);
                        deleted.push(k);
                    }
                },
            };

            class FakeHandler {
                domain = { _id: 'd' };
                user = { _id: 2, hasPriv: () => true, hasPerm: () => true, own: () => true };
                request: any = { files: {}, body: {} };
                response: any = { body: {} };
            }

            try {
                await withStubbedModules(
                    {
                        '../service/server': {
                            Handler: FakeHandler,
                            param: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                            Types: new Proxy({}, { get: () => () => ({}) }),
                        },
                        '../model/document': { TYPE_TRAINING: 40, coll: docColl },
                        '../model/training': {
                            get: async (domainId: string, docId: ObjectId) => {
                                const doc = await docColl.findOne({ domainId, docType: 40, docId });
                                if (!doc) throw new TrainingNotFoundError(domainId, docId);
                                return doc;
                            },
                        },
                        '../model/storage': { default: storageStub },
                        '../model/problem': { default: { assertProblemAclDomain: () => undefined } },
                        '../model/oplog': { log: async () => undefined },
                        '../lib/course-access': {
                            canManageCourse: () => true,
                            courseAccessibleTo: async () => true,
                            courseUserGroupIds: async () => new Set(),
                            isCourseHidden: () => false,
                        },
                    },
                    (f) => f.endsWith('/handler/course-video.ts'),
                    async () => {
                        const { CourseVideoWriteHandler } = require('../src/handler/course-video');
                        const h1 = new CourseVideoWriteHandler();
                        const h2 = new CourseVideoWriteHandler();
                        await h1.prepare('d', tid);
                        await h2.prepare('d', tid);
                        h1.request.files = { file: { filepath: f1, originalFilename: 'a.mp4', size: 13 } };
                        h2.request.files = { file: { filepath: f2, originalFilename: 'b.mp4', size: 13 } };

                        // Concurrent uploads with stale prepared tdoc must BOTH survive in dag
                        await Promise.all([h1.postUpload('d', tid, 1, 0, 'Vid A'), h2.postUpload('d', tid, 1, 0, 'Vid B')]);
                        const afterConcurrent = await docColl.findOne({ _id: tid });
                        assert.equal(afterConcurrent?.dag[0].videos.length, 2, 'concurrent uploads must not overwrite each other');

                        // Replace with extension change cleans up old storage key
                        const firstVideoId = afterConcurrent!.dag[0].videos[0].id;
                        const oldKey = `course/d/${tid.toHexString()}/video/${firstVideoId}/r1.mp4`;
                        const hRep = new CourseVideoWriteHandler();
                        await hRep.prepare('d', tid);
                        const fWebm = join(tmpDir, 'c.webm');
                        writeFileSync(fWebm, 'webm-bytes');
                        hRep.request.body = { requireRewatch: 'false' };
                        hRep.request.files = { file: { filepath: fWebm, originalFilename: 'c.webm', size: 10 } };
                        await hRep.postReplace('d', tid, firstVideoId, 'Vid A webm');
                        assert.ok(deleted.includes(oldKey), 'old storage key must be reclaimed after replace');

                        // Deleting course during upload must NOT resurrect it and must clean up uploaded blob
                        const hDel = new CourseVideoWriteHandler();
                        await hDel.prepare('d', tid);
                        hDel.request.files = { file: { filepath: f1, originalFilename: 'late.mp4', size: 13 } };
                        await docColl.deleteOne({ _id: tid });
                        const beforeDeletedCount = deleted.length;
                        await assert.rejects(() => hDel.postUpload('d', tid, 1, 0, 'Ghost'), TrainingNotFoundError);
                        assert.equal(await docColl.countDocuments({ _id: tid }), 0, 'deleted course must never be resurrected');
                        assert.equal(deleted.length, beforeDeletedCount + 1, 'orphaned blob must be deleted on upload failure');
                    },
                    ['../src/handler/course-video.ts'],
                );
            } finally {
                rmSync(tmpDir, { recursive: true, force: true });
            }
        });
    });

    describe('PERF-02: RecordDetailConnectionHandler bounded policy checks and Wave 0 preservation', () => {
        it('checks the contest before and after projection while keeping files={} and code sanitization', async () => {
            const rid = new ObjectId();
            const tid = new ObjectId();
            let contestGetCalls = 0;
            let applyProjectionCalls = 0;
            let problemGetCalls = 0;
            const currentContest = {
                docId: tid,
                domainId: 'd',
                pids: [101],
                setConfig: { ...createDraftConfig('contest'), publication: 'published' },
            };
            const currentRecord = {
                _id: rid,
                domainId: 'd',
                pid: 101,
                uid: 10,
                contest: tid,
                status: STATUS.STATUS_ACCEPTED,
                code: 'SECRET',
                files: { code: '1#a.cpp' },
                compilerTexts: ['warn'],
            };

            class FakeHandler {
                domain = { _id: 'd' };
                args: any = { domainId: 'd' };
                user: any = {
                    _id: 20,
                    uname: 'u20',
                    hasPerm: (p: bigint) => p === PERM.PERM_VIEW_RECORD,
                    hasPriv: () => false,
                    own: () => false,
                };

                session = {};
                request: any = { method: 'get', body: {} };
                response: any = { body: {}, addHeader() {} };
                active = true;
                sent: any[] = [];
                closed: any[] = [];

                checkPerm(...perms: bigint[]) {
                    if (!this.user.hasPerm(...perms)) throw new PermissionError(...perms);
                }

                checkPriv() {
                    throw new PermissionError();
                }

                send(payload: any) {
                    this.sent.push(payload);
                }

                close(code: number, reason: string) {
                    this.closed.push({ code, reason });
                }

                translate(s: string) {
                    return s;
                }

                url(n: string) {
                    return `/${n}`;
                }
            }

            await withStubbedModules(
                {
                    '../service/server': {
                        Handler: FakeHandler,
                        ConnectionHandler: FakeHandler,
                        param: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                        subscribe: () => (_t: any, _k: any, d: PropertyDescriptor) => d,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    },
                    './contest': {
                        ContestDetailBaseHandler: FakeHandler,
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    },
                    '../model/record': {
                        default: {
                            RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                            RECORD_GENERATE: new ObjectId('000000000000000000000001'),
                            RECORD_VERIFY: new ObjectId('000000000000000000000002'),
                            PROJECTION_LIST: ['_id', 'pid', 'uid', 'status'],
                            get: async () => currentRecord,
                        },
                    },
                    '../model/contest': {
                        get: async () => {
                            contestGetCalls++;
                            return currentContest;
                        },
                        getStatus: async () => ({ attend: 1 }),
                        getParticipationMode: () => 'individual',
                        isClientRequired: () => false,
                        isOngoing: () => true,
                        isDone: () => false,
                        canShowRecordForUser: async () => true,
                        canShowSelfRecordForUser: async () => true,
                        applyProjection: async (_t: any, r: any) => {
                            applyProjectionCalls++;
                            return r;
                        },
                    },
                    '../model/problem': {
                        default: {
                            PROJECTION_PUBLIC: ['docId', 'title'],
                            PROJECTION_LIST: ['docId', 'title'],
                            get: async () => {
                                problemGetCalls++;
                                return { domainId: 'd', docId: 101, title: 'P101', problemKind: 'programming' };
                            },
                            getStatus: async () => ({ status: STATUS.STATUS_WRONG_ANSWER }),
                        },
                    },
                    '../model/problem-access': {
                        PROBLEM_ACL_INTERNAL_FIELDS: new Set(),
                        readContextViewableProblem: async () => ({ domainId: 'd', docId: 101, title: 'P101', problemKind: 'programming' }),
                    },
                    '../lib/set-participation-access': {
                        assertSetParticipation: async () => ({ status: { attend: 1 } }),
                    },
                    '../lib/set-permissions': {
                        canUseSetCapability: async () => true,
                        isSetManager: () => false,
                    },
                    '../lib/record-judge-presentation': {
                        formatRecordJudgeMessages: (r: any) => r,
                    },
                },
                (f) => f.endsWith('/handler/record.ts'),
                async () => {
                    const { RecordDetailConnectionHandler } = require('../src/handler/record');
                    const h = new RecordDetailConnectionHandler();
                    await h.prepare('d', rid, undefined, false, true);
                    // Wait for the leading throttled sendUpdate to finish
                    await new Promise((r) => setTimeout(r, 30));

                    contestGetCalls = 0;
                    applyProjectionCalls = 0;
                    problemGetCalls = 0;

                    await h.sendUpdate(currentRecord);
                    assert.equal(contestGetCalls, 2, 'sendUpdate must check the policy before projection and before delivery');
                    assert.equal(applyProjectionCalls, 1, 'sendUpdate must call applyProjection at most once per tick');
                    assert.equal(problemGetCalls, 0, 'sendUpdate must not re-fetch problem via problem.get');
                    const last = h.sent.at(-1);
                    assert.equal(last.rdoc.code, '');
                    assert.deepEqual(last.rdoc.files, {});
                    assert.deepEqual(last.rdoc.compilerTexts, []);
                    await h.cleanup();
                },
                ['../src/handler/record.ts'],
            );
        });
    });
});
