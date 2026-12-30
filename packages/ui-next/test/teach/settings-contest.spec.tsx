import { createDraftConfig, type TeachType } from '@hydrooj/common';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import {
  contestFormBody,
  parseContestSnapshot,
  type ContestFormState,
} from '@/pages/teach/legacy-forms';
import type {
  TeachCapabilities,
  TeachContainerSummary,
  TeachLinks,
  TeachPaper,
  TeachPaperProblem,
  TeachStats,
  TeachWorkbenchPayload,
} from '@/pages/teach/model';
import { LegacySnapshotProvider, useWorkbenchDirty, WorkbenchDirtyProvider } from '@/pages/teach/settings-kit';
import { SettingsContestTab } from '@/pages/teach/tabs/settings-contest';

const CONTEST_ID = '64b7c3a2e4b0f96d1a2c3d4e';
const MAINTAINER_ID = 7;
const INVITE_CODE = 'keep-invite';
const WINDOW_HOURS = 5;
const BEGIN = new Date(2026, 0, 15, 9, 0, 0, 0);
const END = new Date(2026, 0, 15, 14, 0, 0, 0);
const EDIT_PATH = `/contest/${CONTEST_ID}/edit`;
const LOCK_EMPTY_HINT = '留空 = 不封榜';
const LOCK_BLOCKS_PERSONAL = '已经设了封榜，不能再设个人限时。';
const PERSONAL_BLOCKS_LOCK = '已经设了个人限时，不能封榜。';
const CONTEST_OPEN_HINT = '比赛的开始和结束时间。';
const EXAM_OPEN_HINT = '学生在这段时间里可以开始答题。';
const CONTEST_PERSONAL_HINT = '每个人从第一次打开题目开始计时（限时赛）。';
const TIME_DESCRIPTION = '开放时间 + 可选的个人限时。';
const MARKDOWN_HINT = '学生在详情页看到，支持 Markdown';
const VIEW_LABEL = '允许查看题目';
const PRACTICE_LABEL = '允许补题';
const CODE_LABEL = '允许查看他人代码';
const BOARD_LABEL = '赛后保持榜单隐藏';
const CODE_DESCRIPTION = '结束后能看到其他人的提交代码。';
const BOARD_DESCRIPTION = '结束后普通学生也看不到榜单。';
const VERDICT_LABEL = '学生能看到每题对错';
const VERDICT_DESCRIPTION = '关掉后学生只看到总分。';
const PASS_LABEL = '及格线';
const ATTEMPT_LABEL = '最多考几次';
const PASS_HINT = '留空 = 不设及格线，也不能补考';
const ATTEMPT_HINT = '含第一次。需要先设及格线';
const ATTEMPT_SUFFIX = '次。不及格且次数没用完，学生可以重新抽卷再考。';
const PASS_OVER_FULL = '及格线不能超过满分';
const FULL_SCORE_TEXT = '满分 110';
const BEGIN_MISSING = '请填写开始时间';
const UNSAVED_ONE = '1 项修改未保存';

interface RecordedCall {
  method: string;
  pathname: string;
  body: string;
}

interface RoutedCall {
  method: string;
  url: URL;
  body: string;
}

interface EditOptions {
  rule: string;
  title: string;
  allowPostContestView: boolean;
  allowPostContestPractice: boolean;
  allowPostContestSubmit: boolean;
  allowViewCode: boolean;
  keepScoreboardHidden: boolean;
  exam: boolean;
  scores: Record<string, number> | null;
  begin?: Date;
  windowHours?: number;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function localStamp(date: Date): { date: string; time: string } {
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  };
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://krypton.local');
  if (input instanceof URL) return input;
  if (typeof Request !== 'undefined' && input instanceof Request) return new URL(input.url);
  throw new TypeError('unexpected fetch input');
}

async function readRequestBody(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Blob) return body.text();
  throw new TypeError('unexpected request body');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function userIds(body: string): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const args = parsed.args;
  if (!isRecord(args) || !Array.isArray(args.ids)) return [];
  return args.ids.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
}

function shareState(): Record<string, unknown> {
  return {
    shared: null,
    canShare: true,
    ownHiddenUnshared: [],
    othersHiddenUnshared: [],
  };
}

function editDocument(options: EditOptions): Record<string, unknown> {
  const begin = options.begin ?? BEGIN;
  const windowHours = options.windowHours ?? WINDOW_HOURS;
  const end = new Date(begin.getTime() + windowHours * 3_600_000);
  const tdoc: Record<string, unknown> = {
    _id: CONTEST_ID,
    title: options.title,
    content: '闭卷说明',
    rule: options.rule,
    beginAt: begin.toISOString(),
    endAt: end.toISOString(),
    pids: [8, 9],
    rated: false,
    autoHide: false,
    assign: [],
    hidden: false,
    maintainer: [MAINTAINER_ID],
    allowViewCode: options.allowViewCode,
    allowPrint: false,
    keepScoreboardHidden: options.keepScoreboardHidden,
    allowVirtual: false,
    allowPostContestView: options.allowPostContestView,
    allowPostContestPractice: options.allowPostContestPractice,
    allowPostContestSubmit: options.allowPostContestSubmit,
    langs: ['py.py3'],
    vigilEnabled: true,
    entryMode: 'client_required',
    approvalMode: 'auto',
    lockdownMode: true,
    networkLockdownMode: false,
    networkLockdownFailurePolicy: 'report_only',
    networkWhitelistHosts: 'judge.example',
    networkWhitelistIps: '10.0.0.8',
    networkWhitelistPorts: '443',
    pauseOnDisconnect: true,
    screenshotIntervalMs: 15000,
    exclusive: true,
    clientLoginBlockBeforeMinutes: 20,
    clientLoginBlockAfterMinutes: 10,
    liveEnabled: false,
    recordEnabled: true,
    cameraEnabled: false,
    screenshotJitterMs: 5000,
    vigilProcessWhitelist: 'Code.exe',
    participantScopeMode: 'groups',
    participantSchoolIds: [],
    participantGroupIds: ['group-open'],
    participationMode: 'individual',
  };
  if (options.scores) tdoc.score = options.scores;
  if (options.exam) tdoc.examShowVerdict = true;
  return {
    page_name: 'contest_edit',
    inviteCode: INVITE_CODE,
    duration: windowHours,
    beginAt: begin.toISOString(),
    participationRevision: 4,
    teamModeClearConfirmation: 'clear-token',
    scopeSchools: [{ _id: 'school-1', name: '一中' }],
    scopeGroups: [{ _id: 'group-open', name: '一班', schoolId: 'school-1' }],
    canAutoHideProblems: true,
    activeTeamCount: 0,
    recordCount: 3,
    canManageTeamBatches: false,
    canUpdatePlannedTeamBatch: false,
    teamBatches: [],
    tdoc,
  };
}

