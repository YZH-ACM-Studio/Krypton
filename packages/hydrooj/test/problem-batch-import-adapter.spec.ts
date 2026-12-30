import { installSourceTemplateFixture } from './helpers/source-template-fixture';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';
import yaml from 'js-yaml';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createProblemBatchExecutionReport, preflightProblemBatchImport, validateProblemBatchManifest } from '../src/lib/problem-batch-import';
import { compileProgrammingStatement, emptyProgrammingStatement } from '../src/lib/programming-statement';

(global as any).Hydro ||= { model: {} };

const trainingId = new ObjectId('68486d8165edbb11e9ec9036');
const knowledgeMapId = new ObjectId('6a50935a53f083fa84681fb7');
const otherKnowledgeMapId = new ObjectId('6a50935a53f083fa84681fc0');
const nodeId = '6a50935a53f083fa84681fb8';
const otherNodeId = '6a50935a53f083fa84681fc1';
const actor = { _id: 2, uname: 'root', perm: 1n };
const author = { _id: 515, uname: '2025多校' };
const counter = { value: 1063 };
const problemDocs: any[] = [];
const authorPermits: any[] = [];
const storageObjects = new Map<string, Buffer>();
const oplogs: any[] = [];
const calls: string[] = [];
const managedDraftInputs: any[] = [];
let nextDocId = 3000;
let failConfigObserver = false;
let publicationIncomplete = false;
let failOriginalStatisticsAuditOnce = false;
let clearHistoricalChapterAfterDraftReady = false;
let actorIsProblemBankAdmin = true;
let authorIsProblemBankAdmin = false;
let forbidTrainingAccess = false;

const anchorProblem = { domainId: 'system', docType: 10, docId: 99, tag: ['牛客暑期多校'] };
const training: any = {
    _id: new ObjectId('68486d8165edbb11e9ec9000'),
    domainId: 'system',
    docType: 40,
    docId: trainingId,
    title: '牛客暑期多校训练集',
    dag: [{ _id: 1, title: '2025年牛客-第10场', requireNids: [], pids: [99] }],
};

function clone<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as T;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map((item) => clone(item)) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
    }
    return value;
}

function objectIdEqual(left: unknown, right: unknown): boolean {
    return String(left) === String(right);
}

function cursor(items: any[]) {
    return {
        sort() {
            return this;
        },
        async toArray() {
            return items.map(clone);
        },
    };
}

const documentStub = {
    TYPE_PROBLEM: 10,
    TYPE_TRAINING: 40,
    coll: {
        find(filter: any) {
            if (filter['batchImport.batchId']) {
                return cursor(problemDocs.filter((doc) => doc.batchImport?.batchId === filter['batchImport.batchId']));
            }
            if (filter.$or) {
                const titles = filter.$or.find((entry: any) => entry.title)?.title.$in || [];
                const pids = filter.$or.find((entry: any) => entry.pid)?.pid.$in || [];
                return cursor(problemDocs.filter((doc) => titles.includes(doc.title) || pids.includes(doc.pid)));
            }
            throw new Error(`unexpected find ${JSON.stringify(filter)}`);
        },
        async findOne(filter: any) {
            if (filter.docType === 40) {
                if (forbidTrainingAccess) throw new Error('unexpected training read');
                if (!objectIdEqual(filter.docId, training.docId)) return null;
                if (filter.title && filter.title !== training.title) return null;
                return training;
            }
            if (filter['batchImport.identity']) {
                return problemDocs.find((doc) => doc.batchImport?.identity === filter['batchImport.identity']) || null;
            }
            if (filter.docId?.$in && filter.tag) {
                if (forbidTrainingAccess) throw new Error('unexpected training anchor read');
                const candidates = [anchorProblem, ...problemDocs];
                return candidates.find((doc) => filter.docId.$in.includes(doc.docId) && doc.tag?.includes(filter.tag)) || null;
            }
            throw new Error(`unexpected findOne ${JSON.stringify(filter)}`);
        },
    },
};

async function streamBuffer(stream: AsyncIterable<Buffer | string>): Promise<Buffer> {
    const chunks = [] as Buffer[];
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
}

function problemForClaim(claim: any) {
    const pdoc = problemDocs.find((doc) => doc.docId === claim.pid);
    if (!pdoc) throw new Error(`missing claimed problem ${claim.pid}`);
    return pdoc;
}

