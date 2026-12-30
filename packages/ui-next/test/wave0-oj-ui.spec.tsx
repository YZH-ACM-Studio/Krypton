import { createDraftConfig } from '@hydrooj/common';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PracticeIntegrityPolicyPanel } from '../src/components/practice-integrity-policy-panel';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { postContestProblemEntryUrl } from '../src/lib/contest-exam-display';
import { examModeTidFromPath, isExamModeSelectorPath, paperTidFromPath } from '../src/lib/exam-mode-path';
import { AppShell } from '../src/router';
import {
  fetchSelfCheckStatus,
  loadReferenceSolutionFromTestdata,
  runSelfCheck,
  saveReferenceSolution,
} from '../src/lib/problem-self-check';
import { uploadUserFile } from '../src/lib/upload';
import type { VigilRecording, VigilStudentCard } from '../src/lib/vigil-api';
import { DomainDashboardPage, ManageDashboardPage } from '../src/pages/admin';
import { CourseEditPage } from '../src/pages/course/editor';
import { ChapterPanel } from '../src/pages/course/workbench/chapter-panel';
import { BsodPage, ErrorPage } from '../src/pages/error';
import { AdminTasksCandidatesPage, AdminTasksListPage, AdminTasksScoresPage, AdminTasksStatsPage } from '../src/pages/admin-tasks';
import { ProblemCreateHubPage } from '../src/pages/problem-create-hub';
import { ProblemMinePage } from '../src/pages/problem-mine';
import { CalendarMonth } from '../src/pages/problem-sets/calendar-month';
import type { MonthCell } from '../src/pages/problem-sets/calendar-layout';
import { RedeemPage } from '../src/pages/redeem';
import { RedemptionCodeManagePage } from '../src/pages/redemption-manage';
import {
  flushEndCodeDrafts,
  readEndCodeDrafts,
  rememberEndCode,
  saveEndCodeDrafts,
} from '../src/pages/set-workspace/end-save';
import type { SetWorkspace } from '../src/pages/set-workspace/model';
import { SetWorkspacePage } from '../src/pages/set-workspace/page';
import { TaskCenterPage, TaskDetailPage, TaskMyPage } from '../src/pages/tasks';
import { TeamBatchesPage } from '../src/pages/team-batches';
import { PlannedTeamBatchSection, VerifierSection } from '../src/pages/teach/advanced/contest-sections';
import { buildGrades, parseScoreboard } from '../src/pages/teach/grades-model';
import { parseTeachWorkbenchPayload, type TeachWorkbenchPayload } from '../src/pages/teach/model';
import { paperFromPayload } from '../src/pages/teach/paper';
import { LegacySnapshotProvider, WorkbenchDirtyProvider } from '../src/pages/teach/settings-kit';
import { ManagementTab } from '../src/pages/teach/tabs/management';
import { SetAdvancedSettings } from '../src/pages/teach/tabs/set-advanced-settings';
import { TeachWorkbenchPage } from '../src/pages/teach/workbench';
import { TrainingDetailPage } from '../src/pages/training';
import { UserSettingsPage } from '../src/pages/user-account-settings-page';
import { RecordingPlaybackDialog } from '../src/pages/vigil/recording-playback-dialog';

const vigilMocks = vi.hoisted(() => ({
  listContestRecordings: vi.fn<() => Promise<VigilRecording[]>>(),
  probeRecordingDuration: vi.fn<(url: string) => Promise<number>>(),
}));

const objectiveMock = vi.hoisted(() => ({
  save: vi.fn<() => Promise<boolean>>(),
  hasUnsaved: vi.fn<() => boolean>(),
  discard: vi.fn<() => void>(),
}));

vi.mock('@/lib/vigil-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/vigil-api')>()),
  listContestRecordings: vigilMocks.listContestRecordings,
}));

vi.mock('@/pages/vigil/recording-timeline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/pages/vigil/recording-timeline')>()),
  probeRecordingDuration: vigilMocks.probeRecordingDuration,
}));

vi.mock('@/components/markdown-renderer', () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange?: (next: string) => void }) => (
    <textarea aria-label="md-editor" value={value} onChange={(event) => onChange?.(event.currentTarget.value)} />
  ),
}));

vi.mock('../src/pages/set-workspace/objective-page', async () => {
  const { useEffect } = await import('react');
  return {
    ObjectiveKindPage: ({
      registerObjectiveAnswers,
    }: {
      registerObjectiveAnswers: (actions: {
        hasUnsaved: () => boolean;
        save: () => Promise<boolean>;
        discard: () => void;
      }) => () => void;
    }) => {
      useEffect(
        () =>
          registerObjectiveAnswers({
            hasUnsaved: objectiveMock.hasUnsaved,
            save: objectiveMock.save,
            discard: objectiveMock.discard,
          }),
        [registerObjectiveAnswers],
      );
      return <div>objective-mock</div>;
    },
  };
});

