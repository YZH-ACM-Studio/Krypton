/**
 * userBindModel — all CRUD + business operations for krypton-userbind.
 *
 * Exposed on `hydrooj.Model.userbind` via module augmentation in `./types.ts`.
 * Phase 2/3 callers (Vigil integration, exam contest) depend on `lookupStudent`
 * and `claimTemporaryAccount` specifically — those are stable contracts.
 */
import type { Filter } from 'mongodb';
import { localizedErrorText, db, ObjectId, UserModel, ValidationError } from 'hydrooj';
import { bindTokensColl, ensureIndexes, schoolsColl, studentsColl, userGroupsColl } from './db';
import { enqueueGroupPush } from './classsignin/scheduler';
import { getClassSigninConfig, isSchoolSynced, recordGroupDeletionTombstone } from './classsignin/store';
import {
    createGroupFromBoundUsersWithDependencies,
    preflightGroupFromBoundUsersWithDependencies,
    reconcilePlannedGroupFromBoundUsersWithDependencies,
    type BoundUserGroupContext,
    type BoundUserGroupTarget,
    type CreateGroupFromBoundUsersResult,
    type PreflightGroupFromBoundUsersResult,
    type ReconcilePlannedGroupOutcome,
} from './group-export';
import type { ListStudentsFilter } from './student-filter';
import { buildStudentsMongoFilter, escapeRegexLiteral, listStudentsFromCollection } from './student-filter';
import { withStudentWrites } from './student-writes';
import { invalidateUserCacheByUids } from './user-cache';
import { withUserMirrorWrites } from './user-mirror-writes';
import { loadExamRosterUserbindSnapshotWithDependencies } from './exam-roster-source';
import type {
    BindingRequest,
    BindToken,
    BindTokenKind,
    ImportConflictPolicy,
    ImportReport,
    ImportStudentReport,
    ImportStudentRow,
    LookupStudentResult,
    RosterLookupOutcome,
    School,
    SchoolBindToken,
    StudentBindToken,
    StudentRecord,
    UserGroup,
    UserGroupBindToken,
} from './types';

import { deriveEnrollmentYear } from './student-number';

export { deriveEnrollmentYear };
export type { ListStudentsFilter } from './student-filter';

export { ensureIndexes };

function nowDate(): Date {
    return new Date();
}

// ─── Roster validation helpers ────────────────────────────────────────────

/** studentId must be 1-64 chars of letters, digits, dash/underscore/dot. */
const STUDENT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
/** realName: 1-32 trimmed characters. We accept any non-control unicode. */
const REAL_NAME_MAX = 32;

export type RosterRowStatus = 'ok' | 'invalid_id' | 'invalid_name' | 'dup_in_batch' | 'dup_in_school' | 'empty';

export interface ParsedRosterRow {
    line: number;
    raw: string;
    studentId: string;
    realName: string;
    status: RosterRowStatus;
    reason?: string;
}

/** Parse pasted roster text into structured rows + per-row validation status. */
export function parseRosterText(text: string): ParsedRosterRow[] {
    const out: ParsedRosterRow[] = [];
    const seen = new Set<string>();
    const lines = (text || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('#')) continue;
        const parts = trimmed.split(/[\s,;]+/).filter(Boolean);
        const studentId = (parts[0] || '').trim();
        const realName = parts.slice(1).join(' ').trim();
        const row: ParsedRosterRow = {
            line: i + 1,
            raw,
            studentId,
            realName,
            status: 'ok',
        };
        if (!studentId && !realName) {
            row.status = 'empty';
            row.reason = '空行（已跳过）';
        } else if (!STUDENT_ID_RE.test(studentId)) {
            row.status = 'invalid_id';
            row.reason = '学号必须为 1-64 位字母/数字/._-';
        } else if (!realName) {
            row.status = 'invalid_name';
            row.reason = '姓名不能为空';
        } else if (realName.length > REAL_NAME_MAX) {
            row.status = 'invalid_name';
            row.reason = `姓名超过 ${REAL_NAME_MAX} 字符`;
        } else if (seen.has(studentId)) {
            row.status = 'dup_in_batch';
            row.reason = '本批次内已出现该学号';
        } else {
            seen.add(studentId);
        }
        if (row.status === 'empty') continue;
        out.push(row);
    }
    return out;
}

export function isValidStudentId(id: string): boolean {
    return STUDENT_ID_RE.test(id);
}

export function isValidRealName(name: string): boolean {
    const t = (name || '').trim();
    return t.length > 0 && t.length <= REAL_NAME_MAX;
}

export interface AutoBindResult {
    alreadyBound: number;
    autoBound: number;
    autoBindSkipped: Array<{ studentId: string; reason: string }>;
}

function studentMatchKey(studentId: string, realName: string): string {
    return `${studentId}\u0000${realName}`;
}

async function autoBindStudentRecords(
    domainId: string,
    records: StudentRecord[],
    options: { includeNoMatch?: boolean } = {},
): Promise<AutoBindResult> {
    const report: AutoBindResult = {
        alreadyBound: records.filter((r) => !!r.boundUserId).length,
        autoBound: 0,
        autoBindSkipped: [],
    };
    const candidates = records.filter((r) => !r.boundUserId);
    if (candidates.length === 0) return report;

    const studentIds = Array.from(new Set(candidates.map((r) => r.studentId)));
    const users = await UserModel.coll
        .find(
            {
                studentId: { $in: studentIds },
                isVirtual: { $ne: true },
            } as any,
            { projection: { _id: 1, studentId: 1, realName: 1, isVirtual: 1 } },
        )
        .toArray();

    const usersByKey = new Map<string, Array<{ _id: number; studentId?: string; realName?: string }>>();
    for (const user of users) {
        if ((user as any).isVirtual === true) continue;
        const studentId = String(user.studentId || '').trim();
        const realName = String(user.realName || '').trim();
        if (!studentId || !realName) continue;
        const key = studentMatchKey(studentId, realName);
        const bucket = usersByKey.get(key) || [];
        bucket.push({ _id: user._id, studentId, realName });
        usersByKey.set(key, bucket);
    }

    for (const record of candidates) {
        const matches = usersByKey.get(studentMatchKey(record.studentId, record.realName)) || [];
        if (matches.length === 0) {
            if (options.includeNoMatch) {
                report.autoBindSkipped.push({ studentId: record.studentId, reason: '未找到同学号同姓名的 OJ 用户' });
            }
            continue;
        }
        if (matches.length > 1) {
            report.autoBindSkipped.push({ studentId: record.studentId, reason: '匹配到多个同学号同姓名的 OJ 用户' });
            continue;
        }
        const uid = matches[0]._id;
        const conflict = await studentsColl.findOne(
            {
                domainId,
                boundUserId: uid,
                _id: { $ne: record._id },
            } as any,
            { projection: { studentId: 1, realName: 1 } },
        );
        if (conflict) {
            report.autoBindSkipped.push({
                studentId: record.studentId,
                reason: `UID ${uid} 已绑定到 ${conflict.studentId} ${conflict.realName}`,
            });
            continue;
        }

        await withStudentWrites([record._id], async () => {
            const current = await studentsColl.findOneAndUpdate(
                { domainId, _id: record._id, schoolId: record.schoolId, studentId: record.studentId, realName: record.realName, boundUserId: null },
                { $set: { boundUserId: uid, boundAt: nowDate() } },
                { returnDocument: 'after' },
            );
            if (!current) {
                report.autoBindSkipped.push({ studentId: record.studentId, reason: '学生记录或绑定已变更，请刷新后重试' });
                return;
            }
            await writeBoundProfile(current, uid);
            report.autoBound++;
        });
    }
    return report;
}

export async function writeBoundProfile(record: StudentRecord, uid: number) {
    await withUserMirrorWrites([uid], async () => {
        await UserModel.coll.updateOne(
            { _id: uid },
            {
                $set: { studentId: record.studentId, realName: record.realName, boundStudentRecordId: record._id },
                $addToSet: {
                    parentSchoolId: record.schoolId,
                    ...(record.groupIds.length ? { parentUserGroupId: { $each: record.groupIds } } : {}),
                },
            },
        );
        await invalidateUserCacheByUids([uid], record.domainId);
    });
}

// ─── Schools ──────────────────────────────────────────────────────────────

export async function createSchool(domainId: string, name: string, createdBy: number): Promise<School> {
    name = name.trim();
    if (!name) throw new ValidationError('name');
    const doc: School = {
        _id: new ObjectId(),
        domainId,
        name,
        createdAt: nowDate(),
        createdBy,
    };
    try {
        await schoolsColl.insertOne(doc);
    } catch (e: any) {
        if (e?.code === 11000) throw new ValidationError('name', null, localizedErrorText`School name already exists in this domain`);
        throw e;
    }
    return doc;
}

export async function listSchools(domainId: string): Promise<School[]> {
    return await schoolsColl.find({ domainId }).sort({ createdAt: -1 }).toArray();
}

