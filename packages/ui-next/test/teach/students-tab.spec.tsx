import { createDraftConfig, type TeachType } from '@hydrooj/common';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@/components/ui/dialog';
import {
  contestFormBody,
  homeworkFormBody,
  parseContestSnapshot,
  parseHomeworkSnapshot,
  parsePracticeSnapshot,
  practiceFormBody,
} from '@/pages/teach/legacy-forms';
import type { TeachWorkbenchPayload } from '@/pages/teach/model';
import { LegacySnapshotProvider, WorkbenchDirtyProvider } from '@/pages/teach/settings-kit';
import { StudentsTab } from '@/pages/teach/tabs/students';
import { StudentsRosterView } from '@/pages/teach/tabs/students-roster';

const HOMEWORK_ID = '64b7c3a2e4b0f96d1a2c3d11';
const ACM_ID = '64b7c3a2e4b0f96d1a2c3d22';
const EXAM_ID = '64b7c3a2e4b0f96d1a2c3d33';
const PRACTICE_ID = '64b7c3a2e4b0f96d1a2c3d44';
const CLEAR_TOKEN = 'clear-token-f13';
const HOMEWORK_PATH = `/homework/${HOMEWORK_ID}/edit`;
const ACM_PATH = `/contest/${ACM_ID}/edit`;
const EXAM_PATH = `/contest/${EXAM_ID}/edit`;
const PRACTICE_PATH = `/problem-sets/${PRACTICE_ID}/edit`;
const MOUNT_TITLE = '一次函数作业';
const FRESH_TITLE = '一次函数作业-已刷新';
const TEAM_BACK_TITLE = '改回个人参赛？';
const TEAM_BACK_MESSAGE = '这场比赛已经有 3 支队伍，保存后会清空全部队伍。';
const TEAM_BACK_CONFIRM = '清空队伍并改回';
const GROUP_PLACEHOLDER = '搜索用户组';

interface RecordedCall {
  method: string;
  pathname: string;
  body: string;
}

interface RoutedCall {
  method: string;
  url: URL;
  body: string;
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://krypton.local');
  if (input instanceof URL) return input;
  if (typeof Request !== 'undefined' && input instanceof Request) return new URL(input.url);
  throw new TypeError('unexpected fetch input');
}

async function readRequestBody(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const params = new URLSearchParams();
    for (const [key, value] of body.entries()) {
      if (typeof value === 'string') params.append(key, value);
    }
    return params.toString();
  }
  if (body instanceof Blob) return body.text();
  return '';
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function hydroError(message: string, status = 400): Response {
  return jsonResponse({
    error: {
      name: 'ValidationError',
      errorCode: 'ValidationError',
      code: status,
      status,
      params: [],
      message,
    },
  }, status);
}

function installFetch(handler: (call: RoutedCall) => Response | Promise<Response>): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = await readRequestBody(init?.body);
    calls.push({ method, pathname: url.pathname, body });
    return handler({ method, url, body });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function installSnapshots(pathname: string, versions: Array<Record<string, unknown>>): RecordedCall[] {
  let reads = 0;
  return installFetch(({ method, url }) => {
    if (url.pathname !== pathname) return hydroError('不该请求这个地址。', 404);
    if (method === 'GET') {
      const version = versions[Math.min(reads, versions.length - 1)];
      reads += 1;
      if (!version) return hydroError('多余的读取。', 500);
      return jsonResponse(version);
    }
    if (method === 'POST') return jsonResponse({ ok: true });
    return hydroError('不该请求这个地址。', 405);
  });
}

function postBody(calls: RecordedCall[], pathname: string): URLSearchParams {
  const posts = calls.filter((call) => call.method === 'POST' && call.pathname === pathname);
  expect(posts).toHaveLength(1);
  const call = posts[0];
  if (!call) throw new TypeError('missing post');
  return new URLSearchParams(call.body);
}

function homeworkRaw(variant: 'mount' | 'fresh'): Record<string, unknown> {
  const fresh = variant === 'fresh';
  return {
    page_name: 'homework_edit',
    extensionDays: 2,
    penaltyRules: fresh ? { 5: 0.75 } : { 1: 0.9 },
    dateBeginText: '2026-10-17',
    timeBeginText: '08:00',
    datePenaltyText: '2026-10-24',
    timePenaltyText: '23:59',
    participantScopeMode: 'none',
    participantGroupIds: [],
    scopeGroups: [
      { _id: 'a', name: '甲班' },
      { _id: 'b', name: '乙班' },
    ],
    pids: '3,4',
    tdoc: {
      _id: HOMEWORK_ID,
      title: fresh ? FRESH_TITLE : MOUNT_TITLE,
      content: '请写出过程',
      pids: [3, 4],
      rated: false,
      participantScopeMode: 'none',
    },
  };
}

function contestRaw(kind: 'acm' | 'exam', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const acm = kind === 'acm';
  return {
    page_name: 'contest_edit',
    inviteCode: '',
    duration: 5,
    beginAt: '2026-10-16T06:00:00.000Z',
    participationRevision: 4,
    teamModeClearConfirmation: acm ? CLEAR_TOKEN : '',
    scopeSchools: [],
    scopeGroups: [],
    canAutoHideProblems: true,
    activeTeamCount: acm ? 3 : 0,
    recordCount: acm ? 1 : 0,
    canManageTeamBatches: false,
    canUpdatePlannedTeamBatch: false,
    teamBatches: [],
    pids: '8',
    tdoc: {
      _id: acm ? ACM_ID : EXAM_ID,
      title: acm ? '周赛' : '期中考试',
      content: acm ? '说明' : '闭卷',
      rule: acm ? 'acm' : 'exam',
      beginAt: '2026-10-16T06:00:00.000Z',
      pids: [8],
      rated: !acm,
      hidden: false,
      participantScopeMode: 'none',
      participationMode: acm ? 'team' : 'individual',
      ...overrides,
    },
  };
}

function practiceRaw(): Record<string, unknown> {
  return {
    page_name: 'problem_set_edit',
    groups: [{ _id: 'g1', name: '软工 2501' }],
    audience: { public: false, groupIds: ['g1'] },
    dag: [{ _id: 1, title: '阶段 1', requireNids: [], pids: [11] }],
    tdoc: {
      _id: PRACTICE_ID,
      title: '链表练习',
      content: '看完链表再做题',
      description: '一句话简介',
      pin: false,
    },
  };
}

