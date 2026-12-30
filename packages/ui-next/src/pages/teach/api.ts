import { domainPath } from '@/lib/domain-path';
import { isRecord, parseProblemKind, parseTeachType } from '@hydrooj/common';
import type { ProblemKind, TeachType } from '@hydrooj/common';
import { fetchHydroResponse, formatHydroErrorResponse } from '@/lib/error-presenter';

const RESPONSE_PARSE_FAILED = '服务器返回了无法解析的响应';
const JSON_ACCEPT = { Accept: 'application/json' };
const PUBLIC_MINDMAP_NODE_REQUIRED_CODE = 'PUBLIC_MINDMAP_NODE_REQUIRED';
const VIRTUAL_ACCOUNTS_PATH = '/api/virtual-accounts';
const SCHOOL_BANK_PATH = '/problem/school-bank';
const SCHOOL_BANK_PUBLIC_NODES_PATH = '/problem/school-bank/public-nodes';

export type TeachKnowledgeSource = 'public' | 'teacher' | 'all';
export type TeachKnowledgeTrack = 'public' | 'teacher';

export interface VirtualAccountSummary {
  uid: number;
  uname: string;
  bio: string;
  active: boolean;
}

export interface DualTrackKnowledgeNode {
  id: string;
  title: string;
  count: number;
  children: DualTrackKnowledgeNode[];
}

export interface TeachPublicKnowledgeMap {
  kind: 'public';
  id: string;
  mapId: string;
  rootNodeId: string;
  title: string;
  description?: string;
  publicVisibility: 'public' | 'teachers_only';
  ownerUid: number | null;
  virtualOwner?: VirtualAccountSummary;
  total: number;
  nodes: DualTrackKnowledgeNode[];
}

export interface TeachTeacherKnowledgeMap {
  kind: 'teacher';
  id: string;
  mapId: string;
  rootNodeId: string;
  title: string;
  description?: string;
  domainId: string;
  ownerUid: number;
  sourcePublicMapId: string | null;
  sourcePublicMapSyncedAt: string | null;
  total: number;
  nodes: DualTrackKnowledgeNode[];
}

export type DualTrackKnowledgeMap = TeachPublicKnowledgeMap | TeachTeacherKnowledgeMap;

export interface DualTrackKnowledgeTree {
  publicMaps: TeachPublicKnowledgeMap[];
  myMaps: TeachTeacherKnowledgeMap[];
  virtualAccounts: VirtualAccountSummary[];
}

export interface TeachBankPublicPlacement {
  source: 'public';
  mapId: string;
  mapTitle: string;
  nodePath: string[];
}

export interface TeachBankItemMeta {
  docId: number;
  hasPublishedPublicNode?: boolean;
  ownerUid?: number;
  virtualOwnerUid?: number;
  virtualOwner: VirtualAccountSummary | null;
  mapId: string | null;
  publicPlacements: TeachBankPublicPlacement[];
}

export interface TeachBankQuery {
  type: TeachType;
  knowledgeSource?: TeachKnowledgeSource;
  knowledgeMapId?: string;
  knowledgeNodeId?: string;
  course?: string;
  node?: string;
  virtualOwnerUid?: number | null;
  source: 'all' | 'school' | 'mine';
  kind: ProblemKind | 'all';
  difficulty: number | 'all';
  q: string;
  exclude: number[];
  page: number;
}

export interface PublicMindmapNodeRequiredDetail {
  code: 'PUBLIC_MINDMAP_NODE_REQUIRED';
  missingPublicNodePids: string[];
  missingPublicNodeDocIds: number[];
}

export class PublicMindmapNodeRequiredError extends Error {
  readonly code = PUBLIC_MINDMAP_NODE_REQUIRED_CODE;
  readonly missingPublicNodePids: string[];
  readonly missingPublicNodeDocIds: number[];

  constructor(message: string, detail: { missingPublicNodePids: string[]; missingPublicNodeDocIds: number[] }) {
    super(message);
    this.name = 'PublicMindmapNodeRequiredError';
    this.missingPublicNodePids = detail.missingPublicNodePids;
    this.missingPublicNodeDocIds = detail.missingPublicNodeDocIds;
  }
}

