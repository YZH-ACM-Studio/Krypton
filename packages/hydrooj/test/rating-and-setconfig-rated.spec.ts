import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, STATUS } from '@hydrooj/common';
import { ValidationError } from '../src/error';

const Module = require('node:module');
const ratingPath = require.resolve('../src/script/rating.ts');
const homePath = require.resolve('../src/handler/home.ts');
const contestHandlerPath = require.resolve('../src/handler/contest.ts');
const userHandlerPath = require.resolve('../src/handler/user.ts');
const originalLoad = Module._load;

// ─── Shared state for script/rating.ts tests ─────────────────────────────────
const ratingLogs: unknown[][] = [];
let domainsList: Array<{ _id: string }> = [];
let contestsByDomain = new Map<string, any[]>();
let domainUsersByDomain = new Map<string, any[]>();
let failDomainIds = new Set<string>();
let calcLevelQueries: Array<{ domainId: string; query: any }> = [];
let rankUpdates: Array<{ id: string; rank: number }> = [];
let cacheInvalidations: unknown[] = [];

function makeCursor<T>(items: T[]) {
    return {
        sort() {
            return this;
        },
        project() {
            return this;
        },
        limit() {
            return this;
        },
        async toArray() {
            return items;
        },
        async next() {
            return null;
        },
        async *[Symbol.asyncIterator]() {
            for (const item of items) yield item;
        },
    };
}

function makeBulk() {
    const ops: Array<() => void> = [];
    return {
        get batches() {
            return ops;
        },
        find(filter: any) {
            return {
                upsert() {
                    return {
                        update() {
                            ops.push(() => undefined);
                        },
                        updateOne() {
                            ops.push(() => undefined);
                        },
                    };
                },
                updateOne(update: any) {
                    ops.push(() => {
                        if (filter._id && update.$set?.rank !== undefined) {
                            rankUpdates.push({ id: String(filter._id), rank: update.$set.rank });
                        }
                    });
                },
                update() {
                    ops.push(() => undefined);
                },
            };
        },
        async execute() {
            for (const op of ops) op();
        },
    };
}

// ─── Shared state for home.ts & user.ts tests ────────────────────────────────
let homeRankingQueries: Array<{ domainId: string; query: any }> = [];
let userAggregatePipelines: any[][] = [];

