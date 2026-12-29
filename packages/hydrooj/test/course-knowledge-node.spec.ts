import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';

const Module = require('module') as {
    _load: (request: string, parent: NodeModule, isMain: boolean) => unknown;
    _resolveFilename: (request: string, parent: NodeModule, isMain: boolean) => string;
};

const hydroGlobal = global as unknown as { Hydro?: { model: Record<string, unknown>; module?: Record<string, unknown> } };
if (!hydroGlobal.Hydro) hydroGlobal.Hydro = { model: {}, module: {} };

const { PERM, PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');
const { InMemoryStudentDirectory } = require('../src/lib/testing/in-memory-student-directory') as typeof import('../src/lib/testing/in-memory-student-directory');
const { registerStudentDirectory } = require('../src/service/student-directory') as typeof import('../src/service/student-directory');

registerStudentDirectory(new InMemoryStudentDirectory());

const PUB_MAP = '64b000000000000000000001';
const PUB_ROOT = '64b000000000000000000002';
const PUB_ARRAY = '64b000000000000000000003';
const PUB_LOOP = '64b000000000000000000004';
const PUB_WHILE = '64b000000000000000000005';
const PUB_HIDDEN_MAP = '64b000000000000000000006';
const PUB_HIDDEN_ROOT = '64b000000000000000000007';
const PUB_DRAFT_MAP = '64b000000000000000000008';
const PUB_DRAFT_ROOT = '64b000000000000000000009';

const TEACHER_MAP = '64b000000000000000000011';
const TEACHER_ROOT = '64b000000000000000000012';
const TEACHER_CH1 = '64b000000000000000000013';
const TEACHER_LEAF1 = '64b000000000000000000014';
const TEACHER_PRIVATE_BRANCH = '64b000000000000000000015';

const OTHER_TEACHER_MAP = '64b000000000000000000021';
const OTHER_TEACHER_ROOT = '64b000000000000000000022';
const OTHER_TEACHER_NODE = '64b000000000000000000023';

const CROSS_DOMAIN_MAP = '64b000000000000000000029';
const CROSS_DOMAIN_ROOT = '64b00000000000000000002a';

const NOW = new Date('2026-12-29T12:00:00.000Z');
const LATER = new Date('2026-12-29T13:00:00.000Z');

interface MapFixture {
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

interface NodeFixture {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    description?: string;
    color?: string;
    layoutSide?: 'left' | 'right';
    order: number;
    tags: string[];
    sourcePublicNodeId?: ObjectId | null;
    problemDocIds?: number[];
    createdAt: Date;
    updatedAt: Date;
}

interface ProblemFixture {
    domainId: string;
    docId: number;
    pid: string;
    owner: number;
    title: string;
    hidden: boolean;
    schoolBank?: { sharedBy: number; sharedAt: Date };
    knowledgeNodeIds?: ObjectId[];
    managedAuthoring?: { selectedMindmapNodeIds: ObjectId[] };
}

interface ChapterFixture {
    _id: number;
    title: string;
    requireNids: number[];
    pids: number[];
    tids: ObjectId[];
    problemSetId?: ObjectId;
    stageIds?: number[];
    content?: string;
    sourceMindmapNodeId?: string;
    sourceMindmapBody?: string;
    sections?: Array<{ _id: number; title: string; pids: number[]; sourceMindmapNodeId?: string; sourceMindmapBody?: string }>;
}

interface CourseFixture {
    domainId: string;
    docId: ObjectId;
    owner: number;
    maintainer?: number[];
    kind: 'course';
    title: string;
    content: string;
    description: string;
    courseGroupIds: ObjectId[];
    dag: ChapterFixture[];
    mindmapId?: ObjectId;
}

interface SavedCall {
    set: Record<string, unknown>;
    unset: Record<string, unknown>;
}

interface MindmapActor {
    _id: number;
    hasPriv: (...privileges: number[]) => boolean;
    hasPerm: (...perms: bigint[]) => boolean;
}

interface CourseHandler {
    tdoc?: CourseFixture;
    user: TestUser;
    response: { body: Record<string, unknown>; redirect?: string; template?: string };
    url: (name: string, args?: Record<string, unknown>) => string;
    post: (...args: unknown[]) => Promise<unknown>;
    postCopy: (domainId: string, tid: ObjectId, mindmapCopyMode?: string) => Promise<unknown>;
    postDelete: (domainId: string, tid: ObjectId) => Promise<unknown>;
    postGenerateChapters: (domainId: string, tid: ObjectId) => Promise<unknown>;
    postBindMindmap?: (domainId: string, tid: ObjectId, mindmapId?: string, expectedMindmapId?: string) => Promise<unknown>;
    postUnbindMindmap?: (domainId: string, tid: ObjectId, expectedMindmapId?: string) => Promise<unknown>;
    postCreateTeacherMindmap?: (domainId: string, tid: ObjectId, title?: string, description?: string, layoutDirection?: string) => Promise<unknown>;
    postForkPublicMindmap?: (domainId: string, tid: ObjectId, publicMapId?: string, title?: string, description?: string) => Promise<unknown>;
    postCloneTeacherMindmap?: (domainId: string, tid: ObjectId, sourceMapId?: string, title?: string, description?: string, bindToCourse?: boolean) => Promise<unknown>;
    get: (...args: unknown[]) => Promise<unknown>;
    prepare: (domainId: string, tid: ObjectId) => Promise<unknown>;
}

const maps = new Map<string, MapFixture>();
const nodesByMap = new Map<string, NodeFixture[]>();
const problemDocs = new Map<number, ProblemFixture>();
let trainingRows: Array<Record<string, unknown>> = [];
let currentCourse: CourseFixture | null = null;
let contests: Array<{ domainId: string; docId: ObjectId }> = [];
const referenceReads: Array<{ source: string; domainId: string; ids: string[] }> = [];
let readFailure: { source: string; error: Error } | null = null;
let failNextAdd = false;
const savedEdits: SavedCall[] = [];
const savedAdds: unknown[][] = [];
const casCalls: Array<{ expected: ObjectId | null; next: ObjectId | null; dag?: unknown[] }> = [];
const mindmapDeletes: string[] = [];
const forkCalls: Array<Record<string, unknown>> = [];
const cloneCalls: Array<Record<string, unknown>> = [];
const createTeacherMapCalls: Array<Record<string, unknown>> = [];

function referenceQuery(source: 'sets' | 'contests', domainId: string, query: { docId: { $in: ObjectId[] } }) {
    const ids = query.docId.$in.map(String);
    referenceReads.push({ source, domainId, ids });
    return {
        project() {
            return this;
        },
        async toArray() {
            if (readFailure?.source === source) throw readFailure.error;
            return (source === 'sets' ? trainingRows : contests).filter((row) => row.domainId === domainId && ids.includes(String(row.docId)));
        },
    };
}

function addMapFixture(map: MapFixture, mapNodes: NodeFixture[]): void {
    maps.set(map._id.toHexString(), map);
    nodesByMap.set(map._id.toHexString(), mapNodes);
}

function makeNode(
    id: string,
    mapId: string,
    parentId: string | null,
    topic: string,
    order: number,
    extra: Partial<NodeFixture> = {},
): NodeFixture {
    return {
        _id: new ObjectId(id),
        mapId: new ObjectId(mapId),
        parentId: parentId ? new ObjectId(parentId) : null,
        topic,
        order,
        tags: [],
        createdAt: NOW,
        updatedAt: NOW,
        ...extra,
    };
}

function seedDefaultMaps(): void {
    addMapFixture(
        {
            _id: new ObjectId(PUB_MAP),
            kind: 'public',
            title: '程序设计公共导图',
            rootNodeId: new ObjectId(PUB_ROOT),
            layoutDirection: 'RIGHT',
            order: 0,
            publicVisibility: 'public',
            ownerUid: 9001,
            createdAt: NOW,
            updatedAt: LATER,
        },
        [
            makeNode(PUB_ROOT, PUB_MAP, null, '程序设计公共导图', 0),
            makeNode(PUB_ARRAY, PUB_MAP, PUB_ROOT, '数组', 0, { tags: ['array'] }),
            makeNode(PUB_LOOP, PUB_MAP, PUB_ROOT, '循环', 1, { tags: ['loop'], description: '循环说明' }),
            makeNode(PUB_WHILE, PUB_MAP, PUB_LOOP, 'while', 0, { tags: ['while'] }),
        ],
    );
    addMapFixture(
        {
            _id: new ObjectId(PUB_HIDDEN_MAP),
            kind: 'public',
            title: '仅教师可见导图',
            rootNodeId: new ObjectId(PUB_HIDDEN_ROOT),
            layoutDirection: 'RIGHT',
            order: 1,
            publicVisibility: 'teachers_only',
            ownerUid: null,
            createdAt: NOW,
            updatedAt: NOW,
        },
        [makeNode(PUB_HIDDEN_ROOT, PUB_HIDDEN_MAP, null, '仅教师可见导图', 0)],
    );
    addMapFixture(
        {
            _id: new ObjectId(PUB_DRAFT_MAP),
            kind: 'public',
            title: '草稿公共导图',
            rootNodeId: new ObjectId(PUB_DRAFT_ROOT),
            layoutDirection: 'RIGHT',
            order: 2,
            publicVisibility: 'draft',
            ownerUid: null,
            createdAt: NOW,
            updatedAt: NOW,
        },
        [makeNode(PUB_DRAFT_ROOT, PUB_DRAFT_MAP, null, '草稿公共导图', 0)],
    );
    addMapFixture(
        {
            _id: new ObjectId(TEACHER_MAP),
            kind: 'teacher',
            domainId: 'system',
            ownerUid: 42,
            title: '我的派生导图',
            rootNodeId: new ObjectId(TEACHER_ROOT),
            layoutDirection: 'RIGHT',
            order: 0,
            sourcePublicMapId: new ObjectId(PUB_MAP),
            sourcePublicMapSyncedAt: NOW,
            createdAt: NOW,
            updatedAt: NOW,
        },
        [
            makeNode(TEACHER_ROOT, TEACHER_MAP, null, '我的派生导图', 0, { sourcePublicNodeId: new ObjectId(PUB_ROOT), problemDocIds: [16] }),
            makeNode(TEACHER_CH1, TEACHER_MAP, TEACHER_ROOT, '第一章知识点', 0, { sourcePublicNodeId: new ObjectId(PUB_ARRAY), problemDocIds: [11, 13, 18] }),
            makeNode(TEACHER_LEAF1, TEACHER_MAP, TEACHER_CH1, '细分子点', 0, { problemDocIds: [21] }),
            makeNode(TEACHER_PRIVATE_BRANCH, TEACHER_MAP, TEACHER_ROOT, '教师私人未进章分支', 1, { problemDocIds: [19] }),
        ],
    );
    addMapFixture(
        {
            _id: new ObjectId(OTHER_TEACHER_MAP),
            kind: 'teacher',
            domainId: 'system',
            ownerUid: 7,
            title: '同事的私人导图',
            rootNodeId: new ObjectId(OTHER_TEACHER_ROOT),
            layoutDirection: 'RIGHT',
            order: 0,
            sourcePublicMapId: null,
            sourcePublicMapSyncedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
        },
        [
            makeNode(OTHER_TEACHER_ROOT, OTHER_TEACHER_MAP, null, '同事的私人导图', 0, { problemDocIds: [] }),
            makeNode(OTHER_TEACHER_NODE, OTHER_TEACHER_MAP, OTHER_TEACHER_ROOT, '同事章节', 0, { problemDocIds: [101, 102] }),
        ],
    );
    addMapFixture(
        {
            _id: new ObjectId(CROSS_DOMAIN_MAP),
            kind: 'teacher',
            domainId: 'other-domain',
            ownerUid: 42,
            title: '跨域导图',
            rootNodeId: new ObjectId(CROSS_DOMAIN_ROOT),
            layoutDirection: 'RIGHT',
            order: 0,
            createdAt: NOW,
            updatedAt: NOW,
        },
        [makeNode(CROSS_DOMAIN_ROOT, CROSS_DOMAIN_MAP, null, '跨域导图', 0, { problemDocIds: [] })],
    );
}

function isPublishedPublic(map: MapFixture): boolean {
    return map.kind === 'public' && (map.publicVisibility === 'public' || map.publicVisibility === 'teachers_only');
}

function hasTeacherRole(actor: MindmapActor): boolean {
    return (
        actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) ||
        actor.hasPerm(PERM.PERM_CREATE_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK, PERM.PERM_CREATE_COURSE, PERM.PERM_EDIT_COURSE)
    );
}

const mindmapStub = {
    async getMindmapById(id: ObjectId | string) {
        const hex = id instanceof ObjectId ? id.toHexString() : String(id || '').toLowerCase();
        return maps.get(hex) ?? null;
    },
    async getPublicMindmap(id: ObjectId | string) {
        const found = await this.getMindmapById(id);
        return found && found.kind === 'public' ? found : null;
    },
    async getTeacherMindmap(domainId: string, id: ObjectId | string) {
        const found = await this.getMindmapById(id);
        return found && found.kind === 'teacher' && found.domainId === domainId ? found : null;
    },
    async listAllNodes(mapId: ObjectId | string) {
        const hex = mapId instanceof ObjectId ? mapId.toHexString() : String(mapId || '').toLowerCase();
        return (nodesByMap.get(hex) ?? []).map((n) => ({ ...n, tags: [...n.tags], ...(n.problemDocIds ? { problemDocIds: [...n.problemDocIds] } : {}) }));
    },
    async listPublicMindmaps(options: { actor?: MindmapActor; visibilities?: string[] } = {}) {
        const vis = options.visibilities;
        return [...maps.values()]
            .filter((m) => m.kind === 'public')
            .filter((m) => !vis || (m.publicVisibility && vis.includes(m.publicVisibility)))
            .sort((a, b) => a.order - b.order);
    },
    async listTeacherMindmaps(input: { domainId: string; actor: MindmapActor; ownerUid?: number }) {
        const uid = input.ownerUid ?? input.actor._id;
        return [...maps.values()].filter((m) => m.kind === 'teacher' && m.domainId === input.domainId && m.ownerUid === uid);
    },
    canBindMindmapToCourse(
        actor: MindmapActor,
        map: MapFixture | null | undefined,
        domainId: string,
        options: { currentBoundMapId?: string | null } = {},
    ) {
        if (!map || !actor || actor._id <= 0) return false;
        const hex = map._id.toHexString();
        const keepingCurrent = Boolean(options.currentBoundMapId && options.currentBoundMapId === hex);
        if (map.kind === 'public') {
            if (keepingCurrent) return true;
            return isPublishedPublic(map) && (map.publicVisibility === 'public' || hasTeacherRole(actor));
        }
        if (map.domainId !== domainId) return false;
        return map.ownerUid === actor._id || keepingCurrent;
    },
    canEditTeacherMindmap(actor: MindmapActor, map: MapFixture | null | undefined, domainId: string) {
        return Boolean(map && map.kind === 'teacher' && map.domainId === domainId && map.ownerUid === actor._id);
    },
    canForkPublicMindmap(actor: MindmapActor, map: MapFixture | null | undefined, options: { allowCourseManager?: boolean } = {}) {
        if (!map || map.kind !== 'public' || !isPublishedPublic(map)) return false;
        return hasTeacherRole(actor) || options.allowCourseManager === true;
    },
    canCloneTeacherMindmap(
        actor: MindmapActor,
        map: MapFixture | null | undefined,
        domainId: string,
        options: { boundToManagedCourse?: boolean } = {},
    ) {
        if (!map || map.kind !== 'teacher' || map.domainId !== domainId) return false;
        return map.ownerUid === actor._id || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || options.boundToManagedCourse === true;
    },
    canGenerateCourseChaptersFromMindmap(
        actor: MindmapActor,
        map: MapFixture | null | undefined,
        domainId: string,
        options: { isCourseManager?: boolean } = {},
    ) {
        if (!map || !actor || options.isCourseManager !== true) return false;
        if (map.kind === 'public') return isPublishedPublic(map);
        return map.domainId === domainId;
    },
    async getMindmapSourceForCourse(input: { domainId: string; mapId: ObjectId | string; allowBoundCourseRead?: boolean }) {
        const map = await this.getMindmapById(input.mapId);
        if (!map) return null;
        if (map.kind === 'teacher' && map.domainId !== input.domainId) return null;
        const allNodes = await this.listAllNodes(map._id);
        const rootHex = map.rootNodeId.toHexString();
        const rootNode = allNodes.find((n) => n._id.toHexString() === rootHex);
        const nodes = allNodes
            .filter((n) => n._id.toHexString() !== rootHex)
            .map((n) => ({
                id: n._id.toHexString(),
                parentId: n.parentId && n.parentId.toHexString() !== rootHex ? n.parentId.toHexString() : null,
                title: n.topic,
                ...(n.description !== undefined ? { description: n.description } : {}),
                order: n.order,
                tags: map.kind === 'public' ? [...n.tags] : [],
                problemDocIds: map.kind === 'teacher' ? [...(n.problemDocIds ?? [])] : [],
                ...(map.kind === 'teacher'
                    ? { sourcePublicNodeId: n.sourcePublicNodeId ? n.sourcePublicNodeId.toHexString() : null }
                    : {}),
            }));
        if (map.kind === 'public') {
            return {
                kind: 'public' as const,
                mapId: map._id.toHexString(),
                title: map.title,
                rootNodeId: rootHex,
                order: map.order,
                publicVisibility: map.publicVisibility ?? 'public',
                ownerUid: map.ownerUid ?? null,
                nodes,
            };
        }
        return {
            kind: 'teacher' as const,
            mapId: map._id.toHexString(),
            domainId: map.domainId!,
            ownerUid: map.ownerUid!,
            title: map.title,
            rootNodeId: rootHex,
            order: map.order,
            sourcePublicMapId: map.sourcePublicMapId ? map.sourcePublicMapId.toHexString() : null,
            sourcePublicMapSyncedAt: map.sourcePublicMapSyncedAt ? map.sourcePublicMapSyncedAt.toISOString() : null,
            rootProblemDocIds: [...(rootNode?.problemDocIds ?? [])],
            nodes,
        };
    },
    async createTeacherMindmap(input: { domainId: string; actor: MindmapActor; title: string; description?: string; layoutDirection?: 'RIGHT' | 'DOWN'; courseId?: ObjectId }) {
        createTeacherMapCalls.push({ ...input });
        const mapId = new ObjectId();
        const rootNodeId = new ObjectId();
        const map: MapFixture = {
            _id: mapId,
            kind: 'teacher',
            domainId: input.domainId,
            ownerUid: input.actor._id,
            title: String(input.title || '新建导图'),
            ...(input.description ? { description: input.description } : {}),
            rootNodeId,
            layoutDirection: input.layoutDirection === 'DOWN' ? 'DOWN' : 'RIGHT',
            order: 0,
            sourcePublicMapId: null,
            sourcePublicMapSyncedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
        };
        const root = makeNode(rootNodeId.toHexString(), mapId.toHexString(), null, map.title, 0, { problemDocIds: [] });
        addMapFixture(map, [root]);
        if (input.courseId && currentCourse && currentCourse.docId.equals(input.courseId)) {
            currentCourse.mindmapId = mapId;
            currentCourse.dag = currentCourse.dag.map((c) => {
                const copy = { ...c };
                delete copy.sourceMindmapNodeId;
                delete copy.sourceMindmapBody;
                return copy;
            });
        }
        return { map, root };
    },
    async forkPublicMindmapForTeacher(input: { domainId: string; actor: MindmapActor; publicMapId: ObjectId | string; title?: string; description?: string; courseId?: ObjectId }) {
        forkCalls.push({ ...input });
        const pub = await this.getPublicMindmap(input.publicMapId);
        if (!pub) throw new Error('public map missing');
        const pubNodes = await this.listAllNodes(pub._id);
        const newMapId = new ObjectId();
        const nodeIdMap: Record<string, string> = {};
        const oidMap = new Map<string, ObjectId>();
        for (const n of pubNodes) {
            const nextId = new ObjectId();
            nodeIdMap[n._id.toHexString()] = nextId.toHexString();
            oidMap.set(n._id.toHexString(), nextId);
        }
        const newRootId = oidMap.get(pub.rootNodeId.toHexString())!;
        const map: MapFixture = {
            _id: newMapId,
            kind: 'teacher',
            domainId: input.domainId,
            ownerUid: input.actor._id,
            title: input.title || pub.title,
            rootNodeId: newRootId,
            layoutDirection: pub.layoutDirection,
            order: 0,
            sourcePublicMapId: pub._id,
            sourcePublicMapSyncedAt: pub.updatedAt,
            createdAt: NOW,
            updatedAt: NOW,
        };
        const clonedNodes: NodeFixture[] = pubNodes.map((n) => ({
            ...n,
            _id: oidMap.get(n._id.toHexString())!,
            mapId: newMapId,
            parentId: n.parentId ? oidMap.get(n.parentId.toHexString())! : null,
            tags: [],
            sourcePublicNodeId: n._id,
            problemDocIds: [],
        }));
        addMapFixture(map, clonedNodes);
        let remappedChapters = 0;
        if (input.courseId && currentCourse && currentCourse.docId.equals(input.courseId)) {
            currentCourse.mindmapId = newMapId;
            currentCourse.dag = currentCourse.dag.map((chapter) => {
                const next = { ...chapter };
                if (next.sourceMindmapNodeId && nodeIdMap[next.sourceMindmapNodeId]) {
                    next.sourceMindmapNodeId = nodeIdMap[next.sourceMindmapNodeId];
                    remappedChapters += 1;
                }
                if (next.sections) {
                    next.sections = next.sections.map((section) => {
                        const s = { ...section };
                        if (s.sourceMindmapNodeId && nodeIdMap[s.sourceMindmapNodeId]) {
                            s.sourceMindmapNodeId = nodeIdMap[s.sourceMindmapNodeId];
                            remappedChapters += 1;
                        }
                        return s;
                    });
                }
                return next;
            });
        }
        return { map, nodes: clonedNodes, nodeIdMap, remappedChapters, truncatedNodeIds: [] };
    },
    async cloneTeacherMindmap(input: { domainId: string; actor: MindmapActor; sourceMapId: ObjectId | string; title?: string; description?: string; courseId?: ObjectId }) {
        cloneCalls.push({ ...input });
        const src = await this.getTeacherMindmap(input.domainId, input.sourceMapId);
        if (!src) throw new Error('teacher map missing');
        const srcNodes = await this.listAllNodes(src._id);
        const newMapId = new ObjectId();
        const nodeIdMap: Record<string, string> = {};
        const oidMap = new Map<string, ObjectId>();
        for (const n of srcNodes) {
            const nextId = new ObjectId();
            nodeIdMap[n._id.toHexString()] = nextId.toHexString();
            oidMap.set(n._id.toHexString(), nextId);
        }
        const map: MapFixture = {
            _id: newMapId,
            kind: 'teacher',
            domainId: input.domainId,
            ownerUid: input.actor._id,
            title: input.title || `${src.title} (副本)`,
            rootNodeId: oidMap.get(src.rootNodeId.toHexString())!,
            layoutDirection: src.layoutDirection,
            order: 0,
            sourcePublicMapId: src.sourcePublicMapId ?? null,
            sourcePublicMapSyncedAt: src.sourcePublicMapSyncedAt ?? null,
            createdAt: NOW,
            updatedAt: NOW,
        };
        const clonedNodes: NodeFixture[] = srcNodes.map((n) => ({
            ...n,
            _id: oidMap.get(n._id.toHexString())!,
            mapId: newMapId,
            parentId: n.parentId ? oidMap.get(n.parentId.toHexString())! : null,
            tags: [],
        }));
        addMapFixture(map, clonedNodes);
        let remappedChapters = 0;
        if (input.courseId && currentCourse && currentCourse.docId.equals(input.courseId)) {
            currentCourse.mindmapId = newMapId;
            currentCourse.dag = currentCourse.dag.map((chapter) => {
                const next = { ...chapter };
                if (next.sourceMindmapNodeId && nodeIdMap[next.sourceMindmapNodeId]) {
                    next.sourceMindmapNodeId = nodeIdMap[next.sourceMindmapNodeId];
                    remappedChapters += 1;
                }
                return next;
            });
        }
        return { map, nodes: clonedNodes, nodeIdMap, remappedChapters, skippedProblemCount: 0 };
    },
    async deleteTeacherMindmap(input: { mapId: ObjectId | string }) {
        const hex = input.mapId instanceof ObjectId ? input.mapId.toHexString() : String(input.mapId);
        mindmapDeletes.push(hex);
        maps.delete(hex);
        nodesByMap.delete(hex);
    },
    remapCourseDagMindmapNodeIds(dag: ChapterFixture[], nodeIdMap: ReadonlyMap<string, ObjectId>, options: { stripUnmapped?: boolean } = {}) {
        let remappedCount = 0;
        const remapOne = <T extends { sourceMindmapNodeId?: string; sourceMindmapBody?: string }>(entry: T): T => {
            const next = { ...entry };
            if (next.sourceMindmapNodeId) {
                const mapped = nodeIdMap.get(next.sourceMindmapNodeId);
                if (mapped) {
                    next.sourceMindmapNodeId = mapped.toHexString();
                    remappedCount += 1;
                } else if (options.stripUnmapped) {
                    delete next.sourceMindmapNodeId;
                    delete next.sourceMindmapBody;
                }
            }
            return next;
        };
        return {
            dag: dag.map((ch) => ({
                ...remapOne(ch),
                ...(ch.sections ? { sections: ch.sections.map((sec) => remapOne(sec)) } : {}),
            })),
            remappedCount,
        };
    },
};

const virtualAccountStub = {
    async getVirtualAccountsByUids(uids: ReadonlyArray<number>) {
        const out = new Map<number, { uid: number; uname: string; bio: string; active: boolean }>();
        for (const uid of uids) {
            if (uid === 9001) out.set(9001, { uid: 9001, uname: '程序设计课程组', bio: '官方课程组', active: true });
        }
        return out;
    },
};

hydroGlobal.Hydro.model.mindmap = mindmapStub;
hydroGlobal.Hydro.model.virtualAccount = virtualAccountStub;

function getPids(dag: Array<{ pids?: number[]; sections?: Array<{ pids?: number[] }> }> = []): number[] {
    const ids: number[] = [];
    for (const node of dag) {
        ids.push(...(node.pids || []));
        for (const section of node.sections || []) ids.push(...(section.pids || []));
    }
    return Array.from(new Set(ids));
}

function problemDict(docs: ProblemFixture[]): Record<number, ProblemFixture> {
    return Object.fromEntries(docs.map((doc) => [doc.docId, doc]));
}

const problemStub = {
    PROJECTION_LIST: ['domainId', 'docId', 'pid', 'title', 'hidden', 'owner'],
    assertProblemAclDomain(user: { _problemAclLoaded?: boolean; _problemAclDomainId?: string }, domainId: string) {
        if (!user._problemAclLoaded || user._problemAclDomainId !== domainId) {
            const error = new Error('permission');
            error.name = 'PermissionError';
            throw error;
        }
    },
    canViewBy(
        pdoc: ProblemFixture,
        user: { _id: number; hasPerm: (perm: bigint) => boolean; _problemAclLoaded?: boolean; _problemAclDomainId?: string },
    ) {
        if (!user._problemAclLoaded || user._problemAclDomainId !== pdoc.domainId) return false;
        if (!user.hasPerm(PERM.PERM_VIEW_PROBLEM)) return false;
        // Include schoolBank for teachers with PERM_VIEW_PROBLEM_BANK to test that non-manager student projection STILL blocks hidden schoolBank!
        if (!pdoc.hidden) return true;
        if (pdoc.owner === user._id) return true;
        if (pdoc.schoolBank?.sharedAt && user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK)) return true;
        return false;
    },
    async getListViewableAuthorized(
        _domainId: string,
        pids: number[],
        user: { _id: number; hasPerm: (perm: bigint) => boolean; _problemAclLoaded?: boolean; _problemAclDomainId?: string },
    ) {
        return problemDict(pids.map((pid) => problemDocs.get(pid)).filter((doc): doc is ProblemFixture => !!doc && this.canViewBy(doc, user)));
    },
    getMulti() {
        return {
            async toArray() {
                return [];
            },
        };
    },
};

