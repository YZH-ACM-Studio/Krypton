import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';

const Module = require('node:module');

interface LoadedXcpcio {
    mod: typeof import('../index');
    cleanup: () => void;
    stats: {
        getMultiStatusCalls: number;
        userGetListCalls: number;
        contestGetCalls: number;
    };
    setContestData: (data: {
        tdoc: any;
        tsdocs: any[];
        udict: Record<number, any>;
        isLocked?: boolean;
        isDone?: boolean;
    }) => void;
}

function loadXcpcioIsolated(): LoadedXcpcio {
    const indexPath = require.resolve('../index.ts');
    const prevIndex = require.cache[indexPath];

    const stats = {
        getMultiStatusCalls: 0,
        userGetListCalls: 0,
        contestGetCalls: 0,
    };

    let state = {
        tdoc: null as any,
        tsdocs: [] as any[],
        udict: {} as Record<number, any>,
        isLocked: false,
        isDone: false,
    };

    const hydroojMock = {
        avatar: (v: string) => `/avatar/${v || 'default'}`,
        ContestModel: {
            getMultiStatus() {
                stats.getMultiStatusCalls += 1;
                return {
                    async toArray() {
                        return state.tsdocs;
                    },
                };
            },
            async get() {
                stats.contestGetCalls += 1;
                return state.tdoc;
            },
            isDone() {
                return state.isDone;
            },
            isLocked() {
                return state.isLocked;
            },
            isOngoing() {
                return !state.isDone;
            },
        },
        fs,
        getAlphabeticId: (idx: number) => String.fromCharCode(65 + idx),
        Logger: class Logger {
            debug() {}
            info() {}
            warn() {}
            error() {}
        },
        ObjectId,
        PERM: {
            PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD: 1,
        },
        Schema: {
            object: (v: any) => ({
                description() {
                    return v;
                },
            }),
            string: () => ({
                required() {
                    return this;
                },
                default() {
                    return this;
                },
            }),
            union: () => ({
                default() {
                    return this;
                },
            }),
            boolean: () => ({
                default() {
                    return this;
                },
                description() {
                    return this;
                },
            }),
            number: () => ({
                default() {
                    return this;
                },
                description() {
                    return this;
                },
                step() {
                    return this;
                },
                min() {
                    return this;
                },
            }),
            any: () => ({
                default() {
                    return this;
                },
                description() {
                    return this;
                },
            }),
            array: () => ({
                role() {
                    return this;
                },
                description() {
                    return this;
                },
            }),
            transform: () => ({
                default() {
                    return this;
                },
            }),
        },
        STATUS,
        superagent: {
            post: () => ({
                send: async () => ({ body: {} }),
            }),
        },
        Types: {
            Boolean: ['boolean'],
            String: ['string'],
        },
        UserModel: {
            async getList() {
                stats.userGetListCalls += 1;
                return state.udict;
            },
            async listGroup() {
                return [];
            },
        },
    };

    const originalLoad = Module._load;
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') return hydroojMock;
        return originalLoad.call(this, request, parent, isMain);
    };

    delete require.cache[indexPath];
    let mod: typeof import('../index');
    try {
        mod = require(indexPath);
    } finally {
        Module._load = originalLoad;
    }

    return {
        mod,
        stats,
        setContestData(data) {
            state = {
                tdoc: data.tdoc,
                tsdocs: data.tsdocs,
                udict: data.udict,
                isLocked: Boolean(data.isLocked),
                isDone: Boolean(data.isDone),
            };
        },
        cleanup() {
            if (prevIndex) require.cache[indexPath] = prevIndex;
            else delete require.cache[indexPath];
        },
    };
}

function makeFakeContext() {
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    let registeredDisplay: ((args: any) => Promise<void>) | null = null;

    const ctx: any = {
        on(event: string, fn: (...args: any[]) => any) {
            const list = listeners.get(event) || [];
            list.push(fn);
            listeners.set(event, list);
        },
        async emitAsync(event: string, ...args: any[]) {
            for (const fn of listeners.get(event) || []) {
                await fn(...args);
            }
        },
        inject(deps: string[], cb: (c: any) => void) {
            if (deps.includes('scoreboard')) {
                cb({
                    scoreboard: {
                        addView(_id: string, _title: string, _params: any, opts: any) {
                            registeredDisplay = opts.display;
                        },
                    },
                });
            }
        },
        effect() {},
        setInterval() {
            return () => {};
        },
    };

    return {
        ctx,
        async callDisplay(args: any) {
            assert.ok(registeredDisplay, 'xcpcio scoreboard view must be registered');
            const handler: any = {
                user: { own: () => true },
                checkPerm() {},
                request: { json: false },
                response: { body: null },
                tdoc: args.tdoc,
            };
            await registeredDisplay.call(handler, args);
            return handler.response.body;
        },
    };
}

