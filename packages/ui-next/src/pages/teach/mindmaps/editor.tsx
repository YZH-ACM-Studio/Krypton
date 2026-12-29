import { isRecord } from '@hydrooj/common';
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ReactFlowProvider } from '@xyflow/react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Check,
  Copy,
  ExternalLink,
  GitPullRequestArrow,
  GripVertical,
  Link2,
  Plus,
  Save,
  Settings2,
  Share2,
  Sparkles,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PublicMindmapNodePickerDialog } from '@/components/mindmap/public-node-picker-dialog';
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
import { Input, SearchInput } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, presentHydroResponseError } from '@/lib/error-presenter';
import type { ChapterDraft } from '@/pages/course/types';
import {
  fetchTeacherMindmapSnapshot,
  loadTeacherNodeProblems,
  mindmapProblemHref,
  MindmapApiError,
  mutateTeacherNodeApi,
  mutateTeacherNodeProblemsApi,
  searchTeacherMindmapProblems,
  updateTeacherMindmapApi,
} from '@/pages/mindmap/api';
import { MindmapCanvas } from '@/pages/mindmap/canvas';
import { resolveRootBranchSides } from '@/pages/mindmap/layout';
import { MindmapOutline } from '@/pages/mindmap/outline';
import { childrenByParent, nodePath, siblingIndex, type PlannedMove } from '@/pages/mindmap/tree';
import type {
  MindmapLayoutDirection,
  MindmapNode,
  ProblemOption,
  TeacherMindmapEditorSnapshot,
  TeacherNodeProblemItem,
} from '@/pages/mindmap/types';
import { UpstreamPullDiffDialog, UpstreamSyncStatusBadge } from './pull-diff-dialog';

const MAX_TEACHER_NODE_PROBLEMS = 500;
const CANVAS_HINT = '双击 改名 · 拖动 换位置 · Tab 加子节点 · Enter 加同级 · Del 删除';

const COLOR_OPTIONS = [
  { value: '', label: '默认' },
  { value: 'slate', label: '岩灰' },
  { value: 'gray', label: '中性灰' },
  { value: 'sky', label: '天空蓝' },
  { value: 'cyan', label: '青色' },
  { value: 'blue', label: '深蓝' },
  { value: 'green', label: '绿色' },
  { value: 'emerald', label: '翠绿' },
  { value: 'amber', label: '琥珀' },
  { value: 'rose', label: '玫红' },
  { value: 'purple', label: '紫色' },
  { value: 'violet', label: '紫罗兰' },
];

const LAYOUT_OPTIONS: Array<{ value: MindmapLayoutDirection; label: string }> = [
  { value: 'RIGHT', label: '中心向左右展开' },
  { value: 'DOWN', label: '从上向下展开' },
];

type SaveState = 'saved' | 'saving' | 'failed';
type MobilePane = 'outline' | 'canvas' | 'inspector';

export interface TeacherMindmapEditorProps {
  initialSnapshot: TeacherMindmapEditorSnapshot;
  onSnapshotChange?: (next: TeacherMindmapEditorSnapshot) => void;
  chapters?: readonly ChapterDraft[];
  onOpenChapter?: (chapterId: number, sectionId: number | null) => void;
  search?: string;
  onCloneToOwn?: (mapId: string) => Promise<void> | void;
  embedded?: boolean;
  className?: string;
}

interface ChapterMatch {
  chapterId: number;
  sectionId: number | null;
  label: string;
}

function findChapterForNode(chapters: readonly ChapterDraft[] | undefined, nodeId: string): ChapterMatch | null {
  if (!chapters) return null;
  for (let index = 0; index < chapters.length; index += 1) {
    const chapter = chapters[index];
    if (!chapter) continue;
    const chapterNo = index + 1;
    if (chapter.sourceMindmapNodeId === nodeId) {
      return { chapterId: chapter._id, sectionId: null, label: `第 ${chapterNo} 章 · ${chapter.title}` };
    }
    for (const section of chapter.sections) {
      if (section.sourceMindmapNodeId !== nodeId) continue;
      return {
        chapterId: chapter._id,
        sectionId: section._id,
        label: `第 ${chapterNo} 章 · ${chapter.title} › ${section.title}`,
      };
    }
  }
  return null;
}

function parentNodeIdsOf(nodes: readonly MindmapNode[]): Set<string> {
  const known = new Set(nodes.map((node) => node._id));
  const parents = new Set<string>();
  for (const node of nodes) {
    if (node.parentId && known.has(node.parentId)) parents.add(node.parentId);
  }
  return parents;
}

function emphasizedNodeIdsFor(nodes: readonly MindmapNode[], search: string): ReadonlySet<string> | undefined {
  const normalized = search.trim().toLocaleLowerCase('zh-CN');
  if (!normalized) return undefined;
  const ids = new Set<string>();
  for (const node of nodes) {
    const haystack = `${node.topic} ${node.description ?? ''}`.toLocaleLowerCase('zh-CN');
    if (haystack.includes(normalized)) ids.add(node._id);
  }
  return ids;
}

function isDescendantOf(nodes: readonly MindmapNode[], ancestorId: string, nodeId: string): boolean {
  const parentById = new Map(nodes.map((node) => [node._id, node.parentId]));
  const seen = new Set<string>();
  let current = parentById.get(nodeId) ?? null;
  while (current) {
    if (current === ancestorId) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    current = parentById.get(current) ?? null;
  }
  return false;
}

function isUpstreamNewer(upstreamUpdatedAt: string, syncedAt: string | null): boolean {
  if (!syncedAt) return true;
  const upstreamMs = Date.parse(upstreamUpdatedAt);
  const syncedMs = Date.parse(syncedAt);
  if (Number.isFinite(upstreamMs) && Number.isFinite(syncedMs)) {
    return upstreamMs > syncedMs;
  }
  return upstreamUpdatedAt > syncedAt;
}

function isPublicNodeRequiredResponse(status: number, body: unknown): boolean {
  if (status !== 409 && status !== 400) return false;
  if (!isRecord(body)) return false;
  if (body.code === 'PUBLIC_MINDMAP_NODE_REQUIRED') return true;
  if (isRecord(body.error) && (body.error.errorCode === 'PUBLIC_MINDMAP_NODE_REQUIRED' || body.error.name === 'PUBLIC_MINDMAP_NODE_REQUIRED')) {
    return true;
  }
  return false;
}

