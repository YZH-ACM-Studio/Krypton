import {
  ArrowLeftRight,
  ArrowRightLeft,
  ExternalLink,
  Link2,
  LockKeyhole,
  Plus,
  Save,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { Input, SearchInput } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import {
  loadNodeProblems,
  mindmapProblemHref,
  mutateAdminNodeProblem,
  searchAdminMindmapProblems,
} from './api';
import { resolveRootBranchSides } from './layout';
import { mergeMindmapTagDraft } from './tree';
import type { MindmapLayoutDirection, MindmapNode, PanelProblem, ProblemOption } from './types';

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

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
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

function ProblemSearchResults({
  anchor,
  open,
  searching,
  searchError,
  searchResults,
  mountedDocIds,
  disabled,
  onPick,
}: {
  anchor: HTMLElement | null;
  open: boolean;
  searching: boolean;
  searchError: string | null;
  searchResults: ProblemOption[];
  mountedDocIds: ReadonlySet<number>;
  disabled: boolean;
  onPick: (problem: ProblemOption) => void;
}) {
  const rect = useAnchorRect(anchor, open);
  if (!open || !rect || typeof document === 'undefined') return null;
  const frame = searchResultsFrame(rect);
  return createPortal(
    <div
      data-mindmap-problem-search="results"
      className="z-50 overflow-auto rounded-lg border border-line bg-surface-raised p-1 text-sm shadow-pop"
      style={{
        position: 'fixed',
        left: rect.left,
        top: frame.top,
        width: rect.width,
        maxHeight: frame.maxHeight,
      }}
    >
      {searchError ? <p className="px-3 py-3 text-xs text-danger-fg">{searchError}</p> : null}
      {!searching && !searchError && !searchResults.length ? (
        <p className="px-3 py-3 text-xs text-fg-subtle">没有匹配题目</p>
      ) : null}
      {searchResults.map((problem) => {
        const alreadyMounted = mountedDocIds.has(problem.docId);
        return (
          <Button
            key={problem.docId}
            type="button"
            variant="ghost"
            className="h-auto w-full justify-start whitespace-normal"
            disabled={disabled || alreadyMounted}
            onClick={() => onPick(problem)}
          >
            <span className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium text-fg">{problem.title}</span>
              <span className="font-mono text-2xs text-fg-subtle">{problem.pid}</span>
            </span>
            {alreadyMounted ? (
              <Badge variant="outline" size="sm">
                已挂载
              </Badge>
            ) : problem.hidden ? (
              <Badge variant="outline" size="sm">
                {problem.inSchoolBank ? '校本题库' : '隐藏'}
              </Badge>
            ) : null}
          </Button>
        );
      })}
    </div>,
    document.body,
  );
}

export function MindmapInspector({
  mapId,
  node,
  nodes,
  rootId,
  layoutDirection,
  referenceCount,
  busy,
  problemRefreshToken = 0,
  onSave,
  onMoveSide,
  onCreateChild,
  onCreateSibling,
  onDelete,
  onOpenMigrate,
  onProblemsChanged,
  onDirtyChange,
}: {
  mapId: string;
  node: MindmapNode | null;
  nodes: MindmapNode[];
  rootId: string | null;
  layoutDirection: MindmapLayoutDirection;
  referenceCount: number;
  busy: boolean;
  problemRefreshToken?: number;
  onSave: (node: MindmapNode, fields: Record<string, unknown>) => Promise<void>;
  onMoveSide: (node: MindmapNode, side: 'left' | 'right') => void;
  onCreateChild: (node: MindmapNode) => void;
  onCreateSibling: (node: MindmapNode) => void;
  onDelete: (node: MindmapNode) => void;
  onOpenMigrate: (node: MindmapNode) => void;
  onProblemsChanged: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  if (!node) {
    return (
      <section className="grid h-full min-h-0 place-items-center px-8 text-center">
        <EmptyState
          compact
          icon={<Link2 />}
          title="选择节点开始编辑"
          description="节点字段与公共挂题在这里维护；结构调整从左侧大纲完成。"
        />
      </section>
    );
  }
  return (
    <NodeInspectorForm
      key={node._id}
      mapId={mapId}
      node={node}
      nodes={nodes}
      rootId={rootId}
      layoutDirection={layoutDirection}
      referenceCount={referenceCount}
      busy={busy}
      problemRefreshToken={problemRefreshToken}
      onSave={onSave}
      onMoveSide={onMoveSide}
      onCreateChild={onCreateChild}
      onCreateSibling={onCreateSibling}
      onDelete={onDelete}
      onOpenMigrate={onOpenMigrate}
      onProblemsChanged={onProblemsChanged}
      onDirtyChange={onDirtyChange}
    />
  );
}

function NodeInspectorForm({
  mapId,
  node,
  nodes,
  rootId,
  layoutDirection,
  referenceCount,
  busy,
  problemRefreshToken,
  onSave,
  onMoveSide,
  onCreateChild,
  onCreateSibling,
  onDelete,
  onOpenMigrate,
  onProblemsChanged,
  onDirtyChange,
}: {
  mapId: string;
  node: MindmapNode;
  nodes: MindmapNode[];
  rootId: string | null;
  layoutDirection: MindmapLayoutDirection;
  referenceCount: number;
  busy: boolean;
  problemRefreshToken: number;
  onSave: (node: MindmapNode, fields: Record<string, unknown>) => Promise<void>;
  onMoveSide: (node: MindmapNode, side: 'left' | 'right') => void;
  onCreateChild: (node: MindmapNode) => void;
  onCreateSibling: (node: MindmapNode) => void;
  onDelete: (node: MindmapNode) => void;
  onOpenMigrate: (node: MindmapNode) => void;
  onProblemsChanged: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [topic, setTopic] = useState(node.topic);
  const [description, setDescription] = useState(node.description || '');
  const [color, setColor] = useState(node.color || '');
  const [tags, setTags] = useState(node.tags);
  const [tagDraft, setTagDraft] = useState('');
  const [mountedProblems, setMountedProblems] = useState<PanelProblem[]>([]);
  const [mountedLoading, setMountedLoading] = useState(false);
  const [mountedError, setMountedError] = useState<string | null>(null);
  const [problemActionBusy, setProblemActionBusy] = useState(false);
  const [problemActionError, setProblemActionError] = useState<string | null>(null);
  const [problemQuery, setProblemQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ProblemOption[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchAnchor, setSearchAnchor] = useState<HTMLDivElement | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);

  const isRoot = node._id === rootId;

  useEffect(() => {
    if (isRoot) {
      setMountedProblems([]);
      setMountedError(null);
      setMountedLoading(false);
      return undefined;
    }
    let cancelled = false;
    setMountedLoading(true);
    setMountedError(null);
    void loadNodeProblems(mapId, node._id, true, false)
      .then((problems) => {
        if (!cancelled) setMountedProblems(problems);
      })
      .catch((error: unknown) => {
        if (!cancelled) setMountedError(error instanceof Error ? error.message : '关联题目加载失败');
      })
      .finally(() => {
        if (!cancelled) setMountedLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isRoot, mapId, node._id, problemRefreshToken, localRefresh]);

  useEffect(() => {
    const query = problemQuery.trim();
    if (!query || isRoot) {
      setSearchResults([]);
      setSearchError(null);
      setSearching(false);
      return undefined;
    }
    const controller = new AbortController();
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void searchAdminMindmapProblems(query, controller.signal)
        .then(setSearchResults)
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          setSearchResults([]);
          setSearchError(error instanceof Error ? error.message : '题目搜索失败');
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isRoot, problemQuery]);

  const effectiveTags = mergeMindmapTagDraft(tags, tagDraft);
  const submittedTopic = topic.trim();
  const submittedDescription = description.trim();
  const nodeFieldsDirty =
    submittedTopic !== node.topic ||
    (!isRoot &&
      (submittedDescription !== (node.description || '') ||
        color !== (node.color || '') ||
        !sameStrings(effectiveTags, node.tags)));
  const dirty =
    nodeFieldsDirty || topic !== node.topic || (!isRoot && description !== (node.description || ''));

  const nodeFieldsDirtyRef = useRef(nodeFieldsDirty);
  nodeFieldsDirtyRef.current = nodeFieldsDirty;
  const seenNodeVersion = useRef(node.updatedAt);

  useEffect(() => {
    if (seenNodeVersion.current === node.updatedAt) return;
    seenNodeVersion.current = node.updatedAt;
    if (nodeFieldsDirtyRef.current) return;
    setTopic(node.topic);
    setDescription(node.description || '');
    setColor(node.color || '');
    setTags(node.tags);
    setTagDraft('');
  }, [node.color, node.description, node.tags, node.topic, node.updatedAt]);

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  const rootSide = rootId ? resolveRootBranchSides(nodes, rootId).get(node._id) : undefined;
  const isRootBranch = node.parentId === rootId;
  const mountedDocIds = new Set(mountedProblems.map((item) => item.docId));

  const addTag = () => {
    if (referenceCount > 0) return;
    const next = mergeMindmapTagDraft(tags, tagDraft);
    setTags(next);
    setTagDraft('');
  };

  const handleAttachProblem = useCallback(
    async (problem: ProblemOption) => {
      if (problemActionBusy) return;
      setProblemActionBusy(true);
      setProblemActionError(null);
      try {
        await mutateAdminNodeProblem('attach', { nodeId: node._id, docId: problem.docId });
        setProblemQuery('');
        setSearchResults([]);
        setLocalRefresh((v) => v + 1);
        await onProblemsChanged();
        toast.success(`已挂载 ${problem.pid}`);
      } catch (error: unknown) {
        setProblemActionError(error instanceof Error ? error.message : '挂载题目失败');
      } finally {
        setProblemActionBusy(false);
      }
    },
    [node._id, onProblemsChanged, problemActionBusy],
  );

  const handleDetachProblem = useCallback(
    async (problem: PanelProblem) => {
      if (problemActionBusy) return;
      setProblemActionBusy(true);
      setProblemActionError(null);
      try {
        await mutateAdminNodeProblem('detach', { nodeId: node._id, docId: problem.docId });
        setLocalRefresh((v) => v + 1);
        await onProblemsChanged();
        toast.success(`已解绑 ${problem.pid}`);
      } catch (error: unknown) {
        setProblemActionError(error instanceof Error ? error.message : '解绑题目失败');
      } finally {
        setProblemActionBusy(false);
      }
    },
    [node._id, onProblemsChanged, problemActionBusy],
  );

  return (
    <section className="flex h-full min-h-0 flex-col">
      <header className="px-4 pt-4 pb-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-2xs font-medium text-fg-subtle">公共节点检查器</p>
            <h2 className="mt-1 truncate text-lg font-semibold text-fg">{node.topic}</h2>
          </div>
          {dirty ? (
            <Badge variant="soft" tone="warning" className="shrink-0">
              未保存
            </Badge>
          ) : (
            <Badge variant="outline" className="shrink-0">
              已同步
            </Badge>
          )}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => onCreateChild(node)} disabled={busy}>
            <Plus /> 子节点
          </Button>
          {node.parentId ? (
            <Button type="button" size="sm" variant="secondary" onClick={() => onCreateSibling(node)} disabled={busy}>
              <Plus /> 同级
            </Button>
          ) : null}
          {!isRoot ? (
            <Button type="button" size="sm" variant="secondary" onClick={() => onOpenMigrate(node)} disabled={busy}>
              <ArrowRightLeft /> 批量迁移题目
            </Button>
          ) : null}
          {!isRoot ? (
            <Button type="button" size="sm" variant="danger-soft" onClick={() => onDelete(node)} disabled={busy}>
              <Trash2 /> 删除
            </Button>
          ) : null}
        </div>
      </header>

      <ScrollArea className="min-h-0 flex-1 border-t border-line-subtle">
        <div className="flex flex-col gap-6 p-4">
          <div className="flex flex-col gap-5">
            <FormField label="名称" htmlFor="mindmap-topic">
              <Input
                id="mindmap-topic"
                value={topic}
                maxLength={100}
                onChange={(event) => setTopic(event.target.value)}
              />
            </FormField>
            {isRoot ? null : (
              <>
                <FormField label="说明" htmlFor="mindmap-description">
                  <Textarea
                    id="mindmap-description"
                    value={description}
                    maxLength={2000}
                    rows={3}
                    onChange={(event) => setDescription(event.target.value)}
                    placeholder="补充这个公共知识点的范围或学习目标"
                  />
                </FormField>
                <FormField label="颜色" htmlFor="mindmap-color">
                  <SimpleSelect
                    id="mindmap-color"
                    value={color}
                    onValueChange={setColor}
                    options={COLOR_OPTIONS}
                    contentClassName="[&_[role=option]]:min-h-10"
                  />
                </FormField>
              </>
            )}
          </div>

          {!isRoot && layoutDirection === 'RIGHT' && isRootBranch ? (
            <div className="rounded-md bg-surface-sunken p-3">
              <div className="flex items-center gap-2 text-xs font-medium text-fg">
                <ArrowLeftRight className="size-3.5 text-fg-subtle" /> 根分支方向
              </div>
              <p className="mt-1 text-xs text-fg-subtle">只决定相对左右；节点绝对位置始终由结构自动计算。</p>
              <div className="mt-3 grid grid-cols-2 gap-2">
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

          {isRoot ? null : (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="mindmap-tag" className="text-sm font-medium text-fg">
                  规范标签
                </label>
                {referenceCount > 0 ? (
                  <Badge variant="outline" size="sm">
                    <LockKeyhole className="size-3" /> {referenceCount} 道公共/校本题保护中
                  </Badge>
                ) : null}
              </div>
              {referenceCount > 0 ? (
                <Alert tone="warning">
                  此节点被 {referenceCount} 道公开题或学校题库题引用，规范标签和节点删除受公共保护（未公开私题不会锁死公共节点）。如需调整标签或删除节点，请先使用「批量迁移题目」。
                </Alert>
              ) : (
                <p className="text-xs text-fg-subtle">
                  公共节点路径标签是题目全局 tag 的唯一派生源。
                </p>
              )}
              <div className="flex flex-wrap gap-1.5">
                {tags.map((tag) => (
                  <Badge key={tag} variant="soft" tone="neutral" className="pr-0">
                    {tag}
                    {referenceCount === 0 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        iconOnly
                        onClick={() => setTags((current) => current.filter((value) => value !== tag))}
                        aria-label={`移除标签 ${tag}`}
                      >
                        <X />
                      </Button>
                    ) : null}
                  </Badge>
                ))}
                {!tags.length ? <span className="text-xs text-fg-subtle">暂无标签</span> : null}
              </div>
              {referenceCount === 0 ? (
                <div className="flex gap-2">
                  <Input
                    id="mindmap-tag"
                    value={tagDraft}
                    onChange={(event) => setTagDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ',') {
                        event.preventDefault();
                        addTag();
                      }
                    }}
                    placeholder="输入规范标签，回车添加"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    iconOnly
                    onClick={addTag}
                    disabled={!tagDraft.trim()}
                    aria-label="添加标签"
                  >
                    <Plus />
                  </Button>
                </div>
              ) : null}
            </div>
          )}

          {isRoot ? null : (
            <div className="flex flex-col gap-3 border-t border-line-subtle pt-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-fg">公共节点挂载题目</h3>
                  <p className="mt-0.5 text-xs text-fg-subtle">
                    修改将直接更新题目的公共知识归属并重算规范标签。已公开或已加入学校题库的题目不能移除最后一个已发布公共节点。
                  </p>
                </div>
                <span className="shrink-0 text-xs text-fg-subtle tabular">{mountedProblems.length} 道</span>
              </div>
              <div ref={setSearchAnchor}>
                <SearchInput
                  value={problemQuery}
                  onChange={(event) => setProblemQuery(event.target.value)}
                  placeholder="搜索题号或标题挂载到此节点"
                  trailing={searching ? <Spinner /> : undefined}
                />
                <ProblemSearchResults
                  anchor={searchAnchor}
                  open={!!problemQuery.trim()}
                  searching={searching}
                  searchError={searchError}
                  searchResults={searchResults}
                  mountedDocIds={mountedDocIds}
                  disabled={busy || problemActionBusy}
                  onPick={(problem) => void handleAttachProblem(problem)}
                />
              </div>
              {problemActionError ? <Alert tone="danger">{problemActionError}</Alert> : null}
              {mountedLoading ? <p className="py-3 text-xs text-fg-subtle">正在加载挂载题目…</p> : null}
              {mountedError ? <Alert tone="danger">{mountedError}</Alert> : null}
              {!mountedLoading && !mountedError && mountedProblems.length ? (
                <div className="flex flex-col gap-1.5">
                  {mountedProblems.slice(0, 60).map((problem) => (
                    <div
                      key={`${problem.domainId}:${problem.docId}`}
                      className="flex min-h-11 items-center gap-2 rounded-md border border-line bg-surface px-2.5 py-2"
                    >
                      <a
                        href={mindmapProblemHref(problem)}
                        className="min-w-0 flex-1 hover:underline"
                        target="_blank"
                        rel="noreferrer"
                      >
                        <span className="block truncate text-xs font-medium text-fg">{problem.title}</span>
                        <span className="flex items-center gap-1.5 font-mono text-2xs text-fg-subtle">
                          <span>{problem.pid}</span>
                          {problem.inSchoolBank ? (
                            <Badge variant="outline" size="sm">
                              校本题库
                            </Badge>
                          ) : problem.hidden ? (
                            <Badge variant="outline" size="sm">
                              隐藏
                            </Badge>
                          ) : (
                            <Badge variant="outline" size="sm">
                              公开
                            </Badge>
                          )}
                        </span>
                      </a>
                      <a
                        href={mindmapProblemHref(problem)}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`打开题目 ${problem.pid}`}
                        className="text-fg-subtle hover:text-fg"
                      >
                        <ExternalLink className="size-3.5" />
                      </a>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        iconOnly
                        disabled={busy || problemActionBusy}
                        aria-label={`解绑题目 ${problem.pid}`}
                        onClick={() => void handleDetachProblem(problem)}
                      >
                        <Unlink />
                      </Button>
                    </div>
                  ))}
                  {mountedProblems.length > 60 ? (
                    <p className="px-1 text-2xs text-fg-subtle">
                      当前仅显示前 60 道直接挂载题目，批量迁移会覆盖本节点下全部题目。
                    </p>
                  ) : null}
                </div>
              ) : null}
              {!mountedLoading && !mountedError && !mountedProblems.length ? (
                <p className="rounded-md border border-dashed border-line px-3 py-4 text-center text-xs text-fg-subtle">
                  当前节点暂无直接挂载题目
                </p>
              ) : null}
            </div>
          )}

          {!isRoot ? (
            <Alert
              tone="danger"
              title="危险操作"
              action={(
                <Button type="button" size="sm" variant="danger-soft" disabled={busy} onClick={() => onDelete(node)}>
                  <Trash2 /> 删除节点
                </Button>
              )}
            >
              仅允许删除无子节点且无公开/学校题库引用的叶子节点。
            </Alert>
          ) : null}
        </div>
      </ScrollArea>

      <footer className="border-t border-line-subtle bg-surface-sunken p-3">
        <Button
          type="button"
          variant="primary"
          className="w-full"
          disabled={busy || !dirty || !topic.trim()}
          onClick={() =>
            void onSave(
              node,
              isRoot
                ? { topic: submittedTopic }
                : {
                    topic: submittedTopic,
                    description: submittedDescription,
                    color,
                    ...(referenceCount === 0 ? { tags: effectiveTags } : {}),
                  },
            )
          }
        >
          {busy ? <Spinner /> : <Save />}
          保存节点
        </Button>
      </footer>
    </section>
  );
}
