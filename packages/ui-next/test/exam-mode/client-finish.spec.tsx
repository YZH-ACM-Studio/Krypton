import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VigilFinishDialog, requestVigilFinish } from '../../src/components/layout/vigil-finish';

const tid = 'a'.repeat(24);
const info = {
  sessionTag: 'f'.repeat(64), bindingEpoch: 7, uid: 3, domainId: 'school', page: 7, trace: 'a'.repeat(16), tid, stage: 'roundOpened',
};
const operationId = 'request.1';
const revision = 'b'.repeat(64);
const preview = { operationId, revision, action: 'handIn', tid, roundId: 'round1', mode: 'regular' };
const next = vi.fn();
const send = vi.fn();
const round = { id: 'round1', mode: 'regular' as const };
const requestId = 'c17b3a9d-377c-4f56-a94a-dd604129ba3a';

function show(edit = 'a', page = info) {
  return <VigilFinishDialog page={page} domainId="school" uid={3} tid={tid} round={round} edit={edit} onContinue={next} />;
}

function trigger() {
  const event = new CustomEvent('vigil:finish-request', { cancelable: true, detail: { requestId } });
  act(() => { document.dispatchEvent(event); });
  return event.defaultPrevented;
}

function progress() {
  const value: unknown = JSON.parse(document.documentElement.dataset.vigilFinish ?? 'null');
  return value;
}

function requests() {
  return send.mock.calls.map(([, opts]) => JSON.parse(String(opts.body)) as Record<string, unknown>);
}

function response(state: string, extras: object = {}) {
  return Response.json({ result: { operationId, state, ...extras } });
}

async function confirm() {
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(await within(dialog).findByRole('button', { name: '确认交卷' }));
}

