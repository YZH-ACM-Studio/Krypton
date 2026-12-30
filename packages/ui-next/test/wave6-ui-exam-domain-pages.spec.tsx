import { type ReactNode, useState } from 'react';
import { STATUS } from '@hydrooj/common';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  alertDialog,
  confirmDialog,
  confirmFormSubmit,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogHost,
  DialogTitle,
  promptDialog,
} from '@/components/ui/dialog';
import { BootstrapProvider, type KryptonBootstrap, type KryptonUrls, type KryptonUser } from '@/lib/bootstrap';
import { PRIV } from '@/lib/perms';
import { DomainEditPage, DomainGroupPage, DomainUserPage } from '@/pages/domain-manage';
import { DomainJoinApplicationsPage } from '@/pages/domain-misc';
import { ExamContestPage } from '@/pages/exam-mode/contest';
import { ExamModeHomePage } from '@/pages/exam-mode/index';
import { ContestWorkspaceContent, ContestWorkspacePage } from '@/pages/exam-mode/workspace';
import {
  ProblemFilesPage,
  ProblemImportPage,
  ProblemSolutionPage,
  ProblemStatisticsPage,
} from '@/pages/problem-manage';
import { ManageConfigPage, ManageScriptPage, ManageSettingPage } from '@/pages/system-manage';
import { RecordingDeleteDialog } from '@/pages/vigil/recording-delete-dialog';

const BASE_URLS: KryptonUrls = {
  home: '/',
  problems: '/p',
  contests: '/contest',
  homework: '/homework',
  training: '/training',
  ranking: '/ranking',
  discussions: '/discuss',
  domains: '/domain',
  messages: '/home/messages',
  login: '/login',
  register: '/register',
  logout: '/logout',
  settings: '/home/settings',
  security: '/home/security',
  files: '/home/files',
  records: '/record',
  domainDashboard: '/domain/dashboard',
  domainPermission: '/domain/permission',
  manage: '/manage',
  status: '/manage/status',
  problemDetail: '/p/__PID__',
  contestDetail: '/contest/__TID__',
  homeworkDetail: '/homework/__TID__',
  trainingDetail: '/training/__TID__',
  discussionDetail: '/discuss/__DID__',
  discussionNode: '/discuss/node/__NAME__',
  userDetail: '/user/__UID__',
  recordDetail: '/record/__RID__',
};

function makeUser(overrides: Partial<KryptonUser> = {}): KryptonUser {
  return {
    id: 2,
    name: 'root',
    mail: 'root@example.test',
    signedIn: true,
    theme: 'light',
    viewLang: 'zh',
    unreadMessages: 0,
    rp: 0,
    bio: '',
    priv: PRIV.PRIV_EDIT_SYSTEM,
    role: 'root',
    tfa: false,
    authn: false,
    pinnedDomains: [],
    canBrowseProblemBank: true,
    canViewDiscussion: true,
    ...overrides,
  };
}

function makeBootstrap(
  templateName: string,
  data: unknown,
  options: {
    user?: Partial<KryptonUser>;
    generatedAt?: string;
    udict?: KryptonBootstrap['udict'];
  } = {},
): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: options.generatedAt ?? '2026-12-24T08:00:00.000Z',
    user: makeUser(options.user),
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: BASE_URLS,
    udict: options.udict ?? {},
    page: { templateName, data },
  };
}

