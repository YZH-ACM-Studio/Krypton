import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExamContestShell } from '../src/components/layout/exam-shell';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '../src/lib/bootstrap';
import { ContestDetailPage, ContestsPage } from '../src/pages/contests';
import { ContestManagePage, ContestUserPage } from '../src/pages/contest-manage';
import { ExamContestManagePage } from '../src/pages/contest-exam-manage';
import { ContestTeamsPage } from '../src/pages/contest-teams';
import { DiscussionDetailPage } from '../src/pages/discussions';
import { ProblemDetailPage } from '../src/pages/problem-detail';
import { VirtualContestPage } from '../src/pages/virtual-contest';

const PROBLEM_PID = 'P1002';
const PROBLEM_URL = `/p/${PROBLEM_PID}`;
const CONTEST_TID = '64b8000000000000000000c1';
const CONTEST_URL = `/contest/${CONTEST_TID}`;
const CONTEST_DISCUSSION = `/discuss/contest/${CONTEST_TID}`;
const EXAM_TID = '64b8000000000000000000e4';
const EXAM_OVERVIEW = `/exam-mode/${EXAM_TID}`;
const EXAM_DISCUSSION = `/exam-mode/${EXAM_TID}/discussion`;
const EXAM_SECTIONS = ['概览', '题目', '公告', '讨论', '排名'] as const;
const DISCUSSION_COPY = '发起讨论';
const DISCUSSION_TITLE = '二分图讨论';

const URLS: KryptonUrls = {
  home: '/',
  problems: '/p',
  contests: '/contest',
  homework: '/homework',
  training: '/problem-sets',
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
  records: '/record',
  domainDashboard: '/domain/dashboard',
  domainPermission: '/domain/permission',
  manage: '/manage',
  status: '/status',
  problemDetail: '/p/__PID__',
  contestDetail: '/contest/__TID__',
  homeworkDetail: '/homework/__TID__',
  trainingDetail: '/problem-sets/__TID__',
  discussionDetail: '/discuss/__DID__',
  discussionNode: '/discuss/__TYPE__/__NAME__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function user(canViewDiscussion?: boolean): KryptonUser {
  const account: KryptonUser = {
    id: 7,
    name: 'student',
    mail: '',
    signedIn: true,
    theme: 'light',
    viewLang: 'zh_CN',
    unreadMessages: 0,
    rp: 0,
    bio: '',
    priv: 0,
    role: 'default',
    tfa: false,
    authn: false,
    pinnedDomains: [],
    canBrowseProblemBank: false,
  };
  if (canViewDiscussion !== undefined) account.canViewDiscussion = canViewDiscussion;
  return account;
}

function bootstrap(templateName: string, data: unknown, canViewDiscussion?: boolean): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-21T06:32:00.000Z',
    user: user(canViewDiscussion),
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: URLS,
    udict: {},
    page: { templateName, data },
  };
}

function renderProblem(canViewDiscussion?: boolean, extraData: Record<string, unknown> = {}) {
  window.history.replaceState(null, '', PROBLEM_URL);
  return render(
    <BootstrapProvider
      bootstrap={bootstrap('problem_detail.html', {
        mode: 'normal',
        discussionCount: 2,
        pdoc: {
          docId: 1002,
          pid: PROBLEM_PID,
          title: 'A+B Problem',
          content: '计算 A 与 B 的和。',
        },
        ...extraData,
      }, canViewDiscussion)}
    >
      <ProblemDetailPage />
    </BootstrapProvider>,
  );
}

