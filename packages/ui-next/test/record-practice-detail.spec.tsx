import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { RecordDetailPage } from '../src/pages/records';

const RID = '507f1f77bcf86cd799439099';

function renderPracticeRecord(overrides: {
  pdoc?: Record<string, unknown>;
  rdoc?: Record<string, unknown>;
  langs?: Record<string, { display: string }>;
}) {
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
        postContestPracticeRecordAccess: true,
        practiceTid: '64b8000000000000000000a1',
        langs: overrides.langs ?? { 'cc.cc17': { display: 'C++17' } },
        pdoc: {
          title: '填空练习',
          problemKind: 'program_fill',
          config: { type: 'program_fill', mode: 'text', maxScore: 50 },
          ...overrides.pdoc,
        },
        rdoc: {
          _id: RID,
          pid: 1001,
          uid: 7,
          status: 1,
          score: 50,
          lang: '_',
          judgeAt: '2026-11-10T01:02:03.000Z',
          testCases: [
            { id: 1, subtaskId: 1, status: 1, score: 25, time: 0, memory: 0 },
            { id: 2, subtaskId: 2, status: 1, score: 25, time: 0, memory: 0 },
          ],
          ...overrides.rdoc,
        },
        udoc: { _id: 7, uname: 'student' },
      },
    },
  };
  return render(
    <BootstrapProvider bootstrap={bootstrap}>
      <RecordDetailPage />
    </BootstrapProvider>,
  );
}

describe('practice record detail feedback', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows text-match blank labels, full raw score green tone, language name, and judgeAt timestamp', async () => {
    const user = userEvent.setup();
    renderPracticeRecord({});

    expect(screen.getByText('第 1 空')).toBeVisible();
    expect(screen.getByText('第 2 空')).toBeVisible();
    const scoreText = screen.getAllByText('50').find((node) => node.className.includes('text-success-fg'));
    expect(scoreText).toBeDefined();

    await user.click(screen.getByRole('tab', { name: '概览' }));
    const panels = screen.getAllByRole('tabpanel');
    const overview = panels[panels.length - 1];
    expect(within(overview).getByText('文本比对')).toBeVisible();
    const judgeBlock = within(overview).getByText('评测时间').parentElement;
    if (!judgeBlock) throw new TypeError('missing judgeAt block');
    expect(within(judgeBlock).getByText(/\d{2}:\d{2}/)).toBeVisible();
    expect(within(judgeBlock).queryByText('—')).toBeNull();
  });

  it('resolves language labels from langs on compiled practice submissions', async () => {
    const user = userEvent.setup();
    renderPracticeRecord({
      pdoc: { title: '编程补题', problemKind: 'programming', config: { type: 'programming', maxScore: 40 } },
      rdoc: {
        lang: 'cc.cc17',
        score: 40,
        testCases: [{ id: 1, subtaskId: 1, status: 1, score: 40, time: 18, memory: 1024 }],
      },
    });

    const fullScoreNode = screen.getAllByText('40').find((node) => node.className.includes('text-success-fg'));
    expect(fullScoreNode).toBeDefined();
    expect(screen.getByText('1-1')).toBeVisible();

    await user.click(screen.getByRole('tab', { name: '概览' }));
    const panels = screen.getAllByRole('tabpanel');
    const overview = panels[panels.length - 1];
    expect(within(overview).getByText('C++17')).toBeVisible();
  });
});
