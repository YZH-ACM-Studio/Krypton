import { readFileSync } from 'node:fs';
import { createRequire, type Module as NodeModule } from 'node:module';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERM, PRIV } from '@hydrooj/common/permission';
import { presentHydroErrorEnvelope } from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { shouldSkipManagedContainerPreload, shouldSkipProblemAclPreload } from '../../krypton-permits/src/preload';
import { PermissionError, PrivilegeError, ProblemStructureConflictError, ValidationError } from '../src/error';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

const DOMAIN = 'school-a';
const TYPE_PROBLEM = 10;
const TYPE_CONTEST = 30;
const TYPE_TRAINING = 40;

const PUB_MAP_1 = new ObjectId('677000000000000000000001');
const PUB_MAP_2 = new ObjectId('677000000000000000000002');
const DRAFT_MAP = new ObjectId('677000000000000000000003');
const TEACHER_MAP = new ObjectId('677000000000000000000004');

const PUB_NODE_1 = new ObjectId('677100000000000000000001');
const PUB_NODE_2 = new ObjectId('677100000000000000000002');
const DRAFT_NODE = new ObjectId('677100000000000000000003');
const TEACHER_NODE = new ObjectId('677100000000000000000004');
const PUB_ROOT_1 = new ObjectId('677100000000000000000099');

interface StoredProblem {
    _id: ObjectId;
    domainId: string;
    docType: number;
    docId: number;
    pid: string;
    owner: number;
    maintainer: number[];
    title: string;
    content: string;
    tag: string[];
    hidden: boolean;
    problemKind?: string;
    authoringMode?: 'managed';
    pidNamespaceId?: string;
    sourceMeta?: { template: string; year?: number };
    managedAuthoring?: {
        workingTitle: string;
        selectedMindmapNodeIds: ObjectId[];
        metadataStatus: 'draft' | 'confirmed';
    };
    knowledgeNodeIds?: ObjectId[];
    knowledgeMapId?: ObjectId;
    schoolBank?: { sharedBy: number; sharedAt: Date };
    structureRevision?: number;
    archivedAt?: Date;
    config?: unknown;
    data?: Array<{ name: string }>;
    aclWriteClaim?: Record<string, unknown>;
}

const storedProblems = new Map<number, StoredProblem>();
const storedUsers = new Map<number, Record<string, unknown>>();
const oplogRows: Record<string, unknown>[] = [];
const busEvents: Array<{ event: string; args: unknown[]; mode?: 'emit' | 'parallelAllSettled'; activeClaim?: Record<string, unknown> | null }> = [];
const teacherMindmapPointers = new Map<string, number[]>();

function clone<T>(v: T): T {
    if (v instanceof ObjectId) return new ObjectId(v.toHexString()) as T;
    if (v instanceof Date) return new Date(v.getTime()) as T;
    if (Array.isArray(v)) return v.map((item) => clone(item)) as T;
    if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = clone(val);
        return out as T;
    }
    return v;
}

function getByPath(doc: Record<string, unknown>, key: string): unknown {
    if (!key.includes('.')) return doc[key];
    return key.split('.').reduce<unknown>(
        (cur, part) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined),
        doc,
    );
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$and' && Array.isArray(expected)) {
            if (!expected.every((part) => matchesFilter(doc, part as Record<string, unknown>))) return false;
            continue;
        }
        if (key === '$or' && Array.isArray(expected)) {
            if (!expected.some((part) => matchesFilter(doc, part as Record<string, unknown>))) return false;
            continue;
        }
        const actual = getByPath(doc, key);
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
            continue;
        }
        if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
            const expr = expected as Record<string, unknown>;
            if ('$exists' in expr && Boolean(expr.$exists) !== (actual !== undefined)) return false;
            if ('$eq' in expr) {
                const eqVal = expr.$eq;
                const same = eqVal instanceof ObjectId && actual instanceof ObjectId ? actual.equals(eqVal) : actual === eqVal;
                if (!same) return false;
            }
            if ('$ne' in expr) {
                const neVal = expr.$ne;
                const same = neVal instanceof ObjectId && actual instanceof ObjectId ? actual.equals(neVal) : actual === neVal;
                if (same) return false;
            }
            if ('$in' in expr && Array.isArray(expr.$in)) {
                const matched = expr.$in.some((item) => {
                    if (item === null && actual === undefined) return true;
                    return item instanceof ObjectId && actual instanceof ObjectId ? actual.equals(item) : actual === item;
                });
                if (!matched) return false;
            }
            if ('$nin' in expr && Array.isArray(expr.$nin)) {
                const matched = expr.$nin.some((item) =>
                    item instanceof ObjectId && actual instanceof ObjectId ? actual.equals(item) : actual === item,
                );
                if (matched) return false;
            }
            continue;
        }
        if (Array.isArray(expected)) {
            if (!Array.isArray(actual) || actual.length !== expected.length) return false;
            const sameArray = expected.every((item, idx) => {
                const a = actual[idx];
                if (item instanceof ObjectId && a instanceof ObjectId) return item.equals(a);
                if (item instanceof Date && a instanceof Date) return item.getTime() === a.getTime();
                return a === item;
            });
            if (!sameArray) return false;
            continue;
        }
        if (Array.isArray(actual)) {
            const matched = actual.some((item) =>
                expected instanceof ObjectId && item instanceof ObjectId ? item.equals(expected) : item === expected,
            );
            if (!matched) return false;
            continue;
        }
        if (actual !== expected) return false;
    }
    return true;
}

function setByPath(doc: Record<string, unknown>, key: string, value: unknown): void {
    if (!key.includes('.')) {
        doc[key] = value;
        return;
    }
    const parts = key.split('.');
    let cursor: Record<string, unknown> = doc;
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
        cursor = cursor[part] as Record<string, unknown>;
    }
    cursor[parts[parts.length - 1]] = value;
}

