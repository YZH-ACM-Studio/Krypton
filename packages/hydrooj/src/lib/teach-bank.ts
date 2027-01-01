import { escapeRegExp } from 'lodash';
import { type Filter, ObjectId } from 'mongodb';
import {
    isRecord,
    effectiveProblemKind,
    isTeachKindAllowed,
    isTeachType,
    judgePointMaximum,
    parseProblemKind,
    TEACH_ALLOWED_KINDS,
    type ProblemKind,
    type TeachType,
} from '@hydrooj/common';
import { parseMemoryMB, parseTimeMS } from '@hydrooj/utils';
import { localizeError, localizedErrorText, type LocalizedErrorText, NotFoundError, ValidationError } from '../error';
import { readProblemSchoolBank } from './teach-fields';
import { resolveProblemKnowledgeNodeIds } from './problem-tag-canonical';
import { parseProblemConfigObject } from './problem-config';
import { setProblemFact } from './set-problem-fact';
import { parseConfig } from './testdataConfig';
import { objectiveOf, readContent, type TeachObjectivePreview } from './teach-paper-export';
import { buildProblemContainerSelectionScope, type ProblemAclUser } from '../model/problem-access';
import problem, { type ProblemDoc } from '../model/problem';
import user from '../model/user';

const PAGE_SIZE = 30;
const MAX_EXCLUDE = 500;
const UNREGISTERED = 'krypton-mindmap listTeachKnowledgeSources is not registered';
const SOURCES = ['all', 'school', 'mine'] as const;
const KNOWLEDGE_SOURCES = ['all', 'public', 'teacher'] as const;

const TREE_PROJECTION: (keyof ProblemDoc)[] = ['docId', 'knowledgeNodeIds', 'managedAuthoring'];
const LIST_PROJECTION: (keyof ProblemDoc)[] = [
    'docId',
    'pid',
    'title',
    'problemKind',
    'difficulty',
    'tag',
    'nSubmit',
    'nAccept',
    'hidden',
    'owner',
    'authoringMode',
    'schoolBank',
    'knowledgeNodeIds',
    'managedAuthoring',
    'config',
    'data',
    'reference',
];
const PREVIEW_PROJECTION: (keyof ProblemDoc)[] = [...LIST_PROJECTION, 'content'];

type BankSource = (typeof SOURCES)[number];
export type TeachKnowledgeSourceTrack = (typeof KNOWLEDGE_SOURCES)[number];
export type TeachPublicVisibility = 'public' | 'teachers_only';

export interface TeachVirtualOwnerSummary {
    uid: number;
    uname: string;
    bio: string;
    active: boolean;
}

export interface TeachKnowledgeNode {
    id: string;
    title: string;
    count: number;
    children: TeachKnowledgeNode[];
}

export interface TeachPublicKnowledgeMap {
    kind: 'public';
    id: string;
    mapId: string;
    rootNodeId: string;
    title: string;
    description?: string;
    publicVisibility: TeachPublicVisibility;
    ownerUid: number | null;
    virtualOwner?: TeachVirtualOwnerSummary;
    total: number;
    nodes: TeachKnowledgeNode[];
}

export interface TeachTeacherKnowledgeMap {
    kind: 'teacher';
    id: string;
    mapId: string;
    rootNodeId: string;
    title: string;
    description?: string;
    domainId: string;
    ownerUid: number;
    sourcePublicMapId: string | null;
    sourcePublicMapSyncedAt: string | null;
    total: number;
    nodes: TeachKnowledgeNode[];
}

export interface TeachKnowledgeTree {
    publicMaps: TeachPublicKnowledgeMap[];
    myMaps: TeachTeacherKnowledgeMap[];
    virtualAccounts: TeachVirtualOwnerSummary[];
}

export interface TeachBankPlacement {
    source: 'public' | 'teacher';
    mapId: string;
    mapTitle: string;
    nodePath: string[];
}

export interface TeachBankItem {
    docId: number;
    pid: string;
    title: string;
    kind: ProblemKind;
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
    virtualOwner?: TeachVirtualOwnerSummary;
    mapId: string | null;
    courseId: string | null;
    nodePath: string[];
    publicPlacements: TeachBankPlacement[];
    rawMax: number | null;
}

export interface TeachBankPage {
    items: TeachBankItem[];
    page: number;
    pageCount: number;
    total: number;
}

export type { TeachObjectivePreview };

export interface TeachBankPreview {
    item: TeachBankItem;
    content: string;
    objective: TeachObjectivePreview | null;
    limits: { timeMs: number | null; memoryMb: number | null };
}

interface SourceNode {
    id: string;
    parentId: string | null;
    title: string;
    order: number;
    tags: string[];
    problemDocIds: number[];
    sourcePublicNodeId?: string | null;
}

interface PublicSource {
    kind: 'public';
    mapId: string;
    title: string;
    description?: string;
    rootNodeId: string;
    order: number;
    publicVisibility: TeachPublicVisibility;
    ownerUid: number | null;
    nodes: SourceNode[];
}

interface TeacherSource {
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
    nodes: SourceNode[];
}

interface ValidatedMap<T extends PublicSource | TeacherSource> {
    source: T;
    byId: Map<string, SourceNode>;
    childrenByParent: Map<string | null, SourceNode[]>;
    preorder: Map<string, number>;
}

interface DualValidatedSources {
    publicMaps: ValidatedMap<PublicSource>[];
    myMaps: ValidatedMap<TeacherSource>[];
    publicNodeIdSet: Set<string>;
}

interface TreeNode {
    id: string;
    title: string;
    preorder: number;
    parent: TreeNode | null;
    children: TreeNode[];
}

interface PublicTreeMap {
    validated: ValidatedMap<PublicSource>;
    roots: TreeNode[];
    nodeCount: number;
}

interface TeacherTreeMap {
    validated: ValidatedMap<TeacherSource>;
    roots: TreeNode[];
    nodeCount: number;
}

interface DualTreeIndex {
    publicMaps: PublicTreeMap[];
    myMaps: TeacherTreeMap[];
    publicNodeLookup: Map<string, Array<{ mapIndex: number; node: TreeNode | null }>>;
    publicNodeOids: ObjectId[];
    teacherPointersByDoc: Map<number, Array<{ mapIndex: number; node: TreeNode | null }>>;
    allTeacherPointerDocIds: number[];
}

interface ResolvedPlacement {
    mapId: string | null;
    nodePath: string[];
    publicPlacements: TeachBankPlacement[];
}

interface BankQuery {
    type: TeachType;
    knowledgeSource: TeachKnowledgeSourceTrack;
    knowledgeMapId: string;
    knowledgeNodeId: string;
    source: BankSource;
    kind: ProblemKind | 'all';
    difficulty: number | 'all';
    q: string;
    exclude: number[];
    page: number;
    virtualOwnerUid: number | null;
}

interface VirtualAccountService {
    parseVirtualAccountUid?: (raw: unknown, field?: string) => number | null;
    getVirtualAccountByUid?: (uid: unknown) => Promise<TeachVirtualOwnerSummary | null>;
    getVirtualAccountsByUids?: (
        uids: ReadonlyArray<number | string | null | undefined>,
    ) => Promise<Map<number, TeachVirtualOwnerSummary>>;
    listVirtualAccounts?: (options?: { includeInactive?: boolean }) => Promise<TeachVirtualOwnerSummary[]>;
    toVirtualAccountSummary?: (view: TeachVirtualOwnerSummary) => TeachVirtualOwnerSummary;
}

function invalid(field: string, detail: LocalizedErrorText): never {
    throw new ValidationError(field, null, detail);
}

export function readTeachBankArgs(raw: unknown): Record<string, unknown> {
    if (!isRecord(raw)) invalid('query', localizedErrorText`查询参数无效。`);
    return raw;
}

