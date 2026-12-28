/**
 * Routes for the merged knowledge graph: the public course browser, the
 * course-node editor, and the administrator workspace.
 */
import { Logger } from '@hydrooj/utils';
import type { Context } from 'hydrooj';
import {
    Handler,
    localizedErrorText,
    NotFoundError,
    ObjectId,
    param,
    PermissionError,
    PRIV,
    PrivilegeError,
    ProblemModel,
    TrainingModel,
    Types,
} from 'hydrooj';
import {
    assertCourseVisibility,
    canEditCourseSubtree,
    canReadCourseNodeEditor,
    canReadCourseNodeProblems,
    canSeeCourseNode,
    getMergedMap,
    setCourseNodeSettings,
    setCourseNodeVirtualAttribution,
    toCourseView,
    type CourseNodeView,
    type MindmapActor,
    type MindmapVirtualAttribution,
    type VirtualAttributionServiceClient,
} from './course-nodes';
import { ALGORITHM_KNOWLEDGE_MAP_TITLE } from './default-map';
import { MindmapRequestError } from './error';
import {
    createNode,
    deleteNode,
    getKnowledgeMap,
    getNodeReferenceCounts,
    listAllNodes,
    listProblemsForNode,
    loadNodeProblemScope,
    moveNode,
    searchProblemsForAdmin,
    updateKnowledgeMap,
    updateNode,
    type NodeMutationVersionUpdate,
} from './model';
import type { KnowledgeMapDoc, MindmapNode } from './types';

const logger = new Logger('krypton-mindmap.handler');

interface ActorUser {
    _id?: number;
    hasPriv?: (...privileges: number[]) => boolean;
}

function actorOf(user: ActorUser | null | undefined): MindmapActor {
    return {
        _id: typeof user?._id === 'number' ? user._id : 0,
        hasPriv: (...privileges: number[]) => (typeof user?.hasPriv === 'function' ? user.hasPriv(...privileges) === true : false),
    };
}

function canExposeProblemMetadata(user: any, domainId: string): boolean {
    try {
        ProblemModel.assertProblemAclDomain(user, domainId);
        return ProblemModel.canBrowseProblemBank(user);
    } catch (error) {
        logger.error(
            'mindmap bootstrap ACL evaluation failed for domain=%s uid=%s: %s',
            domainId,
            user?._id ?? 'anonymous',
            error instanceof Error ? error.stack || error.message : String(error),
        );
        return false;
    }
}

function serializeNode(node: MindmapNode) {
    return {
        ...node,
        _id: node._id.toHexString(),
        mapId: node.mapId.toHexString(),
        parentId: node.parentId ? node.parentId.toHexString() : null,
        ...(node.virtualAttributionId ? { virtualAttributionId: node.virtualAttributionId.toHexString() } : {}),
        ...(node.createdAt ? { createdAt: new Date(node.createdAt).toISOString() } : {}),
        ...(node.updatedAt ? { updatedAt: new Date(node.updatedAt).toISOString() } : {}),
    };
}

const ATTRIBUTION_HEX = /^[0-9a-fA-F]{24}$/;

function virtualAttributionClient(): Partial<VirtualAttributionServiceClient> | undefined {
    return (global as any).Hydro?.model?.virtualAttribution as Partial<VirtualAttributionServiceClient> | undefined;
}

async function resolveVirtualAttributions(ids: readonly string[]): Promise<Map<string, MindmapVirtualAttribution>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return new Map();
    const client = virtualAttributionClient();
    if (typeof client?.getVirtualAttributionsByIds !== 'function') {
        throw new TypeError('virtualAttribution service is unavailable');
    }
    return await client.getVirtualAttributionsByIds(unique);
}

async function listCatalogVirtualAttributions(): Promise<Array<MindmapVirtualAttribution & { revision?: number }>> {
    const client = virtualAttributionClient();
    if (typeof client?.listVirtualAttributions !== 'function') return [];
    return await client.listVirtualAttributions();
}

function parseFilterVirtualAttributionId(raw: unknown): string | null {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string') throw new MindmapRequestError(localizedErrorText`展示署名编号无效`);
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!ATTRIBUTION_HEX.test(trimmed)) throw new MindmapRequestError(localizedErrorText`展示署名编号无效`);
    return trimmed.toLowerCase();
}

function serializeMap(config: KnowledgeMapDoc) {
    return {
        _id: config._id.toHexString(),
        title: config.title,
        rootNodeId: config.rootNodeId.toHexString(),
        visibility: config.visibility,
        layoutDirection: config.layoutDirection,
        ...(config.createdAt ? { createdAt: new Date(config.createdAt).toISOString() } : {}),
        ...(config.updatedAt ? { updatedAt: new Date(config.updatedAt).toISOString() } : {}),
    };
}

function serializePublicNode(node: MindmapNode, exposeProblemMetadata: boolean) {
    const serialized = serializeNode(node);
    return {
        ...serialized,
        problemIds: [] as string[],
        tags: exposeProblemMetadata ? serialized.tags : [],
    };
}

