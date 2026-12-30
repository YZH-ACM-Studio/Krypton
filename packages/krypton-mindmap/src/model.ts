import { Logger } from '@hydrooj/utils';
import { db, localizedErrorText, NotFoundError, ObjectId, PERM, PermissionError, PrivilegeError } from 'hydrooj';
import type { LocalizedErrorText } from 'hydrooj';
import type { ClientSession } from 'mongodb';
import {
    assertPublicMindmapVisibility,
    canEditTeacherMindmap,
    canManagePublicMindmaps,
    canReadPublicMindmap,
    canReadTeacherMindmap,
    canUseTeacherMindmaps,
    getManagePublicMindmapPriv,
    hasValidActorId,
    isPublishedPublicMindmap,
    isSystemAdmin,
} from './access';
import {
    assertMindmapSchemaMigrated,
    assertValidMindmapDoc,
    assertValidMindmapNodeDoc,
    insertMapWithRoot,
    mapsColl,
    nodesColl,
    rollbackMapCreation,
} from './db';
import { MindmapConflictError, MindmapRequestError } from './error';
import {
    canActorViewProblemDoc,
    documentColl,
    findSelectableProblemDocIds,
    HYDRO_PROBLEM_DOCTYPE,
    HYDRO_TRAINING_DOCTYPE,
    isTeacherMapBoundToManagedCourse,
    parseOptionalVirtualOwnerUid,
    recordOplog,
    requireAssignableVirtualAccountUid,
    resolveContainerSelectionScope,
} from './problem-scope';
import type {
    MindmapActor,
    MindmapDoc,
    MindmapMaterializeOptions,
    MindmapMaterializeResult,
    MindmapNodeDoc,
    MindmapPathVersion,
    PublicMindmapDoc,
    PublicMindmapProfileSummary,
    PublicMindmapVisibility,
    PublishedPublicNodeOption,
    TeacherMindmapDoc,
    TeacherNodeProblemItem,
} from './types';

export type { MindmapActor };

const logger = new Logger('krypton-mindmap.model');
const ALLOWED_COLORS = new Set(['gray', 'slate', 'sky', 'cyan', 'blue', 'green', 'emerald', 'amber', 'rose', 'purple', 'violet']);
export const MAX_TEACHER_NODE_PROBLEMS = 500;
const MAX_PUBLIC_NODE_TAGS = 30;
const MAX_TAG_LENGTH = 80;

export interface ProblemSummary {
    domainId: string;
    docId: number;
    pid: string;
    title: string;
    hidden: boolean;
    inSchoolBank?: boolean;
}

export interface PanelProblem extends ProblemSummary {
    nSubmit: number;
    nAccept: number;
    difficulty: number;
    owner?: number;
}

interface ReferencingProblemDocument {
    domainId: string;
    docId: number;
    pid?: string | number;
    title?: string;
    hidden?: boolean;
    archivedAt?: Date;
    authoringMode?: string;
    schoolBank?: { sharedAt?: Date; sharedBy?: number };
    tag?: unknown[];
    knowledgeNodeIds?: unknown[];
    managedAuthoring?: { selectedMindmapNodeIds?: unknown[] };
}

export interface MutationContext {
    domainId: string;
    actor: MindmapActor;
}

export interface NodeMutationVersionUpdate {
    mapUpdatedAt?: Date;
    parentId?: ObjectId;
    parentUpdatedAt?: Date;
}

export interface NodeMutationContext extends MutationContext {
    mapId: ObjectId | string;
    expectedMapUpdatedAt: Date;
    loadedMap?: MindmapDoc;
    loadedNodes?: MindmapNodeDoc[];
    onVersions?: (versions: NodeMutationVersionUpdate) => void;
}

const PUBLIC_NODE_PATCH_KEYS = ['topic', 'description', 'color', 'tags'];
const TEACHER_NODE_PATCH_KEYS = ['topic', 'description', 'color', 'tags', 'problemDocIds'];
const LEGACY_FORBIDDEN_NODE_KEYS = ['problemIds', 'coursePins', 'courseVisibility', 'ownerUids', 'virtualAttributionId'];
const PUBLIC_MAP_PATCH_KEYS = ['title', 'description', 'layoutDirection', 'order', 'publicVisibility', 'ownerUid'];
const TEACHER_MAP_PATCH_KEYS = ['title', 'description', 'layoutDirection', 'order'];

export function parseObjectId(value: ObjectId | string, field = 'nodeId'): ObjectId {
    if (value instanceof ObjectId) return value;
    if (typeof value !== 'string' || !ObjectId.isValid(value)) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
    return new ObjectId(value);
}

export function idString(value: unknown): string | null {
    if (value instanceof ObjectId) return value.toHexString();
    if (typeof value === 'string' && ObjectId.isValid(value)) return new ObjectId(value).toHexString();
    return null;
}

export function sameId(left: unknown, right: unknown): boolean {
    const a = idString(left);
    const b = idString(right);
    return !!a && a === b;
}

export function canonicalTags(values: unknown, field = 'tags'): string[] {
    if (!Array.isArray(values)) throw new MindmapRequestError(localizedErrorText`${field} 必须是数组`);
    if (values.length > MAX_PUBLIC_NODE_TAGS) throw new MindmapRequestError(localizedErrorText`${field} 最多允许 ${MAX_PUBLIC_NODE_TAGS} 项`);
    const result: string[] = [];
    for (const value of values) {
        if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`${field} 包含非字符串值`);
        const normalized = value.trim();
        if (!normalized) continue;
        if (normalized.length > MAX_TAG_LENGTH) throw new MindmapRequestError(localizedErrorText`${field} 单项过长`);
        if (!result.includes(normalized)) result.push(normalized);
    }
    return result;
}

export function canonicalTopic(value: unknown): string {
    if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`节点名称必填`);
    const topic = value.trim();
    if (!topic) throw new MindmapRequestError(localizedErrorText`节点名称不能为空`);
    if (topic.length > 100) throw new MindmapRequestError(localizedErrorText`节点名称不能超过 100 个字符`);
    return topic;
}

export function canonicalMapTitle(value: unknown): string {
    if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`导图名称必填`);
    const title = value.trim();
    if (!title) throw new MindmapRequestError(localizedErrorText`导图名称不能为空`);
    if (title.length > 100) throw new MindmapRequestError(localizedErrorText`导图名称不能超过 100 个字符`);
    return title;
}

export function canonicalDescription(value: unknown, fieldLabel = '说明'): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`${fieldLabel}格式无效`);
    const description = value.trim();
    if (!description) return undefined;
    if (description.length > 2000) throw new MindmapRequestError(localizedErrorText`${fieldLabel}不能超过 2000 个字符`);
    return description;
}

export function canonicalColor(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !ALLOWED_COLORS.has(value)) throw new MindmapRequestError(localizedErrorText`节点颜色无效`);
    return value;
}

export function canonicalLayoutDirection(value: unknown): 'RIGHT' | 'DOWN' {
    if (value === undefined || value === null || value === '') return 'RIGHT';
    if (value !== 'RIGHT' && value !== 'DOWN') throw new MindmapRequestError(localizedErrorText`导图布局方向无效`);
    return value;
}

export function canonicalOrder(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new MindmapRequestError(localizedErrorText`排序权重无效`);
    return value;
}

/** Ordered, deduplicated positive integer problem docIds (max 500). */
export function canonicalTeacherProblemDocIds(values: unknown): number[] {
    if (!Array.isArray(values)) throw new MindmapRequestError(localizedErrorText`题目列表必须是数组`);
    const seen = new Set<number>();
    const result: number[] = [];
    for (const raw of values) {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
            throw new MindmapRequestError(localizedErrorText`题目编号必须是正整数`);
        }
        if (seen.has(raw)) continue;
        seen.add(raw);
        result.push(raw);
        if (result.length > MAX_TEACHER_NODE_PROBLEMS) {
            throw new MindmapRequestError(localizedErrorText`单个节点最多挂载 ${MAX_TEACHER_NODE_PROBLEMS} 道题`);
        }
    }
    return result;
}

export function sortNodes(nodes: MindmapNodeDoc[]): MindmapNodeDoc[] {
    return nodes.slice().sort((left, right) => {
        const order = Number(left.order || 0) - Number(right.order || 0);
        return order || left._id.toHexString().localeCompare(right._id.toHexString());
    });
}

export function asProblemSummary(doc: ReferencingProblemDocument): ProblemSummary {
    return {
        docId: doc.docId,
        domainId: doc.domainId,
        pid: String(doc.pid || doc.docId),
        title: doc.title || '(无标题)',
        hidden: doc.hidden === true,
        inSchoolBank: Boolean(doc.schoolBank?.sharedAt),
    };
}

export function difficultyOf(problem: { nSubmit?: number; nAccept?: number }): number {
    if (!problem.nSubmit || problem.nSubmit < 5) return 3;
    const rate = (problem.nAccept || 0) / problem.nSubmit;
    if (rate > 0.8) return 1;
    if (rate > 0.6) return 2;
    if (rate > 0.4) return 3;
    if (rate > 0.25) return 4;
    if (rate > 0.1) return 5;
    return 6;
}

function redactVisibleSummaries(summaries: readonly ProblemSummary[], actor?: MindmapActor | null): ProblemSummary[] {
    if (actor && isSystemAdmin(actor)) return [...summaries];
    return summaries.filter(
        (summary) =>
            (!summary.hidden || summary.inSchoolBank === true) &&
            actor?._aclFencedPids?.has(summary.docId) !== true,
    );
}

function visibleProblemSummaries(docs: readonly ReferencingProblemDocument[], actor?: MindmapActor | null): ProblemSummary[] {
    return redactVisibleSummaries(docs.map(asProblemSummary), actor);
}

export function isProtectedPublicProblem(
    doc: Pick<ReferencingProblemDocument, 'hidden' | 'schoolBank' | 'archivedAt' | 'managedAuthoring'>,
): boolean {
    if (doc.archivedAt != null) return false;
    const managedCount = Array.isArray(doc.managedAuthoring?.selectedMindmapNodeIds)
        ? doc.managedAuthoring.selectedMindmapNodeIds.length
        : 0;
    return doc.hidden !== true || doc.schoolBank?.sharedAt != null || managedCount > 0;
}

function referencedNodeIdsOfProblem(doc: ReferencingProblemDocument): string[] {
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

/**
 * Q14#1: Public mindmap node reference protection checks ONLY unarchived
 * public (`hidden !== true`) or `schoolBank` problems. Private unshared problems
 * and teacher mindmap `problemDocIds` pointers NEVER lock the public tree.
 */
export async function findProtectedPublicNodeReferences(
    nodeIds: ObjectId[],
    domainId?: string,
    session?: ClientSession,
): Promise<ReferencingProblemDocument[]> {
    if (!nodeIds.length) return [];
    const filter: Record<string, unknown> = {
        docType: HYDRO_PROBLEM_DOCTYPE,
        archivedAt: { $exists: false },
        ...(domainId ? { domainId } : {}),
        $or: [
            {
                $and: [
                    { $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }] },
                    { knowledgeNodeIds: { $in: nodeIds } },
                ],
            },
            { 'managedAuthoring.selectedMindmapNodeIds': { $in: nodeIds } },
        ],
    };
    const cursor = session ? documentColl.find(filter, { session }) : documentColl.find(filter);
    return (await cursor
        .project({
            domainId: 1,
            docId: 1,
            pid: 1,
            title: 1,
            hidden: 1,
            archivedAt: 1,
            schoolBank: 1,
            knowledgeNodeIds: 1,
            'managedAuthoring.selectedMindmapNodeIds': 1,
        })
        .toArray()) as ReferencingProblemDocument[];
}

export function transactionCapable(): boolean {
    const topology = (db as any).client?.topology?.description?.type;
    return topology === 'ReplicaSetWithPrimary' || topology === 'ReplicaSetNoPrimary' || topology === 'Sharded';
}

export function sessionOpt(session?: ClientSession): { session?: ClientSession } {
    return session ? { session } : {};
}

export async function withMindmapTransaction<T>(work: (session?: ClientSession) => Promise<T>): Promise<T> {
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

export async function rollbackTimestamp(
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

export function conflict(message: LocalizedErrorText, reason: string, problems: ProblemSummary[] = []): never {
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

export function nextVersion(previous: Date): Date {
    if (!(previous instanceof Date) || Number.isNaN(previous.getTime())) throw new MindmapRequestError(localizedErrorText`节点版本无效`);
    return new Date(Math.max(Date.now(), previous.getTime() + 1));
}

async function staleOrMissingNode(mapId: ObjectId, id: ObjectId, session?: ClientSession): Promise<never> {
    const exists = await nodesColl.findOne({ _id: id }, { projection: { _id: 1, mapId: 1 }, ...sessionOpt(session) });
    if (!exists) conflict(localizedErrorText`导图节点不存在，请刷新后重试`, 'node-missing');
    if (!sameId(exists.mapId, mapId)) conflict(localizedErrorText`节点属于另一张导图，请刷新后重试`, 'cross-map-node');
    conflict(localizedErrorText`导图已被其他操作修改，请刷新后重试`, 'stale-version');
}

export async function staleOrMissingMap(id: ObjectId, session?: ClientSession): Promise<never> {
    const exists = await mapsColl.findOne({ _id: id }, { projection: { _id: 1 }, ...sessionOpt(session) });
    if (!exists) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    conflict(localizedErrorText`导图已被其他操作修改，请刷新后重试`, 'stale-map-version');
}

async function bumpTargetParent(mapId: ObjectId, parentId: ObjectId, expectedUpdatedAt: Date, session?: ClientSession): Promise<Date> {
    const now = nextVersion(expectedUpdatedAt);
    const result = session
        ? await nodesColl.updateOne({ _id: parentId, mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } }, { session })
        : await nodesColl.updateOne({ _id: parentId, mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } });
    if (result.matchedCount !== 1) await staleOrMissingNode(mapId, parentId, session);
    return now;
}

export async function bumpMapVersion(mapId: ObjectId, expectedUpdatedAt: Date, session?: ClientSession): Promise<Date> {
    const now = nextVersion(expectedUpdatedAt);
    const result = session
        ? await mapsColl.updateOne({ _id: mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } }, { session })
        : await mapsColl.updateOne({ _id: mapId, updatedAt: expectedUpdatedAt }, { $set: { updatedAt: now } });
    if (result.matchedCount !== 1) await staleOrMissingMap(mapId, session);
    return now;
}

