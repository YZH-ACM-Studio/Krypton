import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vigilApi from '../src/lib/vigil-api.ts';
import {
  approveRequest,
  buildRecordingUrl,
  ensureVigilToken,
  executeRecordingDelete,
  fetchApprovals,
  fetchClients,
  fetchEvents,
  fetchExamSessions,
  getCachedVigilBaseUrl,
  getVigilDashboardCredentials,
  invalidateExamSession,
  invalidateVigilTokenCache,
  isVigilAnomalySeverity,
  listContestEvents,
  listContestStudents,
  prepareBrowserDownload,
  previewRecordingDelete,
  recordingBelongsToStudent,
  recordingPlaybackUrl,
  rejectRequest,
  requestRecordingDownload,
  sendProctorCommandV2,
  startBrowserDownload,
  VigilOfflineError,
  vigilScreenshotUrl,
  vigilThumbUrl,
  type VigilRecording,
  type VigilStudentCard,
} from '../src/lib/vigil-api.ts';

const BASE_URL = 'http://vigil.example';
const TOKEN_ENDPOINT = '/api/admin/vigil/dashboard-token';

function tokenBody(overrides: Record<string, unknown> = {}) {
  return {
    token: 'tk-1',
    vigilBaseUrl: BASE_URL,
    vigilWsUrl: 'ws://vigil.example/ws',
    expiresAt: Date.now() + 3_600_000,
    ...overrides,
  };
}

function canonicalError(status: number, message: string) {
  return {
    error: {
      name: 'VigilRequestError',
      errorCode: 'VigilRequestError',
      code: status,
      status,
      params: [],
      message,
    },
  };
}

interface MockResponseSpec {
  status?: number;
  contentType?: string | null;
  json?: unknown;
  text?: string;
}

function mockResponse({ status = 200, contentType = 'application/json', json, text }: MockResponseSpec = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
    },
    json: async () => {
      if (json === undefined) throw new SyntaxError('not json');
      return json;
    },
    text: async () => text ?? (json === undefined ? '' : JSON.stringify(json)),
  } as unknown as Response;
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** Routes the dashboard-token endpoint automatically; everything else goes to `handler`. */
function stubVigilFetch(handler: FetchHandler = () => mockResponse({ json: {} })) {
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === TOKEN_ENDPOINT) return mockResponse({ json: tokenBody() });
    return await handler(url, init);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

async function captureError(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected promise to reject');
}

beforeEach(() => {
  invalidateVigilTokenCache();
});

describe('vigil event severity', () => {
  it('counts process and detector alerts without treating informational events as anomalies', () => {
    expect(isVigilAnomalySeverity('high')).to.equal(true);
    expect(isVigilAnomalySeverity('medium')).to.equal(true);
    expect(isVigilAnomalySeverity('warning')).to.equal(true);
    expect(isVigilAnomalySeverity('info')).to.equal(false);
    expect(isVigilAnomalySeverity('low')).to.equal(false);
  });
});

describe('vigil dashboard token', () => {
  it('propagates a network failure as token_failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('boom');
      }),
    );
    const err = await captureError(ensureVigilToken());
    expect(err).to.be.instanceOf(VigilOfflineError);
    expect((err as VigilOfflineError).reason).to.equal('token_failed');
    expect((err as VigilOfflineError).detail).to.equal('请求失败');
  });

  it('maps a 5xx token response to token_failed with the status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse({ status: 502, json: canonicalError(502, '网关异常。') })),
    );
    const err = await captureError(ensureVigilToken());
    expect(err).to.be.instanceOf(VigilOfflineError);
    expect((err as VigilOfflineError).reason).to.equal('token_failed');
    expect((err as VigilOfflineError).status).to.equal(502);
    expect((err as VigilOfflineError).detail).to.equal('网关异常。');
  });

  it.each([401, 403] as const)('maps HTTP %i from dashboard-token to terminal auth_error', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse({ status, json: canonicalError(status, '访问被拒绝。') })),
    );
    const err = await captureError(getVigilDashboardCredentials());
    expect(err).to.be.instanceOf(VigilOfflineError);
    expect((err as VigilOfflineError).reason).to.equal('auth_error');
    expect((err as VigilOfflineError).status).to.equal(status);
    expect((err as VigilOfflineError).detail).to.equal('访问被拒绝。');
  });

  it('deduplicates 4 concurrent vigil requests into a single dashboard-token fetch', async () => {
    let resolveToken!: (res: Response) => void;
    let tokenCalls = 0;
    const fn = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === TOKEN_ENDPOINT) {
        tokenCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveToken = resolve;
        });
      }
      return Promise.resolve(mockResponse({ json: [] }));
    });
    vi.stubGlobal('fetch', fn);

    const p1 = fetchClients();
    const p2 = fetchExamSessions();
    const p3 = fetchApprovals(undefined, false);
    const p4 = fetchEvents({ limit: '50' });
    const p5 = getVigilDashboardCredentials();

    expect(tokenCalls).to.equal(1);
    resolveToken(mockResponse({ json: tokenBody() }));
    const [clients, sessions, approvals, events, creds] = await Promise.all([p1, p2, p3, p4, p5]);
    expect(tokenCalls).to.equal(1);
    expect(clients).to.deep.equal([]);
    expect(sessions).to.deep.equal([]);
    expect(approvals).to.deep.equal([]);
    expect(events).to.deep.equal([]);
    expect(creds.vigilWsUrl).to.equal('ws://vigil.example/ws');
  });

  it('discards an outstanding dashboard request after leaving the viewer', async () => {
    const pending = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(mockResponse({
      json: tokenBody({ token: 'current' }),
    })));
    const previous = ensureVigilToken();
    invalidateVigilTokenCache();
    pending.resolve(mockResponse({ json: tokenBody({ token: 'previous' }) }));
    await expect(previous).rejects.toMatchObject({ name: 'AbortError' });
    expect(await ensureVigilToken()).toBe('current');
  });

  it('clears inFlightToken on failure and on invalidateVigilTokenCache, and isolates per-caller aborts', async () => {
    let calls = 0;
    const fn = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('transient');
      return mockResponse({ json: tokenBody({ vigilWsUrl: 'wss://vigil.example/api/ws/dashboard' }) });
    });
    vi.stubGlobal('fetch', fn);

    await expect(getVigilDashboardCredentials()).rejects.toBeInstanceOf(VigilOfflineError);
    const second = await getVigilDashboardCredentials();
    expect(calls).to.equal(2);
    expect(second.vigilWsUrl).to.equal('wss://vigil.example/api/ws/dashboard');

    invalidateVigilTokenCache();
    let resolvePending!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolvePending = resolve;
          }),
      ),
    );
    const controller = new AbortController();
    const abortedCaller = getVigilDashboardCredentials(controller.signal);
    const healthyCaller = getVigilDashboardCredentials();
    controller.abort();
    await expect(abortedCaller).rejects.toMatchObject({ name: 'AbortError' });
    resolvePending(mockResponse({ json: tokenBody({ token: 'tk-2' }) }));
    expect((await healthyCaller).token).to.equal('tk-2');
  });

  it.each(['', '/api/ws/dashboard', 'http://vigil.example/ws', 'javascript:alert(1)'])(
    'rejects invalid vigilWsUrl (%s) in getVigilDashboardCredentials as not_configured',
    async (vigilWsUrl) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => mockResponse({ json: tokenBody({ vigilWsUrl }) })),
      );
      const err = await captureError(getVigilDashboardCredentials());
      expect(err).to.be.instanceOf(VigilOfflineError);
      expect((err as VigilOfflineError).reason).to.equal('not_configured');
    },
  );

  it('maps an unparseable token body to token_failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse({})),
    );
    const err = await captureError(ensureVigilToken());
    expect((err as VigilOfflineError).reason).to.equal('token_failed');
    expect((err as VigilOfflineError).detail).to.equal('non-JSON token response');
  });

  it('rejects a token payload without a usable base url as not_configured', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse({ json: tokenBody({ vigilBaseUrl: '' }) })),
    );
    const err = await captureError(ensureVigilToken());
    expect((err as VigilOfflineError).reason).to.equal('not_configured');
  });

  it('caches an unexpired token across calls', async () => {
    const fn = vi.fn(async () => mockResponse({ json: tokenBody() }));
    vi.stubGlobal('fetch', fn);
    expect(await ensureVigilToken()).to.equal('tk-1');
    expect(await ensureVigilToken()).to.equal('tk-1');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getCachedVigilBaseUrl()).to.equal(BASE_URL);
  });
});