function nodeAndDescendants(nodes: MindmapNode[], rootHex: string): MindmapNode[] {
    const children = new Map<string, MindmapNode[]>();
    let root: MindmapNode | undefined;
    for (const node of nodes) {
        if (node._id.toHexString() === rootHex) root = node;
        const parent = node.parentId?.toHexString();
        if (!parent) continue;
        const list = children.get(parent) ?? [];
        list.push(node);
        children.set(parent, list);
    }
    if (!root) throw new Error(`mindmap node missing node=${rootHex}`);
    const selected = [root];
    const seen = new Set<string>([rootHex]);
    const stack = [...(children.get(rootHex) ?? [])];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) break;
        const id = node._id.toHexString();
        if (seen.has(id)) throw new Error(`mindmap cycle node=${id}`);
        seen.add(id);
        selected.push(node);
        for (const child of children.get(id) ?? []) stack.push(child);
    }
    return selected;
}

interface PublicCourseView extends CourseNodeView {
    mine: boolean;
    canEdit: boolean;
}

function lowestPublicCourse<T extends CourseNodeView>(courses: T[]): T | undefined {
    return courses.find((course) => course.visibility === 'public');
}

function defaultCourse(courses: PublicCourseView[]): PublicCourseView | undefined {
    return courses.find((course) => course.title === '算法' || course.title === ALGORITHM_KNOWLEDGE_MAP_TITLE)
        ?? courses.find((course) => course.mine)
        ?? lowestPublicCourse(courses);
}

function boundCourseNodeId(value: unknown, domainId: string, uid: number): string {
    if (value instanceof ObjectId) return value.toHexString();
    throw new Error(`mindmap course binding knowledgeCourseNodeId is invalid domain=${domainId} uid=${uid}`);
}

/** Course-binding half of「我的」: owner or maintainer of a same-domain course tied to the node. */
async function boundCourseNodeIds(domainId: string, uid: number): Promise<Set<string>> {
    const ids = new Set<string>();
    if (!Number.isSafeInteger(uid) || uid <= 0) return ids;
    const rows = await TrainingModel.getMulti(domainId, {
        kind: 'course',
        knowledgeCourseNodeId: { $exists: true, $ne: null },
        $or: [{ owner: uid }, { maintainer: uid }],
    }).project({ knowledgeCourseNodeId: 1 }).toArray();
    for (const row of rows) ids.add(boundCourseNodeId(row.knowledgeCourseNodeId, domainId, uid));
    return ids;
}

async function mineCourseNodeIds(domainId: string, uid: number, courses: CourseNodeView[]): Promise<Set<string>> {
    const ids = new Set<string>();
    if (!Number.isSafeInteger(uid) || uid <= 0) return ids;
    for (const course of courses) {
        if (course.ownerUids.includes(uid)) ids.add(course.id);
    }
    for (const id of await boundCourseNodeIds(domainId, uid)) ids.add(id);
    return ids;
}

function courseViewsFromNodes(map: KnowledgeMapDoc, nodes: MindmapNode[]): CourseNodeView[] {
    return nodes
        .filter((node) => node.parentId?.equals(map.rootNodeId))
        .sort((left, right) => {
            const order = Number(left.order || 0) - Number(right.order || 0);
            return order || left._id.toHexString().localeCompare(right._id.toHexString());
        })
        .map(toCourseView);
}

function compareNodesByDbOrder(left: MindmapNode, right: MindmapNode): number {
    const leftParent = left.parentId?.toHexString() ?? '';
    const rightParent = right.parentId?.toHexString() ?? '';
    if (leftParent !== rightParent) return leftParent < rightParent ? -1 : 1;
    const order = Number(left.order || 0) - Number(right.order || 0);
    if (order !== 0) return order;
    return left._id.toHexString().localeCompare(right._id.toHexString());
}

function isMindmapNode(value: unknown): value is MindmapNode {
    return Boolean(value && typeof value === 'object' && (value as { _id?: unknown })._id instanceof ObjectId);
}

async function adminSnapshot(
    domainId: string,
    requestedMapId?: ObjectId | string,
    loadedMap?: KnowledgeMapDoc,
    loadedNodes?: MindmapNode[],
) {
    const map = loadedMap ?? (await getMergedMap());
    const requested = requestedMapId ? (typeof requestedMapId === 'string' ? requestedMapId : requestedMapId.toHexString()) : '';
    const staleMapId = requested && requested !== map._id.toHexString() ? requested : null;
    if (staleMapId) logger.error('Mindmap admin found unavailable map id map=%s', staleMapId);
    const nodes = loadedNodes ?? (await listAllNodes(map._id, map));
    const referenceCounts = await getNodeReferenceCounts(domainId, map._id, nodes, undefined, map);
    const virtualAttributions = await listCatalogVirtualAttributions();
    return {
        nodes: nodes.map(serializeNode),
        config: serializeMap(map),
        referenceCounts,
        staleMapId,
        ...(virtualAttributions.length ? { virtualAttributions } : {}),
    };
}

