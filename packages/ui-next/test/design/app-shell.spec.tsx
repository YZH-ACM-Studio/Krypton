// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectGateClean } from './helpers.ts';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap';
import { AppShell } from '../../src/router';

const packageRoot = resolve(import.meta.dirname, '../..');
const SHELL_FILES = [
  'src/router.tsx',
  'src/main.tsx',
  'src/components/layout/sidebar.tsx',
  'src/components/layout/auth-shell.tsx',
  'src/components/layout/footer.tsx',
] as const;
const SIDEBAR_KEY = 'krypton:sidebar-collapsed';
const THEME_KEY = 'krypton:theme';

const originalMatchMedia = window.matchMedia;
const originalFetch = globalThis.fetch;

function readSource(file: string): string {
  return readFileSync(resolve(packageRoot, file), 'utf8');
}

function classTokens(element: Element): string[] {
  return (element.getAttribute('class') ?? '').split(/\s+/).filter((token) => token.length > 0);
}

function shellBootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-10-02T00:00:00.000Z',
    user: {
      id: 2,
      name: 'root',
      mail: 'root@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: {
      id: 'system',
      name: '主域',
      bulletin: '',
      avatar: '',
    },
    urls: {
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
      problemDetail: '/p/{pid}',
      contestDetail: '/contest/{tid}',
      homeworkDetail: '/homework/{tid}',
      trainingDetail: '/training/{tid}',
      discussionDetail: '/discuss/{did}',
      discussionNode: '/discuss/node/{name}',
      userDetail: '/user/{UID}',
      recordDetail: '/record/{rid}',
    },
    udict: {},
    page: {
      templateName: 'main.html',
      data: {},
    },
  };
}

function installMatchMedia(viewportPx: number): void {
  window.matchMedia = ((query: string) => {
    const minWidth = /^\(min-width:\s*(\d+)px\)$/.exec(query);
    const width = minWidth?.[1];
    const matches = width !== undefined && viewportPx >= Number(width);
    return {
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    };
  }) as unknown as typeof window.matchMedia;
}

function installFetch(): void {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ count: 0, docs: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));
  globalThis.fetch = fetchMock as typeof fetch;
}

function renderShell(bootstrap = shellBootstrap()): void {
  render(
    <BootstrapProvider bootstrap={bootstrap}>
      <AppShell />
    </BootstrapProvider>,
  );
}

// The mobile drawer is `fixed`. The rail is the in-flow aside. jsdom does not apply Tailwind `hidden`.
function visibleHomeLabels(): HTMLElement[] {
  return screen.queryAllByText('首页').filter((element) => {
    if (element.getAttribute('role') === 'tooltip' || element.closest('[role="tooltip"]') !== null) {
      return false;
    }
    const aside = element.closest('aside');
    if (!(aside instanceof HTMLElement)) {
      return false;
    }
    return !classTokens(aside).includes('fixed');
  });
}

beforeEach(() => {
  localStorage.removeItem(THEME_KEY);
  localStorage.removeItem(SIDEBAR_KEY);
  document.documentElement.classList.remove('dark');
  installFetch();
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  globalThis.fetch = originalFetch;
});

describe('app shell source', () => {
  it('drops the frosted theme toggle and reads the shared preference', () => {
    const source = readSource('src/router.tsx');
    expect(source).not.toContain('backdrop-blur');
    expect(source).not.toContain('THEME_KEY');
    expect(source).not.toContain('toggleTheme');
    expect(source).toContain('useThemePreference(');
    expect(source).toContain('has-[>[data-slot=page]]:p-0');
    expect(source).toContain('--workspace-h');
  });

  it('uses the icon rail and expanded sidebar widths', () => {
    const source = readSource('src/components/layout/sidebar.tsx');
    expect(source).not.toContain('rounded-[14px]');
    expect(source).not.toContain('text-[10px]');
    expect(source).toContain('w-14');
    expect(source).toContain('w-60');
  });

  it('wraps the router in MotionConfig reducedMotion user', () => {
    const source = readSource('src/main.tsx');
    expect(source).toContain('MotionConfig');
    expect(source).toContain('reducedMotion="user"');
  });

  it('is clean under design-gate --file', () => {
    expectGateClean([...SHELL_FILES]);
  });
});

