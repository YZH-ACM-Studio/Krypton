import { createRequire } from 'node:module';
import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';

const Module = require('module');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');
const dbPath = require.resolve('../src/db.ts');
const errorPath = require.resolve('../src/error.ts');
const originalLoad = Module._load;

interface RecordedIndex {
    collection: string;
    keys: Record<string, unknown>;
    options: Record<string, unknown>;
}

let nodes: any[] = [];
let maps: any[] = [];
let systemDocs: any[] = [];
let systemFindOneCalls = 0;
let nodesFindOneCalls = 0;
let mapsFindOneCalls = 0;
let failMapInsertAfterWrite = false;
let failRootInsertAfterWrite = false;
let failManyInsert = false;
const indexCalls: RecordedIndex[] = [];

function recordIndex(collection: string, keys: Record<string, unknown>, options?: Record<string, unknown>) {
    indexCalls.push({ collection, keys, options: options || {} });
    return 'test-index';
}

function same(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId && right instanceof ObjectId) return (left as any).equals(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function isOp(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof ObjectId) && !(value instanceof Date);
}

function matchesField(doc: Record<string, unknown>, key: string, expected: unknown): boolean {
    const actual = doc[key];
    if (!isOp(expected)) return same(actual, expected);
    if ('$exists' in expected) {
        const exists = Object.hasOwn(doc, key);
        if (Boolean(expected.$exists) !== exists) return false;
    }
    if ('$nin' in expected && Array.isArray(expected.$nin)) {
        if (expected.$nin.some((item) => same(actual, item))) return false;
    }
    return true;
}

function matches(document: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    if (Array.isArray(filter.$or) && !filter.$or.some((part) => matches(document, part as Record<string, unknown>))) return false;
    return Object.entries(filter).every(([key, value]) => key === '$or' || matchesField(document, key, value));
}

const nodesColl = {
    async createIndex(keys: Record<string, unknown>, options?: Record<string, unknown>) {
        return recordIndex('mindmap.nodes', keys, options);
    },
    async estimatedDocumentCount() {
        return nodes.length;
    },
    async countDocuments(filter: Record<string, unknown>) {
        return nodes.filter((node) => matches(node, filter)).length;
    },
    async findOne(filter: Record<string, unknown>) {
        nodesFindOneCalls += 1;
        return nodes.find((node) => matches(node, filter)) || null;
    },
    async insertOne(node: any) {
        nodes.push(node);
        if (failRootInsertAfterWrite) throw new Error('simulated root insert acknowledgement loss');
        return { insertedId: node._id };
    },
    async insertMany(documents: any[]) {
        if (failManyInsert) {
            if (documents[0]) nodes.push(documents[0]);
            throw new Error('simulated partial insertMany');
        }
        nodes.push(...documents);
        return { insertedCount: documents.length };
    },
    async deleteMany(filter: Record<string, unknown>) {
        const before = nodes.length;
        nodes = nodes.filter((node) => !matches(node, filter));
        return { deletedCount: before - nodes.length };
    },
};

const mapsColl = {
    async createIndex(keys: Record<string, unknown>, options?: Record<string, unknown>) {
        return recordIndex('mindmap.maps', keys, options);
    },
    async estimatedDocumentCount() {
        return maps.length;
    },
    async findOne(filter: Record<string, unknown>) {
        mapsFindOneCalls += 1;
        return maps.find((map) => matches(map, filter)) || null;
    },
    async insertOne(map: any) {
        maps.push(map);
        if (failMapInsertAfterWrite) throw new Error('simulated map insert acknowledgement loss');
        return { insertedId: map._id };
    },
    async deleteOne(filter: Record<string, unknown>) {
        const index = maps.findIndex((map) => matches(map, filter));
        if (index < 0) return { deletedCount: 0 };
        maps.splice(index, 1);
        return { deletedCount: 1 };
    },
};

