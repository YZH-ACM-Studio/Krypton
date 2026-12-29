import { isRecord } from '@hydrooj/common';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, presentHydroResponseError } from '@/lib/error-presenter';
import {
  readAdminMindmapSnapshot,
  readMindmapNode,
  readPanelProblems,
  readProblemOption,
  readTeacherMindmap,
  readTeacherMindmapEditorSnapshot,
  readTeacherNodeProblems,
  readUpstreamPullDiffPreview,
  type AdminMindmapSnapshot,
  type MigrateNodeProblemsResult,
  type MindmapNode,
  type PanelProblem,
  type ProblemOption,
  type TeacherMindmap,
  type TeacherMindmapEditorSnapshot,
  type TeacherNodeProblemItem,
  type UpstreamPullDiffPreview,
} from './types';

export interface MindmapApiErrorDetails {
  reason?: string;
  problems?: ProblemOption[];
}

export class MindmapApiError extends Error {
  status: number;
  details?: MindmapApiErrorDetails;

  constructor(message: string, status: number, details?: MindmapApiErrorDetails) {
    super(message);
    this.name = 'MindmapApiError';
    this.status = status;
    this.details = details;
  }
}

export function mindmapProblemHref(problem: { domainId?: string; pid: string }): string {
  return problem.domainId && problem.domainId !== 'system'
    ? `/d/${encodeURIComponent(problem.domainId)}/p/${encodeURIComponent(problem.pid)}`
    : `/p/${encodeURIComponent(problem.pid)}`;
}

export function virtualAccountHref(uid: number): string {
  return domainPath(`/user/${encodeURIComponent(String(uid))}`);
}

async function errorFromResponse(response: Response, fallback: string): Promise<MindmapApiError> {
  const presented = await presentHydroResponseError(response, fallback);
  const rawDetails = presented.payload?.params[1];
  const details = rawDetails && typeof rawDetails === 'object' ? (rawDetails as MindmapApiErrorDetails) : undefined;
  return new MindmapApiError(presented.message, response.status, details);
}

async function parseJsonOrThrow(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new MindmapApiError('服务器返回了无法解析的响应', 500);
  }
}

function wrapSnapshotParse<T>(parser: (value: unknown) => T, value: unknown, fallback: string): T {
  try {
    return parser(value);
  } catch (error) {
    if (error instanceof MindmapApiError) throw error;
    const message = error instanceof Error && error.message ? error.message : fallback;
    throw new MindmapApiError(message, 500);
  }
}

async function postOperation(path: string, operation: string | null, payload: Record<string, unknown>, fallback: string): Promise<unknown> {
  const form = new URLSearchParams();
  if (operation !== null) form.set('operation', operation);
  form.set('payload', JSON.stringify(payload));
  const response = await fetchHydroResponse(domainPath(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    body: form,
  });
  if (!response.ok) throw await errorFromResponse(response, `${fallback}（HTTP ${response.status}）`);
  return await parseJsonOrThrow(response);
}

/* ─── 1. Public Read-Only API ─── */

