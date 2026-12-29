import { createRequire } from 'node:module';
import type { ObjectId as MongoObjectId } from 'mongodb';
import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';

const Module = require('module');
const framework = require('../../../framework/framework');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb') as { ObjectId: typeof MongoObjectId };

const PRIV_EDIT_SYSTEM = 1;
const PRIV_MANAGE_PUBLIC_MINDMAP = 1 << 26;
const PERM_CREATE_COURSE = 1n << 78n;
const PERM_EDIT_COURSE = 1n << 79n;

let maps: any[] = [];
let nodes: any[] = [];
let documents: any[] = [];
let systemDocs: any[] = [];

function same(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function isOp(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof ObjectId) && !(value instanceof Date);
}

function matchesField(doc: Record<string, unknown>, key: string, expected: unknown): boolean {
    const actual = doc[key];
    if (!isOp(expected)) {
        if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some((item) => same(item, expected));
        return same(actual, expected);
    }
    if ('$exists' in expected && Boolean(expected.$exists) !== Object.hasOwn(doc, key)) return false;
    if ('$in' in expected && Array.isArray(expected.$in) && !expected.$in.some((item) => same(actual, item))) return false;
    if ('$nin' in expected && Array.isArray(expected.$nin) && expected.$nin.some((item) => same(actual, item))) return false;
    return true;
}

function matches(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    if (Array.isArray(filter.$or) && !filter.$or.some((part) => matches(doc, part as Record<string, unknown>))) return false;
    return Object.entries(filter).every(([key, value]) => key === '$or' || matchesField(doc, key, value));
}

function compareValues(left: unknown, right: unknown): number {
    if (left instanceof ObjectId && right instanceof ObjectId) return left.toHexString().localeCompare(right.toHexString());
    if (left instanceof Date && right instanceof Date) return left.getTime() - right.getTime();
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    if (typeof left === 'string' && typeof right === 'string') return left.localeCompare(right);
    return 0;
}

function makeColl(read: () => any[]) {
    return {
        find(filter: Record<string, unknown> = {}) {
            let rows = read().filter((item) => matches(item, filter));
            const chain = {
                sort(spec: Record<string, number>) {
                    rows = rows.slice().sort((a, b) => {
                        for (const [k, dir] of Object.entries(spec)) {
                            const cmp = compareValues(a[k], b[k]);
                            if (cmp !== 0) return cmp * dir;
                        }
                        return 0;
                    });
                    return chain;
                },
                project() { return chain; },
                async toArray() { return rows.slice(); },
            };
            return chain;
        },
        async findOne(filter: Record<string, unknown> = {}) {
            return read().find((item) => matches(item, filter)) ?? null;
        },
        async createIndex() { return 'idx'; },
    };
}

const systemColl = {
    async findOne(filter: Record<string, unknown> = {}) {
        return systemDocs.find((item) => matches(item, filter)) ?? null;
    },
    async updateOne(filter: Record<string, unknown>, update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown> }, options?: { upsert?: boolean }) {
        const existing = systemDocs.find((item) => matches(item, filter));
        if (existing) {
            if (update.$set) Object.assign(existing, update.$set);
            return { matchedCount: 1 };
        }
        if (options?.upsert) {
            systemDocs.push({ ...filter, ...(update.$setOnInsert || {}), ...(update.$set || {}) });
            return { matchedCount: 0, upsertedCount: 1 };
        }
        return { matchedCount: 0 };
    },
};

const dbStub = {
    collection(name: string) {
        if (name === 'mindmap.maps') return makeColl(() => maps);
        if (name === 'mindmap.nodes') return makeColl(() => nodes);
        if (name === 'document') return makeColl(() => documents);
        if (name === 'system') return systemColl;
        throw new Error(`unexpected collection ${name}`);
    },
};

const hydroStub = {
    ...framework,
    ObjectId,
    PRIV: { PRIV_EDIT_SYSTEM, PRIV_MANAGE_PUBLIC_MINDMAP },
    PERM: { PERM_CREATE_COURSE, PERM_EDIT_COURSE, PERM_CREATE_PROBLEM: 1n << 4n, PERM_VIEW_PROBLEM_BANK: 1n << 74n },
    db: dbStub,
    ProblemModel: {},
};

