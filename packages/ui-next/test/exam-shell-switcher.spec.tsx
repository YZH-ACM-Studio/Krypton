import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExamContestShell, ExamDetailShell, ExamHomeShell } from '../src/components/layout/exam-shell.tsx';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { ContestWorkspaceContent } from '../src/pages/exam-mode/workspace.tsx';

const workspaceRoot = resolve(import.meta.dirname, '../../..');
const TID_1 = '64b8000000000000000000a1';
const TID_2 = '64b8000000000000000000a2';
const BASE_ISO = '2026-10-18T09:00:00.000Z';

let restoreLocation = () => {};

function setPathname(pathname: string): { assign: ReturnType<typeof vi.fn> } {
  const original = window.location;
  const assign = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...original,
      origin: 'http://localhost',
      pathname,
      search: '',
      href: `http://localhost${pathname}`,
      assign,
    },
  });
  restoreLocation = () => {
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  };
  return { assign };
}

function makeBootstrap(data: Record<string, unknown>, templateName = 'exam_contest.html'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    theme: 'light',
    generatedAt: BASE_ISO,
    locale: 'zh_CN',
    domain: { id: 'lab2', name: 'Lab2', bulletin: '', avatar: '' },
    user: {
      id: 42,
      name: 'stu42',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'student',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
    },
    udict: {},
    urls: { home: '/', problemDetail: '/p/__PID__' } as KryptonBootstrap['urls'],
    page: { templateName, data },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  restoreLocation();
  restoreLocation = () => {};
});

