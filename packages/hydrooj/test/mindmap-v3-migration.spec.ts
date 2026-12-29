import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import cac from 'cac';
import { expect } from 'chai';
import { BSON, MongoClient, ObjectId, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

import {
    register as registerCommand,
    runMindmapMigrateV3Command,
} from '../src/commands/mindmap-migrate-v3';
import {
    applyMindmapV3MigrationPlan,
    buildMindmapV3MigrationPlan,
    canonicalJson,
    MINDMAP_V3_CONFIRM_PREFIX,
    MINDMAP_V3_INDEXES,
    MINDMAP_V3_MARKER_ID,
    MindmapV3MigrationError,
    MongoMindmapV3MigrationRepository,
    sha256,
    VIRTUAL_ATTRIBUTIONS_COLLECTION,
} from '../src/lib/mindmap-v3-migration';

const Module = require('node:module');
const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const commandsFilename = path.resolve(path.dirname(__filename), '../bin/commands.ts');
const mindmapDbPath = requireFromTest.resolve('../../krypton-mindmap/src/db.ts');
const mindmapErrorPath = requireFromTest.resolve('../../krypton-mindmap/src/error.ts');
const frameworkPath = requireFromTest.resolve('../../../framework/framework');

let mongo: MongoMemoryServer;
let client: MongoClient;

function loadRealMindmapDbModule(targetDb: Db) {
    const originalLoad = Module._load;
    const prevDb = require.cache[mindmapDbPath];
    const prevErr = require.cache[mindmapErrorPath];
    delete require.cache[mindmapDbPath];
    delete require.cache[mindmapErrorPath];

    const dbStub = {
        collection: (name: string) => targetDb.collection(name),
    };

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === mindmapErrorPath && request === 'hydrooj') {
            return require(frameworkPath);
        }
        if (parent?.filename === mindmapDbPath && request === 'hydrooj') {
            return { db: dbStub, ObjectId };
        }
        if (parent?.filename === mindmapDbPath && request === '@hydrooj/utils') {
            return { Logger: class Logger { info() {} warn() {} error() {} } };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        const errorMod = require(mindmapErrorPath) as { MindmapMigrationRequiredError: new () => Error & { status?: number } };
        const dbMod = require(mindmapDbPath) as {
            assertMindmapSchemaMigrated: () => Promise<void>;
            ensureIndexes: () => Promise<void>;
        };
        return { ...dbMod, MindmapMigrationRequiredError: errorMod.MindmapMigrationRequiredError };
    } finally {
        Module._load = originalLoad;
        if (prevDb) require.cache[mindmapDbPath] = prevDb;
        else delete require.cache[mindmapDbPath];
        if (prevErr) require.cache[mindmapErrorPath] = prevErr;
        else delete require.cache[mindmapErrorPath];
    }
}

async function hashDatabaseState(targetDb: Db): Promise<string> {
    const collections = (await targetDb.listCollections({}, { nameOnly: true }).toArray())
        .map((c) => c.name)
        .sort();
    const dump: Record<string, unknown> = {};
    for (const name of collections) {
        const docs = await targetDb.collection(name).find({}).sort({ _id: 1 }).toArray();
        dump[name] = docs;
    }
    return sha256(canonicalJson(BSON.EJSON.serialize(dump, { relaxed: false })));
}

