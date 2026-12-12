import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { expect } from 'chai';
import { type Collection, type Db, type IndexDescription, MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongoServer: MongoMemoryServer | null = null;
let mongodProc: ChildProcess | null = null;
let mongodTmpDir: string | null = null;
let client: MongoClient;
let database: Db;

async function startMongo(): Promise<string> {
    const candidates = ['/opt/homebrew/bin/mongod', '/usr/local/bin/mongod', '/usr/bin/mongod'];
    const mongodBin = candidates.find((candidate) => fs.existsSync(candidate));
    if (!mongodBin) {
        mongoServer = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        return mongoServer.getUri();
    }
    mongodTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-batch3-idx-'));
    const port = 27920 + Math.floor(Math.random() * 500);
    mongodProc = spawn(mongodBin, [
        '--dbpath', mongodTmpDir,
        '--port', String(port),
        '--bind_ip', '127.0.0.1',
        '--quiet',
        '--logpath', path.join(mongodTmpDir, 'mongod.log'),
    ]);
    const uri = `mongodb://127.0.0.1:${port}/batch3_indexes`;
    for (let i = 0; i < 50; i++) {
        const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 300 });
        try {
            await probe.connect();
            await probe.db().command({ ping: 1 });
            await probe.close();
            return uri;
        } catch {
            await probe.close().catch(() => {});
            await new Promise((r) => setTimeout(r, 150));
        }
    }
    throw new Error('Failed to start local mongod for index verification');
}

function planStages(plan: any): string {
    const stages: string[] = [];
    function walk(node: any) {
        if (!node || typeof node !== 'object') return;
        if (node.stage) stages.push(node.indexName ? `${node.stage}(${node.indexName})` : node.stage);
        if (node.inputStage) walk(node.inputStage);
        if (Array.isArray(node.inputStages)) node.inputStages.forEach(walk);
        if (node.queryPlan) walk(node.queryPlan);
    }
    walk(plan?.queryPlanner?.winningPlan);
    return stages.join(' <- ');
}

function loadWithMockedDeps<T>(filePath: string, resolver: (request: string, parentFilename: string) => unknown): T {
    const resolvedTarget = require.resolve(filePath);
    const mod = Module as typeof Module & {
        _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    };
    const originalLoad = mod._load;
    const savedEntries = new Map<string, NodeModule | undefined>();
    const deleteKey = (key: string) => {
        if (!savedEntries.has(key)) savedEntries.set(key, require.cache[key]);
        delete require.cache[key];
    };
    deleteKey(resolvedTarget);
    mod._load = function mockLoad(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        const parentFile = parent?.filename || '';
        const mocked = resolver(request, parentFile);
        if (mocked !== undefined) return mocked;
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require(resolvedTarget) as T;
    } finally {
        mod._load = originalLoad;
        delete require.cache[resolvedTarget];
        for (const [key, prev] of savedEntries) {
            if (prev) require.cache[key] = prev;
            else delete require.cache[key];
        }
    }
}