async function courseEditorSnapshot(
    domainId: string,
    course: CourseNodeView,
    canEdit: boolean,
    loadedMap?: KnowledgeMapDoc,
    loadedNodes?: MindmapNode[],
) {
    const map = loadedMap ?? (await getMergedMap());
    const nodes = loadedNodes ?? (await listAllNodes(map._id, map));
    const subtree = nodeAndDescendants(nodes, course.id);
    const counts = await getNodeReferenceCounts(
        domainId,
        map._id,
        nodes,
        subtree.map((node) => node._id),
        map,
    );
    const referenceCounts: Record<string, number> = {};
    for (const node of subtree) {
        const id = node._id.toHexString();
        const count = counts[id];
        if (count === undefined) throw new Error(`mindmap reference count missing node=${id}`);
        referenceCounts[id] = count;
    }
    const resolvedMap = course.virtualAttributionId ? await resolveVirtualAttributions([course.virtualAttributionId]) : new Map();
    const resolvedAttr = course.virtualAttributionId ? resolvedMap.get(course.virtualAttributionId) : undefined;
    const enrichedCourse: CourseNodeView = {
        ...course,
        ...(resolvedAttr ? { virtualAttribution: resolvedAttr } : {}),
    };
    const virtualAttributions = canEdit ? await listCatalogVirtualAttributions() : [];
    return {
        courseNode: enrichedCourse,
        nodes: subtree.map(serializeNode),
        referenceCounts,
        config: serializeMap(map),
        canEdit,
        ...(canEdit && virtualAttributions.length ? { virtualAttributions } : {}),
    };
}

function courseNodeForEditor(nodeId: ObjectId, map: KnowledgeMapDoc, nodes: MindmapNode[]): CourseNodeView {
    const courses = courseViewsFromNodes(map, nodes);
    const course = courses.find((entry) => entry.id === nodeId.toHexString());
    if (!course) throw new NotFoundError(localizedErrorText`课程节点`, nodeId.toHexString());
    return course;
}

function denyCourseEditor(domainId: string, actorId: number, nodeId: string): never {
    logger.warn('Mindmap course edit denied domain=%s actor=%d node=%s result=forbidden', domainId, actorId, nodeId);
    throw new PermissionError();
}

function requireCourseEditor(
    actor: MindmapActor,
    nodeId: ObjectId,
    domainId: string,
    map: KnowledgeMapDoc,
    nodes: MindmapNode[],
): CourseNodeView {
    const course = courseNodeForEditor(nodeId, map, nodes);
    if (!canEditCourseSubtree(actor, course)) denyCourseEditor(domainId, actor._id, course.id);
    return course;
}

/** D11 read-only: whoever may read a course editor snapshot may also list the problems under its nodes. */
async function canReadCourseProblems(actor: MindmapActor, course: CourseNodeView, domainId: string): Promise<boolean> {
    if (canSeeCourseNode(actor, course)) return true;
    return canReadCourseNodeProblems(actor, course, await boundCourseNodeIds(domainId, actor._id));
}

/** Editors keep canEdit true. Course-binding owners and maintainers get the same snapshot read-only. */
async function courseEditorAccess(
    actor: MindmapActor,
    nodeId: ObjectId,
    domainId: string,
    map: KnowledgeMapDoc,
    nodes: MindmapNode[],
): Promise<{ course: CourseNodeView; canEdit: boolean }> {
    const course = courseNodeForEditor(nodeId, map, nodes);
    if (canEditCourseSubtree(actor, course)) return { course, canEdit: true };
    if (canReadCourseNodeEditor(actor, course, await boundCourseNodeIds(domainId, actor._id))) return { course, canEdit: false };
    denyCourseEditor(domainId, actor._id, course.id);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function parsePayload(payload: string | undefined): Record<string, unknown> {
    if (!payload) throw new MindmapRequestError(localizedErrorText`缺少操作数据`);
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        throw new MindmapRequestError(localizedErrorText`操作数据不是有效 JSON`);
    }
    if (!isPlainObject(parsed)) throw new MindmapRequestError(localizedErrorText`操作数据必须是对象`);
    return parsed;
}

function requiredString(payload: Record<string, unknown>, field: string): string {
    const value = payload[field];
    if (typeof value !== 'string' || !value.trim()) throw new MindmapRequestError(localizedErrorText`${field} 必填`);
    return value;
}

function requiredDate(payload: Record<string, unknown>, field: string): Date {
    const raw = requiredString(payload, field);
    const value = new Date(raw);
    if (Number.isNaN(value.getTime()) || value.toISOString() !== raw) throw new MindmapRequestError(localizedErrorText`${field} 无效`);
    return value;
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
    const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
    if (unknown.length) throw new MindmapRequestError(localizedErrorText`${label}包含不支持的字段：${unknown.join('、')}`);
}

function legacyBodyFields(body: Record<string, unknown>): string[] {
    return Object.keys(body).filter((key) => !['operation', 'payload', '_csrf'].includes(key));
}

