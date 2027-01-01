import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRecordTestHints } from '../src/components/record-test-hints';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { RecordDetailPage } from '../src/pages/records';

const RID = '507f1f77bcf86cd799439011';
const RECORD_URL = `/exam-mode/set-1/record/${RID}`;

function makeExamBootstrap(
  record: Record<string, unknown>,
  statusVisible = false,
  recordUrlTemplate = '/exam-mode/set-1/record/__RID__',
  testHints?: Record<string, { hint: string }>,
): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-11-10T00:00:00.000Z',
    user: { id: 7, name: 'student', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { records: '/record', recordDetail: '/record/{RID}', problemDetail: '/p/{PID}' } as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'record_detail.html',
      data: {
        examMode: { urls: { record: recordUrlTemplate, problem: '/paper/set-1/problem/__PID__', records: '/exam-mode/set-1/records' } },
        examRecordStatusVisible: statusVisible,
        testHints,
        examRecordDownloadAvailable: false,
        pdoc: { title: '程序填空', config: { type: 'default', maxScore: 100 } },
        rdoc: { _id: RID, pid: 1001, uid: 7, lang: 'cc.cc17', ...record },
        udoc: { _id: 7, uname: 'student' },
      },
    },
  };
}

function renderExamRecord(record: Record<string, unknown>, statusVisible = false) {
  return render(<BootstrapProvider bootstrap={makeExamBootstrap(record, statusVisible)}><RecordDetailPage /></BootstrapProvider>);
}