export async function getSchool(domainId: string, id: ObjectId): Promise<School | null> {
    return await schoolsColl.findOne({ domainId, _id: id });
}

export async function updateSchool(domainId: string, id: ObjectId, patch: { name?: string }): Promise<void> {
    const setOps: Partial<School> = {};
    if (typeof patch.name === 'string') {
        const name = patch.name.trim();
        if (!name) throw new ValidationError('name', null, localizedErrorText`学校名称不能为空`);
        setOps.name = name;
    }
    if (Object.keys(setOps).length === 0) return;
    try {
        await schoolsColl.updateOne({ domainId, _id: id }, { $set: setOps });
    } catch (e: any) {
        if (e?.code === 11000) throw new ValidationError('name', null, localizedErrorText`该域中已存在同名学校`);
        throw e;
    }
}

export async function deleteSchool(domainId: string, id: ObjectId): Promise<void> {
    const studentCount = await studentsColl.countDocuments({ domainId, schoolId: id });
    if (studentCount > 0) {
        throw new ValidationError('school', null, localizedErrorText`Cannot delete school: ${studentCount} student record(s) still belong to it`);
    }
    const groupCount = await userGroupsColl.countDocuments({ domainId, schoolId: id });
    if (groupCount > 0) {
        throw new ValidationError('school', null, localizedErrorText`Cannot delete school: ${groupCount} user group(s) still belong to it`);
    }
    await schoolsColl.deleteOne({ domainId, _id: id });
}

export async function addSchoolStaff(domainId: string, schoolId: ObjectId, uid: number): Promise<void> {
    const school = await schoolsColl.findOne({ domainId, _id: schoolId });
    if (!school) throw new ValidationError('schoolId', null, localizedErrorText`School not found`);
    await schoolsColl.updateOne({ domainId, _id: schoolId }, { $addToSet: { staffUids: uid } as any });
}

export async function removeSchoolStaff(domainId: string, schoolId: ObjectId, uid: number): Promise<void> {
    await schoolsColl.updateOne({ domainId, _id: schoolId }, { $pull: { staffUids: uid } as any });
}

// ─── UserGroups ───────────────────────────────────────────────────────────

export interface CopyGroupToLocalOptions {
    name?: string;
    ownerUid?: number;
    syncToClassSignin?: boolean;
}

export function isClassSigninReadonlyGroup(group: Pick<UserGroup, 'origin'> | null | undefined): boolean {
    return group?.origin === 'classsignin';
}

function assertLocalGroupMutable(group: Pick<UserGroup, 'origin'> | null | undefined, actionLabel: string): void {
    if (group?.origin === 'classsignin') {
        throw new ValidationError('groupId', null, localizedErrorText`来自签到系统的用户组为只读，无法${actionLabel}`);
    }
}

async function isPushPendingEligible(
    domainId: string,
    group: Pick<UserGroup, 'schoolId' | 'ownerUid' | 'syncToClassSignin' | 'lastSyncedRevision'>,
): Promise<boolean> {
    const config = getClassSigninConfig();
    if (config.mode !== 'enabled' || !config.pushEnabled) return false;
    const isTeacherGroup = group.ownerUid !== undefined && group.ownerUid !== null;
    const pushTarget = !isTeacherGroup || group.syncToClassSignin === true || (group.lastSyncedRevision ?? 0) > 0;
    if (!pushTarget) return false;
    return isSchoolSynced(domainId, group.schoolId);
}

export async function bumpLocalGroupRevision(
    domainId: string,
    group: UserGroup,
    extra: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> } = {},
): Promise<void> {
    const markPending = await isPushPendingEligible(domainId, group);
    const $set: Record<string, unknown> = {
        ...(extra.$set || {}),
        ...(markPending ? { lastSyncStatus: 'pending', lastSyncError: null } : {}),
    };
    const update: Record<string, unknown> = {};
    if (group.syncRevision === undefined) {
        // Legacy groups without syncRevision default to revision 1 during the initial push CAS;
        // jump straight to >= 2 so an in-flight push cannot mistake this edit for revision 1.
        $set.syncRevision = Math.max(1, group.lastSyncedRevision ?? 0) + 1;
    } else {
        update.$inc = { syncRevision: 1 };
    }
    if (Object.keys($set).length > 0) update.$set = $set;
    if (extra.$unset && Object.keys(extra.$unset).length > 0) update.$unset = extra.$unset;
    await userGroupsColl.updateOne({ domainId, _id: group._id }, update as any);
    enqueueGroupPush(domainId, group._id);
}

export async function createUserGroup(
    domainId: string,
    schoolId: ObjectId,
    name: string,
    createdBy: number,
    groupId = new ObjectId(),
    options: { ownerUid?: number; syncToClassSignin?: boolean; deferPush?: boolean } = {},
): Promise<UserGroup> {
    name = name.trim();
    if (!name) throw new ValidationError('name');
    const school = await schoolsColl.findOne({ domainId, _id: schoolId });
    if (!school) throw new ValidationError('schoolId', null, localizedErrorText`School not found`);
    const doc: UserGroup = {
        _id: groupId,
        domainId,
        schoolId,
        name,
        createdAt: nowDate(),
        createdBy,
        origin: 'local',
        syncRevision: 1,
    };
    if (options.ownerUid !== undefined) doc.ownerUid = options.ownerUid;
    if (options.syncToClassSignin !== undefined) doc.syncToClassSignin = Boolean(options.syncToClassSignin);
    if (await isPushPendingEligible(domainId, doc)) {
        doc.lastSyncStatus = 'pending';
    }
    try {
        await userGroupsColl.insertOne(doc);
    } catch (e: any) {
        if (e?.code === 11000) throw new ValidationError('name', null, localizedErrorText`Group name already exists in this school`);
        throw e;
    }
    if (!options.deferPush) enqueueGroupPush(domainId, doc._id);
    return doc;
}

export async function preflightGroupFromBoundUsers(
    domainId: string,
    name: string,
    targets: BoundUserGroupTarget[],
): Promise<PreflightGroupFromBoundUsersResult> {
    return preflightGroupFromBoundUsersWithDependencies(domainId, name, targets, {
        findStudents: async (targetDomainId, userIds) => studentsColl.find({ domainId: targetDomainId, boundUserId: { $in: userIds } }).toArray(),
        findExistingUserIds: async (userIds) => {
            const users = await UserModel.coll.find({ _id: { $in: userIds } } as any, { projection: { _id: 1 } }).toArray();
            return users.map((user) => user._id);
        },
        schoolExists: async (targetDomainId, schoolId) =>
            Boolean(await schoolsColl.findOne({ domainId: targetDomainId, _id: schoolId }, { projection: { _id: 1 } })),
        findConflictingLocalGroup: async (targetDomainId, schoolId, groupName) =>
            userGroupsColl.findOne(
                { domainId: targetDomainId, schoolId, name: groupName, origin: { $ne: 'classsignin' } },
                { projection: { _id: 1, name: 1 } },
            ),
    });
}

export async function reconcilePlannedGroupFromBoundUsers(
    domainId: string,
    plannedGroupId: ObjectId,
    expectedSchoolId: ObjectId,
    expectedName: string,
    expectedActorUid: number,
    targets: BoundUserGroupTarget[],
    context: BoundUserGroupContext,
    recordSuccess: (result: CreateGroupFromBoundUsersResult) => Promise<void>,
): Promise<ReconcilePlannedGroupOutcome> {
    return reconcilePlannedGroupFromBoundUsersWithDependencies(
        domainId,
        plannedGroupId,
        expectedSchoolId,
        expectedName,
        expectedActorUid,
        targets,
        context,
        {
            findStudents: async (targetDomainId, userIds) => studentsColl.find({ domainId: targetDomainId, boundUserId: { $in: userIds } }).toArray(),
            findExistingUserIds: async (userIds) => {
                const users = await UserModel.coll.find({ _id: { $in: userIds } } as any, { projection: { _id: 1 } }).toArray();
                return users.map((user) => user._id);
            },
            getGroup: async (targetDomainId, groupId) => userGroupsColl.findOne({ domainId: targetDomainId, _id: groupId }),
            countTotalStudentMembership: (targetDomainId, groupId) => studentsColl.countDocuments({ domainId: targetDomainId, groupIds: groupId }),
            addStudentMembership: async (targetDomainId, schoolId, recordIds, userIds, groupId) => {
                const result = await studentsColl.updateMany(
                    {
                        domainId: targetDomainId,
                        schoolId,
                        _id: { $in: recordIds },
                        boundUserId: { $in: userIds },
                    },
                    { $addToSet: { groupIds: groupId } as any },
                );
                return result.matchedCount;
            },
            addUserMembership: async (userIds, groupId) => {
                if (!userIds.length) return 0;
                return withUserMirrorWrites(userIds, async () => {
                    const result = await UserModel.coll.updateMany({ _id: { $in: userIds } } as any, { $addToSet: { parentUserGroupId: groupId as any } });
                    if (result.matchedCount > 0) await invalidateUserCacheByUids(userIds, domainId);
                    return result.matchedCount;
                });
            },
            countStudentMembership: (targetDomainId, recordIds, groupId) =>
                studentsColl.countDocuments({ domainId: targetDomainId, _id: { $in: recordIds }, groupIds: groupId }),
            countUserMembership: (userIds, groupId) => UserModel.coll.countDocuments({ _id: { $in: userIds }, parentUserGroupId: groupId } as any),
            onGroupRepaired: async (targetDomainId, group, operationId) => {
                const nextRevision = group.syncRevision === undefined ? Math.max(1, group.lastSyncedRevision ?? 0) + 1 : group.syncRevision + 1;
                const setFields: Record<string, unknown> = { reconcileRevision: nextRevision };
                if (operationId) setFields.reconcileOperationId = operationId;
                await bumpLocalGroupRevision(targetDomainId, group, {
                    $set: setFields,
                    ...(operationId ? {} : { $unset: { reconcileOperationId: '' } }),
                });
            },
            recordSuccess,
            logError: (message, logContext) => console.error(message, logContext),
        },
    );
}

