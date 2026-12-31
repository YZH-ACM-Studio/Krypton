import { expect } from 'chai';
import { LocalizedErrorText, localizeErrorParameter, localizedErrorText } from '@hydrooj/framework';
import { ObjectId } from 'mongodb';
import { describe, it } from 'node:test';
import type { BoundUserGroupTarget, CreateGroupFromBoundUsersDependencies } from '../src/group-export';
import type { StudentRecord, UserGroup } from '../src/types';

class FakeHydroError extends Error {
    code: number;
    params: unknown[];

    constructor(code: number, ...params: unknown[]) {
        super();
        this.code = code;
        this.params = params.map((value) => (value instanceof LocalizedErrorText ? value.raw : value));
    }
}

class FakeValidationError extends FakeHydroError {
    constructor(...params: unknown[]) {
        super(403, ...params);
    }
}

class FakeSystemError extends FakeHydroError {
    constructor(...params: unknown[]) {
        super(500, ...params);
    }
}

function loadGroupExportModule() {
    const Module = require('module');
    const originalLoad = Module._load;
    Module._load = function load(request: string, parent: unknown, isMain: boolean) {
        if (request === 'hydrooj') {
            return {
                localizeErrorParameter,
                localizedErrorText,
                ObjectId,
                SystemError: FakeSystemError,
                ValidationError: FakeValidationError,
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        const modulePath = require.resolve('../src/group-export');
        delete require.cache[modulePath];
        return require(modulePath);
    } finally {
        Module._load = originalLoad;
    }
}

const {
    createGroupFromBoundUsersWithDependencies,
    preflightGroupFromBoundUsersWithDependencies,
    reconcilePlannedGroupFromBoundUsersWithDependencies,
} = loadGroupExportModule();

const domainId = 'system';
const schoolA = new ObjectId();
const schoolB = new ObjectId();

function student(userId: number, schoolId = schoolA): StudentRecord {
    return {
        _id: new ObjectId(),
        domainId,
        schoolId,
        studentId: `2400${userId}`,
        realName: `学生${userId}`,
        groupIds: [],
        boundUserId: userId,
        boundAt: new Date(),
        enrollmentYear: 2024,
        createdAt: new Date(),
        createdBy: 2,
    };
}

function targets(...userIds: number[]): BoundUserGroupTarget[] {
    return userIds.map((userId) => ({ userId, username: `user${userId}` }));
}

function fixture(records: StudentRecord[], existingUserIds = records.map((record) => record.boundUserId!)) {
    const state = {
        group: null as UserGroup | null,
        studentMembership: new Set<string>(),
        userMembership: new Set<number>(),
        deleted: false,
        logs: [] as Array<{ message: string; context: Record<string, unknown> }>,
    };
    const dependencies: CreateGroupFromBoundUsersDependencies = {
        findStudents: async () => records,
        findExistingUserIds: async () => existingUserIds,
        createGroup: async (targetDomainId, schoolId, name, createdBy, groupId) => {
            state.group = {
                _id: groupId,
                domainId: targetDomainId,
                schoolId,
                name,
                createdAt: new Date(),
                createdBy,
            };
            return state.group;
        },
        addStudentMembership: async (_targetDomainId, _schoolId, recordIds) => {
            for (const id of recordIds) state.studentMembership.add(id.toHexString());
            return recordIds.length;
        },
        addUserMembership: async (userIds) => {
            for (const userId of userIds) state.userMembership.add(userId);
            return userIds.length;
        },
        countStudentMembership: async () => state.studentMembership.size,
        countUserMembership: async () => state.userMembership.size,
        recordSuccess: async () => undefined,
        removeStudentMembership: async () => {
            state.studentMembership.clear();
        },
        removeUserMembership: async () => {
            state.userMembership.clear();
        },
        deleteGroup: async () => {
            state.deleted = true;
            state.group = null;
            return true;
        },
        logError: (message, context) => state.logs.push({ message, context }),
    };
    return { dependencies, state };
}

async function captureFailure(run: Promise<unknown>): Promise<any> {
    try {
        await run;
        return null;
    } catch (error) {
        return error;
    }
}

describe('P1.6 createGroupFromBoundUsers', () => {
    it('deduplicates users and creates one same-school group with exact membership', async () => {
        const records = [student(7), student(42)];
        const { dependencies, state } = fixture(records);
        const result = await createGroupFromBoundUsersWithDependencies(
            domainId,
            '暑期任务组',
            2,
            targets(7, 42, 7),
            { taskId: 'task-1' },
            dependencies,
        );

        expect(result.memberCount).to.equal(2);
        expect(result.group.schoolId.equals(schoolA)).to.equal(true);
        expect(state.studentMembership).to.have.lengthOf(2);
        expect([...state.userMembership]).to.deep.equal([7, 42]);
        expect(state.deleted).to.equal(false);
    });

    it('reports every missing or ambiguous binding before creating a group', async () => {
        const records = [student(7), student(7)];
        const { dependencies, state } = fixture(records, [7, 42]);
        const error = await captureFailure(createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7, 42), {}, dependencies));

        expect(error?.code).to.equal(403);
        expect(error?.params?.[2]).to.include('user7（UID 7）：绑定身份不唯一');
        expect(error?.params?.[2]).to.include('user42（UID 42）：没有有效的学生绑定记录');
        expect(state.group).to.equal(null);
    });

    it('rejects a mixed valid/invalid UID set instead of silently dropping the invalid assignment', async () => {
        const { dependencies, state } = fixture([student(7)]);
        const error = await captureFailure(
            createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, [...targets(7), { userId: 0, username: 'broken' }], {}, dependencies),
        );

        expect(error?.params?.[2]).to.include('任务包含非法用户 ID：0');
        expect(state.group).to.equal(null);
    });

    it('rejects cross-school members before any write', async () => {
        const { dependencies, state } = fixture([student(7, schoolA), student(42, schoolB)]);
        const error = await captureFailure(createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7, 42), {}, dependencies));

        expect(error?.params?.[2]).to.include('任务成员属于多个学校');
        expect(error?.params?.[2]).to.include(schoolA.toHexString());
        expect(error?.params?.[2]).to.include(schoolB.toHexString());
        expect(state.group).to.equal(null);
    });

    it('rolls back both membership mirrors and the new group after a write failure', async () => {
        const records = [student(7), student(42)];
        const { dependencies, state } = fixture(records);
        dependencies.addUserMembership = async (userIds) => {
            state.userMembership.add(userIds[0]);
            throw new Error('user mirror failed');
        };

        const error = await captureFailure(
            createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7, 42), { taskId: 'task-2' }, dependencies),
        );

        expect(error?.code).to.equal(500);
        expect(state.studentMembership.size).to.equal(0);
        expect(state.userMembership.size).to.equal(0);
        expect(state.deleted).to.equal(true);
        expect(state.logs[0].context).to.deep.include({ taskId: 'task-2', stage: 'add_user_membership' });
    });

    it('rolls back when the final UserModel membership count is incomplete', async () => {
        const records = [student(7), student(42)];
        const { dependencies, state } = fixture(records);
        dependencies.countUserMembership = async () => 1;

        const error = await captureFailure(createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7, 42), {}, dependencies));

        expect(error?.code).to.equal(500);
        expect(state.studentMembership.size).to.equal(0);
        expect(state.userMembership.size).to.equal(0);
        expect(state.deleted).to.equal(true);
        expect(state.logs[0].context).to.deep.include({
            stage: 'verify_user_membership',
            matchedStudents: 2,
            matchedUsers: 2,
            finalStudentMembers: 2,
            finalUserMembers: 1,
        });
    });

    it('treats Oplog failure as part of the same rollback boundary', async () => {
        const records = [student(7), student(42)];
        const { dependencies, state } = fixture(records);
        dependencies.recordSuccess = async () => {
            throw new Error('oplog insert failed');
        };

        const error = await captureFailure(
            createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7, 42), { taskId: 'task-oplog' }, dependencies),
        );

        expect(error?.code).to.equal(500);
        expect(state.studentMembership.size).to.equal(0);
        expect(state.userMembership.size).to.equal(0);
        expect(state.deleted).to.equal(true);
        expect(state.logs[0].context).to.deep.include({ taskId: 'task-oplog', stage: 'record_success' });
    });

    it('cleans up the planned group id when insert succeeds but createGroup throws', async () => {
        const records = [student(7), student(42)];
        const { dependencies, state } = fixture(records);
        dependencies.createGroup = async (targetDomainId, targetSchoolId, name, createdBy, plannedGroupId) => {
            state.group = {
                _id: plannedGroupId,
                domainId: targetDomainId,
                schoolId: targetSchoolId,
                name,
                createdAt: new Date(),
                createdBy,
            };
            throw new Error('insert acknowledgement lost');
        };

        const error = await captureFailure(
            createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7, 42), { taskId: 'task-create' }, dependencies),
        );

        expect(error?.code).to.equal(500);
        expect(error?.params?.[0]).to.equal('Task user group creation failed');
        expect(state.group).to.equal(null);
        expect(state.deleted).to.equal(true);
        expect(state.studentMembership.size).to.equal(0);
        expect(state.userMembership.size).to.equal(0);
        expect(state.logs[0].context).to.deep.include({ taskId: 'task-create', stage: 'create_group' });
        expect(state.logs[0].context.groupId).to.be.a('string').and.have.lengthOf(24);
    });

    it('logs unexpected preflight failures with task and stage context before rethrowing', async () => {
        const { dependencies, state } = fixture([student(7)]);
        dependencies.findStudents = async () => {
            throw new Error('students query failed');
        };

        const error = await captureFailure(
            createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7), { taskId: 'task-read' }, dependencies),
        );

        expect(error?.message).to.equal('students query failed');
        expect(state.group).to.equal(null);
        expect(state.logs).to.have.lengthOf(1);
        expect(state.logs[0].context).to.deep.include({
            taskId: 'task-read',
            stage: 'preflight',
            schoolId: null,
            groupId: null,
        });
    });

    it('surfaces rollback failure as a distinct 5xx and logs the failed operation', async () => {
        const records = [student(7)];
        const { dependencies, state } = fixture(records);
        dependencies.addUserMembership = async () => {
            throw new Error('write failed');
        };
        dependencies.removeStudentMembership = async () => {
            throw new Error('student rollback failed');
        };

        const error = await captureFailure(createGroupFromBoundUsersWithDependencies(domainId, '任务组', 2, targets(7), {}, dependencies));

        expect(error?.code).to.equal(500);
        expect(error?.params?.[0]).to.equal('Task user group rollback failed');
        expect(state.logs.at(-1)?.message).to.include('rollback failed');
        expect(state.logs.at(-1)?.context.rollbackFailures).to.deep.equal(['remove_student_membership: student rollback failed']);
    });

    it('uses caller-supplied plannedGroupId deterministically and rolls back that exact id on failure', async () => {
        const records = [student(7), student(42)];
        const { dependencies, state } = fixture(records);
        const plannedGroupId = new ObjectId();
        const result = await createGroupFromBoundUsersWithDependencies(
            domainId,
            '固定ID组',
            2,
            targets(7, 42),
            { taskId: 'task-planned', operationId: 'op-planned-1', plannedGroupId },
            dependencies,
        );
        expect(result.group._id.equals(plannedGroupId)).to.equal(true);
        expect(state.group?._id.equals(plannedGroupId)).to.equal(true);

        const failId = new ObjectId();
        const failFixture = fixture(records);
        let deletedId: ObjectId | null = null;
        failFixture.dependencies.addUserMembership = async () => {
            throw new Error('mirror boom');
        };
        failFixture.dependencies.deleteGroup = async (_d, gid) => {
            deletedId = gid;
            failFixture.state.deleted = true;
            failFixture.state.group = null;
            return true;
        };
        const err = await captureFailure(
            createGroupFromBoundUsersWithDependencies(
                domainId,
                '失败回滚固定ID组',
                2,
                targets(7, 42),
                { taskId: 'task-planned', operationId: 'op-planned-2', plannedGroupId: failId },
                failFixture.dependencies,
            ),
        );
        expect(err?.code).to.equal(500);
        expect(deletedId?.equals(failId)).to.equal(true);
        expect(failFixture.state.logs[0].context.operationId).to.equal('op-planned-2');
    });

    it('CR-O4-02: never calls onGroupPopulated when recordSuccess fails and triggers rollback, and never rolls back if onGroupPopulated fails after recordSuccess', async () => {
        const records = [student(7), student(42)];
        const failFix = fixture(records);
        let populatedOnFail = 0;
        failFix.dependencies.onGroupPopulated = async () => {
            populatedOnFail += 1;
        };
        failFix.dependencies.recordSuccess = async () => {
            throw new Error('oplog failed');
        };

        const error = await captureFailure(
            createGroupFromBoundUsersWithDependencies(domainId, '外推顺序组', 2, targets(7, 42), { taskId: 't-pop-1' }, failFix.dependencies),
        );
        expect(error?.code).to.equal(500);
        expect(failFix.state.deleted).to.equal(true);
        expect(populatedOnFail).to.equal(0);

        const orderFix = fixture(records);
        const events: string[] = [];
        orderFix.dependencies.recordSuccess = async () => {
            events.push('recordSuccess');
        };
        orderFix.dependencies.onGroupPopulated = async () => {
            events.push('onGroupPopulated');
            throw new Error('enqueue push unavailable');
        };
        const result = await createGroupFromBoundUsersWithDependencies(
            domainId,
            '外推不回滚组',
            2,
            targets(7, 42),
            { taskId: 't-pop-2' },
            orderFix.dependencies,
        );
        expect(result.memberCount).to.equal(2);
        expect(events).to.deep.equal(['recordSuccess', 'onGroupPopulated']);
        expect(orderFix.state.deleted).to.equal(false);
        expect(orderFix.state.logs.some((entry) => entry.message.includes('post-create hook failed'))).to.equal(true);
    });
});

