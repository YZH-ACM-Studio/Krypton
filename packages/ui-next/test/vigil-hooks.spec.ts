import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyCommandResult, useProctorCommands } from '../src/hooks/use-proctor-commands.ts';
import { useVigilSocket, type SnapshotMsg, type VigilEventMessage } from '../src/hooks/use-vigil-socket.ts';
import { invalidateVigilTokenCache } from '../src/lib/vigil-api.ts';
import { toast } from '../src/components/ui/toast.tsx';

vi.mock('@/lib/bootstrap', () => ({
  useBootstrap: () => ({ user: { id: 7, name: '王老师' } }),
}));

const TOKEN_ENDPOINT = '/api/admin/vigil/dashboard-token';

function tokenBody() {
  return {
    token: 'tk-1',
    vigilBaseUrl: 'http://vigil.example',
    vigilWsUrl: 'ws://vigil.example/ws',
    expiresAt: Date.now() + 3_600_000,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** Drain chained microtasks (token fetch → json → api fetch → json → …). */
async function flushAsync(times = 20) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

/* ─── useVigilSocket ───────────────────────────────────────────────────── */

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
}

describe('useVigilSocket', () => {
  beforeEach(() => {
    invalidateVigilTokenCache();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      if (String(url) === TOKEN_ENDPOINT) return jsonResponse(tokenBody());
      throw new Error(`unexpected fetch: ${String(url)}`);
    }));
  });

  async function renderConnectedSocket(onMessage?: (msg: VigilEventMessage) => void, onReconnect?: () => void) {
    const rendered = renderHook(() => useVigilSocket({ onMessage, onReconnect }));
    await act(async () => {
      await flushAsync();
    });
    expect(MockWebSocket.instances.length).to.equal(1);
    return { ...rendered, ws: MockWebSocket.instances[0] };
  }

  it('scopes the stream, resyncs after gaps and ignores an old connection after a switch', async () => {
    const onMessage = vi.fn();
    const onResync = vi.fn();
    const { result, rerender, unmount } = renderHook((contestId: string) => useVigilSocket({
      contestId, onMessage, onResync,
    }), { initialProps: 'c1' });
    await act(flushAsync);
    const first = MockWebSocket.instances[0];
    expect(new URL(first.url).searchParams.get('view')).toBe('contest');
    const page = { contestId: 'c1', page: 1, pageSize: 30, machineIds: ['m1'] };
    act(() => first.open());
    act(() => result.current.subscribeContest(page));
    act(() => result.current.subscribeContest({ ...page, machineIds: ['m1'] }));
    expect(first.sent).toHaveLength(1);
    const push = (msg: unknown) => act(() => first.onmessage?.({ data: JSON.stringify(msg) }));
    push({ type: 'subscription_ack', ...page, sequence: 1 });
    expect(onResync).toHaveBeenCalledTimes(1);
    const resolved = { type: 'approval_resolved', approvalId: 'one', contestId: 'c1', sessionId: 's', status: 'approved' };
    push({ ...resolved, contestId: 'c2', sequence: 2 });
    push({ ...resolved, sequence: 3 });
    push({ ...resolved, sequence: 3 });
    push({ ...resolved, sequence: 5 });
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onResync).toHaveBeenCalledTimes(2);
    push({ ...resolved, sequence: 6 });
    push({ ...resolved });
    expect(onResync).toHaveBeenCalledTimes(3);
    expect(onMessage).toHaveBeenCalledTimes(2);
    rerender('c2');
    await act(flushAsync);
    expect(first.readyState).toBe(MockWebSocket.CLOSED);
    push({ ...resolved, sequence: 7 });
    const second = MockWebSocket.instances[1];
    act(() => second.open());
    expect(second.sent).toHaveLength(0);
    act(() => result.current.subscribeContest({ ...page, contestId: 'c2' }));
    act(() => second.onmessage?.({ data: JSON.stringify({ ...resolved, contestId: 'c2', sequence: 1 }) }));
    expect(onMessage).toHaveBeenCalledTimes(3);
    unmount();
    expect(second.readyState).toBe(MockWebSocket.CLOSED);
  });

  it('does not fetch a token or open a socket when disabled', async () => {
    renderHook(() => useVigilSocket({ enabled: false }));
    await act(async () => {
      await flushAsync();
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(MockWebSocket.instances.length).to.equal(0);
  });

  it('connects with the token in the query string and reports the open state', async () => {
    const { result, ws } = await renderConnectedSocket();
    expect(ws.url).to.equal('ws://vigil.example/ws?token=tk-1');
    expect(result.current.connected).to.equal(false);
    act(() => ws.open());
    expect(result.current.connected).to.equal(true);
  });

  it('sends subscribe/unsubscribe frames with a default page size of 30', async () => {
    const { result, ws } = await renderConnectedSocket();
    act(() => ws.open());

    act(() => result.current.subscribeContest({ contestId: 'c1', page: 2, machineIds: ['m1', 'm2'] }));
    expect(JSON.parse(ws.sent.at(-1)!)).to.deep.equal({
      subscribe: { contestId: 'c1', page: 2, pageSize: 30, machineIds: ['m1', 'm2'] },
    });

    act(() => result.current.subscribeContest(null));
    expect(JSON.parse(ws.sent.at(-1)!)).to.deep.equal({ unsubscribe: true });
  });

  it('queues a subscription made before the socket opens and flushes it on open', async () => {
    const { result, ws } = await renderConnectedSocket();

    act(() => result.current.subscribeContest({ contestId: 'c9', page: 1, pageSize: 10, machineIds: ['m9'] }));
    expect(ws.sent.length).to.equal(0);

    act(() => ws.open());
    expect(JSON.parse(ws.sent.at(-1)!)).to.deep.equal({
      subscribe: { contestId: 'c9', page: 1, pageSize: 10, machineIds: ['m9'] },
    });
  });

  it('resubscribes to the latest page after the server closes a slow connection', async () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      const { result, ws } = await renderConnectedSocket(undefined, refresh);
      act(() => ws.open());
      expect(refresh).not.toHaveBeenCalled();
      act(() => result.current.subscribeContest({ contestId: 'c1', page: 1, machineIds: ['m1'] }));
      act(() => {
        ws.close();
        ws.onclose?.();
        result.current.subscribeContest({ contestId: 'c2', page: 2, machineIds: [] });
      });
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      const next = MockWebSocket.instances[1];
      act(() => next.open());
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(next.sent.map((data) => JSON.parse(data))).toEqual([
        { subscribe: { contestId: 'c2', page: 2, pageSize: 30, machineIds: [] } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stores snapshots, forwards every parsed message, and ignores malformed frames', async () => {
    const seen: VigilEventMessage[] = [];
    const { result, ws } = await renderConnectedSocket((msg) => seen.push(msg));
    act(() => ws.open());

    const snapshot: SnapshotMsg = {
      type: 'dashboard.snapshot',
      sent_at: 'now',
      clients: [],
      recent_events: [],
      recent_commands: [],
      recent_screenshots: [],
    };
    act(() => ws.onmessage?.({ data: JSON.stringify(snapshot) }));
    expect(result.current.lastSnapshot).to.deep.equal(snapshot);

    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'approval_resolved', approvalId: 'a1', status: 'approved', sessionId: null }) }));
    expect(seen.map((m) => m.type)).to.deep.equal(['dashboard.snapshot', 'approval_resolved']);

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => ws.onmessage?.({ data: 'not-json{' }));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('无法解析'));
    log.mockRestore();
    expect(seen.length).to.equal(2);
  });

  it('closes the socket on unmount', async () => {
    const { ws, unmount } = await renderConnectedSocket();
    act(() => ws.open());
    unmount();
    expect(ws.readyState).to.equal(MockWebSocket.CLOSED);
  });

  it.each([
    ['not_configured (empty baseUrl)', () => jsonResponse({ token: '', vigilBaseUrl: '', vigilWsUrl: '/api/ws/dashboard', expiresAt: Date.now() + 3_600_000 })],
    ['not_configured (invalid wsUrl)', () => jsonResponse({ token: 'tk-1', vigilBaseUrl: 'http://vigil.example', vigilWsUrl: 'http://vigil.example/ws', expiresAt: Date.now() + 3_600_000 })],
    ['HTTP 401 auth_error', () => jsonResponse({ error: { message: '请先登录。' } }, 401)],
    ['HTTP 403 auth_error', () => jsonResponse({ error: { message: '访问被拒绝。' } }, 403)],
  ] as const)('stops auto-reconnect immediately on terminal %s', async (_label, makeResponse) => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fetchMock = vi.fn(async () => makeResponse());
      vi.stubGlobal('fetch', fetchMock);
      renderHook(() => useVigilSocket());
      await act(async () => {
        await flushAsync();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(MockWebSocket.instances).toHaveLength(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        await flushAsync();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(MockWebSocket.instances).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps retrying with backoff on transient 500 token failures', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ error: { message: '临时错误' } }, 500))
        .mockResolvedValueOnce(jsonResponse(tokenBody()));
      vi.stubGlobal('fetch', fetchMock);
      renderHook(() => useVigilSocket());
      await act(async () => {
        await flushAsync();
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(MockWebSocket.instances).toHaveLength(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        await flushAsync();
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(MockWebSocket.instances).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

/* ─── useProctorCommands ───────────────────────────────────────────────── */

const COMMANDS_URL = 'http://vigil.example/api/admin/vigil/proctor/commands';

function stubCommandFetch(response: () => Response) {
  const fn = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    if (String(url) === TOKEN_ENDPOINT) return jsonResponse(tokenBody());
    if (String(url) === COMMANDS_URL) return response();
    throw new Error(`unexpected fetch: ${String(url)}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('useProctorCommands', () => {
  const receipt = { type: 'command_result', contestId: 'c1', commandId: 'cmd-1', machineId: 'm1', result: 'ok' } as const;
  const response = { command_ids: ['cmd-1'], targets: ['m1'], pushed: ['m1'], offline: [], failed: [], unknown: [], skipped: 0 };

  beforeEach(() => {
    invalidateVigilTokenCache();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('ignores command results for unknown command ids', () => {
    expect(() => notifyCommandResult({ ...receipt, commandId: 'nope' })).to.not.throw();
  });

  it('rejects receipts for the wrong sitting and distinguishes screenshot acceptance from upload', async () => {
    stubCommandFetch(() => jsonResponse(response));
    const success = vi.spyOn(toast, 'success');
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const request = result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'capture_screenshot' });
    await flushAsync();
    notifyCommandResult({ ...receipt, examSessionId: 'stale' });
    await flushAsync();
    expect(success).not.toHaveBeenCalled();
    notifyCommandResult({ ...receipt, examSessionId: 's1' });
    expect((await request).pushed).toBe(1);
    expect(success).toHaveBeenCalledWith('截屏已进入本机补传队列', expect.anything());
  });

  it('releases the pending receipt on contest exit and ignores later messages', async () => {
    stubCommandFetch(() => jsonResponse(response));
    const success = vi.spyOn(toast, 'success');
    const { result, unmount } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const pending = result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'lock_screen' });
    await flushAsync();
    unmount();
    notifyCommandResult(receipt);
    expect(await pending).toMatchObject({ unconfirmed: true, result: null });
    expect(success).not.toHaveBeenCalled();
  });

  it('resolves a single-target command once the matching ws result arrives', async () => {
    const fetchSpy = stubCommandFetch(() => jsonResponse(response));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));

    const success = vi.spyOn(toast, 'success');
    const pendingSend = result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'lock_screen' });
    await flushAsync();
    notifyCommandResult({ ...receipt, contestId: 'c2', result: 'error' });
    notifyCommandResult({ ...receipt, machineId: 'm2', result: 'error' });
    notifyCommandResult({ ...receipt, commandId: 'late', result: 'error' });
    await flushAsync();
    expect(success).not.toHaveBeenCalled();
    notifyCommandResult(receipt);
    const outcome = await pendingSend;
    expect(outcome).toEqual({ pushed: 1, result: receipt });
    const call = fetchSpy.mock.calls.find(([url]) => String(url) === COMMANDS_URL)!;
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      contestId: 'c1',
      targetMachineId: 'm1',
      expectedSessionId: 's1',
      bindingEpoch: 2,
      command: 'lock_screen',
      actor: { uid: 7, displayName: '王老师' },
    });
    expect(success).toHaveBeenCalledWith('锁屏已完成', expect.anything());
  });

  it('keeps a matching client failure that arrives before the HTTP response', async () => {
    const error = vi.spyOn(toast, 'error');
    const failure = { ...receipt, result: 'error', errorMessage: '命令未执行' } as const;
    stubCommandFetch(() => {
      notifyCommandResult(failure);
      notifyCommandResult({ ...receipt, commandId: 'other' });
      return jsonResponse(response);
    });
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const outcome = await result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'show_message' });
    expect(outcome).toEqual({ pushed: 1, result: failure });
    expect(error).toHaveBeenCalledWith('发送消息失败', expect.objectContaining({ description: '命令未执行' }));
  });

  it('matches concurrent sends to the same machine even when receipts arrive in reverse order', async () => {
    let seq = 0;
    stubCommandFetch(() => jsonResponse({ ...response, command_ids: [`cmd-${++seq}`] }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const first = result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'show_message' });
    const second = result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'capture_screenshot' });
    notifyCommandResult({ ...receipt, commandId: 'cmd-2', result: 'error' });
    notifyCommandResult(receipt);
    expect((await first).result?.result).toBe('ok');
    expect((await second).result?.result).toBe('error');
  });

  it('reports an offline target immediately without waiting for a WS result', async () => {
    const error = vi.spyOn(toast, 'error');
    stubCommandFetch(() => jsonResponse({ ...response, pushed: [], offline: ['m1'] }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const outcome = await result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'show_message' });
    expect(outcome.pushed).toBe(0);
    expect(outcome.result?.result).toBe('client_offline');
    expect(error).toHaveBeenCalledWith('发送消息失败', expect.objectContaining({ description: '学生客户端离线' }));
  });

  it('distinguishes a dispatch error from an offline client or failed execution', async () => {
    const error = vi.spyOn(toast, 'error');
    stubCommandFetch(() => jsonResponse({ ...response, pushed: [], failed: ['m1'] }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const outcome = await result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'show_message' });
    expect(outcome.pushed).toBe(0);
    expect(outcome.result?.result).toBe('error');
    expect(error).toHaveBeenCalledWith('发送消息失败', expect.objectContaining({ description: expect.stringContaining('投递失败') }));
  });

  it.each([
    { commandId: 'cmd-1', accepted: 1 },
    { ...response, command_ids: [] },
    { ...response, pushed: ['m2'] },
    { ...response, targets: ['m2'], pushed: ['m2'] },
    { ...response, failed: ['m1'] },
    { ...response, pushed: [], offline: ['m2'] },
    { ...response, pushed: [] },
  ])('rejects an invalid dispatch response %j', async (body) => {
    stubCommandFetch(() => jsonResponse(body));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    await expect(result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'show_message' })).rejects.toThrow('监考命令响应');
  });

  it('falls back to a timeout result when no ws reply arrives in 5s', async () => {
    stubCommandFetch(() => jsonResponse(response));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));

    const pendingSend = result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'capture_screenshot' });
    await flushAsync();
    await vi.advanceTimersByTimeAsync(5_000);

    const outcome = await pendingSend;
    expect(outcome.result?.result).to.equal('timeout');
    expect(outcome.result?.machineId).to.equal('m1');
    expect(outcome.result?.errorMessage).to.equal('客户端在 5 秒内未回执');
  });

  it('reports partial delivery using the pushed subset of the actual targets', async () => {
    const info = vi.spyOn(toast, 'info');
    const fn = stubCommandFetch(() => jsonResponse({
      command_ids: ['cmd-1', 'cmd-2', 'cmd-3'], targets: ['m1', 'm2', 'm3'], pushed: ['m2'], offline: ['m3'], failed: ['m1'], unknown: [], skipped: 0,
    }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));

    const outcome = await result.current.sendCommand({ audienceFilter: 'all', command: 'show_message', payload: { body: 'hi' } });
    expect(outcome).toEqual({ pushed: 1, result: null, retryCommandIds: ['cmd-1', 'cmd-3'], unconfirmed: false });
    expect(info).toHaveBeenCalledWith('发送消息部分推送', expect.objectContaining({ description: '已推送 1 人，离线 1 人，投递失败 1 人' }));

    const commandCall = fn.mock.calls.find(([url]) => String(url) === COMMANDS_URL)!;
    expect(JSON.parse(String(commandCall[1]?.body))).to.deep.equal({
      contestId: 'c1',
      audienceFilter: 'all',
      command: 'show_message',
      payload: { body: 'hi' },
      actor: { uid: 7, displayName: '王老师' },
    });
  });

  it.each([
    { pushed: ['m1'], targets: ['m1'], level: 'success', title: '发送消息已推送' },
    { pushed: [], targets: ['m1'], level: 'error', title: '发送消息未推送' },
    { pushed: [], targets: [], level: 'error', title: '发送消息未推送' },
  ] as const)('reports group dispatch outcomes without claiming client execution %j', async ({ pushed, targets, level, title }) => {
    const notify = vi.spyOn(toast, level);
    const offline = !pushed.length ? targets : [];
    stubCommandFetch(() => jsonResponse({ ...response, command_ids: targets.map(() => 'cmd-1'), targets, pushed, offline }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const outcome = await result.current.sendCommand({ audienceFilter: 'online', command: 'show_message' });
    expect(outcome).toEqual({ pushed: pushed.length, result: null, ...(offline.length ? { retryCommandIds: ['cmd-1'], unconfirmed: false } : {}) });
    expect(notify).toHaveBeenCalledWith(title, expect.anything());
  });

  it('reports uncertain delivery and session changes without retrying either', async () => {
    const info = vi.spyOn(toast, 'info');
    stubCommandFetch(() => jsonResponse({
      command_ids: ['cmd-b', 'cmd-c', 'cmd-d'], targets: ['b', 'c', 'd'],
      pushed: ['b'], unknown: ['c'], offline: ['d'], failed: [], skipped: 1,
    }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const outcome = await result.current.sendCommand({ retryCommandIds: ['a0', 'b0', 'c0', 'd0'], command: 'show_message' });
    expect(outcome).toEqual({ pushed: 1, result: null, retryCommandIds: ['cmd-d'], unconfirmed: true });
    expect(info).toHaveBeenCalledWith('发送消息部分推送', expect.objectContaining({
      description: expect.stringMatching(/结果未知 1 人.*会话变更跳过 1 人/),
    }));
  });

  it('accepts an execution result arriving after an uncertain socket write', async () => {
    stubCommandFetch(() => jsonResponse({ ...response, pushed: [], unknown: ['m1'] }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const pending = result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'show_message' });
    await flushAsync();
    notifyCommandResult(receipt);
    expect(await pending).toEqual({ pushed: 1, result: receipt });
  });

  it('marks a lost POST response as uncertain without sending a second request', async () => {
    const error = vi.spyOn(toast, 'error');
    const fetchSpy = stubCommandFetch(() => { throw new TypeError('socket closed'); });
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const outcome = await result.current.sendCommand({ audienceFilter: 'all', command: 'show_message' });
    expect(outcome).toEqual({ pushed: 0, result: null, unconfirmed: true });
    expect(error).toHaveBeenCalledWith('发送消息结果未知', expect.objectContaining({ description: expect.stringContaining('请勿重复发送') }));
    expect(fetchSpy.mock.calls.filter(([url]) => String(url) === COMMANDS_URL)).toHaveLength(1);
  });

  it('rethrows http failures from the command endpoint', async () => {
    const error = vi.spyOn(toast, 'error');
    stubCommandFetch(() => jsonResponse({ detail: 'forbidden' }, 403));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));

    let thrown: unknown;
    try {
      await result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'capture_screenshot' });
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Error).message).to.contain('403 forbidden');
    await expect(result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'flush_logs' })).rejects.toThrow('403 forbidden');
    expect(error).toHaveBeenCalledWith('flush_logs失败', expect.anything());
  });

  it('refuses an individual send when the selected card has no session identity', async () => {
    const fetchSpy = stubCommandFetch(() => jsonResponse(response));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    await expect(result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: '', bindingEpoch: 2, command: 'show_message' }))
      .rejects.toThrow('缺少学生考试会话');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not retry against the current occupant on a session conflict', async () => {
    const fetchSpy = stubCommandFetch(() => jsonResponse({ detail: '此终端的考试会话已变更，请刷新学生列表后重新选择。' }, 409));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    await expect(result.current.sendCommand({ targetMachineId: 'm1', expectedSessionId: 's1', bindingEpoch: 2, command: 'show_message' }))
      .rejects.toThrow('此终端的考试会话已变更');
    expect(fetchSpy.mock.calls.filter(([url]) => url === COMMANDS_URL)).toHaveLength(1);
  });

  it.each(['warning', 'critical'] as const)(
    'reports confirmed-delivered show_message(%s) awaiting click as pendingAck instead of timeout error',
    async (severity) => {
      const info = vi.spyOn(toast, 'info');
      const error = vi.spyOn(toast, 'error');
      stubCommandFetch(() => jsonResponse(response));
      const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));

      const pendingSend = result.current.sendCommand({
        targetMachineId: 'm1',
        expectedSessionId: 's1', bindingEpoch: 2,
        command: 'show_message',
        payload: { severity, title: '提示', body: '请确认' },
      });
      await flushAsync();
      await vi.advanceTimersByTimeAsync(5_000);

      const outcome = await pendingSend;
      expect(outcome).toEqual({ pushed: 1, pendingAck: true, result: null });
      expect(info).toHaveBeenCalledWith('发送消息已送达终端', expect.objectContaining({ description: '已送达终端，等待考生点击确认' }));
      expect(error).not.toHaveBeenCalled();
    },
  );

  it('still reports real timeout for info show_message and uncertain delivery of warning show_message', async () => {
    const error = vi.spyOn(toast, 'error');
    stubCommandFetch(() => jsonResponse(response));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));

    const infoSend = result.current.sendCommand({
      targetMachineId: 'm1',
      expectedSessionId: 's1', bindingEpoch: 2,
      command: 'show_message',
      payload: { severity: 'info', body: 'toast' },
    });
    await flushAsync();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await infoSend).result?.result).toBe('timeout');
    expect(error).toHaveBeenCalledWith('发送消息超时', expect.objectContaining({ description: '客户端在 5 秒内未回执' }));

    error.mockClear();
    stubCommandFetch(() => jsonResponse({ ...response, pushed: [], unknown: ['m1'] }));
    const uncertainModal = result.current.sendCommand({
      targetMachineId: 'm1',
      expectedSessionId: 's1', bindingEpoch: 2,
      command: 'show_message',
      payload: { severity: 'warning', body: 'modal' },
    });
    await flushAsync();
    await vi.advanceTimersByTimeAsync(5_000);
    const uncertainOutcome = await uncertainModal;
    expect(uncertainOutcome.pendingAck).toBeUndefined();
    expect(uncertainOutcome.pushed).toBe(0);
    expect(uncertainOutcome.result?.result).toBe('timeout');
    expect(error).toHaveBeenCalledWith('发送消息超时', expect.anything());
  });

  it('reports locked-screen skips and pending-confirmation copy on group critical show_message', async () => {
    const info = vi.spyOn(toast, 'info');
    stubCommandFetch(() => jsonResponse({
      command_ids: ['cmd-1'],
      targets: ['m1'],
      pushed: ['m1'],
      offline: [],
      failed: [],
      unknown: [],
      skipped: 0,
      skipped_targets: [{ machine_id: 'm2', reason: 'target_screen_locked' }],
    }));
    const { result } = renderHook(() => useProctorCommands({ contestId: 'c1' }));
    const outcome = await result.current.sendCommand({
      audienceFilter: 'all',
      command: 'show_message',
      payload: { severity: 'critical', body: '全体停止' },
    });
    expect(outcome).toEqual({ pushed: 1, result: null, retryCommandIds: [], unconfirmed: false });
    expect(info).toHaveBeenCalledWith(
      '发送消息部分推送',
      expect.objectContaining({ description: '已推送 1 人，已锁屏跳过 1 人（已送达终端，等待考生点击确认）' }),
    );
  });
});
