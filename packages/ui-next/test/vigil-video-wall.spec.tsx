import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VigilWallPick, VigilWallView } from '@hydrooj/common';
import type { VigilStudentCard } from '@/lib/vigil-api';
import { batchPicks, trackKey, WallPage, wallRequest, type WallRequest } from '@/pages/vigil/wall-subscriptions';
import { VideoWall } from '@/pages/vigil/video-wall';

const api = vi.hoisted(() => ({
  students: vi.fn(),
  fetch: vi.fn(),
  create: vi.fn(),
  errors: [] as Array<() => void>,
}));
vi.mock('@/lib/vigil-api', () => ({
  listContestStudents: api.students,
  getVigilDashboardCredentials: async () => ({ vigilBaseUrl: 'https://video.lab/' }),
  getCachedVigilBaseUrl: () => 'https://video.lab/',
}));
vi.mock('@/lib/error-presenter', () => ({
  fetchHydroResponse: api.fetch, readHydroResponseError: async () => '无权查看',
}));
vi.mock('@/lib/domain-path', () => ({ domainPath: (path: string) => `/d/lab${path}` }));
vi.mock('mpegts.js', () => ({
  default: { getFeatureList: () => ({ mseLivePlayback: true }), Events: { ERROR: 'error' }, createPlayer: api.create },
}));

function card(i: number): VigilStudentCard {
  return {
    machineId: `m${i}`, name: `学生${i}`, examSessionId: `s${i}`, status: 'online', bindingEpoch: 3,
    studentId: String(10000 + i), seatLabel: `A-${i}`, eventCount: 0,
  };
}
const students = Array.from({ length: 50 }, (_, i) => card(i));
const camera: VigilWallPick = { machineId: 'm0', expectedSessionId: 's0', bindingEpoch: 3, kind: 'camera' };
const picture = { path: '/api/vigil/wall/0123456789abcdef0123456789abcdef', grant: 'A'.repeat(32), streamGeneration: 4 };

function response(selection: VigilWallPick[] = [], revision: string | null = 'r0', other = 0): VigilWallView {
  const used = selection.length + other;
  return {
    revision, local: selection.length, projected: used, used, limit: 50, remaining: 50 - used,
    ttlMs: 45000, renewAfterMs: 15000,
    items: selection.map((pick) => ({ ...pick, state: 'live', dvr: 'writing', play: picture, reason: null })),
  };
}

