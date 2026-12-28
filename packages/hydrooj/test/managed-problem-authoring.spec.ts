import { installSourceTemplateFixture } from './helpers/source-template-fixture';
import { expect } from 'chai';
import { CreateError, localizeError, localizedErrorText, UserFacingError } from '@hydrooj/framework';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { managedProblemPatchCapability } from '../src/model/managed-problem-patch';

const Module = require('module');
(global as any).Hydro ||= { model: {} };

class TestValidationError extends Error {
    name = 'ValidationError';
}

class TestMetadataConflictError extends Error {
    name = 'ManagedProblemMetadataConflictError';
}

let mindmapDocs: any[] = [];
let mindmapMaps: any[] = [];
let trainingDocs: any[] = [];
let problemDocs: any[] = [];
const indexCalls: any[] = [];
const problemIndexCalls: any[] = [];
let problemIndexDocs: any[] = [];
const primaryMapId = new ObjectId('64a000000000000000000001');

function matchesObjectId(value: unknown, expected: unknown): boolean {
    if (expected && typeof expected === 'object' && '$in' in (expected as Record<string, unknown>)) {
        return value instanceof ObjectId && (expected as { $in: ObjectId[] }).$in.some((candidate) => candidate.equals(value));
    }
    return value instanceof ObjectId && expected instanceof ObjectId && value.equals(expected);
}

const collectionStub = (name: string) => {
    if (name === 'mindmap.nodes') {
        return {
            async countDocuments(filter: { coursePins?: { $exists: boolean }; mapId?: ObjectId } = {}) {
                if (filter.coursePins) {
                    return mindmapDocs.filter((doc) => Object.hasOwn(doc, 'coursePins') === filter.coursePins!.$exists).length;
                }
                return mindmapDocs.filter((doc) => !filter.mapId || matchesObjectId(doc.mapId, filter.mapId)).length;
            },
            find(filter: any = {}) {
                let limit = Number.POSITIVE_INFINITY;
                let sortSpec: Record<string, number> | null = null;
                const cursor = {
                    sort(spec?: Record<string, number>) {
                        sortSpec = spec || null;
                        return cursor;
                    },
                    limit(value: number) {
                        limit = value;
                        return cursor;
                    },
                    project() {
                        return cursor;
                    },
                    async toArray() {
                        let rows = mindmapDocs
                            .filter(
                                (node) =>
                                    (!filter.mapId || matchesObjectId(node.mapId, filter.mapId)) &&
                                    (!filter._id || matchesObjectId(node._id, filter._id)),
                            )
                            .map((node) => ({ ...node, tags: [...node.tags], ...(node.ownerUids ? { ownerUids: [...node.ownerUids] } : {}) }));
                        if (sortSpec?.updatedAt) {
                            rows = rows.sort((a, b) => {
                                const at = a.updatedAt instanceof Date ? a.updatedAt.getTime() : 0;
                                const bt = b.updatedAt instanceof Date ? b.updatedAt.getTime() : 0;
                                if (at !== bt) return (at - bt) * sortSpec!.updatedAt;
                                return a._id.toHexString().localeCompare(b._id.toHexString()) * (sortSpec!._id || 1);
                            });
                        }
                        return rows.slice(0, limit);
                    },
                };
                return cursor;
            },
        };
    }
    if (name === 'document') {
        return {
            find() {
                const cursor = {
                    project() {
                        return cursor;
                    },
                    async toArray() {
                        return [];
                    },
                };
                return cursor;
            },
            async countDocuments() {
                return 0;
            },
        };
    }
    if (name === 'mindmap.maps') {
        return {
            find(filter: any = {}) {
                let limit = Number.POSITIVE_INFINITY;
                const cursor = {
                    sort() {
                        return cursor;
                    },
                    limit(value: number) {
                        limit = value;
                        return cursor;
                    },
                    async toArray() {
                        return mindmapMaps
                            .filter(
                                (map) =>
                                    (!filter._id || matchesObjectId(map._id, filter._id)) &&
                                    (!filter.visibility || map.visibility === filter.visibility),
                            )
                            .slice(0, limit)
                            .map((map) => ({ ...map }));
                    },
                };
                return cursor;
            },
            async findOne(filter: any) {
                const map = mindmapMaps.find((candidate) => matchesObjectId(candidate._id, filter._id));
                return map ? { ...map } : null;
            },
        };
    }
    if (name === 'problem.pid_counters') {
        return {
            async createIndex(key: any, options: any) {
                indexCalls.push({ key, options });
            },
        };
    }
    throw new Error(`unexpected collection ${name}`);
};

const dbPath = require.resolve('../src/service/db.ts');
const documentPath = require.resolve('../src/model/document.ts');
const errorPath = require.resolve('../src/error.ts');
const modulePath = require.resolve('../src/model/managed-problem-authoring.ts');

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { __esModule: true, default: { collection: collectionStub } },
} as NodeModule;
require.cache[errorPath] = {
    id: errorPath,
    filename: errorPath,
    loaded: true,
    exports: {
        localizedErrorText,
        ManagedProblemMetadataConflictError: TestMetadataConflictError,
        ValidationError: TestValidationError,
    },
} as NodeModule;
require.cache[documentPath] = {
    id: documentPath,
    filename: documentPath,
    loaded: true,
    exports: {
        TYPE_PROBLEM: 10,
        TYPE_TRAINING: 40,
        coll: {
            async distinct(field: string, filter: any) {
                if (field !== 'tag') throw new Error(`unexpected distinct field ${field}`);
                return [
                    ...new Set(
                        problemDocs
                            .filter((doc) => doc.domainId === filter.domainId && (doc.docType ?? 10) === filter.docType)
                            .flatMap((doc) => (Array.isArray(doc.tag) ? doc.tag : [])),
                    ),
                ];
            },
            async createIndex(key: any, options: any) {
                problemIndexCalls.push({ key: structuredClone(key), options: structuredClone(options) });
                return options.name;
            },
            listIndexes() {
                return {
                    async toArray() {
                        return problemIndexDocs.map((index) => structuredClone(index));
                    },
                };
            },
            find(filter: any) {
                let docs = filter.docType === 40 ? trainingDocs : problemDocs;
                if (filter.docId?.$in) docs = docs.filter((doc) => filter.docId.$in.includes(doc.docId));
                const cursor = {
                    sort() {
                        return cursor;
                    },
                    async toArray() {
                        return docs.map((doc) => ({ ...doc }));
                    },
                };
                return cursor;
            },
            async findOne(filter: any) {
                if (filter.docType === 40) {
                    return trainingDocs.find((doc) => doc.domainId === filter.domainId && doc.docId.equals(filter.docId)) || null;
                }
                return (
                    problemDocs.find(
                        (doc) =>
                            doc.domainId === filter.domainId &&
                            filter.docId.$in.includes(doc.docId) &&
                            Array.isArray(doc.tag) &&
                            doc.tag.includes(filter.tag),
                    ) || null
                );
            },
        },
    },
} as NodeModule;
delete require.cache[modulePath];

const persistedSourceTemplates = installSourceTemplateFixture();
const authoring = require(modulePath) as typeof import('../src/model/managed-problem-authoring');
const sourceTemplates = require('../src/model/managed-problem-source').MANAGED_SOURCE_TEMPLATES;