function makeBootstrap(templateName: string, data: unknown, overrides: Partial<KryptonBootstrap> = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-01T08:00:00.000Z',
    user: {
      id: 7,
      name: 'teacher',
      mail: 'teacher@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
      canTeach: true,
    },
    domain: { id: 'schoolA', name: '学院 A', bulletin: '', avatar: '' },
    urls: {
      home: '/d/schoolA/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/training',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/home/domain',
      messages: '/home/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/home/settings',
      security: '/home/security',
      files: '/home/files',
      records: '/record',
      domainDashboard: '/domain/dashboard',
      domainPermission: '/domain/permission',
      manage: '/manage',
      status: '/manage/status',
      problemDetail: '/p/__PID__',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
      trainingDetail: '/training/__TID__',
      discussionDetail: '/discuss/__DID__',
      discussionNode: '/discuss/node/__TYPE__/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: { templateName, data },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function redirectedResponse(url: string): Response {
  const res = new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  Object.defineProperty(res, 'redirected', { value: true });
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

function makeWorkspace(overrides: Partial<SetWorkspace> = {}): SetWorkspace {
  return {
    kind: 'paper',
    flavor: 'paper',
    tid: 'set-wave0',
    title: '期中考试',
    description: '',
    mode: 'browser',
    phase: 'answering',
    locked: null,
    numbering: 'pta',
    rules: { autoSaveBeforeEnd: true, prohibitCodePaste: false, showDifficulty: false, discussion: false },
    officialRound: { id: 'round-1', roundNo: 1, startedAt: '2099-01-01T10:00:00Z', closedAt: null },
    codePolicy: 'highest',
    window: {
      beginAt: '2099-01-01T10:00:00Z',
      endAt: '2099-01-01T12:00:00Z',
      personalEndAt: '2099-01-01T11:00:00Z',
      startAt: '2099-01-01T10:00:00Z',
      durationMinutes: 60,
      dueAt: null,
      lockAt: null,
    },
    groups: [
      {
        kind: 'single',
        no: 1,
        name: '单选题',
        scoreEach: 10,
        items: [{ pid: 10, label: '1-1', title: '单选', kind: 'single', score: 10, state: 'empty', submits: 0, lastScore: null }],
      },
      {
        kind: 'programming',
        no: 2,
        name: '编程题',
        scoreEach: 50,
        items: [
          { pid: 1, label: '2-1', title: '题一', kind: 'programming', score: 50, state: 'empty', submits: 0, lastScore: null },
          { pid: 2, label: '2-2', title: '题二', kind: 'programming', score: 50, state: 'empty', submits: 0, lastScore: null },
          { pid: 3, label: '2-3', title: '已移除', kind: 'programming', score: 50, excluded: true, state: 'empty', submits: 0, lastScore: null },
        ],
      },
    ],
    totals: { problemCount: 3, maxScore: 110, answered: 0, score: null, accepted: null, showScore: false },
    verdictVisible: false,
    objectiveVerdictVisible: false,
    team: null,
    paper: null,
    announcements: [],
    clarifications: [],
    info: [],
    student: { name: '学生', studentId: '2026001' },
    action: { canStart: false, canFinalize: true, canAttend: false, canUnrank: false, canSubmit: true, attended: true, canRetake: false },
    urls: {
      back: null,
      manage: null,
      overview: '/paper/set-wave0',
      problem: null,
      submit: null,
      pretest: null,
      submitCode: '/paper/set-wave0/submit/__PID__',
      recordDetail: '/record/__RID__',
      records: '/record',
      ranking: null,
      clarify: null,
      print: null,
      start: null,
      attend: null,
      draftList: null,
      draftUpsert: null,
      submitKind: null,
      lockKind: null,
      finalize: null,
      virtual: null,
      practice: null,
      teamProblem: null,
    },
    ...overrides,
  };
}

function makeTeachPayload(overrides: Partial<TeachWorkbenchPayload['container']> = {}): TeachWorkbenchPayload {
  const id = '66b800000000000000000021';
  return parseTeachWorkbenchPayload({
    container: {
      type: 'exam',
      id,
      rule: 'contest',
      title: '测试题目集',
      status: 'upcoming',
      beginAt: '2026-10-01T09:00:00.000Z',
      endAt: '2026-10-01T11:00:00.000Z',
      durationMinutes: null,
      penaltySince: null,
      lockAt: null,
      audience: { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null },
      owner: { uid: 7, name: '陈老师' },
      maintainers: [],
      createdAt: '2026-09-01T00:00:00.000Z',
      schoolShared: null,
      copiedFrom: null,
      examPassScore: null,
      examAttemptLimit: null,
      participationMode: 'team',
      vigilEnabled: true,
      entryMode: 'client_required',
      setPublication: 'published',
      setPurpose: 'exam',
      setCodePolicy: 'acm',
      setSummary: '摘要',
      links: {
        studentView: `/contest/${id}`,
        scoreboard: `/contest/${id}/scoreboard`,
        manage: `/contest/${id}/manage`,
        users: `/contest/${id}/users`,
        clarification: null,
        grading: null,
        teams: `/contest/${id}/teams`,
        balloon: null,
        print: null,
        code: null,
        files: `/contest/${id}/files`,
        redemption: null,
      },
      ...overrides,
    },
    paper: {
      problems: [{ docId: 101, pid: 'P101', title: '题一', kind: 'programming', score: 100, hidden: false, mine: true, difficulty: null }],
      stages: null,
      examPaperQuotas: null,
    },
    stats: {
      participantCount: 0,
      startedCount: null,
      finalizedCount: null,
      submittedCount: null,
      recordCount: null,
      audienceCount: null,
      problemStats: null,
    },
    capabilities: {
      canDelete: false,
      canShare: false,
      canGrade: false,
      canManageTeamBatches: true,
      isSystemAdmin: false,
      canPin: false,
    },
  });
}

beforeEach(() => {
  flushEndCodeDrafts();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vigilMocks.listContestRecordings.mockReset();
  vigilMocks.probeRecordingDuration.mockReset();
  objectiveMock.save.mockReset();
  objectiveMock.hasUnsaved.mockReset();
  objectiveMock.discard.mockReset();
});

afterEach(() => {
  flushEndCodeDrafts();
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('p0-01: exam mode path domain preservation', () => {
  const tid = '66b800000000000000000021';

  it('extracts exam-mode tid from both root and /d/:domainId paths', () => {
    expect(examModeTidFromPath(`/exam-mode/${tid}`)).toBe(tid);
    expect(examModeTidFromPath(`/exam-mode/${tid}/p/1`)).toBe(tid);
    expect(examModeTidFromPath(`/d/schoolA/exam-mode/${tid}`)).toBe(tid);
    expect(examModeTidFromPath(`/d/schoolA/exam-mode/${tid}/p/1001`)).toBe(tid);
    expect(examModeTidFromPath(`/d//exam-mode/${tid}`)).toBeNull();
    expect(examModeTidFromPath(`/other/exam-mode/${tid}`)).toBeNull();
  });

  it('preserves path domain in postContestProblemEntryUrl', () => {
    window.history.replaceState(null, '', `/d/schoolA/contest/${tid}`);
    expect(
      postContestProblemEntryUrl({
        rule: 'exam',
        clientRequired: false,
        practiceSupported: false,
        practiceOpen: false,
        ended: false,
        detailUrl: `/contest/${tid}`,
        contestId: tid,
      }),
    ).toBe(`/d/schoolA/exam-mode/${tid}`);
    expect(
      postContestProblemEntryUrl({
        rule: 'acm',
        clientRequired: false,
        practiceSupported: true,
        practiceOpen: true,
        ended: true,
        detailUrl: `/contest/${tid}`,
        contestId: tid,
      }),
    ).toBe(`/d/schoolA/contest/${tid}/problems`);

    window.history.replaceState(null, '', '/');
    expect(
      postContestProblemEntryUrl({
        rule: 'exam',
        clientRequired: true,
        practiceSupported: false,
        practiceOpen: false,
        ended: false,
        detailUrl: `/d/schoolB/contest/${tid}`,
        contestId: tid,
      }),
    ).toBe(`/d/schoolB/exam-mode/${tid}`);
  });

  it('renders path-domain return link in ErrorPage and BsodPage', () => {
    window.history.replaceState(null, '', `/d/schoolA/exam-mode/${tid}/p/101`);
    render(
      <BootstrapProvider bootstrap={makeBootstrap('error.html', { code: 403, error: 'forbidden' })}>
        <ErrorPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '返回考试' })).toHaveAttribute('href', `/d/schoolA/exam-mode/${tid}`);

    cleanup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap('bsod.html', { error: 'boom' })}>
        <BsodPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '返回考试' })).toHaveAttribute('href', `/d/schoolA/exam-mode/${tid}`);
  });

  it('confines exam selector and Vigil-client /paper/:tid errors inside exam shell without home link, while keeping normal browser /paper/:tid errors in DefaultAppShell', async () => {
    expect(isExamModeSelectorPath('/exam-mode')).toBe(true);
    expect(isExamModeSelectorPath('/d/schoolA/exam-mode/')).toBe(true);
    expect(isExamModeSelectorPath('/d//exam-mode')).toBe(false);
    expect(isExamModeSelectorPath(`/exam-mode/${tid}`)).toBe(false);
    expect(paperTidFromPath(`/d/schoolA/paper/${tid}`)).toBe(tid);
    expect(paperTidFromPath(`/d//paper/${tid}`)).toBeNull();

    window.history.replaceState(null, '', '/d/schoolA/exam-mode');
    render(
      <BootstrapProvider bootstrap={makeBootstrap('error.html', { code: 500, error: 'boom' })}>
        <AppShell />
      </BootstrapProvider>,
    );
    expect(await screen.findByRole('link', { name: /考试入口/ })).toHaveAttribute('href', '/d/schoolA/exam-mode');
    expect(screen.queryByRole('link', { name: '首页' })).toBeNull();
    expect(screen.queryByRole('button', { name: '打开菜单' })).toBeNull();

    cleanup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap('bsod.html', { error: 'boom' })}>
        <BsodPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('link', { name: '首页' })).toBeNull();

    cleanup();
    window.history.replaceState(null, '', `/d/schoolA/paper/${tid}`);
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('error.html', { code: 403, error: 'forbidden' }, { examClientSession: true })}
      >
        <AppShell />
      </BootstrapProvider>,
    );
    expect(await screen.findByRole('link', { name: '返回考试' })).toHaveAttribute('href', `/d/schoolA/paper/${tid}`);
    expect(screen.queryByRole('link', { name: '首页' })).toBeNull();
    expect(screen.queryByRole('button', { name: '打开菜单' })).toBeNull();

    cleanup();
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('bsod.html', { error: 'boom' }, { examClientSession: true })}
      >
        <BsodPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('link', { name: '首页' })).toBeNull();

    cleanup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap('error.html', { code: 403, error: 'forbidden' })}>
        <AppShell />
      </BootstrapProvider>,
    );
    expect((await screen.findAllByRole('link', { name: '首页' })).every((el) => el.getAttribute('href') === '/d/schoolA/')).toBe(true);
    expect(screen.getByRole('button', { name: '打开菜单' })).toBeInTheDocument();
  });
});

