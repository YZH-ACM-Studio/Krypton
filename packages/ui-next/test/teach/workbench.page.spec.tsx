import type { TeachTab, TeachType } from '@hydrooj/common';
import { createDraftConfig, parseSetSettings, setDrawRounds, teachTabsFor } from '@hydrooj/common';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { examServerClock } from '@/lib/exam-server-clock';
import {
  formatTeachWindow,
  parseTeachWorkbenchPayload,
  TEACH_STATUS_LABEL,
  TEACH_TYPE_LABEL,
  type TeachWorkbenchPayload,
} from '@/pages/teach/model';
import { buildPaperWord, paperExportPath, redrawPaperSample } from '@/pages/teach/paper-export-actions';
import { useWorkbenchDirty } from '@/pages/teach/settings-kit';
import { TeachWorkbenchPage } from '@/pages/teach/workbench';

// The settings, students, problems and export views use their real workbench state.
// OverviewTab marks itself dirty so a tab click can show the confirm.
vi.mock('@/pages/teach/tabs/overview', () => {
  function OverviewTab() {
    const { setTabDirty } = useWorkbenchDirty();
    useEffect(() => {
      setTabDirty('overview', true);
      return () => {
        setTabDirty('overview', false);
      };
    }, [setTabDirty]);
    return <div>页签-概况</div>;
  }
  return { OverviewTab };
});

vi.mock('@/pages/teach/tabs/settings-contest', () => ({
  SettingsContestTab: () => <div>设置-比赛</div>,
}));

vi.mock('@/pages/teach/tabs/settings-homework', () => ({
  SettingsHomeworkTab: () => <div>设置-作业</div>,
}));

vi.mock('@/pages/teach/tabs/settings-practice', () => ({
  SettingsPracticeTab: () => <div>设置-练习</div>,
}));

vi.mock('@/pages/teach/tabs/grades', () => ({
  GradesTab: () => <div>页签-成绩</div>,
}));

vi.mock('@/pages/teach/tabs/records', () => ({
  RecordsTab: () => <div>页签-提交</div>,
}));

const GENERATED_AT = '2024-06-15T04:00:00.000Z';
const BEGIN_AT = '2024-06-15T02:00:00.000Z';
const END_AT = '2024-06-15T06:00:00.000Z';
const CREATED_AT = '2024-06-01T00:00:00.000Z';
const PROBLEM_COUNT = 2;
const DISCARD_TITLE = '放弃未保存的修改？';
const DISCARD_MESSAGE = '切换页签会丢掉还没保存的修改。';
const EXAM_ID = '64b7c3a2e4b0f96d1a2c3d11';
const HOMEWORK_ID = '64b7c3a2e4b0f96d1a2c3d12';
const ACM_ID = '64b7c3a2e4b0f96d1a2c3d13';
const OI_ID = '64b7c3a2e4b0f96d1a2c3d14';
const PRACTICE_ID = '64b7c3a2e4b0f96d1a2c3d15';
const EXAM_TITLE = '期中整卷考试';
const OI_TITLE = 'CSP-J 模拟赛';
const PRACTICE_TITLE = '链表专项练习';

const TAB_LABEL: Record<TeachTab, string> = {
  overview: '概况',
  problems: '题目',
  students: '学生',
  settings: '设置',
  grades: '成绩',
  records: '提交',
  management: '管理',
  advanced: '高级',
};

const URLS: KryptonBootstrap['urls'] = {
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
  domainDashboard: '/domain/dashboard',
  domainPermission: '/domain/permission',
  manage: '/manage',
  status: '/status',
  problemDetail: '/p/:PID',
  contestDetail: '/contest/:TID',
  homeworkDetail: '/homework/:TID',
  trainingDetail: '/training/:TID',
  discussionDetail: '/discuss/:DID',
  discussionNode: '/discuss/node/:NID',
  userDetail: '/user/:UID',
  recordDetail: '/record/:RID',
};

interface PayloadSpec {
  type: TeachType;
  id: string;
  title: string;
  rule?: string;
  durationMinutes?: number | null;
  studentView: string;
  scoreboard: string | null;
}

function pageBootstrap(data: TeachWorkbenchPayload): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: GENERATED_AT,
    user: {
      id: 7,
      name: 'teacher',
      mail: '',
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
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: URLS,
    udict: {},
    page: { templateName: 'teach_workbench.html', data },
  };
}

function defaultRule(type: TeachType): string {
  if (type === 'practice') return 'problem_set';
  return type;
}