const mindmapModelPath = require.resolve('../../krypton-mindmap/src/model.ts');
const mindmapDbPath = require.resolve('../../krypton-mindmap/src/db.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename.includes('/krypton-mindmap/src/') && request === 'hydrooj') {
        return {
            CreateError,
            UserFacingError,
            localizeError,
            localizedErrorText,
            NotFoundError: class NotFoundError extends Error {},
            PrivilegeError: class PrivilegeError extends Error {},
            PRIV: { PRIV_EDIT_SYSTEM: 1 },
            ObjectId,
            db: { collection: collectionStub },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};
let MindmapNotMergedError: new () => Error;
try {
    MindmapNotMergedError = require('../../krypton-mindmap/src/error.ts').MindmapNotMergedError;
    const mindmapModel = require(mindmapModelPath);
    const mindmapDb = require(mindmapDbPath);
    (global as any).Hydro.model.mindmap = {
        materialize: mindmapModel.materialize,
        getPublicSnapshot: mindmapModel.getPublicKnowledgeMapSnapshot,
        listPublicMaps: () => mindmapModel.listKnowledgeMaps(false),
        getMergedMap: mindmapDb.getMergedMap,
    };
} finally {
    Module._load = originalLoad;
}

async function expectReject(work: Promise<unknown>, error: string | (new (...args: any[]) => Error)) {
    try {
        await work;
    } catch (caught) {
        if (typeof error === 'string') expect(caught).to.have.property('message').that.includes(error);
        else expect(caught).to.be.instanceOf(error);
        return;
    }
    expect.fail('expected promise to reject');
}

beforeEach(() => {
    mindmapDocs = [];
    mindmapMaps = [];
    trainingDocs = [];
    problemDocs = [];
    indexCalls.length = 0;
    problemIndexCalls.length = 0;
    problemIndexDocs = [
        {
            name: 'problemPid',
            key: { domainId: 1, docType: 1, pid: 1 },
            unique: true,
            partialFilterExpression: { docType: 10, pid: { $type: 'string' } },
        },
        {
            name: 'problemBatchImportIdentity',
            key: { domainId: 1, docType: 1, 'batchImport.identity': 1 },
            unique: true,
            partialFilterExpression: { docType: 10, hasBatchImportIdentity: true },
        },
    ];
});

describe('P2.14 managed generic patch guard', () => {
    const draft = {
        domainId: 'system',
        docType: 10,
        docId: 101,
        owner: 9,
        hidden: true,
        authoringMode: 'managed',
        problemKind: 'programming',
        pid: 'P3101',
        tag: ['PAT乙级'],
        sourceMeta: { template: 'pat_basic', year: 2026, season: 'spring' },
        managedAuthoring: {
            workingTitle: '旧标题',
            selectedMindmapNodeIds: [new ObjectId('64b000000000000000000011')],
            metadataStatus: 'draft',
        },
    } as any;

    it('rejects dotted canonical writes before administrator publish capability can authorize them', () => {
        for (const [field, value] of [
            ['sourceMeta.template', 'self'],
            ['tag.0', 'forged'],
            ['managedAuthoring.metadataStatus', 'confirmed'],
        ]) {
            const guard = managedProblemPatchCapability(draft, { [field]: value } as any, {});
            expect(guard.capability).to.equal('publish');
            expect(guard.immutableFields).to.deep.equal([field]);
            expect(guard.changedFields).to.include(field);
        }
    });

    it('allows only a coupled draft working-title update and locks it after confirmation', () => {
        const update = {
            title: '待审核 · 新标题',
            managedAuthoring: { ...draft.managedAuthoring, workingTitle: '新标题' },
        };
        const draftGuard = managedProblemPatchCapability(draft, update, {});
        expect(draftGuard.capability).to.equal('metadata');
        expect(draftGuard.immutableFields).to.deep.equal([]);

        const confirmed = {
            ...draft,
            hidden: false,
            title: '正式标题',
            managedAuthoring: { ...draft.managedAuthoring, metadataStatus: 'confirmed' },
        };
        const confirmedGuard = managedProblemPatchCapability(confirmed, update, {});
        expect(confirmedGuard.immutableFields).to.have.members(['title', 'managedAuthoring']);
    });

    it('classifies an in-place confirmed formal-title correction as the administrator-only capability', () => {
        const confirmed = {
            ...draft,
            hidden: false,
            title: '正式标题',
            managedAuthoring: { ...draft.managedAuthoring, metadataStatus: 'confirmed' },
        };
        const correction = managedProblemPatchCapability(
            confirmed,
            { title: '更正后的正式标题', content: '题面', html: false, difficulty: 2, hidden: false, lockHidden: false } as any,
            {},
        );
        expect(correction.capability).to.equal('formal-title');
        expect(correction.immutableFields).to.deep.equal([]);
        expect(correction.publishes).to.equal(false);

        // Callers reject `publishes`, so a hidden reviewed problem is never made public by a title correction.
        const hiddenRevealing = managedProblemPatchCapability({ ...confirmed, hidden: true }, { title: '更正后的正式标题', hidden: false }, {});
        expect(hiddenRevealing.capability).to.equal('formal-title');
        expect(hiddenRevealing.publishes).to.equal(true);

        const rejected: Array<[Record<string, unknown>, Record<string, unknown>]> = [
            [{ title: '   ' }, {}],
            [{ title: '更正后的正式标题', managedAuthoring: confirmed.managedAuthoring }, {}],
            [{ title: '更正后的正式标题', sourceMeta: confirmed.sourceMeta }, {}],
            [{ title: '更正后的正式标题', archivedAt: new Date() }, {}],
            [{}, { title: '' }],
        ];
        for (const [set, unset] of rejected) {
            const guard = managedProblemPatchCapability(confirmed, set as any, unset);
            expect(guard.capability, Object.keys({ ...set, ...unset }).join(',')).to.not.equal('formal-title');
            expect(guard.immutableFields, Object.keys({ ...set, ...unset }).join(',')).to.include('title');
        }

        const uncoupledDraftTitle = managedProblemPatchCapability(draft, { title: '绕过工作标题' }, {});
        expect(uncoupledDraftTitle.capability).to.not.equal('formal-title');
        expect(uncoupledDraftTitle.immutableFields).to.include('title');
    });

    it('classifies a confirmed difficulty-only write as metadata and lockHidden as publish', () => {
        const confirmed = {
            ...draft,
            hidden: false,
            title: '正式标题',
            difficulty: 3,
            managedAuthoring: { ...draft.managedAuthoring, metadataStatus: 'confirmed' },
        };
        const difficultyGuard = managedProblemPatchCapability(confirmed, { difficulty: 7 } as any, {});
        expect(difficultyGuard.capability).to.equal('metadata');
        expect(difficultyGuard.publishes).to.equal(false);
        expect(difficultyGuard.immutableFields).to.deep.equal([]);

        const lockGuard = managedProblemPatchCapability(confirmed, { lockHidden: true } as any, {});
        expect(lockGuard.capability).to.equal('publish');
        expect(lockGuard.publishes).to.equal(false);

        const reveal = managedProblemPatchCapability({ ...confirmed, hidden: true }, { difficulty: 7, hidden: false } as any, {});
        expect(reveal.capability).to.equal('publish');
        expect(reveal.publishes).to.equal(true);
    });

    it('keeps an unclassified draft working-title update in metadata capability', () => {
        const unclassifiedDraft = {
            ...draft,
            knowledgeNodeIds: [],
            managedAuthoring: {
                ...draft.managedAuthoring,
                selectedMindmapNodeIds: [],
            },
        };
        const guard = managedProblemPatchCapability(
            unclassifiedDraft,
            {
                content: '题面',
                html: false,
                title: '待审核 · 新标题',
                difficulty: 1,
                managedAuthoring: {
                    ...unclassifiedDraft.managedAuthoring,
                    workingTitle: '新标题',
                },
            },
            {},
        );

        expect(guard.capability).to.equal('metadata');
        expect(guard.immutableFields).to.deep.equal([]);
        expect(guard.publishes).to.equal(false);
    });

    it('classifies an author mindmap suggestion as draft metadata', () => {
        const suggested = {
            ...draft.managedAuthoring,
            selectedMindmapNodeIds: [new ObjectId('64b000000000000000000012')],
        };
        const contentGuard = managedProblemPatchCapability(draft, { content: 'updated', managedAuthoring: suggested }, {});
        expect(contentGuard.capability).to.equal('metadata');
        expect(contentGuard.immutableFields).to.deep.equal([]);

        const metadataGuard = managedProblemPatchCapability(
            draft,
            { title: '待审核 · 新标题', managedAuthoring: { ...suggested, workingTitle: '新标题' } },
            {},
        );
        expect(metadataGuard.capability).to.equal('metadata');
        expect(metadataGuard.immutableFields).to.deep.equal([]);

        const confirmed = {
            ...draft,
            managedAuthoring: { ...draft.managedAuthoring, metadataStatus: 'confirmed' },
        };
        expect(managedProblemPatchCapability(confirmed, { managedAuthoring: suggested }, {}).immutableFields).to.include('managedAuthoring');
    });

    it('treats every removal or non-true hidden value as a unified-publication attempt', () => {
        for (const [$set, $unset] of [
            [{ hidden: false }, {}],
            [{ hidden: null }, {}],
            [{ hidden: 0 }, {}],
            [{ hidden: undefined }, {}],
            [{}, { hidden: '' }],
            [{ hidden: true }, { hidden: '' }],
        ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
            const guard = managedProblemPatchCapability(draft, $set as any, $unset);
            expect(guard.capability).to.equal('publish');
            expect(guard.publishes).to.equal(true);
        }
    });
});

describe('P2.14 managed problem source templates', () => {
    const cases: Array<[unknown, string[], string, number]> = [
        [{ template: 'pat_basic', year: 2026, season: 'spring' }, ['PAT乙级', '2026春'], 'P3101', 3101],
        [{ template: 'pat_basic', year: 2026, season: 'summer' }, ['PAT乙级', '2026夏'], 'P3102', 3102],
        [{ template: 'pat_advanced', year: 2026, season: 'autumn' }, ['PAT甲级', '2026秋'], 'P4052', 4052],
        [{ template: 'pat_advanced', year: 2026, season: 'winter' }, ['PAT甲级', '2026冬'], 'P4053', 4053],
        [{ template: 'gplt_national', year: 2026, level: 'L2' }, ['天梯赛全国总决赛', 'L2', '2026CCCC'], 'GPLT2026N001', 1],
        [{ template: 'gplt_provincial', year: 2026, level: 'L3' }, ['天梯赛省级赛', 'L3', '2026CCCC-省'], 'GPLT2026P002', 2],
        [{ template: 'cauc', year: 2026 }, ['CAUC校赛', '2026校赛'], 'CCCCCAUC20260003', 3],
        [{ template: 'self', year: 2026 }, ['自命题', '2026自命题'], 'P5035', 5035],
        [{ template: 'nowcoder_summer', year: 2026, round: 4 }, ['MultiSchool', '牛客暑期多校', '2026牛客暑期多校'], 'NK1064', 1064],
        [{ template: 'hdu_summer', year: 2026, round: 5 }, ['MultiSchool', '杭电暑期多校', '2026杭电暑期多校'], 'HDU1176', 1176],
        [{ template: 'hdu_spring', year: 2026, round: 2 }, ['杭电春季赛', '2026HDU-S'], 'HDU1177', 1177],
    ];

    for (const [sourceMeta, tags, pid, sequence] of cases) {
        it(`derives canonical tags and PID for ${(sourceMeta as any).template}`, () => {
            expect(authoring.deriveManagedSourceTags(sourceMeta, sourceTemplates)).to.deep.equal(tags);
            expect(authoring.formatManagedProblemPid(sourceMeta, sequence, sourceTemplates)).to.equal(pid);
            expect(tags).not.to.include.members(['PAT', 'Ladder']);
            expect(tags.some((tag) => /第\s*\d+\s*场/.test(tag))).to.equal(false);
        });
    }

    it('rejects fields outside the selected fixed template', () => {
        expect(() =>
            authoring.normalizeManagedSourceMeta({ template: 'pat_basic', year: 2026, season: 'spring', round: 1 }, sourceTemplates),
        ).to.throw(TestValidationError);
        expect(() => authoring.normalizeManagedSourceMeta({ template: 'other', year: 2026 }, sourceTemplates)).to.throw(TestValidationError);
        expect(() => authoring.normalizeManagedSourceMeta({ template: 'pat_basic', year: 2026, season: 'rainy' }, sourceTemplates)).to.throw(
            TestValidationError,
        );
        expect(() => authoring.normalizeManagedSourceMeta({ template: 'gplt_national', year: 2026, level: 'L4' }, sourceTemplates)).to.throw(
            TestValidationError,
        );
    });

    it('shares one HDU counter namespace across spring and summer', () => {
        expect(authoring.managedPidCounterNamespace({ template: 'hdu_summer', year: 2026, round: 1 }, sourceTemplates)).to.equal('hdu');
        expect(authoring.managedPidCounterNamespace({ template: 'hdu_spring', year: 2026, round: 1 }, sourceTemplates)).to.equal('hdu');
    });

    it('creates the required unique counter index', async () => {
        await authoring.ensureManagedProblemAuthoringIndexes();
        expect(indexCalls).to.deep.equal([
            {
                key: { domainId: 1, namespace: 1 },
                options: { name: 'problem_pid_counter_namespace_uq', unique: true },
            },
        ]);
        expect(problemIndexCalls).to.deep.equal([
            {
                key: { domainId: 1, docType: 1, pid: 1 },
                options: {
                    name: 'problemPid',
                    unique: true,
                    partialFilterExpression: { docType: 10, pid: { $type: 'string' } },
                },
            },
            {
                key: { domainId: 1, docType: 1, 'batchImport.identity': 1 },
                options: {
                    name: 'problemBatchImportIdentity',
                    unique: true,
                    partialFilterExpression: { docType: 10, hasBatchImportIdentity: true },
                },
            },
        ]);
    });

    it('fails startup when the Problem PID index is not the required partial unique index', async () => {
        problemIndexDocs[0].unique = false;
        await expectReject(authoring.ensureManagedProblemAuthoringIndexes(), 'Problem PID index is not the required partial unique index');
    });

    it('fails startup when the batch identity index is missing or has drifted', async () => {
        problemIndexDocs[1].unique = false;
        await expectReject(
            authoring.ensureManagedProblemAuthoringIndexes(),
            'Problem batch import identity index is not the required partial unique index',
        );
    });

    it('keeps private authoring state out of public projections while exposing canonical map references', () => {
        const source = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/problem.ts'), 'utf8');
        const listProjection = source.match(/static PROJECTION_LIST:[\s\S]*?\n {4}\];/)?.[0] || '';
        const publicProjection = source.match(/static PROJECTION_PUBLIC:[\s\S]*?\n {4}\];/)?.[0] || '';
        expect(listProjection).not.to.include("'managedAuthoring'");
        expect(listProjection).not.to.include("'sourceMeta'");
        expect(publicProjection).not.to.include("'managedAuthoring'");
        expect(publicProjection).not.to.include("'sourceMeta'");
        expect(publicProjection).to.include("'knowledgeMapId'");
        expect(publicProjection).to.include("'knowledgeNodeIds'");
        expect(source).to.include('static PROJECTION_MANAGED_EDITOR: Field[] = [');
    });

    it('derives structured Markdown and knowledge tags through the shared helpers', () => {
        const authoringSource = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/managed-problem-authoring.ts'), 'utf8');
        expect(authoringSource).to.include('deriveProgrammingStatementContent(');
        expect(authoringSource).to.include('programmingStatementFormError(error)');
        expect(authoringSource).not.to.include('compileProgrammingStatement(');
        expect(authoringSource).to.include('getMindmapMaterialize()(mapId, nodeIds');
        expect(authoringSource).to.include('allowSolePublicMap');
        expect(authoringSource).to.include('Hydro?.model?.mindmap?.materialize');
    });
});

