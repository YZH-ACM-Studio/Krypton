import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { AdminTasksListPage } from '../src/pages/admin-tasks/index.tsx';
import { TaskCenterPage } from '../src/pages/tasks/index.tsx';

function renderPage(admin: boolean, canManage = true) {
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-12T00:00:00.000Z',
    user: { id: 7, name: 'user', signedIn: true, priv: 0 } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {} as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: admin ? 'admin_tasks.html' : 'tasks_center.html',
      data: {
        tasks: [],
        assignmentMap: {},
        q: 'C++ & PAT',
        tagOptions: ['算法', '入门'],
        tag: '算法',
        page: 2,
        pageCount: 3,
        count: 54,
        canManage,
        showInactive: !admin && canManage,
      },
    },
  };
  render(
    <BootstrapProvider bootstrap={bootstrap}>
      {admin ? <AdminTasksListPage /> : <TaskCenterPage />}
    </BootstrapProvider>,
  );
}

function query(name: string) {
  const path = screen.getByRole('link', { name }).getAttribute('href');
  expect(path).toMatch(/^\?/);
  return Object.fromEntries(new URLSearchParams(path ?? ''));
}

describe('task catalogue navigation', () => {
  it.each([false, true])('keeps search and tag across pages and resets the page when filtering (admin=%s)', (admin) => {
    renderPage(admin);
    const search = { q: 'C++ & PAT', ...(admin ? {} : { showInactive: 'true' }) };
    expect(query('下一页')).toEqual({ ...search, tag: '算法', page: '3' });
    expect(query('上一页')).toEqual({ ...search, tag: '算法', page: '1' });
    expect(query('入门')).toEqual({ ...search, tag: '入门' });
    expect(query('全部')).toEqual(search);
    const form = screen.getByRole('searchbox').closest('form');
    if (!form) throw new Error('Missing task search form');
    expect(Object.fromEntries(new FormData(form))).toEqual({ ...search, tag: '算法' });
  });

  it('hides inactive tasks from the student search controls', () => {
    renderPage(false, false);
    expect(screen.queryByRole('checkbox', { name: '显示已停用' })).toBeNull();
    expect(query('下一页')).not.toHaveProperty('showInactive');
  });
});
