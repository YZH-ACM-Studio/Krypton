// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '../src/lib/bootstrap';
import { Dialog, DialogContent, DialogTitle } from '../src/components/ui/dialog';
import { TableAction } from '../src/components/ui/table-actions';
import { StudentRosterActions } from '../src/components/userbind/roster-admin-actions';
import { RankBoardGalleryPage } from '../src/pages/rankboard/gallery';
import { TeacherUserGroupDetailPage } from '../src/pages/userbind/teacher-groups';
import { CollectDetailPage, CollectListPage } from '../src/pages/collect';
import { ContestDetailPage } from '../src/pages/contests';
import { ContestWorkspaceContent } from '../src/pages/exam-mode/workspace';
import { StudentHomePage } from '../src/pages/home/student-home';
import { TaskCenterPage, TaskMyPage } from '../src/pages/tasks';
import { OverviewTab } from '../src/pages/teach/tabs/overview';
import { TeamBatchesPage } from '../src/pages/team-batches';
import type { TeachWorkbenchPayload } from '../src/pages/teach/model';

const NOW_ISO = '2026-10-21T06:32:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const BASE_URLS: KryptonUrls = {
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
  records: '/records',
  domainDashboard: '/domain',
  domainPermission: '/domain/permission',
  manage: '/manage',
  status: '/status',
  problemDetail: '/p/__PID__',
  contestDetail: '/contest/__TID__',
  homeworkDetail: '/homework/__TID__',
  trainingDetail: '/problem-sets/__TID__',
  discussionDetail: '/discuss/__DID__',
  discussionNode: '/discuss/node/__NID__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function makeBootstrap(
  templateName: string,
  data: unknown,
  options: { generatedAt?: string; signedIn?: boolean } = {},
): KryptonBootstrap {
  const user: KryptonUser = {
    id: 7,
    name: 'tester',
    mail: '',
    signedIn: options.signedIn !== false,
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
  };
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: options.generatedAt ?? NOW_ISO,
    user,
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: BASE_URLS,
    udict: {},
    page: { templateName, data },
  };
}

function spyFocusInListeners() {
  const addSpy = vi.spyOn(document, 'addEventListener');
  const removeSpy = vi.spyOn(document, 'removeEventListener');
  return {
    added: () => addSpy.mock.calls.filter(([type]) => type === 'focusin').length,
    removed: () => removeSpy.mock.calls.filter(([type]) => type === 'focusin').length,
    restore: () => {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    },
  };
}

