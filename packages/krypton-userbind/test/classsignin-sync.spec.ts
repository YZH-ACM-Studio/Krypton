import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { expect } from 'chai';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
    ClassSigninConflict,
    ClassSigninMirrorDoc,
    ClassSigninSchoolMapping,
    ClassSigninSyncState,
    School,
    StudentRecord,
    UserGroup,
} from '../src/types';

function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonical(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(',')}}`;
}

const UUID_INSTANCE = '11111111-1111-4111-8111-111111111111';
const UUID_EPOCH_1 = '22222222-2222-4222-8222-222222222222';
const UUID_EPOCH_2 = '22222222-2222-4222-8222-222222222223';
const UUID_SCHOOL_1 = '33333333-3333-4333-8333-333333333333';
const UUID_STU_1 = '44444444-4444-4444-8444-444444444401';
const UUID_STU_2 = '44444444-4444-4444-8444-444444444402';
const UUID_STU_3 = '44444444-4444-4444-8444-444444444403';
const UUID_STU_4 = '44444444-4444-4444-8444-444444444404';
const UUID_STU_5 = '44444444-4444-4444-8444-444444444405';
const UUID_STU_6 = '44444444-4444-4444-8444-444444444406';
const UUID_STU_7 = '44444444-4444-4444-8444-444444444407';
const UUID_TEACHER_1 = '55555555-5555-4555-8555-555555555501';
const UUID_GROUP_1 = '66666666-6666-4666-8666-666666666601';
const UUID_COURSE_1 = '77777777-7777-4777-8777-777777777701';
const UUID_COURSE_2 = '77777777-7777-4777-8777-777777777702';
const UUID_SNAP_1 = '88888888-8888-4888-8888-888888888801';
const UUID_SNAP_2 = '88888888-8888-4888-8888-888888888802';

const domainId = 'system';

describe('ClassSignin sync core engine, protocol, and migrateV5', () => {
    let server: MongoMemoryServer;
    let mongoClient: MongoClient;
    let db: Db;
    let usersColl: Collection<any>;
    let schoolsColl: Collection<School>;
    let userGroupsColl: Collection<UserGroup>;
    let studentsColl: Collection<StudentRecord>;
    let mappingsColl: Collection<ClassSigninSchoolMapping>;
    let syncStateColl: Collection<ClassSigninSyncState>;
    let mirrorsColl: Collection<ClassSigninMirrorDoc>;
    let conflictsColl: Collection<ClassSigninConflict>;

    let dbMod: typeof import('../src/db');
    let migrationMod: typeof import('../src/migration');
    let protocolMod: typeof import('../src/classsignin/protocol');
    let clientMod: typeof import('../src/classsignin/client');
    let storeMod: typeof import('../src/classsignin/store');
    let syncMod: typeof import('../src/classsignin/sync-engine');
    let studentWritesMod: typeof import('../src/student-writes');
    let migrateDomainMod: typeof import('../src/migrate-domain');
    let schedulerMod: typeof import('../src/classsignin/scheduler');

    const sysSettings = new Map<string, unknown>();
    const deletedUserCaches: unknown[] = [];
    let previousHydro: unknown;

    before(async () => {
        server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        mongoClient = await MongoClient.connect(server.getUri());
        db = mongoClient.db('classsignin_sync_test');
        usersColl = db.collection('user');

        previousHydro = (global as any).Hydro;
        (global as any).Hydro = {
            model: {
                system: {
                    get: (key: string) => sysSettings.get(key),
                    set: async (key: string, value: unknown) => {
                        sysSettings.set(key, value);
                        return value;
                    },
                },
            },
        };

        const hydroojMock = {
            ...framework,
            db,
            ObjectId,
            UserModel: {
                coll: usersColl,
                _deleteUserCache: (target: unknown) => {
                    deletedUserCaches.push(target);
                    return true;
                },
            },
            oncePerSetting: async (flag: string, fn: () => Promise<void>) => {
                if (sysSettings.get(flag)) return false;
                await fn();
                sysSettings.set(flag, Date.now());
                return true;
            },
        };

        const Module = require('node:module');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            dbMod = require('../src/db');
            migrationMod = require('../src/migration');
            protocolMod = require('../src/classsignin/protocol');
            clientMod = require('../src/classsignin/client');
            storeMod = require('../src/classsignin/store');
            syncMod = require('../src/classsignin/sync-engine');
            studentWritesMod = require('../src/student-writes');
            migrateDomainMod = require('../src/migrate-domain');
            schedulerMod = require('../src/classsignin/scheduler');

            schoolsColl = dbMod.schoolsColl;
            userGroupsColl = dbMod.userGroupsColl;
            studentsColl = dbMod.studentsColl;
            mappingsColl = dbMod.classSigninSchoolMappingsColl;
            syncStateColl = dbMod.classSigninSyncStateColl;
            mirrorsColl = dbMod.classSigninMirrorsColl;
            conflictsColl = dbMod.classSigninConflictsColl;
        } finally {
            Module._load = originalLoad;
        }
    });

    after(async () => {
        schedulerMod?.stopClassSigninScheduler();
        (global as any).Hydro = previousHydro;
        await mongoClient?.close();
        await server?.stop();
    });

    beforeEach(async () => {
        sysSettings.clear();
        await Promise.all([
            usersColl.deleteMany({}),
            schoolsColl.deleteMany({}),
            userGroupsColl.deleteMany({}),
            studentsColl.deleteMany({}),
            mappingsColl.deleteMany({}),
            syncStateColl.deleteMany({}),
            mirrorsColl.deleteMany({}),
            conflictsColl.deleteMany({}),
        ]);
    });

    function makeStudentEntity(overrides: Partial<import('../src/classsignin/protocol').ClassSigninStudentEntity> = {}) {
        return {
            kind: 'student' as const,
            id: UUID_STU_1,
            schoolId: UUID_SCHOOL_1,
            revision: '1',
            updatedAt: '2026-12-01T00:00:00.000Z',
            externalUserId: null,
            studentNumber: '202401001',
            realName: '张三',
            departmentName: '计算机学院',
            className: '计科2401',
            grade: '2024',
            state: 'active' as const,
            ...overrides,
        };
    }

    function makeGroupEntity(overrides: Partial<import('../src/classsignin/protocol').ClassSigninGroupEntity> = {}) {
        return {
            kind: 'group' as const,
            id: UUID_GROUP_1,
            schoolId: UUID_SCHOOL_1,
            revision: '1',
            updatedAt: '2026-12-01T00:00:00.000Z',
            name: '算法集训队',
            ownerTeacherId: UUID_TEACHER_1,
            managerTeacherIds: [],
            studentIds: [],
            archived: false,
            ...overrides,
        };
    }

    function makeCourseEntity(overrides: Partial<import('../src/classsignin/protocol').ClassSigninCourseEntity> = {}) {
        return {
            kind: 'course' as const,
            id: UUID_COURSE_1,
            schoolId: UUID_SCHOOL_1,
            revision: '1',
            updatedAt: '2026-12-01T00:00:00.000Z',
            name: '数据结构',
            semester: '2026-Fall',
            teacherIds: [UUID_TEACHER_1],
            archived: false,
            ...overrides,
        };
    }

    function makeRosterEntity(overrides: Partial<import('../src/classsignin/protocol').ClassSigninRosterEntity> = {}) {
        const courseId = overrides.courseId || UUID_COURSE_1;
        return {
            kind: 'roster' as const,
            id: courseId,
            schoolId: UUID_SCHOOL_1,
            revision: '1',
            updatedAt: '2026-12-01T00:00:00.000Z',
            courseId,
            studentIds: [],
            ...overrides,
        };
    }

    function makeMockClient(handlers: {
        snapshotManifest?: unknown;
        pages?: Record<number, { body: string; status?: number }>;
        changes?: (cursor: string) => { status?: number; body: unknown };
    }) {
        return new clientMod.ClassSigninClient({
            baseUrl: 'https://signin.example.edu',
            pullToken: 'pull_secret_token_32_bytes_minimum_xx',
            pushToken: 'push_secret_token_32_bytes_minimum_xx',
            transport: async ({ url }) => {
                if (url.includes('/api/integration/v1/snapshot?')) {
                    return { status: 200, body: JSON.stringify(handlers.snapshotManifest) };
                }
                const pageMatch = /\/pages\/(\d+)/.exec(url);
                if (pageMatch) {
                    const idx = Number(pageMatch[1]);
                    const p = handlers.pages?.[idx];
                    if (!p) return { status: 404, body: '{}' };
                    return { status: p.status ?? 200, body: p.body };
                }
                if (url.includes('/api/integration/v1/changes?')) {
                    const cursor = new URL(url).searchParams.get('cursor') || '';
                    const res = handlers.changes?.(cursor);
                    return {
                        status: res?.status ?? 200,
                        body: typeof res?.body === 'string' ? res.body : JSON.stringify(res?.body),
                    };
                }
                return { status: 404, body: '{}' };
            },
        });
    }

    it('strictly parses student/group/course/roster and tolerantly ignores the other 5 entity kinds', () => {
        const stu = makeStudentEntity();
        const grp = makeGroupEntity({ studentIds: [UUID_STU_1] });
        const crs = makeCourseEntity();
        const rst = makeRosterEntity({ studentIds: [UUID_STU_1] });
        const ignoredSchool = { kind: 'school', id: UUID_SCHOOL_1, unexpectedExtra: true };
        const ignoredTeacher = { kind: 'teacher', id: UUID_TEACHER_1 };
        const ignoredSession = { kind: 'attendance_session', id: '99999999-9999-4999-8999-999999999901' };
        const ignoredRecord = { kind: 'attendance_record', id: '99999999-9999-4999-8999-999999999902' };
        const ignoredLeave = { kind: 'leave', id: '99999999-9999-4999-8999-999999999903' };

        const pageItems = [stu, grp, crs, rst, ignoredSchool, ignoredTeacher, ignoredSession, ignoredRecord, ignoredLeave];
        const pageBody = canonical(pageItems);
        const pageSha = sha256(pageBody);

        const parsed = protocolMod.parseSnapshotPage(pageBody, { index: 0, count: pageItems.length, sha256: pageSha });
        expect(parsed.entities).to.have.lengthOf(4);
        expect(parsed.ignoredCount).to.equal(5);
        expect(parsed.countsByKind.student).to.equal(1);
        expect(parsed.countsByKind.leave).to.equal(1);

        // Tampered SHA-256 must fail closed
        assert.throws(
            () => protocolMod.parseSnapshotPage(pageBody, { index: 0, count: pageItems.length, sha256: '0'.repeat(64) }),
            /snapshot_page_hash_mismatch/,
        );

        // BigInt revision comparison handles > Number boundaries / multi-digit strings
        expect(protocolMod.compareRevision('9', '10')).to.equal(-1);
        expect(protocolMod.compareRevision('9007199254740993', '9007199254740992')).to.equal(1);

        // Feed changes tolerate ignored kinds for both upsert and archive
        const feed = protocolMod.parseFeedPage({
            schemaVersion: 1,
            sourceInstanceId: UUID_INSTANCE,
            epoch: UUID_EPOCH_1,
            previousCursor: 'c0',
            nextCursor: 'c1',
            highWatermark: '10',
            hasMore: false,
            changes: [
                { op: 'upsert', entity: ignoredLeave },
                {
                    op: 'archive',
                    kind: 'attendance_session',
                    id: '99999999-9999-4999-8999-999999999901',
                    schoolId: UUID_SCHOOL_1,
                    revision: '2',
                    updatedAt: '2026-12-01T00:00:00.000Z',
                },
                { op: 'upsert', entity: stu },
            ],
        });
        expect(feed.changes[0]).to.deep.equal({ op: 'ignored', kind: 'leave', rawOp: 'upsert' });
        expect(feed.changes[1]).to.deep.equal({ op: 'ignored', kind: 'attendance_session', rawOp: 'archive' });
        expect(feed.changes[2].op).to.equal('upsert');
    });

    it('migrates legacy groups (migrateV5), handles ensureIndexes without IndexOptionsConflict, and allows cross-origin duplicate group names', async () => {
        const legacyColl = db.collection<UserGroup>('userbind.migrate_v5_groups_case');
        const legacyStudents = db.collection<StudentRecord>('userbind.migrate_v5_students_case');
        const schoolId = new ObjectId();

        // Simulate legacy production collection with unconditional unique index domainId_1_schoolId_1_name_1
        await legacyColl.createIndex({ domainId: 1, schoolId: 1, name: 1 }, { unique: true, name: 'domainId_1_schoolId_1_name_1' });
        await legacyColl.insertOne({
            _id: new ObjectId(),
            domainId,
            schoolId,
            name: '计科2401',
            createdAt: new Date(),
            createdBy: 1,
        });

        // Also verify real production userGroupsColl + dbMod.ensureIndexes() does NOT throw IndexOptionsConflict when legacy index exists
        await userGroupsColl.dropIndexes().catch(() => undefined);
        await userGroupsColl.createIndex({ domainId: 1, schoolId: 1, name: 1 }, { unique: true, name: 'domainId_1_schoolId_1_name_1' });
        await userGroupsColl.insertOne({
            _id: new ObjectId(),
            domainId,
            schoolId,
            name: '老班级',
            createdAt: new Date(),
            createdBy: 1,
        });
        await dbMod.ensureIndexes(true);

        // Run migrateV5 against legacyColl + legacyStudents
        const res = await migrationMod.runMigrateV5(legacyColl, legacyStudents);
        expect(res.backfilledGroups).to.equal(1);
        expect(res.droppedLegacyIndex).to.equal(true);

        const backfilled = await legacyColl.findOne({ domainId, schoolId, name: '计科2401' });
        expect(backfilled?.origin).to.equal('local');

        const indexes = await legacyColl.indexes();
        expect(indexes.some((idx) => idx.name === 'domainId_1_schoolId_1_name_1')).to.equal(false);
        const localIdx = indexes.find((idx) => idx.name === dbMod.LOCAL_GROUP_NAME_INDEX);
        expect(localIdx?.partialFilterExpression).to.deep.equal({ origin: 'local' });
        const extIdx = indexes.find((idx) => idx.name === dbMod.CLASSSIGNIN_GROUP_SOURCE_INDEX);
        expect(extIdx?.partialFilterExpression).to.deep.equal({ origin: 'classsignin' });

        // Also run full migrateV5() on main collections via oncePerSetting idempotently
        expect(await migrationMod.migrateV5()).to.equal(true);
        expect(sysSettings.get(migrationMod.V5_MIGRATION_FLAG)).to.be.a('number');
        await dbMod.ensureIndexes(true);

        // Cross-origin same name ('老班级') succeeds, same-origin duplicate fails with 11000
        await userGroupsColl.insertOne({
            _id: new ObjectId(),
            domainId,
            schoolId,
            name: '老班级',
            createdAt: new Date(),
            createdBy: 1,
            origin: 'classsignin',
            sourceBinding: {
                sourceSystem: 'classsignin',
                sourceInstanceId: UUID_INSTANCE,
                sourceKind: 'group',
                sourceId: UUID_GROUP_1,
                sourceRevision: '1',
            },
        });
        await assert.rejects(
            userGroupsColl.insertOne({
                _id: new ObjectId(),
                domainId,
                schoolId,
                name: '老班级',
                createdAt: new Date(),
                createdBy: 1,
                origin: 'local',
            }),
            /E11000/,
        );

        // Two classsignin cohorts can share the exact same display name if sourceId differs
        await userGroupsColl.insertMany([
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                name: '高等数学 (2026-Fall)',
                createdAt: new Date(),
                createdBy: 1,
                origin: 'classsignin',
                sourceBinding: {
                    sourceSystem: 'classsignin',
                    sourceInstanceId: UUID_INSTANCE,
                    sourceKind: 'cohort',
                    sourceId: UUID_COURSE_1,
                    sourceRevision: '1:1',
                },
            },
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                name: '高等数学 (2026-Fall)',
                createdAt: new Date(),
                createdBy: 1,
                origin: 'classsignin',
                sourceBinding: {
                    sourceSystem: 'classsignin',
                    sourceInstanceId: UUID_INSTANCE,
                    sourceKind: 'cohort',
                    sourceId: UUID_COURSE_2,
                    sourceRevision: '1:1',
                },
            },
        ]);

        // Students sourceBinding unique index uses $exists: true
        const studentIndexes = await legacyStudents.indexes();
        const sbIdx = studentIndexes.find((idx) => idx.name === dbMod.CLASSSIGNIN_STUDENT_SOURCE_INDEX);
        expect(sbIdx?.partialFilterExpression).to.deep.equal({ 'sourceBinding.sourceStudentId': { $exists: true } });
    });

    it('disabled mode makes zero network calls, writes nothing, and isSchoolSynced returns false', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '中国民航大学', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        // Default mode is 'disabled'
        expect(storeMod.getClassSigninConfig().mode).to.equal('disabled');
        expect(await storeMod.isSchoolSynced(domainId, schoolId)).to.equal(false);

        let transportCalled = false;
        const client = new clientMod.ClassSigninClient({
            baseUrl: 'https://signin.example.edu',
            pullToken: 'token_32_bytes_minimum_abcdefghij',
            transport: async () => {
                transportCalled = true;
                throw new Error('Must not call network when disabled');
            },
        });

        const res = await syncMod.runClassSigninSync(domainId, { client });
        expect(res.status).to.equal('disabled');
        expect(transportCalled).to.equal(false);
        expect(await syncStateColl.countDocuments({})).to.equal(0);
        expect(await mirrorsColl.countDocuments({})).to.equal(0);
    });

    it('shadow mode pulls mirrors and writes full shadowReport without touching students, user_groups, or user', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '测试学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'shadow');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        // Shadow mode MUST keep isSchoolSynced === false
        expect(await storeMod.isSchoolSynced(domainId, schoolId)).to.equal(false);

        // Seed existing OJ state (read-only baseline)
        await usersColl.insertOne({ _id: 101, uname: 'u101', studentId: '202401001', realName: '张三' });
        await studentsColl.insertMany([
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202401002',
                realName: '旧名李四',
                groupIds: [],
                boundUserId: null,
                boundAt: null,
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202401003',
                realName: '已绑王五',
                groupIds: [],
                boundUserId: 103,
                boundAt: new Date(),
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202399999',
                realName: '老毕业生',
                groupIds: [],
                boundUserId: 199,
                boundAt: new Date(),
                enrollmentYear: 2023,
                createdAt: new Date(),
                createdBy: 1,
            },
        ]);

        const entities = [
            makeStudentEntity({ id: UUID_STU_1, studentNumber: '202401001', realName: '张三' }),
            makeStudentEntity({ id: UUID_STU_2, studentNumber: '202401002', realName: '李四' }),
            makeStudentEntity({ id: UUID_STU_3, studentNumber: '202401003', realName: '新名王五' }),
            makeGroupEntity({ id: UUID_GROUP_1, name: '集训一组', studentIds: [UUID_STU_1, UUID_STU_2] }),
            makeCourseEntity({ id: UUID_COURSE_1, name: '程序设计', semester: '2026-Fall' }),
            makeRosterEntity({ courseId: UUID_COURSE_1, studentIds: [UUID_STU_1] }),
        ];
        const pageBody = canonical(entities);
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'cursor_1',
                pages: [{ index: 0, sha256: sha256(pageBody), count: entities.length }],
                counts: { student: 3, group: 1, course: 1, roster: 1 },
            },
            pages: { 0: { body: pageBody } },
        });

        const res = await syncMod.runClassSigninSync(domainId, { client });
        expect(res.status).to.equal('completed');
        expect(res.mode).to.equal('shadow');
        expect(res.pullKind).to.equal('snapshot');
        expect(res.shadowReport).to.not.equal(null);

        const report = res.shadowReport!;
        expect(report.willCreateStudents.map((s) => s.studentId)).to.deep.equal(['202401001']);
        expect(report.willAutoBind.map((s) => ({ studentId: s.studentId, uid: s.uid }))).to.deep.equal([
            { studentId: '202401001', uid: 101 },
        ]);
        expect(report.willUpdateProfiles.map((u) => ({ from: u.fromRealName, to: u.toRealName }))).to.deep.equal([
            { from: '旧名李四', to: '李四' },
        ]);
        expect(report.conflicts).to.have.lengthOf(1);
        expect(report.conflicts[0].kind).to.equal('name_mismatch_bound');
        expect(report.unmatchedLegacyCount).to.equal(1);
        expect(report.willUpsertGroups).to.have.lengthOf(2);

        // Verify zero mutations to business collections
        expect(await studentsColl.countDocuments({ domainId })).to.equal(3);
        expect(await studentsColl.findOne({ studentId: '202401001' })).to.equal(null);
        expect((await studentsColl.findOne({ studentId: '202401002' }))?.realName).to.equal('旧名李四');
        expect(await userGroupsColl.countDocuments({ domainId })).to.equal(0);
        expect(await conflictsColl.countDocuments({ domainId })).to.equal(0);
        expect((await usersColl.findOne({ _id: 101 }))?.boundStudentRecordId).to.equal(undefined);

        const state = await storeMod.getSyncState(domainId);
        expect(state?.lastPulledAt).to.be.instanceOf(Date);
        expect(state?.lastFullyAppliedAt).to.equal(null);
        expect(state?.shadowReport?.willCreateStudents).to.have.lengthOf(1);
    });

    it('enabled mode projects students, strict auto-bind, conflicts, disable-without-ban, group/cohort sync, incremental changes, and conflict resolution', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '民航大学', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');
        expect(await storeMod.isSchoolSynced(domainId, schoolId)).to.equal(true);

        // Local OJ users
        await usersColl.insertMany([
            // Exact unique match for STU_1
            { _id: 201, uname: 'other_nick', studentId: '202401001', realName: '张三', priv: 1 },
            // Trap: uname matches STU_2 studentNumber, realName differs or missing -> MUST NOT auto-bind by uname!
            { _id: 202, uname: '202401002', realName: '李四', priv: 1 },
            // Ambiguous: two users both match STU_3
            { _id: 203, uname: 'dup1', studentId: '202401003', realName: '王五', priv: 1 },
            { _id: 204, uname: 'dup2', studentId: '202401003', realName: '王五', priv: 1 },
            // Already bound user for STU_4 (bound to legacy student 999)
            { _id: 205, uname: 'occ', studentId: '202401004', realName: '赵六', priv: 1 },
            // User bound to local record for STU_6 (name mismatch)
            { _id: 206, uname: 'u206', studentId: '202401006', realName: '旧名周七', priv: 1 },
            // Legacy OJ user
            { _id: 299, uname: 'legacy299', studentId: '202200001', realName: '老同学', priv: 1 },
        ]);

        // Pre-existing local student records
        const localGroupId = new ObjectId();
        await userGroupsColl.insertOne({
            _id: localGroupId,
            domainId,
            schoolId,
            name: '本地保留组',
            origin: 'local',
            createdAt: new Date(),
            createdBy: 1,
        });

        await studentsColl.insertMany([
            // STU_5 exists locally unbound with old name -> should overwrite name + attach sourceBinding
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202401005',
                realName: '钱七旧',
                groupIds: [localGroupId],
                boundUserId: null,
                boundAt: null,
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
            // STU_6 exists locally bound with mismatched name -> conflict name_mismatch_bound
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202401006',
                realName: '旧名周七',
                groupIds: [],
                boundUserId: 206,
                boundAt: new Date(),
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
            // Occupies UID 205
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202499998',
                realName: '占坑人',
                groupIds: [],
                boundUserId: 205,
                boundAt: new Date(),
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
            // Legacy student absent from ClassSignin
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202200001',
                realName: '老同学',
                groupIds: [localGroupId],
                boundUserId: 299,
                boundAt: new Date(),
                enrollmentYear: 2022,
                createdAt: new Date(),
                createdBy: 1,
            },
        ]);

        const snapEntities = [
            makeStudentEntity({ id: UUID_STU_1, studentNumber: '202401001', realName: '张三' }),
            makeStudentEntity({ id: UUID_STU_2, studentNumber: '202401002', realName: '李四' }),
            makeStudentEntity({ id: UUID_STU_3, studentNumber: '202401003', realName: '王五' }),
            makeStudentEntity({ id: UUID_STU_4, studentNumber: '202401004', realName: '赵六' }),
            makeStudentEntity({ id: UUID_STU_5, studentNumber: '202401005', realName: '钱七新' }),
            makeStudentEntity({ id: UUID_STU_6, studentNumber: '202401006', realName: '新名周七' }),
            makeGroupEntity({ id: UUID_GROUP_1, name: '本地保留组', studentIds: [UUID_STU_1, UUID_STU_5] }),
            makeCourseEntity({ id: UUID_COURSE_1, name: '操作系统', semester: '2026-Fall' }),
            makeRosterEntity({ courseId: UUID_COURSE_1, studentIds: [UUID_STU_1] }),
        ];
        const pageBody = canonical(snapEntities);

        let changesMode: 'normal' | 'generation_changed' = 'normal';
        let feedStep = 0;

        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: changesMode === 'normal' ? UUID_EPOCH_1 : UUID_EPOCH_2,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'c0',
                pages: [{ index: 0, sha256: sha256(pageBody), count: snapEntities.length }],
                counts: { student: 6, group: 1, course: 1, roster: 1 },
            },
            pages: { 0: { body: pageBody } },
            changes: () => {
                feedStep += 1;
                if (feedStep === 1) {
                    // Rename STU_1, disable STU_1 (must remove from synced groups without banning user 201),
                    // change STU_5 studentNumber without collision, and collide STU_2 studentNumber with STU_1's old/new or STU_5's number
                    return {
                        body: {
                            schemaVersion: 1,
                            sourceInstanceId: UUID_INSTANCE,
                            epoch: UUID_EPOCH_1,
                            previousCursor: 'c0',
                            nextCursor: 'c1',
                            highWatermark: '5',
                            hasMore: false,
                            changes: [
                                {
                                    op: 'upsert',
                                    entity: makeStudentEntity({
                                        id: UUID_STU_1,
                                        revision: '2',
                                        studentNumber: '202401001',
                                        realName: '张三改名',
                                        state: 'disabled',
                                    }),
                                },
                                {
                                    op: 'upsert',
                                    entity: makeStudentEntity({
                                        id: UUID_STU_5,
                                        revision: '2',
                                        studentNumber: '202401055',
                                        realName: '钱七新',
                                    }),
                                },
                                {
                                    op: 'upsert',
                                    entity: makeStudentEntity({
                                        id: UUID_STU_2,
                                        revision: '2',
                                        studentNumber: '202401001', // collides with STU_1!
                                        realName: '李四',
                                    }),
                                },
                                {
                                    op: 'archive',
                                    kind: 'course',
                                    id: UUID_COURSE_1,
                                    schoolId: UUID_SCHOOL_1,
                                    revision: '2',
                                    updatedAt: '2026-12-01T01:00:00.000Z',
                                },
                            ],
                        },
                    };
                }
                return {
                    status: 409,
                    body: { error: { code: 'source_generation_changed', requestId: UUID_SNAP_2, retryable: false } },
                };
            },
        });

        // First sync: full snapshot
        const res1 = await syncMod.runClassSigninSync(domainId, { client });
        expect(res1.status).to.equal('completed');
        expect(res1.pullKind).to.equal('snapshot');
        expect(res1.autoBoundStudents).to.equal(1);
        expect(res1.conflictsCreated).to.equal(3); // STU_3 ambiguous, STU_4 occupied, STU_6 name_mismatch_bound
        expect(res1.appliedGroups).to.equal(2); // 1 group + 1 cohort (course+roster deduplicated)

        // Check STU_1 bidirectional binding + synced groups membership
        const s1 = await studentsColl.findOne({ 'sourceBinding.sourceStudentId': UUID_STU_1 });
        expect(s1?.boundUserId).to.equal(201);
        expect(s1?.groupIds).to.have.lengthOf(2);
        const u201 = await usersColl.findOne({ _id: 201 });
        expect(u201?.boundStudentRecordId?.equals(s1!._id)).to.equal(true);
        expect(u201?.parentUserGroupId).to.have.lengthOf(2);

        // Check STU_2 did NOT auto-bind via uname
        const s2 = await studentsColl.findOne({ 'sourceBinding.sourceStudentId': UUID_STU_2 });
        expect(s2?.boundUserId).to.equal(null);

        // Check STU_5 unbound name overwrite + local group preserved
        const s5 = await studentsColl.findOne({ 'sourceBinding.sourceStudentId': UUID_STU_5 });
        expect(s5?.realName).to.equal('钱七新');
        expect(s5?.groupIds.some((id) => id.equals(localGroupId))).to.equal(true);

        // Check STU_6 bound name mismatch was NOT overwritten
        const s6 = await studentsColl.findOne({ studentId: '202401006' });
        expect(s6?.realName).to.equal('旧名周七');

        // Check cohort deduplication (1 cohort group for COURSE_1, 1 synced group with same name as localGroup)
        const syncedGroups = await userGroupsColl.find({ domainId, origin: 'classsignin' }).toArray();
        expect(syncedGroups).to.have.lengthOf(2);
        const cohortGroup = syncedGroups.find((g) => g.sourceBinding?.sourceKind === 'cohort');
        expect(cohortGroup?.name).to.equal('操作系统 (2026-Fall)');
        expect(cohortGroup?.teacherAttachable).to.equal(true);

        // Check legacy student untouched
        const legacyStudent = await studentsColl.findOne({ studentId: '202200001' });
        expect(legacyStudent?.sourceBinding).to.equal(undefined);
        expect(legacyStudent?.boundUserId).to.equal(299);

        // Second sync: incremental changes
        const res2 = await syncMod.runClassSigninSync(domainId, { client });
        expect(res2.status).to.equal('completed');
        expect(res2.pullKind).to.equal('changes');

        // STU_1 renamed & disabled -> User.realName updated, removed from synced groups, NOT banned (priv still 1!)
        const s1After = await studentsColl.findOne({ 'sourceBinding.sourceStudentId': UUID_STU_1 });
        expect(s1After?.realName).to.equal('张三改名');
        expect(s1After?.sourceBinding?.sourceDisabled).to.equal(true);
        expect(s1After?.groupIds).to.have.lengthOf(0);
        const u201After = await usersColl.findOne({ _id: 201 });
        expect(u201After?.realName).to.equal('张三改名');
        expect(u201After?.priv).to.equal(1);
        expect(u201After?.parentUserGroupId).to.have.lengthOf(0);

        // STU_5 studentNumber changed cleanly without collision (while preserving localGroupId!)
        const s5After = await studentsColl.findOne({ 'sourceBinding.sourceStudentId': UUID_STU_5 });
        expect(s5After?.studentId).to.equal('202401055');
        expect(s5After?.groupIds.some((id) => id.equals(localGroupId))).to.equal(true);

        // STU_2 collision preserved old studentId and created student_id_collision conflict
        const s2After = await studentsColl.findOne({ 'sourceBinding.sourceStudentId': UUID_STU_2 });
        expect(s2After?.studentId).to.equal('202401002');
        const openConflicts = await storeMod.listConflicts(domainId, { status: 'open' });
        expect(openConflicts.docs.some((c) => c.kind === 'student_id_collision' && c.sourceStudentId === UUID_STU_2)).to.equal(true);

        // Cohort archived by feed archive op
        const cohortAfter = await userGroupsColl.findOne({ _id: cohortGroup!._id });
        expect(cohortAfter?.archivedAt).to.be.instanceOf(Date);

        // Resolve conflicts via resolveStudentConflict
        const ambConflict = openConflicts.docs.find((c) => c.kind === 'ambiguous_oj_users')!;
        await syncMod.resolveStudentConflict({
            domainId,
            conflictId: ambConflict._id,
            action: 'bind_uid',
            actorUid: 1,
            targetUid: 203,
        });
        expect((await studentsColl.findOne({ 'sourceBinding.sourceStudentId': UUID_STU_3 }))?.boundUserId).to.equal(203);

        const nameConflict = openConflicts.docs.find((c) => c.kind === 'name_mismatch_bound')!;
        await syncMod.resolveStudentConflict({
            domainId,
            conflictId: nameConflict._id,
            action: 'accept_classsignin',
            actorUid: 1,
        });
        expect((await studentsColl.findOne({ studentId: '202401006' }))?.realName).to.equal('新名周七');
        expect((await usersColl.findOne({ _id: 206 }))?.realName).to.equal('新名周七');

        // Third sync: source_generation_changed auto-recovers via full snapshot!
        changesMode = 'generation_changed';
        const res3 = await syncMod.runClassSigninSync(domainId, { client });
        expect(res3.status).to.equal('completed');
        expect(res3.pullKind).to.equal('snapshot');
    });

    it('snapshot failure on page verification never overwrites existing mirrors or advances cursor', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '安全学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        // Seed previous valid mirror and cursor
        await syncStateColl.insertOne({
            _id: domainId,
            domainId,
            mode: 'enabled',
            sourceInstanceId: UUID_INSTANCE,
            epoch: UUID_EPOCH_1,
            snapshotId: UUID_SNAP_1,
            cursor: 'valid_cursor_0',
            highWatermark: null,
            lastPulledAt: new Date(),
            lastFullyAppliedAt: new Date(),
            lastPushedAt: null,
            consecutiveFailures: 0,
            lastError: null,
            shadowReport: null,
            updatedAt: new Date(),
        });
        await mirrorsColl.insertOne({
            _id: storeMod.mirrorDocId(domainId, UUID_INSTANCE, 'student', UUID_STU_7),
            domainId,
            sourceInstanceId: UUID_INSTANCE,
            epoch: UUID_EPOCH_1,
            kind: 'student',
            sourceId: UUID_STU_7,
            sourceSchoolId: UUID_SCHOOL_1,
            revision: '1',
            updatedAt: '2026-12-01T00:00:00.000Z',
            archived: false,
            payload: makeStudentEntity({ id: UUID_STU_7, studentNumber: '202401007', realName: '守门员' }),
            payloadHash: 'a'.repeat(64),
            pulledAt: new Date(),
            projectionStatus: 'applied',
        });

        const page0 = canonical([makeStudentEntity({ id: UUID_STU_1 })]);
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_2,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'cursor_should_not_advance',
                pages: [
                    { index: 0, sha256: sha256(page0), count: 1 },
                    { index: 1, sha256: 'f'.repeat(64), count: 1 },
                ],
                counts: { student: 2 },
            },
            pages: {
                0: { body: page0 },
                1: { status: 410, body: JSON.stringify({ error: { code: 'snapshot_expired', requestId: UUID_SNAP_2, retryable: true } }) },
            },
        });

        const res = await syncMod.runClassSigninSync(domainId, { forceFullSnapshot: true, client });
        expect(res.status).to.equal('failed');
        expect(res.error?.code).to.equal('snapshot_expired');

        // Existing mirror & cursor MUST remain intact
        expect(await mirrorsColl.countDocuments({ domainId })).to.equal(1);
        expect((await mirrorsColl.findOne({ sourceId: UUID_STU_7 }))?.sourceId).to.equal(UUID_STU_7);
        const state = await storeMod.getSyncState(domainId);
        expect(state?.cursor).to.equal('valid_cursor_0');
        expect(state?.consecutiveFailures).to.equal(1);
    });

    it('skips projection with zero business writes on empty incremental changes', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '增量零写学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        const entities = [
            makeStudentEntity({ id: UUID_STU_1, studentNumber: '202401001', realName: '张三' }),
            makeGroupEntity({ id: UUID_GROUP_1, name: '集训一组', studentIds: [UUID_STU_1] }),
        ];
        const pageBody = canonical(entities);
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'c0',
                pages: [{ index: 0, sha256: sha256(pageBody), count: entities.length }],
                counts: { student: 1, group: 1 },
            },
            pages: { 0: { body: pageBody } },
            changes: () => ({
                body: {
                    schemaVersion: 1,
                    sourceInstanceId: UUID_INSTANCE,
                    epoch: UUID_EPOCH_1,
                    previousCursor: 'c0',
                    nextCursor: 'c0',
                    highWatermark: '1',
                    hasMore: false,
                    changes: [],
                },
            }),
        });

        const res1 = await syncMod.runClassSigninSync(domainId, { client });
        expect(res1.status).to.equal('completed');
        expect(res1.appliedStudents).to.equal(1);
        expect(res1.appliedGroups).to.equal(1);

        // Spy on business collection write methods to verify 0 writes on empty incremental poll
        let writeCount = 0;
        const origStudentUpdateOne = studentsColl.updateOne.bind(studentsColl);
        const origStudentUpdateMany = studentsColl.updateMany.bind(studentsColl);
        const origGroupUpdateOne = userGroupsColl.updateOne.bind(userGroupsColl);
        const origUserUpdateMany = usersColl.updateMany.bind(usersColl);
        const origMirrorUpdateOne = mirrorsColl.updateOne.bind(mirrorsColl);
        studentsColl.updateOne = ((...args: any[]) => {
            writeCount += 1;
            return (origStudentUpdateOne as any)(...args);
        }) as any;
        studentsColl.updateMany = ((...args: any[]) => {
            writeCount += 1;
            return (origStudentUpdateMany as any)(...args);
        }) as any;
        userGroupsColl.updateOne = ((...args: any[]) => {
            writeCount += 1;
            return (origGroupUpdateOne as any)(...args);
        }) as any;
        usersColl.updateMany = ((...args: any[]) => {
            writeCount += 1;
            return (origUserUpdateMany as any)(...args);
        }) as any;
        mirrorsColl.updateOne = ((...args: any[]) => {
            writeCount += 1;
            return (origMirrorUpdateOne as any)(...args);
        }) as any;

        try {
            const res2 = await syncMod.runClassSigninSync(domainId, { client });
            expect(res2.status).to.equal('completed');
            expect(res2.pullKind).to.equal('changes');
            expect(res2.pulledEntities).to.equal(0);
            expect(res2.appliedStudents).to.equal(0);
            expect(res2.appliedGroups).to.equal(0);
            expect(writeCount).to.equal(0);
        } finally {
            studentsColl.updateOne = origStudentUpdateOne;
            studentsColl.updateMany = origStudentUpdateMany;
            userGroupsColl.updateOne = origGroupUpdateOne;
            usersColl.updateMany = origUserUpdateMany;
            mirrorsColl.updateOne = origMirrorUpdateOne;
        }
    });

    it('records suppressedRevision for keep_local, dismiss, and keep_unbound so conflicts do not reopen until upstream revision advances', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '冲突抑制学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        await usersColl.insertMany([
            { _id: 301, uname: 'u301', studentId: '202402001', realName: '本地甲', priv: 1 },
            { _id: 302, uname: 'u302', studentId: '202402002', realName: '本地乙', priv: 1 },
            { _id: 303, uname: 'dup3a', studentId: '202402003', realName: '重名丙', priv: 1 },
            { _id: 304, uname: 'dup3b', studentId: '202402003', realName: '重名丙', priv: 1 },
        ]);
        await studentsColl.insertMany([
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202402001',
                realName: '本地甲',
                groupIds: [],
                boundUserId: 301,
                boundAt: new Date(),
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202402002',
                realName: '本地乙',
                groupIds: [],
                boundUserId: 302,
                boundAt: new Date(),
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
        ]);

        const snapEntities = [
            makeStudentEntity({ id: UUID_STU_1, revision: '1', studentNumber: '202402001', realName: '签到甲' }),
            makeStudentEntity({ id: UUID_STU_2, revision: '1', studentNumber: '202402002', realName: '签到乙' }),
            makeStudentEntity({ id: UUID_STU_3, revision: '1', studentNumber: '202402003', realName: '重名丙' }),
        ];
        const pageBody = canonical(snapEntities);
        let feedStep = 0;
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'c0',
                pages: [{ index: 0, sha256: sha256(pageBody), count: snapEntities.length }],
                counts: { student: 3 },
            },
            pages: { 0: { body: pageBody } },
            changes: () => {
                feedStep += 1;
                if (feedStep === 1) {
                    return {
                        body: {
                            schemaVersion: 1,
                            sourceInstanceId: UUID_INSTANCE,
                            epoch: UUID_EPOCH_1,
                            previousCursor: 'c0',
                            nextCursor: 'c0',
                            highWatermark: '1',
                            hasMore: false,
                            changes: [],
                        },
                    };
                }
                return {
                    body: {
                        schemaVersion: 1,
                        sourceInstanceId: UUID_INSTANCE,
                        epoch: UUID_EPOCH_1,
                        previousCursor: 'c0',
                        nextCursor: 'c1',
                        highWatermark: '2',
                        hasMore: false,
                        changes: [
                            {
                                op: 'upsert',
                                entity: makeStudentEntity({
                                    id: UUID_STU_1,
                                    revision: '2',
                                    studentNumber: '202402001',
                                    realName: '签到甲新版',
                                }),
                            },
                        ],
                    },
                };
            },
        });

        const res1 = await syncMod.runClassSigninSync(domainId, { client });
        expect(res1.conflictsCreated).to.equal(3);

        const open1 = await storeMod.listConflicts(domainId, { status: 'open' });
        expect(open1.total).to.equal(3);
        const cKeepLocal = open1.docs.find((c) => c.sourceStudentId === UUID_STU_1)!;
        const cDismiss = open1.docs.find((c) => c.sourceStudentId === UUID_STU_2)!;
        const cKeepUnbound = open1.docs.find((c) => c.sourceStudentId === UUID_STU_3)!;

        const r1 = await syncMod.resolveStudentConflict({
            domainId,
            conflictId: cKeepLocal._id,
            action: 'keep_local',
            actorUid: 1,
        });
        const r2 = await syncMod.resolveStudentConflict({
            domainId,
            conflictId: cDismiss._id,
            action: 'dismiss',
            actorUid: 1,
        });
        const r3 = await syncMod.resolveStudentConflict({
            domainId,
            conflictId: cKeepUnbound._id,
            action: 'keep_unbound',
            actorUid: 1,
        });
        expect(r1.suppressedRevision).to.equal('1');
        expect(r2.suppressedRevision).to.equal('1');
        expect(r3.suppressedRevision).to.equal('1');

        // Empty incremental sync must not reopen any conflict
        await syncMod.runClassSigninSync(domainId, { client });
        expect((await storeMod.listConflicts(domainId, { status: 'open' })).total).to.equal(0);

        // Even a full snapshot at the same revision must NOT reopen any of the 3 suppressed conflicts
        const resSnap = await syncMod.runClassSigninSync(domainId, { forceFullSnapshot: true, client });
        expect(resSnap.conflictsCreated).to.equal(0);
        expect((await storeMod.listConflicts(domainId, { status: 'open' })).total).to.equal(0);
        // Local name for keep_local stays untouched; keep_unbound stays unbound
        expect((await studentsColl.findOne({ studentId: '202402001' }))?.realName).to.equal('本地甲');
        expect((await studentsColl.findOne({ studentId: '202402003' }))?.boundUserId).to.equal(null);

        // Advancing upstream revision > suppressedRevision re-evaluates and opens a new conflict for STU_1
        const resAdv = await syncMod.runClassSigninSync(domainId, { client });
        expect(resAdv.conflictsCreated).to.equal(1);
        const openAfter = await storeMod.listConflicts(domainId, { status: 'open' });
        expect(openAfter.total).to.equal(1);
        expect(openAfter.docs[0].sourceStudentId).to.equal(UUID_STU_1);
        expect(openAfter.docs[0].sourceRevision).to.equal('2');
    });

    it('reconcileGroupMembership exits early without locking members when incremental group update has no membership diff', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '无锁早退学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        const entities = [
            makeStudentEntity({ id: UUID_STU_1, studentNumber: '202403001', realName: '甲' }),
            makeGroupEntity({ id: UUID_GROUP_1, revision: '1', name: '旧组名', studentIds: [UUID_STU_1] }),
        ];
        const pageBody = canonical(entities);
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'c0',
                pages: [{ index: 0, sha256: sha256(pageBody), count: entities.length }],
                counts: { student: 1, group: 1 },
            },
            pages: { 0: { body: pageBody } },
            changes: () => ({
                body: {
                    schemaVersion: 1,
                    sourceInstanceId: UUID_INSTANCE,
                    epoch: UUID_EPOCH_1,
                    previousCursor: 'c0',
                    nextCursor: 'c1',
                    highWatermark: '2',
                    hasMore: false,
                    changes: [
                        {
                            op: 'upsert',
                            entity: makeGroupEntity({
                                id: UUID_GROUP_1,
                                revision: '2',
                                name: '新组名',
                                studentIds: [UUID_STU_1], // identical membership
                            }),
                        },
                    ],
                },
            }),
        });

        await syncMod.runClassSigninSync(domainId, { client });
        const stu = (await studentsColl.findOne({ studentId: '202403001' }))!;
        expect(stu).to.not.equal(null);

        // Hold student write lock on stu._id: if incremental group rename tries to lock unchanged members, this will deadlock/hang!
        const release = await studentWritesMod.acquireStudentWrites([stu._id]);
        let studentUpdateManyCalls = 0;
        const origUpdateMany = studentsColl.updateMany.bind(studentsColl);
        studentsColl.updateMany = ((...args: any[]) => {
            studentUpdateManyCalls += 1;
            return (origUpdateMany as any)(...args);
        }) as any;

        try {
            const res2 = await Promise.race([
                syncMod.runClassSigninSync(domainId, { client }),
                new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error('reconcileGroupMembership blocked on unchanged member lock')), 1500),
                ),
            ]);
            expect(res2.status).to.equal('completed');
            expect(res2.appliedGroups).to.equal(1);
            expect(studentUpdateManyCalls).to.equal(0);
            expect((await userGroupsColl.findOne({ 'sourceBinding.sourceId': UUID_GROUP_1 }))?.name).to.equal('新组名');
        } finally {
            studentsColl.updateMany = origUpdateMany;
            release();
        }
    });

    it('truncates shadowReport sample arrays at SHADOW_REPORT_SAMPLE_LIMIT while preserving exact counts', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '大规模学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'shadow');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        const totalStudents = syncMod.SHADOW_REPORT_SAMPLE_LIMIT + 15;
        const entities = Array.from({ length: totalStudents }, (_, i) => {
            const hex = String(i + 1).padStart(12, '0');
            return makeStudentEntity({
                id: `44444444-4444-4444-8444-${hex}`,
                studentNumber: `2024${String(i + 1).padStart(5, '0')}`,
                realName: `学生${i + 1}`,
            });
        });
        const pageBody = canonical(entities);
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'c0',
                pages: [{ index: 0, sha256: sha256(pageBody), count: entities.length }],
                counts: { student: totalStudents },
            },
            pages: { 0: { body: pageBody } },
        });

        const res = await syncMod.runClassSigninSync(domainId, { client });
        expect(res.status).to.equal('completed');
        expect(res.shadowReport).to.not.equal(null);
        expect(res.shadowReport!.willCreateStudents).to.have.lengthOf(syncMod.SHADOW_REPORT_SAMPLE_LIMIT);
        expect(res.shadowReport!.counts?.willCreateStudents).to.equal(totalStudents);
        expect(res.shadowReport!.truncated).to.equal(true);
        expect(res.shadowReport!.sampleLimit).to.equal(syncMod.SHADOW_REPORT_SAMPLE_LIMIT);
    });

    it('migrate-domain importDomain sets origin=local on inserted user groups', async () => {
        await dbMod.ensureIndexes(true);
        const oldSchoolId = new ObjectId();
        const oldGroupId = new ObjectId();
        const report = await migrateDomainMod.importDomain(
            'target_domain',
            {
                version: 1,
                sourceDomainId: 'source_domain',
                exportedAt: new Date().toISOString(),
                schools: [
                    {
                        _id: oldSchoolId,
                        domainId: 'source_domain',
                        name: '迁移学院',
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                userGroups: [
                    {
                        _id: oldGroupId,
                        domainId: 'source_domain',
                        schoolId: oldSchoolId,
                        name: '迁移班级',
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                students: [],
                bindTokens: [],
            },
            'error',
        );
        expect(report.groupsInserted).to.equal(1);
        const insertedGroup = await userGroupsColl.findOne({ domainId: 'target_domain', name: '迁移班级' });
        expect(insertedGroup).to.not.equal(null);
        expect(insertedGroup?.origin).to.equal('local');
    });

    it('guards scheduler ticks and timer re-arming with monotonic generation across stop/start', async () => {
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'shadow');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pollIntervalSeconds, 600);

        const listeners: Array<() => void> = [];
        const ctx = {
            on(_event: string, listener: () => void) {
                listeners.push(listener);
            },
        };

        let releaseDistinct!: (domains: string[]) => void;
        let distinctCalls = 0;
        const origDistinct = mappingsColl.distinct.bind(mappingsColl);
        mappingsColl.distinct = ((() => {
            distinctCalls += 1;
            return new Promise<string[]>((resolve) => {
                releaseDistinct = resolve;
            });
        }) as unknown) as typeof mappingsColl.distinct;

        const scheduledCallbacks: Array<{ fn: () => void; cleared: boolean }> = [];
        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        (global as any).setTimeout = ((fn: () => void) => {
            const handle = { fn, cleared: false, unref() {} };
            scheduledCallbacks.push(handle);
            return handle as unknown as ReturnType<typeof setTimeout>;
        }) as unknown as typeof setTimeout;
        (global as any).clearTimeout = ((handle: any) => {
            if (handle && typeof handle === 'object') handle.cleared = true;
        }) as unknown as typeof clearTimeout;

        try {
            schedulerMod.stopClassSigninScheduler();
            schedulerMod.startClassSigninScheduler(ctx);
            expect(listeners).to.have.lengthOf(1);
            const staleKickOff = listeners[0];

            // Fire generation-1 app/started: starts an in-flight tick and arms timer #1.
            staleKickOff();
            expect(distinctCalls).to.equal(1);
            expect(scheduledCallbacks).to.have.lengthOf(1);
            const gen1Timer = scheduledCallbacks[0];

            // Stop and immediately restart (generation advances twice): timer #1 is cleared and timer #2 is armed.
            schedulerMod.stopClassSigninScheduler();
            expect(gen1Timer.cleared).to.equal(true);
            schedulerMod.startClassSigninScheduler();
            expect(scheduledCallbacks).to.have.lengthOf(2);
            const gen3Timer = scheduledCallbacks[1];
            expect(gen3Timer.cleared).to.equal(false);

            // Releasing the stale generation-1 async tick must NOT run sync or arm a duplicate timer.
            releaseDistinct(['system']);
            await new Promise((resolve) => origSetTimeout(resolve, 20));
            expect(scheduledCallbacks).to.have.lengthOf(2);
            expect(gen3Timer.cleared).to.equal(false);

            // Firing a stale generation-1 timer callback or stale app/started listener is a complete no-op.
            gen1Timer.fn();
            staleKickOff();
            await new Promise((resolve) => origSetTimeout(resolve, 20));
            expect(distinctCalls).to.equal(1);
            expect(scheduledCallbacks).to.have.lengthOf(2);
        } finally {
            schedulerMod.stopClassSigninScheduler();
            mappingsColl.distinct = origDistinct;
            global.setTimeout = origSetTimeout;
            global.clearTimeout = origClearTimeout;
        }
    });

    it('rejects incompatible resolveStudentConflict actions and calls UserModel._deleteUserCache during sync profile/group writes (T01-B-04 / T07B-08 / T01A-06)', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '冲突校验学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        await usersColl.insertMany([
            { _id: 601, uname: 'bound_601', mail: 'b601@test.local', studentId: '202409001', realName: '本地绑定名' },
            { _id: 602, uname: 'free_602', mail: 'f602@test.local' },
            { _id: 603, uname: 'auto_603', mail: 'a603@test.local', studentId: '202409004', realName: '自动生' },
        ]);
        const boundRec: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId,
            studentId: '202409001',
            realName: '本地绑定名',
            groupIds: [],
            boundUserId: 601,
            boundAt: new Date(),
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        const collidingRec: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId,
            studentId: '202409002',
            realName: '旧号占位',
            groupIds: [],
            boundUserId: null,
            boundAt: null,
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
            sourceBinding: {
                sourceSystem: 'classsignin',
                sourceInstanceId: UUID_INSTANCE,
                sourceStudentId: UUID_STU_5,
                sourceSchoolId: UUID_SCHOOL_1,
                sourceRevision: '1',
                sourceDisabled: false,
                sourceArchived: false,
                syncedAt: new Date(),
            },
        };
        await studentsColl.insertMany([boundRec, collidingRec]);

        const conflictNameMismatch: ClassSigninConflict = {
            _id: new ObjectId(),
            domainId,
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            sourceStudentId: UUID_STU_1,
            sourceStudentNumber: '202409001',
            sourceRealName: '签到新名',
            sourceRevision: '1',
            kind: 'name_mismatch_bound',
            reason: '姓名不一致',
            status: 'open',
            existingStudentRecordId: boundRec._id,
            existingStudentId: '202409001',
            existingRealName: '本地绑定名',
            existingBoundUserId: 601,
            candidateUserIds: [],
            resolvedAction: null,
            resolvedBy: null,
            resolvedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        const conflictInvalidFields: ClassSigninConflict = {
            ...conflictNameMismatch,
            _id: new ObjectId(),
            sourceStudentId: UUID_STU_2,
            sourceStudentNumber: 'invalid student!',
            sourceRealName: '',
            kind: 'invalid_student_fields',
            reason: '非法学号姓名',
            existingStudentRecordId: null,
            existingStudentId: null,
            existingRealName: null,
            existingBoundUserId: null,
        };
        const conflictCollision: ClassSigninConflict = {
            ...conflictNameMismatch,
            _id: new ObjectId(),
            sourceStudentId: UUID_STU_3,
            sourceStudentNumber: '202409002',
            sourceRealName: '新冲突生',
            kind: 'student_id_collision',
            reason: '学号冲突',
            existingStudentRecordId: collidingRec._id,
            existingStudentId: '202409002',
            existingRealName: '旧号占位',
            existingBoundUserId: null,
        };
        await conflictsColl.insertMany([conflictNameMismatch, conflictInvalidFields, conflictCollision]);

        const expectValidationReject = async (run: Promise<unknown>) => {
            let err: any = null;
            try {
                await run;
            } catch (e) {
                err = e;
            }
            expect(err?.name).to.equal('ValidationError');
        };

        // keep_unbound must fail on name_mismatch_bound and leave User/StudentRecord parity intact
        await expectValidationReject(
            syncMod.resolveStudentConflict({ domainId, conflictId: conflictNameMismatch._id, action: 'keep_unbound', actorUid: 1 }),
        );
        expect((await studentsColl.findOne({ _id: boundRec._id }))?.realName).to.equal('本地绑定名');
        expect((await usersColl.findOne({ _id: 601 }))?.realName).to.equal('本地绑定名');

        // keep_unbound / bind_uid / accept_classsignin must fail on invalid_student_fields
        await expectValidationReject(
            syncMod.resolveStudentConflict({ domainId, conflictId: conflictInvalidFields._id, action: 'keep_unbound', actorUid: 1 }),
        );
        await expectValidationReject(
            syncMod.resolveStudentConflict({
                domainId,
                conflictId: conflictInvalidFields._id,
                action: 'bind_uid',
                targetUid: 602,
                actorUid: 1,
            }),
        );
        await expectValidationReject(
            syncMod.resolveStudentConflict({ domainId, conflictId: conflictInvalidFields._id, action: 'accept_classsignin', actorUid: 1 }),
        );

        // keep_unbound / bind_uid / accept_classsignin(different sourceStudentId) must fail on student_id_collision
        await expectValidationReject(
            syncMod.resolveStudentConflict({ domainId, conflictId: conflictCollision._id, action: 'keep_unbound', actorUid: 1 }),
        );
        await expectValidationReject(
            syncMod.resolveStudentConflict({
                domainId,
                conflictId: conflictCollision._id,
                action: 'bind_uid',
                targetUid: 602,
                actorUid: 1,
            }),
        );
        await expectValidationReject(
            syncMod.resolveStudentConflict({ domainId, conflictId: conflictCollision._id, action: 'accept_classsignin', actorUid: 1 }),
        );

        // Sync auto-bind + group reconcile must call UserModel._deleteUserCache for uid 603
        deletedUserCaches.length = 0;
        const snapEntities = [
            makeStudentEntity({ id: UUID_STU_4, revision: '1', studentNumber: '202409004', realName: '自动生' }),
            makeGroupEntity({ id: UUID_GROUP_1, name: '同步缓存组', studentIds: [UUID_STU_4] }),
        ];
        const snapBody = canonical(snapEntities);
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'c0',
                pages: [{ index: 0, sha256: sha256(snapBody), count: snapEntities.length }],
                counts: { student: 1, group: 1 },
            },
            pages: { 0: { body: snapBody } },
        });
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');
        const syncRes = await syncMod.runClassSigninSync(domainId, { forceFullSnapshot: true, client });
        expect(syncRes.status).to.equal('completed');
        expect(syncRes.autoBoundStudents).to.equal(1);
        expect(deletedUserCaches.some((entry: any) => entry?._id === 603)).to.equal(true);
    });

    it('CR3-O4-03: serializes concurrent resolveStudentConflict and closeOpenConflictsForStudent calls and fails closed on CAS miss without split-brain writes', async () => {
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '冲突学校', createdAt: new Date(), createdBy: 1 });

        const insertOpenConflict = async (
            sourceStudentId: string,
            overrides: Partial<ClassSigninConflict> = {},
        ): Promise<{ conflict: ClassSigninConflict; mirrorId: string }> => {
            const now = new Date();
            const mirrorId = storeMod.mirrorDocId(domainId, UUID_INSTANCE, 'student', sourceStudentId);
            await mirrorsColl.insertOne({
                _id: mirrorId,
                domainId,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                kind: 'student',
                sourceId: sourceStudentId,
                sourceSchoolId: UUID_SCHOOL_1,
                revision: '1',
                updatedAt: now.toISOString(),
                archived: false,
                payload: {},
                payloadHash: '0'.repeat(64),
                pulledAt: now,
                projectionStatus: 'conflict',
                projectionError: 'conflict',
                projectedAt: now,
                suppressedRevision: null,
                suppressedAction: null,
            });
            const conflict: ClassSigninConflict = {
                _id: new ObjectId(),
                domainId,
                sourceInstanceId: UUID_INSTANCE,
                sourceSchoolId: UUID_SCHOOL_1,
                localSchoolId: schoolId,
                sourceStudentId,
                sourceStudentNumber: '202409101',
                sourceRealName: '冲突生甲',
                sourceRevision: '1',
                kind: 'ambiguous_oj_users',
                reason: '多账号冲突',
                status: 'open',
                existingStudentRecordId: null,
                existingStudentId: null,
                existingRealName: null,
                existingBoundUserId: null,
                candidateUserIds: [701, 702],
                resolvedAction: null,
                resolvedBy: null,
                resolvedAt: null,
                createdAt: now,
                updatedAt: now,
                ...overrides,
            };
            await conflictsColl.insertOne(conflict);
            return { conflict, mirrorId };
        };

        // 1. Concurrent dismiss vs bind_uid must serialize and fail closed for loser without mutating students/users/mirrors
        await usersColl.insertOne({ _id: 702, uname: 'u702' });
        const case1 = await insertOpenConflict(UUID_STU_1);
        const [rBind1, rDismiss1] = await Promise.allSettled([
            syncMod.resolveStudentConflict({ domainId, conflictId: case1.conflict._id, action: 'bind_uid', targetUid: 702, actorUid: 1 }),
            syncMod.resolveStudentConflict({ domainId, conflictId: case1.conflict._id, action: 'dismiss', actorUid: 1 }),
        ]);
        const fulfilled1 = [rBind1, rDismiss1].filter((r) => r.status === 'fulfilled');
        const rejected1 = [rBind1, rDismiss1].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(fulfilled1).to.have.lengthOf(1);
        expect(rejected1).to.have.lengthOf(1);
        expect((rejected1[0].reason as Error)?.name).to.equal('ValidationError');
        if (rDismiss1.status === 'fulfilled') {
            expect(await studentsColl.findOne({ domainId, schoolId, studentId: '202409101' })).to.equal(null);
            expect((await usersColl.findOne({ _id: 702 }))?.studentId).to.equal(undefined);
            expect((await mirrorsColl.findOne({ _id: case1.mirrorId }))?.suppressedAction).to.equal('dismiss');
        }

        // 2. Concurrent keep_local vs accept_classsignin must not leave split-brain realName/suppressedAction
        const rec2: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId,
            studentId: '202409102',
            realName: '本地原名',
            groupIds: [],
            boundUserId: 703,
            boundAt: new Date(),
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        await studentsColl.insertOne(rec2);
        await usersColl.insertOne({ _id: 703, uname: 'u703', studentId: '202409102', realName: '本地原名', boundStudentRecordId: rec2._id });
        const case2 = await insertOpenConflict(UUID_STU_2, {
            sourceStudentNumber: '202409102',
            sourceRealName: '远端新名',
            kind: 'name_mismatch_bound',
            existingStudentRecordId: rec2._id,
            existingStudentId: '202409102',
            existingRealName: '本地原名',
            existingBoundUserId: 703,
            candidateUserIds: [],
        });
        const [rAccept2, rKeepLocal2] = await Promise.allSettled([
            syncMod.resolveStudentConflict({ domainId, conflictId: case2.conflict._id, action: 'accept_classsignin', actorUid: 1 }),
            syncMod.resolveStudentConflict({ domainId, conflictId: case2.conflict._id, action: 'keep_local', actorUid: 1 }),
        ]);
        expect([rAccept2, rKeepLocal2].filter((r) => r.status === 'fulfilled')).to.have.lengthOf(1);
        expect([rAccept2, rKeepLocal2].filter((r) => r.status === 'rejected')).to.have.lengthOf(1);
        if (rKeepLocal2.status === 'fulfilled') {
            expect((await studentsColl.findOne({ _id: rec2._id }))?.realName).to.equal('本地原名');
            expect((await usersColl.findOne({ _id: 703 }))?.realName).to.equal('本地原名');
            expect((await mirrorsColl.findOne({ _id: case2.mirrorId }))?.suppressedAction).to.equal('keep_local');
        }

        // 3. Concurrent closeOpenConflictsForStudent vs resolveStudentConflict(keep_unbound) shares conflict gate
        const case3 = await insertOpenConflict(UUID_STU_3, {
            sourceStudentNumber: '202409103',
            sourceRealName: '自动关闭生',
        });
        const [rClose3, rKeepUnbound3] = await Promise.allSettled([
            storeMod.closeOpenConflictsForStudent(domainId, UUID_INSTANCE, UUID_STU_3),
            syncMod.resolveStudentConflict({ domainId, conflictId: case3.conflict._id, action: 'keep_unbound', actorUid: 1 }),
        ]);
        expect(rClose3.status).to.equal('fulfilled');
        if (rKeepUnbound3.status === 'rejected') {
            expect((rKeepUnbound3.reason as Error)?.name).to.equal('ValidationError');
            expect(await studentsColl.findOne({ domainId, schoolId, studentId: '202409103' })).to.equal(null);
            expect((await mirrorsColl.findOne({ _id: case3.mirrorId }))?.suppressedAction).to.equal(null);
        }

        // 4. Simulated CAS-miss on keep_unbound, bind_uid, and accept_classsignin throws ValidationError and reverts pre-CAS writes
        const origFindOneAndUpdate = conflictsColl.findOneAndUpdate.bind(conflictsColl);
        const simulateCasMiss = async (fn: () => Promise<unknown>) => {
            let injected = false;
            (conflictsColl as any).findOneAndUpdate = async (filter: Record<string, unknown>, update: Record<string, unknown>, opts: any) => {
                if (!injected && filter?.status === 'open') {
                    injected = true;
                    await conflictsColl.updateOne(
                        { _id: filter._id },
                        { $set: { status: 'dismissed', resolvedAction: 'dismiss', updatedAt: new Date() } },
                    );
                    return null;
                }
                return origFindOneAndUpdate(filter, update, opts);
            };
            let thrown: unknown = null;
            try {
                await fn();
            } catch (err) {
                thrown = err;
            } finally {
                (conflictsColl as any).findOneAndUpdate = origFindOneAndUpdate;
            }
            expect(injected).to.equal(true);
            expect((thrown as Error)?.name).to.equal('ValidationError');
        };

        const casUnbound = await insertOpenConflict(UUID_STU_5, { sourceStudentNumber: '202409105', sourceRealName: '回滚未绑' });
        await simulateCasMiss(() =>
            syncMod.resolveStudentConflict({ domainId, conflictId: casUnbound.conflict._id, action: 'keep_unbound', actorUid: 1 }),
        );
        expect(await studentsColl.findOne({ domainId, schoolId, studentId: '202409105' })).to.equal(null);
        expect((await mirrorsColl.findOne({ _id: casUnbound.mirrorId }))?.suppressedAction).to.equal(null);

        await usersColl.insertOne({ _id: 704, uname: 'u704' });
        const casBind = await insertOpenConflict(UUID_STU_6, { sourceStudentNumber: '202409106', sourceRealName: '回滚绑号' });
        await simulateCasMiss(() =>
            syncMod.resolveStudentConflict({ domainId, conflictId: casBind.conflict._id, action: 'bind_uid', targetUid: 704, actorUid: 1 }),
        );
        expect(await studentsColl.findOne({ domainId, schoolId, studentId: '202409106' })).to.equal(null);
        expect((await usersColl.findOne({ _id: 704 }))?.studentId).to.equal(undefined);
        expect((await usersColl.findOne({ _id: 704 }))?.boundStudentRecordId).to.equal(undefined);
        expect((await mirrorsColl.findOne({ _id: casBind.mirrorId }))?.projectionStatus).to.equal('conflict');

        const recCasAccept: StudentRecord = {
            _id: new ObjectId(),
            domainId,
            schoolId,
            studentId: '202409107',
            realName: '原本地名',
            groupIds: [],
            boundUserId: 705,
            boundAt: new Date(),
            enrollmentYear: 2024,
            createdAt: new Date(),
            createdBy: 1,
        };
        await studentsColl.insertOne(recCasAccept);
        await usersColl.insertOne({ _id: 705, uname: 'u705', studentId: '202409107', realName: '原本地名', boundStudentRecordId: recCasAccept._id });
        const casAccept = await insertOpenConflict(UUID_STU_7, {
            sourceStudentNumber: '202409107',
            sourceRealName: '回滚覆盖名',
            kind: 'name_mismatch_bound',
            existingStudentRecordId: recCasAccept._id,
            existingStudentId: '202409107',
            existingRealName: '原本地名',
            existingBoundUserId: 705,
            candidateUserIds: [],
        });
        await simulateCasMiss(() =>
            syncMod.resolveStudentConflict({ domainId, conflictId: casAccept.conflict._id, action: 'accept_classsignin', actorUid: 1 }),
        );
        expect((await studentsColl.findOne({ _id: recCasAccept._id }))?.realName).to.equal('原本地名');
        expect((await usersColl.findOne({ _id: 705 }))?.realName).to.equal('原本地名');
        expect((await mirrorsColl.findOne({ _id: casAccept.mirrorId }))?.projectionStatus).to.equal('conflict');
    });
});
