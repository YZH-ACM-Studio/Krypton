import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { PRIV } from '@/lib/perms';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import { AdminMindmapPage } from '../../src/pages/mindmap/admin.tsx';

const VERSION = '2026-12-29T00:00:00.000Z';
const MAP_1 = '67e100000000000000000001';
const MAP_2 = '67e100000000000000000002';
const ROOT_1 = '67e100000000000000000011';
const NODE_A = '67e100000000000000000012';
const NODE_B = '67e100000000000000000013';
const ROOT_2 = '67e100000000000000000021';
const VIRTUAL_ACCOUNT = { uid: 101, uname: '算法课程组', bio: '公共教研组', active: true };

function makeBootstrap(data: Record<string, unknown>, priv: number = PRIV.PRIV_EDIT_SYSTEM | PRIV.PRIV_MANAGE_PUBLIC_MINDMAP): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: VERSION,
    user: { id: 2, name: 'root', signedIn: true, priv } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'admin_mindmap.html', data },
  };
}

function makePublicMap(
  id: string,
  title: string,
  rootNodeId: string,
  order: number,
  publicVisibility: 'draft' | 'teachers_only' | 'public',
  extra: Record<string, unknown> = {},
) {
  return {
    _id: id,
    kind: 'public',
    title,
    rootNodeId,
    layoutDirection: 'RIGHT',
    order,
    publicVisibility,
    ownerUid: null,
    createdAt: VERSION,
    updatedAt: VERSION,
    ...extra,
  };
}

function makeNode(
  id: string,
  mapId: string,
  parentId: string | null,
  order: number,
  topic: string,
  tags: string[] = [],
) {
  return {
    _id: id,
    mapId,
    parentId,
    topic,
    tags,
    order,
    createdAt: VERSION,
    updatedAt: VERSION,
  };
}

function adminData(): Record<string, unknown> {
  const map1 = makePublicMap(MAP_1, '算法导图', ROOT_1, 1, 'public', {
    ownerUid: VIRTUAL_ACCOUNT.uid,
    virtualOwner: VIRTUAL_ACCOUNT,
  });
  const map2 = makePublicMap(MAP_2, '数据结构', ROOT_2, 2, 'teachers_only');
  return {
    maps: [map1, map2],
    activeMap: map1,
    nodes: [
      makeNode(ROOT_1, MAP_1, null, 0, '算法导图'),
      makeNode(NODE_A, MAP_1, ROOT_1, 1, '动态规划', ['DP']),
      makeNode(NODE_B, MAP_1, ROOT_1, 2, '图论', ['图论']),
    ],
    referenceCounts: { [ROOT_1]: 2, [NODE_A]: 2, [NODE_B]: 0 },
    staleMapId: null,
    virtualAccounts: [VIRTUAL_ACCOUNT],
  };
}

interface RecordedPost {
  pathname: string;
  operation: string | null;
  payload: Record<string, unknown>;
}

