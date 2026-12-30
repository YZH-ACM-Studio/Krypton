import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { AdminTasksAssignPage, AdminTasksEditPage } from '../src/pages/admin-tasks/index.tsx';
import { TaskCenterPage, TaskDetailPage } from '../src/pages/tasks/index.tsx';

const taskId = '67a1000000000000000000aa';
const schoolA = '67a100000000000000000001';
const groupA1 = '67a100000000000000000011';
const groupA2 = '67a100000000000000000012';

function makeBootstrap(templateName: string, data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-28T08:00:00.000Z',
    user: { id: 2, name: 'root', signedIn: true, priv: 0, canManageTasks: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {} as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName,
      data,
    },
  };
}

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    _id: taskId,
    domainId: 'system',
    title: '寒假集训选拔任务',
    description: '完成指定训练与选拔条件',
    tags: ['集训'],
    graph: {
      nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 } },
        { id: 'p1', type: 'task', position: { x: 0, y: 100 }, presetId: 'manual_confirm', name: '人工核验' },
        { id: 'end', type: 'end', position: { x: 0, y: 200 } },
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'p1' },
        { id: 'e2', from: 'p1', to: 'end' },
      ],
    },
    access: { type: 'public' },
    isActive: true,
    startDate: null,
    endDate: null,
    claimStartAt: null,
    claimEndAt: null,
    maxAssignments: 5,
    currentAssignments: 2,
    countsAsStay: true,
    admissionMode: 'quota',
    quota: 2,
    createdAt: '2026-12-28T00:00:00.000Z',
    createdBy: 2,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

describe('q38 / §3.1 #4: student task pages & admin edit assignMode', () => {
  it('hides the self-claim button and displays a clear Chinese notice on admin_only tasks', () => {
    const task = makeTask({ assignMode: 'admin_only' });
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_detail.html', {
          task,
          assignment: null,
          progress: {},
          creatorName: 'root',
          assignmentCount: 2,
          presets: [],
          canManage: false,
        })}
      >
        <TaskDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('button', { name: /认领任务/ })).not.toBeInTheDocument();
    expect(screen.getAllByText(/仅管理员指定/).length).toBeGreaterThan(0);
    expect(screen.getByText(/不支持自行认领/)).toBeInTheDocument();
  });

  it('shows progress and recheck without claim or cancel controls when admin-assigned on an admin_only task', () => {
    const task = makeTask({ assignMode: 'admin_only' });
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_detail.html', {
          task,
          assignment: {
            _id: '67a100000000000000000101',
            taskId,
            userId: 101,
            assignedBy: 2,
            assignedAt: '2026-12-28T01:00:00.000Z',
            canCancel: false,
            status: 'pending',
            completedAt: null,
            progress: {},
            progressUpdatedAt: null,
            note: '管理员指定参加',
          },
          progress: {},
          creatorName: 'root',
          assignmentCount: 2,
          presets: [],
          canManage: false,
        })}
      >
        <TaskDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('button', { name: /认领任务/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /立即检查/ })).toBeInTheDocument();
    expect(screen.getByText(/管理员指定参加/)).toBeInTheDocument();
  });

  it('keeps self-claim available on legacy tasks without assignMode', () => {
    const task = makeTask();
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_detail.html', {
          task,
          assignment: null,
          progress: {},
          creatorName: 'root',
          assignmentCount: 2,
          presets: [],
          canManage: false,
        })}
      >
        <TaskDetailPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('button', { name: /认领任务/ })).toBeEnabled();
  });

  it('marks admin_only tasks on TaskCenterPage without showing open-to-claim badge', () => {
    const task = makeTask({ assignMode: 'admin_only' });
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_center.html', {
          tasks: [task],
          assignmentMap: {},
          tagOptions: [],
          q: '',
          tag: '',
          page: 1,
          pageCount: 1,
          count: 1,
          canManage: false,
          showInactive: false,
        })}
      >
        <TaskCenterPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('仅管理员指定')).toBeInTheDocument();
    expect(screen.queryByText('可认领')).not.toBeInTheDocument();
  });

  it('lets admins choose admin_only mode in AdminTasksEditPage and defaults missing assignMode to self_or_admin', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks_edit.html', {
          task: null,
          isEdit: false,
          presets: [],
          schools: [],
          userGroups: [],
          contests: [],
          homeworks: [],
          trainings: [],
        })}
      >
        <AdminTasksEditPage />
      </BootstrapProvider>,
    );

    const hiddenInput = () => container.querySelector('input[name="assignMode"]') as HTMLInputElement | null;
    expect(hiddenInput()?.value).toBe('self_or_admin');

    await user.click(screen.getByRole('tab', { name: /仅管理员指定/ }));
    expect(hiddenInput()?.value).toBe('admin_only');
  });
});

