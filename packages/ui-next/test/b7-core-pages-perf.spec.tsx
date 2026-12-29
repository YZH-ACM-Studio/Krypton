// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ReactFlowProvider, type ReactFlowProps } from '@xyflow/react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminSidebar } from '../src/components/admin/admin-sidebar';
import { ToastProvider } from '../src/components/ui/toast';
import { clearAdminNavRegistry } from '../src/lib/admin-nav-registry';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '../src/lib/bootstrap';
import { PRIV } from '../src/lib/perms';
import { AdminMindmapPage } from '../src/pages/mindmap/admin';
import { MindmapCanvas } from '../src/pages/mindmap/canvas';
import { MindmapPage } from '../src/pages/mindmap/index';
import type { MindmapConfig, MindmapNode } from '../src/pages/mindmap/types';
import { ProblemsPage } from '../src/pages/problems';
import { draftPending, type DraftMap, type SetWorkspace, type WorkspaceProblem, type WsDraft, type WsGroup } from '../src/pages/set-workspace/model';
import { ObjectiveKindPage } from '../src/pages/set-workspace/objective-page';
import { TrainingDetailPage } from '../src/pages/training';
import { buildTrainingProblemIndex, filterTrainingProblemIndex, searchTrainingProblems } from '../src/pages/training-search';

const spies = vi.hoisted(() => ({
  layoutCalls: 0,
  fitViewCalls: 0,
  buildIndexCalls: 0,
  practiceEntryUrlCalls: [] as Array<{ base: string; scopeId: number }>,
  pendingCountCalls: 0,
}));

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  return {
    ...actual,
    ReactFlow: (props: ReactFlowProps) => <actual.ReactFlow {...props} />,
    useReactFlow: () => {
      const flow = actual.useReactFlow();
      return {
        ...flow,
        fitView: (options?: { padding?: number; maxZoom?: number }) => {
          spies.fitViewCalls += 1;
          return flow.fitView(options);
        },
      };
    },
  };
});

vi.mock('@/pages/mindmap/layout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/pages/mindmap/layout')>();
  return {
    ...actual,
    computeMindmapLayout: (...args: Parameters<typeof actual.computeMindmapLayout>) => {
      spies.layoutCalls += 1;
      return actual.computeMindmapLayout(...args);
    },
  };
});

vi.mock('@/pages/training-search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/pages/training-search')>();
  return {
    ...actual,
    buildTrainingProblemIndex: (...args: Parameters<typeof actual.buildTrainingProblemIndex>) => {
      spies.buildIndexCalls += 1;
      return actual.buildTrainingProblemIndex(...args);
    },
  };
});

vi.mock('@/lib/practice-integrity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/practice-integrity')>();
  return {
    ...actual,
    practiceProblemEntryUrl: (base: string, ctx: Parameters<typeof actual.practiceProblemEntryUrl>[1]) => {
      spies.practiceEntryUrlCalls.push({ base, scopeId: ctx.scopeId });
      return actual.practiceProblemEntryUrl(base, ctx);
    },
  };
});

vi.mock('@/pages/set-workspace/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/pages/set-workspace/model')>();
  return {
    ...actual,
    pendingCount: (...args: Parameters<typeof actual.pendingCount>) => {
      spies.pendingCountCalls += 1;
      return actual.pendingCount(...args);
    },
  };
});

const packageRoot = resolve(import.meta.dirname, '..');

function readUiSource(relPath: string): string {
  return readFileSync(resolve(packageRoot, relPath), 'utf8');
}

const BASE_URLS: KryptonUrls = {
  home: '/',
  problems: '/p',
  contests: '/contest',
  homework: '/homework',
  training: '/problem-sets',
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
  trainingDetail: '/problem-sets/__TID__',
  discussionDetail: '/discuss/__DID__',
  discussionNode: '/discuss/node/__NID__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function makeBootstrap(templateName: string, data: unknown, userOverrides: Partial<KryptonUser> = {}): KryptonBootstrap {
  const user: KryptonUser = {
    id: 2,
    name: 'root',
    mail: 'root@example.test',
    signedIn: true,
    theme: 'light',
    viewLang: 'zh_CN',
    unreadMessages: 0,
    rp: 0,
    bio: '',
    priv: PRIV.PRIV_EDIT_SYSTEM,
    role: 'root',
    tfa: false,
    authn: false,
    pinnedDomains: [],
    canBrowseProblemBank: true,
    ...userOverrides,
  };
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-19T00:00:00.000Z',
    user,
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: BASE_URLS,
    udict: {},
    page: { templateName, data },
  };
}

