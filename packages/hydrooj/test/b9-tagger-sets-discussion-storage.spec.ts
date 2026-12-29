import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createRequire, type Module as NodeModule } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDraftConfig, PERM, PRIV, SET_DEFAULT_PERMISSIONS, SET_EXPERIENCE_DEFAULTS } from '@hydrooj/common';
import { CreateError, localizeError, localizedErrorText, UserFacingError } from '@hydrooj/framework';
import { expect } from 'chai';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ContestNotFoundError, ManagedProblemMetadataConflictError, PermissionError, ProblemTagConflictError, ValidationError } from '../src/error';
import type { Tdoc } from '../src/interface';
import {
    withStudentDirectory,
    type StudentDirectory,
    type StudentDirectoryGroup,
    type StudentDirectoryStudent,
} from '../src/service/student-directory';
import { installSourceTemplateFixture } from './helpers/source-template-fixture';
import { publishedConfig, roundStore } from './helpers/student-set-rounds';

const hydroGlobal = globalThis as unknown as {
    Hydro?: { model?: Record<string, unknown>; module?: Record<string, unknown>; ui?: Record<string, unknown> };
};
hydroGlobal.Hydro ||= {};
hydroGlobal.Hydro.model ||= {};
hydroGlobal.Hydro.module ||= { hash: {} };
hydroGlobal.Hydro.ui ||= {};

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const Module = requireFromTest('module') as {
    _load: (request: string, parent: NodeModule | undefined, isMain: boolean) => unknown;
    _cache: Record<string, NodeModule | undefined>;
};

interface MindmapModelSurface {
    listPublicMindmaps(options?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
    getPublicMindmapSnapshot(
        id: ObjectId | string,
        options?: { actor?: { _id: number; hasPriv: (...privs: number[]) => boolean; hasPerm?: (...perms: bigint[]) => boolean } | null; internalUnfiltered?: boolean },
    ): Promise<{ config: Record<string, unknown>; nodes: Array<Record<string, unknown>> } | null>;
    listPublishedPublicNodeOptions(options?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
    materializeKnowledgeMindmapTags(nodeIdsInput: unknown, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
    hasPublishedPublicMindmapNode(knowledgeNodeIds: unknown): Promise<boolean>;
}

function loadIsolated<T>(
    relativePath: string,
    intercept: (request: string, parent: NodeModule | undefined) => unknown,
    extraClearPaths: string[] = [],
): T {
    const resolved = requireFromTest.resolve(relativePath);
    const allPaths = [resolved, ...extraClearPaths.map((p) => requireFromTest.resolve(p))];
    const saved = new Map<string, { mod: NodeModule | undefined; req: NodeModule | undefined }>();
    for (const file of allPaths) {
        saved.set(file, { mod: Module._cache[file], req: requireFromTest.cache[file] });
        delete Module._cache[file];
        delete requireFromTest.cache[file];
    }
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
        const replacement = intercept(request, parent);
        if (replacement !== undefined) return replacement;
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return requireFromTest(resolved) as T;
    } finally {
        Module._load = originalLoad;
        for (const [file, prev] of saved) {
            if (prev.mod) Module._cache[file] = prev.mod;
            else delete Module._cache[file];
            if (prev.req) requireFromTest.cache[file] = prev.req;
            else delete requireFromTest.cache[file];
        }
    }
}

function makeCourseActor(uid: number, isAdmin: boolean) {
    return {
        _id: uid,
        uname: `user-${uid}`,
        hasPriv: (...privs: number[]) => isAdmin && privs.includes(PRIV.PRIV_EDIT_SYSTEM),
        hasPerm: (...perms: bigint[]) => perms.some((perm) => perm === PERM.PERM_CREATE_PROBLEM || perm === PERM.PERM_EDIT_PROBLEM),
        own: () => isAdmin,
    };
}

async function captureError(work: () => Promise<unknown>): Promise<unknown> {
    try {
        await work();
        return null;
    } catch (error) {
        return error;
    }
}

function emptyAsyncIterable<T>(): AsyncIterable<T> {
    return {
        [Symbol.asyncIterator]() {
            return {
                next: async () => ({ value: undefined as unknown as T, done: true }),
            };
        },
    };
}

function arrayAsyncIterable<T>(rows: readonly T[]): AsyncIterable<T> {
    let idx = 0;
    return {
        [Symbol.asyncIterator]() {
            return {
                next: async () => {
                    if (idx >= rows.length) return { value: undefined as unknown as T, done: true };
                    const value = rows[idx];
                    idx += 1;
                    return { value, done: false };
                },
            };
        },
    };
}

describe('PERF-116: batched countBoundStudentsByGroupSets in userbind and TeachCoursesHandler', () => {
    it('executes 1 projected unsorted students query and deduplicates multi-group students per course', async () => {
        const findCalls: Array<{ filter: unknown; options: unknown; sorted: boolean }> = [];
        const g1 = new ObjectId();
        const g2 = new ObjectId();
        const g3 = new ObjectId();
        const s1 = new ObjectId();
        const s2 = new ObjectId();
        const s3 = new ObjectId();
        const stored = [
            { _id: s1, domainId: 'system', groupIds: [g1, g2], boundUserId: 10 },
            { _id: s2, domainId: 'system', groupIds: [g2, g3], boundUserId: 11 },
            { _id: s3, domainId: 'system', groupIds: [g3], boundUserId: 12 },
        ];

        const model = loadIsolated<{
            countBoundStudentsByGroupSets: (domainId: string, groupSets: ReadonlyArray<readonly ObjectId[]>) => Promise<number[]>;
            userBindModel: { countBoundStudentsByGroupSets?: unknown };
        }>('../../krypton-userbind/src/model.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/krypton-userbind/src/model.ts')) return undefined;
            if (request === 'hydrooj') {
                return { localizedErrorText, db: { collection: () => ({}) }, ObjectId, UserModel: { coll: {} }, ValidationError };
            }
            if (request === './db') {
                return {
                    schoolsColl: {},
                    userGroupsColl: {},
                    bindTokensColl: {},
                    ensureIndexes: async () => undefined,
                    studentsColl: {
                        find(filter: unknown, options: unknown) {
                            const call = { filter, options, sorted: false };
                            findCalls.push(call);
                            return {
                                sort() {
                                    call.sorted = true;
                                    return this;
                                },
                                toArray: async () => stored.map((row) => ({ _id: row._id, groupIds: row.groupIds })),
                            };
                        },
                    },
                };
            }
            if (request === './classsignin/scheduler') return { enqueueGroupPush: () => undefined };
            if (request === './classsignin/store') {
                return {
                    getClassSigninConfig: () => ({ mode: 'disabled', pushEnabled: false }),
                    isSchoolSynced: async () => false,
                    recordGroupDeletionTombstone: async () => undefined,
                };
            }
            if (request === './group-export') return { createGroupFromBoundUsersWithDependencies: async () => ({}) };
            if (request === './student-filter') {
                return { buildStudentsMongoFilter: () => ({}), escapeRegexLiteral: (s: string) => s, listStudentsFromCollection: async () => [] };
            }
            if (request === './student-writes') return { withStudentWrites: async (_ids: unknown, fn: () => Promise<unknown>) => fn() };
            if (request === './exam-roster-source') return { loadExamRosterUserbindSnapshotWithDependencies: async () => ({}) };
            return undefined;
        });

        expect(model.userBindModel.countBoundStudentsByGroupSets).to.equal(model.countBoundStudentsByGroupSets);
        expect(await model.countBoundStudentsByGroupSets('system', [])).to.deep.equal([]);
        expect(await model.countBoundStudentsByGroupSets('system', [[], []])).to.deep.equal([0, 0]);
        expect(findCalls).to.have.length(0);

        const counts = await model.countBoundStudentsByGroupSets('system', [[g1, g2], [g3], [], [g1, g3]]);
        expect(counts).to.deep.equal([2, 2, 0, 3]);
        expect(findCalls).to.have.length(1);
        expect(findCalls[0].sorted).to.equal(false);
        expect(findCalls[0].options).to.deep.equal({ projection: { _id: 1, groupIds: 1 } });
        const filter = findCalls[0].filter as { domainId: string; boundUserId: { $gt: number }; groupIds: { $in: ObjectId[] } };
        expect(filter.domainId).to.equal('system');
        expect(filter.boundUserId).to.deep.equal({ $gt: 1 });
        expect(filter.groupIds.$in.map((id) => id.toHexString())).to.have.members([g1.toHexString(), g2.toHexString(), g3.toHexString()]);
    });

