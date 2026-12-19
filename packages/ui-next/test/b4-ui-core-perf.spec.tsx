// @vitest-environment jsdom
import type { ClientStructuredCodeSegment } from '@hydrooj/common';
import { Compartment } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KryptonIDE } from '../src/components/krypton-ide';
import { StructuredRegionInputs } from '../src/components/structured-region-inputs';
import { DateTime } from '../src/components/ui/datetime';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '../src/lib/bootstrap';
import { formatDateTime, formatRelativeTime, formatShortDate } from '../src/lib/format';
import { ProblemDetailPage } from '../src/pages/problem-detail';
import { ProblemSubmitPage } from '../src/pages/problem-submit';
import { WorkspaceSubjectiveEditor } from '../src/pages/set-workspace/subjective-editor';
import { FunctionProblemEditorPage } from '../src/pages/structured-code-editors';
import { UserDetailPage } from '../src/pages/user';

const chartMocks = vi.hoisted(() => ({
  lastOption: null as Record<string, unknown> | null,
  instance: null as {
    isDisposed: () => boolean;
    convertFromPixel: (finder: unknown, value: unknown) => unknown;
    convertToPixel: (finder: unknown, value: unknown) => unknown;
  } | null,
}));

vi.mock('@/components/ui/echart', async () => {
  const { createElement: h } = await import('react');
  return {
    EChart({ option, className }: { option: Record<string, unknown>; className?: string }) {
      chartMocks.lastOption = option;
      return h('div', { 'data-testid': 'mock-echart', className });
    },
  };
});

vi.mock('echarts/core', () => ({
  getInstanceByDom: () => chartMocks.instance,
}));

const BASE_URLS: KryptonUrls = {
  home: '/',
  problems: '/p',
  contests: '/contest',
  homework: '/homework',
  training: '/problem-sets',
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
  trainingDetail: '/problem-sets/__TID__',
  discussionDetail: '/discuss/__DID__',
  discussionNode: '/discuss/node/__NID__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function makeBootstrap(templateName: string, data: unknown): KryptonBootstrap {
  const user: KryptonUser = {
    id: 7,
    name: 'tester',
    mail: '',
    signedIn: true,
    theme: 'light',
    viewLang: 'zh_CN',
    unreadMessages: 0,
    rp: 0,
    bio: '',
    priv: 0,
    role: 'default',
    tfa: false,
    authn: false,
    pinnedDomains: [],
    canBrowseProblemBank: true,
  };
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-18T00:00:00.000Z',
    user,
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: BASE_URLS,
    udict: {},
    page: { templateName, data },
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
}

beforeEach(() => {
  chartMocks.lastOption = null;
  chartMocks.instance = null;
  vi.stubGlobal('localStorage', createMemoryStorage());
  document.documentElement.classList.remove('dark');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  document.documentElement.classList.remove('dark');
  window.history.replaceState(null, '', '/');
});

describe('arch-127: format.ts UTC+8 default and bounded formatter cache', () => {
  it('defaults formatDateTime and formatShortDate to Asia/Shanghai and caches Intl formatters', () => {
    expect(formatDateTime('2026-07-23T08:30:00Z', 'zh-CN')).toBe('2026年7月23日 16:30');
    expect(formatDateTime('2026-07-23T08:30:00Z', 'zh-CN', 'UTC')).toBe('2026年7月23日 08:30');
    expect(formatShortDate('2026-07-23T18:00:00Z', 'zh-CN')).toBe('7月24日');
    expect(formatShortDate('2026-07-23T18:00:00Z', 'zh-CN', 'UTC')).toBe('7月23日');

    const OrigDateTimeFormat = Intl.DateTimeFormat;
    const OrigRelativeTimeFormat = Intl.RelativeTimeFormat;
    let dtfConstructs = 0;
    let rtfConstructs = 0;
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (this: unknown, ...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      dtfConstructs += 1;
      return new OrigDateTimeFormat(...args);
    } as unknown as typeof Intl.DateTimeFormat);
    vi.spyOn(Intl, 'RelativeTimeFormat').mockImplementation(function (this: unknown, ...args: ConstructorParameters<typeof Intl.RelativeTimeFormat>) {
      rtfConstructs += 1;
      return new OrigRelativeTimeFormat(...args);
    } as unknown as typeof Intl.RelativeTimeFormat);

    // Use a fresh explicit timezone not yet warmed so we observe exactly one construction.
    expect(formatDateTime('2026-07-23T08:30:00Z', 'zh-CN', 'Asia/Tokyo')).toBe('2026年7月23日 17:30');
    expect(formatDateTime('2026-07-24T08:30:00Z', 'en', 'Asia/Tokyo')).toBe('2026年7月24日 17:30');
    expect(formatDateTime('2026-07-25T08:30:00Z', 'zh_TW', 'Asia/Tokyo')).toBe('2026年7月25日 17:30');
    expect(dtfConstructs).toBe(1);

    // Relative formatter is also cached across repeated calls.
    formatRelativeTime('2026-07-23T08:30:00Z', 'zh-CN');
    const rtfCallsAfterWarm = rtfConstructs;
    formatRelativeTime('2026-07-24T08:30:00Z', 'en');
    formatRelativeTime('2026-07-25T08:30:00Z', 'zh_TW');
    expect(rtfConstructs).toBe(rtfCallsAfterWarm);

    // Existing fallback and invalid-Date RangeError contracts remain intact.
    expect(formatDateTime(null, 'zh-CN')).toBe('TBD');
    expect(formatShortDate('', 'zh-CN')).toBe('TBD');
    expect(formatRelativeTime('garbage', 'zh-CN')).toBe('Just now');
    expect(() => formatDateTime(new Date('nope'), 'zh-CN')).toThrow(RangeError);
  });
});