export function indexChildren(nodes: MindmapNodeDoc[]): Map<string, string[]> {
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

export function descendantsOf(nodeId: string, children: Map<string, string[]>): Set<string> {
    const found = new Set<string>();
    const queue = [nodeId];
    for (const current of queue) {
        if (found.has(current)) conflict(localizedErrorText`当前导图已经存在环，拒绝继续修改`, 'existing-cycle');
        found.add(current);
        queue.push(...(children.get(current) || []));
    }
    return found;
}

export function indexMapTree(map: MindmapDoc, nodes: MindmapNodeDoc[]) {
    if (!nodes.length) throw new Error(`mindmap has no root map=${map._id}`);
    const mapId = map._id.toHexString();
    const byId = new Map<string, MindmapNodeDoc>();
    const roots: MindmapNodeDoc[] = [];
    for (const raw of nodes) {
        const node = assertValidMindmapNodeDoc(raw, map.kind);
        if (!sameId(node.mapId, map._id)) throw new Error(`mindmap node belongs to another map map=${map._id} node=${node._id}`);
        byId.set(node._id.toHexString(), node);
        if (node.parentId === null) roots.push(node);
    }
    if (roots.length !== 1 || !sameId(roots[0]._id, map.rootNodeId)) {
        throw new Error(`mindmap root invariant failed map=${mapId} roots=${roots.map((node) => node._id).join(',')}`);
    }
    for (const node of byId.values()) {
        if (node.parentId !== null && !byId.has(node.parentId.toHexString())) {
            throw new Error(`mindmap parent missing map=${mapId} node=${node._id} parent=${node.parentId}`);
        }
    }
    const children = indexChildren([...byId.values()]);
    const reachable = descendantsOf(map.rootNodeId.toHexString(), children);
    if (reachable.size !== byId.size) {
        throw new Error(`mindmap contains unreachable nodes map=${mapId} reachable=${reachable.size} total=${byId.size}`);
    }
    return { byId, children };
}

export function resolveRootBranchSides(nodes: MindmapNodeDoc[], rootId: ObjectId | string): Map<string, 'left' | 'right'> {
    const root = parseObjectId(rootId, 'rootNodeId');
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

function defaultRootSide(nodes: MindmapNodeDoc[], rootId: ObjectId): 'left' | 'right' {
    const sides = resolveRootBranchSides(nodes, rootId);
    let left = 0;
    let right = 0;
    for (const side of sides.values()) {
        if (side === 'left') left += 1;
        else right += 1;
    }
    return left < right ? 'left' : 'right';
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function tagsForSingleMapSelection(nodeIds: string[], byId: ReadonlyMap<string, MindmapNodeDoc>): string[] {
    const tags: string[] = [];
    for (const selectedId of nodeIds) {
        if (!byId.has(selectedId)) continue;
        let current: string | null = selectedId;
        const seen = new Set<string>();
        const path: MindmapNodeDoc[] = [];
        while (current) {
            if (seen.has(current)) throw new Error(`mindmap cycle while computing tags node=${selectedId}`);
            seen.add(current);
            const node = byId.get(current);
            if (!node) throw new Error(`mindmap ancestor missing node=${current}`);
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

async function assertReparentKeepsProtectedPublicTags(
    mapId: ObjectId,
    movingNode: MindmapNodeDoc,
    newParentId: ObjectId,
    allNodes: MindmapNodeDoc[],
    subtree: Set<string>,
    actor: MindmapActor,
    session?: ClientSession,
): Promise<void> {
    if (sameId(movingNode.parentId, newParentId)) return;
    const subtreeIds = [...subtree].map((id) => new ObjectId(id));
    const references = await findProtectedPublicNodeReferences(subtreeIds, undefined, session);
    if (!references.length) return;

    const currentById = new Map(allNodes.map((node) => [node._id.toHexString(), node]));
    const movedById = new Map(currentById);
    movedById.set(movingNode._id.toHexString(), { ...movingNode, parentId: newParentId });
    const affected: ReferencingProblemDocument[] = [];
    for (const problem of references) {
        const selectedInThisMap = referencedNodeIdsOfProblem(problem).filter((id) => currentById.has(id));
        const before = tagsForSingleMapSelection(selectedInThisMap, currentById);
        const after = tagsForSingleMapSelection(selectedInThisMap, movedById);
        if (!arraysEqual(before, after)) affected.push(problem);
    }
    if (affected.length) {
        conflict(
            localizedErrorText`移动会改变已公开或学校题库题目的继承标签，请先迁移相关题目后再调整结构`,
            'inherited-tags-change',
            visibleProblemSummaries(affected, actor),
        );
    }
}

function insertionOrder(siblings: MindmapNodeDoc[], targetIndex: number): number {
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

function requirePublicManager(actor: MindmapActor): void {
    if (!canManagePublicMindmaps(actor)) throw new PrivilegeError(getManagePublicMindmapPriv());
}

function requireTeacherEditor(actor: MindmapActor, map: TeacherMindmapDoc, domainId: string): void {
    if (!canEditTeacherMindmap(actor, map, domainId)) throw new PermissionError();
}

/* ─── map read helpers ─── */

export async function getMindmapById(
    mapIdValue: ObjectId | string,
    options: { schemaChecked?: boolean; session?: ClientSession } = {},
): Promise<MindmapDoc | null> {
    if (!options.schemaChecked) await assertMindmapSchemaMigrated(options.session);
    const mapId = parseObjectId(mapIdValue, 'mapId');
    const raw = await mapsColl.findOne({ _id: mapId }, sessionOpt(options.session));
    if (!raw) return null;
    return assertValidMindmapDoc(raw);
}

export async function getPublicMindmap(
    mapIdValue: ObjectId | string,
    options: { schemaChecked?: boolean; session?: ClientSession } = {},
): Promise<PublicMindmapDoc | null> {
    const doc = await getMindmapById(mapIdValue, options);
    if (!doc || doc.kind !== 'public') return null;
    return doc;
}

export async function getTeacherMindmap(
    domainId: string,
    mapIdValue: ObjectId | string,
    options: { schemaChecked?: boolean; session?: ClientSession } = {},
): Promise<TeacherMindmapDoc | null> {
    const doc = await getMindmapById(mapIdValue, options);
    if (!doc || doc.kind !== 'teacher' || doc.domainId !== domainId) return null;
    return doc;
}

export async function listAllNodes(
    mapIdValue: ObjectId | string,
    loadedMap?: MindmapDoc,
    session?: ClientSession,
): Promise<MindmapNodeDoc[]> {
    const map = loadedMap ?? (await getMindmapById(mapIdValue, { session }));
    if (!map) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    const rawNodes = await nodesColl
        .find({ mapId: map._id }, sessionOpt(session))
        .sort({ parentId: 1, order: 1, _id: 1 })
        .toArray();
    return rawNodes.map((node) => assertValidMindmapNodeDoc(node, map.kind));
}

export async function listPublicMindmaps(options: {
    actor?: MindmapActor | null;
    visibilities?: PublicMindmapVisibility[];
    ownerUid?: number | null;
    internalUnfiltered?: boolean;
    schemaChecked?: boolean;
} = {}): Promise<PublicMindmapDoc[]> {
    if (!options.schemaChecked) await assertMindmapSchemaMigrated();
    const filter: Record<string, unknown> = { kind: 'public' };
    if (options.visibilities?.length) {
        filter.publicVisibility = { $in: options.visibilities };
    }
    if (options.ownerUid !== undefined) {
        filter.ownerUid = options.ownerUid;
    }
    const raw = await mapsColl.find(filter as any).sort({ order: 1, _id: 1 }).toArray();
    const maps = raw.map((doc) => {
        const validated = assertValidMindmapDoc(doc);
        if (validated.kind !== 'public') throw new Error(`unexpected non-public map id=${validated._id}`);
        return validated;
    });
    if (options.internalUnfiltered === true) return maps;
    return maps.filter((map) => canReadPublicMindmap(options.actor ?? null, map));
}

/** Public profile helper for `/user/:uid` virtual account pages (strictly `public` visibility). */
export async function listPublicMindmapsByOwnerUid(uid: number): Promise<PublicMindmapProfileSummary[]> {
    if (!Number.isSafeInteger(uid) || uid < 1) return [];
    await assertMindmapSchemaMigrated();
    const raw = await mapsColl
        .find({ kind: 'public', publicVisibility: 'public', ownerUid: uid } as any)
        .sort({ order: 1, _id: 1 })
        .toArray();
    return raw.map((doc) => {
        const map = assertValidMindmapDoc(doc);
        if (map.kind !== 'public') throw new Error(`unexpected map kind id=${map._id}`);
        return {
            id: map._id.toHexString(),
            title: map.title,
            ...(map.description ? { description: map.description } : {}),
            order: map.order,
            updatedAt: map.updatedAt.toISOString(),
        };
    });
}

export async function listTeacherMindmaps(input: {
    domainId: string;
    actor: MindmapActor;
    ownerUid?: number;
    schemaChecked?: boolean;
}): Promise<TeacherMindmapDoc[]> {
    if (!input.schemaChecked) await assertMindmapSchemaMigrated();
    if (!hasValidActorId(input.actor)) return [];
    const targetOwnerUid = input.ownerUid ?? input.actor._id;
    if (targetOwnerUid !== input.actor._id && !isSystemAdmin(input.actor)) {
        throw new PermissionError();
    }
    const raw = await mapsColl
        .find({ kind: 'teacher', domainId: input.domainId, ownerUid: targetOwnerUid } as any)
        .sort({ updatedAt: -1, _id: -1 })
        .toArray();
    return raw.map((doc) => {
        const validated = assertValidMindmapDoc(doc);
        if (validated.kind !== 'teacher') throw new Error(`unexpected non-teacher map id=${validated._id}`);
        return validated;
    });
}

export async function getPublicMindmapSnapshot(
    mapIdValue: ObjectId | string,
    options: { actor?: MindmapActor | null; internalUnfiltered?: boolean } = {},
): Promise<{ config: PublicMindmapDoc; nodes: MindmapNodeDoc[] } | null> {
    const map = await getPublicMindmap(mapIdValue);
    if (!map) return null;
    if (!options.internalUnfiltered && !canReadPublicMindmap(options.actor ?? null, map)) return null;
    const nodes = await listAllNodes(map._id, map);
    indexMapTree(map, nodes);
    return { config: map, nodes };
}

export async function getTeacherMindmapSnapshot(
    domainId: string,
    mapIdValue: ObjectId | string,
    options: { actor?: MindmapActor | null; boundToManagedCourse?: boolean; internalUnfiltered?: boolean } = {},
): Promise<{ config: TeacherMindmapDoc; nodes: MindmapNodeDoc[] } | null> {
    const map = await getTeacherMindmap(domainId, mapIdValue);
    if (!map) return null;
    if (!options.internalUnfiltered) {
        const bound =
            options.boundToManagedCourse ??
            (await isTeacherMapBoundToManagedCourse(domainId, map._id, options.actor ?? null));
        if (!canReadTeacherMindmap(options.actor ?? null, map, domainId, { boundToManagedCourse: bound })) return null;
    }
    const nodes = await listAllNodes(map._id, map);
    indexMapTree(map, nodes);
    return { config: map, nodes };
}

/* ─── public mindmap lifecycle ─── */

export async function createPublicMindmap(input: MutationContext & {
    title: unknown;
    description?: unknown;
    layoutDirection?: unknown;
    order?: unknown;
    publicVisibility?: unknown;
    ownerUid?: unknown;
}): Promise<{ map: PublicMindmapDoc; root: MindmapNodeDoc }> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(input.actor);
    const title = canonicalMapTitle(input.title);
    const description = canonicalDescription(input.description, '导图简介');
    const layoutDirection = canonicalLayoutDirection(input.layoutDirection);
    const publicVisibility = input.publicVisibility === undefined ? 'draft' : assertPublicMindmapVisibility(input.publicVisibility);
    const ownerUid = parseOptionalVirtualOwnerUid(input.ownerUid, 'ownerUid');
    if (ownerUid !== null) {
        await requireAssignableVirtualAccountUid(ownerUid, 'ownerUid');
    }
    let order: number;
    if (input.order !== undefined && input.order !== null && input.order !== '') {
        order = canonicalOrder(input.order);
    } else {
        const last = await mapsColl
            .find({ kind: 'public' } as any)
            .sort({ order: -1, _id: -1 })
            .limit(1)
            .toArray();
        order = last[0] ? Number(last[0].order || 0) + 10 : 10;
    }

    const now = new Date();
    const mapId = new ObjectId();
    const rootNodeId = new ObjectId();
    const map: PublicMindmapDoc = {
        _id: mapId,
        kind: 'public',
        title,
        ...(description ? { description } : {}),
        rootNodeId,
        layoutDirection,
        order,
        publicVisibility,
        ownerUid,
        createdAt: now,
        updatedAt: now,
    };
    const root: MindmapNodeDoc = {
        _id: rootNodeId,
        mapId,
        parentId: null,
        topic: title,
        tags: [],
        order: 0,
        createdAt: now,
        updatedAt: now,
    };
    await insertMapWithRoot(map, root);
    await recordOplog({
        type: 'mindmap.public.create',
        domainId: input.domainId || 'system',
        operator: input.actor._id,
        mapId,
        after: { title, publicVisibility, ownerUid, order, layoutDirection },
        time: now,
    });
    logger.info(
        'Mindmap public create domain=%s actor=%d map=%s visibility=%s ownerUid=%s result=success',
        input.domainId,
        input.actor._id,
        mapId.toHexString(),
        publicVisibility,
        ownerUid ?? 'platform',
    );
    return { map, root };
}

function parseStoredObjectIds(rawList: unknown): ObjectId[] {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set<string>();
    const out: ObjectId[] = [];
    for (const item of rawList) {
        const hex = idString(item);
        if (!hex || seen.has(hex)) continue;
        seen.add(hex);
        out.push(new ObjectId(hex));
    }
    return out;
}

function dedupeObjectIds(ids: readonly ObjectId[]): ObjectId[] {
    const seen = new Set<string>();
    const out: ObjectId[] = [];
    for (const id of ids) {
        const hex = id.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        out.push(id);
    }
    return out;
}

/**
 * Resolve which candidate node IDs are existing NON-ROOT nodes belonging to a published
 * (`public` or `teachers_only`) public mindmap using exactly 2 batch queries (`mindmap.nodes` + `mindmap.maps`).
 */
async function findPublishedPublicNonRootNodeHexes(
    candidateIds: ReadonlyMap<string, ObjectId>,
    session?: ClientSession,
    excludeMapId?: ObjectId,
): Promise<Set<string>> {
    const out = new Set<string>();
    if (!candidateIds.size) return out;
    const matchedNodes = await nodesColl
        .find(
            { _id: { $in: [...candidateIds.values()] }, parentId: { $ne: null } },
            { projection: { _id: 1, mapId: 1, parentId: 1 }, ...sessionOpt(session) },
        )
        .toArray();
    const nonRootNodes = matchedNodes.filter(
        (node) => node.parentId !== null && node.parentId !== undefined && (!excludeMapId || !sameId(node.mapId, excludeMapId)),
    );
    if (!nonRootNodes.length) return out;
    const mapIds = [...new Set(nonRootNodes.map((n) => n.mapId.toHexString()))].map((hex) => new ObjectId(hex));
    const publishedMaps = await mapsColl
        .find(
            {
                _id: { $in: mapIds },
                kind: 'public',
                publicVisibility: { $in: ['public', 'teachers_only'] },
            } as any,
            { projection: { _id: 1, rootNodeId: 1 }, ...sessionOpt(session) },
        )
        .toArray();
    const rootByPublishedMap = new Map<string, ObjectId>();
    for (const map of publishedMaps) {
        rootByPublishedMap.set(map._id.toHexString(), map.rootNodeId);
    }
    for (const node of nonRootNodes) {
        const rootId = rootByPublishedMap.get(node.mapId.toHexString());
        if (!rootId || sameId(node._id, rootId)) continue;
        out.add(node._id.toHexString());
    }
    return out;
}

async function assertProblemsStillHavePublishedNodeAfterMapDemotion(
    demotedMapId: ObjectId,
    demotedNodeIds: ObjectId[],
    actor: MindmapActor,
    session?: ClientSession,
): Promise<void> {
    if (!demotedNodeIds.length) return;
    const refs = await findProtectedPublicNodeReferences(demotedNodeIds, undefined, session);
    if (!refs.length) return;
    const demotedSet = new Set(demotedNodeIds.map((id) => id.toHexString()));
    const candidateOtherIds = new Map<string, ObjectId>();
    const remainingByProblem = new Map<string, string[]>();
    for (const problem of refs) {
        const key = `${problem.domainId}:${problem.docId}`;
        const remaining = referencedNodeIdsOfProblem(problem).filter((id) => !demotedSet.has(id));
        remainingByProblem.set(key, remaining);
        for (const id of remaining) candidateOtherIds.set(id, new ObjectId(id));
    }

    const publishedOtherNodeIds = await findPublishedPublicNonRootNodeHexes(candidateOtherIds, session, demotedMapId);

    const blocked = refs.filter((problem) => {
        const key = `${problem.domainId}:${problem.docId}`;
        const remaining = remainingByProblem.get(key) || [];
        return !remaining.some((id) => publishedOtherNodeIds.has(id));
    });
    if (blocked.length) {
        conflict(
            localizedErrorText`该导图下存在公开题或学校题库题且未挂载其他已发布公共导图节点，不能退回草稿`,
            'public-problem-requires-published-node',
            visibleProblemSummaries(blocked, actor),
        );
    }
}

export async function updatePublicMindmap(input: MutationContext & {
    mapId: ObjectId | string;
    expectedUpdatedAt: Date;
    patch: Record<string, unknown>;
}): Promise<PublicMindmapDoc> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(input.actor);
    const mapId = parseObjectId(input.mapId, 'mapId');
    const keys = Object.keys(input.patch);
    if (!keys.length) throw new MindmapRequestError(localizedErrorText`没有可保存的导图字段`);
    const forbidden = keys.filter((key) => !PUBLIC_MAP_PATCH_KEYS.includes(key));
    if (forbidden.length) {
        throw new MindmapRequestError(localizedErrorText`公共导图不支持修改字段：${forbidden.join('、')}`);
    }

    const existing = await getPublicMindmap(mapId, { schemaChecked: true });
    if (!existing) conflict(localizedErrorText`公共导图不存在，请刷新后重试`, 'map-missing');

    const set: Record<string, unknown> = { updatedAt: nextVersion(input.expectedUpdatedAt) };
    const unset: Record<string, ''> = {};
    if (Object.hasOwn(input.patch, 'title')) set.title = canonicalMapTitle(input.patch.title);
    if (Object.hasOwn(input.patch, 'description')) {
        const description = canonicalDescription(input.patch.description, '导图简介');
        if (description) set.description = description;
        else unset.description = '';
    }
    if (Object.hasOwn(input.patch, 'layoutDirection')) set.layoutDirection = canonicalLayoutDirection(input.patch.layoutDirection);
    if (Object.hasOwn(input.patch, 'order')) set.order = canonicalOrder(input.patch.order);
    let demotingToDraft = false;
    if (Object.hasOwn(input.patch, 'publicVisibility')) {
        const nextVisibility = assertPublicMindmapVisibility(input.patch.publicVisibility);
        set.publicVisibility = nextVisibility;
        demotingToDraft = isPublishedPublicMindmap(existing) && nextVisibility === 'draft';
    }
    if (Object.hasOwn(input.patch, 'ownerUid')) {
        const nextOwnerUid = parseOptionalVirtualOwnerUid(input.patch.ownerUid, 'ownerUid');
        const currentOwnerUid = existing.ownerUid ?? null;
        if (nextOwnerUid !== null && nextOwnerUid !== currentOwnerUid) {
            await requireAssignableVirtualAccountUid(nextOwnerUid, 'ownerUid');
        }
        set.ownerUid = nextOwnerUid;
    }

    const update: Record<string, unknown> = { $set: set };
    if (Object.keys(unset).length) update.$unset = unset;

    const updated = await withMindmapTransaction(async (session) => {
        if (demotingToDraft) {
            const mapNodes = await nodesColl.find({ mapId }, { projection: { _id: 1 }, ...sessionOpt(session) }).toArray();
            await assertProblemsStillHavePublishedNodeAfterMapDemotion(
                mapId,
                mapNodes.map((n) => n._id),
                input.actor,
                session,
            );
        }
        const result = await mapsColl.findOneAndUpdate(
            { _id: mapId, kind: 'public', updatedAt: input.expectedUpdatedAt } as any,
            update,
            { returnDocument: 'after', ...sessionOpt(session) },
        );
        if (!result) await staleOrMissingMap(mapId, session);
        return assertValidMindmapDoc(result) as PublicMindmapDoc;
    });

    await recordOplog({
        type: 'mindmap.public.update',
        domainId: input.domainId || 'system',
        operator: input.actor._id,
        mapId,
        fields: keys,
        time: updated.updatedAt,
    });
    logger.info(
        'Mindmap public update domain=%s actor=%d map=%s fields=%o result=success',
        input.domainId,
        input.actor._id,
        mapId.toHexString(),
        keys,
    );
    return updated;
}

export async function deletePublicMindmap(input: MutationContext & {
    mapId: ObjectId | string;
    expectedUpdatedAt: Date;
}): Promise<void> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(input.actor);
    const mapId = parseObjectId(input.mapId, 'mapId');
    nextVersion(input.expectedUpdatedAt);

    await withMindmapTransaction(async (session) => {
        const raw = await mapsColl.findOne({ _id: mapId, kind: 'public' } as any, sessionOpt(session));
        if (!raw) conflict(localizedErrorText`公共导图不存在，请刷新后重试`, 'map-missing');
        const map = assertValidMindmapDoc(raw) as PublicMindmapDoc;
        const childCount = await nodesColl.countDocuments({ mapId, parentId: { $ne: null } }, sessionOpt(session));
        if (childCount > 0) {
            conflict(localizedErrorText`只能删除没有子节点的空公共导图，请先移除或迁移其子节点`, 'map-has-children');
        }
        const boundCourse = await documentColl.findOne(
            { docType: HYDRO_TRAINING_DOCTYPE, kind: 'course', mindmapId: mapId },
            { projection: { _id: 1 }, ...sessionOpt(session) },
        );
        if (boundCourse) {
            conflict(localizedErrorText`该公共导图仍被课程绑定，不能删除`, 'map-bound-by-course');
        }
        const refs = await findProtectedPublicNodeReferences([map.rootNodeId], undefined, session);
        if (refs.length) {
            conflict(
                localizedErrorText`该公共导图仍被公开题或学校题库题挂载，不能删除`,
                'map-referenced-by-problems',
                visibleProblemSummaries(refs, input.actor),
            );
        }
        if (map.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
            await staleOrMissingMap(mapId, session);
        }
        const delMap = await mapsColl.deleteOne({ _id: mapId, kind: 'public', updatedAt: input.expectedUpdatedAt } as any, sessionOpt(session));
        if (delMap.deletedCount !== 1) await staleOrMissingMap(mapId, session);
        await nodesColl.deleteMany({ mapId }, sessionOpt(session));
    });

    await recordOplog({
        type: 'mindmap.public.delete',
        domainId: input.domainId || 'system',
        operator: input.actor._id,
        mapId,
        time: new Date(),
    });
    logger.info('Mindmap public delete domain=%s actor=%d map=%s result=success', input.domainId, input.actor._id, mapId.toHexString());
}

export async function reorderPublicMindmaps(input: MutationContext & {
    orderedMapIds: ReadonlyArray<ObjectId | string>;
}): Promise<PublicMindmapDoc[]> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(input.actor);
    if (!Array.isArray(input.orderedMapIds) || !input.orderedMapIds.length) {
        throw new MindmapRequestError(localizedErrorText`排序列表不能为空`);
    }
    const ids: ObjectId[] = [];
    const seen = new Set<string>();
    for (const raw of input.orderedMapIds) {
        const oid = parseObjectId(raw, 'orderedMapIds');
        const hex = oid.toHexString();
        if (seen.has(hex)) throw new MindmapRequestError(localizedErrorText`排序列表包含重复导图`);
        seen.add(hex);
        ids.push(oid);
    }
    const existing = await listPublicMindmaps({ internalUnfiltered: true, schemaChecked: true });
    const existingByHex = new Map(existing.map((map) => [map._id.toHexString(), map]));
    for (const oid of ids) {
        if (!existingByHex.has(oid.toHexString())) {
            conflict(localizedErrorText`排序列表包含不存在的公共导图，请刷新后重试`, 'map-missing');
        }
    }
    const now = new Date();
    await withMindmapTransaction(async (session) => {
        for (let i = 0; i < ids.length; i += 1) {
            const oid = ids[i];
            const prev = existingByHex.get(oid.toHexString())!;
            const nextUpdated = new Date(Math.max(now.getTime(), prev.updatedAt.getTime() + 1));
            const res = await mapsColl.updateOne(
                { _id: oid, kind: 'public', updatedAt: prev.updatedAt } as any,
                { $set: { order: (i + 1) * 10, updatedAt: nextUpdated } },
                sessionOpt(session),
            );
            if (res.matchedCount !== 1) await staleOrMissingMap(oid, session);
        }
    });
    await recordOplog({
        type: 'mindmap.public.reorder',
        domainId: input.domainId || 'system',
        operator: input.actor._id,
        orderedMapIds: ids.map((id) => id.toHexString()),
        time: now,
    });
    return await listPublicMindmaps({ internalUnfiltered: true, schemaChecked: true });
}

/* ─── teacher mindmap lifecycle ─── */

export function remapCourseDagMindmapNodeIds(
    dag: unknown,
    nodeIdMap: ReadonlyMap<string, ObjectId>,
    options: { stripUnmapped?: boolean } = {},
): { dag: any[]; remappedCount: number } {
    if (!Array.isArray(dag)) return { dag: [], remappedCount: 0 };
    let remappedCount = 0;
    const remapEntry = (entry: Record<string, unknown>) => {
        const next = { ...entry };
        if (typeof next.sourceMindmapNodeId === 'string' && next.sourceMindmapNodeId) {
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
    const nextDag = dag.map((chapter: any) => {
        if (!chapter || typeof chapter !== 'object') return chapter;
        const mappedChapter = remapEntry(chapter);
        if (Array.isArray(chapter.sections)) {
            mappedChapter.sections = chapter.sections.map((section: any) =>
                section && typeof section === 'object' ? remapEntry(section) : section,
            );
        }
        return mappedChapter;
    });
    return { dag: nextDag, remappedCount };
}

export async function assertActorCanManageCourse(
    domainId: string,
    courseId: ObjectId,
    actor: MindmapActor,
    session?: ClientSession,
): Promise<{ docId: ObjectId; title: string; owner: number; maintainer?: number[]; mindmapId?: ObjectId; dag?: any[] }> {
    const course = await documentColl.findOne(
        { domainId, docType: HYDRO_TRAINING_DOCTYPE, kind: 'course', docId: courseId },
        { projection: { docId: 1, title: 1, owner: 1, maintainer: 1, mindmapId: 1, dag: 1 }, ...sessionOpt(session) },
    );
    if (!course) throw new NotFoundError(localizedErrorText`课程`, courseId.toHexString());
    const isOwner = course.owner === actor._id;
    const isMaintainer = Array.isArray(course.maintainer) && course.maintainer.includes(actor._id);
    const isCourseAdmin = isSystemAdmin(actor) || (typeof actor.hasPerm === 'function' && actor.hasPerm(PERM.PERM_EDIT_COURSE) === true);
    if (!isOwner && !isMaintainer && !isCourseAdmin) {
        throw new PermissionError(PERM.PERM_EDIT_COURSE);
    }
    return course;
}

export async function createTeacherMindmap(input: MutationContext & {
    title: unknown;
    description?: unknown;
    layoutDirection?: unknown;
    courseId?: ObjectId | string;
}): Promise<{ map: TeacherMindmapDoc; root: MindmapNodeDoc }> {
    await assertMindmapSchemaMigrated();
    if (!hasValidActorId(input.actor)) throw new PermissionError();
    const courseOid = input.courseId !== undefined && input.courseId !== null && input.courseId !== ''
        ? parseObjectId(input.courseId, 'courseId')
        : null;
    let boundCourse: Awaited<ReturnType<typeof assertActorCanManageCourse>> | null = null;
    if (courseOid) {
        boundCourse = await assertActorCanManageCourse(input.domainId, courseOid, input.actor);
    } else if (!canUseTeacherMindmaps(input.actor)) {
        throw new PermissionError();
    }

    const title = canonicalMapTitle(input.title);
    const description = canonicalDescription(input.description, '导图简介');
    const layoutDirection = canonicalLayoutDirection(input.layoutDirection);
    const now = new Date();
    const mapId = new ObjectId();
    const rootNodeId = new ObjectId();
    const map: TeacherMindmapDoc = {
        _id: mapId,
        kind: 'teacher',
        domainId: input.domainId,
        ownerUid: input.actor._id,
        title,
        ...(description ? { description } : {}),
        rootNodeId,
        layoutDirection,
        order: 0,
        sourcePublicMapId: null,
        sourcePublicMapSyncedAt: null,
        createdAt: now,
        updatedAt: now,
    };
    const root: MindmapNodeDoc = {
        _id: rootNodeId,
        mapId,
        parentId: null,
        topic: title,
        tags: [],
        sourcePublicNodeId: null,
        problemDocIds: [],
        order: 0,
        createdAt: now,
        updatedAt: now,
    };

    const expectedPrevMindmapId = boundCourse?.mindmapId instanceof ObjectId ? boundCourse.mindmapId : null;
    await withMindmapTransaction(async (session) => {
        let liveCourse: Awaited<ReturnType<typeof assertActorCanManageCourse>> | null = null;
        if (courseOid) {
            liveCourse = await assertActorCanManageCourse(input.domainId, courseOid, input.actor, session);
            const liveMindmapId = liveCourse.mindmapId instanceof ObjectId ? liveCourse.mindmapId : null;
            const mindmapUnchanged = expectedPrevMindmapId
                ? Boolean(liveMindmapId && sameId(liveMindmapId, expectedPrevMindmapId))
                : liveMindmapId === null;
            if (!mindmapUnchanged) {
                conflict(localizedErrorText`课程绑定的导图已被其他操作修改，请刷新后重试`, 'course-mindmap-changed');
            }
        }
        await insertMapWithRoot(map, root, session);
        if (courseOid && liveCourse) {
            const { dag: strippedDag } = remapCourseDagMindmapNodeIds(liveCourse.dag || [], new Map(), { stripUnmapped: true });
            const casFilter: Record<string, unknown> = {
                domainId: input.domainId,
                docType: HYDRO_TRAINING_DOCTYPE,
                kind: 'course',
                docId: courseOid,
                ...(expectedPrevMindmapId
                    ? { mindmapId: expectedPrevMindmapId }
                    : { $or: [{ mindmapId: { $exists: false } }, { mindmapId: null }] }),
                ...(liveCourse.dag === undefined ? { dag: { $exists: false } } : { dag: liveCourse.dag }),
            };
            try {
                const res = await documentColl.updateOne(
                    casFilter,
                    { $set: { mindmapId: mapId, dag: strippedDag }, $unset: { knowledgeCourseNodeId: '' } },
                    sessionOpt(session),
                );
                if (res.matchedCount !== 1) {
                    conflict(localizedErrorText`目标课程不存在或已被其他操作修改，请刷新后重试`, 'course-cas-conflict');
                }
            } catch (error) {
                if (!session) {
                    await rollbackMapCreation(mapId, error, 'createTeacherMindmap.bindCourse');
                }
                throw error;
            }
        }
    });

    await recordOplog({
        type: 'mindmap.teacher.create',
        domainId: input.domainId,
        operator: input.actor._id,
        mapId,
        ...(courseOid ? { courseId: courseOid } : {}),
        time: now,
    });
    logger.info(
        'Mindmap teacher create domain=%s actor=%d map=%s course=%s result=success',
        input.domainId,
        input.actor._id,
        mapId.toHexString(),
        courseOid ? courseOid.toHexString() : '-',
    );
    return { map, root };
}

export async function updateTeacherMindmap(input: MutationContext & {
    mapId: ObjectId | string;
    expectedUpdatedAt: Date;
    patch: Record<string, unknown>;
}): Promise<TeacherMindmapDoc> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const keys = Object.keys(input.patch);
    if (!keys.length) throw new MindmapRequestError(localizedErrorText`没有可保存的导图字段`);
    const forbidden = keys.filter((key) => !TEACHER_MAP_PATCH_KEYS.includes(key));
    if (forbidden.length) {
        throw new MindmapRequestError(localizedErrorText`教师导图不支持修改字段：${forbidden.join('、')}`);
    }

    const existing = await getTeacherMindmap(input.domainId, mapId, { schemaChecked: true });
    if (!existing) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    requireTeacherEditor(input.actor, existing, input.domainId);

    const set: Record<string, unknown> = { updatedAt: nextVersion(input.expectedUpdatedAt) };
    const unset: Record<string, ''> = {};
    if (Object.hasOwn(input.patch, 'title')) set.title = canonicalMapTitle(input.patch.title);
    if (Object.hasOwn(input.patch, 'description')) {
        const description = canonicalDescription(input.patch.description, '导图简介');
        if (description) set.description = description;
        else unset.description = '';
    }
    if (Object.hasOwn(input.patch, 'layoutDirection')) set.layoutDirection = canonicalLayoutDirection(input.patch.layoutDirection);
    if (Object.hasOwn(input.patch, 'order')) set.order = canonicalOrder(input.patch.order);

    const update: Record<string, unknown> = { $set: set };
    if (Object.keys(unset).length) update.$unset = unset;

    const updated = await mapsColl.findOneAndUpdate(
        { _id: mapId, kind: 'teacher', domainId: input.domainId, ownerUid: input.actor._id, updatedAt: input.expectedUpdatedAt } as any,
        update,
        { returnDocument: 'after' },
    );
    if (!updated) await staleOrMissingMap(mapId);

    await recordOplog({
        type: 'mindmap.teacher.update',
        domainId: input.domainId,
        operator: input.actor._id,
        mapId,
        fields: keys,
        time: updated.updatedAt,
    });
    return assertValidMindmapDoc(updated) as TeacherMindmapDoc;
}

export async function deleteTeacherMindmap(input: MutationContext & {
    mapId: ObjectId | string;
    expectedUpdatedAt: Date;
}): Promise<void> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    nextVersion(input.expectedUpdatedAt);

    await withMindmapTransaction(async (session) => {
        const raw = await mapsColl.findOne({ _id: mapId, kind: 'teacher', domainId: input.domainId } as any, sessionOpt(session));
        if (!raw) conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
        const map = assertValidMindmapDoc(raw) as TeacherMindmapDoc;
        requireTeacherEditor(input.actor, map, input.domainId);
        const boundCourse = await documentColl.findOne(
            { domainId: input.domainId, docType: HYDRO_TRAINING_DOCTYPE, kind: 'course', mindmapId: mapId },
            { projection: { _id: 1 }, ...sessionOpt(session) },
        );
        if (boundCourse) {
            conflict(localizedErrorText`该导图仍被课程绑定，请先解除课程绑定后再删除`, 'map-bound-by-course');
        }
        if (map.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
            await staleOrMissingMap(mapId, session);
        }
        const delMap = await mapsColl.deleteOne(
            { _id: mapId, kind: 'teacher', domainId: input.domainId, ownerUid: input.actor._id, updatedAt: input.expectedUpdatedAt } as any,
            sessionOpt(session),
        );
        if (delMap.deletedCount !== 1) await staleOrMissingMap(mapId, session);
        await nodesColl.deleteMany({ mapId }, sessionOpt(session));
    });

    await recordOplog({
        type: 'mindmap.teacher.delete',
        domainId: input.domainId,
        operator: input.actor._id,
        mapId,
        time: new Date(),
    });
    logger.info('Mindmap teacher delete domain=%s actor=%d map=%s result=success', input.domainId, input.actor._id, mapId.toHexString());
}

/* ─── node CRUD (public & teacher) ─── */

async function createNodeInternal(
    expectedKind: 'public' | 'teacher',
    input: NodeMutationContext & {
        parentId: ObjectId | string;
        expectedParentUpdatedAt: Date;
        topic: unknown;
        description?: unknown;
        color?: unknown;
        tags?: unknown;
        problemDocIds?: unknown;
    },
): Promise<MindmapNodeDoc> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const initialMap = input.loadedMap ?? (await getMindmapById(mapId, { schemaChecked: true }));
    if (!initialMap || initialMap.kind !== expectedKind) {
        conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    }
    if (expectedKind === 'public') {
        requirePublicManager(input.actor);
        if (input.problemDocIds !== undefined) {
            throw new MindmapRequestError(localizedErrorText`公共导图节点请通过专用挂题接口管理题目`);
        }
    } else {
        requireTeacherEditor(input.actor, initialMap as TeacherMindmapDoc, input.domainId);
        if (input.tags !== undefined) {
            if (!Array.isArray(input.tags) || input.tags.length > 0) {
                throw new MindmapRequestError(localizedErrorText`教师导图不支持设置全局标签`);
            }
        }
    }

    const parentId = parseObjectId(input.parentId, 'parentId');
    const topic = canonicalTopic(input.topic);
    const description = canonicalDescription(input.description, '节点说明');
    const color = canonicalColor(input.color);
    const tags = expectedKind === 'public' ? canonicalTags(input.tags ?? [], 'tags') : [];
    let problemDocIds: number[] | undefined;
    if (expectedKind === 'teacher') {
        problemDocIds = canonicalTeacherProblemDocIds(input.problemDocIds ?? []);
        if (problemDocIds.length) {
            const selectable = await findSelectableProblemDocIds(input.domainId, input.actor, problemDocIds);
            const rejected = problemDocIds.filter((docId) => !selectable.has(docId));
            if (rejected.length) {
                throw new MindmapRequestError(localizedErrorText`部分题目不存在、已归档或无选用权限：${rejected.join('、')}`);
            }
        }
    }

    nextVersion(input.expectedMapUpdatedAt);
    nextVersion(input.expectedParentUpdatedAt);

    const { doc, mapVersion, parentVersion, siblingCount } = await withMindmapTransaction(async (session) => {
        const map = session ? await getMindmapById(mapId, { schemaChecked: true, session }) : initialMap;
        if (!map || map.kind !== expectedKind) await staleOrMissingMap(mapId, session);
        const allNodes = session
            ? await listAllNodes(mapId, map, session)
            : (input.loadedNodes ?? (await listAllNodes(mapId, map)));
        const byId = new Map(allNodes.map((node) => [node._id.toHexString(), node]));
        const parent = byId.get(parentId.toHexString());
        if (!parent) {
            const crossMapParent = await nodesColl.findOne({ _id: parentId }, { projection: { mapId: 1 }, ...sessionOpt(session) });
            conflict(
                crossMapParent ? localizedErrorText`不能把节点添加到另一张导图` : localizedErrorText`父节点不存在，请刷新后重试`,
                crossMapParent ? 'cross-map-parent' : 'parent-missing',
            );
        }

        const siblings = sortNodes(allNodes.filter((node) => sameId(node.parentId, parentId)));
        const order = Number(siblings.at(-1)?.order || 0) + 10;
        const layoutSide = sameId(parent._id, map.rootNodeId) ? defaultRootSide(allNodes, parentId) : undefined;

        if (map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) await staleOrMissingMap(mapId, session);
        if (parent.updatedAt.getTime() !== input.expectedParentUpdatedAt.getTime()) await staleOrMissingNode(mapId, parentId, session);

        const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
        let nextParentVersion: Date;
        try {
            nextParentVersion = await bumpTargetParent(mapId, parentId, input.expectedParentUpdatedAt, session);
        } catch (error) {
            if (!session) {
                await rollbackTimestamp(mapsColl, { _id: mapId, updatedAt: nextMapVersion }, input.expectedMapUpdatedAt, 'createNode.parentBump');
            }
            throw error;
        }

        const now = new Date(Math.max(Date.now(), nextParentVersion.getTime(), nextMapVersion.getTime()));
        const created: MindmapNodeDoc = {
            _id: new ObjectId(),
            mapId,
            parentId,
            topic,
            ...(description ? { description } : {}),
            ...(color ? { color } : {}),
            ...(layoutSide ? { layoutSide } : {}),
            tags,
            ...(expectedKind === 'teacher' ? { sourcePublicNodeId: null, problemDocIds: problemDocIds ?? [] } : {}),
            order,
            createdAt: now,
            updatedAt: now,
        };
        try {
            if (session) await nodesColl.insertOne(created, { session });
            else await nodesColl.insertOne(created);
        } catch (error) {
            if (!session) {
                await rollbackTimestamp(nodesColl, { _id: parentId, mapId, updatedAt: nextParentVersion }, input.expectedParentUpdatedAt, 'createNode.insert.parent');
                await rollbackTimestamp(mapsColl, { _id: mapId, updatedAt: nextMapVersion }, input.expectedMapUpdatedAt, 'createNode.insert.map');
            }
            throw error;
        }
        return { doc: created, mapVersion: nextMapVersion, parentVersion: nextParentVersion, siblingCount: siblings.length };
    });

    input.onVersions?.({ mapUpdatedAt: mapVersion, parentId, parentUpdatedAt: parentVersion });
    logger.info(
        'Mindmap node create kind=%s domain=%s actor=%d map=%s node=%s parent=%s index=%d result=success',
        expectedKind,
        input.domainId,
        input.actor._id,
        mapId.toHexString(),
        doc._id.toHexString(),
        parentId.toHexString(),
        siblingCount,
    );
    return doc;
}

export async function createPublicNode(input: NodeMutationContext & {
    parentId: ObjectId | string;
    expectedParentUpdatedAt: Date;
    topic: unknown;
    description?: unknown;
    color?: unknown;
    tags?: unknown;
}): Promise<MindmapNodeDoc> {
    return await createNodeInternal('public', input);
}

export async function createTeacherNode(input: NodeMutationContext & {
    parentId: ObjectId | string;
    expectedParentUpdatedAt: Date;
    topic: unknown;
    description?: unknown;
    color?: unknown;
    tags?: unknown;
    problemDocIds?: unknown;
}): Promise<MindmapNodeDoc> {
    return await createNodeInternal('teacher', input);
}

async function updateNodeInternal(
    expectedKind: 'public' | 'teacher',
    input: NodeMutationContext & {
        id: ObjectId | string;
        expectedUpdatedAt: Date;
        patch: Record<string, unknown>;
    },
): Promise<MindmapNodeDoc> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const initialMap = input.loadedMap ?? (await getMindmapById(mapId, { schemaChecked: true }));
    if (!initialMap || initialMap.kind !== expectedKind) {
        conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    }
    if (expectedKind === 'public') requirePublicManager(input.actor);
    else requireTeacherEditor(input.actor, initialMap as TeacherMindmapDoc, input.domainId);

    const id = parseObjectId(input.id);
    const keys = Object.keys(input.patch);
    if (!keys.length) throw new MindmapRequestError(localizedErrorText`没有可保存的字段`);
    if (keys.some((key) => LEGACY_FORBIDDEN_NODE_KEYS.includes(key))) {
        throw new MindmapRequestError(localizedErrorText`已废弃的旧导图字段不可写入`);
    }
    const allowedKeys = expectedKind === 'public' ? PUBLIC_NODE_PATCH_KEYS : TEACHER_NODE_PATCH_KEYS;
    if (keys.some((key) => !allowedKeys.includes(key))) {
        throw new MindmapRequestError(localizedErrorText`请求包含不可编辑的节点字段`);
    }
    if (expectedKind === 'teacher' && Object.hasOwn(input.patch, 'tags')) {
        if (!Array.isArray(input.patch.tags) || input.patch.tags.length > 0) {
            throw new MindmapRequestError(localizedErrorText`教师导图不支持设置全局标签`);
        }
    }

    let cachedNodes: MindmapNodeDoc[] | undefined = input.loadedNodes;
    const ensureNodes = async (): Promise<MindmapNodeDoc[]> => {
        if (!cachedNodes) cachedNodes = await listAllNodes(mapId, initialMap);
        return cachedNodes;
    };

    const initialCurrent = cachedNodes
        ? (cachedNodes.find((entry) => sameId(entry._id, id)) ?? null)
        : await nodesColl.findOne({ _id: id, mapId });
    if (!initialCurrent) {
        const crossMapNode = await nodesColl.findOne({ _id: id }, { projection: { mapId: 1 } });
        conflict(
            crossMapNode ? localizedErrorText`不能编辑另一张导图的节点` : localizedErrorText`导图节点不存在，请刷新后重试`,
            crossMapNode ? 'cross-map-node' : 'node-missing',
        );
    }
    const validatedCurrent = assertValidMindmapNodeDoc(initialCurrent, expectedKind);

    const set: Record<string, unknown> = { updatedAt: nextVersion(input.expectedUpdatedAt) };
    const unset: Record<string, ''> = {};
    if (Object.hasOwn(input.patch, 'topic')) set.topic = canonicalTopic(input.patch.topic);
    if (Object.hasOwn(input.patch, 'description')) {
        const description = canonicalDescription(input.patch.description, '节点说明');
        if (description) set.description = description;
        else unset.description = '';
    }
    if (Object.hasOwn(input.patch, 'color')) {
        const color = canonicalColor(input.patch.color);
        if (color) set.color = color;
        else unset.color = '';
    }
    let tagsChanged = false;
    if (expectedKind === 'public' && Object.hasOwn(input.patch, 'tags')) {
        const tags = canonicalTags(input.patch.tags, 'tags');
        if ((validatedCurrent.parentId === null || sameId(validatedCurrent._id, initialMap.rootNodeId)) && tags.length > 0) {
            throw new MindmapRequestError(localizedErrorText`公共导图根节点不支持设置标签`);
        }
        const existing = canonicalTags(validatedCurrent.tags || [], 'tags');
        tagsChanged = !arraysEqual(tags, existing);
        set.tags = tags;
    }
    if (expectedKind === 'teacher' && Object.hasOwn(input.patch, 'problemDocIds')) {
        const nextDocIds = canonicalTeacherProblemDocIds(input.patch.problemDocIds);
        const existingSet = new Set(validatedCurrent.problemDocIds ?? []);
        const added = nextDocIds.filter((docId) => !existingSet.has(docId));
        if (added.length) {
            const selectable = await findSelectableProblemDocIds(input.domainId, input.actor, added);
            const rejected = added.filter((docId) => !selectable.has(docId));
            if (rejected.length) {
                throw new MindmapRequestError(localizedErrorText`部分题目不存在、已归档或无选用权限：${rejected.join('、')}`);
            }
        }
        set.problemDocIds = nextDocIds;
    }

    const update: Record<string, unknown> = { $set: set };
    if (Object.keys(unset).length) update.$unset = unset;

    let updated: MindmapNodeDoc;
    if (!tagsChanged) {
        const result = await nodesColl.findOneAndUpdate({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, update, {
            returnDocument: 'after',
        });
        if (!result) await staleOrMissingNode(mapId, id);
        updated = assertValidMindmapNodeDoc(result, expectedKind);
    } else {
        nextVersion(input.expectedMapUpdatedAt);
        const { node: committedNode, mapVersion } = await withMindmapTransaction(async (session) => {
            const map = session ? await getMindmapById(mapId, { schemaChecked: true, session }) : initialMap;
            if (!map || map.kind !== 'public') await staleOrMissingMap(mapId, session);
            const allNodes = session ? await listAllNodes(mapId, map, session) : await ensureNodes();
            const current = allNodes.find((entry) => sameId(entry._id, id));
            if (!current) await staleOrMissingNode(mapId, id, session);
            const affectedNodeIds = [...descendantsOf(id.toHexString(), indexChildren(allNodes))].map((nodeId) => new ObjectId(nodeId));
            const refs = await findProtectedPublicNodeReferences(affectedNodeIds, undefined, session);
            if (refs.length) {
                conflict(
                    localizedErrorText`该节点或其子节点已被公开题或学校题库题引用，不能直接修改标签`,
                    'referenced-tags-locked',
                    visibleProblemSummaries(refs, input.actor),
                );
            }
            if (map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) await staleOrMissingMap(mapId, session);
            if (current.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) await staleOrMissingNode(mapId, id, session);
            const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
            let result: MindmapNodeDoc | null;
            try {
                result = await nodesColl.findOneAndUpdate({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, update, {
                    returnDocument: 'after',
                    ...sessionOpt(session),
                });
                if (!result) await staleOrMissingNode(mapId, id, session);
            } catch (error) {
                if (!session) {
                    await rollbackTimestamp(mapsColl, { _id: mapId, updatedAt: nextMapVersion }, input.expectedMapUpdatedAt, 'updateNode.tags');
                }
                throw error;
            }
            return { node: assertValidMindmapNodeDoc(result, 'public'), mapVersion: nextMapVersion };
        });
        updated = committedNode;
        input.onVersions?.({ mapUpdatedAt: mapVersion });
    }

    logger.info(
        'Mindmap node update kind=%s domain=%s actor=%d map=%s node=%s fields=%o result=success',
        expectedKind,
        input.domainId,
        input.actor._id,
        mapId.toHexString(),
        id.toHexString(),
        keys,
    );
    return updated;
}

export async function updatePublicNode(input: NodeMutationContext & {
    id: ObjectId | string;
    expectedUpdatedAt: Date;
    patch: Record<string, unknown>;
}): Promise<MindmapNodeDoc> {
    return await updateNodeInternal('public', input);
}

export async function updateTeacherNode(input: NodeMutationContext & {
    id: ObjectId | string;
    expectedUpdatedAt: Date;
    patch: Record<string, unknown>;
}): Promise<MindmapNodeDoc> {
    return await updateNodeInternal('teacher', input);
}

async function moveNodeInternal(
    expectedKind: 'public' | 'teacher',
    input: NodeMutationContext & {
        id: ObjectId | string;
        newParentId: ObjectId | string;
        targetIndex: number;
        layoutSide?: 'left' | 'right';
        expectedUpdatedAt: Date;
        expectedParentUpdatedAt: Date;
    },
): Promise<MindmapNodeDoc> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const initialMap = input.loadedMap ?? (await getMindmapById(mapId, { schemaChecked: true }));
    if (!initialMap || initialMap.kind !== expectedKind) {
        conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    }
    if (expectedKind === 'public') requirePublicManager(input.actor);
    else requireTeacherEditor(input.actor, initialMap as TeacherMindmapDoc, input.domainId);

    const id = parseObjectId(input.id);
    const newParentId = parseObjectId(input.newParentId, 'newParentId');
    if (!Number.isSafeInteger(input.targetIndex) || input.targetIndex < 0) throw new MindmapRequestError(localizedErrorText`目标顺序无效`);
    nextVersion(input.expectedMapUpdatedAt);
    nextVersion(input.expectedParentUpdatedAt);
    const now = nextVersion(input.expectedUpdatedAt);

    let failureContext: MutationFailureContext | undefined;
    try {
        const { updated, mapVersion, parentVersion, fromParentId, targetIndex, layoutSide } = await withMindmapTransaction(async (session) => {
            const map = session ? await getMindmapById(mapId, { schemaChecked: true, session }) : initialMap;
            if (!map || map.kind !== expectedKind) await staleOrMissingMap(mapId, session);
            const allNodes = session
                ? await listAllNodes(mapId, map, session)
                : (input.loadedNodes ?? (await listAllNodes(mapId, map)));
            const byId = new Map(allNodes.map((entry) => [entry._id.toHexString(), entry]));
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

            if (sameId(map.rootNodeId, id) || node.parentId === null) conflict(localizedErrorText`根节点不能移动`, 'root-move');
            if (sameId(id, newParentId)) conflict(localizedErrorText`节点不能成为自己的父节点`, 'self-parent');
            const subtree = descendantsOf(id.toHexString(), indexChildren(allNodes));
            if (subtree.has(newParentId.toHexString())) conflict(localizedErrorText`节点不能移动到自己的后代中`, 'descendant-parent');
            if (expectedKind === 'public') {
                await assertReparentKeepsProtectedPublicTags(mapId, node, newParentId, allNodes, subtree, input.actor, session);
            }

            const order = insertionOrder(siblings, resolvedTargetIndex);
            const rootChild = sameId(map.rootNodeId, newParentId);
            let resolvedLayoutSide: 'left' | 'right' | undefined;
            if (!rootChild && input.layoutSide !== undefined) {
                throw new MindmapRequestError(localizedErrorText`只有根节点的直接分支可以设置左右方向`);
            }
            if (rootChild) {
                if (input.layoutSide && input.layoutSide !== 'left' && input.layoutSide !== 'right') {
                    throw new MindmapRequestError(localizedErrorText`根分支侧边无效`);
                }
                const currentSide = sameId(node.parentId, newParentId)
                    ? resolveRootBranchSides(allNodes, newParentId).get(id.toHexString())
                    : undefined;
                resolvedLayoutSide = input.layoutSide || currentSide || defaultRootSide(allNodes, newParentId);
            }

            if (map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) await staleOrMissingMap(mapId, session);
            if (parent.updatedAt.getTime() !== input.expectedParentUpdatedAt.getTime()) await staleOrMissingNode(mapId, newParentId, session);
            if (node.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) await staleOrMissingNode(mapId, id, session);

            const set: Record<string, unknown> = { parentId: newParentId, order, updatedAt: now };
            const unset: Record<string, ''> = {};
            if (resolvedLayoutSide) set.layoutSide = resolvedLayoutSide;
            else unset.layoutSide = '';
            const update: Record<string, unknown> = { $set: set };
            if (Object.keys(unset).length) update.$unset = unset;

            const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
            let nextParentVersion: Date;
            try {
                nextParentVersion = await bumpTargetParent(mapId, newParentId, input.expectedParentUpdatedAt, session);
            } catch (error) {
                if (!session) {
                    await rollbackTimestamp(mapsColl, { _id: mapId, updatedAt: nextMapVersion }, input.expectedMapUpdatedAt, 'moveNode.parentBump');
                }
                throw error;
            }
            let movedNode: MindmapNodeDoc | null;
            try {
                movedNode = await nodesColl.findOneAndUpdate({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, update, {
                    returnDocument: 'after',
                    ...sessionOpt(session),
                });
                if (!movedNode) await staleOrMissingNode(mapId, id, session);
            } catch (error) {
                if (!session) {
                    await rollbackTimestamp(nodesColl, { _id: newParentId, mapId, updatedAt: nextParentVersion }, input.expectedParentUpdatedAt, 'moveNode.update.parent');
                    await rollbackTimestamp(mapsColl, { _id: mapId, updatedAt: nextMapVersion }, input.expectedMapUpdatedAt, 'moveNode.update.map');
                }
                throw error;
            }
            return {
                updated: assertValidMindmapNodeDoc(movedNode, expectedKind),
                mapVersion: nextMapVersion,
                parentVersion: nextParentVersion,
                fromParentId: node.parentId,
                targetIndex: resolvedTargetIndex,
                layoutSide: resolvedLayoutSide,
            };
        });

        input.onVersions?.({ mapUpdatedAt: mapVersion, parentId: newParentId, parentUpdatedAt: parentVersion });
        logger.info(
            'Mindmap node move kind=%s domain=%s actor=%d map=%s node=%s fromParent=%s toParent=%s toIndex=%d side=%s result=success',
            expectedKind,
            input.domainId,
            input.actor._id,
            mapId.toHexString(),
            id.toHexString(),
            fromParentId,
            newParentId.toHexString(),
            targetIndex,
            layoutSide || '-',
        );
        return updated;
    } catch (error) {
        if (failureContext) rethrowWithMutationContext(error, failureContext);
        throw error;
    }
}

export async function movePublicNode(input: NodeMutationContext & {
    id: ObjectId | string;
    newParentId: ObjectId | string;
    targetIndex: number;
    layoutSide?: 'left' | 'right';
    expectedUpdatedAt: Date;
    expectedParentUpdatedAt: Date;
}): Promise<MindmapNodeDoc> {
    return await moveNodeInternal('public', input);
}

export async function moveTeacherNode(input: NodeMutationContext & {
    id: ObjectId | string;
    newParentId: ObjectId | string;
    targetIndex: number;
    layoutSide?: 'left' | 'right';
    expectedUpdatedAt: Date;
    expectedParentUpdatedAt: Date;
}): Promise<MindmapNodeDoc> {
    return await moveNodeInternal('teacher', input);
}

async function deleteNodeInternal(
    expectedKind: 'public' | 'teacher',
    input: NodeMutationContext & { id: ObjectId | string; expectedUpdatedAt: Date },
): Promise<void> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const initialMap = input.loadedMap ?? (await getMindmapById(mapId, { schemaChecked: true }));
    if (!initialMap || initialMap.kind !== expectedKind) {
        conflict(localizedErrorText`导图不存在，请刷新后重试`, 'map-missing');
    }
    if (expectedKind === 'public') requirePublicManager(input.actor);
    else requireTeacherEditor(input.actor, initialMap as TeacherMindmapDoc, input.domainId);

    const id = parseObjectId(input.id);
    nextVersion(input.expectedMapUpdatedAt);
    nextVersion(input.expectedUpdatedAt);

    const { mapVersion, parentId } = await withMindmapTransaction(async (session) => {
        const map = session ? await getMindmapById(mapId, { schemaChecked: true, session }) : initialMap;
        if (!map || map.kind !== expectedKind) await staleOrMissingMap(mapId, session);
        const loadedNodes = !session ? input.loadedNodes : undefined;
        const node = loadedNodes
            ? (loadedNodes.find((entry) => sameId(entry._id, id)) ?? null)
            : await nodesColl.findOne({ _id: id, mapId }, sessionOpt(session));
        if (!node) {
            const crossMapNode = await nodesColl.findOne({ _id: id }, { projection: { mapId: 1 }, ...sessionOpt(session) });
            conflict(
                crossMapNode ? localizedErrorText`不能删除另一张导图的节点` : localizedErrorText`导图节点不存在，请刷新后重试`,
                crossMapNode ? 'cross-map-node' : 'node-missing',
            );
        }
        if (sameId(map.rootNodeId, id) || node.parentId === null) conflict(localizedErrorText`根节点不能删除`, 'root-delete');
        const child = await nodesColl.findOne({ mapId, parentId: id }, { projection: { _id: 1 }, ...sessionOpt(session) });
        if (child) conflict(localizedErrorText`只能删除没有子节点的叶子，请先处理其子节点`, 'node-has-children');
        if (expectedKind === 'public') {
            const refs = await findProtectedPublicNodeReferences([id], undefined, session);
            if (refs.length) {
                conflict(
                    localizedErrorText`该节点仍被公开题或学校题库题挂载，不能删除，请先批量迁移题目`,
                    'node-referenced',
                    visibleProblemSummaries(refs, input.actor),
                );
            }
        }
        if (map.updatedAt.getTime() !== input.expectedMapUpdatedAt.getTime()) await staleOrMissingMap(mapId, session);
        if (node.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) await staleOrMissingNode(mapId, id, session);

        const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
        try {
            const result = session
                ? await nodesColl.deleteOne({ _id: id, mapId, updatedAt: input.expectedUpdatedAt }, { session })
                : await nodesColl.deleteOne({ _id: id, mapId, updatedAt: input.expectedUpdatedAt });
            if (result.deletedCount !== 1) await staleOrMissingNode(mapId, id, session);
        } catch (error) {
            if (!session) {
                await rollbackTimestamp(mapsColl, { _id: mapId, updatedAt: nextMapVersion }, input.expectedMapUpdatedAt, 'deleteNode.delete');
            }
            throw error;
        }
        return { mapVersion: nextMapVersion, parentId: node.parentId };
    });

    input.onVersions?.({ mapUpdatedAt: mapVersion });
    logger.info(
        'Mindmap node delete kind=%s domain=%s actor=%d map=%s node=%s parent=%s result=success',
        expectedKind,
        input.domainId,
        input.actor._id,
        mapId.toHexString(),
        id.toHexString(),
        parentId,
    );
}

export async function deletePublicNode(input: NodeMutationContext & {
    id: ObjectId | string;
    expectedUpdatedAt: Date;
}): Promise<void> {
    await deleteNodeInternal('public', input);
}

export async function deleteTeacherNode(input: NodeMutationContext & {
    id: ObjectId | string;
    expectedUpdatedAt: Date;
}): Promise<void> {
    await deleteNodeInternal('teacher', input);
}

/* ─── tag materialization, published gate, and node options ─── */

function normalizeNodeIdList(nodeIds: unknown, required: boolean, field: 'knowledgeNodeIds' | 'mindmapNodeIds'): string[] {
    if (!Array.isArray(nodeIds)) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
    const normalized = nodeIds.map((value) => {
        if (value instanceof ObjectId) return value.toHexString();
        if (typeof value !== 'string') throw new MindmapRequestError(localizedErrorText`${field} 无效`);
        const trimmed = value.trim();
        if (!trimmed || !ObjectId.isValid(trimmed)) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
        return new ObjectId(trimmed).toHexString();
    });
    if (!normalized.length) {
        if (required) throw new MindmapRequestError(localizedErrorText`${field} 不能为空`);
        return [];
    }
    return [...new Set(normalized)].sort();
}

function buildNodePathToRoot(node: MindmapNodeDoc, byId: ReadonlyMap<string, MindmapNodeDoc>, expectedRootNodeId: ObjectId): MindmapNodeDoc[] {
    const path: MindmapNodeDoc[] = [];
    const visited = new Set<string>();
    let current: MindmapNodeDoc | undefined = node;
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
 * Derive tags & paths for `knowledgeNodeIds` across MULTIPLE `kind:'public'` mindmaps.
 * Abolishes the legacy single-`knowledgeMapId` constraint and rejects teacher map nodes.
 */
export async function materializeKnowledgeMindmapTags(
    nodeIdsInput: unknown,
    options: MindmapMaterializeOptions = {},
): Promise<MindmapMaterializeResult> {
    await assertMindmapSchemaMigrated();
    const field = options.field === 'mindmapNodeIds' ? 'mindmapNodeIds' : 'knowledgeNodeIds';
    const requestedIds = normalizeNodeIdList(nodeIdsInput, options.required === true, field);
    if (!requestedIds.length) {
        return {
            nodeIds: [],
            mapIds: [],
            nodePaths: [],
            tags: [],
            ...(options.includePathVersion ? { pathVersion: [] } : {}),
        };
    }

    const requestedObjectIds = requestedIds.map((id) => new ObjectId(id));
    const selectedRawNodes = await nodesColl.find({ _id: { $in: requestedObjectIds } }).toArray();
    const selectedMapByNodeId = new Map<string, ObjectId>();
    for (const raw of selectedRawNodes) {
        selectedMapByNodeId.set(raw._id.toHexString(), raw.mapId);
    }
    for (const id of requestedIds) {
        if (!selectedMapByNodeId.has(id)) {
            conflict(localizedErrorText`导图节点 ${id} 已删除或不存在`, 'node-not-selectable');
        }
    }

    const distinctMapIds = [...new Set([...selectedMapByNodeId.values()].map((oid) => oid.toHexString()))].map((hex) => new ObjectId(hex));
    const rawMaps = await mapsColl.find({ _id: { $in: distinctMapIds } }).toArray();
    const mapById = new Map<string, PublicMindmapDoc>();
    for (const rawMap of rawMaps) {
        const validated = assertValidMindmapDoc(rawMap);
        if (validated.kind !== 'public') {
            conflict(localizedErrorText`题目规范挂载仅允许选择公共导图节点`, 'teacher-map-forbidden');
        }
        mapById.set(validated._id.toHexString(), validated);
    }
    if (mapById.size !== distinctMapIds.length) {
        conflict(localizedErrorText`所属公共导图已删除`, 'map-missing');
    }

    const allNodesOfMaps = await nodesColl
        .find({ mapId: { $in: distinctMapIds } })
        .sort({ mapId: 1, parentId: 1, order: 1, _id: 1 })
        .toArray();
    const nodesByMapId = new Map<string, MindmapNodeDoc[]>();
    for (const rawNode of allNodesOfMaps) {
        const mapHex = rawNode.mapId.toHexString();
        const validated = assertValidMindmapNodeDoc(rawNode, 'public');
        const list = nodesByMapId.get(mapHex) || [];
        list.push(validated);
        nodesByMapId.set(mapHex, list);
    }
    const treeByMapId = new Map<string, ReadonlyMap<string, MindmapNodeDoc>>();
    for (const [mapHex, map] of mapById) {
        const { byId } = indexMapTree(map, nodesByMapId.get(mapHex) || []);
        treeByMapId.set(mapHex, byId);
    }

    const tags: string[] = [];
    const keptNodeIds: string[] = [];
    const keptMapIds = new Set<string>();
    const nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }> = [];
    const pathVersion = new Map<string, MindmapPathVersion>();

    for (const id of requestedIds) {
        const mapHex = selectedMapByNodeId.get(id)!.toHexString();
        const map = mapById.get(mapHex)!;
        const byId = treeByMapId.get(mapHex)!;
        const node = byId.get(id);
        if (!node) conflict(localizedErrorText`导图节点 ${id} 已删除或不可选`, 'node-not-selectable');
        if (node.parentId === null || sameId(node._id, map.rootNodeId)) {
            conflict(localizedErrorText`公共导图根节点不能直接挂载题目`, 'root-node-forbidden');
        }
        if (options.requirePublished === true && !isPublishedPublicMindmap(map)) {
            conflict(localizedErrorText`草稿状态的公共导图节点不可用于已发布题目`, 'map-not-published');
        }
        if (options.actor !== undefined && !canReadPublicMindmap(options.actor, map)) {
            if (options.filterUnauthorized === true) continue;
            conflict(localizedErrorText`导图节点 ${id} 不可选`, 'node-not-selectable');
        }
        if (options.requireOwnTags === true && !node.tags.some((tag) => typeof tag === 'string' && tag.trim())) {
            conflict(localizedErrorText`导图节点 ${id} 缺少知识点标签，不可选`, 'node-not-selectable');
        }
        const path = buildNodePathToRoot(node, byId, map.rootNodeId);
        keptNodeIds.push(id);
        keptMapIds.add(mapHex);
        const labelParts = path.map((part, index) => (index === 0 ? map.title : part.topic));
        nodePaths.push({
            id,
            mapId: mapHex,
            mapTitle: map.title,
            label: labelParts.join(' / '),
        });
        for (const pathNode of path) {
            if (options.includePathVersion) {
                const pathNodeId = pathNode._id.toHexString();
                pathVersion.set(pathNodeId, {
                    id: pathNodeId,
                    mapId: mapHex,
                    parentId: pathNode.parentId?.toHexString() || null,
                    topic: pathNode.topic,
                    updatedAt: pathNode.updatedAt.toISOString(),
                });
            }
            for (const tag of pathNode.tags) {
                const normalized = tag.trim();
                if (normalized && !tags.includes(normalized)) tags.push(normalized);
            }
        }
    }

    return {
        nodeIds: keptNodeIds.map((id) => new ObjectId(id)),
        mapIds: [...keptMapIds].sort().map((id) => new ObjectId(id)),
        nodePaths,
        tags,
        ...(options.includePathVersion ? { pathVersion: [...pathVersion.values()].sort((a, b) => a.id.localeCompare(b.id)) } : {}),
    };
}

/**
 * Hard gate for Wave 2 `schoolBank` / `hidden: false` (Q16):
 * Returns true iff `knowledgeNodeIds` contains at least one existing non-root node
 * belonging to a published (`public` or `teachers_only`) public mindmap.
 */
export async function hasPublishedPublicMindmapNode(knowledgeNodeIds: unknown): Promise<boolean> {
    await assertMindmapSchemaMigrated();
    if (!Array.isArray(knowledgeNodeIds) || !knowledgeNodeIds.length) return false;
    const candidateIds = new Map<string, ObjectId>();
    for (const raw of knowledgeNodeIds) {
        const hex = idString(raw);
        if (!hex || candidateIds.has(hex)) continue;
        candidateIds.set(hex, new ObjectId(hex));
    }
    if (!candidateIds.size) return false;
    const validHexes = await findPublishedPublicNonRootNodeHexes(candidateIds);
    return validHexes.size > 0;
}

/**
 * Batch hard gate for `schoolBank` / `hidden: false`:
 * Uses strictly 2 batch queries (`mindmap.nodes` + `mindmap.maps`) to return the set of `entry.id`
 * whose `knowledgeNodeIds` contains at least one non-root node in a published (`public` or `teachers_only`) public mindmap.
 */
export async function filterHasPublishedPublicMindmapNodes(
    entries: ReadonlyArray<{ id: string; knowledgeNodeIds?: ReadonlyArray<unknown> }>,
): Promise<Set<string>> {
    await assertMindmapSchemaMigrated();
    const result = new Set<string>();
    if (!entries.length) return result;
    const candidateIds = new Map<string, ObjectId>();
    const hexesByEntry: Array<{ id: string; hexes: string[] }> = [];
    for (const entry of entries) {
        const rawList = entry.knowledgeNodeIds;
        if (!Array.isArray(rawList) || !rawList.length) continue;
        const hexes: string[] = [];
        for (const raw of rawList) {
            const hex = idString(raw);
            if (!hex) continue;
            hexes.push(hex);
            if (!candidateIds.has(hex)) candidateIds.set(hex, new ObjectId(hex));
        }
        if (hexes.length) hexesByEntry.push({ id: entry.id, hexes });
    }
    if (!candidateIds.size) return result;
    const validHexes = await findPublishedPublicNonRootNodeHexes(candidateIds);
    for (const entry of hexesByEntry) {
        if (entry.hexes.some((hex) => validHexes.has(hex))) {
            result.add(entry.id);
        }
    }
    return result;
}

/** List selectable nodes across published public mindmaps (in map order + DFS tree order). */
export async function listPublishedPublicNodeOptions(options: {
    actor?: MindmapActor | null;
    includeDraft?: boolean;
    onlyPublic?: boolean;
} = {}): Promise<PublishedPublicNodeOption[]> {
    await assertMindmapSchemaMigrated();
    let visibilities: PublicMindmapVisibility[];
    if (options.onlyPublic === true) visibilities = ['public'];
    else if (options.includeDraft === true && canManagePublicMindmaps(options.actor ?? null)) {
        visibilities = ['public', 'teachers_only', 'draft'];
    } else {
        visibilities = ['public', 'teachers_only'];
    }
    const maps = await listPublicMindmaps({
        actor: options.actor ?? null,
        visibilities,
        schemaChecked: true,
    });
    if (!maps.length) return [];
    const mapIds = maps.map((m) => m._id);
    const rawNodes = await nodesColl
        .find({ mapId: { $in: mapIds } })
        .sort({ parentId: 1, order: 1, _id: 1 })
        .toArray();
    const nodesByMap = new Map<string, MindmapNodeDoc[]>();
    for (const raw of rawNodes) {
        const node = assertValidMindmapNodeDoc(raw, 'public');
        const key = node.mapId.toHexString();
        const list = nodesByMap.get(key) || [];
        list.push(node);
        nodesByMap.set(key, list);
    }

    const result: PublishedPublicNodeOption[] = [];
    for (const map of maps) {
        const mapHex = map._id.toHexString();
        const nodes = nodesByMap.get(mapHex) || [];
        const { byId } = indexMapTree(map, nodes);
        const childrenByParent = new Map<string, MindmapNodeDoc[]>();
        for (const node of nodes) {
            if (!node.parentId) continue;
            const parentHex = node.parentId.toHexString();
            const list = childrenByParent.get(parentHex) || [];
            list.push(node);
            childrenByParent.set(parentHex, list);
        }
        for (const siblings of childrenByParent.values()) {
            siblings.sort((a, b) => Number(a.order || 0) - Number(b.order || 0) || a._id.toHexString().localeCompare(b._id.toHexString()));
        }

        const visit = (node: MindmapNodeDoc, depth: number, ancestorLabels: string[], ancestorTags: string[]) => {
            const label = depth === 0 ? map.title : [...ancestorLabels, node.topic].join(' / ');
            const inheritedTags = [...ancestorTags];
            for (const tag of node.tags) {
                const normalized = tag.trim();
                if (normalized && !inheritedTags.includes(normalized)) inheritedTags.push(normalized);
            }
            result.push({
                id: node._id.toHexString(),
                mapId: mapHex,
                mapTitle: map.title,
                publicVisibility: map.publicVisibility,
                ownerUid: map.ownerUid ?? null,
                parentId: node.parentId ? node.parentId.toHexString() : null,
                topic: depth === 0 ? map.title : node.topic,
                label,
                tags: [...node.tags],
                inheritedTags,
                depth,
                order: node.order,
            });
            const nextLabels = depth === 0 ? [map.title] : [...ancestorLabels, node.topic];
            for (const child of childrenByParent.get(node._id.toHexString()) || []) {
                visit(child, depth + 1, nextLabels, inheritedTags);
            }
        };
        const root = byId.get(map.rootNodeId.toHexString());
        if (root) visit(root, 0, [], []);
    }
    return result;
}

/* ─── public node problem attachment, detachment, and batch migration ─── */

async function computeDerivedPublicTagsMap(nodeIds: readonly ObjectId[], session?: ClientSession): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (!nodeIds.length) return out;
    const uniqueHex = [...new Set(nodeIds.map((id) => id.toHexString()))];
    const matchedNodes = await nodesColl
        .find({ _id: { $in: uniqueHex.map((id) => new ObjectId(id)) } }, sessionOpt(session))
        .toArray();
    if (!matchedNodes.length) return out;
    const mapIds = [...new Set(matchedNodes.map((n) => n.mapId.toHexString()))].map((hex) => new ObjectId(hex));
    const rawMaps = await mapsColl.find({ _id: { $in: mapIds }, kind: 'public' } as any, sessionOpt(session)).toArray();
    const publicMaps = new Map<string, PublicMindmapDoc>();
    for (const rawMap of rawMaps) {
        const validated = assertValidMindmapDoc(rawMap);
        if (validated.kind === 'public') publicMaps.set(validated._id.toHexString(), validated);
    }
    const publicMapIds = [...publicMaps.values()].map((m) => m._id);
    if (!publicMapIds.length) return out;
    const allNodes = await nodesColl.find({ mapId: { $in: publicMapIds } }, sessionOpt(session)).toArray();
    const byMap = new Map<string, Map<string, MindmapNodeDoc>>();
    for (const rawNode of allNodes) {
        const validated = assertValidMindmapNodeDoc(rawNode, 'public');
        const mapHex = validated.mapId.toHexString();
        let byId = byMap.get(mapHex);
        if (!byId) {
            byId = new Map();
            byMap.set(mapHex, byId);
        }
        byId.set(validated._id.toHexString(), validated);
    }
    for (const node of matchedNodes) {
        const mapHex = node.mapId.toHexString();
        const map = publicMaps.get(mapHex);
        const byId = byMap.get(mapHex);
        if (!map || !byId) continue;
        const path = buildNodePathToRoot(assertValidMindmapNodeDoc(node, 'public'), byId, map.rootNodeId);
        const tags: string[] = [];
        for (const part of path) {
            for (const tag of part.tags) {
                const normalized = tag.trim();
                if (normalized && !tags.includes(normalized)) tags.push(normalized);
            }
        }
        out.set(node._id.toHexString(), tags);
    }
    return out;
}

function mergeRecomputedProblemTags(
    existingProblemTags: unknown,
    beforeNodeIds: readonly ObjectId[],
    afterNodeIds: readonly ObjectId[],
    tagsByNodeId: ReadonlyMap<string, string[]>,
): string[] {
    const oldKnowledgeTags = new Set<string>();
    for (const id of beforeNodeIds) {
        for (const tag of tagsByNodeId.get(id.toHexString()) || []) oldKnowledgeTags.add(tag);
    }
    const nextTags: string[] = [];
    for (const id of afterNodeIds) {
        for (const tag of tagsByNodeId.get(id.toHexString()) || []) {
            if (!nextTags.includes(tag)) nextTags.push(tag);
        }
    }
    if (Array.isArray(existingProblemTags)) {
        for (const raw of existingProblemTags) {
            if (typeof raw !== 'string') continue;
            const trimmed = raw.trim();
            if (!trimmed || oldKnowledgeTags.has(trimmed)) continue;
            if (!nextTags.includes(trimmed)) nextTags.push(trimmed);
        }
    }
    return nextTags;
}

/** Admin attaches a domain problem directly to a public mindmap node (`ProblemDoc.knowledgeNodeIds` + `tag`). */
export async function attachProblemToPublicNode(input: MutationContext & {
    nodeId: ObjectId | string;
    docId: number;
}): Promise<{ changed: boolean; docId: number; knowledgeNodeIds: ObjectId[]; tag: string[] }> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(input.actor);
    const nodeId = parseObjectId(input.nodeId, 'nodeId');
    if (typeof input.docId !== 'number' || !Number.isSafeInteger(input.docId) || input.docId < 1) {
        throw new MindmapRequestError(localizedErrorText`题目编号无效`);
    }

    const rawNode = await nodesColl.findOne({ _id: nodeId });
    if (!rawNode) throw new NotFoundError(localizedErrorText`导图节点`, nodeId.toHexString());
    const map = await getPublicMindmap(rawNode.mapId, { schemaChecked: true });
    if (!map) conflict(localizedErrorText`只能在公共导图节点上直接挂载规范题目`, 'not-public-map');
    if (rawNode.parentId === null || sameId(rawNode._id, map.rootNodeId)) {
        throw new MindmapRequestError(localizedErrorText`公共导图根节点不支持挂载题目`);
    }

    if (input.actor._aclFencedPids?.has(input.docId) === true) {
        throw new NotFoundError(localizedErrorText`题目`, String(input.docId));
    }
    const problemFilter: Record<string, unknown> = {
        domainId: input.domainId,
        docType: HYDRO_PROBLEM_DOCTYPE,
        docId: input.docId,
        ...(!isSystemAdmin(input.actor)
            ? { $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }] }
            : {}),
    };
    const pdoc = (await documentColl.findOne(problemFilter, {
        projection: {
            domainId: 1,
            docId: 1,
            pid: 1,
            title: 1,
            hidden: 1,
            archivedAt: 1,
            authoringMode: 1,
            schoolBank: 1,
            tag: 1,
            knowledgeNodeIds: 1,
            'managedAuthoring.selectedMindmapNodeIds': 1,
        },
    })) as ReferencingProblemDocument | null;
    if (!pdoc) throw new NotFoundError(localizedErrorText`题目`, String(input.docId));
    if (pdoc.archivedAt != null) throw new MindmapRequestError(localizedErrorText`已归档题目不能挂载到导图节点`);

    const isManaged = pdoc.authoringMode === 'managed';
    const existingIds = parseStoredObjectIds(pdoc.knowledgeNodeIds);
    const existingManagedIds = isManaged ? parseStoredObjectIds(pdoc.managedAuthoring?.selectedMindmapNodeIds) : [];
    const inKnowledge = existingIds.some((id) => id.equals(nodeId));
    const inManaged = !isManaged || existingManagedIds.some((id) => id.equals(nodeId));
    if (inKnowledge && inManaged) {
        return {
            changed: false,
            docId: pdoc.docId,
            knowledgeNodeIds: existingIds,
            tag: Array.isArray(pdoc.tag) ? pdoc.tag.filter((t): t is string => typeof t === 'string') : [],
        };
    }

    const nextIds = dedupeObjectIds([...existingIds, nodeId]);
    const nextManagedIds = isManaged ? dedupeObjectIds([...existingManagedIds, ...nextIds]) : [];
    const tagsByNode = await computeDerivedPublicTagsMap(dedupeObjectIds([...existingIds, ...nextIds]));
    const nextTags = mergeRecomputedProblemTags(pdoc.tag, existingIds, nextIds, tagsByNode);

    const $set: Record<string, unknown> = { knowledgeNodeIds: nextIds, tag: nextTags };
    if (isManaged) {
        $set['managedAuthoring.selectedMindmapNodeIds'] = nextManagedIds;
    }
    await documentColl.updateOne(
        { domainId: input.domainId, docType: HYDRO_PROBLEM_DOCTYPE, docId: pdoc.docId },
        { $set, $unset: { knowledgeMapId: '' } },
    );
    await recordOplog({
        type: 'mindmap.public.node-problem.attach',
        domainId: input.domainId,
        operator: input.actor._id,
        mapId: map._id,
        nodeId,
        docId: pdoc.docId,
        beforeNodeIds: existingIds.map((id) => id.toHexString()),
        afterNodeIds: nextIds.map((id) => id.toHexString()),
        time: new Date(),
    });
    return { changed: true, docId: pdoc.docId, knowledgeNodeIds: nextIds, tag: nextTags };
}