function spyIntervals() {
  const setSpy = vi.spyOn(globalThis, 'setInterval');
  const clearSpy = vi.spyOn(globalThis, 'clearInterval');
  return {
    started: () => setSpy.mock.calls.length,
    cleared: () => clearSpy.mock.calls.length,
    restore: () => {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    },
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('perf-239 / perf-262 / perf-279: dialog singleton focusin & lazy mount', () => {
  it('mounts at most one document focusin listener across many closed dialogs and restores blurred outside focus', () => {
    const focusSpy = spyFocusInListeners();
    try {
      function ManyDialogs({ openIndex }: { openIndex: number | null }) {
        return (
          <>
            <button type="button">触发按钮</button>
            {Array.from({ length: 10 }, (_, index) => (
              <Dialog key={index} open={openIndex === index} onOpenChange={vi.fn()}>
                <DialogContent>
                  <DialogTitle>{`弹窗 ${index}`}</DialogTitle>
                  <button type="button">{`确定 ${index}`}</button>
                </DialogContent>
              </Dialog>
            ))}
          </>
        );
      }

      const view = render(<ManyDialogs openIndex={null} />);
      expect(focusSpy.added()).toBe(1);
      expect(focusSpy.removed()).toBe(0);

      const trigger = screen.getByRole('button', { name: '触发按钮' });
      trigger.focus();
      trigger.blur();
      expect(document.activeElement).toBe(document.body);

      view.rerender(<ManyDialogs openIndex={3} />);
      expect(screen.getByRole('dialog', { name: '弹窗 3' })).toBeInTheDocument();
      expect(focusSpy.added()).toBe(1);

      view.rerender(<ManyDialogs openIndex={null} />);
      expect(trigger).toHaveFocus();

      view.unmount();
      expect(focusSpy.removed()).toBe(1);
    } finally {
      focusSpy.restore();
    }
  });

  it('registers zero focusin listeners for unclicked TableAction, StudentRosterActions, RankBoardGalleryPage, and TeacherUserGroupDetailPage', async () => {
    const focusSpy = spyFocusInListeners();
    try {
      const tableView = render(
        <div>
          {Array.from({ length: 5 }, (_, index) => (
            <div key={index}>
              <TableAction formAction="/x" confirm={`确认 ${index}`}>
                {`操作 ${index}`}
              </TableAction>
              <StudentRosterActions
                student={{ _id: `s-${index}`, studentId: `2024000${index}`, realName: `学生${index}`, boundUserId: null }}
                returnTo="/admin/userbind"
              />
            </div>
          ))}
        </div>,
      );
      expect(focusSpy.added()).toBe(0);
      tableView.unmount();

      const galleryCards = Array.from({ length: 6 }, (_, index) => ({
        kind: 'ladder' as const,
        year: 2026,
        title: `奖项 ${index}`,
        typeKey: 'ladder',
        typeName: '天梯赛',
        team: `队 ${index}`,
        contest: 'c1',
        members: [{ personId: `p-${index}`, realName: '张三', studentId: '20240001', awardIndex: 0 }],
        imageUrls: [],
        coverIndex: 0,
        uploadTarget: { personId: `p-${index}`, awardIndex: 0 },
      }));

      const galleryView = render(
        <BootstrapProvider bootstrap={makeBootstrap('rankboard_gallery.html', { years: [{ year: 2026, ladder: galleryCards, icpc: [] }], canUpload: true })}>
          <RankBoardGalleryPage />
        </BootstrapProvider>,
      );
      expect(focusSpy.added()).toBe(0);
      galleryView.unmount();

      const members = Array.from({ length: 8 }, (_, index) => ({
        _id: `rec-${index}`,
        studentId: `2024000${index}`,
        realName: `成员${index}`,
        bound: true,
        deletable: true,
      }));
      const groupView = render(
        <BootstrapProvider
          bootstrap={makeBootstrap('teacher_user_group_detail.html', {
            group: { _id: 'g1', name: '一班', schoolId: 'sc1', schoolName: '民航大学', archived: false },
            members,
            candidates: [],
            q: '',
            importReport: null,
          })}
        >
          <TeacherUserGroupDetailPage />
        </BootstrapProvider>,
      );
      expect(focusSpy.added()).toBe(0);

      const user = userEvent.setup();
      await user.click(screen.getAllByRole('button', { name: '删除这条记录' })[0]);
      expect(screen.getByRole('dialog', { name: '删除学生记录' })).toBeInTheDocument();
      expect(focusSpy.added()).toBe(1);
      groupView.unmount();
      expect(focusSpy.removed()).toBe(1);
    } finally {
      focusSpy.restore();
    }
  });
});

describe('perf-244: collect list & detail timers', () => {
  it('registers zero timers when all collect requests are closed or archived', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const listView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('collect_main.html', {
          requests: [
            { _id: 'c1', title: '已归档实验', dueAt: new Date(NOW_MS - HOUR_MS).toISOString(), status: 'archived', submitted: false, filled: false, examLocked: false },
            { _id: 'c2', title: '已截止实验', dueAt: new Date(NOW_MS - 1000).toISOString(), status: 'published', submitted: false, filled: false, examLocked: false },
          ],
        })}
      >
        <CollectListPage />
      </BootstrapProvider>,
    );
    expect(vi.getTimerCount()).toBe(0);
    listView.unmount();

    const detailView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('collect_detail.html', {
          _id: 'c1',
          title: '已截止报告',
          description: '',
          dueAt: new Date(NOW_MS - HOUR_MS).toISOString(),
          status: 'closed',
          member: true,
          submitted: false,
          filled: false,
          examGate: { required: false, locked: false },
          maxFileBytes: 1024,
          maxTotalBytes: 2048,
          maxFiles: 2,
          slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1, nextAssignedName: 'a.pdf' }],
          currentFiles: [],
        })}
      >
        <CollectDetailPage />
      </BootstrapProvider>,
    );
    expect(vi.getTimerCount()).toBe(0);
    detailView.unmount();
  });

  it('stops all timers on CollectDetailPage once an active deadline passes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('collect_detail.html', {
          _id: 'c-open',
          title: '进行中报告',
          description: '',
          dueAt: new Date(NOW_MS + 3000).toISOString(),
          status: 'published',
          member: true,
          submitted: false,
          filled: false,
          examGate: { required: false, locked: false },
          maxFileBytes: 1024,
          maxTotalBytes: 2048,
          maxFiles: 2,
          slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1, nextAssignedName: 'a.pdf' }],
          currentFiles: [],
        })}
      >
        <CollectDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('即将截止')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(screen.getAllByText('收集已截止').length).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('transitions collect >24h countdown immediately past the 1d+1m boundary without a 1-minute lag', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const MINUTE_MS = 60_000;

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('collect_detail.html', {
          _id: 'c-1d1m',
          title: '跨天跨分报告',
          description: '',
          dueAt: new Date(NOW_MS + DAY_MS + MINUTE_MS + 5000).toISOString(),
          status: 'published',
          member: true,
          submitted: false,
          filled: false,
          examGate: { required: false, locked: false },
          maxFileBytes: 1024,
          maxTotalBytes: 2048,
          maxFiles: 2,
          slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1, nextAssignedName: 'a.pdf' }],
          currentFiles: [],
        })}
      >
        <CollectDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('1天 00:01')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(5001);
    });
    expect(screen.getByText('1天 00:00')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(MINUTE_MS);
    });
    expect(screen.getByText('23:59:59')).toBeInTheDocument();
  });
});

