import { expect } from 'chai';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';

const Module = require('node:module');
const schedulePath = require.resolve('../src/model/schedule.ts');
const workerPath = require.resolve('../src/service/worker.ts');
const originalLoad = Module._load;

interface StoredSchedule {
    _id: ObjectId;
    type: string;
    subType?: string;
    operation?: string | string[];
    executeAfter: Date;
    interval?: unknown;
    [key: string]: unknown;
}

const PRETEST_ID = new ObjectId('000000000000000000000000');
const GENERATE_ID = new ObjectId('000000000000000000000001');

let docs: StoredSchedule[] = [];
let deleteCallCount = 0;
let insertCallCount = 0;
let updateCallCount = 0;
let beforePeriodicCasHook: ((filter: Record<string, any>) => void) | null = null;
let domainIdsList: string[] = [];
const distinctCalls: string[] = [];
const recordDeleteCalls: Array<Record<string, unknown>> = [];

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
        const actual = doc[key];
        if (expected instanceof Date) {
            if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) return false;
            continue;
        }
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
            continue;
        }
        if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
            if ('$exists' in expected) {
                const exists = actual !== undefined;
                if (exists !== expected.$exists) return false;
            }
            if ('$ne' in expected) {
                if (actual === expected.$ne) return false;
            }
            if ('$lt' in expected) {
                const target = expected.$lt instanceof Date ? expected.$lt.getTime() : expected.$lt;
                const val = actual instanceof Date ? actual.getTime() : actual;
                if (typeof val !== 'number' || !(val < target)) return false;
            }
            if ('$in' in expected && Array.isArray(expected.$in)) {
                if (Array.isArray(actual)) {
                    if (!actual.some((entry) => expected.$in.includes(entry))) return false;
                } else if (!expected.$in.includes(actual)) {
                    return false;
                }
            }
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

function sortedMatches(filter: Record<string, any>, sort?: Record<string, number>): StoredSchedule[] {
    const matched = docs.filter((doc) => matchesFilter(doc, filter));
    if (sort?.executeAfter) {
        const dir = sort.executeAfter;
        matched.sort((a, b) => (a.executeAfter.getTime() - b.executeAfter.getTime()) * dir);
    }
    return matched;
}

const scheduleCollStub = {
    async findOne(filter: Record<string, any>, options?: { sort?: Record<string, number> }) {
        const found = sortedMatches(filter, options?.sort)[0];
        return found ? { ...found, executeAfter: new Date(found.executeAfter.getTime()) } : null;
    },
    async findOneAndUpdate(
        filter: Record<string, any>,
        update: { $set?: Record<string, any> },
        options?: { returnDocument?: 'before' | 'after'; sort?: Record<string, number> },
    ) {
        updateCallCount += 1;
        if (beforePeriodicCasHook && filter._id && filter.executeAfter instanceof Date) {
            beforePeriodicCasHook(filter);
        }
        const found = sortedMatches(filter, options?.sort)[0];
        if (!found) return null;
        const before = { ...found, executeAfter: new Date(found.executeAfter.getTime()) };
        Object.assign(found, update.$set || {});
        return options?.returnDocument === 'before'
            ? before
            : { ...found, executeAfter: new Date(found.executeAfter.getTime()) };
    },
    async findOneAndDelete(filter: Record<string, any>, options?: { sort?: Record<string, number> }) {
        deleteCallCount += 1;
        const found = sortedMatches(filter, options?.sort)[0];
        if (!found) return null;
        docs = docs.filter((d) => !d._id.equals(found._id));
        return { ...found, executeAfter: new Date(found.executeAfter.getTime()) };
    },
    async insertOne(doc: StoredSchedule) {
        insertCallCount += 1;
        docs.push(doc);
        return { insertedId: doc._id };
    },
    async countDocuments(filter: Record<string, any>) {
        return docs.filter((d) => matchesFilter(d, filter)).length;
    },
    async deleteMany() {
        return { deletedCount: 0 };
    },
};

const domainModelStub = {
    coll: {
        async distinct(field: string) {
            distinctCalls.push(field);
            return [...domainIdsList];
        },
    },
};

const recordModelStub = {
    RECORD_PRETEST: PRETEST_ID,
    RECORD_GENERATE: GENERATE_ID,
    coll: {
        async deleteMany(filter: Record<string, unknown>) {
            recordDeleteCalls.push(filter);
            return { deletedCount: 0 };
        },
    },
};

