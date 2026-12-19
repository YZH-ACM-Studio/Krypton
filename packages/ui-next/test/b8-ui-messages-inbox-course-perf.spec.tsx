// @vitest-environment jsdom
import { StrictMode, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCompanionProblemCache,
  SendProblemToCph,
} from '../src/components/competitive-companion-bridge';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { ChapterPanel } from '../src/pages/course/workbench/chapter-panel';
import type { ChapterDraft } from '../src/pages/course/types';
import { DiscussionDetailPage } from '../src/pages/discussions';
import { MessagesPanel } from '../src/pages/messages';
import { MessageBody } from '../src/pages/messages/content';
import {
  lastMessage,
  lastMessageTime,
  parseConversations,
  parseSystemMessage,
  sortConversations,
} from '../src/pages/messages/parse';
import { MyVerifyInboxPage } from '../src/pages/permits/inbox';

function makeBootstrap(templateName: string, data: unknown, overrides: Partial<KryptonBootstrap> = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-19T00:00:00.000Z',
    user: {
      id: 2,
      name: 'tester',
      mail: 'tester@example.test',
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
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/problem-sets',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/domains',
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
      discussionNode: '/discuss/__TYPE__/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: { templateName, data },
    ...overrides,
  };
}

function objectIdAt(epochSeconds: number, seq = 0): string {
  const ts = epochSeconds.toString(16).padStart(8, '0');
  const tail = seq.toString(16).padStart(16, '0');
  return `${ts}${tail}`;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, window.location.origin);
  if (input instanceof URL) return input;
  return new URL(input.url, window.location.origin);
}

