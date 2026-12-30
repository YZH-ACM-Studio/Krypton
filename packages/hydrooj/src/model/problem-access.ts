import { AsyncLocalStorage } from 'node:async_hooks';
import type { Filter, ObjectId } from 'mongodb';
import type { ProblemCapability } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import {
    getLocalizedErrorMetadata,
    localizeError,
    localizeErrorParameter,
    localizedErrorText,
    ManagedProblemMetadataConflictError,
    PermissionError,
    UserFacingError,
    ValidationError,
} from '../error';
import type { Tdoc } from '../interface';
import { contestMembershipUsesContainerFace } from '../lib/contest-correction';
import {
    buildProblemBankScope as buildPureProblemBankScope,
    buildProblemContainerSelectionScope as buildPureProblemContainerSelectionScope,
    canBrowseProblemBank as canPureBrowseProblemBank,
    isProblemBankAdmin as isPureProblemBankAdmin,
} from '../lib/problem-access-scope';
import { assertProgrammingStatementComplete, compileProgrammingStatement, ProgrammingStatementValidationError } from '../lib/programming-statement';
import { courseKindClause, isProblemSetKind, problemSetKindClause } from '../lib/training-kind';
import * as teachCollaborator from './teach-collaborator';
import { PERM, PRIV } from './builtin';
import { assertCodeEvaluationLifecyclePatch, assertProblemReadyForUse, CODE_EVALUATION_CANDIDATE_FILTER } from './code-evaluation-lifecycle';
import * as document from './document';
import { canonicalizeManagedDraftMindmapPatch, type DraftTrainingChange, validateManagedTrainingPlacement } from './managed-problem-authoring';
import { managedProblemPatchCapability, managedProblemPatchStateFilter } from './managed-problem-patch';
import {
    loadPidNamespaceAclForUser,
    pidNamespaceCapabilityForProblem,
    withPidNamespaceBoundary,
    type PidNamespaceAclUser,
} from './problem-pid-namespace';
import type { ProblemDoc } from './problem';
import { isProblemInSchoolBank } from './problem-school-bank';
import * as problemShareGrant from './problem-share-grant';
import { canonicalizeStructuredKnowledgePatch, touchesCanonicalProblemFields } from './structured-problem-metadata';

/**
 * Request-local problem ACL state populated by krypton-permits.
 *
 * `_permitPids` contains every active role, `_authoredPids` contains managed
 * authors, `_maintainedPids` contains maintainers, and the two contribution
 * sets contain only active narrow data/tag assignments. `_aclFencedPids`
 * contains pairs currently undergoing an ACL role mutation for this user and
 * domain. `_ownsLegacyProblems` is an indexed existence fact, not a role.
 * `_managedContainerPids` contains problems already hung in a course, contest,
 * or homework this request can manage; it is not a problem-bank role.
 * Non-admin callers must never infer an empty ACL from absent state; only
 * `_problemAclLoaded === true` makes this complete snapshot authoritative.
 */
export type ProblemAclUser = PidNamespaceAclUser & {
    _permitPids?: Set<number>;
    _authoredPids?: Set<number>;
    _maintainedPids?: Set<number>;
    _dataContributionPids?: Set<number>;
    _tagContributionPids?: Set<number>;
    _problemCapabilitiesByPid?: Map<number, ReadonlySet<ProblemCapability>>;
    _aclFencedPids?: Set<number>;
    _ownsLegacyProblems?: boolean;
    _shareGrantPids?: Set<number>;
    _managedContainerPids?: Set<number>;
    _managedContainerPidsLoaded?: boolean;
    _problemAclDomainId?: string;
    _problemAclLoaded?: boolean;
};

export type ProblemWriteCapability =
    | 'maintain'
    | 'content'
    | 'metadata'
    | 'collaborators'
    | 'contributions'
    | 'data'
    | 'tag'
    | 'reference'
    | 'publish'
    | 'formal-title'
    | 'archive'
    | 'hard-delete'
    | 'clone';
export type ProblemTestdataMutation = 'upload' | 'rename' | 'delete';
export type ProblemFileListSnapshot = { state: 'missing' } | { state: 'null' } | { state: 'array'; value: NonNullable<ProblemDoc['data']> };

export interface ProblemWriteClaim {
    domainId: string;
    pid: number;
    requestId: string;
    actor: number;
    operation: string;
    capability: ProblemWriteCapability;
    /** Author-only claim acquired while the managed problem is still a hidden draft. */
    managedAuthorDraftOnly?: true;
    /** Narrow metadata/tag-only claim when actor lacks edit_statement capability. */
    narrowMetadataOnly?: true;
    /** Present only when the write depends on a live namespace-scoped grant. */
    pidNamespaceId?: string;
    pidNamespaceGrant?: 'manager' | 'editAll';
    state: 'active' | 'error';
    lastError: string | null;
    createdAt: Date;
    updatedAt: Date;
}

const logger = new Logger('problem-access');
/** Persistent coordination fields that must never cross a problem read boundary. */
export const PROBLEM_ACL_INTERNAL_FIELDS = new Set(['aclMutationRevision', 'aclMutationLocks', 'aclWriteClaim']);
/** Author/reviewer-only self-check fields isolated from public projections and generic edits. */
export const PROBLEM_SELF_CHECK_PRIVATE_FIELDS = new Set(['referenceSolution', 'authorSelfCheck']);
const STATEMENT_ONLY_FIELDS = new Set(['content', 'statementFormat', 'programmingStatement', 'antiAiMarkers', 'additional_file', 'html']);
const STRUCTURED_STATEMENT_FIELDS = new Set([
    'content',
    'statementFormat',
    'programmingStatement',
    'antiAiMarkers',
    'additional_file',
    'html',
    'config',
    'problemKind',
    'codeEvaluationStatus',
]);
const METADATA_ONLY_FIELDS = new Set(['title', 'difficulty', 'tag', 'knowledgeMapId', 'knowledgeNodeIds', 'managedAuthoring']);
const AUTHOR_METADATA_FIELDS = new Set([
    'title',
    'difficulty',
    'tag',
    'knowledgeMapId',
    'knowledgeNodeIds',
    'managedAuthoring',
    'content',
    'statementFormat',
    'programmingStatement',
    'antiAiMarkers',
    'html',
]);
const STRUCTURED_METADATA_AND_STATEMENT_FIELDS = new Set([
    ...AUTHOR_METADATA_FIELDS,
    ...STRUCTURED_STATEMENT_FIELDS,
]);
const NARROW_CAPABILITY_FIELDS: Partial<Record<ProblemWriteCapability, ReadonlySet<string>>> = {
    content: STATEMENT_ONLY_FIELDS,
    metadata: AUTHOR_METADATA_FIELDS,
    data: new Set(['config', 'data', 'additional_file', 'codeEvaluationStatus']),
    tag: new Set(['tag', 'knowledgeMapId', 'knowledgeNodeIds', 'managedAuthoring.selectedMindmapNodeIds']),
    reference: new Set(['referenceSolution']),
    contributions: new Set(),
};
const PID_NAMESPACE_EDIT_ALL_FIELDS = new Set([
    'title',
    'content',
    'statementFormat',
    'programmingStatement',
    'antiAiMarkers',
    'html',
    'difficulty',
    'tag',
    'knowledgeMapId',
    'knowledgeNodeIds',
    'config',
    'data',
    'additional_file',
    'managedAuthoring',
]);

function assertCodeEvaluationLifecyclePatchWithTrace(
    pdoc: ProblemDoc,
    $set: Record<string, unknown>,
    $unset: Record<string, unknown>,
    context: { actor: number; operation: string; stage: string },
): void {
    try {
        assertCodeEvaluationLifecyclePatch(pdoc, $set, $unset, context.operation);
    } catch (error) {
        logger.warn(
            'Code evaluation lifecycle patch rejected domain=%s pid=%s docId=%d problemKind=%s actor=%d stage=%s structureRevision=%s result=denied fields=%o error=%o',
            pdoc.domainId,
            pdoc.pid || '-',
            pdoc.docId,
            pdoc.problemKind || 'programming',
            context.actor,
            context.stage,
            pdoc.structureRevision ?? '-',
            [...Object.keys($set), ...Object.keys($unset)],
            error,
        );
        throw error;
    }
}

function publishesProblemPatch($set: Record<string, unknown>, $unset: Record<string, unknown>): boolean {
    return $set.hidden === false || Object.keys($unset).some((field) => field === 'hidden' || field.startsWith('hidden.'));
}

function codeEvaluationSnapshotAfterPatch(pdoc: ProblemDoc, $set: Record<string, unknown>, $unset: Record<string, unknown>): ProblemDoc {
    const next = { ...pdoc } as Record<string, unknown>;
    for (const field of ['problemKind', 'config', 'codeEvaluationStatus', 'data']) {
        if (Object.hasOwn($unset, field)) delete next[field];
        if (Object.hasOwn($set, field)) next[field] = $set[field];
    }
    return next as unknown as ProblemDoc;
}

function assertCodeEvaluationReadyWithTrace(pdoc: ProblemDoc, context: { actor: number; stage: string }): void {
    try {
        assertProblemReadyForUse(pdoc, context);
    } catch (error) {
        logger.warn(
            'Code evaluation ready gate rejected domain=%s pid=%s docId=%d problemKind=%s actor=%d stage=%s structureRevision=%s result=denied error=%o',
            pdoc.domainId,
            pdoc.pid || '-',
            pdoc.docId,
            pdoc.problemKind || 'programming',
            context.actor,
            context.stage,
            pdoc.structureRevision ?? '-',
            error,
        );
        throw error;
    }
}

function isAclFenced(user: ProblemAclUser, pid: number): boolean {
    return user._aclFencedPids?.has(pid) === true;
}

function hasLoadedAclForProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return (
        user._problemAclLoaded === true &&
        user._problemAclDomainId === pdoc.domainId &&
        user._pidNamespaceAclLoaded === true &&
        user._pidNamespaceAclDomainId === pdoc.domainId
    );
}

function selectionDenied(cause?: unknown): Error {
    // Deliberately name only the capability. Missing and out-of-scope pids
    // must remain indistinguishable to callers.
    const denied = new PermissionError(PERM.PERM_CREATE_PROBLEM);
    if (cause !== undefined) {
        Object.defineProperty(denied, 'cause', {
            value: cause,
            configurable: true,
        });
    }
    return denied;
}

const SELECTION_NOT_READY_TEMPLATE = 'Problem {0} is not ready to hang in a course, contest, homework, or training. {1}';

function throwSelectionNotReady(candidate: { pid?: string; docId: number }, error: unknown): never {
    const label = candidate.pid || `P${candidate.docId}`;
    if (error instanceof ProgrammingStatementValidationError) {
        throw localizeErrorParameter(
            localizeError(new ValidationError('pids'), SELECTION_NOT_READY_TEMPLATE, label, error.localizedMessage.raw),
            1,
            error.localizedMessage.template,
            ...error.localizedMessage.params,
        );
    }
    if (error instanceof ValidationError) {
        const detail = getLocalizedErrorMetadata(error)?.parameters.get(2);
        if (detail) {
            throw localizeErrorParameter(
                localizeError(new ValidationError('pids'), SELECTION_NOT_READY_TEMPLATE, label, error.params[2]),
                1,
                detail.template,
                ...detail.params,
            );
        }
        throw localizeError(new ValidationError('pids'), SELECTION_NOT_READY_TEMPLATE, label, error);
    }
    if (error instanceof UserFacingError) {
        throw localizeError(new ValidationError('pids'), SELECTION_NOT_READY_TEMPLATE, label, error);
    }
    throw selectionDenied(error);
}

/** Assert that request-local ACL state belongs to the authoritative domain. */
export function assertProblemAclDomain(user: ProblemAclUser, authoritativeDomainId: string): void {
    if (
        user._problemAclLoaded !== true ||
        user._problemAclDomainId !== authoritativeDomainId ||
        user._pidNamespaceAclLoaded !== true ||
        user._pidNamespaceAclDomainId !== authoritativeDomainId
    ) {
        throw selectionDenied();
    }
}

/** Site-wide problem-bank administrator capability. Role names are irrelevant. */
export function isProblemBankAdmin(user: ProblemAclUser): boolean {
    return isPureProblemBankAdmin(user);
}

/** Whether this request may create every supported problem kind. */
export function canCreateAllProblemKinds(user: ProblemAclUser): boolean {
    return isProblemBankAdmin(user) || user.hasPerm(PERM.PERM_CREATE_PROBLEM);
}

