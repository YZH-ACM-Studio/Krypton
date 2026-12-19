// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { fetchProblemsByIds, searchProblems, type ProblemOption } from '../src/lib/multi-select-presets';
import { ImportAccountsDialog } from '../src/pages/admin-accounts';
import { AdminCollectEditPage, AdminCollectListPage, AdminCollectStatsPage } from '../src/pages/admin-collect';
import { AdminCollectSigningPage } from '../src/pages/collect/signing';
import { ContestPrintPage } from '../src/pages/contest-manage';
import { AdminUserbindClasssigninPage } from '../src/pages/userbind/classsignin-panel';

const tracker = vi.hoisted(() => ({
  dataTableCalls: [] as Array<{ mobile?: string; rowCount: number }>,
  pdfjsGetDocument: vi.fn(),
  alertDialog: vi.fn(async () => undefined),
  downloadZip: vi.fn(async (_filename: string, _entries: Array<{ name: string; content?: string; url?: string }>) => undefined),
}));

vi.mock('@/components/ui/data-table', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/data-table')>();
  function TrackedDataTable<T>(props: ComponentProps<typeof actual.DataTable<T>>) {
    tracker.dataTableCalls.push({ mobile: props.mobile, rowCount: props.rows.length });
    return actual.DataTable(props);
  }
  return {
    ...actual,
    DataTable: TrackedDataTable,
  };
});

vi.mock('@/components/ui/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dialog')>();
  return {
    ...actual,
    alertDialog: tracker.alertDialog,
  };
});

vi.mock('@/lib/download-zip', () => ({
  downloadZip: tracker.downloadZip,
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: tracker.pdfjsGetDocument,
}));

