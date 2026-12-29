import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { ProblemDetailPage } from '@/pages/problem-detail';
import { ProblemEditPage } from '@/pages/problem-edit';
import { ProblemsPage } from '@/pages/problems';

const VIRTUAL_UID = 9001;
const VIRTUAL_ACCOUNT = {
  uid: VIRTUAL_UID,
  uname: '计算机学院教研室',
  bio: '公共课程组题库',
  active: true,
};

function makeBootstrap(templateName: string, data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-29T00:00:00.000Z',
    user: {
      id: 2,
      name: 'root',
      signedIn: true,
      canBrowseProblemBank: true,
    } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      problems: '/p',
      problemDetail: '/p/__PID__',
      problemCreate: '/problem/create',
      records: '/record',
      recordDetail: '/record/__RID__',
      contests: '/contest',
      homework: '/homework',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
    } as unknown as KryptonBootstrap['urls'],
    udict: { 42: { _id: 42, uname: '王老师' } },
    page: { templateName, data },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('wave 2 problem bank, detail, and edit virtual account & schoolBank UI', () => {
  it('renders virtualOwnerUid filter (fetched from /api/virtual-accounts), virtual account link, and zero legacy 展示署名 on ProblemsPage', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.includes('/api/virtual-accounts')) {
          return jsonResponse({ items: [VIRTUAL_ACCOUNT], canManage: true });
        }
        return jsonResponse({ error: { message: 'unexpected' } }, 404);
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap('problem_main.html', {
            pdocs: [
              {
                docId: 101,
                pid: 'P101',
                title: '教研室归属题目',
                owner: VIRTUAL_UID,
                hidden: false,
                structureRevision: 1,
                tag: ['模拟'],
                virtualOwner: VIRTUAL_ACCOUNT,
              },
            ],
            page: 1,
            ppcount: 1,
            pcount: 1,
            qs: '',
            sort: 'default',
            filters: { virtualOwnerUid: VIRTUAL_UID },
            problemKinds: [{ kind: 'programming', slug: 'programming' }],
            contestOptions: [],
            pidNamespaces: [],
            ownerNames: { [String(VIRTUAL_UID)]: VIRTUAL_ACCOUNT.uname },
            virtualOwnerOptions: [VIRTUAL_ACCOUNT],
            virtualOwnersByUid: { [String(VIRTUAL_UID)]: VIRTUAL_ACCOUNT },
            canManageVirtualAccounts: true,
            problemCreationCapabilities: { canCreateAny: true, canImport: false },
            psdict: {},
          })}
        >
          <ProblemsPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(requestedUrls.some((url) => url.includes('/api/virtual-accounts'))).toBe(true);
    });
    expect(screen.queryByRole('button', { name: '管理展示署名' })).toBeNull();
    expect(screen.queryByText('展示署名')).toBeNull();
    expect(screen.getByRole('link', { name: '管理虚拟账号' })).toHaveAttribute('href', '/admin/accounts?accountType=virtual');
    expect(screen.getByRole('combobox', { name: '归属虚拟账号' })).toBeInTheDocument();
    const ownerLink = screen.getByRole('link', { name: /虚拟账号 · 计算机学院教研室/ });
    expect(ownerLink).toHaveAttribute('href', `/user/${VIRTUAL_UID}`);
  });

  it('displays clickable 归属虚拟账号 link to /user/:uid on ProblemDetailPage and omits it in contest mode', () => {
    const baseData = {
      pdoc: {
        domainId: 'system',
        docId: 101,
        pid: 'P101',
        title: '教研室题目',
        content: '题目正文',
        owner: VIRTUAL_UID,
        nSubmit: 10,
        nAccept: 5,
        tag: [],
        problemKind: 'single',
        config: { type: 'single', options: ['A', 'B'] },
      },
      authorUdocs: [{ _id: 42, uname: '王老师' }],
      dataContributorUdocs: [],
      virtualOwner: VIRTUAL_ACCOUNT,
    };

    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_detail.html', baseData)}>
        <ProblemDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('出题人')).toBeInTheDocument();
    expect(screen.getByText('王老师')).toBeInTheDocument();
    expect(screen.queryByText('展示署名')).toBeNull();
    expect(screen.getByText('归属虚拟账号')).toBeInTheDocument();
    const virtualLink = screen.getByRole('link', { name: /归属虚拟账号.*计算机学院教研室/ });
    expect(virtualLink).toHaveAttribute('href', `/user/${VIRTUAL_UID}`);

    view.unmount();

    // Contest mode hides virtualOwner
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('problem_detail.html', {
          ...baseData,
          tdoc: { docId: 'contest-1', title: '测试赛', rule: 'acm' },
          virtualOwner: null,
        })}
      >
        <ProblemDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByText('归属虚拟账号')).toBeNull();
    expect(screen.queryByText('计算机学院教研室')).toBeNull();
  });

  it('supports PRIV_EDIT_SYSTEM virtual owner transfer via POST /p/:pid/virtual-owner and atomic schoolBank mount dialog on ProblemEditPage', async () => {
    const user = userEvent.setup();
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.includes('/api/virtual-accounts')) {
          return jsonResponse({ items: [VIRTUAL_ACCOUNT], canManage: true });
        }
        if (method === 'GET' && url.includes('/problem/school-bank/public-nodes')) {
          return jsonResponse({
            nodes: [
              {
                id: 'node-public-1',
                mapId: 'map-public-1',
                mapTitle: '算法导图',
                publicVisibility: 'public',
                title: '图论',
                pathText: '算法导图 / 图论',
                tags: ['图论'],
              },
            ],
          });
        }
        const body = typeof init?.body === 'string' && init.body.startsWith('{')
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
        posts.push({ url, body });
        if (url.includes('/virtual-owner')) {
          return jsonResponse({
            ok: true,
            owner: VIRTUAL_UID,
            ownerName: VIRTUAL_ACCOUNT.uname,
            virtualOwner: VIRTUAL_ACCOUNT,
            structureRevision: 3,
          });
        }
        if (url.includes('/problem/school-bank')) {
          return jsonResponse({
            changed: [101],
            unchanged: [],
            knowledgeNodeIds: ['node-public-1'],
            tag: ['图论'],
          });
        }
        return jsonResponse({ error: { message: 'unexpected' } }, 404);
      }),
    );

    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap('problem_edit.html', {
            pdoc: {
              domainId: 'system',
              docId: 101,
              pid: 'P101',
              title: '普通编辑题',
              content: '题面内容',
              owner: 42,
              tag: [],
              hidden: true,
              problemKind: 'programming',
              structureRevision: 2,
            },
            problemAuthoringCapabilities: {
              canEditContent: true,
              canEditData: true,
              canEditTags: true,
              canManageCollaborators: false,
              canManageContributions: false,
              canDelete: false,
              canArchive: false,
              canPublish: false,
            },
            ownerSummary: { uid: 42, uname: '王老师', isVirtual: false },
            canTransferVirtualOwner: true,
            virtualOwner: null,
            virtualOwnerOptions: [VIRTUAL_ACCOUNT],
            canToggleSchoolBank: true,
            inSchoolBank: false,
            hasPublishedPublicNode: false,
            programmingTagState: {
              mode: 'converted',
              sourceTags: [],
              selectedNodeIds: [],
            },
            programmingMindmapOptions: [
              {
                id: 'node-public-1',
                mapId: 'map-public-1',
                mapTitle: '算法导图',
                label: '算法导图 / 图论',
                tags: ['图论'],
              },
            ],
          })}
        >
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    // No legacy 展示署名 or single 所属知识导图 select
    expect(screen.queryByText('展示署名')).toBeNull();
    expect(screen.queryByLabelText('所属知识导图')).toBeNull();

    // Transfer virtual owner via POST /p/P101/virtual-owner
    await user.click(screen.getByRole('combobox', { name: '目标虚拟账号' }));
    await user.click(screen.getByRole('option', { name: '计算机学院教研室' }));
    await user.click(screen.getByRole('button', { name: '转移归属' }));

    await waitFor(() => {
      const transfer = posts.find((entry) => entry.url.includes('/p/P101/virtual-owner'));
      expect(transfer?.body).toEqual({
        targetUid: VIRTUAL_UID,
        expectedRevision: 2,
      });
    });

    // Enable schoolBank when no published public node -> opens PublicMindmapNodePickerDialog
    await user.click(screen.getByRole('switch', { name: '公开到学校题库' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('checkbox', { name: '算法导图 / 图论' }));
    await user.click(within(dialog).getByRole('button', { name: '挂载并公开到学校题库' }));

    await waitFor(() => {
      const sharePost = posts.find((entry) => entry.url.includes('/problem/school-bank'));
      expect(sharePost?.body).toEqual({
        docId: 101,
        enabled: true,
        publicMindmapNodeIds: ['node-public-1'],
      });
    });
    expect(screen.getByRole('switch', { name: '公开到学校题库' })).toBeChecked();
  });
});