/** Whether this request may create a hidden managed programming draft. */
export function canCreateManagedProgrammingDraft(user: ProblemAclUser): boolean {
    return canCreateAllProblemKinds(user) || user.hasPerm(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
}

/** Hydro archive import remains an upper-level creation capability. */
export function canImportProblems(user: ProblemAclUser): boolean {
    return canCreateAllProblemKinds(user);
}

/** Assigning another managed author is reserved for the site problem-bank administrator. */
export function canAssignManagedAuthor(user: ProblemAclUser): boolean {
    return isProblemBankAdmin(user);
}

/** Whether this request may enumerate the problem bank. */
export function canBrowseProblemBank(user: ProblemAclUser): boolean {
    return canPureBrowseProblemBank(user);
}

export function buildProblemBankScope(user: ProblemAclUser): Filter<ProblemDoc> {
    return buildPureProblemBankScope(user);
}

/**
 * Scope for adding new references to contests, training, courses or tasks.
 * Contribution ranges make a problem visible in the bank but never grant the
 * separate authority to place it in another container. Callers with both
 * bank-browse and create permission also select public problems and shared
 * hidden problems. Administrators and browse-only viewers stay unchanged.
 */
export function buildProblemContainerSelectionScope(user: ProblemAclUser): Filter<ProblemDoc> {
    return buildPureProblemContainerSelectionScope(user);
}

function denyProblemAcl(user: ProblemAclUser): void {
    user._permitPids = new Set<number>();
    user._authoredPids = new Set<number>();
    user._maintainedPids = new Set<number>();
    user._dataContributionPids = new Set<number>();
    user._tagContributionPids = new Set<number>();
    user._problemCapabilitiesByPid = new Map<number, ReadonlySet<ProblemCapability>>();
    user._aclFencedPids = new Set<number>();
    user._ownsLegacyProblems = false;
    user._shareGrantPids = new Set<number>();
    user._managedContainerPids = new Set<number>();
    user._managedContainerPidsLoaded = false;
    user._problemAclDomainId = undefined;
    user._problemAclLoaded = false;
    user._pidNamespaceAuthorIds = new Set<string>();
    user._pidNamespaceManagerIds = new Set<string>();
    user._pidNamespaceEditAllIds = new Set<string>();
    user._pidNamespaceAclDomainId = undefined;
    user._pidNamespaceAclLoaded = false;
}

interface ManagedContainerDoc {
    docId?: unknown;
    owner?: unknown;
    pids?: unknown;
    dag?: unknown;
    kind?: unknown;
}

interface CourseChapterRef {
    pids?: unknown;
    sections?: unknown;
    problemSetId?: unknown;
    stageIds?: unknown;
}

function readContainerDocs(docs: unknown): ManagedContainerDoc[] {
    if (!Array.isArray(docs)) throw new TypeError('container ACL query did not return an array');
    return docs.map((doc) => {
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
            throw new TypeError('container ACL document is not an object');
        }
        const record = doc as Record<string, unknown>;
        return { docId: record.docId, owner: record.owner, pids: record.pids, dag: record.dag, kind: record.kind };
    });
}

function addNumericPids(target: Set<number>, values: unknown): void {
    if (!Array.isArray(values)) return;
    for (const value of values) {
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) target.add(value);
    }
}

function addChapterPids(target: Set<number>, chapter: CourseChapterRef): void {
    addNumericPids(target, chapter.pids);
    if (!Array.isArray(chapter.sections)) return;
    for (const section of chapter.sections) {
        if (!section || typeof section !== 'object' || Array.isArray(section)) continue;
        addNumericPids(target, (section as Record<string, unknown>).pids);
    }
}

function managedContestFilter(
    user: ProblemAclUser,
    domainId: string,
    collabContestIds: readonly ObjectId[] = [],
): Record<string, unknown> {
    if (user.hasPerm(PERM.PERM_EDIT_CONTEST) && user.hasPerm(PERM.PERM_EDIT_HOMEWORK)) {
        return { domainId, docType: document.TYPE_CONTEST };
    }
    const clauses: Record<string, unknown>[] = [{ owner: user._id }];
    if (collabContestIds.length) clauses.push({ docId: { $in: [...collabContestIds] } });
    if (user.hasPerm(PERM.PERM_EDIT_CONTEST)) clauses.push({ rule: { $ne: 'homework' } });
    if (user.hasPerm(PERM.PERM_EDIT_HOMEWORK)) clauses.push({ rule: 'homework' });
    return { domainId, docType: document.TYPE_CONTEST, $or: clauses };
}

function managedProblemSetFilter(
    user: ProblemAclUser,
    domainId: string,
    collabPracticeIds: readonly ObjectId[] = [],
): Record<string, unknown> {
    const base = { domainId, docType: document.TYPE_TRAINING, ...problemSetKindClause() };
    if (user.hasPerm(PERM.PERM_EDIT_TRAINING)) return base;
    const clauses: Record<string, unknown>[] = [{ owner: user._id }];
    if (collabPracticeIds.length) clauses.push({ docId: { $in: [...collabPracticeIds] } });
    return { ...base, $or: clauses };
}

function managedCourseFilter(user: ProblemAclUser, domainId: string): Record<string, unknown> {
    const base = { domainId, docType: document.TYPE_TRAINING, ...courseKindClause() };
    if (user.hasPerm(PERM.PERM_EDIT_COURSE)) return base;
    return { ...base, $or: [{ owner: user._id }, { maintainer: user._id }] };
}

function collectLiveRefs(courses: ManagedContainerDoc[]): Array<{ problemSetId: unknown; stageIds?: unknown; courseDocId: unknown }> {
    const refs: Array<{ problemSetId: unknown; stageIds?: unknown; courseDocId: unknown }> = [];
    for (const course of courses) {
        if (!Array.isArray(course.dag)) continue;
        for (const node of course.dag) {
            if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
            const chapter = node as CourseChapterRef;
            if (chapter.problemSetId === undefined || chapter.problemSetId === null) continue;
            refs.push({ problemSetId: chapter.problemSetId, stageIds: chapter.stageIds, courseDocId: course.docId });
        }
    }
    return refs;
}

function resolveLiveRefStages(
    dag: unknown[],
    stageIds: unknown,
    context: { domainId: string; uid: number; courseDocId: unknown; problemSetId: unknown },
): unknown[] | null {
    if (!Array.isArray(stageIds) || stageIds.length === 0) return dag;
    const wanted = new Set<number>();
    for (const id of stageIds) {
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
            logger.warn(
                'Managed container live-ref skipped domain=%s uid=%d courseDocId=%s problemSetId=%s reason=%s',
                context.domainId,
                context.uid,
                context.courseDocId ?? '-',
                context.problemSetId ?? '-',
                'invalid-stage-ids',
            );
            return null;
        }
        wanted.add(id);
    }
    return dag.filter((stage) => {
        if (!stage || typeof stage !== 'object' || Array.isArray(stage)) return false;
        const stageId = (stage as Record<string, unknown>)._id;
        return typeof stageId === 'number' && wanted.has(stageId);
    });
}

const MANAGED_COURSE_PROJECTION = {
    docId: 1,
    'dag.pids': 1,
    'dag.sections.pids': 1,
    'dag.problemSetId': 1,
    'dag.stageIds': 1,
};

const MANAGED_PROBLEM_SET_PROJECTION = {
    docId: 1,
    owner: 1,
    kind: 1,
    'dag._id': 1,
    'dag.pids': 1,
    'dag.sections.pids': 1,
};

function courseHasDirectChapterPid(course: ManagedContainerDoc, pid: number): boolean {
    if (!Array.isArray(course.dag)) return false;
    for (const node of course.dag) {
        if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
        const chapter = node as CourseChapterRef;
        if (Array.isArray(chapter.pids) && chapter.pids.includes(pid)) return true;
    }
    return false;
}

function courseHasSectionPid(course: ManagedContainerDoc, pid: number): boolean {
    if (!Array.isArray(course.dag)) return false;
    for (const node of course.dag) {
        if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
        const chapter = node as CourseChapterRef;
        if (!Array.isArray(chapter.sections)) continue;
        for (const section of chapter.sections) {
            if (!section || typeof section !== 'object' || Array.isArray(section)) continue;
            const sectionPids = (section as Record<string, unknown>).pids;
            if (Array.isArray(sectionPids) && sectionPids.includes(pid)) return true;
        }
    }
    return false;
}

export async function hasManagedContainerPid(user: ProblemAclUser, domainId: string, pid: number): Promise<boolean> {
    if (isProblemBankAdmin(user)) return false;
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;

    const [collabContestIds, collabPracticeIds] = await Promise.all([
        teachCollaborator.listActiveDocIdsForUser(domainId, user._id, teachCollaborator.TEACH_COLLAB_DOC_TYPE_CONTEST),
        teachCollaborator.listActiveDocIdsForUser(domainId, user._id, teachCollaborator.TEACH_COLLAB_DOC_TYPE_TRAINING),
    ]);
    const collabPracticeHex = new Set(collabPracticeIds.map((id) => id.toHexString()));

    const [contestDocs, directCourseDocs] = await Promise.all([
        document.coll
            .find({ ...managedContestFilter(user, domainId, collabContestIds), pids: pid }, { projection: { pids: 1, docId: 1 } })
            .toArray()
            .then(readContainerDocs),
        document.coll
            .find({ ...managedCourseFilter(user, domainId), 'dag.pids': pid }, { projection: { docId: 1, 'dag.pids': 1 } })
            .toArray()
            .then(readContainerDocs),
    ]);

    for (const contest of contestDocs) {
        if (contest.pids !== undefined && !Array.isArray(contest.pids)) {
            logger.warn(
                'Managed container contest pids skipped domain=%s uid=%d docId=%s reason=%s',
                domainId,
                user._id,
                contest.docId ?? '-',
                'not-array',
            );
            continue;
        }
        if (Array.isArray(contest.pids) && contest.pids.includes(pid)) return true;
    }
    for (const course of directCourseDocs) {
        if (course.dag !== undefined && !Array.isArray(course.dag)) {
            logger.warn(
                'Managed container course dag skipped domain=%s uid=%d docId=%s reason=%s',
                domainId,
                user._id,
                course.docId ?? '-',
                'not-array',
            );
            continue;
        }
        if (courseHasDirectChapterPid(course, pid)) return true;
    }

    const [sectionCourseDocs, setDocsByChapter, setDocsBySection] = await Promise.all([
        document.coll
            .find({ ...managedCourseFilter(user, domainId), 'dag.sections.pids': pid }, { projection: { docId: 1, 'dag.sections.pids': 1 } })
            .toArray()
            .then(readContainerDocs),
        document.coll
            .find({ domainId, docType: document.TYPE_TRAINING, 'dag.pids': pid }, { projection: MANAGED_PROBLEM_SET_PROJECTION })
            .toArray()
            .then(readContainerDocs),
        document.coll
            .find({ domainId, docType: document.TYPE_TRAINING, 'dag.sections.pids': pid }, { projection: MANAGED_PROBLEM_SET_PROJECTION })
            .toArray()
            .then(readContainerDocs),
    ]);

    for (const course of sectionCourseDocs) {
        if (courseHasSectionPid(course, pid)) return true;
    }

    const setsById = new Map<string, ManagedContainerDoc>();
    const matchingSetIds: unknown[] = [];
    for (const setDoc of [...setDocsByChapter, ...setDocsBySection]) {
        if (!isProblemSetKind(setDoc.kind)) continue;
        const key = String(setDoc.docId);
        if (
            setDoc.owner === user._id ||
            user.hasPerm(PERM.PERM_EDIT_TRAINING) ||
            collabPracticeHex.has(key)
        ) {
            if (courseHasDirectChapterPid(setDoc, pid) || courseHasSectionPid(setDoc, pid)) return true;
        }
        if (!key || setsById.has(key)) continue;
        setsById.set(key, setDoc);
        matchingSetIds.push(setDoc.docId);
    }
    if (!matchingSetIds.length) return false;

    const referencingCourses = await document.coll
        .find(
            { ...managedCourseFilter(user, domainId), 'dag.problemSetId': { $in: matchingSetIds } },
            { projection: { docId: 1, 'dag.problemSetId': 1, 'dag.stageIds': 1 } },
        )
        .toArray()
        .then(readContainerDocs);

    const liveRefs = collectLiveRefs(referencingCourses);
    for (const ref of liveRefs) {
        const setDoc = setsById.get(String(ref.problemSetId));
        if (!setDoc) continue;
        const dag = Array.isArray(setDoc.dag) ? setDoc.dag : [];
        const stages = resolveLiveRefStages(dag, ref.stageIds, {
            domainId,
            uid: user._id,
            courseDocId: ref.courseDocId,
            problemSetId: ref.problemSetId,
        });
        if (!stages) continue;
        const stagePids = new Set<number>();
        for (const stage of stages) {
            if (!stage || typeof stage !== 'object' || Array.isArray(stage)) continue;
            addChapterPids(stagePids, stage as CourseChapterRef);
        }
        if (stagePids.has(pid)) return true;
    }
    return false;
}