/**
 * Admin detaches a domain problem from a public mindmap node.
 * Reverse protection (Q16): public or `schoolBank` problems MUST retain at least 1 published public node!
 */
export async function detachProblemFromPublicNode(input: MutationContext & {
    nodeId: ObjectId | string;
    docId: number;
}): Promise<{ changed: boolean; docId: number; knowledgeNodeIds: ObjectId[]; tag: string[] }> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(input.actor);
    const nodeId = parseObjectId(input.nodeId, 'nodeId');
    if (typeof input.docId !== 'number' || !Number.isSafeInteger(input.docId) || input.docId < 1) {
        throw new MindmapRequestError(localizedErrorText`题目编号无效`);
    }

    const rawNode = await nodesColl.findOne({ _id: nodeId });
    if (!rawNode) throw new NotFoundError(localizedErrorText`导图节点`, nodeId.toHexString());
    const map = await getPublicMindmap(rawNode.mapId, { schemaChecked: true });
    if (!map) conflict(localizedErrorText`只能在公共导图节点上卸载规范题目`, 'not-public-map');

    if (input.actor._aclFencedPids?.has(input.docId) === true) {
        throw new NotFoundError(localizedErrorText`题目`, String(input.docId));
    }
    const problemFilter: Record<string, unknown> = {
        domainId: input.domainId,
        docType: HYDRO_PROBLEM_DOCTYPE,
        docId: input.docId,
        ...(!isSystemAdmin(input.actor)
            ? { $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }] }
            : {}),
    };
    const pdoc = (await documentColl.findOne(problemFilter, {
        projection: {
            domainId: 1,
            docId: 1,
            pid: 1,
            title: 1,
            hidden: 1,
            archivedAt: 1,
            authoringMode: 1,
            schoolBank: 1,
            tag: 1,
            knowledgeNodeIds: 1,
            'managedAuthoring.selectedMindmapNodeIds': 1,
        },
    })) as ReferencingProblemDocument | null;
    if (!pdoc) throw new NotFoundError(localizedErrorText`题目`, String(input.docId));

    const isManaged = pdoc.authoringMode === 'managed';
    const existingIds = parseStoredObjectIds(pdoc.knowledgeNodeIds);
    const existingManagedIds = isManaged ? parseStoredObjectIds(pdoc.managedAuthoring?.selectedMindmapNodeIds) : [];
    const inKnowledge = existingIds.some((id) => id.equals(nodeId));
    const inManaged = isManaged && existingManagedIds.some((id) => id.equals(nodeId));
    if (!inKnowledge && !inManaged) {
        return {
            changed: false,
            docId: pdoc.docId,
            knowledgeNodeIds: existingIds,
            tag: Array.isArray(pdoc.tag) ? pdoc.tag.filter((t): t is string => typeof t === 'string') : [],
        };
    }

    const remainingIds = existingIds.filter((id) => !id.equals(nodeId));
    const remainingManagedIds = isManaged ? existingManagedIds.filter((id) => !id.equals(nodeId)) : [];
    if (isProtectedPublicProblem(pdoc)) {
        const checkIds =
            pdoc.hidden !== true || pdoc.schoolBank?.sharedAt != null || !isManaged ? remainingIds : remainingManagedIds;
        const stillHasPublished = await hasPublishedPublicMindmapNode(checkIds);
        if (!stillHasPublished) {
            conflict(
                localizedErrorText`已公开或已加入学校题库的题目至少需保留 1 个已发布公共导图节点，不能移除最后一个节点`,
                'last-published-public-node',
                visibleProblemSummaries([pdoc], input.actor),
            );
        }
    }

    const tagsByNode = inKnowledge ? await computeDerivedPublicTagsMap(existingIds) : new Map<string, string[]>();
    const nextTags = inKnowledge
        ? mergeRecomputedProblemTags(pdoc.tag, existingIds, remainingIds, tagsByNode)
        : (Array.isArray(pdoc.tag) ? pdoc.tag.filter((t): t is string => typeof t === 'string') : []);

    const $set: Record<string, unknown> = { knowledgeNodeIds: remainingIds, tag: nextTags };
    if (isManaged) {
        $set['managedAuthoring.selectedMindmapNodeIds'] = remainingManagedIds;
    }
    await documentColl.updateOne(
        { domainId: input.domainId, docType: HYDRO_PROBLEM_DOCTYPE, docId: pdoc.docId },
        { $set, $unset: { knowledgeMapId: '' } },
    );
    await recordOplog({
        type: 'mindmap.public.node-problem.detach',
        domainId: input.domainId,
        operator: input.actor._id,
        mapId: map._id,
        nodeId,
        docId: pdoc.docId,
        beforeNodeIds: existingIds.map((id) => id.toHexString()),
        afterNodeIds: remainingIds.map((id) => id.toHexString()),
        time: new Date(),
    });
    return { changed: true, docId: pdoc.docId, knowledgeNodeIds: remainingIds, tag: nextTags };
}

