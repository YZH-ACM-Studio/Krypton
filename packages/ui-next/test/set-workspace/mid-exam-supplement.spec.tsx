import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import type { StudentExamControlStatus } from '../../src/lib/exam-control-poller.ts';
import {
  hasPendingEndCodeDrafts,
  rememberEndCode,
  saveEndCodeDrafts,
} from '../../src/pages/set-workspace/end-save.ts';
import type { SetWorkspace, WsGroup } from '../../src/pages/set-workspace/model.ts';
import { SetWorkspacePage } from '../../src/pages/set-workspace/page.tsx';
import { paperFromPayload } from '../../src/pages/teach/paper.ts';
import { buildPassRateModel } from '../../src/pages/teach/tabs/overview-pass-rates.tsx';
import { StudentsRosterView } from '../../src/pages/teach/tabs/students-roster.tsx';
import { parseTeachWorkbenchPayload } from '../../src/pages/teach/model.ts';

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

const TID = '64b8000000000000000000d9';
const ROUND_ID = '64b8000000000000000000a1';
const BASE_ISO = '2026-10-18T09:20:00.000Z';
const END_ISO = '2026-10-18T10:00:00.000Z';
const STATUS_URL = `/paper/${TID}/round/control-status`;
const ORIG_SINGLE_PID = 2001;
const ORIG_CODE_PID = 2002;
const SUPP_SINGLE_PID = 2099;
const SUPP_CODE_PID = 2098;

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
    paperVersion: null,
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
  phase?: SetWorkspace['phase'];
  canSubmit?: boolean;
  canFinalize?: boolean;
  autoSaveBeforeEnd?: boolean;
  groups?: WsGroup[];
  officialRound?: SetWorkspace['officialRound'];
  paperVersion?: string;
} = {}): SetWorkspace {
  const control = patch.control ?? makeControl();
  const groups: WsGroup[] = patch.groups ?? [
    {
      kind: 'single',
      no: 1,
      name: '单选题',
      scoreEach: 10,
      items: [{
        pid: ORIG_SINGLE_PID,
        label: '1-1',
        title: '原单选题',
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
        pid: ORIG_CODE_PID,
        label: '2-1',
        title: '原编程题',
        kind: 'programming',
        score: 50,
        state: 'empty',
        submits: 0,
        lastScore: null,
      }],
    },
  ];
  const problemCount = groups.reduce((acc, g) => acc + g.items.length, 0);
  const maxScore = groups.reduce((acc, g) => acc + g.items.reduce((s, item) => s + item.score, 0), 0);
  return {
    kind: 'paper',
    flavor: 'paper',
    codePolicy: 'highest',
    tid: TID,
    title: '考中加题补答测验',
    description: '',
    mode: 'browser',
    phase: patch.phase ?? 'answering',
    locked: null,
    numbering: 'pta',
    rules: {
      autoSaveBeforeEnd: patch.autoSaveBeforeEnd ?? true,
      prohibitCodePaste: false,
      showDifficulty: false,
      discussion: false,
    },
    window: {
      beginAt: '2026-10-18T09:00:00.000Z',
      endAt: END_ISO,
      dueAt: null,
      durationMinutes: 60,
      startAt: '2026-10-18T09:00:00.000Z',
      personalEndAt: control.effectiveDeadlineAt,
      lockAt: null,
    },
    groups,
    totals: {
      problemCount,
      maxScore,
      answered: 0,
      score: null,
      accepted: null,
      showScore: false,
    },
    verdictVisible: false,
    objectiveVerdictVisible: false,
    team: null,
    paper: null,
    announcements: [],
    clarifications: [],
    info: [],
    student: { name: '张三', studentId: '20260001' },
    action: {
      canStart: false,
      canFinalize: patch.canFinalize ?? true,
      canAttend: false,
      canUnrank: false,
      canSubmit: patch.canSubmit ?? true,
      attended: true,
      canRetake: false,
    },
    ...(patch.paperVersion ? { paperVersion: patch.paperVersion } : {}),
    officialRound: patch.officialRound === undefined
      ? {
          id: ROUND_ID,
          roundNo: 1,
          startedAt: '2026-10-18T09:00:00.000Z',
          closedAt: control.roundState === 'closed' ? '2026-10-18T09:10:00.000Z' : null,
          ...(control.supplementPids.length > 0 ? { supplementPids: [...control.supplementPids] } : {}),
        }
      : patch.officialRound,
    examControl: control,
    urls: {
      back: '/paper',
      manage: null,
      overview: `/paper/${TID}`,
      problem: null,
      submit: null,
      pretest: `/p/__PID__/submit?tid=${TID}&pretest=1`,
      submitCode: `/paper/${TID}/submit-code/__PID__`,
      recordDetail: '/record/__RID__',
      records: '/record',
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
  };
}

function makeProblemPayloads(pids: readonly number[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const pid of pids) {
    if (pid === ORIG_SINGLE_PID || pid === SUPP_SINGLE_PID) {
      out[String(pid)] = {
        title: pid === ORIG_SINGLE_PID ? '原单选题' : '新增单选题',
        content: pid === ORIG_SINGLE_PID ? '原题干 2001' : '考中追加题干 2099',
        config: {
          type: 'objective',
          questions: [{ key: 'main', kind: 'single', score: 10, choices: ['选项A', '选项B'] }],
        },
      };
    } else {
      out[String(pid)] = {
        title: pid === ORIG_CODE_PID ? '原编程题' : '新增编程题',
        content: `编程题干 ${pid}`,
        config: { type: 'default', langs: ['cc.cc17o2'] },
      };
    }
  }
  return out;
}

function makeBootstrap(ws: SetWorkspace, pids: readonly number[]): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: BASE_ISO,
    user: {
      id: 42,
      name: 'student',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
    },
    domain: { id: 'system', name: 'Krypton', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'exam_paper.html',
      data: {
        workspace: ws,
        workspaceProblems: makeProblemPayloads(pids),
        langRange: { 'cc.cc17o2': 'C++17' },
      },
    },
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeAll(async () => {
  await Promise.all([
    import('../../src/pages/set-workspace/objective-page.tsx'),
    import('../../src/pages/set-workspace/program-page.tsx'),
    import('../../src/pages/set-workspace/overview.tsx'),
  ]);
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() { return false; },
    }),
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(BASE_ISO));
  transport.getJson.mockReset();
  transport.postJson.mockReset();
  transport.postForm.mockReset();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `/paper/${TID}?section=problems&kind=single`);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('add.2 mid-exam supplement workspace, end-save, and teach tabs', () => {
  it('appends new fixed objective problem in-place on paperVersion bump without wiping unsaved edits', async () => {
    const initialControl = makeControl({ paperVersion: null });
    const initialWs = makeWorkspace({ control: initialControl });

    const appendedControl = makeControl({
      serverNow: '2026-10-18T09:20:05.000Z',
      paperVersion: 1,
    });
    const appendedGroups: WsGroup[] = [
      {
        kind: 'single',
        no: 1,
        name: '单选题',
        scoreEach: 10,
        items: [
          ...initialWs.groups[0].items,
          {
            pid: SUPP_SINGLE_PID,
            label: '1-2',
            title: '新增单选题',
            kind: 'single',
            score: 10,
            state: 'empty',
            submits: 0,
            lastScore: null,
          },
        ],
      },
      initialWs.groups[1],
    ];
    const appendedWs = makeWorkspace({ control: appendedControl, groups: appendedGroups, paperVersion: 'sha-v1' });

    transport.getJson.mockImplementation(async (url: string) => {
      if (url.includes('/round/answers')) {
        return { roundId: ROUND_ID, roundNo: 1, closedAt: null, drafts: [] };
      }
      if (url.includes('/round/control-status')) {
        return appendedControl;
      }
      if (url === `/paper/${TID}` || url.endsWith(`/paper/${TID}`)) {
        return {
          workspace: appendedWs,
          workspaceProblems: makeProblemPayloads([ORIG_SINGLE_PID, SUPP_SINGLE_PID, ORIG_CODE_PID]),
          langRange: { 'cc.cc17o2': 'C++17' },
        };
      }
      throw new Error(`unexpected getJson ${url}`);
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap(initialWs, [ORIG_SINGLE_PID, ORIG_CODE_PID])}>
        <SetWorkspacePage />
      </BootstrapProvider>,
    );
    await flushMicrotasks();

    // Student selects option A on original pid 2001 (unsaved!)
    const optionA = screen.getByRole('radio', { name: /选项A/ });
    fireEvent.click(optionA);
    expect((optionA as HTMLInputElement).checked).toBe(true);

    // Advance 5s to trigger control-status poll with paperVersion=1
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    await flushMicrotasks();

    // New problem 2099 MUST appear in-place AND unsaved selection on 2001 MUST be preserved!
    expect(screen.getByText(/考中追加题干 2099/)).toBeTruthy();
    expect(screen.getByText(/教师新增了 1 道固定题/)).toBeTruthy();
    const radiosAfter = screen.getAllByRole('radio', { name: /选项A/ }) as HTMLInputElement[];
    expect(radiosAfter[0].checked).toBe(true);
    expect(radiosAfter[1].checked).toBe(false);
  });

  it('retries failed in-place paper sync when clicking 重试同步 even if paperVersion is unchanged', async () => {
    const initialControl = makeControl({ paperVersion: null });
    const initialWs = makeWorkspace({ control: initialControl });
    const appendedControl = makeControl({ paperVersion: 1, serverNow: '2026-10-18T09:20:05.000Z' });
    const appendedGroups: WsGroup[] = [
      {
        kind: 'single',
        no: 1,
        name: '单选题',
        scoreEach: 10,
        items: [
          ...initialWs.groups[0].items,
          {
            pid: SUPP_SINGLE_PID,
            label: '1-2',
            title: '重试拉回的新增单选题',
            kind: 'single',
            score: 10,
            state: 'empty',
            submits: 0,
            lastScore: null,
          },
        ],
      },
      initialWs.groups[1],
    ];
    const appendedWs = makeWorkspace({ control: appendedControl, groups: appendedGroups, paperVersion: 'sha-v1' });
    let overviewAttempts = 0;

    transport.getJson.mockImplementation(async (url: string) => {
      if (url.includes('/round/answers')) {
        return { roundId: ROUND_ID, roundNo: 1, closedAt: null, drafts: [] };
      }
      if (url.includes('/round/control-status')) {
        return appendedControl;
      }
      if (url === `/paper/${TID}` || url.endsWith(`/paper/${TID}`)) {
        overviewAttempts += 1;
        if (overviewAttempts === 1) throw new Error('网络瞬断');
        return {
          workspace: appendedWs,
          workspaceProblems: makeProblemPayloads([ORIG_SINGLE_PID, SUPP_SINGLE_PID, ORIG_CODE_PID]),
          langRange: { 'cc.cc17o2': 'C++17' },
        };
      }
      throw new Error(`unexpected getJson ${url}`);
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap(initialWs, [ORIG_SINGLE_PID, ORIG_CODE_PID])}>
        <SetWorkspacePage />
      </BootstrapProvider>,
    );
    await flushMicrotasks();

    // Unsaved edit on original problem 2001
    const optionA = screen.getByRole('radio', { name: /选项A/ });
    fireEvent.click(optionA);
    expect((optionA as HTMLInputElement).checked).toBe(true);

    // First poll triggers overview fetch which fails transiently
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    await flushMicrotasks();
    expect(overviewAttempts).toBe(1);
    expect(screen.getByText(/同步考中新增题目失败：网络瞬断/)).toBeTruthy();

    // Click 重试同步 while control-status continues returning identical paperVersion=1
    fireEvent.click(screen.getByRole('button', { name: '重试同步' }));
    await flushMicrotasks();

    expect(overviewAttempts).toBe(2);
    expect(screen.queryByText(/同步考中新增题目失败/)).toBeNull();
    expect(screen.getByText(/考中追加题干 2099/)).toBeTruthy();
    expect(screen.getByText(/教师新增了 1 道固定题/)).toBeTruthy();
    const radiosAfter = screen.getAllByRole('radio', { name: /选项A/ }) as HTMLInputElement[];
    expect(radiosAfter[0].checked).toBe(true);
    expect(radiosAfter[1].checked).toBe(false);
  });

  it('locks original problems and only saves supplement PIDs in voluntary hand-in supplement mode, and renders supplement hand-in control', async () => {
    const suppControl = makeControl({
      entryStage: 'supplement_answering',
      roundState: 'closed',
      closeReason: 'student_hand_in',
      paperVersion: 1,
      supplementPids: [SUPP_SINGLE_PID],
      canWrite: true,
    });
    const groups: WsGroup[] = [
      {
        kind: 'single',
        no: 1,
        name: '单选题',
        scoreEach: 10,
        items: [
          {
            pid: ORIG_SINGLE_PID,
            label: '1-1',
            title: '原单选题',
            kind: 'single',
            score: 10,
            state: 'submitted',
            submits: 1,
            lastScore: null,
          },
          {
            pid: SUPP_SINGLE_PID,
            label: '1-2',
            title: '新增单选题',
            kind: 'single',
            score: 10,
            state: 'empty',
            submits: 0,
            lastScore: null,
          },
        ],
      },
    ];
    const ws = makeWorkspace({ control: suppControl, groups, phase: 'answering', canFinalize: true, canSubmit: true });

    transport.getJson.mockImplementation(async (url: string) => {
      if (url.includes('/round/answers')) {
        return {
          roundId: ROUND_ID,
          roundNo: 1,
          closedAt: '2026-10-18T09:10:00.000Z',
          drafts: [{ pid: ORIG_SINGLE_PID, answers: { main: 'A' }, submittedAnswers: { main: 'A' }, version: 1 }],
        };
      }
      if (url.includes('/round/control-status')) return suppControl;
      throw new Error(`unexpected getJson ${url}`);
    });
    transport.postJson.mockImplementation(async (url: string) => {
      if (url.includes('/round/save')) {
        return {
          changed: [SUPP_SINGLE_PID],
          unchanged: [],
          versions: { [String(SUPP_SINGLE_PID)]: 1 },
          drafts: [
            { pid: ORIG_SINGLE_PID, answers: { main: 'A' }, submittedAnswers: { main: 'A' }, version: 1 },
            { pid: SUPP_SINGLE_PID, answers: { main: 'B' }, submittedAnswers: { main: 'B' }, version: 1 },
          ],
        };
      }
      return { closed: true, supplementClosed: true, roundId: ROUND_ID };
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap(ws, [ORIG_SINGLE_PID, SUPP_SINGLE_PID])}>
        <SetWorkspacePage />
      </BootstrapProvider>,
    );
    await flushMicrotasks();

    // Shell button says 交回新增题 (NOT 交卷) and original pid 2001 is locked while supplement pid 2099 is editable
    expect(screen.getByRole('button', { name: '交回新增题' })).toBeTruthy();
    expect(screen.getByText('原题已锁定')).toBeTruthy();
    expect(screen.getByText('新增补答题')).toBeTruthy();

    const radiosA = screen.getAllByRole('radio', { name: /选项A/ }) as HTMLInputElement[];
    const radiosB = screen.getAllByRole('radio', { name: /选项B/ }) as HTMLInputElement[];
    expect(radiosA[0].disabled).toBe(true);
    expect(radiosB[0].disabled).toBe(true);
    expect(radiosB[1].disabled).toBe(false);

    // Edit supplement pid 2099 and save -> payload MUST contain ONLY pid 2099
    fireEvent.click(radiosB[1]);
    const saveBtn = screen.getByRole('button', { name: /保存本题型答案/ });
    fireEvent.click(saveBtn);
    await flushMicrotasks();

    const saveCall = transport.postJson.mock.calls.find(([url]) => url.includes('/round/save'));
    expect(saveCall).toBeTruthy();
    const savedItems = saveCall![1].items as Array<{ pid: number }>;
    expect(savedItems.map((item) => item.pid)).toEqual([SUPP_SINGLE_PID]);

    // Clicking 交回新增题 opens the supplement confirmation dialog and posts to round/hand-in
    fireEvent.click(screen.getByRole('button', { name: '交回新增题' }));
    await flushMicrotasks();
    expect(screen.getByText('交回新增题？')).toBeTruthy();
    const confirmButtons = screen.getAllByRole('button', { name: '交回新增题' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
    await flushMicrotasks();
    const handInCall = transport.postJson.mock.calls.find(([url]) => url.includes('/round/hand-in'));
    expect(handInCall).toBeTruthy();
    expect(handInCall![1].roundId).toBe(ROUND_ID);
  });

  it('locks original programming problem in supplement mode with readonly notice and no submit/pretest', async () => {
    window.history.replaceState({}, '', `/paper/${TID}?section=problems&q=${ORIG_CODE_PID}`);
    const suppControl = makeControl({
      entryStage: 'supplement_answering',
      roundState: 'closed',
      closeReason: 'student_hand_in',
      paperVersion: 1,
      supplementPids: [SUPP_CODE_PID],
      canWrite: true,
    });
    const groups: WsGroup[] = [{
      kind: 'programming',
      no: 1,
      name: '编程题',
      scoreEach: 50,
      items: [
        { pid: ORIG_CODE_PID, label: '1-1', title: '原编程题', kind: 'programming', score: 50, state: 'submitted', submits: 1, lastScore: null },
        { pid: SUPP_CODE_PID, label: '1-2', title: '新增编程题', kind: 'programming', score: 10, state: 'empty', submits: 0, lastScore: null },
      ],
    }];
    const ws = makeWorkspace({ control: suppControl, groups, phase: 'answering', canFinalize: true, canSubmit: true });
    transport.getJson.mockImplementation(async (url: string) => {
      if (url.includes('/round/answers')) return { roundId: ROUND_ID, roundNo: 1, closedAt: '2026-10-18T09:10:00.000Z', drafts: [] };
      if (url.includes('/round/control-status')) return suppControl;
      return { rdocs: [], page: 1, pageSize: 20 };
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap(ws, [ORIG_CODE_PID, SUPP_CODE_PID])}>
        <SetWorkspacePage />
      </BootstrapProvider>,
    );
    await flushMicrotasks();

    expect(screen.getByText('原题已锁定')).toBeTruthy();
    expect(screen.getByText(/原题已锁定：本场补答期间不能修改、自测或重新提交原题代码/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^提交$/ })).toBeNull();
  });

  it('shows supplement entry on overview for voluntary hand-in and hides it completely for forced hand-in (a67)', async () => {
    window.history.replaceState({}, '', `/paper/${TID}?section=overview`);

    const suppControl = makeControl({
      entryStage: 'supplement_answering',
      roundState: 'closed',
      closeReason: 'student_hand_in',
      paperVersion: 1,
      supplementPids: [SUPP_SINGLE_PID],
      canWrite: true,
    });
    const suppWs = makeWorkspace({
      control: suppControl,
      phase: 'answering',
      groups: [{
        kind: 'single',
        no: 1,
        name: '单选题',
        scoreEach: 10,
        items: [
          { pid: ORIG_SINGLE_PID, label: '1-1', title: '原单选', kind: 'single', score: 10, state: 'submitted', submits: 1, lastScore: null },
          { pid: SUPP_SINGLE_PID, label: '1-2', title: '新增单选', kind: 'single', score: 10, state: 'empty', submits: 0, lastScore: null },
        ],
      }],
    });
    transport.getJson.mockResolvedValue({ roundId: ROUND_ID, roundNo: 1, closedAt: '2026-10-18T09:10:00.000Z', drafts: [] });

    const { unmount } = render(
      <BootstrapProvider bootstrap={makeBootstrap(suppWs, [ORIG_SINGLE_PID, SUPP_SINGLE_PID])}>
        <SetWorkspacePage />
      </BootstrapProvider>,
    );
    await flushMicrotasks();
    expect(screen.getByRole('link', { name: '补答新增题' })).toBeTruthy();
    unmount();

    // Forced hand-in student: ZERO supplement entry
    const forcedControl = makeControl({
      entryStage: 'finished',
      roundState: 'closed',
      closeReason: 'admin_force_hand_in',
      paperVersion: null,
      supplementPids: [],
      canWrite: false,
    });
    const forcedWs = makeWorkspace({
      control: forcedControl,
      phase: 'submitted',
      canSubmit: false,
      canFinalize: false,
    });
    render(
      <BootstrapProvider bootstrap={makeBootstrap(forcedWs, [ORIG_SINGLE_PID, ORIG_CODE_PID])}>
        <SetWorkspacePage />
      </BootstrapProvider>,
    );
    await flushMicrotasks();
    expect(screen.queryByRole('link', { name: '补答新增题' })).toBeNull();
    expect(screen.queryByRole('button', { name: '交回新增题' })).toBeNull();
  });

  it('skips locked original code drafts during 30s end-save in supplement mode (a66)', async () => {
    const owner = { domain: { id: 'system' }, user: { id: 42 } };
    const openWs = makeWorkspace({
      control: makeControl({ roundState: 'open', supplementPids: [] }),
      groups: [{
        kind: 'programming',
        no: 1,
        name: '编程题',
        scoreEach: 50,
        items: [
          { pid: ORIG_CODE_PID, label: '1-1', title: '原编程题', kind: 'programming', score: 50, state: 'empty', submits: 0, lastScore: null },
          { pid: SUPP_CODE_PID, label: '1-2', title: '新增编程题', kind: 'programming', score: 10, state: 'empty', submits: 0, lastScore: null },
        ],
      }],
    });
    // Student had an unsubmitted local code draft for original pid 2002 before handing in
    rememberEndCode(openWs, owner, ORIG_CODE_PID, 'int main(){return 1;}', 'cc.cc17o2');

    const suppWs = makeWorkspace({
      control: makeControl({
        entryStage: 'supplement_answering',
        roundState: 'closed',
        closeReason: 'student_hand_in',
        paperVersion: 1,
        supplementPids: [SUPP_CODE_PID],
        canWrite: true,
      }),
      groups: openWs.groups,
    });
    // With ONLY locked original pid 2002 in storage, hasPendingEndCodeDrafts MUST be false
    expect(hasPendingEndCodeDrafts(suppWs, owner)).toBe(false);

    // Add a draft for supplement pid 2098 -> ONLY pid 2098 is pending and posted!
    rememberEndCode(suppWs, owner, SUPP_CODE_PID, 'int main(){return 2;}', 'cc.cc17o2');
    expect(hasPendingEndCodeDrafts(suppWs, owner)).toBe(true);

    const postedUrls: string[] = [];
    await saveEndCodeDrafts(suppWs, owner, async (url) => {
      postedUrls.push(url);
      return { rid: 'rid-supp-2098' };
    });
    expect(postedUrls).toEqual([`/paper/${TID}/submit-code/${SUPP_CODE_PID}`]);
  });

  it('shows supplement_answering count on teach roster and appended fixed problems on legacy draw.quotas overview pass rates through parseTeachWorkbenchPayload (a81-a86)', async () => {
    const rawPayload = {
      container: {
        type: 'exam',
        id: TID,
        rule: 'exam',
        title: '配额抽题考试',
        status: 'running',
        beginAt: '2026-10-18T09:00:00.000Z',
        endAt: END_ISO,
        durationMinutes: 60,
        penaltySince: null,
        lockAt: null,
        audience: { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null },
        owner: { uid: 1, name: 'teacher' },
        maintainers: [],
        createdAt: '2026-10-18T08:00:00.000Z',
        schoolShared: null,
        copiedFrom: null,
        examPassScore: null,
        examAttemptLimit: null,
        participationMode: 'individual',
        vigilEnabled: true,
        entryMode: 'open',
        setPublication: 'published',
        setPurpose: 'exam',
        setCodePolicy: 'highest',
        links: {
          studentView: `/paper/${TID}`,
          scoreboard: null,
          manage: null,
          users: null,
          clarification: null,
          grading: null,
          teams: null,
          balloon: null,
          print: null,
          code: null,
          files: '/files',
          redemption: null,
        },
      },
      paper: {
        problems: [
          { docId: ORIG_SINGLE_PID, pid: 'P2001', title: '单选1', kind: 'single', score: 50, hidden: false, mine: true, difficulty: null },
          { docId: 2003, pid: 'P2003', title: '单选2', kind: 'single', score: 50, hidden: false, mine: true, difficulty: null },
          { docId: 2004, pid: 'P2004', title: '未配额旧题', kind: 'true_false', score: 10, hidden: false, mine: true, difficulty: null },
          { docId: SUPP_CODE_PID, pid: 'P2098', title: '考中追加编程', kind: 'programming', score: 10, hidden: false, mine: true, difficulty: null, appendedBatchOrder: 1 },
        ],
        stages: null,
        examPaperQuotas: { single: 1 },
      },
      stats: {
        participantCount: 2,
        startedCount: 2,
        finalizedCount: 1,
        submittedCount: 2,
        recordCount: 3,
        audienceCount: 2,
        problemStats: [
          { docId: ORIG_SINGLE_PID, accepted: 1, attempted: 1 },
          { docId: 2003, accepted: 0, attempted: 1 },
          { docId: 2004, accepted: 0, attempted: 0 },
          { docId: SUPP_CODE_PID, accepted: 1, attempted: 2 },
        ],
      },
      capabilities: {
        canDelete: true,
        canShare: true,
        canGrade: true,
        canManageTeamBatches: false,
        isSystemAdmin: false,
        canPin: false,
        canViewGrades: true,
        canViewRoster: true,
        canEditContent: true,
        canManageExamAnswers: true,
      },
    };

    // Real parser boundary MUST preserve appendedBatchOrder on both TeachPaperProblem and PaperItem
    const payload = parseTeachWorkbenchPayload(rawPayload);
    expect(payload.paper.problems.find((p) => p.docId === SUPP_CODE_PID)?.appendedBatchOrder).toBe(1);
    expect(payload.paper.problems.find((p) => p.docId === 2004)?.appendedBatchOrder).toBeUndefined();
    const paperState = paperFromPayload(payload.paper, payload.container);
    expect(paperState.items.find((item) => item.docId === SUPP_CODE_PID)?.appendedBatchOrder).toBe(1);
    expect(paperState.items.find((item) => item.docId === 2004)?.appendedBatchOrder).toBeUndefined();

    // Non-positive or non-integer appendedBatchOrder MUST fail closed at parse boundary
    expect(() => parseTeachWorkbenchPayload({
      ...rawPayload,
      paper: {
        ...rawPayload.paper,
        problems: [{ ...rawPayload.paper.problems[3], appendedBatchOrder: 0 }],
      },
    })).toThrow(TypeError);

    // Legacy draw.quotas overview pass rates MUST include appended fixed programming pid 2098 while ignoring unquoted pid 2004
    const model = buildPassRateModel(payload);
    expect(model.status).toBe('ready');
    if (model.status === 'ready') {
      expect(model.perUnitCount).toBe(2);
      expect(model.sections.find((s) => s.kind === 'true_false')).toBeUndefined();
      const progSection = model.sections.find((s) => s.kind === 'programming');
      expect(progSection).toBeTruthy();
      expect(progSection!.isDraw).toBe(false);
      expect(progSection!.rows.map((r) => r.docId)).toEqual([SUPP_CODE_PID]);
      expect(progSection!.rate).toBe(50);
    }

    // Teacher students roster renders 补答中 + 待补答 1 题 badge
    transport.getJson.mockResolvedValue({
      participationMode: 'individual',
      rosterSource: 'entered_only',
      seatPlanMeta: null,
      warning: null,
      warningMessage: null,
      serverNow: BASE_ISO,
      contestEndAt: END_ISO,
      totalCount: 1,
      enteredCount: 1,
      pausedCount: 0,
      filteredCount: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
      groups: [],
      canManageExamAnswers: true,
      canEditContent: true,
      problemSummary: null,
      items: [{
        uid: 42,
        uname: 'student42',
        studentId: '20260042',
        realName: '李四',
        groupIds: [],
        inExpectedRoster: true,
        seat: null,
        entered: true,
        firstEnteredAt: '2026-10-18T09:00:00.000Z',
        entryStage: 'supplement_answering',
        stage: 'supplement_answering',
        paused: false,
        pausedAt: null,
        controlVersion: 2,
        networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
        roundNo: 1,
        roundState: 'closed',
        closeReason: 'student_hand_in',
        startedAt: '2026-10-18T09:00:00.000Z',
        baseDeadlineAt: END_ISO,
        effectiveDeadlineAt: END_ISO,
        supplementCount: 1,
      }],
      teamItems: [],
    });

    render(<StudentsRosterView payload={payload} />);
    await flushMicrotasks();
    expect(screen.getByText('补答中')).toBeTruthy();
    expect(screen.getByText('待补答 1 题')).toBeTruthy();
  });
});
