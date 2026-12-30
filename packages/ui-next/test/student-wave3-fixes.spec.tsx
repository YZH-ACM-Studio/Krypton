// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollectPendingBadge } from '../src/components/collect-pending-badge';
import { KryptonFooter } from '../src/components/layout/footer';
import { redeemCode, RedeemForm } from '../src/components/redeem-dialog';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { PRIV } from '../src/lib/perms';
import { AdminDropboxPage } from '../src/pages/admin-dropbox';
import { ClientRequiredNoticePage } from '../src/pages/client-required-notice';
import { CollectDetailPage, CollectListPage } from '../src/pages/collect';
import { AdminCollectSigningPage } from '../src/pages/collect/signing';
import { collectFileHref, parseCollectDetailPayload } from '../src/pages/collect/types';
import { CourseDetailPage } from '../src/pages/course/detail';
import { DiscussionDetailPage } from '../src/pages/discussions';
import { TeamBatchStudentPage } from '../src/pages/team-batch/student';
import { UserSecurityPage } from '../src/pages/user-account-security-page';
import { UserBindClaimPage } from '../src/pages/userbind';

function makeBootstrap(templateName: string, data: unknown, overrides: Partial<KryptonBootstrap> = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-14T00:00:00.000Z',
    user: {
      id: 7,
      name: 'alice',
      mail: 'alice@example.test',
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
      canBrowseProblemBank: true,
      canManageCollect: true,
    },
    domain: { id: 'schoolA', name: 'A 校域', bulletin: '', avatar: '' },
    urls: {
      home: '/d/schoolA/',
      problems: '/d/schoolA/p',
      contests: '/d/schoolA/contest',
      homework: '/d/schoolA/homework',
      training: '/d/schoolA/training',
      ranking: '/d/schoolA/ranking',
      discussions: '/d/schoolA/discuss',
      domains: '/domain',
      messages: '/d/schoolA/home/messages',
      login: '/d/schoolA/login',
      register: '/d/schoolA/register',
      logout: '/d/schoolA/logout',
      settings: '/d/schoolA/home/settings',
      security: '/d/schoolA/home/security',
      files: '/d/schoolA/file',
      records: '/d/schoolA/record',
      domainDashboard: '/d/schoolA/domain/dashboard',
      domainPermission: '/d/schoolA/domain/permission',
      manage: '/manage',
      status: '/manage/status',
      problemDetail: '/d/schoolA/p/__PID__',
      contestDetail: '/d/schoolA/contest/__TID__',
      homeworkDetail: '/d/schoolA/homework/__TID__',
      trainingDetail: '/d/schoolA/training/__TID__',
      discussionDetail: '/d/schoolA/discuss/__DID__',
      discussionNode: '/d/schoolA/discuss/node/__NAME__',
      userDetail: '/d/schoolA/user/__UID__',
      recordDetail: '/d/schoolA/record/__RID__',
    },
    udict: {},
    page: { templateName, data },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('f04 footer and discussion report links', () => {
  it('points tos/privacy to /wiki/about anchors and preserves path domain', () => {
    window.history.replaceState(null, '', '/d/schoolA/p');
    render(
      <BootstrapProvider bootstrap={makeBootstrap('main.html', {})}>
        <KryptonFooter />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '关于' }).getAttribute('href')).toBe('/d/schoolA/wiki/about');
    expect(screen.getByRole('link', { name: '帮助' }).getAttribute('href')).toBe('/d/schoolA/wiki/help');
    expect(screen.getByRole('link', { name: '服务条款' }).getAttribute('href')).toBe('/d/schoolA/wiki/about#tos');
    expect(screen.getByRole('link', { name: '隐私' }).getAttribute('href')).toBe('/d/schoolA/wiki/about#privacy');
  });

  it('points discussion report link to /wiki/about#contact with domain prefix', () => {
    window.history.replaceState(null, '', '/d/schoolA/discuss/d1');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('discussion_detail.html', {
          ddoc: { _id: 'd1', docId: 'd1', title: '测试帖子', content: '正文', owner: 7, views: 1 },
          drdocs: [],
          drcount: 0,
          page: 1,
          pcount: 1,
          vnode: { id: 'general', title: '综合讨论', type: 10 },
          permissions: {},
        })}
      >
        <DiscussionDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '举报' }).getAttribute('href')).toBe('/d/schoolA/wiki/about#contact');
  });
});

