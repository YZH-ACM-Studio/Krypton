import {
  isRecord, parseVigilWallRequest, parseVigilWallView, VIGIL_WALL_LIMIT,
  type VigilWallChange, type VigilWallPick, type VigilWallView,
} from '@hydrooj/common';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { createRequestId } from '@/lib/request-id';
import type { VigilStudentCard } from '@/lib/vigil-api';

export type WallRequest = VigilWallChange & { pageId: string };
type Send = (request: WallRequest) => Promise<VigilWallView>;

export function trackKey(pick: VigilWallPick) {
  return [pick.machineId, pick.expectedSessionId, pick.bindingEpoch, pick.kind].join('/');
}

export function canWatch(student: VigilStudentCard): student is VigilStudentCard & { bindingEpoch: number } {
  return student.status !== 'ended' && Boolean(student.examSessionId) && typeof student.bindingEpoch === 'number'
    && Number.isSafeInteger(student.bindingEpoch) && student.bindingEpoch > 0;
}

export function batchPicks(students: VigilStudentCard[], mode: VigilWallPick['kind'] | 'both'): VigilWallPick[] {
  const picks: VigilWallPick[] = [];
  for (const student of students) {
    if (!canWatch(student)) continue;
    const ref = { machineId: student.machineId, expectedSessionId: student.examSessionId, bindingEpoch: student.bindingEpoch };
    if (mode !== 'camera') picks.push({ ...ref, kind: 'screen' });
    if (mode !== 'screen') picks.push({ ...ref, kind: 'camera' });
    if (picks.length === VIGIL_WALL_LIMIT) break;
  }
  return picks;
}

export class WallConflict extends Error {
  constructor(readonly reason: string, remaining?: number) {
    const messages: Record<string, string> = {
      target_changed: '学生换机或会话已变化，请刷新名单后重新选择',
      stale_wall: '观看已过期，请重新预览',
      wall_limit: remaining === undefined ? '本场观看名额不足' : `本场还可增加 ${remaining} 路，请减少所选画面`,
      wall_unavailable: '本场没有开启直播',
      forbidden: '已失去本场监看权限',
      wall_page_limit: '本场监看页面过多，请先关闭不用的页面',
    };
    super(messages[reason] ?? '监考服务未确认本次选择，请重新核对');
  }
}

export async function wallRequest(contestId: string, request: WallRequest) {
  const controller = new AbortController();
  const deadline = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetchHydroResponse(domainPath(`/api/admin/vigil/exams/${encodeURIComponent(contestId)}/wall`), {
      method: 'POST',
      signal: controller.signal,
      keepalive: request.action === 'release',
      credentials: 'include',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(parseVigilWallRequest(request)),
    }, '未能连接视频墙');
    if (response.status === 409) {
      const result: unknown = await response.json();
      if (isRecord(result) && typeof result.reason === 'string') {
        throw new WallConflict(result.reason, typeof result.remaining === 'number' ? result.remaining : undefined);
      }
      throw new TypeError('名额信息无效，请刷新后重新选择');
    }
    if (!response.ok) {
      const message = await readHydroResponseError(response, '监看请求失败');
      if (response.status === 403 || response.status === 401) throw new WallConflict('forbidden');
      throw new Error(message);
    }
    return parseVigilWallView(await response.json());
  } finally {
    window.clearTimeout(deadline);
  }
}

interface Preview {
  selection: VigilWallPick[];
  revision: string;
  projected: number;
}

export interface WallModel {
  busy: boolean;
  problem: string | null;
  preview: Preview | null;
  view: VigilWallView | null;
}

function matches(selection: VigilWallPick[], other: VigilWallPick[]) {
  return selection.length === other.length && selection.every((pick, i) => trackKey(pick) === trackKey(other[i]));
}

function observed(view: VigilWallView, expected: VigilWallPick[]) {
  const selected = new Set(expected.map(trackKey));
  return view.items.every((item) => selected.has(trackKey(item)));
}

function wallProblem(error: unknown) {
  if (error instanceof WallConflict) return error.message;
  return '未能确认当前画面，请检查网络后重试';
}

/** A page has one ordered set of tracks. Never replay a mutation on a lost response. */
export class WallPage {
  private readonly pageId = createRequestId();
  private closed = false;
  private timer?: number;
  private renewAt = 0;
  private expected: VigilWallPick[] = [];
  model: WallModel = { busy: false, problem: null, view: null, preview: null };

  constructor(private send: Send, private update: (value: WallModel) => void) {}

  private publish(change: Partial<WallModel>) {
    if (this.closed) return;
    this.model = { ...this.model, ...change };
    this.update(this.model);
  }

