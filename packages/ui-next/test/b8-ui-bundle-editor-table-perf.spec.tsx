// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable, type Column } from '../src/components/ui/data-table';
import { useBreakpoint, useMediaQuery } from '../src/components/ui/media';
import {
  aggregatePracticeRosterGroupMatrix,
  PracticeRosterCard,
  practiceRosterMatrixCell,
  rosterExamGroupColumns,
  type PracticeRosterMember,
  type PracticeRosterProblem,
} from '../src/components/practice-roster';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { readScoreboardScorePalette, scoreboardScoreColor } from '../src/lib/contest-exam-display';
import { readTokens } from '../src/lib/read-token';
import { renderScoreboardImage, type ScoreboardImageColumn, type ScoreboardImageRow } from '../src/lib/scoreboard-image-export';
import { ProblemEditPage } from '../src/pages/problem-edit';

const packageRoot = resolve(import.meta.dirname, '..');

function makeBootstrap(templateName: string, data: unknown): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-19T00:00:00.000Z',
    user: {
      id: 2,
      name: 'root',
      mail: 'root@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'root',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/training',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/domain',
      messages: '/home/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/home/settings',
      security: '/home/security',
      files: '/file',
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
      discussionNode: '/discuss/node/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: { templateName, data },
  };
}

type MediaChangeListener = (event: { matches: boolean; media: string }) => void;

function installResponsiveMatchMedia(initialMobile: boolean) {
  let isMobile = initialMobile;
  const listeners = new Map<string, Set<MediaChangeListener>>();
  const matchFor = (query: string) => {
    if (query === 'not all and (min-width: 48rem)') return isMobile;
    if (query === '(min-width: 768px)') return !isMobile;
    return false;
  };
  const matchMedia = vi.fn((query: string) => ({
    get matches() {
      return matchFor(query);
    },
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn((type: string, listener: MediaChangeListener) => {
      if (type !== 'change') return;
      let bucket = listeners.get(query);
      if (!bucket) {
        bucket = new Set();
        listeners.set(query, bucket);
      }
      bucket.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: MediaChangeListener) => {
      if (type !== 'change') return;
      listeners.get(query)?.delete(listener);
    }),
    dispatchEvent: vi.fn(() => false),
  }));
  vi.stubGlobal('matchMedia', matchMedia);
  return {
    setMobile(next: boolean) {
      isMobile = next;
      for (const [query, bucket] of listeners.entries()) {
        const matches = matchFor(query);
        for (const listener of [...bucket]) {
          listener({ matches, media: query });
        }
      }
    },
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty('--danger-solid');
  document.documentElement.style.removeProperty('--warning-solid');
  document.documentElement.style.removeProperty('--success-solid');
  document.documentElement.style.removeProperty('--bg');
  document.documentElement.style.removeProperty('--fg');
});

describe('perf-089: vite.config.ts Rolldown codeSplitting contract', () => {
  it('preserves @hydrooj/utils alias, uses codeSplitting (not advancedChunks), and excludes lazy heavy modules from shell groups', () => {
    const src = readFileSync(resolve(packageRoot, 'vite.config.ts'), 'utf8');
    expect(src).toContain('@hydrooj/utils');
    expect(src).toContain('rolldownOptions');
    expect(src).toContain('codeSplitting');
    expect(src).not.toContain('advancedChunks');
    for (const lazyOnly of [
      'admin-nav-builtins',
      'markdown-renderer',
      'krypton-ide',
      'elk.bundled',
      'echart',
      'pptx-preview',
      'live-player-dialog',
    ]) {
      expect(src, `vite.config.ts must not group lazy module ${lazyOnly} into entry shell`).not.toContain(lazyOnly);
    }
  });
});

