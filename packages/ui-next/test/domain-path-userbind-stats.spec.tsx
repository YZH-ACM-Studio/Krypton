// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModuleWorkspace } from '../src/components/management/module-workspace.tsx';
import {
  currentUserbindReturnTo,
  RenameEntityDialog,
  StudentRosterActions,
} from '../src/components/userbind/roster-admin-actions.tsx';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { PRIV } from '../src/lib/perms.ts';
import {
  AdminUserbindGroupDetailPage,
  AdminUserbindGroupsPage,
  AdminUserbindOverviewPage,
  AdminUserbindRequestsPage,
  AdminUserbindSchoolDetailPage,
  AdminUserbindSchoolsPage,
  AdminUserbindStudentsImportPage,
  AdminUserbindStudentsPage,
  AdminUserbindTokensPage,
  UserBindApplicationsPage,
  UserBindLandingPage,
  UserBindPage,
  UserBindSuccessPage,
} from '../src/pages/userbind/index.tsx';
import { AppShell } from '../src/router.tsx';

const originalMatchMedia = window.matchMedia;
const originalFetch = globalThis.fetch;

function makeBootstrap(templateName: string, data: unknown, overrides: {
  priv?: number;
  urls?: Partial<KryptonBootstrap['urls']>;
  userOverrides?: Partial<KryptonBootstrap['user']>;
} = {}): KryptonBootstrap {
  const priv = overrides.priv ?? PRIV.PRIV_EDIT_SYSTEM;
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-30T00:00:00.000Z',
    user: {
      id: 2,
      name: 'root',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv,
      role: priv > 0 ? 'root' : 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
      ...overrides.userOverrides,
    },
    domain: { id: 'lab', name: '实验室', bulletin: '', avatar: '' },
    urls: {
      home: '/d/lab/',
      problems: '/d/lab/p',
      contests: '/d/lab/contest',
      homework: '/d/lab/homework',
      training: '/d/lab/training',
      ranking: '/d/lab/ranking',
      discussions: '/d/lab/discuss',
      domains: '/domain',
      messages: '/d/lab/home/messages',
      login: '/d/lab/login',
      register: '/d/lab/register',
      logout: '/d/lab/logout',
      settings: '/d/lab/home/settings',
      security: '/d/lab/home/security',
      files: '/d/lab/file',
      records: '/d/lab/record',
      domainDashboard: '/d/lab/domain/dashboard',
      domainPermission: '/d/lab/domain/permission',
      manage: '/manage',
      status: '/manage/status',
      problemDetail: '/d/lab/p/{pid}',
      contestDetail: '/d/lab/contest/{tid}',
      homeworkDetail: '/d/lab/homework/{tid}',
      trainingDetail: '/d/lab/training/{tid}',
      discussionDetail: '/d/lab/discuss/{did}',
      discussionNode: '/d/lab/discuss/node/{name}',
      userDetail: '/d/lab/user/{UID}',
      recordDetail: '/d/lab/record/{rid}',
      ...overrides.urls,
    } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName, data },
  };
}

function renderWithLab(
  templateName: string,
  node: ReactElement,
  data: unknown,
  overrides: Parameters<typeof makeBootstrap>[2] = {},
) {
  return render(
    <BootstrapProvider bootstrap={makeBootstrap(templateName, data, overrides)}>
      {node}
    </BootstrapProvider>,
  );
}

beforeEach(() => {
  window.matchMedia = ((query: string) => {
    const minWidth = /^\(min-width:\s*(\d+)px\)$/.exec(query);
    return {
      matches: minWidth ? Number(minWidth[1]) <= 1366 : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    };
  }) as unknown as typeof window.matchMedia;
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ count: 0, docs: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  window.matchMedia = originalMatchMedia;
  globalThis.fetch = originalFetch;
});