function setMatchMedia(matchesDesktop: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('min-width:') ? matchesDesktop : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  })) as unknown as typeof window.matchMedia;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  spies.layoutCalls = 0;
  spies.fitViewCalls = 0;
  spies.buildIndexCalls = 0;
  spies.practiceEntryUrlCalls = [];
  spies.pendingCountCalls = 0;
  window.history.replaceState({}, '', '/');
  setMatchMedia(false);
});

describe('arch-012: centralized admin nav metadata and domain-prefixed AdminSidebar links', () => {
  it('removes eager admin-nav-builtins import from main.tsx and lazy side effects from dropbox/authtoken pages', () => {
    const mainSrc = readUiSource('src/main.tsx');
    const dropboxSrc = readUiSource('src/pages/admin-dropbox.tsx');
    const authtokenSrc = readUiSource('src/pages/authtoken/index.tsx');
    const sidebarSrc = readUiSource('src/components/admin/admin-sidebar.tsx');

    expect(mainSrc).not.toContain('admin-nav-builtins');
    expect(dropboxSrc).not.toContain('registerAdminNavSection');
    expect(authtokenSrc).not.toContain('registerAdminNavSection');
    expect(sidebarSrc).toContain('BUILTIN_ADMIN_NAV_SECTIONS');
    expect(sidebarSrc).toContain('domainPath(item.href)');
  });

  it.each([
    { path: '/manage', template: 'manage_dashboard.html', expectedPrefix: '', activeLabel: '系统总览' },
    { path: '/domain/dashboard', template: 'domain_dashboard.html', expectedPrefix: '', activeLabel: '域总览' },
    { path: '/d/d1/admin/dropbox', template: 'admin_dropbox.html', expectedPrefix: '/d/d1', activeLabel: '临时文件柜' },
    { path: '/d/d1/admin/authtoken', template: 'admin_authtoken.html', expectedPrefix: '/d/d1', activeLabel: '令牌管理' },
  ])('shows dropbox & authtoken entries on $path and preserves "$expectedPrefix" prefix', ({ path, template, expectedPrefix, activeLabel }) => {
    clearAdminNavRegistry();
    window.history.replaceState({}, '', path);

    render(
      <BootstrapProvider bootstrap={makeBootstrap(template, {})}>
        <AdminSidebar currentTemplate={template} />
      </BootstrapProvider>,
    );

    const dropboxLink = screen.getByRole('link', { name: '临时文件柜' });
    const authtokenLink = screen.getByRole('link', { name: '令牌管理' });
    const manageLink = screen.getByRole('link', { name: '系统总览' });
    const domainLink = screen.getByRole('link', { name: '域总览' });

    expect(dropboxLink).toHaveAttribute('href', `${expectedPrefix}/admin/dropbox`);
    expect(authtokenLink).toHaveAttribute('href', `${expectedPrefix}/admin/authtoken`);
    expect(manageLink).toHaveAttribute('href', `${expectedPrefix}/manage`);
    expect(domainLink).toHaveAttribute('href', `${expectedPrefix}/domain/dashboard`);
    expect(screen.getByRole('link', { name: activeLabel })).toHaveAttribute('aria-current', 'page');
  });
});

