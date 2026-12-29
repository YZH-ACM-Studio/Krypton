/**
 * Routes for the multi-map dual-track knowledge graph:
 * 1. Public read-only browser (`/mindmap`, `/api/mindmap/problems`)
 * 2. Public mindmap admin workspace (`/admin/mindmap`, `/api/mindmap/admin/*`)
 * 3. Teacher personal mindmap workspace (`/teach/mindmaps`, `/teach/mindmaps/:mapId/edit`, `/api/mindmap/teacher/*`)
 * 4. Explicit 410 tombstones for retired shared-subtree routes (`/mindmap/:nodeId/edit`, etc.)
 */
import { Logger } from '@hydrooj/utils';
import type { Context } from 'hydrooj';
import {
    Handler,
    localizedErrorText,
    NotFoundError,
    ObjectId,
    param,
    PERM,
    PermissionError,
    PRIV,
    PrivilegeError,
    ProblemModel,
    Types,
} from 'hydrooj';
import {
    canCloneTeacherMindmap,
    canEditTeacherMindmap,
    canManagePublicMindmaps,
    canReadPublicMindmap,
    canReadTeacherMindmap,
    canUseTeacherMindmaps,
    getManagePublicMindmapPriv,
    hasValidActorId,
    isSystemAdmin,
} from './access';
import { pickDefaultPublicMindmap } from './default-map';
import { MindmapRequestError } from './error';
import {
    applyUpstreamPullDiff,
    cloneTeacherMindmap,
    forkPublicMindmapForTeacher,
    previewUpstreamPullDiff,
} from './fork-sync';
import {
    attachProblemToPublicNode,
    cleanInvalidTeacherNodeProblems,
    createPublicMindmap,
    createPublicNode,
    createTeacherMindmap,
    createTeacherNode,
    deletePublicMindmap,
    deletePublicNode,
    deleteTeacherMindmap,
    deleteTeacherNode,
    detachProblemFromPublicNode,
    getMindmapById,
    getPublicMindmap,
    getPublicNodeReferenceCounts,
    getTeacherMindmap,
    listAllNodes,
    listPublicMindmaps,
    listPublicNodeProblems,
    listTeacherMindmaps,
    listTeacherNodeProblems,
    loadNodeScope,
    migratePublicNodeProblems,
    movePublicNode,
    moveTeacherNode,
    removeTeacherNodeProblem,
    reorderPublicMindmaps,
    searchProblemsForPublicAdmin,
    searchProblemsForTeacherSelection,
    setTeacherNodeProblems,
    addTeacherNodeProblems,
    updatePublicMindmap,
    updatePublicNode,
    updateTeacherMindmap,
    updateTeacherNode,
} from './model';
import {
    canActorViewProblemDoc,
    documentColl,
    findSelectableProblemDocIds,
    HYDRO_PROBLEM_DOCTYPE,
    isTeacherMapBoundToManagedCourse,
    listCatalogVirtualAccounts,
    listCoursesBoundToMindmap,
    parseOptionalVirtualOwnerUid,
    resolveVirtualAccountsByUids,
} from './problem-scope';
import type {
    MindmapActor,
    MindmapNodeDoc,
    MindmapVirtualAccountSummary,
    PublicMindmapDoc,
    TeacherMindmapDoc,
} from './types';

const logger = new Logger('krypton-mindmap.handler');
const PERM_VIEW_BIT = (PERM as Record<string, bigint | undefined>)?.PERM_VIEW ?? (1n << 0n);
const PRIV_VIEW_ALL_DOMAIN_BIT = (PRIV as Record<string, number | undefined>)?.PRIV_VIEW_ALL_DOMAIN ?? (1 << 11);

