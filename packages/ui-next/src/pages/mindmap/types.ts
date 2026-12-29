import { isRecord } from '@hydrooj/common';

export type MindmapKind = 'public' | 'teacher';
export type PublicMindmapVisibility = 'draft' | 'teachers_only' | 'public';
export type MindmapLayoutDirection = 'RIGHT' | 'DOWN';
export type MindmapLayoutSide = 'left' | 'right';
export type TeacherNodeProblemStatus = 'ok' | 'unshared' | 'archived' | 'deleted';

export interface VirtualAccountSummary {
  uid: number;
  uname: string;
  bio: string;
  active: boolean;
}

export interface MindmapNode {
  _id: string;
  mapId: string;
  parentId: string | null;
  topic: string;
  description?: string;
  color?: string;
  layoutSide?: MindmapLayoutSide;
  tags: string[];
  /** Teacher map nodes only: upstream public node id for incremental Pull Diff. */
  sourcePublicNodeId?: string | null;
  /** Teacher map nodes only: ordered unique positive problem docIds (max 500). */
  problemDocIds?: number[];
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface MindmapConfig {
  _id: string;
  title: string;
  rootNodeId: string;
  layoutDirection: MindmapLayoutDirection;
  visibility?: 'public';
  createdAt?: string;
  updatedAt?: string;
}

export interface PublicMindmap extends MindmapConfig {
  kind: 'public';
  description?: string;
  order: number;
  publicVisibility: PublicMindmapVisibility;
  ownerUid: number | null;
  virtualOwner?: VirtualAccountSummary;
  createdAt: string;
  updatedAt: string;
}

export interface TeacherMindmap extends MindmapConfig {
  kind: 'teacher';
  domainId: string;
  ownerUid: number;
  description?: string;
  order: number;
  sourcePublicMapId: string | null;
  sourcePublicMapSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type KnowledgeMap = PublicMindmap;

export interface PanelProblem {
  domainId: string;
  docId: number;
  pid: string;
  title: string;
  hidden: boolean;
  inSchoolBank?: boolean;
  owner?: number;
  nSubmit: number;
  nAccept: number;
  difficulty: number;
}

export interface ProblemOption {
  domainId: string;
  docId: number;
  pid: string;
  title: string;
  hidden: boolean;
  inSchoolBank?: boolean;
}

export interface TeacherNodeProblemItem {
  docId: number;
  status: TeacherNodeProblemStatus;
  domainId?: string;
  pid?: string;
  title?: string;
  hidden?: boolean;
  inSchoolBank?: boolean;
  hasPublishedPublicNode?: boolean;
  canToggleSchoolBank?: boolean;
  owner?: number;
  nSubmit?: number;
  nAccept?: number;
  difficulty?: number;
}

export interface BoundCourseSummary {
  tid: string;
  title: string;
}

export interface SourcePublicMapSummary {
  _id: string;
  title: string;
  publicVisibility: PublicMindmapVisibility;
  updatedAt: string;
}

export interface PublicMindmapPageData {
  maps: PublicMindmap[];
  activeMap: PublicMindmap | null;
  nodes: MindmapNode[];
  virtualOwnerUid: number | null;
  virtualAccountOptions: VirtualAccountSummary[];
}

export interface AdminMindmapSnapshot {
  maps: PublicMindmap[];
  activeMap: PublicMindmap | null;
  nodes: MindmapNode[];
  referenceCounts: Record<string, number>;
  staleMapId: string | null;
  virtualAccounts: VirtualAccountSummary[];
}

export interface TeacherMindmapListItem extends TeacherMindmap {
  boundCourses: BoundCourseSummary[];
}

export interface TeachMindmapsPageData {
  myMaps: TeacherMindmapListItem[];
  publicMaps: PublicMindmap[];
}

export interface TeacherMindmapEditorSnapshot {
  map: TeacherMindmap;
  nodes: MindmapNode[];
  canEdit: boolean;
  canClone: boolean;
  boundCourses: BoundCourseSummary[];
  sourcePublicMapSummary?: SourcePublicMapSummary;
}

export interface UpstreamPullDiffNewNode {
  publicNodeId: string;
  parentPublicNodeId: string;
  attachParentTeacherNodeId: string | null;
  topic: string;
  description?: string;
  color?: string;
  order: number;
  depth: number;
  availableProblemDocIds: number[];
}

export interface UpstreamPullDiffProblemEntry {
  docId: number;
  pid: string;
  title: string;
  hidden: boolean;
  inSchoolBank: boolean;
}

export interface UpstreamPullDiffNodeProblems {
  teacherNodeId: string;
  teacherNodeTopic: string;
  sourcePublicNodeId: string;
  currentCount: number;
  remainingCapacity: number;
  newProblems: UpstreamPullDiffProblemEntry[];
}

export interface UpstreamPullDiffDeletedNode {
  teacherNodeId: string;
  teacherNodeTopic: string;
  sourcePublicNodeId: string;
}

export interface UpstreamPullDiffPreview {
  teacherMapId: string;
  teacherMapUpdatedAt: string;
  hasUpstream: boolean;
  upstreamUnavailableReason?: 'no_source_map' | 'source_map_deleted' | 'source_map_unpublished';
  sourcePublicMapId: string | null;
  sourcePublicMapTitle?: string;
  sourcePublicMapUpdatedAt?: string;
  sourcePublicMapSyncedAt: string | null;
  newNodes: UpstreamPullDiffNewNode[];
  newProblemsByNode: UpstreamPullDiffNodeProblems[];
  deletedUpstreamNodes: UpstreamPullDiffDeletedNode[];
}

export interface MigrateNodeProblemsResult {
  fromNodeId: string;
  toNodeId: string;
  migratedCount: number;
  problems: ProblemOption[];
}

function requiredText(record: Record<string, unknown>, key: string, invalid: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error(invalid);
  return value;
}

function optionalText(record: Record<string, unknown>, key: string, invalid: string): string | undefined {
  if (!Object.hasOwn(record, key) || record[key] == null) return undefined;
  const value = record[key];
  if (typeof value !== 'string') throw new Error(invalid);
  return value;
}

function nullableText(record: Record<string, unknown>, key: string, invalid: string): string | null {
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0) throw new Error(invalid);
  return value;
}

function requiredFiniteNumber(record: Record<string, unknown>, key: string, invalid: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(invalid);
  return value;
}

function requiredPositiveInt(record: Record<string, unknown>, key: string, invalid: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(invalid);
  return value;
}

function textList(record: Record<string, unknown>, key: string, invalid: string): string[] {
  const value = record[key];
  if (!Array.isArray(value)) throw new Error(invalid);
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error(invalid);
    items.push(item);
  }
  return items;
}