export function isPublicMindmapNodeRequiredError(error: unknown): error is PublicMindmapNodeRequiredError {
  return error instanceof PublicMindmapNodeRequiredError;
}

function invalid(path: string): never {
  throw new TypeError(`teach_payload_invalid:${path}`);
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim().length > 0) items.push(entry.trim());
  }
  return items;
}

function readPositiveIntArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const items: number[] = [];
  for (const entry of value) {
    if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) items.push(entry);
  }
  return items;
}

function isPublicNodeRequiredCode(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'public_mindmap_node_required';
}

export function extractPublicMindmapNodeRequiredDetail(payload: unknown): PublicMindmapNodeRequiredDetail | null {
  if (!isRecord(payload)) return null;
  const candidates: Record<string, unknown>[] = [payload];
  if (isRecord(payload.error)) {
    candidates.push(payload.error);
    if (Array.isArray(payload.error.params)) {
      for (const param of payload.error.params) {
        if (isRecord(param)) candidates.push(param);
      }
    }
    if (isRecord(payload.error.details)) candidates.push(payload.error.details);
  }

  let matched = false;
  let missingPids: string[] = [];
  let missingDocIds: number[] = [];
  for (const candidate of candidates) {
    if (
      isPublicNodeRequiredCode(candidate.code) ||
      isPublicNodeRequiredCode(candidate.errorCode) ||
      isPublicNodeRequiredCode(candidate.name) ||
      isPublicNodeRequiredCode(candidate.error)
    ) {
      matched = true;
    }
    const pids = readStringArray(candidate.missingPublicNodePids);
    if (pids.length > 0 && missingPids.length === 0) missingPids = pids;
    const docIds = readPositiveIntArray(candidate.missingPublicNodeDocIds);
    if (docIds.length > 0 && missingDocIds.length === 0) missingDocIds = docIds;
  }

  if (!matched && missingPids.length === 0 && missingDocIds.length === 0) return null;
  return {
    code: PUBLIC_MINDMAP_NODE_REQUIRED_CODE,
    missingPublicNodePids: missingPids,
    missingPublicNodeDocIds: missingDocIds,
  };
}

function formatPublicNodeRequiredMessage(baseMessage: string, detail: PublicMindmapNodeRequiredDetail): string {
  const parts: string[] = [];
  const trimmedBase = baseMessage.trim();
  if (trimmedBase) parts.push(trimmedBase);
  const refs =
    detail.missingPublicNodePids.length > 0
      ? detail.missingPublicNodePids
      : detail.missingPublicNodeDocIds.map((docId) => `#${docId}`);
  if (refs.length > 0 && !refs.every((ref) => trimmedBase.includes(ref))) {
    parts.push(`缺少公共导图节点的题目：${refs.join('、')}`);
  }
  if (!trimmedBase.includes('公共') || !trimmedBase.includes('挂载')) {
    parts.push('请先在题目编辑页或「我的题目」为相关题目挂载至少 1 个已发布的公共知识导图节点后再重试。');
  }
  return parts.join(' ');
}

export async function readStructuredResponseError(response: Response, fallback: string): Promise<Error> {
  let raw = '';
  try {
    raw = await response.text();
  } catch {
    return new Error(fallback);
  }
  const message = formatHydroErrorResponse(raw, response.status, fallback);
  try {
    const parsed: unknown = JSON.parse(raw);
    const detail = extractPublicMindmapNodeRequiredDetail(parsed);
    if (detail) {
      return new PublicMindmapNodeRequiredError(formatPublicNodeRequiredMessage(message, detail), detail);
    }
  } catch {
    // Non-JSON error body already formatted strictly by formatHydroErrorResponse.
  }
  return new Error(message);
}

export function readVirtualAccountSummary(value: unknown): VirtualAccountSummary {
  if (!isRecord(value)) throw new TypeError('虚拟账号格式无效');
  const uid = value.uid;
  const uname = value.uname;
  const active = value.active;
  if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0) {
    throw new TypeError('虚拟账号 UID 格式无效');
  }
  if (typeof uname !== 'string' || uname.trim().length === 0) {
    throw new TypeError('虚拟账号名称格式无效');
  }
  if (typeof active !== 'boolean') {
    throw new TypeError('虚拟账号状态格式无效');
  }
  const bio = typeof value.bio === 'string' ? value.bio : '';
  return { uid, uname: uname.trim(), bio, active };
}

