import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AggregatorRegistry } from 'prom-client';

const Module = require('node:module');

interface LoadedPromClient {
    indexMod: typeof import('../index');
    metricsMod: typeof import('../metrics');
    cleanup: () => void;
    settings: Map<string, any>;
    dbStats: {
        userEstimatedCountCalls: number;
        userCountDocumentsCalls: number;
        taskAggregateCalls: number;
    };
    superagentCalls: Array<{
        url: string;
        timeoutArg: unknown;
        authArgs: unknown[] | null;
        sentPayload: unknown;
    }>;
    setNextPostPromise: (factory: (url: string) => Promise<any>) => void;
}

function loadPromClientIsolated(): LoadedPromClient {
    const indexPath = require.resolve('../index.ts');
    const metricsPath = require.resolve('../metrics.ts');
    const prevIndex = require.cache[indexPath];
    const prevMetrics = require.cache[metricsPath];

    const settings = new Map<string, any>([
        ['prom-client.name', 'admin'],
        ['prom-client.password', 'secret'],
        ['prom-client.gateway', ''],
        ['prom-client.collect_rate', 1],
    ]);

    const dbStats = {
        userEstimatedCountCalls: 0,
        userCountDocumentsCalls: 0,
        taskAggregateCalls: 0,
    };

    const superagentCalls: LoadedPromClient['superagentCalls'] = [];
    let postFactory: (url: string) => Promise<any> = async () => ({ status: 200 });

    const hydroojMock = {
        Handler: class Handler {
            request: any = { headers: {} };
            response: any = {
                status: 200,
                body: null,
                type: '',
                headers: {} as Record<string, string>,
                addHeader(k: string, v: string) {
                    this.headers[k] = v;
                },
            };
        },
        Schema: {
            object: (v: any) => v,
            string: () => ({
                description() {
                    return this;
                },
                role() {
                    return this;
                },
                default() {
                    return this;
                },
            }),
            number: () => ({
                description() {
                    return this;
                },
                role() {
                    return this;
                },
                default() {
                    return this;
                },
            }),
        },
        SystemModel: {
            get: (key: string) => settings.get(key),
            getMany: (keys: string[]) => keys.map((k) => settings.get(k)),
        },
        db: {
            collection: (name: string) => {
                if (name === 'user') {
                    return {
                        async estimatedDocumentCount() {
                            dbStats.userEstimatedCountCalls += 1;
                            return 4200;
                        },
                        async countDocuments() {
                            dbStats.userCountDocumentsCalls += 1;
                            return 4200;
                        },
                    };
                }
                if (name === 'task') {
                    return {
                        aggregate() {
                            dbStats.taskAggregateCalls += 1;
                            return {
                                async toArray() {
                                    return [
                                        { _id: 'judge', count: 3 },
                                        { _id: 'remotejudge', count: 1 },
                                    ];
                                },
                            };
                        },
                    };
                }
                return {};
            },
        },
        superagent: {
            post: (url: string) => {
                const entry = {
                    url,
                    timeoutArg: undefined as unknown,
                    authArgs: null as unknown[] | null,
                    sentPayload: undefined as unknown,
                };
                superagentCalls.push(entry);
                const req: any = {
                    timeout(arg: unknown) {
                        entry.timeoutArg = arg;
                        return req;
                    },
                    auth(...args: unknown[]) {
                        entry.authArgs = args;
                        return req;
                    },
                    send(payload: unknown) {
                        entry.sentPayload = payload;
                        return postFactory(url);
                    },
                };
                return req;
            },
        },
    };

    const originalLoad = Module._load;
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') return hydroojMock;
        return originalLoad.call(this, request, parent, isMain);
    };

    delete require.cache[indexPath];
    delete require.cache[metricsPath];

    let indexMod: typeof import('../index');
    let metricsMod: typeof import('../metrics');
    try {
        metricsMod = require(metricsPath);
        indexMod = require(indexPath);
    } finally {
        Module._load = originalLoad;
    }

    const cleanup = () => {
        for (const key of Object.keys(indexMod.instances)) delete indexMod.instances[key];
        if (prevIndex) require.cache[indexPath] = prevIndex;
        else delete require.cache[indexPath];
        if (prevMetrics) require.cache[metricsPath] = prevMetrics;
        else delete require.cache[metricsPath];
    };

    return {
        indexMod,
        metricsMod,
        cleanup,
        settings,
        dbStats,
        superagentCalls,
        setNextPostPromise(factory) {
            postFactory = factory;
        },
    };
}

