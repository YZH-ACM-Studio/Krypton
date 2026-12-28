import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { RecordsPage } from '../src/pages/records';

vi.mock('../src/components/krypton-ide', () => ({ KryptonIDE: () => null }));

function record(pid: number, score = 0) {
  return { _id: pid.toString(16).padStart(24, '0'), pid, uid: 7, lang: 'c', score, status: 1 };
}

function showRecords(page: number, pids: number[]) {
  let send: (data: string) => void;
  vi.stubGlobal('WebSocket', class {
    onmessage?: (event: { data: string }) => void;
    constructor() {
      send = (data) => this.onmessage?.({ data });
    }

    close() {}
  });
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
    snapshot: (rdoc: Record<string, unknown>) => act(() => send(JSON.stringify({ rdoc, recordScoreAction: null }))),
    push: (pid: number, score = 0, manage = false) => act(() => send(JSON.stringify({
      rdoc: record(pid, score),
      recordScoreAction: manage ? { kind: 'cancel', expectedStatus: 1, expectedJudgeAt: '2026-11-11T01:35:00.000Z' } : null,
    }))),
    visible: () => Array.from(container.querySelectorAll('tbody a[href^="/p/"]'), (link) => Number(link.textContent)),
  };
}

describe('record list live pagination', () => {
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
    const { push, visible } = showRecords(2, [8, 7]);
    push(9, 91, true);
    push(6);
    push(7, 88);
    expect(visible()).toEqual([8, 7]);
    expect(screen.getByText('88')).toBeVisible();
    expect(screen.queryByText('管理')).toBeNull();
  });
});