/**
 * Batch migrate all problems mounted on `fromNodeId` to `toNodeId` across public maps,
 * atomically updating `knowledgeNodeIds`, `managedAuthoring.selectedMindmapNodeIds`, and recomputing `tag`.
 */
export async function migratePublicNodeProblems(
    fromNodeIdInput: ObjectId | string,
    toNodeIdInput: ObjectId | string,
    actor: MindmapActor,
    options: { domainId?: string; scopeDomainId?: string } = {},
): Promise<{
    fromNodeId: string;
    toNodeId: string;
    migratedCount: number;
    problems: ProblemSummary[];
}> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(actor);
    const fromNodeId = parseObjectId(fromNodeIdInput, 'fromNodeId');
    const toNodeId = parseObjectId(toNodeIdInput, 'toNodeId');
    if (fromNodeId.equals(toNodeId)) {
        throw new MindmapRequestError(localizedErrorText`源节点与目标节点不能相同`);
    }

    const [rawFrom, rawTo] = await Promise.all([nodesColl.findOne({ _id: fromNodeId }), nodesColl.findOne({ _id: toNodeId })]);
    if (!rawFrom) throw new NotFoundError(localizedErrorText`源导图节点`, fromNodeId.toHexString());
    if (!rawTo) throw new NotFoundError(localizedErrorText`目标导图节点`, toNodeId.toHexString());
    const [fromMap, toMap] = await Promise.all([
        getPublicMindmap(rawFrom.mapId, { schemaChecked: true }),
        getPublicMindmap(rawTo.mapId, { schemaChecked: true }),
    ]);
    if (!fromMap || !toMap) {
        conflict(localizedErrorText`只能在公共导图节点之间批量迁移题目`, 'not-public-map');
    }
    if (rawTo.parentId === null || sameId(rawTo._id, toMap.rootNodeId)) {
        throw new MindmapRequestError(localizedErrorText`不能将题目迁移到公共导图根节点`);
    }

    const migrated = await withMindmapTransaction(async (session) => {
        const filter: Record<string, unknown> = {
            docType: HYDRO_PROBLEM_DOCTYPE,
            ...(options.scopeDomainId ? { domainId: options.scopeDomainId } : {}),
            $or: [{ knowledgeNodeIds: fromNodeId }, { 'managedAuthoring.selectedMindmapNodeIds': fromNodeId }],
        };
        const problems = (await documentColl
            .find(filter, sessionOpt(session))
            .project({
                domainId: 1,
                docId: 1,
                pid: 1,
                title: 1,
                hidden: 1,
                archivedAt: 1,
                schoolBank: 1,
                tag: 1,
                knowledgeNodeIds: 1,
                'managedAuthoring.selectedMindmapNodeIds': 1,
            })
            .toArray()) as ReferencingProblemDocument[];
        if (!problems.length) return [] as ProblemSummary[];

        const replaceIds = (rawList: unknown[] | undefined): ObjectId[] => {
            if (!Array.isArray(rawList)) return [];
            const seen = new Set<string>();
            const next: ObjectId[] = [];
            for (const item of rawList) {
                const hex = idString(item);
                if (!hex) continue;
                const mappedHex = hex === fromNodeId.toHexString() ? toNodeId.toHexString() : hex;
                if (seen.has(mappedHex)) continue;
                seen.add(mappedHex);
                next.push(new ObjectId(mappedHex));
            }
            return next;
        };

        const allReferencedIds = new Map<string, ObjectId>();
        allReferencedIds.set(fromNodeId.toHexString(), fromNodeId);
        allReferencedIds.set(toNodeId.toHexString(), toNodeId);
        for (const problem of problems) {
            for (const hex of referencedNodeIdsOfProblem(problem)) {
                allReferencedIds.set(hex, new ObjectId(hex));
            }
        }

        // If destination map is draft, verify no protected problem loses its last published public node (2 batch queries, zero N+1)!
        if (!isPublishedPublicMindmap(toMap)) {
            const publishedNodeHexes = await findPublishedPublicNonRootNodeHexes(allReferencedIds, session);
            const blocked: ReferencingProblemDocument[] = [];
            for (const problem of problems) {
                if (!isProtectedPublicProblem(problem)) continue;
                const nextIds =
                    problem.hidden !== true || problem.schoolBank?.sharedAt != null
                        ? replaceIds(problem.knowledgeNodeIds)
                        : replaceIds(problem.managedAuthoring?.selectedMindmapNodeIds);
                const stillPublished = nextIds.some((id) => publishedNodeHexes.has(id.toHexString()));
                if (!stillPublished) blocked.push(problem);
            }
            if (blocked.length) {
                conflict(
                    localizedErrorText`目标导图处于草稿状态，无法接收无其他已发布节点的公开题或学校题库题`,
                    'target-map-is-draft',
                    visibleProblemSummaries(blocked, actor),
                );
            }
        }

        const tagsByNode = await computeDerivedPublicTagsMap([...allReferencedIds.values()], session);
        const summaries: ProblemSummary[] = [];

        for (const problem of problems) {
            const beforeKnowledgeIds = parseStoredObjectIds(problem.knowledgeNodeIds);
            const hasInKnowledge = beforeKnowledgeIds.some((id) => id.equals(fromNodeId));
            const afterKnowledgeIds = hasInKnowledge ? replaceIds(problem.knowledgeNodeIds) : beforeKnowledgeIds;
            const beforeManagedIds = Array.isArray(problem.managedAuthoring?.selectedMindmapNodeIds)
                ? problem.managedAuthoring!.selectedMindmapNodeIds!
                : null;
            const hasInManaged = Boolean(beforeManagedIds && beforeManagedIds.some((id) => sameId(id, fromNodeId)));

            const $set: Record<string, unknown> = {};
            if (hasInKnowledge) {
                $set.knowledgeNodeIds = afterKnowledgeIds;
                $set.tag = mergeRecomputedProblemTags(problem.tag, beforeKnowledgeIds, afterKnowledgeIds, tagsByNode);
            }
            if (hasInManaged) {
                $set['managedAuthoring.selectedMindmapNodeIds'] = replaceIds(beforeManagedIds!);
            }
            if (!Object.keys($set).length) continue;

            await documentColl.updateOne(
                { domainId: problem.domainId, docType: HYDRO_PROBLEM_DOCTYPE, docId: problem.docId },
                { $set, $unset: { knowledgeMapId: '' } },
                sessionOpt(session),
            );
            summaries.push(asProblemSummary(problem));
        }
        return summaries;
    });

    await recordOplog({
        type: 'mindmap.public.migrate-node-problems',
        domainId: options.domainId || 'system',
        operator: actor._id,
        fromMapId: fromMap._id,
        toMapId: toMap._id,
        fromNodeId,
        toNodeId,
        migratedCount: migrated.length,
        problems: migrated.map((p) => ({ domainId: p.domainId, docId: p.docId })),
        time: new Date(),
    });
    logger.info(
        'Mindmap public migrate problems domain=%s actor=%d from=%s to=%s count=%d result=success',
        options.domainId || 'system',
        actor._id,
        fromNodeId.toHexString(),
        toNodeId.toHexString(),
        migrated.length,
    );
    const visibleMigrated = redactVisibleSummaries(migrated, actor);
    return {
        fromNodeId: fromNodeId.toHexString(),
        toNodeId: toNodeId.toHexString(),
        migratedCount: visibleMigrated.length,
        problems: visibleMigrated,
    };
}

