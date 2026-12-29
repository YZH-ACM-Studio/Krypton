import { Logger } from '@hydrooj/utils';
import { localizedErrorText, NotFoundError, ObjectId, PermissionError } from 'hydrooj';
import type { ClientSession } from 'mongodb';
import {
    canCloneTeacherMindmap,
    canEditTeacherMindmap,
    canForkPublicMindmap,
    canReadPublicMindmap,
    isPublishedPublicMindmap,
} from './access';
import {
    assertMindmapSchemaMigrated,
    assertValidMindmapDoc,
    insertMapWithNodes,
    mapsColl,
    nodesColl,
    rollbackMapCreation,
} from './db';
import { MindmapRequestError } from './error';
import {
    assertActorCanManageCourse,
    canonicalDescription,
    canonicalMapTitle,
    conflict,
    getPublicMindmap,
    getTeacherMindmap,
    idString,
    indexMapTree,
    listAllNodes,
    MAX_TEACHER_NODE_PROBLEMS,
    nextVersion,
    parseObjectId,
    remapCourseDagMindmapNodeIds,
    sameId,
    sessionOpt,
    sortNodes,
    staleOrMissingMap,
    withMindmapTransaction,
} from './model';
import {
    documentColl,
    findSelectableProblemDocIds,
    HYDRO_PROBLEM_DOCTYPE,
    HYDRO_TRAINING_DOCTYPE,
    isTeacherMapBoundToManagedCourse,
    recordOplog,
    resolveContainerSelectionScope,
} from './problem-scope';
import type {
    MindmapActor,
    MindmapNodeDoc,
    PublicMindmapDoc,
    TeacherMindmapDoc,
    UpstreamPullDiffDeletedNode,
    UpstreamPullDiffNewNode,
    UpstreamPullDiffNodeProblems,
    UpstreamPullDiffPreview,
    UpstreamPullDiffProblemEntry,
} from './types';

const logger = new Logger('krypton-mindmap.fork-sync');

interface PublicProblemCandidate {
    docId: number;
    pid?: string | number;
    title?: string;
    hidden?: boolean;
    schoolBank?: { sharedAt?: Date };
    knowledgeNodeIds?: unknown[];
    managedAuthoring?: { selectedMindmapNodeIds?: unknown[] };
}

function problemNodeIdsOf(doc: PublicProblemCandidate): string[] {
    const out: string[] = [];
    for (const raw of [...(doc.knowledgeNodeIds || []), ...(doc.managedAuthoring?.selectedMindmapNodeIds || [])]) {
        const hex = idString(raw);
        if (hex && !out.includes(hex)) out.push(hex);
    }
    return out;
}

/**
 * Load domain-scoped unarchived public or `schoolBank` problems mounted on `publicNodeIds`
 * that pass the caller's container selection ACL.
 */
async function loadSelectablePublicProblemsByNode(
    domainId: string,
    actor: MindmapActor,
    publicNodeIds: readonly ObjectId[],
): Promise<Map<string, UpstreamPullDiffProblemEntry[]>> {
    const byNode = new Map<string, UpstreamPullDiffProblemEntry[]>();
    if (!publicNodeIds.length) return byNode;
    const targetHexSet = new Set(publicNodeIds.map((id) => id.toHexString()));
    const scope = resolveContainerSelectionScope(actor, domainId);
    const docs = (await documentColl
        .find({
            $and: [
                {
                    domainId,
                    docType: HYDRO_PROBLEM_DOCTYPE,
                    archivedAt: { $exists: false },
                    $or: [{ hidden: { $ne: true } }, { 'schoolBank.sharedAt': { $exists: true } }],
                },
                {
                    $or: [{ knowledgeNodeIds: { $in: [...publicNodeIds] } }, { 'managedAuthoring.selectedMindmapNodeIds': { $in: [...publicNodeIds] } }],
                },
                scope,
            ],
        })
        .project({
            docId: 1,
            pid: 1,
            title: 1,
            hidden: 1,
            schoolBank: 1,
            knowledgeNodeIds: 1,
            'managedAuthoring.selectedMindmapNodeIds': 1,
        })
        .toArray()) as PublicProblemCandidate[];

    const seenPerNode = new Map<string, Set<number>>();
    for (const doc of docs) {
        if (typeof doc.docId !== 'number' || !Number.isSafeInteger(doc.docId) || doc.docId < 1) continue;
        const entry: UpstreamPullDiffProblemEntry = {
            docId: doc.docId,
            pid: String(doc.pid || doc.docId),
            title: doc.title || '(无标题)',
            hidden: doc.hidden === true,
            inSchoolBank: Boolean(doc.schoolBank?.sharedAt),
        };
        for (const hex of problemNodeIdsOf(doc)) {
            if (!targetHexSet.has(hex)) continue;
            let seen = seenPerNode.get(hex);
            if (!seen) {
                seen = new Set();
                seenPerNode.set(hex, seen);
            }
            if (seen.has(doc.docId)) continue;
            seen.add(doc.docId);
            const list = byNode.get(hex) || [];
            list.push(entry);
            byNode.set(hex, list);
        }
    }
    for (const list of byNode.values()) {
        list.sort((left, right) => left.docId - right.docId);
    }
    return byNode;
}

export interface ForkPublicMindmapInput {
    domainId: string;
    actor: MindmapActor;
    publicMapId: ObjectId | string;
    title?: unknown;
    description?: unknown;
    /** Optional course in domainId to atomically bind and remap chapter `sourceMindmapNodeId`. */
    courseId?: ObjectId | string;
}