function positiveIntList(value: unknown, invalid: string): number[] {
  if (!Array.isArray(value)) throw new Error(invalid);
  const items: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) throw new Error(invalid);
    items.push(item);
  }
  return items;
}

export function readPublicVisibility(value: unknown, invalid = '公共导图可见性无效'): PublicMindmapVisibility {
  if (value !== 'draft' && value !== 'teachers_only' && value !== 'public') throw new Error(invalid);
  return value;
}

function readLayoutDirection(value: unknown): MindmapLayoutDirection {
  if (value !== 'RIGHT' && value !== 'DOWN') throw new Error('导图布局方向无效');
  return value;
}

export function readVirtualAccountSummary(value: unknown): VirtualAccountSummary {
  if (!isRecord(value)) throw new Error('虚拟账号数据格式无效');
  const uid = requiredPositiveInt(value, 'uid', '虚拟账号 UID 无效');
  const uname = requiredText(value, 'uname', '虚拟账号名称无效');
  const bio = typeof value.bio === 'string' ? value.bio : '';
  if (typeof value.active !== 'boolean') throw new Error('虚拟账号状态无效');
  return { uid, uname, bio, active: value.active };
}

export function readVirtualAccountList(value: unknown): VirtualAccountSummary[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('虚拟账号列表格式无效');
  return value.map(readVirtualAccountSummary);
}

export function virtualAccountOptionLabel(account: Pick<VirtualAccountSummary, 'uname' | 'active'>): string {
  return account.active ? account.uname : `${account.uname}（已停用）`;
}

