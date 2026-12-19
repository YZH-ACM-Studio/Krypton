import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { PERM, PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';

const Module = require('node:module');
const framework = require('../../../framework/framework');

const dbPath = require.resolve('../src/db.ts');
const modelPath = require.resolve('../src/model.ts');
const handlerPath = require.resolve('../src/handler.ts');
const authPath = require.resolve('../src/auth.ts');
const errorsPath = require.resolve('../src/errors.ts');
const typesPath = require.resolve('../src/types.ts');

type AnyDoc = Record<string, unknown>;

function sameVal(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function isPlain(val: unknown): val is Record<string, unknown> {
    return !!val && typeof val === 'object' && !(val instanceof ObjectId) && !(val instanceof Date) && !Array.isArray(val);
}

function getPath(doc: AnyDoc, path: string): unknown {
    if (!path.includes('.')) return doc[path];
    return path.split('.').reduce<unknown>((cur, seg) => (cur && typeof cur === 'object' ? (cur as AnyDoc)[seg] : undefined), doc);
}

function matchesFilter(doc: AnyDoc, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        if (key === '$or') {
            return (expected as Record<string, unknown>[]).some((branch) => matchesFilter(doc, branch));
        }
        const actual = getPath(doc, key);
        if (isPlain(expected)) {
            if ('$in' in expected) {
                const list = expected.$in as unknown[];
                if (Array.isArray(actual)) return actual.some((item) => list.some((want) => sameVal(item, want)));
                return list.some((want) => sameVal(actual, want));
            }
            if ('$gt' in expected) return actual != null && (actual as Date | number) > (expected.$gt as Date | number);
        }
        if (expected === null) return actual == null;
        if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some((item) => sameVal(item, expected));
        return sameVal(actual, expected);
    });
}

function applyProjection(doc: AnyDoc, projection?: Record<string, number>): AnyDoc {
    if (!projection) return { ...doc };
    const out: AnyDoc = {};
    for (const [key, include] of Object.entries(projection)) {
        if (!include) continue;
        if (key.includes('.')) {
            const [head, tail] = key.split('.');
            const src = doc[head];
            if (src && typeof src === 'object' && tail in (src as AnyDoc)) {
                out[head] = { ...((out[head] as AnyDoc) || {}), [tail]: (src as AnyDoc)[tail] };
            }
        } else if (key in doc) {
            out[key] = doc[key];
        }
    }
    if (projection._id !== 0 && '_id' in doc) out._id = doc._id;
    return out;
}

function sortDocs(rows: AnyDoc[], spec: Record<string, number>): AnyDoc[] {
    const entries = Object.entries(spec);
    return [...rows].sort((a, b) => {
        for (const [key, dir] of entries) {
            const av = a[key];
            const bv = b[key];
            let cmp = 0;
            if (av instanceof Date && bv instanceof Date) cmp = av.getTime() - bv.getTime();
            else if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
            else cmp = String(av).localeCompare(String(bv));
            if (cmp !== 0) return dir < 0 ? -cmp : cmp;
        }
        return 0;
    });
}

function runAggregate(docs: AnyDoc[], pipeline: AnyDoc[]): AnyDoc[] {
    let rows = docs;
    for (const stage of pipeline) {
        if ('$match' in stage) {
            rows = rows.filter((doc) => matchesFilter(doc, stage.$match as Record<string, unknown>));
        } else if ('$group' in stage) {
            const spec = stage.$group as Record<string, any>;
            const idExpr = spec._id as string;
            const idField = idExpr.startsWith('$') ? idExpr.slice(1) : idExpr;
            const groups = new Map<string, { key: unknown; docs: AnyDoc[] }>();
            for (const doc of rows) {
                const key = getPath(doc, idField);
                const mapKey = String(key);
                let bucket = groups.get(mapKey);
                if (!bucket) {
                    bucket = { key, docs: [] };
                    groups.set(mapKey, bucket);
                }
                bucket.docs.push(doc);
            }
            const grouped: AnyDoc[] = [];
            for (const bucket of groups.values()) {
                const out: AnyDoc = { _id: bucket.key };
                for (const [field, expr] of Object.entries(spec)) {
                    if (field === '_id') continue;
                    if (isPlain(expr) && '$addToSet' in expr) {
                        const target = String(expr.$addToSet).replace(/^\$/, '');
                        const seen = new Set<string>();
                        const vals: unknown[] = [];
                        for (const d of bucket.docs) {
                            const v = getPath(d, target);
                            const k = String(v);
                            if (seen.has(k)) continue;
                            seen.add(k);
                            vals.push(v);
                        }
                        out[field] = vals;
                    }
                }
                grouped.push(out);
            }
            rows = grouped;
        } else {
            throw new Error(`Unsupported pipeline stage in test mock: ${Object.keys(stage).join(',')}`);
        }
    }
    return rows;
}

