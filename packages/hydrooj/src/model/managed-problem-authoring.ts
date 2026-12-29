import { isPlainObject } from '@hydrooj/common/object-guards';
import { PRIV } from '@hydrooj/common/permission';
import { getManagedSourceTemplate, listManagedSourceTemplates } from './problem-source-template';
import { ObjectId } from 'mongodb';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ManagedProblemMetadataConflictError, ValidationError } from '../error';
import type { ProblemDoc, TrainingNode } from '../interface';
import { sha256 } from '../lib/problem-batch-import';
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
    isCanonicalManagedSourceTag,
    isManagedAnnualSourceTag,
    managedFixedSourceTags,
    normalizeManagedSourceMeta,
    type ManagedSourceMeta,
    type ManagedSourceTemplate,
} from './managed-problem-source';
import { assertProblemHasPublishedPublicMindmapNode } from '../lib/teach-fields';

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
    knowledgeMapId?: ObjectId;
    knowledgeMapIds?: ObjectId[];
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
    knowledgeMapId?: ObjectId;
    selectedMindmapNodeIds: ObjectId[];
    pendingTrainingPlacement?: ManagedTrainingPlacement;
    tags: string[];
    authorUid?: number;
    batchImport?: ManagedProblemBatchImportIdentity;
}

export interface PreparedManagedProblemPublication {
    sourceMeta: ManagedSourceMeta;
    knowledgeMapId?: ObjectId;
    selectedMindmapNodeIds: ObjectId[];
    pendingTrainingPlacement?: ManagedTrainingPlacement;
    tags: string[];
}

export interface MindmapVisibilityActor {
    _id: number;
    hasPriv: (...privs: number[]) => boolean;
}

export interface MindmapPathVersion {
    id: string;
    mapId?: string;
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

interface PublicMindmapRecord {
    _id: ObjectId;
    kind?: 'public' | 'teacher';
    title: string;
    rootNodeId: ObjectId;
    publicVisibility?: 'draft' | 'teachers_only' | 'public';
    visibility?: 'hidden' | 'public';
    order?: number;
    updatedAt?: Date;
}

interface PublishedPublicNodeOptionRecord {
    id: string;
    mapId: string;
    mapTitle: string;
    publicVisibility: 'draft' | 'teachers_only' | 'public';
    ownerUid: number | null;
    parentId: string | null;
    topic: string;
    label: string;
    tags: string[];
    inheritedTags: string[];
    depth: number;
    order: number;
}

interface HydroMindmapMaterializeV3Result {
    nodeIds: ObjectId[];
    mapIds: ObjectId[];
    nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }>;
    tags: string[];
    pathVersion?: MindmapPathVersion[];
}

interface HydroMindmapServiceV3 {
    listPublicMindmaps?: (options?: {
        actor?: MindmapVisibilityActor | null;
        visibilities?: Array<'draft' | 'teachers_only' | 'public'>;
        ownerUid?: number | null;
        internalUnfiltered?: boolean;
    }) => Promise<PublicMindmapRecord[]>;
    listPublishedPublicNodeOptions?: (options?: {
        actor?: MindmapVisibilityActor | null;
        includeDraft?: boolean;
        onlyPublic?: boolean;
    }) => Promise<PublishedPublicNodeOptionRecord[]>;
    materializeKnowledgeMindmapTags?: (
        nodeIds: unknown,
        options?: {
            required?: boolean;
            requirePublished?: boolean;
            requireOwnTags?: boolean;
            field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
            includePathVersion?: boolean;
            actor?: MindmapVisibilityActor | null;
            filterUnauthorized?: boolean;
        },
    ) => Promise<HydroMindmapMaterializeV3Result>;
    hasPublishedPublicMindmapNode?: (knowledgeNodeIds: unknown) => Promise<boolean>;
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
}

const normalizationBatchStorage = new AsyncLocalStorage<ProgrammingTagNormalizationBatchState>();

