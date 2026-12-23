import { STATUS, STATUS_TEXTS } from '@hydrooj/common';
import { scoreTone, STATUS_DISPLAY, type StatusDisplay } from '@/components/ui/verdict';
import { domainPath } from '@/lib/domain-path';
import { readTokens } from '@/lib/read-token';

export interface ScoreboardDisplayCell {
  practiceOnly?: boolean;
  type?: string;
  raw?: unknown;
  value?: string | number;
}

export interface ScoreboardScorePalette {
  danger: string;
  warning: string;
  success: string;
}

// ds-allow DS003: 无 DOM 环境（图片导出 worker、测试）下的回退色
const SCORE_TOKEN_SPECS = {
  // ds-allow DS003: 无 DOM 环境（图片导出 worker、测试）下的回退色
  danger: ['--danger-solid', '#d73a3a'] as const,
  // ds-allow DS003: 无 DOM 环境（图片导出 worker、测试）下的回退色
  warning: ['--warning-solid', '#e0a526'] as const,
  // ds-allow DS003: 无 DOM 环境（图片导出 worker、测试）下的回退色
  success: ['--success-solid', '#1f9d55'] as const,
};

interface CachedScorePalette {
  root: HTMLElement | null;
  signature: string;
  palette: ScoreboardScorePalette;
}

let scorePaletteCache: CachedScorePalette | null = null;
let scorePaletteClearScheduled = false;

function scoreRootSignature(root: HTMLElement | null): string {
  if (!root) return '';
  return `${root.className}\0${root.getAttribute('data-theme') ?? ''}\0${root.style.getPropertyValue('--danger-solid')}\0${root.style.getPropertyValue('--warning-solid')}\0${root.style.getPropertyValue('--success-solid')}`;
}

export function readScoreboardScorePalette(): ScoreboardScorePalette {
  return readTokens(SCORE_TOKEN_SPECS);
}

function getScoreboardScorePalette(): ScoreboardScorePalette {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const signature = scoreRootSignature(root);
  if (scorePaletteCache && scorePaletteCache.root === root && scorePaletteCache.signature === signature) {
    return scorePaletteCache.palette;
  }
  const palette = readScoreboardScorePalette();
  scorePaletteCache = { root, signature, palette };
  if (!scorePaletteClearScheduled) {
    scorePaletteClearScheduled = true;
    queueMicrotask(() => {
      scorePaletteClearScheduled = false;
      scorePaletteCache = null;
    });
  }
  return palette;
}

export function scoreboardScoreColor(percentage: unknown, palette?: ScoreboardScorePalette): string | undefined {
  if (percentage === null || percentage === undefined || percentage === '') return undefined;
  const numeric = Number(percentage);
  if (!Number.isFinite(numeric)) return undefined;
  const tone = scoreTone(Math.min(100, Math.max(0, numeric)));
  return (palette ?? getScoreboardScorePalette())[tone];
}

export interface ContestProblemStatusDisplay {
  label: string;
  title: string;
  code: 'pending' | 'pass' | 'fail' | 'progress' | 'ignored';
}

export interface PersonalPracticeStatusSnapshot {
  status: unknown;
  phase: 'before' | 'after' | 'other';
}

function statusCodeFromDisplay(display: StatusDisplay): ContestProblemStatusDisplay['code'] {
  if (display.live === 'pulse') return 'pending';
  if (display.live === 'spin') return 'progress';
  if (display.tone === 'success') return 'pass';
  if (display.short === 'IGN') return 'ignored';
  return 'fail';
}

export function getContestProblemStatus(status: unknown): ContestProblemStatusDisplay | null {
  if (status === null || status === undefined || status === '') return null;
  const value = Number(status);
  if (!Number.isInteger(value)) {
    return { label: '状态异常', title: `Invalid contest status: ${String(status)}`, code: 'fail' };
  }
  if (!Object.hasOwn(STATUS_DISPLAY, value)) {
    return { label: `未知 ${value}`, title: `Unknown contest status: ${value}`, code: 'fail' };
  }
  const key = value as STATUS;
  const display = STATUS_DISPLAY[key];
  return {
    label: display.short,
    title: STATUS_TEXTS[key],
    code: statusCodeFromDisplay(display),
  };
}

