// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '@/lib/bootstrap';
import { UserDetailPage } from '@/pages/user';

vi.mock('@/components/ui/echart', () => ({ EChart: () => null }));

const BASE_URLS: KryptonUrls = {
  home: '/',
  problems: '/p',
  contests: '/contest',
  homework: '/homework',
  training: '/training',
  ranking: '/ranking',
  discussions: '/discuss',
  domains: '/domain',
  messages: '/home/messages',
  login: '/login',
  register: '/register',
  logout: '/logout',
  settings: '/home/settings',
  security: '/home/security',
  files: '/file',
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
  discussionNode: '/discuss/node/__NAME__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function makeBootstrap(data: unknown, overrides: { user?: Partial<KryptonUser>; urls?: Partial<KryptonUrls> } = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-29T00:00:00.000Z',
    user: {
      id: 10,
      name: 'student_a',
      mail: 'a@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 4,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
      ...overrides.user,
    },
    domain: { id: 'cs101', name: '计算机基础', bulletin: '', avatar: '' },
    urls: { ...BASE_URLS, ...overrides.urls },
    udict: {},
    page: { templateName: 'user_detail.html', data },
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/d/cs101/user/88');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('userDetailPage virtual account profile', () => {
  it('renders dedicated virtual account homepage with mindmaps, problems, bio, and domain-prefixed links while hiding regular stats and messaging', async () => {
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          isSelfProfile: false,
          isVirtualAccount: true,
          virtualAccount: {
            uid: 88,
            uname: '算法课程组',
            bio: '面向本科算法课程的公共知识导图与题库维护团队。',
            active: true,
            disabledAt: null,
          },
          udoc: {
            _id: 88,
            uname: '算法课程组',
            avatar: '',
            avatarUrl: '',
            bio: '面向本科算法课程的公共知识导图与题库维护团队。',
            role: 'virtual',
            roleLabel: '虚拟账号',
            isVirtual: true,
            active: true,
            disabledAt: null,
          },
          virtualMindmaps: [
            {
              id: '66bf000000000000000000aa',
              title: '算法基础公共导图',
              description: '涵盖排序、搜索与动态规划',
              order: 10,
              updatedAt: '2026-12-28T08:00:00.000Z',
            },
          ],
          virtualProblems: [
            { docId: 101, pid: 'P101', title: '快速排序模板', tag: ['排序', '分治'] },
            { docId: 102, title: '二分查找练习', tag: [] },
          ],
          canSendMessage: false,
          showSubmissionStats: false,
          showRankingStats: false,
          profileStats: null,
          sdoc: null,
          pdocs: [],
          tags: [],
          problemSetCompletions: [],
          knowledgeNodeCompletions: [],
          tdocs: [],
          daily: {},
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('heading', { name: '算法课程组' })).toBeInTheDocument();
    expect(screen.getByText('虚拟/课程组账号')).toBeInTheDocument();
    expect(screen.getByText('UID 88')).toBeInTheDocument();
    expect(screen.queryByText('已停用')).toBeNull();
    expect(await screen.findByText(/面向本科算法课程的公共知识导图与题库维护团队/)).toBeInTheDocument();

    const mapLink = screen.getByRole('link', { name: /算法基础公共导图/ });
    expect(mapLink.getAttribute('href')).toBe('/d/cs101/mindmap?map=66bf000000000000000000aa');
    expect(screen.getByText('涵盖排序、搜索与动态规划')).toBeInTheDocument();

    const p1Link = screen.getByRole('link', { name: /快速排序模板/ });
    expect(p1Link.getAttribute('href')).toBe('/d/cs101/p/P101');
    const p2Link = screen.getByRole('link', { name: /二分查找练习/ });
    expect(p2Link.getAttribute('href')).toBe('/d/cs101/p/102');

    // Regular user statistics, heatmap, messaging, editing, and guest/binding badges must be hidden.
    expect(screen.queryByText('RP')).toBeNull();
    expect(screen.queryByText('排名')).toBeNull();
    expect(screen.queryByText('最近一年的提交活跃度')).toBeNull();
    expect(screen.queryByRole('link', { name: /发消息/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /编辑资料/ })).toBeNull();
    expect(screen.queryByText('guest')).toBeNull();
    expect(screen.queryByText('未绑定')).toBeNull();
    expect(screen.queryByText('已绑定')).toBeNull();
  });

  it('shows disabled badge, warning alert, and empty states when inactive virtual account has no mindmaps or problems', () => {
    window.history.replaceState(null, '', '/user/90');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          isVirtualAccount: true,
          virtualAccount: {
            uid: 90,
            uname: '历史教研组',
            bio: '',
            active: false,
            disabledAt: '2026-12-20T04:00:00.000Z',
          },
          udoc: { _id: 90, uname: '历史教研组', role: 'virtual', isVirtual: true, active: false },
          virtualMindmaps: [],
          virtualProblems: [],
          canSendMessage: false,
          profileStats: null,
          sdoc: null,
          pdocs: [],
          daily: {},
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('heading', { name: '历史教研组' })).toBeInTheDocument();
    expect(screen.getByText('虚拟/课程组账号')).toBeInTheDocument();
    expect(screen.getByText('已停用')).toBeInTheDocument();
    expect(screen.getByText(/该虚拟\/课程组账号已停用/)).toBeInTheDocument();
    expect(screen.getByText('暂无公开知识导图')).toBeInTheDocument();
    expect(screen.getByText('暂无当前域公开题目')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /发消息/ })).toBeNull();
  });

  it('displays real virtualProblemTotal and truncation notice when total exceeds displayed problems', () => {
    const displayedProblems = Array.from({ length: 200 }, (_, index) => ({
      docId: 1001 + index,
      pid: `P${1001 + index}`,
      title: `公开题 ${index + 1}`,
      tag: [],
    }));
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          isVirtualAccount: true,
          virtualAccount: {
            uid: 88,
            uname: '算法课程组',
            bio: '',
            active: true,
            disabledAt: null,
          },
          udoc: { _id: 88, uname: '算法课程组', role: 'virtual', isVirtual: true, active: true },
          virtualMindmaps: [],
          virtualProblems: displayedProblems,
          virtualProblemTotal: 250,
          canSendMessage: false,
          profileStats: null,
          sdoc: null,
          pdocs: [],
          daily: {},
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    const problemHeading = screen.getByRole('heading', { name: '当前域公开题目' });
    const problemPanel = problemHeading.closest('[data-slot="panel"]');
    expect(problemPanel).not.toBeNull();
    const panelScope = within(problemPanel as HTMLElement);
    expect(panelScope.getByText('250')).toBeInTheDocument();
    expect(panelScope.getByText('仅展示前 200 题（共 250 题）')).toBeInTheDocument();
    expect(panelScope.getByRole('link', { name: /公开题 1\b/ })).toBeInTheDocument();
    expect(panelScope.getByRole('link', { name: /公开题 200\b/ })).toBeInTheDocument();
  });

  it('falls back to virtualProblems length when virtualProblemTotal is missing or invalid without showing truncation notice', () => {
    const makeVirtualData = (virtualProblemTotal?: unknown) => ({
      isVirtualAccount: true,
      virtualAccount: {
        uid: 88,
        uname: '算法课程组',
        bio: '',
        active: true,
        disabledAt: null,
      },
      udoc: { _id: 88, uname: '算法课程组', role: 'virtual', isVirtual: true, active: true },
      virtualMindmaps: [],
      virtualProblems: [
        { docId: 101, pid: 'P101', title: '快速排序模板', tag: [] },
        { docId: 102, pid: 'P102', title: '二分查找练习', tag: [] },
      ],
      ...(virtualProblemTotal !== undefined ? { virtualProblemTotal } : {}),
      canSendMessage: false,
      profileStats: null,
      sdoc: null,
      pdocs: [],
      daily: {},
    });

    for (const badTotal of [undefined, -1, 12.5, '250', null, Number.NaN]) {
      const { unmount } = render(
        <BootstrapProvider bootstrap={makeBootstrap(makeVirtualData(badTotal))}>
          <UserDetailPage />
        </BootstrapProvider>,
      );

      const problemPanel = screen.getByRole('heading', { name: '当前域公开题目' }).closest('[data-slot="panel"]');
      expect(problemPanel).not.toBeNull();
      const panelScope = within(problemPanel as HTMLElement);
      expect(panelScope.getByText('2')).toBeInTheDocument();
      expect(panelScope.queryByText(/仅展示前/)).toBeNull();
      unmount();
    }
  });

  it('keeps regular user profile behavior unchanged and respects explicit canSendMessage=false', () => {
    window.history.replaceState(null, '', '/user/12');
    const { rerender } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          udoc: { _id: 12, uname: 'alice', role: 'default' },
          profileStats: { nSubmit: 10, nAccept: 6, rp: 42, rank: 3 },
          pdocs: [],
          daily: {},
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('heading', { name: 'alice' })).toBeInTheDocument();
    expect(screen.getByText('RP')).toBeInTheDocument();
    expect(screen.getByText('最近一年的提交活跃度')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /发消息/ })).toBeInTheDocument();
    expect(screen.queryByText('虚拟/课程组账号')).toBeNull();

    rerender(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          udoc: { _id: 12, uname: 'alice', role: 'default' },
          profileStats: { nSubmit: 10, nAccept: 6, rp: 42, rank: 3 },
          canSendMessage: false,
          pdocs: [],
          daily: {},
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('link', { name: /发消息/ })).toBeNull();
  });

  it('preserves /d/:domainId on edit-profile and send-message action links and reads timeZone (#25:T08-A6, #35:BUG-T08-D-4, #48:T01-C-05)', () => {
    window.history.replaceState(null, '', '/d/cs101/user/10');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          isSelfProfile: true,
          canSendMessage: true,
          udoc: { _id: 10, uname: 'student_a', role: 'default', timeZone: 'Asia/Shanghai' },
          profileStats: { nSubmit: 5, nAccept: 3, rp: 10, rank: 2 },
          pdocs: [],
          daily: {},
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: /编辑资料/ })).toHaveAttribute('href', '/d/cs101/home/settings/account');
    expect(screen.getByRole('link', { name: /发消息/ })).toHaveAttribute('href', '/d/cs101/home/messages?target=10');
    expect(screen.getByText('Asia/Shanghai')).toBeInTheDocument();
  });
});