export async function loadNodeProblems(mapId: string, nodeId: string, admin = false, includeDescendants?: boolean): Promise<PanelProblem[]> {
  const endpoint = admin ? '/api/mindmap/admin/node-problems' : '/api/mindmap/problems';
  const params = new URLSearchParams({ mapId, nodeId });
  if (includeDescendants !== undefined) params.set('includeDescendants', String(includeDescendants));
  const response = await fetchHydroResponse(domainPath(`${endpoint}?${params.toString()}`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw await errorFromResponse(response, `关联题目加载失败（HTTP ${response.status}）`);
  const body = await parseJsonOrThrow(response);
  if (!isRecord(body)) throw new MindmapApiError('服务器返回的关联题目格式无效', 500);
  return wrapSnapshotParse(readPanelProblems, body.problems, '服务器返回的关联题目格式无效');
}

/* ─── 2. Public Mindmap Admin API ─── */

export async function fetchAdminMindmapSnapshot(mapId?: string): Promise<AdminMindmapSnapshot> {
  const query = mapId ? `?map=${encodeURIComponent(mapId)}` : '';
  const response = await fetchHydroResponse(domainPath(`/admin/mindmap${query}`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw await errorFromResponse(response, `加载公共导图失败（HTTP ${response.status}）`);
  return wrapSnapshotParse(readAdminMindmapSnapshot, await parseJsonOrThrow(response), '公共导图快照格式无效');
}

export async function mutateAdminMap(
  operation: 'create' | 'update' | 'delete' | 'reorder',
  payload: Record<string, unknown>,
): Promise<AdminMindmapSnapshot> {
  const body = await postOperation('/admin/mindmap/maps', operation, payload, '公共导图操作失败');
  return wrapSnapshotParse(readAdminMindmapSnapshot, body, '公共导图快照格式无效');
}

export async function mutateAdminNode(
  operation: 'create' | 'update' | 'move' | 'delete',
  payload: Record<string, unknown>,
): Promise<AdminMindmapSnapshot> {
  const body = await postOperation('/admin/mindmap/nodes', operation, payload, '公共节点操作失败');
  return wrapSnapshotParse(readAdminMindmapSnapshot, body, '公共导图快照格式无效');
}

export async function mutateAdminNodeProblem(
  operation: 'attach' | 'detach',
  payload: { nodeId: string; docId: number },
): Promise<{ changed: boolean; docId: number; knowledgeNodeIds: string[]; tag: string[] }> {
  const body = await postOperation(
    '/admin/mindmap/node-problems',
    operation,
    payload,
    operation === 'attach' ? '公共节点挂题失败' : '公共节点卸题失败',
  );
  if (!isRecord(body) || typeof body.docId !== 'number') {
    throw new MindmapApiError('服务器返回的公共挂题结果格式无效', 500);
  }
  return {
    changed: body.changed === true,
    docId: body.docId,
    knowledgeNodeIds: Array.isArray(body.knowledgeNodeIds)
      ? body.knowledgeNodeIds.filter((item): item is string => typeof item === 'string')
      : [],
    tag: Array.isArray(body.tag) ? body.tag.filter((item): item is string => typeof item === 'string') : [],
  };
}

export async function migrateAdminNodeProblems(payload: {
  fromNodeId: string;
  toNodeId: string;
  scopeDomainId?: string;
}): Promise<MigrateNodeProblemsResult> {
  const body = await postOperation('/admin/mindmap/migrate-node-problems', null, payload, '批量迁移题目失败');
  if (!isRecord(body) || typeof body.fromNodeId !== 'string' || typeof body.toNodeId !== 'string' || typeof body.migratedCount !== 'number') {
    throw new MindmapApiError('服务器返回的批量迁移结果格式无效', 500);
  }
  const problems = Array.isArray(body.problems) ? body.problems.map(readProblemOption) : [];
  return {
    fromNodeId: body.fromNodeId,
    toNodeId: body.toNodeId,
    migratedCount: body.migratedCount,
    problems,
  };
}

export async function searchAdminMindmapProblems(query: string, signal?: AbortSignal): Promise<ProblemOption[]> {
  const response = await fetchHydroResponse(domainPath(`/api/mindmap/admin/problems?q=${encodeURIComponent(query)}`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) throw await errorFromResponse(response, `题目搜索失败（HTTP ${response.status}）`);
  const body = await parseJsonOrThrow(response);
  if (!isRecord(body) || !Array.isArray(body.problems)) throw new MindmapApiError('服务器返回的题目搜索结果格式无效', 500);
  return wrapSnapshotParse((list) => (list as unknown[]).map(readProblemOption), body.problems, '题目搜索结果格式无效');
}

/* ─── 3. Teacher Personal Mindmap API ─── */

export async function fetchTeacherMindmapSnapshot(mapId: string): Promise<TeacherMindmapEditorSnapshot> {
  const response = await fetchHydroResponse(domainPath(`/teach/mindmaps/${encodeURIComponent(mapId)}/edit`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw await errorFromResponse(response, `加载教师导图失败（HTTP ${response.status}）`);
  return wrapSnapshotParse(readTeacherMindmapEditorSnapshot, await parseJsonOrThrow(response), '教师导图快照格式无效');
}

export async function loadTeacherNodeProblems(
  mapId: string,
  nodeId: string,
  options: { includeStatus?: boolean; includeDescendants?: boolean } = {},
): Promise<TeacherNodeProblemItem[]> {
  const params = new URLSearchParams({ mapId, nodeId });
  if (options.includeStatus) params.set('includeStatus', 'true');
  if (options.includeDescendants !== undefined) params.set('includeDescendants', String(options.includeDescendants));
  const response = await fetchHydroResponse(domainPath(`/api/mindmap/problems?${params.toString()}`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw await errorFromResponse(response, `加载节点题目失败（HTTP ${response.status}）`);
  const body = await parseJsonOrThrow(response);
  if (!isRecord(body)) throw new MindmapApiError('服务器返回的节点题目格式无效', 500);
  return wrapSnapshotParse(readTeacherNodeProblems, body.problems, '节点题目格式无效');
}

export async function searchTeacherMindmapProblems(query: string, signal?: AbortSignal): Promise<ProblemOption[]> {
  const response = await fetchHydroResponse(domainPath(`/api/mindmap/teacher/problems?q=${encodeURIComponent(query)}`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) throw await errorFromResponse(response, `题目搜索失败（HTTP ${response.status}）`);
  const body = await parseJsonOrThrow(response);
  if (!isRecord(body) || !Array.isArray(body.problems)) throw new MindmapApiError('服务器返回的题目搜索结果格式无效', 500);
  return wrapSnapshotParse((list) => (list as unknown[]).map(readProblemOption), body.problems, '题目搜索结果格式无效');
}

export interface TeacherMapForkResult extends TeacherMindmapEditorSnapshot {
  nodeIdMap: Record<string, string>;
  remappedChapters: number;
  truncatedNodeIds: string[];
}

export interface TeacherMapCloneResult extends TeacherMindmapEditorSnapshot {
  nodeIdMap: Record<string, string>;
  remappedChapters: number;
  skippedProblemCount: number;
}

export async function createTeacherMindmapApi(payload: {
  title: string;
  description?: string;
  layoutDirection?: 'RIGHT' | 'DOWN';
  courseId?: string;
}): Promise<TeacherMindmapEditorSnapshot> {
  const body = await postOperation('/api/mindmap/teacher/maps', 'create', payload, '创建教师导图失败');
  return wrapSnapshotParse(readTeacherMindmapEditorSnapshot, body, '教师导图快照格式无效');
}

export async function forkPublicMindmapApi(payload: {
  publicMapId: string;
  title?: string;
  description?: string;
  courseId?: string;
}): Promise<TeacherMapForkResult> {
  const body = await postOperation('/api/mindmap/teacher/maps', 'fork', payload, '派生教师导图失败');
  const snapshot = wrapSnapshotParse(readTeacherMindmapEditorSnapshot, body, '教师导图快照格式无效');
  const rec = isRecord(body) ? body : {};
  const nodeIdMap: Record<string, string> = {};
  if (isRecord(rec.nodeIdMap)) {
    for (const [key, value] of Object.entries(rec.nodeIdMap)) {
      if (typeof value === 'string') nodeIdMap[key] = value;
    }
  }
  return {
    ...snapshot,
    nodeIdMap,
    remappedChapters: typeof rec.remappedChapters === 'number' ? rec.remappedChapters : 0,
    truncatedNodeIds: Array.isArray(rec.truncatedNodeIds)
      ? rec.truncatedNodeIds.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

export async function cloneTeacherMindmapApi(payload: {
  sourceMapId: string;
  title?: string;
  description?: string;
  courseId?: string;
}): Promise<TeacherMapCloneResult> {
  const body = await postOperation('/api/mindmap/teacher/maps', 'clone', payload, '复制教师导图失败');
  const snapshot = wrapSnapshotParse(readTeacherMindmapEditorSnapshot, body, '教师导图快照格式无效');
  const rec = isRecord(body) ? body : {};
  const nodeIdMap: Record<string, string> = {};
  if (isRecord(rec.nodeIdMap)) {
    for (const [key, value] of Object.entries(rec.nodeIdMap)) {
      if (typeof value === 'string') nodeIdMap[key] = value;
    }
  }
  return {
    ...snapshot,
    nodeIdMap,
    remappedChapters: typeof rec.remappedChapters === 'number' ? rec.remappedChapters : 0,
    skippedProblemCount: typeof rec.skippedProblemCount === 'number' ? rec.skippedProblemCount : 0,
  };
}

export async function updateTeacherMindmapApi(payload: {
  mapId: string;
  expectedUpdatedAt: string;
  fields: Record<string, unknown>;
}): Promise<TeacherMindmapEditorSnapshot> {
  const body = await postOperation('/api/mindmap/teacher/maps', 'update', payload, '更新教师导图失败');
  return wrapSnapshotParse(readTeacherMindmapEditorSnapshot, body, '教师导图快照格式无效');
}

export async function deleteTeacherMindmapApi(payload: {
  mapId: string;
  expectedUpdatedAt: string;
}): Promise<{ deletedMapId: string }> {
  const body = await postOperation('/api/mindmap/teacher/maps', 'delete', payload, '删除教师导图失败');
  if (!isRecord(body) || typeof body.deletedMapId !== 'string') {
    throw new MindmapApiError('服务器返回的删除结果格式无效', 500);
  }
  return { deletedMapId: body.deletedMapId };
}

export async function mutateTeacherNodeApi(
  operation: 'create' | 'update' | 'move' | 'delete',
  payload: Record<string, unknown>,
): Promise<TeacherMindmapEditorSnapshot> {
  const body = await postOperation('/api/mindmap/teacher/nodes', operation, payload, '教师节点操作失败');
  return wrapSnapshotParse(readTeacherMindmapEditorSnapshot, body, '教师导图快照格式无效');
}

export interface TeacherNodeProblemsMutationResult {
  node?: MindmapNode;
  map?: TeacherMindmap;
  removedDocIds?: number[];
  updatedNodeIds?: string[];
}

export async function mutateTeacherNodeProblemsApi(
  operation: 'set' | 'add' | 'remove' | 'reorder' | 'clean',
  payload: Record<string, unknown>,
): Promise<TeacherNodeProblemsMutationResult> {
  const body = await postOperation('/api/mindmap/teacher/node-problems', operation, payload, '更新节点题目失败');
  if (!isRecord(body)) throw new MindmapApiError('服务器返回的节点题目更新结果格式无效', 500);
  const node = body.node != null ? wrapSnapshotParse(readMindmapNode, body.node, '节点格式无效') : undefined;
  const map = body.map != null ? wrapSnapshotParse(readTeacherMindmap, body.map, '导图格式无效') : undefined;
  const removedDocIds = Array.isArray(body.removedDocIds)
    ? body.removedDocIds.filter((item): item is number => typeof item === 'number' && Number.isSafeInteger(item))
    : undefined;
  const updatedNodeIds = Array.isArray(body.updatedNodeIds)
    ? body.updatedNodeIds.filter((item): item is string => typeof item === 'string')
    : undefined;
  return {
    ...(node ? { node } : {}),
    ...(map ? { map } : {}),
    ...(removedDocIds ? { removedDocIds } : {}),
    ...(updatedNodeIds ? { updatedNodeIds } : {}),
  };
}

export async function previewTeacherUpstreamDiffApi(mapId: string): Promise<UpstreamPullDiffPreview> {
  const response = await fetchHydroResponse(domainPath(`/api/mindmap/teacher/${encodeURIComponent(mapId)}/upstream-diff`), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw await errorFromResponse(response, `检查上游更新失败（HTTP ${response.status}）`);
  return wrapSnapshotParse(readUpstreamPullDiffPreview, await parseJsonOrThrow(response), '上游增量预览格式无效');
}

export interface ApplyUpstreamPullDiffResponse extends TeacherMindmapEditorSnapshot {
  addedNodeIds: string[];
  updatedNodeIds: string[];
  addedProblemCount: number;
}

export async function applyTeacherUpstreamDiffApi(
  mapId: string,
  payload: {
    expectedUpdatedAt: string;
    addPublicNodeIds?: string[];
    addProblemsByNodeId?: Record<string, number[]>;
  },
): Promise<ApplyUpstreamPullDiffResponse> {
  const body = await postOperation(
    `/api/mindmap/teacher/${encodeURIComponent(mapId)}/upstream-diff`,
    null,
    payload,
    '合并上游更新失败',
  );
  const snapshot = wrapSnapshotParse(readTeacherMindmapEditorSnapshot, body, '教师导图快照格式无效');
  const rec = isRecord(body) ? body : {};
  return {
    ...snapshot,
    addedNodeIds: Array.isArray(rec.addedNodeIds)
      ? rec.addedNodeIds.filter((item): item is string => typeof item === 'string')
      : [],
    updatedNodeIds: Array.isArray(rec.updatedNodeIds)
      ? rec.updatedNodeIds.filter((item): item is string => typeof item === 'string')
      : [],
    addedProblemCount: typeof rec.addedProblemCount === 'number' ? rec.addedProblemCount : 0,
  };
}
