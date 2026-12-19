/**
 * Teacher-owned user groups. Membership stays on StudentRecord.groupIds.
 */
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ObjectId, resolveStaffSchoolScope, ValidationError } from 'hydrooj';
import type { StaffScopeActor } from 'hydrooj';
import { studentsColl, userGroupsColl } from './db';
import { getClassSigninConfig, isSchoolSynced, listSyncedSchoolIds } from './classsignin/store';
import type { ImportGroupReport } from './model';
import {
    archiveUserGroup,
    assignStudentsToGroup,
    copyGroupToLocal,
    createUserGroup,
    deleteTeacherCreatedStudent,
    deleteUserGroup,
    getUserGroup,
    importStudentsToGroup,
    listSchools,
    listStudents,
    listTeacherGroups,
    parseRosterText,
    removeStudentsFromGroup,
    searchGroupCandidates,
    setGroupSyncToClassSignin,
    unarchiveUserGroup,
    updateUserGroup,
} from './model';
import type { School, StudentRecord, UserGroup, UserGroupPushSyncStatus } from './types';

const logger = new Logger('userbind.teacher-groups');

const NO_SCOPE_MESSAGE = '你还没有被加入任何学校的教师名单，请联系管理员';

export interface TeacherGroupListItem {
    _id: string;
    name: string;
    schoolId: string;
    schoolName: string;
    archived: boolean;
    memberCount: number;
    origin?: 'local' | 'classsignin';
    readonly?: boolean;
    courseName?: string | null;
    semester?: string | null;
    syncToClassSignin?: boolean;
    lastSyncStatus?: UserGroupPushSyncStatus | null;
    lastSyncedAt?: Date | null;
    lastSyncSkippedLocalCount?: number | null;
    schoolSynced?: boolean;
    canToggleSync?: boolean;
}

export interface TeacherGroupListPayload {
    schools: Array<{ _id: string; name: string }>;
    groups: TeacherGroupListItem[];
    noScopeMessage: string | null;
    classsigninPushEnabled?: boolean;
    syncedSchoolIds?: string[];
}

export interface TeacherGroupMemberView {
    _id: string;
    studentId: string;
    realName: string;
    bound: boolean;
    deletable: boolean;
}

export interface TeacherGroupCandidateView {
    _id: string;
    studentId: string;
    realName: string;
    bound: boolean;
}

export interface TeacherGroupDetailPayload {
    group: {
        _id: string;
        name: string;
        schoolId: string;
        schoolName: string;
        archived: boolean;
        origin?: 'local' | 'classsignin';
        readonly?: boolean;
        courseName?: string | null;
        semester?: string | null;
        syncToClassSignin?: boolean;
        lastSyncStatus?: UserGroupPushSyncStatus | null;
        lastSyncedAt?: Date | null;
        lastSyncSkippedLocalCount?: number | null;
        schoolSynced?: boolean;
        canToggleSync?: boolean;
    };
    members: TeacherGroupMemberView[];
    candidates: TeacherGroupCandidateView[];
    q: string;
    importReport: ImportGroupReport | null;
}

function warn(domainId: string, uid: number, stage: string, reason: string) {
    logger.warn('domain=%s uid=%s stage=%s reason=%s', domainId, uid, stage, reason);
}

function rejectNotOwned(domainId: string, actor: StaffScopeActor, stage: string, reason: string): never {
    warn(domainId, actor._id, stage, reason);
    throw new ValidationError('groupId', null, localizedErrorText`用户组不存在或不属于你`);
}

function requireSchoolName(schools: School[], schoolId: ObjectId): string {
    const school = schools.find((item) => item._id.equals(schoolId));
    if (!school) throw new ValidationError('schoolId', null, localizedErrorText`School not found`);
    return school.name;
}

function isBound(student: StudentRecord): boolean {
    return typeof student.boundUserId === 'number';
}

function isDeletable(student: StudentRecord, actorUid: number, ownedGroupIds: ObjectId[]): boolean {
    if (student.createdBy !== actorUid) return false;
    if (student.boundUserId !== null) return false;
    return student.groupIds.every((groupId) => ownedGroupIds.some((ownedId) => ownedId.equals(groupId)));
}

// listStudents defaults to 100 rows. Clear and the detail roster need every member.
async function listGroupMembers(domainId: string, groupId: ObjectId): Promise<StudentRecord[]> {
    const pageSize = 100;
    const members: StudentRecord[] = [];
    let skip = 0;
    for (;;) {
        const page = await listStudents(domainId, { groupId, skip, limit: pageSize });
        if (page.docs.length === 0) break;
        members.push(...page.docs);
        skip += page.docs.length;
        if (skip >= page.total || page.docs.length < pageSize) break;
    }
    return members;
}