/**
 * Reuse one validated source-template catalog across a batch of tag
 * normalizations within a single request (e.g. POST /api/tagger/apply),
 * re-checking live stamps on every call so mid-batch mutations immediately invalidate.
 */
export function withProgrammingTagNormalizationBatch<T>(domainId: string, fn: () => Promise<T>): Promise<T> {
    return normalizationBatchStorage.run({ domainId }, fn);
}

function getHydroMindmapService(): HydroMindmapServiceV3 | undefined {
    const hydro = globalThis as typeof globalThis & {
        Hydro?: { model?: { mindmap?: HydroMindmapServiceV3 } };
    };
    return hydro.Hydro?.model?.mindmap;
}

function requireMindmapService(): HydroMindmapServiceV3 {
    const service = getHydroMindmapService();
    if (!service) throw new TypeError('krypton-mindmap service is not registered');
    return service;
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
} {
    const optionKeys = ['includeHidden', 'mapId', 'actor', 'includePrivate', 'includeDraft'];
    if (!isPlainObject(mapIdInput) || !optionKeys.some((key) => Object.hasOwn(mapIdInput, key))) {
        return {
            mapId: mapIdInput,
            includeHiddenMaps,
            includeHiddenCourses: true,
            actor: null,
        };
    }
    const flag = mapIdInput.includeHidden;
    if (flag !== undefined && typeof flag !== 'boolean') throw new TypeError('includeHidden must be a boolean');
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
        includeHiddenMaps: includeHiddenMaps || mapIdInput.includeDraft === true,
        includeHiddenCourses: flag !== false,
        actor,
    };
}

export interface PartitionedKnowledgeNodes {
    visibleNodeIds: string[];
    preservedPrivateNodeIds: string[];
}

/**
 * In v3, `ProblemDoc.knowledgeNodeIds` exclusively stores public mindmap nodes
 * (never teacher private mindmap nodes). Retained as a compatibility projection.
 */
export async function partitionKnowledgeNodeIdsForActor(
    _knowledgeMapId: unknown,
    nodeIdsInput: unknown,
    _actor: MindmapVisibilityActor | null | undefined,
): Promise<PartitionedKnowledgeNodes> {
    const nodeIds = normalizeNodeIds(nodeIdsInput ?? [], false, 'knowledgeNodeIds');
    return { visibleNodeIds: nodeIds, preservedPrivateNodeIds: [] };
}

export async function listKnowledgeMapsForProblemSelection(includeHidden = false): Promise<KnowledgeMapOption[]> {
    const service = requireMindmapService();
    if (typeof service.listPublicMindmaps !== 'function') {
        throw new TypeError('krypton-mindmap listPublicMindmaps is not registered');
    }
    let maps: PublicMindmapRecord[];
    try {
        maps = await service.listPublicMindmaps({
            visibilities: includeHidden ? ['public', 'teachers_only', 'draft'] : ['public', 'teachers_only'],
            internalUnfiltered: true,
        });
    } catch (error) {
        rethrowKnowledgeMaterializeError(error);
    }
    return maps.map((map) => ({
        id: map._id.toHexString(),
        title: map.title,
        visibility: map.publicVisibility === 'public' ? 'public' : 'hidden',
    }));
}