export interface ForkPublicMindmapResult {
    map: TeacherMindmapDoc;
    nodes: MindmapNodeDoc[];
    nodeIdMap: Record<string, string>;
    remappedChapters: number;
    truncatedNodeIds: string[];
}

/**
 * Copy-on-Write fork of a published (`public` or `teachers_only`) public mindmap
 * into a teacher's personal domain-scoped mindmap.
 * Populates initial `problemDocIds` from domain-scoped visible public/`schoolBank` problems.
 * Optionally atomically updates `TrainingDoc.mindmapId` and remaps chapter `sourceMindmapNodeId`.
 */
export async function forkPublicMindmapForTeacher(input: ForkPublicMindmapInput): Promise<ForkPublicMindmapResult> {
    await assertMindmapSchemaMigrated();
    const publicMapId = parseObjectId(input.publicMapId, 'publicMapId');
    const publicMap = await getPublicMindmap(publicMapId, { schemaChecked: true });
    if (!publicMap) throw new NotFoundError(localizedErrorText`公共导图`, publicMapId.toHexString());

    const courseOid = input.courseId !== undefined && input.courseId !== null && input.courseId !== ''
        ? parseObjectId(input.courseId, 'courseId')
        : null;
    const course = courseOid ? await assertActorCanManageCourse(input.domainId, courseOid, input.actor) : null;

    if (!isPublishedPublicMindmap(publicMap)) {
        conflict(localizedErrorText`草稿状态的公共导图不能派生为教师导图`, 'public-map-is-draft');
    }
    if (!canForkPublicMindmap(input.actor, publicMap, { allowCourseManager: Boolean(course) })) {
        throw new PermissionError();
    }

    const publicNodes = await listAllNodes(publicMap._id, publicMap);
    indexMapTree(publicMap, publicNodes);

    const title = canonicalMapTitle(input.title !== undefined && input.title !== '' ? input.title : publicMap.title);
    const description = canonicalDescription(
        input.description !== undefined ? input.description : publicMap.description,
        '导图简介',
    );
    const problemsByPublicNode = await loadSelectablePublicProblemsByNode(
        input.domainId,
        input.actor,
        publicNodes.map((n) => n._id),
    );

    const now = new Date();
    const newMapId = new ObjectId();
    const nodeIdMap = new Map<string, ObjectId>();
    for (const node of publicNodes) {
        nodeIdMap.set(node._id.toHexString(), new ObjectId());
    }
    const newRootNodeId = nodeIdMap.get(publicMap.rootNodeId.toHexString())!;

    const teacherMap: TeacherMindmapDoc = {
        _id: newMapId,
        kind: 'teacher',
        domainId: input.domainId,
        ownerUid: input.actor._id,
        title,
        ...(description ? { description } : {}),
        rootNodeId: newRootNodeId,
        layoutDirection: publicMap.layoutDirection,
        order: 0,
        sourcePublicMapId: publicMap._id,
        sourcePublicMapSyncedAt: now,
        createdAt: now,
        updatedAt: now,
    };

    const truncatedNodeIds: string[] = [];
    const teacherNodes: MindmapNodeDoc[] = publicNodes.map((pubNode) => {
        const oldHex = pubNode._id.toHexString();
        const newId = nodeIdMap.get(oldHex)!;
        const newParentId = pubNode.parentId ? nodeIdMap.get(pubNode.parentId.toHexString())! : null;
        const candidates = problemsByPublicNode.get(oldHex) || [];
        let problemDocIds = candidates.map((entry) => entry.docId);
        if (problemDocIds.length > MAX_TEACHER_NODE_PROBLEMS) {
            truncatedNodeIds.push(newId.toHexString());
            problemDocIds = problemDocIds.slice(0, MAX_TEACHER_NODE_PROBLEMS);
        }
        return {
            _id: newId,
            mapId: newMapId,
            parentId: newParentId,
            topic: pubNode.parentId === null ? title : pubNode.topic,
            ...(pubNode.description ? { description: pubNode.description } : {}),
            ...(pubNode.color ? { color: pubNode.color } : {}),
            ...(pubNode.layoutSide ? { layoutSide: pubNode.layoutSide } : {}),
            order: pubNode.order,
            tags: [],
            sourcePublicNodeId: pubNode._id,
            problemDocIds,
            createdAt: now,
            updatedAt: now,
        };
    });

    const expectedPrevMindmapId = course?.mindmapId instanceof ObjectId ? course.mindmapId : null;
    let remappedChapters = 0;
    await withMindmapTransaction(async (session) => {
        remappedChapters = 0;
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
        await insertMapWithNodes(teacherMap, teacherNodes, session);
        if (courseOid && liveCourse) {
            const remapped = remapCourseDagMindmapNodeIds(liveCourse.dag || [], nodeIdMap, {
                stripUnmapped: true,
            });
            remappedChapters = remapped.remappedCount;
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
                    { $set: { mindmapId: newMapId, dag: remapped.dag }, $unset: { knowledgeCourseNodeId: '' } },
                    sessionOpt(session),
                );
                if (res.matchedCount !== 1) {
                    conflict(localizedErrorText`目标课程不存在或已被其他操作修改，请刷新后重试`, 'course-cas-conflict');
                }
            } catch (error) {
                if (!session) {
                    await rollbackMapCreation(newMapId, error, 'fork.bindCourse');
                }
                throw error;
            }
        }
    });

    await recordOplog({
        type: 'mindmap.teacher.fork',
        domainId: input.domainId,
        operator: input.actor._id,
        sourcePublicMapId: publicMap._id,
        mapId: newMapId,
        nodeCount: teacherNodes.length,
        ...(courseOid ? { courseId: courseOid, remappedChapters } : {}),
        ...(truncatedNodeIds.length ? { truncatedNodeIds } : {}),
        time: now,
    });
    logger.info(
        'Mindmap teacher fork domain=%s actor=%d publicMap=%s newMap=%s nodes=%d course=%s remapped=%d truncated=%d result=success',
        input.domainId,
        input.actor._id,
        publicMap._id.toHexString(),
        newMapId.toHexString(),
        teacherNodes.length,
        courseOid ? courseOid.toHexString() : '-',
        remappedChapters,
        truncatedNodeIds.length,
    );
    return {
        map: teacherMap,
        nodes: teacherNodes,
        nodeIdMap: Object.fromEntries([...nodeIdMap.entries()].map(([oldHex, oid]) => [oldHex, oid.toHexString()])),
        remappedChapters,
        truncatedNodeIds,
    };
}