describe('perf-021: media fallback and single-branch DataTable rendering', () => {
  it('supports optional fallback in useMediaQuery and useBreakpoint while keeping default false', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(renderHook(() => useMediaQuery('(min-width: 768px)')).result.current).toBe(false);
    expect(renderHook(() => useMediaQuery('(min-width: 768px)', true)).result.current).toBe(true);
    expect(renderHook(() => useBreakpoint('md')).result.current).toBe(false);
    expect(renderHook(() => useBreakpoint('md', true)).result.current).toBe(true);
  });

  it('renders only table on desktop and only ul cards on mobile, calling column.cell once per row and switching reactively', () => {
    interface Item {
      id: string;
      name: string;
      score: number;
    }
    const items: Item[] = [
      { id: '1', name: '甲', score: 90 },
      { id: '2', name: '乙', score: 80 },
      { id: '3', name: '丙', score: 70 },
    ];
    const nameCell = vi.fn((row: Item) => row.name);
    const scoreCell = vi.fn((row: Item) => row.score);
    const columns: Column<Item>[] = [
      { key: 'name', header: '名称', cell: nameCell, stackRole: 'title' },
      { key: 'score', header: '分数', cell: scoreCell, stackRole: 'meta' },
    ];

    const media = installResponsiveMatchMedia(false);
    const view = render(
      <DataTable
        columns={columns}
        rows={items}
        rowKey={(row) => row.id}
        rowHref={(row) => `/item/${row.id}`}
        mobile="stack"
      />,
    );

    const root = view.container.querySelector('[data-slot="data-table"]');
    expect(root).toHaveAttribute('data-mobile', 'stack');
    expect(view.container.querySelectorAll('table')).toHaveLength(1);
    expect(view.container.querySelectorAll('ul')).toHaveLength(0);
    expect(nameCell).toHaveBeenCalledTimes(items.length);
    expect(scoreCell).toHaveBeenCalledTimes(items.length);

    nameCell.mockClear();
    scoreCell.mockClear();

    act(() => {
      media.setMobile(true);
    });

    expect(view.container.querySelectorAll('table')).toHaveLength(0);
    expect(view.container.querySelectorAll('ul')).toHaveLength(1);
    expect(view.container.querySelectorAll('ul > li')).toHaveLength(items.length);
    expect(nameCell).toHaveBeenCalledTimes(items.length);
    expect(scoreCell).toHaveBeenCalledTimes(items.length);
  });
});