describe('perf-238: DateTime shared ref-counted clock and zero subscription on invalid dates', () => {
  it('creates zero intervals for invalid/null dates and non-live modes', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    const view = render(
      <div>
        <DateTime value={null} mode="relative" />
        <DateTime value="not-a-date" mode="both" />
        <DateTime value="2026-12-18T00:00:00Z" mode="datetime" />
        <DateTime value="2026-12-18T00:00:00Z" mode="relative" refreshInterval={0} />
      </div>,
    );

    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it('shares one interval across many live DateTime instances in the same bucket and cleans up on last unmount', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-18T08:00:00.000Z');
    vi.setSystemTime(baseMs);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const targetIso = new Date(baseMs - 30_000).toISOString();
    function List({ count }: { count: number }) {
      return (
        <div>
          {Array.from({ length: count }, (_, idx) => (
            <DateTime key={idx} value={targetIso} mode="relative" refreshInterval={5_000} />
          ))}
        </div>
      );
    }

    const view = render(<List count={10} />);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // Unmounting 9 of 10 keeps the shared interval alive.
    view.rerender(<List count={1} />);
    expect(clearIntervalSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    // Advancing clock updates the remaining live subscriber.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText(/分钟前/)).toBeInTheDocument();

    // Unmounting the last subscriber clears the shared interval.
    view.rerender(<List count={0} />);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unsubscribes and stops the timer when value transitions from valid to invalid', () => {
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const view = render(<DateTime value="2026-12-18T00:00:00Z" mode="relative" refreshInterval={2_000} />);
    expect(vi.getTimerCount()).toBe(1);

    view.rerender(<DateTime value={null} mode="relative" refreshInterval={2_000} />);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('perf-258: ProblemDetailPage IDE left column drag isolation and cleanup', () => {
  it('attaches drag listeners only while dragging, throttles via rAF, avoids re-rendering ProblemDetailPage, and cleans up on unmount', async () => {
    window.history.replaceState(null, '', '/p/P1000?ide=1');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          rdocs: [
            {
              _id: 'r1',
              lang: 'cc.cc17',
              status: 1,
              score: 100,
              time: 12,
              memory: 256,
              submitAt: '2026-07-23T08:30:00.000Z',
            },
          ],
        }),
      ),
    );

    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    let pdocReads = 0;
    const basePdoc = {
      docId: 1000,
      pid: 'P1000',
      title: 'A + B',
      content: '输入两个整数',
      config: { type: 'default', time: '1000ms', memory: '256MB', langs: ['cc.cc17'] },
      programmingStatementView: {
        schemaVersion: 1 as const,
        locale: 'zh-CN' as const,
        description: { state: 'present' as const, content: '计算 A+B' },
        input: { state: 'present' as const, content: '两个整数' },
        output: { state: 'present' as const, content: '一个整数' },
        limits: { complete: true, time: '1000ms', memory: '256MB' },
      },
    };
    const pageData: Record<string, unknown> = {
      canSubmitProblem: true,
      mode: 'normal',
    };
    Object.defineProperty(pageData, 'pdoc', {
      enumerable: true,
      get: () => {
        pdocReads += 1;
        return basePdoc;
      },
    });

    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_detail.html', pageData)}>
        <ProblemDetailPage />
      </BootstrapProvider>,
    );

    // Wait for lazy KryptonIDE + records toggle button to mount.
    const recordsToggle = await screen.findByRole('button', { name: /提交记录/ });
    // Before opening/dragging: no mousemove/mouseup/blur drag listeners on window.
    const countWindowListener = (spy: typeof addSpy, type: string) =>
      spy.mock.calls.filter(([eventName]) => eventName === type).length;
    const baseMouseMove = countWindowListener(addSpy, 'mousemove');
    const baseMouseUp = countWindowListener(addSpy, 'mouseup');
    const baseBlur = countWindowListener(addSpy, 'blur');

    fireEvent.click(recordsToggle);
    const divider = await screen.findByTestId('ide-records-divider');
    // Still zero drag listeners before mousedown!
    expect(countWindowListener(addSpy, 'mousemove')).toBe(baseMouseMove);
    expect(countWindowListener(addSpy, 'mouseup')).toBe(baseMouseUp);
    expect(countWindowListener(addSpy, 'blur')).toBe(baseBlur);

    // Wait for fetched record timestamp formatted in UTC+8 (16:30).
    expect(await screen.findByText(/07\/23 16:30/)).toBeInTheDocument();

    const column = divider.parentElement as HTMLElement;
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 400,
      width: 400,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const pdocReadsBeforeDrag = pdocReads;
    rafSpy.mockClear();
    rafQueue.length = 0;
    fireEvent.mouseDown(divider);

    expect(document.body.style.cursor).toBe('row-resize');
    expect(document.body.style.userSelect).toBe('none');
    expect(countWindowListener(addSpy, 'mousemove')).toBe(baseMouseMove + 1);
    expect(countWindowListener(addSpy, 'mouseup')).toBe(baseMouseUp + 1);
    expect(countWindowListener(addSpy, 'blur')).toBe(baseBlur + 1);

    // Multiple mousemoves before frame flush schedule only one rAF and use the latest Y.
    fireEvent.mouseMove(window, { clientY: 150 });
    fireEvent.mouseMove(window, { clientY: 200 });
    fireEvent.mouseMove(window, { clientY: 250 });
    expect(rafSpy).toHaveBeenCalledTimes(1);

    act(() => {
      const cb = rafQueue.shift();
      cb?.(16);
    });

    // Left column updated to 50% (250 / 500) WITHOUT re-rendering ProblemDetailPage!
    expect((divider.nextElementSibling as HTMLElement).style.height).toBe('50%');
    expect(pdocReads).toBe(pdocReadsBeforeDrag);

    // Blur ends drag and removes listeners + resets body styles.
    fireEvent(window, new Event('blur'));
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
    expect(countWindowListener(removeSpy, 'mousemove')).toBeGreaterThanOrEqual(1);
    expect(countWindowListener(removeSpy, 'mouseup')).toBeGreaterThanOrEqual(1);
    expect(countWindowListener(removeSpy, 'blur')).toBeGreaterThanOrEqual(1);

    // Unmounting mid-drag cancels pending rAF and resets body styles.
    fireEvent.mouseDown(divider);
    fireEvent.mouseMove(window, { clientY: 300 });
    expect(document.body.style.cursor).toBe('row-resize');
    view.unmount();
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
  });
});