const domainId = 'system';
const otherDomainId = 'other';
const schoolA = new ObjectId('66f100000000000000000001');
const schoolB = new ObjectId('66f100000000000000000002');
const groupA1 = new ObjectId('66f100000000000000000011');
const groupA2 = new ObjectId('66f100000000000000000012');
const groupB1 = new ObjectId('66f100000000000000000013');

let reqDocs: AnyDoc[] = [];
let subDocs: AnyDoc[] = [];
let fileDocs: AnyDoc[] = [];
let createdIndexes: Array<{ coll: string; keys: Record<string, number>; opts?: Record<string, unknown> }> = [];
let callStats = {
    reqFind: 0,
    reqCount: 0,
    subFind: 0,
    subAggregate: 0,
    fileFindOne: 0,
    fileAggregate: 0,
    listSchools: 0,
    listUserGroups: 0,
    findBoundStudentsByGroupIds: 0,
    findStudentsByGroupIds: 0,
    trainingGetMulti: 0,
    signingProgressCalled: 0,
};

let boundStudentsData: AnyDoc[] = [];
let allStudentsData: AnyDoc[] = [];

function makeCollection(name: string, getDocs: () => AnyDoc[]) {
    return {
        async createIndex(keys: Record<string, number>, opts?: Record<string, unknown>) {
            createdIndexes.push({ coll: name, keys, opts });
            return `${name}_idx`;
        },
        async countDocuments(filter: Record<string, unknown> = {}) {
            if (name === 'collect.requests') callStats.reqCount += 1;
            return getDocs().filter((d) => matchesFilter(d, filter)).length;
        },
        async findOne(filter: Record<string, unknown>) {
            if (name === 'collect.files') callStats.fileFindOne += 1;
            return getDocs().find((d) => matchesFilter(d, filter)) ?? null;
        },
        find(filter: Record<string, unknown> = {}, options?: { projection?: Record<string, number> }) {
            if (name === 'collect.requests') callStats.reqFind += 1;
            if (name === 'collect.submissions') callStats.subFind += 1;
            let found = getDocs()
                .filter((d) => matchesFilter(d, filter))
                .map((d) => applyProjection(d, options?.projection));
            const cursor = {
                sort(spec: Record<string, number>) {
                    found = sortDocs(found, spec);
                    return cursor;
                },
                skip(n: number) {
                    found = found.slice(n);
                    return cursor;
                },
                limit(n: number) {
                    found = found.slice(0, n);
                    return cursor;
                },
                async toArray() {
                    return found;
                },
            };
            return cursor;
        },
        aggregate(pipeline: AnyDoc[]) {
            if (name === 'collect.submissions') callStats.subAggregate += 1;
            if (name === 'collect.files') callStats.fileAggregate += 1;
            const out = runAggregate(getDocs(), pipeline);
            return {
                async toArray() {
                    return out;
                },
            };
        },
    };
}

const requestsColl = makeCollection('collect.requests', () => reqDocs);
const submissionsColl = makeCollection('collect.submissions', () => subDocs);
const filesColl = makeCollection('collect.files', () => fileDocs);

class HandlerStub {
    domain: any = { _id: domainId };
    user: any = {
        _id: 1,
        hasPerm: () => true,
        hasPriv: () => true,
    };

    args: Record<string, any> = {};
    request: any = { headers: {}, query: {}, body: {} };
    response: any = { body: undefined, redirect: undefined, template: undefined, addHeader: () => undefined };

    checkPriv() {}

    checkPerm() {}

    url(name: string, args: Record<string, any> = {}) {
        return `/${name}/${String(args.id ?? '')}`;
    }
}

