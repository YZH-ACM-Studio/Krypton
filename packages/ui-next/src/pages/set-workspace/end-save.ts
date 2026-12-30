import { createRequestId } from '@/lib/request-id';
import { isContestPostPractice, isPidLockedInSupplement, type SetWorkspace } from './model';

interface DraftOwner {
  domain: { id: string };
  user: { id: number };
}

export function codeDraftScope(ws: SetWorkspace, owner: DraftOwner): string {
  const round = ws.kind === 'paper' && ws.officialRound === undefined && !ws.practice
    ? ['exam', ws.examJournalAfter ?? null, ws.window.startAt]
    : ws.officialRound?.id ?? null;
  return JSON.stringify([owner.domain.id, owner.user.id, ws.tid, round, isContestPostPractice(ws)]);
}

export interface EndCodeDraft {
  pid: number;
  code: string;
  lang: string;
  autoSaveId: string;
}

function key(ws: SetWorkspace, owner: DraftOwner): string {
  if (!ws.officialRound) throw new Error('没有可保存的正式轮次。');
  return `set-end-save:${codeDraftScope(ws, owner)}`;
}

const END_SAVE_DEBOUNCE_MS = 350;

// Keep failed writes visible to manual retries and the deadline timer in this tab.
const unsynced = new Map<string, { rows: EndCodeDraft[]; readError?: unknown }>();
// Mirror last-seen serialized sessionStorage per scope so warm reads avoid JSON.parse on every edit.
const mirror = new Map<string, { raw: string | null; rows: EndCodeDraft[] }>();
type CacheWarning = (cause: unknown) => void;
type FlushErrorMode = 'throw' | 'callback' | 'background';

interface PendingEndCode {
  pid: number;
  code: string;
  lang: string;
  onError?: CacheWarning;
}

interface PendingScopeBatch {
  timer: ReturnType<typeof setTimeout> | null;
  edits: Map<number, PendingEndCode>;
}

const pendingScopes = new Map<string, PendingScopeBatch>();
let unloadListenersInstalled = false;

function ensureUnloadListeners(): void {
  if (unloadListenersInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  unloadListenersInstalled = true;
  const flushAll = () => {
    for (const scopeKey of Array.from(pendingScopes.keys())) {
      flushScope(scopeKey, undefined, 'background');
    }
  };
  window.addEventListener('pagehide', flushAll);
  window.addEventListener('beforeunload', flushAll);
}

function parseStoredDrafts(raw: string): EndCodeDraft[] {
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) throw new Error('结束前代码草稿格式无效。');
  return value.map((row: unknown) => {
    if (
      !row ||
      typeof row !== 'object' ||
      !('pid' in row) ||
      !('code' in row) ||
      !('lang' in row) ||
      !('autoSaveId' in row) ||
      typeof row.pid !== 'number' ||
      !Number.isSafeInteger(row.pid) ||
      typeof row.code !== 'string' ||
      typeof row.lang !== 'string' ||
      typeof row.autoSaveId !== 'string'
    ) { throw new Error('结束前代码草稿内容无效。'); }
    return { pid: row.pid, code: row.code, lang: row.lang, autoSaveId: row.autoSaveId };
  });
}

function storedDrafts(scope: string): EndCodeDraft[] {
  const raw = sessionStorage.getItem(scope);
  const cached = mirror.get(scope);
  if (cached && cached.raw === raw) return cached.rows.slice();
  if (raw === null) {
    mirror.set(scope, { raw: null, rows: [] });
    return [];
  }
  const rows = parseStoredDrafts(raw);
  mirror.set(scope, { raw, rows: rows.slice() });
  return rows;
}

function readRawEndCodeDrafts(scope: string, warn?: CacheWarning): EndCodeDraft[] {
  const local = unsynced.get(scope);
  if (local) {
    if ('readError' in local) warn?.(local.readError);
    return local.rows;
  }
  try {
    return storedDrafts(scope);
  } catch (cause) {
    mirror.delete(scope);
    if (!warn) throw cause;
    warn(cause);
    // Leave unreadable drafts untouched. Keep new operations in this tab until reload.
    const rows: EndCodeDraft[] = [];
    unsynced.set(scope, { rows, readError: cause });
    return rows;
  }
}