describe('arch-135: controlled KryptonIDE simple mode and ProblemSubmitPage language switch', () => {
  it('switches language in ProblemSubmitPage without remounting EditorView or mutating global krypton:ide-lang', async () => {
    localStorage.setItem('krypton:ide-lang', 'go');
    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy');
    const reconfigureSpy = vi.spyOn(Compartment.prototype, 'reconfigure');

    const bootstrap = makeBootstrap('problem_submit.html', {
      pdoc: { docId: 42, pid: 'P0042', title: 'Test Submit' },
      langRange: { 'cc.cc17': 'C++17', py3: 'Python 3' },
    });

    render(
      <BootstrapProvider bootstrap={bootstrap}>
        <ProblemSubmitPage />
      </BootstrapProvider>,
    );

    const cmEditorBefore = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.cm-editor');
      expect(el).not.toBeNull();
      return el!;
    });

    // Global krypton:ide-lang must NOT have been overwritten or read by simple mode.
    expect(localStorage.getItem('krypton:ide-lang')).toBe('go');
    const statusBar = cmEditorBefore.parentElement!.nextElementSibling as HTMLElement;
    expect(statusBar).toHaveTextContent('C++17');

    destroySpy.mockClear();
    reconfigureSpy.mockClear();

    // Switch language via the SimpleSelect combobox on ProblemSubmitPage.
    const langTrigger = document.getElementById('submit-lang')!;
    fireEvent.click(langTrigger);
    fireEvent.click(screen.getByRole('option', { name: 'Python 3' }));

    await waitFor(() => {
      expect(statusBar).toHaveTextContent('Python 3');
    });
    await waitFor(() => {
      expect(reconfigureSpy).toHaveBeenCalled();
    });

    // EditorView stayed mounted (same DOM node, zero destroy calls) and global preference stayed untouched.
    expect(document.querySelector('.cm-editor')).toBe(cmEditorBefore);
    expect(destroySpy).not.toHaveBeenCalled();
    expect(localStorage.getItem('krypton:ide-lang')).toBe('go');
  });

  it('syncs defaultLang updates in standalone mode="simple" KryptonIDE without reading/writing krypton:ide-lang', async () => {
    localStorage.setItem('krypton:ide-lang', 'rust');
    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy');

    const view = render(
      <KryptonIDE mode="simple" langs={[]} defaultLang="yaml" value="time: 1s" onValueChange={() => {}} minHeight={120} />,
    );

    const cmEditor = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.cm-editor');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(screen.getByText('YAML')).toBeInTheDocument();
    expect(localStorage.getItem('krypton:ide-lang')).toBe('rust');

    view.rerender(
      <KryptonIDE mode="simple" langs={[]} defaultLang="json" value="{}" onValueChange={() => {}} minHeight={120} />,
    );

    await waitFor(() => {
      expect(screen.getByText('JSON')).toBeInTheDocument();
    });
    expect(document.querySelector('.cm-editor')).toBe(cmEditor);
    expect(destroySpy).not.toHaveBeenCalled();
    expect(localStorage.getItem('krypton:ide-lang')).toBe('rust');
  });
});