export async function listKnowledgeMindmapOptions(mapIdInput?: unknown, includeHidden = false): Promise<KnowledgeMindmapOption[]> {
    const request = knowledgeMindmapListRequest(mapIdInput, includeHidden);
    const requestedMapId = normalizeMapId(request.mapId);
    const service = requireMindmapService();
    if (typeof service.listPublishedPublicNodeOptions !== 'function') {
        throw new TypeError('krypton-mindmap listPublishedPublicNodeOptions is not registered');
    }
    const canSeeDraft =
        request.includeHiddenMaps &&
        Boolean(
            request.actor &&
                (request.actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || request.actor.hasPriv(PRIV.PRIV_MANAGE_PUBLIC_MINDMAP)),
        );
    let rawOptions: PublishedPublicNodeOptionRecord[];
    try {
        rawOptions = await service.listPublishedPublicNodeOptions({
            actor: request.actor,
            onlyPublic: !request.includeHiddenCourses,
            includeDraft: canSeeDraft,
        });
    } catch (error) {
        rethrowKnowledgeMaterializeError(error);
    }
    const requestedMapHex = requestedMapId?.toHexString();
    const options: KnowledgeMindmapOption[] = [];
    for (const option of rawOptions) {
        if (option.depth === 0) continue;
        if (requestedMapHex && option.mapId !== requestedMapHex) continue;
        options.push({
            id: option.id,
            mapId: option.mapId,
            mapTitle: option.mapTitle,
            label: option.label,
            tags: [...new Set((option.tags || []).map((tag) => tag.trim()).filter(Boolean))],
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

/** Re-read live public mindmaps and build the exact atomic replacement shown in the confirmation dialog. */
export async function previewProgrammingTagNormalization(input: {
    domainId: string;
    docId: number;
    problemKind?: unknown;
    structureRevision?: number;
    currentTags: unknown;
    currentKnowledgeMapId?: unknown;
    currentKnowledgeNodeIds: unknown;
    targetKnowledgeMapId?: unknown;
    selectedNodeIds: unknown;
    actor?: MindmapVisibilityActor | null;
    allowEmpty?: boolean;
    requirePublished?: boolean;
}): Promise<ProgrammingTagNormalizationPreview> {
    const currentTags = requireStoredProblemTags(input.currentTags);
    const currentKnowledgeNodeIds = normalizeNodeIds(input.currentKnowledgeNodeIds ?? [], false, 'knowledgeNodeIds');
    if (input.structureRevision !== undefined && (!Number.isSafeInteger(input.structureRevision) || input.structureRevision < 1)) {
        throw new TypeError('programming problem structureRevision must be a positive integer');
    }
    const store = normalizationBatchStorage.getStore();
    const activeBatch = store && store.domainId === input.domainId ? store : undefined;
    const templates = await batchSourceTemplates(input.domainId, activeBatch);

    const knowledge = await materializeKnowledgeMindmapState(input.selectedNodeIds, {
        required: input.allowEmpty !== true,
        requirePublished: input.requirePublished === true,
        field: 'knowledgeNodeIds',
        includePathVersion: true,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
    });

    if (input.requirePublished === true) {
        await assertProblemHasPublishedPublicMindmapNode(knowledge.nodeIds, { docId: input.docId });
    }

    const currentMapId = normalizeMapId(input.currentKnowledgeMapId);
    const targetMapId = normalizeMapId(input.targetKnowledgeMapId);
    if (currentMapId && targetMapId && knowledge.mapIds.length === 1 && knowledge.mapIds[0].equals(targetMapId)) {
        const legacyPreview = computeProgrammingTagNormalizationPreview({
            domainId: input.domainId,
            docId: input.docId,
            problemKind: input.problemKind,
            structureRevision: input.structureRevision ?? null,
            currentTags,
            currentKnowledgeMapId: currentMapId,
            currentKnowledgeNodeIds,
            targetKnowledgeMapId: targetMapId,
            knowledgeMapTitle: knowledge.mapTitle,
            selectedNodeIds: knowledge.nodeIds,
            knowledgeTags: knowledge.tags,
            mindmapPathVersion: knowledge.pathVersion,
            sourceTemplates: templates,
        });
        return {
            ...legacyPreview,
            knowledgeMapIds: knowledge.mapIds,
        };
    }

    const sourceTags =
        input.problemKind === undefined || input.problemKind === 'programming'
            ? currentTags.filter((tag) => isCanonicalManagedSourceTag(tag, templates))
            : [];
    const nextTags = [...new Set([...sourceTags, ...knowledge.tags])];
    const currentSet = new Set(currentTags);
    const nextSet = new Set(nextTags);
    const retainedTags = currentTags.filter((tag) => nextSet.has(tag));
    const addedTags = nextTags.filter((tag) => !currentSet.has(tag));
    const removedTags = currentTags.filter((tag) => !nextSet.has(tag));
    const mindmapPathVersion = knowledge.pathVersion.map(({ id, mapId, parentId, topic, updatedAt }) => ({
        id,
        ...(mapId ? { mapId } : {}),
        parentId,
        topic,
        updatedAt,
    }));
    const selectedNodeIdStrings = knowledge.nodeIds.map((id) => id.toHexString());
    const targetKnowledgeMapIds = knowledge.mapIds.map((id) => id.toHexString());
    const fingerprint = sha256(
        JSON.stringify({
            domainId: input.domainId,
            docId: input.docId,
            problemKind: input.problemKind ?? 'programming',
            structureRevision: input.structureRevision ?? null,
            currentTags,
            currentKnowledgeNodeIds,
            targetKnowledgeMapIds,
            selectedNodeIds: selectedNodeIdStrings,
            nextTags,
            mindmapPathVersion,
        }),
    );
    return {
        ...(knowledge.mapId ? { knowledgeMapId: knowledge.mapId } : {}),
        knowledgeMapIds: knowledge.mapIds,
        knowledgeMapTitle: knowledge.mapTitle,
        sourceTags,
        selectedNodeIds: knowledge.nodeIds,
        nextTags,
        retainedTags,
        addedTags,
        removedTags,
        fingerprint,
        mindmapPathVersion,
    };
}

/**
 * Shared P2.14 canonical tag directory.
 *
 * Strictly reads ONLY `kind: 'public', publicVisibility: 'public'` mindmaps
 * for algorithm tags (used by `krypton-tasks` `tag_ac_count` and problem search).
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
            paths.add(option.label);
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

/** Re-read live public mindmaps and materialize every tagged ancestor across multiple public maps. */
async function materializeKnowledgeMindmapState(
    nodeIdsInput: unknown,
    options: {
        required?: boolean;
        requirePublished?: boolean;
        requireOwnTags?: boolean;
        requireMap?: boolean;
        allowSolePublicMap?: boolean;
        requirePublicMap?: boolean;
        knowledgeMapId?: unknown;
        field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
        includePathVersion?: boolean;
        actor?: MindmapVisibilityActor | null;
        filterUnauthorized?: boolean;
        filterUnauthorizedPrivate?: boolean;
    } = {},
): Promise<{
    mapId?: ObjectId;
    mapIds: ObjectId[];
    mapTitle: string;
    nodeIds: ObjectId[];
    nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }>;
    tags: string[];
    pathVersion: MindmapPathVersion[];
}> {
    const field = options.field || 'knowledgeNodeIds';
    const nodeIds = normalizeNodeIds(nodeIdsInput, options.required === true, field);
    if (!nodeIds.length) {
        return {
            mapIds: [],
            mapTitle: '',
            nodeIds: [],
            nodePaths: [],
            tags: [],
            pathVersion: [],
        };
    }
    const service = requireMindmapService();
    if (typeof service.materializeKnowledgeMindmapTags !== 'function') {
        throw new TypeError('krypton-mindmap materializeKnowledgeMindmapTags is not registered');
    }
    try {
        const result = await service.materializeKnowledgeMindmapTags(nodeIds, {
            required: options.required === true,
            requirePublished: options.requirePublished === true,
            requireOwnTags: options.requireOwnTags === true,
            field,
            includePathVersion: options.includePathVersion === true,
            ...(options.actor !== undefined ? { actor: options.actor } : {}),
            ...(options.filterUnauthorized || options.filterUnauthorizedPrivate ? { filterUnauthorized: true } : {}),
        });
        const mapIds = Array.isArray(result.mapIds) ? result.mapIds : [];
        const mapTitle = result.nodePaths[0]?.mapTitle || '';
        return {
            ...(mapIds[0] ? { mapId: mapIds[0] } : {}),
            mapIds,
            mapTitle,
            nodeIds: result.nodeIds,
            nodePaths: result.nodePaths,
            tags: result.tags,
            pathVersion: result.pathVersion ?? [],
        };
    } catch (error) {
        rethrowKnowledgeMaterializeError(error);
    }
}

export async function materializeKnowledgeMindmapTags(
    nodeIdsInput: unknown,
    options: {
        required?: boolean;
        requirePublished?: boolean;
        requireOwnTags?: boolean;
        requireMap?: boolean;
        allowSolePublicMap?: boolean;
        requirePublicMap?: boolean;
        knowledgeMapId?: unknown;
        field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
        actor?: MindmapVisibilityActor | null;
        filterUnauthorized?: boolean;
        filterUnauthorizedPrivate?: boolean;
        preserveUnauthorizedPrivateFrom?: unknown;
    } = {},
): Promise<{
    mapId?: ObjectId;
    mapIds: ObjectId[];
    mapTitle: string;
    nodeIds: ObjectId[];
    nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }>;
    tags: string[];
}> {
    const { mapId, mapIds, mapTitle, nodeIds, nodePaths, tags } = await materializeKnowledgeMindmapState(nodeIdsInput, options);
    return { ...(mapId ? { mapId } : {}), mapIds, mapTitle, nodeIds, nodePaths, tags };
}

export function materializeManagedMindmapTags(
    nodeIdsInput: unknown,
    _knowledgeMapId?: unknown,
    required = true,
    actor?: MindmapVisibilityActor | null,
    options: { requirePublished?: boolean } = {},
): Promise<{
    mapId?: ObjectId;
    mapIds: ObjectId[];
    mapTitle: string;
    nodeIds: ObjectId[];
    nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }>;
    tags: string[];
}> {
    return materializeKnowledgeMindmapTags(nodeIdsInput, {
        required,
        requirePublished: options.requirePublished === true,
        field: 'mindmapNodeIds',
        ...(actor !== undefined ? { actor } : {}),
    });
}

/** Re-read live public mindmap nodes before any managed draft patch reaches Mongo. */
export async function canonicalizeManagedDraftMindmapPatch(
    current: Pick<ProblemDoc, 'authoringMode' | 'managedAuthoring' | 'knowledgeMapId'>,
    $set: Partial<ProblemDoc>,
    actor?: MindmapVisibilityActor | null,
): Promise<string[] | null> {
    if (current.authoringMode !== 'managed' || !Object.hasOwn($set, 'managedAuthoring')) return null;
    if (current.managedAuthoring?.metadataStatus !== 'draft' || $set.managedAuthoring?.metadataStatus !== 'draft') {
        throw new ValidationError('knowledgeNodeIds', null, localizedErrorText`只有托管草稿可以提交知识节点建议`);
    }
    const submittedIds = $set.managedAuthoring.selectedMindmapNodeIds ?? [];
    const materialized = await materializeKnowledgeMindmapTags(submittedIds, {
        required: false,
        field: 'knowledgeNodeIds',
        ...(actor !== undefined ? { actor } : {}),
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
    const mindmap = await materializeManagedMindmapTags(input.mindmapNodeIds, undefined, false, input.actor);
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
        ...(mindmap.mapId ? { knowledgeMapId: mindmap.mapId } : {}),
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
    options: { requirePublished?: boolean } = {},
): Promise<PreparedManagedProblemPublication> {
    const templates = await listManagedSourceTemplates(domainId);
    let sourceMeta: ManagedSourceMeta;
    let mindmap: Awaited<ReturnType<typeof materializeManagedMindmapTags>>;
    try {
        sourceMeta = normalizeManagedSourceMeta(pdoc.sourceMeta, templates);
        mindmap = await materializeManagedMindmapTags(pdoc.managedAuthoring?.selectedMindmapNodeIds, undefined, true, actor, {
            requirePublished: options.requirePublished !== false,
        });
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
        ...(mindmap.mapId ? { knowledgeMapId: mindmap.mapId } : {}),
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
