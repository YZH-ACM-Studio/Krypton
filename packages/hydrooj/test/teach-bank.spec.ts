import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, PERM, PRIV } from '@hydrooj/common';
import { parseMemoryMB, parseTimeMS } from '@hydrooj/utils';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import {
    NotFoundError,
    PermissionError,
    PrivilegeError,
    ValidationError,
} from '../src/error';
import { teachRoutes } from './helpers/teach-routes';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

const DOMAIN = 'school-domain';
const FORGED = 'forged-domain';
const TEACHER = 42;
const OTHER = 7;
const ADMIN = 3;
const STUDENT = 9;
const VIEWER = 8;
const VIRTUAL_ACTIVE = 9001;
const VIRTUAL_DISABLED = 9002;
const PAGE_SIZE = 30;
const TYPE_PROBLEM = 10;
const UNREGISTERED = 'krypton-mindmap listTeachKnowledgeSources is not registered';
const ITEM_KEYS = [
    'courseId',
    'difficulty',
    'docId',
    'hasPublishedPublicNode',
    'hidden',
    'kind',
    'mapId',
    'mine',
    'nAccept',
    'nSubmit',
    'nodePath',
    'ownerName',
    'ownerUid',
    'pid',
    'publicPlacements',
    'rawMax',
    'schoolShared',
    'tags',
    'title',
];

interface TeachActor {
    _id: number;
    uname: string;
    hasPerm: (...perm: bigint[]) => boolean;
    hasPriv: (...priv: number[]) => boolean;
    own: (doc: { owner: number; maintainer?: number[] }, exact?: boolean) => boolean;
    _problemAclLoaded?: boolean;
    _pidNamespaceAclLoaded?: boolean;
    _problemAclDomainId?: string;
    _pidNamespaceAclDomainId?: string;
    _permitPids?: Set<number>;
    _authoredPids?: Set<number>;
    _maintainedPids?: Set<number>;
    _dataContributionPids?: Set<number>;
    _tagContributionPids?: Set<number>;
    _aclFencedPids?: Set<number>;
    _ownsLegacyProblems?: boolean;
    _managedContainerPids?: Set<number>;
    _pidNamespaceAuthorIds?: Set<string>;
    _pidNamespaceManagerIds?: Set<string>;
    _pidNamespaceEditAllIds?: Set<string>;
}

interface SourceNodeFixture {
    id: string;
    parentId: string | null;
    title: string;
    order: number;
    tags: string[];
    problemDocIds: number[];
    sourcePublicNodeId?: string | null;
}

interface PublicSourceFixture {
    kind: 'public';
    mapId: string;
    title: string;
    description?: string;
    rootNodeId: string;
    order: number;
    publicVisibility: 'public' | 'teachers_only';
    ownerUid: number | null;
    nodes: SourceNodeFixture[];
}

interface TeacherSourceFixture {
    kind: 'teacher';
    mapId: string;
    domainId: string;
    ownerUid: number;
    title: string;
    description?: string;
    rootNodeId: string;
    order: number;
    sourcePublicMapId: string | null;
    sourcePublicMapSyncedAt: string | null;
    rootProblemDocIds: number[];
    nodes: SourceNodeFixture[];
}

interface VirtualOwnerView {
    uid: number;
    uname: string;
    bio: string;
    active: boolean;
}

interface PlacementView {
    source: 'public' | 'teacher';
    mapId: string;
    mapTitle: string;
    nodePath: string[];
}

interface Item {
    docId: number;
    pid: string;
    title: string;
    kind: string;
    difficulty: number | null;
    tags: string[];
    nSubmit: number;
    nAccept: number;
    hidden: boolean;
    mine: boolean;
    schoolShared: boolean;
    hasPublishedPublicNode: boolean;
    ownerUid: number;
    ownerName: string;
    virtualOwnerUid?: number;
    virtualOwner?: VirtualOwnerView;
    mapId: string | null;
    courseId: string | null;
    nodePath: string[];
    publicPlacements: PlacementView[];
    rawMax: number | null;
}

interface Page {
    items: Item[];
    page: number;
    pageCount: number;
    total: number;
}

interface NodeView {
    id: string;
    title: string;
    count: number;
    children: NodeView[];
}

interface PublicMapTreeView {
    kind: 'public';
    id: string;
    mapId: string;
    rootNodeId: string;
    title: string;
    publicVisibility: 'public' | 'teachers_only';
    ownerUid: number | null;
    virtualOwner?: VirtualOwnerView;
    total: number;
    nodes: NodeView[];
}

interface TeacherMapTreeView {
    kind: 'teacher';
    id: string;
    mapId: string;
    rootNodeId: string;
    title: string;
    domainId: string;
    ownerUid: number;
    sourcePublicMapId: string | null;
    sourcePublicMapSyncedAt: string | null;
    total: number;
    nodes: NodeView[];
}

interface TreeResponse {
    publicMaps: PublicMapTreeView[];
    myMaps: TeacherMapTreeView[];
    virtualAccounts: VirtualOwnerView[];
}

interface Preview {
    item: Item;
    content: string;
    objective: unknown;
    limits: { timeMs: number | null; memoryMb: number | null };
}

interface TeachHandler {
    domain: { _id: string };
    user: TeachActor;
    response: { body?: unknown; template?: string | null };
    request: { query: Record<string, unknown>; params: Record<string, unknown> };
    args: Record<string, unknown>;
    init?: () => Promise<unknown> | unknown;
    prepare?: (raw: unknown) => Promise<unknown> | unknown;
    get: (raw: unknown) => Promise<unknown> | unknown;
    checkPerm: (...perms: bigint[]) => void;
    checkPriv: (...privs: number[]) => void;
}

type HandlerConstructor = new (...ctorArgs: unknown[]) => TeachHandler;

interface ProblemRead {
    op: string;
    domainId: string;
    projections: unknown[];
    query: unknown;
    returned?: number;
}

interface AclCall {
    fn: 'refresh' | 'assert';
    domainId: string;
    uid: number;
}

interface UserRead {
    domainId: string;
    uids: number[];
}

interface AccessModule {
    canBrowseProblemBank: (user: TeachActor) => boolean;
    buildProblemContainerSelectionScope: (user: TeachActor) => Record<string, unknown>;
    assertProblemAclDomain: (user: TeachActor, domainId: string) => void;
    refreshProblemAcl: (user: TeachActor, domainId: string) => Promise<void>;
}