describe('perf-267: WorkspaceSubjectiveEditor debounced preview and allocation-free char count', () => {
  it('debounces split-mode preview by 150ms, syncs immediately on mode switch/external reset, and counts Unicode code points accurately', () => {
    vi.useFakeTimers();

    function ControlledHarness({ initial }: { initial: string }) {
      const [val, setVal] = useState(initial);
      return (
        <div>
          <button type="button" onClick={() => setVal('### 外部重置')}>
            reset
          </button>
          <WorkspaceSubjectiveEditor value={val} onChange={setVal} />
        </div>
      );
    }

    render(<ControlledHarness initial={' 中 文\n\t😀🚀 '} />);
    expect(screen.getByText('净字数 4')).toBeInTheDocument();
    expect(screen.getByText('行数 2')).toBeInTheDocument();

    const textarea = screen.getByRole('textbox', { name: '主观题答案' });

    // Edit in edit mode, then switch to split: preview syncs immediately without waiting 150ms.
    fireEvent.change(textarea, { target: { value: '初始内容' } });
    fireEvent.click(screen.getByRole('tab', { name: '分栏预览' }));
    const preview = screen.getByLabelText('答案预览');
    expect(preview).toHaveTextContent('初始内容');

    // Typing while in split mode is debounced by 150ms.
    fireEvent.change(textarea, { target: { value: '第一次键入' } });
    fireEvent.change(textarea, { target: { value: '最终键入内容' } });
    expect(preview).toHaveTextContent('初始内容');
    expect(preview).not.toHaveTextContent('最终键入内容');

    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(preview).toHaveTextContent('初始内容');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(preview).toHaveTextContent('最终键入内容');

    // External reset syncs immediately even in split mode.
    fireEvent.click(screen.getByRole('button', { name: 'reset' }));
    expect(preview).toHaveTextContent('外部重置');
  });
});