async function countMembers(domainId: string, groupIds: ObjectId[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (groupIds.length === 0) return counts;
    const rows = await studentsColl
        .aggregate<{ _id: ObjectId; count: number }>([
            { $match: { domainId, groupIds: { $in: groupIds } } },
            { $project: { _id: 0, groupIds: { $setUnion: ['$groupIds', []] } } },
            { $unwind: '$groupIds' },
            { $match: { groupIds: { $in: groupIds } } },
            { $group: { _id: '$groupIds', count: { $sum: 1 } } },
        ])
        .toArray();
    for (const row of rows) {
        if (!row._id) continue;
        const hex = typeof row._id.toHexString === 'function' ? row._id.toHexString() : String(row._id);
        counts.set(hex, row.count);
    }
    return counts;
}

export async function loadOwnedGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId, stage = 'load'): Promise<UserGroup> {
    const group = await getUserGroup(domainId, groupId);
    if (!group) rejectNotOwned(domainId, actor, stage, 'group_missing');
    if (group.origin === 'classsignin') {
        const scope = await resolveStaffSchoolScope(domainId, actor);
        if (!scope.some((schoolId) => schoolId.equals(group.schoolId))) rejectNotOwned(domainId, actor, stage, 'school_out_of_scope');
        warn(domainId, actor._id, stage, 'classsignin_readonly');
        throw new ValidationError('groupId', null, localizedErrorText`来自签到系统的用户组为只读，无法执行此操作`);
    }
    if (group.ownerUid !== actor._id) rejectNotOwned(domainId, actor, stage, 'not_owner');
    const scope = await resolveStaffSchoolScope(domainId, actor);
    if (!scope.some((schoolId) => schoolId.equals(group.schoolId))) rejectNotOwned(domainId, actor, stage, 'school_out_of_scope');
    return group;
}

export async function loadReadableTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId, stage = 'load'): Promise<UserGroup> {
    const group = await getUserGroup(domainId, groupId);
    if (!group) rejectNotOwned(domainId, actor, stage, 'group_missing');
    const scope = await resolveStaffSchoolScope(domainId, actor);
    if (!scope.some((schoolId) => schoolId.equals(group.schoolId))) rejectNotOwned(domainId, actor, stage, 'school_out_of_scope');
    if (group.origin === 'classsignin') return group;
    if (group.ownerUid !== actor._id) rejectNotOwned(domainId, actor, stage, 'not_owner');
    return group;
}

export async function createTeacherGroup(domainId: string, actor: StaffScopeActor, schoolId: ObjectId, name: string): Promise<UserGroup> {
    const scope = await resolveStaffSchoolScope(domainId, actor);
    if (!scope.some((candidate) => candidate.equals(schoolId))) {
        warn(domainId, actor._id, 'create', 'school_out_of_scope');
        throw new ValidationError('schoolId', null, localizedErrorText`你不能在这所学校建用户组`);
    }
    return createUserGroup(domainId, schoolId, name, actor._id, new ObjectId(), { ownerUid: actor._id });
}

export async function renameTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId, name: string): Promise<void> {
    await loadOwnedGroup(domainId, actor, groupId, 'rename');
    await updateUserGroup(domainId, groupId, { name });
}

export async function archiveTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId): Promise<void> {
    await loadOwnedGroup(domainId, actor, groupId, 'archive');
    await archiveUserGroup(domainId, groupId);
}

export async function unarchiveTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId): Promise<void> {
    await loadOwnedGroup(domainId, actor, groupId, 'unarchive');
    await unarchiveUserGroup(domainId, groupId);
}

export async function deleteTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId): Promise<void> {
    await loadOwnedGroup(domainId, actor, groupId, 'delete');
    await deleteUserGroup(domainId, groupId);
}

export async function clearTeacherGroupMembers(domainId: string, actor: StaffScopeActor, groupId: ObjectId): Promise<number> {
    await loadOwnedGroup(domainId, actor, groupId, 'clear');
    const members = await listGroupMembers(domainId, groupId);
    await removeStudentsFromGroup(
        domainId,
        groupId,
        members.map((student) => student._id),
    );
    return members.length;
}

