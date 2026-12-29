import { parseProblemKind } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import {
    localizeError,
    localizedErrorText,
    PermissionError,
    ProblemStructureConflictError,
    ProblemWriteLockedError,
    ValidationError,
} from '../error';
import { resolveProblemKnowledgeNodeIds } from '../lib/problem-tag-canonical';
import {
    assertProblemHasPublishedPublicMindmapNode,
    canAutoShareProblemInContainer,
    hasProblemPublishedPublicMindmapNode,
    isProblemInSchoolBankDoc,
    isPublicMindmapNodeRequiredError,
    PUBLIC_MINDMAP_NODE_REQUIRED,
    PublicMindmapNodeRequiredError,
    readProblemSchoolBank,
    toPublicMindmapNodeRequiredEnvelope,
} from '../lib/teach-fields';
import { Logger } from '../logger';
import { PRIV } from './builtin';
import * as document from './document';
import type { ProblemDoc } from './problem';

export {
    assertProblemHasPublishedPublicMindmapNode,
    canAutoShareProblemInContainer,
    hasProblemPublishedPublicMindmapNode,
    isPublicMindmapNodeRequiredError,
    PUBLIC_MINDMAP_NODE_REQUIRED,
    PublicMindmapNodeRequiredError,
    toPublicMindmapNodeRequiredEnvelope,
};

const logger = new Logger('problem-school-bank');
const MAX_SCHOOL_BANK_BATCH = 500;
const PROBLEM_FIELDS = [
    'docId',
    'pid',
    'title',
    'owner',
    'hidden',
    'authoringMode',
    'problemKind',
    'codeEvaluationStatus',
    'archivedAt',
    'schoolBank',
    'tag',
    'knowledgeNodeIds',
    'managedAuthoring',
    'aclWriteClaim',
] as const;

const STRUCTURED_NON_PROGRAMMING_KINDS = new Set([
    'single',
    'multi',
    'true_false',
    'blank',
    'subjective',
    'program_fill',
    'function',
]);

interface SchoolBankActor {
    _id: number;
    hasPriv: (...priv: number[]) => boolean;
}

interface HydroMindmapSchoolBankBridge {
    hasPublishedPublicMindmapNode?: (knowledgeNodeIds: unknown) => Promise<boolean>;
    filterHasPublishedPublicMindmapNodes?: (
        entries: ReadonlyArray<{ id: string; knowledgeNodeIds?: ReadonlyArray<unknown> }>,
    ) => Promise<Set<string>>;
    listPublishedPublicNodeOptions?: (options?: {
        actor?: unknown;
        includeDraft?: boolean;
        onlyPublic?: boolean;
    }) => Promise<
        Array<{
            id: string;
            mapId: string;
            mapTitle: string;
            publicVisibility: 'public' | 'teachers_only' | 'draft';
            ownerUid: number | null;
            parentId: string | null;
            topic: string;
            label: string;
            tags: string[];
            inheritedTags: string[];
            depth: number;
            order: number;
        }>
    >;
    materializeKnowledgeMindmapTags?: (
        nodeIds: unknown,
        options?: {
            required?: boolean;
            requirePublished?: boolean;
            field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
            actor?: unknown;
        },
    ) => Promise<{
        nodeIds: ObjectId[];
        mapIds: ObjectId[];
        nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }>;
        tags: string[];
    }>;
}

export interface SchoolBankPublicNodeOption {
    id: string;
    mapId: string;
    mapTitle: string;
    publicVisibility: 'public' | 'teachers_only';
    ownerUid: number | null;
    parentId: string | null;
    title: string;
    topic: string;
    pathText: string;
    label: string;
    tags: string[];
    ownTags: string[];
    inheritedTags: string[];
    depth: number;
    order: number;
}

export interface SetProblemSchoolBankOptions {
    publicMindmapNodeIds?: unknown;
}

export interface SetProblemSchoolBankResult {
    changed: number[];
    unchanged: number[];
    knowledgeNodeIds?: string[];
    tag?: string[];
}

function getMindmapBridge(): HydroMindmapSchoolBankBridge {
    const hydro = globalThis as typeof globalThis & {
        Hydro?: { model?: { mindmap?: HydroMindmapSchoolBankBridge } };
    };
    const bridge = hydro.Hydro?.model?.mindmap;
    if (!bridge) {
        throw new TypeError('krypton-mindmap service is not registered');
    }
    return bridge;
}