export async function createGroupFromBoundUsers(
    domainId: string,
    name: string,
    createdBy: number,
    targets: BoundUserGroupTarget[],
    context: BoundUserGroupContext,
    recordSuccess: (result: CreateGroupFromBoundUsersResult) => Promise<void>,
): Promise<CreateGroupFromBoundUsersResult> {
    return createGroupFromBoundUsersWithDependencies(domainId, name, createdBy, targets, context, {
        findStudents: async (targetDomainId, userIds) => studentsColl.find({ domainId: targetDomainId, boundUserId: { $in: userIds } }).toArray(),
        findExistingUserIds: async (userIds) => {
            const users = await UserModel.coll.find({ _id: { $in: userIds } } as any, { projection: { _id: 1 } }).toArray();
            return users.map((user) => user._id);
        },
        createGroup: (targetDomainId, schoolId, groupName, actorUid, groupId) =>
            createUserGroup(targetDomainId, schoolId, groupName, actorUid, groupId, { deferPush: true }),
        addStudentMembership: async (targetDomainId, schoolId, recordIds, userIds, groupId) => {
            const result = await studentsColl.updateMany(
                {
                    domainId: targetDomainId,
                    schoolId,
                    _id: { $in: recordIds },
                    boundUserId: { $in: userIds },
                },
                { $addToSet: { groupIds: groupId } as any },
            );
            return result.matchedCount;
        },
        addUserMembership: async (userIds, groupId) => {
            if (!userIds.length) return 0;
            return withUserMirrorWrites(userIds, async () => {
                const result = await UserModel.coll.updateMany({ _id: { $in: userIds } } as any, { $addToSet: { parentUserGroupId: groupId as any } });
                if (result.matchedCount > 0) await invalidateUserCacheByUids(userIds, domainId);
                return result.matchedCount;
            });
        },
        countStudentMembership: (targetDomainId, recordIds, groupId) =>
            studentsColl.countDocuments({ domainId: targetDomainId, _id: { $in: recordIds }, groupIds: groupId }),
        countUserMembership: (userIds, groupId) => UserModel.coll.countDocuments({ _id: { $in: userIds }, parentUserGroupId: groupId } as any),
        onGroupPopulated: async (targetDomainId, group) => {
            enqueueGroupPush(targetDomainId, group._id);
        },
        recordSuccess,
        removeStudentMembership: async (targetDomainId, recordIds, groupId) => {
            await studentsColl.updateMany({ domainId: targetDomainId, _id: { $in: recordIds } }, { $pull: { groupIds: groupId } as any });
        },
        removeUserMembership: (userIds, groupId) => removeBoundGroupMembership(userIds, groupId, domainId),
        deleteGroup: async (targetDomainId, groupId) => {
            const result = await userGroupsColl.deleteOne({ domainId: targetDomainId, _id: groupId });
            return result.deletedCount === 1;
        },
        logError: (message, logContext) => console.error(message, logContext),
    });
}

export async function listUserGroups(domainId: string, schoolId?: ObjectId): Promise<UserGroup[]> {
    const filter: Filter<UserGroup> = { domainId };
    if (schoolId) filter.schoolId = schoolId;
    return await userGroupsColl.find(filter).sort({ createdAt: -1 }).toArray();
}

export async function getUserGroup(domainId: string, id: ObjectId): Promise<UserGroup | null> {
    return await userGroupsColl.findOne({ domainId, _id: id });
}

export async function updateUserGroup(domainId: string, id: ObjectId, patch: { name?: string }): Promise<void> {
    const group = await userGroupsColl.findOne({ domainId, _id: id });
    assertLocalGroupMutable(group, '重命名或修改');
    const setOps: Partial<UserGroup> = {};
    if (typeof patch.name === 'string') {
        const name = patch.name.trim();
        if (!name) throw new ValidationError('name', null, localizedErrorText`用户组名称不能为空`);
        setOps.name = name;
    }
    if (Object.keys(setOps).length === 0) return;
    try {
        if (group) {
            await bumpLocalGroupRevision(domainId, group, { $set: setOps });
        } else {
            await userGroupsColl.updateOne({ domainId, _id: id }, { $set: setOps });
        }
    } catch (e: any) {
        if (e?.code === 11000) throw new ValidationError('name', null, localizedErrorText`该学校中已存在同名用户组`);
        throw e;
    }
}

/**
 * Archive (soft-delete) a user group — PLAN 2026-07-02 §9. Archived groups
 * keep all student membership intact (history stays queryable); pickers
 * render them grayed under an "已归档" section, and only archived groups can
 * be permanently deleted.
 */
export async function archiveUserGroup(domainId: string, id: ObjectId): Promise<void> {
    const group = await userGroupsColl.findOne({ domainId, _id: id });
    assertLocalGroupMutable(group, '归档');
    if (!group) return;
    await bumpLocalGroupRevision(domainId, group, { $set: { archivedAt: nowDate() } });
}

export async function unarchiveUserGroup(domainId: string, id: ObjectId): Promise<void> {
    const group = await userGroupsColl.findOne({ domainId, _id: id });
    assertLocalGroupMutable(group, '取消归档');
    if (!group) return;
    await bumpLocalGroupRevision(domainId, group, { $unset: { archivedAt: '' } });
}

/**
 * Permanent delete with PTA-style guard rails: the group must be archived
 * first, must have no remaining members, and must not be referenced by any
 * task graph or course audience. Throws ValidationError listing the blocker.
 */
export async function deleteUserGroup(domainId: string, id: ObjectId): Promise<void> {
    const group = await userGroupsColl.findOne({ domainId, _id: id });
    if (!group) return;
    assertLocalGroupMutable(group, '删除');
    if (!group.archivedAt) {
        throw new ValidationError('groupId', null, localizedErrorText`请先归档该用户组，只有已归档的用户组才能永久删除`);
    }
    const memberCount = await studentsColl.countDocuments({ domainId, groupIds: id });
    if (memberCount > 0) {
        throw new ValidationError('groupId', null, localizedErrorText`该用户组仍有 ${memberCount} 名成员，请先移除全部成员`);
    }
    // References that would dangle: task graphs store the group as a hex
    // string in node params; task访问范围 (TaskDoc.access) stores it as an
    // ObjectId; courses/trainings via courseGroupIds; contests/homework via
    // participantGroupIds. Query raw collections to avoid cross-plugin
    // import cycles.
    const hex = id.toHexString();
    const [taskRefs, courseRefs, contestRefs, collectRefs, redemptionRefs] = await Promise.all([
        // $or 保证同一任务的图节点 + 可见范围双引用只计一次。
        db.collection('tasks.tasks' as any).countDocuments({
            domainId,
            $or: [{ 'graph.nodes.params.targetId': hex }, { 'access.type': 'user_group', 'access.targetId': id }],
        }),
        db.collection('document' as any).countDocuments({
            domainId,
            docType: 40,
            $or: [{ courseGroupIds: id }, { 'problemSetAudience.groupIds': id }],
        }),
        db.collection('document' as any).countDocuments({
            domainId,
            docType: 30,
            $or: [{ participantGroupIds: id }, { 'setConfig.settings.authorization.groups.groupId': hex }],
        }),
        db.collection('collect.requests' as any).countDocuments({ domainId, groupIds: id }),
        db.collection('redemption.batches' as any).countDocuments({ domainId, allowedGroupIds: hex }),
    ]);
    if (taskRefs > 0) {
        throw new ValidationError('groupId', null, localizedErrorText`该用户组被 ${taskRefs} 个任务引用（图节点或可见范围），请先在任务中移除`);
    }
    if (courseRefs > 0) {
        throw new ValidationError('groupId', null, localizedErrorText`该用户组被 ${courseRefs} 门课程引用，请先在课程中移除`);
    }
    if (contestRefs > 0) {
        throw new ValidationError('groupId', null, localizedErrorText`该用户组被 ${contestRefs} 个比赛/作业的参赛范围引用，请先在其中移除`);
    }
    if (collectRefs > 0) {
        throw new ValidationError('groupId', null, localizedErrorText`该用户组被 ${collectRefs} 个文件收集引用，请先在其中移除`);
    }
    if (redemptionRefs > 0) {
        throw new ValidationError('groupId', null, localizedErrorText`该用户组被 ${redemptionRefs} 个兑换码批次引用，请先在其中移除`);
    }
    const lastSyncedRevision = group.lastSyncedRevision ?? 0;
    const syncRev = group.syncRevision ?? 1;
    const needsTombstone = lastSyncedRevision > 0 && (syncRev > lastSyncedRevision || group.lastSyncStatus !== 'synced');
    if (needsTombstone) {
        await recordGroupDeletionTombstone(domainId, group);
    }
    // Clean up group invite tokens (ephemeral), then the group itself.
    await bindTokensColl.deleteMany({ domainId, kind: 'user_group', userGroupId: id } as any);
    const delRes = await userGroupsColl.deleteOne({ domainId, _id: id });
    if (needsTombstone && delRes.deletedCount === 1) {
        enqueueGroupPush(domainId, id);
    }
}

