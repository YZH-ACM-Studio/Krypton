import { localizeErrorParameter, localizedErrorText, ObjectId, SystemError, ValidationError } from 'hydrooj';
import { acquireStudentWrites } from './student-writes';
import type { StudentRecord, UserGroup } from './types';

export const MAX_BOUND_USER_GROUP_NAME_LENGTH = 128;

export interface BoundUserGroupTarget {
    userId: number;
    username: string;
}

export interface BoundUserGroupContext {
    taskId?: string;
    operationId?: string;
    plannedGroupId?: ObjectId;
}

export interface CreateGroupFromBoundUsersResult {
    group: UserGroup;
    memberCount: number;
}

export interface PreflightGroupFromBoundUsersDependencies {
    findStudents(domainId: string, userIds: number[]): Promise<StudentRecord[]>;
    findExistingUserIds(userIds: number[]): Promise<number[]>;
    schoolExists?(domainId: string, schoolId: ObjectId): Promise<boolean>;
    findConflictingLocalGroup?(domainId: string, schoolId: ObjectId, name: string): Promise<Pick<UserGroup, '_id' | 'name'> | null>;
}

export interface PreflightGroupFromBoundUsersResult {
    groupName: string;
    schoolId: ObjectId;
    targets: BoundUserGroupTarget[];
    records: StudentRecord[];
    recordIds: ObjectId[];
    userIds: number[];
    memberCount: number;
}

export interface CreateGroupFromBoundUsersDependencies {
    findStudents(domainId: string, userIds: number[]): Promise<StudentRecord[]>;
    findExistingUserIds(userIds: number[]): Promise<number[]>;
    createGroup(domainId: string, schoolId: ObjectId, name: string, createdBy: number, groupId: ObjectId): Promise<UserGroup>;
    addStudentMembership(domainId: string, schoolId: ObjectId, recordIds: ObjectId[], userIds: number[], groupId: ObjectId): Promise<number>;
    addUserMembership(userIds: number[], groupId: ObjectId): Promise<number>;
    countStudentMembership(domainId: string, recordIds: ObjectId[], groupId: ObjectId): Promise<number>;
    countUserMembership(userIds: number[], groupId: ObjectId): Promise<number>;
    onGroupPopulated?(domainId: string, group: UserGroup): Promise<void>;
    recordSuccess(result: CreateGroupFromBoundUsersResult): Promise<void>;
    removeStudentMembership(domainId: string, recordIds: ObjectId[], groupId: ObjectId): Promise<void>;
    removeUserMembership(userIds: number[], groupId: ObjectId): Promise<void>;
    deleteGroup(domainId: string, groupId: ObjectId): Promise<boolean>;
    logError(message: string, context: Record<string, unknown>): void;
}

export interface ReconcilePlannedGroupFromBoundUsersDependencies {
    findStudents(domainId: string, userIds: number[]): Promise<StudentRecord[]>;
    findExistingUserIds(userIds: number[]): Promise<number[]>;
    getGroup(domainId: string, groupId: ObjectId): Promise<UserGroup | null>;
    countTotalStudentMembership(domainId: string, groupId: ObjectId): Promise<number>;
    addStudentMembership(domainId: string, schoolId: ObjectId, recordIds: ObjectId[], userIds: number[], groupId: ObjectId): Promise<number>;
    addUserMembership(userIds: number[], groupId: ObjectId): Promise<number>;
    countStudentMembership(domainId: string, recordIds: ObjectId[], groupId: ObjectId): Promise<number>;
    countUserMembership(userIds: number[], groupId: ObjectId): Promise<number>;
    onGroupRepaired?(domainId: string, group: UserGroup, operationId?: string): Promise<void>;
    recordSuccess(result: CreateGroupFromBoundUsersResult): Promise<void>;
    logError(message: string, context: Record<string, unknown>): void;
}

export type ReconcilePlannedGroupOutcome =
    | { status: 'not_found' }
    | { status: 'confirmed_existing'; group: UserGroup; memberCount: number }
    | { status: 'repaired_existing'; group: UserGroup; memberCount: number }
    | { status: 'conflict_modified'; group: UserGroup; reason: string };

