import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import PQueue from 'p-queue';
import { SandboxStatus } from '../src/sandbox/interface';

const Module = require('node:module');

describe('ARCH-070 daemon initial consume catch, retry ensureLogin, cookie guard & keepalive Set-Cookie', () => {
    it('catches initial host.consume(queue) errors in daemon.ts and routes them to host.retry(queue)', async () => {
        const daemonPath = require.resolve('../src/daemon.ts');
        const originalLoad = Module._load;
        const initCalls: string[] = [];
        const consumeCalls: string[] = [];
        const retryCalls: Array<{ host: string; queue: unknown }> = [];
        const loggedErrors: any[] = [];

        class FakeHydroHost {
            constructor(public config: any) {}

            async init() {
                initCalls.push(this.config.host);
            }

            async consume(_queue: PQueue) {
                consumeCalls.push(this.config.host);
                throw new Error(`initial ws connect refused for ${this.config.host}`);
            }

            async retry(queue: PQueue) {
                retryCalls.push({ host: this.config.host, queue });
            }

            dispose() {}
        }

        const prevDaemon = require.cache[daemonPath];
        const prevSigInt = process.listeners('SIGINT');
        const prevSigTerm = process.listeners('SIGTERM');
        const prevUnhandled = process.listeners('unhandledRejection');

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === daemonPath) {
                if (request === './config') {
                    return {
                        getConfig: (key: string) => {
                            if (key === 'hosts') return { primary: { server_url: 'http://localhost:8888/' } };
                            if (key === 'tmp_dir') return join(tmpdir(), 'hydrojudge-daemon-test');
                            return undefined;
                        },
                    };
                }
                if (request === './sandbox') return { versionCheck: async () => true };
                if (request === './hosts/hydro') return { __esModule: true, default: FakeHydroHost };
                if (request === './hosts/vj4') return { __esModule: true, default: FakeHydroHost };
                if (request === './log') {
                    return {
                        __esModule: true,
                        default: {
                            info() {},
                            warn() {},
                            error: (...args: any[]) => loggedErrors.push(args),
                        },
                    };
                }
                if (request === './tracing') return { initTracing() {} };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[daemonPath];
            const daemon = require(daemonPath);
            await daemon();
            await new Promise((resolve) => setImmediate(resolve));
            assert.deepEqual(initCalls, ['primary']);
            assert.deepEqual(consumeCalls, ['primary']);
            assert.equal(retryCalls.length, 1);
            assert.equal(retryCalls[0].host, 'primary');
            assert.ok(loggedErrors.length >= 1);
        } finally {
            Module._load = originalLoad;
            if (prevDaemon) require.cache[daemonPath] = prevDaemon;
            else delete require.cache[daemonPath];
            for (const fn of process.listeners('SIGINT')) {
                if (!prevSigInt.includes(fn)) process.removeListener('SIGINT', fn);
            }
            for (const fn of process.listeners('SIGTERM')) {
                if (!prevSigTerm.includes(fn)) process.removeListener('SIGTERM', fn);
            }
            for (const fn of process.listeners('unhandledRejection')) {
                if (!prevUnhandled.includes(fn)) process.removeListener('unhandledRejection', fn);
            }
        }
    });

    it('guards sid extraction, refreshes session via ensureLogin in retry(), and persists keepalive Set-Cookie on Hydro and VJ4', async () => {
        const hydroHostPath = require.resolve('../src/hosts/hydro.ts');
        const vj4HostPath = require.resolve('../src/hosts/vj4.ts');
        const originalLoad = Module._load;
        const createdSockets: Array<{ url: string; opts: any; emitter: EventEmitter }> = [];

        class FakeWS extends EventEmitter {
            static OPEN = 1;
            readyState = 1;
            sent: string[] = [];

            constructor(public url: string, public opts: any) {
                super();
                createdSockets.push({ url, opts, emitter: this });
            }

            send(payload: string) {
                this.sent.push(payload);
            }

            close() {}
        }

        const prevHydroGlobal = (global as any).Hydro;
        const prevHydro = require.cache[hydroHostPath];
        const prevVj4 = require.cache[vj4HostPath];
        const origSetInterval = global.setInterval;
        const origClearInterval = global.clearInterval;
        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        const intervalCallbacks: Array<() => void> = [];
        const timeoutCallbacks: Array<() => void> = [];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'ws') return FakeWS;
            return originalLoad.call(this, request, parent, isMain);
        };

        let HydroHost: any;
        let Vj4Host: any;
        try {
            (global as any).Hydro = {};
            delete require.cache[hydroHostPath];
            delete require.cache[vj4HostPath];
            HydroHost = require(hydroHostPath).default;
            Vj4Host = require(vj4HostPath).default;
        } finally {
            Module._load = originalLoad;
            (global as any).Hydro = prevHydroGlobal;
            if (prevHydro) require.cache[hydroHostPath] = prevHydro;
            else delete require.cache[hydroHostPath];
            if (prevVj4) require.cache[vj4HostPath] = prevVj4;
            else delete require.cache[vj4HostPath];
        }

        (global as any).setInterval = (fn: () => void) => {
            intervalCallbacks.push(fn);
            return { id: intervalCallbacks.length };
        };
        (global as any).clearInterval = () => {};
        (global as any).setTimeout = (fn: () => void) => {
            timeoutCallbacks.push(fn);
            return { id: timeoutCallbacks.length };
        };
        (global as any).clearTimeout = () => {};

        try {
            const queue = new PQueue({ concurrency: 1 });

            // 1. Hydro: malformed / absent sid cookie throws clear Error instead of TypeError
            for (const badCookie of ['', undefined, 'foo=bar', 'other_sid=123', 'sid=; Path=/']) {
                const badHost = new HydroHost({
                    server_url: 'http://localhost:8888/',
                    cookie: badCookie,
                    noStatus: true,
                    host: 'bad-hydro',
                });
                await assert.rejects(badHost.consume(queue), /Missing or malformed sid cookie/);
                assert.equal(createdSockets.length, 0);
            }

            // 2. Hydro: retry() calls ensureLogin() BEFORE consume(), and schedules next retry if ensureLogin() fails
            const hydro = new HydroHost({
                server_url: 'http://localhost:8888/',
                cookie: 'sid=old;',
                noStatus: true,
                host: 'hydro-1',
            });
            const order: string[] = [];
            let failEnsureOnce = true;
            hydro.ensureLogin = async () => {
                order.push('ensureLogin');
                if (failEnsureOnce) {
                    failEnsureOnce = false;
                    throw new Error('login backend down');
                }
                await hydro.setCookie('sid=fresh123');
            };
            const origHydroConsume = hydro.consume.bind(hydro);
            hydro.consume = async (q: PQueue) => {
                order.push(`consume:${hydro.config.cookie}`);
                const p = origHydroConsume(q);
                const ws = createdSockets[createdSockets.length - 1];
                ws.emitter.emit('open');
                return p;
            };

            await hydro.retry(queue);
            assert.deepEqual(order, ['ensureLogin']);
            assert.equal(timeoutCallbacks.length, 1, 'failed ensureLogin must schedule retry');

            // Second retry succeeds with refreshed cookie
            order.length = 0;
            await hydro.retry(queue);
            assert.deepEqual(order, ['ensureLogin', 'consume:sid=fresh123']);
            assert.equal(createdSockets[createdSockets.length - 1].opts.headers.Authorization, 'Bearer fresh123');

            // 3. Hydro: keepalive get('') updates stored cookie when Set-Cookie is returned and preserves sid on unrelated cookie
            hydro.ensureLogin = async () => {};
            let keepaliveHeaders: Record<string, any> = {
                'set-cookie': ['sid=rotated456; Path=/; HttpOnly', 'theme=dark; Path=/'],
            };
            hydro.get = () => Promise.resolve({ headers: keepaliveHeaders });
            await hydro.init();
            assert.equal(intervalCallbacks.length, 1);
            intervalCallbacks[0]();
            await new Promise((resolve) => setImmediate(resolve));
            assert.match(hydro.config.cookie, /sid=rotated456/);
            assert.match(hydro.config.cookie, /theme=dark/);

            keepaliveHeaders = { 'set-cookie': ['other=keep; Path=/'] };
            intervalCallbacks[0]();
            await new Promise((resolve) => setImmediate(resolve));
            assert.match(hydro.config.cookie, /sid=rotated456/, 'unrelated Set-Cookie must not wipe sid');
            assert.match(hydro.config.cookie, /other=keep/);
            hydro.dispose();

            // 4. VJ4: retry() calls ensureLogin() before consume(), guards missing sid, and keepalive updates Set-Cookie
            const vj4 = new Vj4Host({
                server_url: 'http://localhost:8888/',
                cookie: '',
                noStatus: true,
                host: 'vj4-1',
            });
            vj4.get = () => Promise.resolve({ body: { entropy: 'ent-1' }, headers: {} });
            await assert.rejects(vj4.consume(queue), /Missing or malformed sid cookie/);

            const vj4Order: string[] = [];
            vj4.ensureLogin = async () => {
                vj4Order.push('ensureLogin');
                await vj4.setCookie('sid=vj4fresh');
            };
            const origVj4Consume = vj4.consume.bind(vj4);
            vj4.consume = async (q: PQueue) => {
                vj4Order.push(`consume:${vj4.config.cookie}`);
                const p = origVj4Consume(q);
                await new Promise((resolve) => setImmediate(resolve));
                const ws = createdSockets[createdSockets.length - 1];
                ws.emitter.emit('open');
                return p;
            };
            await vj4.retry(queue);
            assert.deepEqual(vj4Order, ['ensureLogin', 'consume:sid=vj4fresh']);

            vj4.ensureLogin = async () => {};
            vj4.get = () => Promise.resolve({ headers: { 'set-cookie': ['sid=vj4rotated; Path=/'] } });
            await vj4.init();
            intervalCallbacks[intervalCallbacks.length - 1]();
            await new Promise((resolve) => setImmediate(resolve));
            assert.match(vj4.config.cookie, /sid=vj4rotated/);
            vj4.dispose();
        } finally {
            global.setInterval = origSetInterval;
            global.clearInterval = origClearInterval;
            global.setTimeout = origSetTimeout;
            global.clearTimeout = origClearTimeout;
        }
    });

    it('handles RFC 6265 comma-joined Set-Cookie strings, ignores unknown attributes, and deletes expired/Max-Age<=0 cookies', () => {
        const { extractSid, mergeCookieHeader, splitSetCookieHeader } = require('../src/hosts/cookie') as typeof import('../src/hosts/cookie');
        const fixedNow = Date.parse('2026-12-19T00:00:00Z');

        // 1. Comma-joined Set-Cookie strings (including Expires weekday comma, Path=/, HttpOnly, sid.sig)
        assert.deepEqual(
            splitSetCookieHeader('theme=dark; Path=/, sid=abc123; Path=/; HttpOnly'),
            ['theme=dark; Path=/', 'sid=abc123; Path=/; HttpOnly'],
        );
        assert.deepEqual(
            splitSetCookieHeader('theme=dark; HttpOnly, sid=abc123; Path=/'),
            ['theme=dark; HttpOnly', 'sid=abc123; Path=/'],
        );
        assert.deepEqual(
            splitSetCookieHeader('sid=abc123; Path=/; HttpOnly, sid.sig=xyz; Path=/; HttpOnly'),
            ['sid=abc123; Path=/; HttpOnly', 'sid.sig=xyz; Path=/; HttpOnly'],
        );
        assert.deepEqual(
            splitSetCookieHeader('old=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT, sid=abc123; Path=/'),
            ['old=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT', 'sid=abc123; Path=/'],
        );

        const mergedComma1 = mergeCookieHeader('', 'theme=dark; Path=/, sid=abc123; Path=/; HttpOnly', fixedNow);
        assert.equal(mergedComma1, 'theme=dark; sid=abc123');
        assert.equal(extractSid(mergedComma1), 'abc123');

        const mergedComma2 = mergeCookieHeader('', 'theme=dark; HttpOnly, sid=abc456; Path=/', fixedNow);
        assert.equal(mergedComma2, 'theme=dark; sid=abc456');
        assert.equal(extractSid(mergedComma2), 'abc456');

        const mergedSig = mergeCookieHeader('', 'sid=abc789; Path=/; HttpOnly, sid.sig=xyz; Path=/; HttpOnly', fixedNow);
        assert.equal(mergedSig, 'sid=abc789; sid.sig=xyz');
        assert.equal(extractSid(mergedSig), 'abc789');

        const mergedExpiresComma = mergeCookieHeader(
            'old=keep; theme=light',
            'old=gone; Expires=Wed, 21 Oct 2015 07:28:00 GMT, sid=fresh999; Path=/',
            fixedNow,
        );
        assert.equal(mergedExpiresComma, 'theme=light; sid=fresh999');
        assert.equal(extractSid(mergedExpiresComma), 'fresh999');

        // 2. Unknown attributes containing '=' (e.g. Version=1, CustomAttr=foo) must NOT leak into Cookie header
        const mergedUnknownAttrs = mergeCookieHeader(
            '',
            ['sid=clean123; Version=1; CustomAttr=bar; Path=/; HttpOnly'],
            fixedNow,
        );
        assert.equal(mergedUnknownAttrs, 'sid=clean123');

        // 3. Max-Age<=0 and past Expires delete existing cookies even with non-empty values; Max-Age takes precedence over Expires
        assert.equal(
            mergeCookieHeader('sid=live; theme=dark', 'sid=deleted; Max-Age=0; Path=/', fixedNow),
            'theme=dark',
        );
        assert.equal(
            mergeCookieHeader('sid=live; theme=dark', 'sid=deleted; Max-Age=-10; Path=/', fixedNow),
            'theme=dark',
        );
        assert.equal(
            mergeCookieHeader('sid=live; theme=dark', 'sid=deleted; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/', fixedNow),
            'theme=dark',
        );
        assert.equal(
            mergeCookieHeader(
                'sid=old',
                'sid=still-alive; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
                fixedNow,
            ),
            'sid=still-alive',
        );
        assert.equal(
            mergeCookieHeader(
                'sid=old',
                'sid=dead-now; Max-Age=0; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/',
                fixedNow,
            ),
            '',
        );
    });

    it('guards stale WS close/error events with this.ws === ws and prevents post-dispose zombie WebSockets/timers', async () => {
        const hydroHostPath = require.resolve('../src/hosts/hydro.ts');
        const vj4HostPath = require.resolve('../src/hosts/vj4.ts');
        const originalLoad = Module._load;
        const prevHydroGlobal = (global as any).Hydro;
        const prevHydro = require.cache[hydroHostPath];
        const prevVj4 = require.cache[vj4HostPath];

        const createdSockets: Array<{ readyState: number; closedCount: number; sent: string[]; emitter: EventEmitter }> = [];
        let sysinfoGate: { promise: Promise<any>; resolve: (v: any) => void } | null = null;

        class FakeWS extends EventEmitter {
            static OPEN = 1;
            readyState = 1;
            closedCount = 0;
            sent: string[] = [];

            constructor() {
                super();
                createdSockets.push(this as any);
                (this as any).emitter = this;
            }

            send(payload: string) {
                this.sent.push(payload);
            }

            close() {
                this.closedCount += 1;
                this.readyState = 3;
            }
        }

        const origSetInterval = global.setInterval;
        const origClearInterval = global.clearInterval;
        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        const activeIntervals = new Set<number>();
        let nextIntervalId = 1;
        const clearedIntervals: number[] = [];
        const scheduledRetries: Array<() => void> = [];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'ws') return FakeWS;
            if (request === '@hydrooj/utils/lib/sysinfo') {
                return {
                    get: () => (sysinfoGate ? sysinfoGate.promise : Promise.resolve({ mid: 'mid-1' })),
                    update: async () => ['mid-1', {}],
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let HydroHost: any;
        let Vj4Host: any;
        try {
            (global as any).Hydro = {};
            delete require.cache[hydroHostPath];
            delete require.cache[vj4HostPath];
            HydroHost = require(hydroHostPath).default;
            Vj4Host = require(vj4HostPath).default;
        } finally {
            Module._load = originalLoad;
            (global as any).Hydro = prevHydroGlobal;
            if (prevHydro) require.cache[hydroHostPath] = prevHydro;
            else delete require.cache[hydroHostPath];
            if (prevVj4) require.cache[vj4HostPath] = prevVj4;
            else delete require.cache[vj4HostPath];
        }

        (global as any).setInterval = () => {
            const id = nextIntervalId++;
            activeIntervals.add(id);
            return id;
        };
        (global as any).clearInterval = (id: number) => {
            clearedIntervals.push(id);
            activeIntervals.delete(id);
        };
        (global as any).setTimeout = (fn: () => void) => {
            scheduledRetries.push(fn);
            return { id: scheduledRetries.length };
        };
        (global as any).clearTimeout = () => {};

        try {
            const queue = new PQueue({ concurrency: 1 });

            // (a) Hydro: stale ws1 delayed close/error must NOT stop active ws2 statusInterval or schedule duplicate retry
            const hydro = new HydroHost({
                server_url: 'http://localhost:8888/',
                cookie: 'sid=abc123',
                noStatus: false,
                host: 'hydro-stale',
            });
            const p1 = hydro.consume(queue);
            const ws1 = createdSockets[createdSockets.length - 1];
            ws1.emitter.emit('open');
            await p1;
            const interval1 = nextIntervalId - 1;
            assert.equal(activeIntervals.has(interval1), true);

            // Reconnect directly to ws2 (replacing hydro.ws) before ws1 emits delayed error/close
            const p2 = hydro.consume(queue);
            const ws2 = createdSockets[createdSockets.length - 1];
            ws2.emitter.emit('open');
            await p2;
            const interval2 = nextIntervalId - 1;
            assert.notEqual(interval2, interval1);
            assert.equal(activeIntervals.has(interval2), true);
            assert.equal(scheduledRetries.length, 0);

            ws1.emitter.emit('error', new Error('stale ws1 error'));
            ws1.emitter.emit('close', 1006, Buffer.from('stale close'));
            assert.equal(activeIntervals.has(interval2), true, 'stale ws1 disconnect must not stop active ws2 statusInterval');
            assert.equal(hydro.ws, ws2, 'stale ws1 disconnect must not clear active ws2');
            assert.equal(scheduledRetries.length, 0, 'stale ws1 disconnect must not schedule duplicate retry');
            hydro.dispose();
            assert.equal(activeIntervals.has(interval2), false);

            // (a2) VJ4: stale ws1 delayed close/error must NOT clear active ws2 or schedule duplicate retry
            const vj4Stale = new Vj4Host({
                server_url: 'http://localhost:8888/',
                cookie: 'sid=abc123',
                noStatus: true,
                host: 'vj4-stale',
            });
            vj4Stale.get = async () => ({ body: { entropy: 'e1' }, headers: {} });
            const vp1 = vj4Stale.consume(queue);
            await Promise.resolve();
            const vws1 = createdSockets[createdSockets.length - 1];
            vws1.emitter.emit('open');
            await vp1;

            const vp2 = vj4Stale.consume(queue);
            await Promise.resolve();
            const vws2 = createdSockets[createdSockets.length - 1];
            vws2.emitter.emit('open');
            await vp2;

            vws1.emitter.emit('error', new Error('stale vj4 error'));
            vws1.emitter.emit('close', 1006, Buffer.from('stale vj4 close'));
            assert.equal(vj4Stale.ws, vws2);
            assert.equal(scheduledRetries.length, 0);
            vj4Stale.dispose();

            // (b) VJ4.consume aborted by dispose() during judge/consume-conn/info must NOT open a WebSocket
            const socketsBeforeVj4Dispose = createdSockets.length;
            const infoDeferred = Promise.withResolvers<any>();
            const vj4Disposing = new Vj4Host({
                server_url: 'http://localhost:8888/',
                cookie: 'sid=abc123',
                noStatus: true,
                host: 'vj4-disposing',
            });
            vj4Disposing.get = () => infoDeferred.promise;
            const consumePromise = vj4Disposing.consume(queue);
            vj4Disposing.dispose();
            infoDeferred.resolve({ body: { entropy: 'late-entropy' }, headers: {} });
            await consumePromise;
            assert.equal(createdSockets.length, socketsBeforeVj4Dispose, 'disposed VJ4 must not open a WebSocket after HTTP resolves');

            // (c) Hydro.consume aborted by dispose() during sysinfo.get() on open must NOT start statusInterval or leave WS open
            const intervalsBeforeHydroDispose = activeIntervals.size;
            sysinfoGate = Promise.withResolvers<any>();
            const hydroDisposing = new HydroHost({
                server_url: 'http://localhost:8888/',
                cookie: 'sid=abc123',
                noStatus: false,
                host: 'hydro-disposing',
            });
            const hydroConsumePromise = hydroDisposing.consume(queue);
            const openWs = createdSockets[createdSockets.length - 1];
            openWs.emitter.emit('open');
            hydroDisposing.dispose();
            sysinfoGate.resolve({ mid: 'late-mid' });
            await hydroConsumePromise;
            sysinfoGate = null;
            assert.equal(activeIntervals.size, intervalsBeforeHydroDispose, 'disposed Hydro must not start statusInterval after sysinfo resolves');
            assert.ok(openWs.closedCount >= 1, 'disposed Hydro must close the WebSocket');
            assert.equal(openWs.readyState, 3);
        } finally {
            sysinfoGate = null;
            global.setInterval = origSetInterval;
            global.clearInterval = origClearInterval;
            global.setTimeout = origSetTimeout;
            global.clearTimeout = origClearTimeout;
        }
    });
});