beforeEach(() => {
  history.replaceState({}, '', `/d/school/exam-mode/${tid}`);
  vi.stubGlobal('fetch', send);
  send.mockResolvedValueOnce(Response.json({ preview }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  sessionStorage.clear();
  delete document.documentElement.dataset.vigilFinish;
});

describe('one in-shell finish coordinator', () => {
  it('only renders verified error envelopes on a refused preview', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      send.mockReset().mockResolvedValueOnce(Response.json({ error: { message: 'proxy detail' } }, { status: 502 }));
      render(show());
      trigger();
      const dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText(/服务器返回了无法解析的错误响应。错误编号：ui-/)).toBeInTheDocument();
      expect(dialog).not.toHaveTextContent('proxy detail');
      expect(report).toHaveBeenCalledWith(expect.stringContaining('Invalid Hydro error response'), expect.objectContaining({ status: 502 }));
      expect(send).toHaveBeenCalledTimes(1);
      expect(progress()).toMatchObject({ state: 'rejected' });
    } finally {
      report.mockRestore();
    }
  });

  it('combines window, toolbar and page, cancels without writing and closes the subscription', async () => {
    const ui = render(show());
    expect(trigger()).toBe(true);
    act(requestVigilFinish);
    trigger();
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/未提交的代码/)).toBeInTheDocument();
    expect(progress()).toMatchObject({ requestId, state: 'confirming', pulse: expect.any(Number) });
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(progress()).toMatchObject({ requestId, state: 'cancelled' });
    expect(send).toHaveBeenCalledTimes(1);
    ui.unmount();
    expect(trigger()).toBe(false);
  });

  it('does not send edited, cancelled or offline confirmations', async () => {
    const ui = render(show());
    trigger();
    await screen.findByRole('button', { name: '确认交卷' });
    ui.rerender(show('changed'));
    await confirm();
    expect(await screen.findByText(/已变化/)).toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      trigger();
      expect(await screen.findByText(/联网/)).toBeInTheDocument();
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      online.mockRestore();
    }
  });

  it('accepts only a live proof and does not accept a change of round', async () => {
    send.mockReset().mockResolvedValueOnce(Response.json({ preview: { ...preview, roundId: 'wrong' } }));
    const ui = render(show('a', { ...info, uid: 4 }));
    expect(trigger()).toBe(false);
    ui.rerender(show());
    trigger();
    expect(await screen.findByText(/已变化/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认交卷' })).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reuses exactly one ID after a fenced negative result and a lost response', async () => {
    send.mockRejectedValueOnce(new Error('lost'))
      .mockResolvedValueOnce(response('unknown'))
      .mockResolvedValueOnce(response('notDelivered'))
      .mockResolvedValueOnce(response('accepted', { next: 'overview' }));
    render(show());
    trigger();
    await confirm();
    await waitFor(() => expect(next).toHaveBeenCalledWith('overview'));
    expect(requests().map((x) => x.phase)).toEqual(['preview', 'confirm', 'status', 'fence', 'confirm']);
    expect(requests().slice(1).every((x) => x.operationId === operationId && x.revision === revision)).toBe(true);
    expect(requests()[4]).toEqual({ ...requests()[1], attempt: 1 });
    expect(sessionStorage.length).toBe(0);
    expect(progress()).toMatchObject({ requestId, state: 'accepted', operationId });
  });

  it('retains the single retry when the first status check is offline, then consumes it before the next request', async () => {
    send.mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce(response('unknown'))
      .mockResolvedValueOnce(response('notDelivered'))
      .mockRejectedValueOnce(new Error('offline again'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce(response('unknown'))
      .mockResolvedValueOnce(response('notDelivered'));
    render(show());
    trigger();
    await confirm();
    await screen.findByText(/正在自动重查/);
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(7));
    act(() => { window.dispatchEvent(new Event('online')); });
    await screen.findByText(/重新确认/);
    const writes = requests().filter((x) => x.phase === 'confirm');
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ ...writes[0], attempt: 1 });
    expect(next).not.toHaveBeenCalled();
  });

  it('restores only the query across a reload, with no second submission', async () => {
    send.mockResolvedValueOnce(response('pending'))
      .mockResolvedValueOnce(response('accepted', { next: 'supplement' }));
    const ui = render(show());
    trigger();
    await confirm();
    await waitFor(() => expect(progress()).toMatchObject({ requestId, state: 'pending' }));
    expect(sessionStorage.length).toBe(1);
    ui.unmount();
    render(show('a', { ...info, page: 8 }));
    await waitFor(() => expect(next).toHaveBeenCalledWith('supplement'));
    expect(requests().map((x) => x.phase)).toEqual(['preview', 'confirm', 'status']);
  });

  it('after pending or an edit, a delivery uncertainty can never trigger another write', async () => {
    let resume!: (r: Response) => void;
    send.mockRejectedValueOnce(new Error('lost')).mockImplementationOnce(() => new Promise<Response>((resolve) => { resume = resolve; }))
      .mockResolvedValueOnce(response('notDelivered'));
    const ui = render(show());
    trigger();
    await confirm();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    ui.rerender(show('changed'));
    await act(async () => { resume(response('unknown')); });
    expect(await screen.findByText(/重新确认/)).toBeInTheDocument();
    expect(requests().filter((x) => x.phase === 'confirm')).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();
  });

  it('a confirmed exit waits for the native session close without switching contests', async () => {
    send.mockResolvedValueOnce(response('accepted', { next: 'exit' }));
    render(show());
    act(requestVigilFinish);
    await confirm();
    expect(await screen.findByText(/正在退出客户端/)).toBeInTheDocument();
    trigger();
    expect(progress()).toMatchObject({ requestId, state: 'accepted', operationId });
    expect(next).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('treats definitive 4xx rejections (400 confirm / 403 restore) as terminal without polling forever while keeping 5xx retryable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const drain = async () => {
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
    };
    const message = '作答状态已变化，请刷新页面后重新确认。';
    send.mockReset()
      .mockResolvedValueOnce(Response.json({ preview }))
      .mockResolvedValueOnce(
        Response.json(
          { error: { name: 'ValidationError', errorCode: 'ValidationError', code: 400, status: 400, params: ['target_changed'], message } },
          { status: 400 },
        ),
      );
    const ui = render(show());
    trigger();
    await drain();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认交卷' }));
    await drain();
    expect(screen.getByText('无法结束考试')).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(progress()).toMatchObject({ state: 'rejected' });
    expect(sessionStorage.length).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(send).toHaveBeenCalledTimes(2);
    ui.unmount();

    // restore() hitting HTTP 403 must terminate cleanly and clear sessionStorage.
    sessionStorage.setItem(
      `vigil.finish.${info.sessionTag}.${info.bindingEpoch}.${tid}`,
      JSON.stringify({ operationId, revision, editRev: 'a' }),
    );
    send.mockReset().mockResolvedValueOnce(
      Response.json({ error: { message: 'forbidden' } }, { status: 403 }),
    );
    const ui2 = render(show());
    await drain();
    expect(screen.getByText('无法结束考试')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(sessionStorage.length).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(send).toHaveBeenCalledTimes(1);
    ui2.unmount();

    // 5xx remains retryable via poll.
    send.mockReset()
      .mockResolvedValueOnce(Response.json({ preview }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'server_error' } }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'server_error' } }, { status: 502 }))
      .mockResolvedValueOnce(response('accepted', { next: 'overview' }));
    render(show());
    trigger();
    await drain();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认交卷' }));
    await drain();
    expect(screen.getByText(/正在自动重查/)).toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(3);
    await act(async () => {
      vi.advanceTimersByTime(2_600);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(next).toHaveBeenCalledWith('overview');
    expect(send).toHaveBeenCalledTimes(4);
  });
});
