import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';

const Module = require('node:module');
const ratingPath = require.resolve('../src/script/rating.ts');
const originalLoad = Module._load;

interface StoredDomainUser {
    _id: ObjectId;
    domainId: string;
    uid: number;
    join?: boolean;
    rp?: number;
    rpInfo?: Record<string, number>;
    rpdelta?: number;
    rank?: number | null;
    level?: number;
}

let store: StoredDomainUser[] = [];
let opLog: Array<{ kind: string; detail?: unknown }> = [];
let problemsByDomain = new Map<string, any[]>();
let problemStatuses = new Map<string, any[]>();
let contestsByDomain = new Map<string, any[]>();
let contestThrowError: Error | null = null;
let privByUid = new Map<number, boolean>();
let setMultiCalls = 0;
let updateManyCalls = 0;

function matchFilter(doc: StoredDomainUser, query: Record<string, any>): boolean {
    for (const [key, cond] of Object.entries(query)) {
        if (key === '$or') {
            if (!Array.isArray(cond) || !cond.some((sub) => matchFilter(doc, sub))) return false;
            continue;
        }
        const val = (doc as any)[key];
        if (cond && typeof cond === 'object' && !(cond instanceof ObjectId)) {
            if ('$in' in cond && !cond.$in.includes(val)) return false;
            if ('$nin' in cond && cond.$nin.includes(val)) return false;
            if ('$gt' in cond && (typeof val !== 'number' || val <= cond.$gt)) return false;
            if ('$lt' in cond && (typeof val !== 'number' || val >= cond.$lt)) return false;
            if ('$exists' in cond && (val !== undefined) !== cond.$exists) return false;
            if ('$ne' in cond) {
                const equal =
                    typeof cond.$ne === 'object' && cond.$ne !== null
                        ? JSON.stringify(val) === JSON.stringify(cond.$ne)
                        : val === cond.$ne;
                if (equal) return false;
            }
            continue;
        }
        if (cond instanceof ObjectId) {
            if (String(val) !== String(cond)) return false;
            continue;
        }
        if (val !== cond) return false;
    }
    return true;
}

function makeCursor<T extends Record<string, any>>(rows: T[]) {
    const items = [...rows];
    let index = 0;
    return {
        sort(spec: Record<string, 1 | -1>) {
            const entries = Object.entries(spec);
            items.sort((a, b) => {
                for (const [field, dir] of entries) {
                    const av = a[field] ?? 0;
                    const bv = b[field] ?? 0;
                    if (av < bv) return -dir;
                    if (av > bv) return dir;
                }
                return 0;
            });
            return this;
        },
        project() {
            return this;
        },
        async toArray() {
            return items;
        },
        async next() {
            if (index >= items.length) return null;
            return items[index++];
        },
        async *[Symbol.asyncIterator]() {
            for (const item of items) yield item;
        },
    };
}

