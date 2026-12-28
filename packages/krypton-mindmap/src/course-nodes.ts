import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ObjectId, PRIV, PrivilegeError } from 'hydrooj';
import { getMergedMap, nodesColl } from './db';
import { MindmapConflictError, MindmapRequestError } from './error';
import type { CourseNodeVisibility, MindmapNode } from './types';

export { getMergedMap };
export type { CourseNodeVisibility };

const logger = new Logger('krypton-mindmap.course-nodes');
const MAX_OWNER_UIDS = 50;

export const COURSE_NODE_VISIBILITIES = ['public', 'hidden', 'private'] as const;

export type CourseNodeAccessScenario =
    | 'public_browse'
    | 'teach_compose'
    | 'problem_authoring'
    | 'course_bind'
    | 'course_editor_read'
    | 'course_editor_write'
    | 'profile_public';

export interface CourseNodeView {
    id: string;
    title: string;
    order: number;
    visibility: CourseNodeVisibility;
    ownerUids: number[];
}

export interface MindmapActor {
    _id: number;
    hasPriv(...privileges: number[]): boolean;
}

interface CourseNodeSettings {
    actor: MindmapActor;
    nodeId: string;
    expectedUpdatedAt: Date;
    visibility: CourseNodeVisibility;
    ownerUids: number[];
}

export interface CourseNodeAccessOptions {
    boundCourseNodeIds?: ReadonlySet<string>;
    currentBoundCourseNodeId?: string | null;
    includeHidden?: boolean;
}

function sameId(left: ObjectId | null | undefined, right: ObjectId | null | undefined): boolean {
    if (!left || !right) return false;
    return left.equals(right);
}

function parseNodeId(value: ObjectId | string): ObjectId {
    if (value instanceof ObjectId) return value;
    if (typeof value !== 'string' || !ObjectId.isValid(value)) throw new MindmapRequestError(localizedErrorText`节点编号无效`);
    return new ObjectId(value);
}

function canonicalOwnerUids(values: unknown): number[] {
    if (!Array.isArray(values)) throw new MindmapRequestError(localizedErrorText`负责教师必须是数组`);
    const seen = new Set<number>();
    const owners: number[] = [];
    for (const value of values) {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
            throw new MindmapRequestError(localizedErrorText`负责教师必须是正整数`);
        }
        if (seen.has(value)) continue;
        seen.add(value);
        owners.push(value);
    }
    if (owners.length > MAX_OWNER_UIDS) throw new MindmapRequestError(localizedErrorText`负责教师最多 50 人`);
    owners.sort((left, right) => left - right);
    return owners;
}

export function isCourseNodeVisibility(value: unknown): value is CourseNodeVisibility {
    return value === 'public' || value === 'hidden' || value === 'private';
}

export function assertCourseVisibility(value: unknown): CourseNodeVisibility {
    if (!isCourseNodeVisibility(value)) throw new MindmapRequestError(localizedErrorText`课程公开状态无效`);
    return value;
}

export function toCourseView(node: MindmapNode): CourseNodeView {
    if (!isCourseNodeVisibility(node.courseVisibility)) {
        throw new MindmapRequestError(localizedErrorText`课程节点缺少公开状态或负责教师`);
    }
    if (!Array.isArray(node.ownerUids) || node.ownerUids.some((uid) => typeof uid !== 'number')) {
        throw new MindmapRequestError(localizedErrorText`课程节点缺少公开状态或负责教师`);
    }
    return {
        id: node._id.toHexString(),
        title: node.topic,
        order: node.order,
        visibility: node.courseVisibility,
        ownerUids: [...node.ownerUids],
    };
}

export async function listCourseNodes(): Promise<CourseNodeView[]> {
    const map = await getMergedMap();
    const nodes = await nodesColl.find({ mapId: map._id, parentId: map.rootNodeId }).sort({ order: 1, _id: 1 }).toArray();
    return nodes.map((node) => toCourseView(node));
}