export function readOptionalVirtualAccountSummary(value: unknown): VirtualAccountSummary | null {
  if (value === undefined || value === null) return null;
  return readVirtualAccountSummary(value);
}

export function readVirtualAccountSummaryList(value: unknown): VirtualAccountSummary[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError('虚拟账号列表格式无效');
  const list: VirtualAccountSummary[] = [];
  const seen = new Set<number>();
  for (const item of value) {
    const parsed = readVirtualAccountSummary(item);
    if (seen.has(parsed.uid)) continue;
    seen.add(parsed.uid);
    list.push(parsed);
  }
  return list;
}

export function virtualAccountOptionLabel(account: Pick<VirtualAccountSummary, 'uname' | 'active'>): string {
  return account.active ? account.uname : `${account.uname}（已停用）`;
}

export function virtualAccountHref(uid: number): string {
  return domainPath(`/user/${encodeURIComponent(String(uid))}`);
}

export async function fetchVirtualAccounts(options?: {
  includeInactive?: boolean;
  signal?: AbortSignal;
}): Promise<VirtualAccountSummary[]> {
  const path = options?.includeInactive
    ? `${VIRTUAL_ACCOUNTS_PATH}?includeInactive=true`
    : VIRTUAL_ACCOUNTS_PATH;
  const response = await fetchHydroResponse(
    domainPath(path),
    {
      method: 'GET',
      credentials: 'same-origin',
      headers: JSON_ACCEPT,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
    '虚拟账号列表加载失败',
  );
  if (!response.ok) throw await readStructuredResponseError(response, '虚拟账号列表加载失败');
  const body = await readResponseJson(response);
  if (!isRecord(body)) throw new TypeError('虚拟账号目录格式无效');
  return readVirtualAccountSummaryList(body.items);
}

function readDualTrackNode(raw: unknown, path: string): DualTrackKnowledgeNode {
  if (!isRecord(raw)) invalid(path);
  const { id, title, count, children } = raw;
  if (typeof id !== 'string' || id.length === 0) invalid(`${path}.id`);
  if (typeof title !== 'string') invalid(`${path}.title`);
  if (typeof count !== 'number' || !Number.isSafeInteger(count)) invalid(`${path}.count`);
  if (!Array.isArray(children)) invalid(`${path}.children`);
  return {
    id,
    title,
    count,
    children: children.map((child, index) => readDualTrackNode(child, `${path}.children[${index}]`)),
  };
}

function readPublicKnowledgeMap(raw: unknown, path: string): TeachPublicKnowledgeMap {
  if (!isRecord(raw)) invalid(path);
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : typeof raw.mapId === 'string' ? raw.mapId : '';
  const mapId = typeof raw.mapId === 'string' && raw.mapId.length > 0 ? raw.mapId : id;
  if (!id || !mapId) invalid(`${path}.id`);
  if (typeof raw.title !== 'string') invalid(`${path}.title`);
  if (typeof raw.total !== 'number' || !Number.isSafeInteger(raw.total)) invalid(`${path}.total`);
  if (!Array.isArray(raw.nodes)) invalid(`${path}.nodes`);
  const publicVisibility =
    raw.publicVisibility === 'teachers_only'
      ? 'teachers_only'
      : raw.publicVisibility === 'public'
        ? 'public'
        : raw.hidden === true
          ? 'teachers_only'
          : 'public';
  const rootNodeId = typeof raw.rootNodeId === 'string' ? raw.rootNodeId : id;
  const ownerUid =
    typeof raw.ownerUid === 'number' && Number.isSafeInteger(raw.ownerUid) && raw.ownerUid > 0
      ? raw.ownerUid
      : null;
  const virtualOwner = readOptionalVirtualAccountSummary(raw.virtualOwner) ?? undefined;
  return {
    kind: 'public',
    id,
    mapId,
    rootNodeId,
    title: raw.title,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    publicVisibility,
    ownerUid,
    ...(virtualOwner ? { virtualOwner } : {}),
    total: raw.total,
    nodes: raw.nodes.map((node, index) => readDualTrackNode(node, `${path}.nodes[${index}]`)),
  };
}

function readTeacherKnowledgeMap(raw: unknown, path: string): TeachTeacherKnowledgeMap {
  if (!isRecord(raw)) invalid(path);
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : typeof raw.mapId === 'string' ? raw.mapId : '';
  const mapId = typeof raw.mapId === 'string' && raw.mapId.length > 0 ? raw.mapId : id;
  if (!id || !mapId) invalid(`${path}.id`);
  if (typeof raw.title !== 'string') invalid(`${path}.title`);
  if (typeof raw.total !== 'number' || !Number.isSafeInteger(raw.total)) invalid(`${path}.total`);
  if (!Array.isArray(raw.nodes)) invalid(`${path}.nodes`);
  const rootNodeId = typeof raw.rootNodeId === 'string' ? raw.rootNodeId : id;
  const domainId = typeof raw.domainId === 'string' ? raw.domainId : 'system';
  const ownerUid = typeof raw.ownerUid === 'number' && Number.isSafeInteger(raw.ownerUid) ? raw.ownerUid : 0;
  const sourcePublicMapId = typeof raw.sourcePublicMapId === 'string' ? raw.sourcePublicMapId : null;
  const sourcePublicMapSyncedAt = typeof raw.sourcePublicMapSyncedAt === 'string' ? raw.sourcePublicMapSyncedAt : null;
  return {
    kind: 'teacher',
    id,
    mapId,
    rootNodeId,
    title: raw.title,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    domainId,
    ownerUid,
    sourcePublicMapId,
    sourcePublicMapSyncedAt,
    total: raw.total,
    nodes: raw.nodes.map((node, index) => readDualTrackNode(node, `${path}.nodes[${index}]`)),
  };
}

export function parseDualTrackKnowledgeTree(raw: unknown): DualTrackKnowledgeTree {
  if (!isRecord(raw)) invalid('knowledgeTree');
  const hasDualTrack = Object.hasOwn(raw, 'publicMaps') || Object.hasOwn(raw, 'myMaps');
  if (hasDualTrack) {
    if (!Array.isArray(raw.publicMaps)) invalid('knowledgeTree.publicMaps');
    if (!Array.isArray(raw.myMaps)) invalid('knowledgeTree.myMaps');
    const virtualAccounts = Object.hasOwn(raw, 'virtualAccounts')
      ? readVirtualAccountSummaryList(raw.virtualAccounts)
      : [];
    return {
      publicMaps: raw.publicMaps.map((entry, index) => readPublicKnowledgeMap(entry, `knowledgeTree.publicMaps[${index}]`)),
      myMaps: raw.myMaps.map((entry, index) => readTeacherKnowledgeMap(entry, `knowledgeTree.myMaps[${index}]`)),
      virtualAccounts,
    };
  }
  if (Array.isArray(raw.courses)) {
    return {
      publicMaps: raw.courses.map((entry, index) => readPublicKnowledgeMap(entry, `knowledgeTree.courses[${index}]`)),
      myMaps: [],
      virtualAccounts: [],
    };
  }
  invalid('knowledgeTree.publicMaps');
}

function readPublicPlacements(value: unknown): TeachBankPublicPlacement[] {
  if (!Array.isArray(value)) return [];
  const placements: TeachBankPublicPlacement[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (typeof entry.mapId !== 'string' || typeof entry.mapTitle !== 'string' || !Array.isArray(entry.nodePath)) continue;
    const nodePath = entry.nodePath.filter((segment): segment is string => typeof segment === 'string' && segment.length > 0);
    placements.push({
      source: 'public',
      mapId: entry.mapId,
      mapTitle: entry.mapTitle,
      nodePath,
    });
  }
  return placements;
}

function parseBankItemMetaEntry(entry: unknown): TeachBankItemMeta | null {
  if (!isRecord(entry) || typeof entry.docId !== 'number' || !Number.isSafeInteger(entry.docId)) return null;
  let virtualOwner: VirtualAccountSummary | null = null;
  if (Object.hasOwn(entry, 'virtualOwner') && entry.virtualOwner !== undefined && entry.virtualOwner !== null) {
    try {
      virtualOwner = readVirtualAccountSummary(entry.virtualOwner);
    } catch {
      virtualOwner = null;
    }
  }
  const hasPublishedPublicNode =
    typeof entry.hasPublishedPublicNode === 'boolean' ? entry.hasPublishedPublicNode : undefined;
  const ownerUid =
    typeof entry.ownerUid === 'number' && Number.isSafeInteger(entry.ownerUid) ? entry.ownerUid : undefined;
  const virtualOwnerUid =
    typeof entry.virtualOwnerUid === 'number' && Number.isSafeInteger(entry.virtualOwnerUid)
      ? entry.virtualOwnerUid
      : virtualOwner?.uid;
  const mapId = typeof entry.mapId === 'string' ? entry.mapId : typeof entry.courseId === 'string' ? entry.courseId : null;
  return {
    docId: entry.docId,
    ...(hasPublishedPublicNode !== undefined ? { hasPublishedPublicNode } : {}),
    ...(ownerUid !== undefined ? { ownerUid } : {}),
    ...(virtualOwnerUid !== undefined ? { virtualOwnerUid } : {}),
    virtualOwner,
    mapId,
    publicPlacements: readPublicPlacements(entry.publicPlacements),
  };
}

export function readBankPageItemMeta(raw: unknown): Map<number, TeachBankItemMeta> {
  const result = new Map<number, TeachBankItemMeta>();
  if (!isRecord(raw) || !Array.isArray(raw.items)) return result;
  for (const entry of raw.items) {
    const parsed = parseBankItemMetaEntry(entry);
    if (parsed) result.set(parsed.docId, parsed);
  }
  return result;
}

export function readBankPreviewItemMeta(raw: unknown): TeachBankItemMeta | null {
  if (!isRecord(raw)) return null;
  return parseBankItemMetaEntry(raw.item);
}

export interface SchoolBankMutationResult {
  changed: number[];
  unchanged: number[];
  knowledgeNodeIds?: string[];
  tag?: string[];
}

export function parseSchoolBankResponse(payload: unknown, expectedDocIds?: readonly number[]): SchoolBankMutationResult {
  if (!isRecord(payload)) throw new TypeError('学校题库响应格式不正确');
  const changed = payload.changed;
  const unchanged = payload.unchanged;
  if (!Array.isArray(changed) || !Array.isArray(unchanged)) {
    throw new TypeError('学校题库响应格式不正确');
  }
  const parseIds = (list: unknown[]): number[] =>
    list.map((item) => {
      if (typeof item !== 'number' || !Number.isSafeInteger(item)) {
        throw new TypeError('学校题库响应格式不正确');
      }
      return item;
    });
  const parsedChanged = parseIds(changed);
  const parsedUnchanged = parseIds(unchanged);
  if (expectedDocIds && expectedDocIds.length > 0) {
    const seen = new Set([...parsedChanged, ...parsedUnchanged]);
    for (const id of expectedDocIds) {
      if (!seen.has(id)) throw new TypeError(`学校题库响应没有题目 ${id}`);
    }
  }
  const knowledgeNodeIds = Array.isArray(payload.knowledgeNodeIds)
    ? payload.knowledgeNodeIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : undefined;
  const tag = Array.isArray(payload.tag)
    ? payload.tag.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : undefined;
  return {
    changed: parsedChanged,
    unchanged: parsedUnchanged,
    ...(knowledgeNodeIds ? { knowledgeNodeIds } : {}),
    ...(tag ? { tag } : {}),
  };
}

export async function postSchoolBankSingle(
  input: { docId: number; enabled: boolean; publicMindmapNodeIds?: string[] },
  fallback = '共享到学校题库失败',
): Promise<SchoolBankMutationResult> {
  const body: Record<string, unknown> =
    input.publicMindmapNodeIds && input.publicMindmapNodeIds.length > 0
      ? {
          docId: input.docId,
          enabled: input.enabled,
          publicMindmapNodeIds: input.publicMindmapNodeIds,
        }
      : {
          docIds: [input.docId],
          shared: input.enabled,
        };
  const payload = await postJson(SCHOOL_BANK_PATH, body, fallback);
  return parseSchoolBankResponse(payload, [input.docId]);
}

async function readResponseJson(response: Response): Promise<unknown> {
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError') {
      throw error;
    }
    throw new Error(RESPONSE_PARSE_FAILED);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    throw new Error(RESPONSE_PARSE_FAILED);
  }
}

function asResponseRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid('response');
  return value as Record<string, unknown>;
}

async function requestJson(path: string, init: RequestInit, fallback: string): Promise<unknown> {
  const response = await fetchHydroResponse(domainPath(path), init, fallback);
  if (!response.ok) throw await readStructuredResponseError(response, fallback);
  return readResponseJson(response);
}

export function getJson<T = unknown>(
  path: string,
  fallback: string,
  options?: { signal?: AbortSignal },
): Promise<T> {
  return requestJson(
    path,
    {
      credentials: 'same-origin',
      headers: JSON_ACCEPT,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
    fallback,
  ) as Promise<T>;
}

export async function postForm(path: string, body: URLSearchParams, fallback: string): Promise<Record<string, unknown>> {
  const payload = await requestJson(path, { method: 'POST', credentials: 'same-origin', headers: JSON_ACCEPT, body }, fallback);
  return asResponseRecord(payload);
}

export async function postJson(path: string, body: Record<string, unknown>, fallback: string): Promise<Record<string, unknown>> {
  const payload = await requestJson(
    path,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    fallback,
  );
  return asResponseRecord(payload);
}

function readBankString(value: unknown, path: string): string {
  if (typeof value !== 'string') invalid(path);
  return value;
}

function readBankKind(value: unknown): string {
  if (value === 'all') return 'all';
  try {
    return parseProblemKind(value);
  } catch (error) {
    if (error instanceof TypeError) invalid('bank.kind');
    throw error;
  }
}

function readBankDifficulty(value: unknown): string {
  if (value === 'all') return 'all';
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10) return String(value);
  invalid('bank.difficulty');
}