const problems: Record<string, unknown>[] = [];
const containers: Record<string, unknown>[] = [];
const publicSources: PublicSourceFixture[] = [];
const teacherSources: TeacherSourceFixture[] = [];
const virtualCatalog = new Map<number, VirtualOwnerView>();
const names = new Map<number, string>([
    [TEACHER, '老师甲'],
    [OTHER, '老师乙'],
    [ADMIN, '管理员'],
    [STUDENT, '学生'],
    [VIEWER, '浏览者'],
    [VIRTUAL_ACTIVE, '算法课程组'],
    [VIRTUAL_DISABLED, '历史教研室'],
]);
const problemReads: ProblemRead[] = [];
const aclCalls: AclCall[] = [];
const userReads: UserRead[] = [];
const sourceCalls: Array<{ domainId?: string; actorId?: number }> = [];
const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];
const hydroHost = global as unknown as { Hydro?: { model: Record<string, unknown> } };
if (!hydroHost.Hydro) hydroHost.Hydro = { model: {} };
const hydroRoot = hydroHost.Hydro as { model: Record<string, unknown>; ui?: Record<string, unknown> };
if (!hydroRoot.ui) hydroRoot.ui = {};
const hydroModel = hydroRoot.model;
const mindmapModel: Record<string, unknown> = {};
hydroModel.mindmap = mindmapModel;

function moduleExports(loaded: unknown): Record<string, unknown> {
    if (!isRecord(loaded)) throw new TypeError('module exports are not an object');
    return { ...(isRecord(loaded.default) ? loaded.default : {}), ...loaded };
}

let access: AccessModule;

async function stubRefresh(user: TeachActor, domainId: string): Promise<void> {
    aclCalls.push({ fn: 'refresh', domainId: String(domainId), uid: user._id });
    await access.refreshProblemAcl(user, domainId);
}

function stubAssert(assertDomain: AccessModule['assertProblemAclDomain'], user: TeachActor, domainId: string): void {
    aclCalls.push({ fn: 'assert', domainId: String(domainId), uid: user._id });
    assertDomain(user, domainId);
}

function readPath(row: Record<string, unknown>, path: string): { found: boolean; value: unknown } {
    const parts = path.split('.');
    let current: unknown = row;
    for (const part of parts) {
        if (!isRecord(current) || !Object.hasOwn(current, part)) return { found: false, value: undefined };
        current = current[part];
    }
    return { found: true, value: current };
}

function valueEquals(actual: unknown, expected: unknown): boolean {
    if (Array.isArray(actual)) {
        if (Array.isArray(expected)) {
            return actual.length === expected.length && actual.every((item, index) => valueEquals(item, expected[index]));
        }
        return actual.some((item) => valueEquals(item, expected));
    }
    if (expected instanceof RegExp) {
        const pattern = new RegExp(expected.source, expected.flags);
        return typeof actual === 'string' && pattern.test(actual);
    }
    if (expected === null || expected === undefined) return actual === null || actual === undefined;
    if (expected instanceof ObjectId || actual instanceof ObjectId) {
        return expected instanceof ObjectId && actual instanceof ObjectId && expected.toHexString() === actual.toHexString();
    }
    if (expected instanceof Date || actual instanceof Date) {
        return expected instanceof Date && actual instanceof Date && expected.getTime() === actual.getTime();
    }
    return Object.is(actual, expected);
}

function isOperator(expected: unknown): expected is Record<string, unknown> {
    if (!isRecord(expected) || expected instanceof Date || expected instanceof ObjectId) return false;
    const keys = Object.keys(expected);
    return keys.length > 0 && keys.every((key) => key.startsWith('$'));
}

function regexMatches(actual: unknown, pattern: unknown, options: unknown): boolean {
    const patternSource = pattern instanceof RegExp ? pattern.source : String(pattern);
    const flags = pattern instanceof RegExp ? pattern.flags : typeof options === 'string' ? options : '';
    const compiled = new RegExp(patternSource, flags);
    if (Array.isArray(actual)) return actual.some((item) => typeof item === 'string' && compiled.test(item));
    return typeof actual === 'string' && compiled.test(actual);
}

function operatorMatches(actual: unknown, expected: Record<string, unknown>, found: boolean): boolean {
    if ('$regex' in expected) return regexMatches(actual, expected.$regex, expected.$options);
    for (const [op, value] of Object.entries(expected)) {
        if (op === '$exists') {
            if (found !== Boolean(value)) return false;
            continue;
        }
        if (op === '$eq') {
            if (!valueEquals(actual, value)) return false;
            continue;
        }
        if (op === '$ne') {
            if (valueEquals(actual, value)) return false;
            continue;
        }
        if (op === '$in') {
            if (!Array.isArray(value) || !value.some((candidate) => valueEquals(actual, candidate))) return false;
            continue;
        }
        if (op === '$nin') {
            if (!Array.isArray(value) || value.some((candidate) => valueEquals(actual, candidate))) return false;
            continue;
        }
        const left = typeof actual === 'number' ? actual : actual instanceof Date ? actual.getTime() : null;
        const right = typeof value === 'number' ? value : value instanceof Date ? value.getTime() : null;
        if (left === null || right === null) return false;
        if (op === '$gt' && !(left > right)) return false;
        else if (op === '$gte' && !(left >= right)) return false;
        else if (op === '$lt' && !(left < right)) return false;
        else if (op === '$lte' && !(left <= right)) return false;
        else if (!op.startsWith('$gt') && !op.startsWith('$lt')) return false;
    }
    return true;
}

function fieldMatches(row: Record<string, unknown>, key: string, expected: unknown): boolean {
    const read = readPath(row, key);
    if (isOperator(expected)) return operatorMatches(read.found ? read.value : undefined, expected, read.found);
    return valueEquals(read.found ? read.value : undefined, expected);
}

function matches(row: Record<string, unknown>, query: Record<string, unknown>): boolean {
    if (Array.isArray(query.$and) && !query.$and.every((part) => isRecord(part) && matches(row, part))) return false;
    if (Array.isArray(query.$or) && !query.$or.some((part) => isRecord(part) && matches(row, part))) return false;
    if (Array.isArray(query.$nor) && query.$nor.some((part) => isRecord(part) && matches(row, part))) return false;
    for (const [key, expected] of Object.entries(query)) {
        if (key === '$and' || key === '$or' || key === '$nor') continue;
        if (key.startsWith('$')) return false;
        if (!fieldMatches(row, key, expected)) return false;
    }
    return true;
}

function asQuery(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}

function cloneRow(row: Record<string, unknown>): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...row };
    if (Array.isArray(row.tag)) copy.tag = [...row.tag];
    if (Array.isArray(row.knowledgeNodeIds)) copy.knowledgeNodeIds = [...row.knowledgeNodeIds];
    if (isRecord(row.managedAuthoring)) {
        const managed: Record<string, unknown> = { ...row.managedAuthoring };
        if (Array.isArray(managed.selectedMindmapNodeIds)) managed.selectedMindmapNodeIds = [...managed.selectedMindmapNodeIds];
        copy.managedAuthoring = managed;
    }
    if (isRecord(row.schoolBank)) copy.schoolBank = { ...row.schoolBank };
    if (isRecord(row.config)) {
        const config: Record<string, unknown> = { ...row.config };
        if (isRecord(config.main)) config.main = { ...config.main };
        copy.config = config;
    }
    return copy;
}