const trainingStub = {
    getPids,
    getMulti(domainId: string, query: Record<string, unknown>) {
        if (query.docId && typeof query.docId === 'object' && '$in' in (query.docId as Record<string, unknown>)) {
            return referenceQuery('sets', domainId, query as { docId: { $in: ObjectId[] } });
        }
        return {
            project() {
                return this;
            },
            sort() {
                return this;
            },
            async toArray() {
                const targetMapId = query.mindmapId;
                const list: Array<Record<string, unknown>> = [];
                const pushCourse = (course: { docId: ObjectId; domainId: string; title: string; owner?: number; maintainer?: number[]; mindmapId?: ObjectId }) => {
                    if (course.domainId !== domainId) return;
                    if (!targetMapId || (course.mindmapId && course.mindmapId.equals(targetMapId as ObjectId))) {
                        list.push({
                            docId: course.docId,
                            title: course.title,
                            owner: course.owner,
                            maintainer: course.maintainer ?? [],
                            mindmapId: course.mindmapId,
                        });
                    }
                };
                if (currentCourse) pushCourse(currentCourse);
                for (const row of trainingRows) {
                    if (row.kind === 'course' && (!currentCourse || String(row.docId) !== String(currentCourse.docId))) {
                        pushCourse(row as any);
                    }
                }
                return list;
            },
        };
    },
    async get(_domainId: string, tid: unknown) {
        const listed = trainingRows.find((row) => String(row.docId) === String(tid));
        if (listed) return listed;
        return currentCourse;
    },
    async add(...args: unknown[]) {
        if (failNextAdd) {
            failNextAdd = false;
            throw new Error('simulated add failure');
        }
        savedAdds.push(args);
        return new ObjectId();
    },
    async edit(_domainId: string, tid: unknown, set: Record<string, unknown> = {}, unset: Record<string, unknown> = {}) {
        savedEdits.push({ set, unset });
        if (currentCourse && String(currentCourse.docId) === String(tid)) {
            if (Object.hasOwn(set, 'dag')) currentCourse.dag = set.dag as ChapterFixture[];
            if (Object.hasOwn(set, 'mindmapId')) currentCourse.mindmapId = set.mindmapId as ObjectId;
            if (unset.mindmapId) delete currentCourse.mindmapId;
        }
    },
    async casCourseMindmap(
        _domainId: string,
        tid: ObjectId,
        expected: ObjectId | null,
        next: ObjectId | null,
        extra?: { dag?: ChapterFixture[] },
    ) {
        casCalls.push({ expected, next, ...(extra?.dag ? { dag: extra.dag } : {}) });
        if (!currentCourse || !currentCourse.docId.equals(tid)) return false;
        const currentHex = currentCourse.mindmapId ? currentCourse.mindmapId.toHexString() : null;
        const expectedHex = expected ? expected.toHexString() : null;
        if (currentHex !== expectedHex) return false;
        if (next) currentCourse.mindmapId = next;
        else delete currentCourse.mindmapId;
        if (extra?.dag) currentCourse.dag = extra.dag;
        return true;
    },
    async del() {
        return undefined;
    },
    async getStatus() {
        return null;
    },
};

