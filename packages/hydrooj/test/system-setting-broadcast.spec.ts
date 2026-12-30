import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { Service } from 'cordis';
import Schema from 'schemastery';

(global as any).Hydro ||= {};
(global as any).Hydro.model ||= {};
(global as any).Hydro.ui ||= {};
(global as any).Hydro.module ||= { hash: {} };
(global as any).Hydro.locales ||= {};
(global as any).Hydro.script ||= {};

const Module = require('node:module');
const originalLoad = Module._load;

const systemPath = require.resolve('../src/model/system.ts');
const settingPath = require.resolve('../src/model/setting.ts');
const managePath = require.resolve('../src/handler/manage.ts');
const judgePath = require.resolve('../src/handler/judge.ts');
const settingsServicePath = require.resolve('../src/settings.ts');
const builtinPath = require.resolve('../../hydrojudge/src/hosts/builtin.ts');
const hydrojudgeSourceDir = dirname(dirname(builtinPath));

type Listener = (...args: any[]) => any;

class TestEventBus {
    private listeners = new Map<string, Set<Listener>>();
    broadcasts: Array<{ event: string; payload: any[] }> = [];
    emits: Array<{ event: string; payload: any[] }> = [];

    on(event: string, fn: Listener) {
        let set = this.listeners.get(event);
        if (!set) {
            set = new Set();
            this.listeners.set(event, set);
        }
        set.add(fn);
        return () => {
            set!.delete(fn);
        };
    }

    emit(event: string, ...payload: any[]) {
        this.emits.push({ event, payload });
        for (const fn of [...(this.listeners.get(event) || [])]) {
            fn(...payload);
        }
    }

    broadcast(event: string, ...payload: any[]) {
        this.broadcasts.push({ event, payload });
        for (const fn of [...(this.listeners.get(event) || [])]) {
            fn(...payload);
        }
    }

    clearHistory() {
        this.broadcasts.length = 0;
        this.emits.length = 0;
    }
}

class InMemorySystemCollection {
    docs = new Map<string, any>();
    failNextUpdate: Error | null = null;
    events: string[] = [];

    find() {
        const docs = [...this.docs.entries()].map(([_id, value]) => ({ _id, value }));
        return {
            async toArray() {
                return docs;
            },
        };
    }

    async findOne(query: { _id: string }) {
        if (!this.docs.has(query._id)) return null;
        return { _id: query._id, value: this.docs.get(query._id) };
    }

    async findOneAndUpdate(query: { _id: string }, update: { $set: { value: any } }) {
        this.events.push(`db:findOneAndUpdate:${query._id}`);
        if (this.failNextUpdate) {
            const err = this.failNextUpdate;
            this.failNextUpdate = null;
            throw err;
        }
        this.docs.set(query._id, update.$set.value);
        return { _id: query._id, value: update.$set.value };
    }

    async updateOne(query: { _id: string }, update: { $set: { value: any } }) {
        this.events.push(`db:updateOne:${query._id}`);
        if (this.failNextUpdate) {
            const err = this.failNextUpdate;
            this.failNextUpdate = null;
            throw err;
        }
        this.docs.set(query._id, update.$set.value);
        return { acknowledged: true };
    }
}

let activeSystemModel: any;
let settingModule: typeof import('../src/model/setting');
let SystemModelService: typeof import('../src/model/system').SystemModelService;
let SystemSettingHandler: typeof import('../src/handler/manage').SystemSettingHandler;
let JudgeConnectionHandler: typeof import('../src/handler/judge').JudgeConnectionHandler;
let SettingService: typeof import('../src/settings').SettingService;
let builtinHost: { apply: (ctx: unknown) => Promise<void> | void };

let compilerVersionCalls = 0;
let setConcurrencyCalls: number[] = [];
let builtinParallelism = 2;
const builtinConfigListeners = new Set<() => void>();

const decorator = () => () => undefined;