describe('P2.14 managed problem mindmap tags', () => {
    const mergedRoot = new ObjectId('64b000000000000000000000');
    const root = new ObjectId('64b000000000000000000001');
    const parent = new ObjectId('64b000000000000000000002');
    const leaf = new ObjectId('64b000000000000000000003');

    beforeEach(() => {
        mindmapMaps = [
            {
                _id: primaryMapId,
                title: '算法知识图谱',
                rootNodeId: mergedRoot,
                visibility: 'public',
                layoutDirection: 'RIGHT',
                createdAt: new Date('2026-07-20T00:00:00.000Z'),
                updatedAt: new Date('2026-07-20T00:00:00.000Z'),
            },
        ];
        mindmapDocs = [
            { _id: mergedRoot, mapId: primaryMapId, parentId: null, topic: '知识图谱', tags: [] },
            { _id: root, mapId: primaryMapId, parentId: mergedRoot, topic: '数据结构', tags: ['数据结构'], courseVisibility: 'public', ownerUids: [] },
            { _id: parent, mapId: primaryMapId, parentId: root, topic: '线段树', tags: ['线段树'] },
            { _id: leaf, mapId: primaryMapId, parentId: parent, topic: '基础线段树', tags: ['基础线段树'] },
        ];
    });

    it('materializes tagged ancestors from the live tree', async () => {
        const result = await authoring.materializeManagedMindmapTags([leaf.toHexString()]);
        expect(result.nodeIds.map(String)).to.deep.equal([leaf.toHexString()]);
        expect(result.mapId.equals(primaryMapId)).to.equal(true);
        expect(result.mapTitle).to.equal('算法知识图谱');
        expect(result.tags).to.deep.equal(['数据结构', '线段树', '基础线段树']);
        expect(await authoring.listManagedMindmapOptions()).to.deep.include({
            id: leaf.toHexString(),
            mapId: primaryMapId.toHexString(),
            mapTitle: '算法知识图谱',
            label: '数据结构 / 线段树 / 基础线段树',
            tags: ['基础线段树'],
        });
    });

    it('canonicalizes managed draft suggestions from live node ids before persistence', async () => {
        const current = {
            authoringMode: 'managed' as const,
            knowledgeMapId: primaryMapId,
            managedAuthoring: {
                workingTitle: '工作标题',
                selectedMindmapNodeIds: [parent],
                metadataStatus: 'draft' as const,
            },
        };
        const patch: any = {
            managedAuthoring: {
                ...current.managedAuthoring,
                selectedMindmapNodeIds: [leaf.toHexString()],
            },
        };

        expect(await authoring.canonicalizeManagedDraftMindmapPatch(current as any, patch)).to.deep.equal([leaf.toHexString()]);
        expect(patch.managedAuthoring.selectedMindmapNodeIds[0]).to.be.instanceOf(ObjectId);

        mindmapDocs = mindmapDocs.filter((node) => !node._id.equals(leaf));
        await expectReject(authoring.canonicalizeManagedDraftMindmapPatch(current as any, patch), TestMetadataConflictError);
    });

    it('returns 409-style conflicts when a selected node or ancestor vanished', async () => {
        await expectReject(authoring.materializeManagedMindmapTags([new ObjectId().toHexString()]), TestMetadataConflictError);
        mindmapDocs = mindmapDocs.filter((node) => !node._id.equals(parent));
        await expectReject(authoring.materializeManagedMindmapTags([leaf.toHexString()]), TestMetadataConflictError);
    });

    it('allows an empty structured selection without weakening the managed requirement', async () => {
        const empty = {
            mapId: primaryMapId,
            mapTitle: '算法知识图谱',
            nodeIds: [],
            nodePaths: [],
            tags: [],
        };
        expect(await authoring.materializeKnowledgeMindmapTags([], { knowledgeMapId: primaryMapId })).to.deep.equal(empty);
        await expectReject(authoring.materializeKnowledgeMindmapTags([''], { knowledgeMapId: primaryMapId }), 'knowledgeNodeIds');
        await expectReject(authoring.materializeKnowledgeMindmapTags(['not-an-object-id']), 'knowledgeNodeIds');
        await expectReject(authoring.materializeManagedMindmapTags(['']), 'mindmapNodeIds');
    });

    it('publishes one grouped canonical tag catalog without counts or unregistered annual tags', async () => {
        problemDocs = [
            { domainId: 'system', docType: 10, docId: 101, tag: ['PAT乙级', '2026春', 'Ladder'] },
            { domainId: 'system', docType: 10, docId: 102, tag: ['天梯赛全国总决赛', 'L1', '2026CCCC'] },
            { domainId: 'system', docType: 10, docId: 103, tag: ['2026随便'] },
            { domainId: 'other', docType: 10, docId: 104, tag: ['2025校赛'] },
        ];

        const catalog = await authoring.listCanonicalProblemTagOptions('system');
        expect(catalog).to.deep.include({
            value: '基础线段树',
            label: '算法知识图谱 / 数据结构 / 线段树 / 基础线段树',
            group: '算法知识点',
        });
        expect(catalog).to.deep.include({ value: 'PAT乙级', label: 'PAT乙级', group: '来源与赛事' });
        expect(catalog).to.deep.include({ value: '2026春', label: '2026春', group: '来源与赛事' });
        expect(catalog).to.deep.include({ value: '2026CCCC', label: '2026CCCC', group: '来源与赛事' });
        expect(catalog.map((option) => option.value)).not.to.include.members(['Ladder', '2026随便', '2025校赛']);
        expect(catalog.every((option) => !Object.hasOwn(option, 'count'))).to.equal(true);
    });
});

