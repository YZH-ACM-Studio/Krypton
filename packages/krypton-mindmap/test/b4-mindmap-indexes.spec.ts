import { expect } from 'chai';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const Module = require('node:module');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

const dbPath = require.resolve('../src/db.ts');
const indexPath = require.resolve('../index.ts');
const errorPath = require.resolve('../src/error.ts');

function loadMindmapDb(createIndexImpl: (coll: string, keys: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<string>) {
    const originalLoad = Module._load;
    const prevDb = require.cache[dbPath];
    const prevErr = require.cache[errorPath];
    delete require.cache[dbPath];
    delete require.cache[errorPath];

    const dbStub = {
        collection(name: string) {
            return {
                createIndex: (keys: Record<string, unknown>, opts?: Record<string, unknown>) => createIndexImpl(name, keys, opts),
            };
        },
    };

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === errorPath && request === 'hydrooj') return require('../../../framework/framework');
        if (parent?.filename === dbPath && request === 'hydrooj') return { db: dbStub, ObjectId };
        if (parent?.filename === dbPath && request === '@hydrooj/utils') {
            return { Logger: class Logger { info() {} warn() {} } };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        return require(dbPath) as typeof import('../src/db');
    } finally {
        Module._load = originalLoad;
        if (prevDb) require.cache[dbPath] = prevDb;
        else delete require.cache[dbPath];
        if (prevErr) require.cache[errorPath] = prevErr;
        else delete require.cache[errorPath];
    }
}