function renderWithBootstrap(
  node: ReactNode,
  templateName: string,
  data: unknown,
  options: {
    user?: Partial<KryptonUser>;
    generatedAt?: string;
    udict?: KryptonBootstrap['udict'];
  } = {},
) {
  return render(
    <BootstrapProvider bootstrap={makeBootstrap(templateName, data, options)}>
      {node}
    </BootstrapProvider>,
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function hydroErrorResponse(message: string, status = 400, name = 'ValidationError'): Response {
  return jsonResponse(
    {
      error: {
        name,
        errorCode: name,
        code: status,
        status,
        params: [],
        message,
      },
    },
    status,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  document.body.style.overflow = '';
  sessionStorage.clear();
});

/* ================================================================== */
/*  1. Problem Management Pages (src/pages/problem-manage.tsx)         */
/* ================================================================== */

describe('problem management pages', () => {
  it('renders ProblemFilesPage, supports selection/rename/generate/upload toggle, download error surface, and reference lock', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(hydroErrorResponse('测试数据打包失败', 500, 'SystemError'))
      .mockResolvedValueOnce(jsonResponse({ ok: true, active: [], canOverride: true }, 200));
    vi.stubGlobal('fetch', fetchMock);

    const filesData = {
      pdoc: { docId: 1001, pid: 'P1001', title: 'A + B Problem' },
      problemAuthoringCapabilities: {
        canEditContent: true,
        canEditData: true,
        canSubmitProblem: true,
      },
      testdata: [
        { name: '1.in', size: 128, lastModified: '2026-12-20T00:00:00.000Z' },
        { name: '1.out', size: 2048, lastModified: '2026-12-20T00:00:00.000Z' },
        { name: 'gen.cpp', size: 4096, lastModified: '2026-12-20T00:00:00.000Z' },
      ],
      additional_file: [
        { name: 'sample.pdf', size: 2 * 1024 * 1024, lastModified: '2026-12-20T00:00:00.000Z' },
      ],
    };

    const { unmount } = renderWithBootstrap(<ProblemFilesPage />, 'problem_files.html', filesData);

    expect(screen.getByRole('heading', { name: '测试数据' })).toBeInTheDocument();
    expect(screen.getByText('1.in')).toBeInTheDocument();
    expect(screen.getByText('128 B')).toBeInTheDocument();
    expect(screen.getByText('2.0 KB')).toBeInTheDocument();

    // Select first testdata checkbox -> action buttons appear
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]!);
    expect(screen.getByRole('button', { name: /下载 \(1\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /删除 \(1\)/ })).toBeInTheDocument();

    // Rename selected file -> opens inline rename form -> edit & cancel
    fireEvent.click(screen.getByRole('button', { name: /重命名/ }));
    expect(screen.getByRole('heading', { name: '重命名文件' })).toBeInTheDocument();
    const renameInput = document.querySelector<HTMLInputElement>('input[name="newNames"]')!;
    expect(renameInput).toHaveValue('1.in');
    fireEvent.change(renameInput, { target: { value: 'case1.in' } });
    expect(renameInput).toHaveValue('case1.in');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('heading', { name: '重命名文件' })).not.toBeInTheDocument();

    // Download fails -> surfaces error alert
    fireEvent.click(screen.getByRole('button', { name: /下载 \(1\)/ }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/下载失败/);
    });
    expect(consoleError).toHaveBeenCalled();

    // Expand generate testdata panel & upload toggle
    fireEvent.click(screen.getByRole('button', { name: '展开' }));
    expect(screen.getByRole('button', { name: /生成数据/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /上传/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /上传/ })).toHaveAttribute('aria-expanded', 'true');
    });
    unmount();

    // Reference problem + additional files section via query string
    window.history.replaceState(null, '', '/p/P1001/files?section=additional');
    renderWithBootstrap(<ProblemFilesPage />, 'problem_files.html', {
      ...filesData,
      reference: { pid: 'P1000' },
    });
    expect(screen.getByRole('heading', { name: '附加文件' })).toBeInTheDocument();
    expect(screen.getByText('此题目引用自其他题目，文件由源题目管理。')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'sample.pdf' })).toHaveAttribute('href', '/p/P1001/file/sample.pdf?type=additional_file');
    expect(screen.queryByRole('button', { name: /上传/ })).not.toBeInTheDocument();
  });

  it('renders ProblemSolutionPage, ProblemStatisticsPage, and ProblemImportPage with interactive forms', () => {
    const { unmount: unmountSol } = renderWithBootstrap(
      <ProblemSolutionPage />,
      'problem_solution.html',
      {
        pdoc: { docId: 1001, pid: 'P1001', title: '两数之和' },
        canCreateSolution: true,
        canVoteSolution: true,
        psdocs: [
          {
            _id: 'sol-1',
            owner: 5,
            vote: 7,
            content: '直接相加即可。',
            canEdit: true,
            canDelete: true,
            updateAt: '2026-12-20T00:00:00.000Z',
          },
        ],
        pssdict: { 'sol-1': { vote: 1 } },
      },
      { udict: { 5: { _id: 5, uname: 'alice' } } },
    );

    expect(screen.getByRole('heading', { name: '题解' })).toBeInTheDocument();
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消点赞' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: /发布题解/ }));
    expect(screen.getByRole('button', { name: '提交' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /编辑/ }));
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
    unmountSol();

    const { unmount: unmountStat } = renderWithBootstrap(
      <ProblemStatisticsPage />,
      'problem_statistics.html',
      {
        pdoc: { docId: 1001, pid: 'P1001', title: '两数之和' },
        rsdocs: [
          { _id: 'r1', uid: 5, time: 12, memory: 2048, length: 320, lang: 'cc.cc20' },
        ],
        types: ['time', 'memory', 'length'],
        langs: { 'cc.cc20': { display: 'C++20' } },
        sort: 'time',
        direction: 1,
        page: 1,
        pcount: 2,
      },
      { udict: { 5: { _id: 5, uname: 'alice' } } },
    );

    expect(screen.getByRole('heading', { name: '提交统计' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'alice' })).toHaveAttribute('href', '/user/5');
    expect(screen.getByText('12ms')).toBeInTheDocument();
    expect(screen.getByText('2KB')).toBeInTheDocument();
    expect(screen.getByText('320B')).toBeInTheDocument();
    unmountStat();

    renderWithBootstrap(<ProblemImportPage />, 'problem_import.html', {
      knowledgeMaps: [{ id: 'km-1', title: '算法导图' }],
      canKeepOriginalAuthor: true,
    });
    expect(screen.getByRole('heading', { name: '导入题目' })).toBeInTheDocument();
    expect(screen.getByLabelText('题目文件')).toHaveAttribute('accept', '.zip');
    expect(screen.getByText('保留题目包中的原出题人')).toBeInTheDocument();
  });
});

