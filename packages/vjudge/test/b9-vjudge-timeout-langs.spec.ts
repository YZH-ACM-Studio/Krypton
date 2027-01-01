import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import yaml from 'js-yaml';
import { STATUS } from '@hydrooj/common';

const Module = require('node:module');

interface RequestCapture {
    method: 'get' | 'post';
    url: string;
    timeoutArg: unknown;
}

interface LoadedVJudge {
    fetchMod: typeof import('../src/fetch');
    indexMod: typeof import('../src/index');
    codeforcesMod: typeof import('../src/providers/codeforces');
    hduojMod: typeof import('../src/providers/hduoj');
    spojMod: typeof import('../src/providers/spoj');
    yacsMod: typeof import('../src/providers/yacs');
    hustojMod: typeof import('../src/providers/hustoj');
    csgojMod: typeof import('../src/providers/csgoj');
    pojMod: typeof import('../src/providers/poj');
    requestCaptures: RequestCapture[];
    systemState: {
        store: Map<string, any>;
        setDelayMs: number;
        failNextSetError: Error | null;
        setCalls: number;
    };
    loggedErrors: string[];
    judgeContexts: Array<{
        nextEvents: any[];
        endEvents: any[];
        awaitingEnd: boolean;
    }>;
    cleanup: () => void;
}

