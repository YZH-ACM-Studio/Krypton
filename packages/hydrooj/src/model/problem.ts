import { getManagedSourceTemplate, listManagedSourceTemplates } from './problem-source-template';
import child from 'child_process';
import { createHash } from 'crypto';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { Entry, ZipReader } from '@zip.js/zip.js';
import fs from 'fs-extra';
import yaml from 'js-yaml';
import { cloneDeep, isEqual, keyBy, pick } from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import { effectiveProblemKind, isPlainObject, isPureVerifierPermit, parseProblemKind, ProblemConfigFile, type ProblemKind } from '@hydrooj/common';
import { extractZip, Logger, size } from '@hydrooj/utils/lib/utils';
import { Context } from '../context';
import {
    localizeError,
    localizeErrorParameter,
    localizedErrorText,
    FileUploadError,
    ForbiddenError,
    ManagedProblemMetadataConflictError,
    NotFoundError,
    PermissionError,
    PrivilegeError,
    ProblemIsReferencedError,
    ProblemContributionConflictError,
    ProblemDataActiveContainerError,
    ProblemNotFoundError,
    ProblemStructureConflictError,
    ProblemTagConflictError,
    UserFacingError,
    ValidationError,
} from '../error';
import type { Document, ProblemDataWriteConfirmation, ProblemDataWriteOperation, ProblemDict, ProblemStatusDoc, User } from '../interface';
import { antiAiMarkerClientView, assertStoredAntiAiMarkers, canonicalAntiAiMarkers, statementSourcesForAntiAiMarkers } from '../lib/anti-ai-marker';
import { cloneStatement, copyProblemStorageFiles } from '../lib/problem-clone';
import { hasAbsolutePaperLink, paperFileOrigins } from '../lib/teach-paper-statement';
import { isProblemConfigFilename, parseProblemConfigObject } from '../lib/problem-config';
import {
    assertLegacyProgrammingStatementFingerprint,
    assertProgrammingStatementComplete,
    assertProgrammingStatementProjection,
    compileProgrammingStatement,
    deriveProgrammingStatementContent,
    normalizeProgrammingStatement,
    programmingStatementFormError,
    ProgrammingStatementValidationError,
} from '../lib/programming-statement';
import {
    nextProblemReactionInc,
    parseStoredProblemReactionChoice,
    parseStoredProblemReactions,
    parseProblemReactionInput,
    problemReactionDecrementFilter,
    problemReactionStatusFilter,
    type ProblemReaction,
    type ProblemReactionCounts,
} from '../lib/problem-reaction';
import { resolveProblemKnowledgeNodeIds } from '../lib/problem-tag-canonical';
import {
    applyImportedValidator,
    assertDistinctFileTargets,
    assertProblemFileRename,
    testdataConfigName,
    testdataUploadName,
} from '../lib/problem-testdata-files';
import { normalizeProblemTestdataUpload, readProblemTestdataConfig } from '../lib/problem-testdata-upload';
import { problemWritePreflightFailure } from '../lib/problem-write-preflight';
import { syncUnstartedSetRawMaxForProblem } from '../lib/set-points-sync';
import { parseConfig } from '../lib/testdataConfig';
import bus, { parallelAllSettled } from '../service/bus';
import db from '../service/db';
import { ArrayKeys, MaybeArray, NumberKeys, Projection } from '../typeutils';
import { buildProjection } from '../utils';
import { PERM, PRIV, STATUS } from './builtin';
import {
    assertCodeEvaluationFileMutation,
    assertCodeEvaluationLifecyclePatch,
    assertCodeEvaluationMappingsExist,
    assertCodeEvaluationStatusInvariant,
    assertProblemReadyForUse as assertCodeEvaluationProblemReady,
    type CodeEvaluationFileMutation,
    isCodeEvaluationProblem,
    normalizeCodeEvaluationCases,
    normalizeCodeEvaluationCreationStatus,
    normalizeCodeEvaluationDraftConfig,
} from './code-evaluation-lifecycle';
import * as document from './document';
import DomainModel from './domain';
import * as OplogModel from './oplog';
import {
    acquireProblemWriteClaim,
    assertProblemAclDomain as assertProblemAclDomainAccess,
    assertProblemBankSelection as assertProblemBankSelectionAccess,
    buildProblemBankScope as buildProblemBankScopeAccess,
    canArchiveProblem as canArchiveProblemAccess,
    canAuthorProblem as canAuthorProblemAccess,
    canAssignManagedAuthor as canAssignManagedAuthorAccess,
    canBrowseProblemBank as canBrowseProblemBankAccess,
    canCreateAllProblemKinds as canCreateAllProblemKindsAccess,
    canCreateManagedProgrammingDraft as canCreateManagedProgrammingDraftAccess,
    canCloneProblem as canCloneProblemAccess,
    canDeleteProblem as canDeleteProblemAccess,
    canEditManagedFormalTitle as canEditManagedFormalTitleAccess,
    canEditProblemContent as canEditProblemContentAccess,
    canEditProblemData as canEditProblemDataAccess,
    canEditProblemMetadata as canEditProblemMetadataAccess,
    canEditProblemReferenceSolution as canEditProblemReferenceSolutionAccess,
    canEditProblemTags as canEditProblemTagsAccess,
    canManageProblemCollaborators as canManageProblemCollaboratorsAccess,
    canManageProblemContributions as canManageProblemContributionsAccess,
    canManageProblemMaintainers as canManageProblemMaintainersAccess,
    canMaintainProblem as canMaintainProblemAccess,
    canOpenProblemWorkspace as canOpenProblemWorkspaceAccess,
    canPublishProblem as canPublishProblemAccess,
    canRunProblemSelfCheck as canRunProblemSelfCheckAccess,
    canSubmitProblem as canSubmitProblemAccess,
    canViewProblemData as canViewProblemDataAccess,
    canViewProblemSelfCheck as canViewProblemSelfCheckAccess,
    canImportProblems as canImportProblemsAccess,
    canUseProblemWriteCapability,
    canViewProblem,
    canViewStrippedSchoolBankProblem,
    grantProblemSchoolBankView,
    openProblemSchoolBankViewScope,
    clearProblemWriteClaim,
    commitProblemWriteClaimUpdate,
    isProblemBankAdmin as isProblemBankAdminAccess,
    loadManagedContainerPids as loadManagedContainerPidsAccess,
    markProblemWriteClaimError,
    normalizeProblemFileListSnapshot,
    problemDataSnapshotFilter,
    type ProblemFileListSnapshot,
    type ProblemTestdataMutation,
    problemWriteCapabilityAllows,
    problemWriteClaimAllowsTestdataMutation,
    PROBLEM_ACL_INTERNAL_FIELDS,
    PROBLEM_SELF_CHECK_PRIVATE_FIELDS,
    type ProblemAclUser,
    type ProblemWriteCapability,
    type ProblemWriteClaim,
    readStableMaintainableProblem,
    readStableProblemWithCapability,
    readStableSelfCheckProblem,
    readStableViewableProblem,
    readStableViewableProblems,
    readStableViewDataProblem,
    refreshProblemAcl as refreshProblemAclAccess,
} from './problem-access';
import { withPidNamespaceBoundary, ensurePidNamespaceIndexes, reservePidForNamespace, withLivePidNamespaceGrant } from './problem-pid-namespace';
import { deriveManagedSourceTags, legacyImportSourceMeta, type ManagedSourceMeta } from './managed-problem-source';
import {
    assertStructureRevision,
    assertProgrammingTestcasesConfigured,
    cloneStructuredProblemForLanguage,
    completePersistedProblemCreate,
    findProblemReferences,
    hasStartedProblemContainer,
    normalizeStructuredProblemConfig,
    PROBLEM_STRUCTURAL_FIELDS,
    PROBLEM_SUBMISSION_LOCKED_FIELDS,
    problemCreateChangedFields,
    problemEditAuditedFields,
    problemReferenceCount,
    shouldClaimSubmissionStructureLock,
    structuredProblemConfigForEditor,
    structuredProblemUsesTestdata,
} from './problem-lifecycle';
import {
    canonicalizeManagedDraftMindmapPatch,
    type DraftTrainingChange,
    ensureManagedProblemAuthoringIndexes,
    listKnowledgeMapsForProblemSelection,
    materializeKnowledgeMindmapTags,
    type ManagedProblemDraftInput,
    prepareManagedProblemDraft,
    prepareManagedProblemPublication,
    previewProgrammingTagNormalization,
    validateManagedTrainingPlacement,
} from './managed-problem-authoring';
import { managedProblemPatchCapability } from './managed-problem-patch';
import { commitManagedProblemPublication, ManagedProblemPublicationCommittedError } from './managed-problem-publication';
import RecordModel from './record';
import SolutionModel from './solution';
import storage from './storage';
import {
    assertNoCanonicalProblemPrimitiveMutation,
    canonicalizeStructuredKnowledgePatch,
    DEDICATED_STRUCTURED_PROBLEM_KINDS,
} from './structured-problem-metadata';
import { langs } from './setting';
import SystemModel from './system';
import UserModel from './user';
import {
    assertProblemHasPublishedPublicMindmapNode,
    hasProblemPublishedPublicMindmapNode,
    isProblemInSchoolBankDoc,
} from '../lib/teach-fields';
import type { VirtualAccountSummary } from './virtual-account';
import { isVirtualAccountDoc } from './virtual-account';

export interface ProblemDoc extends Document {}
export type Field = keyof ProblemDoc;

export const PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS = 10 * 60 * 1000;

export type ManagedProgrammingPublicationFinalizationStage =
    | 'persistence-session-finalization'
    | 'publication-claim-finalization'
    | 'verifier-cleanup'
    | 'edit-observers'
    | 'success-audit';

export interface ManagedProgrammingPublicationResult {
    state: 'published' | 'committed_with_error';
    pdoc: ProblemDoc;
    requestId: string;
    incompleteStages: ManagedProgrammingPublicationFinalizationStage[];
}

const logger = new Logger('problem');
const managedProgrammingCreateAuthority = Symbol('managed-programming-create');

function isVirtualUserRecord(udoc: unknown): boolean {
    if (isVirtualAccountDoc(udoc)) return true;
    if (!udoc || typeof udoc !== 'object') return false;
    const candidate = udoc as { isVirtual?: unknown; _udoc?: { isVirtual?: unknown } };
    return candidate.isVirtual === true || candidate._udoc?.isVirtual === true;
}

function assertSafeProblemStorageFilename(name: string): string {
    const trimmed = name.trim();
    if (
        !trimmed ||
        trimmed === '.' ||
        trimmed === '..' ||
        trimmed.includes('/') ||
        trimmed.includes('\\') ||
        trimmed.includes('..') ||
        trimmed.includes('\0')
    ) {
        throw new ValidationError('name');
    }
    return trimmed;
}

const problemReactionGates = new Map<string, Promise<unknown>>();
async function withProblemReactionGate<T>(domainId: string, pid: number, uid: number, work: () => Promise<T>): Promise<T> {
    const key = `${domainId}\0${pid}\0${uid}`;
    const previous = problemReactionGates.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = previous.then(
        () => current,
        () => current,
    );
    problemReactionGates.set(key, chained);
    await previous.catch(() => undefined);
    try {
        return await work();
    } finally {
        release();
        if (problemReactionGates.get(key) === chained) problemReactionGates.delete(key);
    }
}

async function rollbackProblemReactionStatus(
    domainId: string,
    pid: number,
    uid: number,
    prev: ProblemReaction | null,
    next: ProblemReaction | null,
    cause: unknown,
): Promise<void> {
    try {
        const restored = await document.collStatus.findOneAndUpdate(
            { domainId, docType: document.TYPE_PROBLEM, docId: pid, uid, reaction: next },
            { $set: { reaction: prev } },
            { returnDocument: 'after' },
        );
        if (!restored) {
            logger.error(
                'Problem reaction status rollback missed CAS domain=%s pid=%d uid=%d prev=%s next=%s stage=rollback result=conflict cause=%o',
                domainId,
                pid,
                uid,
                prev || 'none',
                next || 'none',
                cause,
            );
        }
    } catch (rollbackError) {
        logger.error(
            'Problem reaction status rollback failed domain=%s pid=%d uid=%d prev=%s next=%s stage=rollback result=error error=%o cause=%o',
            domainId,
            pid,
            uid,
            prev || 'none',
            next || 'none',
            rollbackError,
            cause,
        );
        throw new AggregateError([cause, rollbackError], `Problem reaction rollback failed for ${domainId}/${pid}/${uid}`);
    }
}

interface ManagedNamespaceAuditInput {
    type: string;
    operation: string;
    domainId: string;
    namespaceId: string;
    actor: number;
    problemId: number;
    requestId: string;
    before: Record<string, unknown> | null;
}

async function beginManagedNamespaceAudit(input: ManagedNamespaceAuditInput): Promise<ObjectId> {
    if (!input.requestId.trim()) throw new TypeError('managed namespace audit requestId is required');
    return OplogModel.add({
        type: input.type,
        operation: input.operation,
        domainId: input.domainId,
        namespaceId: input.namespaceId,
        operator: input.actor,
        problemId: input.problemId,
        requestId: input.requestId,
        before: input.before,
        after: null,
        result: 'attempt',
        time: new Date(),
    } as any);
}

async function finishManagedNamespaceAudit(
    auditId: ObjectId,
    result: 'success' | 'rejected' | 'incomplete',
    after: Record<string, unknown> | null,
    extra: Record<string, unknown> = {},
): Promise<void> {
    const updated = await OplogModel.coll.updateOne(
        { _id: auditId, result: 'attempt' },
        { $set: { result, after, ...extra, completedAt: new Date() } },
    );
    if (updated.matchedCount !== 1) throw new Error(`managed namespace audit ${auditId.toHexString()} could not be finalized`);
}

function assertManagedProgrammingCreateBoundary(
    problemKind: ProblemKind,
    authority: typeof managedProgrammingCreateAuthority | undefined,
    context: { domainId: string; pid: string; owner: number; entry: 'add' | 'addWithId' | 'createProblemByKind' },
): void {
    if (problemKind !== 'programming' || authority === managedProgrammingCreateAuthority) return;
    logger.warn(
        'Legacy programming creation rejected domain=%s pid=%s owner=%d entry=%s stage=create-authority result=denied',
        context.domainId,
        context.pid || '-',
        context.owner,
        context.entry,
    );
    throw new ValidationError('problemKind', null, localizedErrorText`编程题必须通过托管出题流程创建`);
}

interface ProblemTestdataObserverContext {
    domainId: string;
    pid: number;
    actor: number;
    operation: 'upload' | 'rename' | 'delete';
    mode: 'direct' | 'claimed';
    files: string[];
    requestId?: string;
}

async function waitForProblemTestdataObservers(context: ProblemTestdataObserverContext, notify: () => Promise<unknown>): Promise<void> {
    try {
        await notify();
    } catch (error) {
        logger.error(
            'Problem testdata observer failed domainId=%s docId=%d actor=%d operation=%s mode=%s requestId=%s files=%o stage=testdata-observer error=%o',
            context.domainId,
            context.pid,
            context.actor,
            context.operation,
            context.mode,
            context.requestId || '-',
            context.files,
            error,
        );
        throw error;
    }
}

type CodeEvaluationReadySnapshot = Pick<
    ProblemDoc,
    'domainId' | 'docId' | 'pid' | 'problemKind' | 'codeEvaluationStatus' | 'structureRevision' | 'config' | 'data'
>;

function assertProblemReadyForUseWithTrace(pdoc: CodeEvaluationReadySnapshot, context: { actor?: number; stage: string }): void {
    try {
        assertCodeEvaluationProblemReady(pdoc, context);
    } catch (error) {
        logger.warn(
            'Code evaluation ready gate rejected domain=%s pid=%s docId=%d problemKind=%s actor=%s stage=%s structureRevision=%s result=denied error=%o',
            pdoc.domainId,
            pdoc.pid || '-',
            pdoc.docId,
            pdoc.problemKind || 'programming',
            context.actor ?? '-',
            context.stage,
            pdoc.structureRevision ?? '-',
            error,
        );
        throw error;
    }
}

function assertCodeEvaluationMappingsExistWithTrace(
    pdoc: CodeEvaluationReadySnapshot,
    config: unknown,
    context: { actor?: number; stage: string },
): void {
    try {
        assertCodeEvaluationMappingsExist(config, pdoc.data, true);
    } catch (error) {
        logger.warn(
            'Code evaluation mapping rejected domain=%s pid=%s docId=%d problemKind=%s actor=%s stage=%s structureRevision=%s result=denied error=%o',
            pdoc.domainId,
            pdoc.pid || '-',
            pdoc.docId,
            pdoc.problemKind || 'programming',
            context.actor ?? '-',
            context.stage,
            pdoc.structureRevision ?? '-',
            error,
        );
        throw error;
    }
}

function assertProgrammingTestcasesConfiguredWithTrace(pdoc: CodeEvaluationReadySnapshot, context: { actor?: number; stage: string }): void {
    try {
        assertProgrammingTestcasesConfigured(pdoc.config, pdoc.data);
    } catch (error) {
        logger.warn(
            'Programming testcase configuration rejected domain=%s pid=%s docId=%d actor=%s stage=%s structureRevision=%s result=denied error=%o',
            pdoc.domainId,
            pdoc.pid || '-',
            pdoc.docId,
            context.actor ?? '-',
            context.stage,
            pdoc.structureRevision ?? '-',
            error,
        );
        throw error;
    }
}

function assertCodeEvaluationFileMutationWithTrace(
    pdoc: CodeEvaluationReadySnapshot,
    mutation: CodeEvaluationFileMutation,
    context: { actor?: number; stage: string },
): void {
    try {
        assertCodeEvaluationFileMutation(pdoc, mutation);
    } catch (error) {
        logger.warn(
            'Code evaluation file mutation rejected domain=%s pid=%s docId=%d problemKind=%s actor=%s stage=%s structureRevision=%s result=denied mutation=%o error=%o',
            pdoc.domainId,
            pdoc.pid || '-',
            pdoc.docId,
            pdoc.problemKind || 'programming',
            context.actor ?? '-',
            context.stage,
            pdoc.structureRevision ?? '-',
            mutation,
            error,
        );
        throw error;
    }
}

function assertCodeEvaluationLifecyclePatchWithTrace(
    pdoc: CodeEvaluationReadySnapshot,
    $set: Record<string, unknown>,
    $unset: Record<string, unknown>,
    context: { actor?: number; operation: string; stage: string; physicalTestdataMutation?: boolean },
): void {
    try {
        assertCodeEvaluationLifecyclePatch(pdoc, $set, $unset, context.operation, {
            physicalTestdataMutation: context.physicalTestdataMutation,
        });
    } catch (error) {
        logger.warn(
            'Code evaluation lifecycle patch rejected domain=%s pid=%s docId=%d problemKind=%s actor=%s stage=%s structureRevision=%s result=denied fields=%o error=%o',
            pdoc.domainId,
            pdoc.pid || '-',
            pdoc.docId,
            pdoc.problemKind || 'programming',
            context.actor ?? '-',
            context.stage,
            pdoc.structureRevision ?? '-',
            [...Object.keys($set), ...Object.keys($unset)],
            error,
        );
        throw error;
    }
}

function managedValidationContext(sourceMeta: unknown, pendingTrainingPlacement: unknown) {
    const source = sourceMeta && typeof sourceMeta === 'object' && !Array.isArray(sourceMeta) ? (sourceMeta as Record<string, unknown>) : {};
    const placement =
        pendingTrainingPlacement && typeof pendingTrainingPlacement === 'object' && !Array.isArray(pendingTrainingPlacement)
            ? (pendingTrainingPlacement as Record<string, unknown>)
            : {};
    const trainingId = placement.trainingId;
    return {
        template: typeof source.template === 'string' ? source.template : undefined,
        trainingId: trainingId instanceof ObjectId ? trainingId.toHexString() : typeof trainingId === 'string' ? trainingId : undefined,
        chapterId: Number.isSafeInteger(placement.chapterId) ? Number(placement.chapterId) : undefined,
    };
}

function sortable(source: string, namespaces: Record<string, string>) {
    const [namespace, pid] = source.includes('-') ? source.split('-') : ['default', source];
    return ((namespaces ? `${namespaces[namespace]}-` : '') + pid).replace(/(\d+)/g, (str) =>
        str.length >= 6 ? str : '0'.repeat(6 - str.length) + str,
    );
}

function isStructuralPatch($set: Record<string, unknown>, $unset: Record<string, unknown> = {}) {
    return [...Object.keys($set), ...Object.keys($unset)].some((field) => PROBLEM_STRUCTURAL_FIELDS.has(field));
}

function isSubmissionLockedPatch($set: Record<string, unknown>, $unset: Record<string, unknown> = {}) {
    return [...Object.keys($set), ...Object.keys($unset)].some((field) => PROBLEM_SUBMISSION_LOCKED_FIELDS.has(field));
}

function isEditorialPatch($set: Record<string, unknown>, $unset: Record<string, unknown> = {}) {
    return [...Object.keys($set), ...Object.keys($unset)].some(
        (field) => field === 'content' || field === 'programmingStatement' || field === 'antiAiMarkers' || field === 'additional_file',
    );
}

const FALLBACK_SELF_CHECK_PRIVATE_FIELDS: ReadonlySet<string> = new Set(['referenceSolution', 'authorSelfCheck']);

function selfCheckPrivateFields(): ReadonlySet<string> {
    const candidate: unknown = PROBLEM_SELF_CHECK_PRIVATE_FIELDS;
    if (candidate instanceof Set) return candidate as ReadonlySet<string>;
    if (Array.isArray(candidate)) return new Set(candidate.map(String));
    if (
        candidate &&
        typeof candidate === 'object' &&
        Symbol.iterator in candidate &&
        typeof (candidate as Iterable<unknown>)[Symbol.iterator] === 'function'
    ) {
        return new Set(Array.from(candidate as Iterable<unknown>, String));
    }
    return FALLBACK_SELF_CHECK_PRIVATE_FIELDS;
}

function isSelfCheckPrivateField(field: unknown): boolean {
    return selfCheckPrivateFields().has(String(field).split('.')[0]);
}

function stripSelfCheckFieldsFromProjection(projection: Projection<ProblemDoc>): Projection<ProblemDoc> {
    if (!Array.isArray(projection)) return projection;
    return projection.filter((field) => !isSelfCheckPrivateField(field)) as Projection<ProblemDoc>;
}

function stripSelfCheckFields<T extends Partial<ProblemDoc> | null | undefined>(pdoc: T): T {
    if (!pdoc || typeof pdoc !== 'object') return pdoc;
    delete pdoc.referenceSolution;
    delete pdoc.authorSelfCheck;
    return pdoc;
}

function touchesSelfCheckPrivateFields($set: Record<string, unknown>, $unset: Record<string, unknown> = {}): boolean {
    return [...Object.keys($set || {}), ...Object.keys($unset || {})].some((field) => isSelfCheckPrivateField(field));
}

function statementPatchChangesCurrent(current: ProblemDoc, $set: Record<string, unknown>, $unset: Record<string, unknown>) {
    return (
        (Object.hasOwn($set, 'content') && !isEqual($set.content, current.content)) ||
        (Object.hasOwn($set, 'programmingStatement') && !isEqual($set.programmingStatement, current.programmingStatement)) ||
        (Object.hasOwn($unset, 'content') && current.content !== undefined) ||
        (Object.hasOwn($unset, 'programmingStatement') && current.programmingStatement !== undefined)
    );
}

function canonicalizeProgrammingStatementPatch(current: ProblemDoc, $set: Partial<ProblemDoc>, $unset: Record<string, unknown>): Partial<ProblemDoc> {
    const touchesFormat = Object.hasOwn($set, 'statementFormat') || Object.hasOwn($unset, 'statementFormat');
    const touchesCanonical = Object.hasOwn($set, 'programmingStatement') || Object.hasOwn($unset, 'programmingStatement');
    const touchesContent = Object.hasOwn($set, 'content') || Object.hasOwn($unset, 'content');
    const currentStructured = current.statementFormat === 'structured-v1';
    const requestedFormat = $set.statementFormat ?? current.statementFormat;
    if (currentStructured && (Object.hasOwn($unset, 'statementFormat') || Object.hasOwn($unset, 'programmingStatement'))) {
        throw new ValidationError('statementFormat', null, localizedErrorText`结构化题面不能降级为自由 Markdown`);
    }
    if (currentStructured && requestedFormat !== 'structured-v1') {
        throw new ValidationError('statementFormat', null, localizedErrorText`结构化题面不能切换格式`);
    }
    if (requestedFormat !== undefined && !['structured-v1', 'legacy-import-v1'].includes(requestedFormat)) {
        throw new ValidationError('statementFormat');
    }
    if (requestedFormat !== 'structured-v1') {
        if (touchesCanonical) throw new ValidationError('programmingStatement');
        return $set;
    }
    if (!touchesFormat && !touchesCanonical && !touchesContent) return $set;
    if (!Object.hasOwn($set, 'programmingStatement')) {
        throw new ValidationError('content', null, localizedErrorText`结构化题面正文只能由 programmingStatement 生成`);
    }
    try {
        const programmingStatement = normalizeProgrammingStatement($set.programmingStatement);
        const content = deriveProgrammingStatementContent(programmingStatement, Object.hasOwn($set, 'content') ? $set.content : undefined);
        return { ...$set, statementFormat: 'structured-v1', programmingStatement, content, html: false };
    } catch (error) {
        if (error instanceof ProgrammingStatementValidationError) {
            throw localizeErrorParameter(
                new ValidationError(error.field, null, error.message),
                2,
                error.localizedMessage.template,
                ...error.localizedMessage.params,
            );
        }
        throw error;
    }
}

function captureProgrammingStatementWrite($set: Partial<ProblemDoc>) {
    if ($set.statementFormat !== 'structured-v1' || !Object.hasOwn($set, 'programmingStatement')) return null;
    let programmingStatement: ProblemDoc['programmingStatement'];
    try {
        programmingStatement = normalizeProgrammingStatement($set.programmingStatement);
    } catch (error) {
        const formError = programmingStatementFormError(error);
        if (formError) throw formError;
        throw error;
    }
    return {
        programmingStatement,
        content: $set.content,
        html: $set.html,
    };
}

function assertProgrammingStatementWriteUnchanged(
    confirmed: ReturnType<typeof captureProgrammingStatementWrite>,
    $set: Partial<ProblemDoc>,
    $unset: Record<string, unknown>,
): void {
    if (!confirmed) return;
    let programmingStatement: ProblemDoc['programmingStatement'];
    try {
        programmingStatement = normalizeProgrammingStatement($set.programmingStatement);
    } catch (error) {
        if (error instanceof ProgrammingStatementValidationError) {
            throw new ValidationError(error.field, null, localizedErrorText`写入钩子不能修改已验证的结构化题面`);
        }
        throw error;
    }
    if (
        $set.statementFormat !== 'structured-v1' ||
        !isEqual(programmingStatement, confirmed.programmingStatement) ||
        $set.content !== confirmed.content ||
        $set.html !== confirmed.html ||
        ['statementFormat', 'programmingStatement', 'content', 'html'].some((field) => Object.hasOwn($unset, field))
    ) {
        throw new ValidationError('programmingStatement', null, localizedErrorText`写入钩子不能修改已验证的结构化题面`);
    }
}

function assertPublicProgrammingStatementReady(current: ProblemDoc, $set: Partial<ProblemDoc>, $unset: Record<string, unknown>): void {
    const relevantFields = ['statementFormat', 'programmingStatement', 'content', 'config', 'hidden'];
    if (!relevantFields.some((field) => Object.hasOwn($set, field) || Object.hasOwn($unset, field))) return;
    const hidden = Object.hasOwn($set, 'hidden') ? $set.hidden : Object.hasOwn($unset, 'hidden') ? false : current.hidden;
    const statementFormat = Object.hasOwn($set, 'statementFormat')
        ? $set.statementFormat
        : Object.hasOwn($unset, 'statementFormat')
          ? undefined
          : current.statementFormat;
    if (hidden === true || statementFormat !== 'structured-v1') return;
    const nextValue = <K extends keyof ProblemDoc>(field: K): ProblemDoc[K] | undefined =>
        Object.hasOwn($set, field) ? ($set[field] as ProblemDoc[K]) : Object.hasOwn($unset, field) ? undefined : current[field];
    try {
        assertProgrammingStatementProjection(nextValue('programmingStatement'), nextValue('config'), nextValue('content'));
    } catch (error) {
        if (error instanceof ProgrammingStatementValidationError) {
            throw localizeErrorParameter(
                new ValidationError(error.field, null, error.message),
                2,
                error.localizedMessage.template,
                ...error.localizedMessage.params,
            );
        }
        throw error;
    }
}

function touchesProgrammingTagPair($set: Record<string, unknown>, $unset: Record<string, unknown> = {}) {
    return [...Object.keys($set), ...Object.keys($unset)].some(
        (field) =>
            field === 'tag' ||
            field.startsWith('tag.') ||
            field === 'knowledgeMapId' ||
            field.startsWith('knowledgeMapId.') ||
            field === 'knowledgeNodeIds' ||
            field.startsWith('knowledgeNodeIds.'),
    );
}

function normalizedConfigMirror(name: string, value: Readable | Buffer | string, operation: 'upload' | 'rename'): string | undefined {
    if (!isProblemConfigFilename(name)) return undefined;
    if (!Buffer.isBuffer(value)) {
        throw new TypeError(`normalized problem config must be buffered before claimed ${operation}: ${name}`);
    }
    return value.toString();
}

async function readStoredTestdataConfig(domainId: string, pid: number, files: ProblemDoc['data'], removed: string[] = []) {
    const name = testdataConfigName(files.filter((file) => !removed.includes(file.name)));
    if (!name) return '';
    const source = await storage.get(`problem/${domainId}/${pid}/testdata/${name}`);
    return (await readProblemTestdataConfig(source)).content.toString();
}

function publishesProblemPatch($set: Record<string, unknown>, $unset: Record<string, unknown> = {}): boolean {
    return $set.hidden === false || Object.keys($unset).some((field) => field === 'hidden' || field.startsWith('hidden.'));
}

async function readActiveProblemWriteClaim(
    domainId: string,
    pid: number,
    requestId: string,
    actor: number,
    operation: string,
    capability: ProblemWriteCapability,
): Promise<ProblemWriteClaim | null> {
    const pdoc = await document.coll.findOne(
        {
            domainId,
            docType: document.TYPE_PROBLEM,
            docId: pid,
            'aclWriteClaim.requestId': requestId,
            'aclWriteClaim.actor': actor,
            'aclWriteClaim.operation': operation,
            'aclWriteClaim.capability': capability,
            'aclWriteClaim.state': 'active',
        },
        { projection: { aclWriteClaim: 1 } },
    );
    return pdoc?.aclWriteClaim ? ({ domainId, pid, ...pdoc.aclWriteClaim } as ProblemWriteClaim) : null;
}

async function auditManagedClaimPatchDenied(
    claim: ProblemWriteClaim,
    guard: ReturnType<typeof managedProblemPatchCapability>,
    phase: 'request' | 'after-hook',
): Promise<void> {
    logger.warn(
        'Managed claim patch rejected domain=%s pid=%d actor=%d operation=%s phase=%s claimCapability=%s requiredCapability=%s fields=%o result=denied',
        claim.domainId,
        claim.pid,
        claim.actor,
        claim.operation,
        phase,
        claim.capability,
        guard.capability,
        guard.requestedFields,
    );
    await OplogModel.add({
        type: 'problem.managed.write.denied',
        domainId: claim.domainId,
        namespaceId: claim.pidNamespaceId,
        operator: claim.actor,
        problemId: claim.pid,
        operation: claim.operation,
        phase,
        capability: claim.capability,
        requiredCapability: guard.capability,
        changedFields: guard.requestedFields,
        result: 'denied',
        time: new Date(),
    } as any);
}

function assertPublishableProblem(input: {
    domainId: string;
    docId: number;
    publicPid?: string;
    actor?: number;
    problemKind?: unknown;
    codeEvaluationStatus?: unknown;
    structureRevision?: unknown;
    config: unknown;
    data?: Array<{ name: string }>;
    statementFormat?: ProblemDoc['statementFormat'];
    programmingStatement?: ProblemDoc['programmingStatement'];
    content?: string;
}) {
    assertProblemReadyForUseWithTrace(
        {
            domainId: input.domainId,
            docId: input.docId,
            pid: input.publicPid || '',
            problemKind: input.problemKind as any,
            codeEvaluationStatus: input.codeEvaluationStatus as any,
            structureRevision: input.structureRevision as any,
            config: input.config as any,
            data: (input.data || []) as any,
        },
        { actor: input.actor, stage: 'publish' },
    );
    if (input.statementFormat === 'structured-v1') {
        try {
            assertProgrammingStatementProjection(input.programmingStatement, input.config, input.content);
        } catch (error) {
            if (error instanceof ProgrammingStatementValidationError) {
                throw localizeErrorParameter(
                    new ValidationError(error.field, null, error.message),
                    2,
                    error.localizedMessage.template,
                    ...error.localizedMessage.params,
                );
            }
            throw error;
        }
    }
}

interface PendingProblemContributionFact {
    uid: number;
    scope: 'data' | 'tag';
    lastRequestId?: string;
}