/* ================================================================== */
/*  2. Exam Mode Pages (index.tsx, workspace.tsx, contest.tsx)         */
/* ================================================================== */

describe('exam-mode pages', () => {
  it('renders live exam cards and waiting/upcoming empty state in ExamModeHomePage', () => {
    const futureStart = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const futureEnd = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

    const { unmount } = renderWithBootstrap(<ExamModeHomePage />, 'exam_mode_home.html', {
      user: { name: 'stu1', realName: '张三', studentId: '20240001' },
      exams: [
        {
          _id: 'ex-1',
          docId: 'exam-1',
          title: '数据结构期末机考',
          beginAt: '2026-12-24T07:00:00.000Z',
          endAt: '2026-12-24T10:00:00.000Z',
          approvalMode: 'strict',
          lockdownMode: true,
          pids: [101, 102, 103],
          attended: true,
          inWindow: true,
        },
      ],
    });

    expect(screen.getByText('当前有 1 场考试可进入')).toBeInTheDocument();
    expect(screen.getByText('张三')).toBeInTheDocument();
    expect(screen.getByText('数据结构期末机考')).toBeInTheDocument();
    expect(screen.getByText('3 题')).toBeInTheDocument();
    expect(screen.getByText('屏幕锁定')).toBeInTheDocument();
    expect(screen.getByText('人工审核')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /继续考试/ })).not.toBeDisabled();
    unmount();

    // Waiting state with upcoming exam hint
    renderWithBootstrap(<ExamModeHomePage />, 'exam_mode_home.html', {
      user: { name: 'stu1' },
      exams: [
        {
          _id: 'ex-next',
          docId: 'exam-next',
          title: '算法设计补考',
          beginAt: futureStart,
          endAt: futureEnd,
          pids: [201],
          attended: false,
          inWindow: false,
        },
      ],
    });
    expect(screen.getByText('等待考试开始')).toBeInTheDocument();
    expect(screen.getByText('下一场考试')).toBeInTheDocument();
    expect(screen.getByText('算法设计补考')).toBeInTheDocument();
  });

  it('renders ContestWorkspacePage and ContestWorkspaceContent across preview, team, and ended phases', () => {
    const { unmount } = renderWithBootstrap(
      <ContestWorkspacePage />,
      'contest_workspace.html',
      {
        previewMode: true,
        currentUserId: 2,
        tdoc: {
          docId: 'cid-1',
          title: 'ICPC 校内选拔赛',
          rule: 'acm',
          entryMode: 'client_required',
          beginAt: '2026-12-24T07:00:00.000Z',
          endAt: '2026-12-24T11:00:00.000Z',
          content: '请勿携带纸质资料以外的物品。',
          pids: [1001, 1002, 1003],
          allowPrint: true,
        },
        pdict: {
          1001: { docId: 1001, title: '热身题' },
          1002: { docId: 1002, title: '最短路径' },
          1003: { docId: 1003, title: '网络流' },
        },
        problemStatusByPid: {
          1001: { status: STATUS.STATUS_ACCEPTED },
          1002: { status: STATUS.STATUS_WRONG_ANSWER },
        },
        examMode: {
          enabled: false,
          teamRole: 'member',
          teamId: 'team-1',
          teamInfo: {
            teamId: 'team-1',
            name: '星辰小队',
            captainUid: 10,
            memberUids: [10, 11, 12],
            revision: 2,
          },
        },
      },
      { generatedAt: '2026-12-24T08:00:00.000Z' },
    );

    expect(screen.getByText('管理员预览模式')).toBeInTheDocument();
    expect(screen.getByText('XCPC')).toBeInTheDocument();
    expect(screen.getByText('进行中')).toBeInTheDocument();
    expect(screen.getByText('客户端强制')).toBeInTheDocument();
    expect(screen.getByText('星辰小队')).toBeInTheDocument();
    expect(screen.getByText('可看题与本队记录，不可运行或提交')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /热身题/ })).toHaveAttribute('href', '/p/1001?tid=cid-1');
    expect(screen.getByText('AC')).toBeInTheDocument();
    expect(screen.getByText('WA')).toBeInTheDocument();
    expect(screen.getByText('未提交')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /打印/ })).toHaveAttribute('href', '/contest/cid-1/print');
    expect(screen.getByRole('link', { name: /我的提交/ })).toHaveAttribute('href', '/record?tid=cid-1&uidOrName=2');
    unmount();

    // Ended contest with hidden problems before start message check
    renderWithBootstrap(
      <ContestWorkspaceContent />,
      'contest_workspace.html',
      {
        problemsHiddenBeforeStart: true,
        tdoc: {
          docId: 'cid-2',
          title: '已结束测试赛',
          rule: 'oi',
          beginAt: '2026-12-20T07:00:00.000Z',
          endAt: '2026-12-20T09:00:00.000Z',
          pids: [],
        },
        pdict: {},
      },
      { generatedAt: '2026-12-24T08:00:00.000Z' },
    );

    expect(screen.getByText('已结束')).toBeInTheDocument();
    expect(screen.getByText('考试还没开始，所以现在没有题目。')).toBeInTheDocument();
    expect(screen.getByText('该比赛已经结束。仍可查看题目与榜单，但无法提交。')).toBeInTheDocument();
  });

  it('renders ExamContestPage announcements template with broadcasts, questions, and clarification form', async () => {
    renderWithBootstrap(
      <ExamContestPage />,
      'exam_contest.html',
      {
        canSubmitClarification: true,
        previewMode: false,
        tdoc: {
          title: '程序设计竞赛',
          pids: Array.from({ length: 27 }, (_, index) => 501 + index),
          beginAt: '2026-12-24T07:00:00.000Z',
          endAt: '2026-12-24T11:00:00.000Z',
        },
        pdict: { 501: { title: '矩阵乘法' }, 527: { title: '最短路' } },
        tcdocs: [
          {
            _id: 'bc-1',
            owner: 0,
            subject: '0',
            content: 'A 题样例 2 已更正。',
            reply: [{ _id: 'r1', content: '请刷新页面。' }],
          },
          {
            _id: 'q-1',
            owner: 2,
            subject: '501',
            content: '矩阵元素范围是否包含负数？',
            reply: [{ _id: 'r2', content: '是的，请使用 64 位整数。' }],
          },
          { _id: 'q-2', owner: 2, subject: '527', content: '有负边吗？' },
        ],
        examMode: {
          tid: 'cid-9',
          title: '程序设计竞赛',
          section: 'announcements',
          contentTemplate: 'exam_announcements.html',
          allowPrint: true,
          beginAt: '2026-12-24T07:00:00.000Z',
          endAt: '2026-12-24T11:00:00.000Z',
        },
      },
      { generatedAt: '2026-12-24T08:00:00.000Z' },
    );

    expect(screen.getByRole('heading', { name: '公告与答疑' })).toBeInTheDocument();
    expect(screen.getByText('提交提问')).toBeInTheDocument();
    expect(screen.getAllByText('A. 矩阵乘法').length).toBeGreaterThan(0);
    expect(screen.getAllByText('AA. 最短路').length).toBeGreaterThan(0);
    expect(screen.getAllByText('比赛整体').length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.getByText('A 题样例 2 已更正。')).toBeInTheDocument();
      expect(screen.getByText('是的，请使用 64 位整数。')).toBeInTheDocument();
    });
  });
});

