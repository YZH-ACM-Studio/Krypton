import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';

const Module = require('module');
const framework = require('../../../framework/framework');

const workspaceRoot = resolve(__dirname, '../../..');

type AnyDoc = Record<string, unknown>;

function compareValues(left: unknown, right: unknown): number {
    if (left instanceof Date && right instanceof Date) return left.getTime() - right.getTime();
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left).localeCompare(String(right));
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    return String(left).localeCompare(String(right));
}

function matchesMongoFilter(doc: AnyDoc, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, cond]) => {
        const value = doc[key];
        if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof ObjectId) && !Array.isArray(cond)) {
            const ops = cond as Record<string, unknown>;
            for (const [op, expected] of Object.entries(ops)) {
                if (op === '$gt' && !(compareValues(value, expected) > 0)) return false;
                else if (op === '$gte' && !(compareValues(value, expected) >= 0)) return false;
                else if (op === '$lt' && !(compareValues(value, expected) < 0)) return false;
                else if (op === '$lte' && !(compareValues(value, expected) <= 0)) return false;
                else if (op !== '$gt' && op !== '$gte' && op !== '$lt' && op !== '$lte') {
                    throw new Error(`Unsupported test filter operator: ${op}`);
                }
            }
            return true;
        }
        if (value instanceof ObjectId || cond instanceof ObjectId) return String(value) === String(cond);
        if (value instanceof Date && cond instanceof Date) return value.getTime() === cond.getTime();
        return value === cond;
    });
}

function sortMongoRows(rows: AnyDoc[], spec: Record<string, number>): AnyDoc[] {
    const entries = Object.entries(spec);
    return [...rows].sort((a, b) => {
        for (const [key, dir] of entries) {
            const cmp = compareValues(a[key], b[key]);
            if (cmp !== 0) return dir < 0 ? -cmp : cmp;
        }
        return 0;
    });
}