export interface CloneTeacherMindmapInput {
    domainId: string;
    actor: MindmapActor;
    sourceMapId: ObjectId | string;
    title?: unknown;
    description?: unknown;
    /** Optional course in domainId to atomically bind the cloned map and remap chapters. */
    courseId?: ObjectId | string;
}

export interface CloneTeacherMindmapResult {
    map: TeacherMindmapDoc;
    nodes: MindmapNodeDoc[];
    nodeIdMap: Record<string, string>;
    remappedChapters: number;
    skippedProblemCount: number;
}

/**
 * Clone a teacher's own mindmap (or a course-bound colleague's mindmap) into the caller's own maps.
 * Filters copied `problemDocIds` through caller's live container selection ACL so unauthorized
 * private problems are never copied across teachers.
 */
export async function cloneTeacherMindmap(input: CloneTeacherMindmapInput): Promise<CloneTeacherMindmapResult> {
    await assertMindmapSchemaMigrated();
    const sourceMapId = parseObjectId(input.sourceMapId, 'sourceMapId');
    const sourceMap = await getTeacherMindmap(input.domainId, sourceMapId, { schemaChecked: true });
    if (!sourceMap) throw new NotFoundError(localizedErrorText`教师导图`, sourceMapId.toHexString());

    const courseOid = input.courseId !== undefined && input.courseId !== null && input.courseId !== ''
        ? parseObjectId(input.courseId, 'courseId')
        : null;
    const course = courseOid ? await assertActorCanManageCourse(input.domainId, courseOid, input.actor) : null;
    const boundToManagedCourse = await isTeacherMapBoundToManagedCourse(input.domainId, sourceMap._id, input.actor);

    if (!canCloneTeacherMindmap(input.actor, sourceMap, input.domainId, { boundToManagedCourse })) {
        throw new PermissionError();
    }

    const sourceNodes = await listAllNodes(sourceMap._id, sourceMap);
    indexMapTree(sourceMap, sourceNodes);

    const allSourceDocIds = new Set<number>();
    for (const node of sourceNodes) {
        for (const docId of node.problemDocIds ?? []) allSourceDocIds.add(docId);
    }
    const selectable = await findSelectableProblemDocIds(input.domainId, input.actor, [...allSourceDocIds]);

    const title = canonicalMapTitle(
        input.title !== undefined && input.title !== '' ? input.title : `${sourceMap.title} (副本)`,
    );
    const description = canonicalDescription(
        input.description !== undefined ? input.description : sourceMap.description,
        '导图简介',
    );
    const now = new Date();
    const newMapId = new ObjectId();
    const nodeIdMap = new Map<string, ObjectId>();
    for (const node of sourceNodes) {
        nodeIdMap.set(node._id.toHexString(), new ObjectId());
    }
    const newRootNodeId = nodeIdMap.get(sourceMap.rootNodeId.toHexString())!;

    const clonedMap: TeacherMindmapDoc = {
        _id: newMapId,
        kind: 'teacher',
        domainId: input.domainId,
        ownerUid: input.actor._id,
        title,
        ...(description ? { description } : {}),
        rootNodeId: newRootNodeId,
        layoutDirection: sourceMap.layoutDirection,
        order: 0,
        sourcePublicMapId: sourceMap.sourcePublicMapId ?? null,
        sourcePublicMapSyncedAt: sourceMap.sourcePublicMapSyncedAt ?? null,
        createdAt: now,
        updatedAt: now,
    };

    let skippedProblemCount = 0;
    const clonedNodes: MindmapNodeDoc[] = sourceNodes.map((srcNode) => {
        const oldHex = srcNode._id.toHexString();
        const newId = nodeIdMap.get(oldHex)!;
        const newParentId = srcNode.parentId ? nodeIdMap.get(srcNode.parentId.toHexString())! : null;
        const filteredDocIds: number[] = [];
        for (const docId of srcNode.problemDocIds ?? []) {
            if (selectable.has(docId)) filteredDocIds.push(docId);
            else skippedProblemCount += 1;
        }
        return {
            _id: newId,
            mapId: newMapId,
            parentId: newParentId,
            topic: srcNode.parentId === null ? title : srcNode.topic,
            ...(srcNode.description ? { description: srcNode.description } : {}),
            ...(srcNode.color ? { color: srcNode.color } : {}),
            ...(srcNode.layoutSide ? { layoutSide: srcNode.layoutSide } : {}),
            order: srcNode.order,
            tags: [],
            sourcePublicNodeId: srcNode.sourcePublicNodeId ?? null,
            problemDocIds: filteredDocIds.slice(0, MAX_TEACHER_NODE_PROBLEMS),
            createdAt: now,
            updatedAt: now,
        };
    });

    const expectedPrevMindmapId = course?.mindmapId instanceof ObjectId ? course.mindmapId : null;
    let remappedChapters = 0;
    await withMindmapTransaction(async (session) => {
        remappedChapters = 0;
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
        await insertMapWithNodes(clonedMap, clonedNodes, session);
        if (courseOid && liveCourse) {
            const remapped = remapCourseDagMindmapNodeIds(liveCourse.dag || [], nodeIdMap, {
                stripUnmapped: true,
            });
            remappedChapters = remapped.remappedCount;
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
                    { $set: { mindmapId: newMapId, dag: remapped.dag }, $unset: { knowledgeCourseNodeId: '' } },
                    sessionOpt(session),
                );
                if (res.matchedCount !== 1) {
                    conflict(localizedErrorText`目标课程不存在或已被其他操作修改，请刷新后重试`, 'course-cas-conflict');
                }
            } catch (error) {
                if (!session) {
                    await rollbackMapCreation(newMapId, error, 'clone.bindCourse');
                }
                throw error;
            }
        }
    });

    await recordOplog({
        type: 'mindmap.teacher.clone',
        domainId: input.domainId,
        operator: input.actor._id,
        sourceMapId: sourceMap._id,
        sourceOwnerUid: sourceMap.ownerUid,
        mapId: newMapId,
        nodeCount: clonedNodes.length,
        skippedProblemCount,
        ...(courseOid ? { courseId: courseOid, remappedChapters } : {}),
        time: now,
    });
    logger.info(
        'Mindmap teacher clone domain=%s actor=%d sourceMap=%s newMap=%s nodes=%d skippedProblems=%d result=success',
        input.domainId,
        input.actor._id,
        sourceMap._id.toHexString(),
        newMapId.toHexString(),
        clonedNodes.length,
        skippedProblemCount,
    );
    return {
        map: clonedMap,
        nodes: clonedNodes,
        nodeIdMap: Object.fromEntries([...nodeIdMap.entries()].map(([oldHex, oid]) => [oldHex, oid.toHexString()])),
        remappedChapters,
        skippedProblemCount,
    };
}

