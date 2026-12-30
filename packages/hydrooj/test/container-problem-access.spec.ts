import { expect } from 'chai';
import { PERM as COMMON_PERM } from '@hydrooj/common';
import { HydroError, InvalidOperationError, LocalizedErrorText, localizeErrorParameter, localizedErrorText } from '@hydrooj/framework';
import { ObjectId } from 'mongodb';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { registerStudentDirectory } from '../src/service/student-directory';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {} };
const courseGroupA = new ObjectId();
const courseGroupB = new ObjectId();
let boundGroupIds: ObjectId[] = [];
let boundGroupError: Error | null = null;
interface V3MapFixture {
    _id: ObjectId;
    kind: 'public' | 'teacher';
    title: string;
    description?: string;
    rootNodeId: ObjectId;
    layoutDirection: 'RIGHT' | 'DOWN';
    order: number;
    publicVisibility?: 'draft' | 'teachers_only' | 'public';
    ownerUid?: number | null;
    domainId?: string;
    sourcePublicMapId?: ObjectId | null;
    sourcePublicMapSyncedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
}
interface V3NodeFixture {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    description?: string;
    order: number;
    tags: string[];
    problemDocIds?: number[];
    sourcePublicNodeId?: ObjectId | null;
    createdAt: Date;
    updatedAt: Date;
}
const v3Maps = new Map<string, V3MapFixture>();
const v3NodesByMap = new Map<string, V3NodeFixture[]>();
const mindmapDeleteCalls: string[] = [];
let editFailuresRemaining = 0;
let mindmapAfterRead: any = null;
let clobberMindmapAfterWrite: any = null;
class CourseGroupDirectory extends InMemoryStudentDirectory {
    async findStudentByUserId(domainId: string, userId: number) {
        if (boundGroupError) throw boundGroupError;
        return studentRecord({ domainId, boundUserId: userId, groupIds: boundGroupIds });
    }
}
registerStudentDirectory(new CourseGroupDirectory());
(global as any).Hydro.model.mindmap = {
    async getMindmapById(id: unknown) {
        return v3Maps.get(String(id)) || null;
    },
    async getPublicMindmap(id: unknown) {
        const found = v3Maps.get(String(id));
        return found?.kind === 'public' ? found : null;
    },
    async listAllNodes(mapId: unknown) {
        calls.mindmapSnapshots.push(String(mapId));
        return [...(v3NodesByMap.get(String(mapId)) || [])];
    },
    async listPublicMindmaps(opts?: { visibilities?: ReadonlyArray<string> }) {
        const vis = opts?.visibilities;
        return [...v3Maps.values()]
            .filter((m) => m.kind === 'public' && (!vis || vis.includes(m.publicVisibility || 'public')))
            .sort((left, right) => left.order - right.order || left._id.toHexString().localeCompare(right._id.toHexString()));
    },
    async listTeacherMindmaps(input: { domainId: string; actor: { _id: number } }) {
        return [...v3Maps.values()]
            .filter((m) => m.kind === 'teacher' && m.domainId === input.domainId && m.ownerUid === input.actor._id)
            .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());
    },
    canBindMindmapToCourse(
        actor: { _id: number },
        map: V3MapFixture | null | undefined,
        domainId: string,
        options?: { currentBoundMapId?: string | null },
    ) {
        if (!map) return false;
        if (map.kind === 'public') return map.publicVisibility === 'public' || map.publicVisibility === 'teachers_only';
        if (map.domainId !== domainId) return false;
        if (map.ownerUid === actor._id) return true;
        return Boolean(options?.currentBoundMapId && options.currentBoundMapId === map._id.toHexString());
    },
    canEditTeacherMindmap(actor: { _id: number }, map: V3MapFixture | null | undefined, domainId: string) {
        return Boolean(map && map.kind === 'teacher' && map.domainId === domainId && map.ownerUid === actor._id);
    },
    canForkPublicMindmap(_actor: unknown, map: V3MapFixture | null | undefined) {
        return Boolean(map && map.kind === 'public' && (map.publicVisibility === 'public' || map.publicVisibility === 'teachers_only'));
    },
    canCloneTeacherMindmap(
        actor: { _id: number },
        map: V3MapFixture | null | undefined,
        domainId: string,
        options?: { boundToManagedCourse?: boolean },
    ) {
        if (!map || map.kind !== 'teacher' || map.domainId !== domainId) return false;
        return map.ownerUid === actor._id || options?.boundToManagedCourse === true;
    },
    canGenerateCourseChaptersFromMindmap(
        actor: { _id: number },
        map: V3MapFixture | null | undefined,
        domainId: string,
        options?: { isCourseManager?: boolean },
    ) {
        if (!map) return false;
        if (map.kind === 'public') return map.publicVisibility === 'public' || map.publicVisibility === 'teachers_only';
        return map.domainId === domainId && (map.ownerUid === actor._id || options?.isCourseManager === true);
    },
    async getMindmapSourceForCourse(input: { domainId: string; mapId: ObjectId | string }) {
        const mapIdHex = String(input.mapId);
        calls.mindmapSnapshots.push(mapIdHex);
        const map = v3Maps.get(mapIdHex);
        if (!map) return null;
        if (map.kind === 'teacher' && map.domainId !== input.domainId) return null;
        const rootHex = map.rootNodeId.toHexString();
        const rawNodes = v3NodesByMap.get(mapIdHex) || [];
        const rootNode = rawNodes.find((n) => n._id.toHexString() === rootHex);
        return {
            kind: map.kind,
            mapId: map._id.toHexString(),
            title: map.title,
            rootNodeId: rootHex,
            ...(map.kind === 'public' ? { publicVisibility: map.publicVisibility } : {}),
            ...(map.kind === 'teacher' ? { rootProblemDocIds: [...(rootNode?.problemDocIds || [])] } : {}),
            nodes: rawNodes
                .filter((n) => n._id.toHexString() !== rootHex)
                .sort((left, right) => left.order - right.order || left._id.toHexString().localeCompare(right._id.toHexString()))
                .map((n) => ({
                    id: n._id.toHexString(),
                    parentId: !n.parentId || n.parentId.toHexString() === rootHex ? null : n.parentId.toHexString(),
                    title: n.topic,
                    order: n.order,
                    ...(n.description !== undefined ? { description: n.description } : {}),
                    ...(map.kind === 'teacher' ? { problemDocIds: [...(n.problemDocIds || [])] } : {}),
                })),
        };
    },
    async deleteTeacherMindmap(input: { mapId: ObjectId | string }) {
        mindmapDeleteCalls.push(String(input.mapId));
        v3Maps.delete(String(input.mapId));
        v3NodesByMap.delete(String(input.mapId));
    },
    remapCourseDagMindmapNodeIds(dag: any[]) {
        return { dag, remappedCount: 0 };
    },
};

const PERM = {
    PERM_CREATE_COURSE: 1n,
    PERM_EDIT_COURSE: 2n,
    PERM_CREATE_TRAINING: 4n,
    PERM_EDIT_TRAINING: 8n,
    PERM_EDIT_TRAINING_SELF: 16n,
    PERM_PIN_TRAINING: 32n,
    PERM_VIEW_PROBLEM_HIDDEN: 64n,
    PERM_EDIT_DOMAIN: 128n,
    PERM_USERBIND_MANAGE_STUDENTS: 256n,
    PERM_VIEW_USER_PRIVATE_INFO: 512n,
    PERM_VIEW_TRAINING: 1024n,
    PERM_VIEW_PROBLEM: 2048n,
    PERM_CREATE_HOMEWORK: 4096n,
};
const PRIV = { PRIV_EDIT_SYSTEM: 1, PRIV_USER_PROFILE: 2 };
const STATUS = { STATUS_ACCEPTED: 1 };

class TestPermissionError extends Error {
    name = 'PermissionError';
    status = 403;
}

class TestValidationError extends HydroError {
    name = 'ValidationError';
    status = 400;

    msg() {
        return String(this.params.at(-1) ?? 'validation failed');
    }
}

class TestProblemNotFoundError extends Error {
    name = 'ProblemNotFoundError';
}

class TestNotFoundError extends Error {
    name = 'NotFoundError';
}

const calls = {
    add: [] as any[],
    edit: [] as any[],
    events: [] as string[],
    containerGets: [] as any[],
    get: [] as any[],
    getList: [] as any[],
    getListViewableAuthorized: [] as any[],
    getViewableAuthorized: [] as any[],
    viewContexts: [] as any[],
    selections: [] as any[],
    storageDeletes: [] as any[],
    storagePuts: [] as any[],
    storageSigns: [] as any[],
    trainingQueries: [] as any[],
    mindmapSnapshots: [] as string[],
    trainingStatusWrites: [] as any[],
    assign: [] as any[],
    userLists: [] as any[],
    trainingDeletes: [] as any[],
    sequence: [] as string[],
    mindmapCas: [] as any[],
    docUpdates: [] as Array<{ filter: Record<string, any>; update: Record<string, any>; options?: Record<string, any> }>,
};
let usersById: Record<number, { _id: number; uname: string }> = {};
let denySelection = false;
let problemSetAccessDecision: any = { discoverable: true, accessible: true, enrolled: false, sources: [{ kind: 'public' }], stageAccess: 'all' };
let currentContainer: any;
let currentTrainingStatus: any;
let trainingRows: any[] = [];
let trainingStatusRows: any[] = [];
let problemStatuses: Record<string, any> = {};
let publishedIntegrity: any = null;
let contextualDoneByScope = new Map<number, Set<number>>();
const problemDocs = new Map<number, any>();

function problemDict(docs: any[]) {
    return Object.fromEntries(docs.map((doc) => [doc.docId, doc]));
}

const problemStub = {
    PROJECTION_LIST: ['domainId', 'docId', 'pid', 'title', 'hidden', 'owner'],
    PROJECTION_PUBLIC: ['domainId', 'docId', 'pid', 'title', 'hidden', 'owner'],
    assertProblemAclDomain(user: any, domainId: string) {
        if (!user._problemAclLoaded || user._problemAclDomainId !== domainId) throw new TestPermissionError();
    },
    async get(domainId: string, rawPid: unknown) {
        calls.events.push(`get:${String(rawPid)}`);
        calls.get.push({ domainId, rawPid });
        return problemDocs.get(Number(rawPid)) || null;
    },
    async getList(domainId: string, pids: number[], canViewHidden: number | boolean) {
        calls.getList.push({ domainId, pids: [...pids], canViewHidden });
        const docs = pids.map((pid) => problemDocs.get(pid)).filter(Boolean);
        const visible = canViewHidden === true ? docs : docs.filter((doc) => !doc.hidden || doc.owner === canViewHidden);
        return problemDict(visible);
    },
    async getListStatus() {
        return problemStatuses;
    },
    canViewBy(pdoc: any, user: any) {
        if (!user._problemAclLoaded || user._problemAclDomainId !== pdoc.domainId) return false;
        if (user._aclFencedPids?.has(pdoc.docId)) return false;
        if (!user.hasPerm(PERM.PERM_VIEW_PROBLEM)) return false;
        return !pdoc.hidden || pdoc.owner === user._id || user._permitPids?.has(pdoc.docId) || user._managedContainerPids?.has(pdoc.docId) === true;
    },
    async getViewableAuthorized(domainId: string, rawPid: unknown, user: any) {
        calls.getViewableAuthorized.push({ domainId, rawPid });
        const pdoc = problemDocs.get(Number(rawPid)) || null;
        return pdoc && this.canViewBy(pdoc, user) ? pdoc : null;
    },
    async getListViewableAuthorized(domainId: string, pids: number[], user: any, projection: string[]) {
        calls.getListViewableAuthorized.push({ domainId, pids: [...pids], projection: [...projection] });
        return problemDict(pids.map((pid) => problemDocs.get(pid)).filter((pdoc) => pdoc && this.canViewBy(pdoc, user)));
    },
    getMulti(_domainId: string, filter: any) {
        const docs = [...problemDocs.values()].filter((doc) => {
            if (filter?.docId?.$in) return filter.docId.$in.includes(doc.docId);
            if (filter?.docId !== undefined) return doc.docId === filter.docId;
            return true;
        });
        const value: any = {
            limit() {
                return value;
            },
            async toArray() {
                return docs;
            },
        };
        return value;
    },
};

