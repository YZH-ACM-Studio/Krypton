import { isRecord } from '@hydrooj/common';
import { ReactFlowProvider } from '@xyflow/react';
import {
  Copy,
  ExternalLink,
  GitFork,
  GitPullRequestArrow,
  Link2,
  Network,
  Plus,
  RefreshCw,
  Sparkles,
  Unlink,
} from 'lucide-react';
import { type JSX, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  alertDialog,
  confirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { Input, SearchInput } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { loadNodeProblems, mindmapProblemHref, virtualAccountHref } from '@/pages/mindmap/api';
import { MindmapCanvas } from '@/pages/mindmap/canvas';
import { MindmapOutline } from '@/pages/mindmap/outline';
import type {
  MindmapLayoutDirection,
  MindmapNode,
  PanelProblem,
  PublicMindmap,
  TeacherMindmap,
  TeacherMindmapEditorSnapshot,
} from '@/pages/mindmap/types';
import { TeacherMindmapEditor } from '@/pages/teach/mindmaps/editor';
import { UpstreamPullDiffDialog } from '@/pages/teach/mindmaps/pull-diff-dialog';
import {
  readCourseMindmapWorkspace,
  type ChapterDraft,
  type CourseAvailablePublicMap,
  type CourseAvailableTeacherMap,
  type CourseMindmapBindingState,
  type CourseMindmapWorkspace,
} from '../types';
import { type CourseEditorPageData, initialChapterDrafts } from './model';

export interface CourseMindmapTabProps {
  data: CourseEditorPageData;
  chapters: ChapterDraft[];
  dirty?: boolean;
  onDirty: () => void;
  active: boolean;
  onChaptersReplaced: (next: ChapterDraft[]) => void;
  /** Sync chapters replaced by server without marking the course form dirty. */
  onChaptersSynced?: (next: ChapterDraft[]) => void;
  onWorkspaceChange?: (next: CourseMindmapWorkspace) => void;
  onOpenChapter?: (chapterId: number, sectionId: number | null) => void;
  /**
   * Element outside the course form. Interactive controls inside the embedded editor
   * render here so they cannot submit the ancestor course form.
   */
  editorHost?: HTMLElement | null;
}

const PANEL_DESCRIPTION = '绑定公共导图（只读自动同步上游）或个人教师导图，按知识点生成章节，并在课程页为学生呈现统一导图视图。';
const GENERATE_LABEL = '从知识点生成章节';
const SEARCH_PLACEHOLDER = '搜索知识点';

const LAYOUT_OPTIONS: Array<{ value: MindmapLayoutDirection; label: string }> = [
  { value: 'RIGHT', label: '中心向左右展开' },
  { value: 'DOWN', label: '从上向下展开' },
];

const BINDING_BADGE_META: Record<
  CourseMindmapBindingState,
  { label: string; tone: 'neutral' | 'info' | 'success' }
> = {
  unbound: { label: '未绑定', tone: 'neutral' },
  public_readonly: { label: '公共导图 · 只读', tone: 'info' },
  teacher_owned: { label: '本人教师导图 · 可编辑', tone: 'success' },
  teacher_readonly_other: { label: '他人教师导图 · 只读', tone: 'neutral' },
};

function resolveInitialWorkspace(data: CourseEditorPageData): CourseMindmapWorkspace | null {
  if (data.mindmapWorkspace) return data.mindmapWorkspace;
  const pageData = typeof window !== 'undefined' ? window.__KRYPTON_BOOTSTRAP__?.page?.data : undefined;
  if (isRecord(pageData) && isRecord(pageData.mindmapWorkspace)) {
    return readCourseMindmapWorkspace(pageData.mindmapWorkspace);
  }
  return null;
}

function courseIdOf(data: CourseEditorPageData): string {
  const course = data.tdoc;
  const raw = course?.docId ?? course?._id ?? '';
  return String(raw);
}

function readReplacedChapters(body: unknown): ChapterDraft[] | null {
  if (!isRecord(body) || !Object.hasOwn(body, 'chapters') || body.chapters == null) return null;
  const raw = body.chapters;
  const serialized = typeof raw === 'string' ? raw : Array.isArray(raw) ? JSON.stringify(raw) : null;
  if (!serialized) return null;
  const next = initialChapterDrafts(serialized);
  return next.length > 0 ? next : null;
}

function readGenerateResult(body: unknown): { summary: string; notices: string[] } {
  if (!isRecord(body)) return { summary: '章节已按导图更新。', notices: [] };
  const notices =
    Array.isArray(body.notices) && body.notices.every((item) => typeof item === 'string') ? body.notices : [];
  if (typeof body.createdChapters !== 'number' || typeof body.createdSections !== 'number') {
    return { summary: '章节已按导图更新。', notices };
  }
  if (body.createdChapters === 0 && body.createdSections === 0) {
    return { summary: '已按导图更新现有章节。', notices };
  }
  return { summary: `已新增 ${body.createdChapters} 章、${body.createdSections} 节。`, notices };
}

async function postCourseMindmapOperation(
  tid: string,
  params: Record<string, string>,
  fallback: string,
): Promise<Record<string, unknown>> {
  if (!tid) throw new TypeError('课程编号无效');
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    body.set(key, value);
  }
  const response = await fetchHydroResponse(domainPath(`/course/${encodeURIComponent(tid)}/edit`), {
    method: 'POST',
    body,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, fallback));
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) throw new Error('服务器返回的课程导图操作结果格式无效');
  return parsed;
}