describe('independent account entry', () => {
  async function openEntry(templateName: string, data: unknown = {}) {
    installMatchMedia(1366);
    const bs = shellBootstrap();
    bs.user.signedIn = false;
    bs.page = { templateName, data };
    renderShell(bs);
    await screen.findByRole('link', { name: 'Krypton 首页' });
  }

  it.each([
    ['user_login.html', '欢迎回来'],
    ['user_register.html', '创建账号'],
    ['user_register_with_code.html', '完成注册'],
    ['user_register_mail_sent.html', '验证邮件已发送'],
    ['user_lostpass.html', '找回密码'],
    ['user_lostpass_mail_sent.html', '重置邮件已发送'],
    ['user_lostpass_with_code.html', '重置密码'],
    ['telegram_login.html', '使用 Telegram 登录'],
  ])('renders %s without the main navigation', async (templateName, title) => {
    await openEntry(templateName);
    await screen.findByRole('heading', { name: title, level: 1 });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(document.querySelector('aside, footer, [data-slot="page"]')).toBeNull();
    expect(screen.getByRole('button', { name: '切换主题' })).toBeTruthy();
  });

  it('keeps native login fields, signing context and provider URLs with a fixed-width submit target', async () => {
    const path = '/collect/sign/demo';
    await openEntry('user_login.html', {
      signingReturn: path,
      signingAuthLinks: { login: '/sign/login', register: '/sign/register', lostpass: '/sign/reset', oauth: { example: '/sign/oauth' } },
      loginMethods: [{ id: 'example', text: '校园账号', name: '校园账号' }],
    });
    const submit = await screen.findByRole('button', { name: '登录' });
    expect(submit.dataset.variant).toBe('primary');
    expect(submit.dataset.size).toBe('lg');
    expect(classTokens(submit)).toContain('w-full');
    expect(submit.getAttribute('type')).toBe('submit');
    const form = submit.closest('form')!;
    expect(form.method).toBe('post');
    expect(form.hasAttribute('action')).toBe(false);
    const password = screen.getByLabelText('密码');
    expect(password.getAttribute('autocomplete')).toBe('current-password');
    fireEvent.change(screen.getByLabelText('账号'), { target: { value: 'alice' } });
    fireEvent.change(password, { target: { value: 'sample' } });
    fireEvent.click(screen.getByRole('button', { name: '显示密码' }));
    expect(password.getAttribute('type')).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }));
    expect(password.getAttribute('type')).toBe('password');
    expect(Object.fromEntries(new FormData(form))).toEqual({ uname: 'alice', password: 'sample', collectSign: path });
    expect(screen.getByText('立即注册').getAttribute('href')).toBe('/sign/register');
    expect(screen.getByText('忘记密码？').getAttribute('href')).toBe('/sign/reset');
    expect(screen.getByText('校园账号').getAttribute('href')).toBe('/sign/oauth');
    fireEvent.submit(form);
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent(window, new Event('pageshow'));
    expect(submit.hasAttribute('disabled')).toBe(false);
    fireEvent.submit(form);
    fireEvent.input(password, { target: { value: 'new sample' } });
    expect(submit.hasAttribute('disabled')).toBe(false);
  });

  it('renders loginMethods OAuth links and hides password form when builtInLogin is false (#33:T01-D-03)', async () => {
    const original = window.location.href;
    window.history.replaceState(null, '', '/d/class/login');
    try {
      await openEntry('user_login.html', {
        builtInLogin: false,
        loginMethods: [{ id: 'github', text: 'GitHub', name: 'GitHub' }],
      });
      const oauthLink = await screen.findByRole('link', { name: 'GitHub' });
      expect(oauthLink.getAttribute('href')).toBe('/d/class/oauth/github/login');
      expect(screen.queryByLabelText('账号')).toBeNull();
      expect(screen.queryByLabelText('密码')).toBeNull();
      expect(screen.queryByRole('button', { name: '登录' })).toBeNull();
    } finally {
      window.history.replaceState(null, '', original);
    }
  });

  it('renders self-service account deletion form for user_delete.html (#33:T01-D-04)', async () => {
    const bs = shellBootstrap();
    bs.user.signedIn = true;
    bs.page = {
      templateName: 'user_delete.html',
      data: {
        pending: false,
        graceDays: 7,
        actionUrl: '/d/class/user/delete',
        guidance: '提交当前密码确认后，账号将在 7 天宽限期结束后执行删除清理。',
      },
    };
    installMatchMedia(1366);
    renderShell(bs);
    const passwordInput = await screen.findByLabelText('当前密码');
    expect(passwordInput.getAttribute('type')).toBe('password');
    expect(passwordInput.getAttribute('name')).toBe('password');
    const form = passwordInput.closest('form')!;
    expect(form.getAttribute('method')).toBe('post');
    expect(form.getAttribute('action')).toBe('/d/class/user/delete');
    expect(screen.getAllByText(/7 天/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /确认删除/ })).toBeTruthy();
  });

  it.each(['user_register_with_code.html', 'user_lostpass_with_code.html'])('checks confirmation for %s and accepts corrections', async (templateName) => {
    await openEntry(templateName, { mail: 'a@example.org', uname: 'alice' });
    const first = await screen.findByLabelText('新密码');
    const second = screen.getByLabelText<HTMLInputElement>('确认密码');
    const form = second.form!;
    expect(first.getAttribute('autocomplete')).toBe('new-password');
    expect(second.name).toBe('verifyPassword');
    fireEvent.input(first, { target: { value: 'example' } });
    fireEvent.input(second, { target: { value: 'different' } });
    expect(fireEvent.submit(form)).toBe(false);
    expect(second.validationMessage).toContain('不一致');
    fireEvent.input(first, { target: { value: 'different' } });
    expect(second.validity.valid).toBe(true);
    expect(fireEvent.submit(form)).toBe(true);
  });

  it('keeps a failed login inside the same independent screen', async () => {
    const original = window.location.href;
    window.history.replaceState(null, '', '/d/class/login');
    try {
      await openEntry('error.html', {
        error: { name: 'LoginError', errorCode: 'LoginError', code: 403, status: 403, message: '密码有误。', params: [] },
      });
      await screen.findByRole('button', { name: '返回' });
      expect(screen.getByText('密码有误。')).toBeTruthy();
      expect(screen.queryByLabelText('打开菜单')).toBeNull();
    } finally {
      window.history.replaceState(null, '', original);
    }
  });
});