describe('s5.4, S5.5, and S5.6 student/account guards', () => {
  it('renders Step 2 re-search as a GET anchor without nested forms or empty lookup POST', () => {
    window.history.replaceState(null, '', '/d/schoolA/userbind/claim');
    const { container, unmount } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('user_bind_claim.html', {
          step: 2,
          schools: [{ _id: 's1', name: '示例学校' }],
          schoolLocked: true,
          candidates: [{ uid: 1001, uname: 'temp_1001', createdAt: '2026-10-01T00:00:00.000Z', schoolId: 's1' }],
          studentIdInput: '20240001',
          realNameInput: '张三',
          currentStudentId: null,
          currentRealName: null,
        })}
      >
        <UserBindClaimPage />
      </BootstrapProvider>,
    );
    const link = screen.getByRole('link', { name: '重新搜索' });
    expect(link.getAttribute('href')).toBe('/d/schoolA/userbind/claim');
    expect(container.querySelectorAll('form')).toHaveLength(1);
    expect(container.querySelector('form form')).toBeNull();
    unmount();

    const emptyView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('user_bind_claim.html', {
          step: 2,
          schools: [],
          schoolLocked: false,
          candidates: [],
          studentIdInput: '20240001',
          realNameInput: '张三',
          currentStudentId: null,
          currentRealName: null,
        })}
      >
        <UserBindClaimPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '重新搜索' }).getAttribute('href')).toBe('/d/schoolA/userbind/claim');
    expect(emptyView.container.querySelectorAll('form')).toHaveLength(0);
  });

  it('removes /userbind button from ClientRequiredNoticePage and renders guidance copy (Decision 1)', () => {
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('client_required_notice.html', {
          title: '期中机考',
          blockEnd: '2026-12-14T12:00:00.000Z',
        })}
      >
        <ClientRequiredNoticePage />
      </BootstrapProvider>,
    );
    expect(document.querySelector('a[href*="userbind"]')).toBeNull();
    expect(screen.queryByText(/绑定 \/ 认领账号/)).toBeNull();
    expect(screen.getByText(/通过考场客户端登录或联系现场监考员/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '退出登录' })).toBeInTheDocument();
  });

  it('keeps /user/delete account deletion link domain-aware', () => {
    window.history.replaceState(null, '', '/d/schoolA/home/security');
    render(
      <BootstrapProvider bootstrap={makeBootstrap('home_security.html', { sessions: [] })}>
        <UserSecurityPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '删除账号' }).getAttribute('href')).toBe('/d/schoolA/user/delete');
  });
});