try {
    delete require.cache[settingPath];
    delete require.cache[systemPath];
    delete require.cache[managePath];
    delete require.cache[judgePath];
    delete require.cache[settingsServicePath];
    delete require.cache[builtinPath];

    settingModule = require(settingPath);
    ({ SystemModelService } = require(systemPath));
    ({ SettingService } = require(settingsServicePath));

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === managePath) {
            if (request === '../model/system') {
                return {
                    __esModule: true,
                    default: new Proxy(
                        {},
                        {
                            get(_target, prop) {
                                return activeSystemModel[prop];
                            },
                        },
                    ),
                };
            }
            if (request === '../model/setting') return settingModule;
            if (request === '../model/record') return { __esModule: true, default: {} };
            if (request === './judge') return { JudgeResultCallbackContext: class {} };
            if (request === '../service/server') {
                return {
                    Handler: class {
                        response: any = { body: {} };
                        ctx: any;
                        back() {}
                        checkPriv() {}
                    },
                    ConnectionHandler: class {},
                    param: decorator,
                    requireSudo: (_t: any, _k: any, d: any) => d,
                    Types: { Name: {}, Content: {}, String: {} },
                };
            }
            if (request === '../logger') {
                return { Logger: class { info() {} warn() {} error() {} debug() {} } };
            }
        }
        if (parent?.filename === judgePath) {
            if (request === '../model/setting') return settingModule;
            if (request === '../service/server') {
                return {
                    Handler: class {},
                    ConnectionHandler: class {},
                    post: decorator,
                    subscribe: decorator,
                    Types: {},
                };
            }
            if (request === '../logger') {
                return { Logger: class { info() {} warn() {} error() {} debug() {} } };
            }
            if (request.startsWith('../')) return {};
        }
        if (parent?.filename?.startsWith(hydrojudgeSourceDir)) {
            if (request === 'hydrooj') {
                return {
                    JudgeResultCallbackContext: class {},
                    RecordModel: {},
                    SettingModel: settingModule,
                    StorageModel: {},
                    TaskModel: {
                        consume(filter: any) {
                            return {
                                filter,
                                setConcurrency(n: number) {
                                    setConcurrencyCalls.push(n);
                                },
                                destroy() {},
                            };
                        },
                    },
                    db: {
                        collection() {
                            return {
                                async updateOne() {
                                    return undefined;
                                },
                            };
                        },
                    },
                };
            }
            if (request.endsWith('/config')) {
                return {
                    getConfig(key: string) {
                        if (key === 'parallelism') return builtinParallelism;
                        if (key === 'tmp_dir') return '/tmp/hydro-test';
                        return undefined;
                    },
                    onConfigChange(fn: () => void) {
                        builtinConfigListeners.add(fn);
                        return () => {
                            builtinConfigListeners.delete(fn);
                        };
                    },
                };
            }
        }
        if (parent?.filename === builtinPath) {
            if (request === 'hydrooj/src/model/setting') return settingModule;
            if (request === '@hydrooj/utils') return { fs: { ensureDir: async () => undefined } };
            if (request === '@hydrooj/utils/lib/sysinfo') return { async get() { return { mid: 'test-mid' }; } };
            if (request === '../info') {
                return {
                    async compilerVersions() {
                        compilerVersionCalls += 1;
                        return {};
                    },
                    async stackSize() {
                        return 0;
                    },
                };
            }
            if (request === '../tracing') return {};
            if (request === '../sandbox') return { versionCheck: async () => {} };
            if (request === '../task') return { JudgeTask: class {} };
            if (request === '../log') return { __esModule: true, default: { debug() {}, info() {}, warn() {}, error() {} } };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    ({ SystemSettingHandler } = require(managePath));
    ({ JudgeConnectionHandler } = require(judgePath));
    builtinHost = require(builtinPath);
} finally {
    Module._load = originalLoad;
}

after(() => {
    delete require.cache[managePath];
    delete require.cache[judgePath];
    delete require.cache[builtinPath];
});

