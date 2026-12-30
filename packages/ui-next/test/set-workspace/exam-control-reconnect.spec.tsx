import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import { createAnchoredExamClock, scheduleClockTarget } from '../../src/lib/exam-server-clock.ts';
import { ExamControlPoller, type StudentExamControlStatus } from '../../src/lib/exam-control-poller.ts';
import { flushEndCodeDrafts, readEndCodeDrafts, rememberEndCode } from '../../src/pages/set-workspace/end-save.ts';
import { SetWorkspacePage } from '../../src/pages/set-workspace/page.tsx';
import type { SetWorkspace, WsGroup } from '../../src/pages/set-workspace/model.ts';

const transport = vi.hoisted(() => ({
  getJson: vi.fn<(path: string, fallback: string, options?: { signal?: AbortSignal }) => Promise<unknown>>(),
  postJson: vi.fn<(path: string, body: Record<string, unknown>, fallback: string) => Promise<Record<string, unknown>>>(),
  postForm: vi.fn<(path: string, body: URLSearchParams, fallback: string) => Promise<Record<string, unknown>>>(),
}));

vi.mock('@/pages/teach/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/pages/teach/api')>();
  return {
    ...actual,
    getJson: transport.getJson,
    postJson: transport.postJson,
    postForm: transport.postForm,
  };
});

const TID = '64b8000000000000000000c3';
const ROUND_ID = '64b8000000000000000000r1';
const BASE_ISO = '2026-10-18T09:59:00.000Z';
const END_ISO = '2026-10-18T10:00:00.000Z';
const EXTENDED_END_ISO = '2026-10-18T10:10:00.000Z';
const STATUS_URL = `/paper/${TID}/round/control-status`;
const SINGLE_PID = 2001;
const PROGRAM_PID = 2002;
const FILL_PID = 2003;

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
    roundId: ROUND_ID,
    roundNo: 1,
    roundState: 'open',
    closeReason: null,
    startedAt: '2026-10-18T09:00:00.000Z',
    contestEndAt: END_ISO,
    baseDeadlineAt: END_ISO,
    effectiveDeadlineAt: END_ISO,
    paperVersion: 1,
    supplementPids: [],
    canWrite: true,
    canStart: false,
    obscurePaper: false,
    earlyHandInAllowed: true,
    statusUrl: STATUS_URL,
    blockReason: null,
    ...patch,
  };
}

function makeWorkspace(patch: {
  control?: StudentExamControlStatus;
  autoSaveBeforeEnd?: boolean;
  phase?: SetWorkspace['phase'];
  locked?: SetWorkspace['locked'];
  canStart?: boolean;
  canSubmit?: boolean;
  canFinalize?: boolean;
  officialRound?: SetWorkspace['officialRound'];
  groups?: WsGroup[];
} = {}): SetWorkspace {
  const control = patch.control ?? makeControl();
  const groups: WsGroup[] = patch.groups ?? [
    {
      kind: 'single',
      no: 1,
      name: '单选题',
      scoreEach: 10,
      items: [{
        pid: SINGLE_PID,
        label: '1-1',
        title: '数据结构',
        kind: 'single',
        score: 10,
        state: 'empty',
        submits: 0,
        lastScore: null,
      }],
    },
    {
      kind: 'programming',
      no: 2,
      name: '编程题',
      scoreEach: 50,
      items: [{
        pid: PROGRAM_PID,
        label: '2-1',
        title: '两数之和',
        kind: 'programming',
        score: 50,
        state: 'empty',
        submits: 0,
        lastScore: null,
      }],
    },
    {
      kind: 'program_fill',
      no: 3,
      name: '程序填空题',
      scoreEach: 20,
      items: [{
        pid: FILL_PID,
        label: '3-1',
        title: '二分填空',
        kind: 'program_fill',
        score: 20,
        state: 'empty',
        submits: 0,
        lastScore: null,
      }],
    },
  ];
  return {
    kind: 'paper',
    flavor: 'paper',
    codePolicy: 'highest',
    tid: TID,
    title: '期末正式机考',
    description: '考试说明',
    mode: 'client',
    phase: patch.phase ?? 'answering',
    locked: patch.locked ?? null,
    numbering: 'pta',
    rules: {
      autoSaveBeforeEnd: patch.autoSaveBeforeEnd ?? true,
      prohibitCodePaste: false,
      showDifficulty: false,
      discussion: false,
    },
    officialRound: patch.officialRound !== undefined
      ? patch.officialRound
      : { id: ROUND_ID, roundNo: 1, startedAt: '2026-10-18T09:00:00.000Z', closedAt: null },
    window: {
      beginAt: '2026-10-18T09:00:00.000Z',
      endAt: END_ISO,
      dueAt: null,
      durationMinutes: 60,
      startAt: patch.phase === 'ready' ? null : '2026-10-18T09:00:00.000Z',
      personalEndAt: patch.phase === 'ready' ? null : control.effectiveDeadlineAt,
      lockAt: null,
    },
    groups,
    totals: { problemCount: 3, maxScore: 80, answered: 0, score: null, accepted: null, showScore: false },
    verdictVisible: false,
    objectiveVerdictVisible: false,
    team: null,
    paper: null,
    announcements: [],
    clarifications: [],
    info: [],
    student: { name: '张三', studentId: '20260001' },
    action: {
      canStart: patch.canStart ?? false,
      canFinalize: patch.canFinalize ?? true,
      canAttend: false,
      canUnrank: false,
      canSubmit: patch.canSubmit ?? true,
      attended: true,
      canRetake: false,
    },
    urls: {
      back: null,
      manage: null,
      overview: `/paper/${TID}`,
      problem: null,
      submit: `/p/__PID__/submit?tid=${TID}`,
      pretest: `/p/__PID__/submit?tid=${TID}`,
      submitCode: `/paper/${TID}/submit-code/__PID__`,
      recordDetail: `/exam-mode/${TID}/record/__RID__`,
      records: `/exam-mode/${TID}/record`,
      ranking: null,
      clarify: null,
      print: null,
      start: `/paper/${TID}/round/start`,
      attend: null,
      draftList: `/paper/${TID}/round/answers`,
      saveAnswers: `/paper/${TID}/round/save`,
      draftUpsert: null,
      submitKind: null,
      lockKind: null,
      finalize: `/paper/${TID}/round/hand-in`,
      virtual: null,
      practice: null,
      teamProblem: null,
    },
    examControl: control,
  };
}