function hexId(value: unknown, label: string): string {
    if (typeof value !== 'string' || !/^[0-9a-fA-F]{24}$/.test(value)) {
        throw new TypeError(`teach knowledge ${label} is not an id`);
    }
    return value.toLowerCase();
}

function readPositiveDocIds(value: unknown, label: string): number[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
    const out: number[] = [];
    const seen = new Set<number>();
    for (const item of value) {
        if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) {
            throw new TypeError(`${label} contains an invalid docId`);
        }
        if (seen.has(item)) continue;
        seen.add(item);
        out.push(item);
    }
    return out;
}

function readSourceNode(value: unknown, kind: 'public' | 'teacher'): SourceNode {
    if (!isRecord(value)) throw new TypeError('teach knowledge node is invalid');
    const id = hexId(value.id, 'node');
    const parentId = value.parentId === null ? null : hexId(value.parentId, 'parent');
    if (typeof value.title !== 'string') throw new TypeError('teach knowledge node title is invalid');
    if (typeof value.order !== 'number' || !Number.isFinite(value.order)) throw new TypeError('teach knowledge node order is invalid');
    const tags = Array.isArray(value.tags) ? value.tags.filter((t): t is string => typeof t === 'string') : [];
    const problemDocIds = kind === 'teacher' ? readPositiveDocIds(value.problemDocIds, `teach knowledge node ${id} problemDocIds`) : [];
    const sourcePublicNodeId =
        kind === 'teacher' && value.sourcePublicNodeId !== undefined
            ? value.sourcePublicNodeId === null
                ? null
                : hexId(value.sourcePublicNodeId, 'sourcePublicNodeId')
            : undefined;
    return {
        id,
        parentId,
        title: value.title,
        order: value.order,
        tags: kind === 'public' ? tags : [],
        problemDocIds,
        ...(sourcePublicNodeId !== undefined ? { sourcePublicNodeId } : {}),
    };
}

function readPublicSource(value: unknown): PublicSource {
    if (!isRecord(value) || value.kind !== 'public') throw new TypeError('teach public knowledge source is invalid');
    const mapId = hexId(value.mapId, 'public mapId');
    const rootNodeId = hexId(value.rootNodeId, 'public rootNodeId');
    if (typeof value.title !== 'string') throw new TypeError('teach public knowledge title is invalid');
    if (value.publicVisibility !== 'public' && value.publicVisibility !== 'teachers_only') {
        throw new TypeError('teach public knowledge publicVisibility is invalid');
    }
    const order = typeof value.order === 'number' && Number.isFinite(value.order) ? value.order : 0;
    const ownerUid =
        value.ownerUid === undefined || value.ownerUid === null
            ? null
            : typeof value.ownerUid === 'number' && Number.isSafeInteger(value.ownerUid) && value.ownerUid > 0
              ? value.ownerUid
              : (() => {
                    throw new TypeError('teach public knowledge ownerUid is invalid');
                })();
    if (!Array.isArray(value.nodes)) throw new TypeError('teach public knowledge nodes are invalid');
    const nodes = value.nodes.map((node) => readSourceNode(node, 'public'));
    for (const node of nodes) {
        if (node.id === rootNodeId) throw new TypeError(`teach knowledge node repeats the root node=${node.id}`);
        if (node.parentId === rootNodeId) node.parentId = null;
    }
    return {
        kind: 'public',
        mapId,
        title: value.title,
        ...(typeof value.description === 'string' && value.description ? { description: value.description } : {}),
        rootNodeId,
        order,
        publicVisibility: value.publicVisibility,
        ownerUid,
        nodes,
    };
}

function readTeacherSource(value: unknown): TeacherSource {
    if (!isRecord(value) || value.kind !== 'teacher') throw new TypeError('teach teacher knowledge source is invalid');
    const mapId = hexId(value.mapId, 'teacher mapId');
    const rootNodeId = hexId(value.rootNodeId, 'teacher rootNodeId');
    if (typeof value.domainId !== 'string' || !value.domainId.trim()) throw new TypeError('teach teacher knowledge domainId is invalid');
    if (typeof value.ownerUid !== 'number' || !Number.isSafeInteger(value.ownerUid) || value.ownerUid < 1) {
        throw new TypeError('teach teacher knowledge ownerUid is invalid');
    }
    if (typeof value.title !== 'string') throw new TypeError('teach teacher knowledge title is invalid');
    const order = typeof value.order === 'number' && Number.isFinite(value.order) ? value.order : 0;
    const sourcePublicMapId =
        value.sourcePublicMapId === undefined || value.sourcePublicMapId === null
            ? null
            : hexId(value.sourcePublicMapId, 'sourcePublicMapId');
    const sourcePublicMapSyncedAt =
        value.sourcePublicMapSyncedAt === undefined || value.sourcePublicMapSyncedAt === null
            ? null
            : typeof value.sourcePublicMapSyncedAt === 'string'
              ? value.sourcePublicMapSyncedAt
              : (() => {
                    throw new TypeError('teach teacher knowledge sourcePublicMapSyncedAt is invalid');
                })();
    const rootProblemDocIds = readPositiveDocIds(value.rootProblemDocIds, `teach teacher map ${mapId} rootProblemDocIds`);
    if (!Array.isArray(value.nodes)) throw new TypeError('teach teacher knowledge nodes are invalid');
    const nodes = value.nodes.map((node) => readSourceNode(node, 'teacher'));
    for (const node of nodes) {
        if (node.id === rootNodeId) throw new TypeError(`teach knowledge node repeats the root node=${node.id}`);
        if (node.parentId === rootNodeId) node.parentId = null;
    }
    return {
        kind: 'teacher',
        mapId,
        domainId: value.domainId,
        ownerUid: value.ownerUid,
        title: value.title,
        ...(typeof value.description === 'string' && value.description ? { description: value.description } : {}),
        rootNodeId,
        order,
        sourcePublicMapId,
        sourcePublicMapSyncedAt,
        rootProblemDocIds,
        nodes,
    };
}

function compareNodes(left: SourceNode, right: SourceNode): number {
    if (left.order !== right.order) return left.order < right.order ? -1 : 1;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
}

function addToBucket<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const bucket = map.get(key);
    if (bucket) bucket.push(value);
    else map.set(key, [value]);
}

function validateMapSource<T extends PublicSource | TeacherSource>(source: T): ValidatedMap<T> {
    const { nodes } = source;
    const byId = new Map<string, SourceNode>();
    const indexById = new Map<string, number>();
    for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (byId.has(node.id)) throw new TypeError(`teach knowledge duplicate node ${node.id}`);
        byId.set(node.id, node);
        indexById.set(node.id, i);
    }
    for (const node of nodes) {
        if (node.parentId !== null && !byId.has(node.parentId)) {
            throw new TypeError(`teach knowledge parent missing node=${node.id}`);
        }
    }
    const state = new Uint8Array(nodes.length);
    for (let i = 0; i < nodes.length; i += 1) {
        if (state[i] === 2) continue;
        let cur: number | undefined = i;
        while (cur !== undefined && state[cur] === 0) {
            state[cur] = 1;
            const parentId = nodes[cur].parentId;
            cur = parentId === null ? undefined : indexById.get(parentId);
        }
        if (cur !== undefined && state[cur] === 1) {
            throw new TypeError(`teach knowledge cycle map=${source.mapId}`);
        }
        let mark: number | undefined = i;
        while (mark !== undefined && state[mark] === 1) {
            state[mark] = 2;
            const parentId = nodes[mark].parentId;
            mark = parentId === null ? undefined : indexById.get(parentId);
        }
    }
    const childrenByParent = new Map<string | null, SourceNode[]>();
    for (const node of nodes) addToBucket(childrenByParent, node.parentId, node);
    for (const list of childrenByParent.values()) list.sort(compareNodes);
    const preorder = new Map<string, number>();
    const visit = (node: SourceNode): void => {
        preorder.set(node.id, preorder.size);
        for (const child of childrenByParent.get(node.id) ?? []) visit(child);
    };
    for (const root of childrenByParent.get(null) ?? []) visit(root);
    return { source, byId, childrenByParent, preorder };
}

