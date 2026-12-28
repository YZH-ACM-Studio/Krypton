import { escapeRegExp } from 'lodash';
import { type Filter, ObjectId } from 'mongodb';
import {
    isRecord,
    effectiveProblemKind,
    isTeachKindAllowed,
    isTeachType,
    judgePointMaximum,
    parseProblemKind,
    PRIV,
    TEACH_ALLOWED_KINDS,
    type ProblemKind,
    type TeachType,
} from '@hydrooj/common';
import { parseMemoryMB, parseTimeMS } from '@hydrooj/utils';
import { localizeError, localizedErrorText, type LocalizedErrorText, NotFoundError, ValidationError } from '../error';
import { readProblemSchoolBank } from './teach-fields';
import { readPinnedDocIds } from './knowledge-pins';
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

const TREE_PROJECTION: (keyof ProblemDoc)[] = ['docId', 'knowledgeMapId', 'knowledgeNodeIds', 'managedAuthoring'];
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
    'virtualAttributionId',
    'schoolBank',
    'knowledgeMapId',
    'knowledgeNodeIds',
    'managedAuthoring',
    'config',
];
const PREVIEW_PROJECTION: (keyof ProblemDoc)[] = [...LIST_PROJECTION, 'content'];

type BankSource = (typeof SOURCES)[number];

export interface TeachKnowledgeNode {
    id: string;
    title: string;
    count: number;
    children: TeachKnowledgeNode[];
}

export interface TeachVirtualAttribution {
    id: string;
    name: string;
    active: boolean;
}

export interface TeachKnowledgeCourse {
    id: string;
    title: string;
    hidden: boolean;
    total: number;
    nodes: TeachKnowledgeNode[];
    virtualAttributionId?: string;
    virtualAttribution?: TeachVirtualAttribution;
}

export interface TeachKnowledgeTree {
    courses: TeachKnowledgeCourse[];
    virtualAttributions?: TeachVirtualAttribution[];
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
    ownerName: string;
    courseId: string | null;
    nodePath: string[];
    rawMax: number | null;
    virtualAttributionId?: string;
    virtualAttribution?: TeachVirtualAttribution;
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
    pinnedDocIds: number[];
}

type CourseVisibility = 'public' | 'hidden' | 'private';

interface Source {
    courseId: string;
    title: string;
    hidden: boolean;
    visibility: CourseVisibility;
    ownerUids: number[];
    virtualAttributionId?: string;
    mapId: string;
    rootNodeId: string;
    pinnedDocIds: number[];
    nodes: SourceNode[];
}

interface ValidatedSource {
    source: Source;
    byId: Map<string, SourceNode>;
}

interface TreeNode {
    id: string;
    title: string;
    preorder: number;
    parent: TreeNode | null;
    children: TreeNode[];
}

interface TreeCourse {
    source: Source;
    roots: TreeNode[];
    nodeCount: number;
}

interface GlobalNodeTarget {
    courseIndex: number;
    mapId: string;
    node: TreeNode | null;
}

interface GlobalPinTarget {
    courseIndex: number;
    node: TreeNode | null;
}

interface GlobalTreeIndex {
    courses: TreeCourse[];
    nodeLookup: Map<string, GlobalNodeTarget[]>;
    pinsByDoc: Map<number, GlobalPinTarget[]>;
    allPinnedDocIds: number[];
    mapOids: ObjectId[];
}

interface Placement {
    courseId: string | null;
    nodePath: string[];
}

