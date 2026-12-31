// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { SingleProblemEditorPage } from '@/pages/basic-objective-editors';
import { ProblemEditPage } from '@/pages/problem-edit';
import { FunctionProblemEditorPage, ProgramFillProblemEditorPage } from '@/pages/structured-code-editors';
import { SubjectiveProblemEditorPage } from '@/pages/subjective-editor';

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

describe('w3-05 authoring capability guards & metadataOnly workflows', () => {
  it('#26:T02-D-01 allows edit_metadata_tags-only user to save difficulty on ProblemEditPage without content', async () => {
    const user = userEvent.setup();
    const fetchCalls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push({ url, body: String(init?.body || '') });
        return jsonResponse({ ok: true, pid: 'P101', problemKind: 'programming', url: '/p/P101' });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap(
            makePublicNonManagedPageData({
              pdoc: {
                domainId: 'system',
                docId: 101,
                pid: 'P101',
                title: '协同元数据题',
                content: '',
                difficulty: 1,
                owner: 99,
                tag: ['图论'],
                hidden: false,
                lockHidden: false,
                problemKind: 'programming',
                structureRevision: 3,
              },
              problemAuthoringCapabilities: {
                canEditContent: false,
                canEditData: false,
                canEditTags: true,
                canEditDraftMetadata: true,
                canPublish: false,
              },
            }),
          )}
        >
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    const diffCombo = screen.getByRole('combobox', { name: /难度/ });
    await user.click(diffCombo);
    await user.click(await screen.findByRole('option', { name: '普及+/提高' }));

    await user.click(screen.getAllByRole('button', { name: '保存修改' })[0]!);
    await waitFor(() => expect(fetchCalls.some((c) => c.url.endsWith('/p/P101/edit'))).toBe(true));

    const editCall = fetchCalls.find((c) => c.url.endsWith('/p/P101/edit'))!;
    const params = new URLSearchParams(editCall.body);
    expect(params.get('difficulty')).toBe('4');
    expect(params.has('content')).toBe(false);
    expect(params.has('hidden')).toBe(false);
    expect(params.has('lockHidden')).toBe(false);
  });

  it('#26:T02-D-01 submits metadataOnly=true across objective/subjective/structured-code editors on stripped config without content or answer validation', async () => {
    const user = userEvent.setup();
    const calls: URLSearchParams[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(new URLSearchParams(String(init?.body || '')));
        return jsonResponse({ ok: true, pid: 'S101', problemKind: 'single_choice', url: '/p/S101' });
      }),
    );

    // 1. SingleChoice with stripped structuredConfig ({ main: {} })
    const objectiveView = render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_edit_single_choice',
            pdoc: {
              docId: 501,
              pid: 'S101',
              title: '原单选题',
              content: '',
              difficulty: 1,
              hidden: true,
              structureRevision: 2,
            },
            structuredConfig: { main: {} },
            knowledgeMindmapOptions: [],
            problemAuthoringCapabilities: {
              canEditContent: false,
              canEditDraftMetadata: true,
              canEditTags: true,
              canPublish: false,
            },
          })}
        >
          <SingleProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    const titleInput = screen.getByDisplayValue('原单选题');
    await user.clear(titleInput);
    await user.type(titleInput, '新单选题标题');
    expect(screen.getByRole('button', { name: '添加选项' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.get('metadataOnly')).toBe('true');
    expect(calls[0]!.get('title')).toBe('新单选题标题');
    expect(calls[0]!.has('content')).toBe(false);
    expect(calls[0]!.has('structuredConfig')).toBe(false);
    expect(calls[0]!.has('expectedStructureRevision')).toBe(false);
    expect(calls[0]!.has('hidden')).toBe(false);
    objectiveView.unmount();

    // 2. Subjective with stripped structuredConfig
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(new URLSearchParams(String(init?.body || '')));
        return jsonResponse({ ok: true, pid: 'S102', problemKind: 'subjective', url: '/p/S102' });
      }),
    );
    const subjView = render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_edit_subjective',
            pdoc: {
              docId: 502,
              pid: 'S102',
              title: '原主观题',
              content: '',
              difficulty: 1,
              hidden: true,
              structureRevision: 2,
            },
            structuredConfig: { main: {} },
            knowledgeMindmapOptions: [],
            problemAuthoringCapabilities: {
              canEditContent: false,
              canEditDraftMetadata: true,
              canEditTags: true,
              canPublish: false,
            },
          })}
        >
          <SubjectiveProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.get('metadataOnly')).toBe('true');
    expect(calls[1]!.has('structuredConfig')).toBe(false);
    expect(calls[1]!.has('content')).toBe(false);
    subjView.unmount();

    // 3. Structured code metadataOnly + stripped config
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(new URLSearchParams(String(init?.body || '')));
        return jsonResponse({ ok: true, pid: 'F201', problemKind: 'function', url: '/p/F201' });
      }),
    );
    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_edit_function',
            pdoc: {
              docId: 503,
              pid: 'F201',
              title: '原函数题',
              content: '',
              difficulty: 1,
              hidden: true,
              structureRevision: 4,
              codeEvaluationStatus: 'ready',
            },
            structuredConfig: { main: { mode: 'function', lang: 'c' } },
            testdata: [],
            langRange: { c: 'C' },
            knowledgeMindmapOptions: [],
            problemAuthoringCapabilities: {
              canEditContent: false,
              canEditData: false,
              canEditDraftMetadata: true,
              canEditTags: true,
              canPublish: false,
            },
          })}
        >
          <FunctionProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    const fnTitle = screen.getByDisplayValue('原函数题');
    await user.clear(fnTitle);
    await user.type(fnTitle, '改名函数题');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]!.get('metadataOnly')).toBe('true');
    expect(calls[2]!.get('title')).toBe('改名函数题');
    expect(calls[2]!.has('structuredConfig')).toBe(false);
    expect(calls[2]!.has('expectedStructureRevision')).toBe(false);
  });

  it('#26:T02-D-01 locks metadata and template stages under dataOnlyMode on FunctionProblemEditorPage', async () => {
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_edit_function',
            pdoc: {
              docId: 504,
              pid: 'F202',
              title: '数据协作函数题',
              content: '只读题面',
              difficulty: 2,
              hidden: true,
              structureRevision: 5,
              codeEvaluationStatus: 'draft',
            },
            structuredConfig: {
              main: {
                mode: 'function',
                lang: 'c',
                source: 'int solve() { return 0; }',
                publicRanges: [],
                regions: [{ id: 'r_1234567890abcdef', startLine: 0, endLine: 1 }],
                cases: [{ input: '1.in', output: '1.out' }],
              },
            },
            testdata: [{ name: '1.in', size: 2 }, { name: '1.out', size: 2 }],
            langRange: { c: 'C' },
            knowledgeMindmapOptions: [],
            problemAuthoringCapabilities: {
              canEditContent: false,
              canEditData: true,
              canEditDraftMetadata: false,
              canEditTags: false,
              canPublish: false,
            },
          })}
        >
          <FunctionProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    expect(screen.getByDisplayValue('数据协作函数题')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /完成配置/ })).toBeNull();
    expect(screen.getByRole('button', { name: /保存测试点映射/ })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: /模板与作答区/ }));
    expect(screen.getByRole('button', { name: '公开给学生' })).toBeDisabled();
  });

  it('#26:T02-D-06 disables lockHidden switch on non-managed problem when canPublish is false', () => {
    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap(
            makePublicNonManagedPageData({
              problemAuthoringCapabilities: {
                canEditContent: true,
                canEditData: false,
                canEditTags: false,
                canEditDraftMetadata: false,
                canPublish: false,
              },
            }),
          )}
        >
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    expect(screen.getByRole('switch', { name: '锁定隐藏' })).toBeDisabled();
  });

  it('#47:T03-4-06 rejects simultaneous formalTitle edit and un-hiding on confirmed hidden managed problem with zero fetches', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap(
            makePublicNonManagedPageData({
              pdoc: {
                domainId: 'system',
                docId: 102,
                pid: 'P102',
                title: '已审核隐藏题',
                content: '已审核内容',
                authoringMode: 'managed',
                managedAuthoring: { metadataStatus: 'confirmed', workingTitle: '原草稿' },
                hidden: true,
                lockHidden: false,
                problemKind: 'programming',
                structureRevision: 4,
              },
              problemAuthoringCapabilities: {
                canEditContent: true,
                canEditData: true,
                canEditTags: true,
                canEditDraftMetadata: true,
                canEditFormalTitle: true,
                canPublish: true,
              },
            }),
          )}
        >
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    const titleInput = screen.getByLabelText('正式标题');
    await user.clear(titleInput);
    await user.type(titleInput, '新正式标题');
    await user.click(screen.getByRole('switch', { name: '隐藏题目' }));
    await user.click(screen.getAllByRole('button', { name: '保存修改' })[0]!);

    expect(await screen.findByText(/修改正式标题时不能同时公开题目/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retains expectedStructureRevision when canEditMetadataOnly updates working title on a managed programming draft (CR-O1-01)', async () => {
    const user = userEvent.setup();
    const fetchCalls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push({ url, body: String(init?.body || '') });
        return jsonResponse({ ok: true, pid: 'P101', problemKind: 'programming', url: '/p/P101' });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap(
            makePublicNonManagedPageData({
              pdoc: {
                domainId: 'system',
                docId: 101,
                pid: 'P101',
                title: '待审核 · 原工作标题',
                content: '',
                authoringMode: 'managed',
                managedAuthoring: {
                  metadataStatus: 'draft',
                  workingTitle: '原工作标题',
                  selectedMindmapNodeIds: ['node-public-1'],
                },
                hidden: true,
                lockHidden: false,
                problemKind: 'programming',
                structureRevision: 7,
              },
              problemAuthoringCapabilities: {
                canEditContent: false,
                canEditData: false,
                canEditTags: false,
                canEditDraftMetadata: true,
                canPublish: false,
              },
            }),
          )}
        >
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    const titleInput = screen.getByLabelText('工作标题');
    await user.clear(titleInput);
    await user.type(titleInput, '新工作标题');
    await user.click(screen.getAllByRole('button', { name: '保存修改' })[0]!);

    await waitFor(() => expect(fetchCalls.some((c) => c.url.endsWith('/p/P101/edit'))).toBe(true));

    const editCall = fetchCalls.find((c) => c.url.endsWith('/p/P101/edit'))!;
    const params = new URLSearchParams(editCall.body);
    expect(params.get('title')).toBe('新工作标题');
    expect(params.get('expectedStructureRevision')).toBe('7');
    expect(params.has('content')).toBe(false);
    expect(params.has('hidden')).toBe(false);
    expect(params.has('lockHidden')).toBe(false);
  });

  it('w3-O-F5 locks non-content/text-only edit_data collaborators and allows edit_data + edit_metadata_tags dual saving', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ collaborators: [], udict: {}, grantablePresets: [] })),
    );

    // 1. Read-only collaborator (manage_collaborators only, stripped config)
    const roView = render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_edit_function',
            pdoc: {
              docId: 505,
              pid: 'F203',
              title: '协作者只读函数题',
              content: '只读题面',
              difficulty: 2,
              hidden: true,
              structureRevision: 5,
              codeEvaluationStatus: 'draft',
            },
            structuredConfig: { main: { mode: 'function', lang: 'c', source: '', publicRanges: [], regions: [], cases: [] } },
            testdata: [],
            langRange: { c: 'C' },
            knowledgeMindmapOptions: [],
            problemAuthoringCapabilities: {
              canEditContent: false,
              canEditData: false,
              canEditDraftMetadata: false,
              canEditTags: false,
              canManageCollaborators: true,
              canPublish: false,
            },
          })}
        >
          <FunctionProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    expect(screen.getByDisplayValue('协作者只读函数题')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /完成配置/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /模板与作答区/ }));
    expect(screen.getByRole('button', { name: '公开给学生' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /测试数据/ }));
    expect(screen.getByRole('button', { name: '上传测试数据' })).toBeDisabled();
    roView.unmount();

    // 2. Text-mode program_fill with edit_data only (cannot save cases or template)
    const textDataOnlyView = render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_edit_program_fill',
            pdoc: {
              docId: 506,
              pid: 'PF204',
              title: '文本比对数据协作者题',
              content: '只读题面',
              difficulty: 2,
              hidden: true,
              structureRevision: 3,
            },
            structuredConfig: { main: { mode: 'text', lang: 'c', source: 'int x = 0;', publicRanges: [], regions: [] } },
            knowledgeMindmapOptions: [],
            problemAuthoringCapabilities: {
              canEditContent: false,
              canEditData: true,
              canEditDraftMetadata: false,
              canEditTags: false,
              canPublish: false,
            },
          })}
        >
          <ProgramFillProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /模板与作答区/ }));
    expect(screen.getByRole('button', { name: '公开给学生' })).toBeDisabled();
    textDataOnlyView.unmount();

    // 3. Dual collaborator (edit_data + edit_metadata_tags) on FunctionProblemEditorPage
    const postBodies: URLSearchParams[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/files')) {
          return jsonResponse({ ok: true, canOverride: false, active: [] });
        }
        postBodies.push(new URLSearchParams(String(init?.body || '')));
        if (postBodies.length === 1) {
          return jsonResponse({ ok: true, pid: 'F205', problemKind: 'function', url: '/p/F205' });
        }
        return jsonResponse({ ok: true, structureRevision: 6 });
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_edit_function',
            pdoc: {
              docId: 507,
              pid: 'F205',
              title: '双协作函数题',
              content: '只读题面',
              difficulty: 2,
              hidden: true,
              structureRevision: 5,
              codeEvaluationStatus: 'draft',
            },
            structuredConfig: {
              main: {
                mode: 'function',
                lang: 'c',
                source: 'int solve() { return 0; }',
                publicRanges: [],
                regions: [{ id: 'r_1234567890abcdef', startLine: 0, endLine: 1 }],
                cases: [{ input: '1.in', output: '1.out' }],
              },
            },
            testdata: [{ name: '1.in', size: 2 }, { name: '1.out', size: 2 }],
            langRange: { c: 'C' },
            knowledgeMindmapOptions: [],
            problemAuthoringCapabilities: {
              canEditContent: false,
              canEditData: true,
              canEditDraftMetadata: true,
              canEditTags: true,
              canPublish: false,
            },
          })}
        >
          <FunctionProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    const dualTitle = screen.getByDisplayValue('双协作函数题');
    expect(dualTitle).toBeEnabled();
    await user.clear(dualTitle);
    await user.type(dualTitle, '改名双协作函数题');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(postBodies).toHaveLength(1));
    expect(postBodies[0]!.get('metadataOnly')).toBe('true');
    expect(postBodies[0]!.get('title')).toBe('改名双协作函数题');
    expect(postBodies[0]!.has('cases')).toBe(false);

    await user.click(screen.getByRole('button', { name: /模板与作答区/ }));
    expect(screen.getByRole('button', { name: '公开给学生' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /测试数据/ }));
    await user.click(screen.getByRole('button', { name: /保存测试点映射/ }));
    await waitFor(() => expect(postBodies).toHaveLength(2));
    expect(postBodies[1]!.get('operation')).toBe('save_structured_cases');
    expect(postBodies[1]!.get('expectedStructureRevision')).toBe('5');
  });

  it('preserves /d/:domainId/ prefix on back links and fallback archive action in subjective and objective editors (T02-C-02 / T02-D-03 / T03B-03)', () => {
    window.history.replaceState(null, '', '/d/cs2026/problem/create/subjective');
    const createSubj = render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_create_subjective',
            pdoc: {},
            structuredConfig: { main: {} },
            knowledgeMindmapOptions: [],
          })}
        >
          <SubjectiveProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    expect(screen.getByRole('link', { name: '返回' })).toHaveAttribute('href', '/d/cs2026/problem/create');
    createSubj.unmount();

    window.history.replaceState(null, '', '/d/cs2026/problem/create/single');
    const createObj = render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap({
            page_name: 'problem_create_single',
            pdoc: {},
            structuredConfig: { main: { options: ['A', 'B'], answerIndex: 0 } },
            knowledgeMindmapOptions: [],
          })}
        >
          <SingleProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    expect(screen.getByRole('link', { name: '返回' })).toHaveAttribute('href', '/d/cs2026/problem/create');
    createObj.unmount();

    window.history.replaceState(null, '', '/d/cs2026/p/S101/edit');
    const subjBoot = makeBootstrap({
      page_name: 'problem_edit_subjective',
      pdoc: { docId: 501, pid: 'S101', title: '主观题', content: '题面', difficulty: 1, hidden: true, structureRevision: 2 },
      structuredConfig: { main: {} },
      knowledgeMindmapOptions: [],
      problemAuthoringCapabilities: { canEditContent: true, canEditDraftMetadata: true, canEditTags: true, canPublish: true, canArchive: true },
    });
    subjBoot.urls.problems = '';
    const editSubj = render(
      <ToastProvider>
        <BootstrapProvider bootstrap={subjBoot}>
          <SubjectiveProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    expect(screen.getByRole('link', { name: '返回' })).toHaveAttribute('href', '/d/cs2026/p/S101');
    expect(document.querySelector('form[action="/d/cs2026/p"]')).not.toBeNull();
    editSubj.unmount();

    window.history.replaceState(null, '', '/d/cs2026/p/B101/edit');
    const objBoot = makeBootstrap({
      page_name: 'problem_edit_single',
      pdoc: { docId: 502, pid: 'B101', title: '单选题', content: '题面', difficulty: 1, hidden: true, structureRevision: 2 },
      structuredConfig: { main: { options: ['A', 'B'], answerIndex: 0 } },
      knowledgeMindmapOptions: [],
      problemAuthoringCapabilities: { canEditContent: true, canEditDraftMetadata: true, canEditTags: true, canPublish: true, canArchive: true },
    });
    objBoot.urls.problems = '';
    const editObj = render(
      <ToastProvider>
        <BootstrapProvider bootstrap={objBoot}>
          <SingleProblemEditorPage />
        </BootstrapProvider>
      </ToastProvider>,
    );
    expect(screen.getByRole('link', { name: '返回' })).toHaveAttribute('href', '/d/cs2026/p/B101');
    expect(document.querySelector('form[action="/d/cs2026/p"]')).not.toBeNull();
    editObj.unmount();
  });
});