async function loadDualSources(domainId: string, actor: ProblemAclUser): Promise<DualValidatedSources> {
    const mindmap = (global.Hydro?.model as {
        mindmap?: { listTeachKnowledgeSources?: unknown };
    } | undefined)?.mindmap;
    const list = mindmap?.listTeachKnowledgeSources;
    if (typeof list !== 'function') throw new TypeError(UNREGISTERED);
    const raw: unknown = await list({ domainId, actor });
    if (!isRecord(raw) || !Array.isArray(raw.publicMaps) || !Array.isArray(raw.myMaps)) {
        throw new TypeError('krypton-mindmap listTeachKnowledgeSources returned an invalid payload');
    }
    const publicMaps = raw.publicMaps.map((entry) => validateMapSource(readPublicSource(entry)));
    const myMaps = raw.myMaps
        .map((entry) => readTeacherSource(entry))
        .filter((src) => src.domainId === domainId && src.ownerUid === actor._id)
        .map((src) => validateMapSource(src));

    const publicNodeIdSet = new Set<string>();
    for (const entry of publicMaps) {
        for (const nodeId of entry.byId.keys()) publicNodeIdSet.add(nodeId);
    }
    return { publicMaps, myMaps, publicNodeIdSet };
}

function virtualAccountService(): VirtualAccountService | undefined {
    return (global.Hydro?.model as { virtualAccount?: VirtualAccountService } | undefined)?.virtualAccount;
}

function normalizeVirtualOwnerSummary(raw: unknown): TeachVirtualOwnerSummary | null {
    if (!isRecord(raw)) return null;
    if (typeof raw.uid !== 'number' || !Number.isSafeInteger(raw.uid) || raw.uid <= 0) return null;
    if (typeof raw.uname !== 'string' || !raw.uname) return null;
    if (typeof raw.active !== 'boolean') return null;
    return {
        uid: raw.uid,
        uname: raw.uname,
        bio: typeof raw.bio === 'string' ? raw.bio : '',
        active: raw.active,
    };
}

async function resolveVirtualOwnersByUids(uids: readonly number[]): Promise<Map<number, TeachVirtualOwnerSummary>> {
    const unique = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))];
    const out = new Map<number, TeachVirtualOwnerSummary>();
    if (!unique.length) return out;
    const service = virtualAccountService();
    if (typeof service?.getVirtualAccountsByUids !== 'function') return out;
    const loaded = await service.getVirtualAccountsByUids(unique);
    if (!(loaded instanceof Map)) return out;
    for (const [uid, value] of loaded.entries()) {
        const normalized = normalizeVirtualOwnerSummary(value);
        if (normalized) out.set(uid, normalized);
    }
    return out;
}

async function listCatalogVirtualAccounts(): Promise<TeachVirtualOwnerSummary[]> {
    const service = virtualAccountService();
    if (typeof service?.listVirtualAccounts !== 'function') return [];
    const listed = await service.listVirtualAccounts({ includeInactive: true });
    if (!Array.isArray(listed)) return [];
    const out: TeachVirtualOwnerSummary[] = [];
    for (const item of listed) {
        const normalized = normalizeVirtualOwnerSummary(item);
        if (normalized) out.push(normalized);
    }
    return out;
}

/**
 * Validate `?virtualOwnerUid=` filter (Q10 / Plan §4.3):
 * Must parse as a positive integer AND exist as a real virtual account (`isVirtual: true`,
 * active or inactive for history). Regular teacher UIDs are strictly rejected so teachers
 * cannot probe another real teacher's private bank via `virtualOwnerUid`.
 */
async function parseAndValidateVirtualOwnerUid(value: unknown): Promise<number | null> {
    if (value === undefined || value === null || value === '' || value === 'all') return null;
    const service = virtualAccountService();
    let uid: number | null;
    if (typeof service?.parseVirtualAccountUid === 'function') {
        uid = service.parseVirtualAccountUid(value, 'virtualOwnerUid');
    } else if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
        uid = Number(value.trim());
    } else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        uid = value;
    } else {
        invalid('virtualOwnerUid', localizedErrorText`虚拟账号 UID 无效。`);
    }
    if (uid === null) return null;
    if (typeof service?.getVirtualAccountByUid !== 'function') {
        invalid('virtualOwnerUid', localizedErrorText`虚拟账号服务不可用。`);
    }
    const existing = await service.getVirtualAccountByUid(uid);
    if (!existing) {
        invalid('virtualOwnerUid', localizedErrorText`虚拟账号不存在。`);
    }
    return uid;
}

function buildDualTreeIndex(dual: DualValidatedSources): DualTreeIndex {
    const publicMaps: PublicTreeMap[] = [];
    const myMaps: TeacherTreeMap[] = [];
    const publicNodeLookup = new Map<string, Array<{ mapIndex: number; node: TreeNode | null }>>();
    const publicNodeIdSet = new Set<string>();
    const teacherPointersByDoc = new Map<number, Array<{ mapIndex: number; node: TreeNode | null }>>();
    const allTeacherPointers = new Set<number>();

    for (let mapIndex = 0; mapIndex < dual.publicMaps.length; mapIndex += 1) {
        const validated = dual.publicMaps[mapIndex];
        const { childrenByParent } = validated;
        let preorder = 0;
        const build = (node: SourceNode, parent: TreeNode | null): TreeNode => {
            const built: TreeNode = { id: node.id, title: node.title, preorder, parent, children: [] };
            preorder += 1;
            publicNodeIdSet.add(node.id);
            addToBucket(publicNodeLookup, node.id, { mapIndex, node: built });
            built.children = (childrenByParent.get(node.id) ?? []).map((child) => build(child, built));
            return built;
        };
        const roots = (childrenByParent.get(null) ?? []).map((node) => build(node, null));
        publicMaps.push({ validated, roots, nodeCount: preorder });
    }

    for (let mapIndex = 0; mapIndex < dual.myMaps.length; mapIndex += 1) {
        const validated = dual.myMaps[mapIndex];
        const { source, childrenByParent } = validated;
        for (const docId of source.rootProblemDocIds) {
            allTeacherPointers.add(docId);
            addToBucket(teacherPointersByDoc, docId, { mapIndex, node: null });
        }
        let preorder = 0;
        const build = (node: SourceNode, parent: TreeNode | null): TreeNode => {
            const built: TreeNode = { id: node.id, title: node.title, preorder, parent, children: [] };
            preorder += 1;
            for (const docId of node.problemDocIds) {
                allTeacherPointers.add(docId);
                addToBucket(teacherPointersByDoc, docId, { mapIndex, node: built });
            }
            built.children = (childrenByParent.get(node.id) ?? []).map((child) => build(child, built));
            return built;
        };
        const roots = (childrenByParent.get(null) ?? []).map((node) => build(node, null));
        myMaps.push({ validated, roots, nodeCount: preorder });
    }

    return {
        publicMaps,
        myMaps,
        publicNodeLookup,
        publicNodeOids: [...publicNodeIdSet].map((id) => new ObjectId(id)),
        teacherPointersByDoc,
        allTeacherPointerDocIds: [...allTeacherPointers],
    };
}

function renderTreeNodes(nodes: readonly TreeNode[], counts: Int32Array): TeachKnowledgeNode[] {
    return nodes.map((node) => ({
        id: node.id,
        title: node.title,
        count: counts[node.preorder] ?? 0,
        children: renderTreeNodes(node.children, counts),
    }));
}

