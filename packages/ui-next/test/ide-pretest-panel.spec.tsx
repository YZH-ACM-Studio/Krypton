import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdePretestPanel, useIdePretest, type IdePretestOptions } from '../src/components/ide-pretest-panel';
import { KryptonIDE } from '../src/components/krypton-ide';
import { pretestActualOutput } from '../src/lib/pretest-results';

const samples = [
  { id: 1, input: '1\n', output: '2\n' },
  { id: 2, input: '3\n', output: '4\n' },
];

function options(overrides: Partial<IdePretestOptions> = {}): IdePretestOptions {
  return {
    getCode: () => '{"region-1":"return 2;"}', getLang: () => 'c', canPretest: true,
    pretestUrl: '/p/1/submit?tid=exam', resolveRecordUrl: (rid) => `/record/${rid}?tid=exam`,
    samples, ...overrides,
  };
}

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('shared IDE self-test panel', () => {
  it('refreshes equal-length sample edits while retaining custom input and a valid active tab', () => {
    const { result, rerender } = renderHook((props) => useIdePretest(props), { initialProps: options() });
    act(() => result.current.updateTabField('custom', 'input', 'mine'));
    act(() => result.current.openSampleTab(1));
    rerender(options({ samples: [{ id: 1, input: '5\n', output: '6\n' }, samples[1]] }));
    expect(result.current.activeTab).toMatchObject({ input: '5\n', expectedOutput: '6\n' });
    rerender(options({ samples: [] }));
    expect(result.current.activeTestTab).toBe('custom');
    expect(result.current.activeTab.input).toBe('mine');
  });

  it('copies a read-only sample into an editable custom tab and preserves independent custom tabs', () => {
    function Harness() {
      const pretest = useIdePretest(options());
      return <><button onClick={() => pretest.openSampleTab(1)}>打开样例</button><IdePretestPanel pretest={pretest} /></>;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '打开样例' }));
    expect(screen.queryByPlaceholderText('在此输入测试数据…')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '复制到自定义' }));
    expect(screen.getByPlaceholderText('在此输入测试数据…')).toHaveValue('1\n');
    expect(screen.getByPlaceholderText('输入期望输出以便自动比对…')).toHaveValue('2\n');
    fireEvent.change(screen.getByPlaceholderText('在此输入测试数据…'), { target: { value: 'changed' } });
    fireEvent.click(screen.getByRole('button', { name: '添加自定义测试' }));
    fireEvent.click(screen.getByRole('button', { name: '添加自定义测试' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭自定义 4' }));
    fireEvent.click(screen.getByRole('button', { name: '自定义 2' }));
    expect(screen.getByPlaceholderText('在此输入测试数据…')).toHaveValue('changed');
    fireEvent.click(screen.getByRole('button', { name: '样例 1' }));
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('在此输入测试数据…')).not.toBeInTheDocument();
  });

  it('runs all samples atomically with the structured code and binds out-of-order case results by id', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ rid: 'test-record' }))
      .mockResolvedValueOnce(response({ rdoc: { status: 1, testCases: [
        { id: 2, status: 1, time: 2, memory: 12, message: '4\n' },
        { id: 1, status: 1, time: 1, memory: 11, message: '2\n' },
      ] } }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useIdePretest(options({ practiceContextId: 'context' })));
    act(() => result.current.openSampleTab(1));
    await act(async () => result.current.handleRunAll());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/p/1/submit?tid=exam');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      lang: 'c', code: '{"region-1":"return 2;"}', pretest: true, input: ['1\n', '3\n'], practiceContextId: 'context',
    });
    act(() => result.current.handleRunActive());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(fetchMock.mock.calls[1][0]).toBe('/record/test-record?tid=exam');
    expect(pretestActualOutput(result.current.pretestResults.get('sample-1'))).toBe('2\n');
    expect(pretestActualOutput(result.current.pretestResults.get('sample-2'))).toBe('4\n');
    expect(result.current.pretestLoading).toBe(false);
    expect(result.current.pretestCooldown).toBe(2);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(result.current.pretestCooldown).toBe(0);
  });

  it('opens the drawer and runs all samples on the first handleRunAll click while closed', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ rid: 'run-all-first-click' }))
      .mockResolvedValueOnce(response({ status: 1, testCases: [
        { id: 1, status: 1, time: 1, memory: 11, message: '2\n' },
        { id: 2, status: 1, time: 2, memory: 12, message: '4\n' },
      ] }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useIdePretest(options()));
    expect(result.current.showPretest).toBe(false);
    await act(async () => result.current.handleRunAll());
    expect(result.current.showPretest).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).input).toEqual(['1\n', '3\n']);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(pretestActualOutput(result.current.pretestResults.get('sample-1'))).toBe('2\n');
    expect(pretestActualOutput(result.current.pretestResults.get('sample-2'))).toBe('4\n');
  });

  it('keeps F9 scoped to the active tab in the original IDE', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(response({ rid: 'f9-record' }));
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<KryptonIDE langs={['c']} defaultCode="int main() {}" samples={samples} pretestUrl="/pretest" canPretest />);
    const editor = container.querySelector('.cm-content');
    if (!editor) throw new Error('CodeMirror editor missing');
    fireEvent.keyDown(editor, { key: 'F9', code: 'F9', keyCode: 120 });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '样例 2' }));
    await act(async () => fireEvent.keyDown(editor, { key: 'F9', code: 'F9', keyCode: 120 }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).input).toEqual(['3\n']);
  });

  it('ignores stale results for an edited tab and keeps the other cases of the same run', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ rid: 'all' }))
      .mockResolvedValueOnce(response({ status: 1, testCases: [
        { id: 1, status: 1, message: '2' }, { id: 2, status: 1, message: '4' }, { id: 3, status: 1, message: '123' },
      ] }))
      .mockResolvedValueOnce(response({ rid: 'retry' }))
      .mockResolvedValueOnce(response({ status: 1, testCases: [{ id: 1, status: 1, message: '456' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useIdePretest(options()));
    act(() => {
      result.current.openSampleTab(1);
      result.current.updateTabField('custom', 'input', '123');
    });
    await act(async () => result.current.handleRunAll());
    act(() => {
      result.current.setActiveTestTab('custom');
      result.current.updateTabField('custom', 'input', '456');
    });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(result.current.pretestResults.has('custom')).toBe(false);
    expect(pretestActualOutput(result.current.pretestResults.get('sample-2'))).toBe('4');
    await act(async () => result.current.handleRunActive());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(pretestActualOutput(result.current.pretestResults.get('custom'))).toBe('456');
    act(() => result.current.updateTabField('custom', 'input', '789'));
    expect(result.current.pretestResults.has('custom')).toBe(false);
    expect(pretestActualOutput(result.current.pretestResults.get('sample-1'))).toBe('2');
  });

  it('keeps finished samples when editing structured code during a batch run', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ rid: 'batch' }))
      .mockResolvedValueOnce(response({ status: 20, testCases: [{ id: 2, status: 1, message: '4' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { result, rerender } = renderHook((props) => useIdePretest(props), { initialProps: options() });
    act(() => result.current.openSampleTab(2));
    await act(async () => result.current.handleRunAll());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.pretestLoading).toBe(true);
    rerender(options({ getCode: () => '{"region-1":"return 3;"}' }));
    expect(result.current.pretestLoading).toBe(false);
    expect(result.current.pretestResults.has('sample-1')).toBe(false);
    expect(pretestActualOutput(result.current.pretestResults.get('sample-2'))).toBe('4');
  });

  it('cancels pending work on code edits and clears completed results on language changes', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ rid: 'old' }))
      .mockResolvedValueOnce(response({ rid: 'new' }))
      .mockResolvedValueOnce(response({ status: 1, testCases: [{ id: 1, status: 1, message: '2' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { result, rerender } = renderHook((props) => useIdePretest(props), { initialProps: options() });
    act(() => result.current.openSampleTab(1));
    await act(async () => result.current.handleRunActive());
    const getCode = () => '{"region-1":"return 3;"}';
    rerender(options({ getCode }));
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(result.current.pretestLoading).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    await act(async () => result.current.handleRunActive());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.pretestResults.get('sample-1')?.status).toBe(1);
    rerender(options());
    expect(pretestActualOutput(result.current.pretestResults.get('sample-1'))).toBe('2');
    rerender(options({ getLang: () => 'cpp' }));
    expect(result.current.pretestResults.size).toBe(0);
  });

  it('stops polling after editing the only running tab, even if the old input is restored', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValueOnce(response({ rid: 'old' }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useIdePretest(options({ samples: [] })));
    act(() => {
      result.current.setShowPretest(true);
      result.current.updateTabField('custom', 'input', '123');
    });
    await act(async () => result.current.handleRunActive());
    act(() => result.current.updateTabField('custom', 'input', '456'));
    act(() => result.current.updateTabField('custom', 'input', '123'));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(result.current.pretestResults.size).toBe(0);
    expect(result.current.pretestLoading).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('keeps the last output while editing in CodeMirror and replaces it on the next run', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ rid: 'r1' }))
      .mockResolvedValueOnce(response({ status: 1, testCases: [{ id: 1, status: 1, message: 'first output' }] }))
      .mockResolvedValueOnce(response({ rid: 'r2' }))
      .mockResolvedValueOnce(response({ status: 1, testCases: [{ id: 1, status: 1, message: '2' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const props = { langs: ['c'], samples, pretestUrl: '/pretest', canPretest: true };
    const { container, rerender } = render(<KryptonIDE {...props} value="original" />);
    const editor = container.querySelector('.cm-content');
    if (!editor) throw new Error('CodeMirror editor missing');
    fireEvent.keyDown(editor, { key: 'F9', code: 'F9', keyCode: 120 });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /运行此自测/ })));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText('first output')).toBeInTheDocument();
    rerender(<KryptonIDE {...props} value="changed" />);
    expect(screen.getByText('first output')).toBeInTheDocument();
    expect(screen.getByText('答案错误 (Wrong Answer)')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /运行此自测/ })));
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).code).toBe('changed');
    expect(screen.queryByText('first output')).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText('通过 (Accepted)')).toBeInTheDocument();
  });

  it('terminates non-empty sample and custom pretest inputs with LF while keeping empty input empty', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(response({ rid: 'nl-record' }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useIdePretest(options({
      samples: [
        { id: 1, input: 'HELLO World!', output: '4' },
        { id: 2, input: '', output: '0' },
      ],
    })));
    act(() => {
      result.current.openSampleTab(1);
      result.current.updateTabField('custom', 'input', 'line1\r\nline2');
    });
    await act(async () => result.current.handleRunAll());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).input).toEqual(['HELLO World!\n', '', 'line1\nline2\n']);
  });

  it('aborts an in-flight request on unmount and shows invalid responses as errors', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ missing: 'rid' }));
    vi.stubGlobal('fetch', fetchMock);
    const { result, unmount } = renderHook(() => useIdePretest(options()));
    act(() => result.current.openSampleTab(1));
    await act(async () => result.current.handleRunActive());
    expect(result.current.pretestResults.get('sample-1')?.error).toBe('自测提交响应中没有记录编号');
    unmount();

    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const next = renderHook(() => useIdePretest(options()));
    act(() => next.result.current.openSampleTab(1));
    act(() => next.result.current.handleRunActive());
    const request = fetchMock.mock.calls.at(-1)?.[1] as RequestInit;
    next.unmount();
    expect(request.signal?.aborted).toBe(true);
  });

  it('shows a line diff against the expected output through the shared panel', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValueOnce(response({ rid: 'diff-record' }))
      .mockResolvedValueOnce(response({ status: 1, testCases: [{ id: 1, status: 1, time: 1, memory: 1, message: 'wrong\n' }] }));
    vi.stubGlobal('fetch', fetchMock);
    function Harness() {
      const pretest = useIdePretest(options());
      return <><button onClick={() => pretest.openSampleTab(1)}>打开</button><IdePretestPanel pretest={pretest} /></>;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /运行此自测/ })));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    fireEvent.click(screen.getByRole('button', { name: '✗ 差异' }));
    expect(screen.getByText('输出不匹配')).toBeInTheDocument();
    expect(screen.getByText(/^wrong$/)).toHaveClass('bg-danger-soft');
  });
});