const systemColl = {
    async findOne(filter: Record<string, unknown>) {
        systemFindOneCalls += 1;
        return systemDocs.find((doc) => matches(doc, filter)) || null;
    },
    async updateOne(filter: Record<string, unknown>, update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown> }, options?: { upsert?: boolean }) {
        const existing = systemDocs.find((doc) => matches(doc, filter));
        if (existing) {
            if (update.$set) Object.assign(existing, update.$set);
            return { matchedCount: 1, modifiedCount: update.$set ? 1 : 0 };
        }
        if (options?.upsert) {
            const created: Record<string, unknown> = { ...filter, ...(update.$setOnInsert || {}), ...(update.$set || {}) };
            systemDocs.push(created);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
        }
        return { matchedCount: 0, modifiedCount: 0 };
    },
};

const dbStub = {
    collection(name: string) {
        if (name === 'mindmap.nodes') return nodesColl;
        if (name === 'mindmap.maps') return mapsColl;
        if (name === 'system') return systemColl;
        throw new Error(`unexpected collection ${name}`);
    },
};

class Logger {
    info() {}
    warn() {}
}

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === errorPath && request === 'hydrooj') return require('../../../framework/framework');
    if (parent?.filename === dbPath && request === 'hydrooj') return { db: dbStub, ObjectId };
    if (parent?.filename === dbPath && request === '@hydrooj/utils') return { Logger };
    return originalLoad.call(this, request, parent, isMain);
};

let mindmapDb: typeof import('../src/db');
try {
    delete require.cache[dbPath];
    mindmapDb = require(dbPath);
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    nodes = [];
    maps = [];
    systemDocs = [];
    systemFindOneCalls = 0;
    nodesFindOneCalls = 0;
    mapsFindOneCalls = 0;
    indexCalls.length = 0;
    failMapInsertAfterWrite = false;
    failRootInsertAfterWrite = false;
    failManyInsert = false;
    mindmapDb.resetMindmapSchemaCheckCache();
});

function hasKeys(call: RecordedIndex, keys: Record<string, number>): boolean {
    return JSON.stringify(call.keys) === JSON.stringify(keys);
}