const sourceTags = ['MultiSchool', '牛客暑期多校', '2026牛客暑期多校'];
const ProblemModelStub = {
    isProblemBankAdmin(user: any) {
        if (user?._id === actor._id) return actorIsProblemBankAdmin;
        if (user?._id === author._id) return authorIsProblemBankAdmin;
        return false;
    },
    async createManagedProgrammingDraft(domainId: string, input: any, creator: number) {
        calls.push('createManagedProgrammingDraft');
        managedDraftInputs.push(clone(input));
        counter.value++;
        const docId = nextDocId++;
        const pid = `NK${counter.value}`;
        const pdoc = {
            domainId,
            docType: 10,
            docId,
            pid,
            owner: creator,
            title: `待审核 · ${input.workingTitle}`,
            statementFormat: input.statementFormat,
            programmingStatement: clone(input.programmingStatement),
            content: compileProgrammingStatement(input.programmingStatement),
            config: '',
            data: [],
            additional_file: [],
            difficulty: input.difficulty,
            hidden: true,
            problemKind: 'programming',
            authoringMode: 'managed',
            pidNamespaceId: input.pidNamespaceId,
            sourceMeta: clone(input.sourceMeta),
            tag: [...sourceTags, ...(input.mindmapNodeIds.includes(otherNodeId) ? ['模拟', '图论'] : ['模拟'])],
            ...(input.knowledgeMapId ? { knowledgeMapId } : {}),
            knowledgeNodeIds: input.mindmapNodeIds.map((id: string) => new ObjectId(id)),
            structureRevision: 1,
            managedAuthoring: {
                workingTitle: input.workingTitle,
                selectedMindmapNodeIds: input.mindmapNodeIds.map((id: string) => new ObjectId(id)),
                metadataStatus: 'draft',
            },
            batchImport: {
                ...clone(input.batchImport),
                identity: `${input.batchImport.batchId}:${input.batchImport.sourceProblemCode}`,
            },
            hasBatchImportIdentity: true,
        };
        problemDocs.push(pdoc);
        authorPermits.push({ domainId, pid: docId, uid: input.authorUid, role: 'author', active: true });
        authorPermits.push({ domainId, pid: docId, uid: 888, role: 'verifier', active: true });
        return { docId, pid, documentId: new ObjectId() };
    },
    async withAuthorizedDataWriteClaim(domainId: string, docId: number, _user: any, operation: string, callback: any, options: any) {
        calls.push('withAuthorizedDataWriteClaim');
        const result = await callback({
            domainId,
            pid: docId,
            actor: 2,
            operation,
            capability: 'data',
            state: 'active',
            requestId: options.requestId,
        });
        problemDocs.find((doc) => doc.docId === docId).structureRevision++;
        return result;
    },
    async addTestdataWithClaim(claim: any, name: string, stream: AsyncIterable<Buffer | string>) {
        calls.push(`addTestdataWithClaim:${name}`);
        if (claim.operation !== 'files-upload' || claim.capability !== 'data') {
            throw new TypeError(`fixture rejected testdata claim operation=${claim.operation} capability=${claim.capability}`);
        }
        const body = await streamBuffer(stream);
        const pdoc = problemForClaim(claim);
        storageObjects.set(`problem/${claim.domainId}/${claim.pid}/testdata/${name}`, body);
        pdoc.data = pdoc.data.filter((file: any) => file.name !== name);
        pdoc.data.push({ _id: name, name, size: body.length, lastModified: new Date() });
        if (name === 'config.yaml') pdoc.config = body.toString();
        if (name === 'config.yaml' && failConfigObserver) throw new Error('fixture observer failed');
    },
    async addAdditionalFileWithClaim(claim: any, name: string, stream: AsyncIterable<Buffer | string>) {
        calls.push(`addAdditionalFileWithClaim:${name}`);
        const body = await streamBuffer(stream);
        const pdoc = problemForClaim(claim);
        storageObjects.set(`problem/${claim.domainId}/${claim.pid}/additional_file/${name}`, body);
        pdoc.additional_file = pdoc.additional_file.filter((file: any) => file.name !== name);
        pdoc.additional_file.push({ _id: name, name, size: body.length, lastModified: new Date() });
    },
    async editAuthorized(_domainId: string, docId: number, patch: any) {
        calls.push('editAuthorized:origStat');
        Object.assign(
            problemDocs.find((doc) => doc.docId === docId),
            patch,
        );
    },
    assertProblemReadyForUse(pdoc: any) {
        if (!pdoc.config || !pdoc.data.length) throw new Error('problem is not ready');
        if (clearHistoricalChapterAfterDraftReady) {
            const chapter = training.dag.find((candidate: any) => candidate._id === 47);
            if (!chapter) throw new Error('fixture historical chapter is missing');
            chapter.pids = [];
            clearHistoricalChapterAfterDraftReady = false;
        }
    },
    async setManagedProgrammingDraftTrainingPlacement(input: any) {
        calls.push('setManagedProgrammingDraftTrainingPlacement');
        const pdoc = problemDocs.find((doc) => doc.docId === input.docId);
        pdoc.managedAuthoring.pendingTrainingPlacement = { trainingId: input.trainingId, chapterId: input.chapterId };
        return pdoc;
    },
    async publishManagedProgrammingProblem(input: any) {
        calls.push('publishManagedProgrammingProblem');
        const pdoc = problemDocs.find((doc) => doc.docId === input.docId);
        if (pdoc.structureRevision !== input.expectedStructureRevision) throw new Error('stale revision');
        if (pdoc.managedAuthoring.pendingTrainingPlacement) {
            const chapter = training.dag.find((candidate: any) => candidate._id === pdoc.managedAuthoring.pendingTrainingPlacement.chapterId);
            chapter.pids.push(pdoc.docId);
        }
        pdoc.title = input.formalTitle;
        pdoc.difficulty = input.difficulty;
        pdoc.hidden = input.finalHidden === true;
        pdoc.structureRevision++;
        pdoc.managedAuthoring.metadataStatus = 'confirmed';
        pdoc.managedAuthoring.approvedBy = input.actor;
        pdoc.managedAuthoring.approvedAt = new Date();
        delete pdoc.managedAuthoring.pendingTrainingPlacement;
        return publicationIncomplete
            ? { state: 'committed_with_error', requestId: `publish-${pdoc.docId}`, incompleteStages: ['edit-observers'] }
            : { state: 'published', requestId: `publish-${pdoc.docId}`, incompleteStages: [] };
    },
};

