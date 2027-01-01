import { createDraftConfig, STATUS } from '@hydrooj/common';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemMineCreateAction } from '@/components/problem-mine-create-action';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button, ButtonGroup } from '@/components/ui/button';
import {
  alertDialog,
  confirmDialog,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogHost,
  DialogTitle,
} from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Pagination } from '@/components/ui/pagination';
import { Difficulty, scoreTone, statusDisplay, Verdict } from '@/components/ui/verdict';
import {
  filterOfficialScoreboardRows,
  getContestProblemStatus,
  getPersonalPracticeStatus,
  officialOnlyFromLocation,
  postContestProblemEntryUrl,
  prioritizeCurrentScoreboardRows,
  type ScoreboardDisplayCell,
} from '@/lib/contest-exam-display';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { examModeTidFromPath } from '@/lib/exam-mode-path';
import {
  CourseFileRow,
  courseFileDownloadHref,
  courseFilePreviewHref,
  CoursewareList,
} from '@/pages/course/course-file-row';
import { parseTeachWorkbenchPayload, type TeachWorkbenchPayload } from '@/pages/teach/model';
import { AdvancedTab } from '@/pages/teach/tabs/advanced';
import { GradesTab } from '@/pages/teach/tabs/grades';
import { OverviewTab } from '@/pages/teach/tabs/overview';
import { personalLimitMinutesOf } from '@/pages/teach/tabs/set-advanced-settings';
import { TeachWorkbenchPage } from '@/pages/teach/workbench';

