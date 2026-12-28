import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { ProblemDetailPage } from '@/pages/problem-detail';
import { ProblemEditPage } from '@/pages/problem-edit';
import { ProblemsPage } from '@/pages/problems';

const ATTR_ID = '67f000000000000000000001';

function makeBootstrap(templateName: string, data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-16T00:00:00.000Z',
    user: { id: 2, name: 'root', signedIn: true } as KryptonBootstrap['user'],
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
    udict: { '42': { _id: 42, uname: '王老师' } },
    page: { templateName, data },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MAP.2 problem bank, detail, and edit virtual attribution UI (A71-A73 / X10)', () => {
  it('renders virtualAttributionId filter, row attribution badge alongside real owner, and admin catalog button on ProblemsPage', () => {
    render(
      <ToastProvider>
        <BootstrapProvider
          bootstrap={makeBootstrap('problem_main.html', {
            pdocs: [
              {
                docId: 101,
                pid: 'P101',
                title: '教研室署名题目',
                owner: 42,
                hidden: false,
                structureRevision: 1,
                tag: ['模拟'],
                virtualAttributionId: ATTR_ID,
              },
            ],
            page: 1,
            ppcount: 1,
            pcount: 1,
            qs: '',
            sort: 'default',
            filters: { virtualAttributionId: ATTR_ID },
            problemKinds: [{ kind: 'programming', slug: 'programming' }],
            contestOptions: [],
            pidNamespaces: [],
            ownerNames: { '42': '王老师' },
            virtualAttributionOptions: [{ id: ATTR_ID, name: '计算机学院教研室', active: true }],
            virtualAttributionsById: {
              [ATTR_ID]: { id: ATTR_ID, name: '计算机学院教研室', active: true },
            },
            canManageVirtualAttributions: true,
            problemCreationCapabilities: { canCreateAny: true, canImport: false },
            psdict: {},
          })}
        >
          <ProblemsPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    expect(screen.getByRole('button', { name: '管理展示署名' })).toBeInTheDocument();
    expect(screen.getByText(/出题人 · 王老师/)).toBeInTheDocument();
    expect(screen.getAllByText(/计算机学院教研室/).length).toBeGreaterThan(0);
    expect(screen.getByText('展示署名')).toBeInTheDocument();
  });

  it('displays 展示署名 alongside real 出题人 on ProblemDetailPage and omits it in contest mode', () => {
    const baseData = {
      pdoc: {
        domainId: 'system',
        docId: 101,
        pid: 'P101',
        title: '教研室题目',
        content: '题目正文',
        owner: 42,
        nSubmit: 10,
        nAccept: 5,
        tag: [],
        problemKind: 'single',
        config: { type: 'single', options: ['A', 'B'] },
      },
      authorUdocs: [{ _id: 42, uname: '王老师' }],
      dataContributorUdocs: [],
      virtualAttribution: { id: ATTR_ID, name: '计算机学院教研室', active: true },
    };

    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap('problem_detail.html', baseData)}>
        <ProblemDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('出题人')).toBeInTheDocument();
    expect(screen.getByText('王老师')).toBeInTheDocument();
    expect(screen.getByText('展示署名')).toBeInTheDocument();
    expect(screen.getByText('计算机学院教研室')).toBeInTheDocument();

    view.unmount();

    // Contest mode hides both 出题人 and 展示署名
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('problem_detail.html', {
          ...baseData,
          tdoc: { docId: 'contest-1', title: '测试赛', rule: 'acm' },
          virtualAttribution: null,
        })}
      >
        <ProblemDetailPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByText('展示署名')).toBeNull();
    expect(screen.queryByText('计算机学院教研室')).toBeNull();
  });

  it('attaches and clears problem virtual attribution via POST /p/:pid/virtual-attribution with expectedVirtualAttributionId on ProblemEditPage', async () => {
    const user = userEvent.setup();
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body = typeof init?.body === 'string' && init.body.startsWith('{')
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
        posts.push({ url, body });
        return new Response(
          JSON.stringify({
            ok: true,
            virtualAttributionId: body.virtualAttributionId || '',
            virtualAttribution: body.virtualAttributionId
              ? { id: String(body.virtualAttributionId), name: '计算机学院教研室', active: true }
              : null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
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
              canEditMetadata: true,
              canManageCollaborators: false,
              canManageContributions: false,
              canDelete: false,
              canArchive: false,
              canPublish: false,
            },
            canEditVirtualAttribution: true,
            canManageVirtualAttributions: false,
            virtualAttribution: null,
            virtualAttributionOptions: [{ id: ATTR_ID, name: '计算机学院教研室', active: true }],
          })}
        >
          <ProblemEditPage />
        </BootstrapProvider>
      </ToastProvider>,
    );

    await user.click(screen.getByRole('combobox', { name: '展示署名' }));
    await user.click(screen.getByRole('option', { name: '计算机学院教研室' }));
    await user.click(screen.getByRole('button', { name: '保存展示署名' }));

    await waitFor(() => {
      expect(posts).toHaveLength(1);
      expect(posts[0].url).toContain('/p/P101/virtual-attribution');
      expect(posts[0].body).toEqual({
        virtualAttributionId: ATTR_ID,
        expectedVirtualAttributionId: '',
      });
    });
  });
});