describe('vigilFetch request/response handling', () => {
  it('hits the vigil host with the token header and returns parsed json', async () => {
    const clients = [{ client_id: 'm1', status: 'online', last_seen_at: 't' }];
    const fn = stubVigilFetch(() => mockResponse({ json: clients }));
    const result = await fetchClients();
    expect(result).to.deep.equal(clients);
    const [url, init] = fn.mock.calls[1];
    expect(url).to.equal(`${BASE_URL}/api/clients`);
    expect((init?.headers as Record<string, string>)['X-KVS-Token']).to.equal('tk-1');
    expect((init?.headers as Record<string, string>)['Content-Type']).to.equal('application/json');
  });

  it('treats a non-json content type as offline and clears the token cache', async () => {
    stubVigilFetch(() => mockResponse({ contentType: 'text/html; charset=utf-8', text: '<html></html>' }));
    const err = await captureError(fetchClients());
    expect((err as VigilOfflineError).reason).to.equal('non_json');
    expect((err as VigilOfflineError).detail).to.contain('content-type=text/html');
    expect(getCachedVigilBaseUrl()).to.equal(null);
  });

  it('maps a 5xx json response to server_5xx with an html-stripped body', async () => {
    stubVigilFetch(() => mockResponse({ status: 500, text: '<b>internal</b>   <i>error</i>' }));
    const err = await captureError(fetchClients());
    expect((err as VigilOfflineError).reason).to.equal('server_5xx');
    expect((err as VigilOfflineError).detail).to.equal('internal error');
  });

  it('surfaces a 4xx json body as a plain business error', async () => {
    stubVigilFetch(() => mockResponse({ status: 404, json: { detail: 'no such contest' } }));
    const err = await captureError(fetchClients());
    expect(err).to.be.instanceOf(Error);
    expect(err).to.not.be.instanceOf(VigilOfflineError);
    expect((err as Error).message).to.equal('Vigil GET /api/clients: 404 no such contest');
  });

  it('flags a network failure on the api call and clears the cached token', async () => {
    stubVigilFetch(() => {
      throw new TypeError('unreachable');
    });
    const err = await captureError(fetchClients());
    expect((err as VigilOfflineError).reason).to.equal('network');
    expect((err as VigilOfflineError).detail).to.equal('请求失败');
    expect(getCachedVigilBaseUrl()).to.equal(null);
  });
});

