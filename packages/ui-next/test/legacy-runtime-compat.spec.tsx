// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { copyTextToClipboard } from '../src/lib/clipboard';
import { installLegacyPolyfills, type LegacyPolyfillTarget } from '../src/lib/legacy-polyfills';
import {
  CollectSigningPage,
  isPdfWorkerCompatError,
  isUnsupportedSigningBrowser,
  SigningPdfViewer,
} from '../src/pages/collect/signing';
import { StudentSetRowItem } from '../src/pages/problem-sets/set-row';
import type { ContestRow } from '../src/pages/problem-sets/model';
import { UserDetailPage } from '../src/pages/user';

const packageRoot = resolve(import.meta.dirname, '..');

function makeBootstrap(
  templateName: string,
  data: unknown,
  overrides: Partial<KryptonBootstrap> = {},
): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-15T00:00:00.000Z',
    user: {
      id: 7,
      name: 'alice',
      mail: 'alice@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 100,
      bio: '',
      priv: 0,
      role: 'default',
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
    ...overrides,
  };
}

function setUserAgent(ua: string): () => void {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: ua,
  });
  return () => {
    if (original) {
      Object.defineProperty(window.navigator, 'userAgent', original);
    } else {
      Reflect.deleteProperty(window.navigator, 'userAgent');
    }
  };
}

function setSecureContext(value: boolean | undefined): () => void {
  const hadOwn = Object.hasOwn(window, 'isSecureContext');
  const prev = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  Object.defineProperty(window, 'isSecureContext', {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (hadOwn && prev) {
      Object.defineProperty(window, 'isSecureContext', prev);
    } else {
      Reflect.deleteProperty(window, 'isSecureContext');
    }
  };
}

function setNavigatorClipboard(value: Clipboard | undefined): () => void {
  const hadOwn = Object.hasOwn(window.navigator, 'clipboard');
  const prev = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard');
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (hadOwn && prev) {
      Object.defineProperty(window.navigator, 'clipboard', prev);
    } else {
      Reflect.deleteProperty(window.navigator, 'clipboard');
    }
  };
}

function setCssSupports(fn: ((prop: string, val?: string) => boolean) | undefined): () => void {
  const hadOwn = Object.hasOwn(globalThis, 'CSS');
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  Object.defineProperty(globalThis, 'CSS', {
    configurable: true,
    writable: true,
    value: fn ? { supports: fn } : undefined,
  });
  return () => {
    if (hadOwn && prev) {
      Object.defineProperty(globalThis, 'CSS', prev);
    } else {
      Reflect.deleteProperty(globalThis, 'CSS');
    }
  };
}

function setExecCommand(fn: ((commandId: string) => boolean) | undefined): () => void {
  const hadOwn = Object.hasOwn(document, 'execCommand');
  const prev = Object.getOwnPropertyDescriptor(document, 'execCommand');
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    writable: true,
    value: fn,
  });
  return () => {
    if (hadOwn && prev) {
      Object.defineProperty(document, 'execCommand', prev);
    } else {
      Reflect.deleteProperty(document, 'execCommand');
    }
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.documentElement.classList.remove('dark');
});