const hydroojStub = {
    ...framework,
    db: {
        collection(name: string) {
            if (name === 'collect.requests') return requestsColl;
            if (name === 'collect.submissions') return submissionsColl;
            if (name === 'collect.files') return filesColl;
            throw new Error(`Unexpected collection ${name}`);
        },
    },
    Handler: HandlerStub,
    MessageModel: { send: async () => undefined, FLAG_UNREAD: 1 },
    ObjectId,
    OplogModel: { log: async () => undefined },
    PERM,
    PRIV,
    parseGroupIdList: () => [],
    PermissionError: framework.ForbiddenError,
    StorageModel: { put: async () => undefined, del: async () => undefined, signDownloadLink: async () => '/dl' },
    TrainingModel: {
        getMulti() {
            callStats.trainingGetMulti += 1;
            return { limit: () => ({ toArray: async () => [] }) };
        },
    },
    Types: { ObjectId: 'oid', Int: 'int', String: 'str' },
    param: () => (_t: unknown, _k: unknown, d?: PropertyDescriptor) => d,
    assertGroupsAttachable: async () => undefined,
    describeGroupRefs: async () => [],
    listAttachableGroups: async () => [],
    nanoid: () => 'abcdefgh12345678',
    studentDirectory: () => ({ listUserGroups: async () => [] }),
    UserModel: { getById: async () => null },
};