const problemAccessStub = {
    PROBLEM_ACL_INTERNAL_FIELDS: new Set(['aclMutationRevision', 'aclMutationLocks', 'aclWriteClaim']),
    async assertProblemBankSelection(domainId: string, pids: number[], user: any, existingPids: number[]) {
        calls.events.push(`selection:${pids.join(',')}`);
        calls.selections.push({ domainId, pids: [...pids], user, existingPids: [...existingPids] });
        if (denySelection) throw new TestPermissionError();
    },
    async readContextViewableProblem(_domainId: string, _user: any, context: { kind: string }, adapters: any) {
        calls.viewContexts.push({ kind: context.kind, mode: 'one' });
        if (context.kind === 'referenced-card' || context.kind === 'direct') return adapters.readDirectStable();
        return adapters.readContainer();
    },
    async readContextViewableProblems(domainId: string, user: any, pids: number[], context: { kind: string }, adapters: any) {
        calls.viewContexts.push({ domainId, kind: context.kind, pids: [...pids], mode: 'batch' });
        if (context.kind === 'referenced-card' || context.kind === 'direct') {
            const dict = await problemStub.getListViewableAuthorized(domainId, pids, user, ['domainId', 'docId']);
            return pids.map((pid) => dict[pid]).filter(Boolean);
        }
        return adapters.readContainer(pids);
    },
};

function getPids(dag: any[]) {
    return Array.from(new Set(dag.flatMap((node) => node.pids || [])));
}

function cursor(rows: any[] = []) {
    const value: any = {
        limit() {
            return value;
        },
        project() {
            return value;
        },
        async toArray() {
            return rows;
        },
    };
    return value;
}

const trainingStub = {
    getPids,
    buildScopedTrainingProgress(tdoc: any, doneByScope: Map<number, Set<number>>) {
        let completedProblemCount = 0;
        let totalProblemCount = 0;
        const doneNids: number[] = [];
        const nsdict: Record<number, any> = {};
        for (const node of tdoc.dag) {
            const pids = new Set<number>(node.pids);
            const donePids = Array.from(pids).filter((pid) => doneByScope.get(node._id)?.has(pid));
            completedProblemCount += donePids.length;
            totalProblemCount += pids.size;
            const requirementsMet = node.requireNids.every((nid: number) => doneNids.includes(nid));
            const isDone = donePids.length === pids.size && requirementsMet;
            if (isDone) doneNids.push(node._id);
            nsdict[node._id] = {
                donePids,
                isDone,
                isProgress: requirementsMet && donePids.length > 0 && donePids.length < pids.size,
                isOpen: requirementsMet && donePids.length === 0,
                isInvalid: !requirementsMet,
            };
        }
        return {
            completedProblemCount,
            totalProblemCount,
            doneNids,
            done: tdoc.dag.length > 0 && doneNids.length === tdoc.dag.length,
            nsdict,
        };
    },
    isDone: (node: any, doneNids: Set<number>, donePids: Set<number>) =>
        node.requireNids.every((nid: number) => doneNids.has(nid)) && node.pids.every((pid: number) => donePids.has(pid)),
    isProgress: (node: any, doneNids: Set<number>, donePids: Set<number>, progPids: Set<number>) =>
        node.requireNids.every((nid: number) => doneNids.has(nid)) &&
        !node.pids.every((pid: number) => donePids.has(pid)) &&
        node.pids.some((pid: number) => donePids.has(pid) || progPids.has(pid)),
    isOpen: (node: any, doneNids: Set<number>, donePids: Set<number>, progPids: Set<number>) =>
        node.requireNids.every((nid: number) => doneNids.has(nid)) &&
        !node.pids.every((pid: number) => donePids.has(pid)) &&
        !node.pids.some((pid: number) => donePids.has(pid) || progPids.has(pid)),
    isInvalid: (node: any, doneNids: Set<number>) => !node.requireNids.every((nid: number) => doneNids.has(nid)),
    async get(domainId: string, tid: unknown) {
        calls.containerGets.push({ domainId, tid });
        const listed = trainingRows.find((row) => String(row.docId) === String(tid));
        const value = listed || currentContainer;
        if (mindmapAfterRead && value && String(value.docId) === String(tid)) {
            const seen = { ...value };
            value.mindmapId = mindmapAfterRead;
            mindmapAfterRead = null;
            return seen;
        }
        return value;
    },
    async casCourseMindmap(domainId: string, tid: unknown, expected: unknown, next: unknown) {
        calls.mindmapCas.push({ domainId, tid, expected, next });
        if (editFailuresRemaining > 0) {
            editFailuresRemaining -= 1;
            throw new Error('course edit failed');
        }
        if (!currentContainer || String(currentContainer.docId) !== String(tid) || currentContainer.kind !== 'course') return false;
        if (expected !== 'course') {
            const current = currentContainer.mindmapId == null ? null : String(currentContainer.mindmapId);
            const wanted = expected == null ? null : String(expected);
            if (current !== wanted) return false;
        }
        if (next) currentContainer.mindmapId = next;
        else delete currentContainer.mindmapId;
        calls.edit.push([domainId, tid, next ? { mindmapId: next } : {}, next ? {} : { mindmapId: 1 }]);
        return true;
    },
    async add(...args: any[]) {
        calls.add.push(args);
        return 'new-container';
    },
    async edit(...args: any[]) {
        calls.edit.push(args);
        if (editFailuresRemaining > 0) {
            editFailuresRemaining -= 1;
            throw new Error('course edit failed');
        }
        const set = args[2] || {};
        const unset = args[3] || {};
        if (currentContainer && String(currentContainer.docId) === String(args[1])) {
            if (Object.hasOwn(set, 'mindmapId')) currentContainer.mindmapId = set.mindmapId;
            if (unset.mindmapId) delete currentContainer.mindmapId;
            if (Object.hasOwn(set, 'dag')) currentContainer.dag = set.dag;
            if (Object.hasOwn(set, 'knowledgeCourseNodeId')) currentContainer.knowledgeCourseNodeId = set.knowledgeCourseNodeId;
            if (unset.knowledgeCourseNodeId) delete currentContainer.knowledgeCourseNodeId;
            if (clobberMindmapAfterWrite && Object.hasOwn(set, 'mindmapId')) {
                currentContainer.mindmapId = clobberMindmapAfterWrite;
                clobberMindmapAfterWrite = null;
            }
        }
    },
    async del(...args: any[]) {
        calls.trainingDeletes.push(args);
        calls.sequence.push('course-delete');
    },
    async setStatus(...args: any[]) {
        calls.trainingStatusWrites.push(args);
        return {};
    },
    async getStatus() {
        return currentTrainingStatus;
    },
    getMulti(domainId: string, query: any) {
        calls.trainingQueries.push({ domainId, query: structuredClone(query) });
        const kindUnion = query?.$or?.find((clause: any) => Array.isArray(clause?.kind?.$in))?.kind?.$in;
        const rows = Array.isArray(kindUnion)
            ? trainingRows.filter((row) => row.kind === undefined || row.kind === null || kindUnion.includes(row.kind))
            : trainingRows;
        return cursor(query?.title?.$regex ? rows.filter((row) => query.title.$regex.test(row.title)) : rows);
    },
    getMultiStatus() {
        return cursor(trainingStatusRows);
    },
    async getList(_domainId: string, tids: ObjectId[]) {
        const wanted = new Set(tids.map(String));
        return Object.fromEntries(trainingRows.filter((tdoc) => wanted.has(String(tdoc.docId))).map((tdoc) => [String(tdoc.docId), tdoc]));
    },
    async enroll(...args: any[]) {
        calls.trainingStatusWrites.push(['enroll', ...args]);
        return true;
    },
    async ensureEnrolled(...args: any[]) {
        calls.trainingStatusWrites.push(['ensureEnrolled', ...args]);
        return true;
    },
    async setProblemSetAudience(...args: any[]) {
        calls.edit.push(['audience', ...args]);
        return { public: true, groupIds: [] };
    },
    async assignCourseOwnership(domainId: string, tid: unknown, input: { expectedOwner: number; owner: number; maintainer?: number[] }) {
        calls.assign.push({ domainId, tid, input });
        const current = trainingRows.find((row) => String(row.docId) === String(tid)) || currentContainer;
        if (!current) {
            const error: any = new Error('training');
            error.name = 'TrainingNotFoundError';
            throw error;
        }
        if (current.kind !== 'course') throw new TestValidationError('Not a course');
        if (current.owner !== input.expectedOwner) throw new TestValidationError('课程负责人已变更，请刷新后重试');
        current.owner = input.owner;
        current.maintainer = [...new Set((input.maintainer || []).filter((uid) => uid !== input.owner))];
        return current;
    },
};

const contestStub = {
    async get() {
        return { docId: 'contest' };
    },
    getMulti() {
        return cursor();
    },
};

const practiceIntegrityStub = {
    practiceIntegrityService: {
        async getLatestPublished() {
            return publishedIntegrity;
        },
    },
};

const contextualCompletionStub = {
    contextualCompletionService: {
        async getCompletedByScope() {
            return contextualDoneByScope;
        },
        async getCompletedCounts() {
            return new Map<number, number>();
        },
    },
};

const storageStub = {
    async put(...args: any[]) {
        calls.storagePuts.push(args);
    },
    async getMeta() {
        return { size: 12, lastModified: new Date('2026-07-12'), etag: 'etag' };
    },
    async del(...args: any[]) {
        calls.storageDeletes.push(args);
    },
    async signDownloadLink(...args: any[]) {
        calls.storageSigns.push(args);
        return '/signed';
    },
    async list() {
        return [];
    },
};

const userStub = {
    async getById() {
        return { _id: 7, uname: 'owner' };
    },
    async getList(_domainId: string, uids: number[]) {
        calls.userLists.push([...uids]);
        return Object.fromEntries(
            uids.map((uid) => {
                const loaded = usersById[uid] || { _id: uid, uname: `user${uid}` };
                return [uid, loaded];
            }),
        );
    },
    async getListForRender() {
        return {};
    },
    async listGroup() {
        return [];
    },
};

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}

class HandlerStub {}
const serverStub = {
    Handler: HandlerStub,
    param: noopDecorator,
    post: noopDecorator,
    Types: new Proxy({}, { get: () => () => ({}) }),
};

const errors = {
    HydroError,
    LocalizedErrorText,
    FileLimitExceededError: class extends Error {},
    FileUploadError: class extends Error {},
    localizeErrorParameter,
    localizedErrorText,
    NotFoundError: TestNotFoundError,
    ProblemNotFoundError: TestProblemNotFoundError,
    ValidationError: TestValidationError,
    PermissionError: TestPermissionError,
    TrainingNotFoundError: class TestTrainingNotFoundError extends Error {
        name = 'TrainingNotFoundError';
    },
};