// ─── Shared state for contest.ts setConfig rated ban test ────────────────────
let contestEditCalls = 0;
let currentSetContest: any = null;

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === ratingPath) {
        if (request === '@hydrooj/utils') {
            const actual = originalLoad.call(this, request, parent, isMain);
            return {
                ...actual,
                Logger: class {
                    info() {}
                    warn() {}
                    error(...args: unknown[]) {
                        ratingLogs.push(args);
                    }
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
                        if (failDomainIds.has(dId)) {
                            return {
                                async toArray() {
                                    throw new Error(`boom-${dId}`);
                                },
                            };
                        }
                        return makeCursor([]);
                    },
                    getMultiStatus: () => makeCursor([]),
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
                    const dId = q.domainId?.$in?.[0] || '';
                    return makeCursor(contestsByDomain.get(dId) || []);
                },
                async countStatus() {
                    return 2;
                },
                getMultiStatus() {
                    return makeCursor([{ uid: 10 }, { uid: 11 }]);
                },
            };
        }
        if (request === '../model/domain') {
            return {
                __esModule: true,
                default: {
                    getMulti: () => makeCursor(domainsList),
                    getMultiUserInDomain(domainId: string, query: any) {
                        if (query?.rp) calcLevelQueries.push({ domainId, query });
                        const all = domainUsersByDomain.get(domainId) || [];
                        const filtered = query?.join === true ? all.filter((u) => u.join === true) : all;
                        return makeCursor(query?.rpdelta ? [] : filtered);
                    },
                    setMultiUserInDomain: async () => undefined,
                },
            };
        }
        if (request === '../model/user') {
            return {
                __esModule: true,
                deleteUserCache(target: unknown) {
                    cacheInvalidations.push(target);
                    return true;
                },
                default: {
                    async getById(_d: string, uid: number) {
                        return { _id: uid, hasPriv: () => true };
                    },
                },
            };
        }
        if (request === '../service/db') {
            return {
                __esModule: true,
                default: {
                    collection: () => ({
                        updateMany: async () => undefined,
                        initializeUnorderedBulkOp: makeBulk,
                    }),
                },
            };
        }
    }

    if (parent?.filename === homePath) {
        if (request === '../model/domain') {
            return {
                __esModule: true,
                default: {
                    getMultiUserInDomain(domainId: string, query: any) {
                        homeRankingQueries.push({ domainId, query });
                        return makeCursor([{ uid: 10 }]);
                    },
                },
            };
        }
        if (request === '../model/builtin') return { PERM: { PERM_VIEW_RANKING: 1n }, PRIV: {} };
        if (request === '../service/server') {
            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            return {
                Handler: class {},
                ConnectionHandler: class {},
                param: noop,
                query: noop,
                post: noop,
                subscribe: noop,
                Query: () => ({}),
                Types: new Proxy({}, { get: () => () => ({}) }),
            };
        }
        if (request.startsWith('.')) return new Proxy({}, { get: () => () => undefined });
    }

    if (parent?.filename === contestHandlerPath) {
        if (request === '../model/problem') {
            return {
                __esModule: true,
                default: { assertProblemAclDomain() {} },
            };
        }
        if (request === '../model/contest') {
            return {
                RULES: { acm: {}, oi: {}, ioi: {}, homework: { hidden: true } },
                getParticipationMode: () => 'individual',
                async get() {
                    return currentSetContest;
                },
                async edit() {
                    contestEditCalls += 1;
                },
            };
        }
        if (request === '../model/contest-team-gate') {
            return {
                withContestTeamBoundary: (_d: string, _t: unknown, work: () => unknown) => work(),
            };
        }
        if (request === '../model/builtin') return { PERM: {}, PRIV: {}, STATUS, STATUS_TEXTS: {} };
        if (request === '../service/server') {
            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            return {
                Handler: class {
                    checkPerm() {}
                    checkPriv() {}
                },
                ConnectionHandler: class {},
                param: noop,
                query: noop,
                post: noop,
                subscribe: noop,
                Query: () => ({}),
                Types: new Proxy({}, { get: () => () => ({}) }),
            };
        }
        if (request === '../context') return { Context: class {}, Service: class {} };
        if (request === '../lib/contest-edit-boundary') {
            return {
                withContestEditBoundary: (_d: string, _t: unknown, work: () => unknown) => work(),
            };
        }
        if (request === '../lib/set-publication') return originalLoad.call(this, request, parent, isMain);
        if (request === '../error') return originalLoad.call(this, request, parent, isMain);
        if (request.startsWith('.')) return new Proxy({}, { get: () => () => undefined });
    }

    if (parent?.filename === userHandlerPath) {
        if (request === '../lib/user-record-statistics' || request === '../lib/user-profile-progress' || request === '../lib/user-solutions') {
            return originalLoad.call(this, request, parent, isMain);
        }
        if (request === '../error') return originalLoad.call(this, request, parent, isMain);
        if (request === '../model/builtin') return { PERM: { PERM_VIEW_PROBLEM: 1n }, PRIV: {}, STATUS };
        if (request === '../model/record') {
            return {
                __esModule: true,
                default: {
                    RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                    RECORD_GENERATE: new ObjectId('000000000000000000000001'),
                    RECORD_VERIFY: new ObjectId('000000000000000000000002'),
                    coll: {
                        aggregate(pipeline: any[]) {
                            userAggregatePipelines.push(pipeline);
                            return {
                                async next() {
                                    return { nSubmit: 2, nAccept: 1 };
                                },
                                async toArray() {
                                    return [];
                                },
                            };
                        },
                    },
                },
            };
        }
        if (request === '../model/user') {
            return {
                __esModule: true,
                default: {
                    async getById(_d: string, uid: number) {
                        return { _id: uid, uname: 'alice', rp: 100, rank: 1 };
                    },
                },
            };
        }
        if (request === '../model/token') return { __esModule: true, default: { getMostRecentSessionByUid: async () => null } };
        if (request === '../model/system') return { __esModule: true, default: { get: () => false } };
        if (request === '../model/problem') {
            return {
                __esModule: true,
                default: {
                    PROJECTION_LIST: [],
                    getMultiStatus: () => makeCursor([]),
                    getListViewableAuthorized: async () => ({}),
                },
            };
        }
        if (request === '../model/contest') {
            return {
                getMultiStatus: () => makeCursor([]),
                getMulti: () => makeCursor([]),
            };
        }
        if (request === '../service/server') {
            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            return {
                Handler: class {
                    response: any = {};
                    user = { _id: 5, hasPerm: () => false, hasPriv: () => false };
                },
                ConnectionHandler: class {},
                param: noop,
                query: noop,
                post: noop,
                subscribe: noop,
                Query: () => ({}),
                Types: new Proxy({}, { get: () => () => ({}) }),
            };
        }
        if (request.startsWith('.')) return new Proxy({}, { get: () => () => undefined });
    }

    return originalLoad.call(this, request, parent, isMain);
};