const routes = new Map<string, new () => any>();
let dbMod: typeof import('../src/db');
let modelMod: typeof import('../src/model');
const originalLoad = Module._load;
const prevHydro = (globalThis as any).Hydro;

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === 'hydrooj' && parent?.filename?.includes('/krypton-collect/src/')) return hydroojStub;
    if (request === '@hydrooj/krypton-vigilguard') {
        return {
            clientSessionKeyFromSession: () => '',
            currentClientSession: async () => null,
        };
    }
    if (request === './signing-model' && parent?.filename?.includes('/krypton-collect/src/')) {
        return {
            signingProgress: async () => {
                callStats.signingProgressCalled += 1;
                throw new Error('AdminCollectListHandler must not call signingProgress');
            },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

try {
    for (const p of [handlerPath, modelPath, dbPath, authPath, errorsPath, typesPath]) {
        delete require.cache[p];
    }
    dbMod = require(dbPath);
    modelMod = require(modelPath);
    const handlerMod = require(handlerPath);
    handlerMod.applyHandlers({
        Route(name: string, _path: string, Cls: new () => any) {
            routes.set(name, Cls);
        },
    });
} finally {
    Module._load = originalLoad;
}

(globalThis as any).Hydro = {
    model: {
        userbind: {
            async listSchools(_domainId: string) {
                callStats.listSchools += 1;
                return [
                    { _id: schoolA, name: '计算机学院' },
                    { _id: schoolB, name: '软件学院' },
                ];
            },
            async listUserGroups() {
                callStats.listUserGroups += 1;
                return [];
            },
            async findStudentByUserId() {
                return null;
            },
            async findBoundStudentsByGroupIds(_domainId: string, groupIds: ObjectId[]) {
                callStats.findBoundStudentsByGroupIds += 1;
                const want = new Set(groupIds.map(String));
                return boundStudentsData.filter((s) =>
                    ((s.groupIds as ObjectId[]) || []).some((g) => want.has(String(g))),
                );
            },
            async findStudentsByGroupIds(_domainId: string, groupIds: ObjectId[]) {
                callStats.findStudentsByGroupIds += 1;
                const want = new Set(groupIds.map(String));
                return allStudentsData.filter((s) =>
                    ((s.groupIds as ObjectId[]) || []).some((g) => want.has(String(g))),
                );
            },
        },
    },
};

after(() => {
    (globalThis as any).Hydro = prevHydro;
    for (const p of [handlerPath, modelPath, dbPath, authPath, errorsPath, typesPath]) {
        delete require.cache[p];
    }
});

function makeActor(uid: number, opts: { privs?: number[]; perms?: bigint[] } = {}) {
    const privs = new Set(opts.privs || []);
    const perms = new Set(opts.perms || []);
    return {
        _id: uid,
        hasPriv: (p: number) => privs.has(p),
        hasPerm: (p: bigint) => perms.has(p),
    };
}

function makeRequestDoc(idx: number, overrides: Record<string, any> = {}): AnyDoc {
    const baseTime = new Date('2026-10-01T00:00:00Z').getTime();
    return {
        _id: new ObjectId(),
        domainId,
        kind: 'files',
        ownerUid: 10,
        collaboratorUids: [],
        schoolId: schoolA,
        groupIds: [groupA1],
        title: `Collect #${idx}`,
        description: '',
        slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
        dueAt: new Date(baseTime + 86_400_000 * 30),
        status: 'published',
        revision: 1,
        maxFileBytes: 1024 * 1024,
        maxTotalBytes: 2 * 1024 * 1024,
        maxFiles: 2,
        fileNameTemplate: '{originalName}',
        packLayout: 'nested',
        courseRef: null,
        requireCourseExamComplete: false,
        createdAt: new Date(baseTime + idx * 1000),
        updatedAt: new Date(baseTime + idx * 1000),
        publishedAt: new Date(baseTime + idx * 1000),
        closedAt: null,
        archivedAt: null,
        lastNudgeAt: null,
        lastNudgeBy: 0,
        ...overrides,
    };
}

function resetStats() {
    callStats = {
        reqFind: 0,
        reqCount: 0,
        subFind: 0,
        subAggregate: 0,
        fileFindOne: 0,
        fileAggregate: 0,
        listSchools: 0,
        listUserGroups: 0,
        findBoundStudentsByGroupIds: 0,
        findStudentsByGroupIds: 0,
        trainingGetMulti: 0,
        signingProgressCalled: 0,
    };
}

describe('PERF-169: AdminCollectListHandler pagination, status filtering, index, and O(1) batch aggregation', () => {
    beforeEach(() => {
        reqDocs = [];
        subDocs = [];
        fileDocs = [];
        createdIndexes = [];
        resetStats();
        boundStudentsData = [
            { _id: new ObjectId(), schoolId: schoolA, groupIds: [groupA1], boundUserId: 101, studentId: '2026001', realName: '甲' },
            { _id: new ObjectId(), schoolId: schoolA, groupIds: [groupA1, groupA2], boundUserId: 102, studentId: '2026002', realName: '乙' },
            { _id: new ObjectId(), schoolId: schoolA, groupIds: [groupA2], boundUserId: 103, studentId: '2026003', realName: '丙' },
            { _id: new ObjectId(), schoolId: schoolB, groupIds: [groupB1], boundUserId: 201, studentId: '2026101', realName: '丁' },
        ];
        allStudentsData = [
            ...boundStudentsData,
            { _id: new ObjectId(), schoolId: schoolA, groupIds: [groupA1], boundUserId: null, studentId: '2026004', realName: '未绑定' },
        ];
    });

    it('creates { domainId: 1, updatedAt: -1 } index on collect.requests in ensureIndexes()', async () => {
        await dbMod.ensureIndexes();
        const hasUpdatedAtIdx = createdIndexes.some(
            (idx) =>
                idx.coll === 'collect.requests'
                && Object.keys(idx.keys).length === 2
                && idx.keys.domainId === 1
                && idx.keys.updatedAt === -1,
        );
        assert.equal(hasUpdatedAtIdx, true, 'collect.requests must create { domainId: 1, updatedAt: -1 } index');
    });

    it('paginates 120 historical collections with O(1) batch queries and skips unused catalog/progress/duplicate scans', async () => {
        // 100 regular file collections (60 published, 20 closed, 20 archived) + 20 signing collections (10 published, 10 archived)
        for (let i = 1; i <= 100; i += 1) {
            const status = i <= 60 ? 'published' : i <= 80 ? 'closed' : 'archived';
            const doc = makeRequestDoc(i, {
                status,
                schoolId: i % 2 === 0 ? schoolB : schoolA,
                groupIds: i % 2 === 0 ? [groupB1] : [groupA1, groupA2],
            });
            reqDocs.push(doc);
            if (i === 100 || i === 99) {
                subDocs.push({
                    _id: new ObjectId(),
                    domainId,
                    requestId: doc._id,
                    uid: i % 2 === 0 ? 201 : 101,
                    status: 'submitted',
                    currentFiles: [],
                });
            }
        }
        for (let i = 101; i <= 120; i += 1) {
            const status = i <= 110 ? 'published' : 'archived';
            const doc = makeRequestDoc(i, {
                kind: 'signing',
                status,
                schoolId: schoolA,
                groupIds: [groupA1],
            });
            reqDocs.push(doc);
            if (i === 120) {
                const signedStudent = allStudentsData[0];
                const fileId = 'signed-file-120';
                subDocs.push({
                    _id: new ObjectId(),
                    domainId,
                    requestId: doc._id,
                    kind: 'signing',
                    studentRecordId: signedStudent._id,
                    uid: 101,
                    status: 'submitted',
                    currentFiles: [{ slotId: 'signature', fileId, originalName: 's.pdf', size: 10, sha256: 'a'.repeat(64), ext: 'pdf' }],
                    signing: { generation: 0, signedGeneration: 0, acceptedFileIds: [fileId] },
                });
                fileDocs.push({
                    _id: new ObjectId(),
                    domainId,
                    requestId: doc._id,
                    fileId,
                    uid: 101,
                });
            }
        }
        // Add another domain's doc to verify multi-domain isolation
        reqDocs.push(makeRequestDoc(999, { domainId: otherDomainId }));

        const ListCls = routes.get('admin_collect')!;
        const admin = makeActor(1, { privs: [PRIV.PRIV_EDIT_SYSTEM, PRIV.PRIV_USER_PROFILE] });

        // Default page 1 (50 items)
        const h1 = new ListCls();
        h1.user = admin;
        await h1.get();

        assert.equal(h1.response.body.requests.length, 50);
        assert.equal(h1.response.body.total, 120);
        assert.equal(h1.response.body.page, 1);
        assert.equal(h1.response.body.limit, 50);
        assert.equal(h1.response.body.pageCount, 3);
        assert.equal(h1.response.body.status, 'all');
        assert.equal(h1.response.body.requests[0].title, 'Collect #120');
        assert.equal(h1.response.body.requests[0].submitted, 1);
        assert.equal(h1.response.body.requests[0].total, 3, 'signing total includes bound + unbound students in groupA1');
        assert.equal(h1.response.body.requests[0].hasSubmissions, true);
        assert.equal(h1.response.body.requests[0].hasFiles, true);

        // Verify O(1) queries instead of O(3N) N+1 fanout!
        assert.equal(callStats.listSchools, 1);
        assert.equal(callStats.listUserGroups, 0, 'list view must not load all user groups');
        assert.equal(callStats.trainingGetMulti, 0, 'list view must not load 100 course DAGs');
        assert.equal(callStats.findBoundStudentsByGroupIds, 1, 'must batch bound students in a single userbind query');
        assert.equal(callStats.findStudentsByGroupIds, 1, 'must batch signing students in a single userbind query');
        assert.equal(callStats.subAggregate, 1, 'must batch file submission counts in a single aggregation');
        assert.equal(callStats.fileAggregate, 2, 'at most 1 aggregation for files + 1 for signing accepted files');
        assert.equal(callStats.fileFindOne, 0, 'must never fan out per-request filesColl.findOne');
        assert.equal(callStats.signingProgressCalled, 0, 'must never invoke heavy signingProgress on list');

        // Explicit page=2 & limit=20 & status=active (excludes 30 archived => 90 active)
        resetStats();
        const h2 = new ListCls();
        h2.user = admin;
        h2.request.query = { page: '2', limit: '20', status: 'active' };
        await h2.get();
        assert.equal(h2.response.body.total, 90);
        assert.equal(h2.response.body.page, 2);
        assert.equal(h2.response.body.limit, 20);
        assert.equal(h2.response.body.pageCount, 5);
        assert.equal(h2.response.body.status, 'active');
        assert.equal(h2.response.body.requests.length, 20);
        assert.ok(h2.response.body.requests.every((r: any) => r.status !== 'archived'));

        // Status=archived returns only archived (30 total)
        resetStats();
        const h3 = new ListCls();
        h3.user = admin;
        await h3.get(domainId, 1, 500, 'archived'); // limit clamped to 100
        assert.equal(h3.response.body.total, 30);
        assert.equal(h3.response.body.limit, modelMod.ADMIN_COLLECT_MAX_PAGE_SIZE);
        assert.equal(h3.response.body.requests.length, 30);
        assert.ok(h3.response.body.requests.every((r: any) => r.status === 'archived'));

        // Invalid page / status fails closed
        const hBad = new ListCls();
        hBad.user = admin;
        await assert.rejects(hBad.get(domainId, 0, 20, 'all'), { name: 'CollectFileRejectedError' });
        await assert.rejects(hBad.get(domainId, 1, 20, 'bogus'), { name: 'CollectFileRejectedError' });
    });

    it('preserves exact submitted/total/hasSubmissions/hasFiles semantics for overlapping groups, left-group leavers, draft files, and visibility scopes', async () => {
        const reqOverlap = makeRequestDoc(1, {
            schoolId: schoolA,
            groupIds: [groupA1, groupA2], // students 101, 102 (in both), 103 => 3 unique due students
            ownerUid: 10,
        });
        const reqDraftFile = makeRequestDoc(2, {
            schoolId: schoolA,
            groupIds: [groupA1], // students 101, 102 => 2 unique due students
            ownerUid: 10,
        });
        const reqSigningHidden = makeRequestDoc(3, {
            kind: 'signing',
            schoolId: schoolA,
            groupIds: [groupA1],
            ownerUid: 1,
            collaboratorUids: [],
        });
        const reqSigningShared = makeRequestDoc(4, {
            kind: 'signing',
            schoolId: schoolA,
            groupIds: [groupA1],
            ownerUid: 1,
            collaboratorUids: [5],
        });
        reqDocs.push(reqOverlap, reqDraftFile, reqSigningHidden, reqSigningShared);

        // On reqOverlap: 102 submitted (in audience) + 999 submitted (left group)
        subDocs.push(
            { _id: new ObjectId(), domainId, requestId: reqOverlap._id, uid: 102, status: 'submitted', currentFiles: [] },
            { _id: new ObjectId(), domainId, requestId: reqOverlap._id, uid: 999, status: 'submitted', currentFiles: [] },
        );
        // On reqDraftFile: 101 uploaded a draft file (not yet confirmed)
        subDocs.push({ _id: new ObjectId(), domainId, requestId: reqDraftFile._id, uid: 101, status: 'draft', currentFiles: [] });
        fileDocs.push({ _id: new ObjectId(), domainId, requestId: reqDraftFile._id, fileId: 'draft-f1', uid: 101 });

        const ListCls = routes.get('admin_collect')!;
        // Domain manager (PERM_MANAGE_COLLECT without PRIV_EDIT_SYSTEM) sees files + shared signing, NOT hidden signing
        const manager = makeActor(5, { perms: [PERM.PERM_MANAGE_COLLECT], privs: [PRIV.PRIV_USER_PROFILE] });
        const h = new ListCls();
        h.user = manager;
        await h.get();

        assert.equal(h.response.body.total, 3);
        const byTitle = new Map<string, any>(h.response.body.requests.map((r: any) => [r.title, r]));
        assert.equal(byTitle.has('Collect #3'), false, 'non-system manager must not see unshared signing request');
        assert.equal(byTitle.has('Collect #4'), true, 'manager listed as collaborator must see shared signing request');

        const overlap = byTitle.get('Collect #1');
        assert.equal(overlap.total, 3, 'student in both groupA1 and groupA2 must be deduplicated');
        assert.equal(overlap.submitted, 1, 'leaver uid 999 must not count toward due submitted');
        assert.equal(overlap.hasSubmissions, true);
        assert.equal(overlap.hasFiles, true);

        const draftFile = byTitle.get('Collect #2');
        assert.equal(draftFile.total, 2);
        assert.equal(draftFile.submitted, 0);
        assert.equal(draftFile.hasSubmissions, false);
        assert.equal(draftFile.hasFiles, true, 'draft file in filesColl must set hasFiles=true');
    });
});

describe('PERF-170: annotateProgressDuplicates O(K log K) single sort and bounded duplicateStudentIds', () => {
    it('sorts each sha256 bucket once, bounds duplicateStudentIds, preserves accurate duplicateCount for K=800', () => {
        const sharedHash = 'a'.repeat(64);
        const smallHash = 'b'.repeat(64);
        const uniqueHash = 'c'.repeat(64);
        const rows = [];
        for (let i = 0; i < 800; i += 1) {
            rows.push({
                uid: 1000 + i,
                studentId: `S${String(800 - i).padStart(4, '0')}`,
                realName: `学生${i}`,
                status: 'submitted' as const,
                submittedAt: new Date(),
                leftGroup: false,
                currentFiles: [
                    {
                        slotId: 's1',
                        fileId: `f-${i}`,
                        originalName: 'report.pdf',
                        size: 1024,
                        sha256: sharedHash,
                        ext: 'pdf' as const,
                    },
                ],
            });
        }
        // Small 3-student duplicate bucket + self-duplicate file on row 800 + unique file on row 803
        for (let j = 0; j < 3; j += 1) {
            rows.push({
                uid: 3000 + j,
                studentId: `T000${3 - j}`,
                realName: `小组成员${j}`,
                status: 'submitted' as const,
                submittedAt: new Date(),
                leftGroup: false,
                currentFiles: [
                    { slotId: 's1', fileId: `sm-${j}-a`, originalName: 'a.pdf', size: 10, sha256: smallHash, ext: 'pdf' as const },
                    ...(j === 0 ? [{ slotId: 's2', fileId: 'sm-0-b', originalName: 'b.pdf', size: 10, sha256: smallHash, ext: 'pdf' as const }] : []),
                ],
            });
        }
        rows.push({
            uid: 4000,
            studentId: 'U0001',
            realName: '唯一提交',
            status: 'submitted' as const,
            submittedAt: new Date(),
            leftGroup: false,
            currentFiles: [
                { slotId: 's1', fileId: 'u-1', originalName: 'u1.pdf', size: 10, sha256: uniqueHash, ext: 'pdf' as const },
                { slotId: 's2', fileId: 'u-2', originalName: 'u2.pdf', size: 10, sha256: uniqueHash, ext: 'pdf' as const },
            ],
        });

        let compareCalls = 0;
        const origLocaleCompare = String.prototype.localeCompare;
        String.prototype.localeCompare = function (...args: any[]) {
            compareCalls += 1;
            return origLocaleCompare.apply(this, args as any);
        };

        let result: ReturnType<typeof modelMod.annotateProgressDuplicates>;
        let elapsedMs: number;
        try {
            const start = performance.now();
            result = modelMod.annotateProgressDuplicates(rows);
            elapsedMs = performance.now() - start;
        } finally {
            String.prototype.localeCompare = origLocaleCompare;
        }

        // O(K log K) for K=800 is ~8,000 comparisons; old O(K^2 log K) was ~6,100,000!
        assert.ok(compareCalls < 25_000, `expected O(K log K) localeCompare calls (<25k), got ${compareCalls}`);
        assert.ok(elapsedMs < 200, `expected fast annotation (<200ms), got ${elapsedMs.toFixed(1)}ms`);

        const limit = modelMod.COLLECT_DUPLICATE_STUDENT_IDS_LIMIT;
        // Row with S0001 (lexicographically smallest) must exclude itself and get S0002..S0021
        const rowS0001 = result.find((r) => r.studentId === 'S0001')!;
        assert.equal(rowS0001.currentFiles[0].duplicateCount, 800);
        assert.equal(rowS0001.currentFiles[0].duplicateStudentIds.length, limit);
        assert.equal(rowS0001.currentFiles[0].duplicateStudentIds[0], 'S0002');
        assert.equal(rowS0001.currentFiles[0].duplicateStudentIds[limit - 1], `S${String(limit + 1).padStart(4, '0')}`);

        // Row with S0800 (lexicographically largest) must get S0001..S0020
        const rowS0800 = result.find((r) => r.studentId === 'S0800')!;
        assert.equal(rowS0800.currentFiles[0].duplicateCount, 800);
        assert.equal(rowS0800.currentFiles[0].duplicateStudentIds.length, limit);
        assert.equal(rowS0800.currentFiles[0].duplicateStudentIds[0], 'S0001');
        assert.equal(rowS0800.currentFiles[0].duplicateStudentIds[limit - 1], `S${String(limit).padStart(4, '0')}`);

        // Small 3-student bucket keeps exact full sorted peer list
        const rowT3 = result.find((r) => r.studentId === 'T0003')!;
        assert.equal(rowT3.currentFiles[0].duplicateCount, 3);
        assert.deepEqual(rowT3.currentFiles[0].duplicateStudentIds, ['T0001', 'T0002']);

        // Same student uploading same sha256 twice is NOT a duplicate with self
        const rowUnique = result.find((r) => r.studentId === 'U0001')!;
        assert.equal(rowUnique.currentFiles[0].duplicateCount, 1);
        assert.deepEqual(rowUnique.currentFiles[0].duplicateStudentIds, []);
    });
});

describe('PERF-171: loadUploadBody streams tempPath in 64 KiB chunks with bounded RSS', () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'b9-collect-upload-'));
    });

    after(async () => {
        if (tempDir) await rm(tempDir, { recursive: true, force: true });
    });

    it('streams header, sha256, and size accurately for small, empty, and missing inputs without retaining large buffers', async () => {
        const shortPath = join(tempDir, 'short.bin');
        await writeFile(shortPath, Buffer.from('%PDF'));
        const shortRes = await modelMod.loadUploadBody(undefined, shortPath);
        assert.deepEqual(Buffer.from(shortRes.header), Buffer.from('%PDF'));
        assert.equal(shortRes.size, 4);
        assert.equal(shortRes.sha256, createHash('sha256').update('%PDF').digest('hex'));
        assert.equal(shortRes.body, shortPath);

        const emptyPath = join(tempDir, 'empty.bin');
        await writeFile(emptyPath, Buffer.alloc(0));
        const emptyRes = await modelMod.loadUploadBody(undefined, emptyPath);
        assert.equal(emptyRes.header.length, 0);
        assert.equal(emptyRes.size, 0);
        assert.equal(emptyRes.sha256, createHash('sha256').digest('hex'));

        await assert.rejects(modelMod.loadUploadBody(undefined, undefined), { name: 'CollectFileRejectedError' });
    });

    it('handles 20 concurrent 30 MiB tempPath reads with bounded RSS growth and exact magic/sha256', async () => {
        const fileSize = 30 * 1024 * 1024;
        const bigPath = join(tempDir, 'report-30m.pdf');
        const expectedHash = createHash('sha256');
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        const firstChunk = Buffer.from(chunk);
        Buffer.from('%PDF-1.7').copy(firstChunk, 0);

        const fh = await open(bigPath, 'w');
        try {
            const totalChunks = fileSize / chunk.length;
            for (let i = 0; i < totalChunks; i += 1) {
                const slice = i === 0 ? firstChunk : chunk;
                await fh.write(slice);
                expectedHash.update(slice);
            }
        } finally {
            await fh.close();
        }
        const digest = expectedHash.digest('hex');

        let timerTicks = 0;
        const interval = setInterval(() => {
            timerTicks += 1;
        }, 5);

        const beforeRss = process.memoryUsage().rss;
        let peakDelta = 0;
        let results: Array<Awaited<ReturnType<typeof modelMod.loadUploadBody>>>;
        try {
            results = await Promise.all(
                Array.from({ length: 20 }, async () => {
                    const res = await modelMod.loadUploadBody(undefined, bigPath);
                    const delta = process.memoryUsage().rss - beforeRss;
                    if (delta > peakDelta) peakDelta = delta;
                    return res;
                }),
            );
        } finally {
            clearInterval(interval);
        }

        assert.equal(results.length, 20);
        for (const res of results) {
            assert.equal(res.size, fileSize);
            assert.equal(res.sha256, digest);
            assert.deepEqual(Buffer.from(res.header), Buffer.from('%PDF-1.7'));
            assert.equal(res.header.byteLength, 8);
            assert.equal(res.header.buffer.byteLength, 8, 'header must use a dedicated 8-byte ArrayBuffer without retaining a 30 MiB buffer');
            assert.equal(res.body, bigPath);
        }
        // 20 * 30 MiB full readFile would allocate >= 600 MiB; streaming 64 KiB chunks stays far under 128 MiB.
        assert.ok(
            peakDelta < 128 * 1024 * 1024,
            `expected bounded RSS delta (<128 MiB), got ${(peakDelta / (1024 * 1024)).toFixed(1)} MiB`,
        );
        assert.ok(timerTicks >= 1, 'event loop must stay responsive between streaming chunks');
    });
});