export async function addToTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId, recordIds: ObjectId[]): Promise<ImportGroupReport> {
    const group = await loadOwnedGroup(domainId, actor, groupId, 'add');
    // Teachers may only submit a selection entirely within their own school's roster.
    const found = await studentsColl.countDocuments({ domainId, _id: { $in: recordIds }, schoolId: group.schoolId });
    if (found !== new Set(recordIds.map((id) => id.toHexString())).size) {
        warn(domainId, actor._id, 'add', 'student_school_mismatch');
        throw new ValidationError('studentRecordIds', null, localizedErrorText`部分学生不属于该用户组所在学校，请刷新后重试`);
    }
    return assignStudentsToGroup(domainId, groupId, recordIds);
}

export async function removeFromTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId, recordIds: ObjectId[]): Promise<void> {
    await loadOwnedGroup(domainId, actor, groupId, 'remove');
    await removeStudentsFromGroup(domainId, groupId, recordIds);
}

export async function importToTeacherGroup(domainId: string, actor: StaffScopeActor, groupId: ObjectId, text: string): Promise<ImportGroupReport> {
    await loadOwnedGroup(domainId, actor, groupId, 'import');
    const rows = parseRosterText(text);
    return importStudentsToGroup(domainId, groupId, rows, actor._id);
}

export async function deleteOwnStudent(domainId: string, actor: StaffScopeActor, recordId: ObjectId): Promise<void> {
    const owned = await listTeacherGroups(domainId, actor._id);
    try {
        await deleteTeacherCreatedStudent(
            domainId,
            recordId,
            actor._id,
            owned.map((group) => group._id),
        );
    } catch (error) {
        if (error instanceof ValidationError) warn(domainId, actor._id, 'delete_student', 'delete_student_rejected');
        throw error;
    }
}

export async function toggleTeacherGroupSync(
    domainId: string,
    actor: StaffScopeActor,
    groupId: ObjectId,
    enabled: boolean,
): Promise<UserGroup> {
    await loadOwnedGroup(domainId, actor, groupId, 'toggle_sync');
    return setGroupSyncToClassSignin(domainId, groupId, enabled);
}

export async function copyFromSyncedGroup(
    domainId: string,
    actor: StaffScopeActor,
    sourceGroupId: ObjectId,
    name?: string,
): Promise<UserGroup> {
    await loadReadableTeacherGroup(domainId, actor, sourceGroupId, 'copy');
    const trimmed = typeof name === 'string' ? name.trim() : '';
    return copyGroupToLocal(domainId, sourceGroupId, actor._id, {
        ...(trimmed ? { name: trimmed } : {}),
        ownerUid: actor._id,
        syncToClassSignin: false,
    });
}

export async function searchSchoolStudents(domainId: string, actor: StaffScopeActor, groupId: ObjectId, q: string): Promise<StudentRecord[]> {
    const group = await loadOwnedGroup(domainId, actor, groupId, 'search');
    return searchGroupCandidates(group, q);
}

function hasGroupSyncState(group: UserGroup): boolean {
    return (
        group.origin === 'classsignin' ||
        group.syncToClassSignin !== undefined ||
        group.lastSyncStatus !== undefined ||
        (group.lastSyncedRevision ?? 0) > 0
    );
}

