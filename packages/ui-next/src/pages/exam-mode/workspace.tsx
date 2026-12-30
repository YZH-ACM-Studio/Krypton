/**
 * Contest Workspace — the universal `/exam-mode/:tid` page for all rules
 * EXCEPT `exam` (which falls back to the existing paper UI).
 *
 * The workspace shows the minimum a student needs while running under
 * the Qt Client: contest header, problem list, jump-out links to the
 * existing per-contest scoreboard / clarification / print / my-submissions
 * routes. It intentionally does NOT show the full site nav — the Qt
 * Client expects this to be a single-purpose shell.
 *
 * Admin preview mode is signaled by `data.previewMode === true`. When
 * true, we show a banner explaining "this is preview, no Vigil session
 * created" and disable any action button that would write data.
 */
import { isRecord } from '@hydrooj/common';
import { ArrowLeft, BookOpen, ChevronRight, Clock, Code, ListChecks, Lock, MessageCircle, Printer, Trophy, Users } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ExamHomeShell } from '@/components/layout/exam-shell';
import { MarkdownView } from '@/components/markdown-renderer';
import { readTeamExamModeContext, TeamExamModeSummary } from '@/components/team-exam-mode';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DateTime } from '@/components/ui/datetime';
import { StatusDot } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel } from '@/components/ui/panel';
import { useVigilPage } from '@/lib/vigil-page';
import { useBootstrap } from '@/lib/bootstrap';
import { getContestProblemStatus } from '@/lib/contest-exam-display';
import { domainPath } from '@/lib/domain-path';
import {
  controlBannerInfo,
  parseStudentExamControl,
  useExamControlContext,
  useExamControlPoller,
  type StudentExamControlStatus,
} from '@/lib/exam-control-poller';
import {
  scheduleClockTarget,
  useAnchoredExamClock,
  useExamClock,
  type ExamServerClock,
} from '@/lib/exam-server-clock';

function getAlphabeticId(index: number) {
  if (index < 0) return '?';
  let n = index + 1;
  let result = '';
  while (n > 0) {
    n -= 1;
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26);
  }
  return result;
}

interface WorkspaceTdoc {
  docId: string;
  _id?: string;
  title: string;
  rule: string;
  entryMode?: 'open' | 'client_required';
  beginAt: string;
  endAt: string;
  content?: string;
  pids?: number[];
  allowPrint?: boolean;
  allowViewCode?: boolean;
}

interface WorkspaceProblemStatus {
  rid?: string;
  status?: number;
}

interface WorkspaceData {
  tdoc: WorkspaceTdoc;
  pdict: Record<string, { docId: number; pid?: string; title: string }>;
  previewMode?: boolean;
  currentUserId?: number;
  problemsHiddenBeforeStart?: boolean;
  problemStatusByPid?: Record<string, WorkspaceProblemStatus>;
  examMode?: unknown;
}

const RULE_LABEL: Record<string, string> = {
  acm: 'XCPC',
  oi: 'OI',
  ioi: 'IOI',
  strictioi: 'IOI Strict',
  ledo: 'Ledo',
  homework: '作业',
};

type WorkspacePhase = 'not_started' | 'in_window' | 'ended' | 'unknown';

function workspacePhaseAt(now: number, begin: number, end: number): WorkspacePhase {
  if (Number.isFinite(begin) && now < begin) return 'not_started';
  if (Number.isFinite(begin) && Number.isFinite(end) && begin <= now && now < end) return 'in_window';
  if (Number.isFinite(end) && now >= end) return 'ended';
  return 'unknown';
}

function useWorkspacePhase(clock: ExamServerClock, beginAt: string, endAt: string): WorkspacePhase {
  const begin = useMemo(() => new Date(beginAt).getTime(), [beginAt]);
  const end = useMemo(() => new Date(endAt).getTime(), [endAt]);
  const [phase, setPhase] = useState<WorkspacePhase>(() => workspacePhaseAt(clock.now(), begin, end));

  useEffect(() => {
    const current = workspacePhaseAt(clock.now(), begin, end);
    setPhase(current);
    if (current === 'not_started' && Number.isFinite(begin)) {
      return scheduleClockTarget(clock, begin, () => {
        setPhase(workspacePhaseAt(clock.now(), begin, end));
      });
    }
    if (current === 'in_window' && Number.isFinite(end)) {
      return scheduleClockTarget(clock, end, () => {
        setPhase(workspacePhaseAt(clock.now(), begin, end));
      });
    }
    return undefined;
  }, [clock, begin, end, phase]);

  return phase;
}

function parseOptionalControl(examMode: unknown): StudentExamControlStatus | null {
  if (!isRecord(examMode) || examMode.examControl === undefined || examMode.examControl === null) return null;
  return parseStudentExamControl(examMode.examControl);
}