function actorOf(user: any): MindmapActor {
    if (!user || typeof user !== 'object') {
        return { _id: 0, hasPriv: () => false, hasPerm: () => false };
    }
    return user as MindmapActor;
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

function serializeNode(node: MindmapNodeDoc) {
    return {
        _id: node._id.toHexString(),
        mapId: node.mapId.toHexString(),
        parentId: node.parentId ? node.parentId.toHexString() : null,
        topic: node.topic,
        ...(node.description !== undefined ? { description: node.description } : {}),
        ...(node.color !== undefined ? { color: node.color } : {}),
        ...(node.layoutSide !== undefined ? { layoutSide: node.layoutSide } : {}),
        order: node.order,
        tags: [...node.tags],
        ...(node.sourcePublicNodeId !== undefined
            ? { sourcePublicNodeId: node.sourcePublicNodeId ? node.sourcePublicNodeId.toHexString() : null }
            : {}),
        ...(node.problemDocIds !== undefined ? { problemDocIds: [...node.problemDocIds] } : {}),
        createdAt: new Date(node.createdAt).toISOString(),
        updatedAt: new Date(node.updatedAt).toISOString(),
    };
}

function serializePublicBrowseNode(node: MindmapNodeDoc, exposeProblemMetadata: boolean) {
    const serialized = serializeNode(node);
    return {
        ...serialized,
        tags: exposeProblemMetadata ? serialized.tags : [],
    };
}

function serializePublicMap(map: PublicMindmapDoc, virtualOwners?: ReadonlyMap<number, MindmapVirtualAccountSummary>) {
    const ownerUid = map.ownerUid ?? null;
    const virtualOwner = ownerUid !== null ? virtualOwners?.get(ownerUid) : undefined;
    return {
        _id: map._id.toHexString(),
        kind: 'public' as const,
        title: map.title,
        ...(map.description !== undefined ? { description: map.description } : {}),
        rootNodeId: map.rootNodeId.toHexString(),
        layoutDirection: map.layoutDirection,
        order: map.order,
        publicVisibility: map.publicVisibility,
        ownerUid,
        ...(virtualOwner ? { virtualOwner } : {}),
        createdAt: new Date(map.createdAt).toISOString(),
        updatedAt: new Date(map.updatedAt).toISOString(),
    };
}

function serializeTeacherMap(map: TeacherMindmapDoc) {
    return {
        _id: map._id.toHexString(),
        kind: 'teacher' as const,
        domainId: map.domainId,
        ownerUid: map.ownerUid,
        title: map.title,
        ...(map.description !== undefined ? { description: map.description } : {}),
        rootNodeId: map.rootNodeId.toHexString(),
        layoutDirection: map.layoutDirection,
        order: map.order,
        sourcePublicMapId: map.sourcePublicMapId ? map.sourcePublicMapId.toHexString() : null,
        sourcePublicMapSyncedAt: map.sourcePublicMapSyncedAt ? new Date(map.sourcePublicMapSyncedAt).toISOString() : null,
        createdAt: new Date(map.createdAt).toISOString(),
        updatedAt: new Date(map.updatedAt).toISOString(),
    };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function parsePayload(payload: string | undefined, fallbackBody?: Record<string, unknown>): Record<string, unknown> {
    if (payload !== undefined && payload !== '') {
        let parsed: unknown;
        try {
            parsed = JSON.parse(payload);
        } catch {
            throw new MindmapRequestError(localizedErrorText`操作数据不是有效 JSON`);
        }
        if (!isPlainObject(parsed)) throw new MindmapRequestError(localizedErrorText`操作数据必须是对象`);
        return parsed;
    }
    if (fallbackBody && isPlainObject(fallbackBody)) {
        const cleaned: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fallbackBody)) {
            if (key === 'operation' || key === 'payload' || key === '_csrf') continue;
            cleaned[key] = value;
        }
        if (Object.keys(cleaned).length) return cleaned;
    }
    throw new MindmapRequestError(localizedErrorText`缺少操作数据`);
}

function requiredString(payload: Record<string, unknown>, field: string): string {
    const value = payload[field];
    if (typeof value !== 'string' || !value.trim()) throw new MindmapRequestError(localizedErrorText`${field} 必填`);
    return value;
}

function requiredPositiveInt(payload: Record<string, unknown>, field: string): number {
    const raw = payload[field];
    const parsed = typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : raw;
    if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1) {
        throw new MindmapRequestError(localizedErrorText`${field} 必须是正整数`);
    }
    return parsed;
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

async function resolveVirtualOwnersGracefully(uids: readonly number[]): Promise<Map<number, MindmapVirtualAccountSummary>> {
    const unique = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))];
    if (!unique.length) return new Map();
    return await resolveVirtualAccountsByUids(unique);
}

async function buildAdminSnapshot(domainId: string, requestedMapId?: ObjectId | string | null) {
    const maps = await listPublicMindmaps({ internalUnfiltered: true });
    const ownerUids = maps.map((m) => m.ownerUid).filter((uid): uid is number => typeof uid === 'number' && uid > 0);
    const [virtualOwners, virtualAccounts] = await Promise.all([
        resolveVirtualOwnersGracefully(ownerUids),
        listCatalogVirtualAccounts({ includeInactive: true }),
    ]);
    const requestedHex = requestedMapId
        ? typeof requestedMapId === 'string'
            ? requestedMapId
            : requestedMapId.toHexString()
        : '';
    const activeMap = (requestedHex ? maps.find((m) => m._id.toHexString() === requestedHex) : undefined) ?? maps[0] ?? null;
    const staleMapId = requestedHex && !activeMap ? requestedHex : null;
    let nodes: MindmapNodeDoc[] = [];
    let referenceCounts: Record<string, number> = {};
    if (activeMap) {
        nodes = await listAllNodes(activeMap._id, activeMap);
        referenceCounts = await getPublicNodeReferenceCounts(domainId, activeMap._id, nodes, activeMap);
    }
    return {
        maps: maps.map((m) => serializePublicMap(m, virtualOwners)),
        activeMap: activeMap ? serializePublicMap(activeMap, virtualOwners) : null,
        nodes: nodes.map(serializeNode),
        referenceCounts,
        staleMapId,
        virtualAccounts,
    };
}