describe('exam record feedback projection', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps public problem hints and videos across omitted updates until an explicit withdrawal', () => {
    let publish: (message: unknown) => void;
    vi.stubGlobal('WebSocket', class {
      onmessage?: (event: { data: string }) => void;
      constructor() { publish = (message) => this.onmessage?.({ data: JSON.stringify(message) }); }
      close() {}
    });
    const initial = makeExamBootstrap({});
    const rdoc = { _id: RID, pid: 1001, uid: 7, status: 1, testCases: [{ subtaskId: 4, id: 8, status: 1 }] };
    const testHints = { '4-8': { hint: '检查输入范围。', videoUrl: 'https://example.org/case-8' } };
    initial.page.data = { pdoc: { title: '编程题' }, rdoc, testHints };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    expect(screen.getByText(/检查输入范围。/)).toBeVisible();
    expect(screen.getByText(/讲解视频/)).toHaveAttribute('href', testHints['4-8'].videoUrl);
    const judged = { ...rdoc, status: 2, testCases: [{ subtaskId: 4, id: 8, status: 2 }] };
    act(() => publish({ rdoc: judged, recordScoreAction: null }));
    expect(screen.getByText(/检查输入范围。/)).toBeVisible();
    expect(screen.getByText(/讲解视频/)).toHaveAttribute('href', testHints['4-8'].videoUrl);
    act(() => publish({ rdoc: judged, testHints: {} }));
    expect(screen.queryByText(/检查输入范围。/)).toBeNull();
    expect(screen.queryByText(/讲解视频/)).toBeNull();
  });

  it('updates browser case hints by subtask and case ID, then clears them on a later projection', () => {
    class DetailSocket {
      static current: DetailSocket;
      onmessage?: (event: { data: string }) => void;
      close = vi.fn();

      constructor() { DetailSocket.current = this; }
    }
    vi.stubGlobal('WebSocket', DetailSocket);
    const initial = makeExamBootstrap({});
    const rdoc = { _id: RID, pid: 1001, uid: 7, status: 20, testCases: [{ subtaskId: 4, id: 8, status: 20 }] };
    initial.page.data = { tdoc: { docId: 'set-1' }, pdoc: { title: '编程题' }, rdoc };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    const publish = (testHints: Record<string, { hint: string }>) => {
      act(() => DetailSocket.current.onmessage?.({ data: JSON.stringify({
        rdoc: { ...rdoc, status: 2, testCases: [{ subtaskId: 4, id: 8, status: 2 }] }, testHints,
      }) }));
    };
    publish({ '4-8': { hint: '检查负数。' } });
    expect(screen.getByText(/检查负数。/)).toBeVisible();
    publish({});
    expect(screen.queryByText(/检查负数。/)).toBeNull();
    publish({ '4-8': { hint: '检查负数。' } });
    act(() => DetailSocket.current.onmessage?.({ data: JSON.stringify({ rdoc }) }));
    expect(screen.queryByText(/检查负数。/)).toBeNull();
  });

  it('replaces the live browser detail feedback when the next snapshot omits private fields', () => {
    let publish: (rdoc: Record<string, unknown>) => void;
    vi.stubGlobal('WebSocket', class {
      onmessage?: (event: { data: string }) => void;
      constructor() { publish = (rdoc) => this.onmessage?.({ data: JSON.stringify({ rdoc, testHints: {} }) }); }
      close() {}
    });
    const initial = makeExamBootstrap({});
    const identity = { _id: RID, pid: 1001, uid: 7, lang: 'cc.cc17' };
    initial.page.data = {
      tdoc: { docId: 'set-1' }, pdoc: { title: '编程题' },
      rdoc: { ...identity, status: 1, score: 87, time: 123, memory: 3072, progress: 98, judgeTexts: ['评测完成'],
        subtasks: { 1: { status: 1, score: 87 } } },
    };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    for (const text of ['Accepted', '87', '123ms', '3 MiB', '98%', '评测完成', '子任务']) {
      expect(screen.queryAllByText(text).length, text).toBeGreaterThan(0);
    }
    act(() => publish({ ...identity, testCases: [], judgeTexts: [], compilerTexts: [] }));
    for (const text of ['Accepted', '87', '123ms', '3 MiB', '98%', '评测完成', '子任务', '等待评测']) {
      expect(screen.queryAllByText(text).length, text).toBe(0);
    }
  });

  it('accepts legacy finite case IDs and rejects malformed hint keys', () => {
    const hints = { '1-1.5': { hint: '检查空数组。' }, '-2--1e-7': { videoUrl: 'https://example.org/video' } };
    expect(readRecordTestHints(hints)).toEqual(hints);
    for (const key of ['1-NaN', '1-Infinity', '1-1e309', '1-1-5', '1.5-2', '1-', '1- 1', '1-2junk']) {
      expect(() => readRecordTestHints({ [key]: { hint: '无效' } })).toThrow('测试点提示格式无效');
    }
    const initial = makeExamBootstrap({ status: 2 }, true, undefined, { '1-1.5': hints['1-1.5'] });
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    expect(screen.getByText('测试点 1-1.5')).toBeVisible();
    expect(screen.getByText('检查空数组。')).toBeVisible();
  });

  it('renders an explicitly public zero score while the verdict is hidden', () => {
    renderExamRecord({ score: 0, judging: false });
    expect(screen.getByText('0')).toBeVisible();
    expect(screen.getByText('这场考试不显示对错')).toBeVisible();
    expect(screen.queryByText('等待评测')).not.toBeInTheDocument();
    expect(screen.queryByText('Accepted')).not.toBeInTheDocument();
  });

  it('shows authorized case hints on exam record review and when a poll finishes', async () => {
    const testHints = { '7-2': { hint: '检查空输入。' } };
    const initial = makeExamBootstrap({ status: 2, score: 25 }, true, undefined, testHints);
    const review = render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    expect(screen.getByText('测试点 7-2')).toBeVisible();
    expect(screen.getByText('检查空输入。')).toBeVisible();
    review.unmount();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      page: { data: { rdoc: { status: 2, score: 25 }, testHints } },
    })));
    renderExamRecord({ status: 20 }, true);
    expect(screen.queryByText('检查空输入。')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText('检查空输入。')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('polls score-only results until judging becomes false without requiring a status', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ rdoc: { score: 40, judging: true } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ page: { data: { rdoc: { score: 80, judging: false } } } })));
    renderExamRecord({ score: 0, judging: true });

    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText('40')).toBeVisible();
    expect(fetchMock).toHaveBeenNthCalledWith(1, RECORD_URL, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      signal: expect.any(AbortSignal),
    });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText('80')).toBeVisible();
    expect(screen.queryByText('40')).not.toBeInTheDocument();
    expect(screen.queryByText('Accepted')).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not poll a completed score-only record', async () => {
    renderExamRecord({ score: 80, judging: false });
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText('80')).toBeVisible();
  });

  it('replaces score-only progress when the server publishes a full terminal result', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      rdoc: { status: 1, score: 100 }, examRecordStatusVisible: true,
    })));
    renderExamRecord({ score: 40, judging: true });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText('Accepted')).toBeVisible();
    expect(screen.getByText('100')).toBeVisible();
    expect(screen.queryByText('这场考试不显示对错')).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('removes previously public scores when the server hides feedback during judging', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      page: { data: { rdoc: {}, examRecordStatusVisible: false } },
    })));
    renderExamRecord({ score: 40, judging: true });
    expect(screen.getByText('40')).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.queryByText('40')).not.toBeInTheDocument();
    expect(screen.getByText('这场考试不显示对错')).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a legacy hidden record hidden without polling', async () => {
    renderExamRecord({});
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText('等待评测')).not.toBeInTheDocument();
  });

  it('continues polling legacy visible statuses and stops at a terminal status', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ rdoc: { status: 1, score: 100 } })));
    renderExamRecord({ status: 0, score: 0 }, true);
    expect(screen.getByText('等待评测')).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText('Accepted')).toBeVisible();
    expect(screen.getByText('100')).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('renders objective exam records with workspace back links and hides student identity in exam-code mode', () => {
    const bootstrap: KryptonBootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      locale: 'zh-CN',
      theme: 'light',
      generatedAt: '2026-11-10T00:00:00.000Z',
      user: { id: 7, name: 'student', signedIn: true } as KryptonBootstrap['user'],
      domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
      urls: { records: '/record', recordDetail: '/record/{RID}', problemDetail: '/p/{PID}' } as KryptonBootstrap['urls'],
      udict: {},
      page: {
        templateName: 'record_detail.html',
        data: {
          examMode: {
            urls: {
              record: '/exam-mode/set-1/record/__RID__',
              problem: '/exam-mode/set-1/problem/__PID__',
              records: '/exam-mode/set-1/record',
              workspaceProblem: '/paper/set-1?section=problems&q=__PID__',
              workspaceRecords: '/paper/set-1?section=records',
            },
          },
          examRecordCodeOnly: true,
          examRecordStatusVisible: false,
          examRecordDownloadAvailable: false,
          recordStudent: { studentId: '240001', realName: '张三' },
          pdoc: {
            docId: 1001,
            title: '选择题一',
            problemKind: 'single',
            config: {
              type: 'objective',
              questions: [{ key: 'q1', kind: 'single', score: 5, prompt: '1+1=?', choices: ['1', '2'] }],
              options: { q1: ['1', '2'] },
            },
          },
          rdoc: { _id: RID, pid: 1001, uid: 7, lang: '_', code: 'q1: B' },
          udoc: { _id: 7, uname: 'student' },
        },
      },
    };
    render(<BootstrapProvider bootstrap={bootstrap}><RecordDetailPage /></BootstrapProvider>);
    expect(screen.getByText('作答明细')).toBeVisible();
    expect(screen.getByText('B. 2')).toBeVisible();
    expect(screen.getByRole('link', { name: '记录' })).toHaveAttribute('href', '/paper/set-1?section=records');
    expect(screen.getByRole('link', { name: '选择题一' })).toHaveAttribute('href', '/paper/set-1?section=problems&q=1001');
    expect(screen.queryByText('240001')).not.toBeInTheDocument();
    expect(screen.queryByText('张三')).not.toBeInTheDocument();
  });

  it('serializes in-flight exam record polls with a chained timer instead of overlapping requests', async () => {
    let resolveFirst!: (value: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ rdoc: { score: 100, judging: false } })));

    renderExamRecord({ score: 0, judging: true });

    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ rdoc: { score: 40, judging: true } })));
      await Promise.resolve();
    });
    expect(screen.getByText('40')).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(1999));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('100')).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts an in-flight exam record poll and cancels pending timers on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFirst!: (value: Response) => void;
    fetchMock.mockImplementationOnce((_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => { resolveFirst = resolve; });
    });

    const view = renderExamRecord({ score: 10, judging: true });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    view.unmount();
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveFirst(new Response(JSON.stringify({ rdoc: { score: 90, judging: true } })));
      await Promise.resolve();
    });
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('discards out-of-order late exam poll responses using the monotonic request sequence', async () => {
    let resolveStale!: (value: Response) => void;
    let staleSignal: AbortSignal | undefined;
    fetchMock
      .mockImplementationOnce((_input, init) => {
        staleSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => { resolveStale = resolve; });
      })
      .mockResolvedValueOnce(new Response(JSON.stringify({ rdoc: { score: 90, judging: false } })));

    const view = renderExamRecord({ score: 0, judging: true }, false);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    view.rerender(
      <BootstrapProvider bootstrap={makeExamBootstrap({ score: 0, judging: true }, false, '/exam-mode/set-2/record/__RID__')}>
        <RecordDetailPage />
      </BootstrapProvider>,
    );
    expect(staleSignal?.aborted).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('90')).toBeVisible();

    // Even if a transport ignores AbortSignal and resolves late, the stale seq is dropped.
    await act(async () => {
      resolveStale(new Response(JSON.stringify({ rdoc: { score: 15, judging: true } })));
      await Promise.resolve();
    });
    expect(screen.getByText('90')).toBeVisible();
    expect(screen.queryByText('15')).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 404])('stops exam record polling cleanly on HTTP %i without wiping displayed score', async (status) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'denied' } }), { status }));

    renderExamRecord({ score: 40, judging: true });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('40')).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries exam record polling after a transient HTTP 500 without wiping displayed score', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ rdoc: { score: 85, judging: false } })));

    renderExamRecord({ score: 40, judging: true });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText('40')).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('85')).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not open a live WebSocket when viewing a historical revision (?rev=) (#49:T04C-3)', () => {
    const wsSpy = vi.fn();
    vi.stubGlobal('WebSocket', class HistoricalSocket {
      constructor(url: string) { wsSpy(url); }
      close() {}
    });
    const initial = makeExamBootstrap({});
    initial.page.data = {
      rev: '65f000000000000000000001',
      allRevs: { '65f000000000000000000001': '2026-11-10T00:00:00.000Z' },
      rdoc: { _id: RID, pid: 1001, uid: 7, status: 2, score: 20, lang: 'cc.cc17' },
      pdoc: { title: 'P1' },
      udoc: { _id: 7, uname: 'student' },
    };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    expect(wsSpy).not.toHaveBeenCalled();
    expect(screen.getByText('20')).toBeVisible();
  });

  it('preserves multi-line objective blank/subjective answers with whitespace-pre-wrap (#28:T04-D07)', () => {
    const initial = makeExamBootstrap({});
    initial.page.data = {
      pdoc: {
        title: '客观题',
        problemKind: 'subjective',
        config: { type: 'objective', questions: [{ key: 'main', kind: 'subjective', score: 100 }] },
      },
      rdoc: { _id: RID, pid: 1001, uid: 7, status: 1, score: 100, testCases: [{ id: 'main', status: 1, score: 100 }] },
      code: 'main: "line1\\nline2"\n',
      udoc: { _id: 7, uname: 'student' },
    };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    const answerEl = screen.getByText(/line1/);
    expect(answerEl.className).toContain('whitespace-pre-wrap');
  });

  it('polls and consumes judgeMaxScore in Exam Mode without pdoc.config and clears it when hidden', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ rdoc: { status: 1, score: 20, judgeMaxScore: 20, judging: true }, examRecordStatusVisible: true })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ page: { data: { rdoc: {}, examRecordStatusVisible: false } } })));
    const initial = makeExamBootstrap({ score: 0, judging: true }, true);
    (initial.page.data as { pdoc?: Record<string, unknown> }).pdoc = { title: '无配置编程题' };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);

    await act(() => vi.advanceTimersByTimeAsync(2000));
    const scoreNode = screen.getByText('20');
    expect(scoreNode.className).toContain('text-success-fg');
    expect(screen.getByText('/ 20')).toBeVisible();
    expect(screen.getByText('评测分')).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.queryByText('20')).not.toBeInTheDocument();
    expect(screen.queryByText('/ 20')).not.toBeInTheDocument();
    expect(screen.queryByText('评测分')).not.toBeInTheDocument();
    expect(screen.getByText('这场考试不显示对错')).toBeVisible();
  });

  it('labels contest record detail with 评测原始分 and colors per-case rows by case status without painting skipped/pending 0-point cases red', () => {
    const initial = makeExamBootstrap({});
    initial.page.data = {
      tdoc: { docId: 'set-1' },
      pdoc: { title: '编程题', config: { type: 'default', maxScore: 100 } },
      rdoc: {
        _id: RID,
        pid: 1001,
        uid: 7,
        lang: 'cc.cc17',
        status: 2,
        score: 20,
        judgeMaxScore: 20,
        testCases: [
          { id: 1, subtaskId: 1, status: 1, score: 10, time: 10, memory: 1024 },
          { id: 2, subtaskId: 1, status: 2, score: 0, time: 12, memory: 1024 },
          { id: 3, subtaskId: 1, status: 2, score: 5, time: 11, memory: 1024 },
          { id: 4, subtaskId: 1, status: 9, score: 0, time: 0, memory: 0 },
          { id: 5, subtaskId: 1, status: 0, score: 0, time: 0, memory: 0 },
          { id: 6, subtaskId: 1, status: 20, score: 0, time: 0, memory: 0 },
          { id: 7, subtaskId: 1, status: 30, score: 0, time: 0, memory: 0 },
        ],
      },
    };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);

    expect(screen.getByText('评测原始分')).toBeVisible();
    expect(screen.getByText('20').className).toContain('text-success-fg');
    expect(screen.getByText('/ 20')).toBeVisible();
    const caseTable = document.querySelector('table');
    if (!(caseTable instanceof HTMLTableElement)) throw new TypeError('missing cases table');
    const caseRows = Array.from(caseTable.querySelectorAll('tbody tr'));
    expect(caseRows).toHaveLength(7);
    // Accepted -> green; WA 0 -> red; WA partial 5 -> warning; Canceled/Waiting/Judging/Ignored 0 -> neutral
    expect(caseRows[0]!.querySelectorAll('td')[2]?.querySelector('.text-success-fg')?.textContent).toBe('10');
    expect(caseRows[1]!.querySelectorAll('td')[2]?.querySelector('.text-danger-fg')?.textContent).toBe('0');
    expect(caseRows[2]!.querySelectorAll('td')[2]?.querySelector('.text-warning-fg')?.textContent).toBe('5');
    for (const neutralIdx of [3, 4, 5, 6]) {
      const scoreSpan = caseRows[neutralIdx]!.querySelectorAll('td')[2]?.querySelector('span');
      expect(scoreSpan?.textContent).toBe('0');
      expect(scoreSpan?.className).not.toContain('text-danger-fg');
      expect(scoreSpan?.className).not.toContain('text-warning-fg');
      expect(scoreSpan?.className).not.toContain('text-success-fg');
    }
  });

  it('clears stale judgeMaxScore and progress on RecordDetailPage cancel HTTP response without WebSocket updates (P1-1)', async () => {
    vi.useRealTimers();
    const user = (await import('@testing-library/user-event')).default.setup();
    vi.stubGlobal('WebSocket', class ClosedSocket {
      close() {}
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      rdoc: { _id: RID, pid: 1001, uid: 7, lang: 'cc.cc17', status: 9, score: 0 },
      recordScoreAction: null,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const initial = makeExamBootstrap({});
    initial.page.data = {
      pdoc: { title: '编程题', config: { type: 'default', maxScore: 20 } },
      rdoc: { _id: RID, pid: 1001, uid: 7, lang: 'cc.cc17', status: 1, score: 20, judgeMaxScore: 20, progress: 100 },
      udoc: { _id: 7, uname: 'student' },
      recordScoreAction: { kind: 'cancel', expectedStatus: 1, expectedJudgeAt: '2026-11-10T00:00:00.000Z' },
    };
    render(<BootstrapProvider bootstrap={initial}><RecordDetailPage /></BootstrapProvider>);
    expect(screen.getByText('/ 20')).toBeVisible();
    expect(screen.getByText('100%')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '取消本条成绩' }));
    await user.click(await screen.findByRole('button', { name: '确认取消成绩' }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('/ 20')).toBeNull();
    expect(screen.queryByText('100%')).toBeNull();
  });
});