export async function setGroupSyncToClassSignin(domainId: string, groupId: ObjectId, enabled: boolean): Promise<UserGroup> {
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    if (!group) throw new ValidationError('groupId', null, localizedErrorText`用户组不存在`);
    assertLocalGroupMutable(group, '修改同步设置');
    if (group.ownerUid === undefined || group.ownerUid === null) {
        throw new ValidationError('groupId', null, localizedErrorText`学校用户组默认随学校同步，无需单独切换`);
    }
    const nextGroup: UserGroup = { ...group, syncToClassSignin: Boolean(enabled) };
    await bumpLocalGroupRevision(domainId, nextGroup, { $set: { syncToClassSignin: Boolean(enabled) } });
    return (await userGroupsColl.findOne({ domainId, _id: groupId })) ?? nextGroup;
}

async function nextCopyGroupName(domainId: string, schoolId: ObjectId, sourceName: string): Promise<string> {
    const base = sourceName.trim().slice(0, 110) || '用户组';
    const existing = await userGroupsColl.find({ domainId, schoolId }).toArray();
    const takenLocal = new Set(
        existing
            .filter((g) => g.origin !== 'classsignin')
            .map((g) => g.name),
    );
    const firstCandidate = `${base}（副本）`;
    if (!takenLocal.has(firstCandidate)) return firstCandidate;
    for (let index = 2; index < 1000; index++) {
        const candidate = `${base}（副本 ${index}）`;
        if (!takenLocal.has(candidate)) return candidate;
    }
    return `${base.slice(0, 96)}（副本 ${Date.now()}）`;
}

export async function copyGroupToLocal(
    domainId: string,
    sourceGroupId: ObjectId,
    actorUid: number,
    options: CopyGroupToLocalOptions = {},
): Promise<UserGroup> {
    const source = await userGroupsColl.findOne({ domainId, _id: sourceGroupId });
    if (!source) throw new ValidationError('groupId', null, localizedErrorText`用户组不存在`);
    let targetName: string;
    if (options.name !== undefined) {
        targetName = options.name.trim();
        if (!targetName) throw new ValidationError('name', null, localizedErrorText`用户组名称不能为空`);
    } else {
        targetName = await nextCopyGroupName(domainId, source.schoolId, source.name);
    }
    const created = await createUserGroup(domainId, source.schoolId, targetName, actorUid, new ObjectId(), {
        ownerUid: options.ownerUid,
        syncToClassSignin: options.syncToClassSignin,
        deferPush: true,
    });
    const members = await studentsColl
        .find({ domainId, schoolId: source.schoolId, groupIds: source._id }, { projection: { _id: 1 } })
        .toArray();
    if (members.length > 0) {
        await assignStudentsToGroup(
            domainId,
            created._id,
            members.map((m) => m._id),
        );
    } else {
        enqueueGroupPush(domainId, created._id);
    }
    return (await userGroupsColl.findOne({ domainId, _id: created._id })) ?? created;
}

export async function setGroupTeacherAttachable(domainId: string, groupId: ObjectId, value: boolean): Promise<void> {
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    if (!group) throw new ValidationError('groupId', null, localizedErrorText`用户组不存在`);
    assertLocalGroupMutable(group, '修改开放状态');
    if (group.ownerUid !== undefined) {
        throw new ValidationError('groupId', null, localizedErrorText`老师的用户组不需要开放给老师使用`);
    }
    if (value === true) {
        await userGroupsColl.updateOne({ domainId, _id: groupId }, { $set: { teacherAttachable: true } });
    } else {
        await userGroupsColl.updateOne({ domainId, _id: groupId }, { $unset: { teacherAttachable: '' } });
    }
}

export async function setGroupOwner(domainId: string, groupId: ObjectId, ownerUid: number): Promise<void> {
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    assertLocalGroupMutable(group, '转移所有者');
    if (!group) return;
    await bumpLocalGroupRevision(domainId, { ...group, ownerUid }, { $set: { ownerUid }, $unset: { teacherAttachable: '' } });
}

export async function clearGroupOwner(domainId: string, groupId: ObjectId): Promise<void> {
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    assertLocalGroupMutable(group, '清除所有者');
    if (!group) return;
    const nextGroup = { ...group };
    delete nextGroup.ownerUid;
    await bumpLocalGroupRevision(domainId, nextGroup, { $unset: { ownerUid: '' } });
}

export async function listTeacherGroups(domainId: string, ownerUid: number): Promise<UserGroup[]> {
    return await userGroupsColl.find({ domainId, ownerUid }).sort({ name: 1 }).toArray();
}

// ─── Student records ──────────────────────────────────────────────────────

export async function importStudents(
    domainId: string,
    schoolId: ObjectId,
    rows: ImportStudentRow[],
    createdBy: number,
): Promise<ImportStudentReport> {
    const school = await schoolsColl.findOne({ domainId, _id: schoolId });
    if (!school) throw new ValidationError('schoolId', null, localizedErrorText`School not found`);
    if (await isSchoolSynced(domainId, schoolId)) {
        throw new ValidationError(
            'schoolId',
            null,
            localizedErrorText`该学校已开启签到系统同步，请在签到系统中维护学生名册，OJ 端已关闭手工新增/导入学生`,
        );
    }

    const report: ImportStudentReport = {
        inserted: 0,
        duplicates: [],
        alreadyBound: 0,
        autoBound: 0,
        autoBindSkipped: [],
    };
    if (rows.length === 0) return report;

    // Pre-check existing studentIds within this school.
    const existingRecords = await studentsColl.find({ domainId, schoolId, studentId: { $in: rows.map((r) => r.studentId) } }).toArray();
    const existingByStudentId = new Map(existingRecords.map((d) => [d.studentId, d]));

    const docs: StudentRecord[] = [];
    const autoBindCandidates: StudentRecord[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const studentId = (row.studentId || '').trim();
        const realName = (row.realName || '').trim();
        if (!studentId || !realName) {
            report.duplicates.push({ studentId, reason: '学号或姓名为空' });
            continue;
        }
        if (!isValidStudentId(studentId)) {
            report.duplicates.push({ studentId, reason: '学号格式非法（1-64 位字母/数字/._-）' });
            continue;
        }
        if (!isValidRealName(realName)) {
            report.duplicates.push({ studentId, reason: `姓名为空或超过 ${REAL_NAME_MAX} 字符` });
            continue;
        }
        if (seen.has(studentId)) {
            report.duplicates.push({ studentId, reason: '本批次内重复' });
            continue;
        }
        seen.add(studentId);
        const existing = existingByStudentId.get(studentId);
        if (existing) {
            if (existing.realName === realName) autoBindCandidates.push(existing);
            report.duplicates.push({
                studentId,
                reason: existing.realName === realName ? '该学校已存在同学号' : `该学校已存在同学号（库内"${existing.realName}"）`,
            });
            continue;
        }
        docs.push({
            _id: new ObjectId(),
            domainId,
            schoolId,
            studentId,
            realName,
            groupIds: [],
            boundUserId: null,
            boundAt: null,
            enrollmentYear: deriveEnrollmentYear(studentId),
            createdAt: nowDate(),
            createdBy,
        });
    }

    if (docs.length > 0) {
        await studentsColl.insertMany(docs);
        autoBindCandidates.push(...docs);
        report.inserted = docs.length;
    }
    const autoBindReport = await autoBindStudentRecords(domainId, autoBindCandidates);
    report.alreadyBound = autoBindReport.alreadyBound;
    report.autoBound = autoBindReport.autoBound;
    report.autoBindSkipped = autoBindReport.autoBindSkipped;
    return report;
}

