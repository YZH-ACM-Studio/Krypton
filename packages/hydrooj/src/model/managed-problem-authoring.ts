import { isPlainObject } from '@hydrooj/common/object-guards';
import { PRIV } from '@hydrooj/common/permission';
import { getManagedSourceTemplate, listManagedSourceTemplates } from './problem-source-template';
import { ObjectId } from 'mongodb';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ManagedProblemMetadataConflictError, ValidationError } from '../error';
import type { ProblemDoc, TrainingNode } from '../interface';
import { computeProgrammingTagNormalizationPreview } from '../lib/problem-tag-backfill-facts';
import {
    deriveProgrammingStatementContent,
    emptyProgrammingStatement,
    normalizeProgrammingStatement,
    programmingStatementFormError,
    type ProgrammingStatement,
    type ProgrammingStatementFormat,
} from '../lib/programming-statement';
import type { KnowledgeMapOption, KnowledgeMindmapOption } from '../lib/problem-tag-canonical';
import { withProblemSetKind } from '../lib/training-kind';
import db from '../service/db';
import * as document from './document';
import {
    deriveManagedSourceTags,
    isManagedAnnualSourceTag,
    managedFixedSourceTags,
    normalizeManagedSourceMeta,
    type ManagedSourceMeta,
    type ManagedSourceTemplate,
} from './managed-problem-source';

export { classifyLegacyProgrammingTags, resolveProblemKnowledgeNodeIds } from '../lib/problem-tag-canonical';
export type { KnowledgeMindmapOption, LegacyProgrammingTagClassification } from '../lib/problem-tag-canonical';
export {
    deriveManagedSourceTags,
    formatManagedProblemPid,
    isCanonicalManagedSourceTag,
    isManagedAnnualSourceTag,
    managedPidCounterNamespace,
    normalizeManagedSourceMeta,
} from './managed-problem-source';
export type { ManagedSourceMeta, ManagedSourceTemplate, ManagedSourceTemplateDefinition } from './managed-problem-source';

const logger = new Logger('managed-problem-authoring');

export interface CanonicalProblemTagOption {
    value: string;
    label: string;
    group: '算法知识点' | '来源与赛事';
}

export interface ProgrammingTagNormalizationPreview {
    knowledgeMapId: ObjectId;
    knowledgeMapTitle: string;
    sourceTags: string[];
    selectedNodeIds: ObjectId[];
    nextTags: string[];
    retainedTags: string[];
    addedTags: string[];
    removedTags: string[];
    fingerprint: string;
    mindmapPathVersion?: MindmapPathVersion[];
}

export type ManagedMindmapOption = KnowledgeMindmapOption;

export interface ManagedTrainingOption {
    id: string;
    title: string;
    templates: ManagedSourceTemplate[];
    chapters: Array<{ id: number; title: string }>;
}

export interface ManagedTrainingPlacement {
    trainingId: ObjectId;
    chapterId: number;
}

/** Omitted keeps the current draft placement. Explicit null removes it. */
export type DraftTrainingChange = { trainingId: string; chapterId: number } | null;

export interface ManagedProblemTrainingPlacementView {
    trainingId: string;
    trainingTitle: string;
    chapterId: number;
    chapterTitle: string;
}

export interface ManagedProblemDraftInput {
    workingTitle: string;
    /** New web/batch creation uses structured-v1; raw package import must opt into legacy-import-v1. */
    content?: string;
    statementFormat?: ProgrammingStatementFormat;
    programmingStatement?: unknown;
    difficulty: number;
    /**
     * Canonical PID namespace selected before any number is reserved.
     * Draft preparation deliberately does not require it because it only
     * validates statement/source metadata. The creation boundary requires it
     * before allocating a PID.
     */
    pidNamespaceId?: unknown;
    sourceMeta: unknown;
    knowledgeMapId?: unknown;
    mindmapNodeIds: unknown;
    pendingTrainingPlacement?: unknown;
    authorUid?: number;
    batchImport?: unknown;
    actor?: MindmapVisibilityActor | null;
}

export interface ManagedProblemBatchImportIdentity {
    batchId: string;
    sourceProblemCode: string;
    identity: string;
    fingerprint: string;
}

export interface PreparedManagedProblemDraft {
    workingTitle: string;
    content: string;
    statementFormat: ProgrammingStatementFormat;
    programmingStatement?: ProgrammingStatement;
    difficulty: number;
    sourceMeta: ManagedSourceMeta;
    knowledgeMapId: ObjectId;
    selectedMindmapNodeIds: ObjectId[];
    pendingTrainingPlacement?: ManagedTrainingPlacement;
    tags: string[];
    authorUid?: number;
    batchImport?: ManagedProblemBatchImportIdentity;
}

export interface PreparedManagedProblemPublication {
    sourceMeta: ManagedSourceMeta;
    knowledgeMapId: ObjectId;
    selectedMindmapNodeIds: ObjectId[];
    pendingTrainingPlacement?: ManagedTrainingPlacement;
    tags: string[];
}

export interface MindmapVisibilityActor {
    _id: number;
    hasPriv: (...privs: number[]) => boolean;
}

interface MindmapNodeRecord {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    tags: string[];
    courseVisibility?: 'public' | 'hidden' | 'private';
    ownerUids?: number[];
    updatedAt: Date;
}

interface KnowledgeMapRecord {
    _id: ObjectId;
    title: string;
    rootNodeId: ObjectId;
    visibility: 'hidden' | 'public';
    updatedAt: Date;
}

export interface MindmapPathVersion {
    id: string;
    parentId: string | null;
    topic: string;
    updatedAt: string;
}

interface PidCounterDoc {
    domainId: string;
    namespace: string;
    value: number;
    updatedAt: Date;
}

export const managedPidCountersColl = db.collection<PidCounterDoc>('problem.pid_counters');

interface HydroMindmapSnapshotStamp {
    mapId: string;
    mapUpdatedAtMs: number;
    nodeCount: number;
    maxNodeUpdatedAtMs: number;
    latestNodeId: string | null;
}

interface HydroMindmapSnapshot {
    config: KnowledgeMapRecord;
    nodes: MindmapNodeRecord[];
    byId?: ReadonlyMap<string, MindmapNodeRecord>;
    stamp?: HydroMindmapSnapshotStamp;
}

interface HydroMindmapMaterializeResult {
    mapId: ObjectId;
    mapTitle: string;
    nodeIds: ObjectId[];
    nodePaths: Array<{ id: string; label: string }>;
    tags: string[];
    pathVersion?: MindmapPathVersion[];
}

interface HydroMindmapMaterializeOptions {
    required?: boolean;
    requirePublicMap?: boolean;
    field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
    includePathVersion?: boolean;
    snapshot?: HydroMindmapSnapshot;
    actor?: MindmapVisibilityActor | null;
    filterUnauthorizedPrivate?: boolean;
}