interface BankQuery {
    type: TeachType;
    course: string;
    node: string;
    source: BankSource;
    kind: ProblemKind | 'all';
    difficulty: number | 'all';
    q: string;
    exclude: number[];
    page: number;
    virtualAttributionId: ObjectId | null;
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

function readSourceNode(value: unknown): SourceNode {
    if (!isRecord(value)) throw new TypeError('teach knowledge node is invalid');
    const id = hexId(value.id, 'node');
    let parentId: string | null;
    if (value.parentId === null) parentId = null;
    else parentId = hexId(value.parentId, 'parent');
    if (typeof value.title !== 'string') throw new TypeError('teach knowledge node title is invalid');
    if (typeof value.order !== 'number' || !Number.isFinite(value.order)) throw new TypeError('teach knowledge node order is invalid');
    const pinnedDocIds = readPinnedDocIds(value.pinnedDocIds, `teach knowledge node ${id} pins`);
    return { id, parentId, title: value.title, order: value.order, pinnedDocIds };
}

function readSourceVisibility(value: Record<string, unknown>, hidden: boolean): CourseVisibility {
    if (!Object.hasOwn(value, 'visibility') || value.visibility === undefined) {
        return hidden ? 'hidden' : 'public';
    }
    if (value.visibility === 'public' || value.visibility === 'hidden' || value.visibility === 'private') {
        return value.visibility;
    }
    throw new TypeError('teach knowledge source visibility is invalid');
}

function readSourceOwnerUids(value: Record<string, unknown>, visibility: CourseVisibility): number[] {
    if (!Object.hasOwn(value, 'ownerUids') || value.ownerUids === undefined) {
        if (visibility === 'private') throw new TypeError('teach knowledge source ownerUids is invalid');
        return [];
    }
    if (!Array.isArray(value.ownerUids)) throw new TypeError('teach knowledge source ownerUids is invalid');
    const owners: number[] = [];
    for (const uid of value.ownerUids) {
        if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 1) {
            throw new TypeError('teach knowledge source ownerUids is invalid');
        }
        owners.push(uid);
    }
    return owners;
}

function readSource(value: unknown): Source {
    if (!isRecord(value)) throw new TypeError('teach knowledge source is invalid');
    const courseId = hexId(value.courseId, 'course');
    const mapId = hexId(value.mapId, 'map');
    const rootNodeId = hexId(value.rootNodeId, 'root');
    if (typeof value.title !== 'string') throw new TypeError('teach knowledge source title is invalid');
    if (typeof value.hidden !== 'boolean') throw new TypeError('teach knowledge source hidden is invalid');
    const visibility = readSourceVisibility(value, value.hidden);
    const ownerUids = readSourceOwnerUids(value, visibility);
    let virtualAttributionId: string | undefined;
    if (Object.hasOwn(value, 'virtualAttributionId') && value.virtualAttributionId !== undefined && value.virtualAttributionId !== null && value.virtualAttributionId !== '') {
        virtualAttributionId = hexId(value.virtualAttributionId, 'source virtualAttributionId');
    }
    if (!Array.isArray(value.nodes)) throw new TypeError('teach knowledge source nodes are invalid');
    const nodes = value.nodes.map((node) => readSourceNode(node));
    for (const node of nodes) {
        if (node.id === rootNodeId) throw new TypeError(`teach knowledge node repeats the root node=${node.id}`);
        if (node.parentId === rootNodeId) node.parentId = null;
    }
    const pinnedDocIds = readPinnedDocIds(value.pinnedDocIds, `teach knowledge course ${courseId} pins`);
    return {
        courseId,
        title: value.title,
        hidden: value.hidden,
        visibility,
        ownerUids,
        ...(virtualAttributionId ? { virtualAttributionId } : {}),
        mapId,
        rootNodeId,
        pinnedDocIds,
        nodes,
    };
}

interface TeachVirtualAttributionService {
    getVirtualAttributionsByIds?: (
        ids: ReadonlyArray<ObjectId | string | null | undefined>,
    ) => Promise<Map<string, TeachVirtualAttribution>>;
    listVirtualAttributions?: (options?: { activeOnly?: boolean }) => Promise<TeachVirtualAttribution[]>;
}

function virtualAttributionService(): TeachVirtualAttributionService | undefined {
    return (global.Hydro?.model as { virtualAttribution?: TeachVirtualAttributionService } | undefined)?.virtualAttribution;
}

async function resolveVirtualAttributions(ids: readonly string[]): Promise<Map<string, TeachVirtualAttribution>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return new Map();
    const service = virtualAttributionService();
    if (typeof service?.getVirtualAttributionsByIds !== 'function') {
        throw new TypeError('virtualAttribution service is not registered');
    }
    const raw = await service.getVirtualAttributionsByIds(unique);
    const out = new Map<string, TeachVirtualAttribution>();
    for (const [key, value] of raw.entries()) {
        if (typeof value?.id === 'string' && typeof value?.name === 'string' && typeof value?.active === 'boolean') {
            out.set(key, { id: value.id, name: value.name, active: value.active });
        }
    }
    return out;
}

