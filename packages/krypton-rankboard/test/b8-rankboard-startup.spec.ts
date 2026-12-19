import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

let server: MongoMemoryServer;
let client: MongoClient;
const createIndexTargets: Array<{ coll: string; keys: Array<Record<string, unknown>> }> = [];

function loadPluginModules(database: ReturnType<MongoClient['db']>, opts: { onApplyHandlers?: () => void } = {}) {
    const Module = require('node:module');
    const original = Module._load;
    const indexPath = require.resolve('../index.ts');
    const dbPath = require.resolve('../src/db.ts');
    const handlerPath = require.resolve('../src/handler.ts');
    const migrationPath = require.resolve('../src/migration.ts');
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename.includes('/krypton-rankboard/')) {
                if (request === 'hydrooj') {
                    return {
                        Context: class {},
                        db: database,
                        ObjectId,
                    };
                }
                if (request === './src/handler') {
                    return {
                        applyHandlers: () => {
                            opts.onApplyHandlers?.();
                        },
                    };
                }
                if (request === './src/migration') {
                    return { migrationScripts: [] };
                }
            }
            return original.call(this, request, parent, isMain);
        };
        for (const p of [indexPath, dbPath, handlerPath, migrationPath]) {
            delete require.cache[p];
        }
        return {
            indexMod: require(indexPath) as typeof import('../index'),
            dbMod: require(dbPath) as typeof import('../src/db'),
        };
    } finally {
        Module._load = original;
    }
}

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri(), { monitorCommands: true }).connect();
    client.on('commandStarted', ({ commandName, command }) => {
        if (commandName === 'createIndexes' && typeof command.createIndexes === 'string') {
            createIndexTargets.push({
                coll: command.createIndexes,
                keys: Array.isArray(command.indexes) ? command.indexes.map((idx: any) => idx.key) : [],
            });
        }
    });
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(async () => {
    createIndexTargets.length = 0;
    const database = client.db('rankboard_b8_startup');
    for (const coll of await database.collections()) {
        await coll.drop().catch(() => undefined);
    }
});

