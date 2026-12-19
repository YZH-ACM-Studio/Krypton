/**
 * Public showcase board for a finished individual IOI contest
 * (`/board/:series/:year`, e.g. /board/caucgplt/2026).
 *
 * The server ranks, awards and marks every row (hydrooj lib/public-contest-board.ts).
 * This page only presents: award lines inside the table, filters that carry the
 * counts, and the rules behind a dialog so the board stays the first thing on screen.
 */
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Crown, Info, Medal, Trophy } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { StatusDot } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { MiniTabs, type MiniTabItem } from '@/components/ui/mini-tabs';
import { Page, PageHeader, Toolbar } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { formatDateTime, resolveUiLocale } from '@/lib/format';
import { MEDAL_TEXT_CLASS, MEDAL_TONE, rankMedal, type MedalMetal } from '@/pages/rankboard/award-display';

type AwardTier = 0 | 1 | 2 | 3;
type LuckyKind = 'big' | 'small';

interface BoardCell {
  score: number;
  seconds: number | null;
  full: boolean;
  firstBlood: boolean;
}

interface BoardRow {
  uid: number;
  rank: number | null;
  /** Overall place with stars counted; 幸运柒 draws on it. */
  place: number;
  score: number;
  passed: number;
  seconds: number;
  ak: boolean;
  award: AwardTier;
  lucky: LuckyKind | null;
  cells: Array<BoardCell | null>;
  uname: string;
  studentId: string | null;
  realName: string | null;
  college: string | null;
  major: string | null;
}

interface BoardColumn {
  pid: number;
  label: string;
  title: string;
  maxScore: number;
  nAccept: number;
  nSubmit: number;
}

interface BoardHeader {
  overline: string;
  title: string;
  beginAt: string;
  endAt: string;
  problemCount: number;
  published: boolean;
  maxScore?: number;
  entrants?: number;
}

interface PublishedBoard {
  board: BoardHeader & { maxScore: number; entrants: number };
  columns: BoardColumn[];
  rows: BoardRow[];
  awards: { denominator: number; percents: number[]; quotas: number[]; counts: number[]; minScores: Array<number | null> };
  lucky: { bigRanks: number[]; yuan: Record<LuckyKind, number> };
  /** Server includes this only for system administrators, with official entrants only. */
  nationalScores?: { year: number; byUid: Record<number, number> };
}

type PublicBoardPayload = { board: BoardHeader & { published: false } } | PublishedBoard;

type FilterKey = 'all' | 't1' | 't2' | 't3' | 'lucky' | 'ak' | 'star';
type ZoneKey = 't1' | 't2' | 't3' | 'rest' | 'none';

const AWARD_NAME = ['一等奖', '二等奖', '三等奖'] as const;
const AWARD_METAL: readonly MedalMetal[] = ['gold', 'silver', 'bronze'];
const AWARD_ICON = { gold: Crown, silver: Trophy, bronze: Medal } as const;
/** Same metals as the honour board: gold is warning, silver neutral, bronze orange. */
const METAL_DOT: Record<MedalMetal, string> = { gold: 'bg-warning', silver: 'bg-fg-subtle', bronze: 'bg-orange' };

const BOARD_VIRTUALIZE_THRESHOLD = 100;
const BOARD_ZONE_HEIGHT = 32;
const BOARD_ROW_HEIGHT_WITH_TIME = 48;
const BOARD_ROW_HEIGHT_COMPACT = 40;
const BOARD_OVERSCAN_PX = 480;
const BOARD_DEFAULT_VIEWPORT_HEIGHT = 768;

type CellKind = 'first-blood' | 'full' | 'partial' | 'zero';

interface RowStyleSet {
  rank: string;
  player: string;
  college: string;
  award: string;
  score: string;
  national: string;
  passed: string;
  totalTime: string;
  emptyProblem: string;
  problem: Record<CellKind, string>;
}

const BASE_BOARD_ROW_CLASS =
  'border-b border-line-subtle transition-colors duration-(--dur-1) ease-(--ease-standard) hover:bg-surface-hover data-[state=selected]:bg-brand-soft/60 group';
