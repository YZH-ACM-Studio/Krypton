/**
 * @hydrooj/krypton-mindmap — multi-map dual-track knowledge graph.
 *
 * Loaded as a built-in addon — see packages/hydrooj/src/loader.ts.
 */
import { Logger } from '@hydrooj/utils';
import { Context } from 'hydrooj';
import {
    assertPublicMindmapVisibility,
    canBindMindmapToCourse,
    canBrowsePublicMindmapOnPublicPage,
    canCloneTeacherMindmap,
    canEditTeacherMindmap,
    canForkPublicMindmap,
    canGenerateCourseChaptersFromMindmap,
    canManagePublicMindmaps,
    canReadMindmap,
    canReadPublicMindmap,
    canReadTeacherMindmap,
    canUseTeacherMindmaps,
    hasTeacherMindmapRole,
    isPublicMindmapVisibility,
    isPublishedPublicMindmap,
    PUBLIC_MINDMAP_VISIBILITIES,
} from './src/access';
import { assertMindmapSchemaMigrated, ensureIndexes, mapsColl, nodesColl, resetMindmapSchemaCheckCache } from './src/db';
import { MindmapMigrationRequiredError } from './src/error';
import {
    applyUpstreamPullDiff,
    cloneTeacherMindmap,
    forkPublicMindmapForTeacher,
    previewUpstreamPullDiff,
} from './src/fork-sync';
import { applyHandlers } from './src/handler';
import { migrationScripts } from './src/migration';
import {
    addTeacherNodeProblems,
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
    filterHasPublishedPublicMindmapNodes,
    getMindmapById,
    getPublicMindmap,
    getPublicMindmapSnapshot,
    getPublicNodeReferenceCounts,
    getTeacherMindmap,
    getTeacherMindmapSnapshot,
    hasPublishedPublicMindmapNode,
    listAllNodes,
    listPublicMindmaps,
    listPublicMindmapsByOwnerUid,
    listPublicNodeProblems,
    listPublishedPublicNodeOptions,
    listTeacherMindmaps,
    listTeacherNodeProblems,
    materializeKnowledgeMindmapTags,
    MAX_TEACHER_NODE_PROBLEMS,
    migratePublicNodeProblems,
    movePublicNode,
    moveTeacherNode,
    remapCourseDagMindmapNodeIds,
    removeTeacherNodeProblem,
    reorderPublicMindmaps,
    setTeacherNodeProblems,
    updatePublicMindmap,
    updatePublicNode,
    updateTeacherMindmap,
    updateTeacherNode,
} from './src/model';
import { getMindmapSourceForCourse, listTeachKnowledgeSources } from './src/teach-sources';

export * from './src/access';
export * from './src/error';
export * from './src/fork-sync';
export * from './src/teach-sources';
export * from './src/types';
export {
    addTeacherNodeProblems,
    assertMindmapSchemaMigrated,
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
    filterHasPublishedPublicMindmapNodes,
    getMindmapById,
    getPublicMindmap,
    getPublicMindmapSnapshot,
    getPublicNodeReferenceCounts,
    getTeacherMindmap,
    getTeacherMindmapSnapshot,
    hasPublishedPublicMindmapNode,
    listAllNodes,
    listPublicMindmaps,
    listPublicMindmapsByOwnerUid,
    listPublicNodeProblems,
    listPublishedPublicNodeOptions,
    listTeacherMindmaps,
    listTeacherNodeProblems,
    materializeKnowledgeMindmapTags,
    MAX_TEACHER_NODE_PROBLEMS,
    migratePublicNodeProblems,
    movePublicNode,
    moveTeacherNode,
    remapCourseDagMindmapNodeIds,
    removeTeacherNodeProblem,
    reorderPublicMindmaps,
    resetMindmapSchemaCheckCache,
    setTeacherNodeProblems,
    updatePublicMindmap,
    updatePublicNode,
    updateTeacherMindmap,
    updateTeacherNode,
};

