import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemEditorWorkspace } from '../src/components/problem-editor-workspace';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import type { ProblemSelfCheckSummaryView } from '../src/lib/problem-self-check';
import { ProblemFilesPage } from '../src/pages/problem-manage';
import { ProblemReviewPage } from '../src/pages/problem-review';
import { ProblemSelfCheckPage } from '../src/pages/problem-self-check';
import { PageResolver } from '../src/pages/resolver';

vi.mock('../src/components/competitive-companion-bridge', () => ({
  SendProblemToCph: () => null,
}));

function makeBootstrap(templateName: string, data: unknown): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-15T00:00:00Z',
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

function makeProgrammingSelfCheckData(overrides: Record<string, unknown> = {}) {
  const baseSelfCheck = {
    supported: true,
    problemKind: 'programming',
    solutionSource: 'reference_solution',
    langOptions: [
      { id: 'cc.cc20', display: 'C++20' },
      { id: 'py3', display: 'Python 3' },
    ],
    referenceSolution: {
      lang: 'cc.cc20',
      code: '#include <iostream>\nint main() { int a, b; std::cin >> a >> b; std::cout << a + b << "\\n"; }\n',
      updatedAt: '2026-12-15T01:00:00Z',
      updatedBy: 2,
      updatedByName: 'teacher',
    },
    structuredTemplate: null,
    testdataCodeFiles: [
      { name: 'std.cpp', size: 256 },
      { name: 'std.py', size: 128 },
    ],
    currentSamples: [
      { id: 1, input: '1 2', output: '3' },
      { id: 2, input: '10 20', output: '30' },
    ],
    hasTestdata: true,
    testdataCount: 4,
    checkerMode: 'default',
    checkerType: 'default',
    summary: {
      status: 'not_run',
      staleReasons: [],
      hasReferenceSolution: true,
      hasTestdata: true,
      sampleCount: 2,
      checkerMode: 'default',
      testdataState: 'skipped',
      samplesState: 'skipped',
    },
    detail: {
      testdata: { state: 'skipped' },
      samples: { state: 'skipped', items: [] },
    },
  };
  const overrideSelfCheck =
    overrides.selfCheck && typeof overrides.selfCheck === 'object' ? (overrides.selfCheck as Record<string, unknown>) : {};
  return {
    pdoc: { docId: 1001, pid: 'P5001', title: 'A + B 问题', problemKind: 'programming' },
    problemAuthoringCapabilities: {
      canEditContent: true,
      canEditTags: true,
      canEditData: true,
      canSubmitProblem: true,
      canManageCollaborators: true,
      canManageContributions: true,
      canPublish: true,
      canViewSelfCheck: true,
      canEditReferenceSolution: true,
      canRunSelfCheck: true,
    },
    ...overrides,
    selfCheck: {
      ...baseSelfCheck,
      ...overrideSelfCheck,
    },
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('problemEditorWorkspace self-check navigation tab', () => {
  it('places 标程与自检 strictly between 测试数据 and 附加文件 with correct href and badge', () => {
    const summary: ProblemSelfCheckSummaryView = {
      status: 'passed',
      staleReasons: [],
      hasReferenceSolution: true,
      hasTestdata: true,
      sampleCount: 1,
      checkerMode: 'default',
      testdataState: 'passed',
      samplesState: 'passed',
    };
    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_edit.html', {})}>
        <ProblemEditorWorkspace
          page="edit"
          problemUrl="/p/P5001"
          title="A + B 问题"
          pid="P5001"
          selfCheckEnabled
          selfCheckSummary={summary}
        >
          <div>Body</div>
        </ProblemEditorWorkspace>
      </BootstrapProvider>,
    );

    const navs = screen.getAllByRole('navigation', { name: '编程题编辑步骤' });
    const desktopNav = navs[navs.length - 1];
    const links = within(desktopNav).getAllByRole('link');
    const labels = links.map((link) => link.textContent || '');
    expect(labels.map((text) => text.replace(/\s+/g, ' '))).toEqual([
      expect.stringContaining('题目内容'),
      expect.stringContaining('评测配置'),
      expect.stringContaining('测试数据'),
      expect.stringContaining('标程与自检'),
      expect.stringContaining('附加文件'),
      expect.stringContaining('权限与协作'),
    ]);
    const selfCheckLink = links[3];
    expect(selfCheckLink).toHaveAttribute('href', '/p/P5001/self-check');
    expect(within(selfCheckLink).getByText('通过')).toBeInTheDocument();
  });

  it('disables 标程与自检 during create mode and when selfCheckEnabled is false', () => {
    const { rerender } = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_edit.html', {})}>
        <ProblemEditorWorkspace page="edit" problemUrl="/p/new" title="新建编程题" pid="" isCreate selfCheckEnabled>
          <div>Body</div>
        </ProblemEditorWorkspace>
      </BootstrapProvider>,
    );
    expect(screen.getAllByLabelText('标程与自检，创建题目后可用').length).toBeGreaterThan(0);

    rerender(
      <BootstrapProvider bootstrap={makeBootstrap('problem_edit.html', {})}>
        <ProblemEditorWorkspace page="edit" problemUrl="/p/P5001" title="A + B 问题" pid="P5001" selfCheckEnabled={false}>
          <div>Body</div>
        </ProblemEditorWorkspace>
      </BootstrapProvider>,
    );
    expect(screen.getAllByLabelText('标程与自检，当前角色没有标程与自检权限').length).toBeGreaterThan(0);
  });
});