function deleteByPath(doc: Record<string, unknown>, key: string): void {
    if (!key.includes('.')) {
        delete doc[key];
        return;
    }
    const parts = key.split('.');
    let cursor: Record<string, unknown> = doc;
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!cursor[part] || typeof cursor[part] !== 'object') return;
        cursor = cursor[part] as Record<string, unknown>;
    }
    delete cursor[parts[parts.length - 1]];
}

function applyUpdate(doc: Record<string, unknown>, update: Record<string, unknown>): void {
    const $set = update.$set as Record<string, unknown> | undefined;
    if ($set) {
        for (const [k, v] of Object.entries($set)) setByPath(doc, k, v);
    }
    const $inc = update.$inc as Record<string, number> | undefined;
    if ($inc) {
        for (const [k, delta] of Object.entries($inc)) {
            setByPath(doc, k, Number(getByPath(doc, k) || 0) + delta);
        }
    }
    const $unset = update.$unset as Record<string, unknown> | undefined;
    if ($unset) {
        for (const k of Object.keys($unset)) deleteByPath(doc, k);
    }
}

class FakeUser {
    _id: number;
    uname: string;
    role: string;
    _problemAclDomainId = DOMAIN;
    _problemAclLoaded = true;
    _pidNamespaceAclDomainId = DOMAIN;
    _pidNamespaceAclLoaded = true;
    _permitPids = new Set<number>();
    _authoredPids = new Set<number>();
    _maintainedPids = new Set<number>();
    _dataContributionPids = new Set<number>();
    _tagContributionPids = new Set<number>();
    _aclFencedPids = new Set<number>();
    _ownsLegacyProblems = false;
    _managedContainerPids = new Set<number>();
    _pidNamespaceAuthorIds = new Set<string>();
    _pidNamespaceManagerIds = new Set<string>();
    _pidNamespaceEditAllIds = new Set<string>();
    private readonly privs: Set<number>;
    private readonly perms: Set<bigint>;

    constructor(uid: number, options: {
        uname?: string;
        admin?: boolean;
        privs?: number[];
        perms?: bigint[];
        ownsLegacyProblems?: boolean;
    } = {}) {
        this._id = uid;
        this.uname = options.uname || `user-${uid}`;
        this.role = options.admin ? 'root' : 'default';
        this.privs = new Set([PRIV.PRIV_USER_PROFILE, ...(options.privs || [])]);
        if (options.admin) this.privs.add(PRIV.PRIV_EDIT_SYSTEM);
        this.perms = new Set(options.perms || []);
        this._ownsLegacyProblems = Boolean(options.ownsLegacyProblems);
    }

    hasPriv(...wanted: number[]): boolean {
        return wanted.some((priv) => this.privs.has(priv));
    }

    hasPerm(...wanted: bigint[]): boolean {
        return wanted.some((perm) => this.privs.has(PRIV.PRIV_EDIT_SYSTEM) || this.perms.has(perm));
    }

    own(doc: { owner: number; maintainer?: number[] }): boolean {
        return doc.owner === this._id || (doc.maintainer || []).includes(this._id);
    }
}

const nodeCatalog: Record<string, {
    id: string;
    mapId: string;
    mapTitle: string;
    publicVisibility: 'public' | 'teachers_only' | 'draft';
    kind: 'public' | 'teacher';
    topic: string;
    label: string;
    tags: string[];
    inheritedTags: string[];
    depth: number;
    parentId: string | null;
    order: number;
}> = {
    [PUB_ROOT_1.toHexString()]: {
        id: PUB_ROOT_1.toHexString(),
        mapId: PUB_MAP_1.toHexString(),
        mapTitle: '算法导图',
        publicVisibility: 'public',
        kind: 'public',
        topic: '算法导图',
        label: '算法导图',
        tags: [],
        inheritedTags: [],
        depth: 0,
        parentId: null,
        order: 0,
    },
    [PUB_NODE_1.toHexString()]: {
        id: PUB_NODE_1.toHexString(),
        mapId: PUB_MAP_1.toHexString(),
        mapTitle: '算法导图',
        publicVisibility: 'public',
        kind: 'public',
        topic: '动态规划',
        label: '算法导图 / 动态规划',
        tags: ['动态规划'],
        inheritedTags: ['动态规划'],
        depth: 1,
        parentId: PUB_ROOT_1.toHexString(),
        order: 1,
    },
    [PUB_NODE_2.toHexString()]: {
        id: PUB_NODE_2.toHexString(),
        mapId: PUB_MAP_2.toHexString(),
        mapTitle: '数据结构导图',
        publicVisibility: 'teachers_only',
        kind: 'public',
        topic: '线段树',
        label: '数据结构导图 / 线段树',
        tags: ['线段树'],
        inheritedTags: ['树结构', '线段树'],
        depth: 2,
        parentId: PUB_MAP_2.toHexString(),
        order: 1,
    },
    [DRAFT_NODE.toHexString()]: {
        id: DRAFT_NODE.toHexString(),
        mapId: DRAFT_MAP.toHexString(),
        mapTitle: '草稿导图',
        publicVisibility: 'draft',
        kind: 'public',
        topic: '草稿节点',
        label: '草稿导图 / 草稿节点',
        tags: ['草稿'],
        inheritedTags: ['草稿'],
        depth: 1,
        parentId: DRAFT_MAP.toHexString(),
        order: 1,
    },
    [TEACHER_NODE.toHexString()]: {
        id: TEACHER_NODE.toHexString(),
        mapId: TEACHER_MAP.toHexString(),
        mapTitle: '教师私有图',
        publicVisibility: 'draft',
        kind: 'teacher',
        topic: '私有节点a',
        label: '教师私有图 / 私有节点a',
        tags: [],
        inheritedTags: [],
        depth: 1,
        parentId: TEACHER_MAP.toHexString(),
        order: 1,
    },
};

