import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it, type TestContext } from 'node:test';
import fs from 'fs-extra';
import { ObjectId } from 'mongodb';
import superagent from 'superagent';
import { STATUS } from '@hydrooj/common';
import { extractZip, pipeRequest } from '@hydrooj/utils/lib/utils';

const WS_OPEN = 1;
const WS_CLOSING = 2;

const Module = require('node:module');

function loadWithStubs<T>(targetPath: string, stubs: Record<string, unknown>, extraHook?: (req: string, parent: NodeModule) => unknown): T {
    const resolved = require.resolve(targetPath);
    const originalLoad = Module._load;
    (globalThis as any).app ||= {
        on() {},
        once() {},
        parallel: async () => {},
        emit() {},
        inject() {},
        provide() {},
        get: () => ({ collection: () => ({}), db: { collection: () => ({}) } }),
    };
    (globalThis as any).Hydro = { model: {}, ui: {}, lib: {}, service: {}, ...((globalThis as any).Hydro || {}) };
    (globalThis as any).Hydro.ui ||= {};
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === resolved) {
            if (Object.hasOwn(stubs, request)) return stubs[request];
            if (extraHook) {
                const hooked = extraHook(request, parent);
                if (hooked !== undefined) return hooked;
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        delete require.cache[resolved];
        return require(resolved) as T;
    } finally {
        Module._load = originalLoad;
        delete require.cache[resolved];
    }
}

