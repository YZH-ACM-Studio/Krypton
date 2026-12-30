import { practiceScoreText, type PracticeScore } from '@/lib/scoreboard-practice';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { readProblemCounts } from '@/lib/scoreboard-problem-counts';
import {
  ArrowRight,
  BookOpen,
  Calendar,
  CheckCircle2,
  ChevronRight,
  Clock,
  Code,
  Crown,
  Download,
  Eye,
  FileText,
  Flag,
  ImageDown,
  LayoutGrid,
  List,
  Lock,
  MessageSquare,
  Pencil,
  Radio,
  Settings,
  ShieldCheck,
  Trophy,
  Users,
} from 'lucide-react';
import { MarkdownView } from '@/components/markdown-renderer';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Progress, StatusDot } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { Page, PageHeader } from '@/components/ui/page';
import { MEDAL_TEXT_CLASS, rankMedal } from '@/pages/rankboard/award-display';
import { Pagination } from '@/components/ui/pagination';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { scoreTone } from '@/components/ui/verdict';
import { useBootstrap, type GenericUserDoc } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import {
  examContestId,
  filterOfficialScoreboardRows,
  isExamRule,
  officialOnlyFromLocation,
  postContestProblemEntryUrl,
  prioritizeCurrentScoreboardRows,
  scoreboardParticipantColumn,
  scoreboardRowMatches,
  scoreboardScoreColor,
} from '@/lib/contest-exam-display';
import { formatDateTime, replaceRouteTokens, toDate } from '@/lib/format';
import {
  buildScoreboardImageModel,
  canShowScoreboardImageExport,
  renderScoreboardImage,
  scoreboardExportPlainText,
  scoreboardImageFilename,
  type ScoreboardImageCell,
  type ScoreboardImageColumn,
  type ScoreboardImageRow,
  type ScoreboardSnapshotMode,
} from '@/lib/scoreboard-image-export';
import { ExamContestDetailPage } from '@/pages/contest-exam-detail';
import { participantRecordsUrl } from '@/lib/record-navigation';
import {
  groupRefPlainLabel,
  parseGroupRefOptions,
} from '@/components/teach/group-ref-picker';

interface ContestDoc {
  docId?: string | number;
  title?: string;
  rule?: string;
  beginAt?: unknown;
  endAt?: unknown;
  lockAt?: unknown;
  attend?: number;
  rated?: boolean;
  participationMode?: string;
  entryMode?: string;
  content?: string | Record<string, string>;
  allowViewCode?: boolean;
  allowPostContestView?: boolean;
  hidden?: boolean;
  allowPrint?: boolean;
  unlocked?: boolean;
  pids?: (string | number)[];
}

interface ContestStatusDoc {
  attend?: number;
  rank?: number;
  score?: number;
  endAt?: unknown;
}

interface ContestExamUrls {
  overview?: string;
  ranking?: string;
  record?: string;
  problem?: string;
}

interface ScoreboardProblemBrief {
  title?: string;
  nAccept?: number;
  nSubmit?: number;
}

interface ScoreboardCell {
  practice?: PracticeScore;
  practiceOnly?: boolean;
  selfVisible?: boolean;
  type?: string;
  value?: string | number;
  raw?: unknown;
  team?: TeamScoreboardCellMeta;
  score?: number;
  scorePercentage?: number;
  hover?: string;
  style?: string;
  studentDivergence?: boolean;
}

interface TeamScoreboardCellMeta {
  name?: string;
  captainUid?: number;
  memberUids?: number[];
}

interface ContestsPageData {
  attended?: boolean | number;
  availableViews?: Record<string, string> | Array<[string, string]>;
  canExportScoreboardImage?: boolean;
  canExportScoreboardPrivateIdentity?: boolean;
  canManageContest?: boolean;
  schoolScopeView?: boolean;
  canUnlockScoreboard?: boolean;
  canViewLockedRealtime?: boolean;
  scoreboardLocked?: boolean;
  canViewRecord?: boolean;
  currentUserId?: unknown;
  examMode?: {
    enabled?: boolean;
    teamId?: unknown;
    urls?: ContestExamUrls;
  };
  files?: Array<{ name?: string }>;
  group?: string;
  groups?: unknown[];
  scoreboardGroups?: unknown;
  page?: unknown;
  pdict?: Record<string, ScoreboardProblemBrief>;
  pids?: Array<string | number>;
  postContestPractice?: {
    open?: boolean;
    supported?: boolean;
    closedBySetting?: boolean;
  };
  postContestViewClosed?: boolean;
  unrankRoster?: {
    enabled?: boolean;
    saved?: boolean;
    viewerIncluded?: boolean;
  };
  virtualContest?: {
    eligibility?: { allowed?: boolean; reason?: string };
    attempt?: { _id?: string; status?: string } | null;
  };
  q?: string;
  rows?: ScoreboardCell[][];
  rule?: string;
  rules?: Record<string, string>;
  studentDict?: Record<string, { studentId: string; realName: string; groupIds?: string[] }>;
  scoreboardSnapshotMode?: ScoreboardSnapshotMode;
  tdoc?: ContestDoc;
  tdocs?: ContestDoc[];
  teamCount?: number;
  teamStatus?: ContestStatusDoc;
  tpcount?: unknown;
  tsdict?: Record<string, ContestStatusDoc>;
  tsdoc?: ContestStatusDoc;
  udict?: Record<string, GenericUserDoc>;
}

/* ────────────────────────────────────────────────────────────────── */
/*  Shared helpers                                                   */
/* ────────────────────────────────────────────────────────────────── */

function contestState(c: ContestDoc) {
  const now = Date.now();
  const begin = toDate(c.beginAt)?.getTime() || 0;
  const end = toDate(c.endAt)?.getTime() || 0;
  if (!begin || !end) return { label: '待发布', phase: 'draft' as const };
  if (now < begin) return { label: '即将开始', phase: 'upcoming' as const };
  if (now >= end) return { label: '已结束', phase: 'ended' as const };
  return { label: '进行中', phase: 'running' as const };
}

function contestStatusTone(phase: ReturnType<typeof contestState>['phase']): { tone: BadgeTone; pulse: boolean } {
  if (phase === 'running') return { tone: 'success', pulse: true };
  if (phase === 'upcoming') return { tone: 'info', pulse: false };
  return { tone: 'neutral', pulse: false };
}

function ruleLabel(rule?: string): string {
  switch ((rule || '').toLowerCase()) {
    case 'acm':
      return 'XCPC';
    case 'oi':
      return 'OI';
    case 'ioi':
      return 'IOI';
    case 'strictioi':
      return 'IOI 严格';
    case 'ledo':
      return 'Ledo';
    case 'homework':
      return '作业';
    case 'exam':
      return '考试';
    default:
      return rule || '—';
  }
}

function isTeamContest(c: ContestDoc): boolean {
  return c.rule === 'acm' && c.participationMode === 'team';
}

function teamWorkspaceUrl(c: ContestDoc): string {
  return domainPath(`/contest/${encodeURIComponent(String(c.docId))}/teams`);
}

/** Live countdown that re-renders every second while the contest matters, and stops immediately once expired. */
function useCountdown(target: number | null, onReach?: () => void) {
  const [now, setNow] = useState(() => Date.now());
  const onReachRef = useRef(onReach);
  onReachRef.current = onReach;
  useEffect(() => {
    if (!target) return;
    const current = Date.now();
    if (target - current <= 0) {
      setNow((prev) => (target - prev <= 0 ? prev : current));
      onReachRef.current?.();
      return;
    }
    const t = setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (target - next <= 0) {
        clearInterval(t);
        onReachRef.current?.();
      }
    }, 1000);
    return () => clearInterval(t);
  }, [target]);
  if (!target) return null;
  const remaining = target - now;
  if (remaining <= 0) return { expired: true, days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 };
  return {
    expired: false,
    days: Math.floor(remaining / (1000 * 60 * 60 * 24)),
    hours: Math.floor((remaining / (1000 * 60 * 60)) % 24),
    minutes: Math.floor((remaining / (1000 * 60)) % 60),
    seconds: Math.floor((remaining / 1000) % 60),
    total: remaining,
  };
}

function fmtCountdown(c: ReturnType<typeof useCountdown>) {
  if (!c) return '—';
  if (c.expired) return '00:00:00';
  const pad = (n: number) => String(n).padStart(2, '0');
  if (c.days > 0) return `${c.days}天 ${pad(c.hours)}:${pad(c.minutes)}:${pad(c.seconds)}`;
  return `${pad(c.hours)}:${pad(c.minutes)}:${pad(c.seconds)}`;
}

function countdownProgress(phase: ReturnType<typeof contestState>['phase'], beginAt: number, endAt: number) {
  if (!beginAt || !endAt || endAt <= beginAt) return 0;
  if (phase === 'upcoming') return 0;
  if (phase === 'ended') return 100;
  const pct = ((Date.now() - beginAt) / (endAt - beginAt)) * 100;
  return Math.min(100, Math.max(0, pct));
}

function CountdownUnit({ value, label, wide = false }: { value: string | number; label: string; wide?: boolean }) {
  return (
    <span className="inline-flex items-end gap-1">
      <span
        className={`inline-flex h-8 items-center justify-center rounded-md border border-line bg-surface px-1.5 font-mono text-lg font-semibold tabular sm:h-10 sm:px-2 ${wide ? 'min-w-10 sm:min-w-16' : 'min-w-8 sm:min-w-12'}`}
      >
        {value}
      </span>
      <span className="pb-0.5 text-2xs text-fg-subtle sm:pb-1">{label}</span>
    </span>
  );
}

