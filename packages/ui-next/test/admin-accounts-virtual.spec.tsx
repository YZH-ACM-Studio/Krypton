// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '@/lib/bootstrap';
import { PRIV } from '@/lib/perms';
import { AdminAccountDetailPage, AdminAccountsPage } from '@/pages/admin-accounts';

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

const BASE_METADATA = {
  domains: [{ id: 'system', name: '主域' }],
  groups: [{ name: '一班', count: 10 }],
  roles: ['default', 'teacher'],
  groupDomain: 'system',
  roleDomain: 'system',
  privileges: [
    { key: 'PRIV_EDIT_SYSTEM', value: PRIV.PRIV_EDIT_SYSTEM },
    { key: 'PRIV_USER_PROFILE', value: PRIV.PRIV_USER_PROFILE },
    { key: 'PRIV_MANAGE_PUBLIC_MINDMAP', value: PRIV.PRIV_MANAGE_PUBLIC_MINDMAP },
  ],
  defaultPriv: PRIV.PRIV_USER_PROFILE,
  bulkLimit: 50,
  superadminUid: 2,
  timeZone: 'Asia/Shanghai',
};

const BASE_FILTERS = {
  q: '',
  status: 'all',
  accountType: 'all',
  admin: 'all',
  security: 'all',
  binding: 'all',
  groupDomain: 'system',
  group: '',
  roleDomain: 'system',
  role: '',
  registeredFrom: '',
  registeredTo: '',
  loginFrom: '',
  loginTo: '',
  sort: 'uid',
  order: 'asc',
};

function makeUser(overrides: Partial<KryptonUser> = {}): KryptonUser {
  return {
    id: 2,
    name: 'root',
    mail: 'root@example.test',
    signedIn: true,
    theme: 'light',
    viewLang: 'zh_CN',
    unreadMessages: 0,
    rp: 0,
    bio: '',
    priv: PRIV.PRIV_EDIT_SYSTEM | PRIV.PRIV_USER_PROFILE,
    role: 'root',
    tfa: false,
    authn: false,
    pinnedDomains: [],
    canBrowseProblemBank: true,
    ...overrides,
  };
}

