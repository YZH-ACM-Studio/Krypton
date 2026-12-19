// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { PRIV } from '../src/lib/perms';
import { ExamContestPage } from '../src/pages/exam-mode/contest';
import { PageResolver } from '../src/pages/resolver';
import { UserDetailPage } from '../src/pages/user';

const packageRoot = resolve(import.meta.dirname, '..');

function readUiSource(relPath: string): string {
  return readFileSync(resolve(packageRoot, relPath), 'utf8');
}

function hasStaticRuntimeImport(source: string, moduleId: string): boolean {
  const escaped = moduleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^import\\s+(?!type\\b)[^\\n]*\\s+from\\s+['"]${escaped}['"]`, 'm').test(source);
}

vi.mock('@/components/ui/echart', async () => {
  const { createElement: h } = await import('react');
  return {
    EChart({ className }: { option: unknown; className?: string }) {
      return h('div', { 'data-testid': 'b6-mock-echart', className });
    },
  };
});

function makeBootstrap(templateName: string, data: unknown, priv = 0): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-19T00:00:00.000Z',
    user: {
      id: 7,
      name: 'alice',
      mail: 'alice@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 10,
      bio: '',
      priv,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
      canManageAnnouncements: priv > 0,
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
    },
    udict: {},
    page: { templateName, data },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('perf-050: ExamContestPage lazy route and markdown boundaries', () => {
  it('replaces all heavy static page and markdown imports with React.lazy inside keyed Suspense', () => {
    const src = readUiSource('src/pages/exam-mode/contest.tsx');
    for (const mod of [
      '@/components/markdown-renderer',
      '@/pages/contests',
      '@/pages/contest-manage',
      '@/pages/discussion-manage',
      '@/pages/discussions',
      '@/pages/exam-mode/workspace',
      '@/pages/problem-detail',
      '@/pages/problem-submit',
      '@/pages/records',
    ]) {
      expect(hasStaticRuntimeImport(src, mod), `contest.tsx must not statically import ${mod}`).toBe(false);
      expect(src).toContain(`import('${mod}')`);
    }
    expect(src).toContain('<Suspense key={template}');
  });

  it('renders ExamAnnouncementsPage and lazily resolves MarkdownView and MarkdownEditor only when needed', async () => {
    const emptyView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('exam_contest.html', {
          examMode: {
            enabled: true,
            contestId: 'c1',
            contentTemplate: 'exam_announcements.html',
            activeSection: 'announcements',
            urls: { home: '/exam-mode/c1', problems: '/exam-mode/c1/problems', records: '/exam-mode/c1/record', announcements: '/exam-mode/c1/announcements' },
          },
          tdoc: { docId: 'c1', title: '模拟机考', pids: [1001] },
          pdict: { 1001: { title: 'A+B' } },
          tcdocs: [],
          canSubmitClarification: false,
        })}
      >
        <ExamContestPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('公告与答疑')).toBeInTheDocument();
    expect(screen.getByText('暂无比赛公告')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/在此输入 Markdown 内容/)).toBeNull();
    emptyView.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('exam_contest.html', {
          examMode: {
            enabled: true,
            contestId: 'c1',
            contentTemplate: 'exam_announcements.html',
            activeSection: 'announcements',
            urls: { home: '/exam-mode/c1', problems: '/exam-mode/c1/problems', records: '/exam-mode/c1/record', announcements: '/exam-mode/c1/announcements' },
          },
          tdoc: { docId: 'c1', title: '模拟机考', pids: [1001] },
          pdict: { 1001: { title: 'A+B' } },
          tcdocs: [{ _id: 'tc1', owner: 0, subject: '0', content: '**延迟加载的考试广播**', reply: [] }],
          canSubmitClarification: true,
          previewMode: false,
        })}
      >
        <ExamContestPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('延迟加载的考试广播')).toBeInTheDocument();
    expect(await screen.findByPlaceholderText(/在此输入 Markdown 内容/)).toBeInTheDocument();
  });
});

describe('perf-069: SetWorkspacePage lazy section and editor boundaries', () => {
  it('keeps set-workspace/page.tsx free of static runtime imports for sub-pages and sections', () => {
    const src = readUiSource('src/pages/set-workspace/page.tsx');
    for (const mod of ['./program-page', './objective-page', './overview', './sections']) {
      expect(hasStaticRuntimeImport(src, mod), `set-workspace/page.tsx must not statically import ${mod}`).toBe(false);
      expect(src).toContain(`import('${mod}')`);
    }
    expect(src).not.toContain('@/components/krypton-ide');
    expect(src).not.toContain('@/components/markdown-renderer');
    expect(src).toContain('<Suspense');
  });
});

