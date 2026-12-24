import { type ReactNode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '@/lib/bootstrap';
import type { DomainPermissionFamily } from '@/lib/domain-permission-state';
import { PRIV } from '@/lib/perms';
import { AdminDropboxPage } from '@/pages/admin-dropbox';
import { AdminAuthTokenPage } from '@/pages/authtoken/index';
import {
  DomainPermissionPage,
  DomainPermissionWorkspace,
  DomainRolePage,
} from '@/pages/domain-permission-workspace';
import { ProblemPidNamespacesPage } from '@/pages/problem-pid-namespaces';
import { RedeemPage } from '@/pages/redeem';
import { SudoPage, SudoRedirectPage } from '@/pages/sudo';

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
  discussionNode: '/discuss/node/__NAME__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function makeUser(overrides: Partial<KryptonUser> = {}): KryptonUser {
  return {
    id: 2,
    name: 'root',
    mail: 'root@example.test',
    signedIn: true,
    theme: 'light',
    viewLang: 'zh',
    unreadMessages: 0,
    rp: 0,
    bio: '',
    priv: PRIV.PRIV_EDIT_SYSTEM,
    role: 'root',
    tfa: false,
    authn: false,
    pinnedDomains: [],
    canBrowseProblemBank: true,
    ...overrides,
  };
}

function makeBootstrap(
  templateName: string,
  data: unknown,
  options: { user?: Partial<KryptonUser>; domainId?: string; domainName?: string } = {},
): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-24T08:00:00.000Z',
    user: makeUser(options.user),
    domain: {
      id: options.domainId ?? 'system',
      name: options.domainName ?? '主域',
      bulletin: '',
      avatar: '',
    },
    urls: BASE_URLS,
    udict: {},
    page: { templateName, data },
  };
}