async function postProblemSchoolBank(
  docId: number,
  publicMindmapNodeIds?: string[],
): Promise<{ ok: true } | { ok: false; needsPublicNode: true } | { ok: false; needsPublicNode: false; message: string }> {
  const payload: Record<string, unknown> = {
    docId,
    enabled: true,
    ...(publicMindmapNodeIds && publicMindmapNodeIds.length > 0 ? { publicMindmapNodeIds } : {}),
  };
  const response = await fetchHydroResponse(domainPath('/problem/school-bank'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (response.ok) return { ok: true };
  let parsed: unknown = null;
  const cloned = response.clone();
  try {
    parsed = (await cloned.json()) as unknown;
  } catch {
    parsed = null;
  }
  if (isPublicNodeRequiredResponse(response.status, parsed)) {
    return { ok: false, needsPublicNode: true };
  }
  const presented = await presentHydroResponseError(response, `公开到学校题库失败（HTTP ${response.status}）`);
  return { ok: false, needsPublicNode: false, message: presented.message };
}

function useAnchorRect(anchor: HTMLElement | null, active: boolean): DOMRect | null {
  const [rect, setRect] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!active || !anchor) {
      setRect(null);
      return undefined;
    }
    const update = () => setRect(anchor.getBoundingClientRect());
    update();
    const observer = new ResizeObserver(update);
    observer.observe(anchor);
    window.addEventListener('resize', update);
    document.addEventListener('scroll', update, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
      document.removeEventListener('scroll', update, true);
    };
  }, [active, anchor]);
  return rect;
}

function searchResultsFrame(rect: DOMRect): { top: number; maxHeight: number } {
  const gap = 4;
  const margin = 12;
  const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - margin);
  const spaceAbove = Math.max(0, rect.top - margin);
  const placeBelow = spaceBelow >= 120 || spaceBelow >= spaceAbove;
  const available = placeBelow ? spaceBelow : spaceAbove;
  const maxHeight = Math.min(256, available);
  const top = placeBelow ? rect.bottom + gap : Math.max(margin, rect.top - gap - maxHeight);
  return { top, maxHeight };
}

function TeacherProblemSearchDropdown({
  anchor,
  open,
  searching,
  searchError,
  results,
  existingDocIds,
  atLimit,
  disabled,
  onPick,
}: {
  anchor: HTMLElement | null;
  open: boolean;
  searching: boolean;
  searchError: string | null;
  results: ProblemOption[];
  existingDocIds: ReadonlySet<number>;
  atLimit: boolean;
  disabled: boolean;
  onPick: (problem: ProblemOption) => void;
}) {
  const rect = useAnchorRect(anchor, open);
  if (!open || !rect || typeof document === 'undefined') return null;
  const frame = searchResultsFrame(rect);
  return createPortal(
    <div
      data-teacher-problem-search="results"
      className="z-50 overflow-auto rounded-lg border border-line bg-surface-raised p-1 text-sm shadow-pop"
      style={{
        position: 'fixed',
        left: rect.left,
        top: frame.top,
        width: rect.width,
        maxHeight: frame.maxHeight,
      }}
    >
      {atLimit ? (
        <p className="px-3 py-2 text-xs text-warning-fg">已达单节点上限 {MAX_TEACHER_NODE_PROBLEMS} 道题。</p>
      ) : null}
      {searchError ? <p className="px-3 py-3 text-xs text-danger-fg">{searchError}</p> : null}
      {!searching && !searchError && !results.length ? (
        <p className="px-3 py-3 text-xs text-fg-subtle">没有匹配的可用题目</p>
      ) : null}
      {results.map((problem) => {
        const added = existingDocIds.has(problem.docId);
        return (
          <Button
            key={problem.docId}
            type="button"
            variant="ghost"
            className="h-auto w-full justify-start whitespace-normal"
            disabled={disabled || added || atLimit}
            onClick={() => onPick(problem)}
          >
            <span className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium text-fg">{problem.title}</span>
              <span className="font-mono text-2xs text-fg-subtle">{problem.pid}</span>
            </span>
            {added ? (
              <Badge variant="outline" size="sm">
                已添加
              </Badge>
            ) : problem.inSchoolBank ? (
              <Badge variant="outline" size="sm">
                校本题库
              </Badge>
            ) : problem.hidden ? (
              <Badge variant="outline" size="sm">
                私有隐藏
              </Badge>
            ) : null}
          </Button>
        );
      })}
    </div>,
    document.body,
  );
}

function invalidStatusBadge(status: TeacherNodeProblemItem['status']) {
  if (status === 'unshared') {
    return (
      <Badge variant="soft" tone="warning" size="sm">
        已取消共享
      </Badge>
    );
  }
  if (status === 'archived') {
    return (
      <Badge variant="soft" tone="neutral" size="sm">
        已归档
      </Badge>
    );
  }
  if (status === 'deleted') {
    return (
      <Badge variant="soft" tone="danger" size="sm">
        已失效
      </Badge>
    );
  }
  return null;
}

