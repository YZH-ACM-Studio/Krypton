import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { AnnouncementHomeBlock } from '../src/components/announcement-home-block';
import { AnnouncementPopover } from '../src/components/announcement-popover';
import { domainPath } from '../src/lib/domain-path';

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