const ZONE_ROW_CLASS = 'border-b border-line-subtle transition-colors duration-(--dur-1) ease-(--ease-standard)';
const BASE_CELL_CLASS = 'px-3 align-middle text-sm text-fg';
const ZONE_CELL_CLASS = cn(BASE_CELL_CLASS, 'h-8 bg-surface-sunken p-0');
const PINNED_CELL_BG = 'bg-surface group-hover:bg-surface-hover';
const RANK_PLAIN_CLASS = 'font-mono text-sm tabular text-fg-subtle';
const RANK_MEDAL_CLASS: Record<MedalMetal, string> = {
  gold: cn('font-mono text-sm tabular font-bold', MEDAL_TEXT_CLASS.gold),
  silver: cn('font-mono text-sm tabular font-bold', MEDAL_TEXT_CLASS.silver),
  bronze: cn('font-mono text-sm tabular font-bold', MEDAL_TEXT_CLASS.bronze),
};

function buildRowStyles(height: 'h-10' | 'h-12'): RowStyleSet {
  const problemBase = cn(
    BASE_CELL_CLASS,
    'w-16 min-w-16 border-l border-line-subtle px-1 text-center leading-tight tabular 3xl:text-md',
    height,
  );
  return {
    rank: cn(BASE_CELL_CLASS, 'sticky left-0 z-10 w-14 min-w-14 text-center 3xl:text-md', height, PINNED_CELL_BG),
    player: cn(
      BASE_CELL_CLASS,
      'sticky left-14 z-10 w-40 min-w-40 max-w-40 border-r border-line sm:w-52 sm:min-w-52 sm:max-w-52',
      height,
      PINNED_CELL_BG,
    ),
    college: cn(BASE_CELL_CLASS, 'min-w-56', height),
    award: cn(BASE_CELL_CLASS, 'min-w-40', height),
    score: cn(BASE_CELL_CLASS, 'min-w-16 text-right text-md font-semibold tabular 3xl:text-lg', height),
    national: cn(BASE_CELL_CLASS, 'min-w-28 text-right tabular text-fg-muted 3xl:text-md', height),
    passed: cn(BASE_CELL_CLASS, 'min-w-12 text-right tabular 3xl:text-md', height),
    totalTime: cn(BASE_CELL_CLASS, 'min-w-20 text-right tabular text-fg-muted 3xl:text-md', height),
    emptyProblem: cn(BASE_CELL_CLASS, 'w-16 min-w-16 border-l border-line-subtle px-1', height),
    problem: {
      'first-blood': cn(problemBase, 'bg-success text-on-success'),
      full: cn(problemBase, 'bg-success-soft text-success-fg'),
      partial: cn(problemBase, 'bg-warning-soft text-warning-fg'),
      zero: cn(problemBase, 'bg-danger-soft text-danger-fg'),
    },
  };
}

const ROW_STYLES_WITH_TIME = buildRowStyles('h-12');
const ROW_STYLES_COMPACT = buildRowStyles('h-10');

interface IndexedBoardRow {
  row: BoardRow;
  zone: ZoneKey;
  searchText: string;
  secondLine: string;
  totalTime: string;
  cellTimes: Array<string | null>;
}

type BoardBodyItem =
  | { kind: 'zone'; key: string; zone: ZoneKey }
  | { kind: 'row'; key: string; entry: IndexedBoardRow };

export function findWindowRange(
  offsets: readonly number[],
  scrollTop: number,
  viewportHeight: number,
): { start: number; end: number } {
  const count = offsets.length - 1;
  if (count <= 0) return { start: 0, end: 0 };
  const totalHeight = offsets[count];
  const safeViewportHeight = viewportHeight > 0 ? viewportHeight : BOARD_DEFAULT_VIEWPORT_HEIGHT;
  const maxScrollTop = Math.max(0, totalHeight - safeViewportHeight);
  const effectiveScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const topBound = Math.max(0, effectiveScrollTop - BOARD_OVERSCAN_PX);
  const bottomBound = effectiveScrollTop + safeViewportHeight + BOARD_OVERSCAN_PX;

  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= topBound) lo = mid + 1;
    else hi = mid;
  }
  const start = Math.min(lo, count - 1);

  lo = start;
  hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < bottomBound) lo = mid + 1;
    else hi = mid;
  }
  const end = Math.max(start + 1, Math.min(lo, count));
  return { start, end };
}

function cellKindOf(cell: BoardCell): CellKind {
  if (cell.firstBlood) return 'first-blood';
  if (cell.full) return 'full';
  return cell.score > 0 ? 'partial' : 'zero';
}

