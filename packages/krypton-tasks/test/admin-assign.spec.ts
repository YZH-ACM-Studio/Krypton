import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PERM, PRIV } from '@hydrooj/common';
import type { TaskDoc, TaskGraph, TaskPointResult } from '../src/types';

const framework = require('../../../framework/framework');
const {
    localizeError,
    localizedErrorText,
    ForbiddenError,
    NotFoundError,
    PermissionError,
    SystemError,
    ValidationError,
} = require('../../hydrooj/src/error');
const { localizeErrorParameter } = framework;
const { InMemoryStudentDirectory } = require('../../hydrooj/src/lib/testing/in-memory-student-directory');
const {
    assertGroupsAttachable,
    describeGroupRefs,
    listAttachableGroups,
    parseGroupIdList,
} = require('../../hydrooj/src/lib/user-group-attach');
const { resolveStaffSchoolScope } = require('../../hydrooj/src/lib/staff-school-scope');
const { withStudentDirectory } = require('../../hydrooj/src/service/student-directory');

const domainId = 'admin-assign-test';
const schoolA = new ObjectId('67a100000000000000000001');
const schoolB = new ObjectId('67a100000000000000000002');
const groupA1 = new ObjectId('67a100000000000000000011');
const groupA2 = new ObjectId('67a100000000000000000012');
const groupB1 = new ObjectId('67a100000000000000000013');
const groupArchived = new ObjectId('67a100000000000000000014');

const simpleGraph: TaskGraph = {
    nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 } },
        { id: 'p1', type: 'task', position: { x: 0, y: 100 }, presetId: 'test_preset', name: '测试节点' },
        { id: 'end', type: 'end', position: { x: 0, y: 200 } },
    ],
    edges: [
        { id: 'e1', from: 'start', to: 'p1' },
        { id: 'e2', from: 'p1', to: 'end' },
    ],
};

interface FakeUser {
    _id: number;
    uname: string;
    priv: number;
    role: string;
    parentSchoolId?: ObjectId[];
    isVirtual?: boolean;
}

interface FakeStudent {
    _id: ObjectId;
    domainId: string;
    schoolId: ObjectId;
    studentId: string;
    realName: string;
    groupIds: ObjectId[];
    boundUserId: number | null;
    boundAt: Date | null;
    enrollmentYear?: number | null;
}

let server: MongoMemoryServer;
let client: MongoClient;
let db: ReturnType<MongoClient['db']>;
let taskModel: typeof import('../src/model').taskModel;
let collections: typeof import('../src/db');
const routes: Record<string, new () => any> = {};

let usersById = new Map<number, FakeUser>();
let studentsList: FakeStudent[] = [];
let directory: InstanceType<typeof InMemoryStudentDirectory>;
let oplogs: Array<{ event: string; payload: unknown }> = [];
let checkResult: TaskPointResult = { completed: true, current: 1, target: 1 };
let createGroupCalls = 0;
let userGroupsColl: ReturnType<ReturnType<MongoClient['db']>['collection']>;
let userGroupMemberships = new Map<number, Set<string>>();
let groupFailHook: ((stage: string, info: Record<string, any>) => void | Promise<void>) | null = null;
let userSearchCalls = {
    getById: 0,
    getByUname: 0,
    getPrefixList: 0,
    collFindQueries: [] as Array<Record<string, any>>,
};
let searchDelayHook: ((source: string) => Promise<void>) | null = null;
let groupExportLib: {
    preflightGroupFromBoundUsersWithDependencies: (...args: any[]) => Promise<any>;
    createGroupFromBoundUsersWithDependencies: (...args: any[]) => Promise<any>;
    reconcilePlannedGroupFromBoundUsersWithDependencies: (...args: any[]) => Promise<any>;
};

function makeStudent(
    uid: number | null,
    schoolId: ObjectId,
    studentId: string,
    realName: string,
    groupIds: ObjectId[],
): FakeStudent {
    return {
        _id: new ObjectId(),
        domainId,
        schoolId,
        studentId,
        realName,
        groupIds,
        boundUserId: uid,
        boundAt: uid ? new Date('2026-01-01T00:00:00Z') : null,
        enrollmentYear: 2024,
    };
}

function rebuildDirectory(opts: { omitGroupIds?: ObjectId[] } = {}) {
    const omitted = new Set((opts.omitGroupIds || []).map((id) => id.toHexString()));
    directory = new InMemoryStudentDirectory({
        schools: [
            { _id: schoolA, domainId, name: '一中', staffUids: [20] },
            { _id: schoolB, domainId, name: '二中', staffUids: [21] },
        ],
        groups: [
            { _id: groupA1, domainId, schoolId: schoolA, name: '一中集训一班', ownerUid: 20 },
            { _id: groupA2, domainId, schoolId: schoolA, name: '一中开放组', teacherAttachable: true },
            { _id: groupB1, domainId, schoolId: schoolB, name: '二中集训班', ownerUid: 21 },
            {
                _id: groupArchived,
                domainId,
                schoolId: schoolA,
                name: '一中归档组',
                teacherAttachable: true,
                archivedAt: new Date('2026-01-02T00:00:00Z'),
            },
        ].filter((g) => !omitted.has(g._id.toHexString())),
        students: studentsList,
    });
}

function makeActor(uid: number, opts: { systemAdmin?: boolean; manageTasks?: boolean; createTask?: boolean; parentSchoolId?: ObjectId[] } = {}) {
    return {
        _id: uid,
        uname: usersById.get(uid)?.uname || `user${uid}`,
        parentSchoolId: opts.parentSchoolId ?? [],
        hasPriv(priv: number) {
            if (priv === PRIV.PRIV_USER_PROFILE) return true;
            if (priv === PRIV.PRIV_EDIT_SYSTEM) return !!opts.systemAdmin;
            return false;
        },
        hasPerm(perm: bigint) {
            if (opts.systemAdmin) return true;
            if (perm === PERM.PERM_MANAGE_TASKS) return !!opts.manageTasks;
            if (perm === PERM.PERM_CREATE_TASK) return !!opts.createTask;
            return false;
        },
    };
}

function makeHandler(routeName: string, actor: ReturnType<typeof makeActor>, acceptJson = true) {
    const Cls = routes[routeName];
    assert.ok(Cls, `expected route "${routeName}" to be registered`);
    const instance = new Cls();
    instance.user = actor;
    instance.domain = { _id: domainId };
    instance.request = {
        headers: acceptJson ? { accept: 'application/json' } : {},
    };
    instance.response = {
        status: 200,
        body: undefined,
        redirect: undefined,
        type: '',
    };
    instance.checkPriv = (priv: number) => {
        if (!actor.hasPriv(priv)) throw new ForbiddenError();
    };
    instance.url = (name: string, params?: Record<string, any>) => {
        if (name === 'admin_userbind_group_detail' && params?.groupId) {
            return `/admin/userbind/groups/${params.groupId.toHexString()}`;
        }
        return `/${name}`;
    };
    return instance;
}

