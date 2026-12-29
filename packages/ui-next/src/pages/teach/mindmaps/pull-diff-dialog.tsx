import { AlertTriangle, Check, GitPullRequestArrow, Plus } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/display';
import { toast } from '@/components/ui/toast';
import {
  applyTeacherUpstreamDiffApi,
  previewTeacherUpstreamDiffApi,
  type ApplyUpstreamPullDiffResponse,
} from '@/pages/mindmap/api';
import type { UpstreamPullDiffPreview } from '@/pages/mindmap/types';

export interface UpstreamPullDiffDialogProps {
  open: boolean;
  mapId: string;
  onOpenChange: (open: boolean) => void;
  onApplied: (result: ApplyUpstreamPullDiffResponse) => void;
}

const UNAVAILABLE_REASON: Record<'no_source_map' | 'source_map_deleted' | 'source_map_unpublished', string> = {
  no_source_map: '当前导图是纯自建导图，没有关联的上游公共导图。',
  source_map_deleted: '上游公共导图已被删除，本地导图不受影响并可继续独立编辑。',
  source_map_unpublished: '上游公共导图当前处于草稿或不可访问状态，暂无法检查增量更新。',
};

export function UpstreamPullDiffDialog({
  open,
  mapId,
  onOpenChange,
  onApplied,
}: UpstreamPullDiffDialogProps) {
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<UpstreamPullDiffPreview | null>(null);
  const [selectedNewNodeIds, setSelectedNewNodeIds] = useState<Set<string>>(() => new Set());
  const [includeNewNodeProblems, setIncludeNewNodeProblems] = useState(true);
  const [selectedProblemsByTeacherNode, setSelectedProblemsByTeacherNode] = useState<Record<string, Set<number>>>({});

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPreview(null);
    void previewTeacherUpstreamDiffApi(mapId)
      .then((data) => {
        if (cancelled) return;
        setPreview(data);
        setSelectedNewNodeIds(new Set(data.newNodes.map((node) => node.publicNodeId)));
        const initialProblems: Record<string, Set<number>> = {};
        for (const group of data.newProblemsByNode) {
          const cap = Math.max(0, group.remainingCapacity);
          initialProblems[group.teacherNodeId] = new Set(group.newProblems.slice(0, cap).map((item) => item.docId));
        }
        setSelectedProblemsByTeacherNode(initialProblems);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : '检查上游更新失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mapId, open]);

  const newNodeById = useMemo(
    () => new Map((preview?.newNodes ?? []).map((node) => [node.publicNodeId, node])),
    [preview?.newNodes],
  );

  const toggleNewNode = (publicNodeId: string, checked: boolean) => {
    if (!preview) return;
    setSelectedNewNodeIds((current) => {
      const next = new Set(current);
      if (checked) {
        // Selecting a child must also select any unmapped ancestor in `newNodes`.
        let cursor = newNodeById.get(publicNodeId);
        const seen = new Set<string>();
        while (cursor && !seen.has(cursor.publicNodeId)) {
          seen.add(cursor.publicNodeId);
          next.add(cursor.publicNodeId);
          cursor = newNodeById.get(cursor.parentPublicNodeId);
        }
      } else {
        // Unselecting a parent must also unselect any descendants in `newNodes`.
        const toRemove = new Set<string>([publicNodeId]);
        let grew = true;
        while (grew) {
          grew = false;
          for (const candidate of preview.newNodes) {
            if (!toRemove.has(candidate.publicNodeId) && toRemove.has(candidate.parentPublicNodeId)) {
              toRemove.add(candidate.publicNodeId);
              grew = true;
            }
          }
        }
        for (const id of toRemove) next.delete(id);
      }
      return next;
    });
  };

  const toggleNodeProblem = (teacherNodeId: string, docId: number, checked: boolean) => {
    setSelectedProblemsByTeacherNode((current) => {
      const existing = new Set(current[teacherNodeId] ?? []);
      if (checked) existing.add(docId);
      else existing.delete(docId);
      return { ...current, [teacherNodeId]: existing };
    });
  };

  const toggleGroupProblems = (teacherNodeId: string, docIds: number[], remainingCapacity: number, selectAll: boolean) => {
    setSelectedProblemsByTeacherNode((current) => ({
      ...current,
      [teacherNodeId]: selectAll ? new Set(docIds.slice(0, Math.max(0, remainingCapacity))) : new Set<number>(),
    }));
  };

  const totalSelectedNewNodes = selectedNewNodeIds.size;
  const totalSelectedExistingNodeProblems = useMemo(() => {
    let count = 0;
    for (const set of Object.values(selectedProblemsByTeacherNode)) count += set.size;
    return count;
  }, [selectedProblemsByTeacherNode]);

  const totalSelectedNewNodeProblems = useMemo(() => {
    if (!preview || !includeNewNodeProblems) return 0;
    let count = 0;
    for (const node of preview.newNodes) {
      if (selectedNewNodeIds.has(node.publicNodeId)) count += node.availableProblemDocIds.length;
    }
    return count;
  }, [includeNewNodeProblems, preview, selectedNewNodeIds]);

  const hasAvailableUpstream = Boolean(preview && preview.hasUpstream && !preview.upstreamUnavailableReason);
  const noIncrementalItems = Boolean(
    preview && preview.newNodes.length === 0 && preview.newProblemsByNode.length === 0,
  );
  const isEmptySyncAction = hasAvailableUpstream && noIncrementalItems;
  const upstreamHasUnackedUpdate = Boolean(
    hasAvailableUpstream &&
      preview?.sourcePublicMapUpdatedAt &&
      (!preview.sourcePublicMapSyncedAt || preview.sourcePublicMapUpdatedAt > preview.sourcePublicMapSyncedAt),
  );

  const canApply =
    hasAvailableUpstream &&
    (noIncrementalItems || totalSelectedNewNodes > 0 || totalSelectedExistingNodeProblems > 0);

  const handleApply = async () => {
    if (!preview || !canApply || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const addPublicNodeIds = preview.newNodes
        .filter((node) => selectedNewNodeIds.has(node.publicNodeId))
        .map((node) => node.publicNodeId);
      const addProblemsByNodeId: Record<string, number[]> = {};
      if (includeNewNodeProblems) {
        for (const node of preview.newNodes) {
          if (selectedNewNodeIds.has(node.publicNodeId) && node.availableProblemDocIds.length > 0) {
            addProblemsByNodeId[node.publicNodeId] = node.availableProblemDocIds;
          }
        }
      }
      for (const group of preview.newProblemsByNode) {
        const picked = selectedProblemsByTeacherNode[group.teacherNodeId];
        if (!picked || picked.size === 0) continue;
        const ordered = group.newProblems
          .filter((entry) => picked.has(entry.docId))
          .map((entry) => entry.docId);
        if (ordered.length > 0) addProblemsByNodeId[group.teacherNodeId] = ordered;
      }

      const result = await applyTeacherUpstreamDiffApi(mapId, {
        expectedUpdatedAt: preview.teacherMapUpdatedAt,
        addPublicNodeIds,
        addProblemsByNodeId,
      });
      if (result.addedNodeIds.length === 0 && result.addedProblemCount === 0) {
        toast.success('已标记为已同步');
      } else {
        toast.success(
          `已合入 ${result.addedNodeIds.length} 个新节点、${result.addedProblemCount} 条题目指针`,
        );
      }
      onApplied(result);
      onOpenChange(false);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '合并上游更新失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent size="lg" onClose={submitting ? undefined : () => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>检查上游公共导图更新</DialogTitle>
          <DialogDescription>
            {preview?.sourcePublicMapTitle
              ? `对比上游公共导图「${preview.sourcePublicMapTitle}」的新增节点与推荐题目。`
              : '预览可纯增量合入的上游更新内容。'}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          <Alert tone="info">
            仅增量追加您勾选的节点与题目指针，绝不覆盖、重命名、移动或删除您本地的任何调整。
          </Alert>

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-fg-muted">
              <Spinner /> 正在比对上游公共导图…
            </div>
          ) : null}

          {error ? <Alert tone="danger">{error}</Alert> : null}

          {!loading && preview && preview.upstreamUnavailableReason ? (
            <Alert tone="warning">{UNAVAILABLE_REASON[preview.upstreamUnavailableReason]}</Alert>
          ) : null}

          {!loading && preview && preview.hasUpstream && !preview.upstreamUnavailableReason ? (
            <>
              {noIncrementalItems ? (
                <div className="rounded-lg border border-line bg-surface-sunken px-4 py-8 text-center text-sm text-fg-muted">
                  {upstreamHasUnackedUpdate
                    ? '上游无新增节点或推荐题目（可能仅进行了改名、重排或删除节点）。点击下方「标记为已同步」可推进同步时间戳并消除更新提示，本地内容保持不变。'
                    : '当前导图已是最新，暂无可增量合入的新节点或新推荐题目。'}
                </div>
              ) : null}

              {preview.newNodes.length > 0 ? (
                <section className="flex flex-col gap-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-fg">
                      上游新增公共节点（{selectedNewNodeIds.size}/{preview.newNodes.length}）
                    </h3>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={submitting}
                        onClick={() => setSelectedNewNodeIds(new Set(preview.newNodes.map((n) => n.publicNodeId)))}
                      >
                        全选
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={submitting}
                        onClick={() => setSelectedNewNodeIds(new Set())}
                      >
                        清空
                      </Button>
                    </div>
                  </div>
                  <Checkbox
                    checked={includeNewNodeProblems}
                    disabled={submitting}
                    onCheckedChange={setIncludeNewNodeProblems}
                    label="拉入新增节点时，同时追加该节点下当前可用的公开/学校题库题指针"
                  />
                  <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-2">
                    {preview.newNodes.map((node) => {
                      const checked = selectedNewNodeIds.has(node.publicNodeId);
                      return (
                        <div
                          key={node.publicNodeId}
                          className="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-surface-hover"
                          style={{ paddingLeft: `${8 + Math.max(0, node.depth - 1) * 16}px` }}
                        >
                          <Checkbox
                            checked={checked}
                            disabled={submitting}
                            onCheckedChange={(value) => toggleNewNode(node.publicNodeId, value)}
                            label={(
                              <span className="flex flex-wrap items-center gap-1.5">
                                <Plus className="size-3.5 text-success-fg" />
                                <span className="font-medium text-fg">{node.topic}</span>
                                {node.availableProblemDocIds.length > 0 ? (
                                  <Badge variant="outline" size="sm">
                                    +{node.availableProblemDocIds.length} 道推荐题
                                  </Badge>
                                ) : null}
                              </span>
                            )}
                            description={node.description}
                          />
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {preview.newProblemsByNode.length > 0 ? (
                <section className="flex flex-col gap-2.5">
                  <h3 className="text-sm font-semibold text-fg">
                    既有映射节点的新增公开/校本题指针（已选 {totalSelectedExistingNodeProblems} 道）
                  </h3>
                  <div className="flex flex-col gap-3">
                    {preview.newProblemsByNode.map((group) => {
                      const picked = selectedProblemsByTeacherNode[group.teacherNodeId] ?? new Set<number>();
                      const allDocIds = group.newProblems.map((item) => item.docId);
                      const atLimit = group.remainingCapacity <= 0;
                      return (
                        <div key={group.teacherNodeId} className="rounded-lg border border-line bg-surface p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-fg">{group.teacherNodeTopic}</span>
                              <Badge variant="outline" size="sm">
                                当前 {group.currentCount}/500 · 剩余可加 {group.remainingCapacity}
                              </Badge>
                            </div>
                            <div className="flex items-center gap-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={submitting || atLimit}
                                onClick={() =>
                                  toggleGroupProblems(group.teacherNodeId, allDocIds, group.remainingCapacity, true)
                                }
                              >
                                全选
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={submitting}
                                onClick={() =>
                                  toggleGroupProblems(group.teacherNodeId, allDocIds, group.remainingCapacity, false)
                                }
                              >
                                清空
                              </Button>
                            </div>
                          </div>
                          <div className="flex flex-col gap-1.5 border-t border-line-subtle pt-2">
                            {group.newProblems.map((entry) => {
                              const checked = picked.has(entry.docId);
                              const disabledRow = submitting || (!checked && picked.size >= group.remainingCapacity);
                              return (
                                <Checkbox
                                  key={entry.docId}
                                  checked={checked}
                                  disabled={disabledRow}
                                  onCheckedChange={(value) => toggleNodeProblem(group.teacherNodeId, entry.docId, value)}
                                  label={(
                                    <span className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-mono text-xs text-fg-subtle">{entry.pid}</span>
                                      <span className="text-sm text-fg">{entry.title}</span>
                                      {entry.inSchoolBank ? (
                                        <Badge variant="outline" size="sm">
                                          校本题库
                                        </Badge>
                                      ) : (
                                        <Badge variant="outline" size="sm">
                                          公开
                                        </Badge>
                                      )}
                                    </span>
                                  )}
                                />
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {preview.deletedUpstreamNodes.length > 0 ? (
                <section className="flex flex-col gap-2">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-fg">
                    <AlertTriangle className="size-4 text-warning-fg" />
                    上游已删除节点提示（仅提示，本地完整保留）
                  </h3>
                  <div className="flex flex-wrap gap-2 rounded-lg border border-warning-line bg-warning-soft p-3">
                    {preview.deletedUpstreamNodes.map((item) => (
                      <Badge key={item.teacherNodeId} variant="soft" tone="warning" size="sm">
                        {item.teacherNodeTopic} · 上游已删除（本地保留）
                      </Badge>
                    ))}
                  </div>
                </section>
              ) : null}
            </>
          ) : null}
        </DialogBody>

        <DialogFooter>
          <Button type="button" variant="secondary" disabled={submitting} onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          <Button type="button" variant="primary" disabled={!canApply || submitting} onClick={() => void handleApply()}>
            {submitting ? <Spinner /> : isEmptySyncAction ? <Check /> : <GitPullRequestArrow />}
            {isEmptySyncAction
              ? '标记为已同步'
              : `合入所选（${totalSelectedNewNodes} 节点 · ${totalSelectedExistingNodeProblems + totalSelectedNewNodeProblems} 题）`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function UpstreamSyncStatusBadge({
  sourcePublicMapTitle,
  hasUpdates,
}: {
  sourcePublicMapTitle?: string;
  hasUpdates: boolean;
}) {
  if (!sourcePublicMapTitle) return null;
  return hasUpdates ? (
    <Badge variant="soft" tone="info" size="sm">
      上游《{sourcePublicMapTitle}》有更新
    </Badge>
  ) : (
    <Badge variant="outline" size="sm">
      <Check className="size-3" /> 源自《{sourcePublicMapTitle}》
    </Badge>
  );
}