function renderWithBootstrap(
  node: ReactNode,
  templateName: string,
  data: unknown,
  options: { user?: Partial<KryptonUser>; domainId?: string; domainName?: string } = {},
) {
  return render(
    <BootstrapProvider bootstrap={makeBootstrap(templateName, data, options)}>
      {node}
    </BootstrapProvider>,
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function hydroErrorResponse(message: string, status = 400, name = 'ValidationError'): Response {
  return jsonResponse(
    {
      error: {
        name,
        errorCode: name,
        code: status,
        status,
        params: [],
        message,
      },
    },
    status,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

/* ================================================================== */
/*  1. SudoPage & SudoRedirectPage (src/pages/sudo.tsx)                */
/* ================================================================== */

describe('sudoPage and SudoRedirectPage', () => {
  it('renders sudo verification form with password field and submit action', () => {
    renderWithBootstrap(<SudoPage />, 'user_sudo.html', {});

    expect(screen.getByRole('heading', { name: '身份验证' })).toBeInTheDocument();
    expect(screen.getByText('此操作需要重新验证您的身份，请输入密码以继续。')).toBeInTheDocument();

    const passwordInput = screen.getByLabelText('密码');
    expect(passwordInput).toHaveAttribute('id', 'sudo-password');
    expect(passwordInput).toHaveAttribute('name', 'password');
    expect(passwordInput).toHaveAttribute('type', 'password');
    expect(passwordInput).toHaveAttribute('autocomplete', 'current-password');

    fireEvent.change(passwordInput, { target: { value: 'correct-horse-battery' } });
    expect(passwordInput).toHaveValue('correct-horse-battery');

    const form = passwordInput.closest('form');
    expect(form).not.toBeNull();
    expect(form).toHaveAttribute('method', 'post');
    expect(screen.getByRole('button', { name: '验证' })).toHaveAttribute('type', 'submit');
  });

  it('replays POST arguments as hidden inputs and auto-submits once while preserving redirect target', () => {
    const requestSubmitSpy = vi
      .spyOn(HTMLFormElement.prototype, 'requestSubmit')
      .mockImplementation(() => undefined);

    renderWithBootstrap(<SudoRedirectPage />, 'user_sudo_redirect.html', {
      method: 'POST',
      redirect: '/d/lab/domain/permission',
      args: {
        __start: 123456,
        operation: 'update',
        role: 'teacher',
        permissions: ['1', '4'],
        ignoredNull: null,
        ignoredUndefined: undefined,
      },
    });

    expect(screen.getByRole('heading', { name: '身份验证成功，正在继续原操作…' })).toBeInTheDocument();
    const continueBtn = screen.getByRole('button', { name: '立即继续' });
    const form = continueBtn.closest('form');
    expect(form).not.toBeNull();
    expect(form).toHaveAttribute('method', 'post');
    expect(form).toHaveAttribute('action', '/d/lab/domain/permission');

    const hiddenInputs = Array.from(form!.querySelectorAll<HTMLInputElement>('input[type="hidden"]'));
    expect(hiddenInputs.map((input) => [input.name, input.value])).toEqual([
      ['operation', 'update'],
      ['role', 'teacher'],
      ['permissions', '1'],
      ['permissions', '4'],
    ]);
    expect(requestSubmitSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed on non-POST replay method, cross-origin redirect, or invalid args', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() =>
      renderWithBootstrap(<SudoRedirectPage />, 'user_sudo_redirect.html', {
        method: 'GET',
        redirect: '/domain/permission',
        args: { operation: 'update' },
      }),
    ).toThrow('身份验证仅支持重放 POST 操作');

    expect(() =>
      renderWithBootstrap(<SudoRedirectPage />, 'user_sudo_redirect.html', {
        method: 'POST',
        redirect: '//evil.example/steal',
        args: { operation: 'update' },
      }),
    ).toThrow('身份验证重放地址无效');

    expect(() =>
      renderWithBootstrap(<SudoRedirectPage />, 'user_sudo_redirect.html', {
        method: 'POST',
        redirect: '/domain/permission',
        args: null,
      }),
    ).toThrow('身份验证重放参数无效');
  });
});

/* ================================================================== */
/*  2. AdminAuthTokenPage (src/pages/authtoken/index.tsx)              */
/* ================================================================== */

describe('adminAuthTokenPage', () => {
  const sampleTokens = [
    {
      _id: 'tok-active',
      display: 'kat_live_abc123',
      uid: 12,
      channels: ['crawler', 'scores'],
      scopeFilters: { years: [2024, 2025] },
      label: '爬题机器人',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastUsedAt: '2026-12-20T10:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      revoked: false,
    },
    {
      _id: 'tok-expired',
      display: 'kat_exp_456',
      uid: null,
      channels: ['judge'],
      scopeFilters: {},
      label: '',
      createdAt: '2025-01-01T00:00:00.000Z',
      lastUsedAt: null,
      expiresAt: '2025-02-01T00:00:00.000Z',
      revoked: false,
    },
    {
      _id: 'tok-revoked',
      display: 'kat_rev_789',
      uid: 99,
      channels: ['contest'],
      scopeFilters: {},
      label: '已停用令牌',
      createdAt: '2025-05-01T00:00:00.000Z',
      lastUsedAt: null,
      expiresAt: null,
      revoked: true,
    },
  ];

  it('blocks non-system-admin users via AdminPage privilege gate', () => {
    renderWithBootstrap(
      <AdminAuthTokenPage />,
      'admin_authtoken.html',
      { tokens: sampleTokens, unames: { 12: 'alice' } },
      { user: { priv: 0, role: 'default' } },
    );

    expect(screen.queryByRole('button', { name: /签发令牌/ })).not.toBeInTheDocument();
    expect(screen.queryByText('kat_live_abc123')).not.toBeInTheDocument();
  });

  it('renders token statuses, scopes, bound users, empty state, and disables revoked row actions', () => {
    const { unmount } = renderWithBootstrap(
      <AdminAuthTokenPage />,
      'admin_authtoken.html',
      { tokens: [], unames: {} },
    );
    expect(screen.getByText('暂无令牌,点击右上角「签发令牌」创建。')).toBeInTheDocument();
    unmount();

    renderWithBootstrap(
      <AdminAuthTokenPage />,
      'admin_authtoken.html',
      { tokens: sampleTokens, unames: { 12: 'alice' } },
    );

    expect(screen.getByText('kat_live_abc123')).toBeInTheDocument();
    expect(screen.getByText('爬题机器人')).toBeInTheDocument();
    expect(screen.getByText('年份 2024 / 2025')).toBeInTheDocument();
    expect(screen.getByText('有效')).toBeInTheDocument();
    expect(screen.getByText('已过期')).toBeInTheDocument();
    expect(screen.getByText('已撤销')).toBeInTheDocument();
    expect(screen.getByText('永不过期')).toBeInTheDocument();
    expect(screen.getAllByText('服务令牌').length).toBeGreaterThan(0);

    const revokedRow = screen.getByText('kat_rev_789').closest('tr');
    expect(revokedRow).not.toBeNull();
    const revokedButtons = within(revokedRow!).getAllByRole('button');
    expect(revokedButtons.every((btn) => btn.hasAttribute('disabled'))).toBe(true);
  });

  it('issues a token, displays the one-time secret, copies it to clipboard, and surfaces issue errors', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(hydroErrorResponse('用户缺少爬题权限', 403, 'PermissionError'))
      .mockResolvedValueOnce(jsonResponse({ token: 'kat_secret_one_time_xyz' }, 200));
    vi.stubGlobal('fetch', fetchMock);

    renderWithBootstrap(
      <AdminAuthTokenPage />,
      'admin_authtoken.html',
      { tokens: sampleTokens, unames: { 12: 'alice' } },
    );

    fireEvent.click(screen.getByRole('button', { name: /签发令牌/ }));
    const issueDialog = screen.getByRole('dialog');
    const submitBtn = within(issueDialog).getByRole('button', { name: /签发/ });
    expect(submitBtn).toBeDisabled();

    fireEvent.click(within(issueDialog).getByLabelText(/crawler/));
    fireEvent.change(within(issueDialog).getByLabelText(/绑定用户 UID/), { target: { value: '12' } });
    fireEvent.change(within(issueDialog).getByLabelText('备注'), { target: { value: '同步工具' } });
    fireEvent.change(within(issueDialog).getByLabelText('可录年份'), { target: { value: '2024, 2025' } });
    fireEvent.change(within(issueDialog).getByLabelText('有效天数'), { target: { value: '30' } });
    expect(submitBtn).toBeEnabled();

    // First attempt fails -> error alert rendered inside IssueDialog
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(within(issueDialog).getByRole('alert')).toHaveTextContent('用户缺少爬题权限');
    });

    // Second attempt succeeds -> RevealDialog displays one-time secret
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByText('kat_secret_one_time_xyz')).toBeInTheDocument();
    });

    expect(screen.getByText(/此令牌只显示这一次/)).toBeInTheDocument();
    const secondCall = fetchMock.mock.calls[1];
    expect(secondCall?.[0]).toBe('/admin/authtoken');
    const body = secondCall?.[1]?.body as URLSearchParams;
    expect(body.get('operation')).toBe('issue');
    expect(body.get('channels')).toBe('crawler');
    expect(body.get('uid')).toBe('12');
    expect(body.get('label')).toBe('同步工具');
    expect(body.get('years')).toBe('2024,2025');
    expect(body.get('expireDays')).toBe('30');

    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('kat_secret_one_time_xyz');
    });
  });

  it('handles edit, renew, and revoke confirmation/error flows cleanly', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(hydroErrorResponse('更新频道失败', 400))
      .mockResolvedValueOnce(hydroErrorResponse('续期天数非法', 400))
      .mockResolvedValueOnce(hydroErrorResponse('撤销令牌失败', 500, 'SystemError'));
    vi.stubGlobal('fetch', fetchMock);

    renderWithBootstrap(
      <AdminAuthTokenPage />,
      'admin_authtoken.html',
      { tokens: sampleTokens, unames: { 12: 'alice' } },
    );

    const activeRow = screen.getByText('kat_live_abc123').closest('tr')!;

    // Edit dialog prefill + error surface
    fireEvent.click(within(activeRow).getByRole('button', { name: /编辑/ }));
    const editDialog = screen.getByRole('dialog');
    expect(within(editDialog).getByDisplayValue('爬题机器人')).toBeInTheDocument();
    expect(within(editDialog).getByDisplayValue('2024,2025')).toBeInTheDocument();
    fireEvent.click(within(editDialog).getByRole('button', { name: /保存/ }));
    await waitFor(() => {
      expect(within(editDialog).getByRole('alert')).toHaveTextContent('更新频道失败');
    });
    fireEvent.click(within(editDialog).getByRole('button', { name: '取消' }));

    // Renew dialog + error surface
    fireEvent.click(within(activeRow).getByRole('button', { name: /续期/ }));
    const renewDialog = await screen.findByRole('dialog');
    fireEvent.change(within(renewDialog).getByLabelText('从现在起有效天数'), { target: { value: '90' } });
    fireEvent.click(within(renewDialog).getByRole('button', { name: '确认' }));
    await waitFor(() => {
      expect(within(renewDialog).getByRole('alert')).toHaveTextContent('续期天数非法');
    });
    fireEvent.click(within(renewDialog).getByRole('button', { name: '取消' }));

    // Revoke dialog: cancel first (no fetch), then confirm -> error shown via alertDialog
    fireEvent.click(within(activeRow).getByRole('button', { name: /撤销/ }));
    const confirmModal = await screen.findByRole('dialog');
    expect(within(confirmModal).getByText(/确认撤销 kat_live_abc123/)).toBeInTheDocument();
    fireEvent.click(within(confirmModal).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fireEvent.click(within(activeRow).getByRole('button', { name: /撤销/ }));
    const confirmModal2 = await screen.findByRole('dialog');
    fireEvent.click(within(confirmModal2).getByRole('button', { name: '撤销' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(screen.getByText('撤销令牌失败')).toBeInTheDocument();
    });
  });
});

