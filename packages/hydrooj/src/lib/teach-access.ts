import {
    storedSetConfigOrNull,
    teachDocKind,
    teachTypeOfContestRule,
    type TeachCollaboratorCapability,
    type TeachType,
} from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import {
    ContestNotFoundError,
    localizeError,
    PermissionError,
    TrainingNotFoundError,
} from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import * as contest from '../model/contest';
import * as training from '../model/training';
import { teachMissing } from './teach-route';
import { isProblemSetKind } from './training-kind';

import {
    resolveTeachCapabilities,
    type ResolvedTeachAccess,
    type TeachActor,
    type TeachDoc,
} from './teach-permissions';
export {
    canCreateTeachType,
    canDeleteTeachContainer,
    canManageTeachContainer,
    canShareTeachContainer,
    canTransferTeachOwner,
    hasSelfEditPermForTeachType,
    isActiveTeachCollaboratorForContestDoc,
    isActiveTeachCollaboratorForPracticeDoc,
    isDomainAdminForTeachType,
    isFullOwnerOrAdminForTeachContainer,
    type ResolvedTeachAccess,
    resolveTeachCapabilities,
    resolveTeachCapabilitiesForContestDoc,
    resolveTeachCapabilitiesSync,
    type TeachAccessRole,
    type TeachActor,
    type TeachDoc,
    teachRoleOf,
    teachTypeForContestDoc,
} from './teach-permissions';

function isNamedError(error: unknown, name: string): boolean {
    return error instanceof Error && error.name === name;
}

/** Homework stays visible when its contest rule is hidden. Every other hidden rule does not exist here. */
function isHiddenNonHomeworkRule(rule: unknown): boolean {
    if (typeof rule !== 'string' || rule === 'homework') return false;
    const entry = contest.RULES[rule];
    return entry?.hidden === true;
}

async function loadContest(domainId: string, type: TeachType, id: ObjectId): Promise<Tdoc> {
    let doc: Tdoc;
    try {
        doc = await contest.get(domainId, id);
    } catch (error) {
        if (error instanceof ContestNotFoundError || isNamedError(error, 'ContestNotFoundError')) teachMissing();
        throw error;
    }
    if (!doc || isHiddenNonHomeworkRule(doc.rule)) teachMissing();
    let resolved: TeachType;
    try {
        resolved = teachTypeOfContestRule(doc.rule);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'teach_rule_unsupported') teachMissing();
        throw error;
    }
    if (resolved !== type) teachMissing();
    return doc;
}

async function loadPractice(domainId: string, id: ObjectId): Promise<TrainingDoc> {
    let doc: TrainingDoc;
    try {
        doc = await training.get(domainId, id);
    } catch (error) {
        if (error instanceof TrainingNotFoundError || isNamedError(error, 'TrainingNotFoundError')) teachMissing();
        throw error;
    }
    if (!doc || !isProblemSetKind(doc.kind)) teachMissing();
    return doc;
}

async function loadByTeachRoute(domainId: string, type: TeachType, id: ObjectId): Promise<TeachDoc> {
    return teachDocKind(type) === 'training' ? loadPractice(domainId, id) : loadContest(domainId, type, id);
}

export async function loadTeachContainer(domainId: string, type: TeachType, id: ObjectId): Promise<TeachDoc> {
    const doc = await loadByTeachRoute(domainId, type, id);
    if (type !== 'practice' && doc.rule === 'contest' && storedSetConfigOrNull(doc)?.purpose !== 'contest') teachMissing();
    return doc;
}

function denyTeachAccess(message = '你没有操作这个题目集的权限。'): never {
    throw localizeError(new PermissionError(), message);
}

export async function assertTeachAccess(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
    capability: TeachCollaboratorCapability,
    options?: { allowLegacyRoute?: boolean; message?: string },
): Promise<{ doc: TeachDoc; access: ResolvedTeachAccess }> {
    const doc = options?.allowLegacyRoute
        ? await loadByTeachRoute(domainId, type, id)
        : await loadTeachContainer(domainId, type, id);
    const access = await resolveTeachCapabilities(domainId, actor, type, doc);
    if (!access.capabilities.has(capability)) {
        denyTeachAccess(options?.message);
    }
    if (capability === 'export_student_papers' && !access.canExportStudentPapers) {
        denyTeachAccess('导出学生答卷还需同时具备本场成绩、花名册和学生代码的查看权限。');
    }
    return { doc, access };
}

export async function assertTeachView(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
): Promise<{ doc: TeachDoc; access: ResolvedTeachAccess }> {
    return assertTeachAccess(domainId, actor, type, id, 'view_set', {
        message: '你不能查看这个题目集。',
    });
}

export async function assertTeachCapability(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
    capability: TeachCollaboratorCapability,
    message?: string,
): Promise<TeachDoc> {
    const { doc } = await assertTeachAccess(domainId, actor, type, id, capability, { message });
    return doc;
}

/** Verification and export follow the paper's route even for legacy containers without setConfig. */
export async function assertTeachPaperCapability(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
    capability: TeachCollaboratorCapability,
    message?: string,
): Promise<{ doc: TeachDoc; access: ResolvedTeachAccess }> {
    return assertTeachAccess(domainId, actor, type, id, capability, {
        allowLegacyRoute: true,
        message,
    });
}

/** Verification and export follow the paper's route even for legacy containers without setConfig. */
export async function loadManagedTeachPaper(domainId: string, actor: TeachActor, type: TeachType, id: ObjectId) {
    const { doc } = await assertTeachPaperCapability(domainId, actor, type, id, 'view_set', '你不能管理这个题目集。');
    return doc;
}

export async function assertTeachManage(domainId: string, actor: TeachActor, type: TeachType, id: ObjectId) {
    return assertTeachCapability(domainId, actor, type, id, 'edit_content', '你不能管理这个题目集。');
}