describe('ARCH-084: rankboard startup ordering, retryable ensureIndexes, and idempotent seeding', () => {
    it('awaits ensureIndexes -> seedAwardTypesIfEmpty -> applyHandlers in order and omits redundant config._id index', async () => {
        const database = client.db('rankboard_b8_startup');
        const events: string[] = [];
        const { indexMod, dbMod } = loadPluginModules(database, {
            onApplyHandlers: () => events.push('applyHandlers'),
        });

        const origEnsure = dbMod.awardTypesColl.createIndex.bind(dbMod.awardTypesColl);
        dbMod.awardTypesColl.createIndex = (async (...args: Parameters<typeof origEnsure>) => {
            events.push(`createIndex:${Object.keys(args[0] as object).join(',')}`);
            return origEnsure(...args);
        }) as typeof dbMod.awardTypesColl.createIndex;

        const origBulk = dbMod.awardTypesColl.bulkWrite.bind(dbMod.awardTypesColl);
        dbMod.awardTypesColl.bulkWrite = (async (...args: Parameters<typeof origBulk>) => {
            events.push('seedBulkWrite');
            return origBulk(...args);
        }) as typeof dbMod.awardTypesColl.bulkWrite;

        let registeredChannel = '';
        await indexMod.apply({
            inject(_deps: string[], fn: (c: any) => void) {
                events.push('injectMigration');
                fn({
                    migration: {
                        registerChannel(name: string) {
                            registeredChannel = name;
                        },
                    },
                });
            },
        } as any);

        const idxPos = events.findIndex((e) => e.startsWith('createIndex:'));
        const seedPos = events.indexOf('seedBulkWrite');
        const handlerPos = events.indexOf('applyHandlers');
        const migrationPos = events.indexOf('injectMigration');
        assert.ok(idxPos >= 0 && seedPos > idxPos, `expected indexes before seed: ${events.join(', ')}`);
        assert.ok(handlerPos > seedPos, `expected seed before handlers: ${events.join(', ')}`);
        assert.ok(migrationPos > handlerPos, `expected handlers before migration: ${events.join(', ')}`);
        assert.equal(registeredChannel, 'rankboard');

        assert.equal(await dbMod.awardTypesColl.countDocuments(), dbMod.PRESET_AWARD_TYPES.length);
        assert.equal(
            createIndexTargets.filter((entry) => entry.coll === 'rankboard.config').length,
            0,
            'must not issue redundant createIndex({ _id: 1 }) on rankboard.config',
        );
    });

    it('clears indexesPromise on failure so startup fails closed and later retries succeed', async () => {
        const database = client.db('rankboard_b8_startup');
        let handlersRegistered = false;
        const { indexMod, dbMod } = loadPluginModules(database, {
            onApplyHandlers: () => {
                handlersRegistered = true;
            },
        });

        // Create a duplicate studentDocId conflict so unique index creation fails on first boot.
        const dupStudentId = new ObjectId();
        await dbMod.peopleColl.insertMany([
            { _id: new ObjectId(), studentDocId: dupStudentId, awards: [], createdAt: new Date(), updatedAt: new Date(), createdBy: 1 },
            { _id: new ObjectId(), studentDocId: dupStudentId, awards: [], createdAt: new Date(), updatedAt: new Date(), createdBy: 1 },
        ]);

        await assert.rejects(
            indexMod.apply({ inject() {} } as any),
            (err: any) => err?.code === 11000,
        );
        assert.equal(handlersRegistered, false, 'routes must not be registered when ensureIndexes fails');
        assert.equal(await dbMod.awardTypesColl.countDocuments(), 0, 'seeding must not run after ensureIndexes failure');

        // Resolve the duplicate and retry — indexesPromise must have been reset to null.
        await dbMod.peopleColl.deleteMany({});
        createIndexTargets.length = 0;

        // Concurrent ensureIndexes calls share one in-flight promise.
        await Promise.all([dbMod.ensureIndexes(), dbMod.ensureIndexes(), dbMod.ensureIndexes()]);
        const peopleIndexCalls = createIndexTargets.filter((e) => e.coll === 'rankboard.people');
        assert.equal(peopleIndexCalls.length, 4, 'concurrent callers must share one in-flight ensureIndexes promise');

        const peopleIndexes = await dbMod.peopleColl.indexes();
        assert.ok(peopleIndexes.some((idx) => idx.unique && JSON.stringify(idx.key) === JSON.stringify({ studentDocId: 1 })));
        const batchIndexes = await dbMod.importBatchesColl.indexes();
        assert.ok(batchIndexes.some((idx) => idx.unique && JSON.stringify(idx.key) === JSON.stringify({ contentHash: 1 })));
    });

    it('makes seedAwardTypesIfEmpty idempotent under concurrency and preserves customized award types', async () => {
        const database = client.db('rankboard_b8_startup');
        const { dbMod } = loadPluginModules(database);
        await dbMod.ensureIndexes();

        // Concurrent workers + migration calling seedAwardTypesIfEmpty simultaneously on an empty collection.
        await Promise.all(Array.from({ length: 6 }, () => dbMod.seedAwardTypesIfEmpty()));
        assert.equal(await dbMod.awardTypesColl.countDocuments(), dbMod.PRESET_AWARD_TYPES.length);

        // Customize one preset and hide another; subsequent seed must preserve admin edits via $setOnInsert.
        await dbMod.awardTypesColl.updateOne({ key: 'icpc_gold' }, { $set: { weight: 9.5, name: '自定义金奖' } });
        await dbMod.awardTypesColl.updateOne({ key: 'pat_b' }, { $set: { hidden: true } });

        // Delete one preset to simulate partial seed recovery.
        await dbMod.awardTypesColl.deleteOne({ key: 'ccpc_bronze' });
        assert.equal(await dbMod.awardTypesColl.countDocuments(), dbMod.PRESET_AWARD_TYPES.length - 1);

        await dbMod.seedAwardTypesIfEmpty();
        assert.equal(await dbMod.awardTypesColl.countDocuments(), dbMod.PRESET_AWARD_TYPES.length);

        const gold = await dbMod.awardTypesColl.findOne({ key: 'icpc_gold' });
        assert.equal(gold?.weight, 9.5);
        assert.equal(gold?.name, '自定义金奖');
        const patB = await dbMod.awardTypesColl.findOne({ key: 'pat_b' });
        assert.equal(patB?.hidden, true);
        const restored = await dbMod.awardTypesColl.findOne({ key: 'ccpc_bronze' });
        assert.ok(restored);
        assert.equal(restored.weight, 2.0);
    });
});
