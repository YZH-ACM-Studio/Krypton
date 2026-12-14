import { STATUS, STATUS_SHORT_TEXTS, STATUS_TEXTS } from '@hydrooj/common';
import { cn } from '@/lib/cn';
import { Badge, type BadgeTone } from './badge';
import { Spinner, StatusDot } from './display';

export interface StatusDisplay {
  label: string;
  short: string;
  tone: BadgeTone;
  live: 'none' | 'pulse' | 'spin';
}

export interface DifficultyLevel {
  value: number;
  label: string;
  tone: BadgeTone;
}

const VERDICT_FG: Record<BadgeTone, string> = {
  neutral: 'text-fg-muted',
  brand: 'text-brand-fg',
  success: 'text-success-fg',
  warning: 'text-warning-fg',
  danger: 'text-danger-fg',
  info: 'text-info-fg',
  violet: 'text-violet-fg',
  orange: 'text-orange-fg',
};

const MINUS = '\u2212';

/** Hydro status codes keyed by @hydrooj/common STATUS. Labels are the records page copy; color comes only from this table. */
export const STATUS_DISPLAY: Record<STATUS, StatusDisplay> = {
  [STATUS.STATUS_WAITING]: { label: '等待评测', short: '等待', tone: 'neutral', live: 'pulse' },
  [STATUS.STATUS_ACCEPTED]: { label: STATUS_TEXTS[STATUS.STATUS_ACCEPTED], short: STATUS_SHORT_TEXTS[STATUS.STATUS_ACCEPTED]!, tone: 'success', live: 'none' },
  [STATUS.STATUS_WRONG_ANSWER]: { label: STATUS_TEXTS[STATUS.STATUS_WRONG_ANSWER], short: STATUS_SHORT_TEXTS[STATUS.STATUS_WRONG_ANSWER]!, tone: 'danger', live: 'none' },
  [STATUS.STATUS_TIME_LIMIT_EXCEEDED]: { label: STATUS_TEXTS[STATUS.STATUS_TIME_LIMIT_EXCEEDED], short: STATUS_SHORT_TEXTS[STATUS.STATUS_TIME_LIMIT_EXCEEDED]!, tone: 'warning', live: 'none' },
  [STATUS.STATUS_MEMORY_LIMIT_EXCEEDED]: { label: STATUS_TEXTS[STATUS.STATUS_MEMORY_LIMIT_EXCEEDED], short: STATUS_SHORT_TEXTS[STATUS.STATUS_MEMORY_LIMIT_EXCEEDED]!, tone: 'warning', live: 'none' },
  [STATUS.STATUS_OUTPUT_LIMIT_EXCEEDED]: { label: STATUS_TEXTS[STATUS.STATUS_OUTPUT_LIMIT_EXCEEDED], short: STATUS_SHORT_TEXTS[STATUS.STATUS_OUTPUT_LIMIT_EXCEEDED]!, tone: 'warning', live: 'none' },
  [STATUS.STATUS_RUNTIME_ERROR]: { label: STATUS_TEXTS[STATUS.STATUS_RUNTIME_ERROR], short: STATUS_SHORT_TEXTS[STATUS.STATUS_RUNTIME_ERROR]!, tone: 'violet', live: 'none' },
  [STATUS.STATUS_COMPILE_ERROR]: { label: STATUS_TEXTS[STATUS.STATUS_COMPILE_ERROR], short: STATUS_SHORT_TEXTS[STATUS.STATUS_COMPILE_ERROR]!, tone: 'orange', live: 'none' },
  [STATUS.STATUS_SYSTEM_ERROR]: { label: STATUS_TEXTS[STATUS.STATUS_SYSTEM_ERROR], short: STATUS_SHORT_TEXTS[STATUS.STATUS_SYSTEM_ERROR]!, tone: 'neutral', live: 'none' },
  [STATUS.STATUS_CANCELED]: { label: 'Canceled', short: STATUS_SHORT_TEXTS[STATUS.STATUS_CANCELED]!, tone: 'neutral', live: 'none' },
  [STATUS.STATUS_ETC]: { label: STATUS_TEXTS[STATUS.STATUS_ETC], short: 'UKE', tone: 'danger', live: 'none' },
  [STATUS.STATUS_HACKED]: { label: STATUS_TEXTS[STATUS.STATUS_HACKED], short: STATUS_SHORT_TEXTS[STATUS.STATUS_HACKED]!, tone: 'danger', live: 'none' },
  [STATUS.STATUS_MANUAL_GRADED]: { label: '人工已评分', short: STATUS_SHORT_TEXTS[STATUS.STATUS_MANUAL_GRADED]!, tone: 'success', live: 'none' },
  [STATUS.STATUS_JUDGING]: { label: STATUS_TEXTS[STATUS.STATUS_JUDGING], short: '评测中', tone: 'info', live: 'spin' },
  [STATUS.STATUS_COMPILING]: { label: STATUS_TEXTS[STATUS.STATUS_COMPILING], short: '编译中', tone: 'info', live: 'spin' },
  [STATUS.STATUS_FETCHED]: { label: STATUS_TEXTS[STATUS.STATUS_FETCHED], short: '已取题', tone: 'info', live: 'spin' },
  [STATUS.STATUS_IGNORED]: { label: STATUS_TEXTS[STATUS.STATUS_IGNORED], short: STATUS_SHORT_TEXTS[STATUS.STATUS_IGNORED]!, tone: 'neutral', live: 'none' },
  [STATUS.STATUS_FORMAT_ERROR]: { label: STATUS_TEXTS[STATUS.STATUS_FORMAT_ERROR], short: STATUS_SHORT_TEXTS[STATUS.STATUS_FORMAT_ERROR]!, tone: 'danger', live: 'none' },
  [STATUS.STATUS_HACK_SUCCESSFUL]: { label: STATUS_TEXTS[STATUS.STATUS_HACK_SUCCESSFUL], short: 'HS', tone: 'success', live: 'none' },
  [STATUS.STATUS_HACK_UNSUCCESSFUL]: { label: STATUS_TEXTS[STATUS.STATUS_HACK_UNSUCCESSFUL], short: 'HU', tone: 'danger', live: 'none' },
};