/* ─── teacher node pointer problem operations ─── */

export async function setTeacherNodeProblems(input: NodeMutationContext & {
    nodeId: ObjectId | string;
    expectedUpdatedAt: Date;
    problemDocIds: unknown;
}): Promise<MindmapNodeDoc> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const nodeId = parseObjectId(input.nodeId, 'nodeId');
    const initialMap = input.loadedMap ?? (await getTeacherMindmap(input.domainId, mapId, { schemaChecked: true }));
    if (!initialMap || initialMap.kind !== 'teacher' || initialMap.domainId !== input.domainId) {
        conflict(localizedErrorText`教师导图不存在，请刷新后重试`, 'map-missing');
    }
    requireTeacherEditor(input.actor, initialMap, input.domainId);

    const nextDocIds = canonicalTeacherProblemDocIds(input.problemDocIds);
    nextVersion(input.expectedMapUpdatedAt);
    const nextNodeUpdatedAt = nextVersion(input.expectedUpdatedAt);

    const existingNode = await nodesColl.findOne({ _id: nodeId, mapId });
    if (!existingNode) await staleOrMissingNode(mapId, nodeId);
    const validatedNode = assertValidMindmapNodeDoc(existingNode, 'teacher');
    const existingSet = new Set(validatedNode.problemDocIds ?? []);
    const added = nextDocIds.filter((docId) => !existingSet.has(docId));
    if (added.length) {
        const selectable = await findSelectableProblemDocIds(input.domainId, input.actor, added);
        const rejected = added.filter((docId) => !selectable.has(docId));
        if (rejected.length) {
            throw new MindmapRequestError(localizedErrorText`部分题目不存在、已归档或无选用权限：${rejected.join('、')}`);
        }
    }

    const { node, mapVersion } = await withMindmapTransaction(async (session) => {
        const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
        let updatedNode: MindmapNodeDoc | null;
        try {
            updatedNode = await nodesColl.findOneAndUpdate(
                { _id: nodeId, mapId, updatedAt: input.expectedUpdatedAt },
                { $set: { problemDocIds: nextDocIds, updatedAt: nextNodeUpdatedAt } },
                { returnDocument: 'after', ...sessionOpt(session) },
            );
            if (!updatedNode) await staleOrMissingNode(mapId, nodeId, session);
        } catch (error) {
            if (!session) {
                await rollbackTimestamp(mapsColl, { _id: mapId, updatedAt: nextMapVersion }, input.expectedMapUpdatedAt, 'setTeacherNodeProblems');
            }
            throw error;
        }
        return { node: assertValidMindmapNodeDoc(updatedNode, 'teacher'), mapVersion: nextMapVersion };
    });

    input.onVersions?.({ mapUpdatedAt: mapVersion });
    logger.info(
        'Mindmap teacher node problems set domain=%s actor=%d map=%s node=%s count=%d result=success',
        input.domainId,
        input.actor._id,
        mapId.toHexString(),
        nodeId.toHexString(),
        nextDocIds.length,
    );
    return node;
}