function pathOfNode(nodeId: string, byId: ReadonlyMap<string, SourceNode>): string[] {
    const path: string[] = [];
    let current = byId.get(nodeId);
    while (current) {
        path.push(current.title);
        current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    path.reverse();
    return path;
}

function earliestNodePath(matchedIds: ReadonlySet<string>, entry: ValidatedMap<PublicSource | TeacherSource>): string[] {
    let bestId: string | null = null;
    let bestOrder = Number.POSITIVE_INFINITY;
    for (const id of matchedIds) {
        const order = entry.preorder.get(id) ?? Number.POSITIVE_INFINITY;
        if (order < bestOrder) {
            bestOrder = order;
            bestId = id;
        }
    }
    return bestId ? pathOfNode(bestId, entry.byId) : [];
}

function resolvePlacements(
    docs: readonly ProblemDoc[],
    dual: DualValidatedSources,
    preferred: { source: 'public' | 'teacher'; mapId: string } | null = null,
): Map<number, ResolvedPlacement> {
    const placements = new Map<number, ResolvedPlacement>();
    if (!docs.length) return placements;

    const docIds = new Set(docs.map((doc) => readDocId(doc)));
    const teacherMatchesByMap = new Map<string, Map<number, { matchedRoot: boolean; matchedNodes: Set<string> }>>();
    for (const entry of dual.myMaps) {
        const perDoc = new Map<number, { matchedRoot: boolean; matchedNodes: Set<string> }>();
        const ensure = (docId: number) => {
            let slot = perDoc.get(docId);
            if (!slot) {
                slot = { matchedRoot: false, matchedNodes: new Set<string>() };
                perDoc.set(docId, slot);
            }
            return slot;
        };
        for (const docId of entry.source.rootProblemDocIds) {
            if (docIds.has(docId)) ensure(docId).matchedRoot = true;
        }
        for (const node of entry.source.nodes) {
            for (const docId of node.problemDocIds) {
                if (docIds.has(docId)) ensure(docId).matchedNodes.add(node.id);
            }
        }
        teacherMatchesByMap.set(entry.source.mapId, perDoc);
    }

    for (const doc of docs) {
        const docId = readDocId(doc);
        const docNodeIds: string[] = [];
        for (const oid of doc.knowledgeNodeIds ?? []) docNodeIds.push(oid.toHexString());
        for (const oid of doc.managedAuthoring?.selectedMindmapNodeIds ?? []) docNodeIds.push(oid.toHexString());

        const publicPlacements: TeachBankPlacement[] = [];
        for (const entry of dual.publicMaps) {
            let matchedRoot = false;
            const matchedNodes = new Set<string>();
            for (const id of docNodeIds) {
                if (id === entry.source.rootNodeId) matchedRoot = true;
                else if (entry.byId.has(id)) matchedNodes.add(id);
            }
            if (!matchedRoot && matchedNodes.size === 0) continue;
            publicPlacements.push({
                source: 'public',
                mapId: entry.source.mapId,
                mapTitle: entry.source.title,
                nodePath: matchedNodes.size > 0 ? earliestNodePath(matchedNodes, entry) : [],
            });
        }

        let primaryMapId: string | null = null;
        let primaryNodePath: string[] = [];

        if (preferred?.source === 'teacher') {
            const entry = dual.myMaps.find((m) => m.source.mapId === preferred.mapId);
            const hit = entry ? teacherMatchesByMap.get(entry.source.mapId)?.get(docId) : undefined;
            if (entry && hit && (hit.matchedRoot || hit.matchedNodes.size > 0)) {
                primaryMapId = entry.source.mapId;
                primaryNodePath = hit.matchedNodes.size > 0 ? earliestNodePath(hit.matchedNodes, entry) : [];
            }
        } else if (preferred?.source === 'public') {
            const hit = publicPlacements.find((p) => p.mapId === preferred.mapId);
            if (hit) {
                primaryMapId = hit.mapId;
                primaryNodePath = [...hit.nodePath];
            }
        }

        if (primaryMapId === null && publicPlacements.length > 0) {
            primaryMapId = publicPlacements[0].mapId;
            primaryNodePath = [...publicPlacements[0].nodePath];
        }

        if (primaryMapId === null) {
            for (const entry of dual.myMaps) {
                const hit = teacherMatchesByMap.get(entry.source.mapId)?.get(docId);
                if (!hit || (!hit.matchedRoot && hit.matchedNodes.size === 0)) continue;
                primaryMapId = entry.source.mapId;
                primaryNodePath = hit.matchedNodes.size > 0 ? earliestNodePath(hit.matchedNodes, entry) : [];
                break;
            }
        }

        placements.set(docId, {
            mapId: primaryMapId,
            nodePath: primaryNodePath,
            publicPlacements,
        });
    }

    return placements;
}

function kindFilter(type: TeachType, selected: ProblemKind | 'all'): Filter<ProblemDoc> {
    const allowed = selected === 'all' ? TEACH_ALLOWED_KINDS[type] : [selected];
    const clauses: Filter<ProblemDoc>[] = [];
    const concrete = allowed.filter((kind) => kind !== 'programming');
    if (allowed.includes('programming')) {
        clauses.push({ problemKind: 'programming' }, { problemKind: { $exists: false } });
    }
    if (concrete.length === 1) clauses.push({ problemKind: concrete[0] });
    else if (concrete.length > 1) clauses.push({ problemKind: { $in: [...concrete] } });
    if (clauses.length === 1) return clauses[0];
    return { $or: clauses };
}

function baseFilter(actor: ProblemAclUser, type: TeachType, selected: ProblemKind | 'all'): Filter<ProblemDoc> {
    return {
        $and: [buildProblemContainerSelectionScope(actor), { archivedAt: { $exists: false } }, kindFilter(type, selected)],
    };
}

function textFilter(q: string): Filter<ProblemDoc> {
    const escaped = escapeRegExp(q.toLowerCase());
    const $regex = new RegExp(q.length >= 2 ? escaped : `^${escaped}`, 'i');
    const alternatives: Filter<ProblemDoc>[] = [{ pid: $regex }, { title: $regex }, { tag: q }];
    if (Number.isSafeInteger(+q)) alternatives.unshift({ docId: +q });
    else if (/^P\d+$/i.test(q) && Number.isSafeInteger(+q.substring(1))) alternatives.unshift({ docId: +q.substring(1) });
    return { $or: alternatives };
}

function withAnd(filter: Filter<ProblemDoc>, extra: Filter<ProblemDoc>): Filter<ProblemDoc> {
    const existing = Array.isArray(filter.$and) ? filter.$and : [filter];
    return { $and: [...existing, extra] };
}

function parseKind(type: TeachType, value: unknown): ProblemKind | 'all' {
    if (value === undefined || value === null || value === '' || value === 'all') return 'all';
    if (typeof value !== 'string') invalid('kind', localizedErrorText`题型筛选无效。`);
    let kind: ProblemKind;
    try {
        kind = parseProblemKind(value);
    } catch (error) {
        if (error instanceof TypeError) invalid('kind', localizedErrorText`题型筛选无效。`);
        throw error;
    }
    if (!isTeachKindAllowed(type, kind)) invalid('kind', localizedErrorText`这个类型的题目集不能筛选这种题。`);
    return kind;
}

function parseDifficulty(value: unknown): number | 'all' {
    if (value === undefined || value === null || value === '' || value === 'all') return 'all';
    if (typeof value !== 'string' || !/^(?:[0-9]|10)$/.test(value)) invalid('difficulty', localizedErrorText`难度必须是 0 到 10。`);
    return Number(value);
}

function parsePage(value: unknown): number {
    if (value === undefined || value === null || value === '') return 1;
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) invalid('page', localizedErrorText`页码必须是正整数。`);
    const page = Number(value);
    if (!Number.isSafeInteger(page) || page < 1) invalid('page', localizedErrorText`页码必须是正整数。`);
    return page;
}