/* ─── Pure incremental manual Pull Diff (Q18 = A) ─── */

function mapPublicIdToTeacherNode(teacherNodes: readonly MindmapNodeDoc[]): Map<string, MindmapNodeDoc> {
    const map = new Map<string, MindmapNodeDoc>();
    for (const node of sortNodes([...teacherNodes])) {
        if (!node.sourcePublicNodeId) continue;
        const pubHex = node.sourcePublicNodeId.toHexString();
        if (!map.has(pubHex)) map.set(pubHex, node);
    }
    return map;
}

function collectTopologicalNewPublicNodes(
    publicMap: PublicMindmapDoc,
    publicNodes: MindmapNodeDoc[],
    mappedPublicToTeacher: ReadonlyMap<string, MindmapNodeDoc>,
): Array<{ pubNode: MindmapNodeDoc; attachParentTeacherNodeId: string | null; depth: number }> {
    const childrenByParent = new Map<string, MindmapNodeDoc[]>();
    for (const node of publicNodes) {
        if (!node.parentId) continue;
        const parentHex = node.parentId.toHexString();
        const list = childrenByParent.get(parentHex) || [];
        list.push(node);
        childrenByParent.set(parentHex, list);
    }
    for (const siblings of childrenByParent.values()) {
        siblings.sort((a, b) => Number(a.order || 0) - Number(b.order || 0) || a._id.toHexString().localeCompare(b._id.toHexString()));
    }

    const publicNodeHexSet = new Set(publicNodes.map((node) => node._id.toHexString()));
    const result: Array<{ pubNode: MindmapNodeDoc; attachParentTeacherNodeId: string | null; depth: number }> = [];
    const addedResultIds = new Set<string>();
    const queue: Array<{ pubNodeId: string; newDepth: number }> = [];
    const visited = new Set<string>();

    // Start BFS from root (if mapped) and every existing mapped public node so we find all reachable
    // unmapped descendants even when an intermediate ancestor was inserted upstream or deleted locally.
    const rootHex = publicMap.rootNodeId.toHexString();
    const walkQueue: string[] = [rootHex];
    for (const mappedHex of mappedPublicToTeacher.keys()) {
        if (mappedHex !== rootHex && publicNodeHexSet.has(mappedHex)) {
            walkQueue.push(mappedHex);
        }
    }
    while (walkQueue.length > 0) {
        const currentHex = walkQueue.shift()!;
        if (visited.has(currentHex)) continue;
        visited.add(currentHex);
        const currentIsMapped = mappedPublicToTeacher.has(currentHex);
        for (const child of childrenByParent.get(currentHex) || []) {
            const childHex = child._id.toHexString();
            if (mappedPublicToTeacher.has(childHex)) {
                if (!visited.has(childHex)) walkQueue.push(childHex);
            } else if (currentIsMapped && !addedResultIds.has(childHex)) {
                const parentTeacher = mappedPublicToTeacher.get(currentHex)!;
                addedResultIds.add(childHex);
                result.push({
                    pubNode: child,
                    attachParentTeacherNodeId: parentTeacher._id.toHexString(),
                    depth: 1,
                });
                queue.push({ pubNodeId: childHex, newDepth: 1 });
            }
        }
    }

    // Also include descendants of newly discovered nodes in topological parent-before-child order.
    while (queue.length > 0) {
        const { pubNodeId, newDepth } = queue.shift()!;
        for (const child of childrenByParent.get(pubNodeId) || []) {
            const childHex = child._id.toHexString();
            if (mappedPublicToTeacher.has(childHex) || addedResultIds.has(childHex)) continue;
            addedResultIds.add(childHex);
            result.push({
                pubNode: child,
                attachParentTeacherNodeId: null,
                depth: newDepth + 1,
            });
            queue.push({ pubNodeId: childHex, newDepth: newDepth + 1 });
        }
    }

    return result;
}