export function readMindmapNode(value: unknown): MindmapNode {
  if (!isRecord(value)) throw new Error('服务器返回的导图节点格式无效');
  const parentRaw = value.parentId;
  const parentId = parentRaw === null ? null : requiredText(value, 'parentId', '父节点格式无效');
  const order = requiredFiniteNumber(value, 'order', '节点顺序无效');
  const layoutRaw = value.layoutSide;
  let layoutSide: MindmapLayoutSide | undefined;
  if (layoutRaw != null) {
    if (layoutRaw !== 'left' && layoutRaw !== 'right') throw new Error('根分支方向无效');
    layoutSide = layoutRaw;
  }
  const description = optionalText(value, 'description', '节点说明格式无效');
  const color = optionalText(value, 'color', '节点颜色格式无效');
  let sourcePublicNodeId: string | null | undefined;
  if (Object.hasOwn(value, 'sourcePublicNodeId')) {
    sourcePublicNodeId = nullableText(value, 'sourcePublicNodeId', '上游节点映射格式无效');
  }
  let problemDocIds: number[] | undefined;
  if (Object.hasOwn(value, 'problemDocIds') && value.problemDocIds !== undefined) {
    problemDocIds = positiveIntList(value.problemDocIds, '节点题目指针格式无效');
  }
  return {
    _id: requiredText(value, '_id', '节点标识格式无效'),
    mapId: requiredText(value, 'mapId', '导图标识格式无效'),
    parentId,
    topic: requiredText(value, 'topic', '节点名称格式无效'),
    ...(description !== undefined ? { description } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(layoutSide ? { layoutSide } : {}),
    tags: textList(value, 'tags', '节点标签格式无效'),
    ...(sourcePublicNodeId !== undefined ? { sourcePublicNodeId } : {}),
    ...(problemDocIds !== undefined ? { problemDocIds } : {}),
    order,
    createdAt: requiredText(value, 'createdAt', '节点创建时间格式无效'),
    updatedAt: requiredText(value, 'updatedAt', '节点更新时间格式无效'),
  };
}

export function readPublicMindmap(value: unknown): PublicMindmap {
  if (!isRecord(value)) throw new Error('服务器返回的公共导图格式无效');
  if (value.kind !== 'public') throw new Error('公共导图类型无效');
  const description = optionalText(value, 'description', '导图简介格式无效');
  let ownerUid: number | null = null;
  if (value.ownerUid !== null && value.ownerUid !== undefined) {
    ownerUid = requiredPositiveInt(value, 'ownerUid', '公共导图归属虚拟账号无效');
  }
  const virtualOwner =
    Object.hasOwn(value, 'virtualOwner') && value.virtualOwner != null
      ? readVirtualAccountSummary(value.virtualOwner)
      : undefined;
  return {
    _id: requiredText(value, '_id', '公共导图标识无效'),
    kind: 'public',
    title: requiredText(value, 'title', '公共导图标题无效'),
    ...(description !== undefined ? { description } : {}),
    rootNodeId: requiredText(value, 'rootNodeId', '公共导图根节点无效'),
    layoutDirection: readLayoutDirection(value.layoutDirection),
    order: requiredFiniteNumber(value, 'order', '公共导图排序无效'),
    publicVisibility: readPublicVisibility(value.publicVisibility),
    ownerUid,
    ...(virtualOwner ? { virtualOwner } : {}),
    createdAt: requiredText(value, 'createdAt', '公共导图创建时间无效'),
    updatedAt: requiredText(value, 'updatedAt', '公共导图更新时间无效'),
  };
}

export function readTeacherMindmap(value: unknown): TeacherMindmap {
  if (!isRecord(value)) throw new Error('服务器返回的教师导图格式无效');
  if (value.kind !== 'teacher') throw new Error('教师导图类型无效');
  const description = optionalText(value, 'description', '导图简介格式无效');
  return {
    _id: requiredText(value, '_id', '教师导图标识无效'),
    kind: 'teacher',
    domainId: requiredText(value, 'domainId', '教师导图所属域无效'),
    ownerUid: requiredPositiveInt(value, 'ownerUid', '教师导图归属用户无效'),
    title: requiredText(value, 'title', '教师导图标题无效'),
    ...(description !== undefined ? { description } : {}),
    rootNodeId: requiredText(value, 'rootNodeId', '教师导图根节点无效'),
    layoutDirection: readLayoutDirection(value.layoutDirection),
    order: requiredFiniteNumber(value, 'order', '教师导图排序无效'),
    sourcePublicMapId: nullableText(value, 'sourcePublicMapId', '上游公共导图标识无效'),
    sourcePublicMapSyncedAt: nullableText(value, 'sourcePublicMapSyncedAt', '上游同步时间无效'),
    createdAt: requiredText(value, 'createdAt', '教师导图创建时间无效'),
    updatedAt: requiredText(value, 'updatedAt', '教师导图更新时间无效'),
  };
}

function readReferenceCounts(value: unknown): Record<string, number> {
  if (!isRecord(value)) throw new Error('服务器未返回节点引用状态');
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (typeof count !== 'number' || !Number.isFinite(count)) throw new Error('服务器未返回节点引用状态');
    counts[key] = count;
  }
  return counts;
}

