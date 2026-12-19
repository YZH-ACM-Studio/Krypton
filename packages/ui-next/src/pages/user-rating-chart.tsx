import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getInstanceByDom } from 'echarts/core';
import { EChart, type KryptonEChartsOption } from '@/components/ui/echart';
import { SimpleTooltip } from '@/components/ui/tooltip';

/** Server-projected contest history. Visibility is already applied; do not fetch. */
export interface ExternalRatingHistoryPoint {
  ratedAt: string;
  rating: number;
  contestName?: string;
}

interface IndexedRatingPoint {
  index: number;
  timestamp: number;
}

function formatExternalRatingPointTooltip(point: ExternalRatingHistoryPoint): string {
  const lines: string[] = [];
  if (point.contestName) lines.push(point.contestName);
  if (point.ratedAt) lines.push(point.ratedAt);
  lines.push(`Rating ${String(Math.round(point.rating))}`);
  return lines.join('\n');
}

function buildIndexedRatingPoints(points: ExternalRatingHistoryPoint[]): IndexedRatingPoint[] {
  const indexed: IndexedRatingPoint[] = [];
  let isSorted = true;
  let prevTimestamp = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < points.length; index += 1) {
    const timestamp = Date.parse(points[index].ratedAt);
    if (!Number.isFinite(timestamp)) continue;
    if (timestamp < prevTimestamp) isSorted = false;
    prevTimestamp = timestamp;
    indexed.push({ index, timestamp });
  }
  if (!isSorted) {
    indexed.sort((a, b) => a.timestamp - b.timestamp);
  }
  return indexed;
}

function nearestIndexedRatingPoint(indexed: readonly IndexedRatingPoint[], targetTimestamp: number): number | null {
  if (indexed.length === 0 || !Number.isFinite(targetTimestamp)) return null;
  let lo = 0;
  let hi = indexed.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (indexed[mid].timestamp < targetTimestamp) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return indexed[0].index;
  const prev = indexed[lo - 1];
  const curr = indexed[lo];
  return targetTimestamp - prev.timestamp <= curr.timestamp - targetTimestamp ? prev.index : curr.index;
}

function readConvertedRatingTimestamp(
  chart: NonNullable<ReturnType<typeof getInstanceByDom>>,
  pixelX: number,
): number | undefined {
  let converted: unknown;
  try {
    converted = chart.convertFromPixel({ seriesIndex: 0 }, [pixelX, 0]);
  } catch {
    return undefined;
  }
  const x: unknown = Array.isArray(converted) ? converted[0] : converted;
  if (typeof x === 'number' && Number.isFinite(x)) return x;
  if (typeof x === 'string') {
    const parsed = Date.parse(x);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function externalRatingTipAt(
  host: HTMLElement,
  clientX: number,
  points: ExternalRatingHistoryPoint[],
  indexed: readonly IndexedRatingPoint[],
): string | undefined {
  if (indexed.length === 0) return undefined;
  const chartNode = host.querySelector('div');
  if (!(chartNode instanceof HTMLElement)) return undefined;
  const chart = getInstanceByDom(chartNode);
  if (!chart || chart.isDisposed()) return undefined;
  const pixelX = clientX - chartNode.getBoundingClientRect().left;
  const targetTimestamp = readConvertedRatingTimestamp(chart, pixelX);
  if (targetTimestamp === undefined) return undefined;
  const index = nearestIndexedRatingPoint(indexed, targetTimestamp);
  if (index === null || index < 0 || index >= points.length) return undefined;
  const text = formatExternalRatingPointTooltip(points[index]);
  return text || undefined;
}

function buildExternalRatingChartOption(points: ExternalRatingHistoryPoint[]): KryptonEChartsOption {
  const option: KryptonEChartsOption = {
    grid: { left: 8, right: 12, top: 16, bottom: points.length > 20 ? 48 : 8, containLabel: true },
    tooltip: {
      trigger: 'axis',
      showContent: false,
    },
    xAxis: {
      type: 'time',
    },
    yAxis: {
      type: 'value',
      scale: true,
    },
    series: [
      {
        type: 'line',
        name: 'Rating',
        smooth: true,
        showSymbol: points.length <= 20,
        symbolSize: 6,
        data: points.map((point) => ({
          name: point.contestName || point.ratedAt,
          value: [point.ratedAt, point.rating],
        })),
      },
    ],
  };
  if (points.length > 20) {
    option.dataZoom = [
      { type: 'inside', filterMode: 'none' },
      { type: 'slider', height: 16, bottom: 4 },
    ];
  }
  return option;
}

export function UserRatingChart({ history }: { history: ExternalRatingHistoryPoint[] }) {
  const [ratingTip, setRatingTip] = useState('');
  const chartOption = useMemo(() => buildExternalRatingChartOption(history), [history]);
  const indexedHistory = useMemo(() => buildIndexedRatingPoints(history), [history]);
  const historyStateRef = useRef({ history, indexedHistory });
  historyStateRef.current = { history, indexedHistory };
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverRef = useRef<{ host: HTMLElement; clientX: number } | null>(null);

  const cancelPendingHover = useCallback(() => {
    if (hoverRafRef.current !== null) {
      window.cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    pendingHoverRef.current = null;
  }, []);

  useEffect(() => cancelPendingHover, [cancelPendingHover, history]);

  return (
    <SimpleTooltip content={<span className="whitespace-pre-line">{ratingTip}</span>}>
      <div
        className="w-full min-w-0"
        onMouseMove={(event) => {
          pendingHoverRef.current = { host: event.currentTarget, clientX: event.clientX };
          if (hoverRafRef.current !== null) return;
          hoverRafRef.current = window.requestAnimationFrame(() => {
            hoverRafRef.current = null;
            const pending = pendingHoverRef.current;
            pendingHoverRef.current = null;
            if (!pending) return;
            const { history: currentHistory, indexedHistory: currentIndexed } = historyStateRef.current;
            const next = externalRatingTipAt(pending.host, pending.clientX, currentHistory, currentIndexed);
            if (next === undefined) return;
            setRatingTip((current) => (current === next ? current : next));
          });
        }}
        onMouseLeave={() => {
          cancelPendingHover();
          setRatingTip('');
        }}
      >
        <EChart
          option={chartOption}
          className={'h-[240px] w-full min-w-0' /* ds-allow DS004: 历史曲线高度由既有契约固定为 240px，间距阶梯没有这一档 */}
        />
      </div>
    </SimpleTooltip>
  );
}