function compareValues(left: unknown, right: unknown, direction: number): number {
    if (Object.is(left, right)) return 0;
    if (left === undefined || left === null) return -direction;
    if (right === undefined || right === null) return direction;
    if (typeof left === 'number' && typeof right === 'number') {
        if (left === right) return 0;
        return left < right ? -direction : direction;
    }
    const textLeft = String(left);
    const textRight = String(right);
    if (textLeft === textRight) return 0;
    return textLeft < textRight ? -direction : direction;
}

function compareRows(left: Record<string, unknown>, right: Record<string, unknown>, spec: Record<string, unknown>): number {
    for (const [key, rawDirection] of Object.entries(spec)) {
        const direction = rawDirection === -1 ? -1 : 1;
        const compared = compareValues(readPath(left, key).value, readPath(right, key).value, direction);
        if (compared !== 0) return compared;
    }
    return 0;
}

function cursor(rows: Record<string, unknown>[], read: ProblemRead) {
    let skipped = 0;
    let limited: number | null = null;
    let sortSpec: Record<string, unknown> | null = null;
    const api = {
        project(projection: unknown) {
            read.projections.push(projection);
            return api;
        },
        sort(spec: unknown) {
            if (isRecord(spec)) sortSpec = spec;
            return api;
        },
        skip(count: number) {
            skipped = count;
            return api;
        },
        limit(count: number) {
            limited = count;
            return api;
        },
        hint() {
            return api;
        },
        count() {
            return Promise.resolve(rows.length);
        },
        async toArray() {
            const sorted = rows.map((row) => cloneRow(row));
            if (sortSpec) sorted.sort((left, right) => compareRows(left, right, sortSpec as Record<string, unknown>));
            const end = limited === null ? sorted.length : skipped + limited;
            const page = sorted.slice(skipped, end);
            read.returned = page.length;
            return page;
        },
        async next() {
            const page = await api.toArray();
            return page[0] ?? null;
        },
    };
    return api;
}

function selectProblems(domainId: string, query: unknown, extra: Record<string, unknown> = {}): Record<string, unknown>[] {
    const filter = { ...extra, ...asQuery(query) };
    return problems.filter((row) => row.domainId === domainId && matches(row, filter));
}

function beginRead(op: string, domainId: string, query: unknown, projection?: unknown): ProblemRead {
    const read: ProblemRead = {
        op,
        domainId,
        projections: projection === undefined ? [] : [projection],
        query,
    };
    problemReads.push(read);
    return read;
}

function stubGet(domainId: string, pid: string | number, projection?: unknown): Promise<Record<string, unknown> | null> {
    beginRead('get', String(domainId), { pid }, projection);
    const numeric = typeof pid === 'number' ? pid : /^\d+$/.test(String(pid)) ? Number(pid) : null;
    const found = problems.find((row) => {
        if (row.domainId !== String(domainId)) return false;
        if (numeric !== null && row.docId === numeric) return true;
        return row.pid === pid;
    });
    return Promise.resolve(found ? cloneRow(found) : null);
}

function stubGetMulti(domainId: string, query: unknown, projection?: unknown) {
    const read = beginRead('getMulti', String(domainId), query, projection);
    return cursor(selectProblems(String(domainId), query), read);
}

function stubCount(domainId: string, query: unknown): Promise<number> {
    beginRead('count', String(domainId), query);
    return Promise.resolve(selectProblems(String(domainId), query).length);
}

function stubDocGet(domainId: string, docType: number, docId: unknown, projection?: unknown): Promise<Record<string, unknown> | null> {
    beginRead('document.get', String(domainId), { docType, docId }, projection);
    const found = problems.find((row) => row.domainId === String(domainId) && row.docType === docType && row.docId === docId);
    return Promise.resolve(found ? cloneRow(found) : null);
}

function stubDocGetMulti(domainId: string, docType: number, query: unknown, projection?: unknown) {
    const read = beginRead('document.getMulti', String(domainId), query, projection);
    return cursor(selectProblems(String(domainId), query, { docType }), read);
}

function stubDocCount(domainId: string, docType: number, query: unknown): Promise<number> {
    beginRead('document.count', String(domainId), query);
    return Promise.resolve(selectProblems(String(domainId), query, { docType }).length);
}

function stubFind(filter: unknown) {
    const query = asQuery(filter);
    const domainId = typeof query.domainId === 'string' ? query.domainId : '';
    if (query.docType === documentProxy.TYPE_CONTEST || query.docType === documentProxy.TYPE_TRAINING) {
        return { toArray: async () => containers.filter((row) => matches(row, query)) };
    }
    const read = beginRead('coll.find', domainId, query);
    return cursor(problems.filter((row) => matches(row, query)), read);
}

function stubCountDocuments(filter: unknown): Promise<number> {
    const query = asQuery(filter);
    const domainId = typeof query.domainId === 'string' ? query.domainId : '';
    beginRead('coll.countDocuments', domainId, query);
    return Promise.resolve(problems.filter((row) => matches(row, query)).length);
}

async function stubGetList(domainId: string, uids: readonly number[]): Promise<Record<number, { _id: number; uname: string }>> {
    userReads.push({ domainId: String(domainId), uids: [...uids] });
    const result: Record<number, { _id: number; uname: string }> = {};
    for (const uid of uids) result[uid] = { _id: uid, uname: names.get(uid) ?? '' };
    return result;
}

function overlay(real: object, extra: Record<string, unknown>): object {
    return new Proxy(real, {
        get(target, prop, receiver) {
            if (typeof prop === 'string' && Object.hasOwn(extra, prop)) return extra[prop];
            return Reflect.get(target, prop, receiver);
        },
    });
}

function installStub(relativePath: string, exportsValue: object): void {
    const resolved = requireFromTest.resolve(relativePath);
    replaced.push({ resolved, previous: requireFromTest.cache[resolved] });
    requireFromTest.cache[resolved] = {
        id: resolved,
        filename: resolved,
        loaded: true,
        exports: exportsValue,
        children: [],
        paths: [],
    } as NodeModule;
}