function readBoundCourses(value: unknown): BoundCourseSummary[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('绑定课程列表格式无效');
  return value.map((item) => {
    if (!isRecord(item)) throw new Error('绑定课程数据格式无效');
    return {
      tid: requiredText(item, 'tid', '课程编号无效'),
      title: requiredText(item, 'title', '课程名称无效'),
    };
  });
}

function readSourcePublicMapSummary(value: unknown): SourcePublicMapSummary | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error('上游公共导图摘要格式无效');
  return {
    _id: requiredText(value, '_id', '上游公共导图标识无效'),
    title: requiredText(value, 'title', '上游公共导图名称无效'),
    publicVisibility: readPublicVisibility(value.publicVisibility),
    updatedAt: requiredText(value, 'updatedAt', '上游公共导图更新时间无效'),
  };
}

/** Fail closed: `/mindmap` public read-only bootstrap payload. */
export function readPublicMindmapPageData(value: unknown): PublicMindmapPageData {
  if (!isRecord(value) || !Array.isArray(value.maps) || !Array.isArray(value.nodes)) {
    throw new Error('公开导图页数据格式无效');
  }
  const maps = value.maps.map(readPublicMindmap);
  const activeMap = value.activeMap == null ? null : readPublicMindmap(value.activeMap);
  const nodes = value.nodes.map(readMindmapNode);
  let virtualOwnerUid: number | null = null;
  if (Object.hasOwn(value, 'virtualOwnerUid') && value.virtualOwnerUid != null) {
    virtualOwnerUid = requiredPositiveInt(value, 'virtualOwnerUid', '归属虚拟账号筛选值无效');
  }
  const virtualAccountOptions = readVirtualAccountList(value.virtualAccountOptions);
  return {
    maps,
    activeMap,
    nodes,
    virtualOwnerUid,
    virtualAccountOptions,
  };
}

/** Fail closed: `/admin/mindmap` snapshot payload (initial bootstrap and mutation responses). */
export function readAdminMindmapSnapshot(value: unknown): AdminMindmapSnapshot {
  if (!isRecord(value) || !Array.isArray(value.maps) || !Array.isArray(value.nodes)) {
    throw new Error('服务器返回的公共导图管理快照格式无效');
  }
  const maps = value.maps.map(readPublicMindmap);
  const activeMap = value.activeMap == null ? null : readPublicMindmap(value.activeMap);
  const nodes = value.nodes.map(readMindmapNode);
  const referenceCounts = readReferenceCounts(value.referenceCounts);
  const staleMapId = nullableText(value, 'staleMapId', 'staleMapId 格式无效');
  const virtualAccounts = readVirtualAccountList(value.virtualAccounts);
  return {
    maps,
    activeMap,
    nodes,
    referenceCounts,
    staleMapId,
    virtualAccounts,
  };
}

/** Fail closed: `/teach/mindmaps` list page bootstrap payload. */
export function readTeachMindmapsPageData(value: unknown): TeachMindmapsPageData {
  if (!isRecord(value) || !Array.isArray(value.myMaps) || !Array.isArray(value.publicMaps)) {
    throw new Error('我的导图列表数据格式无效');
  }
  const myMaps: TeacherMindmapListItem[] = value.myMaps.map((entry) => {
    if (!isRecord(entry)) throw new Error('教师导图列表项格式无效');
    return {
      ...readTeacherMindmap(entry),
      boundCourses: readBoundCourses(entry.boundCourses),
    };
  });
  const publicMaps = value.publicMaps.map(readPublicMindmap);
  return { myMaps, publicMaps };
}

/** Fail closed: `/teach/mindmaps/:mapId/edit` snapshot payload. */
export function readTeacherMindmapEditorSnapshot(value: unknown): TeacherMindmapEditorSnapshot {
  if (!isRecord(value) || !Array.isArray(value.nodes)) {
    throw new Error('服务器返回的教师导图快照格式无效');
  }
  if (typeof value.canEdit !== 'boolean' || typeof value.canClone !== 'boolean') {
    throw new TypeError('服务器返回的教师导图权限格式无效');
  }
  const map = readTeacherMindmap(value.map);
  const nodes = value.nodes.map(readMindmapNode);
  const boundCourses = readBoundCourses(value.boundCourses);
  const sourcePublicMapSummary = readSourcePublicMapSummary(value.sourcePublicMapSummary);
  return {
    map,
    nodes,
    canEdit: value.canEdit,
    canClone: value.canClone,
    boundCourses,
    ...(sourcePublicMapSummary ? { sourcePublicMapSummary } : {}),
  };
}