function reportFlushError(edits: readonly PendingEndCode[], cause: unknown, mode: FlushErrorMode): void {
  if (mode === 'throw') throw cause;
  let handled = false;
  for (const edit of edits) {
    if (edit.onError) {
      edit.onError(cause);
      handled = true;
    }
  }
  if (handled) return;
  if (mode === 'background') {
    console.error('Failed to flush end-save code drafts', { cause });
    return;
  }
  throw cause;
}

function flushScope(scopeKey: string, warn: CacheWarning | undefined, mode: FlushErrorMode): EndCodeDraft[] | null {
  const batch = pendingScopes.get(scopeKey);
  if (!batch) return null;
  if (batch.timer !== null) {
    clearTimeout(batch.timer);
    batch.timer = null;
  }
  const edits = Array.from(batch.edits.values());
  pendingScopes.delete(scopeKey);
  if (edits.length === 0) return null;

  let rows: EndCodeDraft[];
  try {
    rows = readRawEndCodeDrafts(scopeKey, warn);
  } catch (cause) {
    reportFlushError(edits, cause, mode);
    return null;
  }

  const byPid = new Map<number, EndCodeDraft>();
  for (const row of rows) byPid.set(row.pid, row);
  let changed = false;
  for (const edit of edits) {
    const prior = byPid.get(edit.pid);
    if (prior && prior.code === edit.code && prior.lang === edit.lang) continue;
    byPid.set(edit.pid, {
      pid: edit.pid,
      code: edit.code,
      lang: edit.lang,
      autoSaveId: createRequestId(),
    });
    changed = true;
  }
  const nextRows = Array.from(byPid.values());
  if (!changed && !unsynced.has(scopeKey)) return nextRows;
  try {
    writeDrafts(scopeKey, nextRows, warn);
  } catch (cause) {
    reportFlushError(edits, cause, mode);
    return null;
  }
  return nextRows;
}

function resolvePendingScope(scope: string): string | null {
  if (pendingScopes.has(scope)) return scope;
  if (!scope.startsWith('set-end-save:')) {
    const prefixed = `set-end-save:${scope}`;
    if (pendingScopes.has(prefixed)) return prefixed;
  }
  return null;
}

export function flushEndCodeDrafts(scope?: string): void {
  if (scope !== undefined) {
    const target = resolvePendingScope(scope);
    if (target) flushScope(target, undefined, 'callback');
    return;
  }
  for (const scopeKey of Array.from(pendingScopes.keys())) {
    flushScope(scopeKey, undefined, 'callback');
  }
}

export function scheduleRememberEndCode(
  ws: SetWorkspace,
  owner: DraftOwner,
  pid: number,
  code: string,
  lang: string,
  onError?: CacheWarning,
): void {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !ws.action.canSubmit || isPidLockedInSupplement(ws, pid)) return;
  ensureUnloadListeners();
  const scope = key(ws, owner);
  let batch = pendingScopes.get(scope);
  if (!batch) {
    batch = { timer: null, edits: new Map() };
    pendingScopes.set(scope, batch);
  }
  batch.edits.set(pid, { pid, code, lang, onError });
  if (batch.timer !== null) clearTimeout(batch.timer);
  batch.timer = setTimeout(() => {
    flushScope(scope, undefined, 'background');
  }, END_SAVE_DEBOUNCE_MS);
}

export function readEndCodeDrafts(ws: SetWorkspace, owner: DraftOwner, warn?: CacheWarning): EndCodeDraft[] {
  const scope = key(ws, owner);
  const flushed = flushScope(scope, warn, 'throw');
  if (flushed) return flushed;
  return readRawEndCodeDrafts(scope, warn);
}