beforeEach(() => {
  clearCompanionProblemCache();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  clearCompanionProblemCache();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('perf-054 messages workbench performance and invariants', () => {
  it('fast-exits parseSystemMessage on plain text and parses system JSON only once in MessageBody', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    for (let i = 0; i < 100; i += 1) {
      expect(parseSystemMessage(`普通私信内容 ${i}`)).toBeNull();
      expect(parseSystemMessage('> @Alice 写道：\n> 引用文本')).toBeNull();
    }
    const plainView = render(
      <MessageBody message={{ _id: objectIdAt(1_700_000_000, 1), content: '普通 **Markdown** 消息' }} fromMe={false} />,
    );
    expect(parseSpy).toHaveBeenCalledTimes(0);
    plainView.unmount();

    const sysPayload = JSON.stringify({
      message: '{0} 邀请你查看 {1:link}',
      params: ['Alice', 'https://oj.test/p/P1001'],
    });
    parseSpy.mockClear();
    render(
      <MessageBody message={{ _id: objectIdAt(1_700_000_010, 2), content: sysPayload }} fromMe={false} />,
    );
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://oj.test/p/P1001' })).toHaveAttribute('href', 'https://oj.test/p/P1001');
  });

  it('reads lastMessage in O(1) without clone+sort and uses single-pass Schwartzian sortConversations', () => {
    const raw: Record<string, unknown> = {};
    for (let c = 1; c <= 20; c += 1) {
      const count = c === 1 ? 400 : 10;
      raw[String(c)] = {
        udoc: { _id: c, uname: `User${c}` },
        messages: Array.from({ length: count }, (_, idx) => ({
          _id: objectIdAt(1_700_000_000 + c * 1000 + (count - idx), idx),
          from: c,
          to: 2,
          content: `msg-${c}-${idx}`,
        })),
      };
    }
    const parsed = parseConversations(raw);
    const sortSpy = vi.spyOn(Array.prototype, 'sort');

    const heavy = parsed.find((item) => item.uid === 1);
    expect(heavy).toBeDefined();
    const newest = lastMessage(heavy!.messages);
    expect(newest?._id).toBe(objectIdAt(1_700_001_400, 0));
    expect(lastMessageTime(heavy!.messages)).toBe(1_700_001_400 * 1000);
    expect(sortSpy).toHaveBeenCalledTimes(0);

    // Unsorted direct input still finds the newest message without sorting.
    const older = { _id: objectIdAt(100, 1) };
    const later = { _id: objectIdAt(300, 2) };
    expect(lastMessage([later, older])).toBe(later);
    expect(lastMessageTime([later, older])).toBe(300_000);
    expect(sortSpy).toHaveBeenCalledTimes(0);

    const sorted = sortConversations(parsed, [1]);
    expect(sorted[0]?.uid).toBe(1);
    // Only the outer Schwartzian array is sorted — zero nested sorts inside comparator.
    expect(sortSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates draft typing from list/thread re-renders, caches Intl formatters, and confirms only displayed unread messages', async () => {
    const readPosts: string[][] = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && typeof init.body === 'string') {
        const body = JSON.parse(init.body) as { operation?: string; messageIds?: string[] };
        if (body.operation === 'read' && Array.isArray(body.messageIds)) {
          readPosts.push(body.messageIds);
          return jsonResponse({ updated: body.messageIds.length, unreadMsg: 0 });
        }
      }
      return jsonResponse({ messages: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState({}, '', '/home/messages?target=3');

    const total = 120;
    const baseTime = 1_700_000_000;
    const messagesForAlice = Array.from({ length: total }, (_, index) => ({
      _id: objectIdAt(baseTime + index * 120, index),
      from: 3,
      to: 2,
      // Mark two unread messages: one in the older hidden half (#10) and one in the latest displayed slice (#110).
      flag: index === 10 || index === 110 ? 1 : 0,
      content: `历史消息 #${index + 1}`,
    }));

    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    let intlConstructCount = 0;
    const TrackedDateTimeFormat = function DateTimeFormatProxy(
      this: unknown,
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) {
      intlConstructCount += 1;
      return new OriginalDateTimeFormat(locales, options);
    } as unknown as typeof Intl.DateTimeFormat;
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(TrackedDateTimeFormat);

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('home_messages.html', {
          messages: {
            3: { udoc: { _id: 3, uname: 'Alice' }, messages: messagesForAlice },
            4: {
              udoc: { _id: 4, uname: 'Bob' },
              messages: [{ _id: objectIdAt(baseTime + 50, 999), from: 4, to: 2, content: 'Hi Bob' }],
            },
          },
        })}
      >
        <MessagesPanel />
      </BootstrapProvider>,
    );

    // Only the latest 60 messages are mounted initially; message #1 is hidden behind upward pagination.
    expect(screen.getAllByText('历史消息 #120').length).toBeGreaterThan(0);
    expect(screen.queryByText('历史消息 #1')).toBeNull();
    expect(screen.getByRole('button', { name: /加载更早消息（剩余 60 条）/ })).toBeInTheDocument();

    // Only displayed unread message (#110) is confirmed via POST initially; hidden unread (#10) is NOT prematurely marked read.
    await waitFor(() => expect(readPosts).toHaveLength(1));
    expect(readPosts[0]).toEqual([messagesForAlice[110]._id]);

    // Module-level Intl.DateTimeFormat cache constructs at most 2 formatters for 60 rendered messages.
    expect(intlConstructCount).toBeLessThanOrEqual(2);

    // Typing keystrokes in the composer must NOT trigger conversation sorting or Intl construction.
    const sortSpy = vi.spyOn(Array.prototype, 'sort');
    const jsonParseSpy = vi.spyOn(JSON, 'parse');
    const beforeIntl = intlConstructCount;
    const composer = screen.getByPlaceholderText(/输入消息/);
    for (const draft of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
      fireEvent.change(composer, { target: { value: draft } });
    }
    expect(sortSpy).toHaveBeenCalledTimes(0);
    expect(jsonParseSpy).toHaveBeenCalledTimes(0);
    expect(intlConstructCount).toBe(beforeIntl);
    expect(sessionStorage.getItem('krypton:messages:draft:2:3')).toBe('abcde');

    // Loading earlier messages mounts the older slice and confirms the newly displayed unread message (#10).
    fireEvent.click(screen.getByRole('button', { name: /加载更早消息（剩余 60 条）/ }));
    expect(screen.getByText('历史消息 #1')).toBeInTheDocument();
    await waitFor(() => expect(readPosts).toHaveLength(2));
    expect(readPosts[1]).toEqual([messagesForAlice[10]._id]);
  });
});

describe('perf-014 + perf-056 SendProblemToCph on-demand loading and inbox completed details deferral', () => {
  function inboxDataWithManyContributions() {
    const completed = Array.from({ length: 12 }, (_, idx) => ({
      _id: `done-${idx}`,
      pid: 6000 + idx,
      uid: 2,
      scope: 'data' as const,
      active: true,
      status: 'completed' as const,
      assignedBy: 5,
      assignedAt: '2026-12-01T00:00:00.000Z',
      firstCompletedAt: '2026-12-02T00:00:00.000Z',
    }));
    const pdict: Record<string, { docId: number; pid: string; title: string }> = {
      5012: { docId: 5012, pid: 'P5012', title: '区间最小覆盖' },
    };
    for (let idx = 0; idx < 12; idx += 1) {
      const docId = 6000 + idx;
      pdict[String(docId)] = { docId, pid: `P${docId}`, title: `已完成题 ${idx}` };
    }
    return {
      permits: [],
      contributions: [
        {
          _id: 'pending-data',
          pid: 5012,
          uid: 2,
          scope: 'data' as const,
          active: true,
          status: 'pending' as const,
          assignedBy: 5,
          assignedAt: '2026-12-18T00:00:00.000Z',
        },
        {
          _id: 'pending-tag',
          pid: 5012,
          uid: 2,
          scope: 'tag' as const,
          active: true,
          status: 'pending' as const,
          assignedBy: 5,
          assignedAt: '2026-12-18T00:00:00.000Z',
        },
        ...completed,
      ],
      pdict,
      udict: { 5: { _id: 5, uname: '王老师' } },
      tdict: {},
    };
  }

  it('performs zero problem fetches on inbox mount, defers completed list until details opens, and caches on-demand CPH fetch by href', async () => {
    const user = userEvent.setup();
    let problemFetches = 0;
    const seenSignals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
        if (url.port && url.port !== window.location.port) {
          return new Response(null, { status: 200 });
        }
      }
      if (url.pathname === '/p/P5012') {
        problemFetches += 1;
        if (init?.signal) seenSignals.push(init.signal);
        return jsonResponse({
          pdoc: {
            docId: 5012,
            pid: 'P5012',
            title: '区间最小覆盖',
            problemKind: 'programming',
            content: '```input1\n1 2\n```\n```output1\n3\n```',
            config: { type: 'default', time: 1000, memory: 256 },
          },
        });
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(
      <BootstrapProvider bootstrap={makeBootstrap('my_verify_inbox.html', inboxDataWithManyContributions())}>
        <MyVerifyInboxPage />
      </BootstrapProvider>,
    );

    // Zero network requests on mount and zero hidden HydroCompanionMarkup nodes in compact list rows.
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(container.querySelectorAll('[data-krypton-companion="hydro"]')).toHaveLength(0);

    // Completed contributions inside closed <details> are NOT mounted yet.
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.querySelector('ul')).toBeNull();
    expect(screen.queryByText('已完成题 0')).toBeNull();

    // Expanding <details> mounts completed rows while still firing 0 fetches.
    const summary = details?.querySelector('summary');
    expect(summary).not.toBeNull();
    await user.click(summary as HTMLElement);
    expect(screen.getByText('已完成题 0')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Clicking the first P5012 CPH button fetches /p/P5012 once (with AbortSignal) and sends to CPH.
    const p5012Rows = screen
      .getAllByRole('link', { name: '区间最小覆盖' })
      .map((link) => link.closest('li'))
      .filter((row): row is HTMLLIElement => row !== null);
    expect(p5012Rows).toHaveLength(2);
    const firstP5012Button = within(p5012Rows[0]).getByRole('button', { name: '发送到 CPH' });
    const secondP5012Button = within(p5012Rows[1]).getByRole('button', { name: '发送到 CPH' });

    await user.click(firstP5012Button);
    await waitFor(() => expect(within(p5012Rows[0]).getByRole('button', { name: '已发送到 CPH' })).toBeInTheDocument());
    expect(problemFetches).toBe(1);
    expect(seenSignals).toHaveLength(1);

    // Clicking the second P5012 button hits the short-lived cache (0 extra /p/P5012 fetches).
    await user.click(secondP5012Button);
    await waitFor(() => expect(within(p5012Rows[1]).getByRole('button', { name: '已发送到 CPH' })).toBeInTheDocument());
    expect(problemFetches).toBe(1);
  });

  it('dedupes concurrent in-flight fetches by href and aborts upstream signal when all callers unmount', async () => {
    const pending = deferred<Response>();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return pending.promise;
    });
    vi.stubGlobal('fetch', fetchMock);

    let setVisible!: (next: { a: boolean; b: boolean }) => void;
    function DualMountHarness() {
      const [visible, updateVisible] = useState({ a: true, b: true });
      setVisible = updateVisible;
      return (
        <>
          {visible.a ? <SendProblemToCph href="/p/P9999" compact /> : null}
          {visible.b ? <SendProblemToCph href="/p/P9999" compact /> : null}
        </>
      );
    }

    const bs = makeBootstrap('my_verify_inbox.html', {});
    render(
      <BootstrapProvider bootstrap={bs}>
        <DualMountHarness />
      </BootstrapProvider>,
    );

    expect(fetchMock).toHaveBeenCalledTimes(0);
    const buttons = screen.getAllByRole('button', { name: '发送到 CPH' });
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    // Unmounting only one caller keeps the shared in-flight request alive.
    await act(async () => {
      setVisible({ a: false, b: true });
    });
    expect(signals[0].aborted).toBe(false);

    // Unmounting the last active caller aborts the underlying fetch.
    await act(async () => {
      setVisible({ a: false, b: false });
    });
    expect(signals[0].aborted).toBe(true);
  });

  it('evicts aborted in-flight entries synchronously so immediate remount/click and StrictMode remount never hang', async () => {
    const problemPayload = {
      pdoc: {
        docId: 7777,
        pid: 'P7777',
        title: '重挂不卡死',
        problemKind: 'programming',
        content: '```input1\n1\n```\n```output1\n1\n```',
        config: { type: 'default', time: 1000, memory: 256 },
      },
    };
    const seenSignals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.port && url.port !== window.location.port) {
        return new Response(null, { status: 200 });
      }
      const signal = init?.signal;
      if (signal) seenSignals.push(signal);
      if (seenSignals.length === 1) {
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      }
      return jsonResponse(problemPayload);
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1) Compact on-demand mode: synchronous unmount + immediate remount & click on same href before .finally() runs.
    let setInstanceKey!: (key: number) => void;
    function RemountHarness() {
      const [instanceKey, updateKey] = useState(1);
      setInstanceKey = updateKey;
      return <SendProblemToCph key={instanceKey} href="/p/P7777" compact />;
    }

    const bs = makeBootstrap('my_verify_inbox.html', {});
    const compactView = render(
      <BootstrapProvider bootstrap={bs}>
        <RemountHarness />
      </BootstrapProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '发送到 CPH' }));
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0].aborted).toBe(false);

    // Synchronously swap instance (unmount aborts #1, mount renders #2) and click before async .finally() settles.
    act(() => {
      setInstanceKey(2);
    });
    expect(seenSignals[0].aborted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '发送到 CPH' }));

    await waitFor(() => expect(screen.getByRole('button', { name: '已发送到 CPH' })).toBeInTheDocument());
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[1].aborted).toBe(false);
    compactView.unmount();

    // 2) Non-compact eager mode under React.StrictMode (mount -> synchronous abort cleanup -> immediate remount).
    clearCompanionProblemCache();
    seenSignals.length = 0;
    const strictView = render(
      <StrictMode>
        <BootstrapProvider bootstrap={bs}>
          <SendProblemToCph href="/p/P8888" />
        </BootstrapProvider>
      </StrictMode>,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: '发送到 CPH' })).not.toBeDisabled());
    expect(seenSignals.length).toBeGreaterThanOrEqual(2);
    expect(seenSignals[0].aborted).toBe(true);
    expect(seenSignals[seenSignals.length - 1].aborted).toBe(false);
    expect(strictView.container.querySelectorAll('[data-krypton-companion="hydro"]')).toHaveLength(1);
    strictView.unmount();
  });

  it('keeps local pdoc mode synchronous with HydroCompanionMarkup and zero fetch', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const bs = makeBootstrap('problem_edit.html', {
      pdoc: {
        docId: 5012,
        pid: 'P5012',
        title: '本地题面',
        problemKind: 'programming',
        content: '```input1\n10\n```\n```output1\n20\n```',
        config: { type: 'default', time: 1500, memory: 128 },
      },
    });

    const { container } = render(
      <BootstrapProvider bootstrap={bs}>
        <SendProblemToCph href="/p/P5012" compact />
      </BootstrapProvider>,
    );

    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(container.querySelectorAll('[data-krypton-companion="hydro"]')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '发送到 CPH' })).not.toBeDisabled();
  });
});