export interface SearchBindableUserResult {
    _id: number;
    uname?: string;
    studentId: string;
    realName: string;
    boundUserId: number;
}

export async function searchBindableUsers(domainId: string, schoolId: ObjectId, query: string, limit = 50): Promise<SearchBindableUserResult[]> {
    const school = await schoolsColl.findOne({ domainId, _id: schoolId });
    if (!school) throw new ValidationError('schoolId', null, localizedErrorText`School not found`);
    const q = (query || '').trim();
    if (!q) return [];
    const regex = new RegExp(escapeRegexLiteral(q), 'i');
    const users = await UserModel.coll
        .find(
            {
                isVirtual: { $ne: true },
                studentId: { $exists: true, $ne: '' },
                realName: { $exists: true, $ne: '' },
                $or: [{ studentId: { $regex: regex } }, { realName: { $regex: regex } }, { uname: { $regex: regex } }],
            } as any,
            { projection: { _id: 1, uname: 1, studentId: 1, realName: 1, isVirtual: 1 } },
        )
        .limit(limit)
        .toArray();
    return users
        .filter((u: any) => u.isVirtual !== true)
        .map((u: any) => ({
        _id: u._id,
        uname: u.uname,
        studentId: u.studentId,
        realName: u.realName,
        boundUserId: u._id,
    }));
}

export async function importUsersToSchool(domainId: string, schoolId: ObjectId, userIds: number[], createdBy: number): Promise<ImportStudentReport> {
    const school = await schoolsColl.findOne({ domainId, _id: schoolId });
    if (!school) throw new ValidationError('schoolId', null, localizedErrorText`School not found`);
    if (await isSchoolSynced(domainId, schoolId)) {
        throw new ValidationError(
            'schoolId',
            null,
            localizedErrorText`该学校已开启签到系统同步，请在签到系统中维护学生名册，OJ 端已关闭手工新增/导入学生`,
        );
    }
    const report: ImportStudentReport = {
        inserted: 0,
        duplicates: [],
        alreadyBound: 0,
        autoBound: 0,
        autoBindSkipped: [],
    };
    const uniqueUserIds = Array.from(new Set(userIds.filter((id) => Number.isSafeInteger(id) && id > 0)));
    if (uniqueUserIds.length === 0) return report;

    const users = await UserModel.coll
        .find({ _id: { $in: uniqueUserIds }, isVirtual: { $ne: true } } as any, { projection: { _id: 1, studentId: 1, realName: 1, isVirtual: 1 } })
        .toArray();
    const docs: StudentRecord[] = [];
    const autoBindCandidates: StudentRecord[] = [];
    const seenStudentIds = new Set<string>();

    for (const user of users as any[]) {
        if (user.isVirtual === true) continue;
        const studentId = String(user.studentId || '').trim();
        const realName = String(user.realName || '').trim();
        if (!studentId || !realName) {
            report.duplicates.push({ studentId: studentId || `UID ${user._id}`, reason: '该用户缺少学号或姓名' });
            continue;
        }
        if (!isValidStudentId(studentId) || !isValidRealName(realName)) {
            report.duplicates.push({ studentId, reason: '该用户的学号或姓名格式非法' });
            continue;
        }
        if (seenStudentIds.has(studentId)) {
            report.duplicates.push({ studentId, reason: '本次选择中学号重复' });
            continue;
        }
        seenStudentIds.add(studentId);

        const existing = await studentsColl.findOne({ domainId, schoolId, studentId });
        if (existing) {
            if (existing.realName !== realName) {
                report.duplicates.push({
                    studentId,
                    reason: `已存在记录但姓名不一致（库内"${existing.realName}"）`,
                });
                continue;
            }
            autoBindCandidates.push(existing);
            report.duplicates.push({ studentId, reason: '该学校已存在同学号' });
            continue;
        }

        docs.push({
            _id: new ObjectId(),
            domainId,
            schoolId,
            studentId,
            realName,
            groupIds: [],
            boundUserId: null,
            boundAt: null,
            enrollmentYear: deriveEnrollmentYear(studentId),
            createdAt: nowDate(),
            createdBy,
        });
    }

    if (docs.length > 0) {
        await studentsColl.insertMany(docs);
        report.inserted = docs.length;
        autoBindCandidates.push(...docs);
    }
    const autoBindReport = await autoBindStudentRecords(domainId, autoBindCandidates);
    report.alreadyBound = autoBindReport.alreadyBound;
    report.autoBound = autoBindReport.autoBound;
    report.autoBindSkipped = autoBindReport.autoBindSkipped;
    return report;
}

/**
 * Import roster rows directly into a user group: creates any missing student
 * records in the group's parent school AND adds them all (existing + new) to
 * the group. Returns rich report: how many created, how many attached, how
 * many were already group members, how many failed validation.
 */
export interface ImportGroupReport {
    /** Newly created student records in the parent school. */
    created: number;
    /** Existing students that got added to the group. */
    attached: number;
    /** Students that were already members (no-op). */
    alreadyMember: number;
    /** Failed validation, per row. */
    failed: Array<{ studentId: string; reason: string }>;
    /** Existing OJ accounts that were matched exactly and bound while importing. */
    autoBound: number;
    /** Student records that were already bound before this import. */
    alreadyBound: number;
    /** Exact-match OJ accounts that could not be auto-bound. */
    autoBindSkipped: Array<{ studentId: string; reason: string }>;
}

async function attachGroupMembers(group: UserGroup, selected: Pick<StudentRecord, '_id' | 'studentId'>[]) {
    const members: StudentRecord[] = [];
    const failed: ImportGroupReport['failed'] = [];
    if (!selected.length) return { members, failed, attached: 0, alreadyMember: 0 };

    const ids = selected.map((row) => row._id);
    return withStudentWrites(ids, async () => {
        const filter = { domainId: group.domainId, _id: { $in: ids } };
        const { matchedCount, modifiedCount } = await studentsColl.updateMany(
            { ...filter, schoolId: group.schoolId },
            { $addToSet: { groupIds: group._id } },
        );

        // Re-read membership and binding together so skipped rows never reach the account mirror.
        const records = await studentsColl.find(filter).toArray();
        const byId = new Map(records.map((row) => [row._id.toHexString(), row]));
        for (const { _id, studentId } of selected) {
            const row = byId.get(_id.toHexString());
            if (!row) failed.push({ studentId, reason: '未找到学生记录' });
            else if (!row.schoolId.equals(group.schoolId)) failed.push({ studentId, reason: '学生不属于该用户组所在学校' });
            else if (row.groupIds.some((id) => id.equals(group._id))) members.push(row);
        }
        if (members.length !== matchedCount) {
            throw new ValidationError('student', null, localizedErrorText`学生记录刚刚被修改，请刷新后重试`);
        }
        const uids = members.map((row) => row.boundUserId).filter((uid): uid is number => typeof uid === 'number');
        if (uids.length) {
            await withUserMirrorWrites(uids, async () => {
                await UserModel.coll.updateMany({ _id: { $in: uids } }, { $addToSet: { parentUserGroupId: group._id } });
                await invalidateUserCacheByUids(uids, group.domainId);
            });
        }
        return { members, failed, attached: modifiedCount, alreadyMember: matchedCount - modifiedCount };
    });
}

