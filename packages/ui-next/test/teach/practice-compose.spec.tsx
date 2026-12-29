import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../src/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap';
import { TeachComposePage } from '../../src/pages/teach/compose/page';

const PRACTICE_ID = '684870ca90c19637ecbb1f9a';

interface BankFixture {
  docId: number;
  pid: string;
  title: string;
  kind?: string;
  difficulty?: number;
  hidden?: boolean;
}

function makeBankRow(fields: BankFixture) {
  return {
    docId: fields.docId,
    pid: fields.pid,
    title: fields.title,
    kind: fields.kind ?? 'programming',
    difficulty: fields.difficulty ?? 2,
    tags: ['天梯赛'],
    nSubmit: 20,
    nAccept: 12,
    hidden: fields.hidden ?? false,
    mine: true,
    schoolShared: false,
    ownerName: '张老师',
    courseId: null,
    nodePath: [],
  };
}

const BANK_POOL = [
  makeBankRow({ docId: 101, pid: 'G101', title: '阶段一原题', difficulty: 1 }),
  makeBankRow({ docId: 102, pid: 'G102', title: '跨阶段复用题', difficulty: 3 }),
  makeBankRow({ docId: 201, pid: 'G201', title: '2026 模拟新题甲', difficulty: 2 }),
  makeBankRow({ docId: 202, pid: 'G202', title: '2026 模拟新题乙', difficulty: 4 }),
];

function makeComposeData() {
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
      stages: [
        { id: 1, title: '2025 总决赛', requireIds: [], pids: [101] },
        { id: 2, title: '2024 总决赛', requireIds: [1], pids: [102] },
      ],
      problems: [
        { docId: 101, pid: 'G101', title: '阶段一原题', kind: 'programming', score: null, hidden: false, mine: true, difficulty: 1 },
        { docId: 102, pid: 'G102', title: '跨阶段复用题', kind: 'programming', score: null, hidden: false, mine: true, difficulty: 3 },
      ],
      examPaperQuotas: null,
    },
    examStartedCount: 0,
    knowledgeOptions: [],
    canCreateObjective: true,
  };
}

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
      mail: '',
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
    page: { templateName: 'teach_compose.html', data: makeComposeData() },
  };
}

let postedBodies: string[] = [];
let capturedBankUrls: URL[] = [];
let capturedTreeUrls: URL[] = [];
let dualTreeByVirtualOwner: ((virtualOwnerUid: string | null) => Record<string, unknown>) | null = null;

