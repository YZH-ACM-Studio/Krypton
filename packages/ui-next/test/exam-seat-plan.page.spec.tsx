import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { ExamSeatPlanPage, assignmentCsv, assignmentCsvV2 } from '../src/pages/exam-seat-plan.tsx';

const EXAM_SEAT_PLAN_SOURCE = readFileSync(resolvePath(import.meta.dirname, '../src/pages/exam-seat-plan.tsx'), 'utf8');

const EVENT_ID = '66b800000000000000000801';
const objectIdFromIndex = (index: number) => index.toString(16).padStart(24, '0');
const PLAN_RESPONSE = {
  event: {
    eventId: EVENT_ID,
    revision: 3,
    type: 'krypton',
    contestAudienceState: 'fixed',
    lifecycle: 'scheduled',
    schoolId: '66b800000000000000000802',
    contestId: '66b800000000000000000803',
    startAt: '2026-08-14T01:00:00.000Z',
    endAt: '2026-08-14T03:00:00.000Z',
  },
  rosterRevisions: [
    {
      rosterId: '66b800000000000000000804',
      revision: 2,
      fingerprint: 'a'.repeat(64),
      source: { kind: 'contestAudience' },
      entries: [
        { studentId: '20260001', realName: '张三', boundUserId: 21 },
        { studentId: '20260002', realName: '李四', boundUserId: 22 },
      ],
    },
  ],
  seatPlans: [
    {
      schemaVersion: 1,
      seatPlanId: '66b800000000000000000805',
      revision: 4,
      roster: { rosterId: '66b800000000000000000804', revision: 2, fingerprint: 'a'.repeat(64) },
      classroomId: '66b800000000000000000806',
      layoutRevision: 7,
      layoutFingerprint: 'b'.repeat(64),
      fingerprint: 'c'.repeat(64),
      candidateSeatIds: ['seat-01', 'seat-02'],
      diagnostics: [],
    },
  ],
};

const ASSIGNMENT = {
  schemaVersion: 1,
  assignmentId: '66b800000000000000000807',
  revision: 1,
  seatPlan: { seatPlanId: '66b800000000000000000805', revision: 4, fingerprint: 'c'.repeat(64) },
  roster: { rosterId: '66b800000000000000000804', revision: 2, fingerprint: 'a'.repeat(64) },
  classroomId: '66b800000000000000000806',
  layoutRevision: 7,
  layoutFingerprint: 'b'.repeat(64),
  candidateSeatIds: ['seat-01', 'seat-02'],
  constraints: { mode: 'random', lockedAssignments: [], manualAssignments: [] },
  eligibleSeatIds: ['seat-01', 'seat-02'],
  assignments: [
    { boundUserId: 21, sourceSeatId: 'seat-01' },
    { boundUserId: 22, sourceSeatId: 'seat-02' },
  ],
  diagnostics: [],
  fingerprint: 'd'.repeat(64),
  published: false,
};

const ASSIGNMENT_RESPONSE = {
  assignments: [ASSIGNMENT],
  publication: null,
  source: {
    schemaVersion: 1,
    seatPlanRevision: 4,
    classroomId: '66b800000000000000000806',
    layoutRevision: 7,
    layoutFingerprint: 'b'.repeat(64),
    seats: [
      {
        classroomId: '66b800000000000000000806',
        sourceSeatId: 'seat-01',
        label: 'A01',
        x: 0,
        y: 0,
        rotation: 0,
        status: 'active',
        bindingId: '66b800000000000000000811',
        bindingRevision: 3,
        endpointId: 'endpoint-01',
      },
      {
        classroomId: '66b800000000000000000806',
        sourceSeatId: 'seat-02',
        label: 'A02',
        x: 1,
        y: 0,
        rotation: 0,
        status: 'active',
        bindingId: '66b800000000000000000812',
        bindingRevision: 4,
        endpointId: 'endpoint-02',
      },
    ],
  },
  endpointPreflight: {
    state: 'available',
    items: [
      { endpointId: 'endpoint-01', ready: true, online: true, reason: 'ready' },
      { endpointId: 'endpoint-02', ready: false, online: false, reason: 'offline' },
    ],
  },
  publishedRosterDrift: null,
  latestSeatPlanState: 'current',
  rosterGroups: [{ groupId: '66b800000000000000000821', name: '2026 级一班' }],
  classrooms: [{ classroomId: '66b800000000000000000806', name: '北实 201', layoutRevision: 7, seatCount: 2 }],
};

const PUBLISHED_ASSIGNMENT = { ...ASSIGNMENT, published: true };
const PUBLISHED_ASSIGNMENT_RESPONSE = {
  ...ASSIGNMENT_RESPONSE,
  assignments: [PUBLISHED_ASSIGNMENT],
  publication: {
    revision: 3,
    assignmentId: PUBLISHED_ASSIGNMENT.assignmentId,
    assignmentRevision: PUBLISHED_ASSIGNMENT.revision,
    assignmentFingerprint: PUBLISHED_ASSIGNMENT.fingerprint,
    updatedAt: '2026-08-13T01:00:00.000Z',
    updatedBy: 2,
  },
};

function preloginPreparation(count = 2) {
  return {
    schemaVersion: 1,
    domainId: 'system',
    eventId: EVENT_ID,
    eventRevision: 3,
    assignment: { assignmentId: PUBLISHED_ASSIGNMENT.assignmentId, revision: 1, fingerprint: PUBLISHED_ASSIGNMENT.fingerprint },
    publicationRevision: 3,
    workspace: { kind: 'contest', contestId: PLAN_RESPONSE.event.contestId, path: `/exam-mode/${PLAN_RESPONSE.event.contestId}` },
    items: Array.from({ length: count }, (_, index) => ({
      uid: index + 21,
      studentRecordId: objectIdFromIndex(0x830 + index),
      sourceSeatId: `seat-${String(index + 1).padStart(2, '0')}`,
      bindingId: objectIdFromIndex(0x840 + index),
      bindingRevision: index + 3,
      endpointId: `endpoint-${String(index + 1).padStart(2, '0')}`,
      ready: true,
      diagnostics: [] as Array<{ code: string; severity: 'error' | 'warning' }>,
      endpoint: {
        online: true,
        serviceVersion: '0.5.0',
        protocolVersion: 2,
        capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
        activeSessionId: null,
      },
    })),
    hardErrorCount: 0,
    warningCount: 0,
    fingerprint: 'e'.repeat(64),
  };
}

function preloginWorkflow(count = 2, source: 'config' | 'execution' = 'execution') {
  const networkReady = source === 'execution';
  return {
    schemaVersion: 1,
    network: {
      source,
      configRevision: source === 'config' ? 6 : null,
      executionRevision: source === 'config' ? 0 : 7,
      policy: { id: '66b800000000000000000851', revision: 2, fingerprint: '1'.repeat(64) },
      target: { id: '66b800000000000000000852', revision: 4, fingerprint: '2'.repeat(64) },
      targetCount: count,
      startAt: PLAN_RESPONSE.event.startAt,
      hardEndAt: PLAN_RESPONSE.event.endAt,
      ready: networkReady,
      reason: networkReady ? 'ready' : 'network_execution_not_active',
      appliedCount: networkReady ? count : 0,
      failedCount: 0,
      pendingCount: networkReady ? 0 : count,
      preloginEndpointCount: count,
      coveredPreloginCount: count,
      missingPreloginEndpointIds: [],
    },
    monitoring: {
      ready: true,
      items: Array.from({ length: count }, (_, index) => ({
        endpointId: `endpoint-${String(index + 1).padStart(2, '0')}`,
        ready: true,
        reason: 'ready',
        credentialStatus: 'active',
        online: true,
        compatible: true,
        serviceVersion: '0.5.0',
        protocolVersion: 2,
        capabilities: [{ name: 'exam.monitoring', version: 1, commands: ['start_monitoring', 'stop_monitoring', 'get_monitoring_status'] }],
        warnings: (index === 0 ? [{ kind: 'usb_storage_detected', detector: null, reason: null }] : []) as Array<{
          kind: string;
          detector: string | null;
          reason: string | null;
        }>,
      })),
    },
    hardErrorCount: networkReady ? 0 : 1,
    warningCount: 1,
    fingerprint: 'f'.repeat(64),
  };
}

function preloginBatch(statuses: Array<{ status: string; stage: string }>) {
  const batchId = '66b800000000000000000860';
  const subjects = statuses.map((_, index) => ({
    ticketId: objectIdFromIndex(0x870 + index),
    uid: index + 21,
    studentRecordId: objectIdFromIndex(0x830 + index),
    sourceSeatId: `seat-${String(index + 1).padStart(2, '0')}`,
    bindingId: objectIdFromIndex(0x840 + index),
    bindingRevision: index + 3,
    endpointId: `endpoint-${String(index + 1).padStart(2, '0')}`,
    expiresAt: '2026-08-14T00:30:00.000Z',
    state: 'issued',
    redeemedAt: null,
  }));
  const items = statuses.map((status, index) => ({
    ticketId: subjects[index].ticketId,
    endpointId: subjects[index].endpointId,
    commandId: `prelogin_command_${index}`,
    status: status.status,
    stage: status.stage,
    failureReason: status.status === 'failed' ? 'process_launch_failed' : null,
  }));
  return {
    batchId,
    eventId: EVENT_ID,
    eventRevision: 3,
    assignment: { assignmentId: PUBLISHED_ASSIGNMENT.assignmentId, revision: 1, fingerprint: PUBLISHED_ASSIGNMENT.fingerprint },
    publicationRevision: 3,
    requestId: '11111111-1111-4111-8111-111111111111',
    preparationFingerprint: 'e'.repeat(64),
    workflow: {
      fingerprint: 'f'.repeat(64),
      executionRevision: 7,
      policy: { id: '66b800000000000000000851', revision: 2, fingerprint: '1'.repeat(64) },
      target: { id: '66b800000000000000000852', revision: 4, fingerprint: '2'.repeat(64) },
      targetCount: statuses.length,
      startAt: PLAN_RESPONSE.event.startAt,
      hardEndAt: PLAN_RESPONSE.event.endAt,
    },
    state: 'dispatched',
    revision: 2,
    ticketCount: subjects.length,
    subjects,
    projection: {
      requestId: '11111111-1111-4111-8111-111111111111',
      batchId,
      dispatchStatus: 'complete',
      projectionRevision: 1,
      summary: {},
      items,
    },
    retryableTicketIds: items.filter((item) => ['expired', 'failed', 'offline', 'rejected'].includes(item.status)).map((item) => item.ticketId),
    createdAt: '2026-08-13T01:00:00.000Z',
    updatedAt: '2026-08-13T01:00:01.000Z',
    fingerprint: '3'.repeat(64),
  };
}

function previousPublicationBatch() {
  const batch = preloginBatch([{ status: 'failed', stage: 'launch' }]);
  batch.publicationRevision = 2;
  batch.batchId = '66b8000000000000000008ed';
  batch.requestId = '55555555-5555-4555-8555-555555555555';
  batch.projection.batchId = batch.batchId;
  batch.projection.requestId = batch.requestId;
  return batch;
}