function readBankExclude(value: unknown): string {
  if (!Array.isArray(value)) invalid('bank.exclude');
  const ids = value.map((item, index) => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item)) invalid(`bank.exclude[${index}]`);
    return String(item);
  });
  return ids.join(',');
}

function readVirtualOwnerUid(value: unknown, path: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  invalid(path);
}

function bankPath(query: TeachBankQuery): string {
  if (typeof query !== 'object' || query === null) invalid('bank');
  const source = query.source;
  if (source !== 'all' && source !== 'school' && source !== 'mine') invalid('bank.source');
  if (typeof query.page !== 'number' || !Number.isSafeInteger(query.page)) invalid('bank.page');
  const params = new URLSearchParams();
  params.set('type', parseTeachType(query.type));
  if (query.knowledgeSource !== undefined) {
    if (query.knowledgeSource !== 'public' && query.knowledgeSource !== 'teacher' && query.knowledgeSource !== 'all') {
      invalid('bank.knowledgeSource');
    }
    params.set('knowledgeSource', query.knowledgeSource);
    const mapId = readBankString(query.knowledgeMapId ?? query.course ?? 'all', 'bank.knowledgeMapId');
    const nodeId = readBankString(query.knowledgeNodeId ?? query.node ?? 'all', 'bank.knowledgeNodeId');
    params.set('knowledgeMapId', mapId);
    params.set('knowledgeNodeId', nodeId);
  } else {
    params.set('course', readBankString(query.course ?? query.knowledgeMapId ?? 'all', 'bank.course'));
    params.set('node', readBankString(query.node ?? query.knowledgeNodeId ?? 'all', 'bank.node'));
  }
  const virtualOwnerUid = readVirtualOwnerUid(query.virtualOwnerUid, 'bank.virtualOwnerUid');
  if (virtualOwnerUid !== null) {
    params.set('virtualOwnerUid', String(virtualOwnerUid));
  }
  params.set('source', source);
  params.set('kind', readBankKind(query.kind));
  params.set('difficulty', readBankDifficulty(query.difficulty));
  params.set('q', readBankString(query.q, 'bank.q'));
  params.set('exclude', readBankExclude(query.exclude));
  params.set('page', String(query.page));
  return `/teach-api/bank?${params.toString()}`;
}