const two = (value: number) => String(value).padStart(2, '0');
/** Hydro's scoreboard clock: HH:MM:SS, hours may exceed 24. */
export function formatBoardSeconds(seconds: number): string {
  return `${two(Math.floor(seconds / 3600))}:${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}`;
}

function awardMetal(award: AwardTier): MedalMetal | null {
  return award === 0 ? null : AWARD_METAL[award - 1];
}

function rowMatchesFilter(row: BoardRow, filter: FilterKey): boolean {
  if (filter === 'all') return true;
  if (filter === 't1') return row.award === 1;
  if (filter === 't2') return row.award === 2;
  if (filter === 't3') return row.award === 3;
  if (filter === 'lucky') return row.lucky !== null;
  if (filter === 'ak') return row.ak;
  return row.rank === null;
}

function officialZone(row: BoardRow): ZoneKey {
  if (row.passed === 0) return 'none';
  return row.award === 0 ? 'rest' : (`t${row.award}` as ZoneKey);
}

/** A star joins the zone of the official row above it, or below it when it leads the board. */
export function boardZones(rows: readonly BoardRow[]): ZoneKey[] {
  const zones: Array<ZoneKey | null> = rows.map((row) => (row.rank === null && row.passed > 0 ? null : officialZone(row)));
  for (let index = 0; index < zones.length; index++) {
    if (zones[index] !== null) continue;
    const before = zones.slice(0, index).reverse().find((zone) => zone !== null);
    const after = zones.slice(index + 1).find((zone) => zone !== null);
    zones[index] = before ?? after ?? 'rest';
  }
  return zones as ZoneKey[];
}

function AkMark() {
  return (
    <span
      className="inline-flex h-4.5 shrink-0 items-center gap-0.5 rounded-sm bg-success px-1.5 text-2xs font-semibold tracking-wider text-on-success outline outline-success-line outline-offset-1"
      title="AK：比赛时间内全部题目满分"
    >
      <Crown className="size-3" aria-hidden="true" />
      AK
    </span>
  );
}

/** The place can differ from the rank column, because stars count here. So the badge carries it. */
function LuckyMark({ kind, yuan, place }: { kind: LuckyKind; yuan: number; place: number }) {
  const big = kind === 'big';
  return (
    <Badge tone="violet" size="sm" className="pl-0" title={`幸运柒 · 含打星总排第 ${place} 名 · ${big ? '大吉' : '小吉'} ${yuan} 元`}>
      <span className={cn('grid size-4.5 place-items-center rounded-sm', big ? 'bg-violet text-white' : 'ring-1 ring-violet-line ring-inset')}>柒</span>
      {big ? '大吉' : '小吉'}
      <span className="tabular">#{place}</span>
    </Badge>
  );
}

function AwardMark({ award }: { award: AwardTier }) {
  const metal = awardMetal(award);
  if (!metal) return null;
  const Icon = AWARD_ICON[metal];
  return (
    <Badge tone={MEDAL_TONE[metal]} size="sm">
      <Icon className="size-3" aria-hidden="true" />
      {AWARD_NAME[award - 1]}
    </Badge>
  );
}

function BoardMeta({ board, locale }: { board: BoardHeader; locale: string }) {
  const ended = Date.now() >= new Date(board.endAt).getTime();
  const endTime = new Intl.DateTimeFormat(resolveUiLocale(locale), { timeStyle: 'short' }).format(new Date(board.endAt));
  return (
    <>
      <span className="inline-flex items-center gap-1.5">
        <StatusDot tone={ended ? 'neutral' : 'info'} />
        {ended ? '已结束' : '未结束'}
      </span>
      <span className="tabular">
        {formatDateTime(board.beginAt, locale)} – {endTime}
      </span>
      <span>
        IOI · {board.problemCount} 题{board.maxScore !== undefined ? <> · 满分 <span className="tabular">{board.maxScore}</span></> : null}
      </span>
      {board.entrants !== undefined ? (
        <span>
          <span className="tabular">{board.entrants}</span> 人参赛
        </span>
      ) : null}
    </>
  );
}

