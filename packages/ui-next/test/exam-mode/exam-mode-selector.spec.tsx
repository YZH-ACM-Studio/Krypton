import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import {
  ExamModeHomePage,
  formatSelectErrorMessage,
  nextExamHomeBoundaryMs,
  parseExamHomeData,
} from '../../src/pages/exam-mode/index.tsx';

const BASE_ISO = '2026-10-18T08:55:00.000Z';
const TID_1 = '64b800000000000000000001';
const TID_2 = '64b800000000000000000002';
const TID_3 = '64b800000000000000000003';
const TID_4 = '64b800000000000000000004';
const TID_5 = '64b800000000000000000005';
const TID_6 = '64b800000000000000000006';

let restoreLocation = () => {};

function setLocation(pathname: string, search = ''): { assign: ReturnType<typeof vi.fn>; reload: ReturnType<typeof vi.fn> } {
  const original = window.location;
  const assign = vi.fn();
  const reload = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...original,
      origin: 'http://localhost',
      pathname,
      search,
      hash: '',
      href: `http://localhost${pathname}${search}`,
      assign,
      reload,
    },
  });
  restoreLocation = () => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  };
  return { assign, reload };
}

function makeHomeBootstrap(
  data: Record<string, unknown>,
  generatedAt = BASE_ISO,
): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    theme: 'light',
    generatedAt,
    locale: 'zh_CN',
    domain: { id: 'lab2', name: 'Lab2', bulletin: '', avatar: '' },
    user: {
      id: 42,
      name: 'stu42',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'student',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
    },
    udict: {},
    urls: { home: '/', problemDetail: '/p/__PID__' } as KryptonBootstrap['urls'],
    page: {
      templateName: 'exam_mode_home.html',
      data: {
        user: { name: 'stu42', realName: '张三', studentId: '20260001' },
        isAdmin: false,
        hasClientSession: true,
        ...data,
      },
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flushMicrotasks();
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(BASE_ISO));
  setLocation('/d/lab2/exam-mode');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  restoreLocation();
  restoreLocation = () => {};
  vi.useRealTimers();
});