function loadVJudgeIsolated(): LoadedVJudge {
    const paths = [
        '../src/fetch.ts',
        '../src/index.ts',
        '../src/verdict.ts',
        '../src/providers/index.ts',
        '../src/providers/codeforces.ts',
        '../src/providers/hduoj.ts',
        '../src/providers/spoj.ts',
        '../src/providers/yacs.ts',
        '../src/providers/hustoj.ts',
        '../src/providers/csgoj.ts',
        '../src/providers/poj.ts',
        '../src/providers/uoj.ts',
    ].map((p) => require.resolve(p));

    const prevCache = new Map<string, NodeModule | undefined>();
    for (const p of paths) prevCache.set(p, require.cache[p]);

    const prevHydro = (global as any).Hydro;
    (global as any).Hydro = {
        ...(prevHydro || {}),
        version: {
            hydrooj: '5.0.0-test',
            vjudge: '1.0.0-test',
        },
    };

    const requestCaptures: RequestCapture[] = [];
    const loggedErrors: string[] = [];
    const judgeContexts: LoadedVJudge['judgeContexts'] = [];
    const systemState = {
        store: new Map<string, any>([['hydrooj.langs', '']]),
        setDelayMs: 0,
        failNextSetError: null as Error | null,
        setCalls: 0,
    };

    const makeSuperagentReq = (method: 'get' | 'post', url: string) => {
        const cap: RequestCapture = { method, url, timeoutArg: undefined };
        requestCaptures.push(cap);
        const req: any = {
            timeout(arg: unknown) {
                cap.timeoutArg = arg;
                return req;
            },
            set() {
                return req;
            },
            type() {
                return req;
            },
            proxy() {
                return req;
            },
            query() {
                return req;
            },
            buffer() {
                return req;
            },
            charset() {
                return req;
            },
            send() {
                return Promise.resolve({ text: '', body: {}, header: {}, headers: {} });
            },
        };
        return req;
    };

    class FakeJudgeResultCallbackContext {
        awaitingEnd = true;
        nextEvents: any[] = [];
        endEvents: any[] = [];
        writeFailed = false;

        constructor() {
            judgeContexts.push(this);
        }

        async next(payload: any) {
            this.nextEvents.push(payload);
        }

        async end(payload: any) {
            this.awaitingEnd = false;
            this.endEvents.push(payload);
        }

        async markWriteFailed() {
            this.writeFailed = true;
        }

        then(resolve: (val?: unknown) => void) {
            return Promise.resolve().then(() => resolve());
        }
    }

    const hydroojMock = {
        _: {
            defaultsDeep: (target: any, ...sources: any[]) => Object.assign({}, target, ...sources),
        },
        buildContent: (v: any) => JSON.stringify(v),
        db: {
            collection: () => ({
                find: () => ({ toArray: async () => [] }),
                updateOne: async () => ({}),
            }),
        },
        DomainModel: { coll: { find: () => ({ toArray: async () => [] }), updateMany: async () => ({}) } },
        htmlEncode: (s: string) => s,
        JudgeResultCallbackContext: FakeJudgeResultCallbackContext,
        Logger: class Logger {
            debug() {}
            info() {}
            warn() {}
            success() {}
            error(...args: any[]) {
                loggedErrors.push(args.map(String).join(' '));
            }
        },
        md5: (s: string) => s,
        parseMemoryMB: (v: any) => Number.parseFloat(String(v)) || 0,
        parseTimeMS: (v: any) => Number.parseFloat(String(v)) || 0,
        ProblemModel: {},
        randomstring: () => 'abcdefgh',
        RecordModel: { coll: { updateMany: async () => ({}) } },
        Service: class Service {
            ctx: any;
            constructor(ctx: any) {
                this.ctx = ctx;
            }
        },
        SettingModel: {
            langs: {},
        },
        sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
        SolutionModel: {},
        STATUS,
        superagent: {
            get: (url: string) => makeSuperagentReq('get', url),
            post: (url: string) => makeSuperagentReq('post', url),
        },
        SystemModel: {
            get: (key: string) => systemState.store.get(key),
            async set(key: string, value: any) {
                systemState.setCalls += 1;
                if (systemState.setDelayMs > 0) {
                    await new Promise<void>((resolve) => setTimeout(resolve, systemState.setDelayMs));
                }
                if (systemState.failNextSetError) {
                    const err = systemState.failNextSetError;
                    systemState.failNextSetError = null;
                    throw err;
                }
                systemState.store.set(key, value);
                return value;
            },
        },
        TaskModel: {
            consume: () => ({ destroy() {} }),
        },
        Time: {
            hour: 3600_000,
            week: 7 * 24 * 3600_000,
        },
        yaml,
    };

    const originalLoad = Module._load;
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') return hydroojMock;
        if (request === 'superagent-proxy' || request === 'superagent-charset') return () => {};
        return originalLoad.call(this, request, parent, isMain);
    };

    for (const p of paths) delete require.cache[p];

    let loaded!: Omit<LoadedVJudge, 'cleanup' | 'requestCaptures' | 'systemState' | 'loggedErrors' | 'judgeContexts'>;
    try {
        loaded = {
            fetchMod: require(paths[0]),
            indexMod: require(paths[1]),
            codeforcesMod: require(paths[4]),
            hduojMod: require(paths[5]),
            spojMod: require(paths[6]),
            yacsMod: require(paths[7]),
            hustojMod: require(paths[8]),
            csgojMod: require(paths[9]),
            pojMod: require(paths[10]),
        };
    } finally {
        Module._load = originalLoad;
    }

    return {
        ...loaded,
        requestCaptures,
        systemState,
        loggedErrors,
        judgeContexts,
        cleanup() {
            for (const p of paths) {
                const prev = prevCache.get(p);
                if (prev) require.cache[p] = prev;
                else delete require.cache[p];
            }
            if (prevHydro === undefined) delete (global as any).Hydro;
            else (global as any).Hydro = prevHydro;
        },
    };
}

