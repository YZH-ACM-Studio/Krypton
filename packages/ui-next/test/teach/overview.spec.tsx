import { StrictMode, useState } from 'react';
import type { ProblemKind, SetCodePolicy, SetDrawPool, TeachTab, TeachType } from '@hydrooj/common';
import { teachStatusOf } from '@hydrooj/common';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import type {
  TeachAudienceSummary,
  TeachLinks,
  TeachPaper,
  TeachPaperProblem,
  TeachStats,
  TeachWorkbenchPayload,
} from '@/pages/teach/model';
import { paperFromPayload, paperSummary } from '@/pages/teach/paper';
import {
  OverviewPassRates,
  type PassRateProblemSelection,
  type PassRateViewState,
} from '@/pages/teach/tabs/overview-pass-rates';
import { OverviewTab, readinessItems } from '@/pages/teach/tabs/overview';

const NOW_ISO = '2031-06-15T00:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SLACK_MS = 20_000;
const DAY_MS = 24 * HOUR_MS;
const MISSING = '\u2014';
const SEPARATOR = ' \u00B7 ';
const COPY_LINE = '复制自 王老师《数据结构 小测 3》';
const READINESS_DESCRIPTION = '开始前确认这几项。点「去处理」直接跳到对应页签。';
const NO_PROBLEM_DETAIL = '去「题目」页签加题';
const PASS_MISSING_DETAIL = '不设则没有补考，只看是否交卷';
const VIGIL_OFF_DETAIL = '未开启 · 在「高级」里配置';
const PERSONAL_DETAIL = '学生点「开始作答」后计时';
const LATE_DENIED_DETAIL = '截止后不能再提交';
const LOCK_OFF_DETAIL = '在「设置」里可以设置';
const INTEGRITY_DETAIL = '在「高级」里配置';
const REDEEM_DETAIL = '在「高级」里管理兑换码';
const THREE_DAYS = '3 天 4 小时';
const TWO_HOURS = '2 小时 5 分钟';
const LAYOUT_CLASS = 'lg:grid-cols-[minmax(0,1fr)_20rem]';
const OWNER_NAME = '陈老师';
const GROUP_NAME = '软工 2501';
const OTHER_GROUP = '计科 2401';
const SCHOOL_NAME = '中国民航大学';
const FIRST_TITLE = '括号匹配';
const SECOND_TITLE = '表达式求值';

const IDS: Record<TeachType, string> = {
  practice: '64b7c3a2e4b0f96d1a2c3d15',
  homework: '64b7c3a2e4b0f96d1a2c3d12',
  exam: '64b7c3a2e4b0f96d1a2c3d11',
  acm: '64b7c3a2e4b0f96d1a2c3d13',
  oi: '64b7c3a2e4b0f96d1a2c3d14',
};

type AudienceMode = TeachAudienceSummary['mode'];
type EntryMode = 'open' | 'client_required';

interface Fixture {
  type: TeachType;
  id?: string;
  rule?: string;
  title?: string;
  beginAt?: string | null;
  endAt?: string | null;
  durationMinutes?: number | null;
  penaltySince?: string | null;
  lockAt?: string | null;
  audienceMode?: AudienceMode;
  groupNames?: string[];
  schoolNames?: string[];
  boundStudentCount?: number | null;
  maintainers?: Array<{ uid: number; name: string }>;
  copiedFrom?: TeachWorkbenchPayload['container']['copiedFrom'];
  schoolShared?: TeachWorkbenchPayload['container']['schoolShared'];
  examPassScore?: number | null;
  examAttemptLimit?: number | null;
  vigilEnabled?: boolean;
  entryMode?: EntryMode;
  problems?: TeachPaperProblem[];
  stages?: TeachPaper['stages'];
  examPaperQuotas?: TeachPaper['examPaperQuotas'];
  drawPools?: SetDrawPool[];
  setCodePolicy?: SetCodePolicy | null;
  setPurpose?: 'homework' | 'exam' | 'contest' | null;
  participationMode?: 'individual' | 'team';
  participantCount?: number;
  startedCount?: number | null;
  finalizedCount?: number | null;
  submittedCount?: number | null;
  recordCount?: number | null;
  audienceCount?: number | null;
  problemStats?: TeachStats['problemStats'];
  statsUnavailable?: boolean;
  statsError?: string;
  canGrade?: boolean;
  canViewGrades?: boolean;
  canViewRoster?: boolean;
  redemption?: string | null;
  ownerName?: string;
  setPublication?: 'draft' | 'published' | null;
}

interface StatPair {
  label: string;
  value: string;
}

let fetchMock: ReturnType<typeof vi.fn> = vi.fn();

function at(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

function problem(
  docId: number,
  title: string,
  score: number | null,
  kind: ProblemKind = 'programming',
  options?: { excluded?: boolean; pid?: string },
): TeachPaperProblem {
  return {
    docId,
    pid: options?.pid ?? `P${docId}`,
    title,
    kind,
    score,
    ...(options?.excluded ? { excluded: true } : {}),
    hidden: false,
    mine: true,
    difficulty: null,
  };
}

function defaultRule(type: TeachType): string {
  if (type === 'practice') return 'problem_set';
  return type;
}

function defaultScore(type: TeachType): number | null {
  if (type === 'acm' || type === 'practice') return null;
  return 20;
}

function build(spec: Fixture): TeachWorkbenchPayload {
  const type = spec.type;
  const id = spec.id ?? IDS[type];
  const problems = spec.problems ?? [problem(101, FIRST_TITLE, defaultScore(type))];
  const mode = spec.audienceMode ?? 'all';
  const boundStudentCount = spec.boundStudentCount !== undefined
    ? spec.boundStudentCount
    : (mode === 'groups' ? 41 : null);
  const beginAt = spec.beginAt !== undefined ? spec.beginAt : (type === 'practice' ? null : at(-HOUR_MS));
  const endAt = spec.endAt !== undefined ? spec.endAt : (type === 'practice' ? null : at(3 * DAY_MS + 4 * HOUR_MS + SLACK_MS));
  const canGrade = spec.canGrade ?? false;
  const redemption = type === 'practice' ? (spec.redemption ?? null) : null;
  const links: TeachLinks = {
    studentView: `/student/${id}`,
    scoreboard: type === 'practice' ? null : `/scoreboard/${id}`,
    manage: type === 'homework' || type === 'practice' ? null : `/manage/${id}`,
    users: type === 'homework' || type === 'practice' ? null : `/users/${id}`,
    clarification: type === 'homework' || type === 'practice' ? null : `/clarification/${id}`,
    grading: canGrade ? `/grading/${id}` : null,
    teams: null,
    balloon: type === 'acm' ? `/balloon/${id}` : null,
    print: type === 'acm' || type === 'oi' ? `/print/${id}` : null,
    code: type === 'acm' || type === 'oi' ? `/code/${id}` : null,
    files: `/files/${id}`,
    redemption,
  };
  const stages = spec.stages !== undefined
    ? spec.stages
    : (type === 'practice'
      ? [{ id: 1, title: '阶段一', requireIds: [], pids: problems.map((entry) => entry.docId) }]
      : null);
  const audienceCount = spec.audienceCount !== undefined ? spec.audienceCount : boundStudentCount;
  const personal = spec.durationMinutes !== undefined ? spec.durationMinutes : null;
  return {
    container: {
      type,
      id,
      rule: spec.rule ?? defaultRule(type),
      title: spec.title ?? '题目集',
      status: teachStatusOf({ type, beginAt, endAt }, new Date(NOW_MS)),
      beginAt,
      endAt,
      durationMinutes: personal,
      penaltySince: spec.penaltySince !== undefined ? spec.penaltySince : (type === 'homework' ? endAt : null),
      lockAt: spec.lockAt !== undefined ? spec.lockAt : null,
      audience: {
        mode,
        groupNames: spec.groupNames ?? (mode === 'groups' ? [GROUP_NAME] : []),
        schoolNames: spec.schoolNames ?? (mode === 'schools' ? [SCHOOL_NAME] : []),
        boundStudentCount,
      },
      owner: { uid: 7, name: spec.ownerName ?? OWNER_NAME },
      maintainers: spec.maintainers ?? [],
      createdAt: '2026-10-09T04:00:00.000Z',
      schoolShared: spec.schoolShared ?? null,
      copiedFrom: spec.copiedFrom ?? null,
      examPassScore: type === 'exam' ? (spec.examPassScore ?? null) : null,
      examAttemptLimit: type === 'exam' ? (spec.examAttemptLimit ?? null) : null,
      participationMode: spec.participationMode ?? 'individual',
      vigilEnabled: spec.vigilEnabled ?? false,
      entryMode: spec.entryMode ?? 'open',
      ...(spec.setPublication !== undefined ? { setPublication: spec.setPublication } : {}),
      ...(spec.setCodePolicy !== undefined ? { setCodePolicy: spec.setCodePolicy } : {}),
      ...(spec.setPurpose !== undefined ? { setPurpose: spec.setPurpose } : {}),
      links,
    },
    paper: {
      problems,
      stages,
      ...(spec.drawPools !== undefined ? { drawPools: spec.drawPools } : {}),
      examPaperQuotas: spec.examPaperQuotas !== undefined ? spec.examPaperQuotas : null,
    },
    stats: spec.statsUnavailable ? null : {
      participantCount: spec.participantCount ?? 12,
      startedCount: spec.startedCount !== undefined ? spec.startedCount : (type === 'exam' || personal !== null ? 4 : null),
      finalizedCount: spec.finalizedCount !== undefined ? spec.finalizedCount : (type === 'exam' ? 6 : null),
      submittedCount: spec.submittedCount !== undefined ? spec.submittedCount : (type === 'practice' ? null : 8),
      recordCount: spec.recordCount !== undefined ? spec.recordCount : (type === 'practice' ? null : 15),
      audienceCount,
      problemStats: spec.problemStats !== undefined ? spec.problemStats : null,
    },
    ...(spec.statsError !== undefined ? { statsError: spec.statsError } : {}),
    capabilities: {
      canDelete: true,
      canShare: true,
      canGrade,
      ...(spec.canViewGrades !== undefined ? { canViewGrades: spec.canViewGrades } : {}),
      ...(spec.canViewRoster !== undefined ? { canViewRoster: spec.canViewRoster } : {}),
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: false,
    },
  };
}

function classTokens(element: Element): string[] {
  return (element.getAttribute('class') ?? '').split(/\s+/).filter((token) => token.length > 0);
}

function elementWithTokens(tokens: readonly string[]): HTMLElement {
  const found = [...document.querySelectorAll('*')].find((element) => {
    const actual = classTokens(element);
    return tokens.every((token) => actual.includes(token));
  });
  if (!(found instanceof HTMLElement)) throw new TypeError(tokens.join(' '));
  return found;
}

function panelByHeading(title: string): HTMLElement {
  const heading = screen.getByRole('heading', { name: title });
  const panel = heading.closest('[data-slot="panel"]');
  if (!(panel instanceof HTMLElement)) throw new TypeError(title);
  return panel;
}

function readinessRow(title: string): HTMLElement {
  const panel = panelByHeading('准备情况');
  const titleNode = within(panel).getByText(title, { exact: true });
  let current: HTMLElement | null = titleNode;
  let best: HTMLElement | null = null;
  let bestCount = 0;
  while (current && panel.contains(current)) {
    const parent = current.parentElement;
    if (parent) {
      const iconRows = [...parent.children].filter((child) => child instanceof HTMLElement && child.querySelector('svg'));
      if (iconRows.length > bestCount && iconRows.some((row) => row.contains(titleNode))) {
        const match = iconRows.find((row) => row.contains(titleNode));
        if (match instanceof HTMLElement) {
          best = match;
          bestCount = iconRows.length;
        }
      }
    }
    current = current.parentElement;
  }
  if (!best) throw new TypeError(`readiness row ${title}`);
  return best;
}

function expectIcon(row: HTMLElement, iconClass: string, toneClass: string) {
  const icon = [...row.querySelectorAll('svg')].find((svg) => classTokens(svg).includes(iconClass));
  if (!(icon instanceof SVGElement)) throw new TypeError(iconClass);
  const tokens = classTokens(icon);
  expect(tokens).toContain(iconClass);
  expect(tokens).toContain(toneClass);
  expect(tokens).toContain('size-4');
  expect(tokens).toContain('shrink-0');
}

function statsGrid(): HTMLElement {
  const grids = [...document.querySelectorAll('*')].filter((element) => {
    const tokens = classTokens(element);
    return tokens.includes('grid-cols-2') && tokens.includes('md:grid-cols-4');
  });
  const last = grids.at(-1);
  if (!(last instanceof HTMLElement)) throw new TypeError('stat grid');
  return last;
}

function statPairs(): StatPair[] {
  return [...statsGrid().querySelectorAll('.text-2xl')].map((node) => {
    const root = node.parentElement?.parentElement;
    const label = root?.querySelector('.text-xs');
    return {
      label: (label?.textContent ?? '').trim(),
      value: (node.textContent ?? '').trim(),
    };
  });
}

function detailFor(term: string): string {
  const panel = panelByHeading('基本信息');
  const label = within(panel).getByText(term, { exact: true });
  expect(label.tagName).toBe('DT');
  const value = label.parentElement?.querySelector('dd');
  if (!(value instanceof HTMLElement)) throw new TypeError(term);
  return (value.textContent ?? '').trim();
}

function controlNames(panel: HTMLElement): string[] {
  return [...panel.querySelectorAll('a, button')].map((node) => (node.textContent ?? '').replace(/\s+/g, '').trim());
}

function controlByName(panel: HTMLElement, name: string): HTMLElement {
  const found = within(panel).queryByRole('button', { name }) ?? within(panel).queryByRole('link', { name });
  if (!(found instanceof HTMLElement)) throw new TypeError(name);
  return found;
}

function bootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: NOW_ISO,
    user: {
      id: 7,
      name: 'teacher',
      signedIn: true,
    } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'teach_workbench.html', data: {} },
  };
}