function writeDrafts(scope: string, rows: EndCodeDraft[], warn?: CacheWarning) {
  const local = unsynced.get(scope);
  if (local && 'readError' in local) {
    local.rows = rows.slice();
    if (!warn) throw local.readError;
    return;
  }
  try {
    if (rows.length) {
      const raw = JSON.stringify(rows);
      sessionStorage.setItem(scope, raw);
      mirror.set(scope, { raw, rows: rows.slice() });
    } else {
      sessionStorage.removeItem(scope);
      mirror.set(scope, { raw: null, rows: [] });
    }
    unsynced.delete(scope);
  } catch (cause) {
    unsynced.set(scope, { rows: rows.slice() });
    mirror.delete(scope);
    if (!warn) throw cause;
    warn(cause);
  }
}

export function rememberEndCode(ws: SetWorkspace, owner: DraftOwner, pid: number, code: string, lang: string): string | undefined {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !ws.action.canSubmit || isPidLockedInSupplement(ws, pid)) return;
  return storeCodeDraft(ws, owner, pid, code, lang);
}

function storeCodeDraft(ws: SetWorkspace, owner: DraftOwner, pid: number, code: string, lang: string, warn?: CacheWarning): string {
  const rows = readEndCodeDrafts(ws, owner, warn);
  const prior = rows.find((row) => row.pid === pid);
  const scope = key(ws, owner);
  const draft = prior?.code === code && prior.lang === lang ? prior : { pid, code, lang, autoSaveId: createRequestId() };
  if (draft !== prior || unsynced.has(scope)) writeDrafts(scope, [...rows.filter((row) => row.pid !== pid), draft], warn);
  return draft.autoSaveId;
}

// Keep the trigger-time contents fixed. Only a submission or receipt can retire a queued draft.
const deadlineBatches = new Set<{ scope: string; queued: Map<number, EndCodeDraft> }>();

function removeQueuedCode(scope: string, pid: number, matches: (operationId: string) => boolean) {
  for (const batch of deadlineBatches) {
    if (batch.scope !== scope) continue;
    const row = batch.queued.get(pid);
    if (row && matches(row.autoSaveId)) batch.queued.delete(pid);
  }
}

// A manual retry and the optional deadline save share one request until its record is acknowledged.
export function rememberCodeSubmission(ws: SetWorkspace, owner: DraftOwner, pid: number, code: string, lang: string, warn?: CacheWarning): string {
  const operationId = storeCodeDraft(ws, owner, pid, code, lang, warn);
  removeQueuedCode(key(ws, owner), pid, (queuedId) => queuedId !== operationId);
  return operationId;
}

export function acknowledgeCodeSubmission(ws: SetWorkspace, owner: DraftOwner, pid: number, operationId: string, warn: CacheWarning = (cause) => {
  console.error('Failed to clear submitted code from session storage', { tid: ws.tid, pid, cause });
}) {
  const scope = key(ws, owner);
  removeQueuedCode(scope, pid, (queuedId) => queuedId === operationId);
  const rows = readEndCodeDrafts(ws, owner, warn);
  if (!rows.some((row) => row.pid === pid && row.autoSaveId === operationId)) return;
  writeDrafts(scope, rows.filter((row) => row.pid !== pid), warn);
}

export function endSaveDue(ws: SetWorkspace, now: number): boolean {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !ws.action.canSubmit || ws.phase !== 'answering') return false;
  const end = Date.parse(ws.window.personalEndAt ?? ws.window.endAt);
  return now >= end - 30_000 && now < end;
}

// The manual editor and the paper timer can both be waiting for a receipt.
// Their launch order is local to this tab and independent of response timing.
let submissionSequence = 0;
export function nextCodeSubmissionSequence(): number {
  return ++submissionSequence;
}

type CodeReceiptListener = (scope: string, pid: number, rid: string, sequence: number) => void;
const endCodeListeners = new Set<CodeReceiptListener>();

// The timer belongs to the whole paper. Notify the open editor for each accepted submission,
// even when saving a different problem in the same batch fails.
export function onEndCodeSubmitted(listener: CodeReceiptListener): () => void {
  endCodeListeners.add(listener);
  return () => { endCodeListeners.delete(listener); };
}

