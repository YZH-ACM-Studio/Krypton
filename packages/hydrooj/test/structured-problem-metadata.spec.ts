import { installSourceTemplateFixture } from './helpers/source-template-fixture';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';
installSourceTemplateFixture();
const { assertNoCanonicalProblemPrimitiveMutation, canonicalizeStructuredKnowledgePatch } =
    require('../src/model/structured-problem-metadata') as typeof import('../src/model/structured-problem-metadata');

const Module = require('module');
const context = { domainId: 'system', pid: 17, actor: 42, operation: 'test' };
const knowledgeMapId = new ObjectId('507f1f77bcf86cd799439010');
const secondPublicMapId = new ObjectId('507f1f77bcf86cd799439099');
const nodeA = new ObjectId('507f1f77bcf86cd799439011');
const nodeB = new ObjectId('507f1f77bcf86cd799439012');
const managedAuthoringPath = require.resolve('../src/model/managed-problem-authoring.ts');
const previousManagedAuthoringCache = require.cache[managedAuthoringPath];
const savedHydro = (global as any).Hydro;

let publishedNodeSet = new Set<string>([nodeA.toHexString(), nodeB.toHexString()]);
const materializeOptionsCalls: Array<Record<string, unknown>> = [];

(global as any).Hydro = {
    ...(savedHydro || {}),
    model: {
        ...((savedHydro && savedHydro.model) || {}),
        mindmap: {
            async hasPublishedPublicMindmapNode(ids: unknown) {
                if (!Array.isArray(ids)) return false;
                return ids.some((id) => publishedNodeSet.has(id instanceof ObjectId ? id.toHexString() : String(id)));
            },
        },
    },
};

require.cache[managedAuthoringPath] = {
    id: managedAuthoringPath,
    filename: managedAuthoringPath,
    loaded: true,
    exports: {
        async materializeKnowledgeMindmapTags(input: unknown, options: Record<string, unknown> = {}) {
            materializeOptionsCalls.push({ ...options });
            const nodeIds = Array.isArray(input) ? input : [];
            const mapIds = nodeIds.map((id) =>
                String(id) === nodeB.toHexString() ? secondPublicMapId : knowledgeMapId,
            );
            const tags = [...new Set(nodeIds.map((id) => (String(id) === nodeB.toHexString() ? '数据结构' : '图论')))];
            return { mapId: mapIds[0], mapIds, nodeIds, tags };
        },
    },
} as NodeModule;

beforeEach(() => {
    publishedNodeSet = new Set<string>([nodeA.toHexString(), nodeB.toHexString()]);
    materializeOptionsCalls.length = 0;
});

after(() => {
    if (previousManagedAuthoringCache) require.cache[managedAuthoringPath] = previousManagedAuthoringCache;
    else delete require.cache[managedAuthoringPath];
    (global as any).Hydro = savedHydro;
});

async function captureFailure(run: () => unknown | Promise<unknown>): Promise<Error> {
    try {
        await run();
    } catch (error) {
        return error as Error;
    }
    throw new Error('Expected operation to fail');
}