export async function importStudentsToGroup(
    domainId: string,
    groupId: ObjectId,
    rows: ImportStudentRow[],
    createdBy: number,
): Promise<ImportGroupReport> {
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    if (!group) throw new ValidationError('groupId', null, localizedErrorText`用户组不存在`);
    assertLocalGroupMutable(group, '导入成员');
    if (group.archivedAt) throw new ValidationError('groupId', null, localizedErrorText`该用户组已归档，无法导入成员`);
    const schoolId = group.schoolId;
    const schoolSynced = await isSchoolSynced(domainId, schoolId);

    const report: ImportGroupReport = {
        created: 0,
        attached: 0,
        alreadyMember: 0,
        failed: [],
        autoBound: 0,
        alreadyBound: 0,
        autoBindSkipped: [],
    };
    if (rows.length === 0) return report;

    // Look up existing students by studentId within this school in one shot.
    const studentIds = rows.map((r) => (r.studentId || '').trim()).filter(Boolean);
    const existingRecords = await studentsColl
        .find({
            domainId,
            schoolId,
            studentId: { $in: studentIds },
        })
        .toArray();
    const existingByStudentId = new Map(existingRecords.map((r) => [r.studentId, r]));

    const toCreate: StudentRecord[] = [];
    const toAttach: StudentRecord[] = [];
    const seen = new Set<string>();

    for (const row of rows) {
        const studentId = (row.studentId || '').trim();
        const realName = (row.realName || '').trim();
        if (!studentId || !realName) {
            report.failed.push({ studentId, reason: '学号或姓名为空' });
            continue;
        }
        if (!isValidStudentId(studentId)) {
            report.failed.push({ studentId, reason: '学号格式非法' });
            continue;
        }
        if (!isValidRealName(realName)) {
            report.failed.push({ studentId, reason: '姓名格式非法' });
            continue;
        }
        if (seen.has(studentId)) {
            report.failed.push({ studentId, reason: '本批次内重复' });
            continue;
        }
        seen.add(studentId);

        const existing = existingByStudentId.get(studentId);
        if (existing) {
            if (existing.realName !== realName) {
                report.failed.push({
                    studentId,
                    reason: `已存在记录但姓名不一致（库内"${existing.realName}"）`,
                });
                continue;
            }
            toAttach.push(existing);
        } else if (schoolSynced) {
            report.failed.push({
                studentId,
                reason: '该学校已开启签到系统同步，未在花名册中找到该学生（仅支持关联已有学生）',
            });
        } else {
            toCreate.push({
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId,
                realName,
                groupIds: [groupId],
                boundUserId: null,
                boundAt: null,
                enrollmentYear: deriveEnrollmentYear(studentId),
                createdAt: nowDate(),
                createdBy,
            });
            report.created++;
        }
    }

    if (toCreate.length > 0) await studentsColl.insertMany(toCreate);
    const result = await attachGroupMembers(group, toAttach);
    report.attached = result.attached;
    report.alreadyMember = result.alreadyMember;
    report.failed.push(...result.failed);
    if (toCreate.length > 0 || result.attached > 0) {
        await bumpLocalGroupRevision(domainId, group);
    }
    const autoBindReport = await autoBindStudentRecords(domainId, [...result.members, ...toCreate]);
    report.autoBound = autoBindReport.autoBound;
    report.alreadyBound = autoBindReport.alreadyBound;
    report.autoBindSkipped = autoBindReport.autoBindSkipped;
    return report;
}

export interface RetryGroupAutoBindReport {
    unboundScanned: number;
    alreadyBound: number;
    autoBound: number;
    autoBindSkipped: Array<{ studentId: string; reason: string }>;
}

export async function retryAutoBindStudentsInGroup(domainId: string, groupId: ObjectId): Promise<RetryGroupAutoBindReport> {
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    if (!group) throw new ValidationError('groupId', null, localizedErrorText`用户组不存在`);
    const records = await studentsColl
        .find({
            domainId,
            schoolId: group.schoolId,
            groupIds: groupId,
            $or: [{ boundUserId: null }, { boundUserId: { $exists: false } }],
        } as any)
        .toArray();
    const autoBindReport = await autoBindStudentRecords(domainId, records, { includeNoMatch: true });
    return {
        unboundScanned: records.length,
        alreadyBound: autoBindReport.alreadyBound,
        autoBound: autoBindReport.autoBound,
        autoBindSkipped: autoBindReport.autoBindSkipped,
    };
}

export async function listStudents(domainId: string, filter: ListStudentsFilter = {}): Promise<{ docs: StudentRecord[]; total: number }> {
    return listStudentsFromCollection(studentsColl, domainId, filter);
}

export async function searchGroupCandidates(group: UserGroup, query: string): Promise<StudentRecord[]> {
    if (!query.trim()) return [];
    const filter = buildStudentsMongoFilter(group.domainId, { schoolId: group.schoolId, query });
    return studentsColl
        .find({ ...filter, groupIds: { $ne: group._id } })
        .sort({ studentId: 1, _id: 1 })
        .limit(50)
        .toArray();
}

export async function getStudent(domainId: string, id: ObjectId): Promise<StudentRecord | null> {
    return await studentsColl.findOne({ domainId, _id: id });
}

export async function getStudentsByIds(domainId: string, ids: ObjectId[]): Promise<Record<string, StudentRecord>> {
    if (!ids.length) return {};
    const docs = await studentsColl.find({ domainId, _id: { $in: ids } }).toArray();
    const out: Record<string, StudentRecord> = {};
    for (const d of docs) {
        out[String(d._id)] = d;
    }
    return out;
}

export async function findStudentByStudentId(domainId: string, schoolId: ObjectId, studentId: string): Promise<StudentRecord | null> {
    return await studentsColl.findOne({ domainId, schoolId, studentId });
}

/**
 * Find ALL student records matching a studentId within a domain. studentId is
 * unique only per (schoolId), so cross-school collisions are possible — callers
 * needing exactly one student should treat `length !== 1` as unresolved
 * (0 = not found, >1 = ambiguous across schools). Exact match — no fuzzy regex
 * or result limit. Used by krypton-tasks score entry/import to resolve
 * studentId → studentDocId safely (the scores are keyed by studentDocId).
 */
export async function findStudentsByStudentId(domainId: string, studentId: string): Promise<StudentRecord[]> {
    return await studentsColl.find({ domainId, studentId }).toArray();
}

/**
 * Find the student record bound to a given OJ user. Returns null if the user
 * has no binding in this domain. Used by sibling plugins (e.g. krypton-tasks)
 * to resolve a user's school / group membership without reaching into our
 * collections directly.
 */
export async function findStudentByUserId(domainId: string, userId: number): Promise<StudentRecord | null> {
    return await studentsColl.findOne({ domainId, boundUserId: userId });
}

/**
 * Batch lookup students for a set of bound user ids — returns a dict keyed
 * by uid (string) for cheap O(1) frontend access. Used by /record + /ranking
 * to show "学号 / 姓名" in the admin-only column without per-row roundtrips.
 */
export async function findStudentsByUserIds(domainId: string, userIds: number[]): Promise<Record<string, StudentRecord>> {
    if (!userIds.length) return {};
    const docs = await studentsColl.find({ domainId, boundUserId: { $in: userIds } }).toArray();
    const out: Record<string, StudentRecord> = {};
    for (const d of docs) {
        if (d.boundUserId != null) out[String(d.boundUserId)] = d;
    }
    return out;
}

/**
 * Search only bound student identities for reusable user pickers. The caller
 * still owns authorization and any domain-specific eligibility checks.
 */
export async function searchBoundStudents(
    domainId: string,
    query: string,
    limit = 20,
): Promise<Array<{ boundUserId: number; studentId: string; realName: string }>> {
    const q = query.trim();
    if (!q) return [];
    const regex = new RegExp(escapeRegexLiteral(q), 'i');
    const docs = await studentsColl
        .find(
            {
                domainId,
                boundUserId: { $ne: null },
                $or: [{ studentId: { $regex: regex } }, { realName: { $regex: regex } }],
            },
            { projection: { boundUserId: 1, studentId: 1, realName: 1 } },
        )
        .sort({ studentId: 1, _id: 1 })
        .limit(limit === 0 ? 0 : Math.max(1, Math.min(limit, 50)))
        .toArray();
    return docs.flatMap((student) =>
        Number.isSafeInteger(student.boundUserId) && Number(student.boundUserId) > 1
            ? [{ boundUserId: Number(student.boundUserId), studentId: student.studentId, realName: student.realName }]
            : [],
    );
}

/**
 * Return bound roster entries that belong to any requested user group.
 * Statistics callers keep the full groupIds array so one student can
 * contribute independently to every selected group they belong to.
 */
export async function findBoundStudentsByGroupIds(domainId: string, groupIds: ObjectId[]): Promise<StudentRecord[]> {
    if (!groupIds.length) return [];
    return await studentsColl
        .find({ domainId, groupIds: { $in: groupIds }, boundUserId: { $gt: 1 } })
        .sort({ studentId: 1, _id: 1 })
        .toArray();
}

export async function countBoundStudentsByGroupIds(domainId: string, groupIds: ObjectId[]): Promise<number> {
    if (!groupIds.length) return 0;
    return await studentsColl.countDocuments({ domainId, groupIds: { $in: groupIds }, boundUserId: { $gt: 1 } });
}

/**
 * Batch-count unique bound students (uid > 1) per group set in one projected,
 * unsorted query over all unique groupIds. Preserves per-set uniqueness when
 * one student belongs to multiple groups within the same set.
 */