describe('p0-02: fail-closed auth redirect & ok checks', () => {
  it('rejects 200 login/domain-join JSON redirects and redirected responses in problem-self-check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ url: '/login?redirect=%2Fp%2F1%2Fself-check' })));
    await expect(saveReferenceSolution('/p/1/self-check', { lang: 'cc', code: 'int main(){}' })).rejects.toThrow(/登录/);
    await expect(fetchSelfCheckStatus('/p/1/self-check')).rejects.toThrow(/登录/);
    await expect(loadReferenceSolutionFromTestdata('/p/1/self-check', 'std.cpp')).rejects.toThrow(/登录/);
    await expect(runSelfCheck('/p/1/self-check', { scope: 'all' })).rejects.toThrow(/登录/);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ url: '/d/schoolA/domain/join?target=%2F' })));
    await expect(saveReferenceSolution('/p/1/self-check', { lang: 'cc', code: 'int main(){}' })).rejects.toThrow(/登录/);

    vi.stubGlobal('fetch', vi.fn(async () => redirectedResponse('http://localhost/login?redirect=/p/1/self-check')));
    await expect(saveReferenceSolution('/p/1/self-check', { lang: 'cc', code: 'int main(){}' })).rejects.toThrow(/登录/);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ referenceSolution: { lang: 'cc', code: 'x' } })));
    await expect(saveReferenceSolution('/p/1/self-check', { lang: 'cc', code: 'x' })).rejects.toThrow('保存失败');
  });

  it('rejects session-expired redirects in uploadUserFile without fabricating phantom /file URLs', async () => {
    const file = new File(['img'], 'a.png', { type: 'image/png' });

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ url: '/login?redirect=%2Ffile' })));
    await expect(uploadUserFile(file, 7)).rejects.toThrow(/登录/);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ url: '/d/schoolA/domain/join' })));
    await expect(uploadUserFile(file, 7)).rejects.toThrow(/登录/);

    vi.stubGlobal('fetch', vi.fn(async () => redirectedResponse('http://localhost/login')));
    await expect(uploadUserFile(file, 7)).rejects.toThrow(/登录/);

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })));
    await expect(uploadUserFile(file, 7)).rejects.toThrow(/上传失败/);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({})));
    await expect(uploadUserFile(file, 7)).rejects.toThrow(/上传失败/);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ url: '/p/1001/edit' })));
    await expect(uploadUserFile(file, 7)).resolves.toMatch(/^\/file\/7\/up-\d+-[a-z0-9]+\.png\?noDisposition=1$/);
  });
});