describe('perf-082: UserDetailPage lazy rating chart and markdown bio', () => {
  it('keeps user.tsx free of static ECharts, tooltip, and markdown-renderer imports', () => {
    const src = readUiSource('src/pages/user.tsx');
    for (const mod of ['echarts/core', '@/components/ui/echart', '@/components/ui/tooltip', '@/components/markdown-renderer']) {
      expect(hasStaticRuntimeImport(src, mod), `user.tsx must not statically import ${mod}`).toBe(false);
    }
    expect(src).not.toContain('MarkdownEditor');
    expect(src).toContain("import('./user-rating-chart')");
    expect(src).toContain("import('@/components/markdown-renderer')");
  });

  it('lazy-loads MarkdownView only when bio is non-empty and UserRatingChart only when history is non-empty', async () => {
    const plain = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('user_detail.html', {
          udoc: { _id: 7, uname: 'alice', bio: '' },
          profileStats: { nSubmit: 5, nAccept: 3, rp: 10, rank: 1 },
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByText('个人简介')).toBeNull();
    expect(screen.queryByTestId('b6-mock-echart')).toBeNull();
    plain.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('user_detail.html', {
          udoc: { _id: 7, uname: 'alice', bio: '**延迟加载的个人简介**' },
          profileStats: { nSubmit: 5, nAccept: 3, rp: 10, rank: 1 },
          externalRating: {
            codeforces: { handle: 'alice-cf', rating: 1800, fetchedAt: '2026-01-01T00:00:00.000Z', publicShow: true },
          },
          externalRatingHistory: {
            codeforces: [{ ratedAt: '2026-01-01T00:00:00.000Z', rating: 1800, contestName: 'CF Round 1000' }],
          },
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('延迟加载的个人简介')).toBeInTheDocument();
    expect(await screen.findByTestId('b6-mock-echart')).toBeInTheDocument();
  });
});

describe('perf-081: user-account route splitting and lazy settings controls', () => {
  it('wires 4 independent lazyPage routes in resolver.tsx with zero heavy cross-imports', () => {
    const resolverSrc = readUiSource('src/pages/resolver.tsx');
    expect(resolverSrc).toContain("import('@/pages/user-account-settings-page')");
    expect(resolverSrc).toContain("import('@/pages/user-account-security-page')");
    expect(resolverSrc).toContain("import('@/pages/user-account-messages-page')");
    expect(resolverSrc).toContain("import('@/pages/user-account-files-page')");
    expect(resolverSrc).toContain("'home_settings.html': UserSettingsPage");
    expect(resolverSrc).toContain("'home_security.html': UserSecurityPage");
    expect(resolverSrc).toContain("'home_messages.html': UserMessagesPage");
    expect(resolverSrc).toContain("'home_files.html': UserFilesPage");

    const shellSrc = readUiSource('src/pages/user-account-shell.tsx');
    const securitySrc = readUiSource('src/pages/user-account.tsx');
    const filesSrc = readUiSource('src/pages/user-account-files-page.tsx');
    const settingsSrc = readUiSource('src/pages/user-account-settings-page.tsx');
    const messagesSrc = readUiSource('src/pages/user-account-messages-page.tsx');

    for (const [name, src] of [
      ['user-account-shell.tsx', shellSrc],
      ['user-account.tsx', securitySrc],
      ['user-account-files-page.tsx', filesSrc],
    ] as const) {
      for (const heavy of ['@/components/markdown-renderer', '@/components/uploader', './messages', 'RedeemDialogButton']) {
        expect(src, `${name} must not reference ${heavy}`).not.toContain(heavy);
      }
    }

    expect(hasStaticRuntimeImport(settingsSrc, '@/components/uploader')).toBe(false);
    expect(hasStaticRuntimeImport(settingsSrc, '@/components/markdown-renderer')).toBe(false);
    expect(settingsSrc).toContain("import('@/components/uploader')");
    expect(settingsSrc).toContain("import('@/components/markdown-renderer')");
    expect(settingsSrc).not.toContain('./messages');

    expect(messagesSrc).not.toContain('@/components/uploader');
    expect(messagesSrc).not.toContain('@/components/markdown-renderer');
  });

  it('renders all 4 split user-account routes via PageResolver and lazy-loads avatar/markdown fields on demand', async () => {
    const settingsView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('home_settings.html', {
          category: 'account',
          settings: [
            { key: 'avatar', name: '头像', family: 'setting_info', type: 'avatar', flag: 0 },
            { key: 'bio', name: '个人简介', family: 'setting_info', type: 'markdown', flag: 0 },
          ],
          current: { avatar: '', bio: '初始简介' },
        })}
      >
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('学生身份')).toBeInTheDocument();
    expect(await screen.findByPlaceholderText(/在此输入 Markdown 内容/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /上传头像|更换头像/ })).toBeInTheDocument();
    settingsView.unmount();

    const securityView = render(
      <BootstrapProvider bootstrap={makeBootstrap('home_security.html', { sessions: [] })}>
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('修改用户名')).toBeInTheDocument();
    expect(screen.getByText('活跃会话')).toBeInTheDocument();
    securityView.unmount();

    const filesView = render(
      <BootstrapProvider bootstrap={makeBootstrap('home_files.html', { files: [] })}>
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('上传文件')).toBeInTheDocument();
    expect(screen.getByText('暂无文件')).toBeInTheDocument();
    filesView.unmount();

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ messages: {} })));
    render(
      <BootstrapProvider bootstrap={makeBootstrap('home_messages.html', { messages: {} })}>
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByPlaceholderText(/搜索用户/)).toBeInTheDocument();
  });
});

