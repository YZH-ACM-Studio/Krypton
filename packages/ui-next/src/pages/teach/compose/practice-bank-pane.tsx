import { useDraggable, useDroppable } from '@dnd-kit/core';
import {
  isRecord,
  isBasicObjectiveKind,
  isTeachKindAllowed,
  parseProblemKind,
  TEACH_ALLOWED_KINDS,
  type BasicObjectiveKind,
} from '@hydrooj/common';
import { Check, ChevronDown, ChevronRight, Plus, RefreshCw, X } from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { Menu, type MenuItem } from '@/components/ui/menu';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect, type SimpleSelectOption } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { DIFFICULTY_LEVELS, Difficulty } from '@/components/ui/verdict';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import {
  fetchVirtualAccounts,
  getJson,
  parseDualTrackKnowledgeTree,
  readBankPageItemMeta,
  teachApi,
  virtualAccountOptionLabel,
  type DualTrackKnowledgeMap,
  type DualTrackKnowledgeNode,
  type DualTrackKnowledgeTree,
  type TeachBankItemMeta,
  type TeachBankQuery,
  type TeachKnowledgeTrack,
  type VirtualAccountSummary,
} from '../api';
import {
  TEACH_KIND_LABEL,
  parseTeachBankPage,
  type TeachBankItem,
} from '../model';
import type { PaperStage } from '../paper';
import {
  matchBankItemToToken,
  parsePastedProblemTokens,
  type ProblemOccurrence,
} from '../practice-model';
import { armRowDrag, type RowDragCleanupRef } from './arm-row-drag';

type BankTab = 'search' | 'tree' | 'paste';
type SourceFilter = TeachBankQuery['source'];
type KindFilter = TeachBankQuery['kind'];
type DifficultyFilter = TeachBankQuery['difficulty'];

const SEARCH_DELAY_MS = 300;
const LIST_FALLBACK = '加载题目失败';
const TREE_FALLBACK = '导图加载失败';
const PASTE_CONCURRENCY = 5;
const MAX_SERVER_EXCLUDE = 500;

