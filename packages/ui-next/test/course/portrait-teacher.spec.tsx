import { PORTRAIT_MAX_SOURCES } from '@hydrooj/common';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import { CourseEditPage } from '../../src/pages/course/editor.tsx';
import type { GroupRefView } from '../../src/pages/course/types.ts';
import type { TeacherPortraitResponse } from '../../src/pages/course/portrait/types.ts';

const COURSE_ID = '66b700000000000000000c01';
const HW_REQ_ID = '66b700000000000000000b01';
const HW_OPT_ID = '66b700000000000000000b02';
const HW_EXTRA_ID = '66b700000000000000000b03';

const THEME_TOKENS: Readonly<Record<string, string>> = {
  '--bg': '#faf9f6',
  '--fg': '#1c1917',
  '--fg-subtle': '#78716c',
  '--line': '#e7e5e4',
  '--line-subtle': '#f5f5f4',
  '--brand-solid': '#2563eb',
  '--surface-raised': '#ffffff',
  '--chart-1': '#2563eb',
  '--chart-2': '#16a34a',
  '--chart-3': '#d97706',
  '--chart-4': '#9333ea',
  '--chart-5': '#e11d48',
  '--chart-6': '#0891b2',
};

function installEchartTheme(): void {
  for (const [key, val] of Object.entries(THEME_TOKENS)) {
    document.documentElement.style.setProperty(key, val);
  }
}

const group: GroupRefView = {
  _id: 'group-cs26',
  name: '计科2601班',
  schoolName: null,
  state: 'active',
  kind: 'own',
  attachable: true,
};

function makeEditorData(): Record<string, unknown> {
  return {
    page_name: 'course_edit',
    tdoc: {
      _id: COURSE_ID,
      docId: COURSE_ID,
      title: '程序设计基础(I)',
      courseGroupIds: ['group-cs26'],
      courseHidden: false,
    },
    chapters: JSON.stringify([
      {
        _id: 1,
        title: '第一章 顺序结构',
        content: '',
        pids: [],
        tids: [],
      },
    ]),
    groupOptions: [group],
    attachedGroups: [group],
    canManageOwnGroups: true,
    canManageFiles: true,
    canCreate: true,
    canCreateQuiz: true,
    canCreatePractice: true,
    canAssign: true,
    files: [],
    mindmaps: [],
    courseExamContest: null,
  };
}

function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-06T00:00:00.000Z',
    user: {
      id: 21,
      name: 'teacher_li',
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
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'course_edit.html', data },
  };
}