function targetLabel(target: BoundUserGroupTarget): string {
    const username = target.username.trim();
    return `${username || `UID ${target.userId}`}（UID ${target.userId}）`;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function validateAndNormalizeGroupInputs(name: string, inputTargets: BoundUserGroupTarget[]) {
    const groupName = (name || '').trim();
    if (!groupName) throw new ValidationError('name', null, localizedErrorText`用户组名称不能为空`);
    if (groupName.length > MAX_BOUND_USER_GROUP_NAME_LENGTH) {
        throw new ValidationError(
            'name',
            null,
            localizedErrorText`用户组名称不能超过 ${MAX_BOUND_USER_GROUP_NAME_LENGTH} 个字符`,
        );
    }

    const invalidUserIds = inputTargets
        .filter((target) => !Number.isInteger(target.userId) || target.userId <= 0)
        .map((target) => String((target as any).userId));
    if (invalidUserIds.length > 0) {
        throw new ValidationError('users', null, localizedErrorText`任务包含非法用户 ID：${invalidUserIds.join('、')}`);
    }
    const targets = Array.from(
        new Map(inputTargets.map((target) => [target.userId, { userId: target.userId, username: String(target.username || '') }])).values(),
    );
    if (targets.length === 0) throw new ValidationError('users', null, localizedErrorText`任务没有可导出的非取消成员`);

    return {
        groupName,
        targets,
        userIds: targets.map((target) => target.userId),
    };
}

export async function preflightGroupFromBoundUsersWithDependencies(
    domainId: string,
    name: string,
    inputTargets: BoundUserGroupTarget[],
    dependencies: PreflightGroupFromBoundUsersDependencies,
): Promise<PreflightGroupFromBoundUsersResult> {
    const { groupName, targets, userIds } = validateAndNormalizeGroupInputs(name, inputTargets);

    const [foundRecords, existingUserIds] = await Promise.all([
        dependencies.findStudents(domainId, userIds),
        dependencies.findExistingUserIds(userIds),
    ]);
    const existingUsers = new Set(existingUserIds);
    const recordsByUid = new Map<number, StudentRecord[]>();
    for (const record of foundRecords) {
        if (!record.boundUserId) continue;
        const bucket = recordsByUid.get(record.boundUserId) || [];
        bucket.push(record);
        recordsByUid.set(record.boundUserId, bucket);
    }

    const validationFailures: string[] = [];
    const missingUsers: string[] = [];
    const missingBindings: string[] = [];
    const ambiguousBindings: string[] = [];
    const selectedRecords: StudentRecord[] = [];
    for (const target of targets) {
        const label = targetLabel(target);
        if (!existingUsers.has(target.userId)) {
            validationFailures.push(`${label}：OJ 用户不存在`);
            missingUsers.push(label);
            continue;
        }
        const matches = recordsByUid.get(target.userId) || [];
        if (matches.length === 0) {
            validationFailures.push(`${label}：没有有效的学生绑定记录`);
            missingBindings.push(label);
            continue;
        }
        if (matches.length > 1) {
            validationFailures.push(`${label}：绑定身份不唯一（${matches.length} 条学生记录）`);
            ambiguousBindings.push(`${label}（${matches.length} 条）`);
            continue;
        }
        selectedRecords.push(matches[0]);
    }
    if (validationFailures.length > 0) {
        throw localizeErrorParameter(
            new ValidationError('users', null, validationFailures.join('；')),
            2,
            'The selected users failed validation (OJ user missing: {0}; no valid student binding: {1}; ambiguous student binding: {2}).',
            missingUsers.join('、') || '-',
            missingBindings.join('、') || '-',
            ambiguousBindings.join('、') || '-',
        );
    }

    const schoolIds = new Set(selectedRecords.map((record) => record.schoolId.toHexString()));
    if (schoolIds.size !== 1) {
        const schoolDetails = targets.map((target) => {
            const record = recordsByUid.get(target.userId)![0];
            return `${targetLabel(target)}=${record.schoolId.toHexString()}`;
        });
        throw new ValidationError('users', null, localizedErrorText`任务成员属于多个学校：${schoolDetails.join('；')}`);
    }

    const schoolId = selectedRecords[0].schoolId;
    if (dependencies.schoolExists) {
        const exists = await dependencies.schoolExists(domainId, schoolId);
        if (!exists) {
            throw new ValidationError('schoolId', null, localizedErrorText`目标学校不存在或不属于当前域`);
        }
    }
    if (dependencies.findConflictingLocalGroup) {
        const conflict = await dependencies.findConflictingLocalGroup(domainId, schoolId, groupName);
        if (conflict) {
            throw new ValidationError(
                'name',
                null,
                localizedErrorText`该学校下已存在名为「${groupName}」的用户组，请更换其他组名后再试`,
            );
        }
    }

    return {
        groupName,
        schoolId,
        targets,
        records: selectedRecords,
        recordIds: selectedRecords.map((record) => record._id),
        userIds,
        memberCount: selectedRecords.length,
    };
}

export async function createGroupFromBoundUsersWithDependencies(
    domainId: string,
    name: string,
    createdBy: number,
    inputTargets: BoundUserGroupTarget[],
    context: BoundUserGroupContext,
    dependencies: CreateGroupFromBoundUsersDependencies,
): Promise<CreateGroupFromBoundUsersResult> {
    const { groupName, targets, userIds } = validateAndNormalizeGroupInputs(name, inputTargets);

    const baseLogContext = {
        domainId,
        taskId: context.taskId || null,
        operationId: context.operationId || null,
        createdBy,
        userIds,
        memberCount: userIds.length,
    };
    let stage = 'preflight';
    let group: UserGroup | null = null;
    let plannedGroupId: ObjectId | null = null;
    let records: StudentRecord[] = [];
    let schoolId: ObjectId | null = null;
    let matchedStudents: number | null = null;
    let matchedUsers: number | null = null;
    let finalStudentMembers: number | null = null;
    let finalUserMembers: number | null = null;
    let release: (() => void) | undefined;
    let committedResult: CreateGroupFromBoundUsersResult;

    const structuredLogContext = () => ({
        ...baseLogContext,
        schoolId: schoolId?.toHexString() || null,
        groupId: (group?._id || plannedGroupId)?.toHexString() || null,
        stage,
        matchedStudents,
        matchedUsers,
        finalStudentMembers,
        finalUserMembers,
    });

    try {
        const preflight = await preflightGroupFromBoundUsersWithDependencies(domainId, groupName, targets, {
            findStudents: dependencies.findStudents,
            findExistingUserIds: dependencies.findExistingUserIds,
        });
        records = preflight.records;
        schoolId = preflight.schoolId;
        const recordIds = preflight.recordIds;

        stage = 'create_group';
        release = await acquireStudentWrites(recordIds);
        plannedGroupId = context.plannedGroupId ?? new ObjectId();
        group = await dependencies.createGroup(domainId, schoolId, groupName, createdBy, plannedGroupId);

        stage = 'add_student_membership';
        matchedStudents = await dependencies.addStudentMembership(domainId, schoolId, recordIds, userIds, group._id);
        if (matchedStudents !== records.length) {
            throw new Error(`Student membership matched ${matchedStudents}/${records.length}`);
        }

        stage = 'add_user_membership';
        matchedUsers = await dependencies.addUserMembership(userIds, group._id);
        if (matchedUsers !== userIds.length) {
            throw new Error(`User membership matched ${matchedUsers}/${userIds.length}`);
        }

        stage = 'verify_membership';
        finalStudentMembers = await dependencies.countStudentMembership(domainId, recordIds, group._id);
        if (finalStudentMembers !== records.length) {
            throw new Error(`Final student membership count ${finalStudentMembers}/${records.length}`);
        }

        stage = 'verify_user_membership';
        finalUserMembers = await dependencies.countUserMembership(userIds, group._id);
        if (finalUserMembers !== userIds.length) {
            throw new Error(`Final user membership count ${finalUserMembers}/${userIds.length}`);
        }

        const result = { group, memberCount: records.length };
        stage = 'record_success';
        await dependencies.recordSuccess(result);
        committedResult = result;
    } catch (error) {
        if (!group) {
            if (error instanceof ValidationError) throw error;
            dependencies.logError(
                stage === 'create_group'
                    ? '[krypton-userbind] task group creation failed before acknowledgement'
                    : '[krypton-userbind] task group preflight failed',
                {
                    ...structuredLogContext(),
                    error: errorMessage(error),
                },
            );
            if (stage === 'create_group' && plannedGroupId) {
                try {
                    await dependencies.deleteGroup(domainId, plannedGroupId);
                } catch (rollbackError) {
                    dependencies.logError('[krypton-userbind] task group rollback failed', {
                        ...structuredLogContext(),
                        rollbackFailures: [`delete_group: ${errorMessage(rollbackError)}`],
                    });
                    throw new SystemError('Task user group rollback failed', plannedGroupId.toHexString());
                }
                throw new SystemError('Task user group creation failed', plannedGroupId.toHexString(), stage);
            }
            throw error;
        }

        dependencies.logError('[krypton-userbind] task group creation failed', {
            ...structuredLogContext(),
            error: errorMessage(error),
        });

        const recordIds = records.map((record) => record._id);
        const rollbackResults = await Promise.allSettled([
            dependencies.removeStudentMembership(domainId, recordIds, group._id),
            dependencies.removeUserMembership(userIds, group._id),
            dependencies.deleteGroup(domainId, group._id),
        ]);
        const rollbackFailures = rollbackResults.flatMap((result, index) => {
            const operation = ['remove_student_membership', 'remove_user_membership', 'delete_group'][index];
            if (result.status === 'rejected') return [`${operation}: ${errorMessage(result.reason)}`];
            if (operation === 'delete_group' && result.value !== true) return [`${operation}: group was not deleted`];
            return [];
        });
        if (rollbackFailures.length > 0) {
            dependencies.logError('[krypton-userbind] task group rollback failed', {
                ...structuredLogContext(),
                rollbackFailures,
            });
            throw new SystemError('Task user group rollback failed', group._id.toHexString());
        }
        throw new SystemError('Task user group creation failed', group._id.toHexString(), stage);
    } finally {
        release?.();
    }

    if (dependencies.onGroupPopulated) {
        try {
            await dependencies.onGroupPopulated(domainId, committedResult.group);
        } catch (hookError) {
            dependencies.logError('[krypton-userbind] task group post-create hook failed', {
                ...structuredLogContext(),
                error: errorMessage(hookError),
            });
        }
    }

    return committedResult;
}

export async function reconcilePlannedGroupFromBoundUsersWithDependencies(
    domainId: string,
    plannedGroupId: ObjectId,
    expectedSchoolId: ObjectId,
    expectedName: string,
    expectedActorUid: number,
    inputTargets: BoundUserGroupTarget[],
    context: BoundUserGroupContext,
    dependencies: ReconcilePlannedGroupFromBoundUsersDependencies,
): Promise<ReconcilePlannedGroupOutcome> {
    const existing = await dependencies.getGroup(domainId, plannedGroupId);
    if (!existing) return { status: 'not_found' };

    const normalizedName = (expectedName || '').trim();
    if (
        existing.domainId !== domainId ||
        !existing.schoolId.equals(expectedSchoolId) ||
        existing.createdBy !== expectedActorUid ||
        existing.origin === 'classsignin'
    ) {
        return {
            status: 'conflict_modified',
            group: existing,
            reason: '原操作对应的用户组归属信息与创建参数不一致，系统未修改或删除现有用户组，请前往用户组管理页面核对。',
        };
    }

    const preflight = await preflightGroupFromBoundUsersWithDependencies(domainId, normalizedName, inputTargets, {
        findStudents: dependencies.findStudents,
        findExistingUserIds: dependencies.findExistingUserIds,
    });
    if (!preflight.schoolId.equals(expectedSchoolId)) {
        return {
            status: 'conflict_modified',
            group: existing,
            reason: '原名单成员的学校归属已发生变化，系统未修改或删除现有用户组，请前往用户组管理页面核对。',
        };
    }

    let stage = 'reconcile_inspect';
    let release: (() => void) | undefined;
    try {
        release = await acquireStudentWrites(preflight.recordIds);
        const freshGroup = await dependencies.getGroup(domainId, plannedGroupId);
        if (!freshGroup) return { status: 'not_found' };

        const [studentMembers, userMembers, totalStudentMembers] = await Promise.all([
            dependencies.countStudentMembership(domainId, preflight.recordIds, plannedGroupId),
            dependencies.countUserMembership(preflight.userIds, plannedGroupId),
            dependencies.countTotalStudentMembership(domainId, plannedGroupId),
        ]);

        const isOwnRepairRevision =
            typeof context.operationId === 'string' &&
            context.operationId.length > 0 &&
            freshGroup.reconcileOperationId === context.operationId &&
            freshGroup.reconcileRevision !== undefined &&
            freshGroup.syncRevision === freshGroup.reconcileRevision;

        const externallyModified =
            freshGroup.domainId !== domainId ||
            !freshGroup.schoolId.equals(expectedSchoolId) ||
            freshGroup.createdBy !== expectedActorUid ||
            freshGroup.origin === 'classsignin' ||
            freshGroup.name !== preflight.groupName ||
            Boolean(freshGroup.archivedAt) ||
            ((freshGroup.syncRevision ?? 1) > 1 && !isOwnRepairRevision) ||
            totalStudentMembers > studentMembers;

        if (
            !externallyModified &&
            studentMembers === preflight.records.length &&
            userMembers === preflight.userIds.length &&
            totalStudentMembers === preflight.records.length
        ) {
            return {
                status: 'confirmed_existing',
                group: freshGroup,
                memberCount: preflight.records.length,
            };
        }

        if (externallyModified) {
            return {
                status: 'conflict_modified',
                group: freshGroup,
                reason: '原操作创建的用户组已被后续修改，系统未做任何覆盖或删除，请前往用户组管理页面确认。',
            };
        }

        stage = 'reconcile_add_student_membership';
        const matchedStudents = await dependencies.addStudentMembership(
            domainId,
            expectedSchoolId,
            preflight.recordIds,
            preflight.userIds,
            freshGroup._id,
        );
        if (matchedStudents !== preflight.records.length) {
            throw new Error(`Reconcile student membership matched ${matchedStudents}/${preflight.records.length}`);
        }

        stage = 'reconcile_add_user_membership';
        const matchedUsers = await dependencies.addUserMembership(preflight.userIds, freshGroup._id);
        if (matchedUsers !== preflight.userIds.length) {
            throw new Error(`Reconcile user membership matched ${matchedUsers}/${preflight.userIds.length}`);
        }

        stage = 'reconcile_verify_membership';
        const finalStudents = await dependencies.countStudentMembership(domainId, preflight.recordIds, freshGroup._id);
        if (finalStudents !== preflight.records.length) {
            throw new Error(`Reconcile student count ${finalStudents}/${preflight.records.length}`);
        }
        const finalUsers = await dependencies.countUserMembership(preflight.userIds, freshGroup._id);
        if (finalUsers !== preflight.userIds.length) {
            throw new Error(`Reconcile user count ${finalUsers}/${preflight.userIds.length}`);
        }

        const result: CreateGroupFromBoundUsersResult = { group: freshGroup, memberCount: preflight.records.length };
        stage = 'reconcile_record_success';
        await dependencies.recordSuccess(result);

        if (dependencies.onGroupRepaired) {
            try {
                await dependencies.onGroupRepaired(domainId, freshGroup, context.operationId);
            } catch (repairHookError) {
                dependencies.logError('[krypton-userbind] task group repair post-hook failed', {
                    domainId,
                    taskId: context.taskId || null,
                    operationId: context.operationId || null,
                    groupId: plannedGroupId.toHexString(),
                    schoolId: expectedSchoolId.toHexString(),
                    memberCount: preflight.userIds.length,
                    error: errorMessage(repairHookError),
                });
            }
        }
        return {
            status: 'repaired_existing',
            group: freshGroup,
            memberCount: preflight.records.length,
        };
    } catch (error) {
        if (error instanceof ValidationError) throw error;
        dependencies.logError('[krypton-userbind] task group reconcile failed', {
            domainId,
            taskId: context.taskId || null,
            operationId: context.operationId || null,
            groupId: plannedGroupId.toHexString(),
            schoolId: expectedSchoolId.toHexString(),
            memberCount: preflight.userIds.length,
            stage,
            error: errorMessage(error),
        });
        throw new SystemError('Task user group reconcile failed', plannedGroupId.toHexString(), stage);
    } finally {
        release?.();
    }
}