describe('payload shaping', () => {
  it('requests only the given contest and preserves timestamp ties on event page boundaries', async () => {
    const stamp = '2026-01-01T09:10:01.123456';
    const rows = Array.from({ length: 101 }, (_, i) => ({ event_id: String(200 - i), last_seen_at: stamp }));
    const fn = stubVigilFetch((url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/api/exam-sessions') {
        expect(searchParams.get('oj_contest_id')).toBe('a/b');
        return mockResponse({ json: [] });
      }
      expect(pathname).toBe('/api/admin/vigil/proctor/contests/a%2Fb/events');
      expect(searchParams.get('limit')).toBe('101');
      if (!searchParams.has('beforeId')) return mockResponse({ json: rows });
      expect(searchParams.get('beforeId')).toBe('101');
      expect(searchParams.get('beforeLastTs')).toBe(stamp);
      return mockResponse({ json: rows.slice(100) });
    });
    await fetchExamSessions('a/b');
    const page = await listContestEvents('a/b');
    expect(page.items).toHaveLength(100);
    const last = await listContestEvents('a/b', page.next);
    expect(last.next).toBeUndefined();
    expect(last.items).toEqual(rows.slice(100));
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('loads all pending approvals for the selected contest before recent decisions', async () => {
    const first = Array.from({ length: 200 }, (_, i) => ({ id: `request-${i}`, status: 'pending' }));
    const fn = stubVigilFetch((url) => {
      const query = new URL(url).searchParams;
      expect(query.get('contestId')).toBe('a/b');
      if (query.get('status') === 'resolved') return mockResponse({ json: [{ id: 'request-0', status: 'approved' }] });
      expect(query.get('status')).toBe('pending');
      const cursor = query.get('beforeId');
      if (cursor === null) return mockResponse({ json: first });
      expect(cursor).toBe('request-199');
      return mockResponse({ json: [{ id: 'oldest', status: 'pending' }] });
    });
    const approvals = await fetchApprovals('a/b');
    expect(fn).toHaveBeenCalledTimes(4);
    expect(approvals).toHaveLength(201);
    expect(approvals.at(-2)?.id).toBe('oldest');
    expect(approvals.at(-1)).toEqual({ id: 'request-0', status: 'approved' });
  });

  it('keeps the counter on the pending queue and fails on a repeated page', async () => {
    const fn = stubVigilFetch(() => mockResponse({ json: [] }));
    await fetchApprovals('a', false);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[1][0]).toBe(`${BASE_URL}/api/approvals?status=pending&contestId=a`);
    stubVigilFetch(() => mockResponse({ json: Array.from({ length: 200 }, (_, i) => ({ id: String(i) })) }));
    await expect(fetchApprovals('a', false)).rejects.toThrow('审批列表分页未推进');
  });

  it('records the reviewer for both decisions', async () => {
    const fn = stubVigilFetch(() => mockResponse({ json: { ok: true } }));
    await approveRequest('known', false, 12);
    await rejectRequest('wrong', '核对失败', 13);
    expect(JSON.parse(String(fn.mock.calls[1][1]?.body))).toEqual({ asTemporary: false, reviewerOjUserId: 12 });
    expect(JSON.parse(String(fn.mock.calls[2][1]?.body))).toEqual({ reason: '核对失败', reviewerOjUserId: 13 });
  });

  it('posts the approval decision as a json body', async () => {
    const fn = stubVigilFetch(() => mockResponse({ json: { ok: true } }));
    await approveRequest('a1', true);
    const [url, init] = fn.mock.calls[1];
    expect(url).to.equal(`${BASE_URL}/api/approvals/a1/approve`);
    expect(init?.method).to.equal('POST');
    expect(JSON.parse(String(init?.body))).to.deep.equal({ asTemporary: true });
  });

  it('url-encodes the session id and ships reason + proctor uid on invalidate', async () => {
    const fn = stubVigilFetch(() => mockResponse({ json: { ok: true } }));
    await invalidateExamSession('s 1', 'cheating', 42);
    const [url, init] = fn.mock.calls[1];
    expect(url).to.equal(`${BASE_URL}/api/exam-sessions/s%201/invalidate`);
    expect(JSON.parse(String(init?.body))).to.deep.equal({ reason: 'cheating', proctorOjUserId: 42 });
  });

  it('builds the student-list query from the provided params only', async () => {
    const audienceCounts = { all: 37, online: 31, anomaly: 2 };
    const fn = stubVigilFetch(() => mockResponse({ json: { items: [], page: 2, pageSize: 45, total: 0, counters: {}, audienceCounts } }));
    const list = await listContestStudents('c/1', { page: 2, pageSize: 45, status: 'anomaly,offline', q: '张三', sort: 'name' });
    expect(list.audienceCounts).toEqual(audienceCounts);
    const url = new URL(String(fn.mock.calls[1][0]));
    expect(url.pathname).to.equal('/api/admin/vigil/proctor/contests/c%2F1/students');
    expect(Object.fromEntries(url.searchParams)).to.deep.equal({
      page: '2',
      page_size: '45',
      status: 'anomaly,offline',
      q: '张三',
      sort: 'name',
    });
  });

  it.each([{ pending: -1 }, { pending: 1 }, { reportedAt: 'yesterday' }, { reviewSince: '2026-11-19T04:30:00.000Z' }])(
    'rejects inconsistent evidence inventory %j', async (patch) => {
      const evidence = {
        pending: 0, oldestAt: null, reportedAt: '2026-11-19T04:30:00.000Z', gapCount: 1,
        lowSpace: false, reviewSince: null, reviewUntil: null, ...patch,
      };
      stubVigilFetch(() => mockResponse({ json: { items: [{ evidence }], audienceCounts: { all: 1, online: 1, anomaly: 0 } } }));
      await expect(listContestStudents('c1')).rejects.toThrow('证据上传状态无效');
    },
  );

  it('omits the query string entirely when no list params are set', async () => {
    const fn = stubVigilFetch(() => mockResponse({
      json: { items: [], page: 1, pageSize: 30, total: 0, counters: {}, audienceCounts: { all: 0, online: 0, anomaly: 0 } },
    }));
    await listContestStudents('c1');
    expect(String(fn.mock.calls[1][0])).to.equal(`${BASE_URL}/api/admin/vigil/proctor/contests/c1/students`);
  });

  it.each([undefined, { all: 5, online: 6, anomaly: 1 }])('does not use filtered counters as the whole audience %j', async (audienceCounts) => {
    stubVigilFetch(() => mockResponse({ json: { counters: { total: 20, online: 16, anomaly: 2 }, audienceCounts } }));
    await expect(listContestStudents('c1')).rejects.toThrow('本场群发人数无效');
  });

  it('preserves skipped_targets for locked targets and rejects malformed skipped_targets', async () => {
    stubVigilFetch(() => mockResponse({
      json: {
        command_ids: ['cmd-1'],
        targets: ['m1'],
        pushed: ['m1'],
        offline: [],
        failed: [],
        unknown: [],
        skipped: 0,
        skipped_targets: [{ machine_id: 'm2', reason: 'target_screen_locked' }],
      },
    }));
    const res = await sendProctorCommandV2({
      contestId: 'c1',
      audienceFilter: 'all',
      command: 'show_message',
      payload: { severity: 'critical', body: 'hi' },
    });
    expect(res.skipped_targets).to.deep.equal([{ machine_id: 'm2', reason: 'target_screen_locked' }]);

    stubVigilFetch(() => mockResponse({
      json: {
        command_ids: [],
        targets: [],
        pushed: [],
        offline: [],
        failed: [],
        unknown: [],
        skipped: 0,
        skipped_targets: [{ machine_id: '' }],
      },
    }));
    await expect(
      sendProctorCommandV2({ contestId: 'c1', audienceFilter: 'all', command: 'show_message' }),
    ).rejects.toThrow('跳过目标格式无效');
  });

  it('accounts for skipped_targets on retryCommandIds without double-counting skipped (T12-D-04)', async () => {
    stubVigilFetch(() => mockResponse({
      json: {
        command_ids: [],
        targets: [],
        pushed: [],
        offline: [],
        failed: [],
        unknown: [],
        skipped: 0,
        skipped_targets: [{ machine_id: 'm2', reason: 'target_screen_locked' }],
      },
    }));
    const res = await sendProctorCommandV2({
      contestId: 'c1',
      retryCommandIds: ['cmd-2'],
      command: 'show_message',
      payload: { severity: 'critical', body: 'hi' },
    });
    expect(res.skipped).to.equal(0);
    expect(res.skipped_targets).to.deep.equal([{ machine_id: 'm2', reason: 'target_screen_locked' }]);
  });
});