describe('perf-034: announcement route and modal splitting', () => {
  it('wires 5 independent lazyPage targets in resolver.tsx and keeps list/categories free of markdown and select', () => {
    const resolverSrc = readUiSource('src/pages/resolver.tsx');
    expect(resolverSrc).toContain("import('@/pages/announcement')");
    expect(resolverSrc).toContain("import('@/pages/announcement/detail')");
    expect(resolverSrc).toContain("import('@/pages/announcement/admin-list')");
    expect(resolverSrc).toContain("import('@/pages/announcement/admin-editor')");
    expect(resolverSrc).toContain("import('@/pages/announcement/admin-categories')");

    for (const file of [
      'src/pages/announcement/shared.tsx',
      'src/pages/announcement/index.tsx',
      'src/pages/announcement/admin-list.tsx',
      'src/pages/announcement/admin-categories.tsx',
    ]) {
      const src = readUiSource(file);
      expect(src, `${file} must not reference markdown-renderer`).not.toContain('@/components/markdown-renderer');
      expect(src, `${file} must not reference ui/select`).not.toContain('@/components/ui/select');
    }

    const detailSrc = readUiSource('src/pages/announcement/detail.tsx');
    expect(hasStaticRuntimeImport(detailSrc, '@/components/markdown-renderer')).toBe(false);
    expect(detailSrc).toContain("import('@/components/markdown-renderer')");
    expect(detailSrc).not.toContain('@/components/ui/select');

    const editorSrc = readUiSource('src/pages/announcement/admin-editor.tsx');
    expect(hasStaticRuntimeImport(editorSrc, '@/components/markdown-renderer')).toBe(false);
    expect(hasStaticRuntimeImport(editorSrc, '@/components/ui/select')).toBe(false);
    expect(editorSrc).toContain("import('@/components/markdown-renderer')");
    expect(editorSrc).toContain("import('@/components/ui/select')");

    const categoriesSrc = readUiSource('src/pages/announcement/admin-categories.tsx');
    expect(categoriesSrc).not.toContain('@/components/ui/dialog');
    expect(categoriesSrc).toContain("import('./category-editor-dialog')");
  });

  it('renders announcement routes via PageResolver and mounts CategoryEditorDialog lazily when opened', async () => {
    const category = { _id: 'c1', key: 'notice', name: '通知', color: 'blue', order: 1, hidden: false, builtin: true };
    const doc = {
      _id: 'a1',
      scope: 'domain' as const,
      domainId: 'system',
      owner: 7,
      title: '秋季赛事通知',
      content: '**公告正文懒加载渲染**',
      category: 'notice',
      hidden: false,
      pin: true,
      sortOrder: 0,
      publishAt: '2026-12-19T00:00:00.000Z',
      unpublishAt: null,
      views: 42,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };

    const listView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('announce_list.html', {
          docs: [doc],
          total: 1,
          page: 1,
          limit: 20,
          category: '',
          categories: [category],
        })}
      >
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('秋季赛事通知')).toBeInTheDocument();
    listView.unmount();

    const detailView = render(
      <BootstrapProvider bootstrap={makeBootstrap('announce_detail.html', { doc, category })}>
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('秋季赛事通知')).toBeInTheDocument();
    expect(await screen.findByText('公告正文懒加载渲染')).toBeInTheDocument();
    detailView.unmount();

    const adminListView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_announce_list.html', {
          docs: [doc],
          categories: [category],
          canEditGlobal: true,
        }, PRIV.PRIV_EDIT_SYSTEM)}
      >
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByRole('button', { name: /保存顺序/ })).toBeInTheDocument();
    adminListView.unmount();

    const adminEditorView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_announce_edit.html', {
          doc,
          categories: [category],
          canEditGlobal: true,
        }, PRIV.PRIV_EDIT_SYSTEM)}
      >
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByPlaceholderText(/在此输入 Markdown 内容/)).toBeInTheDocument();
    expect(await screen.findByLabelText(/分类/)).toBeInTheDocument();
    adminEditorView.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_announce_categories.html', {
          categories: [category],
        }, PRIV.PRIV_EDIT_SYSTEM)}
      >
        <PageResolver />
      </BootstrapProvider>,
    );
    const addBtn = await screen.findByRole('button', { name: /新增分类/ });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(addBtn);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText(/显示名称/)).toBeInTheDocument();
  });
});
