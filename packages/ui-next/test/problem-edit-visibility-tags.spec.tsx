// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { ProblemEditPage } from '@/pages/problem-edit';

function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-29T00:00:00.000Z',
    user: {
      id: 42,
      name: 'teacher_wang',
      signedIn: true,
      canBrowseProblemBank: true,
    } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      problems: '/p',
      problemDetail: '/p/__PID__',
      problemCreate: '/problem/create',
      records: '/record',
      recordDetail: '/record/__RID__',
      contests: '/contest',
      homework: '/homework',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
    } as unknown as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'problem_edit.html', data },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makePublicNonManagedPageData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pdoc: {
      domainId: 'system',
      docId: 101,
      pid: 'P101',
      title: '已公开非托管编程题',
      content: '这是题面正文。',
      owner: 42,
      tag: ['图论'],
      hidden: false,
      lockHidden: false,
      problemKind: 'programming',
      structureRevision: 3,
    },
    problemAuthoringCapabilities: {
      canEditContent: true,
      canEditData: true,
      canEditTags: true,
      canEditDraftMetadata: true,
      canPublish: true,
      canManageCollaborators: false,
      canManageContributions: false,
      canDelete: false,
      canArchive: false,
    },
    inSchoolBank: false,
    canToggleSchoolBank: true,
    hasPublishedPublicNode: true,
    programmingTagState: {
      mode: 'converted',
      sourceTags: [],
      selectedNodeIds: ['node-public-1'],
    },
    programmingMindmapOptions: [
      {
        id: 'node-public-1',
        mapId: 'map-public-1',
        mapTitle: '算法导图',
        label: '算法导图 / 图论',
        tags: ['图论'],
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/p/P101/edit');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('problemEditPage hiding a public non-managed programming problem while clearing last public node', () => {
  it('persists hidden=true first before calling /tags/preview and /tags/apply in a single save click', async () => {
    const user = userEvent.setup();
    let liveHidden = false;
    const liveRevision = 3;
    const calls: Array<{ url: string; body: Record<string, string> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          window.location.href,
        ).pathname;
        const params =
          init?.body instanceof URLSearchParams
            ? Object.fromEntries(init.body.entries())
            : typeof init?.body === 'string'
              ? Object.fromEntries(new URLSearchParams(init.body).entries())
              : {};
        calls.push({ url, body: params });

        if (url.endsWith('/tags/preview')) {
          if (!liveHidden && params.knowledgeNodeIds === '') {
            return jsonResponse(
              {
                error: {
                  name: 'ValidationError',
                  code: 400,
                  status: 400,
                  message: '已公开的题目至少需要保留 1 个已发布公共知识导图节点',
                },
              },
              400,
            );
          }
          return jsonResponse({
            ok: true,
            structureRevision: liveRevision,
            preview: {
              sourceTags: [],
              selectedNodeIds: [],
              nextTags: [],
              retainedTags: [],
              addedTags: [],
              removedTags: ['图论'],
              fingerprint: 'fp-clear-1',
            },
          });
        }

        if (url.endsWith('/tags/apply')) {
          if (!liveHidden && params.knowledgeNodeIds === '') {
            return jsonResponse({ error: { message: 'must be hidden first' } }, 409);
          }
          return jsonResponse({
            ok: true,
            pid: 'P101',
            structureRevision: liveRevision,
            programmingTagState: {
              mode: 'converted',
              sourceTags: [],
              selectedNodeIds: [],
            },
          });
        }

        // Ordinary edit form POST
        if (params.hidden === 'true') liveHidden = true;
        return jsonResponse({
          ok: true,
          pid: 'P101',
          problemKind: 'programming',
          url: '/p/P101',
        });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap(makePublicNonManagedPageData())}>
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    // Toggle 隐藏题目 on and remove the last public node
    await user.click(screen.getByRole('switch', { name: '隐藏题目' }));
    await user.click(screen.getByRole('button', { name: '移除' }));

    // Standalone tag preview button must stay disabled while server still has hidden=false
    expect(screen.getByRole('button', { name: '预览标签变更' })).toBeDisabled();
    expect(screen.getByText(/当前题目在服务器仍为公开状态，点击「保存修改」时将先保存隐藏状态/)).toBeInTheDocument();

    // One click on 保存修改 saves hidden=true first, then opens empty-node tag preview dialog
    const saveButtons = screen.getAllByRole('button', { name: '保存修改' });
    await user.click(saveButtons[0]!);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/题目已设为隐藏，确认后将清空知识标签并完成保存/)).toBeInTheDocument();
    expect(calls.map((c) => c.url)).toEqual(['/p/P101/edit', '/p/P101/tags/preview']);
    expect(calls[0]?.body.hidden).toBe('true');
    expect(calls[1]?.body.knowledgeNodeIds).toBe('');

    await user.click(within(dialog).getByRole('button', { name: '确认并保存全部修改' }));
    await waitFor(() => {
      expect(calls).toHaveLength(3);
      expect(calls[2]?.url).toBe('/p/P101/tags/apply');
      expect(calls[2]?.body.knowledgeNodeIds).toBe('');
      expect(calls[2]?.body.previewFingerprint).toBe('fp-clear-1');
    });
  });

  it('tracks the incremented structureRevision seamlessly when structured-v1 edit saves hidden=true before /tags/preview', async () => {
    const user = userEvent.setup();
    let liveHidden = false;
    let liveRevision = 3;
    const calls: Array<{ url: string; body: Record<string, string> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          window.location.href,
        ).pathname;
        const params =
          init?.body instanceof URLSearchParams
            ? Object.fromEntries(init.body.entries())
            : typeof init?.body === 'string'
              ? Object.fromEntries(new URLSearchParams(init.body).entries())
              : {};
        calls.push({ url, body: params });

        if (url.endsWith('/tags/preview')) {
          expect(liveHidden).toBe(true);
          return jsonResponse({
            ok: true,
            structureRevision: liveRevision,
            preview: {
              sourceTags: [],
              selectedNodeIds: [],
              nextTags: [],
              retainedTags: [],
              addedTags: [],
              removedTags: ['图论'],
              fingerprint: 'fp-structured-clear',
            },
          });
        }

        if (url.endsWith('/tags/apply')) {
          return jsonResponse({
            ok: true,
            pid: 'P101',
            structureRevision: liveRevision,
            programmingTagState: {
              mode: 'converted',
              sourceTags: [],
              selectedNodeIds: [],
            },
          });
        }

        // Structured statement edit advances structureRevision from 3 -> 4
        expect(params.expectedStructureRevision).toBe('3');
        if (params.hidden === 'true') liveHidden = true;
        liveRevision += 1;
        return jsonResponse({
          ok: true,
          pid: 'P101',
          problemKind: 'programming',
          statementFormat: 'structured-v1',
          structureRevision: liveRevision,
          url: '/p/P101',
        });
      }),
    );

    const structuredData = makePublicNonManagedPageData({
      pdoc: {
        domainId: 'system',
        docId: 101,
        pid: 'P101',
        title: '结构化公开非托管题',
        content: '',
        owner: 42,
        tag: ['图论'],
        hidden: false,
        lockHidden: false,
        problemKind: 'programming',
        statementFormat: 'structured-v1',
        structureRevision: 3,
        programmingStatement: {
          schemaVersion: 1,
          locale: 'zh-CN',
          background: { state: 'omitted', content: '' },
          description: { state: 'present', content: '给定两个整数。' },
          input: { state: 'present', content: '一行两个整数。' },
          output: { state: 'present', content: '输出它们的和。' },
          examples: { state: 'present', items: [{ input: '1 2', inputEmpty: false, output: '3', outputEmpty: false, note: '' }] },
          hints: { state: 'omitted', content: '' },
        },
      },
    });

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap(structuredData)}>
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    await user.click(screen.getByRole('switch', { name: '隐藏题目' }));
    await user.click(screen.getByRole('button', { name: '移除' }));
    await user.click(screen.getAllByRole('button', { name: '保存修改' })[0]!);

    // Must NOT fail with revision conflict when revision advances 3 -> 4
    const dialog = await screen.findByRole('dialog');
    expect(screen.queryByText(/题目已更新/)).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: '确认并保存全部修改' }));

    await waitFor(() => {
      expect(calls.map((c) => c.url)).toEqual(['/p/P101/edit', '/p/P101/tags/preview', '/p/P101/tags/apply']);
    });
  });

  it('continues to block clearing the last public node when problem remains public or is in school bank', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // Case 1: remains public (hidden=false)
    const view = render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap(makePublicNonManagedPageData())}>
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: '移除' }));
    expect(screen.getByRole('alert')).toHaveTextContent('至少需保留 1 个已发布公共知识导图节点');
    await user.click(screen.getAllByRole('button', { name: '保存修改' })[0]!);
    expect(fetchMock).not.toHaveBeenCalled();

    view.unmount();

    // Case 2: inSchoolBank=true even when hidden is toggled on
    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap(makePublicNonManagedPageData({ inSchoolBank: true }))}>
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    await user.click(screen.getByRole('switch', { name: '隐藏题目' }));
    await user.click(screen.getByRole('button', { name: '移除' }));
    expect(screen.getByRole('alert')).toHaveTextContent('至少需保留 1 个已发布公共知识导图节点');
    await user.click(screen.getAllByRole('button', { name: '保存修改' })[0]!);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('flags a concurrent revision conflict if another edit advances structureRevision between hidden save and /tags/preview', async () => {
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          window.location.href,
        ).pathname;
        if (url.endsWith('/tags/preview')) {
          return jsonResponse({
            ok: true,
            structureRevision: 99,
            preview: {
              sourceTags: [],
              selectedNodeIds: [],
              nextTags: [],
              retainedTags: [],
              addedTags: [],
              removedTags: ['图论'],
              fingerprint: 'fp-stale',
            },
          });
        }
        return jsonResponse({
          ok: true,
          pid: 'P101',
          problemKind: 'programming',
          url: '/p/P101',
        });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap(makePublicNonManagedPageData())}>
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    await user.click(screen.getByRole('switch', { name: '隐藏题目' }));
    await user.click(screen.getByRole('button', { name: '移除' }));
    await user.click(screen.getAllByRole('button', { name: '保存修改' })[0]!);

    expect(await screen.findByText(/题目已更新，当前标签和题面修改仍保留/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
