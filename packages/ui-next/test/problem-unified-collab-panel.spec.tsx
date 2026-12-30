import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProblemUnifiedCollabPanel } from '../src/components/collab/unified-collab-panel';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { ProblemConfigEditor } from '../src/pages/problem-config-editor';
import { ProblemFilesPage } from '../src/pages/problem-manage';

vi.mock('../src/components/krypton-ide', () => ({
  KryptonIDE: ({ value, mode }: { value: string; mode?: string }) => (
    <textarea aria-label="YAML" data-mode={mode || ''} value={value} readOnly={mode === 'readonly'} onChange={() => {}} />
  ),
}));

vi.mock('../src/components/domain-user-search', () => ({
  loadDomainUsers: vi.fn(async () => [{ _id: 9, uname: 'alice', mail: 'alice@example.com' }]),
  domainUserSearchLabel: (user: { uname?: string; _id: number }) => user.uname || `uid:${user._id}`,
  DomainUserSearchOption: ({ user }: { user: { uname?: string; _id: number } }) => <span>{user.uname || user._id}</span>,
}));

const workspaceRoot = resolve(import.meta.dirname, '../../..');

function makeBootstrap(templateName: string, data: unknown): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-25T00:00:00Z',
    user: {
      id: 2,
      name: 'teacher',
      mail: 'teacher@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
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
      domains: '/home/domain',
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
      status: '/status',
      problemDetail: '/p/__PID__',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
      trainingDetail: '/training/__TID__',
      discussionDetail: '/discuss/__DID__',
      discussionNode: '/discuss/node/__TYPE__/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: { templateName, data },
  };
}

