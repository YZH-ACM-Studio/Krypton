import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { RecordsPage } from '../src/pages/records';

vi.mock('../src/components/krypton-ide', () => ({ KryptonIDE: () => null }));

function record(pid: number, score = 0) {
  return { _id: pid.toString(16).padStart(24, '0'), pid, uid: 7, lang: 'c', score, status: 1 };
}

function showRecords(page: number, pids: number[]) {
  const sockets: ListSocket[] = [];
  class ListSocket {
    onopen?: () => void;
    onclose?: (event: { code: number }) => void;
    onmessage?: (event: { data: string }) => void;
    send = vi.fn<(message: string) => void>();
    constructor() { sockets.push(this); }

    close() {}
  }
  vi.stubGlobal('WebSocket', ListSocket);
  const send = (data: string) => sockets[sockets.length - 1].onmessage?.({ data });
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton', siteName: 'Krypton OJ', locale: 'zh-CN', theme: 'light', generatedAt: '2026-11-11T01:35:00.000Z',
    user: { id: 7, name: 'student', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { records: '/record', recordDetail: '/record/__RID__', problemDetail: '/p/__PID__' } as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'record_main.html',
      data: { page, pageSize: 3, rdocs: pids.map((pid) => record(pid)) },
    },
  };
  const { container } = render(<BootstrapProvider bootstrap={bootstrap}><RecordsPage /></BootstrapProvider>);
  return {
    sockets,
    snapshot: (rdoc: Record<string, unknown>) => act(() => send(JSON.stringify({ rdoc, recordScoreAction: null }))),
    push: (pid: number, score = 0, manage = false) => act(() => send(JSON.stringify({
      rdoc: record(pid, score),
      recordScoreAction: manage ? { kind: 'cancel', expectedStatus: 1, expectedJudgeAt: '2026-11-11T01:35:00.000Z' } : null,
    }))),
    visible: () => Array.from(container.querySelectorAll('tbody a[href^="/p/"]'), (link) => Number(link.textContent)),
  };
}

describe('record list live pagination', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('recovers the current page after a policy reconnect without waiting for another judging event', () => {
    vi.useFakeTimers();
    const { sockets, push, snapshot, visible } = showRecords(1, [10, 9, 8]);
    sockets[0].onopen?.();
    expect(JSON.parse(sockets[0].send.mock.calls[0][0])).toEqual({ rids: [10, 9, 8].map((pid) => record(pid)._id) });
    push(11, 78, true);
    expect(visible()).toEqual([11, 10, 9]);
    expect(screen.getByText('78')).toBeVisible();
    act(() => sockets[0].onclose?.({ code: 1013 }));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(sockets).toHaveLength(2);
    sockets[1].onopen?.();
    expect(sockets[1].send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toEqual({ rids: [11, 10, 9].map((pid) => record(pid)._id) });
    for (const pid of [11, 10, 9]) snapshot({ _id: record(pid)._id, pid, uid: 7, lang: 'c' });
    act(() => sockets[0].onmessage?.({ data: JSON.stringify({ rdoc: record(11, 78) }) }));
    expect(visible()).toEqual([11, 10, 9]);
    expect(screen.queryByText('78')).toBeNull();
    expect(screen.queryByText('管理')).toBeNull();
    expect(screen.queryByTitle('Accepted')).toBeNull();
  });

  it('removes withdrawn verdict, score and resource measurements on the next live list snapshot', () => {
    const { snapshot, visible } = showRecords(1, [10]);
    const row = record(10, 78);
    snapshot({ ...row, time: 123, memory: 3072 });
    expect(screen.getByText('78')).toBeVisible();
    expect(screen.getByText('123ms')).toBeVisible();
    expect(screen.getByText('3 MiB')).toBeVisible();
    expect(screen.getByTitle('Accepted')).toBeVisible();
    snapshot({ _id: row._id, pid: row.pid, uid: row.uid, lang: row.lang });
    expect(visible()).toEqual([10]);
    expect(screen.queryByText('78')).toBeNull();
    expect(screen.queryByText('123ms')).toBeNull();
    expect(screen.queryByText('3 MiB')).toBeNull();
    expect(screen.queryByTitle('Accepted')).toBeNull();
    expect(screen.queryByTitle('等待评测')).toBeNull();
  });

  it('grows an empty first page to the server page size and keeps descending record order', () => {
    const { push, visible } = showRecords(1, []);
    push(10);
    push(12);
    push(11);
    expect(visible()).toEqual([12, 11, 10]);
    push(9, 90, true);
    expect(visible()).toEqual([12, 11, 10]);
    expect(screen.queryByText('管理')).toBeNull();
    push(13);
    expect(visible()).toEqual([13, 12, 11]);
  });

  it('updates a visible row without moving it and removes evicted management actions', () => {
    const { push, visible } = showRecords(1, [12, 10]);
    push(10, 90, true);
    expect(visible()).toEqual([12, 10]);
    expect(screen.getByText('90')).toBeVisible();
    expect(screen.getByText('管理')).toBeVisible();
    push(11);
    expect(visible()).toEqual([12, 11, 10]);
    push(13);
    expect(screen.queryByText('管理')).toBeNull();
  });

  it('keeps the server rows on later pages while refreshing existing results', () => {
    const { sockets, push, visible } = showRecords(2, [8, 7]);
    push(9, 91, true);
    push(6);
    push(7, 88);
    expect(visible()).toEqual([8, 7]);
    expect(screen.getByText('88')).toBeVisible();
    expect(screen.queryByText('管理')).toBeNull();
    sockets[0].onopen?.();
    expect(JSON.parse(sockets[0].send.mock.calls[0][0])).toEqual({ rids: [8, 7].map((pid) => record(pid)._id) });
  });
});