describe('recording download + delete', () => {
  it('exchanges a download token and assembles the final signed url', async () => {
    const fn = stubVigilFetch(() =>
      mockResponse({
        json: { dl: 'd l', expiresAt: 'later', href: '/recordings/download/abc', count: 1, totalBytes: 10 },
      }),
    );
    const url = await requestRecordingDownload('c1', { recordingId: 'r1' }, { uid: 1, displayName: 'op' });
    expect(url).to.equal(`${BASE_URL}/api/admin/vigil/proctor/recordings/download/abc?dl=d%20l`);
    const [tokenUrl, init] = fn.mock.calls[1];
    expect(tokenUrl).to.equal(`${BASE_URL}/api/admin/vigil/proctor/contests/c1/download-token`);
    expect(JSON.parse(String(init?.body))).to.deep.equal({ recordingId: 'r1', actor: { uid: 1, displayName: 'op' } });
  });

  it('previews a delete through the oj-side proxy with scope params', async () => {
    const preview = { intent: 'i1', expiresAt: 'later', scope: 'student', contestTitle: 't', count: 2, totalBytes: 5 };
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => mockResponse({ json: preview }));
    vi.stubGlobal('fetch', fn);
    const result = await previewRecordingDelete({ cid: 'c1', ojUserId: 9, examSessionId: 's1', recordingId: 'r1' });
    expect(result).to.deep.equal(preview);
    const url = new URL(String(fn.mock.calls[0][0]), 'http://oj.local');
    expect(url.pathname).to.equal('/api/admin/vigil/recordings/delete-preview');
    expect(Object.fromEntries(url.searchParams)).to.deep.equal({ cid: 'c1', ojUserId: '9', examSessionId: 's1', recordingId: 'r1' });
    expect((fn.mock.calls[0][1]?.headers as Record<string, string>).Accept).to.equal('application/json');
  });

  it('presents a failed preview through the canonical OJ error envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => mockResponse({ status: 403, json: canonicalError(403, '无权删除该录像。') })),
    );
    const err = await captureError(previewRecordingDelete({ cid: 'c1' }));
    expect((err as Error).message).to.equal('无权删除该录像。');
  });

  it('executes a delete as a form post with intent and optional confirm title', async () => {
    const outcome = { ok: true, deleted: 1, missing: 0, failures: [] };
    const fn = vi.fn(async (_url: string, _init?: RequestInit) => mockResponse({ json: outcome }));
    vi.stubGlobal('fetch', fn);
    const result = await executeRecordingDelete({ cid: 'c1', recordingId: 'r1' }, 'i1', 'final exam');
    expect(result).to.deep.equal(outcome);
    const [url, init] = fn.mock.calls[0];
    expect(url).to.equal('/api/admin/vigil/recordings/delete');
    expect(init?.method).to.equal('POST');
    expect((init?.headers as Record<string, string>).Accept).to.equal('application/json');
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).to.deep.equal({
      cid: 'c1',
      intent: 'i1',
      recordingId: 'r1',
      confirmTitle: 'final exam',
    });
  });
});

