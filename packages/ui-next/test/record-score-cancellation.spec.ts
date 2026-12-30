import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { RecordDetailPage, RecordsPage } from '../src/pages/records';

vi.mock('../src/components/krypton-ide', () => ({ KryptonIDE: () => null }));

describe('p2.40 record score cancellation UI', () => {
  const source = readFileSync(resolve(import.meta.dirname, '../src/pages/records.tsx'), 'utf8');
  const handler = readFileSync(resolve(import.meta.dirname, '../../hydrooj/src/handler/record.ts'), 'utf8');

  it('uses one custom dialog for list and detail operations', () => {
    expect(source).to.include('function RecordScoreActionDialog');
    expect(source).to.include('<DialogContent');
    expect(source).to.include('备注（可选）');
    expect(source).to.include('若比赛仍在进行，榜单会立即按新投影更新');
    expect(source).not.to.include('window.confirm(');
  });

  it('submits the server-issued CAS fields and keeps errors inside the dialog', () => {
    expect(source).to.include("body.set('expectedStatus', String(action.expectedStatus))");
    expect(source).to.include("body.set('expectedJudgeAt', action.expectedJudgeAt)");
    expect(source).to.include("body.set('expectedCancellationAt', action.expectedCancellationAt)");
    expect(source).to.include('setError(cause instanceof Error ? cause.message : String(cause))');
    expect(source).to.include('if (payload.recordScoreAction) updated[rid] = payload.recordScoreAction');
  });

  it('keeps management controls out of the Exam Mode code-only branch', () => {
    expect(source).to.include("detailMode !== 'exam-code' && recordScoreAction");
    expect(source).to.include("disabled: !rdoc._id || detailMode === 'exam-code'");
  });

  it('sends VP records to the confirmation rejudge page instead of the record POST', () => {
    expect(source).to.include('function virtualRejudgeHref');
    expect(source).to.include('/contest/$'.concat('{encodeURIComponent(tid)}/virtual/rejudge?attemptId=$', '{encodeURIComponent(attemptId)}'));
    expect(source).to.include('action.kind === \'rejudge\' && !!vpHref');
    expect(source).to.include('action.kind === \'cancel\' && vpHref');
    expect(source).to.include('function VirtualRejudgeCard');
    expect(source).to.include('canRejudgeVirtual && vpHref');
    expect(source).not.to.include('window.location.href = `/record/');
    expect(handler).to.include('canRejudgeVirtual: Boolean(');
    expect(handler).to.include('canManageVirtualContest(this.user, tdoc)');
    expect(handler).to.include('canManageVirtualContest(this.user, this.tdoc)');
    expect(handler).not.to.match(/async GET\(/);
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('preserves /d/:domainId/ prefix in virtual contest rejudge links on RecordsPage and RecordDetailPage (T04-D03)', () => {
    class MockSocket {
      send = vi.fn();
      close() {}
    }
    vi.stubGlobal('WebSocket', MockSocket);
    window.history.replaceState(null, '', '/d/cs2026/record');
    const tid = '64b8000000000000000000c1';
    const rid = '656f10000000000000000001';
    const expectedHref = `/d/cs2026/contest/${tid}/virtual/rejudge?attemptId=att-1`;

    const listBoot: KryptonBootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      locale: 'zh_CN',
      theme: 'light',
      generatedAt: '2026-12-30T00:00:00.000Z',
      user: { id: 7, name: 'admin', signedIn: true } as KryptonBootstrap['user'],
      domain: { id: 'cs2026', name: 'CS2026', bulletin: '', avatar: '' },
      urls: { records: '/d/cs2026/record', recordDetail: '/d/cs2026/record/__RID__', problemDetail: '/d/cs2026/p/__PID__' } as KryptonBootstrap['urls'],
      udict: {},
      page: {
        templateName: 'record_main.html',
        data: {
          page: 1,
          pageSize: 20,
          virtual: true,
          canRejudgeVirtual: true,
          rdocs: [{ _id: rid, pid: 10, uid: 7, lang: 'cc', score: 100, status: 1, virtualAttemptId: 'att-1', sourceContestId: tid }],
        },
      },
    };
    const listView = render(
      createElement(BootstrapProvider, { bootstrap: listBoot }, createElement(RecordsPage)),
    );
    expect(screen.getByRole('link', { name: '确认重测' })).toHaveAttribute('href', expectedHref);
    listView.unmount();

    window.history.replaceState(null, '', `/d/cs2026/record/${rid}?tid=${tid}&virtual=1`);
    const detailBoot: KryptonBootstrap = {
      ...listBoot,
      page: {
        templateName: 'record_detail.html',
        data: {
          rev: 'rev-1',
          virtual: true,
          canRejudgeVirtual: true,
          rdoc: { _id: rid, pid: 10, uid: 7, lang: 'cc', score: 100, status: 1, virtualAttemptId: 'att-1', sourceContestId: tid },
          pdoc: { pid: 'P10', title: 'A+B' },
        },
      },
    };
    const detailView = render(
      createElement(BootstrapProvider, { bootstrap: detailBoot }, createElement(RecordDetailPage)),
    );
    expect(screen.getByRole('link', { name: '前往确认重测' })).toHaveAttribute('href', expectedHref);
    detailView.unmount();
  });
});