function parseSource(value: unknown): BankSource {
    if (value === undefined || value === null || value === '') return 'all';
    if (typeof value !== 'string' || !(SOURCES as readonly string[]).includes(value)) invalid('source', localizedErrorText`题目来源筛选无效。`);
    return value as BankSource;
}

function parseKnowledgeSource(rawSource: unknown, rawTreeScope: unknown): TeachKnowledgeSourceTrack {
    const candidate = rawSource !== undefined && rawSource !== null && rawSource !== '' ? rawSource : rawTreeScope;
    if (candidate === undefined || candidate === null || candidate === '') return 'all';
    if (candidate === 'mine') return 'teacher';
    if (typeof candidate !== 'string' || !(KNOWLEDGE_SOURCES as readonly string[]).includes(candidate)) {
        invalid('knowledgeSource', localizedErrorText`知识导图来源筛选无效。`);
    }
    return candidate as TeachKnowledgeSourceTrack;
}

function parseIdOrAll(value: unknown, field: 'knowledgeMapId' | 'knowledgeNodeId'): string {
    if (value === undefined || value === null || value === '') return 'all';
    if (typeof value !== 'string') {
        invalid(field, field === 'knowledgeMapId' ? localizedErrorText`导图筛选无效。` : localizedErrorText`知识点筛选无效。`);
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'all') return 'all';
    return trimmed.toLowerCase();
}

function parseQueryText(value: unknown): string {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string') invalid('q', localizedErrorText`搜索词无效。`);
    return value;
}

function parseExclude(value: unknown): number[] {
    if (value === undefined || value === null || value === '') return [];
    if (typeof value !== 'string') invalid('exclude', localizedErrorText`排除的题目编号无效。`);
    const parts = value.split(',');
    if (parts.length > MAX_EXCLUDE) invalid('exclude', localizedErrorText`一次最多排除 500 道题。`);
    const ids: number[] = [];
    for (const part of parts) {
        if (!/^[1-9]\d*$/.test(part)) invalid('exclude', localizedErrorText`排除的题目编号无效。`);
        const id = Number(part);
        if (!Number.isSafeInteger(id)) invalid('exclude', localizedErrorText`排除的题目编号无效。`);
        ids.push(id);
    }
    return ids;
}

function teachType(value: unknown): TeachType {
    if (!isTeachType(value)) invalid('type', localizedErrorText`题目集类型无效。`);
    return value;
}

async function parseBankQuery(args: Record<string, unknown>): Promise<BankQuery> {
    const type = teachType(args.type);
    const rawMap = args.knowledgeMapId ?? args.mapId ?? args.course;
    const rawNode = args.knowledgeNodeId ?? args.nodeId ?? args.node;
    return {
        type,
        knowledgeSource: parseKnowledgeSource(args.knowledgeSource, args.treeScope),
        knowledgeMapId: parseIdOrAll(rawMap, 'knowledgeMapId'),
        knowledgeNodeId: parseIdOrAll(rawNode, 'knowledgeNodeId'),
        source: parseSource(args.source),
        kind: parseKind(type, args.kind),
        difficulty: parseDifficulty(args.difficulty),
        q: parseQueryText(args.q),
        exclude: parseExclude(args.exclude),
        page: parsePage(args.page),
        virtualOwnerUid: await parseAndValidateVirtualOwnerUid(args.virtualOwnerUid),
    };
}

function collectSubtreeIds(entry: ValidatedMap<PublicSource | TeacherSource>, nodeId: string): string[] {
    if (nodeId === 'all' || nodeId === entry.source.rootNodeId) {
        return [...entry.byId.keys()];
    }
    const target = entry.byId.get(nodeId);
    if (!target) invalid('knowledgeNodeId', localizedErrorText`知识点不存在。`);
    const ids: string[] = [];
    const walk = (node: SourceNode): void => {
        ids.push(node.id);
        for (const child of entry.childrenByParent.get(node.id) ?? []) walk(child);
    };
    walk(target);
    return ids;
}

function collectOrderedTeacherPointerDocIds(entry: ValidatedMap<TeacherSource>, nodeId: string): number[] {
    const ordered: number[] = [];
    const seen = new Set<number>();
    const append = (docIds: readonly number[]) => {
        for (const docId of docIds) {
            if (seen.has(docId)) continue;
            seen.add(docId);
            ordered.push(docId);
        }
    };
    const walk = (node: SourceNode): void => {
        append(node.problemDocIds);
        for (const child of entry.childrenByParent.get(node.id) ?? []) walk(child);
    };
    if (nodeId === 'all' || nodeId === entry.source.rootNodeId) {
        append(entry.source.rootProblemDocIds);
        for (const root of entry.childrenByParent.get(null) ?? []) walk(root);
        return ordered;
    }
    const target = entry.byId.get(nodeId);
    if (!target) invalid('knowledgeNodeId', localizedErrorText`知识点不存在。`);
    walk(target);
    return ordered;
}

type ResolvedKnowledgeScope =
    | { kind: 'none' }
    | { kind: 'public'; nodeOids: ObjectId[]; preferredMapId: string | null }
    | { kind: 'teacher'; pointerDocIds: number[]; preferredMapId: string | null };

function resolveKnowledgeScope(dual: DualValidatedSources, query: BankQuery): ResolvedKnowledgeScope {
    const { knowledgeSource, knowledgeMapId, knowledgeNodeId } = query;

    if (knowledgeSource === 'public') {
        if (knowledgeMapId !== 'all') {
            const found = dual.publicMaps.find((m) => m.source.mapId === knowledgeMapId);
            if (!found) invalid('knowledgeMapId', localizedErrorText`公共导图不存在。`);
            const ids = collectSubtreeIds(found, knowledgeNodeId);
            return { kind: 'public', nodeOids: ids.map((id) => new ObjectId(id)), preferredMapId: found.source.mapId };
        }
        if (knowledgeNodeId !== 'all') {
            const found = dual.publicMaps.find((m) => m.source.rootNodeId === knowledgeNodeId || m.byId.has(knowledgeNodeId));
            if (!found) invalid('knowledgeNodeId', localizedErrorText`知识点不存在。`);
            const ids = collectSubtreeIds(found, knowledgeNodeId);
            return { kind: 'public', nodeOids: ids.map((id) => new ObjectId(id)), preferredMapId: found.source.mapId };
        }
        const allIds: ObjectId[] = [];
        for (const m of dual.publicMaps) {
            for (const id of m.byId.keys()) allIds.push(new ObjectId(id));
        }
        return { kind: 'public', nodeOids: allIds, preferredMapId: null };
    }

    if (knowledgeSource === 'teacher') {
        if (knowledgeMapId !== 'all') {
            const found = dual.myMaps.find((m) => m.source.mapId === knowledgeMapId);
            if (!found) invalid('knowledgeMapId', localizedErrorText`教师导图不存在。`);
            return {
                kind: 'teacher',
                pointerDocIds: collectOrderedTeacherPointerDocIds(found, knowledgeNodeId),
                preferredMapId: found.source.mapId,
            };
        }
        if (knowledgeNodeId !== 'all') {
            const found = dual.myMaps.find((m) => m.source.rootNodeId === knowledgeNodeId || m.byId.has(knowledgeNodeId));
            if (!found) invalid('knowledgeNodeId', localizedErrorText`知识点不存在。`);
            return {
                kind: 'teacher',
                pointerDocIds: collectOrderedTeacherPointerDocIds(found, knowledgeNodeId),
                preferredMapId: found.source.mapId,
            };
        }
        const ordered: number[] = [];
        const seen = new Set<number>();
        for (const m of dual.myMaps) {
            for (const docId of collectOrderedTeacherPointerDocIds(m, 'all')) {
                if (seen.has(docId)) continue;
                seen.add(docId);
                ordered.push(docId);
            }
        }
        return { kind: 'teacher', pointerDocIds: ordered, preferredMapId: null };
    }

    // knowledgeSource === 'all'
    if (knowledgeMapId !== 'all') {
        const pub = dual.publicMaps.find((m) => m.source.mapId === knowledgeMapId);
        if (pub) {
            const ids = collectSubtreeIds(pub, knowledgeNodeId);
            return { kind: 'public', nodeOids: ids.map((id) => new ObjectId(id)), preferredMapId: pub.source.mapId };
        }
        const mine = dual.myMaps.find((m) => m.source.mapId === knowledgeMapId);
        if (mine) {
            return {
                kind: 'teacher',
                pointerDocIds: collectOrderedTeacherPointerDocIds(mine, knowledgeNodeId),
                preferredMapId: mine.source.mapId,
            };
        }
        invalid('knowledgeMapId', localizedErrorText`导图不存在。`);
    }
    if (knowledgeNodeId !== 'all') {
        const pub = dual.publicMaps.find((m) => m.source.rootNodeId === knowledgeNodeId || m.byId.has(knowledgeNodeId));
        if (pub) {
            const ids = collectSubtreeIds(pub, knowledgeNodeId);
            return { kind: 'public', nodeOids: ids.map((id) => new ObjectId(id)), preferredMapId: pub.source.mapId };
        }
        const mine = dual.myMaps.find((m) => m.source.rootNodeId === knowledgeNodeId || m.byId.has(knowledgeNodeId));
        if (mine) {
            return {
                kind: 'teacher',
                pointerDocIds: collectOrderedTeacherPointerDocIds(mine, knowledgeNodeId),
                preferredMapId: mine.source.mapId,
            };
        }
        invalid('knowledgeNodeId', localizedErrorText`知识点不存在。`);
    }
    return { kind: 'none' };
}