type HydroMindmapMaterialize = (mapId: unknown, nodeIds: unknown, options?: HydroMindmapMaterializeOptions) => Promise<HydroMindmapMaterializeResult>;

interface HydroMindmapService {
    materialize?: HydroMindmapMaterialize;
    getMergedMap?: () => Promise<KnowledgeMapRecord>;
    listPublicMaps?: () => Promise<KnowledgeMapRecord[]>;
    canSelectCourseNodeForProblem?: (
        actor: MindmapVisibilityActor | null | undefined,
        course: { id: string; title: string; order: number; visibility: 'public' | 'hidden' | 'private'; ownerUids: number[] },
        options?: { includeHidden?: boolean },
    ) => boolean;
    getPublicSnapshot?: (
        id?: ObjectId | string | null,
        options?: {
            actor?: MindmapVisibilityActor | null;
            includeHiddenCourses?: boolean;
            includePrivateCourses?: boolean;
            withStamp?: boolean;
            cachedSnapshot?: {
                config: KnowledgeMapRecord;
                nodes: MindmapNodeRecord[];
                stamp: HydroMindmapSnapshotStamp;
            };
        },
    ) => Promise<{
        config: KnowledgeMapRecord;
        nodes: MindmapNodeRecord[];
        stamp?: HydroMindmapSnapshotStamp;
        reused?: boolean;
    } | null>;
}

interface SourceTemplateStamp {
    count: number;
    revision: number;
    updatedAtMs: number;
}

interface ProgrammingTagNormalizationBatchState {
    domainId: string;
    sourceTemplates?: Awaited<ReturnType<typeof listManagedSourceTemplates>>;
    sourceTemplateStamp?: SourceTemplateStamp;
    mindmapSnapshot?: HydroMindmapSnapshot & { stamp: HydroMindmapSnapshotStamp };
}

const normalizationBatchStorage = new AsyncLocalStorage<ProgrammingTagNormalizationBatchState>();

/**
 * Reuse one validated mindmap snapshot and source-template catalog across a
 * batch of tag normalizations within a single request (e.g. POST /api/tagger/apply),
 * re-checking live stamps on every call so mid-batch mutations immediately invalidate.
 */
export function withProgrammingTagNormalizationBatch<T>(domainId: string, fn: () => Promise<T>): Promise<T> {
    return normalizationBatchStorage.run({ domainId }, fn);
}

function getHydroMindmapService(): HydroMindmapService | undefined {
    const hydro = globalThis as typeof globalThis & {
        Hydro?: { model?: { mindmap?: HydroMindmapService } };
    };
    return hydro.Hydro?.model?.mindmap;
}

function getMindmapMaterialize(): HydroMindmapMaterialize {
    const hydro = globalThis as typeof globalThis & {
        Hydro?: { model?: { mindmap?: HydroMindmapService } };
    };
    const materialize = hydro.Hydro?.model?.mindmap?.materialize;
    if (typeof materialize !== 'function') {
        throw new TypeError('krypton-mindmap materialize is not registered');
    }
    return materialize;
}

function requireCanonicalMapRecord(raw: unknown): KnowledgeMapRecord {
    if (!raw || typeof raw !== 'object') {
        throw new ManagedProblemMetadataConflictError(localizedErrorText`知识图谱元数据无效`);
    }
    const map = raw as Partial<KnowledgeMapRecord>;
    const id = normalizeMapId(map._id, 'knowledgeMapId');
    const rootNodeId = normalizeMapId(map.rootNodeId, 'rootNodeId');
    if (!id || !rootNodeId || typeof map.title !== 'string' || !map.title.trim() || map.visibility !== 'public') {
        throw new ManagedProblemMetadataConflictError(localizedErrorText`知识图谱元数据无效`);
    }
    return {
        _id: id,
        title: map.title,
        rootNodeId,
        visibility: map.visibility,
        updatedAt: map.updatedAt instanceof Date ? map.updatedAt : new Date(0),
    };
}

async function loadMergedMindmapMeta(): Promise<KnowledgeMapRecord> {
    const service = getHydroMindmapService();
    try {
        if (typeof service?.getMergedMap === 'function') {
            return requireCanonicalMapRecord(await service.getMergedMap());
        }
        if (typeof service?.listPublicMaps === 'function') {
            const maps = await service.listPublicMaps();
            if (!Array.isArray(maps) || maps.length !== 1) {
                throw new ManagedProblemMetadataConflictError(localizedErrorText`知识图谱尚未合并或不可用`);
            }
            return requireCanonicalMapRecord(maps[0]);
        }
    } catch (error) {
        rethrowKnowledgeMaterializeError(error);
    }
    throw new TypeError('krypton-mindmap read service is not registered');
}

async function loadCanonicalMindmapSnapshot(
    requestedMapId: ObjectId | null,
    options: {
        includeHiddenCourses: boolean;
        actor?: MindmapVisibilityActor | null;
        includePrivateCourses?: boolean;
    },
): Promise<HydroMindmapSnapshot | null> {
    const service = getHydroMindmapService();
    if (typeof service?.getPublicSnapshot !== 'function') {
        throw new TypeError('krypton-mindmap getPublicSnapshot is not registered');
    }
    let raw: { config: KnowledgeMapRecord; nodes: MindmapNodeRecord[] } | null;
    try {
        raw = await service.getPublicSnapshot(requestedMapId, {
            includeHiddenCourses: options.includeHiddenCourses,
            ...(options.actor !== undefined ? { actor: options.actor } : {}),
            ...(options.includePrivateCourses ? { includePrivateCourses: true } : {}),
        });
    } catch (error) {
        rethrowKnowledgeMaterializeError(error);
    }
    if (!raw) return null;
    const config = requireCanonicalMapRecord(raw.config);
    if (!Array.isArray(raw.nodes)) {
        throw new ManagedProblemMetadataConflictError(localizedErrorText`知识图谱节点数据无效`);
    }
    const nodes = raw.nodes;
    const byId = new Map<string, MindmapNodeRecord>(nodes.map((node) => [node._id.toHexString(), node]));
    return { config, nodes, byId };
}

function sameSourceTemplateStamp(left: SourceTemplateStamp, right: SourceTemplateStamp): boolean {
    return left.count === right.count && left.revision === right.revision && left.updatedAtMs === right.updatedAtMs;
}