describe('ARCH-072 live config propagation for sandbox concurrency and builtin session.config.detail', () => {
    it('dynamically updates sandbox queue.concurrency on overrideConfig() hot reloads', async () => {
        const configPath = require.resolve('../src/config.ts');
        const sandboxPath = require.resolve('../src/sandbox.ts');
        const clientPath = require.resolve('../src/sandbox/client.ts');
        const prevHydro = (global as any).Hydro;
        const prevConfig = require.cache[configPath];
        const prevSandbox = require.cache[sandboxPath];
        const prevClient = require.cache[clientPath];

        let active = 0;
        let maxActive = 0;

        try {
            (global as any).Hydro = {};
            delete require.cache[configPath];
            delete require.cache[sandboxPath];
            require.cache[clientPath] = {
                id: clientPath,
                filename: clientPath,
                loaded: true,
                exports: {
                    __esModule: true,
                    default: {
                        async version() {
                            return { copyOutOptional: true };
                        },
                        async run() {
                            active += 1;
                            maxActive = Math.max(maxActive, active);
                            await new Promise((resolve) => setTimeout(resolve, 25));
                            active -= 1;
                            return [{ status: SandboxStatus.Accepted, exitStatus: 0, time: 10_000_000, memory: 1024 * 1024, files: {} }];
                        },
                        async deleteFile() {
                            return undefined;
                        },
                    },
                },
            } as NodeModule;

            const configMod = require(configPath) as typeof import('../src/config');
            configMod.overrideConfig({ parallelism: 1, concurrency: 1 } as any);
            const sandboxMod = require(sandboxPath) as typeof import('../src/sandbox');

            assert.equal(sandboxMod.getSandboxConcurrency(), 1);
            await Promise.all([
                sandboxMod.runQueued('/bin/true', {}, 'r1'),
                sandboxMod.runQueued('/bin/true', {}, 'r2'),
                sandboxMod.runQueued('/bin/true', {}, 'r3'),
            ]);
            assert.equal(maxActive, 1, 'initial concurrency=1 must run tasks serially');

            // Hot reload to concurrency=3
            maxActive = 0;
            configMod.overrideConfig({ parallelism: 1, concurrency: 3 } as any);
            assert.equal(sandboxMod.getSandboxConcurrency(), 3);
            await Promise.all([
                sandboxMod.runQueued('/bin/true', {}, 'r4'),
                sandboxMod.runQueued('/bin/true', {}, 'r5'),
                sandboxMod.runQueued('/bin/true', {}, 'r6'),
            ]);
            assert.equal(maxActive, 3, 'hot-reloaded concurrency=3 must allow 3 concurrent runs');

            // Fallback to parallelism when concurrency is unset / 0, and clamp to >= 1
            configMod.overrideConfig({ parallelism: 4, concurrency: 0 } as any);
            assert.equal(sandboxMod.getSandboxConcurrency(), 4);
            configMod.overrideConfig({ parallelism: 1, concurrency: -5 } as any);
            assert.equal(sandboxMod.getSandboxConcurrency(), 1);
        } finally {
            (global as any).Hydro = prevHydro;
            if (prevSandbox) require.cache[sandboxPath] = prevSandbox;
            else delete require.cache[sandboxPath];
            if (prevConfig) require.cache[configPath] = prevConfig;
            else delete require.cache[configPath];
            if (prevClient) require.cache[clientPath] = prevClient;
            else delete require.cache[clientPath];
        }
    });

    it('exposes builtin session.config.detail as a live getter tracking overrideConfig()', () => {
        const configPath = require.resolve('../src/config.ts');
        const builtinPath = require.resolve('../src/hosts/builtin.ts');
        const originalLoad = Module._load;
        const prevHydro = (global as any).Hydro;
        const prevConfig = require.cache[configPath];
        const prevBuiltin = require.cache[builtinPath];

        try {
            (global as any).Hydro = {};
            delete require.cache[configPath];
            delete require.cache[builtinPath];
            const configMod = require(configPath) as typeof import('../src/config');
            configMod.overrideConfig({ detail: 'full' } as any);

            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === builtinPath) {
                    if (request === 'hydrooj') return { SettingModel: { langs: {} } };
                    if (request === 'hydrooj/src/model/setting') return { langs: {} };
                    if (request === '@hydrooj/utils/lib/sysinfo') return { get: async () => ({ mid: 'm' }) };
                    if (request === '../info') return { compilerVersions: async () => ({}), stackSize: async () => 0 };
                    if (request === '../sandbox') return { versionCheck: async () => true };
                    if (request === '../task') return { JudgeTask: class {} };
                    if (request === '../tracing') return { initTracing() {} };
                }
                return originalLoad.call(this, request, parent, isMain);
            };

            const builtinMod = require(builtinPath) as typeof import('../src/hosts/builtin');
            const spreadSession = { ...builtinMod.session };
            assert.equal(builtinMod.session.config.detail, 'full');
            assert.equal(spreadSession.config.detail, 'full');

            configMod.overrideConfig({ detail: 'case' } as any);
            assert.equal(builtinMod.session.config.detail, 'case');
            assert.equal(spreadSession.config.detail, 'case');

            configMod.overrideConfig({ detail: 'none' } as any);
            assert.equal(builtinMod.session.config.detail, 'none');
            assert.equal(spreadSession.config.detail, 'none');
        } finally {
            Module._load = originalLoad;
            (global as any).Hydro = prevHydro;
            if (prevBuiltin) require.cache[builtinPath] = prevBuiltin;
            else delete require.cache[builtinPath];
            if (prevConfig) require.cache[configPath] = prevConfig;
            else delete require.cache[configPath];
        }
    });
});