function SortableProblemPointerRow({
  item,
  index,
  total,
  canEdit,
  busy,
  onMoveUp,
  onMoveDown,
  onRemove,
  onPublishToSchoolBank,
}: {
  item: TeacherNodeProblemItem;
  index: number;
  total: number;
  canEdit: boolean;
  busy: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
  onPublishToSchoolBank: (item: TeacherNodeProblemItem) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.docId,
    disabled: !canEdit || busy,
  });

  const isOk = item.status === 'ok';
  const showPublishButton =
    canEdit &&
    isOk &&
    item.canToggleSchoolBank === true &&
    item.hidden === true &&
    item.inSchoolBank !== true;

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(
        'flex flex-col gap-1.5 rounded-md border border-line bg-surface px-2.5 py-2',
        !isOk && 'border-warning-line bg-warning-soft/40',
        isDragging && 'z-20 shadow-sm',
      )}
    >
      <div className="flex min-h-8 items-center gap-1.5">
        {canEdit ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            className="touch-none shrink-0"
            disabled={busy}
            {...attributes}
            {...listeners}
            aria-label={`拖动题目 ${item.pid ?? `#${item.docId}`}`}
          >
            <GripVertical />
          </Button>
        ) : null}

        <div className="min-w-0 flex-1">
          {isOk && item.pid ? (
            <a
              href={mindmapProblemHref({ domainId: item.domainId, pid: item.pid })}
              target="_blank"
              rel="noreferrer"
              className="block truncate text-xs font-medium text-fg hover:underline"
            >
              {item.title || item.pid}
            </a>
          ) : (
            <span className="block truncate text-xs font-medium text-fg-muted">
              {item.title ? item.title : `题目 #${item.docId}`}
            </span>
          )}
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-2xs text-fg-subtle">{item.pid || `#${item.docId}`}</span>
            {invalidStatusBadge(item.status)}
            {isOk && item.inSchoolBank ? (
              <Badge variant="soft" tone="success" size="sm">
                已公开到学校
              </Badge>
            ) : null}
            {isOk && item.hidden === true && item.inSchoolBank !== true ? (
              <Badge variant="outline" size="sm">
                私有隐藏
              </Badge>
            ) : null}
          </div>
        </div>

        {canEdit ? (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              disabled={busy || index <= 0}
              aria-label={`上移题目 ${item.pid ?? `#${item.docId}`}`}
              onClick={onMoveUp}
            >
              <ArrowUp />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              disabled={busy || index >= total - 1}
              aria-label={`下移题目 ${item.pid ?? `#${item.docId}`}`}
              onClick={onMoveDown}
            >
              <ArrowDown />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              disabled={busy}
              aria-label={`移除题目 ${item.pid ?? `#${item.docId}`}`}
              onClick={onRemove}
            >
              <Unlink />
            </Button>
          </div>
        ) : isOk && item.pid ? (
          <a
            href={mindmapProblemHref({ domainId: item.domainId, pid: item.pid })}
            target="_blank"
            rel="noreferrer"
            aria-label={`打开题目 ${item.pid}`}
            className="text-fg-subtle hover:text-fg"
          >
            <ExternalLink className="size-3.5" />
          </a>
        ) : null}
      </div>

      {showPublishButton ? (
        <div className="flex items-center justify-between gap-2 border-t border-line-subtle pt-1.5">
          <span className="text-2xs text-fg-subtle">
            {item.hasPublishedPublicNode ? '已关联公共节点' : '尚未关联公共导图节点'}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => onPublishToSchoolBank(item)}
          >
            <Share2 /> 公开到学校
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function TeacherMindmapEditor({
  initialSnapshot,
  onSnapshotChange,
  chapters,
  onOpenChapter,
  search = '',
  onCloneToOwn,
  embedded = false,
  className,
}: TeacherMindmapEditorProps) {
  const [snapshot, setSnapshot] = useState<TeacherMindmapEditorSnapshot>(initialSnapshot);
  const [selectedId, setSelectedId] = useState<string | null>(() => initialSnapshot.map.rootNodeId);
  const [expanded, setExpanded] = useState<Set<string>>(() => parentNodeIdsOf(initialSnapshot.nodes));
  const [canvasCollapsed, setCanvasCollapsed] = useState<Set<string>>(() => new Set());
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<MobilePane>('outline');
  const [createNodeRequest, setCreateNodeRequest] = useState<{ parent: MindmapNode; kind: 'child' | 'sibling' } | null>(null);
  const [deleteNodeRequest, setDeleteNodeRequest] = useState<MindmapNode | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pullDiffOpen, setPullDiffOpen] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [problemRefreshToken, setProblemRefreshToken] = useState(0);

  // Sync when parent supplies a brand-new map or an external map update
  // (e.g. Course Workbench forks/binds a new map or applies Upstream Pull Diff).
  // Never reset `expanded` or `error` when the parent merely re-renders with the same (id, version).
  const initialMapId = initialSnapshot.map._id;
  const initialMapVersion = initialSnapshot.map.updatedAt;
  const snapshotRef = useRef(snapshot);
  const latestInitialSnapshotRef = useRef(initialSnapshot);
  const syncedInitialRef = useRef<{ id: string; version: string }>({
    id: initialMapId,
    version: initialMapVersion,
  });
  const lastCommittedRef = useRef<{ id: string; version: string } | null>(null);

  useEffect(() => {
    latestInitialSnapshotRef.current = initialSnapshot;
  });

  useEffect(() => {
    const prev = syncedInitialRef.current;
    if (prev.id === initialMapId && prev.version === initialMapVersion) return;
    syncedInitialRef.current = { id: initialMapId, version: initialMapVersion };

    const committed = lastCommittedRef.current;
    if (
      committed &&
      committed.id === initialMapId &&
      committed.version === initialMapVersion &&
      snapshotRef.current.map._id === initialMapId &&
      snapshotRef.current.map.updatedAt === initialMapVersion
    ) {
      return;
    }
    lastCommittedRef.current = null;

    const next = latestInitialSnapshotRef.current;
    snapshotRef.current = next;
    setSnapshot(next);
    setSelectedId((current) =>
      current && next.nodes.some((n) => n._id === current) ? current : next.map.rootNodeId,
    );
    if (prev.id !== initialMapId) {
      setExpanded(parentNodeIdsOf(next.nodes));
      setCanvasCollapsed(new Set());
      setRenamingId(null);
      setError(null);
    } else {
      setProblemRefreshToken((v) => v + 1);
      setError(null);
    }
  }, [initialMapId, initialMapVersion]);

  const mutationInFlight = useRef(false);
  const map = snapshot.map;
  const canEdit = snapshot.canEdit;
  const busy = saveState === 'saving';

  const byId = useMemo(() => new Map(snapshot.nodes.map((node) => [node._id, node])), [snapshot.nodes]);
  const byParent = useMemo(() => childrenByParent(snapshot.nodes), [snapshot.nodes]);
  const selected = selectedId ? byId.get(selectedId) ?? null : null;
  const emphasizedIds = useMemo(() => emphasizedNodeIdsFor(snapshot.nodes, search), [snapshot.nodes, search]);
  const pointerCounts = useMemo(
    () => Object.fromEntries(snapshot.nodes.map((node) => [node._id, (node.problemDocIds ?? []).length])),
    [snapshot.nodes],
  );

  const hasUpstreamUpdates = Boolean(
    map.sourcePublicMapId &&
      snapshot.sourcePublicMapSummary &&
      isUpstreamNewer(snapshot.sourcePublicMapSummary.updatedAt, map.sourcePublicMapSyncedAt),
  );

  const commitSnapshot = useCallback(
    (next: TeacherMindmapEditorSnapshot) => {
      snapshotRef.current = next;
      lastCommittedRef.current = { id: next.map._id, version: next.map.updatedAt };
      setSnapshot(next);
      onSnapshotChange?.(next);
      setSelectedId((current) =>
        current && next.nodes.some((n) => n._id === current) ? current : next.map.rootNodeId,
      );
    },
    [onSnapshotChange],
  );

  const selectNode = (id: string | null) => {
    setSelectedId(id);
    setRenamingId(null);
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

  const runNodeMutation = async (
    operation: 'create' | 'update' | 'move' | 'delete',
    payload: Record<string, unknown>,
  ): Promise<TeacherMindmapEditorSnapshot | null> => {
    if (!canEdit || mutationInFlight.current) return null;
    mutationInFlight.current = true;
    setSaveState('saving');
    setError(null);
    try {
      const next = await mutateTeacherNodeApi(operation, {
        ...payload,
        mapId: map._id,
        expectedMapUpdatedAt: map.updatedAt,
      });
      commitSnapshot(next);
      setSaveState('saved');
      setSavedAt(new Date());
      return next;
    } catch (cause: unknown) {
      const message =
        cause instanceof MindmapApiError
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : '教师导图保存失败';
      setError(message);
      setSaveState('failed');
      return null;
    } finally {
      mutationInFlight.current = false;
    }
  };

  const performMove = async (node: MindmapNode, move: PlannedMove, layoutSide?: 'left' | 'right') => {
    const parent = byId.get(move.newParentId);
    if (!parent || node._id === map.rootNodeId) return;
    if (node._id === parent._id || isDescendantOf(snapshot.nodes, node._id, parent._id)) return;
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

  const openCreateChild = (node: MindmapNode) => {
    if (!canEdit) return;
    setCreateNodeRequest({ parent: node, kind: 'child' });
  };

  const openCreateSibling = (node: MindmapNode) => {
    if (!canEdit || !node.parentId) return;
    const parent = byId.get(node.parentId);
    if (parent) setCreateNodeRequest({ parent, kind: 'sibling' });
  };

  const createNode = async (input: { topic: string; description: string; color: string }): Promise<boolean> => {
    if (!createNodeRequest) return false;
    const before = new Set(snapshot.nodes.map((node) => node._id));
    const next = await runNodeMutation('create', {
      parentId: createNodeRequest.parent._id,
      expectedParentUpdatedAt: createNodeRequest.parent.updatedAt,
      topic: input.topic.trim(),
      ...(input.description.trim() ? { description: input.description.trim() } : {}),
      ...(input.color ? { color: input.color } : {}),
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
      parentId && next.nodes.some((node) => node._id === parentId) ? parentId : next.map.rootNodeId,
    );
  };

  const saveMapSettings = async (fields: {
    title: string;
    description: string;
    layoutDirection: MindmapLayoutDirection;
  }): Promise<boolean> => {
    if (!canEdit || mutationInFlight.current) return false;
    mutationInFlight.current = true;
    setSaveState('saving');
    setError(null);
    try {
      const next = await updateTeacherMindmapApi({
        mapId: map._id,
        expectedUpdatedAt: map.updatedAt,
        fields: {
          title: fields.title.trim(),
          description: fields.description.trim(),
          layoutDirection: fields.layoutDirection,
        },
      });
      commitSnapshot(next);
      setSettingsOpen(false);
      setSaveState('saved');
      setSavedAt(new Date());
      toast.success('已更新导图设置');
      return true;
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '更新导图设置失败');
      setSaveState('failed');
      return false;
    } finally {
      mutationInFlight.current = false;
    }
  };

  const cleanAllInvalidProblems = async () => {
    if (!canEdit || mutationInFlight.current) return;
    mutationInFlight.current = true;
    setSaveState('saving');
    setError(null);
    try {
      const result = await mutateTeacherNodeProblemsApi('clean', {
        mapId: map._id,
        expectedMapUpdatedAt: map.updatedAt,
        nodeId: 'all',
      });
      const fresh = await fetchTeacherMindmapSnapshot(map._id);
      commitSnapshot(fresh);
      setProblemRefreshToken((v) => v + 1);
      setSaveState('saved');
      setSavedAt(new Date());
      const removedCount = result.removedDocIds?.length ?? 0;
      toast.success(removedCount > 0 ? `已清理全图 ${removedCount} 条失效题目指针` : '全图暂无失效题目指针');
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '清理全图失效题失败');
      setSaveState('failed');
    } finally {
      mutationInFlight.current = false;
    }
  };

  const handleNodeProblemMutation = async (
    operation: 'set' | 'add' | 'remove' | 'clean',
    node: MindmapNode,
    extra: Record<string, unknown>,
  ): Promise<boolean> => {
    if (!canEdit || mutationInFlight.current) return false;
    mutationInFlight.current = true;
    setSaveState('saving');
    setError(null);
    try {
      const result = await mutateTeacherNodeProblemsApi(operation, {
        mapId: map._id,
        expectedMapUpdatedAt: map.updatedAt,
        nodeId: node._id,
        expectedUpdatedAt: node.updatedAt,
        ...extra,
      });
      const current = snapshotRef.current;
      const nextMap = result.map ?? current.map;
      const nextNodes = result.node
        ? current.nodes.map((item) => (item._id === result.node!._id ? result.node! : item))
        : current.nodes;
      const updated: TeacherMindmapEditorSnapshot = { ...current, map: nextMap, nodes: nextNodes };
      snapshotRef.current = updated;
      lastCommittedRef.current = { id: updated.map._id, version: updated.map.updatedAt };
      setSnapshot(updated);
      onSnapshotChange?.(updated);
      setProblemRefreshToken((v) => v + 1);
      setSaveState('saved');
      setSavedAt(new Date());
      return true;
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '更新节点题目失败');
      setSaveState('failed');
      return false;
    } finally {
      mutationInFlight.current = false;
    }
  };

  const handleCloneClick = async () => {
    if (!onCloneToOwn || cloning) return;
    setCloning(true);
    setError(null);
    try {
      await onCloneToOwn(map._id);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '复制导图失败');
    } finally {
      setCloning(false);
    }
  };

  const moveSide = (node: MindmapNode, side: 'left' | 'right') => {
    if (!node.parentId) return;
    const index = siblingIndex(snapshot.nodes, node);
    void performMove(node, { newParentId: node.parentId, targetIndex: Math.max(index, 0) }, side);
  };

  return (
    <ReactFlowProvider>
      <div className={cn('flex min-h-140 w-full min-w-0 flex-1 flex-col gap-3', className)}>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {!embedded ? <span className="truncate text-sm font-semibold text-fg">{map.title}</span> : null}
            <Badge variant="outline" size="sm">
              <span className="tabular">{snapshot.nodes.length}</span> 节点
            </Badge>
            {!embedded ? (
              map.sourcePublicMapId ? (
                <UpstreamSyncStatusBadge
                  sourcePublicMapTitle={snapshot.sourcePublicMapSummary?.title ?? '公共导图'}
                  hasUpdates={hasUpstreamUpdates}
                />
              ) : (
                <Badge variant="outline" size="sm">
                  自建导图
                </Badge>
              )
            ) : null}
            {!embedded && snapshot.boundCourses.length > 0 ? (
              <Badge variant="soft" tone="neutral" size="sm">
                已绑定 {snapshot.boundCourses.length} 门课程
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!embedded && canEdit && map.sourcePublicMapId ? (
              <Button
                type="button"
                variant={hasUpstreamUpdates ? 'soft' : 'secondary'}
                size="sm"
                disabled={busy}
                onClick={() => setPullDiffOpen(true)}
              >
                <GitPullRequestArrow /> 检查上游更新
              </Button>
            ) : null}
            {canEdit ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void cleanAllInvalidProblems()}
              >
                <Sparkles /> 清理全图失效题
              </Button>
            ) : null}
            {canEdit ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setSettingsOpen(true)}
              >
                <Settings2 /> 导图设置
              </Button>
            ) : null}
            {!embedded && !canEdit && snapshot.canClone && onCloneToOwn ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={cloning}
                loading={cloning}
                onClick={() => void handleCloneClick()}
              >
                <Copy /> 复制一份到我名下
              </Button>
            ) : null}
            {canEdit ? <TeacherSaveStatus state={saveState} savedAt={savedAt} /> : null}
          </div>
        </div>

        {!canEdit ? (
          <Alert tone="info">
            只读预览：此教师导图归其他教师所有，您无法直接修改其结构或题单。您可以浏览节点、生成课程章节，或点击「复制一份到我名下」创建独立副本后编辑。
          </Alert>
        ) : null}

        {error ? (
          <Alert tone="danger">
            <div className="flex items-start justify-between gap-2">
              <span>{error}</span>
              <Button type="button" variant="ghost" size="sm" iconOnly aria-label="关闭错误" onClick={() => setError(null)}>
                <X />
              </Button>
            </div>
          </Alert>
        ) : null}

        <div className="xl:hidden">
          <MiniTabs
            value={mobilePane}
            onValueChange={(value) => setMobilePane(value as MobilePane)}
            size="md"
            fullWidth
            aria-label="教师导图编辑面板"
            items={[
              { value: 'outline', label: '大纲' },
              { value: 'canvas', label: '画布' },
              { value: 'inspector', label: '属性与题目' },
            ]}
          />
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 xl:flex-row">
          <section
            aria-label="大纲"
            className={cn(
              'min-h-80 w-full min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-surface xl:w-64 xl:shrink-0',
              mobilePane === 'outline' ? 'flex' : 'hidden xl:flex',
            )}
          >
            <MindmapOutline
              nodes={snapshot.nodes}
              rootId={map.rootNodeId}
              selectedId={selectedId}
              expanded={expanded}
              referenceCounts={pointerCounts}
              emphasizedIds={emphasizedIds}
              searchPlaceholder="搜索节点或说明"
              busy={!canEdit || busy}
              onSelect={(id) => selectNode(id)}
              onExpandedChange={setExpanded}
              onMove={(node, move) => void performMove(node, move)}
              onCreateChild={openCreateChild}
              onCreateSibling={openCreateSibling}
              onDelete={(node) => {
                if (canEdit) setDeleteNodeRequest(node);
              }}
            />
          </section>

          <section
            aria-label="画布"
            className={cn(
              'relative min-h-96 min-w-0 flex-1 overflow-hidden rounded-lg border border-line bg-surface',
              mobilePane === 'canvas' ? 'flex flex-col' : 'hidden xl:flex xl:flex-col',
            )}
          >
            <div className="absolute inset-0">
              <MindmapCanvas
                nodes={snapshot.nodes}
                config={map}
                selectedId={selectedId}
                onSelect={(id) => {
                  selectNode(id);
                  if (id) setMobilePane('inspector');
                }}
                collapsed={canvasCollapsed}
                onCollapsedChange={setCanvasCollapsed}
                fitMaxZoom={1}
                emphasizedIds={emphasizedIds}
                counts={pointerCounts}
                editable={canEdit}
                renamingId={canEdit ? renamingId : null}
                onRenameStart={(id) => {
                  if (!canEdit) return;
                  selectNode(id);
                  setRenamingId(id);
                }}
                onRenameCommit={(id, title) => {
                  setRenamingId(null);
                  const target = byId.get(id);
                  if (!target || title.trim() === target.topic) return;
                  void runNodeMutation('update', {
                    id: target._id,
                    expectedUpdatedAt: target.updatedAt,
                    fields: { topic: title.trim() },
                  });
                }}
                onRenameCancel={() => setRenamingId(null)}
                onMoveInto={(dragId, targetId) => {
                  if (!canEdit) return;
                  const dragNode = byId.get(dragId);
                  if (!dragNode || dragId === map.rootNodeId) return;
                  const siblings = (byParent.get(targetId) || []).filter((n) => n._id !== dragId);
                  void performMove(dragNode, { newParentId: targetId, targetIndex: siblings.length });
                }}
                onKeyCommand={(command, id) => {
                  if (!canEdit) return;
                  const target = byId.get(id);
                  if (!target) return;
                  if (command === 'delete') {
                    if (target._id !== map.rootNodeId) setDeleteNodeRequest(target);
                    return;
                  }
                  if (command === 'child') openCreateChild(target);
                  else openCreateSibling(target);
                }}
              />
            </div>
            {canEdit ? (
              <p className="pointer-events-none absolute inset-x-14 bottom-3 z-10 rounded-md border border-line bg-surface px-3 py-1.5 text-center text-xs text-fg-subtle">
                {CANVAS_HINT}
              </p>
            ) : null}
          </section>

          <section
            aria-label="节点属性与题目"
            className={cn(
              'min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-surface xl:w-80 xl:shrink-0',
              mobilePane === 'inspector' ? 'flex' : 'hidden xl:flex',
            )}
          >
            {selected ? (
              <TeacherNodeInspector
                key={selected._id}
                mapId={map._id}
                node={selected}
                nodes={snapshot.nodes}
                rootId={map.rootNodeId}
                layoutDirection={map.layoutDirection}
                canEdit={canEdit}
                busy={busy}
                chapters={chapters}
                onOpenChapter={onOpenChapter}
                problemRefreshToken={problemRefreshToken}
                onSaveNode={async (node, fields) => {
                  await runNodeMutation('update', {
                    id: node._id,
                    expectedUpdatedAt: node.updatedAt,
                    fields,
                  });
                }}
                onMoveSide={moveSide}
                onCreateChild={openCreateChild}
                onCreateSibling={openCreateSibling}
                onDelete={(node) => setDeleteNodeRequest(node)}
                onAddProblem={(node, docId) =>
                  handleNodeProblemMutation('add', node, { problemDocIds: [docId] })
                }
                onRemoveProblem={(node, docId) => handleNodeProblemMutation('remove', node, { docId })}
                onReorderProblems={(node, nextDocIds) =>
                  handleNodeProblemMutation('set', node, { problemDocIds: nextDocIds })
                }
                onCleanNodeInvalid={(node) => handleNodeProblemMutation('clean', node, {})}
              />
            ) : (
              <div className="grid h-full min-h-0 place-items-center p-6">
                <EmptyState compact icon={<Link2 />} title="选择一个节点" description="查看或编辑该节点的名称、说明和题目指针。" />
              </div>
            )}
          </section>
        </div>
      </div>

      <TeacherCreateNodeDialog
        request={createNodeRequest}
        busy={busy}
        onClose={() => setCreateNodeRequest(null)}
        onSubmit={createNode}
      />

      <TeacherDeleteNodeDialog
        node={deleteNodeRequest}
        childCount={deleteNodeRequest ? (byParent.get(deleteNodeRequest._id) || []).length : 0}
        busy={busy}
        onClose={() => setDeleteNodeRequest(null)}
        onConfirm={deleteNode}
      />

      <TeacherMapSettingsDialog
        key={`${map._id}:${map.updatedAt}`}
        open={settingsOpen}
        title={map.title}
        description={map.description ?? ''}
        layoutDirection={map.layoutDirection}
        busy={busy}
        onOpenChange={setSettingsOpen}
        onSubmit={saveMapSettings}
      />

      <UpstreamPullDiffDialog
        open={pullDiffOpen}
        mapId={map._id}
        onOpenChange={setPullDiffOpen}
        onApplied={(result) => {
          commitSnapshot({
            ...result,
            sourcePublicMapSummary: result.sourcePublicMapSummary ?? snapshotRef.current.sourcePublicMapSummary,
          });
          setProblemRefreshToken((v) => v + 1);
          setSavedAt(new Date());
        }}
      />
    </ReactFlowProvider>
  );
}

