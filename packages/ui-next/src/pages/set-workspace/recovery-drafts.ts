import { fetchHydroResponse } from '@/lib/error-presenter';
import { isRecord } from '@hydrooj/common';
import { createContext, useContext } from 'react';
import { createRequestId } from '@/lib/request-id';

export type RecoveryValue = { kind: 'answer'; body: Record<string, string | string[]> }
  | { kind: 'program'; language: string; body: string };

export interface RecoveryIdentity {
  url: string;
  tag: string;
  bindingEpoch: number;
  roundId: string;
  mode: 'regular' | 'supplement';
}

interface Target {
  sessionId: string;
  bindingEpoch: number;
  roundId: string;
  mode: 'regular' | 'supplement';
  paperRev: string;
  controlVersion: number;
}

interface State {
  pid: number;
  revision: number;
  updatedAt: string | null;
  status: 'empty' | 'discarded' | 'saved' | 'draft_conflict';
}

export interface RecoveryMeta extends State {
  problemRev: string;
  answerRev: string;
  baseAnswerRev?: string;
  lastOperationId?: string;
  value?: RecoveryValue;
}

export type RecoveryChange = {
  pid: number;
  operationId: string;
  expectedRev: number;
  problemRev: string;
  baseAnswerRev: string;
} & ({ action: 'discard' } | ({ action: 'put' } & RecoveryValue));

export type RecoveryWrite = Target & { items: RecoveryChange[] };
interface RecoveryApi {
  read: (pid?: number) => Promise<unknown>;
  write: (request: RecoveryWrite, keepalive?: boolean) => Promise<unknown>;
}

interface Edit {
  at: number;
  value: RecoveryValue | null;
  operationId: string;
}

export interface RecoveryEditor {
  current: () => RecoveryValue;
  restore: (draft: RecoveryValue) => void;
}

export interface RecoveryStatus {
  phase: 'ready' | 'checking' | 'pending' | 'sending' | 'synced' | 'paused' | 'offline' | 'failed';
  pending: number;
  available: RecoveryMeta[];
  syncedAt: string | null;
}

const maxBytes = 1024 * 1024;
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

function invalid(): never {
  throw new Error('暂存信息已变化，请重新核对');
}

function text(value: unknown): string {
  return typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value) ? value : invalid();
}

function count(value: unknown, min = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : invalid();
}

function changes(raw: unknown): unknown[] {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return invalid();
  return raw.items;
}

function state(row: unknown): State {
  if (!isRecord(row)) return invalid();
  const { status, updatedAt } = row;
  if (status !== 'empty' && status !== 'discarded' && status !== 'saved' && status !== 'draft_conflict') return invalid();
  if (updatedAt !== null && (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)))) return invalid();
  return { pid: count(row.pid, 1), revision: count(row.revision), status, updatedAt };
}