const practiceIntegrityStub = {
    practiceIntegrityService: {
        async getLatestPublished() {
            return null;
        },
    },
};

const userStub = {
    async getById(_domainId: string, uid: number) {
        return { _id: uid, uname: uid === 42 ? '老师甲' : uid === 7 ? '同事老师' : `用户${uid}` };
    },
    async getList(_domainId: string, uids: number[]) {
        const out: Record<number, { _id: number; uname: string }> = {};
        for (const uid of uids) out[uid] = { _id: uid, uname: uid === 42 ? '老师甲' : uid === 7 ? '同事老师' : `用户${uid}` };
        return out;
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

const problemSetAccessStub = {
    canManageProblemSet() {
        return false;
    },
    problemSetAccessService: {
        async hasActiveEntitlement() {
            return false;
        },
        async evaluate() {
            return { accessible: true, stageAccess: 'all' };
        },
        stageIsAccessible() {
            return true;
        },
    },
};

const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const fromSrc = parent?.filename?.includes('/packages/hydrooj/src/');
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
    if (fromSrc && request === '../model/contest') {
        return {
            async get() {
                return null;
            },
            getMulti(domainId: string, query: { docId: { $in: ObjectId[] } }) {
                return referenceQuery('contests', domainId, query);
            },
        };
    }
    if (fromSrc && request === '../model/contextual-completion') {
        return {
            contextualCompletionService: {
                async getCompletedByScope() {
                    return new Map();
                },
            },
        };
    }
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
        return { TYPE_PROBLEM: 10 };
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
    if (fromSrc && request === '../model/problem-access') {
        return {
            async assertProblemBankSelection() {
                return undefined;
            },
        };
    }
    if (fromSrc && request === '../model/problem-set-access') return problemSetAccessStub;
    if (fromSrc && request === '../model/storage') {
        return {
            async list() {
                return [];
            },
            async del() {
                return undefined;
            },
            async copy() {
                return undefined;
            },
        };
    }
    if (fromSrc && request === '../model/system') return { get: () => 1000 };
    if (fromSrc && request === '../model/training') return trainingStub;
    if (fromSrc && request === '../model/user') return userStub;
    if (fromSrc && request === '../service/server') return serverStub;
    return originalLoad.call(this, request, parent, isMain);
};

const coursePath = require.resolve('../src/handler/course.ts');
delete require.cache[coursePath];
const courseModule = require(coursePath) as {
    apply: (ctx: { Route: (name: string, path: string, HandlerClass: new () => CourseHandler) => void }) => Promise<void> | void;
};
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

const courseRoutes: Record<string, new () => CourseHandler> = {};
void courseModule.apply({
    Route(name: string, _path: string, HandlerClass: new () => CourseHandler) {
        courseRoutes[name] = HandlerClass;
    },
});

interface TestUser {
    _id: number;
    _problemAclLoaded: true;
    _problemAclDomainId: string;
    hasPerm: (...wanted: bigint[]) => boolean;
    hasPriv: (...wanted: number[]) => boolean;
    own: (doc: { owner?: number; maintainer?: number[] }) => boolean;
}

function makeUser(options: { uid?: number; admin?: boolean; perms?: bigint[] } = {}): TestUser {
    const uid = options.uid ?? 42;
    const perms = new Set<bigint>(
        options.perms ?? [PERM.PERM_VIEW_PROBLEM, PERM.PERM_CREATE_COURSE, PERM.PERM_EDIT_COURSE, PERM.PERM_VIEW_PROBLEM_BANK],
    );
    return {
        _id: uid,
        _problemAclLoaded: true,
        _problemAclDomainId: 'system',
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => perms.has(perm)),
        hasPriv: (...wanted: number[]) =>
            wanted.some((priv) => priv === PRIV.PRIV_USER_PROFILE || (options.admin === true && priv === PRIV.PRIV_EDIT_SYSTEM)),
        own: (doc) => doc?.owner === uid || Boolean(doc?.maintainer?.includes(uid)),
    };
}