const documentProxy = {
    __esModule: true,
    TYPE_PROBLEM,
    TYPE_CONTEST: 30,
    TYPE_TRAINING: 40,
    get: stubDocGet,
    getMulti: stubDocGetMulti,
    count: stubDocCount,
    coll: { find: stubFind, countDocuments: stubCountDocuments },
};
installStub('../src/model/document.ts', documentProxy);
hydroModel.permits = {
    async loadAclForUser() {
        return {
            permitPids: new Set<number>(),
            authoredPids: new Set<number>(),
            maintainedPids: new Set<number>(),
            dataContributionPids: new Set<number>(),
            tagContributionPids: new Set<number>(),
            fencedPids: new Set<number>(),
            ownsLegacyProblems: false,
        };
    },
};
hydroModel.pidNamespaces = {
    async loadAclForUser() {
        return {
            authorNamespaceIds: new Set<string>(),
            managerNamespaceIds: new Set<string>(),
            editAllNamespaceIds: new Set<string>(),
        };
    },
};
hydroModel.virtualAccount = {
    parseVirtualAccountUid(raw: unknown, field = 'virtualOwnerUid'): number | null {
        if (raw === undefined || raw === null || raw === '') return null;
        if (typeof raw === 'number') {
            if (!Number.isSafeInteger(raw) || raw <= 0) throw new ValidationError(field);
            return raw;
        }
        if (typeof raw !== 'string') throw new ValidationError(field);
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (!/^[1-9]\d*$/.test(trimmed)) throw new ValidationError(field);
        return Number(trimmed);
    },
    async getVirtualAccountByUid(uid: unknown) {
        const parsed = typeof uid === 'number' ? uid : Number(uid);
        return virtualCatalog.get(parsed) ?? null;
    },
    async getVirtualAccountsByUids(uids: ReadonlyArray<number | string | null | undefined>) {
        const out = new Map<number, VirtualOwnerView>();
        for (const raw of uids) {
            const parsed = typeof raw === 'number' ? raw : Number(raw);
            const found = virtualCatalog.get(parsed);
            if (found) out.set(parsed, { ...found });
        }
        return out;
    },
    async listVirtualAccounts(options?: { includeInactive?: boolean }) {
        const list = [...virtualCatalog.values()];
        return (options?.includeInactive ? list : list.filter((v) => v.active)).map((v) => ({ ...v }));
    },
    toVirtualAccountSummary(v: VirtualOwnerView) {
        return { uid: v.uid, uname: v.uname, bio: v.bio, active: v.active };
    },
};

type ModuleLoad = (this: unknown, request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;

const managedAuthoringStub = {
    async materializeKnowledgeMindmapTags() {
        return { mapIds: [], nodeIds: [], tags: [] };
    },
    async canonicalizeManagedDraftMindmapPatch() {
        return null;
    },
};
const pidNamespaceStub = {
    async loadPidNamespaceAclForUser() {
        return {
            authorNamespaceIds: new Set<string>(),
            managerNamespaceIds: new Set<string>(),
            editAllNamespaceIds: new Set<string>(),
        };
    },
    pidNamespaceCapabilityForProblem() {
        return null;
    },
    async withPidNamespaceBoundary(_domainId: string, _namespaceId: string, work: () => Promise<unknown>) {
        return work();
    },
};
const moduleNamespace = requireFromTest('module') as { _load: ModuleLoad };
const originalLoad = moduleNamespace._load;
moduleNamespace._load = function load(this: unknown, request: string, parent: NodeModule | null | undefined, isMain: boolean) {
    if (request === './managed-problem-authoring' || request === './managed-problem-authoring.ts') return managedAuthoringStub;
    if (request === './problem-pid-namespace' || request === './problem-pid-namespace.ts') return pidNamespaceStub;
    if (parent?.filename && (request.startsWith('.') || request.includes('/model/'))) {
        try {
            const resolved = createRequire(parent.filename).resolve(request);
            const stub = stubForResolved(resolved);
            if (stub) return stub;
        } catch {
            // Fall through when the request is not one of the bank models.
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};
access = moduleExports(requireFromTest('../src/model/problem-access.ts')) as unknown as AccessModule;

class ProblemModel {
    static get = stubGet;

    static getMulti = stubGetMulti;

    static count = stubCount;

    static refreshProblemAcl = stubRefresh;

    static assertProblemAclDomain(user: TeachActor, domainId: string) {
        return stubAssert(access.assertProblemAclDomain, user, domainId);
    }

    static canBrowseProblemBank(user: TeachActor) {
        return access.canBrowseProblemBank(user);
    }
}

class UserModel {
    static getList = stubGetList;
}

const problemModule = { __esModule: true, default: ProblemModel, ProblemModel };
const userModule = { __esModule: true, default: UserModel, UserModel };
const accessModule = overlay(access as unknown as object, {
    refreshProblemAcl: stubRefresh,
    assertProblemAclDomain: (user: TeachActor, domainId: string) => stubAssert(access.assertProblemAclDomain, user, domainId),
});
installStub('../src/model/problem-access.ts', accessModule);
installStub('../src/model/problem.ts', problemModule);
installStub('../src/model/user.ts', userModule);
hydroModel.problem = ProblemModel;
hydroModel.document = documentProxy;
hydroModel.user = UserModel;

function stubForResolved(resolved: string): object | null {
    if (resolved.endsWith('/model/problem-access.ts')) return accessModule;
    if (resolved.endsWith('/model/problem.ts')) return problemModule;
    if (resolved.endsWith('/model/document.ts')) return documentProxy;
    if (resolved.endsWith('/model/user.ts')) return userModule;
    return null;
}

after(() => {
    moduleNamespace._load = originalLoad;
    for (const item of replaced) {
        if (item.previous) requireFromTest.cache[item.resolved] = item.previous;
        else delete requireFromTest.cache[item.resolved];
    }
});

beforeEach(() => {
    problems.length = 0;
    containers.length = 0;
    publicSources.length = 0;
    teacherSources.length = 0;
    problemReads.length = 0;
    aclCalls.length = 0;
    userReads.length = 0;
    sourceCalls.length = 0;
    virtualCatalog.clear();
    virtualCatalog.set(VIRTUAL_ACTIVE, { uid: VIRTUAL_ACTIVE, uname: '算法课程组', bio: '算法公共课程组', active: true });
    virtualCatalog.set(VIRTUAL_DISABLED, { uid: VIRTUAL_DISABLED, uname: '历史教研室', bio: '历史归档', active: false });

    mindmapModel.listTeachKnowledgeSources = (input?: { domainId?: string; actor?: TeachActor | null }) => {
        sourceCalls.push({ domainId: input?.domainId, actorId: input?.actor?._id });
        const domainId = input?.domainId ?? '';
        const uid = input?.actor?._id ?? 0;
        return Promise.resolve({
            publicMaps: publicSources.map((src) => ({
                ...src,
                nodes: src.nodes.map((n) => ({ ...n, tags: [...n.tags], problemDocIds: [...n.problemDocIds] })),
            })),
            myMaps: teacherSources
                .filter((src) => src.domainId === domainId && src.ownerUid === uid)
                .map((src) => ({
                    ...src,
                    rootProblemDocIds: [...src.rootProblemDocIds],
                    nodes: src.nodes.map((n) => ({ ...n, tags: [...n.tags], problemDocIds: [...n.problemDocIds] })),
                })),
        });
    };
});

function actor(uid: number, perms: readonly bigint[], privs: readonly number[]): TeachActor {
    const permSet = new Set<bigint>(perms);
    const privSet = new Set<number>(privs);
    return {
        _id: uid,
        uname: names.get(uid) ?? '',
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => permSet.has(perm)),
        hasPriv: (...wanted: number[]) => wanted.some((priv) => privSet.has(priv)),
        own: (doc, exact) => (exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer || []).includes(uid)),
    };
}

function teacher(): TeachActor {
    return actor(TEACHER, [PERM.PERM_VIEW, PERM.PERM_CREATE_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK], [PRIV.PRIV_USER_PROFILE]);
}

function otherTeacher(): TeachActor {
    return actor(OTHER, [PERM.PERM_VIEW, PERM.PERM_CREATE_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK], [PRIV.PRIV_USER_PROFILE]);
}

function student(): TeachActor {
    return actor(STUDENT, [PERM.PERM_VIEW, PERM.PERM_VIEW_PROBLEM], [PRIV.PRIV_USER_PROFILE]);
}

function viewer(): TeachActor {
    return actor(VIEWER, [PERM.PERM_VIEW, PERM.PERM_VIEW_PROBLEM_BANK], [PRIV.PRIV_USER_PROFILE]);
}

function guest(): TeachActor {
    return actor(0, [], []);
}

function problem(docId: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        domainId: DOMAIN,
        docType: TYPE_PROBLEM,
        docId,
        pid: `P${docId}`,
        title: `题目${docId}`,
        owner: TEACHER,
        tag: ['algo'],
        nSubmit: 4,
        nAccept: 2,
        hidden: false,
        difficulty: 1,
        problemKind: 'programming',
        content: `题面${docId}`,
        ...extra,
    };
}