function makeFakeContext() {
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const effectCleanups: Array<() => void> = [];
    const intervals: Array<{ fn: () => Promise<void>; ms: number }> = [];
    const broadcasts: Array<{ event: string; args: any[] }> = [];
    const routes: Array<{ name: string; path: string; handler: any }> = [];

    const ctx: any = {
        setting: {
            SystemSetting() {},
        },
        on(event: string, fn: (...args: any[]) => any) {
            const list = listeners.get(event) || [];
            list.push(fn);
            listeners.set(event, list);
        },
        emit(event: string, ...args: any[]) {
            for (const fn of listeners.get(event) || []) fn(...args);
        },
        effect(factory: () => () => void) {
            const dispose = factory();
            if (typeof dispose === 'function') effectCleanups.push(dispose);
        },
        provide() {},
        inject() {},
        interval(fn: () => Promise<void>, ms: number) {
            intervals.push({ fn, ms });
        },
        broadcast(event: string, ...args: any[]) {
            broadcasts.push({ event, args });
            ctx.emit(event, ...args);
        },
        Route(name: string, path: string, handler: any) {
            routes.push({ name, path, handler });
        },
        disposeAll() {
            ctx.emit('dispose');
            for (const fn of effectCleanups) fn();
        },
    };

    return { ctx, intervals, broadcasts, routes, disposeAll: () => ctx.disposeAll() };
}