describe('logout', () => {
  const logout = '/d/class/logout';

  function renderAccountPage(templateName: string, signedIn = true) {
    installMatchMedia(1366);
    const bs = shellBootstrap();
    bs.user.signedIn = signedIn;
    bs.urls.logout = logout;
    bs.page = { templateName, data: {} };
    renderShell(bs);
  }

  function expectLogoutPost(control: HTMLElement) {
    const submissions: string[] = [];
    const capture = (event: SubmitEvent) => {
      event.preventDefault();
      if (event.target instanceof HTMLFormElement) {
        submissions.push(`${event.target.method} ${event.target.getAttribute('action')}`);
      }
    };
    document.addEventListener('submit', capture);
    try {
      fireEvent.click(control);
    } finally {
      document.removeEventListener('submit', capture);
    }
    expect(submissions).toEqual([`post ${logout}`]);
  }

  it('posts from the avatar menu without navigating to a confirmation page', async () => {
    renderAccountPage('main.html');
    fireEvent.click(screen.getByRole('button', { name: 'root' }));
    const action = await screen.findByRole('menuitem', { name: '退出登录' });
    expect(action.tagName).toBe('BUTTON');
    expectLogoutPost(action);
  });

  it('keeps direct visits on a standalone confirmation page', async () => {
    renderAccountPage('user_logout.html');
    await screen.findByRole('heading', { name: '确认退出登录？' });
    expect(screen.getByRole('link', { name: '取消' }).getAttribute('href')).toBe('/');
    expect(screen.getByRole('link', { name: 'Krypton 首页' })).toBeTruthy();
    expect(document.querySelector('aside, footer')).toBeNull();
    expectLogoutPost(screen.getByRole('button', { name: '退出登录' }));
  });

  it('posts directly from the client notice when signed in', async () => {
    renderAccountPage('client_required_notice.html');
    expectLogoutPost(await screen.findByRole('button', { name: '退出登录' }));
  });

  it('hides logout on the client notice when the session is already cleared', async () => {
    renderAccountPage('client_required_notice.html', false);
    await screen.findByText('该时间段禁止普通网页登录');
    expect(screen.queryByText('退出登录')).toBeNull();
  });
});

describe('default app shell', () => {
  it('shows the system theme control and applies dark from the dark control', () => {
    installMatchMedia(1280);
    renderShell();
    expect(screen.getAllByLabelText('跟随系统').length).toBeGreaterThan(0);
    const darkControl = screen.getAllByLabelText('暗色')[0];
    if (!(darkControl instanceof HTMLElement)) {
      throw new TypeError('expected a dark theme control');
    }
    fireEvent.click(darkControl);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem(THEME_KEY)).toBe('dark');
  });

  it('expands the sidebar at 1280px when no preference is stored', () => {
    installMatchMedia(1280);
    renderShell();
    expect(visibleHomeLabels().length).toBeGreaterThan(0);
  });

  it('collapses the sidebar between 1024px and 1279px when no preference is stored', () => {
    installMatchMedia(1024);
    renderShell();
    expect(visibleHomeLabels().length).toBe(0);
  });

  it('lets a stored collapsed preference override the wide default', () => {
    localStorage.setItem(SIDEBAR_KEY, '1');
    installMatchMedia(1280);
    renderShell();
    expect(visibleHomeLabels().length).toBe(0);
  });

  it('lets a stored expanded preference override the tablet default', () => {
    localStorage.setItem(SIDEBAR_KEY, '0');
    installMatchMedia(1024);
    renderShell();
    expect(visibleHomeLabels().length).toBeGreaterThan(0);
  });

  it('sets --workspace-h from 48px before the first measurement', () => {
    installMatchMedia(1280);
    renderShell();
    const styled = document.querySelector('[style*="--workspace-h"]');
    expect(styled).toBeInstanceOf(HTMLElement);
    expect(styled?.getAttribute('style') ?? '').toContain('calc(100dvh - 48px)');
  });
});
