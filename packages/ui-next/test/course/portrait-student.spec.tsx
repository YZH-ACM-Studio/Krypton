import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import { CourseDetailPage } from '../../src/pages/course/detail.tsx';
import type { StudentPortraitResponse } from '../../src/pages/course/portrait/types.ts';

const COURSE_ID = '66b700000000000000000c01';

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

function makeDetailBootstrap(overrides: Record<string, unknown> = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-06T00:00:00.000Z',
    user: {
      id: 1001,
      name: 'stu_1001',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'student',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'course_detail.html',
      data: {
        tdoc: {
          _id: COURSE_ID,
          docId: COURSE_ID,
          title: '程序设计基础(I)',
          content: '课程简介',
        },
        chapters: [
          {
            _id: 1,
            title: '第一章 顺序结构',
            pids: [],
            loosePids: [],
            completedPids: [],
            tids: [],
            doneCount: 0,
            totalCount: 0,
            progress: 0,
            sections: [],
            videos: [],
          },
        ],
        pdict: {},
        cdict: {},
        canManage: false,
        canCreateQuiz: false,
        canEnroll: false,
        canDownloadFiles: true,
        files: [],
        view: 'overview',
        portraitPublished: false,
        courseMindmap: null,
        ...overrides,
      },
    },
  };
}

function makeStudentPortraitPayload(overrides: Partial<StudentPortraitResponse> = {}): StudentPortraitResponse {
  return {
    role: 'student',
    courseId: COURSE_ID,
    courseTitle: '程序设计基础(I)',
    computedAt: '2026-12-06T08:10:00.000Z',
    mode: 'clustered',
    totalStudents: 30,
    activeStudents: 28,
    sourceCount: 4,
    closedSourceCount: 3,
    ongoingSourceCount: 1,
    pcaExplainedVariance: [0.46, 0.25],
    clusters: [
      {
        clusterId: 'steady_pioneer',
        archetypeId: 'steady_pioneer',
        name: '早鸟稳健派',
        tagline: '题目刚发就动手，节奏稳得像老司机',
        isLowActivity: false,
        count: 16,
        ratio: 0.53,
        centroid2d: [0.5, 0.4],
      },
      {
        clusterId: 'grit_climber',
        archetypeId: 'grit_climber',
        name: '死磕攻坚手',
        tagline: '报错不可怕，不把题调通绝不收工',
        isLowActivity: false,
        count: 12,
        ratio: 0.4,
        centroid2d: [-0.4, 0.3],
      },
      {
        clusterId: 'warming_up',
        archetypeId: 'warming_up',
        name: '蓄力待发型',
        tagline: '热身蓄力中，期待后续题目大展身手',
        isLowActivity: true,
        count: 2,
        ratio: 0.07,
        centroid2d: null,
      },
    ],
    classMeans: {
      responsiveness: 0.6,
      deadlineRush: 0.25,
      nightOwl: 0.15,
      completionScore: 0.78,
      grit: 0.64,
      extension: 0.32,
      growthTrend: 0.08,
    },
    scatter: [
      { x: -0.38, y: 0.28, clusterId: 'grit_climber' },
      { x: 0.52, y: 0.42, clusterId: 'steady_pioneer' },
    ],
    myPointIndex: 1,
    me: {
      clusterId: 'steady_pioneer',
      archetypeId: 'steady_pioneer',
      lowActivity: false,
      features: {
        responsiveness: 0.86,
        deadlineRush: 0.06,
        nightOwl: 0.1,
        completionScore: 0.94,
        grit: 0.72,
        extension: 0.65,
        growthTrend: 0.21,
      },
      rawMetrics: {
        closedRequiredCount: 3,
        participatedRequiredCount: 3,
        avgScoreRatio: 0.94,
        firstTryAcRate: 0.8,
        recoveryAcRate: 0.88,
        avgAttemptsPerProblem: 1.5,
        deadlineRushRatio: 0.06,
        nightSubmitRatio: 0.1,
        optionalParticipatedCount: 1,
        practiceAcCount: 4,
        totalSubmits: 26,
      },
      highlights: [
        '作业发布后前 14% 时段即开始动手，领先班级平均节奏',
        '3 份已截止必做作业全勤参与，平均得分率达 94%',
        '截止后主动补题通过 4 道，拓展探索意愿突出',
      ],
      awards: [
        {
          id: 'practice_keeper',
          title: '课后自驱奖',
          detail: '截止后仍主动补题通过 4 道题目，把每道遗憾都补成绿勾。',
          metricValue: 4,
        },
      ],
    },
    ...overrides,
  };
}

