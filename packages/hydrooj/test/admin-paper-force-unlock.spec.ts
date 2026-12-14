import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';
import { ValidationError } from '../src/error';

const Module = require('node:module');
const originalLoad = Module._load;
const adminPaperPath = require.resolve('../src/handler/admin-paper.ts');

interface StoredRecord {
    _id: ObjectId;
    domainId: string;
    contest: ObjectId;
    pid: number;
    setRoundId?: ObjectId;
    status?: number;
    virtualAttemptId?: ObjectId;
    files?: Record<string, string>;
    manualPending?: boolean;
    manualGrade?: Record<string, unknown>;
}

let storedRecords: StoredRecord[] = [];
let lastGetMultiQuery: any = null;
let filterImpl: (domainId: string, rdocs: any[], options: any) => Promise<any>;
let resetCalls: Array<{ domainId: string; rids: ObjectId[]; isRejudge: boolean }> = [];
let judgeCalls: Array<{ domainId: string; rids: ObjectId[]; priority: number; config: any; meta: any }> = [];
let resetError: Error | null = null;
let judgeError: Error | null = null;
let judgeReturnOverride: Record<number, ObjectId> | null | undefined;
let oplogCalls: Array<{ type: string; data: any }> = [];
let loggedErrors: unknown[][] = [];

const RECORD_GENERATE = new ObjectId('000000000000000000000001');
const RECORD_PRETEST = new ObjectId('000000000000000000000000');
const RECORD_VERIFY = new ObjectId('000000000000000000000002');

function matchesQuery(doc: StoredRecord, query: any): boolean {
    if (query.domainId && doc.domainId !== query.domainId) return false;
    if (query.contest && !doc.contest.equals(query.contest)) return false;
    if (query.pid !== undefined && doc.pid !== query.pid) return false;
    if (query.virtualAttemptId?.$exists === false && doc.virtualAttemptId !== undefined) return false;
    if (query.status?.$ne !== undefined && doc.status === query.status.$ne) return false;
    if (query['files.hack']?.$exists === false && doc.files?.hack !== undefined) return false;
    if (query.manualPending?.$ne === true && doc.manualPending === true) return false;
    if (query.manualGrade?.$exists === false && doc.manualGrade !== undefined) return false;
    return true;
}

const recordStub = {
    RECORD_GENERATE,
    RECORD_PRETEST,
    RECORD_VERIFY,
    getMulti(domainId: string, query: any) {
        lastGetMultiQuery = { domainId, ...query };
        const matched = storedRecords.filter((doc) => matchesQuery(doc, lastGetMultiQuery));
        return {
            project() {
                return {
                    async toArray() {
                        return matched.map((doc) => ({ _id: doc._id, contest: doc.contest, setRoundId: doc.setRoundId }));
                    },
                };
            },
            async toArray() {
                return matched;
            },
        };
    },
    async submissionPriority(_uid: number, base: number) {
        return base;
    },
    async reset(domainId: string, rids: ObjectId[], isRejudge: boolean) {
        resetCalls.push({ domainId, rids: [...rids], isRejudge });
        if (resetError) throw resetError;
        return null;
    },
    async judge(domainId: string, rids: ObjectId[], priority: number, config: any, meta: any) {
        judgeCalls.push({ domainId, rids: [...rids], priority, config, meta });
        if (judgeError) throw judgeError;
        if (judgeReturnOverride !== undefined) return judgeReturnOverride;
        return Object.fromEntries(rids.map((_, index) => [index, new ObjectId()]));
    },
};

const decorator = () => () => undefined;

const hydroojStub = {
    localizedErrorText: (strings: TemplateStringsArray, ...values: unknown[]) =>
        strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''), ''),
    Context: class {},
    Handler: class {
        response: { body: any } = { body: {} };
        user = { _id: 2 };
        checkPriv() {}
    },
    NotFoundError: class extends Error {},
    OplogModel: {
        async log(_handler: any, type: string, data: any) {
            oplogCalls.push({ type, data });
        },
    },
    param: decorator,
    PRIV: { PRIV_EDIT_SYSTEM: 1 },
    Types: { ObjectId: {}, UnsignedInt: {}, String: {}, Int: {} },
    ValidationError,
};

let ForceUnlockHandler: typeof import('../src/handler/admin-paper').ForceUnlockHandler;

