import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';

const Module = require('node:module');
const judgeopsPath = require.resolve('../src/handler/judgeops.ts');
const originalLoad = Module._load;

const PRETEST = new ObjectId('000000000000000000000000');
const GENERATE = new ObjectId('000000000000000000000001');
const VERIFY = new ObjectId('000000000000000000000002');

let queries: any[] = [];
let countCalls: any[] = [];
let resetCalls: any[] = [];
let judgeCalls: any[] = [];
let oplogCalls: any[] = [];
let filterCalls: any[] = [];
let candidateRows: any[] = [];
let lockedIds = new Set<string>();

const recordStub = {
    RECORD_PRETEST: PRETEST,
    RECORD_GENERATE: GENERATE,
    RECORD_VERIFY: VERIFY,
    getMulti(_domainId: string, query: any) {
        queries.push(query);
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
            async toArray() {
                return candidateRows;
            },
        };
    },
    async count(domainId: string, query: any) {
        countCalls.push({ domainId, query });
        return candidateRows.length;
    },
    async submissionPriority() {
        return -10100;
    },
    async reset(domainId: string, ids: ObjectId[], rejudge: boolean) {
        resetCalls.push({ domainId, ids, rejudge });
    },
    async judge(domainId: string, ids: ObjectId[], priority: number, config: any, meta: any) {
        judgeCalls.push({ domainId, ids, priority, config, meta });
    },
};