function makeBootstrap(templateName: string, data: unknown, userOverrides: Partial<KryptonUser> = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-29T00:00:00.000Z',
    user: makeUser(userOverrides),
    domain: { id: 'lab', name: '实验域', bulletin: '', avatar: '' },
    urls: BASE_URLS,
    udict: {},
    page: { templateName, data },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function makeRegularRow(uid = 10) {
  return {
    uid,
    username: 'teacher_li',
    email: 'li@example.test',
    displayName: '李老师',
    status: 'enabled' as const,
    school: '示范大学',
    studentId: '',
    priv: PRIV.PRIV_USER_PROFILE,
    registeredAt: '2026-09-01T00:00:00.000Z',
    lastLoginAt: '2026-12-20T00:00:00.000Z',
    avatarUrl: '',
    isAdmin: false,
    isVirtual: false,
    hasTfa: false,
    hasWebAuthn: false,
    oauthProviders: [],
    binding: null,
    protected: false,
  };
}

function makeVirtualRow(overrides: Record<string, unknown> = {}) {
  return {
    uid: 88,
    username: '算法课程组',
    email: 'virtual-88@virtual.krypton.invalid',
    displayName: '',
    status: 'enabled' as const,
    school: '',
    studentId: '',
    priv: 0,
    registeredAt: '2026-12-01T00:00:00.000Z',
    lastLoginAt: null,
    avatarUrl: '',
    isAdmin: false,
    isVirtual: true,
    virtualDisabledAt: null,
    virtualRevision: 2,
    hasTfa: false,
    hasWebAuthn: false,
    oauthProviders: [],
    binding: null,
    protected: false,
    ...overrides,
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/d/lab/admin/accounts');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('adminAccountsPage virtual account management and filters', () => {
  it('renders accountType filter, preserves domain prefix in links, and distinguishes virtual rows', () => {
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_accounts.html', {
          accounts: [makeRegularRow(), makeVirtualRow()],
          total: 2,
          page: 1,
          pageSize: 50,
          pageCount: 1,
          filters: { ...BASE_FILTERS, accountType: 'all' },
          bindingAvailable: true,
          metadata: BASE_METADATA,
        })}
      >
        <AdminAccountsPage />
      </BootstrapProvider>,
    );

    const form = screen.getByRole('button', { name: /应用筛选/ }).closest('form');
    expect(form).not.toBeNull();
    expect(form?.getAttribute('action')).toBe('/d/lab/admin/accounts');
    const accountTypeInput = form?.querySelector<HTMLInputElement>('input[name="accountType"]');
    expect(accountTypeInput).not.toBeNull();
    expect(accountTypeInput?.value).toBe('all');

    const quickGroup = screen.getByRole('group', { name: '按账号类型快速筛选' });
    expect(within(quickGroup).getByRole('link', { name: '虚拟账号' }).getAttribute('href')).toBe(
      '/d/lab/admin/accounts?accountType=virtual',
    );
    expect(within(quickGroup).getByRole('link', { name: '常规账号' }).getAttribute('href')).toBe(
      '/d/lab/admin/accounts?accountType=regular',
    );

    expect(screen.getByRole('button', { name: /新建虚拟账号/ })).toBeInTheDocument();
    expect(screen.getAllByText('虚拟/课程组账号').length).toBeGreaterThan(0);

    // Virtual account checkbox is disabled to prevent bulk regular-account mutations.
    expect(screen.getAllByLabelText('选择 算法课程组')[0]).toBeDisabled();
    expect(screen.getAllByLabelText('选择 teacher_li')[0]).not.toBeDisabled();

    // Virtual row links preserve domain prefix.
    const profileLinks = screen.getAllByRole('link', { name: '主页' });
    expect(profileLinks[0]?.getAttribute('href')).toBe('/d/lab/user/88');
  });

  it('hides account management for users without PRIV_EDIT_SYSTEM (including PRIV_MANAGE_PUBLIC_MINDMAP only)', () => {
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap(
          'admin_accounts.html',
          {
            accounts: [makeVirtualRow()],
            total: 1,
            page: 1,
            pageSize: 50,
            pageCount: 1,
            filters: BASE_FILTERS,
            bindingAvailable: true,
            metadata: BASE_METADATA,
          },
          { priv: PRIV.PRIV_USER_PROFILE | PRIV.PRIV_MANAGE_PUBLIC_MINDMAP, role: 'teacher' },
        )}
      >
        <AdminAccountsPage />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('button', { name: /新建虚拟账号/ })).toBeNull();
  });

  it('creates a virtual account via POST create_virtual with domain prefix', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({
        ok: true,
        item: {
          uid: 105,
          uname: '数据结构教研室',
          bio: '负责数据结构课程公共导图',
          active: true,
          revision: 1,
          createdAt: '2026-12-29T12:00:00.000Z',
          updatedAt: '2026-12-29T12:00:00.000Z',
          disabledAt: null,
        },
        items: [],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_accounts.html', {
          accounts: [makeVirtualRow()],
          total: 1,
          page: 1,
          pageSize: 50,
          pageCount: 1,
          filters: { ...BASE_FILTERS, accountType: 'virtual' },
          bindingAvailable: true,
          metadata: BASE_METADATA,
        })}
      >
        <AdminAccountsPage />
      </BootstrapProvider>,
    );

    await user.click(screen.getByRole('button', { name: /新建虚拟账号/ }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/虚拟账号名称/), '数据结构教研室');
    await user.type(within(dialog).getByLabelText(/简介/), '负责数据结构课程公共导图');
    await user.click(within(dialog).getByRole('button', { name: '创建虚拟账号' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('/d/lab/admin/accounts');
    const params = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
    expect(params.get('operation')).toBe('create_virtual');
    expect(params.get('uname')).toBe('数据结构教研室');
    expect(params.get('bio')).toBe('负责数据结构课程公共导图');

    expect(await screen.findByText(/已创建虚拟\/课程组账号「数据结构教研室」（UID 105）/)).toBeInTheDocument();
  });

  it('loads authoritative bio/revision before editing a virtual row and submits update_virtual with expectedRevision', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/d/lab/admin/accounts/virtual') {
        return jsonResponse({
          canManage: true,
          items: [
            {
              uid: 88,
              uname: '算法课程组',
              bio: '原始简介',
              active: true,
              revision: 4,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-10T00:00:00.000Z',
              disabledAt: null,
            },
          ],
        });
      }
      return jsonResponse({
        ok: true,
        item: {
          uid: 88,
          uname: '算法与数据结构组',
          bio: '更新后的课程组简介',
          active: true,
          revision: 5,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-29T12:10:00.000Z',
          disabledAt: null,
        },
        items: [],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_accounts.html', {
          accounts: [makeVirtualRow({ virtualRevision: 2 })],
          total: 1,
          page: 1,
          pageSize: 50,
          pageCount: 1,
          filters: { ...BASE_FILTERS, accountType: 'virtual' },
          bindingAvailable: true,
          metadata: BASE_METADATA,
        })}
      >
        <AdminAccountsPage />
      </BootstrapProvider>,
    );

    const editButtons = screen.getAllByRole('button', { name: '编辑' });
    await user.click(editButtons[0]!);

    const dialog = await screen.findByRole('dialog');
    const nameInput = await within(dialog).findByLabelText(/虚拟账号名称/);
    const bioInput = within(dialog).getByLabelText(/简介/);
    expect(nameInput).toHaveValue('算法课程组');
    expect(bioInput).toHaveValue('原始简介');

    fireEvent.change(nameInput, { target: { value: '算法与数据结构组' } });
    fireEvent.change(bioInput, { target: { value: '更新后的课程组简介' } });
    await user.click(within(dialog).getByRole('button', { name: '保存修改' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [postUrl, postInit] = fetchMock.mock.calls[1]!;
    expect(String(postUrl)).toBe('/d/lab/admin/accounts');
    const params = postInit?.body instanceof URLSearchParams ? postInit.body : new URLSearchParams(String(postInit?.body || ''));
    expect(params.get('operation')).toBe('update_virtual');
    expect(params.get('uid')).toBe('88');
    expect(params.get('uname')).toBe('算法与数据结构组');
    expect(params.get('bio')).toBe('更新后的课程组简介');
    expect(params.get('expectedRevision')).toBe('4');

    expect(await screen.findByText(/已更新虚拟账号「算法与数据结构组」（版本号 v5）/)).toBeInTheDocument();
  });

  it('toggles a virtual account active state with destructive confirmation and expectedRevision', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const active = params.get('active') === 'true';
      const rev = Number(params.get('expectedRevision'));
      return jsonResponse({
        ok: true,
        item: {
          uid: 88,
          uname: '算法课程组',
          bio: '',
          active,
          revision: rev + 1,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-29T12:20:00.000Z',
          disabledAt: active ? null : '2026-12-29T12:20:00.000Z',
        },
        items: [],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_accounts.html', {
          accounts: [makeVirtualRow({ virtualRevision: 2 })],
          total: 1,
          page: 1,
          pageSize: 50,
          pageCount: 1,
          filters: { ...BASE_FILTERS, accountType: 'virtual' },
          bindingAvailable: true,
          metadata: BASE_METADATA,
        })}
      >
        <AdminAccountsPage />
      </BootstrapProvider>,
    );

    const disableButtons = screen.getAllByRole('button', { name: '停用' });
    await user.click(disableButtons[0]!);

    const confirm = await screen.findByRole('dialog');
    await user.click(within(confirm).getByRole('button', { name: '停用虚拟账号' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const firstParams = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(firstParams.get('operation')).toBe('toggle_virtual');
    expect(firstParams.get('uid')).toBe('88');
    expect(firstParams.get('active')).toBe('false');
    expect(firstParams.get('expectedRevision')).toBe('2');

    expect(await screen.findByText(/已停用虚拟账号「算法课程组」/)).toBeInTheDocument();

    // Now re-enable using updated revision 3.
    const enableButtons = screen.getAllByRole('button', { name: '启用' });
    await user.click(enableButtons[0]!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const secondParams = fetchMock.mock.calls[1]?.[1]?.body as URLSearchParams;
    expect(secondParams.get('operation')).toBe('toggle_virtual');
    expect(secondParams.get('active')).toBe('true');
    expect(secondParams.get('expectedRevision')).toBe('3');
  });
});

