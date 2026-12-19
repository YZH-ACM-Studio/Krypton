import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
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
const UUID_SCHOOL_1 = '33333333-3333-4333-8333-333333333333';
const UUID_SCHOOL_2 = '33333333-3333-4333-8333-333333333334';
const UUID_SNAP_1 = '88888888-8888-4888-8888-888888888801';
const domainId = 'system';

function makeStudentEntity(overrides: { id: string; studentNumber: string; realName: string; schoolId?: string; revision?: string }) {
    return {
        kind: 'student',
        id: overrides.id,
        schoolId: overrides.schoolId ?? UUID_SCHOOL_1,
        revision: overrides.revision ?? '1',
        updatedAt: '2026-12-01T00:00:00.000Z',
        externalUserId: null,
        studentNumber: overrides.studentNumber,
        realName: overrides.realName,
        departmentName: '计算机学院',
        className: '计科2501',
        grade: '2025',
        state: 'active',
    };
}

describe('PERF-184 ClassSignin auto-bind batching, user partial index, and shadow empty-tick skip', () => {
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
    let clientMod: typeof import('../src/classsignin/client');
    let storeMod: typeof import('../src/classsignin/store');
    let syncMod: typeof import('../src/classsignin/sync-engine');

    const sysSettings = new Map<string, unknown>();
    let previousHydro: unknown;
    const loadedModPaths: string[] = [];

    before(async () => {
        server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        mongoClient = await MongoClient.connect(server.getUri());
        db = mongoClient.db('b9_classsignin_sync_perf_test');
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
            UserModel: { coll: usersColl },
            oncePerSetting: async (flag: string, fn: () => Promise<void>) => {
                if (sysSettings.get(flag)) return false;
                await fn();
                sysSettings.set(flag, Date.now());
                return true;
            },
        };

        const modPaths = [
            '../src/db',
            '../src/student-writes',
            '../src/classsignin/protocol',
            '../src/classsignin/client',
            '../src/classsignin/store',
            '../src/classsignin/sync-engine',
        ].map((p) => require.resolve(p));

        const Module = require('node:module');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            for (const p of modPaths) {
                delete require.cache[p];
                loadedModPaths.push(p);
            }
            dbMod = require('../src/db');
            clientMod = require('../src/classsignin/client');
            storeMod = require('../src/classsignin/store');
            syncMod = require('../src/classsignin/sync-engine');
        } finally {
            Module._load = originalLoad;
        }

        schoolsColl = dbMod.schoolsColl;
        userGroupsColl = dbMod.userGroupsColl;
        studentsColl = dbMod.studentsColl;
        mappingsColl = dbMod.classSigninSchoolMappingsColl;
        syncStateColl = dbMod.classSigninSyncStateColl;
        mirrorsColl = dbMod.classSigninMirrorsColl;
        conflictsColl = dbMod.classSigninConflictsColl;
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
        await dbMod.ensureIndexes(true);
    });

    after(async () => {
        for (const p of loadedModPaths) delete require.cache[p];
        if (previousHydro === undefined) delete (global as any).Hydro;
        else (global as any).Hydro = previousHydro;
        await mongoClient?.close();
        await server?.stop();
    });

    function makeMockClient(opts: {
        snapshotManifest?: Record<string, unknown>;
        pages?: Record<number, { status?: number; body: string }>;
        changes?: (cursor: string) => { status?: number; body: Record<string, unknown> };
    }) {
        return new clientMod.ClassSigninClient({
            baseUrl: 'https://signin.example.edu',
            pullToken: 'pull_secret_token_32_bytes_minimum_xx',
            transport: async (req) => {
                const url = new URL(req.url);
                if (url.pathname === '/api/integration/v1/snapshot') {
                    return { status: 200, body: JSON.stringify(opts.snapshotManifest) };
                }
                const pageMatch = /\/pages\/(\d+)$/.exec(url.pathname);
                if (pageMatch) {
                    const idx = Number(pageMatch[1]);
                    const p = opts.pages?.[idx];
                    if (!p) return { status: 404, body: JSON.stringify({ error: 'page_not_found' }) };
                    return { status: p.status ?? 200, body: p.body };
                }
                if (url.pathname === '/api/integration/v1/changes') {
                    const cursor = url.searchParams.get('cursor') || '';
                    const res = opts.changes?.(cursor) ?? {
                        status: 200,
                        body: {
                            schemaVersion: 1,
                            sourceInstanceId: UUID_INSTANCE,
                            epoch: UUID_EPOCH_1,
                            previousCursor: cursor,
                            nextCursor: cursor,
                            highWatermark: '1',
                            hasMore: false,
                            changes: [],
                        },
                    };
                    return { status: res.status ?? 200, body: JSON.stringify(res.body) };
                }
                return { status: 404, body: JSON.stringify({ error: 'not_found' }) };
            },
        });
    }

    it('declares { studentId: 1, realName: 1 } partial index in hydrooj user model and satisfies IXSCAN for $in batch queries', async () => {
        const fs = require('node:fs');
        const path = require('node:path');
        const userModelSrc = fs.readFileSync(path.resolve(__dirname, '../../hydrooj/src/model/user.ts'), 'utf8');
        assert.match(userModelSrc, /key:\s*\{\s*studentId:\s*1,\s*realName:\s*1\s*\}/);
        assert.match(
            userModelSrc,
            /partialFilterExpression:\s*\{\s*studentId:\s*\{\s*\$type:\s*'string'\s*\},\s*realName:\s*\{\s*\$type:\s*'string'\s*\}\s*\}/,
        );

        await usersColl.createIndex(
            { studentId: 1, realName: 1 },
            {
                name: 'studentIdentityLookup',
                partialFilterExpression: { studentId: { $type: 'string' }, realName: { $type: 'string' } },
            },
        );

        const bulkUsers = Array.from({ length: 1500 }, (_, i) => ({
            _id: 1000 + i,
            uname: `u${i}`,
            ...(i % 3 === 0 ? { studentId: `2025${String(i).padStart(5, '0')}`, realName: `学生${i}` } : {}),
        }));
        await usersColl.insertMany(bulkUsers);

        const explain = (await usersColl
            .find(
                {
                    studentId: { $in: ['202500000', '202500003', '202500006'], $type: 'string' },
                    realName: { $type: 'string' },
                },
                { projection: { _id: 1, studentId: 1, realName: 1 } },
            )
            .explain('executionStats')) as any;

        const planJson = JSON.stringify(explain.queryPlanner.winningPlan);
        assert.equal(planJson.includes('IXSCAN'), true, `expected IXSCAN winning plan, got: ${planJson}`);
        assert.equal(planJson.includes('studentIdentityLookup'), true, `expected studentIdentityLookup index, got: ${planJson}`);
        assert.equal(explain.executionStats.totalDocsExamined, 3);
    });

    it('batches user candidate queries in buildShadowReport and skips rebuild on empty shadow pull ticks', async () => {
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '批量测试学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'shadow');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        await usersColl.createIndex(
            { studentId: 1, realName: 1 },
            {
                name: 'studentIdentityLookup',
                partialFilterExpression: { studentId: { $type: 'string' }, realName: { $type: 'string' } },
            },
        );

        // Seed 1,100 students (> 2 batches of 500) + matching, ambiguous, and occupied OJ users
        const studentCount = 1100;
        const entities = Array.from({ length: studentCount }, (_, i) => {
            const hex = String(i + 1).padStart(12, '0');
            return makeStudentEntity({
                id: `44444444-4444-4444-8444-${hex}`,
                studentNumber: `2025${String(i + 1).padStart(5, '0')}`,
                realName: `学生${i + 1}`,
            });
        });
        const occupiedStudentRecId = new ObjectId();
        await studentsColl.insertOne({
            _id: occupiedStudentRecId,
            domainId,
            schoolId,
            studentId: '202099999',
            realName: '历史占座生',
            groupIds: [],
            boundUserId: 5003,
            boundAt: new Date(),
            enrollmentYear: 2020,
            createdAt: new Date(),
            createdBy: 1,
        });

        await usersColl.insertMany([
            // Unique match for student #1
            { _id: 5001, uname: 's1', studentId: '202500001', realName: '学生1' },
            // Ambiguous match for student #2
            { _id: 5002, uname: 's2a', studentId: '202500002', realName: '学生2' },
            { _id: 5004, uname: 's2b', studentId: '202500002', realName: '学生2' },
            // Occupied user match for student #3
            { _id: 5003, uname: 's3', studentId: '202500003', realName: '学生3', boundStudentRecordId: occupiedStudentRecId },
            // Unique match for student #1050 (3rd batch)
            { _id: 6050, uname: 's1050', studentId: '202501050', realName: '学生1050' },
        ]);

        const pageBody = canonical(entities);
        let changesCallCount = 0;
        let emitChangeOnNextCall = false;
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
                counts: { student: studentCount },
            },
            pages: { 0: { body: pageBody } },
            changes: (cursor) => {
                changesCallCount += 1;
                if (emitChangeOnNextCall) {
                    emitChangeOnNextCall = false;
                    return {
                        body: {
                            schemaVersion: 1,
                            sourceInstanceId: UUID_INSTANCE,
                            epoch: UUID_EPOCH_1,
                            previousCursor: cursor,
                            nextCursor: 'c1',
                            highWatermark: '2',
                            hasMore: false,
                            changes: [
                                {
                                    op: 'upsert',
                                    entity: makeStudentEntity({
                                        id: '44444444-4444-4444-8444-000000000001',
                                        studentNumber: '202500001',
                                        realName: '学生1改名',
                                        revision: '2',
                                    }),
                                },
                            ],
                        },
                    };
                }
                return {
                    body: {
                        schemaVersion: 1,
                        sourceInstanceId: UUID_INSTANCE,
                        epoch: UUID_EPOCH_1,
                        previousCursor: cursor,
                        nextCursor: cursor,
                        highWatermark: '1',
                        hasMore: false,
                        changes: [],
                    },
                };
            },
        });

        const userFindFilters: any[] = [];
        const origUserFind = usersColl.find.bind(usersColl);
        usersColl.find = ((filter: any, options?: any) => {
            userFindFilters.push(filter);
            return origUserFind(filter, options);
        }) as any;

        const mirrorFindFilters: any[] = [];
        const origMirrorFind = mirrorsColl.find.bind(mirrorsColl);
        mirrorsColl.find = ((filter: any, options?: any) => {
            mirrorFindFilters.push(filter);
            return origMirrorFind(filter, options);
        }) as any;

        try {
            // 1) Initial shadow snapshot run: 1,100 students -> ceil(1100 / 500) = 3 batched $in queries
            const res1 = await syncMod.runClassSigninSync(domainId, { client });
            assert.equal(res1.status, 'completed');
            assert.equal(res1.pullKind, 'snapshot');
            assert.ok(res1.shadowReport);
            assert.equal(userFindFilters.length, 3, `expected 3 batched user queries, got ${userFindFilters.length}`);
            for (const f of userFindFilters) {
                assert.ok(Array.isArray(f.studentId?.$in), 'batch query must use studentId: { $in: [...] }');
                assert.equal(f.studentId?.$type, 'string');
                assert.deepEqual(f.realName, { $type: 'string' });
            }
            assert.equal(res1.shadowReport!.counts?.willCreateStudents, studentCount);
            assert.equal(res1.shadowReport!.counts?.willAutoBind, 2);
            assert.equal(res1.shadowReport!.counts?.conflicts, 2);
            assert.equal(res1.shadowReport!.truncated, true);
            assert.equal(res1.shadowReport!.sampleLimit, syncMod.SHADOW_REPORT_SAMPLE_LIMIT);
            assert.deepEqual(
                res1.shadowReport!.willAutoBind.map((x) => ({ studentId: x.studentId, uid: x.uid })),
                [
                    { studentId: '202500001', uid: 5001 },
                    { studentId: '202501050', uid: 6050 },
                ],
            );

            // 2) Empty incremental pull tick: MUST skip buildShadowReport (zero user/mirror scans)
            userFindFilters.length = 0;
            mirrorFindFilters.length = 0;
            const res2 = await syncMod.runClassSigninSync(domainId, { client });
            assert.equal(res2.status, 'completed');
            assert.equal(res2.pullKind, 'changes');
            assert.equal(res2.pulledEntities, 0);
            assert.equal(changesCallCount, 1);
            assert.equal(userFindFilters.length, 0, 'empty shadow poll must not query user collection');
            assert.equal(mirrorFindFilters.length, 0, 'empty shadow poll must skip buildShadowReport');
            assert.equal(
                res2.shadowReport!.generatedAt.getTime(),
                res1.shadowReport!.generatedAt.getTime(),
                'empty shadow poll should reuse cached shadowReport',
            );
            assert.deepEqual(res2.shadowReport!.counts, res1.shadowReport!.counts);

            // 3) Manual forceShadowReport rebuilds accurately even with 0 pulled changes
            userFindFilters.length = 0;
            mirrorFindFilters.length = 0;
            const resForced = await syncMod.runClassSigninSync(domainId, { client, forceShadowReport: true });
            assert.equal(resForced.status, 'completed');
            assert.equal(resForced.pulledEntities, 0);
            assert.equal(userFindFilters.length, 3);
            assert.equal(mirrorFindFilters.filter((f) => f && 'sourceSchoolId' in f).length, 1);

            // 4) Non-empty incremental change triggers shadowReport rebuild with updated result
            emitChangeOnNextCall = true;
            userFindFilters.length = 0;
            mirrorFindFilters.length = 0;
            const res3 = await syncMod.runClassSigninSync(domainId, { client });
            assert.equal(res3.status, 'completed');
            assert.equal(res3.pulledEntities, 1);
            assert.equal(userFindFilters.length, 3);
            assert.equal(mirrorFindFilters.filter((f) => f && 'sourceSchoolId' in f).length, 1);
            // Student #1 changed realName so uid 5001 no longer auto-binds; only uid 6050 auto-binds
            assert.equal(res3.shadowReport!.counts?.willAutoBind, 1);
        } finally {
            usersColl.find = origUserFind;
            mirrorsColl.find = origMirrorFind;
        }
    });

    it('batches user candidate queries in applyMirrorsToDatabase during enabled full snapshot', async () => {
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '启用批量学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        const studentCount = 600;
        const entities = Array.from({ length: studentCount }, (_, i) => {
            const hex = String(i + 1).padStart(12, '0');
            return makeStudentEntity({
                id: `55555555-5555-4555-8555-${hex}`,
                studentNumber: `2026${String(i + 1).padStart(5, '0')}`,
                realName: `新生${i + 1}`,
            });
        });

        await usersColl.insertMany([
            { _id: 7001, uname: 'n1', studentId: '202600001', realName: '新生1' },
            { _id: 7550, uname: 'n550', studentId: '202600550', realName: '新生550' },
            { _id: 7002, uname: 'dup1', studentId: '202600002', realName: '新生2' },
            { _id: 7003, uname: 'dup2', studentId: '202600002', realName: '新生2' },
        ]);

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
                counts: { student: studentCount },
            },
            pages: { 0: { body: pageBody } },
        });

        const userFindFilters: any[] = [];
        const origUserFind = usersColl.find.bind(usersColl);
        usersColl.find = ((filter: any, options?: any) => {
            userFindFilters.push(filter);
            return origUserFind(filter, options);
        }) as any;

        try {
            const res = await syncMod.runClassSigninSync(domainId, { client });
            assert.equal(res.status, 'completed');
            assert.equal(res.appliedStudents, studentCount);
            assert.equal(res.autoBoundStudents, 2);
            assert.equal(res.conflictsCreated, 1);
            // 600 students -> ceil(600 / 500) = 2 batched $in queries (not 600!)
            assert.equal(userFindFilters.length, 2, `expected 2 batched user queries, got ${userFindFilters.length}`);

            const bound1 = await studentsColl.findOne({ domainId, studentId: '202600001' });
            const bound550 = await studentsColl.findOne({ domainId, studentId: '202600550' });
            assert.equal(bound1?.boundUserId, 7001);
            assert.equal(bound550?.boundUserId, 7550);
        } finally {
            usersColl.find = origUserFind;
        }
    });

    it('invalidates cached shadowReport on store mapping mutations and detects equal-count mapping swaps via mappingSignature', async () => {
        const schoolA = new ObjectId();
        const schoolB = new ObjectId();
        await schoolsColl.insertMany([
            { _id: schoolA, domainId, name: '学院A', createdAt: new Date(), createdBy: 1 },
            { _id: schoolB, domainId, name: '学院B', createdAt: new Date(), createdBy: 1 },
        ]);
        const mappingA = await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolA,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'shadow');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');

        const entities = [
            makeStudentEntity({
                id: '44444444-4444-4444-8444-000000000101',
                schoolId: UUID_SCHOOL_1,
                studentNumber: '202510001',
                realName: '甲生',
            }),
            makeStudentEntity({
                id: '44444444-4444-4444-8444-000000000201',
                schoolId: UUID_SCHOOL_2,
                studentNumber: '202520001',
                realName: '乙生1',
            }),
            makeStudentEntity({
                id: '44444444-4444-4444-8444-000000000202',
                schoolId: UUID_SCHOOL_2,
                studentNumber: '202520002',
                realName: '乙生2',
            }),
        ];
        const pageBody = canonical(entities);
        const client = makeMockClient({
            snapshotManifest: {
                schemaVersion: 1,
                sourceInstanceId: UUID_INSTANCE,
                epoch: UUID_EPOCH_1,
                snapshotId: UUID_SNAP_1,
                scopeSchoolIds: [UUID_SCHOOL_1, UUID_SCHOOL_2],
                createdAt: '2026-12-01T00:00:00.000Z',
                expiresAt: '2026-12-02T00:00:00.000Z',
                resumeCursor: 'c0',
                pages: [{ index: 0, sha256: sha256(pageBody), count: entities.length }],
                counts: { student: 3 },
            },
            pages: { 0: { body: pageBody } },
        });

        // 1) Initial shadow run against Mapping A (1 student in school A)
        const resA = await syncMod.runClassSigninSync(domainId, { client });
        assert.equal(resA.status, 'completed');
        assert.equal(resA.shadowReport?.counts?.willCreateStudents, 1);
        assert.equal(resA.shadowReport?.willCreateStudents[0]?.schoolId, schoolA.toHexString());
        assert.ok((await storeMod.getSyncState(domainId))?.shadowReport !== null);

        // 2) Mutating a mapping via store helpers MUST immediately clear cached shadowReport
        await storeMod.setSchoolMappingEnabled(domainId, mappingA._id, false);
        assert.equal((await storeMod.getSyncState(domainId))?.shadowReport, null);
        await storeMod.setSchoolMappingEnabled(domainId, mappingA._id, true);
        assert.equal((await storeMod.getSyncState(domainId))?.shadowReport, null);

        // Re-populate shadowReport for Mapping A via empty incremental sync
        const resA2 = await syncMod.runClassSigninSync(domainId, { client });
        assert.equal(resA2.pulledEntities, 0);
        assert.equal(resA2.shadowReport?.counts?.willCreateStudents, 1);
        assert.equal(resA2.shadowReport?.willCreateStudents[0]?.schoolId, schoolA.toHexString());

        // 3) Swap Mapping A -> Mapping B directly in DB (schoolCount stays 1, cached shadowReport still non-null)
        await mappingsColl.deleteOne({ _id: mappingA._id });
        await mappingsColl.insertOne({
            _id: new ObjectId(),
            domainId,
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_2,
            localSchoolId: schoolB,
            enabled: true,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        assert.ok((await storeMod.getSyncState(domainId))?.shadowReport !== null, 'cached report still present before sync');

        // Empty incremental sync MUST detect mappingSignature mismatch and rebuild for Mapping B (2 students)
        const resB = await syncMod.runClassSigninSync(domainId, { client });
        assert.equal(resB.status, 'completed');
        assert.equal(resB.pulledEntities, 0);
        assert.equal(resB.shadowReport?.schoolCount, 1);
        assert.equal(resB.shadowReport?.counts?.willCreateStudents, 2);
        assert.equal(resB.shadowReport?.willCreateStudents[0]?.schoolId, schoolB.toHexString());

        // 4) Deleting a mapping via store.deleteSchoolMapping also clears cached shadowReport
        const mappingB = await mappingsColl.findOne({ domainId, localSchoolId: schoolB });
        assert.ok(mappingB);
        assert.equal(await storeMod.deleteSchoolMapping(domainId, mappingB._id), true);
        assert.equal((await storeMod.getSyncState(domainId))?.shadowReport, null);
    });

    it('wires forceShadowReport: true from manual admin-handler sync endpoints through scheduler.runSyncNow', async () => {
        const schedulerPath = require.resolve('../src/classsignin/scheduler.ts');
        const adminHandlerPath = require.resolve('../src/classsignin/admin-handler.ts');
        const prevScheduler = require.cache[schedulerPath];
        const prevAdminHandler = require.cache[adminHandlerPath];

        const syncEngineCalls: Array<{ domainId: string; options: any }> = [];
        const runSyncNowCalls: Array<{ domainId: string; options: any }> = [];

        const Module = require('node:module');
        const originalLoad = Module._load;

        // Part A: verify scheduler.runSyncNow forwards forceShadowReport to runClassSigninSync
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === schedulerPath && request === './sync-engine') {
                return {
                    pushChangedGroupsForDomain: async () => ({ status: 'disabled', scanned: 0, pushed: 0, failed: 0, skipped: 0 }),
                    resolveStudentConflict: async () => null,
                    runClassSigninSync: async (d: string, opts: any) => {
                        syncEngineCalls.push({ domainId: d, options: opts });
                        return {
                            status: 'completed',
                            mode: 'shadow',
                            pullKind: 'changes',
                            pulledEntities: 0,
                            appliedStudents: 0,
                            autoBoundStudents: 0,
                            conflictsCreated: 0,
                            appliedGroups: 0,
                            archivedGroups: 0,
                            pushedGroups: 0,
                            pushFailedGroups: 0,
                            shadowReport: null,
                            error: null,
                        };
                    },
                };
            }
            if (parent?.filename === schedulerPath && request === './store') {
                return {
                    getClassSigninConfig: () => ({ mode: 'shadow', pushEnabled: false, pollIntervalSeconds: 60 }),
                    getSyncSummary: async () => ({}),
                    isSchoolSynced: async () => false,
                };
            }
            if (parent?.filename === schedulerPath && request === '../db') {
                return { classSigninSchoolMappingsColl: mappingsColl };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[schedulerPath];
            const schedulerMod = require(schedulerPath) as typeof import('../src/classsignin/scheduler');
            await schedulerMod.runSyncNow(domainId, { forceFullSnapshot: false, forceShadowReport: true });
            await schedulerMod.runSyncNow(domainId, { coalesce: true });
            assert.equal(syncEngineCalls.length, 2);
            assert.deepEqual(syncEngineCalls[0], {
                domainId,
                options: { forceFullSnapshot: false, forceShadowReport: true },
            });
            assert.deepEqual(syncEngineCalls[1], {
                domainId,
                options: { forceFullSnapshot: undefined, forceShadowReport: undefined },
            });
        } finally {
            Module._load = originalLoad;
            if (prevScheduler) require.cache[schedulerPath] = prevScheduler;
            else delete require.cache[schedulerPath];
        }

        // Part B: verify both manual sync endpoints in admin-handler pass forceShadowReport: true to runSyncNow
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') {
                return {
                    ...framework,
                    ObjectId,
                    OplogModel: { log: async () => {} },
                    PRIV: { PRIV_EDIT_SYSTEM: 1 },
                    Types: framework.Types,
                    UserModel: { coll: usersColl },
                    param: () => () => {},
                    Handler: class FakeHandler {
                        response: any = { body: null, redirect: '' };
                        url(name: string) {
                            return `/${name}`;
                        }
                    },
                };
            }
            if (parent?.filename === adminHandlerPath && request === '../model') {
                return { userBindModel: {} };
            }
            if (parent?.filename === adminHandlerPath && request === './scheduler') {
                return {
                    getSyncSummary: async () => ({ mode: 'shadow' }),
                    isSyncRunning: () => false,
                    resolveStudentConflict: async () => null,
                    runPushPassNow: async () => ({ status: 'disabled', scanned: 0, pushed: 0, failed: 0, skipped: 0 }),
                    runSyncNow: async (d: string, opts: any) => {
                        runSyncNowCalls.push({ domainId: d, options: opts });
                        return { status: 'completed', mode: 'shadow', pulledEntities: 0 };
                    },
                };
            }
            if (parent?.filename === adminHandlerPath && request === './store') {
                return storeMod;
            }
            if (parent?.filename === adminHandlerPath && request === './sync-engine') {
                return syncMod;
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[adminHandlerPath];
            const adminMod = require(adminHandlerPath) as typeof import('../src/classsignin/admin-handler');
            const h1 = new (adminMod.AdminClassSigninHandler as any)();
            await h1.postSyncNow({ domainId }, false);
            const h2 = new (adminMod.AdminClassSigninSyncNowHandler as any)();
            await h2.post({ domainId }, true);

            assert.equal(runSyncNowCalls.length, 2);
            assert.deepEqual(runSyncNowCalls[0], {
                domainId,
                options: { forceFullSnapshot: false, forceShadowReport: true },
            });
            assert.deepEqual(runSyncNowCalls[1], {
                domainId,
                options: { forceFullSnapshot: true, forceShadowReport: true },
            });
        } finally {
            Module._load = originalLoad;
            if (prevAdminHandler) require.cache[adminHandlerPath] = prevAdminHandler;
            else delete require.cache[adminHandlerPath];
        }
    });
});