describe('PERF-192 & MEM-025 prom-client primary-only DB gauges, in-flight guard, timeout, and TTL eviction', () => {
    const origNodeAppInstance = process.env.NODE_APP_INSTANCE;
    const origDateNow = Date.now;
    let activeCleanup: (() => void) | null = null;

    afterEach(() => {
        Date.now = origDateNow;
        if (origNodeAppInstance === undefined) delete process.env.NODE_APP_INSTANCE;
        else process.env.NODE_APP_INSTANCE = origNodeAppInstance;
        activeCleanup?.();
        activeCleanup = null;
    });

    it('collects cluster-wide DB gauges only on NODE_APP_INSTANCE=0 using estimatedDocumentCount()', async () => {
        const loaded = loadPromClientIsolated();
        activeCleanup = loaded.cleanup;

        process.env.NODE_APP_INSTANCE = '0';
        const primary = makeFakeContext();
        const primaryRegistry = loaded.metricsMod.createRegistry(primary.ctx);
        const primaryMetrics = await primaryRegistry.getMetricsAsJSON();

        assert.equal(loaded.dbStats.userEstimatedCountCalls, 1, 'primary worker must use estimatedDocumentCount()');
        assert.equal(loaded.dbStats.userCountDocumentsCalls, 0, 'countDocuments() must not be called');
        assert.equal(loaded.dbStats.taskAggregateCalls, 1, 'primary worker must collect hydro_task');
        assert.ok(primaryMetrics.some((m) => m.name === 'hydro_regcount'));
        assert.ok(primaryMetrics.some((m) => m.name === 'hydro_task'));

        // Non-primary worker must NOT register or query cluster-wide DB gauges
        process.env.NODE_APP_INSTANCE = '1';
        const secondary = makeFakeContext();
        const secondaryRegistry = loaded.metricsMod.createRegistry(secondary.ctx);
        const secondaryMetrics = await secondaryRegistry.getMetricsAsJSON();

        assert.equal(loaded.dbStats.userEstimatedCountCalls, 1, 'worker 1 must not scan user collection');
        assert.equal(loaded.dbStats.userCountDocumentsCalls, 0);
        assert.equal(loaded.dbStats.taskAggregateCalls, 1, 'worker 1 must not aggregate task collection');
        assert.equal(secondaryMetrics.some((m) => m.name === 'hydro_regcount'), false);
        assert.equal(secondaryMetrics.some((m) => m.name === 'hydro_task'), false);

        // AggregatorRegistry aggregates heterogeneous worker snapshots cleanly without duplicating hydro_regcount
        const aggregatedText = await AggregatorRegistry.aggregate([primaryMetrics as any, secondaryMetrics as any]).metrics();
        assert.match(aggregatedText, /hydro_regcount\{instanceid="0"\} 4200/);
        assert.equal(aggregatedText.includes('hydro_regcount{instanceid="1"}'), false);
    });

    it('guards against overlapping interval runs and applies superagent timeout on pushgateway requests', async () => {
        const loaded = loadPromClientIsolated();
        activeCleanup = loaded.cleanup;

        process.env.NODE_APP_INSTANCE = '0';
        loaded.settings.set('prom-client.gateway', 'http://pushgateway.internal:9091');
        loaded.settings.set('prom-client.collect_rate', 1);

        let resolveFirstPush!: () => void;
        let markFirstPushStarted!: () => void;
        const firstPushStarted = new Promise<void>((resolve) => {
            markFirstPushStarted = resolve;
        });
        let firstCall = true;
        loaded.setNextPostPromise(
            () =>
                new Promise((resolve, reject) => {
                    if (firstCall) {
                        firstCall = false;
                        resolveFirstPush = () => resolve({ status: 200 });
                        markFirstPushStarted();
                    } else {
                        reject(new Error('network timeout'));
                    }
                }),
        );

        const fake = makeFakeContext();
        loaded.indexMod.apply(fake.ctx);
        assert.equal(fake.intervals.length, 1);
        assert.equal(fake.intervals[0].ms, 5000);

        // Trigger two overlapping interval ticks while first push is in-flight
        const tick1 = fake.intervals[0].fn();
        await firstPushStarted;
        const tick2 = fake.intervals[0].fn();
        await tick2;

        assert.equal(loaded.superagentCalls.length, 1, 'overlapping tick must be skipped by in-flight guard');
        assert.deepEqual(loaded.superagentCalls[0].timeoutArg, { response: 4000, deadline: 4500 });

        resolveFirstPush();
        await tick1;

        // Next tick after completion (which rejects) must run and still release in-flight guard
        await fake.intervals[0].fn();
        assert.equal(loaded.superagentCalls.length, 2);

        loaded.setNextPostPromise(async () => ({ status: 200 }));
        await fake.intervals[0].fn();
        assert.equal(loaded.superagentCalls.length, 3, 'in-flight guard must reset after failure');
    });

    it('stores { metrics, updatedAt }, evicts stale pod snapshots on /metrics scrape, and clears on dispose', async () => {
        const loaded = loadPromClientIsolated();
        activeCleanup = loaded.cleanup;

        process.env.NODE_APP_INSTANCE = '0';
        loaded.settings.set('prom-client.gateway', '');
        loaded.settings.set('prom-client.collect_rate', 1); // 5000ms -> TTL = max(15000, 60000) = 60000ms

        let fakeNow = 1_000_000;
        Date.now = () => fakeNow;

        const fake = makeFakeContext();
        loaded.indexMod.apply(fake.ctx);
        assert.equal(loaded.indexMod.getInstanceTtlMs(5000), 60000);
        assert.equal(loaded.indexMod.getInstanceTtlMs(30000), 90000);

        const makeSnapshot = (val: number) => [
            {
                name: 'hydro_connection',
                help: 'connectioncount',
                type: 'gauge',
                aggregator: 'sum',
                values: [{ value: val, labels: { domainId: 'system', instanceid: '0' } }],
            },
        ];

        // Old pod reports at t = 1_000_000
        fake.ctx.emit('metrics', 'pod-old/0', makeSnapshot(5));
        assert.equal(loaded.indexMod.instances['pod-old/0']?.updatedAt, 1_000_000);

        // New pod reports at t = 1_050_000
        fakeNow = 1_050_000;
        fake.ctx.emit('metrics', 'pod-new/0', makeSnapshot(2));
        assert.equal(Object.keys(loaded.indexMod.instances).length, 2);

        // Advance clock to t = 1_065_000: pod-old/0 age = 65s > 60s TTL; pod-new/0 age = 15s <= 60s TTL
        fakeNow = 1_065_000;
        const handler = new (loaded.indexMod.MetricsHandler as any)();
        handler.request = {
            headers: {
                authorization: `Basic ${Buffer.from('admin:secret').toString('base64')}`,
            },
        } as any;
        await handler.get();

        assert.equal(loaded.indexMod.instances['pod-old/0'], undefined, 'expired pod snapshot must be evicted');
        assert.ok(loaded.indexMod.instances['pod-new/0'], 'fresh pod snapshot must remain');
        assert.equal(typeof handler.response.body, 'string');
        assert.match(
            handler.response.body as string,
            /hydro_connection\{domainId="system",instanceid="0"\} 2(?:\n|$)/,
            'expired pod value must not be summed into /metrics output',
        );

        // Plugin dispose clears cached instances
        fake.disposeAll();
        assert.equal(Object.keys(loaded.indexMod.instances).length, 0, 'dispose must clear instances cache');
    });

    it('normalizes unset NODE_APP_INSTANCE to "0" so standalone runs register DB gauges and never emit "undefined"', async () => {
        const loaded = loadPromClientIsolated();
        activeCleanup = loaded.cleanup;

        delete process.env.NODE_APP_INSTANCE;

        // Pull mode with NODE_APP_INSTANCE === undefined
        loaded.settings.set('prom-client.gateway', '');
        const pullFake = makeFakeContext();
        loaded.indexMod.apply(pullFake.ctx);
        assert.equal(pullFake.intervals.length, 1);

        await pullFake.intervals[0].fn();
        assert.equal(loaded.dbStats.userEstimatedCountCalls, 1, 'standalone process must collect hydro_regcount');
        assert.equal(loaded.dbStats.userCountDocumentsCalls, 0);
        assert.equal(loaded.dbStats.taskAggregateCalls, 1, 'standalone process must collect hydro_task');

        const keys = Object.keys(loaded.indexMod.instances);
        assert.equal(keys.length, 1);
        assert.ok(keys[0].endsWith('/0'), `expected instance key ending with /0, got ${keys[0]}`);
        assert.equal(keys[0].includes('undefined'), false);

        const regMetric = loaded.indexMod.instances[keys[0]].metrics.find((m) => m.name === 'hydro_regcount');
        assert.ok(regMetric, 'hydro_regcount must be collected when NODE_APP_INSTANCE is unset');
        assert.equal((regMetric as any).values?.[0]?.labels?.instanceid, '0');

        // Pushgateway mode with NODE_APP_INSTANCE === ''
        process.env.NODE_APP_INSTANCE = '';
        loaded.settings.set('prom-client.gateway', 'http://pushgateway.internal:9091');
        await pullFake.intervals[0].fn();
        assert.equal(loaded.superagentCalls.length, 1);
        assert.ok(
            loaded.superagentCalls[0].url.endsWith(':0'),
            `expected pushgateway URL ending with :0, got ${loaded.superagentCalls[0].url}`,
        );
        assert.equal(loaded.superagentCalls[0].url.includes('undefined'), false);
    });
});