describe('perf-062: ProblemsPage single-branch rendering, isolated batch modal, and Map pre-indexing', () => {
  function problemsData() {
    return {
      pdocs: [
        {
          docId: 42,
          pid: 'P42',
          title: '图论最短路',
          difficulty: 3,
          structureRevision: 2,
          hidden: true,
          owner: 7,
          sourceMeta: { template: 'tpl-pat', year: 2025 },
          managedAuthoring: {
            metadataStatus: 'draft',
            workingTitle: '最短路草稿',
            pendingTrainingPlacement: { trainingId: 'tr-1', chapterId: 9 },
          },
        },
        {
          docId: 43,
          pid: 'P43',
          title: '动态规划',
          difficulty: 4,
          structureRevision: 1,
          hidden: false,
          owner: 7,
        },
      ],
      page: 1,
      ppcount: 1,
      pcount: 2,
      qs: '',
      sort: 'default',
      filters: {},
      ownerNames: { 7: '张老师' },
      canManageContributionsByDocId: { 42: true, 43: true },
      managedReviewableByDocId: { 42: true },
      pendingContributionsByDocId: { 42: [] },
      pendingContributionFingerprintByDocId: { 42: '' },
      contributionUdict: {},
      managedSourceTemplates: [{ id: 'tpl-pat', label: 'PAT 甲级', fields: ['year'], fixedTags: ['PAT'] }],
      managedTrainingOptions: [{ id: 'tr-1', title: '算法训练', chapters: [{ id: 9, title: '图论' }] }],
      problemCreationCapabilities: { canCreateAny: false, canImport: false },
    };
  }

  it('renders every problem row exactly once on desktop (table only) and once on mobile (list only)', () => {
    setMatchMedia(true);
    const desktopView = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_main.html', problemsData())}>
        <ProblemsPage />
      </BootstrapProvider>,
    );
    expect(desktopView.container.querySelectorAll('table')).toHaveLength(1);
    expect(desktopView.container.querySelectorAll('ul.divide-y')).toHaveLength(0);
    expect(screen.getAllByRole('link', { name: '图论最短路' })).toHaveLength(1);
    expect(desktopView.container.querySelectorAll('[name="formalTitle"]')).toHaveLength(1);
    expect(screen.getByText('算法训练 / 图论')).toBeInTheDocument();
    desktopView.unmount();

    setMatchMedia(false);
    const mobileView = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_main.html', problemsData())}>
        <ProblemsPage />
      </BootstrapProvider>,
    );
    expect(mobileView.container.querySelectorAll('table')).toHaveLength(0);
    expect(mobileView.container.querySelectorAll('ul.divide-y')).toHaveLength(1);
    expect(screen.getAllByRole('link', { name: '图论最短路' })).toHaveLength(1);
    expect(mobileView.container.querySelectorAll('[name="formalTitle"]')).toHaveLength(1);
    expect(screen.getByText('算法训练 / 图论')).toBeInTheDocument();
  });

  it('isolates batch-assign modal state so toggling dialog options does not re-render ProblemsPage', async () => {
    setMatchMedia(true);
    let pdocsReads = 0;
    const rawData = problemsData();
    const pageData = { ...rawData };
    Object.defineProperty(pageData, 'pdocs', {
      enumerable: true,
      get: () => {
        pdocsReads += 1;
        return rawData.pdocs;
      },
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_main.html', pageData)}>
        <ProblemsPage />
      </BootstrapProvider>,
    );

    fireEvent.click(screen.getAllByLabelText('选择 图论最短路 进行协作分配')[0]);
    fireEvent.click(screen.getByRole('button', { name: /批量分配协作/ }));
    const dialog = within(await screen.findByRole('dialog'));
    const readsAfterOpen = pdocsReads;

    fireEvent.click(dialog.getByLabelText('标签贡献者'));
    fireEvent.click(dialog.getByLabelText(/只读验题人/));
    fireEvent.click(dialog.getByLabelText('数据贡献者'));

    expect(pdocsReads).toBe(readsAfterOpen);
  });
});