export async function loadManagedContainerPids(user: ProblemAclUser, domainId: string): Promise<Set<number>> {
    const pids = new Set<number>();
    if (isProblemBankAdmin(user)) return pids;

    const [collabContestIds, collabPracticeIds] = await Promise.all([
        teachCollaborator.listActiveDocIdsForUser(domainId, user._id, teachCollaborator.TEACH_COLLAB_DOC_TYPE_CONTEST),
        teachCollaborator.listActiveDocIdsForUser(domainId, user._id, teachCollaborator.TEACH_COLLAB_DOC_TYPE_TRAINING),
    ]);

    const [contestDocs, courseDocs, practiceDocs] = await Promise.all([
        document.coll
            .find(managedContestFilter(user, domainId, collabContestIds), { projection: { pids: 1, docId: 1 } })
            .toArray()
            .then(readContainerDocs),
        document.coll
            .find(managedCourseFilter(user, domainId), { projection: MANAGED_COURSE_PROJECTION })
            .toArray()
            .then(readContainerDocs),
        document.coll
            .find(managedProblemSetFilter(user, domainId, collabPracticeIds), { projection: MANAGED_PROBLEM_SET_PROJECTION })
            .toArray()
            .then(readContainerDocs),
    ]);

    for (const practice of practiceDocs) {
        if (!isProblemSetKind(practice.kind) || !Array.isArray(practice.dag)) continue;
        for (const node of practice.dag) {
            if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
            addChapterPids(pids, node as CourseChapterRef);
        }
    }

    for (const contest of contestDocs) {
        if (contest.pids !== undefined && !Array.isArray(contest.pids)) {
            logger.warn(
                'Managed container contest pids skipped domain=%s uid=%d docId=%s reason=%s',
                domainId,
                user._id,
                contest.docId ?? '-',
                'not-array',
            );
            continue;
        }
        addNumericPids(pids, contest.pids);
    }
    for (const course of courseDocs) {
        if (course.dag !== undefined && !Array.isArray(course.dag)) {
            logger.warn(
                'Managed container course dag skipped domain=%s uid=%d docId=%s reason=%s',
                domainId,
                user._id,
                course.docId ?? '-',
                'not-array',
            );
            continue;
        }
        if (!Array.isArray(course.dag)) continue;
        for (const node of course.dag) {
            if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
            addChapterPids(pids, node as CourseChapterRef);
        }
    }

    const liveRefs = collectLiveRefs(courseDocs);
    if (!liveRefs.length) return pids;

    const uniqueSetIds: unknown[] = [];
    const seenSetIds = new Set<string>();
    for (const ref of liveRefs) {
        const key = String(ref.problemSetId);
        if (!key || seenSetIds.has(key)) continue;
        seenSetIds.add(key);
        uniqueSetIds.push(ref.problemSetId);
    }
    if (!uniqueSetIds.length) return pids;

    const setDocs = readContainerDocs(
        await document.coll
            .find({ domainId, docType: document.TYPE_TRAINING, docId: { $in: uniqueSetIds } }, { projection: MANAGED_PROBLEM_SET_PROJECTION })
            .toArray(),
    );
    const setsById = new Map<string, ManagedContainerDoc>();
    for (const setDoc of setDocs) setsById.set(String(setDoc.docId), setDoc);

    for (const ref of liveRefs) {
        const setDoc = setsById.get(String(ref.problemSetId));
        if (!setDoc || !isProblemSetKind(setDoc.kind)) {
            logger.warn(
                'Managed container live-ref skipped domain=%s uid=%d courseDocId=%s problemSetId=%s reason=%s',
                domainId,
                user._id,
                ref.courseDocId ?? '-',
                ref.problemSetId ?? '-',
                setDoc ? 'not-problem-set' : 'missing-problem-set',
            );
            continue;
        }
        const dag = Array.isArray(setDoc.dag) ? setDoc.dag : [];
        const stages = resolveLiveRefStages(dag, ref.stageIds, {
            domainId,
            uid: user._id,
            courseDocId: ref.courseDocId,
            problemSetId: ref.problemSetId,
        });
        if (!stages) continue;
        for (const stage of stages) {
            if (!stage || typeof stage !== 'object' || Array.isArray(stage)) continue;
            addChapterPids(pids, stage as CourseChapterRef);
        }
    }
    return pids;
}

/** Reload persistent canonical/fence/ProblemDoc-lock state immediately before use. */
export async function refreshProblemAcl(
    user: ProblemAclUser,
    authoritativeDomainId: string,
    options: { includeManagedContainers?: boolean; preserveLoadedManagedContainers?: boolean } = {},
): Promise<void> {
    const includeManagedContainers = options.includeManagedContainers !== false;
    const preserveSameDomainState =
        !includeManagedContainers &&
        options.preserveLoadedManagedContainers === true &&
        user._problemAclLoaded === true &&
        user._problemAclDomainId === authoritativeDomainId;
    const preserveExistingManagedContainers =
        preserveSameDomainState &&
        user._managedContainerPidsLoaded === true &&
        user._managedContainerPids instanceof Set;
    const existingManagedContainerPids = preserveExistingManagedContainers ? new Set(user._managedContainerPids) : undefined;
    if (!preserveSameDomainState) denyProblemAcl(user);
    try {
        const permits = (global.Hydro?.model as any)?.permits;
        if (typeof permits?.loadAclForUser !== 'function') {
            throw new TypeError('permits.loadAclForUser is unavailable');
        }
        const shareGrantModel = (global.Hydro?.model as any)?.problemShareGrant;
        const loadShareGrants =
            typeof shareGrantModel?.loadActiveGrantedPidsForUser === 'function'
                ? () => shareGrantModel.loadActiveGrantedPidsForUser(authoritativeDomainId, user._id)
                : problemShareGrant.isCollectionAvailable()
                    ? () => problemShareGrant.loadActiveGrantedPidsForUser(authoritativeDomainId, user._id)
                    : null;
        const [loaded, namespaceAcl, managedContainerPids, explicitShareGrantPids] = await Promise.all([
            permits.loadAclForUser(authoritativeDomainId, user._id),
            (async () => {
                const pidNamespaces = (global.Hydro?.model as any)?.pidNamespaces;
                if (typeof pidNamespaces?.loadAclForUser !== 'function') {
                    throw new TypeError('pidNamespaces.loadAclForUser is unavailable');
                }
                return pidNamespaces.loadAclForUser(authoritativeDomainId, user._id);
            })(),
            includeManagedContainers ? loadManagedContainerPids(user, authoritativeDomainId) : Promise.resolve(new Set<number>()),
            loadShareGrants ? loadShareGrants() : Promise.resolve(undefined),
        ]);
        if (
            !(loaded?.permitPids instanceof Set) ||
            !(loaded?.authoredPids instanceof Set) ||
            !(loaded?.maintainedPids instanceof Set) ||
            !(loaded?.dataContributionPids instanceof Set) ||
            !(loaded?.tagContributionPids instanceof Set) ||
            !(loaded?.fencedPids instanceof Set) ||
            typeof loaded?.ownsLegacyProblems !== 'boolean' ||
            (loaded?.problemCapabilitiesByPid !== undefined && !(loaded.problemCapabilitiesByPid instanceof Map)) ||
            (loaded?.shareGrantPids !== undefined && !(loaded.shareGrantPids instanceof Set))
        ) {
            throw new TypeError('permits.loadAclForUser returned an invalid ACL snapshot');
        }
        if (
            !(namespaceAcl?.authorNamespaceIds instanceof Set) ||
            !(namespaceAcl?.managerNamespaceIds instanceof Set) ||
            !(namespaceAcl?.editAllNamespaceIds instanceof Set)
        ) {
            throw new TypeError('pidNamespaces.loadAclForUser returned an invalid ACL snapshot');
        }
        const shareGrantPids = loadShareGrants ? explicitShareGrantPids : (loaded.shareGrantPids ?? new Set<number>());
        if (!(shareGrantPids instanceof Set)) {
            throw new TypeError('problemShareGrant.loadActiveGrantedPidsForUser returned an invalid ACL snapshot');
        }
        user._permitPids = loaded.permitPids;
        user._authoredPids = loaded.authoredPids;
        user._maintainedPids = loaded.maintainedPids;
        user._dataContributionPids = loaded.dataContributionPids;
        user._tagContributionPids = loaded.tagContributionPids;
        user._problemCapabilitiesByPid = loaded.problemCapabilitiesByPid ?? new Map<number, ReadonlySet<ProblemCapability>>();
        user._aclFencedPids = loaded.fencedPids;
        user._ownsLegacyProblems = loaded.ownsLegacyProblems;
        user._shareGrantPids = shareGrantPids;
        user._managedContainerPids = includeManagedContainers
            ? managedContainerPids
            : (existingManagedContainerPids ?? new Set<number>());
        user._managedContainerPidsLoaded = includeManagedContainers || preserveExistingManagedContainers;
        user._problemAclDomainId = authoritativeDomainId;
        user._problemAclLoaded = true;
        user._pidNamespaceAuthorIds = namespaceAcl.authorNamespaceIds;
        user._pidNamespaceManagerIds = namespaceAcl.managerNamespaceIds;
        user._pidNamespaceEditAllIds = namespaceAcl.editAllNamespaceIds;
        user._pidNamespaceAclDomainId = authoritativeDomainId;
        user._pidNamespaceAclLoaded = true;
    } catch (error) {
        denyProblemAcl(user);
        logger.error('Problem ACL reload failed domain=%s uid=%d error=%o', authoritativeDomainId, user._id, error);
        throw selectionDenied(error);
    }
}

export type StableProblemRead = (filter?: Filter<ProblemDoc>) => Promise<ProblemDoc | null>;
export type StableProblemBatchRead = (filter: Filter<ProblemDoc>) => Promise<ProblemDoc[]>;

/** Remove every persistent ACL coordination field from a detached ProblemDoc. */
export function stripProblemAclInternalFields(pdoc: ProblemDoc): ProblemDoc {
    const safe = { ...pdoc } as ProblemDoc;
    for (const field of PROBLEM_ACL_INTERNAL_FIELDS) delete (safe as any)[field];
    return safe;
}

function problemAclRevision(pdoc: ProblemDoc): number {
    const rawRevision = (pdoc as any).aclMutationRevision;
    return Number.isSafeInteger(rawRevision) && rawRevision >= 0 ? rawRevision : 0;
}

function guardedProblemIds(domainId: string, user: ProblemAclUser, docId: number | { $in: number[] }, revision: number): Filter<ProblemDoc> {
    return {
        domainId,
        docType: document.TYPE_PROBLEM,
        docId,
        aclMutationRevision: revision === 0 ? { $in: [null, 0] } : revision,
        'aclMutationLocks.uid': { $ne: user._id },
    } as Filter<ProblemDoc>;
}

function problemAclRevisionFilter(domainId: string, user: ProblemAclUser, pdoc: ProblemDoc): Filter<ProblemDoc> {
    return guardedProblemIds(domainId, user, pdoc.docId, problemAclRevision(pdoc));
}

function claimFilter(claim: ProblemWriteClaim): Record<string, unknown> {
    if (!claim.capability) throw new TypeError('problem write claim capability is required');
    return {
        domainId: claim.domainId,
        docType: document.TYPE_PROBLEM,
        docId: claim.pid,
        ...(claim.pidNamespaceId ? { pidNamespaceId: claim.pidNamespaceId } : {}),
        'aclWriteClaim.requestId': claim.requestId,
        'aclWriteClaim.actor': claim.actor,
        'aclWriteClaim.operation': claim.operation,
        'aclWriteClaim.capability': claim.capability,
        'aclWriteClaim.state': 'active',
        ...(claim.managedAuthorDraftOnly ? { 'aclWriteClaim.managedAuthorDraftOnly': true } : {}),
        ...(claim.narrowMetadataOnly ? { 'aclWriteClaim.narrowMetadataOnly': true } : {}),
        ...(claim.pidNamespaceId ? { 'aclWriteClaim.pidNamespaceId': claim.pidNamespaceId } : {}),
        ...(claim.pidNamespaceGrant ? { 'aclWriteClaim.pidNamespaceGrant': claim.pidNamespaceGrant } : {}),
    };
}

export function normalizeProblemFileListSnapshot(
    value: unknown,
    present: boolean,
    field: 'data' | 'additional_file',
): { files: NonNullable<ProblemDoc['data']>; snapshot: ProblemFileListSnapshot } {
    if (!present) return { files: [], snapshot: { state: 'missing' } };
    if (value === null) return { files: [], snapshot: { state: 'null' } };
    if (!Array.isArray(value)) {
        throw new ValidationError(field, null, localizedErrorText`题目 ${field} 文件元数据必须是数组、null 或缺失`);
    }
    const invalidIndex = value.findIndex(
        (item) =>
            !item ||
            typeof item !== 'object' ||
            Array.isArray(item) ||
            typeof (item as { name?: unknown }).name !== 'string' ||
            !(item as { name: string }).name.trim(),
    );
    if (invalidIndex !== -1) {
        throw new ValidationError(field, null, localizedErrorText`题目 ${field} 文件元数据第 ${invalidIndex + 1} 项缺少有效文件名`);
    }
    return { files: value as NonNullable<ProblemDoc['data']>, snapshot: { state: 'array', value: value as NonNullable<ProblemDoc['data']> } };
}

export function problemDataSnapshotFilter(snapshot: ProblemFileListSnapshot): Filter<ProblemDoc> {
    if (snapshot.state === 'missing') return { data: { $exists: false } } as Filter<ProblemDoc>;
    if (snapshot.state === 'null') {
        return {
            $and: [{ data: null }, { data: { $exists: true } }, { data: { $not: { $type: 'array' } } }],
        } as Filter<ProblemDoc>;
    }
    return {
        $expr: { $eq: ['$data', { $literal: snapshot.value }] },
    } as Filter<ProblemDoc>;
}

/**
 * Commit one authorized ProblemDoc metadata update with the ACL revision token
 * read during authorization. This is the linearization point shared with ACL
 * lock creation: whichever atomic update reaches the ProblemDoc first wins.
 */
