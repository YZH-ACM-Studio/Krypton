import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { type Collection, type Db, type IndexDescription, MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

const Module = require('node:module');
const framework = require('../../../framework/framework');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

type MindmapObjectId = InstanceType<typeof ObjectId>;

const PRIV_EDIT_SYSTEM = 1;
const TYPE_PROBLEM = 10;
const TYPE_TRAINING = 40;

interface NodeDoc {
    _id: MindmapObjectId;
    mapId: MindmapObjectId;
    parentId: MindmapObjectId | null;
    topic: string;
    description?: string;
    color?: string;
    layoutSide?: 'left' | 'right';
    tags: string[];
    problemIds: string[];
    order: number;
    createdAt: Date;
    updatedAt: Date;
    courseVisibility?: 'public' | 'hidden';
    ownerUids?: number[];
}

interface MapDoc {
    _id: MindmapObjectId;
    title: string;
    rootNodeId: MindmapObjectId;
    visibility: 'public';
    layoutDirection: 'RIGHT' | 'DOWN';
    createdAt: Date;
    updatedAt: Date;
}

interface StoredDoc {
    _id?: MindmapObjectId;
    domainId: string;
    docType: number;
    docId?: number;
    pid?: string;
    kind?: string;
    title?: string;
    hidden?: boolean;
    knowledgeMapId?: MindmapObjectId;
    knowledgeNodeIds?: MindmapObjectId[];
    managedAuthoring?: { selectedMindmapNodeIds?: MindmapObjectId[] };
    knowledgeCourseNodeId?: MindmapObjectId;
    archivedAt?: Date;
}

class PrivilegeError extends framework.ForbiddenError {
    name = 'PrivilegeError';
}

class PermissionError extends framework.ForbiddenError {
    name = 'PermissionError';
}

function atSecond(second: number): Date {
    return new Date(Date.UTC(2026, 11, 1, 0, 0, second));
}

function isId(value: unknown): value is MindmapObjectId {
    return value instanceof ObjectId;
}

function sameVal(left: unknown, right: unknown): boolean {
    if (isId(left) && isId(right)) return left.equals(right);
    if (isId(left) && typeof right === 'string') return left.toHexString() === right;
    if (typeof left === 'string' && isId(right)) return left === right.toHexString();
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function isOp(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !isId(value);
}

function getField(doc: Record<string, unknown>, key: string): unknown {
    if (!key.includes('.')) return doc[key];
    let current: unknown = doc;
    for (const part of key.split('.')) {
        if (!current || typeof current !== 'object') return undefined;
        current = (current as Record<string, unknown>)[part];
    }
    return current;
}

function fieldMatches(doc: Record<string, unknown>, key: string, expected: unknown): boolean {
    const actual = getField(doc, key);
    if (!isOp(expected)) {
        if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some((item) => sameVal(item, expected));
        return sameVal(actual, expected);
    }
    if ('$exists' in expected) {
        const exists = actual !== undefined;
        if (Boolean(expected.$exists) !== exists) return false;
    }
    if ('$in' in expected && Array.isArray(expected.$in)) {
        const inList = expected.$in;
        if (Array.isArray(actual)) {
            if (!actual.some((item) => inList.some((target: unknown) => sameVal(item, target)))) return false;
        } else if (!inList.some((target: unknown) => sameVal(actual, target))) {
            return false;
        }
    }
    if ('$ne' in expected && sameVal(actual, expected.$ne)) return false;
    if ('$eq' in expected && !sameVal(actual, expected.$eq)) return false;
    return true;
}

function matches(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    if (Array.isArray(filter.$and) && !filter.$and.every((part) => matches(doc, part as Record<string, unknown>))) return false;
    if (Array.isArray(filter.$or) && !filter.$or.some((part) => matches(doc, part as Record<string, unknown>))) return false;
    return Object.entries(filter).every(([key, value]) => key === '$and' || key === '$or' || fieldMatches(doc, key, value));
}

function compareValues(left: unknown, right: unknown): number {
    if (left === right) return 0;
    if (left === null || left === undefined) return -1;
    if (right === null || right === undefined) return 1;
    if (isId(left) && isId(right)) return left.toHexString().localeCompare(right.toHexString());
    if (left instanceof Date && right instanceof Date) return left.getTime() - right.getTime();
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    return String(left).localeCompare(String(right));
}

function applyUpdate(target: Record<string, unknown>, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) {
    if (update.$set) Object.assign(target, update.$set);
    if (update.$unset) {
        for (const key of Object.keys(update.$unset)) delete target[key];
    }
}

function hasCycle(allNodes: NodeDoc[]): boolean {
    const byId = new Map(allNodes.map((node) => [node._id.toHexString(), node]));
    for (const node of allNodes) {
        const seen = new Set<string>();
        let current: NodeDoc | undefined = node;
        while (current) {
            const id = current._id.toHexString();
            if (seen.has(id)) return true;
            seen.add(id);
            current = current.parentId ? byId.get(current.parentId.toHexString()) : undefined;
        }
    }
    return false;
}

function createHarness() {
    let maps: MapDoc[] = [];
    let nodes: NodeDoc[] = [];
    let documents: StoredDoc[] = [];
    const opsLog: Array<{ coll: string; op: string; filter?: unknown; options?: unknown }> = [];
    let beforeMapsUpdateOne: (() => Promise<void>) | null = null;
    let beforeNodesDeleteOne: (() => Promise<void>) | null = null;
    let onNodesMutate: ((allNodes: NodeDoc[]) => void) | null = null;
    let mockClient: any;

    function makeColl<T extends Record<string, any>>(name: string, read: () => T[]) {
        return {
            find(filter: Record<string, unknown> = {}, options?: Record<string, unknown>) {
                opsLog.push({ coll: name, op: 'find', filter, options });
                let rows = read().filter((row) => matches(row, filter));
                const chain = {
                    sort(spec: Record<string, number>) {
                        rows = rows.slice().sort((left, right) => {
                            for (const [key, dir] of Object.entries(spec)) {
                                const cmp = compareValues(left[key], right[key]);
                                if (cmp !== 0) return cmp * (dir < 0 ? -1 : 1);
                            }
                            return 0;
                        });
                        return chain;
                    },
                    limit(count: number) {
                        rows = rows.slice(0, count);
                        return chain;
                    },
                    project() {
                        return chain;
                    },
                    async toArray() {
                        return rows.map((row) => ({ ...row }));
                    },
                };
                return chain;
            },
            async findOne(filter: Record<string, unknown> = {}, options?: Record<string, unknown>) {
                opsLog.push({ coll: name, op: 'findOne', filter, options });
                const found = read().find((row) => matches(row, filter));
                return found ? { ...found } : null;
            },
            async countDocuments(filter: Record<string, unknown> = {}, options?: Record<string, unknown>) {
                opsLog.push({ coll: name, op: 'countDocuments', filter, options });
                return read().filter((row) => matches(row, filter)).length;
            },
            async updateOne(filter: Record<string, unknown>, update: any, options?: Record<string, unknown>) {
                if (name === 'mindmap.maps' && beforeMapsUpdateOne) {
                    const hook = beforeMapsUpdateOne;
                    await hook();
                }
                opsLog.push({ coll: name, op: 'updateOne', filter, options });
                const found = read().find((row) => matches(row, filter));
                if (!found) return { matchedCount: 0, modifiedCount: 0 };
                applyUpdate(found, update);
                if (name === 'mindmap.nodes') onNodesMutate?.(nodes);
                return { matchedCount: 1, modifiedCount: 1 };
            },
            async findOneAndUpdate(filter: Record<string, unknown>, update: any, options?: Record<string, unknown>) {
                opsLog.push({ coll: name, op: 'findOneAndUpdate', filter, options });
                const found = read().find((row) => matches(row, filter));
                if (!found) return null;
                applyUpdate(found, update);
                if (name === 'mindmap.nodes') onNodesMutate?.(nodes);
                return { ...found };
            },
            async insertOne(doc: T, options?: Record<string, unknown>) {
                opsLog.push({ coll: name, op: 'insertOne', options });
                read().push({ ...doc });
                if (name === 'mindmap.nodes') onNodesMutate?.(nodes);
                return { insertedId: doc._id };
            },
            async deleteOne(filter: Record<string, unknown>, options?: Record<string, unknown>) {
                if (name === 'mindmap.nodes' && beforeNodesDeleteOne) {
                    const hook = beforeNodesDeleteOne;
                    await hook();
                }
                opsLog.push({ coll: name, op: 'deleteOne', filter, options });
                const list = read();
                const idx = list.findIndex((row) => matches(row, filter));
                if (idx < 0) return { deletedCount: 0 };
                list.splice(idx, 1);
                if (name === 'mindmap.nodes') onNodesMutate?.(nodes);
                return { deletedCount: 1 };
            },
            async createIndex() {
                return 'idx';
            },
        };
    }

    const mapsColl = makeColl('mindmap.maps', () => maps);
    const nodesColl = makeColl('mindmap.nodes', () => nodes);
    const documentColl = makeColl('document', () => documents);

    const dbStub: any = {
        get client() {
            return mockClient;
        },
        collection(name: string) {
            if (name === 'mindmap.maps') return mapsColl;
            if (name === 'mindmap.nodes') return nodesColl;
            if (name === 'document') return documentColl;
            throw new Error(`unexpected collection ${name}`);
        },
    };

    const hydroojStub = {
        ...framework,
        Handler: framework.Handler,
        NotFoundError: framework.NotFoundError,
        ObjectId,
        param: framework.param,
        PermissionError,
        PRIV: { PRIV_EDIT_SYSTEM },
        PrivilegeError,
        ProblemModel: {
            assertProblemAclDomain() {},
            canBrowseProblemBank() {
                return true;
            },
        },
        TrainingModel: {
            getMulti(domainId: string, query: Record<string, unknown> = {}) {
                return documentColl.find({ docType: TYPE_TRAINING, domainId, ...query });
            },
        },
        Types: framework.Types,
        db: dbStub,
    };

    class Logger {
        info() {}
        warn() {}
        error() {}
    }

    const paths = [
        require.resolve('../src/db.ts'),
        require.resolve('../src/error.ts'),
        require.resolve('../src/course-nodes.ts'),
        require.resolve('../src/model.ts'),
        require.resolve('../src/handler.ts'),
    ];
    const saved = new Map<string, NodeModule | undefined>();
    for (const file of paths) {
        saved.set(file, require.cache[file]);
        delete require.cache[file];
    }
    const originalLoad = Module._load;
    let modelMod!: typeof import('../src/model');
    let handlerMod!: typeof import('../src/handler');
    const routes = new Map<string, any>();
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            const fromMindmap = typeof parent?.filename === 'string' && parent.filename.includes('/packages/krypton-mindmap/');
            if (fromMindmap && request === 'hydrooj') return hydroojStub;
            if (fromMindmap && request === '@hydrooj/utils') return { Logger };
            return originalLoad.call(this, request, parent, isMain);
        };
        require(paths[0]);
        modelMod = require(paths[3]);
        handlerMod = require(paths[4]);
        handlerMod.applyHandlers({
            Route(name: string, _path: string, HandlerClass: any) {
                routes.set(name, HandlerClass);
            },
        } as any);
    } finally {
        Module._load = originalLoad;
        for (const [file, entry] of saved) {
            if (entry) require.cache[file] = entry;
            else delete require.cache[file];
        }
    }

    function makeHandler(route: string, opts: { domainId?: string; uid?: number; admin?: boolean; body?: Record<string, unknown> } = {}) {
        const HandlerClass = routes.get(route);
        const handler = Object.create(HandlerClass.prototype);
        Object.assign(handler, {
            domain: { _id: opts.domainId ?? 'system' },
            request: { body: opts.body ?? {}, path: '/' },
            response: { body: undefined, template: undefined, status: 200 },
            user: {
                _id: opts.uid ?? 1,
                hasPriv: (...privs: number[]) => (opts.admin ?? true) && privs.includes(PRIV_EDIT_SYSTEM),
            },
        });
        return handler;
    }

    return {
        get maps() {
            return maps;
        },
        set maps(value: MapDoc[]) {
            maps = value;
        },
        get nodes() {
            return nodes;
        },
        set nodes(value: NodeDoc[]) {
            nodes = value;
        },
        get documents() {
            return documents;
        },
        set documents(value: StoredDoc[]) {
            documents = value;
        },
        opsLog,
        setBeforeMapsUpdateOne(fn: (() => Promise<void>) | null) {
            beforeMapsUpdateOne = fn;
        },
        setBeforeNodesDeleteOne(fn: (() => Promise<void>) | null) {
            beforeNodesDeleteOne = fn;
        },
        setOnNodesMutate(fn: ((allNodes: NodeDoc[]) => void) | null) {
            onNodesMutate = fn;
        },
        setMockClient(client: any) {
            mockClient = client;
        },
        model: modelMod,
        makeHandler,
    };
}

