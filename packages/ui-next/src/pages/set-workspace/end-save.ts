import { createRequestId } from '@/lib/request-id';
import { isContestPostPractice, type SetWorkspace } from './model';

interface DraftOwner {
  domain: { id: string };
  user: { id: number };
}

export function codeDraftScope(ws: SetWorkspace, owner: DraftOwner): string {
  return JSON.stringify([owner.domain.id, owner.user.id, ws.tid, ws.officialRound?.id ?? null, isContestPostPractice(ws)]);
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

// Keep failed writes visible to manual retries and the deadline timer in this tab.
const unsynced = new Map<string, { rows: EndCodeDraft[]; readError?: unknown }>();
type CacheWarning = (cause: unknown) => void;

function storedDrafts(scope: string): EndCodeDraft[] {
  const raw = sessionStorage.getItem(scope);
  if (raw === null) return [];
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

export function readEndCodeDrafts(ws: SetWorkspace, owner: DraftOwner, warn?: CacheWarning): EndCodeDraft[] {
  const scope = key(ws, owner);
  const local = unsynced.get(scope);
  if (local) {
    if ('readError' in local) warn?.(local.readError);
    return local.rows;
  }
  try {
    return storedDrafts(scope);
  } catch (cause) {
    if (!warn) throw cause;
    warn(cause);
    // Leave unreadable drafts untouched. Keep new operations in this tab until reload.
    const rows: EndCodeDraft[] = [];
    unsynced.set(scope, { rows, readError: cause });
    return rows;
  }
}

function writeDrafts(scope: string, rows: EndCodeDraft[], warn?: CacheWarning) {
  const local = unsynced.get(scope);
  if (local && 'readError' in local) {
    local.rows = rows;
    if (!warn) throw local.readError;
    return;
  }
  try {
    if (rows.length) sessionStorage.setItem(scope, JSON.stringify(rows));
    else sessionStorage.removeItem(scope);
    unsynced.delete(scope);
  } catch (cause) {
    unsynced.set(scope, { rows });
    if (!warn) throw cause;
    warn(cause);
  }
}

export function rememberEndCode(ws: SetWorkspace, owner: DraftOwner, pid: number, code: string, lang: string): string | undefined {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !ws.action.canSubmit) return;
  return rememberCodeSubmission(ws, owner, pid, code, lang);
}

// A manual retry and the optional deadline save share one request until its record is acknowledged.
export function rememberCodeSubmission(ws: SetWorkspace, owner: DraftOwner, pid: number, code: string, lang: string, warn?: CacheWarning): string {
  const rows = readEndCodeDrafts(ws, owner, warn);
  const prior = rows.find((row) => row.pid === pid);
  const scope = key(ws, owner);
  const draft = prior?.code === code && prior.lang === lang ? prior : { pid, code, lang, autoSaveId: createRequestId() };
  if (draft !== prior || unsynced.has(scope)) writeDrafts(scope, [...rows.filter((row) => row.pid !== pid), draft], warn);
  return draft.autoSaveId;
}

export function acknowledgeCodeSubmission(ws: SetWorkspace, owner: DraftOwner, pid: number, operationId: string, warn: CacheWarning = (cause) => {
  console.error('Failed to clear submitted code from session storage', { tid: ws.tid, pid, cause });
}) {
  const rows = readEndCodeDrafts(ws, owner, warn);
  if (!rows.some((row) => row.pid === pid && row.autoSaveId === operationId)) return;
  writeDrafts(key(ws, owner), rows.filter((row) => row.pid !== pid), warn);
}

export function endSaveDue(ws: SetWorkspace, now: number): boolean {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !ws.action.canSubmit || ws.phase !== 'answering') return false;
  const end = Date.parse(ws.window.personalEndAt ?? ws.window.endAt);
  return now >= end - 30_000 && now < end;
}

export async function saveEndCodeDrafts(ws: SetWorkspace, owner: DraftOwner, post: (url: string, body: Record<string, unknown>, message: string) => Promise<unknown>) {
  if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !ws.urls.submitCode) return;
  const visible = new Map(ws.groups.flatMap((group) => group.items.map((item) => [item.pid, item] as const)));
  for (const row of readEndCodeDrafts(ws, owner)) {
    const item = visible.get(row.pid);
    if (!item) throw new Error('代码草稿不属于当前试卷，请刷新核对。');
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
    const result = await post(
      ws.urls.submitCode.replace('__PID__', encodeURIComponent(String(row.pid))),
      { code: row.code, lang: row.lang, autoSaveId: row.autoSaveId, roundId: ws.officialRound.id },
      '结束前保存代码失败。',
    );
    if (!result || typeof result !== 'object' || !('rid' in result) || typeof result.rid !== 'string' || !result.rid.trim()) throw new Error('保存代码响应缺少提交记录。');
    acknowledgeCodeSubmission(ws, owner, row.pid, row.autoSaveId);
  }
}
