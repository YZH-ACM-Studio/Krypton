import { isRecord, letterLabel } from '@hydrooj/common';
import { Bell, Clock, HelpCircle, Lock, MessageSquare, Send } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo } from 'react';
import { ExamContestShell } from '@/components/layout/exam-shell';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { useBootstrap } from '@/lib/bootstrap';
import { useVigilPage } from '@/lib/vigil-page';
import {
  controlBannerInfo,
  ExamControlContext,
  isControlReadOnly,
  parseStudentExamControl,
  useExamControlContext,
  useExamControlPoller,
  type ExamControlSnapshot,
  type StudentExamControlStatus,
} from '@/lib/exam-control-poller';
import { useAnchoredExamClock, useClockNow, type ExamServerClock } from '@/lib/exam-server-clock';
import { formatRelativeTime } from '@/lib/format';

const loadMarkdownRenderer = () => import('@/components/markdown-renderer');
const loadContestManage = () => import('@/pages/contest-manage');
const loadDiscussions = () => import('@/pages/discussions');
const loadRecords = () => import('@/pages/records');

const LazyMarkdownEditor = lazy(() => loadMarkdownRenderer().then((m) => ({ default: m.MarkdownEditor })));
const LazyMarkdownView = lazy(() => loadMarkdownRenderer().then((m) => ({ default: m.MarkdownView })));
const LazyContestScoreboardPage = lazy(() => import('@/pages/contests').then((m) => ({ default: m.ContestScoreboardPage })));
const LazyContestPrintPage = lazy(() => loadContestManage().then((m) => ({ default: m.ContestPrintPage })));
const LazyContestProblemListPage = lazy(() => loadContestManage().then((m) => ({ default: m.ContestProblemListPage })));
const LazyDiscussionCreatePage = lazy(() => import('@/pages/discussion-manage').then((m) => ({ default: m.DiscussionCreatePage })));
const LazyDiscussionDetailPage = lazy(() => loadDiscussions().then((m) => ({ default: m.DiscussionDetailPage })));
const LazyDiscussionsPage = lazy(() => loadDiscussions().then((m) => ({ default: m.DiscussionsPage })));
const LazyContestWorkspaceContent = lazy(() => import('@/pages/exam-mode/workspace').then((m) => ({ default: m.ContestWorkspaceContent })));
const LazyProblemDetailPage = lazy(() => import('@/pages/problem-detail').then((m) => ({ default: m.ProblemDetailPage })));
const LazyProblemSubmitPage = lazy(() => import('@/pages/problem-submit').then((m) => ({ default: m.ProblemSubmitPage })));
const LazyRecordDetailPage = lazy(() => loadRecords().then((m) => ({ default: m.RecordDetailPage })));
const LazyRecordsPage = lazy(() => loadRecords().then((m) => ({ default: m.RecordsPage })));

const PROBLEM_BEARING_TEMPLATES = new Set([
  'contest_problemlist.html',
  'exam_announcements.html',
  'problem_detail.html',
  'problem_submit.html',
  'contest_print.html',
]);

interface ExamContestDocument {
  beginAt?: string | number | Date;
  pids?: Array<string | number>;
  title?: string;
}

interface ExamContestProblem {
  title?: string;
}

interface ClarificationReply {
  _id?: unknown;
  content?: string;
}

interface ClarificationDocument {
  _id?: unknown;
  subject?: unknown;
  updateAt?: unknown;
  content?: string;
  reply?: ClarificationReply[];
  owner?: unknown;
}

interface ExamContestPageData {
  canSubmitClarification?: boolean;
  examMode?: {
    tid?: string;
    contentTemplate?: string;
    examControl?: unknown;
  };
  tdoc?: ExamContestDocument;
  pdict?: Record<string, ExamContestProblem>;
  tcdocs?: ClarificationDocument[];
  previewMode?: boolean;
}

function readPageData(raw: unknown): ExamContestPageData {
  if (!isRecord(raw)) return {};
  return raw as ExamContestPageData;
}

