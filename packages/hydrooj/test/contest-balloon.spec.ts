import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, STATUS } from '@hydrooj/common';
import { withSetParticipantBoundary } from '../src/lib/set-participant-boundary';
import { withContestTeamBoundary, withContestTeamReadBoundary } from '../src/model/contest-team-gate';

const Module = require('node:module');
const originalLoad = Module._load;
const contestPath = require.resolve('../src/model/contest.ts');
const judgePath = require.resolve('../src/handler/judge.ts');
const setRoundPath = require.resolve('../src/model/set-round.ts');
const previousSetRound = require.cache[setRoundPath];

function ridAt(seconds: number, counter = 1) {
    const hex = `${seconds.toString(16).padStart(8, '0')}0000000000${counter.toString(16).padStart(6, '0')}`;
    return new ObjectId(hex);
}

interface StoredRecord {
    _id: ObjectId;
    domainId: string;
    contest: ObjectId;
    pid: number;
    uid: number;
    status: number;
    score: number;
    setRoundId?: ObjectId;
    contestTeamId?: ObjectId;
}

interface StoredBalloon {
    _id: ObjectId;
    domainId: string;
    tid: ObjectId;
    pid: number;
    uid: number;
    identityKey: string;
    identityIndexed: true;
    contestTeamId?: ObjectId;
    first?: true;
}

let recordsStore: StoredRecord[] = [];
let balloonsStore: StoredBalloon[] = [];
let loadedContest: any = null;
let balloonEvents: Array<{ domainId: string; tid: ObjectId; bdoc: StoredBalloon }> = [];
let warnings: unknown[][] = [];
let errors: unknown[][] = [];
let onBalloonQuery: (() => void) | null = null;

function matchesRecordQuery(doc: StoredRecord, query: any): boolean {
    if (query.domainId && doc.domainId !== query.domainId) return false;
    if (query.pid !== undefined && doc.pid !== query.pid) return false;
    if (query.contest && !doc.contest.equals(query.contest)) return false;
    if (query._id?.$lt && !(doc._id.toHexString() < query._id.$lt.toHexString())) return false;
    if (query.status !== undefined) {
        if (typeof query.status === 'number' && doc.status !== query.status) return false;
        if (query.status?.$in && !query.status.$in.includes(doc.status)) return false;
    }
    return true;
}

function makeCursor<T extends Record<string, any>>(items: T[]) {
    let rows = [...items];
    const cursor = {
        sort(spec: Record<string, number>) {
            const [[field, dir]] = Object.entries(spec);
            rows.sort((a, b) => {
                const av = a[field] instanceof ObjectId ? a[field].toHexString() : a[field];
                const bv = b[field] instanceof ObjectId ? b[field].toHexString() : b[field];
                if (av < bv) return dir < 0 ? 1 : -1;
                if (av > bv) return dir < 0 ? -1 : 1;
                return 0;
            });
            return cursor;
        },
        project(proj: Record<string, number>) {
            rows = rows.map((row) => {
                const out: Record<string, any> = {};
                if (proj._id !== 0 && '_id' in row) out._id = row._id;
                for (const [k, v] of Object.entries(proj)) {
                    if (v && k in row) out[k] = row[k];
                }
                return out as T;
            });
            return cursor;
        },
        limit(n: number) {
            rows = rows.slice(0, n);
            return cursor;
        },
        async toArray() {
            return rows;
        },
    };
    return cursor;
}