function share(owner = OTHER): Record<string, unknown> {
    return { sharedBy: owner, sharedAt: new Date('2026-10-16T00:00:00.000Z') };
}

function omit(row: Record<string, unknown>, key: string): Record<string, unknown> {
    const copy = { ...row };
    delete copy[key];
    return copy;
}

function pubNode(id: string, title: string, order: number, parentId: string | null): SourceNodeFixture {
    return { id, parentId, title, order, tags: [title], problemDocIds: [] };
}

function teacherNode(id: string, title: string, order: number, parentId: string | null, problemDocIds: number[] = []): SourceNodeFixture {
    return { id, parentId, title, order, tags: [], problemDocIds };
}

function publicSource(
    mapId: string,
    title: string,
    nodes: SourceNodeFixture[],
    extra: Partial<PublicSourceFixture> = {},
): PublicSourceFixture {
    return {
        kind: 'public',
        mapId,
        title,
        rootNodeId: new ObjectId().toHexString(),
        order: 0,
        publicVisibility: 'public',
        ownerUid: null,
        nodes,
        ...extra,
    };
}

function teacherSource(
    mapId: string,
    ownerUid: number,
    title: string,
    nodes: SourceNodeFixture[],
    extra: Partial<TeacherSourceFixture> = {},
): TeacherSourceFixture {
    return {
        kind: 'teacher',
        mapId,
        domainId: DOMAIN,
        ownerUid,
        title,
        rootNodeId: new ObjectId().toHexString(),
        order: 0,
        sourcePublicMapId: null,
        sourcePublicMapSyncedAt: null,
        rootProblemDocIds: [],
        nodes,
        ...extra,
    };
}

const { routes, routeNamed } = teachRoutes<TeachHandler>(requireFromTest('../src/handler/teach-bank.ts'));

function createHandler(HandlerClass: HandlerConstructor, query: Record<string, unknown>, params: Record<string, unknown>): TeachHandler {
    const request = {
        method: 'get',
        host: 'localhost',
        headers: {},
        query,
        params,
        body: {},
        path: '/teach-api/bank',
        json: null,
    };
    const response: { body?: unknown; template?: string | null } = {};
    const context = {
        session: {},
        holdFiles: [],
        HydroContext: {
            args: { domainId: FORGED },
            request,
            response,
            UiContext: {},
            domain: { _id: DOMAIN },
        },
    };
    const handler = new HandlerClass(context, {});
    handler.domain = { _id: DOMAIN };
    handler.request = request;
    handler.response = response;
    handler.args = { domainId: FORGED };
    return handler;
}

async function invoke(routeName: string, user: TeachActor, query: Record<string, unknown>, params: Record<string, unknown> = {}): Promise<unknown> {
    const route = routeNamed(routeName);
    problemReads.length = 0;
    aclCalls.length = 0;
    userReads.length = 0;
    sourceCalls.length = 0;
    const payload: Record<string, unknown> = { domainId: FORGED, ...params, ...query };
    const handler = createHandler(route.HandlerClass, { ...query, ...params }, { ...params });
    handler.user = user;
    handler.checkPerm = (...perms: bigint[]) => {
        if (!user.hasPerm(...perms)) throw new PermissionError(...perms);
    };
    handler.checkPriv = (...privs: number[]) => {
        if (!user.hasPriv(...privs)) throw new PrivilegeError(...privs);
    };
    if (typeof handler.init === 'function') await handler.init();
    if (typeof handler.prepare === 'function') await handler.prepare(payload);
    await handler.get(payload);
    return handler.response.body;
}

async function rejectionOf(run: () => Promise<unknown>): Promise<unknown> {
    try {
        await run();
    } catch (error) {
        if (isRecord(error) && error.code === 'MODULE_NOT_FOUND') throw error;
        return error;
    }
    throw new Error('expected the call to reject');
}

function errorName(error: unknown): string {
    return error instanceof Error ? error.name : '';
}

function expectAcl(user: TeachActor): void {
    expect(aclCalls.some((call) => call.fn === 'refresh' && call.domainId === DOMAIN && call.uid === user._id)).to.equal(true);
    expect(aclCalls.some((call) => call.fn === 'assert' && call.domainId === DOMAIN && call.uid === user._id)).to.equal(true);
    expect(aclCalls.some((call) => call.domainId === FORGED)).to.equal(false);
    expect(problemReads.some((read) => read.domainId === FORGED)).to.equal(false);
}

function readItem(value: unknown): Item {
    expect(isRecord(value)).to.equal(true);
    if (!isRecord(value)) throw new TypeError('bank item');
    const optionalKeys = ['virtualOwner', 'virtualOwnerUid'];
    const actualKeys = Object.keys(value).sort();
    expect(actualKeys).not.to.include('virtualAttributionId');
    expect(actualKeys).not.to.include('virtualAttribution');
    const baseKeys = actualKeys.filter((key) => !optionalKeys.includes(key));
    expect(baseKeys).to.deep.equal(ITEM_KEYS);
    return value as unknown as Item;
}

function readPage(value: unknown, checkDescDocId = true): Page {
    expect(isRecord(value)).to.equal(true);
    if (!isRecord(value)) throw new TypeError('bank page');
    expect(Object.keys(value).sort()).to.deep.equal(['items', 'page', 'pageCount', 'total']);
    const items = (value.items as unknown[]).map((item) => readItem(item));
    expect(items.length <= PAGE_SIZE).to.equal(true);
    if (checkDescDocId) {
        for (let i = 1; i < items.length; i += 1) {
            expect(items[i - 1].docId > items[i].docId).to.equal(true);
        }
    }
    return { items, page: Number(value.page), pageCount: Number(value.pageCount), total: Number(value.total) };
}