function withDir<T>(fn: () => Promise<T>): Promise<T> {
    return withStudentDirectory(directory, fn);
}

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri()).connect();
    db = client.db('krypton_tasks_admin_assign');

    const Module = require('node:module');
    const original = Module._load;

    const userBindModel = {
        async listSchools(d: string) {
            return directory.listSchools(d);
        },
        async listUserGroups(d: string) {
            return directory.listUserGroups(d);
        },
        async getUserGroup(d: string, id: ObjectId) {
            return userGroupsColl.findOne({ domainId: d, _id: id });
        },
        async findStudentByUserId(d: string, uid: number) {
            return directory.findStudentByUserId(d, uid);
        },
        async findStudentsByUserIds(d: string, uids: number[]) {
            return directory.findStudentsByUserIds(d, uids);
        },
        async searchBoundStudents(d: string, query: string, limit = 20) {
            return directory.searchBoundStudents(d, query, limit);
        },
        async listStudents(d: string, filter: any = {}) {
            if (searchDelayHook) await searchDelayHook('listStudents');
            let docs = studentsList.filter((s) => s.domainId === d);
            if (filter.schoolId) docs = docs.filter((s) => s.schoolId.equals(filter.schoolId));
            if (filter.groupId) docs = docs.filter((s) => s.groupIds.some((g) => g.equals(filter.groupId)));
            if (filter.boundOnly) docs = docs.filter((s) => typeof s.boundUserId === 'number' && s.boundUserId > 0);
            if (filter.query) {
                const q = String(filter.query).trim().toLowerCase();
                docs = docs.filter((s) => s.studentId.toLowerCase().includes(q) || s.realName.toLowerCase().includes(q));
            }
            const total = docs.length;
            const skip = filter.skip || 0;
            const limit = filter.limit || 100;
            return { docs: docs.slice(skip, skip + limit), total };
        },
        async preflightGroupFromBoundUsers(d: string, name: string, targets: Array<{ userId: number; username: string }>) {
            return groupExportLib.preflightGroupFromBoundUsersWithDependencies(d, name, targets, {
                findStudents: async (targetDomainId, userIds) =>
                    studentsList.filter((s) => s.domainId === targetDomainId && s.boundUserId !== null && userIds.includes(s.boundUserId)) as any,
                findExistingUserIds: async (userIds) => userIds.filter((u) => usersById.has(u)),
                schoolExists: async (targetDomainId, sid) => {
                    const schools = await directory.listSchools(targetDomainId);
                    return schools.some((s: any) => s._id.equals(sid));
                },
                findConflictingLocalGroup: async (targetDomainId, sid, groupName) =>
                    userGroupsColl.findOne({ domainId: targetDomainId, schoolId: sid, name: groupName, origin: { $ne: 'classsignin' } }) as any,
            });
        },
        async createGroupFromBoundUsers(
            d: string,
            name: string,
            createdBy: number,
            targets: Array<{ userId: number; username: string }>,
            context: any,
            recordSuccess: (res: any) => Promise<void>,
        ) {
            createGroupCalls++;
            return groupExportLib.createGroupFromBoundUsersWithDependencies(d, name, createdBy, targets, context, {
                findStudents: async (targetDomainId, userIds) =>
                    studentsList.filter((s) => s.domainId === targetDomainId && s.boundUserId !== null && userIds.includes(s.boundUserId)) as any,
                findExistingUserIds: async (userIds) => userIds.filter((u) => usersById.has(u)),
                createGroup: async (targetDomainId, sid, groupName, actorUid, groupId) => {
                    await groupFailHook?.('before_create_group', { targetDomainId, sid, groupName, actorUid, groupId });
                    const doc = {
                        _id: groupId,
                        domainId: targetDomainId,
                        schoolId: sid,
                        name: groupName,
                        createdAt: new Date(),
                        createdBy: actorUid,
                        origin: 'local' as const,
                        syncRevision: 1,
                    };
                    try {
                        await userGroupsColl.insertOne(doc);
                    } catch (e: any) {
                        if (e?.code === 11000) {
                            throw new ValidationError('name', null, localizedErrorText`Group name already exists in this school`);
                        }
                        throw e;
                    }
                    await groupFailHook?.('after_create_group', { doc });
                    return doc;
                },
                addStudentMembership: async (targetDomainId, sid, recordIds, userIds, gid) => {
                    await groupFailHook?.('before_add_student_membership', { recordIds, userIds, gid });
                    let matched = 0;
                    for (const s of studentsList) {
                        if (
                            s.domainId === targetDomainId &&
                            s.schoolId.equals(sid) &&
                            recordIds.some((id) => id.equals(s._id)) &&
                            s.boundUserId !== null &&
                            userIds.includes(s.boundUserId)
                        ) {
                            matched++;
                            if (!s.groupIds.some((g) => g.equals(gid))) s.groupIds.push(gid);
                        }
                    }
                    return matched;
                },
                addUserMembership: async (userIds, gid) => {
                    await groupFailHook?.('before_add_user_membership', { userIds, gid });
                    let matched = 0;
                    for (const uid of userIds) {
                        if (usersById.has(uid)) {
                            matched++;
                            let set = userGroupMemberships.get(uid);
                            if (!set) {
                                set = new Set();
                                userGroupMemberships.set(uid, set);
                            }
                            set.add(gid.toHexString());
                        }
                    }
                    return matched;
                },
                countStudentMembership: async (targetDomainId, recordIds, gid) =>
                    studentsList.filter(
                        (s) => s.domainId === targetDomainId && recordIds.some((id) => id.equals(s._id)) && s.groupIds.some((g) => g.equals(gid)),
                    ).length,
                countUserMembership: async (userIds, gid) =>
                    userIds.filter((uid) => userGroupMemberships.get(uid)?.has(gid.toHexString())).length,
                recordSuccess: async (res) => {
                    await groupFailHook?.('before_record_success', { res });
                    await recordSuccess(res);
                    await groupFailHook?.('after_record_success', { res });
                },
                removeStudentMembership: async (targetDomainId, recordIds, gid) => {
                    await groupFailHook?.('remove_student_membership', { recordIds, gid });
                    for (const s of studentsList) {
                        if (s.domainId === targetDomainId && recordIds.some((id) => id.equals(s._id))) {
                            s.groupIds = s.groupIds.filter((g) => !g.equals(gid));
                        }
                    }
                },
                removeUserMembership: async (userIds, gid) => {
                    await groupFailHook?.('remove_user_membership', { userIds, gid });
                    for (const uid of userIds) {
                        userGroupMemberships.get(uid)?.delete(gid.toHexString());
                    }
                },
                deleteGroup: async (targetDomainId, gid) => {
                    await groupFailHook?.('delete_group', { gid });
                    const res = await userGroupsColl.deleteOne({ domainId: targetDomainId, _id: gid });
                    return res.deletedCount === 1;
                },
                logError: () => undefined,
            });
        },
        async reconcilePlannedGroupFromBoundUsers(
            d: string,
            plannedGroupId: ObjectId,
            expectedSchoolId: ObjectId,
            expectedName: string,
            expectedActorUid: number,
            targets: Array<{ userId: number; username: string }>,
            context: any,
            recordSuccess: (res: any) => Promise<void>,
        ) {
            return groupExportLib.reconcilePlannedGroupFromBoundUsersWithDependencies(
                d,
                plannedGroupId,
                expectedSchoolId,
                expectedName,
                expectedActorUid,
                targets,
                context,
                {
                    findStudents: async (targetDomainId, userIds) =>
                        studentsList.filter((s) => s.domainId === targetDomainId && s.boundUserId !== null && userIds.includes(s.boundUserId)) as any,
                    findExistingUserIds: async (userIds) => userIds.filter((u) => usersById.has(u)),
                    getGroup: async (targetDomainId, gid) => userGroupsColl.findOne({ domainId: targetDomainId, _id: gid }) as any,
                    countTotalStudentMembership: async (targetDomainId, gid) =>
                        studentsList.filter((s) => s.domainId === targetDomainId && s.groupIds.some((g) => g.equals(gid))).length,
                    addStudentMembership: async (targetDomainId, sid, recordIds, userIds, gid) => {
                        let matched = 0;
                        for (const s of studentsList) {
                            if (
                                s.domainId === targetDomainId &&
                                s.schoolId.equals(sid) &&
                                recordIds.some((id) => id.equals(s._id)) &&
                                s.boundUserId !== null &&
                                userIds.includes(s.boundUserId)
                            ) {
                                matched++;
                                if (!s.groupIds.some((g) => g.equals(gid))) s.groupIds.push(gid);
                            }
                        }
                        return matched;
                    },
                    addUserMembership: async (userIds, gid) => {
                        let matched = 0;
                        for (const uid of userIds) {
                            if (usersById.has(uid)) {
                                matched++;
                                let set = userGroupMemberships.get(uid);
                                if (!set) {
                                    set = new Set();
                                    userGroupMemberships.set(uid, set);
                                }
                                set.add(gid.toHexString());
                            }
                        }
                        return matched;
                    },
                    countStudentMembership: async (targetDomainId, recordIds, gid) =>
                        studentsList.filter(
                            (s) => s.domainId === targetDomainId && recordIds.some((id) => id.equals(s._id)) && s.groupIds.some((g) => g.equals(gid)),
                        ).length,
                    countUserMembership: async (userIds, gid) =>
                        userIds.filter((uid) => userGroupMemberships.get(uid)?.has(gid.toHexString())).length,
                    recordSuccess,
                    logError: () => undefined,
                },
            );
        },
        async removeStudentFromGroupForTest(uid: number, gid: ObjectId) {
            for (const s of studentsList) {
                if (s.boundUserId === uid) s.groupIds = s.groupIds.filter((g) => !g.equals(gid));
            }
            userGroupMemberships.get(uid)?.delete(gid.toHexString());
        },
    };

    const UserModel = {
        coll: {
            find(query: Record<string, any>) {
                userSearchCalls.collFindQueries.push(query);
                let lim = 50;
                const chain = {
                    limit(n: number) {
                        lim = n;
                        return chain;
                    },
                    async toArray() {
                        const expr = query?.unameLower;
                        const pattern = typeof expr === 'object' && expr !== null ? String(expr.$regex ?? '') : '';
                        const flags = typeof expr === 'object' && expr !== null && typeof expr.$options === 'string' ? expr.$options : '';
                        const re = new RegExp(pattern, flags);
                        const excludeVirtual = query?.isVirtual?.$ne === true;
                        return Array.from(usersById.values())
                            .filter((u) => re.test(u.uname.toLowerCase()) && (!excludeVirtual || u.isVirtual !== true))
                            .slice(0, lim)
                            .map((u) => ({ _id: u._id, ...(u.isVirtual ? { isVirtual: true } : {}) }));
                    },
                };
                return chain;
            },
        },
        async getById(_d: string, uid: number) {
            userSearchCalls.getById++;
            if (searchDelayHook) await searchDelayHook('getById');
            return usersById.get(uid) ?? null;
        },
        async getByUname(_d: string, uname: string) {
            userSearchCalls.getByUname++;
            if (searchDelayHook) await searchDelayHook('getByUname');
            const lower = uname.trim().toLowerCase();
            for (const u of usersById.values()) {
                if (u.uname.toLowerCase() === lower) return u;
            }
            return null;
        },
        async getPrefixList(_d: string, prefix: string, limit = 50) {
            userSearchCalls.getPrefixList++;
            if (searchDelayHook) await searchDelayHook('getPrefixList');
            const lower = prefix.trim().toLowerCase();
            return Array.from(usersById.values())
                .filter((u) => u.uname.toLowerCase().startsWith(lower))
                .slice(0, limit);
        },
        async getList(_d: string, uids: number[]) {
            const out: Record<number, any> = {};
            for (const uid of uids) {
                const found = usersById.get(uid);
                out[uid] = found ?? { _id: 0, uname: 'Unknown User', priv: 0, role: 'guest' };
            }
            return out;
        },
    };

    const hydro = {
        ...framework,
        PERM,
        PRIV,
        db,
        ObjectId,
        localizeError,
        localizeErrorParameter,
        localizedErrorText,
        ForbiddenError,
        NotFoundError,
        PermissionError,
        SystemError,
        ValidationError,
        DocumentModel: {
            TYPE_CONTEST: 30,
            TYPE_TRAINING: 40,
            coll: {
                find: () => {
                    const chain: any = {
                        project: () => chain,
                        sort: () => chain,
                        limit: () => chain,
                        toArray: async () => [],
                    };
                    return chain;
                },
            },
        },
        ProblemModel: {
            assertProblemAclDomain: () => undefined,
            assertProblemBankSelection: async () => undefined,
            getMulti: () => ({ toArray: async () => [] }),
        },
        UserModel,
        OplogModel: {
            async log(_handler: unknown, event: string, payload: unknown) {
                oplogs.push({ event, payload });
            },
        },
        Handler: class {
            response: Record<string, any> = {};
            request: Record<string, any> = { headers: {} };
            checkPriv() {}
            url(name: string) {
                return `/${name}`;
            }
        },
        param: () => () => undefined,
        assertGroupsAttachable,
        describeGroupRefs,
        listAttachableGroups,
        parseGroupIdList,
        resolveStaffSchoolScope,
        listCanonicalProblemTagOptions: async () => [],
        requireAuthToken: async () => ({}),
    };

    const srcPaths = [
        require.resolve('../src/db.ts'),
        require.resolve('../src/presets.ts'),
        require.resolve('../src/model.ts'),
        require.resolve('../src/handler.ts'),
        require.resolve('../../krypton-userbind/src/group-export.ts'),
    ];
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename.includes('/krypton-tasks/src/') || parent?.filename.includes('/krypton-userbind/src/')) {
                if (request === 'hydrooj') return hydro;
                if (request === '@hydrooj/krypton-userbind') return { userBindModel };
                if (parent?.filename.includes('/krypton-tasks/src/') && request === './presets') {
                    return {
                        createTaskBatchCache: () => ({ studentsByUserId: new Map() }),
                        isLivePreset: () => false,
                        listTagAcCountOptions: async () => [],
                        presetSummaries: () => [],
                        runChecker: async () => checkResult,
                        taskPointPresets: {},
                        validateTagAcCountGraph: async () => undefined,
                    };
                }
            }
            return original.call(this, request, parent, isMain);
        };
        for (const p of srcPaths) delete require.cache[p];
        groupExportLib = require('../../krypton-userbind/src/group-export');
        collections = require('../src/db');
        taskModel = require('../src/model').taskModel;
        require('../src/handler').applyHandlers({
            Route(name: string, _path: string, ctor: new () => unknown) {
                routes[name] = ctor;
            },
        });
    } finally {
        Module._load = original;
    }
    userGroupsColl = db.collection('userbind.user_groups');
    await userGroupsColl.createIndex(
        { domainId: 1, schoolId: 1, name: 1 },
        { unique: true, name: 'userbind_user_groups_local_name_uidx', partialFilterExpression: { origin: 'local' } },
    );
    await collections.ensureIndexes();
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(async () => {
    for (const coll of await db.collections()) await coll.deleteMany({});
    oplogs = [];
    createGroupCalls = 0;
    userGroupMemberships = new Map();
    groupFailHook = null;
    userSearchCalls = { getById: 0, getByUname: 0, getPrefixList: 0, collFindQueries: [] };
    searchDelayHook = null;
    checkResult = { completed: true, current: 1, target: 1 };
    usersById = new Map<number, FakeUser>([
        [2, { _id: 2, uname: 'root', priv: PRIV.PRIV_USER_PROFILE | PRIV.PRIV_EDIT_SYSTEM, role: 'root' }],
        [20, { _id: 20, uname: 'teacherA', priv: PRIV.PRIV_USER_PROFILE, role: 'default', parentSchoolId: [schoolA] }],
        [21, { _id: 21, uname: 'teacherB', priv: PRIV.PRIV_USER_PROFILE, role: 'default', parentSchoolId: [schoolB] }],
        [101, { _id: 101, uname: 'alice_101', priv: PRIV.PRIV_USER_PROFILE, role: 'default' }],
        [102, { _id: 102, uname: 'bob_102', priv: PRIV.PRIV_USER_PROFILE, role: 'default' }],
        [103, { _id: 103, uname: 'carol_103', priv: PRIV.PRIV_USER_PROFILE, role: 'default' }],
        [104, { _id: 104, uname: 'dave_104', priv: PRIV.PRIV_USER_PROFILE, role: 'default' }],
        [105, { _id: 105, uname: 'erin_105', priv: PRIV.PRIV_USER_PROFILE, role: 'default' }],
        [106, { _id: 106, uname: 'frank_unbound', priv: PRIV.PRIV_USER_PROFILE, role: 'default' }],
        [107, { _id: 107, uname: 'banned_user', priv: 0, role: 'guest' }],
        [201, { _id: 201, uname: 'schoolB_stu', priv: PRIV.PRIV_USER_PROFILE, role: 'default' }],
    ]);
    studentsList = [
        makeStudent(101, schoolA, '20240001', '甲同学', [groupA1]),
        makeStudent(102, schoolA, '20240002', '乙同学', [groupA1, groupA2]), // overlaps groupA1 and groupA2!
        makeStudent(103, schoolA, '20240003', '丙同学', [groupA2]),
        makeStudent(104, schoolA, '20240004', '丁同学', [groupA1]),
        makeStudent(105, schoolA, '20240005', '戊同学', [groupA2]),
        makeStudent(null, schoolA, '20240099', '未绑定学生', [groupA1, groupA2]), // unbound overlapping!
        makeStudent(201, schoolB, '20240201', '外校同学', [groupB1]),
    ];
    rebuildDirectory();
});

