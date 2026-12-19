import { isRecord } from '@hydrooj/common';
import { memo, useEffect, useRef, useState } from 'react';
import { Pause, Play, Radio } from 'lucide-react';
import type { ContestReplayFrame } from '@hydrooj/common';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { contestProblemLetter } from '@/lib/competitive-companion';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';

type Playback = { mode: 'live' } | { mode: 'paused' | 'playing'; at: number };
type ReplayRow = ContestReplayFrame['rows'][number];

const sources = { official: '正式', virtual: '历史 VP', self: '本次 VP' };
const speeds = [1, 4, 16, 60];

const REPLAY_VIRTUALIZE_THRESHOLD = 100;
const REPLAY_COMPACT_ROW_HEIGHT = 32;
const REPLAY_ACM_ROW_HEIGHT = 44;
const REPLAY_OVERSCAN_ROWS = 12;
const REPLAY_DEFAULT_VIEWPORT_HEIGHT = 640;

const REPLAY_ROW_CLASS =
  'border-b border-line-subtle transition-colors duration-(--dur-1) ease-(--ease-standard) hover:bg-surface-hover';
const REPLAY_SELF_ROW_CLASS = `${REPLAY_ROW_CLASS} bg-brand-soft`;

interface ReplayCellStyles {
  base: string;
  tabular: string;
  problem: string;
}

const REPLAY_CELL_STYLES: Record<'acm' | 'compact', ReplayCellStyles> = {
  acm: {
    base: 'h-11 px-3 align-middle text-sm text-fg',
    tabular: 'h-11 px-3 align-middle text-sm text-fg tabular',
    problem: 'h-11 px-3 align-middle text-xs leading-4 text-fg whitespace-pre text-center tabular',
  },
  compact: {
    base: 'h-8 px-3 align-middle text-sm text-fg',
    tabular: 'h-8 px-3 align-middle text-sm text-fg tabular',
    problem: 'h-8 px-3 align-middle text-sm text-fg whitespace-pre text-center tabular',
  },
};

export function replayRowHeight(rule: ContestReplayFrame['rule']): number {
  return rule === 'acm' ? REPLAY_ACM_ROW_HEIGHT : REPLAY_COMPACT_ROW_HEIGHT;
}

export function replayWindowRange(
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number = REPLAY_COMPACT_ROW_HEIGHT,
): { start: number; end: number } {
  if (rowCount <= 0) return { start: 0, end: 0 };
  const safeRowHeight = rowHeight > 0 ? rowHeight : REPLAY_COMPACT_ROW_HEIGHT;
  const safeViewportHeight = viewportHeight > 0 ? viewportHeight : REPLAY_DEFAULT_VIEWPORT_HEIGHT;
  const maxScrollTop = Math.max(0, rowCount * safeRowHeight - safeViewportHeight);
  const effectiveScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const visibleRows = Math.max(1, Math.ceil(safeViewportHeight / safeRowHeight));
  const firstVisible = Math.floor(effectiveScrollTop / safeRowHeight);
  const start = Math.max(0, Math.min(firstVisible - REPLAY_OVERSCAN_ROWS, rowCount - 1));
  const end = Math.max(start, Math.min(rowCount, firstVisible + visibleRows + REPLAY_OVERSCAN_ROWS));
  return { start, end };
}