interface MutationFailure {
    code?: number;
    params?: unknown[];
    mindmapMutationContext?: unknown;
    stack?: string;
    message?: string;
}

function asMutationFailure(error: unknown): MutationFailure {
    if (!error || typeof error !== 'object') return { message: String(error) };
    return error as MutationFailure;
}

interface PreloadedGraph {
    map: KnowledgeMapDoc;
    nodes: MindmapNode[];
}

interface MutateFinishContext {
    mapId: string;
    nextMap?: KnowledgeMapDoc;
    nextNodes?: MindmapNode[];
}

function applyMutationToPreloaded(
    preloaded: PreloadedGraph | undefined,
    operation: 'create' | 'update' | 'move' | 'delete',
    mutatedNode: unknown,
    deletedNodeId: string | null,
    versions: NodeMutationVersionUpdate,
): { nextMap?: KnowledgeMapDoc; nextNodes?: MindmapNode[] } {
    if (!preloaded) return {};
    const nextMap = versions.mapUpdatedAt ? { ...preloaded.map, updatedAt: versions.mapUpdatedAt } : preloaded.map;
    const withUpdatedParent = (list: MindmapNode[]): MindmapNode[] => {
        if (!versions.parentId || !versions.parentUpdatedAt) return list;
        return list.map((node) => (node._id.equals(versions.parentId!) ? { ...node, updatedAt: versions.parentUpdatedAt! } : node));
    };
    if (operation === 'create') {
        if (!isMindmapNode(mutatedNode)) return {};
        return {
            nextMap,
            nextNodes: [...withUpdatedParent(preloaded.nodes), mutatedNode].sort(compareNodesByDbOrder),
        };
    }
    if (operation === 'update' || operation === 'move') {
        if (!isMindmapNode(mutatedNode)) return {};
        const nextNodes = withUpdatedParent(preloaded.nodes)
            .map((node) => (node._id.equals(mutatedNode._id) ? mutatedNode : node))
            .sort(compareNodesByDbOrder);
        return { nextMap, nextNodes };
    }
    if (operation === 'delete') {
        if (!deletedNodeId || !(versions.mapUpdatedAt instanceof Date) || !ObjectId.isValid(deletedNodeId)) return {};
        const normalizedDeletedId = new ObjectId(deletedNodeId).toHexString();
        return {
            nextMap,
            nextNodes: preloaded.nodes.filter((node) => node._id.toHexString() !== normalizedDeletedId),
        };
    }
    return {};
}

