import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import {
    knowledgeNodeCompletionCounts,
    loadPublicProfileMindmapNodes,
    problemSetCompletionCount,
    rankCompletionItems,
} from '../src/lib/user-profile-progress';

const root = resolve(__dirname, '..');

describe('user profile completion histograms', () => {
    it('ranks by completed count and drops empty rows', () => {
        expect(
            rankCompletionItems([
                { id: 'b', title: '图论', count: 2 },
                { id: 'a', title: '基础', count: 2 },
                { id: 'c', title: '空', count: 0 },
                { id: 'd', title: '最多', count: 5 },
            ]),
        ).to.deep.equal([
            { id: 'd', title: '最多', count: 5 },
            { id: 'a', title: '基础', count: 2 },
            { id: 'b', title: '图论', count: 2 },
        ]);
    });

    it('counts global AC into a problem set and ignores extra ACs', () => {
        expect(
            problemSetCompletionCount({
                setPids: [1, 2, 2, 3],
                visibleAcPids: new Set([2, 3, 9]),
                integrity: false,
                scopedDonePids: new Set([1]),
            }),
        ).to.equal(2);
    });

    it('uses scoped completions for integrity sets and still hides unseen problems', () => {
        expect(
            problemSetCompletionCount({
                setPids: [1, 2, 3],
                visibleAcPids: new Set([1, 2, 3]),
                integrity: true,
                scopedDonePids: new Set([2]),
            }),
        ).to.equal(1);
        expect(
            problemSetCompletionCount({
                setPids: [1, 2],
                visibleAcPids: new Set([1]),
                integrity: true,
                scopedDonePids: new Set([1, 2]),
            }),
        ).to.equal(1);
    });

    it('counts each public node once per problem across multiple public maps and rejects malformed ids', () => {
        expect(
            knowledgeNodeCompletionCounts({
                problems: [
                    { docId: 1, knowledgeNodeIds: ['n-graph', 'n-graph', 'n-process'] },
                    { docId: 2, knowledgeNodeIds: ['n-graph', 'n-hidden', 'n-teacher'] },
                    { docId: 3 },
                ],
                publicNodes: [
                    { id: 'n-graph', title: '图论', kind: 'public', publicVisibility: 'public', href: '/mindmap?map=m1&node=n-graph', subtitle: '算法' },
                    { id: 'n-dp', title: '动态规划', kind: 'public', publicVisibility: 'public', href: '/mindmap?map=m1&node=n-dp' },
                    { id: 'n-process', title: '进程', kind: 'public', publicVisibility: 'public', href: '/mindmap?map=m2&node=n-process' },
                    // Non-public maps must be ignored even if accidentally passed in
                    { id: 'n-hidden', title: '仅教师', kind: 'public', publicVisibility: 'teachers_only', href: '/mindmap?map=m3&node=n-hidden' },
                    { id: 'n-teacher', title: '教师私图', kind: 'teacher', href: '/teach/mindmaps/m4/edit' },
                ],
            }),
        ).to.deep.equal([
            { id: 'n-graph', title: '图论', count: 2, href: '/mindmap?map=m1&node=n-graph', subtitle: '算法' },
            { id: 'n-process', title: '进程', count: 1, href: '/mindmap?map=m2&node=n-process' },
        ]);
        expect(() => knowledgeNodeCompletionCounts({ problems: [{ docId: 8, knowledgeNodeIds: 'n-graph' }], publicNodes: [] })).to.throw(
            /invalid knowledgeNodeIds/,
        );
    });

    it('unions knowledgeNodeIds and managedAuthoring.selectedMindmapNodeIds across multiple public maps without legacy problemIds or knowledgeMapId gating', () => {
        const graphId = new ObjectId();
        const dpId = new ObjectId();
        const treeId = new ObjectId();
        const mapA = new ObjectId();
        const mapB = new ObjectId();

        expect(
            knowledgeNodeCompletionCounts({
                problems: [
                    // Mounted across BOTH mapA and mapB (even if legacy knowledgeMapId points only to mapA)
                    {
                        docId: 10,
                        authoringMode: 'managed',
                        knowledgeMapId: mapA,
                        knowledgeNodeIds: [graphId, dpId],
                        managedAuthoring: { selectedMindmapNodeIds: [graphId] },
                    },
                    // Duplicate problem entry for docId 10 must not double-count
                    {
                        docId: 10,
                        knowledgeNodeIds: [graphId],
                    },
                    // Managed problem with selectedMindmapNodeIds -> dp
                    {
                        docId: 11,
                        authoringMode: 'managed',
                        managedAuthoring: { selectedMindmapNodeIds: [dpId] },
                    },
                    // Problem 12 has no canonical public knowledgeNodeIds; legacy problemIds / teacher problemDocIds must NOT count
                    {
                        docId: 12,
                    },
                ],
                publicNodes: [
                    {
                        id: graphId.toHexString(),
                        title: '图论',
                        kind: 'public',
                        publicVisibility: 'public',
                        mapId: mapA.toHexString(),
                        href: `/mindmap?map=${mapA.toHexString()}&node=${graphId.toHexString()}`,
                    },
                    {
                        id: dpId.toHexString(),
                        title: '动态规划',
                        kind: 'public',
                        publicVisibility: 'public',
                        mapId: mapB.toHexString(),
                        href: `/mindmap?map=${mapB.toHexString()}&node=${dpId.toHexString()}`,
                    },
                    {
                        id: treeId.toHexString(),
                        title: '树结构',
                        kind: 'public',
                        publicVisibility: 'public',
                        mapId: mapB.toHexString(),
                        href: `/mindmap?map=${mapB.toHexString()}&node=${treeId.toHexString()}`,
                    },
                ],
            }),
        ).to.deep.equal([
            { id: dpId.toHexString(), title: '动态规划', count: 2, href: `/mindmap?map=${mapB.toHexString()}&node=${dpId.toHexString()}` },
            { id: graphId.toHexString(), title: '图论', count: 1, href: `/mindmap?map=${mapA.toHexString()}&node=${graphId.toHexString()}` },
        ]);

        // Fail fast on malformed managedAuthoring / selectedMindmapNodeIds
        expect(() =>
            knowledgeNodeCompletionCounts({
                problems: [{ docId: 1, managedAuthoring: null }],
                publicNodes: [],
            }),
        ).to.throw(/invalid managedAuthoring/);
        expect(() =>
            knowledgeNodeCompletionCounts({
                problems: [{ docId: 1, managedAuthoring: { selectedMindmapNodeIds: 'n-dp' } }],
                publicNodes: [],
            }),
        ).to.throw(/invalid managedAuthoring\.selectedMindmapNodeIds/);
    });

    it('loads profile public nodes strictly from kind:public and publicVisibility:public maps without calling getMergedMap', async () => {
        const pubMap1 = new ObjectId();
        const pubRoot1 = new ObjectId();
        const pubNode1 = new ObjectId();
        const pubMap2 = new ObjectId();
        const pubRoot2 = new ObjectId();
        const pubNode2 = new ObjectId();
        const teachersOnlyMap = new ObjectId();
        const draftMap = new ObjectId();
        const teacherMap = new ObjectId();

        let calledMerged = false;
        const requestedVisibilities: unknown[] = [];
        const mindmapService = {
            async getMergedMap() {
                calledMerged = true;
                throw new Error('getMergedMap must never be called');
            },
            async listPublicMindmaps(options?: { visibilities?: readonly string[] }) {
                requestedVisibilities.push(options?.visibilities);
                return [
                    { _id: pubMap1, kind: 'public', publicVisibility: 'public', title: '算法', rootNodeId: pubRoot1 },
                    { _id: pubMap2, kind: 'public', publicVisibility: 'public', title: '数据结构', rootNodeId: pubRoot2 },
                    // Even if stub leaks non-public or teacher maps, loader must fail closed and ignore them
                    { _id: teachersOnlyMap, kind: 'public', publicVisibility: 'teachers_only', title: '仅教师', rootNodeId: new ObjectId() },
                    { _id: draftMap, kind: 'public', publicVisibility: 'draft', title: '草稿', rootNodeId: new ObjectId() },
                    { _id: teacherMap, kind: 'teacher', title: '私人图', rootNodeId: new ObjectId() },
                ];
            },
            async getPublicMindmapSnapshot(mapId: ObjectId) {
                if (mapId.equals(pubMap1)) {
                    return {
                        config: { _id: pubMap1, kind: 'public', publicVisibility: 'public', title: '算法', rootNodeId: pubRoot1 },
                        nodes: [
                            { _id: pubRoot1, mapId: pubMap1, parentId: null, topic: '算法' },
                            { _id: pubNode1, mapId: pubMap1, parentId: pubRoot1, topic: '图论' },
                        ],
                    };
                }
                if (mapId.equals(pubMap2)) {
                    return {
                        config: { _id: pubMap2, kind: 'public', publicVisibility: 'public', title: '数据结构', rootNodeId: pubRoot2 },
                        nodes: [
                            { _id: pubRoot2, mapId: pubMap2, parentId: null, topic: '数据结构' },
                            { _id: pubNode2, mapId: pubMap2, parentId: pubRoot2, topic: '平衡树' },
                        ],
                    };
                }
                throw new Error(`unexpected snapshot read for non-public map ${mapId.toHexString()}`);
            },
        };

        const loaded = await loadPublicProfileMindmapNodes(mindmapService);
        expect(calledMerged).to.equal(false);
        expect(requestedVisibilities).to.deep.equal([['public']]);
        expect(loaded).to.deep.equal([
            {
                id: pubNode1.toHexString(),
                title: '图论',
                kind: 'public',
                publicVisibility: 'public',
                mapId: pubMap1.toHexString(),
                href: `/mindmap?map=${pubMap1.toHexString()}&node=${pubNode1.toHexString()}`,
                subtitle: '算法',
            },
            {
                id: pubNode2.toHexString(),
                title: '平衡树',
                kind: 'public',
                publicVisibility: 'public',
                mapId: pubMap2.toHexString(),
                href: `/mindmap?map=${pubMap2.toHexString()}&node=${pubNode2.toHexString()}`,
                subtitle: '数据结构',
            },
        ]);
    });

    it('wires handler/user.ts to loadPublicProfileMindmapNodes and cleans all legacy single-tree mindmap calls', () => {
        const source = readFileSync(resolve(root, 'src/handler/user.ts'), 'utf8');
        expect(source).to.include('loadPublicProfileMindmapNodes');
        expect(source).to.include('knowledgeNodeCompletionCounts');
        expect(source).to.include("'knowledgeNodeIds'");
        expect(source).to.include("'managedAuthoring'");
        expect(source).to.include('delete pdoc.managedAuthoring');
        expect(source).not.to.include('listPublicMaps');
        expect(source).not.to.include('getPublicSnapshot');
        expect(source).not.to.include('getMergedMap');
        expect(source).not.to.include('courseVisibility');
        expect(source).not.to.include('knowledgeMapId');
    });
});