describe('discussion reply drafts', () => {
  const oldLocation = window.location;
  const reload = vi.fn();
  const main = () => screen.getByPlaceholderText(/在此输入 Markdown/);
  const tail = () => screen.getByPlaceholderText('回复 Alice…');
  const send = () => fireEvent.click(screen.getByRole('button', { name: '发表回复' }));
  const write = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

  function discussion(uid = 7, domain = 'class', did = 'thread', rid = 'reply') {
    const data = bootstrap('discussion_detail.html', {
      ddoc: { _id: did, title: '讨论', owner: 2 },
      drdocs: [{ _id: rid, owner: 3, content: '第一条回复' }],
      permissions: { canReply: true },
    });
    data.user.id = uid;
    data.domain.id = domain;
    data.udict = { 3: { _id: 3, uname: 'Alice' } };
    return <BootstrapProvider bootstrap={data}><DiscussionDetailPage /></BootstrapProvider>;
  }

  beforeEach(() => {
    reload.mockClear();
    window.history.replaceState({}, '', '/d/class/discuss/thread?page=2');
    Object.defineProperty(window, 'location', { configurable: true, value: { ...oldLocation, reload } });
    localStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: oldLocation });
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('按用户、域、讨论和楼层恢复内容，忽略归属不明的旧草稿', () => {
    localStorage.setItem('krypton.discussion-draft.thread', '无人认领');
    const view = render(discussion());
    expect(main()).toHaveValue('');
    write(main(), '甲的主回复');
    write(tail(), '甲的楼内回复');
    view.rerender(discussion(8));
    expect(main()).toHaveValue('');
    expect(tail()).toHaveValue('');
    write(main(), '乙的主回复');
    view.rerender(discussion(7, 'other'));
    expect(main()).toHaveValue('');
    expect(tail()).toHaveValue('');
    view.rerender(discussion(7, 'class', 'other'));
    expect(main()).toHaveValue('');
    view.rerender(discussion(7, 'class', 'thread', 'other'));
    expect(main()).toHaveValue('甲的主回复');
    expect(tail()).toHaveValue('');
    view.rerender(discussion());
    expect(tail()).toHaveValue('甲的楼内回复');
    view.rerender(discussion(8));
    expect(main()).toHaveValue('乙的主回复');
  });

  it('明确收到回复编号后才清理对应草稿，保留另一层回复', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ drid: 'new', url: '/discuss/thread' }))
      .mockResolvedValueOnce(Response.json({ drid: 'reply', drrid: 'sub', url: '/discuss/thread' }));
    vi.stubGlobal('fetch', request);
    const view = render(discussion());
    write(main(), '主回复');
    write(tail(), '楼内回复');
    send();
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(new URL(request.mock.calls[0][0]).pathname).toBe('/d/class/discuss/thread');
    expect(request.mock.calls[0][1].body.get('content')).toBe('主回复');
    view.unmount();
    const reloaded = render(discussion());
    expect(main()).toHaveValue('');
    expect(tail()).toHaveValue('楼内回复');
    fireEvent.click(screen.getByRole('button', { name: '回复' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(2));
    expect(request.mock.calls[1][1].body.get('operation')).toBe('tail_reply');
    expect(request.mock.calls[1][1].body.get('drid')).toBe('reply');
    reloaded.unmount();
    render(discussion());
    expect(tail()).toHaveValue('');
  });

  it.each(['主回复', '楼内回复'])('%s 发送到刷新期间拦住另一表单的提交，保留新输入', async (first) => {
    const pending = Promise.withResolvers<Response>();
    const request = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal('fetch', request);
    const view = render(discussion());
    write(main(), '主回复');
    write(tail(), '楼内回复');
    const mainFirst = first === '主回复';
    const other = mainFirst ? tail : main;
    const otherForm = other().closest('form')!;
    fireEvent.click(screen.getByRole('button', { name: mainFirst ? '发表回复' : '回复' }));
    expect(within(otherForm).getByRole('button', { name: mainFirst ? '回复' : '发表回复' })).toBeDisabled();
    write(other(), '未发送的新输入');
    fireEvent.submit(otherForm);
    expect(request).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(Response.json(mainFirst ? { drid: 'new' } : { drid: 'reply', drrid: 'sub' })));
    expect(reload).toHaveBeenCalledOnce();
    fireEvent.submit(otherForm);
    expect(request).toHaveBeenCalledOnce();
    view.unmount();
    render(discussion());
    expect(other()).toHaveValue('未发送的新输入');
    expect(mainFirst ? main() : tail()).toHaveValue('');
  });

  it('发送失败后允许另一个回复框提交', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ url: '/login' }))
      .mockResolvedValueOnce(Response.json({ drid: 'reply', drrid: 'sub' }));
    vi.stubGlobal('fetch', request);
    render(discussion());
    write(main(), '待重试');
    write(tail(), '独立回复');
    send();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: '回复' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledTimes(2);
    expect(main()).toHaveValue('待重试');
  });

  it.each([
    ['登录失效', () => Response.json({ url: '/login' })],
    ['错误回执', () => Response.json({})],
    ['讨论锁定', () => Response.json({ error: {
      name: 'DiscussionLockedError', errorCode: 'DiscussionLockedError', code: 403, status: 403, params: [], message: '讨论已锁定',
    } }, { status: 403 })],
  ])('在%s时仍可恢复原草稿', async (_, response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()));
    const view = render(discussion());
    write(main(), '要保留的正文');
    send();
    await screen.findByRole('alert');
    expect(reload).not.toHaveBeenCalled();
    view.unmount();
    render(discussion());
    expect(main()).toHaveValue('要保留的正文');
  });

  it('发送中继续编辑，即使改回原文也保留新草稿', async () => {
    const pending = Promise.withResolvers<Response>();
    const request = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal('fetch', request);
    const view = render(discussion());
    write(main(), '已发送');
    send();
    send();
    write(main(), '下一条');
    write(main(), '已发送');
    await act(async () => pending.resolve(Response.json({ drid: 'new' })));
    expect(request).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText(/回复已发表/)).toBeInTheDocument();
    view.unmount();
    render(discussion());
    expect(main()).toHaveValue('已发送');
  });
});