  private release(revision: string | null) {
    if (!revision) return;
    void this.send({ pageId: this.pageId, action: 'release', revision }).catch((error: unknown) => {
      if (error instanceof WallConflict && error.reason === 'stale_wall') return;
      console.warn('[vigil.wall] release unconfirmed', { pageId: this.pageId, revision });
    });
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    window.clearTimeout(this.timer);
    this.release(this.model.view?.revision ?? null);
  }

  private schedule() {
    const { view } = this.model;
    if (this.closed || !view?.revision || view.items.length === 0) return;
    const revision = view.revision;
    if (!this.renewAt) this.renewAt = Date.now() + view.renewAfterMs;
    this.timer = window.setTimeout(() => {
      void this.run({ action: 'renew', revision });
    }, Math.max(0, this.renewAt - Date.now()));
  }

  private adopt(view: VigilWallView, expected: VigilWallPick[], problem: string | null = null) {
    if (this.closed) {
      this.release(view.revision);
      return;
    }
    if (!observed(view, expected)) {
      this.release(view.revision);
      this.expected = [];
      this.publish({ view: null, preview: null, problem: '学生会话已变化，已停止旧画面' });
      return;
    }
    this.expected = view.items.map(({ machineId, kind, expectedSessionId, bindingEpoch }) =>
      ({ machineId, kind, expectedSessionId, bindingEpoch }));
    const changed = view.items.length !== expected.length;
    this.publish({
      view,
      problem: changed ? '部分会话已结束或换机，已移除原画面' : problem,
      preview: this.model.preview?.revision === view.revision ? this.model.preview : null,
    });
  }

  private async reconcile(change: VigilWallChange, error: unknown) {
    const expected = change.action === 'replace' ? change.selection : this.expected;
    try {
      const view = await this.send({ action: 'current', pageId: this.pageId });
      const applied = change.action === 'replace' && matches(expected, view.items);
      this.adopt(view, applied ? expected : this.expected, applied ? null : wallProblem(error));
    } catch (refreshError) {
      console.warn('[vigil.wall] current failed', { pageId: this.pageId, action: change.action });
      this.release(this.model.view?.revision ?? null);
      this.expected = [];
      this.publish({ view: null, preview: null, problem: wallProblem(refreshError) });
    }
  }

  private async run(change: VigilWallChange) {
    if (this.closed || this.model.busy) return;
    window.clearTimeout(this.timer);
    this.publish({ busy: true, problem: null, ...(change.action === 'renew' ? {} : { preview: null }) });
    const started = Date.now();
    try {
      const result = await this.send({ ...change, pageId: this.pageId });
      if (this.closed) {
        this.release(result.revision);
        return;
      }
      if (change.action === 'preview') {
        if (!result.revision || result.projected !== result.used - result.local + change.selection.length) {
          throw new Error('invalid_wall_preview');
        }
        this.adopt(result, this.expected);
        if (this.model.view === result) {
          this.publish({ preview: { revision: result.revision, selection: change.selection, projected: result.projected } });
        }
      } else {
        // Preview and current only observe state. They never extend a server lease.
        if (change.action === 'renew' || change.action === 'replace') this.renewAt = Math.max(started + result.renewAfterMs, Date.now() + 250);
        this.adopt(result, change.action === 'replace' ? change.selection : this.expected);
      }
    } catch (error) {
      if (change.action === 'renew' || change.action === 'replace') this.renewAt = Date.now() + 2000;
      if (error instanceof WallConflict && error.reason === 'wall_limit') {
        this.publish({ preview: null, problem: wallProblem(error) });
      } else if (change.action === 'current' || (error instanceof WallConflict && error.reason === 'forbidden')) {
        this.release(this.model.view?.revision ?? null);
        this.expected = [];
        this.publish({ view: null, preview: null, problem: wallProblem(error) });
      } else {
        await this.reconcile(change, error);
      }
    } finally {
      this.publish({ busy: false });
      this.schedule();
    }
  }

  load() { return this.run({ action: 'current' }); }

  discardPreview() {
    this.publish({ preview: null, problem: null });
  }

  preview(selection: VigilWallPick[]) {
    return this.run({ action: 'preview', selection });
  }

  async confirm(selection: VigilWallPick[]) {
    const preview = this.model.preview;
    if (!preview || !matches(preview.selection, selection)) {
      this.publish({ preview: null, problem: '所选画面已变化，请重新预览' });
      return;
    }
    await this.run({ action: 'replace', selection, revision: preview.revision, operationId: createRequestId() });
  }
}
