import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { isRecord, parseVigilFinishResult, type VigilFinishResult } from '@hydrooj/common';
import { domainPath } from './domain-path';

export interface ClientRound { id: string; mode: 'regular' | 'supplement' }
export interface FinishContext {
  edit?: string;
  round?: ClientRound | null;
  blocked?: boolean;
  onContinue?: (next: 'overview' | 'supplement') => void;
}
interface Owner { sessionTag: string; bindingEpoch: number; tid: string; page: number }
interface Ticket { operationId: string; revision: string; editRev: string }
interface Preview extends Ticket { action: 'handIn' | 'member' | 'leave' | 'end'; mode?: string }
export type FinishDisplay =
  | { state: 'loading' }
  | { state: 'exit' }
  | { state: 'pending'; message: string }
  | { state: 'failed'; message: string }
  | { state: 'confirming'; preview: Preview };

const changed = '当前试卷或作答状态已变化，请重新确认。';
const checking = '正在核实交卷结果，请勿关闭客户端。';
const offline = '请联网后重新确认。';
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

class FinishRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function isTerminalClientError(error: unknown): error is FinishRequestError {
  return error instanceof FinishRequestError
    && error.status >= 400
    && error.status < 500
    && error.status !== 408
    && error.status !== 429;
}

function parseTicket(raw: unknown): Ticket {
  if (!isRecord(raw) || typeof raw.operationId !== 'string' || !identifier.test(raw.operationId)
    || typeof raw.editRev !== 'string' || !identifier.test(raw.editRev)
    || typeof raw.revision !== 'string' || !/^[a-f0-9]{64}$/.test(raw.revision)) {
    throw new Error('交卷状态无效，请重新进入考试。');
  }
  return { operationId: raw.operationId, revision: raw.revision, editRev: raw.editRev };
}

function parsePreview(raw: unknown, tid: string, editRev: string, round?: ClientRound | null): Preview {
  if (!isRecord(raw) || !isRecord(raw.preview) || raw.preview.tid !== tid) throw new Error(changed);
  const { action, roundId, mode } = raw.preview;
  const ticket = parseTicket({ ...raw.preview, editRev });
  if (action === 'leave' || action === 'member' || action === 'end') return { ...ticket, action };
  if (action !== 'handIn' || !round || roundId !== round.id || mode !== round.mode) throw new Error(changed);
  return { ...ticket, action, mode: round.mode };
}

function resultOf(raw: unknown, ticket: Ticket): VigilFinishResult {
  if (!isRecord(raw)) throw new TypeError('finish_invalid_result');
  const result = parseVigilFinishResult(raw.result);
  if (result.operationId !== ticket.operationId) throw new TypeError('finish_wrong_operation');
  return result;
}

type Terminal = 'cancelled' | 'rejected' | 'accepted';

export class FinishClient {
  private display: FinishDisplay | null = null;
  private sequence = 0;
  private editVersion = 0;
  private context: FinishContext = {};
  private requestId?: string;
  private pulse = 0;
  private heartbeat?: number;
  private retry?: number;
  private controller?: AbortController;
  private disposed = false;
  private terminal?: { state: Terminal; operationId?: string };
  private ticket?: Ticket;
  // A reload recovers the query only. A transient outage on this page preserves the original intent.
  private retryable?: Ticket;
  private readonly key: string;

  constructor(private owner: Owner, private render: (view: FinishDisplay | null) => void) {
    this.key = `vigil.finish.${owner.sessionTag}.${owner.bindingEpoch}.${owner.tid}`;
  }

  update(context: FinishContext) {
    const prev = this.context;
    if (prev.edit !== context.edit || prev.blocked !== context.blocked || prev.round?.id !== context.round?.id
        || prev.round?.mode !== context.round?.mode) this.editVersion++;
    this.context = context;
  }