export async function buildTeacherGroupList(domainId: string, actor: StaffScopeActor): Promise<TeacherGroupListPayload> {
    const scope = await resolveStaffSchoolScope(domainId, actor);
    if (scope.length === 0) {
        return { schools: [], groups: [], noScopeMessage: NO_SCOPE_MESSAGE };
    }
    const config = getClassSigninConfig();
    const [schools, owned, syncedGroups, syncedSchoolIds] = await Promise.all([
        listSchools(domainId),
        listTeacherGroups(domainId, actor._id),
        userGroupsColl.find({ domainId, schoolId: { $in: scope }, origin: 'classsignin' }).sort({ name: 1 }).toArray(),
        config.mode === 'enabled' ? listSyncedSchoolIds(domainId) : Promise.resolve([] as ObjectId[]),
    ]);
    const ownedVisible = owned.filter((group) => group.origin !== 'classsignin' && scope.some((schoolId) => schoolId.equals(group.schoolId)));
    const seenIds = new Set(ownedVisible.map((group) => group._id.toHexString()));
    const visible = [...ownedVisible, ...syncedGroups.filter((group) => !seenIds.has(group._id.toHexString()))];
    const counts = await countMembers(
        domainId,
        visible.map((group) => group._id),
    );
    const syncedSchoolHexSet = new Set(syncedSchoolIds.map((id) => id.toHexString()));
    const scopeHasSyncedSchool = scope.some((id) => syncedSchoolHexSet.has(id.toHexString()));
    const includeSyncMeta =
        (config.mode === 'enabled' && (config.pushEnabled || scopeHasSyncedSchool)) ||
        syncedGroups.length > 0 ||
        visible.some(hasGroupSyncState);

    return {
        schools: scope.map((schoolId) => ({
            _id: schoolId.toHexString(),
            name: requireSchoolName(schools, schoolId),
        })),
        groups: visible.map((group) => {
            const base: TeacherGroupListItem = {
                _id: group._id.toHexString(),
                name: group.name,
                schoolId: group.schoolId.toHexString(),
                schoolName: requireSchoolName(schools, group.schoolId),
                archived: group.archivedAt != null,
                memberCount: counts.get(group._id.toHexString()) || 0,
            };
            if (!includeSyncMeta) return base;
            const isReadonly = group.origin === 'classsignin';
            const schoolSynced = syncedSchoolHexSet.has(group.schoolId.toHexString());
            return {
                ...base,
                origin: isReadonly ? 'classsignin' : 'local',
                readonly: isReadonly,
                courseName: group.sourceBinding?.courseName ?? null,
                semester: group.sourceBinding?.semester ?? null,
                syncToClassSignin: !isReadonly && group.syncToClassSignin === true,
                lastSyncStatus: isReadonly ? null : (group.lastSyncStatus ?? null),
                lastSyncedAt: isReadonly ? null : (group.lastSyncedAt ?? null),
                lastSyncSkippedLocalCount: isReadonly ? null : (group.lastSyncSkippedLocalCount ?? null),
                schoolSynced,
                canToggleSync: !isReadonly && config.mode === 'enabled' && config.pushEnabled && schoolSynced,
            };
        }),
        noScopeMessage: null,
        ...(includeSyncMeta
            ? {
                  classsigninPushEnabled: config.mode === 'enabled' && config.pushEnabled,
                  syncedSchoolIds: scope.filter((id) => syncedSchoolHexSet.has(id.toHexString())).map((id) => id.toHexString()),
              }
            : {}),
    };
}

export async function buildTeacherGroupDetail(
    domainId: string,
    actor: StaffScopeActor,
    groupId: ObjectId,
    q: string,
    importReport: ImportGroupReport | null,
): Promise<TeacherGroupDetailPayload> {
    const group = await loadReadableTeacherGroup(domainId, actor, groupId, 'detail');
    const isReadonly = group.origin === 'classsignin';
    const query = (q || '').trim();
    const config = getClassSigninConfig();
    const [schools, members, owned, candidates, schoolSynced] = await Promise.all([
        listSchools(domainId),
        listGroupMembers(domainId, groupId),
        listTeacherGroups(domainId, actor._id),
        isReadonly ? Promise.resolve([] as StudentRecord[]) : searchGroupCandidates(group, query),
        config.mode === 'enabled' ? isSchoolSynced(domainId, group.schoolId) : Promise.resolve(false),
    ]);
    const ownedIds = owned.map((item) => item._id);
    const includeSyncMeta = (config.mode === 'enabled' && (config.pushEnabled || schoolSynced)) || hasGroupSyncState(group);

    return {
        group: {
            _id: group._id.toHexString(),
            name: group.name,
            schoolId: group.schoolId.toHexString(),
            schoolName: requireSchoolName(schools, group.schoolId),
            archived: group.archivedAt != null,
            ...(includeSyncMeta
                ? {
                      origin: isReadonly ? 'classsignin' : 'local',
                      readonly: isReadonly,
                      courseName: group.sourceBinding?.courseName ?? null,
                      semester: group.sourceBinding?.semester ?? null,
                      syncToClassSignin: !isReadonly && group.syncToClassSignin === true,
                      lastSyncStatus: isReadonly ? null : (group.lastSyncStatus ?? null),
                      lastSyncedAt: isReadonly ? null : (group.lastSyncedAt ?? null),
                      lastSyncSkippedLocalCount: isReadonly ? null : (group.lastSyncSkippedLocalCount ?? null),
                      schoolSynced,
                      canToggleSync: !isReadonly && config.mode === 'enabled' && config.pushEnabled && schoolSynced,
                  }
                : {}),
        },
        members: members.map((student) => ({
            _id: student._id.toHexString(),
            studentId: student.studentId,
            realName: student.realName,
            bound: isBound(student),
            deletable: !isReadonly && isDeletable(student, actor._id, ownedIds),
        })),
        candidates: candidates.map((student) => ({
            _id: student._id.toHexString(),
            studentId: student.studentId,
            realName: student.realName,
            bound: isBound(student),
        })),
        q: query,
        importReport,
    };
}
