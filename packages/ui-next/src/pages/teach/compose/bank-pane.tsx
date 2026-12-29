import { useDraggable, useDroppable } from '@dnd-kit/core';
import {
  isRecord,
  disallowedTeachKinds,
  isBasicObjectiveKind,
  isTeachKindAllowed,
  parseProblemKind,
  TEACH_ALLOWED_KINDS,
} from '@hydrooj/common';
import type { BasicObjectiveKind, ProblemKind, SetDrawPool, TeachType } from '@hydrooj/common';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { JSX, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { Menu } from '@/components/ui/menu';
import type { MenuItem } from '@/components/ui/menu';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import type { SimpleSelectOption } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { DIFFICULTY_LEVELS } from '@/components/ui/verdict';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { TEACH_KIND_LABEL, TEACH_TYPE_NOUN, parseTeachBankPage } from '../model';
import type { TeachBankItem } from '../model';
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
import { poolName } from '../paper-pools';
import { armRowDrag, type RowDragCleanupRef } from './arm-row-drag';
import { BankPreview } from './bank-preview';

const TREE_FALLBACK = '导图加载失败';
const LIST_FALLBACK = '加载题目失败';
const SEARCH_DELAY_MS = 300;

type SourceFilter = TeachBankQuery['source'];
type KindFilter = TeachBankQuery['kind'];
type DifficultyFilter = TeachBankQuery['difficulty'];
type CreatePlace = { courseId: string; nodeId: string } | null;

interface BankDragPayload {
  from: 'bank';
  item: TeachBankItem;
}

interface ShareOverride {
  shared: boolean;
  seq: number;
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

function isPaperDrag(active: { data: { current: unknown } } | null): boolean {
  if (!active) return false;
  const current: unknown = active.data.current;
  if (!isRecord(current)) return false;
  return current.from === 'paper';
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

function assertMapListIdentity(maps: readonly DualTrackKnowledgeMap[]): void {
  const mapIds = new Set<string>();
  const nodeIds = new Set<string>();
  for (const map of maps) {
    if (map.id === 'all') throw new TypeError('导图 id 不能是 all');
    if (mapIds.has(map.id)) throw new TypeError(`导图 id 重复：${map.id}`);
    mapIds.add(map.id);
    assertNodeIdentity(map.nodes, nodeIds);
  }
}

function assertNodeIdentity(nodes: readonly DualTrackKnowledgeNode[], seen: Set<string>): void {
  for (const node of nodes) {
    if (seen.has(node.id)) throw new TypeError(`知识点 id 重复：${node.id}`);
    seen.add(node.id);
    assertNodeIdentity(node.children, seen);
  }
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

function createPlace(track: TeachKnowledgeTrack, mapId: string | null, nodeId: string | null): CreatePlace {
  if (track !== 'public' || mapId === null || mapId === 'all' || nodeId === null || nodeId === 'all') return null;
  return { courseId: mapId, nodeId };
}

function acceptRate(item: TeachBankItem): string | null {
  if (item.nSubmit <= 0) return null;
  const rate = Math.round((item.nAccept / item.nSubmit) * 100);
  if (!Number.isFinite(rate)) return null;
  return `通过率 ${rate}%`;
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

function excludeIds(inPaper: ReadonlySet<number>, onlyNew: boolean): number[] {
  if (!onlyNew) return [];
  return [...inPaper].sort((left, right) => left - right);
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

function mapOptions(maps: readonly DualTrackKnowledgeMap[], track: TeachKnowledgeTrack): SimpleSelectOption[] {
  const allLabel = track === 'public' ? '全部公共导图（不按知识点筛）' : '全部题目（不按知识点筛）';
  if (maps.length === 0) {
    return [{ value: 'all', label: allLabel }];
  }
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

function parseVirtualOwnerSelection(value: string): number | null {
  if (value === 'all' || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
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
                className="min-w-0 flex-1 shrink justify-start"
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

function BankRow({
  item,
  itemMeta,
  inPaper,
  selected,
  locked,
  dragCleanupRef,
  onToggle,
  onOpen,
  onAdd,
}: {
  item: TeachBankItem;
  itemMeta: TeachBankItemMeta | null;
  inPaper: boolean;
  selected: boolean;
  locked: boolean;
  dragCleanupRef: RowDragCleanupRef;
  onToggle: (on: boolean) => void;
  onOpen: () => void;
  onAdd: () => void;
}): JSX.Element {
  const canDrag = !locked && !inPaper;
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
    data: { from: 'bank', item } satisfies BankDragPayload,
  });
  const rate = acceptRate(item);
  const firstTag = item.tags.find((tag) => tag !== '') ?? null;
  const sharedFrom = item.hidden && item.schoolShared && !item.mine ? `共享自${item.ownerName}` : null;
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
      className="flex items-start gap-2 border-b border-line-subtle px-3 py-2"
      {...(canDrag ? attributes : undefined)}
      {...(canDrag ? listeners : undefined)}
    >
      <span className="mt-0.5 shrink-0" onPointerDown={stopPointer} onKeyDown={stopKey}>
        <Checkbox
          size="sm"
          aria-label={`选择 ${item.pid}`}
          checked={inPaper || selected}
          disabled={locked || inPaper}
          onCheckedChange={(on) => {
            if (locked || inPaper) return;
            onToggle(on);
          }}
        />
      </span>
      <Button
        type="button"
        variant="ghost"
        className="h-auto! min-w-0 flex-1 shrink items-start justify-start whitespace-normal px-2 py-1 text-left"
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
            <span className="min-w-0 truncate text-sm text-fg">{item.title}</span>
          </span>
          <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-subtle">
            <Badge variant="outline" size="sm">{TEACH_KIND_LABEL[item.kind]}</Badge>
            {item.difficulty !== null ? <span className="tabular">难度 {item.difficulty}</span> : null}
            {firstTag ? <span>{firstTag}</span> : null}
            {rate ? <span className="tabular">{rate}</span> : null}
            {sharedFrom ? <span>{sharedFrom}</span> : null}
            {itemMeta?.virtualOwner ? (
              <Badge variant="outline" size="sm">{itemMeta.virtualOwner.uname}</Badge>
            ) : null}
            {extraPlacements ? (
              <Badge variant="outline" size="sm" title={extraPlacementTitle}>
                {`+${extraPlacements.length - 1} 个公共知识点`}
              </Badge>
            ) : null}
            {inPaper ? <span>已加入</span> : null}
          </span>
        </span>
      </Button>
      {inPaper ? (
        <span className="grid h-(--control-sm) w-(--control-sm) shrink-0 place-items-center text-success-fg">
          <Check />
        </span>
      ) : (
        <span className="shrink-0" onPointerDown={stopPointer} onKeyDown={stopKey}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={`加入 ${item.pid}`}
            disabled={locked}
            onClick={onAdd}
          >
            <Plus />
          </Button>
        </span>
      )}
    </div>
  );
}

export function BankPane({
  type,
  locked,
  pools,
  onSelectMany,
  inPaper,
  selection,
  onToggleSelect,
  onClearSelection,
  onAdd,
  onCreateObjective,
  onItemsLoaded,
  refreshToken,
}: {
  type: TeachType;
  locked: boolean;
  inPaper: ReadonlySet<number>;
  selection: ReadonlySet<number>;
  pools?: readonly SetDrawPool[];
  onSelectMany?: (ids: number[]) => void;
  onToggleSelect: (docId: number, on: boolean) => void;
  onClearSelection: () => void;
  onAdd: (items: TeachBankItem[], poolId?: string) => void;
  onCreateObjective: (kind: BasicObjectiveKind, node: CreatePlace) => void;
  onItemsLoaded: (items: TeachBankItem[]) => void;
  refreshToken: number;
}): JSX.Element {
  const { setNodeRef, isOver, active } = useDroppable({ id: 'bank-pane' });
  const [tree, setTree] = useState<DualTrackKnowledgeTree | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [treeLoading, setTreeLoading] = useState(true);
  const [track, setTrack] = useState<TeachKnowledgeTrack>('public');
  const [mapId, setMapId] = useState<string | null>(null);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [source, setSource] = useState<SourceFilter>('all');
  const [kind, setKind] = useState<KindFilter>('all');
  const [difficulty, setDifficulty] = useState<DifficultyFilter>('all');
  const [virtualOwnerUid, setVirtualOwnerUid] = useState<string>('all');
  const [apiVirtualAccounts, setApiVirtualAccounts] = useState<VirtualAccountSummary[]>([]);
  const [itemMetaByDocId, setItemMetaByDocId] = useState<ReadonlyMap<number, TeachBankItemMeta>>(() => new Map());
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [onlyNew, setOnlyNew] = useState(false);
  const [loadedPage, setLoadedPage] = useState(0);
  const [fetchPage, setFetchPage] = useState(1);
  const [fetchTick, setFetchTick] = useState(0);
  const [items, setItems] = useState<TeachBankItem[]>([]);
  const [pageCount, setPageCount] = useState(1);
  const [total, setTotal] = useState(0);
  const [selectingAll, setSelectingAll] = useState(false);
  const selectRequest = useRef(0);
  const [listError, setListError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [settled, setSettled] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [previewDocId, setPreviewDocId] = useState<number | null>(null);
  const loadedType = useRef<TeachType | null>(null);
  const listRequest = useRef(0);
  const cacheRef = useRef(new Map<number, TeachBankItem>());
  const shareOverrides = useRef(new Map<number, ShareOverride>());
  const sharePending = useRef(new Set<number>());
  const shareEpoch = useRef(0);
  const shareSeq = useRef(0);
  const onItemsLoadedRef = useRef(onItemsLoaded);
  const onClearSelectionRef = useRef(onClearSelection);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const trackRef = useRef<TeachKnowledgeTrack>(track);
  const mapIdRef = useRef<string | null>(mapId);
  const nodeIdRef = useRef<string | null>(nodeId);
  onItemsLoadedRef.current = onItemsLoaded;
  onClearSelectionRef.current = onClearSelection;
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
        console.warn('teach bank virtual accounts catalog unavailable', { error: caught });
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
  const effectiveVirtualOwnerUid = track === 'public' ? selectedVirtualOwnerUid : null;
  const effectiveVirtualOwnerKey = effectiveVirtualOwnerUid === null ? 'all' : String(effectiveVirtualOwnerUid);

  const activeMaps: readonly DualTrackKnowledgeMap[] = useMemo(() => {
    if (!tree) return [];
    return track === 'public' ? tree.publicMaps : tree.myMaps;
  }, [tree, track]);

  const excluded = excludeIds(inPaper, onlyNew);
  const excludeKey = excluded.join(',');
  const filterKey = [
    type,
    track,
    mapId ?? '',
    nodeId ?? '',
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

  const listing = mapId === 'all' || (mapId !== null && nodeId !== null);
  const currentMap = mapId !== null && mapId !== 'all'
    ? activeMaps.find((entry) => entry.id === mapId) ?? null
    : null;
  const hiddenKinds = disallowedTeachKinds(type);
  const objectiveKinds = TEACH_ALLOWED_KINDS[type].filter(isBasicObjectiveKind);
  const place = createPlace(track, mapId, nodeId);
  const paperOver = isOver && isPaperDrag(active);
  const selectionScope = [filterKey, qInput, String(locked), [...inPaper].join(',')].join('\u001F');

  useEffect(() => {
    setSelectingAll(false);
    return () => { selectRequest.current += 1; };
  }, [selectionScope]);

  useEffect(() => {
    const timer = window.setTimeout(() => setQ(qInput), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [qInput]);

  useEffect(() => {
    if (kind !== 'all' && !isTeachKindAllowed(type, kind)) setKind('all');
  }, [type, kind]);

  useEffect(() => {
    let cancelled = false;
    const typeChanged = loadedType.current !== null && loadedType.current !== type;
    if (typeChanged) {
      mapIdRef.current = null;
      nodeIdRef.current = null;
      setTree(null);
      setMapId(null);
      setNodeId(null);
      setPreviewDocId(null);
      setExpanded(new Set());
    }
    setTreeLoading(true);
    setTreeError(null);
    getJson(teachApi.knowledgeTree(type, { virtualOwnerUid: effectiveVirtualOwnerUid }), TREE_FALLBACK)
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseDualTrackKnowledgeTree(raw);
        assertMapListIdentity(parsed.publicMaps);
        assertMapListIdentity(parsed.myMaps);
        const keep = loadedType.current === type;
        loadedType.current = type;
        setTree(parsed);
        const currentTrack = trackRef.current;
        const currentMapId = mapIdRef.current;
        const currentNodeId = nodeIdRef.current;
        const trackMaps = currentTrack === 'public' ? parsed.publicMaps : parsed.myMaps;
        const fallbackAll = currentTrack === 'public' && effectiveVirtualOwnerUid !== null;
        const nextMapId = keepMapId(trackMaps, keep ? currentMapId : null, fallbackAll);
        mapIdRef.current = nextMapId;
        setMapId(nextMapId);
        const nextMap = nextMapId !== null && nextMapId !== 'all'
          ? trackMaps.find((entry) => entry.id === nextMapId) ?? null
          : null;
        const nodeStillValid =
          currentNodeId === null ||
          currentNodeId === 'all' ||
          (nextMap !== null && hasNodeId(nextMap.nodes, currentNodeId));
        if (!keep || (currentMapId !== null && nextMapId !== currentMapId) || !nodeStillValid) {
          nodeIdRef.current = null;
          setNodeId(null);
        }
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        console.error('teach bank knowledge tree failed', { type, error: caught });
        setTreeError(messageOf(caught, TREE_FALLBACK));
      })
      .finally(() => {
        if (!cancelled) setTreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [type, effectiveVirtualOwnerUid, refreshToken, localRefresh]);

  useEffect(() => {
    if (!listing || mapId === null) return undefined;
    const requestedPage = fetchPage;
    const epochAtRequest = shareEpoch.current;
    const seqAtRequest = shareSeq.current;
    const requestId = ++listRequest.current;
    let cancelled = false;
    const query: TeachBankQuery = {
      type,
      knowledgeSource: mapId === 'all' ? 'all' : track,
      knowledgeMapId: mapId,
      knowledgeNodeId: mapId === 'all' || nodeId === null || nodeId === 'all' ? 'all' : nodeId,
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
        if (!Number.isInteger(parsed.pageCount) || parsed.pageCount < 0) {
          throw new TypeError('题库页数不正确');
        }
        if (parsed.page !== requestedPage) {
          throw new TypeError(`题库返回了第 ${parsed.page} 页，请求的是第 ${requestedPage} 页`);
        }
        const visible = parsed.items.map((item) => projectShare(item, epochAtRequest, seqAtRequest));
        setPageCount(parsed.pageCount);
        setTotal(parsed.total);
        setLoadedPage(requestedPage);
        setItems((current) => (requestedPage === 1 ? visible : appendUnique(current, visible)));
        setItemMetaByDocId((current) => {
          if (requestedPage === 1) return parsedMeta;
          const merged = new Map(current);
          for (const [docId, entry] of parsedMeta) merged.set(docId, entry);
          return merged;
        });
        setSettled(true);
        setListError(null);
        onItemsLoadedRef.current(visible);
      })
      .catch((caught: unknown) => {
        if (cancelled || requestId !== listRequest.current) return;
        console.error('teach bank list failed', { type, track, mapId, nodeId, page: requestedPage, error: caught });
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
  }, [listing, track, mapId, nodeId, fetchPage, fetchTick, type, source, kind, difficulty, effectiveVirtualOwnerUid, q, excludeKey, refreshToken, localRefresh]);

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
    setPreviewDocId(null);
    setExpanded(new Set());
    onClearSelectionRef.current();
  }

  function selectMap(next: string) {
    mapIdRef.current = next;
    nodeIdRef.current = null;
    setMapId(next);
    setNodeId(null);
    setPreviewDocId(null);
    setExpanded(new Set());
    onClearSelectionRef.current();
  }

  function openNode(next: string) {
    nodeIdRef.current = next;
    setNodeId(next);
    setPreviewDocId(null);
    onClearSelectionRef.current();
  }

  function backToTree() {
    nodeIdRef.current = null;
    setNodeId(null);
    setPreviewDocId(null);
    onClearSelectionRef.current();
  }

  function toggleExpanded(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function chooseKind(value: string) {
    if (value === 'all') {
      setKind('all');
      return;
    }
    const parsed: ProblemKind = parseProblemKind(value);
    if (!isTeachKindAllowed(type, parsed)) throw new TypeError(`这个类型不能筛选${TEACH_KIND_LABEL[parsed]}`);
    setKind(parsed);
  }

  function chooseDifficulty(value: string) {
    if (value === 'all') {
      setDifficulty('all');
      return;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10) throw new TypeError(`难度 ${value} 不在 0 到 10`);
    setDifficulty(parsed);
  }

  function projectShare(item: TeachBankItem, epochAtRequest: number, seqAtRequest: number): TeachBankItem {
    const pending = sharePending.current.has(item.docId);
    const current = shareOverrides.current.get(item.docId);
    const epochMatches = epochAtRequest === shareEpoch.current;
    const requestCoversOverride = current !== undefined && seqAtRequest >= current.seq;
    // Drop the override only when this list started at or after it, the epoch still matches, and no POST is in flight.
    if (current !== undefined && epochMatches && !pending && requestCoversOverride) {
      shareOverrides.current.delete(item.docId);
    }
    const kept = shareOverrides.current.get(item.docId);
    if (kept === undefined) {
      cacheRef.current.set(item.docId, item);
      return item;
    }
    const stored = { ...item, schoolShared: kept.shared };
    cacheRef.current.set(item.docId, stored);
    return stored;
  }

  function commitSchoolShared(docId: number, shared: boolean, posted: boolean) {
    if (posted) shareEpoch.current += 1;
    shareSeq.current += 1;
    shareOverrides.current.set(docId, { shared, seq: shareSeq.current });
    const cached = cacheRef.current.get(docId);
    if (cached) cacheRef.current.set(docId, { ...cached, schoolShared: shared });
    setItems((current) => current.map((entry) => (
      entry.docId === docId ? { ...entry, schoolShared: shared } : entry
    )));
  }

  function setSharePending(docId: number, pending: boolean) {
    if (pending) sharePending.current.add(docId);
    else sharePending.current.delete(docId);
  }

  function commitPreviewItem(next: TeachBankItem, meta?: TeachBankItemMeta | null) {
    const override = shareOverrides.current.get(next.docId);
    const stored = override === undefined ? next : { ...next, schoolShared: override.shared };
    cacheRef.current.set(next.docId, stored);
    setItems((current) => current.map((entry) => (entry.docId === next.docId ? stored : entry)));
    if (meta) {
      setItemMetaByDocId((current) => {
        const merged = new Map(current);
        merged.set(next.docId, meta);
        return merged;
      });
    }
    onItemsLoadedRef.current([stored]);
  }

  function markPublicNodesMounted(docId: number) {
    setItemMetaByDocId((current) => {
      const existing = current.get(docId);
      if (!existing) return current;
      const merged = new Map(current);
      merged.set(docId, { ...existing, hasPublishedPublicNode: true });
      return merged;
    });
  }

  function addOne(docId: number, fallback: TeachBankItem) {
    const latest = cacheRef.current.get(docId);
    if (!latest) {
      setListError(`找不到题目 ${fallback.pid}，无法加入。`);
      return;
    }
    onAdd([latest]);
  }

  async function selectFiltered() {
    if (!onSelectMany || !mapId || mapId === 'all' || !nodeId || listLoading || selectingAll || locked || qInput !== q) return;
    const token = ++selectRequest.current;
    setSelectingAll(true);
    setListError(null);
    try {
      const collected = [...items];
      const seen = new Set(items.map((item) => item.docId));
      for (let page = loadedPage + 1; page <= pageCount; page += 1) {
        const epoch = shareEpoch.current;
        const seq = shareSeq.current;
        const query: TeachBankQuery = {
          type,
          knowledgeSource: track,
          knowledgeMapId: mapId,
          knowledgeNodeId: nodeId,
          virtualOwnerUid: effectiveVirtualOwnerUid,
          source,
          kind,
          difficulty,
          q,
          exclude: excluded,
          page,
        };
        const result = parseTeachBankPage(await getJson(teachApi.bank(query), LIST_FALLBACK));
        if (token !== selectRequest.current) return;
        if (result.page !== page || result.total !== total || result.pageCount !== pageCount) {
          throw new Error('筛选结果有变化，请刷新题库后重新全选。');
        }
        for (const item of result.items) {
          if (seen.has(item.docId)) throw new Error('题库分页结果有重复，请刷新后重新全选。');
          seen.add(item.docId);
          collected.push(projectShare(item, epoch, seq));
        }
      }
      if (collected.length !== total) throw new Error(`本次只读到 ${collected.length} 道，共 ${total} 道，请刷新后重新全选。`);
      const ready = collected.map((item) => cacheRef.current.get(item.docId) ?? item);
      setItems(ready);
      setLoadedPage(pageCount);
      onItemsLoadedRef.current(ready);
      const ids = ready.filter((item) => !inPaper.has(item.docId)).map((item) => item.docId);
      onSelectMany(ids);
      const skipped = ready.length - ids.length;
      if (skipped) toast.info(`已选 ${ids.length} 道，跳过 ${skipped} 道重复题。`);
    } catch (error: unknown) {
      if (token !== selectRequest.current) return;
      console.error('teach bank bulk selection failed', { track, mapId, nodeId, error });
      setListError(messageOf(error, LIST_FALLBACK));
    } finally {
      if (token === selectRequest.current) setSelectingAll(false);
    }
  }

  function addSelected(poolId?: string) {
    const missing: number[] = [];
    const chosen: TeachBankItem[] = [];
    for (const docId of selection) {
      const item = cacheRef.current.get(docId);
      if (!item) missing.push(docId);
      else chosen.push(item);
    }
    if (missing.length > 0) {
      setListError(`找不到已选题目 ${missing.join('、')}，无法加入。`);
      return;
    }
    if (poolId) onAdd(chosen, poolId);
    else onAdd(chosen);
  }

  function openCreate(kindToCreate: BasicObjectiveKind) {
    onCreateObjective(kindToCreate, place);
  }

  const menuItems: Array<MenuItem | 'separator'> = [
    ...objectiveKinds.map((objectiveKind) => ({
      label: `新建${TEACH_KIND_LABEL[objectiveKind]}`,
      onSelect: () => openCreate(objectiveKind),
    })),
    ...(objectiveKinds.length > 0 ? ['separator' as const] : []),
    {
      label: '在出题中心新建其它题型',
      onSelect: () => {
        // A successful noopener open returns null; that is not a blocked popup.
        window.open(domainPath('/problem/create'), '_blank', 'noopener');
      },
    },
  ];

  const path = currentMap && nodeId !== null && nodeId !== 'all' ? nodeTitles(currentMap.nodes, nodeId) : null;
  const crumbParts = nodeId === 'all' ? ['全部知识点'] : path ?? [];
  const previewItem = previewDocId === null ? null : cacheRef.current.get(previewDocId) ?? null;
  const previewMeta = previewItem ? itemMetaByDocId.get(previewItem.docId) ?? null : null;
  const previewMapTitle = useMemo(() => {
    if (!previewItem || !tree) return null;
    const targetId = previewMeta?.mapId ?? previewItem.courseId;
    if (!targetId) return null;
    const found =
      tree.publicMaps.find((entry) => entry.id === targetId || entry.mapId === targetId) ??
      tree.myMaps.find((entry) => entry.id === targetId || entry.mapId === targetId);
    return found?.title ?? null;
  }, [previewItem, previewMeta?.mapId, tree]);

  const showItems = settled && (listError === null || items.length > 0);
  const showLoadMore = showItems && loadedPage > 0 && loadedPage < pageCount;
  const laterPageError = showItems && listError !== null && items.length > 0;
  const selectedKinds = new Set([...selection].map((id) => cacheRef.current.get(id)?.kind));
  const targets = pools?.filter((pool) => selectedKinds.size === 1 && selectedKinds.has(pool.kind)) ?? [];
  const canSelectAllInNode = Boolean(onSelectMany && mapId && mapId !== 'all' && nodeId && nodeId !== 'all');

  return (
    <section
      ref={setNodeRef}
      aria-label="题库"
      className={cn('relative flex h-full min-h-0 flex-col', paperOver && 'ring-2 ring-inset ring-brand')}
    >
      <div {...(previewDocId !== null ? { inert: true } : {})} className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-line px-3 py-3">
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
          {tree && mapId !== 'all' ? (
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
          <span className="shrink-0 text-sm text-fg-muted">导图</span>
          <div className="min-w-0 flex-1">
            {tree && mapId !== null ? (
              <SimpleSelect
                size="sm"
                ariaLabel="导图"
                value={mapId}
                options={mapOptions(activeMaps, track)}
                onValueChange={selectMap}
              />
            ) : treeError ? null : (
              <span className="text-sm text-fg-muted">
                {treeLoading ? '正在加载导图…' : track === 'teacher' ? '还没有我的导图' : '暂无公共导图'}
              </span>
            )}
          </div>
        </div>
        {track === 'public' && virtualAccounts.length > 0 ? (
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-sm text-fg-muted">归属</span>
            <div className="min-w-0 flex-1">
              <SimpleSelect
                size="sm"
                ariaLabel="归属虚拟账号"
                value={virtualOwnerUid}
                options={[
                  { value: 'all', label: '全部虚拟账号' },
                  ...virtualAccounts.map((item) => ({
                    value: String(item.uid),
                    label: virtualAccountOptionLabel(item),
                  })),
                ]}
                onValueChange={(next) => {
                  setVirtualOwnerUid(next);
                  onClearSelectionRef.current();
                }}
              />
            </div>
          </div>
        ) : null}
      </div>
      {treeError ? (
        <div className="flex items-start gap-2 px-3 py-3">
          <div className="min-w-0 flex-1">
            <Alert tone="danger">{treeError}</Alert>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={() => setLocalRefresh((current) => current + 1)}>
            <RefreshCw />
            刷新
          </Button>
        </div>
      ) : null}
      {tree && activeMaps.length === 0 && !treeLoading && mapId !== 'all' ? (
        <EmptyState
          compact
          title={track === 'teacher' ? '还没有我的导图' : '还没有可用的公共导图'}
          description={
            track === 'teacher'
              ? '可在「我的导图」或课程工作台派生/自建导图，或切回「公共导图」选题目。'
              : '知识点树没有返回已发布的公共导图。'
          }
          action={(
            <Button type="button" variant="secondary" size="sm" onClick={() => selectMap('all')}>
              查看全部可用题目
            </Button>
          )}
        />
      ) : null}
      {currentMap && nodeId === null ? (
        <ScrollArea className="min-h-0 flex-1" viewportLayout="block" viewportClassName="[&>div]:w-full">
          <div className="flex items-center gap-1 pr-3">
            <span className="w-(--control-sm) shrink-0" />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-w-0 flex-1 shrink justify-start font-medium"
              onClick={() => openNode('all')}
            >
              全部知识点
            </Button>
            <span className={cn('shrink-0 text-xs tabular', currentMap.total === 0 ? 'text-fg-subtle' : 'text-fg-muted')}>
              {currentMap.total}
            </span>
          </div>
          <TreeRows
            nodes={currentMap.nodes}
            depth={0}
            expanded={expanded}
            onToggle={toggleExpanded}
            onOpen={openNode}
          />
          <p className="px-3 py-3 text-xs text-fg-subtle">
            {`数字是这个知识点（含下级）里你能选、而且这个${TEACH_TYPE_NOUN[type]}能用的题。`}
          </p>
        </ScrollArea>
      ) : null}
      {listing ? (
        <>
          {currentMap && nodeId !== null ? (
            <div className="flex min-w-0 items-center gap-1 px-2 py-1">
              <Button type="button" variant="ghost" size="sm" className="min-w-0 shrink justify-start" onClick={backToTree}>
                <span className="truncate">{currentMap.title}</span>
              </Button>
              {crumbParts.map((part, index) => {
                const last = index === crumbParts.length - 1;
                return (
                  <span key={`${part}-${index}`} className="contents">
                    <ChevronRight className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                    <span className={cn('min-w-0 truncate text-sm', last ? 'font-medium text-fg' : 'text-fg-muted')}>{part}</span>
                  </span>
                );
              })}
              {nodeId !== 'all' && path === null ? (
                <span className="min-w-0 truncate text-sm text-fg-subtle">知识点不在这张导图里</span>
              ) : null}
              <span className="flex-1" />
              <Button type="button" variant="ghost" size="sm" iconOnly aria-label="回到知识点树" onClick={backToTree}>
                <X />
              </Button>
            </div>
          ) : null}
          <div className="flex flex-col gap-2 border-b border-line px-3 py-3">
            <div className="flex items-center justify-between gap-2">
              <MiniTabs
                size="sm"
                className="min-w-0"
                aria-label="来源"
                value={source}
                onValueChange={(next) => {
                  if (next === source) return;
                  setSource(next);
                  onClearSelectionRef.current();
                }}
                items={[
                  { value: 'all', label: '全部' },
                  { value: 'school', label: '学校题库' },
                  { value: 'mine', label: '我的题目' },
                ]}
              />
              <div className="shrink-0">
                <Menu
                  label="新建题目"
                  items={menuItems}
                  trigger={(props) => (
                    <Button type="button" variant="secondary" size="sm" disabled={locked} {...props}>
                      <Plus />
                      新建
                      <ChevronDown />
                    </Button>
                  )}
                />
              </div>
            </div>
            <SearchInput
              size="sm"
              value={qInput}
              placeholder="题号、标题或标签"
              aria-label="题号、标题或标签"
              onChange={(event) => setQInput(event.target.value)}
            />
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                <SimpleSelect
                  size="sm"
                  ariaLabel="题型"
                  value={kind}
                  onValueChange={chooseKind}
                  options={[
                    { value: 'all', label: '全部题型' },
                    ...TEACH_ALLOWED_KINDS[type].map((allowed) => ({ value: allowed, label: TEACH_KIND_LABEL[allowed] })),
                  ]}
                />
              </div>
              <div className="min-w-0 flex-1">
                <SimpleSelect
                  size="sm"
                  ariaLabel="难度"
                  value={String(difficulty)}
                  onValueChange={chooseDifficulty}
                  options={[
                    { value: 'all', label: '全部难度' },
                    ...DIFFICULTY_LEVELS.map((level) => ({ value: String(level.value), label: level.label })),
                  ]}
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Checkbox size="sm" label="只看未加入的" checked={onlyNew} onCheckedChange={setOnlyNew} />
              {canSelectAllInNode && showItems && items.length ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  loading={selectingAll}
                  disabled={locked || listLoading || selectingAll || q !== qInput}
                  onClick={() => { void selectFiltered(); }}
                >
                  {`全选筛选结果（${total}）`}
                </Button>
              ) : null}
              <Button type="button" variant="ghost" size="sm" onClick={() => setLocalRefresh((current) => current + 1)}>
                <RefreshCw />
                刷新
              </Button>
            </div>
            {hiddenKinds.length > 0 ? (
              <p className="text-xs text-fg-subtle">
                {`${TEACH_TYPE_NOUN[type]}不能加${hiddenKinds.map((hidden) => TEACH_KIND_LABEL[hidden]).join('、')}，已经隐藏。`}
              </p>
            ) : null}
          </div>
          <ScrollArea className="min-h-0 flex-1" viewportLayout="block" viewportClassName="[&>div]:w-full">
            {listError && items.length === 0 ? <div className="px-3 py-3"><Alert tone="danger">{listError}</Alert></div> : null}
            {listing && !settled ? <p className="px-3 py-3 text-sm text-fg-muted">正在加载题目…</p> : null}
            {showItems && items.length === 0 ? (
              <EmptyState compact title="这个知识点下还没有你能用的题" description="可以换个来源，或者点「新建」。" />
            ) : null}
            {showItems ? items.map((item) => (
              // Keeps a shared list ancestor from counting as the only row for this pid.
              <input key={`row-scope-${item.docId}`} type="hidden" aria-label={`选择 ${item.pid}`} defaultValue={item.pid} />
            )) : null}
            {showItems ? items.map((item) => (
              <BankRow
                key={item.docId}
                item={item}
                itemMeta={itemMetaByDocId.get(item.docId) ?? null}
                inPaper={inPaper.has(item.docId)}
                selected={selection.has(item.docId)}
                locked={locked}
                dragCleanupRef={dragCleanupRef}
                onToggle={(on) => onToggleSelect(item.docId, on)}
                onOpen={() => setPreviewDocId(item.docId)}
                onAdd={() => addOne(item.docId, item)}
              />
            )) : null}
            {showLoadMore || laterPageError ? (
              <div className="flex flex-col items-stretch gap-2 px-3 py-2">
                {laterPageError ? <Alert tone="danger">{listError}</Alert> : null}
                {showLoadMore ? (
                  <div className="flex justify-center">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={listLoading || selectingAll}
                      onClick={() => {
                        if (listLoading || loadedPage < 1) return;
                        setFetchPage(loadedPage + 1);
                        setFetchTick((current) => current + 1);
                      }}
                    >
                      加载更多
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </ScrollArea>
          {selection.size > 0 ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2">
              <span className="text-sm tabular text-fg">已选 {selection.size} 道</span>
              <span className="flex-1" />
              <Button type="button" variant="ghost" size="sm" disabled={selectingAll} onClick={onClearSelection}>取消选择</Button>
              <Button type="button" variant="secondary" size="sm" className="tabular" disabled={locked || selectingAll} onClick={() => addSelected()}>
                {pools ? '加入固定题区' : `加入选中（${selection.size}）`}
              </Button>
              {targets.length ? (
                <Menu
                  label="选择随机池"
                  items={targets.map((pool) => ({ label: poolName(pool), onSelect: () => addSelected(pool.id) }))}
                  trigger={(props) => (
                    <Button type="button" variant="secondary" size="sm" disabled={locked || selectingAll} {...props}>
                      加入随机池<ChevronDown />
                    </Button>
                  )}
                />
              ) : pools?.length && selectedKinds.size > 1 ? (
                <p className="w-full text-xs text-fg-subtle">请只选同一种题型的题目再加入随机池。</p>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      </div>
      {previewItem ? (
        <BankPreview
          type={type}
          item={previewItem}
          itemMeta={previewMeta}
          inPaper={inPaper.has(previewItem.docId)}
          locked={locked}
          courseTitle={previewMapTitle}
          shareOverride={shareOverrides.current.get(previewItem.docId)?.shared}
          onSchoolShared={commitSchoolShared}
          onSharePending={setSharePending}
          onPreviewItem={commitPreviewItem}
          onPublicNodesMounted={markPublicNodesMounted}
          onAdd={() => addOne(previewItem.docId, previewItem)}
          onClose={() => setPreviewDocId(null)}
        />
      ) : null}
    </section>
  );
}
