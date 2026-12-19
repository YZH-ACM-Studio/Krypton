import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { expect } from 'chai';
import { type Collection, type Db, type IndexDescription, MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createDraftConfig, parseSetConfig, STATUS } from '@hydrooj/common';
import { AccountStateConflictError, InvalidJoinInvitationCodeError, ValidationError } from '../src/error';

(global as any).Hydro = { model: { system: { get: () => '' } }, module: { hash: {} }, ui: {} };
const { PERM, PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');

let mongoServer: MongoMemoryServer | null = null;
let mongodProc: ChildProcess | null = null;
let mongodTmpDir: string | null = null;
let client: MongoClient;
let database: Db;

async function startMongo(): Promise<string> {
    const candidates = ['/opt/homebrew/bin/mongod', '/usr/local/bin/mongod', '/usr/bin/mongod'];
    const mongodBin = candidates.find((candidate) => fs.existsSync(candidate));
    if (!mongodBin) {
        mongoServer = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        return mongoServer.getUri();
    }
    mongodTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-batch6-idx-'));
    const port = 28120 + Math.floor(Math.random() * 500);
    mongodProc = spawn(mongodBin, [
        '--dbpath', mongodTmpDir,
        '--port', String(port),
        '--bind_ip', '127.0.0.1',
        '--quiet',
        '--logpath', path.join(mongodTmpDir, 'mongod.log'),
    ]);
    const uri = `mongodb://127.0.0.1:${port}/batch6_hotpath`;
    for (let i = 0; i < 50; i++) {
        const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 300 });
        try {
            await probe.connect();
            await probe.db().command({ ping: 1 });
            await probe.close();
            return uri;
        } catch {
            await probe.close().catch(() => {});
            await new Promise((r) => setTimeout(r, 150));
        }
    }
    throw new Error('Failed to start local mongod for Batch 6 verification');
}

function planStages(plan: any): string {
    const stages: string[] = [];
    function walk(node: any) {
        if (!node || typeof node !== 'object') return;
        if (node.stage) stages.push(node.indexName ? `${node.stage}(${node.indexName})` : node.stage);
        if (node.inputStage) walk(node.inputStage);
        if (Array.isArray(node.inputStages)) node.inputStages.forEach(walk);
        if (node.queryPlan) walk(node.queryPlan);
    }
    walk(plan?.queryPlanner?.winningPlan);
    return stages.join(' <- ');
}

function loadWithMockedDeps<T>(
    filePath: string,
    resolver: (request: string, parentFilename: string) => unknown,
    extraCleanPaths: string[] = [],
): T {
    const resolvedTarget = require.resolve(filePath);
    const mod = Module as typeof Module & {
        _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    };
    const originalLoad = mod._load;
    const savedEntries = new Map<string, NodeModule | undefined>();
    const deleteKey = (key: string) => {
        if (!savedEntries.has(key)) savedEntries.set(key, require.cache[key]);
        delete require.cache[key];
    };
    deleteKey(resolvedTarget);
    for (const extra of extraCleanPaths) deleteKey(require.resolve(extra));
    mod._load = function mockLoad(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        const parentFile = parent?.filename || '';
        const mocked = resolver(request, parentFile);
        if (mocked !== undefined) return mocked;
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require(resolvedTarget) as T;
    } finally {
        mod._load = originalLoad;
        delete require.cache[resolvedTarget];
        for (const [key, prev] of savedEntries) {
            if (prev) require.cache[key] = prev;
            else delete require.cache[key];
        }
    }
}

function createDbShim(targetDb: Db, dbFailures: string[] = []) {
    return {
        collection: (name: string) => {
            const real = targetDb.collection(name);
            if (name !== 'event') return real;
            return new Proxy(real, {
                get(target, prop, receiver) {
                    if (prop === 'watch') return () => new EventEmitter();
                    return Reflect.get(target, prop, receiver);
                },
            });
        },
        async ensureIndexes<T>(coll: Collection<T>, ...args: IndexDescription[]) {
            let existed: any[] = [];
            try { existed = await coll.listIndexes().toArray(); } catch {}
            for (const index of args) {
                const hit = existed.find((t) => t.name === index.name || JSON.stringify(t.key) === JSON.stringify(index.key));
                if (!hit) {
                    try {
                        await coll.createIndexes([{ ...index, background: true }]);
                    } catch (error) {
                        dbFailures.push(`${coll.collectionName}.${index.name}: ${String(error)}`);
                    }
                }
            }
        },
    };
}