export const DIFFICULTY_LEVELS: readonly DifficultyLevel[] = [
  { value: 0, label: '未评定', tone: 'neutral' },
  { value: 1, label: '入门', tone: 'success' },
  { value: 2, label: `普及${MINUS}`, tone: 'info' },
  { value: 3, label: `普及/提高${MINUS}`, tone: 'info' },
  { value: 4, label: '普及+/提高', tone: 'warning' },
  { value: 5, label: `提高+/省选${MINUS}`, tone: 'warning' },
  { value: 6, label: `省选/NOI${MINUS}`, tone: 'orange' },
  { value: 7, label: '省选/NOI', tone: 'orange' },
  { value: 8, label: 'NOI/NOI+', tone: 'danger' },
  { value: 9, label: 'NOI+/CTSC', tone: 'danger' },
  { value: 10, label: 'CTSC/IOI', tone: 'violet' },
];

function knownStatus(status: number): StatusDisplay | undefined {
  if (!Object.hasOwn(STATUS_DISPLAY, status)) {
    return undefined;
  }
  return STATUS_DISPLAY[status as STATUS];
}

export function statusDisplay(status: number, texts?: Record<string, string>): StatusDisplay {
  const known = knownStatus(status);
  const base: StatusDisplay = known ?? {
    label: `Status ${status}`,
    short: '?',
    tone: 'neutral',
    live: 'none',
  };
  const custom = texts?.[String(status)];
  if (typeof custom === 'string' && custom.length > 0) {
    return {
      label: custom,
      short: base.short,
      tone: base.tone,
      live: base.live,
    };
  }
  return base;
}

export function scoreTone(score: number, full = 100): 'danger' | 'warning' | 'success' {
  if (Number.isNaN(score) || score <= 0) {
    return 'danger';
  }
  if (score >= full) {
    return 'success';
  }
  return 'warning';
}

export interface VerdictProps {
  status: number;
  texts?: Record<string, string>;
  compact?: boolean;
  score?: number;
  size?: 'md' | 'lg';
}

export function Verdict({
  status,
  texts,
  compact = false,
  score,
  size = 'md',
}: VerdictProps) {
  const display = statusDisplay(status, texts);
  const large = size === 'lg';
  return (
    <span
      data-status={status}
      data-tone={display.tone}
      className={cn(
        'inline-flex items-center gap-1.5',
        VERDICT_FG[display.tone],
        large ? 'text-md font-semibold' : 'text-sm font-medium',
      )}
    >
      {display.live === 'spin'
        ? <Spinner className="size-3.5" />
        : <StatusDot tone={display.tone} pulse={display.live === 'pulse'} />}
      <span>{compact ? display.short : display.label}</span>
      {typeof score === 'number' ? <span className="tabular text-fg-subtle">{score}</span> : null}
    </span>
  );
}

function difficultyLevel(level: number | null | undefined): DifficultyLevel {
  const numeric = Number(level);
  const value = Number.isInteger(numeric) && numeric >= 0 && numeric <= 10 ? numeric : 0;
  const row = DIFFICULTY_LEVELS.find((entry) => entry.value === value);
  if (row === undefined) {
    throw new Error(`DIFFICULTY_LEVELS is missing level ${value}`);
  }
  return row;
}

export function Difficulty({ level }: { level: number | null | undefined }) {
  const row = difficultyLevel(level);
  return (
    <Badge
      variant="outline"
      size="sm"
      tone={row.tone}
      data-difficulty={row.value}
    >
      {row.label}
    </Badge>
  );
}