/**
 * Preview purely incremental upstream Pull Diff (Q18 = A):
 * - Upstream newly added nodes (whose parent is mapped or also in newNodes)
 * - Newly available domain public/`schoolBank` problems under existing mapped nodes
 * - Warning list of upstream deleted nodes (never auto-deleted)
 */
export async function previewUpstreamPullDiff(input: {
    domainId: string;
    actor: MindmapActor;
    teacherMapId: ObjectId | string;
}): Promise<UpstreamPullDiffPreview> {
    await assertMindmapSchemaMigrated();
    const teacherMapId = parseObjectId(input.teacherMapId, 'teacherMapId');
    const teacherMap = await getTeacherMindmap(input.domainId, teacherMapId, { schemaChecked: true });
    if (!teacherMap) throw new NotFoundError(localizedErrorText`教师导图`, teacherMapId.toHexString());
    if (!canEditTeacherMindmap(input.actor, teacherMap, input.domainId)) throw new PermissionError();

    const basePreview = {
        teacherMapId: teacherMap._id.toHexString(),
        teacherMapUpdatedAt: teacherMap.updatedAt.toISOString(),
        sourcePublicMapId: teacherMap.sourcePublicMapId ? teacherMap.sourcePublicMapId.toHexString() : null,
        sourcePublicMapSyncedAt: teacherMap.sourcePublicMapSyncedAt ? teacherMap.sourcePublicMapSyncedAt.toISOString() : null,
        newNodes: [] as UpstreamPullDiffNewNode[],
        newProblemsByNode: [] as UpstreamPullDiffNodeProblems[],
        deletedUpstreamNodes: [] as UpstreamPullDiffDeletedNode[],
    };

    if (!teacherMap.sourcePublicMapId) {
        return { ...basePreview, hasUpstream: false, upstreamUnavailableReason: 'no_source_map' };
    }

    const publicMap = await getPublicMindmap(teacherMap.sourcePublicMapId, { schemaChecked: true });
    if (!publicMap) {
        return { ...basePreview, hasUpstream: true, upstreamUnavailableReason: 'source_map_deleted' };
    }
    if (!isPublishedPublicMindmap(publicMap) || !canReadPublicMindmap(input.actor, publicMap)) {
        return { ...basePreview, hasUpstream: true, upstreamUnavailableReason: 'source_map_unpublished' };
    }

    const [teacherNodes, publicNodes] = await Promise.all([
        listAllNodes(teacherMap._id, teacherMap),
        listAllNodes(publicMap._id, publicMap),
    ]);
    indexMapTree(teacherMap, teacherNodes);
    const { byId: publicById } = indexMapTree(publicMap, publicNodes);

    const mappedPublicToTeacher = mapPublicIdToTeacherNode(teacherNodes);
    const rawNewNodes = collectTopologicalNewPublicNodes(publicMap, publicNodes, mappedPublicToTeacher);

    const deletedUpstreamNodes: UpstreamPullDiffDeletedNode[] = [];
    const aliveMappedPairs: Array<{ teacherNode: MindmapNodeDoc; pubNode: MindmapNodeDoc }> = [];
    for (const teacherNode of sortNodes(teacherNodes)) {
        if (!teacherNode.sourcePublicNodeId) continue;
        const pubHex = teacherNode.sourcePublicNodeId.toHexString();
        const pubNode = publicById.get(pubHex);
        if (!pubNode) {
            deletedUpstreamNodes.push({
                teacherNodeId: teacherNode._id.toHexString(),
                teacherNodeTopic: teacherNode.topic,
                sourcePublicNodeId: pubHex,
            });
        } else {
            aliveMappedPairs.push({ teacherNode, pubNode });
        }
    }

    const queriedPublicNodeIds = [
        ...aliveMappedPairs.map((pair) => pair.pubNode._id),
        ...rawNewNodes.map((entry) => entry.pubNode._id),
    ];
    const problemsByPublicNode = await loadSelectablePublicProblemsByNode(input.domainId, input.actor, queriedPublicNodeIds);

    const newNodes: UpstreamPullDiffNewNode[] = rawNewNodes.map(({ pubNode, attachParentTeacherNodeId, depth }) => {
        const pubHex = pubNode._id.toHexString();
        const available = (problemsByPublicNode.get(pubHex) || []).map((p) => p.docId).slice(0, MAX_TEACHER_NODE_PROBLEMS);
        return {
            publicNodeId: pubHex,
            parentPublicNodeId: pubNode.parentId!.toHexString(),
            attachParentTeacherNodeId,
            topic: pubNode.topic,
            ...(pubNode.description ? { description: pubNode.description } : {}),
            ...(pubNode.color ? { color: pubNode.color } : {}),
            order: pubNode.order,
            depth,
            availableProblemDocIds: available,
        };
    });

    const newProblemsByNode: UpstreamPullDiffNodeProblems[] = [];
    for (const { teacherNode, pubNode } of aliveMappedPairs) {
        const existingSet = new Set(teacherNode.problemDocIds ?? []);
        const candidates = problemsByPublicNode.get(pubNode._id.toHexString()) || [];
        const newProblems = candidates.filter((entry) => !existingSet.has(entry.docId));
        if (!newProblems.length) continue;
        const currentCount = existingSet.size;
        newProblemsByNode.push({
            teacherNodeId: teacherNode._id.toHexString(),
            teacherNodeTopic: teacherNode.topic,
            sourcePublicNodeId: pubNode._id.toHexString(),
            currentCount,
            remainingCapacity: Math.max(0, MAX_TEACHER_NODE_PROBLEMS - currentCount),
            newProblems,
        });
    }

    return {
        ...basePreview,
        hasUpstream: true,
        sourcePublicMapTitle: publicMap.title,
        sourcePublicMapUpdatedAt: publicMap.updatedAt.toISOString(),
        newNodes,
        newProblemsByNode,
        deletedUpstreamNodes,
    };
}

