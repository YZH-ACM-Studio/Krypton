/**
 * Zero-YAML judge time/memory limit parsing and formatting helpers.
 *
 * Parsing delegates directly to `@hydrooj/utils/lib/common` (`parseTimeMS`,
 * `parseMemoryMB`) so frontend validation, preview, and companion export stay
 * strictly aligned with Hydro's backend judge parser, while failing closed to
 * `null` on negative, non-finite, empty, or malformed values.
 */

import {
  parseMemoryMB as hydroParseMemoryMB,
  parseTimeMS as hydroParseTimeMS,
} from '@hydrooj/utils/lib/common';

const TIME_PICKER_RE = /^([0-9]+(?:\.[0-9]*)?)([mu]?)s?$/;
const MEMORY_PICKER_RE = /^([0-9]+(?:\.[0-9]*)?)([kmg])b?$/;

/**
 * Parse a Hydro time limit (`'1s'`, `'1500ms'`, `'1.5'`, `'500us'`, `1000`) to
 * non-negative milliseconds using `@hydrooj/utils/lib/common`, or `null` when
 * empty, negative, non-finite, or unparseable.
 */
export function parseTimeMS(input: unknown): number | null {
  if (input == null) return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    return input === 0 ? 0 : input;
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  try {
    const parsed = hydroParseTimeMS(trimmed, true);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return parsed === 0 ? 0 : parsed;
  } catch {
    return null;
  }
}

/**
 * Parse a Hydro memory limit (`'256m'`, `'512k'`, `'1g'`, `256`) to
 * non-negative megabytes using `@hydrooj/utils/lib/common`, or `null` when
 * empty, negative, non-finite, or unparseable.
 */
export function parseMemoryMB(input: unknown): number | null {
  if (input == null) return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    return input === 0 ? 0 : input;
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  try {
    const parsed = hydroParseMemoryMB(trimmed, true);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return parsed === 0 ? 0 : parsed;
  } catch {
    return null;
  }
}

/** Format milliseconds as a compact Hydro config time string (`'1s'`, `'1500ms'`). */
export function formatTime(ms: number | null | undefined, preferUnit?: 'ms' | 's'): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (preferUnit === 'ms') return `${Math.round(ms)}ms`;
  if (preferUnit === 's') return `${(ms / 1000).toString()}s`;
  if (ms < 1000 || ms % 1000 !== 0) return `${Math.round(ms)}ms`;
  return `${ms / 1000}s`;
}

/** Format megabytes as a compact Hydro config memory string (`'256m'`, `'1g'`, `'512k'`). */
export function formatMemory(mb: number | null | undefined, preferUnit?: 'k' | 'm' | 'g'): string {
  if (mb == null || !Number.isFinite(mb)) return '';
  if (preferUnit === 'k') return `${Math.round(mb * 1024)}k`;
  if (preferUnit === 'g') return `${(mb / 1024).toString()}g`;
  if (preferUnit === 'm') return `${Math.round(mb)}m`;
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024}g`;
  if (mb < 1 && mb > 0) return `${Math.round(mb * 1024)}k`;
  return `${Math.round(mb)}m`;
}

/** Format milliseconds for student/author-facing displays (`'1 s'`, `'1500 ms'`, `'—'`). */
export function formatHumanTime(ms: number | null | undefined, empty = '—'): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return empty;
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000} s`;
  return `${Math.round(ms)} ms`;
}

/** Format megabytes for student/author-facing displays (`'256 MB'`, `'1 GB'`, `'512 KB'`, `'—'`). */
export function formatHumanMemory(mb: number | null | undefined, empty = '—'): string {
  if (mb == null || !Number.isFinite(mb) || mb < 0) return empty;
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024} GB`;
  if (mb < 1 && mb > 0) return `${Math.round(mb * 1024)} KB`;
  return `${Math.round(mb)} MB`;
}

/** Format a min–max limit range with an en-dash and trailing unit (`'1000–2000 ms'`). */
export function formatLimitRange(min: number | null | undefined, max: number | null | undefined, unit: string): string {
  const lower = typeof min === 'number' && Number.isFinite(min) ? min : undefined;
  const upper = typeof max === 'number' && Number.isFinite(max) ? max : undefined;
  if (lower != null && upper != null && lower !== upper) return `${lower}\u2013${upper} ${unit}`;
  const single = lower ?? upper;
  if (single == null) return '';
  return `${single} ${unit}`;
}

/**
 * Split a Hydro time limit into `{ value, unit: 'ms' | 's' }` for the dual-input
 * picker, matching `@hydrooj/utils/lib/common`'s unit semantics.
 */
export function splitTime(input: string | number | undefined | null): { value: string; unit: 'ms' | 's' } {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return { value: '', unit: 's' };
    return { value: String(input === 0 ? 0 : input), unit: 'ms' };
  }
  if (!input) return { value: '', unit: 's' };
  const s = String(input).trim().toLowerCase();
  if (!s || s.startsWith('-')) return { value: '', unit: 's' };
  const asNum = +s;
  if (Number.isSafeInteger(asNum) && asNum >= 0) {
    return { value: String(asNum === 0 ? 0 : asNum), unit: 'ms' };
  }
  const match = TIME_PICKER_RE.exec(s);
  if (!match) return { value: '', unit: 's' };
  const rawValue = match[1];
  const prefix = match[2];
  if (prefix === 'u') {
    return { value: String(Math.floor(Number.parseFloat(rawValue) * 0.001)), unit: 'ms' };
  }
  if (prefix === 'm') {
    return { value: rawValue, unit: 'ms' };
  }
  return { value: rawValue, unit: 's' };
}

/**
 * Split a Hydro memory limit into `{ value, unit: 'k' | 'm' | 'g' }` for the
 * dual-input picker, matching `@hydrooj/utils/lib/common`'s unit semantics.
 */
export function splitMemory(input: string | number | undefined | null): { value: string; unit: 'k' | 'm' | 'g' } {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return { value: '', unit: 'm' };
    return { value: String(input === 0 ? 0 : input), unit: 'm' };
  }
  if (!input) return { value: '', unit: 'm' };
  const s = String(input).trim().toLowerCase();
  if (!s || s.startsWith('-')) return { value: '', unit: 'm' };
  const asNum = +s;
  if (Number.isSafeInteger(asNum) && asNum >= 0) {
    return { value: String(asNum === 0 ? 0 : asNum), unit: 'm' };
  }
  const match = MEMORY_PICKER_RE.exec(s);
  if (!match) return { value: '', unit: 'm' };
  return { value: match[1], unit: match[2] as 'k' | 'm' | 'g' };
}

export function joinTime(value: string, unit: 'ms' | 's'): string | undefined {
  if (!value.trim()) return undefined;
  return `${value}${unit}`;
}

export function joinMemory(value: string, unit: 'k' | 'm' | 'g'): string | undefined {
  if (!value.trim()) return undefined;
  return `${value}${unit}`;
}