describe('w3 ProblemUnifiedCollabPanel & view_data read-only UI', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {});

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('loads unified collaborators, shows attribution & reopen button, grants preset + expanded custom caps + task scope, and revokes cleanly', async () => {
    const fetchCalls: Array<{ url: string; method: string; body?: FormData }> = [];
    let getCount = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      fetchCalls.push({ url, method, body: init?.body instanceof FormData ? init.body : undefined });

      if (url.endsWith('/p/42/collaborators') && method === 'GET') {
        getCount += 1;
        return new Response(
          JSON.stringify({
            collaborators: [
              {
                uid: 7,
                permitId: '507f1f77bcf86cd799439011',
                role: 'verifier',
                preset: 'data_contributor',
                capabilities: ['view_statement', 'view_data', 'submit_verify', 'edit_data', 'edit_reference'],
                viaContest: null,
                note: '造数据',
                grantedBy: 1,
                grantedAt: '2026-12-25T00:00:00.000Z',
                canRevoke: true,
                canSelfRevoke: false,
                contributions: [
                  {
                    _id: 'c1',
                    scope: 'data',
                    active: true,
                    status: 'completed',
                    note: '造数据',
                    assignedBy: 1,
                    assignedAt: '2026-12-25T00:00:00.000Z',
                    firstCompletedAt: '2026-12-25T01:00:00.000Z',
                  },
                ],
              },
            ],
            udict: {
              1: { _id: 1, uname: 'owner' },
              7: { _id: 7, uname: 'bob' },
            },
            grantableRoles: ['verifier', 'author'],
            grantablePresets: ['viewer', 'verifier', 'statement_editor', 'data_contributor', 'tag_contributor', 'custom'],
            canManageCollaborators: true,
            canManageContributions: true,
            canManageMaintainers: false,
            managed: true,
            hasActiveAuthor: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_edit.html', {})}>
        <ProblemUnifiedCollabPanel pid="P5042" pdocId={42} canManageCollaborators canManageContributions />
      </BootstrapProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('bob')).toBeInTheDocument();
    });
    expect(screen.getByText('数据与标程协作')).toBeInTheDocument();
    expect(screen.getByText(/数据贡献署名：首次完成于/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重开数据待办' })).toBeInTheDocument();

    // Open grant dialog, check managed author disabled state, expand 8 capabilities
    fireEvent.click(screen.getByRole('button', { name: '添加协作者' }));
    const dialog = screen.getByRole('dialog');
    const authorBtn = within(dialog).getByRole('button', { name: /主创出题人/ });
    expect(authorBtn).toBeDisabled();

    // Select statement_editor preset and expand fine-grained capabilities
    fireEvent.click(within(dialog).getByRole('button', { name: /题面编辑/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /展开细粒度权限/ }));

    expect(within(dialog).getByText('查看题面')).toBeInTheDocument();
    expect(within(dialog).getByText('只读测试数据')).toBeInTheDocument();
    expect(within(dialog).getByText('编辑题面')).toBeInTheDocument();
    expect(within(dialog).getByText('编辑测试数据')).toBeInTheDocument();
    expect(within(dialog).getByText('编辑标程')).toBeInTheDocument();
    expect(within(dialog).getByText('编辑标签与元数据')).toBeInTheDocument();
    expect(within(dialog).getByText('管理协作者')).toBeInTheDocument();

    // Toggle an extra atomic capability -> switches to 自定义组合
    const editRefLabel = within(dialog).getByText('编辑标程').closest('label')!;
    fireEvent.click(within(editRefLabel).getByRole('checkbox'));
    expect(within(dialog).getByText('自定义组合')).toBeInTheDocument();

    // Opt in to data contribution task
    const dataTaskLabel = within(dialog).getByText(/数据贡献待办/).closest('label')!;
    fireEvent.click(within(dataTaskLabel).getByRole('checkbox'));

    // Search & pick user alice
    const searchInput = within(dialog).getByPlaceholderText('输入 UID / 用户名 / 邮箱搜索');
    fireEvent.focus(searchInput);
    fireEvent.change(searchInput, { target: { value: 'alice' } });
    await waitFor(() => {
      expect(screen.getByText('alice')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('alice'));

    fireEvent.click(within(dialog).getByRole('button', { name: '保存授权' }));

    await waitFor(() => {
      expect(fetchCalls.some((c) => c.url.endsWith('/p/42/collaborators') && c.method === 'POST')).toBe(true);
    });
    const postCall = fetchCalls.find((c) => c.url.endsWith('/p/42/collaborators') && c.method === 'POST')!;
    expect(postCall.body?.get('uid')).toBe('9');
    expect(postCall.body?.get('preset')).toBe('custom');
    expect(JSON.parse(String(postCall.body?.get('capabilities')))).toEqual(['view_statement', 'edit_statement', 'edit_reference']);
    expect(postCall.body?.get('contributionScopes')).toBe('data');
    expect(String(postCall.body?.get('requestId') || '')).not.toBe('');

    // Revoke bob
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    const revokeDialog = screen.getByRole('dialog');
    fireEvent.click(within(revokeDialog).getByRole('button', { name: '确认' }));
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.url.endsWith('/p/42/collaborators/revoke') && c.method === 'POST')).toBe(true);
    });
    expect(getCount).toBeGreaterThanOrEqual(2);
  });

  it('renders ProblemConfigEditor read-only mode for view_data users without Save, Upload, Auto-pair, or Add buttons', async () => {
    render(
      <ProblemConfigEditor
        problemUrl="/p/100"
        pdoc={{ pid: 'P100', title: 'Sample' }}
        files={[{ name: '1.in', size: 10 }, { name: '1.out', size: 10 }]}
        initialYaml={'type: default\ntime: 1s\n'}
        readOnly
      />,
    );

    expect(screen.getByText(/当前为测试数据只读权限/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /上传/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /新建/ })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    await waitFor(() => {
      const yamlArea = screen.getByRole('textbox', { name: 'YAML' });
      expect(yamlArea).toHaveAttribute('readonly');
      expect(yamlArea).toHaveAttribute('data-mode', 'readonly');
    });
  });

  it('renders ProblemFilesPage read-only mode for view_data users: hides Upload/Rename/Delete/Generate while keeping download', () => {
    const bs = makeBootstrap('problem_files.html', {
      pdoc: { docId: 100, pid: 'P100', title: 'Sample' },
      problemAuthoringCapabilities: {
        canViewData: true,
        canEditData: false,
        canEditContent: false,
        canViewSelfCheck: true,
        canRunSelfCheck: true,
      },
      testdata: [{ name: '1.in', size: 12 }, { name: 'std.cpp', size: 30 }],
      additional_file: [],
    });

    render(
      <BootstrapProvider bootstrap={bs}>
        <ProblemFilesPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText(/当前为测试数据只读权限/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /上传/ })).toBeNull();
    expect(screen.queryByText('生成测试数据')).toBeNull();
    expect(screen.getByRole('button', { name: '1.in' })).toBeInTheDocument();

    // Selecting a file shows Download, never Rename or Delete
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    expect(screen.getByRole('button', { name: /下载 \(1\)/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重命名/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /删除/ })).toBeNull();
  });

  it('mounts ProblemUnifiedCollabPanel across programming and all 7 structured problem editors', () => {
    const editorFiles = [
      'packages/ui-next/src/pages/problem-edit.tsx',
      'packages/ui-next/src/pages/basic-objective-editors.tsx',
      'packages/ui-next/src/pages/subjective-editor.tsx',
      'packages/ui-next/src/pages/structured-code-editors.tsx',
    ];
    for (const rel of editorFiles) {
      const source = readFileSync(resolve(workspaceRoot, rel), 'utf8');
      expect(source, rel).toContain('<ProblemUnifiedCollabPanel');
      expect(source, rel).toContain('canManageCollaborators');
    }
    const structuredCodeSource = readFileSync(resolve(workspaceRoot, 'packages/ui-next/src/pages/structured-code-editors.tsx'), 'utf8');
    expect(structuredCodeSource).toContain("operation: 'save_structured_cases'");
  });

  it('disables ungrantable presets and capabilities for delegated subset grantors and picks a grantable default preset', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/p/42/collaborators')) {
        return new Response(
          JSON.stringify({
            collaborators: [],
            udict: {},
            grantablePresets: ['viewer', 'statement_editor', 'custom'],
            grantableCapabilities: ['view_statement', 'edit_statement', 'manage_collaborators'],
            canManageCollaborators: true,
            canManageContributions: false,
            canManageMaintainers: false,
            managed: false,
            hasActiveAuthor: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_edit.html', {})}>
        <ProblemUnifiedCollabPanel pid="P5042" pdocId={42} canManageCollaborators />
      </BootstrapProvider>,
    );

    const addButton = await screen.findByRole('button', { name: '添加协作者' });
    await waitFor(() => expect(addButton).toBeEnabled());
    fireEvent.click(addButton);

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: /只读验题人/ })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: /数据与标程协作/ })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: /标签与元数据协作/ })).toBeDisabled();
    const viewerBtn = within(dialog).getByRole('button', { name: /仅查看题面/ });
    const statementBtn = within(dialog).getByRole('button', { name: /题面编辑/ });
    expect(viewerBtn).toBeEnabled();
    expect(viewerBtn).toHaveAttribute('aria-pressed', 'true');
    expect(statementBtn).toBeEnabled();
    fireEvent.click(statementBtn);

    fireEvent.click(within(dialog).getByRole('button', { name: /展开细粒度权限/ }));
    for (const lockedLabel of ['只读测试数据', '编辑测试数据', '编辑标程', '编辑标签与元数据']) {
      const capLabel = within(dialog).getByText(lockedLabel).closest('label')!;
      expect(within(capLabel).getByRole('checkbox')).toBeDisabled();
    }
    const viewStmtLabel = within(dialog).getByText('查看题面').closest('label')!;
    expect(within(viewStmtLabel).getByRole('checkbox')).toBeChecked();
    expect(within(viewStmtLabel).getByRole('checkbox')).toBeDisabled();
    const editStmtLabel = within(dialog).getByText('编辑题面').closest('label')!;
    expect(within(editStmtLabel).getByRole('checkbox')).toBeChecked();
    expect(within(editStmtLabel).getByRole('checkbox')).toBeEnabled();
  });
});