const trainingRoutes: Record<string, any> = {};
const courseRoutes: Record<string, any> = {};
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const fromHandler = parent?.filename?.includes('/packages/hydrooj/src/handler/');
    const fromSrc = parent?.filename?.includes('/packages/hydrooj/src/');
    if (fromHandler && request === '../error') return errors;
    if (fromSrc && request === '../model/builtin') return { PERM, PRIV, STATUS };
    if (fromSrc && request === '../model/contest') return contestStub;
    if (fromSrc && request === '../model/contextual-completion') return contextualCompletionStub;
    if (fromSrc && request === '../model/course-portrait') {
        return { isCoursePortraitPublished: async () => false, deleteCoursePortrait: async () => undefined };
    }
    if (fromSrc && request === '../model/course-video-progress') {
        return {
            async deleteCourseVideoProgress() {
                return undefined;
            },
            async loadUserCourseProgress() {
                return [];
            },
        };
    }
    if (fromSrc && request === '../model/document') {
        return {
            TYPE_PROBLEM: 10,
            TYPE_TRAINING: 40,
            coll: {
                async findOne(filter: Record<string, any>) {
                    if (
                        !currentContainer
                        || currentContainer.domainId !== filter.domainId
                        || String(currentContainer.docId) !== String(filter.docId)
                    ) {
                        return null;
                    }
                    return currentContainer;
                },
                async updateOne(filter: Record<string, any>, update: { $set?: Record<string, any> }, options?: Record<string, any>) {
                    calls.docUpdates.push({ filter, update, options });
                    if (
                        !currentContainer
                        || currentContainer.domainId !== filter.domainId
                        || String(currentContainer.docId) !== String(filter.docId)
                    ) {
                        return { matchedCount: 0, modifiedCount: 0 };
                    }
                    if ('files' in filter && JSON.stringify(filter.files) !== JSON.stringify(currentContainer.files)) {
                        return { matchedCount: 0, modifiedCount: 0 };
                    }
                    if ('dag' in filter && JSON.stringify(filter.dag) !== JSON.stringify(currentContainer.dag)) {
                        return { matchedCount: 0, modifiedCount: 0 };
                    }
                    currentContainer = { ...currentContainer, ...(update.$set || {}) };
                    return { matchedCount: 1, modifiedCount: 1 };
                },
            },
            getMultiStatus: () => cursor(),
            getMulti(domain: string, docType: number, query: { docId: { $in: number[] } }) {
                expect(docType).to.equal(10);
                return cursor(query.docId.$in.map((id) => problemDocs.get(id)).filter((doc) => doc?.domainId === domain));
            },
        };
    }
    if (fromSrc && request === '../model/oplog') {
        return {
            async log() {
                return undefined;
            },
        };
    }
    if (fromSrc && request === '../model/practice-integrity') return practiceIntegrityStub;
    if (fromSrc && request === '../model/problem') return problemStub;
    if (fromSrc && request === '../model/problem-access') return problemAccessStub;
    if (typeof request === 'string' && request.includes('krypton-collect')) {
        return {
            async listByCourse() {
                return [];
            },
            async listByCourseChapter() {
                return [];
            },
        };
    }
    if (fromSrc && request === '../model/storage') return storageStub;
    if (fromSrc && request === '../model/system') return { get: () => 1000 };
    if (fromSrc && request === '../model/problem-set-access') {
        return {
            canManageProblemSet(user: any, tdoc: any) {
                return user.own?.(tdoc) || user.hasPerm?.(PERM.PERM_EDIT_TRAINING);
            },
            problemSetAccessService: {
                async evaluate() {
                    return problemSetAccessDecision;
                },
                async evaluateMany(_domainId: string, _user: unknown, tdocs: any[]) {
                    return new Map(tdocs.map((tdoc) => [String(tdoc.docId), problemSetAccessDecision]));
                },
                stageIsAccessible(decision: any) {
                    return decision?.accessible !== false && decision?.stageAccess === 'all';
                },
                async assertAccessible() {
                    if (!problemSetAccessDecision.accessible) {
                        const error: any = new Error('training');
                        error.name = 'NotFoundError';
                        throw error;
                    }
                    return problemSetAccessDecision;
                },
                async assertStageEnterable() {
                    if (!problemSetAccessDecision.accessible) {
                        const error: any = new Error('training');
                        error.name = 'NotFoundError';
                        throw error;
                    }
                    return problemSetAccessDecision;
                },
                async hasActiveEntitlement() {
                    return false;
                },
                async listActiveTargetIds() {
                    return [];
                },
            },
        };
    }
    if (fromSrc && request === '../model/training') return trainingStub;
    if (fromSrc && request === '../model/user') return userStub;
    if (fromHandler && request === '../service/server') return serverStub;
    if (parent?.filename?.includes('/lib/course-live-ref.ts') && request === '../model/training') return trainingStub;
    return originalLoad.call(this, request, parent, isMain);
};

