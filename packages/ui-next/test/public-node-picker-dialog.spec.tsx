import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PublicMindmapNodePickerDialog,
  type PublicMindmapNodePickerOption,
} from '@/components/mindmap/public-node-picker-dialog';
import { ToastProvider } from '@/components/ui/toast';
import {
  isPublicMindmapNodeRequiredError,
  postJson,
  teachApi,
} from '@/pages/teach/api';
import { PracticePreviewSheet } from '@/pages/teach/practice-preview-sheet';

const ORIGIN = 'http://krypton.local';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('public mindmap node picker dialog', () => {
  it('fetches published public nodes with domainPath prefix, supports grouping, search, multi-select, tag preview, and confirms selectedNodeIds', async () => {
    window.history.replaceState(null, '', '/d/cs101/problem/mine');
    const fetchedUrls: string[] = [];
    const options: PublicMindmapNodePickerOption[] = [
      {
        id: '67f000000000000000000101',
        mapId: '67f000000000000000000001',
        mapTitle: '算法知识图谱',
        publicVisibility: 'public',
        title: '最短路',
        pathText: '算法知识图谱 / 图论 / 最短路',
        tags: ['图论', '最短路'],
      },
      {
        id: '67f000000000000000000102',
        mapId: '67f000000000000000000001',
        mapTitle: '算法知识图谱',
        publicVisibility: 'public',
        title: '动态规划',
        pathText: '算法知识图谱 / 动态规划',
        tags: ['动态规划'],
      },
      {
        id: '67f000000000000000000201',
        mapId: '67f000000000000000000002',
        mapTitle: '数据结构课程',
        publicVisibility: 'teachers_only',
        title: '二叉搜索树',
        pathText: '数据结构课程 / 树 / 二叉搜索树',
        tags: ['树', '二叉搜索树'],
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchedUrls.push(url);
        return jsonResponse({ nodes: options });
      }),
    );

    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    const user = userEvent.setup();

    render(
      <PublicMindmapNodePickerDialog
        open
        onOpenChange={onOpenChange}
        problemTitle="P1001 私有测试题"
        confirmLabel="挂载并公开到学校题库"
        onConfirm={onConfirm}
      />,
    );

    await waitFor(() => {
      expect(fetchedUrls).toHaveLength(1);
      expect(new URL(fetchedUrls[0], ORIGIN).pathname).toBe('/d/cs101/problem/school-bank/public-nodes');
    });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('P1001 私有测试题')).toBeInTheDocument();
    expect(within(dialog).getByText('算法知识图谱')).toBeInTheDocument();
    expect(within(dialog).getByText('数据结构课程')).toBeInTheDocument();
    expect(within(dialog).getByText('全站公开')).toBeInTheDocument();
    expect(within(dialog).getByText('仅教师组卷')).toBeInTheDocument();

    const confirmBtn = within(dialog).getByRole('button', { name: '挂载并公开到学校题库' });
    expect(confirmBtn).toBeDisabled();

    // Select a node from the first public map
    await user.click(within(dialog).getByRole('checkbox', { name: '算法知识图谱 / 图论 / 最短路' }));
    expect(confirmBtn).toBeEnabled();
    expect(within(dialog).getByText('已选 1 个公共节点')).toBeInTheDocument();

    // Search for a node in the second map and multi-select it
    await user.type(within(dialog).getByLabelText('搜索公共导图节点'), '二叉搜索');
    expect(within(dialog).queryByRole('checkbox', { name: '算法知识图谱 / 动态规划' })).toBeNull();
    await user.click(within(dialog).getByRole('checkbox', { name: '数据结构课程 / 树 / 二叉搜索树' }));

    expect(within(dialog).getByText('已选 2 个公共节点')).toBeInTheDocument();
    expect(within(dialog).getByText('将生成的知识标签预览')).toBeInTheDocument();
    expect(within(dialog).getAllByText('最短路').length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText('二叉搜索树').length).toBeGreaterThan(0);

    await user.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith([
      '67f000000000000000000101',
      '67f000000000000000000201',
    ]);
  });

  it('shows retryable error alert when loading public nodes fails', async () => {
    let attempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          return jsonResponse(
            {
              error: {
                name: 'ValidationError',
                errorCode: 'ValidationError',
                code: 500,
                status: 500,
                params: [],
                message: '公共导图节点读取失败',
              },
            },
            500,
          );
        }
        return jsonResponse({
          nodes: [
            {
              id: '67f000000000000000000101',
              mapId: '67f000000000000000000001',
              mapTitle: '算法导图',
              publicVisibility: 'public',
              topic: '二分',
              label: '算法导图 / 二分',
              tags: ['二分'],
              inheritedTags: ['基础算法', '二分'],
            },
          ],
        });
      }),
    );

    const user = userEvent.setup();
    render(
      <PublicMindmapNodePickerDialog
        open
        onOpenChange={() => {}}
        onConfirm={() => {}}
      />,
    );

    expect(await screen.findByText('公共导图节点读取失败')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重新加载' }));
    expect(await screen.findByRole('checkbox', { name: '算法导图 / 二分' })).toBeInTheDocument();
  });

  it('surfaces PUBLIC_MINDMAP_NODE_REQUIRED with missingPublicNodePids and guidance for teach-share errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            code: 'PUBLIC_MINDMAP_NODE_REQUIRED',
            missingPublicNodeDocIds: [101, 102],
            missingPublicNodePids: ['P101', 'P102'],
            error: {
              name: 'PUBLIC_MINDMAP_NODE_REQUIRED',
              errorCode: 'PUBLIC_MINDMAP_NODE_REQUIRED',
              code: 409,
              status: 409,
              params: [
                '以下题目尚未挂载已发布公共知识导图节点，不能共享',
                {
                  code: 'PUBLIC_MINDMAP_NODE_REQUIRED',
                  missingPublicNodeDocIds: [101, 102],
                  missingPublicNodePids: ['P101', 'P102'],
                },
              ],
              message: '以下题目尚未挂载已发布公共知识导图节点，不能共享',
            },
          },
          409,
        ),
      ),
    );

    let caught: unknown;
    try {
      await postJson(teachApi.share('homework', 'hw-1'), { shared: true }, '学校内共享失败');
    } catch (error) {
      caught = error;
    }

    expect(isPublicMindmapNodeRequiredError(caught)).toBe(true);
    if (!isPublicMindmapNodeRequiredError(caught)) throw new Error('expected PublicMindmapNodeRequiredError');
    expect(caught.missingPublicNodePids).toEqual(['P101', 'P102']);
    expect(caught.missingPublicNodeDocIds).toEqual([101, 102]);
    expect(caught.message).toContain('P101、P102');
    expect(caught.message).toContain('公共知识导图节点');
  });

  it('shows clickable virtual owner link and mounts public node via PublicMindmapNodePickerDialog in PracticePreviewSheet', async () => {
    const postPayloads: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          ORIGIN,
        );
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.pathname === '/teach-api/bank/301') {
          return jsonResponse({
            item: {
              docId: 301,
              pid: 'G301',
              title: '私有练习题',
              kind: 'programming',
              difficulty: 2,
              tags: [],
              nSubmit: 0,
              nAccept: 0,
              hidden: true,
              mine: true,
              schoolShared: false,
              ownerName: '张老师',
              hasPublishedPublicNode: false,
              virtualOwner: { uid: 9001, uname: '算法课程组', bio: '', active: true },
              courseId: null,
              nodePath: [],
            },
            content: '请计算两数之和。',
            limits: { timeMs: 1000, memoryMb: 256 },
            objective: null,
          });
        }
        if (method === 'GET' && url.pathname === '/problem/school-bank/public-nodes') {
          return jsonResponse({
            nodes: [
              {
                id: '67f000000000000000000301',
                mapId: '67f000000000000000000001',
                mapTitle: '算法导图',
                publicVisibility: 'public',
                title: '基础数学',
                pathText: '算法导图 / 基础数学',
                tags: ['数学'],
              },
            ],
          });
        }
        if (method === 'POST' && url.pathname === '/problem/school-bank') {
          postPayloads.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse({
            changed: [301],
            unchanged: [],
            knowledgeNodeIds: ['67f000000000000000000301'],
            tag: ['数学'],
          });
        }
        return jsonResponse({ error: { message: 'not found' } }, 404);
      }),
    );

    const onSchoolShared = vi.fn();
    const user = userEvent.setup();
    render(
      <ToastProvider>
        <PracticePreviewSheet
          item={{
            docId: 301,
            pid: 'G301',
            title: '私有练习题',
            kind: 'programming',
            difficulty: 2,
            hidden: true,
            mine: true,
            schoolShared: false,
            ownerName: '张老师',
          }}
          open
          onOpenChange={() => {}}
          occurrences={[]}
          onSchoolShared={onSchoolShared}
        />
      </ToastProvider>,
    );

    const ownerLink = await screen.findByRole('link', { name: '算法课程组' });
    expect(ownerLink).toHaveAttribute('href', '/user/9001');

    await user.click(screen.getByRole('switch', { name: '共享到学校题库' }));
    const dialog = await screen.findByRole('dialog', { name: '选择公共知识导图节点' });
    await user.click(await within(dialog).findByRole('checkbox', { name: '算法导图 / 基础数学' }));
    await user.click(within(dialog).getByRole('button', { name: '挂载并共享到学校题库' }));

    await waitFor(() => {
      expect(postPayloads).toEqual([
        {
          docId: 301,
          enabled: true,
          publicMindmapNodeIds: ['67f000000000000000000301'],
        },
      ]);
      expect(onSchoolShared).toHaveBeenCalledWith(301, true);
    });
  });
});
