import assert from 'node:assert/strict';
import child from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import fs from 'fs-extra';
import { ObjectId } from 'mongodb';
import type {
    ExamPreloginBatchDoc,
    ExamPreloginPreparation,
    ExamPreloginProjection,
    ExamPreloginTicketDoc,
    ExamPreloginWorkflowBinding,
} from '../src/model/exam-prelogin';

const Module = require('node:module');

function cloneValue<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value) as T;
    if (Array.isArray(value)) return value.map(cloneValue) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)])) as T;
    }
    return value;
}

function sameValue(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date || right instanceof Date) {
        return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
    }
    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, i) => sameValue(item, right[i]));
    }
    if (left && right && typeof left === 'object' && typeof right === 'object') {
        const entries = Object.entries(left);
        return entries.length === Object.keys(right).length && entries.every(([k, v]) => sameValue(v, (right as Record<string, unknown>)[k]));
    }
    return left === right;
}

function pathValue(value: unknown, dotPath: string): unknown {
    return dotPath.split('.').reduce<unknown>((current, key) => {
        if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
        return (current as Record<string, unknown>)[key];
    }, value);
}

function mongoMatch(doc: unknown, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        const actual = pathValue(doc, key);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
            const ops = expected as Record<string, unknown>;
            let matchedOp = false;
            if ('$in' in ops && Array.isArray(ops.$in)) {
                matchedOp = true;
                const inList = ops.$in;
                const candidates = Array.isArray(actual) ? actual : [actual];
                if (!candidates.some((item) => inList.some((target: unknown) => sameValue(item, target)))) return false;
            }
            if ('$exists' in ops && typeof ops.$exists === 'boolean') {
                matchedOp = true;
                if (!(ops.$exists ? actual !== undefined : actual === undefined)) return false;
            }
            if ('$ne' in ops) {
                matchedOp = true;
                if (sameValue(actual, ops.$ne)) return false;
            }
            if ('$gt' in ops) {
                matchedOp = true;
                const gt = ops.$gt;
                if (actual instanceof Date && gt instanceof Date) {
                    if (!(actual.getTime() > gt.getTime())) return false;
                } else if (typeof actual === 'number' && typeof gt === 'number') {
                    if (!(actual > gt)) return false;
                } else {
                    return false;
                }
            }
            if (matchedOp) return true;
            return sameValue(actual, expected);
        }
        return sameValue(actual, expected);
    });
}

function isScalarFilterValue(value: unknown): boolean {
    return (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        value instanceof ObjectId ||
        value instanceof Date
    );
}

function applyMongoProjection<T extends Record<string, unknown>>(doc: T, spec: Record<string, 0 | 1>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const includeId = spec._id !== 0;
    if (includeId && '_id' in doc) out._id = cloneValue(doc._id);
    const arrayNested = new Map<string, string[]>();
    for (const [field, flag] of Object.entries(spec)) {
        if (field === '_id' || flag !== 1) continue;
        if (field.includes('.')) {
            const [root, sub] = field.split('.', 2);
            const list = arrayNested.get(root) || [];
            list.push(sub);
            arrayNested.set(root, list);
            continue;
        }
        if (field in doc) out[field] = cloneValue(doc[field]);
    }
    for (const [root, subFields] of arrayNested.entries()) {
        const raw = doc[root];
        if (Array.isArray(raw)) {
            out[root] = raw.map((item) => {
                if (!item || typeof item !== 'object') return cloneValue(item);
                const projected: Record<string, unknown> = {};
                for (const sub of subFields) {
                    if (sub in (item as Record<string, unknown>)) {
                        projected[sub] = cloneValue((item as Record<string, unknown>)[sub]);
                    }
                }
                return projected;
            });
        }
    }
    return out;
}