async function listTeachVirtualAttributions(): Promise<TeachVirtualAttribution[]> {
    const service = virtualAttributionService();
    if (typeof service?.listVirtualAttributions !== 'function') return [];
    const listed = await service.listVirtualAttributions();
    if (!Array.isArray(listed)) return [];
    return listed
        .filter((item) => typeof item?.id === 'string' && typeof item?.name === 'string' && typeof item?.active === 'boolean')
        .map((item) => ({ id: item.id, name: item.name, active: item.active }));
}

function parseVirtualAttributionFilter(value: unknown): ObjectId | null {
    if (value === undefined || value === null || value === '' || value === 'all') return null;
    if (typeof value !== 'string') invalid('virtualAttributionId', localizedErrorText`展示署名筛选无效。`);
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'all') return null;
    if (!/^[0-9a-fA-F]{24}$/.test(trimmed)) invalid('virtualAttributionId', localizedErrorText`展示署名筛选无效。`);
    return new ObjectId(trimmed.toLowerCase());
}

function canUseTeachSource(
    actor: ProblemAclUser,
    source: Source,
    checker: unknown,
): boolean {
    if (typeof checker === 'function') {
        const allowed: unknown = checker(actor, {
            id: source.courseId,
            title: source.title,
            order: 0,
            visibility: source.visibility,
            ownerUids: source.ownerUids,
        });
        if (typeof allowed !== 'boolean') throw new TypeError('krypton-mindmap canUseCourseNodeInTeach returned a non-boolean');
        return allowed;
    }
    if (source.visibility === 'public' || source.visibility === 'hidden') return true;
    if (source.visibility !== 'private') return false;
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || (actor._id > 0 && source.ownerUids.includes(actor._id));
}

async function loadSources(actor: ProblemAclUser): Promise<Source[]> {
    const mindmap = (global.Hydro?.model as {
        mindmap?: {
            listTeachKnowledgeSources?: unknown;
            canUseCourseNodeInTeach?: unknown;
        };
    } | undefined)?.mindmap;
    const list = mindmap?.listTeachKnowledgeSources;
    if (typeof list !== 'function') throw new TypeError(UNREGISTERED);
    const value: unknown = await list({ actor });
    if (!Array.isArray(value)) throw new TypeError('krypton-mindmap listTeachKnowledgeSources returned a non-array');
    return value
        .map((item) => readSource(item))
        .filter((source) => canUseTeachSource(actor, source, mindmap?.canUseCourseNodeInTeach));
}

function compareNodes(left: SourceNode, right: SourceNode): number {
    if (left.order !== right.order) return left.order < right.order ? -1 : 1;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
}

function validateSource(source: Source): ValidatedSource {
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
            throw new TypeError(`teach knowledge unreachable nodes map=${source.mapId}`);
        }
        let mark: number | undefined = i;
        while (mark !== undefined && state[mark] === 1) {
            state[mark] = 2;
            const parentId = nodes[mark].parentId;
            mark = parentId === null ? undefined : indexById.get(parentId);
        }
    }
    return { source, byId };
}

function addToBucket<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const bucket = map.get(key);
    if (bucket) bucket.push(value);
    else map.set(key, [value]);
}

function buildGlobalTreeIndex(validated: readonly ValidatedSource[]): GlobalTreeIndex {
    const courses: TreeCourse[] = [];
    const nodeLookup = new Map<string, GlobalNodeTarget[]>();
    const pinsByDoc = new Map<number, GlobalPinTarget[]>();
    const allPinned = new Set<number>();
    const mapIdSet = new Set<string>();

    for (let courseIndex = 0; courseIndex < validated.length; courseIndex += 1) {
        const { source } = validated[courseIndex];
        mapIdSet.add(source.mapId);
        addToBucket(nodeLookup, source.rootNodeId, { courseIndex, mapId: source.mapId, node: null });
        for (const docId of source.pinnedDocIds) {
            allPinned.add(docId);
            addToBucket(pinsByDoc, docId, { courseIndex, node: null });
        }
        const byParent = new Map<string | null, SourceNode[]>();
        for (const node of source.nodes) addToBucket(byParent, node.parentId, node);
        for (const list of byParent.values()) list.sort(compareNodes);

        let preorder = 0;
        const build = (node: SourceNode, parent: TreeNode | null): TreeNode => {
            const built: TreeNode = { id: node.id, title: node.title, preorder, parent, children: [] };
            preorder += 1;
            addToBucket(nodeLookup, node.id, { courseIndex, mapId: source.mapId, node: built });
            for (const docId of node.pinnedDocIds) {
                allPinned.add(docId);
                addToBucket(pinsByDoc, docId, { courseIndex, node: built });
            }
            const children = byParent.get(node.id);
            if (children) built.children = children.map((child) => build(child, built));
            return built;
        };
        const roots = (byParent.get(null) ?? []).map((node) => build(node, null));
        courses.push({ source, roots, nodeCount: preorder });
    }

    return {
        courses,
        nodeLookup,
        pinsByDoc,
        allPinnedDocIds: [...allPinned],
        mapOids: [...mapIdSet].map((id) => new ObjectId(id)),
    };
}