function deferred() {
  let resolve!: (next: VigilWallView) => void;
  const pending = new Promise<VigilWallView>((done) => { resolve = done; });
  return { resolve, pending };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('reservation per displayed track', () => {
  it('counts 50 screens, 50 cameras, 25 pairs and 15 pairs plus 20 singles', () => {
    for (const kind of ['screen', 'camera', 'both'] as const) {
      const picks = batchPicks(students, kind);
      expect(picks).toHaveLength(50);
      expect(new Set(picks.map((pick) => pick.machineId)).size).toBe(kind === 'both' ? 25 : 50);
    }
    const mixed = [...batchPicks(students.slice(0, 15), 'both'), ...batchPicks(students.slice(15, 35), 'screen')];
    expect(mixed).toHaveLength(50);
    expect(batchPicks([{ ...card(7), status: 'ended' }, { ...card(8), bindingEpoch: undefined }], 'both')).toEqual([]);
  });

  it('does not take even one extra place over the other teacher and shows the remaining count', async () => {
    api.fetch.mockResolvedValueOnce(Response.json({ reason: 'wall_limit', remaining: 20 }, { status: 409 }));
    const lease = new WallPage((req) => wallRequest('exam', req), () => {});
    await lease.preview(batchPicks(students.slice(0, 21), 'camera'));
    expect(lease.model.problem).toContain('20');
    expect(lease.model.preview).toBeNull();
    expect(api.fetch).toHaveBeenCalledWith('/d/lab/api/admin/vigil/exams/exam/wall', expect.objectContaining({ method: 'POST' }), expect.any(String));
    expect(api.fetch).toHaveBeenCalledTimes(1);
    lease.dispose();
  });

  it('never renews or displays an old replace response after leaving a page', async () => {
    vi.useFakeTimers();
    const late = deferred();
    const send = vi.fn(async (req: WallRequest) => {
      if (req.action === 'replace') return await late.pending;
      if (req.action === 'preview') return { ...response(), projected: 1 };
      return response([], null);
    });
    const seen = vi.fn();
    const lease = new WallPage(send, seen);
    await lease.preview([camera]);
    const changing = lease.confirm([camera]);
    lease.dispose();
    seen.mockClear();
    late.resolve(response([camera], 'fresh'));
    await changing;
    await vi.advanceTimersByTimeAsync(60000);
    expect(seen).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ action: 'release', revision: 'fresh' }));
    expect(send.mock.calls.map(([r]) => r.action)).not.toContain('renew');
  });

  it('looks up the same page after an uncertain write and never reissues replace', async () => {
    vi.useFakeTimers();
    const send = vi.fn(async (req: WallRequest) => {
      if (req.action === 'preview') return { ...response(), projected: 1 };
      if (req.action === 'replace') throw new Error('network');
      return req.action === 'release' ? response([], null) : response([camera], 'r2');
    });
    const lease = new WallPage(send, () => {});
    await lease.preview([camera]);
    await lease.confirm([camera]);
    expect(lease.model.view?.revision).toBe('r2');
    await vi.advanceTimersByTimeAsync(15000);
    expect(send.mock.calls.map(([r]) => r.action)).toEqual(['preview', 'replace', 'current', 'renew']);
    expect(new Set(send.mock.calls.map(([r]) => r.pageId)).size).toBe(1);
    lease.dispose();
    await vi.advanceTimersByTimeAsync(60000);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('does not postpone the current lease by repeatedly previewing the next selection', async () => {
    vi.useFakeTimers();
    let active = false;
    const send = vi.fn(async (req: WallRequest) => {
      if (req.action === 'replace') active = true;
      return { ...response(active ? [camera] : [], active ? 'r1' : 'r0'), projected: 1 };
    });
    const lease = new WallPage(send, () => {});
    await lease.preview([camera]);
    await lease.confirm([camera]);
    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(10000);
      await lease.preview([camera]);
    }
    expect(send.mock.calls.filter(([row]) => row.action === 'renew')).toHaveLength(2);
    lease.dispose();
  });

  it('discards the original player when a renewal returns a different sitting', async () => {
    vi.useFakeTimers();
    const send = vi.fn(async (req: WallRequest) => {
      if (req.action === 'preview') return { ...response(), projected: 1 };
      if (req.action === 'replace') return response([camera], 'r1');
      return response([{ ...camera, bindingEpoch: 4 }], 'r1');
    });
    const lease = new WallPage(send, () => {});
    await lease.preview([camera]);
    await lease.confirm([camera]);
    await vi.advanceTimersByTimeAsync(15000);
    expect(lease.model.view?.items.length ?? 0).toBe(0);
    expect(lease.model.problem).toBeTruthy();
    lease.dispose();
  });
});