const rejudgeEligibilityStub = {
    async filterRejudgeRecords(domainId: string, rdocs: any[], options: any) {
        filterCalls.push({ domainId, count: rdocs.length, options });
        const eligible = rdocs.filter((doc) => !lockedIds.has(doc._id.toHexString()));
        return {
            eligible,
            skippedEndedContest: 0,
            skippedLockedLegacy: rdocs.length - eligible.length,
        };
    },
};

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === judgeopsPath) {
        if (request === 'hydrooj') {
            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            return {
                Context: class {},
                Handler: class {
                    response: { status?: number; body?: any } = {};
                    user = { _id: 2, uname: 'worker' };
                    checkPerm() {}
                },
                OplogModel: {
                    async log(_ctx: unknown, type: string, args: unknown) {
                        oplogCalls.push({ type, args });
                    },
                },
                param: noop,
                Types: new Proxy({}, { get: () => () => ({}) }),
            };
        }
        if (request === '../lib/auth-token') return { requireAuthToken: async () => undefined };
        if (request === '../lib/rejudge-eligibility') return rejudgeEligibilityStub;
        if (request === '../model/builtin') return { PERM: { PERM_REJUDGE_PROBLEM: 1n }, STATUS };
        if (request === '../model/record') return { __esModule: true, default: recordStub };
        if (request === '../model/system') return { __esModule: true, default: { get: () => 'system' } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let judgeops: typeof import('../src/handler/judgeops');
try {
    delete require.cache[judgeopsPath];
    judgeops = require(judgeopsPath);
} finally {
    Module._load = originalLoad;
}

function makeHandler() {
    const handler = Reflect.construct(judgeops.JudgeRejudgeHandler, []);
    handler.response = {};
    handler.user = { _id: 2, uname: 'judge-worker' };
    handler.workerLabel = 'judge-worker';
    return handler;
}

beforeEach(() => {
    queries = [];
    countCalls = [];
    resetCalls = [];
    judgeCalls = [];
    oplogCalls = [];
    filterCalls = [];
    candidateRows = [];
    lockedIds = new Set();
});

describe('F11 JudgeRejudgeHandler gate bypass and dryRun consistency', () => {
    it('returns 400 and performs zero reset/judge calls when status is STATUS_CANCELED', async () => {
        const handler = makeHandler();
        await handler.post({}, undefined, 100, undefined, STATUS.STATUS_CANCELED, false, false);

        assert.equal(handler.response.status, 400);
        assert.deepEqual(handler.response.body, { error: 'canceled_status_not_rejudgeable' });
        assert.equal(queries.length, 0);
        assert.equal(resetCalls.length, 0);
        assert.equal(judgeCalls.length, 0);

        // Even when combined with stuckOnly=true, STATUS_CANCELED must still be rejected with 400
        const stuckHandler = makeHandler();
        await stuckHandler.post({}, undefined, 100, undefined, STATUS.STATUS_CANCELED, true, false);
        assert.equal(stuckHandler.response.status, 400);
        assert.deepEqual(stuckHandler.response.body, { error: 'canceled_status_not_rejudgeable' });
        assert.equal(resetCalls.length, 0);
        assert.equal(judgeCalls.length, 0);
    });

    it('combines base exclusions and caller selector with $and so status/stuckOnly never overwrite exclusions', async () => {
        const handler = makeHandler();
        await handler.post({}, undefined, 100, undefined, STATUS.STATUS_WRONG_ANSWER, false, true);
        assert.equal(queries.length, 1);
        assert.ok(Array.isArray(queries[0].$and));
        assert.equal(queries[0].$and.length, 2);
        assert.deepEqual(queries[0].$and[0].status, { $ne: STATUS.STATUS_CANCELED });
        assert.deepEqual(queries[0].$and[0].virtualAttemptId, { $exists: false });
        assert.deepEqual(queries[0].$and[0]['files.hack'], { $exists: false });
        assert.deepEqual(queries[0].$and[0].manualPending, { $ne: true });
        assert.deepEqual(queries[0].$and[0].manualGrade, { $exists: false });
        assert.deepEqual(queries[0].$and[1], { pid: 100, status: STATUS.STATUS_WRONG_ANSWER });

        queries = [];
        const stuckHandler = makeHandler();
        await stuckHandler.post({}, undefined, 100, undefined, undefined, true, true);
        assert.equal(queries.length, 1);
        assert.deepEqual(queries[0].$and[0].status, { $ne: STATUS.STATUS_CANCELED });
        assert.ok(Array.isArray(queries[0].$and[1].$or));
        assert.equal(queries[0].$and[1].pid, 100);
    });

    it('matches dryRun count and skippedLockedLegacy with real execution via filterRejudgeRecords', async () => {
        const eligiblePublic = { _id: new ObjectId() };
        const eligibleContest = { _id: new ObjectId(), contest: new ObjectId(), setRoundId: new ObjectId() };
        const lockedLegacy = { _id: new ObjectId(), contest: new ObjectId(), setRoundId: new ObjectId() };
        lockedIds.add(lockedLegacy._id.toHexString());
        candidateRows = [eligiblePublic, eligibleContest, lockedLegacy];

        const dryHandler = makeHandler();
        await dryHandler.post({}, undefined, 100, undefined, STATUS.STATUS_WRONG_ANSWER, false, true);
        assert.deepEqual(dryHandler.response.body, {
            dryRun: true,
            count: 2,
            capped: false,
            matched: 3,
            skippedLockedLegacy: 1,
        });
        assert.equal(filterCalls.length, 1);
        assert.equal(resetCalls.length, 0);
        assert.equal(judgeCalls.length, 0);
        assert.equal(oplogCalls.length, 0);

        const execHandler = makeHandler();
        await execHandler.post({}, undefined, 100, undefined, STATUS.STATUS_WRONG_ANSWER, false, false);
        assert.deepEqual(execHandler.response.body, {
            dryRun: false,
            count: 2,
            capped: false,
            matched: 3,
            skippedLockedLegacy: 1,
        });
        assert.equal(resetCalls.length, 1);
        assert.deepEqual(
            resetCalls[0].ids.map((id: ObjectId) => id.toHexString()),
            [eligiblePublic._id.toHexString(), eligibleContest._id.toHexString()],
        );
        assert.equal(judgeCalls.length, 2);
        assert.equal(oplogCalls.length, 1);
    });

    it('excludes non-rejudgeable pretest/verify/generate/virtual/hack/manualGrade records in JudgeStuckHandler matching JudgeRejudgeHandler (#28:T04-D06)', async () => {
        const stuckHandler = Reflect.construct(judgeops.JudgeStuckHandler, []);
        stuckHandler.response = {};
        stuckHandler.user = { _id: 2, uname: 'judge-worker' };

        await stuckHandler.get();
        assert.equal(queries.length, 1);
        const stuckQuery = queries[0];
        assert.deepEqual(stuckQuery.contest, { $nin: [GENERATE, PRETEST, VERIFY] });
        assert.deepEqual(stuckQuery.virtualAttemptId, { $exists: false });
        assert.deepEqual(stuckQuery['files.hack'], { $exists: false });
        assert.deepEqual(stuckQuery.manualPending, { $ne: true });
        assert.deepEqual(stuckQuery.manualGrade, { $exists: false });
        assert.ok(Array.isArray(stuckQuery.$or));
        assert.deepEqual(stuckQuery.$or[1].manualPending, { $ne: true });
    });
});