function makeMindmapConflict(message: string) {
    const err = new Error(message);
    err.name = 'MindmapConflictError';
    return err;
}

const mindmapServiceStub = {
    async hasPublishedPublicMindmapNode(knowledgeNodeIds: unknown): Promise<boolean> {
        if (!Array.isArray(knowledgeNodeIds) || !knowledgeNodeIds.length) return false;
        return knowledgeNodeIds.some((raw) => {
            const hex = raw instanceof ObjectId ? raw.toHexString() : String(raw || '').toLowerCase();
            const entry = nodeCatalog[hex];
            return Boolean(entry && entry.kind === 'public' && (entry.publicVisibility === 'public' || entry.publicVisibility === 'teachers_only'));
        });
    },
    async materializeKnowledgeMindmapTags(
        nodeIdsInput: unknown,
        options: { required?: boolean; requirePublished?: boolean; actor?: unknown } = {},
    ) {
        const list = Array.isArray(nodeIdsInput) ? nodeIdsInput : [];
        const uniqueHex = [...new Set(list.map((v) => (v instanceof ObjectId ? v.toHexString() : String(v).trim().toLowerCase())).filter(Boolean))].sort();
        if (options.required && !uniqueHex.length) {
            throw new ValidationError('knowledgeNodeIds');
        }
        const mapIds = new Set<string>();
        const tags: string[] = [];
        const nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }> = [];
        for (const hex of uniqueHex) {
            const entry = nodeCatalog[hex];
            if (!entry) throw makeMindmapConflict(`导图节点 ${hex} 不存在`);
            if (entry.kind !== 'public') throw makeMindmapConflict('题目规范挂载仅允许选择公共导图节点');
            if (options.requirePublished && entry.publicVisibility === 'draft') {
                throw makeMindmapConflict('草稿状态的公共导图节点不可用于已发布题目');
            }
            mapIds.add(entry.mapId);
            nodePaths.push({ id: entry.id, mapId: entry.mapId, mapTitle: entry.mapTitle, label: entry.label });
            for (const tag of entry.inheritedTags) {
                if (!tags.includes(tag)) tags.push(tag);
            }
        }
        return {
            nodeIds: uniqueHex.map((hex) => new ObjectId(hex)),
            mapIds: [...mapIds].sort().map((hex) => new ObjectId(hex)),
            nodePaths,
            tags,
        };
    },
    async listPublishedPublicNodeOptions() {
        return Object.values(nodeCatalog)
            .filter((entry) => entry.kind === 'public' && (entry.publicVisibility === 'public' || entry.publicVisibility === 'teachers_only'))
            .map((entry) => ({
                id: entry.id,
                mapId: entry.mapId,
                mapTitle: entry.mapTitle,
                publicVisibility: entry.publicVisibility,
                ownerUid: null,
                parentId: entry.parentId,
                topic: entry.topic,
                label: entry.label,
                tags: [...entry.tags],
                inheritedTags: [...entry.inheritedTags],
                depth: entry.depth,
                order: entry.order,
            }));
    },
    async listPublicMindmaps() {
        return [
            { _id: PUB_MAP_1, kind: 'public', title: '算法导图', publicVisibility: 'public', rootNodeId: PUB_ROOT_1, order: 0 },
            { _id: PUB_MAP_2, kind: 'public', title: '数据结构导图', publicVisibility: 'teachers_only', rootNodeId: PUB_MAP_2, order: 1 },
        ];
    },
};

const virtualAccountStub = {
    isVirtualAccountDoc(udoc: unknown): boolean {
        return Boolean(udoc && typeof udoc === 'object' && (udoc as { isVirtual?: unknown }).isVirtual === true);
    },
    parseVirtualAccountUid(raw: unknown, field = 'virtualOwnerUid'): number | null {
        if (raw === undefined || raw === null || raw === '') return null;
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
        if (!Number.isSafeInteger(n) || n <= 0) throw new ValidationError(field);
        return n;
    },
    toVirtualAccountSummary(view: { uid: number; uname: string; bio: string; active: boolean }) {
        return { uid: view.uid, uname: view.uname, bio: view.bio, active: view.active };
    },
    async getVirtualAccountByUid(uid: unknown) {
        const n = Number(uid);
        const doc = storedUsers.get(n);
        if (!doc || doc.isVirtual !== true) return null;
        return {
            uid: Number(doc._id),
            uname: String(doc.uname),
            bio: String(doc.bio || ''),
            active: doc.virtualDisabledAt == null,
            revision: Number(doc.virtualRevision || 1),
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            disabledAt: doc.virtualDisabledAt instanceof Date ? doc.virtualDisabledAt.toISOString() : null,
        };
    },
    async requireAssignableVirtualAccount(uid: unknown, field = 'ownerUid') {
        const view = await virtualAccountStub.getVirtualAccountByUid(uid);
        if (!view) throw new ValidationError(field);
        if (!view.active) throw new ValidationError(field);
        return view;
    },
};