async function buildTeacherEditorSnapshot(
    domainId: string,
    map: TeacherMindmapDoc,
    actor: MindmapActor,
    boundToManagedCourse: boolean,
) {
    const [nodes, boundCourses, sourcePublicMap] = await Promise.all([
        listAllNodes(map._id, map),
        listCoursesBoundToMindmap(domainId, [map._id]),
        map.sourcePublicMapId ? getPublicMindmap(map.sourcePublicMapId, { schemaChecked: true }) : Promise.resolve(null),
    ]);
    const canEdit = canEditTeacherMindmap(actor, map, domainId);
    const canClone = canCloneTeacherMindmap(actor, map, domainId, { boundToManagedCourse });
    const canSeeFullDetails = canEdit || isSystemAdmin(actor);
    const isCourseAdmin = typeof actor.hasPerm === 'function' && actor.hasPerm(PERM.PERM_EDIT_COURSE) === true;

    let visibleDocIds: Set<number> | null = null;
    if (!canSeeFullDetails) {
        const allDocIds = [...new Set(nodes.flatMap((node) => node.problemDocIds ?? []))];
        visibleDocIds = new Set<number>();
        if (allDocIds.length > 0) {
            const [selectable, docs] = await Promise.all([
                findSelectableProblemDocIds(domainId, actor, allDocIds),
                documentColl
                    .find({
                        domainId,
                        docType: HYDRO_PROBLEM_DOCTYPE,
                        docId: { $in: allDocIds },
                        archivedAt: { $exists: false },
                    })
                    .project({ domainId: 1, docId: 1, hidden: 1, archivedAt: 1, schoolBank: 1, owner: 1, authoringMode: 1 })
                    .toArray(),
            ]);
            for (const doc of docs) {
                if (selectable.has(doc.docId) || canActorViewProblemDoc(actor, doc, domainId)) {
                    visibleDocIds.add(doc.docId);
                }
            }
        }
    }

    const serializedNodes = nodes.map((node) => {
        const serialized = serializeNode(node);
        if (visibleDocIds !== null && serialized.problemDocIds !== undefined) {
            serialized.problemDocIds = serialized.problemDocIds.filter((docId) => visibleDocIds!.has(docId));
        }
        return serialized;
    });
    const visibleBoundCourses = canSeeFullDetails || isCourseAdmin
        ? boundCourses
        : boundCourses.filter((c) => c.owner === actor._id || c.maintainer.includes(actor._id));
    const visibleSourcePublicMap = sourcePublicMap && canReadPublicMindmap(actor, sourcePublicMap) ? sourcePublicMap : null;

    return {
        map: serializeTeacherMap(map),
        nodes: serializedNodes,
        canEdit,
        canClone,
        boundCourses: visibleBoundCourses.map((c) => ({ tid: c.docId.toHexString(), title: c.title })),
        ...(visibleSourcePublicMap
            ? {
                  sourcePublicMapSummary: {
                      _id: visibleSourcePublicMap._id.toHexString(),
                      title: visibleSourcePublicMap.title,
                      publicVisibility: visibleSourcePublicMap.publicVisibility,
                      updatedAt: visibleSourcePublicMap.updatedAt.toISOString(),
                  },
              }
            : {}),
    };
}

/* ─── 1. Public Read-Only Routes ─── */

class MindmapPage extends Handler {
    noCheckPermView = true;

    @param('map', Types.ObjectId, true)
    @param('virtualOwnerUid', Types.String, true)
    async get(_args: unknown, requestedMapId?: ObjectId, rawVirtualOwnerUid?: string) {
        const domainId = String(this.domain?._id || '');
        const filterVirtualOwnerUid = parseOptionalVirtualOwnerUid(rawVirtualOwnerUid, 'virtualOwnerUid');
        // Security-first: `/mindmap` strictly shows ONLY `kind:'public', publicVisibility:'public'` maps (no drafts, no teachers_only, no teacher maps, no edit entry).
        const allPublicMaps = await listPublicMindmaps({ visibilities: ['public'], internalUnfiltered: true });
        const ownerUids = [
            ...allPublicMaps.map((m) => m.ownerUid).filter((uid): uid is number => typeof uid === 'number' && uid > 0),
            ...(filterVirtualOwnerUid !== null ? [filterVirtualOwnerUid] : []),
        ];
        const virtualOwners = await resolveVirtualOwnersGracefully(ownerUids);

        const optionMap = new Map<number, MindmapVirtualAccountSummary>();
        for (const map of allPublicMaps) {
            if (typeof map.ownerUid === 'number' && map.ownerUid > 0) {
                const summary = virtualOwners.get(map.ownerUid);
                if (summary) optionMap.set(summary.uid, summary);
            }
        }
        if (filterVirtualOwnerUid !== null) {
            const requestedOwner = virtualOwners.get(filterVirtualOwnerUid);
            if (requestedOwner) optionMap.set(requestedOwner.uid, requestedOwner);
        }
        const virtualAccountOptions = [...optionMap.values()].sort(
            (left, right) => left.uname.localeCompare(right.uname, 'zh-CN') || left.uid - right.uid,
        );

        const filteredMaps =
            filterVirtualOwnerUid !== null
                ? allPublicMaps.filter((map) => map.ownerUid === filterVirtualOwnerUid)
                : allPublicMaps;

        const selected = requestedMapId
            ? filteredMaps.find((map) => map._id.equals(requestedMapId))
            : pickDefaultPublicMindmap(filteredMaps);
        if (requestedMapId && !selected) {
            throw new NotFoundError(localizedErrorText`公共导图`, requestedMapId.toHexString());
        }

        const exposeProblemMetadata = canExposeProblemMetadata(this.user, domainId);
        const nodes = selected ? await listAllNodes(selected._id, selected) : [];

        this.response.template = 'mindmap_main.html';
        this.response.body = {
            maps: filteredMaps.map((map) => serializePublicMap(map, virtualOwners)),
            activeMap: selected ? serializePublicMap(selected, virtualOwners) : null,
            nodes: nodes.map((node) => serializePublicBrowseNode(node, exposeProblemMetadata)),
            ...(filterVirtualOwnerUid !== null ? { virtualOwnerUid: filterVirtualOwnerUid } : {}),
            ...(virtualAccountOptions.length ? { virtualAccountOptions } : {}),
        };
    }
}