export async function commitProblemAclGuardedUpdate(
    user: ProblemAclUser,
    authorizedPdoc: ProblemDoc,
    $set: Partial<ProblemDoc>,
    $unset: Record<string, unknown>,
): Promise<ProblemDoc | null> {
    // Declared below with the rest of the public capability helpers.

    if (!canMaintainProblem(user, authorizedPdoc)) return null;
    if ([...Object.keys($set || {}), ...Object.keys($unset || {})].some((key) => PROBLEM_ACL_INTERNAL_FIELDS.has(key.split('.')[0]))) {
        throw new TypeError('ACL mutation fields cannot be written through the problem metadata entrypoint');
    }
    if ([...Object.keys($set || {}), ...Object.keys($unset || {})].some((key) => PROBLEM_SELF_CHECK_PRIVATE_FIELDS.has(key.split('.')[0]))) {
        throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
    }
    const rawRevision = (authorizedPdoc as any).aclMutationRevision;
    const revision = Number.isSafeInteger(rawRevision) && rawRevision >= 0 ? rawRevision : 0;
    const filter: any = {
        domainId: authorizedPdoc.domainId,
        docType: document.TYPE_PROBLEM,
        docId: authorizedPdoc.docId,
        aclMutationRevision: revision === 0 ? { $in: [null, 0] } : revision,
        'aclMutationLocks.uid': { $ne: user._id },
        aclWriteClaim: { $exists: false },
    };
    if (authorizedPdoc.owner !== user._id && !isProblemBankAdmin(user)) {
        filter.maintainer = user._id;
    }
    const set = $set as Record<string, unknown>;
    const lifecycleTouched = [...Object.keys(set), ...Object.keys($unset || {})].some((field) =>
        ['problemKind', 'config', 'codeEvaluationStatus', 'data'].includes(field.split('.')[0]),
    );
    const publishes = publishesProblemPatch(set, $unset);
    if (touchesCanonicalProblemFields(set, $unset) || lifecycleTouched || publishes) {
        const current = await document.coll.findOne(filter, {
            projection: {
                domainId: 1,
                docId: 1,
                pid: 1,
                problemKind: 1,
                config: 1,
                codeEvaluationStatus: 1,
                structureRevision: 1,
                data: 1,
                tag: 1,
                authoringMode: 1,
                hidden: 1,
                schoolBank: 1,
                knowledgeMapId: 1,
                knowledgeNodeIds: 1,
            },
        });
        if (!current) return null;
        if (lifecycleTouched) {
            assertCodeEvaluationLifecyclePatchWithTrace(current as ProblemDoc, set, $unset, {
                actor: user._id,
                operation: 'acl-guarded-update',
                stage: 'acl-guarded-update',
            });
        }
        if (publishes) {
            assertCodeEvaluationReadyWithTrace(codeEvaluationSnapshotAfterPatch(current as ProblemDoc, set, $unset), {
                actor: user._id,
                stage: 'acl-guarded-publish',
            });
        }
        await canonicalizeStructuredKnowledgePatch(
            current,
            $set,
            $unset,
            { domainId: authorizedPdoc.domainId, pid: authorizedPdoc.docId, actor: user._id, operation: 'acl-guarded-update' },
            'commit',
        );
    }
    const update: any = {};
    if ($set && Object.keys($set).length) update.$set = $set;
    if ($unset && Object.keys($unset).length) update.$unset = $unset;
    return document.coll.findOneAndUpdate(filter, update, { returnDocument: 'after' });
}

/**
 * Acquire the sole durable write claim for a problem. This update and ACL lock
 * creation share the ProblemDoc as their linearization point.
 */
export async function acquireProblemWriteClaim(
    user: ProblemAclUser,
    authorizedPdoc: ProblemDoc,
    requestId: string,
    operation: string,
    options: {
        selfRevokeUid?: number;
        now?: Date;
        capability?: ProblemWriteCapability;
        requiredPidNamespaceGrant?: 'manager';
    } = {},
): Promise<ProblemWriteClaim | null> {
    if (!requestId?.trim()) throw new TypeError('problem write claim requestId is required');
    if (!operation?.trim()) throw new TypeError('problem write claim operation is required');
    assertProblemAclDomain(user, authorizedPdoc.domainId);
    const selfRevoke = options.selfRevokeUid !== undefined;
    if (selfRevoke && options.selfRevokeUid !== user._id) {
        throw new TypeError('self-revoke write claim must target the current actor');
    }
    // Declared below with the rest of the public capability helpers.

    const capability = options.capability || 'maintain';
    if (!selfRevoke && !canUseProblemWriteCapability(user, authorizedPdoc, capability)) return null;
    const managedAuthorDraftOnly = !selfRevoke && isManagedAuthorDraftOnly(user, authorizedPdoc, capability);
    const problemRoleAllowed = !selfRevoke && canUseProblemWriteCapabilityByProblemRole(user, authorizedPdoc, capability);
    const scopedGrant = !selfRevoke && !problemRoleAllowed ? pidNamespaceCapabilityForProblem(user, authorizedPdoc, capability) : null;
    const requiredManagerGrant =
        !selfRevoke &&
        !isProblemBankAdmin(user) &&
        options.requiredPidNamespaceGrant === 'manager' &&
        !!authorizedPdoc.pidNamespaceId &&
        user._pidNamespaceManagerIds?.has(authorizedPdoc.pidNamespaceId) === true;
    if (!selfRevoke && !isProblemBankAdmin(user) && options.requiredPidNamespaceGrant === 'manager' && !requiredManagerGrant) {
        return null;
    }
    const pidNamespaceGrant = requiredManagerGrant ? 'manager' : scopedGrant === 'manager' || scopedGrant === 'editAll' ? scopedGrant : undefined;
    const pidNamespaceId = pidNamespaceGrant ? authorizedPdoc.pidNamespaceId : undefined;
    if (pidNamespaceGrant && !pidNamespaceId) return null;
    const narrowMetadataOnly =
        !selfRevoke &&
        capability === 'metadata' &&
        !pidNamespaceGrant &&
        !isProblemBankAdmin(user) &&
        !canEditProblemContent(user, authorizedPdoc);

    const timestamp = options.now || new Date();
    const stored = {
        requestId: requestId.trim(),
        actor: user._id,
        operation: operation.trim(),
        capability,
        ...(managedAuthorDraftOnly ? { managedAuthorDraftOnly: true as const } : {}),
        ...(narrowMetadataOnly ? { narrowMetadataOnly: true as const } : {}),
        ...(pidNamespaceId ? { pidNamespaceId } : {}),
        ...(pidNamespaceGrant ? { pidNamespaceGrant } : {}),
        state: 'active' as const,
        lastError: null,
        createdAt: timestamp,
        updatedAt: timestamp,
    };
    const filter: any = {
        ...problemAclRevisionFilter(authorizedPdoc.domainId, user, authorizedPdoc),
        // Any target ACL lock blocks a global write, not just a lock for actor.
        'aclMutationLocks.0': { $exists: false },
        aclWriteClaim: { $exists: false },
    };
    delete filter['aclMutationLocks.uid'];
    if (!selfRevoke && !isProblemBankAdmin(user)) {
        applyCapabilityIdentityFilter(filter, user, authorizedPdoc, capability);
    }
    const result = await document.coll.findOneAndUpdate(
        filter,
        { $inc: { aclMutationRevision: 1 }, $set: { aclWriteClaim: stored } },
        { returnDocument: 'after' },
    );
    if (!result?.aclWriteClaim) return null;
    const claim = {
        domainId: authorizedPdoc.domainId,
        pid: authorizedPdoc.docId,
        ...result.aclWriteClaim,
    } as ProblemWriteClaim;
    if (!selfRevoke && !isProblemBankAdmin(user)) {
        try {
            // Contribution and managed-author roles live outside ProblemDoc.
            // Re-read them while this global claim blocks revocation, closing
            // the refresh/acquire race without duplicating ACL state.
            await refreshProblemAcl(user, authorizedPdoc.domainId, {
                includeManagedContainers: false,
                preserveLoadedManagedContainers: true,
            });
            const managerGrantStillPresent =
                options.requiredPidNamespaceGrant !== 'manager' ||
                (!!result.pidNamespaceId && user._pidNamespaceManagerIds?.has(result.pidNamespaceId) === true);
            if (!canUseProblemWriteCapability(user, result as ProblemDoc, capability) || !managerGrantStillPresent) {
                if (!(await clearProblemWriteClaim(claim))) {
                    throw new Error(`problem write claim ownership lost after final authorization denial: ${claim.requestId}`);
                }
                return null;
            }
        } catch (error) {
            const remaining = await inspectProblemWriteClaim(claim.domainId, claim.pid);
            if (remaining?.requestId === claim.requestId && !(await clearProblemWriteClaim(claim))) {
                throw new Error(`problem write claim could not be cleared after final authorization failure: ${claim.requestId}`, {
                    cause: error,
                });
            }
            throw error;
        }
    }
    return claim;
}

/** Reject every field outside a narrow capability claim before mutation. */
export function assertProblemWriteClaimFieldScope(claim: ProblemWriteClaim, fields: string[], problemKind?: string): void {
    const isStructuredSaveOp =
        Boolean(problemKind && problemKind !== 'programming') &&
        ['structure-save', 'code-evaluation-complete'].includes(claim.operation);
    const allowed =
        claim.pidNamespaceGrant === 'manager' && claim.capability === 'metadata'
            ? new Set(['title', 'difficulty', 'tag', 'knowledgeMapId', 'knowledgeNodeIds', 'managedAuthoring', 'pidNamespaceReview'])
            : claim.pidNamespaceGrant === 'editAll' && ['content', 'metadata'].includes(claim.capability)
              ? PID_NAMESPACE_EDIT_ALL_FIELDS
              : claim.capability === 'metadata' && claim.narrowMetadataOnly
                ? METADATA_ONLY_FIELDS
                : claim.capability === 'metadata' && !claim.narrowMetadataOnly && isStructuredSaveOp
                  ? STRUCTURED_METADATA_AND_STATEMENT_FIELDS
                  : claim.capability === 'content' && isStructuredSaveOp
                    ? STRUCTURED_STATEMENT_FIELDS
                    : NARROW_CAPABILITY_FIELDS[claim.capability];
    if (!allowed) return;
    const denied = fields.filter((field) => !allowed.has(field) && !allowed.has(field.split('.')[0]));
    if (denied.length) {
        logger.warn(
            'Narrow problem write rejected domain=%s pid=%d actor=%d requestId=%s capability=%s fields=%o result=denied',
            claim.domainId,
            claim.pid,
            claim.actor,
            claim.requestId,
            claim.capability,
            denied,
        );
        throw new ValidationError('fields', null, localizedErrorText`${claim.capability} 协作权限不能修改字段：${denied.join(', ')}`);
    }
}