function clockLabel(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isReplay(value: unknown): value is ContestReplayFrame {
  if (
    !isRecord(value) ||
    !Array.isArray(value.rows) ||
    !Array.isArray(value.pids) ||
    !value.pids.every(finiteNumber) ||
    !finiteNumber(value.atMs) ||
    !finiteNumber(value.availableMs) ||
    !finiteNumber(value.durationMs) ||
    value.atMs < 0 ||
    value.atMs > value.availableMs ||
    value.availableMs > value.durationMs ||
    typeof value.ended !== 'boolean' ||
    typeof value.frozen !== 'boolean' ||
    !finiteNumber(value.incomplete) ||
    typeof value.hideTotals !== 'boolean' ||
    !['ioi', 'highest', 'acm'].includes(String(value.rule))
  ) {
    return false;
  }
  const columns = value.pids.length;
  return value.rows.every(
    (row: unknown) =>
      isRecord(row) &&
      finiteNumber(row.uid) &&
      typeof row.name === 'string' &&
      (row.source === 'official' || row.source === 'self' || row.source === 'virtual') &&
      Array.isArray(row.cells) &&
      row.cells.length === columns &&
      row.cells.every((cell: unknown) => cell === null || finiteNumber(cell) || typeof cell === 'string') &&
      (value.hideTotals
        ? row.rank === undefined && row.score === undefined && row.maxPoints === undefined && row.passed === undefined && row.seconds === undefined
        : finiteNumber(row.rank) && finiteNumber(row.score) && (row.maxPoints === undefined || finiteNumber(row.maxPoints)) &&
          (value.rule !== 'ioi' || row.passed === null || finiteNumber(row.passed)) &&
          (value.rule === 'highest' || row.seconds === null || finiteNumber(row.seconds))),
  );
}

async function fetchFrame(path: string, at: number | undefined, signal: AbortSignal) {
  const url = new URL(path, window.location.href);
  if (at !== undefined) url.searchParams.set('at', String(Math.floor(at)));
  const response = await fetchHydroResponse(
    url,
    {
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    },
    '读取重放榜单失败',
  );
  if (!response.ok) throw new Error(await readHydroResponseError(response, '读取重放榜单失败'));
  const data: unknown = await response.json();
  if (!isRecord(data) || !isReplay(data.replay)) throw new Error('榜单重放数据格式错误');
  return data.replay;
}

function ReplayBoardRowImpl({
  row,
  pids,
  rule,
  hideTotals,
}: {
  row: ReplayRow;
  pids: readonly number[];
  rule: ContestReplayFrame['rule'];
  hideTotals: boolean;
}) {
  const styles = rule === 'acm' ? REPLAY_CELL_STYLES.acm : REPLAY_CELL_STYLES.compact;
  return (
    <tr className={row.source === 'self' ? REPLAY_SELF_ROW_CLASS : REPLAY_ROW_CLASS}>
      {!hideTotals && <td className={styles.tabular}>{row.rank || '*'}</td>}
      <td className={styles.base}>
        <div className="flex items-center gap-2 whitespace-nowrap">
          {row.name}
          <Badge tone={row.source === 'self' ? 'brand' : 'neutral'}>{sources[row.source]}</Badge>
        </div>
      </td>
      {!hideTotals && <td className={styles.tabular}>{row.maxPoints == null ? row.score : `${row.score}/${row.maxPoints}`}</td>}
      {!hideTotals && rule === 'ioi' && <td className={styles.tabular}>{row.passed ?? '—'}</td>}
      {!hideTotals && rule !== 'highest' && (
        <td className={styles.tabular}>{typeof row.seconds === 'number' ? clockLabel(row.seconds * 1000) : '—'}</td>
      )}
      {row.cells.map((cell, i) => (
        <td key={pids[i]} className={styles.problem}>
          {cell ?? '—'}
        </td>
      ))}
    </tr>
  );
}

const ReplayBoardRow = memo(ReplayBoardRowImpl);

function ReplayBoardTableImpl({ frame }: { frame: ContestReplayFrame }) {
  const rowCount = frame.rows.length;
  const rowHeight = replayRowHeight(frame.rule);
  const virtualized = rowCount > REPLAY_VIRTUALIZE_THRESHOLD;
  const tableRef = useRef<HTMLTableElement>(null);
  const viewportRef = useRef<HTMLElement | null>(null);
  const rowCountRef = useRef(rowCount);
  rowCountRef.current = rowCount;
  const rowHeightRef = useRef(rowHeight);
  rowHeightRef.current = rowHeight;

  const [scrollState, setScrollState] = useState<{ scrollTop: number; viewportHeight: number }>({
    scrollTop: 0,
    viewportHeight: REPLAY_DEFAULT_VIEWPORT_HEIGHT,
  });
  const scrollStateRef = useRef(scrollState);
  scrollStateRef.current = scrollState;

  const range = virtualized
    ? replayWindowRange(rowCount, scrollState.scrollTop, scrollState.viewportHeight, rowHeight)
    : { start: 0, end: rowCount };
  const renderedRangeRef = useRef(range);
  renderedRangeRef.current = range;

  useEffect(() => {
    if (!virtualized) {
      viewportRef.current = null;
      setScrollState((current) => (current.scrollTop === 0 ? current : { ...current, scrollTop: 0 }));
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
      const maxScrollTop = Math.max(0, rowCountRef.current * rowHeightRef.current - nextHeight);
      const nextTop = Math.min(Math.max(0, viewport.scrollTop), maxScrollTop);
      const nextRange = replayWindowRange(rowCountRef.current, nextTop, nextHeight, rowHeightRef.current);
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
    const maxScrollTop = Math.max(0, rowCount * rowHeight - viewportHeight);
    if (viewport && viewport.scrollTop > maxScrollTop) {
      viewport.scrollTop = maxScrollTop;
    }
    setScrollState((current) => (current.scrollTop > maxScrollTop ? { ...current, scrollTop: maxScrollTop } : current));
  }, [virtualized, rowCount, rowHeight]);

  const columnCount =
    1 +
    (frame.hideTotals ? 0 : 2 + (frame.rule === 'ioi' ? 1 : 0) + (frame.rule !== 'highest' ? 1 : 0)) +
    frame.pids.length;
  const renderedRows = virtualized ? frame.rows.slice(range.start, range.end) : frame.rows;
  const topSpacerHeight = virtualized ? range.start * rowHeight : 0;
  const bottomSpacerHeight = virtualized ? (rowCount - range.end) * rowHeight : 0;

  return (
    <Panel flush>
      <Table
        ref={tableRef}
        density="compact"
        orientation={virtualized ? 'both' : 'horizontal'}
        shellClassName={virtualized ? 'max-h-(--workspace-h)' : undefined}
        aria-label="重放榜单"
      >
        <TableHeader className={virtualized ? 'sticky top-0 z-10' : undefined}>
          <TableRow>
            {!frame.hideTotals && <TableHead>名次</TableHead>}
            <TableHead>选手</TableHead>
            {!frame.hideTotals && <TableHead>{frame.rule === 'acm' ? '通过' : '得分'}</TableHead>}
            {!frame.hideTotals && frame.rule === 'ioi' && <TableHead>得分题数</TableHead>}
            {!frame.hideTotals && frame.rule !== 'highest' && <TableHead>{frame.rule === 'acm' ? '罚时' : '总用时'}</TableHead>}
            {frame.pids.map((pid, i) => (
              <TableHead key={pid} className="text-center">
                {contestProblemLetter(i)}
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
          {renderedRows.map((row) => (
            <ReplayBoardRow
              key={`${row.source}-${row.uid}`}
              row={row}
              pids={frame.pids}
              rule={frame.rule}
              hideTotals={frame.hideTotals}
            />
          ))}
          {bottomSpacerHeight > 0 ? (
            <tr aria-hidden="true" data-virtual-spacer="bottom">
              <td colSpan={columnCount} className="border-0 p-0" style={{ height: bottomSpacerHeight }} />
            </tr>
          ) : null}
        </TableBody>
      </Table>
    </Panel>
  );
}

const ReplayBoardTable = memo(ReplayBoardTableImpl);

export function VirtualContestReplay({ url }: { url: string }) {
  const [frame, setFrame] = useState<ContestReplayFrame | null>(null);
  const [playback, setPlayback] = useState<Playback>({ mode: 'live' });
  const [speed, setSpeed] = useState(1);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  const syncRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    trigger: (() => void) | null;
  }>({ timer: null, trigger: null });

  useEffect(() => {
    const onVisibility = () => {
      const state = syncRef.current;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (!document.hidden) {
        state.trigger?.();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let controller: AbortController | null = null;
    let fetching = false;
    const started = performance.now();

    const clearTimer = () => {
      if (syncRef.current.timer !== null) {
        clearTimeout(syncRef.current.timer);
        syncRef.current.timer = null;
      }
    };

    const schedule = (delayMs: number) => {
      clearTimer();
      syncRef.current.timer = setTimeout(() => {
        syncRef.current.timer = null;
        void update();
      }, delayMs);
    };

    const update = async () => {
      if (disposed || document.hidden || fetching) return;
      fetching = true;
      const activeController = new AbortController();
      controller = activeController;
      const at = playback.mode === 'live' ? undefined : playback.at + (playback.mode === 'playing' ? (performance.now() - started) * speed : 0);
      try {
        const next = await fetchFrame(url, at, activeController.signal);
        if (disposed || activeController.signal.aborted) return;
        setFrame(next);
        setError('');
        if (playback.mode === 'playing' && next.atMs >= next.availableMs) {
          setPlayback(next.ended ? { mode: 'paused', at: next.durationMs } : { mode: 'live' });
        } else if (playback.mode === 'playing' || (playback.mode === 'live' && !next.ended)) {
          schedule(playback.mode === 'live' ? 5000 : 1000);
        }
      } catch (cause) {
        if (disposed || activeController.signal.aborted) return;
        setFrame(null);
        setError(cause instanceof Error ? cause.message : '读取重放榜单失败');
      } finally {
        fetching = false;
        if (controller === activeController) controller = null;
      }
    };

    const trigger = () => {
      void update();
    };
    syncRef.current.trigger = trigger;

    // Coalesce slider movement and keep at most one request in flight per player.
    schedule(playback.mode === 'paused' ? 140 : 0);

    return () => {
      disposed = true;
      controller?.abort();
      clearTimer();
      if (syncRef.current.trigger === trigger) {
        syncRef.current.trigger = null;
      }
    };
  }, [url, playback, speed, retry]);

  if (error) {
    return (
      <Alert
        tone="danger"
        title={error}
        action={
          <Button size="sm" variant="secondary" onClick={() => setRetry(retry + 1)}>
            重试
          </Button>
        }
      />
    );
  }
  if (!frame) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        正在读取榜单…
      </p>
    );
  }
  const at = playback.mode === 'paused' ? Math.min(playback.at, frame.availableMs) : frame.atMs;
  const playing = playback.mode === 'playing' || (playback.mode === 'live' && !frame.ended);
  return (
    <div className="min-w-0 space-y-4">
      <Panel>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="tabular text-sm font-semibold">
              回放时间 {clockLabel(frame.atMs)} / {clockLabel(frame.durationMs)}
            </span>
            {frame.frozen ? <Badge tone="warning">已封榜</Badge> : null}
          </div>
          <Input
            aria-label="回放时间"
            aria-valuetext={clockLabel(at)}
            type="range"
            min={0}
            max={frame.availableMs}
            step="any"
            value={at}
            disabled={!frame.availableMs}
            className="cursor-pointer accent-brand"
            onChange={(event) => {
              const nextAt = Math.round(event.currentTarget.valueAsNumber);
              setPlayback((current) => (current.mode === 'paused' && current.at === nextAt ? current : { mode: 'paused', at: nextAt }));
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setPlayback(playing ? { mode: 'paused', at } : { mode: 'playing', at: at >= frame.durationMs ? 0 : at })}
            >
              {playing ? <Pause /> : <Play />}
              {playing ? '暂停' : '播放'}
            </Button>
            <Select
              value={String(speed)}
              onValueChange={(value) => {
                setSpeed(Number(value));
                if (playback.mode === 'playing') setPlayback({ mode: 'playing', at });
              }}
            >
              <SelectTrigger size="sm" className="w-24" aria-label="播放倍速">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {speeds.map((s) => (
                  <SelectItem key={s} value={String(s)}>
                    {s}×
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button size="sm" variant="secondary" disabled={playback.mode === 'live'} onClick={() => setPlayback({ mode: 'live' })}>
              <Radio />
              {frame.ended ? '最终榜' : playback.mode === 'live' ? '实时跟随' : '回到当前'}
            </Button>
          </div>
        </div>
      </Panel>
      {frame.incomplete > 0 ? <Alert tone="info">有 {frame.incomplete} 份旧成绩缺少过程明细，只计入公开的最终榜。</Alert> : null}
      <ReplayBoardTable frame={frame} />
    </div>
  );
}