export function hasPendingEndCodeDrafts(ws: SetWorkspace, owner: DraftOwner): boolean {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound) return false;
  const visible = new Map(ws.groups.flatMap((group) => group.items.map((item) => [item.pid, item] as const)));
  const rows = readEndCodeDrafts(ws, owner);
  for (const row of rows) {
    const item = visible.get(row.pid);
    if (!item || item.excluded || isPidLockedInSupplement(ws, row.pid)) continue;
    let filled = row.code.trim().length > 0;
    if (filled && (item.kind === 'function' || item.kind === 'program_fill')) {
      try {
        const regions: unknown = JSON.parse(row.code);
        if (!regions || typeof regions !== 'object' || Array.isArray(regions)) return true;
        filled = Object.values(regions).some((value) => typeof value === 'string' && value.trim().length > 0);
      } catch {
        return true;
      }
    }
    if (filled) return true;
  }
  return false;
}

export interface SaveEndCodeDraftsOptions {
  onAccepted?: (row: EndCodeDraft, rid: string) => void;
  expectedControlVersion?: number;
  onControlRejected?: () => void;
}

export async function saveEndCodeDrafts(
  ws: SetWorkspace,
  owner: DraftOwner,
  post: (url: string, body: Record<string, unknown>, message: string) => Promise<unknown>,
  options: SaveEndCodeDraftsOptions = {},
) {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !ws.urls.submitCode) return;
  const visible = new Map(ws.groups.flatMap((group) => group.items.map((item) => [item.pid, item] as const)));
  const failures: Error[] = [];
  const queued = new Map(readEndCodeDrafts(ws, owner).map((row) => [row.pid, row]));
  const batch = { scope: key(ws, owner), queued };
  deadlineBatches.add(batch);
  try {
    for (const row of queued.values()) {
      try {
        const item = visible.get(row.pid);
        if (!item) throw new Error('代码草稿不属于当前试卷，请刷新核对。');
        if (item.excluded || isPidLockedInSupplement(ws, row.pid)) continue;
        let filled = row.code.trim().length > 0;
        if (filled && (item.kind === 'function' || item.kind === 'program_fill')) {
          const regions: unknown = JSON.parse(row.code);
          if (!regions || typeof regions !== 'object' || Array.isArray(regions) || Object.values(regions).some((value) => typeof value !== 'string')) { throw new Error('代码作答区格式无效。'); }
          filled = Object.values(regions).some((value: string) => value.trim().length > 0);
        }
        if (!filled) {
          acknowledgeCodeSubmission(ws, owner, row.pid, row.autoSaveId);
          continue;
        }
        const sequence = nextCodeSubmissionSequence();
        const body: Record<string, unknown> = {
          code: row.code,
          lang: row.lang,
          autoSaveId: row.autoSaveId,
          roundId: ws.officialRound.id,
          ...(options.expectedControlVersion === undefined ? {} : { expectedControlVersion: options.expectedControlVersion }),
        };
        const result = await post(
          ws.urls.submitCode.replace('__PID__', encodeURIComponent(String(row.pid))),
          body,
          '结束前保存代码失败。',
        );
        if (!result || typeof result !== 'object' || !('rid' in result) || typeof result.rid !== 'string' || !result.rid.trim()) throw new Error('保存代码响应缺少提交记录。');
        acknowledgeCodeSubmission(ws, owner, row.pid, row.autoSaveId);
        options.onAccepted?.(row, result.rid);
        for (const listener of endCodeListeners) listener(codeDraftScope(ws, owner), row.pid, result.rid, sequence);
      } catch (cause) {
        options.onControlRejected?.();
        failures.push(cause instanceof Error ? cause : new Error(String(cause || '结束前保存代码失败。'), { cause }));
      }
    }
  } finally {
    deadlineBatches.delete(batch);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const joined = failures.map((error) => error.message || '结束前保存代码失败。').join('；');
    throw new Error(joined, { cause: failures });
  }
}