function makeProblems(includeAll = true, textFill = false): Record<string, unknown> {
  if (!includeAll) return {};
  return {
    [String(SINGLE_PID)]: {
      title: '数据结构',
      content: '下列结构中先进先出的是？',
      config: {
        type: 'objective',
        questions: [{
          key: 'q1',
          kind: 'single',
          score: 10,
          prompt: '请选择正确选项',
          choices: ['A. 栈', 'B. 队列'],
        }],
      },
    },
    [String(PROGRAM_PID)]: {
      title: '两数之和',
      content: '输入两个整数，输出它们的和。',
      config: {
        type: 'default',
        langs: ['cc.cc17o2'],
      },
    },
    [String(FILL_PID)]: {
      title: '二分填空',
      content: '补全二分查找代码。',
      config: {
        type: 'program_fill',
        mode: textFill ? 'text' : 'compile',
        langs: ['cc.cc17o2'],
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
  };
}

function makeBootstrap(ws: SetWorkspace, problems: Record<string, unknown> = makeProblems()): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    theme: 'light',
    generatedAt: ws.examControl?.serverNow ?? BASE_ISO,
    locale: 'zh_CN',
    domain: { id: 'system', name: 'Krypton', bulletin: '', avatar: '' },
    user: {
      id: 42,
      name: 'student42',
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
      problemDetail: '/p/__PID__',
    } as KryptonBootstrap['urls'],
    page: {
      templateName: 'exam_paper.html',
      data: {
        workspace: ws,
        workspaceProblems: problems,
        langRange: { 'cc.cc17o2': 'C++17' },
      },
    },
  };
}

let restoreLocation = () => {};

function setLocation(pathname: string, search: string): void {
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
      href: `http://localhost${pathname}${search}`,
      assign,
      reload,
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
    import('../../src/pages/set-workspace/objective-page.tsx'),
    import('../../src/pages/set-workspace/program-page.tsx'),
    import('../../src/pages/set-workspace/overview.tsx'),
  ]);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(BASE_ISO));
  localStorage.clear();
  sessionStorage.clear();
  flushEndCodeDrafts();
  transport.getJson.mockReset();
  transport.postJson.mockReset();
  transport.postForm.mockReset();
  setLocation(`/paper/${TID}`, '?section=problems&kind=single');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  flushEndCodeDrafts();
  restoreLocation();
  restoreLocation = () => {};
  vi.useRealTimers();
});