describe('Wave 4 Task 1: ProblemModel.export streaming, async zip, and tmpdir cleanup', () => {
    function loadProblemModelWithStubs(storageStub: { get: (key: string) => Promise<Readable> }) {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown>; service: Record<string, unknown>; ui: Record<string, unknown>; lib: Record<string, unknown> } }).Hydro = {
            model: {},
            service: {},
            ui: {},
            lib: {},
        };
        const problemPath = require.resolve('../src/model/problem.ts');
        const savedProblem = require.cache[problemPath];
        delete require.cache[problemPath];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === './storage' || request === '../service/storage') {
                return { __esModule: true, default: storageStub };
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({ createIndex: async () => undefined }) } };
            }
            if (request === '../service/bus' || request === './bus') {
                return {
                    __esModule: true,
                    default: { on: () => undefined, parallel: async () => undefined },
                    parallelAllSettled: async () => [],
                };
            }
            if (request === './document') return { TYPE_PROBLEM: 10, coll: {}, collStatus: {} };
            if (request === './domain') return { __esModule: true, default: { get: async () => ({ _id: 'system' }) } };
            if (request === './system') return { __esModule: true, default: { get: () => undefined } };
            if (request === './record' || request === './solution' || request === './user') return { __esModule: true, default: {} };
            if (request === './oplog') return { add: async () => new ObjectId(), coll: {} };
            if (request === './setting') return { langs: {} };
            if (request === './problem-access') return {};
            if (request === './managed-problem-authoring') return {};
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const mod = require(problemPath) as typeof import('../src/model/problem');
            return {
                ProblemModel: mod.default,
                cleanup: () => {
                    if (savedProblem) require.cache[problemPath] = savedProblem;
                    else delete require.cache[problemPath];
                    (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
                },
            };
        } finally {
            Module._load = originalLoad;
        }
    }

    it('streams testdata and additional_file without streamToBuffer, spawns zip asynchronously, and cleans up tmpdir', async () => {
        const problemSource = readFileSync(path.resolve(__dirname, '../src/model/problem.ts'), 'utf8');
        const exportSlice = problemSource.slice(
            problemSource.indexOf('static async export('),
            problemSource.indexOf('async function assertConfigTestdataEventAllowed('),
        );
        assert.equal(exportSlice.includes('streamToBuffer'), false, 'export must not call streamToBuffer');
        assert.equal(exportSlice.includes('spawnSync'), false, 'export must not call spawnSync');
        assert.equal(exportSlice.includes('pipeline('), true, 'export must use stream/promises pipeline');

        const storageCalls: string[] = [];
        const env = loadProblemModelWithStubs({
            get: async (key: string) => {
                storageCalls.push(key);
                if (key.endsWith('1.in')) return Readable.from([Buffer.from('chunk-a-'), Buffer.from('chunk-b')]);
                if (key.endsWith('guide.txt')) return Readable.from([Buffer.from('guide-payload')]);
                throw new Error(`unexpected storage key ${key}`);
            },
        });

        const originalGetMulti = env.ProblemModel.getMulti;
        const originalSpawn = child.spawn;
        const originalSpawnSync = child.spawnSync;
        const originalCwd = process.cwd();
        const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave4-export-out-'));
        let capturedTmpdir = '';
        let capturedTarget = '';
        let eventLoopTickedDuringZip = false;

        try {
            process.chdir(outDir);
            env.ProblemModel.getMulti = (() => ({
                toArray: async () => [
                    {
                        docId: 42,
                        pid: 'P1042',
                        owner: 2,
                        title: 'Streaming Export Problem',
                        tag: ['test'],
                        nSubmit: 3,
                        nAccept: 2,
                        difficulty: 1,
                        content: 'Sample statement',
                        data: [{ name: '1.in' }],
                        additional_file: [{ name: 'guide.txt' }],
                    },
                ],
            })) as unknown as typeof env.ProblemModel.getMulti;

            child.spawnSync = (() => {
                throw new Error('spawnSync must not be called by ProblemModel.export');
            }) as unknown as typeof child.spawnSync;

            child.spawn = ((cmd: string, args: readonly string[], options?: { cwd?: string; stdio?: string }) => {
                assert.equal(cmd, 'zip');
                assert.equal(args[0], '-r');
                assert.equal(args[2], '.');
                assert.equal(options?.stdio, 'inherit');
                capturedTarget = args[1];
                capturedTmpdir = String(options?.cwd || '');

                // Verify streamed files exist in tmpdir with exact contents before zip finishes
                assert.equal(fs.readFileSync(path.join(capturedTmpdir, '42', 'testdata', '1.in'), 'utf8'), 'chunk-a-chunk-b');
                assert.equal(fs.readFileSync(path.join(capturedTmpdir, '42', 'additional_file', 'guide.txt'), 'utf8'), 'guide-payload');

                const proc = new EventEmitter();
                setImmediate(() => {
                    eventLoopTickedDuringZip = true;
                    fs.writeFileSync(capturedTarget, Buffer.from('PK\x05\x06fake-zip'));
                    proc.emit('close', 0, null);
                });
                return proc as unknown as child.ChildProcess;
            }) as unknown as typeof child.spawn;

            await env.ProblemModel.export('system');

            assert.equal(eventLoopTickedDuringZip, true, 'zip execution must be asynchronous and non-blocking');
            assert.deepEqual(storageCalls, ['problem/system/42/testdata/1.in', 'problem/system/42/additional_file/guide.txt']);
            assert.ok(capturedTmpdir.length > 0);
            assert.equal(await fs.pathExists(capturedTmpdir), false, 'tmpdir must be removed after export');
            assert.equal(await fs.pathExists(capturedTarget), true, 'exported archive must exist');
        } finally {
            process.chdir(originalCwd);
            env.ProblemModel.getMulti = originalGetMulti;
            child.spawn = originalSpawn;
            child.spawnSync = originalSpawnSync;
            await fs.rm(outDir, { recursive: true, force: true });
            env.cleanup();
        }
    });

    it('cleans up tmpdir on stream pipeline errors and non-zero zip exit codes', async () => {
        const hydroTmpRoot = path.join(os.tmpdir(), 'hydro');
        await fs.mkdir(hydroTmpRoot, { recursive: true });
        const beforeEntries = new Set(await fs.readdir(hydroTmpRoot));

        // 1) Stream error during testdata download
        const streamErrEnv = loadProblemModelWithStubs({
            get: async () =>
                new Readable({
                    read() {
                        this.destroy(new Error('stream_read_failed'));
                    },
                }),
        });
        const origGetMulti1 = streamErrEnv.ProblemModel.getMulti;
        try {
            streamErrEnv.ProblemModel.getMulti = (() => ({
                toArray: async () => [
                    {
                        docId: 99,
                        pid: 'P1099',
                        owner: 2,
                        title: 'Broken Stream',
                        tag: [],
                        nSubmit: 0,
                        nAccept: 0,
                        content: 'body',
                        data: [{ name: 'bad.in' }],
                        additional_file: [],
                    },
                ],
            })) as unknown as typeof streamErrEnv.ProblemModel.getMulti;

            await assert.rejects(() => streamErrEnv.ProblemModel.export('system'), /stream_read_failed/);
            const afterStreamErr = await fs.readdir(hydroTmpRoot);
            const leakedAfterStream = afterStreamErr.filter((entry) => entry.endsWith('.export') && !beforeEntries.has(entry));
            assert.deepEqual(leakedAfterStream, [], 'tmpdir must not leak after stream failure');
        } finally {
            streamErrEnv.ProblemModel.getMulti = origGetMulti1;
            streamErrEnv.cleanup();
        }

        // 2) Non-zero zip exit code
        const zipErrEnv = loadProblemModelWithStubs({
            get: async () => Readable.from([Buffer.from('ok')]),
        });
        const origGetMulti2 = zipErrEnv.ProblemModel.getMulti;
        const originalSpawn = child.spawn;
        let capturedZipTmpdir = '';
        try {
            zipErrEnv.ProblemModel.getMulti = (() => ({
                toArray: async () => [
                    {
                        docId: 100,
                        pid: 'P1100',
                        owner: 2,
                        title: 'Zip Failure',
                        tag: [],
                        nSubmit: 0,
                        nAccept: 0,
                        content: 'body',
                        data: [{ name: 'ok.in' }],
                        additional_file: [],
                    },
                ],
            })) as unknown as typeof zipErrEnv.ProblemModel.getMulti;

            child.spawn = ((_cmd: string, _args: readonly string[], options?: { cwd?: string }) => {
                capturedZipTmpdir = String(options?.cwd || '');
                const proc = new EventEmitter();
                setImmediate(() => proc.emit('close', 12, null));
                return proc as unknown as child.ChildProcess;
            }) as unknown as typeof child.spawn;

            await assert.rejects(() => zipErrEnv.ProblemModel.export('system'), /Error: Exited with code 12/);
            assert.ok(capturedZipTmpdir.length > 0);
            assert.equal(await fs.pathExists(capturedZipTmpdir), false, 'tmpdir must be removed after non-zero zip exit');
        } finally {
            zipErrEnv.ProblemModel.getMulti = origGetMulti2;
            child.spawn = originalSpawn;
            zipErrEnv.cleanup();
        }
    });
});

