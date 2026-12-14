import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { expect } from 'chai';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
    ClassSigninGroupPushTombstone,
    ClassSigninSchoolMapping,
    ClassSigninSyncState,
    School,
    StudentRecord,
    UserGroup,
} from '../src/types';

const UUID_INSTANCE = '11111111-1111-4111-8111-111111111111';
const UUID_SCHOOL_1 = '33333333-3333-4333-8333-333333333333';
const UUID_STU_1 = '44444444-4444-4444-8444-444444444401';
const UUID_STU_2 = '44444444-4444-4444-8444-444444444402';
const UUID_EXT_GROUP = '66666666-6666-4666-8666-666666666601';

const domainId = 'system';

describe('ClassSignin group push & scheduler re-entrancy', () => {
    let server: MongoMemoryServer;
    let mongoClient: MongoClient;
    let db: Db;
    let usersColl: Collection<any>;
    let schoolsColl: Collection<School>;
    let userGroupsColl: Collection<UserGroup>;
    let studentsColl: Collection<StudentRecord>;
    let mappingsColl: Collection<ClassSigninSchoolMapping>;
    let syncStateColl: Collection<ClassSigninSyncState>;
    let tombstonesColl: Collection<ClassSigninGroupPushTombstone>;

    let dbMod: typeof import('../src/db');
    let clientMod: typeof import('../src/classsignin/client');
    let storeMod: typeof import('../src/classsignin/store');
    let syncMod: typeof import('../src/classsignin/sync-engine');
    let schedulerMod: typeof import('../src/classsignin/scheduler');

    const sysSettings = new Map<string, unknown>();
    let previousHydro: unknown;

    before(async () => {
        server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        mongoClient = await MongoClient.connect(server.getUri());
        db = mongoClient.db('classsignin_push_test');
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
        };

        const Module = require('node:module');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            dbMod = require('../src/db');
            clientMod = require('../src/classsignin/client');
            storeMod = require('../src/classsignin/store');
            syncMod = require('../src/classsignin/sync-engine');
            schedulerMod = require('../src/classsignin/scheduler');

            schoolsColl = dbMod.schoolsColl;
            userGroupsColl = dbMod.userGroupsColl;
            studentsColl = dbMod.studentsColl;
            mappingsColl = dbMod.classSigninSchoolMappingsColl;
            syncStateColl = dbMod.classSigninSyncStateColl;
            tombstonesColl = dbMod.classSigninPushTombstonesColl;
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
        schedulerMod.stopClassSigninScheduler();
        sysSettings.clear();
        await Promise.all([
            usersColl.deleteMany({}),
            schoolsColl.deleteMany({}),
            userGroupsColl.deleteMany({}),
            studentsColl.deleteMany({}),
            mappingsColl.deleteMany({}),
            syncStateColl.deleteMany({}),
            tombstonesColl.deleteMany({}),
        ]);
    });

    function makePushClient(onPut: (externalGroupId: string, body: any) => Promise<{ status: number; body: any }>) {
        return new clientMod.ClassSigninClient({
            baseUrl: 'https://signin.example.edu',
            pullToken: 'pull_secret_token_32_bytes_minimum_xx',
            pushToken: 'push_secret_token_32_bytes_minimum_xx',
            transport: async ({ method, url, body }) => {
                if (method === 'PUT') {
                    const id = url.split('/').pop()!;
                    const res = await onPut(id, JSON.parse(body || '{}'));
                    return { status: res.status, body: JSON.stringify(res.body) };
                }
                return { status: 404, body: '{}' };
            },
        });
    }

    it('pushes only eligible local groups, skips non-synced local members into skippedLocalCount, and never pushes when disabled', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        const unmappedSchoolId = new ObjectId();
        await schoolsColl.insertMany([
            { _id: schoolId, domainId, name: '映射校', createdAt: new Date(), createdBy: 1 },
            { _id: unmappedSchoolId, domainId, name: '未映射校', createdAt: new Date(), createdBy: 1 },
        ]);
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        const schoolGroupId = new ObjectId();
        const teacherOptInGroupId = new ObjectId();
        const teacherPrivateGroupId = new ObjectId();
        const teacherOptOutPreviouslySyncedId = new ObjectId();
        const syncedOriginGroupId = new ObjectId();
        const unmappedSchoolGroupId = new ObjectId();

        await userGroupsColl.insertMany([
            {
                _id: schoolGroupId,
                domainId,
                schoolId,
                name: '校级实验班',
                origin: 'local',
                syncRevision: 2,
                lastSyncedRevision: 0,
                createdAt: new Date(),
                createdBy: 1,
            },
            {
                _id: teacherOptInGroupId,
                domainId,
                schoolId,
                name: '张老师算法班',
                origin: 'local',
                ownerUid: 10,
                syncToClassSignin: true,
                syncRevision: 1,
                createdAt: new Date(),
                createdBy: 10,
            },
            {
                _id: teacherPrivateGroupId,
                domainId,
                schoolId,
                name: '老师私密组',
                origin: 'local',
                ownerUid: 10,
                syncToClassSignin: false,
                syncRevision: 3,
                createdAt: new Date(),
                createdBy: 10,
            },
            {
                _id: teacherOptOutPreviouslySyncedId,
                domainId,
                schoolId,
                name: '老师取消同步组',
                origin: 'local',
                ownerUid: 10,
                syncToClassSignin: false,
                syncRevision: 4,
                lastSyncedRevision: 3,
                createdAt: new Date(),
                createdBy: 10,
            },
            {
                _id: syncedOriginGroupId,
                domainId,
                schoolId,
                name: '外部同步组',
                origin: 'classsignin',
                sourceBinding: {
                    sourceSystem: 'classsignin',
                    sourceInstanceId: UUID_INSTANCE,
                    sourceKind: 'group',
                    sourceId: UUID_EXT_GROUP,
                    sourceRevision: '1',
                },
                syncRevision: 5,
                createdAt: new Date(),
                createdBy: 1,
            },
            {
                _id: unmappedSchoolGroupId,
                domainId,
                schoolId: unmappedSchoolId,
                name: '外校组',
                origin: 'local',
                syncRevision: 1,
                createdAt: new Date(),
                createdBy: 1,
            },
        ]);

        await studentsColl.insertMany([
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202401001',
                realName: '张三',
                groupIds: [schoolGroupId, teacherOptInGroupId],
                boundUserId: null,
                boundAt: null,
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
                sourceBinding: {
                    sourceSystem: 'classsignin',
                    sourceInstanceId: UUID_INSTANCE,
                    sourceStudentId: UUID_STU_2,
                    sourceSchoolId: UUID_SCHOOL_1,
                    sourceRevision: '1',
                    syncedAt: new Date(),
                },
            },
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202401002',
                realName: '李四',
                groupIds: [schoolGroupId],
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
            },
            // Local-only student without sourceBinding -> must be skipped & counted
            {
                _id: new ObjectId(),
                domainId,
                schoolId,
                studentId: '202401999',
                realName: '纯本地学生',
                groupIds: [schoolGroupId],
                boundUserId: null,
                boundAt: null,
                enrollmentYear: 2024,
                createdAt: new Date(),
                createdBy: 1,
            },
        ]);

        const pushedPayloads: Array<{ id: string; body: any }> = [];
        const client = makePushClient(async (externalGroupId, body) => {
            pushedPayloads.push({ id: externalGroupId, body });
            return {
                status: 200,
                body: {
                    groupId: UUID_EXT_GROUP,
                    externalGroupId,
                    revision: body.revision,
                    stale: false,
                    archived: body.archived,
                    appliedCount: body.memberSourceStudentIds.length,
                    unresolvedStudentIds: [],
                },
            };
        });

        // pushEnabled = false -> no push
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pushEnabled, false);
        const disabledRes = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(disabledRes.status).to.equal('disabled');
        expect(pushedPayloads).to.have.lengthOf(0);

        // Enable push
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pushEnabled, true);
        const pushRes = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(pushRes.status).to.equal('completed');
        expect(pushRes.pushed).to.equal(3); // schoolGroup + teacherOptIn + teacherOptOutPreviouslySynced
        expect(pushRes.failed).to.equal(0);

        const byId = new Map(pushedPayloads.map((p) => [p.id, p.body]));
        expect(byId.has(teacherPrivateGroupId.toHexString())).to.equal(false);
        expect(byId.has(syncedOriginGroupId.toHexString())).to.equal(false);
        expect(byId.has(unmappedSchoolGroupId.toHexString())).to.equal(false);

        const schoolPayload = byId.get(schoolGroupId.toHexString());
        expect(schoolPayload.archived).to.equal(false);
        expect(schoolPayload.revision).to.equal(2);
        expect(schoolPayload.memberSourceStudentIds).to.deep.equal([UUID_STU_1, UUID_STU_2]);
        expect(schoolPayload.skippedLocalCount).to.equal(1);

        const optOutPayload = byId.get(teacherOptOutPreviouslySyncedId.toHexString());
        expect(optOutPayload.archived).to.equal(true);
        expect(optOutPayload.memberSourceStudentIds).to.deep.equal([]);

        const updatedSchoolGroup = await userGroupsColl.findOne({ _id: schoolGroupId });
        expect(updatedSchoolGroup?.lastSyncedRevision).to.equal(2);
        expect(updatedSchoolGroup?.lastSyncStatus).to.equal('synced');
        expect(updatedSchoolGroup?.lastSyncSkippedLocalCount).to.equal(1);

        // Second pass with no changes -> 0 pushed
        const secondRes = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(secondRes.pushed).to.equal(0);
    });

    it('handles push failure + retry, in-flight syncRevision bump, and deletion tombstones', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '实验学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pushEnabled, true);

        const groupId = new ObjectId();
        await userGroupsColl.insertOne({
            _id: groupId,
            domainId,
            schoolId,
            name: '并发测试组',
            origin: 'local',
            syncRevision: 1,
            createdAt: new Date(),
            createdBy: 1,
        });

        let shouldFail = true;
        let bumpInFlight = false;
        const client = makePushClient(async (externalGroupId, body) => {
            if (shouldFail) {
                return { status: 503, body: { error: { code: 'upstream_unavailable', requestId: UUID_EXT_GROUP, retryable: true } } };
            }
            if (bumpInFlight) {
                bumpInFlight = false;
                await userGroupsColl.updateOne({ _id: groupId }, { $set: { syncRevision: 2 } });
            }
            return {
                status: 200,
                body: {
                    groupId: UUID_EXT_GROUP,
                    externalGroupId,
                    revision: body.revision,
                    stale: false,
                    archived: body.archived,
                    appliedCount: 0,
                    unresolvedStudentIds: [],
                },
            };
        });

        // 1) Initial push fails -> lastSyncStatus='failed', lastSyncedRevision still unset
        const failRes = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(failRes.failed).to.equal(1);
        const afterFail = await userGroupsColl.findOne({ _id: groupId });
        expect(afterFail?.lastSyncStatus).to.equal('failed');
        expect(afterFail?.lastSyncError).to.include('upstream_unavailable');
        expect(afterFail?.lastSyncedRevision).to.equal(undefined);

        // 2) Retry succeeds while in-flight edit bumps syncRevision=2 -> keeps lastSyncStatus='pending'
        shouldFail = false;
        bumpInFlight = true;
        const retryRes = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(retryRes.pushed).to.equal(1);
        const afterInFlight = await userGroupsColl.findOne({ _id: groupId });
        expect(afterInFlight?.lastSyncedRevision).to.equal(1);
        expect(afterInFlight?.lastSyncStatus).to.equal('pending');

        // 3) Next push catches revision=2 cleanly
        const catchupRes = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(catchupRes.pushed).to.equal(1);
        const syncedDoc = await userGroupsColl.findOne({ _id: groupId });
        expect(syncedDoc?.lastSyncedRevision).to.equal(2);
        expect(syncedDoc?.lastSyncStatus).to.equal('synced');

        // 4) Record deletion tombstone & push archived=true
        const tombstone = await storeMod.recordGroupDeletionTombstone(domainId, syncedDoc!);
        expect(tombstone?.status).to.equal('pending');
        await userGroupsColl.deleteOne({ _id: groupId });

        const pushedDeletes: any[] = [];
        const deleteClient = makePushClient(async (externalGroupId, body) => {
            pushedDeletes.push(body);
            return {
                status: 200,
                body: {
                    groupId: UUID_EXT_GROUP,
                    externalGroupId,
                    revision: body.revision,
                    stale: false,
                    archived: true,
                    appliedCount: 0,
                    unresolvedStudentIds: [],
                },
            };
        });
        const delRes = await syncMod.pushChangedGroupsForDomain(domainId, { client: deleteClient });
        expect(delRes.pushed).to.equal(1);
        expect(pushedDeletes[0]).to.include({ externalGroupId: groupId.toHexString(), archived: true, revision: 3 });
        expect((await tombstonesColl.findOne({ externalGroupId: groupId.toHexString() }))?.status).to.equal('synced');
    });

    it('guards initial push when syncRevision starts undefined and concurrently increments in flight', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '初版学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
        sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pushEnabled, true);

        const legacyGroupId = new ObjectId();
        await userGroupsColl.insertOne({
            _id: legacyGroupId,
            domainId,
            schoolId,
            name: '缺版本组',
            origin: 'local',
            createdAt: new Date(),
            createdBy: 1,
        });

        let bumpDuringInitialPush = true;
        const pushedRevs: number[] = [];
        const client = makePushClient(async (externalGroupId, body) => {
            pushedRevs.push(body.revision);
            if (bumpDuringInitialPush) {
                bumpDuringInitialPush = false;
                await userGroupsColl.updateOne({ _id: legacyGroupId }, { $set: { syncRevision: 2 } });
            }
            return {
                status: 200,
                body: {
                    groupId: UUID_EXT_GROUP,
                    externalGroupId,
                    revision: body.revision,
                    stale: false,
                    archived: body.archived,
                    appliedCount: 0,
                    unresolvedStudentIds: [],
                },
            };
        });

        const res1 = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(res1.pushed).to.equal(1);
        const afterFirst = await userGroupsColl.findOne({ _id: legacyGroupId });
        expect(afterFirst?.syncRevision).to.equal(2);
        expect(afterFirst?.lastSyncedRevision).to.equal(1);
        expect(afterFirst?.lastSyncStatus).to.equal('pending');

        const res2 = await syncMod.pushChangedGroupsForDomain(domainId, { client });
        expect(res2.pushed).to.equal(1);
        const afterSecond = await userGroupsColl.findOne({ _id: legacyGroupId });
        expect(afterSecond?.lastSyncedRevision).to.equal(2);
        expect(afterSecond?.lastSyncStatus).to.equal('synced');
        expect(pushedRevs).to.deep.equal([1, 2]);
    });

    it('uses agent: false on pinned HTTPS requests so secureConnect SPKI verification runs on every request', async (t) => {
        const httpsCjs = require('node:https');
        const seenAgents: Array<unknown> = [];
        const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
        const expectedPin = createHash('sha256').update(spkiDer).digest('hex');

        const manifestBody = JSON.stringify({
            schemaVersion: 1,
            sourceInstanceId: UUID_INSTANCE,
            epoch: '22222222-2222-4222-8222-222222222222',
            snapshotId: '88888888-8888-4888-8888-888888888801',
            scopeSchoolIds: [UUID_SCHOOL_1],
            createdAt: '2026-12-01T00:00:00.000Z',
            expiresAt: '2026-12-02T00:00:00.000Z',
            resumeCursor: 'c0',
            pages: [],
            counts: { student: 0, group: 0, course: 0, roster: 0 },
        });

        t.mock.method(httpsCjs, 'request', (_url: unknown, options: any, cb: (res: any) => void) => {
            seenAgents.push(options?.agent);
            const req = new EventEmitter() as any;
            let destroyed = false;
            req.write = () => {};
            req.destroy = (err?: Error) => {
                destroyed = true;
                if (err) queueMicrotask(() => req.emit('error', err));
            };
            req.end = () => {
                const socket = new EventEmitter() as any;
                socket.getPeerCertificate = () => ({ pubkey: spkiDer });
                req.emit('socket', socket);
                socket.emit('secureConnect');
                if (destroyed) return;
                const res = new EventEmitter() as any;
                res.statusCode = 200;
                cb(res);
                res.emit('data', Buffer.from(manifestBody));
                res.emit('end');
            };
            return req;
        });

        // 1) Matching pin succeeds and uses agent: false
        const okClient = new clientMod.ClassSigninClient({
            baseUrl: 'https://signin.example.edu',
            pullToken: 'pull_secret_token_32_bytes_minimum_xx',
            tlsSpkiSha256: expectedPin,
        });
        const manifest = await okClient.getSnapshotManifest();
        expect(manifest.sourceInstanceId).to.equal(UUID_INSTANCE);

        // 2) Mismatched pin is rejected and also used agent: false
        const badClient = new clientMod.ClassSigninClient({
            baseUrl: 'https://signin.example.edu',
            pullToken: 'pull_secret_token_32_bytes_minimum_xx',
            tlsSpkiSha256: 'a'.repeat(64),
        });
        let caughtError: any = null;
        try {
            await badClient.getSnapshotManifest();
        } catch (err) {
            caughtError = err;
        }
        expect(seenAgents).to.deep.equal([false, false]);
        expect(caughtError?.code).to.equal('unauthorized');
        expect(caughtError?.message).to.include('SPKI pin mismatch');
    });

    it('scheduler enforces re-entrancy lock over real HTTP, coalesces overlapping ticks, and handles enqueueGroupPush', async () => {
        await dbMod.ensureIndexes(true);
        const schoolId = new ObjectId();
        await schoolsColl.insertOne({ _id: schoolId, domainId, name: '锁学院', createdAt: new Date(), createdBy: 1 });
        await storeMod.upsertSchoolMapping(domainId, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_1,
            localSchoolId: schoolId,
            enabled: true,
        });

        const groupId = new ObjectId();
        await userGroupsColl.insertOne({
            _id: groupId,
            domainId,
            schoolId,
            name: '实时推送组',
            origin: 'local',
            syncRevision: 1,
            createdAt: new Date(),
            createdBy: 1,
        });

        // Disabled mode scheduler lifecycle runs cleanly with zero background work
        const stop = schedulerMod.startClassSigninScheduler();
        expect(schedulerMod.isSyncRunning(domainId)).to.equal(false);
        schedulerMod.enqueueGroupPush(domainId, groupId);
        stop();

        // Spin up real localhost HTTP server to verify end-to-end HTTP + re-entrancy lock + async enqueueGroupPush
        let releaseManifest!: () => void;
        const manifestGate = new Promise<void>((resolve) => {
            releaseManifest = resolve;
        });
        let notifyManifestArrived!: () => void;
        const manifestArrived = new Promise<void>((resolve) => {
            notifyManifestArrived = resolve;
        });
        let manifestCalls = 0;
        let putCalls = 0;
        const epochId = '22222222-2222-4222-8222-222222222222';
        const snapId = '88888888-8888-4888-8888-888888888801';

        const httpServer = http.createServer(async (req, res) => {
            const url = req.url || '';
            if (url.startsWith('/api/integration/v1/snapshot')) {
                manifestCalls += 1;
                notifyManifestArrived();
                await manifestGate;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                    JSON.stringify({
                        schemaVersion: 1,
                        sourceInstanceId: UUID_INSTANCE,
                        epoch: epochId,
                        snapshotId: snapId,
                        scopeSchoolIds: [UUID_SCHOOL_1],
                        createdAt: '2026-12-01T00:00:00.000Z',
                        expiresAt: '2026-12-02T00:00:00.000Z',
                        resumeCursor: 'c0',
                        pages: [],
                        counts: { student: 0, group: 0, course: 0, roster: 0 },
                    }),
                );
                return;
            }
            if (req.method === 'PUT' && url.startsWith('/api/integration/v1/oj-groups/')) {
                putCalls += 1;
                const chunks: Buffer[] = [];
                req.on('data', (c: Buffer) => chunks.push(c));
                req.on('end', () => {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            groupId: UUID_EXT_GROUP,
                            externalGroupId: body.externalGroupId,
                            revision: body.revision,
                            stale: false,
                            archived: body.archived,
                            appliedCount: body.memberSourceStudentIds.length,
                            unresolvedStudentIds: [],
                        }),
                    );
                });
                return;
            }
            res.writeHead(404);
            res.end('{}');
        });

        await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
        const port = (httpServer.address() as { port: number }).port;

        let firstSyncPromise: Promise<import('../src/classsignin/sync-engine').SyncRunResult> | null = null;
        try {
            sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled');
            sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pushEnabled, true);
            sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.baseUrl, `http://127.0.0.1:${port}`);
            sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull_secret_token_32_bytes_minimum_xx');
            sysSettings.set(storeMod.CLASSSIGNIN_SETTING_KEYS.pushToken, 'push_secret_token_32_bytes_minimum_xx');

            firstSyncPromise = schedulerMod.runSyncNow(domainId);
            await manifestArrived;
            expect(schedulerMod.isSyncRunning(domainId)).to.equal(true);

            // Coalescing tick while sync is in flight must return 'busy' without issuing a second snapshot HTTP call
            const busyRes = await schedulerMod.runSyncNow(domainId, { coalesce: true });
            expect(busyRes.status).to.equal('busy');
            expect(manifestCalls).to.equal(1);

            releaseManifest();
            const firstRes = await firstSyncPromise;
            firstSyncPromise = null;
            expect(firstRes.status).to.equal('completed');
            expect(firstRes.pushedGroups).to.equal(1);
            expect(putCalls).to.equal(1);
            expect(schedulerMod.isSyncRunning(domainId)).to.equal(false);

            // Mutate group & enqueue async push
            await userGroupsColl.updateOne({ _id: groupId }, { $set: { name: '实时推送组-改', syncRevision: 2 } });
            schedulerMod.enqueueGroupPush(domainId, groupId);
            const deadline = Date.now() + 2000;
            while (putCalls < 2 && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 20));
            }
            expect(putCalls).to.equal(2);
            const finalGroup = await userGroupsColl.findOne({ _id: groupId });
            expect(finalGroup?.lastSyncedRevision).to.equal(2);
            expect(finalGroup?.lastSyncStatus).to.equal('synced');

            const summary = await schedulerMod.getSyncSummary(domainId);
            expect(summary.mode).to.equal('enabled');
            expect(summary.healthy).to.equal(true);
            expect(summary.mappedSchoolCount).to.equal(1);
            expect(summary.enabledSchoolCount).to.equal(1);
        } finally {
            releaseManifest();
            if (firstSyncPromise) await firstSyncPromise.catch(() => undefined);
            await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        }
    });
});