function renderOverview(payload: TeachWorkbenchPayload, onNavigateTab: (tab: TeachTab) => void = vi.fn()) {
  // BootstrapProvider mounts the single DialogHost; unmount the previous tree before rendering another one.
  cleanup();
  return render(
    <BootstrapProvider bootstrap={bootstrap()}>
      <OverviewTab payload={payload} onNavigateTab={onNavigateTab} />
    </BootstrapProvider>,
  );
}

function expectNoPrimary() {
  const root = elementWithTokens([LAYOUT_CLASS]);
  expect(root.querySelector('[data-slot="button"][data-variant="primary"]')).toBeNull();
}

function addedDetail(payload: TeachWorkbenchPayload): string {
  const summary = paperSummary(paperFromPayload(payload.paper, payload.container));
  const prefix = `共 ${payload.paper.problems.length} 道${SEPARATOR}`;
  return summary.startsWith(prefix) ? summary.slice(prefix.length) : summary;
}

beforeEach(() => {
  fetchMock = vi.fn(() => Promise.resolve(new Response('{}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })));
  vi.stubGlobal('fetch', fetchMock);
});

describe('readiness items', () => {
  it('puts an unset exam pass line on the settings tab', async () => {
    const payload = build({
      type: 'exam',
      problems: [problem(101, FIRST_TITLE, 20), problem(102, SECOND_TITLE, 20)],
      audienceMode: 'groups',
      examPassScore: null,
      vigilEnabled: false,
    });
    expect(addedDetail(payload)).toBe('满分 40');
    expect(readinessItems(payload)).toEqual([
      { state: 'ok', title: '已添加 2 道题', detail: '满分 40', tab: null },
      { state: 'ok', title: '已指定 1 个用户组', detail: `${GROUP_NAME} · 共 41 名已绑定学生`, tab: null },
      { state: 'todo', title: '还没设置及格线', detail: PASS_MISSING_DETAIL, tab: 'settings' },
      { state: 'opt', title: '机房监考（可选）', detail: VIGIL_OFF_DETAIL, tab: 'advanced' },
    ]);
  });

  it('makes zero problems the first todo for every type', async () => {
    const types: TeachType[] = ['practice', 'homework', 'exam', 'acm', 'oi'];
    for (const type of types) {
      const items = readinessItems(build({ type, problems: [] }));
      expect(items[0], type).toEqual({
        state: 'todo',
        title: '还没有题目',
        detail: NO_PROBLEM_DETAIL,
        tab: 'problems',
      });
    }
  });

  it('describes a pass line, an open vigil room, and a school audience', async () => {
    const payload = build({
      type: 'exam',
      audienceMode: 'schools',
      examPassScore: 60,
      examAttemptLimit: 3,
      vigilEnabled: true,
      entryMode: 'open',
    });
    expect(readinessItems(payload)).toEqual([
      { state: 'ok', title: '已添加 1 道题', detail: '满分 20', tab: null },
      { state: 'ok', title: `给谁做：${SCHOOL_NAME}`, detail: '按学生记录所在学校', tab: null },
      { state: 'ok', title: '及格线 60 分', detail: '最多考 3 次', tab: null },
      { state: 'ok', title: '已开启机房监考', detail: '普通网页可进入', tab: null },
    ]);
  });

  it('requires the client when vigil entry is client required', async () => {
    const items = readinessItems(build({
      type: 'exam',
      problems: [],
      examPassScore: 60,
      examAttemptLimit: 2,
      vigilEnabled: true,
      entryMode: 'client_required',
    }));
    expect(items[3]).toEqual({
      state: 'ok',
      title: '已开启机房监考',
      detail: '必须通过客户端进入',
      tab: null,
    });
  });

  it('sends redeem-only audience to the advanced tab', async () => {
    const items = readinessItems(build({
      type: 'exam',
      audienceMode: 'redeem_only',
      examPassScore: null,
    }));
    expect(items[1]).toEqual({
      state: 'opt',
      title: '只能通过兑换码进入',
      detail: REDEEM_DETAIL,
      tab: 'advanced',
    });
  });

  it('keeps every group name and the bound-student count', async () => {
    const items = readinessItems(build({
      type: 'homework',
      audienceMode: 'groups',
      groupNames: [OTHER_GROUP, GROUP_NAME],
      boundStudentCount: 72,
    }));
    const audience = items[1];
    expect(audience).toMatchObject({ state: 'ok', title: '已指定 2 个用户组', tab: null });
    expect(audience?.detail).toContain(OTHER_GROUP);
    expect(audience?.detail).toContain(GROUP_NAME);
    expect(audience?.detail.endsWith(' · 共 72 名已绑定学生')).toBe(true);
  });

  it('lets everyone log in when the audience is all', async () => {
    const items = readinessItems(build({ type: 'acm', audienceMode: 'all' }));
    expect(items[1]).toEqual({ state: 'ok', title: '给谁做：所有人', detail: '登录即可看到', tab: null });
  });

  it('uses the draw summary without the plain problem prefix', async () => {
    const payload = build({
      type: 'exam',
      problems: [problem(101, FIRST_TITLE, 10), problem(102, SECOND_TITLE, 10)],
      examPaperQuotas: { programming: 1 },
      examPassScore: 60,
      examAttemptLimit: 1,
      vigilEnabled: true,
      entryMode: 'client_required',
    });
    expect(addedDetail(payload)).toBe('题库 2 道 · 每人 1 道 · 满分 10');
    expect(readinessItems(payload)[0]).toEqual({
      state: 'ok',
      title: '已添加 2 道题',
      detail: '题库 2 道 · 每人 1 道 · 满分 10',
      tab: null,
    });
  });

  it('prefers a personal limit over a late window', async () => {
    const endAt = at(48 * HOUR_MS);
    const payload = build({
      type: 'homework',
      problems: [problem(101, FIRST_TITLE, 10), problem(102, SECOND_TITLE, 15)],
      durationMinutes: 90,
      penaltySince: at(0),
      endAt,
      audienceMode: 'groups',
    });
    expect(addedDetail(payload)).toBe('满分 25');
    expect(readinessItems(payload)).toEqual([
      { state: 'ok', title: '已添加 2 道题', detail: '满分 25', tab: null },
      { state: 'ok', title: '已指定 1 个用户组', detail: `${GROUP_NAME} · 共 41 名已绑定学生`, tab: null },
      { state: 'ok', title: '个人限时 90 分钟', detail: PERSONAL_DETAIL, tab: null },
    ]);
  });

  it('marks homework without groups as a students todo', () => {
    const items = readinessItems(build({
      type: 'homework',
      audienceMode: 'all',
      groupNames: [],
    }));
    expect(items[1]).toEqual({
      state: 'todo',
      title: '尚未指定用户组',
      detail: '作业必须指定至少一个用户组，学生才能看到',
      tab: 'students',
    });
  });

  it('counts late hours from the penalty start to the end', async () => {
    const endAt = at(48 * HOUR_MS);
    const items = readinessItems(build({
      type: 'homework',
      durationMinutes: null,
      penaltySince: at(0),
      beginAt: at(-HOUR_MS),
      endAt,
      audienceMode: 'all',
    }));
    expect(items[2]).toEqual({
      state: 'ok',
      title: '允许迟交',
      detail: '截止后 48 小时内按规则扣分',
      tab: null,
    });
  });

  it('rejects late work when the penalty window is not later than the end', async () => {
    const endAt = at(DAY_MS);
    const sameEnd = readinessItems(build({
      type: 'homework',
      durationMinutes: null,
      penaltySince: endAt,
      endAt,
      audienceMode: 'all',
    }));
    const missingPenalty = readinessItems(build({
      type: 'homework',
      durationMinutes: null,
      penaltySince: null,
      endAt,
      audienceMode: 'all',
    }));
    const denied = { state: 'ok', title: '不允许迟交', detail: LATE_DENIED_DETAIL, tab: null };
    expect(sameEnd[2]).toEqual(denied);
    expect(missingPenalty[2]).toEqual(denied);
  });

  it('reports an acm lock and leaves an unlocked contest as optional', async () => {
    const endAt = at(10 * HOUR_MS);
    const locked = build({
      type: 'acm',
      problems: [problem(101, FIRST_TITLE, null), problem(102, SECOND_TITLE, null)],
      audienceMode: 'all',
      vigilEnabled: false,
      endAt,
      beginAt: at(-5 * HOUR_MS),
      lockAt: at(10 * HOUR_MS - 60 * MINUTE_MS),
    });
    expect(addedDetail(locked)).toBe('A\u2013B');
    expect(readinessItems(locked)).toEqual([
      { state: 'ok', title: '已添加 2 道题', detail: 'A\u2013B', tab: null },
      { state: 'ok', title: '给谁做：所有人', detail: '登录即可看到', tab: null },
      { state: 'opt', title: '机房监考（可选）', detail: VIGIL_OFF_DETAIL, tab: 'advanced' },
      { state: 'ok', title: '封榜', detail: '结束前 60 分钟', tab: null },
    ]);
    const unlocked = readinessItems(build({
      type: 'acm',
      lockAt: null,
      vigilEnabled: true,
      entryMode: 'client_required',
      audienceMode: 'all',
    }));
    expect(unlocked[2]).toEqual({
      state: 'ok',
      title: '已开启机房监考',
      detail: '必须通过客户端进入',
      tab: null,
    });
    expect(unlocked[3]).toEqual({
      state: 'opt',
      title: '不封榜',
      detail: LOCK_OFF_DETAIL,
      tab: 'settings',
    });
    const configuredUnlocked = readinessItems(build({
      type: 'acm',
      lockAt: null,
      setPublication: 'published',
      audienceMode: 'all',
    }));
    expect(configuredUnlocked[3]).toEqual({
      state: 'opt',
      title: '不封榜',
      detail: '在「学生与权限」里可以设置',
      tab: 'students',
    });
  });

  it('keeps practice integrity optional and strips a multi-stage summary', async () => {
    const staged = build({
      type: 'practice',
      problems: [problem(101, FIRST_TITLE, null), problem(102, SECOND_TITLE, null)],
      stages: [
        { id: 1, title: '基础', requireIds: [], pids: [101] },
        { id: 2, title: '进阶', requireIds: [1], pids: [102] },
      ],
      audienceMode: 'all',
    });
    expect(addedDetail(staged)).toBe('2 个阶段');
    expect(readinessItems(staged)).toEqual([
      { state: 'ok', title: '已添加 2 道题', detail: '2 个阶段', tab: null },
      { state: 'ok', title: '给谁做：所有人', detail: '登录即可看到', tab: null },
      { state: 'opt', title: '真实性训练策略（可选）', detail: INTEGRITY_DETAIL, tab: 'advanced' },
    ]);
    const singleStage = build({
      type: 'practice',
      problems: [problem(101, FIRST_TITLE, null), problem(102, SECOND_TITLE, null)],
      stages: [{ id: 1, title: '阶段一', requireIds: [], pids: [101, 102] }],
    });
    expect(readinessItems(singleStage)[0]?.detail).toBe('共 2 道');
  });

  it('does not mix exam, homework, acm, and practice rows', async () => {
    const titles = (payload: TeachWorkbenchPayload) => readinessItems(payload).map((entry) => entry.title);
    expect(titles(build({ type: 'oi', vigilEnabled: false }))).toEqual([
      '已添加 1 道题',
      '给谁做：所有人',
      '机房监考（可选）',
    ]);
    expect(titles(build({ type: 'homework', durationMinutes: null, audienceMode: 'all' }))).not.toContain('机房监考（可选）');
    expect(titles(build({ type: 'practice' }))).not.toContain('机房监考（可选）');
    expect(titles(build({ type: 'exam', examPassScore: null }))).not.toContain('不封榜');
    expect(titles(build({ type: 'acm', lockAt: null }))).not.toContain('还没设置及格线');
  });
});

describe('overview readiness', () => {
  it('opens settings from the missing pass-line action', async () => {
    const payload = build({ type: 'exam', examPassScore: null, vigilEnabled: false, audienceMode: 'groups' });
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    renderOverview(payload, onNavigateTab);
    expect(screen.getByText(READINESS_DESCRIPTION)).toBeInTheDocument();
    const passRow = readinessRow('还没设置及格线');
    expectIcon(passRow, 'lucide-circle-alert', 'text-warning-fg');
    expect(classTokens(within(passRow).getByText('还没设置及格线'))).toContain('text-sm');
    expect(classTokens(within(passRow).getByText(PASS_MISSING_DETAIL))).toEqual(expect.arrayContaining(['text-xs', 'text-fg-subtle']));
    const action = within(passRow).getByRole('button', { name: '去处理' });
    expect(action).toHaveAttribute('data-variant', 'secondary');
    expect(action).toHaveAttribute('data-size', 'sm');
    await userEvent.setup().click(action);
    expect(onNavigateTab).toHaveBeenCalledWith('settings');
    expect(readinessItems(payload).some((entry) => entry.title === '还没设置及格线' && entry.tab === 'settings')).toBe(true);
  });

  it('opens the tab stored on each ready action', async () => {
    const payload = build({ type: 'exam', problems: [], examPassScore: null, vigilEnabled: false });
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    renderOverview(payload, onNavigateTab);
    const linked = readinessItems(payload).filter((entry) => entry.tab !== null);
    const buttons = within(panelByHeading('准备情况')).getAllByRole('button', { name: '去处理' });
    expect(buttons).toHaveLength(linked.length);
    const user = userEvent.setup();
    for (let index = 0; index < buttons.length; index += 1) {
      const button = buttons[index];
      const entry = linked[index];
      if (!button || !entry?.tab) throw new TypeError('readiness action');
      await user.click(button);
      expect(onNavigateTab).toHaveBeenLastCalledWith(entry.tab);
    }
    expectIcon(readinessRow('还没有题目'), 'lucide-circle-alert', 'text-warning-fg');
    expectIcon(readinessRow('给谁做：所有人'), 'lucide-circle-check', 'text-success-fg');
    expectIcon(readinessRow('机房监考（可选）'), 'lucide-circle', 'text-fg-subtle');
  });

  it('hides the action when a row has no tab', async () => {
    renderOverview(build({
      type: 'homework',
      audienceMode: 'groups',
      durationMinutes: null,
      penaltySince: null,
    }));
    expect(screen.queryByRole('button', { name: '去处理' })).toBeNull();
    expectIcon(readinessRow('不允许迟交'), 'lucide-circle-check', 'text-success-fg');
  });
});

describe('pass rates', () => {
  it('skips practice and numbers acm problems a and b', async () => {
    const stats = [
      { docId: 102, accepted: 0, attempted: 5 },
      { docId: 101, accepted: 3, attempted: 4 },
    ];
    const practice = build({
      type: 'practice',
      problems: [problem(101, FIRST_TITLE, null), problem(102, SECOND_TITLE, null)],
      problemStats: stats,
    });
    renderOverview(practice);
    expect(screen.queryByRole('heading', { name: '各题通过率' })).toBeNull();

    const acm = build({
      type: 'acm',
      problems: [problem(101, FIRST_TITLE, null), problem(102, SECOND_TITLE, null)],
      problemStats: stats,
      participantCount: 214,
      recordCount: 1931,
    });
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    renderOverview(acm, onNavigateTab);
    const panel = panelByHeading('各题通过率');
    expect(within(panel).getByText('通过 / 尝试')).toBeInTheDocument();
    expect(within(panel).getByText('（人）')).toBeInTheDocument();
    expect(within(panel).getByText('通过率')).toBeInTheDocument();
    const grades = within(panel).getByRole('button', { name: '看成绩' });
    expect(grades).toHaveAttribute('data-variant', 'ghost');
    expect(grades).toHaveAttribute('data-size', 'sm');
    await userEvent.setup().click(grades);
    expect(onNavigateTab).toHaveBeenCalledWith('grades');

    const first = within(panel).getByText(FIRST_TITLE, { exact: true });
    const second = within(panel).getByText(SECOND_TITLE, { exact: true });
    expect(classTokens(first)).toContain('truncate');
    expect(classTokens(second)).toContain('truncate');
    const letterA = within(panel).getByText('A', { exact: true });
    const letterB = within(panel).getByText('B', { exact: true });
    expect(letterA.compareDocumentPosition(letterB) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(letterA.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(classTokens(within(panel).getByText('3 / 4', { exact: true }))).toEqual(expect.arrayContaining(['tabular', 'text-xs']));
    expect(classTokens(within(panel).getByText('0 / 5', { exact: true }))).toEqual(expect.arrayContaining(['tabular', 'text-xs']));
    expect(within(panel).getByText('75%', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('0%', { exact: true })).toBeInTheDocument();

    const barFor = (titleNode: HTMLElement): HTMLElement => {
      let current: HTMLElement | null = titleNode;
      while (current && panel.contains(current)) {
        const bars = [...current.querySelectorAll('[role="progressbar"]')];
        const only = bars.length === 1 ? bars[0] : null;
        if (only instanceof HTMLElement) return only;
        current = current.parentElement;
      }
      throw new TypeError('progress');
    };
    const firstBar = barFor(first);
    const secondBar = barFor(second);
    expect(firstBar).toHaveAttribute('aria-valuenow', '75');
    expect(secondBar).toHaveAttribute('aria-valuenow', '0');
    expect(classTokens(firstBar)).toContain('h-1');
    expect(classTokens(secondBar)).toContain('h-1');
    expect(classTokens(firstBar.parentElement as Element)).toEqual(expect.arrayContaining(['hidden', 'sm:block']));
  });

  it('numbers homework rows from the paper order', async () => {
    renderOverview(build({
      type: 'homework',
      problems: [problem(101, FIRST_TITLE, 10), problem(102, SECOND_TITLE, 10)],
      problemStats: [
        { docId: 102, accepted: 1, attempted: 2 },
        { docId: 101, accepted: 2, attempted: 2 },
      ],
      audienceCount: 41,
      submittedCount: 8,
      durationMinutes: null,
    }));
    expect(screen.getByRole('heading', { name: '各题通过率' })).toBeInTheDocument();
    expect(screen.getByText('7-1', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('7-2', { exact: true })).toBeInTheDocument();
    expect(screen.queryByText('A', { exact: true })).toBeNull();
    const firstNumber = screen.getByText('7-1', { exact: true });
    const secondNumber = screen.getByText('7-2', { exact: true });
    expect(firstNumber.compareDocumentPosition(secondNumber) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows 5 fixed problems on one page directly without a pager (A81)', async () => {
    const problems = Array.from({ length: 5 }, (_, index) => problem(201 + index, `固定题 ${index + 1}`, 20, 'programming'));
    const stats = [
      { docId: 201, accepted: 94, attempted: 98 },
      { docId: 202, accepted: 76, attempted: 91 },
      { docId: 203, accepted: 59, attempted: 88 },
      { docId: 204, accepted: 21, attempted: 75 },
      { docId: 205, accepted: 0, attempted: 0 },
    ];
    renderOverview(build({ type: 'homework', problems, problemStats: stats }));
    const panel = panelByHeading('各题通过率');
    expect(panel.textContent).toContain('编程题 · 全部为固定题');
    expect(panel.textContent).toContain('每人 5 题');
    expect(panel.querySelectorAll('[data-pass-rate-row="problem"]')).toHaveLength(5);
    expect(within(panel).queryByRole('button', { name: '上一页' })).toBeNull();
    expect(within(panel).queryByRole('button', { name: '下一页' })).toBeNull();
    expect(within(panel).getByText('7-1', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('7-5', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('96%', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText(MISSING, { exact: true })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('paginates 120 single-kind fixed problems directly at 6 DOM rows per page (A81)', async () => {
    const problems = Array.from({ length: 120 }, (_, index) => problem(1001 + index, `单选第 ${index + 1} 题`, 1, 'single'));
    const stats = problems.map((entry, index) => ({
      docId: entry.docId,
      accepted: index % 5,
      attempted: 5,
    }));
    renderOverview(build({ type: 'exam', problems, problemStats: stats }));
    const panel = panelByHeading('各题通过率');
    expect(panel.textContent).toContain('单选题 · 全部为固定题');
    expect(panel.textContent).toContain('每人 120 题');
    expect(within(panel).queryByRole('button', { name: /全部题区/ })).toBeNull();
    expect(panel.querySelectorAll('[data-pass-rate-row="problem"]')).toHaveLength(6);
    expect(within(panel).getByText('1–6 / 120 道题')).toBeInTheDocument();
    expect(within(panel).getByText('单选第 1 题', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('单选第 6 题', { exact: true })).toBeInTheDocument();
    expect(within(panel).queryByText('单选第 7 题', { exact: true })).toBeNull();

    const user = userEvent.setup();
    const prev = within(panel).getByRole('button', { name: '上一页' });
    const next = within(panel).getByRole('button', { name: '下一页' });
    expect(prev).toBeDisabled();
    expect(next).toBeEnabled();

    await user.click(next);
    expect(panel.querySelectorAll('[data-pass-rate-row="problem"]')).toHaveLength(6);
    expect(within(panel).getByText('7–12 / 120 道题')).toBeInTheDocument();
    expect(within(panel).getByText('单选第 7 题', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('单选第 12 题', { exact: true })).toBeInTheDocument();
    expect(within(panel).queryByText('单选第 1 题', { exact: true })).toBeNull();
    expect(prev).toBeEnabled();

    await user.click(within(panel).getByRole('combobox', { name: '跳转到指定页' }));
    await user.click(screen.getByRole('option', { name: '20 / 20' }));
    expect(panel.querySelectorAll('[data-pass-rate-row="problem"]')).toHaveLength(6);
    expect(within(panel).getByText('115–120 / 120 道题')).toBeInTheDocument();
    expect(within(panel).getByText('单选第 115 题', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('单选第 120 题', { exact: true })).toBeInTheDocument();
    expect(next).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('summarizes multi-kind large fixed papers by kind first and drills into paginated problems', async () => {
    const problems = [
      ...Array.from({ length: 8 }, (_, index) => problem(2001 + index, `单选固定 ${index + 1}`, 2, 'single')),
      ...Array.from({ length: 4 }, (_, index) => problem(2101 + index, `编程固定 ${index + 1}`, 10, 'programming')),
    ];
    const stats = problems.map((entry) => ({ docId: entry.docId, accepted: 3, attempted: 6 }));
    renderOverview(build({ type: 'exam', problems, problemStats: stats }));
    const panel = panelByHeading('各题通过率');
    expect(panel.textContent).toContain('每人 12 题');
    expect(within(panel).getByText('（题次）')).toBeInTheDocument();
    expect(panel.querySelectorAll('[data-pass-rate-row="section"]')).toHaveLength(2);
    expect(within(panel).queryByText('单选固定 1')).toBeNull();

    const user = userEvent.setup();
    await user.click(within(panel).getByRole('button', { name: /单选题/ }));
    expect(within(panel).getByText('（人）')).toBeInTheDocument();
    expect(panel.querySelectorAll('[data-pass-rate-row="problem"]')).toHaveLength(6);
    expect(within(panel).getByText('1–6 / 8 道题')).toBeInTheDocument();
    expect(within(panel).getByText('2-1', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('单选固定 1', { exact: true })).toBeInTheDocument();
  });

  it('shows 4 fixed + 200 candidates in 4 pools as 14 per student and paginates 80 candidates inside the pool (A82)', async () => {
    const fixedSingle = Array.from({ length: 2 }, (_, i) => problem(3001 + i, `单选固定 ${i + 1}`, 2, 'single'));
    const poolLoop = Array.from({ length: 80 }, (_, i) => problem(3101 + i, `循环候选 ${i + 1}`, 2, 'single'));
    const poolPtr = Array.from({ length: 60 }, (_, i) => problem(3201 + i, `指针候选 ${i + 1}`, 2, 'single'));
    const poolFill = Array.from({ length: 40 }, (_, i) => problem(3301 + i, `填空候选 ${i + 1}`, 5, 'program_fill'));
    const fixedCode = Array.from({ length: 2 }, (_, i) => problem(3401 + i, `编程固定 ${i + 1}`, 10, 'programming'));
    const poolCode = Array.from({ length: 20 }, (_, i) => problem(3501 + i, `综合候选 ${i + 1}`, 10, 'programming'));
    const problems = [...fixedSingle, ...poolLoop, ...poolPtr, ...poolFill, ...fixedCode, ...poolCode];
    const drawPools: SetDrawPool[] = [
      { id: 'pool-loop', name: '分支与循环', kind: 'single', count: 4, pids: poolLoop.map((p) => p.docId) },
      { id: 'pool-ptr', name: '数组与指针', kind: 'single', count: 3, pids: poolPtr.map((p) => p.docId) },
      { id: 'pool-fill', name: '常用算法', kind: 'program_fill', count: 2, pids: poolFill.map((p) => p.docId) },
      { id: 'pool-code', name: '综合应用', kind: 'programming', count: 1, pids: poolCode.map((p) => p.docId) },
    ];
    const stats = problems.map((entry) => ({ docId: entry.docId, accepted: 2, attempted: 4 }));
    renderOverview(build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems,
      drawPools,
      problemStats: stats,
    }));
    const panel = panelByHeading('各题通过率');
    expect(panel.textContent).toContain('4 道固定题 · 200 道候选题');
    expect(panel.textContent).toContain('每人 14 题');
    expect(panel.textContent).not.toContain('每人 204 题');
    // 6 sections across 3 kinds must all fit on page 1 because kind headings do not take page slots.
    expect(panel.querySelectorAll('[data-pass-rate-row="section"]')).toHaveLength(6);
    expect(within(panel).queryByRole('button', { name: '下一页' })).toBeNull();
    expect(within(panel).getByText('80 抽 4')).toBeInTheDocument();
    expect(within(panel).getByText('60 抽 3')).toBeInTheDocument();
    expect(within(panel).getByText('40 抽 2')).toBeInTheDocument();
    expect(within(panel).getByText('20 抽 1')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(panel).getByRole('button', { name: /分支与循环/ }));
    expect(within(panel).getByText('单选题 · 分支与循环 · 80 抽 4')).toBeInTheDocument();
    expect(panel.querySelectorAll('[data-pass-rate-row="problem"]')).toHaveLength(6);
    expect(within(panel).getByText('1–6 / 80 道题')).toBeInTheDocument();
    expect(within(panel).getByText('P3101', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('循环候选 1', { exact: true })).toBeInTheDocument();
    expect(within(panel).queryByText('循环候选 7', { exact: true })).toBeNull();

    await user.click(within(panel).getByRole('combobox', { name: '跳转到指定页' }));
    await user.click(screen.getByRole('option', { name: '14 / 14' }));
    expect(panel.querySelectorAll('[data-pass-rate-row="problem"]')).toHaveLength(2);
    expect(within(panel).getByText('79–80 / 80 道题')).toBeInTheDocument();
    expect(within(panel).getByText('P3180', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('循环候选 80', { exact: true })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps two same-name pools separate by pool id and identifies drawn candidates by docId/pid (A83)', async () => {
    const p1 = problem(4001, '同名池甲第一题', 2, 'single', { pid: 'P4001' });
    const p2 = problem(4002, '同名池甲第二题', 2, 'single', { pid: 'P4002' });
    const p3 = problem(4003, '同名池乙第一题', 2, 'single', { pid: 'P4003' });
    const p4 = problem(4004, '同名池乙第二题', 2, 'single', { pid: 'P4004' });
    const drawPools: SetDrawPool[] = [
      { id: 'single-alpha', name: '基础概念', kind: 'single', count: 1, pids: [4001, 4002] },
      { id: 'single-beta', name: '基础概念', kind: 'single', count: 1, pids: [4003, 4004] },
    ];
    // Out-of-order stats to confirm lookup is strictly by docId, never array position.
    const stats = [
      { docId: 4004, accepted: 0, attempted: 2 },
      { docId: 4002, accepted: 1, attempted: 2 },
      { docId: 4003, accepted: 1, attempted: 3 },
      { docId: 4001, accepted: 3, attempted: 4 },
    ];
    renderOverview(build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems: [p1, p2, p3, p4],
      drawPools,
      problemStats: stats,
    }));
    const panel = panelByHeading('各题通过率');
    const sectionButtons = [...panel.querySelectorAll('[data-pass-rate-row="section"]')];
    expect(sectionButtons).toHaveLength(2);
    expect(sectionButtons[0]).toHaveAttribute('data-section-id', 'pool:single-alpha');
    expect(sectionButtons[1]).toHaveAttribute('data-section-id', 'pool:single-beta');
    expect(sectionButtons[0]?.textContent).toContain('4 / 6');
    expect(sectionButtons[0]?.textContent).toContain('67%');
    expect(sectionButtons[1]?.textContent).toContain('1 / 5');
    expect(sectionButtons[1]?.textContent).toContain('20%');

    const user = userEvent.setup();
    await user.click(sectionButtons[1] as HTMLElement);
    expect(within(panel).getByText('P4003', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('同名池乙第一题', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('1 / 3', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('P4004', { exact: true })).toBeInTheDocument();
    expect(within(panel).queryByText('同名池甲第一题')).toBeNull();
  });

  it('ignores unquoted kinds in legacy quota draw papers', async () => {
    const problems = [
      ...Array.from({ length: 5 }, (_, i) => problem(5001 + i, `未配额判断 ${i + 1}`, 2, 'true_false')),
      ...Array.from({ length: 20 }, (_, i) => problem(5101 + i, `旧配额单选 ${i + 1}`, 2, 'single')),
      ...Array.from({ length: 10 }, (_, i) => problem(5201 + i, `旧配额编程 ${i + 1}`, 10, 'programming')),
    ];
    const stats = problems.map((entry) => ({ docId: entry.docId, accepted: 1, attempted: 2 }));
    renderOverview(build({
      type: 'exam',
      problems,
      examPaperQuotas: { single: 4, programming: 2 },
      problemStats: stats,
    }));
    const panel = panelByHeading('各题通过率');
    expect(panel.textContent).toContain('30 道候选题');
    expect(panel.textContent).toContain('每人 6 题');
    expect(panel.textContent).not.toContain('35 道候选题');
    expect(within(panel).queryByText('判断题')).toBeNull();
    expect(within(panel).getByText('20 抽 4')).toBeInTheDocument();
    expect(within(panel).getByText('10 抽 2')).toBeInTheDocument();
    expect(panel.querySelectorAll('[data-pass-rate-row="section"]')).toHaveLength(2);
  });

  it('computes weighted section pass rate (1/1 + 1/9 = 2/10 = 20%, not average 56%) (A84)', async () => {
    const problems = [
      problem(6001, '极简题', 5, 'single'),
      problem(6002, '高难陷阱题', 5, 'single'),
    ];
    const drawPools: SetDrawPool[] = [
      { id: 'weighted-pool', name: '加权校验池', kind: 'single', count: 1, pids: [6001, 6002] },
    ];
    const stats = [
      { docId: 6001, accepted: 1, attempted: 1 },
      { docId: 6002, accepted: 1, attempted: 9 },
    ];
    renderOverview(build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems,
      drawPools,
      problemStats: stats,
    }));
    const panel = panelByHeading('各题通过率');
    expect(within(panel).getByText('（题次）')).toBeInTheDocument();
    expect(within(panel).getByText('2 / 10', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('20%', { exact: true })).toBeInTheDocument();
    expect(within(panel).queryByText('56%')).toBeNull();
    expect(panel.querySelector('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '20');

    await userEvent.setup().click(within(panel).getByRole('button', { name: /加权校验池/ }));
    expect(within(panel).getByText('（人）')).toBeInTheDocument();
    expect(within(panel).getByText('1 / 1', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('100%', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('1 / 9', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('11%', { exact: true })).toBeInTheDocument();
  });

  it('excludes excluded problems from section totals and effective counts while keeping records visible in detail', async () => {
    const problems = [
      problem(7001, '有效题一', 5, 'single'),
      problem(7002, '有效题二', 5, 'single'),
      problem(7003, '已剔除旧题', 5, 'single', { excluded: true }),
    ];
    const drawPools: SetDrawPool[] = [
      { id: 'excl-pool', name: '含剔题池', kind: 'single', count: 1, pids: [7001, 7002, 7003] },
    ];
    const stats = [
      { docId: 7001, accepted: 1, attempted: 1 },
      { docId: 7002, accepted: 1, attempted: 9 },
      { docId: 7003, accepted: 10, attempted: 10 },
    ];
    renderOverview(build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems,
      drawPools,
      problemStats: stats,
    }));
    const panel = panelByHeading('各题通过率');
    expect(panel.textContent).toContain('2 道候选题');
    expect(panel.textContent).toContain('每人 1 题');
    expect(within(panel).getByText('2 抽 1')).toBeInTheDocument();
    expect(within(panel).getByText('2 / 10', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('20%', { exact: true })).toBeInTheDocument();
    expect(within(panel).queryByText('12 / 20')).toBeNull();
    expect(within(panel).queryByText('60%')).toBeNull();

    await userEvent.setup().click(within(panel).getByRole('button', { name: /含剔题池/ }));
    expect(within(panel).getByText('已剔除旧题', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('已剔除', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('10 / 10', { exact: true })).toBeInTheDocument();
  });

  it('displays em-dash without bar for 0 attempts and 0% with bar for all-failed attempts (A85)', async () => {
    renderOverview(build({
      type: 'exam',
      audienceCount: 41,
      problems: [
        problem(8001, '无人尝试题', 10, 'programming'),
        problem(8002, '全错尝试题', 10, 'programming'),
      ],
      problemStats: [
        { docId: 8001, accepted: 0, attempted: 0 },
        { docId: 8002, accepted: 0, attempted: 5 },
      ],
    }));
    const panel = panelByHeading('各题通过率');
    const rows = [...panel.querySelectorAll('[data-pass-rate-row="problem"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('0 / 0');
    expect(rows[0]?.textContent).toContain(MISSING);
    expect(rows[0]?.querySelector('[role="progressbar"]')).toBeNull();

    expect(rows[1]?.textContent).toContain('0 / 5');
    expect(rows[1]?.textContent).toContain('0%');
    expect(rows[1]?.querySelector('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '0');

    expect(panel.textContent).not.toContain('未尝试');
    expect(panel.textContent).not.toContain('36');
  });

  it('labels team contests by team unit instead of individual person', async () => {
    renderOverview(build({
      type: 'acm',
      participationMode: 'team',
      problems: [problem(8101, '团队热身题', null), problem(8102, '团队压轴题', null)],
      problemStats: [
        { docId: 8101, accepted: 4, attempted: 5 },
        { docId: 8102, accepted: 0, attempted: 3 },
      ],
    }));
    const panel = panelByHeading('各题通过率');
    expect(within(panel).getByText('（队）')).toBeInTheDocument();
    expect(panel.textContent).toContain('每队 2 题');
  });

  it('handles empty paper, unavailable stats, and canViewGrades=false boundaries cleanly', async () => {
    // 1. Empty paper
    renderOverview(build({ type: 'exam', problems: [], problemStats: [] }));
    const emptyPanel = panelByHeading('各题通过率');
    expect(within(emptyPanel).getByText('还没有题目')).toBeInTheDocument();

    // 2. Stats error (stats === null) must not duplicate role="alert"
    renderOverview(build({
      type: 'exam',
      problems: [problem(8201, FIRST_TITLE, 20)],
      statsUnavailable: true,
      statsError: '学生的开卷时间无效。',
    }));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    const unavailablePanel = panelByHeading('各题通过率');
    expect(within(unavailablePanel).getByText('通过率统计暂不可用')).toBeInTheDocument();
    expect(within(unavailablePanel).getByText('学生的开卷时间无效。')).toBeInTheDocument();
    expect(unavailablePanel.querySelectorAll('[data-pass-rate-row]')).toHaveLength(0);

    // 3. problemStats === null
    renderOverview(build({
      type: 'oi',
      problems: [problem(8202, SECOND_TITLE, 100)],
      problemStats: null,
    }));
    expect(within(panelByHeading('各题通过率')).getByText('通过率统计暂不可用')).toBeInTheDocument();

    // 4. canViewGrades === false hides the pass-rate panel completely
    renderOverview(build({
      type: 'exam',
      canViewGrades: false,
      problems: [problem(8203, '保密题', 20)],
      problemStats: [{ docId: 8203, accepted: 9, attempted: 10 }],
    }));
    expect(screen.queryByRole('heading', { name: '各题通过率' })).toBeNull();
    expect(screen.queryByText('9 / 10')).toBeNull();
  });

  it('supports keyboard enter/return, restores focus and summary page, keeps order, and does not reset sibling inputs', async () => {
    const pools: SetDrawPool[] = [];
    const problems: TeachPaperProblem[] = [];
    for (let index = 0; index < 8; index += 1) {
      const pids = Array.from({ length: 8 }, (_, offset) => {
        const docId = 9000 + index * 10 + offset;
        problems.push(problem(docId, `池 ${index + 1} 题目 ${offset + 1}`, 2, 'single'));
        return docId;
      });
      pools.push({ id: `p-${index + 1}`, name: `专题池 ${index + 1}`, kind: 'single', count: 1, pids });
    }
    const payload = build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems,
      drawPools: pools,
      problemStats: problems.map((entry) => ({ docId: entry.docId, accepted: 1, attempted: 2 })),
    });

    cleanup();
    render(
      <BootstrapProvider bootstrap={bootstrap()}>
        <div>
          <input aria-label="未保存备注" defaultValue="" />
          <OverviewTab payload={payload} onNavigateTab={vi.fn()} />
        </div>
      </BootstrapProvider>,
    );

    const user = userEvent.setup();
    const note = screen.getByLabelText('未保存备注');
    await user.type(note, '草稿内容不能丢');

    const panel = panelByHeading('各题通过率');
    expect(within(panel).getByText('1–6 / 8 个题区')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: '下一页' }));
    expect(within(panel).getByText('7–8 / 8 个题区')).toBeInTheDocument();

    const section7 = within(panel).getByRole('button', { name: /专题池 7/ });
    section7.focus();
    expect(document.activeElement).toBe(section7);
    await user.keyboard('{Enter}');

    const backButton = within(panel).getByRole('button', { name: /全部题区/ });
    expect(document.activeElement).toBe(backButton);
    expect(within(panel).getByText('1–6 / 8 道题')).toBeInTheDocument();

    await user.click(within(panel).getByRole('button', { name: '下一页' }));
    expect(within(panel).getByText('7–8 / 8 道题')).toBeInTheDocument();

    backButton.focus();
    await user.keyboard('{Enter}');

    // Back on summary page 2, order preserved, focus restored to section 7, sibling input untouched.
    expect(within(panel).getByText('7–8 / 8 个题区')).toBeInTheDocument();
    const restoredButtons = [...panel.querySelectorAll('[data-pass-rate-row="section"]')];
    expect(restoredButtons.map((node) => node.getAttribute('data-section-id'))).toEqual(['pool:p-7', 'pool:p-8']);
    expect(document.activeElement).toBe(restoredButtons[0]);
    expect(note).toHaveValue('草稿内容不能丢');
  });

  it('restores initialViewState and reports exact docId/filter/viewState through onSelectProblemStat for RATE.2 handoff', async () => {
    const problems = Array.from({ length: 8 }, (_, index) => problem(9501 + index, `交接题 ${index + 1}`, 2, 'single'));
    const drawPools: SetDrawPool[] = [
      { id: 'handoff-pool', name: '交接题池', kind: 'single', count: 2, pids: problems.map((p) => p.docId) },
    ];
    const payload = build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems,
      drawPools,
      problemStats: problems.map((entry) => ({ docId: entry.docId, accepted: 3, attempted: 5 })),
    });
    const onSelect = vi.fn<(selection: PassRateProblemSelection) => void>();

    cleanup();
    render(
      <BootstrapProvider bootstrap={bootstrap()}>
        <OverviewPassRates
          payload={payload}
          onNavigateTab={vi.fn()}
          initialViewState={{ sectionId: 'pool:handoff-pool', summaryPage: 0, detailPage: 1 }}
          onSelectProblemStat={onSelect}
        />
      </BootstrapProvider>,
    );

    const panel = panelByHeading('各题通过率');
    expect(within(panel).getByText('7–8 / 8 道题')).toBeInTheDocument();
    await userEvent.setup().click(within(panel).getByRole('button', { name: '交接题 7 通过名单（3 人）' }));
    expect(onSelect).toHaveBeenCalledWith({
      docId: 9507,
      pid: 'P9507',
      title: '交接题 7',
      filter: 'accepted',
      viewState: { sectionId: 'pool:handoff-pool', summaryPage: 0, detailPage: 1 },
    });
  });

  it('notifies parent useState via onViewStateChange outside state updaters without React warnings in StrictMode', async () => {
    const problems = Array.from({ length: 8 }, (_, index) => problem(9551 + index, `联动题 ${index + 1}`, 2, 'single'));
    const drawPools: SetDrawPool[] = [
      { id: 'sync-pool', name: '联动题池', kind: 'single', count: 2, pids: problems.map((p) => p.docId) },
    ];
    const payload = build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems,
      drawPools,
      problemStats: problems.map((entry) => ({ docId: entry.docId, accepted: 1, attempted: 2 })),
    });
    const observed: PassRateViewState[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    function ParentHarness() {
      const [saved, setSaved] = useState<PassRateViewState>({ sectionId: null, summaryPage: 0, detailPage: 0 });
      return (
        <div>
          <output data-testid="parent-view-state">{`${saved.sectionId ?? 'root'}:${saved.summaryPage}:${saved.detailPage}`}</output>
          <OverviewPassRates
            payload={payload}
            onNavigateTab={vi.fn()}
            onViewStateChange={(next) => {
              observed.push(next);
              setSaved(next);
            }}
          />
        </div>
      );
    }

    try {
      cleanup();
      render(
        <StrictMode>
          <BootstrapProvider bootstrap={bootstrap()}>
            <ParentHarness />
          </BootstrapProvider>
        </StrictMode>,
      );

      const user = userEvent.setup();
      const panel = panelByHeading('各题通过率');
      await user.click(within(panel).getByRole('button', { name: /联动题池/ }));
      expect(screen.getByTestId('parent-view-state')).toHaveTextContent('pool:sync-pool:0:0');

      await user.click(within(panel).getByRole('button', { name: '下一页' }));
      expect(screen.getByTestId('parent-view-state')).toHaveTextContent('pool:sync-pool:0:1');

      await user.click(within(panel).getByRole('button', { name: /全部题区/ }));
      expect(screen.getByTestId('parent-view-state')).toHaveTextContent('root:0:1');

      expect(observed).toEqual([
        { sectionId: 'pool:sync-pool', summaryPage: 0, detailPage: 0 },
        { sectionId: 'pool:sync-pool', summaryPage: 0, detailPage: 1 },
        { sectionId: null, summaryPage: 0, detailPage: 1 },
      ]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('falls back to P<docId> when a draw-paper problem has an empty pid', async () => {
    const deleted = problem(9601, '已删除旧题', 5, 'single', { pid: '' });
    const normal = problem(9602, '正常候选题', 5, 'single', { pid: 'P9602' });
    const payload = build({
      type: 'exam',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setPublication: 'published',
      problems: [deleted, normal],
      drawPools: [{ id: 'del-pool', name: '含删题池', kind: 'single', count: 1, pids: [9601, 9602] }],
      problemStats: [
        { docId: 9601, accepted: 1, attempted: 2 },
        { docId: 9602, accepted: 2, attempted: 2 },
      ],
    });
    renderOverview(payload);
    const panel = panelByHeading('各题通过率');
    await userEvent.setup().click(within(panel).getByRole('button', { name: /含删题池/ }));
    expect(within(panel).getByText('P9601', { exact: true })).toBeInTheDocument();
    expect(within(panel).getByText('已删除旧题', { exact: true })).toBeInTheDocument();
  });

  it('disables zero counts and withholds drill-down buttons when canViewRoster is false (Q40/A86)', async () => {
    const problems = [
      problem(9701, '零通过题', 10, 'programming'),
      problem(9702, '零尝试题', 10, 'programming'),
    ];
    const stats = [
      { docId: 9701, accepted: 0, attempted: 4 },
      { docId: 9702, accepted: 0, attempted: 0 },
    ];
    const onSelect = vi.fn<(selection: PassRateProblemSelection) => void>();

    cleanup();
    render(
      <BootstrapProvider bootstrap={bootstrap()}>
        <OverviewPassRates
          payload={build({ type: 'exam', problems, problemStats: stats, canViewGrades: true, canViewRoster: true })}
          onNavigateTab={vi.fn()}
          onSelectProblemStat={onSelect}
        />
      </BootstrapProvider>,
    );
    const panel = panelByHeading('各题通过率');
    expect(within(panel).getByRole('button', { name: '零通过题 通过名单（0 人）' })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: '零通过题 尝试名单（4 人）' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '零尝试题 尝试名单（0 人）' })).toBeDisabled();

    // Without canViewRoster, even if onSelectProblemStat is supplied, drill-down buttons are NOT rendered!
    cleanup();
    render(
      <BootstrapProvider bootstrap={bootstrap()}>
        <OverviewPassRates
          payload={build({ type: 'exam', problems, problemStats: stats, canViewGrades: true, canViewRoster: false })}
          onNavigateTab={vi.fn()}
          onSelectProblemStat={onSelect}
        />
      </BootstrapProvider>,
    );
    const noRosterPanel = panelByHeading('各题通过率');
    expect(within(noRosterPanel).queryByRole('button', { name: /名单/ })).toBeNull();
    expect(within(noRosterPanel).getByText('0 / 4', { exact: true })).toBeInTheDocument();
  });
});

describe('overview stats', () => {
  it('counts practice work, problems, and stages', async () => {
    renderOverview(build({
      type: 'practice',
      problems: [problem(101, FIRST_TITLE, null), problem(102, SECOND_TITLE, null)],
      stages: [
        { id: 1, title: '基础', requireIds: [], pids: [101] },
        { id: 2, title: '进阶', requireIds: [1], pids: [102] },
        { id: 3, title: '综合', requireIds: [2], pids: [] },
      ],
      participantCount: 53,
    }));
    expect(statPairs()).toEqual([
      { label: '在做', value: '53' },
      { label: '题目', value: '2' },
      { label: '阶段', value: '3' },
    ]);
    expect(screen.queryByText('距截止')).toBeNull();
    const grid = statsGrid();
    expect(classTokens(grid.parentElement as Element)).not.toContain('p-4');
  });

  it('shows homework audience, submissions, and the time until the deadline', async () => {
    const endAt = at(3 * DAY_MS + 4 * HOUR_MS + SLACK_MS);
    renderOverview(build({
      type: 'homework',
      audienceMode: 'groups',
      boundStudentCount: 72,
      audienceCount: null,
      submittedCount: 68,
      participantCount: 70,
      durationMinutes: null,
      beginAt: at(2 * HOUR_MS + 5 * MINUTE_MS),
      endAt,
    }));
    expect(statPairs()).toEqual([
      { label: '应交', value: MISSING },
      { label: '已提交', value: '68' },
      { label: '距截止', value: THREE_DAYS },
    ]);
    expect(screen.queryByText('已开始')).toBeNull();
    expect(screen.queryByText('距开考')).toBeNull();
  });

  it('counts the homework deadline to an earlier penalty start', async () => {
    renderOverview(build({
      type: 'homework',
      audienceMode: 'groups',
      boundStudentCount: 72,
      audienceCount: 72,
      submittedCount: 68,
      durationMinutes: null,
      beginAt: at(-HOUR_MS),
      penaltySince: at(2 * DAY_MS + SLACK_MS),
      endAt: at(4 * DAY_MS + SLACK_MS),
    }));
    expect(statPairs()).toEqual([
      { label: '应交', value: '72' },
      { label: '已提交', value: '68' },
      { label: '距截止', value: '2 天' },
    ]);

    renderOverview(build({
      type: 'homework',
      audienceMode: 'groups',
      boundStudentCount: 72,
      audienceCount: 72,
      submittedCount: 68,
      durationMinutes: null,
      beginAt: at(-2 * HOUR_MS),
      penaltySince: at(-HOUR_MS),
      endAt: at(2 * DAY_MS + SLACK_MS),
    }));
    expect(statPairs()).toEqual([
      { label: '应交', value: '72' },
      { label: '已提交', value: '68' },
      { label: '距截止', value: '已结束' },
    ]);
  });

  it('adds started students only when homework has a personal limit', async () => {
    renderOverview(build({
      type: 'homework',
      durationMinutes: 90,
      audienceCount: 72,
      submittedCount: 68,
      startedCount: 11,
      participantCount: 70,
      endAt: at(2 * HOUR_MS + 5 * MINUTE_MS + SLACK_MS),
    }));
    expect(statPairs()).toEqual([
      { label: '应交', value: '72' },
      { label: '已提交', value: '68' },
      { label: '已开始', value: '11' },
      { label: '距截止', value: TWO_HOURS },
    ]);
  });

  it('counts who should sit an exam and how far the window is', async () => {
    renderOverview(build({
      type: 'exam',
      audienceMode: 'groups',
      boundStudentCount: 41,
      audienceCount: 41,
      participantCount: 9,
      startedCount: 4,
      finalizedCount: 2,
      beginAt: at(2 * HOUR_MS + 5 * MINUTE_MS + SLACK_MS),
      endAt: at(3 * DAY_MS),
    }));
    expect(statPairs()).toEqual([
      { label: '应考', value: '41' },
      { label: '已开考', value: '4' },
      { label: '已交卷', value: '2' },
      { label: '距开考', value: TWO_HOURS },
    ]);

    renderOverview(build({
      type: 'exam',
      audienceCount: 41,
      participantCount: 9,
      startedCount: 4,
      finalizedCount: 2,
      beginAt: at(-HOUR_MS),
      endAt: at(2 * HOUR_MS + 5 * MINUTE_MS + SLACK_MS),
    }));
    expect(statPairs().at(-1)).toEqual({ label: '距结束', value: TWO_HOURS });

    renderOverview(build({
      type: 'exam',
      audienceCount: 41,
      startedCount: 4,
      finalizedCount: 2,
      beginAt: at(-2 * HOUR_MS),
      endAt: at(-MINUTE_MS),
    }));
    expect(statPairs().at(-1)).toEqual({ label: '距结束', value: '已结束' });
  });

  it('counts acm and oi entries, records, problems, and the meet window', async () => {
    renderOverview(build({
      type: 'acm',
      problems: [problem(101, FIRST_TITLE, null), problem(102, SECOND_TITLE, null)],
      participantCount: 214,
      recordCount: 1931,
      beginAt: at(2 * HOUR_MS + 5 * MINUTE_MS + SLACK_MS),
      endAt: at(DAY_MS),
    }));
    expect(statPairs()).toEqual([
      { label: '参赛', value: '214' },
      { label: '提交', value: '1931' },
      { label: '题目', value: '2' },
      { label: '距开赛', value: TWO_HOURS },
    ]);
    expect(screen.queryByText('距开考')).toBeNull();

    renderOverview(build({
      type: 'oi',
      rule: 'ioi',
      problems: [problem(101, FIRST_TITLE, 100)],
      participantCount: 28,
      recordCount: 0,
      beginAt: at(-HOUR_MS),
      endAt: at(-MINUTE_MS),
    }));
    expect(statPairs()).toEqual([
      { label: '参赛', value: '28' },
      { label: '提交', value: '0' },
      { label: '题目', value: '1' },
      { label: '距结束', value: '已结束' },
    ]);
  });
});

describe('quick links', () => {
  it('links practice to the student view, grades, and redemption', async () => {
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    const hidden = build({ type: 'practice', redemption: null });
    renderOverview(hidden, onNavigateTab);
    expect(controlNames(panelByHeading('快捷入口'))).toEqual(['学生视角', '学习进度']);

    const shown = build({ type: 'practice', redemption: '/redeem/practice' });
    renderOverview(shown, onNavigateTab);
    const panel = screen.getAllByRole('heading', { name: '快捷入口' }).at(-1)?.closest('[data-slot="panel"]');
    if (!(panel instanceof HTMLElement)) throw new TypeError('quick links');
    expect(controlNames(panel)).toEqual(['学生视角', '学习进度', '兑换码']);
    const student = controlByName(panel, '学生视角');
    expect(student.tagName).toBe('A');
    expect(student).toHaveAttribute('href', shown.container.links.studentView);
    expect(student).toHaveAttribute('target', '_blank');
    expect(student.querySelector('.lucide-external-link')).not.toBeNull();
    const progress = controlByName(panel, '学习进度');
    expect(progress.querySelector('.lucide-chevron-right')).not.toBeNull();
    await userEvent.setup().click(progress);
    expect(onNavigateTab).toHaveBeenCalledWith('grades');
    const redeem = controlByName(panel, '兑换码');
    expect(redeem).toHaveAttribute('href', '/redeem/practice');
    expect(redeem).toHaveAttribute('target', '_blank');
  });

  it('links homework to the student view, records, and files', async () => {
    const payload = build({ type: 'homework' });
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    renderOverview(payload, onNavigateTab);
    const panel = panelByHeading('快捷入口');
    expect(controlNames(panel)).toEqual(['学生视角', '全部提交', '附件文件']);
    expect(controlByName(panel, '学生视角')).toHaveAttribute('href', payload.container.links.studentView);
    expect(controlByName(panel, '附件文件')).toHaveAttribute('href', payload.container.links.files);
    expect(controlByName(panel, '附件文件')).toHaveAttribute('target', '_blank');
    const records = controlByName(panel, '全部提交');
    expect(records.querySelector('.lucide-chevron-right')).not.toBeNull();
    await userEvent.setup().click(records);
    expect(onNavigateTab).toHaveBeenCalledWith('records');
  });

  it('links an exam to the paper, clarifications, grading, and seats', async () => {
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    renderOverview(build({ type: 'exam', canGrade: false }), onNavigateTab);
    expect(controlNames(panelByHeading('快捷入口'))).toEqual(['预览试卷', '答疑与公告', '座位与机房']);

    const payload = build({ type: 'exam', canGrade: true });
    renderOverview(payload, onNavigateTab);
    const panel = screen.getAllByRole('heading', { name: '快捷入口' }).at(-1)?.closest('[data-slot="panel"]');
    if (!(panel instanceof HTMLElement)) throw new TypeError('exam links');
    expect(controlNames(panel)).toEqual(['预览试卷', '答疑与公告', '主观题阅卷', '座位与机房']);
    expect(controlByName(panel, '预览试卷')).toHaveAttribute('href', payload.container.links.studentView);
    expect(controlByName(panel, '预览试卷')).toHaveAttribute('target', '_blank');
    expect(controlByName(panel, '答疑与公告')).toHaveAttribute('href', payload.container.links.clarification);
    expect(controlByName(panel, '主观题阅卷')).toHaveAttribute('href', '/grading/64b7c3a2e4b0f96d1a2c3d11');
    const seats = controlByName(panel, '座位与机房');
    expect(seats.querySelector('.lucide-chevron-right')).not.toBeNull();
    await userEvent.setup().click(seats);
    expect(onNavigateTab).toHaveBeenCalledWith('advanced');
  });

  it('links acm and oi to clarifications, the scoreboard, users, and records', async () => {
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    const acm = build({ type: 'acm' });
    renderOverview(acm, onNavigateTab);
    const panel = panelByHeading('快捷入口');
    expect(controlNames(panel)).toEqual(['答疑与公告', '排行榜', '参赛选手', '全部提交']);
    expect(controlByName(panel, '答疑与公告')).toHaveAttribute('href', acm.container.links.clarification);
    expect(controlByName(panel, '答疑与公告')).toHaveAttribute('target', '_blank');
    expect(controlByName(panel, '排行榜')).toHaveAttribute('href', acm.container.links.scoreboard);
    expect(controlByName(panel, '排行榜')).toHaveAttribute('target', '_blank');
    expect(controlByName(panel, '参赛选手')).toHaveAttribute('href', acm.container.links.users);
    await userEvent.setup().click(controlByName(panel, '全部提交'));
    expect(onNavigateTab).toHaveBeenCalledWith('records');

    renderOverview(build({ type: 'oi' }), onNavigateTab);
    const oiPanel = screen.getAllByRole('heading', { name: '快捷入口' }).at(-1)?.closest('[data-slot="panel"]');
    if (!(oiPanel instanceof HTMLElement)) throw new TypeError('oi links');
    expect(controlNames(oiPanel)).toEqual(['答疑与公告', '排行榜', '参赛选手', '全部提交']);
  });
});

describe('basic information', () => {
  it('shows the copy source and the shared state', async () => {
    const onNavigateTab = vi.fn<(tab: TeachTab) => void>();
    renderOverview(build({
      type: 'homework',
      maintainers: [{ uid: 8, name: '王老师' }, { uid: 9, name: '李老师' }],
      copiedFrom: {
        type: 'homework',
        id: IDS.exam,
        title: '数据结构 小测 3',
        ownerName: '王老师',
      },
      schoolShared: { sharedAt: NOW_ISO, sharedByName: OWNER_NAME },
    }), onNavigateTab);
    expect(detailFor('所有者')).toBe(OWNER_NAME);
    expect(detailFor('协作者')).toContain('王老师');
    expect(detailFor('协作者')).toContain('李老师');
    expect(detailFor('来源')).toBe(COPY_LINE);
    expect(screen.getByText(COPY_LINE)).toBeInTheDocument();
    expect(detailFor('学校共享')).toBe('共享中');
    expect(detailFor('创建于').length).toBeGreaterThan(0);
    const edit = within(panelByHeading('基本信息')).getByRole('button', { name: '编辑设置' });
    expect(edit).toHaveAttribute('data-variant', 'secondary');
    expect(edit).toHaveAttribute('data-size', 'sm');
    await userEvent.setup().click(edit);
    expect(onNavigateTab).toHaveBeenCalledWith('settings');
  });

  it('says there is no collaborator and the set is not shared', async () => {
    renderOverview(build({ type: 'exam', maintainers: [], copiedFrom: null, schoolShared: null }));
    expect(detailFor('协作者')).toBe('无');
    expect(detailFor('学校共享')).toBe('未共享');
    expect(screen.queryByText('来源', { exact: true })).toBeNull();
    expect(screen.queryByText(/复制自/)).toBeNull();
  });

  it('shows collaborators on a practice set', async () => {
    renderOverview(build({
      type: 'practice',
      maintainers: [{ uid: 8, name: '王老师' }],
      copiedFrom: null,
    }));
    expect(detailFor('协作者')).toContain('王老师');
    expect(detailFor('所有者')).toBe(OWNER_NAME);
  });
});

describe('overview layout', () => {
  it('uses the two-column shell and no primary button', async () => {
    const payload = build({
      type: 'exam',
      examPassScore: null,
      vigilEnabled: false,
      problemStats: [{ docId: 101, accepted: 1, attempted: 2 }],
      canGrade: true,
    });
    renderOverview(payload);
    const root = elementWithTokens(['grid', 'gap-6', LAYOUT_CLASS]);
    const left = root.firstElementChild;
    const aside = root.querySelector('aside');
    if (!(left instanceof HTMLElement) || !(aside instanceof HTMLElement)) throw new TypeError('columns');
    expect(classTokens(left)).toEqual(expect.arrayContaining(['flex', 'min-w-0', 'flex-col', 'gap-6']));
    expect(classTokens(aside)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'gap-4']));
    expect(left.contains(panelByHeading('准备情况'))).toBe(true);
    expect(left.contains(statsGrid())).toBe(true);
    expect(left.contains(panelByHeading('各题通过率'))).toBe(true);
    expect(aside.contains(panelByHeading('快捷入口'))).toBe(true);
    expect(aside.contains(panelByHeading('基本信息'))).toBe(true);
    expectNoPrimary();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