export async function countBoundStudentsByGroupSets(
    domainId: string,
    groupSets: ReadonlyArray<readonly ObjectId[]>,
): Promise<number[]> {
    if (!groupSets.length) return [];
    const setIndexesByGroup = new Map<string, number[]>();
    const uniqueGroupIds: ObjectId[] = [];
    for (let i = 0; i < groupSets.length; i += 1) {
        const seenInSet = new Set<string>();
        for (const gid of groupSets[i]) {
            const hex = gid.toHexString();
            if (seenInSet.has(hex)) continue;
            seenInSet.add(hex);
            let indexes = setIndexesByGroup.get(hex);
            if (!indexes) {
                indexes = [];
                setIndexesByGroup.set(hex, indexes);
                uniqueGroupIds.push(gid);
            }
            indexes.push(i);
        }
    }
    const counts = Array.from({ length: groupSets.length }, () => 0);
    if (!uniqueGroupIds.length) return counts;
    const students = await studentsColl
        .find(
            { domainId, groupIds: { $in: uniqueGroupIds }, boundUserId: { $gt: 1 } },
            { projection: { _id: 1, groupIds: 1 } },
        )
        .toArray();
    const seenStudents = new Set<string>();
    for (const student of students) {
        const studentKey = student._id instanceof ObjectId ? student._id.toHexString() : String(student._id);
        if (seenStudents.has(studentKey)) continue;
        seenStudents.add(studentKey);
        if (!Array.isArray(student.groupIds)) continue;
        const matchedSets = new Set<number>();
        for (const gid of student.groupIds) {
            const hex = gid instanceof ObjectId ? gid.toHexString() : String(gid);
            const indexes = setIndexesByGroup.get(hex);
            if (!indexes) continue;
            for (const setIndex of indexes) matchedSets.add(setIndex);
        }
        for (const setIndex of matchedSets) counts[setIndex] += 1;
    }
    return counts;
}

/** Student records in the groups, bound or not. One record is one roster person. */
export async function findStudentsByGroupIds(domainId: string, groupIds: ObjectId[]): Promise<StudentRecord[]> {
    if (!groupIds.length) return [];
    return await studentsColl
        .find({ domainId, groupIds: { $in: groupIds } })
        .sort({ studentId: 1, _id: 1 })
        .toArray();
}

export async function loadExamRosterUserbindSnapshot(domainId: string, schoolId: ObjectId, selectedGroupIds: ObjectId[] | null) {
    return loadExamRosterUserbindSnapshotWithDependencies(
        { domainId, schoolId, selectedGroupIds },
        {
            findSchool: (targetDomainId, targetSchoolId) => schoolsColl.findOne({ domainId: targetDomainId, _id: targetSchoolId }),
            findGroups: (targetDomainId, groupIds) => userGroupsColl.find({ domainId: targetDomainId, _id: { $in: groupIds } }).toArray(),
            findStudents: (targetDomainId, targetSchoolId, groupIds) =>
                studentsColl
                    .find({
                        domainId: targetDomainId,
                        schoolId: targetSchoolId,
                        ...(groupIds === null ? {} : { groupIds: { $in: groupIds } }),
                    })
                    .sort({ _id: 1 })
                    .toArray(),
        },
    );
}

/**
 * Update mutable student fields. Admin-only. Pass `enrollmentYear: null`
 * explicitly to clear it; `undefined` leaves it unchanged. Group changes go
 * through the membership operations that update the bound account as well.
 */
export async function updateStudent(
    domainId: string,
    id: ObjectId,
    patch: {
        realName?: string;
        enrollmentYear?: number | null;
    },
): Promise<void> {
    await withStudentWrites([id], async () => {
        const doc = await studentsColl.findOne({ domainId, _id: id });
        if (doc && doc.sourceBinding?.sourceSystem === 'classsignin' && (await isSchoolSynced(domainId, doc.schoolId))) {
            if ((patch as Record<string, unknown>).studentId !== undefined) {
                throw new ValidationError('studentId', null, localizedErrorText`来自签到系统的同步学生学号只读，请在签到系统修改后同步`);
            }
            if (typeof patch.realName === 'string' && (patch.realName.trim() !== doc.realName || patch.enrollmentYear === undefined)) {
                throw new ValidationError('realName', null, localizedErrorText`来自签到系统的同步学生姓名只读，请在签到系统修改后同步`);
            }
        }
        const $set: Partial<StudentRecord> = {};
        if (typeof patch.realName === 'string') {
            const trimmed = patch.realName.trim();
            if (!isValidRealName(trimmed)) {
                throw new ValidationError('realName', null, localizedErrorText`姓名格式非法`);
            }
            $set.realName = trimmed;
        }
        if (patch.enrollmentYear !== undefined) {
            if (
                patch.enrollmentYear !== null &&
                (!Number.isInteger(patch.enrollmentYear) || patch.enrollmentYear < 1900 || patch.enrollmentYear > 2099)
            ) {
                throw new ValidationError('enrollmentYear', null, localizedErrorText`年份范围必须在 1900–2099`);
            }
            $set.enrollmentYear = patch.enrollmentYear;
        }
        if (Object.keys($set).length === 0) return;
        const updateResult = await studentsColl.updateOne({ domainId, _id: id }, { $set });
        if (
            doc &&
            typeof doc.boundUserId === 'number' &&
            doc.boundUserId > 0 &&
            typeof $set.realName === 'string' &&
            $set.realName !== doc.realName &&
            updateResult.matchedCount > 0
        ) {
            const boundUid = doc.boundUserId;
            const nextRealName = $set.realName;
            await withUserMirrorWrites([boundUid], async () => {
                const userUpdate = await UserModel.coll.updateOne(
                    {
                        _id: boundUid,
                        $or: [{ boundStudentRecordId: id }, { boundStudentRecordId: null }],
                    } as any,
                    { $set: { realName: nextRealName } },
                );
                if (userUpdate.matchedCount > 0) {
                    await invalidateUserCacheByUids([boundUid], domainId);
                }
            });
        }
    });
}

export async function deleteStudent(domainId: string, id: ObjectId): Promise<void> {
    const doc = await studentsColl.findOne({ domainId, _id: id });
    if (!doc) return;
    if (doc.sourceBinding?.sourceSystem === 'classsignin' && (await isSchoolSynced(domainId, doc.schoolId))) {
        throw new ValidationError('student', null, localizedErrorText`来自签到系统的同步学生记录不可在 OJ 删除`);
    }
    if (doc.boundUserId) {
        throw new ValidationError('student', null, localizedErrorText`无法删除已绑定的学生记录，请先解绑`);
    }
    // Drop any pending tokens for this student.
    await bindTokensColl.deleteMany({ studentRecordId: id, used: false });
    const deleted = await studentsColl.deleteOne({ domainId, _id: id, boundUserId: null });
    if (deleted.deletedCount === 0) {
        const latest = await studentsColl.findOne({ domainId, _id: id });
        if (!latest) return;
        throw new ValidationError('student', null, localizedErrorText`无法删除已绑定的学生记录，请先解绑`);
    }
}

export async function deleteTeacherCreatedStudent(
    domainId: string,
    recordId: ObjectId,
    actorUid: number,
    ownedGroupIds: ObjectId[],
): Promise<void> {
    const doc = await studentsColl.findOne({ domainId, _id: recordId });
    if (!doc) return;
    if (doc.sourceBinding?.sourceSystem === 'classsignin' && (await isSchoolSynced(domainId, doc.schoolId))) {
        throw new ValidationError('student', null, localizedErrorText`来自签到系统的同步学生记录不可在 OJ 删除`);
    }
    if (doc.createdBy !== actorUid) {
        throw new ValidationError('student', null, localizedErrorText`这条学生记录不是你新建的，请联系管理员处理`);
    }
    if (doc.boundUserId !== null) {
        throw new ValidationError('student', null, localizedErrorText`这条学生记录已绑定账号，请联系管理员处理`);
    }
    if (doc.groupIds.some((groupId) => !ownedGroupIds.some((ownedId) => ownedId.equals(groupId)))) {
        throw new ValidationError('student', null, localizedErrorText`这条学生记录还在其他用户组中，请联系管理员处理`);
    }
    const deleted = await studentsColl.deleteOne({
        domainId,
        _id: recordId,
        createdBy: actorUid,
        boundUserId: null,
        groupIds: doc.groupIds,
    });
    if (deleted.deletedCount === 0) {
        throw new ValidationError('student', null, localizedErrorText`学生记录刚刚被修改，请刷新后重试`);
    }
    await bindTokensColl.deleteMany({ domainId, kind: 'student', studentRecordId: recordId } as any);
}

export async function assignStudentsToGroup(domainId: string, groupId: ObjectId, studentRecordIds: ObjectId[]): Promise<ImportGroupReport> {
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    if (!group) throw new ValidationError('groupId', null, localizedErrorText`Group not found`);
    assertLocalGroupMutable(group, '添加成员');
    if (group.archivedAt) throw new ValidationError('groupId', null, localizedErrorText`该用户组已归档，无法添加成员`);
    const selected = new Map(studentRecordIds.map((_id, i) => [_id.toHexString(), { _id, studentId: `第 ${i + 1} 项` }]));
    const { members, ...result } = await attachGroupMembers(group, [...selected.values()]);
    if (result.attached > 0) {
        await bumpLocalGroupRevision(domainId, group);
    }
    return {
        ...result,
        created: 0,
        alreadyBound: members.filter((row) => typeof row.boundUserId === 'number').length,
        autoBound: 0,
        autoBindSkipped: [],
    };
}

async function removeBoundGroupMembership(uids: number[], groupId: ObjectId, domainId?: string) {
    if (!uids.length) return;
    await withUserMirrorWrites(uids, async () => {
        await UserModel.coll.updateMany({ _id: { $in: uids } }, { $pull: { parentUserGroupId: groupId } as any });
        await invalidateUserCacheByUids(uids, domainId);
    });
}