function renderAdmin(
  data: Record<string, unknown> = adminData(),
  options: {
    priv?: number;
    deleteResponse?: Record<string, unknown>;
  } = {},
) {
  const posts: RecordedPost[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl, 'http://localhost');
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'POST') {
        const params = new URLSearchParams(
          init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body || ''),
        );
        const payload = JSON.parse(params.get('payload') || '{}') as Record<string, unknown>;
        const operation = params.get('operation');
        posts.push({ pathname: url.pathname, operation, payload });
        if (url.pathname === '/admin/mindmap/maps' && operation === 'delete' && options.deleteResponse) {
          return new Response(JSON.stringify({ ok: true, ...options.deleteResponse }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.pathname === '/admin/mindmap/migrate-node-problems') {
          return new Response(
            JSON.stringify({
              ok: true,
              fromNodeId: payload.fromNodeId,
              toNodeId: payload.toNodeId,
              migratedCount: 2,
              problems: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.pathname === '/admin/mindmap/node-problems') {
          return new Response(
            JSON.stringify({ ok: true, changed: true, docId: payload.docId, knowledgeNodeIds: [NODE_A], tag: ['DP'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true, ...data }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/mindmap/admin/node-problems') {
        return new Response(
          JSON.stringify({
            problems: [
              {
                domainId: 'system',
                docId: 101,
                pid: 'P1101',
                title: '最长上升子序列',
                hidden: false,
                inSchoolBank: false,
                nSubmit: 5,
                nAccept: 3,
                difficulty: 2,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/mindmap/admin/problems') {
        return new Response(
          JSON.stringify({
            problems: [{ domainId: 'system', docId: 202, pid: 'P1202', title: '最短路径', hidden: false }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );

  render(
    <ToastProvider>
      <BootstrapProvider bootstrap={makeBootstrap(data, options.priv)}>
        <AdminMindmapPage />
      </BootstrapProvider>
    </ToastProvider>,
  );
  return posts;
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('public mindmap admin workspace (/admin/mindmap)', () => {
  it('renders public map list, warning bar, virtual account admin link for system admins, and zero legacy ownerUids UI', async () => {
    const user = userEvent.setup();
    renderAdmin();
    expect(screen.getByText(/全站公共知识导图管理台/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /管理虚拟账号/ })).toHaveAttribute(
      'href',
      '/admin/accounts?accountType=virtual',
    );
    expect(screen.queryByText(/负责教师/)).toBeNull();
    expect(screen.queryByText(/展示署名/)).toBeNull();
    expect(screen.queryByText(/mindmap:merge-courses/)).toBeNull();
    const list = screen.getByRole('complementary', { name: '公共导图列表' });
    expect(within(list).getByText('算法导图')).toBeInTheDocument();
    expect(within(list).getByText('数据结构')).toBeInTheDocument();

    // Create & Settings dialogs also point to /admin/accounts?accountType=virtual for PRIV_EDIT_SYSTEM
    await user.click(screen.getByRole('button', { name: /新建公共导图/ }));
    const createDialog = await screen.findByRole('dialog');
    expect(within(createDialog).getByRole('link', { name: '管理虚拟账号' })).toHaveAttribute(
      'href',
      '/admin/accounts?accountType=virtual',
    );
    await user.click(within(createDialog).getByRole('button', { name: '取消' }));

    await user.click(screen.getByRole('button', { name: /属性与发布/ }));
    const settingsDialog = await screen.findByRole('dialog');
    expect(within(settingsDialog).getByRole('link', { name: '管理虚拟账号' })).toHaveAttribute(
      'href',
      '/admin/accounts?accountType=virtual',
    );
  });

  it('hides all three 管理虚拟账号 links when user has PRIV_MANAGE_PUBLIC_MINDMAP without PRIV_EDIT_SYSTEM', async () => {
    const user = userEvent.setup();
    renderAdmin(adminData(), { priv: PRIV.PRIV_MANAGE_PUBLIC_MINDMAP });
    expect(screen.queryByRole('link', { name: /管理虚拟账号/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: /新建公共导图/ }));
    const createDialog = await screen.findByRole('dialog');
    expect(within(createDialog).queryByRole('link', { name: /管理虚拟账号/ })).toBeNull();
    await user.click(within(createDialog).getByRole('button', { name: '取消' }));

    await user.click(screen.getByRole('button', { name: /属性与发布/ }));
    const settingsDialog = await screen.findByRole('dialog');
    expect(within(settingsDialog).queryByRole('link', { name: /管理虚拟账号/ })).toBeNull();
  });

  it('syncs URL ?map= to the next map or clears it when deleting a public map', async () => {
    const user = userEvent.setup();
    const map2 = makePublicMap(MAP_2, '数据结构', ROOT_2, 2, 'teachers_only');

    // Case 1: Deleting MAP_1 while MAP_2 remains -> updates ?map=MAP_2
    window.history.replaceState(null, '', `/admin/mindmap?map=${MAP_1}`);
    renderAdmin(adminData(), {
      deleteResponse: {
        maps: [map2],
        activeMap: map2,
        nodes: [makeNode(ROOT_2, MAP_2, null, 0, '数据结构')],
        referenceCounts: { [ROOT_2]: 0 },
        staleMapId: null,
        virtualAccounts: [VIRTUAL_ACCOUNT],
      },
    });
    await user.click(screen.getByRole('button', { name: /属性与发布/ }));
    const settingsDialog = await screen.findByRole('dialog');
    await user.click(within(settingsDialog).getByRole('button', { name: /删除导图/ }));
    const confirmDialog = await screen.findByRole('dialog');
    await user.click(within(confirmDialog).getByRole('button', { name: /确认删除/ }));

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get('map')).toBe(MAP_2);
    });

    // Case 2: Deleting the last map -> clears ?map= completely
    cleanup();
    window.history.replaceState(null, '', `/admin/mindmap?map=${MAP_2}`);
    renderAdmin(
      {
        maps: [map2],
        activeMap: map2,
        nodes: [makeNode(ROOT_2, MAP_2, null, 0, '数据结构')],
        referenceCounts: { [ROOT_2]: 0 },
        staleMapId: null,
        virtualAccounts: [VIRTUAL_ACCOUNT],
      },
      {
        deleteResponse: {
          maps: [],
          activeMap: null,
          nodes: [],
          referenceCounts: {},
          staleMapId: null,
          virtualAccounts: [VIRTUAL_ACCOUNT],
        },
      },
    );
    await user.click(screen.getByRole('button', { name: /属性与发布/ }));
    const settingsDialog2 = await screen.findByRole('dialog');
    await user.click(within(settingsDialog2).getByRole('button', { name: /删除导图/ }));
    const confirmDialog2 = await screen.findByRole('dialog');
    await user.click(within(confirmDialog2).getByRole('button', { name: /确认删除/ }));

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).has('map')).toBe(false);
    });
  });

  it('creates a new public map with 3-state visibility and virtual account ownerUid', async () => {
    const user = userEvent.setup();
    const posts = renderAdmin();
    await user.click(screen.getByRole('button', { name: /新建公共导图/ }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/导图名称/), '计算机网络');
    await user.click(within(dialog).getByRole('radio', { name: /仅教师组卷/ }));
    await user.click(within(dialog).getByRole('combobox', { name: '归属虚拟账号' }));
    await user.click(screen.getByRole('option', { name: '算法课程组' }));
    await user.click(within(dialog).getByRole('button', { name: '创建公共导图' }));

    await waitFor(() => {
      expect(posts.some((p) => p.pathname === '/admin/mindmap/maps' && p.operation === 'create')).toBe(true);
    });
    const created = posts.find((p) => p.pathname === '/admin/mindmap/maps' && p.operation === 'create');
    expect(created?.payload).toMatchObject({
      title: '计算机网络',
      publicVisibility: 'teachers_only',
      ownerUid: 101,
    });
  });

  it('shows public protection on referenced nodes and migrates problems via /admin/mindmap/migrate-node-problems', async () => {
    const user = userEvent.setup();
    const posts = renderAdmin();
    const outline = screen.getByRole('complementary', { name: '结构大纲' });
    await user.click(within(outline).getByText('动态规划'));

    const inspector = screen.getByRole('complementary', { name: '节点检查器' });
    expect(within(inspector).getByText(/2 道公共\/校本题保护中/)).toBeInTheDocument();
    expect(await within(inspector).findByText('最长上升子序列')).toBeInTheDocument();

    await user.click(within(inspector).getByRole('button', { name: /批量迁移题目/ }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('combobox', { name: '目标公共节点' }));
    await user.click(screen.getByRole('option', { name: '图论' }));
    await user.click(within(dialog).getByRole('button', { name: /确认批量迁移/ }));

    await waitFor(() => {
      expect(posts.some((p) => p.pathname === '/admin/mindmap/migrate-node-problems')).toBe(true);
    });
    const migrateCall = posts.find((p) => p.pathname === '/admin/mindmap/migrate-node-problems');
    expect(migrateCall?.payload).toEqual({
      fromNodeId: NODE_A,
      toNodeId: NODE_B,
    });
  });

  it('attaches and detaches problems via /admin/mindmap/node-problems', async () => {
    const user = userEvent.setup();
    const posts = renderAdmin();
    const outline = screen.getByRole('complementary', { name: '结构大纲' });
    await user.click(within(outline).getByText('动态规划'));

    const inspector = screen.getByRole('complementary', { name: '节点检查器' });
    await within(inspector).findByText('最长上升子序列');

    await user.type(within(inspector).getByPlaceholderText('搜索题号或标题挂载到此节点'), '最短');
    await user.click(await screen.findByRole('button', { name: /最短路径/ }));
    await waitFor(() => {
      expect(
        posts.some(
          (p) =>
            p.pathname === '/admin/mindmap/node-problems' &&
            p.operation === 'attach' &&
            p.payload.nodeId === NODE_A &&
            p.payload.docId === 202,
        ),
      ).toBe(true);
    });

    await user.click(within(inspector).getByRole('button', { name: '解绑题目 P1101' }));
    await waitFor(() => {
      expect(
        posts.some(
          (p) =>
            p.pathname === '/admin/mindmap/node-problems' &&
            p.operation === 'detach' &&
            p.payload.nodeId === NODE_A &&
            p.payload.docId === 101,
        ),
      ).toBe(true);
    });
  });
});