describe('perf-248: contest detail & useCountdown', () => {
  it('registers zero timers for an ended contest and clears interval when a running contest ends', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const endedView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('contest_detail.html', {
          tdoc: {
            docId: 'c-ended',
            title: '已结束校赛',
            rule: 'acm',
            beginAt: new Date(NOW_MS - 2 * HOUR_MS).toISOString(),
            endAt: new Date(NOW_MS - HOUR_MS).toISOString(),
          },
          pids: [],
        })}
      >
        <ContestDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('比赛已结束')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
    endedView.unmount();

    const intervals = spyIntervals();
    try {
      render(
        <BootstrapProvider
          bootstrap={makeBootstrap('contest_detail.html', {
            tdoc: {
              docId: 'c-run',
              title: '即将结束校赛',
              rule: 'acm',
              beginAt: new Date(NOW_MS - HOUR_MS).toISOString(),
              endAt: new Date(NOW_MS + 2000).toISOString(),
            },
            pids: [],
          })}
        >
          <ContestDetailPage />
        </BootstrapProvider>,
      );
      expect(screen.getByText('距离结束')).toBeInTheDocument();
      expect(intervals.started()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getByText('比赛已结束')).toBeInTheDocument();
      expect(intervals.cleared()).toBeGreaterThanOrEqual(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      intervals.restore();
    }
  });

  it('transitions to ended when time crosses endAt between render and effect mount', () => {
    vi.useFakeTimers();
    const endAtMs = NOW_MS + 1000;
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      // First few render calls observe endAtMs - 1 (running); effect mount observes endAtMs (ended).
      return calls <= 3 ? endAtMs - 1 : endAtMs;
    });

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('contest_detail.html', {
          tdoc: {
            docId: 'c-edge-mount',
            title: '挂载即结束校赛',
            rule: 'acm',
            beginAt: new Date(NOW_MS - HOUR_MS).toISOString(),
            endAt: new Date(endAtMs).toISOString(),
          },
          pids: [],
        })}
      >
        <ContestDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('比赛已结束')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('perf-254: contest workspace phase boundary scheduling', () => {
  it('transitions not_started -> in_window -> ended with zero intervals and zero post-end timers', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const intervals = spyIntervals();
    try {
      render(
        <BootstrapProvider
          bootstrap={makeBootstrap('exam_mode_home.html', {
            tdoc: {
              docId: 'w1',
              title: '工作台比赛',
              rule: 'acm',
              beginAt: new Date(NOW_MS + 5000).toISOString(),
              endAt: new Date(NOW_MS + 10_000).toISOString(),
              pids: [101],
            },
            pdict: { 101: { docId: 101, title: '第一题' } },
          })}
        >
          <ContestWorkspaceContent />
        </BootstrapProvider>,
      );

      expect(intervals.started()).toBe(0);
      expect(screen.getByText('未开始')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getByText('进行中')).toBeInTheDocument();
      expect(intervals.started()).toBe(0);

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getByText('已结束')).toBeInTheDocument();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      intervals.restore();
    }
  });
});