let loadPracticeList: typeof import('../src/lib/practice-list').loadPracticeList;
let trainingModule: typeof import('../src/handler/training');
let courseModule: typeof import('../src/handler/course');
try {
    const trainingPath = require.resolve('../src/handler/training.ts');
    const coursePath = require.resolve('../src/handler/course.ts');
    delete require.cache[trainingPath];
    delete require.cache[coursePath];
    delete require.cache[require.resolve('../src/lib/course-live-ref.ts')];
    loadPracticeList = require('../src/lib/practice-list').loadPracticeList;
    trainingModule = require(trainingPath);
    courseModule = require(coursePath);
} finally {
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (typeof request === 'string' && request.includes('krypton-collect')) {
            return {
                async listByCourse() {
                    return [];
                },
                async listByCourseChapter() {
                    return [];
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
}

void trainingModule.apply({
    Route(name: string, _path: string, HandlerClass: any) {
        trainingRoutes[name] = HandlerClass;
    },
} as any);
void courseModule.apply({
    Route(name: string, _path: string, HandlerClass: any) {
        courseRoutes[name] = HandlerClass;
    },
} as any);

function makeUser(overrides: Record<string, unknown> = {}) {
    const perms = new Set<bigint>([PERM.PERM_VIEW_PROBLEM, PERM.PERM_CREATE_TRAINING, PERM.PERM_CREATE_COURSE]);
    return {
        _id: 42,
        _problemAclLoaded: true,
        _problemAclDomainId: 'system',
        _permitPids: new Set<number>(),
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _aclFencedPids: new Set<number>(),
        timeZone: 'Asia/Shanghai',
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => perms.has(perm)),
        hasPriv: (wanted: number) => wanted === PRIV.PRIV_USER_PROFILE,
        own: (doc: any) => doc?.owner === 42,
        ...overrides,
    } as any;
}

function makeHandler(HandlerClass: any, user = makeUser()) {
    const handler = new HandlerClass();
    Object.assign(handler, {
        ctx: { parallel: async () => undefined, setting: { get: () => false } },
        domain: { _id: 'system' },
        user,
        url: () => '/target',
        back() {
            handler.response.redirect = '/back';
        },
        checkPerm: () => undefined,
        checkPriv(priv: number) {
            if (!user.hasPriv(priv)) throw new TestPermissionError();
        },
        request: { files: {} },
        response: {
            body: {},
            addHeader() {
                return undefined;
            },
        },
        async paginate(value: any) {
            const docs = await value.toArray();
            return [docs, 1, docs.length];
        },
    });
    return handler;
}

async function captureFailure(callback: () => Promise<unknown>) {
    try {
        await callback();
        return null;
    } catch (error) {
        return error as Error;
    }
}

beforeEach(() => {
    calls.add.length = 0;
    calls.edit.length = 0;
    calls.events.length = 0;
    calls.containerGets.length = 0;
    calls.get.length = 0;
    calls.getList.length = 0;
    calls.getListViewableAuthorized.length = 0;
    calls.getViewableAuthorized.length = 0;
    calls.viewContexts.length = 0;
    calls.selections.length = 0;
    calls.storageDeletes.length = 0;
    calls.storagePuts.length = 0;
    calls.storageSigns.length = 0;
    calls.trainingQueries.length = 0;
    calls.mindmapSnapshots.length = 0;
    calls.trainingStatusWrites.length = 0;
    calls.assign.length = 0;
    calls.userLists.length = 0;
    calls.trainingDeletes.length = 0;
    calls.sequence.length = 0;
    calls.mindmapCas.length = 0;
    calls.docUpdates.length = 0;
    editFailuresRemaining = 0;
    clobberMindmapAfterWrite = null;
    mindmapAfterRead = null;
    usersById = {};
    denySelection = false;
    problemSetAccessDecision = { discoverable: true, accessible: true, enrolled: false, sources: [{ kind: 'public' }], stageAccess: 'all' };
    problemDocs.clear();
    currentContainer = null;
    currentTrainingStatus = null;
    trainingRows = [];
    trainingStatusRows = [];
    problemStatuses = {};
    publishedIntegrity = null;
    contextualDoneByScope = new Map();
    boundGroupIds = [];
    boundGroupError = null;
    v3Maps.clear();
    v3NodesByMap.clear();
    mindmapDeleteCalls.length = 0;
});

const MAP_A = '64b000000000000000000001';
const ROOT_A = '64b000000000000000000011';
const NOW = new Date('2026-07-20T12:00:00.000Z');

function seedV3Map(map: V3MapFixture, nodes: V3NodeFixture[]) {
    v3Maps.set(map._id.toHexString(), map);
    v3NodesByMap.set(map._id.toHexString(), nodes);
}

describe('P3.20 course mindmap binding and projection', () => {
    const PUBLIC_MAP = '64b000000000000000000031';
    const PUBLIC_ROOT = '64b000000000000000000030';
    const OTHER_PUBLIC_MAP = '64b000000000000000000032';
    const OTHER_PUBLIC_ROOT = '64b000000000000000000033';
    const DRAFT_MAP = '64b000000000000000000034';
    const DRAFT_ROOT = '64b000000000000000000035';
    const TEACHER_MAP = '64b000000000000000000036';
    const TEACHER_ROOT = '64b000000000000000000037';
    const OTHER_TEACHER_MAP = '64b000000000000000000038';
    const OTHER_TEACHER_ROOT = '64b000000000000000000039';
    const NODE_ARRAY = '64b000000000000000000041';
    const NODE_LOOP = '64b000000000000000000042';
    const NODE_WHILE = '64b000000000000000000043';
    const NODE_OTHER = '64b000000000000000000044';
    const TEACHER_NODE = '64b000000000000000000045';
    const PROBLEM_SET = '64b0000000000000000000c1';

    function makePublicMap(id: string, rootId: string, title: string, visibility: 'public' | 'teachers_only' | 'draft', order: number): V3MapFixture {
        return {
            _id: new ObjectId(id),
            kind: 'public',
            title,
            rootNodeId: new ObjectId(rootId),
            layoutDirection: 'RIGHT',
            order,
            publicVisibility: visibility,
            ownerUid: null,
            createdAt: NOW,
            updatedAt: NOW,
        };
    }

    function makeTeacherMap(id: string, rootId: string, title: string, ownerUid: number): V3MapFixture {
        return {
            _id: new ObjectId(id),
            kind: 'teacher',
            title,
            rootNodeId: new ObjectId(rootId),
            layoutDirection: 'RIGHT',
            order: 0,
            domainId: 'system',
            ownerUid,
            sourcePublicMapId: null,
            sourcePublicMapSyncedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
        };
    }

    function makeNode(
        id: string,
        mapId: string,
        parentId: string | null,
        topic: string,
        order: number,
        problemDocIds?: number[],
    ): V3NodeFixture {
        return {
            _id: new ObjectId(id),
            mapId: new ObjectId(mapId),
            parentId: parentId ? new ObjectId(parentId) : null,
            topic,
            order,
            tags: [],
            ...(problemDocIds !== undefined ? { problemDocIds } : {}),
            createdAt: NOW,
            updatedAt: NOW,
        };
    }

    function chaptersJson() {
        return JSON.stringify([{ _id: 1, title: '第一章', pids: [], tids: [] }]);
    }

    function operationMethodName(operation: string) {
        const camel = `_${operation}`.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
        return `post${camel}`;
    }

    function dispatchMissingOperation(handler: Record<string, unknown>, operation: string) {
        const method = operationMethodName(operation);
        if (typeof handler[method] === 'function') throw new Error(`operation ${operation} is still implemented`);
        throw new InvalidOperationError(operation);
    }

    function bindCourseUrls(handler: { url: (name: string, args?: Record<string, unknown>) => string }) {
        handler.url = (name: string, args: Record<string, unknown> = {}) => {
            if (name === 'course_edit') {
                const query = args.query as { tab?: string } | undefined;
                const suffix = query?.tab ? `?tab=${query.tab}` : '';
                return `/course/${String(args.tid || '')}/edit${suffix}`;
            }
            return '/target';
        };
    }

    function problem(docId: number, title: string, extra: Record<string, unknown> = {}) {
        return {
            domainId: 'system',
            docId,
            pid: `P${docId}`,
            owner: 7,
            title,
            hidden: false,
            ...extra,
        };
    }

    it('does not load a bound mindmap during the ordinary chapter view', async () => {
        seedV3Map(makePublicMap(PUBLIC_MAP, PUBLIC_ROOT, '程序设计', 'teachers_only', 0), [
            makeNode(PUBLIC_ROOT, PUBLIC_MAP, null, '程序设计', 0),
        ]);
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 7,
            kind: 'course',
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            mindmapId: new ObjectId(PUBLIC_MAP),
            dag: [],
        };
        const handler = makeHandler(courseRoutes.course_detail);
        await handler.get('forged-domain', 'course');
        expect(handler.response.body.view).to.equal('overview');
        expect(handler.response.body.courseMindmap).to.equal(null);
        expect(calls.mindmapSnapshots).to.deep.equal([]);
    });

    it('keeps course GET open when a referenced problem set is gone', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 7,
            kind: 'course',
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            dag: [
                { _id: 1, title: 'Missing', pids: [], requireNids: [], problemSetId: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
            ],
        };
        const handler = makeHandler(courseRoutes.course_detail);
        await handler.get('forged-domain', 'course');
        expect(handler.response.body.staleReferencedProblemSetIds).to.deep.equal(['aaaaaaaaaaaaaaaaaaaaaaaa']);
        expect(handler.response.body.chapters.map((chapter: { pids: number[] }) => chapter.pids)).to.deep.equal([[]]);
    });

    it('writes a published public or own teacher mindmapId and rejects draft, other-teacher, or ordinary node ids', async () => {
        seedV3Map(makePublicMap(PUBLIC_MAP, PUBLIC_ROOT, '程序设计', 'teachers_only', 1), [
            makeNode(PUBLIC_ROOT, PUBLIC_MAP, null, '程序设计', 0),
            makeNode(NODE_ARRAY, PUBLIC_MAP, PUBLIC_ROOT, '数组', 0),
        ]);
        seedV3Map(makePublicMap(DRAFT_MAP, DRAFT_ROOT, '草稿导图', 'draft', 2), [
            makeNode(DRAFT_ROOT, DRAFT_MAP, null, '草稿导图', 0),
        ]);
        seedV3Map(makeTeacherMap(OTHER_TEACHER_MAP, OTHER_TEACHER_ROOT, '他人导图', 99), [
            makeNode(OTHER_TEACHER_ROOT, OTHER_TEACHER_MAP, null, '他人导图', 0, []),
        ]);
        const courseId = new ObjectId();
        currentContainer = {
            docId: courseId,
            kind: 'course',
            owner: 42,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [], tids: [] }],
        };
        const editor = makeHandler(courseRoutes.course_edit);
        editor.tdoc = currentContainer;
        const written = await captureFailure(() => editor.post('system', courseId, 'Course', '', chaptersJson(), '', '', [], PUBLIC_MAP));
        expect(written).to.equal(null);
        expect(calls.edit.at(-1)[2].mindmapId.toHexString()).to.equal(PUBLIC_MAP);
        expect(calls.edit.at(-1)[3].knowledgeCourseNodeId).to.equal(1);

        calls.edit.length = 0;
        const nodeRejected = await captureFailure(() => editor.post('system', courseId, 'Course', '', chaptersJson(), '', '', [], NODE_ARRAY));
        expect(nodeRejected?.name).to.equal('ValidationError');
        expect(String(nodeRejected?.message).includes('只能绑定已发布的公共导图或本人的教师导图')).to.equal(true);
        expect(calls.edit).to.have.length(0);

        const draftRejected = await captureFailure(() => editor.post('system', courseId, 'Course', '', chaptersJson(), '', '', [], DRAFT_MAP));
        expect(draftRejected?.name).to.equal('ValidationError');
        expect(String(draftRejected?.message).includes('只能绑定已发布的公共导图或本人的教师导图')).to.equal(true);
        expect(calls.edit).to.have.length(0);

        const otherTeacherRejected = await captureFailure(() =>
            editor.post('system', courseId, 'Course', '', chaptersJson(), '', '', [], OTHER_TEACHER_MAP),
        );
        expect(otherTeacherRejected?.name).to.equal('ValidationError');
        expect(calls.edit).to.have.length(0);
    });

    it('clears the binding when the saved value is empty', async () => {
        const courseId = new ObjectId();
        currentContainer = {
            docId: courseId,
            kind: 'course',
            owner: 42,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            mindmapId: new ObjectId(PUBLIC_MAP),
            dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [], tids: [] }],
        };
        const editor = makeHandler(courseRoutes.course_edit);
        editor.tdoc = currentContainer;
        await editor.post('system', courseId, 'Course', '', chaptersJson(), '', '', [], '');
        expect(calls.edit.at(-1)[3].mindmapId).to.equal(1);
        expect(calls.edit.at(-1)[3].knowledgeCourseNodeId).to.equal(1);
        expect(Object.hasOwn(calls.edit.at(-1)[2], 'mindmapId')).to.equal(false);
    });

    it('generates chapters from the bound mindmap and rejects an unbound course', async () => {
        seedV3Map(makePublicMap(PUBLIC_MAP, PUBLIC_ROOT, '程序设计', 'teachers_only', 0), [
            makeNode(PUBLIC_ROOT, PUBLIC_MAP, null, '程序设计', 0),
            makeNode(NODE_ARRAY, PUBLIC_MAP, PUBLIC_ROOT, '数组', 0),
            makeNode(NODE_LOOP, PUBLIC_MAP, PUBLIC_ROOT, '循环', 1),
            makeNode(NODE_WHILE, PUBLIC_MAP, NODE_LOOP, 'while', 0),
        ]);
        const courseId = new ObjectId();
        currentContainer = {
            docId: courseId,
            kind: 'course',
            owner: 42,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [], tids: [] }],
        };
        const editor = makeHandler(courseRoutes.course_edit);
        editor.tdoc = currentContainer;
        const missing = await captureFailure(() => editor.postGenerateChapters('system', courseId));
        expect(missing?.name).to.equal('ValidationError');
        expect(String(missing?.message).includes('先绑定知识导图')).to.equal(true);
        expect(calls.edit).to.have.length(0);

        currentContainer = { ...currentContainer, mindmapId: new ObjectId(PUBLIC_MAP) };
        editor.tdoc = currentContainer;
        const error = await captureFailure(() => editor.postGenerateChapters('system', courseId));
        expect(error).to.equal(null);
        const dag = calls.edit.at(-1)[2].dag;
        expect(dag.map((chapter: { title: string }) => chapter.title)).to.deep.equal(['数组', '循环']);
        expect(dag[1].sections.map((section: { title: string }) => section.title)).to.deep.equal(['while']);
    });

    it('shows chapter problems on the bound mindmap and hides hidden or other-map problems', async () => {
        seedV3Map(makePublicMap(PUBLIC_MAP, PUBLIC_ROOT, '程序设计', 'teachers_only', 0), [
            makeNode(PUBLIC_ROOT, PUBLIC_MAP, null, '程序设计', 0),
            makeNode(NODE_ARRAY, PUBLIC_MAP, PUBLIC_ROOT, '数组', 0),
        ]);
        seedV3Map(makePublicMap(OTHER_PUBLIC_MAP, OTHER_PUBLIC_ROOT, '操作系统', 'public', 1), [
            makeNode(OTHER_PUBLIC_ROOT, OTHER_PUBLIC_MAP, null, '操作系统', 0),
            makeNode(NODE_OTHER, OTHER_PUBLIC_MAP, OTHER_PUBLIC_ROOT, '进程', 0),
        ]);
        trainingRows = [{
            domainId: 'system',
            docId: PROBLEM_SET,
            kind: 'problem_set',
            dag: [{ _id: 1, title: '阶段', pids: [21] }],
        }];
        problemDocs.set(11, problem(11, '数组题', { knowledgeNodeIds: [new ObjectId(NODE_ARRAY)] }));
        problemDocs.set(12, problem(12, '未挂载题'));
        problemDocs.set(13, problem(13, '隐藏题', { hidden: true, knowledgeNodeIds: [new ObjectId(NODE_ARRAY)] }));
        problemDocs.set(14, problem(14, '别的图', { knowledgeNodeIds: [new ObjectId(NODE_OTHER)] }));
        problemDocs.set(15, problem(15, '托管知识点', { managedAuthoring: { selectedMindmapNodeIds: [new ObjectId(NODE_ARRAY)] } }));
        problemDocs.set(21, problem(21, '题集题', { knowledgeNodeIds: [new ObjectId(NODE_ARRAY)] }));
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 7,
            kind: 'course',
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            mindmapId: new ObjectId(PUBLIC_MAP),
            dag: [{
                _id: 1,
                title: '第一章',
                pids: [11, 12, 13, 14, 15],
                problemSetId: PROBLEM_SET,
                requireNids: [],
            }],
        };
        const handler = makeHandler(courseRoutes.course_detail);
        const viewed = await captureFailure(() => handler.get('forged-domain', 'course', 'mindmap'));
        expect(viewed).to.equal(null);
        const problems = handler.response.body.courseMindmap?.problems || [];
        expect(problems.map((item: { docId: number }) => item.docId).sort((left: number, right: number) => left - right)).to.deep.equal([11, 15, 21]);

        // Bound teacher map projects explicit problemDocIds pointers while still hiding hidden problems from non-managers
        seedV3Map(makeTeacherMap(TEACHER_MAP, TEACHER_ROOT, '教师导图', 7), [
            makeNode(TEACHER_ROOT, TEACHER_MAP, null, '教师导图', 0, []),
            makeNode(TEACHER_NODE, TEACHER_MAP, TEACHER_ROOT, '数组专题', 0, [12, 13]),
        ]);
        currentContainer = { ...currentContainer, mindmapId: new ObjectId(TEACHER_MAP) };
        const teacherViewErr = await captureFailure(() => handler.get('forged-domain', 'course', 'mindmap'));
        expect(teacherViewErr).to.equal(null);
        const teacherProblems = handler.response.body.courseMindmap?.problems || [];
        expect(teacherProblems.map((item: { docId: number }) => item.docId)).to.deep.equal([12]);
    });

    it('reports create_mindmap and delete_mindmap as missing operations', () => {
        const editor = makeHandler(courseRoutes.course_edit);
        const created = captureFailure(() => Promise.resolve(dispatchMissingOperation(editor, 'create_mindmap')));
        const deleted = captureFailure(() => Promise.resolve(dispatchMissingOperation(editor, 'delete_mindmap')));
        return Promise.all([created, deleted]).then(([createError, deleteError]) => {
            expect(createError?.name).to.equal('InvalidOperationError');
            expect(deleteError?.name).to.equal('InvalidOperationError');
        });
    });

    it('publishes mindmapWorkspace with available maps and capabilities on the editor', async () => {
        seedV3Map(makePublicMap(OTHER_PUBLIC_MAP, OTHER_PUBLIC_ROOT, '操作系统', 'public', 0), [
            makeNode(OTHER_PUBLIC_ROOT, OTHER_PUBLIC_MAP, null, '操作系统', 0),
        ]);
        seedV3Map(makePublicMap(PUBLIC_MAP, PUBLIC_ROOT, '程序设计', 'teachers_only', 1), [
            makeNode(PUBLIC_ROOT, PUBLIC_MAP, null, '程序设计', 0),
        ]);
        seedV3Map(makeTeacherMap(TEACHER_MAP, TEACHER_ROOT, '我的导图', 42), [
            makeNode(TEACHER_ROOT, TEACHER_MAP, null, '我的导图', 0, []),
        ]);
        const courseId = new ObjectId();
        const course = {
            docId: courseId,
            kind: 'course',
            owner: 42,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            mindmapId: new ObjectId(PUBLIC_MAP),
            dag: [],
        };
        currentContainer = course;
        const editor = makeHandler(courseRoutes.course_edit);
        editor.tdoc = course;
        await editor.get('system');
        expect(editor.response.body.mindmapWorkspace.bindingState).to.equal('public_readonly');
        expect(editor.response.body.mindmapWorkspace.boundMindmapId).to.equal(PUBLIC_MAP);
        expect(editor.response.body.mindmapWorkspace.canEditStructure).to.equal(false);
        expect(editor.response.body.mindmapWorkspace.canForkPublic).to.equal(true);
        expect(editor.response.body.mindmapWorkspace.availablePublicMaps.map((m: { _id: string }) => m._id)).to.deep.equal([
            OTHER_PUBLIC_MAP,
            PUBLIC_MAP,
        ]);
        expect(editor.response.body.mindmapWorkspace.availableTeacherMaps.map((m: { _id: string }) => m._id)).to.deep.equal([TEACHER_MAP]);

        const teacherOwned = makeHandler(courseRoutes.course_edit);
        teacherOwned.tdoc = { ...course, mindmapId: new ObjectId(TEACHER_MAP) };
        await teacherOwned.get('system');
        expect(teacherOwned.response.body.mindmapWorkspace.bindingState).to.equal('teacher_owned');
        expect(teacherOwned.response.body.mindmapWorkspace.canEditStructure).to.equal(true);

        const unbound = makeHandler(courseRoutes.course_edit);
        unbound.tdoc = { ...course, mindmapId: undefined };
        await unbound.get('system');
        expect(unbound.response.body.mindmapWorkspace.bindingState).to.equal('unbound');
        expect(unbound.response.body.mindmapWorkspace.boundMindmapId).to.equal(null);
    });

    it('redirects the course mindmap route to the course workbench mindmap tab', async () => {
        seedV3Map(makePublicMap(PUBLIC_MAP, PUBLIC_ROOT, '程序设计', 'teachers_only', 0), [
            makeNode(PUBLIC_ROOT, PUBLIC_MAP, null, '程序设计', 0),
        ]);
        const courseId = new ObjectId();
        currentContainer = {
            docId: courseId,
            kind: 'course',
            owner: 42,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            mindmapId: new ObjectId(PUBLIC_MAP),
            dag: [],
        };
        const bound = makeHandler(courseRoutes.course_mindmap_edit);
        bound.tdoc = currentContainer;
        bindCourseUrls(bound);
        const boundError = await captureFailure(() => bound.get());
        expect(boundError).to.equal(null);
        expect(bound.response.redirect).to.equal(`/course/${courseId.toHexString()}/edit?tab=mindmap`);

        currentContainer = { ...currentContainer, mindmapId: undefined };
        const unbound = makeHandler(courseRoutes.course_mindmap_edit);
        unbound.tdoc = currentContainer;
        bindCourseUrls(unbound);
        const unboundError = await captureFailure(() => unbound.get());
        expect(unboundError).to.equal(null);
        expect(unbound.response.redirect).to.equal(`/course/${courseId.toHexString()}/edit?tab=mindmap`);
    });

    it('respects mindmapCopyMode and strips cross-teacher private mindmap on copy without copying legacy knowledgeCourseNodeId', async () => {
        seedV3Map(makePublicMap(MAP_A, ROOT_A, '算法', 'public', 0), [
            makeNode(ROOT_A, MAP_A, null, '算法', 0),
        ]);
        seedV3Map(makeTeacherMap(OTHER_TEACHER_MAP, OTHER_TEACHER_ROOT, '他人私有导图', 99), [
            makeNode(OTHER_TEACHER_ROOT, OTHER_TEACHER_MAP, null, '他人私有导图', 0, []),
        ]);
        const courseId = new ObjectId();
        const course = {
            docId: courseId,
            kind: 'course',
            owner: 42,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            knowledgeCourseNodeId: new ObjectId(PUBLIC_MAP),
            mindmapId: new ObjectId(MAP_A),
            dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [], tids: [] }],
        };
        currentContainer = course;
        const editor = makeHandler(courseRoutes.course_edit);
        editor.tdoc = course;
        const keepErr = await captureFailure(() => editor.postCopy('system', courseId));
        expect(keepErr).to.equal(null);
        expect(calls.add.at(-1)[7].knowledgeCourseNodeId).to.equal(undefined);
        expect(calls.add.at(-1)[7].mindmapId.toHexString()).to.equal(MAP_A);

        const stripErr = await captureFailure(() => editor.postCopy('system', courseId, 'none'));
        expect(stripErr).to.equal(null);
        expect(calls.add.at(-1)[7].mindmapId).to.equal(undefined);

        const crossTeacherCourse = { ...course, mindmapId: new ObjectId(OTHER_TEACHER_MAP) };
        currentContainer = crossTeacherCourse;
        editor.tdoc = crossTeacherCourse;
        const crossErr = await captureFailure(() => editor.postCopy('system', courseId));
        expect(crossErr).to.equal(null);
        expect(calls.add.at(-1)[7].mindmapId).to.equal(undefined);
    });

    it('does not delete a mindmap when the course is deleted', async () => {
        const courseId = new ObjectId();
        seedV3Map(makeTeacherMap(TEACHER_MAP, TEACHER_ROOT, '教师导图', 42), [
            makeNode(TEACHER_ROOT, TEACHER_MAP, null, '教师导图', 0, []),
        ]);
        currentContainer = {
            docId: courseId,
            kind: 'course',
            owner: 42,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            mindmapId: new ObjectId(TEACHER_MAP),
            dag: [],
        };
        const editor = makeHandler(courseRoutes.course_edit);
        await editor.postDelete('system', courseId);
        expect(v3Maps.has(TEACHER_MAP)).to.equal(true);
        expect(mindmapDeleteCalls).to.have.length(0);
    });

    it('refuses mindmap edits from a teacher who cannot edit the course', async () => {
        const courseId = new ObjectId();
        currentContainer = {
            docId: courseId,
            kind: 'course',
            owner: 7,
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            dag: [],
        };
        const mindmap = makeHandler(courseRoutes.course_mindmap_edit);
        const denied = await captureFailure(() => mindmap.prepare('system', courseId));
        expect(denied?.name).to.equal('PermissionError');
        expect(mindmapDeleteCalls).to.deep.equal([]);
    });
});