export async function addTeacherNodeProblems(input: NodeMutationContext & {
    nodeId: ObjectId | string;
    expectedUpdatedAt: Date;
    problemDocIds: unknown;
}): Promise<MindmapNodeDoc> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const nodeId = parseObjectId(input.nodeId, 'nodeId');
    const initialMap = input.loadedMap ?? (await getTeacherMindmap(input.domainId, mapId, { schemaChecked: true }));
    if (!initialMap || initialMap.kind !== 'teacher' || initialMap.domainId !== input.domainId) {
        conflict(localizedErrorText`教师导图不存在，请刷新后重试`, 'map-missing');
    }
    requireTeacherEditor(input.actor, initialMap, input.domainId);

    const toAdd = canonicalTeacherProblemDocIds(input.problemDocIds);
    const existingNode = await nodesColl.findOne({ _id: nodeId, mapId });
    if (!existingNode) await staleOrMissingNode(mapId, nodeId);
    const validated = assertValidMindmapNodeDoc(existingNode, 'teacher');
    const merged = [...(validated.problemDocIds ?? [])];
    for (const docId of toAdd) {
        if (!merged.includes(docId)) merged.push(docId);
    }
    if (merged.length > MAX_TEACHER_NODE_PROBLEMS) {
        throw new MindmapRequestError(localizedErrorText`单个节点最多挂载 ${MAX_TEACHER_NODE_PROBLEMS} 道题`);
    }
    return await setTeacherNodeProblems({
        ...input,
        loadedMap: initialMap,
        problemDocIds: merged,
    });
}