function CountdownStrip({
  phase,
  beginAt,
  endAt,
  onTargetReached,
}: {
  phase: ReturnType<typeof contestState>['phase'];
  beginAt: number;
  endAt: number;
  onTargetReached?: () => void;
}) {
  const countdownTarget = phase === 'upcoming' ? beginAt : phase === 'running' ? endAt : null;
  const liveCd = useCountdown(countdownTarget, onTargetReached);
  const cd = liveCd || (phase === 'ended' ? { expired: true, days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 } : null);
  const isRunning = phase === 'running';
  const isUpcoming = phase === 'upcoming';
  const progress = countdownProgress(phase, beginAt, endAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const label = isRunning ? '距离结束' : isUpcoming ? '距离开始' : '比赛已结束';
  const tone = isRunning
    ? 'border-success-line bg-success-soft'
    : isUpcoming
      ? 'border-warning-line bg-warning-soft'
      : 'border-line bg-surface-sunken';
  return (
    <section className={`rounded-lg border ${tone}`}>
      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] lg:items-center">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-lg border border-line bg-surface">
            {isRunning ? (
              <Radio className="size-4 text-success-fg" />
            ) : isUpcoming ? (
              <Clock className="size-4 text-warning-fg" />
            ) : (
              <CheckCircle2 className="size-4 text-fg-subtle" />
            )}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-fg">{label}</p>
            <p className="text-xs text-fg-subtle">{isRunning ? '比赛正在进行' : isUpcoming ? '准备阶段' : '可查看赛后信息'}</p>
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
          <CountdownUnit value={cd?.expired ? '0' : cd?.days || 0} label="天" wide />
          <span className="text-lg font-semibold text-fg-subtle">:</span>
          <CountdownUnit value={cd?.expired ? '00' : pad(cd?.hours || 0)} label="时" />
          <span className="text-lg font-semibold text-fg-subtle">:</span>
          <CountdownUnit value={cd?.expired ? '00' : pad(cd?.minutes || 0)} label="分" />
          <span className="text-lg font-semibold text-fg-subtle">:</span>
          <CountdownUnit value={cd?.expired ? '00' : pad(cd?.seconds || 0)} label="秒" />
        </div>

        <div className="flex w-full min-w-0 flex-col gap-2">
          <div className="flex items-center justify-between text-xs text-fg-subtle">
            <span>{isRunning ? '比赛进度' : isUpcoming ? '等待开始' : '已完成'}</span>
            <span className="font-mono tabular">{Math.round(progress)}%</span>
          </div>
          {isRunning || isUpcoming ? (
            <Progress value={progress} tone={isRunning ? 'success' : 'warning'} size="sm" />
          ) : (
            <div className="h-1 overflow-hidden rounded-full bg-surface-active">
              <div className="h-full rounded-full bg-fg-subtle" style={{ width: `${progress}%` }} />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/* ────────────────────────────────────────────────────────────────── */
/*  Contest list page                                                */
/* ────────────────────────────────────────────────────────────────── */

const VIEW_KEY = 'krypton.contests.view';

export function ContestsPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ContestsPageData;
  const tdocs: ContestDoc[] = data.tdocs || [];
  const page = Number(data.page) || 1;
  const tpcount = Number(data.tpcount) || 1;
  const locale = bs.locale;
  const groups: string[] = Array.isArray(data.groups)
    ? data.groups.filter((item): item is string => typeof item === 'string')
    : [];
  const rules: Record<string, string> = data.rules || {};
  const tsdict: Record<string, ContestStatusDoc> = data.tsdict || {};
  const currentGroup = data.group || '';
  const currentRule = data.rule || '';
  const currentQuery = data.q || '';

  const [view, setView] = useState<'list' | 'cards'>(() => {
    try {
      return (localStorage.getItem(VIEW_KEY) as 'list' | 'cards' | null) || 'list';
    } catch {
      return 'list';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      /* ignore */
    }
  }, [view]);

  // Status filter (client-side, since server doesn't filter by status)
  const [statusFilter, setStatusFilter] = useState<'all' | 'running' | 'upcoming' | 'ended'>('all');

  // Bucket contests by phase for stats + sort
  const buckets = useMemo(() => {
    const running: ContestDoc[] = [];
    const upcoming: ContestDoc[] = [];
    const ended: ContestDoc[] = [];
    for (const c of tdocs) {
      const st = contestState(c);
      if (st.phase === 'running') running.push(c);
      else if (st.phase === 'upcoming') upcoming.push(c);
      else if (st.phase === 'ended') ended.push(c);
    }
    return { running, upcoming, ended };
  }, [tdocs]);

  const filteredDocs = useMemo(() => {
    if (statusFilter === 'all') return tdocs;
    if (statusFilter === 'running') return buckets.running;
    if (statusFilter === 'upcoming') return buckets.upcoming;
    return buckets.ended;
  }, [statusFilter, tdocs, buckets]);

  const pageBase = (() => {
    const query = new URLSearchParams();
    if (currentQuery) query.set('q', currentQuery);
    if (currentGroup) query.set('group', currentGroup);
    if (currentRule) query.set('rule', currentRule);
    const suffix = query.toString();
    return suffix ? `${bs.urls.contests}?${suffix}` : bs.urls.contests;
  })();

  return (
    <Page width="wide">
      <PageHeader
        title="比赛"
        description={tpcount <= 1 ? `${tdocs.length} 场比赛` : undefined}
        actions={(
          <>
            <Button asChild variant="primary">
              <a href={`${bs.urls.contests}/create`}>创建比赛</a>
            </Button>
            <Button asChild variant="secondary">
              <a href={`${bs.urls.contests}/create?rule=exam`}>创建考试</a>
            </Button>
          </>
        )}
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCell
          label="进行中"
          value={buckets.running.length}
          marker={<StatusDot tone="success" pulse />}
          active={statusFilter === 'running'}
          onClick={() => setStatusFilter(statusFilter === 'running' ? 'all' : 'running')}
        />
        <StatCell
          label="即将开始"
          value={buckets.upcoming.length}
          marker={<StatusDot tone="info" />}
          active={statusFilter === 'upcoming'}
          onClick={() => setStatusFilter(statusFilter === 'upcoming' ? 'all' : 'upcoming')}
        />
        <StatCell
          label="已结束"
          value={buckets.ended.length}
          marker={<StatusDot />}
          active={statusFilter === 'ended'}
          onClick={() => setStatusFilter(statusFilter === 'ended' ? 'all' : 'ended')}
        />
        <StatCell
          label="我参加"
          value={Object.values(tsdict).filter((s) => s?.attend).length}
          marker={<Trophy className="size-3.5 text-brand-fg" />}
        />
      </div>

      <Panel>
        <form method="get" className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto_auto_auto] lg:items-end">
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs text-fg-subtle">搜索</span>
            <SearchInput name="q" defaultValue={currentQuery} placeholder="比赛名称" className="w-full" />
          </label>
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs text-fg-subtle">用户组</span>
            <SimpleSelect
              name="group"
              defaultValue={currentGroup}
              className="w-full lg:w-44"
              options={[{ value: '', label: '全部' }, ...groups.map((group) => ({ value: group, label: group }))]}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs text-fg-subtle">赛制</span>
            <SimpleSelect
              name="rule"
              defaultValue={currentRule}
              className="w-full lg:w-44"
              options={[{ value: '', label: '全部' }, ...Object.entries(rules).map(([key, label]) => ({ value: key, label }))]}
            />
          </label>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" variant="secondary">
              筛选
            </Button>
            <div className="ml-auto flex items-center gap-1 rounded-md border border-line bg-surface-sunken p-0.5">
              <Button
                type="button"
                size="sm"
                iconOnly
                variant={view === 'list' ? 'secondary' : 'ghost'}
                onClick={() => setView('list')}
                title="列表视图"
                aria-label="列表视图"
              >
                <List />
              </Button>
              <Button
                type="button"
                size="sm"
                iconOnly
                variant={view === 'cards' ? 'secondary' : 'ghost'}
                onClick={() => setView('cards')}
                title="卡片视图"
                aria-label="卡片视图"
              >
                <LayoutGrid />
              </Button>
            </div>
          </div>
        </form>
      </Panel>

      {statusFilter === 'all' && buckets.running.length > 0 ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2 text-sm font-medium text-fg">
            <StatusDot tone="success" pulse />
            进行中
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {buckets.running.map((c) => (
              <RunningContestCard key={String(c.docId)} c={c} bs={bs} tsdict={tsdict} />
            ))}
          </div>
        </div>
      ) : null}

      {filteredDocs.length === 0 ? (
        <EmptyState icon={<Trophy />} title="没有符合条件的比赛" compact />
      ) : view === 'list' ? (
        <ContestTable docs={filteredDocs} bs={bs} tsdict={tsdict} locale={locale} />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filteredDocs.map((c) => (
            <ContestCard key={String(c.docId)} c={c} bs={bs} tsdict={tsdict} />
          ))}
        </div>
      )}

      <Pagination current={page} total={tpcount} baseUrl={pageBase} />
    </Page>
  );
}

function StatCell({
  label,
  value,
  marker,
  active,
  onClick,
}: {
  label: string;
  value: number;
  marker: ReactNode;
  active?: boolean;
  onClick?: () => void;
}) {
  const body = (
    <span className="flex w-full items-center justify-between gap-3 text-left">
      <span>
        <span className="flex items-center gap-1.5 text-xs font-medium text-fg-subtle">
          {marker}
          {label}
        </span>
        <span className="mt-1 block text-xl font-semibold tabular text-fg">{value}</span>
      </span>
    </span>
  );
  if (!onClick) {
    return <div className="rounded-lg border border-line bg-surface p-3 shadow-xs">{body}</div>;
  }
  return (
    <Button
      type="button"
      variant={active ? 'soft' : 'secondary'}
      className="h-auto w-full justify-start px-3 py-3"
      onClick={onClick}
    >
      {body}
    </Button>
  );
}