function computePreorder(entry: ValidatedSource): Map<string, number> {
    const byParent = new Map<string | null, SourceNode[]>();
    for (const node of entry.source.nodes) addToBucket(byParent, node.parentId, node);
    for (const list of byParent.values()) list.sort(compareNodes);
    const preorder = new Map<string, number>();
    const visit = (node: SourceNode): void => {
        preorder.set(node.id, preorder.size);
        for (const child of byParent.get(node.id) ?? []) visit(child);
    };
    for (const root of byParent.get(null) ?? []) visit(root);
    return preorder;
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

function hexOf(value: ObjectId | null | undefined): string | null {
    if (value == null) return null;
    return value.toHexString();
}

function resolvePlacements(docs: readonly ProblemDoc[], validated: readonly ValidatedSource[]): Map<number, Placement> {
    const placements = new Map<number, Placement>();
    if (!docs.length || !validated.length) return placements;

    const hits = docs.map((doc) => {
        const nodeIds: string[] = [];
        for (const id of doc.knowledgeNodeIds ?? []) nodeIds.push(id.toHexString());
        for (const id of doc.managedAuthoring?.selectedMindmapNodeIds ?? []) nodeIds.push(id.toHexString());
        return { docId: readDocId(doc), mapId: hexOf(doc.knowledgeMapId), nodeIds };
    });

    let unresolved = hits;
    for (const entry of validated) {
        if (!unresolved.length) break;
        const { source, byId } = entry;
        const unresolvedDocIds = new Set(unresolved.map((hit) => hit.docId));
        const pinnedNodesByDoc = new Map<number, string[]>();
        const pinnedRootDocs = new Set<number>();
        for (const pin of source.pinnedDocIds) {
            if (unresolvedDocIds.has(pin)) pinnedRootDocs.add(pin);
        }
        for (const node of source.nodes) {
            for (const pin of node.pinnedDocIds) {
                if (unresolvedDocIds.has(pin)) addToBucket(pinnedNodesByDoc, pin, node.id);
            }
        }

        let preorder: Map<string, number> | null = null;
        const nextUnresolved: typeof hits = [];
        for (const hit of unresolved) {
            let matchedRoot = pinnedRootDocs.has(hit.docId);
            const matchedNodes = new Set<string>(pinnedNodesByDoc.get(hit.docId));
            if (hit.mapId === source.mapId) {
                for (const id of hit.nodeIds) {
                    if (id === source.rootNodeId) matchedRoot = true;
                    else if (byId.has(id)) matchedNodes.add(id);
                }
            }
            if (!matchedRoot && matchedNodes.size === 0) {
                nextUnresolved.push(hit);
                continue;
            }
            if (matchedNodes.size === 0) {
                placements.set(hit.docId, { courseId: source.courseId, nodePath: [] });
                continue;
            }
            if (matchedNodes.size === 1) {
                const [onlyId] = matchedNodes;
                placements.set(hit.docId, { courseId: source.courseId, nodePath: pathOfNode(onlyId, byId) });
                continue;
            }
            preorder ??= computePreorder(entry);
            let bestId: string | null = null;
            let bestOrder = Number.POSITIVE_INFINITY;
            for (const id of matchedNodes) {
                const order = preorder.get(id) ?? Number.POSITIVE_INFINITY;
                if (order < bestOrder) {
                    bestOrder = order;
                    bestId = id;
                }
            }
            placements.set(hit.docId, { courseId: source.courseId, nodePath: bestId ? pathOfNode(bestId, byId) : [] });
        }
        unresolved = nextUnresolved;
    }

    return placements;
}

function renderTreeNodes(nodes: readonly TreeNode[], counts: Int32Array): TeachKnowledgeNode[] {
    return nodes.map((node) => ({
        id: node.id,
        title: node.title,
        count: counts[node.preorder] ?? 0,
        children: renderTreeNodes(node.children, counts),
    }));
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

function parseIdOrAll(value: unknown, field: 'course' | 'node'): string {
    if (value === undefined || value === null || value === '') return 'all';
    if (typeof value !== 'string') {
        invalid(field, field === 'course' ? localizedErrorText`课程筛选无效。` : localizedErrorText`知识点筛选无效。`);
    }
    return value;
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

function parseBankQuery(args: Record<string, unknown>): BankQuery {
    const type = teachType(args.type);
    return {
        type,
        course: parseIdOrAll(args.course, 'course'),
        node: parseIdOrAll(args.node, 'node'),
        source: parseSource(args.source),
        kind: parseKind(type, args.kind),
        difficulty: parseDifficulty(args.difficulty),
        q: parseQueryText(args.q),
        exclude: parseExclude(args.exclude),
        page: parsePage(args.page),
        virtualAttributionId: parseVirtualAttributionFilter(args.virtualAttributionId),
    };
}

function findCourse(sources: readonly ValidatedSource[], courseId: string): ValidatedSource {
    const wanted = courseId.toLowerCase();
    const found = sources.find((entry) => entry.source.courseId === wanted);
    if (!found) invalid('course', localizedErrorText`课程不存在。`);
    return found;
}

function courseScope(entry: ValidatedSource, nodeId: string): { ids: string[]; pins: number[] } {
    const { source, byId } = entry;
    if (nodeId === 'all' || nodeId.toLowerCase() === source.rootNodeId) {
        const pins = new Set<number>(source.pinnedDocIds);
        for (const node of source.nodes) {
            for (const pin of node.pinnedDocIds) pins.add(pin);
        }
        return { ids: [source.rootNodeId, ...byId.keys()], pins: [...pins] };
    }
    const target = byId.get(nodeId.toLowerCase());
    if (!target) invalid('node', localizedErrorText`知识点不存在。`);
    const childrenByParent = new Map<string, SourceNode[]>();
    for (const node of source.nodes) {
        if (node.parentId !== null) addToBucket(childrenByParent, node.parentId, node);
    }
    const ids: string[] = [];
    const pins = new Set<number>();
    const stack: SourceNode[] = [target];
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current) break;
        ids.push(current.id);
        for (const pin of current.pinnedDocIds) pins.add(pin);
        for (const child of childrenByParent.get(current.id) ?? []) stack.push(child);
    }
    return { ids, pins: [...pins] };
}

function courseMembershipFilter(entry: ValidatedSource, nodeId: string): Filter<ProblemDoc> {
    const scope = courseScope(entry, nodeId);
    const objectIds = scope.ids.map((id) => new ObjectId(id));
    const selected: Filter<ProblemDoc> = {
        knowledgeMapId: new ObjectId(entry.source.mapId),
        $or: [
            { knowledgeNodeIds: { $in: objectIds } },
            { 'managedAuthoring.selectedMindmapNodeIds': { $in: objectIds } },
        ],
    };
    return scope.pins.length ? { $or: [selected, { docId: { $in: scope.pins } }] } : selected;
}

function listFilter(actor: ProblemAclUser, query: BankQuery, course: ValidatedSource | null): Filter<ProblemDoc> {
    let filter = baseFilter(actor, query.type, query.kind);
    if (course) filter = withAnd(filter, courseMembershipFilter(course, query.node));
    if (query.source === 'mine') filter = withAnd(filter, { owner: actor._id });
    else if (query.source === 'school') {
        filter = withAnd(filter, {
            owner: { $ne: actor._id },
            $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }],
        });
    }
    if (query.difficulty !== 'all') {
        // Missing difficulty is the legacy unset value and matches difficulty 0.
        // `$in: [0, undefined]` is dropped by the Mongo driver, so test the field directly.
        filter = withAnd(
            filter,
            query.difficulty === 0 ? { $or: [{ difficulty: 0 }, { difficulty: { $exists: false } }] } : { difficulty: query.difficulty },
        );
    }
    if (query.q) filter = withAnd(filter, textFilter(query.q));
    if (query.exclude.length) filter = withAnd(filter, { docId: { $nin: query.exclude } });
    if (query.virtualAttributionId) filter = withAnd(filter, { virtualAttributionId: query.virtualAttributionId });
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

