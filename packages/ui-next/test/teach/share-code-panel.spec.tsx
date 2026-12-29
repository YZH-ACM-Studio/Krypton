import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@/components/ui/dialog';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { TeachShareClaimPage } from '@/pages/teach/share-claim';
import { ShareCodePanel } from '@/pages/teach/share-code-panel';
import { SharePanel } from '@/pages/teach/settings-kit';

const CONTAINER_ID = '64b7c3a2e4b0f96d1a2c3d88';
const SHARE_CODES_URL = `/teach/homework/${CONTAINER_ID}/share-codes`;
const SHARE_URL = `/teach/homework/${CONTAINER_ID}/share`;

interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  body: string;
}

function makeBootstrap(pageData: unknown, templateName = 'teach_share_claim.html'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-25T10:00:00.000Z',
    user: {
      id: 20,
      name: 'li_teacher',
      mail: 'li@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'teacher',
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
      domains: '/domains',
      messages: '/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/settings',
      security: '/security',
      files: '/files',
      records: '/records',
      domainDashboard: '/domain',
      domainPermission: '/domain/perm',
      manage: '/manage',
      status: '/status',
      problemDetail: '/p/:pid',
      contestDetail: '/contest/:tid',
      homeworkDetail: '/homework/:tid',
      trainingDetail: '/training/:tid',
      discussionDetail: '/discuss/:did',
      discussionNode: '/discuss/node/:node',
      userDetail: '/user/:uid',
      recordDetail: '/record/:rid',
    },
    udict: {},
    page: { templateName, data: pageData },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://krypton.local');
  if (input instanceof URL) return input;
  return new URL(input.url);
}

function installFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): RecordedRequest[] {
  const calls: RecordedRequest[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    const record: RecordedRequest = {
      method,
      pathname: url.pathname,
      search: url.search,
      body,
    };
    calls.push(record);
    return handler(record);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function sampleListPayload(codes: Array<Record<string, unknown>> = []): Record<string, unknown> {
  return {
    type: 'homework',
    id: CONTAINER_ID,
    title: '数据结构期中作业',
    canGenerateCopy: true,
    canGenerateCollaborate: true,
    grantableCapabilities: ['view_set', 'view_grades', 'view_roster', 'verify_set', 'manage_collaborators'],
    canGrantSyncProblemVerify: true,
    ownGrantableHiddenProblems: [
      { docId: 102, pid: 'P102', title: '自创栈隐藏题' },
    ],
    unshareableHiddenProblems: [
      { docId: 103, pid: 'P103', title: '托管例题甲', reason: 'managed', ownerName: '题库管理员' },
    ],
    codes,
  };
}

describe('share code panel, share panel side-by-side layout & share claim page', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('creates a copy share code, explains digest-only rows, lists claims and revokes', async () => {
    const user = userEvent.setup();
    const codeId = '64b7c3a2e4b0f96d1a2c3d91';
    const existingCode = {
      _id: codeId,
      mode: 'copy',
      hint: 'a1b2c3d4',
      status: 'active',
      effectiveStatus: 'active',
      maxUses: 3,
      usedCount: 1,
      expiresAt: null,
      note: '发给软件学院老师',
      grantOwnHiddenPids: [102],
      collabConfig: null,
      createdBy: 10,
      createdByName: '陈老师',
      createdAt: '2026-12-25T08:00:00.000Z',
      revokedBy: null,
      revokedByName: null,
      revokedAt: null,
      canRevoke: true,
      canReveal: false,
      legacyDigestOnly: true,
      claims: [
        {
          claimedBy: 20,
          claimedByName: '李老师',
          claimedAt: '2026-12-25T09:00:00.000Z',
          resultDocId: '64b7c3a2e4b0f96d1a2c3d99',
          grantedPids: [102],
        },
      ],
    };

    let listItems: Array<Record<string, unknown>> = [existingCode];
    const calls = installFetch((req) => {
      if (req.method === 'GET' && req.pathname === SHARE_CODES_URL) {
        return jsonResponse(sampleListPayload(listItems));
      }
      if (req.method === 'POST' && req.pathname === SHARE_CODES_URL) {
        const createdItem = {
          ...existingCode,
          _id: '64b7c3a2e4b0f96d1a2c3d92',
          hint: '99887766',
          usedCount: 0,
          canReveal: true,
          legacyDigestOnly: false,
          claims: [],
        };
        listItems = [createdItem, ...listItems];
        return jsonResponse({
          code: 'KT-ABCD-EFGH-JKLM-NPQR-2345',
          sharePath: '/teach/share/KT-ABCD-EFGH-JKLM-NPQR-2345',
          item: createdItem,
        });
      }
      if (req.method === 'POST' && req.pathname === `${SHARE_CODES_URL}/${codeId}/revoke`) {
        listItems = listItems.map((item) => (
          item._id === codeId
            ? { ...item, status: 'revoked', effectiveStatus: 'revoked', canRevoke: false }
            : item
        ));
        return jsonResponse({ success: true, item: listItems.find((item) => item._id === codeId) });
      }
      return jsonResponse({ error: { message: 'not found' } }, 404);
    });

    render(
      <>
        <ShareCodePanel type="homework" id={CONTAINER_ID} canGenerateCopy canGenerateCollaborate />
        <DialogHost />
      </>,
    );

    expect(await screen.findByText('···a1b2c3d4')).toBeVisible();
    expect(screen.getByText('已用 1 / 3')).toBeVisible();
    expect(screen.getByText(/旧分享码仅保存了摘要/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '复制分享码' })).not.toBeInTheDocument();

    // Expand claims audit
    await user.click(screen.getByRole('button', { name: /领取记录 \(1\)/ }));
    expect(await screen.findByText('李老师')).toBeVisible();

    // Open create dialog, confirm own hidden grant checkbox, verify unshareable hidden notice, submit
    await user.click(screen.getByRole('button', { name: '生成分享码' }));
    const dialog = await screen.findByRole('dialog', { name: '生成题目集分享码' });
    expect(within(dialog).getByText('托管例题甲')).toBeVisible();
    expect(within(dialog).getByText('托管隐藏题')).toBeVisible();
    const grantCheckbox = within(dialog).getByLabelText(/向领取者定向授权我的 1 道隐藏题/);
    await user.click(grantCheckbox);
    await user.click(within(dialog).getByRole('button', { name: '生成分享码' }));

    const revealDialog = await screen.findByRole('dialog', { name: '分享码已生成' });
    expect(within(revealDialog).getByText('KT-ABCD-EFGH-JKLM-NPQR-2345')).toBeVisible();
    expect(within(revealDialog).getByText(/\/teach\/share\/KT-ABCD-EFGH-JKLM-NPQR-2345/)).toBeVisible();

    const createCall = calls.find((c) => c.method === 'POST' && c.pathname === SHARE_CODES_URL);
    expect(createCall).toBeTruthy();
    const posted = JSON.parse(createCall?.body ?? '{}') as Record<string, unknown>;
    expect(posted.mode).toBe('copy');
    expect(posted.grantOwnHidden).toBe(true);
    expect(posted.expectedOwnDocIds).toEqual([102]);

    await user.click(within(revealDialog).getByRole('button', { name: '完成' }));
    expect(await screen.findByRole('button', { name: '复制分享码' })).toBeVisible();
    await waitFor(() => expect(screen.queryByText('KT-ABCD-EFGH-JKLM-NPQR-2345')).not.toBeInTheDocument());

    // Revoke the original code
    const revokeButtons = screen.getAllByRole('button', { name: '撤销' });
    const targetRevoke = revokeButtons[revokeButtons.length - 1];
    if (!targetRevoke) throw new Error('missing revoke button');
    await user.click(targetRevoke);
    const confirmModal = await screen.findByRole('dialog', { name: /撤销分享码/ });
    await user.click(within(confirmModal).getByRole('button', { name: '确认撤销' }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.pathname === `${SHARE_CODES_URL}/${codeId}/revoke`)).toBe(true);
    });
  });

  it('revalidates each clipboard action on the selected code, keeps the path domain, and handles clipboard denial and lost access', async () => {
    window.history.replaceState(null, '', `/d/math/teach/homework/${CONTAINER_ID}`);
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    const code = 'KT-ABCD-EFGH-JKLM-NPQR-2345';
    const id = '64b7c3a2e4b0f96d1a2c3d91';
    const path = `/d/math${SHARE_CODES_URL}`;
    const target = `${path}/${id}/reveal`;
    const row = {
      _id: id, mode: 'collaborate', hint: '12345678', status: 'active', effectiveStatus: 'active',
      maxUses: 3, usedCount: 1, expiresAt: null, note: '', grantOwnHiddenPids: [],
      collabConfig: { preset: 'custom', capabilities: ['view_set', 'export_student_papers'], syncProblemVerify: false },
      createdBy: 10, createdByName: '陈老师', createdAt: '2026-12-25T08:00:00.000Z',
      canRevoke: true, legacyDigestOnly: false, claims: [],
    };
    let allowed = true;
    const calls = installFetch((req) => {
      if (req.method === 'GET' && req.pathname === path) {
        return jsonResponse(sampleListPayload([
          { ...row, canReveal: allowed },
          { ...row, _id: '64b7c3a2e4b0f96d1a2c3d92', createdBy: 11, canReveal: false },
          { ...row, _id: '64b7c3a2e4b0f96d1a2c3d93', effectiveStatus: 'exhausted', usedCount: 3, canReveal: false },
        ]));
      }
      if (req.method === 'POST' && req.pathname === target && allowed) {
        return jsonResponse({ code, sharePath: `/teach/share/${code}` });
      }
      return jsonResponse({ error: {
        name: 'NotFoundError', errorCode: 'NOT_FOUND', code: 404, status: 404, params: [], message: '分享码无效或已失效',
      } }, 404);
    });
    render(<ShareCodePanel type="homework" id={CONTAINER_ID} canGenerateCopy canGenerateCollaborate />);
    const copy = await screen.findByRole('button', { name: '复制分享码' });
    const link = screen.getByRole('button', { name: '复制链接' });
    expect(calls).toHaveLength(1);
    await user.click(copy);
    await waitFor(() => expect(write).toHaveBeenLastCalledWith(code));
    await user.click(link);
    await waitFor(() => expect(write).toHaveBeenLastCalledWith(`${window.location.origin}/d/math/teach/share/${code}`));
    expect(screen.queryByText(code)).not.toBeInTheDocument();
    write.mockRejectedValueOnce(new Error('denied'));
    await user.click(copy);
    const manual = await screen.findByRole('dialog', { name: '手动复制分享码' });
    expect(within(manual).getByText(code)).toBeVisible();
    allowed = false;
    await user.click(within(manual).getByRole('button', { name: '复制链接' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '复制分享码' })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText(code)).not.toBeInTheDocument());
    expect(write).toHaveBeenCalledTimes(3);
    expect(calls.filter((req) => req.method === 'POST')).toEqual(
      Array.from({ length: 4 }, () => ({ method: 'POST', pathname: target, search: '', body: '{}' })),
    );
  });

  it.each([1, 5])('requires explicit student-paper export selection on a %i-use invitation', async (uses) => {
    const user = userEvent.setup();
    const calls = installFetch((req) => {
      if (req.method === 'GET') {
        return jsonResponse({ ...sampleListPayload(), canGenerateCopy: false,
          grantableCapabilities: ['view_set', 'manage_collaborators', 'export_student_papers', 'adjust_client_performance', 'approve_open_exception'] });
      }
      return jsonResponse({ error: {
        name: 'PermissionError', errorCode: 'PERMISSION_DENIED', code: 403, status: 403, params: [], message: '当前无权生成此邀请码',
      } }, 403);
    });
    render(<ShareCodePanel type="homework" id={CONTAINER_ID} canGenerateCopy={false} canGenerateCollaborate />);
    await user.click(await screen.findByRole('button', { name: '生成分享码' }));
    const form = within(await screen.findByRole('dialog', { name: '生成题目集分享码' }));
    if (uses > 1) await user.click(form.getByRole('button', { name: '限量多次' }));
    await user.click(form.getByRole('button', { name: /展开细粒度权限微调/ }));
    expect(form.getByLabelText('调整本场客户端性能')).not.toBeChecked();
    expect(form.getByLabelText('批准例外开卷')).not.toBeChecked();
    const check = form.getByLabelText('导出学生答卷');
    expect(check).not.toBeChecked();
    await user.click(check);
    await user.click(form.getByRole('button', { name: '生成分享码' }));
    expect(await form.findByText('当前无权生成此邀请码')).toBeVisible();
    const request = calls.find((req) => req.method === 'POST');
    expect(JSON.parse(request?.body ?? '{}')).toMatchObject({
      mode: 'collaborate', maxUses: uses, collabConfig: { capabilities: expect.arrayContaining(['export_student_papers']) },
    });
  });

  it('renders manual share codes panel alongside school sharing panel in SharePanel', async () => {
    installFetch((req) => {
      if (req.method === 'GET' && req.pathname === SHARE_CODES_URL) {
        return jsonResponse(sampleListPayload([]));
      }
      if (req.method === 'GET' && req.pathname === SHARE_URL) {
        return jsonResponse({
          shared: null,
          canShare: true,
          ownHiddenUnshared: [],
          othersHiddenUnshared: [],
        });
      }
      return jsonResponse({ error: { message: 'not found' } }, 404);
    });

    render(
      <>
        <SharePanel type="homework" id={CONTAINER_ID} canShare canGenerateCopyShareCode canGenerateCollabShareCode />
        <DialogHost />
      </>,
    );

    expect(await screen.findByText('手动分享码（推荐）')).toBeVisible();
    expect(screen.getByRole('heading', { name: '学校内共享' })).toBeVisible();
  });

  it('auto-previews via POST body on landing page and handles copy + collaborate claim confirmation flows', async () => {
    const user = userEvent.setup();
    const calls = installFetch((req) => {
      if (req.method === 'POST' && req.pathname === '/teach/share-codes/preview') {
        const body = JSON.parse(req.body) as { code?: string };
        if (body.code === 'KT-COLLAB-CODE-0001') {
          return jsonResponse({
            mode: 'collaborate',
            hint: '11223344',
            type: 'exam',
            rule: 'exam',
            setPurpose: 'exam',
            title: '期中机考',
            ownerName: '陈老师',
            createdByName: '陈老师',
            note: '欢迎一起验题',
            expiresAt: null,
            remainingUses: 2,
            alreadyClaimed: false,
            isOwner: false,
            isExistingCollaborator: true,
            existingCapabilities: ['view_set', 'view_grades'],
            collabConfig: {
              preset: 'verifier',
              capabilities: ['view_set', 'verify_set'],
              syncProblemVerify: true,
            },
            resultingPreset: 'custom',
            resultingCapabilities: ['view_set', 'view_grades', 'verify_set'],
            resultingSyncProblemVerify: true,
          });
        }
        return jsonResponse({
          mode: 'copy',
          hint: '55667788',
          type: 'homework',
          rule: 'homework',
          setPurpose: 'homework',
          title: '数据结构作业',
          ownerName: '陈老师',
          createdByName: '陈老师',
          note: '',
          expiresAt: null,
          remainingUses: 1,
          alreadyClaimed: false,
          canCreate: true,
          problemCount: 2,
          problems: [
            { docId: 102, pid: 'P102', title: '自创栈隐藏题', kind: 'programming', hidden: true, willGrant: true, unusable: false },
            { docId: 103, pid: 'P103', title: '托管隐藏题', kind: 'programming', hidden: true, willGrant: false, unusable: true },
          ],
          willGrantHiddenPids: [102],
          unusablePids: [103],
        });
      }
      if (req.method === 'POST' && req.pathname === '/teach/share-codes/claim') {
        return jsonResponse({
          ok: true,
          mode: 'copy',
          redirectUrl: '/teach/homework/64b7c3a2e4b0f96d1a2c3daa',
          title: '数据结构作业',
        });
      }
      return jsonResponse({ error: { message: 'not found' } }, 404);
    });

    render(
      <BootstrapProvider bootstrap={makeBootstrap({ initialCode: 'KT-COPY-CODE-0001' })}>
        <TeachShareClaimPage />
      </BootstrapProvider>,
    );

    expect(await screen.findByText('数据结构作业')).toBeVisible();
    expect(screen.getByText('随码定向授权')).toBeVisible();
    expect(screen.getByText('无权使用 · 将跳过')).toBeVisible();

    // Must send code in POST JSON body, never in URL query string
    const previewCall = calls.find((c) => c.pathname === '/teach/share-codes/preview');
    expect(previewCall?.method).toBe('POST');
    expect(previewCall?.search).toBe('');
    expect(JSON.parse(previewCall?.body ?? '{}')).toEqual({ code: 'KT-COPY-CODE-0001' });

    // Switch to collaborate code preview
    const input = screen.getByLabelText('分享码');
    await user.clear(input);
    await user.type(input, 'KT-COLLAB-CODE-0001');
    await user.click(screen.getByRole('button', { name: '预览内容' }));

    expect(await screen.findByText('期中机考')).toBeVisible();
    expect(screen.getByText(/按权限并集升级/)).toBeVisible();
    expect(screen.getByText('同步授予赛内题目验题权')).toBeVisible();
    expect(screen.getByRole('button', { name: '确认加入协作' })).toBeEnabled();
  });

  it('disables out-of-scope presets in collaborate mode creation and blocks claim when canCreate is false or user is owner', async () => {
    const user = userEvent.setup();
    const calls = installFetch((req) => {
      if (req.method === 'GET' && req.pathname === SHARE_CODES_URL) {
        return jsonResponse(sampleListPayload([]));
      }
      if (req.method === 'POST' && req.pathname === SHARE_CODES_URL) {
        return jsonResponse({
          code: 'KT-COLL-AB01-2345-6789-ABCD',
          sharePath: '/teach/share/KT-COLL-AB01-2345-6789-ABCD',
          item: {
            _id: '64b7c3a2e4b0f96d1a2c3d95',
            mode: 'collaborate',
            hint: 'cafebabe',
            status: 'active',
            effectiveStatus: 'active',
            maxUses: 1,
            usedCount: 0,
            expiresAt: null,
            note: '',
            grantOwnHiddenPids: [],
            collabConfig: {
              preset: 'verifier',
              capabilities: ['view_set', 'verify_set'],
              syncProblemVerify: true,
            },
            createdBy: 10,
            createdByName: '陈老师',
            createdAt: '2026-12-25T10:00:00.000Z',
            revokedBy: null,
            revokedByName: null,
            revokedAt: null,
            canRevoke: true,
            canReveal: true,
            legacyDigestOnly: false,
            claims: [],
          },
        });
      }
      if (req.method === 'POST' && req.pathname === '/teach/share-codes/preview') {
        const body = JSON.parse(req.body) as { code?: string };
        if (body.code === 'KT-NO-CREATE') {
          return jsonResponse({
            mode: 'copy',
            hint: '11112222',
            type: 'practice',
            rule: 'problem_set',
            setPurpose: null,
            title: '练习集',
            ownerName: '陈老师',
            createdByName: '陈老师',
            note: '',
            expiresAt: null,
            remainingUses: 1,
            alreadyClaimed: false,
            canCreate: false,
            problemCount: 0,
            problems: [],
            willGrantHiddenPids: [],
            unusablePids: [],
          });
        }
        return jsonResponse({
          mode: 'collaborate',
          hint: '33334444',
          type: 'exam',
          rule: 'exam',
          setPurpose: 'exam',
          title: '自己的考试',
          ownerName: '陈老师',
          createdByName: '陈老师',
          note: '',
          expiresAt: null,
          remainingUses: 1,
          alreadyClaimed: false,
          isOwner: true,
          isExistingCollaborator: false,
          existingCapabilities: [],
          collabConfig: { preset: 'viewer', capabilities: ['view_set', 'view_grades', 'view_roster'], syncProblemVerify: false },
          resultingPreset: 'viewer',
          resultingCapabilities: ['view_set', 'view_grades', 'view_roster'],
          resultingSyncProblemVerify: false,
        });
      }
      return jsonResponse({ error: { message: 'not found' } }, 404);
    });

    render(
      <>
        <ShareCodePanel type="homework" id={CONTAINER_ID} canGenerateCopy canGenerateCollaborate />
        <DialogHost />
      </>,
    );

    await user.click(await screen.findByRole('button', { name: '生成分享码' }));
    const dialog = await screen.findByRole('dialog', { name: '生成题目集分享码' });
    await user.click(within(dialog).getByRole('button', { name: /邀请加入协作者/ }));

    // Manager & TA presets require capabilities outside grantableCapabilities -> disabled
    expect(within(dialog).getByRole('button', { name: /^管理者/ })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: /^助教/ })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: /^验题人/ }));
    await user.click(within(dialog).getByLabelText(/同步授予赛内题目验题权/));
    await user.click(within(dialog).getByRole('button', { name: '生成分享码' }));

    await screen.findByRole('dialog', { name: '分享码已生成' });
    const postCreate = calls.find((c) => c.method === 'POST' && c.pathname === SHARE_CODES_URL);
    const posted = JSON.parse(postCreate?.body ?? '{}') as {
      mode: string;
      collabConfig: { preset: string; capabilities: string[]; syncProblemVerify: boolean };
    };
    expect(posted.mode).toBe('collaborate');
    expect(posted.collabConfig).toEqual({
      preset: 'verifier',
      capabilities: ['view_set', 'verify_set'],
      syncProblemVerify: true,
    });

    // Landing page disables claim for !canCreate and isOwner
    cleanup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap({ initialCode: 'KT-NO-CREATE' })}>
        <TeachShareClaimPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText(/您没有创建此类型题目集的权限/)).toBeVisible();
    expect(screen.getByRole('button', { name: '确认复制为我的草稿' })).toBeDisabled();

    cleanup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap({ initialCode: 'KT-OWNER-SELF' })}>
        <TeachShareClaimPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText(/您是这个题目集的所有者/)).toBeVisible();
    expect(screen.getByRole('button', { name: '确认加入协作' })).toBeDisabled();
  });
});