describe('p0-03: path-domain preservation across cross-tenant pages & cancelled race', () => {
  it('uses domainPath and guards cancelled stale loads in PracticeIntegrityPolicyPanel', async () => {
    window.history.replaceState(null, '', '/d/schoolA/course/c1/edit');
    let resolveFirst!: (res: Response) => void;
    let resolveSecond!: (res: Response) => void;
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const view = render(<PracticeIntegrityPolicyPanel containerKind="course" containerId="c1" />);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/d/schoolA/practice-integrity/course/c1', expect.anything());

    view.rerender(<PracticeIntegrityPolicyPanel containerKind="course" containerId="c2" />);
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/d/schoolA/practice-integrity/course/c2', expect.anything());

    await act(async () => {
      resolveSecond(
        jsonResponse({
          published: {
            revision: 2,
            state: 'published',
            policy: { prohibitExternalCodeInjection: false, removeIndependentSubmitForm: true, antiAiCopyInjection: false },
          },
          draft: null,
        }),
      );
    });
    expect(await screen.findByText('学生当前生效：第 2 版。')).toBeInTheDocument();

    await act(async () => {
      resolveFirst(
        jsonResponse({
          published: {
            revision: 9,
            state: 'published',
            policy: { prohibitExternalCodeInjection: true, removeIndependentSubmitForm: false, antiAiCopyInjection: false },
          },
          draft: null,
        }),
      );
    });
    expect(screen.getByText('学生当前生效：第 2 版。')).toBeInTheDocument();
    expect(screen.queryByText('学生当前生效：第 9 版。')).toBeNull();
  });

  it('prefixes links, pagination, and POST path in ProblemMinePage', async () => {
    window.history.replaceState(null, '', '/d/schoolA/problem/mine');
    const fetchMock = vi.fn(async () => jsonResponse({ changed: [1001], unchanged: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const originalLocation = window.location;
    vi.stubGlobal(
      'location',
      new Proxy({}, { get: (_t, key) => (key === 'reload' ? vi.fn() : Reflect.get(originalLocation, key, originalLocation)) }),
    );

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('problem_mine.html', {
          pdocs: [{ docId: 1001, pid: 'P1001', title: '题目甲' }],
          page: 1,
          pcount: 30,
          ppcount: 2,
          canCreate: false,
          schoolBankDocIds: [],
        })}
      >
        <ProblemMinePage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '题目甲' })).toHaveAttribute('href', '/d/schoolA/p/P1001');
    expect(screen.getByRole('link', { name: '编辑' })).toHaveAttribute('href', '/d/schoolA/p/P1001/edit');
    expect(screen.getByRole('link', { name: '2' })).toHaveAttribute('href', '/d/schoolA/problem/mine?page=2');

    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: '选择 P1001' }));
    await user.click(screen.getByRole('button', { name: '共享到学校题库' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/d/schoolA/problem/school-bank', expect.objectContaining({ method: 'POST' })));
  });

  it('prefixes links and form actions in TeamBatchesPage', async () => {
    const batchId = '66b800000000000000000031';
    window.history.replaceState(null, '', '/d/schoolA/teams');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('team_batches.html', {
          batches: [
            {
              batchId,
              name: '校赛组队',
              status: 'open',
              revision: 1,
              createdAt: '2026-10-01T08:00:00.000Z',
              teamCount: 2,
              memberCount: 5,
              createdBy: 7,
              creatorName: 'teacher',
            },
          ],
          page: 1,
          pageCount: 2,
          capabilities: { canManage: true },
        })}
      >
        <TeamBatchesPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '查看' })).toHaveAttribute('href', `/d/schoolA/teams/${batchId}/manage`);
    expect(screen.getByRole('link', { name: '2' })).toHaveAttribute('href', '/d/schoolA/teams?page=2');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '新建批次' }));
    const createBtn = await screen.findByRole('button', { name: '创建批次' });
    expect(createBtn.closest('form')?.getAttribute('action')).toBe('/d/schoolA/teams');
  });

  it('prefixes form actions in contest-sections VerifierSection and PlannedTeamBatchSection', async () => {
    const tid = '66b800000000000000000021';
    const batchId = '66b800000000000000000031';
    window.history.replaceState(null, '', `/d/schoolA/teach/exam/${tid}?tab=advanced`);
    const payload = makeTeachPayload();
    let collaborators = [
      {
        uid: 42,
        name: 'verifier42',
        preset: 'verifier',
        capabilities: ['view_set', 'verify_set'],
        syncProblemVerify: true,
        source: 'direct',
        note: '',
        revision: 1,
        grantedBy: 7,
        grantedByName: 'teacher',
        grantedAt: '2026-10-01T08:00:00.000Z',
        canEdit: true,
        canRevoke: true,
        canSelfRevoke: false,
      },
    ];
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      const pathname = new URL(url, 'http://krypton.local').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      requestedUrls.push(`${method} ${pathname}`);
      if (method === 'GET' && pathname === `/d/schoolA/teach/exam/${tid}/collaborators`) {
        return jsonResponse({
          owner: { uid: 7, name: 'teacher' },
          canManage: true,
          grantableCapabilities: ['view_set', 'verify_set'],
          canGrantSyncProblemVerify: true,
          collaborators,
        });
      }
      if (method === 'POST' && pathname === `/d/schoolA/teach/exam/${tid}/collaborators/revoke`) {
        collaborators = [];
        return jsonResponse({ ok: true });
      }
      return jsonResponse({
        page_name: 'contest_edit',
        inviteCode: '',
        duration: 2,
        beginAt: '2026-10-01T09:00:00.000Z',
        participationRevision: 1,
        teamModeClearConfirmation: '',
        scopeSchools: [],
        scopeGroups: [],
        canAutoHideProblems: false,
        activeTeamCount: 0,
        recordCount: 0,
        canManageTeamBatches: true,
        canUpdatePlannedTeamBatch: true,
        teamBatches: [{ batchId, name: '批次一', status: 'closed', teamCount: 1, memberCount: 3 }],
        tdoc: {
          _id: tid,
          title: '测试题目集',
          content: '',
          rule: 'contest',
          setConfig: { ...createDraftConfig('contest'), settings: { ...createDraftConfig('contest').settings, codePolicy: 'acm' } },
          pids: [],
          verifiers: [42],
          participationMode: 'team',
          plannedTeamBatchId: batchId,
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={makeBootstrap('teach_workbench.html', payload)}>
        <WorkbenchDirtyProvider>
          <LegacySnapshotProvider type="exam" id={tid}>
            <VerifierSection payload={payload} />
            <PlannedTeamBatchSection payload={payload} />
          </LegacySnapshotProvider>
        </WorkbenchDirtyProvider>
      </BootstrapProvider>,
    );

    const removeBtn = await screen.findByRole('button', { name: '移除' });
    expect(requestedUrls).toContain(`GET /d/schoolA/teach/exam/${tid}/collaborators`);

    const user = userEvent.setup();
    await user.click(removeBtn);
    await user.click(await screen.findByRole('button', { name: '确认' }));
    await waitFor(() => {
      expect(requestedUrls).toContain(`POST /d/schoolA/teach/exam/${tid}/collaborators/revoke`);
    });

    await user.click(await screen.findByRole('button', { name: /锁定阵容并生成快照/ }));
    const confirmFinalize = await screen.findByRole('button', { name: '确认定版' });
    expect(confirmFinalize.closest('form')?.getAttribute('action')).toBe(`/d/schoolA/contest/${tid}/edit`);
  });

  it('prefixes management tool endpoints under /d/:domainId in ManagementTab', async () => {
    const tid = '66b800000000000000000021';
    window.history.replaceState(null, '', `/d/schoolA/teach/exam/${tid}?tab=management`);
    const payload = makeTeachPayload();
    const fetchMock = vi.fn(async () =>
      jsonResponse({ tdoc: { docId: tid, rule: 'contest', title: '测试题目集' }, tsdocs: [], udict: {} }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={makeBootstrap('teach_workbench.html', payload)}>
        <WorkbenchDirtyProvider>
          <ManagementTab payload={payload} />
        </WorkbenchDirtyProvider>
      </BootstrapProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/d/schoolA/contest/${tid}/users`, expect.anything()));
  });

  it('prefixes links and form actions in UserSettingsPage', () => {
    window.history.replaceState(null, '', '/d/schoolA/home/settings/account');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('home_settings.html', {
          category: 'account',
          current: {},
          settings: [],
          externalRatingBound: true,
          externalRating: { bound: true },
          studentBinding: { bound: false },
        })}
      >
        <UserSettingsPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '去绑定' })).toHaveAttribute('href', '/d/schoolA/userbind');
    const refreshForm = document.getElementById('external-rating-refresh');
    expect(refreshForm?.getAttribute('action')).toBe('/d/schoolA/user/external-rating/refresh');
    const saveBtn = screen.getByRole('button', { name: '保存' });
    expect(saveBtn.closest('form')?.getAttribute('action')).toBe('/d/schoolA/user/external-rating');
  });

  it('prefixes course editor URLs and submits to domainPath(/course/:id/edit) rather than absolutized form.action', async () => {
    const cid = '66b800000000000000000041';
    window.history.replaceState(null, '', `/d/schoolA/course/${cid}/edit`);
    const fetchMock = vi.fn(async () => jsonResponse({ tid: cid }));
    vi.stubGlobal('fetch', fetchMock);
    const originalLocation = window.location;
    vi.stubGlobal(
      'location',
      new Proxy({}, { get: (_t, key) => (key === 'reload' ? vi.fn() : Reflect.get(originalLocation, key, originalLocation)) }),
    );

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('course_edit.html', {
          page_name: 'course_edit',
          tdoc: { _id: cid, title: '数据结构' },
          chapters: JSON.stringify([{ _id: 1, title: '第一章', content: '', pids: [], videos: [], sections: [], tids: [] }]),
          groupOptions: [],
          attachedGroups: [],
          canManageOwnGroups: true,
          canManageFiles: true,
          canCreateQuiz: false,
          canCreatePractice: false,
          files: [],
          mindmaps: [],
        })}
      >
        <CourseEditPage />
      </BootstrapProvider>,
    );

    const form = document.getElementById('course-editor-form') as HTMLFormElement;
    expect(form.getAttribute('action')).toBe(`/d/schoolA/course/${cid}/edit`);
    expect(screen.getByRole('link', { name: '课程' })).toHaveAttribute('href', '/d/schoolA/teach/courses');
    expect(screen.getByRole('link', { name: '学生视角' })).toHaveAttribute('href', `/d/schoolA/course/${cid}`);
    expect(document.querySelector(`a[href="/d/schoolA/course/${cid}/videos"]`)).not.toBeNull();
    expect(screen.getByRole('link', { name: '管理我的用户组', hidden: true })).toHaveAttribute('href', '/d/schoolA/user-groups');

    fireEvent.submit(form);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/d/schoolA/course/${cid}/edit`, expect.objectContaining({ method: 'POST' })));
  });

  it('prefixes problem/training/homework fetches and workbench links in ChapterPanel', async () => {
    const cid = '66b800000000000000000041';
    window.history.replaceState(null, '', `/d/schoolA/course/${cid}/edit`);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/d/schoolA/p?')) return jsonResponse({ pdocs: [{ docId: 101, pid: 'P101', title: 'A+B' }] });
      if (url === '/d/schoolA/training/tr1') return jsonResponse({ tdoc: { title: '基础练习', dag: [] } });
      if (url === '/d/schoolA/homework/hw1') return jsonResponse({ tdoc: { title: '第一次作业', rule: 'homework' } });
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ChapterPanel
        courseId={cid}
        saved
        dirty={false}
        chapter={{
          _id: 1,
          title: '第一章',
          content: '',
          pids: ['P101'],
          videos: [],
          files: [],
          sections: [],
          tids: 'hw1',
          problemSetId: 'tr1',
          stageIds: '',
        }}
        section={null}
        onChange={vi.fn()}
        addContent={null}
      />,
    );

    await waitFor(() => expect(screen.getByText('A+B')).toBeInTheDocument());
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/d/schoolA/p?'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/d/schoolA/training/tr1')).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/d/schoolA/homework/hw1')).toBe(true);
    const links = await screen.findAllByRole('link', { name: '打开工作台' });
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/d/schoolA/teach/practice/tr1', '/d/schoolA/teach/homework/hw1']);
  });

  it('prefixes links in DomainDashboardPage, ManageDashboardPage, and ProblemCreateHubPage', () => {
    window.history.replaceState(null, '', '/d/schoolA/domain/dashboard');
    render(
      <BootstrapProvider bootstrap={makeBootstrap('domain_dashboard.html', { domain: { _id: 'schoolA', name: '学院 A' } })}>
        <DomainDashboardPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: /编辑域信息/ })).toHaveAttribute('href', '/d/schoolA/domain/edit');
    expect(screen.getByRole('link', { name: /反作弊后台/ })).toHaveAttribute('href', '/d/schoolA/admin/vigil');
    expect(screen.getByRole('link', { name: /用户数/ })).toHaveAttribute('href', '/d/schoolA/domain/user');

    cleanup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap('manage_dashboard.html', {})}>
        <ManageDashboardPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: /系统设置/ })).toHaveAttribute('href', '/d/schoolA/manage/setting');
    expect(screen.getByRole('link', { name: /导入用户/ })).toHaveAttribute('href', '/d/schoolA/admin/accounts?view=import');

    cleanup();
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('problem_create_hub.html', {
          problemKinds: [{ kind: 'programming', slug: 'programming' }],
        })}
      >
        <ProblemCreateHubPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: /返回题库/ })).toHaveAttribute('href', '/d/schoolA/p');
    expect(screen.getByRole('link', { name: /编程题/ })).toHaveAttribute('href', '/d/schoolA/problem/create/programming');
  });
});