describe('watching independent video tracks', () => {
  const requests: WallRequest[] = [];
  let running: VigilWallPick[];
  let screenFails: boolean;
  const destroyed = vi.fn();

  beforeEach(() => {
    screenFails = false;
    running = [];
    requests.length = 0;
    api.errors.length = 0;
    api.students.mockImplementation(async (_tid: string, { page }: { page: number }) =>
      ({ items: [card(page - 1)], total: 51, page }));
    api.fetch.mockImplementation(async (_path: string, { body }: { body: string }) => {
      const request: WallRequest = JSON.parse(body);
      requests.push(request);
      if (request.action === 'replace') running = request.selection;
      if (request.action === 'release') running = [];
      const result = response(running, request.action === 'preview' ? 'slot' : running.length ? 'new' : null);
      if (request.action === 'preview') result.projected = request.selection.length;
      for (const item of result.items) {
        if (screenFails && item.kind === 'screen') {
          item.state = 'failed';
          item.reason = 'publish_timeout';
          delete item.play;
        }
      }
      return Response.json(result);
    });
    api.create.mockImplementation(() => ({
      attachMediaElement: vi.fn(), detachMediaElement: vi.fn(), destroy: destroyed, unload: vi.fn(),
      load: vi.fn(), pause: vi.fn(), on: (_type: string, fn: () => void) => { api.errors.push(fn); },
    }));
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });

  async function open(mode: string) {
    const tree = render(<VideoWall contestId="exam" open onOpenChange={vi.fn()} cameraEnabled />);
    await screen.findByText('学生0');
    fireEvent.click(screen.getByRole('button', { name: mode }));
    fireEvent.click(screen.getByRole('button', { name: '预览选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认监看' }));
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    return tree;
  }

  it('requests only camera, authenticates via a header, and reuses the muted player when enlarged', async () => {
    const tree = await open('全选摄像头');
    expect(running).toEqual([camera]);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith(
      expect.objectContaining({ url: `https://video.lab${picture.path}`, hasAudio: true }),
      expect.objectContaining({ headers: { 'X-Vigil-Wall': picture.grant }, autoCleanupSourceBuffer: true }),
    );
    const video = document.querySelector('video');
    expect(video?.muted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /放大学生0/ }));
    expect(document.querySelector('video')).toBe(video);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(requests.filter((r) => r.action === 'replace')).toHaveLength(1);
    tree.unmount();
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(requests.at(-1)).toMatchObject({ action: 'release', revision: 'new' });
  });

  it('keeps the camera if the screen fails and tears down on page change', async () => {
    screenFails = true;
    await open('双画面');
    expect(screen.getByText(/屏幕.*超时/)).toBeInTheDocument();
    expect(api.create).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await screen.findByText('学生1');
    expect(document.querySelectorAll('video')).toHaveLength(0);
    expect(destroyed).toHaveBeenCalledTimes(1);
    expect(requests.filter((r) => r.action === 'release')).toHaveLength(1);
    act(() => { api.errors.forEach((trigger) => trigger()); });
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('destroys exactly 50 players and releases one subscription over repeated opens', async () => {
    for (let cycle = 1; cycle <= 3; cycle++) {
      api.students.mockResolvedValueOnce({ items: students, total: 50, page: 1 });
      const tree = await open(cycle % 2 ? '全选屏幕' : '双画面');
      await waitFor(() => expect(document.querySelectorAll('video')).toHaveLength(50));
      expect(api.create).toHaveBeenCalledTimes(50 * cycle);
      expect(new Set(running.map(trackKey)).size).toBe(50);
      tree.unmount();
      expect(document.querySelectorAll('video')).toHaveLength(0);
      expect(destroyed).toHaveBeenCalledTimes(50 * cycle);
      expect(requests.filter((r) => r.action === 'release')).toHaveLength(cycle);
    }
  });

  it('releases on pagehide even with two live players', async () => {
    await open('双画面');
    expect(document.querySelectorAll('video')).toHaveLength(2);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await waitFor(() => expect(destroyed).toHaveBeenCalledTimes(2));
    expect(requests.at(-1)?.action).toBe('release');
    expect(document.querySelector('video')).toBeNull();
  });

  it('translates camera and encoder failure reasons to Chinese without exposing raw snake_case (#90)', async () => {
    const wallFailures: Array<{ reason: string; expected: RegExp }> = [
      { reason: 'no_camera_device', expected: /未检测到摄像头/ },
      { reason: 'camera_format_unavailable', expected: /摄像头格式不可用/ },
      { reason: 'invalid_ffmpeg_args', expected: /推流参数无效/ },
      { reason: 'media_device_in_use', expected: /音视频设备正被占用/ },
      { reason: 'media_lease_unavailable', expected: /媒体通道暂不可用/ },
      { reason: 'encoder_failed', expected: /视频编码失败/ },
      { reason: 'ffmpeg_start_failed', expected: /推流进程启动失败/ },
      { reason: 'generation_conflict', expected: /画面状态已变更/ },
      { reason: 'unknown_wall_reason_code', expected: /暂时不可用/ },
    ];
    for (const { reason, expected } of wallFailures) {
      api.fetch.mockImplementation(async (_path: string, { body }: { body: string }) => {
        const request: WallRequest = JSON.parse(body);
        if (request.action === 'preview') {
          return Response.json({ ...response([], 'slot'), projected: request.selection.length });
        }
        if (request.action === 'release') return Response.json(response([], null));
        return Response.json({
          revision: 'new',
          local: 1,
          projected: 1,
          used: 1,
          limit: 50,
          remaining: 49,
          ttlMs: 45000,
          renewAfterMs: 15000,
          items: [{ ...camera, state: 'failed', dvr: 'failed', reason }],
        });
      });
      const tree = render(<VideoWall contestId="exam" open onOpenChange={vi.fn()} cameraEnabled />);
      await screen.findByText('学生0');
      fireEvent.click(screen.getByRole('button', { name: '全选摄像头' }));
      fireEvent.click(screen.getByRole('button', { name: '预览选择' }));
      fireEvent.click(await screen.findByRole('button', { name: '确认监看' }));
      expect(await screen.findByText(expected)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain(reason);
      tree.unmount();
    }
  });
});