function docIds(page: Page): number[] {
    return page.items.map((item) => item.docId);
}

async function bank(user: TeachActor, query: Record<string, unknown>, checkDescDocId = true): Promise<Page> {
    const page = readPage(await invoke('teach_bank', user, query), checkDescDocId);
    expectAcl(user);
    return page;
}

async function tree(user: TeachActor, query: Record<string, unknown>): Promise<TreeResponse> {
    const body = (await invoke('teach_knowledge_tree', user, query)) as TreeResponse;
    expectAcl(user);
    expect(Object.keys(body).sort()).to.deep.equal(['myMaps', 'publicMaps', 'virtualAccounts']);
    expect(sourceCalls[0]?.domainId).to.equal(DOMAIN);
    return body;
}

async function preview(user: TeachActor, docId: number, type: string): Promise<Preview> {
    const body = (await invoke('teach_bank_preview', user, { type }, { docId: String(docId) })) as Preview;
    expectAcl(user);
    readItem(body.item);
    return body;
}

describe('teach bank v3 dual-track knowledge tree and virtual owner filter', () => {
    it('registers knowledge tree, bank, and preview routes and rejects students/viewers/guests', async () => {
        expect(routeNamed('teach_knowledge_tree').path).to.equal('/teach-api/knowledge-tree');
        expect(routeNamed('teach_bank').path).to.equal('/teach-api/bank');
        expect(routeNamed('teach_bank_preview').path).to.equal('/teach-api/bank/:docId');
        expect(routes.map((route) => route.name).sort()).to.deep.equal(['teach_bank', 'teach_bank_preview', 'teach_knowledge_tree']);

        for (const user of [student(), viewer()]) {
            for (const [routeName, query, params] of [
                ['teach_knowledge_tree', { type: 'exam' }, {}],
                ['teach_bank', { type: 'exam' }, {}],
                ['teach_bank_preview', { type: 'exam' }, { docId: '1' }],
            ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>) {
                expect(errorName(await rejectionOf(() => invoke(routeName, user, query, params)))).to.equal('PermissionError');
            }
        }
        expect(['PermissionError', 'PrivilegeError']).to.include(
            errorName(await rejectionOf(() => invoke('teach_bank', guest(), { type: 'exam' }))),
        );
    });

    it('returns dual-track { publicMaps, myMaps, virtualAccounts } and counts multi-public-map mounts without requiring knowledgeMapId', async () => {
        const pubMapA = new ObjectId().toHexString();
        const pubNodeA = new ObjectId().toHexString();
        const pubMapB = new ObjectId().toHexString();
        const pubNodeB = new ObjectId().toHexString();
        const myMapId = new ObjectId().toHexString();
        const myParent = new ObjectId().toHexString();
        const myChild = new ObjectId().toHexString();
        const otherMapId = new ObjectId().toHexString();
        const otherNode = new ObjectId().toHexString();

        publicSources.push(
            publicSource(pubMapA, '算法公共图', [pubNode(pubNodeA, '动态规划', 0, null)], { ownerUid: VIRTUAL_ACTIVE }),
            publicSource(pubMapB, '数据结构图', [pubNode(pubNodeB, '线段树', 0, null)], { publicVisibility: 'teachers_only' }),
        );
        teacherSources.push(
            teacherSource(myMapId, TEACHER, '我的讲义导图', [
                teacherNode(myParent, '第一周', 0, null, [20, 10]),
                teacherNode(myChild, '拓展题', 0, myParent, [30, 99, 98]),
            ]),
            teacherSource(otherMapId, OTHER, '同事私人导图', [teacherNode(otherNode, '同事节点', 0, null, [10])]),
        );

        // Problem 10 is mounted on BOTH pubMapA and pubMapB (no knowledgeMapId field at all!)
        problems.push(
            problem(10, { owner: VIRTUAL_ACTIVE, knowledgeNodeIds: [new ObjectId(pubNodeA), new ObjectId(pubNodeB)] }),
            problem(20, { owner: TEACHER, hidden: true, knowledgeNodeIds: [] }), // private own problem, no public node
            problem(30, { owner: OTHER, hidden: true, schoolBank: share(), knowledgeNodeIds: [new ObjectId(pubNodeB)] }),
            problem(98, { owner: OTHER, hidden: true }), // unshared other problem — pointer in myChild MUST be filtered out by ACL!
            problem(99, { owner: TEACHER, archivedAt: new Date() }), // archived — MUST be filtered out!
        );

        const res = await tree(teacher(), { type: 'exam' });
        expect(res.publicMaps.map((m) => [m.mapId, m.total, m.publicVisibility, m.virtualOwner?.uname])).to.deep.equal([
            [pubMapA, 1, 'public', '算法课程组'],
            [pubMapB, 2, 'teachers_only', undefined],
        ]);
        expect(res.myMaps.map((m) => [m.mapId, m.total])).to.deep.equal([[myMapId, 3]]);
        expect(res.myMaps[0].nodes[0].count).to.equal(3);
        expect(res.myMaps[0].nodes[0].children[0].count).to.equal(1); // only 30 passes ACL (98 unshared, 99 archived)
        expect(res.virtualAccounts.map((v) => v.uid)).to.deep.equal([VIRTUAL_ACTIVE, VIRTUAL_DISABLED]);

        // Colleague teacher never sees TEACHER's myMap
        const otherRes = await tree(otherTeacher(), { type: 'exam' });
        expect(otherRes.myMaps.map((m) => m.mapId)).to.deep.equal([otherMapId]);
    });

    it('preserves teacher node problemDocIds pointer ordering under live ACL and rejects cross-track or unauthorized map access', async () => {
        const pubMapId = new ObjectId().toHexString();
        const pubNodeId = new ObjectId().toHexString();
        const myMapId = new ObjectId().toHexString();
        const myNodeId = new ObjectId().toHexString();
        const otherMapId = new ObjectId().toHexString();

        publicSources.push(publicSource(pubMapId, '公共图', [pubNode(pubNodeId, '图论', 0, null)]));
        teacherSources.push(
            teacherSource(myMapId, TEACHER, '我的导图', [
                // Deliberate non-monotonic teacher order: [105, 102, 108, 101] where 108 is unshared other problem!
                teacherNode(myNodeId, '精选习题', 0, null, [105, 102, 108, 101]),
            ]),
            teacherSource(otherMapId, OTHER, '别人私图', []),
        );
        problems.push(
            problem(101, { knowledgeNodeIds: [new ObjectId(pubNodeId)] }),
            problem(102, { hidden: true, owner: TEACHER }),
            problem(105, { owner: OTHER, hidden: true, schoolBank: share(), knowledgeNodeIds: [new ObjectId(pubNodeId)] }),
            problem(108, { owner: OTHER, hidden: true }), // unshared -> must be filtered out
        );

        // Teacher source query preserves EXACT pointer order [105, 102, 101] and filters out 108
        const teacherPage = await bank(
            teacher(),
            {
                type: 'exam',
                knowledgeSource: 'teacher',
                knowledgeMapId: myMapId,
                knowledgeNodeId: myNodeId,
            },
            false,
        );
        expect(teacherPage.total).to.equal(3);
        expect(docIds(teacherPage)).to.deep.equal([105, 102, 101]);
        expect(teacherPage.items[0].mapId).to.equal(myMapId);
        expect(teacherPage.items[0].nodePath).to.deep.equal(['精选习题']);
        expect(teacherPage.items[0].hasPublishedPublicNode).to.equal(true);
        expect(teacherPage.items[1].hasPublishedPublicNode).to.equal(false);
        expect(teacherPage.items[0].publicPlacements).to.deep.equal([
            { source: 'public', mapId: pubMapId, mapTitle: '公共图', nodePath: ['图论'] },
        ]);

        // Public source query returns descending docId [105, 101] (excludes private 102 with no public node)
        const publicPage = await bank(teacher(), {
            type: 'exam',
            knowledgeSource: 'public',
            knowledgeMapId: pubMapId,
            knowledgeNodeId: pubNodeId,
        });
        expect(docIds(publicPage)).to.deep.equal([105, 101]);

        // Cross-track mismatch (teacher source + public map id) and unauthorized colleague map rejected with ValidationError
        expect(
            await rejectionOf(() =>
                bank(teacher(), { type: 'exam', knowledgeSource: 'teacher', knowledgeMapId: pubMapId }),
            ),
        ).to.be.instanceOf(ValidationError);
        expect(
            await rejectionOf(() =>
                bank(teacher(), { type: 'exam', knowledgeSource: 'teacher', knowledgeMapId: otherMapId }),
            ),
        ).to.be.instanceOf(ValidationError);
        expect(
            await rejectionOf(() =>
                bank(teacher(), { type: 'exam', knowledgeSource: 'invalid' }),
            ),
        ).to.be.instanceOf(ValidationError);

        // Fallback legacy course/node aliases continue to work when knowledgeMapId/knowledgeNodeId are omitted
        const aliasPage = await bank(teacher(), { type: 'exam', course: pubMapId, node: pubNodeId });
        expect(docIds(aliasPage)).to.deep.equal([105, 101]);
    });

    it('paginates >30 ordered teacher pointer problems accurately across pages using two-phase docId-first queries', async () => {
        const myMapId = new ObjectId().toHexString();
        const myNodeId = new ObjectId().toHexString();
        const pointerOrder = Array.from({ length: 35 }, (_, i) => (i % 2 === 0 ? 1000 + i : 500 - i));
        teacherSources.push(teacherSource(myMapId, TEACHER, '长指针导图', [teacherNode(myNodeId, '大节点', 0, null, pointerOrder)]));
        for (const docId of pointerOrder) problems.push(problem(docId));

        problemReads.length = 0;
        const page1 = await bank(
            teacher(),
            { type: 'exam', knowledgeSource: 'teacher', knowledgeMapId: myMapId, knowledgeNodeId: myNodeId, page: '1' },
            false,
        );
        expect(page1.total).to.equal(35);
        expect(page1.pageCount).to.equal(2);
        expect(docIds(page1)).to.deep.equal(pointerOrder.slice(0, 30));
        // Phase 1 must project ONLY ['docId'] before Phase 2 hydrates LIST_PROJECTION for <=30 items
        const phase1Read = problemReads[0];
        const phase2Read = problemReads[1];
        expect(phase1Read?.projections[0]).to.deep.equal(['docId']);
        expect(phase2Read?.returned).to.equal(30);

        problemReads.length = 0;
        const page2 = await bank(
            teacher(),
            { type: 'exam', knowledgeSource: 'teacher', knowledgeMapId: myMapId, knowledgeNodeId: myNodeId, page: '2' },
            false,
        );
        expect(page2.total).to.equal(35);
        expect(docIds(page2)).to.deep.equal(pointerOrder.slice(30));
        expect(problemReads[0]?.projections[0]).to.deep.equal(['docId']);
        expect(problemReads[1]?.returned).to.equal(5);
    });

    it('excludes public rootNodeId from published public node set and uses resolveProblemKnowledgeNodeIds for managed problems', async () => {
        const pubMapId = new ObjectId().toHexString();
        const pubNodeId = new ObjectId().toHexString();
        const pub = publicSource(pubMapId, '算法图', [pubNode(pubNodeId, '二分', 0, null)]);
        publicSources.push(pub);

        problems.push(
            problem(301, {
                owner: TEACHER,
                hidden: false,
                knowledgeNodeIds: [new ObjectId(pub.rootNodeId)],
            }),
            problem(302, {
                owner: TEACHER,
                hidden: false,
                authoringMode: 'managed',
                knowledgeNodeIds: [],
                managedAuthoring: { selectedMindmapNodeIds: [new ObjectId(pubNodeId)] },
            }),
        );

        const page = await bank(teacher(), { type: 'exam' });
        const rootOnlyItem = page.items.find((item) => item.docId === 301);
        const managedItem = page.items.find((item) => item.docId === 302);
        expect(rootOnlyItem?.hasPublishedPublicNode).to.equal(false);
        expect(managedItem?.hasPublishedPublicNode).to.equal(true);

        const treeResult = await tree(teacher(), { type: 'exam' });
        expect(treeResult.publicMaps[0].total).to.equal(1);
    });

    it('filters by virtualOwnerUid AFTER ACL scope, supports inactive virtual accounts for history, and rejects real teacher UIDs', async () => {
        const pubMapId = new ObjectId().toHexString();
        const pubNodeId = new ObjectId().toHexString();
        publicSources.push(publicSource(pubMapId, '算法图', [pubNode(pubNodeId, '搜索', 0, null)], { ownerUid: VIRTUAL_ACTIVE }));

        problems.push(
            problem(201, { owner: VIRTUAL_ACTIVE, hidden: false, knowledgeNodeIds: [new ObjectId(pubNodeId)] }),
            problem(202, { owner: VIRTUAL_ACTIVE, hidden: true, schoolBank: share(VIRTUAL_ACTIVE), knowledgeNodeIds: [new ObjectId(pubNodeId)] }),
            // Hidden unshared virtual-owned problem: MUST NOT be visible to regular teacher via virtualOwnerUid filter!
            problem(203, { owner: VIRTUAL_ACTIVE, hidden: true, knowledgeNodeIds: [new ObjectId(pubNodeId)] }),
            problem(204, { owner: VIRTUAL_DISABLED, hidden: false, knowledgeNodeIds: [new ObjectId(pubNodeId)] }),
            problem(205, { owner: TEACHER, hidden: false, knowledgeNodeIds: [new ObjectId(pubNodeId)] }),
        );

        // Regular teacher filtering by VIRTUAL_ACTIVE gets 202 (schoolBank) and 201 (public), NEVER hidden unshared 203 or teacher 205
        const activePage = await bank(otherTeacher(), { type: 'exam', virtualOwnerUid: String(VIRTUAL_ACTIVE) });
        expect(docIds(activePage)).to.deep.equal([202, 201]);
        expect(activePage.items[0].virtualOwnerUid).to.equal(VIRTUAL_ACTIVE);
        expect(activePage.items[0].virtualOwner).to.deep.equal({
            uid: VIRTUAL_ACTIVE,
            uname: '算法课程组',
            bio: '算法公共课程组',
            active: true,
        });
        expect(activePage.items[0].ownerName).to.equal('算法课程组');

        // Knowledge tree filtered by VIRTUAL_ACTIVE reflects ACL-scoped count = 2 (NOT 3!)
        const activeTree = await tree(otherTeacher(), { type: 'exam', virtualOwnerUid: String(VIRTUAL_ACTIVE) });
        expect(activeTree.publicMaps[0].total).to.equal(2);
        expect(activeTree.publicMaps[0].nodes[0].count).to.equal(2);

        // Inactive virtual account remains filterable for historical queries
        const disabledPage = await bank(otherTeacher(), { type: 'exam', virtualOwnerUid: String(VIRTUAL_DISABLED) });
        expect(docIds(disabledPage)).to.deep.equal([204]);
        expect(disabledPage.items[0].virtualOwner?.active).to.equal(false);

        // Regular problem omits virtualOwnerUid / virtualOwner
        const allPage = await bank(otherTeacher(), { type: 'exam' });
        const regularItem = allPage.items.find((item) => item.docId === 205);
        expect(regularItem?.virtualOwnerUid).to.equal(undefined);
        expect(regularItem?.virtualOwner).to.equal(undefined);

        // Passing a real teacher UID (TEACHER) or non-existent UID to virtualOwnerUid MUST be rejected!
        expect(
            await rejectionOf(() => bank(otherTeacher(), { type: 'exam', virtualOwnerUid: String(TEACHER) })),
        ).to.be.instanceOf(ValidationError);
        expect(
            await rejectionOf(() => bank(otherTeacher(), { type: 'exam', virtualOwnerUid: '999999' })),
        ).to.be.instanceOf(ValidationError);
        expect(
            await rejectionOf(() => bank(otherTeacher(), { type: 'exam', virtualOwnerUid: 'not-a-uid' })),
        ).to.be.instanceOf(ValidationError);
    });

    it('supports source, difficulty, text, kind, exclude, pagination, preview limits/objective, and multi-public-map placements', async () => {
        const pubMap1 = new ObjectId().toHexString();
        const pubNode1 = new ObjectId().toHexString();
        const pubMap2 = new ObjectId().toHexString();
        const pubNode2 = new ObjectId().toHexString();
        publicSources.push(
            publicSource(pubMap1, '图1', [pubNode(pubNode1, '节点1', 0, null)]),
            publicSource(pubMap2, '图2', [pubNode(pubNode2, '节点2', 0, null)]),
        );
        problems.push(
            problem(1, {
                difficulty: 3,
                title: '动态规划',
                knowledgeNodeIds: [new ObjectId(pubNode1), new ObjectId(pubNode2)],
                config: { time: '1s', memory: '256m' },
            }),
            omit(problem(2, { title: '未标难度' }), 'difficulty'),
            problem(3, {
                owner: OTHER,
                hidden: true,
                schoolBank: share(),
                problemKind: 'single',
                title: '共享单选',
                config: { type: 'objective', main: { options: ['甲', '乙'], answerIndex: 1 } },
            }),
            problem(4, { owner: TEACHER, hidden: true, title: '我的私题' }),
        );

        expect(docIds(await bank(teacher(), { type: 'exam', source: 'mine' }))).to.deep.equal([4, 2, 1]);
        expect(docIds(await bank(teacher(), { type: 'exam', source: 'school' }))).to.deep.equal([3]);
        expect(docIds(await bank(teacher(), { type: 'exam', difficulty: '0' }))).to.deep.equal([2]);
        expect(docIds(await bank(teacher(), { type: 'exam', q: '规划' }))).to.deep.equal([1]);
        expect(docIds(await bank(teacher(), { type: 'exam', kind: 'single' }))).to.deep.equal([3]);
        expect(docIds(await bank(teacher(), { type: 'exam', exclude: '1,2' }))).to.deep.equal([4, 3]);

        const prev1 = await preview(teacher(), 1, 'exam');
        expect(prev1.limits).to.deep.equal({ timeMs: parseTimeMS('1s'), memoryMb: parseMemoryMB('256m') });
        expect(prev1.item.publicPlacements).to.deep.equal([
            { source: 'public', mapId: pubMap1, mapTitle: '图1', nodePath: ['节点1'] },
            { source: 'public', mapId: pubMap2, mapTitle: '图2', nodePath: ['节点2'] },
        ]);

        const prev3 = await preview(teacher(), 3, 'exam');
        expect(prev3.objective).to.deep.equal({ kind: 'single', options: ['甲', '乙'], answerIndex: 1 });
        expect(await rejectionOf(() => preview(teacher(), 3, 'acm'))).to.be.instanceOf(NotFoundError);
    });

    it('fails fast when listTeachKnowledgeSources is not registered', async () => {
        delete mindmapModel.listTeachKnowledgeSources;
        const err = await rejectionOf(() => invoke('teach_knowledge_tree', teacher(), { type: 'exam' }));
        expect(err).to.be.instanceOf(TypeError);
        expect((err as Error).message).to.equal(UNREGISTERED);
    });

    it('resolves true rawMax for auto-discovered testdata files and referenced problems instead of defaulting to 100', async () => {
        problems.push(
            problem(501, {
                title: '自动发现数据题',
                config: 'type: default\nsubtasks:\n  - id: 1\n    score: 15\n  - id: 2\n    score: 15\n',
                data: [{ name: '1-1.in' }, { name: '1-1.out' }, { name: '2-1.in' }, { name: '2-1.out' }],
            }),
            problem(502, {
                title: '引用源题',
                domainId: 'source-bank',
                config: 'type: default\nsubtasks:\n  - id: 1\n    score: 25\n    cases:\n      - input: 1.in\n        output: 1.out\n',
                data: [{ name: '1.in' }, { name: '1.out' }],
            }),
            problem(503, {
                title: '引用题目',
                config: '',
                reference: { domainId: 'source-bank', pid: 502 },
            }),
        );
        const page = await bank(teacher(), { type: 'exam', source: 'mine' });
        const autoItem = page.items.find((item) => item.docId === 501);
        const refItem = page.items.find((item) => item.docId === 503);
        expect(autoItem?.rawMax).to.equal(30);
        expect(refItem?.rawMax).to.equal(25);
        const refPreview = await preview(teacher(), 503, 'exam');
        expect(refPreview.item.rawMax).to.equal(25);
    });
});