describe('p0-04: personalLimit integer minutes & workbench shared clock', () => {
  it('rounds IEEE-754 hours*60 and rejects non-positive or fractional minutes in SetAdvancedSettings', async () => {
    const baseSettings = createDraftConfig('exam').settings;
    const posted: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/set-settings')) {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posted.push(body);
          return jsonResponse({ ...body, revision: Number(body.expectedRevision) + 1 });
        }
        return jsonResponse({
          settings: baseSettings,
          revision: 1,
          lockAt: null,
          basic: {
            title: '测验',
            content: '',
            beginAt: '2099-01-01T08:00:00.000Z',
            endAt: '2099-01-01T12:00:00.000Z',
            hidden: false,
            maintainer: [],
          },
          langs: [],
          languageOptions: [],
          groups: [],
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={makeBootstrap('teach_workbench.html', {})}>
        <SetAdvancedSettings type="exam" id="abc" />
      </BootstrapProvider>,
    );

    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    const limitInput = screen.getByLabelText('个人限时（分钟，留空不限时）') as HTMLInputElement;

    fireEvent.change(limitInput, { target: { value: '1.5' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('个人限时须为正整数分钟');
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(posted).toHaveLength(0);

    fireEvent.change(limitInput, { target: { value: '0' } });
    expect(screen.getByRole('alert')).toHaveTextContent('个人限时须为正整数分钟');

    fireEvent.change(limitInput, { target: { value: '29' } });
    expect(limitInput.value).toBe('29');
    await waitFor(() => expect(posted).toHaveLength(1), { timeout: 2500 });
    expect(screen.getByText('所有更改已保存')).toBeVisible();
  });

  it('rounds saved durationMinutes and reuses page clock in TeachWorkbenchPage', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    vi.setSystemTime(new Date('2026-10-01T08:00:00.000Z'));

    const id = '66b800000000000000000021';
    window.history.replaceState(null, '', `/teach/exam/${id}?tab=settings`);
    const config = createDraftConfig('exam');
    const payload = makeTeachPayload({
      rule: 'exam',
      participationMode: 'individual',
      setCodePolicy: config.settings.codePolicy,
      status: 'upcoming',
      beginAt: '2026-10-01T08:30:00.000Z',
      endAt: '2026-10-01T10:30:00.000Z',
    });
    payload.container.links.teams = null;
    payload.paper = { ...payload.paper, revision: config.revision, target: null, drawRounds: 1 };
    let savedResponse: Record<string, unknown> = {
      settings: config.settings,
      revision: config.revision,
      lockAt: null,
      basic: {
        title: '测试题目集',
        content: '',
        beginAt: '2026-10-01T08:30:00.000Z',
        endAt: '2026-10-01T10:30:00.000Z',
        hidden: false,
        maintainer: [],
      },
      langs: [],
      languageOptions: [],
      groups: [],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/set-settings')) {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          savedResponse = { ...savedResponse, ...body, revision: Number(body.expectedRevision) + 1 };
          return jsonResponse(savedResponse);
        }
        return jsonResponse(savedResponse);
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={makeBootstrap('teach_workbench.html', payload, { generatedAt: '2026-10-01T08:00:00.000Z' })}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const answerTab = screen.getByRole('tab', { name: '作答与时间' });
    fireEvent.click(answerTab);
    const limitInput = screen.getByLabelText('个人限时（分钟，留空不限时）');

    // Advance 45 minutes past generatedAt so beginAt (08:30) is now in the past -> status must become 'running'
    await act(async () => {
      vi.setSystemTime(new Date('2026-10-01T08:45:00.000Z'));
    });

    fireEvent.change(limitInput, { target: { value: '29' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });

    expect(screen.getByText(/限时 29 分钟/)).toBeInTheDocument();
    expect(screen.getByText('进行中')).toBeInTheDocument();
  });
});

describe('p0-05: setConfig ACM grades with time column and setCodePolicy', () => {
  it('populates penalty from time column and renders ACM columns when setCodePolicy is acm', () => {
    const paper = paperFromPayload(
      {
        problems: [
          { docId: 101, pid: 'P101', title: 'A题', kind: 'programming', score: null, hidden: false, mine: true, difficulty: null },
          { docId: 102, pid: 'P102', title: 'B题', kind: 'programming', score: null, hidden: false, mine: true, difficulty: null },
        ],
        stages: null,
        examPaperQuotas: null,
      },
      { type: 'exam', rule: 'contest', setCodePolicy: 'acm' },
    );

    const board = parseScoreboard({
      rows: [
        [
          { type: 'rank', value: '#' },
          { type: 'user', value: 'User' },
          { type: 'solved', value: 'Solved' },
          { type: 'time', value: 'Penalty' },
          { type: 'problem', value: 'A', raw: 101 },
          { type: 'problem', value: 'B', raw: 102 },
        ],
        [
          { type: 'rank', value: '1' },
          { type: 'user', value: 'alice', raw: 10 },
          { type: 'solved', value: '2', score: 2 },
          { type: 'time', value: '01:25:00', raw: 5100 },
          { type: 'record', value: '+1\n00:15:00', score: 100 },
          { type: 'record', value: '-2', score: 0 },
        ],
      ],
    });

    expect(board.rows[0]?.solved).toBe('2');
    expect(board.rows[0]?.penalty).toBe('01:25:00');

    const grades = buildGrades({
      type: 'exam',
      rule: 'contest',
      paper,
      participants: {
        participants: [
          {
            uid: 10,
            uname: 'alice',
            studentId: '2026001',
            realName: '张小明',
            groupIds: [],
            attended: true,
            startAt: null,
            finalizedAt: null,
            lastSubmitAt: null,
            late: false,
          },
        ],
        groups: [],
      },
      board,
      roster: null,
      groupsById: new Map(),
    });

    expect(grades.columns.map((column) => column.key)).toEqual(['studentId', 'name', 'group', 'rank', 'problem:101', 'problem:102', 'penalty']);
    expect(grades.rows[0]?.cells['problem:101']).toBe('+1');
    expect(grades.rows[0]?.tones['problem:101']).toBe('success');
    expect(grades.rows[0]?.cells['problem:102']).toBe('-2');
    expect(grades.rows[0]?.tones['problem:102']).toBe('danger');
    expect(grades.rows[0]?.cells.penalty).toBe('2 \u00B7 01:25:00');
  });
});

describe('p0-06: 28-cell month grid (Feb 2027)', () => {
  it('renders a 28-cell 4-week month grid without throwing and still rejects invalid counts', () => {
    const start = Date.parse('2027-02-01T00:00:00+08:00');
    const dayMs = 86_400_000;
    const feb2027: MonthCell[] = Array.from({ length: 28 }, (_, index) => ({
      dayMs: start + index * dayMs,
      inMonth: true,
      today: index === 0,
      events: [],
    }));

    render(<CalendarMonth cells={feb2027} onPickWeek={vi.fn()} />);
    expect(screen.getAllByRole('gridcell')).toHaveLength(28);

    const invalid = feb2027.slice(0, 21);
    expect(() => render(<CalendarMonth cells={invalid} onPickWeek={vi.fn()} />)).toThrow(TypeError);
  });
});

describe('p0-07: end-of-round save resilience', () => {
  const owner = { domain: { id: 'schoolA' }, user: { id: 7 } };

  it('skips excluded problems and continues saving remaining code drafts on per-item failures', async () => {
    const ws = makeWorkspace();
    rememberEndCode(ws, owner, 3, 'excluded-code', 'cc');
    rememberEndCode(ws, owner, 1, 'code-1', 'cc');
    rememberEndCode(ws, owner, 2, 'code-2', 'cc');

    const post = vi.fn(async (url: string) => {
      if (url.endsWith('/1')) throw new Error('题一提交失败');
      return { rid: 'rid-2' };
    });

    await expect(saveEndCodeDrafts(ws, owner, post)).rejects.toThrow('题一提交失败');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/paper/set-wave0/submit/1', '/paper/set-wave0/submit/2']);
    expect(readEndCodeDrafts(ws, owner).map((row) => row.pid)).toEqual([3, 1]);
  });

  it('freezes code at the deadline trigger even while objective answers are still saving', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const now = '2099-01-01T10:59:29.000Z';
    vi.setSystemTime(new Date(now));
    const ws = makeWorkspace();
    const initial = rememberEndCode(ws, owner, 1, 'code at trigger', 'cc');
    const objective = Promise.withResolvers<boolean>();
    objectiveMock.hasUnsaved.mockReturnValue(true);
    objectiveMock.save.mockReturnValue(objective.promise);
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({ rid: 'rid-saved' }));
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', '/paper/set-wave0?section=problems');
    const bs = makeBootstrap('set_workspace.html', { workspace: ws, langRange: { cc: 'C++' } }, { generatedAt: now });
    render(<BootstrapProvider bootstrap={bs}><SetWorkspacePage /></BootstrapProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByText('objective-mock')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(objectiveMock.save).toHaveBeenCalledOnce();
    rememberEndCode(ws, owner, 1, 'edited later', 'py');
    rememberEndCode(ws, owner, 2, 'newly written', 'cc');
    await act(async () => {
      objective.resolve(true);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/paper/set-wave0/submit/1');
    expect(JSON.parse(String(init.body))).toEqual({ code: 'code at trigger', lang: 'cc', autoSaveId: initial, roundId: 'round-1' });
    expect(readEndCodeDrafts(ws, owner).map(({ code }) => code)).toEqual(['edited later', 'newly written']);
  });

  it('still executes saveEndCodeDrafts when objective save throws, merging both errors', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    vi.setSystemTime(new Date('2099-01-01T10:59:29.000Z'));
    const ws = makeWorkspace();
    rememberEndCode(ws, owner, 1, 'code-1', 'cc');
    objectiveMock.hasUnsaved.mockReturnValue(true);
    objectiveMock.save.mockRejectedValue(new Error('客观题保存失败'));

    const fetchMock = vi.fn(async () => jsonResponse({ ok: false }));
    vi.stubGlobal('fetch', fetchMock);

    window.history.replaceState(null, '', '/paper/set-wave0?section=problems');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap(
          'set_workspace.html',
          {
            workspace: ws,
            langRange: { cc: 'C++' },
          },
          { generatedAt: '2099-01-01T10:59:29.000Z' },
        )}
      >
        <SetWorkspacePage />
      </BootstrapProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByText('objective-mock')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    const alert = screen.getByRole('alert');
    expect(fetchMock).toHaveBeenCalledWith('/paper/set-wave0/submit/1', expect.objectContaining({ method: 'POST' }));
    expect(alert.textContent).toContain('客观题保存失败');
    expect(alert.textContent).toContain('保存代码响应缺少提交记录');
  });

  it('still executes saveEndCodeDrafts when objective save returns false', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    vi.setSystemTime(new Date('2099-01-01T10:59:29.000Z'));
    const ws = makeWorkspace();
    rememberEndCode(ws, owner, 1, 'code-1', 'cc');
    objectiveMock.hasUnsaved.mockReturnValue(true);
    objectiveMock.save.mockResolvedValue(false);

    const fetchMock = vi.fn(async () => jsonResponse({ rid: 'rid-saved' }));
    vi.stubGlobal('fetch', fetchMock);

    window.history.replaceState(null, '', '/paper/set-wave0?section=problems');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap(
          'set_workspace.html',
          {
            workspace: ws,
            langRange: { cc: 'C++' },
          },
          { generatedAt: '2099-01-01T10:59:29.000Z' },
        )}
      >
        <SetWorkspacePage />
      </BootstrapProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByText('objective-mock')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/paper/set-wave0/submit/1', expect.objectContaining({ method: 'POST' }));
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
  });
});