async function readSourceTemplateStamp(domainId: string): Promise<SourceTemplateStamp | null> {
    let coll: {
        findOne?: (filter: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{ revision?: unknown; updatedAt?: unknown } | null>;
        countDocuments?: (filter: Record<string, unknown>) => Promise<number>;
    };
    try {
        coll = db.collection('problem.source_templates') as unknown as typeof coll;
    } catch {
        return null;
    }
    if (typeof coll?.findOne !== 'function') return null;
    const [doc, count] = await Promise.all([
        coll.findOne({ _id: domainId }, { projection: { _id: 1, revision: 1, updatedAt: 1 } }),
        typeof coll.countDocuments === 'function' ? coll.countDocuments({ _id: domainId }) : Promise.resolve(1),
    ]);
    if (!doc || typeof doc.revision !== 'number' || !Number.isSafeInteger(doc.revision)) return null;
    const updatedAtMs = doc.updatedAt instanceof Date ? doc.updatedAt.getTime() : 0;
    return { count, revision: doc.revision, updatedAtMs };
}

async function batchSourceTemplates(
    domainId: string,
    batch: ProgrammingTagNormalizationBatchState | undefined,
): Promise<Awaited<ReturnType<typeof listManagedSourceTemplates>>> {
    if (!batch) return listManagedSourceTemplates(domainId);
    const liveStamp = await readSourceTemplateStamp(domainId);
    if (liveStamp && batch.sourceTemplates && batch.sourceTemplateStamp && sameSourceTemplateStamp(batch.sourceTemplateStamp, liveStamp)) {
        return batch.sourceTemplates;
    }
    const templates = await listManagedSourceTemplates(domainId);
    if (liveStamp) {
        batch.sourceTemplates = templates;
        batch.sourceTemplateStamp = liveStamp;
    } else {
        batch.sourceTemplates = undefined;
        batch.sourceTemplateStamp = undefined;
    }
    return templates;
}

async function batchMindmapSnapshot(
    batch: ProgrammingTagNormalizationBatchState | undefined,
): Promise<HydroMindmapSnapshot | undefined> {
    if (!batch) return undefined;
    const service = getHydroMindmapService();
    if (typeof service?.getPublicSnapshot !== 'function') return undefined;
    const cached = batch.mindmapSnapshot;
    let raw: Awaited<ReturnType<NonNullable<HydroMindmapService['getPublicSnapshot']>>>;
    try {
        raw = await service.getPublicSnapshot(null, {
            includeHiddenCourses: true,
            includePrivateCourses: true,
            withStamp: true,
            ...(cached
                ? {
                      cachedSnapshot: {
                          config: cached.config,
                          nodes: cached.nodes,
                          stamp: cached.stamp,
                      },
                  }
                : {}),
        });
    } catch (error) {
        batch.mindmapSnapshot = undefined;
        rethrowKnowledgeMaterializeError(error);
    }
    if (!raw) {
        batch.mindmapSnapshot = undefined;
        return undefined;
    }
    if (raw.reused && cached) return cached;
    const config = requireCanonicalMapRecord(raw.config);
    if (!Array.isArray(raw.nodes)) {
        batch.mindmapSnapshot = undefined;
        throw new ManagedProblemMetadataConflictError(localizedErrorText`知识图谱节点数据无效`);
    }
    const byId = new Map<string, MindmapNodeRecord>(raw.nodes.map((node) => [node._id.toHexString(), node]));
    const fresh: HydroMindmapSnapshot = { config, nodes: raw.nodes, byId, stamp: raw.stamp };
    if (raw.stamp) {
        batch.mindmapSnapshot = { ...fresh, stamp: raw.stamp };
    } else {
        batch.mindmapSnapshot = undefined;
    }
    return fresh;
}

function isNamedError(error: unknown, name: string): error is Error & { params?: unknown[] } {
    return error instanceof Error && error.name === name;
}

function rethrowKnowledgeMaterializeError(error: unknown): never {
    if (error instanceof TypeError) throw error;
    if (isNamedError(error, 'MindmapConflictError')) {
        const payload = Array.isArray(error.params) && error.params.length ? error.params[0] : error.message;
        throw new ManagedProblemMetadataConflictError(payload as ConstructorParameters<typeof ManagedProblemMetadataConflictError>[0]);
    }
    throw error;
}

const MANAGED_PROBLEM_PID_INDEX = {
    key: { domainId: 1, docType: 1, pid: 1 },
    options: {
        name: 'problemPid',
        unique: true,
        partialFilterExpression: { docType: document.TYPE_PROBLEM, pid: { $type: 'string' } },
    },
} as const;

const MANAGED_PROBLEM_BATCH_IMPORT_INDEX = {
    key: { domainId: 1, docType: 1, 'batchImport.identity': 1 },
    options: {
        name: 'problemBatchImportIdentity',
        unique: true,
        partialFilterExpression: { docType: document.TYPE_PROBLEM, hasBatchImportIdentity: true },
    },
} as const;

function parseInteger(value: unknown, field: string, minimum: number, maximum: number): number {
    const normalized = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
    if (typeof normalized !== 'number' || !Number.isSafeInteger(normalized) || normalized < minimum || normalized > maximum) {
        throw new ValidationError(field);
    }
    return normalized;
}

export function normalizeManagedProblemBatchImport(input: unknown): ManagedProblemBatchImportIdentity {
    if (!isPlainObject(input)) throw new ValidationError('batchImport');
    const unknown = Object.keys(input).filter((field) => !['batchId', 'sourceProblemCode', 'fingerprint'].includes(field));
    if (unknown.length) throw new ValidationError('batchImport', null, localizedErrorText`批量导入标识不接受字段：${unknown.join(', ')}`);
    const batchId = typeof input.batchId === 'string' ? input.batchId.trim() : '';
    const sourceProblemCode = typeof input.sourceProblemCode === 'string' ? input.sourceProblemCode.trim() : '';
    const fingerprint = typeof input.fingerprint === 'string' ? input.fingerprint.trim().toLowerCase() : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(batchId)) throw new ValidationError('batchId');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(sourceProblemCode)) throw new ValidationError('sourceProblemCode');
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new ValidationError('fingerprint');
    return { batchId, sourceProblemCode, identity: `${batchId}:${sourceProblemCode}`, fingerprint };
}

function normalizeNodeIds(nodeIds: unknown, required: boolean, field: 'knowledgeNodeIds' | 'mindmapNodeIds'): string[] {
    if (!Array.isArray(nodeIds)) throw new ValidationError(field);
    const normalized = nodeIds.map((value) => {
        if (value instanceof ObjectId) return value.toHexString();
        if (typeof value !== 'string') throw new ValidationError(field);
        const trimmed = value.trim();
        if (!trimmed || !ObjectId.isValid(trimmed)) throw new ValidationError(field);
        return new ObjectId(trimmed).toHexString();
    });
    if (!normalized.length) {
        if (required) throw new ValidationError(field);
        return [];
    }
    return [...new Set(normalized)].sort();
}

function normalizeMapId(value: unknown, field = 'knowledgeMapId'): ObjectId | null {
    const normalized = value instanceof ObjectId ? value.toHexString() : typeof value === 'string' ? value.trim() : '';
    if (!normalized) return null;
    if (!ObjectId.isValid(normalized)) throw new ValidationError(field);
    return new ObjectId(normalized);
}