    it('TeachCoursesHandler.get with 200 courses issues 1 batched countBoundStudentsByGroupSets call and 0 findBoundStudentsByGroupIds calls', async () => {
        const groups: StudentDirectoryGroup[] = Array.from({ length: 10 }, (_, idx) => ({
            _id: new ObjectId(),
            domainId: 'system',
            schoolId: new ObjectId(),
            name: `班级-${idx}`,
        }));
        const courses = Array.from({ length: 200 }, (_, idx) => ({
            _id: new ObjectId(),
            docId: new ObjectId(),
            domainId: 'system',
            kind: 'course',
            title: `课程-${idx}`,
            owner: 1,
            maintainer: [],
            dag: [],
            courseGroupIds: idx % 5 === 0 ? [] : [groups[idx % 10]._id, groups[(idx + 1) % 10]._id],
        }));

        let batchedCalls = 0;
        let findBoundCalls = 0;

        class FakeHandler {
            domain = { _id: 'system' };

            user = {
                _id: 1,
                hasPerm: (...perms: bigint[]) => perms.some((p) => p === PERM.PERM_EDIT_COURSE || p === PERM.PERM_CREATE_COURSE),
                hasPriv: (...privs: number[]) => privs.includes(PRIV.PRIV_USER_PROFILE) || privs.includes(PRIV.PRIV_EDIT_SYSTEM),
            };

            response: { template?: string; body?: any } = {};

            checkPriv() {}
        }

        const mod = loadIsolated<typeof import('../src/handler/teach-courses')>('../src/handler/teach-courses.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/handler/teach-courses.ts')) return undefined;
            if (request === '../service/server') return { Handler: FakeHandler };
            if (request === '../model/training') {
                return {
                    count: async () => courses.length,
                    getMulti: () => ({
                        sort() { return this; },
                        limit() { return this; },
                        toArray: async () => courses,
                    }),
                };
            }
            return undefined;
        });

        let RouteCls!: new () => FakeHandler & { get: (raw: unknown) => Promise<void> };
        await mod.apply({
            Route(_name, _path, Cls) {
                RouteCls = Cls as unknown as typeof RouteCls;
            },
        });

        const directory: StudentDirectory & {
            countBoundStudentsByGroupSets: (domainId: string, sets: ReadonlyArray<readonly ObjectId[]>) => Promise<number[]>;
        } = {
            listSchools: async () => [],
            getSchool: async () => null,
            listUserGroups: async () => groups,
            findStudentByUserId: async () => null,
            findStudentsByUserIds: async () => ({}),
            searchBoundStudents: async () => [],
            countBoundStudentsByGroupSets: async (_domainId, sets) => {
                batchedCalls += 1;
                return sets.map((set) => set.length * 15);
            },
            findBoundStudentsByGroupIds: async (): Promise<StudentDirectoryStudent[]> => {
                findBoundCalls += 1;
                return [];
            },
            findStudentsByGroupIds: async () => [],
            loadExamRosterUserbindSnapshot: async () => { throw new Error('unused'); },
            lookupStudent: async () => ({ found: false, eligibleContestIds: [] }),
        };

        await withStudentDirectory(directory, async () => {
            const handler = new RouteCls();
            await handler.get({ scope: 'all' });
            expect(batchedCalls).to.equal(1);
            expect(findBoundCalls).to.equal(0);
            expect(handler.response.body.rows).to.have.length(200);
            expect(handler.response.body.rows[0].boundStudentCount).to.equal(null);
            expect(handler.response.body.rows[1].boundStudentCount).to.equal(30);
        });
    });
});

