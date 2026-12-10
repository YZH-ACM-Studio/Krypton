import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../src/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap';
import type { TeachPaper, TeachPaperProblem, TeachWorkbenchPayload } from '../../src/pages/teach/model';
import { ProblemsTab } from '../../src/pages/teach/tabs/problems';

const PRACTICE_ID = '684870ca90c19637ecbb1f9a';

function makeBootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-10T14:00:00.000Z',
    user: {
      id: 4,
      name: 'teacher',
      mail: 't@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh',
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
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'teach_workbench.html', data: {} },
  };
}

function makeProblem(
  docId: number,
  pid: string,
  title: string,
  options?: { hidden?: boolean; difficulty?: number | null; kind?: TeachPaperProblem['kind'] },
): TeachPaperProblem {
  return {
    docId,
    pid,
    title,
    kind: options?.kind ?? 'programming',
    score: null,
    hidden: options?.hidden ?? false,
    mine: true,
    difficulty: options?.difficulty ?? 2,
  };
}

function makePayload(stages: NonNullable<TeachPaper['stages']>, problems: TeachPaperProblem[]): TeachWorkbenchPayload {
  return {
    container: {
      type: 'practice',
      id: PRACTICE_ID,
      rule: 'problem_set',
      title: '天梯赛国赛训练集',
      status: 'open',
      beginAt: null,
      endAt: null,
      durationMinutes: null,
      penaltySince: null,
      lockAt: null,
      audience: { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null },
      owner: { uid: 4, name: '张老师' },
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
        studentView: `/training/${PRACTICE_ID}`,
        scoreboard: null,
        manage: null,
        users: null,
        clarification: null,
        grading: null,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/training/${PRACTICE_ID}/file`,
        redemption: null,
      },
    },
    paper: {
      problems,
      stages,
      examPaperQuotas: null,
    },
    stats: {
      participantCount: 12,
      startedCount: null,
      finalizedCount: null,
      submittedCount: null,
      recordCount: null,
      audienceCount: null,
      problemStats: null,
    },
    capabilities: {
      canDelete: true,
      canShare: true,
      canGrade: false,
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: true,
    },
  };
}

function renderPracticeProblems(payload: TeachWorkbenchPayload) {
  return render(
    <BootstrapProvider bootstrap={makeBootstrap()}>
      <ToastProvider>
        <ProblemsTab payload={payload} onNavigateTab={() => undefined} />
      </ToastProvider>
    </BootstrapProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('practice problems tab view', () => {
  it('keeps split stage outline even when there is only 1 stage (3A)', () => {
    const payload = makePayload(
      [{ id: 1, title: '基础阶段', requireIds: [], pids: [101, 102] }],
      [
        makeProblem(101, 'P101', '输入输出热身', { difficulty: 1 }),
        makeProblem(102, 'P102', '循环累加', { kind: 'single', difficulty: 2 }),
      ],
    );
    renderPracticeProblems(payload);

    expect(screen.getByText('阶段目录 (1)')).toBeInTheDocument();
    expect(screen.getByText('可在编辑页拆分阶段')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '阶段 1 · 基础阶段' })).toBeInTheDocument();
    expect(screen.getByText('输入输出热身')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '编辑题目与阶段' })).toHaveAttribute(
      'href',
      `/teach/practice/${PRACTICE_ID}/compose?stage=1`,
    );
  });

  it('switches stages, navigates prerequisites/duplicates (2A), searches across all stages, and switches to accordion mode', async () => {
    const user = userEvent.setup();
    const shared = makeProblem(1656, 'G1656', '正整数A+B', { hidden: true, difficulty: 2 });
    const payload = makePayload(
      [
        { id: 1, title: '2016 全国总决赛', requireIds: [], pids: [1501, 1656] },
        { id: 2, title: '2016 省级赛', requireIds: [1], pids: [1656, 1502] },
      ],
      [
        makeProblem(1501, 'G1501', '温度转换', { difficulty: 1 }),
        shared,
        shared,
        makeProblem(1502, 'G1502', '森林路径', { difficulty: 5 }),
      ],
    );
    renderPracticeProblems(payload);

    // Duplicate alert and summary
    expect(screen.getByText(/检测到 1 道题目在多个阶段中重复出现（共 4 条引用 \/ 3 道唯一题）/)).toBeInTheDocument();
    expect(screen.getByText('2 个阶段 · 3 道题（4 引用）')).toBeInTheDocument();

    // Initially stage 1 is shown, stage 2's unique problem is not
    expect(screen.getByText('温度转换')).toBeInTheDocument();
    expect(screen.queryByText('森林路径')).toBeNull();

    // Jump via inline duplicate badge "同见于 阶段 2"
    await user.click(screen.getByRole('button', { name: '同见于 阶段 2' }));
    expect(screen.getByRole('heading', { name: '阶段 2 · 2016 省级赛' })).toBeInTheDocument();
    expect(screen.getByText('森林路径')).toBeInTheDocument();

    // Jump back via prerequisite chip "前置：阶段 1 · 2016 全国总决赛"
    await user.click(screen.getByRole('button', { name: '前置：阶段 1 · 2016 全国总决赛' }));
    expect(screen.getByRole('heading', { name: '阶段 1 · 2016 全国总决赛' })).toBeInTheDocument();

    // Cross-set search switches to all-matched view
    await user.type(screen.getByLabelText('在全题集搜题号或标题'), '森林');
    expect(screen.getByText('全部阶段匹配结果')).toBeInTheDocument();
    expect(screen.getByText('森林路径')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '清除筛选' }));
    await user.click(screen.getByRole('tab', { name: '平铺折叠' }));
    expect(screen.getByRole('button', { name: '全部展开' })).toBeInTheDocument();
  });

  it('copies stage pids and opens preview sheet with prev/next navigation', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const docId = url.includes('/1502') ? 1502 : 1501;
      return new Response(JSON.stringify({
        item: {
          docId,
          pid: `G${docId}`,
          title: docId === 1501 ? '第一题' : '第二题',
          kind: 'programming',
          difficulty: 2,
          tags: ['天梯赛'],
          nSubmit: 20,
          nAccept: 10,
          hidden: false,
          mine: true,
          schoolShared: false,
          ownerName: '张老师',
          courseId: null,
          nodePath: ['模拟与字符串'],
        },
        content: docId === 1501 ? '第一题题面内容' : '第二题题面内容',
        objective: null,
        limits: { timeMs: 400, memoryMb: 64 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    const payload = makePayload(
      [{ id: 1, title: '热身阶段', requireIds: [], pids: [1501, 1502] }],
      [makeProblem(1501, 'G1501', '第一题'), makeProblem(1502, 'G1502', '第二题')],
    );
    renderPracticeProblems(payload);

    await user.click(screen.getByRole('button', { name: '复制题号' }));
    expect(writeText).toHaveBeenCalledWith('G1501, G1502');

    await user.click(screen.getByRole('button', { name: '第一题' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('第一题题面内容')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: '下一题' }));
    await waitFor(() => expect(within(dialog).getByText('第二题题面内容')).toBeInTheDocument());
  });
});