function knowledgeMindmapListRequest(
    mapIdInput: unknown,
    includeHiddenMaps: boolean,
): {
    mapId: unknown;
    includeHiddenMaps: boolean;
    includeHiddenCourses: boolean;
    actor: MindmapVisibilityActor | null;
    includePrivateCourses: boolean;
} {
    // Positional calls never name includeHidden/actor/includePrivate, so they keep
    // public+hidden course subtrees and fail closed on private courses.
    const optionKeys = ['includeHidden', 'mapId', 'actor', 'includePrivate'];
    if (!isPlainObject(mapIdInput) || !optionKeys.some((key) => Object.hasOwn(mapIdInput, key))) {
        return {
            mapId: mapIdInput,
            includeHiddenMaps,
            includeHiddenCourses: true,
            actor: null,
            includePrivateCourses: false,
        };
    }
    const flag = mapIdInput.includeHidden;
    if (flag !== undefined && typeof flag !== 'boolean') throw new TypeError('includeHidden must be a boolean');
    const includePrivate = mapIdInput.includePrivate;
    if (includePrivate !== undefined && typeof includePrivate !== 'boolean') throw new TypeError('includePrivate must be a boolean');
    const rawActor = mapIdInput.actor;
    let actor: MindmapVisibilityActor | null = null;
    if (rawActor !== undefined && rawActor !== null) {
        if (
            typeof rawActor !== 'object' ||
            typeof (rawActor as { _id?: unknown })._id !== 'number' ||
            typeof (rawActor as { hasPriv?: unknown }).hasPriv !== 'function'
        ) {
            throw new TypeError('actor must be a valid user');
        }
        actor = rawActor as MindmapVisibilityActor;
    }
    return {
        mapId: mapIdInput.mapId,
        includeHiddenMaps,
        includeHiddenCourses: flag !== false,
        actor,
        includePrivateCourses: includePrivate === true,
    };
}

function nodeHasSelectableTag(node: MindmapNodeRecord): boolean {
    return Array.isArray(node.tags) && node.tags.some((tag) => typeof tag === 'string' && tag.trim());
}

function buildNodePath(node: MindmapNodeRecord, byId: ReadonlyMap<string, MindmapNodeRecord>, expectedRootNodeId: ObjectId): MindmapNodeRecord[] {
    const path: MindmapNodeRecord[] = [];
    const visited = new Set<string>();
    let current: MindmapNodeRecord | undefined = node;
    while (current) {
        const id = current._id.toHexString();
        if (visited.has(id)) throw new ManagedProblemMetadataConflictError(localizedErrorText`导图存在循环`);
        visited.add(id);
        path.push(current);
        if (!current.parentId) break;
        current = byId.get(current.parentId.toHexString());
        if (!current) throw new ManagedProblemMetadataConflictError(localizedErrorText`导图祖先节点已删除`);
    }
    path.reverse();
    if (!path[0]?._id.equals(expectedRootNodeId) || path[0].parentId !== null) {
        throw new ManagedProblemMetadataConflictError(localizedErrorText`导图节点不属于该图的唯一根节点`);
    }
    return path;
}

export interface PartitionedKnowledgeNodes {
    /** Node IDs visible to the actor (plus any genuinely deleted/broken IDs so they are not silently hidden). */
    visibleNodeIds: string[];
    /** Existing `private` course node IDs the actor is unauthorized to see (masked on read, preserved on write). */
    preservedPrivateNodeIds: string[];
}

function canActorSelectPrivateCourseNode(
    service: HydroMindmapService | undefined,
    actor: MindmapVisibilityActor | null | undefined,
    courseNode: MindmapNodeRecord,
    includeHidden = true,
): boolean {
    const owners = Array.isArray(courseNode.ownerUids) ? courseNode.ownerUids : [];
    if (typeof service?.canSelectCourseNodeForProblem === 'function') {
        return service.canSelectCourseNodeForProblem(
            actor,
            {
                id: courseNode._id.toHexString(),
                title: courseNode.topic,
                order: 0,
                visibility: 'private',
                ownerUids: owners,
            },
            { includeHidden },
        );
    }
    return Boolean(actor && (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || (actor._id > 0 && owners.includes(actor._id))));
}

/**
 * Split stored problem knowledge node IDs into:
 * - `visibleNodeIds`: nodes the actor can see (plus any missing/corrupted IDs so genuine staleness stays visible)
 * - `preservedPrivateNodeIds`: live nodes under a `private` course the actor is NOT authorized to view/edit
 */
export async function partitionKnowledgeNodeIdsForActor(
    knowledgeMapId: unknown,
    nodeIdsInput: unknown,
    actor: MindmapVisibilityActor | null | undefined,
    options: { snapshot?: HydroMindmapSnapshot } = {},
): Promise<PartitionedKnowledgeNodes> {
    const nodeIds = normalizeNodeIds(nodeIdsInput ?? [], false, 'knowledgeNodeIds');
    if (!nodeIds.length) return { visibleNodeIds: [], preservedPrivateNodeIds: [] };
    if (actor && actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
        return { visibleNodeIds: nodeIds, preservedPrivateNodeIds: [] };
    }
    const requestedMapId = normalizeMapId(knowledgeMapId);
    if (!requestedMapId) return { visibleNodeIds: nodeIds, preservedPrivateNodeIds: [] };
    const snapshot = options.snapshot
        ?? await loadCanonicalMindmapSnapshot(requestedMapId, {
            includeHiddenCourses: true,
            includePrivateCourses: true,
        });
    if (!snapshot || !snapshot.config._id.equals(requestedMapId)) {
        return { visibleNodeIds: nodeIds, preservedPrivateNodeIds: [] };
    }
    const map = snapshot.config;
    const byId = snapshot.byId ?? new Map(snapshot.nodes.map((node) => [node._id.toHexString(), node]));
    const service = getHydroMindmapService();
    const visibleNodeIds: string[] = [];
    const preservedPrivateNodeIds: string[] = [];
    for (const id of nodeIds) {
        const node = byId.get(id);
        if (!node) {
            visibleNodeIds.push(id);
            continue;
        }
        let path: MindmapNodeRecord[];
        try {
            path = buildNodePath(node, byId, map.rootNodeId);
        } catch {
            visibleNodeIds.push(id);
            continue;
        }
        if (path.length >= 2 && path[1].courseVisibility === 'private' && !canActorSelectPrivateCourseNode(service, actor, path[1])) {
            preservedPrivateNodeIds.push(id);
        } else {
            visibleNodeIds.push(id);
        }
    }
    return { visibleNodeIds, preservedPrivateNodeIds };
}

export async function listKnowledgeMapsForProblemSelection(includeHidden = false): Promise<KnowledgeMapOption[]> {
    void includeHidden;
    const map = await loadMergedMindmapMeta();
    return [{ id: map._id.toHexString(), title: map.title, visibility: map.visibility }];
}

