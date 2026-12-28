import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import type { StudentExamControlStatus } from '../../src/lib/exam-control-poller.ts';
import { ExamContestPage } from '../../src/pages/exam-mode/contest.tsx';
import { ExamModeHomePage } from '../../src/pages/exam-mode/index.tsx';

const transport = vi.hoisted(() => ({
  getJson: vi.fn<(path: string, fallback: string, options?: { signal?: AbortSignal }) => Promise<unknown>>(),
}));

vi.mock('@/pages/teach/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/pages/teach/api')>();
  return { ...actual, getJson: transport.getJson };
});

const TID = '64b8000000000000000000e1';
const BASE_ISO = '2026-10-18T09:59:00.000Z';
const END_ISO = '2026-10-18T10:00:00.000Z';
const EXTENDED_END_ISO = '2026-10-18T10:10:00.000Z';

function makeControl(patch: Partial<StudentExamControlStatus> = {}): StudentExamControlStatus {
  return {
    domainId: 'system',
    tid: TID,
    serverNow: BASE_ISO,
    controlVersion: 1,
    paused: false,
    pausedAt: null,
    networkWait: {
      waiting: false,
      reason: 'none',
      obscurePaper: false,
      confirmedLockUntil: null,
    },
    entryStage: 'answering',
    roundId: null,
    roundNo: 1,
    roundState: 'open',
    closeReason: null,
    startedAt: '2026-10-18T09:00:00.000Z',
    contestEndAt: END_ISO,
    baseDeadlineAt: END_ISO,
    effectiveDeadlineAt: END_ISO,
    paperVersion: null,
    supplementPids: [],
    canWrite: true,
    canStart: false,
    obscurePaper: false,
    earlyHandInAllowed: false,
    statusUrl: `/paper/${TID}/round/control-status`,
    blockReason: null,
    ...patch,
  };
}

function makeExamContestBootstrap(opts: {
  template?: string;
  control?: StudentExamControlStatus;
  canSubmitClarification?: boolean;
} = {}): KryptonBootstrap {
  const control = opts.control ?? makeControl();
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    theme: 'light',
    generatedAt: control.serverNow,
    locale: 'zh_CN',
    domain: { id: 'system', name: 'Krypton', bulletin: '', avatar: '' },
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
    urls: {
      home: '/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      records: '/record',
      problemDetail: '/p/__PID__',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
      recordDetail: '/record/__RID__',
    } as KryptonBootstrap['urls'],
    page: {
      templateName: 'exam_contest.html',
      data: {
        tdoc: {
          docId: TID,
          _id: TID,
          title: 'ACM 期末机考',
          rule: 'acm',
          beginAt: '2026-10-18T09:00:00.000Z',
          endAt: END_ISO,
          pids: [1001],
          content: '比赛说明',
        },
        pdict: {
          1001: { docId: 1001, title: '最短路径' },
        },
        tcdocs: [],
        canSubmitClarification: opts.canSubmitClarification ?? false,
        examMode: {
          enabled: true,
          tid: TID,
          section: opts.template === 'exam_announcements.html' ? 'announcements' : 'overview',
          contentTemplate: opts.template ?? 'contest_workspace.html',
          title: 'ACM 期末机考',
          rule: 'acm',
          beginAt: '2026-10-18T09:00:00.000Z',
          endAt: control.effectiveDeadlineAt ?? END_ISO,
          urls: {
            overview: `/exam-mode/${TID}`,
            problems: `/exam-mode/${TID}/problems`,
            announcements: `/exam-mode/${TID}/announcements`,
            ranking: `/exam-mode/${TID}/ranking`,
            problem: `/exam-mode/${TID}/problem/__PID__`,
            submit: `/exam-mode/${TID}/problem/__PID__/submit`,
          },
          examControl: control,
        },
      },
    },
  };
}

let restoreLocation = () => {};