describe('perf-055: mindmap memoization, stable collapse/expand sets, and in-place dimming', () => {
  const VERSION = '2026-10-16T00:00:00.000Z';

  function makeMindNode(id: string, parentId: string | null, order: number, topic: string, extra: Record<string, unknown> = {}): MindmapNode {
    return {
      _id: id,
      mapId: 'map-1',
      parentId,
      topic,
      tags: [],
      problemIds: [],
      order,
      createdAt: VERSION,
      updatedAt: VERSION,
      ...extra,
    } as MindmapNode;
  }

  function sampleConfig(): MindmapConfig {
    return {
      _id: 'map-1',
      title: '知识图谱',
      rootNodeId: 'root',
      visibility: 'public',
      layoutDirection: 'RIGHT',
      createdAt: VERSION,
      updatedAt: VERSION,
    };
  }

  it('updates dimmed state in-place when emphasizedIds changes without re-running ELK layout or fitView', async () => {
    const nodes = [
      makeMindNode('root', null, 0, '知识图谱'),
      makeMindNode('n1', 'root', 1, '图论'),
      makeMindNode('n2', 'root', 2, '动态规划'),
    ];
    const config = sampleConfig();
    const collapsed = new Set<string>();
    const onSelect = vi.fn();

    const view = render(
      <ReactFlowProvider>
        <div style={{ width: 960, height: 640 }}>
          <MindmapCanvas
            nodes={nodes}
            config={config}
            selectedId={null}
            onSelect={onSelect}
            collapsed={collapsed}
            emphasizedIds={undefined}
          />
        </div>
      </ReactFlowProvider>,
    );

    await waitFor(() => {
      expect(document.querySelector('.react-flow__node[data-id="n1"]')).not.toBeNull();
      expect(spies.fitViewCalls).toBe(1);
    });
    const layoutCallsAfterMount = spies.layoutCalls;
    const fitCallsAfterMount = spies.fitViewCalls;
    expect(layoutCallsAfterMount).toBe(1);

    view.rerender(
      <ReactFlowProvider>
        <div style={{ width: 960, height: 640 }}>
          <MindmapCanvas
            nodes={nodes}
            config={config}
            selectedId={null}
            onSelect={onSelect}
            collapsed={collapsed}
            emphasizedIds={new Set(['root', 'n1'])}
          />
        </div>
      </ReactFlowProvider>,
    );

    await waitFor(() => {
      const n2 = document.querySelector('.react-flow__node[data-id="n2"]');
      expect(n2?.querySelector('[data-dimmed="true"]')).not.toBeNull();
    });
    await new Promise<void>((resolveFrame) => {
      window.requestAnimationFrame(() => resolveFrame());
    });
    const n1 = document.querySelector('.react-flow__node[data-id="n1"]');
    expect(n1?.querySelector('[data-dimmed="true"]')).toBeNull();
    expect(spies.layoutCalls).toBe(layoutCallsAfterMount);
    expect(spies.fitViewCalls).toBe(fitCallsAfterMount);
  });

  function samplePublicMap() {
    return {
      _id: 'map-1',
      kind: 'public' as const,
      title: '算法导图',
      rootNodeId: 'root',
      layoutDirection: 'RIGHT' as const,
      order: 1,
      publicVisibility: 'public' as const,
      ownerUid: null,
      createdAt: VERSION,
      updatedAt: VERSION,
    };
  }

  it('memoizes readPublicMindmapPageData in MindmapPage so selecting nodes does not trigger ELK re-layout', async () => {
    setMatchMedia(true);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ problems: [] })));
    let mapsReads = 0;
    const activeMap = samplePublicMap();
    const rawMaps = [activeMap];
    const pageData: Record<string, unknown> = {
      activeMap,
      nodes: [
        makeMindNode('root', null, 0, '算法导图'),
        makeMindNode('n1', 'root', 1, '最短路'),
      ],
      virtualAccountOptions: [],
    };
    Object.defineProperty(pageData, 'maps', {
      enumerable: true,
      get: () => {
        mapsReads += 1;
        return rawMaps;
      },
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('mindmap_main.html', pageData)}>
        <MindmapPage />
      </BootstrapProvider>,
    );

    await waitFor(() => {
      expect(document.querySelector('.react-flow__node[data-id="n1"]')).not.toBeNull();
    });
    const layoutAfterMount = spies.layoutCalls;
    const readsAfterMount = mapsReads;

    fireEvent.click(document.querySelector('.react-flow__node[data-id="n1"]')!);
    await waitFor(() => {
      expect(screen.getAllByPlaceholderText('搜索题号或标题').length).toBeGreaterThan(0);
    });
    fireEvent.change(screen.getAllByPlaceholderText('搜索题号或标题')[0], { target: { value: 'P1' } });

    expect(spies.layoutCalls).toBe(layoutAfterMount);
    expect(mapsReads).toBe(readsAfterMount);
  });

  it('lazily initializes AdminMindmapPage snapshot and avoids ELK re-layout on already-expanded selection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ problems: [] })));
    let nodesReads = 0;
    const activeMap = samplePublicMap();
    const rawNodes = [
      makeMindNode('root', null, 0, '算法导图'),
      makeMindNode('c1', 'root', 1, '动态规划'),
    ];
    const pageData: Record<string, unknown> = {
      maps: [activeMap],
      activeMap,
      referenceCounts: {},
      virtualAccountOptions: [],
    };
    Object.defineProperty(pageData, 'nodes', {
      enumerable: true,
      get: () => {
        nodesReads += 1;
        return rawNodes;
      },
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap('admin_mindmap.html', pageData)}>
        <AdminMindmapPage />
      </BootstrapProvider>,
    );

    await waitFor(() => {
      expect(document.querySelector('.react-flow__node[data-id="c1"]')).not.toBeNull();
    });
    const layoutAfterMount = spies.layoutCalls;
    const readsAfterMount = nodesReads;
    expect(layoutAfterMount).toBe(1);

    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: '算法导图 2' } });
    fireEvent.click(document.querySelector('.react-flow__node[data-id="c1"]')!);

    expect(nodesReads).toBe(readsAfterMount);
    expect(spies.layoutCalls).toBe(layoutAfterMount);
  });
});