class ProblemsApi extends Handler {
    @param('mapId', Types.ObjectId)
    @param('nodeId', Types.ObjectId)
    @param('includeStatus', Types.Boolean, true)
    @param('includeDescendants', Types.Boolean, true)
    async get(
        _args: { domainId: string },
        mapId: ObjectId,
        nodeId: ObjectId,
        includeStatus = false,
        includeDescendants = true,
    ) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const hasPerm = (perm: bigint) => typeof actor.hasPerm === 'function' && actor.hasPerm(perm) === true;
        const canViewDomain = isSystemAdmin(actor) || actor.hasPriv(PRIV_VIEW_ALL_DOMAIN_BIT) || hasPerm(PERM_VIEW_BIT);
        if (!canViewDomain) {
            throw new PermissionError(PERM_VIEW_BIT);
        }
        const canViewProblems = isSystemAdmin(actor) || hasPerm(PERM.PERM_VIEW_PROBLEM);
        if (!canViewProblems) {
            throw new PermissionError(PERM.PERM_VIEW_PROBLEM);
        }

        const notFound = () => new NotFoundError(localizedErrorText`导图节点`, nodeId.toHexString());
        const map = await getMindmapById(mapId);
        if (!map) throw notFound();

        if (map.kind === 'public') {
            if (!canReadPublicMindmap(actor, map)) throw notFound();
            const scope = await loadNodeScope(mapId, nodeId, map);
            const problems = await listPublicNodeProblems(domainId, scope, {
                mode: 'public',
                includeHidden: false,
                actor,
                includeDescendants,
            });
            this.response.body = { problems };
            return;
        }

        if (map.domainId !== domainId) throw notFound();
        const boundToManagedCourse = await isTeacherMapBoundToManagedCourse(domainId, map._id, actor);
        if (!canReadTeacherMindmap(actor, map, domainId, { boundToManagedCourse })) {
            throw notFound();
        }
        const scope = await loadNodeScope(mapId, nodeId, map);
        const editorMode = includeStatus === true && canEditTeacherMindmap(actor, map, domainId);
        const problems = await listTeacherNodeProblems({
            domainId,
            actor,
            scope,
            mode: editorMode ? 'editor' : 'visible',
            includeDescendants: editorMode ? false : includeDescendants,
        });
        this.response.body = { problems };
    }
}

/* ─── 2. Public Mindmap Admin Routes (PRIV_EDIT_SYSTEM || PRIV_MANAGE_PUBLIC_MINDMAP) ─── */

class PublicMindmapAdminBase extends Handler {
    async init() {
        await super.init();
        const actor = actorOf(this.user);
        if (canManagePublicMindmaps(actor)) return;
        logger.warn(
            'Mindmap admin access denied domain=%s actor=%s path=%s result=forbidden',
            String(this.domain?._id),
            String(this.user?._id ?? 'anonymous'),
            this.request.path,
        );
        throw new PrivilegeError(getManagePublicMindmapPriv());
    }
}

class AdminMindmapPage extends PublicMindmapAdminBase {
    @param('map', Types.ObjectId, true)
    async get(_args: unknown, mapId?: ObjectId) {
        this.response.template = 'admin_mindmap.html';
        this.response.body = await buildAdminSnapshot(String(this.domain?._id), mapId);
    }
}

class AdminProblemSearchApi extends PublicMindmapAdminBase {
    @param('q', Types.String, true)
    async get(_args: unknown, q = '') {
        this.response.body = {
            problems: await searchProblemsForPublicAdmin(String(this.domain?._id), actorOf(this.user), q),
        };
    }
}

class AdminNodeProblemsApi extends PublicMindmapAdminBase {
    @param('mapId', Types.ObjectId)
    @param('nodeId', Types.ObjectId)
    @param('includeDescendants', Types.Boolean, true)
    async get(_args: unknown, mapId: ObjectId, nodeId: ObjectId, includeDescendants = false) {
        const scope = await loadNodeScope(mapId, nodeId);
        if (scope.map.kind !== 'public') throw new NotFoundError(localizedErrorText`公共导图`, mapId.toHexString());
        const problems = await listPublicNodeProblems(String(this.domain?._id), scope, {
            mode: 'admin',
            includeHidden: true,
            actor: actorOf(this.user),
            includeDescendants,
        });
        this.response.body = { problems };
    }
}

class AdminMutateMaps extends PublicMindmapAdminBase {
    @param('payload', Types.String, true)
    async postCreate(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['title', 'description', 'layoutDirection', 'order', 'publicVisibility', 'ownerUid'], '创建公共导图请求');
        const { map } = await createPublicMindmap({
            domainId,
            actor,
            title: payload.title,
            description: payload.description,
            layoutDirection: payload.layoutDirection,
            order: payload.order,
            publicVisibility: payload.publicVisibility,
            ownerUid: payload.ownerUid,
        });
        this.response.body = { ok: true, ...(await buildAdminSnapshot(domainId, map._id)) };
    }

    @param('payload', Types.String, true)
    async postUpdate(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['id', 'mapId', 'expectedUpdatedAt', 'fields'], '更新公共导图请求');
        if (!isPlainObject(payload.fields)) throw new MindmapRequestError(localizedErrorText`fields 必须是对象`);
        const mapId = requiredString(payload, payload.mapId ? 'mapId' : 'id');
        const updated = await updatePublicMindmap({
            domainId,
            actor,
            mapId,
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            patch: payload.fields,
        });
        this.response.body = { ok: true, ...(await buildAdminSnapshot(domainId, updated._id)) };
    }

    @param('payload', Types.String, true)
    async postDelete(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['id', 'mapId', 'expectedUpdatedAt'], '删除公共导图请求');
        const mapId = requiredString(payload, payload.mapId ? 'mapId' : 'id');
        await deletePublicMindmap({
            domainId,
            actor,
            mapId,
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
        });
        this.response.body = { ok: true, ...(await buildAdminSnapshot(domainId)) };
    }

    @param('payload', Types.String, true)
    async postReorder(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['orderedMapIds'], '排序公共导图请求');
        if (!Array.isArray(payload.orderedMapIds)) throw new MindmapRequestError(localizedErrorText`orderedMapIds 必须是数组`);
        await reorderPublicMindmaps({
            domainId,
            actor,
            orderedMapIds: payload.orderedMapIds as string[],
        });
        this.response.body = { ok: true, ...(await buildAdminSnapshot(domainId)) };
    }
}