function expectProblemCompanions({ showFiles = false }: { showFiles?: boolean } = {}) {
  expect(screen.getByRole('link', { name: '题解 (0)' })).toHaveAttribute('href', `${PROBLEM_URL}/solution`);
  expect(screen.getByRole('link', { name: '统计' })).toHaveAttribute('href', `${PROBLEM_URL}/stat`);
  if (showFiles) {
    expect(screen.getByRole('link', { name: '附件' })).toHaveAttribute('href', `${PROBLEM_URL}/files`);
  } else {
    expect(screen.queryByRole('link', { name: '附件' })).toBeNull();
  }
  expect(screen.getAllByRole('link', { name: '提交记录' }).length).toBeGreaterThan(0);
}

function contestPage() {
  const now = Date.parse('2026-10-21T06:32:00.000Z');
  return {
    tdoc: {
      docId: CONTEST_TID,
      title: '校赛',
      rule: 'acm',
      beginAt: new Date(now - 3_600_000).toISOString(),
      endAt: new Date(now + 3_600_000).toISOString(),
      attend: 4,
    },
    tsdoc: {},
    pids: [1],
    attended: false,
  };
}

function renderContest(canViewDiscussion?: boolean) {
  return render(
    <BootstrapProvider bootstrap={bootstrap('contest_detail.html', contestPage(), canViewDiscussion)}>
      <ContestDetailPage />
    </BootstrapProvider>,
  );
}

function hrefCount(href: string): number {
  return screen.getAllByRole('link').filter((link) => link.getAttribute('href') === href).length;
}

function renderExam(canViewDiscussion: boolean | undefined, section: 'overview' | 'discussion') {
  window.history.replaceState(null, '', section === 'discussion' ? EXAM_DISCUSSION : EXAM_OVERVIEW);
  return render(
    <BootstrapProvider
      bootstrap={bootstrap('contest_workspace.html', {
        tdoc: { title: '校赛' },
        examMode: {
          title: '校赛',
          tid: EXAM_TID,
          section,
          exclusive: true,
        },
      }, canViewDiscussion)}
    >
      <ExamContestShell>
        {section === 'discussion' ? (
          <>
            <h1>{DISCUSSION_COPY}</h1>
            <p>{DISCUSSION_TITLE}</p>
          </>
        ) : (
          <p>考试正文</p>
        )}
      </ExamContestShell>
    </BootstrapProvider>,
  );
}