let ratingScript: typeof import('../src/script/rating');
let homeModule: any;
let contestHandlerModule: any;
let userHandlerModule: any;

try {
    (global as any).Hydro = { model: { builtin: { LEVELS: [100, 50, 10] } }, ui: {}, module: {}, script: {}, locale: {} };
    delete require.cache[ratingPath];
    delete require.cache[homePath];
    delete require.cache[contestHandlerPath];
    delete require.cache[userHandlerPath];
    ratingScript = require(ratingPath);
    homeModule = require(homePath);
    contestHandlerModule = require(contestHandlerPath);
    userHandlerModule = require(userHandlerPath);
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    ratingLogs.length = 0;
    domainsList = [];
    contestsByDomain = new Map();
    domainUsersByDomain = new Map();
    failDomainIds = new Set();
    calcLevelQueries = [];
    rankUpdates = [];
    cacheInvalidations = [];
    homeRankingQueries = [];
    userAggregatePipelines = [];
    contestEditCalls = 0;
});

describe('F13 rating isolation, setConfig rated ban, join:true & F34 user heatmap filter', () => {
    it('rejects rated: true on setConfig contests in ContestEditHandler.postUpdate', async () => {
        const setConfig = createDraftConfig('contest');
        const handler = new contestHandlerModule.ContestEditHandler();
        handler.domain = { _id: 'system' };
        handler.user = { _id: 2, hasPerm: () => true, hasPriv: () => true, own: () => true };
        currentSetContest = {
            docId: new ObjectId(),
            domainId: 'system',
            rule: 'contest',
            setConfig,
            pids: [],
            beginAt: new Date('2026-12-01T00:00:00Z'),
            endAt: new Date('2026-12-01T02:00:00Z'),
        };
        handler.tdoc = currentSetContest;

        await assert.rejects(
            () =>
                handler.postUpdate(
                    'system',
                    handler.tdoc.docId,
                    '2026-12-01',
                    '00:00',
                    2,
                    'Set Contest',
                    '',
                    'contest',
                    '',
                    true, // rated = true must be rejected
                ),
            (error: unknown) => error instanceof ValidationError && (error as any).params?.[0] === 'rated',
        );
        assert.equal(contestEditCalls, 0);
    });

    it('logs and skips unknown contest rule in rating.ts, isolates single-domain failures, and requires join: true in calcLevel', async () => {
        domainsList = [{ _id: 'domA' }, { _id: 'domBroken' }, { _id: 'domB' }];
        failDomainIds.add('domBroken');
        contestsByDomain.set('domA', [
            { docId: new ObjectId(), domainId: 'domA', title: 'SetContest', rule: 'contest', rated: true },
            { docId: new ObjectId(), domainId: 'domA', title: 'ValidAcm', rule: 'acm', rated: true },
        ]);
        contestsByDomain.set('domB', []);
        const joinedId = new ObjectId();
        const unjoinedId = new ObjectId();
        domainUsersByDomain.set('domA', [
            { _id: unjoinedId, uid: 10, rp: 999, join: false },
            { _id: joinedId, uid: 11, rp: 500, join: true },
        ]);
        domainUsersByDomain.set('domB', [{ _id: new ObjectId(), uid: 12, rp: 300, join: true }]);

        const reports: any[] = [];
        await ratingScript.run({ domainId: '' }, (msg) => reports.push(msg));

        // Unknown rule ('contest') explicitly logged & reported, did NOT crash domA
        assert.ok(ratingLogs.some((args) => String(args[0]).includes('unsupported rule')));
        assert.ok(reports.some((r) => r.case?.status === STATUS.STATUS_SYSTEM_ERROR && String(r.case?.message).includes('unsupported rule contest')));
        // Valid contest in domA still ran
        assert.ok(reports.some((r) => r.case?.status === STATUS.STATUS_ACCEPTED && String(r.case?.message).includes('ValidAcm')));
        // domBroken failed with isolation and did NOT block domB
        assert.ok(reports.some((r) => r.case?.status === STATUS.STATUS_SYSTEM_ERROR && String(r.case?.message).includes('domBroken')));
        assert.ok(reports.some((r) => r.case?.status === STATUS.STATUS_ACCEPTED && String(r.case?.message).includes('Domain domB finished')));
        // calcLevel queried with join: true so join: false user did NOT occupy rank 1
        assert.ok(calcLevelQueries.length >= 2);
        for (const call of calcLevelQueries) {
            assert.equal(call.query.join, true);
        }
        assert.deepEqual(
            rankUpdates.filter((u) => u.id === joinedId.toHexString() || u.id === unjoinedId.toHexString()),
            [{ id: joinedId.toHexString(), rank: 1 }],
        );
        assert.deepEqual(cacheInvalidations, ['domA', 'domB']);
    });

    it('includes join: true in HomeHandler.getRanking', async () => {
        const handler = new homeModule.HomeHandler();
        handler.user = { hasPerm: () => true };
        handler.collectUser = () => undefined;
        const uids = await handler.getRanking('system', 10);
        assert.deepEqual(uids, [10]);
        assert.equal(homeRankingQueries.length, 1);
        assert.equal(homeRankingQueries[0].query.join, true);
    });

    it('applies userRecordStatisticsPipeline sentinel and STATUS_CANCELED exclusions to UserDetailHandler heatmap', async () => {
        const routes: Array<{ name: string; handler: any }> = [];
        await userHandlerModule.apply({
            Route(name: string, _path: string, handler: any) {
                routes.push({ name, handler });
            },
            oauth: { provide() {} },
            on() {},
            addScript() {},
            provide() {},
            inject() {},
            with() {},
        });
        const DetailCtor = routes.find((r) => r.name === 'user_detail')?.handler;
        assert.ok(DetailCtor, 'user_detail route must be registered');
        const handler = new DetailCtor();
        handler.user = { _id: 5, hasPerm: () => false, hasPriv: () => false };
        handler.response = {};
        handler.UiContext = {};
        await handler.get('d', 5);

        // 1st aggregate is getUserRecordStatistics, 2nd aggregate is daily heatmap
        assert.equal(userAggregatePipelines.length, 2);
        const heatmapMatch = userAggregatePipelines[1][0].$match;
        assert.equal(heatmapMatch.domainId, 'd');
        assert.deepEqual(heatmapMatch.uid, { $gte: 0, $eq: 5 });
        assert.deepEqual(heatmapMatch.status, { $ne: STATUS.STATUS_CANCELED });
        assert.deepEqual(
            heatmapMatch.contest.$nin.map((id: ObjectId) => id.toHexString()),
            ['000000000000000000000000', '000000000000000000000001', '000000000000000000000002'],
        );
        assert.ok(heatmapMatch._id.$gte instanceof ObjectId);
    });
});