export async function removeTeacherNodeProblem(input: NodeMutationContext & {
    nodeId: ObjectId | string;
    expectedUpdatedAt: Date;
    docId: number;
}): Promise<MindmapNodeDoc> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const nodeId = parseObjectId(input.nodeId, 'nodeId');
    const initialMap = input.loadedMap ?? (await getTeacherMindmap(input.domainId, mapId, { schemaChecked: true }));
    if (!initialMap || initialMap.kind !== 'teacher' || initialMap.domainId !== input.domainId) {
        conflict(localizedErrorText`教师导图不存在，请刷新后重试`, 'map-missing');
    }
    requireTeacherEditor(input.actor, initialMap, input.domainId);

    if (typeof input.docId !== 'number' || !Number.isSafeInteger(input.docId) || input.docId < 1) {
        throw new MindmapRequestError(localizedErrorText`题目编号无效`);
    }
    const existingNode = await nodesColl.findOne({ _id: nodeId, mapId });
    if (!existingNode) await staleOrMissingNode(mapId, nodeId);
    const validated = assertValidMindmapNodeDoc(existingNode, 'teacher');
    const remaining = (validated.problemDocIds ?? []).filter((id) => id !== input.docId);
    return await setTeacherNodeProblems({
        ...input,
        loadedMap: initialMap,
        problemDocIds: remaining,
    });
}