describe('P2.17 legacy programming tag normalization', () => {
    const mergedRoot = new ObjectId('64b000000000000000000020');
    const root = new ObjectId('64b000000000000000000021');
    const unique = new ObjectId('64b000000000000000000022');
    const duplicateA = new ObjectId('64b000000000000000000023');
    const duplicateB = new ObjectId('64b000000000000000000024');
    const mindmapVersion = new Date('2026-07-16T00:00:00.000Z');

    beforeEach(() => {
        mindmapMaps = [
            {
                _id: primaryMapId,
                title: '算法知识图谱',
                rootNodeId: mergedRoot,
                visibility: 'public',
                layoutDirection: 'RIGHT',
                createdAt: new Date(mindmapVersion.getTime()),
                updatedAt: new Date(mindmapVersion.getTime()),
            },
        ];
        mindmapDocs = [
            { _id: mergedRoot, mapId: primaryMapId, parentId: null, topic: '知识图谱', tags: [], updatedAt: new Date(mindmapVersion.getTime()) },
            {
                _id: root,
                mapId: primaryMapId,
                parentId: mergedRoot,
                topic: '算法',
                tags: ['算法'],
                courseVisibility: 'public',
                ownerUids: [],
                updatedAt: new Date(mindmapVersion.getTime()),
            },
            { _id: unique, mapId: primaryMapId, parentId: root, topic: '二分', tags: ['二分'], updatedAt: new Date(mindmapVersion.getTime()) },
            {
                _id: duplicateA,
                mapId: primaryMapId,
                parentId: root,
                topic: '快速幂 A',
                tags: ['快速幂'],
                updatedAt: new Date(mindmapVersion.getTime()),
            },
            {
                _id: duplicateB,
                mapId: primaryMapId,
                parentId: root,
                topic: '快速幂 B',
                tags: ['快速幂'],
                updatedAt: new Date(mindmapVersion.getTime()),
            },
        ];
    });

    it('classifies source, unique, ambiguous, and unknown legacy tags without writing a selection', async () => {
        const options = await authoring.listKnowledgeMindmapOptions();
        const classified = authoring.classifyLegacyProgrammingTags(['PAT乙级', '2026春', '二分', '快速幂', 'Dijksrta'], options, sourceTemplates);

        expect(classified.sourceTags).to.deep.equal(['PAT乙级', '2026春']);
        expect(classified.suggestions).to.deep.equal([{ tag: '二分', nodeId: unique.toHexString(), label: '算法 / 二分' }]);
        expect(classified.suggestedNodeIds).to.deep.equal([unique.toHexString()]);
        expect(classified.ambiguousTags).to.deep.equal([{ tag: '快速幂', candidates: ['算法 / 快速幂 A', '算法 / 快速幂 B'] }]);
        expect(classified.unknownTags).to.deep.equal(['Dijksrta']);
    });

    it('leaves empty and source-only legacy tags without pending knowledge classification', async () => {
        const options = await authoring.listKnowledgeMindmapOptions();
        const empty = authoring.classifyLegacyProgrammingTags([], options, sourceTemplates);
        const sourceOnly = authoring.classifyLegacyProgrammingTags(['PAT乙级', '2026春'], options, sourceTemplates);

        expect(empty).to.deep.equal({
            sourceTags: [],
            suggestions: [],
            ambiguousTags: [],
            unknownTags: [],
            suggestedNodeIds: [],
        });
        expect(sourceOnly).to.deep.equal({
            sourceTags: ['PAT乙级', '2026春'],
            suggestions: [],
            ambiguousTags: [],
            unknownTags: [],
            suggestedNodeIds: [],
        });
    });

    it('previews one explicit atomic replacement with retained source tags and live ancestors', async () => {
        const preview = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 17,
            structureRevision: 9,
            currentTags: ['二分', 'PAT乙级', 'Dijksrta'],
            currentKnowledgeMapId: primaryMapId,
            currentKnowledgeNodeIds: [unique],
            targetKnowledgeMapId: primaryMapId,
            selectedNodeIds: [unique.toHexString()],
        });

        expect(preview.sourceTags).to.deep.equal(['PAT乙级']);
        expect(preview.nextTags).to.deep.equal(['PAT乙级', '算法', '二分']);
        expect(preview.retainedTags).to.deep.equal(['二分', 'PAT乙级']);
        expect(preview.addedTags).to.deep.equal(['算法']);
        expect(preview.removedTags).to.deep.equal(['Dijksrta']);
        expect(preview.selectedNodeIds.map(String)).to.deep.equal([unique.toHexString()]);
        expect(preview.fingerprint).to.match(/^[a-f0-9]{64}$/);
    });

    it('requires at least one live node and changes the fingerprint when source state changes', async () => {
        await expectReject(
            authoring.previewProgrammingTagNormalization({
                domainId: 'system',
                docId: 17,
                structureRevision: 9,
                currentTags: ['PAT乙级'],
                currentKnowledgeMapId: primaryMapId,
                currentKnowledgeNodeIds: [],
                targetKnowledgeMapId: primaryMapId,
                selectedNodeIds: [],
            }),
            'knowledgeNodeIds',
        );
        const first = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 17,
            structureRevision: 9,
            currentTags: ['PAT乙级'],
            currentKnowledgeMapId: primaryMapId,
            currentKnowledgeNodeIds: [],
            targetKnowledgeMapId: primaryMapId,
            selectedNodeIds: [unique.toHexString()],
        });
        const changed = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 17,
            structureRevision: 10,
            currentTags: ['PAT乙级', '2026春'],
            currentKnowledgeMapId: primaryMapId,
            currentKnowledgeNodeIds: [],
            targetKnowledgeMapId: primaryMapId,
            selectedNodeIds: [unique.toHexString()],
        });
        expect(changed.fingerprint).not.to.equal(first.fingerprint);

        const legacy = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 18,
            structureRevision: undefined,
            currentTags: ['PAT乙级'],
            currentKnowledgeMapId: primaryMapId,
            currentKnowledgeNodeIds: [],
            targetKnowledgeMapId: primaryMapId,
            selectedNodeIds: [unique.toHexString()],
        });
        expect(legacy.fingerprint).to.match(/^[a-f0-9]{64}$/);
        expect(legacy.fingerprint).not.to.equal(first.fingerprint);
    });

    it('invalidates a preview when the selected full path changes without changing its tags', async () => {
        const first = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 17,
            structureRevision: 9,
            currentTags: ['PAT乙级', '二分'],
            currentKnowledgeMapId: primaryMapId,
            currentKnowledgeNodeIds: [unique],
            targetKnowledgeMapId: primaryMapId,
            selectedNodeIds: [unique.toHexString()],
        });
        mindmapDocs = mindmapDocs.map((node) =>
            node._id.equals(unique) ? { ...node, topic: '二分查找', updatedAt: new Date(mindmapVersion.getTime() + 1) } : node,
        );
        const renamed = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 17,
            structureRevision: 9,
            currentTags: ['PAT乙级', '二分'],
            currentKnowledgeMapId: primaryMapId,
            currentKnowledgeNodeIds: [unique],
            targetKnowledgeMapId: primaryMapId,
            selectedNodeIds: [unique.toHexString()],
        });

        expect(renamed.nextTags).to.deep.equal(first.nextTags);
        expect(renamed.fingerprint).not.to.equal(first.fingerprint);
    });
});