describe('course portrait student view', () => {
  let portraitPayload: StudentPortraitResponse;

  beforeEach(() => {
    installEchartTheme();
    portraitPayload = makeStudentPortraitPayload();
    vi.stubGlobal('fetch', vi.fn(async () => {
      return new Response(JSON.stringify(portraitPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));
  });

  afterEach(() => {
    document.documentElement.removeAttribute('style');
    window.history.replaceState(null, '', '/');
  });

  it('hides the 我的画像 MiniTab when portraitPublished is false', () => {
    render(
      <BootstrapProvider bootstrap={makeDetailBootstrap({ portraitPublished: false, view: 'overview' })}>
        <CourseDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('tab', { name: '我的画像' })).toBeNull();
  });

  it('renders personal archetype card, Top-3 highlights, fun awards, 7D rhythm bars, and scatter view when published', async () => {
    render(
      <BootstrapProvider bootstrap={makeDetailBootstrap({ portraitPublished: true, view: 'portrait' })}>
        <CourseDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('tab', { name: '我的画像' }).getAttribute('href')).toBe(`/course/${COURSE_ID}?view=portrait`);
    expect(await screen.findByRole('heading', { name: '早鸟稳健派' })).toBeTruthy();
    expect(screen.getByText('课后自驱奖')).toBeTruthy();
    expect(screen.getByText('3 份已截止必做作业全勤参与，平均得分率达 94%')).toBeTruthy();
    expect(screen.getByText('7 维行为节奏对比')).toBeTruthy();
    expect(screen.getByText(/仅供参考与课堂趣味体验，不计入课程成绩/)).toBeTruthy();
    expect(screen.getByText('全班学习风格分布与我的位置')).toBeTruthy();
  });

  it('renders participation when all historical score ratios are unknown', async () => {
    const me = makeStudentPortraitPayload().me!;
    portraitPayload = makeStudentPortraitPayload({
      me: { ...me, rawMetrics: { ...me.rawMetrics, avgScoreRatio: null }, highlights: ['已参与 3 份作业'] },
    });
    render(
      <BootstrapProvider bootstrap={makeDetailBootstrap({ portraitPublished: true, view: 'portrait' })}>
        <CourseDetailPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('已参与 3 份作业')).toBeTruthy();
  });

  it('shows gentle warming_up state for low-activity students and friendly notice when viewer is not in roster', async () => {
    portraitPayload = makeStudentPortraitPayload({
      myPointIndex: null,
      me: {
        ...makeStudentPortraitPayload().me!,
        clusterId: 'warming_up',
        archetypeId: 'warming_up',
        lowActivity: true,
        highlights: ['当前仍在热身阶段，期待你在后续练习中解锁更多特征维度'],
        awards: [],
      },
    });

    const lowActivityView = render(
      <BootstrapProvider bootstrap={makeDetailBootstrap({ portraitPublished: true, view: 'portrait' })}>
        <CourseDetailPage />
      </BootstrapProvider>,
    );

    expect(await screen.findByRole('heading', { name: '蓄力待发型' })).toBeTruthy();
    expect(screen.getByText('正在热身蓄力中')).toBeTruthy();
    lowActivityView.unmount();

    // Viewer outside roster (e.g. teacher/admin preview) -> me === null
    portraitPayload = makeStudentPortraitPayload({
      myPointIndex: null,
      me: null,
    });
    render(
      <BootstrapProvider bootstrap={makeDetailBootstrap({ portraitPublished: true, view: 'portrait' })}>
        <CourseDetailPage />
      </BootstrapProvider>,
    );

    expect(await screen.findByText('你不在本课程统计名单内')).toBeTruthy();
  });

  it('shows empty-source notice instead of not-in-roster when teacher published with zero sources', async () => {
    portraitPayload = makeStudentPortraitPayload({
      mode: 'empty',
      sourceCount: 0,
      closedSourceCount: 0,
      ongoingSourceCount: 0,
      clusters: [],
      scatter: [],
      myPointIndex: null,
      me: null,
    });
    render(
      <BootstrapProvider bootstrap={makeDetailBootstrap({ portraitPublished: true, view: 'portrait' })}>
        <CourseDetailPage />
      </BootstrapProvider>,
    );

    expect(await screen.findByText('暂未纳入统计题目集')).toBeTruthy();
    expect(screen.queryByText('你不在本课程统计名单内')).toBeNull();
  });
});