function toTeacherEditorSnapshot(workspace: CourseMindmapWorkspace): TeacherMindmapEditorSnapshot | null {
  if (!workspace.mindmap || workspace.mindmap.kind !== 'teacher') return null;
  const teacherMap: TeacherMindmap = workspace.mindmap;
  return {
    map: teacherMap,
    nodes: workspace.nodes,
    canEdit: workspace.canEditStructure,
    canClone: workspace.canCloneToOwn,
    boundCourses: workspace.boundCourses,
    ...(workspace.upstreamPublicMap
      ? {
          sourcePublicMapSummary: {
            _id: workspace.upstreamPublicMap._id,
            title: workspace.upstreamPublicMap.title,
            publicVisibility: workspace.upstreamPublicMap.publicVisibility,
            updatedAt: workspace.upstreamPublicMap.updatedAt,
          },
        }
      : {}),
  };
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

function parentIdsOf(nodes: readonly MindmapNode[]): Set<string> {
  const known = new Set(nodes.map((node) => node._id));
  const parents = new Set<string>();
  for (const node of nodes) {
    if (node.parentId && known.has(node.parentId)) parents.add(node.parentId);
  }
  return parents;
}

function emphasizedIdsOf(nodes: readonly MindmapNode[], search: string): ReadonlySet<string> | undefined {
  const normalized = search.trim().toLocaleLowerCase('zh-CN');
  if (!normalized) return undefined;
  const ids = new Set<string>();
  for (const node of nodes) {
    const haystack = `${node.topic} ${node.description ?? ''} ${node.tags.join(' ')}`.toLocaleLowerCase('zh-CN');
    if (haystack.includes(normalized)) ids.add(node._id);
  }
  return ids;
}

function PublicMindmapReadonlyPreview({
  map,
  nodes,
  search,
}: {
  map: PublicMindmap;
  nodes: MindmapNode[];
  search: string;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(map.rootNodeId);
  const [expanded, setExpanded] = useState<Set<string>>(() => parentIdsOf(nodes));
  const [canvasCollapsed, setCanvasCollapsed] = useState<Set<string>>(() => new Set());
  const [problems, setProblems] = useState<PanelProblem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedId(map.rootNodeId);
    setExpanded(parentIdsOf(nodes));
  }, [map._id, map.rootNodeId, nodes]);

  useEffect(() => {
    if (!selectedId) {
      setProblems([]);
      setError(null);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void loadNodeProblems(map._id, selectedId, false, true)
      .then((list) => {
        if (!cancelled) setProblems(list);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '关联题目加载失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [map._id, selectedId]);

  const selected = selectedId ? nodes.find((node) => node._id === selectedId) ?? null : null;
  const emphasizedIds = useMemo(() => emphasizedIdsOf(nodes, search), [nodes, search]);
  const zeroCounts = useMemo(() => ({}), []);

  return (
    <ReactFlowProvider>
      <div className="flex min-h-140 w-full min-w-0 flex-1 flex-col gap-3 xl:flex-row">
        <section
          aria-label="公共导图大纲"
          className="flex min-h-80 w-full min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-surface xl:w-64 xl:shrink-0"
        >
          <MindmapOutline
            nodes={nodes}
            rootId={map.rootNodeId}
            selectedId={selectedId}
            expanded={expanded}
            referenceCounts={zeroCounts}
            emphasizedIds={emphasizedIds}
            busy
            onSelect={(id) => setSelectedId(id)}
            onExpandedChange={setExpanded}
            onMove={() => undefined}
            onCreateChild={() => undefined}
            onCreateSibling={() => undefined}
            onDelete={() => undefined}
          />
        </section>

        <section
          aria-label="公共导图画布"
          className="relative min-h-96 min-w-0 flex-1 overflow-hidden rounded-lg border border-line bg-surface"
        >
          <div className="absolute inset-0">
            <MindmapCanvas
              nodes={nodes}
              config={map}
              selectedId={selectedId}
              onSelect={setSelectedId}
              collapsed={canvasCollapsed}
              onCollapsedChange={setCanvasCollapsed}
              emphasizedIds={emphasizedIds}
              fitMaxZoom={1}
            />
          </div>
        </section>

        <section
          aria-label="公共节点题目预览"
          className="flex min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-surface xl:w-80 xl:shrink-0"
        >
          <header className="border-b border-line-subtle px-4 py-3">
            {selected ? (
              <>
                <p className="text-2xs font-medium text-fg-subtle">公共知识节点（只读）</p>
                <h3 className="mt-0.5 truncate text-md font-semibold text-fg">{selected.topic}</h3>
                {selected.description ? <p className="mt-1 text-xs text-fg-muted">{selected.description}</p> : null}
                {selected.tags.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {selected.tags.map((tag) => (
                      <Badge key={tag} variant="outline" size="sm">
                        {tag}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              <EmptyState compact icon={<Sparkles />} title="选择一个节点预览公开题目" />
            )}
          </header>
          <ScrollArea className="min-h-0 flex-1">
            {loading ? <p className="py-8 text-center text-xs text-fg-subtle">正在加载公开题目…</p> : null}
            {error ? <div className="p-3"><Alert tone="danger">{error}</Alert></div> : null}
            {!loading && !error && problems.length === 0 ? (
              <p className="py-8 text-center text-xs text-fg-subtle">该节点下暂无公开题目</p>
            ) : null}
            {!loading && !error && problems.length > 0 ? (
              <ul className="divide-y divide-line-subtle">
                {problems.map((problem) => (
                  <li key={`${problem.domainId}:${problem.docId}`}>
                    <a
                      href={mindmapProblemHref(problem)}
                      target="_blank"
                      rel="noreferrer"
                      className="flex min-h-11 items-center gap-2 px-3 py-2 hover:bg-surface-hover"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-fg">{problem.title}</span>
                        <span className="font-mono text-2xs text-fg-subtle">{problem.pid}</span>
                      </span>
                      <ExternalLink className="size-3.5 shrink-0 text-fg-subtle" />
                    </a>
                  </li>
                ))}
              </ul>
            ) : null}
          </ScrollArea>
        </section>
      </div>
    </ReactFlowProvider>
  );
}

function areMindmapTabPropsEqual(prev: CourseMindmapTabProps, next: CourseMindmapTabProps): boolean {
  if (!prev.active && !next.active) {
    return prev.data === next.data && prev.editorHost === next.editorHost;
  }
  return (
    prev.data === next.data &&
    prev.chapters === next.chapters &&
    prev.dirty === next.dirty &&
    prev.onDirty === next.onDirty &&
    prev.active === next.active &&
    prev.onChaptersReplaced === next.onChaptersReplaced &&
    prev.onChaptersSynced === next.onChaptersSynced &&
    prev.onWorkspaceChange === next.onWorkspaceChange &&
    prev.onOpenChapter === next.onOpenChapter &&
    prev.editorHost === next.editorHost
  );
}

function CourseMindmapTabImpl({
  data,
  chapters,
  dirty,
  active,
  onChaptersReplaced,
  onChaptersSynced,
  onWorkspaceChange,
  onOpenChapter,
  editorHost,
}: CourseMindmapTabProps): JSX.Element {
  const tid = courseIdOf(data);
  const isEdit = data.page_name === 'course_edit';
  const initialWorkspace = useMemo(() => resolveInitialWorkspace(data), [data]);
  const [workspace, setWorkspace] = useState<CourseMindmapWorkspace | null>(initialWorkspace);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [openedOnce, setOpenedOnce] = useState(false);

  // Dialog states
  const [bindDialogOpen, setBindDialogOpen] = useState(false);
  const [forkDialogOpen, setForkDialogOpen] = useState(false);
  const [forkSourceMapId, setForkSourceMapId] = useState<string>('');
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [cloneDialogOpen, setCloneDialogOpen] = useState(false);
  const [pullDiffOpen, setPullDiffOpen] = useState(false);

  const pendingRef = useRef(false);
  const workspaceRef = useRef<CourseMindmapWorkspace | null>(initialWorkspace);

  useEffect(() => {
    workspaceRef.current = initialWorkspace;
    setWorkspace(initialWorkspace);
  }, [initialWorkspace]);

  useEffect(() => {
    if (dirty !== true) {
      setActionError((current) => (current.startsWith('请先保存课程修改，再') ? '' : current));
    }
  }, [dirty]);

  useEffect(() => {
    if (active && workspace && workspace.bindingState !== 'unbound') {
      setOpenedOnce(true);
    }
  }, [active, workspace]);

  const guardDirty = useCallback(
    (actionLabel: string): boolean => {
      if (dirty !== true) return false;
      setActionError(`请先保存课程修改，再${actionLabel}。`);
      return true;
    },
    [dirty],
  );

  const syncWorkspaceResponse = useCallback(
    (body: Record<string, unknown>) => {
      if (isRecord(body.mindmapWorkspace)) {
        const nextWs = readCourseMindmapWorkspace(body.mindmapWorkspace);
        workspaceRef.current = nextWs;
        setWorkspace(nextWs);
        onWorkspaceChange?.(nextWs);
      }
      const nextChapters = readReplacedChapters(body);
      if (nextChapters) {
        if (onChaptersSynced) onChaptersSynced(nextChapters);
        else onChaptersReplaced(nextChapters);
      }
    },
    [onChaptersReplaced, onChaptersSynced, onWorkspaceChange],
  );

  const runAction = async (task: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setBusy(true);
    setActionError('');
    try {
      await task();
    } catch (error: unknown) {
      setActionError(error instanceof Error && error.message ? error.message : '导图操作失败');
    } finally {
      pendingRef.current = false;
      setBusy(false);
    }
  };

  const openBindDialog = useCallback(() => {
    if (guardDirty('变更课程绑定的知识导图')) return;
    setBindDialogOpen(true);
  }, [guardDirty]);

  const openForkModalFor = useCallback(
    (publicMapId: string) => {
      if (guardDirty('派生个人导图')) return;
      setForkSourceMapId(publicMapId);
      setForkDialogOpen(true);
    },
    [guardDirty],
  );

  const openCreateDialog = useCallback(() => {
    if (guardDirty('新建教师导图')) return;
    setCreateDialogOpen(true);
  }, [guardDirty]);

  const openCloneDialog = useCallback(() => {
    if (guardDirty('复制教师导图')) return;
    setCloneDialogOpen(true);
  }, [guardDirty]);

  const handleBindMindmap = async (targetMindmapId: string) => {
    if (!workspace || !targetMindmapId) return;
    if (guardDirty('绑定知识导图')) {
      setBindDialogOpen(false);
      return;
    }
    if (workspace.boundMindmapId && workspace.boundMindmapId !== targetMindmapId) {
      const confirmed = await confirmDialog(
        '更换知识导图将自动剥离当前课程章节上原有的知识点来源标记（不会删除章节和题目）。确认更换？',
        { title: '更换绑定导图', confirmLabel: '确认更换' },
      );
      if (!confirmed) return;
    }
    await runAction(async () => {
      const body = await postCourseMindmapOperation(
        tid,
        {
          operation: 'bind_mindmap',
          mindmapId: targetMindmapId,
          expectedMindmapId: workspace.boundMindmapId ?? '',
        },
        '绑定知识导图失败',
      );
      syncWorkspaceResponse(body);
      setBindDialogOpen(false);
      toast.success('已更新课程绑定导图');
    });
  };

  const handleUnbindMindmap = async () => {
    if (!workspace || !workspace.boundMindmapId) return;
    if (guardDirty('解绑知识导图')) return;
    const confirmed = await confirmDialog(
      '解绑导图不会删除公共导图或您的个人导图，但会剥离当前课程章节上的知识点来源标记。确认解绑？',
      { title: '解绑知识导图', confirmLabel: '确认解绑' },
    );
    if (!confirmed) return;
    await runAction(async () => {
      const body = await postCourseMindmapOperation(
        tid,
        {
          operation: 'unbind_mindmap',
          expectedMindmapId: workspace.boundMindmapId ?? '',
        },
        '解绑知识导图失败',
      );
      syncWorkspaceResponse(body);
      toast.success('已解绑课程导图');
    });
  };

  const handleForkPublicMindmap = async (publicMapId: string, title: string) => {
    if (guardDirty('派生个人导图')) {
      setForkDialogOpen(false);
      return;
    }
    await runAction(async () => {
      const body = await postCourseMindmapOperation(
        tid,
        {
          operation: 'fork_public_mindmap',
          publicMapId,
          ...(title.trim() ? { title: title.trim() } : {}),
        },
        '派生个人导图失败',
      );
      syncWorkspaceResponse(body);
      setForkDialogOpen(false);
      const remapped = typeof body.remappedChapters === 'number' ? body.remappedChapters : 0;
      toast.success(
        remapped > 0
          ? `已派生到您的名下并切换绑定，自动重映射 ${remapped} 个章节/小节关联`
          : '已派生到您的名下并切换为可编辑导图',
      );
    });
  };

  const handleCreateTeacherMindmap = async (input: {
    title: string;
    description: string;
    layoutDirection: MindmapLayoutDirection;
  }) => {
    if (guardDirty('新建教师导图')) {
      setCreateDialogOpen(false);
      return;
    }
    await runAction(async () => {
      const body = await postCourseMindmapOperation(
        tid,
        {
          operation: 'create_teacher_mindmap',
          title: input.title.trim(),
          ...(input.description.trim() ? { description: input.description.trim() } : {}),
          layoutDirection: input.layoutDirection,
        },
        '新建教师导图失败',
      );
      syncWorkspaceResponse(body);
      setCreateDialogOpen(false);
      toast.success('已新建个人教师导图并绑定到本课程');
    });
  };

  const handleCloneTeacherMindmap = async (input: { title: string; bindToCourse: boolean }) => {
    if (!workspace?.boundMindmapId) return;
    if (guardDirty('复制教师导图')) {
      setCloneDialogOpen(false);
      return;
    }
    await runAction(async () => {
      const body = await postCourseMindmapOperation(
        tid,
        {
          operation: 'clone_teacher_mindmap',
          sourceMapId: workspace.boundMindmapId ?? '',
          ...(input.title.trim() ? { title: input.title.trim() } : {}),
          bindToCourse: String(input.bindToCourse),
        },
        '复制教师导图失败',
      );
      syncWorkspaceResponse(body);
      setCloneDialogOpen(false);
      if (input.bindToCourse) {
        toast.success('已复制一份到您名下并切换本课程绑定');
      } else {
        const newMapId = typeof body.mindmapId === 'string' ? body.mindmapId : '';
        toast.success('已复制到「我的导图」');
        if (newMapId) {
          await alertDialog('副本已创建到您的个人导图列表，本课程仍保留原绑定。', {
            title: '复制成功',
            confirmLabel: '知道了',
          });
        }
      }
    });
  };

  const handleGenerateChapters = async () => {
    if (!isEdit || !workspace?.canGenerateChapters) return;
    if (guardDirty('从知识点生成章节')) return;
    const accepted = await confirmDialog(
      '根节点的下一层会变成章，再下一层变成小节，更深的内容写进小节正文。已有视频、题目或收集的章节会保留。',
      { title: GENERATE_LABEL, confirmLabel: '生成' },
    );
    if (!accepted) return;
    await runAction(async () => {
      const body = await postCourseMindmapOperation(
        tid,
        { operation: 'generate_chapters' },
        '从知识点生成章节失败',
      );
      const replaced = readReplacedChapters(body);
      if (replaced) {
        if (onChaptersSynced) onChaptersSynced(replaced);
        else onChaptersReplaced(replaced);
      }
      const { summary, notices } = readGenerateResult(body);
      await alertDialog([summary, ...notices].join('\n'), { title: '章节已按导图更新', confirmLabel: '查看章节' });
      window.location.assign(domainPath(`/course/${encodeURIComponent(tid)}/edit`));
    });
  };

  const handleTeacherSnapshotChange = useCallback(
    (nextSnap: TeacherMindmapEditorSnapshot) => {
      const current = workspaceRef.current;
      if (!current) return;
      const updatedUpstream = current.upstreamPublicMap
        ? (() => {
            const nextUpstreamUpdatedAt =
              nextSnap.sourcePublicMapSummary?.updatedAt ?? current.upstreamPublicMap.updatedAt;
            return {
              ...current.upstreamPublicMap,
              ...(nextSnap.sourcePublicMapSummary
                ? {
                    title: nextSnap.sourcePublicMapSummary.title,
                    publicVisibility: nextSnap.sourcePublicMapSummary.publicVisibility,
                  }
                : {}),
              updatedAt: nextUpstreamUpdatedAt,
              hasUpdates: isUpstreamNewer(nextUpstreamUpdatedAt, nextSnap.map.sourcePublicMapSyncedAt),
            };
          })()
        : null;
      const updated: CourseMindmapWorkspace = {
        ...current,
        mindmap: nextSnap.map,
        nodes: nextSnap.nodes,
        boundCourses: nextSnap.boundCourses,
        ...(current.upstreamPublicMap && updatedUpstream ? { upstreamPublicMap: updatedUpstream } : {}),
      };
      workspaceRef.current = updated;
      setWorkspace(updated);
      onWorkspaceChange?.(updated);
    },
    [onWorkspaceChange],
  );

  const teacherSnapshot = useMemo(
    () => (workspace ? toTeacherEditorSnapshot(workspace) : null),
    [workspace],
  );

  if (!workspace) {
    return (
      <div id="course-mindmap-settings" hidden={!active}>
        {data.tdoc?.mindmapId ? <input type="hidden" name="mindmapId" value={String(data.tdoc.mindmapId)} /> : null}
        <Panel title="知识导图" description={PANEL_DESCRIPTION}>
          <Alert tone="danger">课程编辑页缺少导图工作区数据（mindmapWorkspace）</Alert>
        </Panel>
      </div>
    );
  }

  const badgeMeta = BINDING_BADGE_META[workspace.bindingState];
  const publicBoundMap = workspace.mindmap?.kind === 'public' ? workspace.mindmap : null;
  const teacherOtherOwnerName =
    workspace.mindmap?.kind === 'teacher' && 'ownerName' in workspace.mindmap ? workspace.mindmap.ownerName : undefined;

  const editorBody =
    openedOnce && workspace.mindmap ? (
      teacherSnapshot ? (
        <TeacherMindmapEditor
          initialSnapshot={teacherSnapshot}
          onSnapshotChange={handleTeacherSnapshotChange}
          chapters={chapters}
          onOpenChapter={onOpenChapter}
          search={search}
          onCloneToOwn={workspace.canCloneToOwn ? openCloneDialog : undefined}
          embedded
        />
      ) : publicBoundMap ? (
        <PublicMindmapReadonlyPreview map={publicBoundMap} nodes={workspace.nodes} search={search} />
      ) : null
    ) : null;

  const renderedEditor = editorHost
    ? editorBody
      ? createPortal(editorBody, editorHost)
      : null
    : editorHost === null
      ? null
      : editorBody;

  return (
    <div id="course-mindmap-settings" hidden={!active} className="flex min-h-0 flex-1 flex-col gap-4">
      <input type="hidden" name="mindmapId" value={workspace.boundMindmapId ?? ''} />

      <Panel title="知识导图" description={PANEL_DESCRIPTION}>
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface-sunken px-3 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant="soft" tone={badgeMeta.tone} size="sm">
                {badgeMeta.label}
              </Badge>
              {workspace.mindmap ? (
                <span className="truncate text-sm font-semibold text-fg">{workspace.mindmap.title}</span>
              ) : (
                <span className="text-sm text-fg-muted">尚未绑定知识导图</span>
              )}
              {publicBoundMap?.virtualOwner ? (
                <a
                  href={virtualAccountHref(publicBoundMap.virtualOwner.uid)}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Badge variant="outline" size="sm">
                    {publicBoundMap.virtualOwner.uname}
                  </Badge>
                </a>
              ) : null}
              {workspace.bindingState === 'teacher_readonly_other' && teacherOtherOwnerName ? (
                <Badge variant="outline" size="sm">
                  归属：{teacherOtherOwnerName}
                </Badge>
              ) : null}
              {workspace.bindingState === 'teacher_owned' && workspace.upstreamPublicMap ? (
                <Badge
                  variant="soft"
                  tone={workspace.upstreamPublicMap.hasUpdates ? 'info' : 'neutral'}
                  size="sm"
                >
                  {workspace.upstreamPublicMap.hasUpdates
                    ? `上游《${workspace.upstreamPublicMap.title}》有更新`
                    : `派生自《${workspace.upstreamPublicMap.title}》`}
                </Badge>
              ) : null}
              {workspace.bindingState === 'teacher_owned' && workspace.boundCourses.length > 0 ? (
                <Badge variant="outline" size="sm">
                  已绑定 {workspace.boundCourses.length} 门课程
                </Badge>
              ) : null}
            </div>

            {isEdit ? (
              <div className="flex flex-wrap items-center gap-2">
                {workspace.bindingState === 'public_readonly' && workspace.canForkPublic && publicBoundMap ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={() => openForkModalFor(publicBoundMap._id)}
                  >
                    <GitFork /> 在此基础上自定义（派生到我名下）
                  </Button>
                ) : null}

                {workspace.bindingState === 'teacher_readonly_other' && workspace.canCloneToOwn ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={openCloneDialog}
                  >
                    <Copy /> 复制一份到我名下
                  </Button>
                ) : null}

                {workspace.bindingState === 'teacher_owned' && workspace.upstreamPublicMap ? (
                  <Button
                    type="button"
                    variant={workspace.upstreamPublicMap.hasUpdates ? 'soft' : 'secondary'}
                    size="sm"
                    disabled={busy}
                    onClick={() => setPullDiffOpen(true)}
                  >
                    <GitPullRequestArrow /> 检查上游更新
                  </Button>
                ) : null}

                {workspace.bindingState === 'teacher_owned' && workspace.mindmap ? (
                  <Button asChild variant="ghost" size="sm">
                    <a href={domainPath(`/teach/mindmaps/${encodeURIComponent(workspace.mindmap._id)}/edit`)}>
                      <ExternalLink /> 独立页编辑
                    </a>
                  </Button>
                ) : null}

                {workspace.canGenerateChapters && workspace.mindmap ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy || dirty === true}
                    title={dirty === true ? '请先保存课程' : GENERATE_LABEL}
                    onClick={() => void handleGenerateChapters()}
                  >
                    {GENERATE_LABEL}
                  </Button>
                ) : null}

                {workspace.mindmap ? (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={openBindDialog}
                    >
                      <RefreshCw /> 更换导图
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void handleUnbindMindmap()}
                    >
                      <Unlink /> 解绑
                    </Button>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>

          {workspace.bindingState === 'public_readonly' ? (
            <Alert tone="info">
              当前课程只读绑定公共导图，自动跟随全站公共更新，无法原地修改公共树。如需调整本课知识点顺序、增删节点或维护本课专属题单，请点击「在此基础上自定义（派生到我名下）」。
            </Alert>
          ) : null}

          {workspace.bindingState === 'unbound' ? (
            <EmptyState
              icon={<Network />}
              title="这门课尚未绑定知识导图"
              description="可以选择只读绑定全站公共导图、复用已有个人导图，或基于公共导图派生 / 新建空白教师导图。"
              action={
                isEdit ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button type="button" variant="primary" size="sm" disabled={busy} onClick={openBindDialog}>
                      <Link2 /> 选择并绑定导图
                    </Button>
                    {workspace.availablePublicMaps.length > 0 ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => openForkModalFor(workspace.availablePublicMaps[0]?._id ?? '')}
                      >
                        <GitFork /> 基于公共导图派生
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={openCreateDialog}
                    >
                      <Plus /> 新建空白教师导图
                    </Button>
                  </div>
                ) : undefined
              }
            />
          ) : (
            <SearchInput
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
              }}
              placeholder={SEARCH_PLACEHOLDER}
              aria-label={SEARCH_PLACEHOLDER}
              size="sm"
              autoComplete="off"
            />
          )}

          {dirty === true && !actionError ? (
            <Alert tone="warning">请先保存课程修改，再变更知识导图绑定、派生、新建、复制或从知识点生成章节。</Alert>
          ) : null}

          {actionError ? <Alert tone="danger">{actionError}</Alert> : null}
        </div>
      </Panel>

      {renderedEditor}

      <BindCourseMindmapDialog
        open={bindDialogOpen}
        currentBoundId={workspace.boundMindmapId}
        publicMaps={workspace.availablePublicMaps}
        teacherMaps={workspace.availableTeacherMaps}
        busy={busy}
        onOpenChange={setBindDialogOpen}
        onConfirm={handleBindMindmap}
      />

      <CowForkConfirmDialog
        open={forkDialogOpen}
        publicMaps={workspace.availablePublicMaps}
        initialPublicMapId={forkSourceMapId || publicBoundMap?._id || workspace.availablePublicMaps[0]?._id || ''}
        isCurrentBoundPublic={workspace.bindingState === 'public_readonly'}
        busy={busy}
        onOpenChange={setForkDialogOpen}
        onConfirm={handleForkPublicMindmap}
      />

      <CreateCourseTeacherMindmapDialog
        open={createDialogOpen}
        defaultTitle={data.tdoc?.title ? `${data.tdoc.title} · 知识导图` : ''}
        busy={busy}
        onOpenChange={setCreateDialogOpen}
        onConfirm={handleCreateTeacherMindmap}
      />

      <CloneOtherTeacherMindmapDialog
        open={cloneDialogOpen}
        sourceTitle={workspace.mindmap?.title ?? ''}
        busy={busy}
        onOpenChange={setCloneDialogOpen}
        onConfirm={handleCloneTeacherMindmap}
      />

      {workspace.bindingState === 'teacher_owned' && workspace.mindmap ? (
        <UpstreamPullDiffDialog
          open={pullDiffOpen}
          mapId={workspace.mindmap._id}
          onOpenChange={setPullDiffOpen}
          onApplied={(result) => {
            handleTeacherSnapshotChange(result);
          }}
        />
      ) : null}
    </div>
  );
}

function BindCourseMindmapDialog({
  open,
  currentBoundId,
  publicMaps,
  teacherMaps,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  currentBoundId: string | null;
  publicMaps: readonly CourseAvailablePublicMap[];
  teacherMaps: readonly CourseAvailableTeacherMap[];
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (mapId: string) => Promise<void>;
}) {
  const [selectedId, setSelectedId] = useState(currentBoundId ?? '');

  useEffect(() => {
    if (open) setSelectedId(currentBoundId ?? publicMaps[0]?._id ?? teacherMaps[0]?._id ?? '');
  }, [currentBoundId, open, publicMaps, teacherMaps]);

  const options = [
    ...teacherMaps.map((map) => ({
      value: map._id,
      label: map.title,
      hint: '我的导图 · 可编辑',
    })),
    ...publicMaps.map((map) => ({
      value: map._id,
      label: map.title,
      hint: map.publicVisibility === 'teachers_only' ? '公共导图（仅教师）· 只读' : '公共导图（公开）· 只读',
    })),
  ];

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="md" onClose={busy ? undefined : () => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>绑定知识导图</DialogTitle>
          <DialogDescription>
            选择一张全站已发布公共导图（只读跟随上游）或您名下的个人教师导图绑定到本课程。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          {options.length === 0 ? (
            <Alert tone="warning">暂无可绑定的公共导图或个人导图，请先新建空白教师导图。</Alert>
          ) : (
            <FormField label="选择导图" required>
              <SimpleSelect
                ariaLabel="选择绑定导图"
                value={selectedId}
                disabled={busy}
                onValueChange={setSelectedId}
                options={options}
                contentClassName="[&_[role=option]]:min-h-10"
              />
            </FormField>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !selectedId || selectedId === currentBoundId}
            onClick={() => void onConfirm(selectedId)}
          >
            {busy ? <Spinner /> : <Link2 />} 确认绑定
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CowForkConfirmDialog({
  open,
  publicMaps,
  initialPublicMapId,
  isCurrentBoundPublic,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  publicMaps: readonly CourseAvailablePublicMap[];
  initialPublicMapId: string;
  isCurrentBoundPublic: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (publicMapId: string, title: string) => Promise<void>;
}) {
  const [publicMapId, setPublicMapId] = useState(initialPublicMapId);
  const [title, setTitle] = useState('');

  useEffect(() => {
    if (open) {
      setPublicMapId(initialPublicMapId);
      setTitle('');
    }
  }, [initialPublicMapId, open]);

  const targetMap = publicMaps.find((item) => item._id === publicMapId) ?? null;

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="md" onClose={busy ? undefined : () => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>在此基础上自定义（派生到我名下）</DialogTitle>
          <DialogDescription>
            将从公共导图写时复制（CoW）一份个人教师导图副本并自动绑定到本课程。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <Alert tone="info">
            派生操作会为您创建一份完全独立的个人教师导图副本（复制全部节点结构与本域可用公开/校本题指针），自动切换本课程绑定，并自动重映射现有课程章节与小节的知识点关联；不会修改任何全站公共导图。后续可随时「检查上游更新」按需增量合入。
          </Alert>
          {!isCurrentBoundPublic && publicMaps.length > 0 ? (
            <FormField label="选择上游公共导图" required>
              <SimpleSelect
                ariaLabel="派生源公共导图"
                value={publicMapId}
                disabled={busy}
                onValueChange={setPublicMapId}
                options={publicMaps.map((map) => ({
                  value: map._id,
                  label: map.title,
                  hint: map.publicVisibility === 'teachers_only' ? '仅教师组卷' : '全站公开',
                }))}
              />
            </FormField>
          ) : null}
          <FormField label="个人导图名称（留空则沿用公共导图名称）" htmlFor="cow-fork-title">
            <Input
              id="cow-fork-title"
              value={title}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={targetMap?.title ?? '导图名称'}
            />
          </FormField>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !publicMapId}
            onClick={() => void onConfirm(publicMapId, title)}
          >
            {busy ? <Spinner /> : <GitFork />} 确认派生并开始编辑
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateCourseTeacherMindmapDialog({
  open,
  defaultTitle,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  defaultTitle: string;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (input: { title: string; description: string; layoutDirection: MindmapLayoutDirection }) => Promise<void>;
}) {
  const [title, setTitle] = useState(defaultTitle);
  const [description, setDescription] = useState('');
  const [layoutDirection, setLayoutDirection] = useState<MindmapLayoutDirection>('RIGHT');

  useEffect(() => {
    if (open) {
      setTitle(defaultTitle);
      setDescription('');
      setLayoutDirection('RIGHT');
    }
  }, [defaultTitle, open]);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="md" onClose={busy ? undefined : () => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>新建空白教师导图并绑定</DialogTitle>
          <DialogDescription>创建一张仅归属您个人的空白教师导图，并立即绑定到当前课程。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="导图名称" htmlFor="course-create-teacher-map-title" required>
            <Input
              id="course-create-teacher-map-title"
              value={title}
              maxLength={100}
              autoFocus
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </FormField>
          <FormField label="简介（可选）" htmlFor="course-create-teacher-map-desc">
            <Textarea
              id="course-create-teacher-map-desc"
              value={description}
              maxLength={2000}
              rows={2}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </FormField>
          <FormField label="布局方向">
            <SimpleSelect
              ariaLabel="新建教师导图布局方向"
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
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || !title.trim()}
            onClick={() => void onConfirm({ title, description, layoutDirection })}
          >
            {busy ? <Spinner /> : <Plus />} 创建并绑定
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CloneOtherTeacherMindmapDialog({
  open,
  sourceTitle,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  sourceTitle: string;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (input: { title: string; bindToCourse: boolean }) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [bindToCourse, setBindToCourse] = useState(true);

  useEffect(() => {
    if (open) {
      setTitle(sourceTitle ? `${sourceTitle}（副本）` : '');
      setBindToCourse(true);
    }
  }, [open, sourceTitle]);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="md" onClose={busy ? undefined : () => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>复制一份到我名下</DialogTitle>
          <DialogDescription>
            将复制该教师导图的结构及您当前有权选用的题目指针到您的个人导图（无权查看的他人私有题会自动过滤）。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="新导图名称" htmlFor="clone-other-teacher-map-title">
            <Input
              id="clone-other-teacher-map-title"
              value={title}
              maxLength={100}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </FormField>
          <Checkbox
            checked={bindToCourse}
            disabled={busy}
            onCheckedChange={setBindToCourse}
            label="复制后立即将本课程切换绑定到我的新副本"
            description="勾选后会自动重映射本课程已有章节的知识点关联，并立刻进入可编辑状态。"
          />
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={() => void onConfirm({ title, bindToCourse })}
          >
            {busy ? <Spinner /> : <Copy />} 确认复制
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const CourseMindmapTab = memo(CourseMindmapTabImpl, areMindmapTabPropsEqual);