function workbenchPayload(spec: PayloadSpec): TeachWorkbenchPayload {
  const type = spec.type;
  const timed = type !== 'practice';
  const problems = [101, 102].map((docId) => ({
    docId,
    pid: `P${docId}`,
    title: `题目 ${docId}`,
    kind: 'programming',
    score: type === 'acm' || type === 'practice' ? null : 20,
    hidden: false,
    mine: true,
    difficulty: null,
  }));
  return parseTeachWorkbenchPayload({
    container: {
      type,
      id: spec.id,
      rule: spec.rule ?? defaultRule(type),
      title: spec.title,
      status: timed ? 'running' : 'open',
      beginAt: timed ? BEGIN_AT : null,
      endAt: timed ? END_AT : null,
      durationMinutes: spec.durationMinutes === undefined ? null : spec.durationMinutes,
      penaltySince: type === 'homework' ? END_AT : null,
      lockAt: null,
      audience: {
        mode: 'all',
        groupNames: [],
        schoolNames: [],
        boundStudentCount: null,
      },
      owner: { uid: 7, name: '陈老师' },
      maintainers: [],
      createdAt: CREATED_AT,
      schoolShared: null,
      copiedFrom: null,
      examPassScore: null,
      examAttemptLimit: null,
      participationMode: 'individual',
      vigilEnabled: false,
      entryMode: 'open',
      links: {
        studentView: spec.studentView,
        scoreboard: spec.scoreboard,
        manage: null,
        users: null,
        clarification: null,
        grading: null,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/files/${spec.id}`,
        redemption: null,
      },
    },
    paper: {
      problems,
      stages: type === 'practice'
        ? [{ id: 1, title: '阶段一', requireIds: [], pids: [101, 102] }]
        : null,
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
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: false,
    },
  });
}

function examPayload(durationMinutes: number | null = null): TeachWorkbenchPayload {
  return workbenchPayload({
    type: 'exam',
    id: EXAM_ID,
    title: EXAM_TITLE,
    durationMinutes,
    studentView: `/student/${EXAM_ID}`,
    scoreboard: `/board/${EXAM_ID}`,
  });
}

function setLocation(type: TeachType, id: string, tab?: string) {
  const search = tab ? `?tab=${tab}` : '';
  window.history.replaceState(null, '', `/teach/${type}/${id}${search}`);
}

function renderWorkbench(data: TeachWorkbenchPayload, tab?: string) {
  setLocation(data.container.type, data.container.id, tab);
  const user = userEvent.setup();
  const view = render(
    <BootstrapProvider bootstrap={pageBootstrap(data)}>
      <TeachWorkbenchPage />
    </BootstrapProvider>,
  );
  return { user, ...view };
}

function header(): HTMLElement {
  const node = document.querySelector('[data-slot="page-header"]');
  expect(node).toBeInstanceOf(HTMLElement);
  if (!(node instanceof HTMLElement)) throw new TypeError('page header missing');
  return node;
}

function tabNamed(label: string): HTMLElement {
  const found = screen.getAllByRole('tab').find((tab) => (tab.textContent ?? '').includes(label));
  expect(found, label).toBeInstanceOf(HTMLElement);
  if (!(found instanceof HTMLElement)) throw new TypeError(`missing tab ${label}`);
  return found;
}

function expectTabOrder(type: TeachType) {
  const expected = teachTabsFor(type).map((tab) => TAB_LABEL[tab]);
  const tabs = screen.getAllByRole('tab');
  expect(tabs).toHaveLength(expected.length);
  expected.forEach((label, index) => {
    expect(tabs[index]?.textContent ?? '').toContain(label);
  });
}

function serverWindow(type: TeachType, durationMinutes: number | null): string {
  return formatTeachWindow({
    type,
    beginAt: type === 'practice' ? null : BEGIN_AT,
    endAt: type === 'practice' ? null : END_AT,
    durationMinutes,
  }, new Date(examServerClock(GENERATED_AT).now()));
}

function cachedSampleId() {
  return new URL(paperExportPath('exam', EXAM_ID, false), window.location.href).searchParams.get('sampleId');
}

async function exportSampleWord() {
  const sampleId = 'c'.repeat(64);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({
    type: 'exam', title: EXAM_TITLE, answers: false, grouped: true, sampleId,
    sections: [{
      kind: 'programming', heading: '编程题', drawNote: null,
      items: [{ label: '7-1', pid: 101, title: '题目 101', score: null, kind: 'programming', statement: '相加。', options: null, answer: null }],
    }],
  }));
  await buildPaperWord('exam', EXAM_ID, false);
  expect(cachedSampleId()).toBe(sampleId);
}

async function decideTabChange(action: '放弃修改' | '取消') {
  const dialog = screen.getByRole('dialog', { name: DISCARD_TITLE });
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: action })); });
}

function delayNextRequest() {
  const send = vi.mocked(fetch).getMockImplementation();
  if (!send) throw new Error('missing workbench transport');
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
    await pending;
    return send(input, init);
  });
  return () => act(async () => finish());
}

function unifiedFixture(purpose: 'homework' | 'exam' | 'contest', unscheduled = false) {
  const data = examPayload();
  data.container.type = purpose === 'homework' ? 'homework' : 'exam';
  data.container.rule = purpose === 'contest' ? 'contest' : purpose;
  data.container.setPublication = unscheduled ? 'draft' : 'published';
  if (unscheduled) {
    data.container.beginAt = null;
    data.container.endAt = null;
  }
  data.container.setPurpose = purpose;
  data.container.setCodePolicy = 'highest';
  data.paper.revision = 3;
  data.paper.target = null;
  data.container.setSummary = '配置摘要';
  const basic = { title: EXAM_TITLE, content: '说明', beginAt: unscheduled ? null : '2024-06-15T02:00:15.125Z', endAt: unscheduled ? null : '2024-06-15T06:00:30.500Z', maintainer: [], hidden: false };
  const settings = createDraftConfig(purpose).settings;
  const reload = vi.fn(() => {
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
  });
  const originalLocation = window.location;
  vi.stubGlobal('location', new Proxy({}, {
    get(_target, key) { return key === 'reload' ? reload : Reflect.get(originalLocation, key, originalLocation); },
  }));
  const writes: Record<string, unknown>[] = [];
  const clearAssign = vi.fn();
  const audienceWrites: URLSearchParams[] = [];
  const visibilityReads: boolean[] = [];
  let saved: Record<string, unknown> = {
    basic,
    settings,
    revision: 3,
    lockAt: null,
    groups: [{ _id: 'a', name: '甲班', schoolName: null, state: 'active', kind: 'own', attachable: true }],
    schools: [],
    audience: {
      participantScopeMode: 'none',
      participantGroupIds: [],
      participantSchoolIds: [],
      _code: '',
      participationMode: 'individual',
      participationRevision: 1,
      activeTeamCount: 0,
      teamModeClearConfirmation: '',
    },
    legacyAssign: [],
  };
  let fail = false;
  let failRead = false;
  let freshPaper: TeachWorkbenchPayload['paper'] | undefined;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    let body: unknown = {};
    let status = 200;
    if (path.endsWith('/clear-legacy-assign') && init?.method === 'POST') {
      clearAssign();
      const clearedCount = Array.isArray(saved.legacyAssign) ? saved.legacyAssign.length : 0;
      saved = { ...saved, legacyAssign: [] };
      body = { legacyAssign: [], clearedCount };
    } else if (path.endsWith('/set-settings')) {
      if (init?.method === 'POST') {
        const posted: unknown = JSON.parse(String(init.body));
        if (!posted || typeof posted !== 'object' || !('expectedRevision' in posted) || typeof posted.expectedRevision !== 'number') throw new Error('bad settings request');
        writes.push({ ...posted });
        if (fail) throw new Error('保存失败');
        if (posted.expectedRevision !== saved.revision) throw new Error('版本冲突。');
        const nextAudience = 'audience' in posted && posted.audience && typeof posted.audience === 'object'
          ? { ...(saved.audience as Record<string, unknown>), ...(posted.audience as Record<string, unknown>) }
          : saved.audience;
        saved = {
          ...saved,
          ...posted,
          audience: nextAudience,
          revision: posted.expectedRevision + 1,
        };
        const next = parseSetSettings(saved.settings);
        const paper = freshPaper ?? data.paper;
        freshPaper = next.codePolicy === 'acm'
          ? {
              problems: paper.problems.map((problem) => ({ ...problem, score: null })),
              stages: null, examPaperQuotas: null,
              ...(purpose !== 'contest' ? { hintRevision: posted.expectedRevision + 1 } : {}),
            }
          : {
              ...paper, revision: posted.expectedRevision + 1, drawRounds: setDrawRounds(next),
              drawPools: next.draw.pools, examPaperQuotas: next.draw.quotas,
            };
      }
      body = saved;
    } else if (path === `/teach/${data.container.type}/${EXAM_ID}`) {
      if (failRead) throw new Error('无法读取最新题单。');
      body = {
        ...data,
        container: { ...data.container, setCodePolicy: parseSetSettings(saved.settings).codePolicy },
        paper: freshPaper ?? data.paper,
        legacyAssign: saved.legacyAssign,
      };
    } else if (path === `/contest/${EXAM_ID}/edit` && purpose !== 'homework') {
      if (init?.method === 'POST') {
        audienceWrites.push(new URLSearchParams(String(init.body)));
      } else {
        const latest = saved.basic as typeof basic;
        visibilityReads.push(latest.hidden);
        const audience = audienceWrites.at(-1);
        body = {
          page_name: 'contest_edit', inviteCode: '', duration: 4, beginAt: BEGIN_AT, participationRevision: 1,
          teamModeClearConfirmation: '', scopeSchools: [], scopeGroups: [{ _id: 'a', name: '甲班' }],
          canAutoHideProblems: false, activeTeamCount: 0, recordCount: 0, canManageTeamBatches: false,
          canUpdatePlannedTeamBatch: false, teamBatches: [],
          tdoc: {
            _id: EXAM_ID, ...latest, rule: purpose, setConfig: { ...createDraftConfig(purpose), settings: saved.settings }, pids: [],
            participationMode: audience?.get('participationMode') ?? data.container.participationMode,
            participantScopeMode: audience?.get('participantScopeMode') ?? 'none',
            participantGroupIds: audience?.get('participantGroupIds')?.split(',').filter(Boolean) ?? [],
          },
        };
      }
    } else if (path === `/contest/${EXAM_ID}/teams`) {
      body = {
        tdoc: { docId: EXAM_ID, rule: purpose, ...basic, participationMode: 'team' }, workspaceUrl: path,
        teams: [], users: {}, capabilities: { canManage: true, canCreate: true }, teamPage: 1, teamPageCount: 1,
      };
    } else if (path.endsWith('/share')) {
      body = { shared: null, canShare: false, ownHiddenUnshared: [], othersHiddenUnshared: [] };
    } else status = 404;
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { data, basic, settings, writes, clearAssign, reload, visibilityReads, audienceWrites, failSave: (value: boolean) => { fail = value; },
    failRead: (value: boolean) => { failRead = value; },
    setLegacyAssign: (groups: string[]) => { data.legacyAssign = groups; saved.legacyAssign = groups; },
    setFreshPaper: (paper: TeachWorkbenchPayload['paper']) => { freshPaper = paper; } };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  }))));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  redrawPaperSample('exam', EXAM_ID);
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('teach workbench page', () => {
  it('selects the grades tab from the query', async () => {
    const data = examPayload();
    renderWorkbench(data, 'grades');

    expect(document.querySelector('[data-slot="page"]')).toHaveAttribute('data-width', 'wide');
    expect(screen.getByRole('heading', { level: 1, name: EXAM_TITLE })).toBeInTheDocument();
    const crumb = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(within(crumb).getByRole('link', { name: '题目集' })).toHaveAttribute('href', '/teach');
    expect(within(crumb).getByText(EXAM_TITLE)).toBeInTheDocument();
    expect(tabNamed('成绩')).toHaveAttribute('aria-selected', 'true');
    expect(tabNamed('概况')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByText('页签-成绩')).toBeInTheDocument();
  });

  it('returns a practice records query to the overview tab', async () => {
    const data = workbenchPayload({
      type: 'practice',
      id: PRACTICE_ID,
      title: PRACTICE_TITLE,
      studentView: `/student/${PRACTICE_ID}`,
      scoreboard: null,
    });
    renderWorkbench(data, 'records');

    expect(tabNamed('概况')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('页签-概况')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: '提交' })).toBeNull();
  });

  it('omits the records tab on a practice set and counts problems', async () => {
    const data = workbenchPayload({
      type: 'practice',
      id: PRACTICE_ID,
      title: PRACTICE_TITLE,
      studentView: `/student/${PRACTICE_ID}`,
      scoreboard: null,
    });
    renderWorkbench(data);

    expectTabOrder('practice');
    expect(screen.queryByRole('tab', { name: '提交' })).toBeNull();
    expect(tabNamed('题目').textContent ?? '').toContain(String(PROBLEM_COUNT));
    expect(header().textContent ?? '').toContain(TEACH_TYPE_LABEL.practice);
    expect(header().textContent ?? '').toContain(serverWindow('practice', null));
  });

  it('asks before leaving a dirty tab and stays when the teacher cancels', async () => {
    const data = examPayload();
    const { user } = renderWorkbench(data);

    expect(tabNamed('概况')).toHaveAttribute('aria-selected', 'true');
    await user.click(tabNamed('题目'));
    const dialog = await screen.findByRole('dialog', { name: DISCARD_TITLE });
    expect(within(dialog).getByText(DISCARD_MESSAGE)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '放弃修改' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '取消' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: DISCARD_TITLE })).toBeNull();
    });
    expect(tabNamed('概况')).toHaveAttribute('aria-selected', 'true');
    expect(tabNamed('题目')).toHaveAttribute('aria-selected', 'false');
    expect(window.location.search).toBe('');
    expect(screen.getByText('页签-概况')).toBeInTheDocument();
  });

  it('writes the tab query after the teacher discards unsaved edits', async () => {
    const data = examPayload();
    const { user } = renderWorkbench(data);

    await user.click(tabNamed('成绩'));
    const dialog = await screen.findByRole('dialog', { name: DISCARD_TITLE });
    await user.click(within(dialog).getByRole('button', { name: '放弃修改' }));

    await waitFor(() => {
      expect(tabNamed('成绩')).toHaveAttribute('aria-selected', 'true');
    });
    expect(window.location.pathname).toBe(`/teach/exam/${EXAM_ID}`);
    expect(window.location.search).toBe('?tab=grades');
    expect(screen.getByText('页签-成绩')).toBeInTheDocument();

    await user.click(tabNamed('概况'));
    await waitFor(() => {
      expect(tabNamed('概况')).toHaveAttribute('aria-selected', 'true');
    });
    expect(window.location.search).toBe('');
    expect(screen.queryByRole('dialog', { name: DISCARD_TITLE })).toBeNull();
  });

  it('opens the student view from the payload link in a new tab', async () => {
    const data = examPayload();
    renderWorkbench(data);

    const student = screen.getByRole('link', { name: '学生视角' });
    expect(student).toHaveAttribute('href', data.container.links.studentView);
    expect(student).toHaveAttribute('target', '_blank');
  });

  it('keeps students tab hidden when a non-editor payload without roster permission omits canManageExamAnswers (X03)', async () => {
    const data = examPayload();
    data.capabilities = {
      ...data.capabilities,
      role: 'collaborator',
      preset: 'ta',
      canEditContent: false,
      canViewRoster: false,
      canOperateRuntime: true,
      canManageCollaborators: false,
      canGenerateCopyShareCode: false,
    };
    renderWorkbench(data, 'students');

    expect(screen.queryByRole('tab', { name: /学生/ })).toBeNull();
    expect(tabNamed('概况')).toHaveAttribute('aria-selected', 'true');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('opens 考生名单 directly from ?tab=students&section=roster without fetching /set-settings or posting writes', async () => {
    const data = examPayload();
    data.container.setPublication = 'published';
    data.container.setPurpose = 'exam';
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
      if (url.startsWith(`/teach/exam/${EXAM_ID}/exam-roster`)) {
        return Response.json({
          rosterSource: 'groups',
          seatPlanMeta: null,
          warning: null,
          warningMessage: null,
          serverNow: '2026-10-16T07:00:00.000Z',
          contestEndAt: '2026-10-16T11:00:00.000Z',
          totalCount: 1,
          enteredCount: 0,
          pausedCount: 0,
          filteredCount: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [],
          canManageExamAnswers: true,
          canEditContent: true,
          items: [
            {
              uid: 501,
              uname: 'stu_501',
              studentId: '2026501',
              realName: '组内考生',
              groupIds: [],
              inExpectedRoster: true,
              seat: null,
              entered: false,
              firstEnteredAt: null,
              entryStage: 'not_entered',
              stage: 'not_entered',
              paused: false,
              pausedAt: null,
              controlVersion: 0,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: null,
              roundState: null,
              closeReason: null,
              startedAt: null,
              baseDeadlineAt: null,
              effectiveDeadlineAt: null,
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderWorkbench(data, 'students&section=roster');

    expect(await screen.findByText('组内考生')).toBeVisible();
    expect(screen.getByRole('tab', { name: '考生名单' })).toHaveAttribute('aria-selected', 'true');
    const fetchedUrls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(fetchedUrls.some((url) => url.includes('/exam-roster'))).toBe(true);
    expect(fetchedUrls.some((url) => url.includes('/set-settings'))).toBe(false);
  });

  it('copies into a new set and shows the scoreboard only when one exists', async () => {
    const exam = examPayload();
    const { user } = renderWorkbench(exam);
    await user.click(screen.getByRole('button', { name: '更多' }));
    expect(await screen.findByRole('menuitem', { name: '复制为新题目集' })).toHaveAttribute('href', `/teach/new?copy=exam:${EXAM_ID}`);
    expect(screen.getByRole('menuitem', { name: '查看排行榜' })).toHaveAttribute('href', exam.container.links.scoreboard);

    cleanup();
    const practice = workbenchPayload({
      type: 'practice',
      id: PRACTICE_ID,
      title: PRACTICE_TITLE,
      studentView: `/student/${PRACTICE_ID}`,
      scoreboard: null,
    });
    const again = renderWorkbench(practice);
    await again.user.click(screen.getByRole('button', { name: '更多' }));
    expect(await screen.findByRole('menuitem', { name: '复制为新题目集' })).toHaveAttribute('href', `/teach/new?copy=practice:${PRACTICE_ID}`);
    expect(screen.queryByRole('menuitem', { name: '查看排行榜' })).toBeNull();
  });

  it('shows the type badge, status, and server time window', async () => {
    const windowLabel = serverWindow('exam', 90);
    renderWorkbench(examPayload(90));

    expect(header().textContent ?? '').toContain(TEACH_TYPE_LABEL.exam);
    expect(header().textContent ?? '').toContain(TEACH_STATUS_LABEL.running);
    expect(header().textContent ?? '').toContain(windowLabel);
    expect(screen.getByText(windowLabel).className).toContain('tabular');

    cleanup();
    const oi = workbenchPayload({
      type: 'oi',
      id: OI_ID,
      title: OI_TITLE,
      rule: 'ioi',
      studentView: `/student/${OI_ID}`,
      scoreboard: `/board/${OI_ID}`,
    });
    renderWorkbench(oi);
    expect(header().textContent ?? '').toContain(TEACH_TYPE_LABEL.oi);
  });

  it.each(['homework', 'exam', 'contest'] as const)('automatically saves %s settings and updates the workbench title', async (purpose) => {
    const fixture = unifiedFixture(purpose);
    const { user } = renderWorkbench(fixture.data, 'settings');
    const title = await screen.findByRole('textbox', { name: '题目集名称' });
    fireEvent.change(title, { target: { value: '统一设置标题' } });
    await user.click(screen.getByRole('switch', { name: '不在学生列表中显示' }));
    await user.click(screen.getByRole('tab', { name: '作答与时间' }));
    await user.click(screen.getByRole('switch', { name: '允许提前交卷' }));
    await waitFor(() => expect(fixture.writes).toHaveLength(1), { timeout: 2500 });
    await screen.findByText('所有更改已保存');
    expect(fixture.reload).not.toHaveBeenCalled();
    expect(header()).toHaveTextContent('统一设置标题');
    expect(fixture.writes[0]).toMatchObject({ basic: { ...fixture.basic, title: '统一设置标题', hidden: true }, expectedRevision: 3,
      settings: { earlyHandIn: !fixture.settings.earlyHandIn } });
  });

  it('opens team management as soon as the saved team mode is read back', async () => {
    const fixture = unifiedFixture('contest');
    fixture.settings.codePolicy = 'acm';
    fixture.data.container.setCodePolicy = 'acm';
    const { user } = renderWorkbench(fixture.data, 'students');
    await user.click(await screen.findByRole('switch', { name: '组队参赛' }));
    const dialog = await screen.findByRole('dialog', { name: '改成组队参赛？' });
    await user.click(within(dialog).getByRole('button', { name: '改成组队参赛' }));
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fixture.writes).toHaveLength(1));
    expect(fixture.writes[0]).toMatchObject({ expectedRevision: 3, audience: { participationMode: 'team' } });
    await user.click(tabNamed('管理'));
    await user.click(await screen.findByRole('tab', { name: '队伍' }));
    expect(await screen.findByText('本场还没有有效队伍')).toBeVisible();
    expect(fixture.reload).not.toHaveBeenCalled();
  });

  it('keeps the original paper points if the teacher cancels switching to ACM', async () => {
    const fixture = unifiedFixture('contest', true);
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '成绩与反馈' }));
    const trigger = screen.getByRole('combobox', { name: '代码题计分' });
    await user.click(trigger);
    await user.click(await screen.findByRole('option', { name: 'ACM' }));
    const dialog = await screen.findByRole('dialog', { name: '切换到 ACM 计分？' });
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(trigger).toHaveTextContent('最高分');
    expect(fixture.writes).toHaveLength(0);
  });

  it('discards the pending ACM point removal before a slow problems read', async () => {
    const fixture = unifiedFixture('contest', true);
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '成绩与反馈' }));
    await user.click(screen.getByRole('combobox', { name: '代码题计分' }));
    await user.click(await screen.findByRole('option', { name: 'ACM' }));
    const dialog = await screen.findByRole('dialog', { name: '切换到 ACM 计分？' });
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '切换到 ACM' })); });
    expect(screen.getByText('等待自动保存…')).toBeVisible();
    const finishRead = delayNextRequest();
    fireEvent.click(tabNamed('题目'));
    await decideTabChange('放弃修改');
    expect(fetch).toHaveBeenLastCalledWith(`/teach/exam/${EXAM_ID}`, expect.anything());
    await act(() => vi.advanceTimersByTimeAsync(1350));
    expect(fixture.writes).toEqual([]);
    await finishRead();
    expect(tabNamed('题目')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByText('20 分')).toHaveLength(2);
  });

  it('restores saved settings after discarding edits even if the problems read fails', async () => {
    const fixture = unifiedFixture('exam');
    fixture.failRead(true);
    renderWorkbench(fixture.data, 'settings');
    const title = await screen.findByRole('textbox', { name: '题目集名称' });
    vi.useFakeTimers();
    fireEvent.change(title, { target: { value: '已放弃的标题' } });
    fireEvent.click(tabNamed('题目'));
    await decideTabChange('放弃修改');
    await act(() => vi.advanceTimersByTimeAsync(1200));
    expect(fixture.writes).toEqual([]);
    expect(screen.getByText(/无法读取最新题单/)).toBeVisible();
    expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
    const restored = screen.getByRole('textbox', { name: '题目集名称' });
    expect(restored).toHaveValue(EXAM_TITLE);
    fireEvent.change(restored, { target: { value: '重新输入的标题' } });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(fixture.writes).toMatchObject([{ expectedRevision: 3, basic: { title: '重新输入的标题' } }]);
  });

  it('pauses pending settings until the teacher cancels the discard dialog', async () => {
    const fixture = unifiedFixture('exam');
    renderWorkbench(fixture.data, 'settings');
    const title = await screen.findByRole('textbox', { name: '题目集名称' });
    vi.useFakeTimers();
    fireEvent.change(title, { target: { value: '继续保存的标题' } });
    act(() => {
      vi.advanceTimersByTime(799);
      fireEvent.click(tabNamed('题目'));
      vi.advanceTimersByTime(1);
    });
    await act(() => vi.advanceTimersByTimeAsync(1200));
    expect(fixture.writes).toEqual([]);
    await decideTabChange('取消');
    expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(fixture.writes).toMatchObject([{ expectedRevision: 3, basic: { title: '继续保存的标题' } }]);
  });

  it('does not offer to discard a settings save already in flight', async () => {
    const fixture = unifiedFixture('exam');
    renderWorkbench(fixture.data, 'settings');
    const title = await screen.findByRole('textbox', { name: '题目集名称' });
    const finishSave = delayNextRequest();
    vi.useFakeTimers();
    fireEvent.change(title, { target: { value: '正在保存的标题' } });
    // The write can start before React paints the saving indicator.
    act(() => {
      vi.advanceTimersByTime(1000);
      fireEvent.click(tabNamed('题目'));
    });
    expect(screen.queryByRole('dialog', { name: DISCARD_TITLE })).toBeNull();
    expect(screen.getByText('正在保存…')).toBeVisible();
    expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
    await finishSave();
    expect(fixture.writes).toMatchObject([{ expectedRevision: 3, basic: { title: '正在保存的标题' } }]);
    await act(async () => { fireEvent.click(tabNamed('题目')); });
    expect(tabNamed('题目')).toHaveAttribute('aria-selected', 'true');
  });

  it('discards pending advanced settings without posting the legacy form during a slow problems read', async () => {
    const fixture = unifiedFixture('contest');
    renderWorkbench(fixture.data, 'advanced');
    const enabled = await screen.findByRole('switch', { name: /启用 Vigil 反作弊/ });
    vi.useFakeTimers();
    fireEvent.click(enabled);
    fireEvent.click(tabNamed('题目'));
    await act(() => vi.advanceTimersByTimeAsync(1200));
    expect(fixture.audienceWrites).toEqual([]);
    const finishRead = delayNextRequest();
    await decideTabChange('放弃修改');
    await act(() => vi.advanceTimersByTimeAsync(1200));
    expect(fixture.audienceWrites).toEqual([]);
    await finishRead();
    expect(tabNamed('题目')).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps new edits made while refreshing the legacy form for the advanced tab', async () => {
    const fixture = unifiedFixture('contest');
    renderWorkbench(fixture.data, 'settings');
    const title = await screen.findByRole('textbox', { name: '题目集名称' });
    vi.useFakeTimers();
    fireEvent.change(title, { target: { value: '第一次标题' } });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    const finishRead = delayNextRequest();
    fireEvent.click(tabNamed('高级'));
    expect(fetch).toHaveBeenLastCalledWith(`/contest/${EXAM_ID}/edit`, expect.anything());
    fireEvent.change(title, { target: { value: '第二次标题' } });
    await finishRead();
    expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
    expect(title).toHaveValue('第二次标题');
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(fixture.writes).toMatchObject([
      { expectedRevision: 3, basic: { title: '第一次标题' } },
      { expectedRevision: 4, basic: { title: '第二次标题' } },
    ]);
  });

  it('confirms clearing the same revision of a paper populated since opening the workbench', async () => {
    const fixture = unifiedFixture('contest', true);
    fixture.setFreshPaper({ ...fixture.data.paper, target: 40 });
    fixture.data.paper = { ...fixture.data.paper, problems: [], revision: 2 };
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '成绩与反馈' }));
    await user.click(screen.getByRole('combobox', { name: '代码题计分' }));
    await user.click(await screen.findByRole('option', { name: 'ACM' }));
    const dialog = await screen.findByRole('dialog', { name: '切换到 ACM 计分？' });
    expect(dialog).toHaveTextContent('2 道');
    expect(dialog).toHaveTextContent('40 分');
    await user.click(within(dialog).getByRole('button', { name: '切换到 ACM' }));
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    expect(fixture.writes[0]).toMatchObject({ settings: { codePolicy: 'acm' }, expectedRevision: 3, confirmClearPointsRevision: 3 });
  });

  it('keeps the paper revision separate from clearing a legacy assignment before switching to ACM', async () => {
    const fixture = unifiedFixture('contest', true);
    fixture.setLegacyAssign(['旧班级']);
    fixture.setFreshPaper({ ...fixture.data.paper, target: 40 });
    fixture.data.paper = { ...fixture.data.paper, problems: fixture.data.paper.problems.slice(0, 1), target: 20, revision: 2 };
    const { user } = renderWorkbench(fixture.data, 'students');
    await user.click(await screen.findByRole('button', { name: '一键清空旧分配' }));
    await user.click(within(await screen.findByRole('dialog', { name: '清空历史旧分配？' })).getByRole('button', { name: '确认清空' }));
    await waitFor(() => expect(screen.queryByText(/检测到历史旧分配/)).toBeNull());
    expect(fixture.clearAssign).toHaveBeenCalledTimes(1);
    expect(fixture.writes).toHaveLength(0);
    await user.click(tabNamed('设置'));
    await user.click(await screen.findByRole('tab', { name: '成绩与反馈' }));
    await user.click(screen.getByRole('combobox', { name: '代码题计分' }));
    await user.click(await screen.findByRole('option', { name: 'ACM' }));
    const dialog = await screen.findByRole('dialog', { name: '切换到 ACM 计分？' });
    expect(dialog).toHaveTextContent('2 道题的卷面配分和目标总分 40 分');
    await user.click(within(dialog).getByRole('button', { name: '切换到 ACM' }));
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    expect(fixture.writes).toEqual([expect.objectContaining({ expectedRevision: 3, confirmClearPointsRevision: 3 })]);
  });

  it('keeps unsaved student visibility edits when only the legacy assignment is cleared', async () => {
    const fixture = unifiedFixture('exam', true);
    fixture.setLegacyAssign(['旧班级']);
    const { user } = renderWorkbench(fixture.data, 'students');
    const difficulty = await screen.findByRole<HTMLInputElement>('switch', { name: '显示题目难度' });
    const wasVisible = difficulty.checked;
    await user.click(difficulty);
    await user.click(screen.getByRole('button', { name: '一键清空旧分配' }));
    await user.click(within(await screen.findByRole('dialog', { name: '清空历史旧分配？' })).getByRole('button', { name: '确认清空' }));
    await waitFor(() => expect(screen.queryByText(/检测到历史旧分配/)).toBeNull());
    expect(fixture.writes).toHaveLength(0);
    expect(difficulty.checked).toBe(!wasVisible);
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fixture.writes[0]).toMatchObject({
      expectedRevision: 3, settings: { experience: { showDifficulty: !wasVisible } },
    }));
  });

  it('removes legacy ACM quotas from exports and the problems tab as soon as repair is confirmed', async () => {
    const fixture = unifiedFixture('contest', true);
    const quotas = { programming: 1 };
    fixture.settings.codePolicy = 'acm';
    fixture.settings.draw = { enabled: true, quotas, redrawEachRound: true, allowRepeatAcrossRounds: false };
    fixture.data.container.setCodePolicy = 'acm';
    fixture.data.paper = {
      problems: fixture.data.paper.problems.map((problem) => ({ ...problem, score: null })),
      stages: null, examPaperQuotas: quotas,
    };
    const { user } = renderWorkbench(fixture.data, 'settings');
    const repair = await screen.findByRole('button', { name: '关闭随机抽题' });
    await exportSampleWord();
    await user.click(repair);
    const dialog = await screen.findByRole('dialog', { name: '关闭草稿中的随机抽题？' });
    await user.click(within(dialog).getByRole('button', { name: '关闭随机抽题' }));
    await screen.findByText('所有更改已保存');
    expect(fixture.writes).toEqual([expect.objectContaining({ expectedRevision: 3, settings: expect.objectContaining({
      codePolicy: 'acm', draw: expect.objectContaining({ enabled: false }),
    }) })]);
    expect(cachedSampleId()).toBeNull();
    await user.click(screen.getByRole('button', { name: '导出' }));
    const options = within(await screen.findByRole('dialog', { name: '导出题目集资料' }));
    const blank = options.getByRole('checkbox', { name: /空白卷/ });
    await user.click(blank);
    expect(blank).toBeChecked();
    expect(options.queryByRole('tab', { name: '正式规则样卷' })).toBeNull();
    await user.keyboard('{Escape}');
    await user.click(tabNamed('题目'));
    expect(await screen.findByText('P101')).toBeVisible();
    expect(screen.getByText('P102')).toBeVisible();
    expect(screen.queryByText(/每人抽/)).toBeNull();
  });

  it('refuses ACM while a fixed paper has a withdrawn question', async () => {
    const fixture = unifiedFixture('contest', true);
    fixture.data.paper.problems[0]!.excluded = true;
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '成绩与反馈' }));
    expect(screen.getByText(/已剔除的题目/)).toBeVisible();
    await user.click(screen.getByRole('combobox', { name: '代码题计分' }));
    expect(await screen.findByRole('option', { name: 'ACM' })).toHaveAttribute('aria-disabled', 'true');
    expect(fixture.writes).toHaveLength(0);
  });

  it('reads the paper at the settings revision before combining a new retake rule with another teacher’s pool', async () => {
    const fixture = unifiedFixture('exam', true);
    const pool = { id: 'p1', kind: 'programming' as const, name: '数组', count: 1, pids: [101, 102] };
    fixture.data.paper = { ...fixture.data.paper, drawPools: [pool], drawRounds: 1, revision: 2 };
    const updatedPool = { ...pool, pids: [101, 102, 103] };
    const problems = [...fixture.data.paper.problems, { ...fixture.data.paper.problems[0]!, docId: 103, pid: 'P103' }];
    fixture.setFreshPaper({ ...fixture.data.paper, revision: 3, problems, drawPools: [updatedPool] });
    fixture.settings.draw = { enabled: true, pools: [updatedPool], quotas: null, redrawEachRound: true, allowRepeatAcrossRounds: false };
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '高级规则' }));
    fireEvent.change(screen.getByLabelText('允许重新作答次数'), { target: { value: '2' } });
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    await user.click(screen.getByRole('button', { name: '前往题目' }));
    expect(await screen.findByText('P103')).toBeVisible();
    expect(screen.queryByText(/还缺/)).toBeNull();
    expect(fixture.reload).not.toHaveBeenCalled();
  });

  it('rechecks pool capacity on the problems tab after another teacher adds questions following a retake save', async () => {
    const fixture = unifiedFixture('exam', true);
    const pool = { id: 'p1', kind: 'programming' as const, name: '数组', count: 1, pids: [101, 102] };
    fixture.data.paper = { ...fixture.data.paper, drawPools: [pool], drawRounds: 1 };
    fixture.settings.draw = { enabled: true, pools: [pool], quotas: null, redrawEachRound: true, allowRepeatAcrossRounds: false };
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '高级规则' }));
    fireEvent.change(screen.getByLabelText('允许重新作答次数'), { target: { value: '2' } });
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    expect(fixture.writes[0]).toMatchObject({ expectedRevision: 3, settings: { retake: { extra: 2 } } });
    fixture.setFreshPaper({
      ...fixture.data.paper, revision: 5, drawRounds: 3,
      problems: [...fixture.data.paper.problems, { ...fixture.data.paper.problems[0]!, docId: 103, pid: 'P103', title: '题目 103' }],
      drawPools: [{ ...pool, pids: [101, 102, 103] }],
    });
    await user.click(screen.getByRole('button', { name: '前往题目' }));
    expect(await screen.findByText('候选 3 道，每人抽 1 道')).toBeVisible();
    expect(screen.getByText('P103')).toBeVisible();
    expect(screen.queryByText(/还缺/)).toBeNull();
    expect(fixture.writes).toHaveLength(1);
  });

  it('keeps the current tab on a failed paper read and retries without replaying settings', async () => {
    const fixture = unifiedFixture('exam', true);
    const { user } = renderWorkbench(fixture.data, 'settings');
    await screen.findByText('所有更改已保存');
    fixture.failRead(true);
    await user.click(tabNamed('题目'));
    expect(await screen.findByText(/无法读取最新题单/)).toBeVisible();
    expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
    fixture.failRead(false);
    await user.click(tabNamed('题目'));
    expect(await screen.findByText('P101')).toBeVisible();
    expect(screen.queryByText(/无法读取最新题单/)).toBeNull();
    expect(fixture.writes).toHaveLength(0);
  });

  it('rereads the legacy paper order and scores and forgets the old sample when the paper becomes fixed', async () => {
    const data = examPayload();
    data.capabilities.canEditContent = false;
    data.paper.examPaperQuotas = { programming: 1 };
    const { user } = renderWorkbench(data, 'grades');
    await exportSampleWord();
    const fresh = examPayload();
    fresh.paper.problems.reverse();
    fresh.paper.problems[0]!.score = 35;
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(fresh));
    await user.click(tabNamed('题目'));
    expect(await screen.findByText('P102')).toBeVisible();
    expect(screen.getAllByText(/^P10[12]$/).map((node) => node.textContent)).toEqual(['P102', 'P101']);
    expect(screen.getByText('35 分')).toBeVisible();
    expect(cachedSampleId()).toBeNull();
  });

  it('keeps the sample for the same random paper when revisiting the problems tab', async () => {
    const fixture = unifiedFixture('exam');
    fixture.data.paper.drawPools = [{ id: 'pool-1', kind: 'programming', name: '排序', count: 1, pids: [101, 102] }];
    const { user } = renderWorkbench(fixture.data, 'grades');
    await exportSampleWord();
    await user.click(tabNamed('题目'));
    expect(await screen.findByText('候选 2 道，每人抽 1 道')).toBeVisible();
    expect(cachedSampleId()).toBe('c'.repeat(64));
  });

  it('stays on settings if the teacher edits while the problems tab is loading', async () => {
    const fixture = unifiedFixture('exam', true);
    const { user } = renderWorkbench(fixture.data, 'settings');
    const title = await screen.findByRole('textbox', { name: '题目集名称' });
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    await user.click(tabNamed('题目'));
    fireEvent.change(title, { target: { value: '读取期间的修改' } });
    await act(async () => finish(new Response(JSON.stringify(fixture.data), { headers: { 'Content-Type': 'application/json' } })));
    expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/读取题单期间本页有改动/)).toBeVisible();
    expect(screen.getByRole('textbox', { name: '题目集名称' })).toHaveValue('读取期间的修改');
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    expect(fixture.writes[0]).toMatchObject({ expectedRevision: 3, basic: { title: '读取期间的修改' } });
  });

  it('requires a new read when the paper changes again while settings are loading', async () => {
    const fixture = unifiedFixture('contest', true);
    fixture.data.paper.revision = 2;
    fixture.setFreshPaper({ ...fixture.data.paper, revision: 4 });
    renderWorkbench(fixture.data, 'settings');
    expect(await screen.findByText(/题单.*再次变化/)).toBeVisible();
    expect(screen.queryByRole('tab', { name: '成绩与反馈' })).toBeNull();
    expect(fixture.writes).toHaveLength(0);
  });

  it('updates pool shortages in both directions after saving retake rules without reloading', async () => {
    const fixture = unifiedFixture('exam', true);
    const pool = { id: 'p1', kind: 'programming' as const, name: '数组', count: 1, pids: [101, 102] };
    fixture.data.paper.drawPools = [pool];
    fixture.data.paper.drawRounds = 1;
    fixture.settings.draw = { enabled: true, pools: [pool], quotas: null, redrawEachRound: true, allowRepeatAcrossRounds: false };
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '高级规则' }));
    fireEvent.change(screen.getByLabelText('允许重新作答次数'), { target: { value: '2' } });
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    await user.click(screen.getByRole('button', { name: '前往题目' }));
    expect(await screen.findByText(/「数组」还缺 1 道/)).toBeVisible();
    await user.click(tabNamed('设置'));
    await user.click(await screen.findByRole('tab', { name: '高级规则' }));
    await user.click(screen.getByRole('switch', { name: '每轮重新抽题' }));
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    await user.click(screen.getByRole('button', { name: '前往题目' }));
    expect(await screen.findByText('候选 2 道，每人抽 1 道')).toBeVisible();
    expect(screen.queryByText(/还缺/)).toBeNull();
    expect(fixture.reload).not.toHaveBeenCalled();
  });

  it('refreshes the form when moving directly from saved visibility to student groups', async () => {
    const fixture = unifiedFixture('exam');
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('switch', { name: '不在学生列表中显示' }));
    await screen.findByText('所有更改已保存', {}, { timeout: 2500 });
    await user.click(tabNamed('学生与权限'));
    await user.click(await screen.findByRole('radio', { name: /指定用户组/ }));
    await user.click(screen.getByPlaceholderText('搜索用户组'));
    await user.click(screen.getByRole('button', { name: /甲班/ }));
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fixture.writes).toHaveLength(2));
    expect(fixture.writes[0]).toMatchObject({ expectedRevision: 3, basic: { hidden: true } });
    expect(fixture.writes[1]).toMatchObject({
      expectedRevision: 4,
      audience: { participantScopeMode: 'groups', participantGroupIds: ['a'] },
    });
  });

  it('saves an unscheduled draft then initializes its window', async () => {
    const fixture = unifiedFixture('homework', true);
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    const begin = screen.getByLabelText('开放时间');
    const end = screen.getByLabelText('结束时间');
    expect(begin).toHaveValue('');
    expect(end).toHaveValue('');
    await user.click(screen.getByRole('switch', { name: '允许提前交卷' }));
    await waitFor(() => expect(fixture.writes).toHaveLength(1), { timeout: 2500 });
    await screen.findByText('所有更改已保存');
    expect(fixture.writes[0]).toMatchObject({ basic: { beginAt: null, endAt: null } });
    fireEvent.change(begin, { target: { value: '2099-01-01T10:00' } });
    fireEvent.change(end, { target: { value: '2099-01-01T12:00' } });
    await waitFor(() => expect(fixture.writes).toHaveLength(2), { timeout: 2500 });
    expect(fixture.writes[1]).toMatchObject({ expectedRevision: 4, basic: {
      beginAt: new Date('2099-01-01T10:00').toISOString(), endAt: new Date('2099-01-01T12:00').toISOString() } });
  });

  it('retains invalid time edits without writing', async () => {
    const fixture = unifiedFixture('homework');
    const { user } = renderWorkbench(fixture.data, 'settings');
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: '2000-01-01T00:00' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('结束时间');
    expect(fixture.writes).toHaveLength(0);
    expect(screen.getByLabelText('结束时间')).toHaveValue('2000-01-01T00:00');
  });

  it('guards leaving failed edits and supports an explicit retry', async () => {
    const fixture = unifiedFixture('exam');
    fixture.failSave(true);
    const { user } = renderWorkbench(fixture.data, 'settings');
    const title = await screen.findByRole('textbox', { name: '题目集名称' });
    fireEvent.change(title, { target: { value: '待保存标题' } });
    await screen.findByRole('alert');
    await user.click(tabNamed('题目'));
    const dialog = await screen.findByRole('dialog', { name: DISCARD_TITLE });
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(title).toHaveValue('待保存标题');
    expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
    fixture.failSave(false);
    await user.click(screen.getByRole('button', { name: '重试保存' }));
    await screen.findByText('所有更改已保存');
    expect(fixture.writes[1]).toMatchObject({ basic: { title: '待保存标题' }, expectedRevision: 3 });
  });

  it('mounts the settings tab that matches the set type', async () => {
    const cases: Array<{ data: TeachWorkbenchPayload; marker: string }> = [
      { data: examPayload(), marker: '设置-比赛' },
      {
        data: workbenchPayload({
          type: 'acm',
          id: ACM_ID,
          title: '校赛',
          studentView: `/student/${ACM_ID}`,
          scoreboard: `/board/${ACM_ID}`,
        }),
        marker: '设置-比赛',
      },
      {
        data: workbenchPayload({
          type: 'oi',
          id: OI_ID,
          title: OI_TITLE,
          rule: 'strictioi',
          studentView: `/student/${OI_ID}`,
          scoreboard: `/board/${OI_ID}`,
        }),
        marker: '设置-比赛',
      },
      {
        data: workbenchPayload({
          type: 'homework',
          id: HOMEWORK_ID,
          title: '栈与队列作业',
          studentView: `/student/${HOMEWORK_ID}`,
          scoreboard: `/board/${HOMEWORK_ID}`,
        }),
        marker: '设置-作业',
      },
      {
        data: workbenchPayload({
          type: 'practice',
          id: PRACTICE_ID,
          title: PRACTICE_TITLE,
          studentView: `/student/${PRACTICE_ID}`,
          scoreboard: null,
        }),
        marker: '设置-练习',
      },
    ];

    for (const item of cases) {
      cleanup();
      renderWorkbench(item.data, 'settings');
      expect(tabNamed('设置')).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText(item.marker)).toBeInTheDocument();
    }
  });
});