/** Commit metadata while retaining an already-acquired multi-step claim. */
export async function commitProblemWriteClaimUpdate(
    claim: ProblemWriteClaim,
    $set: Partial<ProblemDoc>,
    $unset: Record<string, unknown> = {},
    requiredCapability: ProblemWriteCapability = claim.capability,
    options: {
        expectedStructureRevision?: number;
        expectedStructureRevisionAbsent?: boolean;
        expectedTag?: string[];
        expectedData?: ProblemFileListSnapshot;
        allowHistoricalStructureLock?: boolean;
        draftPlacement?: DraftTrainingChange;
    } = {},
): Promise<ProblemDoc | null> {
    if (options.expectedStructureRevision !== undefined && options.expectedStructureRevisionAbsent) {
        throw new TypeError('expected structure revision cannot be both present and absent');
    }
    const requestedFields = [...Object.keys($set || {}), ...Object.keys($unset || {})];
    if (requestedFields.some((key) => PROBLEM_ACL_INTERNAL_FIELDS.has(key.split('.')[0]))) {
        throw new TypeError('ACL mutation fields cannot be written through a problem write claim');
    }
    if (requestedFields.some((key) => PROBLEM_SELF_CHECK_PRIVATE_FIELDS.has(key.split('.')[0]))) {
        throw new ValidationError('referenceSolution', null, localizedErrorText`标程与自检状态只能通过标程自检专用接口修改`);
    }
    if (!problemWriteCapabilityAllows(claim.capability, requiredCapability)) {
        throw new TypeError(`problem write claim capability ${claim.capability} cannot perform ${requiredCapability}`);
    }
    const deferStructuredContentFieldCheck =
        (claim.capability === 'content' || (claim.capability === 'metadata' && !claim.narrowMetadataOnly)) &&
        ['structure-save', 'code-evaluation-complete'].includes(claim.operation);
    if (!deferStructuredContentFieldCheck) {
        assertProblemWriteClaimFieldScope(claim, requestedFields);
    }
    let filter: Filter<ProblemDoc> = {
        ...claimFilter(claim),
        ...(options.expectedStructureRevision === undefined
            ? options.expectedStructureRevisionAbsent
                ? {
                      structureRevision: { $exists: false },
                      ...(options.allowHistoricalStructureLock ? {} : { structureLockedAt: { $exists: false } }),
                  }
                : {}
            : {
                  structureRevision: options.expectedStructureRevision,
                  ...(options.allowHistoricalStructureLock ? {} : { structureLockedAt: { $exists: false } }),
              }),
        ...(options.expectedTag === undefined ? {} : { tag: options.expectedTag }),
        ...(options.expectedData === undefined ? {} : problemDataSnapshotFilter(options.expectedData)),
    };
    // MongoDB rejects projections that contain both a parent path and one of
    // its children. Claim commits always read several complete coordination
    // roots below, so collapse caller fields to their top-level roots before
    // composing the projection (for example managedAuthoring.selected... ->
    // managedAuthoring).
    const requestedProjectionRoots = Object.fromEntries(requestedFields.map((field) => [field.split('.')[0], 1]));
    const current = await document.coll.findOne(filter, {
        projection: {
            ...requestedProjectionRoots,
            ...(options.draftPlacement !== undefined ? { sourceMeta: 1, archivedAt: 1 } : {}),
            domainId: 1,
            docId: 1,
            pid: 1,
            problemKind: 1,
            config: 1,
            data: 1,
            structureRevision: 1,
            authoringMode: 1,
            hidden: 1,
            schoolBank: 1,
            codeEvaluationStatus: 1,
            managedAuthoring: 1,
            pidNamespaceId: 1,
            tag: 1,
            knowledgeMapId: 1,
            knowledgeNodeIds: 1,
            aclWriteClaim: 1,
        },
    });
    if (!current) return null;
    if (deferStructuredContentFieldCheck) {
        assertProblemWriteClaimFieldScope(claim, requestedFields, current.problemKind);
    }
    const managedAuthorDraftOnly = (current as any).aclWriteClaim?.managedAuthorDraftOnly === true;
    if (
        managedAuthorDraftOnly &&
        (current.authoringMode !== 'managed' || current.hidden !== true || current.managedAuthoring?.metadataStatus !== 'draft')
    ) {
        logger.warn(
            'Managed author claim commit rejected domain=%s pid=%d actor=%d requestId=%s capability=%s hidden=%s metadataStatus=%s stage=claim-commit result=denied',
            claim.domainId,
            claim.pid,
            claim.actor,
            claim.requestId,
            claim.capability,
            current.hidden,
            current.managedAuthoring?.metadataStatus || '-',
        );
        throw new ValidationError('fields', null, localizedErrorText`普通出题人只能修改尚未发布的托管草稿`);
    }
    const set = $set as Record<string, unknown>;
    assertCodeEvaluationLifecyclePatchWithTrace(current as ProblemDoc, set, $unset, {
        actor: claim.actor,
        operation: claim.operation,
        stage: 'claim-commit',
    });
    if (publishesProblemPatch(set, $unset)) {
        assertCodeEvaluationReadyWithTrace(codeEvaluationSnapshotAfterPatch(current as ProblemDoc, set, $unset), {
            actor: claim.actor,
            stage: 'claim-publish',
        });
    }
    if (current.authoringMode === 'managed' && !['data', 'tag'].includes(claim.capability)) {
        let guard = managedProblemPatchCapability(current, $set, $unset);
        if (guard.immutableFields.length || guard.publishes || !problemWriteCapabilityAllows(claim.capability, guard.capability)) {
            logger.warn(
                'Managed claim commit rejected domain=%s pid=%d actor=%d requestId=%s claimCapability=%s requiredCapability=%s fields=%o publishes=%s result=denied',
                claim.domainId,
                claim.pid,
                claim.actor,
                claim.requestId,
                claim.capability,
                guard.capability,
                guard.requestedFields,
                guard.publishes,
            );
            throw new ValidationError('fields', null, localizedErrorText`写入字段不能绕过托管题统一服务`);
        }
        await canonicalizeManagedDraftMindmapPatch(current, $set);
        guard = managedProblemPatchCapability(current, $set, $unset);
        if (guard.immutableFields.length || guard.publishes || !problemWriteCapabilityAllows(claim.capability, guard.capability)) {
            throw new ValidationError('fields', null, localizedErrorText`知识节点物化结果超出托管题写入凭据`);
        }
        filter = { ...filter, ...managedProblemPatchStateFilter(current) };
        if (managedAuthorDraftOnly) {
            filter = {
                ...filter,
                hidden: true,
                'managedAuthoring.metadataStatus': 'draft',
                'aclWriteClaim.managedAuthorDraftOnly': true,
            } as Filter<ProblemDoc>;
        }
    }
    await canonicalizeStructuredKnowledgePatch(current, $set, $unset, claim, 'claim-commit', {
        allowMapChange: claim.operation === 'programming-tag-normalize',
    });
    // Attach the validated chapter after checking the generic patch. Arbitrary managedAuthoring edits stay forbidden.
    if (options.draftPlacement !== undefined) {
        if (claim.capability !== 'publish' || claim.pidNamespaceGrant || claim.operation !== 'metadata-edit') {
            throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
        }
        if (
            options.expectedStructureRevision === undefined ||
            current.authoringMode !== 'managed' ||
            current.problemKind !== 'programming' ||
            current.hidden !== true ||
            current.managedAuthoring?.metadataStatus !== 'draft' ||
            !current.sourceMeta ||
            current.archivedAt
        ) {
            throw new ManagedProblemMetadataConflictError(localizedErrorText`托管草稿状态已变化`);
        }
        const placement = await validateManagedTrainingPlacement(claim.domainId, current.sourceMeta.template, options.draftPlacement);
        const authoring = { ...($set.managedAuthoring ?? current.managedAuthoring) };
        if (placement) authoring.pendingTrainingPlacement = placement;
        else delete authoring.pendingTrainingPlacement;
        $set = { ...$set, managedAuthoring: authoring };
        filter = { ...filter, archivedAt: { $exists: false }, structureLockedAt: { $exists: false }, sourceMeta: current.sourceMeta };
    }
    const update: any = {};
    if (Object.keys($set || {}).length) update.$set = $set;
    if (Object.keys($unset || {}).length) update.$unset = $unset;
    if (options.expectedStructureRevision !== undefined || options.expectedStructureRevisionAbsent) update.$inc = { structureRevision: 1 };
    const commit = () => document.coll.findOneAndUpdate(filter, update, { returnDocument: 'after' });
    if (!claim.pidNamespaceId || !claim.pidNamespaceGrant) return commit();
    return withPidNamespaceBoundary(claim.domainId, claim.pidNamespaceId, async () => {
        const snapshot = await loadPidNamespaceAclForUser(claim.domainId, claim.actor);
        const stillAuthorized =
            claim.pidNamespaceGrant === 'manager'
                ? snapshot.managerNamespaceIds.has(claim.pidNamespaceId)
                : snapshot.editAllNamespaceIds.has(claim.pidNamespaceId);
        if (!stillAuthorized) {
            logger.warn(
                'PID namespace scoped claim commit rejected domain=%s namespace=%s pid=%d actor=%d grant=%s requestId=%s stage=claim-commit result=revoked',
                claim.domainId,
                claim.pidNamespaceId,
                claim.pid,
                claim.actor,
                claim.pidNamespaceGrant,
                claim.requestId,
            );
            return null;
        }
        return commit();
    });
}

/** Persist a failed write; ERROR claims never expire or auto-clear. */
export async function markProblemWriteClaimError(claim: ProblemWriteClaim, error: unknown, now = new Date()): Promise<boolean> {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const result = await document.coll.updateOne(claimFilter(claim), {
        $set: { 'aclWriteClaim.state': 'error', 'aclWriteClaim.lastError': message, 'aclWriteClaim.updatedAt': now },
    });
    return result.matchedCount === 1;
}

/** Clear only the exact successful owner; ERROR claims require explicit repair. */
export async function clearProblemWriteClaim(claim: ProblemWriteClaim): Promise<boolean> {
    try {
        const result = await document.coll.updateOne(
            {
                ...claimFilter(claim),
                // Never clear the global writer while a claim-bound ACL mutation
                // still owns a ProblemDoc lock. This closes the check/clear race
                // that would otherwise strand a fence after its parent claim was
                // removed.
                'aclMutationLocks.0': { $exists: false },
            },
            { $unset: { aclWriteClaim: '' } },
        );
        return result.matchedCount === 1;
    } catch (clearError) {
        let remaining: ProblemWriteClaim | null;
        try {
            remaining = await inspectProblemWriteClaim(claim.domainId, claim.pid);
        } catch (confirmationError) {
            logger.error(
                'Problem write claim clear response and confirmation read failed domain=%s pid=%d actor=%d capability=%s requestId=%s clearError=%o confirmationError=%o',
                claim.domainId,
                claim.pid,
                claim.actor,
                claim.capability,
                claim.requestId,
                clearError,
                confirmationError,
            );
            throw new Error(`problem write claim clear could not be confirmed: ${claim.requestId}`, {
                cause: new AggregateError([clearError, confirmationError]),
            });
        }
        const exactClaimRemains =
            remaining?.requestId === claim.requestId && remaining.actor === claim.actor && remaining.capability === claim.capability;
        if (exactClaimRemains) {
            logger.error(
                'Problem write claim clear failed and exact claim remains domain=%s pid=%d actor=%d capability=%s requestId=%s state=%s clearError=%o',
                claim.domainId,
                claim.pid,
                claim.actor,
                claim.capability,
                claim.requestId,
                remaining.state,
                clearError,
            );
            throw new Error(`problem write claim clear failed: ${claim.requestId}`, { cause: clearError });
        }
        logger.warn(
            'Problem write claim clear confirmed after lost response domain=%s pid=%d actor=%d capability=%s requestId=%s replacementRequestId=%s',
            claim.domainId,
            claim.pid,
            claim.actor,
            claim.capability,
            claim.requestId,
            remaining?.requestId,
        );
        return true;
    }
}

export async function inspectProblemWriteClaim(domainId: string, pid: number): Promise<ProblemWriteClaim | null> {
    const doc = await document.coll.findOne({ domainId, docType: document.TYPE_PROBLEM, docId: pid }, { projection: { aclWriteClaim: 1 } });
    return doc?.aclWriteClaim ? { domainId, pid, ...doc.aclWriteClaim } : null;
}

/**
 * Canonical ability for problem-owned mutation routes. A maintainer grant is
 * itself sufficient even if the recipient cannot create new problems.
 */
export function canMaintainProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc)) return false;
    if (isAclFenced(user, pdoc.docId)) return false;
    if (isProblemBankAdmin(user)) return true;
    if (pdoc.authoringMode === 'managed') return user._maintainedPids?.has(pdoc.docId) === true;
    return pdoc.owner === user._id || user._maintainedPids?.has(pdoc.docId) === true;
}

/** Active managed author; legacy problems deliberately have no author role. */
export function canAuthorProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId) || pdoc.authoringMode !== 'managed') return false;
    if (isProblemBankAdmin(user)) return true;
    return user._authoredPids?.has(pdoc.docId) === true;
}

function hasExplicitProblemCapability(user: ProblemAclUser, pid: number, capability: ProblemCapability): boolean | null {
    const caps = user._problemCapabilitiesByPid?.get(pid);
    if (!caps) return null;
    return caps.has(capability);
}

/**
 * Direct submission/testing capability.
 *
 * The ordinary domain permission remains authoritative for normal and
 * container submissions. Direct problem pages additionally honor the existing
 * per-problem testing roles: a hidden-problem verifier, a data contributor, a
 * tag contributor, an explicit `submit_verify` collaborator, or the assigned
 * author of an active hidden managed draft.
 */
export function canSubmitProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (user.hasPerm(PERM.PERM_SUBMIT_PROBLEM)) return true;
    if (pdoc.archivedAt || !hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (user._dataContributionPids?.has(pdoc.docId) === true || user._tagContributionPids?.has(pdoc.docId) === true) return true;
    const explicitSubmit = hasExplicitProblemCapability(user, pdoc.docId, 'submit_verify');
    if (explicitSubmit !== null) {
        if (!explicitSubmit) return false;
        const isPurePermitOrDraftAuthor =
            pdoc.hidden === true ||
            (user._authoredPids?.has(pdoc.docId) !== true && user._maintainedPids?.has(pdoc.docId) !== true);
        return isPurePermitOrDraftAuthor;
    }
    const hasVerifierPermit =
        user._permitPids?.has(pdoc.docId) === true && user._authoredPids?.has(pdoc.docId) !== true && user._maintainedPids?.has(pdoc.docId) !== true;
    if (pdoc.hidden === true && hasVerifierPermit) return true;
    return (
        pdoc.authoringMode === 'managed' &&
        pdoc.hidden === true &&
        pdoc.managedAuthoring?.metadataStatus === 'draft' &&
        user._authoredPids?.has(pdoc.docId) === true
    );
}

function isManagedAuthorEditableState(pdoc: ProblemDoc): boolean {
    return pdoc.managedAuthoring?.metadataStatus === 'confirmed' || (pdoc.hidden === true && pdoc.managedAuthoring?.metadataStatus === 'draft');
}

function canEditProblemContentByProblemRole(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (isProblemBankAdmin(user)) return true;
    if (pdoc.authoringMode !== 'managed' && pdoc.owner === user._id) return true;
    const explicit = hasExplicitProblemCapability(user, pdoc.docId, 'edit_statement');
    if (explicit !== null) {
        if (!explicit) return false;
        if (pdoc.authoringMode === 'managed' && !canMaintainProblem(user, pdoc)) {
            return isManagedAuthorEditableState(pdoc);
        }
        return true;
    }
    if (pdoc.authoringMode !== 'managed') return canMaintainProblem(user, pdoc);
    if (canMaintainProblem(user, pdoc)) return true;
    return isManagedAuthorEditableState(pdoc) && canAuthorProblem(user, pdoc);
}

function canEditProblemMetadataByProblemRole(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (isProblemBankAdmin(user)) return true;
    if (pdoc.authoringMode !== 'managed' && pdoc.owner === user._id) return true;
    if (user._tagContributionPids?.has(pdoc.docId) === true) return true;
    const explicit = hasExplicitProblemCapability(user, pdoc.docId, 'edit_metadata_tags');
    if (explicit !== null) {
        if (!explicit) return false;
        if (pdoc.authoringMode === 'managed' && !canMaintainProblem(user, pdoc)) {
            return isManagedAuthorEditableState(pdoc);
        }
        return true;
    }
    if (pdoc.authoringMode !== 'managed') return canMaintainProblem(user, pdoc);
    // Confirmed managed maintainers share operational metadata (difficulty)
    // capability with the author; formalTitle stays strictly PRIV_EDIT_SYSTEM.
    if (canMaintainProblem(user, pdoc)) return true;
    return isManagedAuthorEditableState(pdoc) && canAuthorProblem(user, pdoc);
}

export function canEditProblemContent(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canEditProblemContentByProblemRole(user, pdoc) || pidNamespaceCapabilityForProblem(user, pdoc, 'content') === 'editAll';
}

export function canEditProblemMetadata(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canEditProblemMetadataByProblemRole(user, pdoc) || pidNamespaceCapabilityForProblem(user, pdoc, 'metadata') !== null;
}

/** Testdata, judge configuration and other evaluation-only fields. */
function canEditProblemDataByProblemRole(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (isProblemBankAdmin(user)) return true;
    if (pdoc.authoringMode !== 'managed' && pdoc.owner === user._id) return true;
    if (user._dataContributionPids?.has(pdoc.docId) === true) return true;
    const explicit = hasExplicitProblemCapability(user, pdoc.docId, 'edit_data');
    if (explicit !== null) return explicit;
    return canMaintainProblem(user, pdoc) || canAuthorProblem(user, pdoc);
}