describe('P2.29 single-map problem knowledge ownership', () => {
    const mapA = new ObjectId('64a000000000000000000011');
    const mapB = new ObjectId('64a000000000000000000012');
    const mergedRootA = new ObjectId('64b000000000000000000030');
    const rootA = new ObjectId('64b000000000000000000031');
    const leafA = new ObjectId('64b000000000000000000032');
    const mergedRootB = new ObjectId('64b000000000000000000035');
    const rootB = new ObjectId('64b000000000000000000033');
    const leafB = new ObjectId('64b000000000000000000034');
    const version = new Date('2026-07-20T00:00:00.000Z');

    beforeEach(() => {
        mindmapMaps = [
            { _id: mapA, title: '算法图', rootNodeId: mergedRootA, visibility: 'public', layoutDirection: 'RIGHT', createdAt: version, updatedAt: version },
            { _id: mapB, title: '面向对象图', rootNodeId: mergedRootB, visibility: 'public', layoutDirection: 'RIGHT', createdAt: version, updatedAt: version },
        ];
        mindmapDocs = [
            { _id: mergedRootA, mapId: mapA, parentId: null, topic: '知识图谱', tags: [], updatedAt: version },
            { _id: rootA, mapId: mapA, parentId: mergedRootA, topic: '算法', tags: ['基础'], courseVisibility: 'public', ownerUids: [], updatedAt: version },
            { _id: leafA, mapId: mapA, parentId: rootA, topic: '模拟', tags: ['共享标签'], updatedAt: version },
            { _id: mergedRootB, mapId: mapB, parentId: null, topic: '知识图谱', tags: [], updatedAt: version },
            { _id: rootB, mapId: mapB, parentId: mergedRootB, topic: '面向对象', tags: ['OOP'], courseVisibility: 'public', ownerUids: [], updatedAt: version },
            { _id: leafB, mapId: mapB, parentId: rootB, topic: '类', tags: ['共享标签'], updatedAt: version },
        ];
    });

    it('rejects unmerged maps even with an explicit map id and resumes after the merge', async () => {
        await expectReject(authoring.materializeManagedMindmapTags([leafA]), MindmapNotMergedError);
        await expectReject(authoring.materializeKnowledgeMindmapTags([leafA], { knowledgeMapId: mapA }), MindmapNotMergedError);
        mindmapMaps = [mindmapMaps[0]];
        const materialized = await authoring.materializeKnowledgeMindmapTags([leafA], {
            knowledgeMapId: mapA,
            required: true,
        });
        expect(materialized.mapId.equals(mapA)).to.equal(true);
        expect(materialized.mapTitle).to.equal('算法图');
        expect(materialized.tags).to.deep.equal(['基础', '共享标签']);
    });

    it('scopes same-name tags by map and rejects cross-map node injection', async () => {
        await expectReject(authoring.listKnowledgeMindmapOptions(mapA), MindmapNotMergedError);
        const [firstMap, secondMap] = mindmapMaps;
        mindmapMaps = [firstMap];
        const optionsA = await authoring.listKnowledgeMindmapOptions(mapA);
        expect(optionsA.map((option) => option.mapId)).to.deep.equal([mapA.toHexString(), mapA.toHexString()]);
        expect(optionsA.find((option) => option.id === leafA.toHexString())?.label).to.equal('算法 / 模拟');
        await expectReject(authoring.listKnowledgeMindmapOptions(mapB), TestMetadataConflictError);
        await expectReject(authoring.materializeKnowledgeMindmapTags([leafB], { knowledgeMapId: mapA, required: true }), TestMetadataConflictError);
        await expectReject(authoring.materializeKnowledgeMindmapTags([leafA], { knowledgeMapId: mapB, required: true }), TestMetadataConflictError);
        await expectReject(
            authoring.materializeKnowledgeMindmapTags([leafA, 123] as any, { knowledgeMapId: mapA, required: true }),
            TestValidationError,
        );

        mindmapMaps = [secondMap];
        const optionsB = await authoring.listKnowledgeMindmapOptions(mapB);
        expect(optionsB.map((option) => option.mapId)).to.deep.equal([mapB.toHexString(), mapB.toHexString()]);
        expect(optionsB.find((option) => option.id === leafB.toHexString())?.label).to.equal('面向对象 / 类');
    });

    it('includes both map identities in the CAS fingerprint when replacing a legacy map reference', async () => {
        mindmapMaps = [mindmapMaps[1]];
        const preview = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 29,
            problemKind: 'programming',
            structureRevision: 4,
            currentTags: ['PAT乙级', '基础', '共享标签'],
            currentKnowledgeMapId: mapA,
            currentKnowledgeNodeIds: [leafA],
            targetKnowledgeMapId: mapB,
            selectedNodeIds: [leafB],
        });
        expect(preview.knowledgeMapId.equals(mapB)).to.equal(true);
        expect(preview.knowledgeMapTitle).to.equal('面向对象图');
        expect(preview.nextTags).to.deep.equal(['PAT乙级', 'OOP', '共享标签']);
        expect(preview.addedTags).to.deep.equal(['OOP']);
        expect(preview.removedTags).to.deep.equal(['基础']);

        const sameNodesDifferentCurrentMap = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 29,
            problemKind: 'programming',
            structureRevision: 4,
            currentTags: ['PAT乙级', '基础', '共享标签'],
            currentKnowledgeMapId: mapB,
            currentKnowledgeNodeIds: [leafA],
            targetKnowledgeMapId: mapB,
            selectedNodeIds: [leafB],
        });
        expect(sameNodesDifferentCurrentMap.fingerprint).not.to.equal(preview.fingerprint);

        const differentCurrentNodes = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 29,
            problemKind: 'programming',
            structureRevision: 4,
            currentTags: ['PAT乙级', '基础', '共享标签'],
            currentKnowledgeMapId: mapA,
            currentKnowledgeNodeIds: [rootA],
            targetKnowledgeMapId: mapB,
            selectedNodeIds: [leafB],
        });
        expect(differentCurrentNodes.fingerprint).not.to.equal(preview.fingerprint);
    });

    it('fails closed when a node path does not terminate at the map root', async () => {
        mindmapMaps = [mindmapMaps[0]];
        mindmapMaps[0].rootNodeId = new ObjectId('64b000000000000000000099');
        await expectReject(authoring.materializeKnowledgeMindmapTags([leafA], { knowledgeMapId: mapA, required: true }), TestMetadataConflictError);
    });

    it('rejects a hidden map at every new problem selection and switch boundary', async () => {
        mindmapMaps = [{ ...mindmapMaps[1], visibility: 'hidden' }];
        await expectReject(authoring.listKnowledgeMindmapOptions(mapB), MindmapNotMergedError);
        await expectReject(authoring.materializeManagedMindmapTags([leafB], mapB), MindmapNotMergedError);
        await expectReject(
            authoring.previewProgrammingTagNormalization({
                domainId: 'system',
                docId: 29,
                problemKind: 'programming',
                structureRevision: 4,
                currentTags: ['PAT乙级', '基础'],
                currentKnowledgeMapId: mapA,
                currentKnowledgeNodeIds: [leafA],
                targetKnowledgeMapId: mapB,
                selectedNodeIds: [leafB],
            }),
            MindmapNotMergedError,
        );
    });
});