async function judgedRawMaxOf(doc: ProblemDoc, kind: ProblemKind): Promise<number | null> {
    if (kind !== 'programming' && kind !== 'function' && kind !== 'program_fill') return null;
    try {
        const parsed = typeof doc.config === 'object' && doc.config !== null && !Array.isArray(doc.config) && 'maxScore' in doc.config
            ? doc.config
            : await parseConfig((doc.config ?? {}) as string | Record<string, any>, []);
        const fact = setProblemFact({ problemKind: doc.problemKind, config: parsed });
        if (!fact.judged) return null;
        return judgePointMaximum(fact.kind, parsed);
    } catch {
        return null;
    }
}

async function itemOf(
    doc: ProblemDoc,
    actor: ProblemAclUser,
    placements: ReadonlyMap<number, Placement>,
    names: ReadonlyMap<number, string>,
    attributions: ReadonlyMap<string, TeachVirtualAttribution>,
): Promise<TeachBankItem> {
    const docId = readDocId(doc);
    const owner = readOwner(doc);
    const place = placements.get(docId) ?? { courseId: null, nodePath: [] };
    const kind = effectiveProblemKind(doc);
    const attrHex = hexOf(doc.virtualAttributionId);
    const attr = attrHex ? attributions.get(attrHex) : undefined;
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
        ownerName: names.get(owner) ?? '',
        courseId: place.courseId,
        nodePath: [...place.nodePath],
        rawMax: await judgedRawMaxOf(doc, kind),
        ...(attrHex ? { virtualAttributionId: attrHex } : {}),
        ...(attr ? { virtualAttribution: attr } : {}),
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
    index: GlobalTreeIndex,
    filterAttrId: ObjectId | null = null,
): Filter<ProblemDoc> {
    let base = baseFilter(actor, type, 'all');
    if (filterAttrId) base = withAnd(base, { virtualAttributionId: filterAttrId });
    if (index.courses.length === 0) return withAnd(base, { docId: { $in: [] } });
    const mapMatch = index.mapOids.length === 1 ? index.mapOids[0] : { $in: index.mapOids };
    const linkedClauses: Filter<ProblemDoc>[] = [
        { knowledgeMapId: mapMatch, knowledgeNodeIds: { $exists: true, $ne: [] } },
        { knowledgeMapId: mapMatch, 'managedAuthoring.selectedMindmapNodeIds': { $exists: true, $ne: [] } },
    ];
    if (index.allPinnedDocIds.length > 0) {
        linkedClauses.push({ docId: { $in: index.allPinnedDocIds } });
    }
    return withAnd(base, { $or: linkedClauses });
}

