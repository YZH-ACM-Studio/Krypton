import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { ExamEventPage, ExamInfrastructurePage } from '../src/pages/exam-infrastructure.tsx';

const EVENT = {
  eventId: '66b800000000000000000601',
  domainId: 'system',
  schoolId: '66b800000000000000000602',
  title: '校赛网络保障',
  type: 'external',
  contestId: null,
  lifecycle: 'scheduled',
  status: 'scheduled',
  startAt: '2026-08-20T01:00:00.000Z',
  endAt: '2026-08-20T04:00:00.000Z',
  ownerUid: 2,
  collaboratorUids: [3],
  revision: 2,
  auditRef: 'exam-event:66b800000000000000000601:2',
  createdAt: '2026-08-10T01:00:00.000Z',
  createdBy: 2,
  updatedAt: '2026-08-10T02:00:00.000Z',
  updatedBy: 2,
  archivedAt: null,
  archivedBy: null,
};

const PREPARATION_SUMMARY = {
  assignment: null,
  publicationRevision: 0,
  batch: null,
};

function bootstrap(data: Record<string, unknown>, allowed = true): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-08-11T00:00:00.000Z',
    user: { id: 2, name: 'teacher', signedIn: true, priv: 0, canManageExamInfrastructure: allowed } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: typeof data.eventId === 'string' ? 'admin_exam_event.html' : 'admin_exam_infrastructure.html', data },
  };
}