describe('s6 non-default /d/schoolA/ domain prefix regressions', () => {
  it('posts redeemCode to /d/schoolA/redeem and accepts domain-prefixed course/problem-set hrefs', async () => {
    window.history.replaceState(null, '', '/d/schoolA/training');
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        ok: true,
        redemptionId: 'r1',
        batchId: 'b1',
        targetKind: 'course',
        title: '数据结构',
        href: '/d/schoolA/course/507f1f77bcf86cd799439011',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await redeemCode('CODE-123');
    expect(fetchMock).toHaveBeenCalledWith('/d/schoolA/redeem', expect.objectContaining({ method: 'POST' }));
    expect(result.href).toBe('/d/schoolA/course/507f1f77bcf86cd799439011');

    // Reject traversal or external hrefs.
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ok: true,
        redemptionId: 'r2',
        batchId: 'b1',
        targetKind: 'course',
        title: '恶意',
        href: '/d/../course/507f1f77bcf86cd799439011',
      }),
    );
    const unsafe = await redeemCode('CODE-456');
    expect(unsafe.href).toBeNull();

    // Render RedeemForm and confirm returned domain link renders.
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ok: true,
        redemptionId: 'r3',
        batchId: 'b1',
        targetKind: 'problemSet',
        title: '题集 A',
        href: '/d/schoolA/problem-sets/abc123',
      }),
    );
    render(<RedeemForm />);
    fireEvent.change(screen.getByLabelText('兑换码'), { target: { value: 'CODE-789' } });
    fireEvent.click(screen.getByRole('button', { name: '兑换' }));
    const openLink = await screen.findByRole('link', { name: '打开题集' });
    expect(openLink.getAttribute('href')).toBe('/d/schoolA/problem-sets/abc123');
  });

  it('preserves /d/schoolA/ in CollectPendingBadge, CollectListPage, CollectDetailPage, and collect types', async () => {
    window.history.replaceState(null, '', '/d/schoolA/collect');
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ count: 2, docs: [] }));
    vi.stubGlobal('fetch', fetchMock);

    const badge = render(<CollectPendingBadge />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/d/schoolA/api/collect/pending', expect.any(Object)));
    expect(screen.getByRole('link', { name: '文件收集' }).getAttribute('href')).toBe('/d/schoolA/collect');
    badge.unmount();

    const dueAt = new Date(Date.now() + 86_400_000).toISOString();
    const parsed = parseCollectDetailPayload({
      _id: 'req1',
      title: '实验一',
      description: '',
      dueAt,
      status: 'published',
      member: true,
      submitted: false,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 2 * 1024 * 1024,
      maxFiles: 2,
      examGate: { required: true, locked: true, examHref: '/d/schoolA/exam-mode/exam1', message: '请先考试' },
      slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1, nextAssignedName: '报告.pdf' }],
      currentFiles: [{ slotId: 's1', fileId: 'f1', originalName: 'a.pdf', size: 10 }],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.examGate.examHref).toBe('/d/schoolA/exam-mode/exam1');
    }
    expect(collectFileHref('req1', { fileId: 'f1' })).toBe('/d/schoolA/collect/req1/file/f1');
    expect(collectFileHref('req1', { fileId: 'f1', url: '/collect/req1/file/f1' })).toBe('/d/schoolA/collect/req1/file/f1');

    const listView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('collect_main.html', {
          requests: [{ _id: 'req1', title: '实验一', dueAt, status: 'published', submitted: false, filled: false, examLocked: false }],
        })}
      >
        <CollectListPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '管理收集' }).getAttribute('href')).toBe('/d/schoolA/admin/collect');
    expect(screen.getByRole('link', { name: '去交文件' }).getAttribute('href')).toBe('/d/schoolA/collect/req1');
    listView.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('collect_detail.html', {
          _id: 'req1',
          title: '实验一',
          description: '',
          dueAt,
          status: 'published',
          member: true,
          submitted: false,
          maxFileBytes: 1024 * 1024,
          maxTotalBytes: 2 * 1024 * 1024,
          maxFiles: 2,
          examGate: { required: true, locked: true, examHref: '/d/schoolA/exam-mode/exam1', message: '请先考试' },
          slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1, nextAssignedName: '报告.pdf' }],
          currentFiles: [{ slotId: 's1', fileId: 'f1', originalName: 'a.pdf', size: 10 }],
        })}
      >
        <CollectDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '返回文件收集' }).getAttribute('href')).toBe('/d/schoolA/collect');
    expect(screen.getByRole('link', { name: '进度' }).getAttribute('href')).toBe('/d/schoolA/admin/collect/req1');
    expect(screen.getByRole('link', { name: '去考试' }).getAttribute('href')).toBe('/d/schoolA/exam-mode/exam1');
    expect(screen.getByRole('link', { name: '下载a.pdf' }).getAttribute('href')).toBe('/d/schoolA/collect/req1/file/f1');
  });

  it('preserves /d/schoolA/ in AdminCollectSigningPage links', () => {
    window.history.replaceState(null, '', '/d/schoolA/admin/collect/sign1/sign');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_collect_sign.html', {
          canEdit: true,
          schools: [{ id: 's1', name: '示例学校' }],
          groups: [],
          request: {
            id: 'sign1',
            title: '安全知情书',
            description: '',
            status: 'published',
            revision: 1,
            schoolId: 's1',
            groupIds: [],
            collaboratorUids: [],
            dueAt: '2026-12-30T00:00:00.000Z',
            publishedAt: '2026-12-01T00:00:00.000Z',
          },
          document: { fields: [], confirmed: true, name: 'doc.pdf' },
          signUrl: '/collect/sign1/sign',
          sourceUrl: null,
          fileBaseUrl: '/admin/collect/sign1/sign/file/',
          progress: {
            rows: [
              {
                studentRecordId: 'st1',
                uid: 7,
                studentId: '20240001',
                realName: '张三',
                groupIds: [],
                status: 'signed',
                signedAt: '2026-12-02T00:00:00.000Z',
                currentFileId: 'pdf1',
                resignAllowed: false,
              },
            ],
            files: [],
          },
        })}
      >
        <AdminCollectSigningPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '返回列表' }).getAttribute('href')).toBe('/d/schoolA/admin/collect');
    expect(screen.getByRole('link', { name: '打开签署页面' }).getAttribute('href')).toBe('/d/schoolA/collect/sign1/sign');
    const downloadLinks = screen.getAllByRole('link', { name: '下载 PDF' });
    expect(downloadLinks.length).toBeGreaterThan(0);
    for (const link of downloadLinks) {
      expect(link.getAttribute('href')).toBe('/d/schoolA/admin/collect/sign1/sign/file/pdf1');
    }
  });

  it('preserves /d/schoolA/ in CourseDetailPage links and forms', () => {
    window.history.replaceState(null, '', '/d/schoolA/course/507f1f77bcf86cd799439011');
    const courseId = '507f1f77bcf86cd799439011';
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('course_detail.html', {
          tdoc: { _id: courseId, docId: courseId, title: 'C 语言程序设计' },
          chapters: [
            {
              _id: 1,
              title: '第一章',
              content: '',
              pids: [1001],
              loosePids: [1001],
              completedPids: [],
              tids: ['hw1'],
              sections: [],
              videos: [],
              files: [],
              doneCount: 0,
              totalCount: 1,
              progress: 0,
            },
          ],
          pdict: { 1001: { pid: 'P1001', title: 'Hello' } },
          cdict: { hw1: { title: '小测一', rule: 'homework' } },
          canManage: true,
          canCreate: true,
          canCreateQuiz: true,
          canCreateCollect: true,
          collectRequests: [{ _id: 'col1', title: '实验报告', dueAt: '2026-12-30T00:00:00.000Z', status: 'published', chapterId: null }],
          canEnroll: true,
          canDownloadFiles: false,
          files: [],
          view: 'overview',
          courseMindmap: null,
        })}
      >
        <CourseDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '返回课程列表' }).getAttribute('href')).toBe('/d/schoolA/course');
    expect(screen.getByRole('link', { name: '编辑' }).getAttribute('href')).toBe(`/d/schoolA/course/${courseId}/edit?chapter=1`);
    expect(screen.getByRole('link', { name: '观看统计' }).getAttribute('href')).toBe(`/d/schoolA/course/${courseId}/videos`);
    expect(screen.getByRole('link', { name: /Hello/ }).getAttribute('href')).toContain('/d/schoolA/p/P1001?');
    expect(screen.getByRole('link', { name: /小测一/ }).getAttribute('href')).toBe('/d/schoolA/homework/hw1');
    expect(screen.getByRole('link', { name: /实验报告/ }).getAttribute('href')).toBe('/d/schoolA/admin/collect/col1');
    expect(screen.getByRole('link', { name: '创建小测' }).getAttribute('href')).toBe(`/d/schoolA/homework/create?fromCourse=${courseId}&chapter=1`);
    const enrollForm = screen.getByRole('button', { name: '报名' }).closest('form');
    expect(enrollForm?.getAttribute('action')).toBe(`/d/schoolA/course/${courseId}`);
  });

  it('preserves /d/schoolA/ in TeamBatchStudentPage form action and manage link', () => {
    window.history.replaceState(null, '', '/d/schoolA/teams/batch1');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('team_batch_detail.html', {
          batch: {
            batchId: 'batch1',
            name: '校赛组队',
            description: '',
            status: 'open',
            revision: 1,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          ownTeam: null,
          pendingInvites: [],
          users: {},
          capabilities: { canManage: true, canCreate: true, canInvite: false, canEditOwn: false, canLeave: false },
          directory: { rows: [], page: 1, pageCount: 1, total: 0, search: '' },
          manageUrl: '/teams/batch1/manage',
        })}
      >
        <TeamBatchStudentPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '管理批次' }).getAttribute('href')).toBe('/d/schoolA/teams/batch1/manage');
    const searchForm = screen.getByPlaceholderText('搜索队名').closest('form');
    expect(searchForm?.getAttribute('action')).toBe('/d/schoolA/teams/batch1');
  });

  it('preserves /d/schoolA/ in AdminDropboxPage download and delete endpoints', async () => {
    window.history.replaceState(null, '', '/d/schoolA/admin/dropbox');
    const bs = makeBootstrap('admin_dropbox.html', {
      files: [
        {
          _id: 'file1',
          originalName: 'pack.zip',
          size: 128,
          createdAt: '2026-12-10T00:00:00.000Z',
          expireAt: '2026-12-20T00:00:00.000Z',
          downloadUrl: '/admin/dropbox/file1',
        },
      ],
      canManage: true,
      maxFileBytes: 1024 * 1024,
      defaultExpireDays: 7,
    });
    bs.user.priv = PRIV.PRIV_EDIT_SYSTEM;
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const reloadSpy = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({
      ...window.location,
      pathname: '/d/schoolA/admin/dropbox',
      reload: reloadSpy,
    });

    render(
      <BootstrapProvider bootstrap={bs}>
        <AdminDropboxPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '下载' }).getAttribute('href')).toBe('/d/schoolA/admin/dropbox/file1');
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const confirmButtons = await screen.findAllByRole('button', { name: '删除' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/d/schoolA/admin/dropbox', expect.objectContaining({ method: 'POST' })));
  });

  it('derives ContestList label and route from setConfig.purpose before falling back to legacy rule (#57:T07-D-10)', () => {
    window.history.replaceState(null, '', '/d/schoolA/course/507f1f77bcf86cd799439011');
    const courseId = '507f1f77bcf86cd799439011';
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('course_detail.html', {
          tdoc: { _id: courseId, docId: courseId, title: '数据结构' },
          chapters: [
            {
              _id: 1,
              title: '第一章',
              content: '',
              pids: [],
              loosePids: [],
              completedPids: [],
              tids: ['set-hw', 'set-acm-hw', 'set-exam', 'set-contest'],
              sections: [],
              videos: [],
              files: [],
              doneCount: 0,
              totalCount: 0,
              progress: 100,
            },
          ],
          pdict: {},
          cdict: {
            'set-hw': { title: '第一周作业', rule: 'contest', setConfig: { purpose: 'homework' } },
            'set-acm-hw': { title: 'ACM 制练习作业', rule: 'acm', setConfig: { purpose: 'homework' } },
            'set-exam': { title: '期中统考', rule: 'contest', setConfig: { purpose: 'exam' } },
            'set-contest': { title: '校赛选拔', rule: 'contest', setConfig: { purpose: 'contest' } },
          },
          canManage: false,
          canCreate: false,
          canCreateQuiz: false,
          canCreateCollect: false,
          collectRequests: [],
          canEnroll: false,
          canDownloadFiles: true,
          files: [],
          view: 'overview',
          courseMindmap: null,
        })}
      >
        <CourseDetailPage />
      </BootstrapProvider>,
    );

    const hwLink = screen.getByRole('link', { name: /第一周作业/ });
    expect(hwLink.getAttribute('href')).toBe('/d/schoolA/homework/set-hw');
    expect(hwLink).toHaveTextContent('作业');

    const acmHwLink = screen.getByRole('link', { name: /ACM 制练习作业/ });
    expect(acmHwLink.getAttribute('href')).toBe('/d/schoolA/homework/set-acm-hw');
    expect(acmHwLink).toHaveTextContent('作业');

    const examLink = screen.getByRole('link', { name: /期中统考/ });
    expect(examLink.getAttribute('href')).toBe('/d/schoolA/contest/set-exam');
    expect(examLink).toHaveTextContent('考试');

    const contestLink = screen.getByRole('link', { name: /校赛选拔/ });
    expect(contestLink.getAttribute('href')).toBe('/d/schoolA/contest/set-contest');
    expect(contestLink).toHaveTextContent('比赛');
  });
});