describe('wave 2 static-imported UI component runtime gates', () => {
  describe('button and ButtonGroup', () => {
    it('renders canonical and legacy variants and invokes onClick', () => {
      const handleClick = vi.fn();
      render(
        <ButtonGroup>
          <Button type="button" variant="primary" size="sm" onClick={handleClick}>
            提交
          </Button>
          <Button type="button" variant="outline" size="icon" aria-label="编辑">
            E
          </Button>
          <Button type="button" variant="destructive">
            删除
          </Button>
        </ButtonGroup>,
      );

      const group = screen.getByRole('group');
      expect(group).toBeInTheDocument();

      const submitBtn = screen.getByRole('button', { name: '提交' });
      expect(submitBtn).toHaveAttribute('data-slot', 'button');
      expect(submitBtn).toHaveAttribute('data-variant', 'primary');
      expect(submitBtn).toHaveAttribute('data-size', 'sm');

      fireEvent.click(submitBtn);
      expect(handleClick).toHaveBeenCalledTimes(1);

      const iconBtn = screen.getByRole('button', { name: '编辑' });
      expect(iconBtn).toHaveAttribute('data-variant', 'secondary');
      expect(iconBtn).toHaveAttribute('data-size', 'md');

      const dangerBtn = screen.getByRole('button', { name: '删除' });
      expect(dangerBtn).toHaveAttribute('data-variant', 'danger');
    });

    it('blocks interaction and sets aria-busy when loading, and supports asChild', () => {
      const handleLoadingClick = vi.fn();
      render(
        <div>
          <Button type="button" variant="secondary" loading onClick={handleLoadingClick}>
            保存中
          </Button>
          <Button variant="link" asChild>
            <a href="/p/P1001">查看题目</a>
          </Button>
        </div>,
      );

      const loadingBtn = screen.getByRole('button', { name: '保存中' });
      expect(loadingBtn).toBeDisabled();
      expect(loadingBtn).toHaveAttribute('aria-busy', 'true');
      expect(loadingBtn.querySelector('svg')).not.toBeNull();
      fireEvent.click(loadingBtn);
      expect(handleLoadingClick).not.toHaveBeenCalled();

      const link = screen.getByRole('link', { name: '查看题目' });
      expect(link).toHaveAttribute('href', '/p/P1001');
      expect(link).toHaveAttribute('data-slot', 'button');
      expect(link).toHaveAttribute('data-variant', 'link');
    });
  });

  describe('badge', () => {
    it('renders tone, variant, legacy variant mapping, and optional dot indicator', () => {
      const { container } = render(
        <div>
          <Badge tone="success" variant="solid" dot>
            已通过
          </Badge>
          <Badge variant="destructive">异常</Badge>
          <Badge variant="outline" tone="warning" size="sm">
            待审核
          </Badge>
        </div>,
      );

      const badges = container.querySelectorAll('[data-slot="badge"]');
      expect(badges).toHaveLength(3);

      expect(badges[0]).toHaveAttribute('data-tone', 'success');
      expect(badges[0]).toHaveAttribute('data-variant', 'solid');
      expect(badges[0]?.querySelector('span.rounded-full')).not.toBeNull();
      expect(badges[0]).toHaveTextContent('已通过');

      expect(badges[1]).toHaveAttribute('data-tone', 'danger');
      expect(badges[1]).toHaveAttribute('data-variant', 'soft');
      expect(badges[1]?.querySelector('span.rounded-full')).toBeNull();

      expect(badges[2]).toHaveAttribute('data-tone', 'warning');
      expect(badges[2]).toHaveAttribute('data-variant', 'outline');
    });
  });

  describe('verdict and Difficulty', () => {
    it('renders status tone, compact label, score, live indicators, and difficulty badges', () => {
      const { container } = render(
        <div>
          <Verdict status={STATUS.STATUS_ACCEPTED} score={100} />
          <Verdict status={STATUS.STATUS_WRONG_ANSWER} compact />
          <Verdict status={STATUS.STATUS_JUDGING} />
          <Verdict status={999} texts={{ 999: '自定义状态' }} />
          <Difficulty level={1} />
          <Difficulty level={99} />
        </div>,
      );

      const accepted = container.querySelector(`[data-status="${STATUS.STATUS_ACCEPTED}"]`);
      expect(accepted).toHaveAttribute('data-tone', 'success');
      expect(accepted).toHaveTextContent('100');

      const wa = container.querySelector(`[data-status="${STATUS.STATUS_WRONG_ANSWER}"]`);
      expect(wa).toHaveAttribute('data-tone', 'danger');
      expect(wa).toHaveTextContent(statusDisplay(STATUS.STATUS_WRONG_ANSWER).short);

      const judging = container.querySelector(`[data-status="${STATUS.STATUS_JUDGING}"]`);
      expect(judging).toHaveAttribute('data-tone', 'info');
      expect(judging?.querySelector('svg')).not.toBeNull();

      const custom = container.querySelector('[data-status="999"]');
      expect(custom).toHaveAttribute('data-tone', 'neutral');
      expect(custom).toHaveTextContent('自定义状态');

      const easy = container.querySelector('[data-difficulty="1"]');
      expect(easy).toHaveTextContent('入门');
      expect(easy).toHaveAttribute('data-tone', 'success');

      const fallback = container.querySelector('[data-difficulty="0"]');
      expect(fallback).toHaveTextContent('未评定');

      expect(scoreTone(0)).toBe('danger');
      expect(scoreTone(-10)).toBe('danger');
      expect(scoreTone(Number.NaN)).toBe('danger');
      expect(scoreTone(60)).toBe('warning');
      expect(scoreTone(100)).toBe('success');
      expect(scoreTone(50, 50)).toBe('success');
    });
  });

  describe('alert', () => {
    it('uses alert/status roles, renders action slot, and invokes onDismiss', () => {
      const onDismiss = vi.fn();
      const onRetry = vi.fn();

      render(
        <div>
          <Alert
            tone="danger"
            title="提交失败"
            onDismiss={onDismiss}
            action={(
              <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
                重试
              </Button>
            )}
          >
            请检查网络连接
          </Alert>
          <Alert tone="info" title="提示">
            普通状态消息
          </Alert>
        </div>,
      );

      const dangerAlert = screen.getByRole('alert');
      expect(dangerAlert).toHaveTextContent('提交失败');
      expect(dangerAlert).toHaveTextContent('请检查网络连接');

      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      expect(onRetry).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: '关闭' }));
      expect(onDismiss).toHaveBeenCalledTimes(1);

      const infoStatus = screen.getByRole('status');
      expect(infoStatus).toHaveTextContent('普通状态消息');
      expect(infoStatus.querySelector('button[aria-label="关闭"]')).toBeNull();
    });
  });

  describe('emptyState', () => {
    it('renders title, description, icon, and interactive action callback', () => {
      const onCreate = vi.fn();
      render(
        <EmptyState
          compact
          icon={<span data-testid="empty-icon">!</span>}
          title="暂无提交记录"
          description="提交你的第一份代码即可查看评测结果"
          action={(
            <Button type="button" variant="primary" onClick={onCreate}>
              去提交
            </Button>
          )}
        />,
      );

      expect(screen.getByTestId('empty-icon')).toBeInTheDocument();
      expect(screen.getByText('暂无提交记录')).toBeInTheDocument();
      expect(screen.getByText('提交你的第一份代码即可查看评测结果')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '去提交' }));
      expect(onCreate).toHaveBeenCalledTimes(1);
    });
  });

  describe('dialog and DialogHost', () => {
    it('wires ARIA ids, closes on close button / DialogClose / scrim, and respects closeOnOverlayClick=false', () => {
      const onOpenChange = vi.fn();
      const { rerender } = render(
        <Dialog open={false} onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>隐藏弹窗</DialogTitle>
            </DialogHeader>
          </DialogContent>
        </Dialog>,
      );

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      rerender(
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>确认操作</DialogTitle>
              <DialogDescription>此操作会影响当前考试设置</DialogDescription>
            </DialogHeader>
            <DialogBody>主体内容</DialogBody>
            <DialogFooter>
              <DialogClose>稍后再说</DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>,
      );

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      const title = screen.getByText('确认操作');
      const description = screen.getByText('此操作会影响当前考试设置');
      expect(dialog).toHaveAttribute('aria-labelledby', title.id);
      expect(dialog).toHaveAttribute('aria-describedby', description.id);

      fireEvent.click(screen.getByRole('button', { name: '关闭' }));
      expect(onOpenChange).toHaveBeenCalledWith(false);

      onOpenChange.mockClear();
      fireEvent.click(screen.getByRole('button', { name: '稍后再说' }));
      expect(onOpenChange).toHaveBeenCalledWith(false);

      onOpenChange.mockClear();
      const scrim = document.querySelector('[data-krypton-dialog-root="true"] > div');
      expect(scrim).not.toBeNull();
      if (scrim) {
        fireEvent.click(scrim);
      }
      expect(onOpenChange).toHaveBeenCalledWith(false);

      onOpenChange.mockClear();
      rerender(
        <Dialog open onOpenChange={onOpenChange} closeOnOverlayClick={false}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>锁定弹窗</DialogTitle>
            </DialogHeader>
          </DialogContent>
        </Dialog>,
      );
      const lockedScrim = document.querySelector('[data-krypton-dialog-root="true"] > div');
      if (lockedScrim) {
        fireEvent.click(lockedScrim);
      }
      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it('resolves confirmDialog and alertDialog commands through DialogHost', async () => {
      render(<DialogHost />);

      let confirmedResult: boolean | undefined;
      let confirmPromise: Promise<boolean> | undefined;
      act(() => {
        confirmPromise = confirmDialog('确认删除该题目？', {
          title: '删除确认',
          confirmLabel: '确认删除',
          cancelLabel: '保留',
          destructive: true,
        });
      });

      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.getByText('删除确认')).toBeInTheDocument();
      expect(screen.getByText('确认删除该题目？')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '确认删除' })).toHaveAttribute('data-variant', 'danger');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
        confirmedResult = await confirmPromise;
      });
      expect(confirmedResult).toBe(true);

      let canceledResult: boolean | undefined;
      let cancelPromise: Promise<boolean> | undefined;
      act(() => {
        cancelPromise = confirmDialog('放弃修改？', { cancelLabel: '继续编辑' });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
        canceledResult = await cancelPromise;
      });
      expect(canceledResult).toBe(false);

      let alertResolved = false;
      let alertPromise: Promise<void> | undefined;
      act(() => {
        alertPromise = alertDialog('已完成同步', { title: '同步完成', confirmLabel: '好的' });
      });
      expect(screen.getByText('同步完成')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '好的' }));
        await alertPromise;
        alertResolved = true;
      });
      expect(alertResolved).toBe(true);
    });
  });

  describe('pagination', () => {
    it('omits navigation for single-page lists and renders windowed links with query params', () => {
      const { container, rerender } = render(
        <Pagination current={1} total={1} baseUrl="/p" />,
      );
      expect(container.querySelector('nav')).toBeNull();

      rerender(
        <Pagination
          current={5}
          total={12}
          baseUrl="/d/cs101/p?tag=dp"
          pageParam="p"
          summary="共 120 条"
        />,
      );

      const nav = screen.getByRole('navigation', { name: 'pagination' });
      expect(nav).toHaveTextContent('共 120 条');

      const active = screen.getByRole('link', { name: '5' });
      expect(active).toHaveAttribute('aria-current', 'page');
      expect(active).toHaveAttribute('href', '/d/cs101/p?tag=dp&p=5');

      expect(screen.getByRole('link', { name: '上一页' })).toHaveAttribute('href', '/d/cs101/p?tag=dp&p=4');
      expect(screen.getByRole('link', { name: '下一页' })).toHaveAttribute('href', '/d/cs101/p?tag=dp&p=6');
      expect(screen.getAllByText('…')).toHaveLength(2);

      rerender(<Pagination current={1} total={3} baseUrl="/p" />);
      expect(screen.getByLabelText('上一页')).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByRole('link', { name: '下一页' })).toHaveAttribute('href', '/p?page=2');
    });
  });
});