function bindUrl(handler: CourseHandler): void {
    handler.url = (name: string, args: Record<string, unknown> = {}) => {
        const query = args.query && typeof args.query === 'object' ? (args.query as Record<string, unknown>) : null;
        let path = `/url/${name}`;
        if (name === 'course_edit') path = `/course/${String(args.tid)}/edit`;
        if (name === 'course_detail') path = `/course/${String(args.tid)}`;
        if (!query) return path;
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) params.set(key, String(value));
        return `${path}?${params.toString()}`;
    };
}

function makeHandler(name: string, userOpts: { uid?: number; admin?: boolean; perms?: bigint[] } = {}): CourseHandler {
    const HandlerClass = courseRoutes[name];
    if (!HandlerClass) throw new Error(`missing route ${name}`);
    const handler = new HandlerClass();
    const user = makeUser(userOpts);
    Object.assign(handler, {
        domain: { _id: 'system' },
        user,
        args: {},
        request: { body: {}, files: {} },
        response: { body: {} },
        checkPerm() {
            return undefined;
        },
    });
    bindUrl(handler);
    return handler;
}

function chaptersJson(chapters: ChapterFixture[] = [{ _id: 1, title: '第一章', requireNids: [], pids: [], tids: [] }]): string {
    return JSON.stringify(chapters);
}

