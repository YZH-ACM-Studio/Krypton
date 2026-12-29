import { isRecord } from '@hydrooj/common';
import { Loader2, Network, RefreshCw, Tag, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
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
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';

const PUBLIC_NODES_PATH = '/problem/school-bank/public-nodes';
const LOAD_ERROR_FALLBACK = '加载公共知识导图节点失败';
const DEFAULT_TITLE = '选择公共知识导图节点';
const DEFAULT_DESCRIPTION =
  '公开到学校题库或全站题库前，请至少选择 1 个已发布的公共知识导图节点，便于其他老师检索。确认后您在私有导图中的挂载位置将完整保留，且不会向其他老师暴露。';

export interface PublicMindmapNodePickerOption {
  id: string;
  mapId: string;
  mapTitle: string;
  publicVisibility: 'public' | 'teachers_only';
  title: string;
  pathText: string;
  tags: string[];
}

export interface PublicMindmapNodePickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  problemTitle?: string;
  initialSelectedNodeIds?: string[];
  confirmLabel?: string;
  submitting?: boolean;
  error?: string | null;
  onConfirm: (selectedNodeIds: string[]) => Promise<void> | void;
}

interface GroupedPublicMindmap {
  mapId: string;
  mapTitle: string;
  publicVisibility: 'public' | 'teachers_only';
  nodes: PublicMindmapNodePickerOption[];
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseOption(raw: unknown): PublicMindmapNodePickerOption | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const mapId = nonEmptyString(raw.mapId);
  const mapTitle = nonEmptyString(raw.mapTitle);
  const visibility = raw.publicVisibility;
  if (!id || !mapId || !mapTitle) return null;
  if (visibility !== 'public' && visibility !== 'teachers_only') return null;

  const title = nonEmptyString(raw.title) ?? nonEmptyString(raw.topic) ?? nonEmptyString(raw.label);
  const pathText = nonEmptyString(raw.pathText) ?? nonEmptyString(raw.label) ?? title;
  if (!title || !pathText) return null;

  const inheritedTags = Array.isArray(raw.inheritedTags) ? readStringList(raw.inheritedTags) : null;
  const ownTags = readStringList(raw.tags);
  const tags = inheritedTags && inheritedTags.length > 0 ? inheritedTags : ownTags;

  return {
    id,
    mapId,
    mapTitle,
    publicVisibility: visibility,
    title,
    pathText,
    tags,
  };
}

export function parsePublicMindmapNodePickerResponse(payload: unknown): PublicMindmapNodePickerOption[] {
  if (!isRecord(payload)) {
    throw new TypeError('公共导图节点响应格式无效');
  }
  const rawList = Object.hasOwn(payload, 'nodes')
    ? payload.nodes
    : Object.hasOwn(payload, 'items')
      ? payload.items
      : null;
  if (!Array.isArray(rawList)) {
    throw new TypeError('公共导图节点列表格式无效');
  }
  const options: PublicMindmapNodePickerOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    const parsed = parseOption(entry);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    options.push(parsed);
  }
  return options;
}