function renderPage(data: Record<string, unknown>, allowed = true) {
  const Page = typeof data.eventId === 'string' ? ExamEventPage : ExamInfrastructurePage;
  return render(
    <BootstrapProvider bootstrap={bootstrap(data, allowed)}>
      <Page />
    </BootstrapProvider>,
  );
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function executionFixture(items: unknown[]) {
  return {
    executionId: '66b800000000000000000610',
    revision: 3,
    networkPolicyRevision: 2,
    desiredState: 'active',
    policyRef: { id: '66b800000000000000000611', revision: 2, fingerprint: 'a'.repeat(64) },
    targetRef: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
    startAt: EVENT.startAt,
    hardEndAt: EVENT.endAt,
    operation: { kind: 'apply', status: 'received', failureReason: null },
    projection: {
      revision: 3,
      dispatchStatus: 'complete',
      summary: { applied: items.length },
      items,
      receivedAt: '2026-08-11T03:00:00.000Z',
    },
  };
}

function projectionItem(index: number, overrides: Record<string, unknown> = {}) {
  return {
    endpointId: `endpoint-${String(index).padStart(3, '0')}`,
    commandId: `command-${index}`,
    command: 'apply_network_policy',
    previousPolicyRevision: 1,
    expectedPolicyRevision: 2,
    appliedPolicyRevision: 2,
    status: 'applied',
    failureReason: null,
    online: true,
    networkPolicyState: { state: 'applied', policyRevision: 2 },
    ...overrides,
  };
}

function policyTemplateFixture(overrides: Record<string, unknown> = {}) {
  return {
    templateId: '66b800000000000000000611',
    name: '考试策略',
    status: 'active',
    revision: 2,
    collaboratorUids: [] as number[],
    draft: { version: 2, policy: { hosts: [], ips: [], ports: [] }, fingerprint: 'c'.repeat(64) },
    revisions: [
      {
        revision: 1,
        policy: { hosts: [], ips: [], ports: [443] },
        fingerprint: 'a'.repeat(64),
        publishedAt: '2026-08-11T02:00:00.000Z',
      },
    ],
    latestPublishedRevision: 1,
    ...overrides,
  };
}

function updatePreviewFixture(overrides: Record<string, unknown> = {}) {
  return {
    executionRevision: 3,
    configRevision: 3,
    fromPolicyRef: { id: '66b800000000000000000611', revision: 2, fingerprint: 'a'.repeat(64) },
    toPolicyRef: { id: '66b800000000000000000611', revision: 3, fingerprint: 'c'.repeat(64) },
    fromTargetRef: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
    toTargetRef: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
    previousNetworkPolicyRevision: 2,
    expectedNetworkPolicyRevision: 3,
    policyDiff: {
      effect: 'loosening',
      addedHosts: ['mirror.example.edu'],
      removedHosts: [],
      addedIps: [],
      removedIps: [],
      beforePorts: [443],
      afterPorts: [],
    },
    targetDiff: { beforeCount: 1, afterCount: 1, addedEndpointIds: [], removedEndpointIds: [] },
    requiresStop: false,
    ...overrides,
  };
}

type ExamEventFixture = Omit<typeof EVENT, 'type' | 'contestId'> & { type: string; contestId: string | null };

function detailFetch(
  execution: unknown,
  endpointIds: string[] = [],
  event: ExamEventFixture = EVENT,
  preparation: unknown = PREPARATION_SUMMARY,
  config = {
    revision: 2,
    policy: { id: '66b800000000000000000611', revision: 2, fingerprint: 'a'.repeat(64) },
    target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
  },
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/admin/exam-events/${EVENT.eventId}`) {
      return json({ event, schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }], preparation });
    }
    if (url.includes('/api/users')) {
      return json([{ _id: 3, uname: 'helper', displayName: '协助教师' }]);
    }
    if (/^\/contest\/[a-f0-9]{24}$/i.test(url)) {
      return json({
        tdoc: {
          docId: url.slice('/contest/'.length),
          title: '关联比赛',
          beginAt: EVENT.startAt,
          endAt: EVENT.endAt,
        },
      });
    }
    if (url.startsWith('/api/admin/exam-policy-templates')) return json({ templates: [] });
    if (url.endsWith('/target-assignment')) {
      return json({
        config,
        assignment: {
          assignmentId: '66b800000000000000000612',
          revision: 1,
          draft: { version: 1, sources: endpointIds.length ? [{ kind: 'endpoint', ids: endpointIds }] : [] },
          revisions: [
            {
              revision: 1,
              sources: [],
              sourceFingerprint: 'c'.repeat(64),
              targetFingerprint: 'b'.repeat(64),
              endpointIds,
              targetCount: endpointIds.length,
              publishedAt: '2026-08-11T02:00:00.000Z',
            },
          ],
          latestPublishedRevision: 1,
        },
        classrooms: endpointIds.length
          ? [
              {
                classroomId: '66b800000000000000000701',
                schoolId: event.schoolId,
                name: '未命名教室',
                layoutRevision: 1,
                seatCount: endpointIds.length,
              },
            ]
          : [],
        boundEndpoints: endpointIds.map((endpointId, index) => ({
          endpointId,
          label: `未命名教室 / A${String(index + 1).padStart(2, '0')}`,
        })),
      });
    }
    if (url.endsWith('/network-execution')) return json({ execution, updatePreview: null, updatePreviewWarning: null });
    throw new Error(`unexpected request: ${url}`);
  });
}

function hotUpdateFetch(execution: unknown, endpointIds: string[]) {
  const updatePreview = updatePreviewFixture();
  const { configRevision: revision, toPolicyRef: policy, toTargetRef: target } = updatePreview;
  const load = detailFetch(execution, endpointIds, EVENT, PREPARATION_SUMMARY, { revision, policy, target });
  return async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/network-execution')) return json({ execution, updatePreview });
    return load(input);
  };
}

function setEventPanel(panel: 'basics' | 'policy' | 'targets' | 'run', extra: Record<string, string> = {}) {
  const params = new URLSearchParams({ panel, ...extra });
  window.history.replaceState(null, '', `/admin/exam-infrastructure/events/${EVENT.eventId}?${params.toString()}`);
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('exam infrastructure workspace', () => {
  it('fails closed before requesting data when the bootstrap affordance is absent', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderPage({ eventId: null }, false);

    expect(screen.getByText('你没有管理考试基础设施的权限。')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps list and detail bootstrap contracts separate', () => {
    vi.stubGlobal('fetch', vi.fn());
    expect(() =>
      render(
        <BootstrapProvider bootstrap={bootstrap({ eventId: null })}>
          <ExamEventPage />
        </BootstrapProvider>,
      ),
    ).toThrow('考试活动页面响应格式不正确');
  });

  it('renders the empty list and exposes an accessible create dialog', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ events: [], schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }] })));
    const user = userEvent.setup();
    const { container } = renderPage({ eventId: null });

    expect(await screen.findByText('还没有考试活动')).toBeInTheDocument();
    const createButton = screen.getByRole('button', { name: '创建第一个活动' });
    await user.click(createButton);
    expect(screen.getByRole('dialog', { name: '新建考试活动' })).toBeInTheDocument();
    expect(container).toHaveAttribute('inert');
    expect(screen.getByRole('heading', { name: '新建考试活动' })).toBeInTheDocument();
    expect(screen.getByLabelText(/^活动名称/)).toHaveFocus();
    expect(screen.getByLabelText(/^学校/)).toHaveAttribute('role', 'combobox');
    expect(screen.getByLabelText(/^考试类型/)).toHaveAttribute('role', 'combobox');
    expect(screen.queryByLabelText('Contest ID')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('协作者 UID')).not.toBeInTheDocument();
    expect(screen.getByLabelText('协作者')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('heading', { name: '新建考试活动' })).not.toBeInTheDocument());
    expect(container).not.toHaveAttribute('inert');
    expect(createButton).toHaveFocus();
  });

  it('posts a new exam event from the create dialog', async () => {
    const created = { ...EVENT, eventId: '66b800000000000000000699', title: '新建机房场' };
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(input) === '/api/admin/exam-events') {
          posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json({ event: created });
        }
        return json({ events: [], schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }] });
      }),
    );
    const user = userEvent.setup();
    renderPage({ eventId: null });

    await user.click(await screen.findByRole('button', { name: '创建第一个活动' }));
    await user.type(screen.getByLabelText(/^活动名称/), '新建机房场');
    expect(screen.getByLabelText(/^学校/)).toHaveTextContent('计算机学院');
    fireEvent.change(screen.getByLabelText(/^开始时间/), { target: { value: '2026-08-20T09:00' } });
    fireEvent.change(screen.getByLabelText(/^硬截止时间/), { target: { value: '2026-08-20T12:00' } });
    await user.click(screen.getByRole('button', { name: '保存为草稿' }));

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({
      schoolId: EVENT.schoolId,
      title: '新建机房场',
      type: 'external',
      collaboratorUids: [],
    });
    expect(typeof posts[0].startAt).toBe('string');
    expect(typeof posts[0].endAt).toBe('string');
  });

  it.each(['', '/d/class-a'])('选择比赛后保留老师填的名称，计划失败后在原域 %s 打开已建活动', async (prefix) => {
    window.history.replaceState(null, '', `${prefix}/admin/exam-infrastructure`);
    const contest = { docId: '66b800000000000000000633', title: '秋季校赛', beginAt: EVENT.startAt, endAt: EVENT.endAt };
    const posted: Record<string, unknown>[] = [];
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(`${prefix}/contest?q=`)) return json({ tdocs: [contest] });
      requests.push(String(input));
      if (init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (String(input).endsWith(EVENT.eventId)) return new Response('计划冲突', { status: 409 });
        return json({ event: { ...EVENT, type: 'krypton', contestId: contest.docId, lifecycle: 'draft', status: 'draft', revision: 5 } });
      }
      return json({ events: [], schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }] });
    }));
    const user = userEvent.setup();
    renderPage({ eventId: null });
    await user.click(await screen.findByRole('button', { name: '创建第一个活动' }));
    await user.type(screen.getByLabelText(/^活动名称/), '一号机房');
    await user.click(screen.getByLabelText(/^考试类型/));
    await user.click(await screen.findByRole('option', { name: 'Krypton 比赛' }));
    expect(screen.queryByRole('button', { name: '创建并计划' })).not.toBeInTheDocument();
    await user.click(within(screen.getByLabelText('Krypton 比赛')).getByRole('textbox'));
    await user.keyboard('校赛');
    await user.click(await screen.findByRole('button', { name: /秋季校赛/ }));
    await user.click(screen.getByRole('button', { name: '创建并计划' }));
    expect(await screen.findByRole('link', { name: '打开已创建的活动' })).toHaveAttribute('href', `${prefix}/admin/exam-infrastructure/events/${EVENT.eventId}`);
    const collection = `${prefix}/api/admin/exam-events`;
    expect(requests).toEqual([collection, collection, `${collection}/${EVENT.eventId}`]);
    expect(posted).toEqual([
      { type: 'krypton', contestId: contest.docId, title: '一号机房', startAt: EVENT.startAt, endAt: EVENT.endAt,
        schoolId: EVENT.schoolId, collaboratorUids: [] },
      { action: 'schedule', expectedRevision: 5 },
    ]);
    expect(screen.queryByRole('button', { name: '创建并计划' })).not.toBeInTheDocument();
  });

  it('fails closed when contest search returns HTML instead of a contest list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('/contest?q=')) {
          return new Response('<html><title>比赛列表</title></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        return json({ events: [], schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }] });
      }),
    );
    const user = userEvent.setup();
    renderPage({ eventId: null });

    await user.click(await screen.findByRole('button', { name: '创建第一个活动' }));
    await user.click(screen.getByLabelText(/^考试类型/));
    await user.click(await screen.findByRole('option', { name: 'Krypton 比赛' }));
    await user.click(within(screen.getByLabelText('Krypton 比赛')).getByRole('textbox'));
    await user.keyboard('校赛');

    expect(await screen.findByRole('alert')).toHaveTextContent(/搜索比赛失败|响应格式不正确|无法解析/);
    expect(screen.queryByText('没有匹配的比赛')).not.toBeInTheDocument();
  });

  it('fails closed when contest search returns a malformed tdocs payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('/contest?q=')) return json({ tdocs: null });
        return json({ events: [], schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }] });
      }),
    );
    const user = userEvent.setup();
    renderPage({ eventId: null });

    await user.click(await screen.findByRole('button', { name: '创建第一个活动' }));
    await user.click(screen.getByLabelText(/^考试类型/));
    await user.click(await screen.findByRole('option', { name: 'Krypton 比赛' }));
    await user.click(within(screen.getByLabelText('Krypton 比赛')).getByRole('textbox'));
    await user.keyboard('校赛');

    expect(await screen.findByRole('alert')).toHaveTextContent('比赛响应格式不正确');
    expect(screen.queryByText('没有匹配的比赛')).not.toBeInTheDocument();
  });

  it('shows canonical lifecycle and type facts in the activity list', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ events: [EVENT], schools: [] })));
    renderPage({ eventId: null });

    const link = await screen.findByRole('link', { name: /校赛网络保障/ });
    expect(link).toHaveAttribute('href', `/admin/exam-infrastructure/events/${EVENT.eventId}`);
    expect(screen.getByText('待开始')).toBeInTheDocument();
    expect(screen.getByText('外部考试')).toBeInTheDocument();
  });

  it('活动列表和教室入口均使用当前路径域', async () => {
    window.history.replaceState(null, '', '/d/class-a/admin/exam-infrastructure');
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/d/class-a/api/admin/exam-infrastructure/classrooms') {
        return json({
          classrooms: [
            {
              classroomId: '66b800000000000000000701',
              schoolId: EVENT.schoolId,
              name: '北实 201 机房',
              layoutRevision: 3,
              seatCount: 120,
            },
          ],
        });
      }
      return json({ events: [EVENT], schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPage({ eventId: null });

    expect(await screen.findByRole('link', { name: /校赛网络保障/ })).toHaveAttribute('href', `/d/class-a/admin/exam-infrastructure/events/${EVENT.eventId}`);
    await user.click(screen.getByRole('button', { name: '教室终端' }));
    const link = await screen.findByRole('link', { name: /北实 201 机房/ });
    expect(link).toHaveAttribute('href', '/d/class-a/admin/exam-infrastructure/classrooms/66b800000000000000000701');
    expect(screen.getByText('120 座 · layout r3')).toBeInTheDocument();
  });

  it('活动详情、策略、终端、执行和关联比赛均在原域读取和跳转', async () => {
    const contestId = '66b800000000000000000633';
    const listPath = '/d/class-a/admin/exam-infrastructure';
    const eventPath = `${listPath}/events/${EVENT.eventId}`;
    window.history.replaceState(null, '', `${eventPath}?panel=basics`);
    const api = detailFetch(null, [], { ...EVENT, domainId: 'class-a', type: 'krypton', contestId });
    const fetchMock = vi.fn((input: RequestInfo | URL) => api(String(input).replace(/^\/d\/class-a\//, '/')));
    vi.stubGlobal('fetch', fetchMock);
    const bs = bootstrap({ eventId: EVENT.eventId });
    bs.domain.id = 'class-a';
    render(<BootstrapProvider bootstrap={bs}><ExamEventPage /></BootstrapProvider>);

    expect(await screen.findByRole('link', { name: '关联比赛' })).toHaveAttribute('href', `/d/class-a/contest/${contestId}`);
    expect(screen.getByRole('link', { name: '返回活动列表' })).toHaveAttribute('href', listPath);
    expect(screen.getByRole('link', { name: '打开座位工作台' })).toHaveAttribute('href', `${eventPath}/seats`);
    const calls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(calls.every((url) => url.startsWith('/d/class-a/'))).toBe(true);
    expect(calls).toContain(`/d/class-a/api/admin/exam-policy-templates?eventId=${EVENT.eventId}`);
  });

  it('loads an empty classroom collection once instead of polling the launcher', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/admin/exam-infrastructure/classrooms') return json({ classrooms: [] });
      return json({ events: [EVENT], schools: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPage({ eventId: null });

    await user.click(await screen.findByRole('button', { name: '教室终端' }));
    expect(await screen.findByText('还没有已导入教室')).toBeInTheDocument();
    await new Promise((resolve) => window.setTimeout(resolve, 50));

    expect(fetchMock.mock.calls.filter(([input]) => String(input) === '/api/admin/exam-infrastructure/classrooms')).toHaveLength(1);
  });

  it('does not present a load failure as an empty activity list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              name: 'ServiceUnavailableError',
              errorCode: 'database_unavailable',
              code: 503,
              status: 503,
              params: [],
              message: '考试活动暂时无法加载',
            },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    renderPage({ eventId: null });

    expect(await screen.findByRole('alert')).toHaveTextContent('考试活动暂时无法加载');
    expect(screen.queryByText('还没有考试活动')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /新建活动|创建第一个活动/ })).not.toBeInTheDocument();
  });

  it('exposes the existing endpoint, classroom and published-assignment target sources without inventing another canonical', async () => {
    vi.stubGlobal('fetch', detailFetch(null));
    setEventPanel('targets');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('tab', { name: '指定终端' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '整间教室' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '已发布考试座位分配' })).toBeInTheDocument();
    for (const unavailable of ['实体座位', '用户组']) {
      expect(screen.queryByRole('tab', { name: unavailable })).not.toBeInTheDocument();
      expect(screen.queryByLabelText(unavailable)).not.toBeInTheDocument();
    }
  });

  it('preserves an existing mixed target draft read-only and can preview it without destructive normalization', async () => {
    const mixedSources = [
      { kind: 'classroom', ids: ['66b800000000000000000701', '66b800000000000000000702'] },
      { kind: 'endpoint', ids: ['endpoint-001'] },
    ];
    const load = detailFetch(null);
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!init?.method && url.endsWith('/target-assignment')) {
          return json({
            config: null,
            assignment: {
              assignmentId: '66b800000000000000000612',
              revision: 4,
              draft: { version: 1, sources: mixedSources },
              revisions: [],
              latestPublishedRevision: null,
            },
          });
        }
        if (url.includes('/api/users')) return json([]);
        if (init?.method === 'POST' && url.endsWith('/target-assignment')) {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posts.push(body);
          return json({
            configRevision: 0,
            preview: {
              previewFingerprint: 'c'.repeat(64),
              sources: mixedSources,
              sourceFingerprint: 'e'.repeat(64),
              endpointIds: ['endpoint-001', 'endpoint-002'],
              targetCount: 2,
              addedEndpointIds: [],
              removedEndpointIds: [],
            },
          });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('targets');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByLabelText('目标来源')).toHaveTextContent('保留现有来源（只读）');
    expect(screen.getByText('现有来源保持不变')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存并预览' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '预览终端' }));
    expect(await screen.findByText('预览共 2 台终端')).toBeInTheDocument();
    expect(posts).toEqual([{ eventId: EVENT.eventId, action: 'preview', expectedRevision: 4 }]);
  });

  it('prefills the published assignment target from the seat workflow without mutating it', async () => {
    const assignmentId = '66b800000000000000000699';
    window.history.replaceState(
      null,
      '',
      `/admin/exam-infrastructure/events/${EVENT.eventId}?examSeatAssignmentId=${assignmentId}#target-assignment`,
    );
    vi.stubGlobal('fetch', detailFetch(null));
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByLabelText('目标来源')).toHaveTextContent('已发布考试座位分配');
    expect(screen.queryByLabelText('Assignment ID')).not.toBeInTheDocument();
    expect(screen.getByLabelText('已发布分配')).toHaveTextContent('已发布分配');
    expect(screen.getByRole('button', { name: '保存并预览' })).toBeEnabled();
  });

  it('disables saving a specified-endpoint draft that cannot be resolved to a classroom seat', async () => {
    const load = detailFetch(null, ['missing-endpoint']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/target-assignment')) {
          return json({
            config: null,
            assignment: {
              assignmentId: '66b800000000000000000612',
              revision: 1,
              draft: { version: 1, sources: [{ kind: 'endpoint', ids: ['missing-endpoint'] }] },
              revisions: [],
              latestPublishedRevision: null,
            },
            classrooms: [],
            boundEndpoints: [],
          });
        }
        return load(input);
      }),
    );
    setEventPanel('targets');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('alert')).toHaveTextContent('无法解析指定终端的教室或座位');
    expect(screen.queryByRole('button', { name: '保存并预览' })).not.toBeInTheDocument();
    expect(screen.queryByText('missing-endpoint')).not.toBeInTheDocument();
  });

  it('invalidates a target preview as soon as the endpoint draft changes', async () => {
    const classroomId = '66b800000000000000000701';
    const load = detailFetch(null, ['endpoint-001']);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/users')) return json([]);
      if (init?.method === 'POST') {
        return json({
          configRevision: 0,
          preview: {
            previewFingerprint: 'c'.repeat(64),
            sources: [{ kind: 'endpoint', ids: ['endpoint-001'] }],
            sourceFingerprint: 'e'.repeat(64),
            endpointIds: ['endpoint-001'],
            targetCount: 1,
            addedEndpointIds: ['endpoint-001'],
            removedEndpointIds: [],
          },
        });
      }
      if (url.endsWith('/target-assignment')) {
        return json({
          config: null,
          assignment: {
            assignmentId: '66b800000000000000000612',
            revision: 1,
            draft: { version: 1, sources: [{ kind: 'endpoint', ids: ['endpoint-001'] }] },
            revisions: [],
            latestPublishedRevision: null,
          },
          classrooms: [{ classroomId, schoolId: EVENT.schoolId, name: '北实 201 机房', layoutRevision: 1, seatCount: 2 }],
          boundEndpoints: [
            { endpointId: 'endpoint-001', label: '北实 201 机房 / A01' },
            { endpointId: 'endpoint-002', label: '北实 201 机房 / A02' },
          ],
        });
      }
      return load(input);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    setEventPanel('targets');
    renderPage({ eventId: EVENT.eventId });

    const endpointPicker = await screen.findByLabelText('指定终端');
    expect(await within(endpointPicker).findByText('北实 201 机房 / A01')).toBeInTheDocument();
    expect(within(endpointPicker).queryByText('endpoint-001')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '预览终端' }));
    expect(await screen.findByText('预览共 1 台终端')).toBeInTheDocument();
    await user.click(within(endpointPicker).getByRole('textbox'));
    await user.click(await screen.findByRole('button', { name: /^北实 201 机房 \/ A02$/ }));
    expect(screen.queryByText('预览共 1 台终端')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^确认使用 .* 台终端$/ })).not.toBeInTheDocument();
    expect(screen.getByText('有未保存修改')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重新预览' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([input, init]) => init?.method === 'POST' && !String(input).includes('/api/users'))).toHaveLength(1);
  });

  it('shows the terminal count and full list for direct confirmation without another dialog', async () => {
    const load = detailFetch(null, ['endpoint-001']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/users')) return json([]);
        if (init?.method === 'POST') {
          return json({
            configRevision: 2,
            preview: {
              previewFingerprint: 'c'.repeat(64),
              sources: [{ kind: 'endpoint', ids: ['endpoint-001'] }],
              sourceFingerprint: 'e'.repeat(64),
              endpointIds: ['endpoint-001'],
              targetCount: 1,
              addedEndpointIds: [],
              removedEndpointIds: [],
            },
          });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('targets');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '预览终端' }));
    expect(await screen.findByRole('button', { name: '确认使用 1 台终端' })).toBeEnabled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const list = screen.getByText('查看全部终端').closest('details');
    await user.click(screen.getByText('查看全部终端'));
    expect(list).toHaveTextContent('endpoint-001');
  });

  it('另一标签页切回旧快照后，预览重新核对活动选择，不把原选择误报为已使用', async () => {
    const ids = ['endpoint-001', 'endpoint-002'];
    const base = detailFetch(null, ids);
    const snapshot = (revision: number, endpointIds: string[]) => ({
      revision,
      sources: [{ kind: 'endpoint', ids: endpointIds }],
      sourceFingerprint: 'c'.repeat(64),
      targetFingerprint: String(revision).repeat(64),
      endpointIds,
      targetCount: endpointIds.length,
      publishedAt: '2026-08-11T02:00:00.000Z',
    });
    const old = snapshot(1, ids.slice(0, 1));
    const latest = snapshot(2, ids);
    const assignment = {
      assignmentId: '66b800000000000000000612',
      revision: 4,
      draft: { version: 1, sources: latest.sources },
      revisions: [old, latest],
      latestPublishedRevision: 2,
    };
    let selected = latest;
    let configRevision = 2;
    const posts: unknown[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/target-assignment')) return base(input);
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return json({ configRevision, preview: { ...latest, previewFingerprint: 'd'.repeat(64) } });
      }
      const config = {
        revision: configRevision,
        policy: null,
        target: { id: assignment.assignmentId, revision: selected.revision, fingerprint: selected.targetFingerprint },
      };
      return json({ assignment, config, boundEndpoints: ids.map((endpointId) => ({ endpointId, label: endpointId })) });
    });
    const user = userEvent.setup();
    setEventPanel('targets');
    renderPage({ eventId: EVENT.eventId });
    expect(await screen.findByText('本次考试已选择 2 台终端')).toBeInTheDocument();
    selected = old;
    configRevision += 1;
    await user.click(screen.getByRole('button', { name: '预览终端' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('考试网络配置已变更');
    expect(screen.queryByText('本次考试已使用这 2 台终端')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '使用已保存的 2 台终端' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '预览终端' }));
    expect(await screen.findByText('新增 1 · 移除 0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认使用 2 台终端' })).toBeEnabled();
    const preview = { eventId: EVENT.eventId, action: 'preview', expectedRevision: 4 };
    expect(posts).toEqual([preview, preview]);
  });

  it('treats changing finite ports to all ports as a policy expansion', async () => {
    const load = detailFetch(null, ['endpoint-001']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!init?.method && String(input).startsWith('/api/admin/exam-policy-templates')) {
          return json({ templates: [policyTemplateFixture()] });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('policy');
    renderPage({ eventId: EVENT.eventId });

    const publishButton = await screen.findByRole('button', { name: '用于本次考试' });
    await waitFor(() => expect(publishButton).toBeEnabled());
    await user.click(publishButton);
    expect(screen.getByRole('dialog', { name: '本次考试使用此策略？' })).toHaveTextContent('放宽终端可访问范围');
    expect(screen.getByText('端口：全部端口')).toBeInTheDocument();
  });

  it('fails closed when a policy template omits collaboratorUids', async () => {
    const load = detailFetch(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('/api/admin/exam-policy-templates')) {
          const { collaboratorUids: _ignored, ...template } = policyTemplateFixture();
          return json({ templates: [template] });
        }
        return load(input);
      }),
    );
    setEventPanel('policy');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('alert')).toHaveTextContent('策略模板响应格式不正确');
    expect(screen.queryByLabelText('协作者')).not.toBeInTheDocument();
  });

  it('posts selected collaborator UIDs when creating a policy template', async () => {
    const created = policyTemplateFixture({
      templateId: '66b800000000000000000699',
      name: '机房策略',
      revision: 1,
      collaboratorUids: [3],
      revisions: [],
      latestPublishedRevision: null,
    });
    const posts: Record<string, unknown>[] = [];
    const load = detailFetch(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.startsWith('/api/admin/exam-policy-templates') && !url.includes('/66b8')) {
          posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json({ template: created });
        }
        if (url.startsWith('/api/admin/exam-policy-templates')) {
          return json({ templates: posts.length ? [created] : [] });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('policy');
    renderPage({ eventId: EVENT.eventId });

    await user.type(await screen.findByLabelText(/^策略名称/), '机房策略');
    const collaborator = screen.getByLabelText('协作者');
    await user.click(within(collaborator).getByRole('textbox'));
    await user.keyboard('3');
    await user.click(await screen.findByRole('button', { name: /协助教师/ }));
    expect(within(collaborator).getByText('协助教师')).toBeInTheDocument();
    expect(within(collaborator).queryByText('UID 3')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({
      eventId: EVENT.eventId,
      name: '机房策略',
      collaboratorUids: [3],
    });
    expect(posts[0].action).toBeUndefined();
  });

  it('persists collaborator UIDs on saveDraft and hydrates existing names', async () => {
    const template = policyTemplateFixture({ collaboratorUids: [3] });
    const saved = { ...template, revision: 3, collaboratorUids: [3, 4] };
    const load = detailFetch(null);
    let submitted: Record<string, unknown> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/users')) {
          return json([
            { _id: 3, uname: 'helper', displayName: '协助教师' },
            { _id: 4, uname: 'second', displayName: '第二教师' },
          ]);
        }
        if (init?.method === 'POST' && url.includes(`/exam-policy-templates/${template.templateId}`)) {
          submitted = JSON.parse(String(init.body)) as Record<string, unknown>;
          return json({ template: saved });
        }
        if (url.startsWith('/api/admin/exam-policy-templates')) {
          return json({ templates: [submitted ? saved : template] });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('policy');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText('协助教师')).toBeInTheDocument();
    expect(screen.queryByText('UID 3')).not.toBeInTheDocument();
    const collaborator = screen.getByLabelText('协作者');
    await user.click(within(collaborator).getByRole('textbox'));
    await user.keyboard('4');
    await user.click(await screen.findByRole('button', { name: /第二教师/ }));
    await user.click(screen.getByRole('button', { name: '保存草稿' }));
    await waitFor(() => expect(submitted).not.toBeNull());
    expect(submitted).toMatchObject({
      action: 'saveDraft',
      expectedRevision: 2,
      collaboratorUids: [3, 4],
    });
  });

  it('drops an archived policy template from the active picker', async () => {
    const active = policyTemplateFixture({ name: '现行策略' });
    const archived = policyTemplateFixture({
      templateId: '66b800000000000000000698',
      name: '旧版策略',
      status: 'archived',
      collaboratorUids: [3],
    });
    const load = detailFetch(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('/api/admin/exam-policy-templates')) {
          return json({ templates: [active, archived] });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('policy');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByLabelText('策略模板'));
    expect(screen.getByRole('option', { name: '现行策略' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '新建策略' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '旧版策略' })).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await user.click(await screen.findByRole('button', { name: '模板操作' }));
    expect(screen.getByRole('menuitem', { name: '归档模板…' })).toBeInTheDocument();
  });

  it('archives the selected active template without deleting published revisions', async () => {
    const active = policyTemplateFixture();
    const archived = { ...active, status: 'archived', revision: 3 };
    const other = policyTemplateFixture({
      templateId: '66b800000000000000000697',
      name: '备用策略',
      collaboratorUids: [],
      revisions: [],
      latestPublishedRevision: null,
      revision: 1,
    });
    const posts: Record<string, unknown>[] = [];
    const load = detailFetch(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.includes(`/exam-policy-templates/${active.templateId}`)) {
          posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json({ template: archived });
        }
        if (url.startsWith('/api/admin/exam-policy-templates')) {
          return json({ templates: posts.length ? [archived, other] : [active, other] });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('policy');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '模板操作' }));
    await user.click(screen.getByRole('menuitem', { name: '归档模板…' }));
    const dialog = screen.getByRole('dialog', { name: '归档此策略模板？' });
    expect(dialog).toHaveTextContent('已发布的不可变版本会保留');
    expect(dialog).toHaveTextContent('不会删除历史修订');
    await user.click(screen.getByRole('button', { name: '确认归档' }));
    await waitFor(() => expect(posts).toEqual([
      {
        eventId: EVENT.eventId,
        templateId: active.templateId,
        action: 'archive',
        expectedRevision: 2,
      },
    ]));
    expect(screen.queryByRole('button', { name: /考试策略/ })).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('策略模板'));
    expect(screen.queryByRole('option', { name: '考试策略' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: '备用策略' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '新建策略' })).toBeInTheDocument();
  });

  it('moves keyboard focus into the basic-information editor', async () => {
    vi.stubGlobal('fetch', detailFetch(null));
    const user = userEvent.setup();
    setEventPanel('basics');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText(/^活动名称/)).toHaveFocus();
    expect(await screen.findByText('协助教师')).toBeInTheDocument();
    expect(screen.queryByText('UID 3')).not.toBeInTheDocument();
  });

  it('loads the linked contest title instead of using the contest id as the chip label', async () => {
    const contestId = '66b800000000000000000777';
    const kryptonEvent = { ...EVENT, type: 'krypton' as const, contestId };
    vi.stubGlobal('fetch', detailFetch(null, [], kryptonEvent));
    const user = userEvent.setup();
    setEventPanel('basics');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(await screen.findByText('关联比赛')).toBeInTheDocument();
    expect(screen.queryByText(contestId)).not.toBeInTheDocument();
  });

  it('shows an explicit unavailable contest title when the linked contest cannot be loaded', async () => {
    const contestId = '66b800000000000000000778';
    const kryptonEvent = { ...EVENT, type: 'krypton' as const, contestId };
    const load = detailFetch(null, [], kryptonEvent);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === `/contest/${contestId}`) {
          return new Response('<html>not json</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('basics');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(await screen.findByText('比赛标题不可用')).toBeInTheDocument();
    expect(screen.queryByText(contestId)).not.toBeInTheDocument();
  });

  it('updates only title and collaborators after the exam has started', async () => {
    const activeEvent = { ...EVENT, status: 'active' as const };
    const load = detailFetch(null, ['endpoint-001'], activeEvent);
    let submitted: Record<string, unknown> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(input) === `/api/admin/exam-events/${EVENT.eventId}`) {
          submitted = JSON.parse(String(init.body)) as Record<string, unknown>;
          return json({ event: activeEvent });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('basics');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText(/^学校/)).toBeDisabled();
    expect(screen.getByLabelText(/^考试类型/)).toBeDisabled();
    const title = screen.getByLabelText(/^活动名称/);
    await user.clear(title);
    await user.type(title, '校赛网络保障（更新）');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(submitted).not.toBeNull());
    expect(Object.keys(submitted || {}).sort()).toEqual(['action', 'collaboratorUids', 'expectedRevision', 'title']);
  });

  it('renders archived policy and target configuration as read-only', async () => {
    const archivedEvent = { ...EVENT, lifecycle: 'archived' as const, status: 'archived' as const };
    vi.stubGlobal('fetch', detailFetch(null, ['endpoint-001'], archivedEvent));
    const user = userEvent.setup();
    setEventPanel('basics');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText('只读归档')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '网络策略' }));
    expect(screen.getByLabelText(/^策略名称/)).toBeDisabled();
    expect(screen.getByText('活动已归档，策略版本仅供查看。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '目标终端' }));
    expect(within(screen.getByLabelText('指定终端')).getByRole('textbox')).toBeDisabled();
    expect(screen.queryByRole('button', { name: '保存并预览' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览终端' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重新预览' })).not.toBeInTheDocument();
    expect(screen.getByText('活动已归档，目标快照仅供查看。')).toBeInTheDocument();
  });

  it('loads the detail in workflow order and keeps transport facts distinct from applied state', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `/api/admin/exam-events/${EVENT.eventId}`) {
        return json({ event: EVENT, schools: [{ schoolId: EVENT.schoolId, name: '计算机学院' }], preparation: PREPARATION_SUMMARY });
      }
      if (url.startsWith('/api/admin/exam-policy-templates')) return json({ templates: [] });
      if (url.endsWith('/target-assignment')) return json({ assignment: null, config: null });
      if (url.endsWith('/network-execution')) return json({ execution: null, updatePreview: null });
      if (url.includes('/api/users')) return json([]);
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    setEventPanel('basics');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('heading', { name: '校赛网络保障' })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '考试活动步骤' });
    expect(within(nav).getByRole('button', { name: '基本信息' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '网络策略' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: '目标终端' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: '预检与执行' })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(nav).getByRole('button', { name: '预检与执行' }));
    expect(screen.getByText(/启动前检查终端是否就绪/)).toBeInTheDocument();
    expect(screen.getByText('网络配置尚未完成')).toBeInTheDocument();
  });

  it('shows the canonical preparation revisions on the event detail', async () => {
    const preparation = {
      assignment: {
        id: '66b800000000000000000620',
        revision: 5,
        fingerprint: 'c'.repeat(64),
        roster: { id: '66b800000000000000000621', revision: 4, fingerprint: 'd'.repeat(64) },
      },
      publicationRevision: 3,
      batch: {
        id: '66b800000000000000000622',
        revision: 2,
        projectionRevision: 7,
        state: 'dispatched',
        ticketCount: 98,
        workflow: { executionRevision: 9, policyRevision: 6, targetRevision: 8 },
      },
    };
    vi.stubGlobal('fetch', detailFetch(null, [], EVENT, preparation));
    renderPage({ eventId: EVENT.eventId });

    const panel = (await screen.findByRole('heading', { name: '考试准备' })).closest('[data-slot="panel"]');
    expect(panel).not.toBeNull();
    const preparationPanel = panel as HTMLElement;
    expect(within(preparationPanel).getByRole('link', { name: '打开座位工作台' })).toBeInTheDocument();
    expect(screen.getByText('待开始')).toBeInTheDocument();
    const revisions = within(preparationPanel).getByText('修订号').closest('details');
    expect(revisions).not.toBeNull();
    fireEvent.click(within(revisions as HTMLElement).getByText('修订号'));
    const revisionValue = (label: string) => {
      const term = within(revisions as HTMLElement).getByText(label);
      return term.nextElementSibling;
    };
    expect(revisionValue('名单')).toHaveTextContent('r4');
    expect(revisionValue('策略')).toHaveTextContent('r2');
    expect(revisionValue('批次策略')).toHaveTextContent('r6');
  });

  it('keeps the event and basics panel usable when seat publication has drifted', async () => {
    const preparation = {
      assignment: null,
      publicationRevision: 3,
      batch: {
        id: '66b800000000000000000622',
        revision: 2,
        projectionRevision: 7,
        state: 'dispatched',
        ticketCount: 98,
        workflow: { executionRevision: 9, policyRevision: 6, targetRevision: 8 },
      },
      warning: 'assignment_publication_reference_drift',
    };
    vi.stubGlobal('fetch', detailFetch(null, [], EVENT, preparation));
    const user = userEvent.setup();
    setEventPanel('basics');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('heading', { name: '校赛网络保障' })).toBeInTheDocument();
    expect(screen.getByText('已发布座位分配的引用已变化，座位发布摘要暂不可用，但活动基本信息仍可编辑。')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '基本信息' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '归档活动…' })).toBeEnabled();
    expect(screen.queryByText('考试活动不存在或无权访问')).not.toBeInTheDocument();
    expect(screen.queryByText('assignment_publication_reference_drift')).not.toBeInTheDocument();
  });

  it('renders the full 500-endpoint canonical projection without collapsing rows', async () => {
    const items = Array.from({ length: 500 }, (_, index) => projectionItem(index));
    vi.stubGlobal(
      'fetch',
      detailFetch(
        executionFixture(items),
        items.map((item) => item.endpointId),
      ),
    );
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText('endpoint-499')).toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(501);
    expect(within(screen.getByRole('table')).getAllByText('已应用')).toHaveLength(500);
  });

  it('fails closed instead of coercing malformed endpoint state to offline', async () => {
    const malformed = projectionItem(1, { online: 'false' });
    vi.stubGlobal('fetch', detailFetch(executionFixture([malformed]), [malformed.endpointId]));
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('alert')).toHaveTextContent('终端执行状态响应格式不正确');
    expect(screen.queryByText('离线')).not.toBeInTheDocument();
  });

  it('fails closed when a displayed network-state fact has the wrong type', async () => {
    const malformed = projectionItem(1, { networkPolicyState: { state: 'applied', policyRevision: '2', reason: 17 } });
    vi.stubGlobal('fetch', detailFetch(executionFixture([malformed]), [malformed.endpointId]));
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('alert')).toHaveTextContent('终端网络状态响应格式不正确');
    expect(screen.queryByText(/实际 2/)).not.toBeInTheDocument();
  });

  it('keeps the workspace usable and reports a preflight outage', async () => {
    const endpointIds = ['endpoint-001'];
    const load = detailFetch(null, endpointIds);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(input).endsWith('/network-execution')) {
        return new Response(
          JSON.stringify({
            error: {
              name: 'ServiceUnavailableError',
              errorCode: 'vigil_unavailable',
              code: 503,
              status: 503,
              params: [],
              message: 'Vigil Server 暂时不可用',
            },
          }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      return load(input);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '终端预检' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Vigil Server 暂时不可用/);
    expect(screen.getByRole('heading', { name: '校赛网络保障' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '终端预检' })).toBeEnabled();
  });

  it('invalidates a preflight result when canonical config changes again before reload', async () => {
    const endpointIds = ['endpoint-001'];
    const load = detailFetch(null, endpointIds);
    let afterPreflight = false;
    let resolveConfigReload!: (response: Response) => void;
    const configReload = new Promise<Response>((resolve) => {
      resolveConfigReload = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/network-execution')) {
        afterPreflight = true;
        return json({
          preflightConfig: {
            revision: 3,
            policy: { id: '66b800000000000000000611', revision: 2, fingerprint: 'a'.repeat(64) },
            target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
          },
          preflight: [{ endpointId: 'endpoint-001', ready: true, reason: 'ready', online: true, compatible: true, serviceVersion: '0.3.0' }],
        });
      }
      if (!init?.method && url.endsWith('/target-assignment') && afterPreflight) {
        return configReload;
      }
      return load(input);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '终端预检' }));
    expect(screen.queryByText('1/1 就绪')).not.toBeInTheDocument();
    const reload = detailFetch(null, endpointIds, EVENT, PREPARATION_SUMMARY, {
      revision: 4,
      policy: { id: '66b800000000000000000611', revision: 3, fingerprint: 'c'.repeat(64) },
      target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
    });
    resolveConfigReload(await reload(`/api/admin/exam-events/${EVENT.eventId}/target-assignment`));
    const revisions = (await screen.findByText('修订号')).closest('details');
    expect(revisions).not.toBeNull();
    fireEvent.click(within(revisions as HTMLElement).getByText('修订号'));
    await waitFor(() => expect(within(revisions as HTMLElement).getByText('配置版本').nextElementSibling).toHaveTextContent('4'));
    expect(screen.queryByText('1/1 就绪')).not.toBeInTheDocument();
  });

  it('does not reuse a preflight result when only a canonical fingerprint differs', async () => {
    const load = detailFetch(null, ['endpoint-001']);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/network-execution')) {
        return json({
          preflightConfig: {
            revision: 2,
            policy: { id: '66b800000000000000000611', revision: 2, fingerprint: 'c'.repeat(64) },
            target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
          },
          preflight: [{ endpointId: 'endpoint-001', ready: true, reason: 'ready', online: true, compatible: true, serviceVersion: '0.3.0' }],
        });
      }
      return load(input);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    const button = await screen.findByRole('button', { name: '终端预检' });
    await user.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByText('1/1 就绪')).not.toBeInTheDocument();
  });

  it('shows a preflight result whose service identity matches canonical config', async () => {
    const load = detailFetch(null, ['endpoint-001']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/network-execution')) {
          return json({
            preflightConfig: {
              revision: 2,
              policy: { id: '66b800000000000000000611', revision: 2, fingerprint: 'a'.repeat(64) },
              target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
            },
            preflight: [{ endpointId: 'endpoint-001', ready: true, reason: 'ready', online: true, compatible: true, serviceVersion: '0.3.0' }],
          });
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('button', { name: '启动' })).toBeEnabled();
    await user.click(await screen.findByRole('button', { name: '终端预检' }));
    expect(await screen.findByText('1/1 就绪')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '启动' })).toBeEnabled();
  });

  it('does not offer a new preflight or apply after the exam has ended', async () => {
    vi.stubGlobal('fetch', detailFetch(null, ['endpoint-001'], { ...EVENT, status: 'ended' }));
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('button', { name: '终端预检' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '启动' })).toBeDisabled();
  });

  it('previews and explicitly confirms a policy hot update against the current config', async () => {
    const execution = executionFixture([projectionItem(1)]);
    const base = hotUpdateFetch(execution, ['endpoint-001']);
    let submitted: Record<string, unknown> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/network-execution')) {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          if (body.action === 'preflight') {
            return json({
              preflightConfig: {
                revision: 3,
                policy: { id: '66b800000000000000000611', revision: 3, fingerprint: 'c'.repeat(64) },
                target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
              },
              preflight: [{ endpointId: 'endpoint-001', ready: true, reason: 'ready', online: true, compatible: true, serviceVersion: '0.3.0' }],
            });
          }
          submitted = body;
          return json({ execution });
        }
        return base(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    const hotUpdate = await screen.findByRole('button', { name: '热更新策略' });
    expect(hotUpdate).toBeEnabled();
    expect(screen.getByText('考试设置已更改，等待应用')).toBeInTheDocument();
    expect(screen.getByText('放宽')).toBeInTheDocument();
    await user.click(hotUpdate);
    const dialog = screen.getByRole('dialog', { name: '热更新网络策略？' });
    expect(dialog).toHaveTextContent('2 → 3');
    expect(dialog).toHaveTextContent('mirror.example.edu');
    expect(dialog).toHaveTextContent('443 → 全部端口');
    await user.click(screen.getByRole('button', { name: '确认热更新' }));
    await waitFor(() => expect(submitted).toEqual({ action: 'start', expectedRevision: 3, expectedConfigRevision: 3 }));
  });

  it('requires a confirmed stop before applying a changed target snapshot', async () => {
    const execution = executionFixture([projectionItem(1)]);
    const base = detailFetch(execution, ['endpoint-001']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/target-assignment')) {
          return json({
            assignment: {
              assignmentId: '66b800000000000000000612',
              revision: 2,
              draft: { version: 2, sources: [{ kind: 'endpoint', ids: ['endpoint-002', 'endpoint-003', 'endpoint-004'] }] },
              revisions: [
                {
                  revision: 2,
                  sources: [{ kind: 'endpoint', ids: ['endpoint-002', 'endpoint-003', 'endpoint-004'] }],
                  sourceFingerprint: 'e'.repeat(64),
                  targetFingerprint: 'd'.repeat(64),
                  endpointIds: ['endpoint-002', 'endpoint-003', 'endpoint-004'],
                  targetCount: 3,
                  publishedAt: '2026-08-11T02:30:00.000Z',
                },
              ],
              latestPublishedRevision: 2,
            },
            config: {
              revision: 3,
              policy: execution.policyRef,
              target: { id: '66b800000000000000000612', revision: 2, fingerprint: 'd'.repeat(64) },
            },
          });
        }
        if (url.endsWith('/network-execution')) {
          return json({
            execution,
            updatePreview: updatePreviewFixture({
              configRevision: 3,
              toPolicyRef: execution.policyRef,
              toTargetRef: { id: '66b800000000000000000612', revision: 2, fingerprint: 'd'.repeat(64) },
              policyDiff: {
                effect: 'unchanged',
                addedHosts: [],
                removedHosts: [],
                addedIps: [],
                removedIps: [],
                beforePorts: [443],
                afterPorts: [443],
              },
              targetDiff: {
                beforeCount: 1,
                afterCount: 3,
                addedEndpointIds: ['endpoint-002', 'endpoint-003', 'endpoint-004'],
                removedEndpointIds: ['endpoint-001'],
              },
              requiresStop: true,
            }),
          });
        }
        return base(input);
      }),
    );
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText(/必须先停止当前目标并等待全部终端确认释放/)).toBeInTheDocument();
    expect(screen.getAllByText(/endpoint-002/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: '热更新策略' })).not.toBeInTheDocument();
    expect(
      screen.getByText((_content, element) => element?.tagName === 'P' && element.textContent?.includes('目标 1 → 3 台') === true),
    ).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '停止' }));
    const dialog = screen.getByRole('dialog', { name: '停止网络策略？' });
    expect(within(dialog).getByText('目标终端数').parentElement).toHaveTextContent('1');
  });

  it('does not offer a full-target failure retry while the active configuration has drifted', async () => {
    const execution = executionFixture([
      projectionItem(1, {
        appliedPolicyRevision: null,
        status: 'offline',
        failureReason: 'endpoint_offline',
        online: false,
        networkPolicyState: null,
      }),
    ]);
    vi.stubGlobal('fetch', hotUpdateFetch(execution, ['endpoint-001']));
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('button', { name: '热更新策略' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '整批重试失败项' })).not.toBeInTheDocument();
  });

  it('keeps an unresolved hot update on the original request identity', async () => {
    const active = executionFixture([projectionItem(1)]);
    const execution = {
      ...active,
      operation: { ...active.operation, status: 'unknown' as const, failureReason: 'vigil_delivery_unknown' },
    };
    vi.stubGlobal('fetch', hotUpdateFetch(execution, ['endpoint-001']));
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('button', { name: '重试当前请求' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '热更新策略' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '热更新策略' })).toHaveAttribute('title', '请先重试当前请求或刷新到完整执行事实');
  });

  it('does not turn a transport-unknown endpoint fact into a new full-target retry', async () => {
    const execution = executionFixture([
      projectionItem(1, {
        appliedPolicyRevision: null,
        status: 'offline',
        failureReason: 'endpoint_offline',
        online: false,
        networkPolicyState: null,
      }),
      projectionItem(2, {
        appliedPolicyRevision: null,
        status: 'failed',
        failureReason: 'transport_send_failed_delivery_unknown',
      }),
    ]);
    vi.stubGlobal('fetch', hotUpdateFetch(execution, ['endpoint-001', 'endpoint-002']));
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByRole('button', { name: '重试当前请求' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '整批重试失败项' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '热更新策略' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
    expect(screen.getByText(/offline 不是已释放/)).toBeInTheDocument();
  });

  it('shows old, expected and actual policy revisions for every endpoint fact', async () => {
    vi.stubGlobal('fetch', detailFetch(executionFixture([projectionItem(1)]), ['endpoint-001']));
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText(/旧 1 \/ 期望 2 \/ 实际 2/)).toBeInTheDocument();
  });

  it('creates a new full-target retry intent for explicit endpoint failures', async () => {
    const execution = executionFixture([
      projectionItem(1),
      projectionItem(2, {
        previousPolicyRevision: null,
        appliedPolicyRevision: null,
        status: 'offline',
        failureReason: 'endpoint_offline',
        online: false,
        networkPolicyState: null,
      }),
    ]);
    const base = detailFetch(execution, ['endpoint-001', 'endpoint-002']);
    let submitted: Record<string, unknown> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(input).endsWith('/network-execution')) {
          submitted = JSON.parse(String(init.body)) as Record<string, unknown>;
          return json({ execution });
        }
        return base(input);
      }),
    );
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText('终端离线')).toBeInTheDocument();
    expect(screen.queryByText('endpoint_offline')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '整批重试失败项' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
    expect(screen.getByText(/offline 不是已释放/)).toBeInTheDocument();
    expect(submitted).toBeNull();
  });

  it('reloads the saved stop request after a delivery error and retries that same revision', async () => {
    const active = executionFixture([projectionItem(1)]);
    const before = detailFetch(active, ['endpoint-001']);
    const after = detailFetch({
      ...active,
      desiredState: 'stopped',
      revision: 4,
      operation: { kind: 'stop', status: 'unknown', failureReason: 'vigil_delivery_unknown' },
      projection: null,
    }, ['endpoint-001']);
    const posts: unknown[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(input).endsWith('/network-execution')) {
        posts.push(JSON.parse(String(init.body)));
        if (posts.length === 1) {
          return new Response(JSON.stringify({
            error: {
              name: 'ServiceUnavailableError', errorCode: 'vigil_delivery_unknown', status: 503, code: 503,
              params: [], message: '停止命令投递超时',
            },
          }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        }
        return json({});
      }
      return posts.length ? after(input) : before(input);
    });
    const user = userEvent.setup();
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '停止' }));
    const dialog = screen.getByRole('dialog', { name: '停止网络策略？' });
    await user.click(within(dialog).getByRole('button', { name: '确认停止' }));
    expect(await within(dialog).findByText('停止命令投递超时')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.getAllByText('停止待确认')).toHaveLength(2);
    expect(screen.queryByText('已停止')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试当前请求' }));
    expect(posts).toEqual([{ action: 'stop', expectedRevision: 3 }, { action: 'retry', expectedRevision: 4 }]);
  });

  it('keeps the incomplete-release warning when a stopped batch still has an offline endpoint', async () => {
    const execution = {
      ...executionFixture([
        projectionItem(1, {
          command: 'stop_network_policy',
          appliedPolicyRevision: null,
          status: 'offline',
          failureReason: 'endpoint_offline',
          online: false,
          networkPolicyState: null,
        }),
      ]),
      desiredState: 'stopped' as const,
      operation: { kind: 'stop' as const, status: 'received' as const, failureReason: null },
    };
    vi.stubGlobal('fetch', detailFetch(execution, ['endpoint-001']));
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText(/尚未确认全部终端已释放/)).toBeInTheDocument();
    expect(screen.getAllByText('未完全释放')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
  });

  it('labels empty-owner and restored-disk stop failures in Chinese', async () => {
    vi.stubGlobal(
      'fetch',
      detailFetch(
        executionFixture([
          projectionItem(1, {
            command: 'stop_network_policy',
            status: 'failed',
            failureReason: 'network_activity_not_active',
            appliedPolicyRevision: null,
            networkPolicyState: { state: 'inactive', reason: 'initialized', permitRuleCount: 0 },
          }),
          projectionItem(2, {
            command: 'stop_network_policy',
            status: 'failed',
            failureReason: 'network_stop_reaffirmation_mismatch',
            appliedPolicyRevision: null,
            networkPolicyState: {
              state: 'inactive',
              reason: 'authorized_stop_empty_owner_pending',
              permitRuleCount: 0,
            },
          }),
        ]),
        ['endpoint-001', 'endpoint-002'],
      ),
    );
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    expect(await screen.findByText('本机没有这场网络锁，整盘还原后需再点一次停止')).toBeInTheDocument();
    expect(screen.getByText('本机残留的停止证明和当前策略不一致，常见于整盘还原')).toBeInTheDocument();
    expect(screen.queryByText('network_activity_not_active')).not.toBeInTheDocument();
    expect(screen.queryByText('network_stop_reaffirmation_mismatch')).not.toBeInTheDocument();
  });

  it('keeps a failed start confirmation open and shows the server error in place', async () => {
    const load = detailFetch(null, ['endpoint-001']);
    let submittedBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/users')) return json([]);
        if (init?.method === 'POST') {
          submittedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          if (submittedBody.action === 'preflight') {
            return json({
              preflightConfig: {
                revision: 2,
                policy: { id: '66b800000000000000000611', revision: 2, fingerprint: 'a'.repeat(64) },
                target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
              },
              preflight: [{ endpointId: 'endpoint-001', ready: true, reason: 'ready', online: true, compatible: true, serviceVersion: '0.3.0' }],
            });
          }
          return new Response(
            JSON.stringify({
              error: {
                name: 'ServiceUnavailableError',
                errorCode: 'vigil_unavailable',
                code: 503,
                status: 503,
                params: [],
                message: 'Vigil Server 暂时不可用',
              },
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return load(input);
      }),
    );
    const user = userEvent.setup();
    setEventPanel('run');
    renderPage({ eventId: EVENT.eventId });

    await user.click(await screen.findByRole('button', { name: '启动' }));
    expect(screen.getByRole('heading', { name: '启动网络策略？' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '确认启动' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Vigil Server 暂时不可用');
    expect(screen.getByRole('heading', { name: '启动网络策略？' })).toBeInTheDocument();
    expect(submittedBody).toEqual({ action: 'start', expectedRevision: 0, expectedConfigRevision: 2 });
  });
});
