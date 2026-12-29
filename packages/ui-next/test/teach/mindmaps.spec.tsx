import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { TeachMindmapEditPage, TeacherMindmapEditor, TeachMindmapsPage } from '@/pages/teach/mindmaps';
import { readTeacherMindmapEditorSnapshot } from '@/pages/mindmap/types';

const VERSION = '2026-12-29T00:00:00.000Z';
const NEXT_VERSION = '2026-12-29T01:00:00.000Z';
const TMAP_ID = '67f000000000000000000001';
const TMAP_BOUND_ID = '67f000000000000000000002';
const PMAP_ID = '67f0000000000000000000a1';
const TROOT_ID = '67f000000000000000000011';
const TNODE_A = '67f000000000000000000012';
const PUB_NODE_1 = '67f0000000000000000000b1';
const PUB_NODE_NEW = '67f0000000000000000000b2';
const PUB_NODE_DEL = '67f0000000000000000000b3';

function makeBootstrap(templateName: string, data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: VERSION,
    user: {
      id: 7,
      name: 'teacher',
      signedIn: true,
      role: 'teacher',
      priv: 0,
      canTeach: true,
      canBrowseProblemBank: true,
    } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName, data },
  };
}

function teacherEditorData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    map: {
      _id: TMAP_ID,
      kind: 'teacher',
      domainId: 'system',
      ownerUid: 7,
      title: '我的算法教学导图',
      description: '秋季班教学大纲',
      rootNodeId: TROOT_ID,
      layoutDirection: 'RIGHT',
      order: 0,
      sourcePublicMapId: PMAP_ID,
      sourcePublicMapSyncedAt: VERSION,
      createdAt: VERSION,
      updatedAt: VERSION,
    },
    nodes: [
      {
        _id: TROOT_ID,
        mapId: TMAP_ID,
        parentId: null,
        topic: '我的算法教学导图',
        tags: [],
        sourcePublicNodeId: null,
        problemDocIds: [],
        order: 0,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
      {
        _id: TNODE_A,
        mapId: TMAP_ID,
        parentId: TROOT_ID,
        topic: '私有节点 a',
        tags: [],
        sourcePublicNodeId: PUB_NODE_1,
        problemDocIds: [501, 502, 503],
        order: 10,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
    ],
    canEdit: true,
    canClone: true,
    boundCourses: [{ tid: '67f0000000000000000000c1', title: '算法实践' }],
    sourcePublicMapSummary: {
      _id: PMAP_ID,
      title: '全站算法导图',
      publicVisibility: 'public',
      updatedAt: NEXT_VERSION,
    },
    ...overrides,
  };
}

