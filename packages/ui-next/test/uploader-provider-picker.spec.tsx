import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AvatarUpload } from '../src/components/uploader';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('providerPicker response validation', () => {
  it('rejects redirected responses, HTTP 403, non-JSON HTML, and /login redirect JSON without calling onSubmitted', async () => {
    const redirectedResp = new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    Object.defineProperty(redirectedResp, 'redirected', { value: true });

    const htmlResp = new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    const forbiddenResp = new Response(JSON.stringify({ error: { message: '未登录' } }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
    const loginJsonResp = new Response(JSON.stringify({ url: '/login?redirect=/' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const truncatedJsonResp = new Response('', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const errorJsonResp = new Response(JSON.stringify({ error: { message: 'failed' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const missingUrlJsonResp = new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const domainJoinJsonResp = new Response(JSON.stringify({ url: '/domain/join' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const noticeJsonResp = new Response(JSON.stringify({ url: '/client-required-notice?tid=1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    for (const badResponse of [
      redirectedResp,
      htmlResp,
      forbiddenResp,
      loginJsonResp,
      truncatedJsonResp,
      errorJsonResp,
      missingUrlJsonResp,
      domainJoinJsonResp,
      noticeJsonResp,
    ]) {
      const fetchMock = vi.fn().mockResolvedValueOnce(badResponse);
      vi.stubGlobal('fetch', fetchMock);
      const onSetProvider = vi.fn();

      const { unmount } = render(
        <AvatarUpload uname="tester" endpoint="/home/avatar" onSetProvider={onSetProvider} />,
      );

      fireEvent.click(screen.getByRole('button', { name: '使用第三方头像' }));
      fireEvent.change(screen.getByPlaceholderText('邮箱地址'), { target: { value: 'a@example.com' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled());
      expect(onSetProvider).not.toHaveBeenCalled();
      expect(screen.getByPlaceholderText('邮箱地址')).toBeInTheDocument();
      unmount();
    }
  });
});
