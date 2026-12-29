import type { FormEvent } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import type { ChapterDraft, CourseMindmapWorkspace } from '../../src/pages/course/types.ts';
import { CourseMindmapTab } from '../../src/pages/course/workbench/mindmap-tab.tsx';
import type { CourseEditorPageData } from '../../src/pages/course/workbench/model.ts';

const COURSE_ID = '64b8000000000000000000c1';
const PUB_MAP_ID = '64b8000000000000000000a1';
const PUB_ROOT_ID = '64b8000000000000000000a2';
const PUB_NODE_1 = '64b8000000000000000000a3';
const TMAP_OWN_ID = '64b8000000000000000000b1';
const TMAP_ROOT_ID = '64b8000000000000000000b2';
const TMAP_NODE_1 = '64b8000000000000000000b3';
const TMAP_OTHER_ID = '64b8000000000000000000d1';
const VERSION = '2026-12-29T00:00:00.000Z';
const NEXT_VERSION = '2026-12-29T01:00:00.000Z';

const CHAPTERS: ChapterDraft[] = [
  {
    _id: 1,
    title: '第 1 章',
    content: '',
    pids: [],
    videos: [],
    sections: [],
    tids: '',
    sourceMindmapNodeId: PUB_NODE_1,
  },
];

function keepFormMounted(event: FormEvent<HTMLFormElement>): void {
  event.preventDefault();
}

function unboundWorkspace(): CourseMindmapWorkspace {
  return {
    bindingState: 'unbound',
    boundMindmapId: null,
    mindmap: null,
    nodes: [],
    canEditStructure: false,
    canForkPublic: false,
    canCloneToOwn: false,
    canGenerateChapters: false,
    boundCourses: [],
    upstreamPublicMap: null,
    availablePublicMaps: [
      {
        _id: PUB_MAP_ID,
        kind: 'public',
        title: '公共算法导图',
        publicVisibility: 'public',
        ownerUid: null,
        order: 1,
        updatedAt: VERSION,
      },
    ],
    availableTeacherMaps: [
      {
        _id: TMAP_OWN_ID,
        kind: 'teacher',
        title: '我的课程导图',
        sourcePublicMapId: null,
        sourcePublicMapSyncedAt: null,
        updatedAt: VERSION,
      },
    ],
  };
}