describe('P3.8 course workspace capabilities', () => {
    it('keeps the advertised system-admin create capability through handler prepare', async () => {
        const adminUser = makeUser({
            hasPerm: () => false,
            hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE || priv === PRIV.PRIV_EDIT_SYSTEM,
        });
        const listHandler = makeHandler(courseRoutes.course_main, adminUser);
        await listHandler.get('forged-domain', 1, '');
        expect(listHandler.response.body.canCreate).to.equal(true);

        const createHandler = makeHandler(courseRoutes.course_create, adminUser);
        createHandler.checkPerm = (perm: bigint) => {
            if (!adminUser.hasPerm(perm)) throw new TestPermissionError();
        };
        const error = await captureFailure(() => createHandler.prepare('forged-domain', null));
        expect(error).to.equal(null);
    });

    it('does not treat create permission as edit-all permission', async () => {
        trainingRows = [
            { docId: 'own', owner: 42, kind: 'course', title: 'Own', dag: [] },
            { docId: 'other', owner: 7, kind: 'course', title: 'Other', dag: [] },
        ];
        const handler = makeHandler(courseRoutes.course_main);
        await handler.get('forged-domain', 1, '');
        expect(handler.response.body.canCreate).to.equal(true);
        expect(handler.response.body.managedIds).to.deep.equal(['own']);
        expect(handler.response.body.tcount).to.equal(2);
        expect(handler.response.body.canAssign).to.equal(false);
        expect(calls.trainingQueries[0].domainId).to.equal('system');
        expect(calls.trainingQueries[0].query.$or).to.deep.include({ owner: 42 });
    });

    it('lets course editors CAS-assign owner and maintainers and rejects owners without edit-all', async () => {
        currentContainer = { domainId: 'system', docId: 'course', owner: 42, maintainer: [8], kind: 'course', title: 'Own', dag: [] };
        const ownerOnly = makeHandler(courseRoutes.course_edit);
        await ownerOnly.prepare('forged-domain', 'course');
        const denied = await captureFailure(() => ownerOnly.postAssign('forged-domain', 'course', 7, 42, [8]));
        expect(denied?.name).to.equal('PermissionError');
        expect(calls.assign).to.deep.equal([]);

        currentContainer = { domainId: 'system', docId: 'course', owner: 7, maintainer: [8], kind: 'course', title: 'Own', dag: [] };
        const editor = makeHandler(
            courseRoutes.course_edit,
            makeUser({
                hasPerm: (perm: bigint) => perm === PERM.PERM_EDIT_COURSE || perm === PERM.PERM_VIEW_PROBLEM,
                hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
            }),
        );
        await editor.prepare('forged-domain', 'course');
        await editor.postAssign('forged-domain', 'course', 7, 42, [8, 42]);
        expect(calls.assign[0].input).to.deep.equal({ expectedOwner: 7, owner: 42, maintainer: [8, 42] });
        expect(editor.response.body.ok).to.equal(true);
        expect(editor.response.body.expectedOwner).to.equal(42);
        expect(editor.response.body.owner._id).to.equal(42);
        expect(editor.response.body.maintainers.map((user: { _id: number }) => user._id)).to.deep.equal([8]);

        currentContainer = { domainId: 'system', docId: 'course', owner: 9, maintainer: [], kind: 'course', title: 'Moved', dag: [] };
        const stale = makeHandler(
            courseRoutes.course_edit,
            makeUser({
                hasPerm: (perm: bigint) => perm === PERM.PERM_EDIT_COURSE || perm === PERM.PERM_VIEW_PROBLEM,
                hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
            }),
        );
        await stale.prepare('forged-domain', 'course');
        const mismatch = await captureFailure(() => stale.postAssign('forged-domain', 'course', 7, 42, []));
        expect(mismatch?.message).to.equal('课程负责人已变更，请刷新后重试');

        usersById[99] = { _id: 0, uname: 'Unknown User' };
        const missing = makeHandler(
            courseRoutes.course_edit,
            makeUser({
                hasPerm: (perm: bigint) => perm === PERM.PERM_EDIT_COURSE || perm === PERM.PERM_VIEW_PROBLEM,
                hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
            }),
        );
        currentContainer = { domainId: 'system', docId: 'course', owner: 7, maintainer: [], kind: 'course', title: 'Own', dag: [] };
        await missing.prepare('forged-domain', 'course');
        const missingUser = await captureFailure(() => missing.postAssign('forged-domain', 'course', 7, 99, []));
        expect(missingUser?.message).to.equal('课程分配对象不存在');
    });

    it('does not run the ordinary course save pipeline before assign or delete operations', async () => {
        currentContainer = { domainId: 'system', docId: 'course', owner: 7, maintainer: [], kind: 'course', title: 'Own', dag: [] };
        const editor = makeHandler(
            courseRoutes.course_edit,
            makeUser({
                hasPerm: (perm: bigint) => perm === PERM.PERM_EDIT_COURSE || perm === PERM.PERM_VIEW_PROBLEM,
                hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
            }),
        );
        editor.tdoc = currentContainer;
        editor.args = { operation: 'assign' };
        editor.request.body = { operation: 'assign', expectedOwner: '7', owner: '42' };
        await editor.post('forged-domain', 'course');
        expect(calls.edit).to.deep.equal([]);
        expect(calls.add).to.deep.equal([]);

        editor.args = { operation: 'delete' };
        editor.request.body = { operation: 'delete' };
        await editor.post('forged-domain', 'course');
        expect(calls.edit).to.deep.equal([]);
        expect(calls.add).to.deep.equal([]);
        expect(calls.assign).to.deep.equal([]);
    });

    it('requires title and chapters and allows omitting the course overview', async () => {
        const handler = makeHandler(courseRoutes.course_create);
        const missingTitle = await captureFailure(() => handler.post('forged-domain', null));
        expect(missingTitle?.name).to.equal('ValidationError');
        expect(missingTitle?.message).to.equal('title');
        expect(calls.add).to.have.length(0);

        const missingChapters = await captureFailure(() => handler.post('forged-domain', null, 'Course', 'Overview'));
        expect(missingChapters?.name).to.equal('ValidationError');
        expect(missingChapters?.message).to.equal('chapters');
        expect(calls.add).to.have.length(0);

        await handler.post('forged-domain', null, 'Course', undefined, JSON.stringify([{ _id: 1, title: 'Chapter' }]));
        expect(calls.add[0][2]).to.equal('');
    });

    it('publishes assign users on the course list only for edit-all actors', async () => {
        trainingRows = [
            { docId: 'own', owner: 42, maintainer: [8], kind: 'course', title: 'Own', dag: [] },
            { docId: 'other', owner: 7, kind: 'course', title: 'Other', dag: [] },
        ];
        const editor = makeHandler(
            courseRoutes.course_main,
            makeUser({
                hasPerm: (perm: bigint) => perm === PERM.PERM_EDIT_COURSE || perm === PERM.PERM_VIEW_PROBLEM || perm === PERM.PERM_CREATE_COURSE,
                hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
            }),
        );
        await editor.get('forged-domain', 1, '');
        expect(editor.response.body.canAssign).to.equal(true);
        expect(editor.response.body.assignUsers['42']._id).to.equal(42);
        expect(editor.response.body.assignUsers['8']._id).to.equal(8);
    });

    it('passes the real enrollment status to course detail', async () => {
        currentTrainingStatus = { enroll: 1, donePids: [11] };
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 7,
            kind: 'course',
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            dag: [],
        };
        const handler = makeHandler(courseRoutes.course_detail);
        await handler.get('forged-domain', 'course');
        expect(handler.response.body.tsdoc).to.equal(currentTrainingStatus);
        expect(handler.response.body.canEnroll).to.equal(false);
    });

    it('publishes quiz creation only when a course manager can also create homework', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 42,
            kind: 'course',
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            dag: [],
        };
        const denied = makeHandler(courseRoutes.course_detail);
        await denied.get('forged-domain', 'course');
        expect(denied.response.body.canCreateQuiz).to.equal(false);

        const allowedUser = makeUser({
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_HOMEWORK,
        });
        const allowed = makeHandler(courseRoutes.course_detail, allowedUser);
        await allowed.get('forged-domain', 'course');
        expect(allowed.response.body.canCreateQuiz).to.equal(true);

        const privUser = makeUser({
            _id: 99,
            own: () => false,
            hasPerm: () => false,
            hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE || priv === PRIV.PRIV_EDIT_SYSTEM,
        });
        const priv = makeHandler(courseRoutes.course_detail, privUser);
        await priv.get('forged-domain', 'course');
        expect(priv.response.body.canManage).to.equal(true);
        expect(priv.response.body.canCreateQuiz).to.equal(true);
    });
});