describe('mindmap ensureIndexes shared promise & fail-fast async apply', () => {
    it('shares a single in-flight promise across concurrent callers for all 8 multi-map indexes and retries after rejection', async () => {
        let callCount = 0;
        let shouldFail = true;
        let releaseGate!: () => void;
        let gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
        });

        const mindmapDb = loadMindmapDb(async () => {
            callCount += 1;
            await gate;
            if (shouldFail) throw new Error('index build failed');
            return 'ok';
        });

        // Two concurrent calls share 1 batch of 8 createIndex calls (3 maps + 5 nodes) and both observe rejection.
        const first = mindmapDb.ensureIndexes();
        const second = mindmapDb.ensureIndexes();
        expect(callCount).to.equal(8);
        releaseGate();

        const results = await Promise.allSettled([first, second]);
        expect(results[0].status).to.equal('rejected');
        expect(results[1].status).to.equal('rejected');
        expect((results[0] as PromiseRejectedResult).reason.message).to.equal('index build failed');

        shouldFail = false;
        gate = Promise.resolve();
        await mindmapDb.ensureIndexes();
        expect(callCount).to.equal(16);

        await mindmapDb.ensureIndexes();
        expect(callCount).to.equal(16);
    });

    it('awaits ensureIndexes in async apply(), fails fast on real index errors, and skips ensureIndexes on unmigrated DB so 503 fail-closed stays active', async () => {
        const originalLoad = Module._load;
        const prevIndex = require.cache[indexPath];
        const prevHydro = (globalThis as any).Hydro;

        class FakeMigrationRequiredError extends Error {
            name = 'MindmapMigrationRequiredError';
            code = 503;
        }

        let ensureImpl: () => Promise<void> = async () => undefined;
        let schemaCheckImpl: () => Promise<void> = async () => undefined;
        let ensureCalls = 0;
        let handlersApplied = 0;
        let migrationsInjected = 0;
        const warnLogs: string[] = [];

        const mapsRows: Array<Record<string, any>> = [];
        const nodesRows: Array<Record<string, any>> = [];

        function matchFilter(doc: Record<string, any>, filter: Record<string, any> = {}): boolean {
            return Object.entries(filter).every(([key, cond]) => {
                const actual = doc[key];
                if (cond && typeof cond === 'object' && !Array.isArray(cond) && !cond._bsontype) {
                    if ('$in' in cond) return (cond.$in as unknown[]).some((item) => String(item) === String(actual));
                }
                return String(actual) === String(cond);
            });
        }

        function makeColl(rows: Array<Record<string, any>>) {
            return {
                find(filter: Record<string, any> = {}) {
                    return { toArray: async () => rows.filter((doc) => matchFilter(doc, filter)) };
                },
                async deleteMany(filter: Record<string, any> = {}) {
                    let deletedCount = 0;
                    for (let i = rows.length - 1; i >= 0; i -= 1) {
                        if (matchFilter(rows[i], filter)) {
                            rows.splice(i, 1);
                            deletedCount += 1;
                        }
                    }
                    return { deletedCount };
                },
            };
        }

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === indexPath) {
                if (request === './src/db') {
                    return {
                        mapsColl: makeColl(mapsRows),
                        nodesColl: makeColl(nodesRows),
                        ensureIndexes: () => {
                            ensureCalls += 1;
                            return ensureImpl();
                        },
                        assertMindmapSchemaMigrated: () => schemaCheckImpl(),
                        resetMindmapSchemaCheckCache: () => undefined,
                    };
                }
                if (request === './src/handler') return { applyHandlers: () => { handlersApplied += 1; } };
                if (request === './src/migration') return { migrationScripts: [] };
                if (request === './src/model') return { filterHasPublishedPublicMindmapNodes: async () => new Set<string>() };
                if (request === './src/access') return {};
                if (request === './src/fork-sync') return {};
                if (request === './src/teach-sources') return {};
                if (request === './src/error') return { MindmapMigrationRequiredError: FakeMigrationRequiredError };
                if (request === './src/types') return {};
                if (request === 'hydrooj') return {};
                if (request === '@hydrooj/utils') {
                    return {
                        Logger: class Logger {
                            warn(msg: string) {
                                warnLogs.push(msg);
                            }

                            info() {}
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let apply!: (ctx: any) => Promise<void>;
        try {
            delete require.cache[indexPath];
            ({ apply } = require(indexPath));
        } finally {
            Module._load = originalLoad;
            if (prevIndex) require.cache[indexPath] = prevIndex;
            else delete require.cache[indexPath];
        }

        const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
        const fakeCtx = {
            on(event: string, listener: (...args: any[]) => unknown) {
                const list = listeners.get(event) || [];
                list.push(listener);
                listeners.set(event, list);
                return () => undefined;
            },
            inject(_deps: string[], cb: (c: any) => void) {
                migrationsInjected += 1;
                cb({ migration: { registerChannel() {} } });
            },
        };

        try {
            // 1. Migrated/empty DB + real index failure -> fail fast without registering handlers
            (globalThis as any).Hydro = { model: {} };
            ensureImpl = async () => {
                throw new Error('mongo index conflict');
            };
            let caught: unknown = null;
            try {
                await apply(fakeCtx);
            } catch (error) {
                caught = error;
            }
            expect(caught).to.be.instanceOf(Error);
            expect((caught as Error).message).to.equal('mongo index conflict');
            expect(ensureCalls).to.equal(1);
            expect(handlersApplied).to.equal(0);
            expect(migrationsInjected).to.equal(0);
            expect((globalThis as any).Hydro.model.mindmap).to.equal(undefined);

            // 2. Unmigrated DB (assertMindmapSchemaMigrated throws 503) -> skip ensureIndexes (avoid code 85), warn, still register handlers for 503 fail-closed
            (globalThis as any).Hydro = { model: {} };
            ensureCalls = 0;
            schemaCheckImpl = async () => {
                throw new FakeMigrationRequiredError('migration required');
            };
            await apply(fakeCtx);
            expect(ensureCalls).to.equal(0);
            expect(warnLogs.some((m) => m.includes('skipping startup ensureIndexes'))).to.equal(true);
            expect(handlersApplied).to.equal(1);
            expect(migrationsInjected).to.equal(1);
            expect(typeof (globalThis as any).Hydro.model.mindmap.filterHasPublishedPublicMindmapNodes).to.equal('function');

            // 3. Migrated/empty DB + ensureIndexes succeeds -> runs ensureIndexes and registers everything
            (globalThis as any).Hydro = { model: {} };
            schemaCheckImpl = async () => undefined;
            ensureImpl = async () => undefined;
            await apply(fakeCtx);
            expect(ensureCalls).to.equal(1);
            expect(handlersApplied).to.equal(2);
            expect(migrationsInjected).to.equal(2);
            expect((globalThis as any).Hydro.model.mindmap).to.be.an('object');

            // 4. domain/delete deletes ONLY teacher maps & their nodes for the deleted domain, keeping public & other domains intact
            const domainDeleteListeners = listeners.get('domain/delete') || [];
            expect(domainDeleteListeners.length).to.be.greaterThan(0);
            const pubMapId = new ObjectId();
            const tmpTeacherMapId = new ObjectId();
            const keepTeacherMapId = new ObjectId();
            mapsRows.push(
                { _id: pubMapId, kind: 'public', publicVisibility: 'public', title: '全局公开图' },
                { _id: tmpTeacherMapId, kind: 'teacher', domainId: 'd_tmp', ownerUid: 10, title: '临时教师图' },
                { _id: keepTeacherMapId, kind: 'teacher', domainId: 'd_keep', ownerUid: 11, title: '保留教师图' },
            );
            nodesRows.push(
                { _id: new ObjectId(), mapId: pubMapId, topic: '公开根', tags: [] },
                { _id: new ObjectId(), mapId: tmpTeacherMapId, topic: '临时节点', tags: [] },
                { _id: new ObjectId(), mapId: keepTeacherMapId, topic: '保留节点', tags: [] },
            );
            for (const fn of domainDeleteListeners) await fn('d_tmp');
            expect(mapsRows.map((m) => String(m._id))).to.have.members([String(pubMapId), String(keepTeacherMapId)]);
            expect(nodesRows.map((n) => String(n.mapId))).to.have.members([String(pubMapId), String(keepTeacherMapId)]);
        } finally {
            if (prevHydro === undefined) delete (globalThis as any).Hydro;
            else (globalThis as any).Hydro = prevHydro;
        }
    });
});
