import { ObjectId } from 'hydrooj';
import {
    canReadMindmap,
    canReadPublicMindmap,
    hasValidActorId,
} from './access';
import {
    assertMindmapSchemaMigrated,
    assertValidMindmapDoc,
    assertValidMindmapNodeDoc,
    mapsColl,
    nodesColl,
} from './db';
import { isTeacherMapBoundToManagedCourse } from './problem-scope';
import type {
    MindmapActor,
    MindmapDoc,
    MindmapNodeDoc,
    PublicMindmapDoc,
    PublicMindmapVisibility,
    TeacherMindmapDoc,
} from './types';

export interface TeachKnowledgeSourceNode {
    id: string;
    parentId: string | null;
    title: string;
    description?: string;
    order: number;
    /** Public maps: tags on this node. Teacher maps: always []. */
    tags: string[];
    /** Teacher maps: ordered pointer docIds (max 500). Public maps: always []. */
    problemDocIds: number[];
    /** Teacher maps: optional upstream public node id. */
    sourcePublicNodeId?: string | null;
}

export interface TeachPublicKnowledgeSource {
    kind: 'public';
    mapId: string;
    title: string;
    description?: string;
    rootNodeId: string;
    order: number;
    publicVisibility: PublicMindmapVisibility;
    ownerUid: number | null;
    /** Direct children of root have `parentId: null`. Ordered by `(parentId, order, id)`. */
    nodes: TeachKnowledgeSourceNode[];
}

export interface TeachTeacherKnowledgeSource {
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
    /** Pointer docIds attached directly on the root node (if any). */
    rootProblemDocIds: number[];
    /** Direct children of root have `parentId: null`. Ordered by `(parentId, order, id)`. */
    nodes: TeachKnowledgeSourceNode[];
}

export type TeachKnowledgeSource = TeachPublicKnowledgeSource | TeachTeacherKnowledgeSource;

export interface TeachKnowledgeSourcesResult {
    publicMaps: TeachPublicKnowledgeSource[];
    myMaps: TeachTeacherKnowledgeSource[];
}

export interface ListTeachKnowledgeSourcesInput {
    domainId?: string;
    actor?: MindmapActor | null;
}

function idHex(value: unknown, label: string): string {
    if (value instanceof ObjectId) return value.toHexString();
    if (typeof value === 'string' && ObjectId.isValid(value)) return new ObjectId(value).toHexString();
    throw new TypeError(`teach knowledge ${label} is not an id`);
}

function compareSourceNodes(left: TeachKnowledgeSourceNode, right: TeachKnowledgeSourceNode): number {
    if (left.parentId !== right.parentId) {
        if (left.parentId === null) return -1;
        if (right.parentId === null) return 1;
        return left.parentId < right.parentId ? -1 : 1;
    }
    if (left.order !== right.order) return left.order < right.order ? -1 : 1;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
}