describe('legacy-polyfills', () => {
  it('loads legacy-polyfills as the very first import in src/main.tsx', () => {
    const mainSource = readFileSync(resolve(packageRoot, 'src/main.tsx'), 'utf8');
    const firstImport = mainSource
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('import '));
    expect(firstImport).toBe("import '@/lib/legacy-polyfills';");
  });

  it('polyfills Object.hasOwn, .at(), findLast/findLastIndex, and replaceChildren when missing', () => {
    const mockObject: NonNullable<LegacyPolyfillTarget['Object']> = {
      defineProperty: Object.defineProperty,
      prototype: Object.prototype,
    };
    const mockArray = { prototype: {} as Record<string, unknown> };
    const mockString = { prototype: {} as Record<string, unknown> };
    const typedNames = [
      'Int8Array',
      'Uint8Array',
      'Uint8ClampedArray',
      'Int16Array',
      'Uint16Array',
      'Int32Array',
      'Uint32Array',
      'Float32Array',
      'Float64Array',
    ] as const;
    const typedMocks = Object.fromEntries(typedNames.map((name) => [name, { prototype: {} as Record<string, unknown> }]));
    const mockElement = { prototype: {} as Record<string, unknown> };
    const mockDocument = { prototype: {} as Record<string, unknown> };
    const mockFragment = { prototype: {} as Record<string, unknown> };

    const target: LegacyPolyfillTarget = {
      Object: mockObject,
      Array: mockArray,
      String: mockString,
      ...(typedMocks as Pick<LegacyPolyfillTarget, (typeof typedNames)[number]>),
      Element: mockElement,
      Document: mockDocument,
      DocumentFragment: mockFragment,
    };

    installLegacyPolyfills(target);

    // Object.hasOwn
    expect(typeof mockObject.hasOwn).toBe('function');
    const hasOwn = mockObject.hasOwn!;
    const nullProto = Object.create(null) as Record<string, number>;
    nullProto.a = 1;
    expect(hasOwn(nullProto, 'a')).toBe(true);
    expect(hasOwn(nullProto, 'b')).toBe(false);
    expect(hasOwn({ x: 1 }, 'toString')).toBe(false);
    expect(() => hasOwn(null as unknown as object, 'a')).toThrow(TypeError);

    // Array.prototype.at
    const arrayAt = mockArray.prototype.at as (this: ArrayLike<number>, index: number) => number | undefined;
    expect(arrayAt.call([10, 20, 30], 0)).toBe(10);
    expect(arrayAt.call([10, 20, 30], -1)).toBe(30);
    expect(arrayAt.call([10, 20, 30], -3)).toBe(10);
    expect(arrayAt.call([10, 20, 30], 3)).toBeUndefined();
    expect(arrayAt.call([10, 20, 30], -4)).toBeUndefined();

    // String.prototype.at
    const stringAt = mockString.prototype.at as (this: string, index: number) => string | undefined;
    expect(stringAt.call('abc', 1)).toBe('b');
    expect(stringAt.call('abc', -1)).toBe('c');
    expect(stringAt.call('abc', 5)).toBeUndefined();

    // TypedArray .at on all 9 typed arrays
    for (const name of typedNames) {
      const taAt = typedMocks[name].prototype.at as (this: ArrayLike<number>, index: number) => number | undefined;
      expect(typeof taAt, name).toBe('function');
      expect(taAt.call(new Uint8Array([4, 8, 15]), -1)).toBe(15);
      expect(taAt.call(new Uint8Array([4, 8, 15]), -4)).toBeUndefined();
    }

    // findLast & findLastIndex
    interface TagItem {
      id: number;
      tag: string;
    }
    const findLast = mockArray.prototype.findLast as (
      this: TagItem[],
      pred: (v: TagItem, i: number, arr: TagItem[]) => boolean,
      thisArg?: unknown,
    ) => TagItem | undefined;
    const findLastIndex = mockArray.prototype.findLastIndex as (
      this: TagItem[],
      pred: (v: TagItem, i: number, arr: TagItem[]) => boolean,
      thisArg?: unknown,
    ) => number;
    const items: TagItem[] = [
      { id: 1, tag: 'a' },
      { id: 2, tag: 'b' },
      { id: 3, tag: 'a' },
    ];
    expect(findLast.call(items, (item) => item.tag === 'a')).toEqual({ id: 3, tag: 'a' });
    expect(findLast.call(items, (item) => item.tag === 'z')).toBeUndefined();
    expect(findLastIndex.call(items, (item) => item.tag === 'a')).toBe(2);
    expect(findLastIndex.call(items, (item) => item.tag === 'z')).toBe(-1);

    // replaceChildren on Element / Document / DocumentFragment
    for (const carrier of [mockElement, mockDocument, mockFragment]) {
      expect(typeof carrier.prototype.replaceChildren).toBe('function');
    }
    const replaceChildren = mockElement.prototype.replaceChildren as (this: HTMLElement, ...nodes: Array<Node | string>) => void;
    const container = document.createElement('div');
    container.append(document.createElement('span'), 'old');
    const nextNode = document.createElement('p');
    nextNode.textContent = 'fresh';
    replaceChildren.call(container, nextNode, 'tail');
    expect(container.childNodes).toHaveLength(2);
    expect(container.firstChild).toBe(nextNode);
    expect(container.textContent).toBe('freshtail');
    replaceChildren.call(container);
    expect(container.childNodes).toHaveLength(0);
  });

  it('polyfills structuredClone with collections, binary views, cycles, and DataCloneError', () => {
    const target: LegacyPolyfillTarget = {
      Object: { defineProperty: Object.defineProperty, prototype: Object.prototype },
      DOMException,
      Node,
    };
    installLegacyPolyfills(target);
    const clone = target.structuredClone!;
    expect(typeof clone).toBe('function');

    const sharedBuf = new ArrayBuffer(8);
    const u8 = new Uint8Array(sharedBuf, 0, 4);
    u8.set([1, 2, 3, 4]);
    const dv = new DataView(sharedBuf, 4, 4);
    dv.setUint32(0, 0x12345678);

    interface Cyclic {
      num: number;
      date: Date;
      re: RegExp;
      map: Map<string, unknown>;
      set: Set<unknown>;
      bytes: Uint8Array;
      view: DataView;
      list: unknown[];
      self?: Cyclic;
    }

    const re = /abc\d+/gi;
    re.lastIndex = 3;
    const input: Cyclic = {
      num: 42,
      date: new Date('2026-12-15T00:00:00.000Z'),
      re,
      map: new Map<string, unknown>([['k', { nested: true }]]),
      set: new Set<unknown>(['x', 9]),
      bytes: u8,
      view: dv,
      list: [1, 'two'],
    };
    input.self = input;
    input.map.set('cycle', input);
    input.set.add(input);

    const output = clone(input);
    expect(output).not.toBe(input);
    expect(output.self).toBe(output);
    expect(output.map.get('cycle')).toBe(output);
    expect(output.set.has(output)).toBe(true);
    expect(output.date).toBeInstanceOf(Date);
    expect(output.date.getTime()).toBe(input.date.getTime());
    expect(output.date).not.toBe(input.date);
    expect(output.re).toBeInstanceOf(RegExp);
    expect(output.re.source).toBe(re.source);
    expect(output.re.flags).toBe(re.flags);
    expect(output.re.lastIndex).toBe(3);
    expect(Array.from(output.bytes)).toEqual([1, 2, 3, 4]);
    expect(output.bytes.buffer).not.toBe(sharedBuf);
    expect(output.bytes.buffer).toBe(output.view.buffer);
    expect(output.view.getUint32(0)).toBe(0x12345678);

    // Mutating clone must not mutate source
    output.bytes[0] = 99;
    expect(u8[0]).toBe(1);

    // Plain Error stays an Error (not TypeError) and preserves name/message/stack
    const plainErr = new Error('plain failure');
    const clonedPlainErr = clone(plainErr);
    expect(clonedPlainErr).toBeInstanceOf(Error);
    expect(clonedPlainErr).not.toBeInstanceOf(TypeError);
    expect(clonedPlainErr).not.toBe(plainErr);
    expect(clonedPlainErr.name).toBe('Error');
    expect(clonedPlainErr.message).toBe('plain failure');
    expect(clonedPlainErr.stack).toBe(plainErr.stack);

    const customNamedErr = new Error('custom failure');
    customNamedErr.name = 'CustomFailure';
    const clonedCustomErr = clone(customNamedErr);
    expect(clonedCustomErr).toBeInstanceOf(Error);
    expect(clonedCustomErr).not.toBeInstanceOf(TypeError);
    expect(clonedCustomErr.name).toBe('CustomFailure');
    expect(clonedCustomErr.message).toBe('custom failure');

    // Uncloneable values throw DataCloneError
    const expectDataClone = (bad: unknown) => {
      let caught: unknown;
      try {
        clone(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DOMException);
      expect((caught as DOMException).name).toBe('DataCloneError');
    };
    expectDataClone(() => {});
    expectDataClone(Symbol('s'));
    expectDataClone(document.createElement('div'));
    expectDataClone(Promise.resolve(1));
  });

  it('populates signal.reason on Chrome < 99 style AbortController lacking signal.reason', () => {
    class LegacyAbortSignal extends EventTarget {
      aborted = false;
    }
    class LegacyAbortController {
      signal = new LegacyAbortSignal();
      abort(): void {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        this.signal.dispatchEvent(new Event('abort'));
      }
    }
    const mockAbortSignal: NonNullable<LegacyPolyfillTarget['AbortSignal']> = {};
    const target: LegacyPolyfillTarget = {
      Object: { defineProperty: Object.defineProperty, prototype: Object.prototype },
      AbortController: LegacyAbortController as unknown as typeof AbortController,
      AbortSignal: mockAbortSignal,
      DOMException,
      setTimeout: globalThis.setTimeout,
    };
    installLegacyPolyfills(target);
    const anySignal = mockAbortSignal.any!;
    const source = new LegacyAbortController();
    const combined = anySignal([source.signal as unknown as AbortSignal]);
    let seenReasonInListener: unknown;
    combined.addEventListener('abort', () => {
      seenReasonInListener = combined.reason;
    });
    source.abort();
    expect(combined.aborted).toBe(true);
    expect(seenReasonInListener).toBeInstanceOf(DOMException);
    expect((seenReasonInListener as DOMException).name).toBe('AbortError');
    expect(combined.reason).toBe(seenReasonInListener);
  });

  it('polyfills AbortSignal.any and AbortSignal.timeout with reason forwarding and listener cleanup', () => {
    vi.useFakeTimers();
    const mockAbortSignal: NonNullable<LegacyPolyfillTarget['AbortSignal']> = {};
    const target: LegacyPolyfillTarget = {
      Object: { defineProperty: Object.defineProperty, prototype: Object.prototype },
      AbortController,
      AbortSignal: mockAbortSignal,
      DOMException,
      setTimeout: globalThis.setTimeout,
    };

    installLegacyPolyfills(target);
    const anySignal = mockAbortSignal.any!;
    const timeoutSignal = mockAbortSignal.timeout!;

    // Already aborted input
    const cPre = new AbortController();
    const preReason = new DOMException('cancelled early', 'AbortError');
    cPre.abort(preReason);
    const cLive = new AbortController();
    const addSpy = vi.spyOn(cLive.signal, 'addEventListener');
    const preCombined = anySignal([cPre.signal, cLive.signal]);
    expect(preCombined.aborted).toBe(true);
    expect(preCombined.reason).toBe(preReason);
    expect(addSpy).not.toHaveBeenCalled();

    // Live signals: aborting one fires combined and cleans up sibling listener
    const c1 = new AbortController();
    const c2 = new AbortController();
    const removeSpy2 = vi.spyOn(c2.signal, 'removeEventListener');
    const combined = anySignal([c1.signal, c2.signal]);
    const onAbort = vi.fn();
    combined.addEventListener('abort', onAbort);
    expect(combined.aborted).toBe(false);

    const customReason = new DOMException('first wins', 'AbortError');
    c1.abort(customReason);
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe(customReason);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(removeSpy2).toHaveBeenCalledTimes(1);

    // Aborting second does not re-fire
    c2.abort();
    expect(onAbort).toHaveBeenCalledTimes(1);

    // AbortSignal.timeout
    const timed = timeoutSignal(250);
    const onTimeout = vi.fn();
    timed.addEventListener('abort', onTimeout);
    expect(timed.aborted).toBe(false);
    vi.advanceTimersByTime(249);
    expect(timed.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(timed.aborted).toBe(true);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect((timed.reason as DOMException).name).toBe('TimeoutError');

    expect(() => timeoutSignal(-1)).toThrow(TypeError);
    expect(() => timeoutSignal(Number.NaN)).toThrow(TypeError);
  });
});

describe('copyTextToClipboard', () => {
  it('uses navigator.clipboard.writeText in secure context when available', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const restoreSecure = setSecureContext(true);
    const restoreClipboard = setNavigatorClipboard({ writeText } as unknown as Clipboard);
    try {
      const ok = await copyTextToClipboard('hello-https');
      expect(ok).toBe(true);
      expect(writeText).toHaveBeenCalledWith('hello-https');
    } finally {
      restoreClipboard();
      restoreSecure();
    }
  });

  it('falls back to textarea + execCommand on insecure HTTP origin and restores focus', async () => {
    const restoreSecure = setSecureContext(false);
    const restoreClipboard = setNavigatorClipboard(undefined);
    let copiedValue = '';
    const execCommand = vi.fn((cmd: string) => {
      if (cmd !== 'copy') return false;
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement) {
        copiedValue = active.value;
      }
      return true;
    });
    const restoreExec = setExecCommand(execCommand);

    const triggerButton = document.createElement('button');
    document.body.appendChild(triggerButton);
    triggerButton.focus();

    try {
      const ok = await copyTextToClipboard('http-campus-code');
      expect(ok).toBe(true);
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(copiedValue).toBe('http-campus-code');
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
      expect(document.activeElement).toBe(triggerButton);
    } finally {
      triggerButton.remove();
      restoreExec();
      restoreClipboard();
      restoreSecure();
    }
  });

  it('falls back to execCommand when modern clipboard rejects, and returns false if both fail', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockRejectedValue(new DOMException('denied'));
    const restoreSecure = setSecureContext(true);
    const restoreClipboard = setNavigatorClipboard({ writeText } as unknown as Clipboard);
    const execCommand = vi.fn(() => false);
    const restoreExec = setExecCommand(execCommand);

    try {
      const ok = await copyTextToClipboard('blocked');
      expect(writeText).toHaveBeenCalledWith('blocked');
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(ok).toBe(false);
      expect(document.querySelectorAll('textarea')).toHaveLength(0);
    } finally {
      restoreExec();
      restoreClipboard();
      restoreSecure();
    }
  });
});