function listPageData(): Record<string, unknown> {
  return {
    myMaps: [
      {
        _id: TMAP_ID,
        kind: 'teacher',
        domainId: 'system',
        ownerUid: 7,
        title: '未绑定导图',
        rootNodeId: TROOT_ID,
        layoutDirection: 'RIGHT',
        order: 0,
        sourcePublicMapId: null,
        sourcePublicMapSyncedAt: null,
        createdAt: VERSION,
        updatedAt: VERSION,
        boundCourses: [],
      },
      {
        _id: TMAP_BOUND_ID,
        kind: 'teacher',
        domainId: 'system',
        ownerUid: 7,
        title: '已绑定导图',
        rootNodeId: '67f000000000000000000022',
        layoutDirection: 'DOWN',
        order: 1,
        sourcePublicMapId: PMAP_ID,
        sourcePublicMapSyncedAt: VERSION,
        createdAt: VERSION,
        updatedAt: VERSION,
        boundCourses: [{ tid: '67f0000000000000000000c1', title: '数据结构课' }],
      },
    ],
    publicMaps: [
      {
        _id: PMAP_ID,
        kind: 'public',
        title: '全站算法导图',
        rootNodeId: '67f0000000000000000000aa',
        layoutDirection: 'RIGHT',
        order: 1,
        publicVisibility: 'public',
        ownerUid: null,
        createdAt: VERSION,
        updatedAt: NEXT_VERSION,
      },
    ],
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('teacher mindmaps list (/teach/mindmaps)', () => {
  it('renders bound/unbound maps, blocks deleting bound maps, and deletes unbound maps', async () => {
    const user = userEvent.setup();
    const deleteCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
        if (url.pathname === '/api/mindmap/teacher/maps' && init?.method === 'POST') {
          const params = new URLSearchParams(String(init.body || ''));
          deleteCalls.push({
            operation: params.get('operation'),
            payload: JSON.parse(params.get('payload') || '{}'),
          });
          return new Response(JSON.stringify({ ok: true, deletedMapId: TMAP_ID }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap('teach_mindmaps.html', listPageData())}>
          <TeachMindmapsPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    expect(screen.getByText('未绑定导图')).toBeInTheDocument();
    expect(screen.getByText('已绑定导图')).toBeInTheDocument();
    expect(screen.getByText('数据结构课')).toBeInTheDocument();

    const deleteButtons = screen.getAllByRole('button', { name: '删除' });
    expect(deleteButtons[0]).toBeEnabled();
    expect(deleteButtons[1]).toBeDisabled();

    await user.click(deleteButtons[0]!);
    const confirmModal = await screen.findByRole('dialog');
    await user.click(within(confirmModal).getByRole('button', { name: '删除' }));

    await waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(deleteCalls[0]).toEqual({
      operation: 'delete',
      payload: { mapId: TMAP_ID, expectedUpdatedAt: VERSION },
    });
    await waitFor(() => {
      expect(screen.queryByText('未绑定导图')).toBeNull();
    });
  });
});

describe('teacher mindmap editor (/teach/mindmaps/:mapId/edit)', () => {
  it('never renders a tags input, shows invalid pointer badges & cleanup, publishes private problem with PublicMindmapNodePickerDialog, and supports Pull Diff', async () => {
    const user = userEvent.setup();
    const schoolBankCalls: Array<Record<string, unknown>> = [];
    const nodeProblemCalls: Array<{ operation: string | null; payload: Record<string, unknown> }> = [];
    const pullApplyCalls: Array<Record<string, unknown>> = [];

    type MockNodeProblem =
      | {
        docId: number;
        status: 'ok';
        domainId: string;
        pid: string;
        title: string;
        hidden: boolean;
        inSchoolBank: boolean;
        hasPublishedPublicNode: boolean;
        canToggleSchoolBank: boolean;
      }
      | {
        docId: number;
        status: 'unshared' | 'archived' | 'deleted';
      };

    let nodeProblems: MockNodeProblem[] = [
      {
        docId: 501,
        status: 'ok',
        domainId: 'system',
        pid: 'P501',
        title: '自建私有动态规划题',
        hidden: true,
        inSchoolBank: false,
        hasPublishedPublicNode: false,
        canToggleSchoolBank: true,
      },
      {
        docId: 502,
        status: 'unshared',
      },
      {
        docId: 503,
        status: 'deleted',
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl, 'http://localhost');
        const method = (init?.method || 'GET').toUpperCase();

        if (method === 'GET' && url.pathname === '/api/mindmap/problems') {
          const isNodeA = url.searchParams.get('nodeId') === TNODE_A;
          return new Response(JSON.stringify({ problems: isNodeA ? nodeProblems : [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (method === 'GET' && url.pathname === '/problem/school-bank/public-nodes') {
          return new Response(
            JSON.stringify({
              nodes: [
                {
                  id: PUB_NODE_1,
                  mapId: PMAP_ID,
                  mapTitle: '全站算法导图',
                  publicVisibility: 'public',
                  title: '基础动规',
                  topic: '基础动规',
                  pathText: '全站算法导图 / 基础动规',
                  label: '全站算法导图 / 基础动规',
                  tags: ['DP'],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (method === 'POST' && url.pathname === '/problem/school-bank') {
          const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          schoolBankCalls.push(body);
          nodeProblems = nodeProblems.map((item) =>
            item.docId === 501 && item.status === 'ok'
              ? { ...item, inSchoolBank: true, hasPublishedPublicNode: true }
              : item,
          );
          return new Response(
            JSON.stringify({ changed: [501], unchanged: [], knowledgeNodeIds: [PUB_NODE_1], tag: ['DP'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (method === 'POST' && url.pathname === '/api/mindmap/teacher/node-problems') {
          const params = new URLSearchParams(String(init?.body || ''));
          const op = params.get('operation');
          const payload = JSON.parse(params.get('payload') || '{}') as Record<string, unknown>;
          nodeProblemCalls.push({ operation: op, payload });
          if (op === 'clean') {
            nodeProblems = nodeProblems.filter((item) => item.status === 'ok');
          }
          return new Response(
            JSON.stringify({
              ok: true,
              removedDocIds: [502, 503],
              updatedNodeIds: [TNODE_A],
              node: {
                _id: TNODE_A,
                mapId: TMAP_ID,
                parentId: TROOT_ID,
                topic: '私有节点 a',
                tags: [],
                sourcePublicNodeId: PUB_NODE_1,
                problemDocIds: [501],
                order: 10,
                createdAt: VERSION,
                updatedAt: NEXT_VERSION,
              },
              map: {
                ...(teacherEditorData().map as Record<string, unknown>),
                updatedAt: NEXT_VERSION,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (method === 'GET' && url.pathname === `/api/mindmap/teacher/${TMAP_ID}/upstream-diff`) {
          return new Response(
            JSON.stringify({
              teacherMapId: TMAP_ID,
              teacherMapUpdatedAt: NEXT_VERSION,
              hasUpstream: true,
              sourcePublicMapId: PMAP_ID,
              sourcePublicMapTitle: '全站算法导图',
              sourcePublicMapUpdatedAt: NEXT_VERSION,
              sourcePublicMapSyncedAt: VERSION,
              newNodes: [
                {
                  publicNodeId: PUB_NODE_NEW,
                  parentPublicNodeId: PUB_NODE_1,
                  attachParentTeacherNodeId: TNODE_A,
                  topic: '区间 DP',
                  order: 10,
                  depth: 1,
                  availableProblemDocIds: [601],
                },
              ],
              newProblemsByNode: [
                {
                  teacherNodeId: TNODE_A,
                  teacherNodeTopic: '私有节点 a',
                  sourcePublicNodeId: PUB_NODE_1,
                  currentCount: 1,
                  remainingCapacity: 499,
                  newProblems: [
                    { docId: 602, pid: 'P602', title: '经典数塔', hidden: false, inSchoolBank: false },
                  ],
                },
              ],
              deletedUpstreamNodes: [
                {
                  teacherNodeId: TNODE_A,
                  teacherNodeTopic: '旧章节保留节点',
                  sourcePublicNodeId: PUB_NODE_DEL,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (method === 'POST' && url.pathname === `/api/mindmap/teacher/${TMAP_ID}/upstream-diff`) {
          const params = new URLSearchParams(String(init?.body || ''));
          const payload = JSON.parse(params.get('payload') || '{}') as Record<string, unknown>;
          pullApplyCalls.push(payload);
          return new Response(
            JSON.stringify({
              ok: true,
              addedNodeIds: ['67f000000000000000000099'],
              updatedNodeIds: [TNODE_A],
              addedProblemCount: 2,
              ...teacherEditorData(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response(JSON.stringify(teacherEditorData()), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap('teach_mindmap_edit.html', teacherEditorData())}>
          <TeachMindmapEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    // Select node a in outline
    const outline = screen.getByRole('region', { name: '大纲' });
    await user.click(within(outline).getByText('私有节点 a'));

    const inspector = screen.getByRole('region', { name: '节点属性与题目' });
    // Strict invariant: NO tags input anywhere in teacher editor!
    expect(within(inspector).queryByLabelText(/标签/)).toBeNull();
    expect(within(inspector).queryByPlaceholderText(/标签/)).toBeNull();

    // Pointer problems + invalid status badges appear
    expect(await within(inspector).findByText('自建私有动态规划题')).toBeInTheDocument();
    expect(within(inspector).getByText('已取消共享')).toBeInTheDocument();
    expect(within(inspector).getByText('已失效')).toBeInTheDocument();

    // Click "公开到学校" on private problem with hasPublishedPublicNode === false -> opens PublicMindmapNodePickerDialog
    await user.click(within(inspector).getByRole('button', { name: /公开到学校/ }));
    const pickerDialog = await screen.findByRole('dialog');
    expect(within(pickerDialog).getByText(/公开到学校题库：选择公共导图节点/)).toBeInTheDocument();
    const publicNodeOption = await within(pickerDialog).findByText('基础动规');
    await user.click(publicNodeOption);
    await user.click(within(pickerDialog).getByRole('button', { name: /挂载并公开到学校/ }));

    await waitFor(() => {
      expect(schoolBankCalls).toHaveLength(1);
    });
    expect(schoolBankCalls[0]).toEqual({
      docId: 501,
      enabled: true,
      publicMindmapNodeIds: [PUB_NODE_1],
    });
    // Private node pointer preserved & now marked published to school bank
    expect(await within(inspector).findByText('已公开到学校')).toBeInTheDocument();

    // Clean invalid pointers on current node
    await user.click(within(inspector).getByRole('button', { name: '清理本节点失效题' }));
    await waitFor(() => {
      expect(nodeProblemCalls.some((c) => c.operation === 'clean' && c.payload.nodeId === TNODE_A)).toBe(true);
    });

    // Open Pull Diff dialog
    await user.click(screen.getByRole('button', { name: /检查上游更新/ }));
    const diffDialog = await screen.findByRole('dialog');
    expect(await within(diffDialog).findByText('区间 DP')).toBeInTheDocument();
    expect(within(diffDialog).getByText('经典数塔')).toBeInTheDocument();
    expect(within(diffDialog).getByText(/旧章节保留节点 · 上游已删除（本地保留）/)).toBeInTheDocument();
    expect(within(diffDialog).getByText(/绝不覆盖、重命名、移动或删除您本地的任何调整/)).toBeInTheDocument();

    await user.click(within(diffDialog).getByRole('button', { name: /合入所选/ }));
    await waitFor(() => {
      expect(pullApplyCalls).toHaveLength(1);
    });
    expect(pullApplyCalls[0]).toEqual({
      expectedUpdatedAt: NEXT_VERSION,
      addPublicNodeIds: [PUB_NODE_NEW],
      addProblemsByNodeId: {
        [PUB_NODE_NEW]: [601],
        [TNODE_A]: [602],
      },
    });
  });

  it('renders read-only view with clone button when viewing another teacher map', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ problems: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
    );
    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap('teach_mindmap_edit.html', teacherEditorData({ canEdit: false, canClone: true }))}
        >
          <TeachMindmapEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    expect(screen.getByText(/只读预览：此教师导图归其他教师所有/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /复制一份到我名下/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存节点' })).toBeNull();
  });

  it('rolls back problem order when reorder fails, preserves unsaved inspector text on problem change, and keeps expanded/error across parent re-renders', async () => {
    const user = userEvent.setup();
    let failReorder = true;
    const initialSnap = readTeacherMindmapEditorSnapshot(teacherEditorData());

    const nodeProblems = [
      {
        docId: 501,
        status: 'ok' as const,
        domainId: 'system',
        pid: 'P501',
        title: '第一题',
        hidden: false,
        inSchoolBank: false,
        hasPublishedPublicNode: true,
        canToggleSchoolBank: false,
      },
      {
        docId: 502,
        status: 'ok' as const,
        domainId: 'system',
        pid: 'P502',
        title: '第二题',
        hidden: false,
        inSchoolBank: false,
        hasPublishedPublicNode: true,
        canToggleSchoolBank: false,
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl, 'http://localhost');
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET' && url.pathname === '/api/mindmap/problems') {
          return new Response(
            JSON.stringify({ problems: url.searchParams.get('nodeId') === TNODE_A ? nodeProblems : [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (method === 'POST' && url.pathname === '/api/mindmap/teacher/node-problems') {
          const params = new URLSearchParams(String(init?.body || ''));
          const op = params.get('operation');
          if (op === 'set' && failReorder) {
            return new Response(
              JSON.stringify({
                error: {
                  name: 'MindmapConflictError',
                  errorCode: 'MindmapConflictError',
                  code: 409,
                  status: 409,
                  message: '排序冲突 409',
                  params: [],
                },
              }),
              {
                status: 409,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          if (op === 'remove') {
            return new Response(
              JSON.stringify({
                ok: true,
                node: {
                  ...(teacherEditorData().nodes as Array<Record<string, unknown>>)[1],
                  problemDocIds: [501],
                  updatedAt: NEXT_VERSION,
                },
                map: {
                  ...(teacherEditorData().map as Record<string, unknown>),
                  updatedAt: NEXT_VERSION,
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );

    const onSnapshotChange = vi.fn();
    const { rerender } = render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap('teach_mindmap_edit.html', teacherEditorData())}>
          <TeacherMindmapEditor initialSnapshot={initialSnap} onSnapshotChange={onSnapshotChange} />
        </BootstrapProvider>
      </ToastProvider>,
    );

    const outline = screen.getByRole('region', { name: '大纲' });
    await user.click(within(outline).getByText('私有节点 a'));

    const inspector = screen.getByRole('region', { name: '节点属性与题目' });
    expect(await within(inspector).findByText('第一题')).toBeInTheDocument();
    expect(within(inspector).getByText('第二题')).toBeInTheDocument();

    // 1. Reorder failure rolls back items immediately
    await user.click(within(inspector).getByRole('button', { name: '下移题目 P501' }));
    expect(await screen.findByText('排序冲突 409')).toBeInTheDocument();
    const linksAfterFailedReorder = within(inspector)
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(linksAfterFailedReorder).toEqual(['第一题', '第二题']);

    // 2. Collapse root and re-render parent with a NEW initialSnapshot object reference (same id + updatedAt)
    await user.click(within(outline).getByRole('button', { name: '收起节点' }));
    expect(within(outline).queryByText('私有节点 a')).toBeNull();
    rerender(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap('teach_mindmap_edit.html', teacherEditorData())}>
          <TeacherMindmapEditor
            initialSnapshot={{ ...initialSnap, map: { ...initialSnap.map }, nodes: [...initialSnap.nodes] }}
            onSnapshotChange={onSnapshotChange}
          />
        </BootstrapProvider>
      </ToastProvider>,
    );
    expect(within(outline).queryByText('私有节点 a')).toBeNull();
    expect(screen.getByText('排序冲突 409')).toBeInTheDocument();

    // 3. Edit node topic & description without saving, then remove a problem (bumps node.updatedAt)
    //    -> unsaved topic/description MUST remain intact!
    failReorder = false;
    const topicInput = within(inspector).getByLabelText('名称') as HTMLInputElement;
    const descInput = within(inspector).getByLabelText('说明') as HTMLTextAreaElement;
    await user.clear(topicInput);
    await user.type(topicInput, '未保存的新节点标题');
    await user.type(descInput, '未保存的教学备注');

    await user.click(within(inspector).getByRole('button', { name: '移除题目 P502' }));
    await waitFor(() => expect(onSnapshotChange).toHaveBeenCalledTimes(1));
    expect(topicInput.value).toBe('未保存的新节点标题');
    expect(descInput.value).toBe('未保存的教学备注');
  });

  it('allows empty incremental sync ("标记为已同步") in UpstreamPullDiffDialog and clears update badge', async () => {
    const user = userEvent.setup();
    const SYNCED_AT = '2026-12-29T02:00:00.000Z';
    const applyPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl, 'http://localhost');
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET' && url.pathname === `/api/mindmap/teacher/${TMAP_ID}/upstream-diff`) {
          return new Response(
            JSON.stringify({
              teacherMapId: TMAP_ID,
              teacherMapUpdatedAt: VERSION,
              hasUpstream: true,
              sourcePublicMapId: PMAP_ID,
              sourcePublicMapTitle: '全站算法导图',
              sourcePublicMapUpdatedAt: NEXT_VERSION,
              sourcePublicMapSyncedAt: VERSION,
              newNodes: [],
              newProblemsByNode: [],
              deletedUpstreamNodes: [
                { teacherNodeId: TNODE_A, teacherNodeTopic: '私有节点 a', sourcePublicNodeId: PUB_NODE_DEL },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (method === 'POST' && url.pathname === `/api/mindmap/teacher/${TMAP_ID}/upstream-diff`) {
          const params = new URLSearchParams(String(init?.body || ''));
          applyPayloads.push(JSON.parse(params.get('payload') || '{}') as Record<string, unknown>);
          const base = teacherEditorData();
          return new Response(
            JSON.stringify({
              ok: true,
              addedNodeIds: [],
              updatedNodeIds: [],
              addedProblemCount: 0,
              ...base,
              map: {
                ...(base.map as Record<string, unknown>),
                updatedAt: SYNCED_AT,
                sourcePublicMapSyncedAt: SYNCED_AT,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ problems: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap('teach_mindmap_edit.html', teacherEditorData())}>
          <TeachMindmapEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    expect(screen.getByText('上游《全站算法导图》有更新')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /检查上游更新/ }));
    const dialog = await screen.findByRole('dialog');
    const syncButton = await within(dialog).findByRole('button', { name: /标记为已同步/ });
    expect(syncButton).toBeEnabled();
    await user.click(syncButton);

    await waitFor(() => expect(applyPayloads).toHaveLength(1));
    expect(applyPayloads[0]).toEqual({
      expectedUpdatedAt: VERSION,
      addPublicNodeIds: [],
      addProblemsByNodeId: {},
    });
    await waitFor(() => {
      expect(screen.getByText(/源自《全站算法导图》/)).toBeInTheDocument();
    });
    expect(screen.queryByText('上游《全站算法导图》有更新')).toBeNull();
  });
});