describe('P2.14 managed problem training placement', () => {
    const trainingId = new ObjectId('64b000000000000000000010');
    const defaultRootId = new ObjectId('64b000000000000000000011');

    beforeEach(() => {
        mindmapMaps = [
            {
                _id: primaryMapId,
                title: '算法知识图谱',
                rootNodeId: defaultRootId,
                visibility: 'public',
                layoutDirection: 'RIGHT',
                createdAt: new Date('2026-07-20T00:00:00.000Z'),
                updatedAt: new Date('2026-07-20T00:00:00.000Z'),
            },
        ];
        trainingDocs = [
            {
                domainId: 'system',
                docId: trainingId,
                title: 'PAT 乙级训练',
                dag: [{ _id: 1, title: '2026 春季', requireNids: [], pids: [100] }],
            },
        ];
        problemDocs = [{ domainId: 'system', docId: 100, tag: ['PAT乙级'] }];
    });

    it('lists and accepts only an existing source-compatible training chapter', async () => {
        expect(await authoring.listManagedTrainingOptions('system')).to.deep.equal([
            {
                id: trainingId.toHexString(),
                title: 'PAT 乙级训练',
                templates: ['pat_basic'],
                chapters: [{ id: 1, title: '2026 春季' }],
            },
        ]);
        expect(
            await authoring.validateManagedTrainingPlacement('system', 'pat_basic', {
                trainingId: trainingId.toHexString(),
                chapterId: 1,
            }),
        ).to.deep.equal({ trainingId, chapterId: 1 });
        await expectReject(
            authoring.validateManagedTrainingPlacement('system', 'pat_advanced', {
                trainingId: trainingId.toHexString(),
                chapterId: 1,
            }),
            TestMetadataConflictError,
        );
    });

    it('reports the live training chapters that already contain a published problem', async () => {
        trainingDocs.push({
            domainId: 'system',
            docId: new ObjectId('64b000000000000000000020'),
            title: 'Other training',
            dag: [{ _id: 5, title: 'Round 5', requireNids: [], pids: ['100', 101] }],
        });

        expect(await authoring.listManagedProblemTrainingPlacements('system', 100)).to.deep.equal([
            {
                trainingId: trainingId.toHexString(),
                trainingTitle: 'PAT 乙级训练',
                chapterId: 1,
                chapterTitle: '2026 春季',
            },
            {
                trainingId: '64b000000000000000000020',
                trainingTitle: 'Other training',
                chapterId: 5,
                chapterTitle: 'Round 5',
            },
        ]);
    });

    it('prepares one canonical draft with source and ancestor tags', async () => {
        const root = new ObjectId('64b000000000000000000011');
        const leaf = new ObjectId('64b000000000000000000012');
        mindmapDocs = [
            { _id: root, mapId: primaryMapId, parentId: null, topic: '数据结构', tags: ['数据结构'] },
            { _id: leaf, mapId: primaryMapId, parentId: root, topic: '线段树', tags: ['线段树'] },
        ];
        const prepared = await authoring.prepareManagedProblemDraft('system', {
            workingTitle: '  线段树练习  ',
            content: 'statement',
            statementFormat: 'legacy-import-v1',
            difficulty: 4,
            sourceMeta: { template: 'pat_basic', year: 2026, season: 'spring' },
            mindmapNodeIds: [leaf.toHexString()],
        });
        expect(prepared.workingTitle).to.equal('线段树练习');
        expect(prepared.tags).to.deep.equal(['PAT乙级', '2026春', '数据结构', '线段树']);
    });

    it('rejects new use of a disabled template while allowing an existing draft to publish', async () => {
        const leaf = new ObjectId('64b000000000000000000012');
        mindmapMaps[0].rootNodeId = leaf;
        mindmapDocs = [{ _id: leaf, mapId: primaryMapId, parentId: null, topic: '模拟', tags: ['模拟'] }];
        const template = persistedSourceTemplates.find((entry) => entry.id === 'self')!;
        const sourceMeta = { template: 'self', year: 2026 };
        template.enabled = false;
        try {
            await expectReject(
                authoring.prepareManagedProblemDraft('system', {
                    workingTitle: '停用来源',
                    difficulty: 1,
                    sourceMeta,
                    mindmapNodeIds: [leaf.toHexString()],
                }),
                TestValidationError,
            );
            const publication = await authoring.prepareManagedProblemPublication('system', {
                docId: 101,
                sourceMeta,
                knowledgeMapId: primaryMapId,
                managedAuthoring: { workingTitle: '已存在的草稿', metadataStatus: 'draft', selectedMindmapNodeIds: [leaf] },
            });
            expect(publication.tags).to.deep.equal(['自命题', '2026自命题', '模拟']);
        } finally {
            template.enabled = true;
        }
    });

    it('normalizes a durable batch identity only at the canonical draft boundary', async () => {
        const nodeId = new ObjectId('64b000000000000000000012');
        mindmapMaps[0].rootNodeId = nodeId;
        mindmapDocs = [{ _id: nodeId, mapId: primaryMapId, parentId: null, topic: '模拟', tags: ['模拟'] }];
        const prepared = await authoring.prepareManagedProblemDraft('system', {
            workingTitle: '批量题目',
            content: 'statement',
            statementFormat: 'legacy-import-v1',
            difficulty: 3,
            sourceMeta: { template: 'nowcoder_summer', year: 2026, round: 1 },
            mindmapNodeIds: [nodeId.toHexString()],
            batchImport: { batchId: 'nowcoder-2026-summer-1', sourceProblemCode: 'A', fingerprint: 'A'.repeat(64) },
        });
        expect(prepared.batchImport).to.deep.equal({
            batchId: 'nowcoder-2026-summer-1',
            sourceProblemCode: 'A',
            identity: 'nowcoder-2026-summer-1:A',
            fingerprint: 'a'.repeat(64),
        });
        await expectReject(
            authoring.prepareManagedProblemDraft('system', {
                workingTitle: '批量题目',
                content: 'statement',
                statementFormat: 'legacy-import-v1',
                difficulty: 3,
                sourceMeta: { template: 'nowcoder_summer', year: 2026, round: 1 },
                mindmapNodeIds: [nodeId.toHexString()],
                batchImport: { batchId: 'bad id', sourceProblemCode: 'A', fingerprint: 'a'.repeat(64) },
            }),
            TestValidationError,
        );
    });

    it('rejects invalid source and partial training placement while allowing an empty draft selection', async () => {
        await expectReject(
            authoring.prepareManagedProblemDraft('system', {
                workingTitle: '题目',
                content: 'statement',
                statementFormat: 'legacy-import-v1',
                difficulty: 4,
                sourceMeta: { template: 'unknown', year: 2026 },
                mindmapNodeIds: [],
            }),
            TestValidationError,
        );
        const draft = await authoring.prepareManagedProblemDraft('system', {
            workingTitle: '题目',
            content: 'statement',
            statementFormat: 'legacy-import-v1',
            difficulty: 4,
            sourceMeta: { template: 'self', year: 2026 },
            mindmapNodeIds: [],
        });
        expect(draft.knowledgeMapId.equals(primaryMapId)).to.equal(true);
        expect(draft.selectedMindmapNodeIds).to.deep.equal([]);
        await expectReject(
            authoring.prepareManagedProblemPublication('system', {
                docId: 101,
                sourceMeta: { template: 'self', year: 2026 },
                knowledgeMapId: draft.knowledgeMapId,
                managedAuthoring: {
                    workingTitle: draft.workingTitle,
                    selectedMindmapNodeIds: [],
                    metadataStatus: 'draft',
                },
            }),
            TestMetadataConflictError,
        );

        const nodeId = new ObjectId('64b000000000000000000012');
        mindmapMaps[0].rootNodeId = nodeId;
        mindmapDocs = [{ _id: nodeId, mapId: primaryMapId, parentId: null, topic: '基础', tags: ['基础'] }];
        await expectReject(
            authoring.prepareManagedProblemDraft('system', {
                workingTitle: '题目',
                content: 'statement',
                statementFormat: 'legacy-import-v1',
                difficulty: 4,
                sourceMeta: { template: 'self', year: 2026 },
                mindmapNodeIds: [nodeId.toHexString()],
                pendingTrainingPlacement: { trainingId: trainingId.toHexString(), chapterId: '' },
            }),
            TestValidationError,
        );
    });

    it('revalidates stored ObjectIds and rejects a duplicate pending training placement before publish', async () => {
        const root = new ObjectId('64b000000000000000000011');
        const leaf = new ObjectId('64b000000000000000000012');
        mindmapDocs = [
            { _id: root, mapId: primaryMapId, parentId: null, topic: '数据结构', tags: ['数据结构'] },
            { _id: leaf, mapId: primaryMapId, parentId: root, topic: '线段树', tags: ['线段树'] },
        ];
        const pdoc = {
            docId: 101,
            sourceMeta: { template: 'pat_basic' as const, year: 2026, season: 'spring' as const },
            knowledgeMapId: primaryMapId,
            managedAuthoring: {
                workingTitle: '线段树练习',
                selectedMindmapNodeIds: [leaf],
                metadataStatus: 'draft' as const,
                pendingTrainingPlacement: { trainingId, chapterId: 1 },
            },
        };
        const prepared = await authoring.prepareManagedProblemPublication('system', pdoc);
        expect(prepared.tags).to.deep.equal(['PAT乙级', '2026春', '数据结构', '线段树']);
        expect(prepared.pendingTrainingPlacement).to.deep.equal({ trainingId, chapterId: 1 });

        trainingDocs[0].dag[0].pids.push(101);
        await expectReject(authoring.prepareManagedProblemPublication('system', pdoc), TestMetadataConflictError);

        trainingDocs[0].dag[0].pids = [];
        trainingDocs[0].dag.push({ _id: 2, title: '历史章节', requireNids: [], pids: ['101'] });
        await expectReject(authoring.prepareManagedProblemPublication('system', pdoc), TestMetadataConflictError);
    });

    it('gates private course nodes by actor in mindmap options, canonical tag options, tag preview, and filtered materialization (X06/A68/A70)', async () => {
        const mergedRoot = new ObjectId('64b000000000000000000100');
        const publicCourse = new ObjectId('64b000000000000000000101');
        const hiddenCourse = new ObjectId('64b000000000000000000102');
        const privateCourse = new ObjectId('64b000000000000000000103');
        const publicLeaf = new ObjectId('64b000000000000000000111');
        const hiddenLeaf = new ObjectId('64b000000000000000000112');
        const privateLeaf = new ObjectId('64b000000000000000000113');
        const stamp = new Date('2026-10-16T00:00:00.000Z');
        mindmapMaps = [
            { _id: primaryMapId, title: '知识图谱', rootNodeId: mergedRoot, visibility: 'public', layoutDirection: 'RIGHT', createdAt: stamp, updatedAt: stamp },
        ];
        mindmapDocs = [
            { _id: mergedRoot, mapId: primaryMapId, parentId: null, topic: '知识图谱', tags: [], problemIds: [], order: 0, createdAt: stamp, updatedAt: stamp },
            { _id: publicCourse, mapId: primaryMapId, parentId: mergedRoot, topic: '公开课', tags: [], problemIds: [], courseVisibility: 'public', ownerUids: [], order: 1, createdAt: stamp, updatedAt: stamp },
            { _id: hiddenCourse, mapId: primaryMapId, parentId: mergedRoot, topic: '隐藏课', tags: [], problemIds: [], courseVisibility: 'hidden', ownerUids: [7], order: 2, createdAt: stamp, updatedAt: stamp },
            { _id: privateCourse, mapId: primaryMapId, parentId: mergedRoot, topic: '私人课', tags: [], problemIds: [], courseVisibility: 'private', ownerUids: [7], order: 3, createdAt: stamp, updatedAt: stamp },
            { _id: publicLeaf, mapId: primaryMapId, parentId: publicCourse, topic: '公开知识点', tags: ['公开标签'], problemIds: [], order: 1, createdAt: stamp, updatedAt: stamp },
            { _id: hiddenLeaf, mapId: primaryMapId, parentId: hiddenCourse, topic: '隐藏知识点', tags: ['隐藏标签'], problemIds: [], order: 1, createdAt: stamp, updatedAt: stamp },
            { _id: privateLeaf, mapId: primaryMapId, parentId: privateCourse, topic: '私人知识点', tags: ['私人标签'], problemIds: [], order: 1, createdAt: stamp, updatedAt: stamp },
        ];
        const makeActor = (uid: number, isAdmin = false) => ({
            _id: uid,
            hasPriv: (...privs: number[]) => isAdmin && privs.includes(1),
        });
        const owner = makeActor(7, false);
        const stranger = makeActor(99, false);
        const admin = makeActor(1, true);

        // No actor & unrelated teacher: public + hidden (A70), NEVER private (A68)
        const noActorOpts = await authoring.listKnowledgeMindmapOptions();
        expect(noActorOpts.map((o: any) => o.id)).to.deep.equal([publicLeaf.toHexString(), hiddenLeaf.toHexString()]);
        const strangerOpts = await authoring.listKnowledgeMindmapOptions({ actor: stranger } as any);
        expect(strangerOpts.map((o: any) => o.id)).to.deep.equal([publicLeaf.toHexString(), hiddenLeaf.toHexString()]);

        // Public-only options (includeHidden: false): public ONLY
        const publicOnlyOpts = await authoring.listKnowledgeMindmapOptions({ includeHidden: false, actor: admin } as any);
        expect(publicOnlyOpts.map((o: any) => o.id)).to.deep.equal([publicLeaf.toHexString()]);

        // Owner and admin see private node too
        const ownerOpts = await authoring.listKnowledgeMindmapOptions({ actor: owner } as any);
        expect(ownerOpts.map((o: any) => o.id)).to.include(privateLeaf.toHexString());
        const adminOpts = await authoring.listKnowledgeMindmapOptions({ actor: admin } as any);
        expect(adminOpts.map((o: any) => o.id)).to.include(privateLeaf.toHexString());

        // Tag preview with actor rejects unauthorized private node, accepts owner
        await expectReject(
            authoring.previewProgrammingTagNormalization({
                domainId: 'system',
                docId: 500,
                currentTags: [],
                currentKnowledgeMapId: primaryMapId,
                currentKnowledgeNodeIds: [],
                targetKnowledgeMapId: primaryMapId,
                selectedNodeIds: [privateLeaf.toHexString()],
                actor: stranger,
            } as any),
            TestMetadataConflictError,
        );
        const ownerPreview = await authoring.previewProgrammingTagNormalization({
            domainId: 'system',
            docId: 500,
            currentTags: [],
            currentKnowledgeMapId: primaryMapId,
            currentKnowledgeNodeIds: [],
            targetKnowledgeMapId: primaryMapId,
            selectedNodeIds: [privateLeaf.toHexString()],
            actor: owner,
        } as any);
        expect(ownerPreview.nextTags).to.include('私人标签');

        // X06: filterUnauthorizedPrivate keeps public path and drops private path on the same problem
        const filtered = await authoring.materializeKnowledgeMindmapTags([publicLeaf, privateLeaf], {
            knowledgeMapId: primaryMapId,
            requireMap: true,
            actor: stranger,
            filterUnauthorizedPrivate: true,
        } as any);
        expect(filtered.nodePaths.map((p: any) => p.id)).to.deep.equal([publicLeaf.toHexString()]);
        expect(filtered.nodeIds.map((id: any) => id.toHexString())).to.deep.equal([publicLeaf.toHexString()]);
    });
});