export const mindmapModel = {
    // Schema & Constants
    assertMindmapSchemaMigrated,
    ensureMindmapV3SchemaReady: assertMindmapSchemaMigrated,
    PUBLIC_MINDMAP_VISIBILITIES,
    MAX_TEACHER_NODE_PROBLEMS,

    // Access Matrix
    canManagePublicMindmaps,
    hasTeacherMindmapRole,
    canUseTeacherMindmaps,
    isPublicMindmapVisibility,
    assertPublicMindmapVisibility,
    isPublishedPublicMindmap,
    canReadPublicMindmap,
    canBrowsePublicMindmapOnPublicPage,
    canForkPublicMindmap,
    canEditTeacherMindmap,
    canReadTeacherMindmap,
    canCloneTeacherMindmap,
    canBindMindmapToCourse,
    canGenerateCourseChaptersFromMindmap,
    canReadMindmap,

    // Public Mindmap Reads & CRUD
    getMindmapById,
    getPublicMindmap,
    getPublicMindmapSnapshot,
    listPublicMindmaps,
    listPublicMindmapsByOwnerUid,
    listAllNodes,
    listPublicNodeProblems,
    getPublicNodeReferenceCounts,
    createPublicMindmap,
    updatePublicMindmap,
    deletePublicMindmap,
    reorderPublicMindmaps,
    createPublicNode,
    updatePublicNode,
    movePublicNode,
    deletePublicNode,
    attachProblemToPublicNode,
    detachProblemFromPublicNode,
    migratePublicNodeProblems,

    // Tag Derivation & Published Public Gate
    materializeKnowledgeMindmapTags,
    listPublishedPublicNodeOptions,
    hasPublishedPublicMindmapNode,
    filterHasPublishedPublicMindmapNodes,

    // Teacher Mindmap CRUD, CoW Fork, Clone, Pointer Problems, Pull Diff
    getTeacherMindmap,
    getTeacherMindmapSnapshot,
    listTeacherMindmaps,
    listTeacherNodeProblems,
    createTeacherMindmap,
    updateTeacherMindmap,
    deleteTeacherMindmap,
    createTeacherNode,
    updateTeacherNode,
    moveTeacherNode,
    deleteTeacherNode,
    setTeacherNodeProblems,
    addTeacherNodeProblems,
    removeTeacherNodeProblem,
    cleanInvalidTeacherNodeProblems,
    forkPublicMindmapForTeacher,
    cloneTeacherMindmap,
    previewUpstreamPullDiff,
    applyUpstreamPullDiff,
    remapCourseDagMindmapNodeIds,

    // Teach Compose & Course Projections
    listTeachKnowledgeSources,
    getMindmapSourceForCourse,
};

const logger = new Logger('krypton-mindmap');

export async function apply(ctx: Context) {
    let schemaReady = false;
    try {
        await assertMindmapSchemaMigrated();
        schemaReady = true;
    } catch (error) {
        const isMigrationRequired =
            (typeof MindmapMigrationRequiredError === 'function' && error instanceof MindmapMigrationRequiredError) ||
            (error instanceof Error && error.name === 'MindmapMigrationRequiredError');
        if (isMigrationRequired) {
            logger.warn(
                'Mindmap v3 schema migration required; skipping startup ensureIndexes so HTTP 503 fail-closed remains active without legacy index conflicts',
            );
        } else {
            throw error;
        }
    }
    if (schemaReady) {
        await ensureIndexes();
    }
    if ((global as any).Hydro?.model) (global as any).Hydro.model.mindmap = mindmapModel;
    applyHandlers(ctx);
    ctx.on('domain/delete', async (domainId: string) => {
        const teacherMaps = await mapsColl
            .find({ kind: 'teacher', domainId }, { projection: { _id: 1 } })
            .toArray();
        const mapIds = teacherMaps.map((m) => m._id).filter(Boolean);
        // Delete child nodes before teacher maps so a partial failure never leaves orphan nodes without their parent map.
        if (mapIds.length) {
            await nodesColl.deleteMany({ mapId: { $in: mapIds } });
        }
        await mapsColl.deleteMany({ kind: 'teacher', domainId });
    });
    ctx.inject(['migration'], (c) => {
        c.migration.registerChannel('mindmap', migrationScripts);
    });
}