export function getPersonalPracticeStatus(snapshot: PersonalPracticeStatusSnapshot | null | undefined): ContestProblemStatusDisplay | null {
  if (!snapshot) return null;
  const display = getContestProblemStatus(snapshot.status);
  if (!display || display.code !== 'pass') return display;
  if (snapshot.phase === 'before') {
    return {
      ...display,
      label: '个人已通过（赛前）',
      title: 'Accepted before this contest',
    };
  }
  return {
    ...display,
    label: '已通过',
  };
}

export function isExamRule(rule: unknown): boolean {
  return rule === 'exam';
}

export function readContestId(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  return undefined;
}

export function examContestId(tdoc: { docId?: unknown; _id?: unknown }): string {
  return readContestId(tdoc.docId) || readContestId(tdoc._id) || '';
}

export function postContestProblemEntryUrl(input: {
  rule: unknown;
  clientRequired: boolean;
  practiceSupported: boolean;
  practiceOpen: boolean;
  ended: boolean;
  detailUrl: string;
  contestId: string;
}): string {
  const pathnameHint = input.detailUrl.startsWith('/d/') ? input.detailUrl : undefined;
  if (isExamRule(input.rule)) return domainPath(`/exam-mode/${encodeURIComponent(input.contestId)}`, pathnameHint);
  if (input.clientRequired && (!input.practiceSupported || !input.ended || !input.practiceOpen)) {
    return domainPath(`/exam-mode/${encodeURIComponent(input.contestId)}`, pathnameHint);
  }
  return domainPath(`${input.detailUrl}/problems`, pathnameHint);
}

export function canSubmitProblemMode(mode: unknown): boolean {
  return mode === 'normal' || mode === 'contest' || mode === 'correction';
}

export function scoreboardParticipantColumn(header: ScoreboardDisplayCell[], teamMode: boolean): number {
  const userColumn = header.findIndex((cell) => cell.type === 'user');
  if (userColumn >= 0) return userColumn;
  return teamMode && header.length > 1 ? 1 : -1;
}

export function scoreboardRowMatches(row: ScoreboardDisplayCell[], participantColumn: number, participantId: unknown): boolean {
  if (participantColumn < 0 || participantId === null || participantId === undefined) return false;
  const rowId = row[participantColumn]?.raw;
  return rowId !== null && rowId !== undefined && String(rowId) === String(participantId);
}

export function prioritizeCurrentScoreboardRows<T extends ScoreboardDisplayCell[]>(
  rows: T[],
  participantColumn: number,
  participantId: unknown,
): T[] {
  const own: T[] = [];
  const others: T[] = [];
  for (const row of rows) {
    (scoreboardRowMatches(row, participantColumn, participantId) ? own : others).push(row);
  }
  return own.length ? [...own, ...others] : rows;
}

export function isUnofficialScoreboardRank(value: unknown): boolean {
  return value === 0 || value === '0' || value === '*';
}

export function scoreboardRankCell<T extends ScoreboardDisplayCell>(row: T[]): T | undefined {
  return row.find((cell) => cell.type === 'rank');
}

export function filterOfficialScoreboardRows<T extends ScoreboardDisplayCell[]>(rows: T[]): T[] {
  return rows.filter((row) => !row.some((cell) => cell.practiceOnly) && !isUnofficialScoreboardRank(scoreboardRankCell(row)?.value));
}

export function officialOnlyFromLocation(hash: string, stored?: string | null): boolean {
  const normalized = hash.startsWith('#') ? hash.slice(1) : hash;
  if (normalized === 'filter=rank' || normalized === 'official') return true;
  if (normalized === 'filter=all' || normalized === 'all') return false;
  return stored === '1' || stored === 'true';
}
