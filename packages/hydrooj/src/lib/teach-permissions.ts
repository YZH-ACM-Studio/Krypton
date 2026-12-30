import {
    assertSetCreateAllowed,
    isTeachCollaboratorCapability,
    parseTeachType,
    PERM,
    PRIV,
    type SetCreateKind,
    TEACH_COLLABORATOR_CAPABILITIES,
    teachTypeOfContestRule,
    type TeachCollaboratorCapability,
    type TeachCollaboratorPreset,
    type TeachType,
} from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import type { Tdoc, TrainingDoc } from '../interface';
import * as teachCollaborator from '../model/teach-collaborator';
import type { TeachCollaboratorDoc } from '../model/teach-collaborator';

export type TeachDoc = Tdoc | TrainingDoc;
type TeachOwnership = Pick<TeachDoc, 'owner' | 'maintainer'> & {
    _id?: ObjectId;
    docId?: ObjectId;
    domainId?: string;
    rule?: string;
};

export interface TeachActor {
    _id: number;
    own(doc: TeachOwnership, exact?: boolean): boolean;
    hasPerm(...perm: bigint[]): boolean;
    hasPriv(...priv: number[]): boolean;
}

export type TeachAccessRole = 'owner' | 'admin' | 'collaborator' | 'none';

export interface ResolvedTeachAccess {
    role: TeachAccessRole;
    preset: TeachCollaboratorPreset | null;
    capabilities: ReadonlySet<TeachCollaboratorCapability>;
    canView: boolean;
    canViewGrades: boolean;
    canViewRoster: boolean;
    canViewCode: boolean;
    canExportAnswers: boolean;
    canExportStudentPapers: boolean;
    canVerify: boolean;
    canGrade: boolean;
    canRejudgeRecords: boolean;
    canOperateRuntime: boolean;
    canManageExamAnswers: boolean;
    canAdjustClientPerformance: boolean;
    canApproveOpenException: boolean;
    canEditContent: boolean;
    canManageCollaborators: boolean;
    canDelete: boolean;
    canShareSchool: boolean;
    canTransferOwner: boolean;
    canGenerateCopyShareCode: boolean;
    canGenerateCollabShareCode: boolean;
    isCollaborator: boolean;
    collaborator: TeachCollaboratorDoc | null;
}

const ALL_TEACH_CAPABILITIES = new Set<TeachCollaboratorCapability>(TEACH_COLLABORATOR_CAPABILITIES);
const EMPTY_TEACH_CAPABILITIES = new Set<TeachCollaboratorCapability>();

function containerIdOf(doc: TeachOwnership): ObjectId | null {
    if (doc._id instanceof ObjectId) return doc._id;
    if (doc.docId instanceof ObjectId) return doc.docId;
    return null;
}

function isExactOwner(actor: TeachActor, doc: TeachOwnership): boolean {
    return typeof doc.owner === 'number' && doc.owner === actor._id;
}

export function isDomainAdminForTeachType(actor: TeachActor, type: TeachType): boolean {
    const parsed = parseTeachType(type);
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (parsed === 'practice') return actor.hasPerm(PERM.PERM_EDIT_TRAINING);
    if (parsed === 'homework') return actor.hasPerm(PERM.PERM_EDIT_HOMEWORK);
    return actor.hasPerm(PERM.PERM_EDIT_CONTEST);
}

export function hasSelfEditPermForTeachType(actor: TeachActor, type: TeachType): boolean {
    const parsed = parseTeachType(type);
    if (parsed === 'practice') return actor.hasPerm(PERM.PERM_EDIT_TRAINING_SELF);
    if (parsed === 'homework') return actor.hasPerm(PERM.PERM_EDIT_HOMEWORK_SELF);
    return actor.hasPerm(PERM.PERM_EDIT_CONTEST_SELF);
}

export function isFullOwnerOrAdminForTeachContainer(actor: TeachActor, type: TeachType, doc: TeachOwnership): boolean {
    if (isDomainAdminForTeachType(actor, type)) return true;
    return isExactOwner(actor, doc) && hasSelfEditPermForTeachType(actor, type);
}