function normalizeInitialSelection(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function PublicMindmapNodePickerDialog({
  open,
  onOpenChange,
  title = DEFAULT_TITLE,
  description = DEFAULT_DESCRIPTION,
  problemTitle,
  initialSelectedNodeIds,
  confirmLabel = '挂载并继续',
  submitting = false,
  error = null,
  onConfirm,
}: PublicMindmapNodePickerDialogProps): JSX.Element | null {
  const [options, setOptions] = useState<PublicMindmapNodePickerOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>(() => normalizeInitialSelection(initialSelectedNodeIds));
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const mountedRef = useRef(true);
  const initialKey = (initialSelectedNodeIds ?? []).join('\u001F');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setSelectedIds(normalizeInitialSelection(initialSelectedNodeIds));
    setSearch('');
    setLocalError(null);
  }, [open, initialKey]);

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);

    fetchHydroResponse(
      domainPath(PUBLIC_NODES_PATH),
      {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      },
      LOAD_ERROR_FALLBACK,
    )
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(await readHydroResponseError(response, `${LOAD_ERROR_FALLBACK}（HTTP ${response.status}）`));
        }
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new Error('服务器返回了无法解析的公共导图节点响应');
        }
        return parsePublicMindmapNodePickerResponse(body);
      })
      .then((parsed) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setOptions(parsed);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (caught !== null && typeof caught === 'object' && 'name' in caught && caught.name === 'AbortError') return;
        const message = caught instanceof Error && caught.message.trim() ? caught.message : LOAD_ERROR_FALLBACK;
        setLoadError(message);
      })
      .finally(() => {
        if (!controller.signal.aborted && mountedRef.current) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [open, reloadTick]);

  const optionById = useMemo(() => new Map(options.map((item) => [item.id, item])), [options]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const validSelectedIds = useMemo(() => {
    if (options.length === 0) return selectedIds;
    return selectedIds.filter((id) => optionById.has(id));
  }, [options.length, optionById, selectedIds]);

  const selectedOptions = useMemo(
    () =>
      validSelectedIds
        .map((id) => optionById.get(id))
        .filter((item): item is PublicMindmapNodePickerOption => item !== undefined),
    [optionById, validSelectedIds],
  );

  const previewTags = useMemo(() => {
    const tags: string[] = [];
    const seen = new Set<string>();
    for (const option of selectedOptions) {
      for (const tag of option.tags) {
        if (seen.has(tag)) continue;
        seen.add(tag);
        tags.push(tag);
      }
    }
    return tags;
  }, [selectedOptions]);

  const groupedMaps = useMemo<GroupedPublicMindmap[]>(() => {
    const needle = search.trim().toLowerCase();
    const groups = new Map<string, GroupedPublicMindmap>();
    for (const option of options) {
      if (needle) {
        const haystacks = [option.title, option.pathText, option.mapTitle, ...option.tags];
        if (!haystacks.some((part) => part.toLowerCase().includes(needle))) continue;
      }
      let group = groups.get(option.mapId);
      if (!group) {
        group = {
          mapId: option.mapId,
          mapTitle: option.mapTitle,
          publicVisibility: option.publicVisibility,
          nodes: [],
        };
        groups.set(option.mapId, group);
      }
      group.nodes.push(option);
    }
    return [...groups.values()];
  }, [options, search]);

  const toggleNode = useCallback((nodeId: string) => {
    setLocalError(null);
    setSelectedIds((current) => {
      if (current.includes(nodeId)) return current.filter((id) => id !== nodeId);
      return [...current, nodeId];
    });
  }, []);

  const busy = submitting || localSubmitting;
  const visibleError = error || localError;

  const handleClose = useCallback(() => {
    if (busy) return;
    onOpenChange(false);
  }, [busy, onOpenChange]);

  const handleConfirm = async () => {
    if (busy || loading || validSelectedIds.length === 0) return;
    setLocalError(null);
    setLocalSubmitting(true);
    try {
      await onConfirm(validSelectedIds);
    } catch (caught: unknown) {
      if (mountedRef.current) {
        setLocalError(caught instanceof Error && caught.message.trim() ? caught.message : '操作失败，请重试');
      }
    } finally {
      if (mountedRef.current) {
        setLocalSubmitting(false);
      }
    }
  };

  if (!open) return null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) handleClose(); }} closeOnOverlayClick={!busy}>
      <DialogContent size="lg" onClose={handleClose}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Network className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex min-h-0 flex-col gap-4">
          {problemTitle ? (
            <div className="rounded-md border border-line bg-surface-sunken px-3 py-2 text-xs text-fg-muted">
              当前题目：<span className="font-medium text-fg">{problemTitle}</span>
            </div>
          ) : null}

          {visibleError ? <Alert tone="danger">{visibleError}</Alert> : null}

          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <SearchInput
                size="sm"
                value={search}
                aria-label="搜索公共导图节点"
                placeholder="搜索导图名称、知识点路径或标签…"
                disabled={loading || busy}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading || busy}
              onClick={() => setReloadTick((tick) => tick + 1)}
            >
              <RefreshCw />
              刷新
            </Button>
          </div>

          {selectedOptions.length > 0 ? (
            <div className="space-y-2 rounded-md border border-brand-line bg-brand-soft/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-fg tabular">已选 {selectedOptions.length} 个公共节点</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setSelectedIds([])}
                >
                  清空已选
                </Button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {selectedOptions.map((option) => (
                  <span
                    key={option.id}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-surface px-2 py-1 text-xs text-fg"
                  >
                    <span className="min-w-0 truncate">{option.pathText}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      iconOnly
                      disabled={busy}
                      aria-label={`移除节点 ${option.title}`}
                      className="h-5! w-5! shrink-0"
                      onClick={() => toggleNode(option.id)}
                    >
                      <X className="size-3" />
                    </Button>
                  </span>
                ))}
              </div>
              <div className="border-t border-line-subtle pt-2">
                <div className="mb-1 flex items-center gap-1 text-xs text-fg-subtle">
                  <Tag className="size-3 shrink-0" aria-hidden="true" />
                  <span>将生成的知识标签预览</span>
                </div>
                {previewTags.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {previewTags.map((tag) => (
                      <Badge key={tag} variant="secondary" size="sm">
                        {tag}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-fg-subtle">所选节点暂无额外知识标签（将仅保存公共节点挂载关系）。</p>
                )}
              </div>
            </div>
          ) : null}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-fg-muted">
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <span>正在加载已发布的公共知识导图节点…</span>
            </div>
          ) : loadError ? (
            <div className="flex flex-col gap-3">
              <Alert tone="danger">{loadError}</Alert>
              <div>
                <Button type="button" variant="secondary" size="sm" onClick={() => setReloadTick((tick) => tick + 1)}>
                  <RefreshCw />
                  重新加载
                </Button>
              </div>
            </div>
          ) : groupedMaps.length === 0 ? (
            <EmptyState
              compact
              title={options.length === 0 ? '暂无可选公共导图节点' : '没有匹配的公共导图节点'}
              description={
                options.length === 0
                  ? '当前没有已发布的公共知识导图节点，请联系管理员在公共导图管理台发布后再试。'
                  : '请更换关键字重新搜索。'
              }
            />
          ) : (
            <ScrollArea className="max-h-80 rounded-md border border-line" viewportLayout="block" viewportClassName="[&>div]:w-full">
              <div className="divide-y divide-line-subtle">
                {groupedMaps.map((group) => {
                  const selectedInGroup = group.nodes.filter((node) => selectedSet.has(node.id)).length;
                  return (
                    <section key={group.mapId} aria-label={group.mapTitle} className="p-3">
                      <div className="mb-2 flex flex-wrap items-center gap-2">
                        <h3 className="text-xs font-semibold text-fg">{group.mapTitle}</h3>
                        <Badge variant="outline" size="sm">
                          {group.publicVisibility === 'public' ? '全站公开' : '仅教师组卷'}
                        </Badge>
                        {selectedInGroup > 0 ? (
                          <Badge tone="info" size="sm">
                            已选 {selectedInGroup}
                          </Badge>
                        ) : null}
                      </div>
                      <ul className="space-y-1">
                        {group.nodes.map((node) => {
                          const checked = selectedSet.has(node.id);
                          return (
                            <li key={node.id}>
                              <label
                                className={cn(
                                  'flex cursor-pointer items-start gap-2.5 rounded-md border px-2.5 py-2 transition-colors duration-(--dur-1)',
                                  checked
                                    ? 'border-brand-line bg-brand-soft/50'
                                    : 'border-transparent hover:bg-surface-hover',
                                  busy && 'pointer-events-none opacity-60',
                                )}
                              >
                                <span className="mt-0.5 shrink-0">
                                  <Checkbox
                                    size="sm"
                                    checked={checked}
                                    disabled={busy}
                                    aria-label={node.pathText}
                                    onCheckedChange={() => toggleNode(node.id)}
                                  />
                                </span>
                                <span className="min-w-0 flex-1 space-y-1">
                                  <span className="block text-sm font-medium text-fg">{node.title}</span>
                                  <span className="block break-words text-xs text-fg-subtle">{node.pathText}</span>
                                  {node.tags.length > 0 ? (
                                    <span className="flex flex-wrap gap-1 pt-0.5">
                                      {node.tags.map((tag) => (
                                        <Badge key={`${node.id}:${tag}`} variant="outline" size="sm">
                                          {tag}
                                        </Badge>
                                      ))}
                                    </span>
                                  ) : null}
                                </span>
                              </label>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
              </div>
            </ScrollArea>
          )}
        </DialogBody>

        <DialogFooter>
          <span className="mr-auto text-xs text-fg-subtle">
            {validSelectedIds.length > 0 ? `已选择 ${validSelectedIds.length} 个公共节点` : '请至少选择 1 个公共节点'}
          </span>
          <Button type="button" variant="secondary" disabled={busy} onClick={handleClose}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            loading={busy}
            disabled={busy || loading || validSelectedIds.length === 0}
            onClick={() => {
              void handleConfirm();
            }}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