export async function listPublishedPublicMindmapNodeOptionsForSchoolBank(actor: unknown): Promise<SchoolBankPublicNodeOption[]> {
    const bridge = getMindmapBridge();
    if (typeof bridge.listPublishedPublicNodeOptions !== 'function') {
        throw new TypeError('krypton-mindmap listPublishedPublicNodeOptions is not registered');
    }
    const rawOptions = await bridge.listPublishedPublicNodeOptions({ actor });
    const result: SchoolBankPublicNodeOption[] = [];
    for (const option of rawOptions) {
        if (option.depth === 0) continue;
        if (option.publicVisibility !== 'public' && option.publicVisibility !== 'teachers_only') continue;
        const ownTags = Array.isArray(option.tags) ? [...option.tags] : [];
        const inheritedTags = Array.isArray(option.inheritedTags) ? [...option.inheritedTags] : [...ownTags];
        result.push({
            id: option.id,
            mapId: option.mapId,
            mapTitle: option.mapTitle,
            publicVisibility: option.publicVisibility,
            ownerUid: option.ownerUid ?? null,
            parentId: option.parentId ?? null,
            title: option.topic,
            topic: option.topic,
            pathText: option.label,
            label: option.label,
            tags: inheritedTags.length ? [...inheritedTags] : [...ownTags],
            ownTags,
            inheritedTags,
            depth: option.depth,
            order: option.order,
        });
    }
    return result;
}

export function isProblemInSchoolBank(pdoc: Pick<ProblemDoc, 'schoolBank'>): boolean {
    return isProblemInSchoolBankDoc(pdoc);
}

/** Site administrators may toggle any problem directly. Owners may toggle only non-managed problems. */
export function canToggleProblemSchoolBank(
    actor: SchoolBankActor,
    pdoc: Pick<ProblemDoc, 'owner' | 'authoringMode'>,
): boolean {
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    return pdoc.owner === actor._id && pdoc.authoringMode !== 'managed';
}

function assertDomainId(domainId: string): void {
    if (typeof domainId !== 'string' || domainId.length === 0) throw new TypeError('problem_school_bank_domain_invalid');
}

function assertActor(actor: SchoolBankActor): void {
    if (!actor || typeof actor.hasPriv !== 'function' || !Number.isSafeInteger(actor._id) || actor._id <= 0) {
        throw new TypeError('problem_school_bank_actor_invalid');
    }
}

function uniquePositiveIds(docIds: readonly number[], invalid: () => never): number[] {
    if (!Array.isArray(docIds)) invalid();
    const seen = new Set<number>();
    const unique: number[] = [];
    for (const id of docIds) {
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) invalid();
        if (seen.has(id)) continue;
        seen.add(id);
        unique.push(id);
    }
    return unique;
}

function normalizePublicNodeIdStrings(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) {
        throw new ValidationError('publicMindmapNodeIds', null, localizedErrorText`公共导图节点列表格式无效`);
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
        const hex = item instanceof ObjectId ? item.toHexString() : typeof item === 'string' ? item.trim() : '';
        if (!hex || !ObjectId.isValid(hex)) {
            throw new ValidationError('publicMindmapNodeIds', null, localizedErrorText`公共导图节点 ID 无效`);
        }
        const canonical = new ObjectId(hex).toHexString();
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        out.push(canonical);
    }
    return out;
}

async function readProblems(domainId: string, docIds: number[]): Promise<ProblemDoc[]> {
    return document
        .getMulti(domainId, document.TYPE_PROBLEM, { docId: { $in: docIds } }, PROBLEM_FIELDS as unknown as (keyof ProblemDoc)[])
        .toArray();
}

function emitProblemEdited(updated: ProblemDoc, previous: { hidden?: boolean; actor?: number }): void {
    const bus = (require('../service/bus') as typeof import('../service/bus')).default;
    bus.emit('problem/edit', updated, undefined, previous);
}

async function recordSchoolBankMountOplog(entry: Record<string, unknown>): Promise<void> {
    const OplogModel = require('./oplog') as typeof import('./oplog');
    await OplogModel.add(entry as Parameters<typeof OplogModel.add>[0]);
}

function problemDisplayPid(doc: Pick<ProblemDoc, 'docId' | 'pid'>): string {
    return typeof doc.pid === 'string' && doc.pid.trim() ? doc.pid.trim() : `P${doc.docId}`;
}

