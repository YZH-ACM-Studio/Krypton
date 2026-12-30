import assert from 'node:assert/strict';
import { MANAGED_SOURCE_TEMPLATES } from '../src/model/managed-problem-source';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { describe, it } from 'node:test';
import type { ValidatedProblemBatch } from '../src/lib/problem-batch-import';
import type { ProblemBatchFactsRepository } from '../src/lib/problem-batch-production-facts';
import { buildProblemBatchProductionFacts } from '../src/lib/problem-batch-production-facts';
import {
    MongoProblemBatchFactsRepository,
    problemBatchReadonlyInternals,
    ReadonlyProblemBatchImportAdapter,
} from '../src/commands/adapters/problem-batch-readonly-adapter';

const trainingId = '68486d8165edbb11e9ec9036';
const mapId = new ObjectId('64a000000000000000000001');
const rootNodeId = new ObjectId('64b000000000000000000010');
const selectedNodeId = new ObjectId('64b000000000000000000011');

function batch(): ValidatedProblemBatch {
    return {
        manifestPath: '/fixture/batch.json',
        rootDir: '/fixture',
        fingerprint: '1'.repeat(64),
        totalCases: 1,
        manifest: {
            schemaVersion: 1,
            batchId: 'nowcoder-2026-summer-1',
            domain: 'system',
            actor: 2,
            source: { template: 'nowcoder_summer', year: 2026, round: 1 },
            author: { uid: 515, username: 'nowcoder-2026' },
            training: { id: trainingId, title: '牛客暑期多校训练集', chapterTitle: '2026年牛客-第1场' },
            selection: { field: 'accepted', operator: '>', value: 100, source: 'official screenshot' },
            problems: [],
        },
        problems: [
            {
                sourceProblemCode: 'A',
                title: '2090 Virus',
                difficulty: 2,
                mindmapNodeIds: [selectedNodeId.toHexString()],
                origStat: { accepted: 1582, submitted: 1583 },
                statement: 'problems/A/statement.md',
                assets: [],
                testdata: {
                    directory: 'problems/A/testdata',
                    files: ['1.in', '1.out'],
                    config: 'problems/A/config.yaml',
                    checker: null,
                    cases: [{ input: '1.in', output: '1.out' }],
                },
                fingerprint: '2'.repeat(64),
                statementFile: { name: 'statement.md', path: '/fixture/statement.md', size: 1, sha256: '3'.repeat(64) },
                assetFiles: [],
                testdataFiles: [
                    { name: '1.in', path: '/fixture/1.in', size: 1, sha256: '4'.repeat(64) },
                    { name: '1.out', path: '/fixture/1.out', size: 1, sha256: '5'.repeat(64) },
                ],
                configFile: { name: 'config.yaml', path: '/fixture/config.yaml', size: 1, sha256: '6'.repeat(64) },
            },
        ],
    };
}