describe('perf-256: student home zero idle timers', () => {
  it('mounts zero timers for signed-out guests and signed-in students with no active sets', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('view=home')) {
          return Promise.resolve(
            new Response(JSON.stringify({ view: 'home', rows: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url.includes('view=calendar')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                view: 'calendar',
                from: NOW_ISO,
                to: new Date(NOW_MS + 7 * DAY_MS).toISOString(),
                rows: [],
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ docs: [], rows: [], count: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }),
    );

    const guestView = render(
      <BootstrapProvider bootstrap={makeBootstrap('main.html', {}, { signedIn: false })}>
        <StudentHomePage />
      </BootstrapProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(0);
    guestView.unmount();

    const emptyStudentView = render(
      <BootstrapProvider bootstrap={makeBootstrap('main.html', {}, { signedIn: true })}>
        <StudentHomePage />
      </BootstrapProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(0);
    emptyStudentView.unmount();
  });

  it('transitions student home >24h countdown immediately past the 25h boundary without a 1-hour lag', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const dueIso = new Date(NOW_MS + 25 * HOUR_MS + 5000).toISOString();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('view=home')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                view: 'home',
                rows: [
                  {
                    kind: 'homework',
                    id: 'hw-25h',
                    flavor: 'homework',
                    title: '二十五小时作业',
                    href: '/homework/hw-25h',
                    beginAt: new Date(NOW_MS - HOUR_MS).toISOString(),
                    endAt: new Date(NOW_MS + 3 * DAY_MS).toISOString(),
                    dueAt: dueIso,
                    durationMinutes: null,
                    startAt: null,
                    personalEndAt: null,
                    attended: true,
                    clientRequired: false,
                    team: false,
                    problemCount: 4,
                    progress: { answered: 1 },
                    finalized: false,
                    done: false,
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        if (url.includes('view=calendar')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                view: 'calendar',
                from: NOW_ISO,
                to: new Date(NOW_MS + 7 * DAY_MS).toISOString(),
                rows: [],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ docs: [], rows: [], count: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }),
    );

    render(
      <BootstrapProvider bootstrap={makeBootstrap('main.html', {}, { signedIn: true })}>
        <StudentHomePage />
      </BootstrapProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('1 天 1 小时')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(5001);
    });
    expect(screen.getByText('1 天 0 小时')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(HOUR_MS);
    });
    expect(screen.getByText('23:59:59')).toBeInTheDocument();
  });
});