async function createTaskDoc(extra: Partial<TaskDoc> = {}) {
    return taskModel.createTask(domainId, 20, {
        title: '指定参与测试任务',
        graph: simpleGraph,
        access: { type: 'public' },
        isActive: true,
        countsAsStay: true,
        admissionMode: 'auto',
        ...extra,
    });
}

describe('Q38 / §3.1 #4: assignMode admin_only vs legacy missing field', () => {
    it('forbids student self-claim on admin_only tasks at both handler and model layers while preserving admin assignment and visibility', async () => {
        const tid = await createTaskDoc({ assignMode: 'admin_only' });
        const studentActor = makeActor(101);

        // Student can still view the task detail (visibility preserved)
        const detail = makeHandler('tasks_detail', studentActor, false);
        await withDir(() => detail.get({ domainId }, tid));
        assert.equal(detail.response.body.task.assignMode, 'admin_only');

        // Student self-claim via handler must fail closed with clear Chinese error
        await assert.rejects(
            withDir(() => detail.postClaim({ domainId }, tid)),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('仅允许管理员指定'),
        );

        // Direct model self-claim (assignedBy = 0) must also fail closed
        await assert.rejects(
            taskModel.assignTask(domainId, tid, 101, 0),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('仅允许管理员指定'),
        );
        assert.equal((await taskModel.getTask(domainId, tid))?.currentAssignments, 0);

        // Admin assignment takes effect immediately without requiring student re-claim, and student cannot cancel
        const aid = await taskModel.assignTask(domainId, tid, 101, 2, '指定参与');
        const saved = await taskModel.getAssignment(domainId, aid);
        assert.equal(saved?.canCancel, false);
        assert.equal(saved?.assignedBy, 2);
        await assert.rejects(
            taskModel.cancelAssignment(domainId, aid, 101),
            (err: any) => err?.name === 'ForbiddenError',
        );
    });

    it('treats legacy tasks missing assignMode as self_or_admin without backfilling on read', async () => {
        const tid = await createTaskDoc();
        // Simulate legacy stored document with no assignMode key at all
        await collections.tasksColl.updateOne({ domainId, _id: tid }, { $unset: { assignMode: '' } as any });

        const studentActor = makeActor(101);
        const detail = makeHandler('tasks_detail', studentActor, false);
        await withDir(() => detail.get({ domainId }, tid));

        // Read must NOT backfill assignMode in DB
        const rawDoc = await collections.tasksColl.findOne({ domainId, _id: tid });
        assert.equal(Object.hasOwn(rawDoc || {}, 'assignMode'), false);

        // Student self-claim works as before
        await withDir(() => detail.postClaim({ domainId }, tid));
        const [assignment] = await taskModel.getTaskAssignments(domainId, tid);
        assert.equal(assignment.userId, 101);
        assert.equal(assignment.canCancel, true);
    });

    it('persists assignMode via AdminTasksEditHandler and rejects invalid assignMode values', async () => {
        const admin = makeActor(2, { systemAdmin: true });
        const edit = makeHandler('admin_tasks_edit', admin, false);
        await withDir(() =>
            edit.post(
                { domainId },
                undefined,
                '仅指定任务',
                '',
                '',
                JSON.stringify(simpleGraph),
                JSON.stringify({ type: 'public' }),
                true,
                '',
                '',
                '',
                '',
                0,
                false,
                'auto',
                0,
                'admin_only',
            ),
        );
        const docs = await collections.tasksColl.find({ domainId, title: '仅指定任务' }).toArray();
        assert.equal(docs.length, 1);
        assert.equal(docs[0].assignMode, 'admin_only');

        await assert.rejects(
            withDir(() =>
                edit.post(
                    { domainId },
                    undefined,
                    '非法模式任务',
                    '',
                    '',
                    JSON.stringify(simpleGraph),
                    JSON.stringify({ type: 'public' }),
                    true,
                    '',
                    '',
                    '',
                    '',
                    0,
                    false,
                    'auto',
                    0,
                    'invalid_mode',
                ),
            ),
            (err: any) => err?.name === 'ValidationError',
        );
    });
});

