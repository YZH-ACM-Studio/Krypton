import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import { resolve } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { PERM, PRIV } from '@hydrooj/common';
import { expect } from 'chai';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
    BindingRequest,
    ClassSigninConflict,
    ClassSigninGroupPushTombstone,
    ClassSigninSchoolMapping,
    ClassSigninSyncState,
    School,
    StudentRecord,
    UserGroup,
} from '../src/types';

const UUID_INSTANCE = '11111111-1111-4111-8111-111111111111';
const UUID_EPOCH = '22222222-2222-4222-8222-222222222222';
const UUID_SCHOOL_1 = '33333333-3333-4333-8333-333333333333';
const UUID_SCHOOL_2 = '33333333-3333-4333-8333-333333333334';
const UUID_STU_1 = '44444444-4444-4444-8444-444444444401';
const UUID_GROUP_1 = '66666666-6666-4666-8666-666666666601';

const domainId = 'system';
const adminUid = 2;
const teacherUid = 7;

function errorDetail(error: unknown): string {
    const params = (error as { params?: unknown[] })?.params || [];
    return [String((error as Error)?.message || ''), ...params.map((v) => String(v))].join(' ');
}

async function expectValidationError(promise: Promise<unknown>, textSnippet?: string): Promise<Error> {
    try {
        await promise;
    } catch (error) {
        expect(error).to.be.instanceOf(framework.ValidationError);
        if (textSnippet) {
            expect(errorDetail(error)).to.include(textSnippet);
        }
        return error as Error;
    }
    throw new Error('Expected ValidationError, but resolved');
}