describe('exam-mode home selector states, scheduleClockTarget, select and polling', () => {
  it('distinguishes current-bound, continuing, live, waiting_room, finished(hand-in), and ended cards and blocks clicks on finished exams', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          currentContestId: TID_1,
          exams: [
            {
              _id: TID_1,
              docId: TID_1,
              title: '数据结构期末考',
              rule: 'exam',
              beginAt: '2026-10-18T08:00:00.000Z',
              endAt: '2026-10-18T10:00:00.000Z',
              personalEndAt: '2026-10-18T10:20:00.000Z',
              lockdownMode: true,
              networkLockdownMode: true,
              pids: [101, 102],
              attended: true,
              isClientFinished: false,
              inWindow: true,
              entryReady: true,
              isCurrentBound: true,
            },
            {
              _id: TID_2,
              docId: TID_2,
              title: '离散数学上机',
              rule: 'acm',
              beginAt: '2026-10-18T08:30:00.000Z',
              endAt: '2026-10-18T10:30:00.000Z',
              pids: [201],
              attended: true,
              isClientFinished: false,
              inWindow: true,
              entryReady: true,
              isCurrentBound: false,
            },
            {
              _id: TID_3,
              docId: TID_3,
              title: '算法设计测验',
              rule: 'ioi',
              beginAt: '2026-10-18T08:40:00.000Z',
              endAt: '2026-10-18T11:00:00.000Z',
              approvalMode: 'strict',
              pids: [301, 302, 303],
              attended: false,
              isClientFinished: false,
              inWindow: true,
              entryReady: true,
              isCurrentBound: false,
            },
            {
              _id: TID_4,
              docId: TID_4,
              title: '操作系统候考场',
              rule: 'exam',
              beginAt: '2026-10-18T09:10:00.000Z',
              endAt: '2026-10-18T11:10:00.000Z',
              pids: [401],
              attended: false,
              isClientFinished: false,
              inWindow: false,
              entryReady: true,
              isCurrentBound: false,
            },
            {
              _id: TID_5,
              docId: TID_5,
              title: '已交卷测验',
              rule: 'exam',
              beginAt: '2026-10-18T08:00:00.000Z',
              endAt: '2026-10-18T10:00:00.000Z',
              pids: [501],
              attended: true,
              isClientFinished: true,
              inWindow: true,
              entryReady: true,
              isCurrentBound: false,
            },
            {
              _id: TID_6,
              docId: TID_6,
              title: '昨日已结束考试',
              rule: 'oi',
              beginAt: '2026-10-17T08:00:00.000Z',
              endAt: '2026-10-17T10:00:00.000Z',
              pids: [601],
              attended: false,
              isClientFinished: false,
              inWindow: false,
              entryReady: false,
              isCurrentBound: false,
            },
          ],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('当前有 4 场考试可进入')).toBeInTheDocument();

    const card1 = screen.getByText('数据结构期末考').closest('[data-slot="panel"]')!;
    expect(within(card1 as HTMLElement).getByText('当前已进入')).toBeInTheDocument();
    expect(within(card1 as HTMLElement).getByText('屏幕锁定')).toBeInTheDocument();
    expect(within(card1 as HTMLElement).getByText('网络锁')).toBeInTheDocument();
    expect(within(card1 as HTMLElement).getByText('已延时')).toBeInTheDocument();
    expect(within(card1 as HTMLElement).getByRole('button', { name: /继续考试/ })).not.toBeDisabled();

    expect(screen.getByText('离散数学上机')).toBeInTheDocument();
    expect(screen.getByText('已参加')).toBeInTheDocument();

    expect(screen.getByText('算法设计测验')).toBeInTheDocument();
    expect(screen.getByText('人工审核')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /进入考试/ })).not.toBeDisabled();

    expect(screen.getByText('操作系统候考场')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /进入候考/ })).not.toBeDisabled();

    const handedInBtn = screen.getByRole('button', { name: /已交卷/ });
    expect(handedInBtn).toBeDisabled();
    const endedBtn = screen.getByRole('button', { name: /已结束/ });
    expect(endedBtn).toBeDisabled();

    fireEvent.click(handedInBtn);
    fireEvent.click(endedBtn);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses scheduleClockTarget (no polling setInterval) to reload at entryReadyAt, beginAt, and personalEndAt boundaries, with zero post-end reloads', async () => {
    const loc = setLocation('/d/lab2/exam-mode');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [
            {
              _id: TID_1,
              docId: TID_1,
              title: '编译原理期末考',
              beginAt: '2026-10-18T09:00:00.000Z',
              endAt: '2026-10-18T11:00:00.000Z',
              personalEndAt: '2026-10-18T11:15:00.000Z',
              entryReadyAt: '2026-10-18T08:58:00.000Z',
              pids: [1001],
              attended: false,
              isClientFinished: false,
              inWindow: false,
              entryReady: false,
              isCurrentBound: false,
            },
          ],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    // DateTime may subscribe to a 60s display ticker, but ExamModeHomePage itself must not start sub-minute polling intervals.
    const fastIntervals = setIntervalSpy.mock.calls.filter(([, delay]) => typeof delay === 'number' && delay < 60_000);
    expect(fastIntervals).toHaveLength(0);
    expect(screen.getByText('等待考试开始')).toBeInTheDocument();
    expect(screen.getByText('编译原理期末考')).toBeInTheDocument();

    // 1 second before entryReadyAt (08:57:59) -> no reload yet
    await advance(179_000);
    expect(loc.reload).not.toHaveBeenCalled();

    // Cross entryReadyAt (08:58:00) -> reload #1 & enters waiting_room
    await advance(1_000);
    expect(loc.reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /进入候考/ })).toBeInTheDocument();

    // Cross beginAt (09:00:00) -> reload #2 & enters live
    await advance(120_000);
    expect(loc.reload).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /进入考试/ })).toBeInTheDocument();

    // Cross nominal endAt (11:00:00) -> personalEndAt is 11:15:00 so NOT ended yet
    await advance(2 * 3600_000);
    expect(loc.reload).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /进入考试/ })).toBeInTheDocument();

    // Cross personalEndAt (11:15:00) -> reload #3 & transitions to finished with no further boundary reloads
    await advance(15 * 60_000);
    expect(loc.reload).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: /已结束/ })).toBeDisabled();
    await advance(60 * 60_000);
    expect(loc.reload).toHaveBeenCalledTimes(3);
  });

  it('prevents double-click on POST /api/exam-mode/select, redirects on bound, and blocks external open redirects', async () => {
    const loc = setLocation('/d/lab2/exam-mode');
    let resolveFirst: ((res: Response) => void) | null = null;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () => new Promise<Response>((resolve) => { resolveFirst = resolve; }),
    );

    const view = render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [
            {
              _id: TID_1,
              docId: TID_1,
              title: '第一场考试',
              beginAt: '2026-10-18T08:00:00.000Z',
              endAt: '2026-10-18T11:00:00.000Z',
              pids: [1],
              attended: false,
              isClientFinished: false,
              inWindow: true,
              entryReady: true,
              isCurrentBound: false,
            },
            {
              _id: TID_2,
              docId: TID_2,
              title: '第二场考试',
              beginAt: '2026-10-18T08:00:00.000Z',
              endAt: '2026-10-18T11:00:00.000Z',
              pids: [2],
              attended: false,
              isClientFinished: false,
              inWindow: true,
              entryReady: true,
              isCurrentBound: false,
            },
          ],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    const buttons = screen.getAllByRole('button', { name: /进入考试/ });
    expect(buttons).toHaveLength(2);

    // Rapid double-click + clicking second card while in flight -> strictly ONE request
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('/d/lab2/api/exam-mode/select');
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({ tid: TID_1 });
    expect(buttons[0]).toBeDisabled();
    expect(buttons[1]).toBeDisabled();

    // Open-redirect attack payload -> safely falls back to domainPath('/exam-mode/' + tid)
    await act(async () => {
      resolveFirst!(jsonResponse({ ok: true, status: 'bound', tid: TID_1, redirect: 'https://evil.example/phish' }));
      await flushMicrotasks();
    });
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode/${TID_1}`);
    view.unmount();
  });

  it('handles pending_approval polling, transient retries, boundary-reload suppression, bound redirect, rejection, cancel, and missing requestId', async () => {
    const loc = setLocation('/d/lab2/exam-mode');
    const responses: Array<() => Promise<Response>> = [
      async () => jsonResponse({ ok: true, status: 'pending_approval', requestId: 'req-42', tid: TID_1 }),
      async () => jsonResponse({ ok: true, status: 'pending_approval', requestId: 'req-42', tid: TID_1 }),
      async () => { throw new TypeError('network down'); },
      async () => jsonResponse({ ok: true, status: 'bound', tid: TID_1, redirect: `/d/lab2/exam-mode/${TID_1}` }),
    ];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const next = responses.shift();
      if (!next) throw new Error('unexpected extra fetch');
      return next();
    });

    const view = render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [
            {
              _id: TID_1,
              docId: TID_1,
              title: '人工审核考试',
              approvalMode: 'strict',
              beginAt: '2026-10-18T08:00:00.000Z',
              endAt: '2026-10-18T08:55:02.000Z',
              pids: [10],
              attended: false,
              isClientFinished: false,
              inWindow: true,
              entryReady: true,
              isCurrentBound: false,
            },
          ],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /进入考试/ }));
      await flushMicrotasks();
    });
    expect(screen.getByText('正在等待监考教师审批')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /进入考试/ })).toBeDisabled();

    // Crossing exam boundary (2000ms) while pending_approval must NOT reload and wipe polling!
    await advance(2_000);
    expect(loc.reload).not.toHaveBeenCalled();

    // Poll 1 at 2500ms -> still pending
    await advance(500);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[1]?.[0])).toBe('/d/lab2/api/exam-mode/select-status?requestId=req-42');

    // Poll 2 at +2500ms -> transient network failure keeps waiting and surfaces warning
    await advance(2_500);
    expect(screen.getByText(/网络波动，正在自动重试查询审批状态/)).toBeInTheDocument();

    // Poll 3 at +2500ms -> bound -> redirects!
    await advance(2_500);
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode/${TID_1}`);
    view.unmount();

    // Rejection during polling -> clears banner and shows Chinese error (no English leak)
    fetchSpy.mockReset();
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 'pending_approval', requestId: 'req-99', tid: TID_1 }))
      .mockResolvedValueOnce(jsonResponse({ ok: false, status: 'rejected', reason: 'rejected_by_proctor', message: 'Denied by proctor' }));

    const rejectView = render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '人工审核考试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T10:00:00.000Z',
            pids: [10],
            attended: false,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /进入考试/ }));
      await flushMicrotasks();
    });
    await advance(2_500);
    expect(screen.queryByText('正在等待监考教师审批')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('监考教师已驳回你的入场申请');
    expect(screen.getByRole('alert')).not.toHaveTextContent('Denied by proctor');
    expect(screen.getByRole('button', { name: /进入考试/ })).not.toBeDisabled();
    rejectView.unmount();

    // Cancel waiting stops polling & missing requestId fails closed
    fetchSpy.mockReset();
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 'pending_approval', requestId: 'req-cancel', tid: TID_1 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 'pending_approval', tid: TID_1 }));

    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '人工审核考试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T10:00:00.000Z',
            pids: [10],
            attended: false,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /进入考试/ }));
      await flushMicrotasks();
    });
    fireEvent.click(screen.getByRole('button', { name: '取消等待' }));
    await advance(10_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Missing requestId fails closed without polling
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /进入考试/ }));
      await flushMicrotasks();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('审批请求编号缺失');
    expect(screen.queryByText('正在等待监考教师审批')).toBeNull();
  });

  it('handles takeover_required confirmation dialog, double-click prevention, cancellation, and error fallback', async () => {
    const loc = setLocation('/d/lab2/exam-mode');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        status: 'takeover_required',
        previousMachineId: 'LAB-A07',
        takeoverSessionId: 'sess-old-7',
        tid: TID_1,
      }))
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        status: 'takeover_required',
        previousMachineId: 'LAB-A07',
        takeoverSessionId: 'sess-old-7',
        tid: TID_1,
      }))
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        status: 'bound',
        tid: TID_1,
        redirect: `/exam-mode/${TID_1}`,
      }));

    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '团队赛接管测试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T11:00:00.000Z',
            pids: [101],
            attended: true,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    // First click -> opens takeover dialog, cancel closes without second request
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /继续考试/ }));
      await flushMicrotasks();
    });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('确认切换至当前机器继续考试')).toBeInTheDocument();
    expect(within(dialog).getByText('原登录机器：LAB-A07')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Second click -> opens dialog, rapid double-click on confirm sends ONLY ONE takeover POST
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /继续考试/ }));
      await flushMicrotasks();
    });
    const confirmBtn = within(screen.getByRole('dialog')).getByRole('button', { name: '确认接管并进入' });
    await act(async () => {
      fireEvent.click(confirmBtn);
      fireEvent.click(confirmBtn);
      await flushMicrotasks();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body))).toEqual({
      tid: TID_1,
      takeoverSessionId: 'sess-old-7',
    });
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode/${TID_1}`);
  });

  it('fails closed with Chinese errors on missing takeoverSessionId, HTTP 403/500, and malformed JSON', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 'takeover_required', tid: TID_1 }))
      .mockResolvedValueOnce(jsonResponse({ ok: false, status: 'rejected', reason: 'switch_endpoint_ineligible' }, 403))
      .mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 502 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));

    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '报错反例测试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T11:00:00.000Z',
            pids: [101],
            attended: false,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    const enterBtn = screen.getByRole('button', { name: /进入考试/ });

    // 1. Missing takeoverSessionId
    await act(async () => {
      fireEvent.click(enterBtn);
      await flushMicrotasks();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('缺少原会话信息');

    // 2. HTTP 403 rejected with English reason code
    await act(async () => {
      fireEvent.click(enterBtn);
      await flushMicrotasks();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('当前终端不符合本场考试准入或换机条件');

    // 3. HTTP 502 HTML non-JSON -> Hydro error presenter Chinese fallback
    await act(async () => {
      fireEvent.click(enterBtn);
      await flushMicrotasks();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('进入考试失败');

    // 4. Network error -> Chinese fallback & button unlocked for retry
    await act(async () => {
      fireEvent.click(enterBtn);
      await flushMicrotasks();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('进入考试失败');
    expect(enterBtn).not.toBeDisabled();
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('pure helpers parseExamHomeData, nextExamHomeBoundaryMs, and formatSelectErrorMessage handle edge inputs cleanly', () => {
    const empty = parseExamHomeData(null);
    expect(empty.exams).toEqual([]);
    expect(empty.isAdmin).toBe(false);
    expect(empty.hasClientSession).toBe(false);

    const parsed = parseExamHomeData({
      isAdmin: true,
      hasClientSession: true,
      currentContestId: TID_2,
      contests: [
        {
          _id: TID_2,
          title: '回退数组读取',
          beginAt: '2026-10-18T09:00:00.000Z',
          endAt: '2026-10-18T10:00:00.000Z',
          exclusive: true,
          pids: [1, 'bad', 2],
        },
      ],
    });
    expect(parsed.exams).toHaveLength(1);
    expect(parsed.exams[0]?.isCurrentBound).toBe(true);
    expect(parsed.exams[0]?.pids).toEqual([1, 2]);
    expect('exclusive' in (parsed.exams[0] as unknown as Record<string, unknown>)).toBe(false);

    const boundary = nextExamHomeBoundaryMs(parsed.exams, Date.parse('2026-10-18T08:50:00.000Z'));
    expect(boundary).toBe(Date.parse('2026-10-18T09:00:00.000Z'));
    expect(nextExamHomeBoundaryMs(parsed.exams, Date.parse('2026-10-18T10:00:00.000Z'))).toBeNull();

    expect(formatSelectErrorMessage('student_finished', 'Already finished')).toBe('你已完成本场考试交卷，无法再次进入。如需重进请联系监考老师重置。');
    expect(formatSelectErrorMessage('rejected', '监考老师备注：请核对证件')).toBe('监考老师备注：请核对证件');
    expect(formatSelectErrorMessage('unknown_code', 'Raw English error')).toBe('进入考试失败，请稍后重试或联系监考教师。');
    // Real backend/Vigil reason codes map to actionable Chinese even when server sends English message
    expect(formatSelectErrorMessage('switch_endpoint_ineligible', 'Not allowed')).toContain('准入或换机条件');
    expect(formatSelectErrorMessage('rejected_by_proctor', 'No seat')).toContain('监考教师已驳回');
    expect(formatSelectErrorMessage('request_not_found', 'Missing')).toContain('审批记录');
    expect(formatSelectErrorMessage('not_in_window', 'Too early')).toContain('入场时间');
    expect(formatSelectErrorMessage('student_finish_pending', 'Pending finish')).toContain('主动结束');
    expect(formatSelectErrorMessage('timed_out', 'Expired')).toContain('超时');
    expect(formatSelectErrorMessage('contest_not_in_client_login_window', 'Too early')).toContain('登录时间窗');
    expect(formatSelectErrorMessage('team_session_active_on_another_machine', 'Active elsewhere')).toContain('另一台机器');
    expect(formatSelectErrorMessage('temporary_user_contest_locked', 'Locked')).toContain('临时账号');
    expect(formatSelectErrorMessage('client_protocol_too_old', 'Upgrade')).toContain('版本过低');
    expect(formatSelectErrorMessage('session_rebind_failed', 'Failed')).toContain('会话绑定失败');
    expect(formatSelectErrorMessage('exam_network_lock_reconcile_failed', 'Failed')).toContain('网络锁同步失败');
  });

  it('retries HTTP 503 vigil_unavailable wrapped with status=rejected during approval polling, while terminating on non-transient 5xx reasons', async () => {
    const loc = setLocation('/d/lab2/exam-mode');
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 'pending_approval', requestId: 'req-503', tid: TID_1 }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: false, status: 'rejected', reason: 'vigil_unavailable', message: 'Upstream timeout' }, 503),
      )
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, status: 'bound', tid: TID_1, redirect: `/d/lab2/exam-mode/${TID_1}` }),
      );

    const retryView = render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '审批 503 重试测试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T11:00:00.000Z',
            pids: [10],
            attended: false,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /进入考试/ }));
      await flushMicrotasks();
    });
    expect(screen.getByText('正在等待监考教师审批')).toBeInTheDocument();

    // Poll 1 -> HTTP 503 vigil_unavailable must NOT abort polling!
    await advance(2_500);
    expect(screen.getByText('正在等待监考教师审批')).toBeInTheDocument();
    expect(screen.getByText(/监考服务暂时繁忙，正在自动重试查询审批状态/)).toBeInTheDocument();

    // Poll 2 -> bound succeeds and redirects!
    await advance(2_500);
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode/${TID_1}`);
    retryView.unmount();

    // Terminal 5xx (exam_network_lock_reconcile_failed) stops polling and surfaces exact Chinese error
    fetchSpy.mockReset();
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 'pending_approval', requestId: 'req-term', tid: TID_1 }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: false, status: 'rejected', reason: 'exam_network_lock_reconcile_failed' }, 503),
      );

    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '审批终态失败测试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T11:00:00.000Z',
            pids: [10],
            attended: false,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /进入考试/ }));
      await flushMicrotasks();
    });
    await advance(2_500);
    expect(screen.queryByText('正在等待监考教师审批')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('单机网络锁同步失败');
    await advance(5_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('does not label personalEndAt < endAt as 已延时 or prematurely finish timed exams before endAt', async () => {
    const loc = setLocation('/d/lab2/exam-mode');
    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '限时可重考测试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T12:00:00.000Z',
            personalEndAt: '2026-10-18T10:10:00.000Z',
            pids: [101],
            attended: true,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    expect(screen.queryByText('已延时')).toBeNull();
    expect(screen.getByText(/4 小时/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /继续考试/ })).not.toBeDisabled();

    // Advance past personalEndAt (10:10) while still before endAt (12:00): MUST NOT end or reload!
    await advance(80 * 60_000);
    expect(loc.reload).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /继续考试/ })).not.toBeDisabled();

    // Advance to endAt (12:00): now boundary fires and transitions to finished
    await advance(105 * 60_000);
    expect(loc.reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /已结束/ })).toBeDisabled();
  });

  it('resumes pending_approval polling automatically when arriving via switcher query params', async () => {
    const loc = setLocation('/d/lab2/exam-mode', `?pendingRequestId=req-handoff&pendingTid=${TID_1}`);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ ok: true, status: 'bound', tid: TID_1, redirect: `/d/lab2/exam-mode/${TID_1}` }),
    );

    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '切换审批衔接测试',
            beginAt: '2026-10-18T08:00:00.000Z',
            endAt: '2026-10-18T11:00:00.000Z',
            pids: [101],
            attended: false,
            isClientFinished: false,
            inWindow: true,
            entryReady: true,
            isCurrentBound: false,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('正在等待监考教师审批')).toBeInTheDocument();
    expect(screen.getByText(/已提交「切换审批衔接测试」入场申请/)).toBeInTheDocument();
    await advance(2_500);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('/d/lab2/api/exam-mode/select-status?requestId=req-handoff');
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode/${TID_1}`);
  });

  it('shows 当前已进入 + 候考中 + 返回候考 for current-bound waiting-room exam and keeps select POST for isAdmin with client session', async () => {
    const loc = setLocation('/d/lab2/exam-mode');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ ok: true, status: 'bound', tid: TID_1, redirect: `/exam-mode/${TID_1}` }),
    );

    render(
      <BootstrapProvider
        bootstrap={makeHomeBootstrap({
          isAdmin: true,
          hasClientSession: true,
          currentContestId: TID_1,
          exams: [{
            _id: TID_1,
            docId: TID_1,
            title: '候考已绑定场次',
            beginAt: '2026-10-18T09:10:00.000Z',
            endAt: '2026-10-18T11:10:00.000Z',
            pids: [101],
            attended: false,
            isClientFinished: false,
            inWindow: false,
            entryReady: true,
            isCurrentBound: true,
          }],
        })}
      >
        <ExamModeHomePage />
      </BootstrapProvider>,
    );

    const card = screen.getByText('候考已绑定场次').closest('[data-slot="panel"]')!;
    expect(within(card as HTMLElement).getByText('当前已进入')).toBeInTheDocument();
    expect(within(card as HTMLElement).getByText('候考中')).toBeInTheDocument();
    const btn = within(card as HTMLElement).getByRole('button', { name: /返回候考/ });
    await act(async () => {
      fireEvent.click(btn);
      await flushMicrotasks();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('/d/lab2/api/exam-mode/select');
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode/${TID_1}`);
  });
});
