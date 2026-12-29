import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import type { StudentExamControlStatus } from '../../src/lib/exam-control-poller.ts';
import { flushEndCodeDrafts, readEndCodeDrafts, rememberEndCode } from '../../src/pages/set-workspace/end-save.ts';
import type { SetWorkspace } from '../../src/pages/set-workspace/model.ts';
import { SetWorkspacePage } from '../../src/pages/set-workspace/page.tsx';

const transport = vi.hoisted(() => ({
  getJson: vi.fn<(path: string, fallback: string, options?: { signal?: AbortSignal }) => Promise<unknown>>(),
  postJson: vi.fn<(path: string, body: Record<string, unknown>, fallback: string) => Promise<Record<string, unknown>>>(),
}));

vi.mock('@/pages/teach/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/pages/teach/api')>();
  return {
    ...actual,
    getJson: transport.getJson,
    postJson: transport.postJson,
  };
});

const TID = '64b8000000000000000000d9';
const ROUND_ID = '64b8000000000000000000r9';
const START_ISO = '2026-10-18T09:59:20.000Z';
const D1_ISO = '2026-10-18T10:00:00.000Z';
const D2_ISO = '2026-10-18T10:05:00.000Z';
const SINGLE_PID = 3001;
const PROGRAM_PID = 3002;

function makeControl(patch: Partial<StudentExamControlStatus> = {}): StudentExamControlStatus {
  return {
    domainId: 'system',
    tid: TID,
    serverNow: START_ISO,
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
    contestEndAt: D1_ISO,
    baseDeadlineAt: D1_ISO,
    effectiveDeadlineAt: D1_ISO,
    paperVersion: 1,
    supplementPids: [],
    canWrite: true,
    canStart: false,
    obscurePaper: false,
    earlyHandInAllowed: true,
    statusUrl: `/paper/${TID}/round/control-status`,
    blockReason: null,
    ...patch,
  };
}

function makeWorkspace(control: StudentExamControlStatus): SetWorkspace {
  return {
    kind: 'paper',
    flavor: 'paper',
    codePolicy: 'highest',
    tid: TID,
    title: '期末正式机考',
    description: '考试说明',
    mode: 'client',
    phase: 'answering',
    locked: null,
    numbering: 'pta',
    rules: {
      autoSaveBeforeEnd: true,
      prohibitCodePaste: false,
      showDifficulty: false,
      discussion: false,
    },
    officialRound: { id: ROUND_ID, roundNo: 1, startedAt: '2026-10-18T09:00:00.000Z', closedAt: null },
    window: {
      beginAt: '2026-10-18T09:00:00.000Z',
      endAt: D1_ISO,
      dueAt: null,
      durationMinutes: 60,
      startAt: '2026-10-18T09:00:00.000Z',
      personalEndAt: control.effectiveDeadlineAt,
      lockAt: null,
    },
    groups: [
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
    ],
    totals: { problemCount: 2, maxScore: 60, answered: 0, score: null, accepted: null, showScore: false },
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
      canFinalize: true,
      canAttend: false,
      canUnrank: false,
      canSubmit: true,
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

function makeBootstrap(ws: SetWorkspace): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    theme: 'light',
    generatedAt: ws.examControl?.serverNow ?? START_ISO,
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
    urls: { home: '/', problemDetail: '/p/__PID__' } as KryptonBootstrap['urls'],
    page: {
      templateName: 'exam_paper.html',
      data: {
        workspace: ws,
        workspaceProblems: {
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
            config: { type: 'default', langs: ['cc.cc17o2'] },
          },
        },
        langRange: { 'cc.cc17o2': 'C++17' },
      },
    },
  };
}

let restoreLocation = () => {};

function setLocation(pathname: string, search: string): void {
  const original = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...original,
      origin: 'http://localhost',
      pathname,
      search,
      href: `http://localhost${pathname}${search}`,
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
    import('../../src/pages/set-workspace/objective-page.tsx'),
    import('../../src/pages/set-workspace/program-page.tsx'),
    import('../../src/pages/set-workspace/overview.tsx'),
  ]);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(START_ISO));
  localStorage.clear();
  sessionStorage.clear();
  flushEndCodeDrafts();
  transport.getJson.mockReset();
  transport.postJson.mockReset();
  setLocation(`/paper/${TID}`, '?section=problems&kind=single');
});

afterEach(() => {
  cleanup();
  flushEndCodeDrafts();
  restoreLocation();
  restoreLocation = () => {};
  vi.useRealTimers();
});

describe('endSaveBanner deadline change reset (UI-09)', () => {
  it('re-runs pre-end auto-save after save at D1 -> extend to D2 -> new edits -> reduce back to D1', async () => {
    const initialControl = makeControl({ controlVersion: 1, effectiveDeadlineAt: D1_ISO });
    let current = initialControl;
    const ws = makeWorkspace(initialControl);
    const owner = { domain: { id: 'system' }, user: { id: 42 } };
    rememberEndCode(ws, owner, PROGRAM_PID, 'int main(){return 1;}', 'cc.cc17o2');

    transport.getJson.mockImplementation(async (path) => {
      if (path.includes('/round/answers')) return { roundId: ROUND_ID, drafts: [] };
      if (path.includes('/round/control-status')) {
        return { ...current, serverNow: new Date(Date.now()).toISOString() };
      }
      throw new Error(`unexpected GET ${path}`);
    });

    let saveVersion = 0;
    transport.postJson.mockImplementation(async (path) => {
      if (path.includes('/round/save')) {
        saveVersion += 1;
        return { accepted: true, changed: [SINGLE_PID], unchanged: [], versions: { [SINGLE_PID]: saveVersion } };
      }
      if (path.includes('/submit-code/')) {
        return { rid: `rid-autosave-${saveVersion}` };
      }
      throw new Error(`unexpected POST ${path}`);
    });

    render(<BootstrapProvider bootstrap={makeBootstrap(ws)}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await flushMicrotasks(); });

    // Edit objective answer before D1-30s (09:59:20)
    fireEvent.click(screen.getByRole('radio', { name: /B\. 队列/ }));

    // 09:59:30 -> 1st auto-save completes for D1
    await advance(10_000);
    expect(transport.postJson).toHaveBeenCalledTimes(2);
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);

    // 09:59:45 -> teacher extends deadline to D2 (10:05:00)
    current = makeControl({ controlVersion: 2, effectiveDeadlineAt: D2_ISO });
    await advance(15_000);
    expect(screen.getByText(/已启用结束前保存/)).toBeInTheDocument();

    // Student edits objective + code during extended window
    fireEvent.click(screen.getByRole('radio', { name: /A\. 栈/ }));
    rememberEndCode(ws, owner, PROGRAM_PID, 'int main(){return 2;}', 'cc.cc17o2');

    // 09:59:50 -> teacher reduces deadline back to original D1 (10:00:00)
    current = makeControl({ controlVersion: 3, effectiveDeadlineAt: D1_ISO });
    await advance(5_000);

    // MUST NOT skip saving the new edits because completedDeadlineRef still held D1!
    expect(transport.postJson).toHaveBeenCalledTimes(4);
    const recentCalls = transport.postJson.mock.calls.slice(2);
    expect(recentCalls.some(([p, body]) => p.includes('/round/save') && body.expectedControlVersion === 3)).toBe(true);
    expect(recentCalls.some(([p, body]) => p.includes('/submit-code/') && body.expectedControlVersion === 3)).toBe(true);
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
  });
});
