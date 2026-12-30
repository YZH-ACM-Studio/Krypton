import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { AnnouncementHomeBlock } from '../src/components/announcement-home-block';
import { AnnouncementPopover } from '../src/components/announcement-popover';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { domainPath } from '../src/lib/domain-path';
import { AdminAnnounceListPage } from '../src/pages/announcement/admin-list';
import { CategoryEditorDialog } from '../src/pages/announcement/category-editor-dialog';

const notice = {
  _id: 'message1', title: '本周上课时间', category: 'course', categoryName: '课程',
  categoryColor: 'blue', pin: true, publishAt: '2026-12-12T08:00:00Z',
};

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('preserves existing domains, host domains, and external URLs', () => {
  expect(domainPath('/teach')).toBe('/teach');
  window.history.replaceState(null, '', '/d/class-a/home');
  for (const path of ['/d/class-b/teach', 'https://example.org/home', '//example.org/home', '?page=2']) {
    expect(domainPath(path)).toBe(path);
  }
  expect(domainPath('/teach?q=test#calendar')).toBe('/d/class-a/teach?q=test#calendar');
});

it.each(['', '/d/class-a'])('reads the home and unread feeds in the page domain (%s)', async (prefix) => {
  window.history.replaceState(null, '', `${prefix}/`);
  const get = vi.fn(async () => Response.json({ count: 1, docs: [notice] }));
  vi.stubGlobal('fetch', get);
  const user = userEvent.setup();
  render(<><AnnouncementHomeBlock /><AnnouncementPopover signedIn /></>);
  await user.click(screen.getByRole('button', { name: '公告' }));
  expect(await screen.findByText(/条未读/)).toBeInTheDocument();
  expect(get).toHaveBeenCalledWith(`${prefix}/api/announce/homepage`, expect.anything());
  expect(get).toHaveBeenCalledWith(`${prefix}/api/announce/unread`, expect.anything());
  const links = screen.getAllByRole('link', { name: /本周上课时间/ });
  expect(links).toHaveLength(2);
  for (const link of links) expect(link).toHaveAttribute('href', `${prefix}/announce/message1`);
  for (const link of screen.getAllByRole('link', { name: /查看全部/ })) expect(link).toHaveAttribute('href', `${prefix}/announce`);
});

it.each([
  ['HTTP error', () => Response.json({ error: { message: 'failure' } }, { status: 500 })],
  ['non-JSON', () => new Response('<html>error</html>')],
  ['invalid list', () => Response.json({ count: 1, docs: [{}] })],
  ['missing count', () => Response.json({ docs: [] })],
  ['network error', () => { throw new TypeError('offline'); }],
] as const)('shows an error on %s and permits retry', async (_, fail) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const get = vi.fn(async () => Response.json({ count: 0, docs: [] })).mockImplementationOnce(async () => fail());
  vi.stubGlobal('fetch', get);
  const user = userEvent.setup();
  render(<AnnouncementPopover signedIn />);
  await user.click(screen.getByRole('button', { name: '公告' }));
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(screen.queryByText('没有未读公告')).toBeNull();
  await user.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('没有未读公告')).toBeInTheDocument();
  expect(get).toHaveBeenCalledTimes(2);
});

it('leaves unread messages alone for guests', () => {
  const get = vi.fn();
  vi.stubGlobal('fetch', get);
  render(<AnnouncementPopover signedIn={false} />);
  expect(get).not.toHaveBeenCalled();
});

it('submits hidden category key when editing an existing disabled-key category (#25:T08-A3)', () => {
  render(
    <CategoryEditorDialog
      category={{
        _id: 'cat-1',
        key: 'announcement',
        name: '公告',
        color: 'blue',
        order: 10,
        hidden: false,
        builtin: true,
      }}
      onClose={() => {}}
    />,
  );
  const keyInput = screen.getByLabelText(/Key/) as HTMLInputElement;
  expect(keyInput.disabled).toBe(true);
  const form = keyInput.closest('form') as HTMLFormElement;
  expect(form).not.toBeNull();
  expect(new FormData(form).get('key')).toBe('announcement');
});

it('hides drag and mutation controls on global announcement rows when canEditGlobal is false (#25:T08-A8)', () => {
  const bs: KryptonBootstrap = {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-12T08:00:00Z',
    user: {
      id: 7,
      name: 'domain-admin',
      mail: 'admin@example.com',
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
      canBrowseProblemBank: true,
      canTeach: false,
      canManageAnnouncements: true,
    },
    domain: { id: 'class-a', name: 'Class A', bulletin: '', avatar: '' },
    urls: {
      home: '/d/class-a/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/training',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/home/domain',
      messages: '/home/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/home/settings',
      security: '/home/security',
      files: '/home/files',
      records: '/record',
      domainDashboard: '/domain/dashboard',
      domainPermission: '/domain/permission',
      manage: '/manage',
      status: '/manage/status',
      problemDetail: '/p/__PID__',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
      trainingDetail: '/training/__TID__',
      discussionDetail: '/discuss/__DID__',
      discussionNode: '/discuss/node/__TYPE__/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: {
      templateName: 'admin_announce_list.html',
      data: {
        canEditGlobal: false,
        categories: [
          { _id: 'c1', key: 'announcement', name: '公告', color: 'blue', order: 10, hidden: false, builtin: true },
        ],
        docs: [
          {
            _id: 'g1',
            scope: 'global',
            domainId: 'system',
            owner: 2,
            title: '全站公告',
            content: '',
            category: 'announcement',
            hidden: false,
            pin: true,
            sortOrder: 1,
            publishAt: '2026-12-12T08:00:00Z',
            unpublishAt: null,
            views: 0,
            createdAt: '2026-12-12T08:00:00Z',
            updatedAt: '2026-12-12T08:00:00Z',
          },
          {
            _id: 'd1',
            scope: 'domain',
            domainId: 'class-a',
            owner: 7,
            title: '本域公告',
            content: '',
            category: 'announcement',
            hidden: false,
            pin: false,
            sortOrder: 2,
            publishAt: '2026-12-12T08:00:00Z',
            unpublishAt: null,
            views: 0,
            createdAt: '2026-12-12T08:00:00Z',
            updatedAt: '2026-12-12T08:00:00Z',
          },
        ],
      },
    },
  };

  render(
    <BootstrapProvider bootstrap={bs}>
      <AdminAnnounceListPage />
    </BootstrapProvider>,
  );

  const globalRow = screen.getByText('全站公告').closest('tr')!;
  const domainRow = screen.getByText('本域公告').closest('tr')!;
  expect(globalRow.getAttribute('draggable')).not.toBe('true');
  expect(within(globalRow).queryByRole('link', { name: '编辑' })).toBeNull();
  expect(within(globalRow).queryByRole('button', { name: '取消置顶' })).toBeNull();
  expect(within(globalRow).queryByRole('button', { name: '置顶' })).toBeNull();
  expect(within(globalRow).queryByRole('button', { name: '删除' })).toBeNull();

  expect(domainRow.getAttribute('draggable')).toBe('true');
  expect(within(domainRow).getByRole('link', { name: '编辑' })).toBeInTheDocument();
  expect(within(domainRow).getByRole('button', { name: '置顶' })).toBeInTheDocument();
  expect(within(domainRow).getByRole('button', { name: '删除' })).toBeInTheDocument();
});
