import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { PageResolver } from '../src/pages/resolver.tsx';
import { AdminUserbindClasssigninPage } from '../src/pages/userbind/classsignin-panel.tsx';
import {
  AdminUserbindGroupDetailPage,
  AdminUserbindGroupsPage,
  AdminUserbindSchoolDetailPage,
  AdminUserbindStudentsImportPage,
  AdminUserbindStudentsPage,
  UserBindPage,
} from '../src/pages/userbind/index.tsx';
import { TeacherUserGroupDetailPage, TeacherUserGroupsPage } from '../src/pages/userbind/teacher-groups.tsx';
import { expectExplicitButtonVariants, expectGateClean } from './design/helpers.ts';

function makeBootstrap(templateName: string, data: unknown, priv = 1): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-14T00:00:00.000Z',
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
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName, data },
  };
}

function renderWithBootstrap(templateName: string, node: ReactElement, data: unknown, priv = 1) {
  return render(
    <BootstrapProvider bootstrap={makeBootstrap(templateName, data, priv)}>
      {node}
    </BootstrapProvider>,
  );
}

function formOf(element: HTMLElement): HTMLFormElement {
  const form = element.closest('form');
  if (!(form instanceof HTMLFormElement)) {
    throw new TypeError('Expected element to be inside a <form>');
  }
  return form;
}

function hiddenValue(form: HTMLFormElement, name: string): string | null {
  const inputs = [...form.querySelectorAll('input[type="hidden"]')];
  const matched = inputs.find((node): node is HTMLInputElement => node instanceof HTMLInputElement && node.name === name);
  return matched ? matched.value : null;
}

function baseClassSigninOverview(overrides: Record<string, unknown> = {}) {
  return {
    config: {
      mode: 'disabled',
      pushEnabled: false,
      baseUrl: '',
      hasPullToken: false,
      hasPushToken: false,
      sourceInstanceId: '',
      epoch: '',
      tlsSpkiSha256: '',
      pollIntervalSeconds: 60,
    },
    summary: {
      mode: 'disabled',
      pushEnabled: false,
      configured: false,
      sourceInstanceId: null,
      epoch: null,
      lastPulledAt: null,
      lastFullyAppliedAt: null,
      lastPushedAt: null,
      consecutiveFailures: 0,
      healthy: true,
      lastError: null,
      mappedSchoolCount: 0,
      enabledSchoolCount: 0,
      openConflictCount: 0,
      syncedStudentCount: 0,
      syncedGroupCount: 0,
      pendingPushGroupCount: 0,
      failedPushGroupCount: 0,
      shadowReport: null,
    },
    syncRunning: false,
    schools: [
      { _id: 'school-1', name: '中国民航大学' },
      { _id: 'school-2', name: '测试学院' },
    ],
    mappings: [],
    conflicts: [],
    conflictTotal: 0,
    conflictPage: 1,
    conflictPageSize: 30,
    conflictStatus: 'all',
    conflictSchoolId: null,
    candidateUserMap: {},
    syncState: null,
    shadowReport: null,
    tombstones: [],
    ...overrides,
  };
}

describe('classsignin design gate & route resolution', () => {
  it('keeps classsignin-panel, userbind/index, and teacher-groups clean under design gate and button variant checks', () => {
    const files = [
      'src/pages/userbind/classsignin-panel.tsx',
      'src/pages/userbind/index.tsx',
      'src/pages/userbind/teacher-groups.tsx',
    ];
    expectGateClean(files);
    expectExplicitButtonVariants(files);
  });

  it('resolves admin_userbind_classsignin.html through PageResolver', async () => {
    renderWithBootstrap('admin_userbind_classsignin.html', <PageResolver />, baseClassSigninOverview());
    expect(await screen.findByRole('heading', { name: /签到同步/ })).toBeInTheDocument();
  });
});