describe('perf-269: task center & my tasks timers', () => {
  it('registers zero timers for completed/cancelled assignments and zero intervals for >1 day countdowns', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const intervals = spyIntervals();
    try {
      const doneTask = {
        _id: 't1',
        domainId: 'system',
        title: '已完成任务',
        description: '',
        tags: [],
        graph: { nodes: [{ id: 'n1', type: 'task' as const, name: '点1' }], edges: [] },
        access: { type: 'public' as const },
        isActive: true,
        startDate: null,
        endDate: new Date(NOW_MS + 3600_000).toISOString(),
        claimStartAt: null,
        claimEndAt: null,
        maxAssignments: null,
        currentAssignments: 1,
        admissionMode: 'auto' as const,
        quota: null,
        createdAt: NOW_ISO,
        createdBy: 1,
      };
      const myView = render(
        <BootstrapProvider
          bootstrap={makeBootstrap('tasks_my.html', {
            assignments: [
              { _id: 'a1', taskId: 't1', userId: 7, assignedBy: 1, assignedAt: NOW_ISO, canCancel: false, status: 'completed', completedAt: NOW_ISO, progress: {}, progressUpdatedAt: null, note: '' },
              { _id: 'a2', taskId: 't1', userId: 7, assignedBy: 1, assignedAt: NOW_ISO, canCancel: false, status: 'cancelled', completedAt: null, progress: {}, progressUpdatedAt: null, note: '' },
            ],
            tasks: { t1: doneTask },
          })}
        >
          <TaskMyPage />
        </BootstrapProvider>,
      );
      expect(vi.getTimerCount()).toBe(0);
      myView.unmount();

      const centerView = render(
        <BootstrapProvider
          bootstrap={makeBootstrap('tasks_center.html', {
            tasks: [
              {
                ...doneTask,
                _id: 't2',
                title: '两天后截止认领',
                claimEndAt: new Date(NOW_MS + 2 * DAY_MS).toISOString(),
              },
            ],
            assignmentMap: {},
            q: '',
            tag: '',
            page: 1,
            pageCount: 1,
            total: 1,
            tagOptions: [],
          })}
        >
          <TaskCenterPage />
        </BootstrapProvider>,
      );
      expect(screen.getByText('认领截止倒计时')).toBeInTheDocument();
      expect(intervals.started()).toBe(0);
      centerView.unmount();
    } finally {
      intervals.restore();
    }
  });

  it('transitions task >24h countdown past 1d+1m without lag and flips TaskCenterPage claim badge on deadline', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const MINUTE_MS = 60_000;
    const baseTask = {
      domainId: 'system',
      description: '',
      tags: [],
      graph: { nodes: [{ id: 'n1', type: 'task' as const, name: '点1' }], edges: [] },
      access: { type: 'public' as const },
      isActive: true,
      startDate: null,
      endDate: null,
      claimStartAt: null,
      maxAssignments: null,
      currentAssignments: 0,
      admissionMode: 'auto' as const,
      quota: null,
      createdAt: NOW_ISO,
      createdBy: 1,
    };

    const longView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_center.html', {
          tasks: [
            {
              ...baseTask,
              _id: 't-1d1m',
              title: '跨分认领任务',
              claimEndAt: new Date(NOW_MS + DAY_MS + MINUTE_MS + 5000).toISOString(),
            },
          ],
          assignmentMap: {},
          q: '',
          tag: '',
          page: 1,
          pageCount: 1,
          total: 1,
          tagOptions: [],
        })}
      >
        <TaskCenterPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('1天 00:01')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(5001);
    });
    expect(screen.getByText('1天 00:00')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(MINUTE_MS);
    });
    expect(screen.getByText('23:59:59')).toBeInTheDocument();
    longView.unmount();

    vi.setSystemTime(NOW_MS);
    const deadlineView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_center.html', {
          tasks: [
            {
              ...baseTask,
              _id: 't-claim-end',
              title: '即将截止认领任务',
              claimEndAt: new Date(NOW_MS + 3000).toISOString(),
            },
          ],
          assignmentMap: {},
          q: '',
          tag: '',
          page: 1,
          pageCount: 1,
          total: 1,
          tagOptions: [],
        })}
      >
        <TaskCenterPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('可认领')).toBeInTheDocument();
    expect(screen.getByText('认领即将截止')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3001);
    });
    expect(screen.queryByText('可认领')).toBeNull();
    expect(screen.getByText('已截止')).toBeInTheDocument();
    expect(screen.getByText('认领已截止')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
    deadlineView.unmount();
  });
});