export function canDeleteTeachContainer(actor: TeachActor, type: TeachType, doc: TeachOwnership): boolean {
    const parsed = parseTeachType(type);
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (parsed === 'practice') {
        return actor.hasPerm(PERM.PERM_EDIT_TRAINING) || (isExactOwner(actor, doc) && actor.hasPerm(PERM.PERM_EDIT_TRAINING_SELF));
    }
    if (parsed === 'homework') {
        return actor.hasPerm(PERM.PERM_EDIT_HOMEWORK) || (isExactOwner(actor, doc) && actor.hasPerm(PERM.PERM_EDIT_HOMEWORK_SELF));
    }
    return actor.hasPerm(PERM.PERM_EDIT_CONTEST) || (isExactOwner(actor, doc) && actor.hasPerm(PERM.PERM_EDIT_CONTEST_SELF));
}

export function canShareTeachContainer(actor: TeachActor, doc: Pick<TeachDoc, 'owner'>): boolean {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || doc.owner === actor._id;
}

export function canTransferTeachOwner(actor: TeachActor, doc: Pick<TeachDoc, 'owner'>): boolean {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || doc.owner === actor._id;
}

function buildResolvedAccess(input: {
    role: TeachAccessRole;
    preset: TeachCollaboratorPreset | null;
    capabilities: ReadonlySet<TeachCollaboratorCapability>;
    canDelete: boolean;
    canShareSchool: boolean;
    canTransferOwner: boolean;
    collaborator: TeachCollaboratorDoc | null;
}): ResolvedTeachAccess {
    const has = (cap: TeachCollaboratorCapability) => input.capabilities.has(cap);
    const canEditContent = has('edit_content');
    const canManageCollaborators = has('manage_collaborators');
    return {
        role: input.role,
        preset: input.preset,
        capabilities: input.capabilities,
        canView: has('view_set'),
        canViewGrades: has('view_grades'),
        canViewRoster: has('view_roster'),
        canViewCode: has('view_code'),
        canExportAnswers: has('export_answers'),
        canExportStudentPapers: has('export_student_papers') && has('view_grades') && has('view_roster') && has('view_code'),
        canVerify: has('verify_set'),
        canGrade: has('grade_manual'),
        canRejudgeRecords: has('rejudge_records'),
        canOperateRuntime: has('operate_runtime'),
        canManageExamAnswers: has('view_set') && has('manage_exam_answers'),
        canAdjustClientPerformance: has('view_set') && has('adjust_client_performance'),
        canApproveOpenException: has('view_set') && has('approve_open_exception'),
        canEditContent,
        canManageCollaborators,
        canDelete: input.canDelete,
        canShareSchool: input.canShareSchool,
        canTransferOwner: input.canTransferOwner,
        canGenerateCopyShareCode: input.role === 'owner' || input.role === 'admin' || canEditContent,
        canGenerateCollabShareCode: input.role === 'owner' || input.role === 'admin' || canManageCollaborators,
        isCollaborator: input.role === 'collaborator',
        collaborator: input.collaborator,
    };
}

export function resolveTeachCapabilitiesSync(
    actor: TeachActor,
    type: TeachType,
    doc: TeachOwnership,
    collaborator: TeachCollaboratorDoc | null = null,
): ResolvedTeachAccess {
    const parsed = parseTeachType(type);
    const exactOwner = isExactOwner(actor, doc);
    const domainAdmin = isDomainAdminForTeachType(actor, parsed);

    if (domainAdmin || (exactOwner && hasSelfEditPermForTeachType(actor, parsed))) {
        return buildResolvedAccess({
            role: exactOwner ? 'owner' : 'admin',
            preset: null,
            capabilities: ALL_TEACH_CAPABILITIES,
            canDelete: canDeleteTeachContainer(actor, parsed, doc),
            canShareSchool: canShareTeachContainer(actor, doc),
            canTransferOwner: canTransferTeachOwner(actor, doc),
            collaborator: null,
        });
    }

    if (collaborator && collaborator.active === true && collaborator.uid === actor._id) {
        const capSet = new Set<TeachCollaboratorCapability>(
            Array.isArray(collaborator.capabilities)
                ? collaborator.capabilities.filter(isTeachCollaboratorCapability)
                : [],
        );
        if (!capSet.has('view_set')) {
            return buildResolvedAccess({
                role: 'none',
                preset: null,
                capabilities: EMPTY_TEACH_CAPABILITIES,
                canDelete: false,
                canShareSchool: false,
                canTransferOwner: false,
                collaborator: null,
            });
        }
        return buildResolvedAccess({
            role: 'collaborator',
            preset: collaborator.preset,
            capabilities: capSet,
            canDelete: false,
            canShareSchool: false,
            canTransferOwner: false,
            collaborator,
        });
    }

    return buildResolvedAccess({
        role: 'none',
        preset: null,
        capabilities: EMPTY_TEACH_CAPABILITIES,
        canDelete: false,
        canShareSchool: false,
        canTransferOwner: false,
        collaborator: null,
    });
}