function makeBootstrap(templateName: string, data: unknown, domainId = 'system'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-19T00:00:00.000Z',
    user: {
      id: 2,
      name: 'admin',
      mail: 'admin@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: -1,
      role: 'root',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
      canManageCollect: true,
    },
    domain: { id: domainId, name: '主域', bulletin: '', avatar: '' },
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

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeJsonResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function makeAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

beforeEach(() => {
  tracker.dataTableCalls.length = 0;
  tracker.pdfjsGetDocument.mockReset();
  tracker.alertDialog.mockReset();
  tracker.downloadZip.mockReset();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('mem-011: ContestPrintPage abort, timer cleanup, and print popup lifecycle', () => {
  const printBootstrap = () =>
    makeBootstrap('contest_print.html', {
      tdoc: { docId: '66bf00000000000000000101', title: '秋季赛', rule: 'acm' },
      isAdmin: true,
      canSubmitPrint: false,
    });

  it('aborts in-flight allocate_print_task on kiosk stop/unmount and does not open popup or mark printed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
    const allocateDeferred = makeDeferred<Response>();
    let allocateSignal: AbortSignal | undefined;
    const operations: string[] = [];

    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const op = body.get('operation') || '';
      operations.push(op);
      if (op === 'get_print_task') {
        return Promise.resolve(makeJsonResponse({ tasks: [], udict: {} }));
      }
      if (op === 'allocate_print_task') {
        allocateSignal = init?.signal ?? undefined;
        return allocateDeferred.promise;
      }
      return Promise.resolve(makeJsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    const view = render(
      <BootstrapProvider bootstrap={printBootstrap()}>
        <ContestPrintPage />
      </BootstrapProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('tab', { name: /打印亭/ }));
    const timersBeforeKiosk = vi.getTimerCount();
    setTimeoutSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /开启打印亭/ }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(operations).toContain('allocate_print_task');
    expect(allocateSignal).toBeDefined();
    expect(allocateSignal?.aborted).toBe(false);

    // Turning kiosk off while allocate_print_task is in flight aborts request and skips popup/update
    fireEvent.click(screen.getByRole('button', { name: /打印亭已开启/ }));
    expect(allocateSignal?.aborted).toBe(true);

    await act(async () => {
      allocateDeferred.resolve(
        makeJsonResponse({
          task: { _id: '66bf00000000000000000201', owner: 9, title: 'sol.cpp', content: 'int main(){}', status: 'pending' },
          udoc: { uname: 'alice' },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(openSpy).not.toHaveBeenCalled();
    expect(operations).not.toContain('update_print_task');
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(timersBeforeKiosk);

    // Re-enable kiosk and unmount while second allocate_print_task is in flight
    const secondAllocateDeferred = makeDeferred<Response>();
    let secondSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const op = body.get('operation') || '';
      operations.push(op);
      if (op === 'allocate_print_task') {
        secondSignal = init?.signal ?? undefined;
        return secondAllocateDeferred.promise;
      }
      return Promise.resolve(makeJsonResponse({ tasks: [], udict: {} }));
    });

    fireEvent.click(screen.getByRole('button', { name: /开启打印亭/ }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(secondSignal).toBeDefined();
    expect(secondSignal?.aborted).toBe(false);

    view.unmount();
    expect(secondSignal?.aborted).toBe(true);

    await act(async () => {
      secondAllocateDeferred.resolve(
        makeJsonResponse({
          task: { _id: '66bf00000000000000000203', owner: 10, title: 'b.cpp', content: 'int main(){}', status: 'pending' },
          udoc: { uname: 'carol' },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(openSpy).not.toHaveBeenCalled();
    expect(operations).not.toContain('update_print_task');
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(timersBeforeKiosk);
  });

  it('aborts initial load on unmount without popping alertDialog and cancels kiosk sleep timer on stop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let initialSignal: AbortSignal | undefined;
    const initialDeferred = makeDeferred<Response>();

    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const op = body.get('operation') || '';
      if (op === 'get_print_task') {
        initialSignal = init?.signal ?? undefined;
        return initialDeferred.promise;
      }
      return Promise.resolve(makeJsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    const view = render(
      <BootstrapProvider bootstrap={printBootstrap()}>
        <ContestPrintPage />
      </BootstrapProvider>,
    );

    expect(initialSignal).toBeDefined();
    view.unmount();
    expect(initialSignal?.aborted).toBe(true);

    await act(async () => {
      initialDeferred.reject(makeAbortError());
      await Promise.resolve();
    });
    expect(tracker.alertDialog).not.toHaveBeenCalled();

    // Now verify cancellable 5000ms sleep timer is cleared when kiosk is disabled
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
        const op = body.get('operation') || '';
        if (op === 'allocate_print_task') {
          return Promise.resolve(makeJsonResponse({ task: null }));
        }
        return Promise.resolve(makeJsonResponse({ tasks: [], udict: {} }));
      }),
    );

    render(
      <BootstrapProvider bootstrap={printBootstrap()}>
        <ContestPrintPage />
      </BootstrapProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('tab', { name: /打印亭/ }));
    fireEvent.click(screen.getByRole('button', { name: /开启打印亭/ }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(vi.getTimerCount()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: /打印亭已开启/ }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tracks and clears the 300ms print timer on unmount and closes popup on afterprint / unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let allocateCount = 0;
    const listeners = new Map<string, EventListener>();
    const fakePopup = {
      closed: false,
      document: {
        write: vi.fn(),
        close: vi.fn(),
      },
      print: vi.fn(),
      close: vi.fn(() => {
        fakePopup.closed = true;
      }),
      addEventListener: vi.fn((event: string, handler: EventListener) => {
        listeners.set(event, handler);
      }),
      removeEventListener: vi.fn((event: string, handler: EventListener) => {
        if (listeners.get(event) === handler) listeners.delete(event);
      }),
    };
    vi.spyOn(window, 'open').mockImplementation(() => fakePopup as unknown as Window);

    vi.stubGlobal(
      'fetch',
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
        const op = body.get('operation') || '';
        if (op === 'allocate_print_task') {
          allocateCount += 1;
          if (allocateCount === 1) {
            return Promise.resolve(
              makeJsonResponse({
                task: { _id: '66bf00000000000000000202', owner: 12, title: 'a.cpp', content: 'return 0;', status: 'pending' },
                udoc: { uname: 'bob' },
              }),
            );
          }
          return Promise.resolve(makeJsonResponse({ task: null }));
        }
        return Promise.resolve(makeJsonResponse({ tasks: [], udict: {} }));
      }),
    );

    const view = render(
      <BootstrapProvider bootstrap={printBootstrap()}>
        <ContestPrintPage />
      </BootstrapProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole('tab', { name: /打印亭/ }));
    fireEvent.click(screen.getByRole('button', { name: /开启打印亭/ }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fakePopup.document.close).toHaveBeenCalledTimes(1);
    expect(listeners.has('afterprint')).toBe(true);

    // Unmount before 300ms fires -> timer is cleared, print() is NOT called, popup is closed
    view.unmount();
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(fakePopup.print).not.toHaveBeenCalled();
    expect(fakePopup.close).toHaveBeenCalledTimes(1);

    // Second check: when active, 300ms fires print() and afterprint closes popup
    allocateCount = 0;
    fakePopup.closed = false;
    fakePopup.print.mockClear();
    fakePopup.close.mockClear();
    listeners.clear();

    const view2 = render(
      <BootstrapProvider bootstrap={printBootstrap()}>
        <ContestPrintPage />
      </BootstrapProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('tab', { name: /打印亭/ }));
    fireEvent.click(screen.getByRole('button', { name: /开启打印亭/ }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(fakePopup.print).toHaveBeenCalledTimes(1);
    expect(fakePopup.close).not.toHaveBeenCalled();

    const afterPrint = listeners.get('afterprint');
    expect(afterPrint).toBeDefined();
    afterPrint?.(new Event('afterprint'));
    expect(fakePopup.close).toHaveBeenCalledTimes(1);
    view2.unmount();

    // Third check: if popup is already closed before 300ms fires, timer cleans up listener without calling print()
    allocateCount = 0;
    fakePopup.closed = false;
    fakePopup.print.mockClear();
    fakePopup.close.mockClear();
    fakePopup.removeEventListener.mockClear();
    listeners.clear();

    const view3 = render(
      <BootstrapProvider bootstrap={printBootstrap()}>
        <ContestPrintPage />
      </BootstrapProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('tab', { name: /打印亭/ }));
    fireEvent.click(screen.getByRole('button', { name: /开启打印亭/ }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    fakePopup.closed = true;
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(fakePopup.print).not.toHaveBeenCalled();
    expect(fakePopup.removeEventListener).toHaveBeenCalledWith('afterprint', expect.any(Function));
    expect(listeners.has('afterprint')).toBe(false);
    view3.unmount();
  });
});

describe('perf-026: searchProblems & fetchProblemsByIds deduplication, bounded concurrency, cache, and AbortSignal', () => {
  it('deduplicates repeated IDs, caps concurrency <= 6, preserves order, and uses knownProblems cache', async () => {
    let activeRequests = 0;
    let maxConcurrency = 0;
    const requestedQueries: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const q = url.searchParams.get('q') || '';
      requestedQueries.push(q);
      activeRequests += 1;
      maxConcurrency = Math.max(maxConcurrency, activeRequests);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeRequests -= 1;
      const num = Number(q.replace(/^P/, '')) || 1;
      return makeJsonResponse({
        pdocs: [{ docId: num, pid: q, title: `Title ${q}` }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 20 IDs total: 14 unique (2 cached + 12 fetched) + 6 duplicates
    const ids = [
      'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10',
      'P11', 'P12', 'P13', 'P14', 'P1', 'P2', 'P3', 'P10', 'P13', 'P14',
    ];
    const cachedP1: ProblemOption = { docId: 1, pid: 'P1', title: 'Cached P1' };
    const cachedP2: ProblemOption = { docId: 2, pid: 'P2', title: 'Cached P2' };

    const results = await fetchProblemsByIds(ids, {
      knownProblems: [cachedP1, cachedP2],
    });

    expect(results).toHaveLength(20);
    expect(results[0]).toEqual(cachedP1);
    expect(results[14]).toEqual(cachedP1);
    expect(results[1]?.title).toBe('Cached P2');
    expect(results[2]?.title).toBe('Title P3');
    expect(results[19]?.title).toBe('Title P14');

    // Only 12 unique uncached IDs should have been requested
    expect(requestedQueries).toHaveLength(12);
    expect(new Set(requestedQueries).size).toBe(12);
    expect(requestedQueries).not.toContain('P1');
    expect(requestedQueries).not.toContain('P2');
    expect(maxConcurrency).toBeGreaterThanOrEqual(1);
    expect(maxConcurrency).toBeLessThanOrEqual(6);
  });

  it('forwards AbortSignal to fetch and stops queued batches immediately after abort()', async () => {
    const controller = new AbortController();
    const pending: Array<ReturnType<typeof makeDeferred<Response>>> = [];
    const signals: Array<AbortSignal | undefined> = [];

    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const deferred = makeDeferred<Response>();
      pending.push(deferred);
      signals.push(init?.signal ?? undefined);
      init?.signal?.addEventListener('abort', () => deferred.reject(makeAbortError()), { once: true });
      return deferred.promise;
    });
    vi.stubGlobal('fetch', fetchMock);

    const ids = Array.from({ length: 20 }, (_, i) => `P${i + 1}`);
    const runPromise = fetchProblemsByIds(ids, { signal: controller.signal, concurrency: 5 });

    // Wait a tick for initial worker pool (5 concurrent requests) to launch
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const sig of signals) {
      expect(sig).toBe(controller.signal);
    }

    controller.abort();
    const results = await runPromise;

    // Remaining 15 IDs must never start after abort
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(results).toHaveLength(20);

    // Direct searchProblems with already-aborted signal issues 0 requests
    const afterAbort = await searchProblems('dp', 10, { signal: controller.signal });
    expect(afterAbort).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe('perf-028: ImportAccountsDialog memoized paginated preview table and isolated password state', () => {
  it('renders 1,000-row preview paginated with mobile="scroll" and does not re-render table when typing password', async () => {
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      line: index + 1,
      email: `stu${index + 1}@example.test`,
      username: `stu_${index + 1}`,
      displayName: `学生 ${index + 1}`,
      passwordPresent: true,
      status: 'ok' as const,
      message: '',
    }));

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        makeJsonResponse({
          rows,
          summary: { total: 1000, ready: 1000, invalid: 0 },
        }),
      ),
    );

    render(<ImportAccountsDialog open onClose={() => undefined} />);

    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'stu1@example.test\tstu_1\tpass123\t学生1' } });
    fireEvent.click(screen.getByRole('button', { name: /预览校验/ }));

    await waitFor(() => {
      expect(screen.getByText(/共 1000 行，可创建 1000 行，问题 0 行/)).toBeInTheDocument();
    });

    expect(tracker.dataTableCalls.length).toBe(1);
    expect(tracker.dataTableCalls[0]).toEqual({ mobile: 'scroll', rowCount: 50 });
    expect(screen.getByText(/第 1 \/ 20 页/)).toBeInTheDocument();

    const rendersBeforeTyping = tracker.dataTableCalls.length;
    const passwordInput = screen.getByLabelText(/当前管理员密码/);
    const commitBtn = screen.getByRole('button', { name: /确认导入/ });
    expect(commitBtn).toBeDisabled();

    for (const partial of ['a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef', 'abcdef1', 'abcdef12']) {
      fireEvent.change(passwordInput, { target: { value: partial } });
    }

    expect(commitBtn).toBeEnabled();
    expect(tracker.dataTableCalls.length).toBe(rendersBeforeTyping);
  });

  it('always displays all error rows alongside paginated valid rows', async () => {
    const errorRows = Array.from({ length: 3 }, (_, i) => ({
      line: i + 1,
      email: `bad${i + 1}`,
      username: `bad_${i + 1}`,
      displayName: '',
      passwordPresent: false,
      status: 'invalid' as const,
      message: `邮箱格式错误 #${i + 1}`,
    }));
    const validRows = Array.from({ length: 75 }, (_, i) => ({
      line: i + 4,
      email: `ok${i + 1}@example.test`,
      username: `ok_${i + 1}`,
      displayName: `有效 ${i + 1}`,
      passwordPresent: true,
      status: 'ok' as const,
      message: '',
    }));

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        makeJsonResponse({
          rows: [...errorRows, ...validRows],
          summary: { total: 78, ready: 75, invalid: 3 },
        }),
      ),
    );

    render(<ImportAccountsDialog open onClose={() => undefined} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'batch-csv' } });
    fireEvent.click(screen.getByRole('button', { name: /预览校验/ }));

    await waitFor(() => {
      expect(screen.getByText('邮箱格式错误 #1')).toBeInTheDocument();
      expect(screen.getByText('邮箱格式错误 #3')).toBeInTheDocument();
    });

    // Page 1 shows all 3 error rows + first 50 valid rows = 53 rows
    expect(tracker.dataTableCalls[tracker.dataTableCalls.length - 1]).toEqual({ mobile: 'scroll', rowCount: 53 });

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    // Page 2 shows all 3 error rows + remaining 25 valid rows = 28 rows
    expect(tracker.dataTableCalls[tracker.dataTableCalls.length - 1]).toEqual({ mobile: 'scroll', rowCount: 28 });
    expect(screen.getByText('邮箱格式错误 #2')).toBeInTheDocument();
    expect(screen.getByText('ok_75')).toBeInTheDocument();
  });

  it('uses ScrollArea stickyHeader wrapper and keeps textarea/preview disabled during in-flight commit', async () => {
    const commitDeferred = makeDeferred<Response>();
    const rows = [
      {
        line: 1,
        email: 'ok1@example.test',
        username: 'ok_1',
        displayName: '有效 1',
        passwordPresent: true,
        status: 'ok' as const,
        message: '',
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
        if (body.get('operation') === 'import_commit') {
          return commitDeferred.promise;
        }
        return Promise.resolve(
          makeJsonResponse({
            rows,
            summary: { total: 1, ready: 1, invalid: 0 },
          }),
        );
      }),
    );

    render(<ImportAccountsDialog open onClose={() => undefined} />);
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'ok1@example.test\tok_1\tpass123\t有效 1' } });
    const previewBtn = screen.getByRole('button', { name: /预览校验/ });
    fireEvent.click(previewBtn);

    await waitFor(() => {
      expect(screen.getByText(/共 1 行，可创建 1 行，问题 0 行/)).toBeInTheDocument();
    });

    // Ensure DialogContent keeps a single DialogBody (no double-wrapping)
    expect(document.querySelectorAll('[data-slot="dialog-body"]')).toHaveLength(1);

    // DataTable must sit inside a ScrollArea root with overflow-visible override for stickyHeader
    const dataTableEl = document.querySelector('[data-slot="data-table"]');
    expect(dataTableEl).not.toBeNull();
    const scrollViewport = dataTableEl?.closest('[data-radix-scroll-area-viewport]');
    expect(scrollViewport).not.toBeNull();
    const scrollRoot = scrollViewport?.parentElement;
    expect(scrollRoot?.className).toContain('[&_[data-slot=data-table]>div]:overflow-visible');

    const rendersBeforeCommit = tracker.dataTableCalls.length;
    const passwordInput = screen.getByLabelText(/当前管理员密码/);
    fireEvent.change(passwordInput, { target: { value: 'secret-pass' } });
    expect(tracker.dataTableCalls.length).toBe(rendersBeforeCommit);

    fireEvent.click(screen.getByRole('button', { name: /确认导入/ }));

    // During in-flight commit, textarea, preview button, password input, cancel, and commit button must all be disabled
    expect(textarea).toBeDisabled();
    expect(previewBtn).toBeDisabled();
    expect(passwordInput).toBeDisabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /导入中/ })).toBeDisabled();
    // Memoized preview table still does not re-render when committing flips
    expect(tracker.dataTableCalls.length).toBe(rendersBeforeCommit);

    // Rejecting commit surfaces error and unlocks controls for retry
    await act(async () => {
      commitDeferred.resolve(
        makeJsonResponse(
          {
            error: {
              name: 'PermissionError',
              errorCode: 'PERMISSION_DENIED',
              code: 403,
              status: 403,
              params: [],
              message: '管理员密码错误',
            },
          },
          false,
          403,
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(await screen.findByText('管理员密码错误')).toBeInTheDocument();
    expect(textarea).toBeEnabled();
    expect(previewBtn).toBeEnabled();
    expect(passwordInput).toBeEnabled();
  });
});

describe('perf-169 & perf-170: admin-collect list pagination/status filter and duplicate count tooltip', () => {
  it('renders status filter tabs and pagination links preserving domain prefix, status, and limit', () => {
    window.history.replaceState(null, '', '/d/schoolA/admin/collect?status=published&limit=25&page=2');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap(
          'admin_collect.html',
          {
            canCreate: true,
            canCreateSigning: false,
            schools: [{ _id: 'school-1', name: '一中' }],
            page: 2,
            limit: 25,
            total: 120,
            pageCount: 5,
            status: 'published',
            requests: [
              {
                _id: 'req-51',
                title: '第 51 号收集',
                schoolId: 'school-1',
                schoolName: '一中',
                dueAt: '2026-12-30T15:59:00.000Z',
                status: 'published',
                submitted: 3,
                total: 10,
                hasSubmissions: true,
                hasFiles: true,
                canEdit: true,
              },
            ],
          },
          'schoolA',
        )}
      >
        <AdminCollectListPage />
      </BootstrapProvider>,
    );

    const statusTabs = screen.getByRole('tablist', { name: '收集状态筛选' });
    expect(within(statusTabs).getByRole('tab', { name: '全部' })).toHaveAttribute('href', '/d/schoolA/admin/collect?limit=25');
    expect(within(statusTabs).getByRole('tab', { name: '进行中' })).toHaveAttribute('href', '/d/schoolA/admin/collect?status=active&limit=25');
    expect(within(statusTabs).getByRole('tab', { name: '已发布' })).toHaveAttribute('aria-selected', 'true');
    expect(within(statusTabs).getByRole('tab', { name: '已归档' })).toHaveAttribute('href', '/d/schoolA/admin/collect?status=archived&limit=25');

    const nav = screen.getByRole('navigation', { name: 'pagination' });
    expect(within(nav).getByText('第 2 / 5 页 · 共 120 条')).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: '上一页' })).toHaveAttribute('href', '/d/schoolA/admin/collect?status=published&limit=25&page=1');
    expect(within(nav).getByRole('link', { name: '下一页' })).toHaveAttribute('href', '/d/schoolA/admin/collect?status=published&limit=25&page=3');
    expect(within(nav).getByRole('link', { name: '5' })).toHaveAttribute('href', '/d/schoolA/admin/collect?status=published&limit=25&page=5');
  });

  it('shows full duplicate count from duplicateCount - 1 and appends truncation suffix to tooltip when sample IDs are capped', () => {
    const sampleIds = Array.from({ length: 20 }, (_, i) => `2026${String(i + 1).padStart(4, '0')}`);
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_collect_stats.html', {
          request: {
            _id: 'req-dup',
            title: '实验报告',
            status: 'published',
            dueAt: '2026-12-30T15:59:00.000Z',
            slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
            canEdit: true,
          },
          dueCount: 2,
          submittedCount: 2,
          missingCount: 0,
          hasFiles: true,
          canNudge: true,
          canPack: true,
          rows: [
            {
              uid: 101,
              studentId: '20260000',
              realName: '大样本同学',
              status: 'submitted',
              leftGroup: false,
              submittedAt: '2026-12-19T08:00:00.000Z',
              files: [
                {
                  slotId: 's1',
                  slotTitle: '报告',
                  fileId: 'f-large',
                  originalName: 'template.pdf',
                  size: 1024,
                  duplicateCount: 800,
                  duplicateStudentIds: sampleIds,
                },
              ],
              history: [],
            },
            {
              uid: 102,
              studentId: '20269999',
              realName: '小样本同学',
              status: 'submitted',
              leftGroup: false,
              submittedAt: '2026-12-19T08:01:00.000Z',
              files: [
                {
                  slotId: 's1',
                  slotTitle: '报告',
                  fileId: 'f-small',
                  originalName: 'pair.pdf',
                  size: 2048,
                  duplicateCount: 3,
                  duplicateStudentIds: ['20268001', '20268002'],
                },
              ],
              history: [],
            },
          ],
        })}
      >
        <AdminCollectStatsPage />
      </BootstrapProvider>,
    );

    const largeBadge = screen.getByText('与 799 人相同');
    expect(largeBadge).toHaveAttribute('title', `${sampleIds.join('、')} 等共 799 人`);

    const smallBadge = screen.getByText('与 2 人相同');
    expect(smallBadge).toHaveAttribute('title', '20268001、20268002');
  });
});