describe('TASK.1 / X07 / A74 / A76: multi-source expansion, deduplication, preview, and atomic commit', () => {
    it('searches students by UID/username/studentId/realName within actor authorized scope', async () => {
        const tid = await createTaskDoc();
        await taskModel.assignTask(domainId, tid, 102, 0); // self-claimed

        // Restricted teacherA (schoolA only) searches across all students
        const teacherA = makeActor(20, { createTask: true, parentSchoolId: [schoolA] });
        const searchA = makeHandler('admin_tasks_assign_students', teacherA, true);
        await withDir(() => searchA.get({ domainId }, tid, '2024', 30));
        const uidsForTeacherA = searchA.response.body.results.map((r: any) => r.uid);
        assert.ok(uidsForTeacherA.includes(101));
        assert.ok(uidsForTeacherA.includes(102));
        assert.ok(!uidsForTeacherA.includes(201), 'restricted teacher must not see schoolB student');
        const bobRow = searchA.response.body.results.find((r: any) => r.uid === 102);
        assert.equal(bobRow.existingStatus, 'pending');
        assert.equal(bobRow.existingCanCancel, true);

        // Restricted teacherA searching schoolB student by exact UID gets empty results
        await withDir(() => searchA.get({ domainId }, tid, '201', 30));
        assert.deepEqual(searchA.response.body.results, []);

        // System admin can search by username, realName, UID, and sees both schools + unbound domain user
        const root = makeActor(2, { systemAdmin: true });
        const searchRoot = makeHandler('admin_tasks_assign_students', root, true);
        await withDir(() => searchRoot.get({ domainId }, tid, '外校同学', 30));
        assert.deepEqual(searchRoot.response.body.results.map((r: any) => r.uid), [201]);

        await withDir(() => searchRoot.get({ domainId }, tid, 'frank_unbound', 30));
        assert.deepEqual(searchRoot.response.body.results.map((r: any) => r.uid), [106]);
    });

    it('deduplicates overlapping groups, checked students, and manual UIDs, reports skipped reasons, and preserves A74/A76 semantics', async () => {
        // A74: task originally has 甲(101) admin-assigned and 乙(102) self-claimed with progress & completed status!
        const tid = await createTaskDoc({ maxAssignments: 10, countsAsStay: true });
        await taskModel.assignTask(domainId, tid, 101, 2, '原有甲');
        const bobAid = await taskModel.assignTask(domainId, tid, 102, 0, '乙自领');
        const bobChecked = await taskModel.checkTaskCompletion(domainId, bobAid);
        assert.equal(bobChecked.assignment.status, 'completed');
        const originalCompletedAt = bobChecked.assignment.completedAt!;
        assert.equal(await taskModel.countStayEvents(domainId, 102), 1);

        const root = makeActor(2, { systemAdmin: true });
        const previewHandler = makeHandler('admin_tasks_assign_preview', root, true);
        // Overlapping selection: groupA1 (101, 102, 104, unbound) + groupA2 (102, 103, 105, unbound) + uids [102, 103, 99999, 107]
        const selection = {
            groupIds: [groupA1.toHexString(), groupA2.toHexString()],
            uids: [102, 103, 99999, 107],
        };
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(selection)));
        const preview = previewHandler.response.body;

        assert.deepEqual(preview.selectedUids, [101, 102, 103, 104, 105]);
        assert.equal(preview.selectedCount, 5);
        assert.ok(preview.duplicateInputCount >= 3, 'overlapping 102, 103 across groups and uids must count duplicates');
        assert.equal(preview.alreadyAdminCount, 1); // 101
        assert.equal(preview.upgradeFromSelfClaimCount, 1); // 102
        assert.equal(preview.newClaimCount, 3); // 103, 104, 105
        assert.equal(preview.completedInSelectionCount, 1); // 102
        assert.equal(preview.currentAssignments, 2); // 101 + 102
        assert.equal(preview.maxAssignments, 10);
        assert.equal(preview.remainingCapacity, 8);
        assert.equal(preview.projectedAssignments, 5);
        assert.equal(preview.exceedsMaxAssignments, false);
        assert.equal(preview.canCommit, true);
        assert.equal(preview.skippedTotal, 3); // 1 deduplicated unbound student + 99999 not found + 107 inactive/guest
        assert.equal(typeof preview.previewFingerprint, 'string');
        assert.ok(preview.previewFingerprint.length >= 16);

        // Now test strict A74 selection: select ONLY 乙(102) and 丙(103), leaving 甲(101) out of selection!
        const a74Selection = { uids: [102, 103] };
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(a74Selection)));
        const a74Preview = previewHandler.response.body;
        assert.deepEqual(a74Preview.selectedUids, [102, 103]);
        assert.equal(a74Preview.upgradeFromSelfClaimCount, 1);
        assert.equal(a74Preview.newClaimCount, 1);
        assert.equal(a74Preview.alreadyAdminCount, 0);

        const assignHandler = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            assignHandler.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '指定复核',
                JSON.stringify(a74Selection),
                a74Preview.previewFingerprint,
                a74Preview.expectedCurrentAssignments,
                String(a74Preview.expectedMaxAssignments ?? ''),
                a74Preview.selectedCount,
                a74Preview.newClaimCount,
                a74Preview.upgradeFromSelfClaimCount,
                a74Preview.alreadyAdminCount,
            ),
        );

        const commitRes = assignHandler.response.body;
        assert.equal(commitRes.success, true);
        assert.deepEqual(commitRes.selectedUids, [102, 103], 'commit must keep exact selected UIDs, never substituting all task participants');
        assert.equal(commitRes.created, 1);
        assert.equal(commitRes.upgraded, 1);
        assert.equal(commitRes.unchanged, 0);
        assert.equal(commitRes.currentAssignments, 3); // 甲 + 乙 + 丙, NOT 4!
        assert.equal(createGroupCalls, 0, 'A76: must not create user group when not requested');

        // Verify 乙(102) kept completed status, original completedAt, progress, and EXACTLY 1 stay event!
        const bobAfter = await taskModel.getAssignment(domainId, bobAid);
        assert.equal(bobAfter?.status, 'completed');
        assert.equal(bobAfter?.completedAt?.getTime(), originalCompletedAt.getTime());
        assert.deepEqual(bobAfter?.progress, bobChecked.assignment.progress);
        assert.equal(bobAfter?.canCancel, false);
        assert.equal(bobAfter?.assignedBy, 2);
        assert.equal(await taskModel.countStayEvents(domainId, 102), 1);

        // Verify 甲(101) is untouched in the task
        const allActive = await taskModel.getTaskAssignments(domainId, tid, { status: { $ne: 'cancelled' } });
        assert.deepEqual(allActive.map((a) => a.userId).sort((a, b) => a - b), [101, 102, 103]);

        // Verify oplog never leaks realName, studentId, or raw UID list
        const serializedLogs = JSON.stringify(oplogs);
        assert.ok(!serializedLogs.includes('乙同学'));
        assert.ok(!serializedLogs.includes('20240002'));
        assert.ok(!serializedLogs.includes('102'));
    });

    it('rejects overflow atomically without truncating, distinguishes admission quota from maxAssignments, and allows 0-new-claim upgrades when full', async () => {
        // quota=1 (soft admission cap), maxAssignments=2 (hard claim cap)
        const tid = await createTaskDoc({ admissionMode: 'quota', quota: 1, maxAssignments: 2 });
        await taskModel.assignTask(domainId, tid, 101, 0); // self-claim 1 of 2
        await taskModel.assignTask(domainId, tid, 102, 0); // self-claim 2 of 2 (task full!)

        const root = makeActor(2, { systemAdmin: true });
        const previewHandler = makeHandler('admin_tasks_assign_preview', root, true);

        // Selecting [102, 103] requires 1 new claim -> 2 + 1 = 3 > 2 -> blocked, NOT truncated!
        const overSelection = { uids: [102, 103] };
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(overSelection)));
        const overPreview = previewHandler.response.body;
        assert.equal(overPreview.exceedsMaxAssignments, true);
        assert.equal(overPreview.overCapacityBy, 1);
        assert.equal(overPreview.admissionQuota, 1);
        assert.equal(overPreview.maxAssignments, 2);
        assert.equal(overPreview.canCommit, false);
        assert.ok(overPreview.blockingReasons.some((r: string) => r.includes('不会自动截断') || r.includes('截断')));

        const assignHandler = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            assignHandler.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '',
                JSON.stringify(overSelection),
                overPreview.previewFingerprint,
                overPreview.expectedCurrentAssignments,
                String(overPreview.expectedMaxAssignments),
                overPreview.selectedCount,
                overPreview.newClaimCount,
                overPreview.upgradeFromSelfClaimCount,
                overPreview.alreadyAdminCount,
            ),
        );
        assert.equal(assignHandler.response.status, 409);
        assert.equal(assignHandler.response.body.success, false);
        assert.equal(assignHandler.response.body.conflict.code, 'capacity_exceeded');
        // Zero partial writes: 103 NOT inserted AND 102 NOT upgraded!
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 2);
        const bobRow = await collections.assignmentsColl.findOne({ domainId, taskId: tid, userId: 102 });
        assert.equal(bobRow?.canCancel, true);

        // Selecting [101, 102] has newClaimCount = 0 -> allowed even when full!
        const upgradeOnly = { uids: [101, 102] };
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(upgradeOnly)));
        const upgradePreview = previewHandler.response.body;
        assert.equal(upgradePreview.newClaimCount, 0);
        assert.equal(upgradePreview.upgradeFromSelfClaimCount, 2);
        assert.equal(upgradePreview.exceedsMaxAssignments, false);
        assert.equal(upgradePreview.canCommit, true);

        const assignOk = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            assignOk.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '满额转指定',
                JSON.stringify(upgradeOnly),
                upgradePreview.previewFingerprint,
                upgradePreview.expectedCurrentAssignments,
                String(upgradePreview.expectedMaxAssignments),
                upgradePreview.selectedCount,
                upgradePreview.newClaimCount,
                upgradePreview.upgradeFromSelfClaimCount,
                upgradePreview.alreadyAdminCount,
            ),
        );
        assert.equal(assignOk.response.status, 200);
        assert.equal(assignOk.response.body.upgraded, 2);
        assert.equal(assignOk.response.body.currentAssignments, 2);
    });

    it('rejects inactive tasks both at preview and when deactivated between preview and commit', async () => {
        const tid = await createTaskDoc({ isActive: true });
        const root = makeActor(2, { systemAdmin: true });
        const previewHandler = makeHandler('admin_tasks_assign_preview', root, true);
        const selection = { uids: [101, 102] };
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(selection)));
        const preview = previewHandler.response.body;
        assert.equal(preview.canCommit, true);

        // Deactivate task before admin clicks confirm!
        await taskModel.updateTask(domainId, tid, { isActive: false });

        const assignHandler = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            assignHandler.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '',
                JSON.stringify(selection),
                preview.previewFingerprint,
                preview.expectedCurrentAssignments,
                '',
                preview.selectedCount,
                preview.newClaimCount,
                preview.upgradeFromSelfClaimCount,
                preview.alreadyAdminCount,
            ),
        );
        assert.equal(assignHandler.response.status, 409);
        assert.equal(assignHandler.response.body.conflict.code, 'task_inactive');
        assert.equal(assignHandler.response.body.preview.taskIsActive, false);
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);

        // Direct assignTasksBatch also rejects inactive task
        await assert.rejects(
            taskModel.assignTasksBatch(domainId, tid, [101], 2),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('已停用'),
        );
    });

    it('detects capacity or roster changes before confirm and handles two admins racing concurrently', async () => {
        const tid = await createTaskDoc({ maxAssignments: 3 });
        const root = makeActor(2, { systemAdmin: true });
        const previewHandler = makeHandler('admin_tasks_assign_preview', root, true);

        // Case 1: maxAssignments lowered between preview and confirm
        const sel = { uids: [101, 102, 103] };
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(sel)));
        const snap = previewHandler.response.body;
        assert.equal(snap.canCommit, true);

        await taskModel.updateTask(domainId, tid, { maxAssignments: 2 });
        const commitDrift = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            commitDrift.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '',
                JSON.stringify(sel),
                snap.previewFingerprint,
                snap.expectedCurrentAssignments,
                String(snap.expectedMaxAssignments),
                snap.selectedCount,
                snap.newClaimCount,
                snap.upgradeFromSelfClaimCount,
                snap.alreadyAdminCount,
            ),
        );
        assert.equal(commitDrift.response.status, 409);
        assert.equal(commitDrift.response.body.conflict.code, 'capacity_exceeded');
        assert.equal(commitDrift.response.body.preview.maxAssignments, 2);
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);

        // Case 2: group roster changed between preview and confirm
        await taskModel.updateTask(domainId, tid, { maxAssignments: 10 });
        const groupSel = { groupIds: [groupA2.toHexString()] };
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(groupSel)));
        const groupSnap = previewHandler.response.body;
        assert.deepEqual(groupSnap.selectedUids, [102, 103, 105]);

        // Add 104 into groupA2 before confirm!
        studentsList.find((s) => s.boundUserId === 104)!.groupIds.push(groupA2);
        rebuildDirectory();

        const commitRosterDrift = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            commitRosterDrift.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '',
                JSON.stringify(groupSel),
                groupSnap.previewFingerprint,
                groupSnap.expectedCurrentAssignments,
                String(groupSnap.expectedMaxAssignments),
                groupSnap.selectedCount,
                groupSnap.newClaimCount,
                groupSnap.upgradeFromSelfClaimCount,
                groupSnap.alreadyAdminCount,
            ),
        );
        assert.equal(commitRosterDrift.response.status, 409);
        assert.equal(commitRosterDrift.response.body.conflict.code, 'preview_stale');
        assert.deepEqual(commitRosterDrift.response.body.preview.selectedUids, [102, 103, 104, 105]);
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);

        // Case 3: two admins concurrently confirm when capacity fits only one
        const raceTid = await createTaskDoc({ maxAssignments: 2 });
        const admin1 = makeActor(2, { systemAdmin: true });
        const admin2 = makeActor(20, { createTask: true, manageTasks: true, systemAdmin: true });
        const p1 = makeHandler('admin_tasks_assign_preview', admin1, true);
        const p2 = makeHandler('admin_tasks_assign_preview', admin2, true);
        await withDir(() => p1.post({ domainId }, raceTid, JSON.stringify({ uids: [101, 102] })));
        await withDir(() => p2.post({ domainId }, raceTid, JSON.stringify({ uids: [103, 104] })));
        const snap1 = p1.response.body;
        const snap2 = p2.response.body;

        const c1 = makeHandler('admin_tasks_assign', admin1, true);
        const c2 = makeHandler('admin_tasks_assign', admin2, true);
        await withDir(() =>
            Promise.all([
                c1.postBatch(
                    { domainId },
                    raceTid,
                    'selection',
                    '',
                    0,
                    '',
                    JSON.stringify({ uids: [101, 102] }),
                    snap1.previewFingerprint,
                    snap1.expectedCurrentAssignments,
                    String(snap1.expectedMaxAssignments),
                    snap1.selectedCount,
                    snap1.newClaimCount,
                    snap1.upgradeFromSelfClaimCount,
                    snap1.alreadyAdminCount,
                ),
                c2.postBatch(
                    { domainId },
                    raceTid,
                    'selection',
                    '',
                    0,
                    '',
                    JSON.stringify({ uids: [103, 104] }),
                    snap2.previewFingerprint,
                    snap2.expectedCurrentAssignments,
                    String(snap2.expectedMaxAssignments),
                    snap2.selectedCount,
                    snap2.newClaimCount,
                    snap2.upgradeFromSelfClaimCount,
                    snap2.alreadyAdminCount,
                ),
            ]),
        );
        const statuses = [c1.response.status, c2.response.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [200, 409]);
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: raceTid }), 2);
    });

    it('enforces restricted teacher authorization on groups, schools, and manual UIDs during preview and commit', async () => {
        const tid = await createTaskDoc();
        const teacherA = makeActor(20, { createTask: true, parentSchoolId: [schoolA] });
        const previewHandler = makeHandler('admin_tasks_assign_preview', teacherA, true);

        // Other teacher's group in schoolB is rejected
        await assert.rejects(
            withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify({ groupIds: [groupB1.toHexString()] }))),
            (err: any) => err?.name === 'ValidationError',
        );

        // Archived group is rejected for restricted teacher
        await assert.rejects(
            withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify({ groupIds: [groupArchived.toHexString()] }))),
            (err: any) => err?.name === 'ValidationError',
        );

        // Out-of-scope school is rejected
        await assert.rejects(
            withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify({ schoolIds: [schoolB.toHexString()] }))),
            (err: any) => err?.name === 'ValidationError',
        );

        // Manual UIDs outside teacherA's school scope (201 in schoolB, 106 unbound) are excluded as out_of_scope
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify({ uids: [101, 201, 106] })));
        assert.deepEqual(previewHandler.response.body.selectedUids, [101]);
        assert.equal(previewHandler.response.body.skippedTotal, 2);
        assert.ok(previewHandler.response.body.skippedSummary.some((s: any) => s.code === 'out_of_scope' && s.count === 2));

        // Another teacher without modify permission cannot search, preview, or commit on teacherA's task
        const teacherB = makeActor(21, { createTask: true, parentSchoolId: [schoolB] });
        const searchB = makeHandler('admin_tasks_assign_students', teacherB, true);
        await assert.rejects(
            withDir(() => searchB.get({ domainId }, tid, '2024', 20)),
            (err: any) => err?.name === 'NotFoundError',
        );
        const previewB = makeHandler('admin_tasks_assign_preview', teacherB, true);
        await assert.rejects(
            withDir(() => previewB.post({ domainId }, tid, JSON.stringify({ uids: [201] }))),
            (err: any) => err?.name === 'NotFoundError',
        );

        // Legacy postBatch(scope='school' | 'uid') must NOT bypass school scope, ObjectId check, or user availability!
        const legacyAssignA = makeHandler('admin_tasks_assign', teacherA, false);
        await assert.rejects(
            withDir(() => legacyAssignA.postBatch({ domainId }, tid, 'school', schoolB.toHexString(), 0, '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('无权按学校'),
        );
        await assert.rejects(
            withDir(() => legacyAssignA.postBatch({ domainId }, tid, 'school', 'not-a-valid-objectid', 0, '')),
            (err: any) => err?.name === 'ValidationError' && err.name !== 'BSONError',
        );
        await assert.rejects(
            withDir(() => legacyAssignA.postBatch({ domainId }, tid, 'uid', '', 201, '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('学校范围'),
        );
        await assert.rejects(
            withDir(() => legacyAssignA.postBatch({ domainId }, tid, 'uid', '', 106, '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('学校范围'),
        );
        await assert.rejects(
            withDir(() => legacyAssignA.postBatch({ domainId }, tid, 'uid', '', 107, '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('已停用'),
        );
        await assert.rejects(
            withDir(() => legacyAssignA.postBatch({ domainId }, tid, 'uid', '', 99999, '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('不存在'),
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);

        // System admin legacy postBatch(scope='uid') still rejects non-existent / inactive accounts
        const legacyAssignRoot = makeHandler('admin_tasks_assign', makeActor(2, { systemAdmin: true }), false);
        await assert.rejects(
            withDir(() => legacyAssignRoot.postBatch({ domainId }, tid, 'uid', '', 107, '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('已停用'),
        );
        await assert.rejects(
            withDir(() => legacyAssignRoot.postBatch({ domainId }, tid, 'uid', '', 99999, '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('不存在'),
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);
    });

    it('reports exact unlimited-to-finite maxAssignments drift when client sends non-empty null sentinel', async () => {
        const tid = await createTaskDoc({ maxAssignments: null });
        const root = makeActor(2, { systemAdmin: true });
        const previewHandler = makeHandler('admin_tasks_assign_preview', root, true);
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify({ uids: [101, 102] })));
        const snap = previewHandler.response.body;
        assert.equal(snap.expectedMaxAssignments, null);

        // Confirm Types.String validator accepts the non-empty 'null' sentinel (unlike empty string '')
        const [convertStr, validateStr] = framework.Types.String;
        assert.equal(validateStr('null'), true);
        const passedExpectedMax = convertStr('null');

        // Another admin changes maxAssignments from unlimited (null) to 5 before confirm
        await taskModel.updateTask(domainId, tid, { maxAssignments: 5 });

        const assignHandler = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            assignHandler.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '',
                JSON.stringify({ uids: [101, 102] }),
                snap.previewFingerprint,
                snap.expectedCurrentAssignments,
                passedExpectedMax,
                snap.selectedCount,
                snap.newClaimCount,
                snap.upgradeFromSelfClaimCount,
                snap.alreadyAdminCount,
            ),
        );
        assert.equal(assignHandler.response.status, 409);
        assert.equal(assignHandler.response.body.conflict.code, 'preview_stale');
        assert.ok(
            assignHandler.response.body.conflict.reasons.some((r: string) => r.includes('不限变为 5 人')),
            `expected unlimited->5 diagnostic, got ${JSON.stringify(assignHandler.response.body.conflict.reasons)}`,
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);
    });

    it('preserves quota-mode qualified/admitted state on upgrade, keeps repeat admin assign idempotent, handles concurrent overlapping batches, and requires previewFingerprint', async () => {
        const tid = await createTaskDoc({ admissionMode: 'quota', quota: 2, maxAssignments: 5, countsAsStay: true });
        const qAid = await taskModel.assignTask(domainId, tid, 101, 0, '自领候选');
        await taskModel.checkTaskCompletion(domainId, qAid); // -> qualified
        const aAid = await taskModel.assignTask(domainId, tid, 102, 0, '自领录取');
        await taskModel.checkTaskCompletion(domainId, aAid); // -> qualified
        await taskModel.admitAssignment(domainId, tid, aAid, 2, '现场核验通过'); // -> admitted

        const qBefore = await taskModel.getAssignment(domainId, qAid);
        const aBefore = await taskModel.getAssignment(domainId, aAid);
        assert.equal(qBefore?.status, 'qualified');
        assert.equal(aBefore?.status, 'admitted');

        // Missing previewFingerprint fails closed with 0 writes
        const root = makeActor(2, { systemAdmin: true });
        const assignHandler = makeHandler('admin_tasks_assign', root, true);
        await assert.rejects(
            withDir(() => assignHandler.postBatch({ domainId }, tid, 'selection', '', 0, '', JSON.stringify({ uids: [101, 102, 103] }), '')),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('预检'),
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 2);

        // Upgrade both qualified + admitted and add 103
        const previewHandler = makeHandler('admin_tasks_assign_preview', root, true);
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify({ uids: [101, 102, 103] })));
        const snap = previewHandler.response.body;
        assert.equal(snap.upgradeFromSelfClaimCount, 2);
        assert.equal(snap.newClaimCount, 1);

        await withDir(() =>
            assignHandler.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '',
                JSON.stringify({ uids: [101, 102, 103] }),
                snap.previewFingerprint,
                snap.expectedCurrentAssignments,
                String(snap.expectedMaxAssignments),
                snap.selectedCount,
                snap.newClaimCount,
                snap.upgradeFromSelfClaimCount,
                snap.alreadyAdminCount,
            ),
        );
        assert.equal(assignHandler.response.status, 200);
        assert.equal(assignHandler.response.body.created, 1);
        assert.equal(assignHandler.response.body.upgraded, 2);
        assert.equal(assignHandler.response.body.currentAssignments, 3);

        const qAfter = await taskModel.getAssignment(domainId, qAid);
        const aAfter = await taskModel.getAssignment(domainId, aAid);
        assert.equal(qAfter?.status, 'qualified');
        assert.equal(qAfter?.qualifiedAt?.getTime(), qBefore?.qualifiedAt?.getTime());
        assert.equal(qAfter?.canCancel, false);
        assert.equal(aAfter?.status, 'admitted');
        assert.equal(aAfter?.admittedAt?.getTime(), aBefore?.admittedAt?.getTime());
        assert.equal(aAfter?.admissionNote, '现场核验通过');
        assert.equal(aAfter?.canCancel, false);
        assert.equal(await taskModel.countStayEvents(domainId, 101), 0);
        assert.equal(await taskModel.countStayEvents(domainId, 102), 0);

        // Repeating admin assign on [101, 102, 103] is strictly idempotent
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify({ uids: [101, 102, 103] })));
        const repeatSnap = previewHandler.response.body;
        assert.equal(repeatSnap.alreadyAdminCount, 3);
        assert.equal(repeatSnap.upgradeFromSelfClaimCount, 0);
        assert.equal(repeatSnap.newClaimCount, 0);
        assert.equal(repeatSnap.canCommit, true);

        const repeatAssign = makeHandler('admin_tasks_assign', root, true);
        await withDir(() =>
            repeatAssign.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                '重复分配不应覆写',
                JSON.stringify({ uids: [101, 102, 103] }),
                repeatSnap.previewFingerprint,
                repeatSnap.expectedCurrentAssignments,
                String(repeatSnap.expectedMaxAssignments),
                repeatSnap.selectedCount,
                repeatSnap.newClaimCount,
                repeatSnap.upgradeFromSelfClaimCount,
                repeatSnap.alreadyAdminCount,
            ),
        );
        assert.equal(repeatAssign.response.status, 200);
        assert.equal(repeatAssign.response.body.created, 0);
        assert.equal(repeatAssign.response.body.upgraded, 0);
        assert.equal(repeatAssign.response.body.unchanged, 3);
        assert.equal(repeatAssign.response.body.currentAssignments, 3);

        // Concurrent direct assignTasksBatch calls with overlapping UIDs stay race-free
        const overlapTid = await createTaskDoc({ maxAssignments: 5 });
        const [r1, r2] = await Promise.all([
            taskModel.assignTasksBatch(domainId, overlapTid, [101, 102], 2),
            taskModel.assignTasksBatch(domainId, overlapTid, [102, 103], 20),
        ]);
        assert.equal(r1.created + r2.created, 3);
        assert.equal(r1.unchanged + r2.unchanged, 1);
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: overlapTid }), 3);

        // Non-JSON HTML conflict throws ValidationError cleanly without redirecting
        const htmlAssign = makeHandler('admin_tasks_assign', root, false);
        await assert.rejects(
            withDir(() =>
                htmlAssign.postBatch(
                    { domainId },
                    tid,
                    'selection',
                    '',
                    0,
                    '',
                    JSON.stringify({ uids: [104] }),
                    'stale-fingerprint-xyz',
                    0,
                    '5',
                    1,
                    1,
                    0,
                    0,
                ),
            ),
            (err: any) => err?.name === 'ValidationError',
        );
        assert.equal(htmlAssign.response.redirect, undefined);
    });
});