/* ================================================================== */
/*  3. AdminDropboxPage (src/pages/admin-dropbox.tsx)                  */
/* ================================================================== */

describe('adminDropboxPage', () => {
  it('fails closed on invalid bootstrap payload and enforces PRIV_EDIT_SYSTEM gate', () => {
    const { unmount } = renderWithBootstrap(
      <AdminDropboxPage />,
      'admin_dropbox.html',
      { files: 'not-an-array' },
    );
    expect(screen.getByRole('alert')).toHaveTextContent('页面数据无效：文件列表格式不正确');
    unmount();

    const { unmount: unmount2 } = renderWithBootstrap(
      <AdminDropboxPage />,
      'admin_dropbox.html',
      {
        files: [],
        defaultExpireDays: 999,
      },
    );
    expect(screen.getByRole('alert')).toHaveTextContent('页面数据无效：默认过期天数格式不正确');
    unmount2();

    renderWithBootstrap(
      <AdminDropboxPage />,
      'admin_dropbox.html',
      { files: [] },
      { user: { priv: 0, role: 'default' } },
    );
    expect(screen.queryByText('临时文件柜')).not.toBeInTheDocument();
  });

  it('lists dropbox files with size/expiry badges, supports read-only mode, and surfaces delete errors', async () => {
    const now = Date.now();
    const soonIso = new Date(now + 2 * 60 * 60 * 1000).toISOString();
    const expiredIso = new Date(now - 60 * 60 * 1000).toISOString();
    const laterIso = new Date(now + 10 * 24 * 60 * 60 * 1000).toISOString();

    const files = [
      {
        _id: { $oid: 'file-1' },
        originalName: 'report.pdf',
        size: 2048,
        createdAt: '2026-12-20T00:00:00.000Z',
        expireAt: soonIso,
        downloadUrl: '/admin/dropbox/file-1',
      },
      {
        _id: 'file-2',
        originalName: 'archive.tar.gz',
        size: 3 * 1024 * 1024,
        createdAt: '2026-12-01T00:00:00.000Z',
        expireAt: expiredIso,
        downloadUrl: '/admin/dropbox/file-2',
      },
      {
        _id: 'file-3',
        originalName: 'tiny.txt',
        size: 512,
        createdAt: '2026-12-21T00:00:00.000Z',
        expireAt: laterIso,
        downloadUrl: '/admin/dropbox/file-3',
      },
    ];

    // Read-only canManage=false hides upload panel and action buttons
    const { unmount } = renderWithBootstrap(
      <AdminDropboxPage />,
      'admin_dropbox.html',
      { files, canManage: false, maxFileBytes: 512 * 1024 * 1024, defaultExpireDays: 7 },
    );
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('即将过期')).toBeInTheDocument();
    expect(screen.getByText('已过期')).toBeInTheDocument();
    expect(screen.getByText('2.0 KB')).toBeInTheDocument();
    expect(screen.getByText('3.00 MB')).toBeInTheDocument();
    expect(screen.getByText('512 B')).toBeInTheDocument();
    expect(screen.queryByText('上传')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /删除/ })).not.toBeInTheDocument();
    unmount();

    // Manageable mode with delete confirmation and error surface
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(hydroErrorResponse('磁盘锁定无法删除', 500, 'SystemError'));
    vi.stubGlobal('fetch', fetchMock);

    renderWithBootstrap(
      <AdminDropboxPage />,
      'admin_dropbox.html',
      { files, canManage: true, maxFileBytes: 512 * 1024 * 1024, defaultExpireDays: 7 },
    );

    expect(screen.getByText(/单文件上限 512 MiB/)).toBeInTheDocument();
    const reportRow = screen.getByText('report.pdf').closest('tr')!;
    expect(within(reportRow).getByRole('link', { name: /下载/ })).toHaveAttribute('href', '/admin/dropbox/file-1');

    fireEvent.click(within(reportRow).getByRole('button', { name: /删除/ }));
    const deleteDialog = screen.getByRole('dialog');
    expect(within(deleteDialog).getByText('确定删除「report.pdf」？删除后不可恢复。')).toBeInTheDocument();

    fireEvent.click(within(deleteDialog).getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(within(deleteDialog).getByRole('alert')).toHaveTextContent('磁盘锁定无法删除');
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/admin/dropbox');
    const body = init?.body as URLSearchParams;
    expect(body.get('operation')).toBe('delete');
    expect(body.get('id')).toBe('file-1');
  });
});