function basePortraitPayload(overrides: Partial<TeacherPortraitResponse> = {}): TeacherPortraitResponse {
  return {
    role: 'teacher',
    courseId: COURSE_ID,
    courseTitle: '程序设计基础(I)',
    persisted: true,
    config: {
      sources: [
        { tid: HW_REQ_ID, optional: false },
        { tid: HW_OPT_ID, optional: true },
      ],
      requestedK: 'auto',
      published: false,
      showSpeedBurstAward: true,
      archetypeOverrides: {},
      revision: 3,
      updatedAt: '2026-12-06T08:00:00.000Z',
    },
    result: {
      schemaVersion: 1,
      computedAt: '2026-12-06T08:05:00.000Z',
      configRevision: 3,
      mode: 'clustered',
      rosterSource: 'course_groups',
      totalStudents: 24,
      activeStudents: 22,
      lowActivityStudents: 2,
      closedSourceCount: 2,
      ongoingSourceCount: 0,
      invalidSourceTids: [],
      selectedK: 4,
      silhouette: 0.46,
      pcaExplainedVariance: [0.48, 0.27],
      classMeans: {
        responsiveness: 0.62,
        deadlineRush: 0.28,
        nightOwl: 0.18,
        completionScore: 0.78,
        grit: 0.66,
        extension: 0.35,
        growthTrend: 0.12,
      },
      clusters: [
        {
          clusterId: 'steady_pioneer',
          archetypeId: 'steady_pioneer',
          name: '早鸟稳健派',
          tagline: '题目刚发就动手，节奏稳得像老司机',
          isLowActivity: false,
          count: 12,
          ratio: 0.5,
          centroid: {
            responsiveness: 0.85,
            deadlineRush: 0.08,
            nightOwl: 0.1,
            completionScore: 0.92,
            grit: 0.72,
            extension: 0.45,
            growthTrend: 0.2,
          },
          centroid2d: [0.55, 0.42],
          signatureDimensions: [
            { key: 'responsiveness', zScore: 1.35 },
            { key: 'completionScore', zScore: 1.05 },
          ],
        },
        {
          clusterId: 'deadline_sprinter',
          archetypeId: 'deadline_sprinter',
          name: 'DDL 踩点大师',
          tagline: '截止前才是灵感爆发的黄金时刻',
          isLowActivity: false,
          count: 10,
          ratio: 0.42,
          centroid: {
            responsiveness: 0.22,
            deadlineRush: 0.74,
            nightOwl: 0.38,
            completionScore: 0.7,
            grit: 0.58,
            extension: 0.2,
            growthTrend: 0.04,
          },
          centroid2d: [-0.62, -0.35],
          signatureDimensions: [
            { key: 'deadlineRush', zScore: 1.62 },
          ],
        },
        {
          clusterId: 'warming_up',
          archetypeId: 'warming_up',
          name: '蓄力待发型',
          tagline: '热身蓄力中，期待后续题目大展身手',
          isLowActivity: true,
          count: 2,
          ratio: 0.08,
          centroid: {
            responsiveness: 0,
            deadlineRush: 0,
            nightOwl: 0,
            completionScore: 0,
            grit: 0,
            extension: 0,
            growthTrend: 0,
          },
          centroid2d: null,
          signatureDimensions: [],
        },
      ],
      narratorId: 'local-deterministic-v1',
    },
    students: [
      {
        uid: 1001,
        studentId: '260340001',
        realName: '张三丰',
        uname: 'zhangsf_secret',
        clusterId: 'steady_pioneer',
        archetypeId: 'steady_pioneer',
        lowActivity: false,
        point2d: [0.58, 0.44],
        features: {
          responsiveness: 0.88,
          deadlineRush: 0.05,
          nightOwl: 0.08,
          completionScore: 0.95,
          grit: 0.75,
          extension: 0.6,
          growthTrend: 0.22,
        },
        rawMetrics: {
          closedRequiredCount: 1,
          participatedRequiredCount: 1,
          avgScoreRatio: 0.95,
          firstTryAcRate: 0.82,
          recoveryAcRate: 0.9,
          avgAttemptsPerProblem: 1.4,
          deadlineRushRatio: 0.05,
          nightSubmitRatio: 0.08,
          optionalParticipatedCount: 1,
          practiceAcCount: 2,
          totalSubmits: 18,
        },
        speedBurst: {
          hitSetCount: 2,
          maxOneShotInWindow: 5,
          fastestSpanSec: 45,
          sampleChars: 820,
        },
        highlights: ['作业发布后前 12% 时段即开始动手，必做得分率 95%'],
        awards: [
          {
            id: 'speed_burst',
            title: '光速通关特别奖',
            detail: '曾在 45 秒内连续一次通过 5 道编程题——要么是本地写完一波梭哈，要么键盘自带神秘外挂。',
            metricValue: 5,
          },
        ],
      },
      {
        uid: 1002,
        studentId: '260340002',
        realName: '李莫愁',
        uname: 'limochou_secret',
        clusterId: 'deadline_sprinter',
        archetypeId: 'deadline_sprinter',
        lowActivity: false,
        point2d: [-0.6, -0.31],
        features: {
          responsiveness: 0.2,
          deadlineRush: 0.78,
          nightOwl: 0.4,
          completionScore: 0.72,
          grit: 0.6,
          extension: 0.1,
          growthTrend: 0.05,
        },
        rawMetrics: {
          closedRequiredCount: 1,
          participatedRequiredCount: 1,
          avgScoreRatio: 0.72,
          firstTryAcRate: 0.5,
          recoveryAcRate: 0.7,
          avgAttemptsPerProblem: 2.3,
          deadlineRushRatio: 0.78,
          nightSubmitRatio: 0.4,
          optionalParticipatedCount: 0,
          practiceAcCount: 0,
          totalSubmits: 14,
        },
        speedBurst: null,
        highlights: ['78% 的正式提交集中在截止前冲刺窗口完成'],
        awards: [],
      },
    ],
    candidateSources: [
      {
        tid: HW_REQ_ID,
        title: '实验一：顺序结构必做',
        purpose: 'homework',
        beginAt: '2026-11-01T00:00:00.000Z',
        endAt: '2026-11-10T00:00:00.000Z',
        closed: true,
        problemCount: 5,
        inCourseDag: true,
        hasSubmissions: true,
      },
      {
        tid: HW_OPT_ID,
        title: '实验一：顺序结构拔高题',
        purpose: 'homework',
        beginAt: '2026-11-01T00:00:00.000Z',
        endAt: '2026-11-10T00:00:00.000Z',
        closed: true,
        problemCount: 3,
        inCourseDag: true,
        hasSubmissions: true,
      },
      {
        tid: HW_EXTRA_ID,
        title: '实验二：分支结构随堂测',
        purpose: 'homework',
        beginAt: '2026-12-01T00:00:00.000Z',
        endAt: '2026-12-20T00:00:00.000Z',
        closed: false,
        problemCount: 4,
        inCourseDag: false,
        hasSubmissions: true,
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestPath(input: RequestInfo | URL): string {
  if (typeof input === 'string') return new URL(input, window.location.origin).pathname;
  if (input instanceof URL) return input.pathname;
  return new URL(input.url, window.location.origin).pathname;
}

describe('course portrait teacher workbench & classroom projection mode', () => {
  let currentServerState: TeacherPortraitResponse;
  const configPosts: Array<Record<string, unknown>> = [];
  let refreshCalls = 0;

  beforeEach(() => {
    installEchartTheme();
    currentServerState = basePortraitPayload();
    configPosts.length = 0;
    refreshCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const pathname = requestPath(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (method === 'GET' && pathname.endsWith(`/course/${COURSE_ID}/portrait`)) {
        return jsonResponse(currentServerState);
      }

      if (method === 'POST' && pathname.endsWith(`/course/${COURSE_ID}/portrait/config`)) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        configPosts.push(parsed);
        const nextSources = Array.isArray(parsed.sources)
          ? (parsed.sources as TeacherPortraitResponse['config']['sources'])
          : currentServerState.config.sources;
        const nextOverrides = (parsed.archetypeOverrides ?? currentServerState.config.archetypeOverrides) as TeacherPortraitResponse['config']['archetypeOverrides'];
        const updatedClusters = currentServerState.result.clusters.map((c) => {
          const ov = nextOverrides[c.archetypeId];
          return {
            ...c,
            name: ov?.name ?? c.name,
            tagline: ov?.tagline ?? c.tagline,
          };
        });
        currentServerState = {
          ...currentServerState,
          persisted: true,
          config: {
            ...currentServerState.config,
            sources: nextSources,
            requestedK: (parsed.requestedK as TeacherPortraitResponse['config']['requestedK']) ?? currentServerState.config.requestedK,
            published: typeof parsed.published === 'boolean' ? parsed.published : currentServerState.config.published,
            showSpeedBurstAward:
              typeof parsed.showSpeedBurstAward === 'boolean'
                ? parsed.showSpeedBurstAward
                : currentServerState.config.showSpeedBurstAward,
            archetypeOverrides: nextOverrides,
            revision: currentServerState.config.revision + 1,
          },
          result: {
            ...currentServerState.result,
            configRevision: currentServerState.config.revision + 1,
            clusters: updatedClusters,
          },
        };
        return jsonResponse(currentServerState);
      }

      if (method === 'POST' && pathname === `/course/${COURSE_ID}/portrait/refresh`) {
        refreshCalls += 1;
        return jsonResponse(currentServerState);
      }

      return jsonResponse({ published: null, draft: null });
    }));
  });

  afterEach(() => {
    document.documentElement.removeAttribute('style');
    window.history.replaceState(null, '', '/');
  });

  it('keeps all 65 suggestions in the picker and lets the teacher exclude one before computing', async () => {
    const base = basePortraitPayload();
    const candidateSources = Array.from({ length: PORTRAIT_MAX_SOURCES + 1 }, (_, i) => ({
      ...base.candidateSources[0],
      tid: (i + 1).toString(16).padStart(24, '0'),
      title: i === 0 ? '拔高题' : `练习 ${i + 1}`,
    }));
    currentServerState = basePortraitPayload({
      persisted: false,
      config: { ...base.config, sources: [], revision: 0 },
      candidateSources,
      result: { ...base.result, mode: 'empty', emptyReason: 'no_sources' },
    });
    window.history.replaceState(null, '', `/course/${COURSE_ID}/edit?tab=portrait`);
    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap(makeEditorData())}>
        <CourseEditPage />
      </BootstrapProvider>,
    );
    await user.click(await screen.findByRole('button', { name: '选择题目集' }));
    const picker = within(await screen.findByRole('dialog', { name: '选择纳入画像的题目集' }));
    expect(picker.getByText(/请至少取消 1 份/)).toBeTruthy();
    const confirm = picker.getByRole('button', { name: /确认并重算/ });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    expect(configPosts).toHaveLength(0);
    const last = picker.getByRole('checkbox', { name: /练习 65/ });
    await user.click(last);
    expect(last.hasAttribute('disabled')).toBe(true);
    expect(confirm.hasAttribute('disabled')).toBe(false);
    await user.click(confirm);
    await waitFor(() => expect(configPosts).toHaveLength(1));
    expect(configPosts[0].sources).toEqual(candidateSources.slice(0, -1).map(({ tid }, i) => ({ tid, optional: i === 0 })));
    expect(await screen.findByText(/已选 64 份作业/)).toBeTruthy();
  });

  it('hot-updates config on publish switch, speed-burst switch, optional toggle, source picker, cluster rename, and refresh without snapshot jargon', async () => {
    window.history.replaceState(null, '', `/course/${COURSE_ID}/edit?tab=portrait`);
    const user = userEvent.setup();
    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap(makeEditorData())}>
        <CourseEditPage />
      </BootstrapProvider>,
    );

    expect(await screen.findByText(/已选 2 份作业/)).toBeTruthy();
    expect(view.container.textContent ?? '').not.toContain('快照');

    // Teacher detail table shows speedBurst objective frequency
    expect(screen.getByText('命中 2 次作业 · 最快 45s 连过 5 题')).toBeTruthy();

    // 1. Toggle publish switch -> POST /portrait/config with published: true
    await user.click(screen.getByRole('switch', { name: '向学生开放我的画像' }));
    await waitFor(() => {
      expect(configPosts).toHaveLength(1);
    });
    expect(configPosts[0]?.expectedRevision).toBe(3);
    expect(configPosts[0]?.published).toBe(true);
    expect(await screen.findByText('已开放')).toBeTruthy();

    // 2. Toggle speed_burst award visibility -> POST /portrait/config with showSpeedBurstAward: false
    await user.click(screen.getByRole('switch', { name: '向学生展示光速通关奖' }));
    await waitFor(() => {
      expect(configPosts).toHaveLength(2);
    });
    expect(configPosts[1]?.expectedRevision).toBe(4);
    expect(configPosts[1]?.showSpeedBurstAward).toBe(false);

    // 3. Toggle optional status on first source pill -> POST /portrait/config
    await user.click(screen.getByRole('button', { name: '必做' }));
    await waitFor(() => {
      expect(configPosts).toHaveLength(3);
    });
    expect(configPosts[2]?.sources).toEqual([
      { tid: HW_REQ_ID, optional: true },
      { tid: HW_OPT_ID, optional: true },
    ]);

    // 4. Add third homework via "+ 添加作业" dialog
    await user.click(screen.getByRole('button', { name: '添加作业' }));
    const pickerDialog = await screen.findByRole('dialog', { name: '选择纳入画像的题目集' });
    await user.click(within(pickerDialog).getByRole('checkbox', { name: /实验二：分支结构随堂测/ }));
    await user.click(within(pickerDialog).getByRole('button', { name: /确认并重算/ }));
    await waitFor(() => {
      expect(configPosts).toHaveLength(4);
    });
    expect(await screen.findByText(/已选 3 份作业/)).toBeTruthy();

    // 5. Rename cluster archetype -> POST /portrait/config with archetypeOverrides
    await user.click(screen.getByRole('button', { name: '编辑早鸟稳健派名称' }));
    const renameDialog = await screen.findByRole('dialog', { name: '编辑学习人格名称与简介' });
    const nameInput = within(renameDialog).getByLabelText('类型名称（1–24 字）');
    await user.clear(nameInput);
    await user.type(nameInput, '满绩领航员');
    await user.click(within(renameDialog).getByRole('button', { name: '保存名称' }));
    await waitFor(() => {
      expect(configPosts).toHaveLength(5);
    });
    expect(await screen.findAllByText('满绩领航员')).not.toHaveLength(0);

    // 6. Explicit refresh button -> POST /portrait/refresh
    await user.click(screen.getByRole('button', { name: '刷新数据' }));
    await waitFor(() => {
      expect(refreshCalls).toBe(1);
    });
  });

  it('renders zero student names, studentIds, usernames, detail tables, or speed-burst frequencies in classroom projection mode', async () => {
    window.history.replaceState(null, '', `/course/${COURSE_ID}/edit?tab=portrait`);
    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap(makeEditorData())}>
        <CourseEditPage />
      </BootstrapProvider>,
    );

    expect(await screen.findByText('张三丰')).toBeTruthy();
    expect(screen.getByText('260340001')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '课堂投屏' }));

    const projectionDialog = await screen.findByRole('dialog');
    const projectionText = projectionDialog.textContent ?? '';

    // Positive assertions: projection board shows clusters, counts, and 3-step AI guide
    expect(projectionText).toContain('AI 学情画像课堂看板');
    expect(projectionText).toContain('早鸟稳健派');
    expect(projectionText).toContain('DDL 踩点大师');
    expect(projectionText).toContain('① 提取 7 维答题行为');
    expect(projectionText).toContain('② 无监督 K-Means++ 自动分群');
    expect(projectionText).toContain('③ PCA 主成分降维可视化');

    // Strict Zero-PII assertions inside projection overlay!
    expect(projectionText).not.toContain('张三丰');
    expect(projectionText).not.toContain('李莫愁');
    expect(projectionText).not.toContain('260340001');
    expect(projectionText).not.toContain('260340002');
    expect(projectionText).not.toContain('zhangsf_secret');
    expect(projectionText).not.toContain('limochou_secret');
    expect(projectionText).not.toContain('命中 2 次作业');
    expect(within(projectionDialog).queryByRole('table')).toBeNull();
  });

  it('renders empty state and small-sample (<8) individual_only mode gracefully', async () => {
    currentServerState = basePortraitPayload({
      config: {
        sources: [],
        requestedK: 'auto',
        published: false,
        showSpeedBurstAward: true,
        archetypeOverrides: {},
        revision: 0,
        updatedAt: null,
      },
      result: {
        ...basePortraitPayload().result,
        mode: 'empty',
        emptyReason: 'no_sources',
        clusters: [],
        selectedK: 0,
        silhouette: null,
      },
      students: [],
    });

    window.history.replaceState(null, '', `/course/${COURSE_ID}/edit?tab=portrait`);
    const firstRender = render(
      <BootstrapProvider bootstrap={makeBootstrap(makeEditorData())}>
        <CourseEditPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('尚未选择纳入画像的题目集')).toBeTruthy();
    firstRender.unmount();

    // Small sample (<8 active students) -> individual_only banner
    currentServerState = basePortraitPayload({
      result: {
        ...basePortraitPayload().result,
        mode: 'individual_only',
        totalStudents: 5,
        activeStudents: 5,
        lowActivityStudents: 0,
        clusters: [],
        selectedK: 0,
        silhouette: null,
        pcaExplainedVariance: null,
      },
    });
    render(
      <BootstrapProvider bootstrap={makeBootstrap(makeEditorData())}>
        <CourseEditPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('当前活跃作答人数少于 8 人，已启用个人特征模式')).toBeTruthy();
    expect(screen.getByText('张三丰')).toBeTruthy();
  });

  it('clears stale cluster filter after recompute and lets teachers uncheck invalid sources in the source picker', async () => {
    const DELETED_HW_ID = '66b700000000000000000b99';
    const base = basePortraitPayload();
    currentServerState = basePortraitPayload({
      config: {
        ...base.config,
        sources: [
          ...base.config.sources,
          { tid: DELETED_HW_ID, optional: false },
        ],
      },
      result: {
        ...base.result,
        invalidSourceTids: [DELETED_HW_ID],
      },
    });

    window.history.replaceState(null, '', `/course/${COURSE_ID}/edit?tab=portrait`);
    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap(makeEditorData())}>
        <CourseEditPage />
      </BootstrapProvider>,
    );

    expect(await screen.findByText('已失效')).toBeTruthy();
    // Filter by cluster c_1 (DDL 踩点大师) -> only 李莫愁 shown
    const filterButtons = screen.getAllByRole('button', { name: '筛选' });
    await user.click(filterButtons[1]);
    expect(screen.queryByText('张三丰')).toBeNull();
    expect(screen.getByText('李莫愁')).toBeTruthy();

    // Open source picker, uncheck the deleted invalid source, and confirm
    await user.click(screen.getByRole('button', { name: '添加作业' }));
    const pickerDialog = await screen.findByRole('dialog', { name: '选择纳入画像的题目集' });
    const invalidCheckbox = within(pickerDialog).getByRole('checkbox', { name: new RegExp(DELETED_HW_ID.slice(-6)) });
    await user.click(invalidCheckbox);

    // Simulate server returning fewer clusters where c_1 no longer exists
    currentServerState = basePortraitPayload({
      result: {
        ...base.result,
        clusters: [base.result.clusters[0]],
        invalidSourceTids: [],
      },
    });

    await user.click(within(pickerDialog).getByRole('button', { name: /确认并重算/ }));
    await waitFor(() => {
      expect(configPosts).toHaveLength(1);
    });
    expect(configPosts[0].sources).toEqual(base.config.sources);
    // Stale c_1 filter was automatically cleared so 张三丰 is visible again
    expect(await screen.findByText('张三丰')).toBeTruthy();
  });

  it('prefixes portrait CSV export with /d/:domainId/ and preserves unselected candidates on display-only toggle (S6 & F27)', async () => {
    window.history.replaceState(null, '', `/d/schoolA/course/${COURSE_ID}/edit?tab=portrait`);
    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap(makeEditorData())}>
        <CourseEditPage />
      </BootstrapProvider>,
    );

    const csvLink = await screen.findByRole('link', { name: /导出 CSV/ });
    expect(csvLink).toHaveAttribute('href', `/d/schoolA/course/${COURSE_ID}/portrait.csv`);

    // Simulate F27 backend fast path: display-only save returns only selected sources in candidateSources
    const base = basePortraitPayload();
    currentServerState = basePortraitPayload({
      config: { ...base.config, published: true, revision: 4 },
      candidateSources: base.candidateSources.filter((src) => src.tid !== HW_EXTRA_ID),
    });

    await user.click(screen.getByRole('switch', { name: '向学生开放我的画像' }));
    await waitFor(() => expect(configPosts).toHaveLength(1));

    // Unselected extra candidate is still preserved when opening the source picker
    await user.click(screen.getByRole('button', { name: '添加作业' }));
    const pickerDialog = await screen.findByRole('dialog', { name: '选择纳入画像的题目集' });
    expect(within(pickerDialog).getByText('实验二：分支结构随堂测')).toBeInTheDocument();
    window.history.replaceState(null, '', '/');
  });
});