describe('TASK.2 / Q38 / A74–A76 / X11: one-shot group creation on assign & idempotent retry', () => {
    async function previewFor(actor: ReturnType<typeof makeActor>, tid: ObjectId, selection: Record<string, unknown>) {
        const previewHandler = makeHandler('admin_tasks_assign_preview', actor, true);
        await withDir(() => previewHandler.post({ domainId }, tid, JSON.stringify(selection)));
        return previewHandler.response.body;
    }

    async function commitSelection(
        actor: ReturnType<typeof makeActor>,
        tid: ObjectId,
        selection: Record<string, unknown>,
        snap: any,
        opts: { note?: string; createGroup?: boolean; groupName?: string; operationId?: string; selectedUids?: unknown } = {},
    ) {
        const assignHandler = makeHandler('admin_tasks_assign', actor, true);
        await withDir(() =>
            assignHandler.postBatch(
                { domainId },
                tid,
                'selection',
                '',
                0,
                opts.note || '',
                JSON.stringify(selection),
                snap.previewFingerprint,
                snap.expectedCurrentAssignments,
                snap.expectedMaxAssignments === null ? 'null' : String(snap.expectedMaxAssignments),
                snap.selectedCount,
                snap.newClaimCount,
                snap.upgradeFromSelfClaimCount,
                snap.alreadyAdminCount,
                opts.createGroup,
                opts.groupName,
                opts.operationId,
                opts.selectedUids,
            ),
        );
        return assignHandler;
    }

    it('A74 + A75: creates a group with ONLY the selected deduplicated students (including upgraded 乙, excluding 甲), preserves progress/stay, and stays decoupled after later changes', async () => {
        const tid = await createTaskDoc({ maxAssignments: 10, countsAsStay: true });
        await taskModel.assignTask(domainId, tid, 101, 2, '原有甲');
        const bobAid = await taskModel.assignTask(domainId, tid, 102, 0, '乙自领');
        const bobDone = await taskModel.checkTaskCompletion(domainId, bobAid);
        assert.equal(bobDone.assignment.status, 'completed');
        const originalCompletedAt = bobDone.assignment.completedAt!;
        assert.equal(await taskModel.countStayEvents(domainId, 102), 1);

        const root = makeActor(2, { systemAdmin: true });
        const selection = { uids: [102, 103, 102] }; // 乙 + 丙, NOT 甲(101)
        const snap = await previewFor(root, tid, selection);
        const handler = await commitSelection(root, tid, selection, snap, {
            note: '选拔建组',
            createGroup: true,
            groupName: '寒假选拔新组',
            operationId: 'op-a74-1',
        });

        assert.equal(handler.response.status, 200);
        const body = handler.response.body;
        assert.equal(body.success, true);
        assert.equal(body.stage, 'group_created');
        assert.equal(body.operationId, 'op-a74-1');
        assert.equal(body.groupReused, false);
        assert.deepEqual(body.selectedUids, [102, 103]);
        assert.equal(body.created, 1);
        assert.equal(body.upgraded, 1);
        assert.equal(body.currentAssignments, 3);
        assert.equal(body.createdGroup.name, '寒假选拔新组');
        assert.equal(body.createdGroup.memberCount, 2);
        assert.ok(body.createdGroup.url.includes(body.createdGroup._id));

        const createdGroupId = new ObjectId(body.createdGroup._id);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);

        // Verify exact group membership: ONLY 乙(102) and 丙(103), NOT 甲(101)!
        const memberUids = studentsList
            .filter((s) => s.groupIds.some((g) => g.equals(createdGroupId)))
            .map((s) => s.boundUserId)
            .sort((a, b) => (a || 0) - (b || 0));
        assert.deepEqual(memberUids, [102, 103]);
        assert.equal(userGroupMemberships.get(101)?.has(createdGroupId.toHexString()) || false, false);
        assert.equal(userGroupMemberships.get(102)?.has(createdGroupId.toHexString()), true);
        assert.equal(userGroupMemberships.get(103)?.has(createdGroupId.toHexString()), true);

        // Verify 乙 kept completed status, original completedAt, progress, exactly 1 stay event, and 甲 stays in task
        const bobAfter = await taskModel.getAssignment(domainId, bobAid);
        assert.equal(bobAfter?.status, 'completed');
        assert.equal(bobAfter?.completedAt?.getTime(), originalCompletedAt.getTime());
        assert.equal(bobAfter?.canCancel, false);
        assert.equal(await taskModel.countStayEvents(domainId, 102), 1);
        const activeUids = (await taskModel.getTaskAssignments(domainId, tid, { status: { $ne: 'cancelled' } }))
            .map((a) => a.userId)
            .sort((a, b) => a - b);
        assert.deepEqual(activeUids, [101, 102, 103]);

        // Verify PII-free oplogs
        const serializedLogs = JSON.stringify(oplogs);
        assert.ok(!serializedLogs.includes('乙同学'));
        assert.ok(!serializedLogs.includes('20240002'));
        assert.ok(!serializedLogs.includes('102'));

        // A75: Assigning 丁(104) later does NOT add 丁 to the group
        const daveSnap = await previewFor(root, tid, { uids: [104] });
        await commitSelection(root, tid, { uids: [104] }, daveSnap, { createGroup: false });
        assert.equal(studentsList.find((s) => s.boundUserId === 104)!.groupIds.some((g) => g.equals(createdGroupId)), false);
        assert.equal(userGroupMemberships.get(104)?.has(createdGroupId.toHexString()) || false, false);

        // A75: Removing 乙(102) from the group does NOT affect 乙's task assignment or progress
        const bobStudent = studentsList.find((s) => s.boundUserId === 102)!;
        bobStudent.groupIds = bobStudent.groupIds.filter((g) => !g.equals(createdGroupId));
        userGroupMemberships.get(102)?.delete(createdGroupId.toHexString());
        const bobStillAssigned = await taskModel.getAssignment(domainId, bobAid);
        assert.equal(bobStillAssigned?.status, 'completed');
        assert.equal(bobStillAssigned?.canCancel, false);
        assert.equal(bobStillAssigned?.completedAt?.getTime(), originalCompletedAt.getTime());
    });

    it('A76 & preflight double-eligibility: unchecked allows unbound/cross-school without creating a group; checked rejects invalid/unbound/cross-school/duplicate-name/non-admin before ANY assignment write', async () => {
        const tid = await createTaskDoc({ maxAssignments: 10 });
        const root = makeActor(2, { systemAdmin: true });
        const teacherOnly = makeActor(20, { createTask: true, manageTasks: true, parentSchoolId: [schoolA] });

        // Pre-insert an existing local group in schoolA to test duplicate name preflight
        await userGroupsColl.insertOne({
            _id: new ObjectId(),
            domainId,
            schoolId: schoolA,
            name: '已存在同名组',
            createdAt: new Date(),
            createdBy: 2,
            origin: 'local',
            syncRevision: 1,
        });

        // 1. Non-PRIV_EDIT_SYSTEM task manager rejected with ForbiddenError BEFORE any write
        const teacherSnap = await previewFor(teacherOnly, tid, { uids: [102, 103] });
        await assert.rejects(
            commitSelection(teacherOnly, tid, { uids: [102, 103] }, teacherSnap, {
                createGroup: true,
                groupName: '越权建组',
                operationId: 'op-forbidden-1',
            }),
            (err: any) => err?.name === 'ForbiddenError',
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);
        assert.equal(await collections.assignGroupOpsColl.countDocuments({ domainId }), 0);

        // 2. Unbound user (106) with createGroup=true rejected BEFORE any assignment write
        const unboundSnap = await previewFor(root, tid, { uids: [102, 106] });
        await assert.rejects(
            commitSelection(root, tid, { uids: [102, 106] }, unboundSnap, {
                createGroup: true,
                groupName: '含未绑定组',
                operationId: 'op-unbound-1',
            }),
            (err: any) => err?.name === 'ValidationError',
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);
        assert.equal(await collections.assignGroupOpsColl.countDocuments({ domainId }), 0);

        // 3. Cross-school users (102 schoolA + 201 schoolB) with createGroup=true rejected BEFORE any assignment write
        const crossSnap = await previewFor(root, tid, { uids: [102, 201] });
        await assert.rejects(
            commitSelection(root, tid, { uids: [102, 201] }, crossSnap, {
                createGroup: true,
                groupName: '跨校组',
                operationId: 'op-cross-1',
            }),
            (err: any) => err?.name === 'ValidationError',
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);
        assert.equal(await collections.assignGroupOpsColl.countDocuments({ domainId }), 0);

        // 4. Duplicate existing group name rejected BEFORE any assignment write
        const validSnap = await previewFor(root, tid, { uids: [102, 103] });
        await assert.rejects(
            commitSelection(root, tid, { uids: [102, 103] }, validSnap, {
                createGroup: true,
                groupName: '已存在同名组',
                operationId: 'op-dupname-1',
            }),
            (err: any) => err?.name === 'ValidationError' && String(err.params?.[2] || '').includes('已存在'),
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);
        assert.equal(await collections.assignGroupOpsColl.countDocuments({ domainId }), 0);

        // 5. Empty or >128 char group name rejected BEFORE any assignment write
        await assert.rejects(
            commitSelection(root, tid, { uids: [102, 103] }, validSnap, {
                createGroup: true,
                groupName: '   ',
                operationId: 'op-emptyname-1',
            }),
            (err: any) => err?.name === 'ValidationError',
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 0);

        // 6. A76: With createGroup=false, unbound (106) + cross-school (201) assignment SUCCEEDS with 0 groups created
        const mixedSnap = await previewFor(root, tid, { uids: [102, 106, 201] });
        const mixedHandler = await commitSelection(root, tid, { uids: [102, 106, 201] }, mixedSnap, { createGroup: false });
        assert.equal(mixedHandler.response.status, 200);
        assert.equal(mixedHandler.response.body.created, 3);
        assert.equal(createGroupCalls, 0);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1); // only pre-inserted doc
        assert.equal(await collections.assignGroupOpsColl.countDocuments({ domainId }), 0);
    });

    it('X11: handles assignment-succeeded + group-failed, locks original selectedUids even after 丁 joins task, retries to exactly 1 group, and rejects non-admin retry', async () => {
        const tid = await createTaskDoc({ maxAssignments: 10, countsAsStay: true });
        await taskModel.assignTask(domainId, tid, 101, 2, '原有甲');
        const bobAid = await taskModel.assignTask(domainId, tid, 102, 0, '乙自领');
        await taskModel.checkTaskCompletion(domainId, bobAid);

        const root = makeActor(2, { systemAdmin: true });
        const selection = { uids: [102, 103] };
        const snap = await previewFor(root, tid, selection);

        // Inject write failure inside addUserMembership -> userbind rolls back cleanly
        groupFailHook = (stage) => {
            if (stage === 'before_add_user_membership') throw new Error('simulated mirror write failure');
        };
        const firstHandler = await commitSelection(root, tid, selection, snap, {
            createGroup: true,
            groupName: '失败重试组',
            operationId: 'op-x11-retry',
        });

        assert.equal(firstHandler.response.status, 207);
        assert.equal(firstHandler.response.body.success, false);
        assert.equal(firstHandler.response.body.partialSuccess, true);
        assert.equal(firstHandler.response.body.stage, 'group_failed');
        assert.equal(firstHandler.response.body.operationId, 'op-x11-retry');
        assert.equal(firstHandler.response.body.created, 1);
        assert.equal(firstHandler.response.body.upgraded, 1);
        assert.equal(firstHandler.response.body.groupError.code, 'group_write_failed');
        assert.equal(firstHandler.response.body.groupError.retryable, true);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 0);

        // Verify assignments and 乙's completed status were preserved
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 3);
        assert.equal((await taskModel.getAssignment(domainId, bobAid))?.status, 'completed');

        // Meanwhile, 丁(104) is assigned to the task!
        await taskModel.assignTask(domainId, tid, 104, 2, '后来加入丁');
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 4);

        // Non-PRIV_EDIT_SYSTEM teacher cannot retry the op
        const teacherOnly = makeActor(20, { createTask: true, manageTasks: true, parentSchoolId: [schoolA] });
        const forbiddenRetry = makeHandler('admin_tasks_assign', teacherOnly, true);
        await assert.rejects(
            withDir(() => forbiddenRetry.postRetryGroup({ domainId }, tid, 'op-x11-retry', '失败重试组', JSON.stringify([102, 103]))),
            (err: any) => err?.name === 'ForbiddenError',
        );

        // Now clear injected failure and retry with the SAME operationId -> must NOT re-assign or include 丁(104) or 甲(101)!
        groupFailHook = null;
        const retryHandler = makeHandler('admin_tasks_assign', root, true);
        await withDir(() => retryHandler.postRetryGroup({ domainId }, tid, 'op-x11-retry', '失败重试组', JSON.stringify([102, 103])));

        assert.equal(retryHandler.response.status, 200);
        assert.equal(retryHandler.response.body.success, true);
        assert.equal(retryHandler.response.body.stage, 'group_created');
        assert.equal(retryHandler.response.body.createdGroup.memberCount, 2);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);

        const gid = new ObjectId(retryHandler.response.body.createdGroup._id);
        const members = studentsList
            .filter((s) => s.groupIds.some((g) => g.equals(gid)))
            .map((s) => s.boundUserId)
            .sort((a, b) => (a || 0) - (b || 0));
        assert.deepEqual(members, [102, 103], 'retry must include ONLY original selected [102, 103], never 丁(104) or 甲(101)');
    });

    it('X11 lost response: reuses confirmed group both when op reached group_created and when group committed before op updated, without creating a 2nd group or touching other groups', async () => {
        const tid = await createTaskDoc({ maxAssignments: 10 });
        const root = makeActor(2, { systemAdmin: true });
        const selection = { uids: [102, 103] };

        // Case A: Full creation succeeded (stage='group_created'), HTTP response dropped, client retries SAME postBatch with SAME operationId
        const snapA = await previewFor(root, tid, selection);
        const firstA = await commitSelection(root, tid, selection, snapA, {
            createGroup: true,
            groupName: '响应丢失组A',
            operationId: 'op-lost-a',
        });
        assert.equal(firstA.response.status, 200);
        const groupIdA = firstA.response.body.createdGroup._id;
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);

        // Even if 乙(102) is removed from the group before the lost-response retry arrives, retry must NOT re-add 乙 or create a 2nd group!
        const gidA = new ObjectId(groupIdA);
        const bobStudent = studentsList.find((s) => s.boundUserId === 102)!;
        bobStudent.groupIds = bobStudent.groupIds.filter((g) => !g.equals(gidA));
        userGroupMemberships.get(102)?.delete(groupIdA);

        const retryA = await commitSelection(root, tid, selection, snapA, {
            createGroup: true,
            groupName: '响应丢失组A',
            operationId: 'op-lost-a',
        });
        assert.equal(retryA.response.status, 200);
        assert.equal(retryA.response.body.success, true);
        assert.equal(retryA.response.body.groupReused, true);
        assert.equal(retryA.response.body.createdGroup._id, groupIdA);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);
        assert.equal(bobStudent.groupIds.some((g) => g.equals(gidA)), false, 'retrying confirmed op must not revert later group membership removal');

        // Case B: Group & memberships were written with plannedGroupId, but server crashed BEFORE tasks.assignGroupOps flipped to group_created!
        const snapB = await previewFor(root, tid, selection);
        const firstB = await commitSelection(root, tid, selection, snapB, {
            createGroup: true,
            groupName: '崩溃未记终态组B',
            operationId: 'op-lost-b',
        });
        assert.equal(firstB.response.status, 200);
        const groupIdB = firstB.response.body.createdGroup._id;
        // Rewind assignGroupOps doc back to stage='assigned' to simulate crash right after createGroupFromBoundUsers committed!
        await collections.assignGroupOpsColl.updateOne(
            { domainId, operationId: 'op-lost-b' },
            { $set: { stage: 'assigned', createdGroupId: null, createdGroupMemberCount: null } },
        );

        const retryB = await commitSelection(root, tid, selection, snapB, {
            createGroup: true,
            groupName: '崩溃未记终态组B',
            operationId: 'op-lost-b',
        });
        assert.equal(retryB.response.status, 200);
        assert.equal(retryB.response.body.success, true);
        assert.equal(retryB.response.body.stage, 'group_created');
        assert.equal(retryB.response.body.groupReused, true);
        assert.equal(retryB.response.body.createdGroup._id, groupIdB);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 2); // still only group A and group B!

        // Case C: Concurrent race where ANOTHER admin creates a group with the same name between preflight and createGroup -> never deletes other admin's group!
        const otherAdminGroupId = new ObjectId();
        const snapC = await previewFor(root, tid, selection);
        groupFailHook = async (stage) => {
            if (stage === 'before_create_group') {
                await userGroupsColl.insertOne({
                    _id: otherAdminGroupId,
                    domainId,
                    schoolId: schoolA,
                    name: '并发同名冲突组',
                    createdAt: new Date(),
                    createdBy: 999,
                    origin: 'local',
                    syncRevision: 1,
                });
            }
        };
        const raceHandler = await commitSelection(root, tid, selection, snapC, {
            createGroup: true,
            groupName: '并发同名冲突组',
            operationId: 'op-race-dup',
        });
        groupFailHook = null;
        assert.equal(raceHandler.response.status, 207);
        assert.equal(raceHandler.response.body.stage, 'group_failed');
        assert.equal(raceHandler.response.body.groupError.code, 'group_name_conflict');
        const otherStillThere = await userGroupsColl.findOne({ domainId, _id: otherAdminGroupId });
        assert.ok(otherStillThere, 'other admin group must never be deleted on name conflict');
        assert.equal(otherStillThere.createdBy, 999);
    });

    it('X11 operation_conflict: rejects reusing the same operationId with different task, members, group name, or actor', async () => {
        const tid1 = await createTaskDoc({ maxAssignments: 10 });
        const tid2 = await createTaskDoc({ maxAssignments: 10 });
        const root = makeActor(2, { systemAdmin: true });
        const otherAdmin = makeActor(99, { systemAdmin: true });

        const snap1 = await previewFor(root, tid1, { uids: [102, 103] });
        const ok = await commitSelection(root, tid1, { uids: [102, 103] }, snap1, {
            createGroup: true,
            groupName: '原组名',
            operationId: 'op-conflict-1',
        });
        assert.equal(ok.response.status, 200);

        // Different groupName -> 409 operation_conflict
        const diffName = await commitSelection(root, tid1, { uids: [102, 103] }, snap1, {
            createGroup: true,
            groupName: '篡改组名',
            operationId: 'op-conflict-1',
        });
        assert.equal(diffName.response.status, 409);
        assert.equal(diffName.response.body.conflict.code, 'operation_conflict');

        // Different selectedUids -> 409 operation_conflict
        const snapDiffUids = await previewFor(root, tid1, { uids: [102, 104] });
        const diffUids = await commitSelection(root, tid1, { uids: [102, 104] }, snapDiffUids, {
            createGroup: true,
            groupName: '原组名',
            operationId: 'op-conflict-1',
        });
        assert.equal(diffUids.response.status, 409);
        assert.equal(diffUids.response.body.conflict.code, 'operation_conflict');

        // Different taskId -> 409 operation_conflict
        const snapTid2 = await previewFor(root, tid2, { uids: [102, 103] });
        const diffTask = await commitSelection(root, tid2, { uids: [102, 103] }, snapTid2, {
            createGroup: true,
            groupName: '原组名',
            operationId: 'op-conflict-1',
        });
        assert.equal(diffTask.response.status, 409);
        assert.equal(diffTask.response.body.conflict.code, 'operation_conflict');

        // Different actor -> 409 operation_conflict
        const diffActor = makeHandler('admin_tasks_assign', otherAdmin, true);
        await withDir(() => diffActor.postRetryGroup({ domainId }, tid1, 'op-conflict-1', '原组名', JSON.stringify([102, 103])));
        assert.equal(diffActor.response.status, 409);
        assert.equal(diffActor.response.body.conflict.code, 'operation_conflict');
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);
    });

    it('X11 rollback failure & externally modified planned group: repairs untouched partial group, refuses to delete/modify externally edited group, and surfaces recentAssignGroupOps only to PRIV_EDIT_SYSTEM', async () => {
        const tid = await createTaskDoc({ maxAssignments: 10 });
        const root = makeActor(2, { systemAdmin: true });
        const teacherOnly = makeActor(20, { createTask: true, manageTasks: true, parentSchoolId: [schoolA] });
        const selection = { uids: [102, 103] };

        // Case 1: Rollback fails and leaves plannedGroupId in user_groups with 0/partial members -> untouched retry repairs cleanly to 1 exact group
        const snap1 = await previewFor(root, tid, selection);
        groupFailHook = (stage) => {
            if (stage === 'before_add_user_membership') throw new Error('user mirror write failed');
            if (stage === 'delete_group') throw new Error('delete group rollback failed');
        };
        const failed1 = await commitSelection(root, tid, selection, snap1, {
            createGroup: true,
            groupName: '回滚失败可修复组',
            operationId: 'op-rb-repair',
        });
        groupFailHook = null;
        assert.equal(failed1.response.status, 207);
        assert.equal(failed1.response.body.groupError.code, 'group_rollback_failed');
        assert.equal(failed1.response.body.groupError.retryable, true);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);

        // GET /admin/tasks/:tid/assign shows unresolved op to PRIV_EDIT_SYSTEM admin, and hides it from non-admin teacher
        const getAdmin = makeHandler('admin_tasks_assign', root, false);
        await withDir(() => getAdmin.get({ domainId }, tid));
        assert.equal(getAdmin.response.body.recentAssignGroupOps.length, 1);
        assert.equal(getAdmin.response.body.recentAssignGroupOps[0].operationId, 'op-rb-repair');
        assert.deepEqual(getAdmin.response.body.recentAssignGroupOps[0].selectedUids, [102, 103]);

        const getTeacher = makeHandler('admin_tasks_assign', teacherOnly, false);
        await withDir(() => getTeacher.get({ domainId }, tid));
        assert.deepEqual(getTeacher.response.body.recentAssignGroupOps, []);

        // Retry repairs the untouched partial group without creating a 2nd group
        const repairRetry = makeHandler('admin_tasks_assign', root, true);
        await withDir(() => repairRetry.postRetryGroup({ domainId }, tid, 'op-rb-repair', '回滚失败可修复组', JSON.stringify([102, 103])));
        assert.equal(repairRetry.response.status, 200);
        assert.equal(repairRetry.response.body.success, true);
        assert.equal(repairRetry.response.body.groupReused, true);
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);
        const repairedId = new ObjectId(repairRetry.response.body.createdGroup._id);
        assert.deepEqual(
            studentsList
                .filter((s) => s.groupIds.some((g) => g.equals(repairedId)))
                .map((s) => s.boundUserId)
                .sort((a, b) => (a || 0) - (b || 0)),
            [102, 103],
        );

        // Case 2: Rollback fails leaving plannedGroupId, then someone else renames/edits it -> retry fails closed without touching it or creating a 2nd group
        const snap2 = await previewFor(root, tid, selection);
        groupFailHook = (stage) => {
            if (stage === 'before_add_user_membership') throw new Error('user mirror write failed');
            if (stage === 'delete_group') throw new Error('delete group rollback failed');
        };
        const failed2 = await commitSelection(root, tid, selection, snap2, {
            createGroup: true,
            groupName: '回滚失败被他人改名组',
            operationId: 'op-rb-modified',
        });
        groupFailHook = null;
        assert.equal(failed2.response.status, 207);

        const op2 = await collections.assignGroupOpsColl.findOne({ domainId, operationId: 'op-rb-modified' });
        assert.ok(op2);
        await userGroupsColl.updateOne(
            { domainId, _id: op2.plannedGroupId },
            { $set: { name: '他人已改名', syncRevision: 2 } },
        );

        const modifiedRetry = makeHandler('admin_tasks_assign', root, true);
        await withDir(() => modifiedRetry.postRetryGroup({ domainId }, tid, 'op-rb-modified', '回滚失败被他人改名组', JSON.stringify([102, 103])));
        assert.equal(modifiedRetry.response.status, 207);
        assert.equal(modifiedRetry.response.body.groupError.code, 'group_reconcile_conflict');
        assert.equal(modifiedRetry.response.body.groupError.retryable, false);
        assert.equal(modifiedRetry.response.body.groupError.conflictGroupId, op2.plannedGroupId.toHexString());
        // Group count stays 2 (never created a 3rd group) and renamed group is untouched!
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 2);
        const editedGroup = await userGroupsColl.findOne({ domainId, _id: op2.plannedGroupId });
        assert.equal(editedGroup?.name, '他人已改名');
        assert.equal(editedGroup?.syncRevision, 2);
    });

    it('PLG-02: lost-response retry resumes existing op even after dynamic source group mutates or disappears, while still rejecting tampered locked UIDs', async () => {
        const tid = await createTaskDoc({ maxAssignments: 10 });
        const root = makeActor(2, { systemAdmin: true });
        const groupSel = { groupIds: [groupA1.toHexString()] };

        // Preview groupA1 -> [101, 102, 104]
        const snap = await previewFor(root, tid, groupSel);
        assert.deepEqual(snap.selectedUids, [101, 102, 104]);

        // Initial commit writes assignGroupOps(op-plg02-drift) + group (response assumed lost by client)
        const first = await commitSelection(root, tid, groupSel, snap, {
            createGroup: true,
            groupName: '动态源组重试组',
            operationId: 'op-plg02-drift',
            selectedUids: JSON.stringify(snap.selectedUids),
        });
        assert.equal(first.response.status, 200);
        const createdGroupId = first.response.body.createdGroup._id;
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);

        // Mutate dynamic source group groupA1: add 103 before retry arrives!
        studentsList.find((s) => s.boundUserId === 103)!.groupIds.push(groupA1);
        rebuildDirectory();

        // Retry with locked selectedUids snapshot -> must reconcile cleanly (200 groupReused), NOT 409 operation_conflict!
        const retryWithSnapshot = await commitSelection(root, tid, groupSel, snap, {
            createGroup: true,
            groupName: '动态源组重试组',
            operationId: 'op-plg02-drift',
            selectedUids: JSON.stringify(snap.selectedUids),
        });
        assert.equal(retryWithSnapshot.response.status, 200);
        assert.equal(retryWithSnapshot.response.body.success, true);
        assert.equal(retryWithSnapshot.response.body.groupReused, true);
        assert.equal(retryWithSnapshot.response.body.createdGroup._id, createdGroupId);
        assert.deepEqual(retryWithSnapshot.response.body.selectedUids, [101, 102, 104]);

        // Even if dynamic source group disappears (deleted) AND caller omits selectedUids, existingOp check precedes group expansion!
        rebuildDirectory({ omitGroupIds: [groupA1] });
        const retryAfterGroupDeleted = await commitSelection(root, tid, groupSel, snap, {
            createGroup: true,
            groupName: '动态源组重试组',
            operationId: 'op-plg02-drift',
        });
        assert.equal(retryAfterGroupDeleted.response.status, 200);
        assert.equal(retryAfterGroupDeleted.response.body.groupReused, true);
        assert.equal(retryAfterGroupDeleted.response.body.createdGroup._id, createdGroupId);

        // Tampering with locked selectedUids on retry must still be rejected as 409 operation_conflict
        const tampered = await commitSelection(root, tid, groupSel, snap, {
            createGroup: true,
            groupName: '动态源组重试组',
            operationId: 'op-plg02-drift',
            selectedUids: JSON.stringify([101, 102, 103, 104]),
        });
        assert.equal(tampered.response.status, 409);
        assert.equal(tampered.response.body.conflict.code, 'operation_conflict');
        assert.equal(await userGroupsColl.countDocuments({ domainId }), 1);
    });
});