describe('TASK.2 preflightGroupFromBoundUsers & reconcilePlannedGroupFromBoundUsers', () => {
    it('preflight rejects empty/too-long names, duplicate local names, missing schools, unbound, and cross-school targets before any write', async () => {
        const records = [student(7, schoolA), student(42, schoolA)];
        const baseDeps = {
            findStudents: async () => records,
            findExistingUserIds: async () => [7, 42],
            schoolExists: async () => true,
            findConflictingLocalGroup: async () => null as Pick<UserGroup, '_id' | 'name'> | null,
        };

        const ok = await preflightGroupFromBoundUsersWithDependencies(domainId, ' 寒假集训组 ', targets(7, 42, 7), baseDeps);
        expect(ok.groupName).to.equal('寒假集训组');
        expect(ok.schoolId.equals(schoolA)).to.equal(true);
        expect(ok.memberCount).to.equal(2);
        expect(ok.userIds).to.deep.equal([7, 42]);

        const emptyErr = await captureFailure(preflightGroupFromBoundUsersWithDependencies(domainId, '   ', targets(7), baseDeps));
        expect(emptyErr?.code).to.equal(403);
        expect(emptyErr?.params?.[2]).to.include('用户组名称不能为空');

        const longName = '组'.repeat(129);
        const longErr = await captureFailure(preflightGroupFromBoundUsersWithDependencies(domainId, longName, targets(7), baseDeps));
        expect(longErr?.code).to.equal(403);
        expect(longErr?.params?.[2]).to.include('128');

        const dupErr = await captureFailure(
            preflightGroupFromBoundUsersWithDependencies(domainId, '寒假集训组', targets(7, 42), {
                ...baseDeps,
                findConflictingLocalGroup: async () => ({ _id: new ObjectId(), name: '寒假集训组' }),
            }),
        );
        expect(dupErr?.code).to.equal(403);
        expect(dupErr?.params?.[2]).to.include('已存在');

        const missingSchoolErr = await captureFailure(
            preflightGroupFromBoundUsersWithDependencies(domainId, '寒假集训组', targets(7, 42), {
                ...baseDeps,
                schoolExists: async () => false,
            }),
        );
        expect(missingSchoolErr?.code).to.equal(403);

        const crossSchoolErr = await captureFailure(
            preflightGroupFromBoundUsersWithDependencies(domainId, '寒假集训组', targets(7, 42), {
                ...baseDeps,
                findStudents: async () => [student(7, schoolA), student(42, schoolB)],
            }),
        );
        expect(crossSchoolErr?.code).to.equal(403);
        expect(crossSchoolErr?.params?.[2]).to.include('多个学校');
    });

    it('reconciles a lost-response complete group without modifying it, repairs an untouched partial group, and refuses to touch externally modified groups', async () => {
        const records = [student(7, schoolA), student(42, schoolA)];
        const plannedId = new ObjectId();

        // 1. Not found when plannedGroupId is absent
        const missing = fixture(records);
        const notFoundRes = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '集训组',
            2,
            targets(7, 42),
            { taskId: 't1', operationId: 'op-1' },
            {
                ...missing.dependencies,
                getGroup: async () => null,
                countTotalStudentMembership: async () => 0,
            },
        );
        expect(notFoundRes.status).to.equal('not_found');

        // 2. Confirmed existing when plannedGroupId exists with complete exact membership (0 writes!)
        const complete = fixture(records);
        let writeCalls = 0;
        complete.state.group = {
            _id: plannedId,
            domainId,
            schoolId: schoolA,
            name: '集训组',
            createdAt: new Date(),
            createdBy: 2,
            origin: 'local',
            syncRevision: 1,
        };
        for (const r of records) complete.state.studentMembership.add(r._id.toHexString());
        complete.state.userMembership.add(7);
        complete.state.userMembership.add(42);
        const origAddStudent = complete.dependencies.addStudentMembership;
        complete.dependencies.addStudentMembership = async (...args) => {
            writeCalls++;
            return origAddStudent(...args);
        };
        const confirmedRes = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '集训组',
            2,
            targets(7, 42),
            { taskId: 't1', operationId: 'op-1' },
            {
                ...complete.dependencies,
                getGroup: async () => complete.state.group,
                countTotalStudentMembership: async () => complete.state.studentMembership.size,
            },
        );
        expect(confirmedRes.status).to.equal('confirmed_existing');
        expect(confirmedRes.group._id.equals(plannedId)).to.equal(true);
        expect(confirmedRes.memberCount).to.equal(2);
        expect(writeCalls).to.equal(0);

        // 3. Untouched partial group (e.g. failed rollback left plannedGroupId with 1/2 members) is repaired cleanly
        const partial = fixture(records);
        partial.state.group = {
            _id: plannedId,
            domainId,
            schoolId: schoolA,
            name: '集训组',
            createdAt: new Date(),
            createdBy: 2,
            origin: 'local',
            syncRevision: 1,
        };
        partial.state.studentMembership.add(records[0]._id.toHexString());
        const repairedRes = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '集训组',
            2,
            targets(7, 42),
            { taskId: 't1', operationId: 'op-2' },
            {
                ...partial.dependencies,
                getGroup: async () => partial.state.group,
                countTotalStudentMembership: async () => partial.state.studentMembership.size,
            },
        );
        expect(repairedRes.status).to.equal('repaired_existing');
        expect(partial.state.studentMembership.size).to.equal(2);
        expect([...partial.state.userMembership]).to.deep.equal([7, 42]);
        expect(partial.state.deleted).to.equal(false);

        // 4. Externally modified group (renamed or syncRevision > 1 or extra member) is NEVER deleted or modified
        const modified = fixture(records);
        let touched = false;
        modified.state.group = {
            _id: plannedId,
            domainId,
            schoolId: schoolA,
            name: '别人改过名字的组',
            createdAt: new Date(),
            createdBy: 2,
            origin: 'local',
            syncRevision: 2,
        };
        modified.dependencies.addStudentMembership = async () => {
            touched = true;
            return 0;
        };
        modified.dependencies.deleteGroup = async () => {
            touched = true;
            return true;
        };
        const conflictRes = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '集训组',
            2,
            targets(7, 42),
            { taskId: 't1', operationId: 'op-3' },
            {
                ...modified.dependencies,
                getGroup: async () => modified.state.group,
                countTotalStudentMembership: async () => 1,
            },
        );
        expect(conflictRes.status).to.equal('conflict_modified');
        expect(touched).to.equal(false);
    });

    it('CR-O4-01: runs onGroupRepaired after recordSuccess, allows retry #2 with own reconcileOperationId/reconcileRevision to return confirmed_existing, and still rejects subsequent external edits', async () => {
        const records = [student(7, schoolA), student(42, schoolA)];
        const plannedId = new ObjectId();

        // 1. If recordSuccess rejects, onGroupRepaired is NOT called and syncRevision stays 1
        const recFail = fixture(records);
        recFail.state.group = {
            _id: plannedId,
            domainId,
            schoolId: schoolA,
            name: '自修组',
            createdAt: new Date(),
            createdBy: 2,
            origin: 'local',
            syncRevision: 1,
        };
        recFail.state.studentMembership.add(records[0]._id.toHexString());
        let repairCallsOnFail = 0;
        const failErr = await captureFailure(
            reconcilePlannedGroupFromBoundUsersWithDependencies(
                domainId,
                plannedId,
                schoolA,
                '自修组',
                2,
                targets(7, 42),
                { taskId: 't-rep', operationId: 'op-rep-1' },
                {
                    ...recFail.dependencies,
                    getGroup: async () => recFail.state.group,
                    countTotalStudentMembership: async () => recFail.state.studentMembership.size,
                    recordSuccess: async () => {
                        throw new Error('oplog timeout');
                    },
                    onGroupRepaired: async () => {
                        repairCallsOnFail += 1;
                    },
                },
            ),
        );
        expect(failErr?.code).to.equal(500);
        expect(repairCallsOnFail).to.equal(0);
        expect(recFail.state.group.syncRevision).to.equal(1);

        // 2. Retry #1 repairs membership, commits recordSuccess BEFORE onGroupRepaired bumps syncRevision -> 2 with reconcileOperationId/reconcileRevision
        const live = fixture(records);
        live.state.group = {
            _id: plannedId,
            domainId,
            schoolId: schoolA,
            name: '自修组',
            createdAt: new Date(),
            createdBy: 2,
            origin: 'local',
            syncRevision: 1,
        };
        live.state.studentMembership.add(records[0]._id.toHexString());
        const sequence: string[] = [];
        const repairRes = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '自修组',
            2,
            targets(7, 42),
            { taskId: 't-rep', operationId: 'op-rep-1' },
            {
                ...live.dependencies,
                getGroup: async () => live.state.group,
                countTotalStudentMembership: async () => live.state.studentMembership.size,
                recordSuccess: async () => {
                    sequence.push('recordSuccess');
                },
                onGroupRepaired: async (_d, grp, opId) => {
                    sequence.push(`onGroupRepaired:${opId}`);
                    const nextRev = (grp.syncRevision ?? 1) + 1;
                    live.state.group = {
                        ...grp,
                        syncRevision: nextRev,
                        reconcileOperationId: opId,
                        reconcileRevision: nextRev,
                    };
                },
            },
        );
        expect(repairRes.status).to.equal('repaired_existing');
        expect(sequence).to.deep.equal(['recordSuccess', 'onGroupRepaired:op-rep-1']);
        expect(live.state.group?.syncRevision).to.equal(2);

        // 3. Retry #2 (e.g. crash before markAssignGroupOpCreated) with same operationId sees own repair revision -> confirmed_existing
        let retryRepairCalls = 0;
        const retryRes = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '自修组',
            2,
            targets(7, 42),
            { taskId: 't-rep', operationId: 'op-rep-1' },
            {
                ...live.dependencies,
                getGroup: async () => live.state.group,
                countTotalStudentMembership: async () => live.state.studentMembership.size,
                onGroupRepaired: async () => {
                    retryRepairCalls += 1;
                },
            },
        );
        expect(retryRes.status).to.equal('confirmed_existing');
        expect(retryRepairCalls).to.equal(0);

        // 4. Subsequent external edit bumps syncRevision to 3 (> reconcileRevision 2) -> conflict_modified
        live.state.group = { ...live.state.group!, syncRevision: 3 };
        const extConflict = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '自修组',
            2,
            targets(7, 42),
            { taskId: 't-rep', operationId: 'op-rep-1' },
            {
                ...live.dependencies,
                getGroup: async () => live.state.group,
                countTotalStudentMembership: async () => live.state.studentMembership.size,
            },
        );
        expect(extConflict.status).to.equal('conflict_modified');

        // 5. Post-commit failure inside onGroupRepaired is logged without failing repaired_existing
        const hookErrFix = fixture(records);
        hookErrFix.state.group = {
            _id: plannedId,
            domainId,
            schoolId: schoolA,
            name: '自修组',
            createdAt: new Date(),
            createdBy: 2,
            origin: 'local',
            syncRevision: 1,
        };
        hookErrFix.state.studentMembership.add(records[0]._id.toHexString());
        const postHookRes = await reconcilePlannedGroupFromBoundUsersWithDependencies(
            domainId,
            plannedId,
            schoolA,
            '自修组',
            2,
            targets(7, 42),
            { taskId: 't-rep', operationId: 'op-rep-2' },
            {
                ...hookErrFix.dependencies,
                getGroup: async () => hookErrFix.state.group,
                countTotalStudentMembership: async () => hookErrFix.state.studentMembership.size,
                onGroupRepaired: async () => {
                    throw new Error('bump revision failed');
                },
            },
        );
        expect(postHookRes.status).to.equal('repaired_existing');
        expect(hookErrFix.state.logs.some((entry) => entry.message.includes('repair post-hook failed'))).to.equal(true);
    });
});