const fakeDocColl = {
    find(filter: Record<string, unknown>) {
        const rows = () =>
            [...storedProblems.values()]
                .filter((doc) => matchesFilter(doc as unknown as Record<string, unknown>, filter))
                .map((doc) => clone(doc));
        return {
            project() {
                return { toArray: async () => rows() };
            },
            sort() {
                return this;
            },
            limit() {
                return this;
            },
            async toArray() {
                return rows();
            },
        };
    },
    async findOne(filter: Record<string, unknown>) {
        for (const doc of storedProblems.values()) {
            if (matchesFilter(doc as unknown as Record<string, unknown>, filter)) return clone(doc);
        }
        return null;
    },
    async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>) {
        for (const doc of storedProblems.values()) {
            if (matchesFilter(doc as unknown as Record<string, unknown>, filter)) {
                applyUpdate(doc as unknown as Record<string, unknown>, update);
                return clone(doc);
            }
        }
        return null;
    },
    async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
        for (const doc of storedProblems.values()) {
            if (matchesFilter(doc as unknown as Record<string, unknown>, filter)) {
                applyUpdate(doc as unknown as Record<string, unknown>, update);
                return { matchedCount: 1, modifiedCount: 1 };
            }
        }
        return { matchedCount: 0, modifiedCount: 0 };
    },
    async updateMany(filter: Record<string, unknown>, update: Record<string, unknown>) {
        let modified = 0;
        for (const doc of storedProblems.values()) {
            if (matchesFilter(doc as unknown as Record<string, unknown>, filter)) {
                applyUpdate(doc as unknown as Record<string, unknown>, update);
                modified++;
            }
        }
        return { matchedCount: modified, modifiedCount: modified };
    },
    async countDocuments(filter: Record<string, unknown>) {
        let count = 0;
        for (const doc of storedProblems.values()) {
            if (matchesFilter(doc as unknown as Record<string, unknown>, filter)) count++;
        }
        return count;
    },
    async distinct() {
        return [];
    },
    createIndex: async () => 'ok',
};

const savedHydro = (global as any).Hydro;
const savedCache = new Map<string, NodeModule | undefined>();

function stubModule(resolvedPath: string, exportsValue: unknown) {
    if (!savedCache.has(resolvedPath)) savedCache.set(resolvedPath, requireFromTest.cache[resolvedPath]);
    const normalized =
        exportsValue && typeof exportsValue === 'object' && !Object.hasOwn(exportsValue, '__esModule')
            ? { __esModule: true, ...(exportsValue as Record<string, unknown>) }
            : exportsValue;
    requireFromTest.cache[resolvedPath] = {
        id: resolvedPath,
        filename: resolvedPath,
        loaded: true,
        exports: normalized,
    } as NodeModule;
}

(global as any).Hydro = {
    ...(savedHydro || {}),
    model: {
        ...((savedHydro && savedHydro.model) || {}),
        mindmap: mindmapServiceStub,
        virtualAccount: virtualAccountStub,
        permits: {
            prepareProblemWriteClaim: async () => undefined,
            loadAclForUser: async () => ({
                permitPids: new Set<number>(),
                authoredPids: new Set<number>(),
                maintainedPids: new Set<number>(),
                dataContributionPids: new Set<number>(),
                tagContributionPids: new Set<number>(),
                fencedPids: new Set<number>(),
                ownsLegacyProblems: true,
                shareGrantPids: new Set<number>(),
            }),
            loadManagedContainerPids: async () => new Set<number>(),
            listProblemPermits: async () => [],
        },
        pidNamespaces: {
            loadAclForUser: async () => ({
                authorNamespaceIds: new Set<string>(),
                managerNamespaceIds: new Set<string>(),
                editAllNamespaceIds: new Set<string>(),
            }),
        },
        problemShareGrant: {
            loadActiveGrantedPidsForUser: async () => new Set<number>(),
        },
    },
    ui: (savedHydro && savedHydro.ui) || {},
    script: (savedHydro && savedHydro.script) || {},
    error: (savedHydro && savedHydro.error) || {},
    locales: (savedHydro && savedHydro.locales) || {},
    module:
        (savedHydro && savedHydro.module) ||
        new Proxy(
            {},
            {
                get(target: Record<string, any>, key: string) {
                    target[key] ||= {};
                    return target[key];
                },
            },
        ),
};

stubModule(requireFromTest.resolve('../src/service/db.ts'), {
    default: {
        collection(name: string) {
            if (name === 'user') {
                return {
                    async findOne(filter: Record<string, unknown>) {
                        for (const u of storedUsers.values()) {
                            if (matchesFilter(u, filter)) return clone(u);
                        }
                        return null;
                    },
                };
            }
            if (name === 'mindmap.nodes') {
                return {
                    async countDocuments() {
                        return 99; // Simulate teacher mindmap pointers present; lifecycle MUST NOT query or block on this!
                    },
                };
            }
            return {
                find: () => ({ sort: () => ({ toArray: async () => [] }), toArray: async () => [] }),
                findOne: async () => null,
                countDocuments: async () => 0,
                createIndex: async () => 'ok',
            };
        },
        ensureIndexes: async () => undefined,
    },
});
stubModule(requireFromTest.resolve('../src/model/document.ts'), {
    TYPE_PROBLEM,
    TYPE_CONTEST,
    TYPE_TRAINING,
    TYPE_PROBLEM_SOLUTION: 20,
    TYPE_DISCUSSION: 21,
    coll: fakeDocColl,
    collStatus: { countDocuments: async () => 0 },
    getMulti(domainId: string, docType: number, query: Record<string, unknown>) {
        return fakeDocColl.find({ domainId, docType, ...query });
    },
    async get(domainId: string, docType: number, docId: number) {
        return fakeDocColl.findOne({ domainId, docType, docId });
    },
    async set(domainId: string, docType: number, docId: number, $set?: Record<string, unknown>, $unset?: Record<string, unknown>) {
        await fakeDocColl.updateOne(
            { domainId, docType, docId },
            { ...($set ? { $set } : {}), ...($unset ? { $unset } : {}) },
        );
    },
});
stubModule(requireFromTest.resolve('../src/model/oplog.ts'), {
    async add(doc: Record<string, unknown>) {
        oplogRows.push(clone(doc));
        return new ObjectId();
    },
    coll: { updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }) },
});
stubModule(requireFromTest.resolve('../src/service/bus.ts'), {
    default: {
        on() {},
        emit(event: string, ...args: unknown[]) {
            busEvents.push({ event, args });
        },
        async parallel() {
            return undefined;
        },
        async serial() {
            return undefined;
        },
    },
    parallelAllSettled: async (event: string, ...args: unknown[]) => {
        const doc = args[0] as { docId?: number } | undefined;
        const stored = typeof doc?.docId === 'number' ? storedProblems.get(doc.docId) : undefined;
        busEvents.push({
            event,
            args,
            mode: 'parallelAllSettled',
            activeClaim: stored?.aclWriteClaim ? clone(stored.aclWriteClaim) : null,
        });
        return [];
    },
});
stubModule(requireFromTest.resolve('../src/model/storage.ts'), { default: {} });
stubModule(requireFromTest.resolve('../src/model/domain.ts'), {
    default: {
        async get(id: string) {
            return { _id: id, namespaces: {} };
        },
    },
});
stubModule(requireFromTest.resolve('../src/model/user.ts'), {
    default: {
        async getById(_domainId: string, uid: number) {
            const doc = storedUsers.get(uid);
            return doc ? clone(doc) : null;
        },
        async getList(_domainId: string, uids: number[]) {
            const out: Record<number, unknown> = {};
            for (const uid of uids) {
                const doc = storedUsers.get(uid);
                if (doc) out[uid] = clone(doc);
            }
            return out;
        },
    },
});
stubModule(requireFromTest.resolve('../src/model/problem-source-template.ts'), {
    async listManagedSourceTemplates() {
        return [];
    },
    async getManagedSourceTemplate() {
        throw new Error('not needed');
    },
});