describe('problemSelfCheckPage', () => {
  it('registers problem_self_check.html in resolver.tsx', async () => {
    const resolverSrc = readFileSync(resolve(import.meta.dirname, '../src/pages/resolver.tsx'), 'utf8');
    expect(resolverSrc).toContain("'problem_self_check.html': ProblemSelfCheckPage");

    const data = makeProgrammingSelfCheckData({
      selfCheck: {
        supported: false,
        unsupportedReason: '客观题暂不支持标程与自检。',
      },
    });
    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', data)}>
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('客观题暂不支持标程与自检。')).toBeInTheDocument();
  });

  it('renders a clear notice when the problem kind is unsupported', () => {
    const data = makeProgrammingSelfCheckData({
      selfCheck: {
        supported: false,
        unsupportedReason: '文本填空题无需编译评测，不支持标程自检。',
      },
    });
    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', data)}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('当前题型不支持标程与自检')).toBeInTheDocument();
    expect(screen.getByText('文本填空题无需编译评测，不支持标程自检。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /运行全部自检/ })).not.toBeInTheDocument();
  });

  it('supports loading from testdata, saving reference solution, running all checks, and polling to terminal state', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/p/P5001/self-check' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.operation === 'load_from_testdata') {
          return jsonResponse({
            ok: true,
            filename: 'std.cpp',
            code: '// loaded from testdata\nint main(){return 0;}\n',
            suggestedLang: 'cc.cc20',
          });
        }
        if (body.operation === 'save_reference_solution') {
          return jsonResponse({
            ok: true,
            referenceSolution: {
              lang: String(body.lang),
              code: String(body.code),
              updatedAt: '2026-12-15T02:00:00Z',
              updatedBy: 2,
              updatedByName: 'teacher',
            },
            summary: {
              status: 'stale',
              staleReasons: ['标程'],
              hasReferenceSolution: true,
              hasTestdata: true,
              sampleCount: 2,
              checkerMode: 'default',
              testdataState: 'skipped',
              samplesState: 'skipped',
            },
          });
        }
        if (body.operation === 'run_self_check') {
          return jsonResponse({
            ok: true,
            summary: {
              status: 'running',
              staleReasons: [],
              hasReferenceSolution: true,
              hasTestdata: true,
              sampleCount: 2,
              checkerMode: 'default',
              testdataState: 'running',
              samplesState: 'running',
            },
            detail: {
              testdata: { state: 'running', rid: 'r-td-1' },
              samples: { state: 'running', rid: 'r-sp-1', items: [] },
            },
          });
        }
      }
      if (url === '/p/P5001/self-check/status' && init?.method === 'GET') {
        return jsonResponse({
          ok: true,
          summary: {
            status: 'passed',
            staleReasons: [],
            lastRunAt: '2026-12-15T02:01:00Z',
            lastRunBy: 2,
            lastRunByName: 'teacher',
            hasReferenceSolution: true,
            hasTestdata: true,
            sampleCount: 2,
            checkerMode: 'default',
            testdataState: 'passed',
            samplesState: 'passed',
          },
          detail: {
            testdata: {
              state: 'passed',
              rid: 'r-td-1',
              status: 1,
              score: 100,
              passedCount: 4,
              totalCount: 4,
              cases: [{ id: 1, status: 1, score: 25, timeMs: 12, memoryKb: 2048, message: 'ok' }],
            },
            samples: {
              state: 'passed',
              rid: 'r-sp-1',
              status: 1,
              items: [
                {
                  id: 1,
                  input: '1 2',
                  expectedOutput: '3',
                  actualOutput: '3',
                  status: 1,
                  timeMs: 8,
                  memoryKb: 1024,
                  passed: true,
                },
              ],
            },
          },
          hasTestdata: true,
          testdataCount: 4,
          currentSamples: [{ id: 1, input: '1 2', output: '3' }],
          checkerMode: 'default',
          checkerType: 'default',
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', makeProgrammingSelfCheckData())}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );

    // 1. Load from testdata
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /载入代码/ }));
    });
    const codeEditor = screen.getByLabelText('标程代码') as HTMLTextAreaElement;
    expect(codeEditor.value).toBe('// loaded from testdata\nint main(){return 0;}\n');

    // 2. Save reference solution
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /保存标程/ }));
    });
    expect(screen.getByText('标准程序已保存。')).toBeInTheDocument();
    expect(screen.getByText('自检结果已过期，建议重新运行自检')).toBeInTheDocument();

    // 3. Run all self-checks (must pass lang & code for editable programming problem)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /运行全部自检/ }));
    });
    const runCall = fetchMock.mock.calls.find(
      ([url, init]) => url === '/p/P5001/self-check' && String(init?.body || '').includes('run_self_check'),
    );
    expect(runCall).toBeDefined();
    expect(JSON.parse(String(runCall?.[1]?.body))).toEqual({
      operation: 'run_self_check',
      scope: 'all',
      lang: 'cc.cc20',
      code: '// loaded from testdata\nint main(){return 0;}\n',
    });
    expect(screen.getByText(/正在评测测试数据/)).toBeInTheDocument();

    // 4. Advance 1500ms timer to poll status to terminal passed state
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/p/P5001/self-check/status',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
    );
    expect(screen.getByText('通过测试点 4 / 4 · 得分 100')).toBeInTheDocument();
    expect(screen.getByText('样例 #1')).toBeInTheDocument();

    // Verify polling stops after reaching terminal state
    const callsAfterTerminal = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterTerminal);
  });

  it('clears polling timer and aborts in-flight status request on unmount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          capturedSignal = init?.signal ?? undefined;
          capturedSignal?.addEventListener('abort', () => {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const runningData = makeProgrammingSelfCheckData({
      selfCheck: {
        summary: {
          status: 'running',
          staleReasons: [],
          hasReferenceSolution: true,
          hasTestdata: true,
          sampleCount: 1,
          checkerMode: 'default',
          testdataState: 'running',
          samplesState: 'running',
        },
        detail: {
          testdata: { state: 'running' },
          samples: { state: 'running', items: [] },
        },
      },
    });

    const { unmount } = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', runningData)}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    unmount();
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('renders read-only structured template regions with /edit link and runs without sending code', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({ operation: 'run_self_check', scope: 'testdata' });
      expect('code' in body).toBe(false);
      expect('lang' in body).toBe(false);
      return jsonResponse({
        ok: true,
        summary: {
          status: 'passed',
          staleReasons: [],
          hasReferenceSolution: true,
          hasTestdata: true,
          sampleCount: 0,
          checkerMode: 'default',
          testdataState: 'passed',
          samplesState: 'no_samples',
        },
        detail: {
          testdata: { state: 'passed', status: 1, score: 100, passedCount: 2, totalCount: 2 },
          samples: { state: 'no_samples', items: [] },
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const data = makeProgrammingSelfCheckData({
      pdoc: { docId: 2002, pid: 'F1001', title: '求和函数', problemKind: 'function' },
      problemAuthoringCapabilities: {
        canEditContent: true,
        canEditData: true,
        canViewSelfCheck: true,
        canEditReferenceSolution: false,
        canRunSelfCheck: true,
      },
      selfCheck: {
        supported: true,
        problemKind: 'function',
        solutionSource: 'structured_template',
        referenceSolution: null,
        structuredTemplate: {
          lang: 'c',
          regions: [
            {
              id: 'r_sum',
              title: '实现 sum 函数',
              description: '返回两数之和',
              startLine: 2,
              endLine: 5,
              code: 'int sum(int a, int b) {\n  return a + b;\n}',
            },
            {
              id: 'r_fill',
              prompt: '补全循环边界',
              startLine: 6,
              endLine: 7,
              code: 'for (int i = 0; i < n; ++i)',
            },
          ],
        },
        testdataCodeFiles: [],
        currentSamples: [],
        hasTestdata: true,
        testdataCount: 2,
        summary: {
          status: 'not_run',
          staleReasons: [],
          hasReferenceSolution: true,
          hasTestdata: true,
          sampleCount: 0,
          checkerMode: 'default',
          testdataState: 'skipped',
          samplesState: 'no_samples',
        },
        detail: {
          testdata: { state: 'skipped' },
          samples: { state: 'no_samples', items: [] },
        },
      },
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', data)}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('模板标程切片（只读）')).toBeInTheDocument();
    expect(screen.getByText('实现 sum 函数')).toBeInTheDocument();
    expect(screen.getByText('返回两数之和')).toBeInTheDocument();
    expect(screen.getByText('补全循环边界')).toBeInTheDocument();
    expect(screen.getByText('第 3–5 行')).toBeInTheDocument();
    expect(screen.getByText('第 7 行')).toBeInTheDocument();
    expect(screen.getByText(/return a \+ b;/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /前往评测配置修改/ })).toBeNull();
    expect(screen.getByRole('link', { name: /前往题目编辑修改/ })).toHaveAttribute('href', '/p/F1001/edit');
    expect(screen.getByRole('button', { name: /仅跑样例点/ })).toBeDisabled();
    expect(screen.getAllByText('未配置样例').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: /仅跑测试点/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('通过测试点 2 / 2 · 得分 100')).toBeInTheDocument();
  });

  it('displays custom checker manual_review guidance and 4-factor stale reasons', () => {
    const data = makeProgrammingSelfCheckData({
      selfCheck: {
        checkerMode: 'custom',
        checkerType: 'testlib',
        hasTestdata: false,
        testdataCount: 0,
        summary: {
          status: 'stale',
          staleReasons: ['标程', '测试数据', '样例', '时空限制与判题器'],
          lastRunAt: '2026-12-15T01:30:00Z',
          lastRunBy: 2,
          lastRunByName: 'teacher',
          hasReferenceSolution: true,
          hasTestdata: false,
          sampleCount: 1,
          checkerMode: 'custom',
          testdataState: 'missing',
          samplesState: 'manual_review',
        },
        detail: {
          testdata: { state: 'missing' },
          samples: {
            state: 'manual_review',
            items: [
              {
                id: 1,
                input: '3',
                expectedOutput: '1 2 3',
                actualOutput: '3 2 1',
                status: 1,
                timeMs: 5,
                memoryKb: 1024,
                manualReview: true,
              },
            ],
          },
        },
      },
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', data)}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('自检结果已过期，建议重新运行自检')).toBeInTheDocument();
    for (const reason of ['标程', '测试数据', '样例', '时空限制与判题器']) {
      expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
    }
    expect(screen.getByText('自定义判题器 · 请人工核对输出')).toBeInTheDocument();
    expect(screen.getByText('请人工核对')).toBeInTheDocument();
    expect(screen.getByText('3 2 1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /仅跑测试点/ })).toBeDisabled();
    expect(screen.getAllByText('未配置测试数据').length).toBeGreaterThan(0);
  });

  it('allows namespace manager read-only run without sending code or enabling edits', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({ operation: 'run_self_check', scope: 'all' });
      return jsonResponse({
        ok: true,
        summary: {
          status: 'passed',
          staleReasons: [],
          hasReferenceSolution: true,
          hasTestdata: true,
          sampleCount: 1,
          checkerMode: 'default',
          testdataState: 'passed',
          samplesState: 'passed',
        },
        detail: {
          testdata: { state: 'passed', status: 1, score: 100, passedCount: 1, totalCount: 1 },
          samples: { state: 'passed', items: [] },
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const data = makeProgrammingSelfCheckData({
      problemAuthoringCapabilities: {
        canEditContent: false,
        canEditData: false,
        canViewSelfCheck: true,
        canEditReferenceSolution: false,
        canRunSelfCheck: true,
      },
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', data)}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('button', { name: /保存标程/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('标程代码')).toHaveAttribute('readonly');

    fireEvent.click(screen.getByRole('button', { name: /运行全部自检/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('通过测试点 1 / 1 · 得分 100')).toBeInTheDocument();
  });

  it('keeps /config and /files workspace links enabled with 只读 badges for canViewData-only users', () => {
    const data = makeProgrammingSelfCheckData({
      problemAuthoringCapabilities: {
        canViewData: true,
        canEditData: false,
        canEditContent: false,
        canEditTags: false,
        canEditDraftMetadata: false,
        canViewSelfCheck: true,
        canEditReferenceSolution: false,
        canRunSelfCheck: true,
      },
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', data)}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );

    const configLinks = screen.getAllByRole('link', { name: /评测配置/ });
    const testdataLinks = screen.getAllByRole('link', { name: /测试数据/ });
    const additionalLinks = screen.getAllByRole('link', { name: /附加文件/ });
    expect(configLinks.length).toBeGreaterThan(0);
    expect(testdataLinks.length).toBeGreaterThan(0);
    expect(additionalLinks.length).toBeGreaterThan(0);
    for (const link of configLinks) {
      expect(link).toHaveAttribute('href', '/p/P5001/config');
      expect(link).not.toHaveAttribute('aria-disabled', 'true');
      expect(within(link).getByText('只读')).toBeInTheDocument();
    }
    for (const link of testdataLinks) {
      expect(link).toHaveAttribute('href', '/p/P5001/files?section=testdata');
      expect(link).not.toHaveAttribute('aria-disabled', 'true');
      expect(within(link).getByText('只读')).toBeInTheDocument();
    }
    for (const link of additionalLinks) {
      expect(link).toHaveAttribute('href', '/p/P5001/files?section=additional');
      expect(link).not.toHaveAttribute('aria-disabled', 'true');
    }
  });

  it('disables 评测配置 tab on non-programming problems in ProblemSelfCheckPage and ProblemFilesPage', () => {
    const fnSelfCheckData = makeProgrammingSelfCheckData({
      pdoc: { docId: 2002, pid: 'F1001', title: '求和函数', problemKind: 'function' },
      problemAuthoringCapabilities: {
        canEditContent: true,
        canEditData: true,
        canViewData: true,
        canViewSelfCheck: true,
        canEditReferenceSolution: false,
        canRunSelfCheck: true,
      },
      selfCheck: {
        supported: true,
        problemKind: 'function',
        solutionSource: 'structured_template',
        referenceSolution: null,
        structuredTemplate: { lang: 'c', regions: [] },
        testdataCodeFiles: [],
        currentSamples: [],
        hasTestdata: false,
        testdataCount: 0,
        summary: {
          status: 'not_run',
          staleReasons: [],
          hasReferenceSolution: true,
          hasTestdata: false,
          sampleCount: 0,
          checkerMode: 'default',
          testdataState: 'skipped',
          samplesState: 'no_samples',
        },
        detail: {
          testdata: { state: 'skipped' },
          samples: { state: 'no_samples', items: [] },
        },
      },
    });

    const selfCheckView = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_self_check.html', fnSelfCheckData)}>
        <ProblemSelfCheckPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('link', { name: /评测配置/ })).toBeNull();
    expect(screen.getAllByLabelText('评测配置，当前题型请在题目编辑页修改配置').length).toBeGreaterThan(0);
    expect(screen.getByText('请前往题目编辑页完善完整源码与作答区范围。')).toBeInTheDocument();
    selfCheckView.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('problem_files.html', {
          pdoc: { docId: 2002, pid: 'PF1001', title: '程序填空题', problemKind: 'program_fill' },
          testdata: [],
          additional_file: [],
          problemAuthoringCapabilities: {
            canEditContent: false,
            canEditData: true,
            canViewData: true,
            canViewSelfCheck: true,
          },
        })}
      >
        <ProblemFilesPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('link', { name: /评测配置/ })).toBeNull();
    expect(screen.getAllByLabelText('评测配置，当前题型请在题目编辑页修改配置').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: /测试数据/ }).length).toBeGreaterThan(0);
  });
});

describe('problemReviewPage non-blocking self-check status badge', () => {
  it('displays non-blocking self-check badges with stale reasons without blocking approve or return actions', () => {
    const reviewData = {
      pdocs: [
        {
          docId: 3001,
          pid: 'P5010',
          title: '待审题一',
          difficulty: 2,
          knowledgeMapId: 'map-1',
          structureRevision: 3,
          pidNamespaceId: 'builtin:self',
          managedAuthoring: {
            metadataStatus: 'draft',
            workingTitle: '待审题一草稿',
            selectedMindmapNodeIds: [],
          },
        },
        {
          docId: 3002,
          pid: 'P5011',
          title: '待审题二',
          difficulty: 3,
          knowledgeMapId: 'map-1',
          structureRevision: 4,
          pidNamespaceId: 'builtin:self',
          managedAuthoring: {
            metadataStatus: 'draft',
            workingTitle: '待审题二草稿',
            selectedMindmapNodeIds: [],
          },
        },
      ],
      page: 1,
      ppcount: 1,
      pcount: 2,
      qs: '',
      status: 'all',
      problemReviewUrl: '/p/review',
      managedAuthorsByDocId: {
        3001: [{ _id: 10, uname: 'alice' }],
        3002: [{ _id: 11, uname: 'bob' }],
      },
      pendingContributionsByDocId: {},
      pendingContributionFingerprintByDocId: {},
      contributionUdict: {},
      managedSourceTemplates: [],
      managedTrainingOptions: [],
      knowledgeMindmapOptions: [],
      pidNamespaces: [{ namespaceId: 'builtin:self', name: '自命题 P5', pidPattern: 'P5xxx', sourceTemplates: ['self'] }],
      selfCheckSummaryByDocId: {
        3001: {
          status: 'failed',
          staleReasons: [],
          hasReferenceSolution: true,
          hasTestdata: true,
          sampleCount: 1,
          checkerMode: 'default',
          testdataState: 'failed',
          samplesState: 'passed',
        },
        3002: {
          status: 'stale',
          staleReasons: ['测试数据', '样例'],
          hasReferenceSolution: true,
          hasTestdata: true,
          sampleCount: 2,
          checkerMode: 'default',
          testdataState: 'passed',
          samplesState: 'passed',
        },
      },
    };

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_review.html', reviewData)}>
        <ProblemReviewPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('标程自检 · 自检未通过')).toBeInTheDocument();
    expect(screen.getByText('标程自检 · 自检已过期')).toBeInTheDocument();
    expect(screen.getByText('变更：测试数据、样例')).toBeInTheDocument();

    // Ensure review actions remain enabled and non-blocking even when self-check failed or is stale
    const returnButtons = screen.getAllByRole('button', { name: '退回修改' });
    const saveButtons = screen.getAllByRole('button', { name: '保存审核信息' });
    expect(returnButtons).toHaveLength(2);
    expect(saveButtons).toHaveLength(2);
    for (const btn of [...returnButtons, ...saveButtons]) {
      expect(btn).toBeEnabled();
    }
  });

  it('excludes disabled PID namespaces from NamespaceCorrection candidate options', () => {
    const reviewData = {
      pdocs: [
        {
          docId: 3003,
          pid: 'P5012',
          title: '草稿题',
          difficulty: 2,
          structureRevision: 1,
          pidNamespaceId: 'builtin:self',
          managedAuthoring: {
            metadataStatus: 'draft',
            workingTitle: '草稿题',
            selectedMindmapNodeIds: [],
          },
        },
      ],
      page: 1,
      ppcount: 1,
      pcount: 1,
      qs: '',
      status: 'all',
      problemReviewUrl: '/p/review',
      managedAuthorsByDocId: { 3003: [{ _id: 10, uname: 'alice' }] },
      pendingContributionsByDocId: {},
      pendingContributionFingerprintByDocId: {},
      contributionUdict: {},
      managedSourceTemplates: [
        { id: 'self', name: '自命题', fields: [], tags: ['自命题'] },
      ],
      managedTrainingOptions: [],
      knowledgeMindmapOptions: [],
      canCorrectPidNamespaces: true,
      pidNamespaces: [
        { namespaceId: 'builtin:self', enabled: true, name: '自命题 P5', pidPattern: 'P5xxx', sourceTemplates: ['self'] },
        { namespaceId: 'ns-enabled', enabled: true, name: '启用命名空间', pidPattern: 'C1xxx', sourceTemplates: ['self'] },
        { namespaceId: 'ns-disabled', enabled: false, name: '已停用命名空间', pidPattern: 'D1xxx', sourceTemplates: ['self'] },
      ],
      selfCheckSummaryByDocId: {},
    };

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_review.html', reviewData)}>
        <ProblemReviewPage />
      </BootstrapProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '纠正命名空间' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByText(/启用命名空间/).length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(/已停用命名空间/)).toBeNull();
  });
});