async function mutateNodes(
    handler: Handler,
    operation: 'create' | 'update' | 'move' | 'delete',
    payloadJson: string | undefined,
    finish: (ctx: MutateFinishContext) => Promise<Record<string, unknown>>,
    preloaded?: PreloadedGraph,
): Promise<void> {
    const domainId = String(handler.domain?._id);
    const actor = actorOf(handler.user as ActorUser);
    let payload: Record<string, unknown> = {};
    let committed = false;
    try {
        const rawBody = (handler.request.body || {}) as Record<string, unknown>;
        const legacyFields = legacyBodyFields(rawBody);
        if (legacyFields.length) throw new MindmapRequestError(localizedErrorText`旧版写入字段已停用：${legacyFields.join('、')}`);
        payload = parsePayload(payloadJson);
        const mapId = requiredString(payload, 'mapId');
        const expectedMapUpdatedAt = requiredDate(payload, 'expectedMapUpdatedAt');
        let versionUpdate: NodeMutationVersionUpdate = {};
        const preloadOptions = preloaded
            ? {
                  loadedMap: preloaded.map,
                  loadedNodes: preloaded.nodes,
                  onVersions: (versions: NodeMutationVersionUpdate) => {
                      versionUpdate = versions;
                  },
              }
            : {};
        let mutatedNode: unknown;
        let deletedNodeId: string | null = null;
        if (operation === 'create') {
            assertOnlyKeys(
                payload,
                ['mapId', 'expectedMapUpdatedAt', 'parentId', 'expectedParentUpdatedAt', 'topic', 'description', 'color', 'tags', 'problemIds'],
                '创建请求',
            );
            mutatedNode = await createNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                parentId: requiredString(payload, 'parentId'),
                expectedParentUpdatedAt: requiredDate(payload, 'expectedParentUpdatedAt'),
                topic: payload.topic,
                description: payload.description,
                color: payload.color,
                tags: payload.tags,
                problemIds: payload.problemIds,
                ...preloadOptions,
            });
        } else if (operation === 'update') {
            assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'id', 'expectedUpdatedAt', 'fields'], '更新请求');
            if (!isPlainObject(payload.fields)) throw new MindmapRequestError(localizedErrorText`fields 必须是对象`);
            mutatedNode = await updateNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                id: requiredString(payload, 'id'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                patch: payload.fields,
                ...preloadOptions,
            });
        } else if (operation === 'move') {
            assertOnlyKeys(
                payload,
                ['mapId', 'expectedMapUpdatedAt', 'id', 'newParentId', 'targetIndex', 'layoutSide', 'expectedUpdatedAt', 'expectedParentUpdatedAt'],
                '移动请求',
            );
            if (!Number.isSafeInteger(payload.targetIndex) || Number(payload.targetIndex) < 0) {
                throw new MindmapRequestError(localizedErrorText`targetIndex 无效`);
            }
            if (payload.layoutSide !== undefined && payload.layoutSide !== 'left' && payload.layoutSide !== 'right') {
                throw new MindmapRequestError(localizedErrorText`layoutSide 无效`);
            }
            mutatedNode = await moveNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                id: requiredString(payload, 'id'),
                newParentId: requiredString(payload, 'newParentId'),
                targetIndex: Number(payload.targetIndex),
                layoutSide: payload.layoutSide as 'left' | 'right' | undefined,
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                expectedParentUpdatedAt: requiredDate(payload, 'expectedParentUpdatedAt'),
                ...preloadOptions,
            });
        } else if (operation === 'delete') {
            assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'id', 'expectedUpdatedAt'], '删除请求');
            deletedNodeId = requiredString(payload, 'id');
            await deleteNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                id: deletedNodeId,
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                ...preloadOptions,
            });
        } else {
            throw new MindmapRequestError(localizedErrorText`未知操作：${operation}`);
        }
        committed = true;
        const applied = applyMutationToPreloaded(preloaded, operation, mutatedNode, deletedNodeId, versionUpdate);
        handler.response.body = { ok: true, ...(await finish({ mapId, ...applied })) };
    } catch (error: unknown) {
        const failure = asMutationFailure(error);
        const code = typeof failure.code === 'number' ? failure.code : 500;
        const problemList = failure.params?.[1];
        const affectedProblems =
            problemList && typeof problemList === 'object' && Array.isArray((problemList as { problems?: unknown }).problems)
                ? (problemList as { problems: unknown[] }).problems.length
                : 0;
        const mutationContext = isPlainObject(failure.mindmapMutationContext) ? failure.mindmapMutationContext : {};
        const fromParent = String(mutationContext.fromParent ?? '-');
        const toParent = String(mutationContext.toParent ?? payload.newParentId ?? payload.parentId ?? '-');
        const fromIndex = String(mutationContext.fromIndex ?? '-');
        const toIndex = String(mutationContext.toIndex ?? payload.targetIndex ?? '-');
        const expectedUpdatedAt = String(mutationContext.expectedUpdatedAt ?? payload.expectedUpdatedAt ?? '-');
        const expectedParentUpdatedAt = String(mutationContext.expectedParentUpdatedAt ?? payload.expectedParentUpdatedAt ?? '-');
        const format =
            'Mindmap mutation failed domain=%s actor=%d map=%s operation=%s node=%s fromParent=%s toParent=%s fromIndex=%s toIndex=%s expectedUpdatedAt=%s expectedParentUpdatedAt=%s result=error committed=%s code=%d affectedProblems=%d error=%s';
        const values = [
            domainId,
            actor._id,
            String(payload.mapId || '-'),
            operation,
            String(payload.id || '-'),
            fromParent,
            toParent,
            fromIndex,
            toIndex,
            expectedUpdatedAt,
            expectedParentUpdatedAt,
            committed ? 'yes' : 'no',
            code,
            affectedProblems,
            failure.stack || failure.message || String(error),
        ] as const;
        if (code < 500) logger.warn(format, ...values);
        else logger.error(format, ...values);
        throw error;
    }
}

class MindmapPage extends Handler {
    noCheckPermView = true;