function isDraftProblemForSchoolBank(
    doc: Pick<ProblemDoc, 'codeEvaluationStatus' | 'authoringMode' | 'managedAuthoring'>,
): boolean {
    return (
        doc.codeEvaluationStatus === 'draft' ||
        (doc.authoringMode === 'managed' && doc.managedAuthoring?.metadataStatus !== 'confirmed')
    );
}

function knowledgeNodeCasFilter(doc: ProblemDoc): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    if (doc.knowledgeNodeIds === undefined) {
        filter.knowledgeNodeIds = { $exists: false };
    } else {
        filter.knowledgeNodeIds = doc.knowledgeNodeIds;
    }
    if (doc.authoringMode === 'managed') {
        const selected = doc.managedAuthoring?.selectedMindmapNodeIds;
        if (selected === undefined) {
            filter['managedAuthoring.selectedMindmapNodeIds'] = { $exists: false };
        } else {
            filter['managedAuthoring.selectedMindmapNodeIds'] = selected;
        }
    }
    return filter;
}

const RECOVERABLE_LEGACY_NODE_REASONS = new Set([
    'node-not-selectable',
    'root-node-forbidden',
    'teacher-map-forbidden',
    'map-missing',
]);

function isRecoverableLegacyNodeError(error: unknown): boolean {
    if (!(error instanceof Error) || error.name !== 'MindmapConflictError') return false;
    const directReason = (error as { reason?: unknown }).reason;
    if (typeof directReason === 'string' && RECOVERABLE_LEGACY_NODE_REASONS.has(directReason)) return true;
    const params = (error as { params?: unknown[] }).params;
    const meta =
        Array.isArray(params) && params.length > 1 && params[1] && typeof params[1] === 'object'
            ? (params[1] as { reason?: unknown })
            : null;
    return typeof meta?.reason === 'string' && RECOVERABLE_LEGACY_NODE_REASONS.has(meta.reason);
}

async function resolveLegacyKnowledgeTagSet(
    bridge: HydroMindmapSchoolBankBridge,
    existingIds: readonly string[],
    domainId: string,
    docId: number,
): Promise<Set<string>> {
    const oldKnowledgeTagSet = new Set<string>();
    if (!existingIds.length || typeof bridge.materializeKnowledgeMindmapTags !== 'function') return oldKnowledgeTagSet;
    try {
        const oldMaterialized = await bridge.materializeKnowledgeMindmapTags(existingIds, {
            required: false,
            field: 'knowledgeNodeIds',
        });
        for (const tag of oldMaterialized.tags) oldKnowledgeTagSet.add(tag);
        return oldKnowledgeTagSet;
    } catch (error) {
        if (!isRecoverableLegacyNodeError(error)) throw error;
    }
    for (const nodeId of existingIds) {
        try {
            const single = await bridge.materializeKnowledgeMindmapTags([nodeId], {
                required: false,
                field: 'knowledgeNodeIds',
            });
            for (const tag of single.tags) oldKnowledgeTagSet.add(tag);
        } catch (singleError) {
            if (!isRecoverableLegacyNodeError(singleError)) throw singleError;
            logger.warn(
                'Problem school bank mount skipped unresolvable legacy knowledge node during tag cleanup domain=%s docId=%d nodeId=%s',
                domainId,
                docId,
                nodeId,
            );
        }
    }
    return oldKnowledgeTagSet;
}

async function filterDocIdsWithPublishedPublicNodes(
    entries: ReadonlyArray<{ id: string; knowledgeNodeIds: ReadonlyArray<unknown> }>,
): Promise<Set<string>> {
    const nonEmpty = entries.filter((entry) => entry.knowledgeNodeIds.length > 0);
    if (!nonEmpty.length) return new Set();
    const hydro = globalThis as typeof globalThis & {
        Hydro?: { model?: { mindmap?: HydroMindmapSchoolBankBridge } };
    };
    const batchChecker = hydro.Hydro?.model?.mindmap?.filterHasPublishedPublicMindmapNodes;
    if (typeof batchChecker === 'function') {
        return await batchChecker(nonEmpty);
    }
    const flags = await Promise.all(nonEmpty.map((entry) => hasProblemPublishedPublicMindmapNode(entry.knowledgeNodeIds)));
    const matched = new Set<string>();
    nonEmpty.forEach((entry, index) => {
        if (flags[index]) matched.add(entry.id);
    });
    return matched;
}