export function readProblemOption(value: unknown): ProblemOption {
  if (!isRecord(value)) throw new Error('题目摘要格式无效');
  return {
    domainId: requiredText(value, 'domainId', '题目域格式无效'),
    docId: requiredPositiveInt(value, 'docId', '题目编号无效'),
    pid: requiredText(value, 'pid', '题号无效'),
    title: typeof value.title === 'string' ? value.title : '',
    hidden: value.hidden === true,
    ...(typeof value.inSchoolBank === 'boolean' ? { inSchoolBank: value.inSchoolBank } : {}),
  };
}

export function readPanelProblems(value: unknown): PanelProblem[] {
  if (!Array.isArray(value)) throw new TypeError('服务器返回的关联题目格式无效');
  return value.map((item) => {
    if (!isRecord(item)) throw new Error('服务器返回的关联题目格式无效');
    const base = readProblemOption(item);
    return {
      ...base,
      ...(typeof item.owner === 'number' && Number.isSafeInteger(item.owner) ? { owner: item.owner } : {}),
      nSubmit: typeof item.nSubmit === 'number' && Number.isFinite(item.nSubmit) ? item.nSubmit : 0,
      nAccept: typeof item.nAccept === 'number' && Number.isFinite(item.nAccept) ? item.nAccept : 0,
      difficulty: typeof item.difficulty === 'number' && Number.isFinite(item.difficulty) ? item.difficulty : 0,
    };
  });
}

export function readTeacherNodeProblems(value: unknown): TeacherNodeProblemItem[] {
  if (!Array.isArray(value)) throw new Error('服务器返回的教师节点题目格式无效');
  return value.map((item) => {
    if (!isRecord(item)) throw new Error('服务器返回的教师节点题目格式无效');
    const docId = requiredPositiveInt(item, 'docId', '题目编号无效');
    const status = item.status;
    if (status !== 'ok' && status !== 'unshared' && status !== 'archived' && status !== 'deleted') {
      throw new Error('题目指针状态无效');
    }
    return {
      docId,
      status,
      ...(typeof item.domainId === 'string' ? { domainId: item.domainId } : {}),
      ...(typeof item.pid === 'string' ? { pid: item.pid } : {}),
      ...(typeof item.title === 'string' ? { title: item.title } : {}),
      ...(typeof item.hidden === 'boolean' ? { hidden: item.hidden } : {}),
      ...(typeof item.inSchoolBank === 'boolean' ? { inSchoolBank: item.inSchoolBank } : {}),
      ...(typeof item.hasPublishedPublicNode === 'boolean' ? { hasPublishedPublicNode: item.hasPublishedPublicNode } : {}),
      ...(typeof item.canToggleSchoolBank === 'boolean' ? { canToggleSchoolBank: item.canToggleSchoolBank } : {}),
      ...(typeof item.owner === 'number' && Number.isSafeInteger(item.owner) ? { owner: item.owner } : {}),
      ...(typeof item.nSubmit === 'number' && Number.isFinite(item.nSubmit) ? { nSubmit: item.nSubmit } : {}),
      ...(typeof item.nAccept === 'number' && Number.isFinite(item.nAccept) ? { nAccept: item.nAccept } : {}),
      ...(typeof item.difficulty === 'number' && Number.isFinite(item.difficulty) ? { difficulty: item.difficulty } : {}),
    };
  });
}