describe('ARCH-041 + PERF-114 + PERF-115: canonical mindmap reads, batched tagger apply, and streaming/paginated audit', () => {
    function buildMindmapFixture() {
        const now = new Date('2026-10-01T00:00:00.000Z');
        const mapId = new ObjectId('650000000000000000000001');
        const rootId = new ObjectId('650000000000000000000010');
        const pubNodeId = new ObjectId('650000000000000000000012');
        const teachersOnlyMapId = new ObjectId('650000000000000000000002');
        const teachersOnlyRootId = new ObjectId('650000000000000000000013');
        const teachersOnlyNodeId = new ObjectId('650000000000000000000014');
        const draftMapId = new ObjectId('650000000000000000000003');
        const draftRootId = new ObjectId('650000000000000000000015');
        const draftNodeId = new ObjectId('650000000000000000000016');

        const maps: Array<Record<string, any>> = [
            {
                _id: mapId,
                kind: 'public',
                publicVisibility: 'public',
                title: '算法',
                rootNodeId: rootId,
                layoutDirection: 'RIGHT',
                order: 0,
                ownerUid: null,
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: teachersOnlyMapId,
                kind: 'public',
                publicVisibility: 'teachers_only',
                title: '校内教研专题',
                rootNodeId: teachersOnlyRootId,
                layoutDirection: 'RIGHT',
                order: 1,
                ownerUid: null,
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: draftMapId,
                kind: 'public',
                publicVisibility: 'draft',
                title: '草稿竞赛专题',
                rootNodeId: draftRootId,
                layoutDirection: 'RIGHT',
                order: 2,
                ownerUid: null,
                createdAt: now,
                updatedAt: now,
            },
        ];
        const nodes: Array<Record<string, any>> = [
            { _id: rootId, mapId, parentId: null, topic: '算法', tags: ['算法'], order: 0, createdAt: now, updatedAt: now },
            { _id: pubNodeId, mapId, parentId: rootId, topic: '二分', tags: ['二分'], order: 1, createdAt: now, updatedAt: now },
            { _id: teachersOnlyRootId, mapId: teachersOnlyMapId, parentId: null, topic: '校内教研专题', tags: ['校内教研'], order: 0, createdAt: now, updatedAt: now },
            { _id: teachersOnlyNodeId, mapId: teachersOnlyMapId, parentId: teachersOnlyRootId, topic: '教研子项', tags: ['教研子项'], order: 1, createdAt: now, updatedAt: now },
            { _id: draftRootId, mapId: draftMapId, parentId: null, topic: '草稿竞赛专题', tags: ['机密专题'], order: 0, createdAt: now, updatedAt: now },
            { _id: draftNodeId, mapId: draftMapId, parentId: draftRootId, topic: '草稿子知识点', tags: ['机密子项'], order: 1, createdAt: now, updatedAt: now },
        ];
        return { now, mapId, rootId, pubNodeId, teachersOnlyMapId, teachersOnlyRootId, teachersOnlyNodeId, draftMapId, draftRootId, draftNodeId, maps, nodes };
    }

    function sameMongoVal(left: unknown, right: unknown): boolean {
        if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
        if (left instanceof ObjectId && typeof right === 'string') return left.toHexString() === right;
        if (typeof left === 'string' && right instanceof ObjectId) return left === right.toHexString();
        return left === right;
    }

    function matchDocFilter(doc: Record<string, any>, filter: Record<string, any> = {}): boolean {
        for (const [key, expected] of Object.entries(filter)) {
            if (key === '$or' && Array.isArray(expected)) {
                if (!expected.some((clause) => matchDocFilter(doc, clause))) return false;
                continue;
            }
            if (key === '$and' && Array.isArray(expected)) {
                if (!expected.every((clause) => matchDocFilter(doc, clause))) return false;
                continue;
            }
            const actual = doc[key];
            if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
                if ('$exists' in expected && Boolean(expected.$exists) !== (actual !== undefined)) return false;
                if ('$in' in expected && Array.isArray(expected.$in) && !expected.$in.some((item: unknown) => sameMongoVal(actual, item))) return false;
                if ('$nin' in expected && Array.isArray(expected.$nin) && expected.$nin.some((item: unknown) => sameMongoVal(actual, item))) return false;
                continue;
            }
            if (!sameMongoVal(actual, expected)) return false;
        }
        return true;
    }

    function createMindmapModelHarness(fixture: ReturnType<typeof buildMindmapFixture>) {
        let nodeFindCalls = 0;
        let mapFindCalls = 0;

        const makeMockCollection = (rows: () => Array<Record<string, any>>, onFind: () => void) => ({
            find(filter: Record<string, any> = {}) {
                onFind();
                let limit = Number.POSITIVE_INFINITY;
                let sortSpec: Record<string, 1 | -1> | null = null;
                const chain = {
                    sort(spec: Record<string, 1 | -1>) {
                        sortSpec = spec;
                        return chain;
                    },
                    limit(n: number) {
                        limit = n;
                        return chain;
                    },
                    project() {
                        return chain;
                    },
                    toArray: async () => {
                        const matched = rows().filter((row) => matchDocFilter(row, filter));
                        if (sortSpec) {
                            const entries = Object.entries(sortSpec);
                            matched.sort((a, b) => {
                                for (const [k, dir] of entries) {
                                    const av = a[k];
                                    const bv = b[k];
                                    if (sameMongoVal(av, bv)) continue;
                                    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
                                    return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
                                }
                                return 0;
                            });
                        }
                        return matched.slice(0, limit).map((row) => ({
                            ...row,
                            ...(Array.isArray(row.tags) ? { tags: [...row.tags] } : {}),
                        }));
                    },
                };
                return chain;
            },
            findOne: async (filter: Record<string, any> = {}) => {
                const found = rows().find((row) => matchDocFilter(row, filter));
                return found ? { ...found, ...(Array.isArray(found.tags) ? { tags: [...found.tags] } : {}) } : null;
            },
            countDocuments: async (filter: Record<string, any> = {}) => rows().filter((row) => matchDocFilter(row, filter)).length,
        });

        const dbStub = {
            collection(name: string) {
                if (name === 'mindmap.maps') return makeMockCollection(() => fixture.maps, () => { mapFindCalls += 1; });
                if (name === 'mindmap.nodes') return makeMockCollection(() => fixture.nodes, () => { nodeFindCalls += 1; });
                return { find: () => ({ toArray: async () => [] }), findOne: async () => null };
            },
        };

        const hydroojStub = {
            CreateError,
            UserFacingError,
            localizeError,
            localizedErrorText,
            NotFoundError: class NotFoundError extends Error {},
            PrivilegeError: class PrivilegeError extends Error {},
            PermissionError,
            PERM,
            PRIV,
            ObjectId,
            db: dbStub,
        };

        const mindmapModel = loadIsolated<MindmapModelSurface>(
            '../../krypton-mindmap/src/model.ts',
            (request, parent) => {
                if (parent?.filename?.includes('/packages/krypton-mindmap/') && request === 'hydrooj') return hydroojStub;
                if (parent?.filename?.includes('/packages/krypton-mindmap/') && request === '@hydrooj/utils') {
                    return { Logger: class { info() {} warn() {} error() {} } };
                }
                return undefined;
            },
            ['../../krypton-mindmap/src/db.ts', '../../krypton-mindmap/src/access.ts', '../../krypton-mindmap/src/error.ts'],
        );

        const service = {
            listPublicMindmaps: mindmapModel.listPublicMindmaps,
            getPublicMindmapSnapshot: mindmapModel.getPublicMindmapSnapshot,
            listPublishedPublicNodeOptions: mindmapModel.listPublishedPublicNodeOptions,
            materializeKnowledgeMindmapTags: mindmapModel.materializeKnowledgeMindmapTags,
            hasPublishedPublicMindmapNode: mindmapModel.hasPublishedPublicMindmapNode,
        };

        return {
            service,
            get nodeFindCalls() { return nodeFindCalls; },
            get mapFindCalls() { return mapFindCalls; },
        };
    }

    const dummyDocumentStub = {
        TYPE_PROBLEM: 10,
        TYPE_TRAINING: 40,
        coll: {
            aggregate: () => ({ toArray: async () => [] }),
            find: () => ({ sort() { return this; }, toArray: async () => [] }),
            findOne: async () => null,
            distinct: async () => [],
            createIndex: async () => 'idx',
            listIndexes: () => ({ toArray: async () => [] }),
        },
    };

    it('ARCH-041: enforces v3 publicVisibility matrix on tagger/authoring reads and fails closed on unmigrated/legacy mindmap data', async () => {
        const fixture = buildMindmapFixture();
        const harness = createMindmapModelHarness(fixture);
        const previousMindmap = hydroGlobal.Hydro!.model!.mindmap;
        hydroGlobal.Hydro!.model!.mindmap = harness.service;

        let rawMindmapDbTouched = false;
        let currentActor = makeCourseActor(42, false);

        const authoringMod = loadIsolated<typeof import('../src/model/managed-problem-authoring')>(
            '../src/model/managed-problem-authoring.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/managed-problem-authoring.ts')) return undefined;
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection(name: string) {
                                if (name.startsWith('mindmap.')) rawMindmapDbTouched = true;
                                return { createIndex: async () => 'idx' };
                            },
                        },
                    };
                }
                if (request === './document') return dummyDocumentStub;
                if (request === './problem-source-template') {
                    return {
                        listManagedSourceTemplates: async () => [],
                        getManagedSourceTemplate: async () => null,
                    };
                }
                return undefined;
            },
        );

        const noopDecorator = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const taggerMod = loadIsolated<typeof import('../src/handler/tagger')>('../src/handler/tagger.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/handler/tagger.ts')) return undefined;
            if (request === 'hydrooj') {
                return {
                    db: {
                        collection(name: string) {
                            if (name.startsWith('mindmap.')) rawMindmapDbTouched = true;
                            throw new Error(`unexpected direct collection access: ${name}`);
                        },
                    },
                    Handler: class {},
                    OplogModel: { log: async () => undefined },
                    param: noopDecorator,
                    PERM,
                    PermissionError,
                    Types: { Any: () => ({}), String: () => ({}), UnsignedInt: () => ({}), PositiveInt: () => ({}) },
                };
            }
            if (request === '../lib/auth-token') {
                return {
                    requireAuthToken: async (h: any) => {
                        h.user = currentActor;
                        return { doc: { uid: currentActor._id, domainId: 'system' } };
                    },
                };
            }
            if (request === '../model/document') return dummyDocumentStub;
            if (request === '../model/managed-problem-authoring') return authoringMod;
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        refreshProblemAcl: async (u: any, d: string) => {
                            u._problemAclDomainId = d;
                            u._problemAclLoaded = true;
                        },
                        assertProblemAclDomain: () => undefined,
                        canBrowseProblemBank: () => true,
                        buildProblemBankScope: () => ({}),
                    },
                };
            }
            if (request === '../model/system') return { __esModule: true, default: { get: () => 'system' } };
            return undefined;
        });

        const routes: Record<string, new () => any> = {};
        await taggerMod.apply({ Route: (name: string, _path: string, Cls: any) => { routes[name] = Cls; } } as any);
        const MindmapHandlerCls = routes.tagger_mindmap;

        try {
            // Non-manager tagger token sees public map, NOT teachers_only or draft (TaggerMindmapHandler scopes actor to {_id, hasPriv})
            const nonManagerHandler = new MindmapHandlerCls();
            nonManagerHandler.response = { status: 200, body: {} };
            await nonManagerHandler.prepare();
            await nonManagerHandler.get({}, fixture.mapId.toHexString());
            expect(rawMindmapDbTouched).to.equal(false);
            expect(nonManagerHandler.response.body.nodes.map((n: { id: string }) => n.id)).to.include(fixture.pubNodeId.toHexString());

            nonManagerHandler.response = { status: 200, body: {} };
            await nonManagerHandler.get({}, fixture.teachersOnlyMapId.toHexString());
            expect(nonManagerHandler.response.status).to.equal(404);

            nonManagerHandler.response = { status: 200, body: {} };
            await nonManagerHandler.get({}, fixture.draftMapId.toHexString());
            expect(nonManagerHandler.response.status).to.equal(404);

            // Admin sees teachers_only and draft maps too
            currentActor = makeCourseActor(1, true);
            const adminHandler = new MindmapHandlerCls();
            adminHandler.response = { status: 200, body: {} };
            await adminHandler.prepare();
            await adminHandler.get({}, fixture.teachersOnlyMapId.toHexString());
            expect(adminHandler.response.status).to.equal(200);
            expect(adminHandler.response.body.nodes.map((n: { id: string }) => n.id)).to.include(fixture.teachersOnlyNodeId.toHexString());

            adminHandler.response = { status: 200, body: {} };
            await adminHandler.get({}, fixture.draftMapId.toHexString());
            expect(adminHandler.response.status).to.equal(200);
            expect(adminHandler.response.body.nodes.map((n: { id: string }) => n.id)).to.include(fixture.draftNodeId.toHexString());

            // listKnowledgeMindmapOptions visibility gating
            const teacherActor = makeCourseActor(42, false);
            const publishedOptions = await authoringMod.listKnowledgeMindmapOptions({ includeHidden: true, actor: teacherActor });
            expect(publishedOptions.map((o) => o.id)).to.include(fixture.pubNodeId.toHexString());
            expect(publishedOptions.map((o) => o.id)).to.include(fixture.teachersOnlyNodeId.toHexString());
            expect(publishedOptions.map((o) => o.id)).to.not.include(fixture.draftNodeId.toHexString());

            const publicOnlyOptions = await authoringMod.listKnowledgeMindmapOptions({ includeHidden: false, actor: teacherActor });
            expect(publicOnlyOptions.map((o) => o.id)).to.include(fixture.pubNodeId.toHexString());
            expect(publicOnlyOptions.map((o) => o.id)).to.not.include(fixture.teachersOnlyNodeId.toHexString());
            expect(publicOnlyOptions.map((o) => o.id)).to.not.include(fixture.draftNodeId.toHexString());

            const adminDraftOptions = await authoringMod.listKnowledgeMindmapOptions({ includeHidden: true, includeDraft: true, actor: currentActor });
            expect(adminDraftOptions.map((o) => o.id)).to.include(fixture.draftNodeId.toHexString());

            // Fail closed on unmigrated legacy map doc
            fixture.maps.push({ _id: new ObjectId(), title: '旧版未迁移图', isDefault: true, rootNodeId: new ObjectId(), createdAt: fixture.now, updatedAt: fixture.now });
            expect((await captureError(() => adminHandler.get({}, fixture.mapId.toHexString())) as Error)?.name).to.equal('MindmapMigrationRequiredError');
            expect((await captureError(() => authoringMod.listKnowledgeMindmapOptions()) as Error)?.name).to.equal('MindmapMigrationRequiredError');
            expect((await captureError(() => authoringMod.listKnowledgeMapsForProblemSelection()) as Error)?.name).to.equal('MindmapMigrationRequiredError');
            fixture.maps.pop();

            // Fail closed on legacy courseVisibility field on a node
            fixture.nodes[1].courseVisibility = 'public';
            expect((await captureError(() => adminHandler.get({}, fixture.mapId.toHexString())) as Error)?.name).to.equal('MindmapMigrationRequiredError');
            expect((await captureError(() => authoringMod.listKnowledgeMindmapOptions()) as Error)?.name).to.equal('MindmapMigrationRequiredError');
            delete fixture.nodes[1].courseVisibility;

            delete hydroGlobal.Hydro!.model!.mindmap;
            expect(await captureError(() => adminHandler.get({}, fixture.mapId.toHexString()))).to.be.instanceOf(TypeError);
            expect(await captureError(() => authoringMod.listKnowledgeMindmapOptions())).to.be.instanceOf(TypeError);
            expect(rawMindmapDbTouched).to.equal(false);
        } finally {
            if (previousMindmap === undefined) delete hydroGlobal.Hydro!.model!.mindmap;
            else hydroGlobal.Hydro!.model!.mindmap = previousMindmap;
        }
    });

    it('PERF-114: 200 canonicalEdit items scan source_templates O(1) times (<=2) and batch-load problems once', async () => {
        const fixture = buildMindmapFixture();
        const harness = createMindmapModelHarness(fixture);
        const previousMindmap = hydroGlobal.Hydro!.model!.mindmap;
        hydroGlobal.Hydro!.model!.mindmap = harness.service;

        let sourceTemplateReads = 0;
        let problemGetCalls = 0;
        let problemGetMultiCalls = 0;
        const templates = installSourceTemplateFixture();

        const problemDocs = new Map<number, Record<string, any>>();
        for (let docId = 1; docId <= 200; docId += 1) {
            problemDocs.set(docId, {
                domainId: 'system',
                docId,
                pid: `P${docId}`,
                owner: 1,
                tag: ['PAT甲级'],
                title: `题目 ${docId}`,
                problemKind: 'programming',
                structureRevision: 1,
                knowledgeMapId: fixture.mapId,
                knowledgeNodeIds: [],
            });
        }

        const sourceTemplatesCatalog = {
            _id: 'system',
            revision: 1,
            updatedAt: fixture.now,
        };
        const authoringMod = loadIsolated<typeof import('../src/model/managed-problem-authoring')>(
            '../src/model/managed-problem-authoring.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/managed-problem-authoring.ts')) return undefined;
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => {
                                if (name === 'problem.source_templates') {
                                    return {
                                        findOne: async (filter: { _id?: string }) => (
                                            filter?._id === sourceTemplatesCatalog._id ? { ...sourceTemplatesCatalog } : null
                                        ),
                                        countDocuments: async () => 1,
                                    };
                                }
                                return { createIndex: async () => 'idx' };
                            },
                        },
                    };
                }
                if (request === './document') return dummyDocumentStub;
                if (request === './problem-source-template') {
                    return {
                        listManagedSourceTemplates: async () => {
                            sourceTemplateReads += 1;
                            return templates;
                        },
                        getManagedSourceTemplate: async (_d: string, id: string) => templates.find((t) => t.id === id),
                    };
                }
                return undefined;
            },
        );

        const problemStub = {
            refreshProblemAcl: async (u: any, d: string) => {
                u._problemAclDomainId = d;
                u._problemAclLoaded = true;
            },
            assertProblemAclDomain: () => undefined,
            canBrowseProblemBank: () => true,
            canEditProblemTags: () => true,
            canMaintainProblem: () => true,
            canEditManagedFormalTitle: () => true,
            get: async (_domainId: string, docId: number) => {
                problemGetCalls += 1;
                return problemDocs.get(docId) ?? null;
            },
            getMulti: (_domainId: string, query: { docId?: { $in?: number[] } }) => {
                problemGetMultiCalls += 1;
                const ids = query.docId?.$in ?? [];
                return { toArray: async () => ids.map((id) => problemDocs.get(id)).filter(Boolean) };
            },
            previewProgrammingTagNormalization: (input: Parameters<typeof authoringMod.previewProgrammingTagNormalization>[0]) =>
                authoringMod.previewProgrammingTagNormalization(input),
            applyProgrammingTagNormalization: async (input: {
                domainId: string;
                pid: number;
                targetKnowledgeMapId: unknown;
                selectedNodeIds: unknown;
                previewFingerprint: string;
            }) => {
                const current = problemDocs.get(input.pid)!;
                const preview = await authoringMod.previewProgrammingTagNormalization({
                    domainId: input.domainId,
                    docId: input.pid,
                    problemKind: current.problemKind,
                    structureRevision: current.structureRevision,
                    currentTags: current.tag,
                    currentKnowledgeMapId: current.knowledgeMapId,
                    currentKnowledgeNodeIds: current.knowledgeNodeIds,
                    targetKnowledgeMapId: input.targetKnowledgeMapId,
                    selectedNodeIds: input.selectedNodeIds,
                });
                if (preview.fingerprint !== input.previewFingerprint) throw new ProblemTagConflictError(input.pid);
                current.tag = preview.nextTags;
                current.knowledgeNodeIds = preview.selectedNodeIds;
                return { pdoc: current, preview };
            },
        };

        const noopDecorator = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const taggerMod = loadIsolated<typeof import('../src/handler/tagger')>('../src/handler/tagger.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/handler/tagger.ts')) return undefined;
            if (request === 'hydrooj') {
                return {
                    Handler: class {},
                    OplogModel: { log: async () => undefined },
                    param: noopDecorator,
                    PERM,
                    PermissionError,
                    Types: { Any: () => ({}), String: () => ({}), UnsignedInt: () => ({}), PositiveInt: () => ({}) },
                };
            }
            if (request === '../lib/auth-token') {
                return {
                    requireAuthToken: async (h: any) => {
                        h.user = makeCourseActor(1, true);
                        return { doc: { uid: 1, domainId: 'system' } };
                    },
                };
            }
            if (request === '../model/document') return dummyDocumentStub;
            if (request === '../model/problem') return { __esModule: true, default: problemStub };
            if (request === '../model/managed-problem-authoring') return authoringMod;
            if (request === '../model/system') return { __esModule: true, default: { get: () => 'system' } };
            return undefined;
        });

        const routes: Record<string, new () => any> = {};
        await taggerMod.apply({ Route: (name: string, _path: string, Cls: any) => { routes[name] = Cls; } } as any);
        const ApplyHandlerCls = routes.tagger_apply;

        try {
            const handler = new ApplyHandlerCls();
            handler.response = { status: 200, body: {} };
            await handler.prepare();

            const items = Array.from({ length: 200 }, (_, idx) => ({
                docId: idx + 1,
                expectedTag: ['PAT甲级'],
                expectedKnowledgeMapId: fixture.mapId.toHexString(),
                expectedKnowledgeNodeIds: [],
                knowledgeMapId: fixture.mapId.toHexString(),
                knowledgeNodeIds: [fixture.pubNodeId.toHexString()],
            }));

            await handler.post({}, items);

            expect(handler.response.body.results).to.have.length(200);
            expect(handler.response.body.results.every((r: { ok: boolean }) => r.ok)).to.equal(true);
            expect(problemGetMultiCalls).to.equal(1);
            expect(problemGetCalls).to.equal(0);
            expect(sourceTemplateReads).to.be.at.most(2);
            expect(sourceTemplateReads).to.equal(1);
            expect(problemDocs.get(1)!.tag).to.deep.equal(['PAT甲级', '算法', '二分']);
        } finally {
            if (previousMindmap === undefined) delete hydroGlobal.Hydro!.model!.mindmap;
            else hydroGlobal.Hydro!.model!.mindmap = previousMindmap;
        }
    });

    it('PERF-114 (R2): reflects mid-batch mindmap mutations and invalidates source-template cache immediately (<100ms) on template edit', async () => {
        const fixture = buildMindmapFixture();
        const harness = createMindmapModelHarness(fixture);
        const templates = installSourceTemplateFixture().map((t) => ({
            ...t,
            fixedTags: [...t.fixedTags],
        }));
        const sourceTemplatesCatalog = {
            _id: 'system',
            revision: 1,
            updatedAt: fixture.now,
        };
        let sourceTemplateReads = 0;

        const authoringMod = loadIsolated<typeof import('../src/model/managed-problem-authoring')>(
            '../src/model/managed-problem-authoring.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/managed-problem-authoring.ts')) return undefined;
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => {
                                if (name === 'problem.source_templates') {
                                    return {
                                        findOne: async (filter: { _id?: string }) => (
                                            filter?._id === sourceTemplatesCatalog._id ? { ...sourceTemplatesCatalog } : null
                                        ),
                                        countDocuments: async () => 1,
                                    };
                                }
                                return { createIndex: async () => 'idx' };
                            },
                        },
                    };
                }
                if (request === './document') return dummyDocumentStub;
                if (request === './problem-source-template') {
                    return {
                        listManagedSourceTemplates: async () => {
                            sourceTemplateReads += 1;
                            return templates.map((t) => ({ ...t, fixedTags: [...t.fixedTags] }));
                        },
                        getManagedSourceTemplate: async (_d: string, id: string) => templates.find((t) => t.id === id),
                    };
                }
                return undefined;
            },
        );

        const previousMindmap = hydroGlobal.Hydro!.model!.mindmap;
        hydroGlobal.Hydro!.model!.mindmap = harness.service;
        try {
            const baseInput = (docId: number) => ({
                domainId: 'system',
                docId,
                problemKind: 'programming' as const,
                structureRevision: 1,
                currentTags: ['PAT甲级'],
                currentKnowledgeMapId: fixture.mapId,
                currentKnowledgeNodeIds: [] as ObjectId[],
                targetKnowledgeMapId: fixture.mapId.toHexString(),
                selectedNodeIds: [fixture.pubNodeId.toHexString()],
            });

            // Capture stale fingerprints before the batch starts.
            const initialPreview = await authoringMod.previewProgrammingTagNormalization(baseInput(1));
            expect(initialPreview.nextTags).to.deep.equal(['PAT甲级', '算法', '二分']);
            const tplReadsBeforeBatch = sourceTemplateReads;

            await authoringMod.withProgrammingTagNormalizationBatch('system', async () => {
                // 1) First item populates the source-template batch cache.
                const p1 = await authoringMod.previewProgrammingTagNormalization(baseInput(1));
                expect(p1.fingerprint).to.equal(initialPreview.fingerprint);
                expect(sourceTemplateReads).to.equal(tplReadsBeforeBatch + 1);

                // 2) Second item with NO mutations reuses template cache (0 extra template reads).
                const p1Repeat = await authoringMod.previewProgrammingTagNormalization(baseInput(2));
                expect(p1Repeat.nextTags).to.deep.equal(['PAT甲级', '算法', '二分']);
                expect(sourceTemplateReads).to.equal(tplReadsBeforeBatch + 1);

                // 3) Mid-batch (<100ms) node rename/retag immediately reflects and breaks stale CAS fingerprint!
                const startedAt = Date.now();
                const targetNode = fixture.nodes.find((n) => n._id.equals(fixture.pubNodeId))!;
                targetNode.topic = '二分查找（新）';
                targetNode.tags = ['二分进阶'];
                targetNode.updatedAt = new Date(fixture.now.getTime() + 1000);

                const p2AfterRename = await authoringMod.previewProgrammingTagNormalization(baseInput(2));
                expect(Date.now() - startedAt).to.be.lessThan(100);
                expect(p2AfterRename.nextTags).to.deep.equal(['PAT甲级', '算法', '二分进阶']);
                expect(p2AfterRename.fingerprint).to.not.equal(initialPreview.fingerprint);
                const casErr = await captureError(async () => {
                    if (p2AfterRename.fingerprint !== initialPreview.fingerprint) throw new ProblemTagConflictError(2);
                });
                expect(casErr).to.be.instanceOf(ProblemTagConflictError);

                // 4) Mid-batch (<100ms) unrelated node delete keeps source templates cached while deleting target node fails closed
                const deleteStart = Date.now();
                const draftIdx = fixture.nodes.findIndex((n) => n._id.equals(fixture.draftNodeId));
                fixture.nodes.splice(draftIdx, 1);

                await authoringMod.previewProgrammingTagNormalization(baseInput(3));
                expect(Date.now() - deleteStart).to.be.lessThan(100);
                expect(sourceTemplateReads).to.equal(tplReadsBeforeBatch + 1);

                // 5) Mid-batch (<100ms) source_templates edit must immediately invalidate template cache and break CAS!
                const tplStart = Date.now();
                const p3BeforeTplEdit = await authoringMod.previewProgrammingTagNormalization(baseInput(3));
                const patTpl = templates.find((t) => t.fixedTags.includes('PAT甲级'))!;
                patTpl.fixedTags = ['PAT甲级-新版'];
                sourceTemplatesCatalog.revision += 1;
                sourceTemplatesCatalog.updatedAt = new Date(fixture.now.getTime() + 2000);

                const p3AfterTplEdit = await authoringMod.previewProgrammingTagNormalization({
                    ...baseInput(3),
                    currentTags: ['PAT甲级', '未知旧标签'],
                });
                expect(Date.now() - tplStart).to.be.lessThan(100);
                expect(sourceTemplateReads).to.equal(tplReadsBeforeBatch + 2);
                expect(p3AfterTplEdit.nextTags).to.deep.equal(['算法', '二分进阶']);
                expect(p3AfterTplEdit.fingerprint).to.not.equal(p3BeforeTplEdit.fingerprint);

                // 6) Deleting the selected target node fails closed immediately with ManagedProblemMetadataConflictError
                const targetIdx = fixture.nodes.findIndex((n) => n._id.equals(fixture.pubNodeId));
                fixture.nodes.splice(targetIdx, 1);
                expect(await captureError(() => authoringMod.previewProgrammingTagNormalization(baseInput(4)))).to.be.instanceOf(
                    ManagedProblemMetadataConflictError,
                );
            });
        } finally {
            if (previousMindmap === undefined) delete hydroGlobal.Hydro!.model!.mindmap;
            else hydroGlobal.Hydro!.model!.mindmap = previousMindmap;
        }
    });

    it('PERF-115: TaggerAuditHandler uses dataCount aggregation (omitting raw data), supports pagination, and keeps event-loop lag <50ms over 5,000 YAML configs', async () => {
        const mapId = new ObjectId().toHexString();
        const nodeId = new ObjectId().toHexString();
        const totalDocs = 5000;
        const yamlConfig = 'time: 1000ms\nmemory: 256m\nsubtasks:\n  - score: 40\n    cases:\n      - input: 1.in\n        output: 1.out\n  - score: 60\n    cases:\n      - input: 2.in\n        output: 2.out\n';
        const auditRows = Array.from({ length: totalDocs }, (_, idx) => ({
            docId: idx + 1,
            pid: `P${idx + 1}`,
            title: `Problem ${idx + 1}`,
            tag: ['二分'],
            hidden: false,
            difficulty: 3,
            nSubmit: 10,
            nAccept: 5,
            config: yamlConfig,
            dataCount: 12,
            knowledgeMapId: mapId,
            knowledgeNodeIds: [nodeId],
        }));

        const capturedPipelines: Array<Array<Record<string, any>>> = [];
        const problemMultiCalls: Array<{ query: unknown; sort?: unknown; skip?: number; limit?: number }> = [];

        const noopDecorator = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const taggerMod = loadIsolated<typeof import('../src/handler/tagger')>('../src/handler/tagger.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/handler/tagger.ts')) return undefined;
            if (request === 'hydrooj') {
                return {
                    Handler: class {},
                    OplogModel: { log: async () => undefined },
                    param: noopDecorator,
                    PERM,
                    PermissionError,
                    Types: { Any: () => ({}), String: () => ({}), UnsignedInt: () => ({}), PositiveInt: () => ({}) },
                };
            }
            if (request === '../lib/auth-token') {
                return {
                    requireAuthToken: async (h: any) => {
                        h.user = makeCourseActor(1, true);
                        return { doc: { uid: 1, domainId: 'system' } };
                    },
                };
            }
            if (request === '../model/managed-problem-authoring') {
                return { withProgrammingTagNormalizationBatch: async (_d: string, fn: () => Promise<unknown>) => fn() };
            }
            if (request === '../model/document') {
                return {
                    TYPE_PROBLEM: 10,
                    coll: {
                        aggregate(pipeline: Array<Record<string, any>>) {
                            capturedPipelines.push(pipeline);
                            let rows = auditRows;
                            const match = pipeline.find((stage) => '$match' in stage)?.$match;
                            const gtDocId = match?.$and?.find((c: any) => c.docId?.$gt !== undefined)?.docId?.$gt;
                            if (typeof gtDocId === 'number') rows = rows.filter((r) => r.docId > gtDocId);
                            const skip = pipeline.find((stage) => '$skip' in stage)?.$skip ?? 0;
                            const limit = pipeline.find((stage) => '$limit' in stage)?.$limit ?? rows.length;
                            const sliced = rows.slice(skip, skip + limit);
                            return {
                                ...arrayAsyncIterable(sliced),
                                toArray: async () => sliced,
                            };
                        },
                    },
                };
            }
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        refreshProblemAcl: async (u: any, d: string) => {
                            u._problemAclDomainId = d;
                            u._problemAclLoaded = true;
                        },
                        assertProblemAclDomain: () => undefined,
                        canBrowseProblemBank: () => true,
                        buildProblemBankScope: () => ({}),
                        getMulti(_domainId: string, query: any) {
                            const call: { query: unknown; sort?: unknown; skip?: number; limit?: number } = { query };
                            problemMultiCalls.push(call);
                            const gt = query?.$and?.find((c: any) => c.docId?.$gt !== undefined)?.docId?.$gt;
                            let rows = typeof gt === 'number' ? auditRows.filter((r) => r.docId > gt) : auditRows;
                            const cursor = {
                                sort(spec: unknown) {
                                    call.sort = spec;
                                    return cursor;
                                },
                                skip(n: number) {
                                    call.skip = n;
                                    rows = rows.slice(n);
                                    return cursor;
                                },
                                limit(n: number) {
                                    call.limit = n;
                                    rows = rows.slice(0, n);
                                    return cursor;
                                },
                                toArray: async () => rows,
                            };
                            return cursor;
                        },
                    },
                };
            }
            if (request === '../model/system') return { __esModule: true, default: { get: () => 'system' } };
            return undefined;
        });

        const routes: Record<string, new () => any> = {};
        await taggerMod.apply({ Route: (name: string, _path: string, Cls: any) => { routes[name] = Cls; } } as any);
        const AuditHandlerCls = routes.tagger_audit;
        const ProblemsHandlerCls = routes.tagger_problems;

        const auditHandler = new AuditHandlerCls();
        auditHandler.response = { status: 200, body: {} };
        await auditHandler.prepare();

        let maxLagMs = 0;
        let lastTick = performance.now();
        const timer = setInterval(() => {
            const now = performance.now();
            const lag = now - lastTick - 5;
            if (lag > maxLagMs) maxLagMs = lag;
            lastTick = now;
        }, 5);
        try {
            await auditHandler.get();
        } finally {
            clearInterval(timer);
        }

        expect(auditHandler.response.body.problems).to.have.length(5000);
        expect(auditHandler.response.body.problems[0].dataCount).to.equal(12);
        expect(auditHandler.response.body.problems[0].scoreSum).to.equal(100);
        expect(auditHandler.response.body.problems[0].configOk).to.equal(true);
        expect(auditHandler.response.body.hasMore).to.equal(false);
        expect(maxLagMs).to.be.lessThan(50);

        const projectStage = capturedPipelines[0].find((stage) => '$project' in stage)!.$project;
        expect(projectStage.dataCount).to.deep.equal({ $cond: [{ $isArray: '$data' }, { $size: '$data' }, 0] });
        expect(Object.hasOwn(projectStage, 'data')).to.equal(false);

        const pagedAudit = new AuditHandlerCls();
        pagedAudit.response = { status: 200, body: {} };
        await pagedAudit.prepare();
        await pagedAudit.get({}, 100, 50, undefined);
        expect(pagedAudit.response.body.problems).to.have.length(50);
        expect(pagedAudit.response.body.problems[0].docId).to.equal(101);
        expect(pagedAudit.response.body.hasMore).to.equal(true);
        expect(pagedAudit.response.body.nextCursor).to.equal(150);

        const badPaged = new AuditHandlerCls();
        badPaged.response = { status: 200, body: {} };
        await badPaged.prepare();
        await badPaged.get({}, 100, 50, 2);
        expect(badPaged.response.status).to.equal(400);
        expect(badPaged.response.body.error).to.equal('cursor_and_page_mutually_exclusive');

        const pagedProblems = new ProblemsHandlerCls();
        pagedProblems.response = { status: 200, body: {} };
        await pagedProblems.prepare();
        await pagedProblems.get({}, 200, 25, undefined);
        expect(pagedProblems.response.body.problems).to.have.length(25);
        expect(pagedProblems.response.body.problems[0].docId).to.equal(201);
        expect(pagedProblems.response.body.hasMore).to.equal(true);
        expect(pagedProblems.response.body.nextCursor).to.equal(225);
        expect(problemMultiCalls[0].sort).to.deep.equal({ docId: 1 });
        expect(problemMultiCalls[0].limit).to.equal(26);
    });
});