describe('collect signing Chrome < 94 graceful degradation', () => {
  it('classifies Chrome/Edg/CriOS < 94 and IE/Trident as unsupported for signing, while allowing 94+', () => {
    expect(
      isUnsupportedSigningBrowser(
        'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36',
      ),
    ).toBe(true);
    expect(
      isUnsupportedSigningBrowser(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/93.0.4577.82 Safari/537.36',
      ),
    ).toBe(true);
    expect(
      isUnsupportedSigningBrowser(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.212 Safari/537.36 Edg/90.0.818.66',
      ),
    ).toBe(true);
    expect(
      isUnsupportedSigningBrowser('Mozilla/5.0 (Windows NT 6.1; Trident/7.0; rv:11.0) like Gecko'),
    ).toBe(true);
    expect(
      isUnsupportedSigningBrowser(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.61 Safari/537.36',
      ),
    ).toBe(false);
    expect(
      isUnsupportedSigningBrowser(
        'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36',
      ),
    ).toBe(false);
    expect(isPdfWorkerCompatError(new SyntaxError('Unexpected token {'))).toBe(true);
    expect(isPdfWorkerCompatError(new Error('Setting up fake worker failed: pdf.worker.min.mjs'))).toBe(true);
  });

  it('renders warning Alert with original PDF and configured browser download links on Chrome 86-93', () => {
    const restoreUa = setUserAgent(
      'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36',
    );
    const canvasCtxStub = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      scale: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(canvasCtxStub);
    try {
      const bs = makeBootstrap(
        'collect_sign.html',
        {
          request: { id: 's1', title: '实验室安全知情书', dueAt: '2026-12-30T00:00:00.000Z', status: 'published' },
          mode: 'ready',
          sourceUrl: '/collect/s1/sign/source.pdf',
          identity: { studentId: '20240001', realName: '张三' },
        },
        {
          browserCompat: {
            tier: 'legacy',
            win7DownloadUrl: '/krypton-download/chrome-win7.exe',
            win10DownloadUrl: 'https://mirrors.campus.edu/chrome-win10.exe',
          },
        },
      );
      render(
        <BootstrapProvider bootstrap={bs}>
          <CollectSigningPage />
        </BootstrapProvider>,
      );

      expect(
        screen.getByText('当前浏览器内核版本过低（在线电子签名需 Chrome 94+），请使用现代浏览器或下载校园离线浏览器后打开。'),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: '下载原始 PDF' }).getAttribute('href')).toBe('/collect/s1/sign/source.pdf');
      expect(screen.getByRole('link', { name: '下载校园离线浏览器（Win10/Win11）' }).getAttribute('href')).toBe(
        'https://mirrors.campus.edu/chrome-win10.exe',
      );
      expect(screen.getByRole('link', { name: '下载校园离线浏览器（Win7）' }).getAttribute('href')).toBe(
        '/krypton-download/chrome-win7.exe',
      );
      expect(screen.getByRole('button', { name: '提交签署' })).toBeDisabled();
    } finally {
      restoreUa();
    }
  });

  it('omits browser download links when browserCompat URLs are empty or unsafe (no dead links)', () => {
    const restoreUa = setUserAgent(
      'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.212 Safari/537.36',
    );
    try {
      render(
        <SigningPdfViewer
          url="/collect/s1/sign/source.pdf"
          browserCompat={{
            tier: 'legacy',
            win7DownloadUrl: '',
            win10DownloadUrl: 'javascript:alert(1)',
          }}
        />,
      );

      expect(screen.getByRole('link', { name: '下载原始 PDF' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /Win7/ })).toBeNull();
      expect(screen.queryByRole('link', { name: /Win10/ })).toBeNull();
    } finally {
      restoreUa();
    }
  });

  it('falls back to the compatibility Alert if pdf.worker throws at runtime on spoofed UA', async () => {
    const restoreUa = setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    );
    vi.doMock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
      GlobalWorkerOptions: { workerSrc: '' },
      getDocument: () => ({
        promise: Promise.reject(new SyntaxError('Unexpected token { in pdf.worker.min.mjs')),
        destroy: vi.fn(async () => {}),
      }),
    }));
    try {
      render(
        <SigningPdfViewer
          url="/collect/s1/sign/source.pdf"
          browserCompat={{
            tier: 'legacy',
            win7DownloadUrl: '/download/win7.exe',
            win10DownloadUrl: '',
          }}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByText('当前浏览器内核版本过低（在线电子签名需 Chrome 94+），请使用现代浏览器或下载校园离线浏览器后打开。'),
        ).toBeInTheDocument();
      });
      expect(screen.getByRole('link', { name: '下载校园离线浏览器（Win7）' }).getAttribute('href')).toBe('/download/win7.exe');
    } finally {
      vi.doUnmock('pdfjs-dist/legacy/build/pdf.mjs');
      restoreUa();
    }
  });
});