export function ContestWorkspaceContent() {
  const bs = useBootstrap();
  const data = bs.page.data as WorkspaceData;
  const tdoc = data.tdoc;
  const pdict = data.pdict || {};
  const problemStatusByPid = data.problemStatusByPid;
  const previewMode = !!data.previewMode;
  const problemsHiddenBeforeStart = data.problemsHiddenBeforeStart === true;
  const currentUserId = data.currentUserId || bs.user?.id;
  const tid = String(tdoc._id || tdoc.docId);
  const examMode = data.examMode || {};
  const examModeRecord =
    isRecord(examMode)
      ? (examMode as { enabled?: unknown; urls?: Record<string, string>; examControl?: unknown })
      : {};
  const urls = examModeRecord.urls || {};
  const selectorHref = domainPath(
    typeof urls.selector === 'string' && urls.selector.trim() ? urls.selector.trim() : '/exam-mode',
  );
  const teamContext = readTeamExamModeContext(examMode);
  const adminPreview = previewMode || teamContext?.teamRole === 'admin_preview';

  const parentControl = useExamControlContext();
  const standaloneInitial = useMemo(
    () => (parentControl || adminPreview ? null : parseOptionalControl(examMode)),
    [parentControl, adminPreview, examMode],
  );
  const fallbackClock = useExamClock(bs.generatedAt);
  const standaloneClock = useAnchoredExamClock(standaloneInitial?.serverNow ?? bs.generatedAt);
  const { snapshot: standaloneSnapshot } = useExamControlPoller(
    standaloneInitial,
    standaloneInitial ? standaloneClock : null,
    { enabled: standaloneInitial !== null, hasInitialProblems: Object.keys(pdict).length > 0 },
  );

  useEffect(() => {
    if (standaloneSnapshot?.reloadRequired) {
      window.location.reload();
    }
  }, [standaloneSnapshot?.reloadRequired]);

  const activeSnapshot = parentControl?.snapshot ?? standaloneSnapshot;
  const clock: ExamServerClock = parentControl?.clock ?? (standaloneInitial ? standaloneClock : fallbackClock);
  const standaloneBanner = !parentControl ? controlBannerInfo(standaloneSnapshot) : null;
  const effectiveEndAt = activeSnapshot?.status.effectiveDeadlineAt ?? tdoc.endAt;
  const obscured = activeSnapshot?.status.obscurePaper === true;

  const ruleLabel = RULE_LABEL[tdoc.rule] || tdoc.rule;
  const phase = useWorkspacePhase(clock, tdoc.beginAt, effectiveEndAt);
  const supplementActive = activeSnapshot?.status.entryStage === 'supplement_answering'
    && activeSnapshot.status.closeReason === 'student_hand_in'
    && activeSnapshot.status.supplementPids.length > 0;
  const supplementPidSet = useMemo(
    () => (supplementActive ? new Set(activeSnapshot?.status.supplementPids ?? []) : null),
    [supplementActive, activeSnapshot?.status.supplementPids],
  );
  const inWindow = activeSnapshot
    ? activeSnapshot.status.roundState === 'open'
    : phase === 'in_window';
  const notStarted = activeSnapshot
    ? activeSnapshot.status.roundState === null && phase === 'not_started'
    : phase === 'not_started';
  const ended = activeSnapshot
    ? activeSnapshot.status.roundState === 'closed' && !supplementActive
    : phase === 'ended';

  return (
    <div className="space-y-6">
      {standaloneBanner ? (
        <Alert tone={standaloneBanner.tone} title={standaloneBanner.title}>
          {standaloneBanner.detail}
        </Alert>
      ) : null}

      {adminPreview ? (
        <Alert tone="warning" title="管理员预览模式">
          未通过 Qt Client 接入。不会创建 Vigil 会话；提交按钮已禁用。
        </Alert>
      ) : null}

      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Badge variant="outline" className="font-mono">
              {ruleLabel}
            </Badge>
            {notStarted ? (
              <span className="inline-flex items-center gap-1.5 text-sm text-fg">
                <StatusDot tone="info" />
                未开始
              </span>
            ) : null}
            {inWindow ? (
              <span className="inline-flex items-center gap-1.5 text-sm text-fg">
                <StatusDot tone="success" pulse />
                进行中
              </span>
            ) : null}
            {supplementActive ? (
              <span className="inline-flex items-center gap-1.5 text-sm text-fg">
                <StatusDot tone="info" pulse />
                补答中
              </span>
            ) : null}
            {ended ? (
              <span className="inline-flex items-center gap-1.5 text-sm text-fg-muted">
                <StatusDot />
                已结束
              </span>
            ) : null}
            {tdoc.entryMode === 'client_required' ? <Badge variant="outline">客户端强制</Badge> : null}
          </div>
          <Button asChild variant="secondary" size="sm">
            <a href={selectorHref}>
              <ArrowLeft aria-hidden="true" />
              返回考试入口
            </a>
          </Button>
        </div>
        <div className="mt-3 min-w-0 break-words">
          <h2 className="text-lg font-semibold">{tdoc.title}</h2>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-4 text-sm text-fg-muted">
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <Clock className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
            <DateTime value={tdoc.beginAt} />
            <span>～</span>
            <DateTime value={effectiveEndAt} />
          </span>
        </div>
      </Panel>

      {teamContext?.teamInfo ? (
        <div data-team-exam-workspace={teamContext.teamRole}>
          <Panel>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-surface-sunken text-fg-subtle">
                  <Users className="size-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="truncate font-medium text-fg">{teamContext.teamInfo.name}</p>
                  <p className="text-xs text-fg-subtle">
                    {teamContext.teamInfo.memberUids.length} 人队伍 · <TeamExamModeSummary context={teamContext} includeTeamName={false} />
                  </p>
                </div>
              </div>
              {teamContext.teamRole === 'member' ? (
                <Badge variant="soft" tone="warning" className="self-start">
                  可看题与本队记录，不可运行或提交
                </Badge>
              ) : null}
            </div>
          </Panel>
        </div>
      ) : null}

      {tdoc.content ? (
        <Panel
          title={(
            <span className="inline-flex items-center gap-2">
              <BookOpen className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
              比赛说明
            </span>
          )}
        >
          <MarkdownView content={tdoc.content} />
        </Panel>
      ) : null}

      {obscured ? (
        <Panel>
          <EmptyState
            compact
            icon={<Lock aria-hidden="true" />}
            title={activeSnapshot?.status.paused && activeSnapshot.status.roundState === null
              ? '候考等待中'
              : '试题已暂时遮蔽'}
            description={activeSnapshot?.status.paused && activeSnapshot.status.roundState === null
              ? '教师恢复后即可查看试题并作答。'
              : '终端网络锁确认后将自动恢复题目列表。'}
          />
        </Panel>
      ) : (
        <Panel
          title={(
            <span className="inline-flex items-center gap-2">
              <ListChecks className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
              题目列表
            </span>
          )}
        >
          {!tdoc.pids || tdoc.pids.length === 0 ? (
            <p className="text-sm text-fg-muted">
              {problemsHiddenBeforeStart ? '考试还没开始，所以现在没有题目。' : '该比赛没有题目'}
            </p>
          ) : (
            <ul className="divide-y divide-line">
              {tdoc.pids.map((pid, index) => {
                const pdoc = pdict[String(pid)];
                const label = getAlphabeticId(index);
                const rawHref = urls.problem ? String(urls.problem).replace('__PID__', String(pid)) : `/p/${pid}?tid=${tid}`;
                const href = domainPath(rawHref);
                const status = problemStatusByPid ? getContestProblemStatus(problemStatusByPid[String(pid)]?.status) : null;
                return (
                  <li key={pid} className="min-w-0">
                    <a
                      href={href}
                      className="flex min-w-0 items-center gap-3 rounded-sm py-3 outline-none hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      <span className="shrink-0 font-mono text-sm font-semibold text-fg-subtle">{label}</span>
                      <span className="min-w-0 flex-1 truncate text-sm text-fg">{pdoc?.title || `P${pid}`}</span>
                      {supplementPidSet ? (
                        <Badge variant="soft" tone={supplementPidSet.has(pid) ? 'info' : 'neutral'} size="sm" className="shrink-0">
                          {supplementPidSet.has(pid) ? '新增补答题' : '原题已锁定'}
                        </Badge>
                      ) : null}
                      {problemStatusByPid ? (
                        <Badge
                          variant="outline"
                          tone={status?.code === 'pass' ? 'success' : status?.code === 'fail' ? 'danger' : 'neutral'}
                          title={status?.title || '尚未提交'}
                          className="shrink-0"
                        >
                          {status?.label || '未提交'}
                        </Badge>
                      ) : null}
                      <ChevronRight className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      )}

      <div className="grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Button asChild variant="secondary" className="w-full justify-start">
          <a href={domainPath(urls.ranking || `/contest/${tid}/scoreboard`)}>
            <Trophy />
            榜单
          </a>
        </Button>
        <Button asChild variant="secondary" className="w-full justify-start">
          <a href={domainPath(urls.announcements || `/contest/${tid}/clarification`)}>
            <MessageCircle />
            澄清
          </a>
        </Button>
        {tdoc.allowPrint && !obscured ? (
          <Button asChild variant="secondary" className="w-full justify-start">
            <a href={domainPath(urls.print || `/contest/${tid}/print`)}>
              <Printer />
              打印
            </a>
          </Button>
        ) : null}
        {/* Legacy standalone workspace only. Client shell keeps personal submissions inside the IDE/history panel. */}
        {!examModeRecord.enabled ? (
          <Button asChild variant="secondary" className="w-full justify-start">
            <a href={domainPath(`/record?tid=${tid}&uidOrName=${currentUserId}`)}>
              <Code />
              我的提交
            </a>
          </Button>
        ) : null}
      </div>

      {ended ? <Alert tone="neutral">该比赛已经结束。仍可查看题目与榜单，但无法提交。</Alert> : null}
    </div>
  );
}

export function ContestWorkspacePage() {
  const { page, domain, user } = useBootstrap();
  const { tdoc } = page.data as WorkspaceData;
  const tid = String(tdoc._id || tdoc.docId);
  useVigilPage(page.data, domain.id, user.id, tid);
  return (
    <ExamHomeShell tid={tid}>
      <ContestWorkspaceContent />
    </ExamHomeShell>
  );
}