export async function resolveTeachCapabilities(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    doc: TeachOwnership,
): Promise<ResolvedTeachAccess> {
    const parsed = parseTeachType(type);
    const full = resolveTeachCapabilitiesSync(actor, parsed, doc, null);
    if (full.role === 'owner' || full.role === 'admin') return full;

    const docId = containerIdOf(doc);
    if (!docId || !domainId) return full;

    const docType = teachCollaborator.teachCollaboratorDocTypeFor(parsed);
    const collaborator = await teachCollaborator.getForUser(domainId, docType, docId, actor._id);
    return resolveTeachCapabilitiesSync(actor, parsed, doc, collaborator);
}

export function teachTypeForContestDoc(doc: Pick<Tdoc, 'rule'>): TeachType {
    if (doc.rule === 'homework') return 'homework';
    try {
        return teachTypeOfContestRule(doc.rule);
    } catch {
        return 'oi';
    }
}

export async function resolveTeachCapabilitiesForContestDoc(
    domainId: string,
    actor: TeachActor,
    doc: Pick<Tdoc, '_id' | 'docId' | 'domainId' | 'owner' | 'maintainer' | 'rule'>,
): Promise<ResolvedTeachAccess> {
    return resolveTeachCapabilities(domainId, actor, teachTypeForContestDoc(doc), doc);
}

export async function isActiveTeachCollaboratorForContestDoc(
    domainId: string,
    actorUid: number,
    doc: Pick<Tdoc, '_id' | 'docId'>,
): Promise<boolean> {
    const docId = doc._id instanceof ObjectId ? doc._id : doc.docId instanceof ObjectId ? doc.docId : null;
    if (!docId || !domainId || !actorUid) return false;
    return teachCollaborator.isActiveCollaborator(domainId, teachCollaborator.TEACH_COLLAB_DOC_TYPE_CONTEST, docId, actorUid);
}

export async function isActiveTeachCollaboratorForPracticeDoc(
    domainId: string,
    actorUid: number,
    doc: Pick<TrainingDoc, '_id' | 'docId'>,
): Promise<boolean> {
    const docId = doc._id instanceof ObjectId ? doc._id : doc.docId instanceof ObjectId ? doc.docId : null;
    if (!docId || !domainId || !actorUid) return false;
    return teachCollaborator.isActiveCollaborator(domainId, teachCollaborator.TEACH_COLLAB_DOC_TYPE_TRAINING, docId, actorUid);
}

/**
 * Synchronous owner/admin management predicate. For fine-grained collaborators in
 * `teach.collaborators`, callers must use `resolveTeachCapabilities` / `assertTeachCapability`.
 */
export function canManageTeachContainer(actor: TeachActor, type: TeachType, doc: TeachOwnership): boolean {
    return isFullOwnerOrAdminForTeachContainer(actor, type, doc);
}

function targetCreateKindForTeachType(type: TeachType): SetCreateKind {
    if (type === 'acm' || type === 'oi') return 'contest';
    return type;
}

export function canCreateTeachType(actor: TeachActor, type: TeachType): boolean {
    const parsed = parseTeachType(type);
    try {
        assertSetCreateAllowed(
            {
                privEditSystem: actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
                createHomework: actor.hasPerm(PERM.PERM_CREATE_HOMEWORK),
                createExam: actor.hasPerm(PERM.PERM_CREATE_CONTEST),
                createPractice: actor.hasPerm(PERM.PERM_CREATE_TRAINING),
            },
            targetCreateKindForTeachType(parsed),
        );
        return true;
    } catch (error) {
        if (error instanceof TypeError && error.message === 'set_create_kind_forbidden') return false;
        throw error;
    }
}

export function teachRoleOf(
    actor: TeachActor,
    doc: TeachOwnership,
    collaborator?: Pick<TeachCollaboratorDoc, 'active' | 'preset'> | null,
): 'owner' | 'admin' | 'viewer' | 'ta' | 'verifier' | 'manager' | 'custom' | 'maintainer' {
    if (doc.owner === actor._id) return 'owner';
    if (collaborator && collaborator.active === true) return collaborator.preset;
    if ((doc.maintainer || []).includes(actor._id)) return 'maintainer';
    return 'admin';
}