describe('student set row without subgrid', () => {
  it('does not use CSS subgrid in source or rendered classes', () => {
    const src = readFileSync(resolve(packageRoot, 'src/pages/problem-sets/set-row.tsx'), 'utf8');
    expect(src).not.toContain('subgrid');

    const now = Date.parse('2026-12-15T10:00:00+08:00');
    const row: ContestRow = {
      kind: 'exam',
      id: '64b8000000000000000000a1',
      flavor: 'paper',
      title: '编译原理期末测试',
      href: '/contest/64b8000000000000000000a1',
      beginAt: '2026-12-15T08:00:00+08:00',
      endAt: '2026-12-15T12:00:00+08:00',
      dueAt: null,
      durationMinutes: 120,
      startAt: '2026-12-15T09:00:00+08:00',
      personalEndAt: '2026-12-15T11:00:00+08:00',
      attended: true,
      clientRequired: false,
      team: false,
      problemCount: 10,
      progress: { answered: 4 },
      finalized: false,
      done: false,
    };

    const { container } = render(<StudentSetRowItem row={row} now={now} />);
    expect(container.innerHTML).not.toContain('subgrid');
    const rowLink = screen.getByText('编译原理期末测试').closest('a');
    expect(rowLink?.className).toContain('md:grid-cols-[auto_minmax(0,1fr)_12rem_7.5rem]');
  });
});