describe('adminUserbindClasssigninPage', () => {
  it('renders disabled mode with disabled sync/push triggers and saves config fields including pushEnabled switch', async () => {
    const user = userEvent.setup();
    renderWithBootstrap('admin_userbind_classsignin.html', <AdminUserbindClasssigninPage />, baseClassSigninOverview());

    expect(screen.getByText('已停用 (disabled)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即同步' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '立即推送本地组' })).toBeDisabled();

    const saveBtn = screen.getByRole('button', { name: '保存同步配置' });
    const configForm = formOf(saveBtn);
    expect(hiddenValue(configForm, 'operation')).toBe('saveConfig');
    expect(hiddenValue(configForm, 'pushEnabled')).toBe('false');

    const pushSwitch = screen.getByRole('switch', { name: '开启本地组推送到签到系统' });
    expect(pushSwitch).not.toBeChecked();
    await user.click(pushSwitch);
    expect(pushSwitch).toBeChecked();
    expect(hiddenValue(configForm, 'pushEnabled')).toBe('true');

    expect(screen.getByLabelText('签到系统基础地址 (baseUrl)')).toHaveAttribute('name', 'baseUrl');
    expect(screen.getByLabelText('后台轮询间隔（秒）')).toHaveAttribute('name', 'pollIntervalSeconds');
    expect(screen.getByLabelText(/Pull Bearer Token/)).toHaveAttribute('name', 'pullToken');
    expect(screen.getByLabelText(/Push Bearer Token/)).toHaveAttribute('name', 'pushToken');
  });

  it('renders shadow mode and shadow reconciliation report card', () => {
    const overview = baseClassSigninOverview({
      config: {
        mode: 'shadow',
        pushEnabled: false,
        baseUrl: 'https://signin.example.edu.cn',
        hasPullToken: true,
        hasPushToken: false,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        tlsSpkiSha256: 'abc123',
        pollIntervalSeconds: 30,
      },
      summary: {
        mode: 'shadow',
        pushEnabled: false,
        configured: true,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        lastPulledAt: '2026-12-14T04:00:00.000Z',
        lastFullyAppliedAt: null,
        lastPushedAt: null,
        consecutiveFailures: 0,
        healthy: true,
        lastError: null,
        mappedSchoolCount: 1,
        enabledSchoolCount: 1,
        openConflictCount: 0,
        syncedStudentCount: 0,
        syncedGroupCount: 0,
        pendingPushGroupCount: 0,
        failedPushGroupCount: 0,
        shadowReport: null,
      },
      shadowReport: {
        generatedAt: '2026-12-14T04:01:00.000Z',
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        schoolCount: 1,
        willCreateStudents: [
          {
            schoolId: 'school-1',
            sourceSchoolId: 'src-s1',
            sourceStudentId: 'stu-1',
            studentId: '20240001',
            realName: '张三',
          },
        ],
        willAutoBind: [
          {
            schoolId: 'school-1',
            sourceStudentId: 'stu-2',
            studentId: '20240002',
            realName: '李四',
            uid: 102,
          },
        ],
        willUpdateProfiles: [
          {
            schoolId: 'school-1',
            studentRecordId: 'rec-1',
            sourceStudentId: 'stu-3',
            fromStudentId: '20240003',
            toStudentId: '20240003',
            fromRealName: '旧名',
            toRealName: '王五',
            boundUserId: null,
          },
        ],
        conflicts: [
          {
            kind: 'name_mismatch_bound',
            schoolId: 'school-1',
            sourceSchoolId: 'src-s1',
            sourceStudentId: 'stu-4',
            studentId: '20240004',
            realName: '赵六',
            reason: '同学号已绑定学生姓名为 "赵旧"，与签到 "赵六" 不符',
            candidateUids: [],
          },
        ],
        unmatchedLegacyCount: 3,
        willUpsertGroups: [
          {
            schoolId: 'school-1',
            sourceKind: 'cohort',
            sourceId: 'course-1',
            name: '程序设计基础（2026秋）',
            action: 'create',
            memberCount: 45,
            courseName: '程序设计基础',
            semester: '2026秋',
          },
        ],
        willArchiveGroups: [],
      },
    });

    renderWithBootstrap('admin_userbind_classsignin.html', <AdminUserbindClasssigninPage />, overview);

    expect(screen.getByText('Shadow 演练')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即同步' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '立即推送本地组' })).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'Shadow 预览对账报告' })).toBeInTheDocument();
    expect(screen.getByText(/未匹配存量学生：3/)).toBeInTheDocument();
    expect(screen.getByText('程序设计基础（2026秋）')).toBeInTheDocument();
    expect(screen.getByText('程序设计基础 · 2026秋')).toBeInTheDocument();
    expect(screen.getByText('20240004')).toBeInTheDocument();
    expect(screen.getByText('20240003 · 旧名')).toBeInTheDocument();
    expect(screen.getByText('20240003 · 王五')).toBeInTheDocument();
  });

  it('renders enabled mode with mappings, health alerts, tombstones, and conflict resolution actions', () => {
    const overview = baseClassSigninOverview({
      config: {
        mode: 'enabled',
        pushEnabled: true,
        baseUrl: 'https://signin.example.edu.cn',
        hasPullToken: true,
        hasPushToken: true,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        tlsSpkiSha256: '',
        pollIntervalSeconds: 60,
      },
      summary: {
        mode: 'enabled',
        pushEnabled: true,
        configured: true,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        lastPulledAt: '2026-12-14T04:00:00.000Z',
        lastFullyAppliedAt: '2026-12-14T04:01:00.000Z',
        lastPushedAt: '2026-12-14T04:02:00.000Z',
        consecutiveFailures: 2,
        healthy: false,
        lastError: {
          code: 'upstream_timeout',
          message: 'Upstream request timed out',
          stage: 'pull',
          at: '2026-12-14T04:03:00.000Z',
          retryable: true,
        },
        mappedSchoolCount: 1,
        enabledSchoolCount: 1,
        openConflictCount: 1,
        syncedStudentCount: 120,
        syncedGroupCount: 6,
        pendingPushGroupCount: 1,
        failedPushGroupCount: 1,
        shadowReport: null,
      },
      mappings: [
        {
          _id: 'map-1',
          sourceInstanceId: '11111111-1111-4111-8111-111111111111',
          sourceSchoolId: '33333333-3333-4333-8333-333333333333',
          sourceSchoolName: '签到民航学院',
          localSchoolId: 'school-1',
          localSchoolName: '中国民航大学',
          enabled: true,
        },
      ],
      conflicts: [
        {
          _id: 'conf-1',
          sourceInstanceId: '11111111-1111-4111-8111-111111111111',
          sourceSchoolId: '33333333-3333-4333-8333-333333333333',
          localSchoolId: 'school-1',
          localSchoolName: '中国民航大学',
          sourceStudentId: 'src-stu-1',
          sourceStudentNumber: '20240010',
          sourceRealName: '钱七',
          kind: 'ambiguous_oj_users',
          reason: '存在多个同姓名同学号的 OJ 账号 (101, 102)',
          status: 'open',
          existingStudentRecordId: 'rec-10',
          existingStudentId: '20240010',
          existingRealName: '钱七',
          existingBoundUserId: null,
          candidateUserIds: [101, 102],
          resolvedAction: null,
          resolvedBy: null,
          resolvedAt: null,
          createdAt: '2026-12-14T03:00:00.000Z',
        },
      ],
      conflictTotal: 35,
      conflictPage: 1,
      conflictPageSize: 30,
      conflictStatus: 'open',
      candidateUserMap: {
        101: { _id: 101, uname: 'qianqi_a' },
        102: { _id: 102, uname: 'qianqi_b' },
      },
      tombstones: [
        {
          _id: 'tomb-1',
          schoolId: 'school-1',
          externalGroupId: 'grp-old',
          name: '已删竞赛队',
          revision: 3,
          lastSyncedRevision: 2,
          status: 'failed',
          lastError: 'push rejected',
        },
      ],
    });

    renderWithBootstrap('admin_userbind_classsignin.html', <AdminUserbindClasssigninPage />, overview);

    expect(screen.getByText('已启用 (enabled)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '立即同步' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '立即推送本地组' })).toBeEnabled();
    expect(screen.getByText(/最近同步异常（pull · upstream_timeout）/)).toBeInTheDocument();
    expect(screen.getByText(/连续失败 2 次/)).toBeInTheDocument();
    expect(screen.getByText('需要关注')).toBeInTheDocument();
    expect(screen.getByText('已删竞赛队')).toBeInTheDocument();
    expect(screen.getByText('push rejected')).toBeInTheDocument();

    const mappingTable = screen.getByRole('table', { name: '学校映射列表' });
    expect(within(mappingTable).getByText('签到民航学院')).toBeInTheDocument();
    const toggleBtn = within(mappingTable).getByRole('button', { name: '停用' });
    expect(hiddenValue(formOf(toggleBtn), 'operation')).toBe('toggleMapping');
    expect(hiddenValue(formOf(toggleBtn), 'enabled')).toBe('false');
    const delBtn = within(mappingTable).getByRole('button', { name: '删除' });
    expect(hiddenValue(formOf(delBtn), 'operation')).toBe('deleteMapping');

    const bind101 = screen.getByRole('button', { name: '绑定到 qianqi_a (UID 101)' });
    expect(hiddenValue(formOf(bind101), 'operation')).toBe('resolveConflict');
    expect(hiddenValue(formOf(bind101), 'conflictId')).toBe('conf-1');
    expect(hiddenValue(formOf(bind101), 'action')).toBe('bind_uid');
    expect(hiddenValue(formOf(bind101), 'targetUid')).toBe('101');

    const acceptBtn = screen.getByRole('button', { name: '采用签到资料' });
    expect(hiddenValue(formOf(acceptBtn), 'action')).toBe('accept_classsignin');
    const keepUnboundBtn = screen.getByRole('button', { name: '暂保持未绑定' });
    expect(hiddenValue(formOf(keepUnboundBtn), 'action')).toBe('keep_unbound');
    const keepLocalBtn = screen.getByRole('button', { name: '保留本地记录' });
    expect(hiddenValue(formOf(keepLocalBtn), 'action')).toBe('keep_local');
    const dismissBtn = screen.getByRole('button', { name: '忽略' });
    expect(hiddenValue(formOf(dismissBtn), 'action')).toBe('dismiss');
  });

  it('renders resolved conflicts, pagination, and upsertMapping form contracts', async () => {
    const user = userEvent.setup();
    const overview = baseClassSigninOverview({
      config: {
        mode: 'enabled',
        pushEnabled: false,
        baseUrl: 'https://signin.example.edu.cn',
        hasPullToken: true,
        hasPushToken: false,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '',
        tlsSpkiSha256: '',
        pollIntervalSeconds: 60,
      },
      summary: {
        mode: 'enabled',
        pushEnabled: false,
        configured: true,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: null,
        lastPulledAt: null,
        lastFullyAppliedAt: null,
        lastPushedAt: null,
        consecutiveFailures: 0,
        healthy: true,
        lastError: null,
        mappedSchoolCount: 0,
        enabledSchoolCount: 0,
        openConflictCount: 0,
        syncedStudentCount: 0,
        syncedGroupCount: 0,
        pendingPushGroupCount: 0,
        failedPushGroupCount: 0,
        shadowReport: null,
      },
      conflicts: [
        {
          _id: 'conf-resolved',
          sourceInstanceId: '11111111-1111-4111-8111-111111111111',
          sourceSchoolId: '33333333-3333-4333-8333-333333333333',
          localSchoolId: 'school-1',
          localSchoolName: '中国民航大学',
          sourceStudentId: 'src-stu-2',
          sourceStudentNumber: '20240020',
          sourceRealName: '孙八',
          kind: 'oj_user_already_bound',
          reason: '已处理',
          status: 'resolved',
          existingStudentRecordId: null,
          existingStudentId: null,
          existingRealName: null,
          existingBoundUserId: null,
          candidateUserIds: [],
          resolvedAction: 'bind_uid:205',
          resolvedBy: 2,
          resolvedAt: '2026-12-14T04:10:00.000Z',
          createdAt: '2026-12-14T03:00:00.000Z',
        },
      ],
      conflictTotal: 61,
      conflictPage: 1,
      conflictPageSize: 30,
      conflictStatus: 'resolved',
    });

    renderWithBootstrap('admin_userbind_classsignin.html', <AdminUserbindClasssigninPage />, overview);

    expect(screen.getAllByText('已解决').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('处理结果：bind_uid:205')).toBeInTheDocument();
    expect(screen.getByText('处理人 UID 2')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '2' })).toHaveAttribute('href', '/admin/userbind/classsignin?status=resolved&page=2');

    const upsertBtn = screen.getByRole('button', { name: '添加 / 更新学校映射' });
    const upsertForm = formOf(upsertBtn);
    expect(hiddenValue(upsertForm, 'operation')).toBe('upsertMapping');
    expect(hiddenValue(upsertForm, 'enabled')).toBe('true');
    const mappingSwitch = screen.getByRole('switch', { name: '映射启用状态' });
    await user.click(mappingSwitch);
    expect(hiddenValue(upsertForm, 'enabled')).toBe('false');
  });
});