describe('stream and screenshot url builders', () => {
  it('omits deleted legacy dead exports from vigil-api', () => {
    expect('listStudentScreenshots' in vigilApi).to.equal(false);
    expect('listContestAudit' in vigilApi).to.equal(false);
    expect('buildHlsStreamUrl' in vigilApi).to.equal(false);
    expect('buildFlvStreamUrl' in vigilApi).to.equal(false);
  });

  it('builds recording playback urls safely', () => {
    expect(buildRecordingUrl('seg-1.mp4')).to.equal('/vigil-hls/recordings/seg-1.mp4');
    expect(recordingPlaybackUrl({ filename: 'seg-1.mp4', url: '/vigil-hls/recordings/seg-1.mp4' }))
      .to.equal('/vigil-hls/recordings/seg-1.mp4');
    expect(recordingPlaybackUrl({
      filename: 'seg-1.mp4',
      url: 'http://10.2.2.2:8080/recordings/seg-1.mp4',
    })).to.equal('http://10.2.2.2:8080/recordings/seg-1.mp4');
    expect(recordingPlaybackUrl({ filename: 'seg-1.mp4', url: 'javascript:alert(1)' }))
      .to.equal('/vigil-hls/recordings/seg-1.mp4');
    expect(recordingPlaybackUrl({ filename: 'seg-1.mp4', url: 'file:///tmp/seg-1.mp4' }))
      .to.equal('/vigil-hls/recordings/seg-1.mp4');
  });

  it('uses real Vigil /api/screenshots/{sid}/{thumbnail,image} routes and appends token for full image', async () => {
    expect(vigilThumbUrl('s/1')).to.equal('/api/screenshots/s%2F1/thumbnail');
    expect(vigilScreenshotUrl('s1')).to.equal('/api/screenshots/s1/image');
    stubVigilFetch();
    await ensureVigilToken();
    expect(vigilThumbUrl('s1')).to.equal(`${BASE_URL}/api/screenshots/s1/thumbnail`);
    expect(vigilScreenshotUrl('s1')).to.equal(`${BASE_URL}/api/screenshots/s1/image?token=tk-1`);
  });
});

describe('recordingBelongsToStudent', () => {
  const recording = { uid: 5, machineId: 'shared', examSessionId: 'sess-1' } as VigilRecording;

  it('matches on uid whenever the card has one', () => {
    const student = { uid: 5, machineId: 'other', examSessionId: 'other' } as VigilStudentCard;
    expect(recordingBelongsToStudent(recording, student)).to.equal(true);
    expect(recordingBelongsToStudent(recording, { uid: 6, machineId: 'shared', examSessionId: 'sess-1' } as VigilStudentCard)).to.equal(false);
  });

  it('falls back to the exam session for unknown students', () => {
    const student = { machineId: 'shared', examSessionId: 'sess-1' } as VigilStudentCard;
    expect(recordingBelongsToStudent(recording, student)).to.equal(true);
    expect(recordingBelongsToStudent({ ...recording, examSessionId: 'sess-2' } as VigilRecording, student)).to.equal(false);
  });
});

describe('browser download helpers', () => {
  it('throws a friendly error when the popup is blocked', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    expect(() => prepareBrowserDownload()).to.throw('浏览器阻止了下载窗口');
    open.mockRestore();
  });

  it('detaches the opener and navigates the prepared window', () => {
    const replace = vi.fn();
    const fakeWindow = {
      opener: {},
      document: { title: '', body: { textContent: '' } },
      location: { replace },
    } as unknown as Window;
    const open = vi.spyOn(window, 'open').mockReturnValue(fakeWindow);
    const target = prepareBrowserDownload();
    expect(target).to.equal(fakeWindow);
    expect(target.opener).to.equal(null);
    expect(target.document.title).to.equal('录像下载');
    startBrowserDownload('http://x/dl', target);
    expect(replace).toHaveBeenCalledWith('http://x/dl');
    open.mockRestore();
  });
});

