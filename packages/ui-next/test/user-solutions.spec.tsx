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

function solution(id: string, pid: number, vote = 0) {
  return { _id: id, docId: id, parentId: pid, owner: 1371, vote };
}

describe('user solution list', () => {
  it('keeps eight recent solutions on the profile and links to the full list', () => {
    const psdocs = Array.from({ length: 9 }, (_, index) => solution(`s${index}`, 100 + index));
    const pdict = Object.fromEntries(psdocs.map((item, index) => [String(item.parentId), { title: `题目 ${index}` }]));
    renderPage('user_detail.html', {
      udoc: { _id: 1371, uname: 'student' },
      pdocs: [],
      profileStats: { nSubmit: 1, nAccept: 1, rp: 1, rank: 1 },
      psdocs,
      pdict,
    }, UserDetailPage);

    const all = screen.getByRole('link', { name: '全部题解' });
    expect(all.getAttribute('href')).toBe('/user/1371/solutions');
    expect(screen.getByText('题目 0')).toBeTruthy();
    expect(screen.getByText('题目 7')).toBeTruthy();
    expect(screen.queryByText('题目 8')).toBeNull();
  });

  it('lists every solution on the dedicated page with problem titles and pages the rest', () => {
    renderPage('user_solutions.html', {
      udoc: { _id: 1371, uname: 'student' },
      psdocs: [solution('aaa', 3, 5), solution('bbb', 4)],
      pdict: { 3: { pid: 'P5003', title: '题目三' }, 4: { title: '题目四' } },
      page: 1,
      pageCount: 3,
      count: 42,
    }, UserSolutionsPage);

    expect(screen.getByText('题目三').closest('a')?.getAttribute('href')).toBe('/p/3/solution/aaa');
    expect(screen.getByText('P5003')).toBeTruthy();
    expect(screen.getByText('5↑')).toBeTruthy();
    expect(screen.getByText('题目四').closest('a')?.getAttribute('href')).toBe('/p/4/solution/bbb');
    expect(screen.getByRole('link', { name: '2' }).getAttribute('href')).toBe('/user/1371/solutions?page=2');
    expect(screen.getAllByText('共 42 篇').length).toBeGreaterThan(0);
  });

  it('shows an empty state when no viewable solutions exist and rejects malformed counts', () => {
    renderPage('user_solutions.html', {
      udoc: { _id: 1371, uname: 'student' },
      psdocs: [],
      pdict: {},
      page: 1,
      pageCount: 0,
      count: 0,
    }, UserSolutionsPage);
    expect(screen.getByText('还没有题解')).toBeTruthy();

    expect(() => renderPage('user_solutions.html', {
      udoc: { _id: 1371, uname: 'student' },
      psdocs: [],
      pdict: {},
      page: 0,
      pageCount: 0,
      count: 0,
    }, UserSolutionsPage)).toThrow('user_solutions_page_invalid');
  });
});
