import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * Exam countdown clock anchored to the server timestamp shipped with this page.
 * The anchor is taken once. Later reads add only the local time elapsed since
 * that read, so a wrong classroom clock cannot move the countdown and the
 * page does not keep asking the server for the time.
 */
export interface ExamServerClock {
  now(): number;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

type TickListener = () => void;

interface IntervalBucket {
  listeners: Set<TickListener>;
  timer: ReturnType<typeof setInterval>;
}

interface BoundaryBucket {
  listeners: Set<TickListener>;
  timer: ReturnType<typeof setTimeout> | null;
}

const clockOffsets = new WeakMap<ExamServerClock, number>();
const intervalBuckets = new Map<number, IntervalBucket>();
const boundaryBuckets = new Map<string, BoundaryBucket>();

function positiveMod(value: number, period: number): number {
  return ((value % period) + period) % period;
}

function subscribeInterval(intervalMs: number, listener: TickListener): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`clock interval must be a positive finite number, received ${intervalMs}`);
  }
  let bucket = intervalBuckets.get(intervalMs);
  if (!bucket) {
    const listeners = new Set<TickListener>();
    const timer = setInterval(() => {
      for (const notify of Array.from(listeners)) notify();
    }, intervalMs);
    bucket = { listeners, timer };
    intervalBuckets.set(intervalMs, bucket);
  }
  bucket.listeners.add(listener);
  return () => {
    const current = intervalBuckets.get(intervalMs);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      clearInterval(current.timer);
      intervalBuckets.delete(intervalMs);
    }
  };
}

function subscribeBoundary(
  clock: ExamServerClock,
  periodMs: number,
  phaseShiftMs: number,
  listener: TickListener,
): () => void {
  if (!Number.isFinite(periodMs) || periodMs <= 0) {
    throw new RangeError(`clock boundary period must be positive finite, received ${periodMs}`);
  }
  const knownOffset = clockOffsets.get(clock);
  const offset = knownOffset !== undefined ? knownOffset : clock.now() - Date.now();
  const phase = positiveMod(offset + phaseShiftMs, periodMs);
  const key = `${periodMs}:${phase}`;
  let bucket = boundaryBuckets.get(key);
  if (!bucket) {
    const target: BoundaryBucket = { listeners: new Set(), timer: null };
    const schedule = () => {
      const remaining = periodMs - positiveMod(Date.now() + phase, periodMs);
      const delay = Math.min(MAX_TIMEOUT_MS, remaining);
      target.timer = setTimeout(() => {
        target.timer = null;
        if (target.listeners.size === 0) return;
        for (const notify of Array.from(target.listeners)) notify();
        if (target.listeners.size > 0) schedule();
      }, delay);
    };
    boundaryBuckets.set(key, target);
    bucket = target;
    bucket.listeners.add(listener);
    schedule();
  } else {
    bucket.listeners.add(listener);
  }
  return () => {
    const current = boundaryBuckets.get(key);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      if (current.timer !== null) {
        clearTimeout(current.timer);
        current.timer = null;
      }
      boundaryBuckets.delete(key);
    }
  };
}

export function examServerClock(generatedAt: string, clientNow = Date.now()): ExamServerClock {
  const serverAt = Date.parse(generatedAt);
  if (!Number.isFinite(serverAt)) {
    throw new TypeError(`exam countdown requires a server timestamp, received ${JSON.stringify(generatedAt)}`);
  }
  const offset = serverAt - clientNow;
  const clock: ExamServerClock = {
    now() {
      return Date.now() + offset;
    },
  };
  clockOffsets.set(clock, offset);
  return clock;
}

/**
 * Schedule a one-shot callback when `clock.now()` reaches `targetMs`.
 * Chunks delays beyond the 32-bit timer limit and re-checks `clock.now()` on wake.
 */
export function scheduleClockTarget(
  clock: ExamServerClock,
  targetMs: number,
  onReach: () => void,
): () => void {
  if (!Number.isFinite(targetMs)) {
    throw new RangeError(`clock target must be finite, received ${targetMs}`);
  }
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (cancelled) return;
    const remaining = targetMs - clock.now();
    if (remaining <= 0) {
      onReach();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      arm();
    }, Math.min(remaining, MAX_TIMEOUT_MS));
  };
  arm();
  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/** One server anchor per page load with zero subscriptions and zero re-renders. */
export function useExamClock(generatedAt: string): ExamServerClock {
  return useMemo(() => examServerClock(generatedAt), [generatedAt]);
}

/** One server anchor per page load, subscribed to the shared interval ticker. */
export function useExamNow(generatedAt: string, intervalMs = 1000): number {
  const clock = useExamClock(generatedAt);
  return useClockNow(clock, intervalMs);
}

export function useClockNow(clock: ExamServerClock, intervalMs = 1000): number {
  const [now, setNow] = useState(() => clock.now());
  const prevClockRef = useRef(clock);
  useEffect(() => {
    if (prevClockRef.current !== clock) {
      prevClockRef.current = clock;
      setNow(clock.now());
    }
    return subscribeInterval(intervalMs, () => setNow(clock.now()));
  }, [clock, intervalMs]);
  return now;
}

function useClockBoundaryNow(clock: ExamServerClock, periodMs: number, phaseShiftMs: number): number {
  const [now, setNow] = useState(() => clock.now());
  const prevClockRef = useRef(clock);
  useEffect(() => {
    if (prevClockRef.current !== clock) {
      prevClockRef.current = clock;
      setNow(clock.now());
    }
    return subscribeBoundary(clock, periodMs, phaseShiftMs, () => setNow(clock.now()));
  }, [clock, periodMs, phaseShiftMs]);
  return now;
}

/** Subscribe to server time aligned to the next exact minute boundary. */
export function useClockMinuteNow(clock: ExamServerClock): number {
  return useClockBoundaryNow(clock, MINUTE_MS, 0);
}

export function useExamMinuteNow(generatedAt: string): number {
  const clock = useExamClock(generatedAt);
  return useClockMinuteNow(clock);
}

/** Subscribe to server time aligned to the next Asia/Shanghai (UTC+8) midnight. */
export function useClockDayNow(clock: ExamServerClock): number {
  return useClockBoundaryNow(clock, DAY_MS, SHANGHAI_OFFSET_MS);
}

export function useExamDayNow(generatedAt: string): number {
  const clock = useExamClock(generatedAt);
  return useClockDayNow(clock);
}