describe('perf-237 & perf-268: StructuredRegionCodeEditor Compartments and lazy student preview', () => {
  it('reconfigures StructuredRegionCodeEditor Compartments without destroying EditorView on prop updates', async () => {
    const surface: ClientStructuredCodeSegment[] = [
      { type: 'code', code: 'int solve() {' },
      { type: 'region', id: 'r1', title: '实现 1' },
      { type: 'code', code: '}' },
    ];
    const destroySpy = vi.spyOn(EditorView.prototype, 'destroy');
    const reconfigureSpy = vi.spyOn(Compartment.prototype, 'reconfigure');

    const view = render(
      <StructuredRegionInputs
        surface={surface}
        values={{ r1: 'return 1;' }}
        onChange={() => {}}
        lang="c"
        readOnly={false}
        prohibitExternalCodeInjection={false}
      />,
    );

    const cmEditor = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.cm-editor');
      expect(el).not.toBeNull();
      return el!;
    });
    const cmContent = cmEditor.querySelector<HTMLElement>('.cm-content')!;
    expect(cmContent.getAttribute('aria-label')).toBe('实现 1代码编辑器');

    destroySpy.mockClear();
    reconfigureSpy.mockClear();

    // Update lang, readOnly, label, and paste-blocking without recreating EditorView.
    view.rerender(
      <StructuredRegionInputs
        surface={[
          { type: 'code', code: 'int solve() {' },
          { type: 'region', id: 'r1', title: '实现 2' },
          { type: 'code', code: '}' },
        ]}
        values={{ r1: 'return 1;' }}
        onChange={() => {}}
        lang="py3"
        readOnly
        prohibitExternalCodeInjection
      />,
    );

    expect(document.querySelector('.cm-editor')).toBe(cmEditor);
    expect(destroySpy).not.toHaveBeenCalled();
    expect(reconfigureSpy).toHaveBeenCalled();
    expect(cmContent.getAttribute('aria-label')).toBe('实现 2代码编辑器');

    // Paste blocking works dynamically via Compartment reconfiguration.
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { types: ['text/plain'], getData: () => 'hack' } });
    await act(async () => {
      cmContent.dispatchEvent(paste);
    });
    expect(paste.defaultPrevented).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent('当前真实性训练禁止粘贴或拖入外部代码');
  });

  it('only computes and mounts student safe preview inside FunctionProblemEditorPage when template stage & details are open', () => {
    const bootstrap = makeBootstrap('problem_edit_function', {
      page_name: 'problem_edit_function',
      pdoc: { docId: 9, title: '函数题', content: '描述', structureRevision: 1 },
      structuredConfig: {
        main: {
          mode: 'function',
          lang: 'c',
          source: 'int f() {\n  return 0;\n}',
          publicRanges: [{ startLine: 0, endLine: 1 }],
          regions: [{ id: 'reg1', startLine: 1, endLine: 2, title: '主逻辑' }],
          cases: [],
        },
      },
      testdata: [],
      langRange: { c: 'C' },
    });

    const { container } = render(
      <BootstrapProvider bootstrap={bootstrap}>
        <FunctionProblemEditorPage />
      </BootstrapProvider>,
    );

    // Stage 1 (metadata): preview is NOT mounted.
    expect(screen.queryByLabelText('连续代码作答区')).toBeNull();

    // Switch to template stage with details closed: preview is still NOT mounted.
    fireEvent.click(screen.getByRole('button', { name: /模板与作答区/ }));
    expect(screen.queryByLabelText('连续代码作答区')).toBeNull();

    // Expand <details>: preview mounts.
    const details = container.querySelector('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(screen.getByLabelText('连续代码作答区')).toBeInTheDocument();

    // Collapse <details>: preview unmounts.
    details.open = false;
    fireEvent(details, new Event('toggle'));
    expect(screen.queryByLabelText('连续代码作答区')).toBeNull();
  });
});

