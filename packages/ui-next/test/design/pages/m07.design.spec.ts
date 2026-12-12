import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fireEvent, render, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../../src/lib/bootstrap';
import {
  ContestBalloonPage, ContestClarificationPage, ContestManagePage,
  ContestPrintPage, ContestProblemListPage, ContestUserPage,
} from '../../../src/pages/contest-manage';
import { ContestManagementContext, type ContestManagementView } from '../../../src/pages/contest-management-context';
import { expectExplicitButtonVariants, expectGateClean } from '../helpers';

const files = ['src/pages/contest-manage.tsx', 'src/pages/contest-management-context.tsx'];
const contest = { docId: '66bf00000000000000000101', title: '秋季赛', rule: 'acm', pids: [1] };

function page(component: ComponentType, data: Record<string, unknown> = {}, view?: ContestManagementView) {
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton', siteName: 'Krypton OJ', locale: 'zh-CN', theme: 'light',
    generatedAt: '2026-10-04T00:00:00.000Z',
    user: { id: 2, name: 'teacher', signedIn: true, priv: 0 } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/', contests: '/contest', contestDetail: '/contest/__TID__',
      problemDetail: '/p/__PID__', recordDetail: '/record/__RID__', userDetail: '/user/__UID__',
    } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'contest_manage.html', data: { tdoc: contest, ...data } },
  };
  return createElement(BootstrapProvider, { bootstrap },
    createElement(ContestManagementContext.Provider, { value: view ?? null }, createElement(component)));
}

describe('m07 contest management', () => {
  it('门禁零违规', () => {
    expectGateClean(files);
  });

  it('按钮显式写 variant', () => {
    expectExplicitButtonVariants(files);
  });

  it.each([
    ['比赛管理', 'wide', 'acm', ContestManagePage],
    ['比赛题目', 'wide', 'acm', ContestProblemListPage],
    ['参赛选手', 'wide', 'acm', ContestUserPage],
    ['考生名单', 'wide', 'exam', ContestUserPage],
    ['气球分发', 'full', 'acm', ContestBalloonPage],
    ['答疑管理', 'wide', 'acm', ContestClarificationPage],
    ['打印服务', 'wide', 'acm', ContestPrintPage],
  ] as const)('%s 独立显示时使用 %s 宽度，只渲染一个页面和一个标题', (title, width, rule, component) => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(page(component, { tdoc: { ...contest, rule } }));
    expect(root.querySelectorAll('[data-slot="page"]')).toHaveLength(1);
    expect(root.querySelector('[data-slot="page"]')).toHaveAttribute('data-width', width);
    expect(root.querySelectorAll('[data-slot="page-header"]')).toHaveLength(1);
    expect(root.querySelectorAll('h1')).toHaveLength(1);
    expect(root.querySelector('[data-slot="page-header"] h1')).toHaveTextContent(title);
    expect(root.querySelector('[data-slot="workspace"]')).toBeNull();
  });

  it('教学工作台嵌入名单时沿用外层页面和标题', () => {
    const view: ContestManagementView = {
      tool: 'users', endpoint: '/contest/roster', data: { tdoc: contest, tsdocs: [{ uid: 7, attend: 1 }] },
      users: {}, submit: async () => { throw new Error('unexpected submit'); },
    };
    const { container } = render(page(ContestUserPage, {}, view));
    expect(container.querySelector('[data-slot="page"], [data-slot="page-header"], h1')).toBeNull();
    expect(within(container).getByText('参赛中')).toHaveAttribute('data-tone', 'success');
  });

  it.each([true, false])('比赛和补题状态按判定着色，记录链接可用 %s', (links) => {
    const pids = [1, 2, 3, 4];
    const snapshots = Object.fromEntries([1, 2, 20].map((status, i) => [
      i + 1, { status, phase: 'after', ...(links ? { rid: String(i + 1) } : {}) },
    ]));
    const { container } = render(page(ContestProblemListPage, {
      tdoc: { ...contest, pids }, canViewRecord: true, postContestPractice: { eligible: true },
      psdict: snapshots, personalPracticeStatusByPid: snapshots,
    }));
    const rows = container.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(4);
    for (const [i, tone] of ['success', 'danger', 'info', 'neutral'].entries()) {
      const badges = rows[i].querySelectorAll('[data-slot="badge"]');
      expect(badges).toHaveLength(2);
      for (const badge of badges) {
        expect(badge).toHaveAttribute('data-tone', tone);
        expect(badge.className).not.toMatch(/\b(?:emerald|rose|sky|green|amber|red|blue)-\d/);
        expect(Boolean(badge.closest('a'))).toBe(links && i < 3);
      }
    }
  });

  it('已送达的气球任务显示成功状态', () => {
    const { container } = render(page(ContestBalloonPage, { bdocs: [{ _id: 'b', uid: 7, pid: 1, sent: 2 }] }));
    fireEvent.click(within(container).getByRole('tab', { name: /已送达/ }));
    expect(container.querySelector('tbody [data-slot="badge"]')).toHaveTextContent('已送达');
    expect(container.querySelector('tbody [data-slot="badge"]')).toHaveAttribute('data-tone', 'success');
  });
});