for (const target of [
    '../src/model/problem-school-bank.ts',
    '../src/handler/problem-school-bank.ts',
    '../src/model/structured-problem-metadata.ts',
    '../src/model/managed-problem-authoring.ts',
    '../src/model/problem-lifecycle.ts',
    '../src/model/problem.ts',
]) {
    delete requireFromTest.cache[requireFromTest.resolve(target)];
}

const schoolBankModel = requireFromTest('../src/model/problem-school-bank.ts') as typeof import('../src/model/problem-school-bank');
const schoolBankHandlerModule = requireFromTest('../src/handler/problem-school-bank.ts') as typeof import('../src/handler/problem-school-bank');
const structuredMetadata = requireFromTest('../src/model/structured-problem-metadata.ts') as typeof import('../src/model/structured-problem-metadata');
const lifecycle = requireFromTest('../src/model/problem-lifecycle.ts') as typeof import('../src/model/problem-lifecycle');
const ProblemModel = (requireFromTest('../src/model/problem.ts') as { default: typeof import('../src/model/problem').default }).default;

after(() => {
    for (const [resolvedPath, previous] of savedCache.entries()) {
        if (previous) requireFromTest.cache[resolvedPath] = previous;
        else delete requireFromTest.cache[resolvedPath];
    }
    (global as any).Hydro = savedHydro;
});

beforeEach(() => {
    storedProblems.clear();
    storedUsers.clear();
    oplogRows.length = 0;
    busEvents.length = 0;
    teacherMindmapPointers.clear();

    storedUsers.set(2, { _id: 2, uname: 'root', priv: PRIV.PRIV_EDIT_SYSTEM | PRIV.PRIV_USER_PROFILE });
    storedUsers.set(10, { _id: 10, uname: '张老师', priv: PRIV.PRIV_USER_PROFILE });
    storedUsers.set(11, { _id: 11, uname: '李老师', priv: PRIV.PRIV_USER_PROFILE });
    storedUsers.set(100, { _id: 100, uname: '算法课程组', isVirtual: true, priv: 0, bio: '公共算法课程组', virtualDisabledAt: null, virtualRevision: 1 });
    storedUsers.set(101, {
        _id: 101,
        uname: '已停用课程组',
        isVirtual: true,
        priv: 0,
        bio: '',
        virtualDisabledAt: new Date('2026-01-01T00:00:00Z'),
        virtualRevision: 2,
    });
    storedUsers.set(12, { _id: 12, uname: '被封禁用户', priv: 0 });

    storedProblems.set(501, {
        _id: new ObjectId(),
        domainId: DOMAIN,
        docType: TYPE_PROBLEM,
        docId: 501,
        pid: 'P501',
        owner: 10,
        maintainer: [],
        title: '私有自建单选',
        content: '题面',
        tag: [],
        hidden: true,
        problemKind: 'single',
        knowledgeNodeIds: [],
        structureRevision: 1,
        config: {
            type: 'objective',
            score: 100,
            main: { options: ['A', 'B'], answerIndex: 0 },
            answers: { main: ['A', 100, { kind: 'single', choices: ['A', 'B'] }] },
            options: { main: ['A', 'B'] },
        },
    });
    storedProblems.set(502, {
        _id: new ObjectId(),
        domainId: DOMAIN,
        docType: TYPE_PROBLEM,
        docId: 502,
        pid: 'P502',
        owner: 10,
        maintainer: [],
        title: '托管编程题',
        content: '题面',
        tag: ['动态规划'],
        hidden: true,
        problemKind: 'programming',
        authoringMode: 'managed',
        managedAuthoring: {
            workingTitle: '托管编程题',
            selectedMindmapNodeIds: [PUB_NODE_1],
            metadataStatus: 'confirmed',
        },
        knowledgeNodeIds: [PUB_NODE_1],
        structureRevision: 3,
    });
});

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
    try {
        await fn();
        return null;
    } catch (error) {
        return error;
    }
}

