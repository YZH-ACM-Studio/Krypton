import { Logger } from '@hydrooj/utils';
import { localizedErrorText, NotFoundError, ObjectId, PRIV, PrivilegeError, db } from 'hydrooj';
import type { LocalizedErrorText } from 'hydrooj';
import type { ClientSession } from 'mongodb';
import {
    canEditCourseSubtree,
    canSeeCourseNode,
    canSelectCourseNodeForProblem,
    courseNodeInTree,
    isCourseNodeVisibility,
    toCourseView,
    type CourseNodeView,
    type MindmapActor,
} from './course-nodes';
import { getMergedMap, mapsColl, nodesColl } from './db';
import { MindmapConflictError, MindmapRequestError } from './error';
import type { KnowledgeMapDoc, MindmapMaterializeOptions, MindmapMaterializeResult, MindmapNode, MindmapPathVersion } from './types';

export type { MindmapActor };

const logger = new Logger('krypton-mindmap.model');
const documentColl = db.collection<any>('document');
const HYDRO_PROBLEM_DOCTYPE = 10;
const ALLOWED_COLORS = new Set(['gray', 'sky', 'blue', 'green', 'amber', 'rose', 'purple']);

export interface ProblemSummary {
    domainId: string;
    docId: number;
    pid: string;
    title: string;
    hidden: boolean;
}

interface ReferencingProblemDocument {
    domainId: string;
    docId: number;
    pid?: string | number;
    title?: string;
    hidden?: boolean;
    tag?: unknown[];
    knowledgeMapId?: unknown;
    knowledgeNodeIds?: unknown[];
    managedAuthoring?: { selectedMindmapNodeIds?: unknown[] };
}

interface MutationContext {
    domainId: string;
    actor: MindmapActor;
}

export interface NodeMutationVersionUpdate {
    mapUpdatedAt?: Date;
    parentId?: ObjectId;
    parentUpdatedAt?: Date;
}

interface NodeMutationContext extends MutationContext {
    mapId: ObjectId | string;
    expectedMapUpdatedAt: Date;
    loadedMap?: KnowledgeMapDoc;
    loadedNodes?: MindmapNode[];
    onVersions?: (versions: NodeMutationVersionUpdate) => void;
}

const DOC_ID_TEXT = /^[1-9]\d*$/;
const NODE_PATCH_KEYS = ['topic', 'description', 'color', 'tags', 'problemIds'];
const REJECTED_NODE_PATCH_KEYS = ['coursePins', 'courseVisibility', 'ownerUids', 'virtualAttributionId'];

function objectId(value: ObjectId | string, field = 'nodeId'): ObjectId {
    if (value instanceof ObjectId) return value;
    if (!ObjectId.isValid(value)) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
    return new ObjectId(value);
}

function idString(value: unknown): string | null {
    if (value instanceof ObjectId) return value.toHexString();
    if (typeof value === 'string' && ObjectId.isValid(value)) return new ObjectId(value).toHexString();
    return null;
}

function sameId(left: unknown, right: unknown): boolean {
    const a = idString(left);
    const b = idString(right);
    return !!a && a === b;
}

function canonicalStrings(values: unknown, field: string, limit: number, itemLimit: number): string[] {
    if (!Array.isArray(values)) throw new MindmapRequestError(localizedErrorText`${field} 必须是数组`);
    if (values.length > limit) throw new MindmapRequestError(localizedErrorText`${field} 最多允许 ${limit} 项`);
    const result: string[] = [];
    for (const value of values) {
        if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`${field} 包含非字符串值`);
        const normalized = value.trim();
        if (!normalized) continue;
        if (normalized.length > itemLimit) throw new MindmapRequestError(localizedErrorText`${field} 单项过长`);
        if (!result.includes(normalized)) result.push(normalized);
    }
    return result;
}

function canonicalTopic(value: unknown): string {
    if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`节点名称必填`);
    const topic = value.trim();
    if (!topic) throw new MindmapRequestError(localizedErrorText`节点名称不能为空`);
    if (topic.length > 100) throw new MindmapRequestError(localizedErrorText`节点名称不能超过 100 个字符`);
    return topic;
}

function canonicalMapTitle(value: unknown): string {
    if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`导图名称必填`);
    const title = value.trim();
    if (!title) throw new MindmapRequestError(localizedErrorText`导图名称不能为空`);
    if (title.length > 100) throw new MindmapRequestError(localizedErrorText`导图名称不能超过 100 个字符`);
    return title;
}

function canonicalDescription(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`节点说明格式无效`);
    const description = value.trim();
    if (!description) return undefined;
    if (description.length > 2000) throw new MindmapRequestError(localizedErrorText`节点说明不能超过 2000 个字符`);
    return description;
}

function canonicalColor(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !ALLOWED_COLORS.has(value)) throw new MindmapRequestError(localizedErrorText`节点颜色无效`);
    return value;
}

function sortNodes(nodes: MindmapNode[]): MindmapNode[] {
    return nodes.slice().sort((left, right) => {
        const order = Number(left.order || 0) - Number(right.order || 0);
        return order || left._id.toHexString().localeCompare(right._id.toHexString());
    });
}

function asProblemSummary(doc: ReferencingProblemDocument): ProblemSummary {
    return {
        docId: doc.docId,
        domainId: doc.domainId,
        pid: String(doc.pid || doc.docId),
        title: doc.title || '(无标题)',
        hidden: doc.hidden === true,
    };
}

function referencedNodeIds(doc: ReferencingProblemDocument): string[] {
    const knowledge = doc.knowledgeNodeIds;
    const managed = doc.managedAuthoring?.selectedMindmapNodeIds;
    if (knowledge !== undefined && !Array.isArray(knowledge)) {
        throw new Error(`mindmap reference field malformed domain=${doc.domainId} docId=${doc.docId} field=knowledgeNodeIds`);
    }
    if (managed !== undefined && !Array.isArray(managed)) {
        throw new Error(`mindmap reference field malformed domain=${doc.domainId} docId=${doc.docId} field=managedAuthoring.selectedMindmapNodeIds`);
    }
    const ids: string[] = [];
    for (const value of [...(knowledge || []), ...(managed || [])]) {
        const id = idString(value);
        if (!id) throw new Error(`mindmap reference id malformed domain=${doc.domainId} docId=${doc.docId}`);
        if (!ids.includes(id)) ids.push(id);
    }
    return ids;
}

function assertProblemMap(problem: ReferencingProblemDocument, mapId: ObjectId): void {
    const actual = idString(problem.knowledgeMapId);
    if (!actual) {
        throw new Error(`mindmap problem map missing domain=${problem.domainId} docId=${problem.docId}`);
    }
    if (actual !== mapId.toHexString()) {
        throw new Error(`mindmap cross-map reference domain=${problem.domainId} docId=${problem.docId} expectedMap=${mapId} actualMap=${actual}`);
    }
}

async function findReferencingProblems(
    mapId: ObjectId,
    nodeIds: ObjectId[],
    domainId?: string,
    session?: ClientSession,
): Promise<ReferencingProblemDocument[]> {
    if (!nodeIds.length) return [];
    const filter: Record<string, unknown> = {
        docType: HYDRO_PROBLEM_DOCTYPE,
        ...(domainId ? { domainId } : {}),
        $or: [{ knowledgeNodeIds: { $in: nodeIds } }, { 'managedAuthoring.selectedMindmapNodeIds': { $in: nodeIds } }],
    };
    const cursor = session ? documentColl.find(filter, { session }) : documentColl.find(filter);
    const problems = (await cursor
        .project({
            domainId: 1,
            docId: 1,
            pid: 1,
            title: 1,
            hidden: 1,
            knowledgeMapId: 1,
            knowledgeNodeIds: 1,
            'managedAuthoring.selectedMindmapNodeIds': 1,
        })
        .toArray()) as ReferencingProblemDocument[];
    for (const problem of problems) assertProblemMap(problem, mapId);
    return problems;
}

function transactionCapable(): boolean {
    const topology = (db as any).client?.topology?.description?.type;
    return topology === 'ReplicaSetWithPrimary' || topology === 'ReplicaSetNoPrimary' || topology === 'Sharded';
}

function sessionOpt(session?: ClientSession): { session?: ClientSession } {
    return session ? { session } : {};
}

async function withMindmapTransaction<T>(work: (session?: ClientSession) => Promise<T>): Promise<T> {
    if (!transactionCapable()) return work(undefined);
    const session: ClientSession = (db as any).client.startSession();
    try {
        let value: T | undefined;
        await session.withTransaction(async () => {
            value = await work(session);
        });
        return value as T;
    } finally {
        await session.endSession();
    }
}

async function rollbackTimestamp(
    coll: typeof mapsColl | typeof nodesColl,
    filter: Record<string, unknown>,
    previousUpdatedAt: Date,
    context: string,
): Promise<void> {
    try {
        const result = await (coll as any).updateOne(filter, { $set: { updatedAt: previousUpdatedAt } });
        if (result.matchedCount !== 1) {
            logger.error('Mindmap standalone rollback matched=%d context=%s', result.matchedCount, context);
        }
    } catch (rollbackError) {
        logger.error(
            'Mindmap standalone rollback failed context=%s error=%s',
            context,
            rollbackError instanceof Error ? rollbackError.stack || rollbackError.message : String(rollbackError),
        );
    }
}