    @param('map', Types.ObjectId, true)
    @param('course', Types.ObjectId, true)
    @param('virtualAttributionId', Types.String, true)
    async get(_args: unknown, mapId?: ObjectId, courseId?: ObjectId, rawVirtualAttributionId?: string) {
        const map = await getMergedMap();
        if (mapId && !map._id.equals(mapId)) {
            this.response.redirect = '/mindmap';
            return;
        }
        const filterAttributionId = parseFilterVirtualAttributionId(rawVirtualAttributionId);
        const actor = actorOf(this.user as ActorUser);
        const nodes = await listAllNodes(map._id, map);
        // Security-first: apply course visibility BEFORE attribution resolution or filtering (A72/X10).
        const visible = courseViewsFromNodes(map, nodes).filter((course) => canSeeCourseNode(actor, course));
        const attributionIds = [
            ...visible.map((course) => course.virtualAttributionId).filter((id): id is string => Boolean(id)),
            ...(filterAttributionId ? [filterAttributionId] : []),
        ];
        const attributionMap = await resolveVirtualAttributions(attributionIds);
        const optionMap = new Map<string, MindmapVirtualAttribution>();
        for (const course of visible) {
            if (!course.virtualAttributionId) continue;
            const resolved = attributionMap.get(course.virtualAttributionId);
            if (resolved) optionMap.set(resolved.id, resolved);
        }
        if (filterAttributionId) {
            const requestedAttr = attributionMap.get(filterAttributionId);
            if (requestedAttr) optionMap.set(requestedAttr.id, requestedAttr);
        }
        const virtualAttributionOptions = [...optionMap.values()].sort((left, right) =>
            left.name.localeCompare(right.name, 'zh-CN') || left.id.localeCompare(right.id),
        );
        const filteredVisible = filterAttributionId
            ? visible.filter((course) => course.virtualAttributionId === filterAttributionId)
            : visible;
        const mineIds = await mineCourseNodeIds(String(this.domain?._id), actor._id, filteredVisible);
        const courses: PublicCourseView[] = filteredVisible.map((course) => {
            const resolvedAttr = course.virtualAttributionId ? attributionMap.get(course.virtualAttributionId) : undefined;
            return {
                ...course,
                ...(resolvedAttr ? { virtualAttribution: resolvedAttr } : {}),
                mine: mineIds.has(course.id),
                canEdit: canEditCourseSubtree(actor, course),
            };
        });
        const selected = courseId ? courses.find((course) => course.id === courseId.toHexString()) : defaultCourse(courses);
        if (courseId && !selected) throw new NotFoundError(localizedErrorText`课程节点`, courseId.toHexString());
        const exposeProblemMetadata = canExposeProblemMetadata(this.user, String(this.domain?._id || ''));
        const root = nodes.find((node) => node._id.equals(map.rootNodeId));
        if (!root) throw new Error(`mindmap root missing map=${map._id.toHexString()}`);
        const visibleNodes = selected ? [root, ...nodeAndDescendants(nodes, selected.id).filter((node) => !node._id.equals(root._id))] : [root];
        this.response.template = 'mindmap_main.html';
        this.response.body = {
            config: serializeMap(map),
            courses,
            course: selected ? selected.id : null,
            nodes: visibleNodes.map((node) => serializePublicNode(node, exposeProblemMetadata)),
            ...(filterAttributionId ? { virtualAttributionId: filterAttributionId } : {}),
            ...(virtualAttributionOptions.length ? { virtualAttributionOptions } : {}),
        };
    }
}

class ProblemsApi extends Handler {
    noCheckPermView = true;

    @param('mapId', Types.ObjectId)
    @param('nodeId', Types.ObjectId)
    async get(_args: { domainId: string }, mapId: ObjectId, nodeId: ObjectId) {
        const domainId = String(this.domain?._id);
        const scope = await loadNodeProblemScope(mapId, nodeId);
        if (!scope.course || !(await canReadCourseProblems(actorOf(this.user as ActorUser), scope.course, domainId))) {
            throw new NotFoundError(localizedErrorText`导图节点`, nodeId.toHexString());
        }
        const problems = await listProblemsForNode(domainId, scope);
        this.response.body = { problems };
    }
}

class AdminBase extends Handler {
    async init() {
        await super.init();
        if (this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return;
        logger.warn(
            'Mindmap admin access denied domain=%s actor=%s path=%s result=forbidden',
            String(this.domain?._id),
            String(this.user?._id ?? 'anonymous'),
            this.request.path,
        );
        throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
    }
}

class AdminMindmapPage extends AdminBase {
    @param('map', Types.ObjectId, true)
    async get(_args: unknown, mapId?: ObjectId) {
        this.response.template = 'admin_mindmap.html';
        this.response.body = await adminSnapshot(String(this.domain?._id), mapId);
    }
}

class AdminProblemSearchApi extends AdminBase {
    @param('mapId', Types.ObjectId)
    @param('q', Types.String, true)
    async get(_args: unknown, mapId: ObjectId, q = '') {
        const map = await getKnowledgeMap(mapId);
        if (!map) throw new NotFoundError(localizedErrorText`mindmap`, String(mapId));
        this.response.body = { problems: await searchProblemsForAdmin(String(this.domain?._id), mapId, q) };
    }
}

class AdminNodeProblemsApi extends AdminBase {
    @param('mapId', Types.ObjectId)
    @param('nodeId', Types.ObjectId)
    async get(_args: unknown, mapId: ObjectId, nodeId: ObjectId) {
        const scope = await loadNodeProblemScope(mapId, nodeId);
        const problems = await listProblemsForNode(String(this.domain?._id), scope, { includeHidden: true });
        this.response.body = { problems };
    }
}

class AdminMutateNodes extends AdminBase {
    @param('payload', Types.String, true)
    async postCreate(_ctx: unknown, payload?: string) {
        const domainId = String(this.domain?._id);
        await mutateNodes(this, 'create', payload, ({ mapId, nextMap, nextNodes }) => adminSnapshot(domainId, mapId, nextMap, nextNodes));
    }

    @param('payload', Types.String, true)
    async postUpdate(_ctx: unknown, payload?: string) {
        const domainId = String(this.domain?._id);
        await mutateNodes(this, 'update', payload, ({ mapId, nextMap, nextNodes }) => adminSnapshot(domainId, mapId, nextMap, nextNodes));
    }

