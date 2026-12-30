import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { MessagesPanel, NARROW_QUERY } from '../src/pages/messages';

function bootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-07-30T00:00:00.000Z',
    user: { id: 2, name: 'root', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      userDetail: '/user/__UID__',
    } as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'home_messages.html',
      data: {
        messages: {},
      },
    },
  };
}

const aliceMessage = {
  _id: '66a72f000000000000000001',
  from: 2,
  to: 3,
  content: 'Alice 的线程消息',
};

function sentToAlice(content: string) {
  return Response.json({
    mdoc: { _id: '66a72f000000000000000003', from: 2, to: [3], content },
    udoc: { _id: 3, uname: 'Alice' },
    url: '/home/messages?target=3',
  });
}

const bobUnreadMessage = {
  _id: '66a72f100000000000000002',
  from: 4,
  to: 2,
  flag: 1,
  content: 'Bob 的未读消息',
};

function twoConversations() {
  return {
    3: {
      udoc: { _id: 3, uname: 'Alice' },
      messages: [aliceMessage],
    },
    4: {
      udoc: { _id: 4, uname: 'Bob' },
      messages: [bobUnreadMessage],
    },
  };
}

function panel(messages: unknown, selfUid = 2) {
  const data = bootstrap();
  data.user.id = selfUid;
  data.page.data = { messages };
  return (
    <BootstrapProvider bootstrap={data}>
      <MessagesPanel />
    </BootstrapProvider>
  );
}

function renderPanel(messages: unknown) {
  return render(panel(messages));
}

function resetClientState() {
  window.history.replaceState({}, '', '/home/messages');
  sessionStorage.clear();
  localStorage.clear();
}

function emptyCopy() {
  return screen.queryByText('暂无消息') ?? screen.queryByText('选择一个会话');
}

function stubMatchMedia(narrow: boolean) {
  const matchMedia = vi.fn((query: string) => ({
    matches: query === NARROW_QUERY ? narrow : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }));
  vi.stubGlobal('matchMedia', matchMedia);
  return matchMedia;
}

function postFormData(fetchMock: ReturnType<typeof vi.fn>): FormData[] {
  return fetchMock.mock.calls.flatMap((call) => {
    const init = call[1] as RequestInit | undefined;
    return init?.method === 'POST' && init.body instanceof FormData ? [init.body] : [];
  });
}

beforeEach(() => {
  resetClientState();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) =>
      Response.json(init?.method === 'POST' ? { updated: 1, unreadMsg: 0 } : { messages: {} }),
    ),
  );
});