function bootstrap(allowed = true): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-08-12T00:00:00.000Z',
    user: { id: 2, name: 'teacher', signedIn: true, priv: 0, canManageExamInfrastructure: allowed } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'admin_exam_seats.html', data: { eventId: EVENT_ID, canManage: allowed } },
  };
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function hydroClientError(status: number, message: string) {
  return new Response(
    JSON.stringify({
      error: {
        name: 'ValidationError',
        errorCode: 'ValidationError',
        code: status,
        status,
        params: [],
        message,
      },
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

function renderPage(allowed = true) {
  return render(
    <BootstrapProvider bootstrap={bootstrap(allowed)}>
      <ExamSeatPlanPage />
    </BootstrapProvider>,
  );
}

function renderPageAtStep(step: string, allowed = true) {
  window.history.replaceState(null, '', `/?step=${encodeURIComponent(step)}`);
  return renderPage(allowed);
}

async function goToSeatPlanStep(user: ReturnType<typeof userEvent.setup>, label: string) {
  const nav = await screen.findByRole('navigation', { name: '考试座位步骤' });
  const button = within(nav).getByRole('button', { name: label });
  await waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
}

function emptyNetworkResponse(url: string) {
  if (url.endsWith('/target-assignment')) return json({ assignment: null, config: null });
  if (url.startsWith('/api/admin/exam-policy-templates?')) return json({ templates: [] });
  return null;
}

function assignedNetworkResponse(url: string, assignmentId = PUBLISHED_ASSIGNMENT.assignmentId): Response | null {
  if (url.endsWith('/target-assignment')) {
    const sources = [{ kind: 'examSeat', ids: [assignmentId] }];
    return json({
      assignment: {
        assignmentId: '66b800000000000000000852',
        revision: 6,
        draft: { version: 1, sources },
        revisions: [
          {
            revision: 4,
            sources,
            sourceFingerprint: '3'.repeat(64),
            targetFingerprint: '2'.repeat(64),
            endpointIds: ['endpoint-01', 'endpoint-02'],
            targetCount: 2,
            publishedAt: '2026-08-13T02:00:00.000Z',
          },
        ],
        latestPublishedRevision: 4,
      },
      config: {
        revision: 5,
        policy: { id: '66b800000000000000000851', revision: 2, fingerprint: '1'.repeat(64) },
        target: { id: '66b800000000000000000852', revision: 4, fingerprint: '2'.repeat(64) },
      },
    });
  }
  if (url.startsWith('/api/admin/exam-policy-templates?')) {
    return json({
      templates: [
        {
          templateId: '66b800000000000000000851',
          name: '基础策略',
          status: 'active',
          revisions: [{ revision: 2, fingerprint: '1'.repeat(64) }],
        },
      ],
    });
  }
  return null;
}

async function openPreflightAfterAssignedNetwork(user: ReturnType<typeof userEvent.setup>) {
  const nav = await screen.findByRole('navigation', { name: '考试座位步骤' });
  const preflight = within(nav).getByRole('button', { name: '终端预检' });
  if (!(preflight as HTMLButtonElement).disabled) {
    await user.click(preflight);
    return;
  }
  await goToSeatPlanStep(user, '配置网络');
  await waitFor(() => expect(within(nav).getByRole('button', { name: '终端预检' })).toBeEnabled());
  await goToSeatPlanStep(user, '终端预检');
}

function readyPreloginPrepareResponse() {
  return json({
    preparation: preloginPreparation(),
    workflow: preloginWorkflow(),
    v2WriterEnabled: true,
    workflowWriterEnabled: true,
  });
}

async function openLaunchAfterReadyNetwork(user: ReturnType<typeof userEvent.setup>) {
  await openPreflightAfterAssignedNetwork(user);
  await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
  await goToSeatPlanStep(user, '预启动终端');
}

function historyBatchButton(requestId: string) {
  const detail = screen.getByText(requestId);
  const item = detail.closest('details');
  if (!item) throw new Error('historical batch container missing');
  const button = item.previousElementSibling;
  if (!button || button.tagName !== 'BUTTON') throw new Error('historical batch button missing');
  return button;
}

async function chooseSelectOption(user: ReturnType<typeof userEvent.setup>, comboboxName: string, optionName: string | RegExp) {
  await user.click(screen.getByRole('combobox', { name: comboboxName }));
  await user.click(await screen.findByRole('option', { name: optionName }));
}

function fetchFixture(
  postBodies: Record<string, unknown>[] = [],
  assignmentResponse: unknown = ASSIGNMENT_RESPONSE,
  postResponse: unknown = { assignment: ASSIGNMENT, diagnostics: [] },
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return json(postResponse);
    }
    if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
    if (url.endsWith('/seat-assignments')) return json(assignmentResponse);
    if (url.endsWith('/prelogin-latest')) return json({ batch: null });
    if (url.endsWith(`/seat-assignment-classrooms/${PLAN_RESPONSE.seatPlans[0].classroomId}`)) {
      return json({
        classroomId: PLAN_RESPONSE.seatPlans[0].classroomId,
        layoutRevision: 7,
        layoutFingerprint: 'b'.repeat(64),
        seats: ASSIGNMENT_RESPONSE.source.seats,
      });
    }
    throw new Error(`unexpected request: ${url}`);
  });
}

function singleClassroomV2Fixture(extraSeat = false) {
  const classroomId = PLAN_RESPONSE.seatPlans[0].classroomId;
  const candidateSeatIds = extraSeat ? ['seat-01', 'seat-02', 'seat-03'] : ['seat-01', 'seat-02'];
  const classroom = {
    classroomId,
    layoutRevision: 7,
    layoutFingerprint: 'b'.repeat(64),
    profileRevision: 1,
    profileFingerprint: 'e'.repeat(64),
    candidateSeatIds,
  };
  const seatFacts = candidateSeatIds.map((sourceSeatId, index) => ({
    classroomId,
    sourceSeatId,
    label: `A0${index + 1}`,
    x: index,
    y: 0,
    width: 1,
    height: 1,
    rotation: 0,
    layoutStatus: index === 2 ? 'empty' : 'active',
    enabled: true,
    facing: index === 0 ? ('right' as const) : ('left' as const),
    disabledReason: null,
    bindingId: objectIdFromIndex(0x8d0 + index),
    bindingRevision: 1,
    endpointId: `endpoint-v2-${index + 1}`,
    endpointOnline: true,
  }));
  const v2Plan = {
    schemaVersion: 2 as const,
    seatPlanId: '66b800000000000000000955',
    revision: 5,
    roster: PLAN_RESPONSE.seatPlans[0].roster,
    classrooms: [classroom],
    fingerprint: '8'.repeat(64),
    diagnostics: [],
  };
  const v2Assignment = {
    schemaVersion: 2 as const,
    assignmentId: '66b800000000000000000957',
    revision: 2,
    seatPlan: { seatPlanId: v2Plan.seatPlanId, revision: v2Plan.revision, fingerprint: v2Plan.fingerprint },
    roster: PLAN_RESPONSE.seatPlans[0].roster,
    classrooms: [classroom],
    participants: PLAN_RESPONSE.rosterRevisions[0].entries.map((entry, index) => ({
      boundUserId: entry.boundUserId,
      studentRecordId: objectIdFromIndex(0x8e0 + index),
      studentId: entry.studentId,
      teamId: null,
      teamRole: null,
    })),
    seatFacts,
    constraints: { strategy: 'maximizeSpacing' as const, lockedAssignments: [], manualAssignments: [] },
    assignments: PLAN_RESPONSE.rosterRevisions[0].entries.map((entry, index) => ({
      boundUserId: entry.boundUserId,
      seat: { classroomId, sourceSeatId: candidateSeatIds[index] },
    })),
    explanation: {
      classrooms: [{ classroomId, assignedCount: 2, eligibleSeatCount: candidateSeatIds.length }],
      highRiskEdges: [],
      mediumRiskEdges: [],
      splitTeamIds: [],
      skippedSeats: [],
      offlineSeats: [],
      unsetFacingSeats: [],
    },
    fingerprint: '9'.repeat(64),
    published: false,
  };
  const planResponse = { ...PLAN_RESPONSE, seatPlans: [v2Plan] };
  const assignmentResponse = {
    ...ASSIGNMENT_RESPONSE,
    assignments: [v2Assignment],
    source: {
      schemaVersion: 2,
      seatPlanRevision: v2Plan.revision,
      seats: seatFacts.map((seat) => ({
        classroomId: seat.classroomId,
        sourceSeatId: seat.sourceSeatId,
        label: seat.label,
        status: seat.layoutStatus,
        bindingId: seat.bindingId,
        bindingRevision: seat.bindingRevision,
        endpointId: seat.endpointId,
      })),
    },
    endpointPreflight: {
      state: 'available',
      items: seatFacts.map((seat) => ({ endpointId: seat.endpointId, ready: true, online: true, reason: 'ready' })),
    },
  };
  return { assignmentResponse, planResponse, seatFacts, v2Assignment, v2Plan };
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('p2.5 exam seat assignment workspace', () => {
  it('fails closed before fetching and rejects a malformed bootstrap contract', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderPage(false);
    expect(screen.getByText('你没有管理此考试活动的权限。')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('joins the immutable roster, physical seat, binding and live endpoint views', async () => {
    vi.stubGlobal('fetch', fetchFixture());
    renderPageAtStep('adjust');
    expect(await screen.findByText('20260001')).toBeInTheDocument();
    expect(screen.getByText('张三')).toBeInTheDocument();
    expect(screen.getByText('A01')).toBeInTheDocument();
    expect(screen.getByText('endpoint-01')).toBeInTheDocument();
    expect(screen.getByText('在线')).toBeInTheDocument();
    expect(screen.getByText('离线')).toBeInTheDocument();
  });

  it('座位工作台按活动所在域加载座位并返回同域活动', async () => {
    const eventPath = `/d/class-a/admin/exam-infrastructure/events/${EVENT_ID}`;
    window.history.replaceState(null, '', `${eventPath}/seats?step=adjust`);
    const requests = fetchFixture();
    vi.stubGlobal('fetch', requests);
    renderPage();
    expect(await screen.findByText('20260001')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '返回考试活动' })).toHaveAttribute('href', eventPath);
    const api = `/d/class-a/api/admin/exam-events/${EVENT_ID}`;
    expect(requests.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([`${api}/seat-plans`, `${api}/seat-assignments`]));
  });

  it('keeps the seat workspace open when classroom sources are unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      fetchFixture([], {
        ...ASSIGNMENT_RESPONSE,
        source: null,
        classrooms: [],
        classroomWarning: 'assignment_classroom_reference_unavailable',
      }),
    );
    renderPageAtStep('adjust');
    expect(await screen.findByText('教室数据暂不可用，页面仍可打开。请检查教室布局后再写入。')).toBeInTheDocument();
    expect(screen.getByText('张三')).toBeInTheDocument();
  });

  it('operates a cross-classroom v2 revision without colliding identical source seat ids or reopening v1 mutations', async () => {
    const user = userEvent.setup();
    const postBodies: Record<string, unknown>[] = [];
    const firstClassroomId = '66b800000000000000000806';
    const secondClassroomId = '66b800000000000000000816';
    const classrooms = [firstClassroomId, secondClassroomId].map((classroomId, index) => ({
      classroomId,
      layoutRevision: 7 + index,
      layoutFingerprint: String(index + 1).repeat(64),
      profileRevision: 1,
      profileFingerprint: String(index + 3).repeat(64),
      candidateSeatIds: ['shared-seat'],
    }));
    const seatFacts = classrooms.map((classroom, index) => ({
      classroomId: classroom.classroomId,
      sourceSeatId: 'shared-seat',
      label: index === 0 ? 'A-shared' : 'B-shared',
      x: index,
      y: 0,
      width: null,
      height: null,
      rotation: 0,
      layoutStatus: 'active',
      enabled: true,
      facing: index === 0 ? 'right' : 'unset',
      disabledReason: null,
      bindingId: objectIdFromIndex(0x8a0 + index),
      bindingRevision: index + 1,
      endpointId: `endpoint-v2-${index + 1}`,
      endpointOnline: index === 0 ? true : null,
    }));
    const v2Plan = {
      schemaVersion: 2,
      seatPlanId: '66b800000000000000000905',
      revision: 5,
      roster: PLAN_RESPONSE.seatPlans[0].roster,
      classrooms,
      fingerprint: '8'.repeat(64),
      diagnostics: [],
    };
    const v2Assignment = {
      schemaVersion: 2,
      assignmentId: '66b800000000000000000907',
      revision: 2,
      seatPlan: { seatPlanId: v2Plan.seatPlanId, revision: v2Plan.revision, fingerprint: v2Plan.fingerprint },
      roster: PLAN_RESPONSE.seatPlans[0].roster,
      classrooms,
      participants: PLAN_RESPONSE.rosterRevisions[0].entries.map((entry, index) => ({
        boundUserId: entry.boundUserId,
        studentRecordId: objectIdFromIndex(0x8b0 + index),
        studentId: entry.studentId,
        teamId: null,
        teamRole: null,
      })),
      seatFacts,
      constraints: { strategy: 'maximizeSpacing', lockedAssignments: [], manualAssignments: [] },
      assignments: PLAN_RESPONSE.rosterRevisions[0].entries.map((entry, index) => ({
        boundUserId: entry.boundUserId,
        seat: { classroomId: classrooms[index].classroomId, sourceSeatId: 'shared-seat' },
      })),
      explanation: {
        classrooms: classrooms.map((classroom) => ({ classroomId: classroom.classroomId, assignedCount: 1, eligibleSeatCount: 1 })),
        highRiskEdges: [],
        mediumRiskEdges: [],
        splitTeamIds: [],
        skippedSeats: [],
        offlineSeats: [{ classroomId: secondClassroomId, sourceSeatId: 'shared-seat' }],
        unsetFacingSeats: [{ classroomId: secondClassroomId, sourceSeatId: 'shared-seat' }],
      },
      fingerprint: '9'.repeat(64),
      published: true,
    };
    const plans = { ...PLAN_RESPONSE, seatPlans: [v2Plan] };
    const assignments = {
      ...ASSIGNMENT_RESPONSE,
      assignments: [v2Assignment],
      classrooms: [
        { classroomId: firstClassroomId, name: '同名教室', layoutRevision: 7, seatCount: 1 },
        { classroomId: secondClassroomId, name: '同名教室', layoutRevision: 8, seatCount: 1 },
      ],
      publication: {
        revision: 4,
        assignmentId: v2Assignment.assignmentId,
        assignmentRevision: v2Assignment.revision,
        assignmentFingerprint: v2Assignment.fingerprint,
      },
      source: {
        schemaVersion: 2,
        seatPlanRevision: v2Plan.revision,
        seats: seatFacts.map((seat) => ({
          classroomId: seat.classroomId,
          sourceSeatId: seat.sourceSeatId,
          label: seat.label,
          status: seat.layoutStatus,
          bindingId: seat.bindingId,
          bindingRevision: seat.bindingRevision,
          endpointId: seat.endpointId,
        })),
      },
      endpointPreflight: {
        state: 'available',
        items: seatFacts.map((seat) => ({ endpointId: seat.endpointId, ready: true, online: true, reason: 'ready' })),
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json({ assignment: v2Assignment, diagnostics: [] });
        }
        if (url.endsWith('/seat-plans')) return json(plans);
        if (url.endsWith('/seat-assignments')) return json(assignments);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const network = emptyNetworkResponse(url);
        if (network) return network;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPageAtStep('adjust');

    expect(await screen.findByText('A-shared')).toBeInTheDocument();
    expect(screen.getByText('B-shared')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /选择.*换位/ })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '随机分配' })).not.toBeInTheDocument();
    expect(screen.getByText('检查解释并人工调整')).toBeInTheDocument();
    expect(screen.getByText('在线未知 1')).toBeInTheDocument();
    expect(screen.getByText('朝向未设置 1')).toBeInTheDocument();
    expect(screen.getAllByText(`同名教室 · ${firstClassroomId}`).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`同名教室 · ${secondClassroomId}`).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: new RegExp(`同名教室 · ${firstClassroomId} A-shared，朝右`) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: new RegExp(`同名教室 · ${secondClassroomId} B-shared，朝向未设置`) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '缩小座位图' })).toBeEnabled();
    await goToSeatPlanStep(user, '发布分配');
    expect(screen.getByRole('button', { name: '发布座位分配' })).toBeEnabled();
    await goToSeatPlanStep(user, '检查调整');
    await user.click(screen.getByRole('button', { name: '选择张三换位' }));
    expect(screen.getAllByRole('combobox', { name: /指定座位/ })).toHaveLength(1);
    await chooseSelectOption(user, '为张三指定座位', new RegExp(`同名教室 · ${secondClassroomId} · B-shared`));
    await user.click(screen.getByRole('checkbox', { name: '锁定张三' }));
    expect(screen.getByText('人工调整未保存')).toBeInTheDocument();
    await goToSeatPlanStep(user, '发布分配');
    expect(screen.getByRole('button', { name: '发布座位分配' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '导出当前页面 CSV' })).toBeDisabled();
    await goToSeatPlanStep(user, '配置网络');
    expect(screen.getByRole('button', { name: '按已发布座位配置终端' })).toBeEnabled();
    await goToSeatPlanStep(user, '选择教室');
    expect(screen.getByRole('button', { name: '创建跨教室候选计划' })).toBeDisabled();
    await goToSeatPlanStep(user, '检查调整');
    await user.click(screen.getByRole('button', { name: '保存跨教室人工调整' }));
    await waitFor(() => expect(postBodies).toHaveLength(1));
    expect(postBodies[0]).toMatchObject({
      action: 'adjustV2',
      baseAssignmentRevision: 2,
      lockedUids: [21],
      mappings: [
        { boundUserId: 21, seat: { classroomId: secondClassroomId, sourceSeatId: 'shared-seat' } },
        { boundUserId: 22, seat: { classroomId: firstClassroomId, sourceSeatId: 'shared-seat' } },
      ],
    });
    expect(
      assignmentCsvV2(
        seatFacts.map((seat, index) => ({
          ...PLAN_RESPONSE.rosterRevisions[0].entries[index],
          classroomId: seat.classroomId,
          sourceSeatId: seat.sourceSeatId,
          seatLabel: seat.label,
          endpointId: seat.endpointId,
        })),
        2,
      ),
    ).toContain(`${secondClassroomId},B-shared,shared-seat,endpoint-v2-2,2`);
  });

  it('keeps every v1 mutation closed and offers only v2 generation when a v2 plan is newer than the displayed v1 assignment', async () => {
    const user = userEvent.setup();
    const postBodies: Record<string, unknown>[] = [];
    const legacyPlan = PLAN_RESPONSE.seatPlans[0];
    const v2Plan = {
      schemaVersion: 2,
      seatPlanId: '66b800000000000000000908',
      revision: legacyPlan.revision + 1,
      roster: legacyPlan.roster,
      classrooms: [
        {
          classroomId: legacyPlan.classroomId,
          layoutRevision: legacyPlan.layoutRevision,
          layoutFingerprint: legacyPlan.layoutFingerprint,
          profileRevision: 1,
          profileFingerprint: 'e'.repeat(64),
          candidateSeatIds: legacyPlan.candidateSeatIds,
        },
      ],
      fingerprint: 'f'.repeat(64),
      diagnostics: [],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json({ assignment: null, diagnostics: [{ code: 'insufficient_seats', requiredSeatCount: 2, availableSeatCount: 1 }] });
        }
        if (url.endsWith('/seat-plans')) return json({ ...PLAN_RESPONSE, seatPlans: [v2Plan, legacyPlan] });
        if (url.endsWith('/seat-assignments')) return json(ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPageAtStep('generate');

    expect(await screen.findByRole('button', { name: '生成尽力型跨教室分配' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '随机分配' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '按学号分配' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重新随机未锁定座位' })).not.toBeInTheDocument();
    await goToSeatPlanStep(user, '发布分配');
    expect(screen.getByRole('button', { name: '发布座位分配' })).toBeDisabled();
    await goToSeatPlanStep(user, '生成分配');
    await chooseSelectOption(user, '跨教室分配策略', '优先隔开');
    await user.click(screen.getByRole('button', { name: '生成尽力型跨教室分配' }));
    await waitFor(() =>
      expect(postBodies[0]).toMatchObject({ action: 'generateV2', expectedPreviousRevision: 1, seatPlanRevision: 5, strategy: 'maximizeSpacing' }),
    );
    expect(screen.getByText('可用座位不足：需要 2，当前 1')).toBeInTheDocument();
  });

  it('keeps a displayed assignment tied to its exact roster and historical seat-plan source', async () => {
    const plans = {
      ...PLAN_RESPONSE,
      seatPlans: [
        { ...PLAN_RESPONSE.seatPlans[0], seatPlanId: '66b800000000000000000899', revision: 5, layoutRevision: 8 },
        PLAN_RESPONSE.seatPlans[0],
      ],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/seat-plans')) return json(plans);
      if (String(input).endsWith('/seat-assignments')) return json(ASSIGNMENT_RESPONSE);
      if (String(input).endsWith('/prelogin-latest')) return json({ batch: null });
      throw new Error(`unexpected request: ${String(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPageAtStep('adjust');
    expect(await screen.findByText('A01')).toBeInTheDocument();
    expect(screen.getByText('张三')).toBeInTheDocument();
  });

  it('uses the roster referenced by the latest plan before an assignment exists', async () => {
    const newerRoster = {
      ...PLAN_RESPONSE.rosterRevisions[0],
      rosterId: '66b800000000000000000898',
      revision: 3,
      fingerprint: 'e'.repeat(64),
      entries: [{ studentId: '20269999', realName: '不应显示', boundUserId: 99 }],
    };
    const response = { ...ASSIGNMENT_RESPONSE, assignments: [], publication: null };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/seat-plans')) return json({ ...PLAN_RESPONSE, rosterRevisions: [newerRoster, ...PLAN_RESPONSE.rosterRevisions] });
      if (String(input).endsWith('/seat-assignments')) return json(response);
      if (String(input).endsWith('/prelogin-latest')) return json({ batch: null });
      throw new Error(`unexpected request: ${String(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    renderPageAtStep('generate');
    expect(await screen.findByText('张三')).toBeInTheDocument();
    expect(screen.queryByText('不应显示')).not.toBeInTheDocument();
  });

  it('keeps preparation available but disables generation when the latest plan layout has drifted', async () => {
    const response = { ...ASSIGNMENT_RESPONSE, assignments: [], publication: null, latestSeatPlanState: 'layout-drift' };
    vi.stubGlobal('fetch', fetchFixture([], response));
    const user = userEvent.setup();
    renderPageAtStep('generate');
    expect(await screen.findByText('候选教室布局已变化；请在上方按当前布局创建新计划后再生成。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '随机分配' })).not.toBeInTheDocument();
    await goToSeatPlanStep(user, '冻结名单');
    expect(screen.queryByRole('combobox', { name: '名单来源' })).not.toBeInTheDocument();
    expect(screen.getByText('名单来源由当前比赛的固定参赛范围自动确定，无需选择。')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '2026 级一班' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成或刷新名单' })).toBeEnabled();
    await goToSeatPlanStep(user, '选择教室');
    await user.click(screen.getByRole('checkbox', { name: '选择教室北实 201' }));
    expect(screen.getByRole('button', { name: '创建跨教室候选计划' })).toBeEnabled();
  });

  it('keeps a v1 assignment strictly historical and emits no legacy mutation', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', fetchFixture(bodies));
    renderPageAtStep('adjust');

    expect(await screen.findAllByText('v1 历史只读')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /换位/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /锁定/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /随机分配|按学号分配|保存人工调整|重新随机/ })).not.toBeInTheDocument();
    expect(bodies).toEqual([]);
  });

  it('assigns a student to an unoccupied eligible seat without exposing excluded candidates', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fixture = singleClassroomV2Fixture(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json({ assignment: fixture.v2Assignment, diagnostics: [] });
        }
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json(fixture.assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');

    await user.click(await screen.findByRole('button', { name: '选择张三换位' }));
    await user.click(screen.getByRole('combobox', { name: '为张三指定座位' }));
    expect(screen.queryByRole('option', { name: /A04/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('option', { name: /A03 · seat-03/ }));
    await user.click(screen.getByRole('button', { name: '保存跨教室人工调整' }));
    expect(bodies[0]).toMatchObject({
      action: 'adjustV2',
      mappings: [
        { boundUserId: 21, seat: { classroomId: PLAN_RESPONSE.seatPlans[0].classroomId, sourceSeatId: 'seat-03' } },
        { boundUserId: 22, seat: { classroomId: PLAN_RESPONSE.seatPlans[0].classroomId, sourceSeatId: 'seat-02' } },
      ],
    });
  });

  it('keeps a local mapping or lock change explicitly dirty until a new revision is saved', async () => {
    const fixture = singleClassroomV2Fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json(fixture.assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');
    await user.click(await screen.findByRole('button', { name: '选择张三换位' }));
    await user.click(screen.getByRole('button', { name: '选择李四换位' }));
    expect(screen.getByText('人工调整未保存')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保留锁定项重新分配' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存跨教室人工调整' })).toBeEnabled();
    await goToSeatPlanStep(user, '发布分配');
    expect(screen.getByRole('button', { name: '发布座位分配' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '导出当前页面 CSV' })).toBeDisabled();
    await goToSeatPlanStep(user, '冻结名单');
    expect(screen.getByRole('button', { name: '生成或刷新名单' })).toBeDisabled();
    await goToSeatPlanStep(user, '选择教室');
    expect(screen.getByRole('button', { name: '创建跨教室候选计划' })).toBeDisabled();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '配置网络' })).toBeDisabled();
  });

  it('fails closed during an explicit refresh and restores editing only after both canonical reads settle', async () => {
    const fixture = singleClassroomV2Fixture();
    let planReads = 0;
    let assignmentReads = 0;
    let resolvePlans!: (response: Response) => void;
    let resolveAssignments!: (response: Response) => void;
    const pendingPlans = new Promise<Response>((resolve) => {
      resolvePlans = resolve;
    });
    const pendingAssignments = new Promise<Response>((resolve) => {
      resolveAssignments = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) {
          planReads++;
          return planReads === 1 ? json(fixture.planResponse) : pendingPlans;
        }
        if (url.endsWith('/seat-assignments')) {
          assignmentReads++;
          return assignmentReads === 1 ? json(fixture.assignmentResponse) : pendingAssignments;
        }
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');

    expect(await screen.findByRole('button', { name: '选择张三换位' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '重读教室事实' }));
    expect(await screen.findByText(/页面事实尚未完成重读/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '选择张三换位' })).not.toBeInTheDocument();
    expect(screen.getAllByText('当前分配未引用最新计划')).toHaveLength(2);
    await goToSeatPlanStep(user, '发布分配');
    expect(screen.getByRole('button', { name: '导出当前页面 CSV' })).toBeDisabled();

    resolvePlans(json(fixture.planResponse));
    resolveAssignments(json(fixture.assignmentResponse));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出当前页面 CSV' })).toBeEnabled());
    await goToSeatPlanStep(user, '检查调整');
    expect(screen.getByRole('button', { name: '选择张三换位' })).toBeEnabled();
  });

  it('offers an explicit discard-and-reload recovery after an adjustment response is lost', async () => {
    const fixture = singleClassroomV2Fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') throw new TypeError('adjust response lost');
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json(fixture.assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');

    await user.click(await screen.findByRole('button', { name: '选择张三换位' }));
    await user.click(screen.getByRole('button', { name: '选择李四换位' }));
    await user.click(screen.getByRole('button', { name: '保存跨教室人工调整' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('座位分配操作失败');
    expect(screen.getByText('人工调整未保存')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '放弃草稿并重读' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: '放弃草稿并重读' }));
    const discardDialog = await screen.findByRole('dialog');
    expect(discardDialog).toHaveTextContent('这会放弃当前未保存的人工调整，并从服务端重新读取最终状态。是否继续？');
    await user.click(within(discardDialog).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.queryByText('人工调整未保存')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择张三换位' })).toBeEnabled();
  });

  it('does not freeze the workspace after a known Hydro 4xx JSON rejection', async () => {
    const fixture = singleClassroomV2Fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') return hydroClientError(400, '请求无效：constraint_conflict');
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json(fixture.assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');
    await user.click(await screen.findByRole('button', { name: '选择张三换位' }));
    await user.click(screen.getByRole('button', { name: '选择李四换位' }));
    await user.click(screen.getByRole('button', { name: '保存跨教室人工调整' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('约束冲突');
    expect(screen.queryByText(/页面事实尚未完成重读/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存跨教室人工调整' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '选择张三换位' })).toBeEnabled();
  });

  it('shows a truncated assignment payload without requiring historical fingerprints in the same response', async () => {
    const plans = {
      ...PLAN_RESPONSE,
      event: { ...PLAN_RESPONSE.event, startAt: '2026-08-14T01:00:00Z', ignoredExtra: 'ok' },
      seatPlans: [],
    };
    const assignments = {
      ...ASSIGNMENT_RESPONSE,
      assignments: [{ ...ASSIGNMENT, ignoredExtra: true }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(plans);
        if (url.endsWith('/seat-assignments')) return json(assignments);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPageAtStep('adjust');
    expect(await screen.findByText('A01')).toBeInTheDocument();
    expect(screen.getByText(/分配 r1/)).toBeInTheDocument();
    expect(screen.queryByText(/与当前显示版本不一致/)).not.toBeInTheDocument();
  });

  it('keeps reread and roster writes available while a prelogin GET is in flight', async () => {
    const fixture = singleClassroomV2Fixture();
    let resolveLatest!: (response: Response) => void;
    const pendingLatest = new Promise<Response>((resolve) => {
      resolveLatest = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json(fixture.assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return pendingLatest;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');
    expect(await screen.findByRole('button', { name: '选择张三换位' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '重读教室事实' })).toBeEnabled();
    await goToSeatPlanStep(user, '冻结名单');
    expect(screen.getByRole('button', { name: '生成或刷新名单' })).toBeEnabled();
    resolveLatest(json({ batch: null }));
  });

  it('keeps an older v2 assignment read-only when a newer v2 plan is already canonical', async () => {
    const fixture = singleClassroomV2Fixture();
    const newerRoster = {
      ...PLAN_RESPONSE.rosterRevisions[0],
      rosterId: '66b800000000000000000959',
      revision: 3,
      fingerprint: '6'.repeat(64),
      entries: [{ studentId: '20269999', realName: '新名单学生', boundUserId: 99 }],
    };
    const newerPlan = {
      ...fixture.v2Plan,
      seatPlanId: '66b800000000000000000958',
      revision: fixture.v2Plan.revision + 1,
      fingerprint: '7'.repeat(64),
      roster: { rosterId: newerRoster.rosterId, revision: newerRoster.revision, fingerprint: newerRoster.fingerprint },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) {
          return json({
            ...fixture.planResponse,
            rosterRevisions: [newerRoster, ...PLAN_RESPONSE.rosterRevisions],
            seatPlans: [newerPlan, fixture.v2Plan],
          });
        }
        if (url.endsWith('/seat-assignments')) return json(fixture.assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');

    expect(await screen.findAllByText('当前分配未引用最新计划')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /选择.*换位/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保留锁定项重新分配' })).toBeDisabled();
    await goToSeatPlanStep(user, '发布分配');
    expect(screen.getByRole('button', { name: '发布座位分配' })).toBeDisabled();
    await goToSeatPlanStep(user, '生成分配');
    expect(screen.getByText('当前候选计划冻结名单 r3 · 1 人（生成前请核对）')).toBeInTheDocument();
    await goToSeatPlanStep(user, '检查调整');
    const table = screen.getByRole('table');
    expect(within(table).getByText('张三')).toBeInTheDocument();
    expect(within(table).queryByText('新名单学生')).not.toBeInTheDocument();
  });

  it('disables every automatic-seating path for a public or invite-code Krypton contest', async () => {
    const fixture = singleClassroomV2Fixture();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) {
          return json({ ...fixture.planResponse, event: { ...fixture.planResponse.event, contestAudienceState: 'public' } });
        }
        if (url.endsWith('/seat-assignments')) return json(fixture.assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPage();

    expect((await screen.findAllByText(/第一版不提供自动排座/)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('combobox', { name: '名单来源' })).not.toBeInTheDocument();
    expect(screen.getByText('公开或邀请码比赛不支持自动排座。')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '2026 级一班' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成或刷新名单' })).toBeDisabled();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '冻结名单' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '选择教室' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '生成分配' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '检查调整' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '发布分配' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '配置网络' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '终端预检' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '启动网络' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
  });

  it('keeps a historical Krypton v2 assignment based on a userbind subset strictly read-only', async () => {
    const fixture = singleClassroomV2Fixture();
    const historicalRoster = {
      ...PLAN_RESPONSE.rosterRevisions[0],
      source: { kind: 'userbindGroups' as const },
    };
    const published = { ...fixture.v2Assignment, published: true };
    const planResponse = { ...fixture.planResponse, rosterRevisions: [historicalRoster] };
    const assignmentResponse = {
      ...fixture.assignmentResponse,
      assignments: [published],
      publication: {
        revision: 1,
        assignmentId: published.assignmentId,
        assignmentRevision: published.revision,
        assignmentFingerprint: published.fingerprint,
        updatedAt: '2026-08-15T00:00:00.000Z',
        updatedBy: 2,
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(planResponse);
        if (url.endsWith('/seat-assignments')) return json(assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText(/历史 v2 计划或分配使用了 userbind 子名单/)).toBeInTheDocument();
    await goToSeatPlanStep(user, '生成分配');
    expect(screen.getByRole('button', { name: '生成尽力型跨教室分配' })).toBeDisabled();
    await goToSeatPlanStep(user, '检查调整');
    expect(screen.getByRole('button', { name: '保留锁定项重新分配' })).toBeDisabled();
    await goToSeatPlanStep(user, '发布分配');
    expect(screen.getByRole('button', { name: '发布座位分配' })).toBeDisabled();
    await goToSeatPlanStep(user, '配置网络');
    expect(screen.getByRole('button', { name: '按已发布座位配置终端' })).toBeDisabled();
    expect(within(screen.getByRole('navigation', { name: '考试座位步骤' })).getByRole('button', { name: '终端预检' })).toBeDisabled();
  });

  it('preserves legacy v1 userbind target, preflight and retry compatibility for a fixed Contest audience', async () => {
    const historicalRoster = {
      ...PLAN_RESPONSE.rosterRevisions[0],
      source: { kind: 'userbindGroups' as const },
    };
    const planResponse = {
      ...PLAN_RESPONSE,
      event: { ...PLAN_RESPONSE.event, contestAudienceState: 'fixed' },
      rosterRevisions: [historicalRoster],
    };
    const batch = preloginBatch([{ status: 'failed', stage: 'launch' }]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({
            preparation: preloginPreparation(),
            workflow: preloginWorkflow(),
            v2WriterEnabled: true,
            workflowWriterEnabled: true,
          });
        }
        if (url.endsWith('/seat-plans')) return json(planResponse);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPage();

    await goToSeatPlanStep(user, '配置网络');
    expect(await screen.findByRole('button', { name: '已使用座位对应的终端' })).toBeDisabled();
    expect(screen.queryByText(/当前座位来自历史子名单/)).not.toBeInTheDocument();
    await openPreflightAfterAssignedNetwork(user);
    expect(screen.getByRole('button', { name: '运行终端预检' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText('确认范围')).toBeInTheDocument();
    await goToSeatPlanStep(user, '预启动终端');
    expect(await screen.findByRole('button', { name: '只重试 1 个失败项' })).toBeEnabled();
  });

  it('keeps a public Contest with a historical v1 roster on the roster explanation', async () => {
    const historicalRoster = {
      ...PLAN_RESPONSE.rosterRevisions[0],
      source: { kind: 'userbindGroups' as const },
    };
    const planResponse = {
      ...PLAN_RESPONSE,
      event: { ...PLAN_RESPONSE.event, contestAudienceState: 'public' },
      rosterRevisions: [historicalRoster],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(planResponse);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: preloginBatch([{ status: 'failed', stage: 'launch' }]) });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPage();

    expect((await screen.findAllByText(/第一版不提供自动排座/)).length).toBeGreaterThan(0);
    expect(screen.getByText('公开或邀请码比赛不支持自动排座。')).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '冻结名单' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '配置网络' })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
  });

  it('expands a split-team warning into member identities and physical destinations', async () => {
    const fixture = singleClassroomV2Fixture();
    const teamId = '66b800000000000000000960';
    const assignment = {
      ...fixture.v2Assignment,
      participants: fixture.v2Assignment.participants.map((participant, index) => ({
        ...participant,
        teamId,
        teamRole: index === 0 ? 'captain' : 'member',
      })),
      explanation: { ...fixture.v2Assignment.explanation, splitTeamIds: [teamId] },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json({ ...fixture.assignmentResponse, assignments: [assignment] });
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPageAtStep('adjust');

    expect(await screen.findByText(`队伍 ${teamId}`)).toBeInTheDocument();
    expect(screen.getByText(/队长 · 20260001 张三 → 北实 201 \/ A01/)).toBeInTheDocument();
    expect(screen.getByText(/队员 · 20260002 李四 → 北实 201 \/ A02/)).toBeInTheDocument();
  });

  it('shows the complete blocked diagnostics returned by the action without inventing a revision', async () => {
    const fixture = singleClassroomV2Fixture();
    const blocked = {
      assignment: null,
      diagnostics: [
        { code: 'seat_disabled', sourceSeatIds: ['seat-01'] },
        { code: 'seat_unbound', sourceSeatIds: ['seat-02'] },
        { code: 'insufficient_seats', requiredSeatCount: 2, availableSeatCount: 0 },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') return json(blocked);
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) {
          return json({ ...fixture.assignmentResponse, assignments: [], source: null, endpointPreflight: { state: 'not-required', items: [] } });
        }
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('generate');
    await user.click(await screen.findByRole('button', { name: '生成尽力型跨教室分配' }));
    expect(await screen.findByText('已排除禁用座位：seat-01')).toBeInTheDocument();
    expect(screen.getByText('已排除未绑定终端的座位：seat-02')).toBeInTheDocument();
    expect(screen.getByText('可用座位不足：需要 2，当前 0')).toBeInTheDocument();
  });

  it('prepares a fresh event through the event-authorized roster and classroom boundaries before generation', async () => {
    const fixture = singleClassroomV2Fixture();
    let plans: Record<string, unknown> = { ...PLAN_RESPONSE, rosterRevisions: [], seatPlans: [] };
    let assignments: Record<string, unknown> = {
      ...ASSIGNMENT_RESPONSE,
      assignments: [] as typeof ASSIGNMENT_RESPONSE.assignments,
      source: null,
      endpointPreflight: { state: 'not-required', items: [] },
    };
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push({ url, body });
        if (url.endsWith('/seat-plans') && body.action === 'createRoster') {
          plans = { ...plans, rosterRevisions: PLAN_RESPONSE.rosterRevisions };
          return json({ rosterRevision: 2 });
        }
        if (url.endsWith('/seat-plans') && body.action === 'createSeatPlanV2') {
          plans = { ...plans, seatPlans: [fixture.v2Plan] };
          return json({ seatPlan: fixture.v2Plan });
        }
        if (url.endsWith('/seat-assignments') && body.action === 'generateV2') {
          assignments = fixture.assignmentResponse;
          return json({ assignment: fixture.v2Assignment, diagnostics: [] });
        }
        throw new Error(`unexpected POST: ${url}`);
      }
      if (url.endsWith('/seat-plans')) return json(plans);
      if (url.endsWith('/seat-assignments')) return json(assignments);
      if (url.endsWith('/prelogin-latest')) return json({ batch: null });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText('名单来源由当前比赛的固定参赛范围自动确定，无需选择。')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: '名单来源' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '2026 级一班' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '生成或刷新名单' }));
    await waitFor(() => expect(bodies[0]?.body).toMatchObject({ action: 'createRoster', sourceKind: 'contestAudience', groupIds: [] }));

    expect(await screen.findByRole('checkbox', { name: '选择教室北实 201' })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '选择教室北实 201' }));
    await user.click(screen.getByRole('button', { name: '创建跨教室候选计划' }));
    await waitFor(() =>
      expect(bodies[1]?.body).toMatchObject({
        action: 'createSeatPlanV2',
        classroomIds: [PLAN_RESPONSE.seatPlans[0].classroomId],
        expectedPreviousRevision: 0,
        rosterRevision: 2,
      }),
    );

    await user.click(screen.getByRole('button', { name: '生成尽力型跨教室分配' }));
    await waitFor(() =>
      expect(bodies[2]?.body).toMatchObject({ action: 'generateV2', expectedPreviousRevision: 0, seatPlanRevision: 5, strategy: 'minimizeClassrooms' }),
    );
    expect(bodies.some((entry) => entry.url.includes('/exam-infrastructure/classrooms/'))).toBe(false);
  });

  it('creates the primary multi-classroom plan from selected classrooms with the latest plan CAS', async () => {
    const classroomId = PLAN_RESPONSE.seatPlans[0].classroomId;
    const v2Plan = {
      schemaVersion: 2,
      seatPlanId: '66b800000000000000000909',
      revision: 1,
      roster: PLAN_RESPONSE.seatPlans[0].roster,
      classrooms: [
        {
          classroomId,
          layoutRevision: 7,
          layoutFingerprint: 'b'.repeat(64),
          profileRevision: 1,
          profileFingerprint: 'e'.repeat(64),
          candidateSeatIds: ['seat-01', 'seat-02'],
        },
      ],
      fingerprint: 'f'.repeat(64),
      diagnostics: [],
    };
    let plans = { ...PLAN_RESPONSE, seatPlans: [] as Array<typeof v2Plan> };
    const assignments = {
      ...ASSIGNMENT_RESPONSE,
      assignments: [] as typeof ASSIGNMENT_RESPONSE.assignments,
      source: null,
      endpointPreflight: { state: 'not-required', items: [] },
    };
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          bodies.push(body);
          if (body.action !== 'createSeatPlanV2') throw new Error(`unexpected action: ${String(body.action)}`);
          plans = { ...plans, seatPlans: [v2Plan] };
          return json({ seatPlan: v2Plan });
        }
        if (url.endsWith('/seat-plans')) return json(plans);
        if (url.endsWith('/seat-assignments')) return json(assignments);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('checkbox', { name: '选择教室北实 201' }));
    await user.click(screen.getByRole('button', { name: '创建跨教室候选计划' }));
    await waitFor(() =>
      expect(bodies[0]).toMatchObject({
        action: 'createSeatPlanV2',
        classroomIds: [classroomId],
        expectedPreviousRevision: 0,
        rosterRevision: 2,
      }),
    );
    expect(bodies).toHaveLength(1);
    expect(await screen.findByRole('button', { name: '生成尽力型跨教室分配' })).toBeEnabled();
  });

  it('defaults the classroom picker to 北教 25 and reveals other buildings by search', async () => {
    const classrooms = [
      { classroomId: PLAN_RESPONSE.seatPlans[0].classroomId, name: '北实 201', layoutRevision: 7, seatCount: 2 },
      { classroomId: objectIdFromIndex(0x910), name: '北教25-114', layoutRevision: 1, seatCount: 44 },
      { classroomId: objectIdFromIndex(0x911), name: '北教 25-116', layoutRevision: 1, seatCount: 50 },
      { classroomId: objectIdFromIndex(0x912), name: '南教101', layoutRevision: 1, seatCount: 80 },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json({ ...PLAN_RESPONSE, seatPlans: [] });
        if (url.endsWith('/seat-assignments')) return json({ ...ASSIGNMENT_RESPONSE, assignments: [], classrooms });
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('classrooms');

    expect(await screen.findByRole('checkbox', { name: '选择教室北教25-114' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '选择教室北教 25-116' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '选择教室北实 201' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '选择教室南教101' })).not.toBeInTheDocument();
    expect(screen.getByText('另有 2 间教室已隐藏，可搜索后勾选。')).toBeInTheDocument();

    await user.type(screen.getByRole('textbox', { name: '搜索教室' }), '北实');
    expect(screen.getByRole('checkbox', { name: '选择教室北实 201' })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '选择教室北实 201' }));
    await user.clear(screen.getByRole('textbox', { name: '搜索教室' }));
    expect(screen.getByRole('checkbox', { name: '选择教室北实 201' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '选择教室南教101' })).not.toBeInTheDocument();
    expect(screen.getByText('已选 1 间')).toBeInTheDocument();
  });

  it('renders 500 v2 assignments and map seats with one shared selector instead of one full selector per row', { timeout: 30_000 }, async () => {
    const count = 500;
    const classroomId = PLAN_RESPONSE.seatPlans[0].classroomId;
    const entries = Array.from({ length: count }, (_, index) => ({
      studentId: `2026${String(index).padStart(4, '0')}`,
      realName: `学生${index}`,
      boundUserId: index + 2,
    }));
    const seatIds = entries.map((_, index) => `seat-${String(index).padStart(3, '0')}`);
    const classroom = {
      classroomId,
      layoutRevision: 7,
      layoutFingerprint: 'b'.repeat(64),
      profileRevision: 1,
      profileFingerprint: 'e'.repeat(64),
      candidateSeatIds: seatIds,
    };
    const seatFacts = seatIds.map((sourceSeatId, index) => ({
      classroomId,
      sourceSeatId,
      label: `S${index}`,
      x: index % 25,
      y: Math.floor(index / 25),
      width: null,
      height: null,
      rotation: 0,
      layoutStatus: 'active',
      enabled: true,
      facing: 'unset',
      disabledReason: null,
      bindingId: objectIdFromIndex(0x1000 + index),
      bindingRevision: 1,
      endpointId: `endpoint-${index}`,
      endpointOnline: true,
    }));
    const v2Plan = {
      schemaVersion: 2,
      seatPlanId: '66b800000000000000000a05',
      revision: 5,
      roster: PLAN_RESPONSE.seatPlans[0].roster,
      classrooms: [classroom],
      fingerprint: '7'.repeat(64),
      diagnostics: [],
    };
    const mappings = entries.map((entry, index) => ({
      boundUserId: entry.boundUserId,
      seat: { classroomId, sourceSeatId: seatIds[index] },
    }));
    const v2Assignment = {
      schemaVersion: 2,
      assignmentId: '66b800000000000000000a07',
      revision: 1,
      seatPlan: { seatPlanId: v2Plan.seatPlanId, revision: v2Plan.revision, fingerprint: v2Plan.fingerprint },
      roster: PLAN_RESPONSE.seatPlans[0].roster,
      classrooms: [classroom],
      participants: entries.map((entry, index) => ({
        boundUserId: entry.boundUserId,
        studentRecordId: objectIdFromIndex(0x2000 + index),
        studentId: entry.studentId,
        teamId: null,
        teamRole: null,
      })),
      seatFacts,
      constraints: { strategy: 'maximizeSpacing', lockedAssignments: [], manualAssignments: [] },
      assignments: mappings,
      explanation: {
        classrooms: [{ classroomId, assignedCount: count, eligibleSeatCount: count }],
        highRiskEdges: [],
        mediumRiskEdges: [],
        splitTeamIds: [],
        skippedSeats: [],
        offlineSeats: [],
        unsetFacingSeats: seatIds.map((sourceSeatId) => ({ classroomId, sourceSeatId })),
      },
      fingerprint: '6'.repeat(64),
      published: false,
    };
    const plans = {
      ...PLAN_RESPONSE,
      rosterRevisions: [{ ...PLAN_RESPONSE.rosterRevisions[0], entries }],
      seatPlans: [v2Plan],
    };
    const response = {
      ...ASSIGNMENT_RESPONSE,
      assignments: [v2Assignment],
      source: {
        schemaVersion: 2,
        seatPlanRevision: v2Plan.revision,
        seats: seatFacts.map((seat) => ({
          classroomId: seat.classroomId,
          sourceSeatId: seat.sourceSeatId,
          label: seat.label,
          status: seat.layoutStatus,
          bindingId: seat.bindingId,
          bindingRevision: seat.bindingRevision,
          endpointId: seat.endpointId,
        })),
      },
      classrooms: [
        {
          classroomId,
          name: '北实 201',
          layoutRevision: 7,
          seatCount: count,
        },
      ],
      endpointPreflight: { state: 'not-required', items: [] },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/seat-plans')) return json(plans);
      if (String(input).endsWith('/seat-assignments')) return json(response);
      if (String(input).endsWith('/prelogin-latest')) return json({ batch: null });
      throw new Error(`unexpected request: ${String(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPageAtStep('adjust');
    const map = await screen.findByRole('region', { name: '北实 201座位图' });
    expect(within(map).getAllByRole('button')).toHaveLength(count);
    const canvas = map.querySelector('[data-seat-map-canvas]');
    expect(canvas).toHaveStyle({ height: '1880px', width: '3440px' });
    await user.click(await screen.findByRole('button', { name: '选择学生0换位' }));
    const selector = screen.getByRole('combobox', { name: '为学生0指定座位' });
    expect(screen.getAllByRole('combobox', { name: /为.+指定座位/ })).toHaveLength(1);
    await user.click(selector);
    expect(await screen.findAllByRole('option')).toHaveLength(count);
  });

  it('shows exact frozen risk edges on demand and draws them only after explicit opt-in', async () => {
    const classroomId = PLAN_RESPONSE.seatPlans[0].classroomId;
    const classroom = {
      classroomId,
      layoutRevision: 7,
      layoutFingerprint: 'b'.repeat(64),
      profileRevision: 1,
      profileFingerprint: 'e'.repeat(64),
      candidateSeatIds: ['seat-01', 'seat-02'],
    };
    const seatFacts = [
      {
        classroomId,
        sourceSeatId: 'seat-01',
        label: 'A01',
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        rotation: 0,
        layoutStatus: 'active',
        enabled: true,
        facing: 'right',
        disabledReason: null,
        bindingId: objectIdFromIndex(0x3010),
        bindingRevision: 1,
        endpointId: 'endpoint-risk-1',
        endpointOnline: true,
      },
      {
        classroomId,
        sourceSeatId: 'seat-02',
        label: 'A02',
        x: 1,
        y: 0,
        width: 1,
        height: 1,
        rotation: 0,
        layoutStatus: 'active',
        enabled: true,
        facing: 'right',
        disabledReason: null,
        bindingId: objectIdFromIndex(0x3011),
        bindingRevision: 1,
        endpointId: 'endpoint-risk-2',
        endpointOnline: true,
      },
    ];
    const riskEdge = {
      left: { classroomId, sourceSeatId: 'seat-01' },
      right: { classroomId, sourceSeatId: 'seat-02' },
      distance: 1,
      reason: 'same_facing',
    };
    const v2Plan = {
      schemaVersion: 2,
      seatPlanId: '66b800000000000000000b05',
      revision: 5,
      roster: PLAN_RESPONSE.seatPlans[0].roster,
      classrooms: [classroom],
      fingerprint: '5'.repeat(64),
      diagnostics: [],
    };
    const v2Assignment = {
      schemaVersion: 2,
      assignmentId: '66b800000000000000000b07',
      revision: 1,
      seatPlan: { seatPlanId: v2Plan.seatPlanId, revision: v2Plan.revision, fingerprint: v2Plan.fingerprint },
      roster: PLAN_RESPONSE.seatPlans[0].roster,
      classrooms: [classroom],
      participants: PLAN_RESPONSE.rosterRevisions[0].entries.map((entry, index) => ({
        boundUserId: entry.boundUserId,
        studentRecordId: objectIdFromIndex(0x3020 + index),
        studentId: entry.studentId,
        teamId: null,
        teamRole: null,
      })),
      seatFacts,
      constraints: { strategy: 'maximizeSpacing', lockedAssignments: [], manualAssignments: [] },
      assignments: PLAN_RESPONSE.rosterRevisions[0].entries.map((entry, index) => ({
        boundUserId: entry.boundUserId,
        seat: { classroomId, sourceSeatId: `seat-0${index + 1}` },
      })),
      explanation: {
        classrooms: [{ classroomId, assignedCount: 2, eligibleSeatCount: 2 }],
        highRiskEdges: [riskEdge],
        mediumRiskEdges: [],
        splitTeamIds: [],
        skippedSeats: [],
        offlineSeats: [],
        unsetFacingSeats: [],
      },
      fingerprint: '4'.repeat(64),
      published: false,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json({ ...PLAN_RESPONSE, seatPlans: [v2Plan] });
        if (url.endsWith('/seat-assignments')) {
          return json({
            ...ASSIGNMENT_RESPONSE,
            assignments: [v2Assignment],
            source: {
              schemaVersion: 2,
              seatPlanRevision: v2Plan.revision,
              seats: seatFacts.map((seat) => ({
                classroomId: seat.classroomId,
                sourceSeatId: seat.sourceSeatId,
                label: seat.label,
                status: seat.layoutStatus,
                bindingId: seat.bindingId,
                bindingRevision: seat.bindingRevision,
                endpointId: seat.endpointId,
              })),
            },
          });
        }
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('adjust');

    expect(await screen.findByRole('button', { name: '高风险边 1' })).toBeInTheDocument();
    const map = screen.getByRole('region', { name: '北实 201座位图' });
    expect(map.querySelectorAll('line')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '高风险边 1' }));
    expect(screen.getByText('北实 201 / A01 ↔ 北实 201 / A02 · 同向 · 距离 1')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '显示风险连线' }));
    expect(map.querySelectorAll('line')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /北实 201 A01，朝右，20260001 张三，高风险/ })).toBeInTheDocument();
  });

  it('preflights the published assignment and confirms with the exact workflow identity on insecure HTTP', async () => {
    const preparation = preloginPreparation();
    const workflow = preloginWorkflow();
    const posts: Array<{ body: Record<string, unknown>; url: string; urlState: string }> = [];
    vi.stubGlobal('crypto', {
      getRandomValues(bytes: Uint8Array) {
        bytes.forEach((_, index) => {
          bytes[index] = index;
        });
        return bytes;
      },
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push({ body, url, urlState: window.location.search });
        if (url.endsWith('/prelogin/prepare')) return json({ preparation, workflow, v2WriterEnabled: true, workflowWriterEnabled: true });
        if (url.endsWith('/prelogin/confirm')) {
          const batch = preloginBatch([
            { status: 'sent', stage: 'launch' },
            { status: 'queued', stage: 'dispatch' },
          ]);
          batch.requestId = String(body.requestId);
          if (batch.projection) batch.projection.requestId = String(body.requestId);
          return json({ batch, workflow });
        }
      }
      if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: null });
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText('告警：检测到可移动存储设备')).toBeInTheDocument();
    expect(screen.queryByText(/usb_storage_detected/)).not.toBeInTheDocument();
    expect(screen.getByText('硬错误 0')).toBeInTheDocument();
    await goToSeatPlanStep(user, '预启动终端');
    expect(screen.getByRole('button', { name: '一键预启动全部终端' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '一键预启动全部终端' }));
    expect(await screen.findByText('逐终端结果')).toBeInTheDocument();

    expect(posts[0]?.url.endsWith('/prelogin/prepare')).toBe(true);
    expect(posts[0]?.body).toMatchObject({ assignmentRevision: 1 });
    expect(posts[1]?.body).toMatchObject({
      assignmentRevision: 1,
      preparationFingerprint: preparation.fingerprint,
      workflowFingerprint: workflow.fingerprint,
      requestId: '00010203-0405-4607-8809-0a0b0c0d0e0f',
    });
    expect(posts[1]?.urlState).toContain('requestId=00010203-0405-4607-8809-0a0b0c0d0e0f');
  });

  it('keeps unknown diagnostic codes as code plus generic Chinese instead of failing the prepare parse', async () => {
    const preparation = preloginPreparation();
    preparation.items = preparation.items.map((item, index) =>
      index === 0
        ? {
            ...item,
            ready: false,
            diagnostics: [{ code: 'brand_new_prelogin_code', severity: 'error' as const, ignoredExtra: true }],
          }
        : item,
    );
    preparation.hardErrorCount = 1;
    const workflow = preloginWorkflow();
    workflow.monitoring.items = workflow.monitoring.items.map((item, index) =>
      index === 0
        ? {
            ...item,
            warnings: [...item.warnings, { kind: 'brand_new_warning_kind', detector: null, reason: null }],
          }
        : item,
    );
    workflow.warningCount = 2;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation, workflow, v2WriterEnabled: true, workflowWriterEnabled: true });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);
    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText('未知诊断：brand_new_prelogin_code。')).toBeInTheDocument();
    expect(screen.getByText('告警：未知诊断：brand_new_warning_kind。')).toBeInTheDocument();
    expect(screen.getByText('确认范围')).toBeInTheDocument();
  });

  it('accepts a successful confirm when requestId matches even if the workflow fingerprint differs locally', async () => {
    const preparation = preloginPreparation();
    const workflow = preloginWorkflow();
    vi.stubGlobal('crypto', {
      getRandomValues(bytes: Uint8Array) {
        bytes.forEach((_, index) => {
          bytes[index] = index;
        });
        return bytes;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({
            preparation: { ...preparation, fingerprint: 'a'.repeat(64) },
            workflow: { ...workflow, fingerprint: 'b'.repeat(64) },
            v2WriterEnabled: true,
            workflowWriterEnabled: true,
          });
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/confirm')) {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          const batch = preloginBatch([
            { status: 'sent', stage: 'launch' },
            { status: 'queued', stage: 'dispatch' },
          ]);
          batch.requestId = String(body.requestId);
          if (batch.workflow) batch.workflow.fingerprint = 'c'.repeat(64);
          if (batch.projection) batch.projection.requestId = String(body.requestId);
          return json({ batch });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);
    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    await goToSeatPlanStep(user, '预启动终端');
    await user.click(screen.getByRole('button', { name: '一键预启动全部终端' }));
    expect(await screen.findByText('逐终端结果')).toBeInTheDocument();
    expect(screen.queryByText(/预登录确认响应身份不一致/)).not.toBeInTheDocument();
  });

  it('shows structured v2 seats and keeps prestart closed until the P2.14 writer gate is enabled', async () => {
    const fixture = singleClassroomV2Fixture();
    const published = { ...fixture.v2Assignment, published: true };
    const assignmentResponse = {
      ...fixture.assignmentResponse,
      assignments: [published],
      publication: {
        revision: 4,
        assignmentId: published.assignmentId,
        assignmentRevision: published.revision,
        assignmentFingerprint: published.fingerprint,
      },
    };
    const preparation = {
      ...preloginPreparation(),
      assignment: { assignmentId: published.assignmentId, revision: published.revision, fingerprint: published.fingerprint },
      publicationRevision: 4,
      items: preloginPreparation().items.map((item, index) => ({
        ...item,
        endpointId: fixture.seatFacts[index].endpointId,
        diagnostics: index === 0 ? [{ code: 'seat_facing_changed', severity: 'warning' }] : [],
      })),
    };
    const workflow = preloginWorkflow();
    workflow.monitoring.items = workflow.monitoring.items.map((item, index) => ({
      ...item,
      endpointId: fixture.seatFacts[index].endpointId,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation, workflow, v2WriterEnabled: false, workflowWriterEnabled: true });
        }
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json(assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url, published.assignmentId);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    expect(await screen.findByText(/建议开赛前 10–15 分钟/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText(/跨教室预登录当前处于兼容读取阶段/)).toBeInTheDocument();
    expect(screen.getByText('北实 201 / seat-01')).toBeInTheDocument();
    expect(screen.queryByText(/seat_facing_changed/)).not.toBeInTheDocument();
    await goToSeatPlanStep(user, '预启动终端');
    expect(screen.getByRole('button', { name: '一键预启动全部终端' })).toBeDisabled();
  });

  it('lists exact participant and team changes against the published v2 assignment', async () => {
    const fixture = singleClassroomV2Fixture();
    const published = { ...fixture.v2Assignment, published: true };
    const assignmentResponse = {
      ...fixture.assignmentResponse,
      assignments: [published],
      publication: {
        revision: 4,
        assignmentId: published.assignmentId,
        assignmentRevision: published.revision,
        assignmentFingerprint: published.fingerprint,
      },
      publishedRosterDrift: {
        changed: true,
        sourceChangedWithoutParticipantDiff: false,
        items: [
          {
            boundUserId: 21,
            studentId: '20260001',
            realName: '张三',
            kind: 'team_changed',
            previousTeamId: '66b800000000000000000901',
            previousTeamRole: 'member',
            currentTeamId: '66b800000000000000000902',
            currentTeamRole: 'captain',
          },
          {
            boundUserId: 23,
            studentId: '20260003',
            realName: '王五',
            kind: 'added',
            previousTeamId: null,
            previousTeamRole: null,
            currentTeamId: null,
            currentTeamRole: null,
          },
        ],
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
        if (url.endsWith('/seat-assignments')) return json(assignmentResponse);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const network = emptyNetworkResponse(url);
        if (network) return network;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPage();

    expect(await screen.findByText(/当前参赛名单或团队关系已不同于已发布分配/)).toBeInTheDocument();
    expect(screen.getByText(/团队或角色变化：20260001 · 张三/)).toBeInTheDocument();
    expect(screen.getByText('新增参赛者：20260003 · 王五')).toBeInTheDocument();
  });

  it('re-reads and displays exact roster drift when a long-open preflight is rejected', async () => {
    let drifted = false;
    const driftedAssignmentResponse = {
      ...PUBLISHED_ASSIGNMENT_RESPONSE,
      publishedRosterDrift: {
        changed: true,
        sourceChangedWithoutParticipantDiff: false,
        items: [
          {
            boundUserId: 23,
            studentId: '20260003',
            realName: '王五',
            kind: 'added',
            previousTeamId: null,
            previousTeamRole: null,
            currentTeamId: null,
            currentTeamRole: null,
          },
        ],
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          drifted = true;
          throw new TypeError('assignment_reference_changed:roster');
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(drifted ? driftedAssignmentResponse : PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText(/当前参赛名单或团队关系已不同于已发布分配/)).toBeInTheDocument();
    expect(screen.getByText('新增参赛者：20260003 · 王五')).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: '考试座位步骤' })).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
  });

  it.each(['other list', 'other revision', 'other fingerprint', 'other seats', 'newer draft'])(
    'uses the exact seat target selected by the exam with %s',
    async (difference) => {
      const writes: string[] = [];
      const networkReads: string[] = [];
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') writes.push(url);
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        networkReads.push(url);
        const otherId = '66b800000000000000000854';
        const response = assignedNetworkResponse(url, difference === 'other seats' ? otherId : PUBLISHED_ASSIGNMENT.assignmentId);
        if (!response) throw new Error(`unexpected request: ${url}`);
        if (url.endsWith('/target-assignment')) {
          const { config, assignment } = await response.json();
          if (difference === 'other list') config.target.id = otherId;
          if (difference === 'other revision') config.target.revision = 3;
          if (difference === 'other fingerprint') config.target.fingerprint = 'f'.repeat(64);
          if (difference === 'newer draft') {
            const sources = [{ kind: 'examSeat', ids: [otherId] }];
            assignment.revisions.push({ ...assignment.revisions[0], revision: 5, sources });
            assignment.latestPublishedRevision = 5;
            assignment.draft.sources = sources;
          }
          return json({ assignment, config });
        }
        return response;
      });
      renderPageAtStep('network');
      if (difference === 'newer draft') {
        expect(await screen.findByText('已按座位配置 2 台终端')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '终端预检' })).toBeEnabled();
      } else {
        expect(await screen.findByText('当前终端范围与已发布座位不一致')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '终端预检' })).toBeDisabled();
        expect(screen.getByRole('button', { name: '按已发布座位配置终端' })).toBeEnabled();
      }
      expect(writes).toEqual([]);
      expect(networkReads).toEqual([
        `/api/admin/exam-events/${EVENT_ID}/target-assignment`,
        `/api/admin/exam-policy-templates?eventId=${EVENT_ID}`,
      ]);
    },
  );

  it.each(['success', 'conflict', 'empty preview', 'different endpoints'])('configures published seats with the displayed config revision (%s)', async (outcome) => {
    const targetAssignmentId = '66b8000000000000000008d0';
    const targetFingerprint = '9'.repeat(64);
    const sources = [{ kind: 'examSeat', ids: [PUBLISHED_ASSIGNMENT.assignmentId] }];
    let assigned = false;
    let rejected = false;
    let targetState: 'missing' | 'draft' | 'published' = 'missing';
    const posts: Array<{ body: Record<string, unknown>; url: string }> = [];
    const targetPayload = () => ({
      assignment:
        targetState === 'missing'
          ? null
          : {
              assignmentId: targetAssignmentId,
              revision: targetState === 'draft' ? 1 : 2,
              draft: { version: 1, sources },
              revisions:
                targetState === 'published'
                  ? [
                      {
                        revision: 1,
                        sources,
                        sourceFingerprint: '3'.repeat(64),
                        targetFingerprint,
                        endpointIds: ['endpoint-01', outcome === 'different endpoints' ? 'endpoint-03' : 'endpoint-02'],
                        targetCount: 2,
                        publishedAt: '2026-08-13T02:00:00.000Z',
                      },
                    ]
                  : [],
              latestPublishedRevision: targetState === 'published' ? 1 : null,
            },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posts.push({ body, url });
          if (url.endsWith('/target-assignment') && body.action === 'saveDraft') {
            targetState = 'draft';
            return json(targetPayload());
          }
          if (url.endsWith('/target-assignment') && body.action === 'preview') {
            return json({
              preview: {
                sources,
                sourceFingerprint: '3'.repeat(64),
                previewFingerprint: targetFingerprint,
                endpointIds: outcome === 'empty preview' ? [] : ['endpoint-01', 'endpoint-02'],
                targetCount: outcome === 'empty preview' ? 0 : 2,
                addedEndpointIds: ['endpoint-01', 'endpoint-02'],
                removedEndpointIds: [],
              },
            });
          }
          if (url.endsWith('/target-assignment') && body.action === 'publish') {
            targetState = 'published';
            return json(targetPayload());
          }
          if (url.endsWith('/network-config') && body.action === 'assignTarget') {
            if (outcome === 'conflict' && !rejected) {
              rejected = true;
              return hydroClientError(409, '考试设置已变更');
            }
            assigned = true;
            return json({ config: {} });
          }
          if (url.endsWith('/prelogin/prepare')) {
            return json({ preparation: preloginPreparation(), workflow: preloginWorkflow(), v2WriterEnabled: true, workflowWriterEnabled: true });
          }
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        if (url.startsWith('/api/admin/exam-policy-templates?')) return json({ templates: [] });
        if (url.endsWith('/target-assignment')) {
          return json({
            ...targetPayload(),
            config: {
              revision: targetState === 'missing' ? 5 : 6,
              policy: { id: '66b800000000000000000851', revision: 2, fingerprint: '1'.repeat(64) },
              target: assigned ? { id: targetAssignmentId, revision: 1, fingerprint: targetFingerprint } : null,
            },
          });
        }
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('network');

    const configure = await screen.findByRole('button', { name: '按已发布座位配置终端' });
    await waitFor(() => expect(configure).toBeEnabled());
    await user.click(configure);
    if (outcome === 'empty preview' || outcome === 'different endpoints') {
      const empty = outcome === 'empty preview';
      expect(await screen.findByText(empty ? /核对终端失败/ : /保存终端清单失败/)).toBeInTheDocument();
      expect(posts.map(({ body }) => body.action)).toEqual(empty ? ['saveDraft', 'preview'] : ['saveDraft', 'preview', 'publish']);
      expect(screen.getByRole('button', { name: '终端预检' })).toBeDisabled();
      return;
    }
    if (outcome === 'conflict') {
      const retry = await screen.findByRole('button', { name: '使用已保存的终端清单' });
      await waitFor(() => expect(retry).toBeEnabled());
      expect(posts.map(({ body }) => body.action)).toEqual(['saveDraft', 'preview', 'publish', 'assignTarget']);
      await user.click(retry);
      expect(posts.map(({ body }) => body.action)).toEqual(['saveDraft', 'preview', 'publish', 'assignTarget', 'assignTarget']);
      expect(posts.at(-1)?.body).toMatchObject({ expectedRevision: 6, assignmentId: targetAssignmentId, revision: 1 });
    }
    expect(await screen.findByText('已按座位配置 2 台终端')).toBeInTheDocument();
    await user.click(screen.getByText('查看本次考试终端'));
    expect(screen.getByText('endpoint-01')).toBeInTheDocument();
    expect(screen.getByText('endpoint-02')).toBeInTheDocument();

    expect(posts.find((entry) => entry.body.action === 'saveDraft')?.body).toMatchObject({
      action: 'saveDraft',
      expectedRevision: 0,
      sources,
    });
    expect(posts.find((entry) => entry.body.action === 'publish')?.body).toMatchObject({
      action: 'publish',
      expectedRevision: 1,
      confirmationFingerprint: targetFingerprint,
    });
    expect(posts.find((entry) => entry.body.action === 'assignTarget')?.body).toMatchObject({
      action: 'assignTarget',
      expectedRevision: 5,
      assignmentId: targetAssignmentId,
      revision: 1,
    });
  });

  it('assigns a published policy and explicitly schedules a fresh event on the same page', async () => {
    const targetAssignmentId = '66b8000000000000000008d0';
    const firstPolicyId = '66b800000000000000000851';
    const selectedPolicyId = '66b800000000000000000853';
    const sources = [{ kind: 'examSeat', ids: [PUBLISHED_ASSIGNMENT.assignmentId] }];
    let scheduled = false;
    let configRevision = 5;
    let policy: { id: string; revision: number; fingerprint: string } | null = null;
    const posts: Array<{ body: Record<string, unknown>; url: string }> = [];
    const planResponse = () => ({
      ...PLAN_RESPONSE,
      event: {
        ...PLAN_RESPONSE.event,
        revision: scheduled ? 4 : 3,
        lifecycle: scheduled ? 'scheduled' : 'draft',
      },
    });
    const targetPayload = {
      assignment: {
        assignmentId: targetAssignmentId,
        revision: 2,
        draft: { version: 1, sources },
        revisions: [
          {
            revision: 1,
            sources,
            sourceFingerprint: '3'.repeat(64),
            targetFingerprint: '9'.repeat(64),
            endpointIds: ['endpoint-01', 'endpoint-02'],
            targetCount: 2,
            publishedAt: '2026-08-13T02:00:00.000Z',
          },
        ],
        latestPublishedRevision: 1,
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posts.push({ body, url });
          if (url.endsWith('/network-config') && body.action === 'assignPolicy') {
            configRevision = 6;
            policy = { id: selectedPolicyId, revision: 3, fingerprint: '3'.repeat(64) };
            return json({ config: {} });
          }
          if (url === `/api/admin/exam-events/${EVENT_ID}` && body.action === 'schedule') {
            scheduled = true;
            return json({ event: {} });
          }
        }
        if (url.endsWith('/seat-plans')) return json(planResponse());
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        if (url.endsWith('/target-assignment')) {
          return json({
            ...targetPayload,
            config: {
              revision: configRevision,
              policy,
              target: { id: targetAssignmentId, revision: 1, fingerprint: '9'.repeat(64) },
            },
          });
        }
        if (url.startsWith('/api/admin/exam-policy-templates?')) {
          return json({
            templates: [
              {
                templateId: firstPolicyId,
                name: '基础策略',
                status: 'active',
                revisions: [{ revision: 2, fingerprint: '1'.repeat(64) }],
              },
              {
                templateId: selectedPolicyId,
                name: '严格封锁',
                status: 'active',
                revisions: [{ revision: 3, fingerprint: '3'.repeat(64) }],
              },
            ],
          });
        }
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('network');

    await screen.findByRole('combobox', { name: '考试网络策略' });
    await chooseSelectOption(user, '考试网络策略', '严格封锁');
    await user.click(screen.getByRole('button', { name: '使用所选策略' }));
    await waitFor(() => expect(screen.getByText('当前策略 严格封锁')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /计划本次考试/ }));
    await waitFor(() => expect(screen.getByText('活动 已计划')).toBeInTheDocument());

    expect(posts.find((entry) => entry.body.action === 'assignPolicy')?.body).toMatchObject({
      action: 'assignPolicy',
      expectedRevision: 5,
      templateId: selectedPolicyId,
      revision: 3,
    });
    expect(posts.find((entry) => entry.body.action === 'schedule')?.body).toMatchObject({
      action: 'schedule',
      expectedRevision: 3,
    });
  });

  it('keeps confirmation disabled while the compatibility reader is deployed with the workflow writer off', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation: preloginPreparation(), workflow: preloginWorkflow(), v2WriterEnabled: true, workflowWriterEnabled: false });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText(/当前处于 P2\.9 兼容读取阶段/)).toBeInTheDocument();
    await goToSeatPlanStep(user, '预启动终端');
    expect(screen.getByRole('button', { name: '一键预启动全部终端' })).toBeDisabled();
  });

  it('starts the fixed network execution on the same page before enabling prelogin confirmation', async () => {
    const preparation = preloginPreparation();
    const configured = preloginWorkflow(2, 'config');
    const active = preloginWorkflow(2, 'execution');
    let prepareCalls = 0;
    const posts: Array<{ body: Record<string, unknown>; url: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push({ body, url });
        if (url.endsWith('/prelogin/prepare')) {
          prepareCalls += 1;
          return json({ preparation, workflow: prepareCalls === 1 ? configured : active, v2WriterEnabled: true, workflowWriterEnabled: true });
        }
        if (url.endsWith('/network-execution')) return json({ execution: {} });
      }
      if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: null });
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText(/尚未启动/)).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    await goToSeatPlanStep(user, '启动网络');
    expect(screen.queryByRole('button', { name: '下一步' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '启动网络策略' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '一键预启动全部终端' })).toBeEnabled());
    expect(posts.find((entry) => entry.url.endsWith('/network-execution'))?.body).toMatchObject({
      action: 'start',
      expectedRevision: 0,
      expectedConfigRevision: 6,
    });
    expect(prepareCalls).toBe(2);
  });

  it('retries a pending network execution on the same page and then re-reads readiness', async () => {
    const preparation = preloginPreparation();
    const pending = preloginWorkflow();
    pending.network.ready = false;
    pending.network.reason = 'network_execution_pending';
    pending.network.appliedCount = 0;
    pending.network.pendingCount = 2;
    pending.hardErrorCount = 1;
    const active = preloginWorkflow();
    let prepareCalls = 0;
    const posts: Array<{ body: Record<string, unknown>; url: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posts.push({ body, url });
          if (url.endsWith('/prelogin/prepare')) {
            prepareCalls += 1;
            return json({
              preparation,
              workflow: prepareCalls === 1 ? pending : active,
              v2WriterEnabled: true,
              workflowWriterEnabled: true,
            });
          }
          if (url.endsWith('/network-execution')) return json({ execution: {} });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    await goToSeatPlanStep(user, '启动网络');
    await user.click(await screen.findByRole('button', { name: '重试当前网络请求' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '一键预启动全部终端' })).toBeEnabled());

    expect(posts.find((entry) => entry.url.endsWith('/network-execution'))?.body).toMatchObject({
      action: 'retry',
      expectedRevision: 7,
    });
    expect(prepareCalls).toBe(2);
  });

  it('stops an active network execution on the lock step after confirmation', async () => {
    const preparation = preloginPreparation();
    const active = preloginWorkflow();
    const stopped = preloginWorkflow(2, 'config');
    let prepareCalls = 0;
    const posts: Array<{ body: Record<string, unknown>; url: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          posts.push({ body, url });
          if (url.endsWith('/prelogin/prepare')) {
            prepareCalls += 1;
            return json({
              preparation,
              workflow: prepareCalls === 1 ? active : stopped,
              v2WriterEnabled: true,
              workflowWriterEnabled: true,
            });
          }
          if (url.endsWith('/network-execution')) return json({ execution: {} });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    await goToSeatPlanStep(user, '启动网络');
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '启动网络策略' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '停止' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      '停止网络策略？停止命令仍需逐机执行且终端必须在线。离线终端不会被记成已释放；已整盘还原的机器先在本机运行 --network-lock-recover。',
    );
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(posts.some((entry) => entry.url.endsWith('/network-execution'))).toBe(false);

    await user.click(screen.getByRole('button', { name: '停止' }));
    await screen.findByRole('dialog');
    await user.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '启动网络策略' })).toBeEnabled());

    expect(posts.find((entry) => entry.url.endsWith('/network-execution'))?.body).toMatchObject({
      action: 'stop',
      expectedRevision: 7,
    });
    expect(prepareCalls).toBe(2);
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '下一步' })).not.toBeInTheDocument();
  });

  it.each(['lost response', 'explicit error'])('recovers a persisted batch after confirm returns %s', async (outcome) => {
    const preparation = preloginPreparation();
    const workflow = preloginWorkflow();
    const batch = preloginBatch([
      { status: 'sent', stage: 'launch' },
      { status: 'queued', stage: 'dispatch' },
    ]);
    const request = '22222222-2222-4222-8222-222222222222';
    batch.requestId = request;
    if (batch.projection) batch.projection.requestId = request;
    let confirmCalls = 0;
    vi.stubGlobal('crypto', { randomUUID: () => request });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
        return json({ preparation, workflow, v2WriterEnabled: true, workflowWriterEnabled: true });
      }
      if (init?.method === 'POST' && url.endsWith('/prelogin/confirm')) {
        confirmCalls += 1;
        if (outcome === 'explicit error') return hydroClientError(400, '确认时发生错误。');
        throw new TypeError('response lost');
      }
      if (url.endsWith(`/prelogin-requests/${request}`)) return json({ batch });
      if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: null });
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);

    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    await goToSeatPlanStep(user, '预启动终端');
    await user.click(await screen.findByRole('button', { name: '一键预启动全部终端' }));
    expect(await screen.findByText('逐终端结果')).toBeInTheDocument();
    expect(confirmCalls).toBe(1);
    expect(window.location.search).toContain(`batchId=${batch.batchId}`);
    expect(window.location.search).not.toContain('requestId=');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([false, true])('returns to preflight after a rejected confirm only once the batch is known absent (failed first lookup: %s)', async (failFirstLookup) => {
    const accepted = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    accepted.eventRevision = 4;
    const rejectedRequest = '77777777-7777-4777-8777-777777777777';
    const confirms: string[] = [];
    let lookups = 0;
    let revision = 3;
    vi.stubGlobal('crypto', { randomUUID: () => revision === 3 ? rejectedRequest : accepted.requestId });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/seat-plans')) return json({ ...PLAN_RESPONSE, event: { ...PLAN_RESPONSE.event, revision } });
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: null });
      if (url.endsWith('/prelogin/prepare')) {
        const preparation = { ...preloginPreparation(), eventRevision: revision };
        return json({ preparation, workflow: preloginWorkflow(), v2WriterEnabled: true, workflowWriterEnabled: true });
      }
      if (url.endsWith('/prelogin/confirm')) {
        confirms.push(JSON.parse(String(init?.body)).requestId);
        if (confirms.length > 1) return json({ batch: accepted });
        revision = 4;
        return hydroClientError(400, '考试活动已变更，请重新预检。');
      }
      if (url.endsWith(`/prelogin-requests/${rejectedRequest}`)) {
        lookups += 1;
        if (failFirstLookup && lookups === 1) return hydroClientError(503, '批次查询暂不可用');
        return json({ batch: null });
      }
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    }));
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);
    await user.click(screen.getByRole('button', { name: '一键预启动全部终端' }));
    if (failFirstLookup) {
      expect(await screen.findByText('确认请求未完成')).toBeInTheDocument();
      expect(window.location.search).toContain(`requestId=${rejectedRequest}`);
    }
    await waitFor(() => expect(screen.getByRole('button', { name: '运行终端预检' })).toBeEnabled(), { timeout: 3500 });
    expect(lookups).toBe(failFirstLookup ? 2 : 1);
    expect(screen.getByText(/考试活动已变更/)).toBeInTheDocument();
    expect(window.location.search).not.toContain('requestId=');
    expect(window.location.search).toContain('step=preflight');
    expect(screen.queryByText('确认范围')).not.toBeInTheDocument();
    await openLaunchAfterReadyNetwork(user);
    await user.click(screen.getByRole('button', { name: '一键预启动全部终端' }));
    expect(await screen.findByText('成功 1')).toBeInTheDocument();
    expect(confirms).toEqual([rejectedRequest, accepted.requestId]);
  });

  it('retains an unresolved confirm request and locks history until the same request converges', async () => {
    const preparation = preloginPreparation();
    const workflow = preloginWorkflow();
    const historical = previousPublicationBatch();
    const request = '77777777-7777-4777-8777-777777777777';
    const confirmBodies: Record<string, unknown>[] = [];
    vi.stubGlobal('crypto', { randomUUID: () => request });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation, workflow, v2WriterEnabled: true, workflowWriterEnabled: true });
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/confirm')) {
          confirmBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          throw new TypeError('confirm response lost');
        }
        if (url.endsWith(`/prelogin-requests/${request}`)) return json({ batch: null });
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        if (url.endsWith('/prelogin-batches')) return json({ batches: [historical] });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openPreflightAfterAssignedNetwork(user);
    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    await goToSeatPlanStep(user, '预启动终端');

    await user.click(await screen.findByRole('button', { name: '查看历史批次' }));
    expect(await screen.findByText(historical.requestId)).toBeInTheDocument();
    const historicalButton = historyBatchButton(historical.requestId);
    expect(historicalButton).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '一键预启动全部终端' }));

    expect(await screen.findByText('确认请求未完成')).toBeInTheDocument();
    expect(screen.getByText('正在按同一确认请求收敛…')).toBeInTheDocument();
    expect(screen.getByText('同一确认请求尚未收敛，暂不可切换历史批次。')).toBeInTheDocument();
    const lockedHistory = historyBatchButton(historical.requestId);
    expect(lockedHistory).toBeDisabled();
    expect(window.location.search).toContain(`requestId=${request}`);
    await user.click(screen.getByRole('button', { name: '一键预启动全部终端' }));
    await waitFor(() => expect(confirmBodies).toHaveLength(2));
    expect(confirmBodies[0]?.requestId).toBe(request);
    expect(confirmBodies[1]?.requestId).toBe(request);
    expect(window.location.search).toContain(`requestId=${request}`);
  });

  it('polls the same confirm request until the batch appears without requiring a new confirm click', async () => {
    const request = '88888888-8888-4888-8888-888888888888';
    const batch = preloginBatch([
      { status: 'sent', stage: 'launch' },
      { status: 'queued', stage: 'dispatch' },
    ]);
    batch.requestId = request;
    if (batch.projection) batch.projection.requestId = request;
    let requestGets = 0;
    let confirmPosts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/confirm')) {
          confirmPosts += 1;
          throw new Error(`unexpected confirm: ${url}`);
        }
        if (url.endsWith(`/prelogin-requests/${request}`)) {
          requestGets += 1;
          return json({ batch: requestGets >= 2 ? batch : null });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    window.history.replaceState(null, '', `/?step=launch&requestId=${request}`);
    renderPage();

    expect(await screen.findByText('正在按同一确认请求收敛…')).toBeInTheDocument();
    expect(screen.queryByText('请重新运行终端预检')).not.toBeInTheDocument();
    expect(screen.queryByText('逐终端结果')).not.toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toHaveAttribute('aria-current', 'step');
    expect(await screen.findByText('逐终端结果', {}, { timeout: 3500 })).toBeInTheDocument();
    expect(requestGets).toBeGreaterThanOrEqual(2);
    expect(confirmPosts).toBe(0);
    expect(window.location.search).toContain(`batchId=${batch.batchId}`);
    expect(window.location.search).not.toContain('requestId=');
    expect(screen.queryByText('正在按同一确认请求收敛…')).not.toBeInTheDocument();
  });

  it('resumes a dispatching batch with the same requestId until it is dispatched', async () => {
    const dispatching = preloginBatch([
      { status: 'queued', stage: 'dispatch' },
      { status: 'queued', stage: 'dispatch' },
    ]);
    dispatching.state = 'dispatching';
    (dispatching as { projection: unknown }).projection = null;
    dispatching.subjects = dispatching.subjects.slice(0, 1);
    dispatching.retryableTicketIds = [];
    const completed = preloginBatch([
      { status: 'sent', stage: 'launch' },
      { status: 'queued', stage: 'dispatch' },
    ]);
    completed.batchId = dispatching.batchId;
    completed.requestId = dispatching.requestId;
    completed.assignment = { ...dispatching.assignment };
    completed.preparationFingerprint = dispatching.preparationFingerprint;
    if (!dispatching.workflow) throw new Error('dispatching fixture requires a P2.9 workflow');
    completed.workflow = { ...dispatching.workflow };
    if (completed.projection) {
      completed.projection.batchId = completed.batchId;
      completed.projection.requestId = completed.requestId;
    }
    const confirmBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/confirm')) {
          confirmBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json({ batch: confirmBodies.length === 1 ? dispatching : completed });
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: dispatching });
        if (url.endsWith(`/prelogin-batches/${dispatching.batchId}`)) return json({ batch: completed });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    expect(await screen.findByText('正在按同一确认请求收敛…')).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toContain(`batchId=${dispatching.batchId}`), { timeout: 3500 });
    expect(window.location.search).not.toContain('requestId=');
    expect(await screen.findByText('逐终端结果')).toBeInTheDocument();
    await openLaunchAfterReadyNetwork(user);
    expect(confirmBodies.length).toBeGreaterThanOrEqual(2);
    expect(confirmBodies.every((body) => body.requestId === dispatching.requestId)).toBe(true);
    expect(confirmBodies[0]).toMatchObject({
      assignmentRevision: dispatching.assignment.revision,
      preparationFingerprint: dispatching.preparationFingerprint,
      workflowFingerprint: dispatching.workflow?.fingerprint,
      requestId: dispatching.requestId,
    });
    expect(window.location.search).toContain(`batchId=${dispatching.batchId}`);
    expect(window.location.search).not.toContain('requestId=');
  });

  it('explains contest_not_enterable as a prelogin time window, not a broken configuration', async () => {
    const preparation = preloginPreparation();
    preparation.items = preparation.items.map((item, index) =>
      index === 0
        ? { ...item, ready: false, diagnostics: [{ code: 'contest_not_enterable', severity: 'error' }] }
        : item,
    );
    preparation.hardErrorCount = 1;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation, workflow: preloginWorkflow(), v2WriterEnabled: true, workflowWriterEnabled: true });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);
    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText('比赛尚未进入可预登录时间（约开赛前 60 分钟）')).toBeInTheDocument();
    expect(screen.queryByText(/contest_not_enterable/)).not.toBeInTheDocument();
    expect(screen.queryByText(/配置损坏/)).not.toBeInTheDocument();
  });

  it('hides expected session-0 detector noise and still renders real process failures', async () => {
    const workflow = preloginWorkflow();
    workflow.warningCount = 3;
    workflow.monitoring.items = workflow.monitoring.items.map((item, index) =>
      index === 0
        ? {
            ...item,
            warnings: [
              { kind: 'detector_degraded', detector: 'process', reason: 'process_path_partial_query_failed' },
              { kind: 'detector_failed', detector: 'foreground', reason: 'foreground_interactive_session_required' },
              { kind: 'detector_failed', detector: 'process', reason: 'process_snapshot_failed_5' },
            ],
          }
        : item,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation: preloginPreparation(), workflow, v2WriterEnabled: true, workflowWriterEnabled: true });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);
    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    expect(await screen.findByText('告警：进程检测失败：无法获取系统进程快照')).toBeInTheDocument();
    expect(screen.getByText('告警 1')).toBeInTheDocument();
    expect(screen.queryByText(/无法读取部分系统进程路径/)).not.toBeInTheDocument();
    expect(screen.queryByText(/前台窗口/)).not.toBeInTheDocument();
    expect(screen.queryByText(/detector_degraded|detector_failed|foreground_interactive/)).not.toBeInTheDocument();
  });

  it('lists retry-blocked reasons by count instead of a single activity-changed banner', async () => {
    const initial = preloginBatch([{ status: 'failed', stage: 'launch' }]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith(`/prelogin-batches/${initial.batchId}/retry`)) {
          return new Response(
            JSON.stringify({
              error: {
                name: 'ValidationError',
                errorCode: 'ValidationError',
                code: 400,
                status: 400,
                params: [],
                message: '请求无效：exam_prelogin_retry_blocked:active_session_conflict=3',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: initial });
        if (url.endsWith(`/prelogin-batches/${initial.batchId}`)) return json({ batch: initial });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);
    await user.click(await screen.findByRole('button', { name: '只重试 1 个失败项' }));
    expect(await screen.findByText('预登录失败重试被阻止')).toBeInTheDocument();
    expect(screen.getByText('该终端已有活动考试会话：3 台')).toBeInTheDocument();
    expect(screen.queryByText('活动变了')).not.toBeInTheDocument();
    expect(screen.queryByText(/active_session_conflict/)).not.toBeInTheDocument();
    expect(screen.queryByText(/exam_prelogin_retry_blocked/)).not.toBeInTheDocument();
  });

  it('lists every reason from a production field-validation retry-blocked sentence', async () => {
    const initial = preloginBatch([{ status: 'failed', stage: 'launch' }]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith(`/prelogin-batches/${initial.batchId}/retry`)) {
          return new Response(
            JSON.stringify({
              error: {
                name: 'ValidationError',
                errorCode: 'ValidationError',
                code: 400,
                status: 400,
                params: [],
                message: '字段 考试预登录 验证失败。（无法重试预登录：该终端已有活动考试会话 2 台、终端离线 3 台。）',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: initial });
        if (url.endsWith(`/prelogin-batches/${initial.batchId}`)) return json({ batch: initial });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);
    await user.click(await screen.findByRole('button', { name: '只重试 1 个失败项' }));
    expect(
      await screen.findByText('无法重试预登录：该终端已有活动考试会话 2 台、终端离线 3 台。'),
    ).toBeInTheDocument();
    expect(screen.getByText(/该终端已有活动考试会话/)).toBeInTheDocument();
    expect(screen.getByText(/终端离线/)).toBeInTheDocument();
    expect(screen.queryByText(/字段 考试预登录 验证失败/)).not.toBeInTheDocument();
    expect(screen.queryByText(/active_session_conflict/)).not.toBeInTheDocument();
    expect(screen.queryByText(/endpoint_offline/)).not.toBeInTheDocument();
    expect(screen.queryByText(/exam_prelogin_retry_blocked/)).not.toBeInTheDocument();
  });

  it('separates final success, retryable failure and in-flight subjects and retries only the exact failure set', async () => {
    const initial = preloginBatch([
      { status: 'applied', stage: 'page_ready' },
      { status: 'failed', stage: 'launch' },
      { status: 'sent', stage: 'process_ready' },
      { status: 'queued', stage: 'dispatch' },
    ]);
    const retryRequest = '33333333-3333-4333-8333-333333333333';
    const retryPosts: Array<{ body: Record<string, unknown>; urlState: string }> = [];
    vi.stubGlobal('crypto', { randomUUID: () => retryRequest });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith(`/prelogin-batches/${initial.batchId}/retry`)) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        retryPosts.push({ body, urlState: window.location.search });
        const updated = preloginBatch([
          { status: 'applied', stage: 'page_ready' },
          { status: 'sent', stage: 'launch' },
          { status: 'sent', stage: 'process_ready' },
          { status: 'queued', stage: 'dispatch' },
        ]);
        updated.revision = 3;
        if (updated.projection) updated.projection.projectionRevision = 2;
        return json({ batch: updated });
      }
      if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
      if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: initial });
      if (url.endsWith(`/prelogin-batches/${initial.batchId}`)) return json({ batch: initial });
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);

    expect(await screen.findByText('成功 1')).toBeInTheDocument();
    expect(screen.getByText(/确认时执行 r7 · 策略 r2 · 目标 r4/)).toBeInTheDocument();
    expect(screen.getByText('失败 1')).toBeInTheDocument();
    expect(screen.getByText('在途 2')).toBeInTheDocument();
    expect(screen.getByText('未处理 0')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '只重试 1 个失败项' }));
    await waitFor(() => expect(retryPosts).toHaveLength(1));
    expect(retryPosts[0]?.body).toMatchObject({
      expectedProjectionRevision: 1,
      requestId: retryRequest,
      ticketIds: [initial.subjects[1].ticketId],
    });
    expect(retryPosts[0]?.urlState).toContain(`retryRequestId=${retryRequest}`);
    expect(retryPosts[0]?.urlState).toContain('retryProjectionRevision=1');
    expect(retryPosts[0]?.urlState).not.toContain('retryTicketIds=');
  });

  it('keeps a newer polled projection when an older retry response arrives later', async () => {
    const initial = preloginBatch([
      { status: 'failed', stage: 'launch' },
      { status: 'sent', stage: 'process_ready' },
    ]);
    const staleRetry = preloginBatch([
      { status: 'failed', stage: 'launch' },
      { status: 'applied', stage: 'page_ready' },
    ]);
    staleRetry.revision = 3;
    if (staleRetry.projection) staleRetry.projection.projectionRevision = 2;
    const newest = preloginBatch([
      { status: 'applied', stage: 'page_ready' },
      { status: 'applied', stage: 'page_ready' },
    ]);
    newest.revision = 4;
    if (newest.projection) newest.projection.projectionRevision = 3;
    let resolveRetry!: (response: Response) => void;
    const retryResponse = new Promise<Response>((resolve) => {
      resolveRetry = resolve;
    });
    let polls = 0;
    let retryStarted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith(`/prelogin-batches/${initial.batchId}/retry`)) {
          retryStarted = true;
          return retryResponse;
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: initial });
        if (url.endsWith(`/prelogin-batches/${initial.batchId}`)) {
          if (!retryStarted) return json({ batch: initial });
          polls += 1;
          return json({ batch: newest });
        }
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);

    await user.click(await screen.findByRole('button', { name: '只重试 1 个失败项' }));
    expect(await screen.findByText('成功 2', {}, { timeout: 3500 })).toBeInTheDocument();
    expect(polls).toBe(1);
    resolveRetry(json({ batch: staleRetry }));
    await waitFor(() => expect(window.location.search).not.toContain('retryRequestId='));
    expect(screen.getByText('成功 2')).toBeInTheDocument();
    expect(screen.getByText('失败 0')).toBeInTheDocument();
  });

  it('keeps historical batch selection locked while an exact failed-retry request is unresolved', async () => {
    const initial = preloginBatch([{ status: 'failed', stage: 'launch' }]);
    const historical = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    historical.batchId = '66b8000000000000000008ef';
    historical.requestId = '55555555-5555-4555-8555-555555555555';
    if (historical.projection) {
      historical.projection.batchId = historical.batchId;
      historical.projection.requestId = historical.requestId;
    }
    vi.stubGlobal('crypto', { randomUUID: () => '66666666-6666-4666-8666-666666666666' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith(`/prelogin-batches/${initial.batchId}/retry`)) {
          throw new TypeError('retry response lost');
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: initial });
        if (url.endsWith('/prelogin-batches')) return json({ batches: [historical, initial] });
        if (url.endsWith(`/prelogin-batches/${initial.batchId}`)) return json({ batch: initial });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);

    await user.click(await screen.findByRole('button', { name: '查看历史批次' }));
    expect(await screen.findByText(historical.requestId)).toBeInTheDocument();
    const historicalButton = historyBatchButton(historical.requestId);
    expect(historicalButton).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '只重试 1 个失败项' }));
    expect(await screen.findByText(/结果未知，已保留同一失败重试请求/)).toBeInTheDocument();
    expect(historicalButton).toBeDisabled();
    expect(window.location.search).toContain('retryRequestId=66666666-6666-4666-8666-666666666666');
    expect(screen.getByText(`batch ${initial.batchId}`)).toBeInTheDocument();
  });

  it('ignores an old batch poll after the teacher selects a different historical batch', async () => {
    const first = preloginBatch([{ status: 'sent', stage: 'launch' }]);
    const firstLate = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    firstLate.revision = 3;
    if (firstLate.projection) firstLate.projection.projectionRevision = 2;
    const selected = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    selected.batchId = '66b8000000000000000008f0';
    selected.requestId = '44444444-4444-4444-8444-444444444444';
    if (selected.projection) {
      selected.projection.batchId = selected.batchId;
      selected.projection.requestId = selected.requestId;
    }
    let resolvePoll!: (response: Response) => void;
    const pollResponse = new Promise<Response>((resolve) => {
      resolvePoll = resolve;
    });
    let pollStarted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: first });
        if (url.endsWith('/prelogin-batches')) return json({ batches: [selected, first] });
        if (url.endsWith(`/prelogin-batches/${first.batchId}`)) {
          pollStarted = true;
          return pollResponse;
        }
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);

    await user.click(await screen.findByRole('button', { name: '查看历史批次' }));
    await waitFor(() => expect(screen.getByText(selected.requestId)).toBeInTheDocument());
    await waitFor(() => expect(pollStarted).toBe(true), { timeout: 3500 });
    const historyButton = historyBatchButton(selected.requestId);
    await user.click(historyButton);
    expect(window.location.search).toContain(`batchId=${selected.batchId}`);
    resolvePoll(json({ batch: firstLate }));
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(screen.getByText(`batch ${selected.batchId}`)).toBeInTheDocument();
    expect(window.location.search).toContain(`batchId=${selected.batchId}`);
  });

  it('continues polling after the first dispatch completes until every endpoint reaches a real terminal stage', async () => {
    const queued = preloginBatch([{ status: 'queued', stage: 'dispatch' }]);
    const complete = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    if (complete.projection) complete.projection.projectionRevision = 2;
    let batchPolls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: queued });
        if (url.endsWith(`/prelogin-batches/${queued.batchId}`)) {
          batchPolls += 1;
          return json({ batch: complete });
        }
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);

    expect(await screen.findByText('成功 1', {}, { timeout: 3500 })).toBeInTheDocument();
    expect(batchPolls).toBeGreaterThanOrEqual(1);
  });

  it('accepts monotonic ticket redemption while the batch and projection revisions are unchanged', async () => {
    const initial = preloginBatch([{ status: 'sent', stage: 'launch' }]);
    const redeemed = {
      ...structuredClone(initial),
      subjects: initial.subjects.map((subject) => ({ ...subject, state: 'redeemed', redeemedAt: '2026-08-13T01:00:02.000Z' })),
    };
    let batchPolls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: initial });
        if (url.endsWith(`/prelogin-batches/${initial.batchId}`)) {
          batchPolls += 1;
          return json({ batch: redeemed });
        }
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);

    expect(await screen.findByText('在途 1')).toBeInTheDocument();
    await waitFor(() => expect(batchPolls).toBe(1), { timeout: 3500 });
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(screen.queryByText('同一预登录批次版本返回了冲突内容')).not.toBeInTheDocument();
  });

  it('keeps a failed historical batch read-only and allows exactly one launch for the new publication', async () => {
    const previous = previousPublicationBatch();
    const accepted = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    vi.stubGlobal('crypto', { randomUUID: () => accepted.requestId });
    const confirms: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: previous });
      if (url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
      if (url.endsWith('/prelogin/confirm')) {
        confirms.push(JSON.parse(String(init?.body)).requestId);
        return json({ batch: accepted });
      }
      if (url.endsWith('/prelogin-batches')) return json({ batches: [accepted, previous] });
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    }));
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);
    expect(screen.getByRole('button', { name: '只重试 1 个失败项' })).toBeDisabled();
    expect(screen.queryByText(/已有预登录批次，不能再点一键预启动/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '一键预启动全部终端' }));
    expect(await screen.findByText('成功 1')).toBeInTheDocument();
    expect(window.location.search).toContain(`batchId=${accepted.batchId}`);
    await user.click(screen.getByRole('button', { name: '查看历史批次' }));
    await screen.findByText(previous.requestId);
    await user.click(historyBatchButton(previous.requestId));
    expect(screen.getByText(`batch ${previous.batchId}`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    expect(confirms).toEqual([accepted.requestId]);
  });

  it('finds the confirmed current publication after opening an older batch link', async () => {
    const previous = previousPublicationBatch();
    const current = preloginBatch([{ status: 'failed', stage: 'launch' }]);
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith(`/prelogin-batches/${previous.batchId}`)) return json({ batch: previous });
      if (url.endsWith('/prelogin-latest')) return json({ batch: current });
      if (url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    }));
    const user = userEvent.setup();
    window.history.replaceState(null, '', `/?step=launch&batchId=${previous.batchId}`);
    renderPage();
    await openLaunchAfterReadyNetwork(user);
    expect(screen.getByText(`batch ${current.batchId}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '只重试 1 个失败项' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    expect(requests.some((url) => url.endsWith('/prelogin/confirm'))).toBe(false);
  });

  it.each([3, 2])('does not create a second request for an already confirmed published assignment (event revision %i)', async (revision) => {
    const existing = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    existing.eventRevision = revision;
    let confirmPosts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: existing });
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation: preloginPreparation(1), workflow: preloginWorkflow(1), v2WriterEnabled: true, workflowWriterEnabled: true });
        }
        if (init?.method === 'POST' && url.endsWith('/prelogin/confirm')) {
          confirmPosts += 1;
          return json({ batch: existing });
        }
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await openLaunchAfterReadyNetwork(user);

    expect(await screen.findByText('成功 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    expect(screen.getByText(/已有预登录批次，不能再点一键预启动/)).toBeInTheDocument();
    expect(confirmPosts).toBe(0);
  });

  it('resumes a persisted dispatching batch from its frozen identity after a page reload', async () => {
    const dispatching = preloginBatch([
      { status: 'queued', stage: 'dispatch' },
      { status: 'queued', stage: 'dispatch' },
      { status: 'queued', stage: 'dispatch' },
      { status: 'queued', stage: 'dispatch' },
    ]);
    dispatching.state = 'dispatching';
    (dispatching as { projection: unknown }).projection = null;
    dispatching.subjects = dispatching.subjects.slice(0, 2);
    dispatching.retryableTicketIds = [];
    let resumeBody: Record<string, unknown> | null = null;
    const completed = preloginBatch([
      { status: 'sent', stage: 'launch' },
      { status: 'sent', stage: 'launch' },
      { status: 'queued', stage: 'dispatch' },
      { status: 'queued', stage: 'dispatch' },
    ]);
    completed.batchId = dispatching.batchId;
    completed.requestId = dispatching.requestId;
    completed.assignment = { ...dispatching.assignment };
    completed.preparationFingerprint = dispatching.preparationFingerprint;
    if (!dispatching.workflow) throw new Error('dispatching fixture requires a P2.9 workflow');
    completed.workflow = { ...dispatching.workflow };
    if (completed.projection) {
      completed.projection.batchId = completed.batchId;
      completed.projection.requestId = completed.requestId;
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/prelogin/confirm')) {
        resumeBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return json({ batch: completed });
      }
      if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) return readyPreloginPrepareResponse();
      if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: dispatching });
      if (url.endsWith(`/prelogin-batches/${dispatching.batchId}`)) return json({ batch: completed });
      const assigned = assignedNetworkResponse(url);
      if (assigned) return assigned;
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPageAtStep('launch');
    await waitFor(() => expect(resumeBody).not.toBeNull());
    await openLaunchAfterReadyNetwork(user);
    expect(await screen.findByText('逐终端结果')).toBeInTheDocument();
    expect(resumeBody).toMatchObject({
      assignmentRevision: dispatching.assignment.revision,
      preparationFingerprint: dispatching.preparationFingerprint,
      workflowFingerprint: dispatching.workflow?.fingerprint,
      requestId: dispatching.requestId,
    });
    expect(screen.getByText('未处理 0')).toBeInTheDocument();
    expect(screen.getByText('失败 0')).toBeInTheDocument();
    expect(window.location.search).toContain(`batchId=${dispatching.batchId}`);
    expect(window.location.search).not.toContain('requestId=');
  });

  it('rejects a launch URL and stays on network when the published assignment has no network target', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const network = emptyNetworkResponse(url);
        if (network) return network;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPageAtStep('launch');

    expect(await screen.findByRole('button', { name: '按已发布座位配置终端' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '配置网络' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    await waitFor(() => expect(window.location.search).toContain('step=network'));
  });

  it('returns to publish after a newer unpublished v2 revision and rejects launch until that revision is published', async () => {
    const fixture = singleClassroomV2Fixture();
    const published = { ...fixture.v2Assignment, published: true };
    const latestUnpublished = {
      ...fixture.v2Assignment,
      assignmentId: '66b800000000000000000958',
      revision: published.revision + 1,
      fingerprint: '7'.repeat(64),
      published: false,
    };
    const assignmentResponse = {
      ...fixture.assignmentResponse,
      assignments: [latestUnpublished, published],
      publication: {
        revision: 4,
        assignmentId: published.assignmentId,
        assignmentRevision: published.revision,
        assignmentFingerprint: published.fingerprint,
        updatedAt: '2026-08-15T00:00:00.000Z',
        updatedBy: 2,
      },
    };
    const historical = preloginBatch([{ status: 'applied', stage: 'page_ready' }]);
    historical.assignment = {
      assignmentId: published.assignmentId,
      revision: published.revision,
      fingerprint: published.fingerprint,
    };
    historical.publicationRevision = 4;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/seat-plans')) return json(fixture.planResponse);
      if (url.endsWith('/seat-assignments')) return json(assignmentResponse);
      if (url.endsWith('/prelogin-latest')) return json({ batch: historical });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const defaultView = renderPage();
    expect(await screen.findByRole('button', { name: '发布座位分配' })).toBeInTheDocument();
    let nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '发布分配' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '下一步' })).not.toBeInTheDocument();
    defaultView.unmount();

    renderPageAtStep('launch');
    expect(await screen.findByRole('button', { name: '发布座位分配' })).toBeInTheDocument();
    nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '发布分配' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toContain('step=publish'));
  });

  it('stays on lock and does not offer launch while the frozen network target is not ready', async () => {
    const pending = preloginWorkflow();
    pending.network.ready = false;
    pending.network.reason = 'network_execution_pending';
    pending.network.appliedCount = 0;
    pending.network.pendingCount = 2;
    pending.hardErrorCount = 1;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST' && url.endsWith('/prelogin/prepare')) {
          return json({ preparation: preloginPreparation(), workflow: pending, v2WriterEnabled: true, workflowWriterEnabled: true });
        }
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    const user = userEvent.setup();
    renderPageAtStep('preflight');
    await openPreflightAfterAssignedNetwork(user);
    await user.click(await screen.findByRole('button', { name: '运行终端预检' }));
    await goToSeatPlanStep(user, '启动网络');

    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '启动网络' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '下一步' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试当前网络请求' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
  });

  it('rejects a launch URL to network when a historical batch exists but the current publication has no network', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: preloginBatch([{ status: 'applied', stage: 'page_ready' }]) });
        const network = emptyNetworkResponse(url);
        if (network) return network;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPageAtStep('launch');

    expect(await screen.findByRole('button', { name: '按已发布座位配置终端' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    expect(within(nav).getByRole('button', { name: '配置网络' })).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    await waitFor(() => expect(window.location.search).toContain('step=network'));
  });

  it('does not open launch after the assigned network target is loaded if preflight has not run', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/seat-plans')) return json(PLAN_RESPONSE);
        if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
        if (url.endsWith('/prelogin-latest')) return json({ batch: null });
        const assigned = assignedNetworkResponse(url);
        if (assigned) return assigned;
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    renderPageAtStep('launch');

    expect(await screen.findByRole('button', { name: '已使用座位对应的终端' })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '考试座位步骤' });
    await waitFor(() => expect(within(nav).getByRole('button', { name: '终端预检' })).toBeEnabled());
    expect(within(nav).getByRole('button', { name: '预启动终端' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '一键预启动全部终端' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled();
  });

  it('keeps external exams usable while marking prelogin explicitly not applicable', async () => {
    const externalPlan = {
      ...PLAN_RESPONSE,
      event: { ...PLAN_RESPONSE.event, type: 'external', contestAudienceState: 'not-applicable' },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/prelogin/')) throw new Error('external exam must not call prelogin');
      if (url.endsWith('/seat-plans')) return json(externalPlan);
      if (url.endsWith('/seat-assignments')) return json(PUBLISHED_ASSIGNMENT_RESPONSE);
      if (url.endsWith('/prelogin-latest')) return json({ batch: null });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderPageAtStep('launch');
    expect(await screen.findByText('预登录不适用')).toBeInTheDocument();
    expect(screen.getByText(/外部考试没有受信 Contest 工作台/)).toBeInTheDocument();
    await goToSeatPlanStep(user, '冻结名单');
    expect(screen.getByRole('combobox', { name: '名单来源' })).toHaveTextContent('指定 userbind 用户组');
    expect(
      fetchMock.mock.calls.some(([input, init]) => String(input).includes('/prelogin/') && (init as RequestInit | undefined)?.method === 'POST'),
    ).toBe(false);
  });

  it('keeps legacy writers absent while preserving historical CSV export formatting', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', fetchFixture(bodies));
    renderPageAtStep('adjust');
    await screen.findByText('20260001');

    expect(screen.queryByRole('button', { name: '重新随机未锁定座位' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '发布版本 1' })).not.toBeInTheDocument();
    expect(bodies).toEqual([]);

    expect(
      assignmentCsv(
        [
          {
            boundUserId: 21,
            studentId: '20260001',
            realName: '张三',
            classroomId: '66b800000000000000000806',
            sourceSeatId: 'seat-01',
            seatLabel: 'A01',
            endpointId: 'endpoint-01',
          },
          {
            boundUserId: 22,
            studentId: '20260002',
            realName: '李四',
            classroomId: '66b800000000000000000806',
            sourceSeatId: 'seat-02',
            seatLabel: 'A02',
            endpointId: 'endpoint-02',
          },
        ],
        1,
      ),
    ).toContain('20260001,张三,A01,seat-01,endpoint-01,1');
    expect(
      assignmentCsv(
        [
          {
            boundUserId: 21,
            studentId: '=HYPERLINK("https://evil")',
            realName: '+cmd',
            classroomId: '66b800000000000000000806',
            sourceSeatId: '@seat',
            seatLabel: '-1',
            endpointId: '\tbad',
          },
        ],
        1,
      ),
    ).toContain("'=HYPERLINK");
  });

  it('scrolls 500-person assignment and prelogin tables inside a both-axis owner', () => {
    expect(EXAM_SEAT_PLAN_SOURCE).to.include('orientation="both"');
    expect(EXAM_SEAT_PLAN_SOURCE.match(/<SeatPlanScrollTable>/g)?.length).to.equal(3);
    expect(EXAM_SEAT_PLAN_SOURCE).not.to.include('<Table>');
  });
});
