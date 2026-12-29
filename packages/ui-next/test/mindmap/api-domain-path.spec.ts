import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadNodeProblems,
  mutateKnowledgeMap,
  mutateMindmap,
  searchMindmapProblems,
} from '@/pages/mindmap/api';

const VERSION = '2026-10-16T00:00:00.000Z';

function snapshotResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      config: {
        _id: 'map-1',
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
          mapId: 'map-1',
          parentId: null,
          topic: '知识图谱',
          tags: [],
          problemIds: [],
          order: 0,
          createdAt: VERSION,
          updatedAt: VERSION,
        },
      ],
      referenceCounts: { root: 0 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function problemsResponse(): Response {
  return new Response(JSON.stringify({ problems: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubPathname(pathname: string): () => void {
  const original = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...original, pathname },
  });
  return () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: original,
    });
  };
}

let restoreLocation: (() => void) | null = null;

afterEach(() => {
  restoreLocation?.();
  restoreLocation = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('mindmap api path-domain preservation (UI-06)', () => {
  it('prefixes mutateMindmap, mutateKnowledgeMap, loadNodeProblems, and searchMindmapProblems with /d/:domainId', async () => {
    restoreLocation = stubPathname('/d/cauc/mindmap');
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        return url.includes('/admin/mindmap/') ? snapshotResponse() : problemsResponse();
      }),
    );

    await mutateMindmap('update', { nodeId: 'n1', topic: '动态规划' });
    await mutateKnowledgeMap('update', { mapId: 'map-1', title: '新图谱' });
    await loadNodeProblems('map-1', 'n1', false);
    await loadNodeProblems('map-1', 'n1', true);
    await searchMindmapProblems('map-1', 'dp');

    expect(urls).toEqual([
      '/d/cauc/admin/mindmap/nodes',
      '/d/cauc/admin/mindmap/maps',
      '/d/cauc/api/mindmap/problems?mapId=map-1&nodeId=n1',
      '/d/cauc/api/mindmap/admin/node-problems?mapId=map-1&nodeId=n1',
      '/d/cauc/api/mindmap/admin/problems?mapId=map-1&q=dp',
    ]);
  });

  it('keeps unprefixed root paths outside explicit /d/:domainId routes', async () => {
    restoreLocation = stubPathname('/mindmap');
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        return url.includes('/admin/mindmap/') ? snapshotResponse() : problemsResponse();
      }),
    );

    await mutateMindmap('update', { nodeId: 'n1' });
    await mutateKnowledgeMap('update', { mapId: 'map-1' });
    await loadNodeProblems('map-1', 'n1', false);
    await searchMindmapProblems('map-1', 'dp');

    expect(urls).toEqual([
      '/admin/mindmap/nodes',
      '/admin/mindmap/maps',
      '/api/mindmap/problems?mapId=map-1&nodeId=n1',
      '/api/mindmap/admin/problems?mapId=map-1&q=dp',
    ]);
  });
});