function acmDocument(title: string, patch: Partial<EditOptions> = {}): Record<string, unknown> {
  return editDocument({
    rule: 'acm',
    title,
    allowPostContestView: true,
    allowPostContestPractice: false,
    allowPostContestSubmit: false,
    allowViewCode: true,
    keepScoreboardHidden: true,
    exam: false,
    scores: null,
    ...patch,
  });
}

function examDocument(title: string): Record<string, unknown> {
  return editDocument({
    rule: 'exam',
    title,
    allowPostContestView: true,
    allowPostContestPractice: true,
    allowPostContestSubmit: false,
    allowViewCode: true,
    keepScoreboardHidden: true,
    exam: true,
    scores: { 8: 40, 9: 70 },
  });
}

function oiDocument(rule: 'oi' | 'ledo' | 'ioi', title: string): Record<string, unknown> {
  return editDocument({
    rule,
    title,
    allowPostContestView: true,
    allowPostContestPractice: true,
    allowPostContestSubmit: true,
    allowViewCode: false,
    keepScoreboardHidden: false,
    exam: false,
    scores: null,
  });
}

function paperProblem(docId: number, pid: string, title: string, score: number | null): TeachPaperProblem {
  return {
    docId,
    pid,
    title,
    kind: 'programming',
    score,
    hidden: false,
    mine: true,
    difficulty: null,
  };
}

function paperFor(scored: boolean): TeachPaper {
  return {
    problems: [
      paperProblem(8, 'P1008', '第一题', scored ? 40 : null),
      paperProblem(9, 'P1009', '第二题', scored ? 70 : null),
    ],
    stages: null,
    examPaperQuotas: null,
  };
}

function links(): TeachLinks {
  return {
    studentView: `/contest/${CONTEST_ID}`,
    scoreboard: `/contest/${CONTEST_ID}/scoreboard`,
    manage: `/contest/${CONTEST_ID}/management`,
    users: `/contest/${CONTEST_ID}/user`,
    clarification: `/contest/${CONTEST_ID}/clarification`,
    grading: null,
    teams: null,
    balloon: null,
    print: null,
    code: null,
    files: `/contest/${CONTEST_ID}/management`,
    redemption: null,
  };
}

function capabilities(): TeachCapabilities {
  return {
    canDelete: true,
    canShare: true,
    canGrade: false,
    canManageTeamBatches: false,
    isSystemAdmin: false,
    canPin: false,
  };
}

function stats(): TeachStats {
  return {
    participantCount: 12,
    startedCount: null,
    finalizedCount: null,
    submittedCount: 4,
    recordCount: 9,
    audienceCount: null,
    problemStats: null,
  };
}

function container(type: TeachType, rule: string, title: string): TeachContainerSummary {
  return {
    type,
    id: CONTEST_ID,
    rule,
    title,
    status: 'upcoming',
    beginAt: BEGIN.toISOString(),
    endAt: END.toISOString(),
    durationMinutes: null,
    penaltySince: null,
    lockAt: null,
    audience: { mode: 'groups', groupNames: ['一班'], schoolNames: [], boundStudentCount: 30 },
    owner: { uid: 4, name: '王老师' },
    maintainers: [{ uid: MAINTAINER_ID, name: '协作者' }],
    createdAt: '2026-01-02T00:00:00.000Z',
    schoolShared: null,
    copiedFrom: null,
    examPassScore: null,
    examAttemptLimit: null,
    participationMode: 'individual',
    vigilEnabled: true,
    entryMode: 'client_required',
    links: links(),
  };
}

function workbench(type: TeachType, rule: string, title: string, scored: boolean): TeachWorkbenchPayload {
  return {
    container: container(type, rule, title),
    paper: paperFor(scored),
    stats: stats(),
    capabilities: capabilities(),
  };
}

function pageBootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-01-15T01:00:00.000Z',
    user: {
      id: 4,
      name: 'wang',
      mail: 'wang@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/training',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/domains',
      messages: '/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/settings',
      security: '/security',
      files: '/files',
      records: '/records',
      domainDashboard: '/domain',
      domainPermission: '/domain/perm',
      manage: '/manage',
      status: '/status',
      problemDetail: '/p/:pid',
      contestDetail: '/contest/:tid',
      homeworkDetail: '/homework/:tid',
      trainingDetail: '/training/:tid',
      discussionDetail: '/discuss/:did',
      discussionNode: '/discuss/node/:node',
      userDetail: '/user/:uid',
      recordDetail: '/record/:rid',
    },
    udict: {},
    page: { templateName: 'teach_workbench.html', data: {} },
  };
}

