import { createElement } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { UserDetailPage } from '../src/pages/user';
import { UserSolutionsPage } from '../src/pages/user-solutions';

vi.mock('@/components/ui/echart', () => ({ EChart: () => null }));
afterEach(cleanup);

const urls = {
  home: '/',
  problemDetail: '/p/__PID__',
  userDetail: '/user/__UID__',
} as KryptonBootstrap['urls'];

function renderPage(templateName: string, data: Record<string, unknown>, Page: () => ReturnType<typeof UserDetailPage>) {
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton',
    siteName: 'Krypton',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-03T00:00:00Z',
    user: { id: 2, name: 'viewer', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls,
    udict: {},
    page: { templateName, data },
  };
  return render(createElement(BootstrapProvider, { bootstrap }, createElement(Page)));
}

function solution(id: string, pid: number, title: string) {
  return { _id: id, parentId: pid, title };
}

describe('user solution list', () => {
  it('keeps eight recent solutions on the profile and links to the full list', () => {
    const psdocs = Array.from({ length: 9 }, (_, index) => solution(`s${index}`, 100 + index, `题解 ${index}`));
    renderPage('user_detail.html', {
      udoc: { _id: 1371, uname: 'student' },
      pdocs: [],
      profileStats: { nSubmit: 1, nAccept: 1, rp: 1, rank: 1 },
      psdocs,
      pdict: {},
    }, UserDetailPage);

    const all = screen.getByRole('link', { name: '全部题解' });
    expect(all.getAttribute('href')).toBe('/user/1371/solutions');
    expect(screen.getByText('题解 0')).toBeTruthy();
    expect(screen.getByText('题解 7')).toBeTruthy();
    expect(screen.queryByText('题解 8')).toBeNull();
  });

  it('lists every solution on the dedicated page and pages the rest', () => {
    renderPage('user_solutions.html', {
      udoc: { _id: 1371, uname: 'student' },
      psdocs: [solution('aaa', 3, '第一篇'), solution('bbb', 4, '第二篇')],
      pdict: { 3: { title: '题目三' } },
      page: 1,
      pageCount: 3,
      count: 42,
    }, UserSolutionsPage);

    expect(screen.getByText('题目三').closest('a')?.getAttribute('href')).toBe('/p/3/solution/aaa');
    expect(screen.getByText('第二篇').closest('a')?.getAttribute('href')).toBe('/p/4/solution/bbb');
    expect(screen.getByRole('link', { name: '2' }).getAttribute('href')).toBe('/user/1371/solutions?page=2');
    expect(screen.getAllByText('共 42 篇').length).toBeGreaterThan(0);
  });
});