/** The course node that is `nodeId` or one of its ancestors. The merged root has none. */
export async function courseNodeOf(nodeId: ObjectId | string): Promise<CourseNodeView | null> {
    const map = await getMergedMap();
    const id = parseNodeId(nodeId);
    if (id.equals(map.rootNodeId)) return null;
    const nodes = await nodesColl.find({ mapId: map._id }).toArray();
    const byId = new Map(nodes.map((node) => [node._id.toHexString(), node]));
    const node = byId.get(id.toHexString());
    if (!node) throw new MindmapRequestError(localizedErrorText`导图节点不存在`);
    return courseNodeInTree(map.rootNodeId, node, byId);
}

export function courseNodeInTree(rootNodeId: ObjectId, node: MindmapNode, byId: ReadonlyMap<string, MindmapNode>): CourseNodeView | null {
    let current = node;
    const seen = new Set<string>();
    while (current.parentId) {
        const currentId = current._id.toHexString();
        if (seen.has(currentId)) throw new MindmapRequestError(localizedErrorText`知识图谱节点形成了环`);
        seen.add(currentId);
        if (sameId(current.parentId, rootNodeId)) return toCourseView(current);
        const parent = byId.get(current.parentId.toHexString());
        if (!parent) throw new MindmapRequestError(localizedErrorText`知识图谱节点缺少父节点`);
        current = parent;
    }
    if (sameId(current._id, rootNodeId)) return null;
    throw new MindmapRequestError(localizedErrorText`知识图谱节点不在总根下面`);
}

function hasValidActorId(actor: MindmapActor | null | undefined): actor is MindmapActor {
    return Boolean(actor && typeof actor._id === 'number' && Number.isSafeInteger(actor._id) && actor._id > 0);
}

export function canEditCourseSubtree(actor: MindmapActor | null | undefined, course: CourseNodeView): boolean {
    if (!isCourseNodeVisibility(course.visibility) || !actor) return false;
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    return hasValidActorId(actor) && course.ownerUids.includes(actor._id);
}

/** Public mindmap browsing, course dropdown, direct /mindmap?course=, and read-only path visibility. */
export function canSeeCourseNode(actor: MindmapActor | null | undefined, course: CourseNodeView): boolean {
    if (!isCourseNodeVisibility(course.visibility)) return false;
    if (course.visibility === 'public') return true;
    return canEditCourseSubtree(actor, course);
}

/** Teach compose knowledge tree, bank filter, placement, and preview. Hidden courses stay usable (A70). */
export function canUseCourseNodeInTeach(actor: MindmapActor | null | undefined, course: CourseNodeView): boolean {
    if (!isCourseNodeVisibility(course.visibility)) return false;
    if (course.visibility === 'public' || course.visibility === 'hidden') return true;
    return canEditCourseSubtree(actor, course);
}

/** Problem authoring selector & tag directory. Public-only mode excludes hidden and private; authoring mode gates private by owner/admin. */
export function canSelectCourseNodeForProblem(
    actor: MindmapActor | null | undefined,
    course: CourseNodeView,
    options: { includeHidden?: boolean } = {},
): boolean {
    if (!isCourseNodeVisibility(course.visibility)) return false;
    const includeHidden = options.includeHidden !== false;
    if (course.visibility === 'public') return true;
    if (!includeHidden) return false;
    if (course.visibility === 'hidden') return true;
    return canEditCourseSubtree(actor, course);
}

/** Course binding selector & save validation. Existing bound courses keep their current private binding without opening new bindings. */
export function canBindCourseNodeToCourse(
    actor: MindmapActor | null | undefined,
    course: CourseNodeView,
    options: { currentBoundCourseNodeId?: string | null } = {},
): boolean {
    if (!isCourseNodeVisibility(course.visibility)) return false;
    if (course.visibility === 'public' || course.visibility === 'hidden') return true;
    if (canEditCourseSubtree(actor, course)) return true;
    return Boolean(options.currentBoundCourseNodeId && options.currentBoundCourseNodeId === course.id);
}