function conflict(message: LocalizedErrorText, reason: string, problems: ProblemSummary[] = []): never {
    throw new MindmapConflictError(message, { reason, problems });
}

interface MutationFailureContext {
    fromParent: string;
    toParent: string;
    fromIndex: number | '-';
    toIndex: number | '-';
    expectedUpdatedAt: string;
    expectedParentUpdatedAt: string;
}

function rethrowWithMutationContext(error: unknown, context: MutationFailureContext): never {
    if (error && typeof error === 'object') {
        Object.defineProperty(error, 'mindmapMutationContext', {
            configurable: true,
            enumerable: false,
            value: context,
        });
    }
    throw error;
}

async function staleOrMissing(mapId: ObjectId, id: ObjectId, session?: ClientSession): Promise<never> {
    const exists = await nodesColl.findOne({ _id: id }, { projection: { _id: 1, mapId: 1 }, ...sessionOpt(session) });
    if (!exists) conflict(localizedErrorText`导图节点不存在，请刷新后重试`, 'node-missing');
    if (!sameId(exists.mapId, mapId)) conflict(localizedErrorText`节点属于另一张导图，请刷新后重试`, 'cross-map-node');
    conflict(localizedErrorText`导图已被其他操作修改，请刷新后重试`, 'stale-version');
}

async function staleOrMissingMap(id: ObjectId, session?: ClientSession): Promise<never> {
    const exists = await mapsColl.findOne({ _id: id }, { projection: { _id: 1 }, ...sessionOpt(session) });
    if (!exists) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    conflict(localizedErrorText`导图已被其他操作修改，请刷新后重试`, 'stale-map-version');
}

function nextVersion(previous: Date): Date {
    if (!(previous instanceof Date) || Number.isNaN(previous.getTime())) throw new MindmapRequestError(localizedErrorText`节点版本无效`);
    return new Date(Math.max(Date.now(), previous.getTime() + 1));
}

async function bumpTargetParent(mapId: ObjectId, parentId: ObjectId, expectedUpdatedAt: Date, session?: ClientSession): Promise<Date> {
    const now = nextVersion(expectedUpdatedAt);
    const result = session
        ? await nodesColl.updateOne({ _id: parentId, mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } }, { session })
        : await nodesColl.updateOne({ _id: parentId, mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } });
    if (result.matchedCount !== 1) await staleOrMissing(mapId, parentId, session);
    return now;
}

async function bumpMapVersion(mapId: ObjectId, expectedUpdatedAt: Date, session?: ClientSession): Promise<Date> {
    const now = nextVersion(expectedUpdatedAt);
    const result = session
        ? await mapsColl.updateOne({ _id: mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } }, { session })
        : await mapsColl.updateOne({ _id: mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } });
    if (result.matchedCount !== 1) await staleOrMissingMap(mapId, session);
    return now;
}

function indexChildren(nodes: MindmapNode[]): Map<string, string[]> {
    const children = new Map<string, string[]>();
    for (const node of nodes) {
        const parent = idString(node.parentId);
        if (!parent) continue;
        const list = children.get(parent) || [];
        list.push(node._id.toHexString());
        children.set(parent, list);
    }
    return children;
}

function descendantsOf(nodeId: string, children: Map<string, string[]>): Set<string> {
    const found = new Set<string>();
    const queue = [nodeId];
    for (const current of queue) {
        if (found.has(current)) conflict(localizedErrorText`当前导图已经存在环，拒绝继续修改`, 'existing-cycle');
        found.add(current);
        queue.push(...(children.get(current) || []));
    }
    return found;
}