const originalLoad = Module._load;
const paths = [
    require.resolve('../src/error.ts'),
    require.resolve('../src/access.ts'),
    require.resolve('../src/db.ts'),
    require.resolve('../src/problem-scope.ts'),
    require.resolve('../src/teach-sources.ts'),
];
for (const file of paths) delete require.cache[file];
let mindmapDb!: typeof import('../src/db');
let teachSources!: typeof import('../src/teach-sources');
try {
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename?.includes('/packages/krypton-mindmap/')) {
            if (request === 'hydrooj') return hydroStub;
            if (request === '@hydrooj/utils') return { Logger: class Logger { info() {} warn() {} error() {} } };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    mindmapDb = require(paths[2]);
    teachSources = require(paths[4]);
} finally {
    Module._load = originalLoad;
}

const now = new Date('2026-12-29T00:00:00.000Z');

function seedDualTrack() {
    const pubId = new ObjectId();
    const pubRoot = new ObjectId();
    const pubChild = new ObjectId();
    const teachersOnlyId = new ObjectId();
    const teachersOnlyRoot = new ObjectId();
    const draftId = new ObjectId();
    const draftRoot = new ObjectId();
    const myMapId = new ObjectId();
    const myRoot = new ObjectId();
    const myChild = new ObjectId();
    const otherTeacherMapId = new ObjectId();
    const otherTeacherRoot = new ObjectId();

    maps = [
        { _id: pubId, kind: 'public', title: '算法基础', rootNodeId: pubRoot, layoutDirection: 'RIGHT', order: 10, publicVisibility: 'public', ownerUid: 1001, createdAt: now, updatedAt: now },
        { _id: teachersOnlyId, kind: 'public', title: '校内命题库', rootNodeId: teachersOnlyRoot, layoutDirection: 'RIGHT', order: 20, publicVisibility: 'teachers_only', ownerUid: null, createdAt: now, updatedAt: now },
        { _id: draftId, kind: 'public', title: '草稿导图', rootNodeId: draftRoot, layoutDirection: 'RIGHT', order: 30, publicVisibility: 'draft', ownerUid: null, createdAt: now, updatedAt: now },
        { _id: myMapId, kind: 'teacher', domainId: 'system', ownerUid: 7, title: '我的C++课导图', rootNodeId: myRoot, layoutDirection: 'RIGHT', order: 0, sourcePublicMapId: pubId, sourcePublicMapSyncedAt: now, createdAt: now, updatedAt: now },
        { _id: otherTeacherMapId, kind: 'teacher', domainId: 'system', ownerUid: 8, title: '他人私图', rootNodeId: otherTeacherRoot, layoutDirection: 'RIGHT', order: 0, sourcePublicMapId: null, sourcePublicMapSyncedAt: null, createdAt: now, updatedAt: now },
    ];
    nodes = [
        { _id: pubRoot, mapId: pubId, parentId: null, topic: '算法基础', tags: [], order: 0, createdAt: now, updatedAt: now },
        { _id: pubChild, mapId: pubId, parentId: pubRoot, topic: '二分', tags: ['二分'], order: 10, createdAt: now, updatedAt: now },
        { _id: teachersOnlyRoot, mapId: teachersOnlyId, parentId: null, topic: '校内命题库', tags: [], order: 0, createdAt: now, updatedAt: now },
        { _id: draftRoot, mapId: draftId, parentId: null, topic: '草稿导图', tags: [], order: 0, createdAt: now, updatedAt: now },
        { _id: myRoot, mapId: myMapId, parentId: null, topic: '我的C++课导图', tags: [], sourcePublicNodeId: pubRoot, problemDocIds: [1], order: 0, createdAt: now, updatedAt: now },
        { _id: myChild, mapId: myMapId, parentId: myRoot, topic: '二分练习', tags: [], sourcePublicNodeId: pubChild, problemDocIds: [20, 5], order: 10, createdAt: now, updatedAt: now },
        { _id: otherTeacherRoot, mapId: otherTeacherMapId, parentId: null, topic: '他人私图', tags: [], sourcePublicNodeId: null, problemDocIds: [99], order: 0, createdAt: now, updatedAt: now },
    ];
    documents = [];
    systemDocs = [{ _id: mindmapDb.MINDMAP_V3_MARKER_ID, value: { schemaVersion: 3 } }];
    mindmapDb.resetMindmapSchemaCheckCache();
    return { pubId, pubChild, teachersOnlyId, draftId, myMapId, myChild, otherTeacherMapId };
}