function actor(id: number, admin: boolean) {
    return {
        _id: id,
        hasPriv: (...privs: number[]) => admin && privs.includes(PRIV_EDIT_SYSTEM),
    };
}

function seedTwoCourseGraph(harness: ReturnType<typeof createHarness>) {
    const mapId = new ObjectId() as MindmapObjectId;
    const rootId = new ObjectId() as MindmapObjectId;
    const courseAId = new ObjectId() as MindmapObjectId;
    const childAId = new ObjectId() as MindmapObjectId;
    const courseBId = new ObjectId() as MindmapObjectId;
    const childBId = new ObjectId() as MindmapObjectId;
    const stamp = atSecond(1);

    harness.maps = [
        {
            _id: mapId,
            title: '知识图谱',
            rootNodeId: rootId,
            visibility: 'public',
            layoutDirection: 'RIGHT',
            createdAt: stamp,
            updatedAt: stamp,
        },
    ];
    harness.nodes = [
        {
            _id: rootId,
            mapId,
            parentId: null,
            topic: '知识图谱',
            tags: [],
            problemIds: [],
            order: 0,
            createdAt: stamp,
            updatedAt: stamp,
        },
        {
            _id: courseAId,
            mapId,
            parentId: rootId,
            topic: '算法',
            tags: ['图论'],
            problemIds: [],
            order: 10,
            courseVisibility: 'public',
            ownerUids: [7],
            createdAt: stamp,
            updatedAt: stamp,
        },
        {
            _id: childAId,
            mapId,
            parentId: courseAId,
            topic: '最短路',
            tags: [],
            problemIds: [],
            order: 10,
            createdAt: stamp,
            updatedAt: stamp,
        },
        {
            _id: courseBId,
            mapId,
            parentId: rootId,
            topic: '数据结构',
            tags: ['图论'],
            problemIds: [],
            order: 20,
            courseVisibility: 'public',
            ownerUids: [8],
            createdAt: stamp,
            updatedAt: stamp,
        },
        {
            _id: childBId,
            mapId,
            parentId: courseBId,
            topic: '并查集',
            tags: ['并查集'],
            problemIds: [],
            order: 10,
            createdAt: stamp,
            updatedAt: stamp,
        },
    ];
    harness.documents = [];
    harness.opsLog.length = 0;
    harness.setBeforeMapsUpdateOne(null);
    harness.setBeforeNodesDeleteOne(null);
    harness.setOnNodesMutate(null);
    harness.setMockClient(undefined);
    return { mapId, rootId, courseAId, childAId, courseBId, childBId, stamp };
}