function HiddenContestBadge({ hidden }: { hidden?: boolean }) {
  if (hidden !== true) return null;
  return (
    <Badge variant="outline" size="sm">
      已隐藏
    </Badge>
  );
}

function RuleBadge({ rule }: { rule?: string }) {
  return (
    <Badge variant="outline" size="sm">
      {ruleLabel(rule)}
    </Badge>
  );
}

const CONTEST_CARD = 'group flex h-full flex-col gap-3 rounded-lg border border-line bg-surface p-4 shadow-xs transition-[border-color,box-shadow] duration-(--dur-2) hover:border-line-strong hover:shadow-sm';

function RunningCountdown({ endAt }: { endAt: number }) {
  const cd = useCountdown(endAt);
  return <>剩余 {fmtCountdown(cd)}</>;
}

function RunningContestCard({ c, bs, tsdict }: { c: ContestDoc; bs: ReturnType<typeof useBootstrap>; tsdict: Record<string, ContestStatusDoc> }) {
  const endAt = toDate(c.endAt)?.getTime() || 0;
  const tsdoc: ContestStatusDoc = tsdict[String(c.docId)] || {};
  const detailUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: String(c.docId) });
  return (
    <article className={CONTEST_CARD}>
      <a href={detailUrl} className="flex min-w-0 flex-col gap-3">
        <div className="flex items-center gap-2 text-xs font-medium text-fg-muted">
          <StatusDot tone="success" pulse />
          进行中
          <span className="ml-auto flex items-center gap-1">
            <HiddenContestBadge hidden={c.hidden} />
            <RuleBadge rule={c.rule} />
          </span>
        </div>
        <h3 className="line-clamp-2 text-md font-semibold text-balance text-fg">{c.title || '未命名'}</h3>
        <div className="mt-auto flex items-center justify-between gap-2 text-xs text-fg-subtle">
          <span className="inline-flex items-center gap-1 tabular">
            <Clock className="size-3.5" />
            <RunningCountdown endAt={endAt} />
          </span>
          <span className="inline-flex items-center gap-1 tabular">
            <Users className="size-3.5" />
            {c.attend || 0}
          </span>
        </div>
        {tsdoc.attend ? (
          <Badge size="sm" tone="success">已参加</Badge>
        ) : (
          <Badge variant="outline" size="sm">未参加</Badge>
        )}
      </a>
      {isTeamContest(c) ? (
        <a href={teamWorkspaceUrl(c)} className="inline-flex items-center gap-1 text-xs font-medium text-brand-fg hover:underline">
          <Users className="size-3.5" />
          管理我的队伍
        </a>
      ) : null}
    </article>
  );
}

function ContestCard({ c, bs, tsdict }: { c: ContestDoc; bs: ReturnType<typeof useBootstrap>; tsdict: Record<string, ContestStatusDoc> }) {
  const st = contestState(c);
  const status = contestStatusTone(st.phase);
  const tsdoc: ContestStatusDoc = tsdict[String(c.docId)] || {};
  const detailUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: String(c.docId) });
  return (
    <article className={CONTEST_CARD}>
      <a href={detailUrl} className="flex min-w-0 flex-col gap-3">
        <div className="flex items-center gap-2 text-xs font-medium text-fg-muted">
          <StatusDot tone={status.tone} pulse={status.pulse} />
          {st.label}
          <span className="ml-auto flex items-center gap-1">
            <HiddenContestBadge hidden={c.hidden} />
            <RuleBadge rule={c.rule} />
          </span>
        </div>
        <h3 className="line-clamp-2 text-md font-semibold text-balance text-fg">{c.title || '未命名'}</h3>
        <div className="mt-auto flex items-center justify-between gap-2 text-xs text-fg-subtle">
          <span className="tabular">{formatDateTime(c.beginAt, bs.locale)}</span>
          <span className="inline-flex items-center gap-1 tabular">
            <Users className="size-3.5" />
            {c.attend || 0}
          </span>
        </div>
        {tsdoc.attend ? <Badge size="sm" tone="success">已参加</Badge> : null}
      </a>
      {isTeamContest(c) ? (
        <a href={teamWorkspaceUrl(c)} className="inline-flex items-center gap-1 text-xs font-medium text-brand-fg hover:underline">
          <Users className="size-3.5" />
          管理我的队伍
        </a>
      ) : null}
    </article>
  );
}