function pendingProblemContributionFingerprint(rows: PendingProblemContributionFact[]): string {
    const facts = rows
        .map((row) => ({ uid: row.uid, scope: row.scope, lastRequestId: row.lastRequestId || '' }))
        .sort((a, b) => a.uid - b.uid || a.scope.localeCompare(b.scope) || a.lastRequestId.localeCompare(b.lastRequestId));
    return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

async function prepareManagedPublish(
    claim: ProblemWriteClaim,
    confirmation: { finalHidden?: boolean; pendingContributionsConfirmed?: boolean; pendingContributionFingerprint?: string },
): Promise<number[]> {
    const permits = (global.Hydro?.model as any)?.permits;
    if (
        typeof permits?.listForProblem !== 'function' ||
        typeof permits?.clearVerifiersForProblem !== 'function' ||
        typeof permits?.listPendingContributionsForProblems !== 'function'
    ) {
        throw new TypeError('managed publish permit services are unavailable');
    }
    const [rows, pendingContributions] = await Promise.all([
        permits.listForProblem(claim.domainId, claim.pid),
        permits.listPendingContributionsForProblems(claim.domainId, [claim.pid]),
    ]);
    if (!Array.isArray(rows)) throw new TypeError('managed publish permit service returned a non-array result');
    if (!Array.isArray(pendingContributions)) throw new TypeError('managed publish contribution service returned a non-array result');
    const malformedPending = pendingContributions.some(
        (row: any) =>
            !Number.isSafeInteger(row?.uid) ||
            row.uid <= 0 ||
            !['data', 'tag'].includes(row.scope) ||
            row.pid !== claim.pid ||
            row.active !== true ||
            row.status !== 'pending',
    );
    if (malformedPending) throw new TypeError(`managed publish pending contribution facts are malformed for ${claim.domainId}/${claim.pid}`);
    if (pendingContributions.length) {
        const fingerprint = pendingProblemContributionFingerprint(pendingContributions);
        if (!confirmation.pendingContributionsConfirmed || confirmation.pendingContributionFingerprint !== fingerprint) {
            logger.warn(
                'Managed publish pending contributions require confirmation domain=%s pid=%d actor=%d pending=%d result=denied',
                claim.domainId,
                claim.pid,
                claim.actor,
                pendingContributions.length,
            );
            throw new ManagedProblemMetadataConflictError(localizedErrorText`仍有数据或标签协作任务未完成，请刷新页面并确认后再发布`);
        }
    }
    const authorUids = [
        ...new Set<number>(
            rows.filter((row: any) => row?.role === 'author' && Number.isSafeInteger(row.uid) && row.uid > 0).map((row: any) => row.uid),
        ),
    ];
    const malformedAuthor = rows.some((row: any) => row?.role === 'author' && (!Number.isSafeInteger(row.uid) || row.uid <= 0));
    if (malformedAuthor || authorUids.length !== 1) {
        logger.warn(
            'Managed publish author rejected domain=%s pid=%d actor=%d authorUids=%o malformed=%s stage=publish-author result=denied',
            claim.domainId,
            claim.pid,
            claim.actor,
            authorUids,
            malformedAuthor,
        );
        throw new ManagedProblemMetadataConflictError(localizedErrorText`发布前必须存在唯一有效出题人`);
    }
    return [...new Set<number>(rows.filter((row: any) => isPureVerifierPermit(row)).map((row: any) => row.uid))].sort((a, b) => a - b);
}

async function finalizeManagedPublishAcl(claim: ProblemWriteClaim, verifierUids: number[]): Promise<void> {
    const permits = (global.Hydro?.model as any)?.permits;
    if (typeof permits?.clearVerifiersForProblem !== 'function') {
        throw new TypeError('managed publish verifier cleanup service is unavailable');
    }
    for (const targetUid of verifierUids) {
        await OplogModel.add({
            type: 'problem.permit.revoke',
            domainId: claim.domainId,
            operator: claim.actor,
            problemId: claim.pid,
            targetUid,
            role: 'verifier',
            action: 'publish-clear',
            result: 'attempt',
            requestId: claim.requestId,
            time: new Date(),
        } as any);
    }
    const removed = await permits.clearVerifiersForProblem(claim.domainId, claim.pid, {
        requestId: `${claim.requestId}:clear-verifiers`,
        actor: claim.actor,
        writeClaimRequestId: claim.requestId,
    });
    for (const targetUid of verifierUids) {
        await OplogModel.add({
            type: 'problem.permit.revoke',
            domainId: claim.domainId,
            operator: claim.actor,
            problemId: claim.pid,
            targetUid,
            role: 'verifier',
            action: 'publish-clear',
            result: 'success',
            requestId: claim.requestId,
            time: new Date(),
        } as any);
    }
    logger.info(
        'Managed publish verifier cleanup domain=%s pid=%d actor=%d role=verifier action=publish-clear targets=%o removed=%d result=success',
        claim.domainId,
        claim.pid,
        claim.actor,
        verifierUids,
        removed,
    );
}

function revisionClaimFilter(claim: ProblemWriteClaim, expectedStructureRevision: number) {
    return {
        domainId: claim.domainId,
        docType: document.TYPE_PROBLEM,
        docId: claim.pid,
        'aclWriteClaim.requestId': claim.requestId,
        'aclWriteClaim.actor': claim.actor,
        'aclWriteClaim.operation': claim.operation,
        'aclWriteClaim.capability': claim.capability,
        'aclWriteClaim.state': 'active',
        structureRevision: expectedStructureRevision,
        structureLockedAt: { $exists: false },
    };
}

function dataRevisionClaimFilter(claim: ProblemWriteClaim, expectedStructureRevision: number) {
    const filter = revisionClaimFilter(claim, expectedStructureRevision);
    delete (filter as any).structureLockedAt;
    return filter;
}

function findOverrideContent(dir: string, base: string) {
    if (!fs.existsSync(dir)) return null;
    let files = fs.readdirSync(dir);
    if (files.includes(`${base}.md`)) return fs.readFileSync(path.join(dir, `${base}.md`), 'utf8');
    if (files.includes(`${base}.pdf`)) return `@[PDF](file://${base}.pdf)`;
    const languages = {};
    files = files.filter((i) => new RegExp(`^${base}(?:_|.)([a-zA-Z_]+)\\.(md|pdf)$`).test(i));
    if (!files.length) return null;
    for (const file of files) {
        const match = file.match(`^${base}(?:_|.)([a-zA-Z_]+)\\.(md|pdf)$`);
        const lang = match[1];
        const ext = match[2];
        if (ext === 'pdf') languages[lang] = `@[PDF](file://${file})`;
        else languages[lang] = fs.readFileSync(path.join(dir, file), 'utf8');
    }
    return JSON.stringify(languages);
}

interface ProblemImportOptions {
    progress?: any;
    actorUser: ProblemAclUser;
    keepOriginalAuthor?: boolean;
    delSource?: boolean;
}

interface ProblemCreateOptions {
    difficulty?: number;
    hidden?: boolean;
    reference?: { domainId: string; pid: number };
    problemKind: ProblemKind;
    structuredConfig?: unknown;
    authoringMode?: 'managed';
    sourceMeta?: ProblemDoc['sourceMeta'];
    pidNamespaceId?: ProblemDoc['pidNamespaceId'];
    managedAuthoring?: ProblemDoc['managedAuthoring'];
    knowledgeMapId?: ProblemDoc['knowledgeMapId'];
    knowledgeNodeIds?: ProblemDoc['knowledgeNodeIds'];
    codeEvaluationStatus?: 'draft';
    batchImport?: ProblemDoc['batchImport'];
    statementFormat?: ProblemDoc['statementFormat'];
    programmingStatement?: ProblemDoc['programmingStatement'];
}

interface TrustedProgrammingCreateOptions {
    knowledgeMapId?: ProblemDoc['knowledgeMapId'];
    knowledgeNodeIds?: ProblemDoc['knowledgeNodeIds'];
    difficulty?: number;
}

interface ProblemCreateHooks {
    /** Called with the exact insert identity before document hooks or Mongo. */
    onAllocated?: (docId: number, documentId: ObjectId) => void;
    /** Called immediately after the ProblemDoc insert, before events/audit. */
    onPersisted?: (docId: number) => void;
}

const PROJECTION_BASE: Field[] = ['_id', 'domainId', 'docType', 'docId', 'pid', 'owner', 'title'];

export class ProblemModel {
    static readonly PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS = PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS;

    static listKnowledgeMapsForProblemSelection() {
        return listKnowledgeMapsForProblemSelection();
    }

    static resolveProgrammingKnowledgeMap(knowledgeMapId?: unknown) {
        return materializeKnowledgeMindmapTags([], {
            required: false,
            knowledgeMapId,
        });
    }

    static pendingProblemContributionFingerprint(rows: PendingProblemContributionFact[]) {
        return pendingProblemContributionFingerprint(rows);
    }

    static PROJECTION_CONTEST_LIST: Field[] = [...PROJECTION_BASE, 'config'];

    static PROJECTION_LIST: Field[] = [
        ...PROJECTION_BASE,
        'nSubmit',
        'nAccept',
        'difficulty',
        'tag',
        'hidden',
        'stats',
        'problemKind',
        'codeEvaluationStatus',
        'structureRevision',
        'structureLockedAt',
        'structureLockReason',
        'archivedAt',
        'archivedBy',
        'archiveReason',
        'authoringMode',
    ];

    static PROJECTION_CONTEST_DETAIL: Field[] = [
        ...ProblemModel.PROJECTION_CONTEST_LIST,
        'content',
        'html',
        'data',
        'additional_file',
        'reference',
        'maintainer',
        'statementFormat',
        'programmingStatement',
    ];

    static PROJECTION_PUBLIC: Field[] = [
        ...ProblemModel.PROJECTION_LIST,
        'content',
        'html',
        'data',
        'config',
        'additional_file',
        'reference',
        'maintainer',
        'knowledgeMapId',
        'knowledgeNodeIds',
        // 原赛通过率：只进 PUBLIC 不进 LIST——RecordDetailHandler 等以
        // PROJECTION_LIST 取 pdoc 的路径在比赛进行中会原样回传 pdoc，
        // 放进 LIST 会把难度提示漏给赛中考生（对抗审查发现）。
        // 消费点（训练详情/题目详情）都走 PUBLIC；比赛/考试上下文的
        // 剥离见 handler/problem.ts 与 handler/paper.ts。
        'origStat',
        'statementFormat',
        'programmingStatement',
    ];

    /** Internal fields exposed only after the stable editor ACL read. */
    static PROJECTION_MANAGED_EDITOR: Field[] = [
        ...ProblemModel.PROJECTION_PUBLIC,
        'lockHidden',
        'sourceMeta',
        'pidNamespaceId',
        'pidNamespaceReview',
        'managedAuthoring',
        'statementFormat',
        'programmingStatement',
    ];

    /** Internal summary fields for the ACL-scoped problem bank and admin review. */
    static PROJECTION_MANAGED_BANK: Field[] = [
        ...ProblemModel.PROJECTION_LIST,
        'sourceMeta',
        'pidNamespaceId',
        'pidNamespaceReview',
        'knowledgeMapId',
        'knowledgeNodeIds',
        'managedAuthoring',
        'structureRevision',
    ];

    static isProblemBankAdmin(user: ProblemAclUser) {
        return isProblemBankAdminAccess(user);
    }

    static canCreateAllProblemKinds(user: ProblemAclUser) {
        return canCreateAllProblemKindsAccess(user);
    }

    static canCreateManagedProgrammingDraft(user: ProblemAclUser) {
        return canCreateManagedProgrammingDraftAccess(user);
    }

    static canImportProblems(user: ProblemAclUser) {
        return canImportProblemsAccess(user);
    }

    static canAssignManagedAuthor(user: ProblemAclUser) {
        return canAssignManagedAuthorAccess(user);
    }

    static assertProblemAclDomain(user: ProblemAclUser, authoritativeDomainId: string) {
        return assertProblemAclDomainAccess(user, authoritativeDomainId);
    }

    static canBrowseProblemBank(user: ProblemAclUser) {
        return canBrowseProblemBankAccess(user);
    }

    static refreshProblemAcl(
        user: ProblemAclUser,
        authoritativeDomainId: string,
        options?: { includeManagedContainers?: boolean; preserveLoadedManagedContainers?: boolean },
    ) {
        return refreshProblemAclAccess(user, authoritativeDomainId, options);
    }

    static loadManagedContainerPids(user: ProblemAclUser, authoritativeDomainId: string) {
        return loadManagedContainerPidsAccess(user, authoritativeDomainId);
    }

    static buildProblemBankScope(user: ProblemAclUser) {
        return buildProblemBankScopeAccess(user);
    }

    static canMaintainProblem(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canMaintainProblemAccess(user, pdoc);
    }

    static canAuthorProblem(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canAuthorProblemAccess(user, pdoc);
    }

    static canSubmitProblem(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canSubmitProblemAccess(user, pdoc);
    }

    static canEditProblemContent(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canEditProblemContentAccess(user, pdoc);
    }

    static canEditProblemMetadata(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canEditProblemMetadataAccess(user, pdoc);
    }

    static canEditProblemData(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canEditProblemDataAccess(user, pdoc);
    }

    static canViewProblemData(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canViewProblemDataAccess(user, pdoc);
    }

    static canViewProblemSelfCheck(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canViewProblemSelfCheckAccess(user, pdoc);
    }

    static canEditProblemReferenceSolution(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canEditProblemReferenceSolutionAccess(user, pdoc);
    }

    static canRunProblemSelfCheck(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canRunProblemSelfCheckAccess(user, pdoc);
    }

    static canEditProblemTags(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canEditProblemTagsAccess(user, pdoc);
    }

    static canManageProblemCollaborators(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canManageProblemCollaboratorsAccess(user, pdoc);
    }

    static canManageProblemContributions(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canManageProblemContributionsAccess(user, pdoc);
    }

    static canOpenProblemWorkspace(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canOpenProblemWorkspaceAccess(user, pdoc);
    }

    static canManageProblemMaintainers(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canManageProblemMaintainersAccess(user, pdoc);
    }

    static canPublishProblem(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canPublishProblemAccess(user, pdoc);
    }

    static canEditManagedFormalTitle(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canEditManagedFormalTitleAccess(user, pdoc);
    }

    static canArchiveProblem(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canArchiveProblemAccess(user, pdoc);
    }

    static canDeleteProblem(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canDeleteProblemAccess(user, pdoc);
    }

    static canCloneProblem(user: ProblemAclUser, pdoc: ProblemDoc) {
        return canCloneProblemAccess(user, pdoc);
    }

    static assertProblemReadyForUse(pdoc: ProblemDoc, context: { actor?: number; stage: string }) {
        return assertProblemReadyForUseWithTrace(pdoc, context);
    }

    static assertProblemBankSelection(domainId: string, pids: number[], user: ProblemAclUser, grandfatheredPids: number[] = []) {
        return assertProblemBankSelectionAccess(domainId, pids, user, grandfatheredPids);
    }

    static default = {
        _id: new ObjectId(),
        domainId: 'system',
        docType: document.TYPE_PROBLEM,
        docId: 0,
        pid: '',
        owner: 1,
        title: '*',
        content: '',
        html: false,
        nSubmit: 0,
        nAccept: 0,
        tag: [],
        data: [],
        additional_file: [],
        stats: {},
        hidden: true,
        config: '',
        difficulty: 0,
    };

    static deleted = {
        _id: new ObjectId(),
        domainId: 'system',
        docType: document.TYPE_PROBLEM,
        docId: -1,
        pid: null,
        owner: 1,
        title: '*',
        content: 'Deleted Problem',
        html: false,
        nSubmit: 0,
        nAccept: 0,
        tag: [],
        data: [],
        additional_file: [],
        stats: {},
        hidden: true,
        config: '',
        difficulty: 0,
    };

    static async add(
        domainId: string,
        pid: string = '',
        title: string,
        content: string,
        owner: number,
        tag: string[] = [],
        meta: ProblemCreateOptions = {} as ProblemCreateOptions,
        hooks: ProblemCreateHooks = {},
        programmingCreateAuthority?: typeof managedProgrammingCreateAuthority,
    ) {
        const problemKind = parseProblemKind(meta?.problemKind);
        assertManagedProgrammingCreateBoundary(problemKind, programmingCreateAuthority, {
            domainId,
            pid,
            owner,
            entry: 'add',
        });
        const [doc] = await ProblemModel.getMulti(domainId, {})
            .withReadPreference('primary')
            .sort({ docId: -1 })
            .limit(1)
            .project({ docId: 1 })
            .toArray();
        const result = await ProblemModel.addWithId(
            domainId,
            (doc?.docId || 0) + 1,
            pid,
            title,
            content,
            owner,
            tag,
            meta,
            hooks,
            programmingCreateAuthority,
        );
        return result;
    }

    static async addWithId(
        domainId: string,
        docId: number,
        pid: string = '',
        title: string,
        content: string,
        owner: number,
        tag: string[] = [],
        meta: ProblemCreateOptions = {} as ProblemCreateOptions,
        hooks: ProblemCreateHooks = {},
        programmingCreateAuthority?: typeof managedProgrammingCreateAuthority,
    ) {
        const problemKind = parseProblemKind(meta?.problemKind);
        assertManagedProgrammingCreateBoundary(problemKind, programmingCreateAuthority, {
            domainId,
            pid,
            owner,
            entry: 'addWithId',
        });
        const ddoc = await DomainModel.get(domainId);
        const codeEvaluationStatus = normalizeCodeEvaluationCreationStatus((meta as unknown as Record<string, unknown>).codeEvaluationStatus);
        const originalCreateTags = [...tag];
        if (problemKind === 'programming' && codeEvaluationStatus !== undefined) {
            throw new ValidationError('codeEvaluationStatus', null, localizedErrorText`编程题不能设置结构化代码评测状态`);
        }
        const args: Partial<ProblemDoc> = {
            title,
            tag,
            hidden: true,
            problemKind,
            structureRevision: 1,
            nSubmit: 0,
            nAccept: 0,
            sort: sortable(pid || `P${docId}`, ddoc?.namespaces),
            data: [],
            additional_file: [],
        };
        if (pid) args.pid = pid;
        if (meta.difficulty) args.difficulty = meta.difficulty;
        if (meta.reference) args.reference = meta.reference;
        if (meta.authoringMode) args.authoringMode = meta.authoringMode;
        if (meta.sourceMeta) args.sourceMeta = meta.sourceMeta;
        if (meta.pidNamespaceId) args.pidNamespaceId = meta.pidNamespaceId;
        if (meta.managedAuthoring) args.managedAuthoring = meta.managedAuthoring;
        if (meta.statementFormat) args.statementFormat = meta.statementFormat;
        if (meta.programmingStatement) args.programmingStatement = meta.programmingStatement;
        if (meta.batchImport) {
            args.batchImport = meta.batchImport;
            args.hasBatchImportIdentity = true;
        }
        if (problemKind === 'programming') {
            const knowledge = await materializeKnowledgeMindmapTags(meta.knowledgeNodeIds ?? [], {
                required: false,
                field: 'knowledgeNodeIds',
            });
            if (meta.knowledgeNodeIds !== undefined) args.knowledgeNodeIds = knowledge.nodeIds;
        }
        if (problemKind !== 'programming') {
            args.knowledgeNodeIds = meta.knowledgeNodeIds ?? [];
            try {
                args.config = (
                    codeEvaluationStatus === 'draft'
                        ? normalizeCodeEvaluationDraftConfig(problemKind, meta.structuredConfig)
                        : normalizeStructuredProblemConfig(problemKind, meta.structuredConfig)
                ) as any;
                if (codeEvaluationStatus) args.codeEvaluationStatus = codeEvaluationStatus;
                assertCodeEvaluationStatusInvariant(problemKind, args.config, args.codeEvaluationStatus);
            } catch (error) {
                logger.error('Structured problem create rejected domain=%s pid=%d kind=%s revision=1 error=%o', domainId, docId, problemKind, error);
                throw error;
            }
            // Newly created non-managed problems are always hidden and not in schoolBank,
            // so `knowledgeNodeIds: []` is allowed (Q6 private authoring relaxation).
            await canonicalizeStructuredKnowledgePatch(
                { problemKind, hidden: true, codeEvaluationStatus },
                args,
                {},
                { domainId, pid: docId, actor: owner, operation: 'create' },
                'request',
                { requireKnowledgePair: true, allowEmptyKnowledgeNodes: true },
            );
        }
        const managedProgrammingSnapshot =
            problemKind === 'programming' && programmingCreateAuthority === managedProgrammingCreateAuthority ? cloneDeep(args) : null;
        await bus.parallel('problem/before-add', domainId, content, owner, docId, args);
        if (managedProgrammingSnapshot && !isEqual(args, managedProgrammingSnapshot)) {
            const changedFields = [...new Set([...Object.keys(managedProgrammingSnapshot), ...Object.keys(args)])]
                .filter((field) => !isEqual((managedProgrammingSnapshot as any)[field], (args as any)[field]))
                .sort();
            logger.warn(
                'Managed programming create hook rejected domain=%s pid=%s docId=%d owner=%d fields=%o stage=after-hook result=changed-by-hook',
                domainId,
                pid || '-',
                docId,
                owner,
                changedFields,
            );
            throw new ValidationError('fields', null, localizedErrorText`创建钩子不能修改托管编程题的服务端派生字段`);
        }
        if (args.problemKind !== problemKind) throw new ValidationError('problemKind');
        if (args.codeEvaluationStatus !== codeEvaluationStatus) {
            throw new ValidationError('codeEvaluationStatus', null, localizedErrorText`创建钩子不能改变代码评测生命周期状态`);
        }
        if (args.hidden !== true) throw new ValidationError('hidden', null, localizedErrorText`创建钩子不能公开尚未完成创建流程的题目`);
        assertCodeEvaluationStatusInvariant(problemKind, args.config, args.codeEvaluationStatus);
        await canonicalizeStructuredKnowledgePatch(
            { problemKind, hidden: true, tag: originalCreateTags, authoringMode: args.authoringMode, codeEvaluationStatus },
            args,
            {},
            { domainId, pid: docId, actor: owner, operation: 'create' },
            'after-hook',
            {
                requireKnowledgePair: problemKind !== 'programming' || meta.knowledgeNodeIds !== undefined,
                allowEmptyKnowledgeNodes: true,
            },
        );
        const result = await document.add(domainId, content, owner, document.TYPE_PROBLEM, docId, null, null, args, {
            onPrepared: (prepared) => hooks.onAllocated?.(docId, prepared._id),
        });
        args.content = content;
        args.owner = owner;
        args.docType = document.TYPE_PROBLEM;
        args.domainId = domainId;
        return completePersistedProblemCreate(
            result,
            hooks.onPersisted,
            async () => {
                await bus.emit('problem/add', args, result);
            },
            () =>
                OplogModel.add({
                    type: 'problem.create',
                    domainId,
                    operator: owner,
                    problemId: result,
                    problemKind,
                    revision: 1,
                    changedFields: problemCreateChangedFields(problemKind, {
                        pid: args.pid,
                        difficulty: args.difficulty,
                        reference: args.reference,
                        authoringMode: args.authoringMode,
                        sourceMeta: args.sourceMeta,
                        pidNamespaceId: args.pidNamespaceId,
                        managedAuthoring: args.managedAuthoring,
                        knowledgeNodeIds: args.knowledgeNodeIds,
                        codeEvaluationStatus: args.codeEvaluationStatus,
                        batchImport: args.batchImport,
                        statementFormat: args.statementFormat,
                        programmingStatement: args.programmingStatement,
                    }),
                    time: new Date(),
                } as any),
        );
    }

    /**
     * Create one hidden managed programming draft and grant its creator the
     * canonical direct author role. The draft is removed synchronously if the
     * ACL grant cannot be completed; callers never receive an unowned draft.
     */
    static async createManagedProgrammingDraft(
        domainId: string,
        input: ManagedProblemDraftInput,
        creator: number,
        actorUser?: ProblemAclUser,
    ): Promise<{ docId: number; pid: string }> {
        return withPidNamespaceBoundary(domainId, 'source-templates', async () => {
            const actorMatches = !!actorUser && actorUser._id === creator;
            const isBankAdmin = !!actorUser && actorMatches && ProblemModel.canAssignManagedAuthor(actorUser);
            const isTrustedCreator = !!actorUser && actorMatches && ProblemModel.canCreateManagedProgrammingDraft(actorUser);
            const requestedTemplate =
                input.sourceMeta && typeof input.sourceMeta === 'object' && !Array.isArray(input.sourceMeta)
                    ? String((input.sourceMeta as Record<string, unknown>).template || '')
                    : '';
            const deniedFields = [
                ...(!actorMatches || (!isBankAdmin && !isTrustedCreator) ? ['actor'] : []),
                ...(!isBankAdmin && input.authorUid !== undefined && Number(input.authorUid) !== creator ? ['authorUid'] : []),
                ...(!isBankAdmin && input.pendingTrainingPlacement !== undefined ? ['pendingTrainingPlacement'] : []),
                ...(!isBankAdmin && input.batchImport !== undefined ? ['batchImport'] : []),
            ];
            if (deniedFields.length) {
                logger.warn(
                    'Managed draft authority rejected domain=%s actor=%d template=%s fields=%o stage=create-authority result=denied',
                    domainId,
                    creator,
                    requestedTemplate || '-',
                    deniedFields,
                );
                throw new PermissionError(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
            }
            let prepared: Awaited<ReturnType<typeof prepareManagedProblemDraft>>;
            try {
                prepared = await prepareManagedProblemDraft(domainId, {
                    ...input,
                    ...(actorUser ? { actor: actorUser } : {}),
                });
            } catch (error) {
                const validation = managedValidationContext(input.sourceMeta, input.pendingTrainingPlacement);
                logger.warn(
                    'Managed draft validation rejected domain=%s actor=%d template=%o training=%o chapter=%o stage=create-validate error=%o',
                    domainId,
                    creator,
                    validation.template,
                    validation.trainingId,
                    validation.chapterId,
                    error,
                );
                throw error;
            }
            if (isVirtualUserRecord(actorUser)) {
                throw new ValidationError('actor', null, localizedErrorText`虚拟账号不能创建托管题目草稿`);
            }
            const authorUid = prepared.authorUid || creator;
            if (authorUid !== creator) {
                const virtualModel = (global.Hydro?.model as any)?.virtualAccount;
                const vdoc =
                    typeof virtualModel?.getVirtualAccountByUid === 'function'
                        ? await virtualModel.getVirtualAccountByUid(authorUid)
                        : null;
                if (vdoc && (vdoc.isVirtual === true || Number(vdoc.uid) === authorUid || Number(vdoc._id) === authorUid)) {
                    throw new ValidationError('authorUid', null, localizedErrorText`不能将虚拟账号设为题目作者`);
                }
                const targetAuthorDoc = await UserModel.getById(domainId, authorUid);
                if (isVirtualUserRecord(targetAuthorDoc)) {
                    throw new ValidationError('authorUid', null, localizedErrorText`不能将虚拟账号设为题目作者`);
                }
            }
            const allocationRequestId = `pid-namespace-allocate:${domainId}:${creator}:${new ObjectId().toHexString()}`;
            const allocation = await reservePidForNamespace({
                domainId,
                namespaceId: String(input.pidNamespaceId || ''),
                sourceMeta: prepared.sourceMeta,
                user: actorUser!,
                actor: creator,
                requestId: allocationRequestId,
            });
            const publicPid = allocation.pid;
            let docId: number | null = null;
            let documentId: ObjectId | null = null;
            let authorAssignmentClaim: ProblemWriteClaim | null = null;
            let authorAssignmentClaimRequestId: string | undefined;
            try {
                docId = await ProblemModel.createProblemByKind(
                    'programming',
                    domainId,
                    publicPid,
                    `待审核 · ${prepared.workingTitle}`,
                    prepared.content,
                    creator,
                    prepared.tags,
                    {
                        difficulty: prepared.difficulty,
                        authoringMode: 'managed',
                        sourceMeta: prepared.sourceMeta,
                        pidNamespaceId: allocation.namespaceId,
                        managedAuthoring: {
                            workingTitle: prepared.workingTitle,
                            selectedMindmapNodeIds: prepared.selectedMindmapNodeIds,
                            metadataStatus: 'draft',
                            ...(prepared.pendingTrainingPlacement ? { pendingTrainingPlacement: prepared.pendingTrainingPlacement } : {}),
                        },
                        statementFormat: prepared.statementFormat,
                        ...(prepared.programmingStatement ? { programmingStatement: prepared.programmingStatement } : {}),
                        knowledgeNodeIds: prepared.selectedMindmapNodeIds,
                        ...(prepared.batchImport ? { batchImport: prepared.batchImport } : {}),
                    },
                    {
                        onAllocated: (allocatedDocId, allocatedDocumentId) => {
                            docId = allocatedDocId;
                            documentId = allocatedDocumentId;
                        },
                        onPersisted: (persistedDocId) => {
                            docId = persistedDocId;
                        },
                    },
                    managedProgrammingCreateAuthority,
                );
                const permits = (global.Hydro?.model as any)?.permits;
                await OplogModel.add({
                    type: 'problem.permit.grant',
                    domainId,
                    operator: creator,
                    problemId: docId,
                    targetUids: [authorUid],
                    role: 'author',
                    action: 'grant',
                    source: 'managed-draft-create',
                    result: 'attempt',
                    time: new Date(),
                } as any);
                if (authorUid === creator) {
                    if (typeof permits?.bootstrapManagedDraftAuthor !== 'function') {
                        throw new TypeError('permits.bootstrapManagedDraftAuthor is unavailable');
                    }
                    await permits.bootstrapManagedDraftAuthor(domainId, docId, creator, {
                        requestId: `managed-draft-create:${domainId}:${docId}:${creator}`,
                        note: 'managed draft creator',
                    });
                } else {
                    if (typeof permits?.bootstrapManagedDraftAuthorForAdmin !== 'function') {
                        throw new TypeError('permits.bootstrapManagedDraftAuthorForAdmin is unavailable');
                    }
                    authorAssignmentClaimRequestId = `problem-write:managed-draft-author-assignment:${domainId}:${docId}:${creator}:${new ObjectId().toHexString()}`;
                    authorAssignmentClaim = await ProblemModel.beginAuthorizedWriteClaim(
                        domainId,
                        docId,
                        actorUser!,
                        'managed-draft-author-assignment',
                        {
                            capability: 'publish',
                            requestId: authorAssignmentClaimRequestId,
                        },
                    );
                    await permits.bootstrapManagedDraftAuthorForAdmin(domainId, docId, authorUid, creator, {
                        requestId: `managed-draft-admin-create:${domainId}:${docId}:${creator}:${authorUid}`,
                        note: 'administrator pre-created managed draft',
                        writeClaimRequestId: authorAssignmentClaim.requestId,
                    });
                    if (!(await clearProblemWriteClaim(authorAssignmentClaim))) {
                        throw new Error(`problem write claim ownership lost before clear: ${authorAssignmentClaim.requestId}`);
                    }
                    authorAssignmentClaim = null;
                    authorAssignmentClaimRequestId = undefined;
                }
                logger.info(
                    'Managed draft created domain=%s pid=%d publicPid=%s actor=%d author=%d role=author action=grant result=success',
                    domainId,
                    docId,
                    publicPid,
                    creator,
                    authorUid,
                );
                return { docId, pid: publicPid };
            } catch (error) {
                logger.error(
                    'Managed draft create failed domain=%s pid=%s publicPid=%s actor=%d author=%d stage=create-or-author-grant error=%o',
                    domainId,
                    docId,
                    publicPid,
                    creator,
                    authorUid,
                    error,
                );
                if (docId !== null && documentId) {
                    let persisted: ProblemDoc | null;
                    try {
                        persisted = await document.coll.findOne(
                            {
                                _id: documentId,
                                domainId,
                                docType: document.TYPE_PROBLEM,
                                docId,
                                pid: publicPid,
                                owner: creator,
                                authoringMode: 'managed',
                            },
                            { projection: { _id: 1 } },
                        );
                    } catch (confirmationError) {
                        logger.error(
                            'Managed draft create outcome unknown domain=%s pid=%d publicPid=%s actor=%d author=%d documentId=%s stage=persist-confirm createError=%o confirmationError=%o',
                            domainId,
                            docId,
                            publicPid,
                            creator,
                            authorUid,
                            documentId,
                            error,
                            confirmationError,
                        );
                        throw new Error(
                            `managed draft creation outcome is unknown: domain=${domainId} pid=${docId} publicPid=${publicPid} stage=persist-confirm`,
                            { cause: new AggregateError([error, confirmationError]) },
                        );
                    }
                    if (!persisted) throw error;
                    try {
                        const cleanupManagedDraftCreation = (global.Hydro?.model as any)?.permits?.cleanupManagedDraftCreation;
                        if (typeof cleanupManagedDraftCreation !== 'function') {
                            throw new TypeError('permits.cleanupManagedDraftCreation is unavailable');
                        }
                        const cleanup = await cleanupManagedDraftCreation(domainId, docId, creator, {
                            requestId: `managed-draft-create-cleanup:${domainId}:${docId}:${creator}`,
                            authorUid,
                            documentId,
                            publicPid,
                            owner: creator,
                            writeClaimRequestId: authorAssignmentClaimRequestId,
                        });
                        await ProblemModel.deleteProblemDocumentUnchecked(domainId, docId, {
                            kind: 'managed-draft-creation-cleanup',
                            creator,
                            owner: creator,
                            documentId,
                            publicPid,
                            writeClaimRequestId: cleanup.writeClaimRequestId,
                        });
                    } catch (cleanupError) {
                        if (authorAssignmentClaim || authorAssignmentClaimRequestId) {
                            try {
                                const claimToMark =
                                    authorAssignmentClaim ||
                                    (await readActiveProblemWriteClaim(
                                        domainId,
                                        docId,
                                        authorAssignmentClaimRequestId!,
                                        creator,
                                        'managed-draft-author-assignment',
                                        'publish',
                                    ));
                                const marked = claimToMark ? await markProblemWriteClaimError(claimToMark, cleanupError) : false;
                                if (!marked) {
                                    logger.error(
                                        'Managed draft cleanup claim vanished domain=%s pid=%d actor=%d requestId=%s',
                                        domainId,
                                        docId,
                                        creator,
                                        authorAssignmentClaimRequestId || authorAssignmentClaim?.requestId,
                                    );
                                }
                            } catch (markerError) {
                                logger.error(
                                    'Managed draft cleanup failed and claim ERROR marker failed domain=%s pid=%d actor=%d requestId=%s markerError=%o',
                                    domainId,
                                    docId,
                                    creator,
                                    authorAssignmentClaimRequestId || authorAssignmentClaim?.requestId,
                                    markerError,
                                );
                            }
                        }
                        logger.error(
                            'Managed draft cleanup failed domain=%s pid=%d actor=%d createError=%o cleanupError=%o',
                            domainId,
                            docId,
                            creator,
                            error,
                            cleanupError,
                        );
                        throw new Error(`managed draft creation failed and cleanup failed: ${domainId}/${docId}`, {
                            cause: cleanupError,
                        });
                    }
                }
                throw error;
            }
        });
    }

    /** Bind one already-created batch draft to the exact approved training chapter immediately before publication. */
    static async setManagedProgrammingDraftTrainingPlacement(input: {
        domainId: string;
        docId: number;
        trainingId: ObjectId;
        chapterId: number;
        expectedStructureRevision: number;
        expectedBatchImportIdentity: string;
        actor: number;
        user: ProblemAclUser;
    }): Promise<ProblemDoc> {
        assertStructureRevision(input.expectedStructureRevision);
        if (input.user._id !== input.actor) {
            throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
        }
        return ProblemModel.withAuthorizedWriteClaim(
            input.domainId,
            input.docId,
            input.user,
            'managed-batch-training-placement',
            async (claim) => {
                const pdoc = await document.coll.findOne({
                    domainId: input.domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: input.docId,
                    problemKind: 'programming',
                    authoringMode: 'managed',
                    hidden: true,
                    structureRevision: input.expectedStructureRevision,
                    structureLockedAt: { $exists: false },
                    'managedAuthoring.metadataStatus': 'draft',
                    'batchImport.identity': input.expectedBatchImportIdentity,
                    'aclWriteClaim.requestId': claim.requestId,
                    'aclWriteClaim.actor': claim.actor,
                    'aclWriteClaim.operation': claim.operation,
                    'aclWriteClaim.capability': claim.capability,
                    'aclWriteClaim.state': 'active',
                });
                if (!pdoc?.sourceMeta || !pdoc.managedAuthoring) {
                    throw new ManagedProblemMetadataConflictError(localizedErrorText`批量导入草稿状态已变化`);
                }
                const placement = await validateManagedTrainingPlacement(input.domainId, pdoc.sourceMeta.template, {
                    trainingId: input.trainingId,
                    chapterId: input.chapterId,
                });
                if (!placement) throw new ManagedProblemMetadataConflictError(localizedErrorText`批量导入训练章节不存在`);
                const nextManagedAuthoring = { ...pdoc.managedAuthoring, pendingTrainingPlacement: placement };
                const updated = await document.coll.findOneAndUpdate(
                    {
                        domainId: input.domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: input.docId,
                        hidden: true,
                        structureRevision: input.expectedStructureRevision,
                        structureLockedAt: { $exists: false },
                        'managedAuthoring.metadataStatus': 'draft',
                        'batchImport.identity': input.expectedBatchImportIdentity,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': claim.capability,
                        'aclWriteClaim.state': 'active',
                    },
                    { $set: { managedAuthoring: nextManagedAuthoring } },
                    { returnDocument: 'after' },
                );
                if (!updated) throw new ProblemStructureConflictError(input.docId);
                await OplogModel.add({
                    type: 'problem.managed.batch-placement',
                    domainId: input.domainId,
                    operator: input.actor,
                    problemId: input.docId,
                    batchImportIdentity: input.expectedBatchImportIdentity,
                    trainingId: placement.trainingId,
                    chapterId: placement.chapterId,
                    revision: input.expectedStructureRevision,
                    result: 'success',
                    time: new Date(),
                } as any);
                return updated as ProblemDoc;
            },
            { capability: 'publish' },
        );
    }

    /**
     * Reveal one already-confirmed managed problem when an auto-hide contest
     * ends. A submission lock protects evaluated content and test data; it
     * must remain intact and must not block this visibility-only CAS.
     */
    static async autoRevealConfirmedManagedProgrammingProblem(input: {
        domainId: string;
        docId: number;
        contestId: ObjectId | string;
    }): Promise<ProblemDoc | null> {
        const contestId = String(input.contestId);
        const pdoc = await document.coll.findOne(
            {
                domainId: input.domainId,
                docType: document.TYPE_PROBLEM,
                docId: input.docId,
            },
            {
                projection: {
                    domainId: 1,
                    docId: 1,
                    pid: 1,
                    problemKind: 1,
                    authoringMode: 1,
                    hidden: 1,
                    lockHidden: 1,
                    archivedAt: 1,
                    knowledgeNodeIds: 1,
                    managedAuthoring: 1,
                    structureRevision: 1,
                    structureLockedAt: 1,
                    structureLockReason: 1,
                },
            },
        );
        if (!pdoc) throw new ProblemNotFoundError(input.domainId, input.docId);
        if (pdoc.authoringMode !== 'managed') throw new ValidationError('authoringMode');
        if (pdoc.hidden !== true) {
            logger.info(
                'Contest managed auto-reveal already public domain=%s contest=%s pid=%d stage=preflight result=noop',
                input.domainId,
                contestId,
                input.docId,
            );
            return pdoc as ProblemDoc;
        }
        if (pdoc.lockHidden) {
            logger.info(
                'Contest managed auto-reveal skipped locked-hidden problem domain=%s contest=%s pid=%d stage=preflight result=skipped',
                input.domainId,
                contestId,
                input.docId,
            );
            return null;
        }
        if (pdoc.archivedAt) {
            logger.warn(
                'Contest managed auto-reveal skipped archived problem domain=%s contest=%s pid=%d stage=preflight result=skipped',
                input.domainId,
                contestId,
                input.docId,
            );
            return null;
        }
        if (pdoc.managedAuthoring?.metadataStatus !== 'confirmed') {
            logger.warn(
                'Contest managed auto-reveal skipped unconfirmed problem domain=%s contest=%s pid=%d metadataStatus=%s stage=preflight result=manual-admin-publish-required',
                input.domainId,
                contestId,
                input.docId,
                pdoc.managedAuthoring?.metadataStatus || 'missing',
            );
            return null;
        }
        const knowledgeNodeIds = resolveProblemKnowledgeNodeIds(pdoc, `problem ${input.domainId}/${input.docId}`);
        const hasPublishedPublicNode = await hasProblemPublishedPublicMindmapNode(knowledgeNodeIds);
        if (!hasPublishedPublicNode) {
            logger.warn(
                'Contest managed auto-reveal skipped missing published public mindmap node domain=%s contest=%s pid=%d nodeCount=%d stage=preflight result=missing-public-mindmap-node',
                input.domainId,
                contestId,
                input.docId,
                knowledgeNodeIds.length,
            );
            return null;
        }
        assertStructureRevision(pdoc.structureRevision);
        const requestId = `contest-auto-unhide:${contestId}:${input.docId}:${pdoc.structureRevision}`;
        await OplogModel.add({
            type: 'problem.managed.contest-unhide',
            domainId: input.domainId,
            problemId: input.docId,
            contestId,
            revision: pdoc.structureRevision,
            action: 'unhide',
            result: 'attempt',
            requestId,
            time: new Date(),
        } as any);
        const revealed = (await document.coll.findOneAndUpdate(
            {
                domainId: input.domainId,
                docType: document.TYPE_PROBLEM,
                docId: input.docId,
                problemKind: 'programming',
                authoringMode: 'managed',
                hidden: true,
                lockHidden: { $ne: true },
                archivedAt: { $exists: false },
                structureRevision: pdoc.structureRevision,
                'managedAuthoring.metadataStatus': 'confirmed',
            },
            { $set: { hidden: false } },
            { returnDocument: 'after' },
        )) as ProblemDoc | null;
        if (!revealed) throw new ProblemStructureConflictError(input.docId);
        const revealPrevState: { hidden?: boolean; actor?: number } = { hidden: true, actor: 0 };
        bus.emit('problem/edit', revealed, requestId, revealPrevState);
        await OplogModel.add({
            type: 'problem.managed.contest-unhide',
            domainId: input.domainId,
            problemId: input.docId,
            contestId,
            revision: pdoc.structureRevision,
            action: 'unhide',
            result: 'success',
            requestId,
            time: new Date(),
        } as any);
        logger.info(
            'Contest managed auto-reveal completed domain=%s contest=%s pid=%d requestId=%s revision=%d structureLocked=%s stage=complete result=success',
            input.domainId,
            contestId,
            input.docId,
            requestId,
            pdoc.structureRevision,
            !!pdoc.structureLockedAt,
        );
        return revealed;
    }

    /**
     * Namespace-manager review metadata entrypoint.
     *
     * This intentionally excludes statement, evaluation configuration, files
     * and source facts. The selected mindmap nodes remain draft suggestions
     * until publication re-materializes the canonical tags.
     */
    static async updateManagedProgrammingReview(input: {
        domainId: string;
        docId: number;
        workingTitle: string;
        difficulty: number;
        selectedMindmapNodeIds: unknown;
        expectedStructureRevision: number;
        actor: number;
        user: ProblemAclUser;
        returnNote?: string;
    }): Promise<ProblemDoc> {
        const workingTitle = input.workingTitle.trim();
        if (!workingTitle) throw new ValidationError('workingTitle');
        if (!Number.isSafeInteger(input.difficulty) || input.difficulty < 0 || input.difficulty > 10) {
            throw new ValidationError('difficulty');
        }
        assertStructureRevision(input.expectedStructureRevision);
        if (!Array.isArray(input.selectedMindmapNodeIds)) throw new ValidationError('knowledgeNodeIds');
        const selectedMindmapNodeIds = input.selectedMindmapNodeIds.map((value) => String(value));
        const returnNote = input.returnNote?.trim();
        if (input.returnNote !== undefined && (!returnNote || returnNote.length > 1000)) {
            throw new ValidationError('returnNote', null, localizedErrorText`退回说明需为 1–1000 个字符`);
        }
        if (input.user._id !== input.actor) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
        const operation = returnNote ? 'managed-review-return' : 'managed-review-update';
        return ProblemModel.withAuthorizedWriteClaim(
            input.domainId,
            input.docId,
            input.user,
            operation,
            async (claim) => {
                const current = await document.coll.findOne(
                    {
                        domainId: input.domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: input.docId,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': 'metadata',
                        'aclWriteClaim.state': 'active',
                    },
                    {
                        projection: {
                            domainId: 1,
                            docId: 1,
                            pid: 1,
                            pidNamespaceId: 1,
                            difficulty: 1,
                            authoringMode: 1,
                            problemKind: 1,
                            hidden: 1,
                            archivedAt: 1,
                            structureRevision: 1,
                            structureLockedAt: 1,
                            knowledgeMapId: 1,
                            managedAuthoring: 1,
                            pidNamespaceReview: 1,
                        },
                    },
                );
                if (
                    !current ||
                    current.problemKind !== 'programming' ||
                    current.authoringMode !== 'managed' ||
                    current.hidden !== true ||
                    current.archivedAt ||
                    current.managedAuthoring?.metadataStatus !== 'draft'
                ) {
                    throw new ManagedProblemMetadataConflictError(localizedErrorText`题目不再是可审核的托管草稿`);
                }
                if (current.structureRevision !== input.expectedStructureRevision || current.structureLockedAt) {
                    throw new ProblemStructureConflictError(input.docId);
                }
                const managedAuthoring: NonNullable<ProblemDoc['managedAuthoring']> = {
                    ...current.managedAuthoring,
                    workingTitle,
                    selectedMindmapNodeIds: selectedMindmapNodeIds as any,
                    metadataStatus: 'draft',
                };
                const patch: Partial<ProblemDoc> = {
                    title: `待审核 · ${workingTitle}`,
                    difficulty: input.difficulty,
                    managedAuthoring,
                    knowledgeNodeIds: selectedMindmapNodeIds as any,
                    ...(returnNote
                        ? {
                              pidNamespaceReview: {
                                  note: returnNote,
                                  returnedBy: input.actor,
                                  returnedAt: new Date(),
                              },
                          }
                        : {}),
                };
                if (!current.pidNamespaceId) throw new TypeError(`managed draft ${input.domainId}/${input.docId} has no pidNamespaceId`);
                const before = {
                    workingTitle: current.managedAuthoring.workingTitle,
                    difficulty: current.difficulty,
                    selectedMindmapNodeIds: current.managedAuthoring.selectedMindmapNodeIds?.map(String) || [],
                };
                const after = {
                    workingTitle,
                    difficulty: input.difficulty,
                    selectedMindmapNodeIds,
                    returned: !!returnNote,
                };
                const auditId = await beginManagedNamespaceAudit({
                    type: returnNote ? 'problem.pid-namespace.review.return' : 'problem.pid-namespace.review.update',
                    operation: returnNote ? 'review.return' : 'review.update',
                    domainId: input.domainId,
                    namespaceId: current.pidNamespaceId,
                    actor: input.actor,
                    problemId: input.docId,
                    requestId: claim.requestId,
                    before,
                });
                let committed = false;
                let result: ProblemDoc;
                try {
                    result = await ProblemModel.editWithClaim(
                        claim,
                        patch,
                        {},
                        {
                            expectedStructureRevision: input.expectedStructureRevision,
                            requireExpectedStructureRevision: true,
                            user: input.user,
                        },
                    );
                    committed = true;
                    await finishManagedNamespaceAudit(auditId, 'success', after);
                } catch (error) {
                    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
                    if (committed) {
                        try {
                            await finishManagedNamespaceAudit(auditId, 'incomplete', after, {
                                reason: `review committed but audit finalization failed: ${reason}`,
                            });
                        } catch (auditError) {
                            throw new AggregateError([error, auditError], 'Managed namespace review committed but its audit could not be finalized');
                        }
                    } else {
                        try {
                            await finishManagedNamespaceAudit(auditId, 'rejected', null, { reason });
                        } catch (auditError) {
                            throw new AggregateError([error, auditError], 'Managed namespace review failed and its audit could not be finalized');
                        }
                    }
                    throw error;
                }
                logger.info(
                    'Managed namespace review completed domain=%s namespace=%s pid=%d actor=%d operation=%s requestId=%s result=success',
                    input.domainId,
                    current.pidNamespaceId || '-',
                    input.docId,
                    input.actor,
                    operation,
                    claim.requestId,
                );
                return result;
            },
            { capability: 'metadata', requiredPidNamespaceGrant: 'manager' },
        );
    }

    /**
     * System-admin-only correction before the first managed approval.
     *
     * The target PID is allocated from the canonical namespace service. The
     * old PID is deliberately not returned to any counter.
     */
    static async correctManagedProgrammingPidNamespace(input: {
        domainId: string;
        docId: number;
        targetPidNamespaceId: string;
        sourceMeta: unknown;
        expectedStructureRevision: number;
        actor: number;
        user: ProblemAclUser;
    }): Promise<ProblemDoc> {
        return withPidNamespaceBoundary(input.domainId, 'source-templates', async () => {
            assertStructureRevision(input.expectedStructureRevision);
            if (input.user._id !== input.actor || !ProblemModel.isProblemBankAdmin(input.user)) {
                throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
            }
            return ProblemModel.withAuthorizedWriteClaim(
                input.domainId,
                input.docId,
                input.user,
                'managed-namespace-correct',
                async (claim) => {
                    const current = await document.coll.findOne(
                        {
                            domainId: input.domainId,
                            docType: document.TYPE_PROBLEM,
                            docId: input.docId,
                            'aclWriteClaim.requestId': claim.requestId,
                            'aclWriteClaim.actor': claim.actor,
                            'aclWriteClaim.operation': claim.operation,
                            'aclWriteClaim.capability': 'metadata',
                            'aclWriteClaim.state': 'active',
                        },
                        {
                            projection: {
                                domainId: 1,
                                docId: 1,
                                pid: 1,
                                pidNamespaceId: 1,
                                problemKind: 1,
                                authoringMode: 1,
                                hidden: 1,
                                archivedAt: 1,
                                structureRevision: 1,
                                structureLockedAt: 1,
                                sourceMeta: 1,
                                tag: 1,
                                knowledgeMapId: 1,
                                knowledgeNodeIds: 1,
                                managedAuthoring: 1,
                            },
                        },
                    );
                    if (
                        !current ||
                        current.problemKind !== 'programming' ||
                        current.authoringMode !== 'managed' ||
                        current.hidden !== true ||
                        current.archivedAt ||
                        current.managedAuthoring?.metadataStatus !== 'draft'
                    ) {
                        throw new ManagedProblemMetadataConflictError(localizedErrorText`只有首次审核前的托管草稿可以纠正题号命名空间`);
                    }
                    if (!current.pidNamespaceId) throw new TypeError(`managed draft ${input.domainId}/${input.docId} has no pidNamespaceId`);
                    if (current.pidNamespaceId === input.targetPidNamespaceId) {
                        throw new ValidationError('targetPidNamespaceId', null, localizedErrorText`目标命名空间与当前命名空间相同`);
                    }
                    if (current.structureRevision !== input.expectedStructureRevision || current.structureLockedAt) {
                        throw new ProblemStructureConflictError(input.docId);
                    }
                    const correctionAuditId = await OplogModel.add({
                        type: 'problem.pid-namespace.problem.correct',
                        domainId: input.domainId,
                        namespaceId: input.targetPidNamespaceId,
                        operator: input.actor,
                        problemId: input.docId,
                        operation: 'problem.correct',
                        before: {
                            pid: current.pid,
                            pidNamespaceId: current.pidNamespaceId,
                            sourceMeta: current.sourceMeta,
                        },
                        after: null,
                        result: 'attempt',
                        requestId: claim.requestId,
                        time: new Date(),
                    } as any);
                    let committed = false;
                    let intendedAfter: {
                        pid: string;
                        pidNamespaceId: string;
                        sourceMeta: ManagedSourceMeta;
                    } | null = null;
                    try {
                        const allocation = await reservePidForNamespace({
                            domainId: input.domainId,
                            namespaceId: input.targetPidNamespaceId,
                            sourceMeta: input.sourceMeta,
                            user: input.user,
                            actor: input.actor,
                            requestId: `${claim.requestId}:pid`,
                        });
                        intendedAfter = {
                            pid: allocation.pid,
                            pidNamespaceId: allocation.namespaceId,
                            sourceMeta: allocation.sourceMeta,
                        };
                        await validateManagedTrainingPlacement(
                            input.domainId,
                            allocation.sourceMeta.template,
                            current.managedAuthoring.pendingTrainingPlacement,
                        );
                        const knowledge = await materializeKnowledgeMindmapTags(current.managedAuthoring.selectedMindmapNodeIds, {
                            required: false,
                            field: 'knowledgeNodeIds',
                        });
                        const sourceTags = deriveManagedSourceTags(allocation.sourceMeta, await listManagedSourceTemplates(input.domainId));
                        const tags = [...new Set([...sourceTags, ...knowledge.tags])];
                        const ddoc = await DomainModel.get(input.domainId);
                        if (!ddoc) throw localizeError(new NotFoundError(input.domainId), 'Resource {0} not found.', input.domainId);
                        const updated = await document.coll.findOneAndUpdate(
                            {
                                domainId: input.domainId,
                                docType: document.TYPE_PROBLEM,
                                docId: input.docId,
                                pid: current.pid,
                                pidNamespaceId: current.pidNamespaceId,
                                hidden: true,
                                archivedAt: { $exists: false },
                                structureRevision: input.expectedStructureRevision,
                                structureLockedAt: { $exists: false },
                                'managedAuthoring.metadataStatus': 'draft',
                                'aclWriteClaim.requestId': claim.requestId,
                                'aclWriteClaim.actor': claim.actor,
                                'aclWriteClaim.operation': claim.operation,
                                'aclWriteClaim.capability': 'metadata',
                                'aclWriteClaim.state': 'active',
                            },
                            {
                                $set: {
                                    pid: allocation.pid,
                                    sort: sortable(allocation.pid, ddoc.namespaces),
                                    pidNamespaceId: allocation.namespaceId,
                                    sourceMeta: allocation.sourceMeta,
                                    tag: tags,
                                    knowledgeNodeIds: knowledge.nodeIds,
                                    'managedAuthoring.selectedMindmapNodeIds': knowledge.nodeIds,
                                },
                                $unset: { knowledgeMapId: '' },
                                $inc: { structureRevision: 1 },
                            },
                            { returnDocument: 'after' },
                        );
                        if (!updated) throw new ProblemStructureConflictError(input.docId);
                        committed = true;
                        const finalized = await OplogModel.coll.updateOne(
                            { _id: correctionAuditId, result: 'attempt' },
                            {
                                $set: {
                                    result: 'success',
                                    after: intendedAfter,
                                    completedAt: new Date(),
                                },
                            },
                        );
                        if (finalized.matchedCount !== 1) {
                            throw new Error(`PID namespace correction audit ${correctionAuditId.toHexString()} could not be finalized`);
                        }
                        logger.info(
                            'Managed PID namespace correction completed domain=%s pid=%d actor=%d oldPublicPid=%s oldNamespace=%s newPublicPid=%s newNamespace=%s requestId=%s result=success',
                            input.domainId,
                            input.docId,
                            input.actor,
                            current.pid,
                            current.pidNamespaceId,
                            allocation.pid,
                            allocation.namespaceId,
                            claim.requestId,
                        );
                        const correctionPrevState: { hidden?: boolean; actor?: number } = { hidden: true, actor: claim.actor };
                        bus.emit('problem/edit', updated, claim.requestId, correctionPrevState);
                        return updated;
                    } catch (error) {
                        const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
                        let finalized;
                        try {
                            finalized = await OplogModel.coll.updateOne(
                                { _id: correctionAuditId, result: committed ? { $in: ['attempt', 'success'] } : 'attempt' },
                                {
                                    $set: {
                                        result: committed ? 'incomplete' : 'rejected',
                                        reason,
                                        ...(committed ? { after: intendedAfter } : {}),
                                        completedAt: new Date(),
                                    },
                                },
                            );
                        } catch (auditError) {
                            throw new AggregateError(
                                [error, auditError],
                                committed
                                    ? `PID namespace correction committed but audit ${correctionAuditId.toHexString()} could not be finalized`
                                    : `PID namespace correction failed and audit ${correctionAuditId.toHexString()} could not be finalized`,
                            );
                        }
                        if (finalized.matchedCount !== 1) {
                            throw new AggregateError(
                                [error],
                                committed
                                    ? `PID namespace correction committed but audit ${correctionAuditId.toHexString()} could not be finalized`
                                    : `PID namespace correction failed and audit ${correctionAuditId.toHexString()} could not be finalized`,
                            );
                        }
                        if (committed) {
                            logger.error(
                                'Managed PID namespace correction committed with incomplete finalization domain=%s pid=%d actor=%d requestId=%s error=%o',
                                input.domainId,
                                input.docId,
                                input.actor,
                                claim.requestId,
                                error,
                            );
                        }
                        throw error;
                    }
                },
                { capability: 'metadata' },
            );
        });
    }

    /** The only service allowed to confirm metadata, attach training, and finalize managed-draft visibility. */
    static async publishManagedProgrammingProblem(input: {
        domainId: string;
        docId: number;
        formalTitle: string;
        difficulty: number;
        expectedStructureRevision: number;
        actor: number;
        user: ProblemAclUser;
        /** Confirm metadata and training placement without exposing the problem. */
        finalHidden?: boolean;
        pendingContributionsConfirmed?: boolean;
        pendingContributionFingerprint?: string;
        selectedMindmapNodeIds?: unknown;
    }): Promise<ManagedProgrammingPublicationResult> {
        const formalTitle = input.formalTitle.trim();
        if (!formalTitle) throw new ValidationError('formalTitle');
        if (!Number.isSafeInteger(input.difficulty) || input.difficulty < 0 || input.difficulty > 10) {
            throw new ValidationError('difficulty');
        }
        assertStructureRevision(input.expectedStructureRevision);
        if (input.finalHidden !== undefined && typeof input.finalHidden !== 'boolean') throw new ValidationError('finalHidden');
        const rawSelectedNodes = input.selectedMindmapNodeIds;
        if (rawSelectedNodes !== undefined && !Array.isArray(rawSelectedNodes)) {
            throw new ValidationError('knowledgeNodeIds');
        }
        const overrideSelectedMindmapNodeIds = Array.isArray(rawSelectedNodes)
            ? rawSelectedNodes.map((value) => String(value))
            : undefined;
        if (input.user._id !== input.actor) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
        const requestId = `problem-write:managed-review-publish:${input.domainId}:${input.docId}:${new ObjectId().toHexString()}`;
        const auditSnapshot = await document.coll.findOne(
            { domainId: input.domainId, docType: document.TYPE_PROBLEM, docId: input.docId },
            {
                projection: {
                    docId: 1,
                    pidNamespaceId: 1,
                    title: 1,
                    difficulty: 1,
                    hidden: 1,
                    managedAuthoring: 1,
                },
            },
        );
        if (!auditSnapshot?.pidNamespaceId) {
            throw new TypeError(`managed draft ${input.domainId}/${input.docId} has no pidNamespaceId`);
        }
        const publicationAuditId = await beginManagedNamespaceAudit({
            type: 'problem.managed.publish',
            operation: 'review.publish',
            domainId: input.domainId,
            namespaceId: auditSnapshot.pidNamespaceId,
            actor: input.actor,
            problemId: input.docId,
            requestId,
            before: {
                title: auditSnapshot.title,
                difficulty: auditSnapshot.difficulty,
                hidden: auditSnapshot.hidden,
                metadataStatus: auditSnapshot.managedAuthoring?.metadataStatus,
                selectedMindmapNodeIds: auditSnapshot.managedAuthoring?.selectedMindmapNodeIds?.map(String) || [],
            },
        });
        let publicationAuditFinalized = false;
        let finalization: {
            requestId: string;
            publicPid: string;
            namespaceId: string;
            approvedAt: Date;
            trainingId?: ObjectId;
            chapterId?: number;
            verifierUids: number[];
            verifierCleanup: 'pending' | 'success' | 'failed';
            pdoc: ProblemDoc;
        } | null = null;
        const incompleteStages: ManagedProgrammingPublicationFinalizationStage[] = [];
        let published: ProblemDoc;
        try {
            published = await ProblemModel.withAuthorizedWriteClaim(
                input.domainId,
                input.docId,
                input.user,
                'managed-review-publish',
                async (claim) => {
                    const pdoc = await document.coll.findOne(
                        {
                            domainId: input.domainId,
                            docType: document.TYPE_PROBLEM,
                            docId: input.docId,
                            'aclWriteClaim.requestId': claim.requestId,
                            'aclWriteClaim.actor': claim.actor,
                            'aclWriteClaim.operation': claim.operation,
                            'aclWriteClaim.capability': 'publish',
                            'aclWriteClaim.state': 'active',
                        },
                        {
                            projection: {
                                domainId: 1,
                                docId: 1,
                                pid: 1,
                                problemKind: 1,
                                authoringMode: 1,
                                pidNamespaceId: 1,
                                hidden: 1,
                                title: 1,
                                archivedAt: 1,
                                sourceMeta: 1,
                                managedAuthoring: 1,
                                knowledgeMapId: 1,
                                content: 1,
                                statementFormat: 1,
                                programmingStatement: 1,
                                config: 1,
                                data: 1,
                                codeEvaluationStatus: 1,
                                structureRevision: 1,
                                structureLockedAt: 1,
                            },
                        },
                    );
                    if (
                        !pdoc ||
                        pdoc.problemKind !== 'programming' ||
                        pdoc.authoringMode !== 'managed' ||
                        pdoc.hidden !== true ||
                        pdoc.archivedAt ||
                        !['draft', 'confirmed'].includes(pdoc.managedAuthoring?.metadataStatus || '')
                    ) {
                        throw new ManagedProblemMetadataConflictError(localizedErrorText`题目不再是可发布的托管草稿`);
                    }
                    if (!pdoc.pidNamespaceId || pdoc.pidNamespaceId !== auditSnapshot.pidNamespaceId) {
                        throw new ManagedProblemMetadataConflictError(localizedErrorText`题目命名空间已变化，请刷新后重试`);
                    }
                    const isConfirmedRepublish = pdoc.managedAuthoring.metadataStatus === 'confirmed';
                    const currentTitle = String(pdoc.title || '').trim();
                    if (isConfirmedRepublish && formalTitle !== currentTitle) {
                        throw new ValidationError('formalTitle', null, localizedErrorText`重新公开不能改正式标题。题库管理员请到题目编辑页更正。`);
                    }
                    if (isConfirmedRepublish && overrideSelectedMindmapNodeIds !== undefined) {
                        const currentNodeIds = (pdoc.managedAuthoring.selectedMindmapNodeIds || []).map(String);
                        const sameNodes =
                            overrideSelectedMindmapNodeIds.length === currentNodeIds.length &&
                            overrideSelectedMindmapNodeIds.every((id, idx) => id === currentNodeIds[idx]);
                        if (!sameNodes) {
                            throw new ValidationError('knowledgeNodeIds');
                        }
                    }
                    const nextTitle = isConfirmedRepublish ? currentTitle : formalTitle;
                    if (pdoc.structureRevision !== input.expectedStructureRevision || (!isConfirmedRepublish && pdoc.structureLockedAt)) {
                        throw new ProblemStructureConflictError(input.docId);
                    }
                    let prepared: Awaited<ReturnType<typeof prepareManagedProblemPublication>>;
                    try {
                        const candidatePdoc =
                            overrideSelectedMindmapNodeIds !== undefined
                                ? {
                                      ...pdoc,
                                      managedAuthoring: {
                                          ...pdoc.managedAuthoring,
                                          selectedMindmapNodeIds: overrideSelectedMindmapNodeIds as any,
                                      },
                                  }
                                : pdoc;
                        prepared = await prepareManagedProblemPublication(input.domainId, candidatePdoc, input.user, {
                            requirePublished: input.finalHidden !== true,
                        });
                        if (input.finalHidden !== true) {
                            await assertProblemHasPublishedPublicMindmapNode(prepared.selectedMindmapNodeIds, {
                                docId: input.docId,
                                pid: pdoc.pid,
                            });
                        }
                    } catch (error) {
                        const validation = managedValidationContext(pdoc.sourceMeta, pdoc.managedAuthoring?.pendingTrainingPlacement);
                        logger.warn(
                            'Managed publish validation rejected domain=%s pid=%d publicPid=%s actor=%d template=%o training=%o chapter=%o stage=publish-validate error=%o',
                            input.domainId,
                            input.docId,
                            pdoc.pid,
                            input.actor,
                            validation.template,
                            validation.trainingId,
                            validation.chapterId,
                            error,
                        );
                        throw error;
                    }
                    try {
                        if (typeof pdoc.content !== 'string' || !pdoc.content.trim()) {
                            throw new ValidationError('content', null, localizedErrorText`发布前必须填写题面正文`);
                        }
                        if (pdoc.statementFormat !== 'structured-v1' && pdoc.statementFormat !== 'legacy-import-v1' && !isConfirmedRepublish) {
                            throw new ValidationError('statementFormat', null, localizedErrorText`新托管题发布前必须完成结构化题面`);
                        }
                        assertStructureRevision(pdoc.structureRevision);
                        assertPublishableProblem({
                            domainId: input.domainId,
                            docId: input.docId,
                            publicPid: pdoc.pid,
                            actor: input.actor,
                            problemKind: pdoc.problemKind,
                            codeEvaluationStatus: pdoc.codeEvaluationStatus,
                            structureRevision: pdoc.structureRevision,
                            config: pdoc.config,
                            data: pdoc.data,
                            statementFormat: pdoc.statementFormat,
                            programmingStatement: pdoc.programmingStatement,
                            content: pdoc.content,
                        });
                        assertProgrammingTestcasesConfiguredWithTrace(
                            {
                                domainId: input.domainId,
                                docId: input.docId,
                                pid: pdoc.pid,
                                problemKind: pdoc.problemKind,
                                codeEvaluationStatus: pdoc.codeEvaluationStatus,
                                structureRevision: pdoc.structureRevision,
                                config: pdoc.config,
                                data: pdoc.data,
                            },
                            { actor: input.actor, stage: 'publish-explicit-testpoints' },
                        );
                    } catch (error) {
                        logger.warn(
                            'Managed publish readiness rejected domain=%s pid=%d publicPid=%s actor=%d stage=publish-readiness result=denied error=%o',
                            input.domainId,
                            input.docId,
                            pdoc.pid,
                            input.actor,
                            error,
                        );
                        throw error;
                    }
                    const verifierUids = await prepareManagedPublish(claim, input);
                    const approvedAt = new Date();
                    const managedAuthoring: NonNullable<ProblemDoc['managedAuthoring']> = {
                        workingTitle: pdoc.managedAuthoring.workingTitle,
                        selectedMindmapNodeIds: prepared.selectedMindmapNodeIds,
                        metadataStatus: 'confirmed',
                        approvedBy: isConfirmedRepublish ? pdoc.managedAuthoring.approvedBy : input.actor,
                        approvedAt: isConfirmedRepublish ? pdoc.managedAuthoring.approvedAt : approvedAt,
                    };
                    const liveCommitted = await withLivePidNamespaceGrant(claim, async () => {
                        let committed: ProblemDoc;
                        try {
                            committed = await commitManagedProblemPublication({
                                domainId: input.domainId,
                                docId: input.docId,
                                claim: { requestId: claim.requestId, actor: claim.actor, operation: claim.operation, capability: 'publish' },
                                title: nextTitle,
                                difficulty: input.difficulty,
                                tags: prepared.tags,
                                knowledgeNodeIds: prepared.selectedMindmapNodeIds,
                                sourceMeta: prepared.sourceMeta,
                                managedAuthoring,
                                expectedMetadataStatus: pdoc.managedAuthoring.metadataStatus,
                                expectedStructureRevision: input.expectedStructureRevision,
                                finalHidden: input.finalHidden === true,
                                pendingTrainingPlacement: prepared.pendingTrainingPlacement,
                            });
                        } catch (error) {
                            if (!(error instanceof ManagedProblemPublicationCommittedError)) throw error;
                            committed = error.pdoc;
                            incompleteStages.push('persistence-session-finalization');
                            logger.error(
                                'Managed publish committed but persistence session finalization failed domain=%s pid=%d publicPid=%s actor=%d requestId=%s publicationState=committed_with_error stage=persistence-session-finalization error=%o',
                                input.domainId,
                                input.docId,
                                pdoc.pid,
                                input.actor,
                                claim.requestId,
                                error,
                            );
                        }
                        finalization = {
                            requestId: claim.requestId,
                            publicPid: pdoc.pid,
                            namespaceId: pdoc.pidNamespaceId!,
                            approvedAt,
                            trainingId: prepared.pendingTrainingPlacement?.trainingId,
                            chapterId: prepared.pendingTrainingPlacement?.chapterId,
                            verifierUids,
                            verifierCleanup: 'pending',
                            pdoc: committed,
                        };
                        try {
                            await finalizeManagedPublishAcl(claim, verifierUids);
                            finalization.verifierCleanup = 'success';
                        } catch (error) {
                            finalization.verifierCleanup = 'failed';
                            incompleteStages.push('verifier-cleanup');
                            logger.error(
                                'Managed publish committed but verifier cleanup failed domain=%s pid=%d publicPid=%s actor=%d requestId=%s targets=%o publicationState=committed_with_error stage=verifier-cleanup error=%o',
                                input.domainId,
                                input.docId,
                                pdoc.pid,
                                input.actor,
                                claim.requestId,
                                verifierUids,
                                error,
                            );
                        }
                        return committed;
                    });
                    if (!liveCommitted) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
                    return liveCommitted;
                },
                { capability: 'publish', requiredPidNamespaceGrant: 'manager', requestId },
            );
        } catch (error) {
            const committed = finalization as NonNullable<typeof finalization> | null;
            if (!committed?.pdoc) {
                const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
                try {
                    await finishManagedNamespaceAudit(publicationAuditId, 'rejected', null, { reason });
                    publicationAuditFinalized = true;
                } catch (auditError) {
                    throw new AggregateError([error, auditError], 'Managed publication failed and its audit could not be finalized');
                }
                throw error;
            }
            published = committed.pdoc;
            incompleteStages.push('publication-claim-finalization');
            logger.error(
                'Managed publish committed but publication claim finalization failed domain=%s pid=%d publicPid=%s actor=%d requestId=%s publicationState=committed_with_error stage=publication-claim-finalization error=%o',
                input.domainId,
                input.docId,
                committed.publicPid,
                input.actor,
                committed.requestId,
                error,
            );
        }
        if (!finalization) throw new Error(`managed publication finalization context missing: ${input.domainId}/${input.docId}`);
        const context = finalization as NonNullable<typeof finalization>;
        const verifierCleanupRequestId = `${context.requestId}:clear-verifiers`;
        try {
            const publishPrevState: { hidden?: boolean; actor?: number } = { hidden: true, actor: input.actor };
            await parallelAllSettled('problem/edit', published, context.requestId, publishPrevState);
        } catch (error) {
            incompleteStages.push('edit-observers');
            logger.error(
                'Managed publish committed but edit observers failed domain=%s pid=%d publicPid=%s actor=%d requestId=%s publicationState=committed_with_error stage=edit-observers error=%o',
                input.domainId,
                input.docId,
                context.publicPid,
                input.actor,
                context.requestId,
                error,
            );
        }
        try {
            await finishManagedNamespaceAudit(
                publicationAuditId,
                incompleteStages.length ? 'incomplete' : 'success',
                {
                    title: formalTitle,
                    difficulty: input.difficulty,
                    hidden: input.finalHidden === true,
                    metadataStatus: 'confirmed',
                    selectedMindmapNodeIds: context.pdoc.managedAuthoring?.selectedMindmapNodeIds?.map(String) || [],
                },
                {
                    approvedAt: context.approvedAt,
                    trainingId: context.trainingId,
                    chapterId: context.chapterId,
                    verifierCleanup: context.verifierCleanup,
                    verifierCleanupRequestId,
                    incompleteStages: [...incompleteStages],
                },
            );
            publicationAuditFinalized = true;
        } catch (error) {
            incompleteStages.push('success-audit');
            if (!publicationAuditFinalized) {
                try {
                    await finishManagedNamespaceAudit(
                        publicationAuditId,
                        'incomplete',
                        {
                            title: formalTitle,
                            difficulty: input.difficulty,
                            hidden: input.finalHidden === true,
                            metadataStatus: 'confirmed',
                            selectedMindmapNodeIds: context.pdoc.managedAuthoring?.selectedMindmapNodeIds?.map(String) || [],
                        },
                        {
                            reason: `publication committed but audit finalization failed: ${
                                error instanceof Error ? `${error.name}: ${error.message}` : String(error)
                            }`,
                            incompleteStages: [...incompleteStages],
                        },
                    );
                    publicationAuditFinalized = true;
                } catch (auditError) {
                    logger.error(
                        'Managed publish incomplete audit also failed domain=%s pid=%d actor=%d requestId=%s stage=success-audit-recovery error=%o',
                        input.domainId,
                        input.docId,
                        input.actor,
                        context.requestId,
                        auditError,
                    );
                }
            }
            logger.error(
                'Managed publish committed but final audit failed domain=%s pid=%d publicPid=%s actor=%d requestId=%s training=%s chapter=%s approvedAt=%s publicationState=committed_with_error stage=success-audit error=%o',
                input.domainId,
                input.docId,
                context.publicPid,
                input.actor,
                context.requestId,
                context.trainingId,
                context.chapterId,
                context.approvedAt.toISOString(),
                error,
            );
        }
        const state = incompleteStages.length ? 'committed_with_error' : 'published';
        logger.info(
            'Managed publish completed domain=%s pid=%d publicPid=%s actor=%d requestId=%s training=%s chapter=%s finalHidden=%s verifierCleanup=%s incompleteStages=%o result=%s',
            input.domainId,
            input.docId,
            context.publicPid,
            input.actor,
            context.requestId,
            context.trainingId,
            context.chapterId,
            input.finalHidden === true,
            context.verifierCleanup,
            incompleteStages,
            state,
        );
        return { state, pdoc: published, requestId: context.requestId, incompleteStages };
    }

    static createProblemByKind(
        kind: ProblemKind,
        domainId: string,
        pid: string,
        title: string,
        content: string,
        owner: number,
        tag: string[] = [],
        options: Omit<ProblemCreateOptions, 'problemKind'> = {},
        hooks: ProblemCreateHooks = {},
        programmingCreateAuthority?: typeof managedProgrammingCreateAuthority,
    ) {
        const problemKind = parseProblemKind(kind);
        assertManagedProgrammingCreateBoundary(problemKind, programmingCreateAuthority, {
            domainId,
            pid,
            owner,
            entry: 'createProblemByKind',
        });
        return ProblemModel.add(
            domainId,
            pid,
            title,
            content,
            owner,
            tag,
            {
                ...options,
                problemKind,
            },
            hooks,
            programmingCreateAuthority,
        );
    }

    /**
     * Server-side programming ingestion that is not a teacher managed draft.
     * Callers still bind one public knowledge map. File writes stay on the raw
     * testdata entries because authoringMode is not set.
     */
    static addTrustedProgrammingProblem(
        domainId: string,
        pid: string = '',
        title: string,
        content: string,
        owner: number,
        tag: string[] = [],
        options: TrustedProgrammingCreateOptions = {},
    ) {
        return ProblemModel.add(
            domainId,
            pid,
            title,
            content,
            owner,
            tag,
            {
                problemKind: 'programming',
                ...(options.knowledgeMapId ? { knowledgeMapId: options.knowledgeMapId } : {}),
                ...(options.knowledgeNodeIds !== undefined ? { knowledgeNodeIds: options.knowledgeNodeIds } : {}),
                ...(options.difficulty ? { difficulty: options.difficulty } : {}),
            },
            {},
            managedProgrammingCreateAuthority,
        );
    }

    /** Fixed bootstrap-only exception for a fresh system domain. */
    static async createBuiltinWelcomeProblem(content: string) {
        return ProblemModel.addTrustedProgrammingProblem('system', 'P1000', 'A+B Problem', content, 1, ['系统测试'], {
            knowledgeNodeIds: [],
        });
    }

    private static async materializeStartedContainerLock(domainId: string, pid: number): Promise<boolean> {
        if (!(await hasStartedProblemContainer(domainId, pid))) return false;
        const now = new Date();
        await document.coll.updateOne(
            {
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: pid,
                problemKind: { $exists: true },
                structureLockedAt: { $exists: false },
            },
            {
                $set: {
                    structureLockedAt: now,
                    structureLockReason: 'container_started',
                },
                $inc: { structureRevision: 1 },
            },
        );
        return true;
    }

    /** Canonical knowledge edits are non-structural and remain available after publication. */
    static async assertProgrammingTagNormalizationUnlocked(domainId: string, pid: number): Promise<void> {
        const pdoc = await document.coll.findOne(
            { domainId, docType: document.TYPE_PROBLEM, docId: pid },
            { projection: { problemKind: 1, authoringMode: 1, structureLockedAt: 1, archivedAt: 1 } },
        );
        if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
        if (pdoc.problemKind !== undefined) parseProblemKind(pdoc.problemKind);
        if (pdoc.archivedAt) throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能修改标签`);
    }

    /** Shared preview entrypoint for non-UI clients; all canonical rules stay in one model path. */
    static previewProgrammingTagNormalization(input: Parameters<typeof previewProgrammingTagNormalization>[0]) {
        return previewProgrammingTagNormalization(input);
    }

    static async applyProgrammingTagNormalization(input: {
        domainId: string;
        pid: number;
        user: ProblemAclUser;
        targetKnowledgeMapId?: unknown;
        selectedNodeIds: unknown;
        previewFingerprint: string;
    }) {
        return ProblemModel.withAuthorizedWriteClaim(
            input.domainId,
            input.pid,
            input.user,
            'programming-tag-normalize',
            async (claim) => {
                const current = await document.coll.findOne(
                    {
                        domainId: input.domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: input.pid,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': claim.capability,
                        'aclWriteClaim.state': 'active',
                    },
                    {
                        projection: {
                            domainId: 1,
                            docId: 1,
                            pid: 1,
                            problemKind: 1,
                            authoringMode: 1,
                            'managedAuthoring.selectedMindmapNodeIds': 1,
                            tag: 1,
                            knowledgeMapId: 1,
                            knowledgeNodeIds: 1,
                            hidden: 1,
                            schoolBank: 1,
                            structureRevision: 1,
                            structureLockedAt: 1,
                            archivedAt: 1,
                        },
                    },
                );
                if (!current) throw new Error(`problem write claim ownership lost before tag normalization: ${claim.requestId}`);
                const problemKind = current.problemKind === undefined ? 'programming' : parseProblemKind(current.problemKind);
                if (current.archivedAt) throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能修改标签`);
                const requiresPublishedPublicNode = current.hidden !== true || isProblemInSchoolBankDoc(current);
                const allowEmpty = !requiresPublishedPublicNode && current.authoringMode !== 'managed';
                const preview = await previewProgrammingTagNormalization({
                    domainId: input.domainId,
                    docId: input.pid,
                    problemKind,
                    structureRevision: current.structureRevision,
                    currentTags: current.tag || [],
                    currentKnowledgeMapId: current.knowledgeMapId,
                    currentKnowledgeNodeIds: resolveProblemKnowledgeNodeIds(current, `problem ${input.domainId}/${input.pid}`),
                    targetKnowledgeMapId: input.targetKnowledgeMapId,
                    selectedNodeIds: input.selectedNodeIds,
                    actor: input.user,
                    allowEmpty,
                    requirePublished: requiresPublishedPublicNode,
                });
                if (requiresPublishedPublicNode) {
                    await assertProblemHasPublishedPublicMindmapNode(preview.selectedNodeIds, {
                        docId: input.pid,
                        pid: current.pid,
                        message: localizedErrorText`已公开或已共享到学校题库的题目至少需要保留 1 个已发布公共知识导图节点`,
                    });
                }
                if (preview.fingerprint !== input.previewFingerprint) {
                    logger.warn(
                        'Programming tag normalization rejected domain=%s pid=%s docId=%d actor=%d stage=confirm result=stale-preview oldTagCount=%d sourceTagCount=%d selectedNodeCount=%d addedTagCount=%d removedTagCount=%d revision=%s',
                        input.domainId,
                        current.pid || `P${current.docId}`,
                        current.docId,
                        input.user._id,
                        current.tag?.length || 0,
                        preview.sourceTags.length,
                        preview.selectedNodeIds.length,
                        preview.addedTags.length,
                        preview.removedTags.length,
                        current.structureRevision ?? 'legacy',
                    );
                    throw new ProblemTagConflictError(input.pid);
                }
                const tagPatch: Record<string, unknown> = {
                    tag: preview.nextTags,
                    knowledgeNodeIds: preview.selectedNodeIds,
                    ...(current.authoringMode === 'managed' ? { 'managedAuthoring.selectedMindmapNodeIds': preview.selectedNodeIds } : {}),
                };
                const result = await commitProblemWriteClaimUpdate(claim, tagPatch as Partial<ProblemDoc>, { knowledgeMapId: '' }, 'tag', {
                    expectedTag: current.tag || [],
                });
                if (!result) throw new ProblemTagConflictError(input.pid);
                logger.info(
                    'Programming tag normalization succeeded domain=%s pid=%s docId=%d actor=%d stage=commit result=success oldTagCount=%d sourceTagCount=%d selectedNodeCount=%d addedTagCount=%d removedTagCount=%d revision=%s sourceTags=%o addedTags=%o removedTags=%o',
                    input.domainId,
                    current.pid || `P${current.docId}`,
                    current.docId,
                    input.user._id,
                    current.tag?.length || 0,
                    preview.sourceTags.length,
                    preview.selectedNodeIds.length,
                    preview.addedTags.length,
                    preview.removedTags.length,
                    current.structureRevision ?? 'legacy',
                    preview.sourceTags,
                    preview.addedTags,
                    preview.removedTags,
                );
                await OplogModel.add({
                    type: 'problem.tag.contribution',
                    domainId: input.domainId,
                    operator: input.user._id,
                    problemId: input.pid,
                    requestId: claim.requestId,
                    knowledgeMapIds: (preview.knowledgeMapIds || []).map((id) => id.toHexString()),
                    selectedNodeIds: preview.selectedNodeIds,
                    result: 'success',
                    time: new Date(),
                } as any);
                const tagPrevState: { hidden?: boolean; actor?: number } = { hidden: current.hidden, actor: claim.actor };
                bus.emit('problem/edit', result, claim.requestId, tagPrevState);
                return { pdoc: result, preview };
            },
            { capability: 'tag' },
        );
    }

    /**
     * Transfer problem ownership (`pdoc.owner`) to an assignable virtual account
     * or back to a valid active real account. Strictly `PRIV_EDIT_SYSTEM` only.
     * For managed problems (`authoringMode: 'managed'`), preserves `problem.permits(role='author')`.
     */
    static async setVirtualOwner(
        domainId: string,
        docId: number,
        input: {
            targetUid: number | string;
            actor: ProblemAclUser;
            expectedRevision?: number;
        },
    ): Promise<{
        pdoc: ProblemDoc;
        owner: number;
        ownerName: string;
        virtualOwner: VirtualAccountSummary | null;
        structureRevision: number | null;
    }> {
        if (!input?.actor || !input.actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
        }
        const rawTargetUid =
            typeof input.targetUid === 'string' && /^[1-9]\d*$/.test(input.targetUid.trim())
                ? Number(input.targetUid.trim())
                : input.targetUid;
        if (typeof rawTargetUid !== 'number' || !Number.isSafeInteger(rawTargetUid) || rawTargetUid < 2) {
            throw new ValidationError('targetUid', null, localizedErrorText`目标归属账号 UID 无效`);
        }
        if (input.expectedRevision !== undefined) {
            assertStructureRevision(input.expectedRevision);
        }

        const virtualAccountModel =
            ((global as any).Hydro?.model?.virtualAccount as typeof import('./virtual-account').default | undefined) ||
            (require('./virtual-account') as typeof import('./virtual-account')).default;
        const targetUser = (await db.collection('user').findOne(
            { _id: rawTargetUid },
            { projection: { _id: 1, uname: 1, priv: 1, isVirtual: 1, virtualDisabledAt: 1, bio: 1, isTemporary: 1 } },
        )) as { _id: number; uname?: string; priv?: number; isVirtual?: boolean; isTemporary?: boolean } | null;
        if (!targetUser) {
            throw new ValidationError('targetUid', null, localizedErrorText`目标归属账号不存在`);
        }
        let virtualOwner: VirtualAccountSummary | null = null;
        if (virtualAccountModel.isVirtualAccountDoc(targetUser)) {
            const view = await virtualAccountModel.requireAssignableVirtualAccount(rawTargetUid, 'targetUid');
            virtualOwner = virtualAccountModel.toVirtualAccountSummary(view);
        } else {
            if (targetUser.isTemporary === true) {
                throw new ValidationError('targetUid', null, localizedErrorText`临时考试账号不能作为题目归属账号`);
            }
            const priv = typeof targetUser.priv === 'number' ? targetUser.priv : 0;
            if ((priv & PRIV.PRIV_USER_PROFILE) === 0) {
                throw new ValidationError('targetUid', null, localizedErrorText`目标真实账号不可用或已被禁用`);
            }
        }

        return await ProblemModel.withAuthorizedWriteClaim(
            domainId,
            docId,
            input.actor,
            'problem-virtual-owner',
            async (claim) => {
                const current = await document.coll.findOne(
                    {
                        domainId,
                        docType: document.TYPE_PROBLEM,
                        docId,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': claim.capability,
                        'aclWriteClaim.state': 'active',
                    },
                    {
                        projection: {
                            domainId: 1,
                            docId: 1,
                            pid: 1,
                            owner: 1,
                            hidden: 1,
                            authoringMode: 1,
                            archivedAt: 1,
                            structureRevision: 1,
                        },
                    },
                );
                if (!current) throw new Error(`problem write claim ownership lost before virtual-owner transfer: ${claim.requestId}`);
                if (current.archivedAt) {
                    throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能转移归属`);
                }
                const hasNumericRevision = typeof current.structureRevision === 'number' && Number.isSafeInteger(current.structureRevision);
                if (hasNumericRevision) {
                    if (input.expectedRevision === undefined) {
                        throw new ValidationError('expectedRevision', null, localizedErrorText`缺少题目版本号，请刷新页面后重试`);
                    }
                    if (current.structureRevision !== input.expectedRevision) {
                        throw new ProblemStructureConflictError(docId);
                    }
                } else if (input.expectedRevision !== undefined) {
                    throw new ProblemStructureConflictError(docId);
                }

                const filter: Record<string, unknown> = {
                    domainId,
                    docType: document.TYPE_PROBLEM,
                    docId,
                    owner: current.owner,
                    archivedAt: { $exists: false },
                    'aclWriteClaim.requestId': claim.requestId,
                    'aclWriteClaim.actor': claim.actor,
                    'aclWriteClaim.operation': claim.operation,
                    'aclWriteClaim.capability': claim.capability,
                    'aclWriteClaim.state': 'active',
                    ...(hasNumericRevision
                        ? { structureRevision: input.expectedRevision }
                        : { structureRevision: { $exists: false } }),
                };
                const update: Record<string, unknown> = {
                    $set: { owner: rawTargetUid },
                    ...(hasNumericRevision ? { $inc: { structureRevision: 1 } } : {}),
                };
                const updated = await document.coll.findOneAndUpdate(filter, update, { returnDocument: 'after' });
                if (!updated) throw new ProblemStructureConflictError(docId);

                await OplogModel.add({
                    type: 'problem.virtual_owner',
                    domainId,
                    operator: input.actor._id,
                    problemId: docId,
                    requestId: claim.requestId,
                    beforeOwner: current.owner,
                    afterOwner: rawTargetUid,
                    targetIsVirtual: Boolean(virtualOwner),
                    result: 'success',
                    time: new Date(),
                } as any);
                logger.info(
                    'Problem virtual owner updated domain=%s pid=%s docId=%d actor=%d beforeOwner=%d afterOwner=%d targetIsVirtual=%s result=success',
                    domainId,
                    current.pid || `P${current.docId}`,
                    current.docId,
                    input.actor._id,
                    current.owner,
                    rawTargetUid,
                    Boolean(virtualOwner),
                );
                const transferPrevState: { hidden?: boolean; actor?: number } = { hidden: current.hidden, actor: claim.actor };
                bus.emit('problem/edit', updated, claim.requestId, transferPrevState);
                return {
                    pdoc: updated as ProblemDoc,
                    owner: rawTargetUid,
                    ownerName: String(targetUser.uname || `UID ${rawTargetUid}`),
                    virtualOwner,
                    structureRevision: typeof updated.structureRevision === 'number' ? updated.structureRevision : null,
                };
            },
            { capability: 'metadata' },
        );
    }

    static async claimStructureLockForSubmission(domainId: string, pid: number, lockStructure = true, actor?: number): Promise<ProblemDoc> {
        const projection = {
            domainId: 1,
            docId: 1,
            pid: 1,
            problemKind: 1,
            codeEvaluationStatus: 1,
            config: 1,
            data: 1,
            reference: 1,
            structureRevision: 1,
            structureLockedAt: 1,
            authoringMode: 1,
            hidden: 1,
            managedAuthoring: 1,
        } as const;
        const pdoc = await document.coll.findOne(
            {
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: pid,
            },
            { projection },
        );
        if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
        assertProblemReadyForUseWithTrace(pdoc as ProblemDoc, { actor, stage: 'record-create' });
        let source: ProblemDoc | null = null;
        if (pdoc.reference) {
            source = (await document.coll.findOne(
                {
                    domainId: pdoc.reference.domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: pdoc.reference.pid,
                },
                { projection },
            )) as ProblemDoc | null;
            if (!source) throw new ProblemNotFoundError(pdoc.reference.domainId, pdoc.reference.pid);
            assertProblemReadyForUseWithTrace(source, { actor, stage: 'record-create-reference' });
        }
        const claimLock = async (snapshot: ProblemDoc, allowManagedDraftValidation: boolean): Promise<ProblemDoc> => {
            if (!lockStructure || snapshot.problemKind === undefined) return snapshot;
            parseProblemKind(snapshot.problemKind);
            assertStructureRevision(snapshot.structureRevision);
            if (snapshot.structureLockedAt) return snapshot;
            if (allowManagedDraftValidation && !shouldClaimSubmissionStructureLock(snapshot, lockStructure)) {
                const stableDraft = (await document.coll.findOne(
                    {
                        domainId: snapshot.domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: snapshot.docId,
                        problemKind: snapshot.problemKind,
                        structureRevision: snapshot.structureRevision,
                        structureLockedAt: { $exists: false },
                        aclWriteClaim: { $exists: false },
                        authoringMode: 'managed',
                        hidden: true,
                        'managedAuthoring.metadataStatus': 'draft',
                    },
                    { projection },
                )) as ProblemDoc | null;
                if (!stableDraft) throw new ProblemStructureConflictError(snapshot.docId);
                logger.info(
                    'Managed draft validation kept structure editable domain=%s pid=%s docId=%d revision=%d actor=%s stage=record-create-lock result=skipped',
                    stableDraft.domainId,
                    stableDraft.pid || `P${stableDraft.docId}`,
                    stableDraft.docId,
                    stableDraft.structureRevision,
                    actor ?? 'unknown',
                );
                return stableDraft;
            }
            const result = await document.coll.updateOne(
                {
                    domainId: snapshot.domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: snapshot.docId,
                    structureRevision: snapshot.structureRevision,
                    structureLockedAt: { $exists: false },
                    aclWriteClaim: { $exists: false },
                },
                {
                    $set: {
                        structureLockedAt: new Date(),
                        structureLockReason: 'first_submission',
                    },
                    $inc: { structureRevision: 1 },
                },
            );
            if (result.matchedCount === 1) return snapshot;
            const current = await document.coll.findOne(
                {
                    domainId: snapshot.domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: snapshot.docId,
                },
                { projection: { structureLockedAt: 1 } },
            );
            if (!current?.structureLockedAt) throw new ProblemStructureConflictError(snapshot.docId);
            return snapshot;
        };
        const direct = await claimLock(pdoc as ProblemDoc, true);
        if (source) await claimLock(source, false);
        return source || direct;
    }

    private static async editAuthorizedWithSnapshot(input: {
        domainId: string;
        pid: number;
        user: ProblemAclUser;
        operation: string;
        $set: Partial<ProblemDoc>;
        expectedProblemKind: ProblemKind;
        expectedStructureRevision?: number;
        activeContainerConfirmation?: ProblemDataWriteConfirmation;
        capability?: ProblemWriteCapability;
        validateSnapshot?: (before: ProblemDoc, nextConfig: unknown) => void;
    }): Promise<{ before: ProblemDoc; result: ProblemDoc; auditedFields: string[] }> {
        const auditedFields = problemEditAuditedFields(input.$set as Record<string, unknown>);
        return ProblemModel.withAuthorizedWriteClaim(
            input.domainId,
            input.pid,
            input.user,
            input.operation,
            async (claim) => {
            const projection = Object.fromEntries(
                [
                    ...new Set([
                        ...auditedFields,
                        'domainId',
                        'docId',
                        'pid',
                        'owner',
                        'maintainer',
                        'authoringMode',
                        'pidNamespaceId',
                        'problemKind',
                        'codeEvaluationStatus',
                        'structureRevision',
                        'config',
                        'data',
                        'content',
                        'statementFormat',
                        'programmingStatement',
                        'knowledgeMapId',
                        'knowledgeNodeIds',
                        'hidden',
                        'schoolBank',
                    ]),
                ].map((field) => [field, 1]),
            );
            const before = (await document.coll.findOne(
                {
                    domainId: input.domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: input.pid,
                    'aclWriteClaim.requestId': claim.requestId,
                    'aclWriteClaim.actor': claim.actor,
                    'aclWriteClaim.operation': claim.operation,
                    'aclWriteClaim.capability': claim.capability,
                    'aclWriteClaim.state': 'active',
                },
                { projection },
            )) as ProblemDoc | null;
            if (!before) {
                throw new Error(`problem write claim ownership lost before snapshot: ${claim.requestId}`);
            }
            if (parseProblemKind(before.problemKind) !== input.expectedProblemKind) {
                throw new ValidationError('problemKind');
            }
            const hasConfigUpdate = input.$set.config !== undefined;
            const existingConfig = parseProblemConfigObject(before) as any;
            const nextConfig = hasConfigUpdate ? (input.$set.config as any) : existingConfig;
            if (hasConfigUpdate && ['program_fill', 'function'].includes(input.expectedProblemKind)) {
                const existingEditor = structuredProblemConfigForEditor(input.expectedProblemKind, existingConfig).main as any;
                const nextEditor = structuredProblemConfigForEditor(input.expectedProblemKind, nextConfig).main as any;
                if (input.expectedProblemKind === 'program_fill' && existingEditor.mode !== nextEditor.mode) {
                    throw new ValidationError('mode', null, localizedErrorText`程序填空模式创建后不可修改`);
                }
                if (existingEditor.mode !== 'text' && existingEditor.lang && existingEditor.lang !== nextEditor.lang) {
                    throw new ValidationError('lang', null, localizedErrorText`评测语言创建后不可修改`);
                }
            }
            input.validateSnapshot?.(before, nextConfig);
            if (input.$set.hidden === false) {
                assertPublishableProblem({
                    domainId: input.domainId,
                    docId: input.pid,
                    publicPid: before.pid,
                    actor: input.user._id,
                    problemKind: input.expectedProblemKind,
                    codeEvaluationStatus: input.$set.codeEvaluationStatus ?? before.codeEvaluationStatus,
                    structureRevision: before.structureRevision,
                    config: nextConfig,
                    data: before.data,
                    statementFormat: before.statementFormat,
                    programmingStatement: before.programmingStatement,
                    content: before.content,
                });
            }
            if (input.expectedStructureRevision !== undefined) {
                assertStructureRevision(input.expectedStructureRevision);
                if (before.structureRevision !== input.expectedStructureRevision) {
                    throw new ProblemStructureConflictError(input.pid);
                }
            }
            const effectiveSet = Object.fromEntries(
                Object.entries(input.$set).filter(([field, value]) => !isEqual(before[field], value)),
            ) as Partial<ProblemDoc>;
            const canonicalKnowledgeFields = ['tag', 'knowledgeNodeIds'] as const;
            const suppliesCanonicalKnowledge = canonicalKnowledgeFields.every((field) => Object.hasOwn(input.$set, field));
            const changesCanonicalKnowledge = canonicalKnowledgeFields.some((field) => !isEqual(before[field], input.$set[field]));
            if (suppliesCanonicalKnowledge && changesCanonicalKnowledge) {
                Object.assign(effectiveSet, Object.fromEntries(canonicalKnowledgeFields.map((field) => [field, input.$set[field]])));
            }
            if (!Object.keys(effectiveSet).length) return { before, result: before, auditedFields };
            const result = await ProblemModel.editWithClaim(
                claim,
                effectiveSet,
                {},
                {
                    expectedStructureRevision: input.expectedStructureRevision,
                    requireExpectedStructureRevision: true,
                    activeContainerConfirmation: input.activeContainerConfirmation,
                    user: input.user,
                },
            );
            return { before, result, auditedFields };
            },
            { ...(input.capability ? { capability: input.capability } : {}) },
        );
    }

    static async saveStructuredProblem(input: {
        domainId: string;
        pid: number;
        actor: number;
        user: ProblemAclUser;
        expectedStructureRevision: number;
        problemKind: ProblemKind;
        content: string;
        config: unknown;
        metadata?: Partial<
            Pick<ProblemDoc, 'title' | 'pid' | 'hidden' | 'tag' | 'difficulty' | 'lockHidden' | 'html' | 'knowledgeMapId' | 'knowledgeNodeIds'>
        >;
        completeCodeEvaluationDraft?: boolean;
        activeContainerConfirmation?: ProblemDataWriteConfirmation;
    }): Promise<ProblemDoc> {
        const problemKind = parseProblemKind(input.problemKind);
        const lifecycle = await document.coll.findOne(
            { domainId: input.domainId, docType: document.TYPE_PROBLEM, docId: input.pid },
            { projection: { domainId: 1, docId: 1, owner: 1, maintainer: 1, authoringMode: 1, problemKind: 1, codeEvaluationStatus: 1, config: 1, title: 1, pid: 1, hidden: 1, schoolBank: 1, difficulty: 1, lockHidden: 1, tag: 1, knowledgeMapId: 1, knowledgeNodeIds: 1, pidNamespaceId: 1, managedAuthoring: 1 } },
        );
        if (!lifecycle) throw new ProblemNotFoundError(input.domainId, input.pid);
        if (parseProblemKind(lifecycle.problemKind) !== problemKind) throw new ValidationError('problemKind');
        const codeEvaluation = isCodeEvaluationProblem(problemKind, lifecycle.config);
        if (input.completeCodeEvaluationDraft && (!codeEvaluation || lifecycle.codeEvaluationStatus !== 'draft')) {
            throw new ValidationError('codeEvaluationStatus', null, localizedErrorText`只有未完成的代码评测草稿可以执行完成操作`);
        }
        let config: Record<string, unknown>;
        try {
            config =
                codeEvaluation && lifecycle.codeEvaluationStatus === 'draft' && !input.completeCodeEvaluationDraft
                    ? normalizeCodeEvaluationDraftConfig(problemKind, input.config, lifecycle.config)
                    : normalizeStructuredProblemConfig(problemKind, input.config, lifecycle.config);
        } catch (error) {
            logger.error(
                'Structured problem save rejected domain=%s pid=%d kind=%s revision=%d stage=%s error=%o',
                input.domainId,
                input.pid,
                problemKind,
                input.expectedStructureRevision,
                input.completeCodeEvaluationDraft ? 'complete-normalize' : 'save-normalize',
                error,
            );
            throw error;
        }
        const completing = input.completeCodeEvaluationDraft === true;
        const $set = {
            ...input.metadata,
            content: input.content,
            config,
            problemKind,
            ...(completing ? { hidden: true, codeEvaluationStatus: 'ready' as const } : {}),
        } as any;
        if (completing) {
            logger.info(
                'Code evaluation completion started domain=%s pid=%d problemKind=%s actor=%d stage=complete structureRevision=%d result=attempt',
                input.domainId,
                input.pid,
                problemKind,
                input.actor,
                input.expectedStructureRevision,
            );
        }
        const metadataTouchesMaintainerFields =
            !!input.metadata &&
            (['pid', 'hidden', 'lockHidden'] as const).some(
                (field) => Object.hasOwn(input.metadata!, field) && !isEqual((lifecycle as any)[field], input.metadata![field]),
            );
        const metadataTouchesMetadataFields =
            !!input.metadata &&
            (['title', 'difficulty', 'tag', 'knowledgeMapId', 'knowledgeNodeIds'] as const).some(
                (field) => Object.hasOwn(input.metadata!, field) && !isEqual((lifecycle as any)[field], input.metadata![field]),
            );
        const saveCapability: ProblemWriteCapability =
            canMaintainProblemAccess(input.user, lifecycle as ProblemDoc) || metadataTouchesMaintainerFields || completing
                ? 'maintain'
                : metadataTouchesMetadataFields
                  ? 'metadata'
                  : 'content';
        let snapshot: Awaited<ReturnType<typeof ProblemModel.editAuthorizedWithSnapshot>>;
        try {
            snapshot = await ProblemModel.editAuthorizedWithSnapshot({
                domainId: input.domainId,
                pid: input.pid,
                user: input.user,
                operation: completing ? 'code-evaluation-complete' : 'structure-save',
                $set,
                expectedProblemKind: problemKind,
                expectedStructureRevision: input.expectedStructureRevision,
                activeContainerConfirmation: input.activeContainerConfirmation,
                capability: saveCapability,
                validateSnapshot: (before, nextConfig) => {
                    if (!codeEvaluation) return;
                    if (!canEditProblemDataAccess(input.user, before)) {
                        const beforeParsed = parseProblemConfigObject(before) as any;
                        const nextParsed = parseProblemConfigObject({ config: nextConfig }) as any;
                        const beforeCases = normalizeCodeEvaluationCases(beforeParsed?.cases ?? [], true);
                        const nextCases = normalizeCodeEvaluationCases(nextParsed?.cases ?? [], true);
                        if (!isEqual(beforeCases, nextCases)) {
                            throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
                        }
                    }
                    assertCodeEvaluationStatusInvariant(problemKind, nextConfig, before.codeEvaluationStatus);
                    if (before.codeEvaluationStatus === 'draft') {
                        if (completing) {
                            assertProblemReadyForUseWithTrace(
                                {
                                    ...before,
                                    config: nextConfig as any,
                                    codeEvaluationStatus: 'ready',
                                },
                                { actor: input.actor, stage: 'complete-cas' },
                            );
                        } else {
                            assertCodeEvaluationMappingsExistWithTrace(before, nextConfig, {
                                actor: input.actor,
                                stage: 'draft-save-mapping',
                            });
                        }
                        return;
                    }
                    if (before.codeEvaluationStatus !== 'ready') {
                        throw new ValidationError('codeEvaluationStatus', null, localizedErrorText`代码评测题缺少有效生命周期状态`);
                    }
                    assertProblemReadyForUseWithTrace({ ...before, config: nextConfig as any }, { actor: input.actor, stage: 'ready-save' });
                },
            });
        } catch (error) {
            if (completing) {
                logger.warn(
                    'Code evaluation completion rejected domain=%s pid=%d problemKind=%s actor=%d stage=complete structureRevision=%d result=denied error=%o',
                    input.domainId,
                    input.pid,
                    problemKind,
                    input.actor,
                    input.expectedStructureRevision,
                    error,
                );
            }
            throw error;
        }
        const { before, result, auditedFields } = snapshot;
        const changedFields = auditedFields.filter((field) => !isEqual(before[field], result[field]));
        await OplogModel.add({
            type: 'problem.structure.save',
            domainId: input.domainId,
            operator: input.actor,
            problemId: input.pid,
            problemKind,
            revision: result.structureRevision,
            changedFields,
            time: new Date(),
        } as any);
        if (completing) {
            logger.info(
                'Code evaluation completion succeeded domain=%s pid=%s docId=%d problemKind=%s actor=%d stage=complete structureRevision=%d result=ready',
                input.domainId,
                result.pid || '-',
                input.pid,
                problemKind,
                input.actor,
                result.structureRevision,
            );
        }
        return result;
    }

    /**
     * Narrow `edit_data`-only write path for compiled structured-code test cases
     * (`program_fill` compile mode and `function`). Updates only `config.main.cases`
     * under an `edit_data` write claim + `expectedStructureRevision` CAS, preserving
     * source template, regions, language, mode, and statement untouched.
     */
    static async saveStructuredCodeCases(input: {
        domainId: string;
        pid: number;
        actor: number;
        user: ProblemAclUser;
        problemKind: ProblemKind;
        expectedStructureRevision: number;
        cases: unknown;
        activeContainerConfirmation?: ProblemDataWriteConfirmation;
    }): Promise<ProblemDoc> {
        const problemKind = parseProblemKind(input.problemKind);
        if (problemKind !== 'program_fill' && problemKind !== 'function') {
            throw new ValidationError('problemKind', null, localizedErrorText`只有编译型结构化代码题支持测试点映射保存`);
        }
        assertStructureRevision(input.expectedStructureRevision);
        if (!Array.isArray(input.cases)) {
            throw new ValidationError('cases', null, localizedErrorText`测试点列表必须是数组`);
        }
        return ProblemModel.withAuthorizedDataWriteClaim(
            input.domainId,
            input.pid,
            input.user,
            'structured-cases-save',
            async (claim) => {
                const before = (await document.coll.findOne(
                    {
                        domainId: input.domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: input.pid,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': 'data',
                        'aclWriteClaim.state': 'active',
                    },
                    {
                        projection: {
                            domainId: 1,
                            docId: 1,
                            pid: 1,
                            problemKind: 1,
                            codeEvaluationStatus: 1,
                            structureRevision: 1,
                            structureLockedAt: 1,
                            archivedAt: 1,
                            config: 1,
                            data: 1,
                        },
                    },
                )) as ProblemDoc | null;
                if (!before) throw new Error(`problem write claim ownership lost before structured-cases-save: ${claim.requestId}`);
                if (parseProblemKind(before.problemKind) !== problemKind) throw new ValidationError('problemKind');
                if (!isCodeEvaluationProblem(problemKind, before.config)) {
                    throw new ValidationError('problemKind', null, localizedErrorText`当前题型不支持测试数据映射`);
                }
                if (before.archivedAt) throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能修改测试点映射`);
                if (before.structureLockedAt || (await ProblemModel.materializeStartedContainerLock(input.domainId, input.pid))) {
                    throw new ProblemStructureConflictError(input.pid);
                }
                if (before.structureRevision !== input.expectedStructureRevision) {
                    throw new ProblemStructureConflictError(input.pid);
                }

                const existingConfig = parseProblemConfigObject(before) as Record<string, unknown>;
                const existingEditor = structuredProblemConfigForEditor(problemKind, existingConfig);
                const existingMain = (existingEditor.main && typeof existingEditor.main === 'object' ? existingEditor.main : {}) as Record<
                    string,
                    unknown
                >;
                const candidateConfig = {
                    ...existingEditor,
                    main: {
                        ...existingMain,
                        cases: input.cases,
                    },
                };
                const nextConfig =
                    before.codeEvaluationStatus === 'draft'
                        ? normalizeCodeEvaluationDraftConfig(problemKind, candidateConfig, before.config)
                        : normalizeStructuredProblemConfig(problemKind, candidateConfig, before.config);

                assertCodeEvaluationStatusInvariant(problemKind, nextConfig, before.codeEvaluationStatus);
                if (before.codeEvaluationStatus === 'draft') {
                    assertCodeEvaluationMappingsExistWithTrace(before, nextConfig, {
                        actor: input.actor,
                        stage: 'draft-cases-save-mapping',
                    });
                } else {
                    if (before.codeEvaluationStatus !== 'ready') {
                        throw new ValidationError('codeEvaluationStatus', null, localizedErrorText`代码评测题缺少有效生命周期状态`);
                    }
                    assertProblemReadyForUseWithTrace({ ...before, config: nextConfig as any }, { actor: input.actor, stage: 'ready-cases-save' });
                }

                const result = await commitProblemWriteClaimUpdate(claim, { config: nextConfig as any }, {}, 'data', {
                    expectedStructureRevision: input.expectedStructureRevision,
                });
                if (!result) throw new ProblemStructureConflictError(input.pid);
                await syncUnstartedSetRawMaxForProblem(input.domainId, input.pid);
                const casesPrevState: { hidden?: boolean; actor?: number } = { hidden: before.hidden, actor: claim.actor };
                bus.emit('problem/edit', result, claim.requestId, casesPrevState);
                await OplogModel.add({
                    type: 'problem.structure.cases.save',
                    domainId: input.domainId,
                    operator: input.actor,
                    problemId: input.pid,
                    problemKind,
                    revision: result.structureRevision,
                    changedFields: ['config'],
                    time: new Date(),
                } as any);
                return result;
            },
            {
                activeContainerConfirmation: input.activeContainerConfirmation,
                confirmationOperation: 'files-upload',
                bumpStructureRevision: false,
            },
        );
    }

    static async saveStructuredProblemMetadata(input: {
        domainId: string;
        pid: number;
        actor: number;
        user: ProblemAclUser;
        problemKind: ProblemKind;
        metadata: Partial<Pick<ProblemDoc, 'title' | 'hidden' | 'difficulty'>> &
            Partial<Pick<ProblemDoc, 'tag' | 'knowledgeMapId' | 'knowledgeNodeIds'>>;
    }): Promise<ProblemDoc> {
        const problemKind = parseProblemKind(input.problemKind);
        if (problemKind === 'programming') throw new ValidationError('problemKind');
        const preliminary = await document.coll.findOne(
            { domainId: input.domainId, docType: document.TYPE_PROBLEM, docId: input.pid },
            { projection: { domainId: 1, docId: 1, owner: 1, maintainer: 1, authoringMode: 1, hidden: 1, schoolBank: 1, pidNamespaceId: 1, managedAuthoring: 1 } },
        );
        if (!preliminary) throw new ProblemNotFoundError(input.domainId, input.pid);
        const changesHidden = Object.hasOwn(input.metadata, 'hidden') && input.metadata.hidden !== preliminary.hidden;
        const metadataCapability: ProblemWriteCapability =
            changesHidden || canMaintainProblemAccess(input.user, preliminary as ProblemDoc) ? 'maintain' : 'metadata';
        const { before, result, auditedFields } = await ProblemModel.editAuthorizedWithSnapshot({
            domainId: input.domainId,
            pid: input.pid,
            user: input.user,
            operation: 'metadata-save',
            $set: input.metadata,
            expectedProblemKind: problemKind,
            capability: metadataCapability,
        });
        const changedFields = auditedFields.filter((field) => !isEqual(before[field], result[field]));
        await OplogModel.add({
            type: 'problem.metadata.save',
            domainId: input.domainId,
            operator: input.actor,
            problemId: input.pid,
            problemKind,
            revision: result.structureRevision,
            changedFields,
            time: new Date(),
        } as any);
        return result;
    }

    static async archiveProblem(domainId: string, pid: number, actor: number, reason: string, user: ProblemAclUser): Promise<ProblemDoc> {
        const archiveReason = reason.trim();
        if (!archiveReason) throw new ValidationError('reason');
        const result = await ProblemModel.editAuthorized(
            domainId,
            pid,
            {
                hidden: true,
                archivedAt: new Date(),
                archivedBy: actor,
                archiveReason,
            },
            user,
        );
        await OplogModel.add({
            type: 'problem.archive',
            domainId,
            operator: actor,
            problemId: pid,
            changedFields: ['hidden', 'archivedAt', 'archivedBy', 'archiveReason'],
            time: new Date(),
        } as any);
        return result;
    }

    static findProblemReferences(domainId: string, pid: number, publicPid?: string) {
        return findProblemReferences(domainId, pid, publicPid);
    }

    private static async assertNoProblemReferences(domainId: string, pid: number, publicPid?: string) {
        let report;
        try {
            report = await ProblemModel.findProblemReferences(domainId, pid, publicPid);
        } catch (error) {
            logger.error('Hard delete reference scan failed domain=%s pid=%d error=%o', domainId, pid, error);
            throw error;
        }
        if (!problemReferenceCount(report)) return;
        logger.warn('Hard delete rejected domain=%s pid=%d references=%o', domainId, pid, report);
        throw new ProblemIsReferencedError(localizedErrorText`delete`);
    }

    static async get(
        domainId: string,
        pid: string | number,
        projection: Projection<ProblemDoc> = ProblemModel.PROJECTION_PUBLIC,
        rawConfig = false,
    ): Promise<ProblemDoc | null> {
        // Contest statements call get() and then canViewBy on the stripped copy.
        // enterWith only reaches that caller when it runs before the first await.
        const schoolBankViews = openProblemSchoolBankViewScope();
        if (Number.isSafeInteger(+pid)) pid = +pid;
        const safeProjection = stripSelfCheckFieldsFromProjection(projection);
        const requestedSchoolBank = (safeProjection as readonly string[]).includes('schoolBank');
        const ddoc = await DomainModel.get(domainId);
        const res =
            typeof pid === 'number'
                ? await document.get(domainId, document.TYPE_PROBLEM, pid, safeProjection)
                : (
                      await document
                          .getMulti(domainId, document.TYPE_PROBLEM, { sort: sortable(pid, ddoc?.namespaces), pid })
                          .project(buildProjection(safeProjection))
                          .limit(1)
                          .toArray()
                  )[0];
        if (!res) return null;
        stripSelfCheckFields(res);
        // A public statement must not load schoolBank: a dirty share would turn
        // a visible page into a 500. Hidden statements grant the school-bank
        // view only when the caller explicitly requested schoolBank, and drop
        // the field otherwise without an extra database read.
        if (res.hidden === true) {
            if (requestedSchoolBank) {
                const docId = typeof res.docId === 'number' ? res.docId : typeof pid === 'number' ? pid : null;
                if (docId !== null) {
                    grantProblemSchoolBankView(schoolBankViews, domainId, { docId, schoolBank: res.schoolBank });
                }
            } else {
                delete (res as { schoolBank?: ProblemDoc['schoolBank'] }).schoolBank;
            }
        }
        try {
            if (!rawConfig && safeProjection.includes('config')) res.config = await parseConfig(res.config, res.data?.map((i) => i.name) || []);
        } catch (e) {
            res.config = `Cannot parse: ${e.message}`;
        }
        return res;
    }

    static async getAntiAiMarkerClientView(
        domainId: string,
        pid: number,
        expectedProblem: Pick<ProblemDoc, 'content' | 'statementFormat' | 'programmingStatement'>,
    ) {
        const pdoc = await document.coll.findOne(
            { domainId, docType: document.TYPE_PROBLEM, docId: pid },
            { projection: { content: 1, statementFormat: 1, programmingStatement: 1, antiAiMarkers: 1 } },
        );
        if (!pdoc) throw new TypeError('problem disappeared while serializing anti AI markers');
        if (pdoc.antiAiMarkers === undefined) return { schemaVersion: 1 as const, markers: [] };
        if (!isEqual([...statementSourcesForAntiAiMarkers(pdoc)], [...statementSourcesForAntiAiMarkers(expectedProblem)])) {
            throw new TypeError('problem statement changed while serializing anti AI markers');
        }
        return antiAiMarkerClientView(pdoc.antiAiMarkers, pdoc);
    }

    /**
     * Direct-problem read whose authorization is linearized against ACL
     * mutation locks and revisions. Container-authorized reads intentionally
     * continue to use `get`: their authorization belongs to the container.
     */
    static async getViewableAuthorized(
        domainId: string,
        pid: string | number,
        user: User & ProblemAclUser,
        projection: Projection<ProblemDoc> = ProblemModel.PROJECTION_PUBLIC,
        rawConfig = false,
    ): Promise<ProblemDoc | null> {
        const schoolBankViews = openProblemSchoolBankViewScope();
        const safeProjection = stripSelfCheckFieldsFromProjection(projection);
        const requestedFields = new Set<string>(safeProjection as string[]);
        const authorizationFields = [
            'domainId',
            'docId',
            'owner',
            'hidden',
            'authoringMode',
            'pidNamespaceId',
            'managedAuthoring',
            'schoolBank',
        ] as Field[];
        const readProjection = Array.from(
            new Set([...(safeProjection as Field[]), ...authorizationFields, ...(Array.from(PROBLEM_ACL_INTERNAL_FIELDS) as Field[])]),
        ) as Projection<ProblemDoc>;

        const read = async (filter?: Filter<ProblemDoc>) => {
            if (!filter) return ProblemModel.get(domainId, pid, readProjection, rawConfig);
            const [res] = await document
                .getMulti(domainId, document.TYPE_PROBLEM, filter)
                .project<ProblemDoc>(buildProjection(readProjection))
                .limit(1)
                .toArray();
            if (!res) return null;
            try {
                if (!rawConfig && readProjection.includes('config')) {
                    res.config = await parseConfig(res.config as string | ProblemConfigFile, res.data?.map((i) => i.name) || []);
                }
            } catch (e) {
                res.config = `Cannot parse: ${e.message}`;
            }
            return res;
        };

        const pdoc = await readStableViewableProblem(domainId, user, read);
        if (!pdoc) return null;
        grantProblemSchoolBankView(schoolBankViews, domainId, pdoc);
        for (const field of authorizationFields) {
            if (!requestedFields.has(field)) delete (pdoc as any)[field];
        }
        return stripSelfCheckFields(pdoc);
    }

    /**
     * Small direct-read batch helper for non-container surfaces such as the
     * record list and user profile. Each problem still crosses the canonical
     * stable ACL read; unauthorized rows are omitted rather than replaced by
     * a document that could leak hidden metadata.
     */
    static async getListViewableAuthorized(
        domainId: string,
        pids: number[],
        user: User & ProblemAclUser,
        projection: Projection<ProblemDoc> = ProblemModel.PROJECTION_PUBLIC,
        rawConfig = false,
        indexByDocIdOnly = false,
    ): Promise<ProblemDict> {
        if (!pids?.length) return {};
        const schoolBankViews = openProblemSchoolBankViewScope();
        const safeProjection = stripSelfCheckFieldsFromProjection(projection);
        const requestedFields = new Set<string>(safeProjection as string[]);
        const authorizationFields = [
            'domainId',
            'docId',
            'owner',
            'hidden',
            'authoringMode',
            'pidNamespaceId',
            'managedAuthoring',
            'schoolBank',
        ] as Field[];
        const readProjection = Array.from(
            new Set([...(safeProjection as Field[]), ...authorizationFields, ...(Array.from(PROBLEM_ACL_INTERNAL_FIELDS) as Field[])]),
        ) as Projection<ProblemDoc>;
        const read = async (filter: Filter<ProblemDoc>) => {
            const docs = await document
                .getMulti(domainId, document.TYPE_PROBLEM, filter)
                .project<ProblemDoc>(buildProjection(readProjection))
                .toArray();
            if (!rawConfig && readProjection.includes('config')) {
                for (const pdoc of docs) {
                    try {
                        pdoc.config = await parseConfig(pdoc.config as string | ProblemConfigFile, pdoc.data?.map((item) => item.name) || []);
                    } catch (e) {
                        pdoc.config = `Cannot parse: ${e.message}`;
                    }
                }
            }
            return docs;
        };
        const pdocs = await readStableViewableProblems(domainId, user, pids, read);
        const byDocId: Record<number, ProblemDoc> = {};
        const byPublicId: Record<string, ProblemDoc> = {};
        for (const pdoc of pdocs) {
            stripSelfCheckFields(pdoc);
            grantProblemSchoolBankView(schoolBankViews, domainId, pdoc);
            for (const field of authorizationFields) {
                if (!requestedFields.has(field)) delete (pdoc as any)[field];
            }
            byDocId[pdoc.docId] = pdoc;
            if (pdoc.pid) byPublicId[pdoc.pid] = pdoc;
        }
        return indexByDocIdOnly ? byDocId : Object.assign(byDocId, byPublicId);
    }

    /**
     * Maintainer-only read linearized against the current persistent ACL.
     * Raw config is loaded only by the final revision-guarded read, never
     * trusted from request preload or from a container-authorized statement.
     */
    static async getMaintainableAuthorized(
        domainId: string,
        pid: string | number,
        user: User & ProblemAclUser,
        projection: Projection<ProblemDoc> = ProblemModel.PROJECTION_PUBLIC,
        rawConfig = false,
    ): Promise<ProblemDoc | null> {
        const safeProjection = stripSelfCheckFieldsFromProjection(projection);
        const requestedFields = new Set<string>(safeProjection as string[]);
        const authorizationFields = ['domainId', 'docId', 'owner', 'maintainer', 'authoringMode', 'pidNamespaceId', 'managedAuthoring'] as Field[];
        const identityProjection = Array.from(
            new Set([...authorizationFields, ...(Array.from(PROBLEM_ACL_INTERNAL_FIELDS) as Field[])]),
        ) as Projection<ProblemDoc>;
        const readProjection = Array.from(new Set([...(safeProjection as Field[]), ...identityProjection])) as Projection<ProblemDoc>;

        const read = async (filter?: Filter<ProblemDoc>) => {
            // The first read establishes identity/revision only. Sensitive raw
            // fields are fetched solely by the conditional final read below.
            if (!filter) return ProblemModel.get(domainId, pid, identityProjection, true);
            const [res] = await document
                .getMulti(domainId, document.TYPE_PROBLEM, filter)
                .project<ProblemDoc>(buildProjection(readProjection))
                .limit(1)
                .toArray();
            if (!res) return null;
            try {
                if (!rawConfig && readProjection.includes('config')) {
                    res.config = await parseConfig(res.config as string | ProblemConfigFile, res.data?.map((i) => i.name) || []);
                }
            } catch (e) {
                res.config = `Cannot parse: ${e.message}`;
            }
            return res;
        };

        const pdoc = await readStableMaintainableProblem(domainId, user, read);
        if (!pdoc) return null;
        for (const field of authorizationFields) {
            if (!requestedFields.has(field)) delete (pdoc as any)[field];
        }
        return stripSelfCheckFields(pdoc);
    }

    /** Sensitive editor read for one exact workspace capability. */
    static async getCapabilityAuthorized(
        domainId: string,
        pid: string | number,
        user: User & ProblemAclUser,
        capability: ProblemWriteCapability,
        projection: Projection<ProblemDoc> = ProblemModel.PROJECTION_PUBLIC,
        rawConfig = false,
    ): Promise<ProblemDoc | null> {
        const safeProjection = stripSelfCheckFieldsFromProjection(projection);
        const requestedFields = new Set<string>(safeProjection as string[]);
        const authorizationFields = [
            'domainId',
            'docId',
            'owner',
            'maintainer',
            'authoringMode',
            'hidden',
            'pidNamespaceId',
            'managedAuthoring',
        ] as Field[];
        const identityProjection = Array.from(
            new Set([...authorizationFields, ...(Array.from(PROBLEM_ACL_INTERNAL_FIELDS) as Field[])]),
        ) as Projection<ProblemDoc>;
        const readProjection = Array.from(new Set([...(safeProjection as Field[]), ...identityProjection])) as Projection<ProblemDoc>;

        const read = async (filter?: Filter<ProblemDoc>) => {
            if (!filter) return ProblemModel.get(domainId, pid, identityProjection, true);
            const [res] = await document
                .getMulti(domainId, document.TYPE_PROBLEM, filter)
                .project<ProblemDoc>(buildProjection(readProjection))
                .limit(1)
                .toArray();
            if (!res) return null;
            try {
                if (!rawConfig && readProjection.includes('config')) {
                    res.config = await parseConfig(res.config as string | ProblemConfigFile, res.data?.map((i) => i.name) || []);
                }
            } catch (e) {
                res.config = `Cannot parse: ${e.message}`;
            }
            return res;
        };

        const pdoc = await readStableProblemWithCapability(domainId, user, read, capability);
        if (!pdoc) return null;
        for (const field of authorizationFields) {
            if (!requestedFields.has(field)) delete (pdoc as any)[field];
        }
        return stripSelfCheckFields(pdoc);
    }

    /** Sensitive editor read for managed authors and legacy maintainers. */
    static async getEditableAuthorized(
        domainId: string,
        pid: string | number,
        user: User & ProblemAclUser,
        projection: Projection<ProblemDoc> = ProblemModel.PROJECTION_PUBLIC,
        rawConfig = false,
    ): Promise<ProblemDoc | null> {
        return ProblemModel.getCapabilityAuthorized(domainId, pid, user, 'content', projection, rawConfig);
    }

    /** Linearized read-only testdata & judge-config read (`view_data`). */
    static async getViewDataAuthorized(
        domainId: string,
        pid: string | number,
        user: User & ProblemAclUser,
        projection: Projection<ProblemDoc> = ProblemModel.PROJECTION_PUBLIC,
        rawConfig = false,
    ): Promise<ProblemDoc | null> {
        const safeProjection = stripSelfCheckFieldsFromProjection(projection);
        const requestedFields = new Set<string>(safeProjection as string[]);
        const authorizationFields = [
            'domainId',
            'docId',
            'owner',
            'maintainer',
            'authoringMode',
            'hidden',
            'archivedAt',
            'pidNamespaceId',
            'managedAuthoring',
        ] as Field[];
        const identityProjection = Array.from(
            new Set([...authorizationFields, ...(Array.from(PROBLEM_ACL_INTERNAL_FIELDS) as Field[])]),
        ) as Projection<ProblemDoc>;
        const readProjection = Array.from(new Set([...(safeProjection as Field[]), ...identityProjection])) as Projection<ProblemDoc>;

        const read = async (filter?: Filter<ProblemDoc>) => {
            if (!filter) return ProblemModel.get(domainId, pid, identityProjection, true);
            const [res] = await document
                .getMulti(domainId, document.TYPE_PROBLEM, filter)
                .project<ProblemDoc>(buildProjection(readProjection))
                .limit(1)
                .toArray();
            if (!res) return null;
            try {
                if (!rawConfig && readProjection.includes('config')) {
                    res.config = await parseConfig(res.config as string | ProblemConfigFile, res.data?.map((i) => i.name) || []);
                }
            } catch (e) {
                res.config = `Cannot parse: ${e.message}`;
            }
            return res;
        };

        const pdoc = await readStableViewDataProblem(domainId, user, read);
        if (!pdoc) return null;
        for (const field of authorizationFields) {
            if (!requestedFields.has(field)) delete (pdoc as any)[field];
        }
        return stripSelfCheckFields(pdoc);
    }

    /** Linearized self-check read (`view_data`, `edit_data`, `edit_reference`, or namespace `manager`), the only authorized read exposing `referenceSolution`/`authorSelfCheck`. */
    static async getSelfCheckAuthorized(
        domainId: string,
        pid: string | number,
        user: User & ProblemAclUser,
        projection: Projection<ProblemDoc> = [
            ...ProblemModel.PROJECTION_MANAGED_EDITOR,
            'referenceSolution',
            'authorSelfCheck',
        ],
        rawConfig = true,
    ): Promise<ProblemDoc | null> {
        const requestedFields = new Set<string>(projection as string[]);
        const authorizationFields = [
            'domainId',
            'docId',
            'owner',
            'maintainer',
            'authoringMode',
            'hidden',
            'archivedAt',
            'pidNamespaceId',
            'managedAuthoring',
        ] as Field[];
        const identityProjection = Array.from(
            new Set([...authorizationFields, ...(Array.from(PROBLEM_ACL_INTERNAL_FIELDS) as Field[])]),
        ) as Projection<ProblemDoc>;
        const readProjection = Array.from(new Set([...(projection as Field[]), ...identityProjection])) as Projection<ProblemDoc>;

        const read = async (filter?: Filter<ProblemDoc>) => {
            if (!filter) return ProblemModel.get(domainId, pid, identityProjection, true);
            const [res] = await document
                .getMulti(domainId, document.TYPE_PROBLEM, filter)
                .project<ProblemDoc>(buildProjection(readProjection))
                .limit(1)
                .toArray();
            if (!res) return null;
            try {
                if (!rawConfig && readProjection.includes('config')) {
                    res.config = await parseConfig(res.config as string | ProblemConfigFile, res.data?.map((i) => i.name) || []);
                }
            } catch (e) {
                res.config = `Cannot parse: ${e.message}`;
            }
            return res;
        };

        const pdoc = await readStableSelfCheckProblem(domainId, user, read);
        if (!pdoc) return null;
        for (const field of authorizationFields) {
            if (!requestedFields.has(field)) delete (pdoc as any)[field];
        }
        return pdoc;
    }

    static getMulti(domainId: string, query: Filter<ProblemDoc>, projection = ProblemModel.PROJECTION_LIST) {
        return document.getMulti(domainId, document.TYPE_PROBLEM, query, stripSelfCheckFieldsFromProjection(projection)).sort({ sort: 1 });
    }

    /** @deprecated */
    static async list(
        domainId: string,
        query: Filter<ProblemDoc>,
        page: number,
        pageSize: number,
        projection = ProblemModel.PROJECTION_LIST,
    ): Promise<[ProblemDoc[], number, number]> {
        return await db.paginate(
            document.getMulti(domainId, document.TYPE_PROBLEM, query, stripSelfCheckFieldsFromProjection(projection)).sort({ sort: 1, docId: 1 }),
            page,
            pageSize,
        );
    }

    static getStatus(domainId: string, docId: number, uid: number) {
        return document.getStatus(domainId, document.TYPE_PROBLEM, docId, uid);
    }

    static getMultiStatus(domainId: string, query: Filter<ProblemStatusDoc>) {
        return document.getMultiStatus(domainId, document.TYPE_PROBLEM, query);
    }

    static async edit(
        domainId: string,
        _id: number,
        $set: Partial<ProblemDoc>,
        options: { expectedStructureRevision?: number; skipStructureGuard?: boolean; waitForObservers?: boolean; autoUnhide?: boolean } = {},
    ): Promise<ProblemDoc> {
        const delpid = $set.pid === '';
        const ddoc = await DomainModel.get(domainId);
        const $unset = delpid ? { pid: '' } : {};
        if (delpid) {
            delete $set.pid;
            $set.sort = sortable(`P${_id}`, ddoc.namespaces);
        } else if ($set.pid) {
            $set.sort = sortable($set.pid, ddoc.namespaces);
        }
        const current = await document.coll.findOne(
            {
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: _id,
            },
            {
                projection: {
                    domainId: 1,
                    docId: 1,
                    content: 1,
                    statementFormat: 1,
                    programmingStatement: 1,
                    antiAiMarkers: 1,
                    config: 1,
                    data: 1,
                    pid: 1,
                    problemKind: 1,
                    codeEvaluationStatus: 1,
                    structureRevision: 1,
                    structureLockedAt: 1,
                    archivedAt: 1,
                    hidden: 1,
                    schoolBank: 1,
                    authoringMode: 1,
                    tag: 1,
                    knowledgeMapId: 1,
                    knowledgeNodeIds: 1,
                },
            },
        );
        if (!current) throw new ProblemNotFoundError(domainId, _id);
        if (current.archivedAt && isStructuralPatch($set as any, $unset)) {
            throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能修改题面或评测结构`);
        }
        if (current.authoringMode === 'managed') {
            logger.error('Raw managed problem edit rejected domain=%s pid=%d fields=%o', domainId, _id, [
                ...Object.keys($set),
                ...Object.keys($unset),
            ]);
            throw new ValidationError('authoringMode', null, localizedErrorText`托管题必须使用授权写入口`);
        }
        const rawStatementTouched =
            Object.hasOwn($set, 'content') ||
            Object.hasOwn($set, 'programmingStatement') ||
            Object.hasOwn($unset, 'content') ||
            Object.hasOwn($unset, 'programmingStatement');
        if (Object.hasOwn($set, 'antiAiMarkers') || Object.hasOwn($unset, 'antiAiMarkers')) {
            throw new ValidationError('antiAiMarkers', null, localizedErrorText`防 AI 标记只能通过题面授权写入口修改`);
        }
        if (touchesSelfCheckPrivateFields($set as Record<string, unknown>, $unset)) {
            throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
        }
        const currentAntiAiMarkers =
            current.antiAiMarkers === undefined ? undefined : assertStoredAntiAiMarkers(current.antiAiMarkers, current as ProblemDoc);
        if (rawStatementTouched && currentAntiAiMarkers?.markers.length) {
            throw new ValidationError('antiAiMarkers', null, localizedErrorText`题面包含防 AI 标记，必须从题面编辑器完成重新定位`);
        }
        const rawEditContext = { domainId, pid: _id, operation: 'raw-edit' };
        const preserveProgrammingTagPair =
            current.authoringMode !== 'managed' &&
            (current.problemKind === undefined || parseProblemKind(current.problemKind) === 'programming') &&
            !touchesProgrammingTagPair($set as Record<string, unknown>, $unset);
        const knowledgePairRequired = await canonicalizeStructuredKnowledgePatch(current, $set, $unset, rawEditContext, 'request');
        $set = canonicalizeProgrammingStatementPatch(current as ProblemDoc, $set, $unset);
        const confirmedProgrammingStatement = captureProgrammingStatementWrite($set);
        await bus.parallel('problem/before-edit', $set, $unset);
        if (touchesSelfCheckPrivateFields($set as Record<string, unknown>, $unset)) {
            throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
        }
        assertProgrammingStatementWriteUnchanged(confirmedProgrammingStatement, $set, $unset);
        assertPublicProgrammingStatementReady(current as ProblemDoc, $set, $unset);
        if (preserveProgrammingTagPair && touchesProgrammingTagPair($set as Record<string, unknown>, $unset)) {
            logger.warn(
                'Programming tag hook write rejected domain=%s pid=%d actor=- operation=raw-edit stage=after-hook result=denied fields=%o',
                domainId,
                _id,
                [...Object.keys($set), ...Object.keys($unset)].filter(
                    (field) =>
                        field === 'tag' ||
                        field.startsWith('tag.') ||
                        field === 'knowledgeMapId' ||
                        field.startsWith('knowledgeMapId.') ||
                        field === 'knowledgeNodeIds' ||
                        field.startsWith('knowledgeNodeIds.'),
                ),
            );
            throw new ValidationError('tag', null, localizedErrorText`未请求标签变更时，写入钩子不能修改编程题标签`);
        }
        assertCodeEvaluationLifecyclePatchWithTrace(current as ProblemDoc, $set as Record<string, unknown>, $unset, {
            operation: 'raw-edit',
            stage: 'raw-edit',
        });
        await canonicalizeStructuredKnowledgePatch(current, $set, $unset, rawEditContext, 'after-hook', {
            requireKnowledgePair: knowledgePairRequired,
        });
        if (current.archivedAt && isStructuralPatch($set as any, $unset)) {
            throw new ValidationError('archivedAt', null, localizedErrorText`写入钩子不能修改已归档题目的题面或评测结构`);
        }
        const publishes = publishesProblemPatch($set as Record<string, unknown>, $unset);
        if (current.archivedAt && publishes) throw new ValidationError('hidden');
        if (publishes) {
            const effectiveKnowledgeIds = Object.hasOwn($set, 'knowledgeNodeIds')
                ? $set.knowledgeNodeIds
                : resolveProblemKnowledgeNodeIds(current, `problem ${domainId}/${_id}`);
            await assertProblemHasPublishedPublicMindmapNode(effectiveKnowledgeIds, {
                docId: _id,
                pid: current.pid,
                message: localizedErrorText`公开到题库前至少需要挂载 1 个已发布公共知识导图节点`,
            });
            assertPublishableProblem({
                domainId,
                docId: _id,
                publicPid: current.pid,
                problemKind: current.problemKind,
                codeEvaluationStatus: $set.codeEvaluationStatus ?? current.codeEvaluationStatus,
                structureRevision: current.structureRevision,
                config: $set.config ?? current.config,
                data: ($set.data ?? current.data) as any,
                statementFormat: $set.statementFormat ?? current.statementFormat,
                programmingStatement: $set.programmingStatement ?? current.programmingStatement,
                content: $set.content ?? current.content,
            });
        }
        if ($set.content === current.content) delete $set.content;
        const structuralPatch = isStructuralPatch($set as any, $unset);
        const submissionLockedPatch = isSubmissionLockedPatch($set as any, $unset);
        const editorialPatch = isEditorialPatch($set as any, $unset);
        if (!options.skipStructureGuard && editorialPatch && (current.problemKind === undefined || !submissionLockedPatch)) {
            const activeContainers = await ProblemModel.listActiveDataWriteContainers(domainId, _id);
            if (activeContainers.length) {
                const facts = ProblemModel.activeDataWriteContainerFacts(activeContainers);
                throw new ProblemDataActiveContainerError(_id, facts.map((item) => item.title || item.id).join('、'), facts);
            }
        }
        let result: ProblemDoc | null;
        if (options.autoUnhide) {
            // A teacher may lock the problem while the contest worker is checking publication readiness.
            if ($set.hidden !== false || Object.keys($set).length !== 1 || Object.keys($unset).length) throw new ValidationError('hidden');
            result = await document.coll.findOneAndUpdate(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: _id,
                    authoringMode: { $ne: 'managed' },
                    lockHidden: { $ne: true },
                    archivedAt: { $exists: false },
                    structureRevision: current.structureRevision ?? { $exists: false },
                },
                { $set: { hidden: false } },
                { returnDocument: 'after' },
            );
            if (!result) throw new ProblemStructureConflictError(_id);
        } else if (current.problemKind !== undefined && structuralPatch && !options.skipStructureGuard) {
            const expectedRevision = options.expectedStructureRevision ?? current.structureRevision;
            assertStructureRevision(expectedRevision);
            parseProblemKind(current.problemKind);
            if ($set.problemKind !== undefined && $set.problemKind !== current.problemKind) {
                throw new ValidationError('problemKind');
            }
            if (submissionLockedPatch && (current.structureLockedAt || (await ProblemModel.materializeStartedContainerLock(domainId, _id)))) {
                throw new ProblemStructureConflictError(_id);
            }
            result = await document.coll.findOneAndUpdate(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: _id,
                    structureRevision: expectedRevision,
                    ...(submissionLockedPatch ? { structureLockedAt: { $exists: false } } : {}),
                },
                {
                    $set,
                    ...(Object.keys($unset).length ? { $unset } : {}),
                    $inc: { structureRevision: 1 },
                },
                { returnDocument: 'after' },
            );
            if (!result) throw new ProblemStructureConflictError(_id);
        } else {
            result = await document.set(domainId, document.TYPE_PROBLEM, _id, $set, $unset);
        }
        if (
            Object.hasOwn($set, 'config')
            || Object.hasOwn($unset, 'config')
            || Object.hasOwn($set, 'reference')
            || Object.hasOwn($unset, 'reference')
            || Object.hasOwn($set, 'data')
            || Object.hasOwn($unset, 'data')
        ) {
            await syncUnstartedSetRawMaxForProblem(domainId, _id);
        }
        const editPrevState: { hidden?: boolean; actor?: number } = options.autoUnhide
            ? { hidden: current.hidden, actor: 0 }
            : { hidden: current.hidden };
        if (options.waitForObservers) await bus.parallel('problem/edit', result, undefined, editPrevState);
        else bus.emit('problem/edit', result, undefined, editPrevState);
        return result;
    }

    static async beginAuthorizedWriteClaim(
        domainId: string,
        _id: number,
        user: ProblemAclUser,
        operation: string,
        options: {
            requestId?: string;
            selfRevokeUid?: number;
            capability?: ProblemWriteCapability;
            requiredPidNamespaceGrant?: 'manager';
        } = {},
    ): Promise<ProblemWriteClaim> {
        try {
            const prepareProblemWriteClaim = (global.Hydro?.model as any)?.permits?.prepareProblemWriteClaim;
            if (typeof prepareProblemWriteClaim !== 'function') {
                throw new TypeError('permits.prepareProblemWriteClaim is unavailable');
            }
            await prepareProblemWriteClaim(domainId, _id);
        } catch (error) {
            logger.error(
                'Problem write-claim preflight failed domain=%s pid=%d uid=%d operation=%s error=%o',
                domainId,
                _id,
                user._id,
                operation,
                error,
            );
            throw problemWritePreflightFailure(error);
        }
        await ProblemModel.refreshProblemAcl(user, domainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        const authorizedPdoc = await document.get(domainId, document.TYPE_PROBLEM, _id, [
            'domainId',
            'docType',
            'docId',
            'owner',
            'maintainer',
            'authoringMode',
            'hidden',
            'managedAuthoring',
            'pidNamespaceId',
            'aclMutationRevision',
            'aclMutationLocks',
            'aclWriteClaim',
        ] as any);
        if (!authorizedPdoc) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
        const requestId = options.requestId?.trim() || `problem-write:${operation}:${domainId}:${_id}:${new ObjectId().toHexString()}`;
        const claim = await acquireProblemWriteClaim(user, authorizedPdoc, requestId, operation, {
            selfRevokeUid: options.selfRevokeUid,
            capability: options.capability,
            requiredPidNamespaceGrant: options.requiredPidNamespaceGrant,
        });
        if (!claim) {
            if (authorizedPdoc.authoringMode === 'managed') {
                logger.warn(
                    'Managed write denied domain=%s pid=%d actor=%d operation=%s capability=%s result=denied',
                    domainId,
                    _id,
                    user._id,
                    operation,
                    options.capability || 'maintain',
                );
                await OplogModel.add({
                    type: 'problem.managed.write.denied',
                    domainId,
                    operator: user._id,
                    problemId: _id,
                    operation,
                    capability: options.capability || 'maintain',
                    result: 'denied',
                    time: new Date(),
                } as any);
            }
            throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
        }
        return claim;
    }

    static async withAuthorizedWriteClaim<T>(
        domainId: string,
        _id: number,
        user: ProblemAclUser,
        operation: string,
        work: (claim: ProblemWriteClaim) => Promise<T>,
        options: {
            requestId?: string;
            selfRevokeUid?: number;
            capability?: ProblemWriteCapability;
            requiredPidNamespaceGrant?: 'manager';
        } = {},
    ): Promise<T> {
        const claim = await ProblemModel.beginAuthorizedWriteClaim(domainId, _id, user, operation, options);
        try {
            const result = await work(claim);
            if (!(await clearProblemWriteClaim(claim))) {
                throw new Error(`problem write claim ownership lost before clear: ${claim.requestId}`);
            }
            return result;
        } catch (error) {
            if (
                error instanceof ValidationError ||
                error instanceof PermissionError ||
                error instanceof ForbiddenError ||
                error instanceof ProblemContributionConflictError ||
                error instanceof ProblemDataActiveContainerError ||
                error instanceof ProblemStructureConflictError ||
                error instanceof ProblemTagConflictError ||
                error instanceof ProblemIsReferencedError ||
                error instanceof ManagedProblemMetadataConflictError
            ) {
                if (!(await clearProblemWriteClaim(claim))) {
                    throw new Error(`problem write claim ownership lost after rejected request: ${claim.requestId}`, {
                        cause: error,
                    });
                }
                throw error;
            }
            let marked = false;
            try {
                marked = await markProblemWriteClaimError(claim, error);
            } catch (markerError) {
                logger.error(
                    'Problem write failed and ERROR marker write also failed domain=%s pid=%d requestId=%s error=%s markerError=%s',
                    domainId,
                    _id,
                    claim.requestId,
                    error,
                    markerError,
                );
                throw new Error(`problem write failed and ERROR marker could not be persisted: ${claim.requestId}`, { cause: error });
            }
            logger.error(
                'Problem write failed; durable claim retained domain=%s pid=%d actor=%d operation=%s requestId=%s marked=%s error=%s',
                domainId,
                _id,
                claim.actor,
                operation,
                claim.requestId,
                marked,
                error,
            );
            if (!marked) {
                throw new Error(`problem write claim vanished before ERROR marker: ${claim.requestId}`, { cause: error });
            }
            throw error;
        }
    }

    static async withAuthorizedStructuralWriteClaim<T>(
        domainId: string,
        pid: number,
        user: ProblemAclUser,
        operation: string,
        work: (claim: ProblemWriteClaim) => Promise<T>,
        options: { requestId?: string; capability?: ProblemWriteCapability } = {},
    ): Promise<T> {
        return ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pid,
            user,
            operation,
            async (claim) => {
                const current = await document.coll.findOne(
                    {
                        domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: pid,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': claim.capability,
                        'aclWriteClaim.state': 'active',
                    },
                    { projection: { problemKind: 1, structureRevision: 1, structureLockedAt: 1, archivedAt: 1 } },
                );
                if (!current) throw new Error(`problem write claim ownership lost before ${operation}: ${claim.requestId}`);
                if (current.problemKind === undefined) return work(claim);
                const expectedRevision = current.structureRevision;
                assertStructureRevision(expectedRevision);
                parseProblemKind(current.problemKind);
                if (current.archivedAt || current.structureLockedAt || (await ProblemModel.materializeStartedContainerLock(domainId, pid))) {
                    throw new ProblemStructureConflictError(pid);
                }
                const result = await work(claim);
                const bumped = await document.coll.updateOne(revisionClaimFilter(claim, expectedRevision), { $inc: { structureRevision: 1 } });
                if (bumped.matchedCount !== 1) throw new ProblemStructureConflictError(pid);
                return result;
            },
            options,
        );
    }

    static async listActiveDataWriteContainers(domainId: string, pid: number, now = new Date()) {
        const wrappers = await document.coll
            .find(
                {
                    docType: document.TYPE_PROBLEM,
                    'reference.domainId': domainId,
                    'reference.pid': pid,
                },
                { projection: { domainId: 1, docId: 1 } },
            )
            .toArray();
        const targets = [
            ...new Map([{ domainId, docId: pid }, ...wrappers].map((target) => [`${target.domainId}/${target.docId}`, target])).values(),
        ];
        const groups = await Promise.all(
            targets.map((target) =>
                document
                    .getMulti(target.domainId, document.TYPE_CONTEST, {
                        pids: target.docId,
                        rule: { $ne: 'homework' },
                        beginAt: { $lte: now },
                        endAt: { $gt: now },
                    } as any)
                    .project({ domainId: 1, docId: 1, title: 1, rule: 1, beginAt: 1, endAt: 1 })
                    .toArray(),
            ),
        );
        return groups.flat();
    }

    static activeDataWriteContainerFacts(activeContainers: any[]) {
        const facts = activeContainers.map((tdoc: any) => ({
            domainId: String(tdoc.domainId),
            id: String(tdoc.docId),
            title: tdoc.title,
            rule: tdoc.rule,
            beginAt: tdoc.beginAt,
            endAt: tdoc.endAt,
        }));
        return [...new Map(facts.map((fact) => [`${fact.domainId}/${fact.id}`, fact])).values()].sort((left, right) => {
            const domainOrder = left.domainId.localeCompare(right.domainId);
            return domainOrder || left.id.localeCompare(right.id);
        });
    }

    static activeDataWriteContainerFingerprint(domainId: string, pid: number, facts: ReturnType<typeof ProblemModel.activeDataWriteContainerFacts>) {
        const containers = facts.map((item) => ({
            domainId: item.domainId,
            id: item.id,
            title: item.title || null,
            rule: item.rule || null,
            beginAt: item.beginAt instanceof Date ? item.beginAt.toISOString() : item.beginAt || null,
            endAt: item.endAt instanceof Date ? item.endAt.toISOString() : item.endAt || null,
        }));
        return createHash('sha256').update(JSON.stringify({ domainId, pid, containers })).digest('hex');
    }

    static async assertActiveContainerWriteAllowed(
        current: ProblemDoc,
        user: ProblemAclUser,
        operation: ProblemDataWriteOperation,
        requestId: string,
        confirmation: ProblemDataWriteConfirmation | undefined,
        scope: 'data' | 'statement',
    ): Promise<void> {
        const activeContainers = await ProblemModel.listActiveDataWriteContainers(current.domainId, current.docId);
        if (!activeContainers.length) return;
        const facts = ProblemModel.activeDataWriteContainerFacts(activeContainers);
        const administrator = ProblemModel.isProblemBankAdmin(user);
        const establishedDataMaintainer = ProblemModel.canMaintainProblem(user, current) || ProblemModel.canAuthorProblem(user, current);
        if (!administrator && (scope !== 'data' || !establishedDataMaintainer)) {
            logger.warn(
                'Active-container %s write rejected domain=%s pid=%d actor=%d operation=%s requestId=%s containers=%o result=denied',
                scope,
                current.domainId,
                current.docId,
                user._id,
                operation,
                requestId,
                facts.map((item) => item.id),
            );
            throw new ProblemDataActiveContainerError(current.docId, facts.map((item) => item.title || item.id).join('、'), facts);
        }
        if (!administrator) return;
        const now = Date.now();
        const currentFingerprint = ProblemModel.activeDataWriteContainerFingerprint(current.domainId, current.docId, facts);
        const confirmationValid =
            confirmation?.domainId === current.domainId &&
            confirmation.pid === current.docId &&
            confirmation.actor === user._id &&
            confirmation.operation === operation &&
            confirmation.containerFingerprint === currentFingerprint &&
            Number.isSafeInteger(confirmation.issuedAt) &&
            confirmation.issuedAt <= now &&
            now - confirmation.issuedAt <= PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS &&
            !!confirmation.requestId;
        if (!confirmationValid) {
            logger.warn(
                'Active-container admin %s confirmation required domain=%s pid=%d actor=%d operation=%s requestId=%s confirmationRequestId=%s containers=%o result=confirmation-required',
                scope,
                current.domainId,
                current.docId,
                user._id,
                operation,
                requestId,
                confirmation?.requestId || '-',
                facts.map((item) => item.id),
            );
            throw new ProblemDataActiveContainerError(current.docId, facts.map((item) => item.title || item.id).join('、'), facts);
        }
        await OplogModel.add({
            type: `problem.${scope}.active-container-override`,
            domainId: current.domainId,
            operator: user._id,
            problemId: current.docId,
            operation,
            requestId,
            confirmationRequestId: confirmation.requestId,
            confirmationIssuedAt: new Date(confirmation.issuedAt),
            containerFingerprint: currentFingerprint,
            containerIds: facts.map((item) => item.id),
            result: 'confirmed',
            time: new Date(),
        } as any);
        logger.warn(
            'Active-container admin %s write confirmed domain=%s pid=%d actor=%d operation=%s requestId=%s confirmationRequestId=%s containers=%o result=confirmed',
            scope,
            current.domainId,
            current.docId,
            user._id,
            operation,
            requestId,
            confirmation.requestId,
            facts.map((item) => item.id),
        );
    }

    /**
     * Evaluation-only write path. Historical contest usage may lock statement
     * structure, but data maintenance is allowed again once no referenced
     * contest/exam is currently active.
     */
    static async withAuthorizedDataWriteClaim<T>(
        domainId: string,
        pid: number,
        user: ProblemAclUser,
        operation: string,
        work: (claim: ProblemWriteClaim) => Promise<T>,
        options: {
            requestId?: string;
            activeContainerConfirmation?: ProblemDataWriteConfirmation;
            confirmationOperation?: ProblemDataWriteOperation;
            bumpStructureRevision?: boolean;
        } = {},
    ): Promise<T> {
        return ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pid,
            user,
            operation,
            async (claim) => {
                const liveResult = await withLivePidNamespaceGrant(claim, async () => {
                    const current = await document.coll.findOne(
                        {
                            domainId,
                            docType: document.TYPE_PROBLEM,
                            docId: pid,
                            'aclWriteClaim.requestId': claim.requestId,
                            'aclWriteClaim.actor': claim.actor,
                            'aclWriteClaim.operation': claim.operation,
                            'aclWriteClaim.capability': 'data',
                            'aclWriteClaim.state': 'active',
                        },
                        {
                            projection: {
                                domainId: 1,
                                docId: 1,
                                owner: 1,
                                maintainer: 1,
                                authoringMode: 1,
                                hidden: 1,
                                managedAuthoring: 1,
                                problemKind: 1,
                                structureRevision: 1,
                                structureLockedAt: 1,
                                archivedAt: 1,
                            },
                        },
                    );
                    if (!current) throw new Error(`problem write claim ownership lost before ${operation}: ${claim.requestId}`);
                    if (current.archivedAt) throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能修改评测数据`);
                    if (claim.pidNamespaceGrant === 'editAll' && current.structureLockedAt) {
                        throw new ProblemStructureConflictError(pid);
                    }
                    await ProblemModel.assertActiveContainerWriteAllowed(
                        current,
                        user,
                        options.confirmationOperation || (operation as ProblemDataWriteOperation),
                        claim.requestId,
                        options.activeContainerConfirmation,
                        'data',
                    );
                    const result = await work(claim);
                    if (current.problemKind !== undefined && options.bumpStructureRevision !== false) {
                        assertStructureRevision(current.structureRevision);
                        const bumped = await document.coll.updateOne(dataRevisionClaimFilter(claim, current.structureRevision), {
                            $inc: { structureRevision: 1 },
                        });
                        if (bumped.matchedCount !== 1) throw new ProblemStructureConflictError(pid);
                    }
                    return { result };
                });
                if (!liveResult) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
                return liveResult.result;
            },
            { requestId: options.requestId, capability: 'data' },
        );
    }

    /**
     * Additional-file write path (`edit_statement || edit_data`).
     * Uses `data` when the actor holds `edit_data`, otherwise `content` (`edit_statement`).
     * Never grants access to `testdata` or `config.yaml`.
     */
    static async withAuthorizedAdditionalFileWriteClaim<T>(
        domainId: string,
        pid: number,
        user: ProblemAclUser,
        operation: string,
        work: (claim: ProblemWriteClaim) => Promise<T>,
        options: {
            requestId?: string;
            activeContainerConfirmation?: ProblemDataWriteConfirmation;
            confirmationOperation?: ProblemDataWriteOperation;
            bumpStructureRevision?: boolean;
        } = {},
    ): Promise<T> {
        await ProblemModel.refreshProblemAcl(user, domainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        const preliminary = await document.coll.findOne(
            { domainId, docType: document.TYPE_PROBLEM, docId: pid },
            { projection: { domainId: 1, docId: 1, owner: 1, maintainer: 1, authoringMode: 1, hidden: 1, managedAuthoring: 1, pidNamespaceId: 1 } },
        );
        if (!preliminary) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
        const capability: 'data' | 'content' = canEditProblemDataAccess(user, preliminary as ProblemDoc) ? 'data' : 'content';
        return ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pid,
            user,
            operation,
            async (claim) => {
                const liveResult = await withLivePidNamespaceGrant(claim, async () => {
                    const current = await document.coll.findOne(
                        {
                            domainId,
                            docType: document.TYPE_PROBLEM,
                            docId: pid,
                            'aclWriteClaim.requestId': claim.requestId,
                            'aclWriteClaim.actor': claim.actor,
                            'aclWriteClaim.operation': claim.operation,
                            'aclWriteClaim.capability': capability,
                            'aclWriteClaim.state': 'active',
                        },
                        {
                            projection: {
                                domainId: 1,
                                docId: 1,
                                owner: 1,
                                maintainer: 1,
                                authoringMode: 1,
                                hidden: 1,
                                managedAuthoring: 1,
                                problemKind: 1,
                                structureRevision: 1,
                                structureLockedAt: 1,
                                archivedAt: 1,
                            },
                        },
                    );
                    if (!current) throw new Error(`problem write claim ownership lost before ${operation}: ${claim.requestId}`);
                    if (current.archivedAt) throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能修改附加文件`);
                    if (claim.pidNamespaceGrant === 'editAll' && current.structureLockedAt) {
                        throw new ProblemStructureConflictError(pid);
                    }
                    await ProblemModel.assertActiveContainerWriteAllowed(
                        current,
                        user,
                        options.confirmationOperation || (operation as ProblemDataWriteOperation),
                        claim.requestId,
                        options.activeContainerConfirmation,
                        capability === 'content' ? 'statement' : 'data',
                    );
                    const result = await work(claim);
                    if (current.problemKind !== undefined && options.bumpStructureRevision !== false) {
                        assertStructureRevision(current.structureRevision);
                        const bumped = await document.coll.updateOne(dataRevisionClaimFilter(claim, current.structureRevision), {
                            $inc: { structureRevision: 1 },
                        });
                        if (bumped.matchedCount !== 1) throw new ProblemStructureConflictError(pid);
                    }
                    return { result };
                });
                if (!liveResult) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
                return liveResult.result;
            },
            { requestId: options.requestId, capability },
        );
    }

    private static async assertDirectStructureWritable(
        domainId: string,
        pid: number,
        testdata = false,
        testdataNames: string[] = [],
    ): Promise<ProblemDoc> {
        const pdoc = await document.coll.findOne(
            {
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: pid,
            },
            {
                projection: {
                    domainId: 1,
                    docId: 1,
                    pid: 1,
                    problemKind: 1,
                    codeEvaluationStatus: 1,
                    config: 1,
                    [testdata ? 'data' : 'additional_file']: 1,
                    structureLockedAt: 1,
                    archivedAt: 1,
                    authoringMode: 1,
                },
            },
        );
        if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
        if (pdoc.authoringMode === 'managed') {
            logger.error('Raw managed problem file write rejected domain=%s pid=%d names=%o', domainId, pid, testdataNames);
            throw new ValidationError('authoringMode', null, localizedErrorText`托管题文件必须使用授权写入口`);
        }
        if (pdoc.problemKind === undefined) return pdoc as ProblemDoc;
        const problemKind = parseProblemKind(pdoc.problemKind);
        if (testdata && problemKind !== 'programming' && !structuredProblemUsesTestdata(problemKind, pdoc.config)) {
            throw new ValidationError('problemKind', null, localizedErrorText`结构化题不接受 testdata/config.yaml 文件写入`);
        }
        if (testdata && problemKind !== 'programming' && testdataNames.some(isProblemConfigFilename)) {
            throw new ValidationError('name', null, localizedErrorText`结构化题配置不通过 testdata 文件修改`);
        }
        if (pdoc.archivedAt || pdoc.structureLockedAt || (await ProblemModel.materializeStartedContainerLock(domainId, pid))) {
            throw new ProblemStructureConflictError(pid);
        }
        return pdoc as ProblemDoc;
    }

    private static async bumpDirectStructureRevision(domainId: string, pid: number): Promise<void> {
        const result = await document.coll.updateOne(
            {
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: pid,
                problemKind: { $exists: true },
                structureLockedAt: { $exists: false },
            },
            { $inc: { structureRevision: 1 } },
        );
        if (result.matchedCount !== 1) throw new ProblemStructureConflictError(pid);
    }

    static async editWithClaim(
        claim: ProblemWriteClaim,
        $set: Partial<ProblemDoc>,
        requestedUnset: Record<string, unknown> = {},
        options: {
            expectedStructureRevision?: number;
            expectedTag?: string[];
            requireExpectedStructureRevision?: boolean;
            draftPlacement?: DraftTrainingChange;
            skipStructureGuard?: boolean;
            activeContainerConfirmation?: ProblemDataWriteConfirmation;
            user?: ProblemAclUser;
        } = {},
    ): Promise<ProblemDoc> {
        const domainId = claim.domainId;
        const _id = claim.pid;

        const delpid = $set.pid === '';
        const ddoc = await DomainModel.get(domainId);
        const $unset = { ...requestedUnset, ...(delpid ? { pid: '' } : {}) };
        if (delpid) {
            delete $set.pid;
            $set.sort = sortable(`P${_id}`, ddoc.namespaces);
        } else if ($set.pid) {
            $set.sort = sortable($set.pid, ddoc.namespaces);
        }
        const requestedFields = [...new Set([...Object.keys($set), ...Object.keys($unset)])];
        const current = await document.coll.findOne(
            {
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: _id,
                'aclWriteClaim.requestId': claim.requestId,
                'aclWriteClaim.actor': claim.actor,
                'aclWriteClaim.operation': claim.operation,
                'aclWriteClaim.capability': claim.capability,
                'aclWriteClaim.state': 'active',
            },
            {
                projection: {
                    ...Object.fromEntries(requestedFields.map((field) => [field, 1])),
                    domainId: 1,
                    docId: 1,
                    content: 1,
                    html: 1,
                    statementFormat: 1,
                    programmingStatement: 1,
                    antiAiMarkers: 1,
                    config: 1,
                    data: 1,
                    pid: 1,
                    problemKind: 1,
                    codeEvaluationStatus: 1,
                    structureRevision: 1,
                    structureLockedAt: 1,
                    archivedAt: 1,
                    hidden: 1,
                    schoolBank: 1,
                    authoringMode: 1,
                    managedAuthoring: 1,
                    knowledgeMapId: 1,
                    knowledgeNodeIds: 1,
                },
            },
        );
        if (!current) throw new Error(`problem write claim ownership lost before edit: ${claim.requestId}`);
        if (current.archivedAt && isStructuralPatch($set as any, $unset)) {
            throw new ValidationError('archivedAt', null, localizedErrorText`已归档题目不能修改题面或评测结构`);
        }
        $set = canonicalizeProgrammingStatementPatch(current as ProblemDoc, $set, $unset);
        const confirmedProgrammingStatement = captureProgrammingStatementWrite($set);
        const statementTouched = statementPatchChangesCurrent(current as ProblemDoc, $set as Record<string, unknown>, $unset);
        let antiAiMarkersTouched = Object.hasOwn($set, 'antiAiMarkers') || Object.hasOwn($unset, 'antiAiMarkers');
        if (Object.hasOwn($unset, 'antiAiMarkers')) {
            throw new ValidationError('antiAiMarkers', null, localizedErrorText`删除全部防 AI 标记必须提交空标记列表`);
        }
        if (touchesSelfCheckPrivateFields($set as Record<string, unknown>, $unset)) {
            throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
        }
        const currentAntiAiMarkers =
            current.antiAiMarkers === undefined ? undefined : assertStoredAntiAiMarkers(current.antiAiMarkers, current as ProblemDoc);
        if (statementTouched && currentAntiAiMarkers?.markers.length && !antiAiMarkersTouched) {
            throw new ValidationError('antiAiMarkers', null, localizedErrorText`题面包含防 AI 标记，编辑题面时必须同时提交重新定位结果`);
        }
        if (Object.hasOwn($set, 'antiAiMarkers')) {
            try {
                $set.antiAiMarkers = canonicalAntiAiMarkers($set.antiAiMarkers, { ...current, ...$set } as ProblemDoc, current.antiAiMarkers);
            } catch (error) {
                logger.warn(
                    'Anti AI marker write rejected domain=%s pid=%d actor=%d operation=%s stage=canonicalize result=denied error=%o',
                    domainId,
                    _id,
                    claim.actor,
                    claim.operation,
                    error,
                );
                throw new ValidationError('antiAiMarkers', null, localizedErrorText`防 AI 标记位置无效，请重新定位后再保存`);
            }
        }
        const confirmedAntiAiMarkers = Object.hasOwn($set, 'antiAiMarkers') ? cloneDeep($set.antiAiMarkers) : undefined;
        let managedGuard: ReturnType<typeof managedProblemPatchCapability> | null = null;
        let confirmedManagedMindmapNodeIds: string[] | null = null;
        let mirroredManagedKnowledgeNodeIds = false;
        if (current.authoringMode === 'managed') {
            managedGuard = managedProblemPatchCapability(current, $set, $unset);
            if (managedGuard.immutableFields.length || !problemWriteCapabilityAllows(claim.capability, managedGuard.capability)) {
                await auditManagedClaimPatchDenied(claim, managedGuard, 'request');
                throw new ValidationError('fields', null, localizedErrorText`写入字段超出当前托管题写入凭据`);
            }
            if (managedGuard.publishes) {
                await auditManagedClaimPatchDenied(claim, managedGuard, 'request');
                throw new ValidationError('hidden', null, localizedErrorText`托管草稿必须从统一题库审核入口发布`);
            }
            confirmedManagedMindmapNodeIds = await canonicalizeManagedDraftMindmapPatch(current, $set, options.user);
            mirroredManagedKnowledgeNodeIds = Object.hasOwn($set, 'knowledgeNodeIds');
            managedGuard = managedProblemPatchCapability(current, $set, $unset);
            if (managedGuard.immutableFields.length || !problemWriteCapabilityAllows(claim.capability, managedGuard.capability)) {
                await auditManagedClaimPatchDenied(claim, managedGuard, 'request');
                throw new ValidationError('fields', null, localizedErrorText`知识节点物化结果超出托管题写入凭据`);
            }
        }
        const preserveProgrammingTagPair =
            current.authoringMode !== 'managed' &&
            (current.problemKind === undefined || parseProblemKind(current.problemKind) === 'programming') &&
            !touchesProgrammingTagPair($set as Record<string, unknown>, $unset);
        const knowledgePairRequired = await canonicalizeStructuredKnowledgePatch(current, $set, $unset, claim, 'request', {
            allowMapChange: claim.operation === 'programming-tag-normalize',
        });
        const confirmedProgrammingTagPair =
            claim.operation === 'programming-tag-normalize'
                ? {
                      tags: Array.isArray($set.tag) ? [...$set.tag] : [],
                      mapId: String($set.knowledgeMapId || ''),
                      nodeIds: Array.isArray($set.knowledgeNodeIds) ? $set.knowledgeNodeIds.map(String) : [],
                  }
                : null;
        await bus.parallel('problem/before-edit', $set, $unset);
        if (touchesSelfCheckPrivateFields($set as Record<string, unknown>, $unset)) {
            throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
        }
        assertProgrammingStatementWriteUnchanged(confirmedProgrammingStatement, $set, $unset);
        assertPublicProgrammingStatementReady(current as ProblemDoc, $set, $unset);
        if (
            confirmedAntiAiMarkers !== undefined &&
            (!Object.hasOwn($set, 'antiAiMarkers') || Object.hasOwn($unset, 'antiAiMarkers') || !isEqual($set.antiAiMarkers, confirmedAntiAiMarkers))
        ) {
            throw new ValidationError('antiAiMarkers', null, localizedErrorText`写入钩子不能改变已验证的防 AI 标记`);
        }
        if (confirmedAntiAiMarkers === undefined && (Object.hasOwn($set, 'antiAiMarkers') || Object.hasOwn($unset, 'antiAiMarkers'))) {
            throw new ValidationError('antiAiMarkers', null, localizedErrorText`写入钩子不能新增或删除防 AI 标记`);
        }
        const finalStatementTouched = statementPatchChangesCurrent(current as ProblemDoc, $set as Record<string, unknown>, $unset);
        if (currentAntiAiMarkers?.markers.length && finalStatementTouched && !Object.hasOwn($set, 'antiAiMarkers')) {
            throw new ValidationError('antiAiMarkers', null, localizedErrorText`写入钩子不能绕过防 AI 标记重新定位`);
        }
        if (Object.hasOwn($set, 'antiAiMarkers')) {
            assertStoredAntiAiMarkers($set.antiAiMarkers, { ...current, ...$set } as ProblemDoc);
            const markerDocumentUnchanged = currentAntiAiMarkers
                ? isEqual($set.antiAiMarkers, currentAntiAiMarkers)
                : $set.antiAiMarkers.markers.length === 0;
            if (markerDocumentUnchanged) {
                delete $set.antiAiMarkers;
                antiAiMarkersTouched = false;
            }
        }
        const hookTagFields = [...Object.keys($set), ...Object.keys($unset)].filter((field) =>
            ['tag', 'knowledgeMapId', 'knowledgeNodeIds'].some((root) => field === root || field.startsWith(`${root}.`)),
        );
        if (preserveProgrammingTagPair && hookTagFields.length) {
            logger.warn(
                'Programming tag hook write rejected domain=%s pid=%d actor=%d operation=%s stage=after-hook result=denied fields=%o',
                domainId,
                _id,
                claim.actor,
                claim.operation,
                hookTagFields,
            );
            throw new ValidationError('tag', null, localizedErrorText`未请求标签变更时，写入钩子不能修改编程题标签`);
        }
        if (
            confirmedProgrammingTagPair &&
            (!Array.isArray($set.tag) ||
                !isEqual($set.tag, confirmedProgrammingTagPair.tags) ||
                String($set.knowledgeMapId || '') !== confirmedProgrammingTagPair.mapId ||
                !Array.isArray($set.knowledgeNodeIds) ||
                !isEqual($set.knowledgeNodeIds.map(String), confirmedProgrammingTagPair.nodeIds) ||
                Object.keys($unset).some((field) =>
                    ['tag', 'knowledgeMapId', 'knowledgeNodeIds'].some((root) => field === root || field.startsWith(`${root}.`)),
                ))
        ) {
            logger.warn(
                'Programming tag confirmed pair rejected domain=%s pid=%d actor=%d operation=%s stage=after-hook result=changed-by-hook',
                domainId,
                _id,
                claim.actor,
                claim.operation,
            );
            throw new ValidationError('tag', null, localizedErrorText`写入钩子不能改变用户已确认的标签结果`);
        }
        if (current.authoringMode === 'managed') {
            if (
                confirmedManagedMindmapNodeIds &&
                (!Array.isArray($set.managedAuthoring?.selectedMindmapNodeIds) ||
                    !isEqual($set.managedAuthoring.selectedMindmapNodeIds.map(String), confirmedManagedMindmapNodeIds) ||
                    (mirroredManagedKnowledgeNodeIds &&
                        (!Array.isArray($set.knowledgeNodeIds) ||
                            Object.hasOwn($unset, 'knowledgeNodeIds') ||
                            !isEqual($set.knowledgeNodeIds.map(String), confirmedManagedMindmapNodeIds))))
            ) {
                logger.warn(
                    'Managed mindmap suggestion rejected domain=%s pid=%d actor=%d operation=%s stage=after-hook result=changed-by-hook',
                    domainId,
                    _id,
                    claim.actor,
                    claim.operation,
                );
                throw new ValidationError('knowledgeNodeIds', null, localizedErrorText`写入钩子不能改变已验证的知识节点建议`);
            }
            const finalGuard = managedProblemPatchCapability(current, $set, $unset);
            if (finalGuard.immutableFields.length || !problemWriteCapabilityAllows(claim.capability, finalGuard.capability)) {
                await auditManagedClaimPatchDenied(claim, finalGuard, 'after-hook');
                throw new ValidationError('fields', null, localizedErrorText`写入钩子产生了超出托管题凭据的字段`);
            }
            if (finalGuard.publishes) {
                await auditManagedClaimPatchDenied(claim, finalGuard, 'after-hook');
                throw new ValidationError('hidden', null, localizedErrorText`托管草稿必须从统一题库审核入口发布`);
            }
            managedGuard = finalGuard;
        }
        await canonicalizeStructuredKnowledgePatch(current, $set, $unset, claim, 'after-hook', {
            requireKnowledgePair: knowledgePairRequired,
            allowMapChange: claim.operation === 'programming-tag-normalize',
        });
        if (current.archivedAt && isStructuralPatch($set as any, $unset)) {
            throw new ValidationError('archivedAt', null, localizedErrorText`写入钩子不能修改已归档题目的题面或评测结构`);
        }
        assertCodeEvaluationLifecyclePatchWithTrace(current as ProblemDoc, $set as Record<string, unknown>, $unset, {
            actor: claim.actor,
            operation: claim.operation,
            stage: 'claim-edit',
        });
        const publishes = publishesProblemPatch($set as Record<string, unknown>, $unset);
        if (current.archivedAt && publishes) throw new ValidationError('hidden');
        if (publishes) {
            const effectiveKnowledgeIds = Object.hasOwn($set, 'knowledgeNodeIds')
                ? $set.knowledgeNodeIds
                : resolveProblemKnowledgeNodeIds(current, `problem ${domainId}/${_id}`);
            await assertProblemHasPublishedPublicMindmapNode(effectiveKnowledgeIds, {
                docId: _id,
                pid: current.pid,
                message: localizedErrorText`公开到题库前至少需要挂载 1 个已发布公共知识导图节点`,
            });
            assertPublishableProblem({
                domainId,
                docId: _id,
                publicPid: current.pid,
                actor: claim.actor,
                problemKind: current.problemKind,
                codeEvaluationStatus: $set.codeEvaluationStatus ?? current.codeEvaluationStatus,
                structureRevision: current.structureRevision,
                config: $set.config ?? current.config,
                data: ($set.data ?? current.data) as any,
                statementFormat: $set.statementFormat ?? current.statementFormat,
                programmingStatement: $set.programmingStatement ?? current.programmingStatement,
                content: $set.content ?? current.content,
            });
        }
        if ($set.content === current.content) delete $set.content;
        // The editor submits the canonical statement even for a title change.
        // Exclude it only after validating the projection and the write hooks.
        if (
            confirmedProgrammingStatement &&
            !finalStatementTouched &&
            $set.statementFormat === current.statementFormat &&
            $set.html === (current.html ?? false)
        ) {
            delete $set.statementFormat;
            delete $set.programmingStatement;
            delete $set.html;
        }
        const structuralPatch = options.draftPlacement !== undefined || isStructuralPatch($set as any, $unset);
        const submissionLockedPatch = options.draftPlacement !== undefined || isSubmissionLockedPatch($set as any, $unset);
        const editorialPatch = isEditorialPatch($set as any, $unset);
        const allowHistoricalStructureLock =
            current.problemKind !== undefined && !options.skipStructureGuard && !submissionLockedPatch && (!structuralPatch || editorialPatch);
        if (!options.skipStructureGuard && editorialPatch && (current.problemKind === undefined || !submissionLockedPatch)) {
            if (!options.user) {
                const activeContainers = await ProblemModel.listActiveDataWriteContainers(domainId, _id);
                if (activeContainers.length) {
                    const facts = ProblemModel.activeDataWriteContainerFacts(activeContainers);
                    throw new ProblemDataActiveContainerError(_id, facts.map((item) => item.title || item.id).join('、'), facts);
                }
            } else {
                await ProblemModel.assertActiveContainerWriteAllowed(
                    current,
                    options.user,
                    'statement-edit',
                    claim.requestId,
                    options.activeContainerConfirmation,
                    'statement',
                );
            }
        }
        let result: ProblemDoc | null;
        const legacyAntiAiBootstrap =
            current.problemKind === undefined && antiAiMarkersTouched && !options.skipStructureGuard && current.structureRevision === undefined;
        const legacyAntiAiRevisioned =
            current.problemKind === undefined && antiAiMarkersTouched && !options.skipStructureGuard && current.structureRevision !== undefined;
        if (legacyAntiAiBootstrap) {
            if (options.expectedStructureRevision !== 0) throw new ProblemStructureConflictError(_id);
            result = await commitProblemWriteClaimUpdate(claim, $set, $unset, managedGuard?.capability || claim.capability, {
                expectedStructureRevisionAbsent: true,
                expectedTag: options.expectedTag,
            });
        } else if (legacyAntiAiRevisioned) {
            assertStructureRevision(options.expectedStructureRevision);
            result = await commitProblemWriteClaimUpdate(claim, $set, $unset, managedGuard?.capability || claim.capability, {
                expectedStructureRevision: options.expectedStructureRevision,
                expectedTag: options.expectedTag,
            });
        } else if (current.problemKind !== undefined && structuralPatch && !options.skipStructureGuard) {
            if (options.requireExpectedStructureRevision) {
                assertStructureRevision(options.expectedStructureRevision);
            }
            const expectedRevision = options.expectedStructureRevision ?? current.structureRevision;
            assertStructureRevision(expectedRevision);
            parseProblemKind(current.problemKind);
            if ($set.problemKind !== undefined && $set.problemKind !== current.problemKind) {
                throw new ValidationError('problemKind');
            }
            if (submissionLockedPatch && (current.structureLockedAt || (await ProblemModel.materializeStartedContainerLock(domainId, _id)))) {
                throw new ProblemStructureConflictError(_id);
            }
            result = await commitProblemWriteClaimUpdate(claim, $set, $unset, managedGuard?.capability || claim.capability, {
                expectedStructureRevision: expectedRevision,
                draftPlacement: options.draftPlacement,
                expectedTag: options.expectedTag,
                allowHistoricalStructureLock,
            });
        } else {
            result = await commitProblemWriteClaimUpdate(claim, $set, $unset, managedGuard?.capability || claim.capability, {
                expectedStructureRevision: options.expectedStructureRevision,
                expectedTag: options.expectedTag,
                allowHistoricalStructureLock,
            });
        }
        if (!result && (options.expectedTag !== undefined || options.expectedStructureRevision !== undefined)) {
            const live = await document.coll.findOne(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: _id,
                    'aclWriteClaim.requestId': claim.requestId,
                    'aclWriteClaim.actor': claim.actor,
                    'aclWriteClaim.operation': claim.operation,
                    'aclWriteClaim.capability': claim.capability,
                    'aclWriteClaim.state': 'active',
                },
                { projection: { tag: 1, structureRevision: 1, structureLockedAt: 1 } },
            );
            if (live && options.expectedTag !== undefined && !isEqual(Array.isArray(live.tag) ? live.tag : [], options.expectedTag)) {
                throw new ProblemTagConflictError(_id);
            }
            if (
                live &&
                options.expectedStructureRevision !== undefined &&
                ((!allowHistoricalStructureLock && live.structureLockedAt) || live.structureRevision !== options.expectedStructureRevision)
            ) {
                throw new ProblemStructureConflictError(_id);
            }
        }
        if (!result) throw new Error(`problem write claim ownership lost during edit: ${claim.requestId}`);
        if (
            Object.hasOwn($set, 'config')
            || Object.hasOwn($unset, 'config')
            || Object.hasOwn($set, 'reference')
            || Object.hasOwn($unset, 'reference')
            || Object.hasOwn($set, 'data')
            || Object.hasOwn($unset, 'data')
        ) {
            await syncUnstartedSetRawMaxForProblem(domainId, _id);
        }
        const claimPrevState: { hidden?: boolean; actor?: number } = { hidden: current.hidden, actor: claim.actor };
        if (current.authoringMode !== 'managed' && current.hidden === true && result.hidden === false) {
            if (typeof parallelAllSettled === 'function') {
                await parallelAllSettled('problem/edit', result, claim.requestId, claimPrevState);
            } else {
                await bus.parallel('problem/edit', result, claim.requestId, claimPrevState);
            }
        } else {
            bus.emit('problem/edit', result, claim.requestId, claimPrevState);
        }
        return result;
    }

    /** HTTP/service-token metadata write entrypoint. */
    static async saveProgrammingStatement(input: {
        domainId: string;
        pid: number;
        user: ProblemAclUser;
        expectedStructureRevision: number;
        programmingStatement: unknown;
        draftPlacement?: DraftTrainingChange;
        activeContainerConfirmation?: ProblemDataWriteConfirmation;
        conversionFingerprint?: string;
        conversionUnclassified?: string;
        metadata?: Partial<ProblemDoc>;
    }): Promise<ProblemDoc> {
        assertStructureRevision(input.expectedStructureRevision);
        const current = await document.coll.findOne(
            { domainId: input.domainId, docType: document.TYPE_PROBLEM, docId: input.pid },
            {
                projection: {
                    domainId: 1,
                    docId: 1,
                    pid: 1,
                    problemKind: 1,
                    content: 1,
                    statementFormat: 1,
                    programmingStatement: 1,
                    structureRevision: 1,
                    config: 1,
                    hidden: 1,
                },
            },
        );
        if (!current) throw new ProblemNotFoundError(input.domainId, input.pid);
        if (effectiveProblemKind(current) !== 'programming') throw new ValidationError('problemKind');
        if (current.statementFormat !== undefined && !['structured-v1', 'legacy-import-v1'].includes(current.statementFormat)) {
            throw new ValidationError('statementFormat');
        }
        const forbiddenMetadata = Object.keys(input.metadata || {}).filter((field) =>
            ['content', 'statementFormat', 'programmingStatement', 'html'].includes(field),
        );
        if (forbiddenMetadata.length) throw new ValidationError('metadata');
        const converting = current.statementFormat !== 'structured-v1';
        try {
            if (converting) {
                if (!input.conversionFingerprint) {
                    throw new ValidationError('conversionFingerprint', null, localizedErrorText`旧题面必须先完成显式转换预览`);
                }
                assertLegacyProgrammingStatementFingerprint(current.content, input.conversionFingerprint);
                if (input.conversionUnclassified === undefined) {
                    throw new ValidationError('conversionUnclassified', null, localizedErrorText`旧题面转换必须显式确认未归类内容`);
                }
                if (input.conversionUnclassified.trim()) {
                    throw new ValidationError('conversionUnclassified', null, localizedErrorText`旧题面仍有未归类内容，不能转换`);
                }
            } else if (input.conversionFingerprint !== undefined || input.conversionUnclassified !== undefined) {
                throw new ValidationError('conversionFingerprint', null, localizedErrorText`结构化题面不接受重复转换`);
            }
            const programmingStatement = normalizeProgrammingStatement(input.programmingStatement);
            const nextConfig = Object.hasOwn(input.metadata || {}, 'config') ? input.metadata?.config : current.config;
            const nextHidden = Object.hasOwn(input.metadata || {}, 'hidden') ? input.metadata?.hidden : current.hidden;
            if (nextHidden !== true) {
                try {
                    assertProgrammingStatementComplete(programmingStatement, nextConfig);
                } catch (error) {
                    if (error instanceof ProgrammingStatementValidationError) {
                        throw localizeErrorParameter(
                            new ValidationError(error.field, null, error.message),
                            2,
                            error.localizedMessage.template,
                            ...error.localizedMessage.params,
                        );
                    }
                    throw error;
                }
            }
            const result = await ProblemModel.editAuthorized(
                input.domainId,
                input.pid,
                {
                    ...(input.metadata || {}),
                    statementFormat: 'structured-v1',
                    programmingStatement,
                },
                input.user,
                {},
                {
                    expectedStructureRevision: input.expectedStructureRevision,
                    draftPlacement: input.draftPlacement,
                    activeContainerConfirmation: input.activeContainerConfirmation,
                },
            );
            logger.info(
                'Programming statement saved domain=%s pid=%s docId=%d actor=%d statementFormat=structured-v1 revision=%d stage=%s result=success',
                input.domainId,
                result.pid || '-',
                input.pid,
                input.user._id,
                result.structureRevision,
                converting ? 'convert' : 'edit',
            );
            await OplogModel.add({
                type: converting ? 'problem.statement.convert' : 'problem.statement.edit',
                domainId: input.domainId,
                operator: input.user._id,
                problemId: input.pid,
                statementFormat: 'structured-v1',
                revision: result.structureRevision,
                result: 'success',
                time: new Date(),
            } as any);
            return result;
        } catch (error) {
            logger.warn(
                'Programming statement save rejected domain=%s pid=%s docId=%d actor=%d statementFormat=%s revision=%s stage=%s result=denied error=%o',
                input.domainId,
                current.pid || '-',
                input.pid,
                input.user._id,
                current.statementFormat || 'legacy',
                current.structureRevision ?? '-',
                converting ? 'convert' : 'edit',
                error,
            );
            const formError = programmingStatementFormError(error);
            if (formError) throw formError;
            throw error;
        }
    }

    /** HTTP/service-token metadata write entrypoint. */
    static async editAuthorized(
        domainId: string,
        _id: number,
        $set: Partial<ProblemDoc>,
        user: ProblemAclUser,
        requestedUnset: Record<string, unknown> = {},
        options: {
            expectedStructureRevision?: number;
            draftPlacement?: DraftTrainingChange;
            expectedTag?: string[];
            activeContainerConfirmation?: ProblemDataWriteConfirmation;
        } = {},
    ): Promise<ProblemDoc> {
        const preliminary = await document.coll.findOne({ domainId, docType: document.TYPE_PROBLEM, docId: _id });
        if (!preliminary) throw new ProblemNotFoundError(domainId, _id);
        const changesPlacement = options.draftPlacement !== undefined;
        if (changesPlacement) {
            if (!ProblemModel.canAssignManagedAuthor(user)) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
            if (preliminary.authoringMode !== 'managed' || preliminary.problemKind !== 'programming') throw new ValidationError('trainingId');
            assertStructureRevision(options.expectedStructureRevision);
        }
        const legacyNonMaintainer = preliminary.authoringMode !== 'managed' && !canMaintainProblemAccess(user, preliminary);
        const legacyNamespaceEditAll = legacyNonMaintainer && canUseProblemWriteCapability(user, preliminary, 'metadata');
        let authorizedSet = $set;
        let authorizedUnset = requestedUnset;
        if (legacyNonMaintainer) {
            authorizedSet = { ...$set };
            authorizedUnset = { ...requestedUnset };
            if (Object.hasOwn(authorizedSet, 'managedAuthoring') || Object.hasOwn(authorizedUnset, 'managedAuthoring')) {
                throw new ValidationError('managedAuthoring', null, localizedErrorText`普通题目不能写入托管出题状态`);
            }
            for (const field of ['pid', 'hidden', 'lockHidden'] as const) {
                if (Object.hasOwn(authorizedSet, field) && isEqual(preliminary[field], authorizedSet[field])) {
                    delete authorizedSet[field];
                }
                if (Object.hasOwn(authorizedUnset, field) && preliminary[field] === undefined) {
                    delete authorizedUnset[field];
                }
            }
            // Strip unchanged title/difficulty when actor lacks metadata capability (pure edit_statement).
            if (!canEditProblemMetadataAccess(user, preliminary)) {
                for (const field of ['title', 'difficulty'] as const) {
                    if (Object.hasOwn(authorizedSet, field) && isEqual(preliminary[field], authorizedSet[field])) {
                        delete authorizedSet[field];
                    }
                }
            }
        }
        if (
            (authorizedSet.authoringMode !== undefined && authorizedSet.authoringMode !== preliminary.authoringMode) ||
            (authorizedUnset.authoringMode !== undefined && preliminary.authoringMode !== undefined)
        ) {
            if (preliminary.authoringMode === 'managed') {
                logger.warn(
                    'Managed write denied domain=%s pid=%d actor=%d operation=metadata-edit fields=authoringMode result=denied',
                    domainId,
                    _id,
                    user._id,
                );
                await OplogModel.add({
                    type: 'problem.managed.write.denied',
                    domainId,
                    operator: user._id,
                    problemId: _id,
                    operation: 'metadata-edit',
                    changedFields: ['authoringMode'],
                    result: 'denied',
                    time: new Date(),
                } as any);
            }
            throw new ValidationError('authoringMode', null, localizedErrorText`题目授权模式创建后不可修改`);
        }
        const legacyRequestedFields = [...new Set([...Object.keys(authorizedSet), ...Object.keys(authorizedUnset)])];
        const legacyStatementOnlyFields = new Set(['content', 'statementFormat', 'programmingStatement', 'antiAiMarkers', 'html']);
        const legacyMetadataOnlyFields = new Set(['title', 'difficulty', 'tag', 'knowledgeMapId', 'knowledgeNodeIds']);
        const legacyCapability: ProblemWriteCapability = !legacyNonMaintainer
            ? 'maintain'
            : legacyRequestedFields.length > 0 && legacyRequestedFields.every((field) => legacyStatementOnlyFields.has(field))
              ? 'content'
              : legacyRequestedFields.length > 0 && legacyRequestedFields.every((field) => legacyMetadataOnlyFields.has(field))
                ? 'metadata'
                : legacyNamespaceEditAll
                  ? 'metadata'
                  : 'maintain';
        const initialGuard =
            preliminary.authoringMode === 'managed'
                ? managedProblemPatchCapability(preliminary, authorizedSet, authorizedUnset)
                : { capability: legacyCapability };
        return ProblemModel.withAuthorizedWriteClaim(
            domainId,
            _id,
            user,
            'metadata-edit',
            async (claim) => {
                const before = await document.coll.findOne({
                    domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: _id,
                    'aclWriteClaim.requestId': claim.requestId,
                    'aclWriteClaim.actor': claim.actor,
                    'aclWriteClaim.operation': claim.operation,
                    'aclWriteClaim.capability': claim.capability,
                    'aclWriteClaim.state': 'active',
                });
                if (!before) throw new Error(`problem write claim ownership lost before managed guard: ${claim.requestId}`);
                let guard: ReturnType<typeof managedProblemPatchCapability> | null = null;
                if (before.authoringMode === 'managed') {
                    guard = managedProblemPatchCapability(before, authorizedSet, authorizedUnset);
                    if (guard.immutableFields.length || !canUseProblemWriteCapability(user, before, guard.capability)) {
                        logger.warn(
                            'Managed write denied domain=%s pid=%d actor=%d operation=metadata-edit capability=%s fields=%o result=denied',
                            domainId,
                            _id,
                            user._id,
                            guard.capability,
                            guard.changedFields,
                        );
                        await OplogModel.add({
                            type: 'problem.managed.write.denied',
                            domainId,
                            operator: user._id,
                            problemId: _id,
                            operation: 'metadata-edit',
                            capability: guard.capability,
                            changedFields: guard.changedFields,
                            result: 'denied',
                            time: new Date(),
                        } as any);
                        if (guard.immutableFields.length) {
                            throw new ValidationError('fields', null, localizedErrorText`字段创建后不可修改：${guard.immutableFields.join(', ')}`);
                        }
                        throw new ValidationError('fields', null, localizedErrorText`请求包含当前角色不可修改的托管题字段`);
                    }
                }
                const result = await ProblemModel.editWithClaim(claim, authorizedSet, authorizedUnset, {
                    ...options,
                    requireExpectedStructureRevision: true,
                    user,
                });
                if (guard) {
                    const type = guard.publishes ? 'problem.managed.publish' : 'problem.managed.write';
                    if (changesPlacement) guard.changedFields.push('managedAuthoring.pendingTrainingPlacement');
                    await OplogModel.add({
                        type,
                        domainId,
                        operator: user._id,
                        problemId: _id,
                        operation: 'metadata-edit',
                        capability: claim.capability,
                        changedFields: guard.changedFields,
                        revision: result.structureRevision,
                        ...(changesPlacement ? { pendingTrainingPlacement: result.managedAuthoring?.pendingTrainingPlacement ?? null } : {}),
                        result: 'success',
                        time: new Date(),
                    } as any);
                    logger.info(
                        'Managed write succeeded domain=%s pid=%d actor=%d operation=metadata-edit capability=%s fields=%o result=success',
                        domainId,
                        _id,
                        user._id,
                        claim.capability,
                        guard.changedFields,
                    );
                }
                return result;
            },
            { capability: changesPlacement ? 'publish' : initialGuard.capability },
        );
    }

    static async copy(
        domainId: string,
        _id: number,
        target: string,
        pid?: string,
        _hidden?: boolean,
        structuredLanguage?: string,
        attribution: { owner?: number; actor?: number; claim?: ProblemWriteClaim } = {},
    ) {
        const original = await ProblemModel.get(domainId, _id, [...ProblemModel.PROJECTION_PUBLIC, 'knowledgeMapId', 'knowledgeNodeIds'], true);
        if (!original) throw new ProblemNotFoundError(domainId, _id);
        const problemKind = original.problemKind === undefined ? 'programming' : parseProblemKind(original.problemKind);
        if (problemKind === 'programming') {
            logger.warn(
                'Programming problem clone rejected domain=%s pid=%d target=%s actor=%s stage=clone-authoring-mode result=denied',
                domainId,
                _id,
                target,
                attribution.actor ?? '-',
            );
            throw new ValidationError('problemKind', null, localizedErrorText`编程题不能通过复制创建；请从托管编程题入口新建`);
        }
        if (original.authoringMode === 'managed') {
            const claim = attribution.claim;
            if (!claim || claim.domainId !== domainId || claim.pid !== _id || !problemWriteCapabilityAllows(claim.capability, 'clone')) {
                logger.error('Raw managed problem clone rejected domain=%s pid=%d actor=%s', domainId, _id, attribution.actor ?? '-');
                throw new ValidationError('authoringMode', null, localizedErrorText`托管题复制必须使用授权写入口`);
            }
            const activeClaim = await document.coll.findOne({
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: _id,
                'aclWriteClaim.requestId': claim.requestId,
                'aclWriteClaim.actor': claim.actor,
                'aclWriteClaim.operation': claim.operation,
                'aclWriteClaim.capability': claim.capability,
                'aclWriteClaim.state': 'active',
            });
            if (!activeClaim) throw new Error(`problem write claim ownership lost before clone: ${claim.requestId}`);
        }
        if (original.reference) throw new ValidationError('reference');
        assertProblemReadyForUseWithTrace(original, { actor: attribution.actor, stage: 'clone-source' });
        if (pid && (/^[0-9]+$/.test(pid) || (await ProblemModel.get(target, pid)))) pid = '';
        if (!pid && original.pid && !(await ProblemModel.get(target, original.pid))) pid = original.pid;
        let cloneKnowledge: Awaited<ReturnType<typeof materializeKnowledgeMindmapTags>> | null = null;
        if (DEDICATED_STRUCTURED_PROBLEM_KINDS.has(problemKind)) {
            try {
                cloneKnowledge = await materializeKnowledgeMindmapTags(original.knowledgeNodeIds ?? [], {
                    required: false,
                    field: 'knowledgeNodeIds',
                });
                logger.info(
                    'Problem clone knowledge canonicalized domain=%s pid=%d target=%s actor=%s kind=%s nodes=%d tags=%d stage=clone-materialize result=allowed',
                    domainId,
                    _id,
                    target,
                    attribution.actor ?? '-',
                    problemKind,
                    cloneKnowledge.nodeIds.length,
                    cloneKnowledge.tags.length,
                );
            } catch (error) {
                logger.warn(
                    'Problem clone knowledge rejected domain=%s pid=%d target=%s actor=%s kind=%s stage=clone-materialize error=%o',
                    domainId,
                    _id,
                    target,
                    attribution.actor ?? '-',
                    problemKind,
                    error,
                );
                throw error;
            }
        }
        const cloneConfig = structuredLanguage
            ? cloneStructuredProblemForLanguage(problemKind, original.config, structuredLanguage)
            : original.config;
        const cloneIsCodeEvaluation = isCodeEvaluationProblem(problemKind, cloneConfig);
        const editorConfig = structuredProblemConfigForEditor(problemKind, cloneConfig);
        if (cloneIsCodeEvaluation) {
            const { main } = editorConfig;
            if (!isPlainObject(main) || !Array.isArray(main.regions)) throw new ValidationError('regions');
            editorConfig.main = {
                ...main,
                regions: main.regions.map((region) => {
                    if (!isPlainObject(region)) throw new ValidationError('regions');
                    return { ...region, id: '' };
                }),
            };
        }
        const sourceAttachments = original.additional_file ?? [];
        const needsOrigins = sourceAttachments.length && (hasAbsolutePaperLink(original.content) || hasAbsolutePaperLink(editorConfig));
        const copy = cloneStatement({
            domainId, docId: _id, displayPid: original.pid, attachments: sourceAttachments,
            origins: needsOrigins ? await paperFileOrigins(domainId) : [],
        }, original.content, editorConfig);
        const rebuildConfig = cloneIsCodeEvaluation || copy.editor !== editorConfig;
        const cloneOwner = attribution.owner ?? original.owner;
        const cloneActor = attribution.actor ?? cloneOwner;
        const cloneId = await ProblemModel.createProblemByKind(
            problemKind,
            target,
            pid || '',
            original.title,
            copy.content,
            cloneOwner,
            cloneKnowledge?.tags ?? original.tag,
            {
                difficulty: original.difficulty,
                structuredConfig: rebuildConfig ? copy.editor : cloneConfig,
                knowledgeNodeIds: cloneKnowledge?.nodeIds,
                ...(cloneIsCodeEvaluation ? { codeEvaluationStatus: 'draft' as const } : {}),
            },
        );
        const sourcePrefix = `problem/${domainId}/${_id}/`;
        const targetPrefix = `problem/${target}/${cloneId}/`;
        try {
            const files = await storage.list(sourcePrefix);
            const attachments = await copyProblemStorageFiles({
                files,
                sourceDomainId: domainId,
                sourceProblemId: _id,
                targetDomainId: target,
                targetProblemId: cloneId,
                targetPrefix,
                attachments: { files: sourceAttachments, getMeta: storage.getMeta },
                copy: async (sourcePath, targetPath) => {
                    const content = await storage.get(sourcePath);
                    await storage.put(targetPath, content);
                },
                onFailure: (failure) => {
                    logger.error(
                        'Problem clone file copy failed source=%s/%d target=%s/%d filename=%s error=%o',
                        failure.sourceDomainId,
                        failure.sourceProblemId,
                        failure.targetDomainId,
                        failure.targetProblemId,
                        failure.filename,
                        failure.error,
                    );
                },
            });
            await document.set(target, document.TYPE_PROBLEM, cloneId, {
                ...(rebuildConfig ? {} : { config: cloneConfig as any }),
                data: original.data || [],
                additional_file: attachments,
                html: !!original.html,
            });
        } catch (error) {
            logger.error('Problem clone failed domain=%s pid=%d target=%s cloneId=%d error=%o', domainId, _id, target, cloneId, error);
            throw error;
        }
        await OplogModel.add({
            type: 'problem.clone',
            domainId: target,
            operator: cloneActor,
            problemId: cloneId,
            sourceDomainId: domainId,
            sourceProblemId: _id,
            problemKind,
            revision: 1,
            changedFields: ['all'],
            time: new Date(),
        } as any);
        return cloneId;
    }

    static push<T extends ArrayKeys<ProblemDoc>>(domainId: string, _id: number, key: ArrayKeys<ProblemDoc>, value: ProblemDoc[T][0]) {
        assertNoCanonicalProblemPrimitiveMutation(String(key), { domainId, pid: _id, operation: 'problem-array-write' }, 'push');
        if (isSelfCheckPrivateField(key)) {
            throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
        }
        if (key === 'data') throw new ValidationError('data', null, localizedErrorText`测试数据元数据只能由测试数据文件服务写入`);
        return document.push(domainId, document.TYPE_PROBLEM, _id, key, value);
    }

    static pull<T extends ArrayKeys<ProblemDoc>>(domainId: string, pid: number, key: ArrayKeys<ProblemDoc>, values: ProblemDoc[T][0][]) {
        assertNoCanonicalProblemPrimitiveMutation(String(key), { domainId, pid, operation: 'problem-array-write' }, 'pull');
        if (isSelfCheckPrivateField(key)) {
            throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
        }
        if (key === 'data') throw new ValidationError('data', null, localizedErrorText`测试数据元数据只能由测试数据文件服务写入`);
        return document.deleteSub(domainId, document.TYPE_PROBLEM, pid, key, values);
    }

    static inc(domainId: string, _id: number, field: NumberKeys<ProblemDoc> | string, n: number): Promise<ProblemDoc> {
        assertNoCanonicalProblemPrimitiveMutation(String(field), { domainId, pid: _id, operation: 'problem-numeric-write' }, 'inc');
        if (isSelfCheckPrivateField(field)) {
            throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
        }
        return document.inc(domainId, document.TYPE_PROBLEM, _id, field as any, n);
    }

    static incMany(
        domainId: string,
        _id: number,
        incs: Record<string, number>,
        returnDoc = false,
        projection?: Projection<ProblemDoc>,
    ): Promise<ProblemDoc | null> {
        for (const field of Object.keys(incs)) {
            assertNoCanonicalProblemPrimitiveMutation(String(field), { domainId, pid: _id, operation: 'problem-numeric-write' }, 'inc');
            if (isSelfCheckPrivateField(field)) {
                throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
            }
        }
        return document.incMany(domainId, document.TYPE_PROBLEM, _id, incs, returnDoc, projection);
    }

    static count(domainId: string, query: Filter<ProblemDoc>) {
        return document.count(domainId, document.TYPE_PROBLEM, query);
    }

    private static async deleteProblemDocumentUnchecked(
        domainId: string,
        docId: number,
        context?: {
            kind: 'managed-draft-creation-cleanup';
            creator: number;
            owner: number;
            documentId: ObjectId;
            publicPid: string;
            writeClaimRequestId?: string;
        },
    ): Promise<boolean> {
        if (context?.kind === 'managed-draft-creation-cleanup') {
            await bus.parallel('problem/before-del', domainId, docId, undefined, context);
            const deleted = await document.coll.deleteOne({
                _id: context.documentId,
                domainId,
                docType: document.TYPE_PROBLEM,
                docId,
                pid: context.publicPid,
                owner: context.owner,
                authoringMode: 'managed',
                hidden: true,
                'managedAuthoring.metadataStatus': 'draft',
            });
            if (deleted.deletedCount !== 1) {
                throw new Error(
                    `managed draft exact cleanup identity lost: domain=${domainId} pid=${docId} publicPid=${context.publicPid} documentId=${context.documentId.toHexString()}`,
                );
            }
            await Promise.all([
                document.deleteMultiStatus(domainId, document.TYPE_PROBLEM, { docId }),
                storage
                    .list(`problem/${domainId}/${docId}/`)
                    .then((items) => storage.del(items.map((item) => `problem/${domainId}/${docId}/${item.name}`))),
                bus.parallel('problem/delete', domainId, docId),
            ]);
            return true;
        }
        await bus.parallel('problem/before-del', domainId, docId, undefined, context);
        const res = await Promise.all([
            document.deleteOne(domainId, document.TYPE_PROBLEM, docId),
            document.deleteMultiStatus(domainId, document.TYPE_PROBLEM, { docId }),
            storage
                .list(`problem/${domainId}/${docId}/`)
                .then((items) => storage.del(items.map((item) => `problem/${domainId}/${docId}/${item.name}`))),
            bus.parallel('problem/delete', domainId, docId),
        ]);
        return !!res[0][0].deletedCount;
    }

    static async del(domainId: string, docId: number) {
        const pdoc = await ProblemModel.get(domainId, docId, ['docId', 'pid', 'authoringMode'] as any, true);
        if (!pdoc) return false;
        if (pdoc.authoringMode === 'managed') {
            logger.error('Raw managed problem delete rejected domain=%s pid=%d', domainId, docId);
            throw new ValidationError('authoringMode', null, localizedErrorText`托管题删除必须使用授权写入口`);
        }
        await ProblemModel.assertNoProblemReferences(domainId, docId, pdoc.pid);
        return ProblemModel.deleteProblemDocumentUnchecked(domainId, docId);
    }

    /** HTTP hard-delete entrypoint. The ProblemDoc delete itself owns the claim token. */
    static async delAuthorized(domainId: string, docId: number, user: ProblemAclUser, options: { requestId?: string } = {}) {
        const pdoc = await ProblemModel.get(domainId, docId, ['docId', 'pid', 'authoringMode'] as any, true);
        if (!pdoc) throw new ProblemNotFoundError(domainId, docId);
        await ProblemModel.assertNoProblemReferences(domainId, docId, pdoc.pid);
        const claim = await ProblemModel.beginAuthorizedWriteClaim(domainId, docId, user, 'hard-delete', {
            ...options,
            capability: 'hard-delete',
        });
        try {
            await bus.parallel('problem/before-del', domainId, docId, claim.requestId);
            await Promise.all([
                document.deleteMultiStatus(domainId, document.TYPE_PROBLEM, { docId }),
                storage
                    .list(`problem/${domainId}/${docId}/`)
                    .then((items) => storage.del(items.map((item) => `problem/${domainId}/${docId}/${item.name}`))),
                bus.parallel('problem/delete', domainId, docId),
            ]);
            const result = await document.coll.deleteOne({
                domainId,
                docType: document.TYPE_PROBLEM,
                docId,
                'aclWriteClaim.requestId': claim.requestId,
                'aclWriteClaim.actor': claim.actor,
                'aclWriteClaim.operation': claim.operation,
                'aclWriteClaim.capability': claim.capability,
                'aclWriteClaim.state': 'active',
            });
            if (result.deletedCount !== 1) {
                throw new Error(`problem write claim ownership lost before hard delete: ${claim.requestId}`);
            }
            return true;
        } catch (error) {
            let marked = false;
            try {
                marked = await markProblemWriteClaimError(claim, error);
            } catch (markerError) {
                logger.error(
                    'Hard delete failed and ERROR marker write also failed domain=%s pid=%d requestId=%s error=%s markerError=%s',
                    domainId,
                    docId,
                    claim.requestId,
                    error,
                    markerError,
                );
                throw new Error(`hard delete failed and ERROR marker could not be persisted: ${claim.requestId}`, { cause: error });
            }
            logger.error(
                'Hard delete failed; durable claim retained domain=%s pid=%d actor=%d requestId=%s marked=%s error=%s',
                domainId,
                docId,
                claim.actor,
                claim.requestId,
                marked,
                error,
            );
            if (!marked) {
                throw new Error(`hard-delete claim vanished before ERROR marker: ${claim.requestId}`, { cause: error });
            }
            throw error;
        }
    }

    static async addTestdata(domainId: string, pid: number, name: string, f: Readable | Buffer | string, operator = 1) {
        name = assertSafeProblemStorageFilename(name);
        const current = await ProblemModel.assertDirectStructureWritable(domainId, pid, true, [name]);
        name = testdataUploadName(current.data || [], name);
        if (current.problemKind !== undefined) {
            assertCodeEvaluationFileMutationWithTrace(current, { type: 'upload', filename: name }, { actor: operator, stage: 'file-upload' });
        }
        f = await normalizeProblemTestdataUpload(name, f);
        const [[, fileinfo]] = await Promise.all([
            document.getSub(domainId, document.TYPE_PROBLEM, pid, 'data', name),
            storage.put(`problem/${domainId}/${pid}/testdata/${name}`, f, operator),
        ]);
        const meta = await storage.getMeta(`problem/${domainId}/${pid}/testdata/${name}`);
        if (!meta) throw new FileUploadError();
        const payload = { name, ...pick(meta, ['size', 'lastModified', 'etag']) };
        payload.lastModified ||= new Date();
        if (!fileinfo) await document.push(domainId, document.TYPE_PROBLEM, pid, 'data', { _id: name, ...payload });
        else await document.setSub(domainId, document.TYPE_PROBLEM, pid, 'data', name, payload);
        await waitForProblemTestdataObservers({ domainId, pid, actor: operator, operation: 'upload', mode: 'direct', files: [name] }, async () => {
            await parallelAllSettled('problem/addTestdata', domainId, pid, name, payload);
        });
        if (current.problemKind !== undefined) await ProblemModel.bumpDirectStructureRevision(domainId, pid);
    }

    static async renameTestdata(domainId: string, pid: number, file: string, newName: string, operator = 1) {
        newName = newName.trim();
        if (file === newName) return;
        const current = await ProblemModel.assertDirectStructureWritable(domainId, pid, true, [file, newName]);
        assertProblemFileRename(current.data || [], [file], [newName], 'testdata');
        if (current.problemKind !== undefined) {
            assertCodeEvaluationFileMutationWithTrace(
                current,
                { type: 'rename', filename: file, newFilename: newName },
                { actor: operator, stage: 'file-rename' },
            );
        }
        if (isProblemConfigFilename(newName)) {
            const source = await storage.get(`problem/${domainId}/${pid}/testdata/${file}`);
            await normalizeProblemTestdataUpload(newName, source);
        }
        const payload = { _id: newName, name: newName, lastModified: new Date() };
        await Promise.all([
            storage.rename(`problem/${domainId}/${pid}/testdata/${file}`, `problem/${domainId}/${pid}/testdata/${newName}`, operator),
            document.setSub(domainId, document.TYPE_PROBLEM, pid, 'data', file, payload),
        ]);
        await waitForProblemTestdataObservers(
            { domainId, pid, actor: operator, operation: 'rename', mode: 'direct', files: [file, newName] },
            async () => {
                await parallelAllSettled('problem/renameTestdata', domainId, pid, file, newName);
            },
        );
        if (current.problemKind !== undefined) await ProblemModel.bumpDirectStructureRevision(domainId, pid);
    }

    static async delTestdata(domainId: string, pid: number, name: string | string[], operator = 1) {
        const names = name instanceof Array ? name : [name];
        const current = await ProblemModel.assertDirectStructureWritable(domainId, pid, true, names);
        if (current.problemKind !== undefined) {
            assertCodeEvaluationFileMutationWithTrace(
                current,
                { type: 'delete', filenames: names },
                { actor: operator, stage: 'file-delete' },
            );
        }
        await Promise.all([
            storage.del(
                names.map((t) => `problem/${domainId}/${pid}/testdata/${t}`),
                operator,
            ),
            document.deleteSub(domainId, document.TYPE_PROBLEM, pid, 'data', names),
        ]);
        await waitForProblemTestdataObservers({ domainId, pid, actor: operator, operation: 'delete', mode: 'direct', files: names }, async () => {
            await parallelAllSettled('problem/delTestdata', domainId, pid, names);
        });
        if (current.problemKind !== undefined) await ProblemModel.bumpDirectStructureRevision(domainId, pid);
    }

    static async addAdditionalFile(domainId: string, pid: number, name: string, f: Readable | Buffer | string, operator = 1, skipUpload = false) {
        name = assertSafeProblemStorageFilename(name);
        const current = await ProblemModel.assertDirectStructureWritable(domainId, pid);
        const [[, fileinfo]] = await Promise.all([
            document.getSub(domainId, document.TYPE_PROBLEM, pid, 'additional_file', name),
            skipUpload ? '' : storage.put(`problem/${domainId}/${pid}/additional_file/${name}`, f, operator),
        ]);
        const meta = await storage.getMeta(`problem/${domainId}/${pid}/additional_file/${name}`);
        const payload = { name, ...pick(meta, ['size', 'lastModified', 'etag']) };
        if (!fileinfo) await ProblemModel.push(domainId, pid, 'additional_file', { _id: name, ...payload });
        else await document.setSub(domainId, document.TYPE_PROBLEM, pid, 'additional_file', name, payload);
        await bus.emit('problem/addAdditionalFile', domainId, pid, name, payload);
        if (current.problemKind !== undefined) await ProblemModel.bumpDirectStructureRevision(domainId, pid);
    }

    static async renameAdditionalFile(domainId: string, pid: number, file: string, newName: string, operator = 1) {
        newName = newName.trim();
        if (file === newName) return;
        const current = await ProblemModel.assertDirectStructureWritable(domainId, pid);
        assertProblemFileRename(current.additional_file || [], [file], [newName], 'additional_file');
        const payload = { _id: newName, name: newName, lastModified: new Date() };
        await Promise.all([
            storage.rename(`problem/${domainId}/${pid}/additional_file/${file}`, `problem/${domainId}/${pid}/additional_file/${newName}`, operator),
            document.setSub(domainId, document.TYPE_PROBLEM, pid, 'additional_file', file, payload),
        ]);
        await bus.emit('problem/renameAdditionalFile', domainId, pid, file, newName);
        if (current.problemKind !== undefined) await ProblemModel.bumpDirectStructureRevision(domainId, pid);
    }

    static async delAdditionalFile(domainId: string, pid: number, name: MaybeArray<string>, operator = 1) {
        const current = await ProblemModel.assertDirectStructureWritable(domainId, pid);
        const names = name instanceof Array ? name : [name];
        await Promise.all([
            storage.del(
                names.map((t) => `problem/${domainId}/${pid}/additional_file/${t}`),
                operator,
            ),
            ProblemModel.pull(domainId, pid, 'additional_file', names),
        ]);
        await bus.emit('problem/delAdditionalFile', domainId, pid, names);
        if (current.problemKind !== undefined) await ProblemModel.bumpDirectStructureRevision(domainId, pid);
    }

    private static async getClaimedProblemFiles(
        claim: ProblemWriteClaim,
        key: 'data' | 'additional_file',
        testdataNames: string[] = [],
    ): Promise<{ doc: ProblemDoc; snapshot: ProblemFileListSnapshot }> {
        const doc = await document.coll.findOne(
            {
                domainId: claim.domainId,
                docType: document.TYPE_PROBLEM,
                docId: claim.pid,
                'aclWriteClaim.requestId': claim.requestId,
                'aclWriteClaim.actor': claim.actor,
                'aclWriteClaim.operation': claim.operation,
                'aclWriteClaim.capability': claim.capability,
                'aclWriteClaim.state': 'active',
            },
            {
                projection: {
                    domainId: 1,
                    docId: 1,
                    pid: 1,
                    [key]: 1,
                    problemKind: 1,
                    codeEvaluationStatus: 1,
                    config: 1,
                    structureRevision: 1,
                    authoringMode: 1,
                },
            },
        );
        if (!doc) throw new Error(`problem write claim ownership lost before file operation: ${claim.requestId}`);
        if (
            !problemWriteCapabilityAllows(claim.capability, 'data') &&
            (key !== 'additional_file' || !problemWriteCapabilityAllows(claim.capability, 'content'))
        ) {
            throw new ValidationError('fields', null, localizedErrorText`写入凭据 ${claim.capability} 不允许修改托管题文件`);
        }
        if (key === 'data' && doc.problemKind !== undefined) {
            const kind = parseProblemKind(doc.problemKind);
            if (kind !== 'programming' && !structuredProblemUsesTestdata(kind, doc.config)) {
                throw new ValidationError('problemKind', null, localizedErrorText`此结构化题不接受 testdata 文件写入`);
            }
            if (kind !== 'programming' && testdataNames.some(isProblemConfigFilename)) {
                throw new ValidationError('name', null, localizedErrorText`结构化题配置不通过 testdata 文件修改`);
            }
        }
        const { files, snapshot } = normalizeProblemFileListSnapshot(doc[key], Object.hasOwn(doc, key), key);
        doc[key] = files as any;
        return { doc: doc as ProblemDoc, snapshot };
    }

    private static async commitClaimedTestdataState(
        claim: ProblemWriteClaim,
        current: ProblemDoc,
        nextData: ProblemDoc['data'],
        mutation: ProblemTestdataMutation,
        expectedData: ProblemFileListSnapshot,
        configMirror?: string,
    ): Promise<void> {
        ProblemModel.assertClaimedTestdataWriteClaim(claim, mutation);
        const patch = {
            data: nextData,
            ...(configMirror === undefined ? {} : { config: configMirror }),
        } as Partial<ProblemDoc>;
        if (current.problemKind === undefined) {
            const result = await commitProblemWriteClaimUpdate(claim, patch, {}, 'data', {
                expectedData,
            });
            if (!result) {
                throw new Error(
                    `problem testdata metadata CAS failed stage=legacy-testdata-metadata-commit operation=${claim.operation} mutation=${mutation} requestId=${claim.requestId}`,
                );
            }
            return;
        }
        assertStructureRevision(current.structureRevision);
        assertCodeEvaluationLifecyclePatchWithTrace(
            current,
            patch as any,
            {},
            {
                actor: claim.actor,
                operation: claim.operation,
                stage: 'physical-testdata-commit',
                physicalTestdataMutation: true,
            },
        );
        const result = await document.coll.findOneAndUpdate(
            { ...dataRevisionClaimFilter(claim, current.structureRevision), ...problemDataSnapshotFilter(expectedData) },
            { $set: patch },
            { returnDocument: 'after' },
        );
        if (!result) {
            throw new Error(
                `problem testdata metadata CAS failed stage=structured-testdata-metadata-commit operation=${claim.operation} mutation=${mutation} requestId=${claim.requestId}`,
            );
        }
    }

    private static assertClaimedTestdataWriteClaim(claim: ProblemWriteClaim, mutation: ProblemTestdataMutation): void {
        if (!problemWriteClaimAllowsTestdataMutation(claim, mutation)) {
            throw new TypeError(
                `problem write claim cannot mutate testdata operation=${claim.operation} mutation=${mutation} capability=${claim.capability} state=${claim.state}`,
            );
        }
    }

    static async addTestdataWithClaim(claim: ProblemWriteClaim, name: string, f: Readable | Buffer | string, operator = 1) {
        const inputStream = f instanceof Readable ? f : null;
        try {
            if (inputStream?.errored) throw inputStream.errored;
            ProblemModel.assertClaimedTestdataWriteClaim(claim, 'upload');
            name = assertSafeProblemStorageFilename(name);
            const claimed = await ProblemModel.getClaimedProblemFiles(claim, 'data', [name]);
            const state = claimed.doc;
            name = testdataUploadName(state.data, name);
            assertCodeEvaluationFileMutationWithTrace(state, { type: 'upload', filename: name }, { actor: claim.actor, stage: 'file-upload' });
            const current = state.data;
            if (inputStream?.errored) throw inputStream.errored;
            f = await normalizeProblemTestdataUpload(name, f);
            const configMirror = normalizedConfigMirror(name, f, 'upload');
            if (f instanceof Readable && f.errored) throw f.errored;
            await storage.put(`problem/${claim.domainId}/${claim.pid}/testdata/${name}`, f, operator);
            const meta = await storage.getMeta(`problem/${claim.domainId}/${claim.pid}/testdata/${name}`);
            if (!meta) throw new FileUploadError();
            const payload = { name, ...pick(meta, ['size', 'lastModified', 'etag']) } as any;
            payload.lastModified ||= new Date();
            const next = current.filter((item) => item.name !== name);
            next.push({ _id: name, ...payload });
            await ProblemModel.commitClaimedTestdataState(claim, state, next, 'upload', claimed.snapshot, configMirror);
            await waitForProblemTestdataObservers(
                {
                    domainId: claim.domainId,
                    pid: claim.pid,
                    actor: operator,
                    operation: 'upload',
                    mode: 'claimed',
                    files: [name],
                    requestId: claim.requestId,
                },
                async () => {
                    await parallelAllSettled('problem/addTestdata', claim.domainId, claim.pid, name, payload, claim);
                },
            );
        } catch (error) {
            if (inputStream && !inputStream.destroyed) {
                inputStream.destroy();
            }
            throw error;
        }
    }

    static async renameTestdataWithClaim(claim: ProblemWriteClaim, file: string, newName: string, operator = 1) {
        ProblemModel.assertClaimedTestdataWriteClaim(claim, 'rename');
        newName = newName.trim();
        if (file === newName) return;
        const claimed = await ProblemModel.getClaimedProblemFiles(claim, 'data', [file, newName]);
        const state = claimed.doc;
        assertCodeEvaluationFileMutationWithTrace(
            state,
            { type: 'rename', filename: file, newFilename: newName },
            { actor: claim.actor, stage: 'file-rename' },
        );
        const current = state.data;
        assertProblemFileRename(current, [file], [newName], 'testdata');
        let configMirror: string | undefined;
        if (isProblemConfigFilename(newName)) {
            const source = await storage.get(`problem/${claim.domainId}/${claim.pid}/testdata/${file}`);
            const normalized = await normalizeProblemTestdataUpload(newName, source);
            configMirror = normalizedConfigMirror(newName, normalized, 'rename');
        } else if (isProblemConfigFilename(file)) {
            configMirror = await readStoredTestdataConfig(claim.domainId, claim.pid, current, [file]);
        }
        await storage.rename(
            `problem/${claim.domainId}/${claim.pid}/testdata/${file}`,
            `problem/${claim.domainId}/${claim.pid}/testdata/${newName}`,
            operator,
        );
        const next = current.map((item) => (item.name === file ? { ...item, _id: newName, name: newName, lastModified: new Date() } : item));
        await ProblemModel.commitClaimedTestdataState(claim, state, next, 'rename', claimed.snapshot, configMirror);
        await waitForProblemTestdataObservers(
            {
                domainId: claim.domainId,
                pid: claim.pid,
                actor: operator,
                operation: 'rename',
                mode: 'claimed',
                files: [file, newName],
                requestId: claim.requestId,
            },
            async () => {
                await parallelAllSettled('problem/renameTestdata', claim.domainId, claim.pid, file, newName, claim);
            },
        );
    }

    static async delTestdataWithClaim(claim: ProblemWriteClaim, name: string | string[], operator = 1) {
        ProblemModel.assertClaimedTestdataWriteClaim(claim, 'delete');
        const names = name instanceof Array ? name : [name];
        const claimed = await ProblemModel.getClaimedProblemFiles(claim, 'data', names);
        const state = claimed.doc;
        assertCodeEvaluationFileMutationWithTrace(state, { type: 'delete', filenames: names }, { actor: claim.actor, stage: 'file-delete' });
        const current = state.data;
        const configMirror = names.some(isProblemConfigFilename)
            ? await readStoredTestdataConfig(claim.domainId, claim.pid, current, names)
            : undefined;
        await storage.del(
            names.map((item) => `problem/${claim.domainId}/${claim.pid}/testdata/${item}`),
            operator,
        );
        await ProblemModel.commitClaimedTestdataState(
            claim,
            state,
            current.filter((item) => !names.includes(item.name)),
            'delete',
            claimed.snapshot,
            configMirror,
        );
        await waitForProblemTestdataObservers(
            {
                domainId: claim.domainId,
                pid: claim.pid,
                actor: operator,
                operation: 'delete',
                mode: 'claimed',
                files: names,
                requestId: claim.requestId,
            },
            async () => {
                await parallelAllSettled('problem/delTestdata', claim.domainId, claim.pid, names, claim);
            },
        );
    }

    static async addAdditionalFileWithClaim(claim: ProblemWriteClaim, name: string, f: Readable | Buffer | string, operator = 1) {
        name = assertSafeProblemStorageFilename(name);
        const requiredCapability: ProblemWriteCapability = claim.capability === 'content' ? 'content' : 'data';
        const current = (await ProblemModel.getClaimedProblemFiles(claim, 'additional_file')).doc.additional_file;
        await storage.put(`problem/${claim.domainId}/${claim.pid}/additional_file/${name}`, f, operator);
        const meta = await storage.getMeta(`problem/${claim.domainId}/${claim.pid}/additional_file/${name}`);
        if (!meta) throw new FileUploadError();
        const payload = { name, ...pick(meta, ['size', 'lastModified', 'etag']) } as any;
        const next = current.filter((item) => item.name !== name);
        next.push({ _id: name, ...payload });
        if (!(await commitProblemWriteClaimUpdate(claim, { additional_file: next } as any, {}, requiredCapability))) {
            throw new Error(`problem write claim ownership lost after additional-file upload: ${claim.requestId}`);
        }
        await bus.emit('problem/addAdditionalFile', claim.domainId, claim.pid, name, payload, claim);
    }

    static async renameAdditionalFileWithClaim(claim: ProblemWriteClaim, file: string, newName: string, operator = 1) {
        newName = newName.trim();
        if (file === newName) return;
        const requiredCapability: ProblemWriteCapability = claim.capability === 'content' ? 'content' : 'data';
        const current = (await ProblemModel.getClaimedProblemFiles(claim, 'additional_file')).doc.additional_file;
        assertProblemFileRename(current, [file], [newName], 'additional_file');
        await storage.rename(
            `problem/${claim.domainId}/${claim.pid}/additional_file/${file}`,
            `problem/${claim.domainId}/${claim.pid}/additional_file/${newName}`,
            operator,
        );
        const next = current.map((item) => (item.name === file ? { ...item, _id: newName, name: newName, lastModified: new Date() } : item));
        if (!(await commitProblemWriteClaimUpdate(claim, { additional_file: next } as any, {}, requiredCapability))) {
            throw new Error(`problem write claim ownership lost after additional-file rename: ${claim.requestId}`);
        }
        await bus.emit('problem/renameAdditionalFile', claim.domainId, claim.pid, file, newName, claim);
    }

    static async delAdditionalFileWithClaim(claim: ProblemWriteClaim, name: MaybeArray<string>, operator = 1) {
        const names = name instanceof Array ? name : [name];
        const requiredCapability: ProblemWriteCapability = claim.capability === 'content' ? 'content' : 'data';
        const current = (await ProblemModel.getClaimedProblemFiles(claim, 'additional_file')).doc.additional_file;
        await storage.del(
            names.map((item) => `problem/${claim.domainId}/${claim.pid}/additional_file/${item}`),
            operator,
        );
        if (
            !(await commitProblemWriteClaimUpdate(
                claim,
                { additional_file: current.filter((item) => !names.includes(item.name)) } as any,
                {},
                requiredCapability,
            ))
        ) {
            throw new Error(`problem write claim ownership lost after additional-file delete: ${claim.requestId}`);
        }
        await bus.emit('problem/delAdditionalFile', claim.domainId, claim.pid, names, claim);
    }

    static async random(domainId: string, query: Filter<ProblemDoc>) {
        const pcount = await document.count(domainId, document.TYPE_PROBLEM, query);
        if (!pcount) return null;
        const pdoc = await document
            .getMulti(domainId, document.TYPE_PROBLEM, query)
            .skip(Math.floor(Math.random() * pcount))
            .limit(1)
            .toArray();
        return pdoc[0].pid || pdoc[0].docId;
    }

    static async getList(
        domainId: string,
        pids: number[],
        canViewHidden: number | boolean = false,
        doThrow = true,
        projection = ProblemModel.PROJECTION_PUBLIC,
        indexByDocIdOnly = false,
    ): Promise<ProblemDict> {
        if (!pids?.length) return {};
        const safeProjection = stripSelfCheckFieldsFromProjection(projection);
        const r: Record<number, ProblemDoc> = {};
        const l: Record<string, ProblemDoc> = {};
        const q: any = { docId: { $in: pids } };
        const projectionExpr = buildProjection(safeProjection.includes('config') ? [...safeProjection, 'data', 'reference'] : safeProjection);
        let pdocs = await document.getMulti(domainId, document.TYPE_PROBLEM, q).project<ProblemDoc>(projectionExpr).toArray();
        if (canViewHidden !== true) {
            pdocs = pdocs.filter((i) => i.owner === canViewHidden || !i.hidden);
        }
        await Promise.all(
            pdocs.map(async (pdoc) => {
                stripSelfCheckFields(pdoc);
                if (safeProjection.includes('config')) {
                    if (pdoc.reference) {
                        const src = await ProblemModel.get(pdoc.reference.domainId, pdoc.reference.pid);
                        pdoc.config = src ? src.config : 'Cannot find source problem';
                    } else {
                        try {
                            pdoc.config = await parseConfig(pdoc.config as string, pdoc.data?.map((i) => i.name) || []);
                        } catch (e) {
                            pdoc.config = `Cannot parse: ${e.message}`;
                        }
                    }
                }
                if (!safeProjection.includes('data')) delete pdoc.data;
                if (!safeProjection.includes('reference')) delete pdoc.reference;
                r[pdoc.docId] = pdoc;
                if (pdoc.pid) l[pdoc.pid] = pdoc;
            }),
        );
        // TODO enhance
        if (pdocs.length !== pids.length) {
            for (const pid of pids) {
                if (!r[pid] && !l[pid]) {
                    if (doThrow) throw new ProblemNotFoundError(domainId, pid);
                    if (!indexByDocIdOnly) r[pid] = { ...ProblemModel.default, domainId, pid: pid.toString() };
                }
            }
        }
        return indexByDocIdOnly ? r : Object.assign(r, l);
    }

    static async getListStatus(domainId: string, uid: number, pids: number[]) {
        const psdocs = await ProblemModel.getMultiStatus(domainId, { uid, docId: { $in: Array.from(new Set(pids)) } }).toArray();
        return keyBy(psdocs, 'docId');
    }

    static async updateStatus(
        domainId: string,
        pid: number,
        uid: number,
        rid: ObjectId,
        status: number,
        score: number,
    ): Promise<{ updated: boolean; firstAccepted: boolean }> {
        const condition = status === STATUS.STATUS_ACCEPTED ? {} : { $or: [{ status: { $ne: STATUS.STATUS_ACCEPTED } }, { rid }] };
        const before = await document.setStatusIfCondition(
            domainId,
            document.TYPE_PROBLEM,
            pid,
            uid,
            condition,
            { rid, status, score },
            'before',
        );
        const updated = before !== false;
        const firstAccepted = status === STATUS.STATUS_ACCEPTED && updated && before?.status !== STATUS.STATUS_ACCEPTED;
        return { updated, firstAccepted };
    }

    static async updateManualStatusLatest(domainId: string, pid: number, uid: number, rid: ObjectId, status: number, score: number) {
        const filter = {
            domainId,
            docType: document.TYPE_PROBLEM,
            docId: pid,
            uid,
            $or: [{ rid: { $exists: false } }, { rid: { $lt: rid } }, { rid }],
        };
        try {
            const res = await document.collStatus.findOneAndUpdate(
                filter,
                { $set: { rid, status, score } },
                { upsert: true, returnDocument: 'after' },
            );
            return !!res;
        } catch (e) {
            if ((e as { code?: unknown })?.code !== 11000) throw e;
            const res = await document.collStatus.findOneAndUpdate(
                filter,
                { $set: { rid, status, score } },
                { returnDocument: 'after' },
            );
            return !!res;
        }
    }

    static async updateManualGradeStatus(domainId: string, pid: number, uid: number, latestRid: ObjectId, score: number) {
        const res = await document.collStatus.findOneAndUpdate(
            {
                domainId,
                docType: document.TYPE_PROBLEM,
                docId: pid,
                uid,
                rid: latestRid,
            },
            { $set: { rid: latestRid, status: STATUS.STATUS_MANUAL_GRADED, score } },
            { returnDocument: 'after' },
        );
        return !!res;
    }

    static async incStatus(domainId: string, pid: number, uid: number, key: NumberKeys<ProblemStatusDoc>, count: number) {
        return await document.incStatus(domainId, document.TYPE_PROBLEM, pid, uid, key, count);
    }

    static setStar(domainId: string, pid: number, uid: number, star: boolean) {
        return document.setStatus(domainId, document.TYPE_PROBLEM, pid, uid, { star });
    }

    static async setReaction(domainId: string, pid: number, uid: number, raw: unknown) {
        let next: ProblemReaction | null;
        try {
            next = parseProblemReactionInput(raw);
        } catch {
            throw new ValidationError('reaction', null, localizedErrorText`反应无效`);
        }
        return await withProblemReactionGate(domainId, pid, uid, async () => {
            const pdoc = await ProblemModel.get(domainId, pid, ['docId', 'problemKind', 'reactions'], true);
            if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
            if (effectiveProblemKind(pdoc) !== 'programming') {
                throw new ValidationError('reaction', null, localizedErrorText`只有编程题可以反应`);
            }
            let currentReactions: ProblemReactionCounts;
            try {
                currentReactions = parseStoredProblemReactions(pdoc.reactions);
            } catch (error) {
                logger.error('Problem reaction store rejected domain=%s pid=%d uid=%d stage=read result=denied error=%o', domainId, pid, uid, error);
                throw new ValidationError('reactions', null, localizedErrorText`题目反应数据无效`);
            }
            const currentStatus = await document.collStatus.findOne(
                { domainId, docType: document.TYPE_PROBLEM, docId: pid, uid },
                { projection: { reaction: 1 }, readConcern: { level: 'majority' }, readPreference: 'primary' },
            );
            let prev: ProblemReaction | null;
            try {
                prev = parseStoredProblemReactionChoice(currentStatus?.reaction);
            } catch (error) {
                logger.error(
                    'Problem reaction status rejected domain=%s pid=%d uid=%d stage=status result=denied error=%o',
                    domainId,
                    pid,
                    uid,
                    error,
                );
                throw new ValidationError('reaction', null, localizedErrorText`题目反应数据无效`);
            }
            const inc = nextProblemReactionInc(prev, next);
            if (!Object.keys(inc).length) {
                logger.info(
                    'Problem reaction unchanged domain=%s pid=%d uid=%d prev=%s next=%s stage=set result=noop',
                    domainId,
                    pid,
                    uid,
                    prev || 'none',
                    next || 'none',
                );
                return { reaction: next, reactions: currentReactions };
            }
            const statusFilter = problemReactionStatusFilter(prev);
            const statusUpdated =
                prev === null
                    ? await document.setStatusIfCondition(
                          domainId,
                          document.TYPE_PROBLEM,
                          pid,
                          uid,
                          statusFilter as any,
                          { reaction: next },
                          'after',
                      )
                    : await document.collStatus.findOneAndUpdate(
                          { domainId, docType: document.TYPE_PROBLEM, docId: pid, uid, ...statusFilter },
                          { $set: { reaction: next } },
                          { returnDocument: 'after' },
                      );
            if (!statusUpdated) {
                logger.warn(
                    'Problem reaction status CAS conflict domain=%s pid=%d uid=%d prev=%s next=%s stage=status-cas result=conflict',
                    domainId,
                    pid,
                    uid,
                    prev || 'none',
                    next || 'none',
                );
                throw new ValidationError('reaction', null, localizedErrorText`题目反应状态已变更，请重试`);
            }
            const decrementGuard = problemReactionDecrementFilter(inc);
            let updated: ProblemDoc | null;
            try {
                updated = await document.coll.findOneAndUpdate(
                    { domainId, docType: document.TYPE_PROBLEM, docId: pid, ...decrementGuard },
                    { $inc: inc },
                    { returnDocument: 'after', projection: { reactions: 1 } },
                );
            } catch (error) {
                await rollbackProblemReactionStatus(domainId, pid, uid, prev, next, error);
                throw error;
            }
            if (!updated) {
                await rollbackProblemReactionStatus(domainId, pid, uid, prev, next, new Error('problem reaction update missed precondition'));
                const exists = Object.keys(decrementGuard).length
                    ? await document.coll.findOne(
                          { domainId, docType: document.TYPE_PROBLEM, docId: pid },
                          { projection: { _id: 1 } },
                      )
                    : null;
                if (exists) {
                    logger.error(
                        'Problem reaction counter underflow prevented domain=%s pid=%d uid=%d prev=%s next=%s stage=write result=rolled-back',
                        domainId,
                        pid,
                        uid,
                        prev || 'none',
                        next || 'none',
                    );
                    throw new ValidationError('reactions', null, localizedErrorText`题目反应数据无效`);
                }
                throw new ProblemNotFoundError(domainId, pid);
            }
            let reactions: ProblemReactionCounts;
            try {
                reactions = parseStoredProblemReactions(updated.reactions);
            } catch (error) {
                logger.error('Problem reaction store rejected domain=%s pid=%d uid=%d stage=write result=denied error=%o', domainId, pid, uid, error);
                throw new ValidationError('reactions', null, localizedErrorText`题目反应数据无效`);
            }
            logger.info(
                'Problem reaction written domain=%s pid=%d uid=%d prev=%s next=%s stage=set result=ok',
                domainId,
                pid,
                uid,
                prev || 'none',
                next || 'none',
            );
            return { reaction: next, reactions };
        });
    }

    static canViewBy(pdoc: ProblemDoc, udoc: User & ProblemAclUser) {
        if (canViewStrippedSchoolBankProblem(udoc, pdoc)) return true;
        return canViewProblem(udoc, pdoc);
    }

    static async import(domainId: string, filepath: string, options: ProblemImportOptions) {
        let tmpdir = '';
        const { actorUser, keepOriginalAuthor = false, progress } = options;
        if (!ProblemModel.canImportProblems(actorUser)) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        if (isVirtualUserRecord(actorUser)) throw new ValidationError('owner');
        if (keepOriginalAuthor && !ProblemModel.canAssignManagedAuthor(actorUser)) {
            throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        }
        const operator = actorUser._id;
        let delSource = options.delSource;
        let problems: string[];
        const ddoc = await DomainModel.get(domainId);
        if (!ddoc) throw localizeError(new NotFoundError(domainId), 'Resource {0} not found.', domainId);
        try {
            if (filepath.endsWith('.zip')) {
                tmpdir = path.join(os.tmpdir(), 'hydro', `${Math.random()}.import`);
                delSource = true;
                const readStream = fs.createReadStream(filepath);
                const zip = new ZipReader(Readable.toWeb(readStream));
                try {
                    let entries: Entry[];
                    try {
                        entries = await zip.getEntries();
                    } catch (e) {
                        throw localizeErrorParameter(new ValidationError('zip', null, e.message), 2, 'Unable to read the archive: {0}', e.message);
                    }
                    await extractZip(entries, tmpdir, {
                        duplicateError: (name) => new ValidationError('zip', null, localizedErrorText`目标文件名已存在：${name}`),
                    });
                } finally {
                    await zip.close().catch(() => {});
                    if (!readStream.destroyed) readStream.destroy();
                }
            } else if (fs.statSync(filepath).isDirectory()) {
                tmpdir = filepath;
            } else {
                throw new ValidationError('file', null, localizedErrorText`Invalid file`);
            }
            const files = await fs.readdir(tmpdir, { withFileTypes: true });
            if (files.find((f) => f.name === 'problem.yaml')) {
                problems = ['.']; // special case for ICPC problem package
            } else {
                problems = files.filter((f) => f.isDirectory()).map((i) => i.name);
            }
        } catch (e) {
            if (delSource) await fs.remove(tmpdir);
            throw e;
        }
        let imported = 0;
        try {
            for (const i of problems) {
                try {
                    const files = await fs.readdir(path.join(tmpdir, i), { withFileTypes: true });
                    if (!files.find((f) => f.name === 'problem.yaml')) continue;
                    if (process.env.HYDRO_CLI) logger.info(`Importing problem ${i}`);
                    const content = fs.readFileSync(path.join(tmpdir, i, 'problem.yaml'), 'utf-8');
                    const pdoc: ProblemDoc = yaml.load(content) as any;
                    if (!pdoc) throw new ValidationError('problem.yaml', null, localizedErrorText`Invalid problem.yaml`);
                    if (pdoc.problemKind !== undefined && parseProblemKind(pdoc.problemKind) !== 'programming') {
                        throw new ValidationError('problemKind', null, localizedErrorText`结构化题导入将在对应题型任务中开放`);
                    }
                    const getFiles = async (...type: string[]): Promise<[fs.Dirent, string][]> => {
                        if (type.length > 1) {
                            let result = [];
                            for (const t of type) result = result.concat(await getFiles(t));
                            return result;
                        }
                        const [t] = type;
                        if (!files.find((f) => f.name === t && f.isDirectory())) return [];
                        const rs = await fs.readdir(path.join(tmpdir, i, t), { withFileTypes: true });
                        return rs.map((r) => [r, path.join(tmpdir, i, t, r.name)] as [fs.Dirent, string]);
                    };
                    let overrideContent = findOverrideContent(path.join(tmpdir, i), 'problem');
                    overrideContent ||= findOverrideContent(path.join(tmpdir, i, 'statement'), 'problem');
                    overrideContent ||= findOverrideContent(path.join(tmpdir, i, 'problem_statement'), 'problem');
                    const structuredStatementPath = path.join(tmpdir, i, 'programming-statement.json');
                    let importedProgrammingStatement: ProblemDoc['programmingStatement'];
                    if (fs.existsSync(structuredStatementPath)) {
                        try {
                            importedProgrammingStatement = normalizeProgrammingStatement(
                                JSON.parse(fs.readFileSync(structuredStatementPath, 'utf8')),
                            );
                        } catch (error) {
                            throw new ValidationError('programming-statement.json', null, localizedErrorText`Invalid programming-statement.json`);
                        }
                        const compiled = compileProgrammingStatement(importedProgrammingStatement);
                        if (overrideContent !== compiled) {
                            throw new ValidationError(
                                'programming-statement.json',
                                null,
                                localizedErrorText`problem.md differs from programming-statement.json`,
                            );
                        }
                    }
                    if (pdoc.difficulty && !Number.isSafeInteger(pdoc.difficulty)) delete pdoc.difficulty;
                    const title = pdoc.title || (pdoc as any).name;
                    if (typeof title !== 'string') throw new ValidationError('title', null, localizedErrorText`Invalid title`);
                    const countProblemDirStats = async (dir: string): Promise<{ fileCount: number; totalSize: number }> => {
                        let fileCount = 0;
                        let totalSize = 0;
                        const entries = await fs.readdir(dir, { withFileTypes: true });
                        for (const entry of entries) {
                            const fullPath = path.join(dir, entry.name);
                            if (entry.isSymbolicLink()) continue;
                            if (entry.isDirectory()) {
                                const sub = await countProblemDirStats(fullPath);
                                fileCount += sub.fileCount;
                                totalSize += sub.totalSize;
                            } else if (entry.isFile()) {
                                fileCount += 1;
                                totalSize += (await fs.lstat(fullPath)).size;
                            }
                        }
                        return { fileCount, totalSize };
                    };
                    const { fileCount, totalSize } = await countProblemDirStats(path.join(tmpdir, i));
                    const maxProblemFiles = SystemModel.get('limit.problem_files') ?? SystemModel.get('limit.problem_files_max');
                    const maxProblemFilesSize = SystemModel.get('limit.problem_files_size') ?? SystemModel.get('limit.problem_files_max_size');
                    if (typeof maxProblemFiles === 'number' && Number.isFinite(maxProblemFiles) && fileCount > maxProblemFiles) {
                        throw new ValidationError('files', null, localizedErrorText`Too many files`);
                    }
                    if (typeof maxProblemFilesSize === 'number' && Number.isFinite(maxProblemFilesSize) && totalSize > maxProblemFilesSize) {
                        throw new ValidationError('files', null, localizedErrorText`Files too large`);
                    }
                    const testdataUploads: Array<{ name: string; source: string }> = [];
                    const additionalFileUploads: Array<{ name: string; source: string }> = [];
                    let configPath: string | undefined;
                    const addTestdata = (name: string, source: string) => {
                        name = name.trim();
                        if (!isProblemConfigFilename(name)) {
                            testdataUploads.push({ name, source });
                            return name;
                        }
                        if (configPath) throw new ValidationError('config', null, localizedErrorText`题包中有多个测试数据配置文件，请只保留一份 config.yaml 或 config.yml`);
                        configPath = source;
                    };
                    for (const [entry, location] of await getFiles('testdata', 'attachments', 'generators', 'include')) {
                        if (entry.isDirectory()) {
                            for (const filename of await fs.readdir(location)) addTestdata(filename, path.join(location, filename));
                        } else if (entry.isFile()) addTestdata(entry.name, location);
                    }
                    for (const [entry, location] of await getFiles('data')) {
                        if (!entry.isDirectory()) continue;
                        for (const filename of await fs.readdir(location)) {
                            const source = path.join(location, filename);
                            if (entry.name === 'sample') additionalFileUploads.push({ name: filename, source });
                            addTestdata(filename, source);
                        }
                    }
                    const validators = new Map<'checker' | 'interactor', string[]>();
                    for (const [entry, location] of await getFiles('output_validators')) {
                        if (!entry.isDirectory()) continue;
                        const names: string[] = [];
                        for (const filename of await fs.readdir(location)) {
                            if (filename.trim() === 'testlib.h') continue;
                            const name = addTestdata(filename, path.join(location, filename));
                            if (name) names.push(name);
                        }
                        if (names.length && (entry.name === 'checker' || entry.name === 'interactor')) validators.set(entry.name, names);
                    }
                    for (const [entry, location] of await getFiles('additional_file', 'attachments', 'statement', 'problem_statement')) {
                        if (entry.isFile()) additionalFileUploads.push({ name: entry.name, source: location });
                    }
                    const root = path.join(tmpdir, i);
                    for (const uploads of [testdataUploads, additionalFileUploads]) {
                        assertDistinctFileTargets(uploads.map(({ name, source }) => ({ name, source: path.relative(root, source) })));
                    }
                    const originalConfig = configPath ? await readProblemTestdataConfig(configPath) : null;
                    const config: ProblemConfigFile = { ...originalConfig?.config };
                    for (const [role, names] of validators) applyImportedValidator(config, role, names, testdataUploads, langs);
                    let configChanged = validators.size > 0;
                    if (await fs.exists(path.join(tmpdir, i, 'domjudge-problem.ini'))) {
                        const djConfig = ((await fs.readFile(path.join(tmpdir, i, 'domjudge-problem.ini'), 'utf-8')) as string)
                            .split('\n')
                            .map((line: string) => line.split('=').map((lines: string) => lines.trim()));
                        const djConfigJson: any = {};
                        for (const [key, value] of djConfig) {
                            djConfigJson[key] = value;
                        }
                        if (djConfigJson.timelimit) {
                            config.time = `${djConfigJson.timelimit * 1000}ms`;
                            configChanged = true;
                        }
                    }
                    if ((pdoc as any).limits) {
                        config.time = (pdoc as any).limits.time_limit ? `${(pdoc as any).limits.time_limit * 1000}ms` : config.time || undefined;
                        config.memory = (pdoc as any).limits.memory ? `${(pdoc as any).limits.memory}m` : config.memory || undefined;
                        configChanged = true;
                    }
                    for (const [entry] of await getFiles('attachments', 'include')) {
                        const name = entry.name.trim();
                        if (!entry.isFile() || isProblemConfigFilename(name)) continue;
                        config.user_extra_files ||= [];
                        config.user_extra_files = Array.from(new Set(config.user_extra_files.concat(name)));
                        config.judge_extra_files ||= [];
                        config.judge_extra_files = Array.from(new Set(config.judge_extra_files.concat(name)));
                        configChanged = true;
                    }
                    const configContent = configChanged ? Buffer.from(yaml.dump(config)) : originalConfig?.content;
                    const importedAuthorUid = keepOriginalAuthor ? Number(pdoc.owner) : operator;
                    if (!Number.isSafeInteger(importedAuthorUid) || importedAuthorUid < 1) throw new ValidationError('owner');
                    if (keepOriginalAuthor && importedAuthorUid !== operator) {
                        const importedAuthor = await UserModel.getById(domainId, importedAuthorUid);
                        const virtualModel = (global.Hydro?.model as any)?.virtualAccount;
                        const vdoc =
                            typeof virtualModel?.getVirtualAccountByUid === 'function'
                                ? await virtualModel.getVirtualAccountByUid(importedAuthorUid)
                                : null;
                        if (
                            !importedAuthor ||
                            importedAuthor._id !== importedAuthorUid ||
                            isVirtualUserRecord(importedAuthor) ||
                            (vdoc && (vdoc.isVirtual === true || Number(vdoc.uid) === importedAuthorUid || Number(vdoc._id) === importedAuthorUid))
                        ) {
                            throw new ValidationError('owner');
                        }
                    }
                    const importSource = await getManagedSourceTemplate(domainId, 'self', true);
                    const created = await ProblemModel.createManagedProgrammingDraft(
                        domainId,
                        {
                            workingTitle: title.trim(),
                            ...(importedProgrammingStatement
                                ? {
                                      statementFormat: 'structured-v1' as const,
                                      programmingStatement: importedProgrammingStatement,
                                  }
                                : {
                                      content: overrideContent || pdoc.content?.toString() || 'No content',
                                      statementFormat: 'legacy-import-v1' as const,
                                  }),
                            difficulty:
                                Number.isSafeInteger(pdoc.difficulty) && Number(pdoc.difficulty) >= 1 && Number(pdoc.difficulty) <= 10
                                    ? Number(pdoc.difficulty)
                                    : 1,
                            pidNamespaceId: importSource.pidNamespaceId,
                            sourceMeta: legacyImportSourceMeta(importSource, new Date().getFullYear()),
                            mindmapNodeIds: [],
                            ...(importedAuthorUid !== operator ? { authorUid: importedAuthorUid } : {}),
                        },
                        operator,
                        actorUser,
                    );
                    const docId = created.docId;
                    if (testdataUploads.length || additionalFileUploads.length || configContent) {
                        await ProblemModel.withAuthorizedDataWriteClaim(
                            domainId,
                            docId,
                            actorUser,
                            'files-upload',
                            async (claim) => {
                                for (const file of testdataUploads) {
                                    await ProblemModel.addTestdataWithClaim(claim, file.name, file.source, operator);
                                }
                                for (const file of additionalFileUploads) {
                                    await ProblemModel.addAdditionalFileWithClaim(claim, file.name, file.source, operator);
                                }
                                if (configContent) await ProblemModel.addTestdataWithClaim(claim, 'config.yaml', configContent, operator);
                            },
                            { requestId: `problem-import-upload:${domainId}:${docId}:${operator}` },
                        );
                    }
                    for (const [f, loc] of await getFiles('solution')) {
                        if (!f.isFile()) continue;
                        await SolutionModel.add(domainId, docId, operator, await fs.readFile(loc, 'utf-8'));
                    }
                    let count = 0;
                    for (const [f, loc] of await getFiles('std')) {
                        if (!f.isFile()) continue;
                        count++;
                        if (count > 5) continue;
                        await RecordModel.add(domainId, docId, operator, f.name.split('.')[1], await fs.readFile(loc, 'utf-8'), true);
                    }
                    for (const [f, loc] of await getFiles('submissions')) {
                        if (f.isFile()) continue;
                        const sub = await fs.readdir(loc);
                        for (const file of sub) {
                            if (file.endsWith('.zip')) continue;
                            const code = await fs.readFile(path.join(loc, file), 'utf-8');
                            await RecordModel.add(domainId, docId, operator, file.split('.')[1], `// ${file}: ${loc}\n${code}`, true);
                        }
                    }
                    imported++;
                    const message = `Imported problem ${pdoc.pid || docId} as ${created.pid} (${title})`;
                    (process.env.HYDRO_CLI ? logger.info : progress)?.(message);
                } catch (e) {
                    logger.error('Problem import failed domain=%s source=%s actor=%d stage=problem error=%o', domainId, i, operator, e);
                    (process.env.HYDRO_CLI ? logger.error : progress)?.(`Error importing problem ${i}: ${e.message}`);
                    if (e instanceof UserFacingError && Array.isArray(e.params)) {
                        throw localizeError(new UserFacingError(e), 'Problem import failed: {0}', e);
                    }
                    throw new Error(`Failed to import problem ${i}`, { cause: e });
                }
            }
        } finally {
            if (delSource) await fs.remove(tmpdir);
        }
        if (!imported) throw new ValidationError('file', null, localizedErrorText`No importable programming problems found`);
        return { imported };
    }

    static async export(domainId: string, pidFilter = '') {
        console.log('Exporting problems...');
        const tmpdir = path.join(os.tmpdir(), 'hydro', `${Math.random()}.export`);
        await fs.mkdir(tmpdir, { recursive: true });
        try {
            const pdocs = await ProblemModel.getMulti(
                domainId,
                pidFilter ? { pid: new RegExp(pidFilter) } : {},
                ProblemModel.PROJECTION_PUBLIC,
            ).toArray();
            if (process.env.HYDRO_CLI) logger.info(`Exporting ${pdocs.length} problems`);
            for (const pdoc of pdocs) {
                if (process.env.HYDRO_CLI) logger.info(`Exporting problem ${pdoc.pid || `P${pdoc.docId}`} (${pdoc.title})`);
                const problemPath = path.join(tmpdir, `${pdoc.docId}`);
                await fs.mkdir(problemPath);
                const problemYaml = path.join(problemPath, 'problem.yaml');
                const problemYamlContent = yaml.dump({
                    pid: pdoc.pid || `P${pdoc.docId}`,
                    owner: pdoc.owner,
                    title: pdoc.title,
                    tag: pdoc.tag,
                    nSubmit: pdoc.nSubmit,
                    nAccept: pdoc.nAccept,
                    difficulty: pdoc.difficulty,
                });
                await fs.writeFile(problemYaml, problemYamlContent);
                try {
                    const c = JSON.parse(pdoc.content);
                    for (const key of Object.keys(c)) {
                        const problemContent = path.join(problemPath, `problem_${key}.md`);
                        await fs.writeFile(problemContent, typeof c[key] === 'string' ? c[key] : JSON.stringify(c[key]));
                    }
                } catch (e) {
                    const problemContent = path.join(problemPath, 'problem.md');
                    await fs.writeFile(problemContent, pdoc.content);
                }
                if (pdoc.statementFormat === 'structured-v1') {
                    let canonical: ReturnType<typeof normalizeProgrammingStatement>;
                    try {
                        canonical = normalizeProgrammingStatement(pdoc.programmingStatement);
                    } catch (error) {
                        const formError = programmingStatementFormError(error);
                        if (formError) throw formError;
                        throw error;
                    }
                    if (compileProgrammingStatement(canonical) !== pdoc.content) {
                        throw new ValidationError(
                            'content',
                            null,
                            localizedErrorText`Problem ${pdoc.pid || pdoc.docId} has a mismatched statement projection`,
                        );
                    }
                    await fs.writeFile(path.join(problemPath, 'programming-statement.json'), `${JSON.stringify(canonical, null, 2)}\n`);
                }
                if ((pdoc.data || []).length) {
                    const testdataPath = path.join(problemPath, 'testdata');
                    await fs.mkdir(testdataPath);
                    for (const file of pdoc.data) {
                        const stream = await storage.get(`problem/${domainId}/${pdoc.docId}/testdata/${file.name}`);
                        const testdataFile = path.join(testdataPath, file.name);
                        await pipeline(stream, fs.createWriteStream(testdataFile));
                    }
                }
                if ((pdoc.additional_file || []).length) {
                    const additionalPath = path.join(problemPath, 'additional_file');
                    await fs.mkdir(additionalPath);
                    for (const file of pdoc.additional_file) {
                        const stream = await storage.get(`problem/${domainId}/${pdoc.docId}/additional_file/${file.name}`);
                        const additionalFile = path.join(additionalPath, file.name);
                        await pipeline(stream, fs.createWriteStream(additionalFile));
                    }
                }
            }
            const target = `${process.cwd()}/problem-${domainId}-${new Date().toISOString().replace(':', '-').split(':')[0]}.zip`;
            await new Promise<void>((resolve, reject) => {
                const proc = child.spawn('zip', ['-r', target, '.'], { cwd: tmpdir, stdio: 'inherit' });
                proc.once('error', reject);
                proc.once('close', (code, signal) => {
                    if (code === 0) resolve();
                    else if (signal) reject(new Error(`Error: Exited with signal ${signal}`));
                    else reject(new Error(`Error: Exited with code ${code}`));
                });
            });
            const stat = await fs.stat(target);
            console.log(`Domain ${domainId} problems export saved at ${target} , size: ${size(stat.size)}`);
        } finally {
            await fs.rm(tmpdir, { recursive: true, force: true });
        }
    }
}