describe('B8 Mindmap integrity & performance (ARCH-081, ARCH-082, PERF-174)', () => {
    const harness = createHarness();
    let ids!: ReturnType<typeof seedTwoCourseGraph>;

    beforeEach(() => {
        ids = seedTwoCourseGraph(harness);
    });

    it('ARCH-081: scopes included problem reference counts by domainId so identical multi-domain docIds never crash admin or course editors', async () => {
        harness.documents = [
            { domainId: 'system', docType: TYPE_PROBLEM, docId: 1, pid: 'P1', title: 'Sys P1' },
            { domainId: 'class-a', docType: TYPE_PROBLEM, docId: 1, pid: 'P1', title: 'ClassA P1' },
            { domainId: 'system', docType: TYPE_PROBLEM, docId: 500, pid: 'P500', title: 'Sys-only P500' },
        ];

        // Pin docId=1 and system-only docId=500 in domain 'system' via admin mutation endpoint
        const payload = JSON.stringify({
            mapId: ids.mapId.toHexString(),
            expectedMapUpdatedAt: ids.stamp.toISOString(),
            id: ids.childAId.toHexString(),
            expectedUpdatedAt: ids.stamp.toISOString(),
            fields: { problemIds: ['1', '500'] },
        });
        const mutateHandler = harness.makeHandler('admin_mindmap_nodes', {
            domainId: 'system',
            uid: 1,
            admin: true,
            body: { operation: 'update', payload },
        });
        await mutateHandler.postUpdate({}, payload);

        expect(mutateHandler.response.body.ok).to.equal(true);
        expect(mutateHandler.response.body.referenceCounts[ids.childAId.toHexString()]).to.equal(2);
        expect(mutateHandler.response.body.referenceCounts[ids.courseAId.toHexString()]).to.equal(2);
        expect(mutateHandler.response.body.referenceCounts[ids.rootId.toHexString()]).to.equal(2);

        // Verify loadIncludedProblems always passed domainId so document's basic index is used
        const pinnedQueries = harness.opsLog.filter(
            (op) => op.coll === 'document' && op.op === 'find' && (op.filter as any)?.docId?.$in,
        );
        expect(pinnedQueries.length).to.be.greaterThan(0);
        for (const query of pinnedQueries) {
            expect((query.filter as any).domainId).to.equal('system');
        }

        // Admin page & course editor in domain 'class-a' (which has docId=1 but NOT docId=500) must also load cleanly
        const classAAdmin = harness.makeHandler('admin_mindmap', { domainId: 'class-a', uid: 1, admin: true });
        await classAAdmin.get({}, undefined);
        expect(classAAdmin.response.body.referenceCounts[ids.childAId.toHexString()]).to.equal(1);

        const classACourse = harness.makeHandler('mindmap_course_edit', { domainId: 'class-a', uid: 7, admin: false });
        await classACourse.get({}, ids.courseAId);
        expect(classACourse.response.body.referenceCounts).to.deep.equal({
            [ids.courseAId.toHexString()]: 1,
            [ids.childAId.toHexString()]: 1,
        });
    });

    it('PERF-174: courseEditorSnapshot queries only the active course subtree, deduplicates pinnedIds, and validates cross-subtree references against full byId', async () => {
        harness.nodes.find((n) => n._id.equals(ids.courseAId))!.problemIds = ['10'];
        harness.nodes.find((n) => n._id.equals(ids.childAId))!.problemIds = ['10', '11'];
        harness.nodes.find((n) => n._id.equals(ids.childBId))!.problemIds = ['99'];
        harness.documents = [
            { domainId: 'system', docType: TYPE_PROBLEM, docId: 10, pid: 'P10', title: 'P10' },
            { domainId: 'system', docType: TYPE_PROBLEM, docId: 11, pid: 'P11', title: 'P11' },
            { domainId: 'system', docType: TYPE_PROBLEM, docId: 99, pid: 'P99', title: 'P99' },
            {
                domainId: 'system',
                docType: TYPE_PROBLEM,
                docId: 12,
                pid: 'P12',
                title: 'Cross-course problem',
                knowledgeMapId: ids.mapId,
                knowledgeNodeIds: [ids.childAId, ids.childBId],
            },
        ];

        harness.opsLog.length = 0;
        const editor = harness.makeHandler('mindmap_course_edit', { domainId: 'system', uid: 7, admin: false });
        await editor.get({}, ids.courseAId);

        expect(editor.response.body.referenceCounts).to.deep.equal({
            [ids.courseAId.toHexString()]: 3, // docIds 10, 11, 12
            [ids.childAId.toHexString()]: 3,
        });
        // Single getMergedMap + single mindmap.nodes scan
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.maps' && op.op === 'find')).to.have.lengthOf(1);
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.nodes' && op.op === 'find')).to.have.lengthOf(1);

        // Pinned query must include ONLY deduplicated courseA docIds [10, 11], never courseB's 99
        const pinnedQuery = harness.opsLog.find(
            (op) => op.coll === 'document' && op.op === 'find' && Array.isArray((op.filter as any)?.docId?.$in),
        );
        expect((pinnedQuery?.filter as any)?.docId?.$in).to.deep.equal([10, 11]);
        expect((pinnedQuery?.filter as any)?.domainId).to.equal('system');

        // Ref query must include ONLY courseA subtree nodeIds, not courseB
        const refQuery = harness.opsLog.find(
            (op) => op.coll === 'document' && op.op === 'find' && Array.isArray((op.filter as any)?.$or),
        );
        const queriedNodeIds: string[] = (refQuery?.filter as any).$or[0].knowledgeNodeIds.$in.map((id: MindmapObjectId) => id.toHexString());
        expect(queriedNodeIds).to.have.members([ids.courseAId.toHexString(), ids.childAId.toHexString()]);
        expect(queriedNodeIds).to.not.include(ids.courseBId.toHexString());
        expect(queriedNodeIds).to.not.include(ids.childBId.toHexString());

        // Cross-subtree invalid reference must STILL fail closed using full-tree byId
        const danglingNodeId = new ObjectId() as MindmapObjectId;
        harness.documents.push({
            domainId: 'system',
            docType: TYPE_PROBLEM,
            docId: 13,
            pid: 'P13',
            knowledgeMapId: ids.mapId,
            knowledgeNodeIds: [ids.childAId, danglingNodeId],
        });
        let failed: unknown = null;
        try {
            await harness.model.getNodeReferenceCounts('system', ids.mapId, harness.nodes, [ids.courseAId, ids.childAId], harness.maps[0]);
        } catch (error) {
            failed = error;
        }
        expect(failed).to.be.instanceOf(Error);
        expect((failed as Error).message).to.include('outside its map');
    });

    it('PERF-174: POST /mindmap/:nodeId/nodes threads map and nodes with <=4 logical DB operations (1 getMergedMap, 1 nodes scan)', async () => {
        const payload = JSON.stringify({
            mapId: ids.mapId.toHexString(),
            expectedMapUpdatedAt: ids.stamp.toISOString(),
            id: ids.childAId.toHexString(),
            expectedUpdatedAt: ids.stamp.toISOString(),
            fields: { topic: 'Dijkstra 最短路' },
        });
        harness.opsLog.length = 0;
        const handler = harness.makeHandler('mindmap_course_nodes', {
            domainId: 'system',
            uid: 7,
            admin: false,
            body: { operation: 'update', payload },
        });
        await handler.postUpdate({}, ids.courseAId, payload);

        expect(handler.response.body.ok).to.equal(true);
        expect(handler.response.body.nodes.find((n: any) => n._id === ids.childAId.toHexString()).topic).to.equal('Dijkstra 最短路');
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.maps' && op.op === 'find')).to.have.lengthOf(1);
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.nodes' && op.op === 'find')).to.have.lengthOf(1);
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.nodes' && op.op === 'findOneAndUpdate')).to.have.lengthOf(1);
        // Logical queries: getMergedMap (maps.find + coursePins count) + nodes.find + nodes.findOneAndUpdate + document.find (refs) = 4 logical steps
        const nonCountOps = harness.opsLog.filter((op) => op.op !== 'countDocuments');
        expect(nonCountOps.length).to.be.at.most(4);

        // Case-insensitive 24-hex delete id must also be removed from the returned preloaded snapshot and referenceCounts
        const updatedChild = harness.nodes.find((n) => n._id.equals(ids.childAId))!;
        const deletePayload = JSON.stringify({
            mapId: ids.mapId.toHexString(),
            expectedMapUpdatedAt: harness.maps[0].updatedAt.toISOString(),
            id: ids.childAId.toHexString().toUpperCase(),
            expectedUpdatedAt: updatedChild.updatedAt.toISOString(),
        });
        const deleteHandler = harness.makeHandler('mindmap_course_nodes', {
            domainId: 'system',
            uid: 7,
            admin: false,
            body: { operation: 'delete', payload: deletePayload },
        });
        await deleteHandler.postDelete({}, ids.courseAId, deletePayload);

        expect(deleteHandler.response.body.ok).to.equal(true);
        expect(deleteHandler.response.body.nodes.some((n: any) => n._id === ids.childAId.toHexString())).to.equal(false);
        expect(Object.hasOwn(deleteHandler.response.body.referenceCounts, ids.childAId.toHexString())).to.equal(false);
    });

    it('ARCH-082 Scenario A: concurrent tag-changing updateNode and moveNode serialize via map.updatedAt CAS preventing inherited tag drift', async () => {
        // Problem 1001 references childB (currently under courseB(tags:['图论'])); GP = courseA(tags:['图论']) -> P = childA(tags:[])
        harness.documents = [
            {
                domainId: 'system',
                docType: TYPE_PROBLEM,
                docId: 1001,
                pid: 'P1001',
                title: 'Graph problem',
                knowledgeMapId: ids.mapId,
                knowledgeNodeIds: [ids.childBId],
            },
        ];

        // Barrier so BOTH operations complete pre-checks against M0 before either calls mapsColl.updateOne
        let arrivals = 0;
        let releaseBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => {
            releaseBarrier = resolve;
        });
        harness.setBeforeMapsUpdateOne(async () => {
            arrivals += 1;
            if (arrivals === 2) {
                harness.setBeforeMapsUpdateOne(null);
                releaseBarrier();
            }
            await barrier;
        });

        const admin = actor(1, true);
        const [tagRes, moveRes] = await Promise.allSettled([
            harness.model.updateNode({
                domainId: 'system',
                actor: admin,
                mapId: ids.mapId,
                expectedMapUpdatedAt: ids.stamp,
                id: ids.courseAId,
                expectedUpdatedAt: ids.stamp,
                patch: { tags: ['数论'] },
            }),
            harness.model.moveNode({
                domainId: 'system',
                actor: admin,
                mapId: ids.mapId,
                expectedMapUpdatedAt: ids.stamp,
                id: ids.childBId,
                newParentId: ids.childAId,
                targetIndex: 0,
                expectedUpdatedAt: ids.stamp,
                expectedParentUpdatedAt: ids.stamp,
            }),
        ]);

        const fulfilled = [tagRes, moveRes].filter((r) => r.status === 'fulfilled');
        const rejected = [tagRes, moveRes].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
        expect(fulfilled).to.have.lengthOf(1);
        expect(rejected).to.have.lengthOf(1);
        expect(rejected[0].reason.name).to.equal('MindmapConflictError');

        // Verify inherited tag invariant: if childB moved under childA -> courseA, courseA.tags MUST still be ['图论'];
        // if courseA.tags became ['数论'], childB MUST still remain under courseB.
        const courseA = harness.nodes.find((n) => n._id.equals(ids.courseAId))!;
        const childB = harness.nodes.find((n) => n._id.equals(ids.childBId))!;
        if (childB.parentId?.equals(ids.childAId)) {
            expect(courseA.tags).to.deep.equal(['图论']);
        } else {
            expect(childB.parentId?.equals(ids.courseBId)).to.equal(true);
            expect(courseA.tags).to.deep.equal(['数论']);
        }
    });

    it('ARCH-082 Scenario B: concurrent cross-subtree moveNode never writes a live cycle even in standalone mode', async () => {
        // Create two subtrees: courseA -> childA, courseB -> childB (using grandchildren inside one course so both moves are non-course-slot)
        const aId = new ObjectId() as MindmapObjectId;
        const a1Id = new ObjectId() as MindmapObjectId;
        const bId = new ObjectId() as MindmapObjectId;
        const b1Id = new ObjectId() as MindmapObjectId;
        for (const extra of [
            { _id: aId, parentId: ids.courseAId, topic: 'A', order: 20 },
            { _id: a1Id, parentId: aId, topic: 'A1', order: 10 },
            { _id: bId, parentId: ids.courseAId, topic: 'B', order: 30 },
            { _id: b1Id, parentId: bId, topic: 'B1', order: 10 },
        ]) {
            harness.nodes.push({
                ...extra,
                mapId: ids.mapId,
                tags: [],
                problemIds: [],
                createdAt: ids.stamp,
                updatedAt: ids.stamp,
            });
        }

        let cycleObserved = false;
        harness.setOnNodesMutate((allNodes) => {
            if (hasCycle(allNodes)) cycleObserved = true;
        });

        let arrivals = 0;
        let releaseBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => {
            releaseBarrier = resolve;
        });
        harness.setBeforeMapsUpdateOne(async () => {
            arrivals += 1;
            if (arrivals === 2) {
                harness.setBeforeMapsUpdateOne(null);
                releaseBarrier();
            }
            await barrier;
        });

        const teacher = actor(7, false);
        const [move1, move2] = await Promise.allSettled([
            harness.model.moveNode({
                domainId: 'system',
                actor: teacher,
                mapId: ids.mapId,
                expectedMapUpdatedAt: ids.stamp,
                id: aId,
                newParentId: b1Id,
                targetIndex: 0,
                expectedUpdatedAt: ids.stamp,
                expectedParentUpdatedAt: ids.stamp,
            }),
            harness.model.moveNode({
                domainId: 'system',
                actor: teacher,
                mapId: ids.mapId,
                expectedMapUpdatedAt: ids.stamp,
                id: bId,
                newParentId: a1Id,
                targetIndex: 0,
                expectedUpdatedAt: ids.stamp,
                expectedParentUpdatedAt: ids.stamp,
            }),
        ]);

        expect(cycleObserved, 'a live cycle was transiently or permanently written').to.equal(false);
        expect(hasCycle(harness.nodes)).to.equal(false);
        expect([move1, move2].filter((r) => r.status === 'fulfilled')).to.have.lengthOf(1);
        expect([move1, move2].filter((r) => r.status === 'rejected')).to.have.lengthOf(1);
        const loser = ([move1, move2].find((r) => r.status === 'rejected') as PromiseRejectedResult).reason;
        expect(loser.name).to.equal('MindmapConflictError');
    });

    it('ARCH-082 Scenario C: deleteNode runs map.updatedAt CAS before deleteOne and rolls back map.updatedAt if deleteOne races', async () => {
        const teacher = actor(7, false);
        // Simulate a concurrent map update right before deleteNode's mapsColl.updateOne
        harness.setBeforeMapsUpdateOne(async () => {
            harness.setBeforeMapsUpdateOne(null);
            harness.maps[0].updatedAt = atSecond(50);
        });
        harness.opsLog.length = 0;
        let err: any = null;
        try {
            await harness.model.deleteNode({
                domainId: 'system',
                actor: teacher,
                mapId: ids.mapId,
                expectedMapUpdatedAt: ids.stamp,
                id: ids.childAId,
                expectedUpdatedAt: ids.stamp,
            });
        } catch (caught) {
            err = caught;
        }
        expect(err?.name).to.equal('MindmapConflictError');
        // deleteOne must NEVER have been attempted after map CAS failed
        expect(harness.opsLog.filter((op) => op.op === 'deleteOne')).to.have.lengthOf(0);
        expect(harness.nodes.some((n) => n._id.equals(ids.childAId))).to.equal(true);

        // Now test rollback when node.updatedAt changes between map CAS and deleteOne
        harness.maps[0].updatedAt = ids.stamp;
        harness.setBeforeNodesDeleteOne(async () => {
            harness.setBeforeNodesDeleteOne(null);
            harness.nodes.find((n) => n._id.equals(ids.childAId))!.updatedAt = atSecond(60);
        });
        let raceErr: any = null;
        try {
            await harness.model.deleteNode({
                domainId: 'system',
                actor: teacher,
                mapId: ids.mapId,
                expectedMapUpdatedAt: ids.stamp,
                id: ids.childAId,
                expectedUpdatedAt: ids.stamp,
            });
        } catch (caught) {
            raceErr = caught;
        }
        expect(raceErr?.name).to.equal('MindmapConflictError');
        expect(harness.maps[0].updatedAt.getTime()).to.equal(ids.stamp.getTime());
        expect(harness.nodes.some((n) => n._id.equals(ids.childAId))).to.equal(true);
    });

    it('ARCH-082 Scenario D: wraps createNode, moveNode, deleteNode, and tag-changing updateNode in session.withTransaction on replica sets (skipping tx for non-tag updateNode)', async () => {
        let txCount = 0;
        let endedCount = 0;
        const fakeSession = {
            id: 'tx-session',
            async withTransaction(fn: () => Promise<void>) {
                txCount += 1;
                await fn();
            },
            async endSession() {
                endedCount += 1;
            },
        };
        harness.setMockClient({
            topology: { description: { type: 'ReplicaSetWithPrimary' } },
            startSession: () => fakeSession,
        });

        const admin = actor(1, true);
        // 1) Non-tag updateNode must NOT open a transaction
        const updatedTopic = await harness.model.updateNode({
            domainId: 'system',
            actor: admin,
            mapId: ids.mapId,
            expectedMapUpdatedAt: ids.stamp,
            id: ids.childAId,
            expectedUpdatedAt: ids.stamp,
            patch: { topic: '单文档改名' },
        });
        expect(txCount).to.equal(0);

        // 2) Tag-changing updateNode MUST use transaction and pass { session }
        harness.opsLog.length = 0;
        const updatedTags = await harness.model.updateNode({
            domainId: 'system',
            actor: admin,
            mapId: ids.mapId,
            expectedMapUpdatedAt: harness.maps[0].updatedAt,
            id: ids.childAId,
            expectedUpdatedAt: updatedTopic.updatedAt,
            patch: { tags: ['图论进阶'] },
        });
        expect(txCount).to.equal(1);
        expect(endedCount).to.equal(1);
        expect(
            harness.opsLog.some((op) => op.coll === 'mindmap.maps' && op.op === 'updateOne' && (op.options as any)?.session === fakeSession),
        ).to.equal(true);
        expect(
            harness.opsLog.some((op) => op.coll === 'mindmap.nodes' && op.op === 'findOneAndUpdate' && (op.options as any)?.session === fakeSession),
        ).to.equal(true);

        // 3) createNode MUST use transaction
        const created = await harness.model.createNode({
            domainId: 'system',
            actor: admin,
            mapId: ids.mapId,
            expectedMapUpdatedAt: harness.maps[0].updatedAt,
            parentId: ids.childAId,
            expectedParentUpdatedAt: updatedTags.updatedAt,
            topic: '事务子节点',
        });
        expect(txCount).to.equal(2);
        expect(endedCount).to.equal(2);

        // 4) moveNode MUST use transaction
        const moved = await harness.model.moveNode({
            domainId: 'system',
            actor: admin,
            mapId: ids.mapId,
            expectedMapUpdatedAt: harness.maps[0].updatedAt,
            id: created._id,
            newParentId: ids.courseAId,
            targetIndex: 0,
            expectedUpdatedAt: created.updatedAt,
            expectedParentUpdatedAt: harness.nodes.find((n) => n._id.equals(ids.courseAId))!.updatedAt,
        });
        expect(txCount).to.equal(3);
        expect(endedCount).to.equal(3);

        // 5) deleteNode MUST use transaction
        await harness.model.deleteNode({
            domainId: 'system',
            actor: admin,
            mapId: ids.mapId,
            expectedMapUpdatedAt: harness.maps[0].updatedAt,
            id: moved._id,
            expectedUpdatedAt: moved.updatedAt,
        });
        expect(txCount).to.equal(4);
        expect(endedCount).to.equal(4);
    });
});