const collBalloonStub = {
    find(query: any) {
        onBalloonQuery?.();
        const matched = balloonsStore.filter(
            (b) => b.domainId === query.domainId && b.tid.equals(query.tid) && b.pid === query.pid,
        );
        return makeCursor(matched);
    },
    async findOne(query: any) {
        return (
            balloonsStore.find((b) => {
                if (b.domainId !== query.domainId || !b.tid.equals(query.tid) || b.pid !== query.pid) return false;
                if (query.first === true && b.first !== true) return false;
                if (query.$or) {
                    return query.$or.some((cond: any) => {
                        if (cond.identityKey && b.identityKey === cond.identityKey) return true;
                        if (cond.contestTeamId && b.contestTeamId?.equals(cond.contestTeamId)) return true;
                        if (cond.uid !== undefined && b.uid === cond.uid && !b.contestTeamId) return true;
                        return false;
                    });
                }
                return true;
            }) ?? null
        );
    },
    async insertOne(doc: StoredBalloon) {
        if (balloonsStore.some((b) => b.domainId === doc.domainId && b.tid.equals(doc.tid) && b.pid === doc.pid && b.identityKey === doc.identityKey)) {
            const err: any = new Error('duplicate identity');
            err.code = 11000;
            throw err;
        }
        if (doc.first && balloonsStore.some((b) => b.domainId === doc.domainId && b.tid.equals(doc.tid) && b.pid === doc.pid && b.first === true)) {
            const err: any = new Error('duplicate first');
            err.code = 11000;
            throw err;
        }
        balloonsStore.push({ ...doc });
        return { insertedId: doc._id };
    },
};

const recordModelStub = {
    getMulti(domainId: string, query: any) {
        const matched = recordsStore.filter((doc) => matchesRecordQuery(doc, { domainId, ...query }));
        return makeCursor(matched);
    },
    async get(domainId: string, rid: ObjectId) {
        return recordsStore.find((doc) => doc.domainId === domainId && doc._id.equals(rid)) ?? null;
    },
    async update(domainId: string, rid: ObjectId, $set: any) {
        const existing = recordsStore.find((doc) => doc.domainId === domainId && doc._id.equals(rid));
        if (existing) {
            Object.assign(existing, $set);
            return { ...existing };
        }
        return { _id: rid, domainId, ...$set };
    },
    async reset() {
        return {};
    },
};

const documentStub = {
    TYPE_CONTEST: 30,
    async get() {
        return loadedContest;
    },
    async revPushStatus(_domainId: string, _docType: number, _tid: ObjectId, uid: number, _field: string, entry: any) {
        return { uid, rev: 1, journal: [entry] };
    },
    async revInitStatus(_domainId: string, _docType: number, _tid: ObjectId, uid: number) {
        return { uid, rev: 1 };
    },
    async revSetStatus(_domainId: string, _docType: number, _tid: ObjectId, _uid: number, _rev: number, value: any) {
        return value;
    },
    async setStatus(_domainId: string, _docType: number, _tid: ObjectId, _uid: number, value: any) {
        return value;
    },
    async getStatus() {
        return null;
    },
};

const setRoundStub = {
    participantKey(uid: number, teamId?: ObjectId) {
        return teamId ? `t:${teamId.toHexString()}` : `u:${uid}`;
    },
    async projectParticipantStatus() {
        return { score: 100, accept: 1, detail: {} };
    },
    async acknowledgeParticipantStatus() {
        return undefined;
    },
};

const busStub = {
    emit(event: string, domainId: string, tid: ObjectId, bdoc: StoredBalloon) {
        if (event === 'contest/balloon') balloonEvents.push({ domainId, tid, bdoc: { ...bdoc } });
    },
    broadcast() {},
    async parallel() {
        return undefined;
    },
};

const dbStub = {
    collection(name: string) {
        if (name === 'contest.balloon') return collBalloonStub;
        return new Proxy({}, { get: () => async () => undefined });
    },
};

const loggerCtor = class {
    warn(...args: unknown[]) {
        warnings.push(args);
    }

    error(...args: unknown[]) {
        errors.push(args);
    }

    info() {}
    debug() {}
};

(global as any).Hydro ||= {};
(global as any).Hydro.model ||= {};
(global as any).Hydro.ui ||= {};
(global as any).Hydro.module ||= { hash: {} };
(global as any).Hydro.locales ||= {};
(global as any).Hydro.script ||= {};
(global as any).app = {
    broadcast() {},
    async parallel() {
        return undefined;
    },
};

let contest: typeof import('../src/model/contest');
let judge: typeof import('../src/handler/judge');