describe('PLG-03 & PLG-04: student search performance & fail-fast static imports', () => {
    it('PLG-03: skips all full-site UserModel scans for restricted teachers, uses lowercase-only unameLower regex only when needed, and parallelizes independent queries', async () => {
        const tid = await createTaskDoc();
        const teacherA = makeActor(20, { createTask: true, parentSchoolId: [schoolA] });
        const root = makeActor(2, { systemAdmin: true });

        // 1. Restricted teacher (!unrestricted) must NOT hit UserModel.getById / getByUname / getPrefixList / coll.find
        userSearchCalls = { getById: 0, getByUname: 0, getPrefixList: 0, collFindQueries: [] };
        const searchTeacher = makeHandler('admin_tasks_assign_students', teacherA, true);
        await withDir(() => searchTeacher.get({ domainId }, tid, '2024', 20));
        assert.ok(searchTeacher.response.body.results.some((r: any) => r.uid === 101));
        assert.ok(!searchTeacher.response.body.results.some((r: any) => r.uid === 201));
        assert.equal(userSearchCalls.getById, 0, 'restricted teacher must skip UserModel.getById');
        assert.equal(userSearchCalls.getByUname, 0, 'restricted teacher must skip UserModel.getByUname');
        assert.equal(userSearchCalls.getPrefixList, 0, 'restricted teacher must skip UserModel.getPrefixList');
        assert.equal(userSearchCalls.collFindQueries.length, 0, 'restricted teacher must skip UserModel.coll.find');

        // 2. System admin searching uppercase substring queries lowercase regex WITHOUT $options: "i"
        userSearchCalls = { getById: 0, getByUname: 0, getPrefixList: 0, collFindQueries: [] };
        const searchRoot = makeHandler('admin_tasks_assign_students', root, true);
        await withDir(() => searchRoot.get({ domainId }, tid, 'UNBOUND', 20));
        assert.deepEqual(searchRoot.response.body.results.map((r: any) => r.uid), [106]);
        assert.equal(userSearchCalls.collFindQueries.length, 1);
        assert.deepEqual(userSearchCalls.collFindQueries[0], { unameLower: { $regex: 'unbound' }, isVirtual: { $ne: true } });
        assert.equal(Object.hasOwn(userSearchCalls.collFindQueries[0].unameLower, '$options'), false);

        // 2b. Virtual accounts matching substring do not crowd out real students under .limit(cap)
        usersById.set(501, { _id: 501, uname: 'x_crowd_v1', priv: 0, role: 'guest', isVirtual: true });
        usersById.set(502, { _id: 502, uname: 'x_crowd_v2', priv: 0, role: 'guest', isVirtual: true });
        usersById.set(503, { _id: 503, uname: 'x_crowd_real', priv: PRIV.PRIV_USER_PROFILE, role: 'default' });
        userSearchCalls = { getById: 0, getByUname: 0, getPrefixList: 0, collFindQueries: [] };
        await withDir(() => searchRoot.get({ domainId }, tid, 'crowd', 2));
        assert.deepEqual(searchRoot.response.body.results.map((r: any) => r.uid), [503]);
        assert.deepEqual(userSearchCalls.collFindQueries[0], { unameLower: { $regex: 'crowd' }, isVirtual: { $ne: true } });

        // 3. System admin skips substring coll.find when prefix matches already fill cap
        usersById.set(301, { _id: 301, uname: 'pref_one', priv: PRIV.PRIV_USER_PROFILE, role: 'default' });
        usersById.set(302, { _id: 302, uname: 'pref_two', priv: PRIV.PRIV_USER_PROFILE, role: 'default' });
        userSearchCalls = { getById: 0, getByUname: 0, getPrefixList: 0, collFindQueries: [] };
        await withDir(() => searchRoot.get({ domainId }, tid, 'pref_', 2));
        assert.equal(searchRoot.response.body.results.length, 2);
        assert.equal(userSearchCalls.collFindQueries.length, 0, 'must skip substring scan when prefix hits satisfy cap');

        // 4. System admin runs independent queries (getByUname / getPrefixList / listStudents) concurrently via Promise.all
        let inFlight = 0;
        let peakInFlight = 0;
        searchDelayHook = async () => {
            inFlight++;
            if (inFlight > peakInFlight) peakInFlight = inFlight;
            await new Promise((resolve) => setTimeout(resolve, 15));
            inFlight--;
        };
        try {
            await withDir(() => searchRoot.get({ domainId }, tid, 'alice', 20));
        } finally {
            searchDelayHook = null;
        }
        assert.ok(peakInFlight >= 2, `expected parallel independent queries via Promise.all, got peak concurrency ${peakInFlight}`);
    });

    it('PLG-04: fails fast instead of falling back when static imports resolveStaffSchoolScope or computeAssignGroupRequestFingerprint are missing', async () => {
        const Module = require('node:module');
        const handlerPath = require.resolve('../src/handler.ts');
        const originalLoad = Module._load;
        const savedCache = require.cache[handlerPath];
        let isolatedMod: any;
        try {
            delete require.cache[handlerPath];
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === handlerPath) {
                    if (request === 'hydrooj') {
                        return {
                            ...framework,
                            PERM,
                            PRIV,
                            db,
                            ObjectId,
                            localizeError,
                            localizedErrorText,
                            ForbiddenError,
                            NotFoundError,
                            ValidationError,
                            DocumentModel: { TYPE_CONTEST: 30, TYPE_TRAINING: 40, coll: {} },
                            ProblemModel: {},
                            UserModel: { getList: async () => ({}) },
                            OplogModel: { log: async () => undefined },
                            Handler: class {
                                response: Record<string, any> = {};
                                request: Record<string, any> = { headers: {} };
                                checkPriv() {}
                                url() {
                                    return '/';
                                }
                            },
                            param: () => () => undefined,
                            assertGroupsAttachable,
                            describeGroupRefs,
                            listAttachableGroups,
                            parseGroupIdList,
                            requireAuthToken: async () => ({}),
                            // Deliberately omit resolveStaffSchoolScope to assert fail-fast behavior
                        };
                    }
                    if (request === '@hydrooj/krypton-userbind') {
                        return {
                            userBindModel: {
                                listSchools: async () => [{ _id: schoolA, name: '一中', staffUids: [20] }],
                                listStudents: async () => ({ docs: [], total: 0 }),
                            },
                        };
                    }
                    if (request === './model') {
                        return {
                            taskModel: {
                                getTask: async (_d: string, id: ObjectId) => ({
                                    _id: id,
                                    domainId,
                                    title: 't',
                                    createdBy: 20,
                                    isActive: true,
                                    maxAssignments: null,
                                    admissionMode: 'auto',
                                    quota: null,
                                }),
                                withAssignGroupOpLock: async (_d: string, _op: string, fn: () => Promise<void>) => fn(),
                                getAssignGroupOp: async (_d: string, opId: string) => ({
                                    _id: new ObjectId(),
                                    domainId,
                                    operationId: opId,
                                    requestFingerprint: 'deadbeef',
                                    taskId: new ObjectId('67a1000000000000000000ff'),
                                    selectedUids: [101],
                                    groupName: 'g',
                                    schoolId: schoolA,
                                    stage: 'group_failed',
                                    plannedGroupId: new ObjectId(),
                                    createdGroupId: null,
                                    createdGroupMemberCount: null,
                                    assignedSummary: null,
                                    errorReason: null,
                                    errorCode: null,
                                    actorUid: 2,
                                    createdAt: new Date(),
                                    updatedAt: new Date(),
                                }),
                            },
                            TaskAssignConflictError: class extends Error {},
                            TaskAssignGroupOpConflictError: class extends Error {},
                            TaskAssignmentTransitionError: class extends Error {},
                            // Deliberately omit computeAssignGroupRequestFingerprint to assert fail-fast behavior
                        };
                    }
                    if (request === './presets') {
                        return {
                            createTaskBatchCache: () => ({}),
                            isLivePreset: () => false,
                            listTagAcCountOptions: async () => [],
                            presetSummaries: () => [],
                            validateTagAcCountGraph: async () => undefined,
                        };
                    }
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            isolatedMod = require(handlerPath);
        } finally {
            Module._load = originalLoad;
            if (savedCache) require.cache[handlerPath] = savedCache;
            else delete require.cache[handlerPath];
        }

        // Calling student search as non-admin must throw TypeError instead of using duplicated fallback loop
        const searchHandler = new isolatedMod.AdminTasksAssignStudentSearchHandler();
        searchHandler.user = makeActor(20, { createTask: true, parentSchoolId: [schoolA] });
        await assert.rejects(
            () => searchHandler.get({ domainId }, new ObjectId('67a1000000000000000000ff'), '', 20),
            (err: unknown) => err instanceof TypeError,
        );

        // Calling postRetryGroup must throw TypeError instead of computing incompatible plaintext fingerprint
        const assignHandler = new isolatedMod.AdminTasksAssignHandler();
        assignHandler.user = makeActor(2, { systemAdmin: true });
        await assert.rejects(
            () => assignHandler.postRetryGroup({ domainId }, new ObjectId('67a1000000000000000000ff'), 'op-failfast', 'g', JSON.stringify([101])),
            (err: unknown) => err instanceof TypeError,
        );
    });
});