const cacheStubs: Array<[string, any]> = [
    ['../src/model/document.ts', documentStub],
    [
        '../src/model/managed-problem-authoring.ts',
        {
            MANAGED_SOURCE_TEMPLATES: [{ id: 'nowcoder_summer', trainingAnchorTag: '牛客暑期多校', fixedTags: ['MultiSchool', '牛客暑期多校'] }],
            managedPidCountersColl: {
                async findOne() {
                    return { domainId: 'system', namespace: 'nowcoder', value: counter.value };
                },
            },
            managedPidCounterNamespace: () => 'nowcoder',
            formatManagedProblemPid: (_source: any, sequence: number) => `NK${sequence}`,
            normalizeManagedSourceMeta: (source: any) => clone(source),
            deriveManagedSourceTags: () => [...sourceTags],
            async listManagedMindmapOptions() {
                return [
                    {
                        id: nodeId,
                        mapId: knowledgeMapId.toHexString(),
                        mapTitle: '算法知识图谱',
                        label: '算法知识图谱 / 模拟',
                        tags: ['模拟'],
                    },
                    {
                        id: otherNodeId,
                        mapId: otherKnowledgeMapId.toHexString(),
                        mapTitle: '图论知识图谱',
                        label: '图论知识图谱 / 图论',
                        tags: ['图论'],
                    },
                ];
            },
            async materializeManagedMindmapTags(ids: string[]) {
                const allowed = new Set([nodeId, otherNodeId]);
                if (!ids.length || ids.some((id) => !allowed.has(id))) throw new Error('unknown mindmap node');
                const mapIds = [
                    ...(ids.includes(nodeId) ? [knowledgeMapId] : []),
                    ...(ids.includes(otherNodeId) ? [otherKnowledgeMapId] : []),
                ];
                const tags = [
                    ...(ids.includes(nodeId) ? ['模拟'] : []),
                    ...(ids.includes(otherNodeId) ? ['图论'] : []),
                ];
                return { ...(mapIds.length === 1 ? { mapId: mapIds[0] } : {}), mapIds, nodeIds: ids.map((id) => new ObjectId(id)), tags };
            },
        },
    ],
    ['../src/model/problem.ts', { __esModule: true, default: ProblemModelStub }],
    [
        '../src/model/problem-pid-namespace.ts',
        {
            getPidNamespace: async () => ({ prefix: undefined }),
            builtinPidNamespaceIdForSourceTemplate: (template: string) => {
                if (template !== 'nowcoder_summer') throw new Error(`unexpected source template ${template}`);
                return 'builtin:nowcoder';
            },
        },
    ],
    [
        '../src/model/problem-lifecycle.ts',
        {
            assertProgrammingTestcasesConfigured(config: string) {
                if (!config.includes('cases:')) throw new Error('explicit cases are missing');
            },
        },
    ],
    [
        '../src/model/storage.ts',
        {
            __esModule: true,
            default: {
                coll: {
                    async findOne(filter: any) {
                        return storageObjects.has(filter.path) ? { _id: filter.path, path: filter.path, autoDelete: null } : null;
                    },
                },
            },
        },
    ],
    [
        '../src/service/storage.ts',
        {
            __esModule: true,
            default: {
                async get(key: string) {
                    const body = storageObjects.get(key);
                    if (!body) throw new Error(`missing storage object ${key}`);
                    return Readable.from([body]);
                },
            },
        },
    ],
    [
        '../src/model/training.ts',
        {
            async ensureProblemBatchChapter(input: any) {
                calls.push('ensureProblemBatchChapter');
                const existing = training.dag.find((chapter: any) => chapter._id === input.chapterId || chapter.title === input.chapterTitle);
                if (existing) {
                    if (input.mode === 'replace-existing' && JSON.stringify(existing.pids) === JSON.stringify(input.replacePids)) {
                        existing.pids = [];
                        return { chapterId: input.chapterId, created: false, replaced: true };
                    }
                    return { chapterId: input.chapterId, created: false, replaced: false };
                }
                training.dag.unshift({ _id: input.chapterId, title: input.chapterTitle, requireNids: [], pids: [] });
                return { chapterId: input.chapterId, created: true };
            },
            async assertProblemBatchChapterAudit() {
                return undefined;
            },
        },
    ],
    [
        '../src/model/user.ts',
        {
            __esModule: true,
            default: {
                async getById(_domainId: string, uid: number) {
                    return uid === actor._id ? actor : uid === author._id ? author : null;
                },
            },
        },
    ],
    [
        '../src/model/oplog.ts',
        {
            coll: {
                async findOne(filter: any) {
                    return oplogs.find((entry) => Object.entries(filter).every(([key, value]) => entry[key] === value)) || null;
                },
            },
            async add(entry: any) {
                calls.push('oplog');
                if (entry.type === 'realpass.batch-import' && failOriginalStatisticsAuditOnce) {
                    failOriginalStatisticsAuditOnce = false;
                    throw new Error('fixture original statistics audit failed');
                }
                oplogs.push({ ...entry });
            },
        },
    ],
];