class AdminMutateNodes extends PublicMindmapAdminBase {
    @param('payload', Types.String, true)
    async postCreate(_args: unknown, payloadJson?: string) {
        await this.mutate('create', payloadJson);
    }

    @param('payload', Types.String, true)
    async postUpdate(_args: unknown, payloadJson?: string) {
        await this.mutate('update', payloadJson);
    }

    @param('payload', Types.String, true)
    async postMove(_args: unknown, payloadJson?: string) {
        await this.mutate('move', payloadJson);
    }

    @param('payload', Types.String, true)
    async postDelete(_args: unknown, payloadJson?: string) {
        await this.mutate('delete', payloadJson);
    }

    private async mutate(operation: 'create' | 'update' | 'move' | 'delete', payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        const mapId = requiredString(payload, 'mapId');
        const expectedMapUpdatedAt = requiredDate(payload, 'expectedMapUpdatedAt');
        if (operation === 'create') {
            assertOnlyKeys(
                payload,
                ['mapId', 'expectedMapUpdatedAt', 'parentId', 'expectedParentUpdatedAt', 'topic', 'description', 'color', 'tags'],
                '创建公共节点请求',
            );
            await createPublicNode({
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
            });
        } else if (operation === 'update') {
            assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'id', 'expectedUpdatedAt', 'fields'], '更新公共节点请求');
            if (!isPlainObject(payload.fields)) throw new MindmapRequestError(localizedErrorText`fields 必须是对象`);
            await updatePublicNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                id: requiredString(payload, 'id'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                patch: payload.fields,
            });
        } else if (operation === 'move') {
            assertOnlyKeys(
                payload,
                ['mapId', 'expectedMapUpdatedAt', 'id', 'newParentId', 'targetIndex', 'layoutSide', 'expectedUpdatedAt', 'expectedParentUpdatedAt'],
                '移动公共节点请求',
            );
            if (!Number.isSafeInteger(payload.targetIndex) || Number(payload.targetIndex) < 0) {
                throw new MindmapRequestError(localizedErrorText`targetIndex 无效`);
            }
            await movePublicNode({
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
            });
        } else {
            assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'id', 'expectedUpdatedAt'], '删除公共节点请求');
            await deletePublicNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                id: requiredString(payload, 'id'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            });
        }
        this.response.body = { ok: true, ...(await buildAdminSnapshot(domainId, mapId)) };
    }
}

class AdminMutateNodeProblems extends PublicMindmapAdminBase {
    @param('payload', Types.String, true)
    async postAttach(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['nodeId', 'docId'], '公共节点挂题请求');
        const result = await attachProblemToPublicNode({
            domainId,
            actor,
            nodeId: requiredString(payload, 'nodeId'),
            docId: requiredPositiveInt(payload, 'docId'),
        });
        this.response.body = {
            ok: true,
            changed: result.changed,
            docId: result.docId,
            knowledgeNodeIds: result.knowledgeNodeIds.map((id) => id.toHexString()),
            tag: result.tag,
        };
    }

    @param('payload', Types.String, true)
    async postDetach(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['nodeId', 'docId'], '公共节点卸题请求');
        const result = await detachProblemFromPublicNode({
            domainId,
            actor,
            nodeId: requiredString(payload, 'nodeId'),
            docId: requiredPositiveInt(payload, 'docId'),
        });
        this.response.body = {
            ok: true,
            changed: result.changed,
            docId: result.docId,
            knowledgeNodeIds: result.knowledgeNodeIds.map((id) => id.toHexString()),
            tag: result.tag,
        };
    }
}

class AdminMigrateNodeProblems extends PublicMindmapAdminBase {
    @param('payload', Types.String, true)
    async post(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['fromNodeId', 'toNodeId', 'scopeDomainId'], '批量迁移题目请求');
        const result = await migratePublicNodeProblems(
            requiredString(payload, 'fromNodeId'),
            requiredString(payload, 'toNodeId'),
            actor,
            {
                domainId,
                ...(typeof payload.scopeDomainId === 'string' && payload.scopeDomainId.trim()
                    ? { scopeDomainId: payload.scopeDomainId.trim() }
                    : {}),
            },
        );
        this.response.body = { ok: true, ...result };
    }
}

/* ─── 3. Teacher Personal Mindmap Routes ─── */

class TeacherMindmapBase extends Handler {
    async init() {
        await super.init();
        const actor = actorOf(this.user);
        if (!hasValidActorId(actor)) {
            throw new PermissionError();
        }
    }
}

class TeachMindmapsPage extends TeacherMindmapBase {
    async get() {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        if (!canUseTeacherMindmaps(actor)) throw new PermissionError();
        const [myMaps, publicMaps] = await Promise.all([
            listTeacherMindmaps({ domainId, actor }),
            listPublicMindmaps({ actor, visibilities: ['public', 'teachers_only'] }),
        ]);
        const boundCourses = await listCoursesBoundToMindmap(
            domainId,
            myMaps.map((m) => m._id),
        );
        const coursesByMap = new Map<string, Array<{ tid: string; title: string }>>();
        for (const course of boundCourses) {
            const hex = course.mindmapId.toHexString();
            const list = coursesByMap.get(hex) || [];
            list.push({ tid: course.docId.toHexString(), title: course.title });
            coursesByMap.set(hex, list);
        }
        const ownerUids = publicMaps.map((m) => m.ownerUid).filter((uid): uid is number => typeof uid === 'number' && uid > 0);
        const virtualOwners = await resolveVirtualOwnersGracefully(ownerUids);

        this.response.template = 'teach_mindmaps.html';
        this.response.body = {
            myMaps: myMaps.map((map) => ({
                ...serializeTeacherMap(map),
                boundCourses: coursesByMap.get(map._id.toHexString()) || [],
            })),
            publicMaps: publicMaps.map((map) => serializePublicMap(map, virtualOwners)),
        };
    }
}