    @param('payload', Types.String, true)
    async postMove(_ctx: unknown, payload?: string) {
        const domainId = String(this.domain?._id);
        await mutateNodes(this, 'move', payload, ({ mapId, nextMap, nextNodes }) => adminSnapshot(domainId, mapId, nextMap, nextNodes));
    }

    @param('payload', Types.String, true)
    async postDelete(_ctx: unknown, payload?: string) {
        const domainId = String(this.domain?._id);
        await mutateNodes(this, 'delete', payload, ({ mapId, nextMap, nextNodes }) => adminSnapshot(domainId, mapId, nextMap, nextNodes));
    }
}

class AdminMutateMaps extends AdminBase {
    @param('payload', Types.String, true)
    async postUpdate(_ctx: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user as ActorUser);
        let payload: Record<string, unknown> = {};
        try {
            const legacyFields = legacyBodyFields((this.request.body || {}) as Record<string, unknown>);
            if (legacyFields.length) throw new MindmapRequestError(localizedErrorText`旧版导图写入字段已停用：${legacyFields.join('、')}`);
            payload = parsePayload(payloadJson);
            assertOnlyKeys(payload, ['id', 'expectedUpdatedAt', 'fields'], '更新导图请求');
            if (!isPlainObject(payload.fields)) throw new MindmapRequestError(localizedErrorText`fields 必须是对象`);
            const updated = await updateKnowledgeMap({
                domainId,
                actor,
                id: requiredString(payload, 'id'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                patch: payload.fields,
            });
            this.response.body = { ok: true, ...(await adminSnapshot(domainId, updated._id.toHexString(), updated)) };
        } catch (error: unknown) {
            const failure = asMutationFailure(error);
            const code = typeof failure.code === 'number' ? failure.code : 500;
            const format = 'Mindmap map mutation failed domain=%s actor=%d map=%s operation=%s result=error code=%d error=%s';
            const values = [domainId, actor._id, String(payload.id || '-'), 'update', code, failure.stack || failure.message || String(error)] as const;
            if (code < 500) logger.warn(format, ...values);
            else logger.error(format, ...values);
            throw error;
        }
    }
}

class AdminCourseNodeSettings extends AdminBase {
    @param('payload', Types.String, true)
    async postSettings(_ctx: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user as ActorUser);
        let payload: Record<string, unknown> = {};
        try {
            const legacyFields = legacyBodyFields((this.request.body || {}) as Record<string, unknown>);
            if (legacyFields.length) throw new MindmapRequestError(localizedErrorText`旧版课程节点写入字段已停用：${legacyFields.join('、')}`);
            payload = parsePayload(payloadJson);
            assertOnlyKeys(payload, ['nodeId', 'expectedUpdatedAt', 'visibility', 'ownerUids'], '课程节点设置');
            const visibility = assertCourseVisibility(payload.visibility);
            if (!Array.isArray(payload.ownerUids)) throw new MindmapRequestError(localizedErrorText`负责教师必须是数组`);
            const saved = await setCourseNodeSettings({
                actor,
                nodeId: requiredString(payload, 'nodeId'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                visibility,
                ownerUids: payload.ownerUids as number[],
            });
            this.response.body = { ok: true, courseNode: saved, ...(await adminSnapshot(domainId)) };
        } catch (error: unknown) {
            const failure = asMutationFailure(error);
            const code = typeof failure.code === 'number' ? failure.code : 500;
            const format = 'Mindmap course node settings failed domain=%s actor=%d node=%s operation=settings result=error code=%d error=%s';
            const values = [domainId, actor._id, String(payload.nodeId || '-'), code, failure.stack || failure.message || String(error)] as const;
            if (code < 500) logger.warn(format, ...values);
            else logger.error(format, ...values);
            throw error;
        }
    }

    @param('payload', Types.String, true)
    async postAttribution(_ctx: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user as ActorUser);
        let payload: Record<string, unknown> = {};
        try {
            payload = parsePayload(payloadJson);
            assertOnlyKeys(payload, ['nodeId', 'expectedUpdatedAt', 'virtualAttributionId'], '课程节点展示署名');
            const saved = await setCourseNodeVirtualAttribution({
                domainId,
                actor,
                nodeId: requiredString(payload, 'nodeId'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                virtualAttributionId: payload.virtualAttributionId ?? null,
            });
            this.response.body = { ok: true, courseNode: saved, ...(await adminSnapshot(domainId)) };
        } catch (error: unknown) {
            const failure = asMutationFailure(error);
            const code = typeof failure.code === 'number' ? failure.code : 500;
            const format = 'Mindmap course node attribution failed domain=%s actor=%d node=%s operation=attribution result=error code=%d error=%s';
            const values = [domainId, actor._id, String(payload.nodeId || '-'), code, failure.stack || failure.message || String(error)] as const;
            if (code < 500) logger.warn(format, ...values);
            else logger.error(format, ...values);
            throw error;
        }
    }
}

class MindmapCourseAttributionHandler extends Handler {
    @param('nodeId', Types.ObjectId)
    @param('payload', Types.String, true)
    async post(_args: unknown, nodeId: ObjectId, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user as ActorUser);
        const map = await getMergedMap();
        const nodes = await listAllNodes(map._id, map);
        requireCourseEditor(actor, nodeId, domainId, map, nodes);
        const payload = parsePayload(payloadJson);
        assertOnlyKeys(payload, ['expectedUpdatedAt', 'virtualAttributionId'], '课程节点展示署名');
        const saved = await setCourseNodeVirtualAttribution({
            domainId,
            actor,
            nodeId: nodeId.toHexString(),
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            virtualAttributionId: payload.virtualAttributionId ?? null,
        });
        this.response.body = { ok: true, ...(await courseEditorSnapshot(domainId, saved, true)) };
    }
}