describe('Wave 4 Task 2: ExamPreloginService scalar CAS filters in replaceOne', () => {
    class ScalarFilterCollection<T extends { _id: ObjectId }> {
        docs: T[] = [];
        replaceFilters: Array<Record<string, unknown>> = [];
        beforeReplace?: (filter: Record<string, unknown>, target: T) => void;

        async createIndex() {
            return 'ok';
        }

        async findOne(filter: Record<string, unknown>): Promise<T | null> {
            const found = this.docs.find((doc) => mongoMatch(doc, filter));
            return found ? cloneValue(found) : null;
        }

        find(filter: Record<string, unknown>) {
            let rows = this.docs.filter((doc) => mongoMatch(doc, filter)).map((doc) => cloneValue(doc));
            const cursor = {
                sort: (spec: Record<string, 1 | -1>) => {
                    rows = [...rows].sort((left, right) => {
                        for (const [key, direction] of Object.entries(spec)) {
                            const lv = (left as Record<string, unknown>)[key];
                            const rv = (right as Record<string, unknown>)[key];
                            const lc = lv instanceof Date ? lv.toISOString() : lv instanceof ObjectId ? lv.toHexString() : String(lv);
                            const rc = rv instanceof Date ? rv.toISOString() : rv instanceof ObjectId ? rv.toHexString() : String(rv);
                            if (lc === rc) continue;
                            return (lc < rc ? -1 : 1) * direction;
                        }
                        return 0;
                    });
                    return cursor;
                },
                limit: (limit: number) => {
                    rows = rows.slice(0, limit);
                    return cursor;
                },
                toArray: async () => rows,
            };
            return cursor;
        }

        async insertOne(doc: T) {
            if (this.docs.some((item) => item._id.equals(doc._id))) {
                const err = new Error('duplicate key') as Error & { code: number };
                err.code = 11000;
                throw err;
            }
            this.docs.push(cloneValue(doc));
            return { insertedId: doc._id };
        }

        async insertMany(docs: T[]) {
            for (const doc of docs) await this.insertOne(doc);
            return { insertedCount: docs.length };
        }

        async replaceOne(filter: Record<string, unknown>, target: T) {
            this.replaceFilters.push(cloneValue(filter));
            this.beforeReplace?.(filter, target);
            const index = this.docs.findIndex((doc) => mongoMatch(doc, filter));
            if (index < 0) return { matchedCount: 0 };
            this.docs[index] = cloneValue(target);
            return { matchedCount: 1 };
        }

        async deleteMany(filter: Record<string, unknown>) {
            this.docs = this.docs.filter((doc) => !mongoMatch(doc, filter));
            return { deletedCount: 0 };
        }
    }

    function loadPreloginModule() {
        const dbPath = require.resolve('../src/service/db.ts');
        const modelPath = require.resolve('../src/model/exam-prelogin.ts');
        const prevDb = require.cache[dbPath];
        const prevModel = require.cache[modelPath];
        const prevHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown> } }).Hydro = { model: {} };
        require.cache[dbPath] = {
            id: dbPath,
            filename: dbPath,
            loaded: true,
            exports: { __esModule: true, default: { collection: () => new ScalarFilterCollection() } },
        } as NodeModule;
        delete require.cache[modelPath];
        const mod = require(modelPath) as typeof import('../src/model/exam-prelogin');
        if (prevDb) require.cache[dbPath] = prevDb;
        else delete require.cache[dbPath];
        if (prevModel) require.cache[modelPath] = prevModel;
        else delete require.cache[modelPath];
        (global as unknown as { Hydro?: unknown }).Hydro = prevHydro;
        return mod;
    }

    function buildSetup(mod: typeof import('../src/model/exam-prelogin')) {
        const eventId = new ObjectId('66f100000000000000000001');
        const assignmentId = new ObjectId('66f100000000000000000002');
        const clock = { now: new Date('2026-09-01T01:00:00.000Z') };
        const batches = new ScalarFilterCollection<ExamPreloginBatchDoc>();
        const tickets = new ScalarFilterCollection<ExamPreloginTicketDoc>();
        let nextProjection: ExamPreloginProjection | null = null;
        const service = new mod.ExamPreloginService(batches, tickets, {
            now: () => new Date(clock.now),
            ticketKey: 'ab'.repeat(32),
            dispatch: async (payload) => ({
                requestId: payload.requestId,
                batchId: payload.batchId,
                dispatchStatus: 'dispatching',
                projectionRevision: 1,
                summary: { sent: payload.items.length },
                items: payload.items.map((item, idx) => ({
                    ticketId: item.ticketId,
                    endpointId: item.endpointId,
                    commandId: `cmd-${idx + 1}`,
                    status: 'sent',
                    stage: 'dispatch',
                    failureReason: null,
                })),
            }),
            retry: async () => nextProjection!,
        });
        const preparation: ExamPreloginPreparation = mod.createExamPreloginPreparation({
            schemaVersion: 1,
            domainId: 'system',
            eventId,
            eventRevision: 1,
            assignment: { assignmentId, revision: 1, fingerprint: 'a'.repeat(64) },
            publicationRevision: 1,
            workspace: { kind: 'contest', contestId: '66f100000000000000000099', path: '/exam-mode/66f100000000000000000099' },
            items: [
                {
                    uid: 101,
                    studentRecordId: new ObjectId('66f100000000000000000011'),
                    sourceSeatId: 'S1',
                    bindingId: new ObjectId('66f100000000000000000021'),
                    bindingRevision: 1,
                    endpointId: 'ep-scalar-1',
                    ready: true,
                    diagnostics: [],
                    endpoint: {
                        online: true,
                        serviceVersion: '1.0.0',
                        protocolVersion: 1,
                        capabilities: [{ name: 'prelogin', version: 1, commands: ['exam_prelogin'] }],
                        activeSessionId: null,
                    },
                },
                {
                    uid: 102,
                    studentRecordId: new ObjectId('66f100000000000000000012'),
                    sourceSeatId: 'S2',
                    bindingId: new ObjectId('66f100000000000000000022'),
                    bindingRevision: 1,
                    endpointId: 'ep-scalar-2',
                    ready: true,
                    diagnostics: [],
                    endpoint: {
                        online: true,
                        serviceVersion: '1.0.0',
                        protocolVersion: 1,
                        capabilities: [{ name: 'prelogin', version: 1, commands: ['exam_prelogin'] }],
                        activeSessionId: null,
                    },
                },
            ],
            hardErrorCount: 0,
            warningCount: 0,
        });
        const workflow: ExamPreloginWorkflowBinding = {
            fingerprint: 'f'.repeat(64),
            executionRevision: 3,
            policy: { id: new ObjectId('66f100000000000000000031'), revision: 1, fingerprint: 'b'.repeat(64) },
            target: { id: new ObjectId('66f100000000000000000032'), revision: 1, fingerprint: 'c'.repeat(64) },
            targetCount: 2,
            startAt: new Date('2026-09-01T00:30:00.000Z'),
            hardEndAt: new Date('2026-09-01T03:00:00.000Z'),
        };
        return { eventId, clock, batches, tickets, service, preparation, workflow, setNextProjection: (p: ExamPreloginProjection) => { nextProjection = p; } };
    }

    it('sends strictly scalar CAS filters on all batch and ticket replaceOne calls without nested docs', async () => {
        const mod = loadPreloginModule();
        const { eventId, clock, batches, tickets, service, preparation, workflow, setNextProjection } = buildSetup(mod);

        // 1) confirm -> dispatchAndFinalize (batch replaceOne)
        const confirmed = await service.confirm({ preparation, workflow, requestId: 'req_scalar_1', actorUid: 7 });
        assert.equal(batches.replaceFilters.length, 1);

        // 2) redeem -> ticket replaceOne
        const firstTicketId = confirmed.batch.ticketIds[0];
        const material = await service.materialize({ batchId: confirmed.batch._id, ticketId: firstTicketId, endpointId: 'ep-scalar-1' });
        await service.redeem({
            ticket: material.ticket,
            batchId: confirmed.batch._id,
            endpointId: 'ep-scalar-1',
            requestId: 'redeem_scalar_1',
            validateCurrent: async () => undefined,
        });
        assert.equal(tickets.replaceFilters.length, 1);

        // 3) applyProjection -> batch replaceOne (mark second ticket expired)
        const secondTicketId = confirmed.batch.ticketIds[1];
        const proj2: ExamPreloginProjection = {
            ...confirmed.projection,
            projectionRevision: 2,
            summary: { applied: 1, expired: 1 },
            items: [
                { ...confirmed.projection.items[0], status: 'applied', stage: 'page_ready' },
                { ...confirmed.projection.items[1], status: 'expired', stage: 'dispatch', failureReason: 'command_expired' },
            ],
        };
        await service.applyProjection('system', eventId, confirmed.batch._id, proj2);
        assert.equal(batches.replaceFilters.length, 2);

        // 4) retry expired ticket -> renewExpiredTicket (ticket replaceOne) + applyProjection (batch replaceOne)
        clock.now = new Date(tickets.docs[1].expiresAt.getTime() + 1000);
        setNextProjection({
            ...proj2,
            projectionRevision: 3,
            summary: { applied: 1, sent: 1 },
            items: [
                proj2.items[0],
                { ...proj2.items[1], commandId: 'cmd-retry-2', status: 'sent', stage: 'dispatch', failureReason: null },
            ],
        });
        await service.retry({
            domainId: 'system',
            eventId,
            batchId: confirmed.batch._id,
            expectedProjectionRevision: 2,
            requestId: 'retry_scalar_1',
            actorUid: 7,
            ticketIds: [secondTicketId],
            validateCurrent: async () => ({ [secondTicketId.toHexString()]: null }),
        });

        assert.equal(batches.replaceFilters.length, 3);
        assert.equal(tickets.replaceFilters.length, 2);

        for (const filter of batches.replaceFilters) {
            assert.deepEqual(Object.keys(filter).sort(), ['_id', 'domainId', 'eventId', 'fingerprint', 'revision', 'state', 'updatedAt']);
            assert.equal('ticketIds' in filter, false);
            assert.equal('projection' in filter, false);
            assert.equal('workflow' in filter, false);
            assert.equal('assignment' in filter, false);
            for (const value of Object.values(filter)) {
                assert.equal(isScalarFilterValue(value), true, 'batch CAS filter values must all be scalar');
            }
        }
        for (const filter of tickets.replaceFilters) {
            assert.deepEqual(Object.keys(filter).sort(), [
                '_id',
                'batchId',
                'domainId',
                'eventId',
                'expiresAt',
                'fingerprint',
                'issuedAt',
                'nonce',
                'redeemedAt',
                'redemptionRequestId',
                'state',
                'ticketDigest',
            ]);
            assert.equal('assignment' in filter, false);
            assert.equal('workspace' in filter, false);
            for (const value of Object.values(filter)) {
                assert.equal(isScalarFilterValue(value), true, 'ticket CAS filter values must all be scalar');
            }
        }
    });

    it('detects concurrent scalar CAS mismatches on batch and ticket updates', async () => {
        const mod = loadPreloginModule();
        const { eventId, clock, batches, tickets, service, preparation, workflow } = buildSetup(mod);
        const confirmed = await service.confirm({ preparation, workflow, requestId: 'req_cas_race_1', actorUid: 7 });

        // First compute a valid concurrent winner at projectionRevision=3, then roll back DB to revision 2
        // and inject the concurrent winner right before applyProjection(rev=2)'s scalar CAS replaceOne runs.
        const initialBatchSnapshot = cloneValue(batches.docs[0]);
        const concurrentApplied = await service.applyProjection('system', eventId, confirmed.batch._id, {
            ...confirmed.projection,
            projectionRevision: 3,
        });
        const concurrentWinner = cloneValue(concurrentApplied.batch);
        batches.docs[0] = initialBatchSnapshot;

        batches.beforeReplace = () => {
            batches.docs[0] = cloneValue(concurrentWinner);
            batches.beforeReplace = undefined;
        };

        await assert.rejects(
            () =>
                service.applyProjection('system', eventId, confirmed.batch._id, {
                    ...confirmed.projection,
                    projectionRevision: 2,
                }),
            (error: unknown) => error instanceof mod.ExamPreloginError && error.reason === 'batch_cas_conflict',
        );

        // Concurrent ticket mutation changes nonce/state before redeem replaceOne executes
        const ticketId = confirmed.batch.ticketIds[0];
        const material = await service.materialize({ batchId: confirmed.batch._id, ticketId, endpointId: 'ep-scalar-1' });
        tickets.beforeReplace = () => {
            // Simulate concurrent winner deleting or mutating the ticket before CAS replaceOne runs
            tickets.docs = tickets.docs.filter((doc) => !doc._id.equals(ticketId));
            tickets.beforeReplace = undefined;
        };
        clock.now = new Date(clock.now.getTime() + 1000);
        await assert.rejects(
            () =>
                service.redeem({
                    ticket: material.ticket,
                    batchId: confirmed.batch._id,
                    endpointId: 'ep-scalar-1',
                    requestId: 'redeem_race_1',
                    validateCurrent: async () => undefined,
                }),
            (error: unknown) => error instanceof mod.ExamPreloginError && error.reason === 'ticket_cas_conflict',
        );
    });
});