/** Read access to GET /mindmap/:nodeId/edit: admin/owners (editable) or same-domain bound course owner/maintainer (read-only). */
export function canReadCourseNodeEditor(
    actor: MindmapActor | null | undefined,
    course: CourseNodeView,
    boundCourseNodeIds: ReadonlySet<string>,
): boolean {
    if (!isCourseNodeVisibility(course.visibility) || !actor) return false;
    if (canEditCourseSubtree(actor, course)) return true;
    return hasValidActorId(actor) && boundCourseNodeIds.has(course.id);
}

/** Read access to /api/mindmap/problems: anyone who can browse the course node, or same-domain bound course owner/maintainer. */
export function canReadCourseNodeProblems(
    actor: MindmapActor | null | undefined,
    course: CourseNodeView,
    boundCourseNodeIds: ReadonlySet<string>,
): boolean {
    if (!isCourseNodeVisibility(course.visibility)) return false;
    if (canSeeCourseNode(actor, course)) return true;
    return hasValidActorId(actor) && boundCourseNodeIds.has(course.id);
}

/** Public user profile completion histograms strictly expose only public course nodes. */
export function isPublicProfileCourseNode(course: Pick<CourseNodeView, 'visibility'> | { courseVisibility?: unknown }): boolean {
    const visibility = 'visibility' in course ? course.visibility : course.courseVisibility;
    return visibility === 'public';
}

export function canAccessCourseNode(
    scenario: CourseNodeAccessScenario,
    actor: MindmapActor | null | undefined,
    course: CourseNodeView,
    options: CourseNodeAccessOptions = {},
): boolean {
    switch (scenario) {
        case 'public_browse':
            return canSeeCourseNode(actor, course);
        case 'teach_compose':
            return canUseCourseNodeInTeach(actor, course);
        case 'problem_authoring':
            return canSelectCourseNodeForProblem(actor, course, { includeHidden: options.includeHidden });
        case 'course_bind':
            return canBindCourseNodeToCourse(actor, course, { currentBoundCourseNodeId: options.currentBoundCourseNodeId });
        case 'course_editor_read':
            return canReadCourseNodeEditor(actor, course, options.boundCourseNodeIds ?? new Set());
        case 'course_editor_write':
            return canEditCourseSubtree(actor, course);
        case 'profile_public':
            return isPublicProfileCourseNode(course);
        default: {
            const exhaustive: never = scenario;
            throw new TypeError(`unknown course node access scenario ${String(exhaustive)}`);
        }
    }
}

export async function setCourseNodeSettings(input: CourseNodeSettings): Promise<CourseNodeView> {
    const map = await getMergedMap();
    if (!input.actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
    const visibility = assertCourseVisibility(input.visibility);
    const ownerUids = canonicalOwnerUids(input.ownerUids);
    if (!(input.expectedUpdatedAt instanceof Date) || Number.isNaN(input.expectedUpdatedAt.getTime())) {
        throw new MindmapRequestError(localizedErrorText`节点版本无效`);
    }
    const nodeId = parseNodeId(input.nodeId);
    const now = new Date(Math.max(Date.now(), input.expectedUpdatedAt.getTime() + 1));
    const updated = await nodesColl.findOneAndUpdate(
        { _id: nodeId, mapId: map._id, parentId: map.rootNodeId, updatedAt: input.expectedUpdatedAt },
        { $set: { courseVisibility: visibility, ownerUids, updatedAt: now } },
        { returnDocument: 'after' },
    );
    if (!updated) {
        const existing = await nodesColl.findOne({ _id: nodeId });
        if (!existing || !sameId(existing.mapId, map._id)) throw new MindmapRequestError(localizedErrorText`导图节点不存在`);
        if (!sameId(existing.parentId, map.rootNodeId)) throw new MindmapRequestError(localizedErrorText`只能修改课程节点`);
        throw new MindmapConflictError(localizedErrorText`课程节点已被其他操作修改，请刷新后重试`);
    }
    logger.info(
        'Mindmap course node settings domain=- actor=%d node=%s visibility=%s owners=%d result=success',
        input.actor._id,
        nodeId.toHexString(),
        visibility,
        ownerUids.length,
    );
    return toCourseView(updated);
}