class TeachMindmapEditPage extends TeacherMindmapBase {
    @param('mapId', Types.ObjectId)
    async get(_args: unknown, mapId: ObjectId) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const map = await getTeacherMindmap(domainId, mapId);
        if (!map) throw new NotFoundError(localizedErrorText`教师导图`, mapId.toHexString());
        const boundToManagedCourse = await isTeacherMapBoundToManagedCourse(domainId, map._id, actor);
        if (!canReadTeacherMindmap(actor, map, domainId, { boundToManagedCourse })) {
            throw new PermissionError();
        }
        this.response.template = 'teach_mindmap_edit.html';
        this.response.body = await buildTeacherEditorSnapshot(domainId, map, actor, boundToManagedCourse);
    }
}

class TeacherProblemSearchApi extends TeacherMindmapBase {
    @param('q', Types.String, true)
    async get(_args: unknown, q = '') {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        if (!canUseTeacherMindmaps(actor)) throw new PermissionError();
        this.response.body = { problems: await searchProblemsForTeacherSelection(domainId, actor, q) };
    }
}

class TeacherMutateMapsApi extends TeacherMindmapBase {
    @param('payload', Types.String, true)
    async postCreate(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['title', 'description', 'layoutDirection', 'courseId'], '创建教师导图请求');
        const { map } = await createTeacherMindmap({
            domainId,
            actor,
            title: payload.title,
            description: payload.description,
            layoutDirection: payload.layoutDirection,
            courseId: payload.courseId as string | undefined,
        });
        this.response.body = { ok: true, ...(await buildTeacherEditorSnapshot(domainId, map, actor, false)) };
    }

    @param('payload', Types.String, true)
    async postFork(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['publicMapId', 'title', 'description', 'courseId'], '派生教师导图请求');
        const result = await forkPublicMindmapForTeacher({
            domainId,
            actor,
            publicMapId: requiredString(payload, 'publicMapId'),
            title: payload.title,
            description: payload.description,
            courseId: payload.courseId as string | undefined,
        });
        this.response.body = {
            ok: true,
            nodeIdMap: result.nodeIdMap,
            remappedChapters: result.remappedChapters,
            truncatedNodeIds: result.truncatedNodeIds,
            ...(await buildTeacherEditorSnapshot(domainId, result.map, actor, false)),
        };
    }

    @param('payload', Types.String, true)
    async postClone(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['sourceMapId', 'title', 'description', 'courseId'], '克隆教师导图请求');
        const result = await cloneTeacherMindmap({
            domainId,
            actor,
            sourceMapId: requiredString(payload, 'sourceMapId'),
            title: payload.title,
            description: payload.description,
            courseId: payload.courseId as string | undefined,
        });
        this.response.body = {
            ok: true,
            nodeIdMap: result.nodeIdMap,
            remappedChapters: result.remappedChapters,
            skippedProblemCount: result.skippedProblemCount,
            ...(await buildTeacherEditorSnapshot(domainId, result.map, actor, false)),
        };
    }

    @param('payload', Types.String, true)
    async postUpdate(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['id', 'mapId', 'expectedUpdatedAt', 'fields'], '更新教师导图请求');
        if (!isPlainObject(payload.fields)) throw new MindmapRequestError(localizedErrorText`fields 必须是对象`);
        const mapId = requiredString(payload, payload.mapId ? 'mapId' : 'id');
        const updated = await updateTeacherMindmap({
            domainId,
            actor,
            mapId,
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            patch: payload.fields,
        });
        this.response.body = { ok: true, ...(await buildTeacherEditorSnapshot(domainId, updated, actor, false)) };
    }

    @param('payload', Types.String, true)
    async postDelete(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['id', 'mapId', 'expectedUpdatedAt'], '删除教师导图请求');
        const mapId = requiredString(payload, payload.mapId ? 'mapId' : 'id');
        await deleteTeacherMindmap({
            domainId,
            actor,
            mapId,
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
        });
        this.response.body = { ok: true, deletedMapId: mapId };
    }
}

class TeacherMutateNodesApi extends TeacherMindmapBase {
    @param('payload', Types.String, true)
    async postCreate(_args: unknown, payloadJson?: string) {
        await this.mutate('create', payloadJson);
    }

    @param('payload', Types.String, true)
    async postUpdate(_args: unknown, payloadJson?: string) {
        await this.mutate('update', payloadJson);
    }

    @param('payload', Types.String, true)
    async postMove(_args: unknown, payloadJson?: string) {
        await this.mutate('move', payloadJson);
    }

    @param('payload', Types.String, true)
    async postDelete(_args: unknown, payloadJson?: string) {
        await this.mutate('delete', payloadJson);
    }

