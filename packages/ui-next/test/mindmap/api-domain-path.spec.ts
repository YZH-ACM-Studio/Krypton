import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadNodeProblems,
  migrateAdminNodeProblems,
  mutateAdminMap,
  mutateAdminNode,
  mutateTeacherNodeApi,
  previewTeacherUpstreamDiffApi,
  searchAdminMindmapProblems,
  searchTeacherMindmapProblems,
} from '@/pages/mindmap/api';

const VERSION = '2026-12-29T00:00:00.000Z';

function adminSnapshotResponse(): Response {
  const map = {
    _id: 'map-1',
    kind: 'public',
    title: '算法导图',
    rootNodeId: 'root',
    layoutDirection: 'RIGHT',
    order: 1,
    publicVisibility: 'public',
    ownerUid: null,
    createdAt: VERSION,
    updatedAt: VERSION,
  };
  return new Response(
    JSON.stringify({
      ok: true,
      maps: [map],
      activeMap: map,
      nodes: [
        {
          _id: 'root',
          mapId: 'map-1',
          parentId: null,
          topic: '算法导图',
          tags: [],
          order: 0,
          createdAt: VERSION,
          updatedAt: VERSION,
        },
      ],
      referenceCounts: { root: 0 },
      staleMapId: null,
      virtualAccounts: [],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function teacherSnapshotResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      map: {
        _id: 'tmap-1',
        kind: 'teacher',
        domainId: 'cauc',
        ownerUid: 7,
        title: '我的导图',
        rootNodeId: 'troot',
        layoutDirection: 'RIGHT',
        order: 0,
        sourcePublicMapId: null,
        sourcePublicMapSyncedAt: null,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
      nodes: [
        {
          _id: 'troot',
          mapId: 'tmap-1',
          parentId: null,
          topic: '我的导图',
          tags: [],
          problemDocIds: [],
          order: 0,
          createdAt: VERSION,
          updatedAt: VERSION,
        },
      ],
      canEdit: true,
      canClone: true,
      boundCourses: [],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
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

describe('mindmap v3 api path-domain preservation', () => {
  it('prefixes public, admin, and teacher mindmap API calls with /d/:domainId', async () => {
    restoreLocation = stubPathname('/d/cauc/teach/mindmaps');
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        if (url.includes('/admin/mindmap/migrate-node-problems')) {
          return new Response(
            JSON.stringify({ ok: true, fromNodeId: 'n1', toNodeId: 'n2', migratedCount: 1, problems: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/admin/mindmap/')) return adminSnapshotResponse();
        if (url.includes('/api/mindmap/teacher/nodes')) return teacherSnapshotResponse();
        if (url.includes('/upstream-diff')) {
          return new Response(
            JSON.stringify({
              teacherMapId: 'tmap-1',
              teacherMapUpdatedAt: VERSION,
              hasUpstream: false,
              sourcePublicMapId: null,
              sourcePublicMapSyncedAt: null,
              newNodes: [],
              newProblemsByNode: [],
              deletedUpstreamNodes: [],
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

    await mutateAdminNode('update', { id: 'n1' });
    await mutateAdminMap('update', { mapId: 'map-1' });
    await migrateAdminNodeProblems({ fromNodeId: 'n1', toNodeId: 'n2' });
    await loadNodeProblems('map-1', 'n1', false);
    await loadNodeProblems('map-1', 'n1', true);
    await searchAdminMindmapProblems('dp');
    await searchTeacherMindmapProblems('dp');
    await mutateTeacherNodeApi('update', { id: 'troot' });
    await previewTeacherUpstreamDiffApi('tmap-1');

    expect(urls).toEqual([
      '/d/cauc/admin/mindmap/nodes',
      '/d/cauc/admin/mindmap/maps',
      '/d/cauc/admin/mindmap/migrate-node-problems',
      '/d/cauc/api/mindmap/problems?mapId=map-1&nodeId=n1',
      '/d/cauc/api/mindmap/admin/node-problems?mapId=map-1&nodeId=n1',
      '/d/cauc/api/mindmap/admin/problems?q=dp',
      '/d/cauc/api/mindmap/teacher/problems?q=dp',
      '/d/cauc/api/mindmap/teacher/nodes',
      '/d/cauc/api/mindmap/teacher/tmap-1/upstream-diff',
    ]);
  });
});