function buildValidatedSourceNodes(
    map: MindmapDoc,
    rawDocuments: MindmapNodeDoc[],
): { root: MindmapNodeDoc; nodes: TeachKnowledgeSourceNode[] } {
    const mapId = idHex(map._id, 'map');
    const rootId = idHex(map.rootNodeId, 'root');
    const byId = new Map<string, MindmapNodeDoc>();
    for (const raw of rawDocuments) {
        const node = assertValidMindmapNodeDoc(raw, map.kind);
        const id = idHex(node._id, 'node');
        if (byId.has(id)) throw new Error(`teach knowledge duplicate node map=${mapId} node=${id}`);
        if (idHex(node.mapId, 'node map') !== mapId) throw new Error(`teach knowledge node belongs to another map map=${mapId} node=${id}`);
        byId.set(id, node);
    }
    const root = byId.get(rootId);
    if (!root || root.parentId !== null) throw new Error(`teach knowledge root invariant failed map=${mapId} root=${rootId}`);

    const children = new Map<string, string[]>();
    for (const [id, node] of byId) {
        if (id === rootId) continue;
        if (node.parentId === null) throw new Error(`teach knowledge extra root map=${mapId} node=${id}`);
        const parentId = idHex(node.parentId, 'parent');
        if (!byId.has(parentId)) throw new Error(`teach knowledge parent missing map=${mapId} node=${id} parent=${parentId}`);
        const siblings = children.get(parentId) ?? [];
        siblings.push(id);
        children.set(parentId, siblings);
    }

    const seen = new Set<string>([rootId]);
    const stack = [rootId];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined) break;
        for (const child of children.get(current) ?? []) {
            if (seen.has(child)) throw new Error(`teach knowledge cycle map=${mapId} node=${child}`);
            seen.add(child);
            stack.push(child);
        }
    }
    if (seen.size !== byId.size) {
        throw new Error(`teach knowledge unreachable nodes map=${mapId} reachable=${seen.size} total=${byId.size}`);
    }

    const nodes: TeachKnowledgeSourceNode[] = [];
    for (const [id, node] of byId) {
        if (id === rootId) continue;
        const parentId = idHex(node.parentId, 'parent');
        if (node.description != null && typeof node.description !== 'string') {
            throw new TypeError(`mindmap node description must be a string node=${id}`);
        }
        nodes.push({
            id,
            parentId: parentId === rootId ? null : parentId,
            title: node.topic,
            ...(node.description != null ? { description: node.description } : {}),
            order: node.order,
            tags: map.kind === 'public' ? [...node.tags] : [],
            problemDocIds: map.kind === 'teacher' ? [...(node.problemDocIds ?? [])] : [],
            ...(map.kind === 'teacher'
                ? { sourcePublicNodeId: node.sourcePublicNodeId ? node.sourcePublicNodeId.toHexString() : null }
                : {}),
        });
    }
    nodes.sort(compareSourceNodes);
    return { root, nodes };
}

function toPublicSource(map: PublicMindmapDoc, rawNodes: MindmapNodeDoc[]): TeachPublicKnowledgeSource {
    const { nodes } = buildValidatedSourceNodes(map, rawNodes);
    return {
        kind: 'public',
        mapId: map._id.toHexString(),
        title: map.title,
        ...(map.description ? { description: map.description } : {}),
        rootNodeId: map.rootNodeId.toHexString(),
        order: map.order,
        publicVisibility: map.publicVisibility,
        ownerUid: map.ownerUid ?? null,
        nodes,
    };
}

function toTeacherSource(map: TeacherMindmapDoc, rawNodes: MindmapNodeDoc[]): TeachTeacherKnowledgeSource {
    const { root, nodes } = buildValidatedSourceNodes(map, rawNodes);
    return {
        kind: 'teacher',
        mapId: map._id.toHexString(),
        domainId: map.domainId,
        ownerUid: map.ownerUid,
        title: map.title,
        ...(map.description ? { description: map.description } : {}),
        rootNodeId: map.rootNodeId.toHexString(),
        order: map.order,
        sourcePublicMapId: map.sourcePublicMapId ? map.sourcePublicMapId.toHexString() : null,
        sourcePublicMapSyncedAt: map.sourcePublicMapSyncedAt ? map.sourcePublicMapSyncedAt.toISOString() : null,
        rootProblemDocIds: [...(root.problemDocIds ?? [])],
        nodes,
    };
}

/**
 * Dual-track knowledge sources for `teach-bank.ts`:
 * - `publicMaps`: published (`public` / `teachers_only`) public mindmaps readable by `actor`
 * - `myMaps`: teacher's own `kind:'teacher'` mindmaps in `domainId`
 */