function RulesDialog({ data, open, onOpenChange }: { data: PublishedBoard; open: boolean; onOpenChange(open: boolean): void }) {
  const { awards, lucky, columns } = data;
  const rules: Array<[string, ReactNode]> = [
    ['排名', '总分 → 过题数 → 总时间，前两项多者在前，总时间少者在前。'],
    [
      '奖项',
      `以过题 ≥ 1 的 ${awards.denominator} 人为基数（含打星），一等 ${awards.percents[0]}%、二等 ${awards.percents[1]}%、三等 ${awards.percents[2]}%，向上取整，共 ${awards.quotas.join(' / ')} 人。分数线上并列同获较高奖。`,
    ],
    ['打星', '照常显示成绩，不占正式名次、不获奖，名额顺延给正式选手；参与幸运柒。'],
    ['AK', `比赛时间内 ${columns.length} 题全部满分。`],
    [
      '幸运柒',
      `按含打星的总排名：第 ${lucky.bigRanks.join('、')} 名为大吉，${lucky.yuan.big} 元；其余个位为 7 的名次为小吉，${lucky.yuan.small} 元。未过题的选手不参与。`,
    ],
  ];
  const swatches: Array<[string, string, string]> = [
    ['bg-success-soft text-success-fg', '5', '满分'],
    ['bg-warning-soft text-warning-fg', '12', '部分分'],
    ['bg-danger-soft text-danger-fg', '0', '0 分'],
    ['bg-success text-on-success', '25', '一血'],
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onClose={() => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>评奖规则</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <dl className="flex flex-col gap-2.5 text-sm">
            {rules.map(([term, detail]) => (
              <div key={term} className="grid grid-cols-[4rem_1fr] gap-3">
                <dt className="text-fg-subtle">{term}</dt>
                <dd className="text-fg text-pretty">{detail}</dd>
              </div>
            ))}
          </dl>
          <div className="flex flex-wrap gap-x-4 gap-y-2 border-t border-line-subtle pt-3.5 text-xs text-fg-muted">
            {swatches.map(([tone, sample, label]) => (
              <span key={label} className="inline-flex items-center gap-1.5">
                <span className={cn('grid h-4.5 w-6 place-items-center rounded-sm text-2xs font-semibold tabular', tone)}>{sample}</span>
                {label}
              </span>
            ))}
          </div>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

function RulesAction({ data }: { data: PublishedBoard }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <Info aria-hidden="true" />
        评奖规则
      </Button>
      <RulesDialog data={data} open={open} onOpenChange={setOpen} />
    </>
  );
}

function BoardImpl({ data }: { data: PublishedBoard }) {
  const { rows, columns, awards, lucky, nationalScores } = data;
  const [filter, setFilter] = useState<FilterKey>('all');
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [showTime, setShowTime] = useState(true);
  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const zones = useMemo(() => boardZones(rows), [rows]);

  const indexedRows = useMemo<IndexedBoardRow[]>(
    () => rows.map((row, index) => {
      const searchParts: string[] = [];
      if (row.realName !== null) searchParts.push(row.realName);
      if (row.studentId !== null) searchParts.push(row.studentId);
      searchParts.push(row.uname);
      const secondParts: string[] = [];
      if (row.studentId) secondParts.push(row.studentId);
      if (row.realName && row.uname) secondParts.push(row.uname);
      return {
        row,
        zone: zones[index],
        searchText: searchParts.join('\n').toLowerCase(),
        secondLine: secondParts.join(' · '),
        totalTime: row.passed ? formatBoardSeconds(row.seconds) : '—',
        cellTimes: row.cells.map((cell) => (cell && cell.seconds !== null ? formatBoardSeconds(cell.seconds) : null)),
      };
    }),
    [rows, zones],
  );

  const tabs = useMemo(() => {
    let luckyCount = 0;
    let akCount = 0;
    let starCount = 0;
    for (const row of rows) {
      if (row.lucky !== null) luckyCount += 1;
      if (row.ak) akCount += 1;
      if (row.rank === null) starCount += 1;
    }
    const items: Array<MiniTabItem<FilterKey>> = [
      { value: 'all', label: '全部', count: rows.length },
      ...AWARD_METAL.map((metal, index) => ({
        value: `t${index + 1}` as FilterKey,
        label: AWARD_NAME[index],
        count: awards.counts[index],
        icon: <span className={cn('size-1.5 rounded-full', METAL_DOT[metal])} />,
      })),
      { value: 'lucky', label: '幸运柒', count: luckyCount },
      { value: 'ak', label: 'AK', count: akCount },
      { value: 'star', label: '打星', count: starCount },
    ];
    // AK and 打星 tabs only appear when somebody has them.
    return items.filter((item) => (item.value !== 'ak' && item.value !== 'star') || (item.count ?? 0) > 0);
  }, [rows, awards.counts]);

  const visible = useMemo(
    () => indexedRows.filter(
      (entry) => rowMatchesFilter(entry.row, filter) && (normalizedQuery === '' || entry.searchText.includes(normalizedQuery)),
    ),
    [indexedRows, filter, normalizedQuery],
  );
  const zoned = filter === 'all' && !normalizedQuery;
  const columnCount = 7 + columns.length + (nationalScores ? 1 : 0);

  const items = useMemo<BoardBodyItem[]>(() => {
    const result: BoardBodyItem[] = [];
    let currentZone: ZoneKey | null = null;
    for (const entry of visible) {
      if (zoned && entry.zone !== currentZone) {
        currentZone = entry.zone;
        result.push({ kind: 'zone', key: `zone-${entry.zone}`, zone: entry.zone });
      }
      result.push({ kind: 'row', key: `uid-${entry.row.uid}`, entry });
    }
    return result;
  }, [visible, zoned]);

  const virtualized = items.length > BOARD_VIRTUALIZE_THRESHOLD;
  const layout = useMemo(() => {
    const offsets: number[] = [0];
    const rowHeight = showTime ? BOARD_ROW_HEIGHT_WITH_TIME : BOARD_ROW_HEIGHT_COMPACT;
    for (let index = 0; index < items.length; index += 1) {
      offsets.push(offsets[index] + (items[index].kind === 'zone' ? BOARD_ZONE_HEIGHT : rowHeight));
    }
    return { offsets, totalHeight: offsets[items.length] };
  }, [items, showTime]);

  const tableRef = useRef<HTMLTableElement>(null);
  const viewportRef = useRef<HTMLElement | null>(null);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const [scrollState, setScrollState] = useState<{ scrollTop: number; viewportHeight: number }>({
    scrollTop: 0,
    viewportHeight: BOARD_DEFAULT_VIEWPORT_HEIGHT,
  });
  const scrollStateRef = useRef(scrollState);
  scrollStateRef.current = scrollState;

  const range = virtualized
    ? findWindowRange(layout.offsets, scrollState.scrollTop, scrollState.viewportHeight)
    : { start: 0, end: items.length };
  const renderedRangeRef = useRef(range);
  renderedRangeRef.current = range;

  useEffect(() => {
    if (!virtualized) {
      viewportRef.current = null;
      return;
    }
    const table = tableRef.current;
    const found = table?.closest('[data-radix-scroll-area-viewport]') ?? table?.parentElement ?? null;
    const viewport = found instanceof HTMLElement ? found : null;
    viewportRef.current = viewport;
    if (!viewport) return;

    const readViewportHeight = () => (viewport.clientHeight > 0 ? viewport.clientHeight : scrollStateRef.current.viewportHeight);
    const syncScroll = () => {
      const nextHeight = readViewportHeight();
      const maxScrollTop = Math.max(0, layoutRef.current.totalHeight - nextHeight);
      const nextTop = Math.min(Math.max(0, viewport.scrollTop), maxScrollTop);
      const nextRange = findWindowRange(layoutRef.current.offsets, nextTop, nextHeight);
      if (
        nextRange.start !== renderedRangeRef.current.start ||
        nextRange.end !== renderedRangeRef.current.end ||
        nextHeight !== scrollStateRef.current.viewportHeight
      ) {
        setScrollState({ scrollTop: nextTop, viewportHeight: nextHeight });
      }
    };

    syncScroll();
    viewport.addEventListener('scroll', syncScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncScroll);
      observer.observe(viewport);
    }
    return () => {
      viewport.removeEventListener('scroll', syncScroll);
      observer?.disconnect();
    };
  }, [virtualized]);

  useEffect(() => {
    if (!virtualized) return;
    const viewport = viewportRef.current;
    const viewportHeight =
      viewport && viewport.clientHeight > 0 ? viewport.clientHeight : scrollStateRef.current.viewportHeight;
    const maxScrollTop = Math.max(0, layout.totalHeight - viewportHeight);
    if (viewport && viewport.scrollTop > maxScrollTop) {
      viewport.scrollTop = maxScrollTop;
    }
    setScrollState((current) => (current.scrollTop > maxScrollTop ? { ...current, scrollTop: maxScrollTop } : current));
  }, [virtualized, layout.totalHeight]);

  useEffect(() => {
    if (viewportRef.current) {
      viewportRef.current.scrollTop = 0;
    }
    setScrollState((current) => (current.scrollTop === 0 ? current : { ...current, scrollTop: 0 }));
  }, [filter, normalizedQuery]);

  const zoneLabel = (zone: ZoneKey): ReactNode => {
    if (zone === 'rest') return <span className="font-semibold text-fg">未获奖</span>;
    if (zone === 'none') return <span className="font-semibold text-fg">未过题</span>;
    const index = Number(zone[1]) - 1;
    return (
      <>
        <span className={cn('size-2 rounded-full', METAL_DOT[AWARD_METAL[index]])} />
        <span className="font-semibold text-fg">{AWARD_NAME[index]}</span>
        <span className="tabular">
          {awards.counts[index]} 人 · 最低 {awards.minScores[index] ?? '—'} 分
        </span>
      </>
    );
  };

  const renderedItems = virtualized ? items.slice(range.start, range.end) : items;
  const topSpacerHeight = virtualized ? layout.offsets[range.start] : 0;
  const bottomSpacerHeight = virtualized ? layout.totalHeight - layout.offsets[range.end] : 0;

  return (
    <>
      <Toolbar
        end={(
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-fg-muted">
            <Switch size="sm" checked={showTime} onCheckedChange={setShowTime} />
            每题用时
          </label>
        )}
      >
        <SearchInput
          size="sm"
          className="w-full sm:w-64"
          placeholder="搜索姓名、学号或用户名"
          aria-label="搜索选手"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <MiniTabs value={filter} onValueChange={setFilter} items={tabs} aria-label="筛选" />
      </Toolbar>

      <Panel flush>
        {visible.length === 0 ? (
          <EmptyState compact title="没有符合条件的选手。" />
        ) : (
          <Table ref={tableRef} orientation="both" density="flush" shellClassName="max-h-(--workspace-h)" className="min-w-max">
            <TableHeader className="sticky top-0 z-20">
              <TableRow className="hover:bg-transparent">
                <TableHead className="sticky left-0 z-20 h-10 w-14 min-w-14 text-center">#</TableHead>
                <TableHead className="sticky left-14 z-20 h-10 w-40 min-w-40 max-w-40 border-r border-line sm:w-52 sm:min-w-52 sm:max-w-52">选手</TableHead>
                <TableHead className="h-10 min-w-56">学院 / 专业</TableHead>
                <TableHead className="h-10 min-w-40">奖项</TableHead>
                <TableHead className="h-10 min-w-16 text-right">总分</TableHead>
                {nationalScores ? <TableHead className="h-10 min-w-28 text-right" title="仅管理员可见；只展示未打星选手的国赛成绩">{nationalScores.year} 国赛</TableHead> : null}
                <TableHead className="h-10 min-w-12 text-right">过题</TableHead>
                <TableHead className="h-10 min-w-20 text-right">总时间</TableHead>
                {columns.map((column) => (
                  <TableHead
                    key={column.pid}
                    className="h-10 border-l border-line-subtle px-1 text-center"
                    title={`${column.label} ${column.title}\n满分 ${column.maxScore} 分 · ${column.nAccept} 人满分 · 共 ${column.nSubmit} 次提交`}
                  >
                    <span className="block font-semibold text-fg">{column.label}</span>
                    <span className="block text-2xs tabular">
                      {column.nAccept}/{column.nSubmit}
                    </span>
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {topSpacerHeight > 0 ? (
                <tr aria-hidden="true" data-virtual-spacer="top">
                  <td colSpan={columnCount} className="border-0 p-0" style={{ height: topSpacerHeight }} />
                </tr>
              ) : null}
              {renderedItems.map((item) => {
                if (item.kind === 'zone') {
                  return (
                    <tr key={item.key} data-zone={item.zone} className={ZONE_ROW_CLASS}>
                      <td colSpan={columnCount} className={ZONE_CELL_CLASS}>
                        <span className="sticky left-0 inline-flex items-center gap-2 px-4 text-xs text-fg-subtle">{zoneLabel(item.zone)}</span>
                      </td>
                    </tr>
                  );
                }
                return (
                  <BoardRowView
                    key={item.key}
                    entry={item.entry}
                    columns={columns}
                    yuan={lucky.yuan}
                    showTime={showTime}
                    nationalScores={nationalScores}
                  />
                );
              })}
              {bottomSpacerHeight > 0 ? (
                <tr aria-hidden="true" data-virtual-spacer="bottom">
                  <td colSpan={columnCount} className="border-0 p-0" style={{ height: bottomSpacerHeight }} />
                </tr>
              ) : null}
            </TableBody>
          </Table>
        )}
      </Panel>
    </>
  );
}

const Board = memo(BoardImpl);

function BoardRowViewImpl({ entry, columns, yuan, showTime, nationalScores }: {
  entry: IndexedBoardRow;
  columns: BoardColumn[];
  yuan: Record<LuckyKind, number>;
  showTime: boolean;
  nationalScores: PublishedBoard['nationalScores'];
}) {
  const { row, secondLine, totalTime, cellTimes } = entry;
  const medal = row.rank === null ? null : rankMedal(row.rank);
  const styles = showTime ? ROW_STYLES_WITH_TIME : ROW_STYLES_COMPACT;
  return (
    <tr className={BASE_BOARD_ROW_CLASS} data-uid={row.uid}>
      <td className={styles.rank}>
        {row.rank === null ? (
          <span className="font-mono text-sm text-fg-subtle" title="打星">
            *
          </span>
        ) : (
          <span className={medal ? RANK_MEDAL_CLASS[medal] : RANK_PLAIN_CLASS}>{row.rank}</span>
        )}
      </td>
      <td className={styles.player}>
        <div className="flex min-w-0 flex-col leading-tight">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium 3xl:text-md">{row.realName ?? row.uname}</span>
            {row.ak ? <AkMark /> : null}
            {row.rank === null ? (
              <Badge variant="outline" tone="neutral" size="sm">
                打星
              </Badge>
            ) : null}
          </div>
          {secondLine !== '' ? <span className="mt-0.5 truncate font-mono text-2xs text-fg-subtle">{secondLine}</span> : null}
        </div>
      </td>
      <td className={styles.college}>
        <span className="block text-sm">{row.college ?? '—'}</span>
        <span className="mt-0.5 block text-xs text-fg-subtle">{row.major ?? '—'}</span>
      </td>
      <td className={styles.award}>
        <span className="inline-flex items-center gap-1.5">
          <AwardMark award={row.award} />
          {row.lucky ? <LuckyMark kind={row.lucky} yuan={yuan[row.lucky]} place={row.place} /> : null}
        </span>
      </td>
      <td className={styles.score}>{row.score}</td>
      {nationalScores ? (
        <td className={styles.national}>
          {row.rank !== null ? nationalScores.byUid[row.uid] ?? '—' : '—'}
        </td>
      ) : null}
      <td className={styles.passed}>{row.passed}</td>
      <td className={styles.totalTime}>{totalTime}</td>
      {row.cells.map((cell, index) => {
        const column = columns[index];
        if (!cell) return <td key={column.pid} className={styles.emptyProblem} />;
        const kind = cellKindOf(cell);
        const time = cellTimes[index];
        return (
          <td
            key={column.pid}
            data-cell={kind}
            className={styles.problem[kind]}
            title={`${column.label} ${column.title} · ${cell.score}/${column.maxScore} 分${time ? ` · ${time}` : ''}${cell.firstBlood ? ' · 一血' : ''}`}
          >
            <span className="block font-semibold">{cell.score}</span>
            {showTime && time ? <span className="block text-2xs">{time}</span> : null}
          </td>
        );
      })}
    </tr>
  );
}

const BoardRowView = memo(BoardRowViewImpl);

export function PublicBoardPage() {
  const bs = useBootstrap();
  const data = bs.page.data as PublicBoardPayload;
  const published = 'rows' in data;
  const header = (
    <PageHeader
      breadcrumb={<p className="text-2xs font-semibold tracking-wider text-fg-subtle uppercase">{data.board.overline}</p>}
      title={data.board.title}
      meta={<BoardMeta board={data.board} locale={bs.locale} />}
      actions={published && data.board.published ? <RulesAction data={data} /> : null}
    />
  );

  if (!published) {
    return (
      <Page width="full">
        {header}
        <Panel>
          <EmptyState icon={<Trophy />} title="成绩尚未公布。" description="比赛结束并解除封榜后，这里会显示终榜和获奖名单。" />
        </Panel>
      </Page>
    );
  }

  return (
    <Page width="full">
      {header}
      <Board data={data} />
    </Page>
  );
}