function parseInitialExamControl(raw: unknown): StudentExamControlStatus | null {
  if (raw === undefined || raw === null) return null;
  return parseStudentExamControl(raw);
}

function formatRemainingClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00:00';
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function LiveExamControlCountdown({
  snapshot,
  clock,
}: {
  snapshot: ExamControlSnapshot;
  clock: ExamServerClock;
}) {
  const now = useClockNow(clock);
  const deadlineIso = snapshot.status.effectiveDeadlineAt ?? snapshot.status.contestEndAt;
  const deadlineMs = Date.parse(deadlineIso);
  const supplementActive = snapshot.status.roundState === 'closed'
    && snapshot.status.closeReason === 'student_hand_in'
    && snapshot.status.supplementPids.length > 0
    && Number.isFinite(deadlineMs)
    && now < deadlineMs;
  if (!Number.isFinite(deadlineMs) || (snapshot.status.roundState === 'closed' && !supplementActive)) return null;
  const remaining = deadlineMs - now;
  const extended = snapshot.status.baseDeadlineAt !== null
    && snapshot.status.effectiveDeadlineAt !== null
    && Date.parse(snapshot.status.effectiveDeadlineAt) > Date.parse(snapshot.status.baseDeadlineAt);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2 text-xs text-fg-muted">
      <span className="inline-flex items-center gap-1.5">
        <Clock className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
        <span>{supplementActive ? '新增题补答剩余' : extended ? '有效截止已调整' : '本场作答剩余'}</span>
      </span>
      <span className="font-mono text-sm font-semibold text-fg tabular">{formatRemainingClock(remaining)}</span>
    </div>
  );
}

function ExamControlObscuredPanel({ snapshot }: { snapshot: ExamControlSnapshot }) {
  const preStartPaused = snapshot.status.paused && snapshot.status.roundState === null;
  return (
    <Panel>
      <EmptyState
        icon={<Lock aria-hidden="true" />}
        title={preStartPaused ? '候考等待中' : '试题已暂时遮蔽'}
        description={preStartPaused
          ? '教师恢复后即可查看试题并作答。'
          : '终端网络锁确认期间暂不显示试题，确认后将自动恢复。'}
      />
    </Panel>
  );
}

function clarificationSubjectLabel(tdoc: ExamContestDocument, pdict: Record<string, ExamContestProblem>, subject: unknown) {
  const key = String(subject ?? '0');
  if (!subject || key === '0') return '比赛整体';
  if (key === '-1') return '技术问题';
  const pids: Array<string | number> = Array.isArray(tdoc.pids) ? tdoc.pids : [];
  const index = pids.findIndex((pid) => String(pid) === key);
  const letter = index >= 0 ? letterLabel(index) : key;
  return `${letter}. ${pdict[key]?.title || `P${key}`}`;
}