try {
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === adminPaperPath) {
            if (request === 'hydrooj') return hydroojStub;
            if (request === '../model/record') return { __esModule: true, default: recordStub };
            if (request === '../model/contest') return {};
            if (request === './paper') return { finalizePaperForUser: async () => [] };
            if (request === '../model/builtin') return { STATUS };
            if (request === '../logger') {
                return {
                    Logger: class {
                        error(...args: unknown[]) {
                            loggedErrors.push(args);
                        }

                        warn() {}
                        info() {}
                        debug() {}
                    },
                };
            }
            if (request === '../lib/rejudge-eligibility') {
                return {
                    filterRejudgeRecords: (domainId: string, rdocs: any[], options: any) => filterImpl(domainId, rdocs, options),
                };
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[adminPaperPath];
    ({ ForceUnlockHandler } = require(adminPaperPath));
} finally {
    Module._load = originalLoad;
}

after(() => {
    delete require.cache[adminPaperPath];
});

function createHandler() {
    const handler = Reflect.construct(ForceUnlockHandler, []);
    handler.response = { body: {} };
    handler.user = { _id: 42 };
    return handler;
}

describe('S4 ForceUnlockHandler rejudge & eligibility guard', () => {
    beforeEach(() => {
        storedRecords = [];
        lastGetMultiQuery = null;
        resetCalls = [];
        judgeCalls = [];
        resetError = null;
        judgeError = null;
        judgeReturnOverride = undefined;
        oplogCalls = [];
        loggedErrors = [];
        filterImpl = async (_domainId, rdocs) => ({
            eligible: [...rdocs],
            skippedEndedContest: 0,
            skippedLockedLegacy: 0,
        });
    });

    it('rejects requests without confirm=YES', async () => {
        const handler = createHandler();
        await assert.rejects(
            handler.post({ domainId: 'system' }, new ObjectId(), 1000, 'NO'),
            (error: unknown) => error instanceof ValidationError,
        );
        assert.equal(resetCalls.length, 0);
        assert.equal(judgeCalls.length, 0);
    });

    it('filters protected records and actually enqueues eligible records with record.judge after reset', async () => {
        const tid = new ObjectId();
        const eligible1 = new ObjectId();
        const eligible2 = new ObjectId();
        const lockedRid = new ObjectId();
        const canceledRid = new ObjectId();
        const manualPendingRid = new ObjectId();
        const manualGradeRid = new ObjectId();
        const hackRid = new ObjectId();
        const vpRid = new ObjectId();

        storedRecords = [
            { _id: eligible1, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED },
            { _id: eligible2, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_WRONG_ANSWER },
            { _id: lockedRid, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED, setRoundId: new ObjectId() },
            { _id: canceledRid, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_CANCELED },
            { _id: manualPendingRid, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_WAITING, manualPending: true },
            { _id: manualGradeRid, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED, manualGrade: { score: 80 } },
            { _id: hackRid, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED, files: { hack: 'x' } },
            { _id: vpRid, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED, virtualAttemptId: new ObjectId() },
        ];

        const seenFilterOptions: any[] = [];
        filterImpl = async (_domainId, candidates, options) => {
            seenFilterOptions.push(options);
            const eligible = candidates.filter((c: any) => !c._id.equals(lockedRid));
            return { eligible, skippedEndedContest: 0, skippedLockedLegacy: 1 };
        };

        const handler = createHandler();
        await handler.post({ domainId: 'system' }, tid, 1001, 'YES');

        assert.deepEqual(seenFilterOptions, [{ skipEndedContests: false }]);
        assert.equal(resetCalls.length, 1);
        assert.deepEqual(
            resetCalls[0].rids.map((id) => id.toHexString()),
            [eligible1.toHexString(), eligible2.toHexString()],
        );
        assert.equal(resetCalls[0].isRejudge, true);

        assert.equal(judgeCalls.length, 1);
        assert.deepEqual(
            judgeCalls[0].rids.map((id) => id.toHexString()),
            [eligible1.toHexString(), eligible2.toHexString()],
        );
        assert.deepEqual(judgeCalls[0].config, { detail: false });
        assert.deepEqual(judgeCalls[0].meta, { rejudge: true });

        assert.equal(handler.response.body.ok, true);
        assert.equal(handler.response.body.rejudgedCount, 2);
        assert.equal(handler.response.body.skippedLockedLegacy, 1);
    });

    it('skips reset and judge when all records are protected', async () => {
        const tid = new ObjectId();
        const lockedRid = new ObjectId();
        storedRecords = [
            { _id: lockedRid, domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED },
        ];
        filterImpl = async () => ({ eligible: [], skippedEndedContest: 0, skippedLockedLegacy: 1 });

        const handler = createHandler();
        await handler.post({ domainId: 'system' }, tid, 1001, 'YES');

        assert.equal(resetCalls.length, 0);
        assert.equal(judgeCalls.length, 0);
        assert.equal(handler.response.body.rejudgedCount, 0);
        assert.equal(handler.response.body.skippedLockedLegacy, 1);
    });

    it('does not swallow record.reset failures and does not enqueue judge tasks when reset fails', async () => {
        const tid = new ObjectId();
        storedRecords = [
            { _id: new ObjectId(), domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED },
        ];
        resetError = new Error('reset preflight failed');

        const handler = createHandler();
        await assert.rejects(handler.post({ domainId: 'system' }, tid, 1001, 'YES'), /reset preflight failed/);
        assert.equal(resetCalls.length, 1);
        assert.equal(judgeCalls.length, 0);
        assert.ok(loggedErrors.length >= 1);
    });

    it('surfaces record.judge enqueue failures and incomplete task receipts explicitly', async () => {
        const tid = new ObjectId();
        storedRecords = [
            { _id: new ObjectId(), domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_ACCEPTED },
            { _id: new ObjectId(), domainId: 'system', contest: tid, pid: 1001, status: STATUS.STATUS_WRONG_ANSWER },
        ];
        judgeError = new Error('task queue write failed');

        const handler = createHandler();
        await assert.rejects(handler.post({ domainId: 'system' }, tid, 1001, 'YES'), /task queue write failed/);
        assert.equal(resetCalls.length, 1);
        assert.equal(judgeCalls.length, 1);
        assert.ok(loggedErrors.length >= 1);

        judgeError = null;
        judgeReturnOverride = { 0: new ObjectId() }; // only 1 of 2 queued
        await assert.rejects(handler.post({ domainId: 'system' }, tid, 1001, 'YES'), /enqueue incomplete/);
    });
});