function makeCourse(overrides: Partial<CourseFixture> = {}): CourseFixture {
    return {
        domainId: 'system',
        docId: new ObjectId(),
        owner: 42,
        kind: 'course',
        title: '数据结构',
        content: '',
        description: '',
        courseGroupIds: [],
        dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [], tids: [] }],
        ...overrides,
    };
}

async function captureFailure(callback: () => Promise<unknown>): Promise<Error | null> {
    try {
        await callback();
        return null;
    } catch (error) {
        return error as Error;
    }
}

function lastEdit(): SavedCall {
    const saved = savedEdits.at(-1);
    if (!saved) throw new Error('course was not written');
    return saved;
}

function makeProblem(docId: number, title: string, extra: Partial<ProblemFixture> = {}): ProblemFixture {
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

beforeEach(() => {
    maps.clear();
    nodesByMap.clear();
    seedDefaultMaps();
    problemDocs.clear();
    trainingRows = [];
    contests = [];
    referenceReads.length = 0;
    readFailure = null;
    failNextAdd = false;
    currentCourse = null;
    savedEdits.length = 0;
    savedAdds.length = 0;
    casCalls.length = 0;
    mindmapDeletes.length = 0;
    forkCalls.length = 0;
    cloneCalls.length = 0;
    createTeacherMapCalls.length = 0;
});

describe('course multi-map binding, workspace projection, CoW fork, clone, copy and student view', () => {
    it('exports casCourseMindmap from model/training.ts and retires casCourseKnowledgeNode', () => {
        const source = readFileSync(join(__dirname, '../src/model/training.ts'), 'utf8');
        expect(/export async function casCourseMindmap\b/.test(source)).to.equal(true);
        expect(/export async function casCourseKnowledgeNode\b/.test(source)).to.equal(false);
    });

    it('projects all 4 mindmapWorkspace binding states with strict canEditStructure boundaries', async () => {
        // 1. unbound
        const unbound = makeCourse();
        currentCourse = unbound;
        const editor1 = makeHandler('course_edit');
        editor1.tdoc = unbound;
        await editor1.get('forged-domain');
        const ws1 = editor1.response.body.mindmapWorkspace as Record<string, any>;
        expect(ws1.bindingState).to.equal('unbound');
        expect(ws1.boundMindmapId).to.equal(null);
        expect(ws1.mindmap).to.equal(null);
        expect(ws1.nodes).to.deep.equal([]);
        expect(ws1.canEditStructure).to.equal(false);
        expect(ws1.canForkPublic).to.equal(false);
        expect(ws1.canCloneToOwn).to.equal(false);
        expect(ws1.canGenerateChapters).to.equal(false);
        expect(ws1.availablePublicMaps.map((m: { _id: string }) => m._id)).to.deep.equal([PUB_MAP, PUB_HIDDEN_MAP]);
        expect(ws1.availablePublicMaps[0].virtualOwner?.uname).to.equal('程序设计课程组');
        expect(ws1.availableTeacherMaps.map((m: { _id: string }) => m._id)).to.deep.equal([TEACHER_MAP]);

        // 2. public_readonly — even admin NEVER gets canEditStructure = true in course workbench!
        const boundPub = makeCourse({ mindmapId: new ObjectId(PUB_MAP) });
        currentCourse = boundPub;
        const adminEditor = makeHandler('course_edit', { uid: 42, admin: true });
        adminEditor.tdoc = boundPub;
        await adminEditor.get('forged-domain');
        const ws2 = adminEditor.response.body.mindmapWorkspace as Record<string, any>;
        expect(ws2.bindingState).to.equal('public_readonly');
        expect(ws2.boundMindmapId).to.equal(PUB_MAP);
        expect(ws2.mindmap.kind).to.equal('public');
        expect(ws2.nodes.length).to.equal(4);
        expect(ws2.canEditStructure).to.equal(false);
        expect(ws2.canForkPublic).to.equal(true);
        expect(ws2.canCloneToOwn).to.equal(false);
        expect(ws2.canGenerateChapters).to.equal(true);

        // 3. teacher_owned (with upstreamPublicMap + hasUpdates = true since PUB_MAP.updatedAt > syncedAt)
        const boundOwn = makeCourse({ mindmapId: new ObjectId(TEACHER_MAP) });
        currentCourse = boundOwn;
        const ownEditor = makeHandler('course_edit', { uid: 42 });
        ownEditor.tdoc = boundOwn;
        await ownEditor.get('forged-domain');
        const ws3 = ownEditor.response.body.mindmapWorkspace as Record<string, any>;
        expect(ws3.bindingState).to.equal('teacher_owned');
        expect(ws3.canEditStructure).to.equal(true);
        expect(ws3.canForkPublic).to.equal(false);
        expect(ws3.canCloneToOwn).to.equal(true);
        expect(ws3.canGenerateChapters).to.equal(true);
        expect(ws3.boundCourses).to.deep.equal([{ tid: boundOwn.docId.toHexString(), title: '数据结构' }]);
        expect(ws3.upstreamPublicMap).to.deep.equal({
            _id: PUB_MAP,
            title: '程序设计公共导图',
            publicVisibility: 'public',
            updatedAt: LATER.toISOString(),
            hasUpdates: true,
        });

        // 4. teacher_readonly_other — maintainer sees readonly + canCloneToOwn + canGenerateChapters, NEVER canEditStructure,
        // NEVER leaks colleague's private node problemDocIds, and ONLY sees boundCourses actor can manage
        const hiddenPrivateOtherCourse = makeCourse({
            owner: 7,
            maintainer: [],
            title: '同事隐藏私课',
            mindmapId: new ObjectId(OTHER_TEACHER_MAP),
        });
        trainingRows = [hiddenPrivateOtherCourse as any];
        const boundOther = makeCourse({ owner: 7, maintainer: [42], mindmapId: new ObjectId(OTHER_TEACHER_MAP) });
        currentCourse = boundOther;
        const maintainerEditor = makeHandler('course_edit', { uid: 42, perms: [PERM.PERM_VIEW_PROBLEM, PERM.PERM_CREATE_COURSE] });
        maintainerEditor.tdoc = boundOther;
        await maintainerEditor.get('forged-domain');
        const ws4 = maintainerEditor.response.body.mindmapWorkspace as Record<string, any>;
        expect(ws4.bindingState).to.equal('teacher_readonly_other');
        expect(ws4.canEditStructure).to.equal(false);
        expect(ws4.canForkPublic).to.equal(false);
        expect(ws4.canCloneToOwn).to.equal(true);
        expect(ws4.canGenerateChapters).to.equal(true);
        expect(ws4.mindmap.ownerName).to.equal('同事老师');
        for (const node of ws4.nodes as Array<Record<string, unknown>>) {
            expect(Object.hasOwn(node, 'problemDocIds')).to.equal(false);
        }
        expect(ws4.boundCourses).to.deep.equal([{ tid: boundOther.docId.toHexString(), title: '数据结构' }]);
        trainingRows = [];
    });

    it('binds valid public/own maps via normal save, rejects draft/other-teacher/cross-domain maps, and strips chapter sources when unbinding or switching', async () => {
        const course = makeCourse({
            dag: [{ _id: 1, title: '数组', requireNids: [], pids: [], tids: [], sourceMindmapNodeId: PUB_ARRAY, sourceMindmapBody: '说明' }],
        });
        currentCourse = course;
        const editor = makeHandler('course_edit');
        editor.tdoc = course;

        // Bind published public map
        expect(await captureFailure(() => editor.post('forged-domain', course.docId, '数据结构', '', chaptersJson(course.dag), '', '', [], PUB_MAP))).to.equal(null);
        expect((lastEdit().set.mindmapId as ObjectId).toHexString()).to.equal(PUB_MAP);
        expect(Object.hasOwn(lastEdit().set, 'knowledgeCourseNodeId')).to.equal(false);

        // Reject draft public map, another teacher's map, cross-domain teacher map, and random node id
        savedEdits.length = 0;
        for (const forbidden of [PUB_DRAFT_MAP, OTHER_TEACHER_MAP, CROSS_DOMAIN_MAP, PUB_ARRAY]) {
            const err = await captureFailure(() => editor.post('forged-domain', course.docId, '数据结构', '', chaptersJson(course.dag), '', '', [], forbidden));
            expect(err?.name).to.equal('ValidationError');
        }
        expect(savedEdits.length).to.equal(0);

        // Switching to a different map strips stale sourceMindmapNodeId
        course.mindmapId = new ObjectId(PUB_MAP);
        expect(await captureFailure(() => editor.post('forged-domain', course.docId, '数据结构', '', chaptersJson(course.dag), '', '', [], TEACHER_MAP))).to.equal(null);
        const switchedDag = lastEdit().set.dag as ChapterFixture[];
        expect(switchedDag[0].sourceMindmapNodeId).to.equal(undefined);
        expect(switchedDag[0].sourceMindmapBody).to.equal(undefined);

        // Unbinding strips mindmapId + sourceMindmapNodeId
        course.mindmapId = new ObjectId(TEACHER_MAP);
        course.dag = [{ _id: 1, title: '章', requireNids: [], pids: [], tids: [], sourceMindmapNodeId: TEACHER_CH1 }];
        expect(await captureFailure(() => editor.post('forged-domain', course.docId, '数据结构', '', chaptersJson(course.dag), '', '', [], ''))).to.equal(null);
        expect(lastEdit().unset.mindmapId).to.equal(1);
        expect((lastEdit().set.dag as ChapterFixture[])[0].sourceMindmapNodeId).to.equal(undefined);

        // Maintainer keeping already-bound colleague's teacher map preserves mindmapId and chapter links
        const colleagueCourse = makeCourse({
            owner: 7,
            maintainer: [42],
            mindmapId: new ObjectId(OTHER_TEACHER_MAP),
            dag: [{ _id: 1, title: '同事章', requireNids: [], pids: [], tids: [], sourceMindmapNodeId: OTHER_TEACHER_NODE }],
        });
        currentCourse = colleagueCourse;
        editor.tdoc = colleagueCourse;
        expect(await captureFailure(() => editor.post('forged-domain', colleagueCourse.docId, '改名', '', chaptersJson(colleagueCourse.dag), '', '', [], OTHER_TEACHER_MAP))).to.equal(null);
        expect((lastEdit().set.mindmapId as ObjectId).toHexString()).to.equal(OTHER_TEACHER_MAP);
        expect((lastEdit().set.dag as ChapterFixture[])[0].sourceMindmapNodeId).to.equal(OTHER_TEACHER_NODE);
    });

    it('supports dedicated bind, unbind, create_teacher_mindmap, CoW fork_public_mindmap (with chapter remapping), and clone_teacher_mindmap operations', async () => {
        const course = makeCourse({
            mindmapId: new ObjectId(PUB_MAP),
            dag: [
                {
                    _id: 1,
                    title: '循环',
                    requireNids: [],
                    pids: [],
                    tids: [],
                    sourceMindmapNodeId: PUB_LOOP,
                    sections: [{ _id: 1, title: 'while', pids: [], sourceMindmapNodeId: PUB_WHILE }],
                },
            ],
        });
        currentCourse = course;
        const editor = makeHandler('course_edit');
        editor.tdoc = course;

        // 1. CoW fork_public_mindmap atomically forks, updates course mindmapId, and remaps chapter + section sourceMindmapNodeId
        await editor.postForkPublicMindmap!('forged-domain', course.docId);
        expect(forkCalls.length).to.equal(1);
        expect(String(forkCalls[0].publicMapId)).to.equal(PUB_MAP);
        expect((forkCalls[0].courseId as ObjectId).equals(course.docId)).to.equal(true);
        const forkBody = editor.response.body as Record<string, any>;
        expect(forkBody.ok).to.equal(true);
        expect(forkBody.remappedChapters).to.equal(2);
        expect(forkBody.mindmapWorkspace.bindingState).to.equal('teacher_owned');
        expect(forkBody.mindmapWorkspace.canEditStructure).to.equal(true);
        expect(currentCourse.dag[0].sourceMindmapNodeId).to.equal(forkBody.nodeIdMap[PUB_LOOP]);
        expect(currentCourse.dag[0].sections?.[0]?.sourceMindmapNodeId).to.equal(forkBody.nodeIdMap[PUB_WHILE]);

        // 2. Unbind via postUnbindMindmap strips chapter links and updates workspace
        await editor.postUnbindMindmap!('forged-domain', course.docId);
        expect(currentCourse.mindmapId).to.equal(undefined);
        expect(currentCourse.dag[0].sourceMindmapNodeId).to.equal(undefined);
        expect((editor.response.body.mindmapWorkspace as Record<string, any>).bindingState).to.equal('unbound');

        // 3. Create blank teacher mindmap and bind
        await editor.postCreateTeacherMindmap!('forged-domain', course.docId, '全新空白导图');
        expect(createTeacherMapCalls.length).to.equal(1);
        expect((editor.response.body.mindmapWorkspace as Record<string, any>).bindingState).to.equal('teacher_owned');
        expect((editor.response.body.mindmapWorkspace as Record<string, any>).mindmap.title).to.equal('全新空白导图');

        // 4. Bind via postBindMindmap with expectedMindmapId CAS conflict check
        const staleCas = await captureFailure(() => editor.postBindMindmap!('forged-domain', course.docId, PUB_MAP, PUB_HIDDEN_MAP));
        expect(staleCas?.name).to.equal('ValidationError');
        const currentId = currentCourse.mindmapId!.toHexString();
        await editor.postBindMindmap!('forged-domain', course.docId, PUB_MAP, currentId);
        expect(currentCourse.mindmapId?.toHexString()).to.equal(PUB_MAP);

        // 5. Colleague maintainer clones another teacher's bound map: first without rebinding, then with bindToCourse=true
        const colleagueCourse = makeCourse({
            owner: 7,
            maintainer: [42],
            mindmapId: new ObjectId(OTHER_TEACHER_MAP),
            dag: [{ _id: 1, title: '同事章节', requireNids: [], pids: [], tids: [], sourceMindmapNodeId: OTHER_TEACHER_NODE }],
        });
        currentCourse = colleagueCourse;
        const maintainerEditor = makeHandler('course_edit', { uid: 42 });
        maintainerEditor.tdoc = colleagueCourse;

        await maintainerEditor.postCloneTeacherMindmap!('forged-domain', colleagueCourse.docId, undefined, '克隆到我的导图', '', false);
        expect(cloneCalls.length).to.equal(1);
        expect(cloneCalls[0].courseId).to.equal(undefined);
        expect(colleagueCourse.mindmapId?.toHexString()).to.equal(OTHER_TEACHER_MAP);
        expect((maintainerEditor.response.body as Record<string, any>).boundToCourse).to.equal(false);

        await maintainerEditor.postCloneTeacherMindmap!('forged-domain', colleagueCourse.docId, undefined, '克隆并切换绑定', '', true);
        expect(cloneCalls.length).to.equal(2);
        expect((cloneCalls[1].courseId as ObjectId).equals(colleagueCourse.docId)).to.equal(true);
        const cloneBody = maintainerEditor.response.body as Record<string, any>;
        expect(cloneBody.boundToCourse).to.equal(true);
        expect(cloneBody.mindmapWorkspace.bindingState).to.equal('teacher_owned');
        expect(colleagueCourse.dag[0].sourceMindmapNodeId).to.equal(cloneBody.nodeIdMap[OTHER_TEACHER_NODE]);
    });

    it('generates chapters from public maps and from another teacher bound map for course managers, rejecting unbound courses', async () => {
        const unbound = makeCourse();
        currentCourse = unbound;
        const editor = makeHandler('course_edit');
        editor.tdoc = unbound;
        const missing = await captureFailure(() => editor.postGenerateChapters('forged-domain', unbound.docId));
        expect(missing?.name).to.equal('ValidationError');

        // Public map
        const pubCourse = makeCourse({ mindmapId: new ObjectId(PUB_MAP) });
        currentCourse = pubCourse;
        editor.tdoc = pubCourse;
        expect(await captureFailure(() => editor.postGenerateChapters('forged-domain', pubCourse.docId))).to.equal(null);
        const pubDag = lastEdit().set.dag as ChapterFixture[];
        expect(pubDag.map((c) => c.title)).to.deep.equal(['数组', '循环']);
        expect(pubDag[1].sections?.map((s) => s.title)).to.deep.equal(['while']);

        // Maintainer generating chapters from colleague's bound teacher map (Q15#1)
        const otherCourse = makeCourse({ owner: 7, maintainer: [42], mindmapId: new ObjectId(OTHER_TEACHER_MAP) });
        currentCourse = otherCourse;
        editor.tdoc = otherCourse;
        expect(await captureFailure(() => editor.postGenerateChapters('forged-domain', otherCourse.docId))).to.equal(null);
        expect((lastEdit().set.dag as ChapterFixture[]).map((c) => c.title)).to.deep.equal(['同事章节']);
    });

    it('handles all postCopy mindmapCopyMode combinations and enforces cross-teacher strip + cleanup on add failure', async () => {
        const editor = makeHandler('course_edit', { uid: 42 });

        // 1. Public bound course: default keep_public keeps mindmapId & chapter sources; none strips both; reuse_own rejected
        const pubCourse = makeCourse({
            mindmapId: new ObjectId(PUB_MAP),
            dag: [{ _id: 1, title: '数组', requireNids: [], pids: [], tids: [], sourceMindmapNodeId: PUB_ARRAY }],
        });
        currentCourse = pubCourse;
        editor.tdoc = pubCourse;
        await editor.postCopy('forged-domain', pubCourse.docId);
        expect((savedAdds.at(-1)?.[7] as Record<string, any>).mindmapId?.toHexString()).to.equal(PUB_MAP);
        expect((savedAdds.at(-1)?.[4] as ChapterFixture[])[0].sourceMindmapNodeId).to.equal(PUB_ARRAY);

        await editor.postCopy('forged-domain', pubCourse.docId, 'none');
        expect((savedAdds.at(-1)?.[7] as Record<string, any>).mindmapId).to.equal(undefined);
        expect((savedAdds.at(-1)?.[4] as ChapterFixture[])[0].sourceMindmapNodeId).to.equal(undefined);

        expect((await captureFailure(() => editor.postCopy('forged-domain', pubCourse.docId, 'reuse_own')))?.name).to.equal('ValidationError');

        // 2. Own teacher map: default reuse_own shares map; clone_own deep-clones and remaps chapters; none strips both
        const ownCourse = makeCourse({
            owner: 42,
            mindmapId: new ObjectId(TEACHER_MAP),
            dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [], tids: [], sourceMindmapNodeId: TEACHER_CH1 }],
        });
        currentCourse = ownCourse;
        editor.tdoc = ownCourse;
        await editor.postCopy('forged-domain', ownCourse.docId);
        expect((savedAdds.at(-1)?.[7] as Record<string, any>).mindmapId?.toHexString()).to.equal(TEACHER_MAP);
        expect((savedAdds.at(-1)?.[4] as ChapterFixture[])[0].sourceMindmapNodeId).to.equal(TEACHER_CH1);

        await editor.postCopy('forged-domain', ownCourse.docId, 'clone_own');
        const clonedMapId = (savedAdds.at(-1)?.[7] as Record<string, any>).mindmapId as ObjectId;
        expect(clonedMapId).to.be.instanceOf(ObjectId);
        expect(clonedMapId.toHexString()).to.not.equal(TEACHER_MAP);
        const remappedNodeId = (savedAdds.at(-1)?.[4] as ChapterFixture[])[0].sourceMindmapNodeId;
        expect(typeof remappedNodeId).to.equal('string');
        expect(remappedNodeId).to.not.equal(TEACHER_CH1);

        // If training.add fails during clone_own, newly cloned teacher map is rolled back via deleteTeacherMindmap
        failNextAdd = true;
        const addErr = await captureFailure(() => editor.postCopy('forged-domain', ownCourse.docId, 'clone_own'));
        expect(addErr?.message).to.equal('simulated add failure');
        expect(mindmapDeletes.length).to.equal(1);

        // 3. Cross-teacher copy (colleague's private teacher map): default & 'none' force-strip mindmapId and sourceMindmapNodeId; reuse_own/clone_own rejected
        const otherCourse = makeCourse({
            owner: 7,
            maintainer: [42],
            mindmapId: new ObjectId(OTHER_TEACHER_MAP),
            dag: [{ _id: 1, title: '同事章', requireNids: [], pids: [], tids: [], sourceMindmapNodeId: OTHER_TEACHER_NODE }],
        });
        currentCourse = otherCourse;
        editor.tdoc = otherCourse;
        await editor.postCopy('forged-domain', otherCourse.docId);
        expect((savedAdds.at(-1)?.[7] as Record<string, any>).mindmapId).to.equal(undefined);
        expect((savedAdds.at(-1)?.[4] as ChapterFixture[])[0].sourceMindmapNodeId).to.equal(undefined);
        expect((await captureFailure(() => editor.postCopy('forged-domain', otherCourse.docId, 'reuse_own')))?.name).to.equal('ValidationError');
        expect((await captureFailure(() => editor.postCopy('forged-domain', otherCourse.docId, 'clone_own')))?.name).to.equal('ValidationError');
    });

    it('never deletes any teacher mindmap when postDelete deletes the course, and redirects /course/:tid/mindmap to workbench tab', async () => {
        const course = makeCourse({ mindmapId: new ObjectId(TEACHER_MAP) });
        currentCourse = course;
        const editor = makeHandler('course_edit');
        editor.tdoc = course;
        await editor.postDelete('forged-domain', course.docId);
        expect(mindmapDeletes.length).to.equal(0);

        const redirectHandler = makeHandler('course_mindmap_edit');
        redirectHandler.tdoc = course;
        await redirectHandler.get();
        expect(redirectHandler.response.redirect).to.equal(`/course/${course.docId.toHexString()}/edit?tab=mindmap`);
    });

    it('projects a unified student course mindmap for BOTH public and teacher maps without leaking unreferenced nodes, hidden schoolBank problems, or internal teacher metadata', async () => {
        const setId = new ObjectId();
        trainingRows = [{ domainId: 'system', docId: setId, kind: 'problem_set', dag: [{ _id: 1, title: '阶段', pids: [21] }] }];
        problemDocs.set(11, makeProblem(11, '可见题', { knowledgeNodeIds: [new ObjectId(PUB_ARRAY)] }));
        // Hidden schoolBank problem: viewable to teachers with PERM_VIEW_PROBLEM_BANK, but MUST NOT leak to non-manager viewers on course mindmap!
        problemDocs.set(
            13,
            makeProblem(13, '隐藏校本题', {
                hidden: true,
                schoolBank: { sharedBy: 7, sharedAt: NOW },
                knowledgeNodeIds: [new ObjectId(PUB_LOOP)],
            }),
        );
        problemDocs.set(16, makeProblem(16, '根挂载题'));
        problemDocs.set(18, makeProblem(18, '未进章节题'));
        problemDocs.set(19, makeProblem(19, '教师私人未进章题'));
        problemDocs.set(21, makeProblem(21, '题集可见题', { knowledgeNodeIds: [new ObjectId(PUB_ARRAY)] }));

        // 1. Bound to teacher map: non-manager colleague teacher (with PERM_VIEW_PROBLEM_BANK) views as non-manager
        const teacherBoundCourse = makeCourse({
            owner: 42,
            mindmapId: new ObjectId(TEACHER_MAP),
            dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [11, 13, 16], tids: [], problemSetId: setId }],
        });
        currentCourse = teacherBoundCourse;

        const nonManagerTeacher = makeHandler('course_detail', {
            uid: 99,
            perms: [PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK],
        });
        await nonManagerTeacher.get('forged-domain', teacherBoundCourse.docId, 'mindmap');
        const studentView = nonManagerTeacher.response.body.courseMindmap as Record<string, any>;
        expect(studentView.map.kind).to.equal('teacher');
        expect(studentView.map.id).to.equal(TEACHER_MAP);
        expect(studentView.map.rootNodeId).to.equal(TEACHER_ROOT);
        expect(Object.hasOwn(studentView.map, 'sourcePublicMapId')).to.equal(false);
        expect(Object.hasOwn(studentView.map, 'ownerUid')).to.equal(false);
        // Only visible problems in chapters/problemSet: 11 (CH1), 16 (ROOT), 21 (LEAF1). Hidden schoolBank 13 and out-of-chapter 18/19 excluded!
        expect(studentView.problems.map((p: { docId: number }) => p.docId).sort((a: number, b: number) => a - b)).to.deep.equal([11, 16, 21]);
        // Only TEACHER_CH1 and TEACHER_LEAF1 survive pruning; TEACHER_PRIVATE_BRANCH MUST NOT leak!
        expect(studentView.nodes.map((n: { id: string }) => n.id)).to.deep.equal([TEACHER_CH1, TEACHER_LEAF1]);
        // Internal pointer/upstream/tag fields MUST NOT exist on projected nodes
        for (const node of studentView.nodes as Array<Record<string, unknown>>) {
            expect(Object.hasOwn(node, 'problemDocIds')).to.equal(false);
            expect(Object.hasOwn(node, 'sourcePublicNodeId')).to.equal(false);
            expect(Object.hasOwn(node, 'tags')).to.equal(false);
        }

        // 2. Bound to public map: student ALSO gets pruned subtree (unreferenced PUB_LOOP/PUB_WHILE omitted because 13 is hidden!)
        const publicBoundCourse = makeCourse({
            owner: 42,
            mindmapId: new ObjectId(PUB_MAP),
            dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [11, 13], tids: [] }],
        });
        currentCourse = publicBoundCourse;
        const studentDetail = makeHandler('course_detail', { uid: 99, perms: [PERM.PERM_VIEW_PROBLEM] });
        await studentDetail.get('forged-domain', publicBoundCourse.docId, 'mindmap');
        const pubStudentView = studentDetail.response.body.courseMindmap as Record<string, any>;
        expect(pubStudentView.map.kind).to.equal('public');
        expect(Object.hasOwn(pubStudentView.map, 'publicVisibility')).to.equal(false);
        expect(pubStudentView.problems.map((p: { docId: number }) => p.docId)).to.deep.equal([11]);
        expect(pubStudentView.nodes.map((n: { id: string }) => n.id)).to.deep.equal([PUB_ARRAY]);

        // Manager viewing public-bound course retains map.publicVisibility
        const pubManagerDetail = makeHandler('course_detail', { uid: 42 });
        await pubManagerDetail.get('forged-domain', publicBoundCourse.docId, 'mindmap');
        expect((pubManagerDetail.response.body.courseMindmap as Record<string, any>).map.publicVisibility).to.equal('public');

        // 3. Manager sees full bound teacher tree (including unreferenced private branch)
        currentCourse = teacherBoundCourse;
        const ownerDetail = makeHandler('course_detail', { uid: 42 });
        await ownerDetail.get('forged-domain', teacherBoundCourse.docId, 'mindmap');
        const managerView = ownerDetail.response.body.courseMindmap as Record<string, any>;
        expect(managerView.nodes.map((n: { id: string }) => n.id)).to.include(TEACHER_PRIVATE_BRANCH);
    });
});