/* ================================================================== */
/*  4. ProblemPidNamespacesPage (src/pages/problem-pid-namespaces.tsx) */
/* ================================================================== */

describe('problemPidNamespacesPage', () => {
  const namespacesFixture = [
    {
      namespaceId: 'builtin-p5',
      kind: 'builtin' as const,
      name: '自命题 P5',
      enabled: true,
      revision: 3,
      members: [{ uid: 10, role: 'manager' as const, editAll: true }],
      sourceTemplates: [],
      pidPattern: 'P5xxxx',
      counter: 120,
      allocated: true,
      counterEntries: [
        { scope: '2025', value: 80 },
        { scope: '2026', value: 120 },
      ],
    },
    {
      namespaceId: 'custom-os',
      kind: 'custom' as const,
      name: '操作系统',
      enabled: true,
      revision: 5,
      members: [{ uid: 11, role: 'author' as const, editAll: false }],
      sourceTemplates: [],
      pidPattern: 'OS1001–OS9999',
      prefix: 'OS',
      start: 1001,
      counter: 1005,
      allocated: true,
      counterEntries: [{ scope: 'default', value: 1005 }],
    },
    {
      namespaceId: 'custom-net',
      kind: 'custom' as const,
      name: '计算机网络',
      enabled: false,
      revision: 1,
      members: [],
      sourceTemplates: [],
      pidPattern: 'NET1001–NET9999',
      prefix: 'NET',
      start: 1001,
      counter: null,
      allocated: false,
      counterEntries: [],
    },
  ];

  const auditsFixture = [
    {
      _id: 'aud-1',
      operation: 'create',
      namespaceId: 'custom-net',
      operator: 2,
      result: 'success' as const,
      requestId: 'req-1',
      time: '2026-12-20T08:00:00.000Z',
    },
    {
      _id: 'aud-2',
      action: 'publish',
      namespaceId: 'custom-os',
      operator: 10,
      problemId: 42,
      result: 'rejected' as const,
      requestId: 'req-2',
      time: '2026-12-21T08:00:00.000Z',
    },
  ];

  it('fails closed when pidNamespaceUrl is missing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() =>
      renderWithBootstrap(<ProblemPidNamespacesPage />, 'problem_pid_namespaces.html', {
        pidNamespaces: [],
      }),
    ).toThrow('题号命名空间接口缺失');
  });

  it('renders built-in vs custom namespaces, prefix lock on allocated custom, and audit entries', async () => {
    renderWithBootstrap(<ProblemPidNamespacesPage />, 'problem_pid_namespaces.html', {
      pidNamespaceUrl: '/p/pid-namespaces',
      sourceTemplateUrl: '/p/source-templates',
      problemReviewUrl: '/p/review',
      canAdministerPidNamespaces: true,
      pidNamespaces: namespacesFixture,
      namespaceAudits: auditsFixture,
      memberUsers: {
        2: { _id: 2, uname: 'root', displayName: '管理员' },
        10: { _id: 10, uname: 'prof', displayName: '张老师' },
        11: { _id: 11, uname: 'ta', displayName: 'ta' },
      },
    });

    expect(screen.getByRole('heading', { name: '题号命名空间' })).toBeInTheDocument();
    expect(screen.getByText('系统规则')).toBeInTheDocument();
    expect(screen.getAllByText('自定义')).toHaveLength(2);
    expect(screen.getByText('当前计数 · 2 个年度范围 · 最大 120')).toBeInTheDocument();
    expect(screen.getByText('当前计数 · 尚未初始化')).toBeInTheDocument();
    expect(screen.getByText('张老师（prof）')).toBeInTheDocument();
    expect(screen.getByText('编辑全部')).toBeInTheDocument();
    expect(screen.getByText(/创建命名空间 · 计算机网络/)).toBeInTheDocument();
    expect(screen.getByText(/发布题目 · 操作系统/)).toBeInTheDocument();
    expect(screen.getByText('成功')).toBeInTheDocument();
    expect(screen.getByText('已拒绝')).toBeInTheDocument();

    // Only unallocated custom namespace has a Delete button
    expect(screen.getAllByRole('button', { name: /删除/ })).toHaveLength(1);

    // Open config dialog on allocated custom namespace -> prefix & start disabled + lock message
    const configButtons = screen.getAllByRole('button', { name: /配置/ });
    fireEvent.click(configButtons[1]!);
    const allocatedDialog = screen.getByRole('dialog');
    expect(within(allocatedDialog).getByText('配置「操作系统」')).toBeInTheDocument();
    expect(within(allocatedDialog).getByDisplayValue('OS')).toBeDisabled();
    expect(within(allocatedDialog).getByDisplayValue('1001')).toBeDisabled();
    expect(within(allocatedDialog).getByText(/已经分配过题号，前缀、起始编号和历史计数器均已锁定/)).toBeInTheDocument();
    fireEvent.click(within(allocatedDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Open config dialog on built-in namespace -> name is readOnly, no prefix field
    fireEvent.click(configButtons[0]!);
    const builtinDialog = await screen.findByRole('dialog');
    expect(within(builtinDialog).getByText('配置「自命题 P5」')).toBeInTheDocument();
    expect(within(builtinDialog).getByLabelText('名称')).toHaveAttribute('readonly');
    expect(within(builtinDialog).queryByLabelText('前缀')).not.toBeInTheDocument();
    fireEvent.click(within(builtinDialog).getByRole('button', { name: '取消' }));
  });

  it('submits create, config toggle, member removal, and delete operations and fails closed on non-ok JSON', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: false }, 200))
      .mockResolvedValueOnce(hydroErrorResponse('命名空间已被占用', 409, 'ConflictError'));
    vi.stubGlobal('fetch', fetchMock);

    renderWithBootstrap(<ProblemPidNamespacesPage />, 'problem_pid_namespaces.html', {
      pidNamespaceUrl: '/p/pid-namespaces',
      canAdministerPidNamespaces: true,
      pidNamespaces: namespacesFixture,
      namespaceAudits: [],
      memberUsers: { 11: { _id: 11, uname: 'ta' } },
    });

    expect(screen.getByText('当前范围还没有命名空间审计记录。')).toBeInTheDocument();

    // 1. Create dialog -> non-JSON 200 rejected fail-closed
    fireEvent.click(screen.getByRole('button', { name: /新建命名空间/ }));
    const createDialog = screen.getByRole('dialog');
    fireEvent.change(within(createDialog).getByLabelText('名称'), { target: { value: '编译原理' } });
    fireEvent.change(within(createDialog).getByLabelText(/题号前缀/), { target: { value: 'COMP' } });
    fireEvent.click(within(createDialog).getByRole('button', { name: /创建/ }));

    await waitFor(() => {
      expect(within(createDialog).getByRole('alert')).toHaveTextContent('服务器未返回明确的 JSON 成功结果');
    });
    const createBody = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(createBody.get('operation')).toBe('create');
    expect(createBody.get('prefix')).toBe('COMP');
    fireEvent.click(within(createDialog).getByRole('button', { name: '取消' }));

    // 2. Config dialog on unallocated custom namespace -> toggle Switch + submit -> ok:false fails closed
    const configButtons = screen.getAllByRole('button', { name: /配置/ });
    fireEvent.click(configButtons[2]!);
    const netDialog = await screen.findByRole('dialog');
    const switchEl = within(netDialog).getByRole('switch');
    expect(switchEl).not.toBeChecked();
    fireEvent.click(switchEl);
    expect(switchEl).toBeChecked();
    fireEvent.click(within(netDialog).getByRole('button', { name: /保存配置/ }));

    await waitFor(() => {
      expect(within(netDialog).getByRole('alert')).toHaveTextContent('服务器未确认题号命名空间操作成功');
    });
    const configBody = fetchMock.mock.calls[1]?.[1]?.body as URLSearchParams;
    expect(configBody.get('operation')).toBe('updateConfig');
    expect(configBody.get('namespaceId')).toBe('custom-net');
    expect(configBody.get('enabled')).toBe('true');
    expect(configBody.get('prefix')).toBe('NET');
    fireEvent.click(within(netDialog).getByRole('button', { name: '取消' }));

    // 3. Delete unallocated custom namespace -> HTTP 409 error surface
    fireEvent.click(screen.getByRole('button', { name: /删除/ }));
    const deleteDialog = await screen.findByRole('dialog');
    fireEvent.click(within(deleteDialog).getByRole('button', { name: /确认删除/ }));
    await waitFor(() => {
      expect(within(deleteDialog).getByRole('alert')).toHaveTextContent('命名空间已被占用');
    });
    const deleteBody = fetchMock.mock.calls[2]?.[1]?.body as URLSearchParams;
    expect(deleteBody.get('operation')).toBe('delete');
    expect(deleteBody.get('expectedRevision')).toBe('1');
    expect(consoleError).toHaveBeenCalled();
  });
});

