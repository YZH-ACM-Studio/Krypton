/**
 * `<DateTime>` — single React component for every timestamp in the UI.
 *
 * All formatting is locked to **UTC+8** via `@hydrooj/common/datetime`.
 * The component renders a semantic `<time>` element so we still get
 * machine-readable `datetime` for screen readers / copy-paste, while
 * the visible text is the formatted CST string.
 *
 *   <DateTime value={tdoc.beginAt} />                    // 2026-05-21 18:30
 *   <DateTime value={tdoc.beginAt} mode="date" />        // 2026-05-21
 *   <DateTime value={tdoc.beginAt} mode="relative" />    // 3 天后
 *   <DateTime value={tdoc.beginAt} mode="both" />        // 2026-05-21 18:30 · 3 天后
 *   <DateTime value={x} fallback="—" />
 *
 * Hovering shows the **other** format as a tooltip (absolute when the
 * visible text is relative, and vice-versa). This is the cheapest way
 * to give callers full info without crowding the layout.
 */
import { type HTMLAttributes, useCallback, useSyncExternalStore } from 'react';
import { type DateInput, type FormatOptions, formatDateTime, formatDateTimeWithRelative, formatRelative, parseDate } from '@hydrooj/common';
import { cn } from '@/lib/cn';

interface SharedClockBucket {
  tick: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
}

const sharedClockBuckets = new Map<number, SharedClockBucket>();

function subscribeSharedClock(intervalMs: number, listener: () => void): () => void {
  let bucket = sharedClockBuckets.get(intervalMs);
  if (!bucket) {
    bucket = { tick: 0, listeners: new Set(), timer: null };
    sharedClockBuckets.set(intervalMs, bucket);
  }
  bucket.listeners.add(listener);
  if (bucket.timer === null) {
    const activeBucket = bucket;
    activeBucket.timer = setInterval(() => {
      activeBucket.tick += 1;
      for (const notify of activeBucket.listeners) {
        notify();
      }
    }, intervalMs);
  }
  return () => {
    const current = sharedClockBuckets.get(intervalMs);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      if (current.timer !== null) {
        clearInterval(current.timer);
        current.timer = null;
      }
      sharedClockBuckets.delete(intervalMs);
    }
  };
}

function getSharedClockSnapshot(intervalMs: number): number {
  return sharedClockBuckets.get(intervalMs)?.tick ?? 0;
}

const NOOP_SUBSCRIBE = () => () => {};
const ZERO_SNAPSHOT = () => 0;

function useSharedClock(intervalMs: number): number {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSharedClock(intervalMs, listener),
    [intervalMs],
  );
  const getSnapshot = useCallback(
    () => getSharedClockSnapshot(intervalMs),
    [intervalMs],
  );
  return useSyncExternalStore(
    intervalMs > 0 ? subscribe : NOOP_SUBSCRIBE,
    intervalMs > 0 ? getSnapshot : ZERO_SNAPSHOT,
    ZERO_SNAPSHOT,
  );
}

export type DateTimeMode =
  | 'datetime' // 2026-05-21 18:30 (default)
  | 'datetime-sec' // 2026-05-21 18:30:45
  | 'date' // 2026-05-21
  | 'date-cn' // 2026年5月21日
  | 'datetime-cn' // 2026年5月21日 18:30
  | 'relative' // 3 天后
  | 'both'; // 2026-05-21 18:30 · 3 天后

export interface DateTimeProps extends Omit<HTMLAttributes<HTMLTimeElement>, 'children'> {
  value: DateInput;
  mode?: DateTimeMode;
  /** Shown when value is null / invalid. Default `'—'`. */
  fallback?: string;
  /** Re-render every N ms to keep the relative time fresh. Default `60_000`. Set `0` to disable. */
  refreshInterval?: number;
}

export function DateTime({ value, mode = 'datetime', fallback = '—', refreshInterval = 60_000, className, ...rest }: DateTimeProps) {
  const parsed = parseDate(value);
  const wantsLive = mode === 'relative' || mode === 'both';
  const activeInterval = wantsLive && parsed !== null && Number.isFinite(refreshInterval) && refreshInterval > 0 ? refreshInterval : 0;
  const tick = useSharedClock(activeInterval);
  void tick; // subscribe to shared clock bucket while live

  if (!parsed) {
    return (
      <time className={cn('text-fg-subtle tabular', className)} {...rest}>
        {fallback}
      </time>
    );
  }

  const iso = parsed.toISOString();
  let display: string;
  let title: string;

  if (mode === 'relative') {
    display = formatRelative(parsed);
    title = formatDateTime(parsed);
  } else if (mode === 'both') {
    const { absolute, relative } = formatDateTimeWithRelative(parsed);
    display = `${absolute} · ${relative}`;
    title = formatDateTime(parsed, { precision: 'second' });
  } else {
    const precisionMap: Record<Exclude<DateTimeMode, 'relative' | 'both'>, NonNullable<FormatOptions['precision']>> = {
      datetime: 'minute',
      'datetime-sec': 'second',
      date: 'date',
      'date-cn': 'date-cn',
      'datetime-cn': 'datetime-cn',
    };
    display = formatDateTime(parsed, { precision: precisionMap[mode] });
    title = `${formatDateTime(parsed, { precision: 'second' })} · ${formatRelative(parsed)}`;
  }

  return (
    <time dateTime={iso} title={title} className={cn('tabular', className)} {...rest}>
      {display}
    </time>
  );
}

/**
 * Convenience: same as `<DateTime />` but assumes you want the absolute date.
 * Re-exported because callers often grep for `<Date>` rather than `<DateTime>`.
 */
export function DateDisplay(props: Omit<DateTimeProps, 'mode'>) {
  return <DateTime {...props} mode="date" />;
}

/** Range like "2026-05-21 18:30 → 20:30" (collapses identical date part). */
export function DateTimeRange({
  from,
  to,
  separator = ' → ',
  fallback = '—',
  className,
  mode = 'datetime',
}: {
  from: DateInput;
  to: DateInput;
  separator?: string;
  fallback?: string;
  className?: string;
  mode?: 'datetime' | 'datetime-sec' | 'date';
}) {
  const a = parseDate(from);
  const b = parseDate(to);
  if (!a || !b) {
    return <span className={cn('text-fg-subtle', className)}>{fallback}</span>;
  }
  const precision = mode === 'date' ? 'date' : mode === 'datetime-sec' ? 'second' : 'minute';
  const aStr = formatDateTime(a, { precision });
  const bStr = formatDateTime(b, { precision });
  // Same date → show date once, then time-of-day for the second.
  if (mode !== 'date') {
    const aDate = formatDateTime(a, { precision: 'date' });
    const bDate = formatDateTime(b, { precision: 'date' });
    if (aDate === bDate) {
      const bTimeOnly = bStr.slice(aDate.length).trim();
      return (
        <time className={cn('tabular', className)} title={`${aStr} → ${bStr}`}>
          {aStr}
          {separator}
          {bTimeOnly}
        </time>
      );
    }
  }
  return (
    <time className={cn('tabular', className)} title={`${aStr} → ${bStr}`}>
      {aStr}
      {separator}
      {bStr}
    </time>
  );
}