describe('perf-029 & perf-030: AdminCollectEditPage batch collaborator lookup & memoized bootstrap parsing', () => {
  it('loads missing collaborator profiles with a single batch loadDomainUsersByIds call and surfaces errors', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || '{}')) as { args?: { ids?: number[]; search?: string } };
      const ids = payload.args?.ids ?? [];
      return makeJsonResponse(
        ids.map((uid) => ({
          _id: uid,
          uname: `teacher_${uid}`,
          displayName: `教师 ${uid}`,
        })),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const collaboratorUids = Array.from({ length: 10 }, (_, i) => 101 + i);
    const editData = {
      request: {
        _id: 'collect-1',
        title: '期末报告',
        description: '',
        schoolId: 'school-1',
        groupIds: ['group-1'],
        dueAt: '2026-12-30T15:59:00.000Z',
        status: 'draft',
        revision: 1,
        slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
        collaboratorUids,
        maxFileBytes: 32 * 1024 * 1024,
        maxTotalBytes: 64 * 1024 * 1024,
        maxFiles: 5,
        ownerUid: 2,
        canEdit: true,
      },
      hasSubmissions: false,
      hasFiles: false,
      canEdit: true,
      schools: [{ _id: 'school-1', name: '第一中学' }],
      groups: [{ _id: 'group-1', schoolId: 'school-1', name: '一班' }],
      courses: [],
      // 2 already hydrated + 8 missing names
      collaborators: collaboratorUids.map((uid, idx) =>
        idx < 2 ? { _id: uid, uname: `preset_${uid}`, displayName: `预置教师 ${uid}` } : { _id: uid },
      ),
    };

    render(
      <BootstrapProvider bootstrap={makeBootstrap('admin_collect_edit.html', editData, 'schoolA')}>
        <AdminCollectEditPage />
      </BootstrapProvider>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const [reqUrl, reqInit] = fetchMock.mock.calls[0]!;
    expect(String(reqUrl)).toBe('/d/schoolA/api/users');
    const sentBody = JSON.parse(String(reqInit?.body || '{}')) as { args: { ids?: number[]; search?: string } };
    expect(sentBody.args.search).toBeUndefined();
    expect(sentBody.args.ids).toEqual([103, 104, 105, 106, 107, 108, 109, 110]);

    await waitFor(() => {
      expect(screen.getByText('教师 103')).toBeInTheDocument();
      expect(screen.getByText('教师 110')).toBeInTheDocument();
    });

    // Verify failure logs error and surfaces visible warning instead of silently swallowing
    cleanup();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeJsonResponse({ error: { message: '用户服务暂不可用' } }, false, 503)),
    );

    render(
      <BootstrapProvider bootstrap={makeBootstrap('admin_collect_edit.html', editData, 'schoolA')}>
        <AdminCollectEditPage />
      </BootstrapProvider>,
    );

    await waitFor(() => {
      expect(consoleErrorSpy).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByRole('tab', { name: '受众' }));
    expect(await screen.findByText(/协作者资料加载失败/)).toBeInTheDocument();
  });

  it('memoizes parseEditPageData and keeps schoolGroups stable across 10 description keystrokes', () => {
    const schools = Array.from({ length: 20 }, (_, i) => ({ _id: `school-${i + 1}`, name: `学校 ${i + 1}` }));
    const groups = Array.from({ length: 150 }, (_, i) => ({
      _id: `group-${i + 1}`,
      schoolId: 'school-1',
      name: `班级 ${i + 1}`,
    }));
    const courses = Array.from({ length: 40 }, (_, i) => ({
      _id: `course-${i + 1}`,
      title: `课程 ${i + 1}`,
      hasExam: false,
      chapters: [{ _id: `ch-${i + 1}`, title: `章节 ${i + 1}` }],
    }));

    let groupsReadCount = 0;
    let schoolsReadCount = 0;
    const rawPageData: Record<string, unknown> = {
      request: null,
      hasSubmissions: false,
      hasFiles: false,
      canEdit: true,
      courses,
      collaborators: [],
      prefillSchoolId: 'school-1',
      prefillGroupIds: ['group-1'],
    };
    Object.defineProperty(rawPageData, 'groups', {
      enumerable: true,
      get() {
        groupsReadCount += 1;
        return groups;
      },
    });
    Object.defineProperty(rawPageData, 'schools', {
      enumerable: true,
      get() {
        schoolsReadCount += 1;
        return schools;
      },
    });

    const bs = makeBootstrap('admin_collect_edit.html', rawPageData);
    render(
      <BootstrapProvider bootstrap={bs}>
        <AdminCollectEditPage />
      </BootstrapProvider>,
    );

    expect(groupsReadCount).toBe(1);
    expect(schoolsReadCount).toBe(1);

    const descInput = screen.getByPlaceholderText('交什么、命名要求、注意事项');
    for (let i = 1; i <= 10; i += 1) {
      fireEvent.change(descInput, { target: { value: `实验要求第 ${i} 行` } });
    }

    // parseEditPageData must not re-run across keystrokes
    expect(groupsReadCount).toBe(1);
    expect(schoolsReadCount).toBe(1);

    // Audience tab still renders school-prefixed group labels using schoolNameById Map
    fireEvent.click(screen.getByRole('tab', { name: '受众' }));
    expect(screen.getByRole('checkbox', { name: '学校 1 / 班级 1' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '学校 1 / 班级 150' })).not.toBeChecked();
  });
});