function setLocation(pathname: string): void {
  const original = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...original,
      origin: 'http://localhost',
      pathname,
      search: '',
      href: `http://localhost${pathname}`,
      assign: vi.fn(),
      reload: vi.fn(),
    },
  });
  restoreLocation = () => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flushMicrotasks();
  });
}

beforeAll(async () => {
  await Promise.all([
    import('../../src/pages/exam-mode/workspace.tsx'),
    import('../../src/components/markdown-renderer.tsx'),
    import('../../src/pages/problem-submit.tsx'),
    import('../../src/pages/problem-detail.tsx'),
    import('../../src/components/krypton-ide.tsx'),
  ]);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(BASE_ISO));
  transport.getJson.mockReset();
  setLocation(`/d/lab2/exam-mode/${TID}`);
});

afterEach(() => {
  cleanup();
  restoreLocation();
  restoreLocation = () => {};
  vi.useRealTimers();
});

describe('exam-mode shell control poller, obscurePaper and domainPath', () => {
  it('mounts ONE poller under /d/lab2/, enforces 15s disconnect read-only, obscures problems on networkWait, and updates deadline on extension', async () => {
    let failPoll = false;
    let nextControl = makeControl();
    transport.getJson.mockImplementation(async () => {
      if (failPoll) throw new Error('network error');
      return { ...nextControl, serverNow: new Date(Date.now()).toISOString() };
    });

    render(
      <BootstrapProvider bootstrap={makeExamContestBootstrap()}>
        <ExamContestPage />
      </BootstrapProvider>,
    );
    await act(async () => { await flushMicrotasks(); });

    // Problem list visible initially & links preserve /d/lab2/
    const problemLink = screen.getByRole('link', { name: /最短路径/ });
    expect(problemLink).toHaveAttribute('href', `/d/lab2/exam-mode/${TID}/problem/1001`);

    // 5s poll succeeds under /d/lab2/paper/:tid/round/control-status (exactly 1 poll!)
    await advance(5_000);
    expect(transport.getJson).toHaveBeenCalledTimes(1);
    expect(transport.getJson.mock.calls[0]?.[0]).toBe(`/d/lab2/paper/${TID}/round/control-status`);

    // networkWait obscurePaper -> hides problem list completely!
    nextControl = makeControl({
      controlVersion: 2,
      obscurePaper: true,
      canWrite: false,
      blockReason: 'exam_control_network_wait',
      networkWait: { waiting: true, reason: 'switch_machine_lock_pending', obscurePaper: true, confirmedLockUntil: null },
    });
    await advance(5_000);
    expect(screen.queryByText('最短路径')).toBeNull();
    expect(screen.getByText(/正在等待终端确认网络锁生效/)).toBeInTheDocument();

    // Clear lock + extend deadline to 10:10 -> problem list returns + live countdown reflects extension!
    nextControl = makeControl({
      controlVersion: 3,
      obscurePaper: false,
      canWrite: true,
      effectiveDeadlineAt: EXTENDED_END_ISO,
    });
    await advance(5_000);
    expect(screen.getByText('最短路径')).toBeInTheDocument();
    expect(screen.getByText('00:10:45')).toBeInTheDocument();

    // 15s OJ disconnect -> read-only banner appears (only 1 poller active)
    failPoll = true;
    await advance(14_000);
    expect(screen.queryByText(/与服务器失联已超过 15 秒/)).toBeNull();
    await advance(1_000);
    expect(screen.getByText(/与服务器失联已超过 15 秒/)).toBeInTheDocument();
  });

  it('disables clarification submit in exam-mode announcements when paused and re-enables on resume', async () => {
    let nextControl = makeControl({ paused: true, canWrite: false, controlVersion: 2, blockReason: 'exam_control_paused' });
    transport.getJson.mockImplementation(async () => ({ ...nextControl, serverNow: new Date(Date.now()).toISOString() }));

    render(
      <BootstrapProvider
        bootstrap={makeExamContestBootstrap({
          template: 'exam_announcements.html',
          control: nextControl,
          canSubmitClarification: true,
        })}
      >
        <ExamContestPage />
      </BootstrapProvider>,
    );
    await act(async () => { await flushMicrotasks(); });

    expect(screen.getByText(/教师已暂停作答/)).toBeInTheDocument();
    const sendBtn = screen.getByRole('button', { name: /发送/ });
    expect(sendBtn).toBeDisabled();

    nextControl = makeControl({ paused: false, canWrite: true, controlVersion: 3 });
    await advance(5_000);
    expect(sendBtn).not.toBeDisabled();
  });

  it('preserves /d/:domainId/ on exam entry links in ExamModeHomePage', () => {
    setLocation('/d/lab2/exam-mode');
    const bs: KryptonBootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      theme: 'light',
      generatedAt: BASE_ISO,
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
          exams: [{
            _id: TID,
            docId: TID,
            title: '实验室机考',
            beginAt: '2026-10-18T09:00:00.000Z',
            endAt: END_ISO,
            pids: [1001],
            attended: true,
            inWindow: true,
          }],
          user: { name: 'stu42', realName: '张三', studentId: '20260001' },
        },
      },
    };
    render(<BootstrapProvider bootstrap={bs}><ExamModeHomePage /></BootstrapProvider>);
    const enterLink = screen.getByRole('link', { name: /进入考试/ });
    expect(enterLink).toHaveAttribute('href', `/d/lab2/exam-mode/${TID}`);
  });

  it('wires exam-mode problem_submit.html to ExamControlContext: disables submit/self-test on pause & 15s disconnect and sends expectedControlVersion', async () => {
    let failPoll = false;
    let nextControl = makeControl({ controlVersion: 4, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
    transport.getJson.mockImplementation(async () => {
      if (failPoll) throw new Error('offline');
      return { ...nextControl, serverNow: new Date(Date.now()).toISOString() };
    });

    const fetchCalls: Array<{ url: string; body: unknown }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      fetchCalls.push({ url: String(input), body: init?.body });
      return new Response(JSON.stringify({ rid: '64b800000000000000000901', url: `/exam-mode/${TID}/record/64b800000000000000000901` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      const base = makeExamContestBootstrap({ template: 'problem_submit.html', control: nextControl });
      const baseData = base.page.data as Record<string, unknown>;
      base.page.data = {
        ...baseData,
        pdoc: {
          docId: 1001,
          pid: 'P1001',
          title: '二分填空',
          problemKind: 'program_fill',
          structureRevision: 1,
          config: {
            type: 'program_fill',
            mode: 'compiled',
            template: {
              lang: 'cc.cc17o2',
              surface: [
                { type: 'code', code: 'int mid = ' },
                { type: 'region', id: 'r1', title: '第 1 空', prompt: '计算中点' },
                { type: 'code', code: ';\n' },
              ],
            },
          },
        },
        langRange: { 'cc.cc17o2': 'C++17' },
        examMode: {
          ...(baseData.examMode as Record<string, unknown>),
          section: 'problems',
          contentTemplate: 'problem_submit.html',
        },
      };

      render(<BootstrapProvider bootstrap={base}><ExamContestPage /></BootstrapProvider>);
      await act(async () => { await flushMicrotasks(); });

      const submitBtn = screen.getByRole('button', { name: '提交' });
      const selfTestBtn = screen.getByRole('button', { name: '运行自测' });
      expect(submitBtn).toBeDisabled();
      expect(selfTestBtn).toBeDisabled();

      nextControl = makeControl({ controlVersion: 5, paused: false, canWrite: true });
      await advance(5_000);
      expect(submitBtn).not.toBeDisabled();
      expect(selfTestBtn).not.toBeDisabled();

      const regionInput = screen.getByRole('textbox', { name: /第 1 空/ });
      fireEvent.change(regionInput, { target: { value: '(l + r) / 2' } });
      expect(regionInput).toHaveValue('(l + r) / 2');

      failPoll = true;
      await advance(15_000);
      expect(submitBtn).toBeDisabled();
      expect(selfTestBtn).toBeDisabled();
      expect(regionInput).toHaveValue('(l + r) / 2');

      failPoll = false;
      nextControl = makeControl({ controlVersion: 6, paused: false, canWrite: true });
      await advance(5_000);
      expect(submitBtn).not.toBeDisabled();
      expect(selfTestBtn).not.toBeDisabled();

      await act(async () => {
        fireEvent.click(selfTestBtn);
        await flushMicrotasks();
      });
      const pretestCall = fetchCalls.find((c) => typeof c.body === 'string' && c.body.includes('"pretest":true'));
      expect(pretestCall, 'self-test POST body').toBeDefined();
      expect(JSON.parse(pretestCall!.body as string)).toMatchObject({
        pretest: true,
        expectedControlVersion: 6,
      });

      await act(async () => {
        fireEvent.click(submitBtn);
        await flushMicrotasks();
      });
      const submitCall = fetchCalls.find((c) => c.body instanceof FormData);
      expect(submitCall, 'formal submit FormData').toBeDefined();
      expect((submitCall!.body as FormData).get('expectedControlVersion')).toBe('6');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('wires exam-mode problem_detail.html IDE mode to ExamControlContext: switches readonly on pause and appends expectedControlVersion on submit/pretest', async () => {
    let nextControl = makeControl({ controlVersion: 3, paused: false, canWrite: true });
    transport.getJson.mockImplementation(async () => ({ ...nextControl, serverNow: new Date(Date.now()).toISOString() }));

    const fetchUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      fetchUrls.push(String(input));
      return new Response(JSON.stringify({ rid: '64b800000000000000000902', url: `/exam-mode/${TID}/record/64b800000000000000000902` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      const base = makeExamContestBootstrap({ template: 'problem_detail.html', control: nextControl });
      const baseData = base.page.data as Record<string, unknown>;
      base.page.data = {
        ...baseData,
        pdoc: {
          docId: 1001,
          pid: 'P1001',
          title: '最短路径',
          content: '## 题目描述\n给定图求最短路。\n```input1\n1 2\n```\n```output1\n3\n```',
          problemKind: 'programming',
          config: { type: 'default', time: '1000ms', memory: '256MB', langs: ['cc.cc17o2'] },
        },
        langRange: { 'cc.cc17o2': 'C++17' },
        mode: 'contest',
        canSubmitProblem: true,
        examMode: {
          ...(baseData.examMode as Record<string, unknown>),
          section: 'problems',
          contentTemplate: 'problem_detail.html',
        },
      };

      render(<BootstrapProvider bootstrap={base}><ExamContestPage /></BootstrapProvider>);
      await act(async () => { await flushMicrotasks(); });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /IDE 模式/ }));
        await flushMicrotasks();
      });
      expect(screen.getByRole('button', { name: /^提交(?!记录)/ })).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: /自测/ }).length).toBeGreaterThan(0);

      nextControl = makeControl({ controlVersion: 4, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
      await advance(5_000);
      expect(screen.queryByRole('button', { name: /^提交(?!记录)/ })).toBeNull();
      expect(screen.queryAllByRole('button', { name: /自测/ })).toHaveLength(0);

      nextControl = makeControl({ controlVersion: 5, paused: false, canWrite: true });
      await advance(5_000);
      const ideSubmitBtn = screen.getByRole('button', { name: /^提交(?!记录)/ });
      expect(ideSubmitBtn).not.toBeDisabled();
      expect(screen.getAllByRole('button', { name: /自测/ }).length).toBeGreaterThan(0);

      const cmContent = document.querySelector('.cm-content') as HTMLElement | null;
      expect(cmContent).not.toBeNull();
      const cmView = EditorView.findFromDOM(cmContent!);
      expect(cmView).not.toBeNull();
      cmView!.dispatch({ changes: { from: 0, insert: 'int main(){return 0;}' } });
      await act(async () => {
        fireEvent.click(ideSubmitBtn);
        await flushMicrotasks();
      });
      expect(fetchUrls.some((u) => u.includes('/submit') && u.includes('expectedControlVersion=5'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