function ClarificationCard({
  tc,
  tdoc,
  pdict,
  locale,
  kind,
}: {
  tc: ClarificationDocument;
  tdoc: ExamContestDocument;
  pdict: Record<string, ExamContestProblem>;
  locale: string;
  kind: 'broadcast' | 'question';
}) {
  const isBroadcast = kind === 'broadcast';
  return (
    <Panel
      title={(
        <span className="flex w-full min-w-0 flex-wrap items-center gap-2">
          {isBroadcast ? <Bell className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" /> : <MessageSquare className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />}
          <Badge variant="soft" tone={isBroadcast ? 'brand' : 'neutral'}>{isBroadcast ? '比赛公告' : '我的提问'}</Badge>
          <Badge variant="outline" className="max-w-full min-w-0 shrink overflow-hidden">
            <span className="min-w-0 truncate">{clarificationSubjectLabel(tdoc, pdict, tc.subject)}</span>
          </Badge>
          <span className="text-xs font-normal text-fg-subtle">{tc.updateAt ? formatRelativeTime(tc.updateAt, locale) : ''}</span>
        </span>
      )}
    >
      <Suspense fallback={<div className="min-h-12" aria-busy="true" />}>
        <div className="space-y-3">
          <LazyMarkdownView content={tc.content || ''} preferredLang={locale} />
          {Array.isArray(tc.reply) && tc.reply.length > 0 ? (
            <div className="space-y-2 border-t border-line pt-3">
              <p className="text-xs font-medium text-fg-subtle">{isBroadcast ? '补充说明' : '裁判回复'}</p>
              {tc.reply.map((reply, index) => (
                <div key={String(reply._id || index)} className="rounded-md bg-surface-sunken p-3">
                  <LazyMarkdownView content={reply.content || ''} preferredLang={locale} />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </Suspense>
    </Panel>
  );
}

function ExamAnnouncementsPage() {
  const bs = useBootstrap();
  const controlCtx = useExamControlContext();
  const controlReadOnly = controlCtx?.controlReadOnly === true;
  const data = readPageData(bs.page.data);
  const tdoc = data.tdoc || {};
  const pdict = data.pdict || {};
  const tcdocs = data.tcdocs || [];
  const pids: Array<string | number> = Array.isArray(tdoc.pids) ? tdoc.pids : [];
  const broadcasts = tcdocs.filter((tc) => Number(tc.owner || 0) === 0);
  const questions = tcdocs.filter((tc) => Number(tc.owner || 0) !== 0);

  return (
    <div className="space-y-6">
      <div className="min-w-0">
        <h2 className="text-lg font-semibold">公告与答疑</h2>
        <p className="min-w-0 break-words text-sm text-fg-muted">{tdoc.title}</p>
      </div>

      {data.canSubmitClarification === true && data.previewMode !== true ? (
        <Panel
          title={(
            <span className="inline-flex items-center gap-2">
              <Send className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
              提交提问
            </span>
          )}
        >
          <form
            method="post"
            className="space-y-5"
            onSubmit={(event) => {
              if (controlReadOnly) event.preventDefault();
            }}
          >
            <input type="hidden" name="operation" value="clarification" />
            <FormField label="主题" htmlFor="exam-clarification-subject">
              <SimpleSelect
                id="exam-clarification-subject"
                name="subject"
                defaultValue="0"
                disabled={controlReadOnly}
                options={[
                  { value: '0', label: '比赛整体' },
                  { value: '-1', label: '技术问题' },
                  ...pids.map((pid, index) => ({
                    value: String(pid),
                    label: `${letterLabel(index)}. ${pdict[String(pid)]?.title || `P${pid}`}`,
                  })),
                ]}
              />
            </FormField>
            <Suspense fallback={<div className="min-h-36 rounded-md border border-line bg-surface-sunken" aria-busy="true" />}>
              <LazyMarkdownEditor name="content" value="" minHeight={150} preferredLang={bs.locale} />
            </Suspense>
            <Button type="submit" size="sm" variant="primary" disabled={controlReadOnly}>
              <Send />
              发送
            </Button>
          </form>
        </Panel>
      ) : null}

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-fg">比赛公告</h3>
          <p className="text-xs text-fg-subtle">裁判广播与公开说明</p>
        </div>
        {broadcasts.length ? (
          broadcasts.map((tc) => <ClarificationCard key={String(tc._id)} tc={tc} tdoc={tdoc} pdict={pdict} locale={bs.locale} kind="broadcast" />)
        ) : (
          <EmptyState compact icon={<HelpCircle />} title="暂无比赛公告" />
        )}
      </section>

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-fg">我的提问 / 答疑</h3>
          <p className="text-xs text-fg-subtle">仅显示与你相关的问题和回复</p>
        </div>
        {questions.length ? (
          questions.map((tc) => <ClarificationCard key={String(tc._id)} tc={tc} tdoc={tdoc} pdict={pdict} locale={bs.locale} kind="question" />)
        ) : (
          <EmptyState compact icon={<HelpCircle />} title="暂无我的提问" />
        )}
      </section>
    </div>
  );
}

function renderExamContestContent(template: string) {
  switch (template) {
    case 'contest_workspace.html':
      return <LazyContestWorkspaceContent />;
    case 'contest_problemlist.html':
      return <LazyContestProblemListPage />;
    case 'exam_announcements.html':
      return <ExamAnnouncementsPage />;
    case 'problem_detail.html':
      return <LazyProblemDetailPage />;
    case 'problem_submit.html':
      return <LazyProblemSubmitPage />;
    case 'record_main.html':
      return <LazyRecordsPage />;
    case 'contest_scoreboard.html':
      return <LazyContestScoreboardPage />;
    case 'contest_print.html':
      return <LazyContestPrintPage />;
    case 'record_detail.html':
      return <LazyRecordDetailPage />;
    case 'discussion_main_or_node.html':
      return <LazyDiscussionsPage />;
    case 'discussion_detail.html':
      return <LazyDiscussionDetailPage />;
    case 'discussion_create.html':
      return <LazyDiscussionCreatePage />;
    default:
      return <LazyContestWorkspaceContent />;
  }
}

function VisibleExamContent({ tid }: { tid: string }) {
  const bs = useBootstrap();
  useVigilPage(tid ? bs.page.data : null, bs.domain.id, bs.user.id, tid);
  return null;
}

export function ExamContestPage() {
  const bs = useBootstrap();
  const data = readPageData(bs.page.data);
  const template = String(data.examMode?.contentTemplate || 'contest_workspace.html');
  const marker = <VisibleExamContent tid={data.examMode?.tid || ''} />;
  const initialControl = useMemo(
    () => (data.previewMode === true ? null : parseInitialExamControl(data.examMode?.examControl)),
    [data.examMode?.examControl, data.previewMode],
  );
  const anchoredClock = useAnchoredExamClock(initialControl?.serverNow ?? bs.generatedAt);
  const { snapshot, pollNow } = useExamControlPoller(
    initialControl,
    initialControl ? anchoredClock : null,
    { enabled: initialControl !== null, hasInitialProblems: Object.keys(data.pdict || {}).length > 0 },
  );

  useEffect(() => {
    if (snapshot?.reloadRequired) {
      window.location.reload();
    }
  }, [snapshot?.reloadRequired]);

  const controlReadOnly = isControlReadOnly(snapshot);
  const banner = controlBannerInfo(snapshot);
  const obscureSubpage = snapshot !== null && snapshot.status.obscurePaper && PROBLEM_BEARING_TEMPLATES.has(template);

  const contextValue = useMemo(
    () => (snapshot ? { snapshot, clock: anchoredClock, controlReadOnly, pollNow } : null),
    [snapshot, anchoredClock, controlReadOnly, pollNow],
  );

  const inner = (
    <div
      className="space-y-4"
      onSubmitCapture={(event) => {
        if (controlReadOnly) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onKeyDownCapture={(event) => {
        if (controlReadOnly && (event.key === 'F9' || event.key === 'F10')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {banner ? (
        <Alert tone={banner.tone} title={banner.title}>
          {banner.detail}
        </Alert>
      ) : null}
      {snapshot && !snapshot.status.obscurePaper ? (
        <LiveExamControlCountdown snapshot={snapshot} clock={anchoredClock} />
      ) : null}
      {obscureSubpage ? (
        <><ExamControlObscuredPanel snapshot={snapshot} />{marker}</>
      ) : (
        <Suspense key={template} fallback={<div className="min-h-48" aria-busy="true" />}>
          {renderExamContestContent(template)}
          {marker}
        </Suspense>
      )}
    </div>
  );

  const shell = <ExamContestShell>{inner}</ExamContestShell>;
  return contextValue ? (
    <ExamControlContext.Provider value={contextValue}>
      {shell}
    </ExamControlContext.Provider>
  ) : shell;
}