describe('perf-035: AdminCollectSigningPage conditional PDF viewer mount and paginated progress table', () => {
  function makeSigningData(rowCount: number) {
    const rows = Array.from({ length: rowCount }, (_, i) => ({
      studentRecordId: String(i + 1).padStart(24, '0'),
      studentId: `2026${String(i + 1).padStart(4, '0')}`,
      realName: i < 75 ? `张同学${i + 1}` : `李同学${i + 1}`,
      uid: i % 2 === 0 ? 1000 + i : null,
      groupIds: ['group-a'],
      status: (i % 3 === 0 ? 'signed' : i % 2 === 0 ? 'unsigned' : 'unbound') as 'signed' | 'unsigned' | 'unbound',
      resignAllowed: false,
      signedAt: i % 3 === 0 ? '2026-10-26T10:00:00.000Z' : null,
      currentFileId: i % 3 === 0 ? `file-${i + 1}` : null,
    }));
    const files = rows
      .filter((row) => row.currentFileId)
      .map((row) => ({
        fileId: row.currentFileId!,
        filename: `${row.realName}.pdf`,
        studentRecordId: row.studentRecordId,
        studentId: row.studentId,
        realName: row.realName,
        signedAt: row.signedAt || '',
        version: 1,
        current: true,
        left: false,
      }));
    return {
      canEdit: true,
      schools: [{ id: 'school-1', name: '测试学校' }],
      groups: [{ id: 'group-a', schoolId: 'school-1', name: '一班' }],
      request: {
        id: '0123456789abcdef01234567',
        title: '安全知情书',
        description: '',
        status: 'published',
        revision: 1,
        schoolId: 'school-1',
        groupIds: ['group-a'],
        collaboratorUids: [],
        dueAt: '2026-12-30T15:59:00.000Z',
        publishedAt: '2026-10-26T10:00:00.000Z',
      },
      document: { fields: [], confirmed: true, name: '安全知情书.pdf' },
      signUrl: '/collect/0123456789abcdef01234567/sign',
      sourceUrl: '/admin/collect/0123456789abcdef01234567/sign/source.pdf',
      fileBaseUrl: '/admin/collect/0123456789abcdef01234567/sign/file/',
      progress: { rows, files },
    };
  }

  it('does not mount SigningPdfViewer or load pdfjs on default progress tab, paginates display rows, and exports all filtered rows', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    tracker.pdfjsGetDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 0 }),
      destroy: vi.fn(async () => undefined),
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('admin_collect_sign.html', makeSigningData(120))}>
        <AdminCollectSigningPage />
      </BootstrapProvider>,
    );

    // Default tab is progress: pdfjs must NOT be invoked and source PDF must NOT be fetched
    expect(tracker.pdfjsGetDocument).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText('正在读取文档…')).not.toBeInTheDocument();

    // Display table is paginated to 50 rows on page 1 out of 120 total
    expect(screen.getByRole('status')).toHaveTextContent('显示 120 / 120 人');
    expect(tracker.dataTableCalls[tracker.dataTableCalls.length - 1]?.rowCount).toBe(50);
    expect(screen.getByText(/第 1 \/ 3 页/)).toBeInTheDocument();

    // Navigate to page 2
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByText(/第 2 \/ 3 页/)).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('张同学51')).toBeInTheDocument();

    // Search filters to 75 matching rows (still paginated to 50 in UI, resets to page 1) without loading PDF
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索学生' }), { target: { value: '张同学' } });
    expect(screen.getByRole('status')).toHaveTextContent('显示 75 / 120 人');
    expect(screen.getByText(/第 1 \/ 2 页/)).toBeInTheDocument();
    expect(tracker.dataTableCalls[tracker.dataTableCalls.length - 1]?.rowCount).toBe(50);
    expect(tracker.pdfjsGetDocument).not.toHaveBeenCalled();

    // Exporting filtered ZIP must include ALL 75 matching rows (not just the 50 displayed on page 1)
    fireEvent.click(screen.getByRole('button', { name: '下载筛选结果 ZIP' }));
    await waitFor(() => expect(tracker.downloadZip).toHaveBeenCalledTimes(1));
    const exportEntries = tracker.downloadZip.mock.calls[0]?.[1] ?? [];
    const manifestEntry = exportEntries.find((entry) => entry.name === '签署清单.json');
    expect(manifestEntry?.content).toBeDefined();
    const manifest = JSON.parse(manifestEntry!.content!) as { students: Array<{ realName: string }> };
    expect(manifest.students).toHaveLength(75);

    // Explicitly switching to document tab mounts SigningPdfViewer and triggers pdfjs
    fireEvent.click(screen.getByRole('tab', { name: '知情书与位置' }));
    await waitFor(() => {
      expect(tracker.pdfjsGetDocument).toHaveBeenCalledTimes(1);
    });
  });

  it('retains selected source FileList across tab switches while conditionally mounting SigningPdfViewer', async () => {
    const destroyMock = vi.fn(async () => undefined);
    tracker.pdfjsGetDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 0 }),
      destroy: destroyMock,
    });

    const draftData = makeSigningData(2);
    draftData.request.status = 'draft';
    draftData.request.publishedAt = null as unknown as string;

    const { container } = render(
      <BootstrapProvider bootstrap={makeBootstrap('admin_collect_sign.html', draftData)}>
        <AdminCollectSigningPage />
      </BootstrapProvider>,
    );

    // Draft activity starts on document tab, so SigningPdfViewer mounts once
    await waitFor(() => {
      expect(tracker.pdfjsGetDocument).toHaveBeenCalledTimes(1);
    });

    const fileInput = container.querySelector<HTMLInputElement>('#sign-source');
    expect(fileInput).not.toBeNull();
    const pickedFile = new File(['%PDF-1.7'], 'consent.pdf', { type: 'application/pdf' });
    fireEvent.change(fileInput!, { target: { files: [pickedFile] } });
    expect(screen.getByText('consent.pdf')).toBeInTheDocument();
    expect(fileInput?.files?.length).toBe(1);
    expect(fileInput?.files?.[0]?.name).toBe('consent.pdf');

    // Switch to settings tab, then progress tab: SigningPdfViewer unmounts, but file input retains its FileList
    fireEvent.click(screen.getByRole('tab', { name: '活动设置' }));
    expect(destroyMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('文字较小时可点 ＋ 放大，放大后左右滑动查看。')).not.toBeInTheDocument();
    expect(container.querySelector<HTMLInputElement>('#sign-source')).toBe(fileInput);
    expect(fileInput?.files?.length).toBe(1);
    expect(fileInput?.files?.[0]?.name).toBe('consent.pdf');

    fireEvent.click(screen.getByRole('tab', { name: /签署进度/ }));
    expect(fileInput?.files?.length).toBe(1);

    // Returning to document tab preserves the same FileList and remounts SigningPdfViewer
    fireEvent.click(screen.getByRole('tab', { name: '知情书与位置' }));
    expect(container.querySelector<HTMLInputElement>('#sign-source')).toBe(fileInput);
    expect(fileInput?.files?.[0]?.name).toBe('consent.pdf');
    expect(screen.getByText('consent.pdf')).toBeInTheDocument();
    await waitFor(() => {
      expect(tracker.pdfjsGetDocument).toHaveBeenCalledTimes(2);
    });
  });
});