function examNavLinks(label: string): HTMLAnchorElement[] {
  return screen.getAllByRole('navigation', { name: '考试导航' }).flatMap((nav) => (
    within(nav).queryAllByRole('link', { name: label })
  )).filter((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
}

// The shell's only current-section signal is bg-surface-active on the nav link.
function currentExamSections(): string[] {
  return EXAM_SECTIONS.filter((label) => {
    const links = examNavLinks(label);
    return links.length > 0 && links.every((link) => link.classList.contains('bg-surface-active'));
  });
}

function expectOtherExamSections() {
  for (const label of ['概览', '题目', '公告', '排名'] as const) {
    expect(examNavLinks(label)).toHaveLength(2);
  }
}

function expectDiscussionPartitionHidden() {
  expect(examNavLinks('讨论')).toHaveLength(0);
  expect(screen.queryByRole('heading', { name: DISCUSSION_COPY })).toBeNull();
  expect(screen.queryByText(DISCUSSION_TITLE)).toBeNull();
  expect(currentExamSections()).toEqual(['概览']);
  expectOtherExamSections();
  const path = window.location.pathname;
  expect(path === EXAM_DISCUSSION || path === EXAM_OVERVIEW).toBe(true);
}

describe('discussion entries follow canViewDiscussion', () => {
  describe('problem quick links', () => {
    it('links 讨论 to the problem discuss node address when the capability is true', () => {
      renderProblem(true);

      expect(screen.getByRole('link', { name: '讨论 (2)' })).toHaveAttribute('href', '/discuss/problem/1002');
      expectProblemCompanions();
    });

    it('hides 讨论 and keeps 题解 and 统计 when the capability is false', () => {
      renderProblem(false);

      expect(screen.queryByRole('link', { name: /讨论/ })).toBeNull();
      expect(hrefCount('/discuss/problem/1002')).toBe(0);
      expectProblemCompanions();
    });

    it('hides 讨论 when the capability is omitted', () => {
      renderProblem();

      expect(screen.queryByRole('link', { name: /讨论/ })).toBeNull();
      expect(hrefCount('/discuss/problem/1002')).toBe(0);
      expectProblemCompanions();
    });

    it('shows 附件 outside contest only when canViewProblemData or canEditProblem holds, and hides /files inside contest', () => {
      const viewAllowed = renderProblem(false, { canViewProblemData: true });
      expectProblemCompanions({ showFiles: true });
      viewAllowed.unmount();

      renderProblem(false, {
        mode: 'contest',
        tdoc: { docId: CONTEST_TID, title: '校赛', rule: 'acm' },
        canViewProblemData: true,
        canEditProblem: true,
      });
      expect(screen.queryByRole('link', { name: '附件' })).toBeNull();
    });
  });

  describe('contest detail', () => {
    it('links to the contest discussion when the capability is true', () => {
      renderContest(true);

      expect(hrefCount(CONTEST_DISCUSSION)).toBe(2);
      expect(hrefCount(`${CONTEST_URL}/scoreboard`)).toBeGreaterThan(0);
    });

    it('has no contest discussion link when the capability is false', () => {
      renderContest(false);

      expect(hrefCount(CONTEST_DISCUSSION)).toBe(0);
      expect(hrefCount(`${CONTEST_URL}/scoreboard`)).toBeGreaterThan(0);
    });

    it('has no contest discussion link when the capability is omitted', () => {
      renderContest();

      expect(hrefCount(CONTEST_DISCUSSION)).toBe(0);
      expect(hrefCount(`${CONTEST_URL}/scoreboard`)).toBeGreaterThan(0);
    });
  });

  describe('exam shell navigation', () => {
    it('shows 讨论 in the exam navigation when the capability is true', () => {
      renderExam(true, 'overview');

      const discussion = examNavLinks('讨论');
      expect(discussion).toHaveLength(2);
      expect(discussion.every((link) => link.getAttribute('href') === EXAM_DISCUSSION)).toBe(true);
      expectOtherExamSections();
    });

    it('omits 讨论 from the exam navigation when the capability is false', () => {
      renderExam(false, 'overview');

      expect(examNavLinks('讨论')).toHaveLength(0);
      expectOtherExamSections();
    });

    it('omits 讨论 from the exam navigation when the capability is omitted', () => {
      renderExam(undefined, 'overview');

      expect(examNavLinks('讨论')).toHaveLength(0);
      expectOtherExamSections();
    });

    it('shows 概览 and does not render the discussion partition when the capability is false', () => {
      renderExam(false, 'discussion');

      expectDiscussionPartitionHidden();
    });

    it('shows 概览 and does not render the discussion partition when the capability is omitted', () => {
      renderExam(undefined, 'discussion');

      expectDiscussionPartitionHidden();
    });

    it('keeps 讨论 current when discussion is requested with the capability', () => {
      renderExam(true, 'discussion');

      expect(examNavLinks('讨论')).toHaveLength(2);
      expect(currentExamSections()).toEqual(['讨论']);
      expect(screen.getByRole('heading', { name: DISCUSSION_COPY })).toBeTruthy();
      expect(screen.getByText(DISCUSSION_TITLE)).toBeTruthy();
    });
  });

  describe('domain-prefixed navigation links (W4-07)', () => {
    afterEach(() => {
      window.history.replaceState(null, '', '/');
    });

    it('preserves /d/:domainId/ on ProblemDetailPage virtual back link and discussionNode fallback (T03B-03)', () => {
      window.history.replaceState(null, '', `/d/demo/p/${PROBLEM_PID}?tid=${CONTEST_TID}&virtual=1`);
      const boot = bootstrap('problem_detail.html', {
        mode: 'contest',
        virtualContestActive: true,
        tdoc: { docId: CONTEST_TID, title: '校赛', rule: 'acm' },
        discussionCount: 2,
        pdoc: { docId: 1002, pid: PROBLEM_PID, title: 'A+B Problem', content: '求和' },
      }, true);
      boot.urls = {
        ...URLS,
        problemDetail: `/d/demo${URLS.problemDetail}`,
        records: `/d/demo${URLS.records}`,
        recordDetail: `/d/demo${URLS.recordDetail}`,
        discussionNode: '',
      };
      const virtualView = render(<BootstrapProvider bootstrap={boot}><ProblemDetailPage /></BootstrapProvider>);

      const virtualLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(virtualLinks).toContain(`/d/demo/contest/${CONTEST_TID}/virtual`);
      virtualView.unmount();

      window.history.replaceState(null, '', `/d/demo/p/${PROBLEM_PID}`);
      const normalBoot = bootstrap('problem_detail.html', {
        mode: 'normal',
        discussionCount: 2,
        pdoc: { docId: 1002, pid: PROBLEM_PID, title: 'A+B Problem', content: '求和' },
      }, true);
      normalBoot.urls = {
        ...URLS,
        problemDetail: `/d/demo${URLS.problemDetail}`,
        records: `/d/demo${URLS.records}`,
        recordDetail: `/d/demo${URLS.recordDetail}`,
        discussionNode: '',
      };
      render(<BootstrapProvider bootstrap={normalBoot}><ProblemDetailPage /></BootstrapProvider>);
      const normalLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(normalLinks).toContain('/d/demo/discuss/problem/1002');
    });

    it('preserves /d/:domainId/ on VirtualContestPage, ContestsPage team link, and ContestTeamsPage (T04-D03 / O-T06-05 / T06-B-5)', () => {
      window.history.replaceState(null, '', `/d/demo/contest/${CONTEST_TID}/virtual`);
      const vpBoot = bootstrap('contest_virtual.html', {
        tdoc: { docId: CONTEST_TID, title: '校赛', rule: 'acm' },
        attempt: {
          _id: 'att-vp-1',
          status: 'active',
          remainingMs: 300_000,
          snapshot: { pids: [1002] },
          detail: {},
        },
        pdict: { 1002: { title: 'A+B' } },
        rejudgePreview: { attemptId: 'att-vp-1', count: 1, recordIds: ['rec-1'], snapshotRule: 'acm' },
        canManage: true,
        adminAttempts: [{ _id: 'att-admin-1', uid: 7, uname: 's', status: 'ended', accept: 1 }],
      });
      vpBoot.urls = { ...URLS, contestDetail: `/d/demo${URLS.contestDetail}` };
      const vpView = render(<BootstrapProvider bootstrap={vpBoot}><VirtualContestPage /></BootstrapProvider>);
      expect(document.querySelector(`form[action="/d/demo/contest/${CONTEST_TID}/virtual/rejudge"]`)).not.toBeNull();
      const vpLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(vpLinks).toContain(`/d/demo/p/1002?tid=${CONTEST_TID}&virtual=1`);
      expect(vpLinks).toContain(`/d/demo/contest/${CONTEST_TID}/virtual/rejudge?attemptId=att-admin-1`);
      vpView.unmount();

      window.history.replaceState(null, '', '/d/demo/contest');
      const listBoot = bootstrap('contest_main.html', {
        tdocs: [{ docId: CONTEST_TID, title: '团队校赛', rule: 'acm', participationMode: 'team', beginAt: '2099-01-01T00:00:00.000Z', endAt: '2099-01-01T05:00:00.000Z' }],
        tsdict: {},
        page: 1,
        tpcount: 1,
      });
      listBoot.urls = { ...URLS, contests: `/d/demo${URLS.contests}`, contestDetail: `/d/demo${URLS.contestDetail}` };
      const listView = render(<BootstrapProvider bootstrap={listBoot}><ContestsPage /></BootstrapProvider>);
      const teamLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(teamLinks).toContain(`/d/demo/contest/${CONTEST_TID}/teams`);
      listView.unmount();

      window.history.replaceState(null, '', `/d/demo/contest/${CONTEST_TID}/teams`);
      const ctBoot = bootstrap('contest_teams.html', {
        workspaceKind: 'contest',
        tdoc: { docId: CONTEST_TID, title: '团队校赛', rule: 'acm' },
        teams: [],
        users: {},
        capabilities: {},
      });
      const ctView = render(<BootstrapProvider bootstrap={ctBoot}><ContestTeamsPage /></BootstrapProvider>);
      const ctLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(ctLinks).toContain('/d/demo/contest');
      expect(ctLinks).toContain(`/d/demo/contest/${CONTEST_TID}`);
      ctView.unmount();

      window.history.replaceState(null, '', '/d/demo/teams/batch-2');
      const batchBoot = bootstrap('team_batch_manage.html', {
        workspaceKind: 'batch',
        batch: { _id: 'batch-2', name: '二批' },
        copiedFromBatch: { batchId: 'batch-1', name: '一批' },
        teams: [],
        users: {},
        capabilities: {},
      });
      const batchView = render(<BootstrapProvider bootstrap={batchBoot}><ContestTeamsPage /></BootstrapProvider>);
      const batchLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(batchLinks).toContain('/d/demo/teams');
      expect(batchLinks).toContain('/d/demo/teams/batch-1');
      batchView.unmount();
    });

    it('preserves /d/:domainId/ on ContestManagePage, ContestUserPage, and ExamContestManagePage links (T06-D-06 / T06-B-5)', () => {
      window.history.replaceState(null, '', `/d/demo/contest/${CONTEST_TID}/management`);
      const oiBoot = bootstrap('contest_manage.html', {
        tdoc: {
          docId: CONTEST_TID,
          title: 'OI 比赛',
          rule: 'oi',
          owner: 7,
          pids: [1002],
          setConfig: { settings: {} },
        },
        files: [],
        privateFiles: [],
        pdict: {},
      });
      oiBoot.urls = { ...URLS, contestDetail: `/d/demo${URLS.contestDetail}` };
      const oiView = render(<BootstrapProvider bootstrap={oiBoot}><ContestManagePage /></BootstrapProvider>);
      const oiLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(oiLinks).toContain(`/d/demo/manage/grading/${CONTEST_TID}`);
      expect(oiLinks).toContain(`/d/demo/record?tid=${CONTEST_TID}`);
      expect(oiLinks).toContain(`/d/demo/teach/oi/${CONTEST_TID}/compose`);
      oiView.unmount();

      const userBoot = bootstrap('contest_user.html', {
        tdoc: { docId: CONTEST_TID, title: '团队赛', rule: 'acm', participationMode: 'team', owner: 7, pids: [1002] },
        tsdocs: [],
        udict: {},
      });
      userBoot.urls = { ...URLS, contestDetail: `/d/demo${URLS.contestDetail}` };
      const userView = render(<BootstrapProvider bootstrap={userBoot}><ContestUserPage /></BootstrapProvider>);
      expect(Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'))).toContain(
        `/d/demo/contest/${CONTEST_TID}/teams`,
      );
      userView.unmount();

      const examBoot = bootstrap('contest_manage.html', {
        tdoc: {
          docId: CONTEST_TID,
          title: '期中考试',
          rule: 'exam',
          owner: 7,
          pids: [1002],
          setConfig: { settings: {} },
        },
        files: [],
        privateFiles: [],
        pdict: {},
      });
      examBoot.urls = { ...URLS, contestDetail: `/d/demo${URLS.contestDetail}` };
      const examView = render(<BootstrapProvider bootstrap={examBoot}><ExamContestManagePage /></BootstrapProvider>);
      const examLinks = Array.from(document.querySelectorAll('a'), (el) => el.getAttribute('href'));
      expect(examLinks).toContain(`/d/demo/manage/grading/${CONTEST_TID}`);
      expect(examLinks).toContain(`/d/demo/record?tid=${CONTEST_TID}`);
      expect(examLinks).toContain(`/d/demo/teach/exam/${CONTEST_TID}/compose`);
      examView.unmount();
    });
  });
});