class ServiceStub {
    ctx: any;
    constructor(ctx: any) {
        this.ctx = ctx;
    }
}

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === schedulePath) {
        if (request === '../service/db') {
            return {
                __esModule: true,
                default: { collection: () => scheduleCollStub, ensureIndexes: async () => undefined },
            };
        }
        if (request === './domain') return { __esModule: true, default: domainModelStub };
        if (request === './record') return { __esModule: true, default: recordModelStub };
        if (request === '../service/worker') return {};
    }
    if (parent?.filename === workerPath) {
        if (request === '../context') return { Context: class {}, Service: ServiceStub };
        if (request === './db') return { __esModule: true, default: { collection: () => scheduleCollStub } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let ScheduleModel: typeof import('../src/model/schedule').default;
let computeNextPeriodicExecuteAfter: typeof import('../src/model/schedule').computeNextPeriodicExecuteAfter;
let applySchedule: typeof import('../src/model/schedule').apply;
let WorkerService: typeof import('../src/service/worker').default;

try {
    (global as any).Hydro ||= { model: {}, ui: {}, module: {}, script: {}, locale: {} };
    (global as any).Hydro.model ||= {};
    (global as any).Hydro.script ||= {};
    delete require.cache[schedulePath];
    delete require.cache[workerPath];
    const scheduleMod = require(schedulePath);
    ScheduleModel = scheduleMod.default;
    computeNextPeriodicExecuteAfter = scheduleMod.computeNextPeriodicExecuteAfter;
    applySchedule = scheduleMod.apply;
    WorkerService = require(workerPath).default;
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    docs = [];
    deleteCallCount = 0;
    insertCallCount = 0;
    updateCallCount = 0;
    beforePeriodicCasHook = null;
    domainIdsList = [];
    distinctCalls.length = 0;
    recordDeleteCalls.length = 0;
});

function withUnsetCi<T>(fn: () => Promise<T>): Promise<T> {
    const saved = process.env.CI;
    delete process.env.CI;
    return fn().finally(() => {
        if (saved === undefined) delete process.env.CI;
        else process.env.CI = saved;
    });
}

describe('PERF-154 & ARCH-065 schedule claiming and task.daily per-domain cleanup', () => {
    it('computes the next future aligned tick without catch-up storm and fails fast on invalid intervals', () => {
        const base = new Date('2026-01-01T03:00:00.000Z');
        // On-time daily run
        const onTimeNow = new Date('2026-01-01T03:00:05.000Z');
        expect(computeNextPeriodicExecuteAfter(base, [1, 'day'], onTimeNow).toISOString()).to.equal('2026-01-02T03:00:00.000Z');

        // Overdue 7 days + 7 hours -> advances directly to next future aligned 03:00 tick (Jan 9 03:00)
        const overdueNow = new Date('2026-01-08T10:00:00.000Z');
        const nextDaily = computeNextPeriodicExecuteAfter(base, [1, 'day'], overdueNow);
        expect(nextDaily.getTime()).to.be.greaterThan(overdueNow.getTime());
        expect(nextDaily.getUTCHours()).to.equal(base.getUTCHours());
        expect(nextDaily.getUTCMinutes()).to.equal(0);
        expect(nextDaily.toISOString()).to.equal('2026-01-09T03:00:00.000Z');

        // Exact boundary advances strictly past now
        const exactBoundary = new Date('2026-01-08T03:00:00.000Z');
        expect(computeNextPeriodicExecuteAfter(base, [1, 'day'], exactBoundary).toISOString()).to.equal('2026-01-09T03:00:00.000Z');

        // Extreme 10-year overdue 1-second interval resolves quickly without linear iteration
        const tenYearsLater = new Date('2036-01-01T03:00:00.500Z');
        const nextSec = computeNextPeriodicExecuteAfter(base, [1, 'second'], tenYearsLater);
        expect(nextSec.toISOString()).to.equal('2036-01-01T03:00:01.000Z');

        // Corrupt intervals fail fast
        expect(() => computeNextPeriodicExecuteAfter(base, [0, 'day'], overdueNow)).to.throw(TypeError);
        expect(() => computeNextPeriodicExecuteAfter(base, [-1, 'hour'], overdueNow)).to.throw(TypeError);
        expect(() => computeNextPeriodicExecuteAfter(base, [1, 'not-a-unit'], overdueNow)).to.throw(TypeError);
        expect(() => computeNextPeriodicExecuteAfter(base, '1d', overdueNow)).to.throw(TypeError);
    });

    it('advances an overdue 7-day periodic task atomically past now without deleting or re-inserting it', async () => {
        await withUnsetCi(async () => {
            const taskId = new ObjectId();
            const overdueAt = new Date('2026-01-01T03:00:00.000Z');
            const now = new Date('2026-01-08T10:00:00.000Z');
            docs.push({
                _id: taskId,
                type: 'schedule',
                subType: 'task.daily',
                executeAfter: overdueAt,
                interval: [1, 'day'],
            });

            const first = await ScheduleModel.getFirst(
                { type: 'schedule', subType: { $in: ['task.daily', 'storage.prune'] } },
                { now: () => now },
            );
            expect(first?._id.toHexString()).to.equal(taskId.toHexString());
            expect(first?.executeAfter.toISOString()).to.equal('2026-01-01T03:00:00.000Z');
            expect(deleteCallCount).to.equal(0);
            expect(insertCallCount).to.equal(0);
            expect(updateCallCount).to.equal(1);
            // Document remains in collection with executeAfter strictly in the future
            expect(docs).to.have.lengthOf(1);
            expect(docs[0].executeAfter.toISOString()).to.equal('2026-01-09T03:00:00.000Z');
            expect(docs[0].executeAfter.getTime()).to.be.greaterThan(now.getTime());

            // Immediate second claim sees nothing due -> NO post-downtime catch-up storm
            const second = await ScheduleModel.getFirst(
                { type: 'schedule', subType: { $in: ['task.daily', 'storage.prune'] } },
                { now: () => now },
            );
            expect(second).to.equal(null);
            expect(docs).to.have.lengthOf(1);
        });
    });

    it('uses findOneAndDelete only for one-shot tasks without interval and handles CAS contention on periodic tasks', async () => {
        await withUnsetCi(async () => {
            const now = new Date('2026-01-08T10:00:00.000Z');
            const periodicId = new ObjectId();
            const oneShotId = new ObjectId();
            docs.push(
                {
                    _id: periodicId,
                    type: 'schedule',
                    subType: 'storage.prune',
                    executeAfter: new Date('2026-01-08T08:00:00.000Z'),
                    interval: [1, 'hour'],
                },
                {
                    _id: oneShotId,
                    type: 'schedule',
                    subType: 'script',
                    executeAfter: new Date('2026-01-08T09:00:00.000Z'),
                },
            );

            // Simulate sibling worker claiming the periodic task between findOne and findOneAndUpdate.
            let simulatedRace = false;
            beforePeriodicCasHook = () => {
                if (!simulatedRace) {
                    simulatedRace = true;
                    docs[0].executeAfter = new Date('2026-01-08T11:00:00.000Z');
                }
            };

            const claimed = await ScheduleModel.getFirst(
                { type: 'schedule', subType: { $in: ['storage.prune', 'script'] } },
                { now: () => now },
            );
            // Periodic task CAS missed and was NOT deleted; worker fell through and claimed the one-shot task.
            expect(claimed?._id.toHexString()).to.equal(oneShotId.toHexString());
            expect(docs).to.have.lengthOf(1);
            expect(docs[0]._id.toHexString()).to.equal(periodicId.toHexString());
            expect(docs[0].executeAfter.toISOString()).to.equal('2026-01-08T11:00:00.000Z');
        });
    });

    it('delegates WorkerService.getFirst to consolidated ScheduleModel claiming', async () => {
        await withUnsetCi(async () => {
            const worker = new WorkerService({ logger: { debug: () => undefined } } as any);
            (worker as any).handlers = { 'storage.prune': async () => undefined };
            const taskId = new ObjectId();
            const past = new Date(Date.now() - 3 * 3600_000);
            docs.push({
                _id: taskId,
                type: 'schedule',
                subType: 'storage.prune',
                executeAfter: past,
                interval: [1, 'hour'],
            });

            const beforeClaim = Date.now();
            const claimed = await worker.getFirst();
            expect(claimed?._id.toHexString()).to.equal(taskId.toHexString());
            expect(deleteCallCount).to.equal(0);
            expect(insertCallCount).to.equal(0);
            expect(docs).to.have.lengthOf(1);
            expect(docs[0].executeAfter.getTime()).to.be.greaterThan(beforeClaim);
        });
    });

    it('runs task.daily pretest/generate cleanup per domainId using DomainModel.coll.distinct(_id)', async () => {
        domainIdsList = ['system', 'alpha', 'beta'];
        let dailyHandler: ((task: any) => Promise<void>) | null = null;
        const hooksCalled: string[] = [];
        const fakeCtx: any = {
            on() {},
            async inject(_deps: string[], cb: (c: any) => void) {
                cb({
                    worker: {
                        addHandler(name: string, fn: (task: any) => Promise<void>) {
                            if (name === 'task.daily') dailyHandler = fn;
                        },
                    },
                });
            },
            async parallel(event: string) {
                hooksCalled.push(event);
            },
            emit() {},
        };
        (global as any).Hydro.model.system = { get: () => false };
        (global as any).Hydro.script = {};

        await applySchedule(fakeCtx);
        assert.ok(dailyHandler, 'task.daily handler should be registered');
        await dailyHandler!({ executeAfter: new Date() });

        expect(hooksCalled).to.deep.equal(['task/daily']);

        expect(distinctCalls).to.deep.equal(['_id']);
        expect(recordDeleteCalls).to.deep.equal([
            { domainId: 'system', contest: { $in: [PRETEST_ID, GENERATE_ID] } },
            { domainId: 'alpha', contest: { $in: [PRETEST_ID, GENERATE_ID] } },
            { domainId: 'beta', contest: { $in: [PRETEST_ID, GENERATE_ID] } },
        ]);
    });
});