describe('course chapter references', () => {
    const set = new ObjectId();
    const contest = new ObjectId();
    const dag = [1, 2].map((_id) => ({
        _id,
        title: `章 ${_id}`,
        requireNids: [],
        pids: [],
        problemSetId: set,
        stageIds: [_id],
        tids: [contest],
    }));
    let editor: CourseHandler;
    let course: CourseFixture;
    const post = (raw: string) => editor.post('forged-domain', course.docId, '课程', '', raw);
    const save = (chapters = dag) => post(chaptersJson(chapters));
    const copy = () => editor.postCopy('forged-domain', course.docId);

    beforeEach(() => {
        trainingRows = [
            {
                domainId: 'system',
                docId: set,
                kind: 'problem_set',
                dag: [
                    { _id: 1, requireNids: [] },
                    { _id: 2, requireNids: [1] },
                ],
            },
        ];
        contests = [{ domainId: 'system', docId: contest }];
        course = makeCourse({ dag });
        currentCourse = course;
        editor = makeHandler('course_edit');
        editor.tdoc = course;
    });

    it('reads each unique reference once in the course domain on save and copy', async () => {
        const otherSet = new ObjectId();
        const otherContest = new ObjectId();
        trainingRows.push({ ...trainingRows[0], docId: otherSet, kind: 'training' });
        contests.push({ domainId: 'system', docId: otherContest });
        const chapters = [...dag, { ...dag[0], _id: 3, title: '章 3', problemSetId: otherSet, tids: [otherContest, contest] }];
        course.dag = chapters;
        await save(chapters);
        await copy();
        const expected = [
            { source: 'sets', domainId: 'system', ids: [String(set), String(otherSet)] },
            { source: 'contests', domainId: 'system', ids: [String(contest), String(otherContest)] },
        ];
        expect(referenceReads).to.deep.equal([...expected, ...expected]);
        for (const saved of [lastEdit().set.dag, savedAdds[0][4]]) {
            expect(saved).to.have.length(chapters.length);
            chapters.forEach((chapter, i) => expect((saved as ChapterFixture[])[i]).to.deep.include(chapter));
        }
    });

    it('rejects malformed references before any query', async () => {
        for (const invalid of [{ tids: ['bad'] }, { tids: 'bad' }, { problemSetId: 'bad' }, { stageIds: 'bad' }]) {
            const bad = JSON.stringify([dag[0], { ...dag[1], ...invalid }]);
            const error = await captureFailure(() => post(bad));
            expect(error?.name).to.equal('ValidationError');
        }
        expect(referenceReads).to.deep.equal([]);
        expect(savedEdits).to.deep.equal([]);
    });

    it('checks every chapter stage and its prerequisites even on a shared problem set', async () => {
        const missing = await captureFailure(() => save([dag[0], { ...dag[1], stageIds: [42] }]));
        expect(missing?.name).to.equal('ValidationError');
        trainingRows[0].dag = [
            { _id: 1, requireNids: [] },
            { _id: 2, requireNids: [3] },
        ];
        expect((await captureFailure(copy))?.name).to.equal('ValidationError');
        trainingRows[0].dag = [
            { _id: 1, requireNids: [2] },
            { _id: 2, requireNids: [1] },
        ];
        expect((await captureFailure(save))?.name).to.equal('ValidationError');
        expect(savedEdits).to.deep.equal([]);
        expect(savedAdds).to.deep.equal([]);
    });

    it('rejects missing or wrong-kind references and ignores matches in other domains', async () => {
        contests[0].domainId = 'elsewhere';
        const missingContest = await captureFailure(save);
        expect(missingContest?.name).to.equal('ValidationError');
        contests[0].domainId = 'system';
        trainingRows[0].kind = 'course';
        expect((await captureFailure(copy))?.name).to.equal('ValidationError');
        trainingRows[0].domainId = 'elsewhere';
        expect((await captureFailure(save))?.name).to.equal('TrainingNotFoundError');
        expect(savedEdits).to.deep.equal([]);
        expect(savedAdds).to.deep.equal([]);
    });

    it('propagates storage errors unchanged and does not persist a partial edit or copy', async () => {
        for (const source of ['sets', 'contests']) {
            readFailure = { source, error: new Error(`${source} unavailable`) };
            expect(await captureFailure(save)).to.equal(readFailure.error);
            expect(await captureFailure(copy)).to.equal(readFailure.error);
        }
        expect(savedEdits).to.deep.equal([]);
        expect(savedAdds).to.deep.equal([]);
    });
});