describe('arch-028: ClassSignin ShadowReport full counts, truncation notice, and single memoized parse', () => {
  it('renders full counts and truncation hint for truncated 200-sample reports and parses only once across interactions', () => {
    const sampleStudents = Array.from({ length: 200 }, (_, i) => ({
      schoolId: 'school-1',
      sourceSchoolId: 'src-s1',
      sourceStudentId: `stu-${i + 1}`,
      studentId: `2026${String(i + 1).padStart(4, '0')}`,
      realName: `新生${i + 1}`,
    }));
    const sampleConflicts = Array.from({ length: 200 }, (_, i) => ({
      kind: 'name_mismatch_bound',
      schoolId: 'school-1',
      sourceSchoolId: 'src-s1',
      sourceStudentId: `c-${i + 1}`,
      studentId: `2025${String(i + 1).padStart(4, '0')}`,
      realName: `冲突${i + 1}`,
      reason: '姓名不一致',
      candidateUids: [],
    }));
    const sampleUpdates = Array.from({ length: 200 }, (_, i) => ({
      schoolId: 'school-1',
      studentRecordId: `rec-${i + 1}`,
      sourceStudentId: `u-${i + 1}`,
      fromStudentId: `2024${String(i + 1).padStart(4, '0')}`,
      toStudentId: `2024${String(i + 1).padStart(4, '0')}`,
      fromRealName: `旧名${i + 1}`,
      toRealName: `新名${i + 1}`,
      boundUserId: null,
    }));

    let primaryReadCount = 0;
    let summaryDuplicateReadCount = 0;
    let stateDuplicateReadCount = 0;

    function createTrackedShadow(onRead: () => void) {
      const obj: Record<string, unknown> = {
        generatedAt: '2026-12-19T08:00:00.000Z',
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        schoolCount: 1,
        willAutoBind: [],
        willUpdateProfiles: sampleUpdates,
        conflicts: sampleConflicts,
        unmatchedLegacyCount: 5,
        willUpsertGroups: [],
        willArchiveGroups: [],
        counts: {
          willCreateStudents: 1500,
          willAutoBind: 320,
          willUpdateProfiles: 420,
          conflicts: 260,
          willUpsertGroups: 240,
          willArchiveGroups: 12,
        },
        truncated: true,
        sampleLimit: 200,
      };
      Object.defineProperty(obj, 'willCreateStudents', {
        enumerable: true,
        get() {
          onRead();
          return sampleStudents;
        },
      });
      return obj;
    }

    const overview = {
      config: {
        mode: 'shadow',
        pushEnabled: false,
        baseUrl: 'https://signin.example.edu.cn',
        hasPullToken: true,
        hasPushToken: false,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        tlsSpkiSha256: '',
        pollIntervalSeconds: 60,
      },
      summary: {
        mode: 'shadow',
        pushEnabled: false,
        configured: true,
        sourceInstanceId: '11111111-1111-4111-8111-111111111111',
        epoch: '22222222-2222-4222-8222-222222222222',
        lastPulledAt: '2026-12-19T08:00:00.000Z',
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
        shadowReport: createTrackedShadow(() => {
          summaryDuplicateReadCount += 1;
        }),
      },
      syncRunning: false,
      schools: [{ _id: 'school-1', name: '中国民航大学' }],
      mappings: [],
      conflicts: [],
      conflictTotal: 0,
      conflictPage: 1,
      conflictPageSize: 30,
      conflictStatus: 'all',
      conflictSchoolId: null,
      candidateUserMap: {},
      syncState: {
        cursor: null,
        highWatermark: null,
        lastPulledAt: '2026-12-19T08:00:00.000Z',
        lastFullyAppliedAt: null,
        lastPushedAt: null,
        consecutiveFailures: 0,
        lastError: null,
        shadowReport: createTrackedShadow(() => {
          stateDuplicateReadCount += 1;
        }),
      },
      shadowReport: createTrackedShadow(() => {
        primaryReadCount += 1;
      }),
      tombstones: [],
    };

    const bs = makeBootstrap('admin_userbind_classsignin.html', overview);
    render(
      <BootstrapProvider bootstrap={bs}>
        <AdminUserbindClasssigninPage />
      </BootstrapProvider>,
    );

    // All 6 KPIs must show full counts rather than truncated sample array lengths
    const expectStatValue = (label: string, expected: string) => {
      const labelEl = screen.getByText(label);
      expect(within(labelEl.parentElement!).getByText(expected)).toBeInTheDocument();
    };
    expectStatValue('将新建学生', '1500');
    expectStatValue('将自动绑定', '320');
    expectStatValue('将更新档案', '420');
    expectStatValue('将同步只读组', '240');
    expectStatValue('将归档只读组', '12');
    expectStatValue('潜在冲突', '260');

    // Truncation hint explicitly mentions sampleLimit = 200
    expect(screen.getByText(/仅展示前 200 条样本/)).toBeInTheDocument();
    expect(screen.getByText(/预览冲突明细 \(仅展示前 200 \/ 共 260 条\)/)).toBeInTheDocument();

    // Parsed ONLY once from primary source, 0 duplicate parses of summary/syncState copies
    expect(primaryReadCount).toBe(1);
    expect(summaryDuplicateReadCount).toBe(0);
    expect(stateDuplicateReadCount).toBe(0);

    // Toggling UI switches must NOT re-run readAdminClassSigninPayload / parseShadowReport
    const pushSwitch = screen.getByRole('switch', { name: '开启本地组推送到签到系统' });
    fireEvent.click(pushSwitch);
    fireEvent.click(pushSwitch);
    expect(primaryReadCount).toBe(1);
    expect(summaryDuplicateReadCount).toBe(0);
    expect(stateDuplicateReadCount).toBe(0);
  });
});
