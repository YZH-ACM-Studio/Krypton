import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { TeachWorkbenchPage } from '@/pages/teach/workbench';
import { ProblemsTab } from '@/pages/teach/tabs/problems';
import { ManagementTab } from '@/pages/teach/tabs/management';
import { TeachCollaboratorsPanel } from '@/pages/teach/teach-collab-panel';
import { MyVerifyInboxPage } from '@/pages/permits/inbox';
import { parseTeachWorkbenchPayload, type TeachWorkbenchPayload } from '@/pages/teach/model';
import { WorkbenchDirtyProvider } from '@/pages/teach/settings-kit';

const CONTEST_ID = '64b7c3a2e4b0f96d1a2c3d99';

function makeBootstrap(pageData: unknown, templateName = 'teach_workbench.html'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-25T10:00:00.000Z',
    user: {
      id: 88,
      name: 'student_ta',
      mail: 'ta@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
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

function readonlyViewerPayload(overrides: Partial<TeachWorkbenchPayload['capabilities']> = {}): TeachWorkbenchPayload {
  return {
    container: {
      type: 'acm',
      id: CONTEST_ID,
      rule: 'acm',
      title: '冬季校赛',
      status: 'running',
      beginAt: '2026-12-25T08:00:00.000Z',
      endAt: '2026-12-25T14:00:00.000Z',
      durationMinutes: null,
      penaltySince: null,
      lockAt: null,
      audience: { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null },
      owner: { uid: 10, name: '张老师' },
      maintainers: [{ uid: 88, name: 'student_ta' }],
      createdAt: '2026-12-20T00:00:00.000Z',
      schoolShared: null,
      copiedFrom: null,
      examPassScore: null,
      examAttemptLimit: null,
      participationMode: 'individual',
      vigilEnabled: false,
      entryMode: 'open',
      links: {
        studentView: `/contest/${CONTEST_ID}`,
        scoreboard: `/contest/${CONTEST_ID}/scoreboard`,
        manage: null,
        users: null,
        clarification: null,
        grading: null,
        teams: null,
        balloon: null,
        print: null,
        code: overrides.canViewCode ? `/contest/${CONTEST_ID}/code` : null,
        files: `/contest/${CONTEST_ID}/management`,
        redemption: null,
      },
      setPublication: 'draft',
      setPurpose: 'contest',
      setCodePolicy: 'acm',
      setSummary: 'ACM 计分',
    },
    paper: {
      problems: [
        {
          docId: 1001,
          pid: 'P1001',
          title: '隐藏热身题',
          kind: 'programming',
          score: null,
          hidden: true,
          mine: false,
          difficulty: 2,
        },
      ],
      stages: null,
      examPaperQuotas: null,
    },
    stats: {
      participantCount: 12,
      startedCount: null,
      finalizedCount: null,
      submittedCount: 8,
      recordCount: 20,
      audienceCount: null,
      problemStats: [{ docId: 1001, accepted: 5, attempted: 8 }],
    },
    capabilities: {
      canDelete: false,
      canShare: false,
      canGrade: false,
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: false,
      role: 'collaborator',
      preset: 'viewer',
      canViewGrades: true,
      canViewRoster: true,
      canViewCode: false,
      canExportAnswers: false,
      canVerify: false,
      canRejudgeRecords: false,
      canOperateRuntime: false,
      canEditContent: false,
      canManageCollaborators: false,
      canTransferOwner: false,
      canGenerateCopyShareCode: false,
      canGenerateCollabShareCode: false,
      canSelfRevoke: true,
      ...overrides,
    },
  };
}

describe('read-only workbench, capability gating, unified collab panel & unified inbox', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exposes just the device action for explicitly assigned tuning with no legacy editor request', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ events: [] }));
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', `/teach/acm/${CONTEST_ID}`);
    const payload = readonlyViewerPayload({ canAdjustClientPerformance: true, canViewGrades: false, canViewRoster: false });
    payload.container.vigilEnabled = true;
    render(<BootstrapProvider bootstrap={makeBootstrap(payload)}><TeachWorkbenchPage /></BootstrapProvider>);
    expect(screen.queryByRole('tab', { name: '成绩' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '高级' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole('button', { name: '调整本场客户端性能' }));
    expect(await screen.findByText('暂无关联的机房考试活动。')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/api/admin/vigil/exams/${CONTEST_ID}/activities`);
  });

  it('renders read-only viewer workbench without fetching legacy /edit and hides edit/admin tabs & publish button', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', `/teach/acm/${CONTEST_ID}?tab=settings`);

    render(
      <BootstrapProvider bootstrap={makeBootstrap(readonlyViewerPayload())}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('只读查看')).toBeVisible();
    expect(screen.getByText(/只读模式，不可修改设置、题单或删除题目集/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '发布题目集' })).toBeNull();
    expect(screen.getByText('该题目集当前处于草稿状态，尚未发布。')).toBeVisible();

    // Visible tabs: overview, problems, students (roster-only via canViewRoster), grades; hidden: records, settings, management, advanced
    expect(screen.getByRole('tab', { name: '概况' })).toBeVisible();
    expect(screen.getByRole('tab', { name: /题目/ })).toBeVisible();
    expect(screen.getByRole('tab', { name: '学生与权限' })).toBeVisible();
    expect(screen.getByRole('tab', { name: '成绩' })).toBeVisible();
    expect(screen.queryByRole('tab', { name: '提交' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '设置' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '管理' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '高级' })).toBeNull();

    // Must never issue a legacy /edit fetch for read-only collaborators
    expect(fetchMock).not.toHaveBeenCalled();

    cleanup();
    // Collaborator WITH view_grades only (no view_roster / manage_exam_answers / edit_content) hides 学生与权限
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap(readonlyViewerPayload({ canViewRoster: false, canViewCode: true }))}
      >
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('tab', { name: '提交' })).toBeVisible();
    expect(screen.getByRole('tab', { name: '管理' })).toBeVisible();
    expect(screen.queryByRole('tab', { name: '学生与权限' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '设置' })).toBeNull();
  });

  it('rejects missing or contradictory statistics error information', () => {
    const payload = readonlyViewerPayload();
    expect(() => parseTeachWorkbenchPayload({ ...payload, stats: null })).toThrow('statsError');
    expect(() => parseTeachWorkbenchPayload({ ...payload, stats: null, statsError: ' ' })).toThrow('statsError');
    expect(() => parseTeachWorkbenchPayload({ ...payload, statsError: '学生的开卷时间无效。' })).toThrow('statsError');
  });

  it('shows the statistics error and still lets the teacher select one group for export', async () => {
    const user = userEvent.setup();
    const payload = readonlyViewerPayload();
    const data = {
      ...payload,
      container: {
        ...payload.container, type: 'exam', rule: 'exam', setPublication: null, setPurpose: null,
        setSummary: null, setCodePolicy: null,
      },
      stats: null,
      statsError: '学生的开卷时间无效。',
    };
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
      kind: 'preview', title: data.container.title, groups: [{ id: 'a', name: '一班' }, { id: 'b', name: '二班' }],
      students: [
        { uid: 11, uname: 's11', studentId: '11', realName: '甲', groupIds: ['a'], state: 'closed' },
        { uid: 12, uname: 's12', studentId: '12', realName: '乙', groupIds: ['b'], state: 'unstarted' },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', `/teach/exam/${CONTEST_ID}`);
    render(
      <BootstrapProvider bootstrap={makeBootstrap(data)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('学生的开卷时间无效。');
    expect(screen.queryByText('已开考')).toBeNull();
    expect(screen.queryByText('通过人数 / 尝试人数')).toBeNull();
    await user.click(screen.getByRole('button', { name: '导出' }));
    await user.click(screen.getByRole('checkbox', { name: '成绩单' }));
    await user.click(await screen.findByRole('checkbox', { name: '一班' }));
    expect(screen.getByText(/^1 人/)).toBeVisible();
    expect(screen.getByRole('button', { name: '下载文件' })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledWith(`/teach/exam/${CONTEST_ID}/student-export`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ kind: 'preview' }),
    }));
  });

  it('hides edit button and answer-key export options on ProblemsTab when viewer lacks edit_content & export_answers', async () => {
    const user = userEvent.setup();
    const payload = readonlyViewerPayload();
    render(
      <BootstrapProvider bootstrap={makeBootstrap(payload)}>
        <ProblemsTab payload={payload} onNavigateTab={() => undefined} />
      </BootstrapProvider>,
    );

    expect(screen.queryByRole('link', { name: /编辑题目/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /导出试卷/ }));
    expect(await screen.findByText('Word 空白卷')).toBeInTheDocument();
    expect(screen.getByText('打印空白卷')).toBeInTheDocument();
    expect(screen.queryByText('Word 答案卷')).toBeNull();
    expect(screen.queryByText('打印答案卷')).toBeNull();
  });

  it('shows only code export on ManagementTab for a view_code-only collaborator without operate_runtime', () => {
    const payload = readonlyViewerPayload({ canViewCode: true, canOperateRuntime: false, canEditContent: false });
    render(
      <BootstrapProvider bootstrap={makeBootstrap(payload)}>
        <WorkbenchDirtyProvider>
          <ManagementTab payload={payload} />
        </WorkbenchDirtyProvider>
      </BootstrapProvider>,
    );

    expect(screen.getByText('导出提交代码')).toBeVisible();
    expect(screen.queryByRole('tab', { name: '附件文件' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '参赛选手' })).toBeNull();
  });

  it('renders TeachCollaboratorsPanel with grantable capability constraints and syncProblemVerify toggle', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      owner: { uid: 10, name: '张老师' },
      canManage: true,
      grantableCapabilities: ['view_set', 'view_grades', 'verify_set', 'manage_collaborators'],
      canGrantSyncProblemVerify: true,
      collaborators: [
        {
          _id: '64b7c3a2e4b0f96d1a2c3daa',
          uid: 40,
          name: '李助教',
          preset: 'verifier',
          capabilities: ['view_set', 'verify_set'],
          syncProblemVerify: true,
          source: 'direct',
          note: '负责验题',
          revision: 1,
          grantedBy: 10,
          grantedByName: '张老师',
          grantedAt: '2026-12-25T09:00:00.000Z',
          updatedBy: 10,
          updatedAt: '2026-12-25T09:00:00.000Z',
          canEdit: true,
          canRevoke: true,
          canSelfRevoke: false,
        },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={makeBootstrap({})}>
        <TeachCollaboratorsPanel type="acm" id={CONTEST_ID} noun="比赛" defaultPreset="verifier" />
      </BootstrapProvider>,
    );

    expect(await screen.findByText('李助教')).toBeVisible();
    expect(screen.getByText('同步赛内验题')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '添加协作者' }));
    expect(await screen.findByText('同步授予赛内题目验题权')).toBeVisible();
    // Manager preset requires capabilities outside grantableCapabilities -> disabled
    expect(screen.getByRole('button', { name: /管理者/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /验题人/ })).not.toBeDisabled();
  });

  it('allows an explicit student paper grant even when the issuer holds no complete named preset', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      owner: { uid: 10, name: '张老师' },
      canManage: true,
      grantableCapabilities: ['view_set', 'manage_collaborators', 'export_student_papers', 'adjust_client_performance', 'approve_open_exception'],
      canGrantSyncProblemVerify: false,
      collaborators: [],
    })));
    render(
      <BootstrapProvider bootstrap={makeBootstrap({})}>
        <TeachCollaboratorsPanel type="exam" id={CONTEST_ID} />
      </BootstrapProvider>,
    );
    await user.click(await screen.findByRole('button', { name: '添加协作者' }));
    await user.click(screen.getByRole('button', { name: /^展开细粒度权限/, expanded: false }));
    const adjust = screen.getByRole('checkbox', { name: /调整本场客户端性能/ });
    const approve = screen.getByRole('checkbox', { name: /批准例外开卷/ });
    expect(adjust).not.toBeChecked();
    await user.click(adjust);
    expect(adjust).toBeChecked();
    expect(approve).not.toBeChecked();
    const papers = screen.getByRole('checkbox', { name: /导出学生答卷/ });
    expect(papers).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /导出带答案试卷/ })).toBeDisabled();
    await user.click(papers);
    expect(papers).toBeChecked();
  });

  it('renders unified /permits/inbox with top-level MiniTabs for 全部 / 题目协作 / 题目集协作', async () => {
    const user = userEvent.setup();
    const inboxData = {
      permits: [],
      contributions: [],
      teachCollaborations: [
        {
          _id: '64b7c3a2e4b0f96d1a2c3dbb',
          docType: 30,
          docId: CONTEST_ID,
          teachType: 'exam',
          title: '数据结构期末机考',
          status: 'upcoming',
          preset: 'ta',
          capabilities: ['view_set', 'view_grades', 'view_roster', 'view_code', 'grade_manual', 'operate_runtime'],
          syncProblemVerify: false,
          source: 'direct',
          note: '帮忙批改主观题',
          revision: 2,
          grantedBy: 10,
          grantedAt: '2026-12-25T09:00:00.000Z',
          workbenchUrl: `/teach/exam/${CONTEST_ID}`,
          canSelfRevoke: true,
        },
      ],
      pdict: {},
      udict: { 10: { _id: 10, uname: '张老师' } },
      tdict: {},
    };

    render(
      <BootstrapProvider bootstrap={makeBootstrap(inboxData, 'my_verify_inbox.html')}>
        <MyVerifyInboxPage />
      </BootstrapProvider>,
    );

    const scopeTabs = screen.getByRole('tablist', { name: '协作范围' });
    expect(scopeTabs).toBeVisible();
    await user.click(screen.getByRole('tab', { name: /题目集协作/ }));

    await waitFor(() => {
      expect(screen.getByText('数据结构期末机考')).toBeVisible();
    });
    expect(screen.getByRole('link', { name: /进入工作台/ })).toHaveAttribute('href', `/teach/exam/${CONTEST_ID}`);
    expect(screen.getByRole('button', { name: /退出协作/ })).toBeVisible();
  });

  it('shows students roster without editable config, hides grades/code/settings tabs, and trims overview/export for manage_exam_answers-only collaborators (A38/Q25/X03)', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`/teach/exam/${CONTEST_ID}/exam-roster`)) {
        return Response.json({
          rosterSource: 'seat_plan',
          seatPlanMeta: { eventId: 'evt-1', eventTitle: '期末上机', assignmentRevision: 1, publicationRevision: 1 },
          warning: null,
          warningMessage: null,
          serverNow: '2026-12-25T10:00:00.000Z',
          contestEndAt: '2026-12-25T14:00:00.000Z',
          totalCount: 1,
          enteredCount: 1,
          pausedCount: 1,
          filteredCount: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [],
          canManageExamAnswers: true,
          canEditContent: false,
          items: [
            {
              uid: 301,
              uname: 'stu_301',
              studentId: '2026301',
              realName: '候考考生甲',
              groupIds: [],
              inExpectedRoster: true,
              seat: { classroomId: 'c1', classroomName: '北楼 102', sourceSeatId: 's1', seatLabel: 'A01' },
              entered: true,
              firstEnteredAt: '2026-12-25T09:50:00.000Z',
              entryStage: 'entered_not_started',
              stage: 'entered_not_started',
              paused: true,
              pausedAt: '2026-12-25T09:45:00.000Z',
              controlVersion: 1,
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
      return Response.json({ error: { message: '不允许访问此接口。' } }, { status: 403 });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', `/teach/exam/${CONTEST_ID}?tab=students`);

    const proctorPayload: TeachWorkbenchPayload = {
      ...readonlyViewerPayload({
        preset: 'custom',
        canViewGrades: false,
        canViewRoster: false,
        canViewCode: false,
        canExportAnswers: false,
        canExportStudentPapers: false,
        canVerify: false,
        canGrade: false,
        canRejudgeRecords: false,
        canOperateRuntime: false,
        canManageExamAnswers: true,
        canEditContent: false,
        canManageCollaborators: false,
      }),
      container: {
        ...readonlyViewerPayload().container,
        type: 'exam',
        rule: 'exam',
        setPurpose: 'exam',
        links: {
          studentView: `/contest/${CONTEST_ID}`,
          scoreboard: null,
          manage: null,
          users: null,
          clarification: null,
          grading: null,
          teams: null,
          balloon: null,
          print: null,
          code: null,
          files: '',
          redemption: null,
        },
      },
      stats: {
        participantCount: 12,
        startedCount: 10,
        finalizedCount: 4,
        submittedCount: null,
        recordCount: null,
        audienceCount: 15,
        problemStats: null,
      },
    };

    render(
      <BootstrapProvider bootstrap={makeBootstrap(proctorPayload)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );

    // Visible tabs: 概况, 题目, 学生与权限 only
    expect(screen.getByRole('tab', { name: '概况' })).toBeVisible();
    expect(screen.getByRole('tab', { name: /题目/ })).toBeVisible();
    expect(screen.getByRole('tab', { name: '学生与权限' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: '成绩' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '提交' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '管理' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '设置' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '高级' })).toBeNull();

    // Renders minimal exam roster without opening editable config or fetching /set-settings or /edit
    expect(await screen.findByText('候考考生甲')).toBeVisible();
    expect(screen.getByText('北楼 102 · A01')).toBeVisible();
    expect(screen.getByText('已入场未开卷')).toBeVisible();
    expect(screen.getByText('已暂停')).toBeVisible();
    expect(screen.getByText(/当前仅具备本场「管理考生作答」权限/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.queryByRole('button', { name: '发布题目集' })).toBeNull();
    const fetchedUrls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(fetchedUrls.every((url) => url.startsWith(`/teach/exam/${CONTEST_ID}/exam-roster`))).toBe(true);
    expect(fetchedUrls.some((url) => url.includes('/set-settings') || url.includes('/edit') || url.includes('/participants'))).toBe(false);

    // Switching to overview shows no per-problem grades panel
    await user.click(screen.getByRole('tab', { name: '概况' }));
    expect(screen.queryByText('各题通过率')).toBeNull();

    // Export center hides grades, answers, and student papers
    await user.click(screen.getByRole('button', { name: '导出' }));
    expect(await screen.findByRole('checkbox', { name: /空白卷/ })).toBeVisible();
    expect(screen.queryByRole('checkbox', { name: /标准答案卷/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /成绩单/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /学生答卷/ })).toBeNull();
  });

  it('keeps manage_exam_answers unchecked in presets and respects grantableCapabilities in TeachCollaboratorsPanel (A36/X03)', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      owner: { uid: 10, name: '张老师' },
      canManage: true,
      grantableCapabilities: ['view_set', 'view_grades', 'view_roster', 'view_code', 'grade_manual', 'operate_runtime', 'manage_collaborators'],
      canGrantSyncProblemVerify: false,
      collaborators: [],
    })));
    render(
      <BootstrapProvider bootstrap={makeBootstrap({})}>
        <TeachCollaboratorsPanel type="exam" id={CONTEST_ID} />
      </BootstrapProvider>,
    );
    await user.click(await screen.findByRole('button', { name: '添加协作者' }));
    await user.click(screen.getByRole('button', { name: /^展开细粒度权限/, expanded: false }));
    const manageExamBox = screen.getByRole('checkbox', { name: /管理考生作答/ });
    expect(manageExamBox).not.toBeChecked();
    expect(manageExamBox).toBeDisabled();

    cleanup();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      owner: { uid: 10, name: '张老师' },
      canManage: true,
      grantableCapabilities: ['view_set', 'manage_exam_answers', 'manage_collaborators'],
      canGrantSyncProblemVerify: false,
      collaborators: [],
    })));
    render(
      <BootstrapProvider bootstrap={makeBootstrap({})}>
        <TeachCollaboratorsPanel type="exam" id={CONTEST_ID} />
      </BootstrapProvider>,
    );
    await user.click(await screen.findByRole('button', { name: '添加协作者' }));
    await user.click(screen.getByRole('button', { name: /^展开细粒度权限/, expanded: false }));
    const delegatedBox = screen.getByRole('checkbox', { name: /管理考生作答/ });
    expect(delegatedBox).not.toBeChecked();
    expect(delegatedBox).not.toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /查看榜单与成绩/ })).toBeDisabled();
    await user.click(delegatedBox);
    expect(delegatedBox).toBeChecked();
  });

  it('drills from overview pass-rate page 2 into students roster and restores exact section and page on return (A86/Q40)', async () => {
    const user = userEvent.setup();
    const rosterCalls: string[] = [];
    const poolProblems = Array.from({ length: 8 }, (_, index) => ({
      docId: 5001 + index,
      pid: `P${5001 + index}`,
      title: `池内题 ${index + 1}`,
      kind: 'single' as const,
      score: 2,
      hidden: false,
      mine: true,
      difficulty: 1,
    }));
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`/teach/exam/${CONTEST_ID}/exam-roster`)) {
        rosterCalls.push(url);
        return Response.json({
          participationMode: 'individual',
          rosterSource: 'groups',
          seatPlanMeta: null,
          warning: null,
          warningMessage: null,
          serverNow: '2026-12-25T10:00:00.000Z',
          contestEndAt: '2026-12-25T14:00:00.000Z',
          totalCount: 1,
          enteredCount: 1,
          pausedCount: 0,
          filteredCount: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          groups: [],
          canManageExamAnswers: false,
          canEditContent: false,
          problemSummary: {
            pid: 5007,
            outcome: 'accepted',
            acceptedCount: 3,
            attemptedCount: 5,
            totalAcceptedCount: 3,
            totalAttemptedCount: 5,
            matchedCount: 3,
            detailUnavailable: null,
          },
          teamItems: [],
          items: [
            {
              uid: 701,
              uname: 'stu_701',
              studentId: '2026701',
              realName: '赵六',
              groupIds: [],
              inExpectedRoster: true,
              seat: null,
              entered: true,
              firstEnteredAt: '2026-12-25T09:55:00.000Z',
              entryStage: 'finished',
              stage: 'handed_in',
              paused: false,
              pausedAt: null,
              controlVersion: 0,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: 1,
              roundState: 'closed',
              closeReason: 'student_hand_in',
              startedAt: '2026-12-25T09:56:00.000Z',
              baseDeadlineAt: '2026-12-25T14:00:00.000Z',
              effectiveDeadlineAt: '2026-12-25T14:00:00.000Z',
              problemOutcome: 'accepted',
            },
          ],
        });
      }
      return Response.json({ error: { message: '不允许访问。' } }, { status: 403 });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', `/teach/exam/${CONTEST_ID}`);

    const payload: TeachWorkbenchPayload = {
      ...readonlyViewerPayload({ canViewGrades: true, canViewRoster: true }),
      container: {
        ...readonlyViewerPayload().container,
        type: 'exam',
        rule: 'exam',
        setPublication: 'published',
        setPurpose: 'exam',
        setCodePolicy: 'highest',
      },
      paper: {
        problems: poolProblems,
        stages: null,
        examPaperQuotas: null,
        drawPools: [{ id: 'pool-a', name: '专项题池', kind: 'single', count: 2, pids: poolProblems.map((p) => p.docId) }],
      },
      stats: {
        participantCount: 5,
        startedCount: 5,
        finalizedCount: 4,
        submittedCount: 5,
        recordCount: 12,
        audienceCount: 10,
        problemStats: poolProblems.map((entry) => ({ docId: entry.docId, accepted: 3, attempted: 5 })),
      },
    };

    render(
      <BootstrapProvider bootstrap={makeBootstrap(payload)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );

    // 1. Enter pool-a and navigate to page 2 (items 7-8)
    await user.click(screen.getByRole('button', { name: /专项题池/ }));
    await user.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByText('7–8 / 8 道题')).toBeVisible();

    // 2. Click problem 7's accepted count -> enters students roster filtered by pid 5007
    await user.click(screen.getByRole('button', { name: '池内题 7 通过名单（3 人）' }));
    expect(await screen.findByText('赵六')).toBeVisible();
    expect(screen.getByRole('tab', { name: '学生与权限' })).toHaveAttribute('aria-selected', 'true');
    expect(rosterCalls.some((u) => u.includes('pid=5007') && u.includes('problemStatus=accepted'))).toBe(true);
    expect(window.location.search).not.toContain('赵六');
    expect(window.location.search).not.toContain('2026701');

    // 3. Return to overview -> restores EXACT pool-a AND page 2!
    await user.click(screen.getByRole('button', { name: /返回概况页/ }));
    expect(screen.getByRole('tab', { name: '概况' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('单选题 · 专项题池 · 8 抽 2')).toBeVisible();
    expect(screen.getByText('7–8 / 8 道题')).toBeVisible();
  });

  it('lets manage_exam_answers-only collaborator operate StudentAnswerControlPanel from workbench without touching grades/code/config (A38/X15)', async () => {
    const user = userEvent.setup();
    const seenUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      seenUrls.push(`${method} ${url}`);
      if (url.startsWith(`/teach/exam/${CONTEST_ID}/exam-roster`)) {
        return Response.json({
          participationMode: 'individual',
          rosterSource: 'seat_plan',
          seatPlanMeta: null,
          warning: null,
          warningMessage: null,
          serverNow: '2026-12-25T10:00:00.000Z',
          contestEndAt: '2026-12-25T14:00:00.000Z',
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
              uid: 301,
              uname: 'stu_301',
              studentId: '2026301',
              realName: '作答控制考生',
              groupIds: [],
              inExpectedRoster: true,
              seat: { classroomId: 'c1', classroomName: '北楼 102', sourceSeatId: 's1', seatLabel: 'A01' },
              entered: true,
              firstEnteredAt: '2026-12-25T09:50:00.000Z',
              entryStage: 'answering',
              stage: 'answering',
              paused: false,
              pausedAt: null,
              controlVersion: 0,
              networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
              roundNo: 1,
              roundState: 'open',
              closeReason: null,
              startedAt: '2026-12-25T09:51:00.000Z',
              baseDeadlineAt: '2026-12-25T14:00:00.000Z',
              effectiveDeadlineAt: '2026-12-25T14:00:00.000Z',
            },
          ],
        });
      }
      if (url === `/teach/exam/${CONTEST_ID}/exam-control/301`) {
        return Response.json({
          domainId: 'system',
          tid: CONTEST_ID,
          uid: 301,
          firstEnteredAt: '2026-12-25T09:50:00.000Z',
          paused: false,
          pausedAt: null,
          pausedBy: null,
          controlVersion: 0,
          networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
          vigilSync: null,
          entryStage: 'answering',
          roundNo: 1,
          roundState: 'open',
          closeReason: null,
          timeSnapshot: {
            serverNow: '2026-12-25T10:00:00.000Z',
            contestEndAt: '2026-12-25T14:00:00.000Z',
            postExamBufferMs: 0,
            contestBufferEndAt: '2026-12-25T14:00:00.000Z',
            baseDeadline: '2026-12-25T14:00:00.000Z',
            effectiveDeadline: '2026-12-25T14:00:00.000Z',
            browserUnlockAt: null,
            remainingMs: 14_400_000,
          },
          allowedActions: ['pause', 'extend_deadline'],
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
      if (method === 'POST' && url === `/teach/exam/${CONTEST_ID}/exam-control`) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          ok: true,
          result: {
            ok: true,
            action: body.action,
            operationId: body.operationId,
            appliedAt: '2026-12-25T10:01:00.000Z',
            controlVersion: 1,
            entryStage: 'answering',
            paused: true,
            roundNo: 1,
            closeReason: null,
            timeSnapshot: {
              serverNow: '2026-12-25T10:01:00.000Z',
              contestEndAt: '2026-12-25T14:00:00.000Z',
              postExamBufferMs: 0,
              contestBufferEndAt: '2026-12-25T14:00:00.000Z',
              baseDeadline: '2026-12-25T14:00:00.000Z',
              effectiveDeadline: '2026-12-25T14:00:00.000Z',
              browserUnlockAt: null,
              remainingMs: 14_340_000,
            },
            allowedActions: ['resume', 'extend_deadline'],
          },
        });
      }
      return Response.json({ error: { message: '不允许访问此接口。' } }, { status: 403 });
    });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(null, '', `/teach/exam/${CONTEST_ID}?tab=students`);

    const proctorPayload: TeachWorkbenchPayload = {
      ...readonlyViewerPayload({
        preset: 'custom',
        canViewGrades: false,
        canViewRoster: false,
        canViewCode: false,
        canExportAnswers: false,
        canExportStudentPapers: false,
        canVerify: false,
        canGrade: false,
        canRejudgeRecords: false,
        canOperateRuntime: false,
        canManageExamAnswers: true,
        canEditContent: false,
        canManageCollaborators: false,
      }),
      container: {
        ...readonlyViewerPayload().container,
        type: 'exam',
        rule: 'exam',
        setPublication: 'published',
        setPurpose: 'exam',
      },
    };

    render(
      <BootstrapProvider bootstrap={makeBootstrap(proctorPayload)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );

    await user.click(await screen.findByRole('button', { name: '管理作答' }));
    await user.click(await screen.findByRole('button', { name: '暂停作答' }));

    await waitFor(() => {
      expect(seenUrls.includes(`POST /teach/exam/${CONTEST_ID}/exam-control`)).toBe(true);
    });
    expect(
      seenUrls.some((u) =>
        u.includes('/set-settings')
        || u.includes('/edit')
        || u.includes('/participants')
        || u.includes('/rapid-passes')
        || u.includes('/code'),
      ),
    ).toBe(false);
  });

  it('gates grades, management, advanced tabs and overview quickTargets accurately across collaborator capabilities (T05-C-02 / T05-D-01 / T05-D-07)', () => {
    const userViewPayload = readonlyViewerPayload({
      canViewGrades: true,
      canViewRoster: true,
      canViewCode: false,
      canGrade: false,
      canRejudgeRecords: false,
    });
    window.history.replaceState(null, '', `/teach/acm/${CONTEST_ID}`);
    const view1 = render(
      <BootstrapProvider bootstrap={makeBootstrap(userViewPayload)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('button', { name: '全部提交' })).toBeNull();
    view1.unmount();

    // view_roster-only hides 成绩 on exam/homework/acm/oi while keeping it on practice
    const rosterOnlyExam: TeachWorkbenchPayload = {
      ...readonlyViewerPayload({ canViewRoster: true, canViewGrades: false, canGrade: false }),
      container: { ...readonlyViewerPayload().container, type: 'exam', rule: 'exam' },
    };
    const view2 = render(
      <BootstrapProvider bootstrap={makeBootstrap(rosterOnlyExam)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('tab', { name: '成绩' })).toBeNull();
    view2.unmount();

    const rosterOnlyPractice: TeachWorkbenchPayload = {
      ...readonlyViewerPayload({ canViewRoster: true, canViewGrades: false, canGrade: false }),
      container: {
        ...readonlyViewerPayload().container,
        type: 'practice',
        rule: 'practice',
        links: { ...readonlyViewerPayload().container.links, scoreboard: null },
      },
      paper: { problems: readonlyViewerPayload().paper.problems, stages: [], examPaperQuotas: null },
    };
    const view3 = render(
      <BootstrapProvider bootstrap={makeBootstrap(rosterOnlyPractice)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('tab', { name: '成绩' })).toBeVisible();
    view3.unmount();

    // view_code-only on legacy exam with links.code: null hides 管理 tab cleanly
    const legacyCodeOnlyExam: TeachWorkbenchPayload = {
      ...readonlyViewerPayload({ canViewCode: true, canViewGrades: false, canViewRoster: false }),
      container: {
        ...readonlyViewerPayload().container,
        type: 'exam',
        rule: 'exam',
        setPublication: null,
        setPurpose: null,
        setCodePolicy: null,
        links: { ...readonlyViewerPayload().container.links, code: null, files: '' },
      },
    };
    const view4 = render(
      <BootstrapProvider bootstrap={makeBootstrap(legacyCodeOnlyExam)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('tab', { name: '管理' })).toBeNull();
    view4.unmount();

    // manage_collaborators-only hides blank 高级 tab on practice and homework
    for (const containerType of ['practice', 'homework'] as const) {
      const collabPayload: TeachWorkbenchPayload = {
        ...readonlyViewerPayload({ canManageCollaborators: true, canViewGrades: false, canViewRoster: false }),
        container: {
          ...readonlyViewerPayload().container,
          type: containerType,
          rule: containerType,
          links: {
            ...readonlyViewerPayload().container.links,
            scoreboard: containerType === 'practice' ? null : '/homework/x/scoreboard',
            files: '',
            redemption: null,
            users: null,
            clarification: null,
          },
        },
        paper: { problems: readonlyViewerPayload().paper.problems, stages: containerType === 'practice' ? [] : null, examPaperQuotas: null },
      };
      const v = render(
        <BootstrapProvider bootstrap={makeBootstrap(collabPayload)}>
          <TeachWorkbenchPage />
        </BootstrapProvider>,
      );
      expect(screen.queryByRole('tab', { name: '高级' })).toBeNull();
      v.unmount();
    }
  });
});