describe('PERF-126: MongoDB pagination on ended tab and lazy open-set serialization', () => {
    it('pushes ended filter/sort/skip/limit/project and count into MongoDB and skips open serialization & loadTeamRows on non-open tabs', async () => {
        const now = new Date('2026-10-10T12:00:00.000Z');
        const formal = roundStore();
        const endedDocs: Array<Record<string, any>> = [];
        for (let i = 0; i < 1050; i += 1) {
            const id = new ObjectId((i + 1).toString(16).padStart(24, '0'));
            const rule = i % 2 === 0 ? 'exam' : 'homework';
            endedDocs.push({
                _id: id,
                docId: id,
                domainId: 'system',
                docType: 30,
                rule,
                title: `已结束题集 ${i}`,
                owner: 1,
                maintainer: [],
                beginAt: new Date(now.getTime() - (i + 2) * 3_600_000),
                endAt: new Date(now.getTime() - (i + 1) * 60_000),
                pids: [1, 2, 3],
                content: 'x'.repeat(2048),
                duration: 0,
                assign: [],
                hidden: false,
                setConfig: publishedConfig(rule),
            });
        }
        const openRunningId = new ObjectId('f00000000000000000000001');
        const openUpcomingId = new ObjectId('f00000000000000000000002');
        const allDocs = [
            ...endedDocs,
            {
                _id: openRunningId,
                docId: openRunningId,
                domainId: 'system',
                docType: 30,
                rule: 'exam',
                title: '进行中考试',
                owner: 1,
                maintainer: [],
                beginAt: new Date(now.getTime() - 3_600_000),
                endAt: new Date(now.getTime() + 3_600_000),
                pids: [1],
                duration: 0,
                assign: [],
                hidden: false,
                setConfig: publishedConfig('exam'),
            },
            {
                _id: openUpcomingId,
                docId: openUpcomingId,
                domainId: 'system',
                docType: 30,
                rule: 'homework',
                title: '未开始作业',
                owner: 1,
                maintainer: [],
                beginAt: new Date(now.getTime() + 3_600_000),
                endAt: new Date(now.getTime() + 7_200_000),
                pids: [1],
                duration: 0,
                assign: [],
                hidden: false,
                setConfig: publishedConfig('homework'),
            },
        ];

        const queryLog: Array<{ query: any; sort?: any; skip?: number; limit?: number; projection?: any }> = [];
        let contestCountCalls = 0;
        let statusCalls = 0;
        let submittedPidsCalls = 0;
        let teamMemberCalls = 0;
        let batchCountCalls = 0;

        function matchesWindow(doc: Record<string, any>, query: Record<string, any>): boolean {
            if (query.endAt?.$gt && !(doc.endAt > query.endAt.$gt)) return false;
            if (query.endAt?.$lte && !(doc.endAt <= query.endAt.$lte)) return false;
            if (query.beginAt?.$lte && !(doc.beginAt <= query.beginAt.$lte)) return false;
            if (query.beginAt?.$gt && !(doc.beginAt > query.beginAt.$gt)) return false;
            return true;
        }

        const mod = loadIsolated<typeof import('../src/lib/student-sets-load')>('../src/lib/student-sets-load.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/lib/student-sets-load.ts')) return undefined;
            if (request === '../model/contest') {
                return {
                    RULES: { exam: {}, acm: {}, oi: {}, ioi: {}, strictioi: {}, ledo: {}, homework: { hidden: true } },
                    count: async (_domainId: string, query: any) => {
                        contestCountCalls += 1;
                        return allDocs.filter((d) => matchesWindow(d, query)).length;
                    },
                    getMulti: (_domainId: string, query: any) => {
                        const entry: { query: any; sort?: any; skip?: number; limit?: number; projection?: any } = { query };
                        queryLog.push(entry);
                        const cursor = {
                            project(proj: any) {
                                entry.projection = proj;
                                return cursor;
                            },
                            sort(spec: any) {
                                entry.sort = spec;
                                return cursor;
                            },
                            skip(n: number) {
                                entry.skip = n;
                                return cursor;
                            },
                            limit(n: number) {
                                entry.limit = n;
                                return cursor;
                            },
                            async toArray() {
                                let rows = allDocs.filter((d) => matchesWindow(d, query));
                                if (entry.sort?.endAt === -1) {
                                    rows = rows.slice().sort((a, b) => (b.endAt.getTime() - a.endAt.getTime()) || a.docId.toHexString().localeCompare(b.docId.toHexString()));
                                }
                                if (entry.skip) rows = rows.slice(entry.skip);
                                if (entry.limit !== undefined) rows = rows.slice(0, entry.limit);
                                return rows;
                            },
                        };
                        return cursor;
                    },
                    getMultiStatus: () => {
                        statusCalls += 1;
                        return { project() { return this; }, toArray: async () => [] };
                    },
                };
            }
            if (request === '../model/contest-team-batch') {
                return {
                    batchColl: {
                        countDocuments: async () => {
                            batchCountCalls += 1;
                            return 2;
                        },
                    },
                    getMultiBatch: () => ({ project() { return this; }, toArray: async () => [] }),
                    getTeamByMember: async () => {
                        teamMemberCalls += 1;
                        return null;
                    },
                    getPendingInvitesForUser: () => {
                        teamMemberCalls += 1;
                        return { toArray: async () => [] };
                    },
                };
            }
            if (request === '../model/contest-team') return { getTeamByMember: async () => null };
            if (request === '../model/contest-team-gate') {
                return { withContestTeamReadBoundary: async (_d: string, _t: ObjectId, fn: () => Promise<unknown>) => fn() };
            }
            if (request === '../model/homework-access') {
                return {
                    buildHomeworkListAccessFilter: () => ({}),
                    getHomeworkUserGroupIds: async () => [],
                    participantGroupObjectIds: () => [],
                };
            }
            if (request === '../model/set-round') {
                return {
                    ...formal.model,
                    listSubmittedPids: async () => {
                        submittedPidsCalls += 1;
                        return new Map();
                    },
                };
            }
            if (request === './practice-list') {
                return { loadPracticeList: async () => ({ total: 5, rows: [], page: 1, pageCount: 1 }) };
            }
            if (request === './container-visibility') {
                return {
                    contestViewerClass: () => 'all',
                    loadTeacherContainerScope: async () => ({}),
                    teacherContestFilter: () => ({}),
                };
            }
            if (request === './set-permissions') {
                return { createSetPermissionReader: () => async () => ({ ...SET_DEFAULT_PERMISSIONS }) };
            }
            if (request === './set-round-score-visible') {
                return { canShowFormalSetScore: async () => true };
            }
            if (request === '../model/user') return { __esModule: true, default: { listGroup: async () => [] } };
            if (request === '../handler/contest') return { canBrowseAssignRestrictedContests: () => false };
            return undefined;
        });

        const actor = {
            _id: 42,
            hasPerm: () => true,
            hasPriv: () => true,
            own: () => false,
        };
        const hrefs = {
            contest: (id: string) => `/contest/${id}`,
            homework: (id: string) => `/homework/${id}`,
            practice: (id: string) => `/problem-sets/${id}`,
            team: (id: string) => `/teams/${id}`,
        };

        const endedBody = await mod.loadStudentSets('system', actor, { tab: 'ended', page: 2 }, hrefs, now);
        expect('ended' in endedBody && endedBody.ended).to.not.equal(null);
        if ('ended' in endedBody && endedBody.ended) {
            expect(endedBody.ended.total).to.equal(1050);
            expect(endedBody.ended.pageCount).to.equal(53);
            expect(endedBody.ended.rows).to.have.length(20);
            expect(endedBody.ended.rows[0].title).to.equal('已结束题集 20');
            expect(endedBody.counts).to.deep.equal({ running: 3, upcoming: 1, practice: 5 });
        }
        expect(contestCountCalls).to.equal(1);
        expect(batchCountCalls).to.equal(1);
        expect(statusCalls).to.equal(0);
        expect(submittedPidsCalls).to.equal(0);
        expect(teamMemberCalls).to.equal(0);

        expect(queryLog[0].projection).to.deep.equal({ _id: 0, beginAt: 1, endAt: 1 });
        expect(queryLog[1].sort).to.deep.equal({ endAt: -1, docId: 1 });
        expect(queryLog[1].skip).to.equal(20);
        expect(queryLog[1].limit).to.equal(20);
        expect(queryLog[1].projection).to.not.have.property('content');
        expect(queryLog[1].projection).to.not.have.property('pids');

        queryLog.length = 0;
        const practiceBody = await mod.loadStudentSets('system', actor, { tab: 'practice' }, hrefs, now);
        expect('tab' in practiceBody && practiceBody.tab).to.equal('practice');
        expect(statusCalls).to.equal(0);
        expect(submittedPidsCalls).to.equal(0);
        expect(teamMemberCalls).to.equal(0);

        const upcomingBody = await mod.loadStudentSets('system', actor, { tab: 'upcoming' }, hrefs, now);
        expect('rows' in upcomingBody && upcomingBody.rows).to.have.length(1);
        expect(teamMemberCalls).to.equal(0);
    });
});