async function withTempDir<T>(callback: (dir: string) => Promise<T>): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mindmap-v3-migration-'));
    try {
        return await callback(dir);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

async function expectRejection(work: Promise<unknown>): Promise<unknown> {
    try {
        await work;
    } catch (error) {
        return error;
    }
    throw new Error('Expected promise to reject, but it resolved');
}

before(async () => {
    mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = new MongoClient(mongo.getUri());
    await client.connect();
});

after(async () => {
    await client?.close();
    await mongo?.stop();
});

describe('mindmap:migrate-v3 end-to-end migration on MongoMemoryServer', () => {
    it('executes full backup->plan->apply->verify SOP, cleans legacy state, preserves IDs & non-mindmap tags, unsets orphan schoolBank, and blocks repeat apply', async () => {
        const db = client.db('mindmap_v3_e2e_full');
        await db.dropDatabase();

        const baseTime = new Date('2026-10-01T00:00:00.000Z');
        const laterTime = new Date('2026-11-01T00:00:00.000Z');
        const sharedAt = new Date('2026-10-15T08:00:00.000Z');

        const legacyMapId = new ObjectId('670000000000000000000001');
        const legacyRootId = new ObjectId('670000000000000000000002');

        // Depth-1 course nodes
        const pubCourseId = new ObjectId('670000000000000000000010');
        const pubDpId = new ObjectId('670000000000000000000011');
        const pubKnapsackId = new ObjectId('670000000000000000000012');

        const hiddenCourseId = new ObjectId('670000000000000000000020');
        const hiddenGraphId = new ObjectId('670000000000000000000021');

        const privCourseId = new ObjectId('670000000000000000000030');
        const privSetsId = new ObjectId('670000000000000000000031');

        const crossPrivCourseId = new ObjectId('670000000000000000000040');
        const crossPrivLoopId = new ObjectId('670000000000000000000041');
        const crossPrivArrayId = new ObjectId('670000000000000000000042');

        const dummyAttrId = new ObjectId('670000000000000000000099');

        // 1. Seed legacy single-tree mindmap.maps + mindmap.nodes + exact pre-v3 legacy indexes
        await db.collection('mindmap.maps').insertOne({
            _id: legacyMapId,
            title: '知识图谱',
            rootNodeId: legacyRootId,
            visibility: 'public',
            layoutDirection: 'RIGHT',
            createdAt: baseTime,
            updatedAt: laterTime,
        });
        await db.collection('mindmap.maps').createIndex({ visibility: 1, title: 1, _id: 1 });

        await db.collection('mindmap.nodes').insertMany([
            {
                _id: legacyRootId,
                mapId: legacyMapId,
                parentId: null,
                topic: '知识图谱',
                tags: [],
                problemIds: [],
                order: 0,
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            // Public course subtree
            {
                _id: pubCourseId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '算法知识图谱',
                description: '公共算法标准树',
                tags: [],
                problemIds: [],
                order: 10,
                courseVisibility: 'public',
                ownerUids: [10, 11],
                virtualAttributionId: dummyAttrId,
                createdAt: baseTime,
                updatedAt: laterTime,
            },
            {
                _id: pubDpId,
                mapId: legacyMapId,
                parentId: pubCourseId,
                topic: '动态规划',
                color: 'blue',
                layoutSide: 'right',
                tags: ['DP'],
                problemIds: [],
                order: 10,
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            {
                _id: pubKnapsackId,
                mapId: legacyMapId,
                parentId: pubDpId,
                topic: '背包问题',
                tags: ['背包'],
                problemIds: ['1002', '1099', 'not-a-number', '999999'],
                order: 10,
                createdAt: baseTime,
                updatedAt: laterTime,
            },
            // Hidden course subtree -> teachers_only
            {
                _id: hiddenCourseId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '校内教师题库',
                tags: [],
                problemIds: [],
                order: 20,
                courseVisibility: 'hidden',
                ownerUids: [10],
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            {
                _id: hiddenGraphId,
                mapId: legacyMapId,
                parentId: hiddenCourseId,
                topic: '图论专题',
                tags: ['最短路'],
                problemIds: ['1003'],
                order: 10,
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            // Single-domain private course subtree -> teacher map
            {
                _id: privCourseId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '张老师离散数学',
                tags: [],
                problemIds: [],
                order: 30,
                courseVisibility: 'private',
                ownerUids: [21],
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            {
                _id: privSetsId,
                mapId: legacyMapId,
                parentId: privCourseId,
                topic: '集合论',
                tags: ['张老师私密标签'],
                problemIds: ['1005'],
                order: 10,
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            // Cross-domain private course subtree -> split across domain-a & domain-b
            {
                _id: crossPrivCourseId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '王老师C语言',
                tags: [],
                problemIds: [],
                order: 40,
                courseVisibility: 'private',
                ownerUids: [22],
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            {
                _id: crossPrivLoopId,
                mapId: legacyMapId,
                parentId: crossPrivCourseId,
                topic: '循环结构',
                tags: ['王老师私有循环'],
                problemIds: ['2001'],
                order: 10,
                createdAt: baseTime,
                updatedAt: baseTime,
            },
            {
                _id: crossPrivArrayId,
                mapId: legacyMapId,
                parentId: crossPrivLoopId,
                topic: '数组进阶',
                tags: [],
                problemIds: ['2002'],
                order: 10,
                createdAt: baseTime,
                updatedAt: baseTime,
            },
        ]);

        // Exact legacy indexes from pre-v3 db.ts (including unnamed ones that would conflict with v3 names!)
        await db.collection('mindmap.nodes').createIndex({ mapId: 1, parentId: 1, order: 1, _id: 1 });
        await db.collection('mindmap.nodes').createIndex({ mapId: 1, tags: 1 });
        await db.collection('mindmap.nodes').createIndex(
            { mapId: 1, parentId: 1 },
            { unique: true, partialFilterExpression: { parentId: null }, name: 'mindmap_one_root_per_map' },
        );
        await db.collection('mindmap.nodes').createIndex(
            { coursePins: 1 },
            { partialFilterExpression: { coursePins: { $exists: true } }, name: 'mindmap_legacy_course_pins' },
        );

        // 2. Seed undeployed krypton.virtualAttributions collection
        await db.collection(VIRTUAL_ATTRIBUTIONS_COLLECTION).insertMany([
            { _id: dummyAttrId, name: '旧虚拟署名A', active: true },
            { _id: new ObjectId(), name: '旧虚拟署名B', active: false },
        ]);

        // 3. Seed problems (docType: 10)
        await db.collection('document').insertMany([
            // 1001: Normal schoolBank problem mounted on public node + non-mindmap tag + legacy fields
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1001,
                pid: 'P1001',
                title: '01背包标准题',
                owner: 10,
                hidden: true,
                schoolBank: { sharedBy: 10, sharedAt },
                tag: ['DP', '背包', '2025自命题'],
                knowledgeMapId: legacyMapId,
                knowledgeNodeIds: [pubKnapsackId],
                virtualAttributionId: dummyAttrId,
            },
            // 1002: Problem mounted ONLY via legacy public node.problemIds + non-mindmap tag
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1002,
                pid: 'P1002',
                title: '完全背包收录题',
                owner: 10,
                hidden: false,
                tag: ['PAT甲级'],
                knowledgeMapId: legacyMapId,
                knowledgeNodeIds: [],
            },
            // 1003: schoolBank problem mounted ONLY via hidden (teachers_only) node.problemIds + non-mindmap tag
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1003,
                pid: 'P1003',
                title: '校内最短路题',
                owner: 10,
                hidden: true,
                schoolBank: { sharedBy: 10, sharedAt },
                tag: ['校赛真题'],
                knowledgeMapId: legacyMapId,
                knowledgeNodeIds: [],
            },
            // 1004: Orphan schoolBank problem (no public node at all)
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1004,
                pid: 'P1004',
                title: '游离孤岛校库题',
                owner: 15,
                hidden: true,
                schoolBank: { sharedBy: 15, sharedAt },
                tag: ['零散来源'],
            },
            // 1005: Orphan schoolBank problem mounted ONLY on private node (leaked private tag + non-mindmap tag)
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1005,
                pid: 'P1005',
                title: '仅挂私有节点的校库题',
                owner: 21,
                hidden: true,
                schoolBank: { sharedBy: 21, sharedAt },
                tag: ['张老师私密标签', '自命题来源'],
                knowledgeMapId: legacyMapId,
                knowledgeNodeIds: [privSetsId],
            },
            // 1006: Private unshared problem mounted on private node
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1006,
                pid: 'P1006',
                title: '私密课堂练习题',
                owner: 21,
                hidden: true,
                tag: ['张老师私密标签', '课堂练习'],
                knowledgeMapId: legacyMapId,
                knowledgeNodeIds: [privSetsId],
            },
            // 1007: Managed problem with both knowledgeNodeIds & managedAuthoring.selectedMindmapNodeIds
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1007,
                pid: 'P1007',
                title: '托管规范题',
                owner: 10,
                hidden: false,
                authoringMode: 'managed',
                managedAuthoring: { selectedMindmapNodeIds: [pubDpId] },
                knowledgeNodeIds: [pubDpId],
                knowledgeMapId: legacyMapId,
                virtualAttributionId: dummyAttrId,
                tag: ['DP', 'PAT乙级'],
            },
            // 1008: Historical public problem with NO knowledge node (audited, NOT hidden)
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1008,
                pid: 'P1008',
                title: '历史无导图公开题',
                owner: 2,
                hidden: false,
                tag: ['历史来源'],
            },
            // 1099: Archived problem referenced in legacy problemIds (must be dropped)
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 1099,
                pid: 'P1099',
                title: '已归档旧题',
                owner: 10,
                hidden: true,
                archivedAt: baseTime,
                tag: [],
            },
            // Cross-domain problems for王老师C语言
            {
                _id: new ObjectId(),
                domainId: 'domain-a',
                docType: 10,
                docId: 2001,
                pid: 'A2001',
                title: '域A循环题',
                owner: 22,
                hidden: true,
                tag: [],
            },
            {
                _id: new ObjectId(),
                domainId: 'domain-b',
                docType: 10,
                docId: 2002,
                pid: 'B2002',
                title: '域B数组题',
                owner: 22,
                hidden: true,
                tag: [],
            },
        ]);

        // 4. Seed courses (docType: 40, kind: 'course')
        const coursePubId = new ObjectId('670000000000000000000101');
        const courseHiddenId = new ObjectId('670000000000000000000102');
        const coursePrivId = new ObjectId('670000000000000000000103');
        const courseCrossAId = new ObjectId('670000000000000000000104');
        const courseCrossBId = new ObjectId('670000000000000000000105');

        await db.collection('document').insertMany([
            {
                _id: coursePubId,
                domainId: 'system',
                docType: 40,
                kind: 'course',
                docId: coursePubId,
                title: '算法基础课',
                owner: 10,
                knowledgeCourseNodeId: pubCourseId,
                dag: [
                    {
                        _id: 1,
                        title: '动态规划',
                        sourceMindmapNodeId: pubDpId.toHexString(),
                        sections: [
                            { _id: 101, title: '背包问题', sourceMindmapNodeId: pubKnapsackId.toHexString(), pids: [1001] },
                        ],
                    },
                ],
            },
            {
                _id: courseHiddenId,
                domainId: 'system',
                docType: 40,
                kind: 'course',
                docId: courseHiddenId,
                title: '校内教师集训课',
                owner: 10,
                knowledgeCourseNodeId: hiddenCourseId,
                dag: [],
            },
            {
                _id: coursePrivId,
                domainId: 'system',
                docType: 40,
                kind: 'course',
                docId: coursePrivId,
                title: '离散数学2026秋',
                owner: 21,
                knowledgeCourseNodeId: privCourseId,
                dag: [
                    { _id: 1, title: '集合论', sourceMindmapNodeId: privSetsId.toHexString(), pids: [1006] },
                ],
            },
            {
                _id: courseCrossAId,
                domainId: 'domain-a',
                docType: 40,
                kind: 'course',
                docId: courseCrossAId,
                title: 'C语言域A班',
                owner: 22,
                knowledgeCourseNodeId: crossPrivCourseId,
                dag: [
                    {
                        _id: 1,
                        title: '循环结构',
                        sourceMindmapNodeId: crossPrivLoopId.toHexString(),
                        sections: [{ _id: 101, title: '数组进阶', sourceMindmapNodeId: crossPrivArrayId.toHexString() }],
                    },
                ],
            },
            {
                _id: courseCrossBId,
                domainId: 'domain-b',
                docType: 40,
                kind: 'course',
                docId: courseCrossBId,
                title: 'C语言域B班',
                owner: 22,
                knowledgeCourseNodeId: crossPrivCourseId,
                dag: [
                    {
                        _id: 1,
                        title: '循环结构',
                        sourceMindmapNodeId: crossPrivLoopId.toHexString(),
                        sections: [{ _id: 101, title: '数组进阶', sourceMindmapNodeId: crossPrivArrayId.toHexString() }],
                    },
                ],
            },
        ]);

        // 5. Verify pre-migration assertMindmapSchemaMigrated throws MindmapMigrationRequiredError (503)
        const mindmapDbPre = loadRealMindmapDbModule(db);
        const preGateErr = (await expectRejection(mindmapDbPre.assertMindmapSchemaMigrated())) as Error & { code?: number };
        expect(preGateErr).to.be.instanceOf(mindmapDbPre.MindmapMigrationRequiredError);
        expect(preGateErr.code).to.equal(503);

        const loadRepository = async () => new MongoMindmapV3MigrationRepository(db);

        await withTempDir(async (dir) => {
            const planPath1 = path.join(dir, 'plan-1.ejson');
            const planPath2 = path.join(dir, 'plan-2.ejson');
            const orphanJsonPath = path.join(dir, 'orphan-school-bank.json');
            const orphanCsvPath = path.join(dir, 'orphan-school-bank.csv');

            // 6. Plan stage: zero writes + deterministic SHA-256 fingerprint + orphan exports
            const hashBeforePlan = await hashDatabaseState(db);
            const planRes1 = await runMindmapMigrateV3Command(
                'plan',
                undefined,
                { out: planPath1, orphanOut: orphanJsonPath, orphanCsv: orphanCsvPath },
                { loadRepository },
            );
            const planRes2 = await runMindmapMigrateV3Command(
                'plan',
                planPath2,
                {},
                { loadRepository },
            );
            const hashAfterPlan = await hashDatabaseState(db);

            expect(hashAfterPlan).to.equal(hashBeforePlan, 'read-only plan must perform zero database writes');
            expect(planRes1.stage).to.equal('plan');
            const fingerprint = planRes1.summary.fingerprint;
            expect(/^[0-9a-f]{64}$/.test(fingerprint)).to.equal(true);
            expect(planRes2.summary.fingerprint).to.equal(fingerprint, 'fingerprint must be deterministic across runs');
            expect(planRes1.summary.blockerCount).to.equal(0);
            expect(planRes1.summary.legacyCleanup.virtualAttributionsCollection).to.deep.equal({
                exists: true,
                count: 2,
                dropOnApply: true,
            });
            expect(planRes1.summary.targetSummary.publicMaps).to.equal(1);
            expect(planRes1.summary.targetSummary.teachersOnlyMaps).to.equal(1);
            expect(planRes1.summary.targetSummary.teacherMaps).to.equal(3);
            expect(planRes1.summary.targetSummary.orphanSchoolBankCount).to.equal(2);
            expect(planRes1.summary.targetSummary.unmappedLegacyPublicCount).to.equal(1);

            // Inspect exported orphan JSON & CSV files
            const orphanJson = JSON.parse(await fs.readFile(orphanJsonPath, 'utf8')) as {
                fingerprint: string;
                count: number;
                problems: Array<{ domainId: string; docId: number; pid: string; title: string; owner: number; reason: string }>;
            };
            expect(orphanJson.fingerprint).to.equal(fingerprint);
            expect(orphanJson.count).to.equal(2);
            expect(orphanJson.problems.map((p) => [p.docId, p.reason])).to.deep.equal([
                [1004, 'no_published_public_node'],
                [1005, 'only_private_nodes'],
            ]);
            const orphanCsv = await fs.readFile(orphanCsvPath, 'utf8');
            expect(orphanCsv).to.include('domainId,docId,pid,title,owner,hidden,sharedBy,sharedAt,previousKnowledgeNodeIds,reason');
            expect(orphanCsv).to.include('system,1004,P1004,游离孤岛校库题,15,true');
            expect(orphanCsv).to.include('system,1005,P1005,仅挂私有节点的校库题,21,true');

            // 7. Fail-closed gate rejections on apply (must make zero DB writes)
            const wrongFingerprint = '0'.repeat(64);
            const badFpErr = (await expectRejection(
                runMindmapMigrateV3Command(
                    'apply',
                    undefined,
                    {
                        plan: planPath1,
                        actor: '2',
                        serviceStopped: true,
                        backupConfirmed: fingerprint,
                        fingerprint: wrongFingerprint,
                        confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fingerprint}`,
                    },
                    { loadRepository },
                ),
            )) as MindmapV3MigrationError;
            expect(badFpErr.code).to.equal('MINDMAP_V3_FINGERPRINT_MISMATCH');

            const noBackupErr = (await expectRejection(
                runMindmapMigrateV3Command(
                    'apply',
                    planPath1,
                    {
                        actor: '2',
                        serviceStopped: true,
                        fingerprint,
                        confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fingerprint}`,
                    },
                    { loadRepository },
                ),
            )) as MindmapV3MigrationError;
            expect(noBackupErr.code).to.equal('MINDMAP_V3_BACKUP_REQUIRED');

            const noStopErr = (await expectRejection(
                runMindmapMigrateV3Command(
                    'apply',
                    planPath1,
                    {
                        actor: '2',
                        backupConfirmed: fingerprint,
                        fingerprint,
                        confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fingerprint}`,
                    },
                    { loadRepository },
                ),
            )) as MindmapV3MigrationError;
            expect(noStopErr.code).to.equal('MINDMAP_V3_SERVICE_RUNNING');

            const badConfirmErr = (await expectRejection(
                runMindmapMigrateV3Command(
                    'apply',
                    planPath1,
                    {
                        actor: '2',
                        serviceStopped: true,
                        backupConfirmed: fingerprint,
                        fingerprint,
                        confirm: 'APPLY:wrong-token',
                    },
                    { loadRepository },
                ),
            )) as MindmapV3MigrationError;
            expect(badConfirmErr.code).to.equal('MINDMAP_V3_CONFIRMATION_REQUIRED');

            // Live DB drift detection: modify a node after plan -> recomputed fingerprint mismatches -> fail closed!
            await db.collection('mindmap.nodes').updateOne({ _id: pubDpId }, { $set: { topic: '被并发篡改的节点' } });
            const driftErr = (await expectRejection(
                runMindmapMigrateV3Command(
                    'apply',
                    planPath1,
                    {
                        actor: '2',
                        serviceStopped: true,
                        backupConfirmed: fingerprint,
                        fingerprint,
                        confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fingerprint}`,
                    },
                    { loadRepository },
                ),
            )) as MindmapV3MigrationError;
            expect(driftErr.code).to.equal('MINDMAP_V3_FINGERPRINT_MISMATCH');
            await db.collection('mindmap.nodes').updateOne({ _id: pubDpId }, { $set: { topic: '动态规划' } });
            expect(await hashDatabaseState(db)).to.equal(hashBeforePlan, 'failed apply attempts must leave DB untouched');

            // 8. Execute full apply with valid gates + backup metadata
            const applyRes = await runMindmapMigrateV3Command(
                'apply',
                undefined,
                {
                    plan: planPath1,
                    actor: '2',
                    serviceStopped: true,
                    backupConfirmed: fingerprint,
                    backupMeta: JSON.stringify({ backupFile: '/backups/krypton-20261229.archive', sha256: 'abc123' }),
                    fingerprint,
                    confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fingerprint}`,
                },
                { loadRepository },
            );
            expect(applyRes.ok).to.equal(true);
            expect(applyRes.applied.counts.publicMapsInserted).to.equal(2);
            expect(applyRes.applied.counts.teacherMapsInserted).to.equal(3);
            expect(applyRes.applied.counts.legacyRootDeleted).to.equal(1);
            expect(applyRes.applied.counts.legacyMapDeleted).to.equal(1);
            expect(applyRes.applied.counts.orphanSchoolBankUnset).to.equal(2);
            expect(applyRes.applied.counts.coursesUpdated).to.equal(5);
            expect(applyRes.applied.counts.coursesDagRemapped).to.equal(1);
            expect(applyRes.applied.counts.virtualAttributionsDropped).to.equal(true);
            expect(applyRes.applied.counts.v3IndexesEnsured).to.equal(MINDMAP_V3_INDEXES.length);

            // 9. Verify stage passes both with plan and standalone
            const verifyWithPlan = await runMindmapMigrateV3Command('verify', undefined, { plan: planPath1 }, { loadRepository });
            expect(verifyWithPlan.ok).to.equal(true);
            expect(verifyWithPlan.verified.ok).to.equal(true);
            expect(verifyWithPlan.verified.counts).to.deep.equal({
                publicMaps: 2,
                teacherMaps: 3,
                nodes: 13,
                problemsChecked: 11,
                schoolBankProblems: 2,
                boundCourses: 5,
                v3IndexesVerified: 8,
            });

            const verifyStandalone = await runMindmapMigrateV3Command('verify', undefined, {}, { loadRepository });
            expect(verifyStandalone.ok).to.equal(true);
            expect(verifyStandalone.verified.ok).to.equal(true);

            // 10. Real packages/krypton-mindmap/src/db.ts assertMindmapSchemaMigrated + ensureIndexes pass cleanly!
            const mindmapDbPost = loadRealMindmapDbModule(db);
            await mindmapDbPost.assertMindmapSchemaMigrated();
            await mindmapDbPost.ensureIndexes();

            // 11. Assert exact post-migration data invariants
            const migratedMaps = await db.collection('mindmap.maps').find({}).toArray();
            expect(migratedMaps.find((m) => m._id.equals(legacyMapId))).to.equal(undefined);
            const pubMap = migratedMaps.find((m) => m.kind === 'public' && m.publicVisibility === 'public');
            const teachersOnlyMap = migratedMaps.find((m) => m.kind === 'public' && m.publicVisibility === 'teachers_only');
            expect(pubMap?.rootNodeId.equals(pubCourseId)).to.equal(true, 'public map preserves original course node _id as rootNodeId');
            expect(teachersOnlyMap?.rootNodeId.equals(hiddenCourseId)).to.equal(true, 'teachers_only map preserves original course node _id as rootNodeId');

            // Descendant IDs preserved on public maps
            const migratedKnapsack = await db.collection('mindmap.nodes').findOne({ _id: pubKnapsackId });
            expect(migratedKnapsack?.mapId.equals(pubMap!._id)).to.equal(true);
            expect(migratedKnapsack?.parentId.equals(pubDpId)).to.equal(true);
            expect(Object.hasOwn(migratedKnapsack!, 'problemIds')).to.equal(false);

            // Private node converted to teacher map with tags: [] and problemDocIds: number[]
            const privTeacherMap = migratedMaps.find((m) => m.kind === 'teacher' && m.domainId === 'system' && m.ownerUid === 21);
            expect(privTeacherMap?.rootNodeId.equals(privCourseId)).to.equal(true);
            const migratedPrivSets = await db.collection('mindmap.nodes').findOne({ _id: privSetsId });
            expect(migratedPrivSets?.mapId.equals(privTeacherMap!._id)).to.equal(true);
            expect(migratedPrivSets?.tags).to.deep.equal([]);
            expect(migratedPrivSets?.problemDocIds).to.deep.equal([1005, 1006]);
            expect(Object.hasOwn(migratedPrivSets!, 'problemIds')).to.equal(false);

            // Cross-domain split teacher maps: domain-a keeps original IDs, domain-b gets cloned IDs + remapped DAG!
            const crossMapA = migratedMaps.find((m) => m.kind === 'teacher' && m.domainId === 'domain-a' && m.ownerUid === 22);
            const crossMapB = migratedMaps.find((m) => m.kind === 'teacher' && m.domainId === 'domain-b' && m.ownerUid === 22);
            expect(crossMapA?.rootNodeId.equals(crossPrivCourseId)).to.equal(true);
            expect(crossMapB?.rootNodeId.equals(crossPrivCourseId)).to.equal(false);
            const courseA = await db.collection('document').findOne({ _id: courseCrossAId });
            const courseB = await db.collection('document').findOne({ _id: courseCrossBId });
            expect(courseA?.mindmapId.equals(crossMapA!._id)).to.equal(true);
            expect(courseB?.mindmapId.equals(crossMapB!._id)).to.equal(true);
            expect(courseA?.dag[0].sourceMindmapNodeId).to.equal(crossPrivLoopId.toHexString());
            expect(courseB?.dag[0].sourceMindmapNodeId).to.not.equal(crossPrivLoopId.toHexString());
            const remappedLoopB = await db.collection('mindmap.nodes').findOne({
                _id: new ObjectId(courseB!.dag[0].sourceMindmapNodeId),
            });
            const remappedArrayB = await db.collection('mindmap.nodes').findOne({
                _id: new ObjectId(courseB!.dag[0].sections[0].sourceMindmapNodeId),
            });
            expect(remappedLoopB?.mapId.equals(crossMapB!._id)).to.equal(true);
            expect(remappedArrayB?.mapId.equals(crossMapB!._id)).to.equal(true);
            expect(remappedArrayB?.problemDocIds).to.deep.equal([2002]);

            // Problem assertions: schoolBank, merged problemIds, tag derivation, non-mindmap source tag preservation, private tag scrubbing
            const p1001 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1001 });
            expect(p1001?.schoolBank?.sharedBy).to.equal(10, 'normal public schoolBank problem keeps schoolBank');
            expect(Object.hasOwn(p1001!, 'knowledgeMapId')).to.equal(false);
            expect(Object.hasOwn(p1001!, 'virtualAttributionId')).to.equal(false);
            expect(p1001?.tag).to.include('2025自命题');

            const p1002 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1002 });
            expect(p1002?.knowledgeNodeIds.map((id: ObjectId) => id.toHexString())).to.deep.equal([pubKnapsackId.toHexString()]);
            expect(p1002?.tag).to.deep.equal(['DP', '背包', 'PAT甲级']);

            const p1003 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1003 });
            expect(p1003?.schoolBank?.sharedBy).to.equal(10, 'hidden/teachers_only problemIds schoolBank keeps schoolBank');
            expect(p1003?.knowledgeNodeIds.map((id: ObjectId) => id.toHexString())).to.deep.equal([hiddenGraphId.toHexString()]);
            expect(p1003?.tag).to.deep.equal(['最短路', '校赛真题']);

            const p1004 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1004 });
            expect(Object.hasOwn(p1004!, 'schoolBank')).to.equal(false, 'orphan schoolBank 1004 must be unset');
            expect(p1004?.tag).to.deep.equal(['零散来源']);

            const p1005 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1005 });
            expect(Object.hasOwn(p1005!, 'schoolBank')).to.equal(false, 'private-only orphan schoolBank 1005 must be unset');
            expect(p1005?.knowledgeNodeIds).to.deep.equal([]);
            expect(p1005?.tag).to.deep.equal(['自命题来源'], 'leaked private tag removed while non-mindmap source tag preserved');

            const p1006 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1006 });
            expect(p1006?.knowledgeNodeIds).to.deep.equal([]);
            expect(p1006?.tag).to.deep.equal(['课堂练习']);

            const p1007 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1007 });
            expect(p1007?.knowledgeNodeIds.map((id: ObjectId) => id.toHexString())).to.deep.equal([pubDpId.toHexString()]);
            expect(p1007?.managedAuthoring.selectedMindmapNodeIds.map((id: ObjectId) => id.toHexString())).to.deep.equal([pubDpId.toHexString()]);
            expect(Object.hasOwn(p1007!, 'knowledgeMapId')).to.equal(false);
            expect(Object.hasOwn(p1007!, 'virtualAttributionId')).to.equal(false);

            const p1008 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 1008 });
            expect(p1008?.hidden).to.equal(false, 'historical unmapped public problem must not be auto-hidden');

            // Virtual attributions dropped, schema marker & oplogs persisted
            const remainingVirtualColls = await db.listCollections({ name: VIRTUAL_ATTRIBUTIONS_COLLECTION }, { nameOnly: true }).toArray();
            expect(remainingVirtualColls).to.have.lengthOf(0);

            const marker = await db.collection('system').findOne({ _id: MINDMAP_V3_MARKER_ID as unknown as ObjectId });
            expect(marker?.value?.schemaVersion).to.equal(3);
            expect(marker?.value?.fingerprint).to.equal(fingerprint);

            const oplogs = await db.collection('oplog').find({}).toArray();
            expect(oplogs.some((o) => o.type === 'migration.mindmap_v3.apply' && o.fingerprint === fingerprint)).to.equal(true);
            expect(oplogs.some((o) => o.type === 'migration.mindmap_v3.unset_orphan_school_bank' && o.count === 2)).to.equal(true);

            // 12. Repeat apply & repeat plan fail closed with ALREADY_MIGRATED and zero writes
            const hashAfterApply = await hashDatabaseState(db);
            const repeatApplyErr = (await expectRejection(
                runMindmapMigrateV3Command(
                    'apply',
                    planPath1,
                    {
                        actor: '2',
                        serviceStopped: true,
                        backupConfirmed: fingerprint,
                        fingerprint,
                        confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fingerprint}`,
                    },
                    { loadRepository },
                ),
            )) as MindmapV3MigrationError;
            expect(repeatApplyErr.code).to.equal('ALREADY_MIGRATED');
            expect(await hashDatabaseState(db)).to.equal(hashAfterApply, 'repeat apply must make zero DB writes');

            const repeatPlanErr = (await expectRejection(
                runMindmapMigrateV3Command('plan', path.join(dir, 'plan-after.ejson'), {}, { loadRepository }),
            )) as MindmapV3MigrationError;
            expect(repeatPlanErr.code).to.equal('ALREADY_MIGRATED');
        });
    });

    it('detects empty/multi-owner private course node conflicts in plan, blocks blind apply, and succeeds after --private-owner-map resolution', async () => {
        const db = client.db('mindmap_v3_private_conflicts');
        await db.dropDatabase();

        const now = new Date('2026-10-01T00:00:00.000Z');
        const legacyMapId = new ObjectId('680000000000000000000001');
        const legacyRootId = new ObjectId('680000000000000000000002');
        const emptyUnboundPrivId = new ObjectId('680000000000000000000011');
        const multiConflictPrivId = new ObjectId('680000000000000000000012');
        const emptyBoundInferredId = new ObjectId('680000000000000000000013');
        const multiCourseTiebreakId = new ObjectId('680000000000000000000014');

        await db.collection('user').insertOne({
            _id: 900 as unknown as ObjectId,
            uname: '算法课程组',
            isVirtual: true,
            priv: 0,
        });

        await db.collection('mindmap.maps').insertOne({
            _id: legacyMapId,
            title: '知识图谱',
            rootNodeId: legacyRootId,
            visibility: 'public',
            layoutDirection: 'RIGHT',
            createdAt: now,
            updatedAt: now,
        });

        await db.collection('mindmap.nodes').insertMany([
            {
                _id: legacyRootId,
                mapId: legacyMapId,
                parentId: null,
                topic: '知识图谱',
                tags: [],
                problemIds: [],
                order: 0,
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: emptyUnboundPrivId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '无主私有导图',
                tags: [],
                problemIds: [],
                order: 10,
                courseVisibility: 'private',
                ownerUids: [],
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: multiConflictPrivId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '多人冲突私有导图',
                tags: [],
                problemIds: [],
                order: 20,
                courseVisibility: 'private',
                ownerUids: [31, 32],
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: emptyBoundInferredId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '空owner但单课绑定',
                tags: [],
                problemIds: [],
                order: 30,
                courseVisibility: 'private',
                ownerUids: [],
                createdAt: now,
                updatedAt: now,
            },
            {
                _id: multiCourseTiebreakId,
                mapId: legacyMapId,
                parentId: legacyRootId,
                topic: '多人owner但单课归属明确',
                tags: [],
                problemIds: [],
                order: 40,
                courseVisibility: 'private',
                ownerUids: [34, 35],
                createdAt: now,
                updatedAt: now,
            },
        ]);

        const c1 = new ObjectId('680000000000000000000101');
        const c2 = new ObjectId('680000000000000000000102');
        await db.collection('document').insertMany([
            {
                _id: c1,
                domainId: 'system',
                docType: 40,
                kind: 'course',
                docId: c1,
                title: '课程33',
                owner: 33,
                knowledgeCourseNodeId: emptyBoundInferredId,
                dag: [],
            },
            {
                _id: c2,
                domainId: 'system',
                docType: 40,
                kind: 'course',
                docId: c2,
                title: '课程34',
                owner: 34,
                knowledgeCourseNodeId: multiCourseTiebreakId,
                dag: [],
            },
        ]);

        const repo = new MongoMindmapV3MigrationRepository(db);
        const blockedPlan = buildMindmapV3MigrationPlan(await repo.snapshot());
        expect(blockedPlan.blockers.map((b) => [b.code, b.nodeId])).to.deep.equal([
            ['PRIVATE_MULTI_OWNER_CONFLICT', multiConflictPrivId.toHexString()],
            ['PRIVATE_OWNER_UNRESOLVABLE', emptyUnboundPrivId.toHexString()],
        ]);
        expect(blockedPlan.warnings.some((w) => w.code === 'PRIVATE_EMPTY_OWNERS_INFERRED_FROM_COURSE')).to.equal(true);
        expect(blockedPlan.warnings.some((w) => w.code === 'PRIVATE_MULTI_OWNER_TIEBROKEN_BY_COURSE')).to.equal(true);

        // Blind apply MUST be blocked
        const blockedApplyErr = (await expectRejection(
            applyMindmapV3MigrationPlan(repo, blockedPlan, {
                actor: 2,
                fingerprint: blockedPlan.fingerprint,
                confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${blockedPlan.fingerprint}`,
                backupConfirmed: true,
                serviceStopped: true,
            }),
        )) as MindmapV3MigrationError;
        expect(blockedApplyErr.code).to.equal('MINDMAP_V3_PLAN_BLOCKED');

        // Virtual account UID in override MUST also be rejected as a blocker
        const virtualOverridePlan = buildMindmapV3MigrationPlan(await repo.snapshot(), {
            privateOwnerOverrides: {
                [emptyUnboundPrivId.toHexString()]: 900,
                [multiConflictPrivId.toHexString()]: 32,
            },
        });
        expect(virtualOverridePlan.blockers.some((b) => b.code === 'TEACHER_MAP_VIRTUAL_OWNER_FORBIDDEN')).to.equal(true);

        // Resolving via CLI --private-owner-map succeeds cleanly end-to-end
        await withTempDir(async (dir) => {
            const overridePath = path.join(dir, 'overrides.json');
            const planPath = path.join(dir, 'resolved-plan.ejson');
            await fs.writeFile(
                overridePath,
                JSON.stringify({
                    [emptyUnboundPrivId.toHexString()]: 41,
                    [multiConflictPrivId.toHexString()]: 32,
                }),
                'utf8',
            );

            const loadRepository = async () => new MongoMindmapV3MigrationRepository(db);
            const planOut = await runMindmapMigrateV3Command(
                'plan',
                planPath,
                { privateOwnerMap: overridePath },
                { loadRepository },
            );
            expect(planOut.summary.blockerCount).to.equal(0);

            const fp = planOut.summary.fingerprint;
            const applyOut = await runMindmapMigrateV3Command(
                'apply',
                planPath,
                {
                    actor: '2',
                    serviceStopped: true,
                    backupConfirmed: fp,
                    fingerprint: fp,
                    confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fp}`,
                },
                { loadRepository },
            );
            expect(applyOut.applied.counts.teacherMapsInserted).to.equal(4);

            const verifyOut = await runMindmapMigrateV3Command('verify', planPath, {}, { loadRepository });
            expect(verifyOut.verified.ok).to.equal(true);

            const teacherMaps = await db.collection('mindmap.maps').find({ kind: 'teacher' }).toArray();
            const ownerByRoot = new Map(teacherMaps.map((m) => [m.rootNodeId.toHexString(), m.ownerUid]));
            expect(ownerByRoot.get(emptyUnboundPrivId.toHexString())).to.equal(41);
            expect(ownerByRoot.get(multiConflictPrivId.toHexString())).to.equal(32);
            expect(ownerByRoot.get(emptyBoundInferredId.toHexString())).to.equal(33);
            expect(ownerByRoot.get(multiCourseTiebreakId.toHexString())).to.equal(34);
        });
    });

    it('registers mindmap:migrate-v3 in bin/commands.ts and wires CAC command flags', async () => {
        const source = await fs.readFile(commandsFilename, 'utf8');
        expect(source).to.match(/require\(\s*['"]\.\.\/src\/commands\/mindmap-migrate-v3['"]\s*\)\s*\.register\(\s*cli\s*\)/);

        const cli = cac();
        registerCommand(cli, {
            loadRepository: async () => {
                throw new Error('should not be invoked during parse');
            },
        });
        cli.parse(['node', 'hydrooj', 'mindmap:migrate-v3', 'verify'], { run: false });
        expect(cli.matchedCommandName).to.equal('mindmap:migrate-v3');
    });

    it('verify fails closed on orphan schoolBank, teacher-node problem ref, orphan course mindmapId, missing v3 index, legacy field, or parent cycle; tampered plan is rejected', async () => {
        const db = client.db('mindmap_v3_verify_negative');
        await db.dropDatabase();

        const now = new Date('2026-10-01T00:00:00.000Z');
        const legacyMapId = new ObjectId('690000000000000000000001');
        const legacyRootId = new ObjectId('690000000000000000000002');
        const pubId = new ObjectId('690000000000000000000010');
        const pubChildId = new ObjectId('690000000000000000000011');
        const privId = new ObjectId('690000000000000000000020');
        const privChildId = new ObjectId('690000000000000000000021');
        const courseId = new ObjectId('690000000000000000000101');

        await db.collection('mindmap.maps').insertOne({
            _id: legacyMapId,
            title: '知识图谱',
            rootNodeId: legacyRootId,
            visibility: 'public',
            layoutDirection: 'RIGHT',
            createdAt: now,
            updatedAt: now,
        });
        await db.collection('mindmap.nodes').insertMany([
            { _id: legacyRootId, mapId: legacyMapId, parentId: null, topic: '知识图谱', tags: [], problemIds: [], order: 0, createdAt: now, updatedAt: now },
            { _id: pubId, mapId: legacyMapId, parentId: legacyRootId, topic: '公共课', tags: [], problemIds: [], order: 10, courseVisibility: 'public', ownerUids: [10], createdAt: now, updatedAt: now },
            { _id: pubChildId, mapId: legacyMapId, parentId: pubId, topic: '基础', tags: ['基础'], problemIds: [], order: 10, createdAt: now, updatedAt: now },
            { _id: privId, mapId: legacyMapId, parentId: legacyRootId, topic: '私课', tags: [], problemIds: [], order: 20, courseVisibility: 'private', ownerUids: [20], createdAt: now, updatedAt: now },
            { _id: privChildId, mapId: legacyMapId, parentId: privId, topic: '私节点', tags: [], problemIds: [], order: 10, createdAt: now, updatedAt: now },
        ]);
        await db.collection('document').insertMany([
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 501,
                pid: 'P501',
                title: '正常题',
                owner: 10,
                hidden: true,
                // Deliberately insert sharedAt before sharedBy to test key-order-independent schoolBank CAS!
                schoolBank: { sharedAt: now, sharedBy: 10 },
                knowledgeNodeIds: [pubChildId],
                tag: ['基础'],
            },
            {
                _id: courseId,
                domainId: 'system',
                docType: 40,
                kind: 'course',
                docId: courseId,
                title: '测试课程',
                owner: 10,
                knowledgeCourseNodeId: pubId,
                dag: [],
            },
        ]);

        const loadRepository = async () => new MongoMindmapV3MigrationRepository(db);

        await withTempDir(async (dir) => {
            const planPath = path.join(dir, 'plan.ejson');
            const planRes = await runMindmapMigrateV3Command('plan', planPath, {}, { loadRepository });
            const fp = planRes.summary.fingerprint;

            // Tamper with plan file -> must fail closed with MINDMAP_V3_PLAN_TAMPERED
            const tamperedPath = path.join(dir, 'tampered.ejson');
            const rawPlan = JSON.parse(await fs.readFile(planPath, 'utf8')) as Record<string, unknown>;
            rawPlan.orphanSchoolBankProblems = [{ domainId: 'fake', docId: 999 }];
            await fs.writeFile(tamperedPath, JSON.stringify(rawPlan), 'utf8');
            const tamperErr = (await expectRejection(
                runMindmapMigrateV3Command(
                    'apply',
                    tamperedPath,
                    { actor: '2', serviceStopped: true, backupConfirmed: fp, fingerprint: fp, confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fp}` },
                    { loadRepository },
                ),
            )) as MindmapV3MigrationError;
            expect(tamperErr.code).to.equal('MINDMAP_V3_PLAN_TAMPERED');

            // Apply valid plan cleanly
            await runMindmapMigrateV3Command(
                'apply',
                planPath,
                { actor: '2', serviceStopped: true, backupConfirmed: fp, fingerprint: fp, confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fp}` },
                { loadRepository },
            );
            expect((await runMindmapMigrateV3Command('verify', planPath, {}, { loadRepository })).verified.ok).to.equal(true);

            // Inject 6 independent corruptions and confirm verify catches every one of them
            // 1. Orphan schoolBank problem
            const orphanId = new ObjectId();
            await db.collection('document').insertOne({
                _id: orphanId,
                domainId: 'system',
                docType: 10,
                docId: 502,
                pid: 'P502',
                title: '后注入孤岛',
                owner: 10,
                hidden: true,
                schoolBank: { sharedBy: 10, sharedAt: now },
                knowledgeNodeIds: [],
                tag: [],
            });
            const err1 = (await expectRejection(runMindmapMigrateV3Command('verify', undefined, {}, { loadRepository }))) as MindmapV3MigrationError;
            expect(err1.code).to.equal('MINDMAP_V3_VERIFY_FAILED');
            expect(err1.issues.some((i) => i.includes('schoolBank problem system/502'))).to.equal(true);
            await db.collection('document').deleteOne({ _id: orphanId });

            // 2. ProblemDoc.knowledgeNodeIds pointing to a teacher node
            await db.collection('document').updateOne(
                { domainId: 'system', docType: 10, docId: 501 },
                { $push: { knowledgeNodeIds: privChildId } as any },
            );
            const err2 = (await expectRejection(runMindmapMigrateV3Command('verify', undefined, {}, { loadRepository }))) as MindmapV3MigrationError;
            expect(err2.issues.some((i) => i.includes('references non-public node'))).to.equal(true);
            await db.collection('document').updateOne(
                { domainId: 'system', docType: 10, docId: 501 },
                { $set: { knowledgeNodeIds: [pubChildId] } },
            );

            // 3. Orphan TrainingDoc.mindmapId
            const savedCourse = await db.collection('document').findOne({ _id: courseId });
            await db.collection('document').updateOne({ _id: courseId }, { $set: { mindmapId: new ObjectId() } });
            const err3 = (await expectRejection(runMindmapMigrateV3Command('verify', undefined, {}, { loadRepository }))) as MindmapV3MigrationError;
            expect(err3.issues.some((i) => i.includes('mindmapId') && i.includes('does not exist'))).to.equal(true);
            await db.collection('document').updateOne({ _id: courseId }, { $set: { mindmapId: savedCourse!.mindmapId } });

            // 4. Missing v3 index
            await db.collection('mindmap.nodes').dropIndex('mindmap_nodes_problem_doc_ids');
            const err4 = (await expectRejection(runMindmapMigrateV3Command('verify', undefined, {}, { loadRepository }))) as MindmapV3MigrationError;
            expect(err4.issues.some((i) => i.includes('missing v3 index mindmap.nodes.mindmap_nodes_problem_doc_ids'))).to.equal(true);
            await db.collection('mindmap.nodes').createIndex({ mapId: 1, problemDocIds: 1 }, { name: 'mindmap_nodes_problem_doc_ids' });

            // 5. Re-introduced legacy field on node
            await db.collection('mindmap.nodes').updateOne({ _id: pubChildId }, { $set: { courseVisibility: 'public' } });
            const err5 = (await expectRejection(runMindmapMigrateV3Command('verify', undefined, {}, { loadRepository }))) as MindmapV3MigrationError;
            expect(err5.issues.some((i) => i.includes('still has legacy field courseVisibility'))).to.equal(true);
            await db.collection('mindmap.nodes').updateOne({ _id: pubChildId }, { $unset: { courseVisibility: '' } });

            // 6. Parent cycle on nodes
            await db.collection('mindmap.nodes').updateOne({ _id: pubChildId }, { $set: { parentId: pubChildId } });
            const err6 = (await expectRejection(runMindmapMigrateV3Command('verify', undefined, {}, { loadRepository }))) as MindmapV3MigrationError;
            expect(err6.issues.some((i) => i.includes('unreachable/cyclic'))).to.equal(true);
            await db.collection('mindmap.nodes').updateOne({ _id: pubChildId }, { $set: { parentId: pubId } });

            // Restored DB passes verify again
            expect((await runMindmapMigrateV3Command('verify', planPath, {}, { loadRepository })).verified.ok).to.equal(true);

            // Simulate Step 6-10 interrupted half-migrated state (system v3 marker absent while v3 maps/nodes exist) -> assertMindmapSchemaMigrated fails closed with 503!
            const savedMarker = await db.collection('system').findOne({ _id: MINDMAP_V3_MARKER_ID as unknown as ObjectId });
            await db.collection('system').deleteOne({ _id: MINDMAP_V3_MARKER_ID as unknown as ObjectId });
            const mindmapDbHalf = loadRealMindmapDbModule(db);
            const halfMigratedErr = (await expectRejection(mindmapDbHalf.assertMindmapSchemaMigrated())) as Error & { code?: number };
            expect(halfMigratedErr).to.be.instanceOf(mindmapDbHalf.MindmapMigrationRequiredError);
            expect(halfMigratedErr.code).to.equal(503);
            await db.collection('system').insertOne(savedMarker!);
            await mindmapDbHalf.assertMindmapSchemaMigrated();
        });
    });

    it('infers non-system domain for unbound private nodes, blocks ambiguous/conflicting private problem domains, and unions managed problem dual node lists', async () => {
        const db = client.db('mindmap_v3_non_system_private_and_managed_union');
        await db.dropDatabase();

        const now = new Date('2026-10-01T00:00:00.000Z');
        const legacyMapId = new ObjectId('6a0000000000000000000001');
        const legacyRootId = new ObjectId('6a0000000000000000000002');

        const pubCourseId = new ObjectId('6a0000000000000000000010');
        const pubNodeA = new ObjectId('6a0000000000000000000011');
        const pubNodeB = new ObjectId('6a0000000000000000000012');

        // Unbound private node whose problems exist solely in non-system domain "cauc"
        const caucPrivId = new ObjectId('6a0000000000000000000020');
        const caucPrivChildId = new ObjectId('6a0000000000000000000021');

        // Private node bound to system course, but with cauc problems -> blocker PRIVATE_NODE_DOMAIN_CONFLICT
        const conflictPrivId = new ObjectId('6a0000000000000000000030');
        const conflictPrivChildId = new ObjectId('6a0000000000000000000031');

        // Unbound private node with problems in BOTH system and cauc -> blocker PRIVATE_NODE_DOMAIN_AMBIGUOUS
        const multiDomPrivId = new ObjectId('6a0000000000000000000040');
        const multiDomPrivChildId = new ObjectId('6a0000000000000000000041');

        const systemCourseId = new ObjectId('6a0000000000000000000101');

        await db.collection('mindmap.maps').insertOne({
            _id: legacyMapId,
            title: '知识图谱',
            rootNodeId: legacyRootId,
            visibility: 'public',
            layoutDirection: 'RIGHT',
            createdAt: now,
            updatedAt: now,
        });
        await db.collection('mindmap.nodes').insertMany([
            { _id: legacyRootId, mapId: legacyMapId, parentId: null, topic: '知识图谱', tags: [], problemIds: [], order: 0, createdAt: now, updatedAt: now },
            { _id: pubCourseId, mapId: legacyMapId, parentId: legacyRootId, topic: '公共算法', tags: [], problemIds: [], order: 10, courseVisibility: 'public', ownerUids: [10], createdAt: now, updatedAt: now },
            { _id: pubNodeA, mapId: legacyMapId, parentId: pubCourseId, topic: '图论', tags: ['图论'], problemIds: [], order: 10, createdAt: now, updatedAt: now },
            { _id: pubNodeB, mapId: legacyMapId, parentId: pubCourseId, topic: '数论', tags: ['数论'], problemIds: [], order: 20, createdAt: now, updatedAt: now },
            { _id: caucPrivId, mapId: legacyMapId, parentId: legacyRootId, topic: 'CAUC未绑课私图', tags: [], problemIds: [], order: 20, courseVisibility: 'private', ownerUids: [51], createdAt: now, updatedAt: now },
            { _id: caucPrivChildId, mapId: legacyMapId, parentId: caucPrivId, topic: 'CAUC子节', tags: ['私密标签'], problemIds: ['3002'], order: 10, createdAt: now, updatedAt: now },
            { _id: conflictPrivId, mapId: legacyMapId, parentId: legacyRootId, topic: '冲突域私图', tags: [], problemIds: [], order: 30, courseVisibility: 'private', ownerUids: [52], createdAt: now, updatedAt: now },
            { _id: conflictPrivChildId, mapId: legacyMapId, parentId: conflictPrivId, topic: '冲突子节', tags: [], problemIds: [], order: 10, createdAt: now, updatedAt: now },
            { _id: multiDomPrivId, mapId: legacyMapId, parentId: legacyRootId, topic: '多域未绑课私图', tags: [], problemIds: [], order: 40, courseVisibility: 'private', ownerUids: [53], createdAt: now, updatedAt: now },
            { _id: multiDomPrivChildId, mapId: legacyMapId, parentId: multiDomPrivId, topic: '多域子节', tags: [], problemIds: [], order: 10, createdAt: now, updatedAt: now },
        ]);

        await db.collection('document').insertMany([
            // Managed problem with mismatched knowledgeNodeIds ([pubNodeA]) vs managedAuthoring.selectedMindmapNodeIds ([pubNodeA, pubNodeB])
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 3000,
                pid: 'P3000',
                title: '托管双拷贝差异题',
                owner: 10,
                hidden: false,
                authoringMode: 'managed',
                knowledgeMapId: legacyMapId,
                knowledgeNodeIds: [pubNodeA],
                managedAuthoring: { selectedMindmapNodeIds: [pubNodeA, pubNodeB] },
                tag: ['图论', '自命题'],
            },
            // CAUC problems on unbound caucPrivChildId (one via knowledgeNodeIds, one via legacy problemIds)
            {
                _id: new ObjectId(),
                domainId: 'cauc',
                docType: 10,
                docId: 3001,
                pid: 'C3001',
                title: 'CAUC挂题1',
                owner: 51,
                hidden: true,
                knowledgeNodeIds: [caucPrivChildId],
                tag: ['私密标签', 'CAUC'],
            },
            {
                _id: new ObjectId(),
                domainId: 'cauc',
                docType: 10,
                docId: 3002,
                pid: 'C3002',
                title: 'CAUC收录题2',
                owner: 51,
                hidden: true,
                knowledgeNodeIds: [],
                tag: [],
            },
            // Cross-domain conflict: cauc problem mounted on conflictPrivChildId while bound course is in system
            {
                _id: new ObjectId(),
                domainId: 'cauc',
                docType: 10,
                docId: 3003,
                pid: 'C3003',
                title: '冲突域CAUC题',
                owner: 52,
                hidden: true,
                knowledgeNodeIds: [conflictPrivChildId],
                tag: [],
            },
            // Multi-domain unbound: problems in BOTH system and cauc on multiDomPrivChildId
            {
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: 3004,
                pid: 'P3004',
                title: '多域system题',
                owner: 53,
                hidden: true,
                knowledgeNodeIds: [multiDomPrivChildId],
                tag: [],
            },
            {
                _id: new ObjectId(),
                domainId: 'cauc',
                docType: 10,
                docId: 3005,
                pid: 'C3005',
                title: '多域cauc题',
                owner: 53,
                hidden: true,
                knowledgeNodeIds: [multiDomPrivChildId],
                tag: [],
            },
            // Course in system bound to conflictPrivId
            {
                _id: systemCourseId,
                domainId: 'system',
                docType: 40,
                kind: 'course',
                docId: systemCourseId,
                title: 'system绑定课',
                owner: 52,
                knowledgeCourseNodeId: conflictPrivId,
                dag: [],
            },
        ]);

        const repo = new MongoMindmapV3MigrationRepository(db);
        const blockedPlan = buildMindmapV3MigrationPlan(await repo.snapshot());
        // 1. Conflicting bound-course vs problem domain AND multi-domain unbound node produce explicit blockers!
        expect(blockedPlan.blockers.map((b) => [b.code, b.nodeId])).to.deep.equal([
            ['PRIVATE_NODE_DOMAIN_AMBIGUOUS', multiDomPrivId.toHexString()],
            ['PRIVATE_NODE_DOMAIN_CONFLICT', conflictPrivId.toHexString()],
        ]);
        // 2. Unbound single-non-system-domain private node (caucPrivId) cleanly infers domain "cauc"!
        expect(blockedPlan.warnings.some((w) => w.code === 'PRIVATE_NODE_DOMAIN_INFERRED_FROM_PROBLEMS' && w.nodeId === caucPrivId.toHexString() && w.domainId === 'cauc')).to.equal(true);
        const caucResolution = blockedPlan.privateNodeResolutions.find((r) => r.sourceNodeId === caucPrivId.toHexString());
        expect(caucResolution?.domainId).to.equal('cauc');

        // Remove the two conflicting private subtrees so the clean plan can apply and verify end-to-end
        await db.collection('mindmap.nodes').deleteMany({
            _id: { $in: [conflictPrivId, conflictPrivChildId, multiDomPrivId, multiDomPrivChildId] },
        });
        await db.collection('document').deleteMany({
            _id: systemCourseId,
        });
        await db.collection('document').deleteMany({
            docType: 10,
            docId: { $in: [3003, 3004, 3005] },
        });

        const loadRepository = async () => new MongoMindmapV3MigrationRepository(db);
        await withTempDir(async (dir) => {
            const planPath = path.join(dir, 'clean-plan.ejson');
            const planRes = await runMindmapMigrateV3Command('plan', planPath, {}, { loadRepository });
            expect(planRes.summary.blockerCount).to.equal(0);
            const fp = planRes.summary.fingerprint;

            await runMindmapMigrateV3Command(
                'apply',
                planPath,
                {
                    actor: '2',
                    serviceStopped: true,
                    backupConfirmed: fp,
                    fingerprint: fp,
                    confirm: `${MINDMAP_V3_CONFIRM_PREFIX}${fp}`,
                },
                { loadRepository },
            );
            const verifyRes = await runMindmapMigrateV3Command('verify', planPath, {}, { loadRepository });
            expect(verifyRes.verified.ok).to.equal(true);

            // Verify CAUC teacher map landed in domain "cauc" with BOTH 3001 (knowledgeNodeIds) and 3002 (legacy problemIds)!
            const caucMap = await db.collection('mindmap.maps').findOne({ kind: 'teacher', ownerUid: 51 });
            expect(caucMap?.domainId).to.equal('cauc');
            const caucChild = await db.collection('mindmap.nodes').findOne({ _id: caucPrivChildId });
            expect(caucChild?.mapId.equals(caucMap!._id)).to.equal(true);
            expect(caucChild?.problemDocIds).to.have.members([3001, 3002]);

            // Verify managed problem 3000 preserved union [pubNodeA, pubNodeB] in BOTH fields and derived BOTH tags!
            const p3000 = await db.collection('document').findOne({ domainId: 'system', docType: 10, docId: 3000 });
            expect(p3000?.knowledgeNodeIds.map((id: ObjectId) => id.toHexString())).to.have.members([
                pubNodeA.toHexString(),
                pubNodeB.toHexString(),
            ]);
            expect(p3000?.managedAuthoring.selectedMindmapNodeIds.map((id: ObjectId) => id.toHexString())).to.have.members([
                pubNodeA.toHexString(),
                pubNodeB.toHexString(),
            ]);
            expect(p3000?.tag).to.have.members(['图论', '数论', '自命题']);
        });
    });
});