function workbench(
  type: TeachType,
  id: string,
  rule: string,
  participationMode: 'individual' | 'team',
): TeachWorkbenchPayload {
  return {
    container: {
      type,
      id,
      rule,
      title: '题目集',
      status: type === 'practice' ? 'open' : 'upcoming',
      beginAt: type === 'practice' ? null : '2026-10-16T06:00:00.000Z',
      endAt: type === 'practice' ? null : '2026-10-16T11:00:00.000Z',
      durationMinutes: null,
      penaltySince: null,
      lockAt: null,
      audience: {
        mode: 'all',
        groupNames: [],
        schoolNames: [],
        boundStudentCount: null,
      },
      owner: { uid: 4, name: '王老师' },
      maintainers: [],
      createdAt: '2026-10-01T00:00:00.000Z',
      schoolShared: null,
      copiedFrom: null,
      examPassScore: null,
      examAttemptLimit: null,
      participationMode,
      vigilEnabled: false,
      entryMode: 'open',
      links: {
        studentView: `/contest/${id}`,
        scoreboard: null,
        manage: null,
        users: null,
        clarification: null,
        grading: null,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/contest/${id}/management`,
        redemption: type === 'practice' ? '/manage/redemption-codes' : null,
      },
    },
    paper: { problems: [], stages: type === 'practice' ? [] : null, examPaperQuotas: null },
    stats: {
      participantCount: 0,
      startedCount: null,
      finalizedCount: null,
      submittedCount: null,
      recordCount: null,
      audienceCount: null,
      problemStats: null,
    },
    capabilities: {
      canDelete: true,
      canShare: true,
      canGrade: false,
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: false,
    },
  };
}

function renderTab(payload: TeachWorkbenchPayload) {
  render(
    <WorkbenchDirtyProvider>
      <LegacySnapshotProvider type={payload.container.type} id={payload.container.id}>
        <StudentsTab payload={payload} onNavigateTab={() => undefined} />
      </LegacySnapshotProvider>
      <DialogHost />
    </WorkbenchDirtyProvider>,
  );
}

async function chooseTwoGroups(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('radio', { name: /指定用户组/ }));
  await user.click(screen.getByPlaceholderText(GROUP_PLACEHOLDER));
  await user.click(screen.getByRole('button', { name: '甲班' }));
  await user.click(screen.getByRole('button', { name: '乙班' }));
}

describe('students tab', () => {
  it('preserves the latest visibility from configured settings while editing groups', async () => {
    const user = userEvent.setup();
    const snapshot = (hidden: boolean) => {
      const data = contestRaw('exam', { hidden, setConfig: createDraftConfig('exam') });
      data.scopeGroups = [{ _id: 'a', name: '甲班' }, { _id: 'b', name: '乙班' }];
      return data;
    };
    const calls = installSnapshots(EXAM_PATH, [snapshot(false), snapshot(true)]);
    renderTab(workbench('exam', EXAM_ID, 'exam', 'individual'));
    await screen.findByRole('radio', { name: /所有人/ });
    expect(screen.queryByRole('switch', { name: '不在比赛列表中显示' })).toBeNull();
    await chooseTwoGroups(user);
    await user.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() => expect(postBody(calls, EXAM_PATH).get('hidden')).toBe('true'));
    expect(postBody(calls, EXAM_PATH).get('audienceOnly')).toBe('true');
    expect(postBody(calls, EXAM_PATH).get('participantGroupIds')).toBe('a,b');
  });

  it('posts two homework groups without a school choice and keeps the refreshed snapshot', async () => {
    const user = userEvent.setup();
    const mounted = parseHomeworkSnapshot(homeworkRaw('mount'));
    const refreshed = parseHomeworkSnapshot(homeworkRaw('fresh'));
    const expected = homeworkFormBody({
      ...refreshed.state,
      participantScopeMode: 'groups',
      participantGroupIds: ['a', 'b'],
    });
    const stale = homeworkFormBody(mounted.state);
    expect(mounted.state.title).toBe(MOUNT_TITLE);
    expect(refreshed.state.title).toBe(FRESH_TITLE);
    expect(expected.get('participantScopeMode')).toBe('groups');
    expect(expected.get('participantGroupIds')).toBe('a,b');
    expect(expected.get('penaltyRules')).not.toBe(stale.get('penaltyRules'));
    expect(expected.get('penaltyRules')).toBe('5: 0.75');

    const calls = installSnapshots(HOMEWORK_PATH, [homeworkRaw('mount'), homeworkRaw('fresh')]);
    renderTab(workbench('homework', HOMEWORK_ID, 'homework', 'individual'));

    const groupsRadio = await screen.findByRole('radio', { name: /指定用户组/ });
    await waitFor(() => {
      expect(groupsRadio).toBeChecked();
    });
    expect(screen.queryByRole('radio', { name: /所有人/ })).toBeNull();
    expect(screen.queryByRole('radio', { name: /指定学校/ })).toBeNull();
    expect(screen.getAllByRole('radio')).toHaveLength(1);

    await chooseTwoGroups(user);
    await user.click(await screen.findByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    });
    const params = postBody(calls, HOMEWORK_PATH);
    expect(params.get('participantScopeMode')).toBe('groups');
    expect(params.get('participantGroupIds')).toBe('a,b');
    expect(params.get('penaltyRules')).toBe(expected.get('penaltyRules'));
    expect(params.get('title')).toBe(FRESH_TITLE);
    expect(params.toString()).toBe(expected.toString());
  });

  it.each(['contest', 'acm'])('enables ACM teams while preserving rule=%s and the mode revision', async (rule) => {
    const user = userEvent.setup();
    const setConfig = createDraftConfig('contest');
    setConfig.settings.codePolicy = 'acm';
    const data = contestRaw('exam', { rule, ...(rule === 'contest' ? { setConfig } : {}) });
    const calls = installSnapshots(EXAM_PATH, [data, { ...data, participationRevision: 6 }]);
    renderTab(workbench(rule === 'contest' ? 'exam' : 'acm', EXAM_ID, rule, 'individual'));
    await user.click(await screen.findByRole('switch', { name: '组队参赛' }));
    const dialog = await screen.findByRole('dialog', { name: '改成组队参赛？' });
    await user.click(within(dialog).getByRole('button', { name: '改成组队参赛' }));
    await user.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    const params = postBody(calls, EXAM_PATH);
    expect(params.getAll('rule')).toEqual([rule]);
    expect(params.get('participationMode')).toBe('team');
    expect(params.get('participationRevision')).toBe('4');
  });

  it('keeps a concurrent team change when only the invitation code was edited', async () => {
    const user = userEvent.setup();
    const setConfig = createDraftConfig('contest');
    setConfig.settings.codePolicy = 'acm';
    const initial = contestRaw('exam', { rule: 'contest', setConfig });
    const changed = contestRaw('exam', { rule: 'contest', setConfig, participationMode: 'team' });
    const calls = installSnapshots(EXAM_PATH, [initial, { ...changed, participationRevision: 5 }]);
    renderTab(workbench('exam', EXAM_ID, 'contest', 'individual'));
    await user.click(await screen.findByRole('switch', { name: '需要邀请码' }));
    await user.type(screen.getByRole('textbox', { name: /邀请码/ }), 'course');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    const params = postBody(calls, EXAM_PATH);
    expect(params.get('participationMode')).toBe('team');
    expect(params.get('participationRevision')).toBe('5');
  });

  it('does not offer teams when the configured policy supersedes the old ACM rule', async () => {
    const data = contestRaw('exam', { rule: 'acm', setConfig: createDraftConfig('contest') });
    installSnapshots(EXAM_PATH, [data]);
    renderTab(workbench('acm', EXAM_ID, 'acm', 'individual'));
    await screen.findByRole('switch', { name: '需要邀请码' });
    expect(screen.queryByRole('switch', { name: '组队参赛' })).toBeNull();
  });

  it('asks before leaving team mode when three teams exist and posts the snapshot token', async () => {
    const user = userEvent.setup();
    const parsed = parseContestSnapshot(contestRaw('acm'));
    expect(parsed.extras.activeTeamCount).toBe(3);
    expect(parsed.extras.teamModeClearToken).toBe(CLEAR_TOKEN);
    expect(parsed.state.participationMode).toBe('team');
    expect(parsed.state.teamModeClearConfirmation).toBe('');
    const expected = contestFormBody({
      ...parsed.state,
      participationMode: 'individual',
      teamModeClearConfirmation: parsed.extras.teamModeClearToken,
    });
    expect(expected.get('teamModeClearConfirmation')).toBe(CLEAR_TOKEN);
    expect(expected.get('participationMode')).toBe('individual');

    const calls = installSnapshots(ACM_PATH, [contestRaw('acm')]);
    renderTab(workbench('acm', ACM_ID, 'acm', 'team'));

    const team = await screen.findByRole('switch', { name: '组队参赛' });
    await waitFor(() => {
      expect(team).toBeChecked();
    });
    await user.click(team);

    const cancelled = await screen.findByRole('dialog', { name: TEAM_BACK_TITLE });
    await user.click(within(cancelled).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(screen.getByRole('switch', { name: '组队参赛' })).toBeChecked();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    await user.click(screen.getByRole('switch', { name: '组队参赛' }));

    const dialog = await screen.findByRole('dialog', { name: TEAM_BACK_TITLE });
    expect(within(dialog).getByText(TEAM_BACK_MESSAGE)).toBeTruthy();
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: TEAM_BACK_CONFIRM }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);

    await user.click(await screen.findByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    });
    const params = postBody(calls, ACM_PATH);
    expect(params.get('teamModeClearConfirmation')).toBe(CLEAR_TOKEN);
    expect(params.get('participationMode')).toBe('individual');
    expect(params.get('title')).toBe('周赛');
    expect(params.toString()).toBe(expected.toString());
  });

  it('shows an error and does not post when the invite code is left empty', async () => {
    const user = userEvent.setup();
    const parsed = parseContestSnapshot(contestRaw('exam'));
    expect(parsed.state.code).toBe('');
    expect(parsed.state.rule).toBe('exam');

    const calls = installSnapshots(EXAM_PATH, [contestRaw('exam')]);
    renderTab(workbench('exam', EXAM_ID, 'exam', 'individual'));

    const invite = await screen.findByRole('switch', { name: '需要邀请码' });
    await waitFor(() => {
      expect(invite).not.toBeChecked();
    });
    expect(screen.queryByRole('textbox', { name: /邀请码/ })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(invite);

    const input = screen.getByRole('textbox', { name: /邀请码/ });
    expect(input).toHaveValue('');
    await user.click(await screen.findByRole('button', { name: '保存' }));

    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((node) => (node.textContent ?? '').trim() !== '')).toBe(true);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('posts audiencePublic when a practice is saved for everyone', async () => {
    const user = userEvent.setup();
    const parsed = parsePracticeSnapshot(practiceRaw());
    expect(parsed.state.audiencePublic).toBe(false);
    expect(parsed.state.audienceGroupIds).toEqual(['g1']);
    const expected = practiceFormBody({ ...parsed.state, audiencePublic: true });
    expect(expected.get('audiencePublic')).toBe('1');

    const calls = installSnapshots(PRACTICE_PATH, [practiceRaw()]);
    renderTab(workbench('practice', PRACTICE_ID, 'problem_set', 'individual'));

    const groups = await screen.findByRole('radio', { name: /指定用户组/ });
    await waitFor(() => {
      expect(groups).toBeChecked();
    });
    await user.click(screen.getByRole('radio', { name: /所有人/ }));
    await user.click(await screen.findByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    });
    const params = postBody(calls, PRACTICE_PATH);
    expect(params.get('audiencePublic')).toBe('1');
    expect(params.get('title')).toBe(expected.get('title'));
    expect(params.get('dag')).toBe(expected.get('dag'));
    expect(params.get('content')).toBe(expected.get('content'));
    // Mode all has no group list. An empty value is still present and the server reads it as [''].
    expect(params.has('audienceGroupIds')).toBe(false);
  });

  it('asks before a sidebar link leaves unsaved audience changes', async () => {
    const user = userEvent.setup();
    installSnapshots(HOMEWORK_PATH, [homeworkRaw('mount')]);
    renderTab(workbench('homework', HOMEWORK_ID, 'homework', 'individual'));

    const groupsRadio = await screen.findByRole('radio', { name: /指定用户组/ });
    await waitFor(() => {
      expect(groupsRadio).toBeChecked();
    });
    await user.click(screen.getByPlaceholderText(GROUP_PLACEHOLDER));
    await user.click(screen.getByRole('button', { name: '甲班' }));

    const link = document.createElement('a');
    link.href = '/p';
    link.textContent = '题库';
    document.body.appendChild(link);
    await user.click(link);

    expect(await screen.findByRole('dialog', { name: '放弃未保存的更改？' })).toBeInTheDocument();
    expect(window.location.pathname).not.toBe('/p');
  });

  it('splits StudentsTab into 考生名单 and 参与范围和权限, filters roster without writing groups, and shows orthogonal stage+pause badges', async () => {
    const user = userEvent.setup();
    const rosterRequests: string[] = [];
    const writeCalls: string[] = [];
    installFetch(({ method, url }) => {
      if (method !== 'GET') {
        writeCalls.push(`${method} ${url.pathname}`);
        return hydroError('名单筛选不得触发写操作。', 500);
      }
      if (url.pathname === EXAM_PATH) return jsonResponse(contestRaw('exam'));
      if (url.pathname === `/teach/exam/${EXAM_ID}/exam-roster`) {
        rosterRequests.push(`${url.pathname}${url.search}`);
        const pausedParam = url.searchParams.get('paused');
        const allItems = [
          {
            uid: 101,
            uname: 'stu_101',
            studentId: '2026001',
            realName: '甲同学',
            groupIds: ['g1'],
            inExpectedRoster: true,
            seat: { classroomId: 'c1', classroomName: '东区 301', sourceSeatId: 's1', seatLabel: 'A01' },
            entered: true,
            firstEnteredAt: '2026-10-16T06:01:00.000Z',
            entryStage: 'entered_not_started',
            stage: 'entered_not_started',
            paused: true,
            pausedAt: '2026-10-16T05:55:00.000Z',
            controlVersion: 1,
            networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
            roundNo: null,
            roundState: null,
            closeReason: null,
            startedAt: null,
            baseDeadlineAt: null,
            effectiveDeadlineAt: null,
          },
          {
            uid: 102,
            uname: 'stu_102',
            studentId: '2026002',
            realName: '乙同学',
            groupIds: [],
            inExpectedRoster: false,
            seat: null,
            entered: true,
            firstEnteredAt: '2026-10-16T06:05:00.000Z',
            entryStage: 'answering',
            stage: 'answering',
            paused: false,
            pausedAt: null,
            controlVersion: 0,
            networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
            roundNo: 1,
            roundState: 'open',
            closeReason: null,
            startedAt: '2026-10-16T06:06:00.000Z',
            baseDeadlineAt: '2026-10-16T08:00:00.000Z',
            effectiveDeadlineAt: '2026-10-16T08:15:00.000Z',
          },
        ];
        const filtered = pausedParam === 'paused' ? allItems.filter((item) => item.paused) : allItems;
        return jsonResponse({
          rosterSource: 'seat_plan',
          seatPlanMeta: { eventId: 'e1', eventTitle: '期中机考活动', assignmentRevision: 1, publicationRevision: 1 },
          warning: null,
          warningMessage: null,
          serverNow: '2026-10-16T06:10:00.000Z',
          contestEndAt: '2026-10-16T08:00:00.000Z',
          totalCount: 2,
          enteredCount: 2,
          pausedCount: 1,
          filteredCount: filtered.length,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [{ id: 'g1', name: '计科一班' }],
          canManageExamAnswers: true,
          canEditContent: true,
          items: filtered,
        });
      }
      return hydroError('未知请求', 404);
    });

    const onManageStudent = vi.fn();
    render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={EXAM_ID}>
          <StudentsTab
            payload={workbench('exam', EXAM_ID, 'exam', 'individual')}
            onNavigateTab={() => undefined}
            onManageStudent={onManageStudent}
          />
        </LegacySnapshotProvider>
        <DialogHost />
      </WorkbenchDirtyProvider>,
    );

    const sectionTabs = screen.getByRole('tablist', { name: '学生与权限分区' });
    expect(within(sectionTabs).getByRole('tab', { name: '考生名单' })).toBeVisible();
    expect(within(sectionTabs).getByRole('tab', { name: '参与范围和权限' })).toBeVisible();

    await user.click(within(sectionTabs).getByRole('tab', { name: '考生名单' }));

    expect(await screen.findByText('甲同学')).toBeVisible();
    expect(screen.getByText('东区 301 · A01')).toBeVisible();
    expect(screen.getByText('已入场未开卷')).toBeVisible();
    expect(screen.getByText('已暂停')).toBeVisible();
    expect(screen.getByText('名单外入场')).toBeVisible();

    // ROOM.3 reserved action button fires callback
    const manageButtons = screen.getAllByRole('button', { name: '管理作答' });
    await user.click(manageButtons[0]!);
    expect(onManageStudent).toHaveBeenCalledWith(expect.objectContaining({ uid: 101, paused: true }));

    // Filtering triggers GET /exam-roster only and NEVER posts any write
    await user.type(screen.getByRole('textbox', { name: '搜索考生' }), '甲');
    await waitFor(() => {
      expect(rosterRequests.some((req) => req.includes('q=%E7%94%B2'))).toBe(true);
    });
    expect(writeCalls).toEqual([]);
  });

  it('renders roster-only view without fetching /edit or /set-settings when canEditContent is false (A38/Q25)', async () => {
    const requestedPaths: string[] = [];
    installFetch(({ url }) => {
      requestedPaths.push(url.pathname);
      if (url.pathname === `/teach/exam/${EXAM_ID}/exam-roster`) {
        return jsonResponse({
          rosterSource: 'ambiguous_seat_plan',
          seatPlanMeta: null,
          warning: 'multiple_linked_exam_events',
          warningMessage: '本场关联了多个未归档的机房考试活动，无法唯一确定已发布排座名单，当前仅展示实际入场考生。',
          serverNow: '2026-10-16T06:10:00.000Z',
          contestEndAt: '2026-10-16T08:00:00.000Z',
          totalCount: 1,
          enteredCount: 1,
          pausedCount: 0,
          filteredCount: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [],
          canManageExamAnswers: true,
          canEditContent: false,
          items: [
            {
              uid: 201,
              uname: 'stu_201',
              studentId: '2026201',
              realName: '丙同学',
              groupIds: [],
              inExpectedRoster: false,
              seat: null,
              entered: true,
              firstEnteredAt: '2026-10-16T06:02:00.000Z',
              entryStage: 'entered_not_started',
              stage: 'entered_not_started',
              paused: false,
              pausedAt: null,
              controlVersion: 0,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: null,
              roundState: null,
              closeReason: null,
              startedAt: null,
              baseDeadlineAt: null,
              effectiveDeadlineAt: null,
            },
          ],
        });
      }
      return hydroError('无编辑权时不得请求配置接口。', 403);
    });

    const proctorPayload: TeachWorkbenchPayload = {
      ...workbench('exam', EXAM_ID, 'exam', 'individual'),
      capabilities: {
        canDelete: false,
        canShare: false,
        canGrade: false,
        canManageTeamBatches: false,
        isSystemAdmin: false,
        canPin: false,
        role: 'collaborator',
        preset: 'custom',
        canViewGrades: false,
        canViewRoster: false,
        canViewCode: false,
        canExportAnswers: false,
        canExportStudentPapers: false,
        canVerify: false,
        canRejudgeRecords: false,
        canOperateRuntime: false,
        canManageExamAnswers: true,
        canEditContent: false,
        canManageCollaborators: false,
        canTransferOwner: false,
        canGenerateCopyShareCode: false,
        canGenerateCollabShareCode: false,
        canSelfRevoke: true,
      },
    };

    render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={EXAM_ID} enabled={false}>
          <StudentsTab payload={proctorPayload} onNavigateTab={() => undefined} />
        </LegacySnapshotProvider>
        <DialogHost />
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText('丙同学')).toBeVisible();
    expect(screen.getByText(/关联了多个未归档的机房考试活动/)).toBeVisible();
    expect(screen.queryByRole('tab', { name: '参与范围和权限' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(requestedPaths).toEqual([`/teach/exam/${EXAM_ID}/exam-roster`]);
  });

  it('fetches problem-filtered roster with pid/problemStatus/groupId, renders historical badge, detailUnavailable warning, and returns to overview without writing (RATE.2/X12)', async () => {
    const user = userEvent.setup();
    const seenUrls: string[] = [];
    const postCalls: string[] = [];
    installFetch(({ method, url }) => {
      if (method !== 'GET') postCalls.push(url.pathname);
      seenUrls.push(`${url.pathname}${url.search}`);
      if (url.pathname === `/teach/exam/${EXAM_ID}/exam-roster`) {
        return jsonResponse({
          participationMode: 'individual',
          rosterSource: 'groups',
          seatPlanMeta: null,
          warning: null,
          warningMessage: null,
          serverNow: '2026-10-16T06:10:00.000Z',
          contestEndAt: '2026-10-16T08:00:00.000Z',
          totalCount: 2,
          enteredCount: 2,
          pausedCount: 0,
          filteredCount: 2,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [{ id: 'g1', name: '计科一班' }],
          canManageExamAnswers: true,
          canEditContent: true,
          problemSummary: {
            pid: 101,
            outcome: 'accepted',
            acceptedCount: 2,
            attemptedCount: 3,
            totalAcceptedCount: 4,
            totalAttemptedCount: 6,
            matchedCount: 2,
            detailUnavailable: {
              code: 'incomplete_legacy_history',
              message: '该题集包含历史迁移缺失记录，已保留可核实统计。',
            },
          },
          teamItems: [],
          items: [
            {
              uid: 301,
              uname: 'stu_301',
              studentId: '2026301',
              realName: '当前名单生',
              groupIds: ['g1'],
              inExpectedRoster: true,
              seat: null,
              entered: true,
              firstEnteredAt: '2026-10-16T06:01:00.000Z',
              entryStage: 'finished',
              stage: 'handed_in',
              paused: false,
              pausedAt: null,
              controlVersion: 0,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: 1,
              roundState: 'closed',
              closeReason: 'student_hand_in',
              startedAt: '2026-10-16T06:01:00.000Z',
              baseDeadlineAt: '2026-10-16T08:00:00.000Z',
              effectiveDeadlineAt: '2026-10-16T08:00:00.000Z',
              problemOutcome: 'accepted',
            },
            {
              uid: 302,
              uname: 'stu_302',
              studentId: '2026302',
              realName: '历史退组生',
              groupIds: ['g1'],
              inExpectedRoster: false,
              seat: null,
              entered: true,
              firstEnteredAt: null,
              entryStage: 'finished',
              stage: 'finished',
              paused: false,
              pausedAt: null,
              controlVersion: 0,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: 1,
              roundState: 'closed',
              closeReason: 'legacy_unknown',
              startedAt: null,
              baseDeadlineAt: null,
              effectiveDeadlineAt: null,
              problemOutcome: 'accepted',
            },
          ],
        });
      }
      return hydroError('未知请求', 404);
    });

    const onReturnToOverview = vi.fn();
    const onClearProblemFilter = vi.fn();
    render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={EXAM_ID} enabled={false}>
          <StudentsTab
            payload={workbench('exam', EXAM_ID, 'exam', 'individual')}
            onNavigateTab={() => undefined}
            problemFilter={{ pid: 101, problemCode: 'P101', problemLabel: '二分查找', outcome: 'accepted', fromOverview: true }}
            onClearProblemFilter={onClearProblemFilter}
            onReturnToOverview={onReturnToOverview}
            initialGroupId="g1"
          />
        </LegacySnapshotProvider>
        <DialogHost />
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText('当前名单生')).toBeVisible();
    expect(screen.getByText('历史退组生')).toBeVisible();
    expect(screen.getByText('已作答记录')).toBeVisible();
    expect(screen.getByText(/当前按题目筛选：P101 二分查找/)).toBeVisible();
    expect(screen.getByText(/通过 2 \/ 尝试 3 人/)).toBeVisible();
    expect(screen.getByText(/历史迁移缺失记录/)).toBeVisible();
    expect(seenUrls.some((u) => u.includes('pid=101') && u.includes('problemStatus=accepted') && u.includes('groupId=g1'))).toBe(true);
    expect(window.location.search).not.toContain('当前名单生');
    expect(window.location.search).not.toContain('2026301');

    await user.click(screen.getByRole('button', { name: /返回概况页/ }));
    expect(onReturnToOverview).toHaveBeenCalledTimes(1);
    expect(postCalls).toEqual([]);
  });

  it('renders team rows by team count and clears stale results on filter switch, error, or permission loss (RATE.2/X12)', async () => {
    let resolveSlow!: (response: Response) => void;
    const slowPromise = new Promise<Response>((resolve) => { resolveSlow = resolve; });

    installFetch(({ url }) => {
      if (url.pathname === `/teach/acm/${ACM_ID}/exam-roster`) {
        const pid = url.searchParams.get('pid');
        if (pid === '201') return slowPromise;
        if (pid === '202') {
          return jsonResponse({
            participationMode: 'team',
            rosterSource: 'entered_only',
            seatPlanMeta: null,
            warning: null,
            warningMessage: null,
            serverNow: '2026-10-16T08:00:00.000Z',
            contestEndAt: '2026-10-16T11:00:00.000Z',
            totalCount: 2,
            enteredCount: 2,
            pausedCount: 0,
            filteredCount: 2,
            page: 1,
            pageSize: 50,
            totalPages: 1,
            groups: [],
            canManageExamAnswers: false,
            canEditContent: true,
            problemSummary: {
              pid: 202,
              outcome: 'accepted',
              acceptedCount: 2,
              attemptedCount: 3,
              totalAcceptedCount: 2,
              totalAttemptedCount: 3,
              matchedCount: 2,
              detailUnavailable: null,
            },
            items: [],
            teamItems: [
              {
                teamId: '66d300000000000000000001',
                name: '阿尔法队',
                active: true,
                inExpectedRoster: true,
                memberCount: 3,
                members: [
                  { uid: 1, uname: 'u1', studentId: 'S1', realName: '甲', isCaptain: true },
                  { uid: 2, uname: 'u2', studentId: 'S2', realName: '乙', isCaptain: false },
                  { uid: 3, uname: 'u3', studentId: 'S3', realName: '丙', isCaptain: false },
                ],
                groupIds: [],
                problemOutcome: 'accepted',
              },
              {
                teamId: '66d300000000000000000002',
                name: '历史停用队',
                active: false,
                inExpectedRoster: false,
                memberCount: 2,
                members: [],
                groupIds: [],
                problemOutcome: 'accepted',
              },
            ],
          });
        }
        return hydroError('该题目不属于当前题目集。', 400);
      }
      return hydroError('未知请求', 404);
    });

    const teamPayload = workbench('acm', ACM_ID, 'acm', 'team');
    const view = render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="acm" id={ACM_ID} enabled={false}>
          <StudentsTab
            payload={teamPayload}
            onNavigateTab={() => undefined}
            problemFilter={{ pid: 201, problemCode: 'A', problemLabel: '旧题', outcome: 'accepted' }}
          />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>,
    );

    // Switch immediately to pid 202 before slow pid 201 resolves
    view.rerender(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="acm" id={ACM_ID} enabled={false}>
          <StudentsTab
            payload={teamPayload}
            onNavigateTab={() => undefined}
            problemFilter={{ pid: 202, problemCode: 'B', problemLabel: '新题', outcome: 'accepted' }}
          />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText('阿尔法队')).toBeVisible();
    expect(screen.getByText('历史停用队')).toBeVisible();
    expect(screen.getByText('历史作答队伍')).toBeVisible();
    expect(screen.getByText('3 名队员')).toBeVisible();
    expect(screen.getByText(/通过 2 \/ 尝试 3 队/)).toBeVisible();

    // Now resolve the stale slow response for pid 201 -> MUST NOT overwrite pid 202!
    resolveSlow(jsonResponse({
      participationMode: 'team',
      rosterSource: 'entered_only',
      seatPlanMeta: null,
      warning: null,
      warningMessage: null,
      serverNow: '2026-10-16T08:00:00.000Z',
      contestEndAt: '2026-10-16T11:00:00.000Z',
      totalCount: 1,
      enteredCount: 1,
      pausedCount: 0,
      filteredCount: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
      groups: [],
      canManageExamAnswers: false,
      canEditContent: true,
      problemSummary: {
        pid: 201,
        outcome: 'accepted',
        acceptedCount: 1,
        attemptedCount: 1,
        totalAcceptedCount: 1,
        totalAttemptedCount: 1,
        matchedCount: 1,
        detailUnavailable: null,
      },
      items: [],
      teamItems: [
        {
          teamId: '66d300000000000000000099',
          name: '过期脏数据队',
          active: true,
          inExpectedRoster: true,
          memberCount: 1,
          members: [],
          groupIds: [],
          problemOutcome: 'accepted',
        },
      ],
    }));
    await waitFor(() => {
      expect(screen.getByText('阿尔法队')).toBeVisible();
    });
    expect(screen.queryByText('过期脏数据队')).toBeNull();

    // Switching to an invalid pid (400) clears previous restricted team rows immediately
    view.rerender(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="acm" id={ACM_ID} enabled={false}>
          <StudentsTab
            payload={teamPayload}
            onNavigateTab={() => undefined}
            problemFilter={{ pid: 9999, problemCode: 'Z', problemLabel: '失效题', outcome: 'accepted' }}
          />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>,
    );
    expect(await screen.findByText(/该题目不属于当前题目集/)).toBeVisible();
    expect(screen.queryByText('阿尔法队')).toBeNull();

    // Reload valid pid 202, then revoke roster & grade permissions -> restricted rows cleared immediately
    view.rerender(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="acm" id={ACM_ID} enabled={false}>
          <StudentsTab
            payload={teamPayload}
            onNavigateTab={() => undefined}
            problemFilter={{ pid: 202, problemCode: 'B', problemLabel: '新题', outcome: 'accepted' }}
          />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>,
    );
    expect(await screen.findByText('阿尔法队')).toBeVisible();

    const revokedPayload: TeachWorkbenchPayload = {
      ...teamPayload,
      capabilities: {
        canDelete: false,
        canShare: false,
        canGrade: false,
        canManageTeamBatches: false,
        isSystemAdmin: false,
        canPin: false,
        role: 'collaborator',
        preset: 'verifier',
        canViewGrades: false,
        canViewRoster: false,
        canViewCode: false,
        canExportAnswers: false,
        canExportStudentPapers: false,
        canVerify: true,
        canRejudgeRecords: false,
        canOperateRuntime: false,
        canManageExamAnswers: false,
        canEditContent: false,
        canManageCollaborators: false,
        canTransferOwner: false,
        canGenerateCopyShareCode: false,
        canGenerateCollabShareCode: false,
        canSelfRevoke: true,
      },
    };
    view.rerender(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="acm" id={ACM_ID} enabled={false}>
          <StudentsTab
            payload={revokedPayload}
            onNavigateTab={() => undefined}
            problemFilter={{ pid: 202, problemCode: 'B', problemLabel: '新题', outcome: 'accepted' }}
          />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>,
    );
    expect(await screen.findByText(/当前账号没有查看考生名单的权限/)).toBeVisible();
    expect(screen.queryByText('阿尔法队')).toBeNull();
  });

  it('denies edit_content-only collaborator access to plain exam roster without view_roster or manage_exam_answers (T05-B-05)', async () => {
    const requestedUrls: string[] = [];
    installFetch(({ url }) => {
      requestedUrls.push(`${url.pathname}${url.search}`);
      return hydroError('未知请求', 404);
    });

    const editContentOnlyPayload: TeachWorkbenchPayload = {
      ...workbench('exam', EXAM_ID, 'exam', 'individual'),
      capabilities: {
        canDelete: false,
        canShare: false,
        canGrade: false,
        canManageTeamBatches: false,
        isSystemAdmin: false,
        canPin: false,
        role: 'collaborator',
        preset: 'custom',
        canViewGrades: false,
        canViewRoster: false,
        canViewCode: false,
        canExportAnswers: false,
        canExportStudentPapers: false,
        canVerify: false,
        canRejudgeRecords: false,
        canOperateRuntime: false,
        canManageExamAnswers: false,
        canEditContent: true,
        canManageCollaborators: false,
        canTransferOwner: false,
        canGenerateCopyShareCode: false,
        canGenerateCollabShareCode: false,
        canSelfRevoke: true,
      },
    };

    render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={EXAM_ID} enabled={false}>
          <StudentsTab
            payload={editContentOnlyPayload}
            onNavigateTab={() => undefined}
            initialSection="roster"
            problemFilter={{ pid: 101, problemCode: 'P101', problemLabel: '禁止下钻题', outcome: 'accepted', fromOverview: true }}
          />
        </LegacySnapshotProvider>
        <DialogHost />
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText(/当前账号没有查看考生名单的权限/)).toBeVisible();
    expect(screen.queryByText(/当前按题目筛选/)).toBeNull();
    expect(requestedUrls.filter((path) => path.includes('/exam-roster'))).toHaveLength(0);
    expect(requestedUrls).toHaveLength(0);
  });

  it('opens shared StudentAnswerControlPanel sheet when clicking 管理作答 on a roster row and refreshes roster on write (ROOM.3)', async () => {
    const user = userEvent.setup();
    let paused = false;
    let controlVersion = 0;
    const requestedUrls: string[] = [];

    installFetch(({ method, url, body }) => {
      requestedUrls.push(`${method} ${url.pathname}`);
      if (method === 'GET' && url.pathname === `/teach/exam/${EXAM_ID}/exam-roster`) {
        return jsonResponse({
          participationMode: 'individual',
          rosterSource: 'seat_plan',
          seatPlanMeta: null,
          warning: null,
          warningMessage: null,
          serverNow: '2026-10-16T06:10:00.000Z',
          contestEndAt: '2026-10-16T08:00:00.000Z',
          totalCount: 1,
          enteredCount: 1,
          pausedCount: paused ? 1 : 0,
          filteredCount: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [],
          canManageExamAnswers: true,
          canEditContent: false,
          problemSummary: null,
          teamItems: [],
          items: [
            {
              uid: 501,
              uname: 'stu_501',
              studentId: '2026501',
              realName: '王同学',
              groupIds: [],
              inExpectedRoster: true,
              seat: { classroomId: 'c1', classroomName: '南楼 101', sourceSeatId: 's1', seatLabel: 'C03' },
              entered: true,
              firstEnteredAt: '2026-10-16T06:01:00.000Z',
              entryStage: 'answering',
              stage: 'answering',
              paused,
              pausedAt: paused ? '2026-10-16T06:11:00.000Z' : null,
              controlVersion,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: 1,
              roundState: 'open',
              closeReason: null,
              startedAt: '2026-10-16T06:01:00.000Z',
              baseDeadlineAt: '2026-10-16T08:00:00.000Z',
              effectiveDeadlineAt: '2026-10-16T08:00:00.000Z',
            },
          ],
        });
      }
      if (method === 'GET' && url.pathname === `/teach/exam/${EXAM_ID}/exam-control/501`) {
        return jsonResponse({
          domainId: 'system',
          tid: EXAM_ID,
          uid: 501,
          firstEnteredAt: '2026-10-16T06:01:00.000Z',
          paused,
          pausedAt: paused ? '2026-10-16T06:11:00.000Z' : null,
          pausedBy: paused ? 4 : null,
          controlVersion,
          networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
          vigilSync: null,
          entryStage: 'answering',
          roundNo: 1,
          roundState: 'open',
          closeReason: null,
          timeSnapshot: {
            serverNow: '2026-10-16T06:10:00.000Z',
            contestEndAt: '2026-10-16T08:00:00.000Z',
            postExamBufferMs: 0,
            contestBufferEndAt: '2026-10-16T08:00:00.000Z',
            baseDeadline: '2026-10-16T08:00:00.000Z',
            effectiveDeadline: '2026-10-16T08:00:00.000Z',
            browserUnlockAt: null,
            remainingMs: 6_600_000,
          },
          allowedActions: paused ? ['resume', 'extend_deadline'] : ['pause', 'extend_deadline'],
          feedbackFacts: {
            afterDeadlineFeedbackOpened: false,
            freePracticeOpened: false,
            answersOpened: false,
            objectiveNewFeedbackOpened: false,
            codeNewFeedbackOpened: false,
          },
          recentOps: [],
        });
      }
      if (method === 'POST' && url.pathname === `/teach/exam/${EXAM_ID}/exam-control`) {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        paused = parsed.action === 'pause';
        controlVersion += 1;
        return jsonResponse({
          ok: true,
          result: {
            ok: true,
            action: parsed.action,
            operationId: parsed.operationId,
            appliedAt: '2026-10-16T06:11:00.000Z',
            controlVersion,
            entryStage: 'answering',
            paused,
            roundNo: 1,
            closeReason: null,
            timeSnapshot: {
              serverNow: '2026-10-16T06:11:00.000Z',
              contestEndAt: '2026-10-16T08:00:00.000Z',
              postExamBufferMs: 0,
              contestBufferEndAt: '2026-10-16T08:00:00.000Z',
              baseDeadline: '2026-10-16T08:00:00.000Z',
              effectiveDeadline: '2026-10-16T08:00:00.000Z',
              browserUnlockAt: null,
              remainingMs: 6_540_000,
            },
            allowedActions: paused ? ['resume', 'extend_deadline'] : ['pause', 'extend_deadline'],
          },
        });
      }
      return hydroError('未知请求', 404);
    });

    const proctorPayload: TeachWorkbenchPayload = {
      ...workbench('exam', EXAM_ID, 'exam', 'individual'),
      capabilities: {
        canDelete: false,
        canShare: false,
        canGrade: false,
        canManageTeamBatches: false,
        isSystemAdmin: false,
        canPin: false,
        role: 'collaborator',
        preset: 'custom',
        canViewGrades: false,
        canViewRoster: false,
        canViewCode: false,
        canExportAnswers: false,
        canExportStudentPapers: false,
        canVerify: false,
        canRejudgeRecords: false,
        canOperateRuntime: false,
        canManageExamAnswers: true,
        canEditContent: false,
        canManageCollaborators: false,
        canTransferOwner: false,
        canGenerateCopyShareCode: false,
        canGenerateCollabShareCode: false,
        canSelfRevoke: true,
      },
    };

    render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={EXAM_ID} enabled={false}>
          <StudentsTab payload={proctorPayload} onNavigateTab={() => undefined} />
        </LegacySnapshotProvider>
        <DialogHost />
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText('王同学')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '管理作答' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('王同学')).toBeVisible();
    await user.click(await within(dialog).findByRole('button', { name: '暂停作答' }));

    await waitFor(() => {
      expect(requestedUrls.filter((u) => u === `GET /teach/exam/${EXAM_ID}/exam-roster`).length).toBeGreaterThanOrEqual(2);
    });
    expect(requestedUrls.some((u) => u.includes('/set-settings') || u.includes('/edit'))).toBe(false);
  });

  it('hides 管理作答 button for team contests (even without problemFilter) and draft sets so no invalid 400 GET fires (P2 #113)', async () => {
    const requestedUrls: string[] = [];
    installFetch(({ method, url }) => {
      requestedUrls.push(`${method} ${url.pathname}`);
      if (method === 'GET' && url.pathname.endsWith('/exam-roster')) {
        const isTeam = url.pathname.includes(ACM_ID);
        return jsonResponse({
          participationMode: isTeam ? 'team' : 'individual',
          rosterSource: 'groups',
          seatPlanMeta: null,
          warning: null,
          warningMessage: null,
          serverNow: '2026-10-16T06:10:00.000Z',
          contestEndAt: '2026-10-16T08:00:00.000Z',
          totalCount: 1,
          enteredCount: 1,
          pausedCount: 0,
          filteredCount: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [],
          canManageExamAnswers: true,
          canEditContent: false,
          problemSummary: null,
          teamItems: [],
          items: [
            {
              uid: 601,
              uname: 'stu_601',
              studentId: '2026601',
              realName: isTeam ? '团队赛考生' : '草稿考试考生',
              groupIds: [],
              inExpectedRoster: true,
              seat: null,
              entered: true,
              firstEnteredAt: '2026-10-16T06:01:00.000Z',
              entryStage: 'answering',
              stage: 'answering',
              paused: false,
              pausedAt: null,
              controlVersion: 0,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: 1,
              roundState: 'open',
              closeReason: null,
              startedAt: '2026-10-16T06:01:00.000Z',
              baseDeadlineAt: '2026-10-16T08:00:00.000Z',
              effectiveDeadlineAt: '2026-10-16T08:00:00.000Z',
            },
          ],
        });
      }
      return hydroError('未知请求', 404);
    });

    const teamProctorPayload: TeachWorkbenchPayload = {
      ...workbench('acm', ACM_ID, 'acm', 'team'),
      capabilities: {
        canDelete: false,
        canShare: false,
        canGrade: false,
        canManageTeamBatches: false,
        isSystemAdmin: false,
        canPin: false,
        role: 'collaborator',
        preset: 'custom',
        canViewGrades: false,
        canViewRoster: false,
        canViewCode: false,
        canExportAnswers: false,
        canExportStudentPapers: false,
        canVerify: false,
        canRejudgeRecords: false,
        canOperateRuntime: false,
        canManageExamAnswers: true,
        canEditContent: false,
        canManageCollaborators: false,
        canTransferOwner: false,
        canGenerateCopyShareCode: false,
        canGenerateCollabShareCode: false,
        canSelfRevoke: true,
      },
    };

    const view = render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="acm" id={ACM_ID} enabled={false}>
          <StudentsTab payload={teamProctorPayload} onNavigateTab={() => undefined} />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText('团队赛考生')).toBeVisible();
    expect(screen.queryByRole('button', { name: '管理作答' })).toBeNull();

    // Draft published-model exam also hides 管理作答
    const draftExamPayload: TeachWorkbenchPayload = {
      ...teamProctorPayload,
      container: {
        ...workbench('exam', EXAM_ID, 'exam', 'individual').container,
        setPublication: 'draft',
        setPurpose: 'exam',
      },
    };
    view.rerender(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={EXAM_ID} enabled={false}>
          <StudentsTab payload={draftExamPayload} onNavigateTab={() => undefined} />
        </LegacySnapshotProvider>
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText('草稿考试考生')).toBeVisible();
    expect(screen.queryByRole('button', { name: '管理作答' })).toBeNull();
    expect(requestedUrls.some((u) => u.includes('/exam-control'))).toBe(false);
  });

  it('debounces roster search input by 250ms instead of firing per keystroke (UI-08)', async () => {
    vi.useFakeTimers();
    try {
      const requestedUrls: string[] = [];
      installFetch(({ url }) => {
        if (url.pathname === `/teach/exam/${EXAM_ID}/exam-roster`) {
          requestedUrls.push(`${url.pathname}${url.search}`);
          return jsonResponse({
            participationMode: 'individual',
            rosterSource: 'seat_plan',
            seatPlanMeta: null,
            warning: null,
            warningMessage: null,
            serverNow: '2026-10-16T06:10:00.000Z',
            contestEndAt: '2026-10-16T08:00:00.000Z',
            totalCount: 1,
            enteredCount: 1,
            pausedCount: 0,
            filteredCount: 1,
            page: 1,
            pageSize: 50,
            totalPages: 1,
            groups: [{ id: 'g1', name: '计科一班' }],
            canManageExamAnswers: true,
            canEditContent: true,
            problemSummary: null,
            teamItems: [],
            items: [
              {
                uid: 701,
                uname: 'stu_701',
                studentId: '2024010101',
                realName: '防抖测试生',
                groupIds: ['g1'],
                inExpectedRoster: true,
                seat: null,
                entered: true,
                firstEnteredAt: '2026-10-16T06:01:00.000Z',
                entryStage: 'answering',
                stage: 'answering',
                paused: false,
                pausedAt: null,
                controlVersion: 0,
                networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
                roundNo: 1,
                roundState: 'open',
                closeReason: null,
                startedAt: '2026-10-16T06:01:00.000Z',
                baseDeadlineAt: '2026-10-16T08:00:00.000Z',
                effectiveDeadlineAt: '2026-10-16T08:00:00.000Z',
              },
            ],
          });
        }
        return hydroError('未知请求', 404);
      });

      render(<StudentsRosterView payload={workbench('exam', EXAM_ID, 'exam', 'individual')} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requestedUrls).toHaveLength(1);
      expect(screen.getByText('防抖测试生')).toBeVisible();

      const searchInput = screen.getByRole('textbox', { name: '搜索考生' });
      const digits = '2024010101';
      for (let i = 1; i <= digits.length; i += 1) {
        fireEvent.change(searchInput, { target: { value: digits.slice(0, i) } });
        act(() => {
          vi.advanceTimersByTime(10);
        });
      }
      // Still within 250ms of the last keystroke -> no search request fired yet
      expect(requestedUrls).toHaveLength(1);

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(requestedUrls).toHaveLength(1);

      await act(async () => {
        vi.advanceTimersByTime(50);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requestedUrls).toHaveLength(2);
      expect(requestedUrls[1]).toContain('q=2024010101');
      expect(requestedUrls[1]).toContain('page=1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps previous roster rows, group filter, and head counts mounted with light loading state during refetch, clearing only on container switch or error (UI-08)', async () => {
    const user = userEvent.setup();
    let resolveNext!: (response: Response) => void;
    let callCount = 0;

    const makeRosterResponse = (uid: number, name: string, totalCount: number) => jsonResponse({
      participationMode: 'individual',
      rosterSource: 'seat_plan',
      seatPlanMeta: null,
      warning: null,
      warningMessage: null,
      serverNow: '2026-10-16T06:10:00.000Z',
      contestEndAt: '2026-10-16T08:00:00.000Z',
      totalCount,
      enteredCount: totalCount,
      pausedCount: 0,
      filteredCount: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
      groups: [{ id: 'g1', name: '计科一班' }],
      canManageExamAnswers: true,
      canEditContent: true,
      problemSummary: null,
      teamItems: [],
      items: [
        {
          uid,
          uname: `stu_${uid}`,
          studentId: `2026${uid}`,
          realName: name,
          groupIds: ['g1'],
          inExpectedRoster: true,
          seat: null,
          entered: true,
          firstEnteredAt: '2026-10-16T06:01:00.000Z',
          entryStage: 'answering',
          stage: 'answering',
          paused: false,
          pausedAt: null,
          controlVersion: 0,
          networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
          roundNo: 1,
          roundState: 'open',
          closeReason: null,
          startedAt: '2026-10-16T06:01:00.000Z',
          baseDeadlineAt: '2026-10-16T08:00:00.000Z',
          effectiveDeadlineAt: '2026-10-16T08:00:00.000Z',
        },
      ],
    });

    installFetch(({ url }) => {
      if (url.pathname.endsWith('/exam-roster')) {
        callCount += 1;
        if (callCount === 1) return makeRosterResponse(801, '首批考生甲', 12);
        return new Promise<Response>((resolve) => {
          resolveNext = resolve;
        });
      }
      return hydroError('未知请求', 404);
    });

    const examPayload = workbench('exam', EXAM_ID, 'exam', 'individual');
    const view = render(<StudentsRosterView payload={examPayload} refreshSignal={0} />);

    expect(await screen.findByText('首批考生甲')).toBeVisible();
    expect(screen.getByText('名单 12 人')).toBeVisible();
    expect(screen.getByRole('combobox', { name: '按用户组筛选' })).toBeVisible();

    // Trigger refetch via refresh button -> previous table, group select, and head counts MUST stay mounted
    await user.click(screen.getByRole('button', { name: '刷新名单' }));
    await waitFor(() => {
      expect(callCount).toBe(2);
    });
    expect(screen.getByText('首批考生甲')).toBeVisible();
    expect(screen.getByText('名单 12 人')).toBeVisible();
    expect(screen.getByRole('combobox', { name: '按用户组筛选' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent(/更新中/);

    // Complete refetch -> updates cleanly and hides light loading indicator
    resolveNext(makeRosterResponse(802, '刷新后考生乙', 15));
    expect(await screen.findByText('刷新后考生乙')).toBeVisible();
    expect(screen.getByText('名单 15 人')).toBeVisible();
    expect(screen.queryByRole('status')).toBeNull();

    // Switching container clears previous container's data immediately while loading new container
    const otherPayload = workbench('exam', HOMEWORK_ID, 'exam', 'individual');
    view.rerender(<StudentsRosterView payload={otherPayload} refreshSignal={0} />);
    await waitFor(() => {
      expect(callCount).toBe(3);
    });
    expect(screen.queryByText('刷新后考生乙')).toBeNull();
    expect(screen.queryByText('名单 15 人')).toBeNull();

    // Resolving new container shows new data; subsequent error clears data
    resolveNext(makeRosterResponse(803, '新容器考生丙', 3));
    expect(await screen.findByText('新容器考生丙')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '刷新名单' }));
    await waitFor(() => {
      expect(callCount).toBe(4);
    });
    resolveNext(hydroError('服务端读取失败', 500));
    expect(await screen.findByText('服务端读取失败')).toBeVisible();
    expect(screen.queryByText('新容器考生丙')).toBeNull();
  });

  it('disables team-mode toggle in ConfiguredStudentsTab when free practice late policy is active (X1-B2 / T05-D-04)', async () => {
    const config = createDraftConfig('exam');
    config.publication = 'published';
    config.settings.codePolicy = 'acm';
    config.settings.late = { enabled: false, practice: true };

    installFetch(({ url, method }) => {
      if (method === 'GET' && url.pathname === `/teach/exam/${EXAM_ID}/set-settings`) {
        return jsonResponse({
          purpose: 'exam',
          rule: 'exam',
          entryMode: 'open',
          settings: config.settings,
          revision: 2,
          lockAt: null,
          basic: {
            title: '期中考试',
            content: '',
            beginAt: '2026-10-16T06:00:00.000Z',
            endAt: '2026-10-16T11:00:00.000Z',
            hidden: false,
            maintainer: [],
          },
          audience: {
            participantScopeMode: 'none',
            participantGroupIds: [],
            participantSchoolIds: [],
            hasInviteCode: false,
            participationMode: 'individual',
            participationRevision: 1,
            activeTeamCount: 0,
            teamModeClearConfirmation: '',
          },
          langs: [],
          languageOptions: [],
          groups: [],
          schools: [],
          contestOptions: {
            allowVirtual: false,
            allowPostContestView: true,
            allowPostContestPractice: false,
            allowPostContestSubmit: true,
            allowViewCode: false,
            allowPrint: false,
          },
          postExamBufferMinutes: 0,
          clientLoginBlockAfterMinutes: 30,
        });
      }
      return hydroError('未知请求', 404);
    });

    const payload: TeachWorkbenchPayload = {
      ...workbench('exam', EXAM_ID, 'exam', 'individual'),
      container: {
        ...workbench('exam', EXAM_ID, 'exam', 'individual').container,
        setPublication: 'published',
        setPurpose: 'exam',
        setCodePolicy: 'acm',
      },
    };
    renderTab(payload);

    const teamSwitch = await screen.findByRole('switch', { name: '组队参赛' });
    expect(teamSwitch).toBeDisabled();
    expect(screen.getByText(/自由补题/)).toBeVisible();
  });

  it('preserves /d/:domainId/ prefix on user-groups links in ConfiguredStudentsTab and LegacyStudentsTab (X1-B1 / O-T06-05)', async () => {
    window.history.replaceState(null, '', `/d/cs101/teach/homework/${HOMEWORK_ID}`);
    try {
      const config = createDraftConfig('exam');
      config.publication = 'published';
      installFetch(({ url, method }) => {
        if (method === 'GET' && url.pathname === `/d/cs101/teach/exam/${EXAM_ID}/set-settings`) {
          return jsonResponse({
            purpose: 'exam',
            rule: 'exam',
            entryMode: 'open',
            settings: config.settings,
            revision: 2,
            lockAt: null,
            audience: {
              participantScopeMode: 'none',
              participantGroupIds: [],
              participantSchoolIds: [],
              hasInviteCode: false,
              participationMode: 'individual',
              participationRevision: 1,
              activeTeamCount: 0,
              teamModeClearConfirmation: '',
            },
            langs: [],
            languageOptions: [],
            groups: [],
            schools: [],
            contestOptions: {
              allowVirtual: false,
              allowPostContestView: true,
              allowPostContestPractice: false,
              allowPostContestSubmit: true,
              allowViewCode: false,
              allowPrint: false,
            },
            postExamBufferMinutes: 0,
            clientLoginBlockAfterMinutes: 30,
          });
        }
        if (method === 'GET' && url.pathname === `/d/cs101/contest/${ACM_ID}/edit`) {
          return jsonResponse(contestRaw('acm'));
        }
        if (method === 'GET' && url.pathname === `/d/cs101/homework/${HOMEWORK_ID}/edit`) {
          return jsonResponse(homeworkRaw('mount'));
        }
        return hydroError(`unexpected ${url.pathname}`, 404);
      });

      const cfgPayload: TeachWorkbenchPayload = {
        ...workbench('exam', EXAM_ID, 'exam', 'individual'),
        container: {
          ...workbench('exam', EXAM_ID, 'exam', 'individual').container,
          setPublication: 'published',
          setPurpose: 'exam',
        },
      };
      renderTab(cfgPayload);
      expect(await screen.findByRole('link', { name: '管理用户组' })).toHaveAttribute('href', '/d/cs101/user-groups');

      cleanup();
      renderTab(workbench('acm', ACM_ID, 'acm', 'team'));
      expect(await screen.findByRole('link', { name: '打开我的用户组' })).toHaveAttribute('href', '/d/cs101/user-groups');

      cleanup();
      renderTab(workbench('homework', HOMEWORK_ID, 'homework', 'individual'));
      const hwLinks = await screen.findAllByRole('link', { name: '打开我的用户组' });
      expect(hwLinks.every((node) => node.getAttribute('href') === '/d/cs101/user-groups')).toBe(true);
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});

afterEach(() => {
  vi.useRealTimers();
});