describe('wave 0 path-domain and contest/exam runtime helpers', () => {
  it('extracts exam-mode tid from root and domain-prefixed paths only when valid 24-hex', () => {
    const tid = '65f1a2b3c4d5e6f708192a3b';
    expect(examModeTidFromPath(`/exam-mode/${tid}`)).toBe(tid);
    expect(examModeTidFromPath(`/exam-mode/${tid}/problems`)).toBe(tid);
    expect(examModeTidFromPath(`/d/cs2026/exam-mode/${tid}`)).toBe(tid);
    expect(examModeTidFromPath(`/d/cs2026/exam-mode/${tid}/p/P1001`)).toBe(tid);

    expect(examModeTidFromPath('/exam-mode/not-a-valid-object-id')).toBeNull();
    expect(examModeTidFromPath(`/d/cs2026/contest/${tid}`)).toBeNull();
    expect(examModeTidFromPath('/exam-mode/')).toBeNull();
  });

  it('preserves explicit /d/:domainId prefixes without double-prefixing or mutating external URLs', () => {
    expect(domainPath('/p/P1001', '/d/cs2026/contest/1')).toBe('/d/cs2026/p/P1001');
    expect(domainPath('/d/other/p/P1001', '/d/cs2026/contest/1')).toBe('/d/other/p/P1001');
    expect(domainPath('/p/P1001', '/contest/1')).toBe('/p/P1001');
    expect(domainPath('//cdn.example.com/a.png', '/d/cs2026/p')).toBe('//cdn.example.com/a.png');
    expect(domainPath('https://example.com/x', '/d/cs2026/p')).toBe('https://example.com/x');
  });

  it('builds domain-preserving post-contest problem entry URLs for exam and client-required contests', () => {
    const contestId = '65f1a2b3c4d5e6f708192a3b';
    expect(
      postContestProblemEntryUrl({
        rule: 'exam',
        clientRequired: false,
        practiceSupported: true,
        practiceOpen: true,
        ended: true,
        detailUrl: `/d/cs2026/contest/${contestId}`,
        contestId,
      }),
    ).toBe(`/d/cs2026/exam-mode/${contestId}`);

    expect(
      postContestProblemEntryUrl({
        rule: 'oi',
        clientRequired: true,
        practiceSupported: true,
        practiceOpen: false,
        ended: true,
        detailUrl: `/d/cs2026/contest/${contestId}`,
        contestId,
      }),
    ).toBe(`/d/cs2026/exam-mode/${contestId}`);

    expect(
      postContestProblemEntryUrl({
        rule: 'oi',
        clientRequired: true,
        practiceSupported: true,
        practiceOpen: true,
        ended: true,
        detailUrl: `/d/cs2026/contest/${contestId}`,
        contestId,
      }),
    ).toBe(`/d/cs2026/contest/${contestId}/problems`);

    expect(
      postContestProblemEntryUrl({
        rule: 'acm',
        clientRequired: false,
        practiceSupported: false,
        practiceOpen: false,
        ended: false,
        detailUrl: `/contest/${contestId}`,
        contestId,
      }),
    ).toBe(`/contest/${contestId}/problems`);
  });

  it('projects contest/practice statuses fail-closed and filters/prioritizes scoreboard rows', () => {
    expect(getContestProblemStatus(null)).toBeNull();
    expect(getContestProblemStatus(STATUS.STATUS_ACCEPTED)?.code).toBe('pass');
    expect(getContestProblemStatus(STATUS.STATUS_JUDGING)?.code).toBe('progress');
    expect(getContestProblemStatus(STATUS.STATUS_WAITING)?.code).toBe('pending');
    expect(getContestProblemStatus(STATUS.STATUS_IGNORED)?.code).toBe('ignored');
    expect(getContestProblemStatus('not-a-number')).toMatchObject({ label: '状态异常', code: 'fail' });
    expect(getContestProblemStatus(9999)).toMatchObject({ label: '未知 9999', code: 'fail' });

    expect(getPersonalPracticeStatus({ status: STATUS.STATUS_ACCEPTED, phase: 'before' })).toMatchObject({
      label: '个人已通过（赛前）',
      code: 'pass',
    });
    expect(getPersonalPracticeStatus({ status: STATUS.STATUS_ACCEPTED, phase: 'after' })).toMatchObject({
      label: '已通过',
      code: 'pass',
    });

    expect(officialOnlyFromLocation('#filter=rank', '0')).toBe(true);
    expect(officialOnlyFromLocation('#filter=all', '1')).toBe(false);
    expect(officialOnlyFromLocation('', '1')).toBe(true);
    expect(officialOnlyFromLocation('', null)).toBe(false);

    const rows: ScoreboardDisplayCell[][] = [
      [{ type: 'rank', value: 1 }, { type: 'user', raw: 10 }],
      [{ type: 'rank', value: '*' }, { type: 'user', raw: 20 }],
      [{ type: 'rank', value: 2 }, { type: 'user', raw: 30 }, { practiceOnly: true }],
      [{ type: 'rank', value: 3 }, { type: 'user', raw: 42 }],
    ];
    const official = filterOfficialScoreboardRows(rows);
    expect(official).toHaveLength(2);
    expect(official.map((row) => row[1]?.raw)).toEqual([10, 42]);

    const prioritized = prioritizeCurrentScoreboardRows(official, 1, 42);
    expect(prioritized.map((row) => row[1]?.raw)).toEqual([42, 10]);
  });
});