describe('exam-shell switcher and selector links (no exclusive hiding, select API switch, domainPath preserved)', () => {
  it('removes all exclusive hiding branches and hidden md:block switcher wrapper from exam-shell.tsx', () => {
    const src = readFileSync(resolve(workspaceRoot, 'packages/ui-next/src/components/layout/exam-shell.tsx'), 'utf8');
    expect(src).not.toMatch(/\bexclusive\b/);
    expect(src).not.toContain('hidden md:block');
  });

  it('omits redundant switcher in ExamHomeShell while keeping brand selector link', () => {
    setPathname('/d/lab2/exam-mode');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          examMode: {
            exclusive: true,
            switchContests: [{ id: TID_2, title: '另一场机考' }],
          },
        }, 'exam_mode_home.html')}
      >
        <ExamHomeShell>正文</ExamHomeShell>
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: 'Krypton 考试' })).toHaveAttribute('href', '/d/lab2/exam-mode');
    expect(screen.queryByRole('button', { name: '切换比赛' })).toBeNull();
  });

  it('switches contests via POST /api/exam-mode/select in client mode (bound, pending_approval, takeover_required, rejected) and keeps preview direct links', async () => {
    const loc = setPathname(`/d/lab2/exam-mode/${TID_1}`);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. bound -> navigates directly to domainPath(redirect)
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ ok: true, status: 'bound', tid: TID_2, redirect: `/exam-mode/${TID_2}` }),
    );
    const view1 = render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          tdoc: { title: '当前考试' },
          examMode: {
            tid: TID_1,
            section: 'overview',
            exclusive: true,
            switchContests: [{ id: TID_2, title: '另一场机考' }],
          },
        })}
      >
        <ExamContestShell>内容</ExamContestShell>
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: 'Krypton 考试' })).toHaveAttribute('href', '/d/lab2/exam-mode');
    const overviewLinks = screen.getAllByRole('link', { name: '概览' });
    expect(overviewLinks.every((el) => el.getAttribute('href') === `/d/lab2/exam-mode/${TID_1}`)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '切换比赛' }));
    expect(screen.getByRole('menuitem', { name: '考试入口' })).toHaveAttribute('href', '/d/lab2/exam-mode');
    const switchItem1 = screen.getByRole('menuitem', { name: '另一场机考' });
    expect(switchItem1.tagName).toBe('BUTTON');
    await act(async () => {
      fireEvent.click(switchItem1);
      await flushMicrotasks();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('/d/lab2/api/exam-mode/select');
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({ tid: TID_2 });
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode/${TID_2}`);
    view1.unmount();

    // 2. pending_approval -> redirects to selector with pendingRequestId + pendingTid
    loc.assign.mockReset();
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ ok: true, status: 'pending_approval', requestId: 'req-switch-1', tid: TID_2 }),
    );
    const view2 = render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          examMode: {
            tid: TID_1,
            exclusive: true,
            switchContests: [{ id: TID_2, title: '需审批机考' }],
          },
        })}
      >
        <ExamDetailShell section="overview" onSectionChange={() => {}}>详情</ExamDetailShell>
      </BootstrapProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '切换比赛' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: '需审批机考' }));
      await flushMicrotasks();
    });
    expect(loc.assign).toHaveBeenCalledWith(`/d/lab2/exam-mode?pendingRequestId=req-switch-1&pendingTid=${TID_2}`);
    view2.unmount();

    // 3. takeover_required -> redirects to selector without leaking takeoverSessionId in URL
    loc.assign.mockReset();
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        ok: true,
        status: 'takeover_required',
        previousMachineId: 'PC-09',
        takeoverSessionId: 'secret-sess-id',
        tid: TID_2,
      }),
    );
    const view3 = render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          examMode: {
            tid: TID_1,
            switchContests: [{ id: TID_2, title: '需接管机考' }],
          },
        })}
      >
        <ExamDetailShell section="overview" onSectionChange={() => {}}>详情</ExamDetailShell>
      </BootstrapProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '切换比赛' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: '需接管机考' }));
      await flushMicrotasks();
    });
    expect(loc.assign).toHaveBeenCalledWith('/d/lab2/exam-mode');
    view3.unmount();

    // 4. rejected -> stays on current page and displays Chinese error toast
    loc.assign.mockReset();
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ ok: false, status: 'rejected', reason: 'switch_endpoint_ineligible', message: 'Endpoint rejected' }, 403),
    );
    const view4 = render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          examMode: {
            tid: TID_1,
            switchContests: [{ id: TID_2, title: '不可切机考' }],
          },
        })}
      >
        <ExamDetailShell section="overview" onSectionChange={() => {}}>详情</ExamDetailShell>
      </BootstrapProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '切换比赛' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: '不可切机考' }));
      await flushMicrotasks();
    });
    expect(loc.assign).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('当前终端不符合本场考试准入或换机条件');
    view4.unmount();

    // 5. Admin previewMode keeps direct <a href> links without calling select API
    fetchSpy.mockReset();
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          previewMode: true,
          examMode: {
            tid: TID_1,
            previewMode: true,
            switchContests: [{ id: TID_2, title: '预览机考' }],
          },
        })}
      >
        <ExamDetailShell section="overview" onSectionChange={() => {}}>详情</ExamDetailShell>
      </BootstrapProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '切换比赛' }));
    expect(screen.getByRole('menuitem', { name: '预览机考' })).toHaveAttribute('href', `/d/lab2/exam-mode/${TID_2}`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses root /exam-mode paths on host domains without prefixing /d/', () => {
    setPathname(`/exam-mode/${TID_1}`);
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          previewMode: true,
          examMode: {
            tid: TID_1,
            previewMode: true,
            exclusive: true,
            switchContests: [{ id: TID_2, title: '主域考试' }],
          },
        })}
      >
        <ExamDetailShell section="overview" onSectionChange={() => {}}>正文</ExamDetailShell>
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: 'Krypton 考试' })).toHaveAttribute('href', '/exam-mode');
    fireEvent.click(screen.getByRole('button', { name: '切换比赛' }));
    expect(screen.getByRole('menuitem', { name: '主域考试' })).toHaveAttribute('href', `/exam-mode/${TID_2}`);
    expect(screen.getByRole('menuitem', { name: '考试入口' })).toHaveAttribute('href', '/exam-mode');
  });

  it('renders a return-to-selector link in ContestWorkspaceContent with domainPath preservation even when ended or obscured', () => {
    setPathname(`/d/lab2/exam-mode/${TID_1}`);
    const endedView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          tdoc: {
            docId: TID_1,
            title: '编程工作台',
            rule: 'acm',
            beginAt: '2026-10-18T06:00:00.000Z',
            endAt: '2026-10-18T08:00:00.000Z',
            pids: [],
          },
          pdict: {},
          examMode: {
            enabled: true,
            urls: { selector: '/exam-mode' },
          },
        }, 'contest_workspace.html')}
      >
        <ContestWorkspaceContent />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: /返回考试入口/ })).toHaveAttribute('href', '/d/lab2/exam-mode');
    endedView.unmount();

    // Respects already-prefixed selector URL without double-prefixing
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          tdoc: {
            docId: TID_1,
            title: '候考工作台',
            rule: 'acm',
            beginAt: '2026-10-18T10:00:00.000Z',
            endAt: '2026-10-18T12:00:00.000Z',
            pids: [1001],
          },
          pdict: { 1001: { docId: 1001, title: '题目一' } },
          examMode: {
            enabled: true,
            urls: { selector: '/d/lab2/exam-mode' },
            examControl: {
              domainId: 'lab2',
              tid: TID_1,
              serverNow: BASE_ISO,
              controlVersion: 1,
              paused: true,
              pausedAt: BASE_ISO,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null },
              entryStage: 'entered_not_started',
              roundId: null,
              roundNo: null,
              roundState: null,
              closeReason: null,
              startedAt: null,
              contestEndAt: '2026-10-18T12:00:00.000Z',
              baseDeadlineAt: null,
              effectiveDeadlineAt: null,
              paperVersion: null,
              supplementPids: [],
              canWrite: false,
              canStart: false,
              obscurePaper: true,
              earlyHandInAllowed: false,
              statusUrl: `/paper/${TID_1}/round/control-status`,
              blockReason: 'exam_control_paused',
            },
          },
        }, 'contest_workspace.html')}
      >
        <ContestWorkspaceContent />
      </BootstrapProvider>,
    );
    expect(screen.getByText('候考等待中')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /返回考试入口/ })).toHaveAttribute('href', '/d/lab2/exam-mode');
  });
});