describe('p0-08: RecordingPlaybackDialog heartbeat stability', () => {
  it('does not re-probe durations or reset playback when student object identity updates on heartbeat', async () => {
    const student: VigilStudentCard = {
      machineId: 'machine-1',
      examSessionId: 'session-1',
      uid: 7,
      name: '张小明',
      status: 'online',
      eventCount: 0,
      lastHeartbeat: '2026-10-11T10:00:00Z',
    };
    const legacyRec: VigilRecording = {
      recordingId: 'rec-1',
      machineId: 'machine-1',
      uid: 7,
      streamType: 'screen',
      filename: 'rec-1.mp4',
      url: '/rec-1.mp4',
      size: 1024,
      durationMs: 0,
      startTs: '2026-10-11T10:00:00Z',
      endTs: '2026-10-11T10:01:00Z',
    };
    vigilMocks.listContestRecordings.mockResolvedValue([legacyRec]);
    vigilMocks.probeRecordingDuration.mockResolvedValue(60);

    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap('vigil.html', {})}>
        <RecordingPlaybackDialog open onOpenChange={vi.fn()} contestId="c1" student={student} />
      </BootstrapProvider>,
    );

    const slider = await screen.findByRole('slider');
    await waitFor(() => expect(slider).toHaveAttribute('aria-disabled', 'false'));
    expect(vigilMocks.probeRecordingDuration).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(Number(slider.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
    const positionBeforeHeartbeat = slider.getAttribute('aria-valuenow');

    view.rerender(
      <BootstrapProvider bootstrap={makeBootstrap('vigil.html', {})}>
        <RecordingPlaybackDialog
          open
          onOpenChange={vi.fn()}
          contestId="c1"
          student={{ ...student, lastHeartbeat: '2026-10-11T10:00:05Z', examSeconds: 305 }}
        />
      </BootstrapProvider>,
    );

    expect(vigilMocks.probeRecordingDuration).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', positionBeforeHeartbeat ?? '');
  });
});