function planStages(plan: any): string {
    const stages: string[] = [];
    function walk(node: any) {
        if (!node || typeof node !== 'object') return;
        if (node.stage) stages.push(node.indexName ? `${node.stage}(${node.indexName})` : node.stage);
        if (node.inputStage) walk(node.inputStage);
        if (Array.isArray(node.inputStages)) node.inputStages.forEach(walk);
        if (node.queryPlan) walk(node.queryPlan);
    }
    walk(plan?.queryPlanner?.winningPlan);
    return stages.join(' <- ');
}

describe('PERF-174 MongoDB index & explain verification', () => {
    it('uses IXSCAN on trainingGlobalKnowledgeCourseNode for cross-domain course binding checks and IXSCAN(basic) for domain-scoped problemIds', async () => {
        let mongoServer: MongoMemoryServer | null = null;
        let mongodProc: ChildProcess | null = null;
        let mongodTmpDir: string | null = null;
        let client: MongoClient | null = null;
        try {
            const candidates = ['/opt/homebrew/bin/mongod', '/usr/local/bin/mongod', '/usr/bin/mongod'];
            const mongodBin = candidates.find((candidate) => fs.existsSync(candidate));
            let uri: string;
            if (!mongodBin) {
                mongoServer = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
                uri = mongoServer.getUri();
            } else {
                mongodTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-b8-mindmap-idx-'));
                const port = 28120 + Math.floor(Math.random() * 400);
                mongodProc = spawn(mongodBin, [
                    '--dbpath',
                    mongodTmpDir,
                    '--port',
                    String(port),
                    '--bind_ip',
                    '127.0.0.1',
                    '--quiet',
                    '--logpath',
                    path.join(mongodTmpDir, 'mongod.log'),
                ]);
                uri = `mongodb://127.0.0.1:${port}/b8_mindmap_idx`;
                let ready = false;
                for (let i = 0; i < 50; i += 1) {
                    const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 300 });
                    try {
                        await probe.connect();
                        await probe.db().command({ ping: 1 });
                        await probe.close();
                        ready = true;
                        break;
                    } catch {
                        await probe.close().catch(() => {});
                        await new Promise((r) => setTimeout(r, 150));
                    }
                }
                if (!ready) throw new Error('Failed to start local mongod');
            }

            client = new MongoClient(uri);
            await client.connect();
            const database: Db = client.db();

            const dbFacade = {
                collection: (name: string) => database.collection(name),
                clearIndexes: async (c: Collection<any>, names: string[]) => {
                    for (const name of names) {
                        try {
                            await c.dropIndex(name);
                        } catch {}
                    }
                },
                ensureIndexes: async (c: Collection<any>, ...specs: IndexDescription[]) => {
                    for (const spec of specs) {
                        const { key, ...opts } = spec;
                        await c.createIndex(key, opts);
                    }
                },
            };

            const docModPath = require.resolve('../../hydrooj/src/model/document.ts');
            const prevDocMod = require.cache[docModPath];
            const originalLoad = Module._load;
            const prevHydro = (globalThis as any).Hydro;
            (globalThis as any).Hydro = { model: {} };
            let docMod!: { apply: (ctx: any) => Promise<void> };
            try {
                delete require.cache[docModPath];
                Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                    if (parent?.filename === docModPath) {
                        if (request === '../service/db') return { default: dbFacade, __esModule: true };
                        if (request === '../service/bus') return { default: { on() {}, emit() {}, parallel: async () => [] }, __esModule: true };
                        if (request === './domain-lifecycle-boundary') return { settleDomainCleanupOperations: async () => undefined };
                        if (request === '../utils') return { buildProjection: (fields: string[]) => Object.fromEntries(fields.map((f) => [f, 1])) };
                        if (request === '../context') return {};
                    }
                    return originalLoad.call(this, request, parent, isMain);
                };
                docMod = require(docModPath);
            } finally {
                Module._load = originalLoad;
                if (prevDocMod) require.cache[docModPath] = prevDocMod;
                else delete require.cache[docModPath];
                if (prevHydro === undefined) delete (globalThis as any).Hydro;
                else (globalThis as any).Hydro = prevHydro;
            }

            await docMod.apply({ on() {}, db: dbFacade });

            const indexes = await database.collection('document').indexes();
            const globalCourseIdx = indexes.find((idx) => idx.name === 'trainingGlobalKnowledgeCourseNode');
            expect(globalCourseIdx).to.not.equal(undefined);
            expect(globalCourseIdx?.key).to.deep.equal({ docType: 1, knowledgeCourseNodeId: 1 });
            expect(globalCourseIdx?.partialFilterExpression).to.deep.equal({ docType: 40 });

            const targetCourseNodeId = new ObjectId();
            await database.collection('document').insertMany([
                ...Array.from({ length: 120 }, (_, i) => ({
                    domainId: i % 2 === 0 ? 'system' : 'class-a',
                    docType: TYPE_PROBLEM,
                    docId: i + 1,
                    title: `P${i + 1}`,
                })),
                ...Array.from({ length: 120 }, (_, i) => ({
                    domainId: i % 2 === 0 ? 'system' : 'class-a',
                    docType: TYPE_TRAINING,
                    docId: new ObjectId(),
                    kind: 'course',
                    knowledgeCourseNodeId: i === 5 ? targetCourseNodeId : new ObjectId(),
                })),
            ]);

            const bindingPlan = await database
                .collection('document')
                .find({ docType: TYPE_TRAINING, kind: 'course', knowledgeCourseNodeId: targetCourseNodeId })
                .limit(1)
                .explain('executionStats');
            const bindingStages = planStages(bindingPlan);
            expect(bindingStages, `expected IXSCAN(trainingGlobalKnowledgeCourseNode), got ${bindingStages}`).to.include(
                'IXSCAN(trainingGlobalKnowledgeCourseNode)',
            );
            expect(bindingStages).to.not.include('COLLSCAN');
            expect(bindingPlan.executionStats.totalDocsExamined).to.be.at.most(2);

            const pinnedPlan = await database
                .collection('document')
                .find({ domainId: 'system', docType: TYPE_PROBLEM, docId: { $in: [1, 3, 5] } })
                .project({ domainId: 1, docId: 1, archivedAt: 1 })
                .explain('executionStats');
            const pinnedStages = planStages(pinnedPlan);
            expect(pinnedStages, `expected IXSCAN(basic), got ${pinnedStages}`).to.include('IXSCAN(basic)');
            expect(pinnedStages).to.not.include('COLLSCAN');
            expect(pinnedPlan.executionStats.totalDocsExamined).to.be.at.most(3);
        } finally {
            if (client) await client.close().catch(() => {});
            if (mongodProc) {
                mongodProc.kill('SIGTERM');
                await new Promise((resolve) => mongodProc!.once('exit', resolve));
            }
            if (mongodTmpDir) fs.rmSync(mongodTmpDir, { recursive: true, force: true });
            if (mongoServer) await mongoServer.stop();
        }
    });
});
