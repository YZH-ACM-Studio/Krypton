// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls } from '../src/lib/bootstrap';
import { DiscussionDetailPage } from '../src/pages/discussions';

const URLS: KryptonUrls = {
  home: '/',
  problems: '/p',
  contests: '/contest',
  homework: '/homework',
  training: '/problem-sets',
  ranking: '/ranking',
  discussions: '/discuss',
  domains: '/domains',
  messages: '/messages',
  login: '/login',
  register: '/register',
  logout: '/logout',
  settings: '/settings',
  security: '/security',
  files: '/files',
  records: '/record',
  domainDashboard: '/domain/dashboard',
  domainPermission: '/domain/permission',
  manage: '/manage',
  status: '/status',
  problemDetail: '/p/__PID__',
  contestDetail: '/contest/__TID__',
  homeworkDetail: '/homework/__TID__',
  trainingDetail: '/problem-sets/__TID__',
  discussionDetail: '/discuss/__DID__',
  discussionNode: '/discuss/__TYPE__/__NAME__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-21T06:32:00.000Z',
    user: {
      id: 7,
      name: 'student',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: URLS,
    udict: {
      2: { _id: 2, uname: 'Alice' },
      3: { _id: 3, uname: 'Bob' },
    },
    page: { templateName: 'discussion_detail.html', data },
  };
}

describe('discussion detail inline history viewer (#25:T08-A7)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.replaceState(null, '', '/discuss/64b8000000000000000000d1');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('fetches /raw?all=1 with Accept: application/json for OP and reply history instead of ?history=1 links', async () => {
    const user = userEvent.setup();
    const fetchCalls: Array<{ url: string; accept: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, accept: headers.get('Accept') });
      return new Response(
        JSON.stringify({
          history: [
            {
              uid: url.includes('64b8000000000000000000r1') ? 3 : 2,
              time: '2026-10-20T10:00:00.000Z',
              content: url.includes('64b8000000000000000000r1') ? '回复历史版本正文' : '楼主历史版本正文',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const { container } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          ddoc: { _id: '64b8000000000000000000d1', docId: '64b8000000000000000000d1', title: '历史测试', content: '当前正文', owner: 2 },
          drdocs: [{ _id: '64b8000000000000000000r1', owner: 3, content: '当前回复', reply: [] }],
          drcount: 1,
          page: 1,
          pcount: 1,
          permissions: {},
        })}
      >
        <DiscussionDetailPage />
      </BootstrapProvider>,
    );

    // No broken ?history=1 anchors anywhere
    const anchors = [...container.querySelectorAll('a')];
    for (const a of anchors) {
      expect(a.getAttribute('href') || '').not.toContain('history=1');
    }

    const historyTriggers = screen.getAllByRole('button', { name: /历史/ });
    expect(historyTriggers).toHaveLength(2);

    await user.click(historyTriggers[0]);
    await waitFor(() => {
      expect(fetchCalls[0]?.url).toBe('/discuss/64b8000000000000000000d1/raw?all=1');
      expect(fetchCalls[0]?.accept).toContain('application/json');
      expect(screen.getByText('楼主历史版本正文')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: '关闭' }));
    await user.click(historyTriggers[1]);
    await waitFor(() => {
      expect(fetchCalls[1]?.url).toBe('/discuss/64b8000000000000000000d1/64b8000000000000000000r1/raw?all=1');
      expect(fetchCalls[1]?.accept).toContain('application/json');
      expect(screen.getByText('回复历史版本正文')).toBeInTheDocument();
    });
  });

  it('keeps history triggers hidden in examMode', () => {
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          ddoc: { _id: '64b8000000000000000000d1', docId: '64b8000000000000000000d1', title: '考场讨论', content: '正文', owner: 2 },
          drdocs: [{ _id: '64b8000000000000000000r1', owner: 3, content: '回复', reply: [] }],
          drcount: 1,
          page: 1,
          pcount: 1,
          permissions: {},
          examMode: { enabled: true, urls: { discussion: '/exam-mode/1/discussion', discussionDetail: '/exam-mode/1/discussion/__DID__' } },
        })}
      >
        <DiscussionDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('button', { name: /历史/ })).toBeNull();
  });
});
