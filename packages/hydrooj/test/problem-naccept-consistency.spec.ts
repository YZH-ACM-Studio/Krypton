import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';

const Module = require('node:module');
const problemPath = require.resolve('../src/model/problem.ts');
const judgePath = require.resolve('../src/handler/judge.ts');
const originalLoad = Module._load;

interface StatusRow {
    domainId: string;
    docType: number;
    docId: number;
    uid: number;
    rid?: ObjectId;
    status?: number;
    score?: number;
}

const statusStore = new Map<string, StatusRow>();
const problemNAccept = new Map<string, number>();
const domainUserNAccept = new Map<string, number>();
const contestUpdateCalls: unknown[][] = [];
const virtualUpdateCalls: unknown[] = [];
const recordJudgeEvents: Array<{ rid: ObjectId; updated: boolean }> = [];

function statusKey(domainId: string, docType: number, docId: number, uid: number) {
    return `${domainId}:${docType}:${docId}:${uid}`;
}

function matchesCondition(row: StatusRow, filter: any): boolean {
    if (!filter || !Object.keys(filter).length) return true;
    if (Array.isArray(filter.$or)) {
        return filter.$or.some((branch: any) => matchesCondition(row, branch));
    }
    for (const [key, expected] of Object.entries(filter)) {
        const actual = (row as any)[key];
        if (expected && typeof expected === 'object' && '$ne' in (expected as any)) {
            if (actual === (expected as any).$ne) return false;
            continue;
        }
        if (expected instanceof ObjectId && actual instanceof ObjectId) {
            if (!expected.equals(actual)) return false;
            continue;
        }
        if (actual !== expected) return false;
    }
    return true;
}

const documentStub = {
    TYPE_PROBLEM: 10,
    async setStatusIfCondition(
        domainId: string,
        docType: number,
        docId: number,
        uid: number,
        filter: any,
        args: Partial<StatusRow>,
        returnDocument: 'before' | 'after' = 'after',
    ) {
        const key = statusKey(domainId, docType, docId, uid);
        const existing = statusStore.get(key);
        if (!existing) {
            // Upsert inserts a new document; MongoDB findOneAndUpdate(..., { upsert: true, returnDocument: 'before' }) returns null.
            const created: StatusRow = { domainId, docType, docId, uid, ...args };
            statusStore.set(key, created);
            return returnDocument === 'before' ? null : { ...created };
        }
        if (!matchesCondition(existing, filter)) {
            // Upsert against existing unique key throws E11000, caught and returned as false by setStatusIfCondition.
            return false;
        }
        const before = { ...existing };
        Object.assign(existing, args);
        return returnDocument === 'before' ? before : { ...existing };
    },
};

const problemModelStub = {
    async updateStatus(domainId: string, pid: number, uid: number, rid: ObjectId, status: number, score: number) {
        return ProblemModel.updateStatus(domainId, pid, uid, rid, status, score);
    },
    async inc(domainId: string, pid: number, key: string, value: number) {
        if (key === 'nAccept') {
            const k = `${domainId}:${pid}`;
            problemNAccept.set(k, (problemNAccept.get(k) || 0) + value);
        }
        return { domainId, docId: pid };
    },
    async incMany(domainId: string, pid: number, incs: Record<string, number>) {
        if (incs.nAccept) {
            const k = `${domainId}:${pid}`;
            problemNAccept.set(k, (problemNAccept.get(k) || 0) + incs.nAccept);
        }
        return null;
    },
    async get(domainId: string, pid: number) {
        return { domainId, docId: pid };
    },
};

const domainStub = {
    async incUserInDomain(domainId: string, uid: number, key: string, value: number) {
        if (key === 'nAccept') {
            const k = `${domainId}:${uid}`;
            domainUserNAccept.set(k, (domainUserNAccept.get(k) || 0) + value);
        }
    },
};

const noopStub = new Proxy({}, { get: () => () => undefined });

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === problemPath) {
        if (request === './document') return documentStub;
        if (request === './builtin') return { PERM: {}, PRIV: {}, STATUS, STATUS_TEXTS: {} };
        if (request === '../context') return { Context: class {}, Service: class {} };
        if (request === '../error') return originalLoad.call(this, request, parent, isMain);
        if (request === '../service/db') return { __esModule: true, default: { collection: () => noopStub } };
        if (request === '../service/bus') return { __esModule: true, default: noopStub };
        if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
        if (request === './domain') return { __esModule: true, default: domainStub };
        if (request.startsWith('.')) return { __esModule: true, default: noopStub, ...noopStub };
    }
    if (parent?.filename === judgePath) {
        if (request === '../model/problem') return { __esModule: true, default: problemModelStub };
        if (request === '../model/domain') return { __esModule: true, default: domainStub };
        if (request === '../model/contest') {
            return {
                async updateStatus(...args: unknown[]) {
                    contestUpdateCalls.push(args);
                },
            };
        }
        if (request === '../model/builtin') return { STATUS, STATUS_SHORT_TEXTS: { [STATUS.STATUS_ACCEPTED]: 'AC', [STATUS.STATUS_WRONG_ANSWER]: 'WA' } };
        if (request === '../model/record') {
            return {
                __esModule: true,
                default: {
                    RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                    RECORD_GENERATE: new ObjectId('000000000000000000000001'),
                    RECORD_VERIFY: new ObjectId('000000000000000000000002'),
                },
            };
        }
        if (request === '../model/setting') return { langs: {} };
        if (request === '../model/storage') return { __esModule: true, default: {} };
        if (request === '../model/system') return { __esModule: true, default: { get: () => 100 } };
        if (request === '../model/task') return { __esModule: true, default: {}, Consumer: class {} };
        if (request === '../model/user') return { __esModule: true, default: {} };
        if (request === '../service/bus') return { __esModule: true, default: {} };
        if (request === '../service/monitor') return { updateJudge: () => undefined };
        if (request === '../service/server') {
            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            return { ConnectionHandler: class {}, Handler: class {}, post: noop, subscribe: noop, Types: {} };
        }
        if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let ProblemModel: typeof import('../src/model/problem').default;
let JudgeResultCallbackContext: typeof import('../src/handler/judge').JudgeResultCallbackContext;
try {
    (global as any).Hydro ||= { model: {}, ui: {}, module: {}, script: {}, locale: {} };
    (global as any).Hydro.ui ||= {};
    (global as any).app = {
        async parallel(event: string, rdoc: any, updated: boolean) {
            if (event === 'record/judge') recordJudgeEvents.push({ rid: rdoc._id, updated });
        },
    };
    delete require.cache[problemPath];
    delete require.cache[judgePath];
    ProblemModel = require(problemPath).default;
    JudgeResultCallbackContext = require(judgePath).JudgeResultCallbackContext;
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    statusStore.clear();
    problemNAccept.clear();
    domainUserNAccept.clear();
    contestUpdateCalls.length = 0;
    virtualUpdateCalls.length = 0;
    recordJudgeEvents.length = 0;
    (global as any).Hydro.model.virtualContest = {
        virtualContestService: {
            async updateStatus(input: unknown) {
                virtualUpdateCalls.push(input);
            },
        },
    };
});