export async function listKnowledgeMindmapOptions(mapIdInput?: unknown, includeHidden = false): Promise<KnowledgeMindmapOption[]> {
    const request = knowledgeMindmapListRequest(mapIdInput, includeHidden);
    const requestedMapId = normalizeMapId(request.mapId);
    const snapshot = await loadCanonicalMindmapSnapshot(requestedMapId, {
        includeHiddenCourses: request.includeHiddenCourses,
        actor: request.actor,
        includePrivateCourses: request.includePrivateCourses,
    });
    if (!snapshot) throw new ManagedProblemMetadataConflictError(localizedErrorText`所属导图不存在或不可选`);
    const service = getHydroMindmapService();
    const map = snapshot.config;
    const nodes = snapshot.nodes;
    const byId = snapshot.byId ?? new Map(nodes.map((node) => [node._id.toHexString(), node]));
    const options: KnowledgeMindmapOption[] = [];
    for (const node of nodes) {
        if (!nodeHasSelectableTag(node)) continue;
        const path = buildNodePath(node, byId, map.rootNodeId);
        if (path.length < 2) continue;
        const courseNode = path[1];
        const visibility = courseNode.courseVisibility;
        if (visibility !== 'public' && visibility !== 'hidden' && visibility !== 'private') {
            throw new ManagedProblemMetadataConflictError(localizedErrorText`课程节点缺少公开状态`);
        }
        if (!request.includeHiddenCourses && visibility !== 'public') continue;
        if (visibility === 'private' && !request.includePrivateCourses) {
            if (!canActorSelectPrivateCourseNode(service, request.actor, courseNode, request.includeHiddenCourses)) continue;
        }
        const labelPath = path.slice(1);
        options.push({
            id: node._id.toHexString(),
            mapId: map._id.toHexString(),
            mapTitle: map.title,
            label: labelPath.map((part) => part.topic).join(' / '),
            tags: [...new Set(node.tags.map((tag) => tag.trim()).filter(Boolean))],
        });
    }
    return options.sort((left, right) => left.mapTitle.localeCompare(right.mapTitle, 'zh-CN') || left.label.localeCompare(right.label, 'zh-CN'));
}

export const listManagedMindmapOptions = listKnowledgeMindmapOptions;

function requireStoredProblemTags(input: unknown): string[] {
    if (!Array.isArray(input) || input.some((tag) => typeof tag !== 'string')) {
        throw new TypeError('stored problem tags must be a string array');
    }
    return [...input];
}

/** Re-read the live tree and build the exact atomic replacement shown in the confirmation dialog. */
export async function previewProgrammingTagNormalization(input: {
    domainId: string;
    docId: number;
    problemKind?: unknown;
    structureRevision?: number;
    currentTags: unknown;
    currentKnowledgeMapId: unknown;
    currentKnowledgeNodeIds: unknown;
    targetKnowledgeMapId: unknown;
    selectedNodeIds: unknown;
    actor?: MindmapVisibilityActor | null;
}): Promise<ProgrammingTagNormalizationPreview> {
    const currentTags = requireStoredProblemTags(input.currentTags);
    const currentKnowledgeNodeIds = normalizeNodeIds(input.currentKnowledgeNodeIds ?? [], false, 'knowledgeNodeIds');
    if (input.structureRevision !== undefined && (!Number.isSafeInteger(input.structureRevision) || input.structureRevision < 1)) {
        throw new TypeError('programming problem structureRevision must be a positive integer');
    }
    const store = normalizationBatchStorage.getStore();
    const activeBatch = store && store.domainId === input.domainId ? store : undefined;
    const [snapshot, templates] = await Promise.all([
        batchMindmapSnapshot(activeBatch),
        batchSourceTemplates(input.domainId, activeBatch),
    ]);
    const currentKnowledgeMapId = normalizeMapId(input.currentKnowledgeMapId);
    if (!currentKnowledgeMapId) throw new ManagedProblemMetadataConflictError(localizedErrorText`题目缺少所属导图，请先完成站点迁移`);
    const targetMapId = normalizeMapId(input.targetKnowledgeMapId);
    const sameMap = Boolean(targetMapId && currentKnowledgeMapId.equals(targetMapId));
    const knowledge = await materializeKnowledgeMindmapState(input.selectedNodeIds, {
        required: true,
        knowledgeMapId: input.targetKnowledgeMapId,
        requireMap: true,
        requirePublicMap: true,
        field: 'knowledgeNodeIds',
        includePathVersion: true,
        ...(snapshot ? { snapshot } : {}),
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
        ...(input.actor !== undefined && sameMap && currentKnowledgeNodeIds.length
            ? { preserveUnauthorizedPrivateFrom: currentKnowledgeNodeIds }
            : {}),
    });
    return computeProgrammingTagNormalizationPreview({
        domainId: input.domainId,
        docId: input.docId,
        problemKind: input.problemKind,
        structureRevision: input.structureRevision ?? null,
        currentTags,
        currentKnowledgeMapId,
        currentKnowledgeNodeIds,
        targetKnowledgeMapId: knowledge.mapId,
        knowledgeMapTitle: knowledge.mapTitle,
        selectedNodeIds: knowledge.nodeIds,
        knowledgeTags: knowledge.tags,
        mindmapPathVersion: knowledge.pathVersion,
        sourceTemplates: templates,
    });
}

/**
 * Shared P2.14 canonical tag directory.
 *
 * Knowledge choices come from live tagged mindmap nodes and retain their full
 * path. Source choices come from the managed source templates above; only
 * registered annual tags already present on a problem are included. The
 * payload deliberately contains no problem counts.
 */
export async function listCanonicalProblemTagOptions(domainId: string): Promise<CanonicalProblemTagOption[]> {
    const [mindmapOptions, existingProblemTags] = await Promise.all([
        listKnowledgeMindmapOptions({ includeHidden: false }),
        document.coll.distinct('tag', { domainId, docType: document.TYPE_PROBLEM }),
    ]);
    const byValue = new Map<string, CanonicalProblemTagOption>();
    const knowledgePaths = new Map<string, Set<string>>();
    for (const option of mindmapOptions) {
        for (const tag of option.tags) {
            const paths = knowledgePaths.get(tag) || new Set<string>();
            paths.add(`${option.mapTitle} / ${option.label}`);
            knowledgePaths.set(tag, paths);
        }
    }
    for (const [value, paths] of knowledgePaths) {
        byValue.set(value, {
            value,
            label: [...paths].sort((left, right) => left.localeCompare(right, 'zh-CN')).join('；'),
            group: '算法知识点',
        });
    }

    const templates = await listManagedSourceTemplates(domainId);
    const sourceTags = managedFixedSourceTags(templates);
    for (const tag of existingProblemTags as unknown[]) {
        if (isManagedAnnualSourceTag(tag, templates)) sourceTags.add(tag);
    }
    for (const value of sourceTags) byValue.set(value, { value, label: value, group: '来源与赛事' });

    const groupOrder = { 算法知识点: 0, 来源与赛事: 1 } as const;
    return [...byValue.values()].sort(
        (left, right) => groupOrder[left.group] - groupOrder[right.group] || left.label.localeCompare(right.label, 'zh-CN'),
    );
}

