import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { PRIV } from '../src/lib/perms';
import { AdminStatsPage } from '../src/pages/admin-stats';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

function renderStats(pageDataOverrides: Record<string, unknown> = {}) {
  const bootstrap = {
    appName: 'Krypton', siteName: 'Krypton', locale: 'zh-CN', theme: 'light', generatedAt: '2026-11-02T00:00:00Z',
    user: { id: 2, name: 'admin', signedIn: true, priv: PRIV.PRIV_EDIT_SYSTEM },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' }, urls: {}, udict: {},
    page: { templateName: 'admin_stats.html', data: {
      view: 'homework', contests: [], homeworks: [{ docId: 'hw1', title: '链表作业' }], trainings: [],
      selectedContest: { docId: 'hw1', title: '链表作业', pids: [] }, selectedTraining: null, selectedUser: null,
      stats: null, problems: [], groups: [], userSearchResults: [], groupIds: [], groupMemberCount: null,
      q: '', range: 0, from: '2026-10-01', to: '2026-10-31', tag: '', maxTimeMs: 5000,
      ...pageDataOverrides,
    } },
  } as KryptonBootstrap;
  return render(<BootstrapProvider bootstrap={bootstrap}><AdminStatsPage /></BootstrapProvider>);
}

describe('statistics time and homework filters', () => {
  it('restores custom dates, preserves homework and dates in both forms and dimension links', () => {
    renderStats();
    const from = screen.getByLabelText('开始日期（北京时间）');
    expect(from).toHaveValue('2026-10-01');
    const form = from.closest('form')!;
    expect(new FormData(form).get('contestId')).toBe('hw1');
    expect(new FormData(form).get('view')).toBe('homework');
    expect(screen.getByLabelText('结束日期（含当天）')).toHaveValue('2026-10-31');
    const homework = screen.getByRole('combobox', { name: '选择作业' });
    expect(homework).toHaveTextContent('链表作业');
    expect(new FormData(homework.closest('form')!).get('from')).toBe('2026-10-01');
    expect(screen.getByRole('tab', { name: '大盘' })).toHaveAttribute('href', '/admin/stats?view=dashboard&range=0&from=2026-10-01&to=2026-10-31');
  });

  it('clears custom dates when a quick range is chosen', async () => {
    const user = userEvent.setup();
    renderStats();
    await user.click(screen.getByRole('combobox', { name: '统计时间' }));
    await user.click(screen.getByRole('option', { name: '近 7 天' }));
    const form = screen.getByRole('button', { name: '应用时间筛选' }).closest('form')!;
    const values = new FormData(form);
    expect(values.get('range')).toBe('7');
    expect(values.has('from')).toBe(false);
    expect(values.has('to')).toBe(false);
  });

  it('preserves /d/:domainId/ across all forms, view tabs, search links, and drill-down links', () => {
    window.history.replaceState(null, '', '/d/lab/admin/stats?view=user&q=alice');
    renderStats({
      view: 'user',
      q: 'alice',
      userSearchResults: [{ _id: 9, uname: 'alice' }],
      selectedUser: null,
      stats: null,
    });
    const forms = [...document.querySelectorAll('form')];
    expect(forms.length).toBeGreaterThanOrEqual(2);
    for (const form of forms) {
      expect(form.getAttribute('action')).toBe('/d/lab/admin/stats');
    }
    expect(screen.getByRole('tab', { name: '大盘' })).toHaveAttribute(
      'href',
      '/d/lab/admin/stats?view=dashboard&range=0&from=2026-10-01&to=2026-10-31',
    );
    expect(screen.getByRole('link', { name: /alice/ })).toHaveAttribute(
      'href',
      '/d/lab/admin/stats?view=user&uid=9&q=alice&range=0&from=2026-10-01&to=2026-10-31',
    );

    cleanup();
    renderStats({
      view: 'user',
      q: 'alice',
      userSearchResults: [{ _id: 9, uname: 'alice' }],
      selectedUser: { uid: 9, uname: 'alice' },
      stats: {
        total: 3,
        accepted: 2,
        activeDays: 1,
        byDay: [{ day: '2026-10-10', total: 3, accepted: 2 }],
        student: { studentId: 'S009', realName: '爱丽丝' },
        contests: [{ docId: 'c1', title: '期中测试' }],
        trainings: [{ docId: 't1', title: '基础训练' }],
      },
    });
    expect(screen.getByRole('link', { name: '查看用户主页' })).toHaveAttribute('href', '/d/lab/user/9');
    expect(screen.getByRole('link', { name: '期中测试' })).toHaveAttribute('href', '/d/lab/contest/c1');
    expect(screen.getByRole('link', { name: '基础训练' })).toHaveAttribute('href', '/d/lab/problem-sets/t1');

    cleanup();
    window.history.replaceState(null, '', '/d/lab/admin/stats?view=problem');
    renderStats({
      view: 'problem',
      stats: {
        selectedTag: '',
        difficulty: [{
          pid: 101,
          displayId: 'P101',
          title: 'A+B',
          total: 10,
          accepted: 5,
          wrongAnswer: 3,
          timeLimit: 1,
          compileError: 1,
          passRate: 0.5,
        }],
        errors: { wrongAnswer: 3, timeLimit: 1, compileError: 1 },
      },
    });
    expect(screen.getByRole('link', { name: 'P101 A+B' })).toHaveAttribute('href', '/d/lab/p/P101');
  });
});