afterEach(() => {
  resetClientState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('user account messages', () => {
  it('persists only the opened incoming messages and keeps read state after a new browser session', async () => {
    const messages = twoConversations();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({ operation: 'read', messageIds: [bobUnreadMessage._id] });
      messages[4].messages = [{ ...bobUnreadMessage, flag: 0 }];
      return Response.json({ updated: 1, unreadMsg: 0 });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState({}, '', '/home/messages?target=4');
    const view = renderPanel(messages);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    view.unmount();
    sessionStorage.clear();
    renderPanel(messages);
    fireEvent.click(screen.getByRole('button', { name: '未读' }));
    expect(screen.queryByRole('button', { name: /Bob/ })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    () => new Response('{}', { status: 500 }),
    () => Response.json({ url: '/login' }),
  ])('shows read-save failures and does not pretend the message was read', async (response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    window.history.replaceState({}, '', '/home/messages?target=4');
    renderPanel(twoConversations());
    await screen.findByText(/保存消息已读状态失败/);
    fireEvent.click(screen.getByRole('button', { name: '未读' }));
    expect(screen.getByRole('button', { name: /Bob/ })).toBeInTheDocument();
  });

  it('scrolls on first open and follows late content growth until the reader scrolls up', () => {
    let height = 1200;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const resizeCallbacks: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resizeCallbacks.push(callback); }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    window.history.replaceState({}, '', '/home/messages?target=3');
    renderPanel(twoConversations());
    const viewport = screen.getByLabelText('消息内容');
    expect(viewport.scrollTop).toBe(1200);
    height = 1800;
    resizeCallbacks.forEach((callback) => callback());
    expect(viewport.scrollTop).toBe(1800);
    viewport.scrollTop = 100;
    fireEvent.scroll(viewport);
    height = 2400;
    resizeCallbacks.forEach((callback) => callback());
    expect(viewport.scrollTop).toBe(100);
  });

  it('selects the existing conversation from ?target=', () => {
    window.history.replaceState({}, '', '/home/messages?target=3');
    renderPanel(twoConversations());

    expect(screen.getByRole('button', { name: /Alice/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: /Bob/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: /资料/ })).toHaveAttribute('href', '/user/3');
    expect(screen.getAllByText('Alice 的线程消息').length).toBeGreaterThanOrEqual(1);
  });

  it('selects the existing conversation from ?uid=', () => {
    window.history.replaceState({}, '', '/home/messages?uid=4');
    renderPanel(twoConversations());

    expect(screen.getByRole('button', { name: /Bob/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('link', { name: /资料/ })).toHaveAttribute('href', '/user/4');
  });

  it('creates a pending composer for an unknown ?target=', () => {
    window.history.replaceState({}, '', '/home/messages?target=9');
    renderPanel(twoConversations());

    expect(screen.getByPlaceholderText(/输入消息/)).toBeInTheDocument();
    expect(screen.getAllByText('UID 9').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Alice/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Bob/ })).toBeInTheDocument();
  });

  it('posts operation=send when Enter is pressed in the composer', async () => {
    const messages = {
      3: {
        udoc: { _id: 3, uname: 'Alice' },
        messages: [aliceMessage],
      },
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(sentToAlice('回车发送这条')).mockResolvedValueOnce(Response.json({ messages }));
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState({}, '', '/home/messages?target=3');
    renderPanel(messages);

    const composer = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(composer, { target: { value: '回车发送这条' } });
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter', shiftKey: false });

    await waitFor(() => {
      expect(postFormData(fetchMock).length).toBeGreaterThan(0);
    });
    const form = postFormData(fetchMock)[0];
    expect(form.get('operation')).toBe('send');
    expect(form.get('uid')).toBe('3');
    expect(form.get('content')).toBe('回车发送这条');
    await waitFor(() => expect(composer).toHaveValue(''));
  });

  it('separates drafts to the same recipient across accounts in one tab, even during a send', async () => {
    const conversations = (uid: number) => ({
      3: { udoc: { _id: 3, uname: 'Alice' }, messages: [{ ...aliceMessage, from: uid }] },
    });
    window.history.replaceState({}, '', '/home/messages?target=3');
    const reply = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.body instanceof FormData ? reply.promise : Response.json({ messages: conversations(2) }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const view = render(panel(conversations(2), 2));
    const composer = () => screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(composer(), { target: { value: '甲的草稿' } });
    view.rerender(panel(conversations(8), 8));
    expect(composer()).toHaveValue('');
    fireEvent.change(composer(), { target: { value: '乙的草稿' } });
    view.rerender(panel(conversations(2), 2));
    expect(composer()).toHaveValue('甲的草稿');
    fireEvent.keyDown(composer(), { key: 'Enter' });
    view.rerender(panel(conversations(8), 8));
    await act(async () => reply.resolve(sentToAlice('甲的草稿')));
    expect(composer()).toHaveValue('乙的草稿');
    expect(postFormData(fetchMock)).toHaveLength(1);
    view.unmount();
    const returned = render(panel(conversations(2), 2));
    expect(composer()).toHaveValue('');
    returned.unmount();
    render(panel(conversations(8), 8));
    expect(composer()).toHaveValue('乙的草稿');
  });

  it.each([
    { changed: true, switched: false },
    { changed: false, switched: true },
    { changed: true, switched: true },
    { changed: false, switched: false },
  ])('only clears the sent draft after a delayed reply (changed=$changed, switched=$switched)', async ({ changed, switched }) => {
    const messages = twoConversations();
    messages[4].messages[0] = { ...bobUnreadMessage, flag: 0 };
    const reply = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.body instanceof FormData ? reply.promise : Response.json({ messages }),
    );
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState({}, '', '/home/messages?target=3');
    const view = renderPanel(messages);
    const composer = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(composer, { target: { value: '发给 Alice' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(postFormData(fetchMock)).toHaveLength(1);
    if (changed) fireEvent.change(composer, { target: { value: '给 Alice 的下一条' } });
    if (switched) {
      fireEvent.click(screen.getByRole('button', { name: /Bob/ }));
      fireEvent.change(composer, { target: { value: '给 Bob 的草稿' } });
    }
    await act(async () => reply.resolve(sentToAlice('发给 Alice')));
    if (switched) {
      expect(composer).toHaveValue('给 Bob 的草稿');
      fireEvent.click(screen.getByRole('button', { name: /Alice/ }));
      expect(sessionStorage.getItem('krypton:messages:draft:2:4')).toBe('给 Bob 的草稿');
    }
    expect(composer).toHaveValue(changed ? '给 Alice 的下一条' : '');
    view.unmount();
    expect(sessionStorage.getItem('krypton:messages:draft:2:3')).toBe(changed ? '给 Alice 的下一条' : null);
  });

  it('keeps an edited draft even when its text matches the earlier send', async () => {
    const reply = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValueOnce(Response.json({ messages: twoConversations() })));
    window.history.replaceState({}, '', '/home/messages?target=3');
    sessionStorage.setItem('krypton:messages:draft:2:3', '刚才那条');
    renderPanel(twoConversations());
    const composer = screen.getByPlaceholderText(/输入消息/);
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    fireEvent.click(screen.getByTitle('引用'));
    expect(composer).toHaveValue('刚才那条\n> @Alice 写道：\n> Alice 的线程消息\n\n');
    fireEvent.change(composer, { target: { value: '刚才那条' } });
    await act(async () => reply.resolve(sentToAlice('刚才那条')));
    expect(composer).toHaveValue('刚才那条');
    expect(sessionStorage.getItem('krypton:messages:draft:2:3')).toBe('刚才那条');
  });

  it('filters the conversation list by search name', () => {
    window.history.replaceState({}, '', '/home/messages?target=3');
    renderPanel(twoConversations());

    fireEvent.change(screen.getByPlaceholderText(/搜索用户/), { target: { value: 'Alice' } });

    expect(screen.getByRole('button', { name: /Alice/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bob/ })).not.toBeInTheDocument();
  });

  it('filters to unread conversations with incoming FLAG_UNREAD', () => {
    window.history.replaceState({}, '', '/home/messages?target=3');
    renderPanel(twoConversations());

    fireEvent.click(screen.getByRole('button', { name: '未读' }));

    expect(screen.getByRole('button', { name: /Bob/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Alice/ })).not.toBeInTheDocument();
  });

  it('keeps a long last-message preview inside a truncating list row', () => {
    const long = '新的绑定申请 申请人：world2018（UID 1047）还附带很长一段说明文字不要撑破会话列表';
    renderPanel({
      8: {
        udoc: { _id: 8, uname: 'System' },
        messages: [{ _id: '66a72f200000000000000003', from: 1, to: 2, content: long }],
      },
    });
    const list = screen.getByRole('list', { name: '会话' });
    expect(list.className).toMatch(/\bmin-w-0\b/);
    expect(list.parentElement?.parentElement?.getAttribute('data-radix-scroll-area-viewport')).toBe('');
  });

  it('does not throw when messages is null or an empty array', () => {
    let view: ReturnType<typeof renderPanel> | undefined;
    expect(() => {
      view = renderPanel(null);
    }).not.toThrow();
    expect(emptyCopy()).toBeInTheDocument();
    view?.unmount();

    expect(() => renderPanel([])).not.toThrow();
    expect(emptyCopy()).toBeInTheDocument();
  });

  it('keeps JS matchMedia on the same OR query as the CSS dual-pane complement', () => {
    expect(NARROW_QUERY).toBe('(max-width: 767px), (max-height: 540px)');
    const styles = readFileSync(resolve(import.meta.dirname, '../src/styles.css'), 'utf8');
    const panelSource = readFileSync(resolve(import.meta.dirname, '../src/pages/messages/panel.tsx'), 'utf8');
    const viewport = readFileSync(resolve(import.meta.dirname, '../src/pages/messages/viewport.ts'), 'utf8');
    expect(viewport).toContain(NARROW_QUERY);
    expect(styles).toContain('@custom-variant dual');
    expect(styles).toContain('@media (min-width: 768px) and (min-height: 541px)');
    expect(styles).toContain('@custom-variant narrow');
    expect(styles).toContain('@media (max-width: 767px), (max-height: 540px)');
    expect(panelSource).toContain('matchMedia(NARROW_QUERY)');
    expect(panelSource).not.toContain('dualPaneTw');
  });

  it('subscribes to the shared narrow query', () => {
    const matchMedia = stubMatchMedia(false);
    renderPanel(twoConversations());
    expect(matchMedia).toHaveBeenCalledWith(NARROW_QUERY);
  });

  it('keeps dual pane without a back control when the viewport is wide and tall', () => {
    stubMatchMedia(false);
    renderPanel(twoConversations());

    expect(screen.getByRole('button', { name: /Alice/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Bob/ })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: '会话' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/输入消息/)).toHaveAttribute('rows', '3');
  });

  it('starts on the conversation list when the viewport is narrow and no target is set', () => {
    stubMatchMedia(true);
    renderPanel(twoConversations());

    expect(screen.getByRole('button', { name: /Alice/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('button', { name: /Bob/ })).not.toHaveAttribute('aria-current');
    expect(screen.queryByPlaceholderText(/输入消息/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument();
  });

  it('opens a conversation as a second level with back on a narrow viewport', () => {
    stubMatchMedia(true);
    renderPanel(twoConversations());

    fireEvent.click(screen.getByRole('button', { name: /Alice/ }));

    expect(screen.getByRole('button', { name: /Alice/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: '返回' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/输入消息/)).toHaveAttribute('rows', '1');
    expect(screen.getByRole('link', { name: /资料/ })).toHaveAttribute('href', '/user/3');

    fireEvent.click(screen.getByRole('button', { name: '返回' }));

    expect(screen.queryByPlaceholderText(/输入消息/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Alice/ })).not.toHaveAttribute('aria-current');
  });

  it('returns to the list on Escape when the viewport is narrow', () => {
    stubMatchMedia(true);
    window.history.replaceState({}, '', '/home/messages?target=3');
    renderPanel(twoConversations());

    expect(screen.getByRole('button', { name: '返回' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/输入消息/)).not.toBeInTheDocument();
  });

  it('prefixes /home/messages requests and profile links with /d/:domainId on path domains (#25:T08-A6)', async () => {
    const fetchUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      fetchUrls.push(String(url));
      if (init?.method === 'POST' && typeof init.body === 'string') {
        return Response.json({ updated: 1, unreadMsg: 0 });
      }
      if (init?.method === 'POST' && init.body instanceof FormData) {
        const op = init.body.get('operation');
        if (op === 'send') {
          return Response.json({ mdoc: { _id: '66a72f000000000000000009', from: 2, to: [4], content: 'hello' } });
        }
        return Response.json({ messageId: String(init.body.get('messageId') || '') });
      }
      return Response.json({ messages: twoConversations() });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState({}, '', '/d/schoolA/home/messages?target=4');

    renderPanel(twoConversations());
    await waitFor(() => expect(fetchUrls).toContain('/d/schoolA/home/messages'));
    expect(screen.getByRole('link', { name: /资料/ })).toHaveAttribute('href', '/d/schoolA/user/4');

    const input = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(fetchUrls.filter((u) => u === '/d/schoolA/home/messages').length).toBeGreaterThanOrEqual(3));
    expect(fetchUrls.every((u) => u.startsWith('/d/schoolA/'))).toBe(true);
  });
});