function publicReadonlyWorkspace(): CourseMindmapWorkspace {
  return {
    ...unboundWorkspace(),
    bindingState: 'public_readonly',
    boundMindmapId: PUB_MAP_ID,
    mindmap: {
      _id: PUB_MAP_ID,
      kind: 'public',
      title: '公共算法导图',
      rootNodeId: PUB_ROOT_ID,
      layoutDirection: 'RIGHT',
      order: 1,
      publicVisibility: 'public',
      ownerUid: null,
      createdAt: VERSION,
      updatedAt: VERSION,
    },
    nodes: [
      {
        _id: PUB_ROOT_ID,
        mapId: PUB_MAP_ID,
        parentId: null,
        topic: '公共算法导图',
        tags: [],
        order: 0,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
      {
        _id: PUB_NODE_1,
        mapId: PUB_MAP_ID,
        parentId: PUB_ROOT_ID,
        topic: '贪心算法',
        tags: ['贪心'],
        order: 10,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
    ],
    canEditStructure: false,
    canForkPublic: true,
    canCloneToOwn: false,
    canGenerateChapters: true,
  };
}

function teacherOwnedWorkspace(): CourseMindmapWorkspace {
  return {
    ...unboundWorkspace(),
    bindingState: 'teacher_owned',
    boundMindmapId: TMAP_OWN_ID,
    mindmap: {
      _id: TMAP_OWN_ID,
      kind: 'teacher',
      domainId: 'system',
      ownerUid: 7,
      title: '公共算法导图（我的副本）',
      rootNodeId: TMAP_ROOT_ID,
      layoutDirection: 'RIGHT',
      order: 0,
      sourcePublicMapId: PUB_MAP_ID,
      sourcePublicMapSyncedAt: VERSION,
      createdAt: VERSION,
      updatedAt: VERSION,
    },
    nodes: [
      {
        _id: TMAP_ROOT_ID,
        mapId: TMAP_OWN_ID,
        parentId: null,
        topic: '公共算法导图（我的副本）',
        tags: [],
        sourcePublicNodeId: PUB_ROOT_ID,
        problemDocIds: [],
        order: 0,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
      {
        _id: TMAP_NODE_1,
        mapId: TMAP_OWN_ID,
        parentId: TMAP_ROOT_ID,
        topic: '贪心算法',
        tags: [],
        sourcePublicNodeId: PUB_NODE_1,
        problemDocIds: [],
        order: 10,
        createdAt: VERSION,
        updatedAt: VERSION,
      },
    ],
    canEditStructure: true,
    canForkPublic: false,
    canCloneToOwn: true,
    canGenerateChapters: true,
    boundCourses: [{ tid: COURSE_ID, title: '算法课' }],
    upstreamPublicMap: {
      _id: PUB_MAP_ID,
      title: '公共算法导图',
      publicVisibility: 'public',
      updatedAt: NEXT_VERSION,
      hasUpdates: true,
    },
  };
}

function teacherOtherWorkspace(): CourseMindmapWorkspace {
  return {
    ...teacherOwnedWorkspace(),
    bindingState: 'teacher_readonly_other',
    boundMindmapId: TMAP_OTHER_ID,
    mindmap: {
      ...(teacherOwnedWorkspace().mindmap as Extract<CourseMindmapWorkspace['mindmap'], { kind: 'teacher' }>),
      _id: TMAP_OTHER_ID,
      ownerUid: 99,
      ownerName: '王老师',
      title: '王老师的算法导图',
    },
    canEditStructure: false,
    canCloneToOwn: true,
    canGenerateChapters: true,
  };
}

function makePageData(mindmapWorkspace: CourseMindmapWorkspace): CourseEditorPageData {
  return {
    page_name: 'course_edit',
    tdoc: {
      docId: COURSE_ID,
      title: '算法课',
      ...(mindmapWorkspace.boundMindmapId ? { mindmapId: mindmapWorkspace.boundMindmapId } : {}),
    },
    groupOptions: [],
    attachedGroups: [],
    canManageOwnGroups: false,
    canManageFiles: false,
    canCreateQuiz: false,
    canCreatePractice: true,
    files: [],
    mindmapWorkspace,
  };
}

function tabBootstrap(data: CourseEditorPageData): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: VERSION,
    user: { id: 7, name: 'teacher', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'course_edit.html', data },
  };
}

function renderTab(workspace: CourseMindmapWorkspace, options?: { dirty?: boolean }) {
  const data = makePageData(workspace);
  const onChaptersSynced = vi.fn();
  const onWorkspaceChange = vi.fn();
  const view = render(
    <ToastProvider>
      <BootstrapProvider bootstrap={tabBootstrap(data)}>
        <form onSubmit={keepFormMounted}>
          <CourseMindmapTab
            data={data}
            chapters={CHAPTERS}
            dirty={options?.dirty ?? false}
            onDirty={vi.fn()}
            active
            onChaptersReplaced={vi.fn()}
            onChaptersSynced={onChaptersSynced}
            onWorkspaceChange={onWorkspaceChange}
          />
        </form>
      </BootstrapProvider>
    </ToastProvider>,
  );
  return { ...view, onChaptersSynced, onWorkspaceChange };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('course workbench mindmap tab (v3)', () => {
  it('shows 未绑定 badge and submits hidden mindmapId empty string when unbound', () => {
    const { container } = renderTab(unboundWorkspace());
    expect(screen.getByText('未绑定')).toBeInTheDocument();
    expect(screen.getByText('这门课尚未绑定知识导图')).toBeInTheDocument();
    const form = container.querySelector('form')!;
    expect(new FormData(form).get('mindmapId')).toBe('');
    expect(form.querySelector('[name="knowledgeCourseNodeId"]')).toBeNull();
  });

  it('shows 公共导图 · 只读 badge, opens CoW confirm dialog, and forks into editable teacher_owned state', async () => {
    const user = userEvent.setup();
    const posted: Array<Record<string, string>> = [];
    const forkedWorkspace = teacherOwnedWorkspace();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
        if (init?.method === 'POST' && url.pathname === `/course/${COURSE_ID}/edit`) {
          const params = new URLSearchParams(String(init.body || ''));
          posted.push(Object.fromEntries(params.entries()));
          return new Response(
            JSON.stringify({
              ok: true,
              mindmapId: TMAP_OWN_ID,
              remappedChapters: 1,
              chapters: JSON.stringify([
                { _id: 1, title: '第 1 章', content: '', pids: [], tids: [], sourceMindmapNodeId: TMAP_NODE_1 },
              ]),
              mindmapWorkspace: forkedWorkspace,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ problems: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const { container, onChaptersSynced, onWorkspaceChange } = renderTab(publicReadonlyWorkspace());
    expect(screen.getByText('公共导图 · 只读')).toBeInTheDocument();
    expect(new FormData(container.querySelector('form')!).get('mindmapId')).toBe(PUB_MAP_ID);

    await user.click(screen.getByRole('button', { name: /在此基础上自定义（派生到我名下）/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/自动重映射现有课程章节与小节的知识点关联/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /确认派生并开始编辑/ }));

    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    expect(posted[0]).toMatchObject({
      operation: 'fork_public_mindmap',
      publicMapId: PUB_MAP_ID,
    });
    expect(await screen.findByText('本人教师导图 · 可编辑')).toBeInTheDocument();
    expect(onChaptersSynced).toHaveBeenCalledTimes(1);
    expect(onWorkspaceChange).toHaveBeenCalledWith(forkedWorkspace);
    expect(new FormData(container.querySelector('form')!).get('mindmapId')).toBe(TMAP_OWN_ID);
  });

  it('shows 本人教师导图 · 可编辑 badge, Pull Diff button, and embedded TeacherMindmapEditor', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ problems: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
    );
    renderTab(teacherOwnedWorkspace());
    expect(screen.getByText('本人教师导图 · 可编辑')).toBeInTheDocument();
    expect(screen.getByText(/上游《公共算法导图》有更新/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /检查上游更新/ }).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /独立页编辑/ })).toHaveAttribute('href', `/teach/mindmaps/${TMAP_OWN_ID}/edit`);
  });

  it('shows 他人教师导图 · 只读 badge with generate chapters and clone to own dialog', async () => {
    const user = userEvent.setup();
    const posted: Array<Record<string, string>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
        if (init?.method === 'POST' && url.pathname === `/course/${COURSE_ID}/edit`) {
          const params = new URLSearchParams(String(init.body || ''));
          posted.push(Object.fromEntries(params.entries()));
          return new Response(
            JSON.stringify({
              ok: true,
              mindmapId: TMAP_OWN_ID,
              boundToCourse: true,
              mindmapWorkspace: teacherOwnedWorkspace(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ problems: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    renderTab(teacherOtherWorkspace());
    expect(screen.getByText('他人教师导图 · 只读')).toBeInTheDocument();
    expect(screen.getByText('归属：王老师')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '从知识点生成章节' })).toBeEnabled();

    await user.click(screen.getAllByRole('button', { name: /复制一份到我名下/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /确认复制/ }));

    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    expect(posted[0]).toMatchObject({
      operation: 'clone_teacher_mindmap',
      sourceMapId: TMAP_OTHER_ID,
      bindToCourse: 'true',
    });
  });

  it('always sends expectedMindmapId="" when binding from unbound state so CAS cannot be bypassed', async () => {
    const user = userEvent.setup();
    const posted: Array<Record<string, string>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
        if (init?.method === 'POST' && url.pathname === `/course/${COURSE_ID}/edit`) {
          const params = new URLSearchParams(String(init.body || ''));
          posted.push(Object.fromEntries(params.entries()));
          return new Response(
            JSON.stringify({ ok: true, mindmapId: PUB_MAP_ID, mindmapWorkspace: publicReadonlyWorkspace() }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ problems: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    renderTab(unboundWorkspace());
    await user.click(screen.getByRole('button', { name: /选择并绑定导图/ }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /确认绑定/ }));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({
      operation: 'bind_mindmap',
      mindmapId: PUB_MAP_ID,
      expectedMindmapId: '',
    });
  });

  it('blocks bind, unbind, create, fork, and clone when dirty=true without calling server or overwriting chapters', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
      new Response(JSON.stringify({ problems: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    // 1. Unbound: bind, fork, create all blocked
    const unbound = renderTab(unboundWorkspace(), { dirty: true });
    expect(screen.getByText(/请先保存课程修改/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /选择并绑定导图/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/请先保存课程修改，再变更课程绑定的知识导图/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /基于公共导图派生/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/请先保存课程修改，再派生个人导图/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /新建空白教师导图/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/请先保存课程修改，再新建教师导图/)).toBeInTheDocument();
    expect(unbound.onChaptersSynced).not.toHaveBeenCalled();

    // 2. Public readonly: fork, bind(change), unbind all blocked
    cleanup();
    const pub = renderTab(publicReadonlyWorkspace(), { dirty: true });
    await user.click(screen.getByRole('button', { name: /在此基础上自定义（派生到我名下）/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: /更换导图/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: /解绑/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/请先保存课程修改，再解绑知识导图/)).toBeInTheDocument();
    expect(pub.onChaptersSynced).not.toHaveBeenCalled();

    // 3. Teacher other: clone blocked
    cleanup();
    const other = renderTab(teacherOtherWorkspace(), { dirty: true });
    await user.click(screen.getAllByRole('button', { name: /复制一份到我名下/ })[0]!);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/请先保存课程修改，再复制教师导图/)).toBeInTheDocument();
    expect(other.onChaptersSynced).not.toHaveBeenCalled();

    const postCalls = fetchMock.mock.calls.filter(([, init]) => (init?.method || 'GET').toUpperCase() === 'POST');
    expect(postCalls).toHaveLength(0);
  });

  it('preserves collapsed outline state and editor error when typing in course mindmap search box', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
        if (init?.method === 'POST' && url.pathname === '/api/mindmap/teacher/nodes') {
          return new Response(
            JSON.stringify({
              error: {
                name: 'MindmapConflictError',
                errorCode: 'MindmapConflictError',
                code: 409,
                status: 409,
                message: '导图版本冲突',
                params: [],
              },
            }),
            {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ problems: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    renderTab(teacherOwnedWorkspace());
    const outline = await screen.findByRole('region', { name: '大纲' });
    expect(within(outline).getByText('贪心算法')).toBeInTheDocument();

    // Trigger an editor error by attempting to save a node edit
    const inspector = screen.getByRole('region', { name: '节点属性与题目' });
    const topicInput = within(inspector).getByLabelText('名称');
    await user.clear(topicInput);
    await user.type(topicInput, '改名后');
    await user.click(within(inspector).getByRole('button', { name: /保存节点/ }));
    expect(await screen.findByText('导图版本冲突')).toBeInTheDocument();

    // Collapse the root node in the outline
    const collapseButton = within(outline).getByRole('button', { name: '收起节点' });
    await user.click(collapseButton);
    expect(within(outline).queryByText('贪心算法')).toBeNull();

    // Typing in the CourseMindmapTab search box must NOT re-expand the outline or clear the error
    await user.type(screen.getByPlaceholderText('搜索知识点'), '贪');
    expect(within(outline).queryByText('贪心算法')).toBeNull();
    expect(screen.getByText('导图版本冲突')).toBeInTheDocument();
  });

  it('clears upstream update badge after empty incremental sync ("标记为已同步") without updater side effects', async () => {
    const user = userEvent.setup();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const SYNCED_AT = '2026-12-29T02:00:00.000Z';
    const pullApplyPayloads: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET' && url.pathname === `/api/mindmap/teacher/${TMAP_OWN_ID}/upstream-diff`) {
          return new Response(
            JSON.stringify({
              teacherMapId: TMAP_OWN_ID,
              teacherMapUpdatedAt: VERSION,
              hasUpstream: true,
              sourcePublicMapId: PUB_MAP_ID,
              sourcePublicMapTitle: '公共算法导图',
              sourcePublicMapUpdatedAt: NEXT_VERSION,
              sourcePublicMapSyncedAt: VERSION,
              newNodes: [],
              newProblemsByNode: [],
              deletedUpstreamNodes: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (method === 'POST' && url.pathname === `/api/mindmap/teacher/${TMAP_OWN_ID}/upstream-diff`) {
          const params = new URLSearchParams(String(init?.body || ''));
          pullApplyPayloads.push(JSON.parse(params.get('payload') || '{}') as Record<string, unknown>);
          const ws = teacherOwnedWorkspace();
          return new Response(
            JSON.stringify({
              ok: true,
              addedNodeIds: [],
              updatedNodeIds: [],
              addedProblemCount: 0,
              map: {
                ...(ws.mindmap as Extract<CourseMindmapWorkspace['mindmap'], { kind: 'teacher' }>),
                updatedAt: SYNCED_AT,
                sourcePublicMapSyncedAt: SYNCED_AT,
              },
              nodes: ws.nodes,
              canEdit: true,
              canClone: true,
              boundCourses: ws.boundCourses,
              sourcePublicMapSummary: {
                _id: PUB_MAP_ID,
                title: '公共算法导图',
                publicVisibility: 'public',
                updatedAt: NEXT_VERSION,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ problems: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    try {
      const { onWorkspaceChange } = renderTab(teacherOwnedWorkspace());
      expect(screen.getByText('上游《公共算法导图》有更新')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /检查上游更新/ }));
      const dialog = await screen.findByRole('dialog');
      const markSyncedBtn = await within(dialog).findByRole('button', { name: /标记为已同步/ });
      expect(markSyncedBtn).toBeEnabled();
      await user.click(markSyncedBtn);

      await waitFor(() => expect(pullApplyPayloads).toHaveLength(1));
      expect(pullApplyPayloads[0]).toEqual({
        expectedUpdatedAt: VERSION,
        addPublicNodeIds: [],
        addProblemsByNodeId: {},
      });
      await waitFor(() => {
        expect(screen.getByText('派生自《公共算法导图》')).toBeInTheDocument();
      });
      expect(screen.queryByText('上游《公共算法导图》有更新')).toBeNull();
      expect(onWorkspaceChange).toHaveBeenCalledTimes(1);
      expect(
        consoleErrorSpy.mock.calls.some((args) => String(args[0] ?? '').includes('Cannot update a component')),
      ).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
