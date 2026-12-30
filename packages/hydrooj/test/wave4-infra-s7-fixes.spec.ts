import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { Service } from 'cordis';
import { ObjectId } from 'mongodb';
import Schema from 'schemastery';
import { STATUS } from '@hydrooj/common';
import { Types } from '@hydrooj/framework/validator';

global.Hydro ||= {
    version: { node: process.version, hydrooj: 'test' },
    model: {},
    module: new Proxy({} as Record<string, Record<string, unknown>>, {
        get(self, key: string) {
            self[key] ||= {};
            return self[key];
        },
    }),
    ui: {},
    error: {},
    lib: {},
    service: {},
    handler: {},
    script: {},
    locales: {},
} as unknown as typeof global.Hydro;

const { Context } = require('../src/context') as typeof import('../src/context');
if (!global.app) {
    global.app = new Context();
    class FakeDb extends Service {
        constructor(ctx: ConstructorParameters<typeof Service>[0]) {
            super(ctx, 'db');
        }

        collection() {
            const cursor = {
                toArray: async () => [],
                sort() { return this; },
                limit() { return this; },
                project() { return this; },
            };
            return { find: () => cursor, findOne: async () => null, countDocuments: async () => 0, updateOne: async () => ({}), createIndex: async () => '' };
        }
    }
    void new FakeDb(global.app);
}

const { NotFoundError } = require('../src/error') as typeof import('../src/error');
const { SettingService } = require('../src/settings') as typeof import('../src/settings');
const { resolveAddonCommandTargets } = require('../bin/commands') as {
    resolveAddonCommandTargets: (configuredAddons?: readonly string[]) => string[];
};
const { buildProblemStatPipeline } = require('../src/script/problemStat') as typeof import('../src/script/problemStat');

const workspaceRoot = resolve(__dirname, '../../..');

describe('F33 SettingService cleanup & built-in CLI addon discovery', () => {
    it('removes dead migration/dynamic code from SettingService and discovers built-in addons even when addon.json is empty', () => {
        expect((SettingService.prototype as any)._tryMigrateConfig).to.equal(undefined);
        expect((SettingService.prototype as any)._actualMigrate).to.equal(undefined);

        const effects: Array<() => void> = [];
        const svc = Object.create(SettingService.prototype);
        svc.ctx = {
            effect(cb: () => () => void) {
                effects.push(cb());
            },
        };
        svc.settings = [];
        svc.systemConfig = { demo: { enabled: true } };
        svc.applied = {};

        const schema = Schema.object({ demo: Schema.object({ enabled: Schema.boolean().default(false) }) });
        const resolved = svc.requestConfig(schema);
        expect(resolved).to.deep.equal({ demo: { enabled: true } });

        const targets = resolveAddonCommandTargets([]);
        expect(targets.some((t) => t.endsWith('krypton-campus-net'))).to.equal(true);
        expect(targets.some((t) => t.endsWith('krypton-permits'))).to.equal(true);

        const deduped = resolveAddonCommandTargets([
            resolve(workspaceRoot, 'packages/krypton-campus-net'),
            resolve(workspaceRoot, 'packages/krypton-campus-net'),
        ]);
        expect(deduped.filter((t) => t.endsWith('krypton-campus-net'))).to.have.lengthOf(1);
    });
});

describe('F39 offline CLI adapters isolated from model autoload directory', () => {
    it('keeps zero *-adapter.ts files under src/model and all 10 adapters under src/commands/adapters', () => {
        const modelFiles = readdirSync(resolve(workspaceRoot, 'packages/hydrooj/src/model'));
        expect(modelFiles.filter((f) => f.endsWith('-adapter.ts'))).to.deep.equal([]);

        const adapterFiles = readdirSync(resolve(workspaceRoot, 'packages/hydrooj/src/commands/adapters'))
            .filter((f) => f.endsWith('-adapter.ts'))
            .sort();
        expect(adapterFiles).to.have.lengthOf(10);
        expect(adapterFiles).to.include('problem-batch-import-adapter.ts');
        expect(adapterFiles).to.include('classsignin-classroom-migration-adapter.ts');

        expect(Object.keys(require.cache).filter((k) => k.endsWith('-adapter.ts'))).to.deep.equal([]);
        const entryCommonSrc = readFileSync(resolve(workspaceRoot, 'packages/hydrooj/src/entry/common.ts'), 'utf8');
        expect(entryCommonSrc).to.include("!i.endsWith('-adapter.ts')");
    });
});