describe('P1.4 contextual practice progress', () => {
    beforeEach(() => {
        problemDocs.set(11, { domainId: 'system', docId: 11, pid: 'P11', title: 'Context AC', owner: 7, hidden: false });
        problemDocs.set(12, { domainId: 'system', docId: 12, pid: 'P12', title: 'Global AC', owner: 7, hidden: false });
        problemStatuses = { 11: { status: STATUS.STATUS_ACCEPTED }, 12: { status: STATUS.STATUS_ACCEPTED } };
        publishedIntegrity = { revision: 1 };
        contextualDoneByScope = new Map([[1, new Set([11])]]);
    });

    it('counts only scoped completion facts in a controlled course and keeps legacy courses on global AC', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 7,
            kind: 'course',
            title: 'Course',
            content: '',
            description: '',
            courseGroupIds: [],
            dag: [{ _id: 1, title: 'Chapter', content: '', requireNids: [], pids: [11, 12], tids: [] }],
        };
        const controlled = makeHandler(courseRoutes.course_detail);
        await controlled.get('forged-domain', 'course');
        expect(controlled.response.body.chapters[0]).to.include({ doneCount: 1, totalCount: 2, progress: 50 });

        contextualDoneByScope = new Map();
        const emptyControlled = makeHandler(courseRoutes.course_detail);
        await emptyControlled.get('forged-domain', 'course');
        expect(emptyControlled.response.body.chapters[0]).to.include({ doneCount: 0, totalCount: 2, progress: 0 });

        publishedIntegrity = null;
        const legacy = makeHandler(courseRoutes.course_detail);
        await legacy.get('forged-domain', 'course');
        expect(legacy.response.body.chapters[0]).to.include({ doneCount: 2, totalCount: 2, progress: 100 });
    });

    it('shows only scoped completion facts without overwriting legacy problem-set progress', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'training',
            owner: 7,
            kind: 'training',
            title: 'Problem set',
            content: '',
            description: '',
            dag: [{ _id: 1, title: 'Stage', requireNids: [], pids: [11, 12] }],
        };
        const handler = makeHandler(trainingRoutes.training_detail);
        await handler.get('forged-domain', 'training');
        expect(handler.response.body.nsdict[1]).to.include({ progress: 50, isDone: false });
        expect(handler.response.body.nsdict[1].donePids).to.deep.equal([11]);
        expect(handler.response.body.integrityControlled).to.equal(true);
        expect(handler.response.body).to.include({ completedProblemCount: 1, totalProblemCount: 2 });
        expect(calls.trainingStatusWrites).to.deep.equal([]);
    });

    it('counts a repeated problem independently in each controlled detail scope', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'training',
            owner: 7,
            kind: 'training',
            title: 'Repeated problem set',
            content: '',
            description: '',
            dag: [
                { _id: 1, title: 'Stage one', requireNids: [], pids: [11] },
                { _id: 2, title: 'Stage two', requireNids: [1], pids: [11] },
            ],
        };
        contextualDoneByScope = new Map([[1, new Set([11])]]);

        const handler = makeHandler(trainingRoutes.training_detail);
        await handler.get('forged-domain', 'training');

        expect(handler.response.body).to.include({ completedProblemCount: 1, totalProblemCount: 2 });
        expect(handler.response.body.tsdoc).to.include({ done: false });
        expect(handler.response.body.nsdict[1].donePids).to.deep.equal([11]);
        expect(handler.response.body.nsdict[2].donePids).to.deep.equal([]);
    });

    it('does not treat an ordinary wrong answer or AC as attempted progress in a controlled problem set', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'training',
            owner: 7,
            kind: 'training',
            title: 'Problem set',
            content: '',
            description: '',
            dag: [{ _id: 1, title: 'Stage', requireNids: [], pids: [11, 12] }],
        };
        problemStatuses = { 11: { status: 2 }, 12: { status: STATUS.STATUS_ACCEPTED } };
        contextualDoneByScope = new Map();

        const handler = makeHandler(trainingRoutes.training_detail);
        await handler.get('forged-domain', 'training');

        expect(handler.response.body.nsdict[1]).to.include({ progress: 0, isDone: false, isOpen: true });
        expect(handler.response.body.nsdict[1].isProgress).to.equal(0);
        expect(handler.response.body.nsdict[1].donePids).to.deep.equal([]);
    });

    it('derives controlled list progress by scope without overwriting legacy status', async () => {
        const tid = new ObjectId();
        trainingRows = [
            {
                domainId: 'system',
                docId: tid,
                owner: 7,
                kind: 'training',
                title: 'Repeated problem set',
                content: '',
                description: '',
                dag: [
                    { _id: 1, title: 'Stage one', requireNids: [], pids: [11] },
                    { _id: 2, title: 'Stage two', requireNids: [1], pids: [11] },
                ],
            },
        ];
        const legacyStatus = { docId: tid, uid: 42, enroll: 1, donePids: [11], doneNids: [1, 2], done: true };
        trainingStatusRows = [legacyStatus];
        contextualDoneByScope = new Map();

        const read = async () => (await loadPracticeList('system', makeUser())).rows[0];
        const empty = await read();
        expect(empty).to.include({ id: String(tid), enrolled: true, doneCount: 0, problemCount: 2 });
        expect(empty.stages.map((stage) => stage.status)).to.deep.equal(['open', 'locked']);

        contextualDoneByScope = new Map([[1, new Set([11])]]);
        const partial = await read();
        expect(partial.doneCount).to.equal(1);
        expect(partial.stages.map((stage) => stage.status)).to.deep.equal(['done', 'open']);

        contextualDoneByScope = new Map([
            [1, new Set([11])],
            [2, new Set([11])],
        ]);
        const complete = await read();
        expect(complete.doneCount).to.equal(2);
        expect(complete.stages.map((stage) => stage.status)).to.deep.equal(['done', 'done']);
        expect(legacyStatus).to.deep.equal({ docId: tid, uid: 42, enroll: 1, donePids: [11], doneNids: [1, 2], done: true });
        expect(calls.trainingStatusWrites).to.deep.equal([]);
    });

    it('derives controlled progress for enrolled problem sets outside the current page', async () => {
        const currentTid = new ObjectId();
        const enrolledTid = new ObjectId();
        trainingRows = [
            {
                domainId: 'system',
                docId: currentTid,
                owner: 7,
                kind: 'training',
                title: 'Current page',
                content: '',
                description: '',
                dag: [{ _id: 1, title: 'Stage', requireNids: [], pids: [11] }],
            },
            {
                domainId: 'system',
                docId: enrolledTid,
                owner: 7,
                kind: 'training',
                title: 'Enrolled outside page',
                content: '',
                description: '',
                dag: [{ _id: 1, title: 'Stage', requireNids: [], pids: [11] }],
            },
        ];
        trainingStatusRows = [
            { docId: currentTid, uid: 42, enroll: 1, donePids: [11], doneNids: [1], done: true },
            { docId: enrolledTid, uid: 42, enroll: 1, donePids: [11], doneNids: [1], done: true },
        ];
        contextualDoneByScope = new Map();
        const page = await loadPracticeList('system', makeUser(), { pageSize: 1, q: 'Current page' });
        expect(page.total).to.equal(1);
        expect(page.rows.map((row) => row.id)).to.deep.equal([String(currentTid), String(enrolledTid)]);
        expect(page.rows[1]).to.include({ title: 'Enrolled outside page', doneCount: 0, problemCount: 1, enrolled: true });
        expect(page.rows[1].stages[0].status).to.equal('open');
        const secondPage = await loadPracticeList('system', makeUser(), { pageSize: 1, page: 2 });
        expect(secondPage.rows.map((row) => row.id)).to.deep.equal([String(enrolledTid)]);
        expect(secondPage.rows[0].doneCount).to.equal(0);
    });

    it('uses global problem status for uncontrolled cards and keeps enrollment unchanged', async () => {
        const tid = new ObjectId();
        trainingRows = [
            {
                domainId: 'system',
                docId: tid,
                owner: 7,
                kind: 'training',
                title: 'Legacy problem set',
                dag: [{ _id: 1, title: 'Stage', requireNids: [], pids: [11] }],
            },
        ];
        trainingStatusRows = [{ docId: tid, uid: 42, enroll: 1, donePids: [11], doneNids: [1], done: true }];
        publishedIntegrity = null;

        const { rows } = await loadPracticeList('system', makeUser());
        expect(rows[0]).to.include({ id: String(tid), enrolled: true, doneCount: 1 });
        problemStatuses = {};
        const changed = await loadPracticeList('system', makeUser());
        expect(changed.rows[0]).to.include({ enrolled: true, doneCount: 0 });
        expect(trainingStatusRows[0]).to.deep.equal({ docId: tid, uid: 42, enroll: 1, donePids: [11], doneNids: [1], done: true });
        expect(calls.trainingStatusWrites).to.deep.equal([]);
    });
});

