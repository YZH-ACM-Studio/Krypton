import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { CourseAssignDialog, saveCourseAssignment } from '@/pages/course/assign';
import { CoursePage } from '@/pages/course/list';
import type { CourseRecord } from '@/pages/course/types';

const COURSE_MANAGED = '64b7c3a2e4b0f96d1a2c3d01';
const COURSE_ENROLLED = '64b7c3a2e4b0f96d1a2c3d02';
const COURSE_OPEN = '64b7c3a2e4b0f96d1a2c3d03';

function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-29T00:00:00.000Z',
    user: {
      id: 7,
      name: 'teacher',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: { id: 'cs101', name: 'CS101', bulletin: '', avatar: '' },
    urls: { home: '/d/cs101/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'course_main.html', data },
  };
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('course list and assign domainPath preservation', () => {
  it('prefixes all links, forms, and pagination in CoursePage under /d/:domainId/', () => {
    window.history.replaceState(null, '', '/d/cs101/course');
    const tdocs: CourseRecord[] = [
      { docId: COURSE_MANAGED, title: '数据结构', owner: 7, dag: [] },
      { docId: COURSE_ENROLLED, title: '离散数学', owner: 8, dag: [] },
      { docId: COURSE_OPEN, title: '编译原理', owner: 9, dag: [] },
    ];
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          tdocs,
          tsdict: { [COURSE_ENROLLED]: { enroll: true } },
          managedIds: [COURSE_MANAGED],
          canCreate: true,
          canAssign: true,
          assignUsers: { 7: { _id: 7, uname: 'teacher', displayName: '张老师' } },
          q: '算法',
          page: 1,
          tpcount: 3,
          tcount: 3,
        })}
      >
        <CoursePage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '我的用户组' })).toHaveAttribute('href', '/d/cs101/user-groups');
    expect(screen.getByRole('link', { name: /新建课程/ })).toHaveAttribute('href', '/d/cs101/course/create');
    expect(screen.getByRole('search')).toHaveAttribute('action', '/d/cs101/course');
    expect(screen.getByRole('link', { name: /数据结构/ })).toHaveAttribute('href', `/d/cs101/course/${COURSE_MANAGED}`);
    expect(screen.getByRole('link', { name: /编辑/ })).toHaveAttribute('href', `/d/cs101/course/${COURSE_MANAGED}/edit`);
    expect(screen.getByRole('link', { name: /离散数学/ })).toHaveAttribute('href', `/d/cs101/course/${COURSE_ENROLLED}`);
    expect(screen.getByRole('link', { name: /编译原理/ })).toHaveAttribute('href', `/d/cs101/course/${COURSE_OPEN}`);
    expect(screen.getByRole('link', { name: '下一页' })).toHaveAttribute(
      'href',
      '/d/cs101/course?q=%E7%AE%97%E6%B3%95&page=2',
    );
  });

  it('prefixes clear-search link in empty CoursePage under /d/:domainId/', () => {
    window.history.replaceState(null, '', '/d/cs101/course?q=none');
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          tdocs: [],
          tsdict: {},
          managedIds: [],
          canCreate: false,
          q: 'none',
          page: 1,
          tpcount: 1,
          tcount: 0,
        })}
      >
        <CoursePage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '清除搜索' })).toHaveAttribute('href', '/d/cs101/course');
  });

  it('prefixes CourseAssignDialog and saveCourseAssignment POST target under /d/:domainId/', async () => {
    window.history.replaceState(null, '', '/d/cs101/course');
    const savedLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...savedLocation, pathname: '/d/cs101/course', reload: vi.fn() },
    });

    const postedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        postedUrls.push(typeof input === 'string' ? input : input.toString());
        return new Response(
          JSON.stringify({
            ok: true,
            expectedOwner: 7,
            owner: { _id: 7, uname: 'teacher', displayName: '张老师' },
            maintainers: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    try {
      const user = userEvent.setup();
      render(
        <CourseAssignDialog
          open
          onOpenChange={vi.fn()}
          domainId="cs101"
          course={{ docId: COURSE_MANAGED, title: '数据结构', owner: 7, maintainer: [] }}
          users={{ 7: { _id: 7, uname: 'teacher', displayName: '张老师' } }}
        />,
      );

      const dialog = screen.getByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: '保存分配' }));
      await waitFor(() => expect(postedUrls).toHaveLength(1));
      expect(postedUrls[0]).toBe(`/d/cs101/course/${COURSE_MANAGED}/edit`);

      await saveCourseAssignment(`/course/${COURSE_OPEN}/edit`, 7, { _id: 7 }, []);
      expect(postedUrls[1]).toBe(`/d/cs101/course/${COURSE_OPEN}/edit`);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: savedLocation });
    }
  });
});