describe('Wave 2 cross-module mindmap v3 problem-bank & virtual-owner contracts', () => {
    it('removes legacy virtualAttributionId / ProblemVirtualAttributionHandler from problem model & handler sources', () => {
        const modelSrc = readFileSync(path.join(path.dirname(__filename), '../src/model/problem.ts'), 'utf8');
        const handlerSrc = readFileSync(path.join(path.dirname(__filename), '../src/handler/problem.ts'), 'utf8');
        expect(modelSrc).to.not.include('virtualAttributionId');
        expect(modelSrc).to.not.include('virtual-attribution');
        expect(handlerSrc).to.not.include('ProblemVirtualAttributionHandler');
        expect(handlerSrc).to.not.include('virtualAttributionId');
        expect(handlerSrc).to.not.include('virtual-attribution');
    });

    it('ProblemModel.setVirtualOwner enforces PRIV_EDIT_SYSTEM, validates virtual/real targets, CAS revision, oplog, and keeps managed author permits intact', async () => {
        const teacher = new FakeUser(10, { perms: [PERM.PERM_CREATE_PROBLEM, PERM.PERM_EDIT_PROBLEM_SELF] });
        const admin = new FakeUser(2, { admin: true });

        const nonAdminErr = await captureError(() =>
            (ProblemModel as any).setVirtualOwner(DOMAIN, 502, { targetUid: 100, actor: teacher, expectedRevision: 3 }),
        );
        expect(nonAdminErr).to.be.instanceOf(PrivilegeError);

        // Disabled virtual account rejected
        const inactiveErr = await captureError(() =>
            (ProblemModel as any).setVirtualOwner(DOMAIN, 502, { targetUid: 101, actor: admin, expectedRevision: 3 }),
        );
        expect(inactiveErr).to.be.instanceOf(ValidationError);

        // Stale expectedRevision rejected
        const conflictErr = await captureError(() =>
            (ProblemModel as any).setVirtualOwner(DOMAIN, 502, { targetUid: 100, actor: admin, expectedRevision: 2 }),
        );
        expect(conflictErr).to.be.instanceOf(ProblemStructureConflictError);

        // Active virtual account transfer succeeds with oplog & revision bump
        const transferred = await (ProblemModel as any).setVirtualOwner(DOMAIN, 502, {
            targetUid: 100,
            actor: admin,
            expectedRevision: 3,
        });
        expect(transferred.owner).to.equal(100);
        expect(transferred.virtualOwner).to.deep.equal({ uid: 100, uname: '算法课程组', bio: '公共算法课程组', active: true });
        expect(storedProblems.get(502)?.owner).to.equal(100);
        expect(storedProblems.get(502)?.structureRevision).to.equal(4);
        expect(oplogRows.some((row) => row.type === 'problem.virtual_owner' && row.afterOwner === 100 && row.operator === 2)).to.equal(true);

        // Transfer back to valid real user succeeds; banned user (priv=0, not virtual) fails
        const bannedErr = await captureError(() =>
            (ProblemModel as any).setVirtualOwner(DOMAIN, 502, { targetUid: 12, actor: admin, expectedRevision: 4 }),
        );
        expect(bannedErr).to.be.instanceOf(ValidationError);

        const restored = await (ProblemModel as any).setVirtualOwner(DOMAIN, 502, {
            targetUid: 11,
            actor: admin,
            expectedRevision: 4,
        });
        expect(restored.owner).to.equal(11);
        expect(restored.virtualOwner).to.equal(null);
        // problem/edit event carries real actor (admin uid 2)
        const transferEvent = busEvents.find((entry) => entry.event === 'problem/edit' && (entry.args[2] as any)?.actor === 2);
        expect(transferEvent).to.not.equal(undefined);

        // Missing expectedRevision when structureRevision is numeric MUST be rejected
        const missingRevErr = await captureError(() =>
            (ProblemModel as any).setVirtualOwner(DOMAIN, 502, { targetUid: 100, actor: admin }),
        );
        expect(missingRevErr).to.be.instanceOf(ValidationError);

        // Vigil temporary exam account (isTemporary: true with PRIV_USER_PROFILE) MUST be rejected
        storedUsers.set(999, { _id: 999, uname: 'temp-exam-student', priv: PRIV.PRIV_USER_PROFILE, isTemporary: true });
        const tempUserErr = await captureError(() =>
            (ProblemModel as any).setVirtualOwner(DOMAIN, 502, { targetUid: 999, actor: admin, expectedRevision: 5 }),
        );
        expect(tempUserErr).to.be.instanceOf(ValidationError);

        // Legacy hidden problem owned by virtual account 100 published by admin 2:
        // editWithWriteClaim must await parallelAllSettled('problem/edit', ...) with actor: 2 while claim is still active
        storedProblems.set(503, {
            _id: new ObjectId(),
            domainId: DOMAIN,
            docType: TYPE_PROBLEM,
            docId: 503,
            pid: 'P503',
            owner: 100,
            maintainer: [],
            title: '虚拟账号遗留隐藏题',
            content: '题目正文',
            tag: ['动态规划'],
            hidden: true,
            knowledgeNodeIds: [PUB_NODE_1],
            config: { time: '1s', memory: '256m', cases: [{ input: '1.in', output: '1.out' }] },
            data: [{ name: '1.in' }, { name: '1.out' }],
        });
        busEvents.length = 0;
        const published = await ProblemModel.editAuthorized(DOMAIN, 503, { hidden: false }, admin as any);
        expect(published.hidden).to.equal(false);
        const publishEvent = busEvents.find((entry) => entry.event === 'problem/edit' && entry.mode === 'parallelAllSettled');
        expect(publishEvent).to.not.equal(undefined);
        expect((publishEvent?.args[2] as { hidden?: boolean; actor?: number })?.hidden).to.equal(true);
        expect((publishEvent?.args[2] as { hidden?: boolean; actor?: number })?.actor).to.equal(2);
        expect(publishEvent?.activeClaim?.state).to.equal('active');
        expect(publishEvent?.activeClaim?.actor).to.equal(2);
        expect(publishEvent?.activeClaim?.requestId).to.equal(publishEvent?.args[1]);
        expect(storedProblems.get(503)?.aclWriteClaim).to.equal(undefined);
    });

    it('allows private hidden non-managed structured problems with knowledgeNodeIds: [] and multi-public-map mounting without knowledgeMapId', async () => {
        const patchEmpty: any = { knowledgeNodeIds: [], tag: [] };
        const keptEmpty = await structuredMetadata.canonicalizeStructuredKnowledgePatch(
            { problemKind: 'single', hidden: true } as any,
            patchEmpty,
            {},
            { domainId: DOMAIN, pid: 501, actor: 10, operation: 'create' },
            'request',
            { requireKnowledgePair: true },
        );
        expect(keptEmpty).to.equal(true);
        expect(patchEmpty.knowledgeNodeIds).to.deep.equal([]);
        expect(patchEmpty.tag).to.deep.equal([]);

        // Multi-public-map mounting succeeds and merges tags across both maps
        const patchMulti: any = { knowledgeNodeIds: [PUB_NODE_1, PUB_NODE_2], tag: ['动态规划', '树结构', '线段树'] };
        await structuredMetadata.canonicalizeStructuredKnowledgePatch(
            { problemKind: 'single', hidden: true } as any,
            patchMulti,
            {},
            { domainId: DOMAIN, pid: 501, actor: 10, operation: 'edit' },
            'request',
        );
        expect(patchMulti.knowledgeNodeIds.map(String)).to.deep.equal([PUB_NODE_1.toHexString(), PUB_NODE_2.toHexString()]);
        expect(patchMulti.tag).to.deep.equal(['动态规划', '树结构', '线段树']);

        // Mounting teacher private mindmap node is rejected
        const teacherNodeErr = await captureError(() =>
            structuredMetadata.canonicalizeStructuredKnowledgePatch(
                { problemKind: 'single', hidden: true } as any,
                { knowledgeNodeIds: [TEACHER_NODE], tag: [] },
                {},
                { domainId: DOMAIN, pid: 501, actor: 10, operation: 'edit' },
                'request',
            ),
        );
        expect(teacherNodeErr).to.be.instanceOf(Error);
    });

    it('enforces PUBLIC_MINDMAP_NODE_REQUIRED on schoolBank, supports atomic publicMindmapNodeIds mount without touching teacher pointers, and exposes /problem/school-bank/public-nodes', async () => {
        const teacher = new FakeUser(10, { perms: [PERM.PERM_CREATE_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK] });
        const student = new FakeUser(20, { perms: [PERM.PERM_VIEW_PROBLEM] });
        teacherMindmapPointers.set(TEACHER_NODE.toHexString(), [501]);

        // Without public node -> rejects with PUBLIC_MINDMAP_NODE_REQUIRED and zero writes
        const err = (await captureError(() => schoolBankModel.setProblemSchoolBank(DOMAIN, teacher, [501], true))) as any;
        expect(err).to.be.instanceOf(Error);
        expect(err.name).to.equal('PUBLIC_MINDMAP_NODE_REQUIRED');
        expect(err.missingPublicNodeDocIds).to.deep.equal([501]);
        expect(err.missingPublicNodePids).to.deep.equal(['P501']);
        expect(storedProblems.get(501)?.schoolBank).to.equal(undefined);

        // Route handler returns 409 with strict Hydro error envelope + top-level code & missing ids
        const routes = new Map<string, any>();
        await schoolBankHandlerModule.apply({
            Route(name: string, routePath: string, HandlerClass: any) {
                routes.set(routePath, { name, HandlerClass });
            },
        } as any);
        expect(routes.has('/problem/school-bank')).to.equal(true);
        expect(routes.has('/problem/school-bank/public-nodes')).to.equal(true);

        // GET /problem/school-bank/public-nodes: excludes root depth 0, denies student
        const PublicNodesHandler = routes.get('/problem/school-bank/public-nodes').HandlerClass;
        const makeHandler = (Cls: any, user: FakeUser, body: Record<string, unknown> = {}) => {
            const response: any = {};
            const request: any = { json: true, method: 'POST', body, query: {}, params: {}, headers: {} };
            const args: any = { domainId: DOMAIN, ...body };
            const h = new Cls({ session: {}, HydroContext: { args, request, response, UiContext: {} } }, {});
            h.domain = { _id: DOMAIN };
            h.user = user;
            h.checkPriv = (...privs: number[]) => {
                if (!user.hasPriv(...privs)) throw new PrivilegeError(...privs);
            };
            h.checkPerm = (...perms: bigint[]) => {
                if (!user.hasPerm(...perms)) throw new PermissionError(...perms);
            };
            return h;
        };

        const studentNodesErr = await captureError(() => makeHandler(PublicNodesHandler, student).get(DOMAIN));
        expect(studentNodesErr).to.be.instanceOf(PermissionError);

        const teacherNodesHandler = makeHandler(PublicNodesHandler, teacher);
        await teacherNodesHandler.get(DOMAIN);
        expect(teacherNodesHandler.response.body.nodes.map((n: any) => n.id)).to.deep.equal([
            PUB_NODE_1.toHexString(),
            PUB_NODE_2.toHexString(),
        ]);
        expect(teacherNodesHandler.response.body.nodes[0]).to.include({
            id: PUB_NODE_1.toHexString(),
            mapId: PUB_MAP_1.toHexString(),
            mapTitle: '算法导图',
            publicVisibility: 'public',
            title: '动态规划',
            pathText: '算法导图 / 动态规划',
        });

        // POST /problem/school-bank missing public node -> 409 valid Hydro error envelope
        const BankHandler = routes.get('/problem/school-bank').HandlerClass;
        const missingHandler = makeHandler(BankHandler, teacher, { docId: 501, enabled: true });
        await missingHandler.post(missingHandler.args);
        expect(missingHandler.response.status).to.equal(409);
        expect(missingHandler.response.body.code).to.equal('PUBLIC_MINDMAP_NODE_REQUIRED');
        expect(missingHandler.response.body.missingPublicNodeDocIds).to.deep.equal([501]);
        expect(missingHandler.response.body.missingPublicNodePids).to.deep.equal(['P501']);
        const envelopeCheck = presentHydroErrorEnvelope(missingHandler.response.body, {
            expectedStatus: 409,
            fallback: 'fail',
            createTraceId: () => 'trace-1',
        });
        expect(envelopeCheck.payload?.errorCode).to.equal('PUBLIC_MINDMAP_NODE_REQUIRED');

        // POST /problem/school-bank atomic mount + share
        const mountHandler = makeHandler(BankHandler, teacher, {
            docId: 501,
            enabled: true,
            publicMindmapNodeIds: [PUB_NODE_1.toHexString()],
        });
        await mountHandler.post(mountHandler.args);
        expect(mountHandler.response.body.changed).to.deep.equal([501]);
        expect(storedProblems.get(501)?.schoolBank?.sharedBy).to.equal(10);
        expect(storedProblems.get(501)?.knowledgeNodeIds?.map(String)).to.deep.equal([PUB_NODE_1.toHexString()]);
        expect(storedProblems.get(501)?.tag).to.deep.equal(['动态规划']);
        // Private teacher mindmap pointer untouched!
        expect(teacherMindmapPointers.get(TEACHER_NODE.toHexString())).to.deep.equal([501]);
    });

    it('enforces reverse-removal protection on schoolBank / public problems and hard gate when setting hidden: false', async () => {
        // Problem 501 has no public node -> setting hidden: false MUST be blocked
        const publishErr = (await captureError(() =>
            structuredMetadata.canonicalizeStructuredKnowledgePatch(
                { problemKind: 'single', hidden: true, knowledgeNodeIds: [], tag: [] } as any,
                { hidden: false },
                {},
                { domainId: DOMAIN, pid: 501, actor: 10, operation: 'edit' },
                'request',
            ),
        )) as any;
        expect(publishErr?.name).to.equal('PUBLIC_MINDMAP_NODE_REQUIRED');

        // Problem in schoolBank -> clearing last published public node MUST be blocked
        const reverseErr = (await captureError(() =>
            structuredMetadata.canonicalizeStructuredKnowledgePatch(
                {
                    problemKind: 'single',
                    hidden: true,
                    schoolBank: { sharedBy: 10, sharedAt: new Date() },
                    knowledgeNodeIds: [PUB_NODE_1],
                    tag: ['动态规划'],
                } as any,
                { knowledgeNodeIds: [], tag: [] },
                {},
                { domainId: DOMAIN, pid: 501, actor: 10, operation: 'edit' },
                'request',
            ),
        )) as any;
        expect(reverseErr?.name).to.equal('PUBLIC_MINDMAP_NODE_REQUIRED');

        // Verify problem-access.ts projections include schoolBank (and hidden in acl-guarded) so commit guards see schoolBank
        const accessSrc = readFileSync(path.join(path.dirname(__filename), '../src/model/problem-access.ts'), 'utf8');
        const aclGuardedBody = accessSrc.slice(
            accessSrc.indexOf('export async function commitProblemAclGuardedUpdate'),
            accessSrc.indexOf('export async function acquireProblemWriteClaim'),
        );
        expect(aclGuardedBody).to.include('hidden: 1');
        expect(aclGuardedBody).to.include('schoolBank: 1');
        const writeClaimStart = accessSrc.indexOf('export async function commitProblemWriteClaimUpdate');
        const writeClaimEnd = accessSrc.indexOf('\nexport async function ', writeClaimStart + 1);
        const writeClaimBody = accessSrc.slice(writeClaimStart, writeClaimEnd > writeClaimStart ? writeClaimEnd : undefined);
        expect(writeClaimBody).to.include('schoolBank: 1');
    });

    it('problem-lifecycle findProblemReferences is never blocked by mindmap.nodes pointers', async () => {
        const report = await lifecycle.findProblemReferences(DOMAIN, 501, 'P501');
        expect(report.mindmap).to.equal(0);
        expect(lifecycle.problemReferenceCount(report)).to.equal(0);
    });

    it('krypton-permits preload allowlist includes /teach/mindmaps, /teach/mindmaps/:mapId/edit, /api/mindmap/teacher/* and /problem/school-bank/public-nodes', () => {
        for (const routePath of [
            '/teach/mindmaps',
            '/d/schoolA/teach/mindmaps',
            '/teach/mindmaps/677000000000000000000004/edit',
            '/d/schoolA/teach/mindmaps/677000000000000000000004/edit',
            '/api/mindmap/teacher/maps',
            '/d/schoolA/api/mindmap/teacher/node-problems',
            '/problem/school-bank/public-nodes',
            '/d/schoolA/problem/school-bank/public-nodes',
        ]) {
            expect(shouldSkipProblemAclPreload(routePath), `acl:${routePath}`).to.equal(false);
            expect(shouldSkipManagedContainerPreload(routePath), `container:${routePath}`).to.equal(false);
        }
    });
});