    private async mutate(operation: 'create' | 'update' | 'move' | 'delete', payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        const mapId = requiredString(payload, 'mapId');
        const expectedMapUpdatedAt = requiredDate(payload, 'expectedMapUpdatedAt');
        if (operation === 'create') {
            assertOnlyKeys(
                payload,
                ['mapId', 'expectedMapUpdatedAt', 'parentId', 'expectedParentUpdatedAt', 'topic', 'description', 'color', 'tags', 'problemDocIds'],
                '创建教师节点请求',
            );
            await createTeacherNode({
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
                problemDocIds: payload.problemDocIds,
            });
        } else if (operation === 'update') {
            assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'id', 'expectedUpdatedAt', 'fields'], '更新教师节点请求');
            if (!isPlainObject(payload.fields)) throw new MindmapRequestError(localizedErrorText`fields 必须是对象`);
            await updateTeacherNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                id: requiredString(payload, 'id'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
                patch: payload.fields,
            });
        } else if (operation === 'move') {
            assertOnlyKeys(
                payload,
                ['mapId', 'expectedMapUpdatedAt', 'id', 'newParentId', 'targetIndex', 'layoutSide', 'expectedUpdatedAt', 'expectedParentUpdatedAt'],
                '移动教师节点请求',
            );
            if (!Number.isSafeInteger(payload.targetIndex) || Number(payload.targetIndex) < 0) {
                throw new MindmapRequestError(localizedErrorText`targetIndex 无效`);
            }
            await moveTeacherNode({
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
            });
        } else {
            assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'id', 'expectedUpdatedAt'], '删除教师节点请求');
            await deleteTeacherNode({
                domainId,
                actor,
                mapId,
                expectedMapUpdatedAt,
                id: requiredString(payload, 'id'),
                expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            });
        }
        const fresh = await getTeacherMindmap(domainId, mapId, { schemaChecked: true });
        if (!fresh) throw new NotFoundError(localizedErrorText`教师导图`, mapId);
        this.response.body = { ok: true, ...(await buildTeacherEditorSnapshot(domainId, fresh, actor, false)) };
    }
}

class TeacherMutateNodeProblemsApi extends TeacherMindmapBase {
    @param('payload', Types.String, true)
    async postSet(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'nodeId', 'expectedUpdatedAt', 'problemDocIds'], '设置节点题目请求');
        const mapId = requiredString(payload, 'mapId');
        const node = await setTeacherNodeProblems({
            domainId,
            actor,
            mapId,
            expectedMapUpdatedAt: requiredDate(payload, 'expectedMapUpdatedAt'),
            nodeId: requiredString(payload, 'nodeId'),
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            problemDocIds: payload.problemDocIds,
        });
        const fresh = await getTeacherMindmap(domainId, mapId, { schemaChecked: true });
        this.response.body = {
            ok: true,
            node: serializeNode(node),
            ...(fresh ? { map: serializeTeacherMap(fresh) } : {}),
        };
    }

    @param('payload', Types.String, true)
    async postAdd(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'nodeId', 'expectedUpdatedAt', 'problemDocIds'], '添加节点题目请求');
        const mapId = requiredString(payload, 'mapId');
        const node = await addTeacherNodeProblems({
            domainId,
            actor,
            mapId,
            expectedMapUpdatedAt: requiredDate(payload, 'expectedMapUpdatedAt'),
            nodeId: requiredString(payload, 'nodeId'),
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            problemDocIds: payload.problemDocIds,
        });
        const fresh = await getTeacherMindmap(domainId, mapId, { schemaChecked: true });
        this.response.body = {
            ok: true,
            node: serializeNode(node),
            ...(fresh ? { map: serializeTeacherMap(fresh) } : {}),
        };
    }

    @param('payload', Types.String, true)
    async postRemove(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'nodeId', 'expectedUpdatedAt', 'docId'], '移除节点题目请求');
        const mapId = requiredString(payload, 'mapId');
        const node = await removeTeacherNodeProblem({
            domainId,
            actor,
            mapId,
            expectedMapUpdatedAt: requiredDate(payload, 'expectedMapUpdatedAt'),
            nodeId: requiredString(payload, 'nodeId'),
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            docId: requiredPositiveInt(payload, 'docId'),
        });
        const fresh = await getTeacherMindmap(domainId, mapId, { schemaChecked: true });
        this.response.body = {
            ok: true,
            node: serializeNode(node),
            ...(fresh ? { map: serializeTeacherMap(fresh) } : {}),
        };
    }

    @param('payload', Types.String, true)
    async postReorder(_args: unknown, payloadJson?: string) {
        await this.postSet(_args, payloadJson);
    }

    @param('payload', Types.String, true)
    async postClean(_args: unknown, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['mapId', 'expectedMapUpdatedAt', 'nodeId', 'expectedUpdatedAt'], '清理失效题目请求');
        const mapId = requiredString(payload, 'mapId');
        const nodeId = payload.nodeId === 'all' ? 'all' : requiredString(payload, 'nodeId');
        const { node, removedDocIds, updatedNodeIds } = await cleanInvalidTeacherNodeProblems({
            domainId,
            actor,
            mapId,
            expectedMapUpdatedAt: requiredDate(payload, 'expectedMapUpdatedAt'),
            nodeId,
            ...(nodeId !== 'all' ? { expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt') } : {}),
        });
        const fresh = await getTeacherMindmap(domainId, mapId, { schemaChecked: true });
        this.response.body = {
            ok: true,
            ...(node ? { node: serializeNode(node) } : {}),
            removedDocIds,
            updatedNodeIds,
            ...(fresh ? { map: serializeTeacherMap(fresh) } : {}),
        };
    }

    @param('payload', Types.String, true)
    async postCleanupInvalid(_args: unknown, payloadJson?: string) {
        await this.postClean(_args, payloadJson);
    }
}