function teachResourcePath(type: TeachType, id: string, suffix: string): string {
  return `/teach/${parseTeachType(type)}/${encodeURIComponent(id)}/${suffix}`;
}

export const teachApi: {
  list(query: URLSearchParams): string;
  copyable(type: TeachType, id: string): string;
  provenance(type: TeachType, id: string): string;
  share(type: TeachType, id: string): string;
  shareCodes(type: TeachType, id: string): string;
  shareCodeReveal(type: TeachType, id: string, codeId: string): string;
  shareCodeRevoke(type: TeachType, id: string, codeId: string): string;
  shareCodePreview: '/teach/share-codes/preview';
  shareCodeClaim: '/teach/share-codes/claim';
  collaborators(type: TeachType, id: string): string;
  collaboratorsRevoke(type: TeachType, id: string): string;
  participants(type: TeachType, id: string, fields?: 'identity' | 'activity'): string;
  rapidPasses(type: TeachType, id: string): string;
  knowledgeTree(type: TeachType, options?: { virtualOwnerUid?: number | null }): string;
  bank(query: TeachBankQuery): string;
  bankPreview(type: TeachType, docId: number): string;
  schoolBank: '/problem/school-bank';
  schoolBankPublicNodes: '/problem/school-bank/public-nodes';
  virtualAccounts: '/api/virtual-accounts';
} = {
  list(query: URLSearchParams): string {
    return `/teach?${query.toString()}`;
  },
  copyable(type: TeachType, id: string): string {
    return teachResourcePath(type, id, 'copyable');
  },
  provenance(type: TeachType, id: string): string {
    return teachResourcePath(type, id, 'provenance');
  },
  share(type: TeachType, id: string): string {
    return teachResourcePath(type, id, 'share');
  },
  shareCodes(type: TeachType, id: string): string {
    return teachResourcePath(type, id, 'share-codes');
  },
  shareCodeReveal(type: TeachType, id: string, codeId: string): string {
    return `${teachResourcePath(type, id, 'share-codes')}/${encodeURIComponent(codeId)}/reveal`;
  },
  shareCodeRevoke(type: TeachType, id: string, codeId: string): string {
    return `${teachResourcePath(type, id, 'share-codes')}/${encodeURIComponent(codeId)}/revoke`;
  },
  shareCodePreview: '/teach/share-codes/preview',
  shareCodeClaim: '/teach/share-codes/claim',
  collaborators(type: TeachType, id: string): string {
    return teachResourcePath(type, id, 'collaborators');
  },
  collaboratorsRevoke(type: TeachType, id: string): string {
    return `${teachResourcePath(type, id, 'collaborators')}/revoke`;
  },
  participants(type: TeachType, id: string, fields?: 'identity' | 'activity'): string {
    const base = teachResourcePath(type, id, 'participants');
    return fields ? `${base}?fields=${encodeURIComponent(fields)}` : base;
  },
  rapidPasses(type, id) {
    return teachResourcePath(type, id, 'rapid-passes');
  },
  knowledgeTree(type: TeachType, options?: { virtualOwnerUid?: number | null }): string {
    const params = new URLSearchParams();
    params.set('type', parseTeachType(type));
    const virtualOwnerUid = readVirtualOwnerUid(options?.virtualOwnerUid, 'knowledgeTree.virtualOwnerUid');
    if (virtualOwnerUid !== null) {
      params.set('virtualOwnerUid', String(virtualOwnerUid));
    }
    return `/teach-api/knowledge-tree?${params.toString()}`;
  },
  bank(query: TeachBankQuery): string {
    return bankPath(query);
  },
  bankPreview(type: TeachType, docId: number): string {
    if (!Number.isSafeInteger(docId)) invalid('bankPreview.docId');
    return `/teach-api/bank/${docId}?type=${parseTeachType(type)}`;
  },
  schoolBank: SCHOOL_BANK_PATH,
  schoolBankPublicNodes: SCHOOL_BANK_PUBLIC_NODES_PATH,
  virtualAccounts: VIRTUAL_ACCOUNTS_PATH,
};