describe('anchored clock & poller reconnect / pause / auto-save', () => {
  it('createAnchoredExamClock ignores OS Date.now jumps and updates subscribers on sync', () => {
    let mono = 1000;
    const clock = createAnchoredExamClock('2026-10-18T10:00:00.000Z', { monotonicNow: () => mono });
    const reached = vi.fn();
    const stop = scheduleClockTarget(clock, Date.parse('2026-10-18T10:00:10.000Z'), reached);

    // Jump OS wall clock +20 minutes; monotonic only advanced 3s -> clock.now() MUST only advance 3s
    vi.setSystemTime(Date.parse('2026-10-18T10:20:00.000Z'));
    mono += 3_000;
    expect(clock.now()).toBe(Date.parse('2026-10-18T10:00:03.000Z'));
    expect(reached).not.toHaveBeenCalled();

    // Authoritative OJ sync reaches target -> notifies scheduleClockTarget immediately
    clock.sync('2026-10-18T10:00:11.000Z');
    expect(reached).toHaveBeenCalledTimes(1);
    stop();
  });

  it('enforces a57/q31: editable at 14s unconfirmed, immediately read-only at 15s preserving unsaved edits/indicator/focus, countdown does not extend', async () => {
    const ws = makeWorkspace();
    let statusShouldFail = true;
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        if (statusShouldFail) throw new Error('network down');
        return makeControl({ serverNow: new Date(Date.now()).toISOString(), controlVersion: 1 });
      }
      throw new Error(`unexpected GET ${path}`);
    });

    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    const optionB = screen.getByRole('radio', { name: /B\. 队列/ });
    optionB.focus();
    fireEvent.click(optionB);
    expect(screen.getByText(/还有 1 道题的修改未保存/)).toBeInTheDocument();

    // Advance 14s (polls fail at 5s and 10s, still under 15s threshold) -> MUST stay editable!
    await advance(14_000);
    expect(optionB).not.toBeDisabled();
    expect(screen.queryByText(/与服务器失联已超过 15 秒/)).toBeNull();

    // Advance 1 more second (exact 15s) -> IMMEDIATELY read-only, preserves choice + unsaved indicator!
    await advance(1_000);
    expect(screen.getByText(/与服务器失联已超过 15 秒/)).toBeInTheDocument();
    expect(optionB).toBeDisabled();
    expect(optionB).toBeChecked();
    expect(screen.getByText(/还有 1 道题的修改未保存/)).toBeInTheDocument();
    // Countdown kept advancing (60s -> 45s) and did NOT freeze or extend
    expect(screen.getByText('00:00:45')).toBeInTheDocument();

    // Verify single poller only (no duplicate concurrent timers)
    const statusPolls = transport.getJson.mock.calls.filter(([p]) => p.includes('/round/control-status'));
    expect(statusPolls.length).toBeLessThanOrEqual(3);

    // Recover OJ status at +20s -> restores editing in-place WITHOUT auto-submitting manual edits, restores focus!
    statusShouldFail = false;
    await advance(5_000);
    expect(screen.queryByText(/与服务器失联已超过 15 秒/)).toBeNull();
    expect(optionB).not.toBeDisabled();
    expect(optionB).toBeChecked();
    expect(document.activeElement).toBe(optionB);
    expect(transport.postJson).not.toHaveBeenCalled();
  });

  it('enforces a60: video stream error/disconnect >15s never triggers read-only while OJ control-status succeeds; healthy video cannot prevent 15s OJ disconnect read-only', async () => {
    const ws = makeWorkspace();
    let ojOk = true;
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        if (!ojOk) throw new Error('oj timeout');
        return makeControl({ serverNow: new Date(Date.now()).toISOString(), controlVersion: 1 });
      }
      throw new Error(`unexpected GET ${path}`);
    });

    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    // Simulate Vigil video disconnect events lasting 20s while OJ control-status succeeds every 5s
    window.dispatchEvent(new CustomEvent('vigil:video-disconnected', { detail: { ok: false } }));
    await advance(20_000);
    const optionA = screen.getByRole('radio', { name: /A\. 栈/ });
    expect(optionA).not.toBeDisabled();
    expect(screen.queryByText(/与服务器失联已超过 15 秒/)).toBeNull();

    // Now OJ fails for 15s while Vigil emits healthy video heartbeats -> MUST switch read-only at 15s!
    ojOk = false;
    await advance(5_000);
    window.dispatchEvent(new CustomEvent('vigil:video-heartbeat', { detail: { ok: true } }));
    await advance(10_000);
    expect(screen.getByText(/与服务器失联已超过 15 秒/)).toBeInTheDocument();
    expect(optionA).toBeDisabled();
  });

  it('discards out-of-order late stale response (lower controlVersion) and keeps newer paused state', async () => {
    const ws = makeWorkspace();
    let resolveSlow!: (v: StudentExamControlStatus) => void;
    let pollCount = 0;
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Promise<StudentExamControlStatus>((resolve) => { resolveSlow = resolve; });
        }
        return makeControl({
          serverNow: '2026-10-18T09:59:06.000Z',
          controlVersion: 3,
          paused: true,
          canWrite: false,
          blockReason: 'exam_control_paused',
        });
      }
      throw new Error(`unexpected GET ${path}`);
    });

    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    // Poll #1 fires at +5s (hangs)
    await advance(5_000);
    // Focus triggers Poll #2 at +6s -> resolves with controlVersion=3, paused=true
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      window.dispatchEvent(new Event('focus'));
      await flushMicrotasks();
    });
    expect(screen.getByText(/教师已暂停作答/)).toBeInTheDocument();

    // Now late stale Poll #1 resolves with controlVersion=1, paused=false -> MUST be discarded!
    await act(async () => {
      resolveSlow(makeControl({ serverNow: '2026-10-18T09:59:05.000Z', controlVersion: 1, paused: false, canWrite: true }));
      await flushMicrotasks();
    });
    expect(screen.getByText(/教师已暂停作答/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /A\. 栈/ })).toBeDisabled();
  });

  it('enforces a01/a58: blur/reconnect never auto-submits; pause during disconnect shows paused banner and resume recovers in-place without reload', async () => {
    const ws = makeWorkspace({
      control: makeControl({ paused: true, canWrite: false, controlVersion: 2, blockReason: 'exam_control_paused' }),
      canSubmit: false,
      canFinalize: false,
    });
    let current = makeControl({ paused: true, canWrite: false, controlVersion: 2, blockReason: 'exam_control_paused' });
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) return { ...current, serverNow: new Date(Date.now()).toISOString() };
      throw new Error(`unexpected GET ${path}`);
    });

    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    // Initial load while paused -> readable, inputs disabled, shows paused banner
    expect(screen.getByText('下列结构中先进先出的是？')).toBeInTheDocument();
    expect(screen.getByText(/教师已暂停作答/)).toBeInTheDocument();
    const radioB = screen.getByRole('radio', { name: /B\. 队列/ });
    expect(radioB).toBeDisabled();

    // Resume (v3) -> seamlessly recovers editing in-place WITHOUT page reload!
    current = makeControl({ paused: false, canWrite: true, controlVersion: 3 });
    await advance(5_000);
    expect(screen.queryByText(/教师已暂停作答/)).toBeNull();
    expect(radioB).not.toBeDisabled();
    expect(window.location.reload).not.toHaveBeenCalled();

    // Edit answer, blur window, pause again (v4), resume again (v5) -> edit preserved, zero auto-submit!
    fireEvent.click(radioB);
    window.dispatchEvent(new Event('blur'));
    current = makeControl({ paused: true, canWrite: false, controlVersion: 4, blockReason: 'exam_control_paused' });
    await advance(5_000);
    expect(radioB).toBeDisabled();
    expect(radioB).toBeChecked();
    expect(transport.postJson).not.toHaveBeenCalled();

    current = makeControl({ paused: false, canWrite: true, controlVersion: 5 });
    await advance(5_000);
    expect(radioB).not.toBeDisabled();
    expect(radioB).toBeChecked();
    expect(transport.postJson).not.toHaveBeenCalled();
  });

  it('enforces a59: disconnect across original deadline recovers when extended (10:00->10:10) and stays ended when unextended', async () => {
    const ws = makeWorkspace({ autoSaveBeforeEnd: false });
    let offline = true;
    let reconnectStatus = makeControl({
      serverNow: '2026-10-18T10:02:00.000Z',
      controlVersion: 4,
      roundState: 'open',
      effectiveDeadlineAt: EXTENDED_END_ISO,
      canWrite: true,
    });
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        if (offline) throw new Error('offline');
        return reconnectStatus;
      }
      throw new Error(`unexpected GET ${path}`);
    });

    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    const radioB = screen.getByRole('radio', { name: /B\. 队列/ });
    fireEvent.click(radioB);

    // Offline across 10:00 until 10:02 (3 minutes = 180s) -> read-only
    await advance(180_000);
    expect(radioB).toBeDisabled();

    // Reconnect with extension to 10:10 -> retains local edit, updates countdown to 00:08:00, recovers editing!
    offline = false;
    await advance(5_000);
    expect(radioB).not.toBeDisabled();
    expect(radioB).toBeChecked();
    expect(screen.getByText('00:08:00')).toBeInTheDocument();

    // Now test unextended ended reconnect: roundState closed -> stays ended, never reopens!
    reconnectStatus = makeControl({
      serverNow: '2026-10-18T10:12:00.000Z',
      controlVersion: 5,
      roundState: 'closed',
      closeReason: 'timeout',
      effectiveDeadlineAt: EXTENDED_END_ISO,
      canWrite: false,
      blockReason: 'exam_control_deadline_passed',
    });
    await advance(5_000);
    expect(radioB).toBeDisabled();
    expect(screen.getByText('已结束')).toBeInTheDocument();
  });

  function waitingControl() {
    return makeControl({
      entryStage: 'entered_not_started', roundId: null, roundNo: null, roundState: null, paperVersion: null,
      startedAt: null, baseDeadlineAt: null, effectiveDeadlineAt: null, canStart: false, canWrite: false,
    });
  }

  it.each(['contest', 'homework'] as const)('opens the start action when a pre-enrolled legacy %s begins', async (kind) => {
    const control = waitingControl();
    const ws = makeWorkspace({
      phase: 'upcoming', locked: { reason: kind === 'contest' ? 'not_started' : 'not_open' },
      canSubmit: false, canFinalize: false, groups: [], control,
    });
    ws.kind = kind;
    ws.flavor = kind === 'contest' ? 'acm' : 'homework';
    delete ws.officialRound;
    ws.window = { ...ws.window, beginAt: '2026-10-18T09:59:04.000Z', durationMinutes: null, startAt: null, personalEndAt: null };
    ws.urls.start = `/exam-mode/${TID}/start`;
    restoreLocation();
    setLocation(`/exam-mode/${TID}`, '?section=overview');
    transport.getJson.mockImplementation(async () => ({
      ...control, canStart: Date.now() >= Date.parse(ws.window.beginAt), serverNow: new Date(Date.now()).toISOString(),
    }));
    render(<BootstrapProvider bootstrap={makeBootstrap(ws, {})}><SetWorkspacePage /></BootstrapProvider>);
    await advance(100);
    expect(screen.queryByRole('button', { name: '开始作答' })).toBeNull();
    await advance(5_000);
    expect(screen.getByRole('button', { name: '开始作答' })).toBeEnabled();
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it('reloads an empty waiting paper when the captain opens it with no paper revision', async () => {
    const ws = makeWorkspace({
      phase: 'ready', locked: { reason: 'need_start' }, officialRound: null,
      canSubmit: false, canFinalize: false, groups: [], control: waitingControl(),
    });
    ws.team = { teamName: '队伍', role: 'member' };
    const current = makeControl({ paperVersion: null, canWrite: false });
    transport.getJson.mockImplementation(async () => ({ ...current, serverNow: new Date(Date.now()).toISOString() }));
    render(<BootstrapProvider bootstrap={makeBootstrap(ws, {})}><SetWorkspacePage /></BootstrapProvider>);
    await advance(5_000);
    expect(window.location.reload).toHaveBeenCalledTimes(1);
  });

  it('enforces q28: waiting-room pre-start pause hides statements and disables Start; resume enables Start with expectedControlVersion', async () => {
    const ws = makeWorkspace({
      phase: 'ready',
      locked: { reason: 'need_start' },
      officialRound: null,
      canStart: false,
      canSubmit: false,
      canFinalize: false,
      control: makeControl({
        entryStage: 'entered_not_started',
        roundId: null,
        roundNo: null,
        roundState: null,
        startedAt: null,
        baseDeadlineAt: null,
        effectiveDeadlineAt: null,
        paused: true,
        obscurePaper: true,
        canStart: false,
        canWrite: false,
        controlVersion: 2,
        blockReason: 'exam_control_paused',
      }),
    });
    let current = ws.examControl!;
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/control-status')) return { ...current, serverNow: new Date(Date.now()).toISOString() };
      throw new Error(`unexpected GET ${path}`);
    });
    transport.postJson.mockResolvedValue({ roundId: ROUND_ID });

    const bs = makeBootstrap(ws, {});
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    expect(screen.getAllByText(/开考前已被教师暂停/).length).toBeGreaterThan(0);
    expect(screen.queryByText('下列结构中先进先出的是？')).toBeNull();
    const startBtn = screen.getByRole('button', { name: '开始作答' });
    expect(startBtn).toBeDisabled();

    // Teacher resumes -> start button enabled without reload; clicking Start sends expectedControlVersion: 3
    current = {
      ...current,
      paused: false,
      obscurePaper: false,
      canStart: true,
      controlVersion: 3,
      blockReason: null,
    };
    await advance(5_000);
    expect(startBtn).not.toBeDisabled();
    fireEvent.click(startBtn);
    const confirmBtns = screen.getAllByRole('button', { name: '开始作答' });
    await act(async () => {
      fireEvent.click(confirmBtns[confirmBtns.length - 1]);
      await flushMicrotasks();
    });
    expect(transport.postJson).toHaveBeenCalledWith(
      `/paper/${TID}/round/start`,
      { expectedControlVersion: 3 },
      '开始作答失败。',
    );
  });

  it('enforces q10/q12/a15: mid-session networkWait.obscurePaper hides statements while preserving local edits, and restores cleanly when lock confirms', async () => {
    const ws = makeWorkspace({ autoSaveBeforeEnd: false });
    let current = makeControl({ controlVersion: 1 });
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) return { ...current, serverNow: new Date(Date.now()).toISOString() };
      throw new Error(`unexpected GET ${path}`);
    });

    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    fireEvent.click(screen.getByRole('radio', { name: /B\. 队列/ }));
    expect(screen.getByText('下列结构中先进先出的是？')).toBeInTheDocument();

    // Mid-session lock expiry -> obscurePaper=true -> statement MUST disappear from DOM!
    current = makeControl({
      controlVersion: 2,
      obscurePaper: true,
      canWrite: false,
      blockReason: 'exam_control_network_wait',
      networkWait: {
        waiting: true,
        reason: 'extend_lock_expired_pending',
        obscurePaper: true,
        confirmedLockUntil: END_ISO,
      },
    });
    await advance(5_000);
    expect(screen.queryByText('下列结构中先进先出的是？')).toBeNull();
    expect(screen.getByText(/正在等待终端确认网络锁生效/)).toBeInTheDocument();

    // Lock confirmed -> statement returns with preserved unsaved answer B!
    current = makeControl({ controlVersion: 3, obscurePaper: false, canWrite: true });
    await advance(5_000);
    expect(screen.getByText('下列结构中先进先出的是？')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /B\. 队列/ })).toBeChecked();
    expect(screen.getByText(/还有 1 道题的修改未保存/)).toBeInTheDocument();
  });

  it('rechecks control after pause, resumes recovery only and allows manual save on recovery outage', async () => {
    let current = makeControl();
    const ws = makeWorkspace({ autoSaveBeforeEnd: false });
    const bs = makeBootstrap(ws);
    Object.assign(bs.page.data as object, { vigilPage: {
      uid: 42, domainId: 'system', tid: TID, bindingEpoch: 7, page: 2, trace: 'a'.repeat(16), sessionTag: 'b'.repeat(64), stage: 'roundOpened',
    } });
    const attempts: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      if (url.endsWith('/visible')) return Response.json({ confirmed: true, page: 2, trace: 'a'.repeat(16) });
      if (options.method === 'POST') {
        attempts.push(JSON.parse(String(options.body)));
        return new Response('', { status: 503 });
      }
      return Response.json({
        sessionId: 'session', bindingEpoch: 7, controlVersion: current.controlVersion, paperRev: 'paper.1', roundId: ROUND_ID, mode: 'regular',
        items: [{ pid: SINGLE_PID, problemRev: 'q1', answerRev: 'none', status: 'empty', revision: 0, updatedAt: null }],
      });
    });
    transport.getJson.mockImplementation(async (path) => path.includes('control-status')
      ? { ...current, serverNow: new Date(Date.now()).toISOString() } : { roundId: ROUND_ID, drafts: [] });
    transport.postJson.mockResolvedValue({ accepted: true, changed: [SINGLE_PID], unchanged: [], versions: { [SINGLE_PID]: 1 } });
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(flushMicrotasks);
    await advance(4000);
    fireEvent.click(screen.getByRole('radio', { name: /B\. 队列/ }));
    current = makeControl({ controlVersion: 2, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
    await advance(1000);
    expect(screen.getByRole('radio', { name: /B\. 队列/ })).toBeDisabled();
    await advance(4000);
    expect(attempts).toEqual([]);
    current = makeControl({ controlVersion: 3 });
    await advance(6000);
    await advance(16000);
    expect(attempts).toEqual([expect.objectContaining({ controlVersion: 3, bindingEpoch: 7,
      items: [expect.objectContaining({ pid: SINGLE_PID, body: { q1: 'B' } })] })]);
    expect(screen.getByText(/暂存失败/)).toBeVisible();
    expect(transport.postJson).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /保存本题型答案/ }));
    await act(flushMicrotasks);
    expect(transport.postJson).toHaveBeenCalledTimes(1);
  });

  it('enforces a50/a51/a52/a53: 30s pre-end auto-save obeys pause suppression, catch-up on resume in last 30s, reschedule on extend, never submits when paused through D or disabled', async () => {
    // A50: paused across D-30s, resumed at D-15s -> triggers ONE catch-up save with new expectedControlVersion!
    const ws = makeWorkspace({ autoSaveBeforeEnd: true });
    const owner = { domain: { id: 'system' }, user: { id: 42 } };
    rememberEndCode(ws, owner, PROGRAM_PID, 'int main(){return 42;}', 'cc.cc17o2');
    let current = makeControl({
      controlVersion: 2,
      paused: true,
      canWrite: false,
      blockReason: 'exam_control_paused',
    });
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) return { ...current, serverNow: new Date(Date.now()).toISOString() };
      throw new Error(`unexpected GET ${path}`);
    });
    transport.postJson.mockImplementation(async (path) => {
      if (path.includes('/round/save')) return { accepted: true, changed: [SINGLE_PID], unchanged: [], versions: { [SINGLE_PID]: 1 } };
      if (path.includes('/submit-code/')) return { rid: 'rid-autosave-1' };
      throw new Error(`unexpected POST ${path}`);
    });

    // Start unpaused so student can edit objective, then pause before D-30s
    current = makeControl({ controlVersion: 1, paused: false, canWrite: true });
    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    fireEvent.click(screen.getByRole('radio', { name: /B\. 队列/ }));

    // Pause at 09:59:05 (before D-30s = 09:59:30)
    current = makeControl({ controlVersion: 2, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
    await advance(5_000);
    // Advance past D-30s to 09:59:40 while paused -> MUST NOT auto-save!
    await advance(35_000);
    expect(transport.postJson).not.toHaveBeenCalled();

    // Resume at 09:59:45 (D-15s) -> A50: immediate ONE catch-up save for both objective and code with expectedControlVersion: 3!
    current = makeControl({ controlVersion: 3, paused: false, canWrite: true });
    await advance(5_000);
    expect(transport.postJson).toHaveBeenCalledTimes(2);
    const saveCall = transport.postJson.mock.calls.find(([p]) => p.includes('/round/save'));
    const codeCall = transport.postJson.mock.calls.find(([p]) => p.includes('/submit-code/'));
    expect(saveCall?.[1]).toMatchObject({ expectedControlVersion: 3 });
    expect(codeCall?.[1]).toMatchObject({ expectedControlVersion: 3 });
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);

    // A51: now cleanup and test resume WITH extension to 10:10 -> MUST NOT save immediately, waits until 10:09:30!
    cleanup();
    transport.postJson.mockClear();
    vi.setSystemTime(Date.parse(BASE_ISO));
    current = makeControl({ controlVersion: 1, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
    const wsExt = makeWorkspace({ autoSaveBeforeEnd: true, control: current });
    rememberEndCode(wsExt, owner, PROGRAM_PID, 'int main(){return 99;}', 'cc.cc17o2');
    render(<BootstrapProvider bootstrap={makeBootstrap(wsExt)}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });
    await advance(40_000); // 09:59:40 while paused
    expect(transport.postJson).not.toHaveBeenCalled();

    // Resume + extend to 10:10 -> remaining is 10m15s (>30s) -> NO immediate auto-save!
    current = makeControl({ controlVersion: 2, paused: false, canWrite: true, effectiveDeadlineAt: EXTENDED_END_ISO });
    await advance(5_000); // 09:59:45
    expect(transport.postJson).not.toHaveBeenCalled();

    // Advance to 10:09:30 (9m45s = 585s) -> triggers at new D'-30s!
    await advance(585_000);
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0]?.[1]).toMatchObject({ expectedControlVersion: 2 });
    expect(readEndCodeDrafts(wsExt, owner)).toEqual([]);

    // A52: paused through D without extension -> ZERO auto-submits!
    cleanup();
    transport.postJson.mockClear();
    vi.setSystemTime(Date.parse(BASE_ISO));
    current = makeControl({ controlVersion: 1, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
    const wsA52 = makeWorkspace({ autoSaveBeforeEnd: true, control: current });
    rememberEndCode(wsA52, owner, PROGRAM_PID, 'int main(){return 52;}', 'cc.cc17o2');
    render(<BootstrapProvider bootstrap={makeBootstrap(wsA52)}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });
    await advance(70_000); // past 10:00:00
    expect(transport.postJson).not.toHaveBeenCalled();

    // A53: autoSaveBeforeEnd=false -> ZERO auto-submits!
    cleanup();
    transport.postJson.mockClear();
    vi.setSystemTime(Date.parse(BASE_ISO));
    const wsA53 = makeWorkspace({ autoSaveBeforeEnd: false });
    current = makeControl({ controlVersion: 1, paused: false, canWrite: true });
    render(<BootstrapProvider bootstrap={makeBootstrap(wsA53)}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });
    fireEvent.click(screen.getByRole('radio', { name: /B\. 队列/ }));
    await advance(55_000);
    expect(transport.postJson).not.toHaveBeenCalled();
  });

  it('enforces a54-a56: partial acceptance keeps rejected code draft and on resume in last 30s submits ONLY remaining code draft without re-sending accepted objective', async () => {
    const ws = makeWorkspace({ autoSaveBeforeEnd: true });
    const owner = { domain: { id: 'system' }, user: { id: 42 } };
    rememberEndCode(ws, owner, PROGRAM_PID, 'int main(){return 56;}', 'cc.cc17o2');
    let current = makeControl({ controlVersion: 1, paused: false, canWrite: true });
    let codeCallCount = 0;

    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) return { ...current, serverNow: new Date(Date.now()).toISOString() };
      throw new Error(`unexpected GET ${path}`);
    });
    transport.postJson.mockImplementation(async (path) => {
      if (path.includes('/round/save')) {
        return { accepted: true, changed: [SINGLE_PID], unchanged: [], versions: { [SINGLE_PID]: 1 } };
      }
      if (path.includes('/submit-code/')) {
        codeCallCount += 1;
        if (codeCallCount === 1) {
          // Simulate teacher pausing mid-batch so objective succeeded at v1 while code was rejected by pause!
          current = makeControl({ controlVersion: 2, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
          throw new Error('当前已被教师暂停作答，暂停期间不可编辑、保存、提交、自测或主动交卷。');
        }
        return { rid: 'rid-catchup-code-2' };
      }
      throw new Error(`unexpected POST ${path}`);
    });

    render(<BootstrapProvider bootstrap={makeBootstrap(ws)}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    fireEvent.click(screen.getByRole('radio', { name: /B\. 队列/ }));

    // Reach D-30s (09:59:30): objective succeeds, code fails due to pause!
    await advance(30_000);
    expect(transport.postJson.mock.calls.filter(([p]) => p.includes('/round/save'))).toHaveLength(1);
    expect(transport.postJson.mock.calls.filter(([p]) => p.includes('/submit-code/'))).toHaveLength(1);
    // Code draft MUST remain preserved!
    expect(readEndCodeDrafts(ws, owner)).toHaveLength(1);

    // Poll picks up pause (v2) at +5s -> still no retry while paused
    await advance(5_000);
    expect(transport.postJson.mock.calls.filter(([p]) => p.includes('/submit-code/'))).toHaveLength(1);

    // Teacher resumes at D-20s (v3) -> ONLY remaining code draft is submitted with expectedControlVersion: 3; objective NOT re-sent!
    current = makeControl({ controlVersion: 3, paused: false, canWrite: true });
    await advance(5_000);
    expect(transport.postJson.mock.calls.filter(([p]) => p.includes('/round/save'))).toHaveLength(1);
    const codeCalls = transport.postJson.mock.calls.filter(([p]) => p.includes('/submit-code/'));
    expect(codeCalls).toHaveLength(2);
    expect(codeCalls[1]?.[1]).toMatchObject({ expectedControlVersion: 3 });
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
  });

  it('structured code (program_fill) & path domain (/d/lab1/) disable inputs/pretest/submit while paused and preserve /d/lab1/ on control-status', async () => {
    setLocation(`/d/lab1/paper/${TID}`, `?section=problems&q=${FILL_PID}`);
    const ws = makeWorkspace({ autoSaveBeforeEnd: false });
    let current = makeControl({ controlVersion: 4, paused: false, canWrite: true });
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) return { ...current, serverNow: new Date(Date.now()).toISOString() };
      throw new Error(`unexpected GET ${path}`);
    });
    transport.postJson.mockResolvedValue({ rid: 'rid-fill-1' });

    const bs = makeBootstrap(ws);
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    const fillInput = screen.getByLabelText('第 1 空');
    fireEvent.change(fillInput, { target: { value: '(l + r) / 2' } });
    expect(fillInput).toHaveValue('(l + r) / 2');

    // Poll runs under /d/lab1/ prefix and switches to paused
    current = makeControl({ controlVersion: 5, paused: true, canWrite: false, blockReason: 'exam_control_paused' });
    await advance(5_000);
    const controlPaths = transport.getJson.mock.calls.map(([p]) => p).filter((p) => p.includes('/round/control-status'));
    expect(controlPaths.length).toBeGreaterThan(0);
    expect(controlPaths[0]).toBe(`/d/lab1/paper/${TID}/round/control-status`);
    expect(fillInput).toBeDisabled();
    expect(fillInput).toHaveValue('(l + r) / 2');
    expect(screen.getByRole('button', { name: /运行全部自测/ })).toBeDisabled();

    // Resume (v6) -> re-enabled, manual submit sends expectedControlVersion: 6!
    current = makeControl({ controlVersion: 6, paused: false, canWrite: true });
    await advance(5_000);
    expect(fillInput).not.toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /提交/ }));
      await flushMicrotasks();
    });
    expect(transport.postJson).toHaveBeenCalledWith(
      `/paper/${TID}/submit-code/${FILL_PID}`,
      expect.objectContaining({ expectedControlVersion: 6 }),
      '提交失败。',
    );
  });

  it.each(['browser', 'client'] as const)('handles sleep, clock jump, offline save and reconnect before %s hand-in', async (mode) => {
    const ws = makeWorkspace({ autoSaveBeforeEnd: false });
    ws.mode = mode;
    const bs = makeBootstrap(ws);
    const finishes: unknown[] = [];
    if (mode === 'client') {
      const proof = { uid: 42, domainId: 'system', tid: TID, bindingEpoch: 9, page: 7,
        trace: 'a'.repeat(16), sessionTag: 'c'.repeat(64), stage: 'roundOpened' };
      Object.assign(bs.page.data as object, { vigilPage: proof });
      vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
        if (url.endsWith('/visible')) return Response.json({ confirmed: true, page: 7, trace: proof.trace });
        if (url.endsWith('/finish')) {
          finishes.push(JSON.parse(String(options.body)));
          return Response.json({
            preview: { tid: TID, operationId: 'operation.1', revision: 'd'.repeat(64), action: 'handIn', mode: 'regular', roundId: ROUND_ID },
            result: { operationId: 'operation.1', state: 'accepted', next: 'exit' },
          });
        }
        return Response.json({
          roundId: ROUND_ID, mode: 'regular', paperRev: 'p1', controlVersion: statusFail ? 1 : 3, bindingEpoch: 9, sessionId: 's1',
          items: [{ status: 'empty', pid: SINGLE_PID, revision: 0, updatedAt: null, problemRev: 'q1', answerRev: 'none' }],
        });
      });
    }
    let statusFail = false;
    const current = makeControl({ controlVersion: 3, paused: false, canWrite: true });
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        if (statusFail) throw new Error('offline');
        return { ...current, serverNow: new Date(Date.now()).toISOString() };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    transport.postJson
      .mockRejectedValueOnce(new Error('网络中断，保存失败。'))
      .mockResolvedValueOnce({ accepted: true, changed: [SINGLE_PID], unchanged: [], versions: { [SINGLE_PID]: 1 } })
      .mockResolvedValue({ closed: true, roundId: ROUND_ID });

    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    // OS wall-clock jump +10m does NOT prematurely trigger disconnect read-only
    const originalNow = Date.now;
    const baseReal = originalNow();
    vi.spyOn(Date, 'now').mockImplementation(() => baseReal + 600_000);
    await advance(3_000);
    expect(screen.queryByText(/与服务器失联已超过 15 秒/)).toBeNull();
    vi.mocked(Date.now).mockRestore();

    // Offline first action: save fails, preserves draft, triggers immediate status sync
    const radioB = screen.getByRole('radio', { name: /B\. 队列/ });
    fireEvent.click(radioB);
    const pollsBefore = transport.getJson.mock.calls.filter(([p]) => p.includes('/round/control-status')).length;
    statusFail = true;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /保存本题型答案/ }));
      await flushMicrotasks();
    });
    expect(radioB).toBeChecked();
    const pollsAfterSaveFail = transport.getJson.mock.calls.filter(([p]) => p.includes('/round/control-status')).length;
    expect(pollsAfterSaveFail).toBeGreaterThan(pollsBefore);

    // Tab wake after >=15s unconfirmed immediately flips read-only and polls
    await advance(15_000);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await flushMicrotasks();
    });
    expect(screen.getByText(/与服务器失联已超过 15 秒/)).toBeInTheDocument();

    // Recover -> retry offline save (uses new expectedControlVersion: 3) -> hand-in carries expectedControlVersion: 3
    statusFail = false;
    await advance(5_000);
    expect(screen.queryByText(/与服务器失联已超过 15 秒/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /保存本题型答案/ }));
      await flushMicrotasks();
    });
    expect(transport.postJson).toHaveBeenCalledWith(
      `/paper/${TID}/round/save`,
      expect.objectContaining({ expectedControlVersion: 3 }),
      '保存答案失败。',
    );
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    if (mode === 'client') {
      await act(flushMicrotasks);
      fireEvent.click(screen.getByRole('button', { name: '确认交卷' }));
      await act(flushMicrotasks);
      expect(finishes).toMatchObject([
        { phase: 'preview', bindingEpoch: 9 },
        { phase: 'confirm', bindingEpoch: 9, operationId: 'operation.1', revision: 'd'.repeat(64) },
      ]);
      expect(transport.postJson).toHaveBeenCalledTimes(2);
      return;
    }
    const handInBtns = screen.getAllByRole('button', { name: '交卷' });
    await act(async () => {
      fireEvent.click(handInBtns[handInBtns.length - 1]);
      await flushMicrotasks();
    });
    expect(transport.postJson).toHaveBeenCalledWith(
      `/paper/${TID}/round/hand-in`,
      { roundId: ROUND_ID, expectedControlVersion: 3 },
      '交卷失败。',
    );
  });

  it('aborts superseded in-flight poll on concurrent pollNow() re-entry and ignores stale late failure', async () => {
    const initial = makeControl({ controlVersion: 1, serverNow: BASE_ISO });
    const clock = createAnchoredExamClock(BASE_ISO);
    const signals: AbortSignal[] = [];
    let rejectFirst!: (err: Error) => void;
    let calls = 0;

    const poller = new ExamControlPoller({
      initialStatus: initial,
      clock,
      fetcher: (_url, signal) => {
        calls += 1;
        signals.push(signal);
        if (calls === 1) {
          return new Promise<unknown>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return Promise.resolve(makeControl({
          controlVersion: 2,
          serverNow: '2026-10-18T09:59:02.000Z',
          paused: true,
          canWrite: false,
          blockReason: 'exam_control_paused',
        }));
      },
      onChange: () => {},
    });

    try {
      poller.start();
      const firstRun = poller.pollNow();
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(false);

      vi.advanceTimersByTime(2_000);
      await poller.pollNow();
      expect(signals[0].aborted).toBe(true);
      expect(poller.current().status.controlVersion).toBe(2);
      expect(poller.current().lastPollError).toBeNull();

      rejectFirst(new Error('late stale poll #1 failure'));
      await firstRun;
      expect(poller.current().lastPollError).toBeNull();
      expect(poller.current().status.controlVersion).toBe(2);
    } finally {
      poller.stop();
    }
  });

  it('clears pending pollTimer on pollNow() so the scheduled boundary does not abort an in-flight wake poll (t09-3-02)', async () => {
    const initial = makeControl({ controlVersion: 1, serverNow: BASE_ISO });
    const clock = createAnchoredExamClock(BASE_ISO);
    const signals: AbortSignal[] = [];
    let calls = 0;

    const poller = new ExamControlPoller({
      initialStatus: initial,
      clock,
      pollIntervalMs: 5_000,
      requestTimeoutMs: 4_000,
      disconnectThresholdMs: 15_000,
      fetcher: (_url, signal) => {
        calls += 1;
        signals.push(signal);
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(makeControl({
              controlVersion: calls + 1,
              serverNow: '2026-10-18T09:59:06.000Z',
            }));
          }, 1_500);
        });
      },
      onChange: () => {},
    });

    try {
      poller.start();
      vi.advanceTimersByTime(4_000);
      const wakePoll = poller.pollNow();
      expect(calls).toBe(1);
      expect(signals[0].aborted).toBe(false);

      vi.advanceTimersByTime(1_000);
      expect(calls).toBe(1);
      expect(signals[0].aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(500);
      await wakePoll;
      expect(poller.current().status.controlVersion).toBe(2);

      vi.advanceTimersByTime(5_000);
      expect(calls).toBe(2);
    } finally {
      poller.stop();
    }
  });

  it.each(['manual', 'end', 'uncertain', 'inflight'] as const)('preserves a formal text fill through obscuring (%s)', async (mode) => {
    setLocation(`/paper/${TID}`, `?section=problems&q=${FILL_PID}`);
    const start = '2026-10-18T09:59:20.000Z';
    vi.setSystemTime(Date.parse(start));
    const ws = makeWorkspace({
      control: makeControl({ serverNow: start, controlVersion: 1, effectiveDeadlineAt: END_ISO }),
      autoSaveBeforeEnd: mode === 'end',
    });
    let current = ws.examControl!;
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) {
 return { roundId: ROUND_ID,
        drafts: [{ pid: FILL_PID, answers: { r1: 'A' }, submittedAnswers: { r1: 'A' }, version: 4 }] };
}
      if (path.includes('/round/control-status')) return { ...current, serverNow: new Date(Date.now()).toISOString() };
      throw new Error(`unexpected GET ${path}`);
    });
    const pending = Promise.withResolvers<Record<string, unknown>>();
    if (mode === 'inflight') transport.postJson.mockReturnValueOnce(pending.promise);
    if (mode === 'uncertain') transport.postJson.mockRejectedValueOnce(new Error('回执未送达'));
    transport.postJson.mockResolvedValue({ versions: { [FILL_PID]: 5 } });
    render(<BootstrapProvider bootstrap={makeBootstrap(ws, makeProblems(true, true))}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });
    expect(screen.getByLabelText('第 1 空')).toHaveValue('A');
    fireEvent.change(screen.getByLabelText('第 1 空'), { target: { value: 'B' } });
    if (mode === 'uncertain' || mode === 'inflight') {
      fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
      await act(async () => { await flushMicrotasks(); });
      fireEvent.change(screen.getByLabelText('第 1 空'), { target: { value: 'C' } });
    }
    current = makeControl({
      controlVersion: 2, obscurePaper: true, canWrite: false, blockReason: 'exam_control_network_wait',
      networkWait: { waiting: true, reason: 'switch_machine_lock_pending', obscurePaper: true, confirmedLockUntil: null },
    });
    await advance(5000);
    expect(screen.queryByLabelText('第 1 空')).toBeNull();
    await advance(15000);
    expect(transport.postJson).toHaveBeenCalledTimes(mode === 'uncertain' || mode === 'inflight' ? 1 : 0);
    current = makeControl({ controlVersion: 3, canWrite: true, effectiveDeadlineAt: END_ISO });
    await advance(5000);
    expect(screen.getByLabelText('第 1 空')).toHaveValue(mode === 'uncertain' || mode === 'inflight' ? 'C' : 'B');
    if (mode === 'inflight') {
      await act(async () => {
        pending.resolve({ versions: { [FILL_PID]: 5 } });
        await flushMicrotasks();
      });
      expect(screen.getByLabelText('第 1 空')).toHaveValue('C');
      expect(screen.getByText('还有 1 道题的修改未保存')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
      await act(async () => { await flushMicrotasks(); });
      expect(transport.postJson.mock.calls[1]?.[1]).toMatchObject({
        expectedControlVersion: 3,
        items: [{ pid: FILL_PID, body: { r1: 'C' }, baseVersion: 5 }],
      });
      return;
    }
    if (mode !== 'end') {
      expect(screen.getByText('还有 1 道题的修改未保存')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
      await act(async () => { await flushMicrotasks(); });
    }
    expect(transport.postJson.mock.calls.at(-1)?.[1]).toMatchObject({
      expectedControlVersion: 3, kind: 'program_fill', roundId: ROUND_ID,
      items: [{ pid: FILL_PID, body: { r1: 'B' }, baseVersion: 4 }],
    });
    if (mode === 'uncertain') {
      expect(transport.postJson.mock.calls[1]?.[1]).toEqual({ ...transport.postJson.mock.calls[0]?.[1], expectedControlVersion: 3 });
      expect(screen.getByLabelText('第 1 空')).toHaveValue('C');
      expect(screen.getByText('还有 1 道题的修改未保存')).toBeInTheDocument();
    }
  });

  it('catches up preserved unsaved objective edits when obscurePaper clears inside the final 30s (A50 sibling mount race)', async () => {
    vi.setSystemTime(Date.parse('2026-10-18T09:59:20.000Z'));
    const ws = makeWorkspace({
      autoSaveBeforeEnd: true,
      control: makeControl({
        serverNow: '2026-10-18T09:59:20.000Z',
        controlVersion: 1,
        effectiveDeadlineAt: END_ISO,
      }),
    });
    let current = ws.examControl!;
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        return { ...current, serverNow: new Date(Date.now()).toISOString() };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    transport.postJson.mockResolvedValue({
      accepted: true,
      changed: [SINGLE_PID],
      unchanged: [],
      versions: { [SINGLE_PID]: 1 },
    });

    render(<BootstrapProvider bootstrap={makeBootstrap(ws)}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    fireEvent.click(screen.getByRole('radio', { name: /B\. 队列/ }));
    expect(screen.getByRole('radio', { name: /B\. 队列/ })).toBeChecked();

    current = makeControl({
      controlVersion: 2,
      obscurePaper: true,
      canWrite: false,
      blockReason: 'exam_control_network_wait',
      networkWait: { waiting: true, reason: 'switch_machine_lock_pending', obscurePaper: true, confirmedLockUntil: null },
      effectiveDeadlineAt: END_ISO,
    });
    await advance(5_000);
    expect(screen.queryByRole('radio', { name: /B\. 队列/ })).toBeNull();

    await advance(15_000);
    expect(transport.postJson).not.toHaveBeenCalled();

    current = makeControl({
      controlVersion: 3,
      obscurePaper: false,
      canWrite: true,
      networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: END_ISO },
      effectiveDeadlineAt: END_ISO,
    });
    await advance(5_000);
    expect(screen.getByRole('radio', { name: /B\. 队列/ })).toBeChecked();
    expect(transport.postJson).toHaveBeenCalledWith(
      `/paper/${TID}/round/save`,
      expect.objectContaining({
        roundId: ROUND_ID,
        kind: 'single',
        expectedControlVersion: 3,
      }),
      '保存答案失败。',
    );
  });

  it('does not auto-save partial text-mode program_fill edits typed inside final 30s after empty D-30s check (t09-3-01 / BUG-T09-B3)', async () => {
    setLocation(`/paper/${TID}`, `?section=problems&q=${FILL_PID}`);
    vi.setSystemTime(Date.parse('2026-10-18T09:59:20.000Z'));
    const ws = makeWorkspace({
      autoSaveBeforeEnd: true,
      control: makeControl({
        serverNow: '2026-10-18T09:59:20.000Z',
        controlVersion: 1,
        effectiveDeadlineAt: END_ISO,
      }),
    });
    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        return { ...ws.examControl!, serverNow: new Date(Date.now()).toISOString() };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    transport.postJson.mockResolvedValue({ accepted: true, changed: [], unchanged: [], versions: {} });

    render(
      <BootstrapProvider bootstrap={makeBootstrap(ws, makeProblems(true, true))}>
        <SetWorkspacePage />
      </BootstrapProvider>,
    );
    await act(async () => { await flushMicrotasks(); });

    // Cross D-30s while clean (nothing unsaved)
    await advance(15_000);
    expect(transport.postJson).not.toHaveBeenCalled();

    // Typing a partial 1-char edit at D-25s must NOT trigger an automatic /round/save
    fireEvent.change(screen.getByLabelText('第 1 空'), { target: { value: '(' } });
    await act(async () => { await flushMicrotasks(); });
    expect(transport.postJson).not.toHaveBeenCalled();
  });
});
