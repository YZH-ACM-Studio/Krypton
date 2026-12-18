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

describe('ARCH-174: mindmap ensureIndexes shared promise & fail-fast async apply', () => {
    it('shares a single in-flight promise across concurrent callers and retries after rejection', async () => {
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

        // Two concurrent calls share 1 batch of 5 createIndex calls and both observe rejection.
        const first = mindmapDb.ensureIndexes();
        const second = mindmapDb.ensureIndexes();
        expect(callCount).to.equal(5);
        releaseGate();

        const results = await Promise.allSettled([first, second]);
        expect(results[0].status).to.equal('rejected');
        expect(results[1].status).to.equal('rejected');
        expect((results[0] as PromiseRejectedResult).reason.message).to.equal('index build failed');

        // After rejection resets the cached promise, a retry succeeds and subsequent calls stay cached.
        shouldFail = false;
        gate = Promise.resolve();
        await mindmapDb.ensureIndexes();
        expect(callCount).to.equal(10);

        await mindmapDb.ensureIndexes();
        expect(callCount).to.equal(10);
    });

    it('awaits ensureIndexes in async apply() and fails fast without registering handlers on failure', async () => {
        const originalLoad = Module._load;
        const prevIndex = require.cache[indexPath];
        const prevHydro = (globalThis as any).Hydro;

        let ensureImpl: () => Promise<void> = async () => undefined;
        let handlersApplied = 0;
        let migrationsInjected = 0;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === indexPath) {
                if (request === './src/db') return { ensureIndexes: () => ensureImpl() };
                if (request === './src/handler') return { applyHandlers: () => { handlersApplied += 1; } };
                if (request === './src/migration') return { migrationScripts: [] };
                if (request === './src/model') return {};
                if (request === './src/course-nodes') return {};
                if (request === './src/teach-sources') return {};
                if (request === './src/types') return {};
                if (request === 'hydrooj') return {};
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

        const fakeCtx = {
            inject(_deps: string[], cb: (c: any) => void) {
                migrationsInjected += 1;
                cb({ migration: { registerChannel() {} } });
            },
        };

        try {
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
            expect(handlersApplied).to.equal(0);
            expect(migrationsInjected).to.equal(0);
            expect((globalThis as any).Hydro.model.mindmap).to.equal(undefined);

            ensureImpl = async () => undefined;
            await apply(fakeCtx);
            expect(handlersApplied).to.equal(1);
            expect(migrationsInjected).to.equal(1);
            expect((globalThis as any).Hydro.model.mindmap).to.be.an('object');
        } finally {
            if (prevHydro === undefined) delete (globalThis as any).Hydro;
            else (globalThis as any).Hydro = prevHydro;
        }
    });
});