require.cache[setRoundPath] = {
    id: setRoundPath,
    filename: setRoundPath,
    loaded: true,
    exports: setRoundStub,
} as NodeModule;

try {
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === contestPath) {
            if (request === '@hydrooj/utils') {
                return { ...originalLoad.call(this, request, parent, isMain), Logger: loggerCtor };
            }
            if (request === '../service/db') return { __esModule: true, default: dbStub };
            if (request === '../service/bus') return { __esModule: true, default: busStub, parallelAllSettled: async () => {} };
            if (request === './document') return documentStub;
            if (request === './record') return { __esModule: true, default: recordModelStub };
            if (request === './set-round') return setRoundStub;
            if (request === './contest-team-gate') return { withContestTeamBoundary, withContestTeamReadBoundary };
            if (request === '../service/student-directory') return { studentDirectory: {} };
            if (request === './message') return { __esModule: true, default: {} };
            if (request === './oplog') return {};
            if (request === './problem') return { __esModule: true, default: {}, ProblemModel: {} };
            if (request === './user') return { __esModule: true, default: {} };
            if (request === './contest-team-status') return {};
        }
        if (parent?.filename === judgePath) {
            if (request === '../model/contest') return contest;
            if (request === '../model/record') return { __esModule: true, default: recordModelStub };
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        async updateStatus() { return { updated: true, firstAccepted: true }; },
                        async inc() { return null; },
                        async incMany() { return null; },
                        async get() { return null; },
                    },
                };
            }
            if (request === '../model/domain') {
                return { __esModule: true, default: { async incUserInDomain() { return undefined; } } };
            }
            if (request === '../model/builtin') return { STATUS, STATUS_SHORT_TEXTS: {} };
            if (request === '../model/task') {
                return {
                    __esModule: true,
                    default: {
                        async add() {
                            return new ObjectId();
                        },
                        consume() {
                            return { destroy() {} };
                        },
                    },
                };
            }
            if (request === '../service/bus') return { __esModule: true, default: busStub };
            if (request === '../service/server') {
                const dec = () => () => undefined;
                return { Handler: class {}, ConnectionHandler: class {}, post: dec, subscribe: dec, Types: {} };
            }
            if (request === '../logger') return { Logger: loggerCtor };
            if (request.startsWith('../')) return {};
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[contestPath];
    delete require.cache[judgePath];
    contest = require(contestPath);
    judge = require(judgePath);
} finally {
    Module._load = originalLoad;
}

after(() => {
    contest.configureBalloonWait(null);
    if (previousSetRound) require.cache[setRoundPath] = previousSetRound;
    else delete require.cache[setRoundPath];
    delete require.cache[contestPath];
    delete require.cache[judgePath];
});