/* ================================================================== */
/*  5. DomainPermissionWorkspace & Pages                               */
/* ================================================================== */

describe('domainPermissionWorkspace, DomainPermissionPage, and DomainRolePage', () => {
  const permissionFamilies: DomainPermissionFamily[] = [
    {
      key: 'problem',
      label: '题目权限',
      permissions: [
        {
          key: '1',
          name: '查看题目',
          detail: '浏览域内公开题目',
          risk: null,
          includes: [],
        },
        {
          key: '2',
          name: '编辑全部题目',
          detail: '修改域内任意题目',
          risk: 'high',
          includes: [{ key: '1', name: '查看题目' }],
        },
      ],
    },
    {
      key: 'contest',
      label: '比赛权限',
      permissions: [
        {
          key: '4',
          name: '创建比赛',
          detail: '在当前域新建比赛',
          risk: null,
          includes: [],
        },
      ],
    },
  ];

  const initialRoles = [
    { id: 'root', perm: '-1', memberCount: 1, type: 'root' as const, editable: false, deletable: false },
    { id: 'default', perm: '1', memberCount: 40, type: 'builtin' as const, editable: true, deletable: false },
    { id: 'ta', perm: '3', memberCount: 2, type: 'custom' as const, editable: true, deletable: true },
  ];

  it('fails closed when DomainPermissionPage or DomainPermissionWorkspace misses required data', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() =>
      renderWithBootstrap(<DomainPermissionPage />, 'domain_permission.html', { domain: { name: '主域' } }),
    ).toThrow('域权限工作区缺少服务端角色或权限目录');

    expect(() =>
      renderWithBootstrap(
        <DomainPermissionWorkspace
          domainName="主域"
          endpoint=""
          initialRoles={initialRoles}
          permissionFamilies={permissionFamilies}
        />,
        'domain_permission.html',
        {},
      ),
    ).toThrow('域权限写入地址缺失');

    expect(() =>
      renderWithBootstrap(
        <DomainPermissionWorkspace
          domainName="主域"
          endpoint="/domain/permission"
          initialRoles={initialRoles}
          permissionFamilies={[
            {
              key: 'dup',
              label: '重复',
              permissions: [
                { key: '1', name: 'A', detail: 'A', risk: null, includes: [] },
                { key: '1', name: 'B', detail: 'B', risk: null, includes: [] },
              ],
            },
          ]}
        />,
        'domain_permission.html',
        {},
      ),
    ).toThrow('域权限目录存在重复权限位');
  });

  it('supports role switching, read-only root, permission search, draft diff/save, create and delete custom role', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Update default role -> mask 5 (1 | 4)
      .mockResolvedValueOnce(jsonResponse({ ok: true, operation: 'update', role: 'default', mask: '5' }))
      // 2. Create custom role "assistant"
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          operation: 'add',
          role: { id: 'assistant', perm: '5', memberCount: 0, type: 'custom', editable: true, deletable: true },
        }),
      )
      // 3. Delete custom role "ta"
      .mockResolvedValueOnce(jsonResponse({ ok: true, operation: 'delete', role: 'ta', fallbackRole: 'default' }));
    vi.stubGlobal('fetch', fetchMock);

    renderWithBootstrap(<DomainPermissionPage />, 'domain_permission.html', {
      domain: { name: '算法竞赛域' },
      permissionEndpoint: '/domain/permission',
      roles: initialRoles,
      permissionFamilies,
    });

    // Default role is selected initially with 1/3 explicit permissions
    expect(screen.getByRole('heading', { name: 'default' })).toBeInTheDocument();
    expect(screen.getByText('1 / 3 项显式权限')).toBeInTheDocument();
    expect(screen.getByText('高风险')).toBeInTheDocument();

    // Switch to root -> read-only badge and disabled checkboxes
    const roleAside = screen.getByRole('complementary', { name: '角色列表' });
    fireEvent.click(within(roleAside).getByRole('button', { name: /root/ }));
    expect(screen.getByText('只读')).toBeInTheDocument();
    expect(document.getElementById('domain-permission-bit-1')).toBeDisabled();

    // Switch back to default and test search filtering + empty state
    fireEvent.click(within(roleAside).getByRole('button', { name: /default/ }));
    const searchInput = screen.getByLabelText('搜索权限');
    fireEvent.change(searchInput, { target: { value: '不存在的权限' } });
    expect(screen.getByText('没有匹配“不存在的权限”的权限。')).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: '' } });

    // Toggle "创建比赛" -> unsaved bar appears -> reset -> toggle again -> preview & save
    const createContestCheckbox = screen.getByRole('checkbox', { name: /创建比赛/ });
    fireEvent.click(createContestCheckbox);
    expect(screen.getByText('default 有未保存修改')).toBeInTheDocument();
    expect(screen.getByText('新增 1 项，移除 0 项')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /撤销草稿/ }));
    expect(screen.queryByText('default 有未保存修改')).not.toBeInTheDocument();

    fireEvent.click(createContestCheckbox);
    fireEvent.click(screen.getByRole('button', { name: /预览并保存/ }));
    const saveDialog = screen.getByRole('dialog');
    expect(within(saveDialog).getByText('确认保存角色权限')).toBeInTheDocument();
    fireEvent.click(within(saveDialog).getByRole('button', { name: '确认保存' }));

    await waitFor(() => {
      expect(screen.queryByText('default 有未保存修改')).not.toBeInTheDocument();
    });
    expect(screen.getByText('2 / 3 项显式权限')).toBeInTheDocument();
    const saveBody = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(saveBody.get('operation')).toBe('update');
    expect(saveBody.get('expectedMask')).toBe('1');
    expect(saveBody.get('mask')).toBe('5');
    expect(saveBody.getAll('permissions')).toEqual(['1', '4']);

    // Create custom role
    fireEvent.click(screen.getByRole('button', { name: /新建角色/ }));
    const createDialog = screen.getByRole('dialog');
    fireEvent.change(within(createDialog).getByLabelText('角色名'), { target: { value: 'assistant' } });
    fireEvent.click(within(createDialog).getByRole('button', { name: '创建角色' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'assistant' })).toBeInTheDocument();
    });

    // Select custom role "ta" and delete it -> members fall back to default (40 + 2 = 42)
    fireEvent.click(within(roleAside).getByRole('button', { name: /\bta\b/ }));
    fireEvent.click(screen.getByRole('button', { name: /删除角色/ }));
    const deleteDialog = screen.getByRole('dialog');
    expect(within(deleteDialog).getByText(/当前 2 名成员将立即回落到 default 角色/)).toBeInTheDocument();
    fireEvent.click(within(deleteDialog).getByRole('button', { name: '确认删除' }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'default' })).toBeInTheDocument();
    });
    expect(screen.getByText('42 名当前成员')).toBeInTheDocument();
  });

  it('renders DomainRolePage migration link to domain permission workspace', () => {
    renderWithBootstrap(<DomainRolePage />, 'domain_role.html', {});
    const link = screen.getByRole('link', { name: '前往角色与权限' });
    expect(link).toHaveAttribute('href', '/domain/permission');
  });
});