describe('perf-275 & perf-276: overview & team batches coarse clocks', () => {
  function overviewPayload(type: 'practice' | 'exam', endOffsetMs: number | null): TeachWorkbenchPayload {
    const beginAt = endOffsetMs === null ? null : new Date(NOW_MS - HOUR_MS).toISOString();
    const endAt = endOffsetMs === null ? null : new Date(NOW_MS + endOffsetMs).toISOString();
    return {
      container: {
        type,
        id: '64b7c3a2e4b0f96d1a2c3d11',
        rule: type === 'practice' ? 'problem_set' : 'exam',
        title: '测验',
        status: endOffsetMs !== null && endOffsetMs <= 0 ? 'ended' : 'running',
        beginAt,
        endAt,
        durationMinutes: null,
        penaltySince: null,
        lockAt: null,
        audience: { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null },
        owner: { uid: 7, name: '老师' },
        maintainers: [],
        createdAt: NOW_ISO,
        schoolShared: null,
        copiedFrom: null,
        examPassScore: type === 'exam' ? 60 : null,
        examAttemptLimit: type === 'exam' ? 1 : null,
        participationMode: 'individual',
        vigilEnabled: false,
        entryMode: 'open',
        links: {
          studentView: '/s',
          scoreboard: '/sb',
          manage: '/m',
          users: '/u',
          clarification: '/c',
          grading: null,
          teams: null,
          balloon: null,
          print: null,
          code: null,
          files: '/f',
          redemption: null,
        },
      },
      paper: { problems: [], stages: type === 'practice' ? [] : null, examPaperQuotas: null },
      stats: { participantCount: 0, startedCount: 0, finalizedCount: 0, submittedCount: 0, recordCount: 0, audienceCount: 0, problemStats: null },
      capabilities: { canDelete: true, canShare: true, canGrade: false, canManageTeamBatches: false, isSystemAdmin: false, canPin: false },
    };
  }

  it('registers zero timers for practice and ended exams in OverviewTab, and minute-only timer for active exams', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const intervals = spyIntervals();
    try {
      const practiceView = render(
        <BootstrapProvider bootstrap={makeBootstrap('teach_workbench.html', {})}>
          <OverviewTab payload={overviewPayload('practice', null)} onNavigateTab={vi.fn()} />
        </BootstrapProvider>,
      );
      expect(vi.getTimerCount()).toBe(0);
      practiceView.unmount();

      const endedView = render(
        <BootstrapProvider bootstrap={makeBootstrap('teach_workbench.html', {})}>
          <OverviewTab payload={overviewPayload('exam', -60_000)} onNavigateTab={vi.fn()} />
        </BootstrapProvider>,
      );
      expect(vi.getTimerCount()).toBe(0);
      endedView.unmount();

      const activeView = render(
        <BootstrapProvider bootstrap={makeBootstrap('teach_workbench.html', {})}>
          <OverviewTab payload={overviewPayload('exam', 90_000)} onNavigateTab={vi.fn()} />
        </BootstrapProvider>,
      );
      expect(intervals.started()).toBe(0);
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(120_000);
      });
      expect(screen.getByText('已结束')).toBeInTheDocument();
      expect(vi.getTimerCount()).toBe(0);
      activeView.unmount();
    } finally {
      intervals.restore();
    }
  });

  it('uses zero intervals in TeamBatchesPage', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const intervals = spyIntervals();
    try {
      render(
        <BootstrapProvider
          bootstrap={makeBootstrap('team_batches.html', {
            batches: [
              {
                batchId: '64b7c3a2e4b0f96d1a2c3d41',
                name: '校赛组队',
                status: 'open',
                revision: 1,
                createdAt: NOW_ISO,
                teamCount: 2,
                memberCount: 5,
                createdBy: 7,
                creatorName: '老师',
              },
            ],
            page: 1,
            pageCount: 1,
            capabilities: { canManage: true },
          })}
        >
          <TeamBatchesPage />
        </BootstrapProvider>,
      );
      expect(intervals.started()).toBe(0);
      expect(screen.getAllByText('10/21').length).toBeGreaterThan(0);
    } finally {
      intervals.restore();
    }
  });
});