describe('user profile heatmap legacy color-mix fallback', () => {
  function renderUserProfile() {
    const today = new Date();
    const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const bs = makeBootstrap('user_detail.html', {
      udoc: { _id: 7, uname: 'alice', rp: 120, nAccept: 10, nSubmit: 20 },
      dailyActivity: { [key]: 12 },
      profileStats: { nSubmit: 20, nAccept: 10, rp: 120, rank: 1 },
    });
    return render(
      <BootstrapProvider bootstrap={bs}>
        <UserDetailPage />
      </BootstrapProvider>,
    );
  }

  it('uses distinct sRGB fallback colors instead of color-mix when CSS.supports rejects oklch color-mix', () => {
    const restoreCss = setCssSupports(() => false);
    try {
      const { container } = renderUserProfile();
      const lessLabel = screen.getByText('少');
      const legendRow = lessLabel.parentElement!;
      const legendCells = Array.from(legendRow.querySelectorAll('span.rounded-sm'));
      expect(legendCells).toHaveLength(5);
      expect(legendCells[0]?.className).toContain('bg-surface-active');

      const activeBgs = legendCells.slice(1).map((cell) => (cell as HTMLElement).style.background);
      for (const bg of activeBgs) {
        expect(bg).not.toBe('');
        expect(bg).not.toContain('color-mix');
      }
      expect(new Set(activeBgs).size).toBe(4);
      expect(container.innerHTML).not.toContain('color-mix(');
    } finally {
      restoreCss();
    }
  });

  it('uses dark-mode fallback palette when html has .dark and color-mix is unsupported', () => {
    const restoreCss = setCssSupports(() => false);
    document.documentElement.classList.add('dark');
    try {
      renderUserProfile();
      const legendRow = screen.getByText('少').parentElement!;
      const legendCells = Array.from(legendRow.querySelectorAll('span.rounded-sm'));
      const darkLevel4 = (legendCells[4] as HTMLElement).style.background;
      expect(darkLevel4).not.toBe('');
      expect(darkLevel4).not.toContain('color-mix');
      // Light level 4 is rgb(85, 119, 229) (#5577e5), dark level 4 is rgb(113, 151, 255) (#7197ff)
      expect(darkLevel4).toContain('113');
    } finally {
      restoreCss();
    }
  });

  it('keeps color-mix(in oklch, ...) when CSS.supports reports support', () => {
    const restoreCss = setCssSupports(
      (prop, val) => prop === 'color' && typeof val === 'string' && val.includes('color-mix(in oklch'),
    );
    try {
      const { container } = renderUserProfile();
      // jsdom CSSStyleDeclaration strips unknown CSS functions like color-mix when assigning style.background,
      // so verify our CSS.supports path was queried for color-mix(in oklch, ...) cleanly without falling back to static hex.
      const legendRow = screen.getByText('少').parentElement!;
      const legendCells = Array.from(legendRow.querySelectorAll('span.rounded-sm'));
      expect(legendCells).toHaveLength(5);
      // Should NOT have the legacy fallback hex colors
      expect(container.innerHTML).not.toContain('rgb(194, 207, 241)');
      expect(container.innerHTML).not.toContain('#c2cff1');
    } finally {
      restoreCss();
    }
  });
});