describe('Wave 0 OJ infra fixes', () => {
    describe('1. StorageModel.del linked siblings autoDelete: null guard', () => {
        it('ignores soft-deleted linked siblings and only swaps with live siblings', async () => {
            const findQueries: any[] = [];
            const updateOneCalls: any[] = [];
            const updateManyCalls: any[] = [];
            const docs = [
                { _id: 'blob-a', path: 'p/a', autoDelete: null, size: 10 },
                { _id: 'blob-b-dead', path: 'p/b-dead', link: 'blob-a', autoDelete: new Date('2026-01-01T00:00:00Z'), size: 10 },
                { _id: 'blob-c-live', path: 'p/c-live', link: 'blob-a', autoDelete: null, size: 10 },
            ];
            const coll = {
                find(filter: any) {
                    findQueries.push(filter);
                    return {
                        async toArray() {
                            if (filter.path?.$in) {
                                return docs.filter((d) => filter.path.$in.includes(d.path) && d.autoDelete === filter.autoDelete);
                            }
                            if (filter.link?.$in) {
                                return docs.filter(
                                    (d) =>
                                        d.link &&
                                        filter.link.$in.includes(d.link) &&
                                        !filter.path.$nin.includes(d.path) &&
                                        (Object.hasOwn(filter, 'autoDelete') ? d.autoDelete === filter.autoDelete : true),
                                );
                            }
                            return [];
                        },
                    };
                },
                async updateOne(filter: any, update: any) {
                    updateOneCalls.push({ filter, update });
                    return { matchedCount: 1, modifiedCount: 1 };
                },
                async updateMany(filter: any, update: any) {
                    updateManyCalls.push({ filter, update });
                    return { matchedCount: 1, modifiedCount: 1 };
                },
            };

            (globalThis as any).Hydro = (globalThis as any).Hydro || { model: {} };
            (globalThis as any).Hydro.model = (globalThis as any).Hydro.model || {};

            const storageMod = loadWithStubs<typeof import('../src/model/storage')>('../src/model/storage.ts', {
                '../service/db': { __esModule: true, default: { collection: () => coll } },
                '../service/storage': { __esModule: true, default: {}, encodeRFC5987ValueChars: (s: string) => s },
                './schedule': { __esModule: true, default: {} },
                './system': { __esModule: true, default: { get: () => false } },
            });

            await storageMod.StorageModel.del(['p/a'], 42);

            assert.equal(findQueries.length, 2);
            assert.equal(findQueries[1].autoDelete, null, 'linked sibling query must require autoDelete: null');
            // Swapped with live sibling blob-c-live, NOT soft-deleted blob-b-dead
            assert.equal(updateOneCalls.length, 2);
            assert.equal(updateOneCalls[0].filter._id, 'blob-a');
            assert.equal(updateOneCalls[0].update.$set.path, 'p/c-live');
            assert.equal(updateOneCalls[0].update.$set.autoDelete, null);
            assert.equal(updateOneCalls[1].filter._id, 'blob-c-live');
            assert.deepEqual(updateManyCalls[0].filter._id.$in, ['blob-c-live']);
        });
    });

    describe('2. ProblemModel.updateManualStatusLatest E11000 retry & import recursive limits/cleanup', () => {
        it('retries without upsert on E11000 and recursively validates import file/size limits & zip cleanup', async () => {
            const calls: Array<{ filter: any; options: any }> = [];
            let mode: 'concurrent-older' | 'concurrent-newer' | 'other-error' = 'concurrent-older';
            const collStatus = {
                async findOneAndUpdate(filter: any, _update: any, options: any) {
                    calls.push({ filter, options });
                    if (options?.upsert) {
                        if (mode === 'other-error') throw Object.assign(new Error('network down'), { code: 9001 });
                        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
                    }
                    return mode === 'concurrent-older' ? { rid: filter.$or[2].rid } : null;
                },
            };

            const systemLimits = {
                'limit.problem_files': 2,
                'limit.problem_files_size': 1024,
            } as Record<string, number>;

            let zipClosed = 0;
            let readStreamDestroyed = false;

            const fakeReadStream = Object.assign(new PassThrough(), {
                destroy() {
                    readStreamDestroyed = true;
                    return PassThrough.prototype.destroy.call(this);
                },
            });
            fakeReadStream.end(Buffer.from('not-a-real-zip'));

            class FakeZipReader {
                async getEntries() {
                    throw new Error('corrupt zip');
                }

                async close() {
                    zipClosed += 1;
                }
            }

            (globalThis as any).Hydro = { model: {}, ui: {}, lib: {}, service: {}, ...((globalThis as any).Hydro || {}) };
            (globalThis as any).Hydro.ui ||= {};

            const problemMod = loadWithStubs<typeof import('../src/model/problem')>('../src/model/problem.ts', {
                '@zip.js/zip.js': { ZipReader: FakeZipReader },
                'fs-extra': {
                    ...fs,
                    createReadStream: () => fakeReadStream,
                },
                './document': { TYPE_PROBLEM: 10, collStatus },
                './domain': { __esModule: true, default: { get: async () => ({ _id: 'system' }) } },
                './system': { __esModule: true, default: { get: (k: string) => systemLimits[k] } },
                './problem-access': {
                    canImportProblems: () => true,
                    canAssignManagedAuthor: () => true,
                },
                './managed-problem-authoring': {
                    listKnowledgeMapsForProblemSelection: async () => [],
                    materializeKnowledgeMindmapTags: async () => ({ knowledgeMapId: undefined, knowledgeNodeIds: [], tags: [] }),
                },
                '../service/db': { __esModule: true, default: { collection: () => ({}) } },
                '../service/bus': { __esModule: true, default: { on() {}, parallel: async () => {} }, parallelAllSettled: async () => [] },
                './record': { __esModule: true, default: {} },
                './solution': { __esModule: true, default: {} },
                './storage': { __esModule: true, default: {} },
                './user': { __esModule: true, default: {} },
                './oplog': { add: async () => new ObjectId(), coll: {} },
                './setting': { langs: {} },
            });

            const rid = new ObjectId();
            mode = 'concurrent-older';
            assert.equal(await problemMod.default.updateManualStatusLatest('system', 1, 2, rid, STATUS.STATUS_WAITING, 0), true);
            assert.equal(calls.length, 2);
            assert.equal(calls[0].options.upsert, true);
            assert.equal(calls[1].options.upsert, undefined);

            calls.length = 0;
            mode = 'concurrent-newer';
            assert.equal(await problemMod.default.updateManualStatusLatest('system', 1, 2, rid, STATUS.STATUS_WAITING, 0), false);
            assert.equal(calls.length, 2);

            mode = 'other-error';
            await assert.rejects(
                () => problemMod.default.updateManualStatusLatest('system', 1, 2, rid, STATUS.STATUS_WAITING, 0),
                /network down/,
            );

            // ZipReader.close() and readStream.destroy() must execute in finally on zip failure
            const actorUser: any = { _id: 2, hasPerm: () => true, hasPriv: () => true };
            await assert.rejects(
                () => problemMod.default.import('system', '/tmp/fake-corrupt.zip', { actorUser }),
                (err: any) => err?.name === 'ValidationError' && err?.params?.[0] === 'zip',
            );
            assert.equal(zipClosed, 1, 'ZipReader.close() must be called in finally');
            assert.equal(readStreamDestroyed, true, 'ReadStream.destroy() must be called in finally');

            // Recursive file count & total size limit check across nested data/secret/* subdirectories
            const tmpPkg = await fs.mkdtemp(path.join(os.tmpdir(), 'wave0-prob-import-'));
            try {
                await fs.outputFile(path.join(tmpPkg, 'problem.yaml'), 'title: Nested Test\n');
                await fs.outputFile(path.join(tmpPkg, 'data', 'secret', '1.in'), '1234567890');
                await fs.outputFile(path.join(tmpPkg, 'data', 'secret', '1.ans'), '1234567890');

                // Total 3 files (problem.yaml + 2 nested files) > limit.problem_files (2)
                systemLimits['limit.problem_files'] = 2;
                systemLimits['limit.problem_files_size'] = 1024 * 1024;
                await assert.rejects(
                    () => problemMod.default.import('system', tmpPkg, { actorUser }),
                    (err: any) => err?.params?.[0]?.params?.[2] === 'Too many files',
                );

                // Total size > limit.problem_files_size (10 bytes)
                systemLimits['limit.problem_files'] = 100;
                systemLimits['limit.problem_files_size'] = 10;
                await assert.rejects(
                    () => problemMod.default.import('system', tmpPkg, { actorUser }),
                    (err: any) => err?.params?.[0]?.params?.[2] === 'Files too large',
                );
            } finally {
                await fs.remove(tmpPkg);
            }
        });
    });

    describe('3. resolveInheritedPracticeEnforcement skips hidden courses', () => {
        it('does not enforce policies from hidden courses while enforcing visible ones', async () => {
            (globalThis as any).Hydro = { model: {}, ui: {}, lib: {}, service: {}, ...((globalThis as any).Hydro || {}) };
            (globalThis as any).Hydro.ui ||= {};
            const hiddenCourseId = new ObjectId();
            const visibleCourseId = new ObjectId();
            const groupId = new ObjectId();
            const courses = [
                {
                    docId: hiddenCourseId,
                    kind: 'course',
                    courseHidden: true,
                    owner: 99,
                    courseGroupIds: [groupId],
                    dag: [{ _id: 1, pids: [100] }],
                },
                {
                    docId: visibleCourseId,
                    kind: 'course',
                    courseHidden: false,
                    owner: 99,
                    courseGroupIds: [groupId],
                    dag: [{ _id: 1, pids: [200] }],
                },
            ];
            const revisions = [
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    containerKind: 'course',
                    containerId: hiddenCourseId,
                    state: 'published',
                    policy: { prohibitExternalCodeInjection: true, removeIndependentSubmitForm: true },
                },
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    containerKind: 'course',
                    containerId: visibleCourseId,
                    state: 'published',
                    policy: { prohibitExternalCodeInjection: true, removeIndependentSubmitForm: false },
                },
            ];
            const mod = loadWithStubs<typeof import('../src/model/practice-integrity-access')>(
                '../src/model/practice-integrity-access.ts',
                {
                    './document': {
                        TYPE_TRAINING: 30,
                        coll: {
                            find: () => ({ toArray: async () => courses }),
                        },
                        collStatus: { find: () => ({ toArray: async () => [] }) },
                    },
                    './practice-integrity': {
                        canonicalPracticePolicy: (p: any) => p,
                        practiceIntegrityService: { listLatestPublished: async () => revisions },
                    },
                    './problem': { __esModule: true, default: {} },
                    './training': { getPids: () => [] },
                    './problem-set-access': { problemSetAccessService: {} },
                    '../service/student-directory': {
                        studentDirectory: () => ({
                            findStudentByUserId: async () => ({ groupIds: [groupId] }),
                        }),
                    },
                },
            );

            const studentUser: any = {
                _id: 10,
                hasPriv: (p: number) => p === 4, // PRIV_USER_PROFILE only, not PRIV_EDIT_SYSTEM
                hasPerm: () => false,
                own: () => false,
            };

            const hiddenResult = await mod.resolveInheritedPracticeEnforcement({ domainId: 'system', user: studentUser, pid: 100 });
            assert.deepEqual(hiddenResult, {
                prohibitExternalCodeInjection: false,
                removeIndependentSubmitForm: false,
            });

            const visibleResult = await mod.resolveInheritedPracticeEnforcement({ domainId: 'system', user: studentUser, pid: 200 });
            assert.deepEqual(visibleResult, {
                prohibitExternalCodeInjection: true,
                removeIndependentSubmitForm: false,
            });
        });
    });

    describe('4. recoverCanceledRecord clears scoreCancellation before record.judge', () => {
        it('invokes finalizeCanceledScoreRecovery before record.judge and rolls back on judge failure', async () => {
            const callOrder: string[] = [];
            const cancelAt = new Date('2026-08-01T00:00:00.000Z');
            const rid = new ObjectId();
            const stored: any = {
                _id: rid,
                domainId: 'system',
                pid: 100,
                uid: 8,
                status: STATUS.STATUS_CANCELED,
                score: 0,
                time: 0,
                memory: 0,
                judgeAt: new Date('2026-07-31T00:00:00.000Z'),
                scoreCancellation: {
                    actor: 2,
                    at: cancelAt,
                    before: { status: STATUS.STATUS_ACCEPTED, score: 100, time: 10, memory: 1024, judgeAt: new Date('2026-07-31T00:00:00.000Z') },
                },
            };
            let failJudge = false;
            const fakeRecord = {
                RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                RECORD_GENERATE: new ObjectId('000000000000000000000001'),
                RECORD_VERIFY: new ObjectId('000000000000000000000002'),
                withSetScoreMutation: (_cur: unknown, fn: () => Promise<unknown>) => fn(),
                coll: {
                    async findOneAndUpdate(filter: any, update: any) {
                        callOrder.push('reattach-cas');
                        assert.equal(filter.status, STATUS.STATUS_WAITING);
                        assert.equal(filter.judgeAt, null);
                        assert.deepEqual(filter.scoreCancellation, { $exists: false });
                        stored.scoreCancellation = update.$set.scoreCancellation;
                        return { ...stored };
                    },
                },
                async get() {
                    return { ...stored };
                },
                async assertRejudgeable() {
                    return undefined;
                },
                async submissionPriority() {
                    return -20;
                },
                async resetCanceledScore() {
                    callOrder.push('reset');
                    stored.status = STATUS.STATUS_WAITING;
                    stored.judgeAt = null;
                    return { ...stored };
                },
                async finalizeCanceledScoreRecovery() {
                    callOrder.push('finalize');
                    delete stored.scoreCancellation;
                    return { ...stored };
                },
                async judge() {
                    callOrder.push('judge');
                    assert.equal(stored.scoreCancellation, undefined, 'scoreCancellation must be cleared before record.judge');
                    if (failJudge) throw new Error('queue down');
                    return { 0: new ObjectId() };
                },
                async rollbackCanceledScoreRecovery(_domainId: string, _waiting: any, canceled: any) {
                    callOrder.push('rollback');
                    assert.ok(stored.scoreCancellation, 'scoreCancellation must be reattached before rollbackCanceledScoreRecovery');
                    Object.assign(stored, canceled);
                    return { ...stored };
                },
            };
            const fakeOplog = {
                async add() {
                    return new ObjectId();
                },
                coll: {
                    async findOne() {
                        return null;
                    },
                    async updateOne() {
                        return { matchedCount: 1 };
                    },
                },
            };
            const mod = loadWithStubs<typeof import('../src/model/record-score-cancellation')>(
                '../src/model/record-score-cancellation.ts',
                {
                    '../lib/rejudge-eligibility': {
                        async assertSingleRecordRejudgeAllowed() {
                            return undefined;
                        },
                    },
                    './document': { TYPE_PROBLEM: 10, collStatus: {} },
                    './contest': {},
                    './oplog': fakeOplog,
                    './record': { __esModule: true, default: fakeRecord },
                },
            );

            // First test rollback when judge fails after finalize
            failJudge = true;
            await assert.rejects(
                () => mod.recoverCanceledRecord({ domainId: 'system', rid, actor: 2, expectedCancellationAt: cancelAt }),
                /queue down/,
            );
            assert.deepEqual(callOrder, ['reset', 'finalize', 'judge', 'reattach-cas', 'rollback']);
            assert.equal(stored.status, STATUS.STATUS_CANCELED);
            assert.equal(stored.scoreCancellation.at.getTime(), cancelAt.getTime());

            // Now test happy path order
            callOrder.length = 0;
            failJudge = false;
            await mod.recoverCanceledRecord({ domainId: 'system', rid, actor: 2, expectedCancellationAt: cancelAt });
            assert.deepEqual(callOrder, ['reset', 'finalize', 'judge']);
            assert.equal(stored.scoreCancellation, undefined);
        });
    });

    describe('5. judgeops excludes manualPending from QUEUED_WAITING and PENDING_QUERY', () => {
        it('adds manualPending: { $ne: true } to queue and stuck queries', async () => {
            const aggregatePipelines: any[] = [];
            const getMultiQueries: any[] = [];
            const mod = loadWithStubs<typeof import('../src/handler/judgeops')>('../src/handler/judgeops.ts', {
                hydrooj: {
                    Context: class {},
                    Handler: class {},
                    OplogModel: { log: async () => {} },
                    param: () => () => undefined,
                    Types: { Any: 1, Int: 2, Boolean: 3 },
                },
                '../lib/auth-token': { requireAuthToken: async () => {} },
                '../lib/rejudge-eligibility': { filterRejudgeRecords: async () => ({ eligible: [], skippedLockedLegacy: 0 }) },
                '../model/record': {
                    __esModule: true,
                    default: {
                        coll: {
                            aggregate(pipeline: any[]) {
                                aggregatePipelines.push(pipeline);
                                return { toArray: async () => [] };
                            },
                        },
                        count: async () => 0,
                        getMulti(_domainId: string, query: any) {
                            getMultiQueries.push(query);
                            return {
                                project() {
                                    return this;
                                },
                                sort() {
                                    return this;
                                },
                                limit() {
                                    return this;
                                },
                                toArray: async () => [],
                            };
                        },
                    },
                },
                '../model/system': { __esModule: true, default: { get: () => 'system' } },
            });

            const handler = { response: {}, checkPerm() {} };
            await mod.JudgeQueueHandler.prototype.get.call(handler);
            const matchStage = aggregatePipelines[0][0].$match;
            assert.deepEqual(matchStage.manualPending, { $ne: true });
            assert.deepEqual(matchStage.$or[1].manualPending, { $ne: true });

            await mod.JudgeStuckHandler.prototype.get.call(handler);
            assert.deepEqual(getMultiQueries[0].manualPending, { $ne: true });
            assert.deepEqual(getMultiQueries[0].$or[1].manualPending, { $ne: true });
        });
    });

    describe('6. MigrationService upgrade loop and vigilguard migrateV2', () => {
        it('advances dbVer on void/true scripts and halts only on strict false', async () => {
            const store = new Map<string, any>([
                ['db.ver-test', 1],
                ['db.ver-halt', 1],
            ]);
            const mod = loadWithStubs<typeof import('../src/service/migration')>('../src/service/migration.ts', {
                '../model/system': {
                    __esModule: true,
                    default: {
                        get: (k: string) => store.get(k),
                        set: async (k: string, v: any) => {
                            store.set(k, v);
                        },
                    },
                },
                '../context': {
                    Context: class {},
                    Service: class {
                        ctx: any;
                        constructor(ctx: any) {
                            this.ctx = ctx;
                        }
                    },
                },
            });
            const MigrationService = mod.default;
            const svc = new MigrationService({} as any);
            await svc.registerChannel('test', [
                async () => {},
                async () => undefined, // void return must NOT break!
                async () => true,
            ]);
            await svc.registerChannel('halt', [
                async () => {},
                async () => false, // strict false MUST halt!
                async () => true,
            ]);
            await svc.doUpgrade();
            assert.equal(store.get('db.ver-test'), 3);
            assert.equal(store.get('db.ver-halt'), 1);
        });

        it('vigilguard migrateV2 explicitly returns true', async () => {
            const mod = loadWithStubs<typeof import('../../krypton-vigilguard/src/migration')>(
                '../../krypton-vigilguard/src/migration.ts',
                {
                    'hydrooj/src/lib/migration-helpers': {
                        oncePerSetting: async (_key: string, fn: () => Promise<void>) => {
                            await fn();
                        },
                    },
                    'hydrooj/src/model/document': {
                        TYPE_CONTEST: 20,
                        coll: {
                            find: () => ({
                                async *[Symbol.asyncIterator]() {
                                    // empty cursor
                                },
                            }),
                        },
                    },
                },
            );
            const result = await mod.migrationScripts[1]({} as any);
            assert.equal(result, true);
        });
    });

    describe('7. WorkerService never consumes in HYDRO_CLI mode & cli.ts sets HYDRO_CLI', () => {
        it('skips WorkerService.consume() when process.env.HYDRO_CLI is set', async () => {
            const prevCli = process.env.HYDRO_CLI;
            process.env.HYDRO_CLI = 'true';
            try {
                const mod = loadWithStubs<typeof import('../src/service/worker')>('../src/service/worker.ts', {
                    '../service/db': { __esModule: true, default: { collection: () => ({}) } },
                    './db': { __esModule: true, default: { collection: () => ({}) } },
                    '../context': {
                        Context: class {},
                        Service: class {
                            static init = Symbol('init');
                            ctx: any;
                            constructor(ctx: any) {
                                this.ctx = ctx;
                            }
                        },
                    },
                });
                const WorkerService = mod.default;
                const worker = new WorkerService({ logger: { error() {}, debug() {}, warn() {} } } as any);
                let getFirstCalled = false;
                worker.getFirst = async () => {
                    getFirstCalled = true;
                    return null;
                };
                const initKey = Object.getOwnPropertySymbols(mod.default.prototype).find((s) => s.description === 'init')!;
                const gen = (worker as any)[initKey]();
                gen.next();
                assert.equal(worker.consuming, false);
                await worker.consume();
                assert.equal(getFirstCalled, false);
            } finally {
                if (prevCli === undefined) delete process.env.HYDRO_CLI;
                else process.env.HYDRO_CLI = prevCli;
            }

            const cliSource = await fs.readFile(require.resolve('../src/entry/cli.ts'), 'utf8');
            assert.match(cliSource, /export async function initializeCliRuntime[\s\S]*?process\.env\.HYDRO_CLI\s*=\s*'true'/);
        });
    });

    describe('8. ElasticSearch fixes (404 delete, term/keyword domainId, tag init, from clamp)', () => {
        it('handles missing doc.tag with hyphenated pid without throwing', () => {
            const { processDocument } = require('../../elastic/document') as typeof import('../../elastic/document');
            const indexed = processDocument({ domainId: 'system', docId: 1, pid: 'PAT-1001', title: 'Test', content: 'Body' });
            assert.deepEqual(indexed.tag, ['PAT']);
        });

        it('clamps from >= 0, uses term: { domainId }, ensures keyword mapping, and ignores 404 on problem/delete', async () => {
            const searchCalls: any[] = [];
            const deleteByQueryCalls: any[] = [];
            const createIndexCalls: any[] = [];
            const listeners: Record<string, Function> = {};
            let deleteError: any = null;

            class FakeClient {
                indices = {
                    exists: async () => false,
                    create: async (args: any) => {
                        createIndexCalls.push(args);
                    },
                    refresh: async () => {},
                };

                nodes = { stats: async () => {} };

                async search(args: any) {
                    searchCalls.push(args);
                    return { hits: { hits: [], total: 0 } };
                }

                async deleteByQuery(args: any) {
                    deleteByQueryCalls.push(args);
                }

                async delete() {
                    if (deleteError) throw deleteError;
                }

                async index() {
                    return undefined;
                }
            }

            const initSym = Symbol('init');
            const mod = loadWithStubs<typeof import('../../elastic/index')>('../../elastic/index.ts', {
                '@elastic/elasticsearch': { Client: FakeClient },
                hydrooj: {
                    Context: class {},
                    iterateAllProblem: async () => {},
                    iterateAllProblemInDomain: async () => {},
                    ProblemModel: { get: async () => null, PROJECTION_LIST: [], PROJECTION_PUBLIC: [] },
                    Schema: {
                        object: (x: any) => x,
                        string: () => ({ role: () => ({ default: () => ({}) }) }),
                        number: () => ({ role: () => ({ default: () => ({ min: () => ({ step: () => ({}) }) }) }) }),
                    },
                    Service: class {
                        static init = initSym;
                        ctx: any;
                        constructor(ctx: any) {
                            this.ctx = ctx;
                        }
                    },
                    SystemModel: { get: () => 50 },
                },
            });

            const ctx = {
                on: (ev: string, fn: Function) => {
                    listeners[ev] = fn;
                },
                addScript: () => {},
                provideModule: () => {},
            };
            const ElasticSearchService = mod.default;
            const svc = new ElasticSearchService(ctx as any, { url: 'http://127.0.0.1:9200', indexSize: 10 });
            await (svc as any)[initSym]();

            assert.equal(createIndexCalls.length, 1);
            assert.equal(createIndexCalls[0].mappings.properties.domainId.type, 'keyword');

            await svc.problemSearch('cs-2026', 'hello', { limit: 50, skip: 0 });
            assert.equal(searchCalls[0].from, 0, 'from must be clamped >= 0 when indexSize < size');
            assert.deepEqual(searchCalls[0].post_filter.bool.should, [{ term: { domainId: 'cs-2026' } }]);

            await svc.run({ domainId: 'cs-2026' }, () => {});
            assert.deepEqual(deleteByQueryCalls[0].query, { term: { domainId: 'cs-2026' } });

            deleteError = { meta: { statusCode: 404, body: { result: 'not_found' } } };
            await assert.doesNotReject(() => listeners['problem/delete']('cs-2026', 1));

            deleteError = Object.assign(new Error('ES 500'), { meta: { statusCode: 500 } });
            await assert.rejects(() => listeners['problem/delete']('cs-2026', 1), /ES 500/);
        });
    });

    describe('9. ops/caddy/Caddyfile IP header spoofing fix', () => {
        it('removes X-Forwarded-For override and sets X-Real-IP to {remote_host}', async () => {
            const caddyPath = path.resolve(__dirname, '../../../ops/caddy/Caddyfile');
            const content = await fs.readFile(caddyPath, 'utf8');
            assert.ok(!content.includes('header_up X-Forwarded-For'), 'must not override X-Forwarded-For');
            assert.ok(!content.includes('header_up X-Real-IP {http.request.header.X-Forwarded-For}'));
            const realIpMatches = content.match(/header_up X-Real-IP \{remote_host\}/g) || [];
            assert.equal(realIpMatches.length, 2, 'both HydroOJ reverse_proxy blocks must set X-Real-IP {remote_host}');
            // Preserve other routes intact
            assert.ok(content.includes('reverse_proxy 10.1.235.155:8080'));
            assert.ok(content.includes('@ui_release_path'));
            assert.ok(content.includes('@maintenance_flag'));
        });
    });

    describe('10. hydrojudge hack.ts never reports SYSTEM_ERROR as HACK_SUCCESSFUL and disposes nextPass', () => {
        it('returns STATUS_SYSTEM_ERROR on sandbox/checker system error and disposes nextPass in finally', async () => {
            let runResultStatus = STATUS.STATUS_SYSTEM_ERROR;
            let checkerStatus = STATUS.STATUS_ACCEPTED;
            let nextPassDisposed = 0;

            const mod = loadWithStubs<typeof import('../../hydrojudge/src/judge/hack')>(
                '../../hydrojudge/src/judge/hack.ts',
                {
                    '../sandbox': {
                        runQueued: async (_exec: string, _params: any, trace: string) => {
                            if (trace.startsWith('hack.validator')) {
                                return {
                                    status: STATUS.STATUS_ACCEPTED,
                                    stdout: '',
                                    stderr: '',
                                    [Symbol.asyncDispose]: async () => {},
                                };
                            }
                            return {
                                status: runResultStatus,
                                code: 0,
                                signalled: false,
                                time: 10,
                                memory: 1024,
                                fileIds: { stdout: 'f1', stderr: 'f2' },
                                [Symbol.asyncDispose]: async () => {},
                            };
                        },
                    },
                    '../checkers': {
                        __esModule: true,
                        default: {
                            default: async () => ({
                                status: checkerStatus,
                                score: 0,
                                message: 'checked',
                                nextPass: {
                                    input: { content: '' },
                                    dispose: async () => {
                                        nextPassDisposed += 1;
                                    },
                                },
                            }),
                        },
                    },
                },
            );

            const makeCtx = () => {
                let ended: any = null;
                return {
                    ctx: {
                        rid: 'r1',
                        lang: 'cc',
                        code: { content: '' },
                        files: { hack: 'h1' },
                        env: {},
                        config: { checker: 'chk', checker_type: 'default', validator: 'val', time: 1000, memory: 256 },
                        compile: async () => ({ execute: './a.out', copyIn: {} }),
                        compileLocalFile: async () => ({ execute: './tool', copyIn: {} }),
                        pushClean: () => {},
                        session: {
                            fetchFile: async () => '/tmp/hack.in',
                            getLang: () => ({}),
                        },
                        next: () => {},
                        end: (payload: any) => {
                            ended = payload;
                            return payload;
                        },
                    } as any,
                    getEnded: () => ended,
                };
            };

            // Sandbox SYSTEM_ERROR -> must be STATUS_SYSTEM_ERROR, never HACK_SUCCESSFUL
            runResultStatus = STATUS.STATUS_SYSTEM_ERROR;
            const t1 = makeCtx();
            await mod.judge(t1.ctx);
            assert.equal(t1.getEnded().status, STATUS.STATUS_SYSTEM_ERROR);

            // Checker SYSTEM_ERROR -> STATUS_SYSTEM_ERROR + nextPass disposed
            runResultStatus = STATUS.STATUS_ACCEPTED;
            checkerStatus = STATUS.STATUS_SYSTEM_ERROR;
            nextPassDisposed = 0;
            const t2 = makeCtx();
            await mod.judge(t2.ctx);
            assert.equal(t2.getEnded().status, STATUS.STATUS_SYSTEM_ERROR);
            assert.equal(nextPassDisposed, 1);

            // Checker WA -> STATUS_HACK_SUCCESSFUL + nextPass disposed
            checkerStatus = STATUS.STATUS_WRONG_ANSWER;
            nextPassDisposed = 0;
            const t3 = makeCtx();
            await mod.judge(t3.ctx);
            assert.equal(t3.getEnded().status, STATUS.STATUS_HACK_SUCCESSFUL);
            assert.equal(nextPassDisposed, 1);

            // Checker AC -> STATUS_HACK_UNSUCCESSFUL + nextPass disposed
            checkerStatus = STATUS.STATUS_ACCEPTED;
            nextPassDisposed = 0;
            const t4 = makeCtx();
            await mod.judge(t4.ctx);
            assert.equal(t4.getEnded().status, STATUS.STATUS_HACK_UNSUCCESSFUL);
            assert.equal(nextPassDisposed, 1);
        });
    });

    describe('11. hydrojudge hosts/hydro.ts same-origin Cookie & per-connection WebSocket send', () => {
        it('sends Cookie only to same-origin URLs and isolates send() per WebSocket instance', () => {
            const { default: Hydro } = require('../../hydrojudge/src/hosts/hydro') as typeof import('../../hydrojudge/src/hosts/hydro');
            const hydro = new Hydro({
                host: 'test',
                server_url: 'http://oj.internal:8888/',
                cookie: 'sid=secret-session-token',
            });

            const sameOriginGet = hydro.get('/judge/files');
            assert.equal(sameOriginGet.get('Cookie'), 'sid=secret-session-token');
            const crossOriginHost = hydro.get('https://s3.external.example/bucket/file.in');
            assert.equal(crossOriginHost.get('Cookie'), undefined);
            const crossOriginPort = hydro.get('http://oj.internal:9000/bucket/file.in');
            assert.equal(crossOriginPort.get('Cookie'), undefined);
            const crossOriginScheme = hydro.get('https://oj.internal:8888/judge/files');
            assert.equal(crossOriginScheme.get('Cookie'), undefined);

            const sameOriginPost = hydro.post('judge/upload');
            assert.equal(sameOriginPost.get('Cookie'), 'sid=secret-session-token');
            const crossOriginPost = hydro.post('https://evil.example/upload');
            assert.equal(crossOriginPost.get('Cookie'), undefined);

            // send() when ws is null -> no crash
            hydro.ws = null;
            assert.equal(hydro.send('rid1', 'next', { message: 'hi' }), false);

            // send() when ws is CLOSED -> no crash
            const sent1: string[] = [];
            const ws1: any = { readyState: WS_OPEN, send: (s: string) => sent1.push(s) };
            hydro.ws = ws1;
            const taskStub: any = { request: { rid: 'rid-from-ws1' }, meta: {} };
            const reporter1 = hydro.getReporter(taskStub);
            reporter1.next({ message: 'ok' });
            assert.equal(sent1.length, 1);

            // Reconnect: ws2 replaces ws1; reporter1 must NOT send over ws2!
            const sent2: string[] = [];
            const ws2: any = { readyState: WS_OPEN, send: (s: string) => sent2.push(s) };
            hydro.ws = ws2;
            reporter1.end({ message: 'stale' });
            assert.equal(sent1.length, 1);
            assert.equal(sent2.length, 0, 'stale reporter must not leak packets onto reconnected WebSocket');

            // Closed ws2 must not send
            ws2.readyState = WS_CLOSING;
            assert.equal(hydro.send('rid2', 'end', { message: 'bye' }), false);
            assert.equal(sent2.length, 0);
        });
    });

    describe('12. hydrojudge sandbox/client.ts sets response/deadline timeouts on all _call requests', () => {
        it('applies response/deadline timeout to metadata calls and dynamic timeout to run()', async () => {
            const recordedTimeouts: Array<{ method: string; url: string; timeout: any }> = [];
            const makeReq = (method: string, reqUrl: string) => {
                const entry = { method, url: reqUrl, timeout: null as any };
                recordedTimeouts.push(entry);
                const req: any = {
                    set() {
                        return req;
                    },
                    timeout(t: any) {
                        entry.timeout = t;
                        return req;
                    },
                    send() {
                        return Promise.resolve({ body: [] });
                    },
                    responseType() {
                        return Promise.resolve({ body: Buffer.alloc(0) });
                    },
                    then(resolve: any, reject: any) {
                        return Promise.resolve({ body: {} }).then(resolve, reject);
                    },
                };
                return req;
            };

            const mod = loadWithStubs<typeof import('../../hydrojudge/src/sandbox/client')>(
                '../../hydrojudge/src/sandbox/client.ts',
                {
                    superagent: {
                        get: (u: string) => makeReq('get', u),
                        post: (u: string) => makeReq('post', u),
                        delete: (u: string) => makeReq('delete', u),
                    },
                    '../config': { getConfig: () => 'http://127.0.0.1:5050' },
                },
            );

            await mod.default.version();
            await mod.default.deleteFile('f1');
            await mod.default.run({ cmd: [{ args: ['/bin/true'], clockLimit: 90_000_000_000 }] }, 'trace');

            assert.equal(recordedTimeouts.length, 3);
            assert.ok(recordedTimeouts[0].timeout.response > 0 && recordedTimeouts[0].timeout.deadline > 0);
            assert.ok(recordedTimeouts[1].timeout.response > 0 && recordedTimeouts[1].timeout.deadline > 0);
            assert.ok(
                recordedTimeouts[2].timeout.response >= 120_000,
                `run timeout should cover 90s clockLimit + buffer, got ${JSON.stringify(recordedTimeouts[2].timeout)}`,
            );
            assert.ok(recordedTimeouts[2].timeout.deadline > recordedTimeouts[2].timeout.response);
        });
    });

    describe('13. framework/utils pipeRequest and extractZip hardening', () => {
        async function downloadFixture(t: TestContext, status = 200) {
            const server = createServer((_request, response) => {
                response.writeHead(status, { 'Content-Type': 'application/octet-stream', 'Content-Length': 7 });
                response.write('abc');
                const lateBody = setTimeout(() => response.end('defg'), 600);
                response.once('close', () => clearTimeout(lateBody));
            });
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            t.after(async () => {
                server.close();
                server.closeAllConnections();
                await once(server, 'close');
            });
            const address = server.address();
            assert.ok(address && typeof address === 'object');
            const req = superagent.get(`http://127.0.0.1:${address.port}/data.bin`);
            const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave0-stream-'));
            t.after(() => fs.remove(tmpDir));
            const target = path.join(tmpDir, 'data.bin');
            const output = fs.createWriteStream(target);
            return { req, server, output, target };
        }

        it('pipeRequest writes both chunks of a binary response within the deadline', async (t) => {
            const { req, output, target } = await downloadFixture(t);
            await pipeRequest(req, output, 2000, 'data.bin');
            assert.equal(await fs.readFile(target, 'utf8'), 'abcdefg');
        });

        it('pipeRequest keeps the deadline after headers when a binary response stalls', async (t) => {
            const { req, output, target } = await downloadFixture(t);
            await assert.rejects(pipeRequest(req, output, 200, 'data.bin'), /DownloadTimedout\(data\.bin,/);
            assert.equal(output.bytesWritten, 3);
            assert.equal(output.closed, true);
            assert.ok('destroyed' in req.req && req.req.destroyed);
            assert.equal(await fs.pathExists(target), false);
        });

        it('pipeRequest handles an interrupted SuperAgent response once across both streams', async (t) => {
            const warning = t.mock.method(console, 'warn');
            const { req, server, output, target } = await downloadFixture(t);
            req.once('response', (resp: superagent.Response) => resp.once('data', () => server.closeAllConnections()));
            await assert.rejects(pipeRequest(req, output, 2000, 'data.bin'), /DownloadError\(data\.bin, aborted\)/);
            assert.equal(warning.mock.callCount(), 0);
            assert.equal(output.closed, true);
            assert.equal(await fs.pathExists(target), false);
        });

        it('pipeRequest rejects an HTTP error once even when the server is still sending a body', async (t) => {
            const warning = t.mock.method(console, 'warn');
            const { req, output, target } = await downloadFixture(t, 403);
            await assert.rejects(pipeRequest(req, output, 2000, 'data.bin'), /DownloadError\(data\.bin, 403\)/);
            assert.equal(warning.mock.callCount(), 0);
            assert.equal(output.bytesWritten, 0);
            assert.equal(await fs.pathExists(target), false);
        });

        it('pipeRequest avoids NaN timeout when omitted, handles w error, destroys streams, and cleans partial file', async () => {
            const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave0-pipe-'));
            try {
                // Omitted timeout must not pass NaN.
                let seenTimeout: any = null;
                const okPath = path.join(tmpDir, 'ok.bin');
                const okReq: any = Object.assign(new EventEmitter(), {
                    buffer() {
                        return okReq;
                    },
                    timeout(t: any) {
                        seenTimeout = t;
                        return okReq;
                    },
                    parse(fn: Function) {
                        const resp: any = new PassThrough();
                        resp.statusCode = 200;
                        fn(resp, () => {});
                        resp.end('hello');
                        return Promise.resolve();
                    },
                });
                await pipeRequest(okReq, fs.createWriteStream(okPath), undefined, 'ok.bin');
                assert.equal(Number.isNaN(seenTimeout.response), false);
                assert.equal(Number.isNaN(seenTimeout.deadline), false);
                assert.equal(await fs.readFile(okPath, 'utf8'), 'hello');

                // Non-200 responses must release the stream and remove the target file.
                const deniedPath = path.join(tmpDir, 'denied.bin');
                const denied = Object.assign(new PassThrough(), { statusCode: 403 });
                let resumed = false;
                denied.once('resume', () => { resumed = true; });
                okReq.parse = (parse: (resp: typeof denied, cb: (err: Error) => void) => void) => {
                    parse(denied, () => assert.fail('unbuffered HTTP errors must not call the parser callback again'));
                    return Promise.resolve();
                };
                await assert.rejects(() => pipeRequest(okReq, fs.createWriteStream(deniedPath), 5000, 'denied.bin'), /DownloadError\(denied\.bin, 403\)/);
                assert.equal(resumed, true);
                assert.equal(await fs.pathExists(deniedPath), false);

                // Mid-stream error destroys both streams and removes the partial file.
                const failPath = path.join(tmpDir, 'partial.bin');
                let respDestroyed = false;
                let abortCount = 0;
                const failReq: any = Object.assign(new EventEmitter(), {
                    buffer() {
                        return failReq;
                    },
                    timeout() {
                        return failReq;
                    },
                    abort() {
                        abortCount++;
                    },
                    parse(fn: Function) {
                        const resp: any = new PassThrough();
                        resp.statusCode = 200;
                        const origDestroy = resp.destroy.bind(resp);
                        resp.destroy = (err?: Error) => {
                            respDestroyed = true;
                            return origDestroy(err);
                        };
                        fn(resp, () => {});
                        resp.write('partial-data');
                        setImmediate(() => resp.emit('error', new Error('socket reset')));
                        return new Promise(() => {});
                    },
                });
                const w = fs.createWriteStream(failPath);
                await assert.rejects(() => pipeRequest(failReq, w, 5000, 'partial.bin'), /DownloadError\(partial\.bin, socket reset\)/);
                assert.equal(respDestroyed, true);
                assert.equal(abortCount, 1);
                assert.equal(w.destroyed, true);
                assert.equal(await fs.pathExists(failPath), false, 'partial file must be removed on failure');

                // A write error rejects without an unhandled error event.
                const badPath = path.join(tmpDir, 'nonexistent-dir', 'file.bin');
                const errReq: any = Object.assign(new EventEmitter(), {
                    buffer() {
                        return errReq;
                    },
                    timeout() {
                        return errReq;
                    },
                    abort() {},
                    parse() {
                        return new Promise(() => {});
                    },
                });
                await assert.rejects(() => pipeRequest(errReq, fs.createWriteStream(badPath), 5000, 'bad.bin'), /DownloadError/);
            } finally {
                await fs.remove(tmpDir);
            }
        });

        it('extractZip enforces entry/file/total size caps and fixes shouldStrip directory check', async () => {
            const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave0-zip-'));
            const makeEntry = (filename: string, content: string, directory = false, declaredSize?: number): any => ({
                filename,
                directory,
                uncompressedSize: declaredSize ?? Buffer.byteLength(content),
                lastModDate: new Date(),
                async getData(writable: WritableStream<Uint8Array>) {
                    const writer = writable.getWriter();
                    await writer.write(Buffer.from(content));
                    await writer.close();
                    return writable;
                },
            });

            try {
                // Single file with strip: true MUST NOT strip filename to empty string
                const singleDest = path.join(tmpDir, 'single');
                await extractZip([makeEntry('problem.yaml', 'title: ok')], singleDest, { strip: true });
                assert.equal(await fs.readFile(path.join(singleDest, 'problem.yaml'), 'utf8'), 'title: ok');

                // Directory wrapper with strip: true SHOULD strip directory prefix
                const dirDest = path.join(tmpDir, 'dir');
                await extractZip(
                    [makeEntry('pkg/', '', true), makeEntry('pkg/a.in', '1 2')],
                    dirDest,
                    { strip: true },
                );
                assert.equal(await fs.readFile(path.join(dirDest, 'a.in'), 'utf8'), '1 2');

                // maxEntries enforcement
                await assert.rejects(
                    () =>
                        extractZip(
                            [makeEntry('a.txt', '1'), makeEntry('b.txt', '2'), makeEntry('c.txt', '3')],
                            path.join(tmpDir, 'entries'),
                            { maxEntries: 2 },
                        ),
                    /too many entries/i,
                );

                // maxFileSize enforcement even when uncompressedSize header lies (zip bomb)
                const bombDest = path.join(tmpDir, 'bomb');
                await assert.rejects(
                    () => extractZip([makeEntry('bomb.txt', 'x'.repeat(200), false, 10)], bombDest, { maxFileSize: 50 }),
                    /entry too large/i,
                );
                assert.equal(await fs.pathExists(path.join(bombDest, 'bomb.txt')), false);

                // maxTotalSize enforcement across files
                const totalDest = path.join(tmpDir, 'total');
                await assert.rejects(
                    () =>
                        extractZip(
                            [makeEntry('1.txt', 'a'.repeat(40)), makeEntry('2.txt', 'b'.repeat(40))],
                            totalDest,
                            { maxFileSize: 50, maxTotalSize: 60 },
                        ),
                    /archive too large/i,
                );
            } finally {
                await fs.remove(tmpDir);
            }
        });
    });
});