describe('P3.5 course chapter content', () => {
    it('persists chapter markdown and serializes it back to the editor', async () => {
        const markdown = '# 指针\n\n```c\nint *p;\n```';
        const createHandler = makeHandler(courseRoutes.course_create);
        await createHandler.post(
            'forged-domain',
            null,
            'Course',
            'Overview',
            JSON.stringify([{ _id: 1, title: 'Pointers', content: markdown, pids: [], tids: [] }]),
            '',
            '',
            [],
        );
        expect(calls.add.at(-1)[4][0].content).to.equal(markdown);

        const editHandler = makeHandler(courseRoutes.course_edit);
        editHandler.tdoc = {
            docId: 'course',
            kind: 'course',
            title: 'Course',
            content: 'Overview',
            description: '',
            courseGroupIds: [],
            dag: [calls.add.at(-1)[4][0]],
        };
        await editHandler.get('forged-domain');
        const chapters = JSON.parse(editHandler.response.body.chapters);
        expect(chapters[0].content).to.equal(markdown);
    });

    it('rejects non-string chapter content before writing', async () => {
        const handler = makeHandler(courseRoutes.course_create);
        const error = await captureFailure(() =>
            handler.post(
                'forged-domain',
                null,
                'Course',
                'Overview',
                JSON.stringify([{ _id: 1, title: 'Pointers', content: { nested: true }, pids: [], tids: [] }]),
                '',
                '',
                [],
            ),
        );
        expect(error?.name).to.equal('ValidationError');
        expect(calls.add).to.have.length(0);
    });
});

describe('P3.6 protected course files', () => {
    const courseWithFile = (overrides: Record<string, unknown> = {}) => ({
        domainId: 'system',
        docId: 'course',
        owner: 7,
        kind: 'course',
        title: 'Course',
        content: '',
        description: '',
        courseGroupIds: [courseGroupA],
        dag: [],
        files: [{ _id: 'slides.pdf', name: 'slides.pdf', size: 12 }],
        ...overrides,
    });

    it('stores uploads under the isolated course prefix and updates the declared file list', async () => {
        currentContainer = courseWithFile({ owner: 42, files: [] });
        const handler = makeHandler(courseRoutes.course_files);
        await handler.prepare('forged-domain', 'course');
        handler.request.files.file = { filepath: '/tmp/slides.pdf', size: 12 };
        await handler.postUploadFile('forged-domain', 'course', 'slides.pdf');

        expect(calls.containerGets.at(-1)?.domainId).to.equal('system');
        expect(calls.storagePuts.at(-1)?.[0]).to.equal('course/system/course/slides.pdf');
        const lastDocUpdate = calls.docUpdates.at(-1);
        expect(lastDocUpdate?.filter.domainId).to.equal('system');
        expect(lastDocUpdate?.options?.upsert).to.equal(false);
        expect(lastDocUpdate?.update.$set.files.map((file: any) => file.name)).to.deep.equal(['slides.pdf']);
        expect(currentContainer.files.map((file: any) => file.name)).to.deep.equal(['slides.pdf']);
    });

    it('allows only the owner or a system administrator to manage files', async () => {
        currentContainer = courseWithFile();
        const stranger = makeHandler(courseRoutes.course_files);
        expect((await captureFailure(() => stranger.prepare('forged-domain', 'course')))?.name).to.equal('TrainingNotFoundError');

        boundGroupIds = [courseGroupA];
        const student = makeHandler(courseRoutes.course_files);
        expect((await captureFailure(() => student.prepare('forged-domain', 'course')))?.name).to.equal('PermissionError');

        const admin = makeHandler(
            courseRoutes.course_files,
            makeUser({
                hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE || priv === PRIV.PRIV_EDIT_SYSTEM,
            }),
        );
        await admin.prepare('forged-domain', 'course');
    });

    it('allows an in-scope student to download only a file declared by that course', async () => {
        currentContainer = courseWithFile();
        boundGroupIds = [courseGroupA];
        const handler = makeHandler(courseRoutes.course_file_download);
        await handler.get('forged-domain', 'course', 'slides.pdf');

        expect(calls.containerGets.at(-1)?.domainId).to.equal('system');
        expect(calls.storageSigns.at(-1)?.[0]).to.equal('course/system/course/slides.pdf');
        expect(handler.response.redirect).to.equal('/signed');
    });

    it('rejects a hidden course with the same student-facing hidden error as detail', async () => {
        currentContainer = courseWithFile({ courseHidden: true });
        boundGroupIds = [courseGroupA];
        const handler = makeHandler(courseRoutes.course_file_download);
        const error = await captureFailure(() => handler.get('forged-domain', 'course', 'slides.pdf'));

        expect(error?.name).to.equal('ValidationError');
        expect(String(error?.message || '')).to.include('该课程已隐藏');
        expect(calls.storageSigns).to.have.length(0);
    });

    it('rejects an out-of-scope student before signing any storage URL', async () => {
        currentContainer = courseWithFile();
        boundGroupIds = [courseGroupB];
        const handler = makeHandler(courseRoutes.course_file_download);
        const error = await captureFailure(() => handler.get('forged-domain', 'course', 'slides.pdf'));

        expect(error?.name).to.equal('TrainingNotFoundError');
        expect(calls.storageSigns).to.have.length(0);
    });

    it('rejects anonymous downloads and propagates membership lookup failures', async () => {
        currentContainer = courseWithFile();
        const anonymous = makeHandler(courseRoutes.course_file_download, makeUser({ hasPriv: () => false }));
        expect((await captureFailure(() => anonymous.get('forged-domain', 'course', 'slides.pdf')))?.name).to.equal('PermissionError');

        boundGroupError = new Error('userbind unavailable');
        const lookupFailure = makeHandler(courseRoutes.course_file_download);
        const error = await captureFailure(() => lookupFailure.get('forged-domain', 'course', 'slides.pdf'));
        expect(error?.message).to.equal('userbind unavailable');
        expect(calls.storageSigns).to.have.length(0);
    });

    it('validates the complete delete list before deleting storage or metadata', async () => {
        currentContainer = courseWithFile({ owner: 42 });
        const handler = makeHandler(courseRoutes.course_files);
        await handler.prepare('forged-domain', 'course');
        const error = await captureFailure(() => handler.postDeleteFiles('forged-domain', 'course', ['slides.pdf', 'secret.pdf']));
        expect(error?.name).to.equal('NotFoundError');
        expect(calls.storageDeletes).to.have.length(0);
        expect(calls.docUpdates).to.have.length(0);
        expect(calls.edit).to.have.length(0);
    });

    it('rejects undeclared filenames and non-course tids before signing', async () => {
        currentContainer = courseWithFile({ courseGroupIds: [] });
        const missing = makeHandler(courseRoutes.course_file_download);
        expect((await captureFailure(() => missing.get('forged-domain', 'course', 'secret.pdf')))?.name).to.equal('NotFoundError');
        expect(calls.storageSigns).to.have.length(0);

        currentContainer = courseWithFile({ kind: undefined });
        const swapped = makeHandler(courseRoutes.course_file_download);
        expect((await captureFailure(() => swapped.get('forged-domain', 'training', 'slides.pdf')))?.name).to.equal('NotFoundError');
        expect(calls.storageSigns).to.have.length(0);
    });

    it('blocks a course tid through the legacy training download route', async () => {
        currentContainer = courseWithFile();
        const handler = makeHandler(trainingRoutes.training_file_download);
        const error = await captureFailure(() => handler.get('forged-domain', 'course', 'slides.pdf'));

        expect(error?.name).to.equal('NotFoundError');
        expect(calls.containerGets.at(-1)?.domainId).to.equal('system');
        expect(calls.storageSigns).to.have.length(0);
    });
});

describe('training/course problem selection', () => {
    it('training validates canonical scope before lookup and gives missing/out-of-scope the same error with zero writes', async () => {
        const HandlerClass = trainingRoutes.training_create;
        const run = async (hasDocument: boolean) => {
            calls.events.length = 0;
            calls.get.length = 0;
            calls.add.length = 0;
            if (hasDocument) problemDocs.set(77, { domainId: 'system', docId: 77, owner: 7, hidden: true });
            else problemDocs.delete(77);
            denySelection = true;
            const handler = makeHandler(HandlerClass);
            const error = await captureFailure(() =>
                handler.post('forged', null, 'Training', 'Body', JSON.stringify([{ _id: 1, title: 'N', requireNids: [], pids: [77] }]), 0, ''),
            );
            return error;
        };
        const missing = await run(false);
        const unauthorized = await run(true);
        expect(missing?.name).to.equal('PermissionError');
        expect(unauthorized?.name).to.equal('PermissionError');
        expect(calls.get).to.deep.equal([]);
        expect(calls.add).to.deep.equal([]);
        expect(calls.edit).to.deep.equal([]);
    });

    it('course validates canonical scope before lookup and gives missing/out-of-scope the same error with zero writes', async () => {
        const HandlerClass = courseRoutes.course_create;
        const run = async (hasDocument: boolean) => {
            calls.events.length = 0;
            calls.get.length = 0;
            calls.add.length = 0;
            if (hasDocument) problemDocs.set(88, { domainId: 'system', docId: 88, owner: 7, hidden: true });
            else problemDocs.delete(88);
            denySelection = true;
            const handler = makeHandler(HandlerClass);
            const error = await captureFailure(() =>
                handler.post('forged', null, 'Course', 'Body', JSON.stringify([{ _id: 1, title: 'C', pids: [88], tids: [] }]), '', '', []),
            );
            return error;
        };
        const missing = await run(false);
        const unauthorized = await run(true);
        expect(missing?.name).to.equal('PermissionError');
        expect(unauthorized?.name).to.equal('PermissionError');
        expect(calls.get).to.deep.equal([]);
        expect(calls.add).to.deep.equal([]);
        expect(calls.edit).to.deep.equal([]);
    });

    it('rejects practice creation by a non-admin with training creation permission', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, hidden: true });
        const handler = makeHandler(trainingRoutes.training_create);
        const dag = [{ _id: 1, title: 'N', requireNids: [], pids: [11] }];
        const error = await captureFailure(() => handler.post('system', null, 'Training', 'Body', JSON.stringify(dag), 0, ''));
        expect(error?.name).to.equal('ValidationError');
        expect(calls.add).to.deep.equal([]);
    });

    it('normalizes valid training/course problem ids to deduplicated numeric docIds', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, hidden: true });
        const trainingHandler = makeHandler(trainingRoutes.training_create, makeUser({
            hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM || priv === PRIV.PRIV_USER_PROFILE,
        }));
        await trainingHandler.post(
            'forged',
            null,
            'Training',
            'Body',
            JSON.stringify([{ _id: 1, title: 'N', requireNids: [], pids: ['11', 11] }]),
            0,
            '',
        );
        const courseHandler = makeHandler(courseRoutes.course_create);
        await courseHandler.post('forged', null, 'Course', 'Body', JSON.stringify([{ _id: 1, title: 'C', pids: ['11', 11], tids: [] }]), '', '', []);
        expect(calls.selections.map((call) => call.pids)).to.deep.equal([[11], [11]]);
        expect(calls.add[0][4][0].pids).to.deep.equal([11]);
        expect(calls.add[1][4][0].pids).to.deep.equal([11]);
        expect(calls.get).to.deep.equal([]);
    });

    it('keeps unchanged grandfathered training references without a pre-scope lookup', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'training',
            owner: 42,
            pin: 0,
            dag: [{ _id: 1, title: 'N', requireNids: [], pids: [11] }],
        };
        const handler = makeHandler(trainingRoutes.training_edit);
        handler.tdoc = currentContainer;
        await handler.post('forged', 'training', 'Training', 'Body', JSON.stringify([{ _id: 1, title: 'N', requireNids: [], pids: ['11'] }]), 0, '');
        expect(calls.selections[0].existingPids).to.deep.equal([11]);
        expect(calls.get).to.deep.equal([]);
        expect(calls.edit).to.have.length(1);
    });
});

