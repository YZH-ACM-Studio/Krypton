import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KryptonIDE, PretestResultInline } from '../src/components/krypton-ide';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('krypton IDE problem submission', () => {
  it('attaches the opaque practice context to a controlled IDE submission', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439014' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        submitUrl="/p/P1000/submit"
        practiceContextId="66b800000000000000000029"
        minHeight={120}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const request = fetchMock.mock.calls[0];
    expect(JSON.parse(String(request[1]?.body))).to.deep.include({ practiceContextId: '66b800000000000000000029' });
  });

  it('renders CRLF and LF self-test output as matching', () => {
    render(
      <PretestResultInline
        result={{
          status: 1,
          testCases: [{ id: 1, status: 1, time: 1, memory: 10, message: 'first\r\nsecond\r\n' }],
        }}
        expectedOutput={'first\nsecond\n'}
        activeResultTab="diff"
        onResultTabChange={() => undefined}
      />,
    );

    expect(screen.getByText('输出匹配')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '✓ 匹配' })).toBeInTheDocument();
    expect(screen.queryByText('输出不匹配')).not.toBeInTheDocument();
  });

  it('keeps polling after one transient record request failure', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439012' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockRejectedValueOnce(new Error('temporary network failure'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rdoc: { status: 2, score: 0, time: 3, memory: 128 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const onRecordsChange = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        submitUrl="/p/P1000/submit"
        onRecordsChange={onRecordsChange}
        minHeight={120}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onRecordsChange.mock.calls.at(-1)?.[0]?.[0]).toMatchObject({ status: 2, score: 0, time: 3, memory: 128 });
  });

  it('keeps record polling mounted after an isolated draft language switch', async () => {
    vi.useFakeTimers();
    const store = new Map<string, string>();
    store.set('krypton:code:integrity-language-switch:py.py3', 'print(1)');
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439019' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rdoc: { status: 1, score: 100 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <KryptonIDE
        langs={['cc.cc17', 'py.py3']}
        defaultLang="cc.cc17"
        defaultCode=""
        submitUrl="/p/P1000/submit"
        cacheKey="integrity-language-switch"
        isolateDraftByLanguage
        minHeight={120}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /C\+\+17/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Python \(py3\).*py\.py3/ }));
    });
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);
    expect(fetchMock).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops polling when the judge returns a format-error terminal status', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439013' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rdoc: { status: 31, score: 0 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const onRecordsChange = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        submitUrl="/p/P1000/submit"
        onRecordsChange={onRecordsChange}
        minHeight={120}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onRecordsChange.mock.calls.at(-1)?.[0]?.[0]).toMatchObject({ status: 31, score: 0 });
  });

  it('keeps the run-all control width stable while a self-test enters cooldown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439011' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        submitUrl="/p/P1000/submit"
        canPretest
        samples={[{ id: 1, input: '1\n', output: '1\n' }]}
        minHeight={120}
      />,
    );
    const runAll = screen.getByRole('button', { name: '运行全部自测' });

    expect(runAll).toHaveClass('shrink-0');
    fireEvent.click(runAll);
    expect(screen.getByText('样例 1')).toBeInTheDocument();
    fireEvent.click(runAll);

    await waitFor(() => expect(screen.getByRole('button', { name: '3s' })).toBeDisabled());
    expect(screen.getByRole('button', { name: '3s' })).toHaveClass('shrink-0');
  });

  it('shows the Hydro error instead of silently falling back when the server rejects submission', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            name: 'PermissionError',
            errorCode: 'PermissionError',
            code: 403,
            status: 403,
            params: ['提交题目'],
            message: '你在当前域中没有所需权限（提交题目）。',
          },
        }),
        {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );
    const fallback = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(<KryptonIDE langs={['cc.cc17']} defaultCode="int main() { return 0; }" submitUrl="/p/P1000/submit" onSubmit={fallback} minHeight={120} />);
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('你在当前域中没有所需权限（提交题目）。');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
  });

  it('makes a network failure visible without invoking the no-URL fallback callback', async () => {
    const fallback = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network offline')));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(<KryptonIDE langs={['cc.cc17']} defaultCode="int main() { return 0; }" submitUrl="/p/P1000/submit" onSubmit={fallback} minHeight={120} />);
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('请求失败');
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each([
    ['an object record id', { rid: {} }, '提交响应包含无效记录编号'],
    ['an off-site redirect', { url: 'https://example.net/record/1' }, '提交响应包含非本站地址'],
  ])('rejects %s in an otherwise successful response', async (_case, body, expectedError) => {
    const fallback = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(<KryptonIDE langs={['cc.cc17']} defaultCode="int main() { return 0; }" submitUrl="/p/P1000/submit" onSubmit={fallback} minHeight={120} />);
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(expectedError);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('rejects a followed redirect instead of parsing the destination page as submission success', async () => {
    const response = new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439011' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    Object.defineProperty(response, 'redirected', { value: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(<KryptonIDE langs={['cc.cc17']} defaultCode="int main() { return 0; }" submitUrl="/p/P1000/submit" minHeight={120} />);
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('提交响应发生了非预期重定向');
  });

  it('aborts an in-flight record poll and cancels pending timers on unmount', async () => {
    vi.useFakeTimers();
    let pollSignal: AbortSignal | undefined;
    let resolvePoll!: (value: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439021' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce((_input, init) => {
        pollSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolvePoll = resolve;
        });
      });
    const onRecordsChange = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const view = render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        submitUrl="/p/P1000/submit"
        onRecordsChange={onRecordsChange}
        minHeight={120}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pollSignal).toBeInstanceOf(AbortSignal);
    expect(pollSignal?.aborted).toBe(false);

    const callsBeforeUnmount = onRecordsChange.mock.calls.length;
    view.unmount();
    expect(pollSignal?.aborted).toBe(true);

    await act(async () => {
      resolvePoll(
        new Response(JSON.stringify({ rdoc: { status: 1, score: 100 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onRecordsChange).toHaveBeenCalledTimes(callsBeforeUnmount);
  });

  it('aborts the previous poll on a new submission and discards late responses via activePollToken', async () => {
    vi.useFakeTimers();
    let firstPollSignal: AbortSignal | undefined;
    let resolveFirstPoll!: (value: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439031' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce((_input, init) => {
        firstPollSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFirstPoll = resolve;
        });
      })
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439032' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rdoc: { status: 1, score: 100, time: 12, memory: 256 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const onRecordsChange = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        submitUrl="/p/P1000/submit"
        onRecordsChange={onRecordsChange}
        minHeight={120}
      />,
    );

    // First submission and its slow poll.
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(firstPollSignal?.aborted).toBe(false);

    // Wait out the 3s submit cooldown, then submit again while poll #1 is still pending.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);
    expect(firstPollSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Second submission poll completes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Even if the first poll ignores AbortSignal and resolves late, it must not overwrite state or schedule more polls.
    await act(async () => {
      resolveFirstPoll(
        new Response(JSON.stringify({ rdoc: { status: 2, score: 0 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const latestRecords = onRecordsChange.mock.calls.at(-1)?.[0] as Array<{ rid: string; status: number; score?: number }>;
    expect(latestRecords).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rid: '507f1f77bcf86cd799439032', status: 1, score: 100 }),
        expect.objectContaining({ rid: '507f1f77bcf86cd799439031', status: 20 }),
      ]),
    );
  });

  it.each([401, 403, 404])('stops record polling immediately on fatal HTTP %i without retrying', async (status) => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439041' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              name: 'PermissionError',
              errorCode: 'PermissionError',
              code: status,
              status,
              params: [],
              message: `无法读取提交状态（${status}）`,
            },
          }),
          { status, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(<KryptonIDE langs={['cc.cc17']} defaultCode="int main() { return 0; }" submitUrl="/p/P1000/submit" minHeight={120} />);
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent(`无法读取提交状态（${status}）`);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('applies exponential backoff on consecutive 5xx failures and stops with an alert at the failure cap', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ rid: '507f1f77bcf86cd799439051' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementation(async () => new Response('upstream unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(<KryptonIDE langs={['cc.cc17']} defaultCode="int main() { return 0; }" submitUrl="/p/P1000/submit" minHeight={120} />);
    fireEvent.click(screen.getByRole('button', { name: /^提交/ }));
    await act(async () => undefined);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Attempt 1 at +1000ms (fail #1 -> next backoff 1000ms)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Attempt 2 at +1000ms (fail #2 -> next backoff 2000ms)
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Attempt 3 at +2000ms (fail #3 -> next backoff 4000ms)
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Attempt 4 at +4000ms (fail #4 -> next backoff 8000ms)
    await act(async () => { await vi.advanceTimersByTimeAsync(3999); });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    // Attempt 5 at +8000ms (fail #5 -> hits failure cap, stops polling and reports status)
    await act(async () => { await vi.advanceTimersByTimeAsync(7999); });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(screen.getByRole('alert')).toHaveTextContent('评测状态同步失败');

    // No further polling after hitting the cap.
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});