/* ================================================================== */
/*  3. RecordingDeleteDialog (src/pages/vigil/recording-delete-dialog) */
/* ================================================================== */

describe('recordingDeleteDialog', () => {
  it('enforces contest title confirmation before deleting and executes delete cleanly', async () => {
    const onOpenChange = vi.fn();
    const onDeleted = vi.fn();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          intent: 'intent-abc',
          expiresAt: '2026-12-24T09:00:00.000Z',
          scope: 'contest',
          contestTitle: '期末机考 A 卷',
          count: 4,
          totalBytes: 5 * 1024 * 1024,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          deleted: 4,
          missing: 0,
          failures: [],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <RecordingDeleteDialog
        open
        onOpenChange={onOpenChange}
        scope={{ cid: 'cid-42' }}
        onDeleted={onDeleted}
      />,
    );

    expect(screen.getByText('正在预检…')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText(/将永久删除 4 个文件（5\.0 MB）/)).toBeInTheDocument();
    });

    const confirmBtn = screen.getByRole('button', { name: '确认永久删除' });
    expect(confirmBtn).toBeDisabled();

    const titleInput = screen.getByLabelText(/输入比赛名“期末机考 A 卷”确认/);
    fireEvent.change(titleInput, { target: { value: '错误的比赛名' } });
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(titleInput, { target: { value: '期末机考 A 卷' } });
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(onDeleted).toHaveBeenCalledTimes(1);
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    const [, init] = fetchMock.mock.calls[1]!;
    const body = init?.body as URLSearchParams;
    expect(body.get('cid')).toBe('cid-42');
    expect(body.get('intent')).toBe('intent-abc');
    expect(body.get('confirmTitle')).toBe('期末机考 A 卷');
  });

  it('fails closed on preview error, zero-file preview, and partial delete failures', async () => {
    const onOpenChange = vi.fn();
    const onDeleted = vi.fn();
    const fetchMock = vi
      .fn<typeof fetch>()
      // 1. Preview fails
      .mockResolvedValueOnce(hydroErrorResponse('Vigil 节点不可达', 502, 'UpstreamError'))
      // 2. Preview returns 0 files
      .mockResolvedValueOnce(
        jsonResponse({
          intent: 'intent-empty',
          expiresAt: '2026-12-24T09:00:00.000Z',
          scope: 'recording',
          contestTitle: '测试赛',
          count: 0,
          totalBytes: 0,
        }),
      )
      // 3. Student-scope preview succeeds, delete returns partial failure
      .mockResolvedValueOnce(
        jsonResponse({
          intent: 'intent-partial',
          expiresAt: '2026-12-24T09:00:00.000Z',
          scope: 'student',
          contestTitle: '测试赛',
          count: 2,
          totalBytes: 2 * 1024 * 1024 * 1024,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          deleted: 1,
          missing: 0,
          failures: [{ recordingId: 'rec-9', error: '对象存储超时' }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(
      <RecordingDeleteDialog
        open
        onOpenChange={onOpenChange}
        scope={{ cid: 'cid-1', recordingId: 'rec-1' }}
        onDeleted={onDeleted}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Vigil 节点不可达');
    });
    expect(screen.getByRole('button', { name: '确认永久删除' })).toBeDisabled();

    // Zero count preview keeps confirm disabled
    rerender(
      <RecordingDeleteDialog
        open
        onOpenChange={onOpenChange}
        scope={{ cid: 'cid-1', recordingId: 'rec-empty' }}
        onDeleted={onDeleted}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/将永久删除 0 个文件/)).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '确认永久删除' })).toBeDisabled();

    // Partial failure keeps dialog open and reports per-recording error
    rerender(
      <RecordingDeleteDialog
        open
        onOpenChange={onOpenChange}
        scope={{ cid: 'cid-1', ojUserId: 7 }}
        onDeleted={onDeleted}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/将永久删除 2 个文件（2\.0 GB）/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '确认永久删除' }));
    await waitFor(() => {
      expect(screen.getByText('部分删除失败：rec-9: 对象存储超时')).toBeInTheDocument();
    });
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