export async function listTeachKnowledgeSources(
    input: ListTeachKnowledgeSourcesInput = {},
): Promise<TeachKnowledgeSourcesResult> {
    await assertMindmapSchemaMigrated();
    const actor = input.actor ?? null;
    const domainId = typeof input.domainId === 'string' && input.domainId.trim() ? input.domainId.trim() : '';

    const [rawPublicMaps, rawTeacherMaps] = await Promise.all([
        mapsColl
            .find({ kind: 'public', publicVisibility: { $in: ['public', 'teachers_only'] } } as any)
            .sort({ order: 1, _id: 1 })
            .toArray(),
        domainId && hasValidActorId(actor)
            ? mapsColl
                  .find({ kind: 'teacher', domainId, ownerUid: actor._id } as any)
                  .sort({ updatedAt: -1, _id: -1 })
                  .toArray()
            : Promise.resolve([] as MindmapDoc[]),
    ]);

    const visiblePublicMaps: PublicMindmapDoc[] = [];
    for (const raw of rawPublicMaps) {
        const validated = assertValidMindmapDoc(raw);
        if (validated.kind !== 'public') throw new Error(`unexpected map kind id=${validated._id}`);
        if (canReadPublicMindmap(actor, validated)) visiblePublicMaps.push(validated);
    }

    const ownedTeacherMaps: TeacherMindmapDoc[] = [];
    for (const raw of rawTeacherMaps) {
        const validated = assertValidMindmapDoc(raw);
        if (validated.kind !== 'teacher') throw new Error(`unexpected map kind id=${validated._id}`);
        ownedTeacherMaps.push(validated);
    }

    const allMapIds = [...visiblePublicMaps.map((m) => m._id), ...ownedTeacherMaps.map((m) => m._id)];
    const nodesByMap = new Map<string, MindmapNodeDoc[]>();
    if (allMapIds.length) {
        const allNodes = await nodesColl
            .find({ mapId: { $in: allMapIds } })
            .sort({ mapId: 1, parentId: 1, order: 1, _id: 1 })
            .toArray();
        for (const node of allNodes) {
            const hex = idHex(node.mapId, 'node map');
            const list = nodesByMap.get(hex) ?? [];
            list.push(node);
            nodesByMap.set(hex, list);
        }
    }

    return {
        publicMaps: visiblePublicMaps.map((map) => toPublicSource(map, nodesByMap.get(map._id.toHexString()) ?? [])),
        myMaps: ownedTeacherMaps.map((map) => toTeacherSource(map, nodesByMap.get(map._id.toHexString()) ?? [])),
    };
}

/**
 * Load a single bound mindmap source (`public` or `teacher`) by `TrainingDoc.mindmapId`
 * for course chapter generation and student course mindmap projection.
 */
export async function getMindmapSourceForCourse(input: {
    domainId: string;
    mapId: ObjectId | string;
    actor?: MindmapActor | null;
    /** Internal course projection (e.g. student viewing enrolled course mindmap or chapter generation). */
    allowBoundCourseRead?: boolean;
}): Promise<TeachKnowledgeSource | null> {
    await assertMindmapSchemaMigrated();
    const oid = input.mapId instanceof ObjectId ? input.mapId : ObjectId.isValid(input.mapId) ? new ObjectId(input.mapId) : null;
    if (!oid) return null;
    const raw = await mapsColl.findOne({ _id: oid });
    if (!raw) return null;
    const map = assertValidMindmapDoc(raw);
    if (map.kind === 'teacher' && map.domainId !== input.domainId) return null;
    if (!input.allowBoundCourseRead) {
        const bound =
            map.kind === 'teacher'
                ? await isTeacherMapBoundToManagedCourse(input.domainId, map._id, input.actor ?? null)
                : false;
        if (!canReadMindmap(input.actor ?? null, map, input.domainId, { boundToManagedCourse: bound })) return null;
    }
    const rawNodes = await nodesColl
        .find({ mapId: map._id })
        .sort({ parentId: 1, order: 1, _id: 1 })
        .toArray();
    return map.kind === 'public' ? toPublicSource(map, rawNodes) : toTeacherSource(map, rawNodes);
}