function TeacherNodeInspector({
  mapId,
  node,
  nodes,
  rootId,
  layoutDirection,
  canEdit,
  busy,
  chapters,
  onOpenChapter,
  problemRefreshToken,
  onSaveNode,
  onMoveSide,
  onCreateChild,
  onCreateSibling,
  onDelete,
  onAddProblem,
  onRemoveProblem,
  onReorderProblems,
  onCleanNodeInvalid,
}: {
  mapId: string;
  node: MindmapNode;
  nodes: MindmapNode[];
  rootId: string;
  layoutDirection: MindmapLayoutDirection;
  canEdit: boolean;
  busy: boolean;
  chapters?: readonly ChapterDraft[];
  onOpenChapter?: (chapterId: number, sectionId: number | null) => void;
  problemRefreshToken: number;
  onSaveNode: (node: MindmapNode, fields: Record<string, unknown>) => Promise<void>;
  onMoveSide: (node: MindmapNode, side: 'left' | 'right') => void;
  onCreateChild: (node: MindmapNode) => void;
  onCreateSibling: (node: MindmapNode) => void;
  onDelete: (node: MindmapNode) => void;
  onAddProblem: (node: MindmapNode, docId: number) => Promise<boolean>;
  onRemoveProblem: (node: MindmapNode, docId: number) => Promise<boolean>;
  onReorderProblems: (node: MindmapNode, nextDocIds: number[]) => Promise<boolean>;
  onCleanNodeInvalid: (node: MindmapNode) => Promise<boolean>;
}) {
  const [topic, setTopic] = useState(node.topic);
  const [description, setDescription] = useState(node.description ?? '');
  const [color, setColor] = useState(node.color ?? '');
  const [items, setItems] = useState<TeacherNodeProblemItem[]>([]);
  const [loadingItems, setLoadingItems] = useState(false);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);

  // Problem search state
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<ProblemOption[]>([]);
  const [searchAnchor, setSearchAnchor] = useState<HTMLDivElement | null>(null);

  // School bank publish modal state
  const [publishTarget, setPublishTarget] = useState<TeacherNodeProblemItem | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  const isRoot = node._id === rootId;
  const isRootBranch = node.parentId === rootId;
  const rootSide = resolveRootBranchSides(nodes, rootId).get(node._id);
  const linkedChapter = findChapterForNode(chapters, node._id);

  const dirty =
    topic.trim() !== node.topic ||
    (!isRoot && (description.trim() !== (node.description ?? '') || color !== (node.color ?? '')));

  const prevNodeRef = useRef({
    id: node._id,
    topic: node.topic,
    description: node.description ?? '',
    color: node.color ?? '',
    updatedAt: node.updatedAt,
  });

  useEffect(() => {
    const prev = prevNodeRef.current;
    const switchedNode = prev.id !== node._id;
    const versionChanged = prev.updatedAt !== node.updatedAt;
    if (!switchedNode && !versionChanged) return;

    const wasDirtyBeforeUpdate =
      topic.trim() !== prev.topic ||
      (!isRoot && (description.trim() !== prev.description || color !== prev.color));

    prevNodeRef.current = {
      id: node._id,
      topic: node.topic,
      description: node.description ?? '',
      color: node.color ?? '',
      updatedAt: node.updatedAt,
    };

    if (switchedNode || !wasDirtyBeforeUpdate || !dirty) {
      setTopic(node.topic);
      setDescription(node.description ?? '');
      setColor(node.color ?? '');
    }
  }, [color, description, dirty, isRoot, node._id, node.color, node.description, node.topic, node.updatedAt, topic]);

  useEffect(() => {
    let cancelled = false;
    setLoadingItems(true);
    setItemsError(null);
    void loadTeacherNodeProblems(mapId, node._id, {
      includeStatus: canEdit,
      includeDescendants: false,
    })
      .then((list) => {
        if (!cancelled) setItems(list);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setItemsError(cause instanceof Error ? cause.message : '加载节点题目失败');
      })
      .finally(() => {
        if (!cancelled) setLoadingItems(false);
      });
    return () => {
      cancelled = true;
    };
  }, [canEdit, localRefresh, mapId, node._id, problemRefreshToken]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!canEdit || !trimmed) {
      setSearchResults([]);
      setSearchError(null);
      setSearching(false);
      return undefined;
    }
    const controller = new AbortController();
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void searchTeacherMindmapProblems(trimmed, controller.signal)
        .then(setSearchResults)
        .catch((cause: unknown) => {
          if (cause instanceof DOMException && cause.name === 'AbortError') return;
          setSearchResults([]);
          setSearchError(cause instanceof Error ? cause.message : '题目搜索失败');
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canEdit, query]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const invalidCount = useMemo(() => items.filter((item) => item.status !== 'ok').length, [items]);
  const existingDocIds = useMemo(() => new Set(items.map((item) => item.docId)), [items]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reorderItems = async (previous: TeacherNodeProblemItem[], reordered: TeacherNodeProblemItem[]) => {
    setItems(reordered);
    let ok = false;
    try {
      ok = await onReorderProblems(
        node,
        reordered.map((item) => item.docId),
      );
    } catch {
      ok = false;
    }
    if (!ok && mountedRef.current) {
      setItems(previous);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!canEdit || busy || !over || active.id === over.id) return;
    const activeDocId = Number(active.id);
    const overDocId = Number(over.id);
    const oldIndex = items.findIndex((item) => item.docId === activeDocId);
    const newIndex = items.findIndex((item) => item.docId === overDocId);
    if (oldIndex < 0 || newIndex < 0) return;
    const previous = items;
    const reordered = arrayMove(items, oldIndex, newIndex);
    void reorderItems(previous, reordered);
  };

  const moveProblemBy = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (!canEdit || busy || target < 0 || target >= items.length) return;
    const previous = items;
    const reordered = arrayMove(items, index, target);
    void reorderItems(previous, reordered);
  };

  const handlePublishToSchoolBank = async (item: TeacherNodeProblemItem) => {
    setPublishError(null);
    if (item.hasPublishedPublicNode !== true) {
      setPublishTarget(item);
      return;
    }
    setPublishing(true);
    try {
      const result = await postProblemSchoolBank(item.docId);
      if (result.ok) {
        toast.success(`已将 ${item.pid ?? `#${item.docId}`} 公开到学校题库`);
        setLocalRefresh((v) => v + 1);
      } else if (result.needsPublicNode) {
        setPublishTarget(item);
      } else {
        setItemsError(result.message);
      }
    } catch (cause: unknown) {
      setItemsError(cause instanceof Error ? cause.message : '公开到学校题库失败');
    } finally {
      setPublishing(false);
    }
  };

  const handleConfirmPublicNodes = async (selectedNodeIds: string[]) => {
    if (!publishTarget || publishing) return;
    setPublishing(true);
    setPublishError(null);
    try {
      const result = await postProblemSchoolBank(publishTarget.docId, selectedNodeIds);
      if (result.ok) {
        toast.success(`已挂载公共节点并公开 ${publishTarget.pid ?? `#${publishTarget.docId}`} 到学校题库`);
        setPublishTarget(null);
        setLocalRefresh((v) => v + 1);
      } else if (result.needsPublicNode) {
        setPublishError('请至少选择一个已发布的公共知识导图节点');
      } else {
        setPublishError(result.message);
      }
    } catch (cause: unknown) {
      setPublishError(cause instanceof Error ? cause.message : '公开到学校题库失败');
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="border-b border-line-subtle px-4 pt-4 pb-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-2xs font-medium text-fg-subtle">教师节点属性</p>
            <h2 className="mt-0.5 truncate text-md font-semibold text-fg">{node.topic}</h2>
          </div>
          {canEdit ? (
            dirty ? (
              <Badge variant="soft" tone="warning" size="sm" className="shrink-0">
                未保存
              </Badge>
            ) : (
              <Badge variant="outline" size="sm" className="shrink-0">
                已同步
              </Badge>
            )
          ) : (
            <Badge variant="outline" size="sm" className="shrink-0">
              只读
            </Badge>
          )}
        </div>
        {canEdit ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => onCreateChild(node)}>
              <Plus /> 子节点
            </Button>
            {node.parentId ? (
              <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => onCreateSibling(node)}>
                <Plus /> 同级
              </Button>
            ) : null}
            {!isRoot ? (
              <Button type="button" size="sm" variant="danger-soft" disabled={busy} onClick={() => onDelete(node)}>
                <Trash2 /> 删除
              </Button>
            ) : null}
          </div>
        ) : null}
      </header>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-5 p-4">
          <div className="flex flex-col gap-4">
            <FormField label="名称" htmlFor="teacher-node-topic">
              <Input
                id="teacher-node-topic"
                value={topic}
                maxLength={100}
                readOnly={!canEdit}
                onChange={(event) => setTopic(event.target.value)}
              />
            </FormField>
            {!isRoot ? (
              <>
                <FormField label="说明" htmlFor="teacher-node-description">
                  <Textarea
                    id="teacher-node-description"
                    value={description}
                    maxLength={2000}
                    rows={3}
                    readOnly={!canEdit}
                    onChange={(event) => setDescription(event.target.value)}
                    placeholder="补充本课该知识点的教学备注"
                  />
                </FormField>
                <FormField label="颜色" htmlFor="teacher-node-color">
                  <SimpleSelect
                    id="teacher-node-color"
                    ariaLabel="节点颜色"
                    value={color}
                    disabled={!canEdit || busy}
                    onValueChange={setColor}
                    options={COLOR_OPTIONS}
                    contentClassName="[&_[role=option]]:min-h-10"
                  />
                </FormField>
              </>
            ) : null}
          </div>

          {canEdit && !isRoot && layoutDirection === 'RIGHT' && isRootBranch ? (
            <div className="rounded-md bg-surface-sunken p-3">
              <div className="flex items-center gap-2 text-xs font-medium text-fg">
                <ArrowLeftRight className="size-3.5 text-fg-subtle" /> 根分支方向
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant={rootSide === 'left' ? 'soft' : 'secondary'}
                  size="sm"
                  disabled={busy || rootSide === 'left'}
                  onClick={() => onMoveSide(node, 'left')}
                >
                  左侧
                </Button>
                <Button
                  type="button"
                  variant={rootSide === 'right' ? 'soft' : 'secondary'}
                  size="sm"
                  disabled={busy || rootSide === 'right'}
                  onClick={() => onMoveSide(node, 'right')}
                >
                  右侧
                </Button>
              </div>
            </div>
          ) : null}

          {chapters ? (
            <div className="flex flex-col gap-1 border-t border-line-subtle pt-3">
              <span className="text-xs font-medium text-fg-subtle">对应课程章节</span>
              {linkedChapter ? (
                onOpenChapter ? (
                  <Button
                    type="button"
                    variant="link"
                    className="h-auto justify-start px-0 whitespace-normal text-left"
                    onClick={() => onOpenChapter(linkedChapter.chapterId, linkedChapter.sectionId)}
                  >
                    {linkedChapter.label}
                  </Button>
                ) : (
                  <p className="text-sm text-fg">{linkedChapter.label}</p>
                )
              ) : (
                <p className="text-xs text-fg-subtle">尚未生成对应章节，可在上方点击「从知识点生成章节」。</p>
              )}
            </div>
          ) : null}

          <div className="flex flex-col gap-3 border-t border-line-subtle pt-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-fg">节点题目指针</h3>
                <p className="mt-0.5 text-xs text-fg-subtle">
                  仅记录本题单引用顺序，不修改题目全局标签，也不锁死公共导图或题库删题。
                </p>
              </div>
              <Badge variant="outline" size="sm" className="shrink-0 tabular">
                {items.length}/{MAX_TEACHER_NODE_PROBLEMS}
              </Badge>
            </div>

            {canEdit && invalidCount > 0 ? (
              <Alert
                tone="warning"
                action={(
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void onCleanNodeInvalid(node)}
                  >
                    清理本节点失效题
                  </Button>
                )}
              >
                当前节点有 {invalidCount} 条失效题目指针（已取消共享、已归档或已失效）。
              </Alert>
            ) : null}

            {canEdit ? (
              <div ref={setSearchAnchor}>
                <SearchInput
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索题号或标题添加到此节点"
                  trailing={searching ? <Spinner /> : undefined}
                />
                <TeacherProblemSearchDropdown
                  anchor={searchAnchor}
                  open={!!query.trim()}
                  searching={searching}
                  searchError={searchError}
                  results={searchResults}
                  existingDocIds={existingDocIds}
                  atLimit={items.length >= MAX_TEACHER_NODE_PROBLEMS}
                  disabled={busy}
                  onPick={(problem) => {
                    void onAddProblem(node, problem.docId).then((ok) => {
                      if (ok) {
                        setQuery('');
                        setSearchResults([]);
                      }
                    });
                  }}
                />
              </div>
            ) : null}

            {loadingItems ? <p className="py-3 text-xs text-fg-subtle">正在加载节点题目…</p> : null}
            {itemsError ? <Alert tone="danger">{itemsError}</Alert> : null}

            {!loadingItems && items.length > 0 ? (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                <SortableContext items={items.map((item) => item.docId)} strategy={verticalListSortingStrategy}>
                  <div className="flex flex-col gap-1.5">
                    {items.map((item, index) => (
                      <SortableProblemPointerRow
                        key={item.docId}
                        item={item}
                        index={index}
                        total={items.length}
                        canEdit={canEdit}
                        busy={busy || publishing}
                        onMoveUp={() => moveProblemBy(index, -1)}
                        onMoveDown={() => moveProblemBy(index, 1)}
                        onRemove={() => void onRemoveProblem(node, item.docId)}
                        onPublishToSchoolBank={(target) => void handlePublishToSchoolBank(target)}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            ) : !loadingItems && !itemsError ? (
              <p className="rounded-md border border-dashed border-line px-3 py-4 text-center text-xs text-fg-subtle">
                当前节点暂无题目指针
              </p>
            ) : null}
          </div>
        </div>
      </ScrollArea>

      {canEdit ? (
        <footer className="border-t border-line-subtle bg-surface-sunken p-3">
          <Button
            type="button"
            variant="primary"
            className="w-full"
            disabled={busy || !dirty || !topic.trim()}
            onClick={() =>
              void onSaveNode(
                node,
                isRoot
                  ? { topic: topic.trim() }
                  : {
                      topic: topic.trim(),
                      description: description.trim(),
                      color,
                    },
              )
            }
          >
            {busy ? <Spinner /> : <Save />}
            保存节点
          </Button>
        </footer>
      ) : null}

      <PublicMindmapNodePickerDialog
        open={publishTarget !== null}
        onOpenChange={(next) => {
          if (!next && !publishing) {
            setPublishTarget(null);
            setPublishError(null);
          }
        }}
        title="公开到学校题库：选择公共导图节点"
        description="公开到学校题库前，请至少选择 1 个已发布的公共知识导图节点。确认后将原子完成公共节点挂载并开启学校题库共享，您在当前私有节点下的挂载位置将完整保留。"
        problemTitle={publishTarget ? `${publishTarget.pid ?? `#${publishTarget.docId}`} · ${publishTarget.title ?? ''}` : undefined}
        confirmLabel="挂载并公开到学校"
        submitting={publishing}
        error={publishError}
        onConfirm={handleConfirmPublicNodes}
      />
    </div>
  );
}

function TeacherSaveStatus({ state, savedAt }: { state: SaveState; savedAt: Date | null }) {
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

function TeacherCreateNodeDialog({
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
  const [color, setColor] = useState('');
  const close = () => {
    if (busy) return;
    setTopic('');
    setDescription('');
    setColor('');
    onClose();
  };
  return (
    <Dialog open={!!request} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle>{request?.kind === 'child' ? '新增子节点' : '新增同级节点'}</DialogTitle>
          <DialogDescription>将添加到「{request?.parent.topic}」下方，仅影响当前教师导图。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="名称" htmlFor="teacher-create-node-topic" required>
            <Input
              id="teacher-create-node-topic"
              value={topic}
              maxLength={100}
              autoFocus
              disabled={busy}
              onChange={(event) => setTopic(event.target.value)}
            />
          </FormField>
          <FormField label="说明（可选）" htmlFor="teacher-create-node-desc">
            <Textarea
              id="teacher-create-node-desc"
              value={description}
              maxLength={2000}
              rows={3}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </FormField>
          <FormField label="颜色">
            <SimpleSelect
              ariaLabel="新节点颜色"
              value={color}
              disabled={busy}
              onValueChange={setColor}
              options={COLOR_OPTIONS}
            />
          </FormField>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !topic.trim()}
            onClick={async () => {
              const ok = await onSubmit({ topic, description, color });
              if (ok) {
                setTopic('');
                setDescription('');
                setColor('');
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

function TeacherDeleteNodeDialog({
  node,
  childCount,
  busy,
  onClose,
  onConfirm,
}: {
  node: MindmapNode | null;
  childCount: number;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const blocked = childCount > 0;
  return (
    <Dialog open={!!node} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent size="sm" onClose={busy ? undefined : onClose}>
        <DialogHeader>
          <DialogTitle>删除节点「{node?.topic}」？</DialogTitle>
        </DialogHeader>
        <DialogBody className="text-sm">
          {blocked ? (
            <Alert tone="warning">当前节点仍有 {childCount} 个子节点，请先移走或删除子节点。</Alert>
          ) : (
            <p className="text-fg-muted">将移除该节点及其题目指针列表，不会删除题库中的题目本身。</p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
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

function TeacherMapSettingsDialog({
  open,
  title: initialTitle,
  description: initialDescription,
  layoutDirection: initialLayout,
  busy,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  title: string;
  description: string;
  layoutDirection: MindmapLayoutDirection;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (fields: { title: string; description: string; layoutDirection: MindmapLayoutDirection }) => Promise<boolean>;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [description, setDescription] = useState(initialDescription);
  const [layoutDirection, setLayoutDirection] = useState<MindmapLayoutDirection>(initialLayout);

  const close = () => {
    if (busy) return;
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle>教师导图设置</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="导图名称" htmlFor="teacher-map-title" required>
            <Input
              id="teacher-map-title"
              value={title}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </FormField>
          <FormField label="简介（可选）" htmlFor="teacher-map-desc">
            <Textarea
              id="teacher-map-desc"
              value={description}
              maxLength={2000}
              rows={3}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </FormField>
          <FormField label="布局方向">
            <SimpleSelect
              ariaLabel="教师导图布局方向"
              value={layoutDirection}
              disabled={busy}
              onValueChange={(value) => {
                if (value === 'RIGHT' || value === 'DOWN') setLayoutDirection(value);
              }}
              options={LAYOUT_OPTIONS}
            />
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
            onClick={() => void onSubmit({ title, description, layoutDirection })}
          >
            {busy ? <Spinner /> : <Check />} 保存设置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
