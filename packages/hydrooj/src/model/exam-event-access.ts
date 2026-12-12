import { ObjectId } from 'mongodb';
import { ContestNotFoundError, PermissionError, ValidationError } from '../error';
import { PERM, PRIV } from './builtin';
import type { ExamEventDoc } from './exam-event';
import { resolveStaffSchoolScope } from '../lib/staff-school-scope';
import { studentDirectory } from '../service/student-directory';

export interface ExamEventActor {
    _id: number;
    parentSchoolId?: ObjectId[];
    hasPerm(permission: bigint): boolean;
    hasPriv(privilege: number): boolean;
}

export function isExamInfrastructureAdmin(actor: ExamEventActor): boolean {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_MANAGE_EXAM_INFRASTRUCTURE);
}

export async function resolveExamEventSchoolScope(domainId: string, actor: ExamEventActor): Promise<ObjectId[]> {
    return resolveStaffSchoolScope(domainId, actor);
}

export async function assertExamEventSchoolAccess(domainId: string, schoolId: ObjectId, actor: ExamEventActor): Promise<void> {
    const userbind = studentDirectory();
    if (!(await userbind.getSchool(domainId, schoolId))) throw new ValidationError('schoolId');
    if (isExamInfrastructureAdmin(actor)) return;
    if (!actor.hasPerm(PERM.PERM_CREATE_EXAM_EVENT)) throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
    const schoolIds = await resolveExamEventSchoolScope(domainId, actor);
    if (!schoolIds.some((candidate) => candidate.equals(schoolId))) throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
}

export function hideUnavailableExamEvent(
    domainId: string,
    event: ExamEventDoc | null | undefined,
    actor: ExamEventActor,
): asserts event is ExamEventDoc {
    if (!event || event.domainId !== domainId) throw new ValidationError('eventId');
    if (isExamInfrastructureAdmin(actor)) return;
    if (event.ownerUid !== actor._id && !event.collaboratorUids.includes(actor._id)) {
        throw new ValidationError('eventId');
    }
}

async function checkEventManagement(
    domainId: string, event: ExamEventDoc, actor: ExamEventActor, schoolScope?: ReadonlySet<string>,
): Promise<void> {
    if (event.domainId !== domainId) throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
    if (!isExamInfrastructureAdmin(actor)) {
        if (!actor.hasPerm(PERM.PERM_CREATE_EXAM_EVENT)) throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
        if (event.ownerUid !== actor._id && !event.collaboratorUids.includes(actor._id)) {
            throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
        }
        if (schoolScope) {
            if (!schoolScope.has(event.schoolId.toHexString())) throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
        } else await assertExamEventSchoolAccess(domainId, event.schoolId, actor);
    }
    if (event.contestId) {
        try {
            await assertExamEventContestAccess(domainId, event.contestId, actor);
        } catch (error) {
            if (error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError')) return;
            throw error;
        }
    }
}

export async function assertCanManageExamEvent(domainId: string, event: ExamEventDoc, actor: ExamEventActor): Promise<void> {
    await checkEventManagement(domainId, event, actor);
}

export async function filterManageableExamEvents(
    domainId: string, events: ExamEventDoc[], actor: ExamEventActor, schoolIds?: ObjectId[],
): Promise<ExamEventDoc[]> {
    const scope = schoolIds && new Set(schoolIds.map((id) => id.toHexString()));
    const visible = await Promise.all(events.map(async (event) => {
        try {
            await checkEventManagement(domainId, event, actor, scope);
            return true;
        } catch (error) {
            if (error instanceof PermissionError) return false;
            throw error;
        }
    }));
    return events.filter((_, index) => visible[index]);
}

export async function assertExamEventCollaborators(
    domainId: string,
    schoolId: ObjectId,
    ownerUid: number,
    collaboratorUids: number[],
): Promise<void> {
    for (const uid of [ownerUid, ...collaboratorUids]) {
        const principal = await global.Hydro.model.user.getById(domainId, uid);
        if (!principal) throw new ValidationError(uid === ownerUid ? 'ownerUid' : 'collaboratorUids');
        if (isExamInfrastructureAdmin(principal)) continue;
        if (!principal.hasPerm(PERM.PERM_CREATE_EXAM_EVENT)) throw new ValidationError(uid === ownerUid ? 'ownerUid' : 'collaboratorUids');
        const schoolIds = await resolveExamEventSchoolScope(domainId, principal);
        if (!schoolIds.some((candidate) => candidate.equals(schoolId))) {
            throw new ValidationError(uid === ownerUid ? 'ownerUid' : 'collaboratorUids');
        }
    }
}

export async function assertExamEventContestAccess(domainId: string, contestId: ObjectId, actor: ExamEventActor): Promise<void> {
    const contest = await global.Hydro.model.contest.get(domainId, contestId);
    if (isExamInfrastructureAdmin(actor) || actor.hasPerm(PERM.PERM_EDIT_CONTEST)) return;
    if (actor.hasPerm(PERM.PERM_EDIT_CONTEST_SELF) && (contest.owner === actor._id || contest.maintainer?.includes(actor._id))) return;
    throw new PermissionError(PERM.PERM_EDIT_CONTEST_SELF);
}