for (const [relative, exports] of cacheStubs) {
    const filename = require.resolve(relative);
    require.cache[filename] = { id: filename, filename, loaded: true, exports } as NodeModule;
}

(global.Hydro.model as any).permits = {
    async listForProblem(domainId: string, pid: number) {
        return authorPermits.filter((permit) => permit.domainId === domainId && permit.pid === pid && permit.active !== false);
    },
};

installSourceTemplateFixture();
const adapterPath = require.resolve('../src/commands/adapters/problem-batch-import-adapter.ts');
delete require.cache[adapterPath];
const { HydroProblemBatchImportAdapter } = require(adapterPath) as typeof import('../src/commands/adapters/problem-batch-import-adapter');

describe('P2.23 Hydro production batch adapter', () => {
    let root: string;
    let manifestPath: string;

    before(async () => {
        root = await fsp.mkdtemp(path.join(os.tmpdir(), 'problem-batch-adapter-'));
        await fsp.mkdir(path.join(root, 'data'), { recursive: true });
        const canonicalStatement = {
            ...emptyProgrammingStatement(),
            background: { state: 'absent' as const, content: '' },
            description: { state: 'present' as const, content: '# Fixture\n\n![x](file://figure.png)' },
            input: { state: 'present' as const, content: '输入。' },
            output: { state: 'present' as const, content: '输出。' },
            examples: {
                state: 'present' as const,
                items: [{ input: '1', inputEmpty: false, output: '2', outputEmpty: false, note: '' }],
            },
            hints: { state: 'absent' as const, content: '' },
        };
        await Promise.all([
            fsp.writeFile(path.join(root, 'statement.md'), compileProgrammingStatement(canonicalStatement)),
            fsp.writeFile(path.join(root, 'programming-statement.json'), JSON.stringify(canonicalStatement)),
            fsp.writeFile(path.join(root, 'figure.png'), 'asset'),
            fsp.writeFile(path.join(root, 'data/1.in'), '1\n'),
            fsp.writeFile(path.join(root, 'data/1.out'), '2\n'),
        ]);
        await fsp.writeFile(path.join(root, 'A.yaml'), yaml.dump({ time: '1s', memory: '256m', cases: [{ input: '1.in', output: '1.out' }] }));
        manifestPath = path.join(root, 'batch.json');
        await fsp.writeFile(
            manifestPath,
            JSON.stringify({
                schemaVersion: 2,
                batchId: 'fixture-2026-1',
                domain: 'system',
                actor: 2,
                source: { template: 'nowcoder_summer', year: 2026, round: 1 },
                author: { uid: 515, username: '2025多校' },
                training: { id: trainingId.toHexString(), title: training.title, chapterTitle: '2026年牛客-第1场' },
                selection: { field: 'accepted', operator: '>', value: 100, source: 'fixture' },
                problems: [
                    {
                        sourceProblemCode: 'A',
                        title: 'Fixture A',
                        difficulty: 3,
                        mindmapNodeIds: [nodeId],
                        origStat: { accepted: 200, submitted: 300 },
                        statement: 'statement.md',
                        programmingStatement: 'programming-statement.json',
                        assets: [{ source: 'figure.png', target: 'figure.png' }],
                        testdata: {
                            directory: 'data',
                            files: ['1.in', '1.out'],
                            config: 'A.yaml',
                            checker: null,
                            cases: [{ input: '1.in', output: '1.out' }],
                        },
                    },
                ],
            }),
        );
    });

    after(() => fs.rmSync(root, { recursive: true, force: true }));

    beforeEach(() => {
        actor.uname = 'root';
        author.uname = '2025多校';
        counter.value = 1063;
        nextDocId = 3000;
        problemDocs.length = 0;
        authorPermits.length = 0;
        storageObjects.clear();
        oplogs.length = 0;
        calls.length = 0;
        managedDraftInputs.length = 0;
        failConfigObserver = false;
        publicationIncomplete = false;
        failOriginalStatisticsAuditOnce = false;
        clearHistoricalChapterAfterDraftReady = false;
        actorIsProblemBankAdmin = true;
        authorIsProblemBankAdmin = false;
        forbidTrainingAccess = false;
        training.dag = [{ _id: 1, title: '2025年牛客-第10场', requireNids: [], pids: [99] }];
    });

    it('imports, verifies, and resumes an explicit problem-bank batch without reading or writing any training', async () => {
        const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        manifest.training = null;
        manifest.visibility = 'hidden';
        const bankPath = path.join(root, 'bank.json');
        await fsp.writeFile(bankPath, JSON.stringify(manifest));
        forbidTrainingAccess = true;
        const originalTraining = clone(training);
        const batch = await validateProblemBatchManifest(bankPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        expect(plan.facts.training).to.equal(null);
        const report = createProblemBatchExecutionReport(plan, 2);
        const events: string[] = [];
        const result = await adapter.apply(batch, plan, report, async (event) => {
            events.push(event.stage);
        });
        expect(result.training).to.equal(null);
        expect(result.problems[0]).to.include({ hidden: true, metadataStatus: 'confirmed', cases: 1 });
        expect(events).not.to.include('training-ready');
        expect(calls).not.to.include('ensureProblemBatchChapter');
        expect(calls).not.to.include('setManagedProgrammingDraftTrainingPlacement');
        expect(training).to.deep.equal(originalTraining);
        expect(await adapter.verify(batch, plan)).to.deep.equal(result);
        const mutations = [...calls];
        expect(await adapter.apply(batch, plan, report, async () => {})).to.deep.equal(result);
        expect(calls).to.deep.equal(mutations);
    });

    it('rejects a pending placement on an interrupted problem-bank draft before resuming writes', async () => {
        const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        manifest.training = null;
        const bankPath = path.join(root, 'bank-interrupted.json');
        await fsp.writeFile(bankPath, JSON.stringify(manifest));
        forbidTrainingAccess = true;
        const batch = await validateProblemBatchManifest(bankPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const report = createProblemBatchExecutionReport(plan, 2);
        failConfigObserver = true;
        await assert.rejects(
            adapter.apply(batch, plan, report, async () => {}),
            /fixture observer failed/,
        );
        failConfigObserver = false;
        problemDocs[0].managedAuthoring.pendingTrainingPlacement = { trainingId, chapterId: 1 };
        const mutations = [...calls];
        await assert.rejects(adapter.preflight(batch), /unexpected pending training placement/);
        await assert.rejects(
            adapter.apply(batch, plan, report, async () => {}),
            /unexpected pending training placement/,
        );
        expect(calls).to.deep.equal(mutations);
        delete problemDocs[0].managedAuthoring.pendingTrainingPlacement;
        expect((await adapter.apply(batch, plan, report, async () => {})).training).to.equal(null);
    });

    it('rejects changing the approved training placement mode before any write', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const report = createProblemBatchExecutionReport(plan, 2);
        plan.facts.training = null;
        await assert.rejects(
            adapter.apply(batch, plan, report, async () => {}),
            /training placement mode changed/,
        );
        expect(calls).to.deep.equal([]);
    });

    it('keeps the approved actor and author valid by UID after both usernames change', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        actor.uname = 'renamed-admin';
        author.uname = 'renamed-data-author';

        const result = await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});
        const verified = await adapter.verify(batch, plan);

        expect(result.ok).to.equal(true);
        expect(verified.ok).to.equal(true);
        expect(authorPermits.filter((permit) => permit.role === 'author')).to.deep.equal([
            { domainId: 'system', pid: result.problems[0].docId, uid: 515, role: 'author', active: true },
        ]);
    });

    it('still fails closed when actor or author authority changes after preflight', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);

        authorIsProblemBankAdmin = true;
        try {
            await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});
            expect.fail('expected source author administrator conflict');
        } catch (error) {
            expect(error).to.have.property('code', 'BATCH_IMPORT_AUTHOR_CONFLICT');
        }
        expect(problemDocs).to.have.length(0);

        authorIsProblemBankAdmin = false;
        actorIsProblemBankAdmin = false;
        try {
            await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});
            expect.fail('expected actor authority conflict');
        } catch (error) {
            expect(error).to.have.property('message').that.includes('is not a problem-bank administrator');
        }
        expect(problemDocs).to.have.length(0);
    });

    it('uses only canonical managed methods, publishes after readiness, verifies hashes, and resumes as a no-op', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        expect(plan.facts.problems[0]).to.include({
            sourceProblemCode: 'A',
            pid: 'NK1064',
            knowledgeMapId: knowledgeMapId.toHexString(),
            state: 'new',
        });
        const report = createProblemBatchExecutionReport(plan, 2);
        const result = await adapter.apply(batch, plan, report, async () => {});

        expect(result.ok).to.equal(true);
        expect(result.problems[0]).to.include({ pid: 'NK1064', hidden: false, cases: 1, assets: 1 });
        expect(calls.indexOf('createManagedProgrammingDraft')).to.be.lessThan(calls.indexOf('addTestdataWithClaim:1.in'));
        expect(calls.indexOf('addTestdataWithClaim:config.yaml')).to.be.lessThan(calls.indexOf('ensureProblemBatchChapter'));
        expect(calls.indexOf('ensureProblemBatchChapter')).to.be.lessThan(calls.indexOf('publishManagedProgrammingProblem'));
        expect(calls).to.include.members([
            'withAuthorizedDataWriteClaim',
            'addAdditionalFileWithClaim:figure.png',
            'editAuthorized:origStat',
            'setManagedProgrammingDraftTrainingPlacement',
        ]);
        expect(problemDocs[0].batchImport.identity).to.equal('fixture-2026-1:A');
        expect(managedDraftInputs[0].knowledgeMapId).to.equal(knowledgeMapId.toHexString());
        expect(problemDocs[0].managedAuthoring).not.to.have.property('pendingTrainingPlacement');

        const mutationCount = calls.filter((call) =>
            [
                'createManagedProgrammingDraft',
                'addTestdataWithClaim:',
                'addAdditionalFileWithClaim:',
                'editAuthorized:',
                'publishManagedProgrammingProblem',
            ].some((prefix) => call.startsWith(prefix)),
        ).length;
        delete problemDocs[0].knowledgeNodeIds;
        const resumed = await adapter.apply(batch, plan, report, async () => {});
        expect(resumed).to.deep.equal(result);
        expect(problemDocs[0].managedAuthoring.selectedMindmapNodeIds.map(String)).to.deep.equal([nodeId]);
        const resumedMutationCount = calls.filter((call) =>
            [
                'createManagedProgrammingDraft',
                'addTestdataWithClaim:',
                'addAdditionalFileWithClaim:',
                'editAuthorized:',
                'publishManagedProgrammingProblem',
            ].some((prefix) => call.startsWith(prefix)),
        ).length;
        expect(resumedMutationCount).to.equal(mutationCount);
    });

    it('keeps schemaVersion 1 manifests available for verify-only audits', async () => {
        const currentBatch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const currentPlan = await preflightProblemBatchImport(currentBatch, adapter);
        await adapter.apply(currentBatch, currentPlan, createProblemBatchExecutionReport(currentPlan, 2), async () => {});

        const legacyManifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        legacyManifest.schemaVersion = 1;
        delete legacyManifest.problems[0].programmingStatement;
        const legacyPath = path.join(root, 'legacy-verify-only.json');
        await fsp.writeFile(legacyPath, JSON.stringify(legacyManifest));
        const legacyBatch = await validateProblemBatchManifest(legacyPath);
        problemDocs[0].batchImport.fingerprint = legacyBatch.problems[0].fingerprint;
        const legacyPlan = await preflightProblemBatchImport(legacyBatch, adapter);

        const verified = await adapter.verify(legacyBatch, legacyPlan);

        expect(verified.ok).to.equal(true);
        expect(problemDocs[0].statementFormat).to.equal('structured-v1');
    });

    it('confirms and attaches an explicitly hidden batch without exposing its problems', async () => {
        const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        manifest.batchId = 'fixture-2026-1-hidden';
        manifest.visibility = 'hidden';
        const hiddenPath = path.join(root, 'hidden.json');
        await fsp.writeFile(hiddenPath, JSON.stringify(manifest));

        const batch = await validateProblemBatchManifest(hiddenPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const report = createProblemBatchExecutionReport(plan, 2);
        const result = await adapter.apply(batch, plan, report, async () => {});

        expect(result.problems[0]).to.include({ pid: 'NK1064', hidden: true, metadataStatus: 'confirmed' });
        expect(problemDocs[0]).to.include({ hidden: true });
        expect(problemDocs[0].managedAuthoring).to.include({ metadataStatus: 'confirmed' });
        expect(training.dag[0].pids).to.deep.equal([problemDocs[0].docId]);

        const resumed = await adapter.apply(batch, plan, report, async () => {});
        expect(resumed).to.deep.equal(result);
    });

    it('lets an explicit per-problem visibility override the batch default', async () => {
        const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        manifest.batchId = 'fixture-2026-1-visible-override';
        manifest.visibility = 'hidden';
        manifest.problems[0].visibility = 'public';
        const mixedPath = path.join(root, 'visible-override.json');
        await fsp.writeFile(mixedPath, JSON.stringify(manifest));

        const batch = await validateProblemBatchManifest(mixedPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const report = createProblemBatchExecutionReport(plan, 2);
        const result = await adapter.apply(batch, plan, report, async () => {});

        expect(result.problems[0]).to.include({ pid: 'NK1064', hidden: false, metadataStatus: 'confirmed' });
        expect(problemDocs[0]).to.include({ hidden: false });
    });

    it('does not fail verify after legal admin title, difficulty, hidden, or tag edits', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});

        problemDocs[0].title = 'Admin formal title';
        problemDocs[0].difficulty = 9;
        problemDocs[0].hidden = true;
        problemDocs[0].tag = ['formal-title', 'tag-normalize'];

        const verified = await adapter.verify(batch, plan);

        expect(verified.ok).to.equal(true);
        expect(verified.problems[0]).to.include({ pid: 'NK1064', hidden: true, metadataStatus: 'confirmed' });
        expect(problemDocs[0].title).to.equal('Admin formal title');
        expect(problemDocs[0].difficulty).to.equal(9);
        expect(problemDocs[0].tag).to.deep.equal(['formal-title', 'tag-normalize']);
    });

    it('still fails verify when pid or testdata identity drifts', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});
        const originalPid = problemDocs[0].pid;
        const originalData = clone(problemDocs[0].data);

        problemDocs[0].pid = 'NK9999';
        try {
            await adapter.verify(batch, plan);
            expect.fail('expected pid drift to fail verify');
        } catch (error) {
            expect(error).to.have.property('message').that.includes('planned PID or fingerprint changed after preflight');
        }
        problemDocs[0].pid = originalPid;

        problemDocs[0].data = originalData.filter((file: { name: string }) => file.name !== '1.in');
        try {
            await adapter.verify(batch, plan);
            expect.fail('expected testdata identity drift to fail verify');
        } catch (error) {
            expect(error).to.have.property('code', 'BATCH_IMPORT_FILE_CONFLICT');
        }
    });

    it('replaces an exact historical placeholder in place and omits unavailable contest statistics', async () => {
        const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        manifest.batchId = 'fixture-historical-2021-spring';
        manifest.training = {
            id: trainingId.toHexString(),
            title: training.title,
            chapterTitle: '2021春-',
            chapterId: 47,
            replacePids: [99],
        };
        manifest.selection = { field: 'sourceProblemCode', operator: 'in', value: ['A'], source: 'user-provided complete list' };
        delete manifest.problems[0].origStat;
        const historicalPath = path.join(root, 'historical.json');
        await fsp.writeFile(historicalPath, JSON.stringify(manifest));
        training.dag = [
            { _id: 50, title: '2021冬-', requireNids: [], pids: [98] },
            { _id: 47, title: '2021春-', requireNids: [], pids: [99] },
        ];

        const batch = await validateProblemBatchManifest(historicalPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        expect(plan.facts.training).to.include({
            chapterId: 47,
            chapterMode: 'replace-existing',
            chapterPosition: 1,
        });
        expect(plan.facts.training.replacePids).to.deep.equal([99]);

        const result = await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});

        expect(result.training).to.include({ chapterId: 47 });
        expect(training.dag.map((chapter: any) => chapter._id)).to.deep.equal([50, 47]);
        expect(training.dag[1].pids).to.deep.equal([3000]);
        expect(problemDocs[0]).not.to.have.property('origStat');
        expect(calls).not.to.include('editAuthorized:origStat');
        expect(oplogs.filter((entry) => entry.type === 'realpass.batch-import')).to.have.length(0);
    });

    it('rejects an externally emptied historical chapter without a matching replacement audit', async () => {
        const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
        manifest.batchId = 'fixture-historical-external-clear';
        manifest.training = {
            id: trainingId.toHexString(),
            title: training.title,
            chapterTitle: '2021春-',
            chapterId: 47,
            replacePids: [98],
        };
        manifest.selection = { field: 'sourceProblemCode', operator: 'in', value: ['A'], source: 'user-provided complete list' };
        delete manifest.problems[0].origStat;
        const historicalPath = path.join(root, 'historical-external-clear.json');
        await fsp.writeFile(historicalPath, JSON.stringify(manifest));
        training.dag = [
            { _id: 50, title: '2021冬-', requireNids: [], pids: [99] },
            { _id: 47, title: '2021春-', requireNids: [], pids: [98] },
        ];

        const batch = await validateProblemBatchManifest(historicalPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        clearHistoricalChapterAfterDraftReady = true;

        try {
            await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});
            expect.fail('expected unaudited historical chapter clear to fail');
        } catch (error) {
            expect(error).to.have.property('message').that.includes('without the matching successful replacement audit');
        }
        expect(calls).not.to.include('ensureProblemBatchChapter');
        expect(calls).not.to.include('publishManagedProgrammingProblem');
        expect(training.dag[1].pids).to.deep.equal([]);
        expect(problemDocs[0].hidden).to.equal(true);
    });

    it('fails preflight on an existing identity with a different content fingerprint', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        problemDocs.push({
            domainId: 'system',
            docType: 10,
            docId: 3000,
            pid: 'NK1064',
            title: 'Fixture A',
            hidden: true,
            problemKind: 'programming',
            authoringMode: 'managed',
            managedAuthoring: { metadataStatus: 'draft' },
            batchImport: { batchId: batch.manifest.batchId, sourceProblemCode: 'A', identity: 'fixture-2026-1:A', fingerprint: '0'.repeat(64) },
        });
        authorPermits.push({ domainId: 'system', pid: 3000, uid: 515, role: 'author', active: true });
        const adapter = new HydroProblemBatchImportAdapter();
        try {
            await adapter.preflight(batch);
            expect.fail('expected identity conflict');
        } catch (error) {
            expect(error).to.have.property('code', 'BATCH_IMPORT_IDENTITY_CONFLICT');
        }
    });

    it('rejects every interrupted-draft map or node drift before writing files, training, or publication', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const entry = batch.problems[0];
        await ProblemModelStub.createManagedProgrammingDraft(
            batch.manifest.domain,
            {
                workingTitle: entry.title,
                statementFormat: 'structured-v1',
                programmingStatement: entry.canonicalStatement,
                difficulty: entry.difficulty,
                sourceMeta: batch.manifest.source,
                knowledgeMapId: knowledgeMapId.toHexString(),
                mindmapNodeIds: entry.mindmapNodeIds,
                authorUid: batch.manifest.author.uid,
                batchImport: {
                    batchId: batch.manifest.batchId,
                    sourceProblemCode: entry.sourceProblemCode,
                    fingerprint: entry.fingerprint,
                },
            },
            batch.manifest.actor,
        );
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const pdoc = problemDocs[0];
        const originalMapId = pdoc.knowledgeMapId;
        const originalKnowledgeNodeIds = [...pdoc.knowledgeNodeIds];
        const originalManagedNodeIds = [...pdoc.managedAuthoring.selectedMindmapNodeIds];
        const otherMapId = new ObjectId('6a50935a53f083fa84681fc7');
        const altNodeId = new ObjectId('6a50935a53f083fa84681fc8');
        const variants = [
            () => {
                pdoc.knowledgeMapId = otherMapId;
            },
            () => {
                pdoc.knowledgeNodeIds = [altNodeId];
            },
            () => {
                pdoc.managedAuthoring.selectedMindmapNodeIds = [altNodeId];
            },
        ];

        for (const mutate of variants) {
            pdoc.knowledgeMapId = originalMapId;
            pdoc.knowledgeNodeIds = [...originalKnowledgeNodeIds];
            pdoc.managedAuthoring.selectedMindmapNodeIds = [...originalManagedNodeIds];
            mutate();
            calls.length = 0;
            let failure: any;
            try {
                await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});
            } catch (error) {
                failure = error;
            }
            expect(failure).to.have.property('code', 'BATCH_IMPORT_MINDMAP_CONFLICT');
            expect(calls).to.deep.equal([]);
        }
    });

    it('propagates a config observer failure before chapter creation or publication', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        failConfigObserver = true;

        try {
            await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});
            expect.fail('expected observer failure');
        } catch (error) {
            expect(error).to.have.property('message', 'fixture observer failed');
        }
        expect(calls).not.to.include('ensureProblemBatchChapter');
        expect(calls).not.to.include('publishManagedProgrammingProblem');
        expect(problemDocs[0].hidden).to.equal(true);
    });

    it('repairs a missing origStat audit on retry without rewriting the statistics', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const report = createProblemBatchExecutionReport(plan, 2);
        failOriginalStatisticsAuditOnce = true;

        try {
            await adapter.apply(batch, plan, report, async () => {});
            expect.fail('expected original statistics audit failure');
        } catch (error) {
            expect(error).to.have.property('message', 'fixture original statistics audit failed');
        }
        expect(problemDocs[0].origStat).to.include({ accepted: 200, submitted: 300, updatedBy: 2 });
        expect(calls).not.to.include('ensureProblemBatchChapter');
        const statisticsWrites = calls.filter((call) => call === 'editAuthorized:origStat').length;

        const result = await adapter.apply(batch, plan, report, async () => {});
        expect(result.ok).to.equal(true);
        expect(calls.filter((call) => call === 'editAuthorized:origStat')).to.have.length(statisticsWrites);
        expect(oplogs.filter((entry) => entry.type === 'realpass.batch-import')).to.have.length(1);
    });

    it('records publication request details when canonical publication commits incompletely', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const events: any[] = [];
        publicationIncomplete = true;

        try {
            await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async (event) => {
                events.push(event);
            });
            expect.fail('expected incomplete publication failure');
        } catch (error) {
            expect(error).to.have.property('code', 'BATCH_IMPORT_PUBLICATION_INCOMPLETE');
        }
        expect(problemDocs[0].hidden).to.equal(false);
        expect(events.at(-1)).to.deep.equal({
            stage: 'publication-incomplete',
            sourceProblemCode: 'A',
            docId: 3000,
            pid: 'NK1064',
            requestId: 'publish-3000',
            incompleteStages: ['edit-observers'],
        });
    });

    it('rejects duplicate or reordered chapter members before another apply mutation', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const report = createProblemBatchExecutionReport(plan, 2);
        await adapter.apply(batch, plan, report, async () => {});
        training.dag[0].pids.push(problemDocs[0].docId);
        const callsBeforeRetry = calls.length;

        try {
            await adapter.apply(batch, plan, report, async () => {});
            expect.fail('expected chapter member conflict');
        } catch (error) {
            expect(error).to.have.property('message').that.includes('exact published manifest prefix');
        }
        expect(calls).to.have.length(callsBeforeRetry);
    });

    it('rejects a missing target chapter when a published batch prefix already exists', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        const report = createProblemBatchExecutionReport(plan, 2);
        await adapter.apply(batch, plan, report, async () => {});
        training.dag = training.dag.filter((chapter: any) => chapter.title !== '2026年牛客-第1场');
        const callsBeforeRetry = calls.length;

        try {
            await adapter.apply(batch, plan, report, async () => {});
            expect.fail('expected missing chapter conflict');
        } catch (error) {
            expect(error).to.have.property('message').that.includes('published batch problems exist');
        }
        expect(calls).to.have.length(callsBeforeRetry);
    });

    it('verifies v3 problems without knowledgeMapId and imports/verifies multi-public-map selections', async () => {
        const batch = await validateProblemBatchManifest(manifestPath);
        const adapter = new HydroProblemBatchImportAdapter();
        const plan = await preflightProblemBatchImport(batch, adapter);
        await adapter.apply(batch, plan, createProblemBatchExecutionReport(plan, 2), async () => {});

        // Simulate real Mindmap v3 persisted doc where knowledgeMapId is $unset
        delete problemDocs[0].knowledgeMapId;
        const v3Verify = await adapter.verify(batch, plan);
        expect(v3Verify.ok).to.equal(true);

        // Multi-public-map selection on a single problem succeeds preflight -> apply -> verify without knowledgeMapId
        problemDocs.length = 0;
        authorPermits.length = 0;
        storageObjects.clear();
        oplogs.length = 0;
        calls.length = 0;
        managedDraftInputs.length = 0;
        counter.value = 1063;
        training.dag = [{ _id: 1, title: '2025年牛客-第10场', requireNids: [], pids: [99] }];

        const multiBatch = await validateProblemBatchManifest(manifestPath);
        multiBatch.problems[0].mindmapNodeIds = [nodeId, otherNodeId];
        const multiPlan = await preflightProblemBatchImport(multiBatch, adapter);
        expect(multiPlan.facts.problems[0].knowledgeMapIds).to.deep.equal(
            [knowledgeMapId.toHexString(), otherKnowledgeMapId.toHexString()].sort(),
        );
        expect(multiPlan.facts.problems[0].knowledgeMapId).to.equal(undefined);

        const multiResult = await adapter.apply(multiBatch, multiPlan, createProblemBatchExecutionReport(multiPlan, 2), async () => {});
        expect(multiResult.ok).to.equal(true);
        expect(problemDocs[0].knowledgeMapId).to.equal(undefined);
        const multiVerify = await adapter.verify(multiBatch, multiPlan);
        expect(multiVerify.ok).to.equal(true);
    });
});