export async function cleanInvalidTeacherNodeProblems(input: NodeMutationContext & {
    nodeId: ObjectId | string | 'all';
    expectedUpdatedAt?: Date;
}): Promise<{ node?: MindmapNodeDoc; removedDocIds: number[]; updatedNodeIds: string[] }> {
    await assertMindmapSchemaMigrated();
    const mapId = parseObjectId(input.mapId, 'mapId');
    const map = await getTeacherMindmap(input.domainId, mapId, { schemaChecked: true });
    if (!map) conflict(localizedErrorText`教师导图不存在，请刷新后重试`, 'map-missing');
    requireTeacherEditor(input.actor, map, input.domainId);

    if (input.nodeId === 'all') {
        nextVersion(input.expectedMapUpdatedAt);
        const allNodes = await listAllNodes(map._id, map);
        const allDocIds = new Set<number>();
        for (const node of allNodes) {
            for (const docId of node.problemDocIds ?? []) allDocIds.add(docId);
        }
        const selectable = await findSelectableProblemDocIds(input.domainId, input.actor, [...allDocIds]);
        const dirtyNodes = allNodes
            .map((node) => {
                const current = node.problemDocIds ?? [];
                const kept = current.filter((id) => selectable.has(id));
                const removed = current.filter((id) => !selectable.has(id));
                return { node, kept, removed };
            })
            .filter((entry) => entry.removed.length > 0);
        if (!dirtyNodes.length) {
            return { removedDocIds: [], updatedNodeIds: [] };
        }
        const removedDocIds = [...new Set(dirtyNodes.flatMap((entry) => entry.removed))];
        const updatedNodeIds: string[] = [];
        const mapVersion = await withMindmapTransaction(async (session) => {
            const nextMapVersion = await bumpMapVersion(mapId, input.expectedMapUpdatedAt, session);
            for (const entry of dirtyNodes) {
                const nodeNextUpdatedAt = nextVersion(entry.node.updatedAt);
                const res = await nodesColl.updateOne(
                    { _id: entry.node._id, mapId, updatedAt: entry.node.updatedAt },
                    { $set: { problemDocIds: entry.kept, updatedAt: nodeNextUpdatedAt } },
                    sessionOpt(session),
                );
                if (res.matchedCount !== 1) await staleOrMissingNode(mapId, entry.node._id, session);
                updatedNodeIds.push(entry.node._id.toHexString());
            }
            return nextMapVersion;
        });
        input.onVersions?.({ mapUpdatedAt: mapVersion });
        return { removedDocIds, updatedNodeIds };
    }

    if (!input.expectedUpdatedAt) {
        throw new MindmapRequestError(localizedErrorText`expectedUpdatedAt 必填`);
    }
    const nodeId = parseObjectId(input.nodeId, 'nodeId');
    const existingNode = await nodesColl.findOne({ _id: nodeId, mapId });
    if (!existingNode) await staleOrMissingNode(mapId, nodeId);
    const validated = assertValidMindmapNodeDoc(existingNode, 'teacher');
    const currentIds = validated.problemDocIds ?? [];
    const selectable = await findSelectableProblemDocIds(input.domainId, input.actor, currentIds);
    const kept = currentIds.filter((id) => selectable.has(id));
    const removedDocIds = currentIds.filter((id) => !selectable.has(id));
    const node = await setTeacherNodeProblems({
        ...input,
        nodeId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        loadedMap: map,
        problemDocIds: kept,
    });
    return { node, removedDocIds, updatedNodeIds: removedDocIds.length ? [node._id.toHexString()] : [] };
}

/* ─── problem listing, reference counts, and admin search ─── */

export async function getPublicNodeReferenceCounts(
    domainId: string,
    mapIdValue: ObjectId | string,
    nodes: MindmapNodeDoc[],
    loadedMap?: PublicMindmapDoc,
): Promise<Record<string, number>> {
    const map = loadedMap ?? (await getPublicMindmap(mapIdValue));
    if (!map) throw new Error(`mindmap reference count received unknown public map map=${String(mapIdValue)}`);
    const byId = new Map(nodes.map((node) => [node._id.toHexString(), node]));
    const counts: Record<string, number> = {};
    for (const node of nodes) counts[node._id.toHexString()] = 0;
    if (!nodes.length) return counts;

    const refs = await findProtectedPublicNodeReferences(
        nodes.map((node) => node._id),
        domainId || undefined,
    );
    const direct = new Map<string, Set<string>>();
    for (const problem of refs) {
        const key = `${problem.domainId}:${problem.docId}`;
        for (const selectedId of referencedNodeIdsOfProblem(problem)) {
            if (!byId.has(selectedId)) continue;
            const set = direct.get(key) ?? new Set<string>();
            set.add(selectedId);
            direct.set(key, set);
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

export interface LoadedNodeScope {
    map: MindmapDoc;
    node: MindmapNodeDoc;
    subtreeNodes: MindmapNodeDoc[];
}

export async function loadNodeScope(mapId: ObjectId, nodeId: ObjectId, loadedMap?: MindmapDoc): Promise<LoadedNodeScope> {
    const map = loadedMap ?? (await getMindmapById(mapId));
    if (!map) throw new NotFoundError(localizedErrorText`导图`, mapId.toHexString());
    const allNodes = await listAllNodes(map._id, map);
    const { byId, children } = indexMapTree(map, allNodes);
    const id = nodeId.toHexString();
    const node = byId.get(id);
    if (!node) throw new NotFoundError(localizedErrorText`导图节点`, id);
    return {
        map,
        node,
        subtreeNodes: [...descendantsOf(id, children)].map((key) => byId.get(key)!),
    };
}

/** Public map problem list for a node or subtree. */
export async function listPublicNodeProblems(
    domainId: string,
    scope: LoadedNodeScope,
    options: { includeHidden?: boolean; mode?: 'public' | 'admin'; actor?: MindmapActor | null; includeDescendants?: boolean } = {},
): Promise<PanelProblem[]> {
    if (scope.map.kind !== 'public') throw new Error(`expected public map got ${scope.map.kind}`);
    const targetNodes = options.includeDescendants === false ? [scope.node] : scope.subtreeNodes;
    const nodeIds = targetNodes.map((n) => n._id);
    const isAdminMode = options.mode === 'admin' || options.includeHidden === true;
    const isSuperAdmin = Boolean(options.actor && isSystemAdmin(options.actor));
    const fenced = options.actor?._aclFencedPids?.size
        ? Array.from(options.actor._aclFencedPids).sort((a, b) => a - b)
        : [];
    const clauses: Record<string, unknown>[] = [
        {
            docType: HYDRO_PROBLEM_DOCTYPE,
            domainId,
            archivedAt: { $exists: false },
        },
        {
            $or: [{ knowledgeNodeIds: { $in: nodeIds } }, { 'managedAuthoring.selectedMindmapNodeIds': { $in: nodeIds } }],
        },
    ];
    if (isAdminMode) {
        if (!isSuperAdmin) {
            clauses.push({ $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }] });
        }
    } else {
        clauses.push({ hidden: { $ne: true } });
    }
    if (fenced.length) {
        clauses.push({ docId: { $nin: fenced } });
    }
    const docs = await documentColl
        .find({ $and: clauses })
        .project({
            domainId: 1,
            pid: 1,
            docId: 1,
            title: 1,
            hidden: 1,
            schoolBank: 1,
            owner: 1,
            nSubmit: 1,
            nAccept: 1,
        })
        .toArray();
    return docs.map((doc: any) => ({
        ...asProblemSummary(doc),
        owner: typeof doc.owner === 'number' ? doc.owner : undefined,
        nSubmit: doc.nSubmit || 0,
        nAccept: doc.nAccept || 0,
        difficulty: difficultyOf(doc),
    }));
}

/**
 * Teacher map problem list with live caller ACL filtering.
 * - `mode: 'editor'` (owner only): returns every pointer in exact node order with status `ok | unshared | archived | deleted`
 *   (strictly redacting title/pid of `unshared` / `deleted` / unauthorized archived problems!).
 * - `mode: 'visible'` (student / compose / read-only): returns ONLY currently viewable unarchived problems.
 */
export async function listTeacherNodeProblems(input: {
    domainId: string;
    actor: MindmapActor | null;
    scope: LoadedNodeScope;
    mode: 'editor' | 'visible';
    includeDescendants?: boolean;
}): Promise<TeacherNodeProblemItem[]> {
    if (input.scope.map.kind !== 'teacher') throw new Error(`expected teacher map got ${input.scope.map.kind}`);
    if (input.scope.map.domainId !== input.domainId) return [];

    const orderedDocIds: number[] = [];
    const seen = new Set<number>();
    const sourceNodes = input.mode === 'editor' || input.includeDescendants === false
        ? [input.scope.node]
        : input.scope.subtreeNodes;
    for (const node of sourceNodes) {
        for (const docId of node.problemDocIds ?? []) {
            if (seen.has(docId)) continue;
            seen.add(docId);
            orderedDocIds.push(docId);
        }
    }
    if (!orderedDocIds.length) return [];

    const docs = await documentColl
        .find({
            domainId: input.domainId,
            docType: HYDRO_PROBLEM_DOCTYPE,
            docId: { $in: orderedDocIds },
        })
        .project({
            domainId: 1,
            docId: 1,
            pid: 1,
            title: 1,
            hidden: 1,
            archivedAt: 1,
            schoolBank: 1,
            knowledgeNodeIds: 1,
            owner: 1,
            authoringMode: 1,
            nSubmit: 1,
            nAccept: 1,
        })
        .toArray();
    const byDocId = new Map<number, any>(docs.map((doc: any) => [doc.docId, doc]));

    if (input.mode === 'editor') {
        const selectable = input.actor
            ? await findSelectableProblemDocIds(input.domainId, input.actor, orderedDocIds)
            : new Set<number>();

        // Batch-resolve which ok problems already mount >=1 published public mindmap node
        const candidatePublicNodeIds = new Map<string, ObjectId>();
        for (const docId of orderedDocIds) {
            if (!selectable.has(docId)) continue;
            const doc = byDocId.get(docId);
            if (!doc || doc.archivedAt != null || !Array.isArray(doc.knowledgeNodeIds)) continue;
            for (const raw of doc.knowledgeNodeIds) {
                const hex = idString(raw);
                if (hex) candidatePublicNodeIds.set(hex, new ObjectId(hex));
            }
        }
        const publishedNodeHexSet = await findPublishedPublicNonRootNodeHexes(candidatePublicNodeIds);

        return orderedDocIds.map((docId): TeacherNodeProblemItem => {
            const doc = byDocId.get(docId);
            if (!doc) return { docId, status: 'deleted' };
            if (doc.archivedAt != null) {
                const canSeeArchivedMeta = Boolean(
                    doc.hidden !== true ||
                    (input.actor && (doc.owner === input.actor._id || isSystemAdmin(input.actor))),
                );
                if (!canSeeArchivedMeta) return { docId, status: 'unshared' };
                return {
                    docId,
                    status: 'archived',
                    domainId: doc.domainId,
                    pid: String(doc.pid || doc.docId),
                    title: doc.title || '(无标题)',
                    hidden: doc.hidden === true,
                };
            }
            if (!selectable.has(docId)) {
                return { docId, status: 'unshared' };
            }
            const hasPublishedPublicNode = Array.isArray(doc.knowledgeNodeIds)
                && doc.knowledgeNodeIds.some((raw: unknown) => {
                    const hex = idString(raw);
                    return Boolean(hex && publishedNodeHexSet.has(hex));
                });
            const canToggleSchoolBank = Boolean(
                input.actor
                && (isSystemAdmin(input.actor) || (doc.owner === input.actor._id && doc.authoringMode !== 'managed')),
            );
            return {
                docId,
                status: 'ok',
                domainId: doc.domainId,
                pid: String(doc.pid || doc.docId),
                title: doc.title || '(无标题)',
                hidden: doc.hidden === true,
                inSchoolBank: Boolean(doc.schoolBank?.sharedAt),
                hasPublishedPublicNode,
                canToggleSchoolBank,
                owner: typeof doc.owner === 'number' ? doc.owner : undefined,
                nSubmit: doc.nSubmit || 0,
                nAccept: doc.nAccept || 0,
                difficulty: difficultyOf(doc),
            };
        });
    }

    // Visible mode: student / read-only / compose
    const selectableForStaff = input.actor && hasValidActorId(input.actor)
        ? await findSelectableProblemDocIds(input.domainId, input.actor, orderedDocIds)
        : new Set<number>();
    const visibleItems: TeacherNodeProblemItem[] = [];
    for (const docId of orderedDocIds) {
        const doc = byDocId.get(docId);
        if (!doc || doc.archivedAt != null) continue;
        const allowed = selectableForStaff.has(docId) || canActorViewProblemDoc(input.actor, doc, input.domainId);
        if (!allowed) continue;
        visibleItems.push({
            docId,
            status: 'ok',
            domainId: doc.domainId,
            pid: String(doc.pid || doc.docId),
            title: doc.title || '(无标题)',
            hidden: doc.hidden === true,
            inSchoolBank: Boolean(doc.schoolBank?.sharedAt),
            owner: typeof doc.owner === 'number' ? doc.owner : undefined,
            nSubmit: doc.nSubmit || 0,
            nAccept: doc.nAccept || 0,
            difficulty: difficultyOf(doc),
        });
    }
    return visibleItems;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function searchProblemsForPublicAdmin(
    domainId: string,
    actor: MindmapActor,
    query: unknown,
): Promise<ProblemSummary[]> {
    await assertMindmapSchemaMigrated();
    requirePublicManager(actor);
    if (typeof query !== 'string') throw new MindmapRequestError(localizedErrorText`搜索关键词无效`);
    const q = query.trim();
    if (!q) return [];
    if (q.length > 80) throw new MindmapRequestError(localizedErrorText`搜索关键词不能超过 80 个字符`);
    const regex = new RegExp(escapeRegExp(q), 'i');
    const numeric = Number(q);
    const searchClauses: Record<string, unknown>[] = [{ pid: regex }, { title: regex }];
    if (Number.isSafeInteger(numeric) && numeric > 0) searchClauses.unshift({ docId: numeric });
    const fenced = actor._aclFencedPids?.size
        ? Array.from(actor._aclFencedPids).sort((a, b) => a - b)
        : [];
    const clauses: Record<string, unknown>[] = [
        { domainId, docType: HYDRO_PROBLEM_DOCTYPE, archivedAt: { $exists: false } },
        { $or: searchClauses },
    ];
    if (!isSystemAdmin(actor)) {
        clauses.push({ $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }] });
    }
    if (fenced.length) {
        clauses.push({ docId: { $nin: fenced } });
    }
    const docs = await documentColl
        .find({ $and: clauses })
        .project({ domainId: 1, docId: 1, pid: 1, title: 1, hidden: 1, schoolBank: 1 })
        .limit(20)
        .toArray();
    return docs.map(asProblemSummary).sort((left, right) => left.pid.localeCompare(right.pid, 'zh-CN', { numeric: true }));
}

export async function searchProblemsForTeacherSelection(
    domainId: string,
    actor: MindmapActor,
    query: unknown,
): Promise<ProblemSummary[]> {
    await assertMindmapSchemaMigrated();
    if (typeof query !== 'string') throw new MindmapRequestError(localizedErrorText`搜索关键词无效`);
    const q = query.trim();
    if (!q) return [];
    if (q.length > 80) throw new MindmapRequestError(localizedErrorText`搜索关键词不能超过 80 个字符`);
    const regex = new RegExp(escapeRegExp(q), 'i');
    const numeric = Number(q);
    const clauses: Record<string, unknown>[] = [{ pid: regex }, { title: regex }];
    if (Number.isSafeInteger(numeric) && numeric > 0) clauses.unshift({ docId: numeric });
    const scope = resolveContainerSelectionScope(actor, domainId);
    const docs = await documentColl
        .find({
            $and: [
                { domainId, docType: HYDRO_PROBLEM_DOCTYPE, archivedAt: { $exists: false }, $or: clauses },
                scope,
            ],
        })
        .project({ domainId: 1, docId: 1, pid: 1, title: 1, hidden: 1, schoolBank: 1 })
        .limit(20)
        .toArray();
    return docs.map(asProblemSummary).sort((left, right) => left.pid.localeCompare(right.pid, 'zh-CN', { numeric: true }));
}