interface PasteResolution {
  ready: TeachBankItem[];
  alreadyInTarget: TeachBankItem[];
  missing: string[];
  truncated: number;
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

function mergeVirtualAccounts(
  primary: readonly VirtualAccountSummary[],
  secondary: readonly VirtualAccountSummary[],
): VirtualAccountSummary[] {
  const seen = new Set<number>();
  const merged: VirtualAccountSummary[] = [];
  for (const list of [primary, secondary]) {
    for (const entry of list) {
      if (seen.has(entry.uid)) continue;
      seen.add(entry.uid);
      merged.push(entry);
    }
  }
  return merged;
}

function parseVirtualOwnerSelection(value: string): number | null {
  if (value === 'all' || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function defaultMapId(maps: readonly DualTrackKnowledgeMap[]): string | null {
  if (maps.length === 0) return null;
  const withProblems = maps.find((map) => map.total > 0);
  return (withProblems ?? maps[0]).id;
}

function keepMapId(
  maps: readonly DualTrackKnowledgeMap[],
  current: string | null,
  fallbackAll = false,
): string | null {
  if (current === 'all') return 'all';
  if (current !== null && maps.some((map) => map.id === current)) return current;
  return defaultMapId(maps) ?? (fallbackAll ? 'all' : null);
}

function mapSelectOptions(maps: readonly DualTrackKnowledgeMap[], track: TeachKnowledgeTrack): SimpleSelectOption[] {
  const allLabel = track === 'public' ? '全部公共导图（不按知识点筛）' : '全部题目（不按知识点筛）';
  if (maps.length === 0) return [{ value: 'all', label: allLabel }];
  return [
    ...maps.map((map) => ({
      value: map.id,
      label: map.title,
      hint:
        map.kind === 'public'
          ? map.publicVisibility === 'teachers_only'
            ? '仅教师'
            : undefined
          : map.sourcePublicMapId
            ? '已派生'
            : '自建',
    })),
    { type: 'separator' },
    { value: 'all', label: allLabel },
  ];
}

function isPaperDrag(active: { data: { current: unknown } } | null): boolean {
  if (!active) return false;
  const current: unknown = active.data.current;
  return isRecord(current) && current.from === 'paper';
}

function appendUnique(current: readonly TeachBankItem[], next: readonly TeachBankItem[]): TeachBankItem[] {
  const seen = new Set(current.map((item) => item.docId));
  const merged = [...current];
  for (const item of next) {
    if (seen.has(item.docId)) continue;
    seen.add(item.docId);
    merged.push(item);
  }
  return merged;
}

function nodeTitles(nodes: readonly DualTrackKnowledgeNode[], id: string, trail: string[] = []): string[] | null {
  for (const node of nodes) {
    const next = [...trail, node.title];
    if (node.id === id) return next;
    const nested = nodeTitles(node.children, id, next);
    if (nested) return nested;
  }
  return null;
}

function hasNodeId(nodes: readonly DualTrackKnowledgeNode[], id: string): boolean {
  for (const node of nodes) {
    if (node.id === id || hasNodeId(node.children, id)) return true;
  }
  return false;
}

function stopPointer(event: ReactPointerEvent<HTMLElement>) {
  event.stopPropagation();
}

function stopKey(event: ReactKeyboardEvent<HTMLElement>) {
  event.stopPropagation();
}

function dragStarter(
  listeners: { onPointerDown?: unknown } | undefined,
): ((event: ReactPointerEvent<HTMLElement>) => void) | null {
  const handler: unknown = listeners?.onPointerDown;
  if (typeof handler !== 'function') return null;
  return (event) => {
    handler(event);
  };
}

function TreeRows({
  nodes,
  depth,
  expanded,
  onToggle,
  onOpen,
}: {
  nodes: readonly DualTrackKnowledgeNode[];
  depth: number;
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
}): JSX.Element {
  return (
    <>
      {nodes.map((node) => {
        const open = expanded.has(node.id);
        const hasChildren = node.children.length > 0;
        return (
          <div key={node.id}>
            <div className="flex items-center gap-1 pr-3" style={{ paddingLeft: depth * 16 }}>
              {hasChildren ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-expanded={open}
                  aria-label={open ? `收起 ${node.title}` : `展开 ${node.title}`}
                  onClick={() => onToggle(node.id)}
                >
                  {open ? <ChevronDown /> : <ChevronRight />}
                </Button>
              ) : <span className="w-(--control-sm) shrink-0" />}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-w-0 flex-1 justify-start"
                onClick={() => onOpen(node.id)}
              >
                <span className="min-w-0 truncate">{node.title}</span>
              </Button>
              <span className={cn('shrink-0 text-xs tabular', node.count === 0 ? 'text-fg-subtle' : 'text-fg-muted')}>
                {node.count}
              </span>
            </div>
            {hasChildren && open ? (
              <TreeRows
                nodes={node.children}
                depth={depth + 1}
                expanded={expanded}
                onToggle={onToggle}
                onOpen={onOpen}
              />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

function PracticeBankRow({
  item,
  itemMeta,
  inTargetStage,
  otherOccurrences,
  selected,
  targetStageIndex,
  dragCleanupRef,
  onToggle,
  onOpen,
  onAdd,
}: {
  item: TeachBankItem;
  itemMeta: TeachBankItemMeta | null;
  inTargetStage: boolean;
  otherOccurrences: readonly ProblemOccurrence[];
  selected: boolean;
  targetStageIndex: number;
  dragCleanupRef: RowDragCleanupRef;
  onToggle: (on: boolean) => void;
  onOpen: () => void;
  onAdd: () => void;
}): JSX.Element {
  const canDrag = !inTargetStage;
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const rowDragCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    rowDragCleanup.current?.();
    rowDragCleanup.current = null;
  }, []);
  const { setNodeRef, setActivatorNodeRef, listeners, attributes } = useDraggable({
    id: `bank:${item.docId}`,
    disabled: !canDrag,
    attributes: { role: 'group', roleDescription: '可拖动题目' },
    data: { from: 'bank', item },
  });
  const rate = item.nSubmit > 0 ? `通过 ${Math.round((item.nAccept / item.nSubmit) * 100)}%` : null;
  const extraPlacements = itemMeta && itemMeta.publicPlacements.length > 1 ? itemMeta.publicPlacements : null;
  const extraPlacementTitle = extraPlacements
    ? extraPlacements.map((entry) => [entry.mapTitle, ...entry.nodePath].join(' › ')).join('\n')
    : undefined;

  return (
    <div
      ref={(node) => {
        setNodeRef(node);
        setActivatorNodeRef(node);
      }}
      data-bank-row={item.pid}
      className="flex items-start gap-2 border-b border-line-subtle px-3 py-2 hover:bg-surface-hover"
      {...(canDrag ? attributes : undefined)}
      {...(canDrag ? listeners : undefined)}
    >
      <span className="mt-1 shrink-0" onPointerDown={stopPointer} onKeyDown={stopKey}>
        <Checkbox
          size="sm"
          aria-label={`选择 ${item.pid}`}
          checked={inTargetStage || selected}
          disabled={inTargetStage}
          onCheckedChange={(on) => {
            if (!inTargetStage) onToggle(on);
          }}
        />
      </span>
      <Button
        type="button"
        variant="ghost"
        className="h-auto! min-w-0 flex-1 shrink items-start justify-start whitespace-normal px-1.5 py-1 text-left"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          pointerStart.current = { x: event.clientX, y: event.clientY };
          rowDragCleanup.current = armRowDrag(event, canDrag ? dragStarter(listeners) : null, dragCleanupRef);
        }}
        onPointerUp={(event) => {
          const start = pointerStart.current;
          pointerStart.current = null;
          if (!start || event.button !== 0) return;
          if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
          onOpen();
        }}
        onKeyDown={stopKey}
        onClick={onOpen}
      >
        <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
          <span className="flex w-full min-w-0 items-baseline gap-2">
            <span className="shrink-0 font-mono text-xs text-fg-subtle">{item.pid}</span>
            <span className="min-w-0 truncate text-sm font-medium text-fg">{item.title}</span>
          </span>
          <span className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-xs text-fg-subtle">
            {item.kind !== 'programming' ? (
              <Badge variant="outline" size="sm">{TEACH_KIND_LABEL[item.kind]}</Badge>
            ) : null}
            {item.difficulty !== null ? <Difficulty level={item.difficulty} /> : null}
            {item.hidden ? <Badge tone="warning" size="sm">隐藏</Badge> : null}
            {itemMeta?.virtualOwner ? (
              <Badge variant="outline" size="sm">{itemMeta.virtualOwner.uname}</Badge>
            ) : null}
            {extraPlacements ? (
              <Badge variant="outline" size="sm" title={extraPlacementTitle}>
                {`+${extraPlacements.length - 1} 个公共知识点`}
              </Badge>
            ) : null}
            {otherOccurrences.length > 0 ? (
              <Badge tone="info" size="sm">
                {`已在阶段 ${otherOccurrences.map((occ) => occ.stageIndex).join('、')}`}
              </Badge>
            ) : null}
            {rate ? <span className="tabular">{rate}</span> : null}
          </span>
        </span>
      </Button>
      {inTargetStage ? (
        <span
          className="inline-flex h-(--control-sm) shrink-0 items-center gap-1 px-1.5 text-xs text-success-fg"
          aria-label={`${item.pid} 已在目标阶段`}
        >
          <Check className="size-3.5" />
          已在
        </span>
      ) : (
        <span className="shrink-0" onPointerDown={stopPointer} onKeyDown={stopKey}>
          <Button
            type="button"
            variant="soft"
            size="sm"
            iconOnly
            aria-label={`加入 ${item.pid}`}
            title={`加入到阶段 ${targetStageIndex}`}
            onClick={onAdd}
          >
            <Plus />
          </Button>
        </span>
      )}
    </div>
  );
}

export function PracticeBankPane({
  stages,
  targetStageId,
  targetStageItems,
  occurrences,
  selection,
  refreshToken,
  onTargetStageChange,
  onToggleSelect,
  onClearSelection,
  onAddItems,
  onPreviewItem,
  onCreateObjective,
  onItemsLoaded,
}: {
  stages: readonly PaperStage[];
  targetStageId: number;
  targetStageItems: ReadonlySet<number>;
  occurrences: ReadonlyMap<number, readonly ProblemOccurrence[]>;
  selection: ReadonlySet<number>;
  refreshToken: number;
  onTargetStageChange: (stageId: number) => void;
  onToggleSelect: (docId: number, on: boolean) => void;
  onClearSelection: () => void;
  onAddItems: (items: readonly TeachBankItem[]) => void;
  onPreviewItem: (item: TeachBankItem) => void;
  onCreateObjective: (kind: BasicObjectiveKind, nodeId: string | null) => void;
  onItemsLoaded: (items: readonly TeachBankItem[]) => void;
}): JSX.Element {
  const { setNodeRef, isOver, active } = useDroppable({ id: 'bank-pane' });
  const [tab, setTab] = useState<BankTab>('search');

  // Shared list filters (active in both 'search' and 'tree' modes)
  const [source, setSource] = useState<SourceFilter>('all');
  const [kind, setKind] = useState<KindFilter>('all');
  const [difficulty, setDifficulty] = useState<DifficultyFilter>('all');
  const [virtualOwnerUid, setVirtualOwnerUid] = useState<string>('all');
  const [apiVirtualAccounts, setApiVirtualAccounts] = useState<VirtualAccountSummary[]>([]);
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [hideInTarget, setHideInTarget] = useState(false);
  const [loadedPage, setLoadedPage] = useState(0);
  const [fetchPage, setFetchPage] = useState(1);
  const [fetchTick, setFetchTick] = useState(0);
  const [items, setItems] = useState<TeachBankItem[]>([]);
  const [itemMetaByDocId, setItemMetaByDocId] = useState<ReadonlyMap<number, TeachBankItemMeta>>(() => new Map());
  const [pageCount, setPageCount] = useState(1);
  const [listError, setListError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [settled, setSettled] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);

  // Dual-track knowledge tree state
  const [tree, setTree] = useState<DualTrackKnowledgeTree | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [track, setTrack] = useState<TeachKnowledgeTrack>('public');
  const [mapId, setMapId] = useState<string | null>(null);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<ReadonlySet<string>>(() => new Set());
  const [treeReloadTick, setTreeReloadTick] = useState(0);

  // Paste PIDs state
  const [pasteText, setPasteText] = useState('');
  const [pasteBusy, setPasteBusy] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pasteResolved, setPasteResolved] = useState<PasteResolution | null>(null);

  const cacheRef = useRef(new Map<number, TeachBankItem>());
  const listRequest = useRef(0);
  const onLoadedRef = useRef(onItemsLoaded);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const trackRef = useRef<TeachKnowledgeTrack>(track);
  const mapIdRef = useRef<string | null>(mapId);
  const nodeIdRef = useRef<string | null>(nodeId);
  onLoadedRef.current = onItemsLoaded;
  trackRef.current = track;
  mapIdRef.current = mapId;
  nodeIdRef.current = nodeId;

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetchVirtualAccounts({ includeInactive: true, signal: controller.signal })
      .then((accounts) => {
        if (!controller.signal.aborted) setApiVirtualAccounts(accounts);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        if (caught !== null && typeof caught === 'object' && 'name' in caught && caught.name === 'AbortError') return;
        console.warn('practice bank virtual accounts catalog unavailable', { error: caught });
      });
    return () => {
      controller.abort();
    };
  }, [refreshToken, localRefresh]);

  const virtualAccounts = useMemo(
    () => mergeVirtualAccounts(apiVirtualAccounts, tree?.virtualAccounts ?? []),
    [apiVirtualAccounts, tree?.virtualAccounts],
  );
  const selectedVirtualOwnerUid = parseVirtualOwnerSelection(virtualOwnerUid);
  const effectiveVirtualOwnerUid = tab === 'tree' && track === 'teacher' ? null : selectedVirtualOwnerUid;
  const effectiveVirtualOwnerKey = effectiveVirtualOwnerUid === null ? 'all' : String(effectiveVirtualOwnerUid);

  const targetStageIndex = Math.max(1, stages.findIndex((stage) => stage.id === targetStageId) + 1);
  const objectiveKinds = TEACH_ALLOWED_KINDS.practice.filter(isBasicObjectiveKind);
  const paperOver = isOver && isPaperDrag(active);

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(qInput), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [qInput]);

  const activeMaps: readonly DualTrackKnowledgeMap[] = useMemo(() => {
    if (!tree) return [];
    return track === 'public' ? tree.publicMaps : tree.myMaps;
  }, [tree, track]);

  // Load dual-track knowledge tree when tree tab is active or effectiveVirtualOwnerUid / refresh changes
  useEffect(() => {
    if (tab !== 'tree') return undefined;
    let cancelled = false;
    setTreeLoading(true);
    setTreeError(null);
    getJson(teachApi.knowledgeTree('practice', { virtualOwnerUid: effectiveVirtualOwnerUid }), TREE_FALLBACK)
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseDualTrackKnowledgeTree(raw);
        setTree(parsed);
        const currentTrack = trackRef.current;
        const currentMapId = mapIdRef.current;
        const currentNodeId = nodeIdRef.current;
        const trackMaps = currentTrack === 'public' ? parsed.publicMaps : parsed.myMaps;
        const fallbackAll = currentTrack === 'public' && effectiveVirtualOwnerUid !== null;
        const nextMapId = keepMapId(trackMaps, currentMapId, fallbackAll);
        mapIdRef.current = nextMapId;
        setMapId(nextMapId);
        const nextMap = nextMapId !== null && nextMapId !== 'all'
          ? trackMaps.find((entry) => entry.id === nextMapId) ?? null
          : null;
        const nodeStillValid =
          currentNodeId === null ||
          currentNodeId === 'all' ||
          (nextMap !== null && hasNodeId(nextMap.nodes, currentNodeId));
        if ((currentMapId !== null && nextMapId !== currentMapId) || !nodeStillValid) {
          nodeIdRef.current = null;
          setNodeId(null);
        }
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        console.error('practice bank knowledge tree failed', { error: caught });
        setTreeError(messageOf(caught, TREE_FALLBACK));
      })
      .finally(() => {
        if (!cancelled) setTreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, effectiveVirtualOwnerUid, localRefresh, refreshToken, treeReloadTick]);

  const excludeKey = useMemo(() => {
    if (!hideInTarget) return '';
    return [...targetStageItems].sort((left, right) => left - right).slice(0, MAX_SERVER_EXCLUDE).join(',');
  }, [hideInTarget, targetStageItems]);

  const activeSourceForQuery = tab === 'tree' ? (mapId === 'all' ? 'all' : track) : 'all';
  const activeMapForQuery = tab === 'tree' ? (mapId ?? 'all') : 'all';
  const activeNodeForQuery = tab === 'tree' ? (mapId === 'all' || nodeId === null ? 'all' : nodeId) : 'all';
  const shouldFetchList = tab === 'search' || (tab === 'tree' && (mapId === 'all' || (mapId !== null && nodeId !== null)));

  const filterKey = [
    tab,
    activeSourceForQuery,
    activeMapForQuery,
    activeNodeForQuery,
    source,
    kind,
    String(difficulty),
    effectiveVirtualOwnerKey,
    q,
    excludeKey,
    String(refreshToken),
    String(localRefresh),
  ].join('\u001F');

  const [seenFilter, setSeenFilter] = useState(filterKey);
  if (seenFilter !== filterKey) {
    setSeenFilter(filterKey);
    setLoadedPage(0);
    setFetchPage(1);
    setFetchTick((current) => current + 1);
    setItems([]);
    setPageCount(1);
    setSettled(false);
    setListError(null);
  }

  useEffect(() => {
    if (!shouldFetchList) return undefined;
    const requestedPage = fetchPage;
    const requestId = ++listRequest.current;
    let cancelled = false;
    const query: TeachBankQuery = {
      type: 'practice',
      knowledgeSource: activeSourceForQuery,
      knowledgeMapId: activeMapForQuery,
      knowledgeNodeId: activeNodeForQuery,
      virtualOwnerUid: effectiveVirtualOwnerUid,
      source,
      kind,
      difficulty,
      q,
      exclude: excludeKey === '' ? [] : excludeKey.split(',').map((part) => Number(part)),
      page: requestedPage,
    };
    setListLoading(true);
    getJson(teachApi.bank(query), LIST_FALLBACK)
      .then((raw) => {
        if (cancelled || requestId !== listRequest.current) return;
        const parsed = parseTeachBankPage(raw);
        const parsedMeta = readBankPageItemMeta(raw);
        for (const entry of parsed.items) cacheRef.current.set(entry.docId, entry);
        setPageCount(parsed.pageCount);
        setLoadedPage(requestedPage);
        setItems((current) => (requestedPage === 1 ? parsed.items : appendUnique(current, parsed.items)));
        setItemMetaByDocId((current) => {
          if (requestedPage === 1) return parsedMeta;
          const merged = new Map(current);
          for (const [docId, entry] of parsedMeta) merged.set(docId, entry);
          return merged;
        });
        setSettled(true);
        setListError(null);
        onLoadedRef.current(parsed.items);
      })
      .catch((caught: unknown) => {
        if (cancelled || requestId !== listRequest.current) return;
        console.error('practice bank list failed', { query, error: caught });
        setListError(messageOf(caught, LIST_FALLBACK));
        setSettled(true);
        if (requestedPage === 1) setItems([]);
      })
      .finally(() => {
        if (!cancelled && requestId === listRequest.current) setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    shouldFetchList,
    tab,
    activeSourceForQuery,
    activeMapForQuery,
    activeNodeForQuery,
    source,
    kind,
    difficulty,
    effectiveVirtualOwnerUid,
    q,
    excludeKey,
    fetchPage,
    fetchTick,
    refreshToken,
    localRefresh,
  ]);

  const stageOptions: SimpleSelectOption[] = stages.map((stage, index) => ({
    value: String(stage.id),
    label: `阶段 ${index + 1} · ${stage.title.trim() || '未命名阶段'}`,
  }));

  const createMenuItems: Array<MenuItem | 'separator'> = [
    ...objectiveKinds.map((objectiveKind) => ({
      label: `新建${TEACH_KIND_LABEL[objectiveKind]}`,
      onSelect: () => onCreateObjective(objectiveKind, tab === 'tree' && track === 'public' && nodeId && nodeId !== 'all' ? nodeId : null),
    })),
    ...(objectiveKinds.length > 0 ? ['separator' as const] : []),
    {
      label: '在出题中心新建其它题型',
      onSelect: () => { window.open(domainPath('/problem/create'), '_blank', 'noopener'); },
    },
  ];

  const visibleItems = hideInTarget
    ? items.filter((item) => !targetStageItems.has(item.docId))
    : items;

  async function resolvePastedPids() {
    const parsed = parsePastedProblemTokens(pasteText);
    if (parsed.tokens.length === 0 || pasteBusy) return;
    setPasteBusy(true);
    setPasteError(null);
    const ready: TeachBankItem[] = [];
    const alreadyInTarget: TeachBankItem[] = [];
    const missing: string[] = [];
    const seenDocIds = new Set<number>();

    try {
      for (let i = 0; i < parsed.tokens.length; i += PASTE_CONCURRENCY) {
        const batch = parsed.tokens.slice(i, i + PASTE_CONCURRENCY);
        const results = await Promise.all(batch.map(async (token) => {
          const query: TeachBankQuery = {
            type: 'practice',
            knowledgeSource: 'all',
            knowledgeMapId: 'all',
            knowledgeNodeId: 'all',
            source: 'all',
            kind: 'all',
            difficulty: 'all',
            q: token,
            exclude: [],
            page: 1,
          };
          const raw = await getJson(teachApi.bank(query), LIST_FALLBACK);
          const page = parseTeachBankPage(raw);
          return { token, hit: matchBankItemToToken(page.items, token) };
        }));
        for (const { token, hit } of results) {
          if (!hit) {
            missing.push(token);
            continue;
          }
          if (seenDocIds.has(hit.docId)) continue;
          seenDocIds.add(hit.docId);
          cacheRef.current.set(hit.docId, hit);
          onLoadedRef.current([hit]);
          if (targetStageItems.has(hit.docId)) alreadyInTarget.push(hit);
          else ready.push(hit);
        }
      }
      setPasteResolved({ ready, alreadyInTarget, missing, truncated: parsed.truncated });
    } catch (caught: unknown) {
      console.error('practice paste resolve failed', { error: caught });
      setPasteError(messageOf(caught, '解析题号失败'));
    } finally {
      setPasteBusy(false);
    }
  }

  function selectTrack(nextTrack: TeachKnowledgeTrack) {
    if (nextTrack === track) return;
    trackRef.current = nextTrack;
    setTrack(nextTrack);
    if (nextTrack === 'teacher' && virtualOwnerUid !== 'all') {
      setVirtualOwnerUid('all');
    }
    const nextMaps = tree ? (nextTrack === 'public' ? tree.publicMaps : tree.myMaps) : [];
    const nextMapId = keepMapId(nextMaps, null, nextTrack === 'public' && selectedVirtualOwnerUid !== null);
    mapIdRef.current = nextMapId;
    nodeIdRef.current = null;
    setMapId(nextMapId);
    setNodeId(null);
    setExpandedNodes(new Set());
    onClearSelection();
  }

  function selectMap(next: string | null) {
    mapIdRef.current = next;
    nodeIdRef.current = null;
    setMapId(next);
    setNodeId(null);
    setExpandedNodes(new Set());
  }

  function openNode(next: string | null) {
    nodeIdRef.current = next;
    setNodeId(next);
  }

  function selectVirtualOwner(next: string) {
    if (next === virtualOwnerUid) return;
    setVirtualOwnerUid(next);
    nodeIdRef.current = null;
    setNodeId(null);
    onClearSelection();
  }

  const currentMap: DualTrackKnowledgeMap | null = tree && mapId && mapId !== 'all'
    ? activeMaps.find((entry) => entry.id === mapId) ?? null
    : null;
  const nodePath = currentMap && nodeId && nodeId !== 'all'
    ? nodeTitles(currentMap.nodes, nodeId)
    : null;

  const filterToolbar = (
    <div className="flex shrink-0 flex-col gap-2 border-b border-line px-3 py-2.5">
      <SearchInput
        size="sm"
        value={qInput}
        placeholder="搜题号、标题或标签"
        aria-label="搜题号、标题或标签"
        onChange={(event) => setQInput(event.target.value)}
      />
      <div className="flex items-center justify-between gap-2">
        <MiniTabs<SourceFilter>
          size="sm"
          aria-label="题目来源"
          value={source}
          onValueChange={(next) => {
            setSource(next);
            onClearSelection();
          }}
          items={[
            { value: 'all', label: '全部' },
            { value: 'school', label: '学校' },
            { value: 'mine', label: '我的' },
          ]}
        />
        <Checkbox
          size="sm"
          label="隐藏阶段已有"
          checked={hideInTarget}
          onCheckedChange={setHideInTarget}
        />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <SimpleSelect
          size="sm"
          ariaLabel="题型筛选"
          value={kind}
          onValueChange={(value) => {
            if (value === 'all') {
              setKind('all');
              return;
            }
            const parsed = parseProblemKind(value);
            if (isTeachKindAllowed('practice', parsed)) setKind(parsed);
          }}
          options={[
            { value: 'all', label: '全部题型' },
            ...TEACH_ALLOWED_KINDS.practice.map((allowed) => ({
              value: allowed,
              label: TEACH_KIND_LABEL[allowed],
            })),
          ]}
        />
        <SimpleSelect
          size="sm"
          ariaLabel="难度筛选"
          value={String(difficulty)}
          onValueChange={(value) => {
            if (value === 'all') setDifficulty('all');
            else {
              const num = Number(value);
              if (Number.isInteger(num) && num >= 0 && num <= 10) setDifficulty(num);
            }
          }}
          options={[
            { value: 'all', label: '全部难度' },
            ...DIFFICULTY_LEVELS.map((level) => ({ value: String(level.value), label: level.label })),
          ]}
        />
      </div>
      {virtualAccounts.length > 0 && (tab !== 'tree' || track !== 'teacher') ? (
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-xs text-fg-muted">归属</span>
          <div className="min-w-0 flex-1">
            <SimpleSelect
              size="sm"
              ariaLabel="归属虚拟账号"
              value={virtualOwnerUid}
              options={[
                { value: 'all', label: '全部虚拟账号' },
                ...virtualAccounts.map((account) => ({
                  value: String(account.uid),
                  label: virtualAccountOptionLabel(account),
                })),
              ]}
              onValueChange={selectVirtualOwner}
            />
          </div>
        </div>
      ) : null}
      <div className="flex items-center justify-between text-xs text-fg-subtle">
        <span>练习不含主观题</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => setLocalRefresh((value) => value + 1)}>
          <RefreshCw />
          刷新
        </Button>
      </div>
    </div>
  );

  return (
    <section
      ref={setNodeRef}
      aria-label="题库"
      className={cn('relative flex h-full min-h-0 flex-col border-t border-line bg-surface lg:border-t-0 lg:border-l', paperOver && 'ring-2 ring-inset ring-brand')}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2.5">
        <MiniTabs<BankTab>
          size="sm"
          aria-label="挑题模式"
          value={tab}
          onValueChange={setTab}
          items={[
            { value: 'search', label: '搜题' },
            { value: 'tree', label: '知识点' },
            { value: 'paste', label: '贴题号' },
          ]}
        />
        <Menu
          label="新建题目"
          items={createMenuItems}
          trigger={(props) => (
            <Button type="button" variant="secondary" size="sm" {...props}>
              <Plus />
              新建
              <ChevronDown />
            </Button>
          )}
        />
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-brand-line bg-brand-soft px-3 py-2">
        <span className="shrink-0 text-xs font-medium text-brand-fg">加入到</span>
        <div className="min-w-0 flex-1">
          <SimpleSelect
            size="sm"
            ariaLabel="目标阶段"
            value={String(targetStageId)}
            options={stageOptions}
            onValueChange={(value) => onTargetStageChange(Number(value))}
          />
        </div>
      </div>

      {tab === 'paste' ? (
        <ScrollArea className="min-h-0 flex-1" viewportLayout="block" viewportClassName="[&>div]:w-full">
          <div className="flex flex-col gap-3 p-3">
            <p className="text-xs text-fg-muted">
              粘贴题号（PID 或内部数字 ID，可用逗号、空格或换行分隔，单次最多解析 50 个）。
            </p>
            <Textarea
              value={pasteText}
              placeholder="例如：P1001, P1002&#10;G2603 G2604"
              aria-label="粘贴题号列表"
              onChange={(event) => {
                setPasteText(event.target.value);
                setPasteResolved(null);
                setPasteError(null);
              }}
            />
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={pasteBusy}
                disabled={pasteText.trim() === '' || pasteBusy}
                onClick={() => { void resolvePastedPids(); }}
              >
                解析题号
              </Button>
              {pasteText !== '' ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setPasteText('');
                    setPasteResolved(null);
                    setPasteError(null);
                  }}
                >
                  清空
                </Button>
              ) : null}
            </div>
            {pasteError ? <Alert tone="danger">{pasteError}</Alert> : null}
            {pasteResolved ? (
              <div className="flex flex-col gap-3 rounded-md border border-line bg-surface-sunken p-3 text-xs">
                {pasteResolved.truncated > 0 ? (
                  <Alert tone="warning">{`超过 50 个上限，已截断最后 ${pasteResolved.truncated} 个。`}</Alert>
                ) : null}
                <div>
                  <Badge tone="success" size="sm">{`可加入：${pasteResolved.ready.length} 题`}</Badge>
                  {pasteResolved.ready.length > 0 ? (
                    <ul className="mt-1.5 flex flex-col gap-1 text-fg">
                      {pasteResolved.ready.map((entry) => (
                        <li key={entry.docId} className="truncate">
                          <span className="font-mono text-fg-subtle">{entry.pid}</span>
                          {' '}
                          {entry.title}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                {pasteResolved.alreadyInTarget.length > 0 ? (
                  <div>
                    <Badge tone="neutral" size="sm">{`当前阶段已有（跳过）：${pasteResolved.alreadyInTarget.length} 题`}</Badge>
                    <p className="mt-1 text-fg-subtle">
                      {pasteResolved.alreadyInTarget.map((entry) => entry.pid).join('、')}
                    </p>
                  </div>
                ) : null}
                {pasteResolved.missing.length > 0 ? (
                  <div>
                    <Badge tone="danger" size="sm">{`未找到或不可加入：${pasteResolved.missing.length} 个`}</Badge>
                    <p className="mt-1 text-danger-fg">{pasteResolved.missing.join('、')}</p>
                  </div>
                ) : null}
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={pasteResolved.ready.length === 0}
                  onClick={() => {
                    onAddItems(pasteResolved.ready);
                    setPasteText('');
                    setPasteResolved(null);
                  }}
                >
                  {`加入 ${pasteResolved.ready.length} 题到「阶段 ${targetStageIndex}」`}
                </Button>
              </div>
            ) : null}
          </div>
        </ScrollArea>
      ) : tab === 'tree' && mapId !== 'all' && nodeId === null ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 border-b border-line px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <MiniTabs<TeachKnowledgeTrack>
                size="sm"
                aria-label="导图来源"
                value={track}
                onValueChange={selectTrack}
                items={[
                  { value: 'public', label: '公共导图' },
                  { value: 'teacher', label: '我的导图' },
                ]}
              />
              {tree ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => selectMap('all')}
                >
                  全部题目
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-xs text-fg-muted">导图</span>
              <div className="min-w-0 flex-1">
                {tree && mapId !== null ? (
                  <SimpleSelect
                    size="sm"
                    ariaLabel="导图"
                    value={mapId}
                    options={mapSelectOptions(activeMaps, track)}
                    onValueChange={selectMap}
                  />
                ) : (
                  <span className="text-xs text-fg-muted">
                    {treeLoading ? '正在加载导图…' : track === 'teacher' ? '还没有我的导图' : '暂无公共导图'}
                  </span>
                )}
              </div>
            </div>
            {track === 'public' && virtualAccounts.length > 0 ? (
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-xs text-fg-muted">归属</span>
                <div className="min-w-0 flex-1">
                  <SimpleSelect
                    size="sm"
                    ariaLabel="归属虚拟账号"
                    value={virtualOwnerUid}
                    options={[
                      { value: 'all', label: '全部虚拟账号' },
                      ...virtualAccounts.map((account) => ({
                        value: String(account.uid),
                        label: virtualAccountOptionLabel(account),
                      })),
                    ]}
                    onValueChange={selectVirtualOwner}
                  />
                </div>
              </div>
            ) : null}
          </div>
          {treeError ? (
            <div className="flex items-start gap-2 p-3">
              <div className="min-w-0 flex-1"><Alert tone="danger">{treeError}</Alert></div>
              <Button type="button" variant="ghost" size="sm" onClick={() => setTreeReloadTick((tick) => tick + 1)}>
                <RefreshCw />
                重试
              </Button>
            </div>
          ) : null}
          {tree && activeMaps.length === 0 && !treeLoading ? (
            <EmptyState
              compact
              title={track === 'teacher' ? '还没有我的导图' : '还没有可用的公共导图'}
              description={
                track === 'teacher'
                  ? '可在「我的导图」或课程工作台派生/自建导图，或切回「公共导图」。'
                  : '知识点树没有返回已发布的公共导图。'
              }
              action={(
                <Button type="button" variant="secondary" size="sm" onClick={() => selectMap('all')}>
                  查看全部可用题目
                </Button>
              )}
            />
          ) : null}
          {currentMap ? (
            <ScrollArea className="min-h-0 flex-1" viewportLayout="block" viewportClassName="[&>div]:w-full">
              <div className="flex items-center gap-1 pr-3 pt-1">
                <span className="w-(--control-sm) shrink-0" />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-w-0 flex-1 justify-start font-medium"
                  onClick={() => openNode('all')}
                >
                  全部知识点
                </Button>
                <span className="shrink-0 text-xs text-fg-subtle tabular">{currentMap.total}</span>
              </div>
              <TreeRows
                nodes={currentMap.nodes}
                depth={0}
                expanded={expandedNodes}
                onToggle={(id) => {
                  setExpandedNodes((current) => {
                    const next = new Set(current);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                    return next;
                  });
                }}
                onOpen={openNode}
              />
            </ScrollArea>
          ) : null}
        </div>
      ) : (
        <>
          {tab === 'tree' ? (
            <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
              {currentMap && nodeId !== null ? (
                <>
                  <Button type="button" variant="ghost" size="sm" onClick={() => openNode(null)}>
                    <span className="truncate">{currentMap.title}</span>
                  </Button>
                  <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">
                    {nodeId === 'all' ? '全部知识点' : (nodePath?.join(' › ') ?? '知识点')}
                  </span>
                  <Button type="button" variant="ghost" size="sm" iconOnly aria-label="回到知识点树" onClick={() => openNode(null)}>
                    <X />
                  </Button>
                </>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate px-1 text-xs font-medium text-fg">
                    {track === 'public' ? '全部公共导图题目' : '全部题目'}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => selectMap(defaultMapId(activeMaps))}
                  >
                    返回导图树
                  </Button>
                </>
              )}
            </div>
          ) : null}

          {filterToolbar}

          <ScrollArea className="min-h-0 flex-1" viewportLayout="block" viewportClassName="[&>div]:w-full">
            {listError && visibleItems.length === 0 ? (
              <div className="p-3"><Alert tone="danger">{listError}</Alert></div>
            ) : null}
            {shouldFetchList && !settled ? (
              <p className="px-3 py-3 text-sm text-fg-muted">正在加载题目…</p>
            ) : null}
            {settled && listError === null && visibleItems.length === 0 ? (
              <EmptyState
                compact
                title="没有找到匹配的题目"
                description="可以更换关键词或筛选条件，或点右上「新建」。"
              />
            ) : null}
            {visibleItems.map((item) => {
              const inTarget = targetStageItems.has(item.docId);
              const others = (occurrences.get(item.docId) ?? []).filter(
                (occ) => occ.stageId !== targetStageId,
              );
              return (
                <PracticeBankRow
                  key={item.docId}
                  item={item}
                  itemMeta={itemMetaByDocId.get(item.docId) ?? null}
                  inTargetStage={inTarget}
                  otherOccurrences={others}
                  selected={selection.has(item.docId)}
                  targetStageIndex={targetStageIndex}
                  dragCleanupRef={dragCleanupRef}
                  onToggle={(on) => onToggleSelect(item.docId, on)}
                  onOpen={() => onPreviewItem(item)}
                  onAdd={() => onAddItems([item])}
                />
              );
            })}
            {settled && loadedPage > 0 && loadedPage < pageCount ? (
              <div className="flex justify-center p-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={listLoading}
                  onClick={() => {
                    if (listLoading) return;
                    setFetchPage(loadedPage + 1);
                    setFetchTick((value) => value + 1);
                  }}
                >
                  加载更多
                </Button>
              </div>
            ) : null}
          </ScrollArea>
        </>
      )}

      {selection.size > 0 && tab !== 'paste' ? (
        <div className="flex shrink-0 items-center gap-2 border-t border-line bg-surface-sunken px-3 py-2">
          <span className="text-xs font-medium text-fg tabular">{`已选 ${selection.size} 道`}</span>
          <span className="flex-1" />
          <Button type="button" variant="ghost" size="sm" onClick={onClearSelection}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => {
              const chosen: TeachBankItem[] = [];
              for (const docId of selection) {
                const cached = cacheRef.current.get(docId);
                if (cached) chosen.push(cached);
              }
              if (chosen.length > 0) onAddItems(chosen);
            }}
          >
            {`加入到阶段 ${targetStageIndex} (${selection.size})`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
