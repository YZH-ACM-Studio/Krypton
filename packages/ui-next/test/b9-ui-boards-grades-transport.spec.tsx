// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ContestReplayFrame, ProblemKind, TeachType } from '@hydrooj/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable, type Column } from '../src/components/ui/data-table';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import * as competitiveCompanion from '../src/lib/competitive-companion';
import { apiObject as sharedApiObject, postJson as sharedPostJson } from '../src/lib/exam-infra-api';
import {
  apiObject as classroomApiObject,
  postJson as classroomPostJson,
} from '../src/pages/exam-classroom/model';
import {
  apiObject as eventApiObject,
  postJson as eventPostJson,
} from '../src/pages/exam-event/model';
import { findWindowRange, PublicBoardPage } from '../src/pages/public-board';
import * as awardDisplay from '../src/pages/rankboard/award-display';
import type { TeachPaper, TeachWorkbenchPayload } from '../src/pages/teach/model';
import { GradesTab } from '../src/pages/teach/tabs/grades';
import { replayRowHeight, replayWindowRange, VirtualContestReplay } from '../src/pages/virtual-contest-replay';

function makeBootstrap(data: unknown = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-10-12T00:00:00Z',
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
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { records: '/record', home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'test.html', data },
  };
}

function classTokens(element: Element | null): string[] {
  return (element?.getAttribute('class') ?? '').split(/\s+/).filter((token) => token.length > 0);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('perf-063: PublicBoardPage isolation, deferred search, and virtualization', () => {
  function buildPublishedBoard(rowCount: number) {
    const columns = [
      { pid: 101, label: 'A', title: '签到题', maxScore: 10, nAccept: rowCount, nSubmit: rowCount + 5 },
      { pid: 102, label: 'B', title: '数据结构', maxScore: 20, nAccept: 50, nSubmit: 120 },
      { pid: 103, label: 'C', title: '动态规划', maxScore: 30, nAccept: 10, nSubmit: 80 },
    ];
    const rows = Array.from({ length: rowCount }, (_, index) => {
      const uid = index + 1;
      const award: 0 | 1 | 2 | 3 = uid <= 15 ? 1 : uid <= 45 ? 2 : uid <= 90 ? 3 : 0;
      return {
        uid,
        rank: uid,
        place: uid,
        score: Math.max(10, 60 - Math.floor(index / 10)),
        passed: uid <= 20 ? 3 : 1,
        seconds: 300 + uid * 15,
        ak: uid === 1,
        award,
        lucky: uid === 7 ? ('big' as const) : null,
        cells: [
          { score: 10, seconds: 100 + uid, full: true, firstBlood: uid === 1 },
          uid <= 50 ? { score: 20, seconds: 400 + uid, full: true, firstBlood: uid === 2 } : null,
          uid <= 10 ? { score: 30, seconds: 1200 + uid, full: true, firstBlood: uid === 1 } : null,
        ],
        uname: `contestant_${uid}`,
        studentId: `2503${String(uid).padStart(4, '0')}`,
        realName: `选手${uid}`,
        college: '计算机学院',
        major: '软件工程',
      };
    });
    return {
      board: {
        overline: 'CAUC · GPLT 2026',
        title: '2026 年校赛终榜',
        beginAt: '2026-10-11T10:20:00Z',
        endAt: '2026-10-11T13:20:00Z',
        problemCount: columns.length,
        published: true as const,
        maxScore: 60,
        entrants: rowCount,
      },
      columns,
      rows,
      awards: {
        denominator: rowCount,
        percents: [5, 10, 15],
        quotas: [15, 30, 45],
        counts: [15, 30, 45],
        minScores: [59, 56, 51],
      },
      lucky: { bigRanks: [7, 77, 177], yuan: { big: 50, small: 10 } },
    };
  }

  it('virtualizes large boards, supports scrolling and searching tail rows, and isolates RulesDialog state', () => {
    const rankMedalSpy = vi.spyOn(awardDisplay, 'rankMedal');
    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap(buildPublishedBoard(300))}>
        <PublicBoardPage />
      </BootstrapProvider>,
    );

    const mountedDataRows = () => view.container.querySelectorAll('tbody tr[data-uid]');
    expect(mountedDataRows().length).toBeGreaterThan(0);
    expect(mountedDataRows().length).toBeLessThan(60);
    expect(view.container.querySelector('tbody tr[data-virtual-spacer="bottom"]')).not.toBeNull();
    expect(screen.getByText('选手1')).toBeInTheDocument();
    expect(screen.queryByText('选手250')).toBeNull();

    // Toggling the rules dialog must NOT re-render Board / BoardRowView.
    const callsBeforeDialog = rankMedalSpy.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '评奖规则' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(rankMedalSpy.mock.calls.length).toBe(callsBeforeDialog);

    const closeBtn = within(screen.getByRole('dialog')).getByRole('button', { name: /关闭|close/i });
    fireEvent.click(closeBtn);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rankMedalSpy.mock.calls.length).toBe(callsBeforeDialog);

    // Scrolling the scroll-area viewport mounts rows further down the board.
    const viewport = view.container.querySelector('[data-radix-scroll-area-viewport]');
    expect(viewport).not.toBeNull();
    if (viewport instanceof HTMLElement) {
      viewport.scrollTop = 10_000;
      fireEvent.scroll(viewport);
    }
    expect(view.container.querySelector('tbody tr[data-virtual-spacer="top"]')).not.toBeNull();
    expect(screen.queryByText('选手1')).toBeNull();
    expect(mountedDataRows().length).toBeLessThan(70);

    // Searching finds a row at the tail even when outside the current virtual window.
    const search = screen.getByRole('searchbox', { name: '搜索选手' });
    fireEvent.change(search, { target: { value: '25030299' } });
    expect(mountedDataRows().length).toBe(1);
    expect(screen.getByText('选手299')).toBeInTheDocument();
    expect(view.container.querySelector('tbody tr[data-virtual-spacer]')).toBeNull();

    // Clearing search restores the virtualized board from the top.
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByText('选手1')).toBeInTheDocument();
    expect(view.container.querySelector('tbody tr[data-virtual-spacer="bottom"]')).not.toBeNull();
  });

  it('clamps scrollTop in findWindowRange and keeps bottom rows mounted when showTime shrinks row height', () => {
    const compactOffsets = Array.from({ length: 301 }, (_, index) => index * 40);
    const clamped = findWindowRange(compactOffsets, 14_000, 768);
    expect(clamped.start).toBeGreaterThanOrEqual(0);
    expect(clamped.start).toBeLessThan(clamped.end);
    expect(clamped.end).toBe(300);

    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap(buildPublishedBoard(300))}>
        <PublicBoardPage />
      </BootstrapProvider>,
    );
    const viewport = view.container.querySelector('[data-radix-scroll-area-viewport]');
    expect(viewport).not.toBeNull();
    if (viewport instanceof HTMLElement) {
      viewport.scrollTop = 14_000;
      fireEvent.scroll(viewport);
    }
    expect(screen.getByText('选手300')).toBeInTheDocument();

    // Toggling 每题用时 off shrinks row height (48px -> 40px) while scrolled at the bottom.
    fireEvent.click(screen.getByRole('switch', { name: '每题用时' }));
    const mountedAfterToggle = view.container.querySelectorAll('tbody tr[data-uid]');
    expect(mountedAfterToggle.length).toBeGreaterThan(0);
    expect(screen.getByText('选手300')).toBeInTheDocument();
    if (viewport instanceof HTMLElement) {
      // 300 rows * 40px + 4 zone rows * 32px = 12,128px; maxScrollTop = 12,128 - 768 = 11,360.
      expect(viewport.scrollTop).toBeLessThanOrEqual(11_400);
    }
  });
});