async function assertConfigTestdataEventAllowed(domainId: string, docId: number) {
    const pdoc = await document.coll.findOne(
        {
            domainId,
            docType: document.TYPE_PROBLEM,
            docId,
        },
        { projection: { problemKind: 1, 'data.name': 1 } },
    );
    if (!pdoc) throw new ProblemNotFoundError(domainId, docId);
    if (pdoc.problemKind !== undefined && parseProblemKind(pdoc.problemKind) !== 'programming') {
        throw new ValidationError('name', null, localizedErrorText`结构化题配置不通过 testdata 文件修改`);
    }
    return pdoc.data || [];
}

async function syncTestdataConfig(domainId: string, docId: number, claim?: ProblemWriteClaim) {
    const files = await assertConfigTestdataEventAllowed(domainId, docId);
    // Claimed writes have already committed the config and file list together.
    if (claim) return syncUnstartedSetRawMaxForProblem(domainId, docId);
    const config = await readStoredTestdataConfig(domainId, docId, files);
    await ProblemModel.edit(domainId, docId, { config }, { skipStructureGuard: true });
}

export async function apply(ctx: Context) {
    await ensureManagedProblemAuthoringIndexes();
    await ensurePidNamespaceIndexes();
    ctx.on('problem/addTestdata', async (domainId, docId, name, _payload, claim?: ProblemWriteClaim) => {
        if (isProblemConfigFilename(name)) await syncTestdataConfig(domainId, docId, claim);
        else await syncUnstartedSetRawMaxForProblem(domainId, docId);
    });
    ctx.on('problem/delTestdata', async (domainId, docId, names, claim?: ProblemWriteClaim) => {
        if (names.some(isProblemConfigFilename)) await syncTestdataConfig(domainId, docId, claim);
        else await syncUnstartedSetRawMaxForProblem(domainId, docId);
    });
    ctx.on('problem/renameTestdata', async (domainId, docId, file, newName, claim?: ProblemWriteClaim) => {
        if (isProblemConfigFilename(file) || isProblemConfigFilename(newName)) await syncTestdataConfig(domainId, docId, claim);
        else await syncUnstartedSetRawMaxForProblem(domainId, docId);
    });
}

global.Hydro.model.problem = ProblemModel;
export default ProblemModel;