function installFetch(type: TeachType, raw: Record<string, unknown>, configured = false): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const sharePath = `/teach/${type}/${CONTEST_ID}/share`;
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = await readRequestBody(init?.body);
    const call: RoutedCall = { method, url, body };
    calls.push({ method, pathname: url.pathname, body });
    if (call.method === 'GET' && url.pathname.endsWith('/set-settings')) {
      if (!configured && type === 'exam') {
        return jsonResponse({
          late: { enabled: false },
          revision: 1,
          beginAt: BEGIN.toISOString(),
          endAt: END.toISOString(),
          entryMode: 'client_required',
          postExamBufferMinutes: 0,
          clientLoginBlockAfterMinutes: 10,
          allowPostContestView: true,
          allowPostContestSubmit: true,
        });
      }
      return jsonResponse({ settings: createDraftConfig('exam').settings, revision: 1, lockAt: null });
    }
    if (call.method === 'GET' && url.pathname === EDIT_PATH) return jsonResponse(raw);
    if (call.method === 'POST' && url.pathname === EDIT_PATH) return jsonResponse({ saved: true });
    if (call.method === 'GET' && url.pathname === sharePath) return jsonResponse(shareState());
    if (call.method === 'GET' && url.pathname === `/teach/${type}/${CONTEST_ID}/collaborators`) {
      return jsonResponse({
        owner: { uid: MAINTAINER_ID, name: '教师' }, canManage: true,
        grantableCapabilities: ['view_set'], canGrantSyncProblemVerify: false, collaborators: [],
      });
    }
    if (call.method === 'GET' && url.pathname === `/teach/${type}/${CONTEST_ID}/share-codes`) {
      return jsonResponse({
        canGenerateCopy: true, canGenerateCollaborate: false, grantableCapabilities: [], canGrantSyncProblemVerify: false,
        ownGrantableHiddenProblems: [], unshareableHiddenProblems: [], codes: [],
      });
    }
    if (call.method === 'POST' && url.pathname === '/d/system/api/users') {
      return jsonResponse(userIds(body).map((id) => ({ _id: id, uname: 'teacher', displayName: '协作者' })));
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function DirtyProbe() {
  const dirty = useWorkbenchDirty();
  return <p data-testid="settings-dirty">{[...dirty.dirtyTabs].sort().join(',')}</p>;
}

function renderSettings(
  type: TeachType,
  rule: string,
  title: string,
  raw: Record<string, unknown>,
  scored: boolean,
  configured = false,
): RecordedCall[] {
  const calls = installFetch(type, raw, configured);
  const payload = workbench(type, rule, title, scored);
  if (configured) payload.container.setPublication = 'published';
  render(
    <BootstrapProvider bootstrap={pageBootstrap()}>
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type={type} id={CONTEST_ID}>
          <DirtyProbe />
          <SettingsContestTab payload={payload} onNavigateTab={() => undefined} />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>
    </BootstrapProvider>,
  );
  return calls;
}

function inputByLabel(name: string | RegExp): HTMLInputElement {
  const found = screen.getByLabelText(name);
  if (!(found instanceof HTMLInputElement)) throw new TypeError('expected an input');
  return found;
}

function switchByLabel(name: string): HTMLInputElement {
  const found = screen.getByRole('switch', { name });
  if (!(found instanceof HTMLInputElement)) throw new TypeError(`expected a switch named ${name}`);
  return found;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  fireEvent.change(input, { target: { value } });
}

function editPosts(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.method === 'POST' && call.pathname === EDIT_PATH);
}

function postedParams(calls: RecordedCall[]): URLSearchParams {
  const posts = editPosts(calls);
  expect(posts).toHaveLength(1);
  const posted = posts[0];
  if (!posted) throw new TypeError('missing contest edit post');
  return new URLSearchParams(posted.body);
}

function expectNoEditPost(calls: RecordedCall[]): void {
  expect(editPosts(calls)).toHaveLength(0);
}

function openWindowMinutes(raw: string | null): number {
  expect(typeof raw, 'duration').toBe('string');
  if (typeof raw !== 'string' || raw.trim() === '') throw new TypeError('missing duration');
  const hours = Number(raw);
  expect(Number.isFinite(hours), raw).toBe(true);
  return Math.round(hours * 60);
}

function expectPostedForm(calls: RecordedCall[], raw: Record<string, unknown>, patch: Partial<ContestFormState>): void {
  const posts = editPosts(calls);
  expect(posts).toHaveLength(1);
  const posted = posts[0];
  if (!posted) throw new TypeError('missing contest edit post');
  const actual = new URLSearchParams(posted.body);
  const expected = contestFormBody({ ...parseContestSnapshot(raw).state, ...patch });
  const keys = new Set<string>([...expected.keys(), ...actual.keys()]);
  for (const key of keys) {
    expect(actual.get(key), key).toBe(expected.get(key));
  }
}

function ruleTabNames(): string[] {
  return screen.getAllByRole('tab').map((tab) => tab.textContent?.trim() ?? '');
}