describe('perf-077: DataTable column classNames and GradesTab CSS pinning + pagination + memoization', () => {
  it('applies optional headerClassName and cellClassName on DataTable desktop th/td and loading skeletons', () => {
    interface Item {
      id: string;
      name: string;
    }
    const columns: Column<Item>[] = [
      {
        key: 'name',
        header: '学生',
        cell: (row) => row.name,
        headerClassName: 'sticky left-0 z-30 bg-surface-sunken',
        cellClassName: 'sticky left-0 z-10 bg-surface group-hover:bg-surface-hover',
      },
      { key: 'id', header: '学号', cell: (row) => row.id },
    ];
    const view = render(
      <DataTable
        columns={columns}
        rows={[{ id: '1', name: '张三' }]}
        rowKey={(row) => row.id}
        mobile="scroll"
        stickyHeader
      />,
    );

    const th = screen.getByRole('columnheader', { name: '学生' });
    expect(classTokens(th)).toEqual(expect.arrayContaining(['sticky', 'left-0', 'top-0', 'z-30', 'bg-surface-sunken']));
    expect(classTokens(th)).not.toContain('z-20');
    const td = screen.getByRole('cell', { name: '张三' });
    expect(classTokens(td)).toEqual(expect.arrayContaining(['sticky', 'left-0', 'z-10', 'bg-surface', 'group-hover:bg-surface-hover']));

    view.rerender(
      <DataTable
        columns={columns}
        rows={[]}
        rowKey={(row) => row.id}
        mobile="scroll"
        stickyHeader
        loading
      />,
    );
    const skeletonFirstCell = view.container.querySelector('tbody tr td');
    expect(classTokens(skeletonFirstCell)).toEqual(expect.arrayContaining(['sticky', 'left-0', 'z-10', 'bg-surface']));
  });

  it('pins column 0 with pure CSS (no inline style.zIndex), paginates >100 rows, and keeps full matrixStat + CSV export', async () => {
    const EXAM_ID = '64b7c3a2e4b0f96d1a2c3d99';
    const TOTAL_STUDENTS = 250;
    const capturedBlobs: Blob[] = [];
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (object: Blob | MediaSource) => {
      if (object instanceof Blob) capturedBlobs.push(object);
      return `blob:test-${capturedBlobs.length}`;
    };
    URL.revokeObjectURL = () => undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    const participants = Array.from({ length: TOTAL_STUDENTS }, (_, index) => {
      const uid = index + 1;
      return {
        uid,
        uname: `stu_${uid}`,
        studentId: `2401${String(uid).padStart(4, '0')}`,
        realName: `学生${String(uid).padStart(3, '0')}`,
        groupIds: [uid <= 120 ? 'g1' : 'g2'],
        attended: true,
        startAt: '2026-10-24T06:00:00.000Z',
        finalizedAt: '2026-10-24T07:00:00.000Z',
        lastSubmitAt: '2026-10-24T07:00:00.000Z',
        late: false,
        problems: { 202: { submits: 1, late: false } },
      };
    });
    const boardRows: unknown[][] = [
      [
        { type: 'rank', value: '#' },
        { type: 'user', value: 'User' },
        { type: 'total_score', value: 'Total Score' },
        { type: 'problem', value: 'A', raw: 202 },
      ],
      ...participants.map((p, index) => {
        const score = index < 50 ? 10 : 0;
        return [
          { type: 'rank', value: String(index + 1) },
          { type: 'user', value: p.uname, raw: p.uid },
          { type: 'total_score', value: score },
          { type: 'record', value: String(score), score, hover: '' },
        ];
      }),
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://krypton.local');
        if (url.pathname.endsWith('/rapid-passes')) {
          return new Response(JSON.stringify({ rule: { enabled: false, minutes: 8, minProblems: 4 }, revision: 0, signals: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.pathname === `/teach/exam/${EXAM_ID}/participants`) {
          return new Response(
            JSON.stringify({
              participants,
              groups: [
                { id: 'g1', name: '计科 2401' },
                { id: 'g2', name: '计科 2402' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.pathname === `/contest/${EXAM_ID}/scoreboard`) {
          return new Response(JSON.stringify({ pdict: { 202: { nAccept: 50, nSubmit: 250 } }, rows: boardRows }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
      }),
    );

    const payload: TeachWorkbenchPayload = {
      container: {
        type: 'exam' as TeachType,
        id: EXAM_ID,
        rule: 'exam',
        title: '大班期末考',
        status: 'ended',
        beginAt: '2026-10-24T06:00:00.000Z',
        endAt: '2026-10-24T08:00:00.000Z',
        durationMinutes: null,
        penaltySince: null,
        lockAt: null,
        audience: { mode: 'groups', groupNames: ['计科 2401', '计科 2402'], schoolNames: [], boundStudentCount: TOTAL_STUDENTS },
        owner: { uid: 7, name: '王老师' },
        maintainers: [],
        createdAt: '2026-10-01T00:00:00.000Z',
        schoolShared: null,
        copiedFrom: null,
        examPassScore: null,
        examAttemptLimit: null,
        participationMode: 'individual',
        vigilEnabled: false,
        entryMode: 'open',
        links: {
          studentView: `/contest/${EXAM_ID}`,
          scoreboard: `/contest/${EXAM_ID}/scoreboard`,
          manage: `/contest/${EXAM_ID}/management`,
          users: null,
          clarification: null,
          grading: null,
          teams: null,
          balloon: null,
          print: null,
          code: null,
          files: `/contest/${EXAM_ID}/management`,
          redemption: null,
        },
      },
      paper: {
        problems: [
          {
            docId: 202,
            pid: 'P202',
            title: '单选题 1',
            kind: 'single' as ProblemKind,
            score: 10,
            hidden: false,
            mine: false,
            difficulty: null,
          },
        ],
        stages: null,
        examPaperQuotas: null,
      } as TeachPaper,
      stats: {
        participantCount: TOTAL_STUDENTS,
        startedCount: null,
        finalizedCount: null,
        submittedCount: null,
        recordCount: null,
        audienceCount: TOTAL_STUDENTS,
        problemStats: null,
      },
      capabilities: {
        canDelete: false,
        canShare: false,
        canGrade: false,
        canManageTeamBatches: false,
        isSystemAdmin: false,
        canPin: false,
      },
    };

    try {
      const user = userEvent.setup();
      const view = render(
        <BootstrapProvider bootstrap={makeBootstrap()}>
          <GradesTab payload={payload} onNavigateTab={() => undefined} />
        </BootstrapProvider>,
      );

      await screen.findByRole('cell', { name: /学生001/ });

      // Pure CSS sticky on column 0 without imperative inline style.zIndex from PinFirstColumn.
      const studentHeader = screen.getAllByRole('columnheader')[0];
      expect(classTokens(studentHeader)).toEqual(expect.arrayContaining(['sticky', 'left-0', 'z-30', 'bg-surface-sunken']));
      expect((studentHeader as HTMLElement).style.zIndex).toBe('');
      const firstBodyCell = view.container.querySelector('tbody tr td');
      expect(classTokens(firstBodyCell)).toEqual(expect.arrayContaining(['sticky', 'left-0', 'z-10', 'bg-surface', 'group-hover:bg-surface-hover']));
      expect((firstBodyCell as HTMLElement).style.zIndex).toBe('');

      // Paginated to 100 rows while header matrixStat and footer reflect ALL 250 students.
      expect(view.container.querySelectorAll('tbody tr')).toHaveLength(100);
      expect(screen.getByText('250 人')).toBeInTheDocument();
      expect(screen.getByText('第 1 / 3 页')).toBeInTheDocument();
      const problemHeader = screen.getByRole('columnheader', { name: /2-1~2-1/ });
      expect(problemHeader.textContent).toContain('满分 50/250 人 \u00B7 均 2.0');

      // CSV export still includes all 250 students, not only the 100 on page 1.
      await user.click(screen.getByRole('button', { name: '导出 CSV' }));
      expect(capturedBlobs.length).toBeGreaterThan(0);
      const csvText = await capturedBlobs[capturedBlobs.length - 1].text();
      expect(csvText.trim().split('\n')).toHaveLength(TOTAL_STUDENTS + 1);
      expect(csvText).toContain('24010250');

      // Navigate to page 2.
      await user.click(screen.getByRole('button', { name: '下一页' }));
      expect(screen.getByText('第 2 / 3 页')).toBeInTheDocument();
      expect(screen.getByRole('cell', { name: /学生101/ })).toBeInTheDocument();
      expect(screen.queryByRole('cell', { name: /学生001/ })).toBeNull();

      // Searching resets pagination and matches across all 250 students.
      const search = screen.getByPlaceholderText('学号或姓名');
      await user.type(search, '学生245');
      expect(view.container.querySelectorAll('tbody tr')).toHaveLength(1);
      expect(screen.getByRole('cell', { name: /学生245/ })).toBeInTheDocument();
      expect(screen.getByText('1 人')).toBeInTheDocument();
      expect(screen.queryByText(/第 \d+ \/ \d+ 页/)).toBeNull();
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });
});

describe('perf-087: VirtualContestReplay memoized table, decoupled visibilitychange, and virtualization', () => {
  function buildLargeReplayFrame(rowCount: number, atMs: number, score = 2): ContestReplayFrame {
    const durationMs = 3 * 3600_000;
    const availableMs = 21 * 60_000;
    return {
      rule: 'acm',
      durationMs,
      availableMs,
      atMs: Math.min(atMs, availableMs),
      ended: false,
      frozen: false,
      incomplete: 0,
      hideTotals: false,
      pids: [11, 12, 13, 14],
      rows: Array.from({ length: rowCount }, (_, index) => ({
        uid: index + 1,
        name: `选手${index + 1}`,
        source: index === 0 ? 'self' : 'official',
        rank: index + 1,
        score,
        seconds: 120 + index * 30,
        cells: ['+', index % 2 === 0 ? '+' : null, null, null],
      })),
    };
  }

  it('skips ReplayBoardTable re-renders and visibilitychange churn while scrubbing slider, and virtualizes large boards', async () => {
    vi.useFakeTimers();
    const path = '/d/school/contest/large/virtual/replay';
    const asked: Array<number | null> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof URL ? input : new URL(String(input), 'http://krypton.local');
      const raw = url.searchParams.get('at');
      const at = raw === null ? null : Number(raw);
      asked.push(at);
      return new Response(JSON.stringify({ replay: buildLargeReplayFrame(350, at ?? 21 * 60_000, at === null ? 2 : 5) }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const addListenerSpy = vi.spyOn(document, 'addEventListener');
    const removeListenerSpy = vi.spyOn(document, 'removeEventListener');
    const problemLetterSpy = vi.spyOn(competitiveCompanion, 'contestProblemLetter');

    const countVisibility = (spy: typeof addListenerSpy) =>
      spy.mock.calls.filter(([eventName]) => eventName === 'visibilitychange').length;

    const view = render(<VirtualContestReplay url={path} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(asked).toEqual([null]);
    expect(countVisibility(addListenerSpy)).toBe(1);
    expect(countVisibility(removeListenerSpy)).toBe(0);

    // Table is virtualized for 350 rows.
    const dataRows = () => view.container.querySelectorAll('tbody tr:not([data-virtual-spacer])');
    expect(dataRows().length).toBeGreaterThan(0);
    expect(dataRows().length).toBeLessThan(60);
    expect(view.container.querySelector('tbody tr[data-virtual-spacer="bottom"]')).not.toBeNull();
    expect(screen.getByText('选手1')).toBeInTheDocument();
    expect(screen.queryByText('选手300')).toBeNull();

    // Record counts before rapid slider scrubbing.
    const tableRenderCallsBeforeScrub = problemLetterSpy.mock.calls.length;
    const slider = screen.getByRole('slider', { name: '回放时间' });
    for (let step = 1; step <= 25; step += 1) {
      fireEvent.change(slider, { target: { value: String(step * 1000) } });
    }

    // Zero table re-renders and zero visibilitychange listener churn during slider scrub.
    expect(problemLetterSpy.mock.calls.length).toBe(tableRenderCallsBeforeScrub);
    expect(countVisibility(addListenerSpy)).toBe(1);
    expect(countVisibility(removeListenerSpy)).toBe(0);
    expect(asked).toEqual([null]);

    // After 140ms debounce, a single coalesced fetch runs and updates the table once.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(asked).toEqual([null, 25_000]);
    expect(problemLetterSpy.mock.calls.length).toBeGreaterThan(tableRenderCallsBeforeScrub);

    // Scrolling the virtualized viewport renders deeper rows.
    const viewport = view.container.querySelector('[data-radix-scroll-area-viewport]');
    expect(viewport).not.toBeNull();
    if (viewport instanceof HTMLElement) {
      viewport.scrollTop = 6_400;
      fireEvent.scroll(viewport);
    }
    expect(view.container.querySelector('tbody tr[data-virtual-spacer="top"]')).not.toBeNull();
    expect(screen.queryByText('选手1')).toBeNull();
    expect(dataRows().length).toBeLessThan(60);

    // visibilitychange still refreshes the latest target without re-registering listeners.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(asked).toEqual([null, 25_000, 25_000]);
    expect(countVisibility(addListenerSpy)).toBe(1);
    expect(countVisibility(removeListenerSpy)).toBe(0);

    view.unmount();
    expect(countVisibility(removeListenerSpy)).toBe(1);
  });

  it('clamps replayWindowRange on rowCount shrink (350 -> 120) and uses rule-aware 44px ACM vs 32px IOI row heights', async () => {
    expect(replayRowHeight('acm')).toBe(44);
    expect(replayRowHeight('ioi')).toBe(32);
    expect(replayRowHeight('highest')).toBe(32);

    const acmShrunk = replayWindowRange(120, 6_400, 640, replayRowHeight('acm'));
    expect(acmShrunk.start).toBeGreaterThanOrEqual(0);
    expect(acmShrunk.start).toBeLessThan(acmShrunk.end);
    expect(acmShrunk.end).toBe(120);

    const ioiShrunk = replayWindowRange(120, 6_400, 640, replayRowHeight('ioi'));
    expect(ioiShrunk.start).toBeGreaterThanOrEqual(0);
    expect(ioiShrunk.start).toBeLessThan(ioiShrunk.end);
    expect(ioiShrunk.end).toBe(120);

    vi.useFakeTimers();
    const path = '/d/school/contest/shrink/virtual/replay';
    const buildRuleFrame = (rule: ContestReplayFrame['rule'], rowCount: number, atMs: number): ContestReplayFrame => ({
      rule,
      durationMs: 3 * 3600_000,
      availableMs: 21 * 60_000,
      atMs,
      ended: false,
      frozen: false,
      incomplete: 0,
      hideTotals: false,
      pids: [11, 12],
      rows: Array.from({ length: rowCount }, (_, index) => ({
        uid: index + 1,
        name: `选手${index + 1}`,
        source: index === 0 ? 'self' : 'official',
        rank: index + 1,
        score: rule === 'acm' ? 2 : 100,
        ...(rule === 'ioi' ? { passed: 1 } : {}),
        seconds: 120 + index * 10,
        cells: rule === 'acm' ? ['+\n00:12:34', null] : [100, null],
      })),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof URL ? input : new URL(String(input), 'http://krypton.local');
        const at = url.searchParams.get('at');
        const rows = at === null ? 350 : 120;
        return new Response(JSON.stringify({ replay: buildRuleFrame('acm', rows, at === null ? 21 * 60_000 : Number(at)) }));
      }),
    );

    const view = render(<VirtualContestReplay url={path} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // ACM cells use 44px height (h-11) and compact 2-line typography (text-xs leading-4).
    const firstAcmRow = view.container.querySelector('tbody tr:not([data-virtual-spacer])');
    const acmCells = firstAcmRow ? [...firstAcmRow.querySelectorAll('td')] : [];
    expect(acmCells.length).toBeGreaterThan(0);
    expect(classTokens(acmCells[0])).toContain('h-11');
    const acmProblemCell = acmCells[acmCells.length - 2];
    expect(classTokens(acmProblemCell)).toEqual(expect.arrayContaining(['h-11', 'text-xs', 'leading-4', 'whitespace-pre']));

    // Scroll down to 6400 while 350 rows are loaded.
    const viewport = view.container.querySelector('[data-radix-scroll-area-viewport]');
    expect(viewport).not.toBeNull();
    if (viewport instanceof HTMLElement) {
      viewport.scrollTop = 6_400;
      fireEvent.scroll(viewport);
    }
    expect(view.container.querySelector('tbody tr[data-virtual-spacer="top"]')).not.toBeNull();

    // Scrub backwards so rowCount shrinks from 350 -> 120 while scrolled at 6400.
    const slider = screen.getByRole('slider', { name: '回放时间' });
    fireEvent.change(slider, { target: { value: '60000' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    const dataRows = view.container.querySelectorAll('tbody tr:not([data-virtual-spacer])');
    expect(dataRows.length).toBeGreaterThan(0);
    expect(screen.getByText('选手120')).toBeInTheDocument();
    expect(view.container.querySelector('tbody tr[data-virtual-spacer="bottom"]')).toBeNull();
    const topSpacerCell = view.container.querySelector('tbody tr[data-virtual-spacer="top"] td') as HTMLElement | null;
    expect(topSpacerCell).not.toBeNull();
    expect(Number.parseInt(topSpacerCell?.style.height ?? '0', 10)).toBe(acmShrunk.start * 44);
    if (viewport instanceof HTMLElement) {
      expect(viewport.scrollTop).toBeLessThanOrEqual(120 * 44 - 640);
    }

    view.unmount();

    // IOI uses 32px height (h-8) and 32px spacer math.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ replay: buildRuleFrame('ioi', 200, 21 * 60_000) }))),
    );
    const ioiView = render(<VirtualContestReplay url={path} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const ioiFirstRow = ioiView.container.querySelector('tbody tr:not([data-virtual-spacer])');
    const ioiCell = ioiFirstRow?.querySelector('td') ?? null;
    expect(classTokens(ioiCell)).toContain('h-8');
    const ioiBottomSpacerCell = ioiView.container.querySelector('tbody tr[data-virtual-spacer="bottom"] td') as HTMLElement | null;
    expect(ioiBottomSpacerCell).not.toBeNull();
    const ioiRenderedCount = ioiView.container.querySelectorAll('tbody tr:not([data-virtual-spacer])').length;
    expect(Number.parseInt(ioiBottomSpacerCell?.style.height ?? '0', 10)).toBe((200 - ioiRenderedCount) * 32);
  });
});

describe('arch-019: shared exam infrastructure transport helper', () => {
  it('shares the exact same apiObject and postJson functions across exam-classroom and exam-event', () => {
    expect(classroomApiObject).toBe(sharedApiObject);
    expect(eventApiObject).toBe(sharedApiObject);
    expect(classroomPostJson).toBe(sharedPostJson);
    expect(eventPostJson).toBe(sharedPostJson);
  });

  it('enforces credentials: include and Accept: application/json on GET and POST requests', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const getPayload = await classroomApiObject(
      '/api/admin/exam-infrastructure/classrooms',
      { headers: { accept: 'text/html', 'X-Trace': '1' }, credentials: 'omit' },
      '加载教室列表失败',
    );
    expect(getPayload).toEqual({ ok: true });
    expect(calls[0]?.init?.credentials).toBe('include');
    const getHeaders = new Headers(calls[0]?.init?.headers);
    expect(getHeaders.get('accept')).toBe('application/json');
    expect(getHeaders.get('x-trace')).toBe('1');

    const postPayload = await classroomPostJson(
      '/api/admin/exam-infrastructure/classrooms/c1/seat-bindings',
      { expectedRevision: 3 },
      '更新绑定失败',
    );
    expect(postPayload).toEqual({ ok: true });
    expect(calls[1]?.init?.method).toBe('POST');
    expect(calls[1]?.init?.credentials).toBe('include');
    const postHeaders = new Headers(calls[1]?.init?.headers);
    expect(postHeaders.get('accept')).toBe('application/json');
    expect(postHeaders.get('content-type')).toBe('application/json');
  });

  it('wraps 200 HTML/non-JSON responses into a diagnostic error with fallback and content-type', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<!doctype html><html><body>Login</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })),
    );

    await expect(
      classroomApiObject('/api/admin/exam-infrastructure/classrooms', undefined, '刷新教室状态失败'),
    ).rejects.toThrow(/刷新教室状态失败：服务器返回了无法解析的响应（text\/html/);
  });

  it('surfaces Hydro JSON 4xx errors, handles non-JSON 4xx safely, and propagates fallback on network failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              name: 'ValidationError',
              errorCode: 'ValidationError',
              code: 409,
              status: 409,
              params: [],
              message: '座位配置已被其他人更新，请刷新后重试',
            },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response('<html><body>502 Bad Gateway</body></html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        }),
      )
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      classroomPostJson('/api/admin/exam-infrastructure/classrooms/c1/seat-operational-profile', {}, '保存配置失败'),
    ).rejects.toThrow('座位配置已被其他人更新，请刷新后重试');

    const badGatewayError = await classroomApiObject('/api/admin/exam-infrastructure/classrooms', undefined, '加载教室失败').catch(
      (err: unknown) => err,
    );
    expect(badGatewayError).toBeInstanceOf(Error);
    expect((badGatewayError as Error).message).not.toContain('<html>');

    await expect(
      classroomApiObject('/api/admin/exam-infrastructure/classrooms', undefined, '读取教室失败'),
    ).rejects.toThrow('读取教室失败');

    await expect(
      eventApiObject('/api/admin/exam-events', undefined, '读取活动列表'),
    ).rejects.toThrow('读取活动列表响应格式不正确');
  });
});
