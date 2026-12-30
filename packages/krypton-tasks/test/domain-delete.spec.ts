import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

let server: MongoMemoryServer;
let client: MongoClient;
let apply: typeof import('../index').apply;
let collections: typeof import('../src/db');
const domainDeleteListeners: Array<(domainId: string) => Promise<void> | void> = [];

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri()).connect();
    const db = client.db('tasks_domain_delete');
    const Module = require('node:module');
    const original = Module._load;
    const indexPath = require.resolve('../index.ts');
    const dbPath = require.resolve('../src/db.ts');
    try {
        for (const p of [indexPath, dbPath]) delete require.cache[p];
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === dbPath && request === 'hydrooj') {
                return { db, ObjectId };
            }
            if (parent?.filename === indexPath) {
                if (request === './src/auth') return {};
                if (request === './src/presets') return {};
                if (request === './src/i18n') return { i18n_en: {}, i18n_zh: {} };
                if (request === './src/handler') return { applyHandlers: () => undefined };
                if (request === './src/hooks') return { attachHooks: () => undefined };
                if (request === './src/cli') return { registerCommands: () => undefined };
                if (request === './src/migration') return { migrationScripts: {} };
                if (request === './src/model') return { taskModel: {} };
                if (request === './src/db') return require('../src/db');
            }
            return original.call(this, request, parent, isMain);
        };
        collections = require('../src/db');
        ({ apply } = require('../index'));
        await apply({
            on(event: string, listener: (domainId: string) => Promise<void> | void) {
                if (event === 'domain/delete') domainDeleteListeners.push(listener);
            },
            inject() {},
            i18n: { load() {} },
        } as any);
    } finally {
        Module._load = original;
    }
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(async () => {
    for (const coll of await client.db('tasks_domain_delete').collections()) {
        await coll.deleteMany({});
    }
});

it('registers domain/delete listener that cleans all 10 tasks.* collections for the deleted domain only', async () => {
    assert.equal(domainDeleteListeners.length, 1, 'expected krypton-tasks apply(ctx) to register a domain/delete listener');

    const targetColls = [
        collections.tasksColl,
        collections.assignmentsColl,
        collections.assignGroupOpsColl,
        collections.auditColl,
        collections.settingsColl,
        collections.patScoreColl,
        collections.gpltScoreColl,
        collections.cspScoreColl,
        collections.caccScoreColl,
        collections.stayEventsColl,
    ];

    for (const coll of targetColls as any[]) {
        await coll.insertMany([
            { _id: new ObjectId(), domainId: 'd_tmp', marker: 'victim' },
            { _id: new ObjectId(), domainId: 'd_keep', marker: 'survivor' },
        ]);
    }

    for (const listener of domainDeleteListeners) {
        await listener('d_tmp');
    }

    for (const coll of targetColls as any[]) {
        assert.equal(await coll.countDocuments({ domainId: 'd_tmp' }), 0, `${coll.collectionName} should delete d_tmp`);
        assert.equal(await coll.countDocuments({ domainId: 'd_keep' }), 1, `${coll.collectionName} must preserve d_keep`);
    }
});