describe('ARCH-090 & ARCH-091 vjudge HTTP timeouts, bounded polling, judge timeout, and serialized updateLangs', () => {
    let activeCleanup: (() => void) | null = null;

    afterEach(() => {
        activeCleanup?.();
        activeCleanup = null;
    });

    it('attaches default { response: 15000, deadline: 60000 } timeout to BasicFetcher get/post and allows account/call overrides', () => {
        const env = loadVJudgeIsolated();
        activeCleanup = env.cleanup;

        const fakeLogger = { debug() {}, info() {}, warn() {}, error() {} } as any;
        const defaultFetcher = new env.fetchMod.BasicFetcher(
            { _id: '1', type: 'codeforces', handle: 'bot', password: 'pw' },
            'https://example.com',
            'form',
            fakeLogger,
        );

        defaultFetcher.get('/status');
        defaultFetcher.post('/submit');
        assert.deepEqual(env.requestCaptures[0].timeoutArg, { response: 15000, deadline: 60000 });
        assert.deepEqual(env.requestCaptures[1].timeoutArg, { response: 15000, deadline: 60000 });

        // Account-level override
        const customAccountFetcher = new env.fetchMod.BasicFetcher(
            { _id: '2', type: 'codeforces', handle: 'bot2', password: 'pw', timeout: { response: 5000, deadline: 12000 } } as any,
            'https://example.com',
            'form',
            fakeLogger,
        );
        customAccountFetcher.get('/status');
        assert.deepEqual(env.requestCaptures[2].timeoutArg, { response: 5000, deadline: 12000 });

        // Per-call override wins over account/default timeout
        customAccountFetcher.get('/fast', { response: 2000, deadline: 4000 });
        customAccountFetcher.post('/fast', 'json', 3500);
        assert.deepEqual(env.requestCaptures[3].timeoutArg, { response: 2000, deadline: 4000 });
        assert.equal(env.requestCaptures[4].timeoutArg, 3500);
    });

    it('enforces max poll attempts across Codeforces, HDUOJ, SPOJ, YACS (without empty next spam), HUSTOJ, and XJOI', async () => {
        const env = loadVJudgeIsolated();
        activeCleanup = env.cleanup;
        const noopSave = async () => {};

        // 1) CodeforcesProvider stuck in body.waiting === 'true'
        const CodeforcesProvider = env.codeforcesMod.default;
        const cf = new CodeforcesProvider(
            { _id: 'cf', type: 'codeforces', handle: 'h', password: 'p', pollIntervalMs: 0, maxPollAttempts: 3 } as any,
            noopSave,
        );
        let cfPolls = 0;
        cf.post = (() => ({
            set() {
                return this;
            },
            async send() {
                cfPolls += 1;
                return { body: { waiting: 'true', testCount: 0 } };
            },
        })) as any;
        let cfEnded = false;
        // Provide Math.sum used by codeforces.ts
        const prevMathSum = (Math as any).sum;
        (Math as any).sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0);
        try {
            await cf.waitForSubmission('12345', async () => {}, async () => {
                cfEnded = true;
            });
        } finally {
            if (prevMathSum === undefined) delete (Math as any).sum;
            else (Math as any).sum = prevMathSum;
        }
        assert.equal(cfPolls, 3);
        assert.equal(cfEnded, false);

        // 2) HDUOJProvider stuck in Running / STATUS_JUDGING
        const HDUOJProvider = env.hduojMod.default;
        const hdu = new HDUOJProvider(
            { _id: 'hdu', type: 'hduoj', handle: 'h', password: 'p', pollIntervalMs: 0, maxPollAttempts: 3 } as any,
            noopSave,
        );
        let hduPolls = 0;
        hdu.get = (async () => {
            hduPolls += 1;
            return {
                text: '<div id="fixed_table"><table><tbody><tr></tr><tr></tr><tr><td>1</td><td>2</td><td><font>Running</font></td><td></td><td>0ms</td><td>0K</td></tr></tbody></table></div>',
            };
        }) as any;
        let hduEnded = false;
        await hdu.waitForSubmission('100', async () => {}, async () => {
            hduEnded = true;
        });
        assert.equal(hduPolls, 3);
        assert.equal(hduEnded, false);

        // 3) SPOJProvider stuck without final='1'
        const SPOJProvider = env.spojMod.default;
        const spoj = new SPOJProvider(
            { _id: 'spoj', type: 'spoj', handle: 'h', password: 'p', pollIntervalMs: 0, maxPollAttempts: 3 } as any,
            noopSave,
        );
        let spojPolls = 0;
        spoj.get = (async () => {
            spojPolls += 1;
            return { text: '<td id="statusres_777" final="0">running..</td>' };
        }) as any;
        let spojEnded = false;
        await spoj.waitForSubmission('777', async () => {}, async () => {
            spojEnded = true;
        });
        assert.equal(spojPolls, 3);
        assert.equal(spojEnded, false);

        // 4) YACSProvider stuck in STATUS_JUDGING with empty cases -> bounded polls AND zero next() calls
        const YACSProvider = env.yacsMod.default;
        const yacs = new YACSProvider(
            { _id: 'yacs', type: 'yacs', handle: 'h', password: 'p', pollIntervalMs: 0, maxPollAttempts: 3 } as any,
            noopSave,
        );
        let yacsPolls = 0;
        let yacsNextCalls = 0;
        let yacsEnded = false;
        yacs.getData = (async () => {
            yacsPolls += 1;
            return {
                submission: {
                    finalStatus: '正在评测',
                    finalScoreGet: 0,
                    finalTaskList: [{ dataPointList: [{ status: '正在评测', scoreGet: 0 }] }],
                },
            };
        }) as any;
        await yacs.waitForSubmission(
            '999',
            async () => {
                yacsNextCalls += 1;
            },
            async () => {
                yacsEnded = true;
            },
        );
        assert.equal(yacsPolls, 3);
        assert.equal(yacsNextCalls, 0, 'YACS must not call next() when cases is empty');
        assert.equal(yacsEnded, false);

        // 5) HUSTOJ stuck in Pending
        const hust = new env.hustojMod.HUSTOJ(
            { _id: 'hust', type: 'hustoj', handle: 'h', password: 'p', pollIntervalMs: 0, maxPollAttempts: 3 } as any,
            noopSave,
        );
        let hustPolls = 0;
        hust.get = (async () => {
            hustPolls += 1;
            return {
                text: '<tr class="evenrow"><td>555</td><td>u</td><td>p</td><td><font color="gray">Pending</font></td><td>0<font color="red">kb</font></td><td>0<font color="red">ms</font></td></tr>',
            };
        }) as any;
        let hustEnded = false;
        await hust.waitForSubmission('555', () => {}, () => {
            hustEnded = true;
        });
        assert.equal(hustPolls, 4, 'initial fetch + 3 bounded retries');
        assert.equal(hustEnded, false);

        // 6) XJOI stuck in Pending
        const xjoi = new env.hustojMod.XJOI(
            { _id: 'xjoi', type: 'xjoi', handle: 'h', password: 'p', pollIntervalMs: 0, maxPollAttempts: 3 } as any,
            noopSave,
        );
        let xjoiPolls = 0;
        xjoi.get = (async () => {
            xjoiPolls += 1;
            return { text: '<textarea rows="10">Pending\n</textarea>' };
        }) as any;
        let xjoiEnded = false;
        await xjoi.waitForSubmission('666', () => {}, () => {
            xjoiEnded = true;
        });
        assert.equal(xjoiPolls, 4, 'initial fetch + 3 bounded retries');
        assert.equal(xjoiEnded, false);
    });

    it('AccountService.judge enforces outer waitTimeoutMs and prevents late zombie callbacks from rewriting terminal state', async () => {
        const env = loadVJudgeIsolated();
        activeCleanup = env.cleanup;

        let capturedEnd: ((data: any) => any) | null = null;
        let capturedNext: ((data: any) => any) | null = null;

        class HangingProvider {
            async ensureLogin() {
                return false;
            }

            async getProblem() {
                return null as any;
            }

            async listProblem() {
                return [];
            }

            async submitProblem() {
                return 'remote-1';
            }

            async waitForSubmission(_rid: string, next: any, end: any) {
                capturedNext = next;
                capturedEnd = end;
                // Intentionally never resolves
                return await new Promise<void>(() => {});
            }
        }

        const svc = new env.indexMod.AccountService(
            HangingProvider as any,
            { _id: 'acc-hang', type: 'hanging', handle: 'h', password: 'p', waitTimeoutMs: 25 } as any,
            {} as any,
        );
        const start = Date.now();
        await svc.judge({ rid: 'local-1', target: 'P1000', lang: 'cc', code: 'int main(){}', config: {} });
        const elapsed = Date.now() - start;

        assert.ok(elapsed < 1000, `judge() must terminate promptly after waitTimeoutMs, took ${elapsed}ms`);
        assert.ok(capturedEnd, 'waitForSubmission must have been invoked');
        assert.equal(env.judgeContexts.length, 1);
        const ctx = env.judgeContexts[0];
        assert.equal(ctx.endEvents.length, 1);
        assert.equal(ctx.endEvents[0].status, STATUS.STATUS_SYSTEM_ERROR);
        assert.match(ctx.endEvents[0].message, /timed out/i);

        // Late zombie calls after timeout must be ignored (cannot overwrite terminal state)
        const nextCountBefore = ctx.nextEvents.length;
        await capturedNext?.({ status: STATUS.STATUS_JUDGING });
        await capturedEnd?.({ status: STATUS.STATUS_ACCEPTED, score: 100 });
        assert.equal(ctx.nextEvents.length, nextCountBefore);
        assert.equal(ctx.endEvents.length, 1);
    });

    it('serializes concurrent VJudgeService.updateLangs calls via langUpdateQueue so csgoj and poj mappings never overwrite each other', async () => {
        const env = loadVJudgeIsolated();
        activeCleanup = env.cleanup;

        // Simulate realistic async SystemModel.set where cache updates only after DB round-trip
        env.systemState.setDelayMs = 15;
        env.systemState.store.set(
            'hydrooj.langs',
            yaml.dump({
                c: { display: 'C', execute: '/usr/bin/gcc' },
                java: { display: 'Java', execute: '/usr/bin/java' },
            }),
        );

        const fakeCtx: any = {
            effect(fn: () => () => void) {
                fn();
            },
            interval() {},
        };
        const service = new env.indexMod.VJudgeService(fakeCtx);

        // Register csgoj and poj back-to-back on the exact same tick (matching apply() startup loop)
        service.addProvider('csgoj', env.csgojMod.default as any);
        service.addProvider('poj', env.pojMod.default as any);

        // Queue a follow-up no-op update to wait for the entire serial chain to drain
        await service.updateLangs('sentinel', {});

        const parsed = yaml.load(env.systemState.store.get('hydrooj.langs')) as Record<string, any>;
        assert.equal(parsed.c.validAs.csgoj, '0', 'csgoj c mapping must be preserved');
        assert.equal(parsed.c.validAs.poj, '1', 'poj c mapping must be preserved');
        assert.equal(parsed.java.validAs.csgoj, '3', 'csgoj java mapping must be preserved');
        assert.equal(parsed.java.validAs.poj, '2', 'poj java mapping must be preserved');
        assert.equal(parsed['cc.cc17o2'].validAs.csgoj, '1');
        assert.equal(parsed['cc.cc98'].validAs.poj, '0');
        assert.equal(parsed.go.validAs.csgoj, '17');
        assert.equal(parsed.pas.validAs.poj, '3');

        // Error in one queued update logs cleanly and does NOT poison subsequent queued updates
        env.systemState.failNextSetError = new Error('transient mongo error');
        const failingPromise = service.updateLangs('broken', { rust: { display: 'Rust', key: '99' } });
        const recoveryPromise = service.updateLangs('recovered', { kotlin: { display: 'Kotlin', key: '88' } });

        await assert.rejects(failingPromise, /transient mongo error/);
        await recoveryPromise;

        assert.ok(
            env.loggedErrors.some((msg) => msg.includes('broken')),
            'failed updateLangs call must log error cleanly',
        );
        const afterRecovery = yaml.load(env.systemState.store.get('hydrooj.langs')) as Record<string, any>;
        assert.equal(afterRecovery.kotlin.validAs.recovered, '88', 'queue must continue cleanly after an error');
    });

    it('cancels pending AccountService startup on stop() and cleans up timer, consumer, api, and pool entry on effect dispose (#49:T04C-7)', async () => {
        const indexPath = require.resolve('../src/index.ts');
        const originalLoad = Module._load;
        const prevCache = new Map<string, NodeModule | undefined>();
        const cachePaths = [
            '../src/fetch.ts',
            '../src/index.ts',
            '../src/verdict.ts',
            '../src/providers/index.ts',
            '../src/providers/codeforces.ts',
            '../src/providers/hduoj.ts',
            '../src/providers/spoj.ts',
            '../src/providers/yacs.ts',
            '../src/providers/hustoj.ts',
            '../src/providers/csgoj.ts',
            '../src/providers/poj.ts',
            '../src/providers/uoj.ts',
        ].map((p) => require.resolve(p));
        for (const p of cachePaths) prevCache.set(p, require.cache[p]);
        const prevHydro = (global as any).Hydro;

        const origSetInterval = global.setInterval;
        const origClearInterval = global.clearInterval;
        const intervals = new Map<number, () => void>();
        let nextIntervalId = 1;
        let clearedCount = 0;
        let consumeCalls = 0;
        let destroyCalls = 0;
        let apiStopCalls = 0;
        let loginRejectsOnInterval = false;

        const hydroojStub = {
            _: { defaultsDeep: (target: any, ...sources: any[]) => Object.assign({}, target, ...sources) },
            buildContent: (v: any) => JSON.stringify(v),
            Context: class {},
            db: { collection: () => ({ find: () => ({ toArray: async () => [] }), updateOne: async () => ({}) }) },
            DomainModel: { coll: { find: () => ({ toArray: async () => [] }), updateMany: async () => ({}) } },
            htmlEncode: (s: string) => s,
            JudgeResultCallbackContext: class {},
            Logger: class { debug() {} info() {} warn() {} error() {} },
            md5: (s: string) => s,
            parseMemoryMB: (v: any) => Number.parseFloat(String(v)) || 0,
            parseTimeMS: (v: any) => Number.parseFloat(String(v)) || 0,
            ProblemModel: {},
            randomstring: () => 'abcdefgh',
            RecordModel: { coll: { updateMany: async () => ({}) } },
            Service: class {
                constructor(public ctx: any) {}
            },
            SettingModel: { langs: {} },
            sleep: async () => undefined,
            SolutionModel: {},
            STATUS,
            SystemModel: { get: () => '', set: async () => undefined },
            superagent: { get: () => ({}), post: () => ({}) },
            TaskModel: {
                consume() {
                    consumeCalls += 1;
                    return { destroy() { destroyCalls += 1; } };
                },
            },
            Time: { hour: 3600_000, week: 7 * 24 * 3600_000 },
            yaml,
        };

        let loginGate = Promise.withResolvers<boolean>();
        class LifecycleProvider {
            async ensureLogin() {
                if (loginRejectsOnInterval) throw new Error('periodic login boom');
                return await loginGate.promise;
            }

            async stop() {
                apiStopCalls += 1;
            }
        }

        const unhandled: unknown[] = [];
        const onUnhandled = (err: unknown) => { unhandled.push(err); };
        process.on('unhandledRejection', onUnhandled);

        (global as any).setInterval = ((fn: () => void) => {
            const id = nextIntervalId++;
            intervals.set(id, fn);
            return id;
        }) as unknown as typeof setInterval;
        (global as any).clearInterval = ((id: number) => {
            clearedCount += 1;
            intervals.delete(id);
        }) as unknown as typeof clearInterval;

        try {
            (global as any).Hydro = { version: { hydrooj: '5.0.0-test', vjudge: '1.0.0-test' } };
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (request === 'hydrooj') return hydroojStub;
                if (request === 'superagent-proxy' || request === 'superagent-charset') return () => {};
                return originalLoad.call(this, request, parent, isMain);
            };
            for (const p of cachePaths) delete require.cache[p];
            const indexMod = require(indexPath) as typeof import('../src/index');
            Module._load = originalLoad;

            // 1. Calling stop() before ensureLogin resolves prevents spawning interval/consumer/working
            const earlySvc = new indexMod.AccountService(
                LifecycleProvider as any,
                { _id: 'a1', type: 'life', handle: 'h1', password: 'p' },
                {} as any,
            );
            await earlySvc.stop();
            loginGate.resolve(true);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(earlySvc.stopped, true);
            assert.equal(earlySvc.working, false);
            assert.equal(consumeCalls, 0, 'stopped service must not consume tasks after late login');
            assert.equal(intervals.size, 0, 'stopped service must not create hourly interval after late login');

            // 2. Effect disposer stops service (clearing interval, destroying consumer, calling api.stop),
            // resets working=false, and deletes pool[key] so checkStatus()/sync() stop invoking it.
            loginGate = Promise.withResolvers<boolean>();
            const disposers: Array<() => void> = [];
            const fakeCtx: any = {
                effect(fn: () => () => void) {
                    const dispose = fn();
                    if (typeof dispose === 'function') disposers.push(dispose);
                },
                interval() {},
            };
            const vjudge = new indexMod.VJudgeService(fakeCtx);
            vjudge.accounts = [{ _id: 'a2', type: 'life', handle: 'h2', password: 'p' }];
            vjudge.addProvider('life', LifecycleProvider as any);

            loginGate.resolve(true);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(consumeCalls, 1);
            assert.equal(intervals.size, 1);

            // Triggering periodic login rejection must not leak unhandledRejection
            loginRejectsOnInterval = true;
            for (const fn of [...intervals.values()]) fn();
            await new Promise((resolve) => setTimeout(resolve, 10));
            assert.equal(unhandled.length, 0, 'hourly login interval rejection must be caught');

            const apiCallsBeforeDispose = apiStopCalls;
            for (const dispose of disposers) dispose();
            await new Promise((resolve) => setImmediate(resolve));

            assert.equal(clearedCount, 1, 'disposer must clear hourly login interval');
            assert.equal(intervals.size, 0);
            assert.equal(destroyCalls, 1, 'disposer must destroy TaskModel consumer');
            assert.equal(apiStopCalls, apiCallsBeforeDispose + 1, 'disposer must call api.stop() even after main() started');
            const poolEntries = await vjudge.checkStatus();
            assert.deepEqual(poolEntries, {}, 'disposer must remove service from VJudgeService pool');
        } finally {
            process.removeListener('unhandledRejection', onUnhandled);
            Module._load = originalLoad;
            global.setInterval = origSetInterval;
            global.clearInterval = origClearInterval;
            (global as any).Hydro = prevHydro;
            for (const p of cachePaths) {
                const prev = prevCache.get(p);
                if (prev) require.cache[p] = prev;
                else delete require.cache[p];
            }
        }
    });

    it('propagates judgeMaxScore from YACS finalScoreTotal and defaults to 100 for non-SE remote verdicts only', async () => {
        const env = loadVJudgeIsolated();
        activeCleanup = env.cleanup;
        const noopSave = async () => {};

        // 1) YACSProvider emits finalScoreTotal when positive, and falls back to 100 otherwise (including CE)
        const YACSProvider = env.yacsMod.default;
        const yacs = new YACSProvider(
            { _id: 'yacs-max', type: 'yacs', handle: 'h', password: 'p', pollIntervalMs: 0, maxPollAttempts: 3 } as any,
            noopSave,
        );
        const yacsEnds: any[] = [];
        yacs.getData = (async () => ({
            submission: {
                finalStatus: '答案正确',
                finalScoreGet: 300,
                finalScoreTotal: 300,
                finalTimeUsage: 12,
                finalMemoryUsage: 2048,
                finalTaskList: [{ dataPointList: [{ status: '答案正确', scoreGet: 300 }] }],
            },
        })) as any;
        await yacs.waitForSubmission('101', async () => {}, async (payload: any) => {
            yacsEnds.push(payload);
        });
        assert.equal(yacsEnds[0].status, STATUS.STATUS_ACCEPTED);
        assert.equal(yacsEnds[0].score, 300);
        assert.equal(yacsEnds[0].judgeMaxScore, 300);

        yacs.getData = (async () => ({
            submission: {
                finalStatus: '编译失败',
                finalErrorInfo: 'syntax error',
                finalScoreGet: 0,
                finalScoreTotal: 250,
                finalTaskList: [],
            },
        })) as any;
        await yacs.waitForSubmission('102', async () => {}, async (payload: any) => {
            yacsEnds.push(payload);
        });
        assert.equal(yacsEnds[1].status, STATUS.STATUS_COMPILE_ERROR);
        assert.equal(yacsEnds[1].judgeMaxScore, 250);

        yacs.getData = (async () => ({
            submission: {
                finalStatus: '部分正确',
                finalScoreGet: 40,
                finalScoreTotal: 0,
                finalTimeUsage: 10,
                finalMemoryUsage: 1024,
                finalTaskList: [{ dataPointList: [{ status: '部分正确', scoreGet: 40 }] }],
            },
        })) as any;
        await yacs.waitForSubmission('103', async () => {}, async (payload: any) => {
            yacsEnds.push(payload);
        });
        assert.equal(yacsEnds[2].status, STATUS.STATUS_WRONG_ANSWER);
        assert.equal(yacsEnds[2].judgeMaxScore, 100);

        // YACS system error ('评测机故障') and unrecognized verdict (VERDICT returns null) must omit judgeMaxScore
        yacs.getData = (async () => ({
            submission: {
                finalStatus: '评测机故障',
                finalScoreGet: 0,
                finalScoreTotal: undefined,
                finalTimeUsage: 0,
                finalMemoryUsage: 0,
                finalTaskList: [],
            },
        })) as any;
        await yacs.waitForSubmission('104', async () => {}, async (payload: any) => {
            yacsEnds.push(payload);
        });
        assert.equal(yacsEnds[3].status, STATUS.STATUS_SYSTEM_ERROR);
        assert.equal('judgeMaxScore' in yacsEnds[3], false);

        yacs.getData = (async () => ({
            submission: {
                finalStatus: '未知状态XYZ',
                finalScoreGet: 0,
                finalScoreTotal: 100,
                finalTimeUsage: 0,
                finalMemoryUsage: 0,
                finalTaskList: [],
            },
        })) as any;
        await yacs.waitForSubmission('105', async () => {}, async (payload: any) => {
            yacsEnds.push(payload);
        });
        assert.equal(yacsEnds[4].status, null);
        assert.equal('judgeMaxScore' in yacsEnds[4], false);

        // 2) AccountService.judge defaults non-SE terminal verdicts to judgeMaxScore: 100, preserves explicit positive judgeMaxScore,
        //    and omits/strips judgeMaxScore on STATUS_SYSTEM_ERROR or null/non-numeric status.
        class MockProvider {
            static mode: 'default-ac' | 'custom-yacs' | 'system-error' | 'system-error-with-max' | 'null-status' = 'default-ac';

            async ensureLogin() {
                return false;
            }

            async getProblem() {
                return null as any;
            }

            async listProblem() {
                return [];
            }

            async submitProblem() {
                return 'remote-id';
            }

            async waitForSubmission(_rid: string, _next: any, end: any) {
                if (MockProvider.mode === 'default-ac') {
                    await end({ status: STATUS.STATUS_ACCEPTED, score: 100, time: 5, memory: 1024 });
                } else if (MockProvider.mode === 'custom-yacs') {
                    await end({ status: STATUS.STATUS_ACCEPTED, score: 300, judgeMaxScore: 300, time: 5, memory: 1024 });
                } else if (MockProvider.mode === 'system-error-with-max') {
                    await end({ status: STATUS.STATUS_SYSTEM_ERROR, score: 0, judgeMaxScore: 100, message: 'remote crash' });
                } else if (MockProvider.mode === 'null-status') {
                    await end({ status: null, score: 0, judgeMaxScore: 100, message: 'unknown verdict' });
                } else {
                    await end({ status: STATUS.STATUS_SYSTEM_ERROR, message: 'remote crash' });
                }
            }
        }

        const svc = new env.indexMod.AccountService(
            MockProvider as any,
            { _id: 'acc-scale', type: 'mock', handle: 'h', password: 'p' } as any,
            {} as any,
        );

        MockProvider.mode = 'default-ac';
        await svc.judge({ rid: 'r-1', target: 'P1', lang: 'cc', code: 'int main(){}', config: {} });
        assert.equal(env.judgeContexts[0].endEvents[0].judgeMaxScore, 100);

        MockProvider.mode = 'custom-yacs';
        await svc.judge({ rid: 'r-2', target: 'P2', lang: 'cc', code: 'int main(){}', config: {} });
        assert.equal(env.judgeContexts[1].endEvents[0].judgeMaxScore, 300);

        MockProvider.mode = 'system-error';
        await svc.judge({ rid: 'r-3', target: 'P3', lang: 'cc', code: 'int main(){}', config: {} });
        assert.equal(env.judgeContexts[2].endEvents[0].status, STATUS.STATUS_SYSTEM_ERROR);
        assert.equal('judgeMaxScore' in env.judgeContexts[2].endEvents[0], false);

        MockProvider.mode = 'system-error-with-max';
        await svc.judge({ rid: 'r-4', target: 'P4', lang: 'cc', code: 'int main(){}', config: {} });
        assert.equal(env.judgeContexts[3].endEvents[0].status, STATUS.STATUS_SYSTEM_ERROR);
        assert.equal('judgeMaxScore' in env.judgeContexts[3].endEvents[0], false);

        MockProvider.mode = 'null-status';
        await svc.judge({ rid: 'r-5', target: 'P5', lang: 'cc', code: 'int main(){}', config: {} });
        assert.equal(env.judgeContexts[4].endEvents[0].status, null);
        assert.equal('judgeMaxScore' in env.judgeContexts[4].endEvents[0], false);
    });
});