describe('P3.16 canonical structured metadata guard (v3 multi-public-map & hard gate)', () => {
    it('materializes a non-empty node pair through the lazy loader instead of native ESM resolution', async () => {
        const originalLoad = Module._load;
        const canonicalNode = { toHexString: () => nodeA.toHexString() };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === './managed-problem-authoring' && parent?.filename.endsWith('structured-problem-metadata.ts')) {
                return {
                    async materializeKnowledgeMindmapTags() {
                        return { mapId: knowledgeMapId, mapIds: [knowledgeMapId], nodeIds: [canonicalNode], tags: ['图论'] };
                    },
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            const patch: any = { tag: ['图论'], knowledgeNodeIds: [nodeA.toHexString()] };
            const required = await canonicalizeStructuredKnowledgePatch({ problemKind: 'single', hidden: true }, patch, {}, context, 'request');
            expect(required).to.equal(true);
            expect(patch.knowledgeNodeIds).to.deep.equal([canonicalNode]);
        } finally {
            Module._load = originalLoad;
        }
    });

    it('rejects converting a legacy programming problem into a structured kind', async () => {
        const error = await captureFailure(() =>
            canonicalizeStructuredKnowledgePatch({}, { problemKind: 'single', tag: [], knowledgeNodeIds: [] }, {}, context, 'request'),
        );
        expect(error).to.have.property('name', 'ValidationError');
    });

    it('requires a validated knowledge pair to survive every before hook', async () => {
        const patch: Record<string, unknown> = {
            problemKind: 'single',
            tag: ['图论'],
            knowledgeNodeIds: [nodeA.toHexString()],
        };
        const required = await canonicalizeStructuredKnowledgePatch({ problemKind: 'single', hidden: true }, patch, {}, context, 'request', {
            requireKnowledgePair: true,
        });
        expect(required).to.equal(true);
        delete patch.tag;
        delete patch.knowledgeNodeIds;

        const error = await captureFailure(() =>
            canonicalizeStructuredKnowledgePatch({ problemKind: 'single', hidden: true }, patch, {}, context, 'after-hook', {
                requireKnowledgePair: required,
            }),
        );
        expect(error).to.have.property('name', 'ValidationError');
    });

    it('rejects dotted and piecemeal canonical mutations', async () => {
        const dotted = await captureFailure(() =>
            canonicalizeStructuredKnowledgePatch({ problemKind: 'single', hidden: true }, { 'tag.0': 'forged' } as any, {}, context, 'request'),
        );
        expect(dotted).to.have.property('name', 'ValidationError');
        const push = await captureFailure(() => assertNoCanonicalProblemPrimitiveMutation('knowledgeNodeIds', context, 'push'));
        const inc = await captureFailure(() => assertNoCanonicalProblemPrimitiveMutation('tag.0', context, 'inc'));
        expect(push).to.have.property('name', 'ValidationError');
        expect(inc).to.have.property('name', 'ValidationError');
    });

    it('requires an atomic tag and node pair and protects public/schoolBank problems from clearing their last published public node', async () => {
        const convertedPublic = { problemKind: 'programming' as const, hidden: false, knowledgeNodeIds: [nodeA], tag: ['PAT乙级', '图论'] };
        const tagOnly = await captureFailure(() => canonicalizeStructuredKnowledgePatch(convertedPublic, { tag: ['forged'] }, {}, context, 'request'));
        const nodesOnly = await captureFailure(() =>
            canonicalizeStructuredKnowledgePatch(convertedPublic, { knowledgeNodeIds: [] }, {}, context, 'request'),
        );
        expect(tagOnly).to.have.property('name', 'ValidationError');
        expect(nodesOnly).to.have.property('name', 'ValidationError');
        const emptyPairOnPublic = await captureFailure(() =>
            canonicalizeStructuredKnowledgePatch(convertedPublic, { tag: ['PAT乙级'], knowledgeNodeIds: [] }, {}, context, 'request'),
        );
        expect(emptyPairOnPublic).to.have.property('name', 'PUBLIC_MINDMAP_NODE_REQUIRED');
    });

    it('allows empty knowledgeNodeIds for hidden private non-schoolBank problems and multi-public-map mounting without single knowledgeMapId', async () => {
        const patchEmpty: any = { tag: [], knowledgeNodeIds: [] };
        const required = await canonicalizeStructuredKnowledgePatch(
            { problemKind: 'single', hidden: true, tag: [] },
            patchEmpty,
            {},
            context,
            'request',
            { requireKnowledgePair: true },
        );
        expect(required).to.equal(true);
        expect(patchEmpty).to.deep.equal({ tag: [], knowledgeNodeIds: [] });

        const patchMultiMap: any = { tag: ['图论', '数据结构'], knowledgeNodeIds: [nodeA, nodeB] };
        await canonicalizeStructuredKnowledgePatch(
            { problemKind: 'single', hidden: false, knowledgeNodeIds: [nodeA], tag: ['图论'] },
            patchMultiMap,
            {},
            context,
            'request',
        );
        expect(patchMultiMap.knowledgeNodeIds).to.deep.equal([nodeA, nodeB]);
        expect(patchMultiMap.tag).to.deep.equal(['图论', '数据结构']);
    });

    it('preserves flat import tags on a hidden programming draft at the trusted creation boundary', async () => {
        const patch: any = { tag: ['legacy import tag'], knowledgeNodeIds: [] };
        const required = await canonicalizeStructuredKnowledgePatch(
            { problemKind: 'programming', hidden: true, tag: ['legacy import tag'] },
            patch,
            {},
            context,
            'after-hook',
            { requireKnowledgePair: true, allowEmptyKnowledgeNodes: true },
        );
        expect(required).to.equal(true);
        expect(patch).to.deep.equal({ tag: ['legacy import tag'], knowledgeNodeIds: [] });
    });

    it('allows a trusted raw tag write to remain an unconverted legacy programming problem', async () => {
        const required = await canonicalizeStructuredKnowledgePatch(
            { problemKind: 'programming' },
            { tag: ['external legacy tag'] },
            {},
            context,
            'request',
        );
        expect(required).to.equal(false);
    });

    it('passes requirePublished: true when effectiveHidden !== true or effectiveInSchoolBank is true, and false for hidden private problems', async () => {
        // Hidden private problem -> requirePublished: false
        await canonicalizeStructuredKnowledgePatch(
            { problemKind: 'single', hidden: true },
            { tag: ['图论'], knowledgeNodeIds: [nodeA] },
            {},
            context,
            'request',
        );
        expect(materializeOptionsCalls.at(-1)?.requirePublished).to.equal(false);

        // Public problem -> requirePublished: true
        await canonicalizeStructuredKnowledgePatch(
            { problemKind: 'single', hidden: false },
            { tag: ['图论'], knowledgeNodeIds: [nodeA] },
            {},
            context,
            'request',
        );
        expect(materializeOptionsCalls.at(-1)?.requirePublished).to.equal(true);

        // Hidden problem in schoolBank -> requirePublished: true
        await canonicalizeStructuredKnowledgePatch(
            { problemKind: 'single', hidden: true, schoolBank: { sharedBy: 42, sharedAt: new Date() } },
            { tag: ['图论'], knowledgeNodeIds: [nodeA] },
            {},
            context,
            'request',
        );
        expect(materializeOptionsCalls.at(-1)?.requirePublished).to.equal(true);
    });
});