function makeDomainGateBootstrap(templateName: string, data: unknown): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-01T08:00:00.000Z',
    user: {
      id: 7,
      name: 'teacher',
      mail: 'teacher@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
      canTeach: true,
    },
    domain: { id: 'cs2026', name: '计科 2026', bulletin: '', avatar: '' },
    urls: {
      home: '/d/cs2026/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/training',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/home/domain',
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
      discussionNode: '/discuss/node/__TYPE__/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: { templateName, data },
  };
}

function makeTeachGatePayload(
  overrides: Partial<TeachWorkbenchPayload['container']> = {},
  capOverrides: Partial<TeachWorkbenchPayload['capabilities']> = {},
): TeachWorkbenchPayload {
  const id = '66b800000000000000000021';
  return parseTeachWorkbenchPayload({
    container: {
      type: 'exam',
      id,
      rule: 'exam',
      title: '期中测试',
      status: 'upcoming',
      beginAt: '2026-10-01T09:00:00.000Z',
      endAt: '2026-10-01T11:00:00.000Z',
      durationMinutes: null,
      penaltySince: null,
      lockAt: null,
      audience: { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null },
      owner: { uid: 7, name: '陈老师' },
      maintainers: [],
      createdAt: '2026-09-01T00:00:00.000Z',
      schoolShared: null,
      copiedFrom: null,
      examPassScore: 60,
      examAttemptLimit: 1,
      participationMode: 'individual',
      vigilEnabled: false,
      entryMode: 'open',
      setPublication: 'published',
      setPurpose: 'exam',
      setCodePolicy: 'highest',
      setSummary: '摘要',
      links: {
        studentView: `/contest/${id}`,
        scoreboard: `/contest/${id}/scoreboard`,
        manage: `/contest/${id}/manage`,
        users: `/contest/${id}/users`,
        clarification: `/contest/${id}/clarification`,
        grading: `/contest/${id}/grading`,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/contest/${id}/files`,
        redemption: `/problem-sets/${id}/redemption`,
      },
      ...overrides,
    },
    paper: {
      problems: [{ docId: 101, pid: 'P101', title: '题一', kind: 'programming', score: 100, hidden: false, mine: true, difficulty: null }],
      stages: null,
      examPaperQuotas: null,
    },
    stats: {
      participantCount: 1,
      startedCount: 1,
      finalizedCount: 1,
      submittedCount: 1,
      recordCount: 1,
      audienceCount: 1,
      problemStats: null,
    },
    capabilities: {
      canDelete: false,
      canShare: false,
      canGrade: true,
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: false,
      ...capOverrides,
    },
  });
}

describe('wave 5 review regression gates: domainPath preservation & personalLimitMinutesOf', () => {
  const tid = '66b800000000000000000021';

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('rounds near-integer hours*60 values without snapping genuine fractional minutes', () => {
    expect(personalLimitMinutesOf(null)).toBeNull();
    expect(personalLimitMinutesOf(29 / 60)).toBe(29);
    expect(personalLimitMinutesOf(7 / 60)).toBe(7);
    expect(personalLimitMinutesOf(1 / 3)).toBe(20);
    expect(personalLimitMinutesOf(1.5)).toBe(90);
    expect(personalLimitMinutesOf(0.025)).toBe(1.5);
  });

  it('preserves /d/:domainId/ on ProblemMineCreateAction and course file helpers/rows', () => {
    window.history.replaceState(null, '', '/d/cs2026/problem/mine');
    render(<ProblemMineCreateAction allowed />);
    expect(screen.getByRole('link', { name: '新建题目' })).toHaveAttribute('href', '/d/cs2026/problem/create');

    cleanup();
    window.history.replaceState(null, '', '/problem/mine');
    render(<ProblemMineCreateAction allowed />);
    expect(screen.getByRole('link', { name: '新建题目' })).toHaveAttribute('href', '/problem/create');

    cleanup();
    window.history.replaceState(null, '', '/d/cs2026/course/c1/edit');
    expect(courseFileDownloadHref('c1', '第一讲 讲义.pptx')).toBe('/d/cs2026/course/c1/file/%E7%AC%AC%E4%B8%80%E8%AE%B2%20%E8%AE%B2%E4%B9%89.pptx');
    expect(courseFileDownloadHref('c1', 'notes.pdf', 3)).toBe('/d/cs2026/course/c1/chapter/3/file/notes.pdf');
    expect(courseFilePreviewHref('c1', 'slides.pptx', 3)).toBe('/d/cs2026/course/c1/chapter/3/file/slides.pptx?preview=1');

    render(
      <>
        <CoursewareList
          titleId="chapter-files"
          title="本章课件"
          courseId="c1"
          chapterId={3}
          files={[{ name: 'notes.pdf' }]}
        />
        <ul>
          <CourseFileRow
            name="raw.pdf"
            downloadHref="/course/c1/file/raw.pdf"
            previewHref="/course/c1/file/raw.pdf?preview=1"
          />
          <CourseFileRow
            name="prefixed.pdf"
            downloadHref="/d/other/course/c1/file/prefixed.pdf"
          />
        </ul>
      </>,
    );
    expect(screen.getByRole('link', { name: '下载notes.pdf' })).toHaveAttribute('href', '/d/cs2026/course/c1/chapter/3/file/notes.pdf');
    expect(screen.getByRole('link', { name: '下载raw.pdf' })).toHaveAttribute('href', '/d/cs2026/course/c1/file/raw.pdf');
    expect(screen.getByRole('link', { name: '下载prefixed.pdf' })).toHaveAttribute('href', '/d/other/course/c1/file/prefixed.pdf');
  });

  it('preserves /d/:domainId/ on TeachWorkbenchPage, OverviewTab, AdvancedTab, and GradesTab links', async () => {
    window.history.replaceState(null, '', `/d/cs2026/teach/exam/${tid}`);
    const examPayload = makeTeachGatePayload({}, {
      canEditContent: true, canViewGrades: true, canViewRoster: true, canViewCode: true,
    });
    const editPath = `/d/cs2026/contest/${tid}/edit`;
    const gradesPath = `/d/cs2026/teach/exam/${tid}/participants?grades=roster&scores=paper`;
    const legacyParticipantsPath = `/d/cs2026/teach/exam/${tid}/participants`;
    const legacyBoardPath = `/d/cs2026/contest/${tid}/scoreboard?realtime=true`;
    const rapidPath = `/d/cs2026/teach/exam/${tid}/rapid-passes`;
    const gradeParticipants = [
      {
        uid: 10,
        uname: 'alice',
        studentId: '2026001',
        realName: '张小明',
        groupIds: [],
        attended: true,
        startAt: null,
        finalizedAt: null,
        lastSubmitAt: null,
        late: false,
      },
    ];
    const gradeRows = [
      [
        { type: 'rank', value: '#' },
        { type: 'user', value: 'User' },
        { type: 'total_score', value: 'Total' },
        { type: 'problem', value: '1', raw: 101 },
      ],
      [
        { type: 'rank', value: '1' },
        { type: 'user', value: 'alice', raw: 10 },
        { type: 'total_score', value: '100', score: 100 },
        { type: 'record', value: '100', score: 100 },
      ],
    ];
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async (input) => {
      const url = String(input);
      if (url === editPath) {
        return Response.json({
          page_name: 'contest_edit', inviteCode: '', duration: 2, beginAt: examPayload.container.beginAt,
          participationRevision: 1, teamModeClearConfirmation: '', scopeSchools: [], scopeGroups: [],
          canAutoHideProblems: false, activeTeamCount: 0, recordCount: 1, canManageTeamBatches: false,
          canUpdatePlannedTeamBatch: false, teamBatches: [],
          tdoc: {
            _id: tid, title: examPayload.container.title, content: '', rule: 'exam', pids: [101],
            participationMode: 'individual', setConfig: { ...createDraftConfig('exam'), publication: 'published' },
          },
        });
      }
      if (url === gradesPath) {
        return new Response(
          JSON.stringify({
            participationMode: 'individual',
            participants: gradeParticipants,
            groups: [],
            rows: gradeRows,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === legacyParticipantsPath) {
        return Response.json({ participants: gradeParticipants, groups: [] });
      }
      if (url === legacyBoardPath) {
        return Response.json({ rows: gradeRows });
      }
      if (url === rapidPath) {
        return new Response(JSON.stringify({ rule: { enabled: false, minutes: 8, minProblems: 4 }, revision: 0, signals: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={makeDomainGateBootstrap('teach_workbench.html', examPayload)}>
        <TeachWorkbenchPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '学生视角' })).toHaveAttribute('href', `/d/cs2026/contest/${tid}`);
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '查看排行榜' })).toHaveAttribute('href', `/d/cs2026/contest/${tid}/scoreboard`);

    expect(screen.getByRole('link', { name: '预览试卷' })).toHaveAttribute('href', `/d/cs2026/contest/${tid}`);
    expect(screen.getByRole('link', { name: '答疑与公告' })).toHaveAttribute('href', `/d/cs2026/contest/${tid}/clarification`);
    expect(screen.getByRole('link', { name: '主观题阅卷' })).toHaveAttribute('href', `/d/cs2026/contest/${tid}/grading`);

    cleanup();
    const acmPayload = makeTeachGatePayload({ type: 'acm', rule: 'acm', setPurpose: null });
    render(
      <BootstrapProvider bootstrap={makeDomainGateBootstrap('teach_workbench.html', acmPayload)}>
        <OverviewTab payload={acmPayload} onNavigateTab={vi.fn()} />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: '排行榜' })).toHaveAttribute('href', `/d/cs2026/contest/${tid}/scoreboard`);
    expect(screen.getByRole('link', { name: '参赛选手' })).toHaveAttribute('href', `/d/cs2026/contest/${tid}/users`);

    cleanup();
    const hwPayload = makeTeachGatePayload({
      type: 'homework',
      rule: 'homework',
      setPurpose: null,
      links: {
        studentView: `/homework/${tid}`,
        scoreboard: `/homework/${tid}/scoreboard`,
        manage: `/homework/${tid}/manage`,
        users: `/homework/${tid}/users`,
        clarification: `/homework/${tid}/clarification`,
        grading: null,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/homework/${tid}/file`,
        redemption: null,
      },
    });
    render(
      <BootstrapProvider bootstrap={makeDomainGateBootstrap('teach_workbench.html', hwPayload)}>
        <AdvancedTab payload={hwPayload} onNavigateTab={vi.fn()} />
      </BootstrapProvider>,
    );
    expect(screen.getByRole('link', { name: /参赛选手/ })).toHaveAttribute('href', `/d/cs2026/homework/${tid}/users`);
    expect(screen.getByRole('link', { name: /答疑与公告/ })).toHaveAttribute('href', `/d/cs2026/homework/${tid}/clarification`);
    expect(screen.getByRole('link', { name: /附件文件/ })).toHaveAttribute('href', `/d/cs2026/homework/${tid}/file`);

    cleanup();
    render(
      <BootstrapProvider bootstrap={makeDomainGateBootstrap('teach_workbench.html', examPayload)}>
        <GradesTab payload={examPayload} onNavigateTab={vi.fn()} />
      </BootstrapProvider>,
    );

    const boardLink = await screen.findByRole('link', { name: '查看排行榜' });
    expect(boardLink).toHaveAttribute('href', `/d/cs2026/contest/${tid}/scoreboard`);
    // Configured exam (setCodePolicy != null) hides dead-end 批量改分 button.
    expect(screen.queryByRole('link', { name: '批量改分' })).toBeNull();
    await waitFor(() => {
      const studentLink = screen.getByRole('link', { name: /张小明/ });
      expect(studentLink).toHaveAttribute('href', `/d/cs2026/teach/exam/${tid}?tab=records&uidOrName=10`);
    });

    // Legacy exam (setCodePolicy === null) with canEditContent keeps 批量改分 with a single /d/:domainId/ prefix.
    cleanup();
    const legacyExamPayload = makeTeachGatePayload({ setCodePolicy: null, setPurpose: null, setPublication: null }, {
      canEditContent: true, canViewGrades: true, canViewRoster: true, canViewCode: true,
    });
    render(
      <BootstrapProvider bootstrap={makeDomainGateBootstrap('teach_workbench.html', legacyExamPayload)}>
        <GradesTab payload={legacyExamPayload} onNavigateTab={vi.fn()} />
      </BootstrapProvider>,
    );
    const rescoreLink = await screen.findByRole('link', { name: '批量改分' });
    expect(rescoreLink).toHaveAttribute('href', `/d/cs2026/contest/${tid}/manage`);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      editPath,
      gradesPath,
      rapidPath,
      legacyParticipantsPath,
      legacyBoardPath,
      rapidPath,
    ]);
  });
});
