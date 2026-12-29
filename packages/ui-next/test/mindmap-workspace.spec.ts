import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MindmapApiError, mindmapProblemHref, mutateAdminNode } from '../src/pages/mindmap/api';
import { computeMindmapLayout, resolveRootBranchSides } from '../src/pages/mindmap/layout';
import { flattenMindmapTree, mergeMindmapTagDraft, planDrop } from '../src/pages/mindmap/tree';
import type { MindmapNode } from '../src/pages/mindmap/types.ts';

const workspaceRoot = resolve(import.meta.dirname, '../../..');
const version = '2026-12-29T00:00:00.000Z';

function read(relativePath: string): string {
  return readFileSync(resolve(workspaceRoot, relativePath), 'utf8');
}

function makeNode(id: string, parentId: string | null, order: number, extra: Partial<MindmapNode> = {}): MindmapNode {
  return {
    _id: id,
    mapId: 'map-a',
    parentId,
    topic: id,
    tags: [],
    order,
    createdAt: version,
    updatedAt: version,
    ...extra,
  };
}

describe('v3 multi-map dual-track mindmap workspace contracts', () => {
  it('enforces three isolated entrypoints, resolver registrations, and zero legacy single-tree or virtualAttribution UI', () => {
    const publicPage = read('packages/ui-next/src/pages/mindmap/index.tsx');
    const adminPage = read('packages/ui-next/src/pages/mindmap/admin.tsx');
    const teacherEditor = read('packages/ui-next/src/pages/teach/mindmaps/editor.tsx');
    const canvas = read('packages/ui-next/src/pages/mindmap/canvas.tsx');
    const resolver = read('packages/ui-next/src/pages/resolver.tsx');
    const sidebar = read('packages/ui-next/src/components/layout/sidebar.tsx');
    const inspector = read('packages/ui-next/src/pages/mindmap/inspector.tsx');
    const types = read('packages/ui-next/src/pages/mindmap/types.ts');
    const combined = [
      publicPage,
      adminPage,
      inspector,
      read('packages/ui-next/src/pages/mindmap/outline.tsx'),
      teacherEditor,
    ].join('\n');

    // Public page is strictly read-only
    expect(publicPage).not.to.include('courseEditHref');
    expect(publicPage).not.to.include('virtualAttribution');
    expect(publicPage).not.to.match(/<MindmapCanvas[\s\S]*?editable=\{/);
    expect(publicPage).to.include('virtualOwnerUid');
    expect(publicPage).to.include('side="bottom"');
    expect(publicPage).to.include('<Sheet');

    // Canvas stays read-only by default
    expect(canvas).to.include('editable = false');
    expect(canvas).to.include('nodesDraggable={editable}');

    // Admin page manages multiple public maps with 3-state visibility, virtual accounts, and batch migrate
    expect(adminPage).to.include('新建公共导图');
    expect(adminPage).to.include('staleMapId');
    expect(adminPage).to.include('<MindmapOutline');
    expect(adminPage).to.include('<MindmapCanvas');
    expect(adminPage).to.include('<MindmapInspector');
    expect(adminPage).to.include('migrateAdminNodeProblems');
    expect(adminPage).not.to.include('ownerUids');
    expect(adminPage).not.to.include('virtualAttribution');
    expect(adminPage).not.to.include('mindmap:merge-courses');
    for (const panel of ['outline', 'preview', 'inspector']) {
      expect(adminPage).to.include(`data-mindmap-panel="${panel}"`);
    }
    expect(adminPage).to.include('data-mindmap-canvas');
    expect(adminPage).to.include('aria-label="导图管理工作区"');
    expect(inspector).to.include('createPortal');
    expect(inspector).to.include('data-mindmap-problem-search="results"');
    expect(adminPage).to.include('<MiniTabs');
    expect(canvas).to.match(/aria-label=\{data\.collapsed/);

    // Teacher editor forbids tags input and uses PublicMindmapNodePickerDialog
    expect(teacherEditor).to.include('PublicMindmapNodePickerDialog');
    expect(teacherEditor).to.include('UpstreamPullDiffDialog');
    expect(teacherEditor).not.to.include('mergeMindmapTagDraft');

    // Resolver registers v3 templates and drops mindmap_course_edit.html
    expect(resolver).to.include("'mindmap_main.html': MindmapPage");
    expect(resolver).to.include("'admin_mindmap.html': AdminMindmapPage");
    expect(resolver).to.include("'teach_mindmaps.html': TeachMindmapsPage");
    expect(resolver).to.include("'teach_mindmap_edit.html': TeachMindmapEditPage");
    expect(resolver).not.to.include('mindmap_course_edit.html');
    expect(resolver).not.to.include('CourseNodeMindmapEditPage');

    // Sidebar exposes 我的导图 & 公共导图管理 (with PRIV_MANAGE_PUBLIC_MINDMAP) and drops mindmap_course_edit.html
    expect(sidebar).to.include('/teach/mindmaps');
    expect(sidebar).to.include('/admin/mindmap');
    expect(sidebar).to.include('PRIV_MANAGE_PUBLIC_MINDMAP');
    expect(sidebar).not.to.include('mindmap_course_edit.html');

    // Types cleanly drop legacy single-tree fields
    expect(types).not.to.include('courseVisibility');
    expect(types).not.to.include('ownerUids');
    expect(types).not.to.include('coursePins');
    expect(types).not.to.include('virtualAttribution');

    // No browser modal dialogs or localStorage hacks
    expect(combined).not.to.match(/\b(?:prompt|confirm|alert)\s*\(/);
    expect(combined).not.to.match(/localStorage|autosave|undo/i);
  });

  it('derives stable root sides solely from explicit sides and sibling order', () => {
    const nodes = [
      makeNode('root', null, 0),
      makeNode('a', 'root', 10, { layoutSide: 'right' }),
      makeNode('b', 'root', 20),
      makeNode('c', 'root', 30, { layoutSide: 'left' }),
      makeNode('d', 'root', 40),
    ];

    expect(Object.fromEntries(resolveRootBranchSides(nodes, 'root'))).to.deep.equal({
      a: 'right',
      c: 'left',
      b: 'left',
      d: 'right',
    });
    expect(Object.fromEntries(resolveRootBranchSides(nodes.slice().reverse(), 'root'))).to.deep.equal({
      a: 'right',
      c: 'left',
      b: 'left',
      d: 'right',
    });
  });

  it('keeps search ancestors visible and plans order/reparent drops without accepting arbitrary order values', () => {
    const nodes = [
      makeNode('root', null, 0),
      makeNode('a', 'root', 10),
      makeNode('b', 'root', 20),
      makeNode('a1', 'a', 10, { topic: '目标知识点', tags: ['graph'] }),
      makeNode('a2', 'a', 20),
    ];

    expect(flattenMindmapTree(nodes, 'root', new Set(), '目标').map((entry) => entry.node._id)).to.deep.equal([
      'root',
      'a',
      'a1',
    ]);
    expect(planDrop(nodes, 'a2', 'b', 'inside')).to.deep.equal({ newParentId: 'b', targetIndex: 0 });
    expect(planDrop(nodes, 'b', 'a', 'before')).to.deep.equal({ newParentId: 'root', targetIndex: 0 });
    expect(planDrop(nodes, 'a', 'b', 'after')).to.deep.equal({ newParentId: 'root', targetIndex: 1 });
  });

  it('treats uncommitted tag input as an effective value that map switching must protect', () => {
    expect(mergeMindmapTagDraft(['图论'], ' 最短路, 图论 ')).to.deep.equal(['图论', '最短路']);
    const inspector = read('packages/ui-next/src/pages/mindmap/inspector.tsx');
    expect(inspector).to.include('!sameStrings(effectiveTags, node.tags)');
    expect(inspector).to.include('{ tags: effectiveTags }');
  });

  it('keeps the production-shaped 274-node layout stable after adding map scope and ignores absolute positions', async () => {
    const nodes: MindmapNode[] = [makeNode('root', null, 0)];
    for (let branch = 0; branch < 8; branch += 1) {
      const branchId = `branch-${branch}`;
      nodes.push(makeNode(branchId, 'root', branch));
      for (let group = 0; group < 8; group += 1) {
        const groupId = `${branchId}-group-${group}`;
        nodes.push(makeNode(groupId, branchId, group));
        const leaves = group === 0 ? (branch === 0 ? 5 : 4) : 3;
        for (let leaf = 0; leaf < leaves; leaf += 1) nodes.push(makeNode(`${groupId}-leaf-${leaf}`, groupId, leaf));
      }
    }
    expect(nodes).to.have.lengthOf(274);
    for (const [index, node] of nodes.entries()) {
      (node as MindmapNode & { position?: { x: number; y: number } }).position = { x: index * 100, y: -index };
    }

    const first = await computeMindmapLayout(nodes, 'root');
    for (const node of nodes) {
      (node as MindmapNode & { position?: { x: number; y: number } }).position = { x: -999, y: 999 };
      node.mapId = 'map-b';
    }
    const second = await computeMindmapLayout(nodes, 'root');
    const compact = (layout: typeof first) => layout.nodes.map((node) => ({ id: node.id, position: node.position }));

    expect(first.nodes).to.have.lengthOf(274);
    expect(compact(second)).to.deep.equal(compact(first));
  });

  it('preserves the established RIGHT layout and renders DOWN maps as a vertical tree', async () => {
    const nodes = [
      makeNode('root', null, 0),
      makeNode('left', 'root', 10, { layoutSide: 'left' }),
      makeNode('right', 'root', 20, { layoutSide: 'right' }),
      makeNode('leaf', 'left', 10),
    ];

    const established = await computeMindmapLayout(nodes, 'root');
    const explicitRight = await computeMindmapLayout(nodes, 'root', new Set(), 'RIGHT');
    expect(explicitRight).to.deep.equal(established);

    const down = await computeMindmapLayout(nodes, 'root', new Set(), 'DOWN');
    const positions = new Map(down.nodes.map((node) => [node.id, node.position]));
    expect(positions.get('left')!.y).to.be.greaterThan(positions.get('root')!.y);
    expect(positions.get('right')!.y).to.be.greaterThan(positions.get('root')!.y);
    expect(positions.get('leaf')!.y).to.be.greaterThan(positions.get('left')!.y);
    expect(positions.get('left')!.x).not.to.equal(positions.get('right')!.x);
    expect(down.edges.every((edge) => edge.sourceHandle === 'src-bottom' && edge.targetHandle === 'tgt-top')).to.equal(true);
  });

  it('builds domain-aware problem links for global reference errors', () => {
    expect(mindmapProblemHref({ domainId: 'system', pid: 'P1000' })).to.equal('/p/P1000');
    expect(mindmapProblemHref({ domainId: 'course a', pid: 'A/1' })).to.equal('/d/course%20a/p/A%2F1');
  });

  it('keeps a server conflict explicit and preserves its affected-problem details', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            name: 'MindmapConflictError',
            errorCode: 'MindmapConflictError',
            code: 409,
            status: 409,
            params: [
              '移动会改变继承标签',
              {
                reason: 'inherited-tags-change',
                problems: [{ domainId: 'course-a', docId: 7, pid: 'C7', title: '受影响题目', hidden: true }],
              },
            ],
            message: '移动会改变继承标签。',
          },
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    try {
      let failure: unknown;
      try {
        await mutateAdminNode('move', {});
      } catch (error) {
        failure = error;
      }
      expect(failure).to.be.instanceOf(MindmapApiError);
      expect((failure as InstanceType<typeof MindmapApiError>).status).to.equal(409);
      expect((failure as InstanceType<typeof MindmapApiError>).message).to.equal('移动会改变继承标签。');
      expect((failure as InstanceType<typeof MindmapApiError>).details).to.deep.equal({
        reason: 'inherited-tags-change',
        problems: [{ domainId: 'course-a', docId: 7, pid: 'C7', title: '受影响题目', hidden: true }],
      });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});