export async function removeStudentsFromGroup(domainId: string, groupId: ObjectId, studentRecordIds: ObjectId[]): Promise<void> {
    if (studentRecordIds.length === 0) return;
    const group = await userGroupsColl.findOne({ domainId, _id: groupId });
    assertLocalGroupMutable(group, '移除成员');
    let modified = 0;
    await withStudentWrites(studentRecordIds, async () => {
        const filter = { domainId, _id: { $in: studentRecordIds } };
        const res = await studentsColl.updateMany(filter, { $pull: { groupIds: groupId } });
        modified = res.modifiedCount ?? 0;
        const records = await studentsColl.find(filter, { projection: { boundUserId: 1 } }).toArray();
        const uids = records.map((row) => row.boundUserId).filter((uid): uid is number => typeof uid === 'number');
        await removeBoundGroupMembership(uids, groupId, domainId);
    });
    if (group && modified > 0) {
        await bumpLocalGroupRevision(domainId, group);
    }
}

// ─── userBindModel facade ─────────────────────────────────────────────────

/**
 * Public face of the module. Phase 2/3 code should depend ONLY on this object,
 * not on the individual functions above. Anything not exposed here is internal.
 *
 * Binding paths, lookupStudent, and claimTemporaryAccount are added in the
 * companion `binding.ts` file (Issue 1.5/1.6).
 */
export const userBindModel = {
    // Schools
    createSchool,
    listSchools,
    getSchool,
    updateSchool,
    deleteSchool,
    addSchoolStaff,
    removeSchoolStaff,

    // Groups
    createUserGroup,
    preflightGroupFromBoundUsers,
    reconcilePlannedGroupFromBoundUsers,
    createGroupFromBoundUsers,
    listUserGroups,
    listTeacherGroups,
    getUserGroup,
    updateUserGroup,
    archiveUserGroup,
    unarchiveUserGroup,
    deleteUserGroup,
    setGroupTeacherAttachable,
    setGroupOwner,
    clearGroupOwner,
    setGroupSyncToClassSignin,
    copyGroupToLocal,
    isClassSigninReadonlyGroup,

    // Students
    importStudents,
    importStudentsToGroup,
    importUsersToSchool,
    retryAutoBindStudentsInGroup,
    searchBindableUsers,
    listStudents,
    searchGroupCandidates,
    getStudent,
    getStudentsByIds,
    findStudentByStudentId,
    findStudentsByStudentId,
    findStudentByUserId,
    findStudentsByUserIds,
    searchBoundStudents,
    findBoundStudentsByGroupIds,
    countBoundStudentsByGroupIds,
    countBoundStudentsByGroupSets,
    findStudentsByGroupIds,
    loadExamRosterUserbindSnapshot,
    updateStudent,
    deleteStudent,
    deleteTeacherCreatedStudent,
    assignStudentsToGroup,
    removeStudentsFromGroup,
    parseRosterText,
    isValidStudentId,
    isValidRealName,
    deriveEnrollmentYear,

    // Binding paths (defined in binding.ts; re-exported here for unified surface)
    // These will be set at module init by the binding.ts side-effect.
    /** @deprecated kept for legacy callers — alias of generateStudentInviteToken */
    generateInviteToken: null as unknown as (
        domainId: string,
        studentRecordId: ObjectId,
        createdBy: number,
        ttlMs?: number,
    ) => Promise<StudentBindToken>,
    generateStudentInviteToken: null as unknown as (
        domainId: string,
        studentRecordId: ObjectId,
        createdBy: number,
        ttlMs?: number,
    ) => Promise<StudentBindToken>,
    generateSchoolInviteToken: null as unknown as (
        domainId: string,
        schoolId: ObjectId,
        createdBy: number,
        ttlMs?: number,
    ) => Promise<SchoolBindToken>,
    generateUserGroupInviteToken: null as unknown as (
        domainId: string,
        userGroupId: ObjectId,
        createdBy: number,
        ttlMs?: number,
    ) => Promise<UserGroupBindToken>,
    /** @deprecated routes to consumeStudentInviteToken for kind='student' */
    consumeInviteToken: null as unknown as (tokenId: string, userId: number) => Promise<{ studentRecord: StudentRecord; school: School }>,
    consumeStudentInviteToken: null as unknown as (tokenId: string, userId: number) => Promise<{ studentRecord: StudentRecord; school: School }>,
    bindMatchedStudent: null as unknown as (
        record: StudentRecord,
        userId: number,
        extraGroupId?: ObjectId,
    ) => Promise<{ studentRecord: StudentRecord; school: School }>,
    unbindStudent: null as unknown as (
        domainId: string,
        studentRecordId: ObjectId,
        expectedBoundUserId: number,
    ) => Promise<{ studentRecordId: ObjectId; unboundUserId: number }>,
    diagnoseBindingRequestApproval: null as unknown as (req: BindingRequest) => Promise<
        | { kind: 'name_mismatch'; studentRecordId: ObjectId; rosterRealName: string; boundUserId: number | null }
        | { kind: 'occupied'; studentRecordId: ObjectId; rosterRealName: string; boundUserId: number }
        | null
    >,
    bindByRosterOrQueue: null as unknown as (
        domainId: string,
        schoolId: ObjectId,
        userId: number,
        studentIdInput: string,
        realNameInput: string,
    ) => Promise<
        | { kind: 'bound'; studentRecord: StudentRecord; school: School }
        | { kind: 'already_bound'; studentRecord: StudentRecord; school: School | null }
        | { kind: 'queued'; request: BindingRequest }
    >,
    bindByRosterOnly: null as unknown as (
        domainId: string, schoolId: ObjectId, userId: number, studentId: string, realName: string, groupIds: ObjectId[],
    ) => Promise<
        | { kind: 'bound'; studentRecord: StudentRecord; school: School }
        | { kind: 'already_bound'; studentRecord: StudentRecord; school: School | null }
    >,
    joinUserGroup: null as unknown as (userId: number, studentRecord: StudentRecord, userGroupId: ObjectId) => Promise<void>,
    getInviteToken: null as unknown as (tokenId: string) => Promise<BindToken>,
    rosterLookup: null as unknown as (
        domainId: string,
        schoolId: ObjectId,
        studentIdInput: string,
        realNameInput: string,
        callerUid: number,
    ) => Promise<RosterLookupOutcome>,
    listInviteTokens: null as unknown as (
        domainId: string,
        filter?: {
            studentRecordId?: ObjectId;
            schoolId?: ObjectId;
            userGroupId?: ObjectId;
            kind?: BindTokenKind;
            usedOnly?: boolean;
            unusedOnly?: boolean;
        },
    ) => Promise<BindToken[]>,
    revokeInviteToken: null as unknown as (tokenId: string) => Promise<void>,

    submitBindingRequest: null as unknown as (
        domainId: string,
        userId: number,
        schoolId: ObjectId,
        studentIdInput: string,
        realNameInput: string,
        opts?: { sourceTokenId?: string; targetUserGroupId?: ObjectId; claimTempUserId?: number },
    ) => Promise<BindingRequest>,
    listBindingRequests: null as unknown as (
        domainId: string,
        filter?: { status?: BindingRequest['status']; userId?: number; schoolId?: ObjectId; limit?: number; skip?: number },
    ) => Promise<{ docs: BindingRequest[]; total: number }>,
    getBindingRequest: null as unknown as (id: ObjectId) => Promise<BindingRequest | null>,
    approveBindingRequest: null as unknown as (requestId: ObjectId, reviewerUid: number) => Promise<void>,
    rejectBindingRequest: null as unknown as (requestId: ObjectId, reviewerUid: number, reason: string) => Promise<void>,

    lookupStudent: null as unknown as (
        domainId: string,
        studentIdInput: string,
        realNameInput: string,
        options?: { contestId?: string },
    ) => Promise<LookupStudentResult>,
    /** @deprecated use computeEligibleContests */
    computeEligibleExamContests: null as unknown as (domainId: string, uid: number) => Promise<ObjectId[]>,
    computeEligibleContests: null as unknown as (domainId: string, uid: number) => Promise<ObjectId[]>,

    claimTemporaryAccount: null as unknown as (tempUid: number, realUid: number) => Promise<{ recordsTransferred: number }>,
    findClaimCandidates: null as unknown as (
        domainId: string,
        studentIdInput: string,
        realNameInput: string,
    ) => Promise<Array<{ uid: number; uname: string; createdAt: Date; schoolId: ObjectId | null }>>,

    // Cross-domain migration (Issue 1.13)
    exportDomain: null as unknown as (domainId: string) => Promise<unknown>,
    importDomain: null as unknown as (targetDomainId: string, pkg: unknown, policy: ImportConflictPolicy) => Promise<ImportReport>,
};