class MindmapCourseEditPage extends Handler {
    @param('nodeId', Types.ObjectId)
    async get(_args: unknown, nodeId: ObjectId) {
        const domainId = String(this.domain?._id);
        const map = await getMergedMap();
        const nodes = await listAllNodes(map._id, map);
        const { course, canEdit } = await courseEditorAccess(actorOf(this.user as ActorUser), nodeId, domainId, map, nodes);
        this.response.template = 'mindmap_course_edit.html';
        this.response.body = await courseEditorSnapshot(domainId, course, canEdit, map, nodes);
    }
}

class MindmapCourseNodes extends Handler {
    @param('nodeId', Types.ObjectId)
    @param('payload', Types.String, true)
    async postCreate(_args: unknown, nodeId: ObjectId, payload?: string) {
        await this.mutate('create', nodeId, payload);
    }

    @param('nodeId', Types.ObjectId)
    @param('payload', Types.String, true)
    async postUpdate(_args: unknown, nodeId: ObjectId, payload?: string) {
        await this.mutate('update', nodeId, payload);
    }

    @param('nodeId', Types.ObjectId)
    @param('payload', Types.String, true)
    async postMove(_args: unknown, nodeId: ObjectId, payload?: string) {
        await this.mutate('move', nodeId, payload);
    }

    @param('nodeId', Types.ObjectId)
    @param('payload', Types.String, true)
    async postDelete(_args: unknown, nodeId: ObjectId, payload?: string) {
        await this.mutate('delete', nodeId, payload);
    }

    private async mutate(operation: 'create' | 'update' | 'move' | 'delete', nodeId: ObjectId, payload?: string) {
        const domainId = String(this.domain?._id);
        const map = await getMergedMap();
        const nodes = await listAllNodes(map._id, map);
        const course = requireCourseEditor(actorOf(this.user as ActorUser), nodeId, domainId, map, nodes);
        await mutateNodes(
            this,
            operation,
            payload,
            async ({ nextMap, nextNodes }) => {
                const freshMap = nextMap ?? (await getMergedMap());
                const freshNodes = nextNodes ?? (await listAllNodes(freshMap._id, freshMap));
                const fresh = courseViewsFromNodes(freshMap, freshNodes).find((entry) => entry.id === course.id);
                if (fresh) return courseEditorSnapshot(domainId, fresh, true, freshMap, freshNodes);
                return {
                    courseNode: null,
                    nodes: [],
                    referenceCounts: {},
                    config: serializeMap(freshMap),
                };
            },
            { map, nodes },
        );
    }
}

/** P2.2 remains a permanent explicit tombstone. */
class AdminRebuildGoneHandler extends Handler {
    async post() {
        if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
        this.response.status = 410;
        this.response.body = {
            error: 'rebuild 功能已下线（PLAN P2.2）：多级树由迁移脚本维护，从 problem.categories 重建会摧毁多级结构与挂题。',
        };
    }
}

export function applyHandlers(ctx: Context) {
    ctx.Route('mindmap_main', '/mindmap', MindmapPage);
    ctx.Route('mindmap_course_edit', '/mindmap/:nodeId/edit', MindmapCourseEditPage);
    ctx.Route('mindmap_course_attribution', '/mindmap/:nodeId/attribution', MindmapCourseAttributionHandler);
    ctx.Route('mindmap_course_nodes', '/mindmap/:nodeId/nodes', MindmapCourseNodes);
    ctx.Route('mindmap_api_problems', '/api/mindmap/problems', ProblemsApi);
    ctx.Route('admin_mindmap', '/admin/mindmap', AdminMindmapPage);
    ctx.Route('admin_mindmap_problem_search', '/api/mindmap/admin/problems', AdminProblemSearchApi);
    ctx.Route('admin_mindmap_node_problems', '/api/mindmap/admin/node-problems', AdminNodeProblemsApi);
    ctx.Route('admin_mindmap_nodes', '/admin/mindmap/nodes', AdminMutateNodes);
    ctx.Route('admin_mindmap_maps', '/admin/mindmap/maps', AdminMutateMaps);
    ctx.Route('admin_mindmap_course_nodes', '/admin/mindmap/course-nodes', AdminCourseNodeSettings);
    ctx.Route('admin_mindmap_rebuild', '/admin/mindmap/rebuild', AdminRebuildGoneHandler);
}