describe('PERF-136: discussion.history index, deduplicated batched getListVnodes, and single contest.getStatus', () => {
    it('ensures { domainId: 1, docId: 1, time: -1 } index in apply(), deduplicates 50 discussions across 5 vnodes, and calls contest.getStatus once per _code contest', async () => {
        const ensuredIndexes: Array<{ coll: unknown; specs: unknown[] }> = [];
        const historyColl = { name: 'discussion.history' };
        let nodeMultiCalls = 0;
        let nodeGetCalls = 0;
        let problemListCalls = 0;
        let problemListIndexByDocIdOnly: boolean | undefined;
        let problemSingleCalls = 0;
        let contestMultiCalls = 0;
        let contestSingleCalls = 0;
        let contestMultiStatusCalls = 0;
        let contestSingleStatusCalls = 0;

        const c1 = new ObjectId();
        const c2 = new ObjectId();
        const makeSetConfig = () => {
            const cfg = { ...createDraftConfig('exam'), publication: 'published' as const };
            cfg.settings.experience = { ...SET_EXPERIENCE_DEFAULTS };
            cfg.settings.authorization = { defaults: { ...SET_DEFAULT_PERMISSIONS }, groups: [] };
            return cfg;
        };
        const contestDocs = new Map<string, Tdoc>([
            [c1.toHexString(), { domainId: 'system', docId: c1, owner: 1, rule: 'exam', _code: 'SECRET1', setConfig: makeSetConfig(), beginAt: new Date(Date.now() - 1000), endAt: new Date(Date.now() + 60_000) } as Tdoc],
            [c2.toHexString(), { domainId: 'system', docId: c2, owner: 1, rule: 'exam', _code: 'SECRET2', setConfig: makeSetConfig(), beginAt: new Date(Date.now() - 1000), endAt: new Date(Date.now() + 60_000) } as Tdoc],
        ]);

        const discussionMod = loadIsolated<typeof import('../src/model/discussion')>('../src/model/discussion.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/model/discussion.ts')) return undefined;
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => historyColl,
                        ensureIndexes: async (coll: unknown, ...specs: unknown[]) => {
                            ensuredIndexes.push({ coll, specs });
                        },
                    },
                };
            }
            if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => undefined } };
            if (request === './document') {
                return {
                    TYPE_PROBLEM: 10,
                    TYPE_DISCUSSION_NODE: 20,
                    TYPE_CONTEST: 30,
                    TYPE_TRAINING: 40,
                    TYPE_DISCUSSION: 21,
                    TYPE_DISCUSSION_REPLY: 22,
                    get: async (_domainId: string, _type: number, id: string) => {
                        nodeGetCalls += 1;
                        return { docId: id, title: id, hidden: false };
                    },
                    getMulti: (_domainId: string, _type: number, query: { docId?: { $in?: string[] } }) => {
                        nodeMultiCalls += 1;
                        return { toArray: async () => (query.docId?.$in ?? []).map((id) => ({ docId: id, title: `节点-${id}`, hidden: false })) };
                    },
                };
            }
            if (request === './problem') {
                return {
                    __esModule: true,
                    default: {
                        PROJECTION_LIST: ['docId', 'title'],
                        canViewBy: () => true,
                        getViewableAuthorized: async () => {
                            problemSingleCalls += 1;
                            return null;
                        },
                        getListViewableAuthorized: async (
                            _d: string,
                            pids: number[],
                            _u: unknown,
                            _proj: unknown,
                            _rawConfig: unknown,
                            indexByDocIdOnly?: boolean,
                        ) => {
                            problemListCalls += 1;
                            problemListIndexByDocIdOnly = indexByDocIdOnly;
                            return Object.fromEntries(pids.map((pid) => [pid, { docId: pid, title: `题 ${pid}`, hidden: false }]));
                        },
                    },
                };
            }
            if (request === './contest') {
                return {
                    RULES: { exam: {} },
                    get: async (_d: string, id: ObjectId) => {
                        contestSingleCalls += 1;
                        const doc = contestDocs.get(id.toHexString());
                        if (!doc) throw new ContestNotFoundError('system', id);
                        return { ...doc };
                    },
                    getMulti: (_d: string, query: { docId?: { $in?: ObjectId[] } }) => {
                        contestMultiCalls += 1;
                        return {
                            toArray: async () => (query.docId?.$in ?? []).map((id) => contestDocs.get(id.toHexString())).filter(Boolean),
                        };
                    },
                    getStatus: async () => {
                        contestSingleStatusCalls += 1;
                        return { attend: 1 };
                    },
                    getMultiStatus: (_d: string, query: { docId?: { $in?: ObjectId[] } }) => {
                        contestMultiStatusCalls += 1;
                        return {
                            toArray: async () => (query.docId?.$in ?? []).map((id) => ({ docId: id, uid: 7, attend: 1 })),
                        };
                    },
                    requirePublishedForStudent: () => undefined,
                    studentRecordHitsContestScope: async () => true,
                };
            }
            if (request === './training') return { get: async () => null, getStatus: async () => null };
            if (request === './problem-set-access') return { problemSetAccessService: { assertAccessible: async () => undefined } };
            if (request === './homework-access') return { assertHomeworkAccess: async () => undefined, canBypassHomeworkAccess: () => false };
            if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => undefined };
            if (request === '../lib/set-problem-access') return { projectCurrentSetTdoc: async (doc: Tdoc) => doc };
            return undefined;
        });

        await discussionMod.apply({
            on: () => undefined,
            db: {
                ensureIndexes: async (coll: unknown, ...specs: unknown[]) => {
                    ensuredIndexes.push({ coll, specs });
                },
            },
        } as any);
        expect(ensuredIndexes).to.have.length(1);
        expect(ensuredIndexes[0].coll).to.equal(historyColl);
        expect(ensuredIndexes[0].specs[0]).to.deep.include({ key: { domainId: 1, docId: 1, time: -1 } });

        const ddocs = [
            ...Array.from({ length: 25 }, () => ({ parentType: 20, parentId: 'General' })),
            ...Array.from({ length: 8 }, () => ({ parentType: 30, parentId: c1 })),
            ...Array.from({ length: 7 }, () => ({ parentType: 30, parentId: c2 })),
            ...Array.from({ length: 5 }, () => ({ parentType: 10, parentId: 1001 })),
            ...Array.from({ length: 5 }, () => ({ parentType: 10, parentId: 1002 })),
        ];
        const user = { _id: 7, group: [], own: () => false, hasPerm: () => false, hasPriv: () => false } as any;
        const vndict = await discussionMod.getListVnodes('system', ddocs, user);

        expect(nodeMultiCalls).to.equal(1);
        expect(nodeGetCalls).to.equal(0);
        expect(problemListCalls).to.equal(1);
        expect(problemListIndexByDocIdOnly).to.equal(true);
        expect(problemSingleCalls).to.equal(0);
        expect(contestMultiCalls).to.equal(1);
        expect(contestSingleCalls).to.equal(0);
        expect(contestMultiStatusCalls).to.equal(1);
        expect(contestSingleStatusCalls).to.equal(0);
        expect(discussionMod.filterDiscussionsByVnodes(ddocs, vndict)).to.have.length(50);

        await discussionMod.getVnode('system', 30, c1.toHexString(), user);
        expect(contestSingleStatusCalls).to.equal(1);
    });

    it('passes indexByDocIdOnly = true to problem.getListViewableAuthorized preventing numeric pid shadowing of hidden problems', async () => {
        let capturedIndexByDocIdOnly: boolean | undefined;
        const viewableProblems = [
            { docId: 5, pid: '10', title: 'Visible P5 with numeric pid 10', hidden: false },
        ];
        // Hidden problem docId = 10 is excluded by getListViewableAuthorized.

        const discussionMod = loadIsolated<typeof import('../src/model/discussion')>('../src/model/discussion.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/model/discussion.ts')) return undefined;
            if (request === '../service/db') return { __esModule: true, default: { collection: () => ({}), ensureIndexes: async () => undefined } };
            if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => undefined } };
            if (request === './document') {
                return {
                    TYPE_PROBLEM: 10,
                    TYPE_DISCUSSION_NODE: 20,
                    TYPE_CONTEST: 30,
                    TYPE_TRAINING: 40,
                    get: async () => null,
                    getMulti: () => ({ toArray: async () => [] }),
                };
            }
            if (request === './problem') {
                return {
                    __esModule: true,
                    default: {
                        PROJECTION_LIST: ['docId', 'title'],
                        canViewBy: () => true,
                        getListViewableAuthorized: async (
                            _d: string,
                            _pids: number[],
                            _u: unknown,
                            _proj: unknown,
                            _rawConfig: unknown,
                            indexByDocIdOnly?: boolean,
                        ) => {
                            capturedIndexByDocIdOnly = indexByDocIdOnly;
                            const res: Record<string | number, any> = {};
                            for (const pdoc of viewableProblems) {
                                res[pdoc.docId] = pdoc;
                                if (!indexByDocIdOnly && pdoc.pid) res[pdoc.pid] = pdoc;
                            }
                            return res;
                        },
                    },
                };
            }
            if (request === './contest') return { RULES: {}, getMulti: () => ({ toArray: async () => [] }), getMultiStatus: () => ({ toArray: async () => [] }) };
            if (request === './training') return { get: async () => null, getStatus: async () => null };
            if (request === './problem-set-access') return { problemSetAccessService: { assertAccessible: async () => undefined } };
            if (request === './homework-access') return { assertHomeworkAccess: async () => undefined, canBypassHomeworkAccess: () => false };
            if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => undefined };
            if (request === '../lib/set-problem-access') return { projectCurrentSetTdoc: async (doc: Tdoc) => doc };
            return undefined;
        });

        const user = { _id: 99, group: [], own: () => false, hasPerm: () => false, hasPriv: () => false } as any;
        const ddocs = [
            { parentType: 10, parentId: 10 }, // Hidden problem docId = 10
            { parentType: 10, parentId: 5 }, // Viewable problem docId = 5 with pid = '10'
        ];
        const vndict = await discussionMod.getListVnodes('system', ddocs, user);
        expect(capturedIndexByDocIdOnly).to.equal(true);
        expect(vndict[10]?.[5]).to.deep.include({ docId: 5, pid: '10' });
        expect(vndict[10]?.[10]).to.equal(undefined);

        const visibleDiscussions = discussionMod.filterDiscussionsByVnodes(ddocs, vndict);
        expect(visibleDiscussions).to.deep.equal([{ parentType: 10, parentId: 5 }]);
    });

    it('uses IXSCAN on discussion.history { domainId: 1, docId: 1, time: -1 } in MongoDB explain(executionStats)', async () => {
        const mongod = await MongoMemoryServer.create();
        const client = new MongoClient(mongod.getUri());
        try {
            await client.connect();
            const testDb = client.db('b9_discussion_explain');
            const coll = testDb.collection('discussion.history');
            const discussionMod = loadIsolated<typeof import('../src/model/discussion')>('../src/model/discussion.ts', (request, parent) => {
                if (!parent?.filename?.endsWith('/model/discussion.ts')) return undefined;
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: () => coll,
                            ensureIndexes: async (target: typeof coll, ...specs: Array<{ key: Record<string, 1 | -1>; name?: string }>) => {
                                for (const spec of specs) await target.createIndex(spec.key, spec.name ? { name: spec.name } : undefined);
                            },
                        },
                    };
                }
                if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => undefined } };
                if (request === './document') return { TYPE_PROBLEM: 10, TYPE_DISCUSSION_NODE: 20, TYPE_CONTEST: 30, TYPE_TRAINING: 40 };
                if (request === './problem') return { __esModule: true, default: {} };
                if (request === './contest') return { RULES: {} };
                if (request === './training') return {};
                if (request === './problem-set-access') return { problemSetAccessService: {} };
                if (request === './homework-access') return {};
                if (request === '../lib/container-visibility') return {};
                if (request === '../lib/set-problem-access') return {};
                return undefined;
            });

            await discussionMod.apply({
                on: () => undefined,
                db: {
                    ensureIndexes: async (target: typeof coll, ...specs: Array<{ key: Record<string, 1 | -1>; name?: string }>) => {
                        for (const spec of specs) await target.createIndex(spec.key, spec.name ? { name: spec.name } : undefined);
                    },
                },
            } as any);

            const targetDocId = new ObjectId();
            const otherDocId = new ObjectId();
            await coll.insertMany([
                ...Array.from({ length: 20 }, (_, i) => ({
                    domainId: 'system',
                    docId: targetDocId,
                    content: `rev-${i}`,
                    uid: 1,
                    time: new Date(Date.UTC(2026, 9, 1, 0, 0, i)),
                })),
                ...Array.from({ length: 80 }, (_, i) => ({
                    domainId: 'system',
                    docId: otherDocId,
                    content: `other-${i}`,
                    uid: 2,
                    time: new Date(Date.UTC(2026, 9, 2, 0, 0, i)),
                })),
            ]);

            const plan = await coll.find({ domainId: 'system', docId: targetDocId }).sort({ time: -1 }).explain('executionStats');
            const stages: string[] = [];
            const walk = (node: any) => {
                if (!node || typeof node !== 'object') return;
                if (typeof node.stage === 'string') stages.push(node.stage);
                walk(node.inputStage);
                if (Array.isArray(node.inputStages)) for (const s of node.inputStages) walk(s);
            };
            walk(plan.queryPlanner?.winningPlan);
            expect(stages).to.include('IXSCAN');
            expect(stages).to.not.include('COLLSCAN');
            expect(stages).to.not.include('SORT');
            expect(plan.executionStats?.totalDocsExamined).to.equal(20);
        } finally {
            await client.close();
            await mongod.stop();
        }
    });
});