describe('perf-067: ObjectiveKindPage memoized pendingCount, direct dirty check, and lazy versionsRef', () => {
  it('evaluates draftPending structurally without JSON.stringify', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    expect(draftPending({ answers: { b: '1', a: ['B', 'A'] }, submittedAnswers: { a: ['A', 'B'], b: '1' } })).toBe(false);
    expect(draftPending({ answers: { a: ['A', 'A'] }, submittedAnswers: { a: ['A', 'B'] } })).toBe(true);
    expect(draftPending({ answers: {}, submittedAnswers: { a: '1' } })).toBe(false);
    expect(draftPending({ answers: { a: '1' }, submittedAnswers: null })).toBe(true);
    expect(stringifySpy).not.toHaveBeenCalled();
  });

  it('memoizes pendingCount across answer keystrokes in legacy homework mode and tracks dirty state cleanly', () => {
    const group: WsGroup = {
      kind: 'blank',
      no: 1,
      name: '填空题',
      scoreEach: 5,
      items: [
        { pid: 301, label: '1-1', title: '填空一', kind: 'blank', score: 5, state: 'draft', submits: 1, lastScore: 5 },
        { pid: 302, label: '1-2', title: '填空二', kind: 'blank', score: 5, state: 'draft', submits: 0, lastScore: null },
      ],
    };
    const ws: SetWorkspace = {
      kind: 'homework',
      flavor: 'homework',
      tid: '64b8000000000000000000a1',
      title: '作业',
      description: '',
      mode: 'browser',
      phase: 'answering',
      locked: null,
      numbering: 'pta',
      window: {
        beginAt: '2026-10-18T08:00:00+08:00',
        endAt: '2026-10-20T16:30:00+08:00',
        dueAt: '2026-10-20T16:30:00+08:00',
        durationMinutes: null,
        startAt: '2026-10-18T14:00:00+08:00',
        personalEndAt: null,
        lockAt: null,
      },
      groups: [group],
      totals: { problemCount: 2, maxScore: 10, answered: 2, score: 5, accepted: null, showScore: true },
      verdictVisible: true,
      objectiveVerdictVisible: true,
      team: null,
      paper: null,
      announcements: [],
      clarifications: [],
      info: [],
      student: { name: '张三', studentId: '2024010203' },
      action: { canStart: false, canFinalize: false, canAttend: false, canUnrank: false, canSubmit: true, attended: true, canRetake: false },
      urls: {
        back: '/training',
        manage: null,
        overview: '/homework/64b8000000000000000000a1',
        problem: null,
        submit: null,
        pretest: null,
        submitCode: null,
        recordDetail: '/record/__RID__',
        records: '/record',
        ranking: null,
        clarify: null,
        print: null,
        start: null,
        attend: null,
        draftList: '/homework/64b8000000000000000000a1/draft',
        draftUpsert: '/homework/64b8000000000000000000a1/draft/__PID__',
        submitKind: '/homework/64b8000000000000000000a1/submit-kind',
        lockKind: null,
        finalize: null,
        virtual: null,
        practice: null,
        teamProblem: null,
      },
    };
    const problems = new Map<number, WorkspaceProblem>([
      [301, { title: '填空一', content: '题面一', questions: [{ key: 'main', kind: 'blank', score: 5, prompt: '空 1' }], programKind: null, raw: {} }],
      [302, { title: '填空二', content: '题面二', questions: [{ key: 'main', kind: 'blank', score: 5, prompt: '空 2' }], programKind: null, raw: {} }],
    ]);
    const drafts: DraftMap = new Map<number, WsDraft>([
      [301, { answers: { main: '42' }, submittedAnswers: { main: '42' } }],
      [302, { answers: { main: '草稿' }, submittedAnswers: null }],
    ]);

    render(
      <ToastProvider>
        <BootstrapProvider bootstrap={makeBootstrap('set_workspace.html', {})}>
          <ObjectiveKindPage ws={ws} group={group} problems={problems} drafts={drafts} onDraftsChange={vi.fn()} />
        </BootstrapProvider>
      </ToastProvider>,
    );

    expect(spies.pendingCountCalls).toBe(1);
    const inputs = screen.getAllByRole('textbox');
    fireEvent.change(inputs[0], { target: { value: '43' } });
    fireEvent.change(inputs[0], { target: { value: '44' } });
    fireEvent.change(inputs[0], { target: { value: '45' } });

    expect(spies.pendingCountCalls).toBe(1);
    expect(screen.getByText('已修改，未保存')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存本题型答案（1 道）' })).toBeEnabled();
  });
});