describe('Stage 3B: ClassSignin bind guards, readonly groups, teacher/admin routes', () => {
    let server: MongoMemoryServer;
    let mongoClient: MongoClient;
    let db: Db;
    let usersColl: Collection<any>;
    let recordsColl: Collection<any>;
    let documentsColl: Collection<any>;
    let schoolsColl: Collection<School>;
    let userGroupsColl: Collection<UserGroup>;
    let studentsColl: Collection<StudentRecord>;
    let bindTokensColl: Collection<any>;
    let bindingRequestsColl: Collection<BindingRequest>;
    let mappingsColl: Collection<ClassSigninSchoolMapping>;
    let syncStateColl: Collection<ClassSigninSyncState>;
    let conflictsColl: Collection<ClassSigninConflict>;
    let tombstonesColl: Collection<ClassSigninGroupPushTombstone>;

    let indexMod: typeof import('../index');
    let dbMod: typeof import('../src/db');
    let modelMod: typeof import('../src/model');
    let bindingMod: typeof import('../src/binding');
    let teacherGroupsMod: typeof import('../src/teacher-groups');
    let teacherHandlerMod: typeof import('../src/teacher-handler');
    let handlerMod: typeof import('../src/handler');
    let adminHandlerMod: typeof import('../src/classsignin/admin-handler');
    let storeMod: typeof import('../src/classsignin/store');
    let schedulerMod: typeof import('../src/classsignin/scheduler');
    let examRosterSourceMod: typeof import('../src/exam-roster-source');

    const sysSettings = new Map<string, unknown>();
    const oplogs: Array<{ type: string; data: Record<string, unknown> }> = [];
    let staffScopeOverride: ObjectId[] = [];
    let previousHydro: unknown;
    let previousCliEnv: string | undefined;

    class MockHandler {
        user: any = { _id: adminUid, hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM || p === PRIV.PRIV_USER_PROFILE };
        domain: any = { _id: domainId };
        args: Record<string, any> = { domainId };
        request: Record<string, any> = { body: {}, query: {}, params: {}, headers: {}, method: 'GET', path: '/' };
        response: Record<string, any> = {};

        checkPriv(bit: number) {
            if (!this.user?.hasPriv?.(bit)) {
                const err = new Error('Permission denied');
                err.name = 'PermissionError';
                throw err;
            }
        }

        checkPerm(bit: bigint) {
            const perm = this.user?.perm;
            if (typeof perm !== 'bigint' || (perm & bit) !== bit) {
                const err = new Error('Permission denied');
                err.name = 'PermissionError';
                throw err;
            }
        }

        url(name: string, kwargs?: Record<string, unknown>) {
            const parts = Object.entries(kwargs || {}).map(([k, v]) => `${k}=${String(v)}`);
            return parts.length ? `/${name}?${parts.join('&')}` : `/${name}`;
        }
    }

    before(async () => {
        server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        mongoClient = await MongoClient.connect(server.getUri());
        db = mongoClient.db('classsignin_bind_guards_test');
        usersColl = db.collection('user');
        recordsColl = db.collection('record');
        documentsColl = db.collection('document');

        previousHydro = (global as any).Hydro;
        previousCliEnv = process.env.HYDRO_CLI;
        const sysCache: Record<string, unknown> = {};
        (global as any).Hydro = {
            model: {
                system: {
                    cache: sysCache,
                    get: (key: string) => (sysSettings.has(key) ? sysSettings.get(key) : sysCache[key]),
                    set: async (key: string, value: unknown) => {
                        sysSettings.set(key, value);
                        sysCache[key] = value;
                        return value;
                    },
                },
            },
        };

        const hydroojMock = {
            ...framework,
            db,
            ObjectId,
            PERM,
            PRIV,
            Handler: MockHandler,
            DocumentModel: { TYPE_CONTEST: 30, coll: documentsColl },
            UserModel: {
                coll: usersColl,
                getById: async (_d: string, uid: number) => usersColl.findOne({ _id: uid }),
            },
            OplogModel: {
                log: async (_h: unknown, type: string, data: Record<string, unknown>) => {
                    oplogs.push({ type, data });
                },
            },
            SettingModel: {
                FLAG_SECRET: 4,
                Setting: (family: string, key: string, value: any, type: any, name: string, desc: string, flag = 0) => ({
                    family,
                    key,
                    value,
                    type,
                    name,
                    desc,
                    flag,
                }),
            },
            registerStudentDirectory: () => undefined,
            resolveStaffSchoolScope: async () => staffScopeOverride,
            isSchoolInStaffScope: async (_d: string, _actor: unknown, schoolId: ObjectId) =>
                staffScopeOverride.some((id) => id.equals(schoolId)),
        };

        const Module = require('node:module');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            if (request === 'hydrooj/src/model/record') return { __esModule: true, default: { coll: recordsColl }, coll: recordsColl };
            if (request === 'hydrooj/src/lib/collect-signing-return') {
                return {
                    collectSigningReturnFromPath: () => null,
                    parseCollectSigningReturn: () => null,
                    withCollectSigningReturn: (p: string) => p,
                };
            }
            if (request === './binding-notification' || String(request).endsWith('/binding-notification')) {
                return {
                    notifyBindingRequest: async () => true,
                    sweepPendingBindingNotifications: async () => undefined,
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            const sep = require('node:path').sep;
            for (const key of Object.keys(require.cache)) {
                if (key.includes(`${sep}krypton-userbind${sep}`)) {
                    delete require.cache[key];
                }
            }
            dbMod = require('../src/db');
            modelMod = require('../src/model');
            bindingMod = require('../src/binding');
            teacherGroupsMod = require('../src/teacher-groups');
            teacherHandlerMod = require('../src/teacher-handler');
            handlerMod = require('../src/handler');
            adminHandlerMod = require('../src/classsignin/admin-handler');
            storeMod = require('../src/classsignin/store');
            schedulerMod = require('../src/classsignin/scheduler');
            examRosterSourceMod = require('../src/exam-roster-source');
            indexMod = require('../index');

            schoolsColl = dbMod.schoolsColl;
            userGroupsColl = dbMod.userGroupsColl;
            studentsColl = dbMod.studentsColl;
            bindTokensColl = dbMod.bindTokensColl;
            bindingRequestsColl = dbMod.bindingRequestsColl;
            mappingsColl = dbMod.classSigninSchoolMappingsColl;
            syncStateColl = dbMod.classSigninSyncStateColl;
            conflictsColl = dbMod.classSigninConflictsColl;
            tombstonesColl = dbMod.classSigninPushTombstonesColl;
        } finally {
            Module._load = originalLoad;
        }
    });

    after(async () => {
        schedulerMod?.stopClassSigninScheduler();
        await new Promise((r) => setTimeout(r, 25));
        await schedulerMod?.runPushPassNow(domainId).catch(() => undefined);
        if (previousCliEnv === undefined) delete process.env.HYDRO_CLI;
        else process.env.HYDRO_CLI = previousCliEnv;
        (global as any).Hydro = previousHydro;
        await mongoClient?.close();
        await server?.stop();
    });

    beforeEach(async () => {
        schedulerMod.stopClassSigninScheduler();
        await new Promise((r) => setTimeout(r, 15));
        await schedulerMod.runPushPassNow(domainId).catch(() => undefined);
        sysSettings.clear();
        const cache = (global as any).Hydro.model.system.cache;
        for (const k of Object.keys(cache)) delete cache[k];
        oplogs.length = 0;
        staffScopeOverride = [];
        await Promise.all([
            usersColl.deleteMany({}),
            recordsColl.deleteMany({}),
            documentsColl.deleteMany({}),
            schoolsColl.deleteMany({}),
            userGroupsColl.deleteMany({}),
            studentsColl.deleteMany({}),
            bindTokensColl.deleteMany({}),
            bindingRequestsColl.deleteMany({}),
            mappingsColl.deleteMany({}),
            syncStateColl.deleteMany({}),
            conflictsColl.deleteMany({}),
            tombstonesColl.deleteMany({}),
        ]);
        await dbMod.ensureIndexes(true);
    });

    async function seedSchool(name = '计算机学院'): Promise<School> {
        const doc: School = {
            _id: new ObjectId(),
            domainId,
            name,
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: adminUid,
            staffUids: [teacherUid],
        };
        await schoolsColl.insertOne(doc);
        return doc;
    }

    async function enableSyncForSchool(schoolId: ObjectId, opts: { pushEnabled?: boolean; baseUrl?: string } = {}) {
        await storeMod.saveClassSigninConfig({
            mode: 'enabled',
            pushEnabled: opts.pushEnabled ?? false,
            baseUrl: opts.baseUrl ?? '',
            pullToken: 'pull_token_secret_32_bytes_minimum_xx',
            pushToken: 'push_token_secret_32_bytes_minimum_xx',
            sourceInstanceId: UUID_INSTANCE,
            epoch: UUID_EPOCH,
        });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            sourceSchoolName: '外网计算机学院',
            localSchoolId: schoolId,
            enabled: true,
        });
    }

    it('index.ts registers default-off ClassSignin settings with FLAG_SECRET, wires scheduler when non-CLI, and mounts admin routes', () => {
        const registeredSettings: any[] = [];
        const registeredRoutes: Array<{ name: string; path: string; priv: number }> = [];
        const events: string[] = [];
        const cleanups: Array<() => void> = [];

        process.env.HYDRO_CLI = '';
        sysSettings.set('userbind.classsignin.mode', 'shadow');

        const fakeCtx: any = {
            inject: (deps: string[], cb: (c: any) => void) => {
                if (deps.includes('setting')) {
                    cb({
                        setting: {
                            SystemSetting: (...items: any[]) => registeredSettings.push(...items),
                        },
                    });
                }
            },
            Route: (name: string, path: string, _ctor: unknown, priv: number) => {
                registeredRoutes.push({ name, path, priv });
            },
            on: (ev: string) => events.push(ev),
            effect: (cb: () => () => void) => cleanups.push(cb()),
            setInterval: () => 1,
        };

        indexMod.apply(fakeCtx);
        for (const fn of cleanups) {
            if (typeof fn === 'function') fn();
        }

        const byKey = new Map(registeredSettings.map((s) => [s.key, s]));
        expect(byKey.get('userbind.forceBind')?.value).to.equal(true);
        expect(byKey.get('userbind.classsignin.mode')?.value).to.equal('disabled');
        expect(byKey.get('userbind.classsignin.pushEnabled')?.value).to.equal(false);
        expect(byKey.get('userbind.classsignin.baseUrl')?.value).to.equal('');
        expect(byKey.get('userbind.classsignin.pullToken')?.flag).to.equal(4);
        expect(byKey.get('userbind.classsignin.pushToken')?.flag).to.equal(4);
        expect(byKey.get('userbind.classsignin.pollIntervalSeconds')?.value).to.equal(60);

        // Preserves existing Mongo override ('shadow') while seeding absent keys in cache.
        expect((global as any).Hydro.model.system.get('userbind.classsignin.mode')).to.equal('shadow');
        expect((global as any).Hydro.model.system.get('userbind.classsignin.pushEnabled')).to.equal(false);

        expect(registeredRoutes.some((r) => r.name === 'admin_userbind_classsignin' && r.path === '/admin/userbind/classsignin' && r.priv === PRIV.PRIV_EDIT_SYSTEM)).to.equal(true);
        expect(registeredRoutes.some((r) => r.name === 'admin_userbind_classsignin_conflict_resolve')).to.equal(true);
        expect(events).to.include('app/started');

        // Verify HYDRO_CLI=1 skips scheduler hook ('app/started') while still registering handlers/routes
        const cliEvents: string[] = [];
        process.env.HYDRO_CLI = '1';
        indexMod.apply({
            ...fakeCtx,
            on: (ev: string) => cliEvents.push(ev),
        });
        expect(cliEvents).to.not.include('app/started');
        delete process.env.HYDRO_CLI;
    });

    it('strictly blocks all OJ mutations and user_group invite links on origin=classsignin groups', async () => {
        const school = await seedSchool();
        staffScopeOverride = [school._id];
        const syncedGroup: UserGroup = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            name: '软工2401（签到组）',
            origin: 'classsignin',
            teacherAttachable: true,
            sourceBinding: {
                sourceSystem: 'classsignin',
                sourceInstanceId: UUID_INSTANCE,
                sourceKind: 'group',
                sourceId: UUID_GROUP_1,
                sourceRevision: '10',
                courseName: '程序设计基础',
                semester: '2026春',
            },
            createdAt: new Date(),
            createdBy: 1,
        };
        await userGroupsColl.insertOne(syncedGroup);

        const student: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            studentId: '2024001',
            realName: '张三',
            groupIds: [syncedGroup._id],
            boundUserId: 101,
            boundAt: new Date(),
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        const unboundStudent: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            studentId: '2024002',
            realName: '李四',
            groupIds: [],
            boundUserId: null,
            boundAt: null,
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        await studentsColl.insertMany([student, unboundStudent]);
        await usersColl.insertMany([{ _id: 101 }, { _id: 102 }]);

        await expectValidationError(modelMod.updateUserGroup(domainId, syncedGroup._id, { name: '改名' }), '只读');
        await expectValidationError(modelMod.archiveUserGroup(domainId, syncedGroup._id), '只读');
        await expectValidationError(modelMod.unarchiveUserGroup(domainId, syncedGroup._id), '只读');
        await expectValidationError(modelMod.deleteUserGroup(domainId, syncedGroup._id), '只读');
        await expectValidationError(modelMod.assignStudentsToGroup(domainId, syncedGroup._id, [unboundStudent._id]), '只读');
        await expectValidationError(modelMod.removeStudentsFromGroup(domainId, syncedGroup._id, [student._id]), '只读');
        await expectValidationError(modelMod.importStudentsToGroup(domainId, syncedGroup._id, [{ studentId: '2024002', realName: '李四' }], adminUid), '只读');
        await expectValidationError(modelMod.setGroupOwner(domainId, syncedGroup._id, teacherUid), '只读');
        await expectValidationError(modelMod.clearGroupOwner(domainId, syncedGroup._id), '只读');
        await expectValidationError(modelMod.setGroupTeacherAttachable(domainId, syncedGroup._id, true), '只读');
        await expectValidationError(modelMod.setGroupTeacherAttachable(domainId, syncedGroup._id, false), '只读');
        await expectValidationError(modelMod.setGroupSyncToClassSignin(domainId, syncedGroup._id, true), '只读');

        // Invite links
        await expectValidationError(bindingMod.generateUserGroupInviteToken(domainId, syncedGroup._id, adminUid), '只读');
        await expectValidationError(bindingMod.bindMatchedStudent(unboundStudent, 102, syncedGroup._id), '只读');
        await expectValidationError(bindingMod.joinUserGroup(101, student, syncedGroup._id), '只读');

        // Even if a pre-existing token pointed to this group, getInviteToken & landing reject it.
        await bindTokensColl.insertOne({
            _id: 'legacy-group-token',
            domainId,
            kind: 'user_group',
            userGroupId: syncedGroup._id,
            createdAt: new Date(),
            createdBy: adminUid,
            expiresAt: null,
            used: false,
            usedBy: null,
            usedAt: null,
        });
        await expectValidationError(bindingMod.getInviteToken('legacy-group-token'), '只读');

        // Verify BindLandingHandler rejects GET and POST too
        let LandingCtor: any;
        handlerMod.applyHandlers({
            Route: (name: string, _p: string, ctor: unknown) => {
                if (name === 'user_bind_landing') LandingCtor = ctor;
            },
            on: () => undefined,
        } as any);
        const landingGet = new LandingCtor();
        await landingGet.get({ domainId }, 'legacy-group-token');
        expect(landingGet.response.body.error).to.equal('group_readonly');
        const landingPost = new LandingCtor();
        landingPost.user = { _id: 102, hasPriv: () => true };
        await expectValidationError(landingPost.post({ domainId }, 'legacy-group-token', '2024002', '李四'), '只读');

        // Teacher mutation attempts on synced group are also blocked
        const actor = { _id: teacherUid, parentSchoolId: [school._id] };
        await expectValidationError(teacherGroupsMod.renameTeacherGroup(domainId, actor, syncedGroup._id, 'x'), '只读');
        await expectValidationError(teacherGroupsMod.archiveTeacherGroup(domainId, actor, syncedGroup._id), '只读');
        await expectValidationError(teacherGroupsMod.toggleTeacherGroupSync(domainId, actor, syncedGroup._id, true), '只读');

        // Membership remained untouched
        expect((await studentsColl.findOne({ _id: student._id }))?.groupIds.map(String)).to.deep.equal([syncedGroup._id.toHexString()]);
        expect((await studentsColl.findOne({ _id: unboundStudent._id }))?.groupIds).to.deep.equal([]);
    });

    it('copyGroupToLocal copies a synced group + member snapshot to an editable local group for admin and teacher', async () => {
        const school = await seedSchool();
        staffScopeOverride = [school._id];
        const syncedGroup: UserGroup = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            name: '数据结构 (2026春)',
            origin: 'classsignin',
            archivedAt: new Date('2026-09-02T00:00:00Z'),
            sourceBinding: {
                sourceSystem: 'classsignin',
                sourceInstanceId: UUID_INSTANCE,
                sourceKind: 'cohort',
                sourceId: UUID_GROUP_1,
                sourceRevision: '3',
                courseName: '数据结构',
                semester: '2026春',
            },
            createdAt: new Date(),
            createdBy: 1,
        };
        await userGroupsColl.insertOne(syncedGroup);

        const s1: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            studentId: '2024101',
            realName: '王五',
            groupIds: [syncedGroup._id],
            boundUserId: 201,
            boundAt: new Date(),
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        const s2: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            studentId: '2024102',
            realName: '赵六',
            groupIds: [syncedGroup._id],
            boundUserId: null,
            boundAt: null,
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        await studentsColl.insertMany([s1, s2]);
        await usersColl.insertOne({ _id: 201, parentSchoolId: [school._id], parentUserGroupId: [syncedGroup._id] });

        // Admin copy (auto-generated name)
        const adminCopy = await modelMod.copyGroupToLocal(domainId, syncedGroup._id, adminUid);
        expect(adminCopy.origin).to.equal('local');
        expect(adminCopy.sourceBinding).to.equal(undefined);
        expect(adminCopy.archivedAt).to.equal(undefined);
        expect(adminCopy.name).to.include('数据结构 (2026春)');
        expect(adminCopy.ownerUid).to.equal(undefined);

        const s1Stored = await studentsColl.findOne({ _id: s1._id });
        const s2Stored = await studentsColl.findOne({ _id: s2._id });
        expect(s1Stored?.groupIds.map((id) => id.toHexString())).to.include(adminCopy._id.toHexString());
        expect(s2Stored?.groupIds.map((id) => id.toHexString())).to.include(adminCopy._id.toHexString());
        const u201 = await usersColl.findOne({ _id: 201 });
        expect((u201.parentUserGroupId as ObjectId[]).map((id) => id.toHexString())).to.include(adminCopy._id.toHexString());

        // Teacher copy via handler (creates teacher-owned local group with syncToClassSignin=false)
        let ListHandlerCtor: any;
        teacherHandlerMod.applyTeacherGroupHandlers({
            Route: (name: string, _p: string, ctor: unknown) => {
                if (name === 'teacher_user_groups') ListHandlerCtor = ctor;
            },
        } as any);
        const th = new ListHandlerCtor();
        th.user = { _id: teacherUid, perm: PERM.PERM_MANAGE_OWN_USER_GROUP, parentSchoolId: [school._id] };
        await th.prepare();
        await th.postCopyFromSynced({ domainId }, syncedGroup._id, '张老师的本地数据结构班');
        const teacherCopyId = new ObjectId(th.response.body.groupId);
        const teacherCopy = await userGroupsColl.findOne({ _id: teacherCopyId });
        expect(teacherCopy?.origin).to.equal('local');
        expect(teacherCopy?.ownerUid).to.equal(teacherUid);
        expect(teacherCopy?.syncToClassSignin).to.equal(false);
        expect(teacherCopy?.name).to.equal('张老师的本地数据结构班');

        // Copied group is mutable
        await modelMod.updateUserGroup(domainId, teacherCopyId, { name: '重命名后的本地班' });
        expect((await userGroupsColl.findOne({ _id: teacherCopyId }))?.name).to.equal('重命名后的本地班');
    });

    it('atomically increments syncRevision on local group edits and records deletion tombstone only when un-synced archived deletion occurs', async () => {
        const school = await seedSchool();
        await enableSyncForSchool(school._id, { pushEnabled: true });

        const group = await modelMod.createUserGroup(domainId, school._id, '算法提高班', adminUid, new ObjectId(), { ownerUid: teacherUid });
        expect(group.origin).to.equal('local');
        expect(group.syncRevision).to.equal(1);

        // Toggle sync on -> bumps revision to 2 and marks pending
        const toggled = await modelMod.setGroupSyncToClassSignin(domainId, group._id, true);
        expect(toggled.syncToClassSignin).to.equal(true);
        expect(toggled.syncRevision).to.equal(2);
        expect(toggled.lastSyncStatus).to.equal('pending');

        // Rename -> rev 3
        await modelMod.updateUserGroup(domainId, group._id, { name: '算法提高班-新' });
        expect((await userGroupsColl.findOne({ _id: group._id }))?.syncRevision).to.equal(3);

        // Add & remove student -> rev 4, rev 5
        const student: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            studentId: '2024999',
            realName: '孙七',
            groupIds: [],
            boundUserId: null,
            boundAt: null,
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        await studentsColl.insertOne(student);
        await modelMod.assignStudentsToGroup(domainId, group._id, [student._id]);
        expect((await userGroupsColl.findOne({ _id: group._id }))?.syncRevision).to.equal(4);

        await modelMod.removeStudentsFromGroup(domainId, group._id, [student._id]);
        expect((await userGroupsColl.findOne({ _id: group._id }))?.syncRevision).to.equal(5);

        // Import existing student -> rev 6
        await modelMod.importStudentsToGroup(domainId, group._id, [{ studentId: '2024999', realName: '孙七' }], adminUid);
        expect((await userGroupsColl.findOne({ _id: group._id }))?.syncRevision).to.equal(6);
        await modelMod.removeStudentsFromGroup(domainId, group._id, [student._id]);
        expect((await userGroupsColl.findOne({ _id: group._id }))?.syncRevision).to.equal(7);

        // Simulate successful push at revision 7, then archive (rev 8) and delete before archive is pushed -> creates tombstone!
        await userGroupsColl.updateOne({ _id: group._id }, { $set: { lastSyncedRevision: 7, lastSyncStatus: 'synced' } });
        await modelMod.archiveUserGroup(domainId, group._id);
        expect((await userGroupsColl.findOne({ _id: group._id }))?.syncRevision).to.equal(8);

        await modelMod.deleteUserGroup(domainId, group._id);
        expect(await userGroupsColl.findOne({ _id: group._id })).to.equal(null);
        const tombstone = await tombstonesColl.findOne({ domainId, externalGroupId: group._id.toHexString() });
        expect(tombstone).to.not.equal(null);
        expect(tombstone?.status).to.equal('pending');
        expect(tombstone?.revision).to.equal(9);

        // Never-synced group deletion does NOT create a tombstone
        const localOnly = await modelMod.createUserGroup(domainId, school._id, '未推本地组', adminUid);
        await modelMod.archiveUserGroup(domainId, localOnly._id);
        await modelMod.deleteUserGroup(domainId, localOnly._id);
        expect(await tombstonesColl.findOne({ domainId, externalGroupId: localOnly._id.toHexString() })).to.equal(null);

        // Already-synced archived deletion does NOT create an extra tombstone
        const alreadyArchivedSynced = await modelMod.createUserGroup(domainId, school._id, '已同步归档组', adminUid);
        await modelMod.archiveUserGroup(domainId, alreadyArchivedSynced._id);
        await userGroupsColl.updateOne({ _id: alreadyArchivedSynced._id }, { $set: { lastSyncedRevision: 2, lastSyncStatus: 'synced' } });
        await modelMod.deleteUserGroup(domainId, alreadyArchivedSynced._id);
        expect(await tombstonesColl.findOne({ domainId, externalGroupId: alreadyArchivedSynced._id.toHexString() })).to.equal(null);

        // Legacy migrated local group (syncRevision === undefined) edited concurrently while initial revision-1 push is in flight
        // must jump straight to >= 2 so the push CAS does not falsely mark the edited state as 'synced'.
        await new Promise((r) => setTimeout(r, 15));
        await schedulerMod.runPushPassNow(domainId).catch(() => undefined);

        const legacyGroupId = new ObjectId();
        await userGroupsColl.insertOne({
            _id: legacyGroupId,
            domainId,
            schoolId: school._id,
            name: '遗留未推组',
            origin: 'local',
            createdAt: new Date(),
            createdBy: adminUid,
        });

        let notifyFirstPut!: () => void;
        const firstPutArrived = new Promise<void>((resolveReady) => {
            notifyFirstPut = resolveReady;
        });
        let releaseFirstPut!: () => void;
        const firstPutGate = new Promise<void>((resolveGate) => {
            releaseFirstPut = resolveGate;
        });
        let releaseSecondPut!: () => void;
        const secondPutGate = new Promise<void>((resolveGate) => {
            releaseSecondPut = resolveGate;
        });
        const pushedPayloads: Array<{ revision: number; name: string }> = [];
        const mockHttp = http.createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
            if (req.url?.endsWith(`/${legacyGroupId.toHexString()}`)) {
                pushedPayloads.push({ revision: body.revision, name: body.name });
                if (pushedPayloads.length === 1) {
                    notifyFirstPut();
                    await firstPutGate;
                } else {
                    await secondPutGate;
                }
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
                JSON.stringify({
                    groupId: UUID_GROUP_1,
                    externalGroupId: body.externalGroupId || legacyGroupId.toHexString(),
                    revision: body.revision ?? 1,
                    stale: false,
                    archived: Boolean(body.archived),
                    appliedCount: Array.isArray(body.memberSourceStudentIds) ? body.memberSourceStudentIds.length : 0,
                    unresolvedStudentIds: [],
                }),
            );
        });
        await new Promise<void>((resolveListen) => mockHttp.listen(0, '127.0.0.1', resolveListen));
        try {
            const address = mockHttp.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            await storeMod.saveClassSigninConfig({ baseUrl: `http://127.0.0.1:${port}` });

            const firstPushPromise = schedulerMod.runPushPassNow(domainId, legacyGroupId);
            await firstPutArrived;

            await modelMod.updateUserGroup(domainId, legacyGroupId, { name: '遗留组并发改名' });
            const editedLegacy = await userGroupsColl.findOne({ _id: legacyGroupId });
            expect(editedLegacy?.syncRevision).to.equal(2);
            expect(editedLegacy?.lastSyncStatus).to.equal('pending');

            releaseFirstPut();
            await firstPushPromise;

            const afterFirstPush = await userGroupsColl.findOne({ _id: legacyGroupId });
            expect(afterFirstPush?.syncRevision).to.equal(2);
            expect(afterFirstPush?.lastSyncedRevision).to.equal(1);
            expect(afterFirstPush?.lastSyncStatus).to.equal('pending');

            releaseSecondPut();
            await new Promise((r) => setTimeout(r, 15));
            await schedulerMod.runPushPassNow(domainId, legacyGroupId);
            const afterSecondPush = await userGroupsColl.findOne({ _id: legacyGroupId });
            expect(afterSecondPush?.lastSyncedRevision).to.equal(2);
            expect(afterSecondPush?.lastSyncStatus).to.equal('synced');
            expect(pushedPayloads).to.deep.equal([
                { revision: 1, name: '遗留未推组' },
                { revision: 2, name: '遗留组并发改名' },
            ]);
        } finally {
            releaseFirstPut();
            releaseSecondPut();
            await new Promise((r) => setTimeout(r, 15));
            await schedulerMod.runPushPassNow(domainId).catch(() => undefined);
            await storeMod.saveClassSigninConfig({ baseUrl: '' });
            await new Promise<void>((resolveClose) => mockHttp.close(() => resolveClose()));
        }
    });

    it('supports cross-origin duplicate group names across exam-roster-source and admin handlers', async () => {
        const school = await seedSchool();
        const localGroup = await modelMod.createUserGroup(domainId, school._id, '计科2401', adminUid);
        const syncedGroup: UserGroup = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            name: '计科2401',
            origin: 'classsignin',
            teacherAttachable: true,
            sourceBinding: {
                sourceSystem: 'classsignin',
                sourceInstanceId: UUID_INSTANCE,
                sourceKind: 'group',
                sourceId: UUID_GROUP_1,
                sourceRevision: '1',
                courseName: 'C++',
                semester: '2026秋',
            },
            createdAt: new Date(),
            createdBy: 1,
        };
        await userGroupsColl.insertOne(syncedGroup);

        const s1: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            studentId: '2401001',
            realName: '甲同学',
            groupIds: [localGroup._id, syncedGroup._id],
            boundUserId: 301,
            boundAt: new Date(),
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        await studentsColl.insertOne(s1);

        // exam-roster-source handles same-named groups keyed by groupId without error
        const snap = await modelMod.loadExamRosterUserbindSnapshot(domainId, school._id, [localGroup._id, syncedGroup._id]);
        expect(snap.groups).to.have.length(2);
        expect(snap.students).to.have.length(1);
        expect(examRosterSourceMod.buildExamRosterUserbindSnapshot({
            domainId,
            schoolId: school._id,
            selectionKind: 'groups',
            selectedGroupIds: [localGroup._id, syncedGroup._id],
            school,
            groups: [localGroup, syncedGroup],
            students: [s1],
        }).fingerprint).to.equal(snap.fingerprint);

        // Admin handlers disambiguate same-named groups via origin & groupMetaById
        const groupsHandler = new (handlerMod.AdminGroupsHandler as any)();
        await groupsHandler.get({ domainId }, school._id);
        expect(groupsHandler.response.body.groups).to.have.length(2);
        expect(groupsHandler.response.body.groups.map((g: any) => g.origin).sort()).to.deep.equal(['classsignin', 'local']);

        const schoolDetail = new (handlerMod.AdminSchoolDetailHandler as any)();
        await schoolDetail.get({ domainId }, school._id);
        expect(schoolDetail.response.body.groups).to.have.length(2);
        expect(schoolDetail.response.body.groupMetaById[localGroup._id.toHexString()].origin).to.equal('local');
        expect(schoolDetail.response.body.groupMetaById[syncedGroup._id.toHexString()].origin).to.equal('classsignin');
    });

    it('teacher group list & detail carry synced school groups with origin/courseName/semester/readonly and support toggleSync', async () => {
        const school = await seedSchool();
        const otherSchool = await seedSchool('外校');
        await enableSyncForSchool(school._id, { pushEnabled: true });
        staffScopeOverride = [school._id];

        const ownGroup = await modelMod.createUserGroup(domainId, school._id, '我的本地组', teacherUid, new ObjectId(), { ownerUid: teacherUid });
        const syncedCohort: UserGroup = {
            _id: new ObjectId(),
            domainId,
            schoolId: school._id,
            name: '算法设计 (2026秋)',
            origin: 'classsignin',
            teacherAttachable: true,
            sourceBinding: {
                sourceSystem: 'classsignin',
                sourceInstanceId: UUID_INSTANCE,
                sourceKind: 'cohort',
                sourceId: UUID_GROUP_1,
                sourceRevision: '5',
                courseName: '算法设计',
                semester: '2026秋',
            },
            createdAt: new Date(),
            createdBy: 1,
        };
        const outOfScopeSynced: UserGroup = {
            ...syncedCohort,
            _id: new ObjectId(),
            schoolId: otherSchool._id,
            name: '别校课程组',
            sourceBinding: { ...syncedCohort.sourceBinding!, sourceId: '66666666-6666-4666-8666-666666666699' },
        };
        await userGroupsColl.insertMany([syncedCohort, outOfScopeSynced]);

        const actor = { _id: teacherUid, parentSchoolId: [school._id] };
        const list = await teacherGroupsMod.buildTeacherGroupList(domainId, actor);
        expect(list.classsigninPushEnabled).to.equal(true);
        expect(list.groups.map((g) => g.name)).to.deep.equal(['我的本地组', '算法设计 (2026秋)']);

        const localItem = list.groups.find((g) => g._id === ownGroup._id.toHexString())!;
        expect(localItem.origin).to.equal('local');
        expect(localItem.readonly).to.equal(false);
        expect(localItem.canToggleSync).to.equal(true);
        expect(localItem.syncToClassSignin).to.equal(false);

        const syncedItem = list.groups.find((g) => g._id === syncedCohort._id.toHexString())!;
        expect(syncedItem.origin).to.equal('classsignin');
        expect(syncedItem.readonly).to.equal(true);
        expect(syncedItem.courseName).to.equal('算法设计');
        expect(syncedItem.semester).to.equal('2026秋');
        expect(syncedItem.canToggleSync).to.equal(false);

        // Teacher detail allows readonly view of synced group
        const detail = await teacherGroupsMod.buildTeacherGroupDetail(domainId, actor, syncedCohort._id, '', null);
        expect(detail.group.readonly).to.equal(true);
        expect(detail.group.origin).to.equal('classsignin');
        expect(detail.group.courseName).to.equal('算法设计');
        expect(detail.candidates).to.deep.equal([]);

        // Teacher handler postToggleSync toggles true and false
        let DetailHandlerCtor: any;
        teacherHandlerMod.applyTeacherGroupHandlers({
            Route: (name: string, _p: string, ctor: unknown) => {
                if (name === 'teacher_user_group_detail') DetailHandlerCtor = ctor;
            },
        } as any);
        const dh = new DetailHandlerCtor();
        dh.user = { _id: teacherUid, perm: PERM.PERM_MANAGE_OWN_USER_GROUP, parentSchoolId: [school._id] };
        await dh.prepare();
        await dh.postToggleSync({ domainId }, ownGroup._id, 'true');
        expect(dh.response.body.syncToClassSignin).to.equal(true);
        expect((await userGroupsColl.findOne({ _id: ownGroup._id }))?.syncToClassSignin).to.equal(true);

        await dh.postToggleSync({ domainId }, ownGroup._id, 'false');
        expect(dh.response.body.syncToClassSignin).to.equal(false);
        expect((await userGroupsColl.findOne({ _id: ownGroup._id }))?.syncToClassSignin).to.equal(false);
    });

    it('enforces synced-school bind/create/edit/delete guards while preserving shadow, unmapped schools, unbind, and temp-claim', async () => {
        const syncedSchool = await seedSchool('已同步学院');
        const localSchool = await seedSchool('未同步学院');
        await usersColl.insertMany([{ _id: 401 }, { _id: 402 }, { _id: 403 }, { _id: 404 }]);

        // 1) Under shadow mode, isSchoolSynced MUST return false and existing flows work 100%
        await storeMod.saveClassSigninConfig({
            mode: 'shadow',
            baseUrl: 'https://127.0.0.1:1',
            pullToken: 'pull_token_secret_32_bytes_minimum_xx',
        });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: syncedSchool._id,
            enabled: true,
        });
        expect(await storeMod.isSchoolSynced(domainId, syncedSchool._id)).to.equal(false);
        const shadowQueue = await bindingMod.bindByRosterOrQueue(domainId, syncedSchool._id, 401, '2024501', '影子学生');
        expect(shadowQueue.kind).to.equal('queued');
        await bindingRequestsColl.deleteMany({});

        // 2) Flip to enabled mode
        await storeMod.saveClassSigninConfig({ mode: 'enabled' });
        expect(await storeMod.isSchoolSynced(domainId, syncedSchool._id)).to.equal(true);
        expect(await storeMod.isSchoolSynced(domainId, localSchool._id)).to.equal(false);

        // Unmapped school keeps 100% legacy behavior
        const unmappedImport = await modelMod.importStudents(domainId, localSchool._id, [{ studentId: '2024601', realName: '外校生' }], adminUid);
        expect(unmappedImport.inserted).to.equal(1);
        const unmappedReq = await bindingMod.bindByRosterOrQueue(domainId, localSchool._id, 402, '2024602', '外校申请');
        expect(unmappedReq.kind).to.equal('queued');

        // Synced school blocks manual importStudents and importUsersToSchool
        await expectValidationError(
            modelMod.importStudents(domainId, syncedSchool._id, [{ studentId: '2024701', realName: '禁止造人' }], adminUid),
            '已开启签到系统同步',
        );
        await expectValidationError(
            modelMod.importUsersToSchool(domainId, syncedSchool._id, [403], adminUid),
            '已开启签到系统同步',
        );

        // Synced school importStudentsToGroup only attaches existing roster records and puts missing rows in failed[]
        const syncedStudent: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId: syncedSchool._id,
            studentId: '2024701',
            realName: '签到学生',
            groupIds: [],
            boundUserId: null,
            boundAt: null,
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
            sourceBinding: {
                sourceSystem: 'classsignin',
                sourceInstanceId: UUID_INSTANCE,
                sourceStudentId: UUID_STU_1,
                sourceSchoolId: UUID_SCHOOL_1,
                sourceRevision: '1',
                syncedAt: new Date(),
            },
        };
        await studentsColl.insertOne(syncedStudent);
        const syncedLocalGroup = await modelMod.createUserGroup(domainId, syncedSchool._id, '本地实验组', teacherUid, new ObjectId(), {
            ownerUid: teacherUid,
        });
        const grpReport = await modelMod.importStudentsToGroup(
            domainId,
            syncedLocalGroup._id,
            [
                { studentId: '2024701', realName: '签到学生' },
                { studentId: '2024799', realName: '不存在名册' },
            ],
            teacherUid,
        );
        expect(grpReport.created).to.equal(0);
        expect(grpReport.attached).to.equal(1);
        expect(grpReport.failed).to.have.length(1);
        expect(grpReport.failed[0].studentId).to.equal('2024799');
        expect(await studentsColl.findOne({ domainId, schoolId: syncedSchool._id, studentId: '2024799' })).to.equal(null);

        // bindByRosterOrQueue: miss in synced school throws and creates NO BindingRequest
        await expectValidationError(
            bindingMod.bindByRosterOrQueue(domainId, syncedSchool._id, 403, '2024799', '不存在名册'),
            '未在签到系统名册中找到匹配学号和姓名',
        );
        expect(await bindingRequestsColl.countDocuments({ domainId, schoolId: syncedSchool._id })).to.equal(0);

        // bindByRosterOrQueue: exact match in synced roster binds immediately
        const boundRes = await bindingMod.bindByRosterOrQueue(domainId, syncedSchool._id, 403, '2024701', '签到学生');
        expect(boundRes.kind).to.equal('bound');

        // Cannot edit synced student's realName or delete synced student, while enrollmentYear update & unbind STILL work
        await expectValidationError(modelMod.updateStudent(domainId, syncedStudent._id, { realName: '篡改姓名' }), '只读');
        await modelMod.updateStudent(domainId, syncedStudent._id, { realName: '签到学生', enrollmentYear: 2025 });
        expect((await studentsColl.findOne({ _id: syncedStudent._id }))?.enrollmentYear).to.equal(2025);

        await bindingMod.unbindStudent(domainId, syncedStudent._id, 403);
        expect((await studentsColl.findOne({ _id: syncedStudent._id }))?.boundUserId).to.equal(null);
        await expectValidationError(modelMod.deleteStudent(domainId, syncedStudent._id), '不可在 OJ 删除');

        // approveBindingRequest refuses fabricating a StudentRecord for normal historical request in synced school,
        // while still allowing claimTempUserId temp account claims!
        const historicalMissingReqId = new ObjectId();
        await bindingRequestsColl.insertOne({
            _id: historicalMissingReqId,
            domainId,
            userId: 404,
            studentIdInput: '2024888',
            realNameInput: '不在名册',
            schoolId: syncedSchool._id,
            status: 'pending',
            createdAt: new Date(),
            reviewedBy: null,
            reviewedAt: null,
            rejectReason: null,
            sourceTokenId: null,
            targetUserGroupId: null,
            claimTempUserId: null,
        });
        await expectValidationError(bindingMod.approveBindingRequest(historicalMissingReqId, adminUid), '无法凭空新建');

        const contestId = new ObjectId();
        await documentsColl.insertOne({ docId: contestId, docType: 30, domainId });
        const tempUid = 900123;
        await usersColl.insertOne({
            _id: tempUid,
            uname: 'temp_exam_1',
            regat: new Date(),
            isTemporary: true,
            tempStudentIdInput: '2024701',
            tempRealNameInput: '签到学生',
            tempContestId: contestId.toHexString(),
        });
        await recordsColl.insertOne({ uid: tempUid, pid: 1001 });
        const claimReq = await bindingMod.submitBindingRequest(domainId, 403, syncedSchool._id, '2024701', '签到学生', {
            claimTempUserId: tempUid,
        });
        await bindingMod.approveBindingRequest(claimReq._id, adminUid);
        expect(await recordsColl.countDocuments({ uid: 403, pid: 1001 })).to.equal(1);
    });

    it('userbind bootstrap exposes local classsigninSync status without probing network, and admin-handler manages config, mappings, and conflicts', async () => {
        const school = await seedSchool();
        await usersColl.insertOne({ _id: 501 });

        // Student bind page bootstrap includes classsigninSync (disabled initially)
        let UserBindCtor: any;
        handlerMod.applyHandlers({
            Route: (name: string, _p: string, ctor: unknown) => {
                if (name === 'user_bind') UserBindCtor = ctor;
            },
            on: () => undefined,
        } as any);
        const ubDisabled = new UserBindCtor();
        ubDisabled.user = { _id: 501, hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE };
        await ubDisabled.prepare();
        await ubDisabled.get({ domainId });
        expect(ubDisabled.response.body.classsigninSync.enabled).to.equal(false);
        expect(ubDisabled.response.body.classsigninSync.mode).to.equal('disabled');

        // Admin handler privilege check
        const denied = new (adminHandlerMod.AdminClassSigninHandler as any)();
        denied.user = { _id: 501, hasPriv: () => false };
        let permRejected: unknown;
        try {
            await denied.prepare();
        } catch (err) {
            permRejected = err;
        }
        expect((permRejected as Error)?.name).to.equal('PermissionError');

        // Save config via AdminClassSigninHandler (tokens are hidden in GET, preserved when omitted)
        const adminPage = new (adminHandlerMod.AdminClassSigninHandler as any)();
        await adminPage.prepare();
        await adminPage.postSaveConfig(
            { domainId },
            'enabled',
            'true',
            'https://signin.example.edu/',
            'super_secret_pull_token_min_32_bytes',
            'super_secret_push_token_min_32_bytes',
            undefined,
            undefined,
            UUID_INSTANCE,
            UUID_EPOCH,
            '',
            '45',
        );
        expect(adminPage.response.body.ok).to.equal(true);
        expect(adminPage.response.body.config.hasPullToken).to.equal(true);
        expect(adminPage.response.body.config.hasPushToken).to.equal(true);
        expect(adminPage.response.body.config.pullToken).to.equal(undefined);
        expect(adminPage.response.body.config.pushToken).to.equal(undefined);
        expect(adminPage.response.body.config.pollIntervalSeconds).to.equal(45);
        expect(JSON.stringify(oplogs.at(-1))).to.not.include('super_secret');

        // Upsert + toggle + delete mapping
        await adminPage.postUpsertMapping({ domainId }, UUID_INSTANCE, UUID_SCHOOL_1, '计算机学院', school._id, 'true');
        const mappingId = adminPage.response.body.mapping._id;
        expect(adminPage.response.body.mapping.enabled).to.equal(true);

        // User bind bootstrap now sees enabled school in local state
        const ubEnabled = new UserBindCtor();
        ubEnabled.user = { _id: 501, hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE };
        await ubEnabled.prepare();
        await ubEnabled.get({ domainId });
        expect(ubEnabled.response.body.classsigninSync.enabled).to.equal(true);
        expect(ubEnabled.response.body.classsigninSync.syncedSchoolIds).to.deep.equal([school._id.toHexString()]);

        // Conflict resolution via AdminClassSigninHandler
        const conflictDoc = await storeMod.upsertOpenConflict({
            domainId,
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: school._id,
            sourceStudentId: UUID_STU_1,
            sourceStudentNumber: '2024555',
            sourceRealName: '陈八',
            sourceRevision: '1',
            kind: 'ambiguous_oj_users',
            reason: '存在两个同名同学号账号',
            existingStudentRecordId: null,
            existingStudentId: null,
            existingRealName: null,
            existingBoundUserId: null,
            candidateUserIds: [501],
        });
        await adminPage.get({ domainId });
        expect(adminPage.response.template).to.equal('admin_userbind_classsignin.html');
        expect(adminPage.response.body.conflicts).to.have.length(1);
        expect(adminPage.response.body.config.pullToken).to.equal(undefined);

        await adminPage.postResolveConflict({ domainId }, conflictDoc._id, 'bind_uid', '501');
        expect(adminPage.response.body.ok).to.equal(true);
        expect(adminPage.response.body.conflict.status).to.equal('resolved');
        const bound = await studentsColl.findOne({ domainId, schoolId: school._id, studentId: '2024555' });
        expect(bound?.boundUserId).to.equal(501);

        // Toggle & delete mapping
        await adminPage.postToggleMapping({ domainId }, mappingId, 'false');
        expect(adminPage.response.body.mapping.enabled).to.equal(false);
        await adminPage.postUpsertMapping({ domainId }, UUID_INSTANCE, UUID_SCHOOL_2, '第二校', school._id, 'true').catch(() => undefined);
        await adminPage.postDeleteMapping({ domainId }, mappingId);
        expect(adminPage.response.body.deleted).to.equal(true);

        // Shadow report & summary REST sub-handlers
        const summaryHandler = new (adminHandlerMod.AdminClassSigninSummaryHandler as any)();
        await summaryHandler.prepare();
        await summaryHandler.get({ domainId });
        expect(summaryHandler.response.body.summary.mode).to.equal('enabled');

        const shadowHandler = new (adminHandlerMod.AdminClassSigninShadowReportHandler as any)();
        await shadowHandler.prepare();
        await shadowHandler.get({ domainId });
        expect(shadowHandler.response.body.shadowReport).to.equal(null);

        // Confirm admin routes do not bypass forceBind checks in handler/before-prepare contract tests
        const indexSource = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
        expect(indexSource).to.include('applyClassSigninAdminHandlers');
        expect(indexSource).to.include('startClassSigninScheduler');
    });
});