describe('w4-08 domainPath preservation across ModuleWorkspace, AppShell, and Userbind', () => {
  it('prefixes ModuleWorkspace rail and tab links at render time while preserving nav literals', () => {
    window.history.replaceState(null, '', '/d/lab/admin/userbind/schools');
    renderWithLab(
      'schools.html',
      <ModuleWorkspace
        moduleTitle="用户绑定"
        title="学校"
        bypassPrivGate
        navItems={[
          { key: 'schools', label: '学校', href: '/admin/userbind/schools', templateNames: ['schools.html'] },
          { key: 'groups', label: '班级与队伍', href: '/admin/userbind/groups', templateNames: ['groups.html'] },
        ]}
      >
        <div>body</div>
      </ModuleWorkspace>,
      {},
    );
    expect(screen.getByRole('tab', { name: '学校' })).toHaveAttribute('href', '/d/lab/admin/userbind/schools');
    expect(screen.getByRole('tab', { name: '班级与队伍' })).toHaveAttribute('href', '/d/lab/admin/userbind/groups');
    const railLinks = screen.getAllByRole('link', { name: '班级与队伍' });
    expect(railLinks.some((el) => el.getAttribute('href') === '/d/lab/admin/userbind/groups')).toBe(true);
  });

  it('prefixes DefaultAppShell impersonation return form and force-bind link under /d/:domainId/', async () => {
    window.history.replaceState(null, '', '/d/lab/');
    renderWithLab(
      'main.html',
      <AppShell />,
      {},
      {
        userOverrides: {
          bindRequired: true,
          impersonation: {
            actorUid: 2,
            actorName: 'root',
            targetUid: 9,
            targetName: 'stu',
            startedAt: '2026-12-30T00:00:00.000Z',
          },
        },
      },
    );
    const returnBtn = await screen.findByRole('button', { name: '返回原账号' });
    expect(returnBtn.closest('form')?.getAttribute('action')).toBe('/d/lab/admin/accounts/return');
    expect(screen.getByRole('link', { name: '去绑定' })).toHaveAttribute('href', '/d/lab/userbind');
  });

  it('prefixes currentUserbindReturnTo, StudentRosterActions, EditStudentDialog, and RenameEntityDialog', () => {
    window.history.replaceState(null, '', '/d/lab/admin/userbind/students?q=alice');
    expect(currentUserbindReturnTo('/admin/userbind/students')).toBe('/d/lab/admin/userbind/students?q=alice');

    window.history.replaceState(null, '', '/d/lab/other');
    expect(currentUserbindReturnTo('/admin/userbind/students')).toBe('/d/lab/admin/userbind/students');

    window.history.replaceState(null, '', '/d/lab/admin/userbind/students?q=alice');
    render(
      <>
        <StudentRosterActions
          student={{ _id: 's1', studentId: '2026001', realName: '张三', boundUserId: null }}
          returnTo={currentUserbindReturnTo('/admin/userbind/students')}
        />
        <StudentRosterActions
          student={{ _id: 's2', studentId: '2026002', realName: '李四', boundUserId: 12 }}
          returnTo={currentUserbindReturnTo('/admin/userbind/students')}
        />
        <RenameEntityDialog
          open
          onClose={() => undefined}
          title="重命名学校"
          action="/admin/userbind/schools"
          hidden={{ schoolId: 'sch-1' }}
          currentName="实验学院"
          fieldLabel="学校名称"
        />
      </>,
    );

    expect(screen.getByRole('button', { name: '单人令牌' }).closest('form')?.getAttribute('action')).toBe('/d/lab/admin/userbind/students');
    expect(screen.getByRole('button', { name: '删除' }).closest('form')?.getAttribute('action')).toBe('/d/lab/admin/userbind/students');
    expect(screen.getByRole('button', { name: '解绑' }).closest('form')?.getAttribute('action')).toBe('/d/lab/admin/userbind/students');

    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!);
    expect(screen.getByRole('heading', { name: '编辑学生记录' }).closest('[role="dialog"]')?.querySelector('form')?.getAttribute('action'))
      .toBe('/d/lab/admin/userbind/students');

    const renameForm = screen.getByRole('heading', { name: '重命名学校' }).closest('[role="dialog"]')?.querySelector('form');
    expect(renameForm?.getAttribute('action')).toBe('/d/lab/admin/userbind/schools');
  });

  it('preserves /d/:domainId/ across AdminUserbind Overview, Schools, SchoolDetail, Groups, and GroupDetail', () => {
    window.history.replaceState(null, '', '/d/lab/admin/userbind/schools');
    renderWithLab('admin_userbind_overview.html', <AdminUserbindOverviewPage />, {
      schoolCount: 1,
      groupCount: 2,
      studentCount: 3,
      pendingRequests: 4,
    });
    expect(screen.getByRole('link', { name: /学校\s*1/ })).toHaveAttribute('href', '/d/lab/admin/userbind/schools');
    expect(screen.getByRole('link', { name: /待审申请\s*4/ })).toHaveAttribute('href', '/d/lab/admin/userbind/requests');

    cleanup();
    renderWithLab('admin_userbind_schools.html', <AdminUserbindSchoolsPage />, {
      schools: [{ _id: 'sch-1', name: '实验学院', createdAt: '2026-12-01T00:00:00.000Z' }],
    });
    expect(screen.getByRole('link', { name: '实验学院' })).toHaveAttribute('href', '/d/lab/admin/userbind/schools/sch-1');
    expect(screen.getByRole('link', { name: '查看' })).toHaveAttribute('href', '/d/lab/admin/userbind/schools/sch-1');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/admin/userbind/schools/sch-1?tab=links');
    renderWithLab('admin_userbind_school_detail.html', <AdminUserbindSchoolDetailPage />, {
      school: { _id: 'sch-1', name: '实验学院' },
      staff: [],
      groups: [],
      groupTotal: 0,
      groupPage: 1,
      groupLimit: 20,
      groupQuery: '',
      students: [],
      studentTotal: 0,
      studentPage: 1,
      studentLimit: 50,
      studentQuery: '',
      schoolTokens: [{ _id: 'tok-s', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null }],
      importSearchResults: [],
      importQ: '',
      tab: 'links',
      importReport: null,
    });
    expect(screen.getByRole('tab', { name: /学生\s*0/ })).toHaveAttribute('href', '/d/lab/admin/userbind/schools/sch-1?tab=students');
    expect(screen.getByRole('tab', { name: /用户组\s*0/ })).toHaveAttribute('href', '/d/lab/admin/userbind/schools/sch-1?tab=groups');
    expect(document.body.textContent).toContain(`${window.location.origin}/d/lab/bind/tok-s`);
    expect(screen.getByRole('button', { name: '撤销' }).closest('form')?.getAttribute('action')).toBe('/d/lab/admin/userbind/tokens');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/admin/userbind/groups');
    renderWithLab('admin_userbind_groups.html', <AdminUserbindGroupsPage />, {
      schools: [{ _id: 'sch-1', name: '实验学院' }],
      groups: [
        { _id: 'g-1', name: '一班', schoolId: 'sch-1', ownerUid: null, ownerName: null, teacherAttachable: false },
      ],
    });
    expect(screen.getByRole('link', { name: '查看' })).toHaveAttribute('href', '/d/lab/admin/userbind/groups/g-1');
    expect(screen.getByRole('button', { name: '归档' }).closest('form')?.getAttribute('action')).toBe('/d/lab/admin/userbind/groups');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/admin/userbind/groups/g-1?tab=members');
    renderWithLab('admin_userbind_group_detail.html', <AdminUserbindGroupDetailPage />, {
      group: { _id: 'g-1', name: '一班', ownerUid: null, ownerName: null, teacherAttachable: false },
      school: { _id: 'sch-1', name: '实验学院' },
      members: [
        {
          _id: 'm1',
          studentId: '2026001',
          realName: '张三',
          boundUserId: 18,
          boundUser: { _id: 18, uname: 'zs', studentId: '2026001', realName: '张三' },
        },
      ],
      memberTotal: 60,
      page: 1,
      membersLimit: 50,
      unboundMemberCount: 0,
      groupTokens: [],
      searchResults: [],
      q: '',
      importReport: null,
      tab: 'members',
    });
    expect(screen.getByRole('link', { name: 'UID 18' })).toHaveAttribute('href', '/d/lab/user/18');
    expect(screen.getByRole('link', { name: '2' })).toHaveAttribute('href', '/d/lab/admin/userbind/groups/g-1?tab=members&page=2');
  });

  it('preserves /d/:domainId/ across Students, Import, Tokens, Requests, and Student Self-Bind pages', () => {
    window.history.replaceState(null, '', '/d/lab/admin/userbind/students');
    renderWithLab('admin_userbind_students.html', <AdminUserbindStudentsPage />, {
      students: [],
      total: 0,
      page: 1,
      pageSize: 50,
      schools: [{ _id: 'sch-1', name: '实验学院' }],
      filterSchoolId: null,
      filterGroupId: null,
      q: null,
    });
    expect(screen.getByRole('button', { name: '筛选' }).closest('form')?.getAttribute('action')).toBe('/d/lab/admin/userbind/students');
    expect(screen.getByRole('link', { name: '清空' })).toHaveAttribute('href', '/d/lab/admin/userbind/students');
    expect(screen.getByRole('link', { name: '清空筛选' })).toHaveAttribute('href', '/d/lab/admin/userbind/students');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/admin/userbind/students/import');
    renderWithLab('admin_userbind_students_import.html', <AdminUserbindStudentsImportPage />, {
      schools: [{ _id: 'sch-1', name: '实验学院' }],
      groups: [],
      report: null,
      preflightInvalid: null,
      targetKind: 'school',
    });
    expect(screen.getByRole('button', { name: '开始导入' }).closest('form')?.getAttribute('action'))
      .toBe('/d/lab/admin/userbind/students/import');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/admin/userbind/tokens');
    renderWithLab('admin_userbind_tokens.html', <AdminUserbindTokensPage />, {
      tokens: [{
        _id: 'tok-1',
        kind: 'school',
        createdAt: '2026-12-01T00:00:00.000Z',
        expiresAt: null,
        used: false,
        usedBy: null,
        targetLabel: '实验学院',
      }],
      kind: 'school',
      unusedOnly: true,
      page: 1,
      pageCount: 2,
      total: 40,
    });
    const tokUrl = `${window.location.origin}/d/lab/bind/tok-1`;
    expect(screen.getByRole('link', { name: tokUrl })).toHaveAttribute('href', tokUrl);
    expect(screen.getByRole('tab', { name: '全部' })).toHaveAttribute('href', '/d/lab/admin/userbind/tokens?unusedOnly=1');
    expect(screen.getByRole('link', { name: '2' })).toHaveAttribute('href', '/d/lab/admin/userbind/tokens?kind=school&unusedOnly=1&page=2');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/admin/userbind/requests?status=pending');
    renderWithLab('admin_userbind_requests.html', <AdminUserbindRequestsPage />, {
      requests: [{
        _id: 'req-1',
        userId: 7,
        studentIdInput: '2026001',
        realNameInput: '张三',
        schoolId: 'sch-1',
        status: 'pending',
        createdAt: '2026-12-01T00:00:00.000Z',
        claimTempUserId: null,
        rejectReason: null,
        sourceTokenId: null,
        targetUserGroupId: null,
        approvalIssue: { kind: 'occupied', studentRecordId: 'rec-1', rosterRealName: '张三', boundUserId: 99 },
      }],
      total: 31,
      page: 1,
      pageSize: 30,
      status: 'pending',
      schoolMap: { 'sch-1': '实验学院' },
    });
    expect(screen.getByRole('tab', { name: '已通过' })).toHaveAttribute('href', '/d/lab/admin/userbind/requests?status=approved');
    expect(screen.getByRole('link', { name: '学生记录' })).toHaveAttribute('href', '/d/lab/admin/userbind/students?q=2026001&schoolId=sch-1');
    expect(screen.getByRole('link', { name: '2' })).toHaveAttribute('href', '/d/lab/admin/userbind/requests?status=pending&page=2');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/userbind');
    renderWithLab('user_bind.html', <UserBindPage />, {
      schools: [{ _id: 'sch-1', name: '实验学院' }],
      alreadyBound: false,
      currentStudentId: null,
      currentRealName: null,
      hasPending: true,
    });
    expect(screen.getByRole('link', { name: '我的申请' })).toHaveAttribute('href', '/d/lab/userbind/applications');
    expect(screen.getByRole('link', { name: /查看我的申请记录/ })).toHaveAttribute('href', '/d/lab/userbind/applications');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/userbind/applications');
    renderWithLab('user_bind_applications.html', <UserBindApplicationsPage />, {
      requests: [],
      schoolMap: {},
      groupMap: {},
      alreadyBound: false,
      currentStudentId: null,
      currentRealName: null,
    });
    expect(screen.getByRole('link', { name: '提交新申请' })).toHaveAttribute('href', '/d/lab/userbind');
    expect(screen.getByRole('link', { name: '现在去申请' })).toHaveAttribute('href', '/d/lab/userbind');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/bind/tok-login');
    renderWithLab('user_bind_landing.html', <UserBindLandingPage />, {
      token: 'tok-login',
      signedIn: false,
      kind: 'student',
      student: { _id: 'rec-1', studentId: '2026001', realName: '张三', boundUserId: null },
      school: { _id: 'sch-1', name: '实验学院' },
      inviter: null,
      tokenInfo: { createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, used: false },
    });
    expect(screen.getByRole('link', { name: '登录后绑定' }))
      .toHaveAttribute('href', '/d/lab/login?redirect=%2Fd%2Flab%2Fbind%2Ftok-login');

    cleanup();
    renderWithLab('user_bind_landing.html', <UserBindLandingPage />, {
      token: 'tok-school',
      signedIn: false,
      kind: 'school',
      school: { _id: 'sch-1', name: '实验学院' },
      inviter: null,
      tokenInfo: { createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null },
    });
    expect(screen.getByRole('link', { name: '登录后继续' }))
      .toHaveAttribute('href', '/d/lab/login?redirect=%2Fd%2Flab%2Fbind%2Ftok-school');

    cleanup();
    renderWithLab('user_bind_success.html', <UserBindSuccessPage />, {
      studentRecord: { studentId: '2026001', realName: '张三' },
      school: { name: '实验学院' },
    });
    expect(screen.getByRole('link', { name: '前往首页' })).toHaveAttribute('href', '/d/lab/');
  });
});