export function readUpstreamPullDiffPreview(value: unknown): UpstreamPullDiffPreview {
  if (!isRecord(value) || typeof value.hasUpstream !== 'boolean') {
    throw new Error('上游增量预览格式无效');
  }
  if (!Array.isArray(value.newNodes) || !Array.isArray(value.newProblemsByNode) || !Array.isArray(value.deletedUpstreamNodes)) {
    throw new TypeError('上游增量预览格式无效');
  }
  const reason = value.upstreamUnavailableReason;
  const upstreamUnavailableReason =
    reason === 'no_source_map' || reason === 'source_map_deleted' || reason === 'source_map_unpublished'
      ? reason
      : undefined;

  const newNodes: UpstreamPullDiffNewNode[] = value.newNodes.map((entry) => {
    if (!isRecord(entry)) throw new Error('上游新增节点格式无效');
    return {
      publicNodeId: requiredText(entry, 'publicNodeId', '上游新增节点标识无效'),
      parentPublicNodeId: requiredText(entry, 'parentPublicNodeId', '上游父节点标识无效'),
      attachParentTeacherNodeId: nullableText(entry, 'attachParentTeacherNodeId', '本地父节点映射无效'),
      topic: requiredText(entry, 'topic', '上游新增节点名称无效'),
      ...(optionalText(entry, 'description', '上游新增节点说明无效') !== undefined
        ? { description: optionalText(entry, 'description', '上游新增节点说明无效') }
        : {}),
      ...(optionalText(entry, 'color', '上游新增节点颜色无效') !== undefined
        ? { color: optionalText(entry, 'color', '上游新增节点颜色无效') }
        : {}),
      order: requiredFiniteNumber(entry, 'order', '上游新增节点顺序无效'),
      depth: requiredFiniteNumber(entry, 'depth', '上游新增节点层级无效'),
      availableProblemDocIds: positiveIntList(entry.availableProblemDocIds, '上游新增节点题目列表无效'),
    };
  });

  const newProblemsByNode: UpstreamPullDiffNodeProblems[] = value.newProblemsByNode.map((entry) => {
    if (!isRecord(entry) || !Array.isArray(entry.newProblems)) throw new Error('上游新增题目格式无效');
    return {
      teacherNodeId: requiredText(entry, 'teacherNodeId', '本地节点标识无效'),
      teacherNodeTopic: requiredText(entry, 'teacherNodeTopic', '本地节点名称无效'),
      sourcePublicNodeId: requiredText(entry, 'sourcePublicNodeId', '上游源节点标识无效'),
      currentCount: requiredFiniteNumber(entry, 'currentCount', '当前题数无效'),
      remainingCapacity: requiredFiniteNumber(entry, 'remainingCapacity', '剩余容量无效'),
      newProblems: entry.newProblems.map((prob): UpstreamPullDiffProblemEntry => {
        if (!isRecord(prob)) throw new Error('上游题目项格式无效');
        return {
          docId: requiredPositiveInt(prob, 'docId', '上游题目编号无效'),
          pid: requiredText(prob, 'pid', '上游题号无效'),
          title: typeof prob.title === 'string' ? prob.title : '',
          hidden: prob.hidden === true,
          inSchoolBank: prob.inSchoolBank === true,
        };
      }),
    };
  });

  const deletedUpstreamNodes: UpstreamPullDiffDeletedNode[] = value.deletedUpstreamNodes.map((entry) => {
    if (!isRecord(entry)) throw new Error('上游已删除节点格式无效');
    return {
      teacherNodeId: requiredText(entry, 'teacherNodeId', '本地节点标识无效'),
      teacherNodeTopic: requiredText(entry, 'teacherNodeTopic', '本地节点名称无效'),
      sourcePublicNodeId: requiredText(entry, 'sourcePublicNodeId', '上游已删节点标识无效'),
    };
  });

  return {
    teacherMapId: requiredText(value, 'teacherMapId', '教师导图标识无效'),
    teacherMapUpdatedAt: requiredText(value, 'teacherMapUpdatedAt', '教师导图版本无效'),
    hasUpstream: value.hasUpstream,
    ...(upstreamUnavailableReason ? { upstreamUnavailableReason } : {}),
    sourcePublicMapId: nullableText(value, 'sourcePublicMapId', '上游公共导图标识无效'),
    ...(optionalText(value, 'sourcePublicMapTitle', '上游公共导图标题无效') !== undefined
      ? { sourcePublicMapTitle: optionalText(value, 'sourcePublicMapTitle', '上游公共导图标题无效') }
      : {}),
    ...(optionalText(value, 'sourcePublicMapUpdatedAt', '上游公共导图更新时间无效') !== undefined
      ? { sourcePublicMapUpdatedAt: optionalText(value, 'sourcePublicMapUpdatedAt', '上游公共导图更新时间无效') }
      : {}),
    sourcePublicMapSyncedAt: nullableText(value, 'sourcePublicMapSyncedAt', '上游同步时间无效'),
    newNodes,
    newProblemsByNode,
    deletedUpstreamNodes,
  };
}