function buildFullFormArgs(overrides: Record<string, any> = {}) {
    const args: Record<string, any> = {
        domainId: 'system',
        __start: Date.now(),
        booleanKeys: {},
    };
    for (const s of settingModule.SYSTEM_SETTINGS) {
        if (s.flag & settingModule.FLAG_DISABLED) continue;
        const parts = s.key.split('.');
        if (parts.length !== 2) continue;
        const [prefix, subkey] = parts;
        const val = Object.hasOwn(overrides, s.key) ? overrides[s.key] : activeSystemModel.get(s.key) ?? s.value;
        if (s.type === 'boolean') {
            args.booleanKeys[prefix] ||= {};
            args.booleanKeys[prefix][subkey] = 'on';
            if (val) {
                args[prefix] ||= {};
                args[prefix][subkey] = 'on';
            }
        } else {
            args[prefix] ||= {};
            args[prefix][subkey] = val;
        }
    }
    return args;
}

describe('F06 system setting diff broadcast & multi-worker sync', () => {
    let bus: TestEventBus;
    let coll: InMemorySystemCollection;
    let ctx: any;
    let judgeConn: any;
    let judgeSends: any[];
    let disposers: Array<() => void>;

    beforeEach(async () => {
        bus = new TestEventBus();
        coll = new InMemorySystemCollection();
        compilerVersionCalls = 0;
        setConcurrencyCalls = [];
        builtinParallelism = 2;
        builtinConfigListeners.clear();
        judgeSends = [];
        disposers = [];

        const initialLangsYaml = 'cc:\n  display: C++\npy:\n  display: Python\n';
        coll.docs.set('hydrooj.langs', initialLangsYaml);
        coll.docs.set('server.name', 'Hydro');

        ctx = {
            db: {
                collection(name: string) {
                    if (name === 'system') return coll;
                    return {
                        async updateOne() {
                            return undefined;
                        },
                    };
                },
            },
            on: (event: string, fn: Listener) => {
                const dispose = bus.on(event, fn);
                disposers.push(dispose);
                return dispose;
            },
            emit: (event: string, ...args: any[]) => bus.emit(event, ...args),
            broadcast: (event: string, ...args: any[]) => bus.broadcast(event, ...args),
            inject() {},
            effect(fn: () => (() => void) | void) {
                const cleanup = fn();
                if (typeof cleanup === 'function') disposers.push(cleanup);
            },
            provide() {},
            [Symbol.for('cordis.scope')]: {},
        };

        const sysSvc = Object.create(SystemModelService.prototype);
        sysSvc.ctx = ctx;
        sysSvc.coll = coll;
        sysSvc.cache = Object.create(null);
        await sysSvc[Service.init]();
        activeSystemModel = sysSvc;
        (global as any).Hydro.model.system = sysSvc;

        await settingModule.apply(ctx);

        judgeConn = Object.assign(Reflect.construct(JudgeConnectionHandler, []), {
            send(payload: any) {
                judgeSends.push(payload);
            },
        });
        ctx.on('system/setting', (args: Record<string, any>) => judgeConn.sendLanguageConfig(args));

        await builtinHost.apply(ctx);

        // Reset counters accumulated during initial boot.
        bus.clearHistory();
        coll.events.length = 0;
        judgeSends.length = 0;
        compilerVersionCalls = 0;
        setConcurrencyCalls.length = 0;
    });

    it('persists to DB before updating cache and broadcasting, and emits 0 broadcasts when DB fails', async () => {
        const order: string[] = [];
        const origBroadcast = ctx.broadcast;
        ctx.broadcast = (event: string, ...args: any[]) => {
            order.push(`broadcast:${event}:${activeSystemModel.get('server.name')}`);
            return origBroadcast(event, ...args);
        };

        await activeSystemModel.set('server.name', 'Ordered OJ');
        assert.deepEqual(coll.events, ['db:findOneAndUpdate:server.name']);
        assert.deepEqual(order, ['broadcast:system/setting:Ordered OJ']);

        bus.clearHistory();
        coll.failNextUpdate = new Error('mongo write timeout');
        await assert.rejects(activeSystemModel.set('server.name', 'Should Not Persist'), /mongo write timeout/);
        assert.equal(bus.broadcasts.length, 0, 'DB failure must produce 0 broadcasts');
        assert.equal(activeSystemModel.get('server.name'), 'Ordered OJ', 'DB failure must leave cache unchanged');
    });

    it('broadcasts only 1 flat diff when editing 1 of 66+ settings, with 0 dirty cache keys and 0 unrelated judge/builtin triggers', async () => {
        const handler = Reflect.construct(SystemSettingHandler, []);
        handler.ctx = ctx;
        handler.response = { body: {} };

        const fullArgs = buildFullFormArgs({ 'server.name': 'Krypton OJ' });
        await handler.post(fullArgs);

        assert.deepEqual(coll.events, ['db:findOneAndUpdate:server.name'], 'only the 1 changed setting should be written');
        assert.equal(bus.broadcasts.length, 1, 'must broadcast exactly once');
        assert.equal(bus.broadcasts[0].event, 'system/setting');
        assert.deepEqual(bus.broadcasts[0].payload, [{ 'server.name': 'Krypton OJ' }]);

        assert.equal(activeSystemModel.get('server.name'), 'Krypton OJ');
        assert.equal('domainId' in activeSystemModel.cache, false, 'cache must not contain domainId');
        assert.equal('__start' in activeSystemModel.cache, false, 'cache must not contain __start');
        assert.equal('server' in activeSystemModel.cache, false, 'cache must not contain nested server object');

        assert.equal(judgeSends.length, 0, 'unrelated setting change must trigger 0 sendLanguageConfig calls');
        assert.equal(compilerVersionCalls, 0, 'unrelated setting change must trigger 0 collectInfo calls');
        assert.equal(setConcurrencyCalls.length, 0, 'unrelated setting change must trigger 0 setConcurrency calls');

        // Re-submitting identical form triggers 0 DB writes and 0 broadcasts.
        coll.events.length = 0;
        bus.clearHistory();
        await handler.post(buildFullFormArgs({ 'server.name': 'Krypton OJ' }));
        assert.equal(coll.events.length, 0);
        assert.equal(bus.broadcasts.length, 0);
    });

    it('emits 0 broadcasts when SystemSettingHandler DB persistence fails', async () => {
        const handler = Reflect.construct(SystemSettingHandler, []);
        handler.ctx = ctx;
        handler.response = { body: {} };

        coll.failNextUpdate = new Error('db unavailable');
        await assert.rejects(handler.post(buildFullFormArgs({ 'server.name': 'Broken' })), /db unavailable/);
        assert.equal(bus.broadcasts.length, 0);
        assert.equal(activeSystemModel.get('server.name'), 'Hydro');
    });

    it('replaces langs completely on flat hydrooj.langs broadcast so deleted languages take effect and judge/builtin react', async () => {
        assert.ok('cc' in settingModule.langs);
        assert.ok('py' in settingModule.langs);

        const handler = Reflect.construct(SystemSettingHandler, []);
        handler.ctx = ctx;
        handler.response = { body: {} };

        const onlyCppYaml = 'cc:\n  display: C++17\n';
        await handler.post(buildFullFormArgs({ 'hydrooj.langs': onlyCppYaml }));

        assert.equal(bus.broadcasts.length, 1);
        assert.deepEqual(bus.broadcasts[0].payload, [{ 'hydrooj.langs': onlyCppYaml }]);
        assert.equal('cc' in settingModule.langs, true);
        assert.equal(settingModule.langs.cc.display, 'C++17');
        assert.equal('py' in settingModule.langs, false, 'deleted language must be removed from setting.langs');
        assert.equal(judgeSends.length, 1, 'judge daemon should receive updated language config once');
        assert.equal('py' in judgeSends[0].language, false);
        assert.equal(compilerVersionCalls, 1, 'builtin collectInfo should refresh once for hydrooj.langs');
        assert.equal(setConcurrencyCalls.length, 0, 'pure language change should not trigger setConcurrency');
    });

    it('broadcasts SettingService.saveConfig across workers and synchronizes peer worker state', async () => {
        const sharedBus = new TestEventBus();
        const sharedColl = new InMemorySystemCollection();
        sharedColl.docs.set('config', 'demo: v1\n');

        const makeWorker = async () => {
            const workerCtx: any = {
                db: { collection: () => sharedColl },
                on: (event: string, fn: Listener) => sharedBus.on(event, fn),
                emit: (event: string, ...args: any[]) => sharedBus.emit(event, ...args),
                broadcast: (event: string, ...args: any[]) => sharedBus.broadcast(event, ...args),
            };
            const svc = Object.create(SettingService.prototype);
            svc.ctx = workerCtx;
            svc.settings = [Schema.object({ demo: Schema.string().default('v0') })];
            svc.systemConfig = {};
            svc.configSource = '';
            svc.applied = {};
            svc.initialValues = {};
            await svc[Service.init]();
            return svc as InstanceType<typeof SettingService>;
        };

        const worker0 = await makeWorker();
        const worker1 = await makeWorker();
        assert.equal(worker0.get('demo'), 'v1');
        assert.equal(worker1.get('demo'), 'v1');

        sharedBus.clearHistory();
        await worker0.saveConfig({ demo: 'v2' });

        assert.equal(sharedBus.broadcasts.length, 1, 'saveConfig must use cross-worker broadcast');
        assert.equal(sharedBus.broadcasts[0].event, 'system/setting');
        assert.match(sharedBus.broadcasts[0].payload[0].config, /demo: v2/);
        assert.equal(worker0.get('demo'), 'v2');
        assert.equal(worker1.get('demo'), 'v2', 'peer worker must synchronize config from broadcast');

        // Builtin host must not racily call setConcurrency on raw system/setting before loader reloads config;
        // concurrency and compiler info refresh once config-change notification fires after overrideConfig.
        builtinParallelism = 4;
        bus.broadcast('system/setting', { config: 'parallelism: 4\n' });
        assert.deepEqual(setConcurrencyCalls, []);
        assert.equal(compilerVersionCalls, 0);
        for (const listener of [...builtinConfigListeners]) listener();
        assert.deepEqual(setConcurrencyCalls, [4]);
        assert.equal(compilerVersionCalls, 1);

        // DB failure in saveConfig must emit 0 broadcasts.
        sharedBus.clearHistory();
        sharedColl.failNextUpdate = new Error('config write failed');
        await assert.rejects(worker0.saveConfig({ demo: 'v3' }), /config write failed/);
        assert.equal(sharedBus.broadcasts.length, 0);
        assert.equal(worker1.get('demo'), 'v2');
    });

    it('redacts FLAG_HIDDEN settings and FLAG_SECRET values from SystemSettingHandler.get()', async () => {
        const { ValidationError } = require('../src/error');
        assert.ok(ValidationError);
        coll.docs.set('smtp.pass', 'super-smtp-secret');
        coll.docs.set('smtp.user', 'mailer@oj.local');
        coll.docs.set('exam.preloginTicketKey', 'a'.repeat(64));
        coll.docs.set('session.keys', ['session-secret-1']);
        activeSystemModel.cache['smtp.pass'] = 'super-smtp-secret';
        activeSystemModel.cache['smtp.user'] = 'mailer@oj.local';
        activeSystemModel.cache['exam.preloginTicketKey'] = 'a'.repeat(64);
        activeSystemModel.cache['session.keys'] = ['session-secret-1'];

        const handler = Reflect.construct(SystemSettingHandler, []);
        handler.ctx = ctx;
        handler.response = { body: {} };
        await handler.get();

        const returnedKeys = new Set((handler.response.body.settings as Array<{ key: string }>).map((s) => s.key));
        assert.equal(returnedKeys.has('smtp.pass'), true, 'visible secret setting descriptor stays listed');
        assert.equal(returnedKeys.has('smtp.user'), true);
        assert.equal(returnedKeys.has('exam.preloginTicketKey'), false, 'FLAG_HIDDEN setting must not be sent');
        assert.equal(returnedKeys.has('session.keys'), false, 'FLAG_HIDDEN setting must not be sent');
        assert.equal(Object.hasOwn(handler.response.body.current, 'smtp.pass'), false, 'FLAG_SECRET value must not leak in current');
        assert.equal(Object.hasOwn(handler.response.body.current, 'exam.preloginTicketKey'), false, 'FLAG_HIDDEN value must not leak in current');
        assert.equal(Object.hasOwn(handler.response.body.current, 'session.keys'), false, 'FLAG_HIDDEN value must not leak in current');
        assert.equal(handler.response.body.current['smtp.user'], 'mailer@oj.local');
    });

    it('rejects invalid validated settings and ignores FLAG_HIDDEN keys in SystemSettingHandler.post()', async () => {
        const dropboxKey = 'admin-dropbox.maxFileBytes';
        const prevListIdx = settingModule.SYSTEM_SETTINGS.length;
        settingModule.SystemSetting(
            settingModule.Setting(
                'setting_limits',
                dropboxKey,
                1048576,
                'number',
                dropboxKey,
                'Max dropbox upload size',
                0,
                (value) => Number.isSafeInteger(value) && value >= 1 && value <= 104857600,
            ),
        );
        try {
            const handler = Reflect.construct(SystemSettingHandler, []);
            handler.ctx = ctx;
            handler.response = { body: {} };

            coll.events.length = 0;
            bus.clearHistory();
            await assert.rejects(
                handler.post(buildFullFormArgs({ [dropboxKey]: '0' })),
                (err: any) => err?.name === 'ValidationError' && err.params?.[0] === dropboxKey,
            );
            await assert.rejects(
                handler.post(buildFullFormArgs({ 'smtp.port': '99999' })),
                (err: any) => err?.name === 'ValidationError' && err.params?.[0] === 'smtp.port',
            );
            assert.equal(coll.events.length, 0);
            assert.equal(bus.broadcasts.length, 0);

            await handler.post(
                buildFullFormArgs({
                    'exam.preloginTicketKey': 'forged-bad-hex',
                    'session.keys': 'not-an-array',
                }),
            );
            assert.equal(coll.events.length, 0, 'FLAG_HIDDEN keys must be ignored on post');
            assert.equal(bus.broadcasts.length, 0);
        } finally {
            settingModule.SYSTEM_SETTINGS.splice(prevListIdx);
            delete settingModule.SYSTEM_SETTINGS_BY_KEY[dropboxKey];
            delete settingModule.SETTINGS_BY_KEY[dropboxKey];
        }
    });

    it('calls this.back() on SystemConfigHandler.post()', async () => {
        const manageMod = require(managePath) as typeof import('../src/handler/manage');
        const routes: Record<string, any> = {};
        await manageMod.apply({
            Route: (name: string, _path: string, cls: any) => {
                routes[name] = cls;
            },
            Connection: () => undefined,
        });
        const SystemConfigCtor = routes.manage_config;
        let backCalls = 0;
        let savedConfig: any = null;
        const handler = Reflect.construct(SystemConfigCtor, []) as any;
        handler.ctx = {
            setting: {
                configSource: '',
                settings: [Schema.object({ siteTitle: Schema.string().default('Hydro') })],
                async saveConfig(cfg: any) {
                    savedConfig = cfg;
                },
            },
        };
        handler.response = { body: {} };
        handler.back = () => {
            backCalls += 1;
        };
        await handler.post({}, 'siteTitle: Krypton\n');
        assert.deepEqual(savedConfig, { siteTitle: 'Krypton' });
        assert.equal(backCalls, 1);

        // 1) Existing secret submitted as "[hidden]" must restore old secret rather than clobbering with literal "[hidden]"
        handler.ctx.setting = {
            configSource: 'apiSecret: top-secret\nsiteTitle: Old\n',
            settings: [Schema.object({ apiSecret: Schema.string().role('secret'), siteTitle: Schema.string().default('Hydro') })],
            async saveConfig(cfg: any) {
                savedConfig = cfg;
            },
        };
        await handler.post({}, 'apiSecret: "[hidden]"\nsiteTitle: New\n');
        assert.deepEqual(savedConfig, { apiSecret: 'top-secret', siteTitle: 'New' });
        assert.equal(backCalls, 2);

        // 2) Unset secret submitted as "[hidden]" restores undefined (not {})
        handler.ctx.setting.configSource = 'siteTitle: Old\n';
        await handler.post({}, 'apiSecret: "[hidden]"\nsiteTitle: New\n');
        assert.deepEqual(savedConfig, { apiSecret: undefined, siteTitle: 'New' });
        assert.equal(backCalls, 3);

        // 3) Scalar YAML input does not crash processNode
        await handler.post({}, 'plain-scalar\n');
        assert.equal(savedConfig, 'plain-scalar');
        assert.equal(backCalls, 4);
    });
});
