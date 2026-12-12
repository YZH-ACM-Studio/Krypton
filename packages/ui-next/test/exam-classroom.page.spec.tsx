import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { clearAdminNavRegistry, registerAdminNavSection } from '../src/lib/admin-nav-registry.ts';
import { PRIV } from '../src/lib/perms.ts';
import { toast } from '../src/components/ui/toast.tsx';
import { ExamClassroomPage } from '../src/pages/exam-classroom.tsx';

const CLASSROOM_ID = '66b800000000000000000701';
const SCHOOL_ID = '66b800000000000000000702';

function bootstrap(allowed = true, priv = 0): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-08-11T00:00:00.000Z',
    user: { id: 2, name: 'teacher', signedIn: true, priv, canManageExamInfrastructure: allowed } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'admin_exam_classroom.html', data: { classroomId: CLASSROOM_ID } },
  };
}

function renderPage(allowed = true, priv = 0) {
  return render(
    <BootstrapProvider bootstrap={bootstrap(allowed, priv)}>
      <ExamClassroomPage />
    </BootstrapProvider>,
  );
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function seat(sourceSeatId: string, label: string, x: number, y: number) {
  return { sourceSeatId, label, x, y, rotation: 0, status: 'active' };
}

function binding(sourceSeatId: string, endpointId: string, revision = 1) {
  return {
    bindingId: `66b800000000000000000${sourceSeatId.at(-1)}`,
    sourceSeatId,
    status: 'active',
    endpointId,
    revision,
    history: [
      {
        revision,
        action: 'bind',
        actorUid: 2,
        at: '2026-08-11T01:00:00.000Z',
        endpointId,
        previousEndpointId: null,
      },
    ],
    updatedAt: '2026-08-11T01:00:00.000Z',
  };
}

function stateFixture(overrides: Record<string, unknown> = {}) {
  return {
    classroom: {
      classroomId: CLASSROOM_ID,
      schoolId: SCHOOL_ID,
      name: '北实 201 机房',
      layoutRevision: 3,
      layout: {
        schemaVersion: 1,
        sourceFormat: 'legacy-grid-v1',
        coordinateSystem: 'grid',
        rows: 1,
        cols: 3,
        fingerprint: 'a'.repeat(64),
        seats: [seat('seat-1', 'A-01', 0, 0), seat('seat-2', 'A-02', 1, 0), seat('seat-3', '很长的座位显示名称 A-03', 2, 0)],
        decorations: [],
      },
    },
    bindings: [binding('seat-1', 'ep_online_00000001'), binding('seat-2', 'ep_offline_0000002')],
    pairingWindow: null,
    references: [
      {
        kind: 'network-config',
        endpointId: 'ep_online_00000001',
        eventId: '66b800000000000000000710',
        eventTitle: '校赛网络保障',
        eventState: 'future',
        startAt: '2026-08-20T01:00:00.000Z',
        endAt: '2026-08-20T04:00:00.000Z',
        targetRevision: 2,
      },
    ],
    endpointPreflight: {
      state: 'available',
      items: [
        {
          endpointId: 'ep_online_00000001',
          ready: true,
          reason: 'ready',
          credentialStatus: 'active',
          online: true,
          compatible: true,
          serviceVersion: '0.4.0',
          protocolVersion: 2,
        },
        {
          endpointId: 'ep_offline_0000002',
          ready: false,
          reason: 'endpoint_offline',
          credentialStatus: 'active',
          online: false,
          compatible: true,
          serviceVersion: '0.4.1',
          protocolVersion: 2,
        },
      ],
    },
    seatOperationalProfile: {
      schemaVersion: 1,
      domainId: 'system',
      schoolId: SCHOOL_ID,
      classroomId: CLASSROOM_ID,
      layoutRevision: 3,
      layoutFingerprint: 'a'.repeat(64),
      revision: 0,
      previousRevision: null,
      entries: [
        { sourceSeatId: 'seat-1', enabled: true, facing: 'unset', disabledReason: null, note: null },
        { sourceSeatId: 'seat-2', enabled: true, facing: 'unset', disabledReason: null, note: null },
        { sourceSeatId: 'seat-3', enabled: true, facing: 'unset', disabledReason: null, note: null },
      ],
      fingerprint: 'f'.repeat(64),
      persisted: false,
      createdAt: null,
      createdBy: null,
    },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearAdminNavRegistry();
  window.history.replaceState({}, '', '/');
});

describe('exam classroom endpoint binding workspace', () => {
  it('fails closed before requesting state without the infrastructure capability', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderPage(false);

    expect(screen.getByText('你没有管理考试基础设施的权限。')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders the classroom workspace without the admin sidebar', async () => {
    registerAdminNavSection({
      key: 'test-admin',
      label: '管理测试',
      order: 1,
      items: [{ key: 'test-admin-item', label: '不应显示的管理侧栏', href: '/admin/test' }],
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(stateFixture())));

    renderPage();

    expect(await screen.findByRole('heading', { name: '北实 201 机房' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '不应显示的管理侧栏' })).not.toBeInTheDocument();
  });

  it('renders canonical coordinates, live states, references, and restores the selected deep link', async () => {
    window.history.replaceState({}, '', `/admin/exam-infrastructure/classrooms/${CLASSROOM_ID}?seat=seat-2`);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(stateFixture())));
    renderPage();

    const offlineSeat = await screen.findByRole('button', { name: /A-02，已绑定 · 离线/ });
    expect(offlineSeat).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /A-01，已绑定 · 在线.*被 1 个活动引用/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /很长的座位显示名称 A-03，未绑定/ })).toBeInTheDocument();
    expect(screen.getByText(/布局 r3/)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^在线/ })).toHaveTextContent('1');
    expect(screen.getByRole('tab', { name: /^离线/ })).toHaveTextContent('1');
    expect(screen.getByText(/运行配置 r0 · 默认/)).toBeInTheDocument();
    expect(screen.getByText('朝向：未设置')).toBeInTheDocument();
  });

  it('教室详情在当前域读取绑定并保留活动和列表链接的域前缀', async () => {
    const base = '/d/class-a/admin/exam-infrastructure';
    window.history.replaceState({}, '', `${base}/classrooms/${CLASSROOM_ID}?seat=seat-1`);
    const fetchMock = vi.fn().mockResolvedValue(json(stateFixture()));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();
    expect(await screen.findByRole('link', { name: /校赛网络保障/ })).toHaveAttribute('href', `${base}/events/66b800000000000000000710`);
    expect(screen.getByRole('link', { name: '返回考试基础设施' })).toHaveAttribute('href', base);
    expect(fetchMock.mock.calls[0][0]).toBe(`/d/class-a/api/admin/exam-infrastructure/classrooms/${CLASSROOM_ID}/seat-bindings`);
  });

  it('shows mixed business-facing marks on the map without inheriting visual seat rotation', async () => {
    const mixed = stateFixture();
    mixed.classroom.layout.seats[0].rotation = 90;
    mixed.seatOperationalProfile.entries = [
      { sourceSeatId: 'seat-1', enabled: true, facing: 'left', disabledReason: null, note: null },
      { sourceSeatId: 'seat-2', enabled: true, facing: 'right', disabledReason: null, note: null },
      { sourceSeatId: 'seat-3', enabled: true, facing: 'unset', disabledReason: null, note: null },
    ];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(mixed)));
    renderPage();

    const left = await screen.findByTitle('业务朝向：左');
    expect(left).toHaveTextContent('←');
    expect(left).toHaveStyle({ transform: 'rotate(-90deg)' });
    expect(screen.getByTitle('业务朝向：右')).toHaveTextContent('→');
    expect(screen.getByTitle('业务朝向：未设置')).toHaveTextContent('未');
  });

  it('batch-selects seats and writes one complete current-layout facing revision', async () => {
    const user = userEvent.setup();
    const updatedProfile = {
      ...stateFixture().seatOperationalProfile,
      revision: 1,
      persisted: true,
      createdAt: '2026-08-15T10:00:00.000Z',
      createdBy: 2,
      fingerprint: 'e'.repeat(64),
      entries: [
        { sourceSeatId: 'seat-1', enabled: true, facing: 'left', disabledReason: null, note: null },
        { sourceSeatId: 'seat-2', enabled: true, facing: 'left', disabledReason: null, note: null },
        { sourceSeatId: 'seat-3', enabled: true, facing: 'left', disabledReason: null, note: null },
      ],
    };
    let saved = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/users')) return json([]);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(body).toEqual({
          expectedRevision: 0,
          layoutRevision: 3,
          layoutFingerprint: 'a'.repeat(64),
          entries: updatedProfile.entries,
        });
        saved = true;
        return json({ profile: updatedProfile });
      }
      return json(stateFixture(saved ? { seatOperationalProfile: updatedProfile } : {}));
    });
    vi.stubGlobal('fetch', fetchMock);
    const success = vi.spyOn(toast, 'success');
    renderPage();

    await user.click(await screen.findByRole('tab', { name: '运行配置' }));
    await user.click(screen.getByRole('button', { name: '选择当前结果' }));
    await user.click(screen.getByRole('button', { name: '左' }));

    await waitFor(() => expect(saved).toBe(true));
    expect(await screen.findByText(/运行配置 r1/)).toBeInTheDocument();
    expect(success).toHaveBeenCalledWith('3 个座位的朝向已保存。');
  });

  it('selects only seats intersecting a blank-area drag rectangle', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(stateFixture())));
    renderPage();

    await user.click(await screen.findByRole('tab', { name: '运行配置' }));
    const canvas = screen.getByRole('group', { name: '教室实体座位布局，拖动空白区域可框选座位' });
    Object.defineProperties(canvas, {
      getBoundingClientRect: {
        value: () => ({ bottom: 600, height: 600, left: 0, right: 800, top: 0, width: 800, x: 0, y: 0, toJSON: () => ({}) }),
      },
      hasPointerCapture: { value: () => true },
      releasePointerCapture: { value: vi.fn() },
      setPointerCapture: { value: vi.fn() },
    });

    fireEvent.pointerDown(canvas, { button: 0, clientX: 40, clientY: 40, pointerId: 7 });
    fireEvent.pointerMove(canvas, { clientX: 190, clientY: 110, pointerId: 7 });
    fireEvent.pointerUp(canvas, { clientX: 190, clientY: 110, pointerId: 7 });

    expect(screen.getByText(/已选 2 个座位/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /A-01.*已选入运行配置批量操作/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /A-02.*已选入运行配置批量操作/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /很长的座位显示名称 A-03，未绑定，朝向未设置$/ })).toBeInTheDocument();
  });

  it('records a fixed disable reason and optional note, then explicitly restores the seat', async () => {
    const user = userEvent.setup();
    const disabledProfile = {
      ...stateFixture().seatOperationalProfile,
      revision: 1,
      persisted: true,
      createdAt: '2026-08-15T10:00:00.000Z',
      createdBy: 2,
      fingerprint: 'd'.repeat(64),
      entries: [
        { sourceSeatId: 'seat-1', enabled: false, facing: 'unset', disabledReason: 'computer_failure', note: '无法开机' },
        { sourceSeatId: 'seat-2', enabled: true, facing: 'unset', disabledReason: null, note: null },
        { sourceSeatId: 'seat-3', enabled: true, facing: 'unset', disabledReason: null, note: null },
      ],
    };
    const restoredProfile = {
      ...disabledProfile,
      revision: 2,
      previousRevision: 1,
      fingerprint: 'c'.repeat(64),
      entries: stateFixture().seatOperationalProfile.entries,
    };
    let revision = 0;
    const writes: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/users')) return json([]);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          writes.push(body);
          revision += 1;
          return json({ profile: revision === 1 ? disabledProfile : restoredProfile });
        }
        return json(
          stateFixture({
            seatOperationalProfile: revision === 0 ? stateFixture().seatOperationalProfile : revision === 1 ? disabledProfile : restoredProfile,
          }),
        );
      }),
    );
    renderPage();

    await user.click(await screen.findByRole('tab', { name: '运行配置' }));
    await user.type(screen.getByRole('textbox', { name: '禁用备注（可选）' }), '无法开机');
    await user.click(screen.getByRole('button', { name: '禁用所选' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect((writes[0].entries as Array<Record<string, unknown>>)[0]).toEqual({
      sourceSeatId: 'seat-1',
      enabled: false,
      facing: 'unset',
      disabledReason: 'computer_failure',
      note: '无法开机',
    });
    expect(writes[0].expectedRevision).toBe(0);
    expect(await screen.findByRole('button', { name: /A-01.*已禁用，电脑故障/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '恢复所选' }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect((writes[1].entries as Array<Record<string, unknown>>)[0]).toEqual({
      sourceSeatId: 'seat-1',
      enabled: true,
      facing: 'unset',
      disabledReason: null,
      note: null,
    });
    expect(writes[1].expectedRevision).toBe(1);
  });

  it('uses spatial arrow-key navigation with a single roving tab stop', async () => {
    window.history.replaceState({}, '', `/admin/exam-infrastructure/classrooms/${CLASSROOM_ID}?seat=seat-1`);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(stateFixture())));
    renderPage();

    const first = await screen.findByRole('button', { name: /A-01，已绑定 · 在线/ });
    const second = screen.getByRole('button', { name: /A-02，已绑定 · 离线/ });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });

    expect(second).toHaveFocus();
    expect(second).toHaveAttribute('tabindex', '0');
    expect(first).toHaveAttribute('tabindex', '-1');
    expect(window.location.search).toBe('?seat=seat-2');
  });

  it('keeps a newly generated pairing code in page memory and sends the exact P2.2 CAS identity', async () => {
    vi.stubGlobal('crypto', {
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(0x2a);
        return bytes;
      },
    });
    window.history.replaceState({}, '', `/admin/exam-infrastructure/classrooms/${CLASSROOM_ID}?seat=seat-3`);
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const openWindow = {
      windowId: '66b800000000000000000720',
      status: 'open',
      revision: 1,
      expiresAt,
      entries: [
        {
          sourceSeatId: 'seat-3',
          mode: 'bind',
          status: 'open',
          revision: 1,
          codeHint: 'EF',
          expectedBindingRevision: 0,
          claimedEndpointId: null,
          claimedAt: null,
          bindingRevision: null,
          completedAt: null,
        },
      ],
      createdAt: '2026-08-11T01:00:00.000Z',
      createdBy: 2,
      closedAt: null,
      closedBy: null,
    };
    const afterOpen = stateFixture({ pairingWindow: openWindow });
    let opened = false;
    let completed = false;
    let drifted = false;
    let failNextReload = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/users')) return json([]);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(body).toMatchObject({
          action: 'open',
          expectedRevision: 0,
          replacementSeatIds: [],
          sourceSeatIds: ['seat-3'],
        });
        expect(body.requestId).toMatch(/^seat_window_[a-f0-9]{32}$/);
        expect(body.expiresAt).toEqual(expect.any(String));
        opened = true;
        failNextReload = true;
        return json({ pairingWindow: openWindow, codes: [{ sourceSeatId: 'seat-3', code: '01234567' }] });
      }
      if (failNextReload) {
        failNextReload = false;
        return new Response(
          JSON.stringify({
            error: {
              name: 'ServiceUnavailableError',
              errorCode: 'classroom_state_unavailable',
              code: 503,
              status: 503,
              params: [],
              message: '教室状态暂时无法刷新',
            },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (completed) {
        return json(
          stateFixture({
            bindings: [...stateFixture().bindings, binding('seat-3', 'ep_newly_bound_003')],
            pairingWindow: {
              ...openWindow,
              revision: 3,
              entries: [
                {
                  ...openWindow.entries[0],
                  status: 'bound',
                  revision: 3,
                  claimedEndpointId: drifted ? 'ep_drifted_00000003' : 'ep_newly_bound_003',
                  claimedAt: '2026-08-11T01:01:00.000Z',
                  bindingRevision: 1,
                  completedAt: '2026-08-11T01:01:01.000Z',
                },
              ],
            },
            endpointPreflight: {
              state: 'available',
              items: [
                ...stateFixture().endpointPreflight.items,
                {
                  endpointId: 'ep_newly_bound_003',
                  ready: true,
                  reason: 'ready',
                  credentialStatus: 'active',
                  online: true,
                  compatible: true,
                  serviceVersion: '0.4.0',
                  protocolVersion: 2,
                },
              ],
            },
          }),
        );
      }
      return json(opened ? afterOpen : stateFixture());
    });
    vi.stubGlobal('fetch', fetchMock);
    const success = vi.spyOn(toast, 'success');
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: '为此座位生成配对码' }));

    expect(await screen.findByText('0123-4567')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('教室状态暂时无法刷新');
    expect(fetchMock.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === 'POST' && !String(call[0]).includes('/api/users'))).toHaveLength(1);

    completed = true;
    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(await screen.findByRole('button', { name: '撤销刚完成的绑定' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '定位最近响应' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /很长的座位显示名称 A-03，已绑定 · 在线/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /很长的座位显示名称 A-03，冲突/ })).not.toBeInTheDocument();
    expect(screen.getByText('配对已完成 · r3')).toBeInTheDocument();
    expect(screen.queryByText('配对窗口进行中 · r3')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '关闭并继续下一台' })).toBeInTheDocument();
    await waitFor(() => expect(success).toHaveBeenCalledWith(expect.stringMatching(/很长的座位显示名称 A-03 已绑定/)));

    drifted = true;
    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(await screen.findByRole('button', { name: /很长的座位显示名称 A-03，冲突/ })).toBeInTheDocument();
  });

  it('labels bound seats as unknown instead of offline when Vigil is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        json(
          stateFixture({
            endpointPreflight: { state: 'unavailable', items: [] },
          }),
        ),
      ),
    );
    renderPage();

    expect(await screen.findByText('未检测实时在线状态')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /A-01，已绑定 · 未检测在线状态/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /A-02，已绑定 · 未检测在线状态/ })).toBeInTheDocument();
  });

  it('does not offer local undo for a replacement or an external new binding', async () => {
    const replacement = binding('seat-1', 'ep_replaced_000001', 2);
    const external = binding('seat-3', 'ep_external_0000003');
    let reads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        reads += 1;
        return json(
          reads === 1
            ? stateFixture()
            : stateFixture({
                bindings: [replacement, binding('seat-2', 'ep_offline_0000002')],
                endpointPreflight: {
                  state: 'available',
                  items: [
                    {
                      endpointId: 'ep_replaced_000001',
                      ready: true,
                      reason: 'ready',
                      credentialStatus: 'active',
                      online: true,
                      compatible: true,
                      serviceVersion: '0.4.0',
                      protocolVersion: 2,
                    },
                  ],
                },
              }),
        );
      }),
    );
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: '刷新状态' }));
    expect(await screen.findAllByText('ep_replaced_000001')).not.toHaveLength(0);

    expect(screen.queryByRole('button', { name: '撤销刚完成的绑定' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '吊销旧终端' })).not.toBeInTheDocument();

    vi.mocked(fetch).mockResolvedValueOnce(
      json(
        stateFixture({
          bindings: [replacement, binding('seat-2', 'ep_offline_0000002'), external],
          endpointPreflight: { state: 'unavailable', items: [] },
        }),
      ),
    );
    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(await screen.findAllByText('ep_external_0000003')).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: '撤销刚完成的绑定' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '吊销旧终端' })).not.toBeInTheDocument();
  });

  it('lets a system admin revoke the old endpoint after confirmReplacement without auto-revoking', async () => {
    window.history.replaceState({}, '', `/admin/exam-infrastructure/classrooms/${CLASSROOM_ID}?seat=seat-1`);
    const oldEndpointId = 'ep_online_00000001';
    const newEndpointId = 'ep_replaced_000001';
    const windowId = '66b800000000000000000720';
    const claimedWindow = {
      windowId,
      status: 'open',
      revision: 2,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      entries: [
        {
          sourceSeatId: 'seat-1',
          mode: 'replace',
          status: 'claimed',
          revision: 2,
          codeHint: '01',
          expectedBindingRevision: 1,
          claimedEndpointId: newEndpointId,
          claimedAt: '2026-08-11T01:10:00.000Z',
          bindingRevision: null,
          completedAt: null,
        },
      ],
      createdAt: '2026-08-11T01:00:00.000Z',
      createdBy: 2,
      closedAt: null,
      closedBy: null,
    };
    const replacedBinding = {
      ...binding('seat-1', newEndpointId, 2),
      history: [
        {
          revision: 1,
          action: 'bind',
          actorUid: 2,
          at: '2026-08-11T01:00:00.000Z',
          endpointId: oldEndpointId,
          previousEndpointId: null,
        },
        {
          revision: 2,
          action: 'replace',
          actorUid: 2,
          at: '2026-08-11T01:12:00.000Z',
          endpointId: newEndpointId,
          previousEndpointId: oldEndpointId,
        },
      ],
    };
    let confirmed = false;
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/users')) return json([]);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posts.push({ url, body });
          if (url.includes('/endpoint-credentials/') && url.endsWith('/revoke')) {
            return json({ ok: true, endpointId: oldEndpointId });
          }
          if (body.action === 'previewReplacement') {
            return json({
              preview: {
                references: [],
                windowId,
                entryRevision: 2,
                bindingRevision: 1,
                confirmationFingerprint: 'c'.repeat(64),
                oldEndpointId,
                newEndpointId,
              },
            });
          }
          if (body.action === 'confirmReplacement') {
            confirmed = true;
            return json({ ok: true });
          }
          throw new Error(`unexpected POST ${url}`);
        }
        return json(
          stateFixture({
            bindings: confirmed ? [replacedBinding, binding('seat-2', 'ep_offline_0000002')] : stateFixture().bindings,
            pairingWindow: confirmed
              ? {
                  ...claimedWindow,
                  revision: 3,
                  entries: [
                    {
                      ...claimedWindow.entries[0],
                      status: 'bound',
                      revision: 3,
                      bindingRevision: 2,
                      completedAt: '2026-08-11T01:12:01.000Z',
                    },
                  ],
                }
              : claimedWindow,
            endpointPreflight: {
              state: 'available',
              items: [
                {
                  endpointId: confirmed ? newEndpointId : oldEndpointId,
                  ready: true,
                  reason: 'ready',
                  credentialStatus: 'active',
                  online: true,
                  compatible: true,
                  serviceVersion: '0.4.0',
                  protocolVersion: 2,
                },
                stateFixture().endpointPreflight.items[1],
              ],
            },
          }),
        );
      }),
    );
    const success = vi.spyOn(toast, 'success');
    const user = userEvent.setup();
    renderPage(true, PRIV.PRIV_EDIT_SYSTEM);

    await user.click(await screen.findByRole('button', { name: '确认换机' }));
    const replacementDialog = await screen.findByRole('dialog', { name: '确认终端换机' });
    await user.click(within(replacementDialog).getByRole('button', { name: '确认换机' }));
    await waitFor(() => expect(success).toHaveBeenCalledWith('A-01 已完成换机。'));
    expect(posts.filter((item) => item.url.includes('/endpoint-credentials/'))).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: '吊销旧终端' }));
    const revokeDialog = await screen.findByRole('dialog', { name: '吊销旧终端凭据' });
    expect(
      within(revokeDialog).getByText(`换机完成后旧终端仍然有效。确认吊销 ${oldEndpointId} 的凭据后，该终端将无法再用于考试。`),
    ).toBeInTheDocument();
    expect(within(revokeDialog).getByRole('textbox', { name: '吊销原因' })).toHaveValue('换机后吊销旧终端');
    await user.click(within(revokeDialog).getByRole('button', { name: '确认吊销' }));

    await waitFor(() => expect(posts.filter((item) => item.url.includes('/endpoint-credentials/'))).toHaveLength(1));
    expect(posts.at(-1)).toEqual({
      url: `/api/admin/endpoint-credentials/${oldEndpointId}/revoke`,
      body: { reason: '换机后吊销旧终端' },
    });
    await waitFor(() => expect(success).toHaveBeenCalledWith(`已吊销旧终端 ${oldEndpointId}。`));
    expect(screen.queryByRole('button', { name: '吊销旧终端' })).not.toBeInTheDocument();
  });

  it('hides the post-replacement revoke control without PRIV_EDIT_SYSTEM', async () => {
    window.history.replaceState({}, '', `/admin/exam-infrastructure/classrooms/${CLASSROOM_ID}?seat=seat-1`);
    const windowId = '66b800000000000000000720';
    const claimedWindow = {
      windowId,
      status: 'open',
      revision: 2,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      entries: [
        {
          sourceSeatId: 'seat-1',
          mode: 'replace',
          status: 'claimed',
          revision: 2,
          codeHint: '01',
          expectedBindingRevision: 1,
          claimedEndpointId: 'ep_replaced_000001',
          claimedAt: '2026-08-11T01:10:00.000Z',
          bindingRevision: null,
          completedAt: null,
        },
      ],
      createdAt: '2026-08-11T01:00:00.000Z',
      createdBy: 2,
      closedAt: null,
      closedBy: null,
    };
    const posts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/users')) return json([]);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posts.push(url);
          if (body.action === 'previewReplacement') {
            return json({
              preview: {
                references: [],
                windowId,
                entryRevision: 2,
                bindingRevision: 1,
                confirmationFingerprint: 'c'.repeat(64),
                oldEndpointId: 'ep_online_00000001',
                newEndpointId: 'ep_replaced_000001',
              },
            });
          }
          if (body.action === 'confirmReplacement') {
            return json({ ok: true });
          }
          throw new Error(`unexpected POST ${url}`);
        }
        return json(stateFixture({ pairingWindow: claimedWindow }));
      }),
    );
    const success = vi.spyOn(toast, 'success');
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: '确认换机' }));
    const replacementDialog = await screen.findByRole('dialog', { name: '确认终端换机' });
    await user.click(within(replacementDialog).getByRole('button', { name: '确认换机' }));
    await waitFor(() => expect(success).toHaveBeenCalledWith('A-01 已完成换机。'));
    expect(screen.queryByRole('button', { name: '吊销旧终端' })).not.toBeInTheDocument();
    expect(posts.some((url) => url.includes('/endpoint-credentials/'))).toBe(false);
  });

  it('renders a dense 500-seat classroom from one aggregated state request', async () => {
    const seats = Array.from({ length: 500 }, (_, index) => seat(`seat-${index + 1}`, `S-${index + 1}`, index % 25, Math.floor(index / 25)));
    const fetchMock = vi.fn().mockResolvedValue(
      json(
        stateFixture({
          classroom: {
            classroomId: CLASSROOM_ID,
            schoolId: SCHOOL_ID,
            name: '500 座压力教室',
            layoutRevision: 1,
            layout: {
              schemaVersion: 1,
              sourceFormat: 'legacy-grid-v1',
              coordinateSystem: 'grid',
              rows: 20,
              cols: 25,
              fingerprint: 'b'.repeat(64),
              seats,
              decorations: [],
            },
          },
          bindings: [],
          references: [],
          endpointPreflight: { state: 'not-required', items: [] },
          seatOperationalProfile: {
            ...stateFixture().seatOperationalProfile,
            layoutRevision: 1,
            layoutFingerprint: 'b'.repeat(64),
            entries: seats.map((item) => ({
              sourceSeatId: item.sourceSeatId,
              enabled: true,
              facing: 'unset',
              disabledReason: null,
              note: null,
            })),
          },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { container } = renderPage();

    await waitFor(() => expect(container.querySelectorAll('[data-seat-id]')).toHaveLength(500));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('tab', { name: /^未绑定/ })).toHaveTextContent('500');
  });

  it('opens operational configuration when the mode query is config', async () => {
    window.history.replaceState({}, '', `/admin/exam-infrastructure/classrooms/${CLASSROOM_ID}?mode=config`);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(stateFixture())));
    renderPage();

    expect(await screen.findByRole('tab', { name: '运行配置' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: '批量设置运行配置' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /批量识别未绑定/ })).not.toBeInTheDocument();
  });
});
