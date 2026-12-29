import { ReactFlowProvider } from '@xyflow/react';
import {
  AlertCircle,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Check,
  ChevronLeft,
  ExternalLink,
  Eye,
  MoreHorizontal,
  Network,
  Plus,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner, StatusDot } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Menu } from '@/components/ui/menu';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Toolbar, Workspace } from '@/components/ui/page';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { hasPriv, PRIV } from '@/lib/perms';
import {
  fetchAdminMindmapSnapshot,
  migrateAdminNodeProblems,
  mindmapProblemHref,
  MindmapApiError,
  mutateAdminMap,
  mutateAdminNode,
} from './api';
import { initialCollapsedNodes, MindmapCanvas } from './canvas';
import { MindmapInspector } from './inspector';
import { MindmapOutline } from './outline';
import { childrenByParent, nodePath, siblingIndex, type PlannedMove } from './tree';
import {
  readAdminMindmapSnapshot,
  virtualAccountOptionLabel,
  type AdminMindmapSnapshot,
  type MindmapLayoutDirection,
  type MindmapNode,
  type ProblemOption,
  type PublicMindmap,
  type PublicMindmapVisibility,
  type VirtualAccountSummary,
} from './types';

type SaveState = 'saved' | 'saving' | 'failed';
type MobilePane = 'maps' | 'outline' | 'preview' | 'inspector';

interface OperationFailure {
  message: string;
  problems: ProblemOption[];
  status: number;
}

const COLOR_OPTIONS = [
  { value: 'gray', label: '中性灰' },
  { value: 'slate', label: '岩灰' },
  { value: 'sky', label: '天空蓝' },
  { value: 'blue', label: '深蓝' },
  { value: 'green', label: '绿色' },
  { value: 'emerald', label: '翠绿' },
  { value: 'amber', label: '琥珀' },
  { value: 'rose', label: '玫红' },
  { value: 'purple', label: '紫色' },
];

const LAYOUT_OPTIONS: Array<{ value: MindmapLayoutDirection; label: string }> = [
  { value: 'RIGHT', label: '中心向左右展开' },
  { value: 'DOWN', label: '从上向下展开' },
];

const VISIBILITY_META: Record<
  PublicMindmapVisibility,
  { label: string; description: string; tone: 'neutral' | 'info' | 'success' }
> = {
  draft: {
    label: '草稿',
    description: '仅公共导图管理员可见，不能被教师组卷、绑课，也不能作为公开/学校题库门禁节点。',
    tone: 'neutral',
  },
  teachers_only: {
    label: '仅教师组卷',
    description: '对全体教师组卷、绑课和派生可见，可作为学校题库门禁节点，不在公开 /mindmap 展示。',
    tone: 'info',
  },
  public: {
    label: '全站公开',
    description: '在 /mindmap 公开展示，可供全站检索、教师组卷绑课和公开题库挂载。',
    tone: 'success',
  },
};

const VISIBILITY_ORDER: readonly PublicMindmapVisibility[] = ['draft', 'teachers_only', 'public'];

function visibilityBadge(visibility: PublicMindmapVisibility) {
  const meta = VISIBILITY_META[visibility];
  return (
    <Badge variant="soft" tone={meta.tone} size="sm">
      {meta.label}
    </Badge>
  );
}

function ownerOptionsFor(
  virtualAccounts: readonly VirtualAccountSummary[],
  currentOwnerUid: number | null,
): Array<{ value: string; label: string }> {
  const selectable = virtualAccounts.filter((account) => account.active || account.uid === currentOwnerUid);
  return [
    { value: '', label: '平台公共（无指定虚拟账号）' },
    ...selectable.map((account) => ({
      value: String(account.uid),
      label: virtualAccountOptionLabel(account),
    })),
  ];
}