function commonListFilter(actor: ProblemAclUser, query: BankQuery): Filter<ProblemDoc> {
    // Security-first: ACL scope ALWAYS precedes every business filter (including virtualOwnerUid).
    let filter = baseFilter(actor, query.type, query.kind);
    if (query.source === 'mine') filter = withAnd(filter, { owner: actor._id });
    else if (query.source === 'school') {
        filter = withAnd(filter, {
            owner: { $ne: actor._id },
            $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }],
        });
    }
    if (query.difficulty !== 'all') {
        filter = withAnd(
            filter,
            query.difficulty === 0 ? { $or: [{ difficulty: 0 }, { difficulty: { $exists: false } }] } : { difficulty: query.difficulty },
        );
    }
    if (query.q) filter = withAnd(filter, textFilter(query.q));
    if (query.exclude.length) filter = withAnd(filter, { docId: { $nin: query.exclude } });
    if (query.virtualOwnerUid !== null) filter = withAnd(filter, { owner: query.virtualOwnerUid });
    return filter;
}

function readDocId(doc: ProblemDoc): number {
    if (typeof doc.docId !== 'number' || !Number.isSafeInteger(doc.docId) || doc.docId < 1) {
        throw new TypeError('teach bank docId is invalid');
    }
    return doc.docId;
}

function readOwner(doc: ProblemDoc): number {
    if (typeof doc.owner !== 'number' || !Number.isSafeInteger(doc.owner)) throw new TypeError('teach bank owner is invalid');
    return doc.owner;
}

function readTags(doc: ProblemDoc): string[] {
    if (doc.tag === undefined) return [];
    if (!Array.isArray(doc.tag) || doc.tag.some((tag) => typeof tag !== 'string')) throw new TypeError('teach bank tag is invalid');
    return [...doc.tag];
}

function readCount(value: unknown, field: string): number {
    if (value === undefined) return 0;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    throw new TypeError(`teach bank ${field} is invalid`);
}

function readDifficulty(value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    throw new TypeError('teach bank difficulty is invalid');
}

function readText(value: unknown, field: string, fallback: string | null): string {
    if (typeof value === 'string') return value;
    if ((value === undefined || value === null || value === '') && fallback !== null) return fallback;
    throw new TypeError(`teach bank ${field} is invalid`);
}

function validProblemRef(reference: unknown): { domainId: string; pid: number } | null {
    if (!isRecord(reference)) return null;
    if (typeof reference.domainId !== 'string' || !reference.domainId) return null;
    if (typeof reference.pid !== 'number' || !Number.isSafeInteger(reference.pid) || reference.pid < 1) return null;
    return { domainId: reference.domainId, pid: reference.pid };
}

function problemDataFileNames(data: unknown): string[] {
    if (!Array.isArray(data)) return [];
    return data
        .map((item) => (isRecord(item) && typeof item.name === 'string' ? item.name : null))
        .filter((name): name is string => name !== null);
}

async function resolveReferencedConfigs(
    domainId: string,
    docs: readonly ProblemDoc[],
): Promise<Map<string, Pick<ProblemDoc, 'docId' | 'problemKind' | 'config' | 'data' | 'reference'>>> {
    const resolved = new Map<string, Pick<ProblemDoc, 'docId' | 'problemKind' | 'config' | 'data' | 'reference'>>();
    for (const doc of docs) {
        if (typeof doc.docId === 'number') resolved.set(`${domainId}:${doc.docId}`, doc);
    }
    let frontier: Array<Pick<ProblemDoc, 'problemKind' | 'config' | 'data' | 'reference'>> = [...docs];
    for (let depth = 0; depth < 4 && frontier.length; depth++) {
        const missingByDomain = new Map<string, Set<number>>();
        for (const doc of frontier) {
            const ref = validProblemRef(doc.reference);
            if (!ref) continue;
            const key = `${ref.domainId}:${ref.pid}`;
            if (resolved.has(key)) continue;
            let set = missingByDomain.get(ref.domainId);
            if (!set) {
                set = new Set<number>();
                missingByDomain.set(ref.domainId, set);
            }
            set.add(ref.pid);
        }
        if (!missingByDomain.size) break;
        const nextFrontier: Array<Pick<ProblemDoc, 'problemKind' | 'config' | 'data' | 'reference'>> = [];
        await Promise.all(
            Array.from(missingByDomain.entries()).map(async ([refDomainId, pidSet]) => {
                const loaded = await problem
                    .getMulti(refDomainId, { docId: { $in: [...pidSet] } }, ['docId', 'problemKind', 'config', 'data', 'reference'])
                    .toArray();
                for (const item of loaded) {
                    if (typeof item.docId === 'number') {
                        resolved.set(`${refDomainId}:${item.docId}`, item);
                        nextFrontier.push(item);
                    }
                }
            }),
        );
        frontier = nextFrontier;
    }
    return resolved;
}

async function judgedRawMaxOf(
    domainId: string,
    doc: ProblemDoc,
    kind: ProblemKind,
    refDocs: ReadonlyMap<string, Pick<ProblemDoc, 'docId' | 'problemKind' | 'config' | 'data' | 'reference'>>,
): Promise<number | null> {
    if (kind !== 'programming' && kind !== 'function' && kind !== 'program_fill') return null;
    try {
        let source: Pick<ProblemDoc, 'problemKind' | 'config' | 'data' | 'reference'> | undefined = doc;
        const visited = new Set<string>([`${domainId}:${readDocId(doc)}`]);
        let ref = validProblemRef(source.reference);
        while (ref) {
            const key = `${ref.domainId}:${ref.pid}`;
            if (visited.has(key)) return null;
            visited.add(key);
            source = refDocs.get(key);
            if (!source) return null;
            ref = validProblemRef(source.reference);
        }
        const rawConfig = source.config;
        const parsed =
            typeof rawConfig === 'object' && rawConfig !== null && !Array.isArray(rawConfig) && 'maxScore' in rawConfig
                ? rawConfig
                : await parseConfig((rawConfig ?? {}) as string | Record<string, any>, problemDataFileNames(source.data));
        const fact = setProblemFact({ problemKind: doc.problemKind ?? source.problemKind, config: parsed });
        if (!fact.judged) return null;
        return judgePointMaximum(fact.kind, parsed);
    } catch {
        return null;
    }
}