describe('S7 reliability fixes', () => {
    it('does not mark a fresh migration channel completed when a script returns false', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const setCalls: Array<[string, number]> = [];
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../model/system') {
                return {
                    __esModule: true,
                    default: {
                        get: () => 0,
                        set: async (k: string, v: number) => { setCalls.push([k, v]); },
                    },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const migrationPath = require.resolve('../src/service/migration.ts');
        const savedCache = require.cache[migrationPath];
        delete require.cache[migrationPath];
        let MigrationService: any;
        try {
            MigrationService = require(migrationPath).default;
        } finally {
            Module._load = originalLoad;
            if (savedCache) require.cache[migrationPath] = savedCache;
            else delete require.cache[migrationPath];
        }

        const svc = Object.create(MigrationService.prototype);
        svc.ctx = {};
        svc.channels = {
            haltFirst: [async () => false, async () => true],
            haltSecond: [async () => true, async () => false, async () => true],
            allOk: [async () => true, async () => true],
        };
        svc.called = false;

        await svc.doUpgrade();
        expect(setCalls).to.deep.equal([
            ['db.ver-haltSecond', 1],
            ['db.ver-allOk', 2],
        ]);
    });

    it('backs off in WorkerService.consume when getFirst throws', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const sleeps: number[] = [];
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '@hydrooj/utils') {
                return {
                    ...originalLoad.call(this, request, parent, main),
                    sleep: async (ms: number) => {
                        sleeps.push(ms);
                        if (sleeps.length >= 3) svc.consuming = false;
                    },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const workerPath = require.resolve('../src/service/worker.ts');
        const savedCache = require.cache[workerPath];
        delete require.cache[workerPath];
        let WorkerService: any;
        let svc: any;
        try {
            WorkerService = require(workerPath).default;
            svc = Object.create(WorkerService.prototype);
            svc.consuming = true;
            svc.running = null;
            svc.ctx = { logger: { error: () => {}, debug: () => {}, warn: () => {} } };
            svc.getFirst = async () => { throw new Error('db down'); };
            await svc.consume();
        } finally {
            Module._load = originalLoad;
            if (savedCache) require.cache[workerPath] = savedCache;
            else delete require.cache[workerPath];
        }
        expect(sleeps).to.deep.equal([1000, 2000, 4000]);
    });

    it('handles missing message and deduplicates/awaits pinnedDomains in home.ts', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const setByIdCalls: Array<{ uid: number; patch: any; awaited: boolean }> = [];
        const routes = new Map<string, any>();

        class FakeHandler {
            response: any = {};
            back(body?: any) { this.response.body = body; }
        }

        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../model/domain') return { __esModule: true, default: { get: async (id: string) => ({ _id: id }) } };
            if (request === '../model/user') {
                return {
                    __esModule: true,
                    default: {
                        setById: async (uid: number, patch: any) => {
                            const entry = { uid, patch, awaited: false };
                            setByIdCalls.push(entry);
                            await new Promise((r) => setTimeout(r, 5));
                            entry.awaited = true;
                        },
                    },
                };
            }
            if (request === '../model/message') {
                return { __esModule: true, default: { get: async () => null, del: async () => {} } };
            }
            if (request === '../service/server') {
                return {
                    ...originalLoad.call(this, request, parent, main),
                    Handler: FakeHandler,
                    param: () => () => {},
                    post: () => () => {},
                    query: () => () => {},
                    Types,
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const homePath = require.resolve('../src/handler/home.ts');
        const savedCache = require.cache[homePath];
        delete require.cache[homePath];
        let applyHome: any;
        try {
            applyHome = require(homePath).apply;
        } finally {
            Module._load = originalLoad;
            if (savedCache) require.cache[homePath] = savedCache;
            else delete require.cache[homePath];
        }

        applyHome({
            Route: (name: string, _path: string, Cls: unknown) => routes.set(name, Cls),
            on: () => {},
        });

        const DomainCls = routes.get('home_domain');
        const dh = new DomainCls();
        dh.user = { _id: 9, pinnedDomains: ['schoolA'] };
        await dh.postStar({}, 'schoolA', true);
        expect(setByIdCalls[0].patch.pinnedDomains).to.deep.equal(['schoolA']);
        expect(setByIdCalls[0].awaited).to.equal(true);

        await dh.postStar({}, 'schoolA', false);
        expect(setByIdCalls[1].patch.pinnedDomains).to.deep.equal([]);
        expect(setByIdCalls[1].awaited).to.equal(true);

        const MsgCls = routes.get('home_messages');
        const mh = new MsgCls();
        mh.user = { _id: 9 };
        let err: unknown;
        try {
            await mh.postDeleteMessage({}, new ObjectId());
        } catch (e) {
            err = e;
        }
        expect(err).to.be.instanceOf(NotFoundError);
    });

    it('adds ip:: prefix in script/blacklist.ts', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const added: string[] = [];
        let scriptFn: any;
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../model/blacklist') {
                return { __esModule: true, default: { add: async (id: string) => { added.push(id); } } };
            }
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => ({ find: () => ({ toArray: async () => [] }) }),
                    },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const blPath = require.resolve('../src/script/blacklist.ts');
        const savedCache = require.cache[blPath];
        delete require.cache[blPath];
        try {
            const { apply } = require(blPath);
            apply({ addScript: (_n: string, _d: string, _s: any, fn: any) => { scriptFn = fn; } });
        } finally {
            Module._load = originalLoad;
            if (savedCache) require.cache[blPath] = savedCache;
            else delete require.cache[blPath];
        }
        await scriptFn({ address: '10.0.0.5', dryrun: false }, () => {});
        expect(added).to.deep.equal(['ip::10.0.0.5']);
    });

    it('restores independent oldValue per property in framework _applyMixin', () => {
        const { WebService } = require('../../../framework/framework/server.ts');
        let cleanup!: () => void;
        const fakeServer = Object.create(WebService.prototype);
        fakeServer.ctx = {
            effect(cb: () => () => void) {
                cleanup = cb();
            },
        };
        class Target {
            a() { return 'orig-a'; }
            b() { return 'orig-b'; }
        }
        const origA = Target.prototype.a;
        const origB = Target.prototype.b;

        fakeServer._applyMixin(Target, {
            a: () => 'new-a',
            b: () => 'new-b',
            c: () => 'new-c',
        });
        expect((Target.prototype as any).a()).to.equal('new-a');
        expect((Target.prototype as any).b()).to.equal('new-b');
        expect((Target.prototype as any).c()).to.equal('new-c');

        cleanup();
        expect(Target.prototype.a).to.equal(origA);
        expect(Target.prototype.b).to.equal(origB);
        expect('c' in Target.prototype).to.equal(false);
    });

    it('uses single reconnect timer on error+close and clears timers on dispose in hydrojudge hosts', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const createdSockets: Array<EventEmitter & { send: (d: string) => void; close: () => void; readyState: number }> = [];

        class FakeWS extends EventEmitter {
            static OPEN = 1;
            readyState = 1;
            send() {}
            close() { this.readyState = 3; }
            constructor() {
                super();
                createdSockets.push(this as any);
            }
        }

        const scheduledTimeouts: Array<() => void> = [];
        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        let clearedTimeouts = 0;

        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === 'ws') return FakeWS;
            return originalLoad.call(this, request, parent, main);
        };
        const hydroHostPath = require.resolve('../../hydrojudge/src/hosts/hydro.ts');
        const vj4HostPath = require.resolve('../../hydrojudge/src/hosts/vj4.ts');
        const savedHydro = require.cache[hydroHostPath];
        const savedVj4 = require.cache[vj4HostPath];
        delete require.cache[hydroHostPath];
        delete require.cache[vj4HostPath];
        let HydroHost: any;
        let Vj4Host: any;
        try {
            HydroHost = require(hydroHostPath).default;
            Vj4Host = require(vj4HostPath).default;
        } finally {
            Module._load = originalLoad;
            if (savedHydro) require.cache[hydroHostPath] = savedHydro;
            else delete require.cache[hydroHostPath];
            if (savedVj4) require.cache[vj4HostPath] = savedVj4;
            else delete require.cache[vj4HostPath];
        }

        (global as any).setTimeout = (fn: () => void) => {
            scheduledTimeouts.push(fn);
            return { id: scheduledTimeouts.length };
        };
        (global as any).clearTimeout = () => {
            clearedTimeouts += 1;
        };
        try {
            const host = new HydroHost({ server_url: 'http://localhost:8888/', cookie: 'sid=abc;', noStatus: true, host: 'test' });
            const connectPromise = host.consume({ add: () => {} });
            const ws = createdSockets[0];
            ws.emit('open');
            await connectPromise;

            ws.emit('error', new Error('network reset'));
            ws.emit('close', 1006, Buffer.from('abnormal'));
            expect(scheduledTimeouts).to.have.lengthOf(1);

            host.dispose();
            expect(clearedTimeouts).to.equal(1);

            const vj4 = new Vj4Host({ server_url: 'http://localhost:8888/', cookie: 'sid=abc;', noStatus: true, host: 'test' });
            vj4.get = async () => ({ body: { entropy: 'test-entropy' } });
            const vj4Promise = vj4.consume({ add: () => {} });
            await Promise.resolve();
            const vj4Ws = createdSockets[1];
            vj4Ws.emit('open');
            await vj4Promise;
            vj4Ws.emit('error', new Error('vj4 reset'));
            vj4Ws.emit('close', 1006, Buffer.from('abnormal'));
            expect(scheduledTimeouts).to.have.lengthOf(2);
            vj4.dispose();
            expect(clearedTimeouts).to.equal(2);
        } finally {
            global.setTimeout = origSetTimeout;
            global.clearTimeout = origClearTimeout;
        }
    });

    it('filters hack rejudge candidates via filterRejudgeRecords and logs errors explicitly in handler/judge.ts', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const listeners: Record<string, Function> = {};
        const judgeCalls: any[] = [];
        const filterCalls: any[] = [];
        const loggedErrors: any[] = [];
        const recordUpdates: any[] = [];
        const r1 = new ObjectId();
        const r2 = new ObjectId();
        let shouldThrowStorage = false;
        const pdoc = { config: 'subtasks:\n  - score: 100\n    cases: []\n' };

        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../model/storage') {
                return {
                    __esModule: true,
                    default: {
                        get: async () => {
                            if (shouldThrowStorage) throw new Error('storage read failed');
                            return Buffer.from('hack-input');
                        },
                    },
                };
            }
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        addTestdata: async () => {},
                        updateStatus: async () => ({ updated: false, firstAccepted: false }),
                        incMany: async () => {},
                        get: async () => pdoc,
                    },
                };
            }
            if (request === '../model/contest') {
                return {
                    updateStatus: async () => {},
                    runWithBalloonScheduler: async (_s: unknown, fn: () => Promise<unknown>) => fn(),
                };
            }
            if (request === '../model/domain') {
                return { __esModule: true, default: { incUserInDomain: async () => {} } };
            }
            if (request === '../service/bus') {
                return { __esModule: true, default: { broadcast() {}, parallel: async () => undefined } };
            }
            if (request === '../model/record') {
                return {
                    __esModule: true,
                    default: {
                        RECORD_GENERATE: new ObjectId(),
                        RECORD_PRETEST: new ObjectId(),
                        RECORD_VERIFY: new ObjectId(),
                        getMulti: () => ({
                            project: () => ({
                                toArray: async () => [
                                    { _id: r1, contest: undefined },
                                    { _id: r2, contest: new ObjectId() },
                                ],
                            }),
                        }),
                        submissionPriority: async () => -5000,
                        judge: async (...args: any[]) => { judgeCalls.push(args); },
                        update: async (...args: any[]) => {
                            recordUpdates.push(args);
                            return { _id: args[1], domainId: args[0], pid: 1001, uid: 7, status: STATUS.STATUS_HACK_SUCCESSFUL, score: 0, files: { hack: 'h1#in' } };
                        },
                    },
                };
            }
            if (request === '../lib/rejudge-eligibility') {
                return {
                    filterRejudgeRecords: async (domainId: string, candidates: any[], opts: any) => {
                        filterCalls.push({ domainId, candidates, opts });
                        return { eligible: [candidates[0]], skippedEndedContest: 1, skippedLockedLegacy: 0 };
                    },
                };
            }
            if (request === '../logger') {
                return {
                    Logger: class {
                        info() {}
                        warn() {}
                        debug() {}
                        error(...args: any[]) { loggedErrors.push(args); }
                    },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const judgePath = require.resolve('../src/handler/judge.ts');
        const savedJudge = require.cache[judgePath];
        delete require.cache[judgePath];
        let JudgeResultCallbackContextCtor: any;
        try {
            const { apply, JudgeResultCallbackContext } = require(judgePath);
            JudgeResultCallbackContextCtor = JudgeResultCallbackContext;
            apply({
                Route: () => {},
                Connection: () => {},
                on: (event: string, fn: Function) => { listeners[event] = fn; },
            });
        } finally {
            Module._load = originalLoad;
            if (savedJudge) require.cache[judgePath] = savedJudge;
            else delete require.cache[judgePath];
        }

        const rdoc = { _id: new ObjectId(), domainId: 'system', pid: 1001, uid: 7, status: STATUS.STATUS_HACK_SUCCESSFUL, files: { hack: 'h1#in' } };
        await listeners['record/judge'](rdoc, {}, pdoc, { next: () => {} });
        expect(filterCalls).to.have.lengthOf(1);
        expect(filterCalls[0].opts).to.deep.equal({ skipEndedContests: true });
        expect(judgeCalls).to.have.lengthOf(1);
        expect(judgeCalls[0][1]).to.deep.equal([r1]);

        shouldThrowStorage = true;
        const dispose = (global.app as any).on('record/judge', listeners['record/judge']);
        const prevBroadcast = (global.app as any).broadcast;
        (global.app as any).broadcast = () => {};
        try {
            const cb = new JudgeResultCallbackContextCtor({ broadcast() {} }, {
                _id: new ObjectId(),
                priority: 0,
                type: 'judge',
                domainId: 'system',
                rid: rdoc._id,
                meta: {},
            });
            await cb.end({ status: STATUS.STATUS_HACK_SUCCESSFUL, score: 0 });
            expect(loggedErrors).to.have.lengthOf(1);
            const hackFailureWrite = recordUpdates.find((call) => call[3]?.judgeTexts?.message === 'Unable to apply hack: {0}');
            expect(hackFailureWrite, 'record/judge catch must persist hack failure message after end() closes context').to.not.equal(undefined);
        } finally {
            (global.app as any).broadcast = prevBroadcast;
            dispose();
        }
    });

    it('counts STATUS_IGNORED as IGN, buckets >100 scores into s100, and zeros stale problems and users in problemStat.ts', async () => {
        const pipeline = buildProblemStatPipeline();
        expect(pipeline[0].$match.status).to.deep.equal({ $ne: STATUS.STATUS_CANCELED });
        expect(pipeline[1].$group.IGN).to.deep.equal({ $sum: { $cond: [{ $eq: ['$status', STATUS.STATUS_IGNORED] }, 1, 0] } });
        expect(pipeline[1].$group.s100).to.deep.equal({ $sum: { $cond: [{ $gte: ['$score', 100] }, 1, 0] } });
        expect(pipeline[1].$group.s99).to.deep.equal({
            $sum: { $cond: [{ $and: [{ $gte: ['$score', 99] }, { $lt: ['$score', 100] }] }, 1, 0] },
        });

        const Module = require('module');
        const originalLoad = Module._load;
        const docUpdates: Array<{ filter: any; update: any }> = [];
        const userUpdates: Array<{ filter: any; update: any }> = [];
        const makeBulk = (sink: Array<{ filter: any; update: any }>) => {
            const batches: any[] = [];
            return {
                batches,
                get length() {
                    return batches.length;
                },
                find(filter: any) {
                    return {
                        updateOne(update: any) {
                            batches.push({ filter, update });
                        },
                    };
                },
                async execute() {
                    sink.push(...batches);
                },
            };
        };
        async function* asyncOf<T>(items: T[]) {
            for (const item of items) yield item;
        }
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection(name: string) {
                            if (name === 'record') {
                                return {
                                    aggregate: (p: any[]) => {
                                        if (p[1]?.$group?.s100) {
                                            return asyncOf([{ _id: { domainId: 'd1', pid: 1 }, nSubmit: 2, nAccept: 1, AC: 1, WA: 1, TLE: 0, MLE: 0, RE: 0, SE: 0, IGN: 0, CE: 0, s100: 1 }]);
                                        }
                                        return asyncOf([{ _id: { domainId: 'd1', uid: 7 }, nSubmit: 3, nAccept: 2 }]);
                                    },
                                };
                            }
                            if (name === 'document') {
                                return {
                                    initializeUnorderedBulkOp: () => makeBulk(docUpdates),
                                    find: () => asyncOf([
                                        { domainId: 'd1', docId: 1 },
                                        { domainId: 'd1', docId: 2 },
                                    ]),
                                };
                            }
                            if (name === 'domain.user') {
                                return {
                                    initializeUnorderedBulkOp: () => makeBulk(userUpdates),
                                    find: () => asyncOf([
                                        { domainId: 'd1', uid: 7 },
                                        { domainId: 'd1', uid: 8 },
                                    ]),
                                };
                            }
                            return {};
                        },
                    },
                };
            }
            if (request === '../model/document') {
                return {
                    TYPE_PROBLEM: 10,
                    TYPE_PROBLEM_SOLUTION: 20,
                    coll: { aggregate: () => asyncOf([]) },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const psPath = require.resolve('../src/script/problemStat.ts');
        const savedPs = require.cache[psPath];
        delete require.cache[psPath];
        let psMod: typeof import('../src/script/problemStat');
        try {
            psMod = require(psPath);
        } finally {
            Module._load = originalLoad;
            if (savedPs) require.cache[psPath] = savedPs;
            else delete require.cache[psPath];
        }

        await psMod.pdoc(() => {});
        expect(docUpdates).to.have.lengthOf(2);
        expect(docUpdates[0].filter.docId).to.equal(1);
        expect(docUpdates[0].update.$set.stats.s100).to.equal(1);
        expect(docUpdates[1].filter.docId).to.equal(2);
        expect(docUpdates[1].update.$set).to.deep.equal({ nSubmit: 0, nAccept: 0, stats: {} });

        await psMod.udoc(() => {});
        expect(userUpdates).to.have.lengthOf(2);
        expect(userUpdates[0].filter.uid).to.equal(7);
        expect(userUpdates[0].update.$set).to.deep.equal({ nSubmit: 3, nAccept: 2, nLiked: 0 });
        expect(userUpdates[1].filter.uid).to.equal(8);
        expect(userUpdates[1].update.$set).to.deep.equal({ nSubmit: 0, nAccept: 0, nLiked: 0 });
    });
});