export function canEditProblemData(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canEditProblemDataByProblemRole(user, pdoc) || pidNamespaceCapabilityForProblem(user, pdoc, 'data') === 'editAll';
}

function isPidNamespaceManagerForProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    return pidNamespaceCapabilityForProblem(user, pdoc, 'publish') === 'manager';
}

/**
 * Read-only access to testdata files, judge config, and self-check view/run.
 * Explicitly granted by `view_data` (including default `verifier` permits),
 * `edit_data`, data contributions, and namespace `manager`. Never implies
 * write access to testdata, config.yaml, or referenceSolution.
 */
export function canViewProblemData(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (isProblemBankAdmin(user)) return true;
    if (canEditProblemData(user, pdoc)) return true;
    if (isPidNamespaceManagerForProblem(user, pdoc)) return true;
    if (pdoc.authoringMode !== 'managed' && pdoc.owner === user._id) return true;
    if (user._dataContributionPids?.has(pdoc.docId) === true) return true;
    const explicit = hasExplicitProblemCapability(user, pdoc.docId, 'view_data');
    if (explicit !== null) return explicit;
    return user._permitPids?.has(pdoc.docId) === true;
}

/**
 * Self-check visibility: allowed for `view_data` (including `verifier`), `edit_data`,
 * `edit_reference`, and namespace `manager`. Pure statement `viewer`, `statement_editor`,
 * `tag_contributor`, and students remain strictly denied.
 */
export function canViewProblemSelfCheck(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    return (
        canViewProblemData(user, pdoc) ||
        canEditProblemData(user, pdoc) ||
        canEditProblemReferenceSolution(user, pdoc) ||
        isPidNamespaceManagerForProblem(user, pdoc)
    );
}

/**
 * Reference solution write access: strictly programming problems (non-referenced)
 * with explicit `edit_reference` capability (or owner/maintainer/author/data-contributor/editAll/admin).
 * Strictly excludes `view_data`-only (`verifier`), namespace `manager`, and `edit_data`-only grants.
 */
function canEditProblemReferenceSolutionByProblemRole(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (pdoc.reference) return false;
    if (pdoc.problemKind !== undefined && pdoc.problemKind !== 'programming') return false;
    if (isProblemBankAdmin(user)) return true;
    if (pdoc.authoringMode !== 'managed' && pdoc.owner === user._id) return true;
    if (user._dataContributionPids?.has(pdoc.docId) === true) return true;
    const explicit = hasExplicitProblemCapability(user, pdoc.docId, 'edit_reference');
    if (explicit !== null) return explicit;
    return canMaintainProblem(user, pdoc) || canAuthorProblem(user, pdoc);
}

export function canEditProblemReferenceSolution(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (pdoc.reference) return false;
    if (pdoc.problemKind !== undefined && pdoc.problemKind !== 'programming') return false;
    return canEditProblemReferenceSolutionByProblemRole(user, pdoc) || pidNamespaceCapabilityForProblem(user, pdoc, 'data') === 'editAll';
}

/**
 * Self-check execution access: `view_data`, `edit_data`, `edit_reference`, and namespace `manager`.
 */
export function canRunProblemSelfCheck(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canViewProblemSelfCheck(user, pdoc);
}

/** Mindmap selection plus its canonical materialized tags, and nothing else. */
function canEditProblemTagsByProblemRole(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canEditProblemMetadataByProblemRole(user, pdoc);
}

export function canEditProblemTags(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canEditProblemTagsByProblemRole(user, pdoc) || pidNamespaceCapabilityForProblem(user, pdoc, 'tag') !== null;
}

export function canManageProblemCollaborators(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (isProblemBankAdmin(user)) return true;
    if (pdoc.authoringMode !== 'managed' && pdoc.owner === user._id) return true;
    const explicit = hasExplicitProblemCapability(user, pdoc.docId, 'manage_collaborators');
    if (explicit !== null) return explicit;
    if (pdoc.authoringMode !== 'managed') return canMaintainProblem(user, pdoc);
    return canMaintainProblem(user, pdoc) || canAuthorProblem(user, pdoc);
}

export function canManageProblemContributions(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canManageProblemCollaborators(user, pdoc);
}

export function canOpenProblemWorkspace(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return (
        canEditProblemContent(user, pdoc) ||
        canEditProblemData(user, pdoc) ||
        canViewProblemData(user, pdoc) ||
        canEditProblemReferenceSolution(user, pdoc) ||
        canEditProblemTags(user, pdoc) ||
        canEditProblemMetadata(user, pdoc) ||
        canManageProblemCollaborators(user, pdoc) ||
        canManageProblemContributions(user, pdoc)
    );
}

export function canManageProblemMaintainers(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (!hasLoadedAclForProblem(user, pdoc) || isAclFenced(user, pdoc.docId)) return false;
    if (pdoc.authoringMode !== 'managed') return canMaintainProblem(user, pdoc);
    return isProblemBankAdmin(user);
}

function canPublishProblemByProblemRole(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (pdoc.authoringMode !== 'managed') return canMaintainProblem(user, pdoc);
    return hasLoadedAclForProblem(user, pdoc) && !isAclFenced(user, pdoc.docId) && isProblemBankAdmin(user);
}

export function canPublishProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return canPublishProblemByProblemRole(user, pdoc) || pidNamespaceCapabilityForProblem(user, pdoc, 'publish') === 'manager';
}

/**
 * Directly correcting a reviewed managed problem's formal title follows the
 * problem-role publish authority (the site problem-bank administrator), so it
 * can never exceed it. PID namespace managers still set the formal title only
 * while publishing a hidden problem from review.
 */
export function canEditManagedFormalTitle(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return pdoc.authoringMode === 'managed' && pdoc.managedAuthoring?.metadataStatus === 'confirmed' && canPublishProblemByProblemRole(user, pdoc);
}

export function canArchiveProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return pdoc.authoringMode === 'managed' ? canPublishProblemByProblemRole(user, pdoc) : canMaintainProblem(user, pdoc);
}

export function canDeleteProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return pdoc.authoringMode === 'managed' ? canPublishProblemByProblemRole(user, pdoc) : canMaintainProblem(user, pdoc);
}

export function canCloneProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (pdoc.problemKind === undefined || pdoc.problemKind === 'programming') return false;
    return pdoc.authoringMode === 'managed' ? canPublishProblemByProblemRole(user, pdoc) : canMaintainProblem(user, pdoc);
}

export function canUseProblemWriteCapability(user: ProblemAclUser, pdoc: ProblemDoc, capability: ProblemWriteCapability): boolean {
    if (capability === 'content') return canEditProblemContent(user, pdoc);
    if (capability === 'metadata') return canEditProblemMetadata(user, pdoc);
    if (capability === 'collaborators') return canManageProblemCollaborators(user, pdoc);
    if (capability === 'contributions') return canManageProblemContributions(user, pdoc);
    if (capability === 'data') return canEditProblemData(user, pdoc);
    if (capability === 'tag') return canEditProblemTags(user, pdoc);
    if (capability === 'reference') return canEditProblemReferenceSolution(user, pdoc);
    if (capability === 'publish') return canPublishProblem(user, pdoc);
    if (capability === 'formal-title') return canEditManagedFormalTitle(user, pdoc);
    if (capability === 'archive') return canArchiveProblem(user, pdoc);
    if (capability === 'hard-delete') return canDeleteProblem(user, pdoc);
    if (capability === 'clone') return canCloneProblem(user, pdoc);
    return canMaintainProblem(user, pdoc);
}

function canUseProblemWriteCapabilityByProblemRole(user: ProblemAclUser, pdoc: ProblemDoc, capability: ProblemWriteCapability): boolean {
    if (capability === 'content') return canEditProblemContentByProblemRole(user, pdoc);
    if (capability === 'metadata') return canEditProblemMetadataByProblemRole(user, pdoc);
    if (capability === 'collaborators') return canManageProblemCollaborators(user, pdoc);
    if (capability === 'contributions') return canManageProblemContributions(user, pdoc);
    if (capability === 'data') return canEditProblemDataByProblemRole(user, pdoc);
    if (capability === 'tag') return canEditProblemTagsByProblemRole(user, pdoc);
    if (capability === 'reference') return canEditProblemReferenceSolutionByProblemRole(user, pdoc);
    if (capability === 'publish') return canPublishProblemByProblemRole(user, pdoc);
    if (capability === 'formal-title') return canEditManagedFormalTitle(user, pdoc);
    if (capability === 'archive') {
        return pdoc.authoringMode === 'managed' ? canPublishProblemByProblemRole(user, pdoc) : canMaintainProblem(user, pdoc);
    }
    if (capability === 'hard-delete') {
        return pdoc.authoringMode === 'managed' ? canPublishProblemByProblemRole(user, pdoc) : canMaintainProblem(user, pdoc);
    }
    if (capability === 'clone') {
        if (pdoc.problemKind === undefined || pdoc.problemKind === 'programming') return false;
        return pdoc.authoringMode === 'managed' ? canPublishProblemByProblemRole(user, pdoc) : canMaintainProblem(user, pdoc);
    }
    return canMaintainProblem(user, pdoc);
}

/**
 * Capabilities are bound into the durable claim and checked again at the
 * final mutation. Implied edges from `content` or `metadata` into `data`/`tag`
 * are deliberately absent so atomic capabilities cannot silently escalate.
 */
export function problemWriteCapabilityAllows(granted: ProblemWriteCapability, required: ProblemWriteCapability): boolean {
    if (granted === required) return true;
    if (granted === 'maintain') {
        return ['content', 'metadata', 'collaborators', 'contributions', 'data', 'tag', 'reference'].includes(required);
    }
    if (granted === 'publish') return ['content', 'metadata', 'data', 'tag', 'reference'].includes(required);
    if (granted === 'formal-title') return ['content', 'metadata', 'data', 'tag'].includes(required);
    return false;
}

const TESTDATA_CLAIM_OPERATIONS: Record<ProblemTestdataMutation, ReadonlySet<string>> = {
    upload: new Set(['files-upload', 'generate-testdata-callback', 'crawler-testdata-replace']),
    rename: new Set(['files-rename']),
    delete: new Set(['files-delete', 'crawler-testdata-replace']),
};

/** Keep physical testdata writers bound to their explicit server operation. */
export function problemWriteClaimAllowsTestdataMutation(claim: ProblemWriteClaim, mutation: ProblemTestdataMutation): boolean {
    return (
        claim.state === 'active' && problemWriteCapabilityAllows(claim.capability, 'data') && TESTDATA_CLAIM_OPERATIONS[mutation].has(claim.operation)
    );
}

const FINE_GRAINED_WRITE_CAPABILITIES = new Set<ProblemWriteCapability>([
    'content',
    'metadata',
    'data',
    'tag',
    'reference',
    'collaborators',
    'contributions',
]);

function applyCapabilityIdentityFilter(
    filter: Record<string, unknown>,
    user: ProblemAclUser,
    pdoc: ProblemDoc,
    capability: ProblemWriteCapability,
): void {
    const scopedGrant =
        !canUseProblemWriteCapabilityByProblemRole(user, pdoc, capability) && pidNamespaceCapabilityForProblem(user, pdoc, capability);
    if (scopedGrant === 'manager' || scopedGrant === 'editAll') {
        filter.pidNamespaceId = pdoc.pidNamespaceId;
        return;
    }
    if (
        ['data', 'reference'].includes(capability) &&
        !canMaintainProblem(user, pdoc) &&
        (canAuthorProblem(user, pdoc) ||
            user._dataContributionPids?.has(pdoc.docId) === true ||
            user._problemCapabilitiesByPid?.has(pdoc.docId) === true)
    ) {
        return;
    }
    if (['tag', 'metadata'].includes(capability) && user._tagContributionPids?.has(pdoc.docId) && !canMaintainProblem(user, pdoc)) {
        if (isManagedAuthorDraftOnly(user, pdoc, capability)) {
            filter.hidden = true;
            filter['managedAuthoring.metadataStatus'] = 'draft';
        }
        return;
    }
    if (
        FINE_GRAINED_WRITE_CAPABILITIES.has(capability) &&
        !canMaintainProblem(user, pdoc) &&
        user._problemCapabilitiesByPid?.has(pdoc.docId) === true
    ) {
        if (isManagedAuthorDraftOnly(user, pdoc, capability)) {
            filter.hidden = true;
            filter['managedAuthoring.metadataStatus'] = 'draft';
        }
        return;
    }
    if (
        ['collaborators', 'contributions'].includes(capability) &&
        pdoc.authoringMode === 'managed' &&
        canAuthorProblem(user, pdoc) &&
        !canMaintainProblem(user, pdoc)
    ) {
        return;
    }
    if (pdoc.authoringMode !== 'managed') {
        filter.$or = [{ owner: user._id }, { maintainer: user._id }];
        return;
    }
    if (isManagedAuthorOnly(user, pdoc, capability)) {
        if (isManagedAuthorDraftOnly(user, pdoc, capability)) {
            filter.hidden = true;
            filter['managedAuthoring.metadataStatus'] = 'draft';
        }
        return;
    }
    filter.maintainer = user._id;
}

function isManagedAuthorOnly(user: ProblemAclUser, pdoc: ProblemDoc, capability: ProblemWriteCapability): boolean {
    return (
        ['content', 'metadata', 'tag'].includes(capability) &&
        pdoc.authoringMode === 'managed' &&
        !canMaintainProblem(user, pdoc) &&
        (canAuthorProblem(user, pdoc) || user._problemCapabilitiesByPid?.has(pdoc.docId) === true)
    );
}