export async function teachKnowledgeTree(domainId: string, actor: ProblemAclUser, args: Record<string, unknown>): Promise<TeachKnowledgeTree> {
    const type = teachType(args.type);
    const filterAttrId = parseVirtualAttributionFilter(args.virtualAttributionId);
    // Security-first: loadSources(actor) filters course visibility BEFORE virtualAttributionId filtering (A72/X10).
    const allVisible = (await loadSources(actor)).map((source) => validateSource(source));
    const filterHex = filterAttrId?.toHexString() ?? null;
    const index = buildGlobalTreeIndex(allVisible);
    const courseAttrIds = allVisible
        .map((entry) => entry.source.virtualAttributionId)
        .filter((id): id is string => Boolean(id));
    const [docs, attributionMap, catalogAttributions] = await Promise.all([
        problem.getMulti(domainId, treeQueryFilter(actor, type, index, filterAttrId), TREE_PROJECTION).toArray(),
        resolveVirtualAttributions(courseAttrIds),
        listTeachVirtualAttributions(),
    ]);
    const courseCounts = new Int32Array(index.courses.length);
    const courseSeen = new Int32Array(index.courses.length);
    const nodeCounts = index.courses.map((course) => new Int32Array(course.nodeCount));
    const nodeSeen = index.courses.map((course) => new Int32Array(course.nodeCount));
    const seenDocIds = new Set<number>();
    let stamp = 0;

    const mark = (courseIndex: number, node: TreeNode | null): void => {
        if (courseSeen[courseIndex] !== stamp) {
            courseSeen[courseIndex] = stamp;
            courseCounts[courseIndex] += 1;
        }
        const counts = nodeCounts[courseIndex];
        const seen = nodeSeen[courseIndex];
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

        const pins = index.pinsByDoc.get(docId);
        if (pins) {
            for (const target of pins) mark(target.courseIndex, target.node);
        }

        const mapId = hexOf(doc.knowledgeMapId);
        if (mapId !== null) {
            const attached = doc.knowledgeNodeIds;
            if (attached) {
                for (const oid of attached) {
                    const targets = index.nodeLookup.get(oid.toHexString());
                    if (!targets) continue;
                    for (const target of targets) {
                        if (target.mapId === mapId) mark(target.courseIndex, target.node);
                    }
                }
            }
            const selected = doc.managedAuthoring?.selectedMindmapNodeIds;
            if (selected) {
                for (const oid of selected) {
                    const targets = index.nodeLookup.get(oid.toHexString());
                    if (!targets) continue;
                    for (const target of targets) {
                        if (target.mapId === mapId) mark(target.courseIndex, target.node);
                    }
                }
            }
        }
    }

    const visibleCourses: TeachKnowledgeCourse[] = [];
    for (let courseIndex = 0; courseIndex < index.courses.length; courseIndex += 1) {
        const course = index.courses[courseIndex];
        const attrId = course.source.virtualAttributionId;
        if (filterHex && attrId !== filterHex && courseCounts[courseIndex] === 0) continue;
        const attr = attrId ? attributionMap.get(attrId) : undefined;
        visibleCourses.push({
            id: course.source.courseId,
            title: course.source.title,
            hidden: course.source.hidden,
            total: courseCounts[courseIndex],
            nodes: renderTreeNodes(course.roots, nodeCounts[courseIndex]),
            ...(attrId ? { virtualAttributionId: attrId } : {}),
            ...(attr ? { virtualAttribution: attr } : {}),
        });
    }

    return {
        courses: visibleCourses,
        ...(catalogAttributions.length ? { virtualAttributions: catalogAttributions } : {}),
    };
}