async function itemOf(
    domainId: string,
    doc: ProblemDoc,
    actor: ProblemAclUser,
    placements: ReadonlyMap<number, ResolvedPlacement>,
    names: ReadonlyMap<number, string>,
    virtualOwners: ReadonlyMap<number, TeachVirtualOwnerSummary>,
    publicNodeIdSet: ReadonlySet<string>,
    refDocs: ReadonlyMap<string, Pick<ProblemDoc, 'docId' | 'problemKind' | 'config' | 'data' | 'reference'>>,
): Promise<TeachBankItem> {
    const docId = readDocId(doc);
    const owner = readOwner(doc);
    const place = placements.get(docId) ?? { mapId: null, nodePath: [], publicPlacements: [] };
    const kind = effectiveProblemKind(doc);
    const virtualOwner = virtualOwners.get(owner);
    const resolvedKnowledgeNodeIds = resolveProblemKnowledgeNodeIds(doc, `problem ${docId}`);
    const hasPublishedPublicNode = resolvedKnowledgeNodeIds.some((id) => publicNodeIdSet.has(id));
    return {
        docId,
        pid: readText(doc.pid, 'pid', String(doc.docId)),
        title: readText(doc.title, 'title', null),
        kind,
        difficulty: readDifficulty(doc.difficulty),
        tags: readTags(doc),
        nSubmit: readCount(doc.nSubmit, 'nSubmit'),
        nAccept: readCount(doc.nAccept, 'nAccept'),
        hidden: doc.hidden === true,
        mine: owner === actor._id,
        schoolShared: readProblemSchoolBank(doc.schoolBank) !== null,
        hasPublishedPublicNode,
        ownerUid: owner,
        ownerName: names.get(owner) || virtualOwner?.uname || '',
        ...(virtualOwner ? { virtualOwnerUid: owner, virtualOwner } : {}),
        mapId: place.mapId,
        courseId: place.mapId,
        nodePath: [...place.nodePath],
        publicPlacements: place.publicPlacements.map((p) => ({ ...p, nodePath: [...p.nodePath] })),
        rawMax: await judgedRawMaxOf(domainId, doc, kind, refDocs),
    };
}

async function ownerNames(domainId: string, docs: readonly ProblemDoc[]): Promise<Map<number, string>> {
    const uids: number[] = [];
    const seen = new Set<number>();
    for (const doc of docs) {
        const owner = readOwner(doc);
        if (seen.has(owner)) continue;
        seen.add(owner);
        uids.push(owner);
    }
    const names = new Map<number, string>();
    if (!uids.length) return names;
    const listed = await user.getList(domainId, uids);
    for (const uid of uids) {
        const udoc = listed[uid];
        names.set(uid, udoc && udoc._id === uid && typeof udoc.uname === 'string' ? udoc.uname : '');
    }
    return names;
}

function readLimit(value: unknown, parse: (input: string | number) => number): number | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    try {
        const parsed = parse(value);
        return Number.isFinite(parsed) ? parsed : null;
    } catch (error) {
        if (error instanceof Error) return null;
        throw error;
    }
}

function limitsOf(config: unknown): { timeMs: number | null; memoryMb: number | null } {
    const parsed: unknown = parseProblemConfigObject({ config });
    if (!isRecord(parsed)) return { timeMs: null, memoryMb: null };
    return { timeMs: readLimit(parsed.time, parseTimeMS), memoryMb: readLimit(parsed.memory, parseMemoryMB) };
}

function missingProblem(docId: number): never {
    throw localizeError(new NotFoundError(docId), '{0} not found.', docId);
}

function treeQueryFilter(
    actor: ProblemAclUser,
    type: TeachType,
    index: DualTreeIndex,
    filterVirtualOwnerUid: number | null,
): Filter<ProblemDoc> {
    let base = baseFilter(actor, type, 'all');
    if (filterVirtualOwnerUid !== null) base = withAnd(base, { owner: filterVirtualOwnerUid });
    const linkedClauses: Filter<ProblemDoc>[] = [];
    if (index.publicNodeOids.length > 0) {
        linkedClauses.push(
            { knowledgeNodeIds: { $in: index.publicNodeOids } },
            { 'managedAuthoring.selectedMindmapNodeIds': { $in: index.publicNodeOids } },
        );
    }
    if (index.allTeacherPointerDocIds.length > 0) {
        linkedClauses.push({ docId: { $in: index.allTeacherPointerDocIds } });
    }
    if (!linkedClauses.length) return withAnd(base, { docId: { $in: [] } });
    return withAnd(base, linkedClauses.length === 1 ? linkedClauses[0] : { $or: linkedClauses });
}

export async function teachKnowledgeTree(
    domainId: string,
    actor: ProblemAclUser,
    args: Record<string, unknown>,
): Promise<TeachKnowledgeTree> {
    const type = teachType(args.type);
    const filterVirtualOwnerUid = await parseAndValidateVirtualOwnerUid(args.virtualOwnerUid);
    const dual = await loadDualSources(domainId, actor);
    const index = buildDualTreeIndex(dual);

    const publicOwnerUids = dual.publicMaps
        .map((m) => m.source.ownerUid)
        .filter((uid): uid is number => typeof uid === 'number' && uid > 0);
    const [docs, virtualOwners, virtualAccounts] = await Promise.all([
        problem.getMulti(domainId, treeQueryFilter(actor, type, index, filterVirtualOwnerUid), TREE_PROJECTION).toArray(),
        resolveVirtualOwnersByUids(publicOwnerUids),
        listCatalogVirtualAccounts(),
    ]);

    const pubMapCounts = new Int32Array(index.publicMaps.length);
    const pubMapSeen = new Int32Array(index.publicMaps.length);
    const pubNodeCounts = index.publicMaps.map((m) => new Int32Array(m.nodeCount));
    const pubNodeSeen = index.publicMaps.map((m) => new Int32Array(m.nodeCount));

    const myMapCounts = new Int32Array(index.myMaps.length);
    const myMapSeen = new Int32Array(index.myMaps.length);
    const myNodeCounts = index.myMaps.map((m) => new Int32Array(m.nodeCount));
    const myNodeSeen = index.myMaps.map((m) => new Int32Array(m.nodeCount));

    const seenDocIds = new Set<number>();
    let stamp = 0;

    const mark = (
        mapCounts: Int32Array,
        mapSeen: Int32Array,
        nodeCounts: Int32Array[],
        nodeSeen: Int32Array[],
        mapIndex: number,
        node: TreeNode | null,
    ): void => {
        if (mapSeen[mapIndex] !== stamp) {
            mapSeen[mapIndex] = stamp;
            mapCounts[mapIndex] += 1;
        }
        const counts = nodeCounts[mapIndex];
        const seen = nodeSeen[mapIndex];
        let current = node;
        while (current) {
            if (seen[current.preorder] === stamp) break;
            seen[current.preorder] = stamp;
            counts[current.preorder] += 1;
            current = current.parent;
        }
    };

    for (const doc of docs) {
        const docId = readDocId(doc);
        if (seenDocIds.has(docId)) continue;
        seenDocIds.add(docId);
        stamp += 1;

        for (const oid of doc.knowledgeNodeIds ?? []) {
            for (const target of index.publicNodeLookup.get(oid.toHexString()) ?? []) {
                mark(pubMapCounts, pubMapSeen, pubNodeCounts, pubNodeSeen, target.mapIndex, target.node);
            }
        }
        for (const oid of doc.managedAuthoring?.selectedMindmapNodeIds ?? []) {
            for (const target of index.publicNodeLookup.get(oid.toHexString()) ?? []) {
                mark(pubMapCounts, pubMapSeen, pubNodeCounts, pubNodeSeen, target.mapIndex, target.node);
            }
        }
        for (const target of index.teacherPointersByDoc.get(docId) ?? []) {
            mark(myMapCounts, myMapSeen, myNodeCounts, myNodeSeen, target.mapIndex, target.node);
        }
    }

    const publicMaps: TeachPublicKnowledgeMap[] = [];
    for (let mapIndex = 0; mapIndex < index.publicMaps.length; mapIndex += 1) {
        const entry = index.publicMaps[mapIndex];
        const src = entry.validated.source;
        const total = pubMapCounts[mapIndex];
        if (filterVirtualOwnerUid !== null && src.ownerUid !== filterVirtualOwnerUid && total === 0) continue;
        const virtualOwner = src.ownerUid !== null ? virtualOwners.get(src.ownerUid) : undefined;
        publicMaps.push({
            kind: 'public',
            id: src.mapId,
            mapId: src.mapId,
            rootNodeId: src.rootNodeId,
            title: src.title,
            ...(src.description ? { description: src.description } : {}),
            publicVisibility: src.publicVisibility,
            ownerUid: src.ownerUid,
            ...(virtualOwner ? { virtualOwner } : {}),
            total,
            nodes: renderTreeNodes(entry.roots, pubNodeCounts[mapIndex]),
        });
    }

    const myMaps: TeachTeacherKnowledgeMap[] = index.myMaps.map((entry, mapIndex) => {
        const src = entry.validated.source;
        return {
            kind: 'teacher',
            id: src.mapId,
            mapId: src.mapId,
            rootNodeId: src.rootNodeId,
            title: src.title,
            ...(src.description ? { description: src.description } : {}),
            domainId: src.domainId,
            ownerUid: src.ownerUid,
            sourcePublicMapId: src.sourcePublicMapId,
            sourcePublicMapSyncedAt: src.sourcePublicMapSyncedAt,
            total: myMapCounts[mapIndex],
            nodes: renderTreeNodes(entry.roots, myNodeCounts[mapIndex]),
        };
    });

    return {
        publicMaps,
        myMaps,
        virtualAccounts,
    };
}