describe('admin userbind groups, students, and student self-bind pages', () => {
  it('distinguishes readonly ClassSignin groups, copy action, and push status badges on AdminUserbindGroupsPage', () => {
    renderWithBootstrap('admin_userbind_groups.html', <AdminUserbindGroupsPage />, {
      schools: [{ _id: 'school-1', name: '中国民航大学' }],
      syncedSchoolIds: ['school-1'],
      classsigninPushEnabled: true,
      groups: [
        {
          _id: 'g-readonly',
          name: '数据结构-2026秋',
          schoolId: 'school-1',
          ownerUid: null,
          ownerName: null,
          teacherAttachable: true,
          origin: 'classsignin',
          readonly: true,
          sourceBinding: {
            sourceKind: 'cohort',
            courseName: '数据结构',
            semester: '2026秋',
          },
        },
        {
          _id: 'g-local-synced',
          name: 'ACM校队',
          schoolId: 'school-1',
          ownerUid: null,
          ownerName: null,
          teacherAttachable: false,
          origin: 'local',
          readonly: false,
          lastSyncStatus: 'synced',
          lastSyncSkippedLocalCount: 2,
        },
        {
          _id: 'g-local-failed',
          name: '张老师算法班',
          schoolId: 'school-1',
          ownerUid: 12,
          ownerName: '张老师',
          teacherAttachable: false,
          origin: 'local',
          readonly: false,
          syncToClassSignin: true,
          lastSyncStatus: 'failed',
          lastSyncError: 'HTTP 502',
        },
      ],
    });

    const readonlyRow = screen.getByRole('row', { name: /数据结构-2026秋/ });
    expect(within(readonlyRow).getByText('来自签到 · 只读')).toBeInTheDocument();
    expect(within(readonlyRow).getByText('数据结构 · 2026秋')).toBeInTheDocument();
    const copyBtn = within(readonlyRow).getByRole('button', { name: '复制为本地组' });
    expect(hiddenValue(formOf(copyBtn), 'operation')).toBe('copyToLocal');
    expect(hiddenValue(formOf(copyBtn), 'groupId')).toBe('g-readonly');
    expect(within(readonlyRow).queryByRole('button', { name: '重命名' })).not.toBeInTheDocument();
    expect(within(readonlyRow).queryByRole('button', { name: '归档' })).not.toBeInTheDocument();

    const syncedLocalRow = screen.getByRole('row', { name: /ACM校队/ });
    expect(within(syncedLocalRow).getByText('已同步')).toBeInTheDocument();
    expect(within(syncedLocalRow).getByText('跳过本地 2 人')).toBeInTheDocument();

    const failedLocalRow = screen.getByRole('row', { name: /张老师算法班/ });
    expect(within(failedLocalRow).getByText('失败')).toBeInTheDocument();
  });

  it('hides edit/add/remove/invite controls on readonly AdminUserbindGroupDetailPage and offers copyToLocal', () => {
    renderWithBootstrap('admin_userbind_group_detail.html', <AdminUserbindGroupDetailPage />, {
      group: {
        _id: 'g-readonly',
        name: '数据结构-2026秋',
        ownerUid: null,
        ownerName: null,
        teacherAttachable: true,
        origin: 'classsignin',
        readonly: true,
        sourceBinding: {
          sourceKind: 'cohort',
          courseName: '数据结构',
          semester: '2026秋',
        },
      },
      school: { _id: 'school-1', name: '中国民航大学' },
      members: [
        {
          _id: 'rec-1',
          studentId: '20240001',
          realName: '张三',
          boundUserId: 101,
          boundUser: { _id: 101, uname: 'zhangsan', studentId: '20240001', realName: '张三' },
          sourceBinding: { sourceSystem: 'classsignin' },
        },
      ],
      memberTotal: 1,
      page: 1,
      membersLimit: 50,
      unboundMemberCount: 0,
      groupTokens: [],
      searchResults: [],
      q: '',
      importReport: null,
      tab: 'members',
      classsigninSynced: true,
      classsigninPushEnabled: true,
    });

    expect(screen.getByText('来自签到 · 只读')).toBeInTheDocument();
    expect(screen.getByText('来自签到 · 只读用户组')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制为本地组' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重命名' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '添加人员' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '移出' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '解绑' })).toBeInTheDocument();
  });

  it('shows roster maintenance banner and locks synced student edit/delete on AdminUserbindStudentsPage', () => {
    renderWithBootstrap('admin_userbind_students.html', <AdminUserbindStudentsPage />, {
      students: [
        {
          _id: 'rec-synced-bound',
          studentId: '20240001',
          realName: '张三',
          boundUserId: 101,
          schoolId: 'school-1',
          sourceBinding: { sourceSystem: 'classsignin' },
        },
        {
          _id: 'rec-local',
          studentId: '20240099',
          realName: '本地生',
          boundUserId: null,
          schoolId: 'school-2',
        },
      ],
      total: 2,
      page: 1,
      pageSize: 50,
      schools: [
        { _id: 'school-1', name: '中国民航大学' },
        { _id: 'school-2', name: '未同步学校' },
      ],
      filterSchoolId: 'school-1',
      filterGroupId: null,
      q: '',
      syncedSchoolIds: ['school-1'],
    });

    expect(screen.getByText('名册由签到系统同步维护')).toBeInTheDocument();

    const syncedRow = screen.getByRole('row', { name: /20240001/ });
    expect(within(syncedRow).getByText('签到同步 · 只读')).toBeInTheDocument();
    expect(within(syncedRow).getByRole('button', { name: '解绑' })).toBeInTheDocument();
    expect(within(syncedRow).queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
    expect(within(syncedRow).queryByRole('button', { name: '删除' })).not.toBeInTheDocument();

    const localRow = screen.getByRole('row', { name: /20240099/ });
    expect(within(localRow).getByRole('button', { name: '编辑' })).toBeInTheDocument();
    expect(within(localRow).getByRole('button', { name: '删除' })).toBeInTheDocument();
  });

  it('hides manual import tab and shows readonly group badges on AdminUserbindSchoolDetailPage when synced', () => {
    renderWithBootstrap('admin_userbind_school_detail.html', <AdminUserbindSchoolDetailPage />, {
      school: { _id: 'school-1', name: '中国民航大学' },
      staff: [],
      groups: [{ _id: 'g-1', name: '高数一班', memberCount: 30 }],
      groupMetaById: {
        'g-1': { origin: 'classsignin', courseName: '高等数学', semester: '2026秋' },
      },
      classsigninSynced: true,
      groupTotal: 1,
      groupPage: 1,
      groupLimit: 20,
      groupQuery: '',
      students: [],
      studentTotal: 0,
      studentPage: 1,
      studentLimit: 50,
      studentQuery: '',
      schoolTokens: [],
      importSearchResults: [],
      importQ: '',
      tab: 'groups',
      importReport: null,
    });

    expect(screen.queryByRole('link', { name: '导入' })).not.toBeInTheDocument();
    expect(screen.getByText('来自签到 · 只读')).toBeInTheDocument();
    expect(screen.getByText('高等数学 · 2026秋')).toBeInTheDocument();
  });

  it('hides manual school importer when a synced school is chosen on AdminUserbindStudentsImportPage', async () => {
    const user = userEvent.setup();
    renderWithBootstrap('admin_userbind_students_import.html', <AdminUserbindStudentsImportPage />, {
      schools: [{ _id: 'school-1', name: '中国民航大学' }],
      groups: [
        { _id: 'g-local', name: '本地组', schoolId: 'school-1', origin: 'local' },
        { _id: 'g-readonly', name: '只读签到组', schoolId: 'school-1', origin: 'classsignin' },
      ],
      report: null,
      preflightInvalid: null,
      targetKind: 'school',
      syncedSchoolIds: ['school-1'],
    });

    const selectTrigger = screen.getByRole('combobox', { name: /目标学校/ });
    await user.click(selectTrigger);
    await user.click(await screen.findByRole('option', { name: '中国民航大学（签到同步）' }));

    expect(screen.getByText('名册由签到系统同步维护')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '开始导入' })).not.toBeInTheDocument();
  });

  it('shows last sync time and guidance on UserBindPage only when ClassSignin sync is enabled for synced schools', () => {
    const baseData = {
      schools: [{ _id: 'school-1', name: '中国民航大学' }],
      alreadyBound: false,
      currentStudentId: null,
      currentRealName: null,
      hasPending: false,
    };

    const view = renderWithBootstrap('user_bind.html', <UserBindPage />, baseData, 0);
    expect(screen.queryByText(/名册最近同步时间/)).not.toBeInTheDocument();

    view.rerender(
      <BootstrapProvider
        bootstrap={makeBootstrap(
          'user_bind.html',
          {
            ...baseData,
            classsigninSync: {
              mode: 'enabled',
              enabled: true,
              syncedSchoolIds: ['school-1'],
              schoolSynced: true,
              healthy: true,
              lastFullyAppliedAt: '2026-12-14T04:00:00.000Z',
            },
          },
          0,
        )}
      >
        <UserBindPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('名册由签到系统同步维护')).toBeInTheDocument();
    expect(screen.getByText(/名册最近同步时间：/)).toBeInTheDocument();
    expect(screen.getByText(/若未命中名册，请先核对学号和姓名是否与签到系统完全一致/)).toBeInTheDocument();

    // Switching to an unsynced school hides the ClassSignin sync alert
    view.rerender(
      <BootstrapProvider
        bootstrap={makeBootstrap(
          'user_bind.html',
          {
            schools: [
              { _id: 'school-1', name: '同步学校' },
              { _id: 'school-2', name: '普通学校' },
            ],
            alreadyBound: false,
            currentStudentId: null,
            currentRealName: null,
            hasPending: false,
            classsigninSync: {
              mode: 'enabled',
              enabled: true,
              syncedSchoolIds: ['school-1'],
              schoolSynced: false,
              healthy: false,
              lastFullyAppliedAt: null,
            },
          },
          0,
        )}
      >
        <UserBindPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText(/尚未完成首次同步/)).toBeInTheDocument();
    expect(screen.getByText(/最近一次同步异常/)).toBeInTheDocument();
  });

  it('shows local group push status on AdminUserbindGroupDetailPage and locks synced students on SchoolDetail students/import tabs', () => {
    const view = renderWithBootstrap('admin_userbind_group_detail.html', <AdminUserbindGroupDetailPage />, {
      group: {
        _id: 'g-local',
        name: '校队一队',
        ownerUid: null,
        ownerName: null,
        teacherAttachable: false,
        origin: 'local',
        readonly: false,
        lastSyncStatus: 'synced',
        lastSyncSkippedLocalCount: 1,
        lastSyncedAt: '2026-12-14T04:00:00.000Z',
      },
      school: { _id: 'school-1', name: '中国民航大学' },
      members: [],
      memberTotal: 0,
      page: 1,
      membersLimit: 50,
      unboundMemberCount: 0,
      groupTokens: [],
      searchResults: [],
      q: '',
      importReport: null,
      tab: 'add',
      classsigninSynced: true,
      classsigninPushEnabled: true,
    });

    expect(screen.getByText('签到系统推送状态')).toBeInTheDocument();
    expect(screen.getByText('已同步')).toBeInTheDocument();
    expect(screen.getByText('跳过本地 1 人')).toBeInTheDocument();
    expect(screen.getByText('学校名册由签到系统同步维护')).toBeInTheDocument();

    view.rerender(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_userbind_school_detail.html', {
          school: { _id: 'school-1', name: '中国民航大学' },
          staff: [],
          groups: [],
          classsigninSynced: true,
          groupTotal: 0,
          groupPage: 1,
          groupLimit: 20,
          groupQuery: '',
          students: [
            {
              _id: 'stu-1',
              studentId: '20240001',
              realName: '张三',
              boundUserId: 101,
              sourceBinding: { sourceSystem: 'classsignin' },
            },
          ],
          studentTotal: 1,
          studentPage: 1,
          studentLimit: 50,
          studentQuery: '',
          schoolTokens: [],
          importSearchResults: [],
          importQ: '',
          tab: 'students',
          importReport: null,
        })}
      >
        <AdminUserbindSchoolDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('名册由签到系统同步维护')).toBeInTheDocument();
    expect(screen.getByText('签到同步 · 只读')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '解绑' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
  });
});