describe('Batch 3 MongoDB indexes creation and query plans', () => {
    const prevInstance = process.env.NODE_APP_INSTANCE;

    before(async () => {
        const uri = await startMongo();
        client = new MongoClient(uri);
        await client.connect();
        database = client.db('batch3_indexes');
    });

    after(async () => {
        if (prevInstance === undefined) delete process.env.NODE_APP_INSTANCE;
        else process.env.NODE_APP_INSTANCE = prevInstance;
        if (client) await client.close().catch(() => {});
        if (mongoServer) await mongoServer.stop();
        if (mongodProc) {
            mongodProc.kill('SIGTERM');
            await new Promise((resolve) => mongodProc!.once('exit', resolve));
        }
        if (mongodTmpDir) fs.rmSync(mongodTmpDir, { recursive: true, force: true });
    });

    it('creates all 29 new indexes cleanly via the real model/plugin initializers and serves every hot query with IXSCAN', async () => {
        process.env.NODE_APP_INSTANCE = '0';
        (global as any).Hydro = { model: {} };

        const dbFailures: string[] = [];
        const dbShim = {
            collection: (name: string) => {
                const real = database.collection(name);
                if (name !== 'event') return real;
                return new Proxy(real, {
                    get(target, prop, receiver) {
                        if (prop === 'watch') {
                            return () => new EventEmitter();
                        }
                        return Reflect.get(target, prop, receiver);
                    },
                });
            },
            async clearIndexes<T>(coll: Collection<T>, dropNames: string[] = []) {
                let existed: any[] = [];
                try { existed = await coll.listIndexes().toArray(); } catch {}
                for (const name of dropNames) {
                    if (existed.some((idx) => idx.name === name)) await coll.dropIndex(name);
                }
            },
            async ensureIndexes<T>(coll: Collection<T>, ...args: IndexDescription[]) {
                let existed: any[] = [];
                try { existed = await coll.listIndexes().toArray(); } catch {}
                for (const index of args) {
                    const hit = existed.find((t) => t.name === index.name || JSON.stringify(t.key) === JSON.stringify(index.key));
                    if (!hit) {
                        try {
                            await coll.createIndexes([{ ...index, background: true }]);
                        } catch (error) {
                            dbFailures.push(`${coll.collectionName}.${index.name}: ${String(error)}`);
                        }
                    }
                }
            },
        };

        const fakeBus = { on() {}, broadcast() {}, parallel: async () => {} };
        const noopCtx = {
            db: dbShim,
            on() {},
            interval() {},
            mixin() {},
        };
        const commonMocks = (request: string, parentFile: string) => {
            if (request === '../service/db' || request.endsWith('/service/db')) return dbShim;
            if (request === '../service/bus' || request.endsWith('/service/bus')) return fakeBus;
            if (request === '../utils') return { ArgMethod: () => {}, Time: { getObjectID: () => new ObjectId() }, buildProjection: (f: any) => f };
            if (request === './domain-lifecycle-boundary' || request === '../model/domain-lifecycle-boundary') {
                return { settleDomainCleanupOperations: async () => {}, withDomainLifecycleDeletion: async (_d: any, fn: any) => fn() };
            }
            if (request === 'hydrooj' && parentFile.endsWith('/krypton-mindmap/src/error.ts')) return require('@hydrooj/framework');
            if (request === 'hydrooj') return { db: dbShim, ObjectId };
            if (parentFile.endsWith('/model/record.ts')) {
                if (request === './practice-integrity') return { assertTrustedPracticeContextBinding() {} };
                if (request === '../lib/problem-config') return {};
                if (request === '../lib/set-participant-boundary') return {};
                if (request === '../lib/set-problem-fact') return {};
                if (request === './contest-team-gate') return {};
                if (request === './domain' || request === './message' || request === './problem' || request === './system' || request === './task') return {};
            }
            if (parentFile.endsWith('/model/domain.ts') && request === './user') {
                return { default: {}, deleteUserCache() {} };
            }
            return undefined;
        };

        const docMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
            path.resolve(__dirname, '../src/model/document.ts'),
            commonMocks,
        );
        const recMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
            path.resolve(__dirname, '../src/model/record.ts'),
            commonMocks,
        );
        const domMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
            path.resolve(__dirname, '../src/model/domain.ts'),
            commonMocks,
        );
        const taskMod = loadWithMockedDeps<{ apply: (ctx: any) => Promise<void> }>(
            path.resolve(__dirname, '../src/model/task.ts'),
            commonMocks,
        );
        const { PracticeIntegrityService } = loadWithMockedDeps<{
            PracticeIntegrityService: new (opts: { revisions: Collection<any>; contexts: Collection<any> }) => {
                ensureIndexes: () => Promise<void>;
            };
        }>(path.resolve(__dirname, '../src/model/practice-integrity.ts'), commonMocks);
        const mindmapDb = loadWithMockedDeps<{ ensureIndexes: () => Promise<void> }>(
            path.resolve(__dirname, '../../krypton-mindmap/src/db.ts'),
            commonMocks,
        );
        const collectDb = loadWithMockedDeps<{ ensureIndexes: () => Promise<void> }>(
            path.resolve(__dirname, '../../krypton-collect/src/db.ts'),
            commonMocks,
        );
        const extRatingDb = loadWithMockedDeps<{ ensureIndexes: () => Promise<void> }>(
            path.resolve(__dirname, '../../krypton-external-rating/src/db.ts'),
            commonMocks,
        );
        const rankboardDb = loadWithMockedDeps<{ ensureIndexes: () => Promise<void> }>(
            path.resolve(__dirname, '../../krypton-rankboard/src/db.ts'),
            commonMocks,
        );

        await Promise.all([
            docMod.apply(noopCtx),
            recMod.apply(noopCtx),
            domMod.apply(noopCtx),
            taskMod.apply(noopCtx),
            new PracticeIntegrityService({
                revisions: database.collection('practice.integrityRevisions'),
                contexts: database.collection('practice.contexts'),
            }).ensureIndexes(),
            mindmapDb.ensureIndexes(),
            collectDb.ensureIndexes(),
            extRatingDb.ensureIndexes(),
            rankboardDb.ensureIndexes(),
        ]);

        expect(dbFailures).to.deep.equal([]);

        // Verify expected index names exist in MongoDB
        const indexNames = async (collName: string) =>
            new Set((await database.collection(collName).indexes()).map((idx) => idx.name));

        const docIdx = await indexNames('document');
        for (const expected of [
            'problemAclMutationLockUid', 'maintainer', 'problemTag', 'problemPidNamespace',
            'problemKnowledgeNode', 'problemSelectedMindmapNode', 'contestClientRequired',
            'contestVigilEnabled', 'contestBeginAt', 'contestEndAt',
            'trainingKnowledgeCourseNode', 'trainingProblemSetRef',
        ]) {
            expect(docIdx.has(expected), `missing document index ${expected}`).to.equal(true);
        }
        expect(docIdx.has('tag')).to.equal(false);
        expect(docIdx.has('hidden')).to.equal(false);

        const docStatusIdx = await indexNames('document.status');
        expect(docStatusIdx.has('userProblemStatus')).to.equal(true);
        expect(docStatusIdx.has('userContestAttend')).to.equal(true);

        const recIdx = await indexNames('record');
        expect(recIdx.has('userRecent')).to.equal(true);
        expect(recIdx.has('domainRecent')).to.equal(true);
        expect(recIdx.has('uidRecent')).to.equal(true);

        const domUserIdx = await indexNames('domain.user');
        expect(domUserIdx.has('uidJoin')).to.equal(true);
        expect(domUserIdx.has('domainJoinUid')).to.equal(true);
        expect(domUserIdx.has('domainRoleJoin')).to.equal(true);

        expect((await indexNames('task')).has('taskTypePriority')).to.equal(true);
        expect((await indexNames('practice.integrityRevisions')).has('practiceIntegrityDomainPublished')).to.equal(true);
        expect((await indexNames('mindmap.nodes')).has('mindmap_legacy_course_pins')).to.equal(true);

        // Seed realistic documents so the planner selects indexes instead of small-collection COLLSCAN
        const nodeId = new ObjectId();
        const setId = new ObjectId();
        const now = new Date();
        await database.collection('document').insertMany([
            ...Array.from({ length: 120 }, (_, i) => ({
                domainId: 'system', docType: 10, docId: i + 1, owner: (i % 6) + 1,
                tag: ['dp', `t${i % 8}`], pidNamespaceId: 'p5',
                knowledgeNodeIds: i < 2 ? [nodeId] : [new ObjectId()],
                ...(i === 1 ? { managedAuthoring: { selectedMindmapNodeIds: [nodeId] } } : {}),
                ...(i === 0 ? { aclMutationLocks: [{ uid: 42, requestId: 'req-1' }] } : {}),
            })),
            ...Array.from({ length: 120 }, (_, i) => ({
                domainId: 'system', docType: 30, docId: new ObjectId(), owner: (i % 10) + 1,
                ...(i < 2 ? { maintainer: [42] } : {}),
                ...(i === 0 ? { entryMode: 'client_required', vigilEnabled: true } : {}),
                beginAt: new Date(now.getTime() - i * 60_000),
                endAt: new Date(now.getTime() + (2 - i) * 60_000),
            })),
            ...Array.from({ length: 120 }, (_, i) => ({
                domainId: 'system', docType: 40, docId: new ObjectId(), kind: 'course', owner: (i % 10) + 1,
                ...(i < 2 ? { maintainer: [42] } : {}),
                ...(i < 2 ? { knowledgeCourseNodeId: nodeId } : {}),
                dag: [{ _id: 1, problemSetId: i < 2 ? setId : new ObjectId(), pids: [1, 2] }],
            })),
        ]);
        await database.collection('record').insertMany(
            Array.from({ length: 100 }, (_, i) => ({ domainId: 'system', uid: (i % 10) + 1, pid: i + 1, contest: setId, status: 1 })),
        );
        await database.collection('domain.user').insertMany(
            Array.from({ length: 100 }, (_, i) => ({ domainId: 'system', uid: i + 1, join: i % 2 === 0, role: i % 3 === 0 ? 'teacher' : 'default' })),
        );

        const checks: Array<[string, any]> = [
            [
                'aclMutationLocks.uid',
                await database.collection('document').find({ domainId: 'system', docType: 10, 'aclMutationLocks.uid': 42 }).explain('executionStats'),
            ],
            [
                'contest $or owner/maintainer',
                await database.collection('document').find({ domainId: 'system', docType: 30, $or: [{ owner: 42 }, { maintainer: 42 }] }).explain('executionStats'),
            ],
            [
                'course $or owner/maintainer',
                await database.collection('document').find({ domainId: 'system', docType: 40, kind: 'course', $or: [{ owner: 42 }, { maintainer: 42 }] }).explain('executionStats'),
            ],
            [
                'lockout client_required',
                await database.collection('document').find({
                    domainId: 'system', docType: 30, entryMode: 'client_required',
                    beginAt: { $lte: new Date(now.getTime() + 86_400_000) },
                    endAt: { $gte: new Date(now.getTime() - 86_400_000) },
                }).explain('executionStats'),
            ],
            [
                'mindmap referencing problems',
                await database.collection('document').find({
                    docType: 10,
                    $or: [{ knowledgeNodeIds: { $in: [nodeId] } }, { 'managedAuthoring.selectedMindmapNodeIds': { $in: [nodeId] } }],
                }).explain('executionStats'),
            ],
            [
                'record user heatmap covered scan',
                await database.collection('record').find({
                    domainId: 'system', uid: 1, _id: { $gte: ObjectId.createFromTime(Math.floor(Date.now() / 1000) - 3600) },
                }).project({ _id: 1 }).explain('executionStats'),
            ],
            [
                'domain.user dict by uid',
                await database.collection('domain.user').find({ uid: 1, join: true }).explain('executionStats'),
            ],
            [
                'domain.user ranking members',
                await database.collection('domain.user').find({ domainId: 'system', uid: { $gt: 2 }, join: true }).project({ _id: 0, uid: 1 }).explain('executionStats'),
            ],
        ];

        for (const [label, exp] of checks) {
            const stages = planStages(exp);
            expect(stages, `${label} fell back to COLLSCAN: ${stages}`).to.not.include('COLLSCAN');
            expect(stages, `${label} required in-memory SORT: ${stages}`).to.not.include('SORT ');
        }
        const contestOr = checks[1][1];
        expect(planStages(contestOr)).to.include('IXSCAN(maintainer)');
        expect(contestOr.executionStats.totalDocsExamined).to.be.at.most(4);

        const courseOr = checks[2][1];
        expect(planStages(courseOr)).to.include('IXSCAN(maintainer)');
        expect(courseOr.executionStats.totalDocsExamined).to.be.at.most(4);
    });
});