describe('perf-277 & perf-278: ActivityHeatmap memoization and ExternalRatingSiteBlock rAF + binary search', () => {
  it('sorts ActivityHeatmap counts once per daily change and performs zero sorts on theme toggle', async () => {
    const daily: Record<string, number> = {};
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    for (let i = 0; i < 120; i += 1) {
      const d = new Date(now.getTime() - i * 86_400_000);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      daily[key] = (i % 9) + 1;
    }

    let dailyReads = 0;
    const trackedDaily = new Proxy(daily, {
      get(target, prop, receiver) {
        if (typeof prop === 'string') dailyReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

    const origSort = Array.prototype.sort;
    let numericSortCalls = 0;
    vi.spyOn(Array.prototype, 'sort').mockImplementation(function (this: unknown[], compareFn?: (a: unknown, b: unknown) => number) {
      if (this.length > 0 && typeof this[0] === 'number') numericSortCalls += 1;
      return origSort.call(this, compareFn);
    });

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('user_detail.html', {
          udoc: { _id: 9, uname: 'alice', rp: 10 },
          profileStats: { nSubmit: 200, nAccept: 100, rp: 10, rank: 1 },
          daily: trackedDaily,
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    // Only a single sort for quartiles (not 371 per-cell sorts) and 371 daily lookups.
    expect(numericSortCalls).toBe(1);
    expect(dailyReads).toBe(371);

    const readsAfterMount = dailyReads;
    numericSortCalls = 0;

    // Toggling color mode triggers useColorMode re-render with ZERO heatmap rebuilds or sorts.
    await act(async () => {
      document.documentElement.classList.add('dark');
      await Promise.resolve();
    });
    expect(numericSortCalls).toBe(0);
    expect(dailyReads).toBe(readsAfterMount);
  });

  it('throttles ExternalRatingSiteBlock hover via rAF, calls convertFromPixel once, handles invalid pixel results, and omits unused tooltip formatter', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const t1 = Date.parse('2026-01-01T00:00:00.000Z');
    const t2 = Date.parse('2026-02-01T00:00:00.000Z');
    const t3 = Date.parse('2026-03-01T00:00:00.000Z');

    const convertFromPixel = vi.fn((_finder: unknown, coords: unknown) => {
      const x = Array.isArray(coords) ? Number(coords[0]) : 0;
      if (x < 0) return [Number.NaN, Number.NaN];
      if (x < 100) return [t1 + 1000, 1500];
      if (x < 200) return [t2 - 500, 1650];
      return [t3 + 5000, 1800];
    });
    const convertToPixel = vi.fn();
    chartMocks.instance = {
      isDisposed: () => false,
      convertFromPixel,
      convertToPixel,
    };

    const view = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('user_detail.html', {
          udoc: { _id: 9, uname: 'alice', rp: 10 },
          profileStats: { nSubmit: 8, nAccept: 3, rp: 10, rank: 1 },
          externalRating: {
            codeforces: { handle: 'alice-cf', rating: 1800, fetchedAt: '2026-03-02T00:00:00.000Z', publicShow: true },
          },
          externalRatingHistory: {
            codeforces: [
              { ratedAt: '2026-01-01T00:00:00.000Z', rating: 1500, contestName: 'CF Round 1' },
              { ratedAt: '2026-02-01T00:00:00.000Z', rating: 1650, contestName: 'CF Round 2' },
              { ratedAt: '2026-03-01T00:00:00.000Z', rating: 1800, contestName: 'CF Round 3' },
            ],
          },
        })}
      >
        <UserDetailPage />
      </BootstrapProvider>,
    );

    const chartDiv = await screen.findByTestId('mock-echart');

    // Unused tooltip.formatter is omitted when showContent is false.
    const tooltipOpt = chartMocks.lastOption?.tooltip as Record<string, unknown> | undefined;
    expect(tooltipOpt?.showContent).toBe(false);
    expect(tooltipOpt?.formatter).toBeUndefined();
    vi.spyOn(chartDiv, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 240,
      left: 10,
      right: 310,
      width: 300,
      height: 240,
      x: 10,
      y: 0,
      toJSON: () => ({}),
    });
    const hoverHost = chartDiv.parentElement as HTMLElement;

    // Multiple mousemoves within one frame coalesce into a single rAF + single convertFromPixel call.
    fireEvent.mouseMove(hoverHost, { clientX: 50 });
    fireEvent.mouseMove(hoverHost, { clientX: 160 });
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(convertFromPixel).not.toHaveBeenCalled();

    act(() => {
      rafQueue.shift()?.(16);
    });

    expect(convertFromPixel).toHaveBeenCalledTimes(1);
    expect(convertFromPixel).toHaveBeenCalledWith({ seriesIndex: 0 }, [150, 0]);
    expect(convertToPixel).not.toHaveBeenCalled();

    // Invalid convertFromPixel return does not throw.
    fireEvent.mouseMove(hoverHost, { clientX: 0 });
    act(() => {
      rafQueue.shift()?.(32);
    });
    expect(convertFromPixel).toHaveBeenCalledTimes(2);
    expect(convertToPixel).not.toHaveBeenCalled();

    // Leaving while a rAF is pending cancels the rAF cleanly.
    fireEvent.mouseMove(hoverHost, { clientX: 260 });
    fireEvent.mouseLeave(hoverHost);
    expect(cancelRafSpy).toHaveBeenCalled();

    // Unmounting while a rAF is pending also cancels the rAF cleanly.
    fireEvent.mouseMove(hoverHost, { clientX: 260 });
    const cancelsBeforeUnmount = cancelRafSpy.mock.calls.length;
    view.unmount();
    expect(cancelRafSpy.mock.calls.length).toBeGreaterThan(cancelsBeforeUnmount);
  });
});