describe('Batch 6: OJ Backend Hot-Path & Indexing', () => {
    const prevInstance = process.env.NODE_APP_INSTANCE;

    before(async () => {
        const uri = await startMongo();
        client = new MongoClient(uri);
        await client.connect();
        database = client.db('batch6_hotpath');
    });

    after(async () => {
        if (prevInstance === undefined) delete process.env.NODE_APP_INSTANCE;
        else process.env.NODE_APP_INSTANCE = prevInstance;
        if (client) await client.close().catch(() => {});
        if (mongoServer) await mongoServer.stop();
        if (mongodProc) {
            mongodProc.kill('SIGTERM');
            await new Promise((resolve) => mongodProc!.once('exit', resolve));
        }
        if (mongodTmpDir) fs.rmSync(mongodTmpDir, { recursive: true, force: true });
    });

    describe('PERF-156 / PERF-157 / PERF-146 / PERF-091: indexes and IXSCAN query plans', () => {
        it('creates taskRid, sudoSession, oplog partial indexes, auto-discovers oplog.apply, and serves all live queries with IXSCAN', async () => {
            process.env.NODE_APP_INSTANCE = '0';
            (global as any).Hydro = { model: { system: { get: () => '' } }, module: { hash: {} }, ui: {} };

            const dbFailures: string[] = [];
            const dbShim = createDbShim(database, dbFailures);
            const fakeBus = { on() {}, broadcast() {}, parallel: async () => {} };
            const noopCtx = { db: dbShim, on() {}, interval() {}, mixin() {} };

            const commonMocks = (request: string, parentFile: string) => {
                if (request === '../service/db' || request.endsWith('/service/db')) return dbShim;
                if (request === '../service/bus' || request.endsWith('/service/bus')) return fakeBus;
                if (request === '../utils') return { ArgMethod: () => {}, Time: { getObjectID: () => new ObjectId() }, buildProjection: (f: any) => f, randomstring: () => 'rnd', sleep: async () => {} };
                if (parentFile.endsWith('/model/user.ts')) {
                    if (request === './domain') return { default: {} };
                    if (request === './setting') return { SETTINGS_BY_KEY: {}, DOMAIN_USER_SETTINGS_BY_KEY: {}, FLAG_PUBLIC: 1, FLAG_PRIVATE: 2 };
                    if (request === './system') return { default: { get: () => 0 } };
                    if (request === './token') return { default: {} };
                }
                return undefined;
            };

            const taskMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
                path.resolve(__dirname, '../src/model/task.ts'),
                commonMocks,
            );
            const tokenMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
                path.resolve(__dirname, '../src/model/token.ts'),
                commonMocks,
            );
            const oplogMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
                path.resolve(__dirname, '../src/model/oplog.ts'),
                commonMocks,
            );
            const userMod = loadWithMockedDeps<{ apply: () => Promise<void> }>(
                path.resolve(__dirname, '../src/model/user.ts'),
                commonMocks,
            );

            // Confirm builtinModel discovery rule (`'apply' in module`) matches oplog.ts
            expect('apply' in oplogMod && typeof oplogMod.apply === 'function').to.equal(true);

            await Promise.all([
                taskMod.apply(noopCtx),
                tokenMod.apply(noopCtx),
                oplogMod.apply(noopCtx),
                userMod.apply(),
            ]);
            expect(dbFailures).to.deep.equal([]);

            const indexMap = async (collName: string) =>
                new Map((await database.collection(collName).indexes()).map((idx) => [idx.name, idx]));

            const taskIdx = await indexMap('task');
            expect(taskIdx.has('taskRid')).to.equal(true);
            expect(taskIdx.get('taskRid')?.partialFilterExpression).to.deep.equal({ rid: { $exists: true } });

            const tokenIdx = await indexMap('token');
            expect(tokenIdx.has('sudoSession')).to.equal(true);
            expect(tokenIdx.get('sudoSession')?.partialFilterExpression).to.deep.equal({ sudoUid: { $exists: true } });

            const oplogIdx = await indexMap('oplog');
            for (const name of ['typeUidTime', 'targetUidTime', 'targetUidsTime', 'domainNamespaceTime', 'domainRidType', 'domainBatchType']) {
                expect(oplogIdx.has(name), `missing oplog index ${name}`).to.equal(true);
                expect(oplogIdx.get(name)?.partialFilterExpression, `index ${name} should be partial`).to.be.an('object');
            }

            // Seed realistic datasets so MongoDB selects indexes instead of tiny-collection COLLSCAN.
            const now = Date.now();
            const targetRid = new ObjectId();
            const targetRid2 = new ObjectId();
            const targetBatchId = new ObjectId();

            await database.collection('task').insertMany(
                Array.from({ length: 120 }, (_, i) => ({
                    _id: new ObjectId(),
                    type: 'judge',
                    domainId: 'system',
                    priority: 0,
                    ...(i === 0 ? { rid: targetRid } : i === 1 ? { rid: targetRid2 } : i % 2 === 0 ? { rid: new ObjectId() } : {}),
                })),
            );

            await database.collection<any>('token').insertMany(
                Array.from({ length: 120 }, (_, i) => ({
                    _id: `tok-${i}`,
                    tokenType: 0,
                    uid: i === 0 ? 42 : i + 100,
                    ...(i === 1 ? { sudoUid: 42 } : i % 10 === 0 ? { sudoUid: i + 500 } : {}),
                    updateAt: new Date(now - i * 1000),
                    expireAt: new Date(now + 86_400_000),
                })),
            );

            await database.collection('oplog').insertMany([
                ...Array.from({ length: 120 }, (_, i) => ({
                    _id: new ObjectId(),
                    type: i % 3 === 0 ? 'user.loginSuccess' : 'misc.op',
                    uid: i === 0 ? 42 : i + 100,
                    domainId: 'system',
                    time: new Date(now - i * 1000),
                })),
                ...Array.from({ length: 80 }, (_, i) => ({
                    _id: new ObjectId(),
                    type: i % 2 === 0 ? 'admin.account.profile' : 'admin.account.bulk.disable',
                    ...(i % 2 === 0 ? { targetUid: i === 0 ? 42 : i + 200 } : { targetUids: i === 1 ? [42, 99] : [i + 300] }),
                    domainId: 'system',
                    time: new Date(now - i * 1000),
                })),
                ...Array.from({ length: 80 }, (_, i) => ({
                    _id: new ObjectId(),
                    type: i % 2 === 0 ? 'problem.pid-namespace.grant' : 'problem.managed.publish',
                    domainId: 'system',
                    namespaceId: i < 2 ? 'p5' : `ns_${i % 10}`,
                    time: new Date(now - i * 1000),
                })),
                ...Array.from({ length: 60 }, (_, i) => ({
                    _id: new ObjectId(),
                    type: 'record.score.rejudge_requested',
                    domainId: 'system',
                    rid: i === 0 ? targetRid : new ObjectId(),
                    operation: 'rejudge',
                    outcome: 'queued',
                    result: 'accepted',
                    time: new Date(now - i * 1000),
                })),
                ...Array.from({ length: 60 }, (_, i) => ({
                    _id: new ObjectId(),
                    type: 'contest.team-batch.snapshot',
                    domainId: 'system',
                    batchId: i === 0 ? targetBatchId : new ObjectId(),
                    result: 'success',
                    time: new Date(now - i * 1000),
                })),
            ]);

            await database.collection('user.group').insertMany(
                Array.from({ length: 120 }, (_, i) => ({
                    _id: new ObjectId(),
                    domainId: i % 2 === 0 ? 'system' : 'class1',
                    name: `g_${i}`,
                    uids: i < 2 ? [42, 43] : [1000 + i],
                })),
            );

            const checks: Array<{ label: string; exp: any; expectedIndexes: string[]; forbidSort?: boolean; maxDocsExamined?: number }> = [
                {
                    label: 'task findOne by rid',
                    exp: await database.collection('task').find({ rid: targetRid }).explain('executionStats'),
                    expectedIndexes: ['IXSCAN(taskRid)'],
                    forbidSort: true,
                },
                {
                    label: 'task deleteMany $in rid',
                    exp: await database.collection('task').find({ rid: { $in: [targetRid, targetRid2] } }).explain('executionStats'),
                    expectedIndexes: ['IXSCAN(taskRid)'],
                    forbidSort: true,
                },
                {
                    label: 'token getAccountSessionListByUid',
                    exp: await database.collection('token')
                        .find({ tokenType: 0, $or: [{ uid: 42 }, { sudoUid: 42 }] })
                        .sort({ updateAt: -1 })
                        .limit(100)
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(basic)', 'IXSCAN(sudoSession)'],
                    maxDocsExamined: 5,
                },
                {
                    label: 'token delAccountAccessByUid',
                    exp: await database.collection('token')
                        .find({ $or: [{ uid: 42 }, { tokenType: 0, sudoUid: 42 }] })
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(basic)', 'IXSCAN(sudoSession)'],
                    forbidSort: true,
                    maxDocsExamined: 5,
                },
                {
                    label: 'oplog loginSuccess activity',
                    exp: await database.collection('oplog')
                        .find({ type: 'user.loginSuccess', uid: 42 })
                        .sort({ time: -1 })
                        .limit(20)
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(typeUidTime)'],
                    forbidSort: true,
                    maxDocsExamined: 5,
                },
                {
                    label: 'oplog admin.account audit $or targetUid/targetUids',
                    exp: await database.collection('oplog')
                        .find({ type: { $regex: '^admin\\.account\\.' }, $or: [{ targetUid: 42 }, { targetUids: 42 }] })
                        .sort({ time: -1 })
                        .limit(50)
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(targetUidTime)', 'IXSCAN(targetUidsTime)'],
                    maxDocsExamined: 5,
                },
                {
                    label: 'oplog problem pid-namespace audits',
                    exp: await database.collection('oplog')
                        .find({
                            domainId: 'system',
                            namespaceId: { $in: ['p5', 'ns_3'] },
                            type: { $in: [/^problem\.pid-namespace\./, 'problem.managed.publish'] },
                        })
                        .sort({ time: -1, _id: -1 })
                        .limit(30)
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(domainNamespaceTime)'],
                },
                {
                    label: 'oplog record score cancellation recovery',
                    exp: await database.collection('oplog')
                        .find({
                            type: 'record.score.rejudge_requested',
                            domainId: 'system',
                            rid: targetRid,
                            operation: 'rejudge',
                            outcome: 'queued',
                            result: 'accepted',
                        })
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(domainRidType)'],
                    forbidSort: true,
                },
                {
                    label: 'oplog contest team-batch snapshot evidence',
                    exp: await database.collection('oplog')
                        .find({
                            type: 'contest.team-batch.snapshot',
                            domainId: 'system',
                            batchId: targetBatchId,
                            result: 'success',
                        })
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(domainBatchType)'],
                    forbidSort: true,
                },
                {
                    label: 'user.group admin-account lookup with domainId $in + uids',
                    exp: await database.collection('user.group')
                        .find({ domainId: { $in: ['system', 'class1'] }, uids: 42 })
                        .sort({ domainId: 1, name: 1 })
                        .explain('executionStats'),
                    expectedIndexes: ['IXSCAN(uid)'],
                },
            ];

            for (const { label, exp, expectedIndexes, forbidSort, maxDocsExamined } of checks) {
                const stages = planStages(exp);
                expect(stages, `${label} fell back to COLLSCAN: ${stages}`).to.not.include('COLLSCAN');
                if (forbidSort) {
                    expect(stages, `${label} required blocking SORT: ${stages}`).to.not.match(/\bSORT\b/);
                }
                if (maxDocsExamined !== undefined) {
                    expect(exp.executionStats.totalDocsExamined, `${label} examined too many docs`).to.be.at.most(maxDocsExamined);
                }
                for (const idx of expectedIndexes) {
                    expect(stages, `${label} missing ${idx}: ${stages}`).to.include(idx);
                }
            }
        });

        it('admin-account detail queries user.group with indexed domainId $in while preserving non-joined domain groups', async () => {
            const detailDb = client.db('batch6_admin_detail');
            await detailDb.dropDatabase();

            const observedGroupFilters: any[] = [];
            const realGroupColl = detailDb.collection('user.group');
            const wrappedGroupColl = new Proxy(realGroupColl, {
                get(target, prop, receiver) {
                    if (prop === 'find') {
                        return (filter: any, options?: any) => {
                            observedGroupFilters.push(filter);
                            return target.find(filter, options);
                        };
                    }
                    return Reflect.get(target, prop, receiver);
                },
            });

            await detailDb.collection('domain').insertMany([
                { _id: 'system', name: 'System' },
                { _id: 'other', name: 'Other Class' },
            ] as any[]);
            await detailDb.collection('user').insertOne({
                _id: 42,
                uname: 'stu42',
                unameLower: 'stu42',
                mail: 'stu42@example.com',
                mailLower: 'stu42@example.com',
                priv: PRIV.PRIV_USER_PROFILE,
            } as any);
            // User joined only 'system', NOT 'other', yet is listed in a group in 'other'.
            await detailDb.collection('domain.user').insertOne({
                domainId: 'system',
                uid: 42,
                join: true,
                role: 'default',
                displayName: 'Student 42',
            });
            await realGroupColl.insertMany([
                { _id: new ObjectId(), domainId: 'system', name: 'team-a', uids: [42] },
                { _id: new ObjectId(), domainId: 'other', name: 'unjoined-group', uids: [42] },
                { _id: new ObjectId(), domainId: 'other', name: 'other-group', uids: [99] },
            ]);
            await detailDb.collection('oplog').insertMany([
                { _id: new ObjectId(), type: 'user.loginSuccess', uid: 42, time: new Date('2026-12-01T00:00:00Z'), operateIp: '127.0.0.1', ua: 'test' },
                { _id: new ObjectId(), type: 'admin.account.profile', targetUid: 42, time: new Date('2026-12-02T00:00:00Z'), result: 'success' },
                { _id: new ObjectId(), type: 'admin.account.bulk.disable', targetUids: [42, 43], time: new Date('2026-12-03T00:00:00Z'), result: 'success' },
            ]);

            const routes = new Map<string, any>();
            const noopDecorator = () => () => {};
            const adminMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
                path.resolve(__dirname, '../src/handler/admin-account.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/handler/admin-account.ts')) return undefined;
                    if (request === '../model/user') {
                        return { __esModule: true, default: { coll: detailDb.collection('user'), collGroup: wrappedGroupColl }, handleMailLower: (s: string) => s.toLowerCase() };
                    }
                    if (request === '../model/domain') {
                        return {
                            __esModule: true,
                            default: {
                                collUser: detailDb.collection('domain.user'),
                                getMulti: (q: any) => detailDb.collection('domain').find(q),
                                get: (id: string) => detailDb.collection('domain').findOne({ _id: id } as any),
                                getRoles: async () => [{ _id: 'default' }],
                            },
                        };
                    }
                    if (request === '../model/token') {
                        return { __esModule: true, default: { getAccountSessionListByUid: async () => [] } };
                    }
                    if (request === '../model/record') {
                        return { __esModule: true, default: { coll: detailDb.collection('record') } };
                    }
                    if (request === '../model/document') {
                        return { TYPE_PROBLEM: 10, coll: detailDb.collection('document') };
                    }
                    if (request === '../model/oplog') {
                        return { coll: detailDb.collection('oplog'), add: async () => new ObjectId() };
                    }
                    if (request === '../model/system') {
                        return { __esModule: true, default: { get: (k: string) => (k === 'default.priv' ? PRIV.PRIV_USER_PROFILE : 'Asia/Shanghai') } };
                    }
                    if (request === '../lib/avatar') return { __esModule: true, default: () => '' };
                    if (request === '../lib/auth-token') return { listAuthTokens: async () => [], revokeAuthTokensByUid: async () => 0 };
                    if (request === '../service/student-directory') return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
                    if (request === '../service/server') {
                        return {
                            Handler: class {
                                response: any = { body: {} };
                                ctx: any = { oauth: { list: async () => [] } };
                                url = (name: string) => `/${name}`;
                            },
                            param: noopDecorator,
                            Types: { Int: [], Email: [null, () => true], Username: [null, () => true], Password: [null, () => true] },
                        };
                    }
                    return undefined;
                },
            );

            await adminMod.apply({ Route: (name: string, _path: string, HandlerCls: any) => routes.set(name, HandlerCls) });
            const DetailHandler = routes.get('admin_account_detail');
            const handler = new DetailHandler();
            await handler.get({}, 42);

            const detail = handler.response.body.detail;
            expect(detail.groups).to.deep.equal([
                { domainId: 'other', name: 'unjoined-group' },
                { domainId: 'system', name: 'team-a' },
            ]);
            expect(detail.activity).to.have.lengthOf(1);
            expect(detail.audit).to.have.lengthOf(2);
            const uidGroupQuery = observedGroupFilters.find((f) => f.uids === 42);
            expect(uidGroupQuery).to.deep.equal({ domainId: { $in: ['other', 'system'] }, uids: 42 });
        });
    });

    describe('PERF-156: fresh-insert task.deleteMany and task.findOne skips', () => {
        it('skips task.deleteMany on fresh RecordModel.add submissions while keeping it on rejudge', async () => {
            const deleteCalls: any[] = [];
            const addManyCalls: any[] = [];
            const insertedRecords: any[] = [];

            const mockRecordColl = {
                insertOne: async (doc: any) => {
                    insertedRecords.push(doc);
                    return { insertedId: doc._id };
                },
                find: (query: any) => ({
                    project() { return this; },
                    toArray: async () => {
                        if (query._id?.$in) {
                            const ids = query._id.$in.map((id: ObjectId) => id.toHexString());
                            return insertedRecords.filter((doc) => ids.includes(doc._id.toHexString()));
                        }
                        return [];
                    },
                }),
            };

            const RecordModel = loadWithMockedDeps<{ default: typeof import('../src/model/record').default }>(
                path.resolve(__dirname, '../src/model/record.ts'),
                (request, parentFile) => {
                    if (request === '../service/db' || request === './db') return { __esModule: true, default: { collection: () => mockRecordColl } };
                    if (request === '../service/bus' || request === './bus') return { __esModule: true, default: { broadcast() {}, parallel: async () => {} } };
                    if (!parentFile.endsWith('/model/record.ts')) return undefined;
                    if (request === './task') {
                        return {
                            __esModule: true,
                            default: {
                                deleteMany: async (q: any) => { deleteCalls.push(q); return { deletedCount: 0 }; },
                                addMany: async (tasks: any[]) => {
                                    addManyCalls.push(tasks);
                                    return Object.fromEntries(tasks.map((t, idx) => [idx, t._id || new ObjectId()]));
                                },
                            },
                        };
                    }
                    if (request === './problem') {
                        const pdoc = { domainId: 'system', docId: 1001, owner: 2, config: { type: 'default' }, data: [] };
                        return {
                            __esModule: true,
                            default: {
                                get: async () => pdoc,
                                claimStructureLockForSubmission: async () => pdoc,
                                assertProblemReadyForUse() {},
                            },
                        };
                    }
                    if (request === './domain') return { __esModule: true, default: { get: async () => ({ _id: 'system', isTrusted: true }) } };
                    if (request === './system') return { __esModule: true, default: { get: () => 128 * 1024 } };
                    if (request === './message') return { __esModule: true, default: {} };
                    return undefined;
                },
            ).default;

            (global as any).bus = { broadcast() {}, parallel: async () => {} };
            // Fresh non-rejudge submission: must NOT call task.deleteMany
            const rid1 = await RecordModel.add('system', 1001, 7, 'cc.cc17', 'int main(){}', true, { type: 'judge' });
            expect(rid1).to.be.instanceOf(ObjectId);
            expect(deleteCalls).to.have.lengthOf(0);
            expect(addManyCalls).to.have.lengthOf(1);

            // Rejudge submission via add(type: 'rejudge'): MUST still call task.deleteMany
            await RecordModel.add('system', 1001, 7, 'cc.cc17', 'int main(){}', true, { type: 'rejudge' });
            expect(deleteCalls).to.have.lengthOf(1);
            expect(addManyCalls).to.have.lengthOf(2);

            // Direct RecordModel.judge (default rejudge path): MUST call task.deleteMany
            await RecordModel.judge('system', rid1, 0, {}, {});
            expect(deleteCalls).to.have.lengthOf(2);

            // Explicit skipDeleteExistingTask MUST NOT bypass deletion when meta.rejudge is true
            await RecordModel.judge('system', rid1, 0, {}, { rejudge: true }, { skipDeleteExistingTask: true });
            expect(deleteCalls).to.have.lengthOf(3);
        });

        it('skips task.coll.findOne on acceptPractice fresh insert and checks it on retry', async () => {
            const tid = new ObjectId();
            const cfg = {
                docId: tid,
                domainId: 'class',
                endAt: new Date(0),
                setConfig: { ...createDraftConfig('homework'), publication: 'published' },
            };
            let storedRdoc: any = null;
            let failQueue = false;
            let taskFindOneCalls = 0;
            let judgeCalls = 0;

            const emptyCounter = {
                updateOne: async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null }),
            };

            const practiceMod = loadWithMockedDeps<typeof import('../src/lib/set-practice-submission')>(
                path.resolve(__dirname, '../src/lib/set-practice-submission.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/lib/set-practice-submission.ts')) return undefined;
                    if (request === '../model/record') {
                        return {
                            __esModule: true,
                            default: {
                                RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                                coll: {
                                    findOne: async (q: any) => (storedRdoc?.setPractice?.operationId === q['setPractice.operationId'] ? storedRdoc : null),
                                    updateOne: async () => { storedRdoc.setPractice.queued = true; },
                                },
                                get: async () => storedRdoc,
                                submissionPriority: async () => 0,
                                add: async (domainId: string, pid: number, uid: number, lang: string, code: string, _addTask: boolean, options: any) => {
                                    storedRdoc = {
                                        _id: new ObjectId(),
                                        domainId,
                                        pid,
                                        uid,
                                        lang,
                                        code,
                                        ...options,
                                        status: STATUS.STATUS_WAITING,
                                        judgeAt: null,
                                        score: 0,
                                    };
                                    return storedRdoc._id;
                                },
                                judge: async () => {
                                    if (failQueue) throw new Error('queue_down');
                                    judgeCalls++;
                                },
                            },
                        };
                    }
                    if (request === '../model/task') {
                        return {
                            __esModule: true,
                            default: {
                                coll: {
                                    findOne: async () => {
                                        taskFindOneCalls++;
                                        return null;
                                    },
                                },
                            },
                        };
                    }
                    if (request === '../model/document') return { TYPE_PROBLEM: 10, coll: emptyCounter };
                    if (request === '../model/domain') return { __esModule: true, default: { collUser: emptyCounter } };
                    if (request === '../model/user') return { deleteUserCache() {} };
                    if (request === '../model/system') return { __esModule: true, default: { get: () => 128 * 1024 } };
                    if (request === '../model/setting') return { langs: { cpp: {} } };
                    if (request === '../model/contest') return { get: async () => cfg };
                    if (request === './set-practice') return { requirePracticePaper: async () => ({ key: 'fixed', pids: [1] }) };
                    return undefined;
                },
            );

            const handler: any = { domain: { _id: 'class' }, user: { _id: 7 }, limitRate: async () => {} };
            const readProblem = async () => ({ doc: { problemKind: 'programming', config: { type: 'default' } } });

            // Fresh insert path: task.coll.findOne must be skipped (0 calls)
            await practiceMod.acceptPractice(
                handler,
                tid,
                1,
                { code: 'int main(){}', lang: 'cpp', operationId: 'fresh-op-12345678', paperKey: 'fixed' },
                readProblem as any,
            );
            expect(taskFindOneCalls).to.equal(0);
            expect(judgeCalls).to.equal(1);

            // Simulate a failed enqueue on fresh insert, followed by retry (existing !== null):
            // Fresh insert skips findOne; retry MUST call task.coll.findOne once!
            storedRdoc = null;
            failQueue = true;
            await assert.rejects(
                practiceMod.acceptPractice(
                    handler,
                    tid,
                    1,
                    { code: 'int main(){}', lang: 'cpp', operationId: 'retry-op-12345678', paperKey: 'fixed' },
                    readProblem as any,
                ),
                /queue_down/,
            );
            expect(taskFindOneCalls).to.equal(0);

            failQueue = false;
            await practiceMod.acceptPractice(
                handler,
                tid,
                1,
                { code: 'int main(){}', lang: 'cpp', operationId: 'retry-op-12345678', paperKey: 'fixed' },
                readProblem as any,
            );
            expect(taskFindOneCalls).to.equal(1);
            expect(judgeCalls).to.equal(2);
        });
    });

    describe('PERF-113 & PERF-133: applyProjectionBatch and RecordListHandler/ContestDetailHandler batching', () => {
        it('batches RecordModel.getList, problem facts, and contest.rounds queries with exact parity against applyProjection', async () => {
            const tid = new ObjectId();
            const roundClosed = new ObjectId();
            const roundOpen = new ObjectId();
            const psRid1 = new ObjectId();
            const psRid2 = new ObjectId();

            const draft = createDraftConfig('contest');
            draft.settings.feedback.code = { when: 'after_round', reveal: 'full', afterDeadline: 'same' };
            draft.settings.feedback.objective = { when: 'immediate', reveal: 'score' };
            const tdoc: any = {
                domainId: 'test',
                _id: new ObjectId(),
                docId: tid,
                docType: 30,
                owner: 1,
                rule: 'contest',
                pids: [1, 2, 3],
                beginAt: new Date(Date.now() - 3600_000),
                endAt: new Date(Date.now() + 3600_000),
                setConfig: parseSetConfig({ ...draft, publication: 'published' }),
            };

            const rounds = [
                { _id: roundClosed, domainId: 'test', tid, participantKey: 'u:7', startedAt: tdoc.beginAt, closedAt: new Date(Date.now() - 1000) },
                { _id: roundOpen, domainId: 'test', tid, participantKey: 'u:7', startedAt: tdoc.beginAt, closedAt: null },
            ];
            const recordsById = new Map<string, any>([
                [psRid1.toHexString(), { _id: psRid1, domainId: 'test', contest: tid, uid: 7, pid: 1, setRoundId: roundClosed }],
                [psRid2.toHexString(), { _id: psRid2, domainId: 'test', contest: tid, uid: 7, pid: 2, setRoundId: roundOpen }],
            ]);
            const problemDocs = new Map<number, any>([
                [1, { docId: 1, problemKind: 'programming', config: { type: 'default' } }],
                [2, { docId: 2, problemKind: 'single', config: { type: 'objective' } }],
                [3, { docId: 3, problemKind: 'program_fill', config: { type: 'program_fill', mode: 'text' } }],
            ]);

            const counts = { recordGetList: 0, recordGet: 0, problemGetMulti: 0, problemGet: 0, roundFind: 0, roundFindOne: 0 };

            const contestMod = loadWithMockedDeps<typeof import('../src/model/contest')>(
                path.resolve(__dirname, '../src/model/contest.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/model/contest.ts')) return undefined;
                    if (request === '../service/db') {
                        return {
                            __esModule: true,
                            default: {
                                collection: (name: string) => ({
                                    find: (q: any) => ({
                                        toArray: async () => {
                                            if (name === 'contest.rounds') {
                                                counts.roundFind++;
                                                const ids = new Set((q._id?.$in || []).map((id: ObjectId) => id.toHexString()));
                                                return rounds.filter((r) => ids.has(r._id.toHexString()) && r.domainId === q.domainId && r.tid.equals(q.tid));
                                            }
                                            return [];
                                        },
                                    }),
                                    findOne: async () => { counts.roundFindOne++; return null; },
                                }),
                            },
                        };
                    }
                    if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => {}, on() {} }, parallelAllSettled: async () => {} };
                    if (request === './problem') {
                        const model = {
                            get: async (_d: string, pid: number) => { counts.problemGet++; return problemDocs.get(pid) ?? null; },
                            getMulti: (_d: string, q: any) => ({
                                toArray: async () => {
                                    counts.problemGetMulti++;
                                    return (q.docId?.$in || []).map((pid: number) => problemDocs.get(pid)).filter(Boolean);
                                },
                            }),
                        };
                        return { __esModule: true, default: model, ProblemModel: model };
                    }
                    if (request === './record') {
                        return {
                            __esModule: true,
                            default: {
                                get: async (_d: string, rid: ObjectId) => { counts.recordGet++; return recordsById.get(rid.toHexString()) ?? null; },
                                getList: async (_d: string, rids: ObjectId[]) => {
                                    counts.recordGetList++;
                                    const out: Record<string, any> = {};
                                    for (const rid of rids) {
                                        const doc = recordsById.get(rid.toHexString());
                                        if (doc) out[rid.toHexString()] = doc;
                                    }
                                    return out;
                                },
                            },
                        };
                    }
                    if (['./document', './message', './oplog', './user', './contest-team-status'].includes(request)) {
                        return { __esModule: true, default: {} };
                    }
                    return undefined;
                },
            );

            const student: any = { _id: 7, own: () => false, hasPerm: () => false };
            const items: any[] = [
                {
                    _id: new ObjectId(), domainId: 'test', contest: tid, uid: 7, pid: 1, setRoundId: roundClosed,
                    status: STATUS.STATUS_ACCEPTED, score: 100, time: 12, memory: 64, testCases: [{ id: 1 }], judgeTexts: ['ok'], compilerTexts: ['ok'],
                    scoreCancellation: { reason: 'internal' },
                },
                {
                    _id: new ObjectId(), domainId: 'test', contest: tid, uid: 7, pid: 1, setRoundId: roundOpen,
                    status: STATUS.STATUS_WRONG_ANSWER, score: 40, time: 15, memory: 64, testCases: [{ id: 1 }], judgeTexts: ['wa'], compilerTexts: ['c'],
                },
                {
                    _id: new ObjectId(), domainId: 'test', contest: tid, uid: 7, pid: 2, setRoundId: roundOpen,
                    status: STATUS.STATUS_WAITING, score: 80, time: 10, memory: 32, testCases: [{ id: 1 }], judgeTexts: ['j'], compilerTexts: ['c'],
                },
                {
                    _id: new ObjectId(), domainId: 'test', contest: tid, uid: 7, pid: 3, setRoundId: roundOpen,
                    status: STATUS.STATUS_ACCEPTED, score: 100, time: 5, memory: 16, testCases: [{ id: 1 }], judgeTexts: ['j'], compilerTexts: ['c'],
                },
                // psdict-like entries without setRoundId (resolved via RecordModel.getList)
                { rid: psRid1, pid: 1, status: STATUS.STATUS_ACCEPTED, score: 100, time: 12, testCases: [{ id: 1 }] },
                { rid: psRid2, pid: 2, status: STATUS.STATUS_ACCEPTED, score: 80, time: 9, testCases: [{ id: 1 }] },
                // Hidden placeholder record without pid or rid
                { _id: new ObjectId() },
            ];

            const fixedNow = new Date();
            const batchResult = await contestMod.applyProjectionBatch(tdoc, items, student, { now: fixedNow });

            expect(counts.recordGetList).to.equal(1);
            expect(counts.recordGet).to.equal(0);
            expect(counts.problemGetMulti).to.equal(1);
            expect(counts.problemGet).to.equal(0);
            expect(counts.roundFind).to.equal(1);
            expect(counts.roundFindOne).to.equal(0);

            // Parity check against per-item applyProjection
            const singleResults = await Promise.all(
                items.map((item) => contestMod.applyProjection(tdoc, item, student, { now: fixedNow })),
            );
            expect(batchResult).to.deep.equal(singleResults);

            // Specific visibility checks
            expect(batchResult[0].score).to.equal(100);
            expect(batchResult[0].scoreCancellation).to.equal(undefined);
            expect(batchResult[1].score).to.equal(undefined);
            expect(batchResult[1].status).to.equal(undefined);
            expect(batchResult[2].score).to.equal(80);
            expect(batchResult[2].status).to.equal(undefined);
            expect(batchResult[2].judging).to.equal(true);
            expect(batchResult[4].score).to.equal(100);
            expect(batchResult[5].score).to.equal(80);
            expect(batchResult[5].status).to.equal(undefined);

            // Security / authorization boundary: mismatched participantKey MUST reject with ValidationError('round')
            const forgedItem: any = {
                _id: new ObjectId(), domainId: 'test', contest: tid, uid: 999, pid: 1, setRoundId: roundClosed,
                status: STATUS.STATUS_ACCEPTED, score: 100,
            };
            await assert.rejects(
                contestMod.applyProjectionBatch(tdoc, [forgedItem], student),
                (err: any) => err instanceof ValidationError && err.params[0] === 'round',
            );

            // Mismatched contest MUST reject with ValidationError('contest')
            const wrongContestItem: any = {
                _id: new ObjectId(), domainId: 'test', contest: new ObjectId(), uid: 7, pid: 1, setRoundId: roundClosed,
            };
            await assert.rejects(
                contestMod.applyProjectionBatch(tdoc, [wrongContestItem], student),
                (err: any) => err instanceof ValidationError && err.params[0] === 'contest',
            );
        });

        it('RecordListHandler evaluates canUseSetCapability once across pdict and uses applyProjectionBatch', async () => {
            const tid = new ObjectId();
            const draft = createDraftConfig('contest');
            const tdoc: any = {
                domainId: 'd',
                docId: tid,
                owner: 1,
                rule: 'contest',
                pids: [1, 2, 3, 4, 5],
                beginAt: new Date(Date.now() - 3600_000),
                endAt: new Date(Date.now() + 3600_000),
                setConfig: parseSetConfig({ ...draft, publication: 'published' }),
            };
            const rdocs = [1, 2, 3, 4, 5].map((pid) => ({
                _id: new ObjectId(), domainId: 'd', contest: tid, uid: 7, pid, status: 1, score: 100,
            }));
            const pdict = Object.fromEntries(
                [1, 2, 3, 4, 5].map((pid) => [pid, { domainId: 'd', docId: pid, pid: `P${pid}`, title: `Secret ${pid}`, difficulty: 3, config: { type: 'default' } }]),
            );

            let capabilityCalls = 0;
            let batchCalls = 0;
            let singleCalls = 0;
            let allowView = false;

            const recordHandlerMod = loadWithMockedDeps<typeof import('../src/handler/record')>(
                path.resolve(__dirname, '../src/handler/record.ts'),
                (request, parentFile) => {
                    if (request === '../service/db' || request === './db') return { __esModule: true, default: { collection: () => ({ find: () => ({ toArray: async () => [] }) }) } };
                    if (request === '../service/bus' || request === './bus') return { __esModule: true, default: { on() {}, broadcast() {}, parallel: async () => {} }, parallelAllSettled: async () => {} };
                    if (!parentFile.endsWith('/handler/record.ts')) return undefined;
                    if (request === '../lib/set-permissions') {
                        return {
                            isSetManager: () => false,
                            canUseSetCapability: async () => {
                                capabilityCalls++;
                                return allowView;
                            },
                        };
                    }
                    if (request === '../lib/set-participation-access') {
                        return { assertSetParticipation: async () => ({ status: { attend: 1 } }) };
                    }
                    if (request === '../lib/set-problem-access') {
                        return { currentSetProblemPids: async () => tdoc.pids, projectCurrentSetTdoc: async (t: any) => t };
                    }
                    if (request === '../model/contest') {
                        return {
                            get: async () => tdoc,
                            getStatus: async () => ({ attend: 1 }),
                            getParticipationMode: () => 'individual',
                            canShowRecordForUser: async () => true,
                            canShowSelfRecordForUser: async () => true,
                            canShowScoreboardForUser: async () => true,
                            applyProjection: async (_t: any, r: any) => { singleCalls++; return r; },
                            applyProjectionBatch: async (_t: any, items: any[]) => {
                                batchCalls++;
                                return items.map((i) => ({ ...i, projected: true }));
                            },
                        };
                    }
                    if (request === '../model/record') {
                        return {
                            __esModule: true,
                            default: {
                                PROJECTION_LIST: ['_id', 'pid', 'uid', 'status', 'score'],
                                RECORD_GENERATE: new ObjectId('000000000000000000000001'),
                                RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                                RECORD_VERIFY: new ObjectId('000000000000000000000002'),
                                getMulti: () => ({
                                    sort() { return this; },
                                    project() { return this; },
                                    skip() { return this; },
                                    limit() { return this; },
                                    toArray: async () => rdocs,
                                }),
                            },
                        };
                    }
                    if (request === '../model/problem') {
                        return {
                            __esModule: true,
                            default: {
                                PROJECTION_CONTEST_LIST: ['domainId', 'docId', 'pid', 'title', 'difficulty', 'config'],
                                PROJECTION_LIST: ['domainId', 'docId', 'pid', 'title'],
                                getList: async () => pdict,
                            },
                        };
                    }
                    if (request === '../model/user') {
                        return { __esModule: true, default: { getList: async () => ({ 7: { _id: 7, uname: 'stu' } }) } };
                    }
                    if (request === '../model/system') {
                        return { __esModule: true, default: { get: () => 20 } };
                    }
                    if (request === './contest') {
                        return {
                            ContestDetailBaseHandler: class {
                                response: any = { body: {} };
                                args: any = {};
                                tdoc: any;
                                tsdoc: any;
                                user: any;
                                checkPerm() {}
                            },
                            assertHomeworkAccessOrHide: async () => {},
                            hideAssignRestrictedContest: async () => {},
                        };
                    }
                    if (request === '../service/server') {
                        const noop = () => () => {};
                        return { ConnectionHandler: class {}, param: noop, subscribe: noop, Types: { PositiveInt: [], ProblemId: [], ObjectId: [], Boolean: [], String: [], Int: [] } };
                    }
                    if (request === '../service/student-directory') return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
                    if (request === '../model/setting') return { langs: {} };
                    if (request === '../model/storage') return { __esModule: true, default: {} };
                    if (request === '../model/contest-team') return {};
                    if (request === '../model/virtual-contest') return { canManageVirtualContest: () => false, virtualContestService: {} };
                    return undefined;
                },
            );

            const handler: any = new (recordHandlerMod.RecordListHandler as any)();
            handler.tdoc = tdoc;
            handler.tsdoc = { attend: 1 };
            handler.user = { _id: 7, own: () => false, hasPerm: () => false, hasPriv: () => false };

            allowView = false;
            await handler.get('d', 1, undefined, tid);
            expect(batchCalls).to.equal(1);
            expect(singleCalls).to.equal(0);
            expect(capabilityCalls).to.equal(1);
            expect(Object.values(handler.response.body.pdict).every((p: any) => p.title === '题目不可见')).to.equal(true);
            expect(handler.response.body.rdocs.every((r: any) => r.projected === true)).to.equal(true);

            allowView = true;
            await handler.get('d', 1, undefined, tid);
            expect(capabilityCalls).to.equal(2);
            expect(Object.values(handler.response.body.pdict).every((p: any) => p.title.startsWith('Secret ') && p.difficulty === undefined)).to.equal(true);
        });

        it('ContestProblemListHandler projects rdocs, rdict, and psdict in one applyProjectionBatch call', async () => {
            const tid = new ObjectId();
            const rid1 = new ObjectId();
            const rid2 = new ObjectId();
            const tdoc: any = {
                domainId: 'd',
                docId: tid,
                owner: 1,
                rule: 'acm',
                pids: [1, 2],
                beginAt: new Date(Date.now() - 3600_000),
                endAt: new Date(Date.now() + 3600_000),
            };
            const rdoc1 = { _id: rid1, domainId: 'd', contest: tid, uid: 7, pid: 1, status: 1, score: 100 };
            const rdoc2 = { _id: rid2, domainId: 'd', contest: tid, uid: 7, pid: 2, status: 2, score: 0 };
            const tsdoc: any = {
                attend: 1,
                startAt: tdoc.beginAt,
                detail: {
                    1: { rid: rid1, pid: 1, status: 1, score: 100 },
                    2: { rid: rid2, pid: 2, status: 2, score: 0 },
                },
            };

            let batchCalls = 0;
            let batchSize = 0;
            let singleCalls = 0;

            const contestHandlerMod = loadWithMockedDeps<typeof import('../src/handler/contest')>(
                path.resolve(__dirname, '../src/handler/contest.ts'),
                (request, parentFile) => {
                    if (request === '../service/db' || request === './db') return { __esModule: true, default: { collection: () => ({ find: () => ({ toArray: async () => [] }) }) } };
                    if (request === '../service/bus' || request === './bus') return { __esModule: true, default: { on() {}, broadcast() {}, parallel: async () => {} }, parallelAllSettled: async () => {} };
                    if (!parentFile.endsWith('/handler/contest.ts')) return undefined;
                    if (request === '../model/contest') {
                        return {
                            RULES: { acm: { TEXT: 'ACM', hidden: false } },
                            getParticipationMode: () => 'individual',
                            usesAcmScoring: () => true,
                            getMultiClarification: async () => [],
                            setStatus: async () => {},
                            canShowSelfRecordForUser: async () => true,
                            isDone: () => false,
                            isOngoing: () => true,
                            isNotStarted: () => false,
                            homeworkStartRequired: () => false,
                            applyProjection: async (_t: any, r: any) => { singleCalls++; return r; },
                            applyProjectionBatch: async (_t: any, items: any[]) => {
                                batchCalls++;
                                batchSize = items.length;
                                return items.map((item, idx) => ({ ...item, batchIndex: idx }));
                            },
                        };
                    }
                    if (request === '../model/record') {
                        return {
                            __esModule: true,
                            default: {
                                getList: async () => ({
                                    [rid1.toHexString()]: rdoc1,
                                    [rid2.toHexString()]: rdoc2,
                                }),
                                getMulti: () => ({
                                    sort() { return this; },
                                    toArray: async () => [rdoc1, rdoc2],
                                }),
                            },
                        };
                    }
                    if (request === '../model/problem') {
                        return {
                            __esModule: true,
                            default: {
                                PROJECTION_CONTEST_LIST: ['docId', 'title'],
                                getList: async () => ({ 1: { docId: 1, title: 'A' }, 2: { docId: 2, title: 'B' } }),
                            },
                        };
                    }
                    if (request === '../model/problem-access') {
                        return {
                            problemViewReadFace: () => 'container',
                        };
                    }
                    if (request === '../model/user') {
                        return { __esModule: true, default: { getList: async () => ({ 1: { _id: 1, uname: 'owner' } }) } };
                    }
                    if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
                    if (request === '../lib/set-problem-access') {
                        return { currentSetProblemPids: async () => null, projectCurrentSetTdoc: async (t: any) => t };
                    }
                    if (request === '../lib/set-workspace-state') {
                        return { loadSetStudentState: async () => null, setWorkspaceState: () => null };
                    }
                    if (request === '../lib/contest-correction') {
                        return {
                            getPostContestPracticeState: () => ({ supported: false, eligible: false, open: false }),
                            contestMembershipUsesContainerFace: () => true,
                        };
                    }
                    if (request === '../service/server') {
                        const noop = () => () => {};
                        return {
                            Handler: class {
                                response: any = { body: {} };
                                args: any = {};
                                domain: any = { _id: 'd' };
                                checkPerm() {}
                                translate = (s: string) => s;
                            },
                            param: noop,
                            post: noop,
                            query: noop,
                            requireSudo: noop,
                            Types: new Proxy({}, { get: (_t, prop) => (prop === 'Range' || prop === 'Set' || prop === 'ArrayOf' ? () => [] : []) }),
                        };
                    }
                    if (request === '../model/builtin') return undefined;
                    if (request.startsWith('../model/') || request.startsWith('../service/') || request === './problem' || request === './record' || request === './discussion') {
                        return { __esModule: true, default: {} };
                    }
                    return undefined;
                },
            );

            const handler: any = new (contestHandlerMod.ContestProblemListHandler as any)();
            handler.liveStatsEnabled = false;
            handler.tdoc = tdoc;
            handler.tsdoc = tsdoc;
            handler.domain = { _id: 'd' };
            handler.user = { _id: 7, own: () => false, hasPerm: () => false, hasPriv: () => false };
            handler.authoritativeDomainId = () => 'd';
            handler.tsdocAsPublic = () => tsdoc;

            await handler.get('d', tid);

            // 2 rdocs + 2 rdict entries + 2 psdict entries = 6 items projected in ONE batch call
            expect(batchCalls).to.equal(1);
            expect(batchSize).to.equal(6);
            expect(singleCalls).to.equal(0);
            expect(handler.response.body.rdocs.map((x: any) => x.batchIndex)).to.deep.equal([0, 1]);
            expect(Object.values(handler.response.body.rdict).map((x: any) => x.batchIndex)).to.deep.equal([2, 3]);
            expect(Object.values(handler.response.body.psdict).map((x: any) => x.batchIndex)).to.deep.equal([4, 5]);
        });
    });

    describe('PERF-158 & ARCH-036: UserModel batch loading, cacheGeneration safety, and atomic addUserToGroup', () => {
        function loadUserModelWithMongo(targetDb: Db, hooks: {
            onUserFind?: () => void;
            onVUserFind?: () => void;
            onDomainUserFind?: () => void;
            onGroupFind?: () => void;
            getDomain?: (domainId: string) => Promise<any>;
        } = {}) {
            const realUser = targetDb.collection('user');
            const realVUser = targetDb.collection('vuser');
            const realGroup = targetDb.collection('user.group');
            const realDomainUser = targetDb.collection('domain.user');

            const wrapFind = (coll: Collection<any>, cb?: () => void) =>
                new Proxy(coll, {
                    get(target, prop, receiver) {
                        if (prop === 'find') {
                            return (...args: any[]) => {
                                cb?.();
                                return (target.find as any)(...args);
                            };
                        }
                        return Reflect.get(target, prop, receiver);
                    },
                });

            const dbShim = {
                collection: (name: string) => {
                    if (name === 'user') return wrapFind(realUser, hooks.onUserFind);
                    if (name === 'vuser') return wrapFind(realVUser, hooks.onVUserFind);
                    if (name === 'user.group') return wrapFind(realGroup, hooks.onGroupFind);
                    return targetDb.collection(name);
                },
                ensureIndexes: async () => {},
            };
            const domainStub = {
                get: hooks.getDomain ?? (async (domainId: string) => ({ _id: domainId, roles: {} })),
                getDomainUser: async (domainId: string, udoc: any) => {
                    const dudoc: any = (await realDomainUser.findOne({ domainId, uid: udoc._id })) || { domainId, uid: udoc._id };
                    if (!(udoc.priv & PRIV.PRIV_USER_PROFILE)) dudoc.role = 'guest';
                    if (!dudoc.join && !(udoc.priv & PRIV.PRIV_VIEW_ALL_DOMAIN)) dudoc.role = 'guest';
                    if (udoc.priv & PRIV.PRIV_MANAGE_ALL_DOMAIN) dudoc.role = 'root';
                    dudoc.role ||= 'default';
                    const ddoc = await domainStub.get(domainId);
                    dudoc.perm = dudoc.role === 'root' ? -1n : ddoc?.roles?.[dudoc.role] ? BigInt(ddoc.roles[dudoc.role]) : 0n;
                    return dudoc;
                },
                getDomainUserMulti: (domainId: string, uids: number[]) => {
                    hooks.onDomainUserFind?.();
                    return realDomainUser.find({ domainId, uid: { $in: uids } });
                },
                getMultiUserInDomain: (domainId: string, query: any) => realDomainUser.find({ domainId, ...query }),
            };

            return loadWithMockedDeps<typeof import('../src/model/user')>(
                path.resolve(__dirname, '../src/model/user.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/model/user.ts')) return undefined;
                    if (request === '../service/db') return { __esModule: true, default: dbShim };
                    if (request === '../service/bus') return { __esModule: true, default: { on() {}, broadcast() {}, parallel: async () => {} } };
                    if (request === './domain') return { __esModule: true, default: domainStub };
                    if (request === './setting') return { SETTINGS_BY_KEY: {}, DOMAIN_USER_SETTINGS_BY_KEY: {}, FLAG_PUBLIC: 1, FLAG_PRIVATE: 2 };
                    if (request === './system') return { __esModule: true, default: { get: () => 0 } };
                    if (request === './token') return { __esModule: true, default: { delByUid: async () => {} } };
                    return undefined;
                },
            );
        }

        it('batches UserModel.getList and getPrefixList with $in, preserves guest/virtual/missing/order, and populates cache', async () => {
            const userDb = client.db('batch6_user_batch');
            await userDb.dropDatabase();

            const queryCounts = { user: 0, vuser: 0, domainUser: 0, group: 0 };
            const mod = loadUserModelWithMongo(userDb, {
                onUserFind: () => { queryCounts.user++; },
                onVUserFind: () => { queryCounts.vuser++; },
                onDomainUserFind: () => { queryCounts.domainUser++; },
                onGroupFind: () => { queryCounts.group++; },
                getDomain: async (domainId) => ({ _id: domainId, roles: { custom: (PERM.PERM_VIEW | PERM.PERM_CREATE_CONTEST).toString() } }),
            });
            const UserModel = mod.default;

            await userDb.collection('user').insertMany([
                { _id: 0, uname: 'Guest', unameLower: 'guest', mail: 'guest@local', mailLower: 'guest@local', priv: 0 },
                { _id: 10, uname: 'Alice', unameLower: 'alice', mail: 'a@example.com', mailLower: 'a@example.com', priv: PRIV.PRIV_USER_PROFILE },
                { _id: 11, uname: 'Alex', unameLower: 'alex', mail: 'alex@example.com', mailLower: 'alex@example.com', priv: PRIV.PRIV_USER_PROFILE },
                { _id: 12, uname: 'Bob', unameLower: 'bob', mail: 'b@example.com', mailLower: 'b@example.com', priv: PRIV.PRIV_USER_PROFILE | PRIV.PRIV_MANAGE_ALL_DOMAIN },
            ] as any[]);
            await userDb.collection('vuser').insertOne({
                _id: -1000, uname: 'VTeam1', unameLower: 'vteam1', mail: '1000@vuser.local', mailLower: '1000@vuser.local', priv: 0,
            } as any);
            await userDb.collection('domain.user').insertMany([
                { domainId: 'd1', uid: 10, join: true, role: 'custom', displayName: 'al_display' },
                { domainId: 'd1', uid: 11, join: true, role: 'default', displayName: 'other_display' },
                { domainId: 'd1', uid: 12, join: false, role: 'default', displayName: 'al_bob' },
            ]);
            await userDb.collection('user.group').insertMany([
                { _id: new ObjectId(), domainId: 'd1', name: 'g1', uids: [10, 11, 10] },
                { _id: new ObjectId(), domainId: 'd1', name: 'g2', uids: [10, -1000] },
            ]);

            // Pre-warm UID 11 in cache to verify hit/miss partitioning
            await UserModel.getById('d1', 11);
            queryCounts.user = queryCounts.vuser = queryCounts.domainUser = queryCounts.group = 0;

            const udict = await UserModel.getList('d1', [11, 10, 0, -1000, 12, 99999, 10]);

            // Exactly 1 batched $in query per collection (NOT per UID!)
            expect(queryCounts.user).to.equal(1);
            expect(queryCounts.vuser).to.equal(1);
            expect(queryCounts.domainUser).to.equal(1);
            expect(queryCounts.group).to.equal(1);

            // Verify user properties
            expect(udict[10].uname).to.equal('Alice');
            expect(udict[10].role).to.equal('custom');
            expect(udict[10].perm).to.equal(PERM.PERM_VIEW | PERM.PERM_CREATE_CONTEST);
            expect(udict[10].group).to.deep.equal(['g1', 'g2', '10']);
            expect(udict[11].uname).to.equal('Alex');
            expect(udict[12].role).to.equal('root');
            expect(udict[0]._id).to.equal(0);
            expect(udict[0].role).to.equal('guest');
            expect(udict[0].group).to.deep.equal([]); // Guest 0 must NOT get '0'
            expect(udict[-1000]._id).to.equal(-1000);
            expect(udict[-1000].uname).to.equal('VTeam1');
            expect(udict[-1000].group).to.deep.equal(['g2', '-1000']);
            expect(udict[99999]._id).to.equal(0);
            expect(udict[99999].uname).to.equal('Unknown User');

            // Second getList for cached UIDs must make ZERO DB queries
            queryCounts.user = queryCounts.vuser = queryCounts.domainUser = queryCounts.group = 0;
            const cachedDict = await UserModel.getList('d1', [10, 11, 12, 0, -1000]);
            expect(queryCounts).to.deep.equal({ user: 0, vuser: 0, domainUser: 0, group: 0 });
            expect(cachedDict[10]).to.equal(udict[10]);

            // getPrefixList preserves uname match order followed by displayName match order, batched in 1 round
            mod.deleteUserCache(true);
            queryCounts.user = queryCounts.vuser = queryCounts.domainUser = queryCounts.group = 0;
            const prefixUsers = await UserModel.getPrefixList('d1', 'al', 50);
            expect(prefixUsers.map((u) => u?._id)).to.deep.equal([10, 11, 12]);
            // user.find called twice: 1 for prefix search + 1 for batched $in load
            expect(queryCounts.user).to.equal(2);
            expect(queryCounts.domainUser).to.equal(1);
            expect(queryCounts.group).to.equal(1);
        });

        it('enforces cacheGeneration safety in UserModel.getList (single retry and repeated-churn conflict)', async () => {
            const genDb = client.db('batch6_user_gen');
            await genDb.dropDatabase();

            await genDb.collection('user').insertMany([
                { _id: 21, uname: 'u21_old', unameLower: 'u21_old', mail: '21@example.com', mailLower: '21@example.com', priv: PRIV.PRIV_USER_PROFILE },
                { _id: 22, uname: 'u22', unameLower: 'u22', mail: '22@example.com', mailLower: '22@example.com', priv: PRIV.PRIV_USER_PROFILE },
            ] as any[]);
            await genDb.collection('domain.user').insertMany([
                { domainId: 'd1', uid: 21, join: true, role: 'default' },
                { domainId: 'd1', uid: 22, join: true, role: 'default' },
            ]);

            let userFindCount = 0;
            let churnEveryAttempt = false;
            const mod = loadUserModelWithMongo(genDb, {
                onUserFind: () => {
                    userFindCount++;
                    if (userFindCount === 1) {
                        // Invalidate ONLY uid 21 during attempt 0; update DB concurrently so retry reads fresh name
                        void genDb.collection('user').updateOne({ _id: 21 } as any, { $set: { uname: 'u21_new', unameLower: 'u21_new' } });
                        mod.deleteUserCache({ _id: 21, uname: 'u21_old', mail: '21@example.com' });
                    } else if (churnEveryAttempt) {
                        mod.deleteUserCache({ _id: 21, uname: 'u21_new', mail: '21@example.com' });
                    }
                },
            });
            const UserModel = mod.default;

            const udict = await UserModel.getList('d1', [21, 22]);
            expect(udict[22].uname).to.equal('u22');
            expect(udict[21].uname).to.equal('u21_new');
            expect(userFindCount).to.equal(2); // Attempt 0 loaded [21, 22], attempt 1 retried ONLY [21]
            expect(UserModel.cache.get('id/21/d1')?.uname).to.equal('u21_new');
            expect(UserModel.cache.get('id/22/d1')?.uname).to.equal('u22');

            // Now simulate continuous churn across both attempts -> must throw AccountStateConflictError and not cache stale data
            mod.deleteUserCache(true);
            userFindCount = 0;
            churnEveryAttempt = true;
            await assert.rejects(
                UserModel.getList('d1', [21]),
                (err: any) => err instanceof AccountStateConflictError,
            );
            expect(UserModel.cache.get('id/21/d1')).to.equal(undefined);
        });

        it('atomically adds 20 concurrent UIDs via UserModel.addUserToGroup without lost updates or duplicates, and updates DomainJoinHandler', async () => {
            const joinDb = client.db('batch6_group_join');
            await joinDb.dropDatabase();

            const mod = loadUserModelWithMongo(joinDb);
            const UserModel = mod.default;

            const uids = Array.from({ length: 20 }, (_, i) => 100 + i);
            await joinDb.collection('user').insertMany(
                uids.map((uid) => ({
                    _id: uid,
                    uname: `stu_${uid}`,
                    unameLower: `stu_${uid}`,
                    mail: `stu_${uid}@example.com`,
                    mailLower: `stu_${uid}@example.com`,
                    priv: PRIV.PRIV_USER_PROFILE,
                })) as any[],
            );
            await joinDb.collection('domain.user').insertMany(
                uids.map((uid) => ({ domainId: 'classA', uid, join: true, role: 'default' })),
            );
            await joinDb.collection('user.group').insertOne({
                _id: new ObjectId(),
                domainId: 'classA',
                name: 'freshmen',
                uids: [],
            });

            // Non-existent group must throw ValidationError('group') without upserting
            await assert.rejects(
                UserModel.addUserToGroup('classA', 'missing-group', 100),
                (err: any) => err instanceof ValidationError && err.params[0] === 'group',
            );
            expect(await joinDb.collection('user.group').findOne({ domainId: 'classA', name: 'missing-group' })).to.equal(null);

            // Prime cache for UID 100 before joining group
            const beforeJoin = await UserModel.getById('classA', 100);
            expect(beforeJoin.group).to.deep.equal(['100']);

            // Concurrent 20-UID atomic $addToSet
            await Promise.all(uids.map((uid) => UserModel.addUserToGroup('classA', 'freshmen', uid)));

            const groupDoc = await joinDb.collection('user.group').findOne({ domainId: 'classA', name: 'freshmen' });
            expect(groupDoc?.uids).to.have.lengthOf(20);
            expect([...(groupDoc?.uids || [])].sort((a, b) => a - b)).to.deep.equal(uids);

            // Cache for UID 100 must have been invalidated so re-read reflects new group membership
            const afterJoin = await UserModel.getById('classA', 100);
            expect(afterJoin.group).to.deep.equal(['freshmen', '100']);

            // Idempotent repeat add must not duplicate or fail
            const repeat = await UserModel.addUserToGroup('classA', 'freshmen', 100);
            expect(repeat.matchedCount).to.equal(1);
            expect(repeat.modifiedCount).to.equal(0);
            expect((await joinDb.collection('user.group').findOne({ domainId: 'classA', name: 'freshmen' }))?.uids).to.have.lengthOf(20);

            // Verify DomainJoinHandler.post delegates to user.addUserToGroup (no listGroup / updateGroup)
            const routes = new Map<string, any>();
            const joinCalls: Array<{ domainId: string; name: string; uid: number }> = [];
            let listGroupCalls = 0;
            let updateGroupCalls = 0;
            const domainMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
                path.resolve(__dirname, '../src/handler/domain.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/handler/domain.ts')) return undefined;
                    if (request === '../model/user') {
                        return {
                            __esModule: true,
                            default: {
                                listGroup: async () => { listGroupCalls++; return []; },
                                updateGroup: async () => { updateGroupCalls++; },
                                addUserToGroup: async (domainId: string, name: string, uid: number) => {
                                    joinCalls.push({ domainId, name, uid });
                                    if (name === 'missing') throw new ValidationError('group');
                                    return { matchedCount: 1, modifiedCount: 1 };
                                },
                            },
                        };
                    }
                    if (request === '../model/domain') {
                        return {
                            __esModule: true,
                            default: {
                                JOIN_METHOD_CODE: 2,
                                JOIN_METHOD_NONE: 0,
                                JOIN_METHOD_ALL: 1,
                                setUserInDomain: async () => {},
                            },
                        };
                    }
                    if (request === '../model/oplog') return { log: async () => {} };
                    if (request === '../model/discussion' || request === '../model/message' || request === '../model/system') {
                        return { __esModule: true, default: {} };
                    }
                    if (request === '../service/server') {
                        const noop = () => () => {};
                        return {
                            Handler: class {
                                response: any = {};
                                url = () => '/home';
                            },
                            param: noop,
                            post: noop,
                            requireSudo: noop,
                            Query: (_s: any, fn: any) => fn,
                            Mutation: (_s: any, fn: any) => fn,
                            Types: new Proxy({}, { get: (_t, prop) => (prop === 'Range' || prop === 'Set' || prop === 'ArrayOf' ? () => [] : []) }),
                        };
                    }
                    return undefined;
                },
            );
            await domainMod.apply({
                Route: (name: string, _path: string, HandlerCls: any) => routes.set(name, HandlerCls),
                inject: async () => {},
            });
            const DomainJoinHandler = routes.get('domain_join');
            const handler = new DomainJoinHandler();
            handler.user = { _id: 105 };
            handler.joinSettings = { method: 2, code: 'SECRET', group: 'freshmen', role: 'default' };

            // Wrong invitation code still rejected before touching group
            await assert.rejects(
                handler.post({ domainId: 'classA' }, 'WRONG', 'classA', ''),
                (err: any) => err instanceof InvalidJoinInvitationCodeError,
            );
            expect(joinCalls).to.have.lengthOf(0);

            // Missing group propagates ValidationError('group')
            handler.joinSettings = { method: 2, code: 'SECRET', group: 'missing', role: 'default' };
            await assert.rejects(
                handler.post({ domainId: 'classA' }, 'SECRET', 'classA', ''),
                (err: any) => err instanceof ValidationError && err.params[0] === 'group',
            );

            // Valid join calls addUserToGroup atomically without listGroup/updateGroup
            handler.joinSettings = { method: 2, code: 'SECRET', group: 'freshmen', role: 'default' };
            await handler.post({ domainId: 'classA' }, 'SECRET', 'classA', '/redirect');
            expect(joinCalls).to.deep.equal([
                { domainId: 'classA', name: 'missing', uid: 105 },
                { domainId: 'classA', name: 'freshmen', uid: 105 },
            ]);
            expect(listGroupCalls).to.equal(0);
            expect(updateGroupCalls).to.equal(0);
            expect(handler.response.redirect).to.equal('/redirect');
        });
    });
});