function readTotal(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError('teach bank count is invalid');
    return value;
}

export async function teachBankPage(domainId: string, actor: ProblemAclUser, args: Record<string, unknown>): Promise<TeachBankPage> {
    const query = await parseBankQuery(args);
    const dual = await loadDualSources(domainId, actor);
    const scope = resolveKnowledgeScope(dual, query);
    const base = commonListFilter(actor, query);
    const skip = (query.page - 1) * PAGE_SIZE;

    let pageDocs: ProblemDoc[];
    let total: number;
    let preferred: { source: 'public' | 'teacher'; mapId: string } | null = null;

    if (scope.kind === 'teacher') {
        if (scope.preferredMapId) preferred = { source: 'teacher', mapId: scope.preferredMapId };
        if (!scope.pointerDocIds.length) {
            return { items: [], page: query.page, pageCount: 1, total: 0 };
        }
        const orderIndex = new Map<number, number>();
        scope.pointerDocIds.forEach((docId, idx) => orderIndex.set(docId, idx));
        const filter = withAnd(base, { docId: { $in: scope.pointerDocIds } });
        const matchedIdDocs = await problem.getMulti(domainId, filter, ['docId']).toArray();
        const matchedDocIds = matchedIdDocs.map((doc) => readDocId(doc));
        matchedDocIds.sort(
            (left, right) =>
                (orderIndex.get(left) ?? Number.POSITIVE_INFINITY) -
                (orderIndex.get(right) ?? Number.POSITIVE_INFINITY),
        );
        total = matchedDocIds.length;
        const pageDocIds = matchedDocIds.slice(skip, skip + PAGE_SIZE);
        if (!pageDocIds.length) {
            pageDocs = [];
        } else {
            const hydrated = await problem
                .getMulti(domainId, withAnd(base, { docId: { $in: pageDocIds } }), LIST_PROJECTION)
                .toArray();
            hydrated.sort(
                (left, right) =>
                    (orderIndex.get(readDocId(left)) ?? Number.POSITIVE_INFINITY) -
                    (orderIndex.get(readDocId(right)) ?? Number.POSITIVE_INFINITY),
            );
            pageDocs = hydrated;
        }
    } else {
        let filter = base;
        if (scope.kind === 'public') {
            if (scope.preferredMapId) preferred = { source: 'public', mapId: scope.preferredMapId };
            filter = scope.nodeOids.length
                ? withAnd(base, {
                      $or: [
                          { knowledgeNodeIds: { $in: scope.nodeOids } },
                          { 'managedAuthoring.selectedMindmapNodeIds': { $in: scope.nodeOids } },
                      ],
                  })
                : withAnd(base, { docId: { $in: [] } });
        }
        const [docs, counted] = await Promise.all([
            problem.getMulti(domainId, filter, LIST_PROJECTION).sort({ docId: -1 }).skip(skip).limit(PAGE_SIZE).toArray(),
            problem.count(domainId, filter),
        ]);
        pageDocs = docs;
        total = readTotal(counted);
    }

    const placements = resolvePlacements(pageDocs, dual, preferred);
    const ownerUids = pageDocs.map((doc) => readOwner(doc));
    const [names, virtualOwners, refDocs] = await Promise.all([
        ownerNames(domainId, pageDocs),
        resolveVirtualOwnersByUids(ownerUids),
        resolveReferencedConfigs(domainId, pageDocs),
    ]);
    return {
        items: await Promise.all(
            pageDocs.map((doc) => itemOf(domainId, doc, actor, placements, names, virtualOwners, dual.publicNodeIdSet, refDocs)),
        ),
        page: query.page,
        pageCount: Math.max(1, Math.ceil(total / PAGE_SIZE)),
        total,
    };
}

export async function teachBankPreview(domainId: string, actor: ProblemAclUser, args: Record<string, unknown>): Promise<TeachBankPreview> {
    const type = teachType(args.type);
    const docIdText = args.docId;
    const docId = typeof docIdText === 'number' ? docIdText : typeof docIdText === 'string' ? Number(docIdText) : Number.NaN;
    if (typeof docIdText === 'string' && !/^[1-9]\d*$/.test(docIdText)) missingProblem(0);
    if (typeof docIdText === 'number' && (!Number.isSafeInteger(docIdText) || docIdText < 1)) missingProblem(docIdText);
    if (!Number.isSafeInteger(docId) || docId < 1) missingProblem(0);
    const doc = await problem.getMulti(domainId, withAnd(baseFilter(actor, type, 'all'), { docId }), PREVIEW_PROJECTION).limit(1).next();
    if (!doc) missingProblem(docId);
    const owner = readOwner(doc);
    const [dual, names, virtualOwners, refDocs] = await Promise.all([
        loadDualSources(domainId, actor),
        ownerNames(domainId, [doc]),
        resolveVirtualOwnersByUids([owner]),
        resolveReferencedConfigs(domainId, [doc]),
    ]);
    const placements = resolvePlacements([doc], dual, null);
    const kind = effectiveProblemKind(doc);
    return {
        item: await itemOf(domainId, doc, actor, placements, names, virtualOwners, dual.publicNodeIdSet, refDocs),
        content: readContent(doc),
        objective: objectiveOf(kind, doc.config),
        limits: limitsOf(doc.config),
    };
}