function isManagedAuthorDraftOnly(user: ProblemAclUser, pdoc: ProblemDoc, capability: ProblemWriteCapability): boolean {
    return isManagedAuthorOnly(user, pdoc, capability) && pdoc.hidden === true && pdoc.managedAuthoring?.metadataStatus === 'draft';
}

/**
 * Direct reads prove a hidden problem is in the school bank, then drop that
 * field so the response shape stays unchanged. Discussion calls canViewBy on
 * the stripped copy in the same request. enterWith only sticks to the caller
 * when it runs before this read's first await, so the scope is opened then
 * and the doc id is added after the proof. The set is not stored on User:
 * handler users are reused across requests.
 */
const schoolBankDirectViews = new AsyncLocalStorage<Set<string>>();

function schoolBankViewKey(domainId: string, docId: number): string {
    return `${domainId}\0${docId}`;
}

export function openProblemSchoolBankViewScope(): Set<string> {
    const current = schoolBankDirectViews.getStore();
    if (current) return current;
    const created = new Set<string>();
    schoolBankDirectViews.enterWith(created);
    return created;
}

export function grantProblemSchoolBankView(scope: Set<string>, domainId: string, pdoc: Pick<ProblemDoc, 'docId' | 'schoolBank'>): void {
    if (!isProblemInSchoolBank(pdoc)) return;
    if (typeof domainId !== 'string' || !domainId || !Number.isSafeInteger(pdoc.docId)) return;
    scope.add(schoolBankViewKey(domainId, pdoc.docId));
}

function hasProblemSchoolBankView(domainId: unknown, docId: unknown): boolean {
    if (typeof domainId !== 'string' || !domainId || typeof docId !== 'number' || !Number.isSafeInteger(docId)) return false;
    return schoolBankDirectViews.getStore()?.has(schoolBankViewKey(domainId, docId)) === true;
}

/** Same-request view of a copy whose schoolBank field was removed after a direct read. */
export function canViewStrippedSchoolBankProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    if (Object.hasOwn(pdoc, 'schoolBank')) return false;
    if (pdoc.hidden !== true) return false;
    if (!hasProblemSchoolBankView(pdoc.domainId, pdoc.docId)) return false;
    if (!hasLoadedAclForProblem(user, pdoc)) return false;
    if (isAclFenced(user, pdoc.docId)) return false;
    if (!canBrowseProblemBank(user)) return false;
    if (!user.hasPerm(PERM.PERM_CREATE_PROBLEM)) return false;
    if (!user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK)) return false;
    if (!user.hasPerm(PERM.PERM_VIEW_PROBLEM)) return false;
    return true;
}

const managedContainerDirectViews = new AsyncLocalStorage<Set<string>>();

function managedContainerViewKey(domainId: string, uid: number, docId: number): string {
    return `${domainId}\0${uid}\0${docId}`;
}

function openManagedContainerDirectViewScope(): Set<string> {
    const current = managedContainerDirectViews.getStore();
    if (current) return current;
    const created = new Set<string>();
    managedContainerDirectViews.enterWith(created);
    return created;
}

function hasManagedContainerDirectView(domainId: unknown, uid: unknown, docId: unknown): boolean {
    if (typeof domainId !== 'string' || !domainId || typeof uid !== 'number' || !Number.isSafeInteger(uid)) return false;
    if (typeof docId !== 'number' || !Number.isSafeInteger(docId)) return false;
    return managedContainerDirectViews.getStore()?.has(managedContainerViewKey(domainId, uid, docId)) === true;
}

function evaluateCanViewProblem(
    user: ProblemAclUser,
    pdoc: ProblemDoc,
    options: {
        allowManagedContainerGrant: boolean;
        localManagedContainerPids?: ReadonlySet<number>;
    },
): boolean {
    if (!hasLoadedAclForProblem(user, pdoc)) return false;
    if (!user.hasPerm(PERM.PERM_VIEW_PROBLEM) && !isProblemBankAdmin(user)) return false;
    if (isAclFenced(user, pdoc.docId)) return false;
    if (!pdoc.hidden) return true;
    if (isProblemBankAdmin(user)) return true;
    if (
        pidNamespaceCapabilityForProblem(user, pdoc, 'content') === 'editAll' ||
        pidNamespaceCapabilityForProblem(user, pdoc, 'publish') === 'manager'
    ) {
        return true;
    }
    // Same people who can select a shared hidden problem can open it. A creator
    // without the explicit bank permission keeps the previous denial.
    if (
        pdoc.hidden &&
        canBrowseProblemBank(user) &&
        user.hasPerm(PERM.PERM_CREATE_PROBLEM) &&
        user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) &&
        isProblemInSchoolBank(pdoc)
    ) {
        return true;
    }
    const hasDirectHiddenGrant =
        user._permitPids?.has(pdoc.docId) === true ||
        user._dataContributionPids?.has(pdoc.docId) === true ||
        user._tagContributionPids?.has(pdoc.docId) === true;
    const hasManagedContainerGrant = options.allowManagedContainerGrant
        ? (user._managedContainerPidsLoaded !== false && user._managedContainerPids?.has(pdoc.docId) === true) ||
          hasManagedContainerDirectView(pdoc.domainId, user._id, pdoc.docId)
        : options.localManagedContainerPids?.has(pdoc.docId) === true;
    if (pdoc.authoringMode === 'managed') {
        return hasDirectHiddenGrant || hasManagedContainerGrant;
    }
    if (pdoc.owner === user._id) return true;
    const hasShareGrant = user._shareGrantPids?.has(pdoc.docId) === true;
    return hasDirectHiddenGrant || hasManagedContainerGrant || hasShareGrant;
}

function needsLocalManagedContainerCheck(
    user: ProblemAclUser,
    pdoc: ProblemDoc,
    localManagedContainerPids: ReadonlySet<number>,
): boolean {
    return (
        pdoc.hidden === true &&
        !localManagedContainerPids.has(pdoc.docId) &&
        !isProblemBankAdmin(user) &&
        hasLoadedAclForProblem(user, pdoc) &&
        user.hasPerm(PERM.PERM_VIEW_PROBLEM) &&
        !isAclFenced(user, pdoc.docId) &&
        !evaluateCanViewProblem(user, pdoc, { allowManagedContainerGrant: false, localManagedContainerPids })
    );
}

async function authorizeProblemForStableRead(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    pdoc: ProblemDoc,
    localManagedContainerPids: Set<number>,
): Promise<boolean> {
    if (evaluateCanViewProblem(user, pdoc, { allowManagedContainerGrant: false, localManagedContainerPids })) return true;
    if (!needsLocalManagedContainerCheck(user, pdoc, localManagedContainerPids)) return false;
    try {
        const granted = await hasManagedContainerPid(user, authoritativeDomainId, pdoc.docId);
        if (!granted) {
            if (user._problemAclDomainId === authoritativeDomainId) {
                user._managedContainerPids?.delete(pdoc.docId);
            }
            return false;
        }
        localManagedContainerPids.add(pdoc.docId);
        return evaluateCanViewProblem(user, pdoc, { allowManagedContainerGrant: false, localManagedContainerPids });
    } catch (error) {
        denyProblemAcl(user);
        logger.error('Problem ACL reload failed domain=%s uid=%d error=%o', authoritativeDomainId, user._id, error);
        throw selectionDenied(error);
    }
}

async function loadLocalManagedContainersForBatch(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    hiddenCandidates: ProblemDoc[],
    localManagedContainerPids: Set<number>,
): Promise<void> {
    if (!hiddenCandidates.length) return;
    if (hiddenCandidates.length === 1) {
        await authorizeProblemForStableRead(authoritativeDomainId, user, hiddenCandidates[0], localManagedContainerPids);
        return;
    }
    try {
        const loaded = await loadManagedContainerPids(user, authoritativeDomainId);
        for (const pid of loaded) localManagedContainerPids.add(pid);
        if (user._problemAclDomainId === authoritativeDomainId) {
            user._managedContainerPids = new Set(loaded);
            user._managedContainerPidsLoaded = true;
        }
    } catch (error) {
        denyProblemAcl(user);
        logger.error('Problem ACL reload failed domain=%s uid=%d error=%o', authoritativeDomainId, user._id, error);
        throw selectionDenied(error);
    }
}

/** Canonical direct-problem view check used by ProblemModel.canViewBy. */
export function canViewProblem(user: ProblemAclUser, pdoc: ProblemDoc): boolean {
    return evaluateCanViewProblem(user, pdoc, { allowManagedContainerGrant: true });
}

/**
 * Read one directly-authorized problem at a stable ACL revision.
 *
 * `read()` performs the initial identity lookup. `read(filter)` must perform
 * the final Mongo read with the supplied revision/lock predicate. An ACL
 * mutation that overlaps the ACL refresh either appears in the refreshed
 * snapshot or invalidates that final predicate. One retry handles a mutation
 * that completed cleanly between the two reads without weakening fail-closed
 * behavior.
 */
export async function readStableViewableProblem(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    read: StableProblemRead,
    attempts = 2,
): Promise<ProblemDoc | null> {
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 2) {
        throw new TypeError('stable problem reads support one or two attempts');
    }
    const managedContainerViews = openManagedContainerDirectViewScope();
    for (let attempt = 0; attempt < attempts; attempt++) {
        const initial = await read();
        if (!initial || initial.domainId !== authoritativeDomainId) return null;

        await refreshProblemAcl(user, authoritativeDomainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        const localManagedContainerPids = new Set<number>();
        if (!(await authorizeProblemForStableRead(authoritativeDomainId, user, initial, localManagedContainerPids))) return null;

        // This conditional read is the authorization linearization point.

        const stable = await read(problemAclRevisionFilter(authoritativeDomainId, user, initial));
        if (!stable) continue;
        if (!(await authorizeProblemForStableRead(authoritativeDomainId, user, stable, localManagedContainerPids))) return null;
        if (stable.hidden === true && localManagedContainerPids.has(stable.docId)) {
            managedContainerViews.add(managedContainerViewKey(authoritativeDomainId, user._id, stable.docId));
        }
        return stripProblemAclInternalFields(stable);
    }
    return null;
}

/**
 * Batch form of `readStableViewableProblem` for containers that reference
 * hundreds of problems. One ACL snapshot and two Mongo reads replace the
 * previous three reads per problem while preserving the same revision/lock
 * linearization point. Only documents invalidated by a concurrent ACL change
 * are retried once.
 */
export async function readStableViewableProblems(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    pids: number[],
    read: StableProblemBatchRead,
    attempts = 2,
): Promise<ProblemDoc[]> {
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 2) {
        throw new TypeError('stable problem reads support one or two attempts');
    }
    const requested = Array.from(new Set(pids));
    if (!requested.every((pid) => Number.isSafeInteger(pid) && pid > 0)) throw new TypeError('problem ids must be positive integers');

    const managedContainerViews = openManagedContainerDirectViewScope();
    const pending = new Set(requested);
    const visible = new Map<number, ProblemDoc>();
    for (let attempt = 0; attempt < attempts && pending.size; attempt++) {
        const wanted = Array.from(pending);
        const initialDocs = await read({ docId: { $in: wanted } });
        const initialById = new Map(initialDocs.map((pdoc) => [pdoc.docId, pdoc]));
        // A missing or cross-domain identity is final, just like the singular
        // helper's initial read; only a failed revision-guarded final read is
        // eligible for the bounded retry.
        for (const pid of wanted) {
            const pdoc = initialById.get(pid);
            if (!pdoc || pdoc.domainId !== authoritativeDomainId) pending.delete(pid);
        }
        if (!initialById.size) continue;

        await refreshProblemAcl(user, authoritativeDomainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        const localManagedContainerPids = new Set<number>();
        const pendingInitialDocs = initialDocs.filter((pdoc) => pending.has(pdoc.docId));
        const hiddenCandidates = pendingInitialDocs.filter((pdoc) => needsLocalManagedContainerCheck(user, pdoc, localManagedContainerPids));
        await loadLocalManagedContainersForBatch(authoritativeDomainId, user, hiddenCandidates, localManagedContainerPids);

        const authorized: ProblemDoc[] = [];
        const idsByRevision = new Map<number, number[]>();
        for (const pdoc of pendingInitialDocs) {
            if (!evaluateCanViewProblem(user, pdoc, { allowManagedContainerGrant: false, localManagedContainerPids })) {
                pending.delete(pdoc.docId);
                continue;
            }
            authorized.push(pdoc);
            const revision = problemAclRevision(pdoc);
            const ids = idsByRevision.get(revision);
            if (ids) ids.push(pdoc.docId);
            else idsByRevision.set(revision, [pdoc.docId]);
        }
        if (!authorized.length) continue;

        // Keep each ID paired with the revision seen on its first read.
        const stableDocs = await read({
            $or: Array.from(idsByRevision, ([revision, ids]) => guardedProblemIds(authoritativeDomainId, user, { $in: ids }, revision)),
        });
        const stableById = new Map(stableDocs.map((pdoc) => [pdoc.docId, pdoc]));
        const hiddenStableCandidates: ProblemDoc[] = [];
        for (const initial of authorized) {
            const stable = stableById.get(initial.docId);
            if (!stable) continue;
            if (needsLocalManagedContainerCheck(user, stable, localManagedContainerPids)) hiddenStableCandidates.push(stable);
        }
        await loadLocalManagedContainersForBatch(authoritativeDomainId, user, hiddenStableCandidates, localManagedContainerPids);
        for (const initial of authorized) {
            const stable = stableById.get(initial.docId);
            if (!stable) continue;
            pending.delete(initial.docId);
            if (evaluateCanViewProblem(user, stable, { allowManagedContainerGrant: false, localManagedContainerPids })) {
                if (stable.hidden === true && localManagedContainerPids.has(stable.docId)) {
                    managedContainerViews.add(managedContainerViewKey(authoritativeDomainId, user._id, stable.docId));
                }
                visible.set(stable.docId, stripProblemAclInternalFields(stable));
            }
        }
    }
    return requested.map((pid) => visible.get(pid)).filter((pdoc): pdoc is ProblemDoc => !!pdoc);
}