/** Re-read the live tree and materialize every tagged ancestor of each selection. */
async function materializeKnowledgeMindmapState(
    nodeIdsInput: unknown,
    options: {
        required?: boolean;
        requireMap?: boolean;
        allowSolePublicMap?: boolean;
        requirePublicMap?: boolean;
        knowledgeMapId?: unknown;
        field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
        includePathVersion?: boolean;
        snapshot?: HydroMindmapSnapshot;
        actor?: MindmapVisibilityActor | null;
        filterUnauthorizedPrivate?: boolean;
        preserveUnauthorizedPrivateFrom?: unknown;
    } = {},
): Promise<{
    mapId: ObjectId;
    mapTitle: string;
    nodeIds: ObjectId[];
    nodePaths: Array<{ id: string; label: string }>;
    tags: string[];
    pathVersion: MindmapPathVersion[];
}> {
    const field = options.field || 'knowledgeNodeIds';
    const nodeIds = normalizeNodeIds(
        nodeIdsInput,
        options.required === true && options.preserveUnauthorizedPrivateFrom === undefined,
        field,
    );
    let mapId = normalizeMapId(options.knowledgeMapId);
    if (!mapId && options.allowSolePublicMap) {
        const map = await loadMergedMindmapMeta();
        mapId = map._id;
    }
    if (!mapId) {
        if (options.requireMap !== false) throw new ValidationError('knowledgeMapId');
        throw new TypeError('materializeKnowledgeMindmapState requires a knowledge map');
    }
    let preservedPrivateNodeIds: string[] = [];
    if (options.actor !== undefined && options.preserveUnauthorizedPrivateFrom !== undefined) {
        const partitioned = await partitionKnowledgeNodeIdsForActor(
            mapId,
            options.preserveUnauthorizedPrivateFrom,
            options.actor,
            { snapshot: options.snapshot },
        );
        preservedPrivateNodeIds = partitioned.preservedPrivateNodeIds;
    }
    const submittedRequired = options.required === true && preservedPrivateNodeIds.length === 0;
    if (submittedRequired && !nodeIds.length) throw new ValidationError(field);
    try {
        const submitted = await getMindmapMaterialize()(mapId, nodeIds, {
            required: submittedRequired,
            requirePublicMap: options.requirePublicMap,
            field,
            includePathVersion: preservedPrivateNodeIds.length === 0 && options.includePathVersion === true,
            ...(options.snapshot ? { snapshot: options.snapshot } : {}),
            ...(options.actor !== undefined ? { actor: options.actor } : {}),
            ...(options.filterUnauthorizedPrivate ? { filterUnauthorizedPrivate: true } : {}),
        });
        if (!preservedPrivateNodeIds.length) {
            return {
                mapId: submitted.mapId,
                mapTitle: submitted.mapTitle,
                nodeIds: submitted.nodeIds,
                nodePaths: submitted.nodePaths,
                tags: submitted.tags,
                pathVersion: submitted.pathVersion ?? [],
            };
        }
        const mergedIds = [...new Set([...submitted.nodeIds.map((id) => id.toHexString()), ...preservedPrivateNodeIds])].sort();
        const merged = await getMindmapMaterialize()(mapId, mergedIds, {
            required: options.required === true,
            requirePublicMap: options.requirePublicMap,
            field,
            includePathVersion: options.includePathVersion === true,
            ...(options.snapshot ? { snapshot: options.snapshot } : {}),
        });
        return {
            mapId: merged.mapId,
            mapTitle: merged.mapTitle,
            nodeIds: merged.nodeIds,
            nodePaths: merged.nodePaths,
            tags: merged.tags,
            pathVersion: merged.pathVersion ?? [],
        };
    } catch (error) {
        rethrowKnowledgeMaterializeError(error);
    }
}

export async function materializeKnowledgeMindmapTags(
    nodeIdsInput: unknown,
    options: {
        required?: boolean;
        requireMap?: boolean;
        allowSolePublicMap?: boolean;
        requirePublicMap?: boolean;
        knowledgeMapId?: unknown;
        field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
        actor?: MindmapVisibilityActor | null;
        filterUnauthorizedPrivate?: boolean;
        preserveUnauthorizedPrivateFrom?: unknown;
    } = {},
): Promise<{ mapId: ObjectId; mapTitle: string; nodeIds: ObjectId[]; nodePaths: Array<{ id: string; label: string }>; tags: string[] }> {
    const { mapId, mapTitle, nodeIds, nodePaths, tags } = await materializeKnowledgeMindmapState(nodeIdsInput, options);
    return { mapId, mapTitle, nodeIds, nodePaths, tags };
}

export function materializeManagedMindmapTags(
    nodeIdsInput: unknown,
    knowledgeMapId?: unknown,
    required = true,
    actor?: MindmapVisibilityActor | null,
): Promise<{ mapId: ObjectId; mapTitle: string; nodeIds: ObjectId[]; nodePaths: Array<{ id: string; label: string }>; tags: string[] }> {
    return materializeKnowledgeMindmapTags(nodeIdsInput, {
        required,
        requireMap: true,
        allowSolePublicMap: !knowledgeMapId,
        requirePublicMap: true,
        knowledgeMapId,
        field: 'mindmapNodeIds',
        ...(actor !== undefined ? { actor } : {}),
    });
}

/** Re-read live mindmap nodes before any managed draft patch reaches Mongo. */
export async function canonicalizeManagedDraftMindmapPatch(
    current: Pick<ProblemDoc, 'authoringMode' | 'managedAuthoring' | 'knowledgeMapId'>,
    $set: Partial<ProblemDoc>,
    actor?: MindmapVisibilityActor | null,
): Promise<string[] | null> {
    if (current.authoringMode !== 'managed' || !Object.hasOwn($set, 'managedAuthoring')) return null;
    if (current.managedAuthoring?.metadataStatus !== 'draft' || $set.managedAuthoring?.metadataStatus !== 'draft') {
        throw new ValidationError('knowledgeNodeIds', null, localizedErrorText`只有托管草稿可以提交知识节点建议`);
    }
    const existingIds = current.managedAuthoring?.selectedMindmapNodeIds ?? [];
    let submittedIds = $set.managedAuthoring.selectedMindmapNodeIds;
    if (actor !== undefined && existingIds.length) {
        const partitioned = await partitionKnowledgeNodeIdsForActor(current.knowledgeMapId, existingIds, actor);
        if (partitioned.preservedPrivateNodeIds.length) {
            const preservedSet = new Set(partitioned.preservedPrivateNodeIds);
            const normalizedSubmitted = normalizeNodeIds(submittedIds ?? [], false, 'knowledgeNodeIds');
            submittedIds = normalizedSubmitted.filter((id) => !preservedSet.has(id)).map((id) => new ObjectId(id));
        }
    }
    const materialized = await materializeKnowledgeMindmapTags(submittedIds, {
        required: false,
        requireMap: true,
        requirePublicMap: true,
        knowledgeMapId: current.knowledgeMapId,
        field: 'knowledgeNodeIds',
        ...(actor !== undefined ? { actor, preserveUnauthorizedPrivateFrom: existingIds } : {}),
    });
    $set.managedAuthoring = {
        ...$set.managedAuthoring,
        selectedMindmapNodeIds: materialized.nodeIds,
    };
    return materialized.nodeIds.map(String);
}

