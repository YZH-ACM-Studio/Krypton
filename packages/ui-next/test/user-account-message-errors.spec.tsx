import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { MessagesPanel } from '../src/pages/user-account';

const failureBody = JSON.stringify({
  error: {
    name: 'PermissionError',
    errorCode: 'PermissionError',
    code: 403,
    status: 403,
    params: [],
    message: '无权执行消息操作。',
  },
});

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
        messages: {
          3: {
            udoc: { _id: 3, uname: 'Alice' },
            messages: [
              {
                _id: '66a72f000000000000000001',
                from: 2,
                to: 3,
                content: '保留这条消息',
              },
            ],
          },
        },
      },
    },
  };
}

function renderPanel(messages = (bootstrap().page.data as { messages: unknown }).messages) {
  const data = bootstrap();
  data.page.data = { messages };
  return render(
    <BootstrapProvider bootstrap={data}>
      <MessagesPanel />
    </BootstrapProvider>,
  );
}

function resetClientState() {
  window.history.replaceState({}, '', '/home/messages');
  sessionStorage.clear();
  localStorage.clear();
}

function deleteMessage() {
  const deleteTrigger = screen.getByTitle('删除');
  const bubbleGroup = deleteTrigger.closest('div');
  if (bubbleGroup) fireEvent.mouseEnter(bubbleGroup);
  fireEvent.click(deleteTrigger);
  const buttons = screen.getAllByRole('button', { name: '删除' });
  fireEvent.click(buttons[buttons.length - 1]);
}

beforeEach(() => {
  resetClientState();
});

afterEach(() => {
  resetClientState();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('user account message failures', () => {
  it.each([
    ['登录跳转', () => Response.json({ url: '/login?redirect=/home/messages' })],
    ['登录 HTML', () => new Response('<html>登录</html>', { headers: { 'Content-Type': 'text/html' } })],
    ['无回执', () => Response.json({})],
    ['错误收件人', () => Response.json({ mdoc: { _id: 'mid', from: 2, to: [4] } })],
    ['错误发件人', () => Response.json({ mdoc: { _id: 'mid', from: 8, to: [3] } })],
  ])('收到 HTTP 200 但未确认发送时保留草稿和原有会话（%s）', async (_, response) => {
    const fetchMock = vi.fn().mockResolvedValue(response());
    vi.stubGlobal('fetch', fetchMock);
    renderPanel();
    const composer = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(composer, { target: { value: '未确认发送的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/登录状态|未确认/);
    expect(composer).toHaveValue('未确认发送的草稿');
    expect(sessionStorage.getItem('krypton:messages:draft:2:3')).toBe('未确认发送的草稿');
    expect(screen.getAllByText('保留这条消息').length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([{ url: '/login' }, {}, { messages: null }])('轮询收到 %j 时提示错误并保留当前会话', async (payload) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(payload)));
    renderPanel();
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(screen.getByRole('alert')).toHaveTextContent('刷新消息失败');
    expect(screen.getAllByText('保留这条消息').length).toBeGreaterThan(0);
  });

  it('shows the authoritative send error and keeps the draft', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(failureBody, { status: 403 })));
    renderPanel();

    const composer = screen.getByPlaceholderText(/输入消息/);
    fireEvent.change(composer, { target: { value: '不要丢失的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('无权执行消息操作。');
    expect(composer).toHaveValue('不要丢失的草稿');
  });

  it('shows the authoritative delete error and keeps the message locally', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(failureBody, { status: 403 })));
    renderPanel();

    deleteMessage();

    expect(await screen.findByRole('alert')).toHaveTextContent('无权执行消息操作。');
    expect(screen.getAllByText('保留这条消息').length).toBeGreaterThanOrEqual(1);
  });

  it('收到登录跳转或其他消息的删除回执时保留原消息，确认本条删除后再更新', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ url: '/login' }))
      .mockResolvedValueOnce(Response.json({ messageId: 'another' }))
      .mockResolvedValueOnce(Response.json({ messageId: '66a72f000000000000000001', url: '/home/messages' })));
    renderPanel();
    deleteMessage();
    expect(await screen.findByRole('alert')).toHaveTextContent('登录状态');
    deleteMessage();
    expect(await screen.findByRole('alert')).toHaveTextContent('未确认这条消息已删除');
    deleteMessage();
    await waitFor(() => expect(screen.queryByText('保留这条消息')).not.toBeInTheDocument());
  });

  it('shows a polling error instead of silently serving stale messages and clears it after recovery', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const messages = bootstrap().page.data as { messages: unknown };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response(failureBody, { status: 403 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ messages: messages.messages }), { status: 200 })),
    );
    renderPanel();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('无权执行消息操作。');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a polling error when there is no active conversation', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(failureBody, { status: 403 })));
    renderPanel({});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('无权执行消息操作。');
    expect(screen.getByText('选择一个会话')).toBeInTheDocument();
  });
});
