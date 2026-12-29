import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import { MindmapPage } from '../../src/pages/mindmap/index.tsx';

const VERSION = '2026-12-29T00:00:00.000Z';
const MAP_ALGO_ID = '67e0000000000000000000a1';
const MAP_DS_ID = '67e0000000000000000000a2';
const ROOT_ALGO_ID = '67e0000000000000000000b1';
const NODE_DP_ID = '67e0000000000000000000b2';
const VIRTUAL_OWNER = { uid: 101, uname: '算法课程组', bio: '算法与程序设计教研室', active: true };

function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: VERSION,
    user: { id: 7, name: 'student', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'mindmap_main.html', data },
  };
}

function makePublicMap(id: string, title: string, order: number, rootNodeId: string, extra: Record<string, unknown> = {}) {
  return {
    _id: id,
    kind: 'public',
    title,
    rootNodeId,
    layoutDirection: 'RIGHT',
    order,
    publicVisibility: 'public',
    ownerUid: null,
    createdAt: VERSION,
    updatedAt: VERSION,
    ...extra,
  };
}

function makeNode(id: string, mapId: string, parentId: string | null, order: number, topic: string, tags: string[] = []) {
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

function pageData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const algoMap = makePublicMap(MAP_ALGO_ID, '算法导图', 1, ROOT_ALGO_ID, {
    description: '算法核心知识点',
    ownerUid: VIRTUAL_OWNER.uid,
    virtualOwner: VIRTUAL_OWNER,
  });
  const dsMap = makePublicMap(MAP_DS_ID, '数据结构', 2, '67e0000000000000000000b9');
  return {
    maps: [algoMap, dsMap],
    activeMap: algoMap,
    nodes: [
      makeNode(ROOT_ALGO_ID, MAP_ALGO_ID, null, 0, '算法导图'),
      makeNode(NODE_DP_ID, MAP_ALGO_ID, ROOT_ALGO_ID, 1, '动态规划', ['DP']),
    ],
    virtualAccountOptions: [VIRTUAL_OWNER],
    ...overrides,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderPage(data: Record<string, unknown>, problems: unknown[] = []) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ problems }))));
  return render(
    <BootstrapProvider bootstrap={makeBootstrap(data)}>
      <MindmapPage />
    </BootstrapProvider>,
  );
}

function installLocation(): { assign: ReturnType<typeof vi.fn>; restore: () => void } {
  const assign = vi.fn();
  const saved = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...saved, assign },
  });
  return {
    assign,
    restore: () => {
      Object.defineProperty(window, 'location', { configurable: true, value: saved });
    },
  };
}

function canvasElement(): HTMLElement {
  const flow = document.querySelector('.react-flow');
  if (!(flow instanceof HTMLElement)) throw new Error('canvas is missing');
  return flow;
}

function canvasTopic(topic: string): HTMLElement {
  const match = within(canvasElement()).getByText(topic);
  const flowNode = match.closest('.react-flow__node');
  if (!(flowNode instanceof HTMLElement)) throw new Error(`canvas node missing for ${topic}`);
  return flowNode;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('public read-only mindmap page (/mindmap)', () => {
  it('renders public maps read-only with virtual account link and zero edit affordances', async () => {
    renderPage(pageData());
    expect(screen.getByRole('heading', { level: 1, name: '算法导图' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '编辑' })).toBeNull();
    expect(screen.queryByRole('button', { name: /编辑/ })).toBeNull();
    expect(screen.queryByText(/展示署名/)).toBeNull();

    const ownerLink = screen.getByRole('link', { name: /算法课程组/ });
    expect(ownerLink).toHaveAttribute('href', '/user/101');

    await waitFor(() => {
      expect(canvasElement().textContent).toContain('动态规划');
    });
  });

  it('switches public map via ?map= and preserves virtualOwnerUid filter', async () => {
    const nav = installLocation();
    try {
      const user = userEvent.setup();
      renderPage(pageData({ virtualOwnerUid: 101 }));
      await user.click(screen.getByRole('combobox', { name: '公共导图' }));
      await user.click(screen.getByRole('option', { name: '数据结构' }));
      expect(nav.assign).toHaveBeenCalledWith(`/mindmap?map=${MAP_DS_ID}&virtualOwnerUid=101`);
    } finally {
      nav.restore();
    }
  });

  it('filters by virtualOwnerUid via dropdown', async () => {
    const nav = installLocation();
    try {
      const user = userEvent.setup();
      renderPage(pageData());
      await user.click(screen.getByRole('combobox', { name: '课程组' }));
      await user.click(screen.getByRole('option', { name: '算法课程组' }));
      expect(nav.assign).toHaveBeenCalledWith('/mindmap?virtualOwnerUid=101');
    } finally {
      nav.restore();
    }
  });

  it('loads public problems when clicking a node', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          problems: [
            {
              domainId: 'system',
              docId: 42,
              pid: 'P1042',
              title: '背包问题',
              hidden: false,
              nSubmit: 10,
              nAccept: 6,
              difficulty: 3,
            },
          ],
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(
      <BootstrapProvider bootstrap={makeBootstrap(pageData())}>
        <MindmapPage />
      </BootstrapProvider>,
    );
    await within(canvasElement()).findByText('动态规划');
    fireEvent.click(canvasTopic('动态规划'));

    const aside = container.querySelector('aside');
    expect(aside).toBeTruthy();
    expect(await within(aside!).findByText('背包问题')).toBeInTheDocument();
    expect(within(aside!).getByRole('link', { name: /背包问题/ })).toHaveAttribute('href', '/p/P1042');
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/api/mindmap/problems?mapId=${MAP_ALGO_ID}&nodeId=${NODE_DP_ID}`),
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );
  });

  it('shows empty states when no public maps exist or filter returns empty', async () => {
    renderPage({ maps: [], activeMap: null, nodes: [], virtualAccountOptions: [] });
    expect(screen.getByText('还没有公开的知识导图')).toBeInTheDocument();

    cleanup();
    const nav = installLocation();
    try {
      const user = userEvent.setup();
      renderPage({
        maps: [],
        activeMap: null,
        nodes: [],
        virtualOwnerUid: 101,
        virtualAccountOptions: [VIRTUAL_OWNER],
      });
      expect(screen.getByText('当前课程组下暂无公开导图')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '清除筛选' }));
      expect(nav.assign).toHaveBeenCalledWith('/mindmap');
    } finally {
      nav.restore();
    }
  });

  it('fails closed on invalid public visibility', () => {
    const bad = pageData();
    (bad.maps as Array<Record<string, unknown>>)[0].publicVisibility = 'private';
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => renderPage(bad)).toThrow('公共导图可见性无效');
    } finally {
      consoleError.mockRestore();
    }
  });
});