function parseOwnerSelection(raw: string): number | null {
  if (!raw.trim()) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function syncMapQueryParam(mapId: string | null) {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (mapId) url.searchParams.set('map', mapId);
  else url.searchParams.delete('map');
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

export function AdminMindmapPage() {
  const bootstrap = useBootstrap();
  const canManageVirtualAccounts = hasPriv(bootstrap.user.priv ?? 0, PRIV.PRIV_EDIT_SYSTEM);
  const [snapshot, setSnapshot] = useState<AdminMindmapSnapshot>(() => readAdminMindmapSnapshot(bootstrap.page.data));
  const [selectedId, setSelectedId] = useState<string | null>(() => snapshot.activeMap?.rootNodeId ?? null);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(snapshot.activeMap?.rootNodeId ? [snapshot.activeMap.rootNodeId] : []),
  );
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [failure, setFailure] = useState<OperationFailure | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [mobilePane, setMobilePane] = useState<MobilePane>('outline');
  const [createMapOpen, setCreateMapOpen] = useState(false);
  const [mapSettingsOpen, setMapSettingsOpen] = useState(false);
  const [deleteMapOpen, setDeleteMapOpen] = useState(false);
  const [createNodeRequest, setCreateNodeRequest] = useState<{ parent: MindmapNode; kind: 'child' | 'sibling' } | null>(null);
  const [deleteNodeRequest, setDeleteNodeRequest] = useState<MindmapNode | null>(null);
  const [migrateSourceNode, setMigrateSourceNode] = useState<MindmapNode | null>(null);
  const [previewCollapsed, setPreviewCollapsed] = useState<Set<string>>(() =>
    initialCollapsedNodes(snapshot.nodes, snapshot.activeMap?.rootNodeId ?? null),
  );
  const [inspectorDirty, setInspectorDirty] = useState(false);
  const [problemRefreshToken, setProblemRefreshToken] = useState(0);
  const [visibilityFilter, setVisibilityFilter] = useState<'all' | PublicMindmapVisibility>('all');
  const [quickLayoutDraft, setQuickLayoutDraft] = useState<MindmapLayoutDirection>(
    () => snapshot.activeMap?.layoutDirection ?? 'RIGHT',
  );
  const mutationInFlight = useRef(false);

  const activeMap = snapshot.activeMap;
  const byId = useMemo(() => new Map(snapshot.nodes.map((node) => [node._id, node])), [snapshot.nodes]);
  const byParent = useMemo(() => childrenByParent(snapshot.nodes), [snapshot.nodes]);
  const selected = selectedId ? byId.get(selectedId) ?? null : null;
  const busy = saveState === 'saving';
  const layoutDirty = Boolean(activeMap && quickLayoutDraft !== activeMap.layoutDirection);
  const { guardDialog } = useUnsavedChangesGuard(layoutDirty || inspectorDirty || busy);

  const filteredMaps = useMemo(() => {
    if (visibilityFilter === 'all') return snapshot.maps;
    return snapshot.maps.filter((map) => map.publicVisibility === visibilityFilter);
  }, [snapshot.maps, visibilityFilter]);

  const applySnapshot = useCallback((next: AdminMindmapSnapshot, options: { resetSelection?: boolean } = {}) => {
    setSnapshot(next);
    if (next.activeMap) setQuickLayoutDraft(next.activeMap.layoutDirection);
    if (options.resetSelection || !next.activeMap) {
      const rootId = next.activeMap?.rootNodeId ?? null;
      setSelectedId(rootId);
      setExpanded(new Set(rootId ? [rootId] : []));
      setPreviewCollapsed(initialCollapsedNodes(next.nodes, rootId));
    } else {
      setSelectedId((current) => {
        if (current && next.nodes.some((node) => node._id === current)) return current;
        return next.activeMap?.rootNodeId ?? null;
      });
    }
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    setPreviewCollapsed((current) => {
      const path = nodePath(snapshot.nodes, selectedId);
      let next: Set<string> | null = null;
      for (const pathNode of path) {
        if (!current.has(pathNode._id)) continue;
        next ??= new Set(current);
        next.delete(pathNode._id);
      }
      return next ?? current;
    });
  }, [selectedId, snapshot.nodes]);

  const selectNode = (id: string | null) => {
    setSelectedId(id);
    if (!id) return;
    setExpanded((current) => {
      const path = nodePath(snapshot.nodes, id);
      let next: Set<string> | null = null;
      for (let i = 0; i < path.length - 1; i += 1) {
        const ancestorId = path[i]._id;
        if (current.has(ancestorId)) continue;
        next ??= new Set(current);
        next.add(ancestorId);
      }
      return next ?? current;
    });
  };

  const recordFailure = (error: unknown, fallback: string) => {
    const apiError =
      error instanceof MindmapApiError
        ? error
        : new MindmapApiError(error instanceof Error ? error.message : fallback, 500);
    setFailure({
      message: apiError.message,
      problems: apiError.details?.problems || [],
      status: apiError.status,
    });
    setSaveState('failed');
  };

  const switchActiveMap = async (mapId: string) => {
    if (mutationInFlight.current) return;
    if (activeMap && activeMap._id === mapId) return;
    mutationInFlight.current = true;
    setSaveState('saving');
    setFailure(null);
    try {
      const next = await fetchAdminMindmapSnapshot(mapId);
      applySnapshot(next, { resetSelection: true });
      syncMapQueryParam(mapId);
      setSaveState('saved');
      setMobilePane('outline');
    } catch (error) {
      recordFailure(error, '切换公共导图失败');
    } finally {
      mutationInFlight.current = false;
    }
  };

  const refreshActiveSnapshot = useCallback(async () => {
    if (!activeMap) return;
    try {
      const fresh = await fetchAdminMindmapSnapshot(activeMap._id);
      applySnapshot(fresh);
      setProblemRefreshToken((v) => v + 1);
    } catch (error) {
      recordFailure(error, '刷新公共导图快照失败');
    }
  }, [activeMap, applySnapshot]);

  const runNodeMutation = async (
    operation: 'create' | 'update' | 'move' | 'delete',
    payload: Record<string, unknown>,
  ): Promise<AdminMindmapSnapshot | null> => {
    if (!activeMap || mutationInFlight.current) return null;
    mutationInFlight.current = true;
    setSaveState('saving');
    setFailure(null);
    try {
      const next = await mutateAdminNode(operation, {
        ...payload,
        mapId: activeMap._id,
        expectedMapUpdatedAt: activeMap.updatedAt,
      });
      applySnapshot(next);
      setSaveState('saved');
      setSavedAt(new Date());
      return next;
    } catch (error) {
      recordFailure(error, '节点操作失败');
      return null;
    } finally {
      mutationInFlight.current = false;
    }
  };

  const createPublicMap = async (input: {
    title: string;
    description: string;
    layoutDirection: MindmapLayoutDirection;
    publicVisibility: PublicMindmapVisibility;
    ownerUid: number | null;
  }): Promise<boolean> => {
    if (mutationInFlight.current) return false;
    mutationInFlight.current = true;
    setSaveState('saving');
    setFailure(null);
    try {
      const next = await mutateAdminMap('create', {
        title: input.title,
        ...(input.description.trim() ? { description: input.description.trim() } : {}),
        layoutDirection: input.layoutDirection,
        publicVisibility: input.publicVisibility,
        ownerUid: input.ownerUid,
      });
      applySnapshot(next, { resetSelection: true });
      syncMapQueryParam(next.activeMap?._id ?? null);
      setCreateMapOpen(false);
      setSaveState('saved');
      setSavedAt(new Date());
      toast.success('已创建公共导图');
      return true;
    } catch (error) {
      recordFailure(error, '创建公共导图失败');
      return false;
    } finally {
      mutationInFlight.current = false;
    }
  };

  const updatePublicMap = async (fields: {
    title: string;
    description: string;
    layoutDirection: MindmapLayoutDirection;
    publicVisibility: PublicMindmapVisibility;
    ownerUid: number | null;
  }): Promise<boolean> => {
    if (!activeMap || mutationInFlight.current) return false;
    mutationInFlight.current = true;
    setSaveState('saving');
    setFailure(null);
    try {
      const next = await mutateAdminMap('update', {
        mapId: activeMap._id,
        expectedUpdatedAt: activeMap.updatedAt,
        fields: {
          title: fields.title.trim(),
          description: fields.description.trim(),
          layoutDirection: fields.layoutDirection,
          publicVisibility: fields.publicVisibility,
          ownerUid: fields.ownerUid,
        },
      });
      applySnapshot(next);
      setMapSettingsOpen(false);
      setSaveState('saved');
      setSavedAt(new Date());
      toast.success('已更新公共导图属性');
      return true;
    } catch (error) {
      recordFailure(error, '保存公共导图属性失败');
      return false;
    } finally {
      mutationInFlight.current = false;
    }
  };

  const deletePublicMap = async () => {
    if (!activeMap || mutationInFlight.current) return;
    mutationInFlight.current = true;
    setSaveState('saving');
    setFailure(null);
    try {
      const next = await mutateAdminMap('delete', {
        mapId: activeMap._id,
        expectedUpdatedAt: activeMap.updatedAt,
      });
      applySnapshot(next, { resetSelection: true });
      syncMapQueryParam(next.activeMap?._id ?? null);
      setDeleteMapOpen(false);
      setSaveState('saved');
      setSavedAt(new Date());
      toast.success('已删除公共导图');
    } catch (error) {
      recordFailure(error, '删除公共导图失败');
    } finally {
      mutationInFlight.current = false;
    }
  };

  const reorderMap = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= snapshot.maps.length || mutationInFlight.current) return;
    const ordered = snapshot.maps.map((map) => map._id);
    const [moved] = ordered.splice(index, 1);
    if (!moved) return;
    ordered.splice(target, 0, moved);
    mutationInFlight.current = true;
    setSaveState('saving');
    setFailure(null);
    try {
      const next = await mutateAdminMap('reorder', { orderedMapIds: ordered });
      applySnapshot(next);
      setSaveState('saved');
      setSavedAt(new Date());
    } catch (error) {
      recordFailure(error, '排序公共导图失败');
    } finally {
      mutationInFlight.current = false;
    }
  };

  const performMove = async (node: MindmapNode, move: PlannedMove, layoutSide?: 'left' | 'right') => {
    const parent = byId.get(move.newParentId);
    if (!parent) {
      setFailure({ message: '目标父节点不在当前快照中，请刷新页面', problems: [], status: 409 });
      setSaveState('failed');
      return;
    }
    const next = await runNodeMutation('move', {
      id: node._id,
      newParentId: parent._id,
      targetIndex: move.targetIndex,
      ...(layoutSide ? { layoutSide } : {}),
      expectedUpdatedAt: node.updatedAt,
      expectedParentUpdatedAt: parent.updatedAt,
    });
    if (next) {
      setExpanded((current) => (current.has(parent._id) ? current : new Set(current).add(parent._id)));
      setSelectedId(node._id);
    }
  };

  const openCreateChild = (node: MindmapNode) => setCreateNodeRequest({ parent: node, kind: 'child' });
  const openCreateSibling = (node: MindmapNode) => {
    if (!node.parentId) return;
    const parent = byId.get(node.parentId);
    if (parent) setCreateNodeRequest({ parent, kind: 'sibling' });
  };

  const createNode = async (input: { topic: string; description: string; color: string }): Promise<boolean> => {
    if (!createNodeRequest) return false;
    const before = new Set(snapshot.nodes.map((node) => node._id));
    const next = await runNodeMutation('create', {
      parentId: createNodeRequest.parent._id,
      expectedParentUpdatedAt: createNodeRequest.parent.updatedAt,
      topic: input.topic,
      description: input.description,
      color: input.color,
      tags: [],
    });
    if (!next) return false;
    const created = next.nodes.find((node) => !before.has(node._id));
    setCreateNodeRequest(null);
    setExpanded((current) =>
      current.has(createNodeRequest.parent._id) ? current : new Set(current).add(createNodeRequest.parent._id),
    );
    if (created) setSelectedId(created._id);
    return true;
  };

  const deleteNode = async () => {
    if (!deleteNodeRequest) return;
    const parentId = deleteNodeRequest.parentId;
    const next = await runNodeMutation('delete', {
      id: deleteNodeRequest._id,
      expectedUpdatedAt: deleteNodeRequest.updatedAt,
    });
    if (!next) return;
    setDeleteNodeRequest(null);
    setSelectedId(
      parentId && next.nodes.some((node) => node._id === parentId) ? parentId : next.activeMap?.rootNodeId ?? null,
    );
  };

  const moveSide = (node: MindmapNode, side: 'left' | 'right') => {
    if (!node.parentId) return;
    const index = siblingIndex(snapshot.nodes, node);
    void performMove(node, { newParentId: node.parentId, targetIndex: Math.max(index, 0) }, side);
  };

  const publicMapHref =
    activeMap && activeMap.publicVisibility === 'public'
      ? domainPath(`/mindmap?map=${encodeURIComponent(activeMap._id)}`)
      : domainPath('/mindmap');

  return (
    <ReactFlowProvider>
      <Workspace className="flex w-full min-w-0 flex-col xl:overflow-hidden">
        <div
          role="note"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning-line bg-warning-soft px-3 py-1.5 text-xs text-fg"
        >
          <span>全站公共知识导图管理台：修改将影响全站规范标签、公开导图与教师组卷公共树。</span>
          {canManageVirtualAccounts ? (
            <a
              href={domainPath('/admin/accounts?accountType=virtual')}
              className="inline-flex items-center gap-1 font-medium text-brand-fg hover:underline"
            >
              管理虚拟账号
              <ExternalLink className="size-3" />
            </a>
          ) : null}
        </div>

        <Toolbar className="h-auto min-h-10 w-full min-w-0 shrink-0 flex-wrap items-center border-b border-line bg-surface px-2 md:h-10 md:flex-nowrap">
          <span className="shrink-0 truncate text-sm font-semibold text-fg">公共导图管理</span>
          {activeMap ? (
            <>
              <span className="hidden text-fg-subtle sm:inline">/</span>
              <span className="min-w-0 truncate text-sm font-medium text-fg">{activeMap.title}</span>
              {visibilityBadge(activeMap.publicVisibility)}
              <Badge variant="outline" size="sm" className="hidden shrink-0 sm:inline-flex">
                <span className="tabular">{snapshot.nodes.length}</span> 节点
              </Badge>
              <SimpleSelect
                ariaLabel="布局方向"
                value={quickLayoutDraft}
                disabled={busy}
                onValueChange={(value) => {
                  if (value === 'RIGHT' || value === 'DOWN') setQuickLayoutDraft(value);
                }}
                options={LAYOUT_OPTIONS}
                size="sm"
                className="w-36 shrink-0"
              />
            </>
          ) : null}

          <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-2">
            <Button asChild variant="ghost" size="sm" iconOnly>
              <a href={domainPath('/mindmap')} aria-label="返回公开导图">
                <ChevronLeft />
              </a>
            </Button>
            {activeMap && layoutDirty ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void updatePublicMap({
                    title: activeMap.title,
                    description: activeMap.description ?? '',
                    layoutDirection: quickLayoutDraft,
                    publicVisibility: activeMap.publicVisibility,
                    ownerUid: activeMap.ownerUid,
                  })
                }
              >
                保存设置
              </Button>
            ) : null}
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => setCreateMapOpen(true)}>
              <Plus /> 新建公共导图
            </Button>
            {activeMap ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setMapSettingsOpen(true)}
              >
                <Settings2 /> 属性与发布
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" asChild className="hidden xl:inline-flex">
              <a href={publicMapHref}>
                <Eye /> 查看公开页
              </a>
            </Button>
            <Menu
              label="更多操作"
              trigger={(props) => (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label="更多操作"
                  className="xl:hidden"
                  {...props}
                >
                  <MoreHorizontal />
                </Button>
              )}
              items={[
                {
                  label: '查看公开页',
                  icon: <Eye />,
                  href: publicMapHref,
                },
              ]}
            />
            <SaveStatus state={saveState} savedAt={savedAt} />
          </div>
        </Toolbar>

        {snapshot.staleMapId ? (
          <div className="shrink-0 border-b border-line px-3 py-2">
            <Alert tone="info">链接中指定的公共导图已不存在，已为你切换到当前可用导图。</Alert>
          </div>
        ) : null}

        {failure ? (
          <div
            role="alert"
            className="flex min-w-0 shrink-0 items-start gap-2 border-b border-danger-line bg-danger-soft px-3 py-2 text-sm text-fg"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-danger-fg" />
            <div className="min-w-0 flex-1">
              <p>{failure.message}</p>
              {failure.problems.length ? (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {failure.problems.map((problem) => (
                    <a
                      key={`${problem.domainId}:${problem.docId}`}
                      href={mindmapProblemHref(problem)}
                      className="block min-h-10 w-full min-w-0 max-w-full whitespace-normal break-words py-2 text-xs text-brand-fg underline-offset-4 hover:underline"
                    >
                      {problem.pid} · {problem.title}
                    </a>
                  ))}
                </div>
              ) : null}
              {failure.status === 409 || failure.status >= 500 ? (
                <div className="mt-2">
                  <Button type="button" variant="secondary" size="sm" onClick={() => window.location.reload()}>
                    刷新最新导图
                  </Button>
                </div>
              ) : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="关闭错误提示"
              onClick={() => setFailure(null)}
            >
              <X />
            </Button>
          </div>
        ) : null}

        <div className="sticky top-0 z-20 shrink-0 border-b border-line bg-surface xl:hidden">
          <MiniTabs
            value={mobilePane}
            onValueChange={(value) => setMobilePane(value as MobilePane)}
            size="md"
            fullWidth
            aria-label="公共导图管理面板"
            items={[
              { value: 'maps', label: '导图列表' },
              { value: 'outline', label: '大纲' },
              { value: 'preview', label: '预览' },
              { value: 'inspector', label: '检查器' },
            ]}
          />
        </div>

        {/* ds-allow DS004: 四栏管理工作区精确列轨，Tailwind 间距档无法表达 15rem / 16rem / 20rem 组合 */}
        <main
          aria-label="导图管理工作区"
          className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden xl:grid-cols-[15rem_16rem_minmax(16rem,1fr)_20rem]"
        >
          <aside
            data-mindmap-maps="list"
            aria-label="公共导图列表"
            className={cn(
              'min-h-0 min-w-0 overflow-hidden border-b border-line bg-surface-sunken xl:border-r xl:border-b-0',
              mobilePane === 'maps' ? 'flex flex-col' : 'hidden xl:flex xl:flex-col',
            )}
          >
            <div className="flex shrink-0 flex-col gap-2 border-b border-line-subtle p-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-fg">公共导图</h2>
                <span className="text-xs text-fg-subtle tabular">{snapshot.maps.length} 张</span>
              </div>
              <SimpleSelect
                ariaLabel="按可见性筛选公共导图"
                value={visibilityFilter}
                onValueChange={(value) => setVisibilityFilter(value as 'all' | PublicMindmapVisibility)}
                options={[
                  { value: 'all', label: '全部状态' },
                  { value: 'public', label: '全站公开' },
                  { value: 'teachers_only', label: '仅教师组卷' },
                  { value: 'draft', label: '草稿' },
                ]}
                size="sm"
              />
            </div>
            <ScrollArea className="min-h-0 flex-1">
              {filteredMaps.length ? (
                <ul className="divide-y divide-line-subtle">
                  {filteredMaps.map((map) => {
                    const isActive = activeMap?._id === map._id;
                    const fullIndex = snapshot.maps.findIndex((item) => item._id === map._id);
                    return (
                      <li
                        key={map._id}
                        className={cn(
                          'flex items-start gap-1 border-l-2 px-2.5 py-2.5 transition-colors',
                          isActive ? 'border-l-brand bg-brand-soft' : 'border-l-transparent hover:bg-surface-hover',
                        )}
                      >
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-auto min-w-0 flex-1 flex-col items-start justify-start gap-1 px-1 py-0.5 text-left"
                          disabled={busy}
                          onClick={() => void switchActiveMap(map._id)}
                        >
                          <span className="w-full truncate text-sm font-medium text-fg">{map.title}</span>
                          <span className="flex flex-wrap items-center gap-1.5">
                            {visibilityBadge(map.publicVisibility)}
                            <span className="truncate text-2xs text-fg-subtle">
                              {map.virtualOwner ? map.virtualOwner.uname : '平台公共'}
                            </span>
                          </span>
                        </Button>
                        {visibilityFilter === 'all' ? (
                          <div className="flex shrink-0 flex-col gap-0.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              iconOnly
                              disabled={busy || fullIndex <= 0}
                              aria-label={`上移导图 ${map.title}`}
                              onClick={() => void reorderMap(fullIndex, -1)}
                            >
                              <ArrowUp />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              iconOnly
                              disabled={busy || fullIndex < 0 || fullIndex >= snapshot.maps.length - 1}
                              aria-label={`下移导图 ${map.title}`}
                              onClick={() => void reorderMap(fullIndex, 1)}
                            >
                              <ArrowDown />
                            </Button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="px-4 py-10 text-center text-xs text-fg-subtle">
                  {snapshot.maps.length ? '当前状态下没有公共导图' : '暂无公共导图，点击上方「新建公共导图」创建。'}
                </div>
              )}
            </ScrollArea>
          </aside>

          {activeMap ? (
            <>
              <aside
                data-mindmap-panel="outline"
                aria-label="结构大纲"
                className={cn(
                  'min-h-0 min-w-0 overflow-hidden border-b border-line xl:border-r xl:border-b-0',
                  mobilePane === 'outline' ? 'flex flex-col' : 'hidden xl:flex xl:flex-col',
                )}
              >
                <MindmapOutline
                  nodes={snapshot.nodes}
                  rootId={activeMap.rootNodeId}
                  selectedId={selectedId}
                  expanded={expanded}
                  referenceCounts={snapshot.referenceCounts}
                  busy={busy}
                  onSelect={(id) => selectNode(id)}
                  onExpandedChange={setExpanded}
                  onMove={(node, move) => void performMove(node, move)}
                  onCreateChild={openCreateChild}
                  onCreateSibling={openCreateSibling}
                  onDelete={setDeleteNodeRequest}
                />
              </aside>

              <section
                data-mindmap-panel="preview"
                aria-label="实时预览"
                className={cn(
                  'relative min-h-0 min-w-0 overflow-hidden border-b border-line xl:border-r xl:border-b-0',
                  mobilePane === 'preview' ? 'flex flex-col' : 'hidden xl:flex xl:flex-col',
                )}
              >
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-fg">{selected ? selected.topic : '实时预览'}</p>
                    <p className="truncate text-xs text-fg-subtle">
                      {selected
                        ? nodePath(snapshot.nodes, selected._id)
                            .map((node) => node.topic)
                            .join(' / ')
                        : '选择节点查看路径'}
                    </p>
                  </div>
                  <Badge variant="outline" size="sm" className="shrink-0">
                    自动布局
                  </Badge>
                </div>
                <div className="min-h-0 flex-1 p-2">
                  <div data-mindmap-canvas className="h-full overflow-hidden bg-surface-sunken">
                    <MindmapCanvas
                      nodes={snapshot.nodes}
                      config={activeMap}
                      selectedId={selectedId}
                      onSelect={(id) => {
                        selectNode(id);
                        if (id) setMobilePane('inspector');
                      }}
                      collapsed={previewCollapsed}
                      onCollapsedChange={setPreviewCollapsed}
                    />
                  </div>
                </div>
              </section>

              <aside
                data-mindmap-panel="inspector"
                aria-label="节点检查器"
                className={cn(
                  'min-h-0 min-w-0 overflow-hidden border-b border-line xl:border-b-0',
                  mobilePane === 'inspector' ? 'flex flex-col' : 'hidden xl:flex xl:flex-col',
                )}
              >
                <MindmapInspector
                  key={activeMap._id}
                  mapId={activeMap._id}
                  node={selected}
                  nodes={snapshot.nodes}
                  rootId={activeMap.rootNodeId}
                  layoutDirection={activeMap.layoutDirection}
                  referenceCount={selected ? snapshot.referenceCounts[selected._id] || 0 : 0}
                  busy={busy}
                  problemRefreshToken={problemRefreshToken}
                  onSave={async (node, fields) => {
                    await runNodeMutation('update', { id: node._id, expectedUpdatedAt: node.updatedAt, fields });
                  }}
                  onMoveSide={moveSide}
                  onCreateChild={openCreateChild}
                  onCreateSibling={openCreateSibling}
                  onDelete={setDeleteNodeRequest}
                  onOpenMigrate={(node) => setMigrateSourceNode(node)}
                  onProblemsChanged={refreshActiveSnapshot}
                  onDirtyChange={setInspectorDirty}
                />
              </aside>
            </>
          ) : (
            <section className="col-span-1 grid min-h-0 flex-1 place-items-center overflow-y-auto xl:col-span-3">
              <EmptyState
                icon={<Network />}
                title="还没有公共知识导图"
                description="创建第一张全站公共知识导图，设置三态可见性与归属虚拟账号。"
                action={(
                  <Button type="button" variant="primary" onClick={() => setCreateMapOpen(true)}>
                    <Plus /> 新建公共导图
                  </Button>
                )}
              />
            </section>
          )}
        </main>
      </Workspace>

      {guardDialog}

      <CreatePublicMapDialog
        open={createMapOpen}
        virtualAccounts={snapshot.virtualAccounts}
        canManageVirtualAccounts={canManageVirtualAccounts}
        busy={busy}
        onOpenChange={setCreateMapOpen}
        onSubmit={createPublicMap}
      />

      {activeMap ? (
        <PublicMapSettingsDialog
          key={`${activeMap._id}:${activeMap.updatedAt}`}
          open={mapSettingsOpen}
          map={activeMap}
          virtualAccounts={snapshot.virtualAccounts}
          canManageVirtualAccounts={canManageVirtualAccounts}
          busy={busy}
          onOpenChange={setMapSettingsOpen}
          onSubmit={updatePublicMap}
          onRequestDelete={() => {
            setMapSettingsOpen(false);
            setDeleteMapOpen(true);
          }}
        />
      ) : null}

      <DeletePublicMapDialog
        open={deleteMapOpen}
        map={activeMap}
        busy={busy}
        onClose={() => setDeleteMapOpen(false)}
        onConfirm={deletePublicMap}
      />

      <CreateNodeDialog
        request={createNodeRequest}
        busy={busy}
        onClose={() => setCreateNodeRequest(null)}
        onSubmit={createNode}
      />

      <DeleteNodeDialog
        node={deleteNodeRequest}
        childCount={deleteNodeRequest ? (byParent.get(deleteNodeRequest._id) || []).length : 0}
        referenceCount={deleteNodeRequest ? snapshot.referenceCounts[deleteNodeRequest._id] || 0 : 0}
        busy={busy}
        onClose={() => setDeleteNodeRequest(null)}
        onConfirm={deleteNode}
      />

      {activeMap && migrateSourceNode ? (
        <MigrateNodeProblemsDialog
          open
          sourceMap={activeMap}
          sourceNode={migrateSourceNode}
          sourceNodes={snapshot.nodes}
          sourceReferenceCount={snapshot.referenceCounts[migrateSourceNode._id] || 0}
          allMaps={snapshot.maps}
          onClose={() => setMigrateSourceNode(null)}
          onMigrated={async () => {
            setMigrateSourceNode(null);
            await refreshActiveSnapshot();
          }}
        />
      ) : null}
    </ReactFlowProvider>
  );
}

function SaveStatus({ state, savedAt }: { state: SaveState; savedAt: Date | null }) {
  if (state === 'saving') {
    return (
      <Badge tone="info" size="sm" className="shrink-0">
        <Spinner className="size-3.5" /> 保存中
      </Badge>
    );
  }
  if (state === 'failed') {
    return (
      <Badge tone="danger" size="sm" className="shrink-0">
        <AlertCircle className="size-3.5" /> 保存失败
      </Badge>
    );
  }
  return (
    <Badge tone="success" size="sm" className="shrink-0">
      {savedAt ? <Check className="size-3.5" /> : <StatusDot tone="success" />}
      {savedAt ? `已保存 ${savedAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '已同步'}
    </Badge>
  );
}

function VisibilityRadioSelector({
  idPrefix,
  value,
  disabled,
  onChange,
}: {
  idPrefix: string;
  value: PublicMindmapVisibility;
  disabled: boolean;
  onChange: (next: PublicMindmapVisibility) => void;
}) {
  const labelId = `${idPrefix}-visibility-label`;
  const groupName = `${idPrefix}-visibility`;
  return (
    <div className="flex flex-col gap-2">
      <span id={labelId} className="text-sm font-medium text-fg">
        可见性状态
      </span>
      <RadioGroup aria-labelledby={labelId}>
        {VISIBILITY_ORDER.map((option) => {
          const meta = VISIBILITY_META[option];
          const checked = value === option;
          const inputId = `${idPrefix}-vis-${option}`;
          return (
            <RadioGroupItem
              key={option}
              id={inputId}
              name={groupName}
              value={option}
              checked={checked}
              disabled={disabled}
              onChange={() => onChange(option)}
              label={<span className="font-medium">{meta.label}</span>}
              description={<span>{meta.description}</span>}
              wrapperClassName={
                checked
                  ? 'w-full rounded-md border border-brand bg-brand-soft p-2.5 transition-colors'
                  : 'w-full rounded-md border border-line bg-surface p-2.5 transition-colors hover:bg-surface-hover'
              }
            />
          );
        })}
      </RadioGroup>
    </div>
  );
}

function CreatePublicMapDialog({
  open,
  virtualAccounts,
  canManageVirtualAccounts,
  busy,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  virtualAccounts: readonly VirtualAccountSummary[];
  canManageVirtualAccounts: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: {
    title: string;
    description: string;
    layoutDirection: MindmapLayoutDirection;
    publicVisibility: PublicMindmapVisibility;
    ownerUid: number | null;
  }) => Promise<boolean>;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [layoutDirection, setLayoutDirection] = useState<MindmapLayoutDirection>('RIGHT');
  const [publicVisibility, setPublicVisibility] = useState<PublicMindmapVisibility>('draft');
  const [ownerUid, setOwnerUid] = useState('');

  const close = () => {
    if (busy) return;
    setTitle('');
    setDescription('');
    setLayoutDirection('RIGHT');
    setPublicVisibility('draft');
    setOwnerUid('');
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle>新建公共导图</DialogTitle>
          <DialogDescription>公共导图全站共享，默认以草稿创建，完善节点后可发布为仅教师组卷或全站公开。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="导图名称" htmlFor="create-public-map-title" required>
            <Input
              id="create-public-map-title"
              value={title}
              maxLength={100}
              autoFocus
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：算法与数据结构"
            />
          </FormField>
          <FormField label="简介（可选）" htmlFor="create-public-map-desc">
            <Textarea
              id="create-public-map-desc"
              value={description}
              maxLength={2000}
              rows={2}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </FormField>
          <FormField label="布局方向">
            <SimpleSelect
              ariaLabel="新建公共导图布局方向"
              value={layoutDirection}
              disabled={busy}
              onValueChange={(value) => {
                if (value === 'RIGHT' || value === 'DOWN') setLayoutDirection(value);
              }}
              options={LAYOUT_OPTIONS}
            />
          </FormField>
          <VisibilityRadioSelector
            idPrefix="create-map"
            value={publicVisibility}
            disabled={busy}
            onChange={setPublicVisibility}
          />
          <FormField
            label="归属虚拟账号（课程组）"
            hint="仅用于标识归属课程组与对外筛选，不赋予登录或编辑权限。"
          >
            <div className="flex items-center gap-2">
              <SimpleSelect
                ariaLabel="归属虚拟账号"
                value={ownerUid}
                disabled={busy}
                onValueChange={setOwnerUid}
                options={ownerOptionsFor(virtualAccounts, null)}
                className="min-w-0 flex-1"
              />
              {canManageVirtualAccounts ? (
                <Button asChild variant="ghost" size="sm" className="shrink-0">
                  <a href={domainPath('/admin/accounts?accountType=virtual')} target="_blank" rel="noreferrer">
                    管理虚拟账号
                  </a>
                </Button>
              ) : null}
            </div>
          </FormField>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !title.trim()}
            onClick={async () => {
              const ok = await onSubmit({
                title: title.trim(),
                description,
                layoutDirection,
                publicVisibility,
                ownerUid: parseOwnerSelection(ownerUid),
              });
              if (ok) {
                setTitle('');
                setDescription('');
                setLayoutDirection('RIGHT');
                setPublicVisibility('draft');
                setOwnerUid('');
              }
            }}
          >
            {busy ? <Spinner /> : <Plus />} 创建公共导图
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PublicMapSettingsDialog({
  open,
  map,
  virtualAccounts,
  canManageVirtualAccounts,
  busy,
  onOpenChange,
  onSubmit,
  onRequestDelete,
}: {
  open: boolean;
  map: PublicMindmap;
  virtualAccounts: readonly VirtualAccountSummary[];
  canManageVirtualAccounts: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (fields: {
    title: string;
    description: string;
    layoutDirection: MindmapLayoutDirection;
    publicVisibility: PublicMindmapVisibility;
    ownerUid: number | null;
  }) => Promise<boolean>;
  onRequestDelete: () => void;
}) {
  const [title, setTitle] = useState(map.title);
  const [description, setDescription] = useState(map.description ?? '');
  const [layoutDirection, setLayoutDirection] = useState<MindmapLayoutDirection>(map.layoutDirection);
  const [publicVisibility, setPublicVisibility] = useState<PublicMindmapVisibility>(map.publicVisibility);
  const [ownerUid, setOwnerUid] = useState(map.ownerUid === null ? '' : String(map.ownerUid));

  const close = () => {
    if (busy) return;
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle>公共导图属性与发布</DialogTitle>
          <DialogDescription>调整「{map.title}」的元数据、三态可见性与归属虚拟账号。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="导图名称" htmlFor="edit-public-map-title" required>
            <Input
              id="edit-public-map-title"
              value={title}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </FormField>
          <FormField label="简介" htmlFor="edit-public-map-desc">
            <Textarea
              id="edit-public-map-desc"
              value={description}
              maxLength={2000}
              rows={2}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </FormField>
          <FormField label="布局方向">
            <SimpleSelect
              ariaLabel="编辑公共导图布局方向"
              value={layoutDirection}
              disabled={busy}
              onValueChange={(value) => {
                if (value === 'RIGHT' || value === 'DOWN') setLayoutDirection(value);
              }}
              options={LAYOUT_OPTIONS}
            />
          </FormField>
          <VisibilityRadioSelector
            idPrefix="edit-map"
            value={publicVisibility}
            disabled={busy}
            onChange={setPublicVisibility}
          />
          {map.publicVisibility !== 'draft' && publicVisibility === 'draft' ? (
            <Alert tone="warning">
              降级回草稿会阻断任何仅挂载在本图上的公开题或学校题库题；若触发冲突请先批量迁移节点题目。
            </Alert>
          ) : null}
          <FormField label="归属虚拟账号（课程组）">
            <div className="flex items-center gap-2">
              <SimpleSelect
                ariaLabel="归属虚拟账号"
                value={ownerUid}
                disabled={busy}
                onValueChange={setOwnerUid}
                options={ownerOptionsFor(virtualAccounts, map.ownerUid)}
                className="min-w-0 flex-1"
              />
              {canManageVirtualAccounts ? (
                <Button asChild variant="ghost" size="sm" className="shrink-0">
                  <a href={domainPath('/admin/accounts?accountType=virtual')} target="_blank" rel="noreferrer">
                    管理虚拟账号
                  </a>
                </Button>
              ) : null}
            </div>
          </FormField>
          <Alert
            tone="danger"
            title="删除公共导图"
            action={(
              <Button type="button" variant="danger-soft" size="sm" disabled={busy} onClick={onRequestDelete}>
                <Trash2 /> 删除导图
              </Button>
            )}
          >
            仅当此公共导图未被任何课程绑定，且不存在仅挂载于此图的公开/学校题库题时才可删除。
          </Alert>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !title.trim()}
            onClick={() =>
              void onSubmit({
                title,
                description,
                layoutDirection,
                publicVisibility,
                ownerUid: parseOwnerSelection(ownerUid),
              })
            }
          >
            {busy ? <Spinner /> : <Check />} 保存设置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeletePublicMapDialog({
  open,
  map,
  busy,
  onClose,
  onConfirm,
}: {
  open: boolean;
  map: PublicMindmap | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  return (
    <Dialog open={open && !!map} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent size="sm" onClose={busy ? undefined : onClose}>
        <DialogHeader>
          <DialogTitle>删除公共导图「{map?.title}」？</DialogTitle>
        </DialogHeader>
        <DialogBody className="text-sm text-fg-muted">
          将删除此公共导图及其全部节点，不会删除题目本身。若仍有课程绑定或受保护题目引用，服务端将拒绝删除。
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="button" variant="danger" disabled={busy} onClick={() => void onConfirm()}>
            {busy ? <Spinner /> : <Trash2 />} 确认删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateNodeDialog({
  request,
  busy,
  onClose,
  onSubmit,
}: {
  request: { parent: MindmapNode; kind: 'child' | 'sibling' } | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (input: { topic: string; description: string; color: string }) => Promise<boolean>;
}) {
  const [topic, setTopic] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState('gray');
  const close = () => {
    if (busy) return;
    setTopic('');
    setDescription('');
    setColor('gray');
    onClose();
  };
  return (
    <Dialog open={!!request} onOpenChange={(open) => !open && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle>{request?.kind === 'child' ? '新增子节点' : '新增同级节点'}</DialogTitle>
          <DialogDescription>将添加到「{request?.parent.topic}」下方，保存后立即进入公共树结构。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="名称" htmlFor="create-mindmap-topic">
            <Input
              id="create-mindmap-topic"
              value={topic}
              maxLength={100}
              autoFocus
              onChange={(event) => setTopic(event.target.value)}
              className="h-10"
            />
          </FormField>
          <FormField label="说明（可选）" htmlFor="create-mindmap-description">
            <Textarea
              id="create-mindmap-description"
              value={description}
              maxLength={2000}
              rows={3}
              onChange={(event) => setDescription(event.target.value)}
            />
          </FormField>
          <FormField label="颜色">
            <SimpleSelect
              ariaLabel="新节点颜色"
              value={color}
              onValueChange={setColor}
              options={COLOR_OPTIONS}
              contentClassName="[&_[role=option]]:min-h-10"
            />
          </FormField>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={close} disabled={busy}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !topic.trim()}
            onClick={async () => {
              const created = await onSubmit({ topic, description, color });
              if (created) {
                setTopic('');
                setDescription('');
                setColor('gray');
              }
            }}
          >
            {busy ? <Spinner /> : <Plus />} 创建节点
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteNodeDialog({
  node,
  childCount,
  referenceCount,
  busy,
  onClose,
  onConfirm,
}: {
  node: MindmapNode | null;
  childCount: number;
  referenceCount: number;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const blocked = childCount > 0 || referenceCount > 0;
  return (
    <Dialog open={!!node} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent size="md" onClose={busy ? undefined : onClose}>
        <DialogHeader>
          <DialogTitle>删除「{node?.topic}」？</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 text-sm">
          {blocked ? (
            <Alert tone="warning">
              当前不能删除：{childCount > 0 ? `仍有 ${childCount} 个子节点` : ''}
              {childCount > 0 && referenceCount > 0 ? '；' : ''}
              {referenceCount > 0 ? `仍被 ${referenceCount} 道公开/学校题库题引用，请先批量迁移题目` : ''}。
            </Alert>
          ) : (
            <p className="text-fg-muted">该操作只删除这个叶子节点，不会删除任何题目。删除后无法撤销。</p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="button" variant="danger" disabled={busy || blocked} onClick={() => void onConfirm()}>
            {busy ? <Spinner /> : <Trash2 />} 确认删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MigrateNodeProblemsDialog({
  open,
  sourceMap,
  sourceNode,
  sourceNodes,
  sourceReferenceCount,
  allMaps,
  onClose,
  onMigrated,
}: {
  open: boolean;
  sourceMap: PublicMindmap;
  sourceNode: MindmapNode;
  sourceNodes: MindmapNode[];
  sourceReferenceCount: number;
  allMaps: PublicMindmap[];
  onClose: () => void;
  onMigrated: () => Promise<void>;
}) {
  const [targetMapId, setTargetMapId] = useState(sourceMap._id);
  const [targetNodes, setTargetNodes] = useState<MindmapNode[]>(sourceNodes);
  const [loadingNodes, setLoadingNodes] = useState(false);
  const [targetNodeId, setTargetNodeId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targetMap = allMaps.find((item) => item._id === targetMapId) ?? null;

  useEffect(() => {
    setTargetNodeId('');
    setError(null);
    if (targetMapId === sourceMap._id) {
      setTargetNodes(sourceNodes);
      setLoadingNodes(false);
      return undefined;
    }
    let cancelled = false;
    setLoadingNodes(true);
    void fetchAdminMindmapSnapshot(targetMapId)
      .then((snap) => {
        if (!cancelled) setTargetNodes(snap.nodes);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setTargetNodes([]);
          setError(cause instanceof Error ? cause.message : '目标导图节点加载失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingNodes(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sourceMap._id, sourceNodes, targetMapId]);

  const targetNodeOptions = useMemo(() => {
    const rootId = targetMap?.rootNodeId ?? null;
    return targetNodes
      .filter((node) => node._id !== rootId && node._id !== sourceNode._id)
      .map((node) => {
        const pathLabel = nodePath(targetNodes, node._id)
          .filter((item) => item._id !== rootId)
          .map((item) => item.topic)
          .join(' / ');
        return { value: node._id, label: pathLabel || node.topic };
      });
  }, [sourceNode._id, targetMap?.rootNodeId, targetNodes]);

  const sourcePathText = useMemo(
    () =>
      nodePath(sourceNodes, sourceNode._id)
        .filter((item) => item._id !== sourceMap.rootNodeId)
        .map((item) => item.topic)
        .join(' / '),
    [sourceMap.rootNodeId, sourceNode._id, sourceNodes],
  );

  const handleConfirm = async () => {
    if (!targetNodeId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await migrateAdminNodeProblems({
        fromNodeId: sourceNode._id,
        toNodeId: targetNodeId,
      });
      toast.success(`已迁移 ${result.migratedCount} 道题目，规范标签已同步重算`);
      await onMigrated();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '批量迁移题目失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !submitting && onClose()}>
      <DialogContent size="md" onClose={submitting ? undefined : onClose}>
        <DialogHeader>
          <DialogTitle>批量迁移公共节点题目</DialogTitle>
          <DialogDescription>
            将源节点下全部规范挂载题目原子迁移至目标公共节点，并自动重算全局规范标签（保留非导图标签）。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <div className="rounded-md border border-line bg-surface-sunken px-3 py-2.5 text-sm">
            <p className="text-xs text-fg-subtle">源节点（受保护引用：{sourceReferenceCount} 道）</p>
            <p className="mt-0.5 font-medium text-fg">
              {sourceMap.title} / {sourcePathText || sourceNode.topic}
            </p>
          </div>
          <FormField label="目标公共导图">
            <SimpleSelect
              ariaLabel="目标公共导图"
              value={targetMapId}
              disabled={submitting}
              onValueChange={setTargetMapId}
              options={allMaps.map((map) => ({
                value: map._id,
                label: map.title,
                hint: VISIBILITY_META[map.publicVisibility].label,
              }))}
            />
          </FormField>
          {targetMap?.publicVisibility === 'draft' ? (
            <Alert tone="warning">
              目标导图当前为草稿状态。如果源节点下存在仅依赖本节点的公开题或学校题库题，服务端将拒绝迁移到草稿图。
            </Alert>
          ) : null}
          <FormField label="目标公共节点">
            {loadingNodes ? (
              <p className="py-2 text-xs text-fg-subtle">正在加载目标导图节点…</p>
            ) : (
              <SimpleSelect
                ariaLabel="目标公共节点"
                value={targetNodeId}
                disabled={submitting || targetNodeOptions.length === 0}
                onValueChange={setTargetNodeId}
                placeholder={targetNodeOptions.length ? '选择目标节点' : '该导图下暂无可选非根节点'}
                options={targetNodeOptions}
                contentClassName="[&_[role=option]]:min-h-10"
              />
            )}
          </FormField>
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={submitting || !targetNodeId}
            onClick={() => void handleConfirm()}
          >
            {submitting ? <Spinner /> : <ArrowRightLeft />} 确认批量迁移
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