function ContestTable({
  docs,
  bs,
  tsdict,
  locale,
}: {
  docs: ContestDoc[];
  bs: ReturnType<typeof useBootstrap>;
  tsdict: Record<string, ContestStatusDoc>;
  locale: string;
}) {
  return (
    <Panel flush>
      <Table className="min-w-max">
        <TableHeader>
          <TableRow>
            <TableHead>比赛名称</TableHead>
            <TableHead className="w-44">时间</TableHead>
            <TableHead className="w-24 text-center">规则</TableHead>
            <TableHead className="w-20 text-center">参与</TableHead>
            <TableHead className="w-24 text-center">状态</TableHead>
            <TableHead className="w-24 text-center">我的</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {docs.map((c) => {
            const st = contestState(c);
            const status = contestStatusTone(st.phase);
            const ts: ContestStatusDoc = tsdict[String(c.docId)] || {};
            return (
              <TableRow key={String(c.docId)}>
                <TableCell>
                  <a
                    href={replaceRouteTokens(bs.urls.contestDetail, { TID: String(c.docId) })}
                    className="font-medium text-fg hover:text-brand-fg hover:underline"
                  >
                    {c.title || '未命名比赛'}
                  </a>
                  {c.rated ? (
                    <Badge size="sm" className="ml-2">
                      Rated
                    </Badge>
                  ) : null}
                  {c.hidden === true ? (
                    <Badge variant="outline" size="sm" className="ml-2">
                      已隐藏
                    </Badge>
                  ) : null}
                  {isTeamContest(c) ? (
                    <a href={teamWorkspaceUrl(c)} className="ml-2 inline-flex items-center gap-1 text-xs text-brand-fg hover:underline">
                      <Users className="size-3" />
                      队伍
                    </a>
                  ) : null}
                </TableCell>
                <TableCell className="text-sm tabular text-fg-subtle">{formatDateTime(c.beginAt, locale)}</TableCell>
                <TableCell className="text-center">
                  <RuleBadge rule={c.rule} />
                </TableCell>
                <TableCell className="text-center text-sm text-fg-subtle">
                  <span className="flex items-center justify-center gap-1 tabular">
                    <Users className="size-3" />
                    {c.attend || 0}
                  </span>
                </TableCell>
                <TableCell className="text-center">
                  <span className="inline-flex items-center justify-center gap-1.5 text-xs font-medium text-fg-muted">
                    <StatusDot tone={status.tone} pulse={status.pulse} />
                    {st.label}
                  </span>
                </TableCell>
                <TableCell className="text-center">
                  {ts.attend ? (
                    <Badge size="sm" tone="success">
                      已参加
                    </Badge>
                  ) : (
                    <span className="text-2xs text-fg-subtle">—</span>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Panel>
  );
}

/* ────────────────────────────────────────────────────────────────── */
/*  Contest detail page                                              */
/* ────────────────────────────────────────────────────────────────── */

export function ContestDetailPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ContestsPageData;
  const [, setPhaseTick] = useState(0);
  const handlePhaseReached = useCallback(() => {
    setPhaseTick((tick) => tick + 1);
  }, []);
  if (isExamRule(data.tdoc?.rule)) return <ExamContestDetailPage />;
  const tdoc: ContestDoc = data.tdoc || {};
  const pids: (string | number)[] = data.pids || tdoc.pids || [];
  const tsdoc: ContestStatusDoc = data.tsdoc || {};
  const attended = data.attended || tsdoc.attend;
  const st = contestState(tdoc);
  const locale = bs.locale;
  const isHomework = tdoc.rule === 'homework';
  const isACM = tdoc.rule === 'acm';
  const isExam = isExamRule(tdoc.rule);
  const isTeam = isTeamContest(tdoc);
  const scoreDoc: ContestStatusDoc = isTeam ? data.teamStatus || {} : tsdoc;
  const canManageContest = !!data.canManageContest;
  const schoolScopeView = data.schoolScopeView === true;
  const canViewRecord = !!data.canViewRecord;
  const isClientRequired = tdoc.entryMode === 'client_required';
  const postContestPracticeSupported = data.postContestPractice?.supported === true;
  const postContestPracticeOpen = data.postContestPractice?.open === true;
  const postContestPracticeClosed = data.postContestPractice?.closedBySetting === true;
  const postContestViewClosed = data.postContestViewClosed === true || (!canManageContest && st.phase === 'ended' && tdoc.allowPostContestView === false);
  const postContestPracticeWaiting =
    !canManageContest && postContestPracticeSupported && st.phase === 'ended' && !postContestPracticeOpen && !postContestPracticeClosed;

  const tid = examContestId(tdoc);
  const detailUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: tid });
  const beginAt = toDate(tdoc.beginAt)?.getTime() || 0;
  const endAt = toDate(tdoc.endAt)?.getTime() || 0;
  const showCountdownStrip = st.phase === 'ended' || (st.phase === 'upcoming' && beginAt > 0) || (st.phase === 'running' && endAt > 0);
  const participantEntryUrl = postContestProblemEntryUrl({
    rule: String(tdoc.rule || ''),
    clientRequired: isClientRequired,
    practiceSupported: postContestPracticeSupported,
    practiceOpen: postContestPracticeOpen,
    ended: st.phase === 'ended',
    detailUrl,
    contestId: tid,
  });
  const entryUrl = schoolScopeView ? `${detailUrl}/problems` : participantEntryUrl;
  const canOpenProblems =
    !postContestViewClosed &&
    !postContestPracticeWaiting &&
    (canManageContest || st.phase === 'ended' || (attended && st.phase !== 'upcoming') || (schoolScopeView && st.phase !== 'upcoming'));
  const showAttend = !schoolScopeView && !attended && st.phase !== 'ended';
  const rosterLocked = data.unrankRoster?.saved === true;
  const forcedStar = rosterLocked && data.unrankRoster?.viewerIncluded === true;
  const canViewDiscussion = bs.user.canViewDiscussion === true;
  const discussionUrl = replaceRouteTokens(bs.urls.discussionNode, { TYPE: 'contest', NAME: tid });
  const myRecordUrl = `${bs.urls.records}?tid=${encodeURIComponent(tid)}&uidOrName=${encodeURIComponent(String(bs.user.id))}`;
  const allRecordUrl = `${bs.urls.records}?tid=${encodeURIComponent(tid)}`;
  const detailStatus = contestStatusTone(st.phase);

  return (
    <Page width="wide">
      <PageHeader
        breadcrumb={(
          <Breadcrumb
            items={[
              { label: isHomework ? '作业' : '比赛', href: isHomework ? bs.urls.homework : bs.urls.contests },
              { label: tdoc.title || '比赛' },
            ]}
          />
        )}
        title={tdoc.title || '比赛'}
        meta={(
          <>
            <span className="inline-flex items-center gap-1.5 font-medium text-fg-muted">
              <StatusDot tone={detailStatus.tone} pulse={detailStatus.pulse} />
              {st.label}
            </span>
            <RuleBadge rule={tdoc.rule} />
            {tdoc.rated ? <Badge size="sm">Rated</Badge> : null}
            <HiddenContestBadge hidden={tdoc.hidden} />
            {isClientRequired ? (
              <Badge variant="outline" size="sm">
                <ShieldCheck className="size-3" />
                客户端进入
              </Badge>
            ) : null}
            {tdoc.allowViewCode ? (
              <Badge variant="outline" size="sm">
                代码可见
              </Badge>
            ) : null}
            <span className="inline-flex items-center gap-1.5 tabular">
              <Users className="size-3.5" />
              {isTeam ? (data.teamCount ?? 0) : tdoc.attend || 0}
              {' '}
              {isTeam ? '队参赛' : '人参加'}
            </span>
            <span className="inline-flex items-center gap-1.5 tabular">
              <List className="size-3.5" />
              {pids.length}
              {' '}
              道题
            </span>
            <span className="inline-flex items-center gap-1.5 tabular">
              <Calendar className="size-3.5" />
              {formatDuration(beginAt, endAt)}
            </span>
          </>
        )}
        actions={(
          <>
            {showAttend ? (
              <form method="post" className="flex w-full min-w-0 flex-col gap-2 sm:min-w-64">
                <input type="hidden" name="operation" value="attend" />
                {forcedStar ? (
                  <p className="rounded-lg border border-line bg-surface-sunken px-3 py-2 text-sm text-fg">
                    你将以打星身份参赛，不能改为正式。
                  </p>
                ) : null}
                <Button type="submit" variant="primary">
                  参加比赛
                  <ArrowRight className="size-4" />
                </Button>
              </form>
            ) : canOpenProblems ? (
              <Button asChild variant="primary">
                <a href={entryUrl}>
                  {schoolScopeView || st.phase === 'ended' ? '查看题目' : '进入比赛'}
                  <ArrowRight className="size-4" />
                </a>
              </Button>
            ) : (
              <Button type="button" variant="secondary" disabled>
                <Lock className="size-4" />
                {postContestViewClosed ? '赛后不开放题目' : postContestPracticeWaiting ? '补题尚未开放' : '等待开始'}
              </Button>
            )}
            <Button asChild variant="secondary">
              <a href={`${detailUrl}/scoreboard`}>
                <Trophy className="size-4" />
                排行榜
              </a>
            </Button>
            {isTeam ? (
              <Button asChild variant="secondary">
                <a href={`${detailUrl}/teams`}>
                  <Users className="size-4" />
                  我的队伍
                </a>
              </Button>
            ) : null}
            {canManageContest ? (
              <Button asChild variant="secondary">
                <a href={`${detailUrl}/management`}>
                  <Settings className="size-4" />
                  管理
                </a>
              </Button>
            ) : null}
            {data.virtualContest?.eligibility?.allowed || data.virtualContest?.attempt ? (
              <Button asChild variant="secondary">
                <a href={`${detailUrl}/virtual`}>
                  {data.virtualContest.attempt?.status === 'active'
                    ? '继续虚拟参赛'
                    : data.virtualContest.attempt?.status === 'ended'
                      ? '查看虚拟参赛'
                      : '开始虚拟参赛'}
                </a>
              </Button>
            ) : null}
          </>
        )}
      />

      {showCountdownStrip ? (
        <CountdownStrip phase={st.phase} beginAt={beginAt} endAt={endAt} onTargetReached={handlePhaseReached} />
      ) : null}

      {/* ds-allow DS004: 详情侧栏用 rem 网格，没有 17.5rem 的组件宽度档 */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_17.5rem]">
        <div className="flex min-w-0 flex-col gap-4">
          {tdoc.content ? (
            <Panel
              title={(
                <span className="inline-flex min-w-0 items-center gap-2">
                  <BookOpen className="size-4 shrink-0" />
                  比赛说明
                </span>
              )}
            >
              <MarkdownView
                content={tdoc.content}
                className="max-w-prose"
                preferredLang={locale?.startsWith('zh') ? 'zh' : 'en'}
              />
            </Panel>
          ) : null}

          <Panel title="比赛入口">
            <div className="grid gap-3 sm:grid-cols-2">
              <DetailAction
                href={entryUrl}
                icon={<List className="size-4" />}
                title={!canOpenProblems ? (postContestViewClosed ? '赛后不开放题目' : '题目未开放') : schoolScopeView ? '查看题目' : '进入题目'}
                muted={!canOpenProblems}
              >
                {postContestViewClosed
                  ? '本场结束后不再显示题目'
                  : schoolScopeView
                    ? '查看比赛题目'
                    : postContestPracticeWaiting
                      ? '客户端锁定期结束后开放'
                      : isClientRequired && !postContestPracticeOpen
                        ? '客户端工作台'
                        : st.phase === 'ended'
                          ? postContestPracticeClosed || !postContestPracticeSupported
                            ? '查看题目'
                            : '赛后补题入口'
                          : '比赛题目入口'}
              </DetailAction>
              <DetailAction href={`${detailUrl}/scoreboard`} icon={<Trophy className="size-4" />} title="排行榜">
                查看排名与榜单视图
              </DetailAction>
              {data.virtualContest?.eligibility?.allowed || data.virtualContest?.attempt ? (
                <DetailAction href={`${detailUrl}/virtual`} icon={<Clock className="size-4" />} title="虚拟参赛">
                  计时训练入口，与赛后补题分开
                </DetailAction>
              ) : null}
              {isTeam ? (
                <DetailAction href={`${detailUrl}/teams`} icon={<Users className="size-4" />} title="队伍工作台">
                  组建队伍、处理邀请与查看成员
                </DetailAction>
              ) : null}
              {!isExam || canManageContest ? (
                <DetailAction href={`${detailUrl}/clarification`} icon={<MessageSquare className="size-4" />} title="澄清答疑">
                  查看公告与提交提问
                </DetailAction>
              ) : null}
              {canViewDiscussion ? (
                <DetailAction href={discussionUrl} icon={<MessageSquare className="size-4" />} title="讨论区">
                  比赛相关公开讨论
                </DetailAction>
              ) : null}
              {tdoc.allowPrint ? (
                <DetailAction href={`${detailUrl}/print`} icon={<FileText className="size-4" />} title="打印服务">
                  提交或查看打印请求
                </DetailAction>
              ) : null}
              {attended && canViewRecord ? (
                <DetailAction href={myRecordUrl} icon={<Code className="size-4" />} title={isTeam ? '本队提交' : '我的提交'}>
                  {isTeam ? '查看本队全部提交与真实提交者' : '查看本场个人提交'}
                </DetailAction>
              ) : null}
            </div>
          </Panel>
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <Panel title={isTeam ? '本队成绩' : '我的成绩'}>
            <div className="flex flex-col gap-2 text-sm">
              {attended ? (
                <>
                  {typeof scoreDoc.rank === 'number' && scoreDoc.rank > 0 ? <Row label="当前排名" value={`# ${scoreDoc.rank}`} /> : null}
                  {typeof scoreDoc.score === 'number' ? <Row label={isACM ? '通过题数' : '总得分'} value={<a href={myRecordUrl} className="text-brand-fg hover:underline" aria-label="查看我的提交">{scoreDoc.score}</a>} /> : null}
                  {tsdoc.endAt ? <Row label="结束时间" value={formatDateTime(tsdoc.endAt, locale)} /> : null}
                  <a href={`${detailUrl}/scoreboard`} className="block pt-2 text-xs text-brand-fg hover:underline">
                    查看完整排行 →
                  </a>
                </>
              ) : (
                <p className="text-xs text-fg-muted">
                  {postContestViewClosed
                    ? '本场结束后不再显示题目。排行榜仍可查看。'
                    : schoolScopeView
                      ? '你可以查看题目和排行榜。'
                      : isTeam
                        ? '加入队伍并参加比赛后显示本队成绩'
                        : '参加比赛后显示个人成绩'}
                </p>
              )}
            </div>
          </Panel>

          <Panel title="比赛时间">
            <div className="flex flex-col gap-2 text-sm">
              <Row label="开始" value={formatDateTime(tdoc.beginAt, locale)} />
              <Row label="结束" value={formatDateTime(tdoc.endAt, locale)} />
              <Row label="时长" value={formatDuration(beginAt, endAt)} />
              {tdoc.lockAt ? <Row label="封榜" value={formatDateTime(tdoc.lockAt, locale)} /> : null}
            </div>
          </Panel>

          <Panel title="操作">
            <div className="flex flex-col gap-1">
              {canManageContest ? (
                <>
                  <SidebarLink href={`${detailUrl}/edit`} icon={<Pencil className="size-3.5" />}>
                    编辑比赛
                  </SidebarLink>
                  <SidebarLink href={`${detailUrl}/management`} icon={<Settings className="size-3.5" />}>
                    管理比赛
                  </SidebarLink>
                  <div className="my-1 h-px bg-line" />
                </>
              ) : null}
              <SidebarLink href={`${detailUrl}/scoreboard`} icon={<Trophy className="size-3.5" />}>
                排行榜
              </SidebarLink>
              {isTeam ? (
                <SidebarLink href={`${detailUrl}/teams`} icon={<Users className="size-3.5" />}>
                  比赛队伍
                </SidebarLink>
              ) : null}
              {!isExam || canManageContest ? (
                <SidebarLink href={`${detailUrl}/clarification`} icon={<MessageSquare className="size-3.5" />}>
                  澄清答疑
                </SidebarLink>
              ) : null}
              {canViewDiscussion ? (
                <SidebarLink href={discussionUrl} icon={<MessageSquare className="size-3.5" />}>
                  讨论
                </SidebarLink>
              ) : null}
              {canManageContest ? (
                <SidebarLink href={`${detailUrl}/code`} icon={<Code className="size-3.5" />}>
                  代码浏览
                </SidebarLink>
              ) : null}
              {attended && canViewRecord ? (
                <SidebarLink href={myRecordUrl} icon={<Code className="size-3.5" />}>
                  {isTeam ? '本队提交' : '我的提交'}
                </SidebarLink>
              ) : null}
              {canManageContest ? (
                <SidebarLink href={allRecordUrl} icon={<Flag className="size-3.5" />}>
                  全部提交
                </SidebarLink>
              ) : null}
              {canManageContest && !isExam ? (
                <SidebarLink href={`${detailUrl}/balloon`} icon={<Flag className="size-3.5" />}>
                  气球
                </SidebarLink>
              ) : null}
              {tdoc.allowPrint ? (
                <SidebarLink href={`${detailUrl}/print`} icon={<FileText className="size-3.5" />}>
                  打印题面
                </SidebarLink>
              ) : null}
              {canManageContest ? (
                <SidebarLink href={`${detailUrl}/user`} icon={<Users className="size-3.5" />}>
                  参赛选手
                </SidebarLink>
              ) : null}
            </div>
          </Panel>

          {Array.isArray(data.files) && data.files.length > 0 ? (
            <Panel title="附件">
              <div className="flex flex-col gap-1.5">
                {data.files.map((f: { name?: string }) => (
                  <a
                    key={f.name}
                    href={`${detailUrl}/file/private/${encodeURIComponent(f.name || '')}`}
                    className="flex items-center gap-1.5 text-xs text-brand-fg hover:underline"
                  >
                    <Download className="size-3" />
                    <span className="truncate">{f.name}</span>
                  </a>
                ))}
              </div>
            </Panel>
          ) : null}
        </div>
      </div>
    </Page>
  );
}

function DetailAction({
  href,
  icon,
  title,
  muted,
  children,
}: {
  href: string;
  icon: ReactNode;
  title: string;
  muted?: boolean;
  children: ReactNode;
}) {
  const content = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-fg-subtle">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-fg">{title}</span>
        <span className="block truncate text-xs text-fg-subtle">{children}</span>
      </span>
      {!muted ? <ChevronRight className="size-4 shrink-0 text-fg-subtle" /> : <Lock className="size-4 shrink-0 text-fg-subtle" />}
    </>
  );
  const className = cn(
    'flex items-center gap-3 rounded-md border border-line p-3 text-left',
    muted ? 'bg-surface-sunken text-fg-muted' : 'bg-surface transition-colors duration-(--dur-1) hover:border-line-strong hover:bg-surface-hover',
  );
  if (muted) return <div className={className}>{content}</div>;
  return (
    <a href={href} className={className}>
      {content}
    </a>
  );
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-fg-subtle">{label}</span>
      <span className="text-xs font-medium tabular text-fg">{value}</span>
    </div>
  );
}

function SidebarLink({ href, icon, children }: { href: string; icon: ReactNode; children: ReactNode }) {
  return (
    <a href={href} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-fg-muted transition-colors duration-(--dur-1) hover:bg-surface-hover hover:text-fg">
      {icon}
      <span>{children}</span>
    </a>
  );
}

function formatDuration(begin: number, end: number): string {
  if (!begin || !end || end <= begin) return '—';
  const ms = end - begin;
  const days = Math.floor(ms / (1000 * 60 * 60 * 24));
  const hours = Math.floor((ms / (1000 * 60 * 60)) % 24);
  const minutes = Math.floor((ms / (1000 * 60)) % 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分`;
}

/* ────────────────────────────────────────────────────────────────── */
/*  Contest scoreboard (kept; only URL bug fixed)                   */
/* ────────────────────────────────────────────────────────────────── */

/** 橙色待定标记前的非负数字才是封榜前分数；`-` 或单独的 `+n` 不是。 */
function scoreBeforeFreeze(raw: string): number | null {
  const markerAt = raw.search(/<span style="color:\s*orange"/i);
  const head = (markerAt >= 0 ? raw.slice(0, markerAt) : raw).replace(/<[^>]*>/g, '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(head)) return null;
  const numeric = Number(head);
  return Number.isFinite(numeric) ? numeric : null;
}

export function ContestScoreboardPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ContestsPageData;
  const tdoc: ContestDoc = data.tdoc || {};
  const rows: ScoreboardCell[][] = Array.isArray(data.rows) ? data.rows : [];
  const header = rows[0] || [];
  const body = rows.slice(1);
  const pdict: Record<string, ScoreboardProblemBrief> = data.pdict || {};
  const udict: Record<string, GenericUserDoc> = { ...(bs.udict || {}), ...(data.udict || {}) };
  const isHomework = tdoc.rule === 'homework';
  const examUrls: ContestExamUrls = data.examMode?.urls || {};
  const inExamMode = !!data.examMode?.enabled;
  const detailUrl =
    examUrls.overview ||
    replaceRouteTokens(isHomework ? bs.urls.homeworkDetail : bs.urls.contestDetail, {
      TID: String(tdoc.docId),
    });
  const scoreboardUrl = examUrls.ranking || `${detailUrl}/scoreboard`;
  const recordsHref = (uid: string | number) => participantRecordsUrl(
    bs.urls.records, String(tdoc.docId), uid,
    data.canManageContest ? (isHomework ? 'homework' : tdoc.rule === 'exam' ? 'exam' : tdoc.rule === 'acm' ? 'acm' : 'oi') : undefined,
  );
  const viewingLockedRealtime = !!data.canViewLockedRealtime && data.scoreboardSnapshotMode === 'realtime';
  const lockFreezesBoard = ['acm', 'oi', 'ioi', 'contest'].includes(String(tdoc.rule || '').toLowerCase()) && tdoc.participationMode !== 'team';
  function snapshotHref(realtime: boolean) {
    if (typeof window === 'undefined') return realtime ? `${scoreboardUrl}?realtime=true` : scoreboardUrl;
    const url = new URL(window.location.href);
    if (realtime) url.searchParams.set('realtime', 'true');
    else url.searchParams.delete('realtime');
    return `${url.pathname}${url.search}${url.hash}`;
  }
  const availableViews: Array<[string, string]> = Array.isArray(data.availableViews)
    ? data.availableViews.filter((entry): entry is [string, string] => Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string')
    : data.availableViews && typeof data.availableViews === 'object'
      ? Object.entries(data.availableViews).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      : [];
  const availableViewIds = new Set(availableViews.map(([id]) => id));
  const exportViews = (['html', 'csv', 'ghost'] as const).filter((view) => availableViewIds.has(view));
  const extraViews = availableViews.filter(([id]) => !['html', 'csv', 'default', 'ghost'].includes(id));

  // 学号 / 姓名 / userbind 用户组只在服务端把 studentDict 与 scoreboardGroups 发给这场管理者时出现。
  const studentDict: Record<string, { studentId: string; realName: string; groupIds?: string[] }> = data.studentDict || {};
  const scoreboardGroups = useMemo(() => {
    const raw = data.scoreboardGroups !== undefined
      ? data.scoreboardGroups
      : Array.isArray(data.groups) && data.groups.every((item) => typeof item === 'object' && item !== null)
        ? data.groups
        : [];
    if (!Array.isArray(raw) || raw.length === 0) return [];
    try {
      return parseGroupRefOptions(raw, 'scoreboardGroups');
    } catch {
      return [];
    }
  }, [data.scoreboardGroups, data.groups]);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    return new URLSearchParams(window.location.search).get('groupId') ?? '';
  });
  const activeGroupId = scoreboardGroups.some((group) => group.id === selectedGroupId) ? selectedGroupId : '';
  const userColIndex = header.findIndex((cell) => cell.type === 'user');
  const showStudentCols = Object.keys(studentDict).length > 0 && userColIndex >= 0;
  const displayHeader: ScoreboardCell[] = showStudentCols
    ? [
        ...header.slice(0, userColIndex + 1),
        { type: 'studentId', value: '学号' },
        { type: 'realName', value: '姓名' },
        ...header.slice(userColIndex + 1),
      ]
    : header;
  const displayBody: ScoreboardCell[][] = showStudentCols
    ? body.map((row) => {
        const uid = row[userColIndex]?.raw;
        const info = studentDict[String(uid)] || null;
        return [
          ...row.slice(0, userColIndex + 1),
          { type: 'studentId', value: info?.studentId, raw: uid },
          { type: 'realName', value: info?.realName, raw: uid },
          ...row.slice(userColIndex + 1),
        ];
      })
    : body;
  const teamMode = tdoc.participationMode === 'team';
  const participantColumn = scoreboardParticipantColumn(displayHeader, teamMode);
  const currentParticipantId = teamMode ? data.examMode?.teamId : (data.currentUserId ?? bs.user?.id);
  const hasSelfResults = body.some((row) => scoreboardRowMatches(row, userColIndex, currentParticipantId) && row.some((cell) => cell.selfVisible));
  const orderedDisplayBody = inExamMode ? prioritizeCurrentScoreboardRows(displayBody, participantColumn, currentParticipantId) : displayBody;
  const scoreboardFilterKey = `krypton-scoreboard-official-only:${String(tdoc.docId || '')}`;
  const [officialOnly, setOfficialOnly] = useState(() =>
    typeof window === 'undefined' ? false : officialOnlyFromLocation(window.location.hash, window.localStorage.getItem(scoreboardFilterKey)),
  );
  const officialFilteredBody = officialOnly ? filterOfficialScoreboardRows(orderedDisplayBody) : orderedDisplayBody;
  const visibleDisplayBody = useMemo(() => {
    if (!activeGroupId) return officialFilteredBody;
    return officialFilteredBody.filter((row) => {
      if (teamMode) {
        const memberUids = row[participantColumn]?.team?.memberUids;
        return Array.isArray(memberUids)
          && memberUids.some((uid) => studentDict[String(uid)]?.groupIds?.includes(activeGroupId));
      }
      const uid = userColIndex >= 0 ? row[userColIndex]?.raw : row[participantColumn]?.raw;
      return uid != null && (studentDict[String(uid)]?.groupIds?.includes(activeGroupId) ?? false);
    });
  }, [activeGroupId, officialFilteredBody, participantColumn, studentDict, teamMode, userColIndex]);
  useEffect(() => {
    const applyHash = () => {
      setOfficialOnly(officialOnlyFromLocation(window.location.hash, window.localStorage.getItem(scoreboardFilterKey)));
    };
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, [scoreboardFilterKey]);
  const canExportImage = canShowScoreboardImageExport(!!data.canExportScoreboardImage, inExamMode);

  function setGroupFilter(nextGroupId: string) {
    setSelectedGroupId(nextGroupId);
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (nextGroupId) url.searchParams.set('groupId', nextGroupId);
    else url.searchParams.delete('groupId');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }

  function setOfficialOnlyFilter(next: boolean) {
    setOfficialOnly(next);
    window.localStorage.setItem(scoreboardFilterKey, next ? '1' : '0');
    const url = new URL(window.location.href);
    url.hash = next ? 'filter=rank' : 'filter=all';
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }
  const canExportPrivateIdentity = !!data.canExportScoreboardPrivateIdentity && showStudentCols;
  const [imageExportOpen, setImageExportOpen] = useState(false);
  const [includePrivateIdentity, setIncludePrivateIdentity] = useState(false);
  const [imageExportBusy, setImageExportBusy] = useState(false);
  const [imageExportError, setImageExportError] = useState('');

  function cellText(cell: ScoreboardCell) {
    return cell.value == null ? '—' : String(cell.value);
  }

  function exportUserIdentity(uid: number): string {
    const user = udict[String(uid)] || null;
    const uname = typeof user?.uname === 'string' && user.uname.trim() ? user.uname.trim() : `UID ${uid}`;
    const displayName =
      typeof user?.displayName === 'string' && user.displayName.trim() && user.displayName.trim() !== uname ? user.displayName.trim() : '';
    return displayName ? `${displayName} (${uname})` : uname;
  }

  function exportTeamIdentity(cell: ScoreboardCell): string {
    const meta = cell.team;
    const fallback = scoreboardExportPlainText(cell.value).split('\n')[0] || '未命名队伍';
    const teamName = typeof meta?.name === 'string' && meta.name.trim() ? meta.name.trim() : fallback;
    const memberUids = Array.isArray(meta?.memberUids) ? meta.memberUids.filter(Number.isInteger) : [];
    if (!meta || memberUids.length === 0) return teamName;
    const captain = memberUids.includes(meta.captainUid || -1) ? exportUserIdentity(meta.captainUid as number) : '未指定';
    return `${teamName}\n队长：${captain}\n成员：${memberUids.map(exportUserIdentity).join(' / ')}`;
  }

  function exportCellText(cell: ScoreboardCell, columnIndex: number): string {
    if (teamMode && columnIndex === participantColumn) return exportTeamIdentity(cell);
    if (cell.type === 'rank' && (cell.value === 0 || cell.value === '0')) return '*';
    if (cell.practice) return practiceScoreText(cell.practice);
    if (cell.type === 'user') return `${scoreboardExportPlainText(cell.value)}${cell.practiceOnly ? '（仅补题）' : ''}`;
    if (cell.type === 'records' && Array.isArray(cell.raw)) {
      return cell.raw.map((record: ScoreboardCell) => scoreboardExportPlainText(record.value)).join(' / ') || '—';
    }
    return scoreboardExportPlainText(cell.value);
  }

  function isFirstBlood(cell: ScoreboardCell): boolean {
    if (typeof cell.style === 'string' && /background-color/i.test(cell.style)) return true;
    return (
      cell.type === 'records' &&
      Array.isArray(cell.raw) &&
      cell.raw.some((record: ScoreboardCell) => /background-color/i.test(String(record.style || '')))
    );
  }

  function imageExportColumns(): ScoreboardImageColumn[] {
    return displayHeader.map((cell, index) => {
      const counts = cell.type === 'problem' && cell.raw ? readProblemCounts(pdict[String(cell.raw)]) : undefined;
      const label =
        counts
          ? `${scoreboardExportPlainText(cell.value)}  ${counts.nAccept}/${counts.nSubmit}`
          : scoreboardExportPlainText(cell.value);
      return {
        type: teamMode && index === participantColumn ? 'team' : cell.type || 'text',
        label: teamMode && index === participantColumn ? '队伍' : label,
      };
    });
  }

  function imageExportRows(): ScoreboardImageRow[] {
    return orderedDisplayBody.map((row) => ({
      cells: displayHeader.map((_, columnIndex): ScoreboardImageCell => {
        const cell = row[columnIndex] || {};
        const isScoredCell = cell.type === 'record' || cell.type === 'records' || cell.type === 'total_score';
        return {
          text: exportCellText(cell, columnIndex),
          color: isScoredCell ? scoreboardScoreColor(cell.scorePercentage ?? cell.score ?? cell.value) : undefined,
          firstBlood: isFirstBlood(cell),
        };
      }),
    }));
  }

  async function downloadScoreboardImage() {
    setImageExportBusy(true);
    setImageExportError('');
    const generatedAt = new Date();
    try {
      const model = buildScoreboardImageModel({
        title: tdoc.title || (isHomework ? '作业排行榜' : '比赛排行榜'),
        generatedAt: formatDateTime(generatedAt, bs.locale),
        snapshotMode: data.scoreboardSnapshotMode === 'frozen' ? 'frozen' : 'realtime',
        columns: imageExportColumns(),
        rows: imageExportRows(),
        canIncludePrivateIdentity: canExportPrivateIdentity,
        includePrivateIdentity,
      });
      const blob = await renderScoreboardImage(model);
      const objectUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = scoreboardImageFilename(model.title, generatedAt);
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
      }
      setImageExportOpen(false);
    } catch (error) {
      setImageExportError(error instanceof Error ? error.message : '排行榜图片导出失败');
    } finally {
      setImageExportBusy(false);
    }
  }

  function renderScoreboardText(cell: ScoreboardCell): ReactNode {
    const source = cellText(cell);
    const marker = /<span class="icon icon-check"><\/span>|<span style="color:orange">([^<]+)<\/span>/g;
    const nodes: ReactNode[] = [];
    let last = 0;
    let key = 0;
    let pastFirstLine = false;
    const pushText = (text: string) => {
      text.split('\n').forEach((line, index) => {
        if (index > 0) {
          nodes.push(<br key={`br-${key++}`} />);
          pastFirstLine = true;
        }
        if (line) {
          nodes.push(
            <span key={`t-${key++}`} className={pastFirstLine ? 'text-2xs' : undefined}>
              {line}
            </span>,
          );
        }
      });
    };
    for (const match of source.matchAll(marker)) {
      const index = match.index ?? 0;
      pushText(source.slice(last, index));
      if (match[0].includes('icon-check')) {
        nodes.push(
          <span key={`ok-${key++}`} className="font-semibold">
            ✓
          </span>,
        );
      } else {
        nodes.push(
          <span key={`pending-${key++}`} className="bg-info-soft font-semibold text-info-fg" title={match[1]}>
            ?
          </span>,
        );
      }
      last = index + match[0].length;
    }
    pushText(source.slice(last));
    return nodes.length ? nodes : source;
  }

  function plainCellText(cell: ScoreboardCell) {
    return cellText(cell).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  }

  function scoreTextClass(value: unknown): string {
    const numeric = typeof value === 'number' ? value : Number(String(value ?? '').replace(/<[^>]*>/g, '').trim());
    if (!Number.isFinite(numeric)) return '';
    const tone = scoreTone(Math.min(100, Math.max(0, numeric)));
    if (tone === 'danger') return 'text-danger-fg';
    if (tone === 'warning') return 'text-warning-fg';
    return 'text-success-fg';
  }

  // 封榜前已有分数保持 scoreTone；没有封榜前分数的新提交才整格 info。
  function recordTone(cell: ScoreboardCell): string {
    const raw = cellText(cell);
    const plain = plainCellText(cell);
    if (!plain || plain === '—' || plain === '-') return '';
    const accepted = raw.includes('icon-check') || (plain.startsWith('+') && raw.includes('\n'));
    const keptScore = scoreBeforeFreeze(raw);
    if (/color:\s*orange/i.test(raw) && !accepted && keptScore === null) return 'bg-info-soft text-info-fg';
    if (accepted) return 'bg-success-soft text-success-fg';
    if (plain.startsWith('-') && keptScore === null) return 'bg-danger-soft text-danger-fg';
    const ratio = cell.scorePercentage ?? cell.score ?? keptScore;
    const numeric = typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : Number(plain);
    if (!Number.isFinite(numeric)) return '';
    const tone = scoreTone(numeric);
    if (tone === 'danger') return 'bg-danger-soft text-danger-fg';
    if (tone === 'warning') return 'bg-warning-soft text-warning-fg';
    return 'bg-success-soft text-success-fg';
  }

  function cellChrome(cell: ScoreboardCell, scored: boolean) {
    if (cell.studentDivergence) return 'bg-violet-soft text-violet-fg';
    if (isFirstBlood(cell)) return 'bg-success text-on-success';
    if (!scored || cell.type === 'records') return '';
    return recordTone(cell);
  }

  function renderMarkedCell(cell: ScoreboardCell, content: ReactNode) {
    if (!cell.studentDivergence) return content;
    return (
      <span className="inline-flex items-center justify-center gap-1">
        <Eye className="size-3.5 shrink-0 text-violet-fg" aria-label="和学生榜不同" />
        {isFirstBlood(cell) ? <span className="size-2 shrink-0 rounded-full bg-success" aria-label="一血" /> : null}
        {content}
      </span>
    );
  }

  function renderRecordCell(cell: ScoreboardCell, colored: boolean) {
    const content = (
      <span
        className={cn('whitespace-pre-line font-semibold tabular', colored && scoreTextClass(cell.scorePercentage ?? cell.score ?? cell.value))}
        title={cell.hover || undefined}
      >
        {renderScoreboardText(cell)}
      </span>
    );
    if (!cell.raw) return content;
    // In the Qt client workspace, submissions should only be browsed from the
    // user's own IDE history. Scoreboard cells can point at other users' records.
    if (inExamMode) return content;
    return (
      <a
        href={
          examUrls.record
            ? String(examUrls.record).replace('__RID__', String(cell.raw))
            : replaceRouteTokens(bs.urls.recordDetail, { RID: String(cell.raw) })
        }
        className="hover:underline"
      >
        {content}
      </a>
    );
  }

  function renderHeaderCell(cell: ScoreboardCell, index: number) {
    if (cell.type === 'problem' && cell.raw) {
      const problem: ScoreboardProblemBrief = pdict[String(cell.raw)] || {};
      const counts = readProblemCounts(problem);
      return (
        <a
          href={
            examUrls.problem
              ? String(examUrls.problem).replace('__PID__', String(cell.raw))
              : `${replaceRouteTokens(bs.urls.problemDetail, { PID: String(cell.raw) })}?tid=${tdoc.docId}`
          }
          className="block text-center hover:text-brand-fg hover:underline"
          title={problem.title || cell.hover || undefined}
        >
          <span>{cellText(cell)}</span>
          {counts && <span className="block text-2xs tabular text-fg-subtle" title={teamMode ? '通过队数 / 提交次数' : '通过人数 / 提交次数'}>
            {counts.nAccept}/{counts.nSubmit}
          </span>}
        </a>
      );
    }
    return <span className={index === 0 ? 'font-mono' : 'whitespace-pre-line'}>{cellText(cell)}</span>;
  }

  function renderTeamParticipant(cell: ScoreboardCell, isCurrent: boolean) {
    const meta = cell.team;
    const fallback = cellText(cell).split('\n')[0];
    const teamName = typeof meta?.name === 'string' && meta.name.trim() ? meta.name.trim() : fallback;
    const memberUids = Array.isArray(meta?.memberUids) ? meta.memberUids.filter(Number.isInteger) : [];
    if (!meta || memberUids.length === 0) {
      return (
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold" title={teamName}>
            {teamName}
          </span>
          {isCurrent ? (
            <Badge variant="outline" size="sm" tone="brand">
              本队
            </Badge>
          ) : null}
        </div>
      );
    }

    return (
      <div className="w-72 min-w-0 py-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold leading-tight" title={teamName}>
            {teamName}
          </span>
          {isCurrent ? (
            <Badge variant="outline" size="sm" tone="brand">
              本队
            </Badge>
          ) : null}
        </div>
        <div className="mt-1.5 flex flex-wrap gap-1">
          {memberUids.map((uid) => {
            const user = udict[String(uid)] || null;
            const uname = typeof user?.uname === 'string' && user.uname.trim() ? user.uname.trim() : `UID ${uid}`;
            const displayName =
              typeof user?.displayName === 'string' && user.displayName.trim() && user.displayName.trim() !== uname ? user.displayName.trim() : '';
            const label = displayName || uname;
            const fullIdentity = displayName ? `${displayName} · ${uname} · UID ${uid}` : `${uname} · UID ${uid}`;
            const isCaptain = uid === meta.captainUid;
            return (
              <span
                key={uid}
                className={cn(
                  'inline-flex max-w-36 items-center gap-1 rounded-sm bg-surface-active px-2 py-1 text-xs leading-none text-fg-subtle',
                  isCaptain && 'bg-warning-soft text-fg ring-1 ring-inset ring-ring',
                )}
                title={fullIdentity}
              >
                {isCaptain ? <Crown className="size-3 shrink-0 text-warning-fg" aria-label="队长" /> : null}
                <span className="truncate">{label}</span>
              </span>
            );
          })}
        </div>
      </div>
    );
  }

  function renderBodyCell(cell: ScoreboardCell) {
    if (cell.practice) {
      if (cell.practice.onPaper === false) return '—';
      const x = String(cell.practice.formal ?? '—');
      return renderMarkedCell(cell, <span className="tabular" title="正式得分 / 本卷补题最高分">
        {cell.type === 'record' && cell.raw ? renderRecordCell({ ...cell, value: x }, false) : x}{practiceScoreText(cell.practice).slice(x.length)}
      </span>);
    }
    if (cell.type === 'rank') {
      const numeric = typeof cell.value === 'number' ? cell.value : Number(cell.value);
      const medal = Number.isInteger(numeric) && numeric > 0 ? rankMedal(numeric) : null;
      const starred = cell.value === '0' || cell.value === 0;
      return renderMarkedCell(
        cell,
        <span className={cn('font-mono text-sm tabular', medal ? cn('font-bold', MEDAL_TEXT_CLASS[medal]) : 'text-fg-subtle')}>
          {starred ? '*' : cellText(cell)}
        </span>,
      );
    }
    if (cell.type === 'user') {
      const user = udict[String(cell.raw)] || null;
      const name = user?.uname || cellText(cell);
      if (cell.practiceOnly) return <span>{name} <small className="text-fg-muted">仅补题</small></span>;
      if (inExamMode) return <span className="font-medium">{name}</span>;
      return cell.raw ? (
        <a href={recordsHref(String(cell.raw))} className="font-medium text-fg hover:text-brand-fg hover:underline">
          {name}
        </a>
      ) : (
        <span className="font-medium">{name}</span>
      );
    }
    if (cell.type === 'studentId') {
      return inExamMode ? <span>{cellText(cell)}</span> : <a href={recordsHref(String(cell.raw))} className="font-mono text-sm tabular text-fg hover:text-brand-fg hover:underline">{cellText(cell)}</a>;
    }
    if (cell.type === 'realName') {
      return inExamMode ? <span>{cellText(cell)}</span> : <a href={recordsHref(String(cell.raw))} className="text-sm font-medium text-fg hover:text-brand-fg hover:underline">{cellText(cell)}</a>;
    }
    if (cell.type === 'record') return renderMarkedCell(cell, renderRecordCell(cell, false));
    if (cell.type === 'records' && Array.isArray(cell.raw)) {
      return renderMarkedCell(
        cell,
        <span className="space-x-1">
          {cell.raw.map((record: ScoreboardCell, index: number) => (
            <span key={`${record.raw || record.value || index}`}>
              {index > 0 ? <span className="text-fg-subtle">/</span> : null}
              {record.raw ? renderRecordCell(record, true) : <span className="whitespace-pre-line">{renderScoreboardText(record)}</span>}
            </span>
          ))}
        </span>,
      );
    }
    if (teamMode && cell.type === 'time') {
      const [solved = '0', totalTime = '0:00'] = cellText(cell).split('\n');
      return renderMarkedCell(
        cell,
        <span className="inline-grid justify-items-end gap-0.5 tabular-nums" title={cell.hover || undefined}>
          <span className="text-md font-semibold leading-none tabular text-fg">{solved}</span>
          <span className="text-xs leading-none tabular text-fg-subtle">{totalTime}</span>
        </span>,
      );
    }
    if (cell.type === 'total_score' || cell.type === 'solved' || cell.type === 'time') {
      return renderMarkedCell(
        cell,
        <span
          className={cn('whitespace-pre-line font-medium tabular', cell.type === 'total_score' && scoreTextClass(cell.scorePercentage ?? cell.score ?? cell.value))}
          title={cell.hover || undefined}
        >
          {renderScoreboardText(cell)}
        </span>,
      );
    }
    return (
      <span className="whitespace-pre-line" title={cell.hover || undefined}>
        {renderScoreboardText(cell)}
      </span>
    );
  }

  return (
    <Page width="full">
      <PageHeader
        breadcrumb={(
          <Breadcrumb
            items={[
              {
                label: isHomework ? '作业' : '比赛',
                href: examUrls.overview || (isHomework ? bs.urls.homework : bs.urls.contests),
              },
              { label: tdoc.title || (isHomework ? '作业' : '比赛'), href: detailUrl },
              { label: '排行榜' },
            ]}
          />
        )}
        title="排行榜"
        actions={(
          <>
            {!inExamMode && scoreboardGroups.length > 0 ? (
              <SimpleSelect
                ariaLabel="按用户组筛选"
                value={activeGroupId}
                onValueChange={setGroupFilter}
                className="w-56"
                options={[
                  { value: '', label: '全部用户组' },
                  ...scoreboardGroups.map((group) => ({
                    value: group.id,
                    label: groupRefPlainLabel(group),
                  })),
                ]}
              />
            ) : null}
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-fg">
              <Checkbox checked={officialOnly} onCheckedChange={(checked) => setOfficialOnlyFilter(checked === true)} />
              只看正式排名
            </label>
          {!inExamMode ? (
            <div className="flex flex-wrap gap-2">
              {canExportImage ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setIncludePrivateIdentity(false);
                    setImageExportError('');
                    setImageExportOpen(true);
                  }}
                >
                  <ImageDown className="size-4" />
                  导出 PNG
                </Button>
              ) : null}
              {exportViews.map((view) => (
                <Button key={view} asChild variant="secondary" size="sm">
                  <a href={`${scoreboardUrl}/${view}`} target="_blank" rel="noreferrer">
                    <Download className="size-4" />
                    {view.toUpperCase()}
                  </a>
                </Button>
              ))}
              {extraViews.map(([id, name]) => (
                <Button key={id} asChild variant="secondary" size="sm">
                  <a href={`${scoreboardUrl}/${id}`} target="_blank" rel="noreferrer">
                    {name || id}
                  </a>
                </Button>
              ))}
            </div>
          ) : null}
          </>
        )}
      />

      {data.scoreboardLocked ? (
        <Alert
          tone="warning"
          action={data.canViewLockedRealtime || data.canUnlockScoreboard ? (
            <>
              {data.canViewLockedRealtime ? (
                <div className="flex gap-2" role="group" aria-label="榜单视图">
                  <Button asChild size="sm" variant={viewingLockedRealtime ? 'secondary' : 'primary'}>
                    <a href={snapshotHref(false)} aria-current={viewingLockedRealtime ? undefined : 'page'}>
                      学生榜
                    </a>
                  </Button>
                  <Button asChild size="sm" variant={viewingLockedRealtime ? 'primary' : 'secondary'}>
                    <a href={snapshotHref(true)} aria-current={viewingLockedRealtime ? 'page' : undefined}>
                      实时榜
                    </a>
                  </Button>
                </div>
              ) : null}
              {data.canUnlockScoreboard ? (
                <form method="post">
                  <input type="hidden" name="operation" value="unlock" />
                  <Button type="submit" size="sm" variant="secondary">
                    解除封榜
                  </Button>
                </form>
              ) : null}
            </>
          ) : undefined}
        >
          <p>
            {viewingLockedRealtime
              ? '这是实时榜，名次和分数包含封榜后的提交。'
              : hasSelfResults
                ? '你可查看自己的真实成绩；其他人的结果与公开排名保持封榜。'
                : lockFreezesBoard
                  ? '排行榜已封榜，封榜后的提交可能会暂时显示为待定。'
                  : '封榜时间已到。'}
          </p>
          {viewingLockedRealtime ? (
            <p className="mt-2 flex items-center gap-2 text-violet-fg">
              <span className="inline-flex size-5 items-center justify-center rounded-sm bg-violet-soft">
                <Eye className="size-3.5" aria-hidden="true" />
              </span>
              紫色格子和学生榜不同。
            </p>
          ) : null}
        </Alert>
      ) : null}

      <Panel flush>
        {header.length > 0 ? (
          <Table orientation="both" className="min-w-max">
            <TableHeader className="sticky top-0 z-20">
              <TableRow>
                {displayHeader.map((cell, index) => (
                  <TableHead
                    key={`${cell.type || 'col'}-${index}`}
                    className={cn(
                      '3xl:text-md',
                      cell.type === 'problem' || cell.type === 'record' || cell.type === 'records' ? 'min-w-20 text-center' : 'min-w-24',
                      teamMode && index === participantColumn && 'w-80 min-w-80 normal-case tracking-normal',
                      teamMode && cell.type === 'time' && 'text-right',
                      index === 0 && 'sticky left-0 z-20 w-24 bg-surface-sunken',
                      participantColumn > 0 && index === participantColumn && 'sticky left-24 z-20 bg-surface-sunken',
                    )}
                  >
                    {teamMode && index === participantColumn ? '队伍' : renderHeaderCell(cell, index)}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleDisplayBody.map((row, rowIndex) => {
                const isCurrent = inExamMode && scoreboardRowMatches(row, participantColumn, currentParticipantId);
                const hasPersonalResults = row.some((entry) => entry.selfVisible);
                const participantKey = row[participantColumn]?.raw;
                return (
                  <TableRow
                    key={`${String(participantKey ?? 'row')}-${rowIndex}`}
                    aria-current={isCurrent ? 'true' : undefined}
                    className={cn('group', isCurrent && 'bg-brand-soft/60')}
                  >
                    {displayHeader.map((head, columnIndex) => {
                      const cell = row[columnIndex] || {};
                      const isTeamParticipant = teamMode && columnIndex === participantColumn;
                      const scored = head.type === 'problem' || cell.type === 'record' || cell.type === 'records';
                      const pinned = columnIndex === 0 || (participantColumn > 0 && columnIndex === participantColumn);
                      const content = isTeamParticipant ? renderTeamParticipant(cell, isCurrent) : renderBodyCell(cell);
                      return (
                        <TableCell
                          key={`${rowIndex}-${columnIndex}`}
                          className={cn(
                            '3xl:text-md',
                            scored && 'h-12 border-l border-line-subtle text-center tabular',
                            teamMode && cell.type === 'time' && 'text-right',
                            columnIndex === 0 && 'sticky left-0 z-10 w-24',
                            participantColumn > 0 && columnIndex === participantColumn && 'sticky left-24 z-10',
                            pinned && (isCurrent ? 'bg-brand-soft' : 'bg-surface group-hover:bg-surface-hover'),
                            cellChrome(cell, scored),
                          )}
                        >
                          {(isCurrent || hasPersonalResults) && columnIndex === participantColumn && !isTeamParticipant ? (
                            <span className="inline-flex items-center gap-2">
                              {content}
                              <Badge variant="outline" size="sm" tone="brand">
                                {teamMode ? '本队' : '我'}
                              </Badge>
                              {hasPersonalResults ? (
                                <Badge variant="outline" size="sm" tone="info" title="个人成绩实时显示，名次仍按封榜快照">
                                  个人实时成绩
                                </Badge>
                              ) : null}
                            </span>
                          ) : (
                            content
                          )}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : (
          <EmptyState title="暂无排行数据" compact />
        )}
      </Panel>

      <Dialog
        open={imageExportOpen && canExportImage}
        onOpenChange={(open) => {
          if (imageExportBusy) return;
          setImageExportOpen(open);
          if (!open) setImageExportError('');
        }}
      >
        <DialogContent size="md" onClose={() => !imageExportBusy && setImageExportOpen(false)}>
          <DialogHeader>
            <DialogTitle className="flex min-w-0 items-center gap-2">
              <ImageDown className="size-4 shrink-0 text-fg-subtle" />
              导出完整排行榜
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <div className="rounded-lg border border-line bg-surface-sunken p-4">
              <p className="min-w-0 font-medium text-fg">{tdoc.title || (isHomework ? '作业排行榜' : '比赛排行榜')}</p>
              <p className="mt-1 text-sm text-fg-muted">
                将全部 {orderedDisplayBody.length} 行、{displayHeader.length} 列生成一张完整 PNG，含打星（*），不受屏幕过滤影响。
              </p>
              <p className="mt-2 text-xs font-medium text-fg-subtle">
                {data.scoreboardSnapshotMode === 'frozen' ? '封榜快照：不会绕过封榜读取真实结果' : '实时排行榜：导出当前已显示的实时数据'}
              </p>
            </div>
            {canExportPrivateIdentity ? (
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-line p-4 transition-colors duration-(--dur-1) hover:bg-surface-hover">
                <Checkbox
                  className="mt-0.5"
                  checked={includePrivateIdentity}
                  onCheckedChange={setIncludePrivateIdentity}
                  disabled={imageExportBusy}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-fg">包含学号和姓名</span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-fg-subtle">
                    仅全站系统管理员可选。图片可能包含个人信息，请按管理用途妥善保存。
                  </span>
                </span>
              </label>
            ) : null}
            {imageExportError ? <Alert tone="danger">{imageExportError}</Alert> : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={imageExportBusy} onClick={() => setImageExportOpen(false)}>
              取消
            </Button>
            <Button type="button" variant="primary" disabled={imageExportBusy || displayHeader.length === 0} onClick={() => void downloadScoreboardImage()}>
              <ImageDown className="size-4" />
              {imageExportBusy ? '正在生成…' : '生成并下载'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Page>
  );
}