/** Reference-protection union: zh-CN sort, untagged selections allowed, no root gate. Problem writes use materialize(). */
function tagsForSelection(nodeIds: string[], byId: Map<string, MindmapNode>): string[] {
    const tags: string[] = [];
    for (const selectedId of nodeIds) {
        let current: string | null = selectedId;
        const pathSeen = new Set<string>();
        const path: MindmapNode[] = [];
        while (current) {
            if (pathSeen.has(current)) throw new Error(`mindmap cycle while materializing reference node=${selectedId}`);
            pathSeen.add(current);
            const node = byId.get(current);
            if (!node) throw new Error(`mindmap referenced node missing node=${current}`);
            path.unshift(node);
            current = idString(node.parentId);
        }
        for (const node of path) {
            for (const tag of Array.isArray(node.tags) ? node.tags : []) {
                const normalized = typeof tag === 'string' ? tag.trim() : '';
                if (normalized && !tags.includes(normalized)) tags.push(normalized);
            }
        }
    }
    return tags.sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function assertReparentKeepsReferencedTags(
    mapId: ObjectId,
    movingNode: MindmapNode,
    newParentId: ObjectId,
    allNodes: MindmapNode[],
    subtree: Set<string>,
    session?: ClientSession,
): Promise<void> {
    if (sameId(movingNode.parentId, newParentId)) return;
    const subtreeIds = [...subtree].map((id) => new ObjectId(id));
    const references = await findReferencingProblems(mapId, subtreeIds, undefined, session);
    if (!references.length) return;

    const currentById = new Map(allNodes.map((node) => [node._id.toHexString(), node]));
    const movedById = new Map(currentById);
    movedById.set(movingNode._id.toHexString(), { ...movingNode, parentId: newParentId });
    const affected: ProblemSummary[] = [];
    for (const problem of references) {
        const selected = referencedNodeIds(problem);
        const before = tagsForSelection(selected, currentById);
        const after = tagsForSelection(selected, movedById);
        if (!arraysEqual(before, after)) affected.push(asProblemSummary(problem));
    }
    if (affected.length) {
        conflict(localizedErrorText`移动会改变已引用题目的继承标签，请先执行单独的标签迁移`, 'inherited-tags-change', affected);
    }
}

interface IncludedProblemDocument {
    domainId: string;
    docId: number;
    archivedAt?: Date;
}

function canonicalDocIdList(values: unknown): string[] {
    if (!Array.isArray(values)) throw new MindmapRequestError(localizedErrorText`收录题必须是数组`);
    if (values.length > 200) throw new MindmapRequestError(localizedErrorText`一个节点最多收录 200 道题`);
    const requested: string[] = [];
    for (const value of values) {
        if (typeof value !== 'string' || !DOC_ID_TEXT.test(value)) throw new MindmapRequestError(localizedErrorText`收录题必须是正整数 docId`);
        const docId = Number(value);
        if (!Number.isSafeInteger(docId)) throw new MindmapRequestError(localizedErrorText`收录题必须是正整数 docId`);
        if (!requested.includes(value)) requested.push(value);
    }
    return requested;
}

function includedDocIds(node: MindmapNode): number[] {
    if (!Array.isArray(node.problemIds)) throw new Error(`mindmap problemIds corrupt node=${node._id}`);
    const ids = new Set<number>();
    for (const raw of node.problemIds) {
        if (typeof raw !== 'string' || !DOC_ID_TEXT.test(raw)) throw new Error(`mindmap problemIds corrupt node=${node._id}`);
        const docId = Number(raw);
        if (!Number.isSafeInteger(docId)) throw new Error(`mindmap problemIds corrupt node=${node._id}`);
        ids.add(docId);
    }
    return [...ids];
}

async function loadIncludedProblems(domainId: string | undefined, docIds: number[]): Promise<Map<number, IncludedProblemDocument>> {
    if (!docIds.length) return new Map();
    const filter: Record<string, unknown> = { docType: HYDRO_PROBLEM_DOCTYPE, docId: { $in: docIds } };
    if (domainId) filter.domainId = domainId;
    const docs = (await documentColl.find(filter).project({ domainId: 1, docId: 1, archivedAt: 1 }).toArray()) as IncludedProblemDocument[];
    const byDocId = new Map<number, IncludedProblemDocument>();
    for (const doc of docs) {
        const previous = byDocId.get(doc.docId);
        if (previous && previous.domainId !== doc.domainId) {
            throw new Error(`mindmap included problem docId collision docId=${doc.docId}`);
        }
        byDocId.set(doc.docId, doc);
    }
    return byDocId;
}

/** Included problems are decimal docId strings. The problem must exist in the domain and be unarchived. */
async function canonicalIncludedProblemIds(domainId: string, values: unknown): Promise<string[]> {
    const requested = canonicalDocIdList(values);
    if (!requested.length) return [];
    const byDocId = await loadIncludedProblems(
        domainId,
        requested.map((value) => Number(value)),
    );
    const missing: string[] = [];
    const archived: string[] = [];
    const resolved: string[] = [];
    for (const input of requested) {
        const doc = byDocId.get(Number(input));
        if (!doc) {
            missing.push(input);
            continue;
        }
        if (doc.archivedAt) {
            archived.push(input);
            continue;
        }
        resolved.push(String(doc.docId));
    }
    if (missing.length || archived.length) {
        const detail = [missing.length ? `题目不存在：${missing.join('、')}` : '', archived.length ? `题目已归档：${archived.join('、')}` : '']
            .filter(Boolean)
            .join('；');
        throw new MindmapRequestError(localizedErrorText`${detail}`);
    }
    return resolved;
}

function requireAdmin(actor: MindmapActor): void {
    if (!actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
}

function isMergedRoot(map: KnowledgeMapDoc, node: { _id: ObjectId; parentId: ObjectId | null }): boolean {
    return node.parentId === null || sameId(node._id, map.rootNodeId);
}

function isCourseNode(map: KnowledgeMapDoc, node: { parentId: ObjectId | null }): boolean {
    return sameId(node.parentId, map.rootNodeId);
}

function requireSubtreeEditorInTree(
    actor: MindmapActor,
    map: KnowledgeMapDoc,
    node: MindmapNode,
    byId: ReadonlyMap<string, MindmapNode>,
): void {
    const course = courseNodeInTree(map.rootNodeId, node, byId);
    if (!course || !canEditCourseSubtree(actor, course)) throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
}

/** Resolve root branch sides without writing defaults into existing data. */
export function resolveRootBranchSides(nodes: MindmapNode[], rootId: ObjectId | string): Map<string, 'left' | 'right'> {
    const root = objectId(rootId, 'rootNodeId');
    const children = sortNodes(nodes.filter((node) => sameId(node.parentId, root)));
    const result = new Map<string, 'left' | 'right'>();
    let left = 0;
    for (const child of children) {
        if (child.layoutSide === 'left' || child.layoutSide === 'right') {
            result.set(child._id.toHexString(), child.layoutSide);
            if (child.layoutSide === 'left') left += 1;
        }
    }
    const targetLeft = Math.ceil(children.length / 2);
    for (const child of children) {
        const id = child._id.toHexString();
        if (result.has(id)) continue;
        const side = left < targetLeft ? 'left' : 'right';
        result.set(id, side);
        if (side === 'left') left += 1;
    }
    return result;
}

function defaultRootSide(nodes: MindmapNode[], rootId: ObjectId): 'left' | 'right' {
    const sides = resolveRootBranchSides(nodes, rootId);
    let left = 0;
    let right = 0;
    for (const side of sides.values()) {
        if (side === 'left') left += 1;
        else right += 1;
    }
    return left < right ? 'left' : 'right';
}

/* ─── map lifecycle ─── */

export interface KnowledgeMapUsage {
    nodes: number;
    problems: number;
    courses: number;
}

export async function listKnowledgeMaps(includeHidden = false): Promise<KnowledgeMapDoc[]> {
    void includeHidden;
    return [await getMergedMap()];
}

export async function getKnowledgeMap(id: ObjectId | string): Promise<KnowledgeMapDoc | null> {
    const map = await getMergedMap();
    const mapId = objectId(id, 'mapId');
    if (!sameId(map._id, mapId)) return null;
    return map;
}

export async function getPublicKnowledgeMap(id: ObjectId | string): Promise<KnowledgeMapDoc | null> {
    return await getKnowledgeMap(id);
}

export interface MindmapSnapshotStamp {
    mapId: string;
    mapUpdatedAtMs: number;
    nodeCount: number;
    maxNodeUpdatedAtMs: number;
    latestNodeId: string | null;
}

export interface MindmapSnapshotOptions {
    actor?: MindmapActor | null;
    includeHiddenCourses?: boolean;
    /** Internal/admin-only full snapshot bypass (e.g. batch normalization cache validated per-call with actor). */
    includePrivateCourses?: boolean;
    withStamp?: boolean;
    cachedSnapshot?: {
        config: KnowledgeMapDoc;
        nodes: MindmapNode[];
        stamp: MindmapSnapshotStamp;
    };
}

export interface MindmapMaterializeSnapshot {
    config: KnowledgeMapDoc;
    nodes: MindmapNode[];
    byId?: ReadonlyMap<string, MindmapNode>;
}

function sameSnapshotStamp(left: MindmapSnapshotStamp, right: MindmapSnapshotStamp): boolean {
    return (
        left.mapId === right.mapId &&
        left.mapUpdatedAtMs === right.mapUpdatedAtMs &&
        left.nodeCount === right.nodeCount &&
        left.maxNodeUpdatedAtMs === right.maxNodeUpdatedAtMs &&
        left.latestNodeId === right.latestNodeId
    );
}

function computeSnapshotStamp(map: KnowledgeMapDoc, nodes: readonly MindmapNode[]): MindmapSnapshotStamp {
    let maxNodeUpdatedAtMs = 0;
    let latestNodeId: string | null = null;
    for (const node of nodes) {
        const updatedAtMs = node.updatedAt instanceof Date ? node.updatedAt.getTime() : 0;
        const idHex = node._id.toHexString();
        if (
            latestNodeId === null ||
            updatedAtMs > maxNodeUpdatedAtMs ||
            (updatedAtMs === maxNodeUpdatedAtMs && idHex > latestNodeId)
        ) {
            maxNodeUpdatedAtMs = updatedAtMs;
            latestNodeId = idHex;
        }
    }
    return {
        mapId: map._id.toHexString(),
        mapUpdatedAtMs: map.updatedAt.getTime(),
        nodeCount: nodes.length,
        maxNodeUpdatedAtMs,
        latestNodeId,
    };
}

export async function getLiveMindmapStamp(): Promise<{ map: KnowledgeMapDoc; stamp: MindmapSnapshotStamp }> {
    const map = await getMergedMap();
    const [nodeCount, latestRows] = await Promise.all([
        nodesColl.countDocuments({ mapId: map._id }),
        nodesColl
            .find({ mapId: map._id })
            .sort({ updatedAt: -1, _id: -1 })
            .limit(1)
            .project<{ _id: ObjectId; updatedAt?: Date }>({ _id: 1, updatedAt: 1 })
            .toArray(),
    ]);
    const latest = latestRows[0];
    const maxNodeUpdatedAtMs = latest?.updatedAt instanceof Date ? latest.updatedAt.getTime() : 0;
    const latestNodeId = latest?._id instanceof ObjectId ? latest._id.toHexString() : latest?._id ? String(latest._id) : null;
    return {
        map,
        stamp: {
            mapId: map._id.toHexString(),
            mapUpdatedAtMs: map.updatedAt.getTime(),
            nodeCount,
            maxNodeUpdatedAtMs,
            latestNodeId,
        },
    };
}

function assertCourseNodeInvariants(map: KnowledgeMapDoc, nodes: MindmapNode[]): Map<string, CourseNodeView> {
    const courses = new Map<string, CourseNodeView>();
    for (const node of nodes) {
        if (sameId(node.parentId, map.rootNodeId)) {
            if (!isCourseNodeVisibility(node.courseVisibility)) {
                conflict(localizedErrorText`课程节点缺少公开状态`, 'course-visibility-missing');
            }
            if (
                !Array.isArray(node.ownerUids) ||
                node.ownerUids.some((uid) => typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 1)
            ) {
                conflict(localizedErrorText`课程节点缺少负责教师`, 'course-owners-invalid');
            }
            if (Object.hasOwn(node, 'virtualAttributionId') && node.virtualAttributionId !== undefined && !(node.virtualAttributionId instanceof ObjectId)) {
                conflict(localizedErrorText`课程节点展示署名无效`, 'course-attribution-invalid');
            }
            courses.set(node._id.toHexString(), {
                id: node._id.toHexString(),
                title: node.topic,
                order: node.order,
                visibility: node.courseVisibility,
                ownerUids: [...node.ownerUids],
                ...(node.virtualAttributionId ? { virtualAttributionId: node.virtualAttributionId.toHexString() } : {}),
            });
        } else if (Object.hasOwn(node, 'courseVisibility') || Object.hasOwn(node, 'ownerUids') || Object.hasOwn(node, 'virtualAttributionId')) {
            conflict(localizedErrorText`非课程节点不能包含课程属性`, 'non-course-metadata');
        }
    }
    return courses;
}

export async function getPublicKnowledgeMapSnapshot(
    id?: ObjectId | string | null,
    options: MindmapSnapshotOptions = {},
): Promise<{ config: KnowledgeMapDoc; nodes: MindmapNode[]; stamp?: MindmapSnapshotStamp; reused?: boolean } | null> {
    let map: KnowledgeMapDoc;
    const allowFullRaw = options.includeHiddenCourses === true && options.includePrivateCourses === true;
    if (options.cachedSnapshot && allowFullRaw) {
        const live = await getLiveMindmapStamp();
        map = live.map;
        if (id !== undefined && id !== null && id !== '') {
            const mapId = objectId(id, 'mapId');
            if (!sameId(map._id, mapId)) return null;
        }
        if (sameSnapshotStamp(live.stamp, options.cachedSnapshot.stamp)) {
            return {
                config: options.cachedSnapshot.config,
                nodes: options.cachedSnapshot.nodes,
                stamp: options.cachedSnapshot.stamp,
                reused: true,
            };
        }
    } else {
        map = await getMergedMap();
        if (id !== undefined && id !== null && id !== '') {
            const mapId = objectId(id, 'mapId');
            if (!sameId(map._id, mapId)) return null;
        }
    }
    const nodes = await nodesColl.find({ mapId: map._id }).sort({ parentId: 1, order: 1, _id: 1 }).toArray();
    const { children } = indexMapTree(map, nodes);
    const courses = assertCourseNodeInvariants(map, nodes);
    const stamp = options.withStamp || options.cachedSnapshot ? computeSnapshotStamp(map, nodes) : undefined;
    if (allowFullRaw) {
        return { config: map, nodes, ...(stamp ? { stamp, reused: false } : {}) };
    }
    const actor = options.actor ?? null;
    const hidden = new Set<string>();
    for (const course of courses.values()) {
        const allowed = options.includeHiddenCourses
            ? canSelectCourseNodeForProblem(actor, course, { includeHidden: true })
            : canSeeCourseNode(actor, course);
        if (allowed) continue;
        for (const descendant of descendantsOf(course.id, children)) hidden.add(descendant);
    }
    return {
        config: map,
        nodes: nodes.filter((node) => !hidden.has(node._id.toHexString())),
        ...(stamp ? { stamp, reused: false } : {}),
    };
}

export const getActorKnowledgeMapSnapshot = getPublicKnowledgeMapSnapshot;

export async function getKnowledgeMapUsage(id: ObjectId | string): Promise<KnowledgeMapUsage> {
    const map = await getMergedMap();
    const mapId = objectId(id, 'mapId');
    if (!sameId(map._id, mapId)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    const courseNodes = await nodesColl.find({ mapId: map._id, parentId: map.rootNodeId }).project({ _id: 1 }).toArray();
    const [nodeCount, problemCount, courseCount] = await Promise.all([
        nodesColl.countDocuments({ mapId: map._id }),
        documentColl.countDocuments({ docType: HYDRO_PROBLEM_DOCTYPE, knowledgeMapId: map._id }),
        courseNodes.length
            ? documentColl.countDocuments({
                  docType: 40,
                  kind: 'course',
                  knowledgeCourseNodeId: { $in: courseNodes.map((node) => node._id) },
              })
            : 0,
    ]);
    return { nodes: nodeCount, problems: problemCount, courses: courseCount };
}

export async function updateKnowledgeMap(
    input: MutationContext & {
        id: ObjectId | string;
        expectedUpdatedAt: Date;
        patch: Record<string, unknown>;
    },
): Promise<KnowledgeMapDoc> {
    const map = await getMergedMap();
    requireAdmin(input.actor);
    const mapId = objectId(input.id, 'mapId');
    if (!sameId(map._id, mapId)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    const keys = Object.keys(input.patch);
    if (!keys.length) throw new MindmapRequestError(localizedErrorText`没有可保存的导图字段`);
    if (keys.some((key) => key !== 'title' && key !== 'layoutDirection')) {
        throw new MindmapRequestError(localizedErrorText`知识图谱只能修改名称和布局方向`);
    }
    const set: Record<string, unknown> = { updatedAt: nextVersion(input.expectedUpdatedAt) };
    if (Object.hasOwn(input.patch, 'title')) set.title = canonicalMapTitle(input.patch.title);
    if (Object.hasOwn(input.patch, 'layoutDirection')) {
        if (input.patch.layoutDirection !== 'RIGHT' && input.patch.layoutDirection !== 'DOWN') {
            throw new MindmapRequestError(localizedErrorText`导图布局方向无效`);
        }
        set.layoutDirection = input.patch.layoutDirection;
    }
    const result = await mapsColl.updateOne({ _id: mapId, updatedAt: input.expectedUpdatedAt }, { $set: set });
    if (result.matchedCount !== 1) await staleOrMissingMap(mapId);
    const updated = await mapsColl.findOne({ _id: mapId });
    if (!updated) throw new Error(`mindmap disappeared after update map=${mapId}`);
    logger.info(
        'Mindmap map mutation domain=%s actor=%d map=%s operation=update fields=%o result=success',
        input.domainId,
        input.actor._id,
        String(mapId),
        keys,
    );
    return updated;
}

function indexMapTree(map: KnowledgeMapDoc, nodes: MindmapNode[]) {
    if (!nodes.length) throw new Error(`mindmap has no root map=${map._id}`);
    const mapId = map._id.toHexString();
    const byId = new Map<string, MindmapNode>();
    const roots: MindmapNode[] = [];
    for (const node of nodes) {
        if (!sameId(node.mapId, map._id)) throw new Error(`mindmap node belongs to another map map=${map._id} node=${node._id}`);
        byId.set(node._id.toHexString(), node);
        if (node.parentId === null) roots.push(node);
    }
    if (roots.length !== 1 || !sameId(roots[0]._id, map.rootNodeId)) {
        throw new Error(`mindmap root invariant failed map=${mapId} roots=${roots.map((node) => node._id).join(',')}`);
    }
    for (const node of nodes) {
        if (node.parentId !== null && !byId.has(node.parentId.toHexString())) {
            throw new Error(`mindmap parent missing map=${mapId} node=${node._id} parent=${node.parentId}`);
        }
    }
    const children = indexChildren(nodes);
    const reachable = descendantsOf(map.rootNodeId.toHexString(), children);
    if (reachable.size !== nodes.length) {
        throw new Error(`mindmap contains unreachable nodes map=${mapId} reachable=${reachable.size} total=${nodes.length}`);
    }
    return { byId, children };
}

/* ─── tree access ─── */

export async function listAllNodes(mapId: ObjectId | string, loadedMap?: KnowledgeMapDoc): Promise<MindmapNode[]> {
    const map = loadedMap ?? (await getMergedMap());
    const id = objectId(mapId, 'mapId');
    if (!sameId(map._id, id)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    return await nodesColl.find({ mapId: id }).sort({ parentId: 1, order: 1, _id: 1 }).toArray();
}

export async function getNode(mapId: ObjectId | string, id: ObjectId | string): Promise<MindmapNode | null> {
    const map = await getMergedMap();
    const scopedMapId = objectId(mapId, 'mapId');
    if (!sameId(map._id, scopedMapId)) return null;
    return await nodesColl.findOne({ _id: objectId(id), mapId: scopedMapId });
}

function normalizeMaterializeMapId(value: unknown): ObjectId {
    const normalized = value instanceof ObjectId ? value.toHexString() : typeof value === 'string' ? value.trim() : '';
    if (!normalized || !ObjectId.isValid(normalized)) throw new MindmapRequestError(localizedErrorText`${'knowledgeMapId'} 无效`);
    return new ObjectId(normalized);
}

function normalizeMaterializeNodeIds(nodeIds: unknown, required: boolean, field: 'knowledgeNodeIds' | 'mindmapNodeIds'): string[] {
    if (!Array.isArray(nodeIds)) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
    const normalized = nodeIds.map((value) => {
        if (value instanceof ObjectId) return value.toHexString();
        if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`${field} 无效`);
        const trimmed = value.trim();
        if (!trimmed || !ObjectId.isValid(trimmed)) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
        return new ObjectId(trimmed).toHexString();
    });
    if (!normalized.length) {
        if (required) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
        return [];
    }
    return [...new Set(normalized)].sort();
}

function buildMaterializePath(node: MindmapNode, byId: ReadonlyMap<string, MindmapNode>, expectedRootNodeId: ObjectId): MindmapNode[] {
    const path: MindmapNode[] = [];
    const visited = new Set<string>();
    let current: MindmapNode | undefined = node;
    while (current) {
        const id = current._id.toHexString();
        if (visited.has(id)) conflict(localizedErrorText`导图存在循环`, 'existing-cycle');
        visited.add(id);
        path.push(current);
        if (!current.parentId) break;
        current = byId.get(current.parentId.toHexString());
        if (!current) conflict(localizedErrorText`导图祖先节点已删除`, 'ancestor-missing');
    }
    path.reverse();
    if (!path[0] || !sameId(path[0]._id, expectedRootNodeId) || path[0].parentId !== null) {
        conflict(localizedErrorText`导图节点不属于该图的唯一根节点`, 'root-mismatch');
    }
    return path;
}

/**
 * Problem-write materialization: required mapId, selected nodes must belong to that
 * map and carry their own tags, paths must terminate at the map root, and tags stay
 * in first-seen insertion order. Does not apply tagsForSelection's zh-CN sort or the
 * hydrooj sole-public-map fallback.
 */
export async function materialize(
    mapIdInput: unknown,
    nodeIdsInput: unknown,
    options: MindmapMaterializeOptions & { snapshot?: MindmapMaterializeSnapshot } = {},
): Promise<MindmapMaterializeResult> {
    const field = options.field === 'mindmapNodeIds' ? 'mindmapNodeIds' : 'knowledgeNodeIds';
    const mapId = normalizeMaterializeMapId(mapIdInput);
    let map: KnowledgeMapDoc;
    let byId: ReadonlyMap<string, MindmapNode>;
    if (options.snapshot) {
        map = options.snapshot.config;
        if (!sameId(map._id, mapId)) conflict(localizedErrorText`所属导图已删除`, 'map-missing');
        byId = options.snapshot.byId ?? new Map(options.snapshot.nodes.map((node) => [node._id.toHexString(), node]));
    } else {
        map = await getMergedMap();
        if (!sameId(map._id, mapId)) conflict(localizedErrorText`所属导图已删除`, 'map-missing');
        const nodes = await nodesColl.find({ mapId: map._id }).sort({ parentId: 1, order: 1, _id: 1 }).toArray();
        byId = new Map(nodes.map((node) => [node._id.toHexString(), node]));
    }
    const nodeIds = normalizeMaterializeNodeIds(nodeIdsInput, options.required === true, field);
    if (nodeIds.length && nodeIds.some((id) => !byId.has(id))) {
        conflict(localizedErrorText`所选知识节点已删除或不属于指定导图`, 'selection-not-in-map');
    }
    if (options.requirePublicMap && map.visibility !== 'public') {
        conflict(localizedErrorText`所属导图当前不可用于题目归类`, 'map-not-public');
    }
    const tags: string[] = [];
    const keptNodeIds: string[] = [];
    const nodePaths: Array<{ id: string; label: string }> = [];
    const pathVersion = new Map<string, MindmapPathVersion>();
    for (const id of nodeIds) {
        const node = byId.get(id);
        if (!node || !Array.isArray(node.tags) || !node.tags.some((tag) => typeof tag === 'string' && tag.trim())) {
            conflict(localizedErrorText`导图节点 ${id} 已删除或不可选`, 'node-not-selectable');
        }
        const nodePath = buildMaterializePath(node, byId, map.rootNodeId);
        if (nodePath.length >= 2 && Object.hasOwn(nodePath[1], 'courseVisibility') && nodePath[1].courseVisibility !== undefined) {
            if (!isCourseNodeVisibility(nodePath[1].courseVisibility)) {
                conflict(localizedErrorText`课程节点缺少公开状态`, 'course-visibility-missing');
            }
            if (nodePath[1].courseVisibility === 'private' && options.actor !== undefined) {
                const course = toCourseView(nodePath[1]);
                if (!canSeeCourseNode(options.actor, course)) {
                    if (options.filterUnauthorizedPrivate === true) continue;
                    conflict(localizedErrorText`导图节点 ${id} 已删除或不可选`, 'node-not-selectable');
                }
            }
        }
        keptNodeIds.push(id);
        const labeled = nodePath.filter((part, index) => index !== 0 || !sameId(part._id, map.rootNodeId));
        nodePaths.push({ id, label: labeled.map((part) => part.topic).join(' / ') });
        for (const pathNode of nodePath) {
            if (options.includePathVersion) {
                if (!(pathNode.updatedAt instanceof Date) || Number.isNaN(pathNode.updatedAt.getTime())) {
                    throw new TypeError(`mindmap node ${pathNode._id.toHexString()} updatedAt must be a valid date`);
                }
                const pathNodeId = pathNode._id.toHexString();
                pathVersion.set(pathNodeId, {
                    id: pathNodeId,
                    parentId: pathNode.parentId?.toHexString() || null,
                    topic: pathNode.topic,
                    updatedAt: pathNode.updatedAt.toISOString(),
                });
            }
            for (const tag of Array.isArray(pathNode.tags) ? pathNode.tags : []) {
                const normalized = typeof tag === 'string' ? tag.trim() : '';
                if (normalized && !tags.includes(normalized)) tags.push(normalized);
            }
        }
    }
    return {
        mapId,
        mapTitle: map.title,
        nodeIds: keptNodeIds.map((id) => new ObjectId(id)),
        nodePaths,
        tags,
        ...(options.includePathVersion ? { pathVersion: [...pathVersion.values()].sort((left, right) => left.id.localeCompare(right.id)) } : {}),
    };
}

export async function getNodeReferenceCounts(
    domainId: string,
    mapIdValue: ObjectId | string,
    nodes: MindmapNode[],
    targetNodeIds?: Iterable<string | ObjectId>,
    loadedMap?: KnowledgeMapDoc,
): Promise<Record<string, number>>;
export async function getNodeReferenceCounts(mapIdValue: ObjectId | string, nodes: MindmapNode[]): Promise<Record<string, number>>;
export async function getNodeReferenceCounts(
    first: string | ObjectId,
    second: ObjectId | string | MindmapNode[],
    third?: MindmapNode[],
    fourth?: Iterable<string | ObjectId>,
    fifth?: KnowledgeMapDoc,
): Promise<Record<string, number>> {
    let domainId: string | undefined;
    let mapIdValue: ObjectId | string;
    let nodes: MindmapNode[];
    let targetNodeIds: Iterable<string | ObjectId> | undefined;
    let loadedMap: KnowledgeMapDoc | undefined;
    if (Array.isArray(second)) {
        mapIdValue = first;
        nodes = second;
    } else {
        domainId = typeof first === 'string' && first.trim() ? first.trim() : undefined;
        mapIdValue = second;
        nodes = third ?? [];
        targetNodeIds = fourth;
        loadedMap = fifth;
    }

    const map = loadedMap ?? (await getMergedMap());
    const mapId = objectId(mapIdValue, 'mapId');
    if (!sameId(map._id, mapId)) throw new Error(`mindmap reference count received another map map=${mapId}`);
    if (nodes.some((node) => !sameId(node.mapId, mapId))) throw new Error(`mindmap reference count received mixed maps map=${mapId}`);
    const byId = new Map(nodes.map((node) => [node._id.toHexString(), node]));

    let requestedIds: Set<string> | null = null;
    let queriedNodes: MindmapNode[] = nodes;
    if (targetNodeIds !== undefined) {
        requestedIds = new Set<string>();
        for (const rawId of targetNodeIds) {
            const hex = idString(rawId);
            if (!hex || !byId.has(hex)) {
                throw new Error(`mindmap reference count received unknown target node map=${mapId} node=${String(rawId)}`);
            }
            requestedIds.add(hex);
        }
        const children = indexChildren(nodes);
        const queriedIds = new Set<string>();
        for (const id of requestedIds) {
            if (queriedIds.has(id)) continue;
            for (const descendant of descendantsOf(id, children)) queriedIds.add(descendant);
        }
        queriedNodes = [...queriedIds].map((id) => byId.get(id)!);
    }

    const counts: Record<string, number> = {};
    if (requestedIds) {
        for (const id of requestedIds) counts[id] = 0;
    } else {
        for (const node of nodes) counts[node._id.toHexString()] = 0;
    }
    if (!queriedNodes.length) return counts;

    const ids = queriedNodes.map((node) => node._id);
    const references = await findReferencingProblems(mapId, ids, domainId);
    const direct = new Map<string, Set<string>>();
    const addHit = (key: string, nodeId: string) => {
        const hits = direct.get(key) ?? new Set<string>();
        hits.add(nodeId);
        direct.set(key, hits);
    };
    for (const problem of references) {
        const key = `${problem.domainId}:${problem.docId}`;
        for (const selectedId of referencedNodeIds(problem)) {
            if (!byId.has(selectedId)) {
                throw new Error(
                    `mindmap problem references a node outside its map domain=${problem.domainId} docId=${problem.docId} map=${mapId} node=${selectedId}`,
                );
            }
            addHit(key, selectedId);
        }
    }
    const pinnedIdSet = new Set<number>();
    for (const node of queriedNodes) {
        for (const docId of includedDocIds(node)) pinnedIdSet.add(docId);
    }
    const pinned = await loadIncludedProblems(domainId, [...pinnedIdSet]);
    for (const node of queriedNodes) {
        for (const docId of includedDocIds(node)) {
            const problem = pinned.get(docId);
            if (!problem) {
                if (domainId) continue;
                throw new Error(`mindmap included problem missing node=${node._id} docId=${docId}`);
            }
            addHit(`${problem.domainId}:${problem.docId}`, node._id.toHexString());
        }
    }
    for (const hits of direct.values()) {
        const affected = new Set<string>();
        for (const selectedId of hits) {
            let current: string | null = selectedId;
            const pathSeen = new Set<string>();
            while (current && byId.has(current)) {
                if (pathSeen.has(current)) throw new Error(`mindmap cycle while counting references node=${selectedId}`);
                pathSeen.add(current);
                affected.add(current);
                current = idString(byId.get(current)!.parentId);
            }
        }
        for (const id of affected) {
            if (Object.hasOwn(counts, id)) counts[id] += 1;
        }
    }
    return counts;
}

export async function createNode(
    input: NodeMutationContext & {
        parentId: ObjectId | string;
        expectedParentUpdatedAt: Date;
        topic: unknown;
        description?: unknown;
        color?: unknown;
        tags?: unknown;
        problemIds?: unknown;
    },
): Promise<MindmapNode> {
    const initialMap = input.loadedMap ?? (await getMergedMap());
    const mapId = objectId(input.mapId, 'mapId');
    if (!sameId(initialMap._id, mapId)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    const parentId = objectId(input.parentId, 'parentId');
    const topic = canonicalTopic(input.topic);
    const description = canonicalDescription(input.description);
    const color = canonicalColor(input.color);
    const tags = canonicalStrings(input.tags ?? [], 'tags', 30, 80);
    const problemIds = await canonicalIncludedProblemIds(input.domainId, input.problemIds ?? []);
    nextVersion(input.expectedMapUpdatedAt);
    nextVersion(input.expectedParentUpdatedAt);

    const { doc, mapVersion, parentVersion, siblingCount } = await withMindmapTransaction(async (session) => {
        const map = session ? await mapsColl.findOne({ _id: mapId }, { session }) : initialMap;
        if (!map) await staleOrMissingMap(mapId, session);
        const allNodes = session
            ? await nodesColl.find({ mapId }, { session }).sort({ parentId: 1, order: 1, _id: 1 }).toArray()
            : (input.loadedNodes ?? (await nodesColl.find({ mapId }).sort({ parentId: 1, order: 1, _id: 1 }).toArray()));
        const byId = new Map(allNodes.map((node) => [node._id.toHexString(), node]));
        const parent = byId.get(parentId.toHexString());
        if (!parent) {
            const crossMapParent = await nodesColl.findOne({ _id: parentId }, { projection: { mapId: 1 }, ...sessionOpt(session) });
            conflict(
                crossMapParent ? localizedErrorText`不能把节点添加到另一张导图` : localizedErrorText`父节点不存在，请刷新后重试`,
                crossMapParent ? 'cross-map-parent' : 'parent-missing',
            );
        }
        if (isMergedRoot(map, parent)) requireAdmin(input.actor);
        else requireSubtreeEditorInTree(input.actor, map, parent, byId);
        const creatingCourseNode = isMergedRoot(map, parent);
        const siblings = sortNodes(allNodes.filter((node) => sameId(node.parentId, parentId)));
        const order = Number(siblings.at(-1)?.order || 0) + 10;
        const layoutSide = creatingCourseNode ? defaultRootSide(allNodes, parentId) : undefined;

        if (!map.updatedAt || map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) {
            await staleOrMissingMap(mapId, session);
        }
        if (!parent.updatedAt || parent.updatedAt.getTime() !== input.expectedParentUpdatedAt.getTime()) {
            await staleOrMissing(mapId, parentId, session);
        }

        const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
        let nextParentVersion: Date;
        try {
            nextParentVersion = await bumpTargetParent(mapId, parentId, input.expectedParentUpdatedAt, session);
        } catch (error) {
            if (!session) {
                await rollbackTimestamp(
                    mapsColl,
                    { _id: mapId, updatedAt: nextMapVersion },
                    input.expectedMapUpdatedAt,
                    'createNode.parentBump',
                );
            }
            throw error;
        }
        const now = new Date(Math.max(Date.now(), nextParentVersion.getTime(), nextMapVersion.getTime()));
        const created: MindmapNode = {
            _id: new ObjectId(),
            mapId,
            parentId,
            topic,
            ...(description ? { description } : {}),
            ...(color ? { color } : {}),
            ...(layoutSide ? { layoutSide } : {}),
            tags,
            problemIds,
            ...(creatingCourseNode ? { courseVisibility: 'hidden' as const, ownerUids: [] } : {}),
            order,
            createdAt: now,
            updatedAt: now,
        };
        try {
            if (session) await nodesColl.insertOne(created, { session });
            else await nodesColl.insertOne(created);
        } catch (error) {
            if (!session) {
                await rollbackTimestamp(
                    nodesColl,
                    { _id: parentId, mapId, updatedAt: nextParentVersion },
                    input.expectedParentUpdatedAt,
                    'createNode.insert.parent',
                );
                await rollbackTimestamp(
                    mapsColl,
                    { _id: mapId, updatedAt: nextMapVersion },
                    input.expectedMapUpdatedAt,
                    'createNode.insert.map',
                );
            }
            throw error;
        }
        return { doc: created, mapVersion: nextMapVersion, parentVersion: nextParentVersion, siblingCount: siblings.length };
    });

    input.onVersions?.({ mapUpdatedAt: mapVersion, parentId, parentUpdatedAt: parentVersion });
    logger.info(
        'Mindmap mutation domain=%s actor=%d map=%s node=%s operation=create fromParent=- toParent=%s fromIndex=- toIndex=%d result=success',
        input.domainId,
        input.actor._id,
        mapId,
        doc._id,
        parentId,
        siblingCount,
    );
    return doc;
}

export async function updateNode(
    input: NodeMutationContext & {
        id: ObjectId | string;
        expectedUpdatedAt: Date;
        patch: Record<string, unknown>;
    },
): Promise<MindmapNode> {
    const initialMap = input.loadedMap ?? (await getMergedMap());
    const mapId = objectId(input.mapId, 'mapId');
    if (!sameId(initialMap._id, mapId)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    const id = objectId(input.id);
    const keys = Object.keys(input.patch);
    if (!keys.length) throw new MindmapRequestError(localizedErrorText`没有可保存的字段`);
    if (keys.some((key) => REJECTED_NODE_PATCH_KEYS.includes(key))) {
        throw new MindmapRequestError(localizedErrorText`课程节点的公开状态、负责教师和已废止的课程钉选不能在这里修改`);
    }
    if (keys.some((key) => !NODE_PATCH_KEYS.includes(key))) {
        throw new MindmapRequestError(localizedErrorText`请求包含不可编辑的节点字段`);
    }

    let cachedNodes: MindmapNode[] | undefined = input.loadedNodes;
    const ensureNodes = async (): Promise<MindmapNode[]> => {
        if (!cachedNodes) {
            cachedNodes = await nodesColl.find({ mapId }).sort({ parentId: 1, order: 1, _id: 1 }).toArray();
        }
        return cachedNodes;
    };

    const initialCurrent = cachedNodes ? (cachedNodes.find((entry) => sameId(entry._id, id)) ?? null) : await nodesColl.findOne({ _id: id, mapId });
    if (!initialCurrent) {
        const crossMapNode = await nodesColl.findOne({ _id: id }, { projection: { mapId: 1 } });
        conflict(
            crossMapNode ? localizedErrorText`不能编辑另一张导图的节点` : localizedErrorText`导图节点不存在，请刷新后重试`,
            crossMapNode ? 'cross-map-node' : 'node-missing',
        );
    }

    if (isMergedRoot(initialMap, initialCurrent)) {
        requireAdmin(input.actor);
        if (keys.some((key) => key !== 'topic')) throw new MindmapRequestError(localizedErrorText`总根只能修改标题`);
    } else if (isCourseNode(initialMap, initialCurrent) && keys.includes('topic')) {
        requireAdmin(input.actor);
    } else {
        const allNodes = await ensureNodes();
        const byId = new Map(allNodes.map((node) => [node._id.toHexString(), node]));
        requireSubtreeEditorInTree(input.actor, initialMap, initialCurrent, byId);
    }

    const set: Record<string, unknown> = { updatedAt: nextVersion(input.expectedUpdatedAt) };
    const unset: Record<string, ''> = {};
    if (Object.hasOwn(input.patch, 'topic')) set.topic = canonicalTopic(input.patch.topic);
    if (Object.hasOwn(input.patch, 'description')) {
        const description = canonicalDescription(input.patch.description);
        if (description) set.description = description;
        else unset.description = '';
    }
    if (Object.hasOwn(input.patch, 'color')) {
        const color = canonicalColor(input.patch.color);
        if (color) set.color = color;
        else unset.color = '';
    }
    let tagsChanged = false;
    if (Object.hasOwn(input.patch, 'tags')) {
        const tags = canonicalStrings(input.patch.tags, 'tags', 30, 80);
        const existing = canonicalStrings(initialCurrent.tags || [], 'tags', 30, 80);
        tagsChanged = !arraysEqual(tags, existing);
        set.tags = tags;
    }
    if (Object.hasOwn(input.patch, 'problemIds')) set.problemIds = await canonicalIncludedProblemIds(input.domainId, input.patch.problemIds);

    const update: Record<string, unknown> = { $set: set };
    if (Object.keys(unset).length) update.$unset = unset;

    let updated: MindmapNode;
    if (!tagsChanged) {
        const result = await nodesColl.findOneAndUpdate({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, update, {
            returnDocument: 'after',
        });
        if (!result) await staleOrMissing(mapId, id);
        updated = result;
    } else {
        nextVersion(input.expectedMapUpdatedAt);
        const { node: committedNode, mapVersion } = await withMindmapTransaction(async (session) => {
            const map = session ? await mapsColl.findOne({ _id: mapId }, { session }) : initialMap;
            if (!map) await staleOrMissingMap(mapId, session);
            const allNodes = session
                ? await nodesColl.find({ mapId }, { session }).sort({ parentId: 1, order: 1, _id: 1 }).toArray()
                : await ensureNodes();
            const current = allNodes.find((entry) => sameId(entry._id, id));
            if (!current) await staleOrMissing(mapId, id, session);
            const affectedNodeIds = [...descendantsOf(id.toHexString(), indexChildren(allNodes))].map((nodeId) => new ObjectId(nodeId));
            const refs = await findReferencingProblems(mapId, affectedNodeIds, undefined, session);
            if (refs.length) {
                conflict(localizedErrorText`该节点已被题目引用，不能直接修改标签`, 'referenced-tags-locked', refs.map(asProblemSummary));
            }
            if (!map.updatedAt || map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) {
                await staleOrMissingMap(mapId, session);
            }
            if (!current.updatedAt || current.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
                await staleOrMissing(mapId, id, session);
            }
            const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
            let result: MindmapNode | null;
            try {
                result = await nodesColl.findOneAndUpdate({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, update, {
                    returnDocument: 'after',
                    ...sessionOpt(session),
                });
                if (!result) await staleOrMissing(mapId, id, session);
            } catch (error) {
                if (!session) {
                    await rollbackTimestamp(
                        mapsColl,
                        { _id: mapId, updatedAt: nextMapVersion },
                        input.expectedMapUpdatedAt,
                        'updateNode.tags',
                    );
                }
                throw error;
            }
            return { node: result, mapVersion: nextMapVersion };
        });
        updated = committedNode;
        input.onVersions?.({ mapUpdatedAt: mapVersion });
    }

    logger.info(
        'Mindmap mutation domain=%s actor=%d map=%s node=%s operation=update fromParent=- toParent=- fromIndex=- toIndex=- fields=%o result=success',
        input.domainId,
        input.actor._id,
        mapId,
        id,
        keys,
    );
    return updated;
}

function insertionOrder(siblings: MindmapNode[], targetIndex: number): number {
    const index = Math.max(0, Math.min(targetIndex, siblings.length));
    const before = siblings[index - 1];
    const after = siblings[index];
    if (!before && !after) return 10;
    if (!before) return Number(after.order || 0) - 10;
    if (!after) return Number(before.order || 0) + 10;
    const left = Number(before.order || 0);
    const right = Number(after.order || 0);
    if (Number.isFinite(left) && Number.isFinite(right) && right > left) {
        const middle = left + (right - left) / 2;
        if (middle > left && middle < right) return middle;
    }
    conflict(localizedErrorText`同级顺序已无法继续细分，请调整到其它落点后重试`, 'order-space-exhausted');
}

export async function moveNode(
    input: NodeMutationContext & {
        id: ObjectId | string;
        newParentId: ObjectId | string;
        targetIndex: number;
        layoutSide?: 'left' | 'right';
        expectedUpdatedAt: Date;
        expectedParentUpdatedAt: Date;
    },
): Promise<MindmapNode> {
    const initialMap = input.loadedMap ?? (await getMergedMap());
    const mapId = objectId(input.mapId, 'mapId');
    if (!sameId(initialMap._id, mapId)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    const id = objectId(input.id);
    const newParentId = objectId(input.newParentId, 'newParentId');
    if (!Number.isSafeInteger(input.targetIndex) || input.targetIndex < 0) throw new MindmapRequestError(localizedErrorText`目标顺序无效`);
    nextVersion(input.expectedMapUpdatedAt);
    nextVersion(input.expectedParentUpdatedAt);
    const now = nextVersion(input.expectedUpdatedAt);

    let failureContext: MutationFailureContext | undefined;
    try {
        const { updated, mapVersion, parentVersion, fromParentId, targetIndex, layoutSide } = await withMindmapTransaction(async (session) => {
            const map = session ? await mapsColl.findOne({ _id: mapId }, { session }) : initialMap;
            if (!map) await staleOrMissingMap(mapId, session);
            const allNodes = session
                ? await nodesColl.find({ mapId }, { session }).sort({ parentId: 1, order: 1, _id: 1 }).toArray()
                : (input.loadedNodes ?? (await nodesColl.find({ mapId }).sort({ parentId: 1, order: 1, _id: 1 }).toArray()));
            const byId = new Map(allNodes.map((entry) => [entry._id.toHexString(), entry]));
            const config = map;
            const node = byId.get(id.toHexString());
            const parent = byId.get(newParentId.toHexString());
            if (!node) {
                const crossMapNode = await nodesColl.findOne({ _id: id }, { projection: { mapId: 1 }, ...sessionOpt(session) });
                conflict(
                    crossMapNode ? localizedErrorText`不能移动另一张导图的节点` : localizedErrorText`导图节点不存在，请刷新后重试`,
                    crossMapNode ? 'cross-map-node' : 'node-missing',
                );
            }
            if (!parent) {
                const crossMapParent = await nodesColl.findOne({ _id: newParentId }, { projection: { mapId: 1 }, ...sessionOpt(session) });
                conflict(
                    crossMapParent ? localizedErrorText`不能把节点移动到另一张导图` : localizedErrorText`目标父节点不存在，请刷新后重试`,
                    crossMapParent ? 'cross-map-parent' : 'parent-missing',
                );
            }
            const oldSiblings = sortNodes(allNodes.filter((entry) => sameId(entry.parentId, node.parentId)));
            const siblings = sortNodes(allNodes.filter((entry) => sameId(entry.parentId, newParentId) && !sameId(entry._id, id)));
            const resolvedTargetIndex = Math.min(input.targetIndex, siblings.length);
            failureContext = {
                fromParent: idString(node.parentId) || '-',
                toParent: newParentId.toHexString(),
                fromIndex: oldSiblings.findIndex((entry) => sameId(entry._id, id)),
                toIndex: resolvedTargetIndex,
                expectedUpdatedAt: input.expectedUpdatedAt.toISOString(),
                expectedParentUpdatedAt: input.expectedParentUpdatedAt.toISOString(),
            };

            if (config.rootNodeId && sameId(config.rootNodeId, id)) conflict(localizedErrorText`根节点不能移动`, 'root-move');
            if (sameId(id, newParentId)) conflict(localizedErrorText`节点不能成为自己的父节点`, 'self-parent');
            const movingCourseNode = isCourseNode(map, node);
            const intoCourseSlot = isMergedRoot(map, parent);
            if (movingCourseNode || intoCourseSlot) requireAdmin(input.actor);
            else {
                const source = courseNodeInTree(map.rootNodeId, node, byId);
                const destination = courseNodeInTree(map.rootNodeId, parent, byId);
                if (!source || !destination) throw new MindmapRequestError(localizedErrorText`知识图谱节点不在总根下面`);
                if (source.id !== destination.id) requireAdmin(input.actor);
                else if (!canEditCourseSubtree(input.actor, source)) throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
            }
            const subtree = descendantsOf(id.toHexString(), indexChildren(allNodes));
            if (subtree.has(newParentId.toHexString())) conflict(localizedErrorText`节点不能移动到自己的后代中`, 'descendant-parent');
            await assertReparentKeepsReferencedTags(mapId, node, newParentId, allNodes, subtree, session);

            const order = insertionOrder(siblings, resolvedTargetIndex);
            const rootChild = !!config.rootNodeId && sameId(config.rootNodeId, newParentId);
            let resolvedLayoutSide: 'left' | 'right' | undefined;
            if (!rootChild && input.layoutSide !== undefined) throw new MindmapRequestError(localizedErrorText`只有根节点的直接分支可以设置左右方向`);
            if (rootChild) {
                if (input.layoutSide && input.layoutSide !== 'left' && input.layoutSide !== 'right') {
                    throw new MindmapRequestError(localizedErrorText`根分支侧边无效`);
                }
                const currentSide = sameId(node.parentId, newParentId) ? resolveRootBranchSides(allNodes, newParentId).get(id.toHexString()) : undefined;
                resolvedLayoutSide = input.layoutSide || currentSide || defaultRootSide(allNodes, newParentId);
            }

            if (movingCourseNode && !intoCourseSlot) {
                const bound = await documentColl.findOne(
                    { docType: 40, kind: 'course', knowledgeCourseNodeId: id },
                    { projection: { _id: 1 }, ...sessionOpt(session) },
                );
                if (bound) conflict(localizedErrorText`该课程节点仍被课程绑定，不能移出总根`, 'course-node-bound');
            }

            if (!map.updatedAt || map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) {
                await staleOrMissingMap(mapId, session);
            }
            if (!parent.updatedAt || parent.updatedAt.getTime() !== input.expectedParentUpdatedAt.getTime()) {
                await staleOrMissing(mapId, newParentId, session);
            }
            if (!node.updatedAt || node.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
                await staleOrMissing(mapId, id, session);
            }

            const set: Record<string, unknown> = { parentId: newParentId, order, updatedAt: now };
            const unset: Record<string, ''> = {};
            if (resolvedLayoutSide) set.layoutSide = resolvedLayoutSide;
            else unset.layoutSide = '';
            if (intoCourseSlot && !movingCourseNode) {
                set.courseVisibility = 'hidden';
                set.ownerUids = [];
            }
            if (movingCourseNode && !intoCourseSlot) {
                unset.courseVisibility = '';
                unset.ownerUids = '';
            }
            const update: Record<string, unknown> = { $set: set };
            if (Object.keys(unset).length) update.$unset = unset;

            const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
            let nextParentVersion: Date;
            try {
                nextParentVersion = await bumpTargetParent(mapId, newParentId, input.expectedParentUpdatedAt, session);
            } catch (error) {
                if (!session) {
                    await rollbackTimestamp(
                        mapsColl,
                        { _id: mapId, updatedAt: nextMapVersion },
                        input.expectedMapUpdatedAt,
                        'moveNode.parentBump',
                    );
                }
                throw error;
            }
            let movedNode: MindmapNode | null;
            try {
                movedNode = await nodesColl.findOneAndUpdate({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, update, {
                    returnDocument: 'after',
                    ...sessionOpt(session),
                });
                if (!movedNode) await staleOrMissing(mapId, id, session);
            } catch (error) {
                if (!session) {
                    await rollbackTimestamp(
                        nodesColl,
                        { _id: newParentId, mapId, updatedAt: nextParentVersion },
                        input.expectedParentUpdatedAt,
                        'moveNode.update.parent',
                    );
                    await rollbackTimestamp(
                        mapsColl,
                        { _id: mapId, updatedAt: nextMapVersion },
                        input.expectedMapUpdatedAt,
                        'moveNode.update.map',
                    );
                }
                throw error;
            }
            return {
                updated: movedNode,
                mapVersion: nextMapVersion,
                parentVersion: nextParentVersion,
                fromParentId: node.parentId,
                targetIndex: resolvedTargetIndex,
                layoutSide: resolvedLayoutSide,
            };
        });

        input.onVersions?.({ mapUpdatedAt: mapVersion, parentId: newParentId, parentUpdatedAt: parentVersion });
        logger.info(
            'Mindmap mutation domain=%s actor=%d map=%s node=%s operation=move fromParent=%s toParent=%s fromIndex=%d toIndex=%d side=%s result=success',
            input.domainId,
            input.actor._id,
            mapId,
            id,
            fromParentId,
            newParentId,
            failureContext?.fromIndex ?? -1,
            targetIndex,
            layoutSide || '-',
        );
        return updated;
    } catch (error) {
        if (failureContext) rethrowWithMutationContext(error, failureContext);
        throw error;
    }
}

export async function deleteNode(input: NodeMutationContext & { id: ObjectId | string; expectedUpdatedAt: Date }): Promise<void> {
    const initialMap = input.loadedMap ?? (await getMergedMap());
    const mapId = objectId(input.mapId, 'mapId');
    if (!sameId(initialMap._id, mapId)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    const id = objectId(input.id);
    nextVersion(input.expectedMapUpdatedAt);
    nextVersion(input.expectedUpdatedAt);

    const { mapVersion, parentId } = await withMindmapTransaction(async (session) => {
        const map = session ? await mapsColl.findOne({ _id: mapId }, { session }) : initialMap;
        if (!map) await staleOrMissingMap(mapId, session);
        const loadedNodes = !session ? input.loadedNodes : undefined;
        const node = loadedNodes
            ? (loadedNodes.find((entry) => sameId(entry._id, id)) ?? null)
            : await nodesColl.findOne({ _id: id, mapId }, sessionOpt(session));
        const config = map;
        if (!node) {
            const crossMapNode = await nodesColl.findOne({ _id: id }, { projection: { mapId: 1 }, ...sessionOpt(session) });
            conflict(
                crossMapNode ? localizedErrorText`不能删除另一张导图的节点` : localizedErrorText`导图节点不存在，请刷新后重试`,
                crossMapNode ? 'cross-map-node' : 'node-missing',
            );
        }
        if (config.rootNodeId && sameId(config.rootNodeId, id)) conflict(localizedErrorText`根节点不能删除`, 'root-delete');
        if (isCourseNode(map, node)) requireAdmin(input.actor);
        else {
            const allNodes = loadedNodes ?? (await nodesColl.find({ mapId }, sessionOpt(session)).toArray());
            const byId = new Map(allNodes.map((entry) => [entry._id.toHexString(), entry]));
            requireSubtreeEditorInTree(input.actor, map, node, byId);
        }
        const child = await nodesColl.findOne({ mapId, parentId: id }, { projection: { _id: 1 }, ...sessionOpt(session) });
        if (child) conflict(localizedErrorText`只能删除没有子节点的叶子，请先处理其子节点`, 'node-has-children');
        if (isCourseNode(map, node)) {
            const bound = await documentColl.findOne(
                { docType: 40, kind: 'course', knowledgeCourseNodeId: id },
                { projection: { _id: 1 }, ...sessionOpt(session) },
            );
            if (bound) conflict(localizedErrorText`该课程节点仍被课程绑定，不能删除`, 'course-node-bound');
        }
        const refs = await findReferencingProblems(mapId, [id], undefined, session);
        if (refs.length) conflict(localizedErrorText`该节点仍被题目引用，不能删除`, 'node-referenced', refs.map(asProblemSummary));
        if (!map.updatedAt || map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) {
            await staleOrMissingMap(mapId, session);
        }
        if (!node.updatedAt || node.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
            await staleOrMissing(mapId, id, session);
        }
        const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
        try {
            const result = session
                ? await nodesColl.deleteOne({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, { session })
                : await nodesColl.deleteOne({ _id: id, mapId, updatedAt: input.expectedUpdatedAt });
            if (result.deletedCount !== 1) await staleOrMissing(mapId, id, session);
        } catch (error) {
            if (!session) {
                await rollbackTimestamp(
                    mapsColl,
                    { _id: mapId, updatedAt: nextMapVersion },
                    input.expectedMapUpdatedAt,
                    'deleteNode.delete',
                );
            }
            throw error;
        }
        return { mapVersion: nextMapVersion, parentId: node.parentId };
    });

    input.onVersions?.({ mapUpdatedAt: mapVersion });
    logger.info(
        'Mindmap mutation domain=%s actor=%d map=%s node=%s operation=delete fromParent=%s toParent=- fromIndex=- toIndex=- result=success',
        input.domainId,
        input.actor._id,
        mapId,
        id,
        parentId,
    );
}

/* ─── problem panels and admin search ─── */

export interface PanelProblem extends ProblemSummary {
    nSubmit: number;
    nAccept: number;
    /** Heuristic difficulty 1-6 derived from acceptance rate. */
    difficulty: number;
    sources: Array<'canonical' | 'manual'>;
}

function difficultyOf(problem: { nSubmit?: number; nAccept?: number }): number {
    if (!problem.nSubmit || problem.nSubmit < 5) return 3;
    const rate = (problem.nAccept || 0) / problem.nSubmit;
    if (rate > 0.8) return 1;
    if (rate > 0.6) return 2;
    if (rate > 0.4) return 3;
    if (rate > 0.25) return 4;
    if (rate > 0.1) return 5;
    return 6;
}

interface NodeProblemScope {
    mapId: ObjectId;
    course: CourseNodeView | null;
    nodes: MindmapNode[];
}

/** Authorize and enumerate against the same tree within this request. */
export async function loadNodeProblemScope(mapId: ObjectId, nodeId: ObjectId): Promise<NodeProblemScope> {
    const map = await getKnowledgeMap(mapId);
    if (!map) throw new NotFoundError(localizedErrorText`mindmap`, String(mapId));
    const { byId, children } = indexMapTree(map, await nodesColl.find({ mapId }).toArray());
    const id = nodeId.toHexString();
    const node = byId.get(id);
    if (!node) throw new NotFoundError(localizedErrorText`导图节点`, id);
    return {
        mapId,
        course: courseNodeInTree(map.rootNodeId, node, byId),
        nodes: [...descendantsOf(id, children)].map((key) => byId.get(key)!),
    };
}

export async function listProblemsForNode(
    domainId: string,
    { mapId, nodes }: NodeProblemScope,
    options: { includeHidden?: boolean } = {},
): Promise<PanelProblem[]> {
    const subtreeIds = nodes.map((node) => node._id);
    const subtree = new Set(subtreeIds.map((id) => id.toHexString()));
    const manualDocIds = new Set(nodes.flatMap(includedDocIds));
    const visible = options.includeHidden ? {} : { hidden: { $ne: true } };
    const orClauses: Array<Record<string, unknown>> = [
        {
            docType: HYDRO_PROBLEM_DOCTYPE,
            domainId,
            knowledgeMapId: mapId,
            ...visible,
            $or: [{ knowledgeNodeIds: { $in: subtreeIds } }, { 'managedAuthoring.selectedMindmapNodeIds': { $in: subtreeIds } }],
        },
    ];
    if (manualDocIds.size) {
        orClauses.push({
            docType: HYDRO_PROBLEM_DOCTYPE,
            domainId,
            ...visible,
            docId: { $in: [...manualDocIds] },
        });
    }
    const docs = await documentColl
        .find({ $or: orClauses })
        .project({
            domainId: 1,
            pid: 1,
            docId: 1,
            title: 1,
            hidden: 1,
            nSubmit: 1,
            nAccept: 1,
            knowledgeNodeIds: 1,
            'managedAuthoring.selectedMindmapNodeIds': 1,
        })
        .toArray();
    return docs.map((doc: any) => {
        const sources: Array<'canonical' | 'manual'> = [];
        if (referencedNodeIds(doc).some((id) => subtree.has(id))) sources.push('canonical');
        if (manualDocIds.has(doc.docId)) sources.push('manual');
        return {
            ...asProblemSummary(doc),
            nSubmit: doc.nSubmit || 0,
            nAccept: doc.nAccept || 0,
            difficulty: difficultyOf(doc),
            sources,
        };
    });
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function searchProblemsForAdmin(domainId: string, mapIdValue: ObjectId | string, query: unknown): Promise<ProblemSummary[]> {
    const map = await getMergedMap();
    const mapId = objectId(mapIdValue, 'mapId');
    if (!sameId(map._id, mapId)) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    if (typeof query !== 'string') throw new MindmapRequestError(localizedErrorText`搜索关键词无效`);
    const q = query.trim();
    if (!q) return [];
    if (q.length > 80) throw new MindmapRequestError(localizedErrorText`搜索关键词不能超过 80 个字符`);
    const regex = new RegExp(escapeRegExp(q), 'i');
    const numeric = Number(q);
    const clauses: Record<string, unknown>[] = [{ pid: regex }, { title: regex }];
    if (Number.isSafeInteger(numeric)) clauses.unshift({ docId: numeric });
    const docs = await documentColl
        .find({ domainId, docType: HYDRO_PROBLEM_DOCTYPE, $or: clauses })
        .project({ domainId: 1, docId: 1, pid: 1, title: 1, hidden: 1 })
        .limit(20)
        .toArray();
    return docs.map(asProblemSummary).sort((left, right) => left.pid.localeCompare(right.pid, 'zh-CN', { numeric: true }));
}