describe('ARCH-073 compile cache key isolation, removal invalidation, merge & stale snapshot guard', () => {
    it('keys *cache by (type, sourceFile, langId, etagsSnapshot), clears compileCache on removal-only updates, merges concurrent writes, and skips stale writes', async () => {
        const taskPath = require.resolve('../src/task.ts');
        const originalLoad = Module._load;
        const prevHydroGlobal = (global as any).Hydro;
        const prevTask = require.cache[taskPath];
        const cacheDir = await mkdtemp(join(tmpdir(), 'hydrojudge-arch073-'));
        const compileCalls: Array<{ file: string; langKey: string }> = [];
        const getCalls: Array<{ fileId: string; dest: string }> = [];
        let compileHook: ((file: string, langKey: string) => Promise<void>) | null = null;
        let compileSeq = 0;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === taskPath) {
                if (request === './config') {
                    return {
                        getConfig: (key: string) => (key === 'cache_dir' ? cacheDir : ''),
                    };
                }
                if (request === './compile') {
                    return {
                        __esModule: true,
                        default: async (lang: any, code: { src: string }) => {
                            compileCalls.push({ file: basename(code.src), langKey: lang.key });
                            if (compileHook) await compileHook(basename(code.src), lang.key);
                            const id = ++compileSeq;
                            return {
                                execute: `/w/bin_${basename(code.src)}_${lang.key}_${id}`,
                                copyIn: {
                                    foo: { fileId: `fid-${id}` },
                                    'testlib.h': { src: '/fake/testlib.h' },
                                },
                                clean: async () => {},
                                [Symbol.asyncDispose]: async () => {},
                                _cacheable: 'foo',
                            };
                        },
                    };
                }
                if (request === './sandbox') {
                    return {
                        get: async (fileId: string, dest: string) => {
                            getCalls.push({ fileId, dest });
                            await writeFile(dest, `binary:${fileId}`);
                        },
                        runQueued: async () => ({ stdout: '' }),
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let JudgeTask: typeof import('../src/task').JudgeTask;
        try {
            (global as any).Hydro = {};
            delete require.cache[taskPath];
            JudgeTask = require(taskPath).JudgeTask;
        } finally {
            Module._load = originalLoad;
            (global as any).Hydro = prevHydroGlobal;
            if (prevTask) require.cache[taskPath] = prevTask;
            else delete require.cache[taskPath];
        }

        const makeSession = () => ({
            config: { detail: 'full' as const, host: 'test' },
            getLang(name: string, doThrow = true) {
                if (name === 'cc' || name === 'cc.cc20') return { key: name, code_file: 'foo.cc', execute: '/w/foo' } as any;
                if (doThrow) throw new Error(`unknown ${name}`);
                return null as any;
            },
            getReporter: () => ({ next() {}, end() {} }),
            async fetchFile(_ns: string, files: Record<string, string>) {
                for (const [name, dest] of Object.entries(files)) {
                    await writeFile(dest, `// ${name}\nint main() { return 0; }\n`);
                }
                return null;
            },
            async postFile() {
                return undefined;
            },
        });

        const makeTask = () => {
            const task = new JudgeTask(makeSession() as any, { rid: '1', domainId: 'system', source: 'system/1001' } as any);
            task.next = () => {};
            task.config = { user_extra_files: [], judge_extra_files: [] } as any;
            return task;
        };

        try {
            const baseFiles = [
                { name: 'gen1.cpp', etag: 'e1', lastModified: 't1', size: 10 },
                { name: 'gen2.cpp', etag: 'e2', lastModified: 't1', size: 10 },
                { name: 'std.cpp', etag: 'e3', lastModified: 't1', size: 10 },
                { name: 'extra.h', etag: 'e4', lastModified: 't1', size: 10 },
            ];

            // 1. Distinct cache keys & filenames for different sourceFile and different langId of the same type
            const task1 = makeTask();
            task1.folder = await task1.cacheOpen('system/1001', baseFiles as any);
            const rGen1Cc = await task1.compileLocalFile('generator', { file: 'gen1.cpp', lang: 'cc' });
            const rGen2Cc = await task1.compileLocalFile('generator', { file: 'gen2.cpp', lang: 'cc' });
            const rGen1Cc20 = await task1.compileLocalFile('generator', { file: 'gen1.cpp', lang: 'cc.cc20' });
            assert.equal(compileCalls.length, 3, 'different sourceFile and langId must not collide');
            const cachedPaths = getCalls.map((c) => basename(c.dest));
            assert.equal(new Set(cachedPaths).size, 3, 'each cache entry must write to a distinct filename');
            assert.ok(cachedPaths.every((name) => name !== '_generator.cache'));
            assert.notEqual(rGen1Cc.execute, rGen2Cc.execute);
            assert.notEqual(rGen1Cc.execute, rGen1Cc20.execute);

            // Second task on same snapshot hits all 3 cached entries without recompiling
            const task2 = makeTask();
            task2.folder = await task2.cacheOpen('system/1001', baseFiles as any);
            const hitGen1 = await task2.compileLocalFile('generator', { file: 'gen1.cpp', lang: 'cc' });
            const hitGen2 = await task2.compileLocalFile('generator', { file: 'gen2.cpp', lang: 'cc' });
            const hitGen1Cc20 = await task2.compileLocalFile('generator', { file: 'gen1.cpp', lang: 'cc.cc20' });
            assert.equal(compileCalls.length, 3, 'reopening identical snapshot must hit per-key compile cache');
            assert.equal(hitGen1.execute, rGen1Cc.execute);
            assert.equal(hitGen2.execute, rGen2Cc.execute);
            assert.equal(hitGen1Cc20.execute, rGen1Cc20.execute);

            // 2. Removal-only update (allFilesToRemove.length > 0, filenames.length === 0) clears this.compileCache
            const filesWithoutExtra = baseFiles.filter((f) => f.name !== 'extra.h');
            const task3 = makeTask();
            task3.folder = await task3.cacheOpen('system/1001', filesWithoutExtra as any);
            assert.deepEqual(task3.compileCache, {}, 'removal-only cacheOpen must clear this.compileCache');
            await task3.compileLocalFile('generator', { file: 'gen1.cpp', lang: 'cc' });
            assert.equal(compileCalls.length, 4, 'must recompile after removal-only cache invalidation');

            // 3. Concurrent compileLocalFile calls on the same snapshot merge into disk *cache without clobbering
            const taskA = makeTask();
            const taskB = makeTask();
            taskA.folder = await taskA.cacheOpen('system/1001', filesWithoutExtra as any);
            taskB.folder = await taskB.cacheOpen('system/1001', filesWithoutExtra as any);
            await Promise.all([
                taskA.compileLocalFile('generator', { file: 'gen2.cpp', lang: 'cc' }),
                taskB.compileLocalFile('std', { file: 'std.cpp', lang: 'cc' }),
            ]);
            const diskAfterMerge = JSON.parse(await readFile(join(taskA.folder, 'etags'), 'utf-8'));
            const cacheKeysAfterMerge = Object.keys(diskAfterMerge['*cache'] || {});
            assert.ok(cacheKeysAfterMerge.some((k) => k.includes('"gen1.cpp"')));
            assert.ok(cacheKeysAfterMerge.some((k) => k.includes('"gen2.cpp"')));
            assert.ok(cacheKeysAfterMerge.some((k) => k.includes('"std.cpp"')));

            // 4. Stale snapshot guard: if cacheOpen updates etags while compileLocalFile is compiling,
            //    stale compile must NOT write *cache or overwrite the newer snapshot's etags
            const taskStale = makeTask();
            taskStale.folder = await taskStale.cacheOpen('system/1001', filesWithoutExtra as any);
            const updatedFiles = filesWithoutExtra.map((f) =>
                f.name === 'std.cpp' ? { ...f, etag: 'e3-v2', lastModified: 't2' } : f,
            );
            const getCallsBeforeStale = getCalls.length;
            compileHook = async () => {
                compileHook = null;
                const taskNewer = makeTask();
                await taskNewer.cacheOpen('system/1001', updatedFiles as any);
            };
            await taskStale.compileLocalFile('std', { file: 'std.cpp', lang: 'cc.cc20' });
            assert.equal(getCalls.length, getCallsBeforeStale, 'stale compile must skip downloading .cache binary');
            const diskAfterStale = JSON.parse(await readFile(join(taskStale.folder, 'etags'), 'utf-8'));
            assert.equal(diskAfterStale['std.cpp'], 'e3-v2t2');
            assert.equal(diskAfterStale['*cache'], undefined, 'stale compile must not pollute newer etags with *cache');
        } finally {
            await rm(cacheDir, { recursive: true, force: true });
        }
    });
});
