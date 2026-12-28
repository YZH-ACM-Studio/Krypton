import { readStoredSetConfig, resolveSetPermissions, type SetConfig, type SetPermissions } from '@hydrooj/common';
import type { Tdoc } from '../interface';
import { localizedErrorText, ValidationError } from '../error';
import { studentDirectory } from '../service/student-directory';
import { canManageTeachContainer, resolveTeachCapabilitiesForContestDoc, type TeachActor } from './teach-permissions';

export function isSetManager(tdoc: Tdoc, actor: TeachActor): boolean {
    return managesSet(tdoc, actor, readStoredSetConfig(tdoc));
}

function managesSet(tdoc: Tdoc, actor: TeachActor, config: SetConfig): boolean {
    return canManageTeachContainer(actor, config.purpose === 'homework' ? 'homework' : 'exam', tdoc);
}

export type SetPermissionReader = (config: SetConfig) => Promise<SetPermissions | null>;

/** Share membership within one request. Each set still applies its own policy. */
export function createSetPermissionReader(domainId: string, uid: number): SetPermissionReader {
    let groupIds: Promise<string[]> | undefined;
    return async ({ settings }) => {
        const policy = settings.authorization;
        if (!policy) return null;
        if (!policy.groups.length) return { ...policy.defaults };
        groupIds ??= studentDirectory().findStudentByUserId(domainId, uid)
            .then((student) => student?.groupIds.map((id) => id.toHexString()) ?? []);
        return resolveSetPermissions(policy, await groupIds);
    };
}

export type SetCapability = 'view' | 'answer' | 'selfRecords' | 'recordsList' | 'recordDetails' | 'scoreboard';

export async function canUseSetCapability(tdoc: Tdoc, actor: TeachActor, capability: SetCapability, now = new Date()): Promise<boolean> {
    if (!tdoc.setConfig) return true;
    const config = readStoredSetConfig(tdoc);
    if (!config.settings.authorization || managesSet(tdoc, actor, config)) return true;
    const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, actor, tdoc);
    if (access.isCollaborator) {
        if (capability === 'answer') return false;
        if (capability === 'view' || capability === 'selfRecords') return access.canView;
        if (capability === 'scoreboard') return access.canViewGrades;
        if (capability === 'recordsList') return access.canViewGrades || access.canViewCode || access.canGrade;
        if (capability === 'recordDetails') return access.canViewCode || access.canGrade;
    }
    return studentCanUse(tdoc, actor._id, config, capability, now);
}

async function studentCanUse(tdoc: Tdoc, uid: number, config: SetConfig, capability: SetCapability, now: Date) {
    const permissionsFor = createSetPermissionReader(tdoc.domainId, uid);
    const permissions = await permissionsFor(config);
    if (!permissions) return true;
    if (tdoc.endAt && now >= tdoc.endAt && !permissions.afterEnd) {
        const { hasActiveExtendedRoundForUser } = require('../model/exam-control') as typeof import('../model/exam-control');
        if (!await hasActiveExtendedRoundForUser(tdoc, uid, now)) return false;
    }
    if (capability === 'view') return permissions.problems !== 'hidden';
    if (capability === 'answer') return permissions.problems === 'answer';
    if (capability === 'scoreboard') return permissions.scoreboard;
    if (capability === 'recordsList') return permissions.records !== 'self';
    if (capability === 'recordDetails') return permissions.records === 'details';
    return true;
}

export async function assertSetCapability(tdoc: Tdoc, actor: TeachActor, capability: SetCapability) {
    requireCapability(await canUseSetCapability(tdoc, actor, capability));
}

function requireCapability(allowed: boolean) {
    if (!allowed) throw new ValidationError('authorization', null, localizedErrorText`当前用户组没有这项题目集权限。`);
}

export async function assertSetDiscussion(tdoc: Tdoc, actor: TeachActor) {
    if (!tdoc.setConfig) return;
    const config = readStoredSetConfig(tdoc);
    if (managesSet(tdoc, actor, config)) return;
    const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, actor, tdoc);
    if (access.canOperateRuntime || access.canView) return;
    if (config.settings.experience?.discussion === false) throw new ValidationError('discussion', null, localizedErrorText`本题目集未开放讨论区。`);
    requireCapability(await studentCanUse(tdoc, actor._id, config, 'view', new Date()));
}