describe('adminAccountDetailPage permissions label and virtual account detail guard', () => {
  it('shows PRIV_MANAGE_PUBLIC_MINDMAP Chinese label and description in regular account permissions tab', () => {
    window.history.replaceState(null, '', '/d/lab/admin/accounts/10?view=permissions');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_account_detail.html', {
          detail: {
            account: {
              ...makeRegularRow(10),
              profileVersion: 'v1',
              avatar: '',
              qq: '',
              gender: 0,
              bio: '',
              registrationIps: [],
              lastLoginIp: '',
              disabled: null,
              banReason: '',
            },
            security: { hasTfa: false, authenticators: [], oauth: [], sessions: [], apiTokens: [] },
            memberships: [],
            groups: [],
            binding: { available: true, student: null },
            related: {
              submissionCount: 0,
              acceptedCount: 0,
              ownedProblems: 0,
              links: { submissions: '/record?uidOrName=10', ownedProblems: '/p?owner=10' },
            },
            activity: [],
            audit: [],
          },
          metadata: BASE_METADATA,
          returnTo: '/admin/accounts',
        })}
      >
        <AdminAccountDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('公共知识导图管理')).toBeInTheDocument();
    expect(screen.getByText(`PRIV_MANAGE_PUBLIC_MINDMAP · ${PRIV.PRIV_MANAGE_PUBLIC_MINDMAP}`)).toBeInTheDocument();
    expect(screen.getByText(/全局公共导图管理权限/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /返回账号列表/ }).getAttribute('href')).toBe('/d/lab/admin/accounts');
  });

  it('hides regular password/privilege/impersonate controls on virtual account detail page and supports virtual edits', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/d/lab/admin/accounts/88?view=permissions&action=impersonate');

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({
        ok: true,
        item: {
          uid: 88,
          uname: '程序设计教研组',
          bio: '新简介内容',
          active: true,
          revision: 4,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-29T12:30:00.000Z',
          disabledAt: null,
        },
        items: [],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_account_detail.html', {
          detail: {
            account: {
              ...makeVirtualRow({ virtualRevision: 3 }),
              profileVersion: 'v-ignored',
              avatar: '',
              qq: '',
              gender: 0,
              bio: '旧简介内容',
              registrationIps: [],
              lastLoginIp: '',
              disabled: null,
              banReason: '',
            },
            security: { hasTfa: false, authenticators: [], oauth: [], sessions: [], apiTokens: [] },
            memberships: [],
            groups: [],
            binding: { available: true, student: null },
            related: {
              submissionCount: 0,
              acceptedCount: 0,
              ownedProblems: 12,
              links: { submissions: '/record?uidOrName=88', ownedProblems: '/p?owner=88' },
            },
            activity: [],
            audit: [],
          },
          metadata: BASE_METADATA,
          returnTo: '/admin/accounts?accountType=virtual',
        })}
      >
        <AdminAccountDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('虚拟/课程组账号')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /切换账号/ })).toBeNull();
    expect(screen.queryByRole('tab', { name: '账号安全' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '权限与成员关系' })).toBeNull();
    expect(screen.queryByText('替换密码')).toBeNull();
    expect(screen.getByRole('link', { name: /查看公开主页/ }).getAttribute('href')).toBe('/d/lab/user/88');
    expect(screen.getByRole('link', { name: /返回账号列表/ }).getAttribute('href')).toBe(
      '/d/lab/admin/accounts?accountType=virtual',
    );

    const nameInput = screen.getByLabelText(/虚拟账号名称/);
    const bioInput = screen.getByLabelText(/简介/);
    fireEvent.change(nameInput, { target: { value: '程序设计教研组' } });
    fireEvent.change(bioInput, { target: { value: '新简介内容' } });
    await user.click(screen.getByRole('button', { name: /保存虚拟账号资料/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const params = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(params.get('operation')).toBe('update_virtual');
    expect(params.get('uid')).toBe('88');
    expect(params.get('uname')).toBe('程序设计教研组');
    expect(params.get('bio')).toBe('新简介内容');
    expect(params.get('expectedRevision')).toBe('3');
  });

  it('carries accountType=virtual in detail links from list and renders virtual_account.{create,update,toggle} audit logs with result=success', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/d/lab/admin/accounts?accountType=virtual&q=%E7%AE%97%E6%B3%95');

    const listView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_accounts.html', {
          accounts: [makeVirtualRow()],
          total: 1,
          page: 1,
          pageSize: 50,
          pageCount: 1,
          filters: { ...BASE_FILTERS, accountType: 'virtual', q: '算法' },
          bindingAvailable: true,
          metadata: BASE_METADATA,
        })}
      >
        <AdminAccountsPage />
      </BootstrapProvider>,
    );

    const detailLinks = screen.getAllByRole('link', { name: '查看档案' });
    const detailHref = detailLinks[0]?.getAttribute('href') ?? '';
    const detailUrl = new URL(detailHref, 'http://krypton.local');
    expect(detailUrl.pathname).toBe('/d/lab/admin/accounts/88');
    const carriedReturnTo = new URL(detailUrl.searchParams.get('returnTo') ?? '', 'http://krypton.local');
    expect(carriedReturnTo.pathname).toBe('/admin/accounts');
    expect(carriedReturnTo.searchParams.get('accountType')).toBe('virtual');
    expect(carriedReturnTo.searchParams.get('q')).toBe('算法');

    listView.unmount();

    // Open virtual account detail page and inspect 操作审计 tab
    window.history.replaceState(null, '', `${detailUrl.pathname}${detailUrl.search}`);
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_account_detail.html', {
          detail: {
            account: {
              ...makeVirtualRow({ virtualRevision: 3 }),
              profileVersion: 'v-ignored',
              avatar: '',
              qq: '',
              gender: 0,
              bio: '最新简介',
              registrationIps: [],
              lastLoginIp: '',
              disabled: null,
              banReason: '',
            },
            security: { hasTfa: false, authenticators: [], oauth: [], sessions: [], apiTokens: [] },
            memberships: [],
            groups: [],
            binding: { available: true, student: null },
            related: {
              submissionCount: 0,
              acceptedCount: 0,
              ownedProblems: 12,
              links: { submissions: '/record?uidOrName=88', ownedProblems: '/p?owner=88' },
            },
            activity: [],
            audit: [
              {
                _id: 'audit-toggle',
                type: 'virtual_account.toggle',
                time: '2026-12-29T12:20:00.000Z',
                operator: 2,
                operateIp: '10.0.0.12',
                result: 'success',
                before: { uname: '算法与数据结构组', active: true, revision: 2 },
                after: { uname: '算法与数据结构组', active: false, revision: 3 },
              },
              {
                _id: 'audit-update',
                type: 'virtual_account.update',
                time: '2026-12-29T12:10:00.000Z',
                operator: 2,
                operateIp: '10.0.0.12',
                result: 'success',
                before: { uname: '算法课程组', bio: '旧简介', revision: 1 },
                after: { uname: '算法与数据结构组', bio: '最新简介', revision: 2 },
              },
              {
                _id: 'audit-create',
                type: 'virtual_account.create',
                time: '2026-12-29T12:00:00.000Z',
                operator: 2,
                operateIp: '10.0.0.12',
                result: 'success',
                after: { uid: 88, uname: '算法课程组', bio: '旧简介', active: true, revision: 1 },
              },
            ],
          },
          metadata: BASE_METADATA,
          returnTo: '/admin/accounts?accountType=virtual&q=%E7%AE%97%E6%B3%95',
        })}
      >
        <AdminAccountDetailPage />
      </BootstrapProvider>,
    );

    await user.click(screen.getByRole('tab', { name: '操作审计' }));

    expect(screen.getByText('创建虚拟账号')).toBeInTheDocument();
    expect(screen.getByText('更新虚拟账号')).toBeInTheDocument();
    expect(screen.getByText('启停虚拟账号')).toBeInTheDocument();
    expect(screen.getAllByText('成功')).toHaveLength(3);
    expect(screen.queryByText('未知结果')).toBeNull();
    expect(screen.getAllByText(/操作者 UID 2 · IP 10\.0\.0\.12/)).toHaveLength(3);

    // Return link still preserves accountType=virtual + domain prefix after tab navigation
    const backHref = screen.getByRole('link', { name: /返回账号列表/ }).getAttribute('href') ?? '';
    const backUrl = new URL(backHref, 'http://krypton.local');
    expect(backUrl.pathname).toBe('/d/lab/admin/accounts');
    expect(backUrl.searchParams.get('accountType')).toBe('virtual');
    expect(backUrl.searchParams.get('q')).toBe('算法');
  });

  it('displays canonical gender labels (0=男, 1=女, 2=其他) and defaults unset gender to 2 (#33:T01-D-05)', async () => {
    const user = userEvent.setup();
    const renderGender = (gender?: number) =>
      render(
        <BootstrapProvider
          bootstrap={makeBootstrap('admin_account_detail.html', {
            detail: {
              account: {
                ...makeRegularRow(10),
                profileVersion: 'v1',
                avatar: '',
                qq: '',
                ...(gender === undefined ? {} : { gender }),
                bio: '',
                registrationIps: [],
                lastLoginIp: '',
                disabled: null,
                banReason: '',
              },
              security: { hasTfa: false, authenticators: [], oauth: [], sessions: [], apiTokens: [] },
              memberships: [],
              groups: [],
              binding: { available: true, student: null },
              related: {
                submissionCount: 0,
                acceptedCount: 0,
                ownedProblems: 0,
                links: { submissions: '/record?uidOrName=10', ownedProblems: '/p?owner=10' },
              },
              activity: [],
              audit: [],
            },
            metadata: BASE_METADATA,
            returnTo: '/admin/accounts',
          })}
        >
          <AdminAccountDetailPage />
        </BootstrapProvider>,
      );

    window.history.replaceState(null, '', '/d/lab/admin/accounts/10');
    const first = renderGender(1);
    const genderTrigger = screen.getByText('性别').parentElement?.parentElement?.querySelector('[role="combobox"]');
    expect(genderTrigger).not.toBeNull();
    expect(genderTrigger).toHaveTextContent('女');
    await user.click(genderTrigger!);
    expect(await screen.findByRole('option', { name: '男' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '女' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '其他' })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: '男' }));
    expect(genderTrigger).toHaveTextContent('男');
    first.unmount();

    const unset = renderGender(undefined);
    const unsetTrigger = screen.getByText('性别').parentElement?.parentElement?.querySelector('[role="combobox"]');
    expect(unsetTrigger).toHaveTextContent('其他');
    unset.unmount();
  });
});