/* ================================================================== */
/*  4. Domain Management Pages (src/pages/domain-manage.tsx)           */
/* ================================================================== */

describe('domain management pages', () => {
  it('renders DomainEditPage grouped settings while filtering hidden flags and respecting disabled flags', () => {
    renderWithBootstrap(<DomainEditPage />, 'domain_edit.html', {
      current: { name: '信息学院', allowJoin: true, maxUpload: 20 },
      settings: [
        { key: 'name', family: 'setting_domain', name: '域名称', type: 'text', flag: 0 },
        { key: 'allowJoin', family: 'setting_domain', name: '允许自由加入', type: 'boolean', flag: 0 },
        { key: 'maxUpload', family: 'setting_storage', name: '上传上限', type: 'number', flag: 2 },
        { key: 'internalSecret', family: 'setting_domain', name: '隐藏项', type: 'text', flag: 1 },
      ],
    });

    expect(screen.getByRole('heading', { name: '编辑域' })).toBeInTheDocument();
    expect(screen.getByText('域信息')).toBeInTheDocument();
    expect(screen.getByText('存储')).toBeInTheDocument();
    expect(screen.getByDisplayValue('信息学院')).toBeInTheDocument();
    expect(screen.getByDisplayValue('20')).toBeDisabled();
    expect(screen.queryByText('隐藏项')).not.toBeInTheDocument();
  });

  it('renders DomainUserPage roster, search filtering, owner protection, bulk select, and add/remove dialogs', () => {
    renderWithBootstrap(<DomainUserPage />, 'domain_user.html', {
      domain: { name: '计科实验域', owner: 2 },
      roles: [{ _id: 'root' }, { _id: 'teacher' }, { _id: 'default' }, { _id: 'guest' }],
      rudocs: {
        root: [{ _id: 2, uname: 'root', displayName: '站长', joined: true }],
        teacher: [{ _id: 10, uname: 'li_prof', displayName: '李老师', joined: true }],
        default: [{ _id: 20, uname: 'stu_wang', displayName: '王同学', joined: false }],
      },
    });

    expect(screen.getByRole('heading', { name: '域用户' })).toBeInTheDocument();
    expect(screen.getAllByText('域所有者').length).toBeGreaterThan(0);

    // Owner cannot be selected or removed
    const ownerCheckboxes = screen.getAllByLabelText('选择 站长');
    expect(ownerCheckboxes.every((cb) => cb.hasAttribute('disabled'))).toBe(true);

    // Select non-owner member -> bulk action bar appears
    const studentCheckbox = screen.getAllByLabelText('选择 王同学')[0]!;
    fireEvent.click(studentCheckbox);
    expect(screen.getByText(/名当前页用户/)).toBeInTheDocument();

    // Open remove confirmation dialog from bulk bar
    fireEvent.click(screen.getByRole('button', { name: '移除' }));
    const removeDialog = screen.getByRole('dialog');
    expect(within(removeDialog).getByText('确认移除域用户')).toBeInTheDocument();
    expect(within(removeDialog).getByRole('button', { name: /移除 1 名用户/ })).toBeInTheDocument();
    fireEvent.click(within(removeDialog).getByRole('button', { name: '取消' }));

    // Search filters roster cleanly
    const searchBox = screen.getByLabelText('搜索域用户');
    fireEvent.change(searchBox, { target: { value: 'li_prof' } });
    const table = screen.getByRole('table');
    expect(within(table).getByText('李老师')).toBeInTheDocument();
    expect(within(table).queryByText('王同学')).not.toBeInTheDocument();

    // Open add users dialog
    fireEvent.click(screen.getByRole('button', { name: /添加或更新用户/ }));
    const addDialog = screen.getByRole('dialog');
    expect(within(addDialog).getByText('添加或更新域用户')).toBeInTheDocument();
    expect(within(addDialog).getByRole('button', { name: /保存用户/ })).toBeDisabled();
  });

  it('renders DomainGroupPage import/export toggles, inline editing, and error surface on save failure', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(hydroErrorResponse('用户组写入被拒绝', 403, 'PermissionError'));
    vi.stubGlobal('fetch', fetchMock);

    renderWithBootstrap(<DomainGroupPage />, 'domain_group.html', {
      groups: [
        { name: 'acm-team', uids: [101, 102] },
        { name: 'freshmen', uids: [201] },
      ],
    });

    expect(screen.getByRole('heading', { level: 1, name: '用户组' })).toBeInTheDocument();

    // Toggle export and verify serialized CSV
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    const exportTextarea = document.querySelector<HTMLTextAreaElement>('textarea[readonly]');
    expect(exportTextarea).not.toBeNull();
    expect(exportTextarea?.value).toBe('acm-team,101,102\nfreshmen,201');

    // Toggle import panel
    fireEvent.click(screen.getByRole('button', { name: '导入' }));
    expect(screen.getByPlaceholderText(/group1,1001,1002/)).toBeInTheDocument();

    // Edit inline UIDs and trigger saveAllGroups -> surfaces error via alertDialog
    const uidInput = screen.getByDisplayValue('101,102');
    fireEvent.change(uidInput, { target: { value: '101,102,103' } });
    fireEvent.click(screen.getByRole('button', { name: /保存全部/ }));

    await waitFor(() => {
      expect(screen.getByText('用户组写入被拒绝')).toBeInTheDocument();
    });
  });

  it('hydrates DomainJoinApplicationsPage group value and preserves /d/:domainId join URL (#33:T01-D-07, #83:T01A-09)', () => {
    window.history.replaceState(null, '', '/d/lab/domain/join_applications');
    const first = renderWithBootstrap(<DomainJoinApplicationsPage />, 'domain_join_applications.html', {
      joinSettings: { method: 2, role: 'student', group: 'cs101', code: 'ABC' },
      rolesWithText: [['default', 'default'], ['student', 'student']],
      expirations: { '-1': 'keep', 0: 'forever' },
      url_prefix: 'https://oj.test/',
    });

    expect(document.querySelector<HTMLInputElement>('input[name="group"]')?.value).toBe('cs101');
    expect(screen.getByText('https://oj.test/d/lab/domain/join?code=ABC')).toBeInTheDocument();
    first.unmount();

    renderWithBootstrap(<DomainJoinApplicationsPage />, 'domain_join_applications.html', {
      joinSettings: { method: 2, role: 'student', group: 'cs101', code: 'ABC' },
      rolesWithText: [['default', 'default'], ['student', 'student']],
      expirations: { '-1': 'keep', 0: 'forever' },
      url_prefix: 'https://lab.oj.test/',
      joinUrl: 'https://lab.oj.test/domain/join?code=ABC',
    });
    expect(screen.getByText('https://lab.oj.test/domain/join?code=ABC')).toBeInTheDocument();
  });

  it('surfaces errors via alertDialog and guards busy state on DomainGroupPage importGroups and bulk delete (#48:T01-C-06)', async () => {
    let rejectPending!: (res: Response) => void;
    const deferred = new Promise<Response>((resolve) => {
      rejectPending = resolve;
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(deferred)
      .mockResolvedValueOnce(hydroErrorResponse('批量删除被拒绝', 403, 'PermissionError'));
    vi.stubGlobal('fetch', fetchMock);

    renderWithBootstrap(<DomainGroupPage />, 'domain_group.html', {
      groups: [
        { name: 'acm-team', uids: [101, 102] },
        { name: 'freshmen', uids: [201] },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: '导入' }));
    const importTextarea = screen.getByPlaceholderText(/group1,1001,1002/);
    fireEvent.change(importTextarea, { target: { value: 'acm-team,101,103' } });
    const importForm = importTextarea.closest('form')!;
    const submitImportBtn = within(importForm).getByRole('button', { name: '导入' });
    fireEvent.submit(importForm);

    await waitFor(() => {
      expect(submitImportBtn).toBeDisabled();
    });
    rejectPending(hydroErrorResponse('导入用户组失败', 403, 'PermissionError'));

    await waitFor(() => {
      expect(screen.getByText('导入用户组失败')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    const firstRowCheckbox = screen.getAllByRole('checkbox')[0]!;
    fireEvent.click(firstRowCheckbox);
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }));
    const confirmModal = await screen.findByRole('dialog');
    fireEvent.click(within(confirmModal).getByRole('button', { name: '确认' }));

    await waitFor(() => {
      expect(screen.getByText('批量删除被拒绝')).toBeInTheDocument();
    });
  });
});

/* ================================================================== */
/*  5. System Management Pages (src/pages/system-manage.tsx)           */
/* ================================================================== */

describe('system management pages', () => {
  it('renders ManageSettingPage grouped fields with booleanKeys hidden markers and disabled gating', () => {
    renderWithBootstrap(<ManageSettingPage />, 'manage_setting.html', {
      current: { 'server.host': '0.0.0.0', 'server.xff': true, 'limits.port': 8888 },
      settings: [
        { key: 'server.host', family: 'setting_server', name: '监听地址', type: 'text', flag: 0 },
        { key: 'server.xff', family: 'setting_server', name: '信任代理头', type: 'boolean', flag: 0 },
        { key: 'limits.port', family: 'setting_limits', name: '端口', type: 'number', flag: 2 },
        { key: 'hidden.flag', family: 'setting_server', name: '不可见项', type: 'text', flag: 1 },
      ],
    });

    expect(screen.getByRole('heading', { level: 1, name: '系统设置' })).toBeInTheDocument();
    expect(screen.getByText('服务器')).toBeInTheDocument();
    expect(screen.getByText('限制')).toBeInTheDocument();
    expect(screen.getByDisplayValue('0.0.0.0')).toBeInTheDocument();
    expect(screen.getByDisplayValue('8888')).toBeDisabled();
    expect(screen.queryByText('不可见项')).not.toBeInTheDocument();
    expect(document.querySelector('input[type="hidden"][name="booleanKeys.server.xff"]')).not.toBeNull();
  });

  it('masks FLAG_SECRET settings in ManageSettingPage even when type is text', () => {
    renderWithBootstrap(<ManageSettingPage />, 'manage_setting.html', {
      current: { 'smtp.pass': 'leaked-plaintext' },
      settings: [
        { key: 'smtp.pass', family: 'setting_smtp', name: 'SMTP 密码', type: 'text', flag: 4 },
      ],
    });

    const input = document.querySelector<HTMLInputElement>('input[name="smtp.pass"]');
    expect(input).not.toBeNull();
    expect(input?.type).toBe('password');
    expect(input?.value).toBe('');
  });

  it('renders ManageConfigPage visual schema editor, syncs hidden YAML, preserves [hidden] secret after clear, and surfaces parse error on invalid YAML', () => {
    const schema = {
      uid: 1,
      refs: {
        1: {
          type: 'object',
          dict: {
            siteTitle: 2,
            apiSecret: 3,
            maxWorkers: 4,
            strictMode: 5,
            version: 6,
          },
        },
        2: { type: 'string', meta: { description: { zh: '站点标题' } } },
        3: { type: 'string', meta: { secret: true, description: '密钥' } },
        4: { type: 'number', meta: { description: '最大并发数' } },
        5: { type: 'boolean', meta: { description: '严格校验' } },
        6: { type: 'const', value: 'v2' },
      },
    };

    renderWithBootstrap(<ManageConfigPage />, 'manage_config.html', {
      schema,
      value: 'siteTitle: Krypton\napiSecret: "[hidden]"\nmaxWorkers: 4\nstrictMode: true\n',
    });

    expect(screen.getByRole('heading', { name: '系统配置' })).toBeInTheDocument();
    expect(screen.getByText('站点标题')).toBeInTheDocument();
    expect(screen.getByText('v2')).toBeInTheDocument();
    const secretInput = screen.getByPlaceholderText('（已设置，留空保持不变）') as HTMLInputElement;
    expect(secretInput).toHaveAttribute('type', 'password');

    // Typing then clearing a secret that started as [hidden] restores [hidden] in hidden YAML
    const hiddenYaml = document.querySelector<HTMLInputElement>('input[type="hidden"][name="value"]');
    fireEvent.change(secretInput, { target: { value: 'x' } });
    expect(hiddenYaml?.value).toContain('apiSecret: x');
    fireEvent.change(secretInput, { target: { value: '' } });
    expect(hiddenYaml?.value).toContain('apiSecret: "[hidden]"');

    // Editing a visual field updates the hidden YAML value
    const titleInput = screen.getByDisplayValue('Krypton');
    fireEvent.change(titleInput, { target: { value: 'Krypton Pro' } });
    expect(hiddenYaml?.value).toContain('siteTitle: Krypton Pro');

    // Switch to YAML tab, enter invalid YAML, switch back to visual -> parse error alert
    fireEvent.click(screen.getByRole('tab', { name: 'YAML' }));
    const yamlEditor = screen.getByRole('textbox');
    fireEvent.change(yamlEditor, { target: { value: 'broken: [unclosed' } });
    fireEvent.click(screen.getByRole('tab', { name: '可视化' }));
    expect(screen.getByRole('alert')).toHaveTextContent('YAML 解析失败');
  });

  it('renders ManageScriptPage visible scripts with optional args input and empty state', () => {
    const { unmount } = renderWithBootstrap(<ManageScriptPage />, 'manage_script.html', {
      scripts: {
        rebuild_stats: { description: '重算全站统计', validate: { type: 'object' } },
        hidden_script: { description: '内部脚本', hidden: true },
      },
    });
    expect(screen.getByText('rebuild_stats')).toBeInTheDocument();
    expect(screen.getByText('重算全站统计')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('{"key": "value"}')).toBeInTheDocument();
    expect(screen.queryByText('hidden_script')).not.toBeInTheDocument();
    unmount();

    renderWithBootstrap(<ManageScriptPage />, 'manage_script.html', { scripts: {} });
    expect(screen.getByText('暂无可用脚本')).toBeInTheDocument();
  });
});

/* ================================================================== */
/*  6. Dialog & DialogHost (src/components/ui/dialog.tsx)              */
/* ================================================================== */

describe('dialog and DialogHost behavioral coverage', () => {
  it('handles Escape close, nested overlay priority, Tab focus trap, body scroll lock, and form wrapping', () => {
    function NestedDialogHarness() {
      const [outerOpen, setOuterOpen] = useState(true);
      const [innerOpen, setInnerOpen] = useState(true);
      return (
        <div>
          <button type="button">背景按钮</button>
          <Dialog open={outerOpen} onOpenChange={setOuterOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>外层弹窗</DialogTitle>
                <DialogDescription>外层说明</DialogDescription>
              </DialogHeader>
              <form onSubmit={(event) => event.preventDefault()}>
                <DialogBody>
                  <button type="button">外层第一个按钮</button>
                </DialogBody>
                <DialogFooter>
                  <DialogClose>关闭外层</DialogClose>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
          <Dialog open={innerOpen} onOpenChange={setInnerOpen} closeOnOverlayClick={false}>
            <DialogContent size="sm" showCloseButton={false}>
              <DialogHeader>
                <DialogTitle>内层弹窗</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <button type="button">内层首焦点</button>
                <button type="button">内层末焦点</button>
              </DialogBody>
            </DialogContent>
          </Dialog>
        </div>
      );
    }

    render(<NestedDialogHarness />);

    expect(document.body.style.overflow).toBe('hidden');
    expect(screen.getAllByRole('dialog')).toHaveLength(2);

    // Tab focus trap cycles within topmost (inner) dialog
    const firstBtn = screen.getByRole('button', { name: '内层首焦点' });
    const lastBtn = screen.getByRole('button', { name: '内层末焦点' });
    lastBtn.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(firstBtn);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastBtn);

    // First Escape closes ONLY the topmost inner dialog
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByText('外层弹窗')).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');

    // Second Escape closes the outer dialog and restores body overflow
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('');
  });

  it('resolves confirmDialog, alertDialog, promptDialog, FIFO queue, Escape cancel, and confirmFormSubmit via DialogHost', async () => {
    // Fail-closed when DialogHost is not mounted
    expect(() => alertDialog('未挂载')).toThrow('DialogHost is not mounted');

    render(<DialogHost />);

    // Queue confirm (destructive) + alert + prompt sequentially
    let confirmPromise!: Promise<boolean>;
    let alertPromise!: Promise<void>;
    let promptPromise!: Promise<string | null>;

    act(() => {
      confirmPromise = confirmDialog('确认删除该项目？', {
        title: '危险操作',
        confirmLabel: '确认删除',
        cancelLabel: '保留',
        destructive: true,
      });
      alertPromise = alertDialog('已完成同步', { title: '同步提示', confirmLabel: '好的' });
      promptPromise = promptDialog('请输入新名称', {
        title: '重命名',
        defaultValue: '旧名称',
        placeholder: '输入名称',
      });
    });

    // 1. Confirm dialog -> click confirm
    const confirmModal = await screen.findByRole('dialog');
    expect(within(confirmModal).getByText('危险操作')).toBeInTheDocument();
    expect(within(confirmModal).getByRole('button', { name: '确认删除' })).toHaveAttribute('data-variant', 'danger');
    fireEvent.click(within(confirmModal).getByRole('button', { name: '确认删除' }));
    await expect(confirmPromise).resolves.toBe(true);

    // 2. Alert dialog -> dismiss with Escape
    await waitFor(() => {
      expect(screen.getByText('已完成同步')).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    await expect(alertPromise).resolves.toBeUndefined();

    // 3. Prompt dialog -> edit value and press Enter
    await waitFor(() => {
      expect(screen.getByText('请输入新名称')).toBeInTheDocument();
    });
    const promptInput = screen.getByDisplayValue('旧名称');
    fireEvent.change(promptInput, { target: { value: '新名称' } });
    fireEvent.keyDown(promptInput, { key: 'Enter' });
    await expect(promptPromise).resolves.toBe('新名称');

    // 4. Prompt dialog cancelled via Escape returns null
    let cancelledPrompt!: Promise<string | null>;
    act(() => {
      cancelledPrompt = promptDialog('输入备注');
    });
    await waitFor(() => {
      expect(screen.getByText('输入备注')).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    await expect(cancelledPrompt).resolves.toBeNull();

    // 5. confirmFormSubmit calls form.submit() only on confirm
    const submitSpy = vi.fn();
    const form = document.createElement('form');
    form.submit = submitSpy;
    const preventDefault = vi.fn();
    let submitResult!: Promise<boolean>;
    act(() => {
      submitResult = confirmFormSubmit(
        { preventDefault, currentTarget: form } as unknown as React.FormEvent<HTMLFormElement>,
        '提交表单？',
      );
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    const submitDialog = await screen.findByRole('dialog');
    fireEvent.click(within(submitDialog).getByRole('button', { name: '确认' }));
    await expect(submitResult).resolves.toBe(true);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });
});