function canonicalTrainingChapters(dag: unknown): TrainingNode[] {
    if (!Array.isArray(dag)) return [];
    return dag.filter(
        (node): node is TrainingNode =>
            isPlainObject(node) && Number.isSafeInteger(node._id) && typeof node.title === 'string' && Array.isArray(node.pids),
    );
}

/** Existing training membership determines which fixed source templates it accepts. */
export async function listManagedTrainingOptions(domainId: string): Promise<ManagedTrainingOption[]> {
    const [trainings, sourceTemplates] = await Promise.all([
        document.coll
            .find(withProblemSetKind({ domainId, docType: document.TYPE_TRAINING }), { projection: { docId: 1, title: 1, dag: 1 } })
            .sort({ title: 1, docId: 1 })
            .toArray(),
        listManagedSourceTemplates(domainId),
    ]);
    if (!trainings.length || !sourceTemplates.length) return [];
    const trainingChapters = trainings.map((training) => ({
        training,
        chapters: canonicalTrainingChapters(training.dag),
    }));
    const referencedPids = [
        ...new Set(
            trainingChapters.flatMap(({ chapters }) =>
                chapters
                    .flatMap((chapter) => chapter.pids)
                    .map(Number)
                    .filter(Number.isSafeInteger),
            ),
        ),
    ];
    if (!referencedPids.length) return [];
    const problems = await document.coll
        .find({ domainId, docType: document.TYPE_PROBLEM, docId: { $in: referencedPids } }, { projection: { docId: 1, tag: 1 } })
        .toArray();
    const tagsByPid = new Map(problems.map((pdoc) => [pdoc.docId, new Set(Array.isArray(pdoc.tag) ? pdoc.tag : [])]));
    const result: ManagedTrainingOption[] = [];
    for (const { training, chapters } of trainingChapters) {
        const memberTags = new Set(chapters.flatMap((chapter) => chapter.pids.flatMap((pid) => [...(tagsByPid.get(Number(pid)) || [])])));
        const templates = sourceTemplates.filter((template) => memberTags.has(template.trainingAnchorTag)).map((template) => template.id);
        if (!templates.length) continue;
        result.push({
            id: training.docId.toHexString(),
            title: training.title,
            templates,
            chapters: chapters.map((chapter) => ({ id: chapter._id, title: chapter.title })),
        });
    }
    return result;
}

/** Read the persisted training membership of an existing problem. */
export async function listManagedProblemTrainingPlacements(domainId: string, pid: number): Promise<ManagedProblemTrainingPlacementView[]> {
    const trainings = await document.coll
        .find(withProblemSetKind({ domainId, docType: document.TYPE_TRAINING, 'dag.pids': { $in: [pid, String(pid)] } }), {
            projection: { docId: 1, title: 1, dag: 1 },
        })
        .sort({ title: 1, docId: 1 })
        .toArray();
    return trainings.flatMap((training) =>
        canonicalTrainingChapters(training.dag)
            .filter((chapter) => chapter.pids.some((memberPid) => Number(memberPid) === pid))
            .map((chapter) => ({
                trainingId: training.docId.toHexString(),
                trainingTitle: training.title,
                chapterId: chapter._id,
                chapterTitle: chapter.title,
            })),
    );
}

/** Validate one optional pending placement against live training membership. */
export async function validateManagedTrainingPlacement(
    domainId: string,
    template: ManagedSourceTemplate,
    placementInput: unknown,
): Promise<ManagedTrainingPlacement | undefined> {
    if (placementInput === undefined || placementInput === null || placementInput === '') return undefined;
    if (!isPlainObject(placementInput)) throw new ValidationError('trainingPlacement');
    const unknown = Object.keys(placementInput).filter((field) => !['trainingId', 'chapterId'].includes(field));
    if (unknown.length) throw new ValidationError('trainingPlacement');
    const trainingIdValue =
        placementInput.trainingId instanceof ObjectId
            ? placementInput.trainingId.toHexString()
            : typeof placementInput.trainingId === 'string'
              ? placementInput.trainingId.trim()
              : '';
    if (!ObjectId.isValid(trainingIdValue)) throw new ValidationError('trainingId');
    const chapterId = parseInteger(placementInput.chapterId, 'chapterId', 1, Number.MAX_SAFE_INTEGER);
    const trainingId = new ObjectId(trainingIdValue);
    const training = await document.coll.findOne(withProblemSetKind({ domainId, docType: document.TYPE_TRAINING, docId: trainingId }), {
        projection: { dag: 1 },
    });
    const chapters = canonicalTrainingChapters(training?.dag);
    const chapter = chapters.find((candidate) => candidate._id === chapterId);
    if (!training || !chapter) throw new ManagedProblemMetadataConflictError(localizedErrorText`待挂训练或章节已删除`);
    const memberPids = [
        ...new Set(
            chapters
                .flatMap((candidate) => candidate.pids)
                .map(Number)
                .filter(Number.isSafeInteger),
        ),
    ];
    const anchor = (await getManagedSourceTemplate(domainId, template)).trainingAnchorTag;
    const supportingProblem = memberPids.length
        ? await document.coll.findOne(
              { domainId, docType: document.TYPE_PROBLEM, docId: { $in: memberPids }, tag: anchor },
              { projection: { docId: 1 } },
          )
        : null;
    if (!supportingProblem) {
        throw new ManagedProblemMetadataConflictError(localizedErrorText`该训练不接受来源模板 ${template}`);
    }
    return { trainingId, chapterId };
}