describe('contest and exam settings', () => {
  it('keeps configured exam policies in advanced settings and strips legacy settings from basic saves', async () => {
    const raw = editDocument({ rule: 'exam', title: '考试', exam: true, scores: null, allowPostContestView: true, allowPostContestPractice: false, allowPostContestSubmit: false, allowViewCode: false, keepScoreboardHidden: false });
    const calls = renderSettings('exam', 'exam', '考试', raw, false, true);
    await screen.findByRole('tab', { name: '高级规则' });
    expect(screen.queryByLabelText('个人限时')).toBeNull();
    expect(screen.queryByText('成绩与补考')).toBeNull();
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '统一考试' } });
    await userEvent.setup().click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));
    const body = postedParams(calls);
    expect(body.get('duration')).toBe(String(WINDOW_HOURS));
    expect(body.get('rated')).toBe('false');
    for (const key of ['contestDuration', 'examShowVerdict', 'examPassScore', 'examAttemptLimit', 'examPaperQuotas', 'keepScoreboardHidden']) expect(body.has(key)).toBe(false);
  });

  it('forces rated=false when saving a setConfig contest with rule=contest even if snapshot had rated=true', async () => {
    const raw = editDocument({
      rule: 'contest',
      title: '新版比赛',
      exam: false,
      scores: null,
      allowPostContestView: true,
      allowPostContestPractice: false,
      allowPostContestSubmit: false,
      allowViewCode: false,
      keepScoreboardHidden: false,
    });
    (raw.tdoc as Record<string, unknown>).rated = true;
    const calls = renderSettings('exam', 'contest', '新版比赛', raw, false, true);
    await screen.findByRole('tab', { name: '高级规则' });
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '新版比赛二' } });
    await userEvent.setup().click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));
    expect(postedParams(calls).get('rated')).toBe('false');
  });

  it('disables personal time while an acm lock is set and restores both directions', async () => {
    const title = '校赛';
    const raw = acmDocument(title);
    const parsed = parseContestSnapshot(raw);
    expect(parsed.state.lockMinutes).toBeNull();
    expect(parsed.state.personalHours).toBeNull();
    expect(parsed.state.windowHours).toBe(WINDOW_HOURS);
    renderSettings('acm', 'acm', title, raw, false);

    expect(await screen.findByRole('heading', { name: '基本信息' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '时间' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '截止与赛后' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '结束以后' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '赛后' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '成绩与补考' })).toBeNull();
    expect(screen.queryByText('赛制')).toBeNull();
    expect(screen.getByText(TIME_DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByText(CONTEST_OPEN_HINT)).toBeInTheDocument();
    expect(screen.getByText(LOCK_EMPTY_HINT)).toBeInTheDocument();
    const begin = localStamp(BEGIN);
    const end = localStamp(END);
    expect(inputByLabel('开始日期')).toHaveValue(begin.date);
    expect(inputByLabel('开始时间')).toHaveValue(begin.time);
    expect(inputByLabel('结束日期')).toHaveValue(end.date);
    expect(inputByLabel('结束时间')).toHaveValue(end.time);
    expect(inputByLabel('封榜')).toBeEnabled();
    expect(inputByLabel('封榜')).toHaveValue('');
    expect(inputByLabel(/个人限时/)).toBeEnabled();
    expect(screen.getByText(CONTEST_PERSONAL_HINT)).toBeInTheDocument();

    setInputValue(inputByLabel('封榜'), '60');
    await waitFor(() => expect(inputByLabel(/个人限时/)).toBeDisabled());
    expect(inputByLabel('封榜')).toBeEnabled();
    expect(inputByLabel('封榜')).toHaveValue('60');
    expect(screen.getByText(LOCK_BLOCKS_PERSONAL)).toBeInTheDocument();
    expect(screen.queryByText(CONTEST_PERSONAL_HINT)).toBeNull();

    setInputValue(inputByLabel('封榜'), '');
    await waitFor(() => expect(inputByLabel(/个人限时/)).toBeEnabled());
    expect(screen.queryByText(LOCK_BLOCKS_PERSONAL)).toBeNull();
    expect(screen.getByText(CONTEST_PERSONAL_HINT)).toBeInTheDocument();
    expect(screen.getByText(LOCK_EMPTY_HINT)).toBeInTheDocument();

    setInputValue(inputByLabel(/个人限时/), '90');
    await waitFor(() => expect(inputByLabel('封榜')).toBeDisabled());
    expect(screen.getByText(PERSONAL_BLOCKS_LOCK)).toBeInTheDocument();
    expect(screen.queryByText(LOCK_EMPTY_HINT)).toBeNull();
    expect(inputByLabel(/个人限时/)).toBeEnabled();

    setInputValue(inputByLabel(/个人限时/), '');
    await waitFor(() => expect(inputByLabel('封榜')).toBeEnabled());
    expect(screen.getByText(LOCK_EMPTY_HINT)).toBeInTheDocument();
    expect(screen.queryByText(PERSONAL_BLOCKS_LOCK)).toBeNull();
  });

  it('keeps a 100 minute open window when only the personal limit changes', async () => {
    const user = userEvent.setup();
    const title = '分钟窗口';
    const begin = new Date(2026, 0, 15, 14, 0, 0, 0);
    const windowHours = 100 / 60;
    const raw = acmDocument(title, { begin, windowHours });
    const parsed = parseContestSnapshot(raw);
    expect(parsed.state.beginTime).toBe('14:00');
    expect(parsed.state.windowHours).toBe(windowHours);
    expect(parsed.state.personalHours).toBeNull();
    const calls = renderSettings('acm', 'acm', title, raw, false);
    const stamp = localStamp(begin);

    expect(await screen.findByLabelText('开始时间')).toHaveValue('14:00');
    expect(inputByLabel('开始日期')).toHaveValue(stamp.date);
    expect(inputByLabel('结束日期')).toHaveValue(stamp.date);
    expect(inputByLabel('结束时间')).toHaveValue('15:40');

    setInputValue(inputByLabel(/个人限时/), '45');
    await user.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));
    const posted = postedParams(calls);
    expect(openWindowMinutes(posted.get('duration'))).toBe(100);
    expect(posted.get('beginAtDate')).toBe(stamp.date);
    expect(posted.get('beginAtTime')).toBe('14:00');
    expect(openWindowMinutes(posted.get('contestDuration'))).toBe(45);
  });

  it('keeps a newer exam closing time when only the title is edited', async () => {
    const user = userEvent.setup();
    const raw = examDocument('期末整卷');
    const calls = renderSettings('exam', 'exam', '期末整卷', raw, true);
    await screen.findByLabelText('标题');
    const tdoc = raw.tdoc;
    if (!tdoc || typeof tdoc !== 'object' || !('endAt' in tdoc)) throw new Error('missing exam end');
    tdoc.endAt = new Date(+BEGIN + 3600000).toISOString();
    raw.duration = 1;
    setInputValue(inputByLabel('标题'), '期末复习');
    await user.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));
    expect(postedParams(calls).get('duration')).toBe('1');
  });

  it('keeps an unsaved OI title when another teacher switched the paper to an exam before save', async () => {
    const raw = oiDocument('oi', '期末');
    raw.legacyPaperVersion = 'a'.repeat(64);
    const calls = renderSettings('oi', 'oi', '期末', raw, true);
    fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '期末修订' } });
    const exam = examDocument('期末');
    if (!isRecord(exam.tdoc)) throw new Error('missing exam');
    Object.assign(exam.tdoc, { examPaperQuotas: { programming: 1 }, examPassScore: 60, examAttemptLimit: 2, score: { 8: 100, 9: 100 } });
    Object.assign(raw, exam, { legacyPaperVersion: 'b'.repeat(64) });

    await userEvent.setup().click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/赛制.*刷新/)).toBeInTheDocument();
    expect(calls.filter((call) => call.pathname === EDIT_PATH && call.method === 'GET')).toHaveLength(2);
    expectNoEditPost(calls);
    expect(inputByLabel('标题')).toHaveValue('期末修订');
    expect(screen.getByTestId('settings-dirty').textContent).toBe('settings');
  });

  it('merges a title edit with a newer exam pass line and retake limit', async () => {
    const raw = examDocument('期末');
    const calls = renderSettings('exam', 'exam', '期末', raw, true);
    fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '期末修订' } });
    if (!isRecord(raw.tdoc)) throw new Error('missing exam');
    Object.assign(raw.tdoc, { examPassScore: 60, examAttemptLimit: 2, examShowVerdict: false });
    await userEvent.setup().click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));
    expectPostedForm(calls, raw, { title: '期末修订' });
  });

  it('allows an explicit OI rule change against the original paper version', async () => {
    const raw = oiDocument('oi', '校赛');
    raw.legacyPaperVersion = 'c'.repeat(64);
    const calls = renderSettings('oi', 'oi', '校赛', raw, true);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'IOI' }));
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));
    expectPostedForm(calls, raw, { rule: 'ioi' });
  });

  it('blocks an explicit OI rule change after another teacher edits the scores', async () => {
    const raw = oiDocument('oi', '校赛');
    raw.legacyPaperVersion = 'c'.repeat(64);
    const calls = renderSettings('oi', 'oi', '校赛', raw, true);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'IOI' }));
    if (!isRecord(raw.tdoc)) throw new Error('missing contest');
    raw.tdoc.score = { 8: 50, 9: 50 };
    raw.legacyPaperVersion = 'd'.repeat(64);
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/试卷.*刷新/)).toBeInTheDocument();
    expectNoEditPost(calls);
    expect(screen.getByTestId('settings-dirty').textContent).toBe('settings');
  });

  it('saves an exam pass score and attempt limit without dropping the rest of the snapshot', async () => {
    const user = userEvent.setup();
    const title = '期末整卷';
    const raw = examDocument(title);
    const parsed = parseContestSnapshot(raw);
    expect(parsed.state.examPassScore).toBeNull();
    expect(parsed.state.examAttemptLimit).toBeNull();
    expect(parsed.state.vigil.vigilEnabled).toBe(true);
    const calls = renderSettings('exam', 'exam', title, raw, true);

    expect(await screen.findByRole('heading', { name: '成绩与补考' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '截止与赛后' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '结束以后' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '赛后' })).toBeNull();
    expect(screen.queryByLabelText('封榜')).toBeNull();
    expect(screen.queryByText('赛制')).toBeNull();
    expect(screen.queryByRole('switch', { name: VIEW_LABEL })).toBeNull();
    expect(screen.queryByRole('switch', { name: PRACTICE_LABEL })).toBeNull();
    expect(screen.queryByRole('switch', { name: CODE_LABEL })).toBeNull();
    expect(screen.queryByRole('switch', { name: BOARD_LABEL })).toBeNull();
    expect(screen.getByText(EXAM_OPEN_HINT)).toBeInTheDocument();
    expect(switchByLabel(VERDICT_LABEL)).toBeChecked();
    expect(screen.getByText(VERDICT_DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByText(PASS_HINT)).toBeInTheDocument();
    expect(screen.getByText(ATTEMPT_HINT)).toBeInTheDocument();
    expect(screen.getByText(ATTEMPT_SUFFIX)).toBeInTheDocument();
    expect(screen.getByText(FULL_SCORE_TEXT, { exact: false })).toBeInTheDocument();
    const attempts = inputByLabel(ATTEMPT_LABEL);
    expect(attempts).toBeDisabled();
    expect(screen.getByText(ATTEMPT_LABEL)).toBeInTheDocument();

    setInputValue(inputByLabel(PASS_LABEL), '60');
    await waitFor(() => expect(inputByLabel(ATTEMPT_LABEL)).toBeEnabled());
    setInputValue(inputByLabel(ATTEMPT_LABEL), '2');
    await user.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));

    const posted = postedParams(calls);
    expect(posted.get('examPassScore')).toBe('60');
    expect(posted.get('examAttemptLimit')).toBe('2');
    expect(posted.get('vigilEnabled')).toBe('true');
    expect(posted.get('code')).toBe(INVITE_CODE);
    expect(posted.get('title')).toBe(title);
    expect(posted.get('pids')).toBe('8,9');
    expect(posted.get('maintainer')).toBe(String(MAINTAINER_ID));
    expect(posted.get('networkWhitelistHosts')).toBe('judge.example');
    expectPostedForm(calls, raw, { examPassScore: 60, examAttemptLimit: 2 });
  });

  it('refuses a pass score above the known paper full score and does not post', async () => {
    const user = userEvent.setup();
    const raw = examDocument('期末整卷');
    const calls = renderSettings('exam', 'exam', '期末整卷', raw, true);

    expect(await screen.findByText(FULL_SCORE_TEXT, { exact: false })).toBeInTheDocument();
    setInputValue(inputByLabel(PASS_LABEL), '111');
    const attempts = inputByLabel(ATTEMPT_LABEL);
    if (!attempts.disabled) setInputValue(attempts, '2');
    await user.click(await screen.findByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert', { name: PASS_OVER_FULL })).toBeInTheDocument();
    expectNoEditPost(calls);
  });

  it('does not post when the open window is missing a start time', async () => {
    const user = userEvent.setup();
    const raw = acmDocument('校赛');
    const calls = renderSettings('acm', 'acm', '校赛', raw, false);

    const beginDate = await screen.findByLabelText('开始日期');
    expect(beginDate).toHaveValue(localStamp(BEGIN).date);
    fireEvent.change(beginDate, { target: { value: '' } });
    await user.click(await screen.findByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert', { name: BEGIN_MISSING })).toBeInTheDocument();
    expectNoEditPost(calls);
  });

  it('uses unified 3-state post-end access without duplicate switches and preserves all 27 tri-state combinations on unrelated edits (Q39 / A78 / X05)', async () => {
    const user = userEvent.setup();
    const raw = acmDocument('校赛');
    const parsed = parseContestSnapshot(raw);
    expect(parsed.state.allowPostContestView).toBe(true);
    expect(parsed.state.allowPostContestPractice).toBe(false);
    expect(parsed.state.allowPostContestSubmit).toBe(false);
    const calls = renderSettings('acm', 'acm', '校赛', raw, false);

    expect(await screen.findByRole('heading', { name: '截止与赛后' })).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: VIEW_LABEL })).toBeNull();
    expect(screen.queryByRole('switch', { name: PRACTICE_LABEL })).toBeNull();
    expect(screen.getByRole('radio', { name: '仅查看' })).toBeChecked();
    expect(screen.getByRole('switch', { name: '允许虚拟参赛' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: '允许打印' })).not.toBeChecked();
    expect(screen.getByLabelText('考后封锁与缓冲（分钟）')).toHaveValue(10);
    expect(screen.getByText(CODE_DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByText(BOARD_DESCRIPTION)).toBeInTheDocument();

    // Switch to 禁止查看, then 允许自由补题, and save explicit 0 buffer.
    await user.click(screen.getByRole('radio', { name: '禁止查看' }));
    expect(screen.getByRole('radio', { name: '禁止查看' })).toBeChecked();
    expect(switchByLabel(CODE_LABEL)).toBeEnabled();
    expect(switchByLabel(BOARD_LABEL)).toBeEnabled();

    await user.click(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' }));
    expect(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' })).toBeChecked();
    setInputValue(inputByLabel('考后封锁与缓冲（分钟）'), '0');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(editPosts(calls)).toHaveLength(1));

    const posted = postedParams(calls);
    expect(posted.get('allowPostContestPractice')).toBe('true');
    expect(posted.get('allowPostContestSubmit')).toBe('true');
    expect(posted.get('allowPostContestView')).toBe('true');
    expect(posted.get('clientLoginBlockAfterMinutes')).toBe('0');
    expectPostedForm(calls, raw, {
      allowPostContestView: true,
      allowPostContestPractice: true,
      allowPostContestSubmit: true,
      vigil: { ...parsed.state.vigil, clientLoginBlockAfterMinutes: 0 },
    });

    // Enumerate all 27 tri-state combinations (missing/true/false) and verify an unrelated title edit keeps every raw flag untouched.
    const tri = [undefined, true, false] as const;
    for (const view of tri) {
      for (const practice of tri) {
        for (const submit of tri) {
          cleanup();
          const comboRaw = acmDocument('组合测试');
          const tdoc = comboRaw.tdoc as Record<string, unknown>;
          if (view === undefined) delete tdoc.allowPostContestView;
          else tdoc.allowPostContestView = view;
          if (practice === undefined) delete tdoc.allowPostContestPractice;
          else tdoc.allowPostContestPractice = practice;
          if (submit === undefined) delete tdoc.allowPostContestSubmit;
          else tdoc.allowPostContestSubmit = submit;

          const comboCalls = renderSettings('acm', 'acm', '组合测试', comboRaw, false);
          const expectedRadio = view === false
            ? '禁止查看'
            : practice !== false && submit !== false
              ? '允许自由补题（不计入正式成绩）'
              : '仅查看';
          expect(await screen.findByRole('radio', { name: expectedRadio })).toBeChecked();
          setInputValue(inputByLabel('标题'), '仅修改标题');
          await user.click(screen.getByRole('button', { name: '保存' }));
          await waitFor(() => expect(editPosts(comboCalls)).toHaveLength(1));
          const params = postedParams(comboCalls);
          expect(params.get('allowPostContestView')).toBe(view === undefined ? null : String(view));
          expect(params.get('allowPostContestPractice')).toBe(practice === undefined ? null : String(practice));
          expect(params.get('allowPostContestSubmit')).toBe(submit === undefined ? null : String(submit));
        }
      }
    }
  });

  it('shows one unsaved change after the title changes and restores it on discard', async () => {
    const user = userEvent.setup();
    const title = '数据结构校赛';
    const nextTitle = '数据结构校赛修订';
    const raw = acmDocument(title);
    const calls = renderSettings('acm', 'acm', title, raw, false);

    expect(await screen.findByLabelText('标题')).toHaveValue(title);
    expect(screen.getByText(MARKDOWN_HINT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '放弃' })).toBeNull();
    expect(screen.getByTestId('settings-dirty').textContent).toBe('');

    setInputValue(inputByLabel('标题'), nextTitle);
    expect(await screen.findByText(UNSAVED_ONE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '放弃' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('settings-dirty').textContent).toBe('settings'));

    await user.click(screen.getByRole('button', { name: '放弃' }));
    await waitFor(() => {
      expect(inputByLabel('标题')).toHaveValue(title);
      expect(screen.queryByText(UNSAVED_ONE)).toBeNull();
      expect(screen.queryByRole('button', { name: '放弃' })).toBeNull();
      expect(screen.getByTestId('settings-dirty').textContent).toBe('');
    });
    expectNoEditPost(calls);
  });

  it('adds a ledo rule segment only when the document rule is ledo', async () => {
    const ledoTitle = 'Ledo 模拟';
    const ledoRaw = oiDocument('ledo', ledoTitle);
    expect(parseContestSnapshot(ledoRaw).state.rule).toBe('ledo');
    renderSettings('oi', 'ledo', ledoTitle, ledoRaw, false);

    expect(await screen.findByRole('tab', { name: 'Ledo' })).toBeInTheDocument();
    expect(screen.getByText('赛制')).toBeInTheDocument();
    expect(ruleTabNames()).toEqual(['OI', 'IOI', '严格 IOI', 'Ledo']);
    expect(screen.getByRole('tab', { name: 'Ledo' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: '截止与赛后' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '成绩与补考' })).toBeNull();
    expect(inputByLabel('封榜')).toBeInTheDocument();
    expect(screen.getByText(CONTEST_OPEN_HINT)).toBeInTheDocument();

    cleanup();
    const ioiTitle = 'IOI 模拟';
    const ioiRaw = oiDocument('ioi', ioiTitle);
    expect(parseContestSnapshot(ioiRaw).state.rule).toBe('ioi');
    renderSettings('oi', 'ioi', ioiTitle, ioiRaw, false);

    expect(await screen.findByRole('tab', { name: 'IOI' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'Ledo' })).toBeNull();
    expect(ruleTabNames()).toEqual(['OI', 'IOI', '严格 IOI']);
  });

  it('tracks LegacyExamDeadline dirty state and refreshes endAt in SettingsContestForm after save', async () => {
    const title = '期末考试';
    const raw = examDocument(title);
    const updatedEnd = new Date(END.getTime() + 60 * 60 * 1000);
    let currentEndIso = END.toISOString();
    let currentDuration = WINDOW_HOURS;
    let deadlineState: Record<string, unknown> = {
      late: { enabled: false },
      revision: 1,
      beginAt: BEGIN.toISOString(),
      endAt: currentEndIso,
    };

    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
      const url = requestUrl(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = await readRequestBody(init?.body);
      if (method === 'GET' && url.pathname.endsWith('/set-settings')) return jsonResponse(deadlineState);
      if (method === 'POST' && url.pathname.endsWith('/set-settings')) {
        currentEndIso = updatedEnd.toISOString();
        currentDuration = WINDOW_HOURS + 1;
        const parsedBody = JSON.parse(body) as { expectedRevision: number; late: Record<string, unknown> };
        deadlineState = {
          late: parsedBody.late,
          revision: parsedBody.expectedRevision + 1,
          beginAt: BEGIN.toISOString(),
          endAt: currentEndIso,
        };
        return jsonResponse(deadlineState);
      }
      if (method === 'GET' && url.pathname === EDIT_PATH) {
        const snapshotTdoc = { ...(raw.tdoc as Record<string, unknown>), endAt: currentEndIso };
        return jsonResponse({ ...raw, duration: currentDuration, tdoc: snapshotTdoc });
      }
      if (method === 'GET' && url.pathname === `/teach/exam/${CONTEST_ID}/share`) return jsonResponse(shareState());
      if (method === 'POST' && url.pathname === '/d/system/api/users') {
        return jsonResponse(userIds(body).map((id) => ({ _id: id, uname: 'teacher', displayName: '协作者' })));
      }
      throw new Error(`unexpected ${method} ${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const payload = workbench('exam', 'exam', title, true);
    render(
      <BootstrapProvider bootstrap={pageBootstrap()}>
        <WorkbenchDirtyProvider>
          <LegacySnapshotProvider type="exam" id={CONTEST_ID}>
            <DirtyProbe />
            <SettingsContestTab payload={payload} onNavigateTab={() => undefined} />
          </LegacySnapshotProvider>
        </WorkbenchDirtyProvider>
      </BootstrapProvider>,
    );

    const user = userEvent.setup();
    const practiceRadio = await screen.findByRole('radio', { name: '允许自由补题（不计入正式成绩）' });
    expect(screen.getByTestId('settings-dirty').textContent).toBe('');

    await user.click(practiceRadio);
    await waitFor(() => expect(screen.getByTestId('settings-dirty').textContent).toBe('settings'));

    await user.click(screen.getByRole('button', { name: '保存截止与赛后设置' }));
    const nextEnd = localStamp(updatedEnd);
    await waitFor(() => {
      expect(screen.getByTestId('settings-dirty').textContent).toBe('');
      expect(inputByLabel('结束日期')).toHaveValue(nextEnd.date);
      expect(inputByLabel('结束时间')).toHaveValue(nextEnd.time);
    });
  });

  it('preserves unsaved title, description, and pass score when LegacyExamDeadline saves and refreshes endAt', async () => {
    const title = '期末考试';
    const editedTitle = '期末考试（未保存修订）';
    const editedPass = '70';
    const raw = examDocument(title);
    const updatedEnd = new Date(END.getTime() + 60 * 60 * 1000);
    let currentEndIso = END.toISOString();
    let currentDuration = WINDOW_HOURS;
    let currentTitle = title;
    let currentPass: number | null = null;
    let deadlineState: Record<string, unknown> = {
      late: { enabled: false },
      revision: 1,
      beginAt: BEGIN.toISOString(),
      endAt: currentEndIso,
    };
    let setSettingsGets = 0;
    let shareGets = 0;
    const postedEdits: URLSearchParams[] = [];

    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
      const url = requestUrl(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = await readRequestBody(init?.body);
      if (method === 'GET' && url.pathname.endsWith('/set-settings')) {
        setSettingsGets += 1;
        return jsonResponse(deadlineState);
      }
      if (method === 'POST' && url.pathname.endsWith('/set-settings')) {
        currentEndIso = updatedEnd.toISOString();
        currentDuration = WINDOW_HOURS + 1;
        const parsedBody = JSON.parse(body) as { expectedRevision: number; late: Record<string, unknown> };
        deadlineState = {
          late: parsedBody.late,
          revision: parsedBody.expectedRevision + 1,
          beginAt: BEGIN.toISOString(),
          endAt: currentEndIso,
        };
        return jsonResponse(deadlineState);
      }
      if (method === 'GET' && url.pathname === EDIT_PATH) {
        const snapshotTdoc = {
          ...(raw.tdoc as Record<string, unknown>),
          title: currentTitle,
          endAt: currentEndIso,
          examPassScore: currentPass,
        };
        return jsonResponse({ ...raw, duration: currentDuration, tdoc: snapshotTdoc });
      }
      if (method === 'POST' && url.pathname === EDIT_PATH) {
        const params = new URLSearchParams(body);
        postedEdits.push(params);
        currentTitle = params.get('title') ?? currentTitle;
        const rawPass = params.get('examPassScore');
        currentPass = rawPass ? Number(rawPass) : null;
        return jsonResponse({ ok: true });
      }
      if (method === 'GET' && url.pathname === `/teach/exam/${CONTEST_ID}/share`) {
        shareGets += 1;
        return jsonResponse(shareState());
      }
      if (method === 'POST' && url.pathname === '/d/system/api/users') {
        return jsonResponse(userIds(body).map((id) => ({ _id: id, uname: 'teacher', displayName: '协作者' })));
      }
      throw new Error(`unexpected ${method} ${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const payload = workbench('exam', 'exam', title, true);
    render(
      <BootstrapProvider bootstrap={pageBootstrap()}>
        <WorkbenchDirtyProvider>
          <LegacySnapshotProvider type="exam" id={CONTEST_ID}>
            <DirtyProbe />
            <SettingsContestTab payload={payload} onNavigateTab={() => undefined} />
          </LegacySnapshotProvider>
        </WorkbenchDirtyProvider>
      </BootstrapProvider>,
    );

    const user = userEvent.setup();
    const practiceRadio = await screen.findByRole('radio', { name: '允许自由补题（不计入正式成绩）' });
    expect(inputByLabel('标题')).toHaveValue(title);

    // Teacher edits basic info AND toggles LegacyExamDeadline.
    setInputValue(inputByLabel('标题'), editedTitle);
    setInputValue(inputByLabel(PASS_LABEL), editedPass);
    await user.click(practiceRadio);

    // Trying to save basic info first shows the guard message without posting.
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('请先保存高级设置，再保存基本信息。')).toBeInTheDocument();
    expect(postedEdits).toHaveLength(0);

    // Teacher follows the prompt and saves LegacyExamDeadline.
    await user.click(screen.getByRole('button', { name: '保存截止与赛后设置' }));
    const nextEnd = localStamp(updatedEnd);
    await waitFor(() => {
      expect(inputByLabel('结束日期')).toHaveValue(nextEnd.date);
      expect(inputByLabel('结束时间')).toHaveValue(nextEnd.time);
    });

    // Unsaved basic edits MUST survive intact, stale guard clears, and sub-panels MUST NOT remount.
    expect(inputByLabel('标题')).toHaveValue(editedTitle);
    expect(inputByLabel(PASS_LABEL)).toHaveValue(editedPass);
    expect(screen.queryByText('请先保存高级设置，再保存基本信息。')).toBeNull();
    expect(screen.getByTestId('settings-dirty').textContent).toBe('settings');
    expect(setSettingsGets).toBe(1);
    expect(shareGets).toBe(1);

    // Now saving basic info succeeds and persists the preserved edits cleanly.
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(postedEdits).toHaveLength(1));
    expect(postedEdits[0]?.get('title')).toBe(editedTitle);
    expect(postedEdits[0]?.get('examPassScore')).toBe(editedPass);
    await waitFor(() => expect(screen.getByTestId('settings-dirty').textContent).toBe(''));
  });

  it('keeps unsaved basic edits when an in-flight LegacyExamDeadline reload resolves during a failing basic save', async () => {
    const title = '期末考试';
    const editedTitle = '竞态下未保存标题';
    const editedPass = '75';
    const raw = examDocument(title);
    const updatedEnd = new Date(END.getTime() + 60 * 60 * 1000);
    let currentEndIso = END.toISOString();
    let currentDuration = WINDOW_HOURS;
    let deadlineState: Record<string, unknown> = {
      late: { enabled: false },
      revision: 1,
      beginAt: BEGIN.toISOString(),
      endAt: currentEndIso,
    };
    let editGetCount = 0;
    const reloadEditDeferred = Promise.withResolvers<Response>();
    const savePostDeferred = Promise.withResolvers<Response>();

    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
      const url = requestUrl(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = await readRequestBody(init?.body);
      if (method === 'GET' && url.pathname.endsWith('/set-settings')) return jsonResponse(deadlineState);
      if (method === 'POST' && url.pathname.endsWith('/set-settings')) {
        currentEndIso = updatedEnd.toISOString();
        currentDuration = WINDOW_HOURS + 1;
        const parsedBody = JSON.parse(body) as { expectedRevision: number; late: Record<string, unknown> };
        deadlineState = {
          late: parsedBody.late,
          revision: parsedBody.expectedRevision + 1,
          beginAt: BEGIN.toISOString(),
          endAt: currentEndIso,
        };
        return jsonResponse(deadlineState);
      }
      if (method === 'GET' && url.pathname === EDIT_PATH) {
        editGetCount += 1;
        // 1st GET: initial mount; 2nd GET: LegacyExamDeadline onSaved -> reload() (held in flight);
        // 3rd GET: LegacySnapshotProvider.save() pre-POST snapshot fetch.
        if (editGetCount === 2) return reloadEditDeferred.promise;
        const snapshotTdoc = { ...(raw.tdoc as Record<string, unknown>), endAt: currentEndIso };
        return jsonResponse({ ...raw, duration: currentDuration, tdoc: snapshotTdoc });
      }
      if (method === 'POST' && url.pathname === EDIT_PATH) {
        return savePostDeferred.promise;
      }
      if (method === 'GET' && url.pathname === `/teach/exam/${CONTEST_ID}/share`) return jsonResponse(shareState());
      if (method === 'POST' && url.pathname === '/d/system/api/users') {
        return jsonResponse(userIds(body).map((id) => ({ _id: id, uname: 'teacher', displayName: '协作者' })));
      }
      throw new Error(`unexpected ${method} ${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const payload = workbench('exam', 'exam', title, true);
    render(
      <BootstrapProvider bootstrap={pageBootstrap()}>
        <WorkbenchDirtyProvider>
          <LegacySnapshotProvider type="exam" id={CONTEST_ID}>
            <DirtyProbe />
            <SettingsContestTab payload={payload} onNavigateTab={() => undefined} />
          </LegacySnapshotProvider>
        </WorkbenchDirtyProvider>
      </BootstrapProvider>,
    );

    const user = userEvent.setup();
    const practiceRadio = await screen.findByRole('radio', { name: '允许自由补题（不计入正式成绩）' });
    expect(inputByLabel('标题')).toHaveValue(title);

    // Edit basic fields AND toggle LegacyExamDeadline.
    setInputValue(inputByLabel('标题'), editedTitle);
    setInputValue(inputByLabel(PASS_LABEL), editedPass);
    await user.click(practiceRadio);

    // Save LegacyExamDeadline; its reload() GET #2 stays in flight while advancedDirty clears.
    await user.click(screen.getByRole('button', { name: '保存截止与赛后设置' }));
    await waitFor(() => expect(editGetCount).toBe(2));

    // Teacher clicks basic 保存 while reload() GET #2 is still in flight.
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(editGetCount).toBe(3));

    // Stale reload() GET #2 resolves FIRST with pre-save title/passScore and updated endAt.
    const reloadSnapshotTdoc = { ...(raw.tdoc as Record<string, unknown>), endAt: currentEndIso };
    reloadEditDeferred.resolve(jsonResponse({ ...raw, duration: currentDuration, tdoc: reloadSnapshotTdoc }));

    const nextEnd = localStamp(updatedEnd);
    await waitFor(() => {
      expect(inputByLabel('结束日期')).toHaveValue(nextEnd.date);
      expect(inputByLabel('结束时间')).toHaveValue(nextEnd.time);
    });

    // Basic POST fails.
    savePostDeferred.reject(new Error('network error'));

    expect(await screen.findByText(/保存失败/)).toBeInTheDocument();
    expect(inputByLabel('标题')).toHaveValue(editedTitle);
    expect(inputByLabel(PASS_LABEL)).toHaveValue(editedPass);
    expect(screen.getByTestId('settings-dirty').textContent).toBe('settings');
  });

  it('rejects clientLoginBlockAfterMinutes > 525600 without posting (#72)', async () => {
    const user = userEvent.setup();
    const raw = acmDocument('校赛');
    const calls = renderSettings('acm', 'acm', '校赛', raw, false);
    const bufferInput = await screen.findByLabelText('考后封锁与缓冲（分钟）');
    expect(bufferInput).toHaveAttribute('max', '525600');
    setInputValue(inputByLabel('考后封锁与缓冲（分钟）'), '525601');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/525600/);
    expectNoEditPost(calls);
  });
});
