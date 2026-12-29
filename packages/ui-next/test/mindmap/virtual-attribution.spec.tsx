import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@/components/ui/dialog';
import { ToastProvider } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { AdminMindmapPage } from '@/pages/mindmap/admin';
import type { VirtualAttributionCatalogItem } from '@/pages/mindmap/virtual-attribution-api';
import { VirtualAttributionCatalogDialog } from '@/pages/mindmap/virtual-attribution-dialog';

const VERSION = '2026-10-16T00:00:00.000Z';
const ATTR_ID = '67e000000000000000000001';

function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: VERSION,
    user: { id: 2, name: 'root', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'mindmap_admin.html', data },
  };
}

function adminData(): Record<string, unknown> {
  return {
    config: {
      _id: 'map-merged',
      title: '知识图谱',
      rootNodeId: 'root',
      visibility: 'public',
      layoutDirection: 'RIGHT',
      createdAt: VERSION,
      updatedAt: VERSION,
    },
    nodes: [
      {
        _id: 'root',
        mapId: 'map-merged',
        parentId: null,
        topic: '知识图谱',
        tags: [],
        problemIds: [],
        order: 0,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
      {
        _id: 'course-1',
        mapId: 'map-merged',
        parentId: 'root',
        topic: '算法竞赛课程',
        tags: [],
        problemIds: [],
        courseVisibility: 'private',
        ownerUids: [7],
        order: 1,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
    ],
    referenceCounts: { root: 0, 'course-1': 0 },
    virtualAttributions: [{ id: ATTR_ID, name: '计算机学院教研室', active: true }],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('map.2 VirtualAttributionCatalogDialog & AdminMindmapPage integration (A71/X10)', () => {
  it('creates, renames with expectedRevision, and disables attributions in VirtualAttributionCatalogDialog', async () => {
    const user = userEvent.setup();
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    let items = [{ id: ATTR_ID, name: '计算机学院教研室', active: true, revision: 1 }];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method || 'GET').toUpperCase();
        const body = typeof init?.body === 'string' && init.body.startsWith('{')
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
        calls.push({ url, method, body });

        if (method === 'GET' && url.includes('/api/virtual-attributions')) {
          return new Response(JSON.stringify({ items, canManage: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'POST' && url.includes('/api/virtual-attributions')) {
          if (body.operation === 'create') {
            const created = { id: '67e000000000000000000002', name: String(body.name), active: true, revision: 1 };
            items = [...items, created];
            return new Response(JSON.stringify({ ok: true, item: created, items }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (body.operation === 'rename') {
            items = items.map((item) =>
              item.id === body.id ? { ...item, name: String(body.name), revision: item.revision + 1 } : item,
            );
            const renamed = items.find((item) => item.id === body.id);
            return new Response(JSON.stringify({ ok: true, item: renamed, items }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (body.operation === 'disable') {
            items = items.map((item) =>
              item.id === body.id ? { ...item, active: false, revision: item.revision + 1 } : item,
            );
            const disabled = items.find((item) => item.id === body.id);
            return new Response(JSON.stringify({ ok: true, item: disabled, items }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }),
    );

    const onCatalogChange = vi.fn();
    render(
      <ToastProvider>
        <DialogHost />
        <VirtualAttributionCatalogDialog open onOpenChange={() => undefined} onCatalogChange={onCatalogChange} />
      </ToastProvider>,
    );

    expect(await screen.findByText('计算机学院教研室')).toBeInTheDocument();

    // Create new attribution
    await user.type(screen.getByLabelText('新增展示署名名称'), 'ACM 集训队');
    await user.click(screen.getByRole('button', { name: '新增展示署名' }));
    expect(await screen.findByText('ACM 集训队')).toBeInTheDocument();
    expect(calls.some((c) => c.body.operation === 'create' && c.body.name === 'ACM 集训队')).toBe(true);

    // Rename existing attribution with expectedRevision
    await user.click(screen.getByRole('button', { name: '重命名 计算机学院教研室' }));
    const renameInput = screen.getByLabelText('新展示署名名称');
    await user.clear(renameInput);
    await user.type(renameInput, '计算机学院算法教研组');
    await user.click(screen.getByRole('button', { name: '保存名称' }));
    expect(await screen.findByText('计算机学院算法教研组')).toBeInTheDocument();
    expect(
      calls.some(
        (c) =>
          c.body.operation === 'rename' &&
          c.body.id === ATTR_ID &&
          c.body.name === '计算机学院算法教研组' &&
          c.body.expectedRevision === 1,
      ),
    ).toBe(true);

    // Disable with confirmation
    await user.click(screen.getByRole('button', { name: '停用 计算机学院算法教研组' }));
    await user.click(await screen.findByRole('button', { name: '确认停用' }));
    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.body.operation === 'disable' && c.body.id === ATTR_ID && c.body.expectedRevision === 2,
        ),
      ).toBe(true);
    });
    expect(screen.getByText('已停用')).toBeInTheDocument();
    expect(onCatalogChange).toHaveBeenCalled();
  });

  it('saves course node virtual attribution from AdminMindmapPage inspector via operation=attribution', async () => {
    const user = userEvent.setup();
    const posts: Array<{ url: string; operation: string | null; payload: Record<string, unknown> }> = [];
    const data = adminData();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/admin/mindmap/course-nodes') && init?.method === 'POST') {
          const params = new URLSearchParams(init.body instanceof URLSearchParams ? init.body.toString() : String(init.body || ''));
          const payload = JSON.parse(params.get('payload') || '{}') as Record<string, unknown>;
          posts.push({ url, operation: params.get('operation'), payload });
          const updated = structuredClone(data);
          (updated.nodes as Array<Record<string, unknown>>)[1].virtualAttributionId = payload.virtualAttributionId || undefined;
          return new Response(JSON.stringify({ ok: true, ...updated }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ problems: [], users: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap(data)}>
          <AdminMindmapPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    // Toolbar exposes catalog management button
    expect(screen.getByRole('button', { name: '管理展示署名' })).toBeInTheDocument();

    // Select the course node in outline and save virtual attribution in inspector
    const outline = screen.getByRole('complementary', { name: '结构大纲' });
    await user.click(within(outline).getByText('算法竞赛课程'));
    const inspector = screen.getByRole('complementary', { name: '节点检查器' });
    await user.click(within(inspector).getByRole('combobox', { name: '展示署名' }));
    await user.click(screen.getByRole('option', { name: '计算机学院教研室' }));
    await user.click(within(inspector).getByRole('button', { name: '保存展示署名' }));

    await waitFor(() => {
      expect(posts).toHaveLength(1);
      expect(posts[0].operation).toBe('attribution');
      expect(posts[0].payload.nodeId).toBe('course-1');
      expect(posts[0].payload.virtualAttributionId).toBe(ATTR_ID);
    });
  });

  it('does not loop GET /api/virtual-attributions when parent passes an inline setState onCatalogChange callback (UI-01)', async () => {
    let getCount = 0;
    const catalogItems: VirtualAttributionCatalogItem[] = [
      { id: ATTR_ID, name: '计算机学院教研室', active: true, revision: 1 },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET' && url.includes('/api/virtual-attributions')) {
          getCount += 1;
          if (getCount > 10) {
            return new Response(JSON.stringify({ error: { message: 'too many requests' } }), {
              status: 429,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ items: catalogItems, canManage: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }),
    );

    function ParentWithInlineCallback() {
      const [options, setOptions] = useState<VirtualAttributionCatalogItem[]>([]);
      return (
        <>
          <span data-testid="parent-count">{options.length}</span>
          <VirtualAttributionCatalogDialog
            open
            onOpenChange={() => undefined}
            onCatalogChange={(next) => setOptions(next.slice())}
          />
        </>
      );
    }

    render(
      <ToastProvider>
        <DialogHost />
        <ParentWithInlineCallback />
      </ToastProvider>,
    );

    expect(await screen.findByText('计算机学院教研室')).toBeInTheDocument();
    expect(screen.getByTestId('parent-count')).toHaveTextContent('1');
    // Allow microtasks/re-renders to settle and verify no extra GET requests are triggered
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(getCount).toBe(1);
    expect(screen.getByRole('button', { name: '重命名 计算机学院教研室' })).toBeEnabled();
  });

  it('aborts in-flight GET /api/virtual-attributions via AbortController when dialog closes before response arrives (UI-01)', async () => {
    let capturedSignal: AbortSignal | null | undefined;
    let resolveFetch!: (response: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal;
        return pendingFetch;
      }),
    );

    const onCatalogChange = vi.fn();
    const view = render(
      <ToastProvider>
        <DialogHost />
        <VirtualAttributionCatalogDialog open onOpenChange={() => undefined} onCatalogChange={onCatalogChange} />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
    });
    expect(capturedSignal?.aborted).toBe(false);

    view.rerender(
      <ToastProvider>
        <DialogHost />
        <VirtualAttributionCatalogDialog open={false} onOpenChange={() => undefined} onCatalogChange={onCatalogChange} />
      </ToastProvider>,
    );

    expect(capturedSignal?.aborted).toBe(true);
    resolveFetch(
      new Response(JSON.stringify({ items: [{ id: ATTR_ID, name: '滞后响应', active: true, revision: 1 }], canManage: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onCatalogChange).not.toHaveBeenCalled();
  });
});