describe('F12 ProblemModel.updateStatus and nAccept consistency', () => {
    it('counts nAccept once across 3 ACs and rejudge while still updating psdoc.rid to the newer/faster AC', async () => {
        const rid1 = new ObjectId();
        const rid2 = new ObjectId();
        const rid3 = new ObjectId();
        const ridWa = new ObjectId();

        // First WA before AC
        await JudgeResultCallbackContext.postJudge({
            _id: ridWa,
            domainId: 'd',
            pid: 101,
            uid: 7,
            status: STATUS.STATUS_WRONG_ANSWER,
            score: 0,
        } as any);
        assert.equal(problemNAccept.get('d:101') || 0, 0);
        assert.equal(domainUserNAccept.get('d:7') || 0, 0);

        // 1st AC -> firstAccepted = true
        await JudgeResultCallbackContext.postJudge({
            _id: rid1,
            domainId: 'd',
            pid: 101,
            uid: 7,
            status: STATUS.STATUS_ACCEPTED,
            score: 100,
        } as any);
        assert.equal(problemNAccept.get('d:101'), 1);
        assert.equal(domainUserNAccept.get('d:7'), 1);
        assert.equal(statusStore.get(statusKey('d', 10, 101, 7))?.rid?.toHexString(), rid1.toHexString());

        // 2nd & 3rd AC + rejudge of rid1 -> nAccept stays 1, psdoc.rid updates to latest AC, record/judge receives updated=true
        for (const rid of [rid2, rid3, rid1]) {
            await JudgeResultCallbackContext.postJudge({
                _id: rid,
                domainId: 'd',
                pid: 101,
                uid: 7,
                status: STATUS.STATUS_ACCEPTED,
                score: 100,
            } as any);
        }
        assert.equal(problemNAccept.get('d:101'), 1);
        assert.equal(domainUserNAccept.get('d:7'), 1);
        assert.equal(statusStore.get(statusKey('d', 10, 101, 7))?.rid?.toHexString(), rid1.toHexString());
        assert.equal(recordJudgeEvents.at(-1)?.updated, true);

        // Later WA must NOT overwrite AC status
        const waAfterAc = await ProblemModel.updateStatus('d', 101, 7, new ObjectId(), STATUS.STATUS_WRONG_ANSWER, 0);
        assert.deepEqual(waAfterAc, { updated: false, firstAccepted: false });
        assert.equal(statusStore.get(statusKey('d', 10, 101, 7))?.status, STATUS.STATUS_ACCEPTED);
    });

    it('counts contest and VP first ACs into domain.user.nAccept and avoids double counting on post-contest AC', async () => {
        const contestId = new ObjectId();
        // First AC inside a contest/homework/exam
        await JudgeResultCallbackContext.postJudge({
            _id: new ObjectId(),
            domainId: 'd',
            pid: 201,
            uid: 9,
            contest: contestId,
            status: STATUS.STATUS_ACCEPTED,
            score: 100,
        } as any);
        assert.equal(contestUpdateCalls.length, 1);
        assert.equal(domainUserNAccept.get('d:9'), 1);
        assert.equal(problemNAccept.get('d:201'), 1);

        // Post-contest repeat AC on the same problem must NOT double increment
        await JudgeResultCallbackContext.postJudge({
            _id: new ObjectId(),
            domainId: 'd',
            pid: 201,
            uid: 9,
            status: STATUS.STATUS_ACCEPTED,
            score: 100,
        } as any);
        assert.equal(domainUserNAccept.get('d:9'), 1);
        assert.equal(problemNAccept.get('d:201'), 1);

        // First AC inside a virtual contest (different problem)
        await JudgeResultCallbackContext.postJudge({
            _id: new ObjectId(),
            domainId: 'd',
            pid: 202,
            uid: 9,
            virtualAttemptId: new ObjectId(),
            status: STATUS.STATUS_ACCEPTED,
            score: 100,
        } as any);
        assert.equal(virtualUpdateCalls.length, 1);
        assert.equal(domainUserNAccept.get('d:9'), 2);
        assert.equal(problemNAccept.get('d:202'), 1);
    });
});