function createDropboxHarness() {
    const docs: AnyDoc[] = [];
    const stored = new Map<string, Buffer>();
    const findCalls: Array<{
        filter: Record<string, unknown>;
        sortSpec: Record<string, number> | null;
        skipVal: number | null;
        limitVal: number | null;
    }> = [];
    const createdIndexes: Array<{ keys: Record<string, number>; options: Record<string, unknown> }> = [];
    const storageDelCalls: string[][] = [];
    let deleteOneCalls = 0;
    const loggerErrors: string[] = [];
    let failStorageDel: Error | null = null;
    let delayStorageDelMs = 0;

    const filesColl = {
        async createIndex(keys: Record<string, number>, options: Record<string, unknown> = {}) {
            createdIndexes.push({ keys, options });
            return String(options.name ?? 'idx');
        },
        async insertOne(doc: AnyDoc) {
            docs.push({ ...doc });
            return { acknowledged: true, insertedId: doc._id };
        },
        async findOne(filter: Record<string, unknown>) {
            const found = docs.find((d) => matchesMongoFilter(d, filter));
            return found ? { ...found } : null;
        },
        find(filter: Record<string, unknown> = {}) {
            const call = {
                filter,
                sortSpec: null as Record<string, number> | null,
                skipVal: null as number | null,
                limitVal: null as number | null,
            };
            findCalls.push(call);
            const cursor = {
                sort(spec: Record<string, number>) {
                    call.sortSpec = spec;
                    return cursor;
                },
                skip(n: number) {
                    call.skipVal = n;
                    return cursor;
                },
                limit(n: number) {
                    call.limitVal = n;
                    return cursor;
                },
                async toArray() {
                    let rows = docs.filter((d) => matchesMongoFilter(d, filter)).map((d) => ({ ...d }));
                    if (call.sortSpec) rows = sortMongoRows(rows, call.sortSpec);
                    if (call.skipVal !== null) rows = rows.slice(call.skipVal);
                    if (call.limitVal !== null) rows = rows.slice(0, call.limitVal);
                    return rows;
                },
            };
            return cursor;
        },
        async deleteOne(filter: Record<string, unknown>) {
            deleteOneCalls += 1;
            const idx = docs.findIndex((d) => matchesMongoFilter(d, filter));
            if (idx < 0) return { acknowledged: true, deletedCount: 0 };
            docs.splice(idx, 1);
            return { acknowledged: true, deletedCount: 1 };
        },
    };

    const dbPath = require.resolve('../../krypton-admin-dropbox/src/db.ts');
    const modelPath = require.resolve('../../krypton-admin-dropbox/src/model.ts');
    const authPath = require.resolve('../../krypton-admin-dropbox/src/auth.ts');
    const errorsPath = require.resolve('../../krypton-admin-dropbox/src/errors.ts');
    const typesPath = require.resolve('../../krypton-admin-dropbox/src/types.ts');
    const originalLoad = Module._load;

    const savedCache = new Map<string, NodeModule | undefined>();
    for (const p of [dbPath, modelPath, authPath, errorsPath, typesPath]) {
        savedCache.set(p, require.cache[p]);
        delete require.cache[p];
    }

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        const filename = parent?.filename || '';
        if (filename === modelPath && request === '@hydrooj/utils') {
            const realUtils = originalLoad.call(this, request, parent, isMain);
            return {
                ...realUtils,
                Logger: function MockLogger() {
                    return {
                        info() {},
                        warn() {},
                        error(...args: unknown[]) {
                            loggerErrors.push(args.map((x) => String(x)).join(' '));
                        },
                    };
                },
            };
        }
        if (request === 'hydrooj' && filename.includes('krypton-admin-dropbox/src')) {
            return {
                CreateError: framework.CreateError,
                ForbiddenError: framework.ForbiddenError,
                NotFoundError: framework.NotFoundError,
                UserFacingError: framework.UserFacingError,
                ObjectId,
                PRIV,
                db: {
                    collection: () => filesColl,
                },
                StorageModel: {
                    async put(path: string, file: Buffer) {
                        stored.set(path, file);
                        return path;
                    },
                    async del(paths: string[]) {
                        if (delayStorageDelMs > 0) {
                            await new Promise((r) => setTimeout(r, delayStorageDelMs));
                        }
                        if (failStorageDel) throw failStorageDel;
                        storageDelCalls.push([...paths]);
                        for (const p of paths) stored.delete(p);
                    },
                    async getMeta(path: string) {
                        const buf = stored.get(path);
                        return buf ? { size: buf.length } : null;
                    },
                    async exists(path: string) {
                        return stored.has(path);
                    },
                    async signDownloadLink(path: string, name: string) {
                        return `https://signed.test/${path}?name=${encodeURIComponent(name)}`;
                    },
                },
                SettingModel: { Setting: (...args: unknown[]) => args },
                SystemModel: { get: () => null },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    let dbMod: typeof import('../../krypton-admin-dropbox/src/db');
    let modelMod: typeof import('../../krypton-admin-dropbox/src/model');
    let typesMod: typeof import('../../krypton-admin-dropbox/src/types');
    try {
        typesMod = require(typesPath);
        dbMod = require(dbPath);
        modelMod = require(modelPath);
    } finally {
        Module._load = originalLoad;
        for (const [p, cached] of savedCache.entries()) {
            if (cached) require.cache[p] = cached;
            else delete require.cache[p];
        }
    }

    function seedDoc(opts: { domainId?: string; originalName: string; createdAt: Date; expireAt: Date }) {
        const domainId = opts.domainId ?? 'system';
        const _id = new ObjectId();
        const storagePath = typesMod.dropboxStoragePath(domainId, String(_id));
        const body = Buffer.from(`%PDF-1.4\n${opts.originalName}`);
        stored.set(storagePath, body);
        const doc = {
            _id,
            domainId,
            ownerUid: 2,
            originalName: opts.originalName,
            storagePath,
            size: body.length,
            sha256: 'a'.repeat(64),
            createdAt: opts.createdAt,
            expireAt: opts.expireAt,
            note: null,
        };
        docs.push(doc);
        return doc;
    }

    return {
        docs,
        stored,
        findCalls,
        createdIndexes,
        storageDelCalls,
        loggerErrors,
        get deleteOneCalls() {
            return deleteOneCalls;
        },
        setFailStorageDel(err: Error | null) {
            failStorageDel = err;
        },
        setDelayStorageDelMs(ms: number) {
            delayStorageDelMs = ms;
        },
        dbMod,
        modelMod,
        seedDoc,
    };
}

function adminActor(domainId = 'system', id = 2) {
    return {
        _id: id,
        domainId,
        hasPriv(priv: number) {
            return priv === PRIV.PRIV_EDIT_SYSTEM;
        },
    };
}

describe('DROPBOX-01: O(page) GET list without synchronous 1+5N purgeExpired', () => {
    it('ensures expireAt and compound domainId+expireAt indexes without TTL expireAfterSeconds', async () => {
        const h = createDropboxHarness();
        await h.dbMod.ensureIndexes();

        const byName = new Map(h.createdIndexes.map((idx) => [idx.options.name, idx]));
        expect(byName.get('admin_dropbox_expireAt')?.keys).to.deep.equal({ expireAt: 1 });
        expect(byName.get('admin_dropbox_domain_expireAt')?.keys).to.deep.equal({ domainId: 1, expireAt: 1 });
        expect(byName.get('admin_dropbox_domain_created')?.keys).to.deep.equal({ domainId: 1, createdAt: -1 });
        expect(byName.get('admin_dropbox_storage_path_uq')?.options.unique).to.equal(true);
        for (const idx of h.createdIndexes) {
            expect(idx.options).to.not.have.property('expireAfterSeconds');
        }
    });

    it('filters expired docs in Mongo during list() with zero StorageModel.del/deleteOne work and supports O(page) skip/limit', async () => {
        const h = createDropboxHarness();
        const now = Date.now();

        for (let i = 0; i < 25; i += 1) {
            h.seedDoc({
                originalName: `expired-${i}.pdf`,
                createdAt: new Date(now - (100 + i) * 60_000),
                expireAt: new Date(now - (i + 1) * 1000),
            });
        }
        const live1 = h.seedDoc({
            originalName: 'live-oldest.pdf',
            createdAt: new Date(now - 30_000),
            expireAt: new Date(now + 60_000),
        });
        const live2 = h.seedDoc({
            originalName: 'live-middle.pdf',
            createdAt: new Date(now - 20_000),
            expireAt: new Date(now + 120_000),
        });
        const live3 = h.seedDoc({
            originalName: 'live-newest.pdf',
            createdAt: new Date(now - 10_000),
            expireAt: new Date(now + 180_000),
        });

        const allLive = await h.modelMod.list(adminActor());
        expect(allLive.map((d) => d.originalName)).to.deep.equal([
            live3.originalName,
            live2.originalName,
            live1.originalName,
        ]);
        expect(h.storageDelCalls).to.have.lengthOf(0);
        expect(h.deleteOneCalls).to.equal(0);
        expect(h.findCalls).to.have.lengthOf(1);
        expect(h.findCalls[0].filter.domainId).to.equal('system');
        expect((h.findCalls[0].filter.expireAt as { $gt?: unknown })?.$gt).to.be.instanceOf(Date);
        expect(h.findCalls[0].sortSpec).to.deep.equal({ createdAt: -1, _id: -1 });

        const page = await h.modelMod.list(adminActor(), { skip: 1, limit: 1 });
        expect(page.map((d) => d.originalName)).to.deep.equal([live2.originalName]);
        expect(h.findCalls[1].skipVal).to.equal(1);
        expect(h.findCalls[1].limitVal).to.equal(1);
        expect(h.storageDelCalls).to.have.lengthOf(0);
        expect(h.deleteOneCalls).to.equal(0);
    });

    it('bounds explicit purgeExpired and opt-in list({ purgeExpired: true }) to a capped batch oldest-first', async () => {
        const h = createDropboxHarness();
        const now = Date.now();
        const expiredDocs = [];
        for (let i = 0; i < 6; i += 1) {
            expiredDocs.push(
                h.seedDoc({
                    originalName: `exp-${i}.pdf`,
                    createdAt: new Date(now - (100 - i) * 60_000),
                    expireAt: new Date(now - (6 - i) * 1000),
                }),
            );
        }
        const live = h.seedDoc({
            originalName: 'still-live.pdf',
            createdAt: new Date(now - 5000),
            expireAt: new Date(now + 60_000),
        });

        const firstBatch = await h.modelMod.purgeExpired('system', { limit: 2 });
        expect(firstBatch).to.equal(2);
        expect(h.storageDelCalls).to.have.lengthOf(2);
        expect(h.deleteOneCalls).to.equal(2);
        expect(h.findCalls[0].sortSpec).to.deep.equal({ expireAt: 1, _id: 1 });
        expect(h.findCalls[0].limitVal).to.equal(2);
        expect(h.stored.has(expiredDocs[0].storagePath)).to.equal(false);
        expect(h.stored.has(expiredDocs[1].storagePath)).to.equal(false);
        expect(h.stored.has(expiredDocs[2].storagePath)).to.equal(true);
        expect(h.stored.has(live.storagePath)).to.equal(true);

        const listedAfterOptIn = await h.modelMod.list(adminActor(), { purgeExpired: true, purgeLimit: 2 });
        expect(listedAfterOptIn.map((d) => d.originalName)).to.deep.equal([live.originalName]);
        expect(h.storageDelCalls).to.have.lengthOf(4);
        expect(h.docs).to.have.lengthOf(3); // 2 remaining expired + 1 live
    });

    it('keeps scheduled purge sweep single-flight, error-safe, and skips CLI mode', async () => {
        const h = createDropboxHarness();
        const now = Date.now();
        h.seedDoc({
            originalName: 'exp-a.pdf',
            createdAt: new Date(now - 20_000),
            expireAt: new Date(now - 2000),
        });
        h.seedDoc({
            originalName: 'exp-b.pdf',
            createdAt: new Date(now - 10_000),
            expireAt: new Date(now - 1000),
        });

        h.setDelayStorageDelMs(15);
        const [r1, r2] = await Promise.all([
            h.modelMod.runScheduledPurgeSweep({ limit: 10 }),
            h.modelMod.runScheduledPurgeSweep({ limit: 10 }),
        ]);
        expect(r1).to.equal(2);
        expect(r2).to.equal(2);
        expect(h.storageDelCalls).to.have.lengthOf(2);

        h.setDelayStorageDelMs(0);
        h.seedDoc({
            originalName: 'exp-err.pdf',
            createdAt: new Date(now - 5000),
            expireAt: new Date(now - 500),
        });
        h.setFailStorageDel(new Error('storage offline'));
        const failedCount = await h.modelMod.runScheduledPurgeSweep({ limit: 10 });
        expect(failedCount).to.equal(0);
        expect(h.loggerErrors.some((msg) => msg.includes('expire_sweep_failed'))).to.equal(true);

        const events: string[] = [];
        let intervalMs = 0;
        let disposed = false;
        const fakeCtx = {
            on(event: string) {
                events.push(event);
            },
            effect(cb: () => () => void) {
                const cleanup = cb();
                cleanup();
            },
            setInterval(_cb: () => void, ms: number) {
                intervalMs = ms;
                return () => {
                    disposed = true;
                };
            },
        };
        const prevCli = process.env.HYDRO_CLI;
        try {
            delete process.env.HYDRO_CLI;
            h.modelMod.registerAdminDropboxPurgeSchedule(fakeCtx as any);
            expect(events).to.deep.equal(['app/started']);
            expect(intervalMs).to.equal(h.modelMod.ADMIN_DROPBOX_PURGE_INTERVAL_MS);
            expect(disposed).to.equal(true);

            events.length = 0;
            intervalMs = 0;
            process.env.HYDRO_CLI = 'true';
            h.modelMod.registerAdminDropboxPurgeSchedule(fakeCtx as any);
            expect(events).to.deep.equal([]);
            expect(intervalMs).to.equal(0);
        } finally {
            if (prevCli === undefined) delete process.env.HYDRO_CLI;
            else process.env.HYDRO_CLI = prevCli;
        }
    });
});

describe('CAMPUS-01: lazy Hydro/Mongo runtime boot and outage-resilient campus-net:tick', () => {
    it('loads daemon.ts and notify.ts in a clean Node process with zero Hydro/Mongo modules', () => {
        const script = `
            const daemon = require('./packages/krypton-campus-net/src/daemon.ts');
            const notify = require('./packages/krypton-campus-net/src/notify.ts');
            const cli = require('./packages/krypton-campus-net/src/cli.ts');
            const loaded = Object.keys(require.cache).filter((k) =>
                k.includes('/packages/hydrooj/src/') || k.includes('/mongodb/'),
            );
            process.stdout.write(JSON.stringify({
                hasTick: typeof daemon.tick === 'function',
                hasNotify: typeof notify.notifyRoot === 'function',
                hasRunCmd: typeof cli.runCampusNetTickCommand === 'function',
                loaded,
            }));
        `;
        const res = childProcess.spawnSync(process.execPath, ['-r', '@hydrooj/register', '-e', script], {
            cwd: workspaceRoot,
            encoding: 'utf8',
            timeout: 10_000,
        });
        expect(res.status, res.stderr || res.stdout).to.equal(0);
        const payload = JSON.parse(res.stdout);
        expect(payload).to.deep.equal({
            hasTick: true,
            hasNotify: true,
            hasRunCmd: true,
            loaded: [],
        });
    });

    it('boots zero Hydro/Mongo runtime on steady-state ticks (first up, up->up, steady dial_failed)', async () => {
        const { runCampusNetTickCommand } = require('../../krypton-campus-net/src/cli') as typeof import('../../krypton-campus-net/src/cli');
        const { EPortalLoginError } = require('../../krypton-campus-net/src/eportal') as typeof import('../../krypton-campus-net/src/eportal');

        let runtimeLoads = 0;
        const notified: unknown[] = [];
        const stateRef: { current: { connectivity: 'up' | 'down'; dialFailNotified: boolean; transitionPending?: true } | null } = {
            current: null,
        };
        const stateStore = {
            async load() {
                return stateRef.current;
            },
            async save(next: { connectivity: 'up' | 'down'; dialFailNotified: boolean; transitionPending?: true }) {
                stateRef.current = next;
            },
        };

        const firstTick = await runCampusNetTickCommand({}, {
            loadRuntime: async () => {
                runtimeLoads += 1;
            },
            notifyRoot: async (payload) => {
                notified.push(payload);
            },
            tickOptions: {
                stateStore,
                credentials: { username: 'u', password: 'p' },
                probeInternet: async () => ({ ok: true, detail: 'http 200 status OK' }),
                login: async () => {
                    throw new Error('must not dial while online');
                },
            },
        });
        expect(firstTick.connectivity).to.equal('up');
        expect(firstTick.notified).to.deep.equal([]);
        expect(runtimeLoads).to.equal(0);

        const steadyUp = await runCampusNetTickCommand({}, {
            loadRuntime: async () => {
                runtimeLoads += 1;
            },
            notifyRoot: async (payload) => {
                notified.push(payload);
            },
            tickOptions: {
                stateStore,
                credentials: { username: 'u', password: 'p' },
                probeInternet: async () => ({ ok: true, detail: 'http 200 status OK' }),
                login: async () => {
                    throw new Error('must not dial while online');
                },
            },
        });
        expect(steadyUp.connectivity).to.equal('up');
        expect(steadyUp.notified).to.deep.equal([]);
        expect(runtimeLoads).to.equal(0);

        stateRef.current = { connectivity: 'down', dialFailNotified: true };
        const steadyDialFail = await runCampusNetTickCommand({}, {
            loadRuntime: async () => {
                runtimeLoads += 1;
            },
            notifyRoot: async (payload) => {
                notified.push(payload);
            },
            tickOptions: {
                stateStore,
                credentials: { username: 'u', password: 'p' },
                probeInternet: async () => ({ ok: false, detail: 'timeout' }),
                login: async () => {
                    throw new EPortalLoginError('still denied');
                },
            },
        });
        expect(steadyDialFail.connectivity).to.equal('down');
        expect(steadyDialFail.dialAttempted).to.equal(true);
        expect(steadyDialFail.dialOk).to.equal(false);
        expect(steadyDialFail.notified).to.deep.equal([]);
        expect(runtimeLoads).to.equal(0);
        expect(notified).to.deep.equal([]);
    });

    it('loads runtime lazily once per tick across multiple notices and runs only after probe/dial/state save', async () => {
        const { runCampusNetTickCommand } = require('../../krypton-campus-net/src/cli') as typeof import('../../krypton-campus-net/src/cli');
        const { EPortalLoginError } = require('../../krypton-campus-net/src/eportal') as typeof import('../../krypton-campus-net/src/eportal');

        const timeline: string[] = [];
        let runtimeLoads = 0;
        let persisted: { connectivity: 'up' | 'down'; dialFailNotified: boolean; transitionPending?: true } = {
            connectivity: 'up',
            dialFailNotified: false,
        };
        const stateStore = {
            async load() {
                return persisted;
            },
            async save(next: typeof persisted) {
                timeline.push(`save:${next.connectivity}:df=${next.dialFailNotified}`);
                persisted = next;
            },
        };

        const result = await runCampusNetTickCommand({}, {
            loadRuntime: async () => {
                runtimeLoads += 1;
                timeline.push('loadRuntime');
            },
            notifyRoot: async (payload) => {
                timeline.push(`notify:${payload.event}`);
            },
            tickOptions: {
                stateStore,
                credentials: { username: 'u', password: 'p' },
                probeInternet: async () => {
                    timeline.push('probe');
                    return { ok: false, detail: 'timeout' };
                },
                login: async () => {
                    timeline.push('dial');
                    throw new EPortalLoginError('denied');
                },
            },
        });

        expect(result.notified).to.deep.equal(['up->down', 'dial-fail']);
        expect(runtimeLoads).to.equal(1);
        expect(timeline).to.deep.equal([
            'probe',
            'dial',
            'save:down:df=false',
            'loadRuntime',
            'notify:up->down',
            'notify:dial-fail',
            'save:down:df=true',
        ]);
    });

    it('never lets a Mongo/Hydro runtime boot failure block EPortal dialing, state persistence, or next-tick recovery', async (t) => {
        const { runCampusNetTickCommand } = require('../../krypton-campus-net/src/cli') as typeof import('../../krypton-campus-net/src/cli');
        const { createFileStateStore } = require('../../krypton-campus-net/src/daemon') as typeof import('../../krypton-campus-net/src/daemon');

        const dir = await mkdtemp(resolve(tmpdir(), 'campus-lazy-outage-'));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const stateFile = resolve(dir, 'campus-net.state');
        const store = createFileStateStore(stateFile);
        await store.save({ connectivity: 'up', dialFailNotified: false });

        let dials = 0;
        let runtimeAttempts = 0;
        let mongoHealthy = false;
        const sentEvents: string[] = [];

        let tick1Err: unknown = null;
        try {
            await runCampusNetTickCommand({ stateFile }, {
                loadRuntime: async () => {
                    runtimeAttempts += 1;
                    if (!mongoHealthy) throw new Error('MongoServerSelectionError: ECONNREFUSED');
                },
                notifyRoot: async (payload) => {
                    sentEvents.push(payload.event);
                },
                tickOptions: {
                    credentials: { username: 'u', password: 'p' },
                    probeInternet: async () => ({ ok: false, detail: 'offline' }),
                    login: async () => {
                        dials += 1;
                        return { alreadyOnline: false, msg: 'reconnected' };
                    },
                },
            });
        } catch (err) {
            tick1Err = err;
        }

        // Dialing and state save completed BEFORE Mongo runtime boot failed.
        expect(dials).to.equal(1);
        expect(runtimeAttempts).to.equal(1);
        expect(tick1Err).to.be.instanceOf(AggregateError);
        expect(await store.load()).to.deep.equal({
            connectivity: 'down',
            dialFailNotified: false,
            transitionPending: true,
        });
        expect(sentEvents).to.deep.equal([]);

        // Next tick after network & Mongo recover: retries pending transition cleanly.
        mongoHealthy = true;
        const tick2 = await runCampusNetTickCommand({ stateFile }, {
            loadRuntime: async () => {
                runtimeAttempts += 1;
            },
            notifyRoot: async (payload) => {
                sentEvents.push(payload.event);
            },
            tickOptions: {
                credentials: { username: 'u', password: 'p' },
                probeInternet: async () => ({ ok: true, detail: 'http 200 status OK' }),
                login: async () => {
                    dials += 1;
                    return { alreadyOnline: true, msg: 'ok' };
                },
            },
        });
        expect(tick2.connectivity).to.equal('up');
        expect(tick2.notified).to.deep.equal(['down->up']);
        expect(dials).to.equal(1);
        expect(runtimeAttempts).to.equal(2);
        expect(sentEvents).to.deep.equal(['down->up']);
        expect(await store.load()).to.deep.equal({
            connectivity: 'up',
            dialFailNotified: false,
        });
    });

    it('configures systemd service for direct hydrooj.js campus-net:tick discovered via BUILTIN_ADDONS without eager Hydro boot', () => {
        const unit = readFileSync(
            resolve(workspaceRoot, 'packages/krypton-campus-net/systemd/krypton-campus-net.service'),
            'utf8',
        );
        expect(unit).to.include('ExecStart=/root/.nix-profile/bin/node /opt/Krypton/packages/hydrooj/bin/hydrooj.js campus-net:tick');
        expect(unit).to.not.include('hydrooj.js cli campus-net:tick');

        const { shouldLoadHydroRuntime } = require('../src/commands/runtime-mode') as typeof import('../src/commands/runtime-mode');
        expect(shouldLoadHydroRuntime(['campus-net:tick'], {})).to.equal(false);

        const { registerAddonCommands } = require('../bin/commands') as typeof import('../bin/commands');
        const cac = require('cac').default || require('cac');
        const cli = cac();
        registerAddonCommands(cli, []);
        cli.parse(['node', 'hydrooj.js', 'campus-net:tick'], { run: false });
        expect(cli.matchedCommand?.name).to.equal('campus-net:tick');
    });
});