beforeEach(() => {
  postedBodies = [];
  capturedBankUrls = [];
  capturedTreeUrls = [];
  dualTreeByVirtualOwner = null;
  window.history.replaceState(null, '', `/teach/practice/${PRACTICE_ID}/compose?stage=1`);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://krypton.local');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/api/virtual-accounts') {
      return new Response(JSON.stringify({
        items: [
          { uid: 9001, uname: '算法课程组', bio: '', active: true },
          { uid: 9002, uname: '数据结构教研组', bio: '', active: true },
        ],
        canManage: false,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'GET' && url.pathname === '/teach-api/knowledge-tree') {
      capturedTreeUrls.push(url);
      if (dualTreeByVirtualOwner) {
        return new Response(JSON.stringify(dualTreeByVirtualOwner(url.searchParams.get('virtualOwnerUid'))), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        publicMaps: [
          {
            kind: 'public',
            id: 'pub-map-1',
            mapId: 'pub-map-1',
            rootNodeId: 'pub-root',
            title: '公共算法导图',
            publicVisibility: 'public',
            ownerUid: 9001,
            total: 2,
            nodes: [{ id: 'pub-graph', title: '图论', count: 2, children: [] }],
          },
        ],
        myMaps: [
          {
            kind: 'teacher',
            id: 'my-map-1',
            mapId: 'my-map-1',
            rootNodeId: 'my-root',
            title: '张老师的专项训练图',
            domainId: 'system',
            ownerUid: 4,
            sourcePublicMapId: null,
            sourcePublicMapSyncedAt: null,
            total: 1,
            nodes: [{ id: 'my-dp', title: '动规冲刺', count: 1, children: [] }],
          },
        ],
        virtualAccounts: [
          { uid: 9001, uname: '算法课程组', bio: '', active: true },
          { uid: 9002, uname: '数据结构教研组', bio: '', active: true },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'GET' && url.pathname === '/teach-api/bank') {
      capturedBankUrls.push(url);
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const matched = q
        ? BANK_POOL.filter((item) => item.pid.toLowerCase().includes(q) || item.title.toLowerCase().includes(q) || String(item.docId) === q)
        : BANK_POOL;
      return new Response(JSON.stringify({ items: matched, page: 1, pageCount: 1, total: matched.length }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'GET' && url.pathname === `/problem-sets/${PRACTICE_ID}/edit`) {
      return new Response(JSON.stringify({
        page_name: 'problem_set_edit',
        groups: [],
        audience: { public: true, groupIds: [] },
        dag: [
          { _id: 1, title: '2025 总决赛', requireNids: [], pids: [101] },
          { _id: 2, title: '2024 总决赛', requireNids: [1], pids: [102] },
        ],
        tdoc: { _id: PRACTICE_ID, title: '天梯赛国赛训练集', content: '', description: '', pin: false },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'POST' && url.pathname === `/problem-sets/${PRACTICE_ID}/edit`) {
      postedBodies.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ tid: PRACTICE_ID }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { message: `unexpected ${method} ${url.pathname}` } }), { status: 404 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderPracticeCompose() {
  return render(
    <BootstrapProvider bootstrap={makeBootstrap()}>
      <ToastProvider>
        <TeachComposePage />
      </ToastProvider>
    </BootstrapProvider>,
  );
}

describe('practice unified compose workspace', () => {
  it('loads bank directly in search mode, adds into selected target stage (including duplicates across stages), and saves updated dag', async () => {
    const user = userEvent.setup();
    renderPracticeCompose();

    const bank = screen.getByRole('region', { name: '题库' });
    const editor = screen.getByRole('region', { name: '当前阶段编辑区' });

    // Search mode immediately loads problems without navigating knowledge tree
    expect(await within(bank).findByText('2026 模拟新题甲')).toBeInTheDocument();
    // G102 is in stage 2 (not stage 1), so bank shows "已在阶段 2" and keeps its + button enabled (2A)
    expect(within(bank).getByText('已在阶段 2')).toBeInTheDocument();
    await user.click(within(bank).getByRole('button', { name: '加入 G102' }));
    expect(within(editor).getByText('跨阶段复用题')).toBeInTheDocument();

    // Add G201 to stage 1 (not appended to last stage 2!)
    await user.click(within(bank).getByRole('button', { name: '加入 G201' }));
    expect(within(editor).getByText('2026 模拟新题甲')).toBeInTheDocument();

    // Save and verify posted dag contains updated stage 1 pids
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    const params = new URLSearchParams(postedBodies[0]);
    const savedDag = JSON.parse(params.get('dag') ?? '[]') as Array<{ _id: number; pids: number[] }>;
    expect(savedDag).toEqual([
      { _id: 1, title: '2025 总决赛', requireNids: [], pids: [101, 102, 201] },
      { _id: 2, title: '2024 总决赛', requireNids: [1], pids: [102] },
    ]);
  });

  it('prevents prerequisite cycles, supports non-empty stage delete migration, paste PIDs, and undo', async () => {
    const user = userEvent.setup();
    renderPracticeCompose();

    // Create a new stage 3
    const outline = screen.getByRole('complementary', { name: '阶段大纲' });
    await user.click(within(outline).getByRole('button', { name: '新建阶段' }));
    expect(await within(outline).findByText('阶段 3')).toBeInTheDocument();

    // Paste G201, G202 into stage 3
    const bank = screen.getByRole('region', { name: '题库' });
    await user.click(within(bank).getByRole('tab', { name: '贴题号' }));
    await user.type(within(bank).getByLabelText('粘贴题号列表'), 'G201, G202, NOPE');
    await user.click(within(bank).getByRole('button', { name: '解析题号' }));
    expect(await within(bank).findByText('可加入：2 题')).toBeInTheDocument();
    expect(within(bank).getByText('未找到或不可加入：1 个')).toBeInTheDocument();
    await user.click(within(bank).getByRole('button', { name: /加入 2 题/ }));

    const editor = screen.getByRole('region', { name: '当前阶段编辑区' });
    expect(within(editor).getByText('2026 模拟新题甲')).toBeInTheDocument();
    expect(within(editor).getByText('2026 模拟新题乙')).toBeInTheDocument();

    // Open prereq dialog on stage 1: stage 2 depends on stage 1, so picking stage 2 must be disabled (cycle guard)
    await user.click(within(outline).getByRole('button', { name: /2025 总决赛/ }));
    await user.click(within(editor).getByRole('button', { name: /先修：/ }));
    const prereqDialog = await screen.findByRole('dialog');
    expect(within(prereqDialog).getByText('选此项会造成先修循环依赖，已禁用')).toBeInTheDocument();
    expect(within(prereqDialog).getByRole('checkbox', { name: /2024 总决赛/ })).toBeDisabled();
    await user.click(within(prereqDialog).getByRole('button', { name: '取消' }));

    // Delete non-empty stage 3 and migrate its 2 items into stage 1
    await user.click(within(outline).getByRole('button', { name: '阶段 3 操作' }));
    await user.click(await screen.findByRole('menuitem', { name: '删除阶段…' }));
    const deleteDialog = await screen.findByRole('dialog');
    await user.click(within(deleteDialog).getByRole('button', { name: '确认删除' }));

    await waitFor(() => expect(within(outline).queryByText('阶段 3')).toBeNull());
    expect(within(editor).getByText('2026 模拟新题甲')).toBeInTheDocument();
    expect(within(editor).getByText('2026 模拟新题乙')).toBeInTheDocument();

    // Undo restores stage 3
    await user.click(screen.getByRole('button', { name: '撤销' }));
    expect(within(outline).getByText('阶段 3')).toBeInTheDocument();
  });

  it('supports dual-track 公共导图/我的导图 tabs, omits virtualOwnerUid on teacher track, and does not refetch knowledge-tree on track toggle', async () => {
    const user = userEvent.setup();
    renderPracticeCompose();

    const bank = screen.getByRole('region', { name: '题库' });
    await within(bank).findByText('2026 模拟新题甲');

    // Switch to 知识点 mode -> shows 公共导图 & 我的导图 tabs
    await user.click(within(bank).getByRole('tab', { name: '知识点' }));
    expect(await within(bank).findByRole('tab', { name: '公共导图' })).toHaveAttribute('aria-selected', 'true');
    expect(within(bank).getByRole('tab', { name: '我的导图' })).toBeInTheDocument();
    expect(await within(bank).findByRole('button', { name: '图论' })).toBeInTheDocument();
    const treeCountAfterEnter = capturedTreeUrls.length;

    // Switch to 我的导图 without virtualOwnerUid -> must not trigger another knowledge-tree fetch
    await user.click(within(bank).getByRole('tab', { name: '我的导图' }));
    await user.click(await within(bank).findByRole('button', { name: '动规冲刺' }));
    await within(bank).findByText('2026 模拟新题甲');
    expect(capturedTreeUrls).toHaveLength(treeCountAfterEnter);
    expect(within(bank).queryByRole('combobox', { name: '归属虚拟账号' })).toBeNull();

    // Verify all teacher-track filters are wired and virtualOwnerUid is omitted
    await user.click(within(bank).getByRole('tab', { name: '学校' }));
    await user.click(within(bank).getByRole('combobox', { name: '题型筛选' }));
    await user.click(screen.getByRole('option', { name: '单选题' }));
    await user.click(within(bank).getByRole('combobox', { name: '难度筛选' }));
    await user.click(screen.getByRole('option', { name: /普及\/提高/ }));
    await user.type(within(bank).getByRole('searchbox', { name: '搜题号、标题或标签' }), 'G201');

    await waitFor(() => {
      const latest = capturedBankUrls[capturedBankUrls.length - 1];
      expect(latest).toBeDefined();
      expect(latest?.searchParams.get('knowledgeSource')).toBe('teacher');
      expect(latest?.searchParams.get('knowledgeMapId')).toBe('my-map-1');
      expect(latest?.searchParams.get('knowledgeNodeId')).toBe('my-dp');
      expect(latest?.searchParams.get('source')).toBe('school');
      expect(latest?.searchParams.get('kind')).toBe('single');
      expect(latest?.searchParams.get('difficulty')).toBe('3');
      expect(latest?.searchParams.get('virtualOwnerUid')).toBeNull();
      expect(latest?.searchParams.get('q')).toBe('G201');
    });
  });

  it('resets nodeId when switching virtualOwnerUid across disjoint public maps and clears virtualOwnerUid when switching to 我的导图', async () => {
    dualTreeByVirtualOwner = (virtualOwnerUid) => ({
      publicMaps:
        virtualOwnerUid === '9002'
          ? [
              {
                kind: 'public',
                id: 'pub-map-2',
                mapId: 'pub-map-2',
                rootNodeId: 'pub-root-2',
                title: '数据结构导图',
                publicVisibility: 'public',
                ownerUid: 9002,
                total: 2,
                nodes: [{ id: 'pub-tree', title: '二叉树', count: 2, children: [] }],
              },
            ]
          : [
              {
                kind: 'public',
                id: 'pub-map-1',
                mapId: 'pub-map-1',
                rootNodeId: 'pub-root-1',
                title: '公共算法导图',
                publicVisibility: 'public',
                ownerUid: 9001,
                total: 2,
                nodes: [{ id: 'pub-graph', title: '图论', count: 2, children: [] }],
              },
            ],
      myMaps: [
        {
          kind: 'teacher',
          id: 'my-map-1',
          mapId: 'my-map-1',
          rootNodeId: 'my-root',
          title: '张老师的专项训练图',
          domainId: 'system',
          ownerUid: 4,
          sourcePublicMapId: null,
          sourcePublicMapSyncedAt: null,
          total: 1,
          nodes: [{ id: 'my-dp', title: '动规冲刺', count: 1, children: [] }],
        },
      ],
      virtualAccounts: [
        { uid: 9001, uname: '算法课程组', bio: '', active: true },
        { uid: 9002, uname: '数据结构教研组', bio: '', active: true },
      ],
    });

    const user = userEvent.setup();
    renderPracticeCompose();

    const bank = screen.getByRole('region', { name: '题库' });
    await within(bank).findByText('2026 模拟新题甲');

    // Enter 知识点 -> 公共导图 -> select 虚拟账号 A (9001) -> open pub-graph
    await user.click(within(bank).getByRole('tab', { name: '知识点' }));
    await user.click(await within(bank).findByRole('button', { name: '图论' }));
    await within(bank).findByText('2026 模拟新题甲');

    // Switch virtualOwnerUid from A to B (whose map pub-map-2 does not contain pub-graph)
    await user.click(within(bank).getByRole('combobox', { name: '归属虚拟账号' }));
    await user.click(screen.getByRole('option', { name: '数据结构教研组' }));

    // Must immediately reset nodeId and show pub-map-2's tree (二叉树) without ever requesting pub-map-2 + pub-graph
    expect(await within(bank).findByRole('button', { name: '二叉树' })).toBeInTheDocument();
    const badCrossMapCall = capturedBankUrls.some(
      (u) => u.searchParams.get('knowledgeMapId') === 'pub-map-2' && u.searchParams.get('knowledgeNodeId') === 'pub-graph',
    );
    expect(badCrossMapCall).toBe(false);

    // Switch from 公共导图 (with virtualOwnerUid=9002 active) to 我的导图 -> resets virtualOwnerUid and omits it from /teach-api/bank
    await user.click(within(bank).getByRole('tab', { name: '我的导图' }));
    await user.click(await within(bank).findByRole('button', { name: '动规冲刺' }));
    await waitFor(() => {
      const latest = capturedBankUrls[capturedBankUrls.length - 1];
      expect(latest?.searchParams.get('knowledgeSource')).toBe('teacher');
      expect(latest?.searchParams.get('knowledgeMapId')).toBe('my-map-1');
      expect(latest?.searchParams.get('knowledgeNodeId')).toBe('my-dp');
      expect(latest?.searchParams.get('virtualOwnerUid')).toBeNull();
    });
  });
});