describe('mindmap multi-map indexes, rollback compensation, and fail-closed legacy detection', () => {
    it('creates all 8 required multi-map dual-track indexes and retires legacy indexes', async () => {
        await mindmapDb.ensureIndexes();
        expect(indexCalls).to.have.lengthOf(8);
        // maps (3)
        expect(indexCalls.some((c) => c.collection === 'mindmap.maps' && hasKeys(c, { kind: 1, publicVisibility: 1, order: 1, _id: 1 }))).to.equal(true);
        expect(indexCalls.some((c) => c.collection === 'mindmap.maps' && hasKeys(c, { kind: 1, domainId: 1, ownerUid: 1, updatedAt: -1 }))).to.equal(true);
        expect(indexCalls.some((c) => c.collection === 'mindmap.maps' && hasKeys(c, { kind: 1, ownerUid: 1 }))).to.equal(true);
        // nodes (5)
        expect(indexCalls.some((c) => c.collection === 'mindmap.nodes' && hasKeys(c, { mapId: 1, parentId: 1, order: 1, _id: 1 }))).to.equal(true);
        expect(indexCalls.some((c) => c.collection === 'mindmap.nodes' && hasKeys(c, { mapId: 1, tags: 1 }))).to.equal(true);
        const rootIdx = indexCalls.find((c) => c.options.name === 'mindmap_one_root_per_map');
        expect(rootIdx?.collection).to.equal('mindmap.nodes');
        expect(rootIdx?.options.unique).to.equal(true);
        expect((rootIdx?.options.partialFilterExpression as any)?.parentId).to.equal(null);
        const srcIdx = indexCalls.find((c) => c.collection === 'mindmap.nodes' && hasKeys(c, { mapId: 1, sourcePublicNodeId: 1 }));
        expect(srcIdx?.options.unique).to.equal(true);
        expect(srcIdx?.options.partialFilterExpression).to.deep.equal({ sourcePublicNodeId: { $type: 'objectId' } });
        expect(indexCalls.some((c) => c.collection === 'mindmap.nodes' && hasKeys(c, { mapId: 1, problemDocIds: 1 }))).to.equal(true);
        // retired indexes absent
        expect(indexCalls.some((c) => hasKeys(c, { visibility: 1, title: 1, _id: 1 }))).to.equal(false);
        expect(indexCalls.some((c) => hasKeys(c, { coursePins: 1 }))).to.equal(false);
    });

    it('cleans both collections on insertMapWithRoot and insertMapWithNodes failure', async () => {
        const now = new Date('2026-12-29T00:00:00.000Z');
        for (const failedWrite of ['map', 'root'] as const) {
            nodes = [];
            maps = [];
            failMapInsertAfterWrite = failedWrite === 'map';
            failRootInsertAfterWrite = failedWrite === 'root';
            const mapId = new ObjectId();
            const rootId = new ObjectId();
            const map = {
                _id: mapId,
                kind: 'public' as const,
                title: '算法',
                rootNodeId: rootId,
                layoutDirection: 'RIGHT' as const,
                order: 10,
                publicVisibility: 'draft' as const,
                ownerUid: null,
                createdAt: now,
                updatedAt: now,
            };
            const root = {
                _id: rootId,
                mapId,
                parentId: null,
                topic: '算法',
                tags: [],
                order: 0,
                createdAt: now,
                updatedAt: now,
            };
            let failure: unknown;
            try {
                await mindmapDb.insertMapWithRoot(map, root);
            } catch (error) {
                failure = error;
            }
            expect(failure).to.be.instanceOf(Error);
            expect((failure as Error).message).to.include(`simulated ${failedWrite} insert acknowledgement loss`);
            expect(nodes).to.deep.equal([]);
            expect(maps).to.deep.equal([]);
        }

        // insertMapWithNodes rollback on partial insertMany failure
        nodes = [];
        maps = [];
        failMapInsertAfterWrite = false;
        failRootInsertAfterWrite = false;
        failManyInsert = true;
        const mapId = new ObjectId();
        const rootId = new ObjectId();
        const childId = new ObjectId();
        const map = {
            _id: mapId,
            kind: 'teacher' as const,
            domainId: 'system',
            ownerUid: 7,
            title: '教师图',
            rootNodeId: rootId,
            layoutDirection: 'RIGHT' as const,
            order: 0,
            sourcePublicMapId: null,
            sourcePublicMapSyncedAt: null,
            createdAt: now,
            updatedAt: now,
        };
        let manyFailure: unknown;
        try {
            await mindmapDb.insertMapWithNodes(map, [
                { _id: rootId, mapId, parentId: null, topic: '教师图', tags: [], sourcePublicNodeId: null, problemDocIds: [], order: 0, createdAt: now, updatedAt: now },
                { _id: childId, mapId, parentId: rootId, topic: '第一章', tags: [], sourcePublicNodeId: null, problemDocIds: [], order: 10, createdAt: now, updatedAt: now },
            ]);
        } catch (error) {
            manyFailure = error;
        }
        expect(manyFailure).to.be.instanceOf(Error);
        expect(nodes).to.deep.equal([]);
        expect(maps).to.deep.equal([]);
    });

    it('fails closed with HTTP 503 MindmapMigrationRequiredError on legacy fields (including problemIds) and half-migrated DB missing v3 marker, and caches verified state', async () => {
        const now = new Date('2026-12-29T00:00:00.000Z');
        // Empty DB is valid and does not falsely cache before marker exists
        await mindmapDb.assertMindmapSchemaMigrated();
        await mindmapDb.verifyEmptyOrMigratedOnInstall();

        // Missing kind on map
        maps = [{ _id: new ObjectId(), title: '知识图谱', rootNodeId: new ObjectId(), visibility: 'public', layoutDirection: 'RIGHT', createdAt: now, updatedAt: now }];
        let err: any;
        try {
            await mindmapDb.assertMindmapSchemaMigrated();
        } catch (caught) {
            err = caught;
        }
        expect(err?.name).to.equal('MindmapMigrationRequiredError');
        expect(err?.code).to.equal(503);

        // Clean map but node still carries courseVisibility, coursePins, OR legacy problemIds
        maps = [
            {
                _id: new ObjectId(),
                kind: 'public',
                title: '算法',
                rootNodeId: new ObjectId(),
                layoutDirection: 'RIGHT',
                order: 10,
                publicVisibility: 'public',
                ownerUid: null,
                createdAt: now,
                updatedAt: now,
            },
        ];
        for (const legacyNode of [
            { _id: new ObjectId(), mapId: maps[0]._id, parentId: maps[0].rootNodeId, topic: '旧课程', courseVisibility: 'public', tags: [], order: 1, createdAt: now, updatedAt: now },
            { _id: new ObjectId(), mapId: maps[0]._id, parentId: maps[0].rootNodeId, topic: '旧节点', coursePins: [10], tags: [], order: 1, createdAt: now, updatedAt: now },
            { _id: new ObjectId(), mapId: maps[0]._id, parentId: maps[0].rootNodeId, topic: '遗留problemIds节点', problemIds: ['1001'], tags: [], order: 1, createdAt: now, updatedAt: now },
        ]) {
            nodes = [legacyNode];
            err = null;
            try {
                await mindmapDb.assertMindmapSchemaMigrated();
            } catch (caught) {
                err = caught;
            }
            expect(err?.name).to.equal('MindmapMigrationRequiredError');
            expect(err?.code).to.equal(503);
        }

        // Half-migrated DB (Step 6-10 interrupted): clean v3 map + clean v3 node WITHOUT system v3 marker -> MUST throw 503!
        nodes = [{ _id: maps[0].rootNodeId, mapId: maps[0]._id, parentId: null, topic: '算法', tags: [], order: 0, createdAt: now, updatedAt: now }];
        err = null;
        try {
            await mindmapDb.assertMindmapSchemaMigrated();
        } catch (caught) {
            err = caught;
        }
        expect(err?.name).to.equal('MindmapMigrationRequiredError');
        expect(err?.code).to.equal(503);

        // Once system['mindmap.migration_v3_done'] with schemaVersion 3 is present, check passes AND caches positive state (0 DB queries on 2nd call)
        systemDocs.push({ _id: mindmapDb.MINDMAP_V3_MARKER_ID, value: { schemaVersion: 3 } });
        await mindmapDb.assertMindmapSchemaMigrated();

        mapsFindOneCalls = 0;
        nodesFindOneCalls = 0;
        systemFindOneCalls = 0;
        await mindmapDb.assertMindmapSchemaMigrated();
        expect(mapsFindOneCalls).to.equal(0);
        expect(nodesFindOneCalls).to.equal(0);
        expect(systemFindOneCalls).to.equal(0);

        // resetMindmapSchemaCheckCache forces re-check against DB
        mindmapDb.resetMindmapSchemaCheckCache();
        systemDocs = [];
        err = null;
        try {
            await mindmapDb.assertMindmapSchemaMigrated();
        } catch (caught) {
            err = caught;
        }
        expect(err?.name).to.equal('MindmapMigrationRequiredError');
        expect(err?.code).to.equal(503);
    });

    it('stamps fresh-install v3 marker on first v3 map write in an empty DB so subsequent checks pass and cache', async () => {
        const now = new Date('2026-12-29T00:00:00.000Z');
        const mapId = new ObjectId();
        const rootId = new ObjectId();
        await mindmapDb.insertMapWithRoot(
            {
                _id: mapId,
                kind: 'public',
                title: '全新空库第一张公共图',
                rootNodeId: rootId,
                layoutDirection: 'RIGHT',
                order: 10,
                publicVisibility: 'draft',
                ownerUid: null,
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: rootId,
                mapId,
                parentId: null,
                topic: '全新空库第一张公共图',
                tags: [],
                order: 0,
                createdAt: now,
                updatedAt: now,
            },
        );
        expect(systemDocs.some((d) => d._id === mindmapDb.MINDMAP_V3_MARKER_ID && d.value?.schemaVersion === 3)).to.equal(true);
        await mindmapDb.assertMindmapSchemaMigrated();
        mapsFindOneCalls = 0;
        nodesFindOneCalls = 0;
        await mindmapDb.assertMindmapSchemaMigrated();
        expect(mapsFindOneCalls).to.equal(0);
        expect(nodesFindOneCalls).to.equal(0);
    });
});