describe('perf-046 discussions lazy edit MarkdownEditor mounting', () => {
  it('mounts zero edit MarkdownEditors on initial load for 20 editable replies + tailReplies, and mounts only the opened editor', async () => {
    const user = userEvent.setup();
    const replyPerms: Record<string, { canEdit: boolean; tail: Record<string, { canEdit: boolean }> }> = {};
    const drdocs = Array.from({ length: 20 }, (_, idx) => {
      const rid = `rid-${idx + 1}`;
      const tid = `tid-${idx + 1}`;
      replyPerms[rid] = { canEdit: true, tail: { [tid]: { canEdit: true } } };
      return {
        _id: rid,
        owner: 3,
        content: `回复正文 ${idx + 1}`,
        reply: [{ _id: tid, owner: 4, content: `楼中楼正文 ${idx + 1}` }],
      };
    });

    const bs = makeBootstrap('discussion_detail.html', {
      ddoc: { _id: 'did-perf', docId: 'did-perf', title: '性能讨论帖', content: '楼主正文', owner: 2 },
      drdocs,
      drcount: drdocs.length,
      page: 1,
      pcount: 1,
      permissions: { canReply: true, canEditDiscussion: true, replies: replyPerms },
    });
    bs.udict = {
      2: { _id: 2, uname: 'Admin' },
      3: { _id: 3, uname: 'Alice' },
      4: { _id: 4, uname: 'Bob' },
    };

    const { container } = render(
      <BootstrapProvider bootstrap={bs}>
        <DiscussionDetailPage />
      </BootstrapProvider>,
    );

    // Only the bottom ReplyForm MarkdownEditor is mounted initially (0 hidden edit forms / editors).
    expect(container.querySelectorAll('textarea.krypton-markdown-editor')).toHaveLength(1);
    expect(container.querySelector('input[name="operation"][value="edit_reply"]')).toBeNull();
    expect(container.querySelector('input[name="operation"][value="edit_tail_reply"]')).toBeNull();

    // Open the 1st reply's edit <details> via its <summary>.
    const summaries = [...container.querySelectorAll('summary')];
    expect(summaries).toHaveLength(40);
    await user.click(summaries[0]);
    expect(container.querySelectorAll('textarea.krypton-markdown-editor')).toHaveLength(2);
    expect(container.querySelectorAll('input[name="operation"][value="edit_reply"]')).toHaveLength(1);
    expect(container.querySelectorAll('input[name="operation"][value="edit_tail_reply"]')).toHaveLength(0);

    // Open its tail reply's edit <details>.
    await user.click(summaries[1]);
    expect(container.querySelectorAll('textarea.krypton-markdown-editor')).toHaveLength(3);
    expect(container.querySelectorAll('input[name="operation"][value="edit_tail_reply"]')).toHaveLength(1);

    // Closing the reply edit <details> unmounts its editor again.
    await user.click(summaries[0]);
    expect(container.querySelectorAll('textarea.krypton-markdown-editor')).toHaveLength(2);
    expect(container.querySelectorAll('input[name="operation"][value="edit_reply"]')).toHaveLength(0);
  });
});

