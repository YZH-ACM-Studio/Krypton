import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import {
    knowledgeNodeCompletionCounts,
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

    it('counts each public node once per problem, keeps its course link and rejects malformed ids', () => {
        expect(
            knowledgeNodeCompletionCounts({
                problems: [
                    { docId: 1, knowledgeNodeIds: ['n-graph', 'n-graph', 'n-process'] },
                    { docId: 2, knowledgeNodeIds: ['n-graph', 'n-hidden'] },
                    { docId: 3 },
                ],
                publicNodes: [
                    { id: 'n-graph', title: '图论', href: '/mindmap?course=algo', subtitle: '算法知识图谱' },
                    { id: 'n-dp', title: '动态规划', href: '/mindmap?course=algo' },
                    { id: 'n-process', title: '进程', href: '/mindmap?course=os' },
                ],
            }),
        ).to.deep.equal([
            { id: 'n-graph', title: '图论', count: 2, href: '/mindmap?course=algo', subtitle: '算法知识图谱' },
            { id: 'n-process', title: '进程', count: 1, href: '/mindmap?course=os' },
        ]);
        expect(() => knowledgeNodeCompletionCounts({ problems: [{ docId: 8, knowledgeNodeIds: 'n-graph' }], publicNodes: [] })).to.throw(
            /invalid knowledgeNodeIds/,
        );
    });

    it('unions knowledgeNodeIds, managedAuthoring.selectedMindmapNodeIds, and node.problemIds without double-counting', () => {
        const graphId = new ObjectId();
        const dpId = new ObjectId();
        const treeId = new ObjectId();
        const mapId = new ObjectId();

        expect(
            knowledgeNodeCompletionCounts({
                problems: [
                    // Problem 10: linked to graph via ALL THREE sources (must count ONCE for graph)
                    {
                        docId: 10,
                        authoringMode: 'managed',
                        knowledgeMapId: mapId,
                        knowledgeNodeIds: [graphId],
                        managedAuthoring: { selectedMindmapNodeIds: [graphId] },
                    },
                    // Duplicate problem entry for docId 10 must also not double-count
                    {
                        docId: 10,
                        knowledgeMapId: mapId,
                        knowledgeNodeIds: [graphId],
                    },
                    // Problem 11: pre-P2.29 managed problem with only selectedMindmapNodeIds -> dp + also included in tree.problemIds
                    {
                        docId: 11,
                        authoringMode: 'managed',
                        knowledgeMapId: mapId,
                        managedAuthoring: { selectedMindmapNodeIds: [dpId] },
                    },
                    // Problem 12: no knowledgeNodeIds / knowledgeMapId at all, included only via node.problemIds -> tree
                    {
                        docId: 12,
                    },
                ],
                publicNodes: [
                    {
                        id: graphId.toHexString(),
                        title: '图论',
                        href: '/mindmap?course=algo',
                        knowledgeMapId: mapId.toHexString(),
                        problemIds: ['10', '10', '999'], // 999 not AC'd, 10 duplicated
                    },
                    {
                        id: dpId.toHexString(),
                        title: '动态规划',
                        href: '/mindmap?course=algo',
                        knowledgeMapId: mapId.toHexString(),
                        problemIds: [],
                    },
                    {
                        id: treeId.toHexString(),
                        title: '树结构',
                        href: '/mindmap?course=algo',
                        knowledgeMapId: mapId.toHexString(),
                        problemIds: ['11', '12'],
                    },
                ],
            }),
        ).to.deep.equal([
            { id: treeId.toHexString(), title: '树结构', count: 2, href: '/mindmap?course=algo' },
            { id: dpId.toHexString(), title: '动态规划', count: 1, href: '/mindmap?course=algo' },
            { id: graphId.toHexString(), title: '图论', count: 1, href: '/mindmap?course=algo' },
        ]);

        // Fail fast on malformed managedAuthoring / selectedMindmapNodeIds / node.problemIds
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
        expect(() =>
            knowledgeNodeCompletionCounts({
                problems: [{ docId: 1 }],
                publicNodes: [{ id: 'n-tree', title: '树', problemIds: '1' }],
            }),
        ).to.throw(/invalid problemIds/);
        expect(() =>
            knowledgeNodeCompletionCounts({
                problems: [{ docId: 1 }],
                publicNodes: [{ id: 'n-tree', title: '树', problemIds: ['P1001'] }],
            }),
        ).to.throw(/invalid problemIds\[0\]/);
    });

    it('wires the user page to problem-set and knowledge-node completions', () => {
        const source = readFileSync(resolve(root, 'src/handler/user.ts'), 'utf8');
        expect(source).to.include("from '../lib/user-profile-progress'");
        expect(source).to.include('problemSetCompletionCount');
        expect(source).to.include('knowledgeNodeCompletionCounts');
        expect(source).to.include('practiceIntegrityService.listLatestPublished');
        expect(source).to.include('contextualCompletionService.getCompletedByScope(');
        expect(source).to.include("'knowledgeNodeIds'");
        expect(source).to.include("'managedAuthoring'");
        expect(source).to.include('problemIds: node.problemIds');
        expect(source).to.include('delete pdoc.managedAuthoring');
        expect(source).to.match(/subtitle:\s*maps\.length > 1/);
        expect(source).not.to.match(/title:\s*maps\.length > 1 && mapTitle \?/);
        expect(source).to.include('profileCourseNodeId(node, nodesById, rootId)');
        expect(source).to.include("if (course.courseVisibility === 'hidden') continue");
        expect(source).to.match(/href:\s*`\/mindmap\?course=\$\{courseId\}`/);
        expect(source).to.include("'knowledgeMapId'");
        expect(source).to.include('knowledgeMapId: mapId');
    });

    it('ignores a node id that belongs to a different knowledge map when both sides declare one', () => {
        expect(
            knowledgeNodeCompletionCounts({
                problems: [{ docId: 1, knowledgeNodeIds: ['n-graph'], knowledgeMapId: 'map-a' }],
                publicNodes: [{ id: 'n-graph', title: '图论', knowledgeMapId: 'map-b', href: '/mindmap?course=algo' }],
            }),
        ).to.deep.equal([]);
    });
});