function makeBulk() {
    const ops: Array<{ filter: Record<string, any>; update: Record<string, any>; upsert: boolean }> = [];
    return {
        get batches() {
            return ops;
        },
        find(filter: Record<string, any>) {
            return {
                upsert() {
                    return {
                        updateOne(update: Record<string, any>) {
                            ops.push({ filter, update, upsert: true });
                        },
                        update(update: Record<string, any>) {
                            ops.push({ filter, update, upsert: true });
                        },
                    };
                },
                updateOne(update: Record<string, any>) {
                    ops.push({ filter, update, upsert: false });
                },
                update(update: Record<string, any>) {
                    ops.push({ filter, update, upsert: false });
                },
            };
        },
        async execute() {
            const recorded: Array<{ filter: Record<string, any>; $set: Record<string, any> }> = [];
            for (const op of ops) {
                const $set = op.update.$set || {};
                recorded.push({ filter: op.filter, $set });
                const target = store.find((doc) => matchFilter(doc, op.filter));
                if (target) {
                    Object.assign(target, $set);
                } else if (op.upsert) {
                    store.push({
                        _id: new ObjectId(),
                        domainId: op.filter.domainId,
                        uid: op.filter.uid,
                        ...$set,
                    });
                }
            }
            opLog.push({ kind: 'bulk.execute', detail: recorded });
        },
    };
}

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === ratingPath) {
        if (request === '@hydrooj/utils') {
            const actual = originalLoad.call(this, request, parent, isMain);
            return {
                ...actual,
                Logger: class {
                    info() {}
                    warn() {}
                    error() {}
                },
            };
        }
        if (request === '../model/builtin') return { PRIV: { PRIV_USER_PROFILE: 1 }, STATUS };
        if (request === '../model/problem') {
            return {
                __esModule: true,
                default: {
                    getMulti(_d: string, q: { domainId?: { $in?: string[] } }) {
                        const dId = q.domainId?.$in?.[0] || '';
                        return makeCursor(problemsByDomain.get(dId) || []);
                    },
                    getMultiStatus(dId: string, q: { docId: number }) {
                        return makeCursor(problemStatuses.get(`${dId}:${q.docId}`) || []);
                    },
                },
            };
        }
        if (request === '../model/contest') {
            return {
                RULES: {
                    acm: {
                        statusSort: { accept: -1, time: 1 },
                        async ranked(_tdoc: any, cursor: any) {
                            const rows = await cursor.toArray();
                            return rows.map((row: any, idx: number) => [idx + 1, row]);
                        },
                    },
                },
                getMulti(_d: string, q: { domainId?: { $in?: string[] } }) {
                    if (contestThrowError) {
                        const err = contestThrowError;
                        return {
                            sort() {
                                return this;
                            },
                            async toArray() {
                                throw err;
                            },
                        };
                    }
                    const dId = q.domainId?.$in?.[0] || '';
                    return makeCursor(contestsByDomain.get(dId) || []);
                },
                async countStatus() {
                    return 0;
                },
                getMultiStatus() {
                    return makeCursor([]);
                },
            };
        }
        if (request === '../model/domain') {
            return {
                __esModule: true,
                default: {
                    getMulti: () => makeCursor([{ _id: 'd1' }]),
                    getMultiUserInDomain(domainId: string, query: Record<string, any> = {}) {
                        const fullQuery = domainId ? { domainId, ...query } : query;
                        return makeCursor(store.filter((doc) => matchFilter(doc, fullQuery)));
                    },
                    async setMultiUserInDomain() {
                        setMultiCalls += 1;
                        opLog.push({ kind: 'domain.setMultiUserInDomain' });
                    },
                },
            };
        }
        if (request === '../model/user') {
            return {
                __esModule: true,
                deleteUserCache(target: unknown) {
                    opLog.push({ kind: 'deleteUserCache', detail: target });
                    return true;
                },
                default: {
                    async getById(_d: string, uid: number) {
                        return {
                            _id: uid,
                            hasPriv: () => privByUid.get(uid) ?? true,
                        };
                    },
                },
            };
        }
        if (request === '../service/db') {
            return {
                __esModule: true,
                default: {
                    collection: () => ({
                        async updateMany() {
                            updateManyCalls += 1;
                            opLog.push({ kind: 'coll.updateMany' });
                        },
                        initializeUnorderedBulkOp: makeBulk,
                    }),
                },
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

let ratingScript: typeof import('../src/script/rating');
try {
    (global as any).Hydro = { model: { builtin: { LEVELS: [100, 50, 10] } }, ui: {}, module: {}, script: {}, locale: {} };
    delete require.cache[ratingPath];
    ratingScript = require(ratingPath);
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    store = [];
    opLog = [];
    problemsByDomain = new Map();
    problemStatuses = new Map();
    contestsByDomain = new Map();
    contestThrowError = null;
    privByUid = new Map();
    setMultiCalls = 0;
    updateManyCalls = 0;
});

describe('ARCH-063 script/rating atomic updates and post-write cache invalidation', () => {
    it('computes all RP/rank/level in memory without pre-zeroing and invalidates cache once after all bulk writes', async () => {
        const u10 = new ObjectId();
        const u11 = new ObjectId();
        const u12 = new ObjectId();
        const u13 = new ObjectId();
        const u14 = new ObjectId();
        store = [
            { _id: u10, domainId: 'd1', uid: 10, join: true, rp: 420, rpInfo: { problem: 420 }, rank: 1, level: 2, rpdelta: 50 },
            { _id: u11, domainId: 'd1', uid: 11, join: true, rp: 200, rpInfo: { problem: 200 }, rank: 2, level: 0, rpdelta: 20 },
            { _id: u12, domainId: 'd1', uid: 12, join: true, rp: 150, rpInfo: { problem: 150 }, rank: 3, level: 0 },
            { _id: u13, domainId: 'd1', uid: 13, join: false, rp: 999, rpInfo: { delta: 999 }, rank: 4, level: 1, rpdelta: 999 },
            { _id: u14, domainId: 'd1', uid: 14, join: true, rp: 80, rpInfo: { delta: 80 }, rank: 5, level: 0, rpdelta: 80 },
        ];
        privByUid.set(14, false);
        problemsByDomain.set('d1', [{ domainId: 'd1', docId: 1001, owner: 2, difficulty: 10, nSubmit: 10, nAccept: 5 }]);
        problemStatuses.set('d1:1001', [{ uid: 10, score: 100 }]);

        await ratingScript.run({ domainId: 'd1' }, () => undefined);

        // No destructive pre-zeroing calls
        assert.equal(setMultiCalls, 0);
        assert.equal(updateManyCalls, 0);

        // Active users 10 and 11 were never written with zero rp / empty rpInfo / rank null
        const bulkBatches = opLog.filter((entry) => entry.kind === 'bulk.execute');
        assert.ok(bulkBatches.length >= 2);
        for (const batch of bulkBatches) {
            for (const write of batch.detail as Array<{ filter: Record<string, any>; $set: Record<string, any> }>) {
                if (write.filter.uid === 10 || String(write.filter._id) === String(u10)) {
                    assert.notEqual(write.$set.rp, 0);
                    assert.notEqual(write.$set.rank, null);
                }
                if (write.filter.uid === 11 || String(write.filter._id) === String(u11)) {
                    assert.notEqual(write.$set.rp, 0);
                    assert.notEqual(write.$set.rank, null);
                }
            }
        }

        // Cache invalidation runs exactly once, strictly AFTER the last bulk write
        const cacheIndices = opLog.map((entry, idx) => (entry.kind === 'deleteUserCache' ? idx : -1)).filter((idx) => idx >= 0);
        assert.deepEqual(cacheIndices, [opLog.length - 1]);
        assert.equal(opLog[cacheIndices[0]].detail, 'd1');

        // Final persisted state
        const byUid = new Map(store.map((doc) => [doc.uid, doc]));
        assert.ok((byUid.get(10)!.rp ?? 0) > 50);
        assert.equal(byUid.get(10)!.rpInfo?.delta, 50);
        assert.ok((byUid.get(10)!.rpInfo?.problem ?? 0) > 0);
        assert.equal(byUid.get(10)!.rank, 1);
        assert.equal(byUid.get(10)!.level, 1); // count=2, rank 1 <= 50%*2=1 and > 10%*2=0.2 -> level 1

        assert.equal(byUid.get(11)!.rp, 20);
        assert.deepEqual(byUid.get(11)!.rpInfo, { delta: 20 });
        assert.equal(byUid.get(11)!.rank, 2);
        assert.equal(byUid.get(11)!.level, 0);

        // User 12 dropped out of RP and rank cleanly
        assert.equal(byUid.get(12)!.rp, 0);
        assert.deepEqual(byUid.get(12)!.rpInfo, {});
        assert.equal(byUid.get(12)!.rank, null);
        assert.equal(byUid.get(12)!.level, 0);

        // User 13 is unjoined -> RP preserved, stale rank/level cleared
        assert.equal(byUid.get(13)!.rp, 999);
        assert.equal(byUid.get(13)!.rank, null);
        assert.equal(byUid.get(13)!.level, 0);

        // User 14 lacks PRIV_USER_PROFILE -> excluded & stale RP/rank cleared
        assert.equal(byUid.get(14)!.rp, 0);
        assert.deepEqual(byUid.get(14)!.rpInfo, {});
        assert.equal(byUid.get(14)!.rank, null);
        assert.equal(byUid.get(14)!.level, 0);
    });

    it('leaves domain.user completely untouched and does not invalidate cache if an RpTypes computation throws', async () => {
        const snapshot = [
            { _id: new ObjectId(), domainId: 'd1', uid: 10, join: true, rp: 420, rpInfo: { problem: 420 }, rank: 1, level: 2 },
            { _id: new ObjectId(), domainId: 'd1', uid: 11, join: true, rp: 200, rpInfo: { problem: 200 }, rank: 2, level: 0 },
        ];
        store = snapshot.map((row) => ({ ...row, rpInfo: { ...row.rpInfo } }));
        problemsByDomain.set('d1', [{ domainId: 'd1', docId: 1001, owner: 2, difficulty: 10, nSubmit: 10, nAccept: 5 }]);
        problemStatuses.set('d1:1001', [{ uid: 10, score: 100 }]);
        contestThrowError = new Error('transient-contest-read-failure');

        await assert.rejects(() => ratingScript.run({ domainId: 'd1' }, () => undefined), /transient-contest-read-failure/);

        assert.equal(opLog.length, 0);
        assert.equal(setMultiCalls, 0);
        assert.equal(updateManyCalls, 0);
        assert.deepEqual(store, snapshot);
    });

    it('calcLevel preserves ties, assigns levels in one update without pre-zeroing, and invalidates cache after writes', async () => {
        // 10 joined users with LEVELS=[100, 50, 10]:
        // rank 1 -> <= 1 (10% of 10) -> level 2
        // rank 2..5 -> <= 5 (50% of 10) -> level 1
        // rank 6..10 -> <= 10 (100% of 10) -> level 0
        const tiedA = new ObjectId();
        const tiedB = new ObjectId();
        const stale = new ObjectId();
        store = [
            { _id: new ObjectId(), domainId: 'd1', uid: 101, join: true, rp: 1000, rank: 2, level: 1 },
            { _id: tiedA, domainId: 'd1', uid: 102, join: true, rp: 800, rank: 1, level: 2 },
            { _id: tiedB, domainId: 'd1', uid: 103, join: true, rp: 800, rank: 3, level: 1 },
            { _id: new ObjectId(), domainId: 'd1', uid: 104, join: true, rp: 700 },
            { _id: new ObjectId(), domainId: 'd1', uid: 105, join: true, rp: 600 },
            { _id: new ObjectId(), domainId: 'd1', uid: 106, join: true, rp: 500 },
            { _id: new ObjectId(), domainId: 'd1', uid: 107, join: true, rp: 400 },
            { _id: new ObjectId(), domainId: 'd1', uid: 108, join: true, rp: 300 },
            { _id: new ObjectId(), domainId: 'd1', uid: 109, join: true, rp: 200 },
            { _id: new ObjectId(), domainId: 'd1', uid: 110, join: true, rp: 100 },
            { _id: stale, domainId: 'd1', uid: 111, join: true, rp: 0, rank: 9, level: 1 },
            { _id: new ObjectId(), domainId: 'd1', uid: 2, join: true, rp: 9999, rank: 1, level: 2 }, // SUPERADMIN_UID excluded
        ];

        await ratingScript.calcLevel('d1', () => undefined);

        assert.equal(setMultiCalls, 0);
        assert.deepEqual(
            opLog.map((e) => e.kind),
            ['bulk.execute', 'bulk.execute', 'deleteUserCache'],
        );
        assert.equal(opLog[2].detail, 'd1');

        const byUid = new Map(store.map((doc) => [doc.uid, doc]));
        assert.deepEqual({ rank: byUid.get(101)!.rank, level: byUid.get(101)!.level }, { rank: 1, level: 2 });
        assert.deepEqual({ rank: byUid.get(102)!.rank, level: byUid.get(102)!.level }, { rank: 2, level: 1 });
        assert.deepEqual({ rank: byUid.get(103)!.rank, level: byUid.get(103)!.level }, { rank: 2, level: 1 });
        assert.deepEqual({ rank: byUid.get(104)!.rank, level: byUid.get(104)!.level }, { rank: 4, level: 1 });
        assert.deepEqual({ rank: byUid.get(106)!.rank, level: byUid.get(106)!.level }, { rank: 6, level: 0 });
        assert.deepEqual({ rank: byUid.get(111)!.rank, level: byUid.get(111)!.level }, { rank: null, level: 0 });
        assert.deepEqual({ rank: byUid.get(2)!.rank, level: byUid.get(2)!.level }, { rank: null, level: 0 });
    });
});