describe('perf-060: ProblemEditPage keystroke debounce, memo stability, and zero per-keystroke JSON.stringify', () => {
  function problemEditData(overrides: Record<string, unknown> = {}) {
    return {
      pdoc: {
        docId: 1001,
        pid: 'P1001',
        title: '测试题目',
        content: '初始题面内容 $x^2$',
        difficulty: 2,
        hidden: true,
        structureRevision: 3,
        problemKind: 'programming',
        ...overrides,
      },
      problemAuthoringCapabilities: {
        canEditContent: true,
        canEditData: true,
        canEditDraftMetadata: true,
        canEditTags: true,
        canPublish: true,
      },
      programmingTagState: {
        mode: 'managed',
        knowledgeMapId: 'map-1',
        sourceTags: ['自命题'],
        selectedNodeIds: ['n-1'],
      },
      knowledgeMaps: [{ id: 'map-1', title: '算法', visibility: 'public' }],
      programmingMindmapOptions: [
        { id: 'n-1', mapId: 'map-1', mapTitle: '算法', label: '算法 / 动态规划', tags: ['动态规划'] },
        { id: 'n-2', mapId: 'map-1', mapTitle: '算法', label: '算法 / 图论', tags: ['图论'] },
      ],
      managedTrainingOptions: [
        { id: 'tr-1', title: '基础训练', templates: ['self'], chapters: [{ id: 1, title: '第一章' }] },
      ],
    };
  }

  it('avoids JSON.stringify per keystroke in free Markdown mode and preserves 150ms preview debounce and dirty tracking', () => {
    vi.useFakeTimers();
    const { container } = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_edit.html', problemEditData())}>
        <ProblemEditPage />
      </BootstrapProvider>,
    );

    const editor = screen.getByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement;
    const prose = () => container.querySelector('.krypton-prose')?.textContent ?? '';
    expect(prose()).toContain('初始题面内容');

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    for (let i = 1; i <= 5; i += 1) {
      fireEvent.change(editor, { target: { value: `击键正文-${i}` } });
    }

    // No synchronous JSON.stringify of editor state or statement content on keystrokes.
    const serializedEditorCalls = stringifySpy.mock.calls.filter(([arg]) => {
      if (typeof arg === 'string') return arg.includes('击键正文');
      return typeof arg === 'object' && arg !== null && ('draftContent' in arg || 'programmingStatement' in arg || 'antiAiMarkers' in arg);
    });
    expect(serializedEditorCalls).toHaveLength(0);
    // Preview remains debounced until 150ms elapses.
    expect(prose()).toContain('初始题面内容');
    expect(prose()).not.toContain('击键正文-5');
    // Dirty status reflects unsaved changes accurately.
    expect(screen.getAllByText('有未保存修改').length).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(prose()).toContain('击键正文-5');

    // Reverting back to the original content clears dirty status cleanly without JSON.stringify.
    fireEvent.change(editor, { target: { value: '初始题面内容 $x^2$' } });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryAllByText('有未保存修改')).toHaveLength(0);
  });

  it('avoids per-keystroke JSON.stringify and preserves 150ms debounce in structured-v1 multi-section mode', () => {
    vi.useFakeTimers();
    const { container } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap(
          'problem_edit.html',
          problemEditData({
            statementFormat: 'structured-v1',
            programmingStatement: {
              schemaVersion: 1,
              locale: 'zh-CN',
              background: { state: 'present', content: '背景不变' },
              description: { state: 'present', content: '描述初始' },
              input: { state: 'present', content: '输入不变' },
              output: { state: 'present', content: '输出不变' },
              examples: {
                state: 'present',
                items: [{ input: '1 2', inputEmpty: false, output: '3', outputEmpty: false, note: '样例说明不变' }],
              },
              hints: { state: 'present', content: '提示不变' },
            },
          }),
        )}
      >
        <ProblemEditPage />
      </BootstrapProvider>,
    );

    const editors = screen.getAllByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement[];
    expect(editors.length).toBeGreaterThanOrEqual(6);
    const descriptionEditor = editors.find((el) => el.value === '描述初始');
    if (!descriptionEditor) throw new Error('description editor not found');
    const descriptionSection = descriptionEditor.closest('section');
    if (!descriptionSection) throw new Error('description section not found');

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    fireEvent.change(descriptionEditor, { target: { value: '描述高频输入中' } });

    const serializedEditorCalls = stringifySpy.mock.calls.filter(([arg]) => {
      if (typeof arg === 'string') return arg.includes('描述高频输入中');
      return typeof arg === 'object' && arg !== null && ('draftContent' in arg || 'programmingStatement' in arg || 'antiAiMarkers' in arg);
    });
    expect(serializedEditorCalls).toHaveLength(0);
    expect(descriptionSection.querySelector('.krypton-prose')?.textContent ?? '').toContain('描述初始');
    expect(descriptionSection.querySelector('.krypton-prose')?.textContent ?? '').not.toContain('描述高频输入中');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(descriptionSection.querySelector('.krypton-prose')?.textContent ?? '').toContain('描述高频输入中');
    expect(container.textContent).toContain('背景不变');
  });
});