export interface ApplyUpstreamPullDiffInput {
    domainId: string;
    actor: MindmapActor;
    teacherMapId: ObjectId | string;
    expectedUpdatedAt: Date;
    addPublicNodeIds?: ReadonlyArray<ObjectId | string>;
    /** Map from `teacherNodeId` (existing mapped node) OR `publicNodeId` (newly added node) -> docIds to append. */
    addProblemsByNodeId?: Record<string, ReadonlyArray<number>>;
}

export interface ApplyUpstreamPullDiffResult {
    map: TeacherMindmapDoc;
    addedNodes: MindmapNodeDoc[];
    updatedNodeIds: string[];
    addedProblemCount: number;
}

/**
 * Apply selected incremental additions from upstream public map with CAS.
 * Never modifies, renames, moves, or deletes any existing teacher node or existing problem pointer.
 */
export async function applyUpstreamPullDiff(input: ApplyUpstreamPullDiffInput): Promise<ApplyUpstreamPullDiffResult> {
    await assertMindmapSchemaMigrated();
    const teacherMapId = parseObjectId(input.teacherMapId, 'teacherMapId');
    nextVersion(input.expectedUpdatedAt);

    const initialTeacherMap = await getTeacherMindmap(input.domainId, teacherMapId, { schemaChecked: true });
    if (!initialTeacherMap) throw new NotFoundError(localizedErrorText`教师导图`, teacherMapId.toHexString());
    if (!canEditTeacherMindmap(input.actor, initialTeacherMap, input.domainId)) throw new PermissionError();
    if (!initialTeacherMap.sourcePublicMapId) {
        conflict(localizedErrorText`该导图不是从公共导图派生的，无法拉取上游更新`, 'no-source-map');
    }

    const publicMap = await getPublicMindmap(initialTeacherMap.sourcePublicMapId, { schemaChecked: true });
    if (!publicMap || !isPublishedPublicMindmap(publicMap) || !canReadPublicMindmap(input.actor, publicMap)) {
        conflict(localizedErrorText`上游公共导图已删除或不可访问，无法拉取更新`, 'upstream-unavailable');
    }

    const requestedPublicNodeIds: string[] = [];
    for (const raw of input.addPublicNodeIds ?? []) {
        const oid = parseObjectId(raw, 'addPublicNodeIds');
        const hex = oid.toHexString();
        if (!requestedPublicNodeIds.includes(hex)) requestedPublicNodeIds.push(hex);
    }

    const requestedProblemsByKey = new Map<string, number[]>();
    if (input.addProblemsByNodeId !== undefined) {
        if (!input.addProblemsByNodeId || typeof input.addProblemsByNodeId !== 'object' || Array.isArray(input.addProblemsByNodeId)) {
            throw new MindmapRequestError(localizedErrorText`addProblemsByNodeId 必须是对象`);
        }
        for (const [rawKey, rawList] of Object.entries(input.addProblemsByNodeId)) {
            const keyHex = parseObjectId(rawKey, 'addProblemsByNodeId').toHexString();
            if (!Array.isArray(rawList)) throw new MindmapRequestError(localizedErrorText`节点题目增量必须是数组`);
            const deduped: number[] = [];
            for (const item of rawList) {
                if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) {
                    throw new MindmapRequestError(localizedErrorText`题目编号必须是正整数`);
                }
                if (!deduped.includes(item)) deduped.push(item);
            }
            if (deduped.length) requestedProblemsByKey.set(keyHex, deduped);
        }
    }

    const [teacherNodes, publicNodes] = await Promise.all([
        listAllNodes(initialTeacherMap._id, initialTeacherMap),
        listAllNodes(publicMap._id, publicMap),
    ]);
    const { byId: teacherById } = indexMapTree(initialTeacherMap, teacherNodes);
    const { byId: publicById } = indexMapTree(publicMap, publicNodes);
    const mappedPublicToTeacher = mapPublicIdToTeacherNode(teacherNodes);

    // Validate and topologically order requested new public nodes
    const requestedPublicSet = new Set(requestedPublicNodeIds);
    const depthOfPublicNode = (pubHex: string): number => {
        let depth = 0;
        let current = publicById.get(pubHex);
        const seen = new Set<string>();
        while (current?.parentId) {
            if (seen.has(current._id.toHexString())) conflict(localizedErrorText`上游导图存在循环`, 'existing-cycle');
            seen.add(current._id.toHexString());
            depth += 1;
            current = publicById.get(current.parentId.toHexString());
        }
        return depth;
    };

    const orderedNewPublicNodes: MindmapNodeDoc[] = [];
    for (const pubHex of requestedPublicNodeIds) {
        const pubNode = publicById.get(pubHex);
        if (!pubNode) conflict(localizedErrorText`上游公共节点不存在或已删除：${pubHex}`, 'upstream-node-missing');
        if (pubNode.parentId === null || sameId(pubNode._id, publicMap.rootNodeId)) {
            throw new MindmapRequestError(localizedErrorText`不能将上游根节点作为子节点拉入`);
        }
        if (mappedPublicToTeacher.has(pubHex)) {
            conflict(localizedErrorText`上游节点已存在于当前教师导图中，请刷新后重试`, 'upstream-node-already-mapped');
        }
        orderedNewPublicNodes.push(pubNode);
    }
    orderedNewPublicNodes.sort((left, right) => {
        const d = depthOfPublicNode(left._id.toHexString()) - depthOfPublicNode(right._id.toHexString());
        return d || Number(left.order || 0) - Number(right.order || 0) || left._id.toHexString().localeCompare(right._id.toHexString());
    });

    for (const pubNode of orderedNewPublicNodes) {
        const parentPubHex = pubNode.parentId!.toHexString();
        if (!mappedPublicToTeacher.has(parentPubHex) && !requestedPublicSet.has(parentPubHex)) {
            conflict(localizedErrorText`无法拉入节点「${pubNode.topic}」：其上游父节点尚未映射到当前导图`, 'unmapped-parent');
        }
    }

    // Resolve all upstream public nodes that need selectable problem verification
    const involvedPublicNodeIds = new Map<string, ObjectId>();
    const existingTeacherNodeByKey = new Map<string, MindmapNodeDoc>();
    for (const [keyHex] of requestedProblemsByKey) {
        if (requestedPublicSet.has(keyHex)) {
            involvedPublicNodeIds.set(keyHex, new ObjectId(keyHex));
            continue;
        }
        const existingTeacherNode = teacherById.get(keyHex);
        if (!existingTeacherNode) {
            throw new MindmapRequestError(localizedErrorText`目标节点不存在于当前导图：${keyHex}`);
        }
        if (!existingTeacherNode.sourcePublicNodeId || !publicById.has(existingTeacherNode.sourcePublicNodeId.toHexString())) {
            conflict(localizedErrorText`节点「${existingTeacherNode.topic}」没有有效的上游公共节点映射`, 'unmapped-node');
        }
        existingTeacherNodeByKey.set(keyHex, existingTeacherNode);
        involvedPublicNodeIds.set(existingTeacherNode.sourcePublicNodeId.toHexString(), existingTeacherNode.sourcePublicNodeId);
    }

    const selectableByPublicNode = await loadSelectablePublicProblemsByNode(
        input.domainId,
        input.actor,
        [...involvedPublicNodeIds.values()],
    );

    // Prepare new nodes and existing node problem additions
    const now = nextVersion(input.expectedUpdatedAt);
    const newNodeIdByPublicHex = new Map<string, ObjectId>();
    for (const pubNode of orderedNewPublicNodes) {
        newNodeIdByPublicHex.set(pubNode._id.toHexString(), new ObjectId());
    }

    // Track max sibling order under each teacher parent
    const maxOrderByParentHex = new Map<string, number>();
    for (const node of teacherNodes) {
        if (!node.parentId) continue;
        const pHex = node.parentId.toHexString();
        const prev = maxOrderByParentHex.get(pHex);
        const order = Number(node.order || 0);
        if (prev === undefined || order > prev) maxOrderByParentHex.set(pHex, order);
    }

    let addedProblemCount = 0;
    const nodesToInsert: MindmapNodeDoc[] = [];
    for (const pubNode of orderedNewPublicNodes) {
        const pubHex = pubNode._id.toHexString();
        const parentPubHex = pubNode.parentId!.toHexString();
        const mappedParent = mappedPublicToTeacher.get(parentPubHex);
        const parentTeacherOid = mappedParent ? mappedParent._id : newNodeIdByPublicHex.get(parentPubHex)!;
        const parentHex = parentTeacherOid.toHexString();
        const nextOrder = (maxOrderByParentHex.get(parentHex) ?? 0) + 10;
        maxOrderByParentHex.set(parentHex, nextOrder);

        const requestedDocIds = requestedProblemsByKey.get(pubHex) || [];
        if (requestedDocIds.length > MAX_TEACHER_NODE_PROBLEMS) {
            throw new MindmapRequestError(localizedErrorText`单个节点最多挂载 ${MAX_TEACHER_NODE_PROBLEMS} 道题`);
        }
        if (requestedDocIds.length) {
            const allowedSet = new Set((selectableByPublicNode.get(pubHex) || []).map((entry) => entry.docId));
            const invalid = requestedDocIds.filter((docId) => !allowedSet.has(docId));
            if (invalid.length) {
                throw new MindmapRequestError(localizedErrorText`部分题目不属于该上游节点或无选用权限：${invalid.join('、')}`);
            }
            addedProblemCount += requestedDocIds.length;
        }

        nodesToInsert.push({
            _id: newNodeIdByPublicHex.get(pubHex)!,
            mapId: initialTeacherMap._id,
            parentId: parentTeacherOid,
            topic: pubNode.topic,
            ...(pubNode.description ? { description: pubNode.description } : {}),
            ...(pubNode.color ? { color: pubNode.color } : {}),
            order: nextOrder,
            tags: [],
            sourcePublicNodeId: pubNode._id,
            problemDocIds: requestedDocIds,
            createdAt: now,
            updatedAt: now,
        });
    }

    const existingNodeUpdates: Array<{ node: MindmapNodeDoc; nextProblemDocIds: number[]; addedCount: number }> = [];
    for (const [teacherNodeHex, existingNode] of existingTeacherNodeByKey) {
        const requestedDocIds = requestedProblemsByKey.get(teacherNodeHex) || [];
        if (!requestedDocIds.length) continue;
        const pubHex = existingNode.sourcePublicNodeId!.toHexString();
        const allowedSet = new Set((selectableByPublicNode.get(pubHex) || []).map((entry) => entry.docId));
        const invalid = requestedDocIds.filter((docId) => !allowedSet.has(docId));
        if (invalid.length) {
            throw new MindmapRequestError(localizedErrorText`部分题目不属于该上游节点或无选用权限：${invalid.join('、')}`);
        }
        const current = existingNode.problemDocIds ?? [];
        const currentSet = new Set(current);
        const toAppend = requestedDocIds.filter((docId) => !currentSet.has(docId));
        if (!toAppend.length) continue;
        const nextProblemDocIds = [...current, ...toAppend];
        if (nextProblemDocIds.length > MAX_TEACHER_NODE_PROBLEMS) {
            throw new MindmapRequestError(localizedErrorText`节点「${existingNode.topic}」最多挂载 ${MAX_TEACHER_NODE_PROBLEMS} 道题`);
        }
        addedProblemCount += toAppend.length;
        existingNodeUpdates.push({ node: existingNode, nextProblemDocIds, addedCount: toAppend.length });
    }

    const updatedMap = await withMindmapTransaction(async (session?: ClientSession) => {
        const mapResult = await mapsColl.findOneAndUpdate(
            {
                _id: initialTeacherMap._id,
                kind: 'teacher',
                domainId: input.domainId,
                ownerUid: input.actor._id,
                updatedAt: input.expectedUpdatedAt,
            } as any,
            { $set: { updatedAt: now, sourcePublicMapSyncedAt: now } },
            { returnDocument: 'after', ...sessionOpt(session) },
        );
        if (!mapResult) await staleOrMissingMap(initialTeacherMap._id, session);

        const insertedIds: ObjectId[] = [];
        const updatedBefore: Array<{ id: ObjectId; problemDocIds: number[]; updatedAt: Date }> = [];
        try {
            if (nodesToInsert.length) {
                if (session) await nodesColl.insertMany(nodesToInsert, { session });
                else await nodesColl.insertMany(nodesToInsert);
                for (const inserted of nodesToInsert) insertedIds.push(inserted._id);
            }
            for (const entry of existingNodeUpdates) {
                const nodeUpdatedAt = nextVersion(entry.node.updatedAt);
                const res = await nodesColl.updateOne(
                    { _id: entry.node._id, mapId: initialTeacherMap._id, updatedAt: entry.node.updatedAt },
                    { $set: { problemDocIds: entry.nextProblemDocIds, updatedAt: nodeUpdatedAt } },
                    sessionOpt(session),
                );
                if (res.matchedCount !== 1) {
                    conflict(localizedErrorText`导图节点已被其他操作修改，请刷新后重试`, 'stale-version');
                }
                updatedBefore.push({
                    id: entry.node._id,
                    problemDocIds: entry.node.problemDocIds ?? [],
                    updatedAt: entry.node.updatedAt,
                });
            }
        } catch (error) {
            if (!session) {
                if (insertedIds.length) await nodesColl.deleteMany({ _id: { $in: insertedIds }, mapId: initialTeacherMap._id });
                for (const prev of updatedBefore) {
                    await nodesColl.updateOne(
                        { _id: prev.id, mapId: initialTeacherMap._id },
                        { $set: { problemDocIds: prev.problemDocIds, updatedAt: prev.updatedAt } },
                    );
                }
                await mapsColl.updateOne(
                    { _id: initialTeacherMap._id, updatedAt: now },
                    {
                        $set: {
                            updatedAt: input.expectedUpdatedAt,
                            sourcePublicMapSyncedAt: initialTeacherMap.sourcePublicMapSyncedAt ?? null,
                        },
                    },
                );
            }
            throw error;
        }
        return assertValidMindmapDoc(mapResult) as TeacherMindmapDoc;
    });

    await recordOplog({
        type: 'mindmap.teacher.pull-diff',
        domainId: input.domainId,
        operator: input.actor._id,
        mapId: initialTeacherMap._id,
        sourcePublicMapId: publicMap._id,
        addedNodeCount: nodesToInsert.length,
        updatedNodeCount: existingNodeUpdates.length,
        addedProblemCount,
        time: now,
    });
    logger.info(
        'Mindmap teacher pull-diff domain=%s actor=%d map=%s addedNodes=%d updatedNodes=%d addedProblems=%d result=success',
        input.domainId,
        input.actor._id,
        initialTeacherMap._id.toHexString(),
        nodesToInsert.length,
        existingNodeUpdates.length,
        addedProblemCount,
    );
    return {
        map: updatedMap,
        addedNodes: nodesToInsert,
        updatedNodeIds: existingNodeUpdates.map((entry) => entry.node._id.toHexString()),
        addedProblemCount,
    };
}