describe('PERF-193 scoreboard-xcpcio LRU cache, config.override, ObjectId formatting, and incremental patcher', () => {
    let activeCleanup: (() => void) | null = null;

    afterEach(() => {
        activeCleanup?.();
        activeCleanup = null;
    });

    it('hits LRU cache on config.cacheTTL, applies config.override, formats submission_id as hex, and patches in place without duplicates', async () => {
        const loaded = loadXcpcioIsolated();
        activeCleanup = loaded.cleanup;

        const contestId = new ObjectId('670000000000000000000001');
        const beginAt = new Date('2026-10-01T00:00:00.000Z');
        const lockAt = new Date('2026-10-01T04:00:00.000Z');
        const endAt = new Date('2026-10-01T05:00:00.000Z');

        // ObjectIds with controlled timestamps: pre-freeze (01:00) and post-freeze (04:30)
        const ridPre = ObjectId.createFromTime(Math.floor(new Date('2026-10-01T01:00:00.000Z').getTime() / 1000));
        const ridFrozen = ObjectId.createFromTime(Math.floor(new Date('2026-10-01T04:30:00.000Z').getTime() / 1000));
        const ridNew = ObjectId.createFromTime(Math.floor(new Date('2026-10-01T02:00:00.000Z').getTime() / 1000));

        const tdoc = {
            docId: contestId,
            domainId: 'system',
            title: 'Test ACM Contest',
            beginAt,
            lockAt,
            endAt,
            pids: [1001, 1002],
        };

        loaded.setContestData({
            tdoc,
            isLocked: true,
            isDone: false,
            tsdocs: [
                {
                    uid: 10,
                    unrank: false,
                    journal: [
                        { rid: ridPre, pid: 1001, lang: 'cc.cc17o2', status: STATUS.STATUS_JUDGING },
                    ],
                },
            ],
            udict: {
                10: {
                    _id: 10,
                    uname: 'TeamA',
                    school: 'CAUC',
                    avatar: 'a.png',
                    group: ['girls', '10'],
                },
            },
        });

        const fake = makeFakeContext();
        await loaded.mod.apply(fake.ctx, {
            cacheTTL: 30000,
            cacheSize: 100,
            asDefault: false,
            override: { penalty: 1800, custom_banner: 'ok' },
            publish: [],
        } as any);

        const groups = [{ name: 'girls' }, { name: 'unrelated' }];

        // 1) First public request misses cache and populates LRU
        const firstPub = await fake.callDisplay({ tdoc, groups, json: true, realtime: false });
        assert.equal(loaded.stats.getMultiStatusCalls, 1);
        assert.equal(loaded.stats.userGetListCalls, 1);
        assert.equal(firstPub.contest.penalty, 1800, 'config.override must be applied');
        assert.equal(firstPub.contest.custom_banner, 'ok');
        assert.equal('submissionMap' in firstPub, false, 'internal submissionMap must not leak into JSON');
        assert.equal(firstPub.contest.group.girls, 'girls');
        assert.equal(firstPub.contest.group.unrelated, undefined);
        assert.equal(firstPub.submissions.length, 1);
        assert.equal(firstPub.submissions[0].submission_id, ridPre.toHexString());
        assert.equal(firstPub.submissions[0].status, 'PENDING');

        // 2) Second public request MUST hit LRU cache (zero extra DB calls)
        const secondPub = await fake.callDisplay({ tdoc, groups, json: true, realtime: false });
        assert.equal(loaded.stats.getMultiStatusCalls, 1, 'second public request must hit LRU cache');
        assert.equal(loaded.stats.userGetListCalls, 1);
        assert.equal(secondPub.submissions.length, 1);

        // 3) Warm realtime cache entry as well
        const firstRealtime = await fake.callDisplay({ tdoc, groups, json: true, realtime: true });
        assert.equal(loaded.stats.getMultiStatusCalls, 2);
        assert.equal(firstRealtime.submissions[0].submission_id, ridPre.toHexString());

        // 4) record/judge updates existing pre-freeze submission IN PLACE without duplicates
        await fake.ctx.emitAsync('record/judge', {
            _id: ridPre,
            domainId: 'system',
            contest: contestId,
            pid: 1001,
            uid: 10,
            lang: 'cc.cc17o2',
            status: STATUS.STATUS_ACCEPTED,
        });

        const pubAfterPre = await fake.callDisplay({ tdoc, groups, json: true, realtime: false });
        const rtAfterPre = await fake.callDisplay({ tdoc, groups, json: true, realtime: true });
        assert.equal(loaded.stats.getMultiStatusCalls, 2, 'cached entries must remain hot');
        assert.equal(pubAfterPre.submissions.length, 1, 'must update existing submission in place');
        assert.equal(pubAfterPre.submissions[0].status, 'CORRECT');
        assert.equal(rtAfterPre.submissions.length, 1);
        assert.equal(rtAfterPre.submissions[0].status, 'CORRECT');

        // 5) Post-freeze submission judged TWICE: public stays single FROZEN entry (no duplicate push!); realtime updates to CORRECT
        await fake.ctx.emitAsync('record/judge', {
            _id: ridFrozen,
            domainId: 'system',
            contest: contestId,
            pid: 1002,
            uid: 10,
            lang: 'cc.cc17o2',
            status: STATUS.STATUS_JUDGING,
        });
        await fake.ctx.emitAsync('record/judge', {
            _id: ridFrozen,
            domainId: 'system',
            contest: contestId,
            pid: 1002,
            uid: 10,
            lang: 'cc.cc17o2',
            status: STATUS.STATUS_ACCEPTED,
        });

        const pubAfterFrozen = await fake.callDisplay({ tdoc, groups, json: true, realtime: false });
        const rtAfterFrozen = await fake.callDisplay({ tdoc, groups, json: true, realtime: true });
        assert.equal(pubAfterFrozen.submissions.length, 2, 'repeated judge on frozen submission must not push duplicate');
        assert.equal(
            pubAfterFrozen.submissions.filter((s: any) => s.submission_id === ridFrozen.toHexString()).length,
            1,
        );
        assert.equal(
            pubAfterFrozen.submissions.find((s: any) => s.submission_id === ridFrozen.toHexString())?.status,
            'FROZEN',
        );
        assert.equal(rtAfterFrozen.submissions.length, 2);
        assert.equal(
            rtAfterFrozen.submissions.find((s: any) => s.submission_id === ridFrozen.toHexString())?.status,
            'CORRECT',
        );

        // 6) New pre-freeze submission added once and then updated in place on rejudge
        await fake.ctx.emitAsync('record/judge', {
            _id: ridNew,
            domainId: 'system',
            contest: contestId,
            pid: 1002,
            uid: 10,
            lang: 'py.py3',
            status: STATUS.STATUS_WRONG_ANSWER,
        });
        await fake.ctx.emitAsync('record/judge', {
            _id: ridNew,
            domainId: 'system',
            contest: contestId,
            pid: 1002,
            uid: 10,
            lang: 'py.py3',
            status: STATUS.STATUS_ACCEPTED,
        });
        const pubAfterNew = await fake.callDisplay({ tdoc, groups, json: true, realtime: false });
        assert.equal(pubAfterNew.submissions.length, 3);
        assert.equal(
            pubAfterNew.submissions.find((s: any) => s.submission_id === ridNew.toHexString())?.status,
            'CORRECT',
        );
    });

    it('bypasses LRU cache when config.cacheTTL is 0', async () => {
        const loaded = loadXcpcioIsolated();
        activeCleanup = loaded.cleanup;

        const tdoc = {
            docId: new ObjectId('670000000000000000000002'),
            domainId: 'system',
            title: 'Uncached Contest',
            beginAt: new Date('2026-10-01T00:00:00.000Z'),
            endAt: new Date('2026-10-01T05:00:00.000Z'),
            pids: [1001],
        };
        loaded.setContestData({ tdoc, tsdocs: [], udict: {} });

        const fake = makeFakeContext();
        await loaded.mod.apply(fake.ctx, {
            cacheTTL: 0,
            cacheSize: 100,
            asDefault: false,
            override: {},
            publish: [],
        } as any);

        await fake.callDisplay({ tdoc, groups: [], json: true, realtime: false });
        await fake.callDisplay({ tdoc, groups: [], json: true, realtime: false });
        assert.equal(loaded.stats.getMultiStatusCalls, 2, 'cacheTTL=0 must not read or write LRU cache');
    });
});