describe('perf-018: PracticeRosterCard pre-aggregated matrix, pagination, and single-pass exam summary', () => {
  function makeLargeRoster(studentCount: number, problemCount: number): {
    members: PracticeRosterMember[];
    problems: PracticeRosterProblem[];
  } {
    const problems: PracticeRosterProblem[] = Array.from({ length: problemCount }, (_, i) => ({
      pid: 1000 + i,
      title: `题目 ${i + 1}`,
      pidLabel: `P${1000 + i}`,
    }));
    const members: PracticeRosterMember[] = Array.from({ length: studentCount }, (_, i) => {
      const inG1 = i < studentCount / 2;
      const completedPids: number[] = [];
      for (let p = 0; p < 80 && p < problemCount; p += 1) {
        if ((i + p) % 2 === 0) completedPids.push(1000 + p);
      }
      return {
        uid: i + 1,
        uname: `stu_${String(i + 1).padStart(4, '0')}`,
        realName: `学生${i + 1}`,
        studentId: `2026${String(i + 1).padStart(4, '0')}`,
        groups: inG1 ? ['计科1班'] : ['软工2班'],
        groupIds: inG1 ? ['g1'] : ['g2'],
        done: completedPids.length,
        total: problemCount,
        completedPids,
        exam:
          i % 3 === 0
            ? { state: 'finalized', attemptsUsed: 1, score: 80 + (i % 20), passed: true }
            : { state: 'not_started', attemptsUsed: 0 },
      };
    });
    return { members, problems };
  }

  it('matches practiceRosterMatrixCell exactly and deduplicates repeated pids per member', () => {
    const sampleMembers: PracticeRosterMember[] = [
      {
        uid: 1,
        uname: 'a',
        realName: '甲',
        studentId: '1',
        groups: ['一班'],
        groupIds: ['g1'],
        done: 2,
        total: 3,
        completedPids: [1001, 1001, 1002],
        exam: { state: 'finalized', attemptsUsed: 1, score: 90, passed: true },
      },
      {
        uid: 2,
        uname: 'b',
        realName: '乙',
        studentId: '2',
        groups: ['一班'],
        groupIds: ['g1'],
        done: 1,
        total: 3,
        completedPids: [1001],
        exam: { state: 'finalized', attemptsUsed: 1, score: 50, passed: false },
      },
      {
        uid: 3,
        uname: 'c',
        realName: '丙',
        studentId: '3',
        groups: [],
        groupIds: [],
        done: 0,
        total: 3,
        completedPids: [],
        exam: { state: 'not_started', attemptsUsed: 0 },
      },
    ];

    const agg = aggregatePracticeRosterGroupMatrix(sampleMembers, 'g1');
    expect(agg.total).toBe(2);
    expect(agg.completedByPid.get(1001)).toBe(practiceRosterMatrixCell(sampleMembers, 'g1', 1001).completed);
    expect(agg.completedByPid.get(1002)).toBe(practiceRosterMatrixCell(sampleMembers, 'g1', 1002).completed);
    expect(agg.completedByPid.get(1003) ?? 0).toBe(0);

    const examCols = rosterExamGroupColumns(sampleMembers);
    expect(examCols).toHaveLength(2);
    expect(examCols[0]).toMatchObject({
      id: 'g1',
      memberCount: 2,
      finalizedCount: 2,
      passedCount: 1,
      averageScore: 70,
    });
    expect(examCols[1]).toMatchObject({
      id: '__ungrouped__',
      memberCount: 1,
      finalizedCount: 0,
      passedCount: 0,
      averageScore: null,
    });
  });

  it('paginates 1,000 members to 100 rows, exports all filtered rows in CSV, and does not recompute matrix on search typing', async () => {
    const { members, problems } = makeLargeRoster(1000, 150);
    let capturedBlob: Blob | null = null;
    const createObjectURL = vi.fn((blob: Blob) => {
      capturedBlob = blob;
      return 'blob:roster-csv';
    });
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const { container } = render(
      <PracticeRosterCard
        members={members}
        problems={problems}
        title="大课花名册"
      />,
    );

    const tables = () => container.querySelectorAll('table');
    expect(tables()[0].querySelectorAll('tbody tr')).toHaveLength(100);
    expect(screen.getByText('显示第 1–100 条，共 1000 条')).toBeInTheDocument();

    // Navigate to page 2
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByText('显示第 101–200 条，共 1000 条')).toBeInTheDocument();
    expect(screen.getByText('stu_0101')).toBeInTheDocument();

    // CSV export must contain all 1,000 filtered rows, not just the 100 rendered rows.
    fireEvent.click(screen.getByRole('button', { name: '导出名单' }));
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(capturedBlob).not.toBeNull();
    const csvText = await capturedBlob!.text();
    const csvLines = csvText.trim().split('\r\n');
    expect(csvLines).toHaveLength(1001); // 1 header + 1,000 members

    // Select group g1 to mount the 150-problem completion matrix.
    fireEvent.click(screen.getByRole('combobox', { name: '按班级筛选' }));
    fireEvent.click(screen.getByRole('option', { name: '计科1班' }));
    expect(tables()).toHaveLength(2);
    const matrixTableBefore = tables()[1];
    const matrixFirstCell = matrixTableBefore.querySelector('tbody tr td:nth-child(2)');
    expect(matrixFirstCell?.textContent).toBe('250/500');

    // Spy on completedPids access of the first member: search typing must NOT touch completedPids or remount matrix rows.
    let completedPidsReads = 0;
    const origCompleted = members[0].completedPids;
    Object.defineProperty(members[0], 'completedPids', {
      configurable: true,
      get() {
        completedPidsReads += 1;
        return origCompleted;
      },
    });

    const search = screen.getByPlaceholderText('搜索用户名/姓名/学号/班级');
    fireEvent.change(search, { target: { value: 'stu_0001' } });
    expect(completedPidsReads).toBe(0);
    expect(tables()[1]).toBe(matrixTableBefore);
    expect(within(tables()[0]).getAllByRole('row')).toHaveLength(2); // header + 1 matched row
  });

  it('clamps page state when members shrinks so Prev works on the first click', () => {
    const { members, problems } = makeLargeRoster(500, 10);
    const view = render(<PracticeRosterCard members={members} problems={problems} title="缩容花名册" />);

    // Move to page 4 (items 301-400)
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByText('第 4 / 5 页')).toBeInTheDocument();

    // Shrink members to 250 (3 pages): safePage clamps to 3, and one click on Prev must move to page 2.
    view.rerender(<PracticeRosterCard members={members.slice(0, 250)} problems={problems} title="缩容花名册" />);
    expect(screen.getByText('第 3 / 3 页')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    expect(screen.getByText('第 2 / 3 页')).toBeInTheDocument();
  });
});