/**
 * Current caller-context read face.
 *
 * `direct-stable` is `readStableViewableProblem(s)`. `container` is the
 * existing `ProblemModel.get` / `getList(..., true)` path after that
 * handler's membership gate. These faces are the replacement rules already
 * used by handlers, not a new ACL.
 */
export type ProblemViewReadFace = 'direct-stable' | 'container';

export type ProblemViewContext =
    | { kind: 'direct' }
    | { kind: 'referenced-card' }
    | { kind: 'homework-membership' }
    | { kind: 'contest-membership'; tdoc: Tdoc; tsdoc?: { attend?: number } | null }
    | {
          kind: 'record-detail';
          contextualProblemAccess: boolean;
          /** Participation and record visibility were checked against the record's own set. */
          authorizedSetRecord?: boolean;
          virtualAttemptId?: unknown;
          tdoc?: unknown;
          teamRecordAccess: boolean;
          tsdoc?: { attend?: unknown } | null;
      }
    | {
          kind: 'record-detail-connection';
          contextualProblemAccess: boolean;
          authorizedSetRecord?: boolean;
          virtualAttemptId?: unknown;
          contest?: unknown;
          teamRecordAccess: boolean;
          recordUid: number;
      };

export interface ProblemViewReadAdapters {
    readDirectStable: StableProblemRead;
    /** Current `ProblemModel.get` container face (no hidden filter). */
    readContainer: () => Promise<ProblemDoc | null>;
}

export interface ProblemViewBatchReadAdapters {
    readDirectStable: StableProblemBatchRead;
    /** Current `ProblemModel.getList(..., true)` container face. */
    readContainer: (pids: number[]) => Promise<ProblemDoc[]>;
}

/** `User.own(doc)` with one argument, as ContestProblemListHandler calls it. */
function userOwnsContainerDoc(user: ProblemAclUser, doc: { owner: number; maintainer?: number[] }): boolean {
    return doc.owner === user._id || (doc.maintainer || []).includes(user._id);
}

/**
 * Copied from ContestProblemListHandler: choose container `getList(..., true)`
 * vs `getListViewableAuthorized`.
 */
export function canViewAllContestProblems(user: ProblemAclUser, tdoc: Tdoc, tsdoc?: { attend?: number } | null): boolean {
    const canManageContest = userOwnsContainerDoc(user, tdoc) || user.hasPerm(PERM.PERM_EDIT_CONTEST) || user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    return contestMembershipUsesContainerFace(tdoc, tsdoc, canManageContest);
}

/** Copied from RecordDetailHandler.requiresDirectProblemAccess. */
export function recordDetailRequiresDirectProblemAccess(facts: {
    contextualProblemAccess: boolean;
    authorizedSetRecord?: boolean;
    virtualAttemptId?: unknown;
    tdoc?: unknown;
    teamRecordAccess: boolean;
    tsdoc?: { attend?: unknown } | null;
}): boolean {
    return !facts.authorizedSetRecord && !facts.contextualProblemAccess && !facts.virtualAttemptId
        && (!facts.tdoc || (!facts.teamRecordAccess && !facts.tsdoc?.attend));
}

/** Copied from RecordDetailConnectionHandler.requiresDirectProblemAccess. */
export function recordDetailConnectionRequiresDirectProblemAccess(
    user: ProblemAclUser,
    facts: {
        contextualProblemAccess: boolean;
        authorizedSetRecord?: boolean;
        virtualAttemptId?: unknown;
        contest?: unknown;
        teamRecordAccess: boolean;
        recordUid: number;
    },
): boolean {
    return !facts.authorizedSetRecord && !facts.contextualProblemAccess && !facts.virtualAttemptId
        && (!facts.contest || (!facts.teamRecordAccess && user._id !== facts.recordUid));
}

/** Select the current handler replacement rule for this view context. */
export function problemViewReadFace(user: ProblemAclUser, context: ProblemViewContext): ProblemViewReadFace {
    switch (context.kind) {
        case 'direct':
        case 'referenced-card':
            return 'direct-stable';
        case 'homework-membership':
            return 'container';
        case 'contest-membership':
            return canViewAllContestProblems(user, context.tdoc, context.tsdoc) ? 'container' : 'direct-stable';
        case 'record-detail':
            return recordDetailRequiresDirectProblemAccess(context) ? 'direct-stable' : 'container';
        case 'record-detail-connection':
            return recordDetailConnectionRequiresDirectProblemAccess(user, context) ? 'direct-stable' : 'container';
        default: {
            const unexpected: never = context;
            throw new TypeError(`unknown problem view context: ${(unexpected as { kind: string }).kind}`);
        }
    }
}

/**
 * Read one problem using the replacement rule for `context`.
 *
 * Direct-stable goes through `readStableViewableProblem`. Container calls the
 * injected `ProblemModel.get`-equivalent and does not apply `canViewProblem`.
 */
export async function readContextViewableProblem(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    context: ProblemViewContext,
    adapters: ProblemViewReadAdapters,
): Promise<ProblemDoc | null> {
    if (problemViewReadFace(user, context) === 'container') return adapters.readContainer();
    return readStableViewableProblem(authoritativeDomainId, user, adapters.readDirectStable);
}

/**
 * Batch form of `readContextViewableProblem`.
 *
 * Direct-stable goes through `readStableViewableProblems`. Container calls the
 * injected `ProblemModel.getList(..., true)`-equivalent.
 */
export async function readContextViewableProblems(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    pids: number[],
    context: ProblemViewContext,
    adapters: ProblemViewBatchReadAdapters,
): Promise<ProblemDoc[]> {
    if (problemViewReadFace(user, context) === 'container') return adapters.readContainer(pids);
    return readStableViewableProblems(authoritativeDomainId, user, pids, adapters.readDirectStable);
}

/**
 * Read one maintainer-only problem payload at a stable ACL revision.
 *
 * Unlike a container-authorized statement read, raw config and testdata
 * metadata require current owner/maintainer authority. The final Mongo read
 * therefore binds the freshly loaded canonical role to both the ProblemDoc
 * ACL revision and its compatibility mirror; a completed downgrade can
 * invalidate either side but can never reuse the request's old preload.
 */
export async function readStableMaintainableProblem(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    read: StableProblemRead,
    attempts = 2,
): Promise<ProblemDoc | null> {
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 2) {
        throw new TypeError('stable problem reads support one or two attempts');
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
        const initial = await read();
        if (!initial || initial.domainId !== authoritativeDomainId) return null;

        await refreshProblemAcl(user, authoritativeDomainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        if (!canMaintainProblem(user, initial)) return null;

        const filter: any = problemAclRevisionFilter(authoritativeDomainId, user, initial);
        if (!isProblemBankAdmin(user)) {
            filter.$or = [{ owner: user._id }, { maintainer: user._id }];
        }

        const stable = await read(filter);
        if (!stable) continue;
        if (!canMaintainProblem(user, stable)) return null;
        return stripProblemAclInternalFields(stable);
    }
    return null;
}

/** Stable sensitive read for one exact problem workspace capability. */
export async function readStableProblemWithCapability(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    read: StableProblemRead,
    capability: ProblemWriteCapability,
    attempts = 2,
): Promise<ProblemDoc | null> {
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 2) {
        throw new TypeError('stable problem reads support one or two attempts');
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
        const initial = await read();
        if (!initial || initial.domainId !== authoritativeDomainId) return null;

        await refreshProblemAcl(user, authoritativeDomainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        if (!canUseProblemWriteCapability(user, initial, capability)) return null;

        const filter: any = problemAclRevisionFilter(authoritativeDomainId, user, initial);
        if (!isProblemBankAdmin(user)) applyCapabilityIdentityFilter(filter, user, initial, capability);

        const stable = await read(filter);
        if (!stable) continue;
        if (!canUseProblemWriteCapability(user, stable, capability)) return null;
        return stripProblemAclInternalFields(stable);
    }
    return null;
}

/** Stable sensitive read for managed authors plus legacy owner/maintainer. */
export async function readStableEditableProblem(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    read: StableProblemRead,
    attempts = 2,
): Promise<ProblemDoc | null> {
    return readStableProblemWithCapability(authoritativeDomainId, user, read, 'content', attempts);
}

/** Stable sensitive read for read-only testdata & judge-config viewing (`view_data`). */
export async function readStableViewDataProblem(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    read: StableProblemRead,
    attempts = 2,
): Promise<ProblemDoc | null> {
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 2) {
        throw new TypeError('stable problem reads support one or two attempts');
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
        const initial = await read();
        if (!initial || initial.domainId !== authoritativeDomainId) return null;

        await refreshProblemAcl(user, authoritativeDomainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        if (!canViewProblemData(user, initial)) return null;

        const filter: any = problemAclRevisionFilter(authoritativeDomainId, user, initial);
        if (!isProblemBankAdmin(user)) {
            if (canEditProblemData(user, initial)) {
                applyCapabilityIdentityFilter(filter, user, initial, 'data');
            } else if (isPidNamespaceManagerForProblem(user, initial)) {
                applyCapabilityIdentityFilter(filter, user, initial, 'publish');
            }
        }

        const stable = await read(filter);
        if (!stable) continue;
        if (!canViewProblemData(user, stable)) return null;
        return stripProblemAclInternalFields(stable);
    }
    return null;
}

/** Stable sensitive read for self-check routes (`view_data`, `edit_data`, `edit_reference`, or namespace `manager`). */
export async function readStableSelfCheckProblem(
    authoritativeDomainId: string,
    user: ProblemAclUser,
    read: StableProblemRead,
    attempts = 2,
): Promise<ProblemDoc | null> {
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 2) {
        throw new TypeError('stable problem reads support one or two attempts');
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
        const initial = await read();
        if (!initial || initial.domainId !== authoritativeDomainId) return null;

        await refreshProblemAcl(user, authoritativeDomainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        if (!canViewProblemSelfCheck(user, initial)) return null;

        const filter: any = problemAclRevisionFilter(authoritativeDomainId, user, initial);
        if (!isProblemBankAdmin(user)) {
            if (canEditProblemData(user, initial)) {
                applyCapabilityIdentityFilter(filter, user, initial, 'data');
            } else if (canEditProblemReferenceSolution(user, initial)) {
                applyCapabilityIdentityFilter(filter, user, initial, 'reference');
            } else if (isPidNamespaceManagerForProblem(user, initial)) {
                applyCapabilityIdentityFilter(filter, user, initial, 'publish');
            }
        }

        const stable = await read(filter);
        if (!stable) continue;
        if (!canViewProblemSelfCheck(user, stable)) return null;
        return stripProblemAclInternalFields(stable);
    }
    return null;
}

/**
 * Validate every selected code-evaluation problem through the full ready gate,
 * then check only newly selected ids against the caller's bank scope.
 * Existing/grandfathered references survive later permission changes, but can
 * never grandfather an incomplete draft. Ready-gate failures name the pid;
 * one scoped count keeps missing and unauthorized ids indistinguishable.
 */
export async function assertProblemBankSelection(
    domainId: string,
    pids: number[],
    user: ProblemAclUser,
    grandfatheredPids: number[] = [],
): Promise<void> {
    assertProblemAclDomain(user, domainId);
    const selected = Array.from(new Set(pids));
    if (!selected.every((pid) => Number.isSafeInteger(pid) && pid > 0)) throw selectionDenied();
    const grandfathered = new Set(grandfatheredPids);
    const added = selected.filter((pid) => !grandfathered.has(pid));
    if (added.length) {
        if (!canBrowseProblemBank(user)) throw selectionDenied();
        const count = await document.count(domainId, document.TYPE_PROBLEM, {
            $and: [buildProblemContainerSelectionScope(user), { docId: { $in: added }, archivedAt: { $exists: false } }],
        });
        if (count !== added.length) throw selectionDenied();
    }
    if (selected.length) {
        const candidates = await document.coll
            .find(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM,
                    docId: { $in: selected },
                    $or: [...CODE_EVALUATION_CANDIDATE_FILTER.$or, { statementFormat: 'structured-v1' }],
                } as Filter<ProblemDoc>,
                {
                    projection: {
                        domainId: 1,
                        docId: 1,
                        pid: 1,
                        problemKind: 1,
                        codeEvaluationStatus: 1,
                        structureRevision: 1,
                        config: 1,
                        data: 1,
                        content: 1,
                        statementFormat: 1,
                        programmingStatement: 1,
                    },
                },
            )
            .toArray();
        for (const candidate of candidates) {
            try {
                assertProblemReadyForUse(candidate as ProblemDoc, { actor: user._id, stage: 'container-reference' });
                if (candidate.statementFormat === 'structured-v1') {
                    const statement = assertProgrammingStatementComplete(candidate.programmingStatement, candidate.config);
                    if (compileProgrammingStatement(statement) !== candidate.content) {
                        throw new ValidationError('content', null, localizedErrorText`结构化题面投影不一致`);
                    }
                }
            } catch (error) {
                logger.warn(
                    'Problem selection ready gate rejected domain=%s pid=%s docId=%d problemKind=%s actor=%d stage=container-reference structureRevision=%s result=not-ready error=%o',
                    domainId,
                    candidate.pid || '-',
                    candidate.docId,
                    candidate.problemKind || 'programming',
                    user._id,
                    candidate.structureRevision ?? '-',
                    error,
                );
                throwSelectionNotReady(candidate, error);
            }
        }
    }
}