describe('task.1: admin tasks assign page search, multi-source preview, capacity distinction, and conflict handling', () => {
  function renderAssignPage(
    taskOverrides: Record<string, unknown> = {},
    pageOverrides: Record<string, unknown> = {},
  ) {
    return render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks_assign.html', {
          task: makeTask(taskOverrides),
          assignments: [
            {
              _id: '67a100000000000000000101',
              userId: 101,
              status: 'pending',
              canCancel: false,
              assignedAt: '2026-12-28T01:00:00.000Z',
              note: '',
              progress: {},
            },
            {
              _id: '67a100000000000000000102',
              userId: 102,
              status: 'completed',
              canCancel: true,
              assignedAt: '2026-12-28T02:00:00.000Z',
              completedAt: '2026-12-28T03:00:00.000Z',
              note: '',
              progress: {},
            },
          ],
          udict: {
            101: { _id: 101, uname: 'alice_101' },
            102: { _id: 102, uname: 'bob_102' },
          },
          studentByUid: {
            101: { studentId: '20240001', realName: '甲同学', schoolId: schoolA },
            102: { studentId: '20240002', realName: '乙同学', schoolId: schoolA },
          },
          schools: [{ _id: schoolA, name: '一中' }],
          userGroups: [
            { _id: groupA1, schoolId: schoolA, name: '一中集训一班' },
            { _id: groupA2, schoolId: schoolA, name: '一中开放组' },
          ],
          assignableGroupIds: [groupA1, groupA2],
          assignableSchoolIds: [schoolA],
          canAssignAnyUser: true,
          canCreateUserGroup: true,
          defaultGroupName: '寒假集训选拔任务 2026-12-29',
          recentAssignGroupOps: [],
          ...pageOverrides,
        })}
      >
        <AdminTasksAssignPage />
      </BootstrapProvider>,
    );
  }

  it('searches students, merges multi-source selections, previews deduplicated breakdown, and commits with previewFingerprint', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/admin/tasks/${taskId}/assign/students`)) {
        return jsonResponse({
          results: [
            {
              uid: 102,
              uname: 'bob_102',
              studentId: '20240002',
              realName: '乙同学',
              schoolId: schoolA,
              schoolName: '一中',
              bound: true,
              existingStatus: 'completed',
              existingCanCancel: true,
            },
            {
              uid: 103,
              uname: 'carol_103',
              studentId: '20240003',
              realName: '丙同学',
              schoolId: schoolA,
              schoolName: '一中',
              bound: true,
              existingStatus: null,
              existingCanCancel: null,
            },
          ],
          scopeRestricted: false,
          noSchoolScope: false,
        });
      }
      if (url.includes(`/admin/tasks/${taskId}/assign-preview`)) {
        return jsonResponse({
          taskId,
          taskTitle: '寒假集训选拔任务',
          taskIsActive: true,
          assignMode: 'self_or_admin',
          admissionMode: 'quota',
          admissionQuota: 2,
          selectedUids: [102, 103],
          selectedCount: 2,
          duplicateInputCount: 1,
          alreadyAdminCount: 0,
          upgradeFromSelfClaimCount: 1,
          alreadyParticipatingCount: 1,
          newClaimCount: 1,
          completedInSelectionCount: 1,
          currentAssignments: 2,
          maxAssignments: 5,
          remainingCapacity: 3,
          projectedAssignments: 3,
          remainingAfterAssign: 2,
          exceedsMaxAssignments: false,
          overCapacityBy: 0,
          participants: [
            {
              uid: 102,
              uname: 'bob_102',
              studentId: '20240002',
              realName: '乙同学',
              schoolId: schoolA,
              schoolName: '一中',
              bound: true,
              action: 'upgrade_self_claim',
              currentStatus: 'completed',
              sourceCount: 2,
            },
            {
              uid: 103,
              uname: 'carol_103',
              studentId: '20240003',
              realName: '丙同学',
              schoolId: schoolA,
              schoolName: '一中',
              bound: true,
              action: 'new',
              currentStatus: null,
              sourceCount: 1,
            },
          ],
          participantsTruncated: false,
          skippedTotal: 0,
          skippedSummary: [],
          skippedItems: [],
          skippedItemsTruncated: false,
          canCommit: true,
          blockingReasons: [],
          previewFingerprint: 'fp-abc-123',
          expectedCurrentAssignments: 2,
          expectedMaxAssignments: 5,
          groupEligibility: {
            canCreateGroupPrivilege: true,
            allBound: true,
            unboundCount: 0,
            singleSchool: true,
            schoolId: schoolA,
            schoolName: '一中',
            schoolCount: 1,
            eligible: true,
          },
        });
      }
      if (url.includes(`/admin/tasks/${taskId}/assign`) && init?.method === 'POST') {
        const bodyText = String(init.body || '');
        expect(bodyText).toContain('previewFingerprint=fp-abc-123');
        expect(bodyText).toContain('operation=batch');
        return jsonResponse({
          success: true,
          taskId,
          selectedUids: [102, 103],
          total: 2,
          created: 1,
          upgraded: 1,
          unchanged: 0,
          currentAssignments: 3,
          maxAssignments: 5,
          remainingCapacity: 2,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderAssignPage();

    // Clearly distinguishes maxAssignments (hard claim cap) from quota (soft admission cap)
    expect(screen.getByText('认领人数上限')).toBeInTheDocument();
    expect(screen.getByText('录取软配额')).toBeInTheDocument();

    // Search and check students
    const searchInput = screen.getByPlaceholderText(/用户名.*UID.*学号.*姓名/);
    await user.type(searchInput, '2024');
    await user.click(screen.getByRole('button', { name: '搜索学生' }));

    await waitFor(() => expect(screen.getByText(/丙同学/)).toBeInTheDocument());
    await user.click(screen.getByRole('checkbox', { name: '选择 bob_102' }));
    await user.click(screen.getByRole('checkbox', { name: '选择 carol_103' }));

    // Also enter duplicate manual UID 102
    const manualInput = screen.getByLabelText(/手动输入 UID/);
    await user.type(manualInput, '102');

    // Run preview
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByText(/本次去重总人数/)).toBeInTheDocument());
    expect(screen.getByText(/自领转管理员分配/)).toBeInTheDocument();
    expect(screen.getByText(/保留其完成状态/)).toBeInTheDocument();

    // Mutating selection after preview marks preview stale and disables confirm until re-preview
    await user.type(manualInput, ', 102');
    expect(screen.getByText(/当前预检结果已过期/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /确认分配/ })).toBeDisabled();

    // Re-preview restores confirmability
    await user.click(screen.getAllByRole('button', { name: /重新预检/ })[0]);
    await waitFor(() => expect(screen.getByRole('button', { name: /确认分配/ })).toBeEnabled());

    // Commit
    const confirmBtn = screen.getByRole('button', { name: /确认分配/ });
    await user.click(confirmBtn);

    await waitFor(() => expect(screen.getByText(/分配完成/)).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('shows disabled-task warning and skipped-member details during preview', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/admin/tasks/${taskId}/assign-preview`)) {
        return jsonResponse({
          taskId,
          taskTitle: '寒假集训选拔任务',
          taskIsActive: false,
          assignMode: 'admin_only',
          admissionMode: 'auto',
          admissionQuota: null,
          selectedUids: [103],
          selectedCount: 1,
          duplicateInputCount: 0,
          alreadyAdminCount: 0,
          upgradeFromSelfClaimCount: 0,
          alreadyParticipatingCount: 0,
          newClaimCount: 1,
          completedInSelectionCount: 0,
          currentAssignments: 2,
          maxAssignments: 5,
          remainingCapacity: 3,
          projectedAssignments: 3,
          remainingAfterAssign: 2,
          exceedsMaxAssignments: false,
          overCapacityBy: 0,
          participants: [],
          participantsTruncated: false,
          skippedTotal: 1,
          skippedSummary: [{ code: 'unbound_student', label: '学生尚未绑定 OJ 账号', count: 1 }],
          skippedItems: [{ code: 'unbound_student', label: '学生尚未绑定 OJ 账号', displayLabel: '未绑定学生（学号 20240099）' }],
          skippedItemsTruncated: false,
          canCommit: false,
          blockingReasons: ['当前任务已停用，无法分配参与人，请先启用任务后再操作。'],
          previewFingerprint: 'fp-disabled',
          expectedCurrentAssignments: 2,
          expectedMaxAssignments: 5,
          groupEligibility: {
            canCreateGroupPrivilege: true,
            allBound: true,
            unboundCount: 0,
            singleSchool: true,
            schoolId: schoolA,
            schoolName: '一中',
            schoolCount: 1,
            eligible: true,
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderAssignPage({ isActive: false, assignMode: 'admin_only' });
    expect(screen.getByText('当前任务已停用')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/手动输入 UID/), '103');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByText(/共跳过 1 项/)).toBeInTheDocument());
    expect(screen.getByText(/当前任务已停用，无法分配参与人/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /确认分配/ })).toBeDisabled();
  });

  it('preserves explicit path-domain prefix on search/preview/commit and sends null sentinel for unlimited maxAssignments', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', `/d/school_a/admin/tasks/${taskId}/assign`);
    const seenUrls: string[] = [];
    let commitBody = '';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes('/assign/students')) {
        return jsonResponse({ results: [], scopeRestricted: false, noSchoolScope: false });
      }
      if (url.includes('/assign-preview')) {
        return jsonResponse({
          taskId,
          taskTitle: '寒假集训选拔任务',
          taskIsActive: true,
          assignMode: 'self_or_admin',
          admissionMode: 'auto',
          admissionQuota: null,
          selectedUids: [103],
          selectedCount: 1,
          duplicateInputCount: 0,
          alreadyAdminCount: 0,
          upgradeFromSelfClaimCount: 0,
          alreadyParticipatingCount: 0,
          newClaimCount: 1,
          completedInSelectionCount: 0,
          currentAssignments: 2,
          maxAssignments: null,
          remainingCapacity: null,
          projectedAssignments: 3,
          remainingAfterAssign: null,
          exceedsMaxAssignments: false,
          overCapacityBy: 0,
          participants: [],
          participantsTruncated: false,
          skippedTotal: 0,
          skippedSummary: [],
          skippedItems: [],
          skippedItemsTruncated: false,
          canCommit: true,
          blockingReasons: [],
          previewFingerprint: 'fp-unlimited',
          expectedCurrentAssignments: 2,
          expectedMaxAssignments: null,
          groupEligibility: {
            canCreateGroupPrivilege: true,
            allBound: true,
            unboundCount: 0,
            singleSchool: true,
            schoolId: schoolA,
            schoolName: '一中',
            schoolCount: 1,
            eligible: true,
          },
        });
      }
      if (url.endsWith(`/admin/tasks/${taskId}/assign`) && init?.method === 'POST') {
        commitBody = String(init.body || '');
        return jsonResponse({
          success: true,
          taskId,
          selectedUids: [103],
          total: 1,
          created: 1,
          upgraded: 0,
          unchanged: 0,
          currentAssignments: 3,
          maxAssignments: null,
          remainingCapacity: null,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderAssignPage({ maxAssignments: null, admissionMode: 'auto', quota: null });
    await user.click(screen.getByRole('button', { name: '搜索学生' }));
    await waitFor(() => expect(seenUrls.length).toBe(1));
    await user.type(screen.getByLabelText(/手动输入 UID/), '103');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /确认分配/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /确认分配/ }));
    await waitFor(() => expect(screen.getByText(/分配完成/)).toBeInTheDocument());

    expect(seenUrls[0]).toMatch(new RegExp(`^/d/school_a/admin/tasks/${taskId}/assign/students\\?`));
    expect(seenUrls[1]).toBe(`/d/school_a/admin/tasks/${taskId}/assign-preview`);
    expect(seenUrls[2]).toBe(`/d/school_a/admin/tasks/${taskId}/assign`);
    expect(new URLSearchParams(commitBody).get('expectedMaxAssignments')).toBe('null');
  });

  it('aborts and ignores in-flight preview responses when selection changes or clears mid-flight', async () => {
    const user = userEvent.setup();
    const pendingResolvers: Array<{ resolve: (res: Response) => void; signal?: AbortSignal | null }> = [];

    const makePreviewPayload = (uids: number[], fp: string) =>
      jsonResponse({
        taskId,
        taskTitle: '寒假集训选拔任务',
        taskIsActive: true,
        assignMode: 'self_or_admin',
        admissionMode: 'auto',
        admissionQuota: null,
        selectedUids: uids,
        selectedCount: uids.length,
        duplicateInputCount: 0,
        alreadyAdminCount: 0,
        upgradeFromSelfClaimCount: 0,
        alreadyParticipatingCount: 0,
        newClaimCount: uids.length,
        completedInSelectionCount: 0,
        currentAssignments: 2,
        maxAssignments: 5,
        remainingCapacity: 3,
        projectedAssignments: 2 + uids.length,
        remainingAfterAssign: 3 - uids.length,
        exceedsMaxAssignments: false,
        overCapacityBy: 0,
        participants: [],
        participantsTruncated: false,
        skippedTotal: 0,
        skippedSummary: [],
        skippedItems: [],
        skippedItemsTruncated: false,
        canCommit: true,
        blockingReasons: [],
        previewFingerprint: fp,
        expectedCurrentAssignments: 2,
        expectedMaxAssignments: 5,
        groupEligibility: {
          canCreateGroupPrivilege: true,
          allBound: true,
          unboundCount: 0,
          singleSchool: true,
          schoolId: schoolA,
          schoolName: '一中',
          schoolCount: 1,
          eligible: true,
        },
      });

    vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      return new Promise<Response>((resolve) => {
        pendingResolvers.push({ resolve, signal: init?.signal });
      });
    });

    renderAssignPage({ admissionMode: 'auto', quota: null });
    const manualInput = screen.getByLabelText(/手动输入 UID/);
    await user.type(manualInput, '103');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    expect(pendingResolvers).toHaveLength(1);

    // Edit selection while preview #1 is still in flight
    await user.type(manualInput, ', 104');
    expect(pendingResolvers[0].signal?.aborted).toBe(true);
    // Even if transport resolves stale response despite abort, it must NOT show stale preview or enable confirm
    pendingResolvers[0].resolve(makePreviewPayload([103], 'fp-stale-1'));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: /确认分配/ })).not.toBeInTheDocument();

    // Start preview #2, then click 清空选择 while preview #2 is in flight
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    expect(pendingResolvers).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: '清空选择' }));
    expect(pendingResolvers[1].signal?.aborted).toBe(true);
    pendingResolvers[1].resolve(makePreviewPayload([103, 104], 'fp-stale-2'));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: /确认分配/ })).not.toBeInTheDocument();
  });

  it('blocks confirmation on capacity overflow and surfaces 409 pre-confirm conflicts with refreshed preview', async () => {
    const user = userEvent.setup();
    let commitCalled = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/admin/tasks/${taskId}/assign-preview`)) {
        return jsonResponse({
          taskId,
          taskTitle: '寒假集训选拔任务',
          taskIsActive: true,
          assignMode: 'self_or_admin',
          admissionMode: 'auto',
          admissionQuota: null,
          selectedUids: [103],
          selectedCount: 1,
          duplicateInputCount: 0,
          alreadyAdminCount: 0,
          upgradeFromSelfClaimCount: 0,
          alreadyParticipatingCount: 0,
          newClaimCount: 1,
          completedInSelectionCount: 0,
          currentAssignments: 4,
          maxAssignments: 5,
          remainingCapacity: 1,
          projectedAssignments: 5,
          remainingAfterAssign: 0,
          exceedsMaxAssignments: false,
          overCapacityBy: 0,
          participants: [
            {
              uid: 103,
              uname: 'carol_103',
              studentId: '20240003',
              realName: '丙同学',
              schoolId: schoolA,
              schoolName: '一中',
              bound: true,
              action: 'new',
              currentStatus: null,
              sourceCount: 1,
            },
          ],
          participantsTruncated: false,
          skippedTotal: 0,
          skippedSummary: [],
          skippedItems: [],
          skippedItemsTruncated: false,
          canCommit: true,
          blockingReasons: [],
          previewFingerprint: 'fp-before-race',
          expectedCurrentAssignments: 4,
          expectedMaxAssignments: 5,
          groupEligibility: {
            canCreateGroupPrivilege: true,
            allBound: true,
            unboundCount: 0,
            singleSchool: true,
            schoolId: schoolA,
            schoolName: '一中',
            schoolCount: 1,
            eligible: true,
          },
        });
      }
      if (url.includes(`/admin/tasks/${taskId}/assign`) && init?.method === 'POST') {
        commitCalled = true;
        return jsonResponse(
          {
            success: false,
            conflict: {
              code: 'capacity_exceeded',
              message: '确认前任务人数或上限已变化，系统未执行截断分配，请重新核对名单。',
              reasons: ['当前任务有效认领数已由 4 人变为 5 人，超过任务认领上限 5 人。'],
            },
            preview: {
              taskId,
              taskTitle: '寒假集训选拔任务',
              taskIsActive: true,
              assignMode: 'self_or_admin',
              admissionMode: 'auto',
              admissionQuota: null,
              selectedUids: [103],
              selectedCount: 1,
              duplicateInputCount: 0,
              alreadyAdminCount: 0,
              upgradeFromSelfClaimCount: 0,
              alreadyParticipatingCount: 0,
              newClaimCount: 1,
              completedInSelectionCount: 0,
              currentAssignments: 5,
              maxAssignments: 5,
              remainingCapacity: 0,
              projectedAssignments: 6,
              remainingAfterAssign: -1,
              exceedsMaxAssignments: true,
              overCapacityBy: 1,
              participants: [],
              participantsTruncated: false,
              skippedTotal: 0,
              skippedSummary: [],
              skippedItems: [],
              skippedItemsTruncated: false,
              canCommit: false,
              blockingReasons: ['本次实际新增 1 人，分配后有效认领数将达到 6 人，超过任务认领上限 5 人（当前剩余 0 个名额）。系统不会自动截断名单，请调整参与人或提高认领上限后再确认。'],
              previewFingerprint: 'fp-after-race',
              expectedCurrentAssignments: 5,
              expectedMaxAssignments: 5,
              groupEligibility: {
                canCreateGroupPrivilege: true,
                allBound: true,
                unboundCount: 0,
                singleSchool: true,
                schoolId: schoolA,
                schoolName: '一中',
                schoolCount: 1,
                eligible: true,
              },
            },
          },
          409,
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderAssignPage({ currentAssignments: 4, maxAssignments: 5, admissionMode: 'auto', quota: null });
    await user.type(screen.getByLabelText(/手动输入 UID/), '103');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /确认分配/ })).toBeEnabled());

    await user.click(screen.getByRole('button', { name: /确认分配/ }));
    await waitFor(() => expect(screen.getByText(/系统未执行截断分配/)).toBeInTheDocument());
    expect(commitCalled).toBe(true);
    expect(screen.getByRole('button', { name: /确认分配/ })).toBeDisabled();
  });

  it('task.2: hides one-shot group option without privilege, defaults unchecked, allows unbound/cross-school when unchecked, and blocks when checked', async () => {
    const user = userEvent.setup();
    const previewBody = (eligibility: Record<string, unknown>) =>
      jsonResponse({
        taskId,
        taskTitle: '寒假集训选拔任务',
        taskIsActive: true,
        assignMode: 'self_or_admin',
        admissionMode: 'auto',
        admissionQuota: null,
        selectedUids: [102, 106],
        selectedCount: 2,
        duplicateInputCount: 0,
        alreadyAdminCount: 0,
        upgradeFromSelfClaimCount: 1,
        alreadyParticipatingCount: 1,
        newClaimCount: 1,
        completedInSelectionCount: 1,
        currentAssignments: 2,
        maxAssignments: 10,
        remainingCapacity: 8,
        projectedAssignments: 3,
        remainingAfterAssign: 7,
        exceedsMaxAssignments: false,
        overCapacityBy: 0,
        participants: [],
        participantsTruncated: false,
        skippedTotal: 0,
        skippedSummary: [],
        skippedItems: [],
        skippedItemsTruncated: false,
        canCommit: true,
        blockingReasons: [],
        previewFingerprint: 'fp-group-check',
        expectedCurrentAssignments: 2,
        expectedMaxAssignments: 10,
        groupEligibility: {
          canCreateGroupPrivilege: false,
          allBound: false,
          unboundCount: 1,
          singleSchool: false,
          schoolId: null,
          schoolName: null,
          schoolCount: 1,
          eligible: false,
          ...eligibility,
        },
      });

    // 1. Without canCreateUserGroup privilege -> checkbox must NOT render
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(previewBody({ canCreateGroupPrivilege: false }));
    const { unmount } = renderAssignPage({}, { canCreateUserGroup: false });
    await user.type(screen.getByLabelText(/手动输入 UID/), '102, 106');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByText(/本次去重总人数/)).toBeInTheDocument());
    expect(screen.queryByRole('checkbox', { name: /同时创建用户组/ })).not.toBeInTheDocument();
    unmount();

    // 2. With canCreateUserGroup privilege -> default unchecked allows unbound commit; checking shows unbound warning & disables confirm
    spy.mockResolvedValueOnce(previewBody({ canCreateGroupPrivilege: true, allBound: false, unboundCount: 1, eligible: false }));
    renderAssignPage({}, { canCreateUserGroup: true });
    await user.type(screen.getByLabelText(/手动输入 UID/), '102, 106');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /同时创建用户组/ })).toBeInTheDocument());

    const checkbox = screen.getByRole('checkbox', { name: /同时创建用户组/ });
    expect(checkbox).not.toBeChecked();
    expect(screen.getByRole('button', { name: /确认分配（2 人）/ })).toBeEnabled();

    await user.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(screen.getByLabelText(/用户组名称/)).toBeInTheDocument();
    expect(screen.getByText(/包含 1 名未绑定/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /确认分配并建组（2 人）/ })).toBeDisabled();

    // Unchecking restores commit ability without group restrictions (A76)
    await user.click(checkbox);
    expect(screen.getByRole('button', { name: /确认分配（2 人）/ })).toBeEnabled();
  });

  it('task.2: handles partial failure (207 group_failed) and retries only group creation with locked operationId & selectedUids via domainPath', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', `/d/school_a/admin/tasks/${taskId}/assign`);
    const postCalls: Array<{ url: string; params: URLSearchParams }> = [];
    const createdGid = '67a100000000000000000999';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/assign-preview')) {
        return jsonResponse({
          taskId,
          taskTitle: '寒假集训选拔任务',
          taskIsActive: true,
          assignMode: 'self_or_admin',
          admissionMode: 'auto',
          admissionQuota: null,
          selectedUids: [102, 103],
          selectedCount: 2,
          duplicateInputCount: 0,
          alreadyAdminCount: 0,
          upgradeFromSelfClaimCount: 1,
          alreadyParticipatingCount: 1,
          newClaimCount: 1,
          completedInSelectionCount: 1,
          currentAssignments: 2,
          maxAssignments: 10,
          remainingCapacity: 8,
          projectedAssignments: 3,
          remainingAfterAssign: 7,
          exceedsMaxAssignments: false,
          overCapacityBy: 0,
          participants: [],
          participantsTruncated: false,
          skippedTotal: 0,
          skippedSummary: [],
          skippedItems: [],
          skippedItemsTruncated: false,
          canCommit: true,
          blockingReasons: [],
          previewFingerprint: 'fp-partial-207',
          expectedCurrentAssignments: 2,
          expectedMaxAssignments: 10,
          groupEligibility: {
            canCreateGroupPrivilege: true,
            allBound: true,
            unboundCount: 0,
            singleSchool: true,
            schoolId: schoolA,
            schoolName: '一中',
            schoolCount: 1,
            eligible: true,
          },
        });
      }
      if (url.endsWith(`/admin/tasks/${taskId}/assign`) && init?.method === 'POST') {
        const params = new URLSearchParams(String(init.body || ''));
        postCalls.push({ url, params });
        if (params.get('operation') === 'batch') {
          return jsonResponse(
            {
              success: false,
              partialSuccess: true,
              stage: 'group_failed',
              taskId,
              operationId: params.get('operationId'),
              groupName: params.get('groupName'),
              selectedUids: [102, 103],
              total: 2,
              created: 1,
              upgraded: 1,
              unchanged: 0,
              currentAssignments: 3,
              maxAssignments: 10,
              remainingCapacity: 7,
              createdGroup: null,
              groupError: {
                code: 'group_write_failed',
                message: '任务已成功分配，但创建用户组时写入失败并已回滚，请点击重试建组。',
                retryable: true,
              },
            },
            207,
          );
        }
        if (params.get('operation') === 'retry_group') {
          return jsonResponse({
            success: true,
            taskId,
            operationId: params.get('operationId'),
            stage: 'group_created',
            groupReused: false,
            selectedUids: [102, 103],
            total: 2,
            created: 1,
            upgraded: 1,
            unchanged: 0,
            currentAssignments: 3,
            maxAssignments: 10,
            remainingCapacity: 7,
            createdGroup: {
              _id: createdGid,
              name: params.get('groupName'),
              schoolId: schoolA,
              memberCount: 2,
              url: `/admin/userbind/groups/${createdGid}`,
            },
          });
        }
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderAssignPage({ admissionMode: 'auto', quota: null });
    await user.type(screen.getByLabelText(/手动输入 UID/), '102, 103');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /同时创建用户组/ })).toBeInTheDocument());

    await user.click(screen.getByRole('checkbox', { name: /同时创建用户组/ }));
    const groupInput = screen.getByLabelText(/用户组名称/);
    await user.clear(groupInput);
    await user.type(groupInput, '乙丙集训组');
    await user.click(screen.getByRole('button', { name: /确认分配并建组（2 人）/ }));

    await waitFor(() => expect(screen.getByText(/任务已分配，用户组创建未完成/)).toBeInTheDocument());
    expect(screen.getByText(/写入失败并已回滚/)).toBeInTheDocument();

    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].url).toBe(`/d/school_a/admin/tasks/${taskId}/assign`);
    expect(postCalls[0].params.get('createGroup')).toBe('true');
    expect(postCalls[0].params.get('groupName')).toBe('乙丙集训组');
    const opId = postCalls[0].params.get('operationId');
    expect(opId).toBeTruthy();

    // Retry group creation using the EXACT same operationId and locked selectedUids
    await user.click(screen.getByRole('button', { name: /仅重试建组/ }));
    await waitFor(() => expect(screen.getByText(/分配并建组完成/)).toBeInTheDocument());
    expect(postCalls).toHaveLength(2);
    expect(postCalls[1].url).toBe(`/d/school_a/admin/tasks/${taskId}/assign`);
    expect(postCalls[1].params.get('operation')).toBe('retry_group');
    expect(postCalls[1].params.get('operationId')).toBe(opId);
    expect(postCalls[1].params.get('groupName')).toBe('乙丙集训组');
    expect(postCalls[1].params.get('selectedUids')).toBe(JSON.stringify([102, 103]));
    expect(screen.getByRole('link', { name: /查看用户组/ })).toHaveAttribute('href', `/d/school_a/admin/userbind/groups/${createdGid}`);
  });

  it('task.2: keeps the exact same operationId after a lost network response and confirms reused group on retry', async () => {
    const user = userEvent.setup();
    const seenOpIds: string[] = [];
    let attempt = 0;
    const createdGid = '67a100000000000000000888';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/assign-preview')) {
        return jsonResponse({
          taskId,
          taskTitle: '寒假集训选拔任务',
          taskIsActive: true,
          assignMode: 'self_or_admin',
          admissionMode: 'auto',
          admissionQuota: null,
          selectedUids: [102, 103],
          selectedCount: 2,
          duplicateInputCount: 0,
          alreadyAdminCount: 0,
          upgradeFromSelfClaimCount: 1,
          alreadyParticipatingCount: 1,
          newClaimCount: 1,
          completedInSelectionCount: 1,
          currentAssignments: 2,
          maxAssignments: 10,
          remainingCapacity: 8,
          projectedAssignments: 3,
          remainingAfterAssign: 7,
          exceedsMaxAssignments: false,
          overCapacityBy: 0,
          participants: [],
          participantsTruncated: false,
          skippedTotal: 0,
          skippedSummary: [],
          skippedItems: [],
          skippedItemsTruncated: false,
          canCommit: true,
          blockingReasons: [],
          previewFingerprint: 'fp-lost-net',
          expectedCurrentAssignments: 2,
          expectedMaxAssignments: 10,
          groupEligibility: {
            canCreateGroupPrivilege: true,
            allBound: true,
            unboundCount: 0,
            singleSchool: true,
            schoolId: schoolA,
            schoolName: '一中',
            schoolCount: 1,
            eligible: true,
          },
        });
      }
      if (url.endsWith(`/admin/tasks/${taskId}/assign`) && init?.method === 'POST') {
        attempt++;
        const params = new URLSearchParams(String(init.body || ''));
        seenOpIds.push(params.get('operationId') || '');
        if (attempt === 1) {
          throw new TypeError('Failed to fetch');
        }
        return jsonResponse({
          success: true,
          taskId,
          operationId: params.get('operationId'),
          stage: 'group_created',
          groupReused: true,
          selectedUids: [102, 103],
          total: 2,
          created: 1,
          upgraded: 1,
          unchanged: 0,
          currentAssignments: 3,
          maxAssignments: 10,
          remainingCapacity: 7,
          createdGroup: {
            _id: createdGid,
            name: '响应丢失重查组',
            schoolId: schoolA,
            memberCount: 2,
            url: `/admin/userbind/groups/${createdGid}`,
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderAssignPage({ admissionMode: 'auto', quota: null });
    await user.type(screen.getByLabelText(/手动输入 UID/), '102, 103');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /同时创建用户组/ })).toBeInTheDocument());

    await user.click(screen.getByRole('checkbox', { name: /同时创建用户组/ }));
    const groupInput = screen.getByLabelText(/用户组名称/);
    await user.clear(groupInput);
    await user.type(groupInput, '响应丢失重查组');
    await user.click(screen.getByRole('button', { name: /确认分配并建组（2 人）/ }));

    await waitFor(() => expect(screen.getByText(/未收到响应/)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /按原操作核对并重试/ }));

    await waitFor(() => expect(screen.getByText(/已核对并复用原操作创建的用户组/)).toBeInTheDocument());
    expect(seenOpIds).toHaveLength(2);
    expect(seenOpIds[0]).toBeTruthy();
    expect(seenOpIds[1]).toBe(seenOpIds[0]);
  });

  it('task.2: renders unresolved SSR pending group ops for direct retry and displays 409 operation_conflict even without active preview', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        {
          success: false,
          conflict: {
            code: 'operation_conflict',
            message: '该操作标识已绑定其他任务、名单或用户组名称，无法复用。',
            reasons: ['该操作标识已绑定原选中参与人名单，不能携带不同名单复用。'],
          },
        },
        409,
      ),
    );

    renderAssignPage(
      { admissionMode: 'auto', quota: null },
      {
        recentAssignGroupOps: [
          {
            operationId: 'op-ssr-1',
            stage: 'group_failed',
            groupName: '刷新后待重试组',
            selectedUids: [102, 103],
            selectedCount: 2,
            assignedSummary: {
              total: 2,
              created: 1,
              upgraded: 1,
              unchanged: 0,
              currentAssignments: 3,
              maxAssignments: 10,
              remainingCapacity: 7,
            },
            createdGroupId: null,
            createdGroupMemberCount: null,
            createdGroupUrl: null,
            errorCode: 'group_write_failed',
            errorReason: '上次建组写入失败并已回滚，请点击重试。',
            retryable: true,
            updatedAt: '2026-12-28T09:00:00.000Z',
          },
        ],
      },
    );

    expect(screen.getByText(/待完成的一次性建组操作：刷新后待重试组/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /仅重试建组（原 2 人）/ }));
    await waitFor(() => expect(screen.getByText(/操作冲突，未能完成提交/)).toBeInTheDocument());
    expect(screen.getByText(/不能携带不同名单复用/)).toBeInTheDocument();
  });

  it('plg-02: sends locked selectedUids snapshot on createGroup commit/retry and preserves pendingLostOp across HTTP 5xx responses', async () => {
    const user = userEvent.setup();
    const seenParams: URLSearchParams[] = [];
    let attempt = 0;
    const createdGid = '67a100000000000000000777';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/assign-preview')) {
        return jsonResponse({
          taskId,
          taskTitle: '寒假集训选拔任务',
          taskIsActive: true,
          assignMode: 'self_or_admin',
          admissionMode: 'auto',
          admissionQuota: null,
          selectedUids: [102, 103],
          selectedCount: 2,
          duplicateInputCount: 0,
          alreadyAdminCount: 0,
          upgradeFromSelfClaimCount: 1,
          alreadyParticipatingCount: 1,
          newClaimCount: 1,
          completedInSelectionCount: 1,
          currentAssignments: 2,
          maxAssignments: 10,
          remainingCapacity: 8,
          projectedAssignments: 3,
          remainingAfterAssign: 7,
          exceedsMaxAssignments: false,
          overCapacityBy: 0,
          participants: [],
          participantsTruncated: false,
          skippedTotal: 0,
          skippedSummary: [],
          skippedItems: [],
          skippedItemsTruncated: false,
          canCommit: true,
          blockingReasons: [],
          previewFingerprint: 'fp-5xx-retry',
          expectedCurrentAssignments: 2,
          expectedMaxAssignments: 10,
          groupEligibility: {
            canCreateGroupPrivilege: true,
            allBound: true,
            unboundCount: 0,
            singleSchool: true,
            schoolId: schoolA,
            schoolName: '一中',
            schoolCount: 1,
            eligible: true,
          },
        });
      }
      if (url.endsWith(`/admin/tasks/${taskId}/assign`) && init?.method === 'POST') {
        attempt++;
        const params = new URLSearchParams(String(init.body || ''));
        seenParams.push(params);
        if (attempt === 1) {
          return new Response('Bad Gateway', { status: 502 });
        }
        if (attempt === 2) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return jsonResponse({
          success: true,
          taskId,
          operationId: params.get('operationId'),
          stage: 'group_created',
          groupReused: true,
          selectedUids: [102, 103],
          total: 2,
          created: 1,
          upgraded: 1,
          unchanged: 0,
          currentAssignments: 3,
          maxAssignments: 10,
          remainingCapacity: 7,
          createdGroup: {
            _id: createdGid,
            name: '网关5xx重查组',
            schoolId: schoolA,
            memberCount: 2,
            url: `/admin/userbind/groups/${createdGid}`,
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderAssignPage({ admissionMode: 'auto', quota: null });
    await user.type(screen.getByLabelText(/手动输入 UID/), '102, 103');
    await user.click(screen.getByRole('button', { name: /预检名单/ }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /同时创建用户组/ })).toBeInTheDocument());

    await user.click(screen.getByRole('checkbox', { name: /同时创建用户组/ }));
    const groupInput = screen.getByLabelText(/用户组名称/);
    await user.clear(groupInput);
    await user.type(groupInput, '网关5xx重查组');
    await user.click(screen.getByRole('button', { name: /确认分配并建组（2 人）/ }));

    // 502 must preserve pendingLostOp retry button instead of destroying retry context
    await waitFor(() => expect(screen.getByRole('button', { name: /按原操作核对并重试/ })).toBeInTheDocument());

    // Clicking retry gets 503 -> must STILL preserve pendingLostOp
    await user.click(screen.getByRole('button', { name: /按原操作核对并重试/ }));
    await waitFor(() => expect(attempt).toBe(2));
    expect(screen.getByRole('button', { name: /按原操作核对并重试/ })).toBeInTheDocument();

    // Clicking retry a 2nd time succeeds and reuses exact operationId + locked selectedUids snapshot
    await user.click(screen.getByRole('button', { name: /按原操作核对并重试/ }));
    await waitFor(() => expect(screen.getByText(/已核对并复用原操作创建的用户组/)).toBeInTheDocument());

    expect(seenParams).toHaveLength(3);
    const opId = seenParams[0].get('operationId');
    expect(opId).toBeTruthy();
    for (const params of seenParams) {
      expect(params.get('operationId')).toBe(opId);
      expect(params.get('selectedUids')).toBe(JSON.stringify([102, 103]));
    }
  });

  it('ui-06: preserves explicit path-domain prefix on AdminTasksAssignPage navigation links', () => {
    window.history.replaceState({}, '', `/d/cauc/admin/tasks/${taskId}/assign`);
    renderAssignPage();

    expect(screen.getByRole('link', { name: '编辑任务' })).toHaveAttribute('href', `/d/cauc/admin/tasks/${taskId}/edit`);
    expect(screen.getByRole('link', { name: /返回列表/ })).toHaveAttribute('href', '/d/cauc/admin/tasks');
  });

  it('switches group_membership target picker between userGroups and schools and clears stale targetId on scope change', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks_edit.html', {
          task: makeTask({
            access: { type: 'public' },
            graph: {
              nodes: [
                { id: 'start', type: 'start', position: { x: 0, y: 0 } },
                {
                  id: 'gm1',
                  type: 'task',
                  position: { x: 0, y: 100 },
                  presetId: 'group_membership',
                  name: '归属检查',
                  params: { scope: 'user_group', targetId: groupA1 },
                },
                { id: 'end', type: 'end', position: { x: 0, y: 200 } },
              ],
              edges: [
                { id: 'e1', from: 'start', to: 'gm1' },
                { id: 'e2', from: 'gm1', to: 'end' },
              ],
            },
          }),
          isEdit: true,
          presets: [
            {
              id: 'group_membership',
              name: '属于指定 user_group / school',
              category: 'condition',
              description: '用户当前是指定 user_group 或 school 的成员',
              params: [
                {
                  name: 'scope',
                  type: 'select',
                  label: '范围',
                  required: true,
                  default: 'user_group',
                  options: [
                    { value: 'user_group', label: 'User Group' },
                    { value: 'school', label: 'School' },
                  ],
                },
                { name: 'targetId', type: 'user_group', label: '目标', required: true },
              ],
            },
          ],
          schools: [{ _id: schoolA, name: '一中' }],
          userGroups: [{ _id: groupA1, schoolId: schoolA, name: '一中集训一班' }],
          contests: [],
          homeworks: [],
          trainings: [],
        })}
      >
        <AdminTasksEditPage />
      </BootstrapProvider>,
    );

    const graphInput = () => container.querySelector('input[name="graph"]') as HTMLInputElement;
    const nodeEl = document.querySelector('.react-flow__node[data-id="gm1"]');
    expect(nodeEl).not.toBeNull();
    fireEvent.click(nodeEl!);

    const heading = await screen.findByText('编辑任务点');
    const sidebar = () => heading.closest('aside')!;
    const scopeTrigger = () => within(sidebar()).getAllByRole('combobox')[0];
    const targetTrigger = () => within(sidebar()).getAllByRole('combobox')[1];
    expect(targetTrigger()).toHaveTextContent('一中集训一班');

    await user.click(scopeTrigger());
    await user.click(await screen.findByRole('option', { name: 'School' }));

    const afterSchoolGraph = JSON.parse(graphInput().value);
    const gmAfterSchool = afterSchoolGraph.nodes.find((n: { id: string }) => n.id === 'gm1');
    expect(gmAfterSchool.params.scope).toBe('school');
    expect(gmAfterSchool.params.targetId).toBe('');

    await user.click(targetTrigger());
    expect(await screen.findByRole('option', { name: '一中' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '一中集训一班' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: '一中' }));

    const withSchoolGraph = JSON.parse(graphInput().value);
    expect(withSchoolGraph.nodes.find((n: { id: string }) => n.id === 'gm1').params.targetId).toBe(schoolA);

    await user.click(scopeTrigger());
    await user.click(await screen.findByRole('option', { name: 'User Group' }));
    const afterGroupGraph = JSON.parse(graphInput().value);
    expect(afterGroupGraph.nodes.find((n: { id: string }) => n.id === 'gm1').params).toEqual({
      scope: 'user_group',
      targetId: '',
    });
  });

  it('clears stale accessTargetId when switching access tabs between user_group and school', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_tasks_edit.html', {
          task: makeTask({
            access: { type: 'user_group', targetId: groupA1 },
          }),
          isEdit: true,
          presets: [],
          schools: [{ _id: schoolA, name: '一中' }],
          userGroups: [{ _id: groupA1, schoolId: schoolA, name: '一中集训一班' }],
          contests: [],
          homeworks: [],
          trainings: [],
        })}
      >
        <AdminTasksEditPage />
      </BootstrapProvider>,
    );

    const accessInput = () => container.querySelector('input[name="access"]') as HTMLInputElement;
    expect(JSON.parse(accessInput().value)).toEqual({ type: 'user_group', targetId: groupA1 });

    await user.click(screen.getByRole('tab', { name: '学校' }));
    expect(JSON.parse(accessInput().value)).toEqual({ type: 'school', targetId: '' });

    const accessPanel = screen.getByText('可见范围').closest('section') ?? screen.getByText('选择学校').parentElement!.parentElement!;
    await user.click(within(accessPanel).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: '一中' }));
    expect(JSON.parse(accessInput().value)).toEqual({ type: 'school', targetId: schoolA });

    await user.click(screen.getByRole('tab', { name: '用户组' }));
    expect(JSON.parse(accessInput().value)).toEqual({ type: 'user_group', targetId: '' });
  });
});