describe('perf-045 ChapterPanel incremental Ref caching, split effects, and AbortController cleanup', () => {
  const COURSE_ID = '64b8000000000000000000c1';
  const SET_1 = '64b8000000000000000000b1';
  const SET_2 = '64b8000000000000000000b2';
  const HW_1 = '64b8000000000000000000a1';
  const ACM_1 = '64b8000000000000000000a3';

  function makeChapter(id: number, overrides: Partial<ChapterDraft> = {}): ChapterDraft {
    return {
      _id: id,
      title: `第 ${id} 章`,
      content: '',
      pids: ['P1001', 'P1002'],
      videos: [],
      sections: [],
      tids: `${HW_1},${ACM_1}`,
      problemSetId: SET_1,
      stageIds: '1',
      ...overrides,
    };
  }

  it('avoids duplicate fetches on reorder/switch-back, fetches only missing IDs, and keeps setId/tidKey effects decoupled', async () => {
    const counts = { problem: 0, training: 0, homework: 0, contest: 0 };
    const queriedProblems: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      if (url.pathname === '/p') {
        counts.problem += 1;
        const q = url.searchParams.get('q') ?? '';
        queriedProblems.push(q);
        return jsonResponse({
          pdocs: [{ docId: Number(q.replace(/\D/g, '')) || 1, pid: q, title: `标题-${q}` }],
        });
      }
      if (url.pathname.startsWith('/training/')) {
        counts.training += 1;
        const id = url.pathname.slice('/training/'.length);
        return jsonResponse({ tdoc: { _id: id, title: `题集-${id}`, dag: [{ _id: 1, title: 'S1' }] } });
      }
      if (url.pathname.startsWith('/homework/')) {
        counts.homework += 1;
        const id = url.pathname.slice('/homework/'.length);
        if (id === HW_1) return jsonResponse({ tdoc: { _id: id, title: '作业甲', rule: 'homework' } });
        return jsonResponse({ error: 'not found' }, 404);
      }
      if (url.pathname.startsWith('/contest/')) {
        counts.contest += 1;
        const id = url.pathname.slice('/contest/'.length);
        if (id === ACM_1) return jsonResponse({ tdoc: { _id: id, title: '比赛乙', rule: 'acm' } });
        return jsonResponse({ error: 'not found' }, 404);
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);

    let setChaptersExternal!: (fn: (prev: ChapterDraft[]) => ChapterDraft[]) => void;
    let setActiveIdExternal!: (id: number) => void;

    function Harness() {
      const [chapters, setChapters] = useState<ChapterDraft[]>([
        makeChapter(1),
        makeChapter(2, { pids: ['P2001'], problemSetId: '', tids: '', stageIds: '' }),
      ]);
      const [activeId, setActiveId] = useState(1);
      setChaptersExternal = setChapters;
      setActiveIdExternal = setActiveId;
      const active = chapters.find((ch) => ch._id === activeId) ?? chapters[0];
      return (
        <ChapterPanel
          courseId={COURSE_ID}
          saved
          dirty={false}
          chapter={active}
          section={null}
          onChange={(next) => setChapters((prev) => prev.map((ch) => (ch._id === next._id ? next : ch)))}
          addContent={<button type="button">添加内容</button>}
        />
      );
    }

    render(<Harness />);
    await screen.findByText('标题-P1001');
    await screen.findByText('标题-P1002');
    await waitFor(() => {
      expect(screen.getByText(/题集-/)).toBeInTheDocument();
      expect(screen.getByText(/作业 · 作业甲/)).toBeInTheDocument();
      expect(screen.getByText(/比赛 · 比赛乙/)).toBeInTheDocument();
    });

    expect(counts).toEqual({ problem: 2, training: 1, homework: 2, contest: 1 });

    // 1) Reorder problems: 0 extra fetches.
    await act(async () => {
      setChaptersExternal((prev) => prev.map((ch) => (ch._id === 1 ? { ...ch, pids: ['P1002', 'P1001'] } : ch)));
    });
    expect(counts).toEqual({ problem: 2, training: 1, homework: 2, contest: 1 });

    // 2) Add 1 new problem: only the 1 missing problem is fetched.
    await act(async () => {
      setChaptersExternal((prev) => prev.map((ch) => (ch._id === 1 ? { ...ch, pids: ['P1002', 'P1001', 'P1003'] } : ch)));
    });
    await screen.findByText('标题-P1003');
    expect(counts).toEqual({ problem: 3, training: 1, homework: 2, contest: 1 });
    expect(queriedProblems).toEqual(['P1001', 'P1002', 'P1003']);

    // 3) Reorder activities: 0 extra fetches for training, homework, or contest.
    await act(async () => {
      setChaptersExternal((prev) => prev.map((ch) => (ch._id === 1 ? { ...ch, tids: `${ACM_1},${HW_1}` } : ch)));
    });
    expect(counts).toEqual({ problem: 3, training: 1, homework: 2, contest: 1 });

    // 4) Change problemSetId without touching tids: only /training is fetched (0 activity fetches).
    await act(async () => {
      setChaptersExternal((prev) => prev.map((ch) => (ch._id === 1 ? { ...ch, problemSetId: SET_2 } : ch)));
    });
    await waitFor(() => expect(screen.getByText(new RegExp(`题集-${SET_2}`))).toBeInTheDocument());
    expect(counts).toEqual({ problem: 3, training: 2, homework: 2, contest: 1 });

    // 5) Switch to Chapter 2 (loads only P2001) and switch back to Chapter 1 (0 fetches!).
    await act(async () => {
      setActiveIdExternal(2);
    });
    await screen.findByText('标题-P2001');
    expect(counts).toEqual({ problem: 4, training: 2, homework: 2, contest: 1 });

    await act(async () => {
      setActiveIdExternal(1);
    });
    await screen.findByText('标题-P1003');
    expect(counts).toEqual({ problem: 4, training: 2, homework: 2, contest: 1 });
  });

  it('aborts in-flight problem, training, and activity requests on rapid chapter switch', async () => {
    const ch1Signals: AbortSignal[] = [];
    const pending = deferred<Response>();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.pathname === '/p' && url.searchParams.get('q') === 'P3001') {
        if (init?.signal) ch1Signals.push(init.signal);
        return pending.promise;
      }
      if (url.pathname === `/training/${SET_1}`) {
        if (init?.signal) ch1Signals.push(init.signal);
        return pending.promise;
      }
      if (url.pathname === `/homework/${HW_1}`) {
        if (init?.signal) ch1Signals.push(init.signal);
        return pending.promise;
      }
      return jsonResponse({ pdocs: [{ docId: 4001, pid: 'P4001', title: '第二章题' }] });
    });
    vi.stubGlobal('fetch', fetchMock);

    let switchChapter!: (id: number) => void;
    function RapidSwitchHarness() {
      const [activeId, setActiveId] = useState(1);
      switchChapter = setActiveId;
      const chapter =
        activeId === 1
          ? makeChapter(1, { pids: ['P3001'], problemSetId: SET_1, tids: HW_1 })
          : makeChapter(2, { pids: ['P4001'], problemSetId: '', tids: '' });
      return (
        <ChapterPanel
          courseId={COURSE_ID}
          saved
          dirty={false}
          chapter={chapter}
          section={null}
          onChange={() => {}}
          addContent={<button type="button">添加内容</button>}
        />
      );
    }

    render(<RapidSwitchHarness />);
    await waitFor(() => expect(ch1Signals).toHaveLength(3));
    expect(ch1Signals.every((signal) => !signal.aborted)).toBe(true);

    // Immediately switch to Chapter 2 while Chapter 1 requests are still in flight.
    await act(async () => {
      switchChapter(2);
    });
    await screen.findByText('第二章题');
    expect(ch1Signals.every((signal) => signal.aborted)).toBe(true);
  });
});