describe('F01 async bounded contest.addBalloon outside locks and judge slots', () => {
    beforeEach(() => {
        recordsStore = [];
        balloonsStore = [];
        balloonEvents = [];
        warnings = [];
        errors = [];
        onBalloonQuery = null;
        loadedContest = null;
        contest.configureBalloonWait({ pollIntervalMs: 15, maxWaitMs: 300, maxAttempts: 20 });
    });

    it('returns contest.updateStatus in milliseconds and releases withContestTeamBoundary while an earlier record is STATUS_WAITING', async () => {
        const tid = new ObjectId();
        const rid1 = ridAt(1000, 1);
        const rid2 = ridAt(1001, 2);
        const beginAt = new Date(Date.now() - 60_000);
        const endAt = new Date(Date.now() + 3600_000);
        loadedContest = {
            domainId: 'system',
            docId: tid,
            rule: 'acm',
            beginAt,
            endAt,
            pids: [1001],
            balloon: { 1001: 'red' },
        };
        recordsStore = [
            { _id: rid1, domainId: 'system', contest: tid, pid: 1001, uid: 10, status: STATUS.STATUS_WAITING, score: 0 },
            { _id: rid2, domainId: 'system', contest: tid, pid: 1001, uid: 20, status: STATUS.STATUS_ACCEPTED, score: 100 },
        ];

        const start = Date.now();
        await contest.updateStatus('system', tid, 20, rid2, 1001, { status: STATUS.STATUS_ACCEPTED, score: 100 });
        const updateElapsed = Date.now() - start;

        assert.ok(updateElapsed < 100, `contest.updateStatus should return immediately, took ${updateElapsed}ms`);
        assert.equal(balloonsStore.length, 0, 'balloon must not block updateStatus');

        // Verify withContestTeamBoundary is already released even while rid1 is still WAITING.
        const lockStart = Date.now();
        const entered = await withContestTeamBoundary('system', tid, async () => true);
        assert.equal(entered, true);
        assert.ok(Date.now() - lockStart < 50, 'withContestTeamBoundary must be released immediately');

        // Resolve rid1 as WA so background addBalloon confirms rid2 as first blood.
        recordsStore[0].status = STATUS.STATUS_WRONG_ANSWER;
        await contest.drainPendingBalloons();

        assert.equal(balloonsStore.length, 1);
        assert.equal(balloonsStore[0]._id.toHexString(), rid2.toHexString());
        assert.equal(balloonsStore[0].first, true);
    });

    it('releases withSetParticipantBoundary immediately for setConfig contests with earlier STATUS_WAITING', async () => {
        const tid = new ObjectId();
        const roundId = new ObjectId();
        const rid1 = ridAt(1100, 1);
        const rid2 = ridAt(1101, 2);
        const setConfig = createDraftConfig('contest');
        setConfig.publication = 'published';
        loadedContest = {
            domainId: 'system',
            docId: tid,
            rule: 'contest',
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3600_000),
            pids: [1001],
            balloon: { 1001: 'blue' },
            setConfig,
        };
        recordsStore = [
            { _id: rid1, domainId: 'system', contest: tid, pid: 1001, uid: 10, status: STATUS.STATUS_WAITING, score: 0, setRoundId: roundId },
            { _id: rid2, domainId: 'system', contest: tid, pid: 1001, uid: 20, status: STATUS.STATUS_ACCEPTED, score: 100, setRoundId: roundId },
        ];

        const start = Date.now();
        await contest.updateStatus('system', tid, 20, rid2, 1001, { status: STATUS.STATUS_ACCEPTED, score: 100 });
        assert.ok(Date.now() - start < 100);

        const participantLockStart = Date.now();
        await withSetParticipantBoundary('system', tid, 'u:20', async () => 'free');
        assert.ok(Date.now() - participantLockStart < 50, 'withSetParticipantBoundary must be released immediately');

        recordsStore[0].status = STATUS.STATUS_WRONG_ANSWER;
        await contest.drainPendingBalloons();
        assert.equal(balloonsStore.length, 1);
        assert.equal(balloonsStore[0].first, true);
    });

    it('releases the judge connection slot before background addBalloon starts polling', async () => {
        const tid = new ObjectId();
        const rid1 = ridAt(1200, 1);
        const rid2 = ridAt(1201, 2);
        loadedContest = {
            domainId: 'system',
            docId: tid,
            rule: 'acm',
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3600_000),
            pids: [1001],
            balloon: { 1001: 'green' },
        };
        recordsStore = [
            { _id: rid1, domainId: 'system', contest: tid, pid: 1001, uid: 10, status: STATUS.STATUS_WAITING, score: 0 },
            { _id: rid2, domainId: 'system', contest: tid, pid: 1001, uid: 20, status: STATUS.STATUS_WAITING, score: 0 },
        ];

        const handler = Object.assign(Reflect.construct(judge.JudgeConnectionHandler, []), {
            tasks: {},
            ctx: { broadcast() {} },
            send() {},
            user: { _id: 2 },
            request: { ip: '127.0.0.1' },
            concurrency: 1,
            query: {},
        }) as InstanceType<typeof judge.JudgeConnectionHandler>;

        let slotReleasedBeforeBalloon = false;
        onBalloonQuery = () => {
            if (!slotReleasedBeforeBalloon && Object.keys(handler.tasks).length === 0) {
                slotReleasedBeforeBalloon = true;
            }
        };

        const task: any = { _id: new ObjectId(), priority: 0, type: 'judge', rid: rid2, domainId: 'system' };
        const start = Date.now();
        const pendingTask = handler.newTask(task);
        await handler.message({ key: 'end', rid: rid2.toHexString(), status: STATUS.STATUS_ACCEPTED, score: 100 });
        await pendingTask;
        const slotElapsed = Date.now() - start;

        assert.ok(slotElapsed < 100, `judge slot should release immediately, took ${slotElapsed}ms`);
        assert.deepEqual(Object.keys(handler.tasks), []);

        recordsStore[0].status = STATUS.STATUS_WRONG_ANSWER;
        await contest.drainPendingBalloons();
        assert.equal(slotReleasedBeforeBalloon, true, 'addBalloon should start only after judge slot is released');
        assert.equal(balloonsStore.length, 1);
        assert.equal(balloonsStore[0]._id.toHexString(), rid2.toHexString());
    });

    it('confirms first blood by minimum AC _id even when the later submission runs addBalloon first', async () => {
        const tid = new ObjectId();
        const rid1 = ridAt(1300, 1);
        const rid2 = ridAt(1301, 2);
        recordsStore = [
            { _id: rid1, domainId: 'system', contest: tid, pid: 1001, uid: 10, status: STATUS.STATUS_WAITING, score: 0 },
            { _id: rid2, domainId: 'system', contest: tid, pid: 1001, uid: 20, status: STATUS.STATUS_ACCEPTED, score: 100 },
        ];

        const laterPromise = contest.addBalloon('system', tid, 20, rid2, 1001, undefined, {
            pollIntervalMs: 10,
            maxWaitMs: 300,
            maxAttempts: 20,
        });
        // Transition rid1 to ACCEPTED while rid2 is polling.
        await new Promise((resolve) => setTimeout(resolve, 25));
        recordsStore[0].status = STATUS.STATUS_ACCEPTED;
        await laterPromise;

        // rid2 already inserted a non-first balloon; now rid1 runs addBalloon and must still claim first blood.
        assert.equal(balloonsStore.length, 1);
        assert.equal(balloonsStore[0]._id.toHexString(), rid2.toHexString());
        assert.equal(balloonsStore[0].first, undefined);

        await contest.addBalloon('system', tid, 10, rid1, 1001, undefined, {
            pollIntervalMs: 10,
            maxWaitMs: 300,
            maxAttempts: 20,
        });
        const firstBalloons = balloonsStore.filter((b) => b.first === true);
        assert.equal(firstBalloons.length, 1);
        assert.equal(firstBalloons[0]._id.toHexString(), rid1.toHexString());
        assert.equal(balloonEvents.filter((e) => e.bdoc.first === true).length, 1);
    });

    it('stops waiting after bounded timeout/attempts, logs a warning, and confirms first blood by minimum AC _id', async () => {
        const tid = new ObjectId();
        const rid1 = ridAt(1400, 1);
        const rid2 = ridAt(1401, 2);
        recordsStore = [
            { _id: rid1, domainId: 'system', contest: tid, pid: 1001, uid: 10, status: STATUS.STATUS_WAITING, score: 0 },
            { _id: rid2, domainId: 'system', contest: tid, pid: 1001, uid: 20, status: STATUS.STATUS_ACCEPTED, score: 100 },
        ];

        const start = Date.now();
        await contest.addBalloon('system', tid, 20, rid2, 1001, undefined, {
            pollIntervalMs: 5,
            maxWaitMs: 60,
            maxAttempts: 3,
        });
        const elapsed = Date.now() - start;

        assert.ok(elapsed < 200, `bounded wait should finish quickly, took ${elapsed}ms`);
        assert.ok(
            warnings.some((entry) => String(entry[0]).includes('First-blood balloon wait timed out')),
            'should log a warning on timeout',
        );
        assert.equal(balloonsStore.length, 1);
        assert.equal(balloonsStore[0]._id.toHexString(), rid2.toHexString());
        assert.equal(balloonsStore[0].first, true);
        assert.equal(errors.length, 0);
    });
});