export async function setProblemSchoolBank(
    domainId: string,
    actor: SchoolBankActor,
    docIds: number[],
    shared: boolean,
    options: SetProblemSchoolBankOptions = {},
): Promise<SetProblemSchoolBankResult> {
    assertDomainId(domainId);
    assertActor(actor);
    if (typeof shared !== 'boolean') throw new ValidationError('shared', null, localizedErrorText`请选择共享或取消共享`);
    const unique = uniquePositiveIds(docIds, () => {
        throw new ValidationError('docIds', null, localizedErrorText`题目编号不正确`);
    });
    if (unique.length === 0) throw new ValidationError('docIds', null, localizedErrorText`请至少选择一道题`);
    if (unique.length > MAX_SCHOOL_BANK_BATCH) throw new ValidationError('docIds', null, localizedErrorText`一次最多处理 500 道题`);

    const requestedPublicNodeIds = normalizePublicNodeIdStrings(options.publicMindmapNodeIds);
    if (requestedPublicNodeIds && requestedPublicNodeIds.length > 0) {
        if (!shared) {
            throw new ValidationError('publicMindmapNodeIds', null, localizedErrorText`取消共享到学校题库时不能附带公共导图节点`);
        }
        if (unique.length !== 1) {
            throw new ValidationError('docIds', null, localizedErrorText`同时挂载公共导图节点并共享时仅支持单题操作`);
        }
    }

    const byId = new Map<number, ProblemDoc>();
    for (const doc of await readProblems(domainId, unique)) {
        if (!Number.isSafeInteger(doc.docId) || byId.has(doc.docId)) throw new TypeError('problem_school_bank_duplicate');
        byId.set(doc.docId, doc);
    }
    const absent = unique.filter((id) => {
        const doc = byId.get(id);
        return !doc || doc.archivedAt != null;
    });
    if (absent.length) {
        throw new ValidationError('docIds', null, localizedErrorText`题目不存在或已归档：${absent.join('、')}`);
    }

    const rows = unique.map((id) => {
        const doc = byId.get(id);
        if (!doc) throw new TypeError('problem_school_bank_missing');
        const schoolBank = readProblemSchoolBank(doc.schoolBank);
        return { id, doc, schoolBank, inBank: schoolBank !== null };
    });
    if (rows.some((row) => !canToggleProblemSchoolBank(actor, row.doc))) {
        throw localizeError(new PermissionError(), '你不能修改这些题目的学校题库共享。');
    }

    if (shared) {
        const draftRows = rows.filter((row) => isDraftProblemForSchoolBank(row.doc));
        if (draftRows.length) {
            const draftPids = draftRows.map((row) => problemDisplayPid(row.doc));
            logger.warn(
                'Problem school bank rejected draft problem domain=%s actor=%d pids=%o stage=gate result=denied',
                domainId,
                actor._id,
                draftPids,
            );
            throw new ValidationError(
                'docIds',
                null,
                localizedErrorText`草稿或未确认审核的托管题不能共享到学校题库：${draftPids.join('、')}`,
            );
        }
    }

    const changedRows = rows.filter((row) => row.inBank !== shared);
    const changed = changedRows.map((row) => row.id);
    const unchanged = rows.filter((row) => row.inBank === shared).map((row) => row.id);

    if (shared && requestedPublicNodeIds && requestedPublicNodeIds.length > 0) {
        const target = rows[0].doc;
        if ((target as { aclWriteClaim?: unknown }).aclWriteClaim != null) {
            logger.warn(
                'Problem school bank atomic mount rejected active write claim domain=%s actor=%d docId=%d stage=preflight result=locked',
                domainId,
                actor._id,
                target.docId,
            );
            throw new ProblemWriteLockedError();
        }
        const bridge = getMindmapBridge();
        if (typeof bridge.materializeKnowledgeMindmapTags !== 'function') {
            throw new TypeError('krypton-mindmap materializeKnowledgeMindmapTags is not registered');
        }
        // Validate newly requested nodes against actor visibility and published status
        // (strictly rejects teacher mindmap nodes, draft public mindmap nodes, and root nodes).
        const requestedMaterialized = await bridge.materializeKnowledgeMindmapTags(requestedPublicNodeIds, {
            required: true,
            requirePublished: true,
            field: 'knowledgeNodeIds',
            actor,
        });
        const existingIds = resolveProblemKnowledgeNodeIds(target, `problem ${domainId}/${target.docId}`);
        // Filter existing nodes down to currently valid, non-root nodes in published (`public`/`teachers_only`)
        // public mindmaps so draft/deleted/legacy-root nodes never leak unpublished tags into schoolBank
        // or deadlock subsequent saves that enforce `requirePublished: true`.
        const validPublishedExistingSet = existingIds.length
            ? await filterDocIdsWithPublishedPublicNodes(
                  existingIds.map((nodeId) => ({ id: nodeId, knowledgeNodeIds: [nodeId] })),
              )
            : new Set<string>();
        const keptExistingIds = existingIds.filter((nodeId) => validPublishedExistingSet.has(nodeId));
        const droppedExistingIds = existingIds.filter((nodeId) => !validPublishedExistingSet.has(nodeId));
        const mergedIds = [...new Set([...keptExistingIds, ...requestedMaterialized.nodeIds.map((id) => id.toHexString())])].sort();
        const mergedMaterialized = await bridge.materializeKnowledgeMindmapTags(mergedIds, {
            required: true,
            requirePublished: true,
            field: 'knowledgeNodeIds',
        });
        await assertProblemHasPublishedPublicMindmapNode(mergedMaterialized.nodeIds, {
            docId: target.docId,
            pid: problemDisplayPid(target),
        });

        const kind = target.problemKind === undefined ? 'programming' : parseProblemKind(target.problemKind);
        let nextTags: string[];
        if (STRUCTURED_NON_PROGRAMMING_KINDS.has(kind)) {
            nextTags = [...mergedMaterialized.tags];
        } else {
            const existingTags = Array.isArray(target.tag)
                ? target.tag.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
                : [];
            const oldKnowledgeTagSet = await resolveLegacyKnowledgeTagSet(bridge, existingIds, domainId, target.docId);
            const preservedNonKnowledgeTags = existingTags.filter((t) => !oldKnowledgeTagSet.has(t));
            nextTags = [...new Set([...preservedNonKnowledgeTags, ...mergedMaterialized.tags])];
        }

        const now = new Date();
        const schoolBankValue = rows[0].inBank && target.schoolBank ? target.schoolBank : { sharedBy: actor._id, sharedAt: now };
        const atomicSet: Record<string, unknown> = {
            knowledgeNodeIds: mergedMaterialized.nodeIds,
            tag: nextTags,
            schoolBank: schoolBankValue,
        };
        if (target.authoringMode === 'managed') {
            atomicSet['managedAuthoring.selectedMindmapNodeIds'] = mergedMaterialized.nodeIds;
        }
        const mountFilter: Record<string, unknown> = {
            domainId,
            docType: document.TYPE_PROBLEM,
            docId: target.docId,
            archivedAt: { $exists: false },
            aclWriteClaim: { $exists: false },
            codeEvaluationStatus: { $ne: 'draft' },
            ...(target.authoringMode === 'managed' ? { 'managedAuthoring.metadataStatus': 'confirmed' } : {}),
            ...knowledgeNodeCasFilter(target),
        };
        const updated = (await document.coll.findOneAndUpdate(
            mountFilter,
            {
                $set: atomicSet,
                $unset: { knowledgeMapId: '' },
            },
            { returnDocument: 'after' },
        )) as ProblemDoc | null;
        if (!updated) {
            logger.warn(
                'Problem school bank atomic mount CAS conflict domain=%s actor=%d docId=%d stage=set-with-mount result=conflict',
                domainId,
                actor._id,
                target.docId,
            );
            throw new ProblemStructureConflictError(target.docId);
        }
        const editPrevState: { hidden?: boolean; actor?: number } = {
            hidden: target.hidden,
            actor: actor._id,
        };
        emitProblemEdited(updated, editPrevState);
        await recordSchoolBankMountOplog({
            type: 'problem.school_bank.mount',
            domainId,
            operator: actor._id,
            problemId: target.docId,
            pid: problemDisplayPid(target),
            knowledgeNodeIds: mergedMaterialized.nodeIds.map((id) => id.toHexString()),
            addedPublicMindmapNodeIds: requestedMaterialized.nodeIds.map((id) => id.toHexString()),
            ...(droppedExistingIds.length ? { droppedLegacyMindmapNodeIds: droppedExistingIds } : {}),
            shared: true,
            changed: changed.length > 0,
            result: 'success',
            time: now,
        });
        logger.info(
            'Problem school bank atomic mount+share domain=%s actor=%d docId=%d nodes=%d changed=%d stage=set-with-mount result=ok',
            domainId,
            actor._id,
            target.docId,
            mergedMaterialized.nodeIds.length,
            changed.length,
        );
        return {
            changed,
            unchanged,
            knowledgeNodeIds: mergedMaterialized.nodeIds.map((id) => id.toHexString()),
            tag: nextTags,
        };
    }

    if (shared) {
        const entries = rows.map((row) => ({
            id: String(row.doc.docId),
            knowledgeNodeIds: resolveProblemKnowledgeNodeIds(row.doc, `problem ${domainId}/${row.doc.docId}`),
        }));
        const publishedDocIds = await filterDocIdsWithPublishedPublicNodes(entries);
        const missingDocIds: number[] = [];
        const missingPids: string[] = [];
        for (const row of rows) {
            if (!publishedDocIds.has(String(row.doc.docId))) {
                missingDocIds.push(row.doc.docId);
                missingPids.push(problemDisplayPid(row.doc));
            }
        }
        if (missingDocIds.length) {
            logger.warn(
                'Problem school bank rejected missing public node domain=%s actor=%d missing=%o stage=gate result=denied',
                domainId,
                actor._id,
                missingPids,
            );
            throw new PublicMindmapNodeRequiredError(
                localizedErrorText`题目 ${missingPids.join('、')} 尚未挂载已发布公共知识导图节点，无法共享到学校题库`,
                { missingPublicNodeDocIds: missingDocIds, missingPublicNodePids: missingPids },
            );
        }
    }

    if (changedRows.length) {
        const lockedRow = changedRows.find((row) => (row.doc as { aclWriteClaim?: unknown }).aclWriteClaim != null);
        if (lockedRow) {
            logger.warn(
                'Problem school bank rejected active write claim domain=%s actor=%d docId=%d shared=%s stage=preflight result=locked',
                domainId,
                actor._id,
                lockedRow.id,
                shared,
            );
            throw new ProblemWriteLockedError();
        }
        if (shared) {
            const now = new Date();
            const casClauses = changedRows.map((row) => ({
                docId: row.id,
                ...(row.doc.authoringMode === 'managed' ? { 'managedAuthoring.metadataStatus': 'confirmed' } : {}),
                ...knowledgeNodeCasFilter(row.doc),
            }));
            const filter: Record<string, unknown> = {
                domainId,
                docType: document.TYPE_PROBLEM,
                archivedAt: { $exists: false },
                aclWriteClaim: { $exists: false },
                codeEvaluationStatus: { $ne: 'draft' },
                'schoolBank.sharedAt': { $exists: false },
                ...(casClauses.length === 1 ? casClauses[0] : { $or: casClauses }),
            };
            const res = await document.coll.updateMany(filter, {
                $set: { schoolBank: { sharedBy: actor._id, sharedAt: now } },
            });
            if (res.matchedCount !== changedRows.length) {
                if (res.matchedCount > 0) {
                    await document.coll.updateMany(
                        {
                            domainId,
                            docType: document.TYPE_PROBLEM,
                            docId: { $in: changed },
                            'schoolBank.sharedBy': actor._id,
                            'schoolBank.sharedAt': now,
                        },
                        { $unset: { schoolBank: '' } },
                    );
                }
                logger.warn(
                    'Problem school bank CAS conflict domain=%s actor=%d shared=true expected=%d matched=%d stage=set result=conflict',
                    domainId,
                    actor._id,
                    changedRows.length,
                    res.matchedCount,
                );
                throw new ProblemStructureConflictError(changed[0]);
            }
        } else {
            const unsharePlan = changedRows.map((row) => {
                const previous = row.schoolBank;
                if (!previous) throw new TypeError('problem_school_bank_invalid');
                return { row, previous };
            });
            const unsetRows: Array<{
                row: (typeof changedRows)[number];
                previous: { sharedBy: number; sharedAt: Date };
            }> = [];
            const rollbackUnsetRows = async (
                reason: 'conflict' | 'error',
                triggerDocId: number,
            ): Promise<number> => {
                let restoredCount = 0;
                const skippedDocIds: number[] = [];
                const restoreFailures: Array<{ docId: number; error: unknown }> = [];
                for (const { row, previous } of unsetRows) {
                    try {
                        const restoreRes = await document.coll.updateOne(
                            {
                                domainId,
                                docType: document.TYPE_PROBLEM,
                                docId: row.id,
                                archivedAt: { $exists: false },
                                aclWriteClaim: { $exists: false },
                                'schoolBank.sharedAt': { $exists: false },
                                ...knowledgeNodeCasFilter(row.doc),
                            },
                            { $set: { schoolBank: previous } },
                        );
                        if (restoreRes.matchedCount === 1) {
                            restoredCount += 1;
                        } else {
                            skippedDocIds.push(row.id);
                        }
                    } catch (restoreError) {
                        restoreFailures.push({ docId: row.id, error: restoreError });
                    }
                }
                if (restoreFailures.length) {
                    logger.error(
                        'Problem school bank CAS rollback failed domain=%s actor=%d shared=false reason=%s triggerDocId=%d expected=%d unset=%d restored=%d skipped=%o failures=%o',
                        domainId,
                        actor._id,
                        reason,
                        triggerDocId,
                        unsharePlan.length,
                        unsetRows.length,
                        restoredCount,
                        skippedDocIds,
                        restoreFailures,
                    );
                } else if (skippedDocIds.length) {
                    logger.warn(
                        'Problem school bank CAS rollback skipped mutated rows domain=%s actor=%d shared=false reason=%s triggerDocId=%d expected=%d unset=%d restored=%d skipped=%o',
                        domainId,
                        actor._id,
                        reason,
                        triggerDocId,
                        unsharePlan.length,
                        unsetRows.length,
                        restoredCount,
                        skippedDocIds,
                    );
                }
                return restoredCount;
            };

            let conflictDocId: number | null = null;
            for (const entry of unsharePlan) {
                let res: { matchedCount: number };
                try {
                    res = await document.coll.updateOne(
                        {
                            domainId,
                            docType: document.TYPE_PROBLEM,
                            docId: entry.row.id,
                            archivedAt: { $exists: false },
                            aclWriteClaim: { $exists: false },
                            'schoolBank.sharedAt': entry.previous.sharedAt,
                            'schoolBank.sharedBy': entry.previous.sharedBy,
                        },
                        { $unset: { schoolBank: '' } },
                    );
                } catch (writeError) {
                    if (unsetRows.length) {
                        await rollbackUnsetRows('error', entry.row.id);
                    }
                    throw writeError;
                }
                if (res.matchedCount !== 1) {
                    conflictDocId = entry.row.id;
                    break;
                }
                unsetRows.push(entry);
            }
            if (conflictDocId !== null) {
                const restoredCount = unsetRows.length
                    ? await rollbackUnsetRows('conflict', conflictDocId)
                    : 0;
                logger.warn(
                    'Problem school bank CAS conflict domain=%s actor=%d shared=false conflictDocId=%d expected=%d unset=%d restored=%d stage=set result=conflict',
                    domainId,
                    actor._id,
                    conflictDocId,
                    unsharePlan.length,
                    unsetRows.length,
                    restoredCount,
                );
                throw new ProblemStructureConflictError(conflictDocId);
            }
        }
    }
    logger.info(
        'Problem school bank updated domain=%s actor=%d shared=%s changed=%d stage=set result=ok',
        domainId,
        actor._id,
        shared,
        changed.length,
    );
    return { changed, unchanged };
}

/** Read the stored school-bank record for a single problem in this domain. */
export async function getProblemSchoolBank(domainId: string, docId: number): Promise<{ sharedBy: number; sharedAt: Date } | null> {
    assertDomainId(domainId);
    if (typeof docId !== 'number' || !Number.isSafeInteger(docId) || docId <= 0) {
        throw new TypeError('problem_school_bank_doc_id_invalid');
    }
    const [doc] = await readProblems(domainId, [docId]);
    if (!doc) return null;
    return readProblemSchoolBank(doc.schoolBank);
}

/** Doc ids from `docIds` whose stored school-bank field is present in this domain. */
export async function listSchoolBankDocIds(domainId: string, docIds: number[]): Promise<number[]> {
    assertDomainId(domainId);
    const unique = uniquePositiveIds(docIds, () => {
        throw new TypeError('problem_school_bank_doc_ids_invalid');
    });
    if (!unique.length) return [];
    const shared = new Set<number>();
    for (const doc of await readProblems(domainId, unique)) {
        if (readProblemSchoolBank(doc.schoolBank)) shared.add(doc.docId);
    }
    return unique.filter((id) => shared.has(id));
}