describe('PERF-162: bulk.length chunked flushing in problemStat and upgrade _88_89', () => {
    function createFakeBulkCollector(executedBatchSizes: number[]) {
        return () => {
            let count = 0;
            const bulk = {
                get length() {
                    return count;
                },
                get batches() {
                    throw new Error('bulk.batches must not be accessed for op counting');
                },
                find() {
                    return {
                        upsert() { return this; },
                        updateOne() {
                            count += 1;
                            return bulk;
                        },
                    };
                },
                execute: async () => {
                    executedBatchSizes.push(count);
                    return { ok: 1 };
                },
            };
            return bulk;
        };
    }

    it('problemStat.udoc and problemStat.pdoc flush every 100 ops via bulk.length and emit progress', async () => {
        const userFlushes: number[] = [];
        const problemFlushes: number[] = [];
        const messages: string[] = [];

        const userAggRows = Array.from({ length: 250 }, (_, idx) => ({
            _id: { domainId: 'system', uid: idx + 1 },
            nSubmit: 5,
            nAccept: 3,
        }));
        const problemAggRows = Array.from({ length: 250 }, (_, idx) => ({
            _id: { domainId: 'system', pid: idx + 1 },
            nSubmit: 10,
            nAccept: 4,
            AC: 4,
            WA: 6,
            TLE: 0,
            MLE: 0,
            RE: 0,
            SE: 0,
            IGN: 0,
            CE: 0,
        }));

        const statMod = loadIsolated<typeof import('../src/script/problemStat')>('../src/script/problemStat.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/script/problemStat.ts')) return undefined;
            if (request === '../model/document') {
                return {
                    TYPE_PROBLEM: 10,
                    TYPE_PROBLEM_SOLUTION: 11,
                    coll: { aggregate: () => emptyAsyncIterable() },
                };
            }
            if (request === '../model/record') {
                return {
                    __esModule: true,
                    default: { RECORD_PRETEST: 'pre', RECORD_GENERATE: 'gen', RECORD_VERIFY: 'ver' },
                };
            }
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection(name: string) {
                            if (name === 'record') {
                                return {
                                    aggregate(pipeline: Array<Record<string, any>>) {
                                        const isPdoc = pipeline.some((stage) => Boolean(stage.$group?.AC));
                                        return isPdoc ? arrayAsyncIterable(problemAggRows) : arrayAsyncIterable(userAggRows);
                                    },
                                };
                            }
                            if (name === 'domain.user') {
                                return {
                                    initializeUnorderedBulkOp: createFakeBulkCollector(userFlushes),
                                    find: () => emptyAsyncIterable(),
                                };
                            }
                            if (name === 'document') {
                                return {
                                    initializeUnorderedBulkOp: createFakeBulkCollector(problemFlushes),
                                    find: () => emptyAsyncIterable(),
                                };
                            }
                            throw new Error(`unexpected collection ${name}`);
                        },
                    },
                };
            }
            return undefined;
        });

        await statMod.udoc((m: { message: string }) => messages.push(m.message));
        expect(userFlushes).to.deep.equal([100, 100, 50]);

        messages.length = 0;
        await statMod.pdoc((m: { message: string }) => messages.push(m.message));
        expect(problemFlushes).to.deep.equal([100, 100, 50]);
        expect(messages).to.include('100 pdocs updated');
        expect(messages).to.include('200 pdocs updated');
    });

    it('upgrade _88_89 flushes every 500 ops via bulk.length without accessing bulk.batches', async () => {
        const statFlushes: number[] = [];
        const records = Array.from({ length: 1250 }, (_, idx) => ({
            _id: new ObjectId(),
            domainId: 'system',
            pid: idx + 1,
            uid: 10,
            time: 12,
            memory: 1024,
            code: 'int main(){}',
            lang: 'cc',
        }));

        const upgradeMod = loadIsolated<typeof import('../src/upgrade')>('../src/upgrade.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/upgrade.ts')) return undefined;
            if (request === './model/record') {
                return {
                    __esModule: true,
                    default: {
                        RECORD_PRETEST: 'pre',
                        RECORD_GENERATE: 'gen',
                        RECORD_VERIFY: 'ver',
                        getMulti: () => arrayAsyncIterable(records),
                        collStat: {
                            initializeUnorderedBulkOp: createFakeBulkCollector(statFlushes),
                        },
                    },
                };
            }
            if (request === './model/contest') return {};
            if (request === './model/discussion') return {};
            if (request === './model/document') return { TYPE_PROBLEM: 10, TYPE_CONTEST: 30, TYPE_TRAINING: 40, TYPE_DISCUSSION: 21 };
            if (request === './model/domain') return { __esModule: true, default: {} };
            if (request === './model/message') return { __esModule: true, default: {} };
            if (request === './model/problem') return { __esModule: true, default: {} };
            if (request === './model/schedule') return { __esModule: true, default: {} };
            if (request === './model/storage') return { __esModule: true, default: {} };
            if (request === './model/system') return { __esModule: true, default: {} };
            if (request === './model/task') return { __esModule: true, default: {} };
            if (request === './model/training') return {};
            if (request === './model/user') return { __esModule: true, default: {}, handleMailLower: (m: string) => m };
            if (request === './pipelineUtils') {
                return {
                    iterateAllContest: async () => true,
                    iterateAllDomain: async () => true,
                    iterateAllProblem: async () => true,
                    iterateAllUser: async () => true,
                };
            }
            if (request === './service/db') return { __esModule: true, default: { collection: () => ({}) } };
            if (request === './welcome') return { __esModule: true, default: async () => undefined };
            return undefined;
        });

        const migration8889 = upgradeMod.coreScripts.find((fn) => fn?.name === '_88_89');
        expect(migration8889).to.be.a('function');
        await migration8889!({} as any);
        expect(statFlushes).to.deep.equal([500, 500, 250]);
    });
});