describe('perf-027: scoreboard image export O(1) getComputedStyle, hoisted font, and single-line wrap fast-path', () => {
  it('reads tokens in one getComputedStyle call and caches scoreboardScoreColor within a synchronous batch', () => {
    document.documentElement.style.setProperty('--danger-solid', '#cc0000');
    document.documentElement.style.setProperty('--warning-solid', '#cc8800');
    document.documentElement.style.setProperty('--success-solid', '#008844');

    const spy = vi.spyOn(window, 'getComputedStyle');
    for (let i = 0; i < 8_000; i += 1) {
      const pct = i % 3 === 0 ? 0 : i % 3 === 1 ? 50 : 100;
      const color = scoreboardScoreColor(pct);
      expect(color).toBe(pct === 0 ? '#cc0000' : pct === 50 ? '#cc8800' : '#008844');
    }
    expect(spy).toHaveBeenCalledTimes(1);

    // Inline CSS variable change invalidates immediately even within the same tick.
    document.documentElement.style.removeProperty('--danger-solid');
    expect(scoreboardScoreColor(0)).toBe('#d73a3a');
    expect(spy).toHaveBeenCalledTimes(2);

    // Passing an explicit pre-read palette requires zero getComputedStyle calls.
    const palette = readScoreboardScorePalette();
    spy.mockClear();
    expect(scoreboardScoreColor(100, palette)).toBe('#008844');
    expect(spy).not.toHaveBeenCalled();

    // readTokens batches all keys into one getComputedStyle call.
    const tokens = readTokens({ bg: ['--bg', '#ffffff'], fg: ['--fg', '#000000'] });
    expect(tokens).toEqual({ bg: '#ffffff', fg: '#000000' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('uses O(1) getComputedStyle, hoists context.font, and short-circuits wrapCanvasText on a 500x18 scoreboard', async () => {
    document.documentElement.style.setProperty('--bg', '#f8fafc');
    document.documentElement.style.setProperty('--fg', '#0f172a');

    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle');
    let renderFontAssignments = 0;
    let measureTextCalls = 0;
    const fillTextCalls: string[] = [];
    let canvasIndex = 0;

    const proto = HTMLCanvasElement.prototype;
    const previousGetContext = proto.getContext;
    const toBlobDescriptor = Object.getOwnPropertyDescriptor(proto, 'toBlob');

    proto.getContext = function getContext(kind: string) {
      if (kind !== '2d') return null;
      const isRenderCanvas = canvasIndex > 0;
      canvasIndex += 1;
      let currentFont = '';
      return {
        get font() {
          return currentFont;
        },
        set font(value: string) {
          currentFont = value;
          if (isRenderCanvas) renderFontAssignments += 1;
        },
        fillStyle: '',
        strokeStyle: '',
        textAlign: 'left' as CanvasTextAlign,
        textBaseline: 'alphabetic' as CanvasTextBaseline,
        measureText(text: string) {
          measureTextCalls += 1;
          return { width: Array.from(text).length * 8 } as TextMetrics;
        },
        scale() {},
        fillRect() {},
        strokeRect() {},
        fillText(text: string) {
          fillTextCalls.push(text);
        },
      } as unknown as CanvasRenderingContext2D;
    } as typeof proto.getContext;
    proto.toBlob = ((callback: BlobCallback) => {
      callback(new Blob(['png'], { type: 'image/png' }));
    }) as typeof proto.toBlob;

    try {
      const problemColumns: ScoreboardImageColumn[] = Array.from({ length: 16 }, (_, idx) => ({
        type: 'problem',
        label: String.fromCharCode(65 + idx),
      }));
      const columns: ScoreboardImageColumn[] = [
        { type: 'rank', label: '排名' },
        { type: 'user', label: '用户' },
        ...problemColumns,
      ];
      const rows: ScoreboardImageRow[] = Array.from({ length: 500 }, (_unusedRow, rowIndex) => ({
        cells: [
          { text: String(rowIndex + 1) },
          { text: rowIndex === 0 ? '这是一段非常非常长而且超过最大列宽必须折行显示的队伍名称示例'.repeat(2) : `player_${rowIndex + 1}` },
          ...problemColumns.map((_unusedCol, pIdx) => ({ text: `${rowIndex % 100}/${pIdx + 1}`, firstBlood: rowIndex === 0 && pIdx === 0 })),
        ],
      }));

      const blob = await renderScoreboardImage({
        title: '500x18 性能压测榜单',
        generatedAt: '2026-12-19 12:00:00',
        snapshotMode: 'realtime',
        columns,
        rows,
      });
      expect(blob.size).toBeGreaterThan(0);

      // O(1) getComputedStyle calls across 9,000 cells (1 call via readTokens).
      expect(getComputedStyleSpy).toHaveBeenCalledTimes(1);
      // context.font hoisted out of header & 9,000-cell loops (title + meta + header + body = 4 assignments).
      expect(renderFontAssignments).toBeLessThanOrEqual(5);
      // 9,000 cells: 1 measure in columnWidths + 1 fast-path measure in wrapCanvasText (~18,000 total + 1 wrapped long cell),
      // far below the old O(L) per-char ~70,000+ calls.
      expect(measureTextCalls).toBeLessThan(20_000);
      // Long cell was still wrapped across multiple fillText lines.
      expect(fillTextCalls.some((t) => t.startsWith('这是一段非常非常长'))).toBe(true);
      expect(fillTextCalls).toContain('player_500');
    } finally {
      proto.getContext = previousGetContext;
      if (toBlobDescriptor) Object.defineProperty(proto, 'toBlob', toBlobDescriptor);
      else Reflect.deleteProperty(proto, 'toBlob');
    }
  });
});