export async function prepareManagedProblemDraft(domainId: string, input: ManagedProblemDraftInput): Promise<PreparedManagedProblemDraft> {
    const workingTitle = typeof input.workingTitle === 'string' ? input.workingTitle.trim() : '';
    if (!workingTitle) throw new ValidationError('title');
    const statementFormat = input.statementFormat || 'structured-v1';
    let programmingStatement: ProgrammingStatement | undefined;
    let content: string;
    if (statementFormat === 'structured-v1') {
        try {
            programmingStatement = normalizeProgrammingStatement(input.programmingStatement ?? emptyProgrammingStatement());
            content = deriveProgrammingStatementContent(programmingStatement, input.content);
        } catch (error) {
            const formError = programmingStatementFormError(error);
            if (formError) throw formError;
            throw error;
        }
    } else if (statementFormat === 'legacy-import-v1') {
        if (typeof input.content !== 'string') throw new ValidationError('content');
        if (input.programmingStatement !== undefined) throw new ValidationError('programmingStatement');
        content = input.content;
    } else {
        throw new ValidationError('statementFormat');
    }
    const difficulty = parseInteger(input.difficulty, 'difficulty', 1, 10);
    const templates = await listManagedSourceTemplates(domainId);
    const sourceMeta = normalizeManagedSourceMeta(input.sourceMeta, templates);
    await getManagedSourceTemplate(domainId, sourceMeta.template, true);
    const mindmap = await materializeManagedMindmapTags(input.mindmapNodeIds, input.knowledgeMapId, false, input.actor);
    const pendingTrainingPlacement = await validateManagedTrainingPlacement(domainId, sourceMeta.template, input.pendingTrainingPlacement);
    const sourceTags = deriveManagedSourceTags(sourceMeta, templates);
    const authorUid = input.authorUid === undefined ? undefined : parseInteger(input.authorUid, 'authorUid', 1, Number.MAX_SAFE_INTEGER);
    const batchImport = input.batchImport === undefined ? undefined : normalizeManagedProblemBatchImport(input.batchImport);
    return {
        workingTitle,
        content,
        statementFormat,
        ...(programmingStatement ? { programmingStatement } : {}),
        difficulty,
        sourceMeta,
        knowledgeMapId: mindmap.mapId,
        selectedMindmapNodeIds: mindmap.nodeIds,
        ...(pendingTrainingPlacement ? { pendingTrainingPlacement } : {}),
        tags: [...new Set([...sourceTags, ...mindmap.tags])],
        ...(authorUid ? { authorUid } : {}),
        ...(batchImport ? { batchImport } : {}),
    };
}

/** Re-read every live catalog dependency immediately before administrator publication. */
export async function prepareManagedProblemPublication(
    domainId: string,
    pdoc: Pick<ProblemDoc, 'docId' | 'sourceMeta' | 'managedAuthoring' | 'knowledgeMapId'>,
    actor?: MindmapVisibilityActor | null,
): Promise<PreparedManagedProblemPublication> {
    const templates = await listManagedSourceTemplates(domainId);
    let sourceMeta: ManagedSourceMeta;
    let mindmap: Awaited<ReturnType<typeof materializeManagedMindmapTags>>;
    try {
        sourceMeta = normalizeManagedSourceMeta(pdoc.sourceMeta, templates);
        mindmap = await materializeManagedMindmapTags(pdoc.managedAuthoring?.selectedMindmapNodeIds, pdoc.knowledgeMapId, true, actor);
    } catch (error) {
        if (error instanceof ManagedProblemMetadataConflictError) throw error;
        const conflict = new ManagedProblemMetadataConflictError(localizedErrorText`来源或算法标签已失效`);
        Object.defineProperty(conflict, 'cause', { value: error, configurable: true });
        throw conflict;
    }
    let pendingTrainingPlacement: ManagedTrainingPlacement | undefined;
    try {
        pendingTrainingPlacement = await validateManagedTrainingPlacement(
            domainId,
            sourceMeta.template,
            pdoc.managedAuthoring?.pendingTrainingPlacement,
        );
    } catch (error) {
        if (error instanceof ManagedProblemMetadataConflictError) throw error;
        const conflict = new ManagedProblemMetadataConflictError(localizedErrorText`待挂训练字段已失效`);
        Object.defineProperty(conflict, 'cause', { value: error, configurable: true });
        throw conflict;
    }
    if (pendingTrainingPlacement) {
        const training = await document.coll.findOne(
            withProblemSetKind({
                domainId,
                docType: document.TYPE_TRAINING,
                docId: pendingTrainingPlacement.trainingId,
            }),
            { projection: { dag: 1 } },
        );
        const chapters = canonicalTrainingChapters(training?.dag);
        const chapter = chapters.find((candidate) => candidate._id === pendingTrainingPlacement.chapterId);
        if (!chapter) throw new ManagedProblemMetadataConflictError(localizedErrorText`待挂训练或章节已删除`);
        if (chapters.some((candidate) => candidate.pids.map(Number).includes(pdoc.docId))) {
            throw new ManagedProblemMetadataConflictError(localizedErrorText`题目已存在于待挂训练`);
        }
    }
    return {
        sourceMeta,
        knowledgeMapId: mindmap.mapId,
        selectedMindmapNodeIds: mindmap.nodeIds,
        ...(pendingTrainingPlacement ? { pendingTrainingPlacement } : {}),
        tags: [...new Set([...deriveManagedSourceTags(sourceMeta, templates), ...mindmap.tags])],
    };
}

export async function ensureManagedProblemAuthoringIndexes(): Promise<void> {
    try {
        await managedPidCountersColl.createIndex({ domainId: 1, namespace: 1 }, { name: 'problem_pid_counter_namespace_uq', unique: true });
        await document.coll.createIndex(MANAGED_PROBLEM_PID_INDEX.key, MANAGED_PROBLEM_PID_INDEX.options);
        await document.coll.createIndex(MANAGED_PROBLEM_BATCH_IMPORT_INDEX.key, MANAGED_PROBLEM_BATCH_IMPORT_INDEX.options);
        const indexes = await document.coll.listIndexes().toArray();
        const actual = indexes.find((index) => index.name === MANAGED_PROBLEM_PID_INDEX.options.name);
        if (
            !actual ||
            actual.unique !== true ||
            !isDeepStrictEqual(actual.key, MANAGED_PROBLEM_PID_INDEX.key) ||
            !isDeepStrictEqual(actual.partialFilterExpression, MANAGED_PROBLEM_PID_INDEX.options.partialFilterExpression)
        ) {
            throw new Error('Problem PID index is not the required partial unique index');
        }
        const batchImportIndex = indexes.find((index) => index.name === MANAGED_PROBLEM_BATCH_IMPORT_INDEX.options.name);
        if (
            !batchImportIndex ||
            batchImportIndex.unique !== true ||
            !isDeepStrictEqual(batchImportIndex.key, MANAGED_PROBLEM_BATCH_IMPORT_INDEX.key) ||
            !isDeepStrictEqual(batchImportIndex.partialFilterExpression, MANAGED_PROBLEM_BATCH_IMPORT_INDEX.options.partialFilterExpression)
        ) {
            throw new Error('Problem batch import identity index is not the required partial unique index');
        }
        logger.info(
            'Managed authoring indexes verified counter=%s problem=%s batchImport=%s',
            'problem_pid_counter_namespace_uq',
            MANAGED_PROBLEM_PID_INDEX.options.name,
            MANAGED_PROBLEM_BATCH_IMPORT_INDEX.options.name,
        );
    } catch (error) {
        logger.error('Managed authoring index verification failed error=%o', error);
        throw error;
    }
}