describe('teacherUserGroups sync UI', () => {
  it('separates readonly ClassSignin groups, shows copy button, and toggles push sync on TeacherUserGroupsPage', async () => {
    const user = userEvent.setup();
    renderWithBootstrap('teacher_user_groups.html', <TeacherUserGroupsPage />, {
      noScopeMessage: null,
      schools: [
        { _id: 'school-1', name: '中国民航大学' },
        { _id: 'school-2', name: '未同步学校' },
      ],
      classsigninPushEnabled: true,
      syncedSchoolIds: ['school-1'],
      groups: [
        {
          _id: 'g-own-1',
          name: '算法集训队',
          schoolId: 'school-1',
          schoolName: '中国民航大学',
          archived: false,
          memberCount: 15,
          origin: 'local',
          readonly: false,
          syncToClassSignin: false,
          lastSyncStatus: 'synced',
          lastSyncedAt: '2026-12-14T04:00:00.000Z',
          lastSyncSkippedLocalCount: 3,
          schoolSynced: true,
          canToggleSync: true,
        },
        {
          _id: 'g-own-2',
          name: '外校组',
          schoolId: 'school-2',
          schoolName: '未同步学校',
          archived: false,
          memberCount: 5,
          origin: 'local',
          readonly: false,
          syncToClassSignin: false,
          lastSyncStatus: null,
          lastSyncedAt: null,
          lastSyncSkippedLocalCount: null,
          schoolSynced: false,
          canToggleSync: false,
        },
        {
          _id: 'g-cs-1',
          name: 'C语言2026秋',
          schoolId: 'school-1',
          schoolName: '中国民航大学',
          archived: false,
          memberCount: 42,
          origin: 'classsignin',
          readonly: true,
          courseName: 'C语言程序设计',
          semester: '2026秋',
          syncToClassSignin: false,
          lastSyncStatus: null,
          lastSyncedAt: null,
          lastSyncSkippedLocalCount: null,
          schoolSynced: true,
          canToggleSync: false,
        },
      ],
    });

    const ownRow = screen.getByRole('row', { name: /算法集训队/ });
    const syncSwitch = within(ownRow).getByRole('switch', { name: '同步到签到系统' });
    const syncForm = formOf(syncSwitch);
    expect(syncSwitch).not.toBeChecked();
    expect(hiddenValue(syncForm, 'operation')).toBe('toggleSync');
    expect(hiddenValue(syncForm, 'groupId')).toBe('g-own-1');
    expect(hiddenValue(syncForm, 'enabled')).toBe('false');
    await user.click(syncSwitch);
    expect(syncSwitch).toBeChecked();
    expect(hiddenValue(syncForm, 'enabled')).toBe('true');

    expect(within(ownRow).getByText('已同步')).toBeInTheDocument();
    expect(within(ownRow).getByText('跳过本地 3 人')).toBeInTheDocument();

    const unsyncedRow = screen.getByRole('row', { name: /外校组/ });
    expect(within(unsyncedRow).getByText('所属学校未开启同步')).toBeInTheDocument();

    const readonlyTable = screen.getByRole('table', { name: '来自签到系统的用户组' });
    const csRow = within(readonlyTable).getByRole('row', { name: /C语言2026秋/ });
    expect(within(csRow).getByText('来自签到 · 只读')).toBeInTheDocument();
    expect(within(csRow).getByText('C语言程序设计 · 2026秋')).toBeInTheDocument();
    const copyBtn = within(csRow).getByRole('button', { name: '复制为本地组' });
    expect(hiddenValue(formOf(copyBtn), 'operation')).toBe('copyFromSynced');
    expect(hiddenValue(formOf(copyBtn), 'groupId')).toBe('g-cs-1');
  });

  it('renders readonly TeacherUserGroupDetailPage without edit/add/remove controls and offers copyFromSynced', () => {
    renderWithBootstrap('teacher_user_group_detail.html', <TeacherUserGroupDetailPage />, {
      group: {
        _id: 'g-cs-1',
        name: 'C语言2026秋',
        schoolId: 'school-1',
        schoolName: '中国民航大学',
        archived: false,
        origin: 'classsignin',
        readonly: true,
        courseName: 'C语言程序设计',
        semester: '2026秋',
        syncToClassSignin: false,
        lastSyncStatus: null,
        lastSyncedAt: null,
        lastSyncSkippedLocalCount: null,
        schoolSynced: true,
        canToggleSync: false,
      },
      members: [
        { _id: 'rec-1', studentId: '20240001', realName: '张三', bound: true, deletable: false },
      ],
      candidates: [],
      q: '',
      importReport: null,
    });

    expect(screen.getAllByText('来自签到 · 只读').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('中国民航大学 · C语言程序设计 · 2026秋')).toBeInTheDocument();
    const copyBtn = screen.getByRole('button', { name: '复制为本地组' });
    expect(hiddenValue(formOf(copyBtn), 'operation')).toBe('copyFromSynced');
    expect(hiddenValue(formOf(copyBtn), 'groupId')).toBe('g-cs-1');

    expect(screen.queryByRole('button', { name: '保存名称' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '删除用户组' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '清空成员' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '移出选中成员' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '加入选中学生' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '导入' })).not.toBeInTheDocument();
    expect(screen.getByText('20240001')).toBeInTheDocument();
  });

  it('renders sync toggle and status badges on editable local TeacherUserGroupDetailPage', async () => {
    const user = userEvent.setup();
    renderWithBootstrap('teacher_user_group_detail.html', <TeacherUserGroupDetailPage />, {
      group: {
        _id: 'g-own-1',
        name: '算法集训队',
        schoolId: 'school-1',
        schoolName: '中国民航大学',
        archived: false,
        origin: 'local',
        readonly: false,
        syncToClassSignin: true,
        lastSyncStatus: 'pending',
        lastSyncedAt: null,
        lastSyncSkippedLocalCount: 1,
        schoolSynced: true,
        canToggleSync: true,
      },
      members: [],
      candidates: [],
      q: '',
      importReport: null,
    });

    const syncSwitch = screen.getByRole('switch', { name: '同步到签到系统' });
    const form = formOf(syncSwitch);
    expect(syncSwitch).toBeChecked();
    expect(hiddenValue(form, 'operation')).toBe('toggleSync');
    expect(hiddenValue(form, 'enabled')).toBe('true');
    expect(screen.getByText('待同步')).toBeInTheDocument();
    expect(screen.getByText('跳过本地 1 人')).toBeInTheDocument();

    await user.click(syncSwitch);
    expect(syncSwitch).not.toBeChecked();
    expect(hiddenValue(form, 'enabled')).toBe('false');
  });

  it('rejects malformed optional sync fields in TeacherUserGroups payloads', () => {
    expect(() =>
      renderWithBootstrap('teacher_user_groups.html', <TeacherUserGroupsPage />, {
        noScopeMessage: null,
        schools: [{ _id: 'school-1', name: '中国民航大学' }],
        groups: [
          {
            _id: 'g-1',
            name: '组',
            schoolId: 'school-1',
            schoolName: '中国民航大学',
            archived: false,
            memberCount: 0,
            origin: 'invalid-origin',
          },
        ],
      }),
    ).toThrow(/origin/);

    expect(() =>
      renderWithBootstrap('teacher_user_group_detail.html', <TeacherUserGroupDetailPage />, {
        group: {
          _id: 'g-1',
          name: '组',
          schoolId: 'school-1',
          schoolName: '中国民航大学',
          archived: false,
          lastSyncStatus: 'bad-status',
        },
        members: [],
        candidates: [],
        q: '',
        importReport: null,
      }),
    ).toThrow(/lastSyncStatus/);
  });

  it('hides incompatible conflict resolution forms for name_mismatch_bound, invalid_student_fields, and student_id_collision (T01-B-04)', () => {
    const overview = baseClassSigninOverview({
      conflicts: [
        {
          _id: 'c-name-bound',
          sourceInstanceId: '11111111-1111-4111-8111-111111111111',
          sourceSchoolId: '33333333-3333-4333-8333-333333333333',
          localSchoolId: 'school-1',
          localSchoolName: '中国民航大学',
          sourceStudentId: 'src-nb',
          sourceStudentNumber: '20240011',
          sourceRealName: '签到新名',
          kind: 'name_mismatch_bound',
          reason: '已绑定姓名不一致',
          status: 'open',
          existingStudentRecordId: 'rec-11',
          existingStudentId: '20240011',
          existingRealName: '本地旧名',
          existingBoundUserId: 201,
          candidateUserIds: [],
          resolvedAction: null,
          resolvedBy: null,
          resolvedAt: null,
          createdAt: '2026-12-14T03:00:00.000Z',
        },
        {
          _id: 'c-invalid',
          sourceInstanceId: '11111111-1111-4111-8111-111111111111',
          sourceSchoolId: '33333333-3333-4333-8333-333333333333',
          localSchoolId: 'school-1',
          localSchoolName: '中国民航大学',
          sourceStudentId: 'src-inv',
          sourceStudentNumber: 'bad id!',
          sourceRealName: '',
          kind: 'invalid_student_fields',
          reason: '非法学号或姓名',
          status: 'open',
          existingStudentRecordId: null,
          existingStudentId: null,
          existingRealName: null,
          existingBoundUserId: null,
          candidateUserIds: [],
          resolvedAction: null,
          resolvedBy: null,
          resolvedAt: null,
          createdAt: '2026-12-14T03:00:00.000Z',
        },
        {
          _id: 'c-collision',
          sourceInstanceId: '11111111-1111-4111-8111-111111111111',
          sourceSchoolId: '33333333-3333-4333-8333-333333333333',
          localSchoolId: 'school-1',
          localSchoolName: '中国民航大学',
          sourceStudentId: 'src-col',
          sourceStudentNumber: '20240012',
          sourceRealName: '冲突生',
          kind: 'student_id_collision',
          reason: '学号冲突',
          status: 'open',
          existingStudentRecordId: 'rec-12',
          existingStudentId: '20240012',
          existingRealName: '旧记录',
          existingBoundUserId: null,
          candidateUserIds: [],
          resolvedAction: null,
          resolvedBy: null,
          resolvedAt: null,
          createdAt: '2026-12-14T03:00:00.000Z',
        },
      ],
      conflictTotal: 3,
    });

    renderWithBootstrap('admin_userbind_classsignin.html', <AdminUserbindClasssigninPage />, overview);
    expect(screen.queryByRole('button', { name: '暂保持未绑定' })).toBeNull();
    expect(screen.queryByRole('button', { name: '指定 UID 绑定' })).toBeNull();
    expect(screen.getAllByRole('button', { name: '采用签到资料' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: '保留本地记录' })).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: '忽略' })).toHaveLength(3);
  });

  it('preserves /d/:domainId/ on AdminUserbindClasssigninPage forms, conflict filter tabs, pagination, and workspace nav', () => {
    try {
      window.history.replaceState(null, '', '/d/lab/admin/userbind/classsignin?status=open');
      const overview = baseClassSigninOverview({
        mappings: [
          {
            _id: 'm1',
            sourceInstanceId: '11111111-1111-4111-8111-111111111111',
            sourceSchoolId: '33333333-3333-4333-8333-333333333333',
            sourceSchoolName: '测试源校',
            localSchoolId: 'school-1',
            localSchoolName: '中国民航大学',
            enabled: true,
          },
        ],
        conflicts: [
          {
            _id: 'c1',
            sourceInstanceId: '11111111-1111-4111-8111-111111111111',
            sourceSchoolId: '33333333-3333-4333-8333-333333333333',
            localSchoolId: 'school-1',
            localSchoolName: '中国民航大学',
            sourceStudentId: 'src-1',
            sourceStudentNumber: '20240011',
            sourceRealName: '张三',
            kind: 'ambiguous_oj_users',
            reason: '多账号',
            status: 'open',
            existingStudentRecordId: null,
            existingStudentId: null,
            existingRealName: null,
            existingBoundUserId: null,
            candidateUserIds: [101],
            resolvedAction: null,
            resolvedBy: null,
            resolvedAt: null,
            createdAt: '2026-12-14T03:00:00.000Z',
          },
        ],
        conflictTotal: 61,
        conflictPage: 1,
        conflictPageSize: 30,
        conflictStatus: 'open',
      });

      renderWithBootstrap('admin_userbind_classsignin.html', <AdminUserbindClasssigninPage />, overview);
      expect(formOf(screen.getByRole('button', { name: '立即同步' })).getAttribute('action')).toBe('/d/lab/admin/userbind/classsignin');
      expect(formOf(screen.getByRole('button', { name: '保存同步配置' })).getAttribute('action')).toBe('/d/lab/admin/userbind/classsignin');
      expect(formOf(screen.getByRole('button', { name: '停用' })).getAttribute('action')).toBe('/d/lab/admin/userbind/classsignin');
      expect(formOf(screen.getByRole('button', { name: '保留本地记录' })).getAttribute('action')).toBe('/d/lab/admin/userbind/classsignin');
      expect(screen.getByRole('tab', { name: '已解决' })).toHaveAttribute('href', '/d/lab/admin/userbind/classsignin?status=resolved');
      expect(screen.getByRole('link', { name: '2' })).toHaveAttribute('href', '/d/lab/admin/userbind/classsignin?status=open&page=2');
      expect(screen.getAllByRole('link', { name: '学校' }).some((el) => el.getAttribute('href') === '/d/lab/admin/userbind/schools')).toBe(true);
    } finally {
      cleanup();
      window.history.replaceState(null, '', '/');
    }
  });
});