describe('student_control_update WS parsing and monotonic card updates', () => {
  it('parses valid student_control_update payloads and rejects unrelated or malformed messages', () => {
    expect(vigilApi.parseVigilStudentControlUpdate({ type: 'student_status_update' })).to.equal(null);
    expect(vigilApi.parseVigilStudentControlUpdate({ type: 'student_control_update', contestId: 'c1', uid: -1 })).to.equal(null);

    const parsed = vigilApi.parseVigilStudentControlUpdate({
      type: 'student_control_update',
      contestId: 'c1',
      machineId: 'm1',
      examSessionId: 's1',
      uid: 42,
      personalEndAt: '2026-12-25T03:30:00.000Z',
      baseEndAt: '2026-12-25T03:00:00.000Z',
      answerPaused: true,
      controlVersion: 4,
      roundNo: 1,
      roundCloseReason: null,
      seatLabel: 'A01',
      deadlineSyncStatus: 'synced',
      deadlineSyncError: null,
      expectedControlVersion: 4,
      finishPending: false,
      clientConfirmed: false,
    });
    expect(parsed).to.not.equal(null);
    expect(parsed?.controlVersion).to.equal(4);
    expect(parsed?.answerPaused).to.equal(true);
    expect(parsed?.clientConfirmed).to.equal(false);
  });

  it('updates matching student card monotonically by controlVersion and respects examSessionId binding', () => {
    const baseCard: VigilStudentCard = {
      machineId: 'm1',
      examSessionId: 's1',
      uid: 42,
      name: '张三',
      studentId: '2026001',
      status: 'online',
      eventCount: 0,
      controlVersion: 3,
      answerPaused: false,
      personalEndAt: '2026-12-25T03:20:00.000Z',
      baseEndAt: '2026-12-25T03:00:00.000Z',
      clientConfirmed: false,
    };

    // Stale controlVersion (2 < 3) must be ignored
    const stale = vigilApi.parseVigilStudentControlUpdate({
      type: 'student_control_update',
      contestId: 'c1',
      machineId: 'm1',
      examSessionId: 's1',
      uid: 42,
      personalEndAt: '2026-12-25T03:05:00.000Z',
      answerPaused: true,
      controlVersion: 2,
      deadlineSyncStatus: 'synced',
      clientConfirmed: false,
    })!;
    expect(vigilApi.applyStudentControlUpdateToCard(baseCard, stale)).to.equal(baseCard);

    // Mismatched examSessionId must not overwrite the card
    const wrongSession = vigilApi.parseVigilStudentControlUpdate({
      type: 'student_control_update',
      contestId: 'c1',
      machineId: 'm1',
      examSessionId: 's-other',
      uid: 42,
      personalEndAt: '2026-12-25T04:00:00.000Z',
      answerPaused: true,
      controlVersion: 5,
      deadlineSyncStatus: 'synced',
      clientConfirmed: false,
    })!;
    expect(vigilApi.applyStudentControlUpdateToCard(baseCard, wrongSession)).to.equal(baseCard);

    // Newer matching update applies cleanly and keeps clientConfirmed=false
    const fresh = vigilApi.parseVigilStudentControlUpdate({
      type: 'student_control_update',
      contestId: 'c1',
      machineId: 'm1',
      examSessionId: 's1',
      uid: 42,
      personalEndAt: '2026-12-25T03:45:00.000Z',
      baseEndAt: '2026-12-25T03:00:00.000Z',
      answerPaused: true,
      controlVersion: 4,
      roundNo: 1,
      seatLabel: 'B02',
      deadlineSyncStatus: 'pending',
      clientConfirmed: false,
    })!;
    const updated = vigilApi.applyStudentControlUpdateToCard(baseCard, fresh);
    expect(updated.controlVersion).to.equal(4);
    expect(updated.answerPaused).to.equal(true);
    expect(updated.personalEndAt).to.equal('2026-12-25T03:45:00.000Z');
    expect(updated.seatLabel).to.equal('B02');
    expect(updated.deadlineSyncStatus).to.equal('pending');
    expect(updated.clientConfirmed).to.equal(false);
  });

  it('merges OJ student-controls projection monotonically with vigilSync and preserves clientConfirmed=false', () => {
    const baseCard: VigilStudentCard = {
      machineId: 'm1',
      examSessionId: 's1',
      uid: 42,
      name: '张三',
      studentId: '2026001',
      status: 'online',
      eventCount: 0,
      controlVersion: 2,
      answerPaused: false,
    };

    // Older projection (v1 < v2) ignored
    expect(vigilApi.applyStudentControlProjectionToCard(baseCard, {
      uid: 42,
      effectiveDeadlineAt: '2026-12-25T03:00:00.000Z',
      baseDeadlineAt: '2026-12-25T03:00:00.000Z',
      paused: true,
      controlVersion: 1,
      roundNo: 1,
      closeReason: null,
    })).to.equal(baseCard);

    // Newer projection (v3 >= v2) updates card + vigilSync
    const merged = vigilApi.applyStudentControlProjectionToCard(baseCard, {
      uid: 42,
      effectiveDeadlineAt: '2026-12-25T03:30:00.000Z',
      baseDeadlineAt: '2026-12-25T03:00:00.000Z',
      paused: true,
      controlVersion: 3,
      roundNo: 1,
      closeReason: null,
      seatLabel: 'A05',
      classroomName: '东楼 301',
      vigilSync: {
        syncStatus: 'synced',
        stage: 'synced',
        expectedControlVersion: 3,
        clientConfirmed: false,
        errorReason: null,
      },
    });
    expect(merged.controlVersion).to.equal(3);
    expect(merged.answerPaused).to.equal(true);
    expect(merged.seatLabel).to.equal('A05');
    expect(merged.classroomName).to.equal('东楼 301');
    expect(merged.vigilSync?.syncStatus).to.equal('synced');
    expect(merged.vigilSync?.clientConfirmed).to.equal(false);
    expect(merged.clientConfirmed).to.equal(false);
  });

  it('merges Vigil listContestStudents response monotonically without clobbering newer OJ projections or WS updates (P0 #113)', () => {
    const prevResp = {
      page: 1,
      pageSize: 30,
      total: 2,
      audienceCounts: { all: 2, online: 2, anomaly: 0 },
      counters: { online: 2, anomaly: 0, offline: 0, disconnected: 0, locked: 0, ended: 0, total: 2 },
      items: [
        {
          machineId: 'm1',
          examSessionId: 's1',
          uid: 42,
          name: '张三',
          studentId: '2026001',
          status: 'online' as const,
          eventCount: 0,
          examSeconds: 600,
          controlVersion: 3,
          answerPaused: true,
          personalEndAt: '2026-12-25T03:30:00.000Z',
          baseEndAt: '2026-12-25T03:00:00.000Z',
          classroomName: '东楼 301',
          seatLabel: 'A05',
          deadlineSyncStatus: 'failed' as const,
          deadlineSyncError: 'vigil_offline',
          expectedControlVersion: 3,
          clientConfirmed: false,
          vigilSync: {
            syncStatus: 'failed' as const,
            stage: 'vigil_sync_failed' as const,
            expectedControlVersion: 3,
            clientConfirmed: false,
            errorReason: 'vigil_offline',
          },
        },
        {
          machineId: 'm2',
          examSessionId: 's-old',
          uid: 50,
          name: '旧机学生',
          studentId: '2026050',
          status: 'online' as const,
          eventCount: 0,
          controlVersion: 5,
          answerPaused: true,
          personalEndAt: '2026-12-25T04:00:00.000Z',
        },
      ],
    };

    const cachedProjections = {
      42: {
        uid: 42,
        effectiveDeadlineAt: '2026-12-25T03:30:00.000Z',
        baseDeadlineAt: '2026-12-25T03:00:00.000Z',
        paused: true,
        controlVersion: 3,
        roundNo: 1,
        closeReason: null,
        seatLabel: 'A05',
        classroomName: '东楼 301',
        vigilSync: {
          syncStatus: 'failed' as const,
          stage: 'vigil_sync_failed' as const,
          expectedControlVersion: 3,
          clientConfirmed: false,
          errorReason: 'vigil_offline',
        },
      },
    };

    // Slower Vigil list response returns stale v2 for m1 (without vigilSync/classroomName) and new student on m2
    const incomingResp = {
      page: 1,
      pageSize: 30,
      total: 2,
      audienceCounts: { all: 2, online: 2, anomaly: 1 },
      counters: { online: 2, anomaly: 1, offline: 0, disconnected: 0, locked: 0, ended: 0, total: 2 },
      items: [
        {
          machineId: 'm1',
          examSessionId: 's1',
          uid: 42,
          name: '张三',
          studentId: '2026001',
          status: 'anomaly' as const,
          eventCount: 1,
          examSeconds: 660,
          controlVersion: 2,
          answerPaused: false,
          personalEndAt: '2026-12-25T03:00:00.000Z',
          baseEndAt: '2026-12-25T03:00:00.000Z',
        },
        {
          machineId: 'm2',
          examSessionId: 's-new',
          uid: 99,
          name: '换人后新考生',
          studentId: '2026099',
          status: 'online' as const,
          eventCount: 0,
          controlVersion: 0,
          answerPaused: false,
        },
      ],
    };

    const merged = vigilApi.mergeMonotonicStudentListResponse(incomingResp, prevResp, cachedProjections);
    const card1 = merged.items[0];
    const card2 = merged.items[1];

    // Card 1 takes fresh Vigil telemetry (status/eventCount/examSeconds) but preserves newer v3 OJ control & vigilSync!
    expect(card1.status).to.equal('anomaly');
    expect(card1.eventCount).to.equal(1);
    expect(card1.examSeconds).to.equal(660);
    expect(card1.controlVersion).to.equal(3);
    expect(card1.answerPaused).to.equal(true);
    expect(card1.personalEndAt).to.equal('2026-12-25T03:30:00.000Z');
    expect(card1.classroomName).to.equal('东楼 301');
    expect(card1.seatLabel).to.equal('A05');
    expect(card1.deadlineSyncStatus).to.equal('failed');
    expect(card1.vigilSync?.syncStatus).to.equal('failed');

    // Card 2 switched to a new student/session on the same machine -> MUST NOT inherit uid 50's old controlVersion/paused!
    expect(card2.uid).to.equal(99);
    expect(card2.controlVersion).to.equal(0);
    expect(card2.answerPaused).to.equal(false);
    expect(card2.personalEndAt).to.equal(undefined);
  });

  it('parses network_window_update and applies terminal confirmation + oldEndpointReleasePending monotonically (LINK.3)', () => {
    const parsed = vigilApi.parseVigilNetworkWindowUpdate({
      type: 'network_window_update',
      contestId: '64b000000000000000000099',
      machineId: 'ep-18',
      endpointId: 'ep-18',
      activityId: 'exam-event:64b000000000000000000088',
      desiredOperation: 'adjust',
      executionStatus: 'applied',
      clientConfirmed: true,
      desiredWindowRevision: 2,
      confirmedWindowRevision: 2,
      baseHardEndAt: '2026-12-28T02:00:00.000Z',
      desiredHardEndAt: '2026-12-28T02:20:00.000Z',
      confirmedLockUntil: '2026-12-28T02:20:00.000Z',
      failureReason: null,
      retryCount: 1,
      alertSuppressedCount: 0,
      isAlert: false,
      affectedUids: [42],
    });
    expect(parsed).to.not.equal(null);
    expect(parsed!.executionStatus).to.equal('applied');
    expect(parsed!.clientConfirmed).to.equal(true);
    expect(parsed!.desiredWindowRevision).to.equal(2);
    expect(parsed!.affectedUids).to.deep.equal([42]);

    // Reject malformed messages
    expect(vigilApi.parseVigilNetworkWindowUpdate({ type: 'network_window_update', contestId: '' })).to.equal(null);
    expect(vigilApi.parseVigilNetworkWindowUpdate({ type: 'other' })).to.equal(null);

    const cardEp18: VigilStudentCard = {
      machineId: 'ep-18',
      examSessionId: 'sess-18',
      uid: 42,
      name: '甲同学',
      studentId: 'S001',
      status: 'online',
      eventCount: 0,
      networkWindowStatus: 'sent',
      networkWindowRevision: 2,
      networkClientConfirmed: false,
      oldEndpointReleasePending: false,
    };

    const appliedCard = vigilApi.applyNetworkWindowUpdateToCard(cardEp18, parsed!);
    expect(appliedCard.networkWindowStatus).to.equal('applied');
    expect(appliedCard.networkClientConfirmed).to.equal(true);
    expect(appliedCard.networkConfirmedLockUntil).to.equal('2026-12-28T02:20:00.000Z');
    expect(appliedCard.networkFailureReason).to.equal(null);

    // Older desiredWindowRevision (1 < 2) MUST NOT overwrite newer revision 2!
    const staleUpdate = vigilApi.parseVigilNetworkWindowUpdate({
      type: 'network_window_update',
      contestId: '64b000000000000000000099',
      machineId: 'ep-18',
      endpointId: 'ep-18',
      activityId: 'exam-event:64b000000000000000000088',
      desiredOperation: 'adjust',
      executionStatus: 'failed',
      clientConfirmed: false,
      desiredWindowRevision: 1,
      confirmedWindowRevision: 0,
      desiredHardEndAt: '2026-12-28T02:20:00.000Z',
      confirmedLockUntil: null,
      failureReason: 'endpoint_offline',
      affectedUids: [42],
    })!;
    const afterStale = vigilApi.applyNetworkWindowUpdateToCard(appliedCard, staleUpdate);
    expect(afterStale.networkWindowStatus).to.equal('applied');
    expect(afterStale.networkClientConfirmed).to.equal(true);

    // A14: Old machine ep-12 broadcasts awaiting_release with affectedUids=[42] -> sets oldEndpointReleasePending on ep-18!
    const oldPendingUpdate = vigilApi.parseVigilNetworkWindowUpdate({
      type: 'network_window_update',
      contestId: '64b000000000000000000099',
      machineId: 'ep-12',
      endpointId: 'ep-12',
      activityId: 'exam-event:64b000000000000000000088',
      desiredOperation: 'release',
      executionStatus: 'awaiting_release',
      clientConfirmed: false,
      desiredWindowRevision: 2,
      confirmedWindowRevision: 1,
      desiredHardEndAt: '2026-12-28T02:00:00.000Z',
      confirmedLockUntil: '2026-12-28T02:20:00.000Z',
      failureReason: 'endpoint_offline',
      affectedUids: [42],
    })!;
    const withOldPending = vigilApi.applyNetworkWindowUpdateToCard(appliedCard, oldPendingUpdate);
    expect(withOldPending.networkWindowStatus).to.equal('applied');
    expect(withOldPending.networkClientConfirmed).to.equal(true);
    expect(withOldPending.oldEndpointReleasePending).to.equal(true);
    expect(withOldPending.oldEndpointPendingMachines).to.deep.equal(['ep-12']);

    // When ep-12 later confirms released -> clears oldEndpointReleasePending without touching ep-18's applied status!
    const oldReleasedUpdate = vigilApi.parseVigilNetworkWindowUpdate({
      type: 'network_window_update',
      contestId: '64b000000000000000000099',
      machineId: 'ep-12',
      endpointId: 'ep-12',
      activityId: 'exam-event:64b000000000000000000088',
      desiredOperation: 'release',
      executionStatus: 'released',
      clientConfirmed: true,
      desiredWindowRevision: 2,
      confirmedWindowRevision: 2,
      desiredHardEndAt: '2026-12-28T02:00:00.000Z',
      confirmedLockUntil: '2026-12-28T02:00:00.000Z',
      failureReason: null,
      affectedUids: [42],
    })!;
    const afterOldCleared = vigilApi.applyNetworkWindowUpdateToCard(withOldPending, oldReleasedUpdate);
    expect(afterOldCleared.networkWindowStatus).to.equal('applied');
    expect(afterOldCleared.networkClientConfirmed).to.equal(true);
    expect(afterOldCleared.oldEndpointReleasePending).to.equal(false);
    expect(afterOldCleared.oldEndpointPendingMachines).to.deep.equal([]);
  });

  it('merges network window atomically by networkProjectionRevision so online drift degrades applied/true to failed/false without tearing (P1 #3)', () => {
    const confirmedCard: vigilApi.VigilStudentCard = {
      machineId: 'ep-18',
      examSessionId: 'ses-ep18',
      uid: 42,
      name: '甲同学',
      studentId: 'S0042',
      status: 'online',
      examSeconds: 300,
      eventCount: 0,
      networkWindowStatus: 'applied',
      networkDesiredLockUntil: '2026-12-28T02:20:00.000Z',
      networkConfirmedLockUntil: '2026-12-28T02:20:00.000Z',
      networkWindowRevision: 2,
      networkProjectionRevision: 2,
      networkClientConfirmed: true,
      networkFailureReason: null,
    };

    // Online policy drift at the SAME desiredWindowRevision=2 bumps networkProjectionRevision 2 -> 3
    // and degrades status='failed', clientConfirmed=false: MUST replace atomically!
    const driftedHttpCard: vigilApi.VigilStudentCard = {
      ...confirmedCard,
      networkWindowStatus: 'failed',
      networkConfirmedLockUntil: null,
      networkProjectionRevision: 3,
      networkClientConfirmed: false,
      networkFailureReason: 'endpoint_window_state_drifted',
    };
    const mergedAfterDrift = vigilApi.mergeMonotonicStudentListCard(driftedHttpCard, confirmedCard);
    expect(mergedAfterDrift.networkWindowStatus).to.equal('failed');
    expect(mergedAfterDrift.networkClientConfirmed).to.equal(false);
    expect(mergedAfterDrift.networkFailureReason).to.equal('endpoint_window_state_drifted');
    expect(mergedAfterDrift.networkProjectionRevision).to.equal(3);

    // Reverse: stale HTTP (desiredWindowRevision=2, networkProjectionRevision=1, sent/false)
    // racing behind confirmed WS (desiredWindowRevision=2, networkProjectionRevision=2, applied/true)
    // MUST keep applied/true atomically and NEVER produce torn status='sent' + clientConfirmed=true!
    const staleHttpCard: vigilApi.VigilStudentCard = {
      ...confirmedCard,
      networkWindowStatus: 'sent',
      networkConfirmedLockUntil: null,
      networkProjectionRevision: 1,
      networkClientConfirmed: false,
      networkFailureReason: null,
    };
    const mergedAfterStale = vigilApi.mergeMonotonicStudentListCard(staleHttpCard, confirmedCard);
    expect(mergedAfterStale.networkWindowStatus).to.equal('applied');
    expect(mergedAfterStale.networkClientConfirmed).to.equal(true);
    expect(mergedAfterStale.networkProjectionRevision).to.equal(2);

    // WS network_window_update also checks projectionRevision at equal desiredWindowRevision!
    const staleWs = vigilApi.parseVigilNetworkWindowUpdate({
      type: 'network_window_update',
      contestId: '64b000000000000000000099',
      machineId: 'ep-18',
      endpointId: 'ep-18',
      activityId: 'exam-event:64b000000000000000000088',
      desiredOperation: 'adjust',
      executionStatus: 'sent',
      clientConfirmed: false,
      desiredWindowRevision: 2,
      confirmedWindowRevision: 0,
      projectionRevision: 1,
      desiredHardEndAt: '2026-12-28T02:20:00.000Z',
      confirmedLockUntil: null,
      failureReason: null,
      affectedUids: [42],
    })!;
    expect(staleWs.projectionRevision).to.equal(1);
    const afterStaleWs = vigilApi.applyNetworkWindowUpdateToCard(confirmedCard, staleWs);
    expect(afterStaleWs.networkWindowStatus).to.equal('applied');
    expect(afterStaleWs.networkClientConfirmed).to.equal(true);
    expect(afterStaleWs.networkProjectionRevision).to.equal(2);
  });
});