class TeacherUpstreamDiffApi extends TeacherMindmapBase {
    @param('mapId', Types.ObjectId)
    async get(_args: unknown, mapId: ObjectId) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const preview = await previewUpstreamPullDiff({ domainId, actor, teacherMapId: mapId });
        this.response.body = preview;
    }

    @param('mapId', Types.ObjectId)
    @param('payload', Types.String, true)
    async post(_args: unknown, mapId: ObjectId, payloadJson?: string) {
        const domainId = String(this.domain?._id);
        const actor = actorOf(this.user);
        const payload = parsePayload(payloadJson, this.request.body as Record<string, unknown>);
        assertOnlyKeys(payload, ['expectedUpdatedAt', 'addPublicNodeIds', 'addProblemsByNodeId'], '应用上游增量更新请求');
        const result = await applyUpstreamPullDiff({
            domainId,
            actor,
            teacherMapId: mapId,
            expectedUpdatedAt: requiredDate(payload, 'expectedUpdatedAt'),
            addPublicNodeIds: payload.addPublicNodeIds as string[] | undefined,
            addProblemsByNodeId: payload.addProblemsByNodeId as Record<string, number[]> | undefined,
        });
        this.response.body = {
            ok: true,
            addedNodeIds: result.addedNodes.map((n) => n._id.toHexString()),
            updatedNodeIds: result.updatedNodeIds,
            addedProblemCount: result.addedProblemCount,
            ...(await buildTeacherEditorSnapshot(domainId, result.map, actor, false)),
        };
    }
}

/* ─── 4. Retired Legacy Route Tombstones (HTTP 410 Gone) ─── */

const RETIRED_SHARED_SUBTREE_MESSAGE =
    '共享导图子树编辑入口已下线：公共导图请前往 /admin/mindmap 管理，个人教学导图请前往 /teach/mindmaps 或课程工作台编辑。';

class RetiredCourseSubtreeEditHandler extends Handler {
    noCheckPermView = true;

    async get() {
        this.response.status = 410;
        this.response.body = { error: RETIRED_SHARED_SUBTREE_MESSAGE, redirectHint: '/teach/mindmaps' };
    }

    async post() {
        this.response.status = 410;
        this.response.body = { error: RETIRED_SHARED_SUBTREE_MESSAGE, redirectHint: '/teach/mindmaps' };
    }
}

class AdminRebuildGoneHandler extends PublicMindmapAdminBase {
    async post() {
        this.response.status = 410;
        this.response.body = {
            error: 'rebuild 功能已下线（PLAN P2.2）：多级树由迁移脚本维护，从 problem.categories 重建会摧毁多级结构与挂题。',
        };
    }
}

export function applyHandlers(ctx: Context) {
    // 1. Public read-only routes
    ctx.Route('mindmap_main', '/mindmap', MindmapPage);
    ctx.Route('mindmap_api_problems', '/api/mindmap/problems', ProblemsApi);

    // 2. Public mindmap admin routes
    ctx.Route('admin_mindmap', '/admin/mindmap', AdminMindmapPage);
    ctx.Route('admin_mindmap_problem_search', '/api/mindmap/admin/problems', AdminProblemSearchApi);
    ctx.Route('admin_mindmap_node_problems', '/api/mindmap/admin/node-problems', AdminNodeProblemsApi);
    ctx.Route('admin_mindmap_maps', '/admin/mindmap/maps', AdminMutateMaps);
    ctx.Route('admin_mindmap_nodes', '/admin/mindmap/nodes', AdminMutateNodes);
    ctx.Route('admin_mindmap_node_problems_mutate', '/admin/mindmap/node-problems', AdminMutateNodeProblems);
    ctx.Route('admin_mindmap_migrate_node_problems', '/admin/mindmap/migrate-node-problems', AdminMigrateNodeProblems);
    ctx.Route('admin_mindmap_rebuild', '/admin/mindmap/rebuild', AdminRebuildGoneHandler);

    // 3. Teacher personal mindmap routes
    ctx.Route('teach_mindmaps', '/teach/mindmaps', TeachMindmapsPage);
    ctx.Route('teach_mindmap_edit', '/teach/mindmaps/:mapId/edit', TeachMindmapEditPage);
    ctx.Route('teacher_mindmap_problem_search', '/api/mindmap/teacher/problems', TeacherProblemSearchApi);
    ctx.Route('teacher_mindmap_maps', '/api/mindmap/teacher/maps', TeacherMutateMapsApi);
    ctx.Route('teacher_mindmap_nodes', '/api/mindmap/teacher/nodes', TeacherMutateNodesApi);
    ctx.Route('teacher_mindmap_node_problems', '/api/mindmap/teacher/node-problems', TeacherMutateNodeProblemsApi);
    ctx.Route('teacher_mindmap_upstream_diff', '/api/mindmap/teacher/:mapId/upstream-diff', TeacherUpstreamDiffApi);

    // 4. Retired legacy shared-subtree edit tombstones (HTTP 410)
    ctx.Route('mindmap_course_edit_gone', '/mindmap/:nodeId/edit', RetiredCourseSubtreeEditHandler);
    ctx.Route('mindmap_course_nodes_gone', '/mindmap/:nodeId/nodes', RetiredCourseSubtreeEditHandler);
    ctx.Route('mindmap_course_attribution_gone', '/mindmap/:nodeId/attribution', RetiredCourseSubtreeEditHandler);
    ctx.Route('admin_mindmap_course_nodes_gone', '/admin/mindmap/course-nodes', RetiredCourseSubtreeEditHandler);
}