  edited = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return;
    this.editVersion++;
  };

  private version() {
    return `page.${this.owner.page}.${this.editVersion}`;
  }

  private show(view: FinishDisplay | null) {
    if (this.disposed) return;
    this.display = view;
    this.render(view);
    this.publish();
  }

  private publish = () => {
    if (!this.requestId || this.disposed) return;
    const state = this.terminal ?? { state: this.display?.state === 'pending' ? 'pending' : 'confirming', pulse: ++this.pulse };
    document.documentElement.dataset.vigilFinish = JSON.stringify({ requestId: this.requestId, ...state });
    if (this.terminal) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    } else if (this.heartbeat === undefined) this.heartbeat = window.setInterval(this.publish, 1000);
  };

  private async post(body: Record<string, unknown>) {
    const { sessionTag, bindingEpoch } = this.owner;
    const controller = new AbortController();
    this.controller = controller;
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetchHydroResponse(domainPath('/api/exam-mode/finish'), {
        method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionTag, bindingEpoch, ...body }),
      }, '无法核对当前作答状态，请刷新页面。');
      if (!res.ok) throw new FinishRequestError(await readHydroResponseError(res, '无法核对当前作答状态，请刷新页面。'), res.status);
      return await res.json();
    } finally {
      clearTimeout(timeout);
      if (this.controller === controller) this.controller = undefined;
    }
  }

  private failed(message: string) {
    this.terminal = { state: 'rejected' };
    this.show({ state: 'failed', message });
  }

  open = (event: Event) => {
    if (event instanceof CustomEvent && event.detail !== undefined && event.detail !== null) {
      const detail: unknown = event.detail;
      if (!isRecord(detail) || typeof detail.requestId !== 'string'
          || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(detail.requestId)) return;
      this.requestId = detail.requestId;
    }
    event.preventDefault();
    if (this.display) {
      this.publish();
      return;
    }
    this.terminal = undefined;
    const sequence = ++this.sequence;
    if (!navigator.onLine) return this.failed(offline);
    if (this.context.blocked) return this.failed('当前无法交卷，请等待作答状态恢复。');
    const editRev = this.version();
    this.show({ state: 'loading' });
    void this.post({ phase: 'preview', editRev }).then((raw) => {
      if (this.disposed || sequence !== this.sequence) return;
      if (editRev !== this.version()) throw new Error(changed);
      this.show({ state: 'confirming', preview: parsePreview(raw, this.owner.tid, editRev, this.context.round) });
    }).catch((error: unknown) => {
      if (sequence === this.sequence && !this.disposed) this.failed(error instanceof Error ? error.message : '无法核对当前试卷。');
    });
  };

  cancel = () => {
    if (this.display?.state === 'pending' || this.display?.state === 'exit') return;
    this.sequence++;
    this.controller?.abort();
    this.terminal = { state: 'cancelled' };
    this.show(null);
    this.requestId = undefined;
  };

  confirm = () => {
    if (this.display?.state !== 'confirming') return;
    const { preview } = this.display;
    if (this.version() !== preview.editRev || this.context.blocked) return this.failed(changed);
    if (!navigator.onLine) return this.failed(offline);
    const ticket = parseTicket(preview);
    try {
      sessionStorage.setItem(this.key, JSON.stringify(ticket));
    } catch {
      return this.failed('浏览器无法保存交卷操作号，请联系监考老师。');
    }
    this.ticket = ticket;
    this.show({ state: 'pending', message: checking });
    this.retryable = ticket;
    void this.advance(ticket, 'confirm', true);
  };

  restore() {
    let ticket: Ticket;
    try {
      const saved = sessionStorage.getItem(this.key);
      if (!saved) return;
      const raw: unknown = JSON.parse(saved);
      ticket = parseTicket(raw);
    } catch {
      this.failed('无法读取交卷操作号，请联系监考老师。');
      return;
    }
    this.ticket = ticket;
    this.show({ state: 'pending', message: checking });
    void this.advance(ticket, 'status', false);
  }

  check = () => {
    if (this.disposed || this.controller || !this.ticket) return;
    clearTimeout(this.retry);
    void this.advance(this.ticket, 'status', this.retryable === this.ticket);
  };

  private poll(message: string) {
    this.show({ state: 'pending', message });
    clearTimeout(this.retry);
    this.retry = window.setTimeout(this.check, 2500);
  }

  private async advance(ticket: Ticket, phase: 'confirm' | 'fence' | 'status', canRetry: boolean): Promise<void> {
    if (this.disposed || this.ticket !== ticket) return;
    const { operationId, revision, editRev } = ticket;
    let result: VigilFinishResult;
    try {
      const request = phase === 'status' ? { phase, operationId, revision }
        : { phase, ...ticket, ...(phase === 'confirm' && { attempt: canRetry ? 0 : 1 }) };
      result = resultOf(await this.post(request), ticket);
    } catch (error) {
      if (this.disposed) return;
      if (isTerminalClientError(error)) {
        this.retryable = undefined;
        this.ticket = undefined;
        clearTimeout(this.retry);
        this.retry = undefined;
        sessionStorage.removeItem(this.key);
        this.failed(error.message);
        return;
      }
      if (phase === 'confirm') return this.advance(ticket, 'status', canRetry);
      this.poll('暂时无法确认交卷结果，正在自动重查。');
      return;
    }
    if (this.disposed) return;
    if (result.state === 'pending') {
      this.retryable = undefined;
      return this.poll(checking);
    }
    if (result.state === 'unknown') {
      if (phase === 'confirm') return this.advance(ticket, 'status', canRetry);
      if (phase === 'status') return this.advance(ticket, 'fence', canRetry);
      return this.poll(checking);
    }
    this.retryable = undefined;
    if (result.state === 'notDelivered' && canRetry && this.version() === editRev && !this.context.blocked && navigator.onLine) {
      return this.advance(ticket, 'confirm', false);
    }
    this.ticket = undefined;
    sessionStorage.removeItem(this.key);
    if (result.state !== 'accepted') return this.failed('交卷未受理，请核对当前作答后重新确认。');
    this.terminal = { state: 'accepted', operationId };
    this.show({ state: 'exit' });
    if (result.next === 'overview' || result.next === 'supplement') this.context.onContinue?.(result.next);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    this.controller?.abort();
  }
}