function registerReferencedProblemVisibilitySuite(label: 'training' | 'course', routeMap: Record<string, any>, routeName: string) {
    describe(`${label} referenced problem visibility`, () => {
        async function render(user: any) {
            currentContainer = {
                domainId: 'system',
                docId: 'container',
                owner: 7,
                kind: label === 'course' ? 'course' : undefined,
                title: label,
                description: '',
                courseGroupIds: [],
                dag: [{ _id: 1, title: 'N', requireNids: [], pids: [11], tids: [] }],
            };
            const handler = makeHandler(routeMap[routeName], user);
            await handler.get('system', 'container');
            return handler.response.body.pdict;
        }

        it('shows an active verifier the referenced hidden problem', async () => {
            problemDocs.set(11, { domainId: 'system', docId: 11, owner: 7, hidden: true, title: 'Hidden' });
            const user = makeUser({ _permitPids: new Set([11]) });
            expect(await render(user)).to.have.property('11');
            expect(calls.viewContexts.at(-1)).to.include({ domainId: 'system', kind: 'referenced-card' });
            expect(calls.getList).to.deep.equal([]);
        });

        it('shows a container manager the hung hidden problem without global hidden permission', async () => {
            problemDocs.set(11, { domainId: 'system', docId: 11, owner: 7, hidden: true, title: 'Hidden' });
            const manager = makeUser({ _managedContainerPids: new Set([11]) });
            const outsider = makeUser({
                hasPerm: (...wanted: bigint[]) => wanted.includes(PERM.PERM_VIEW_PROBLEM) || wanted.includes(PERM.PERM_VIEW_PROBLEM_HIDDEN),
            });
            expect(await render(manager)).to.have.property('11');
            expect(await render(outsider)).not.to.have.property('11');
            expect(calls.viewContexts.map((entry) => entry.kind)).to.deep.equal(['referenced-card', 'referenced-card']);
            expect(calls.getList).to.deep.equal([]);
        });

        it('hides the referenced hidden problem immediately when fenced or revoked', async () => {
            problemDocs.set(11, { domainId: 'system', docId: 11, owner: 7, hidden: true, title: 'Hidden' });
            const fenced = makeUser({ _permitPids: new Set([11]), _aclFencedPids: new Set([11]) });
            const revoked = makeUser({ _permitPids: new Set<number>() });
            expect(await render(fenced)).not.to.have.property('11');
            expect(await render(revoked)).not.to.have.property('11');
        });

        it('ignores a forged method domain and binds container/problem reads to the request domain', async () => {
            problemDocs.set(11, { domainId: 'system', docId: 11, owner: 7, hidden: false, title: 'Public' });
            currentContainer = {
                domainId: 'system',
                docId: 'container',
                owner: 7,
                kind: label === 'course' ? 'course' : undefined,
                title: label,
                description: '',
                courseGroupIds: [],
                dag: [{ _id: 1, title: 'N', requireNids: [], pids: [11], tids: [] }],
            };
            const handler = makeHandler(routeMap[routeName], makeUser());
            await handler.get('forged-domain', 'container');
            expect(calls.containerGets.at(-1)?.domainId).to.equal('system');
            expect(calls.getListViewableAuthorized.at(-1)?.domainId).to.equal('system');
            expect(calls.viewContexts.at(-1)).to.include({ domainId: 'system', kind: 'referenced-card' });
            expect(calls.getList).to.deep.equal([]);
        });
    });
}

describe('referenced-card view context', () => {
    it('declares referenced-card and injects getList(..., true) only as the unused container adapter', () => {
        const source = readFileSync(require.resolve('../src/handler/problem-reference.ts'), 'utf8');
        expect(source).to.include("kind: 'referenced-card'");
        expect(source).to.include('readContextViewableProblems(');
        expect(source).to.include('problem.getList(domainId, requestedPids, true, false, projection, true)');
        expect(source).not.to.include('contest-membership');
        expect(source).not.to.include('homework-membership');
        expect(source).not.to.include('loadManagedContainerPids');
    });
});

registerReferencedProblemVisibilitySuite('training', trainingRoutes, 'training_detail');
registerReferencedProblemVisibilitySuite('course', courseRoutes, 'course_detail');

describe('P3.1 training kind canonical handlers', () => {
    it('queries problem sets with an explicit kind union and drops enrolled courses', async () => {
        const setId = new ObjectId();
        const courseId = new ObjectId();
        trainingRows = [
            { domainId: 'system', docId: setId, owner: 7, kind: 'problem_set', title: 'Set', dag: [] },
            { domainId: 'system', docId: courseId, owner: 7, kind: 'course', title: 'Course', dag: [] },
        ];
        trainingStatusRows = [
            { docId: setId, uid: 42, enroll: 1 },
            { docId: courseId, uid: 42, enroll: 1 },
        ];
        const { rows } = await loadPracticeList('system', makeUser());
        expect(calls.trainingQueries[0].query.$or).to.deep.include({ kind: { $in: ['training', 'problem_set'] } });
        expect(rows.map((row) => row.id)).to.deep.equal([String(setId)]);
        expect(rows[0]).to.include({ kind: 'practice', title: 'Set', enrolled: true });
    });

    it('rejects course and unknown kinds on training list/detail/edit/file routes', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 42,
            kind: 'course',
            title: 'Course',
            files: [{ name: 'a.txt' }],
            dag: [],
        };
        for (const run of [
            () => makeHandler(trainingRoutes.training_detail).get('forged-domain', 'course'),
            () => makeHandler(trainingRoutes.training_edit).prepare('forged-domain', 'course'),
            () => makeHandler(trainingRoutes.training_files).prepare('forged-domain', 'course'),
            () => makeHandler(trainingRoutes.training_roster).prepare('forged-domain', 'course'),
            () => makeHandler(trainingRoutes.training_file_download).get('forged-domain', 'course', 'a.txt'),
            () => makeHandler(trainingRoutes.training_detail).postEnroll('forged-domain', 'course'),
            () => makeHandler(trainingRoutes.training_detail).postDelete('forged-domain', 'course'),
        ]) {
            expect((await captureFailure(run))?.name).to.equal('NotFoundError');
        }
        currentContainer = { ...currentContainer, kind: 'other', docId: 'weird' };
        expect((await captureFailure(() => makeHandler(trainingRoutes.training_detail).get('forged-domain', 'weird')))?.name).to.equal(
            'NotFoundError',
        );
    });

    it('rejects problem sets, legacy training, missing kind and unknown kinds on course routes', async () => {
        const base = { domainId: 'system', docId: 'set', owner: 42, title: 'Set', files: [{ name: 'a.txt' }], dag: [] };
        for (const kind of [undefined, 'training', 'problem_set', 'other']) {
            currentContainer = { ...base, kind };
            expect((await captureFailure(() => makeHandler(courseRoutes.course_detail).get('forged-domain', 'set')))?.name).to.equal(
                'TrainingNotFoundError',
            );
            expect((await captureFailure(() => makeHandler(courseRoutes.course_edit).prepare('forged-domain', 'set')))?.name).to.equal(
                'TrainingNotFoundError',
            );
            expect((await captureFailure(() => makeHandler(courseRoutes.course_files).prepare('forged-domain', 'set')))?.name).to.equal(
                'NotFoundError',
            );
            expect((await captureFailure(() => makeHandler(courseRoutes.course_file_download).get('forged-domain', 'set', 'a.txt')))?.name).to.equal(
                'NotFoundError',
            );
            expect((await captureFailure(() => makeHandler(courseRoutes.course_detail).postEnroll('forged-domain', 'set')))?.name).to.equal(
                'TrainingNotFoundError',
            );
            expect((await captureFailure(() => makeHandler(courseRoutes.course_edit).postDelete('forged-domain', 'set')))?.name).to.equal(
                'TrainingNotFoundError',
            );
        }
    });
});

describe('P3.3 problem set access handler gates', () => {
    it('does not write training status on a GET detail and hides inaccessible sets', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'set',
            owner: 7,
            kind: 'problem_set',
            title: 'Public',
            description: '',
            dag: [{ _id: 1, title: 'Stage', requireNids: [], pids: [11] }],
            files: [{ name: 'a.txt' }],
        };
        const visible = makeHandler(trainingRoutes.training_detail);
        await visible.get('forged-domain', 'set');
        expect(calls.trainingStatusWrites).to.deep.equal([]);
        expect(visible.response.body.access.accessible).to.equal(true);
        expect(visible.response.body.canDelete).to.equal(false);
        expect(visible.response.body.canViewRoster).to.equal(false);
        expect(Object.keys(visible.response.body).sort()).to.deep.equal(
            [
                'access',
                'canDelete',
                'canManage',
                'canViewRoster',
                'completedProblemCount',
                'groups',
                'integrityControlled',
                'missing',
                'ndict',
                'nsdict',
                'pdict',
                'pids',
                'psdict',
                'selfPsdict',
                'tdoc',
                'totalProblemCount',
                'tsdoc',
                'udict',
                'udoc',
            ].sort(),
        );
        expect(visible.response.body.tdoc.dag[0].title).to.equal('Stage');
        expect(visible.response.body.tdoc.dag[0].pids).to.deep.equal([11]);
        expect(visible.response.body.ndict[1].title).to.equal('Stage');
        expect(visible.response.body.ndict[1].pids).to.deep.equal([11]);
        expect(visible.response.body.pids).to.deep.equal([11]);

        problemSetAccessDecision = { discoverable: false, accessible: false, enrolled: true, sources: [] };
        expect((await captureFailure(() => makeHandler(trainingRoutes.training_detail).get('forged-domain', 'set')))?.name).to.equal('NotFoundError');
        expect((await captureFailure(() => makeHandler(trainingRoutes.training_file_download).get('forged-domain', 'set', 'a.txt')))?.name).to.equal(
            'NotFoundError',
        );
        expect((await captureFailure(() => makeHandler(trainingRoutes.training_files).prepare('forged-domain', 'set')))?.name).to.equal(
            'NotFoundError',
        );
        expect((await captureFailure(() => makeHandler(trainingRoutes.training_edit).prepare('forged-domain', 'set')))?.name).to.equal(
            'NotFoundError',
        );
        expect(calls.trainingStatusWrites).to.deep.equal([]);
    });

    it('creates an enrollment only after an explicit start and treats repeats as success', async () => {
        currentContainer = {
            domainId: 'system',
            docId: 'set',
            owner: 7,
            kind: 'problem_set',
            title: 'Public',
            description: '',
            dag: [{ _id: 1, title: 'Stage', requireNids: [], pids: [11] }],
        };
        const handler = makeHandler(trainingRoutes.training_detail);
        await handler.postEnroll('system', 'set');
        await handler.postEnroll('system', 'set');
        expect(calls.trainingStatusWrites).to.deep.equal([
            ['ensureEnrolled', 'system', 'set', 42],
            ['ensureEnrolled', 'system', 'set', 42],
        ]);
        problemSetAccessDecision = { discoverable: false, accessible: false, enrolled: false, sources: [] };
        expect((await captureFailure(() => makeHandler(trainingRoutes.training_detail).postEnroll('system', 'set')))?.name).to.equal('NotFoundError');
    });
});

describe('P3.9 course chapter problem-set refs', () => {
    it('keeps live problem-set refs on course chapter writes', async () => {
        const setId = new ObjectId();
        trainingRows = [
            {
                domainId: 'system',
                docId: setId,
                owner: 42,
                kind: 'problem_set',
                title: 'Set',
                dag: [{ _id: 1, title: 'S', requireNids: [], pids: [11] }],
            },
        ];
        currentContainer = {
            domainId: 'system',
            docId: 'course',
            owner: 42,
            kind: 'course',
            title: 'Course',
            dag: [],
        };
        const handler = makeHandler(
            courseRoutes.course_edit,
            makeUser({
                hasPerm: (...wanted: bigint[]) =>
                    wanted.some((perm) =>
                        perm === PERM.PERM_VIEW_PROBLEM
                        || perm === PERM.PERM_CREATE_TRAINING
                        || perm === PERM.PERM_CREATE_COURSE
                        || perm === PERM.PERM_EDIT_TRAINING_SELF
                        || perm === COMMON_PERM.PERM_EDIT_TRAINING_SELF),
            }),
        );
        handler.tdoc = currentContainer;
        await handler.post(
            'forged-domain',
            'course',
            'Course',
            'body',
            JSON.stringify([
                {
                    _id: 1,
                    title: 'Ch',
                    pids: [],
                    tids: [],
                    problemSetId: String(setId),
                    stageIds: [1],
                },
            ]),
            '',
            '',
            [],
            '',
        );
        const dag = calls.edit[0][2].dag;
        expect(String(dag[0].problemSetId)).to.equal(String(setId));
        expect(dag[0].stageIds).to.deep.equal([1]);
        expect(dag[0].pids).to.deep.equal([]);
    });
});