describe('record list filters, exam mode isolation & cross-domain allDomain routing (#28:T04-D04, #58:T04-B5)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
    return {
      appName: 'Krypton', siteName: 'Krypton OJ', locale: 'zh-CN', theme: 'light', generatedAt: '2026-12-01T00:00:00.000Z',
      user: { id: 7, name: 'student', signedIn: true } as KryptonBootstrap['user'],
      domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
      urls: { records: '/record', recordDetail: '/record/__RID__', problemDetail: '/p/__PID__' } as KryptonBootstrap['urls'],
      udict: {},
      page: { templateName: 'record_main.html', data },
    };
  }

  it('preserves pid on practice Reset and hides mutually exclusive all/allDomain checkboxes (#28:T04-D04)', () => {
    const r1 = render(
      <BootstrapProvider bootstrap={makeBootstrap({ page: 1, pageSize: 20, rdocs: [], postContestPracticeActive: true, filterTid: 'tid1', filterPid: '1001' })}>
        <RecordsPage />
      </BootstrapProvider>,
    );
    const resetLink = screen.getByRole('link', { name: '重置' });
    expect(resetLink.getAttribute('href')).toContain('tid=tid1');
    expect(resetLink.getAttribute('href')).toContain('practice=1');
    expect(resetLink.getAttribute('href')).toContain('pid=1001');
    expect(screen.queryByLabelText('包含比赛记录')).toBeNull();
    expect(screen.queryByLabelText('全站域记录')).toBeNull();
    r1.unmount();

    for (const extra of [{ virtual: true, filterTid: 'tid1' }, { filterTid: 'tid1' }]) {
      const view = render(
        <BootstrapProvider bootstrap={makeBootstrap({ page: 1, pageSize: 20, rdocs: [], ...extra })}>
          <RecordsPage />
        </BootstrapProvider>,
      );
      expect(screen.queryByLabelText('包含比赛记录')).toBeNull();
      expect(screen.queryByLabelText('全站域记录')).toBeNull();
      view.unmount();
    }
  });

  it('hides date and student user filters in student ExamMode (#28:T04-D04)', () => {
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          page: 1,
          pageSize: 20,
          rdocs: [],
          filterUidOrName: '7',
          examMode: {
            enabled: true,
            urls: { records: '/exam-mode/set-1/record', record: '/exam-mode/set-1/record/__RID__', problem: '/exam-mode/set-1/problem/__PID__' },
          },
        })}
      >
        <RecordsPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByLabelText('开始日期（北京时间）')).toBeNull();
    expect(screen.queryByLabelText('结束日期（含当天）')).toBeNull();
    expect(screen.queryByPlaceholderText(/用户名或 UID/)).toBeNull();
  });

  it('routes allDomain=1 links, pdictByDomain lookup, and score-action dialog POST to r.domainId (#58:T04-B5)', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      rdoc: { _id: '68a0000000000000000000aa', pid: 1001, uid: 7, status: 9 },
      recordScoreAction: null,
    }));
    vi.stubGlobal('fetch', fetchMock);
    const rid = '68a0000000000000000000aa';
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          page: 1,
          pageSize: 20,
          allDomain: true,
          rdocs: [{ _id: rid, domainId: 'cs101', pid: 1001, uid: 7, lang: 'c', score: 100, status: 1 }],
          pdict: { 1001: { title: '主域同名题' } },
          pdictByDomain: { cs101: { 1001: { title: 'CS101 题目' } } },
          recordScoreActions: {
            [rid]: { kind: 'cancel', expectedStatus: 1, expectedJudgeAt: '2026-12-01T00:00:00.000Z' },
          },
        })}
      >
        <RecordsPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '1001. CS101 题目' })).toHaveAttribute('href', '/d/cs101/p/1001');
    const recLink = screen.getByTitle('Accepted');
    expect(recLink).toHaveAttribute('href', `/d/cs101/record/${rid}`);

    await user.click(screen.getByRole('button', { name: '取消成绩' }));
    await user.click(await screen.findByRole('button', { name: '确认取消成绩' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe(`/d/cs101/record/${rid}`);
  });

  it('colors list scores using rdoc.judgeMaxScore when pdoc.config is absent or changed', () => {
    const ridA = '68a0000000000000000000b1';
    const ridB = '68a0000000000000000000b2';
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          page: 1,
          pageSize: 20,
          rdocs: [
            // No pdoc.config at all (typical /record list projection), score 20/20 must be green
            { _id: ridA, pid: 1001, uid: 7, lang: 'c', score: 20, judgeMaxScore: 20, status: 1 },
            // Stale pdoc.config.maxScore = 100 must be overridden by historical judgeMaxScore = 25
            { _id: ridB, pid: 1002, uid: 7, lang: 'c', score: 25, judgeMaxScore: 25, status: 1 },
          ],
          pdict: {
            1001: { title: '无配置题' },
            1002: { title: '改分历史题', config: { maxScore: 100 } },
          },
        })}
      >
        <RecordsPage />
      </BootstrapProvider>,
    );

    const score20 = screen.getByText('20');
    expect(score20.className).toContain('text-success-fg');
    expect(score20.parentElement?.textContent).toBe('20/20');

    const score25 = screen.getByText('25');
    expect(score25.className).toContain('text-success-fg');
    expect(score25.parentElement?.textContent).toBe('25/25');
  });

  it('clears stale judgeMaxScore when a cancel score-action HTTP response omits it (P1-1)', async () => {
    const user = userEvent.setup();
    const rid = '68a0000000000000000000c1';
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      rdoc: { _id: rid, pid: 1001, uid: 7, lang: 'c', status: 9, score: 0 },
      recordScoreAction: null,
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          page: 1,
          pageSize: 20,
          rdocs: [{ _id: rid, pid: 1001, uid: 7, lang: 'c', score: 20, judgeMaxScore: 20, status: 1 }],
          pdict: { 1001: { title: '测试题' } },
          recordScoreActions: {
            [rid]: { kind: 'cancel', expectedStatus: 1, expectedJudgeAt: '2026-12-01T00:00:00.000Z' },
          },
        })}
      >
        <RecordsPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('/20')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '取消成绩' }));
    await user.click(await screen.findByRole('button', { name: '确认取消成绩' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('/20')).toBeNull();
    expect(screen.getByText('0')).toBeVisible();
  });
});
