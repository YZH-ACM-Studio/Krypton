import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

let server: MongoMemoryServer;
let client: MongoClient;
let dbMod: typeof import('../src/db');
let modelMod: typeof import('../src/model');

function collectStages(node: any, out: string[] = []): string[] {
    if (!node || typeof node !== 'object') return out;
    if (typeof node.stage === 'string') {
        const suffix = typeof node.indexName === 'string' ? `(${node.indexName})` : '';
        out.push(`${node.stage}${suffix}`);
    }
    if (node.inputStage) collectStages(node.inputStage, out);
    if (Array.isArray(node.inputStages)) {
        for (const child of node.inputStages) collectStages(child, out);
    }
    if (Array.isArray(node.shards)) {
        for (const shard of node.shards) collectStages(shard.executionStages ?? shard.winningPlan, out);
    }
    return out;
}

function stagesOf(explainResult: any): string[] {
    const root =
        explainResult?.executionStats?.executionStages
        ?? explainResult?.queryPlanner?.winningPlan;
    return collectStages(root);
}

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri()).connect();
    const database = client.db('announcement_b8_indexes');
    const Module = require('node:module');
    const original = Module._load;
    const dbPath = require.resolve('../src/db.ts');
    const modelPath = require.resolve('../src/model.ts');
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj' && parent?.filename.includes('/krypton-announcement/')) {
                return { db: database, ObjectId };
            }
            return original.call(this, request, parent, isMain);
        };
        delete require.cache[dbPath];
        delete require.cache[modelPath];
        dbMod = require(dbPath);
        modelMod = require(modelPath);
    } finally {
        Module._load = original;
    }
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(async () => {
    const database = client.db('announcement_b8_indexes');
    for (const coll of await database.collections()) {
        await coll.drop().catch(() => undefined);
    }
});

describe('PERF-168: announcement.read indexes for covered unread lookup and indexed delete', () => {
    it('creates { uid: 1, aid: 1 } and { aid: 1 } cleanly, stays idempotent, and handles legacy/custom indexes', async () => {
        await dbMod.ensureIndexes();
        const indexes = await dbMod.readStateColl.indexes();
        const keyStrings = indexes.map((idx) => JSON.stringify(idx.key));
        assert.ok(keyStrings.includes(JSON.stringify({ uid: 1, aid: 1 })), `missing { uid: 1, aid: 1 } in ${keyStrings}`);
        assert.ok(keyStrings.includes(JSON.stringify({ aid: 1 })), `missing { aid: 1 } in ${keyStrings}`);
        assert.ok(!keyStrings.includes(JSON.stringify({ uid: 1, readAt: -1 })), 'fresh install should not create unused readAt index');

        // Re-running ensureIndexes must be idempotent.
        await dbMod.ensureIndexes();

        // Simulate a legacy database that already has { uid: 1, readAt: -1 } and a custom-named { aid: 1 } index.
        await dbMod.readStateColl.drop();
        await dbMod.readStateColl.createIndex({ uid: 1, readAt: -1 }, { name: 'uid_1_readAt_-1' });
        await dbMod.readStateColl.createIndex({ aid: 1 }, { name: 'custom_aid_idx' });
        await dbMod.ensureIndexes();
        const afterLegacy = await dbMod.readStateColl.indexes();
        assert.ok(afterLegacy.some((idx) => idx.name === 'custom_aid_idx'));
        assert.ok(afterLegacy.some((idx) => JSON.stringify(idx.key) === JSON.stringify({ uid: 1, aid: 1 })));
    });

    it('uses PROJECTION_COVERED (0 docs fetched) for unreadFilter and IXSCAN for deleteMany({ aid })', async () => {
        // Include legacy { uid: 1, readAt: -1 } as well to verify MongoDB still prefers the covered { uid: 1, aid: 1 } plan.
        await dbMod.readStateColl.createIndex({ uid: 1, readAt: -1 });
        await dbMod.ensureIndexes();

        const targetAid = new ObjectId();
        const otherAids = Array.from({ length: 40 }, () => new ObjectId());
        const now = new Date();
        const rows: Array<{ _id: string; uid: number; aid: ObjectId; readAt: Date }> = [];
        for (let uid = 1; uid <= 10; uid++) {
            for (const aid of otherAids) {
                rows.push({ _id: `${uid}:${aid.toHexString()}`, uid, aid, readAt: now });
            }
            if (uid <= 5) {
                rows.push({ _id: `${uid}:${targetAid.toHexString()}`, uid, aid: targetAid, readAt: now });
            }
        }
        await dbMod.readStateColl.insertMany(rows);

        // 1. Covered query used by unreadFilter: find({ uid }).project({ aid: 1, _id: 0 })
        const unreadExplain: any = await dbMod.readStateColl
            .find({ uid: 3 })
            .project({ aid: 1, _id: 0 })
            .explain('executionStats');
        const unreadStages = stagesOf(unreadExplain);
        assert.ok(unreadStages.some((s) => s.startsWith('IXSCAN(')), `expected IXSCAN, got ${unreadStages.join(' -> ')}`);
        assert.ok(unreadStages.includes('PROJECTION_COVERED'), `expected PROJECTION_COVERED, got ${unreadStages.join(' -> ')}`);
        assert.equal(unreadExplain.executionStats.totalDocsExamined, 0);
        assert.equal(unreadExplain.executionStats.nReturned, 41);

        // 2. Delete query used by deleteAnnouncement: deleteMany({ aid })
        const database = client.db('announcement_b8_indexes');
        const deleteExplain: any = await database.command({
            explain: {
                delete: 'announcement.read',
                deletes: [{ q: { aid: targetAid }, limit: 0 }],
            },
            verbosity: 'executionStats',
        });
        const deleteStages = stagesOf(deleteExplain);
        assert.ok(deleteStages.some((s) => s.startsWith('IXSCAN(')), `expected IXSCAN on delete, got ${deleteStages.join(' -> ')}`);
        assert.ok(!deleteStages.includes('COLLSCAN'), `delete fell back to COLLSCAN: ${deleteStages.join(' -> ')}`);
        assert.equal(deleteExplain.executionStats.totalDocsExamined, 5);

        // 3. End-to-end deleteAnnouncement removes only targetAid's read rows.
        await dbMod.docsColl.insertOne({
            _id: targetAid,
            scope: 'global',
            domainId: 'system',
            owner: 1,
            title: '待删除公告',
            content: 'body',
            category: 'announcement',
            hidden: false,
            pin: false,
            sortOrder: 1,
            publishAt: now,
            unpublishAt: null,
            views: 0,
            createdAt: now,
            updatedAt: now,
        });
        await modelMod.deleteAnnouncement(targetAid);
        assert.equal(await dbMod.readStateColl.countDocuments({ aid: targetAid }), 0);
        assert.equal(await dbMod.readStateColl.countDocuments({}), 400);
    });
});