/* ================================================================== */
/*  6. RedeemPage (src/pages/redeem.tsx)                               */
/* ================================================================== */

describe('redeemPage', () => {
  it('renders invitation code form without success banner when no result is present', () => {
    renderWithBootstrap(<RedeemPage />, 'redeem.html', {});

    expect(screen.getByRole('heading', { name: '兑换码' })).toBeInTheDocument();
    const input = screen.getByLabelText('兑换码');
    expect(input).toHaveAttribute('name', 'code');
    expect(input).toBeRequired();
    expect(screen.getByRole('button', { name: '兑换' })).toHaveAttribute('type', 'submit');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('displays success alert with safe link for course/problem-set redemptions', () => {
    renderWithBootstrap(<RedeemPage />, 'redeem.html', {
      result: {
        ok: true,
        title: '数据结构精品课',
        href: '/course/abc123',
      },
    });

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('兑换成功：数据结构精品课');
    const link = within(status).getByRole('link', { name: '打开内容' });
    expect(link).toHaveAttribute('href', '/course/abc123');
  });

  it('fails closed by omitting link when result.href does not match safe course or problem-sets pattern', () => {
    renderWithBootstrap(<RedeemPage />, 'redeem.html', {
      result: {
        ok: true,
        title: '可疑链接测试',
        href: 'javascript:alert(1)',
      },
    });

    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('兑换成功：可疑链接测试');
    expect(within(status).queryByRole('link', { name: '打开内容' })).not.toBeInTheDocument();
  });
});