describe('P2.23 read-only production preflight adapter', () => {
    it('derives multi-map sets per problem and permits different maps inside one manifest under Mindmap v3', async () => {
        const input = batch();
        const otherMapId = new ObjectId('64a000000000000000000002');
        const otherNodeId = new ObjectId('64b000000000000000000012');
        input.problems.push({
            ...structuredClone(input.problems[0]),
            sourceProblemCode: 'B',
            title: 'Other map problem',
            mindmapNodeIds: [otherNodeId.toHexString()],
            fingerprint: '7'.repeat(64),
        });
        const repository: ProblemBatchFactsRepository = {
            getSourceTemplates: async () => [...MANAGED_SOURCE_TEMPLATES],
            getNamespacePrefix: async () => undefined,
            getUser: async (_domainId, uid) =>
                uid === 2 ? { uid, username: 'root', isProblemBankAdmin: true } : { uid, username: 'nowcoder-2026', isProblemBankAdmin: false },
            getCounter: async () => 1063,
            getTraining: async () => ({ id: trainingId, title: '牛客暑期多校训练集', dag: [{ _id: 7, title: '往期', requireNids: [], pids: [99] }] }),
            hasTrainingAnchor: async () => true,
            getMindmapFacts: async () => [
                {
                    id: selectedNodeId.toHexString(),
                    mapId: mapId.toHexString(),
                    mapTitle: '算法知识图谱',
                    topic: '算法知识图谱 / 模拟',
                    tags: ['模拟'],
                },
                {
                    id: otherNodeId.toHexString(),
                    mapId: otherMapId.toHexString(),
                    mapTitle: '面向对象知识图谱',
                    topic: '面向对象知识图谱 / 类',
                    tags: ['类'],
                },
            ],
            getBatchProblems: async () => [],
            getActiveProblemPermits: async () => [],
            getDuplicateProblems: async () => [],
            getTrainingReplacementAudit: async () => null,
        };

        const facts = await buildProblemBatchProductionFacts(input, repository);

        expect(facts.knowledgeMaps).to.deep.equal([
            { id: mapId.toHexString(), title: '算法知识图谱' },
            { id: otherMapId.toHexString(), title: '面向对象知识图谱' },
        ]);
        expect(facts.problems.map((problem) => [problem.sourceProblemCode, problem.knowledgeMapIds])).to.deep.equal([
            ['A', [mapId.toHexString()]],
            ['B', [otherMapId.toHexString()]],
        ]);

        repository.getSourceTemplates = async () => MANAGED_SOURCE_TEMPLATES.map((template) => ({ ...template, enabled: false }));
        await assert.rejects(buildProblemBatchProductionFacts(input, repository), { code: 'BATCH_IMPORT_SOURCE_DISABLED' });
        repository.getSourceTemplates = async () => [...MANAGED_SOURCE_TEMPLATES];

        input.problems[0].mindmapNodeIds = [selectedNodeId.toHexString(), otherNodeId.toHexString()];
        const multiFacts = await buildProblemBatchProductionFacts(input, repository);
        expect(multiFacts.problems[0].knowledgeMapIds).to.deep.equal([mapId.toHexString(), otherMapId.toHexString()].sort());
    });

    it('derives canonical production facts using only Mongo find operations', async () => {
        const operations: string[] = [];
        let batchProblemProjection: Record<string, number> | undefined;
        const collections = {
            user: {
                findOne: async (filter: any) => {
                    operations.push('user.findOne');
                    if (filter._id === 2) return { _id: 2, uname: 'root', priv: 1 };
                    if (filter._id === 515) return { _id: 515, uname: 'nowcoder-2026', priv: 2 };
                    return null;
                },
            },
            'problem.source_templates': {
                async findOne() {
                    return { templates: MANAGED_SOURCE_TEMPLATES.map((template) => ({ ...template, revision: 1 })) };
                },
            },
            'problem.pid_counters': {
                findOne: async () => {
                    operations.push('problem.pid_counters.findOne');
                    return { value: 1063 };
                },
            },
            document: {
                findOne: async (filter: any) => {
                    operations.push('document.findOne');
                    if (filter.docType === 40) {
                        return {
                            docId: new ObjectId(trainingId),
                            title: '牛客暑期多校训练集',
                            dag: [{ _id: 7, title: '往期', requireNids: [], pids: [99] }],
                        };
                    }
                    if (filter.docType === 10 && filter.tag === '牛客暑期多校') return { docId: 99 };
                    return null;
                },
                find: (filter: any, options?: any) => {
                    operations.push('document.find');
                    if (filter['batchImport.batchId']) {
                        batchProblemProjection = options?.projection;
                        return { toArray: async () => [] };
                    }
                    if (filter.$or) return { toArray: async () => [] };
                    throw new Error(`unexpected document query: ${JSON.stringify(filter)}`);
                },
            },
            'mindmap.nodes': {
                find: () => {
                    operations.push('mindmap.nodes.find');
                    return {
                        toArray: async () => [
                            { _id: rootNodeId, mapId, parentId: null, topic: '算法', tags: ['基础'] },
                            { _id: selectedNodeId, mapId, parentId: rootNodeId, topic: '模拟', tags: ['模拟'] },
                        ],
                    };
                },
            },
            'mindmap.maps': {
                find: () => {
                    operations.push('mindmap.maps.find');
                    return {
                        toArray: async () => [
                            { _id: mapId, rootNodeId, title: '算法知识图谱', kind: 'public', publicVisibility: 'public' },
                        ],
                    };
                },
            },
        } as const;
        const db = {
            collection(name: keyof typeof collections) {
                const collection = collections[name];
                if (!collection) throw new Error(`unexpected collection: ${name}`);
                return new Proxy(collection, {
                    get(target, property, receiver) {
                        if (!['find', 'findOne'].includes(String(property))) {
                            throw new Error(`write or unsupported Mongo operation: ${String(property)}`);
                        }
                        return Reflect.get(target, property, receiver);
                    },
                });
            },
        };
        const adapter = new ReadonlyProblemBatchImportAdapter(new MongoProblemBatchFactsRepository(db as any));
        const facts = await adapter.preflight(batch());

        expect(facts.counter).to.deep.equal({ namespace: 'nowcoder', value: 1063 });
        expect(facts.training).to.include({ chapterId: 8, chapterState: 'missing' });
        expect(facts.knowledgeMaps).to.deep.equal([{ id: mapId.toHexString(), title: '算法知识图谱' }]);
        expect(facts.mindmapNodes).to.deep.equal([
            {
                id: selectedNodeId.toHexString(),
                mapId: mapId.toHexString(),
                topic: '算法知识图谱 / 模拟',
                tags: ['基础', '模拟'],
            },
        ]);
        expect(facts.problems).to.deep.equal([
            {
                sourceProblemCode: 'A',
                fingerprint: '2'.repeat(64),
                pid: 'NK1064',
                knowledgeMapId: mapId.toHexString(),
                knowledgeMapIds: [mapId.toHexString()],
                state: 'new',
            },
        ]);
        expect(batchProblemProjection).to.include({ knowledgeNodeIds: 1, managedAuthoring: 1 });
        expect(operations).to.have.members([
            'user.findOne',
            'user.findOne',
            'problem.pid_counters.findOne',
            'document.findOne',
            'mindmap.nodes.find',
            'mindmap.maps.find',
            'document.findOne',
            'document.find',
            'document.find',
        ]);
    });

    it('enforces Mindmap v3 publicVisibility (public/teachers_only vs draft/teacher), map.title labels, root rejection, and v3 problems without knowledgeMapId', async () => {
        const branchId = new ObjectId('64b000000000000000000020');
        const teacherMapId = new ObjectId('64a000000000000000000021');
        const teacherRootId = new ObjectId('64b000000000000000000021');
        const teacherLeafId = new ObjectId('64b000000000000000000022');
        const draftMapId = new ObjectId('64a000000000000000000023');
        const draftRootId = new ObjectId('64b000000000000000000023');
        const draftLeafId = new ObjectId('64b000000000000000000024');

        const branch = { _id: branchId, mapId, parentId: rootNodeId, topic: '算法', tags: ['基础'] };
        const nodes = [
            { _id: rootNodeId, mapId, parentId: null, topic: '旧根节点名称', tags: ['共享'] },
            branch,
            { _id: selectedNodeId, mapId, parentId: branchId, topic: '模拟', tags: ['模拟'] },
            { _id: teacherRootId, mapId: teacherMapId, parentId: null, topic: '教师根', tags: [] },
            { _id: teacherLeafId, mapId: teacherMapId, parentId: teacherRootId, topic: '教师叶', tags: ['教师标签'] },
            { _id: draftRootId, mapId: draftMapId, parentId: null, topic: '草稿根', tags: [] },
            { _id: draftLeafId, mapId: draftMapId, parentId: draftRootId, topic: '草稿叶', tags: ['草稿标签'] },
        ];
        const publicMap: Record<string, any> = {
            _id: mapId,
            rootNodeId,
            title: '知识图谱标题',
            kind: 'public',
            publicVisibility: 'public',
        };
        const teacherMap = { _id: teacherMapId, rootNodeId: teacherRootId, title: '私人教师图', kind: 'teacher', domainId: 'system', ownerUid: 2 };
        const draftMap = { _id: draftMapId, rootNodeId: draftRootId, title: '草稿公共图', kind: 'public', publicVisibility: 'draft' };

        const matchSimple = (doc: Record<string, any>, filter: Record<string, any> = {}) =>
            Object.entries(filter).every(([key, cond]) => {
                const actual = doc[key];
                if (cond && typeof cond === 'object' && '$in' in cond) {
                    return (cond.$in as unknown[]).some((item) => String(item) === String(actual));
                }
                return String(actual) === String(cond);
            });

        const db = {
            collection(name: string) {
                assert(['mindmap.nodes', 'mindmap.maps'].includes(name));
                const source = name === 'mindmap.nodes' ? nodes : [publicMap, teacherMap, draftMap];
                return { find: (filter: Record<string, any> = {}) => ({ toArray: async () => source.filter((doc) => matchSimple(doc, filter)) }) };
            },
        };
        const repository = new MongoProblemBatchFactsRepository(db as any);

        for (const publicVisibility of ['public', 'teachers_only'] as const) {
            publicMap.publicVisibility = publicVisibility;
            assert.deepEqual(await repository.getMindmapFacts([selectedNodeId.toHexString()]), [{
                id: selectedNodeId.toHexString(),
                mapId: mapId.toHexString(),
                mapTitle: '知识图谱标题',
                topic: '知识图谱标题 / 算法 / 模拟',
                tags: ['共享', '基础', '模拟'],
            }]);
        }
        publicMap.publicVisibility = 'public';

        await assert.rejects(repository.getMindmapFacts([rootNodeId.toHexString()]), /missing or not selectable|root/);
        await assert.rejects(repository.getMindmapFacts([teacherLeafId.toHexString()]), /missing or hidden/);
        await assert.rejects(repository.getMindmapFacts([draftLeafId.toHexString()]), /missing or hidden/);

        publicMap.rootNodeId = new ObjectId('64b000000000000000000099');
        await assert.rejects(repository.getMindmapFacts([selectedNodeId.toHexString()]), /canonical root|missing or not selectable/);
        publicMap.rootNodeId = rootNodeId;

        branch.parentId = selectedNodeId;
        await assert.rejects(repository.getMindmapFacts([selectedNodeId.toHexString()]), /cycle/);
        branch.parentId = rootNodeId;

        // Existing batch problem without legacy knowledgeMapId (v3 $unset) passes preflight
        const fullDb = {
            collection(name: string) {
                if (name === 'user') {
                    return {
                        findOne: async (filter: any) =>
                            filter._id === 2
                                ? { _id: 2, uname: 'root', priv: 1 }
                                : filter._id === 515
                                  ? { _id: 515, uname: 'nowcoder-2026', priv: 2 }
                                  : null,
                    };
                }
                if (name === 'problem.source_templates') {
                    return { findOne: async () => ({ templates: MANAGED_SOURCE_TEMPLATES.map((t) => ({ ...t, revision: 1 })) }) };
                }
                if (name === 'problem.pid_counters') {
                    return { findOne: async () => ({ value: 1063 }) };
                }
                if (name === 'document') {
                    return {
                        findOne: async (filter: any) => {
                            if (filter.docType === 40) {
                                return {
                                    docId: new ObjectId(trainingId),
                                    title: '牛客暑期多校训练集',
                                    dag: [{ _id: 7, title: '往期', requireNids: [], pids: [99] }],
                                };
                            }
                            if (filter.docType === 10 && filter.tag === '牛客暑期多校') return { docId: 99 };
                            return null;
                        },
                        find: (filter: any) => {
                            if (filter['batchImport.batchId']) {
                                return {
                                    toArray: async () => [
                                        {
                                            docId: 3001,
                                            pid: 'NK1064',
                                            title: '2090 Virus',
                                            hidden: false,
                                            authoringMode: 'managed',
                                            problemKind: 'programming',
                                            knowledgeNodeIds: [selectedNodeId],
                                            managedAuthoring: { metadataStatus: 'confirmed', selectedMindmapNodeIds: [selectedNodeId] },
                                            batchImport: {
                                                batchId: 'nowcoder-2026-summer-1',
                                                sourceProblemCode: 'A',
                                                identity: 'nowcoder-2026-summer-1:A',
                                                fingerprint: '2'.repeat(64),
                                            },
                                            hasBatchImportIdentity: true,
                                        },
                                    ],
                                };
                            }
                            return { toArray: async () => [] };
                        },
                    };
                }
                if (name === 'problem.permits') {
                    return { find: () => ({ toArray: async () => [{ uid: 515, role: 'author' }] }) };
                }
                if (name === 'oplog') {
                    return { findOne: async () => null };
                }
                return db.collection(name);
            },
        };
        const preflight = await new ReadonlyProblemBatchImportAdapter(new MongoProblemBatchFactsRepository(fullDb as any)).preflight(batch());
        expect(preflight.problems[0]).to.include({
            sourceProblemCode: 'A',
            pid: 'NK1064',
            state: 'published',
            docId: 3001,
        });
    });

    it('respects collection mapping and rejects write-side stages', async () => {
        expect(
            problemBatchReadonlyInternals.collectionName({ prefix: 'school', collectionMap: { 'school.document': 'tenant_documents' } }, 'document'),
        ).to.equal('tenant_documents');
        let closed = 0;
        const adapter = new ReadonlyProblemBatchImportAdapter({} as any, async () => {
            closed++;
        });
        for (const [operation, message] of [
            [adapter.apply({} as any, {} as any, {} as any, async () => undefined), 'read-only adapter cannot apply'],
            [adapter.verify({} as any, {} as any), 'read-only adapter cannot verify'],
        ] as const) {
            try {
                await operation;
                expect.fail('read-only adapter unexpectedly accepted a write-side stage');
            } catch (error) {
                expect(error).to.have.property('message').that.includes(message);
            }
        }
        await adapter.close();
        expect(closed).to.equal(1);
    });

    it('accepts a renamed author UID and gives the username root no authorization meaning', async () => {
        const input = batch();
        const repository = {
            getSourceTemplates: async () => [...MANAGED_SOURCE_TEMPLATES],
            getNamespacePrefix: async () => undefined,
            async getUser(_domainId: string, uid: number) {
                if (uid === 2) return { uid, username: 'renamed-admin', isProblemBankAdmin: true };
                if (uid === 515) return { uid, username: 'root', isProblemBankAdmin: false };
                return null;
            },
            async getCounter() {
                return 1063;
            },
            async getTraining() {
                return { id: trainingId, title: '牛客暑期多校训练集', dag: [{ _id: 7, title: '往期', requireNids: [], pids: [99] }] };
            },
            async hasTrainingAnchor() {
                return true;
            },
            async getMindmapFacts() {
                return [
                    {
                        id: selectedNodeId.toHexString(),
                        mapId: mapId.toHexString(),
                        mapTitle: '算法知识图谱',
                        topic: '算法 / 模拟',
                        tags: ['基础', '模拟'],
                    },
                ];
            },
            async getBatchProblems() {
                return [];
            },
            async getActiveProblemPermits() {
                return [];
            },
            async getDuplicateProblems() {
                return [];
            },
            async getTrainingReplacementAudit() {
                return null;
            },
        } satisfies ProblemBatchFactsRepository;

        const facts = await buildProblemBatchProductionFacts(input, repository);

        expect(facts.actor).to.deep.equal({ uid: 2, username: 'renamed-admin' });
        expect(facts.author).to.deep.equal({ uid: 515, username: 'root' });
    });

    it('rejects root or an administrator as an official-source author', async () => {
        const input = batch();
        input.manifest.author = { uid: 2, username: 'root' };
        const repository = {
            getSourceTemplates: async () => [...MANAGED_SOURCE_TEMPLATES],
            getNamespacePrefix: async () => undefined,
            async getUser(_domainId: string, uid: number) {
                return uid === 2 ? { uid: 2, username: 'root', isProblemBankAdmin: true } : null;
            },
            async getCounter() {
                return 1063;
            },
            async getTraining() {
                return { id: trainingId, title: '牛客暑期多校训练集', dag: [{ _id: 7, title: '往期', requireNids: [], pids: [99] }] };
            },
            async hasTrainingAnchor() {
                return true;
            },
            async getMindmapFacts() {
                return [
                    {
                        id: selectedNodeId.toHexString(),
                        mapId: mapId.toHexString(),
                        mapTitle: '算法知识图谱',
                        topic: '算法 / 模拟',
                        tags: ['基础', '模拟'],
                    },
                ];
            },
            async getBatchProblems() {
                return [];
            },
            async getActiveProblemPermits() {
                return [];
            },
            async getDuplicateProblems() {
                return [];
            },
            async getTrainingReplacementAudit() {
                return null;
            },
        } satisfies ProblemBatchFactsRepository;

        try {
            await new ReadonlyProblemBatchImportAdapter(repository).preflight(input);
            expect.fail('expected official author conflict');
        } catch (error) {
            expect(error).to.have.property('code', 'BATCH_IMPORT_AUTHOR_CONFLICT');
        }
    });
});