beforeEach(() => {
    seedDualTrack();
});

describe('dual-track teach knowledge sources ({ publicMaps, myMaps })', () => {
    const teacher7 = {
        _id: 7,
        hasPriv: () => false,
        hasPerm: (...perms: bigint[]) => perms.includes(PERM_CREATE_COURSE),
    };
    const student = {
        _id: 42,
        hasPriv: () => false,
        hasPerm: () => false,
    };

    it('returns published publicMaps and domain-scoped owner myMaps, excluding draft and other teachers maps', async () => {
        const ids = seedDualTrack();
        const result = await teachSources.listTeachKnowledgeSources({ domainId: 'system', actor: teacher7 });
        expect(result.publicMaps.map((m) => m.mapId)).to.deep.equal([ids.pubId.toHexString(), ids.teachersOnlyId.toHexString()]);
        expect(result.publicMaps[0].ownerUid).to.equal(1001);
        expect(result.publicMaps[0].nodes).to.deep.equal([
            { id: ids.pubChild.toHexString(), parentId: null, title: '二分', order: 10, tags: ['二分'], problemDocIds: [] },
        ]);

        // myMaps contains ONLY teacher 7's maps in 'system', preserving custom problemDocIds order [20, 5]
        expect(result.myMaps.map((m) => m.mapId)).to.deep.equal([ids.myMapId.toHexString()]);
        expect(result.myMaps[0].rootProblemDocIds).to.deep.equal([1]);
        expect(result.myMaps[0].nodes[0].problemDocIds).to.deep.equal([20, 5]);
        expect(result.myMaps[0].nodes[0].tags).to.deep.equal([]);

        // Different domain returns no myMaps from 'system'
        const otherDomain = await teachSources.listTeachKnowledgeSources({ domainId: 'class-2', actor: teacher7 });
        expect(otherDomain.myMaps).to.deep.equal([]);
        expect(otherDomain.publicMaps).to.have.lengthOf(2);

        // Student sees only 'public' visibility publicMaps and empty myMaps
        const studentRes = await teachSources.listTeachKnowledgeSources({ domainId: 'system', actor: student });
        expect(studentRes.publicMaps.map((m) => m.mapId)).to.deep.equal([ids.pubId.toHexString()]);
        expect(studentRes.myMaps).to.deep.equal([]);
    });

    it('loads bound course source for both public and colleague teacher maps via getMindmapSourceForCourse', async () => {
        const ids = seedDualTrack();
        // Unbound colleague teacher map denied for teacher7
        expect(await teachSources.getMindmapSourceForCourse({ domainId: 'system', mapId: ids.otherTeacherMapId, actor: teacher7 })).to.equal(null);
        // Once a course managed by teacher7 binds otherTeacherMapId, teacher7 can read it
        documents.push({ domainId: 'system', docType: 40, kind: 'course', docId: new ObjectId(), owner: 8, maintainer: [7], mindmapId: ids.otherTeacherMapId });
        const bound = await teachSources.getMindmapSourceForCourse({ domainId: 'system', mapId: ids.otherTeacherMapId, actor: teacher7 });
        expect(bound?.kind).to.equal('teacher');
        expect(bound?.mapId).to.equal(ids.otherTeacherMapId.toHexString());
    });

    it('fails closed with HTTP 503 MindmapMigrationRequiredError when legacy map exists or v3 marker is missing', async () => {
        maps.push({ _id: new ObjectId(), title: '旧单树', rootNodeId: new ObjectId(), visibility: 'public', layoutDirection: 'RIGHT', createdAt: now, updatedAt: now });
        let caught: any;
        try {
            await teachSources.listTeachKnowledgeSources({ domainId: 'system', actor: teacher7 });
        } catch (err) {
            caught = err;
        }
        expect(caught?.name).to.equal('MindmapMigrationRequiredError');
        expect(caught?.code).to.equal(503);

        // Half-migrated DB (v3 docs present, system marker missing) also fails closed with 503
        seedDualTrack();
        systemDocs = [];
        caught = null;
        try {
            await teachSources.listTeachKnowledgeSources({ domainId: 'system', actor: teacher7 });
        } catch (err) {
            caught = err;
        }
        expect(caught?.name).to.equal('MindmapMigrationRequiredError');
        expect(caught?.code).to.equal(503);
    });
});