describe('Wave 4 Task 3: exam-network-execution resolveConfig single-read and error preservation', () => {
    const schoolId = new ObjectId('66f200000000000000000001');
    const eventId = new ObjectId('66f200000000000000000002');
    const policyId = new ObjectId('66f200000000000000000003');
    const targetId = new ObjectId('66f200000000000000000004');
    const policyFp = 'a'.repeat(64);
    const targetFp = 'b'.repeat(64);

    function loadResolveConfig(overrides: {
        configDoc?: Record<string, unknown> | null;
        loadPolicy?: () => Promise<unknown>;
        loadTarget?: () => Promise<unknown>;
        assignmentDoc?: Record<string, unknown> | null;
    } = {}) {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown>; service: Record<string, unknown>; lib: Record<string, unknown>; ui: Record<string, unknown> } }).Hydro = {
            model: {},
            service: {},
            lib: {},
            ui: {},
        };

        const counts = {
            configFindOne: 0,
            policyCollFindOne: 0,
            targetCollFindOne: 0,
            loadPolicy: 0,
            loadTarget: 0,
        };
        const targetFindOptions: Array<Record<string, unknown> | undefined> = [];

        const handlerPath = require.resolve('../src/handler/exam-network-execution.ts');
        const savedHandler = require.cache[handlerPath];
        delete require.cache[handlerPath];

        class StubConfigError extends Error {
            constructor(readonly reason: string) {
                super(reason);
            }
        }
        class StubExecutionError extends Error {
            constructor(readonly reason: string) {
                super(reason);
            }
        }

        const defaultConfig = {
            revision: 5,
            policy: { id: policyId, revision: 2, fingerprint: policyFp },
            target: { id: targetId, revision: 3, fingerprint: targetFp },
        };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') {
                return {
                    Context: class {},
                    Handler: class {},
                    OplogModel: { log: async () => new ObjectId() },
                    param: () => () => undefined,
                    PermissionError: class extends Error {},
                    Types: { ObjectId: {}, Range: () => ({}) },
                    ValidationError: class extends Error {},
                };
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === '../model/exam-network-config') {
                return {
                    __esModule: true,
                    ExamNetworkConfigError: StubConfigError,
                    examEventNetworkConfigColl: {
                        findOne: async () => {
                            counts.configFindOne += 1;
                            return overrides.configDoc === undefined ? defaultConfig : overrides.configDoc;
                        },
                    },
                    examPolicyTemplateColl: {
                        findOne: async () => {
                            counts.policyCollFindOne += 1;
                            return { _id: policyId, schoolId, revisions: [] };
                        },
                    },
                    examTargetAssignmentColl: {
                        findOne: async (_filter: unknown, opts?: Record<string, unknown>) => {
                            counts.targetCollFindOne += 1;
                            targetFindOptions.push(opts);
                            return overrides.assignmentDoc === undefined
                                ? { _id: targetId, schoolId, revisions: [{ revision: 3, endpointIds: [] }] }
                                : overrides.assignmentDoc;
                        },
                    },
                    loadExamPolicyRevisionByFrozenRef: async () => {
                        counts.loadPolicy += 1;
                        if (overrides.loadPolicy) return overrides.loadPolicy();
                        return { revision: 2, policy: { hosts: ['oj.local'], ips: [], ports: [443] }, fingerprint: policyFp };
                    },
                    loadExamTargetRevisionByFrozenRef: async () => {
                        counts.loadTarget += 1;
                        if (overrides.loadTarget) return overrides.loadTarget();
                        return { revision: 3, endpointIds: ['ep-1'], targetCount: 1, targetFingerprint: targetFp };
                    },
                    registerExamNetworkControlPlaneResolver: () => () => undefined,
                    registerExamTargetResolver: () => () => undefined,
                    requireExamNetworkControlPlaneResolver: () => async () => ({}),
                };
            }
            if (request === '../model/exam-network-execution') {
                return {
                    __esModule: true,
                    ExamNetworkExecutionError: StubExecutionError,
                    examNetworkExecutionAuditRef: () => 'audit',
                    examNetworkExecutionService: {},
                    isRetryableExamNetworkProjectionItem: () => false,
                };
            }
            if (
                [
                    '../lib/classsignin-classroom-migration',
                    '../lib/exam-teacher-http-error',
                    '../model/builtin',
                    '../lib/exam-network-resolver',
                    '../model/exam-event-access',
                    '../model/exam-event',
                    '../model/exam-event-boundary',
                    '../model/exam-network-audit',
                    '../model/exam-network-policy',
                    '../service/vigil-bridge',
                ].includes(request)
            ) {
                return { __esModule: true, PERM: {}, ExamNetworkPolicyError: class extends Error {} };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const mod = require(handlerPath) as typeof import('../src/handler/exam-network-execution');
            return {
                resolveConfig: mod.resolveConfig,
                StubConfigError,
                StubExecutionError,
                counts,
                targetFindOptions,
                cleanup: () => {
                    if (savedHandler) require.cache[handlerPath] = savedHandler;
                    else delete require.cache[handlerPath];
                    (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
                },
            };
        } finally {
            Module._load = originalLoad;
        }
    }

    it('loads policy and target revisions in a single pass with zero redundant collection pre-reads', async () => {
        const env = loadResolveConfig();
        try {
            const resolved = await env.resolveConfig('system', eventId, schoolId);
            assert.equal(resolved.configRevision, 5);
            assert.equal(resolved.policy.revision, 2);
            assert.equal(resolved.target.revision, 3);
            assert.equal(env.counts.configFindOne, 1);
            assert.equal(env.counts.loadPolicy, 1);
            assert.equal(env.counts.loadTarget, 1);
            assert.equal(env.counts.policyCollFindOne, 0, 'must not duplicate-read examPolicyTemplateColl');
            assert.equal(env.counts.targetCollFindOne, 0, 'must not duplicate-read examTargetAssignmentColl');
        } finally {
            env.cleanup();
        }
    });

    it('preserves every fail-closed error reason and deterministic policy-before-target precedence', async () => {
        // 1) network_configuration_incomplete
        const incomplete = loadResolveConfig({ configDoc: null });
        try {
            await assert.rejects(
                () => incomplete.resolveConfig('system', eventId, schoolId),
                (err: unknown) => err instanceof incomplete.StubExecutionError && err.reason === 'network_configuration_incomplete',
            );
        } finally {
            incomplete.cleanup();
        }

        // 2) policy_revision_not_found
        let CfgErrCls!: new (reason: string) => Error;
        const missingPolicy = loadResolveConfig({
            loadPolicy: async () => {
                throw new CfgErrCls('policy_revision_not_found');
            },
        });
        CfgErrCls = missingPolicy.StubConfigError;
        try {
            await assert.rejects(
                () => missingPolicy.resolveConfig('system', eventId, schoolId),
                (err: unknown) => err instanceof missingPolicy.StubExecutionError && err.reason === 'policy_revision_not_found',
            );
            assert.equal(missingPolicy.counts.policyCollFindOne, 0);
            assert.equal(missingPolicy.counts.targetCollFindOne, 0);
        } finally {
            missingPolicy.cleanup();
        }

        // 3) target_revision_not_found
        const missingTarget = loadResolveConfig({
            loadTarget: async () => {
                throw new CfgErrCls('target_revision_not_found');
            },
        });
        CfgErrCls = missingTarget.StubConfigError;
        try {
            await assert.rejects(
                () => missingTarget.resolveConfig('system', eventId, schoolId),
                (err: unknown) => err instanceof missingTarget.StubExecutionError && err.reason === 'target_revision_not_found',
            );
            assert.equal(missingTarget.counts.targetCollFindOne, 0);
        } finally {
            missingTarget.cleanup();
        }

        // 4) Both policy & target fail (target fails faster) -> policy_revision_not_found wins deterministically
        const bothFail = loadResolveConfig({
            loadPolicy: async () => {
                await new Promise((resolve) => setTimeout(resolve, 15));
                throw new CfgErrCls('policy_revision_not_found');
            },
            loadTarget: async () => {
                throw new CfgErrCls('target_revision_not_found');
            },
        });
        CfgErrCls = bothFail.StubConfigError;
        try {
            await assert.rejects(
                () => bothFail.resolveConfig('system', eventId, schoolId),
                (err: unknown) => err instanceof bothFail.StubExecutionError && err.reason === 'policy_revision_not_found',
            );
        } finally {
            bothFail.cleanup();
        }

        // 5) target_revision_invalid with empty endpointIds -> empty_target (projected lookup)
        const emptyTarget = loadResolveConfig({
            loadTarget: async () => {
                throw new CfgErrCls('target_revision_invalid');
            },
            assignmentDoc: { _id: targetId, schoolId, revisions: [{ revision: 3, endpointIds: [] }] },
        });
        CfgErrCls = emptyTarget.StubConfigError;
        try {
            await assert.rejects(
                () => emptyTarget.resolveConfig('system', eventId, schoolId),
                (err: unknown) => err instanceof emptyTarget.StubExecutionError && err.reason === 'empty_target',
            );
            assert.equal(emptyTarget.counts.targetCollFindOne, 1);
            assert.deepEqual(emptyTarget.targetFindOptions[0], { projection: { revisions: 1 } });
        } finally {
            emptyTarget.cleanup();
        }

        // 6) target_revision_invalid with non-empty corrupt endpoints -> target_revision_invalid
        const invalidTarget = loadResolveConfig({
            loadTarget: async () => {
                throw new CfgErrCls('target_revision_invalid');
            },
            assignmentDoc: { _id: targetId, schoolId, revisions: [{ revision: 3, endpointIds: ['ep-1', 'ep-1'] }] },
        });
        CfgErrCls = invalidTarget.StubConfigError;
        try {
            await assert.rejects(
                () => invalidTarget.resolveConfig('system', eventId, schoolId),
                (err: unknown) => err instanceof invalidTarget.StubExecutionError && err.reason === 'target_revision_invalid',
            );
        } finally {
            invalidTarget.cleanup();
        }

        // 7) target_revision_invalid when assignment disappeared concurrently -> target_revision_not_found
        const vanishedTarget = loadResolveConfig({
            loadTarget: async () => {
                throw new CfgErrCls('target_revision_invalid');
            },
            assignmentDoc: null,
        });
        CfgErrCls = vanishedTarget.StubConfigError;
        try {
            await assert.rejects(
                () => vanishedTarget.resolveConfig('system', eventId, schoolId),
                (err: unknown) => err instanceof vanishedTarget.StubExecutionError && err.reason === 'target_revision_not_found',
            );
        } finally {
            vanishedTarget.cleanup();
        }
    });
});