describe('w4-09: domain-prefixed paths across training, redeem, redemption-manage, tasks, and admin-tasks', () => {
  it('prefixes manage link on TrainingDetailPage under /d/schoolA/', () => {
    const tid = '64b8000000000000000000b1';
    window.history.replaceState(null, '', `/d/schoolA/problem-sets/${tid}`);
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('problem_set_detail.html', {
          tdoc: { docId: tid, title: '指针专项练习', dag: [{ _id: 1, title: '阶段 1', requireNids: [], pids: [] }] },
          ndict: { 1: { _id: 1, title: '阶段 1', requireNids: [], pids: [] } },
          nsdict: { 1: { isOpen: true, hasAccess: true, donePids: [] } },
          pdict: {},
          psdict: {},
          tsdoc: {},
          access: { enrolled: false, sources: [{ kind: 'public' }] },
          completedProblemCount: 0,
          totalProblemCount: 0,
          integrityControlled: false,
          canManage: true,
          canViewRoster: false,
        })}
      >
        <TrainingDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '管理' })).toHaveAttribute('href', `/d/schoolA/teach/practice/${tid}`);
  });

  it('accepts /d/:domainId/course|problem-sets links on RedeemPage while still rejecting traversal', () => {
    window.history.replaceState(null, '', '/d/schoolA/redeem');
    const view = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('redeem.html', {
          result: { ok: true, title: '课程甲', href: '/d/schoolA/course/507f1f77bcf86cd799439011' },
        })}
      >
        <RedeemPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '打开内容' })).toHaveAttribute('href', '/d/schoolA/course/507f1f77bcf86cd799439011');
    view.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('redeem.html', {
          result: { ok: true, title: '非法路径', href: '/d/../course/507f1f77bcf86cd799439011' },
        })}
      >
        <RedeemPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('link', { name: '打开内容' })).toBeNull();
  });

  it('prefixes lookup form action on RedemptionCodeManagePage under /d/schoolA/', () => {
    window.history.replaceState(null, '', '/d/schoolA/manage/redemption-codes');
    render(
      <BootstrapProvider
        bootstrap={{
          ...makeBootstrap('redemption_code_manage.html', { batches: [], canManageAll: true }),
          user: { ...makeBootstrap('redemption_code_manage.html', {}).user, canManageRedemptionCodes: true },
        }}
      >
        <RedemptionCodeManagePage />
      </BootstrapProvider>,
    );
    const lookupBtn = screen.getByRole('button', { name: '查找' });
    expect(lookupBtn.closest('form')?.getAttribute('action')).toBe('/d/schoolA/manage/redemption-codes');
  });

  it('prefixes links and forms across TaskCenterPage, TaskMyPage, and TaskDetailPage', () => {
    const taskId = '6a13ccf5dadec1f0af7f7152';
    const assignmentId = '6a13d56edadec1f0af7f7225';
    const taskDoc = {
      _id: taskId,
      domainId: 'schoolA',
      title: '寒假冲刺任务',
      description: '完成指定题目',
      tags: ['算法'],
      graph: { nodes: [{ id: 'n1', type: 'task', presetId: 'manual_confirm', name: '确认', params: {}, position: { x: 0, y: 0 } }], edges: [] },
      access: { type: 'public' },
      isActive: true,
      startDate: null,
      endDate: null,
      claimStartAt: null,
      claimEndAt: null,
      maxAssignments: null,
      currentAssignments: 1,
      admissionMode: 'auto',
      quota: null,
      createdAt: '2026-10-01T08:00:00.000Z',
      createdBy: 7,
    };

    window.history.replaceState(null, '', '/d/schoolA/tasks');
    const centerBootstrap = makeBootstrap('tasks_center.html', {
      tasks: [taskDoc],
      assignmentMap: {},
      q: '',
      tag: '',
      tagOptions: [],
      canManage: true,
      page: 1,
      pageCount: 1,
      count: 1,
    });
    centerBootstrap.user.canManageTasks = true;
    const centerView = render(
      <BootstrapProvider bootstrap={centerBootstrap}>
        <TaskCenterPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '我的任务' })).toHaveAttribute('href', '/d/schoolA/tasks/my');
    expect(screen.getByRole('link', { name: '管理任务' })).toHaveAttribute('href', '/d/schoolA/admin/tasks');
    expect(screen.getByRole('link', { name: '查看详情' })).toHaveAttribute('href', `/d/schoolA/tasks/${taskId}`);
    centerView.unmount();

    window.history.replaceState(null, '', '/d/schoolA/tasks/my');
    const myBootstrap = makeBootstrap('tasks_my.html', {
      assignments: [
        {
          _id: assignmentId,
          taskId,
          userId: 7,
          assignedBy: 7,
          assignedAt: '2026-10-01T08:00:00.000Z',
          canCancel: true,
          status: 'pending',
          completedAt: null,
          progress: {},
          progressUpdatedAt: null,
          note: '',
        },
      ],
      tasks: { [taskId]: taskDoc },
    });
    myBootstrap.user.canManageTasks = true;
    const myView = render(
      <BootstrapProvider bootstrap={myBootstrap}>
        <TaskMyPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '任务中心' })).toHaveAttribute('href', '/d/schoolA/tasks');
    expect(screen.getByRole('link', { name: '管理任务' })).toHaveAttribute('href', '/d/schoolA/admin/tasks');
    expect(screen.getByRole('link', { name: '寒假冲刺任务' })).toHaveAttribute('href', `/d/schoolA/tasks/${taskId}`);
    expect(screen.getByRole('link', { name: '查看进度' })).toHaveAttribute('href', `/d/schoolA/tasks/${taskId}`);
    expect(screen.getByRole('button', { name: '立即重算进度' }).closest('form')?.getAttribute('action')).toBe(
      `/d/schoolA/tasks/assignments/${assignmentId}`,
    );
    expect(screen.getByRole('button', { name: '取消' }).closest('form')?.getAttribute('action')).toBe(
      `/d/schoolA/tasks/assignments/${assignmentId}`,
    );
    myView.unmount();

    const emptyMyView = render(
      <BootstrapProvider bootstrap={makeBootstrap('tasks_my.html', { assignments: [], tasks: {} })}>
        <TaskMyPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '浏览任务' })).toHaveAttribute('href', '/d/schoolA/tasks');
    emptyMyView.unmount();

    window.history.replaceState(null, '', `/d/schoolA/tasks/${taskId}`);
    const detailUnclaimed = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_detail.html', {
          task: taskDoc,
          assignment: null,
          progress: {},
          creatorName: 'teacher',
          assignmentCount: 0,
          presets: [],
          canManage: true,
        })}
      >
        <TaskDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '编辑' })).toHaveAttribute('href', `/d/schoolA/admin/tasks/${taskId}/edit`);
    expect(screen.getByRole('link', { name: '统计' })).toHaveAttribute('href', `/d/schoolA/admin/tasks/${taskId}/stats`);
    expect(screen.getByRole('button', { name: '认领任务' }).closest('form')?.getAttribute('action')).toBe(`/d/schoolA/tasks/${taskId}`);
    detailUnclaimed.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_detail.html', {
          task: taskDoc,
          assignment: {
            _id: assignmentId,
            taskId,
            userId: 7,
            assignedBy: 7,
            assignedAt: '2026-10-01T08:00:00.000Z',
            canCancel: true,
            status: 'pending',
            completedAt: null,
            progress: {},
            progressUpdatedAt: null,
            note: '',
          },
          progress: {},
          creatorName: 'teacher',
          assignmentCount: 1,
          presets: [],
          canManage: false,
        })}
      >
        <TaskDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('button', { name: '立即检查' }).closest('form')?.getAttribute('action')).toBe(
      `/d/schoolA/tasks/assignments/${assignmentId}`,
    );
  });

  it('prefixes forms, table actions, tabs, and bulk imports across AdminTasksListPage, Stats, Candidates, and Scores', async () => {
    const taskId = '6a13ccf5dadec1f0af7f7152';
    const assignmentId = '6a13d56edadec1f0af7f7225';
    const taskDoc = {
      _id: taskId,
      domainId: 'schoolA',
      title: '留校任务',
      description: '',
      tags: [],
      graph: { nodes: [{ id: 'n1', type: 'task', presetId: 'manual_confirm', name: '确认节点', params: {}, position: { x: 0, y: 0 } }], edges: [] },
      access: { type: 'public' },
      isActive: true,
      startDate: null,
      endDate: null,
      claimStartAt: null,
      claimEndAt: null,
      maxAssignments: null,
      currentAssignments: 1,
      admissionMode: 'quota',
      quota: 5,
      createdAt: '2026-10-01T08:00:00.000Z',
      createdBy: 7,
    };
    const assignment = {
      _id: assignmentId,
      taskId,
      userId: 101,
      assignedBy: 7,
      assignedAt: '2026-10-01T08:00:00.000Z',
      canCancel: false,
      status: 'qualified',
      completedAt: null,
      qualifiedAt: '2026-10-01T08:05:00.000Z',
      admittedAt: null,
      admissionNote: '',
      note: '',
      progress: {},
      progressUpdatedAt: null,
    };
    const presets = [{ id: 'manual_confirm', name: '人工确认', description: '管理员确认', category: 'condition', params: [] }];
    const user = userEvent.setup();

    window.history.replaceState(null, '', '/d/schoolA/admin/tasks');
    const listView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks.html', {
          tasks: [taskDoc],
          q: '',
          tag: '',
          tagOptions: [],
          canManage: true,
          page: 1,
          pageCount: 1,
          count: 1,
        })}
      >
        <AdminTasksListPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('button', { name: '复制' }).closest('form')?.getAttribute('action')).toBe('/d/schoolA/admin/tasks');
    expect(screen.getByRole('button', { name: '删除' }).closest('form')?.getAttribute('action')).toBe('/d/schoolA/admin/tasks');
    listView.unmount();

    window.history.replaceState(null, '', `/d/schoolA/admin/tasks/${taskId}/stats`);
    const statsView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks_stats.html', {
          task: taskDoc,
          assignments: [assignment],
          udict: { 101: { _id: 101, uname: 'alice' } },
          studentByUid: { 101: { studentId: 'S01', realName: 'Alice', schoolId: 'sc1' } },
          audit: [],
          presets,
          canExportUserGroup: true,
          exportUserGroupDefaultName: '导出组',
          exportUserGroupMemberCount: 1,
        })}
      >
        <AdminTasksStatsPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('button', { name: '全部重算' }).closest('form')?.getAttribute('action')).toBe(
      `/d/schoolA/admin/tasks/${taskId}/stats`,
    );
    await user.click(screen.getByRole('button', { name: '导出为用户组' }));
    const exportBtn = await screen.findByRole('button', { name: '创建用户组' });
    expect(exportBtn.closest('form')?.getAttribute('action')).toBe(`/d/schoolA/admin/tasks/${taskId}/stats`);
    await user.click(screen.getByRole('button', { name: '取消' }));
    await user.click(screen.getByRole('button', { name: /alice/ }));
    const overrideStatsForm = (await screen.findByRole('button', { name: '确认完成' })).closest('form');
    expect(overrideStatsForm?.getAttribute('action')).toBe(`/d/schoolA/admin/tasks/${taskId}/override`);
    expect(overrideStatsForm?.querySelector('input[name="redirect"]')?.getAttribute('value')).toBe(
      `/d/schoolA/admin/tasks/${taskId}/stats`,
    );
    statsView.unmount();

    window.history.replaceState(null, '', `/d/schoolA/admin/tasks/${taskId}/candidates`);
    const candView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks_candidates.html', {
          task: taskDoc,
          assignments: [assignment],
          udict: { 101: { _id: 101, uname: 'alice' } },
          studentByUid: { 101: { studentId: 'S01', realName: 'Alice', schoolId: 'sc1' } },
          schools: [],
          userGroups: [],
          counts: { qualified: 1, admitted: 0, completed: 0 },
          presets,
        })}
      >
        <AdminTasksCandidatesPage />
      </BootstrapProvider>,
    );
    const checkboxes = screen.getAllByRole('checkbox');
    await user.click(checkboxes[1]!);
    expect((await screen.findByRole('button', { name: '批量录取' })).closest('form')?.getAttribute('action')).toBe(
      `/d/schoolA/admin/tasks/${taskId}/candidates`,
    );
    await user.click(screen.getByRole('button', { name: /alice/ }));
    const overrideCandForm = (await screen.findByRole('button', { name: '确认完成' })).closest('form');
    expect(overrideCandForm?.getAttribute('action')).toBe(`/d/schoolA/admin/tasks/${taskId}/override`);
    expect(overrideCandForm?.querySelector('input[name="redirect"]')?.getAttribute('value')).toBe(
      `/d/schoolA/admin/tasks/${taskId}/candidates`,
    );
    candView.unmount();

    window.history.replaceState(null, '', '/d/schoolA/admin/tasks/scores?tab=pat');
    const fetchMock = vi.fn(async () => jsonResponse({ imported: 0, errors: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const baseScoreData = {
      schools: [{ _id: 'sc1', name: '一中' }],
      udict: { 101: { _id: 101, uname: 'alice' } },
      studentDict: { sd1: { studentId: 'S01', realName: 'Alice', schoolId: 'sc1', boundUserId: 101 } },
      settings: { maxPatScore: 100, maxGpltScore: 290, maxCspScore: 500 },
      level: '',
      year: 2025,
    };

    const scoreTabs: Array<{ tab: 'pat' | 'gplt' | 'csp' | 'cacc'; label: string }> = [
      { tab: 'pat', label: 'PAT 认证' },
      { tab: 'gplt', label: '天梯赛' },
      { tab: 'csp', label: 'CSP 认证' },
      { tab: 'cacc', label: 'CACC' },
    ];
    for (const entry of scoreTabs) {
      fetchMock.mockClear();
      const scoreView = render(
        <BootstrapProvider
          bootstrap={makeBootstrap('admin_tasks_scores.html', {
            ...baseScoreData,
            tab: entry.tab,
            scores: entry.tab === 'cacc'
              ? [{ _id: 'cacc1', studentDocId: 'sd1', year: 2025, stage: 'regional', award: 'first', createdAt: '2026-10-01T08:00:00.000Z' }]
              : [],
          })}
        >
          <AdminTasksScoresPage />
        </BootstrapProvider>,
      );
      expect(screen.getByRole('tab', { name: entry.label })).toHaveAttribute('href', `/d/schoolA/admin/tasks/scores?tab=${entry.tab}`);
      expect(screen.getByRole('button', { name: '保存' }).closest('form')?.getAttribute('action')).toBe(
        `/d/schoolA/admin/tasks/scores?tab=${entry.tab}`,
      );
      if (entry.tab === 'cacc') {
        expect(screen.getByRole('button', { name: '删除' }).closest('form')?.getAttribute('action')).toBe(
          '/d/schoolA/admin/tasks/scores?tab=cacc',
        );
      }
      const bulkTextarea = document.querySelector('textarea');
      if (!bulkTextarea) throw new Error('missing BulkScoreImport textarea');
      await user.type(bulkTextarea, 'S01,row');
      await user.click(screen.getByRole('button', { name: '导入' }));
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(`/d/schoolA/admin/tasks/scores?tab=${entry.tab}`, expect.objectContaining({ method: 'POST' })),
      );
      scoreView.unmount();
    }

    const stayView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks_scores.html', {
          ...baseScoreData,
          tab: 'stay',
          scores: [],
          stayEvents: [{ _id: 'st1', userId: 101, year: 2025, source: 'manual:admin', createdAt: '2026-10-01T08:00:00.000Z' }],
        })}
      >
        <AdminTasksScoresPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('tab', { name: '留校次数' })).toHaveAttribute('href', '/d/schoolA/admin/tasks/scores?tab=stay');
    expect(screen.getByRole('button', { name: '添加' }).closest('form')?.getAttribute('action')).toBe('/d/schoolA/admin/tasks/scores?tab=stay');
    expect(screen.getByRole('button', { name: '批量导入' }).closest('form')?.getAttribute('action')).toBe('/d/schoolA/admin/tasks/scores?tab=stay');
    expect(screen.getByRole('button', { name: '删除' }).closest('form')?.getAttribute('action')).toBe('/d/schoolA/admin/tasks/scores?tab=stay');
    stayView.unmount();
  });
});