describe('PERF-164: LocalStorageService.put streams Readable directly to disk via pipeline', () => {
    it('streams a 128 MiB Readable to disk without buffering into RAM and destroys upstream on error', async () => {
        const { LocalStorageService } = requireFromTest('../src/service/storage') as typeof import('../src/service/storage');
        const dir = await mkdtemp(join(tmpdir(), 'hydro-b9-storage-'));
        try {
            const storeDir = join(dir, 'store');
            const svc = new LocalStorageService({
                type: 'file',
                path: storeDir,
                secret: 'test-secret',
                endPointForUser: '/fs/',
                endPointForJudge: '/fs/',
            } as any);
            await svc.start();

            // Reuse 16 distinct 64 KiB chunk templates to stream 128 MiB:
            // streamToBuffer would retain 128 MiB + concat 128 MiB (~256 MiB spike),
            // whereas streaming via pipeline keeps RSS delta flat (<50 MiB).
            const chunkSize = 64 * 1024;
            const totalChunks = 2048;
            const chunkPool = Array.from({ length: 16 }, (_, idx) => Buffer.alloc(chunkSize, idx + 1));
            const expectedHash = createHash('sha256');
            let produced = 0;
            const source = new Readable({
                read() {
                    if (produced >= totalChunks) {
                        this.push(null);
                        return;
                    }
                    const buf = chunkPool[produced % chunkPool.length];
                    expectedHash.update(buf);
                    produced += 1;
                    this.push(buf);
                },
            });

            const rssBefore = process.memoryUsage().rss;
            await svc.put('big/testdata.bin', source);
            const rssDeltaMiB = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);

            const targetPath = join(storeDir, 'big/testdata.bin');
            const info = await stat(targetPath);
            expect(info.size).to.equal(chunkSize * totalChunks);
            expect(rssDeltaMiB).to.be.lessThan(50);

            const actualHash = createHash('sha256');
            const verifyStream = await svc.get('big/testdata.bin');
            for await (const chunk of verifyStream) actualHash.update(chunk as Buffer);
            expect(actualHash.digest('hex')).to.equal(expectedHash.digest('hex'));

            await svc.put('small.txt', Buffer.from('hello-b9'));
            expect(await readFile(join(storeDir, 'small.txt'), 'utf8')).to.equal('hello-b9');

            // Immediate failure on a new target must not leave any partial or .tmp file behind.
            const failingStream = new Readable({
                read() {
                    this.destroy(new Error('upstream-boom'));
                },
            });
            const err = await captureError(() => svc.put('failed.bin', failingStream));
            expect((err as Error)?.message).to.equal('upstream-boom');
            expect(failingStream.destroyed).to.equal(true);
            const failedStatErr = await captureError(() => stat(join(storeDir, 'failed.bin')));
            expect((failedStatErr as NodeJS.ErrnoException)?.code).to.equal('ENOENT');

            // Mid-stream failure after emitting several chunks onto an existing target must keep
            // the pre-existing file completely intact and remove the sibling temp file.
            await svc.put('existing.bin', Buffer.from('original-intact-payload'));
            let emitted = 0;
            const midStreamFail = new Readable({
                read() {
                    if (emitted < 4) {
                        emitted += 1;
                        this.push(Buffer.alloc(64 * 1024, 0xaa));
                        return;
                    }
                    this.destroy(new Error('mid-stream-crash'));
                },
            });
            const midErr = await captureError(() => svc.put('existing.bin', midStreamFail));
            expect((midErr as Error)?.message).to.equal('mid-stream-crash');
            expect(midStreamFail.destroyed).to.equal(true);
            expect(await readFile(join(storeDir, 'existing.bin'), 'utf8')).to.equal('original-intact-payload');

            // Ensure no leftover .tmp-* files remain in storeDir.
            const entries = await readdir(storeDir);
            expect(entries.filter((name) => name.includes('.tmp-'))).to.deep.equal([]);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