function draft(row: Record<string, unknown>): RecoveryValue {
  if (row.kind === 'program') {
    if (typeof row.language !== 'string' || !/^[\w+.#-]{1,64}$/.test(row.language) || typeof row.body !== 'string') return invalid();
    return { kind: row.kind, language: row.language, body: row.body };
  }
  if (row.kind !== 'answer' || !isRecord(row.body)) return invalid();
  const entries = Object.entries(row.body).map(([key, part]) => {
    if (typeof part !== 'string' && (!Array.isArray(part) || !part.every((v: unknown) => typeof v === 'string'))) return invalid();
    return [key, part] as const;
  });
  return { kind: 'answer', body: Object.fromEntries(entries) };
}

function parseRead(raw: unknown, identity: RecoveryIdentity, controlVersion?: number) {
  if (!isRecord(raw) || raw.bindingEpoch !== identity.bindingEpoch || raw.roundId !== identity.roundId || raw.mode !== identity.mode
    || (controlVersion !== undefined && raw.controlVersion !== controlVersion)) return invalid();
  const target: Target = {
    sessionId: text(raw.sessionId), roundId: identity.roundId, mode: identity.mode,
    controlVersion: count(raw.controlVersion), bindingEpoch: identity.bindingEpoch, paperRev: text(raw.paperRev),
  };
  const rows = new Map<number, RecoveryMeta>();
  for (const row of changes(raw)) {
    if (!isRecord(row)) return invalid();
    const receipt = state(row);
    if (rows.has(receipt.pid) || (receipt.status === 'empty') !== (receipt.revision === 0)) return invalid();
    rows.set(receipt.pid, {
      ...receipt, problemRev: text(row.problemRev), answerRev: text(row.answerRev),
      baseAnswerRev: row.baseAnswerRev === undefined ? undefined : text(row.baseAnswerRev),
      lastOperationId: row.lastOperationId === undefined ? undefined : text(row.lastOperationId),
      ...(row.body !== undefined && { value: draft(row) }),
    });
  }
  return { target, rows };
}

function api(identity: RecoveryIdentity): RecoveryApi {
  const request = async (url: string, body?: RecoveryWrite, keepalive = false): Promise<unknown> => {
    const controller = new AbortController();
    const deadline = window.setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetchHydroResponse(url, {
        method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', credentials: 'same-origin',
        keepalive, signal: controller.signal, body: body && JSON.stringify(body),
        headers: {
          Accept: 'application/json', 'X-Vigil-Page': `${identity.tag}.${identity.bindingEpoch}`,
          ...(body && { 'Content-Type': 'application/json' }),
        },
      }, '暂时无法连接草稿服务。');
      if (!response.ok) throw new Error(`recovery_http_${response.status}`);
      return await response.json();
    } finally {
      window.clearTimeout(deadline);
    }
  };
  return {
    read: (pid) => request(pid ? `${identity.url}?pid=${pid}` : identity.url),
    write: (body, keepalive) => request(identity.url, body, keepalive),
  };
}

function sameValue(left: RecoveryValue | null, right: RecoveryValue): boolean {
  if (left?.kind === 'program' && right.kind === 'program') return left.body === right.body && left.language === right.language;
  if (left?.kind !== 'answer' || right.kind !== 'answer') return false;
  return Object.keys(left.body).length === Object.keys(right.body).length
    && Object.keys(left.body).every((key) => JSON.stringify(left.body[key]) === JSON.stringify(right.body[key]));
}

function hasCopy(row: RecoveryMeta) {
  return row.status === 'saved' || row.status === 'draft_conflict';
}

function sameBasis(previous: RecoveryMeta, row: RecoveryMeta) {
  return previous.revision === row.revision && previous.problemRev === row.problemRev && previous.answerRev === row.answerRev;
}

export const RecoveryContext = createContext<RecoverySync | null>(null);
export function useRecovery() {
  return useContext(RecoveryContext);
}

export function edited(sync: RecoverySync | null, pid: number, value: RecoveryValue) {
  document.dispatchEvent(new Event('vigil:edit'));
  sync?.edit(pid, value);
}

export interface RecoveryReview {
  row: RecoveryMeta;
  local?: RecoveryValue;
  epoch: number;
}

/** One writer per sitting. A reply acknowledges only the edit named in that request. */
export class RecoverySync {
  private readonly listeners = new Set<() => void>();
  private readonly editors = new Map<number, RecoveryEditor>();
  private readonly edits = new Map<number, Edit>();
  private readonly sent = new Map<number, RecoveryChange>();
  private readonly own = new Map<number, { revision: number; value: RecoveryValue }>();
  private readonly officialWrites = new Map<number, { rev?: string; value: RecoveryValue; matchesEdit: boolean }>();
  private readonly discards = new Set<number>();
  // An unacknowledged put may still race the discard CAS, even after a successful index read.
  private readonly abandoned = new Map<number, RecoveryChange>();
  private readonly conflicts = new Set<number>();
  private rows = new Map<number, RecoveryMeta>();
  private target?: Target;
  private control?: number;
  private paperKey?: string;
  private epoch = 0;
  private enabled = false;
  private online = true;
  private refresh = true;
  private failed = false;
  private syncedAt: string | null = null;
  private lastAt = 0;
  private timer?: number;
  private flight?: Promise<void>;

  constructor(private readonly identity: RecoveryIdentity, private readonly transport = api(identity)) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  register(pid: number, editor: RecoveryEditor) {
    this.editors.set(pid, editor);
    this.emit();
    return () => {
      if (this.editors.get(pid) === editor) this.editors.delete(pid);
    };
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }

  private get active() {
    return this.enabled && this.online && !this.failed;
  }

  snapshot(): RecoveryStatus {
    const pending = this.edits.size;
    const available = Array.from(this.conflicts, (pid) => this.rows.get(pid)).filter((row): row is RecoveryMeta => !!row);
    let phase: RecoveryStatus['phase'] = this.syncedAt ? 'synced' : 'ready';
    if (!this.online) phase = 'offline';
    else if (!this.enabled) phase = 'paused';
    else if (this.failed) phase = 'failed';
    else if (this.refresh) phase = 'checking';
    else if (this.flight) phase = 'sending';
    else if (pending) phase = 'pending';
    return { pending, phase, syncedAt: this.syncedAt, available };
  }

  configure(writable: boolean, controlVersion?: number, paperKey?: string) {
    if (writable === this.enabled && controlVersion === this.control && paperKey === this.paperKey) return this.flight;
    this.enabled = writable;
    this.control = controlVersion;
    this.paperKey = paperKey;
    return this.retry();
  }

  setOnline(online: boolean) {
    this.online = online;
    return this.retry();
  }

  dispose() {
    this.enabled = false;
    this.epoch++;
    window.clearTimeout(this.timer);
  }

  retry() {
    this.epoch++;
    this.failed = false;
    this.refresh = true;
    this.emit();
    return this.schedule();
  }

  edit(pid: number, value: RecoveryValue) {
    this.discards.delete(pid);
    this.abandoned.delete(pid);
    const before = this.edits.get(pid);
    const at = performance.now();
    this.lastAt = at;
    this.edits.delete(pid);
    this.edits.set(pid, { value, at: before?.at ?? at, operationId: createRequestId() });
    if (!before) this.emit();
    this.schedule();
  }

  official(pid: number, value: RecoveryValue, rev?: string) {
    const local = this.edits.get(pid);
    const matchesEdit = !!local && sameValue(local.value, value);
    if (matchesEdit) this.edits.delete(pid);
    this.officialWrites.set(pid, { value, rev, matchesEdit });
    return this.retry();
  }

  discard(pids: number[]) {
    for (const pid of pids) {
      // Cancel unsent content synchronously, including the pagehide flush.
      if (this.edits.get(pid)?.value !== null) this.edits.delete(pid);
      const sent = this.sent.get(pid);
      if (sent?.action === 'put') this.abandoned.set(pid, sent);
      if (this.own.has(pid) || this.abandoned.has(pid)) this.discards.add(pid);
    }
    if (this.discards.size) this.retry();
    else {
      this.emit();
      this.schedule();
    }
  }

  private hasRemovals() {
    for (const [pid, edit] of this.edits) if (!edit.value && !this.conflicts.has(pid)) return true;
    return false;
  }

  needsSettlement() {
    if (this.discards.size || this.hasRemovals()) return true;
    for (const pid of this.officialWrites.keys()) if (this.own.has(pid) || this.sent.has(pid)) return true;
    return false;
  }

  async beforeNavigation() {
    if (this.failed && this.needsSettlement()) this.retry();
    while (this.active && this.needsSettlement()) {
      const pending = this.flight ?? this.schedule();
      if (!pending) break;
      await pending;
    }
    if (this.needsSettlement()) throw new Error('暂存清理尚未确认，请在恢复连接和作答权限后重试。');
  }

  private schedule() {
    window.clearTimeout(this.timer);
    if (!this.active || this.flight) return this.flight;
    if (this.refresh || this.hasRemovals()) return this.run();
    let due = Infinity;
    for (const [pid, edit] of this.edits) {
      if (!this.conflicts.has(pid)) due = Math.min(due, edit.at + 15000, this.lastAt + 3000);
    }
    if (Number.isFinite(due)) this.timer = window.setTimeout(() => this.run(), Math.max(0, due - performance.now()));
    return undefined;
  }

  flush = () => {
    if (this.active && !this.flight && !this.refresh && this.edits.size) return this.run(true);
    return undefined;
  };

  private run(keepalive = false) {
    window.clearTimeout(this.timer);
    const epoch = this.epoch;
    const task = this.refresh ? this.readIndex(epoch) : this.upload(keepalive);
    this.flight = task.catch((error: unknown) => {
      if (this.epoch === epoch) this.failed = true;
      const reason = error instanceof Error && /^recovery_http_\d+$/.test(error.message) ? error.message : 'invalid_or_unreachable';
      console.warn('vigil recovery', this.refresh ? 'index' : 'upload', reason);
    }).finally(() => {
      this.flight = undefined;
      this.emit();
      this.schedule();
    });
    this.emit();
    return this.flight;
  }

  private acknowledge(change: RecoveryChange, receipt: State) {
    const { pid } = change;
    if (receipt.revision !== change.expectedRev + 1 || !receipt.updatedAt) return invalid();
    if (this.edits.get(pid)?.operationId === change.operationId) this.edits.delete(pid);
    this.abandoned.delete(pid);
    if (change.action === 'discard') this.own.delete(pid);
    else this.own.set(pid, { revision: receipt.revision, value: change });
    this.syncedAt = receipt.updatedAt;
    this.sent.delete(pid);
  }

  private async readIndex(epoch: number) {
    const { target, rows } = parseRead(await this.transport.read(), this.identity, this.control);
    if (this.epoch !== epoch) return;
    if (this.target && this.target.sessionId !== target.sessionId) return invalid();
    for (const pid of this.edits.keys()) if (!rows.has(pid)) return invalid();
    for (const [pid, row] of rows) {
      const previous = this.rows.get(pid);
      const sent = this.sent.get(pid);
      const abandoned = this.abandoned.get(pid);
      const accepted = sent && row.lastOperationId === sent.operationId ? sent
        : abandoned && row.lastOperationId === abandoned.operationId ? abandoned : undefined;
      if (accepted) this.acknowledge(accepted, row);
      const mayArrive = (change?: RecoveryChange) => change?.action === 'put'
        && row.revision === change.expectedRev && row.problemRev === change.problemRev
        && row.answerRev === change.baseAnswerRev && target.paperRev === this.target?.paperRev;
      if (!mayArrive(sent)) this.sent.delete(pid);
      const fence = mayArrive(abandoned);
      if (!fence) this.abandoned.delete(pid);
      const own = this.own.get(pid);
      const official = this.officialWrites.get(pid);
      const confirmed = official && (official.rev ? official.rev === row.answerRev : previous && previous.answerRev !== row.answerRev);
      const known = own && own.revision === row.revision;
      const changedAnswer = previous && previous.answerRev !== row.answerRev && !confirmed;
      const changedSurface = previous && previous.problemRev !== row.problemRev;
      const changedDraft = previous && previous.revision !== row.revision && !accepted;
      const discard = this.discards.delete(pid) || (abandoned && accepted?.action === 'put');
      if (this.edits.get(pid)?.value === null && (changedDraft || changedSurface || changedAnswer)) {
        this.edits.delete(pid);
      }
      if ((hasCopy(row) && !known) || (this.edits.has(pid) && (changedDraft || changedSurface || changedAnswer))) {
        this.conflicts.add(pid);
      } else if (discard && (known || fence) && !changedSurface && !changedAnswer && !this.conflicts.has(pid)) {
        this.edits.set(pid, { at: performance.now(), operationId: createRequestId(), value: null });
      } else if (confirmed && known && official && !changedSurface && !this.conflicts.has(pid)) {
        if (!this.edits.has(pid) && (official.matchesEdit || sameValue(own.value, official.value))) {
          this.edits.set(pid, { at: performance.now() - 15000, operationId: createRequestId(), value: null });
        } else if (!this.edits.has(pid)) this.conflicts.add(pid);
      } else if (row.status === 'draft_conflict' && (!previous || !sameBasis(previous, row) || this.target?.paperRev !== target.paperRev)) {
        this.conflicts.add(pid);
      } else if (!hasCopy(row) && !this.edits.has(pid)) this.conflicts.delete(pid);
      if (!known) this.own.delete(pid);
    }
    this.officialWrites.clear();
    this.rows = rows;
    this.target = target;
    this.refresh = false;
  }

  private async upload(keepalive: boolean) {
    if (!this.target) return invalid();
    const request: RecoveryWrite = { ...this.target, items: [] };
    const removing = this.hasRemovals();
    const limit = keepalive || removing ? 60 * 1024 : maxBytes;
    let size = byteLength(request);
    for (const [pid, edit] of this.edits) {
      if (this.conflicts.has(pid) || (removing && edit.value)) continue;
      const row = this.rows.get(pid);
      if (!row) return invalid();
      const change: RecoveryChange = {
        ...(edit.value ? { ...edit.value, action: 'put' } : { action: 'discard' }),
        pid, operationId: edit.operationId, expectedRev: row.revision, problemRev: row.problemRev, baseAnswerRev: row.answerRev,
      };
      const bytes = byteLength(change);
      if (bytes + size > limit) {
        if (!request.items.length && !keepalive) return invalid();
        break;
      }
      size += bytes + 1;
      request.items.push(change);
      if (request.items.length === 32) break;
    }
    if (!request.items.length) return;
    for (const change of request.items) this.sent.set(change.pid, change);
    const results = changes(await this.transport.write(request, keepalive || removing)).map(state);
    if (results.length !== request.items.length) return invalid();
    results.forEach((receipt, index) => {
      const change = request.items[index];
      const { pid } = change;
      const row = this.rows.get(pid);
      if (!row || receipt.pid !== pid) return invalid();
      if (receipt.status === 'draft_conflict') {
        // A formal save can reach OJ first. Reconcile its exact revision before blocking a newer edit.
        if (change.action === 'discard' && this.edits.get(pid)?.operationId === change.operationId) this.edits.delete(pid);
        if (change.action === 'discard' && this.abandoned.has(pid)) this.discards.add(pid);
        if (!this.officialWrites.has(pid) && !this.discards.has(pid)) this.conflicts.add(pid);
        this.refresh = true;
        return;
      }
      if (receipt.status !== (change.action === 'put' ? 'saved' : 'discarded')) return invalid();
      this.acknowledge(change, receipt);
      this.rows.set(pid, {
        ...row, ...receipt, baseAnswerRev: change.baseAnswerRev, lastOperationId: change.operationId,
      });
    });
  }

  async inspect(pid: number): Promise<RecoveryReview> {
    if (!this.active || this.refresh || !this.conflicts.has(pid)) return invalid();
    const epoch = this.epoch;
    const { target, rows } = parseRead(await this.transport.read(pid), this.identity, this.control);
    const previous = this.rows.get(pid);
    const row = rows.get(pid);
    if (!this.active || epoch !== this.epoch || rows.size !== 1 || !previous || !row || !sameBasis(previous, row)
      || target.paperRev !== this.target?.paperRev || target.sessionId !== this.target.sessionId
      || target.controlVersion !== this.target.controlVersion || (row.status === 'saved' && !row.value)) {
      if (this.epoch === epoch) this.retry();
      return invalid();
    }
    return { row, local: this.editors.get(pid)?.current(), epoch };
  }

  decide(review: RecoveryReview, action: 'keep' | 'restore') {
    const { row, epoch, local } = review;
    const { pid } = row;
    const current = this.rows.get(pid);
    const editor = this.editors.get(pid);
    if (!this.active || this.refresh || epoch !== this.epoch || !current || !sameBasis(current, row)
      || !this.conflicts.has(pid) || !editor || !local || !sameValue(local, editor.current())) return invalid();
    if (action === 'restore') {
      if (!row.value) return invalid();
      editor.restore(row.value);
      document.dispatchEvent(new Event('vigil:edit'));
      this.own.set(pid, { revision: row.revision, value: row.value });
      this.edits.delete(pid);
      if (row.status === 'draft_conflict') this.edit(pid, row.value);
    } else if (!this.edits.has(pid) && hasCopy(row)) {
      this.edits.set(pid, { at: performance.now() - 15000, operationId: createRequestId(), value: null });
    }
    this.conflicts.delete(pid);
    this.emit();
    this.schedule();
  }
}