function readTotal(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError('teach bank count is invalid');
    return value;
}

async function bankPage(
    query: BankQuery,
    total: number,
    pageDocs: ProblemDoc[],
    actor: ProblemAclUser,
    placements: ReadonlyMap<number, Placement>,
    names: ReadonlyMap<number, string>,
    attributions: ReadonlyMap<string, TeachVirtualAttribution>,
): Promise<TeachBankPage> {
    return {
        items: await Promise.all(pageDocs.map((doc) => itemOf(doc, actor, placements, names, attributions))),
        page: query.page,
        pageCount: Math.max(1, Math.ceil(total / PAGE_SIZE)),
        total,
    };
}

export async function teachBankPage(domainId: string, actor: ProblemAclUser, args: Record<string, unknown>): Promise<TeachBankPage> {
    const query = parseBankQuery(args);
    const validated = (await loadSources(actor)).map((source) => validateSource(source));
    const course = query.course === 'all' ? null : findCourse(validated, query.course);
    const filter = listFilter(actor, query, course);
    const skip = (query.page - 1) * PAGE_SIZE;
    const [docs, total] = await Promise.all([
        problem.getMulti(domainId, filter, LIST_PROJECTION).sort({ docId: -1 }).skip(skip).limit(PAGE_SIZE).toArray(),
        problem.count(domainId, filter),
    ]);
    const placements = resolvePlacements(docs, validated);
    const attrIds = docs.map((doc) => hexOf(doc.virtualAttributionId)).filter((id): id is string => id !== null);
    const [names, attributions] = await Promise.all([ownerNames(domainId, docs), resolveVirtualAttributions(attrIds)]);
    return bankPage(query, readTotal(total), docs, actor, placements, names, attributions);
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
    const attrHex = hexOf(doc.virtualAttributionId);
    const [validated, names, attributions] = await Promise.all([
        loadSources(actor).then((list) => list.map((source) => validateSource(source))),
        ownerNames(domainId, [doc]),
        resolveVirtualAttributions(attrHex ? [attrHex] : []),
    ]);
    const placements = resolvePlacements([doc], validated);
    const kind = effectiveProblemKind(doc);
    return {
        item: await itemOf(doc, actor, placements, names, attributions),
        content: readContent(doc),
        objective: objectiveOf(kind, doc.config),
        limits: limitsOf(doc.config),
    };
}