describe('Wave 4 Task 4: endpoint-seat-binding resolveProductionActivityReferences projections', () => {
    function makeProjectingCollection<T extends Record<string, unknown>>(docs: T[]) {
        const projections: Array<Record<string, 0 | 1> | null> = [];
        return {
            projections,
            find(filter: Record<string, unknown>) {
                let activeProjection: Record<string, 0 | 1> | null = null;
                const cursor = {
                    project(spec: Record<string, 0 | 1>) {
                        activeProjection = spec;
                        return cursor;
                    },
                    toArray: async () => {
                        projections.push(activeProjection);
                        const matched = docs.filter((doc) => mongoMatch(doc, filter));
                        return activeProjection ? matched.map((doc) => applyMongoProjection(doc, activeProjection!)) : matched.map(cloneValue);
                    },
                };
                return cursor;
            },
        };
    }

    function loadBindingModule(collections: {
        configs: ReturnType<typeof makeProjectingCollection>;
        executions: ReturnType<typeof makeProjectingCollection>;
        assignments: ReturnType<typeof makeProjectingCollection>;
        events: ReturnType<typeof makeProjectingCollection>;
    }) {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown> } }).Hydro = { model: {} };
        const bindingPath = require.resolve('../src/model/endpoint-seat-binding.ts');
        const savedBinding = require.cache[bindingPath];
        delete require.cache[bindingPath];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === './exam-classroom') {
                return { __esModule: true, ExamClassroomService: class {}, examClassroomService: {} };
            }
            if (request === './endpoint-enrollment') {
                return {
                    __esModule: true,
                    endpointEnrollmentBatchColl: {},
                    endpointIdForMachineFingerprint: () => '',
                    endpointRegistrationColl: {},
                };
            }
            if (request === './exam-event') {
                return { __esModule: true, examEventColl: collections.events };
            }
            if (request === './exam-network-config') {
                return {
                    __esModule: true,
                    examEventNetworkConfigColl: collections.configs,
                    examTargetAssignmentColl: collections.assignments,
                };
            }
            if (request === './exam-network-execution') {
                return { __esModule: true, examNetworkExecutionColl: collections.executions };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const mod = require(bindingPath) as typeof import('../src/model/endpoint-seat-binding');
            return {
                resolveProductionActivityReferences: mod.resolveProductionActivityReferences,
                EndpointSeatBindingError: mod.EndpointSeatBindingError,
                cleanup: () => {
                    if (savedBinding) require.cache[bindingPath] = savedBinding;
                    else delete require.cache[bindingPath];
                    (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
                },
            };
        } finally {
            Module._load = originalLoad;
        }
    }

    it('applies tight .project(...) specs to all 4 collections while preserving complete reference facts', async () => {
        const schoolId = new ObjectId('66f300000000000000000001');
        const activeEventId = new ObjectId('66f300000000000000000011');
        const futureEventId = new ObjectId('66f300000000000000000012');
        const archivedEventId = new ObjectId('66f300000000000000000013');
        const activeTargetId = new ObjectId('66f300000000000000000021');
        const futureTargetId = new ObjectId('66f300000000000000000022');
        const archivedTargetId = new ObjectId('66f300000000000000000023');
        const now = new Date('2026-09-10T10:00:00.000Z');
        const fp1 = '1'.repeat(64);
        const fp2 = '2'.repeat(64);
        const fp3 = '3'.repeat(64);

        const configs = makeProjectingCollection([
            {
                _id: new ObjectId(),
                domainId: 'system',
                eventId: activeEventId,
                revision: 4,
                auditRef: 'bloated-audit-ref',
                policy: { id: new ObjectId(), revision: 1, fingerprint: 'f'.repeat(64) },
                target: { id: activeTargetId, revision: 2, fingerprint: fp1 },
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: new ObjectId(),
                domainId: 'system',
                eventId: archivedEventId,
                target: { id: archivedTargetId, revision: 1, fingerprint: fp3 },
            },
        ]);

        const executions = makeProjectingCollection([
            {
                _id: new ObjectId(),
                domainId: 'system',
                eventId: futureEventId,
                schoolId,
                targetRef: { id: futureTargetId, revision: 1, fingerprint: fp2 },
                policyRef: { id: new ObjectId(), revision: 1, fingerprint: 'e'.repeat(64) },
                projection: { items: Array.from({ length: 500 }, (_, i) => ({ endpointId: `ep-${i}`, status: 'applied' })) },
                operation: { kind: 'apply', requestId: 'huge' },
            },
        ]);

        const assignments = makeProjectingCollection([
            {
                _id: activeTargetId,
                domainId: 'system',
                eventId: activeEventId,
                schoolId,
                draft: { sources: [{ kind: 'classroom', ids: ['room-1'] }] },
                revisions: [
                    {
                        revision: 2,
                        targetFingerprint: fp1,
                        endpointIds: ['ep-1', 'ep-other'],
                        sources: [{ kind: 'classroom', ids: ['room-1'] }],
                        sourceFingerprint: '9'.repeat(64),
                        targetCount: 2,
                        publishedAt: now,
                        publishedBy: 2,
                    },
                ],
            },
            {
                _id: futureTargetId,
                domainId: 'system',
                eventId: futureEventId,
                schoolId,
                revisions: [
                    {
                        revision: 1,
                        targetFingerprint: fp2,
                        endpointIds: ['ep-1', 'ep-2'],
                        sources: [{ kind: 'endpoint', ids: ['ep-1', 'ep-2'] }],
                        targetCount: 2,
                    },
                ],
            },
            {
                _id: archivedTargetId,
                domainId: 'system',
                eventId: archivedEventId,
                schoolId,
                revisions: [{ revision: 1, targetFingerprint: fp3, endpointIds: ['ep-1'] }],
            },
        ]);

        const events = makeProjectingCollection([
            {
                _id: activeEventId,
                domainId: 'system',
                schoolId,
                title: 'Active Exam',
                lifecycle: 'scheduled',
                startAt: new Date('2026-09-10T09:00:00.000Z'),
                endAt: new Date('2026-09-10T12:00:00.000Z'),
                collaboratorUids: [1, 2, 3],
                auditRef: 'event-audit',
            },
            {
                _id: futureEventId,
                domainId: 'system',
                schoolId,
                title: 'Future Exam',
                lifecycle: 'scheduled',
                startAt: new Date('2026-09-10T11:00:00.000Z'),
                endAt: new Date('2026-09-10T13:00:00.000Z'),
                collaboratorUids: [4, 5],
            },
            {
                _id: archivedEventId,
                domainId: 'system',
                schoolId,
                title: 'Archived Exam',
                lifecycle: 'archived',
                startAt: new Date('2026-09-10T09:00:00.000Z'),
                endAt: new Date('2026-09-10T12:00:00.000Z'),
            },
        ]);

        const env = loadBindingModule({ configs, executions, assignments, events });
        try {
            const facts = await env.resolveProductionActivityReferences('system', ['ep-1', 'ep-2'], schoolId, now);

            // Assert exact tight projections on all 4 collections
            assert.deepEqual(configs.projections, [{ _id: 0, eventId: 1, target: 1 }]);
            assert.deepEqual(executions.projections, [{ _id: 0, eventId: 1, schoolId: 1, targetRef: 1 }]);
            assert.deepEqual(assignments.projections, [
                {
                    _id: 1,
                    eventId: 1,
                    schoolId: 1,
                    'revisions.revision': 1,
                    'revisions.targetFingerprint': 1,
                    'revisions.endpointIds': 1,
                },
            ]);
            assert.deepEqual(events.projections, [
                {
                    _id: 1,
                    schoolId: 1,
                    lifecycle: 1,
                    title: 1,
                    startAt: 1,
                    endAt: 1,
                },
            ]);

            // Verify every returned EndpointSeatReferenceFact is complete and accurate
            assert.equal(facts.length, 3);
            assert.deepEqual(facts[0], {
                kind: 'network-config',
                domainId: 'system',
                endpointId: 'ep-1',
                eventId: activeEventId,
                eventTitle: 'Active Exam',
                eventState: 'active',
                startAt: new Date('2026-09-10T09:00:00.000Z'),
                endAt: new Date('2026-09-10T12:00:00.000Z'),
                targetId: activeTargetId,
                targetRevision: 2,
                targetFingerprint: fp1,
            });
            assert.deepEqual(
                facts.slice(1).map((fact) => ({
                    kind: fact.kind,
                    endpointId: fact.endpointId,
                    eventTitle: fact.eventTitle,
                    eventState: fact.eventState,
                    targetRevision: fact.targetRevision,
                    targetFingerprint: fact.targetFingerprint,
                })),
                [
                    {
                        kind: 'network-execution',
                        endpointId: 'ep-1',
                        eventTitle: 'Future Exam',
                        eventState: 'future',
                        targetRevision: 1,
                        targetFingerprint: fp2,
                    },
                    {
                        kind: 'network-execution',
                        endpointId: 'ep-2',
                        eventTitle: 'Future Exam',
                        eventState: 'future',
                        targetRevision: 1,
                        targetFingerprint: fp2,
                    },
                ],
            );
        } finally {
            env.cleanup();
        }
    });

    it('fails closed with reference_state_invalid on schoolId mismatch under projected documents', async () => {
        const schoolA = new ObjectId('66f300000000000000000101');
        const schoolB = new ObjectId('66f300000000000000000102');
        const eventId = new ObjectId('66f300000000000000000111');
        const targetId = new ObjectId('66f300000000000000000121');
        const now = new Date('2026-09-10T10:00:00.000Z');
        const fp = 'a'.repeat(64);

        const env = loadBindingModule({
            configs: makeProjectingCollection([]),
            executions: makeProjectingCollection([
                { domainId: 'system', eventId, schoolId: schoolB, targetRef: { id: targetId, revision: 1, fingerprint: fp } },
            ]),
            assignments: makeProjectingCollection([
                { _id: targetId, domainId: 'system', eventId, schoolId: schoolA, revisions: [{ revision: 1, targetFingerprint: fp, endpointIds: ['ep-1'] }] },
            ]),
            events: makeProjectingCollection([
                {
                    _id: eventId,
                    domainId: 'system',
                    schoolId: schoolA,
                    title: 'Mismatch Exam',
                    lifecycle: 'scheduled',
                    startAt: new Date('2026-09-10T09:00:00.000Z'),
                    endAt: new Date('2026-09-10T12:00:00.000Z'),
                },
            ]),
        });
        try {
            await assert.rejects(
                () => env.resolveProductionActivityReferences('system', ['ep-1'], schoolA, now),
                (error: unknown) => error instanceof env.EndpointSeatBindingError && error.reason === 'reference_state_invalid',
            );
        } finally {
            env.cleanup();
        }
    });
});