describe('perf-080: TrainingDetailPage collapsed short-circuit and memoized indexed search', () => {
  it('matches searchTrainingProblems exactly via buildTrainingProblemIndex + filterTrainingProblemIndex', () => {
    const dag = [
      { _id: 1, title: '阶段一', pids: [101, 102] },
      { _id: 2, title: '阶段二', pids: [101, 103] },
    ];
    const pdict = {
      101: { docId: 101, pid: 'P1001', title: 'A+B' },
      102: { docId: 102, pid: 'P1002', title: 'Graph' },
      103: { docId: 103, pid: 'P1003', title: 'Graph Tree' },
    };
    const psdict = { 101: { status: 1 }, 102: { status: 2 } };
    const nsdict = { 1: { donePids: [101] }, 2: { donePids: [] } };

    const index = buildTrainingProblemIndex({ dag, pdict, psdict, nsdict, controlled: true });
    expect(filterTrainingProblemIndex(index, 'graph', 1)).toEqual(
      searchTrainingProblems({ dag, pdict, psdict, nsdict, controlled: true, query: 'graph', limit: 1 }),
    );
    expect(filterTrainingProblemIndex(index, 'P1001')).toEqual(
      searchTrainingProblems({ dag, pdict, psdict, nsdict, controlled: true, query: 'P1001' }),
    );
  });

  it('skips row/URL construction for collapsed stages and builds the search index only once across queries', async () => {
    const user = userEvent.setup();
    const dag = [
      { _id: 1, title: '阶段 1', requireNids: [], pids: [101, 102] },
      { _id: 2, title: '阶段 2', requireNids: [], pids: [201, 202, 203, 204] },
      { _id: 3, title: '阶段 3', requireNids: [1], pids: [301, 302, 303] },
    ];
    const pdict = {
      101: { docId: 101, pid: 'P101', title: '入门一' },
      102: { docId: 102, pid: 'P102', title: '入门二' },
      201: { docId: 201, pid: 'P201', title: '进阶一' },
      202: { docId: 202, pid: 'P202', title: '进阶二' },
      203: { docId: 203, pid: 'P203', title: '进阶三' },
      204: { docId: 204, pid: 'P204', title: '进阶四' },
      301: { docId: 301, pid: 'P301', title: '综合一' },
      302: { docId: 302, pid: 'P302', title: '综合二' },
      303: { docId: 303, pid: 'P303', title: '综合三' },
    };
    const nsdict = {
      1: { isOpen: true, hasAccess: true, donePids: [101] },
      2: { isOpen: true, hasAccess: true, donePids: [] },
      3: { hasAccess: true, lockReason: 'prereq', donePids: [] },
    };

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('problem_set_detail.html', {
          tdoc: { docId: 'tr-99', title: '专项训练', dag },
          ndict: { 1: dag[0], 2: dag[1], 3: dag[2] },
          nsdict,
          pdict,
          psdict: {},
          tsdoc: {},
          access: { enrolled: true, sources: [{ kind: 'public' }] },
          completedProblemCount: 1,
          totalProblemCount: 9,
          integrityControlled: true,
        })}
      >
        <TrainingDetailPage />
      </BootstrapProvider>,
    );

    // Stage 1 is expanded (2 rows) + 1 primary CTA link (pid 102 in stage 1).
    // Collapsed stages 2 and 3 must NOT construct any problem entry URLs!
    expect(spies.practiceEntryUrlCalls.every((call) => call.scopeId === 1)).toBe(true);
    expect(spies.practiceEntryUrlCalls).toHaveLength(3);
    expect(spies.buildIndexCalls).toBe(1);

    const searchInput = screen.getByRole('textbox', { name: '搜索当前题集中的题目' });
    await act(async () => {
      await user.type(searchInput, '进阶');
    });

    expect(await screen.findByText('进阶一')).toBeInTheDocument();
    expect(screen.getByText('进阶四')).toBeInTheDocument();
    expect(spies.buildIndexCalls).toBe(1);

    await act(async () => {
      await user.clear(searchInput);
      await user.type(searchInput, 'P301');
    });

    expect(await screen.findByText('综合一')).toBeInTheDocument();
    expect(spies.buildIndexCalls).toBe(1);
  });
});
