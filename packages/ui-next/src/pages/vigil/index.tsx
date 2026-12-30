/**
 * krypton-vigil admin pages.
 *
 * Two surfaces:
 *   /admin/vigil                 → AdminVigilOverviewPage     (template:
 *     admin_vigil_overview.html). Stats + Active exam cards + Ended table.
 *   /admin/vigil/exams/:examId   → AdminVigilExamDetailPage   (template:
 *     admin_vigil_exam_detail.html). Phase 1 monitoring refactor: top stat
 *     banner + toolbar + student card wall + right-side detail sheet, with
 *     legacy 会话 / 审批 / 事件 tables accessible via the "更多视图" dropdown.
 *
 * Vigil is reached from the *main* sidebar (under 管理) — admin-nav-registry
 * registration was removed in the parallel sidebar refactor.
 *
 * Defensive design: when Vigil server is unreachable the pages render a
 * banner + skeleton instead of throwing.
 */
import { isRecord } from '@hydrooj/common';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  AlertCircle,
  CheckCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Film,
  Inbox,
  Layers,
  Megaphone,
  RefreshCw,
  ServerOff,
  ShieldAlert,
  Trash2,
  Users,
  XCircle,
} from 'lucide-react';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { PRIV } from '@/lib/perms';
import { TeacherDevices } from '@/components/exam/vigil-teacher-devices';
import { AdminPage } from '@/components/admin/admin-page';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DateTime } from '@/components/ui/datetime';
import { Skeleton, Stat, StatusDot } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, SearchInput } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Checkbox } from '@/components/ui/checkbox';
import { SimpleSelect } from '@/components/ui/select';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import {
  fetchVigilExamStudentControls,
  type StudentControlSnapshot,
  type VigilExamStudentControlsResponse,
} from '@/lib/exam-control-api';
import {
  applyNetworkWindowUpdateToCard,
  applyStudentControlProjectionToCard,
  applyStudentControlUpdateToCard,
  approveRequest,
  mergeMonotonicStudentListResponse,
  parseVigilNetworkWindowUpdate,
  proctorTarget,
  type StudentControlProjectionPatch,
  fetchApprovals,
  fetchClients,
  fetchEvents,
  fetchExamSessions,
  invalidateExamSession,
  isAbortError,
  rejectRequest,
  VigilHttpError,
  invalidateVigilTokenCache,
  VigilOfflineError,
  type VigilApproval,
  type VigilClient,
  resetStudentFinishSession,
  type VigilEvent,
  type VigilEventCursor,
  type VigilExamSession,
  listContestEvents,
  listContestStudents,
  listContestRecordings,
  recordingPlaybackUrl,
  type RecordingDeleteScope,
  type VigilStudentCard as VigilStudentCardData,
  type VigilStudentListResponse,
  type VigilStudentStatus,
  isVigilAnomalySeverity,
  parseVigilStudentControlUpdate,
} from '@/lib/vigil-api';
import { useVigilSocket, type VigilEventMessage } from '@/hooks/use-vigil-socket';
import { useProctorCommands, notifyCommandResult } from '@/hooks/use-proctor-commands';
import { StudentCard } from '@/pages/vigil/student-card';
import { StudentDetailSheet } from '@/pages/vigil/student-detail-sheet';
import { ConfirmActionDialog } from '@/pages/vigil/confirm-action-dialog';
import { MediaNodeBadge } from '@/pages/vigil/media-node-badge';
import { NoticeHistory } from './notice-results';
import { SendMessageDialog } from '@/pages/vigil/send-message-dialog';
import { VigilDateTime, parseVigilTimestamp } from '@/pages/vigil/timestamp';
import { getVigilSeverityPresentation, translateApprovalActionError } from '@/pages/vigil/i18n';
import { hasRecordingTiming } from '@/pages/vigil/recording-timeline';
import { cn } from '@/lib/cn';
import { parseVigilSortKey, type VigilSortKey as SortKey } from '@/pages/vigil/sort';
import { RecordingDeleteDialog } from '@/pages/vigil/recording-delete-dialog';

const VideoWall = lazy(() => import('./video-wall').then((mod) => ({ default: mod.VideoWall })));
const LivePlayerDialog = lazy(() =>
  import('@/pages/vigil/live-player-dialog').then((m) => ({ default: m.LivePlayerDialog })),
);

/* ─── Query state ─────────────────────────────────────────────────────── */

function OfflineBanner({ err, onRetry }: { err: VigilOfflineError; onRetry: () => void }) {
  const [showDetail, setShowDetail] = useState(false);
  const reasonHints: Record<VigilOfflineError['reason'], string> = {
    not_configured:
      '反作弊服务地址尚未配置。请到系统设置 → 反作弊填写 vigil.baseUrl，保存后重启 hydrooj。',
    auth_error: '当前账号无权访问反作弊监控或登录状态已失效，请确认权限或重新登录后重试。',
    network: '反作弊服务无法访问 — 检查 KVS 服务器是否在线，以及网络连通性。',
    non_json: '反作弊服务返回了非预期的响应（可能是 URL 配置错误，请求被 OJ 兜底）。',
    token_failed:
      'OJ 端获取访问令牌失败。该令牌来自 Mongo system 键 vigil.dashboardToken，不是系统设置项。请检查该键以及 OJ 服务状态。',
    server_5xx: '反作弊服务返回 5xx — 服务端异常，请查看 KVS 日志。',
  };
  return (
    <Alert
      tone="warning"
      title="反作弊服务暂不可用"
      action={(
        <>
          <Button size="sm" variant="secondary" onClick={onRetry}>
            <RefreshCw /> 重试
          </Button>
          {err.detail ? (
            <Button size="sm" variant="ghost" onClick={() => setShowDetail((p) => !p)}>
              {showDetail ? <ChevronUp /> : <ChevronDown />}
              技术详情
            </Button>
          ) : null}
        </>
      )}
    >
      <p>{reasonHints[err.reason]}</p>
      {showDetail && err.detail ? (
        <pre className="mt-2 max-h-32 overflow-auto rounded-md border border-warning-line bg-warning-soft p-2 font-mono text-2xs text-warning-fg">
          {err.reason}: {err.detail}
        </pre>
      ) : null}
    </Alert>
  );
}

function EmptyTable({ message, icon: Icon }: { message: string; icon?: LucideIcon }) {
  const I = Icon || ServerOff;
  return <EmptyState compact icon={<I />} title={message} />;
}

function VigilQueryBody({
  query,
  failureTitle,
  skeletonRows,
  skeletonCols,
  isEmpty,
  emptyMessage,
  emptyIcon,
  children,
}: {
  query: {
    data: unknown;
    loading: boolean;
    offlineErr: VigilOfflineError | null;
    err: string | null;
    retry: () => void;
  };
  failureTitle: string;
  skeletonRows: number;
  skeletonCols: number;
  isEmpty: boolean;
  emptyMessage: string;
  emptyIcon: LucideIcon;
  children: ReactNode;
}) {
  if (query.loading && query.data == null) {
    return <SkeletonTable rows={skeletonRows} cols={skeletonCols} />;
  }
  const failed = Boolean(query.offlineErr || query.err);
  return (
    <>
      {query.offlineErr ? (
        <div className="p-4"><OfflineBanner err={query.offlineErr} onRetry={query.retry} /></div>
      ) : null}
      {query.err ? (
        <div className="p-4">
          <Alert
            tone="danger"
            title={`${failureTitle}：${query.err}`}
            action={<Button size="sm" variant="secondary" onClick={query.retry}>重试</Button>}
          />
        </div>
      ) : null}
      {query.data == null || (isEmpty && failed) ? null : isEmpty ? (
        <EmptyTable message={emptyMessage} icon={emptyIcon} />
      ) : children}
    </>
  );
}

function SkeletonTable({ rows = 5, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div className="flex flex-col gap-2 p-4">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="grid gap-3" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
          {Array.from({ length: cols }).map((__, j) => (
            <Skeleton key={j} className="h-4" />
          ))}
        </div>
      ))}
    </div>
  );
}

function useVigilData<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[] = [],
  enabled = true,
): {
  data: T | null;
  loading: boolean;
  offlineErr: VigilOfflineError | null;
  err: string | null;
  retry: () => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [offlineErr, setOfflineErr] = useState<VigilOfflineError | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const retry = useCallback(() => setReloadKey((k) => k + 1), []);
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setOfflineErr(null);
    setErr(null);
    loader(signal)
      .then((d) => {
        if (signal.aborted) return;
        setData(d);
      })
      .catch((e: unknown) => {
        if (signal.aborted || isAbortError(e)) return;
        if (e instanceof VigilOfflineError) setOfflineErr(e);
        else setErr(e instanceof Error && e.message ? e.message : '加载失败');
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    const interval = setInterval(() => setReloadKey((k) => k + 1), 60_000);
    return () => {
      controller.abort();
      clearInterval(interval);
    };
  }, [...deps, reloadKey, enabled]);
  return { data, loading, offlineErr, err, retry };
}

function vigilQueryMissing(query: { data: unknown; err: string | null; offlineErr: VigilOfflineError | null }): boolean {
  return query.data == null && Boolean(query.err || query.offlineErr);
}

function statValue(loading: boolean, value: ReactNode): ReactNode {
  if (loading) return <Skeleton className="h-8 w-12" />;
  return value;
}

function attentionCount(value: number, className: string): ReactNode {
  if (value <= 0) return value;
  return <span className={className}>{value}</span>;
}

function examRowProps(examId: string) {
  const open = () => {
    window.location.href = `/admin/vigil/exams/${encodeURIComponent(examId)}`;
  };
  return {
    role: 'link' as const,
    tabIndex: 0,
    className: 'cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
    onClick: open,
    onKeyDown: (event: KeyboardEvent<HTMLTableRowElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      open();
    },
  };
}

function SeverityBadge({ level }: { level: string }) {
  const { tone, badgeVariant, label } = getVigilSeverityPresentation(level);
  return <Badge tone={tone} variant={badgeVariant} size="sm">{label}</Badge>;
}

// (Vigil timestamp helpers are now imported from ./timestamp at file top.)

/* ─── Exam grouping helpers ─────────────────────────────────────────── */

export function normalizeContestId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function isUnselectedShellSession(session: Pick<VigilExamSession, 'oj_contest_id'>): boolean {
  return normalizeContestId(session.oj_contest_id) === '';
}

export interface ExamGroup {
  examId: string;
  sessions: VigilExamSession[];
  approvals: VigilApproval[];
  events: VigilEvent[];
  localContest?: LocalVigilContest;
  /** Earliest session start time across the exam. */
  startedAt: Date | null;
  /** Latest session end time, or null if any session is still active. */
  endedAt: Date | null;
  /** Whether any session is in-progress. */
  isActive: boolean;
}

export interface LocalVigilContest {
  domainId: string;
  examId: string;
  title: string;
  beginAt: string;
  endAt: string;
  rule?: string;
  entryMode?: 'open' | 'client_required';
}

function sortExamGroups(a: ExamGroup, b: ExamGroup) {
  if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
  return (b.startedAt?.getTime() || 0) - (a.startedAt?.getTime() || 0);
}

export function groupByExam(
  sessions: VigilExamSession[] | null,
  approvals: VigilApproval[] | null,
  events: VigilEvent[] | null,
): ExamGroup[] {
  const map = new Map<string, ExamGroup>();
  const ensure = (examId: string): ExamGroup => {
    if (!map.has(examId)) {
      map.set(examId, {
        examId,
        sessions: [],
        approvals: [],
        events: [],
        startedAt: null,
        endedAt: null,
        isActive: false,
      });
    }
    return map.get(examId)!;
  };

  const sessionToExam = new Map<string, string>();
  for (const s of sessions || []) {
    const examId = normalizeContestId(s.oj_contest_id);
    if (!examId) continue;
    sessionToExam.set(s.id, examId);
    const g = ensure(examId);
    g.sessions.push(s);
    const began = s.began_at ? parseVigilTimestamp(s.began_at) : null;
    if (began && (!g.startedAt || began < g.startedAt)) g.startedAt = began;
    if (s.status === 'active') {
      g.isActive = true;
    } else if (s.closed_at) {
      const closed = parseVigilTimestamp(s.closed_at);
      if (!closed) continue;
      if (!g.endedAt || closed > g.endedAt) g.endedAt = closed;
    }
  }
  for (const a of approvals || []) {
    const examId = normalizeContestId(a.oj_contest_id);
    if (!examId) continue;
    ensure(examId).approvals.push(a);
  }
  // Events bind to a session — map back via exam_session_id (excluding unselected shell sessions).
  for (const e of events || []) {
    const examId = e.exam_session_id ? sessionToExam.get(e.exam_session_id) : null;
    if (!examId) continue;
    ensure(examId).events.push(e);
  }

  return Array.from(map.values()).sort(sortExamGroups);
}

export function mergeLocalVigilContests(groups: ExamGroup[], contests: LocalVigilContest[]): ExamGroup[] {
  const map = new Map<string, ExamGroup>();
  for (const group of groups) {
    const examId = normalizeContestId(group.examId);
    if (!examId) continue;
    map.set(examId, {
      ...group,
      examId,
      sessions: [...group.sessions],
      approvals: [...group.approvals],
      events: [...group.events],
    });
  }

  for (const contest of contests || []) {
    const examId = normalizeContestId(contest.examId);
    if (!examId) continue;
    const begin = contest.beginAt ? new Date(contest.beginAt) : null;
    const existing = map.get(examId);
    if (existing) {
      existing.localContest = { ...contest, examId };
      existing.isActive = true;
      if (begin && (!existing.startedAt || begin < existing.startedAt)) existing.startedAt = begin;
      continue;
    }
    map.set(examId, {
      examId,
      sessions: [],
      approvals: [],
      events: [],
      localContest: { ...contest, examId },
      startedAt: begin,
      endedAt: null,
      isActive: true,
    });
  }

  return Array.from(map.values()).sort(sortExamGroups);
}

/* ─── Overview ─────────────────────────────────────────────────────── */

/**
 * Resolve Hydro contest ids → human titles via /api/admin/vigil/resolve-contests.
 * Returns a Map; missing ids stay missing and the caller can fall back to
 * displaying the raw id.
 */
function useContestNames(ids: string[]): { names: Map<string, string>; error: string | null; retry: () => void } {
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const cleanIds = useMemo(() => ids.map((id) => normalizeContestId(id)).filter(Boolean), [ids]);
  // Stable key so the effect only re-runs when the set of ids actually changes.
  const key = cleanIds.slice().sort().join(',');
  useEffect(() => {
    if (!cleanIds.length) {
      setNames(new Map());
      setError(null);
      return undefined;
    }
    let cancelled = false;
    // Hydro's @param('ids', Types.CommaSeperatedArray) reads only the first
    // value of repeated form keys, so we must send the ids comma-joined.
    const form = new URLSearchParams();
    form.set('ids', cleanIds.join(','));
    fetchHydroResponse('/api/admin/vigil/resolve-contests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: form,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(await readHydroResponseError(response, '比赛标题解析失败'));
        const body: unknown = await response.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('比赛标题解析失败');
        return body as Record<string, unknown>;
      })
      .then((map) => {
        if (cancelled) return;
        const next = new Map<string, string>();
        for (const [id, title] of Object.entries(map)) {
          if (typeof title === 'string' && title.length > 0) next.set(id, title);
        }
        setNames(next);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError(reason instanceof Error && reason.message ? reason.message : '比赛标题解析失败');
      });
    return () => {
      cancelled = true;
    };
  }, [key, reload]);
  return { names, error, retry: () => setReload((current) => current + 1) };
}

function displayExam(id: string, names: Map<string, string>): string {
  return names.get(id) || id;
}

interface AllContestRow {
  domainId: string;
  examId: string;
  title: string;
  beginAt: string;
  endAt: string;
  rule: string;
  vigilEnabled: boolean;
}

interface AllContestsResponse {
  page: number;
  pageSize: number;
  total: number;
  items: AllContestRow[];
}

function VigilOverviewTabs({ value }: { value: 'overview' | 'all' }) {
  return (
    <MiniTabs
      value={value}
      items={[
        { value: 'overview', label: '监考总览', href: '/admin/vigil' },
        { value: 'all', label: '全部比赛', href: '/admin/vigil?view=all' },
      ]}
    />
  );
}

function AllContestsPage() {
  const initialUrl = useMemo(() => new URL(window.location.href), []);
  const [page, setPage] = useState(() => Math.max(1, Number(initialUrl.searchParams.get('page')) || 1));
  const [query, setQuery] = useState(initialUrl.searchParams.get('q') || '');
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  const [data, setData] = useState<AllContestsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const timeout = setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => clearTimeout(timeout);
  }, [query]);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'all');
    if (page > 1) url.searchParams.set('page', String(page));
    else url.searchParams.delete('page');
    if (debouncedQuery) url.searchParams.set('q', debouncedQuery);
    else url.searchParams.delete('q');
    window.history.replaceState(null, '', url.toString());

    const controller = new AbortController();
    const params = new URLSearchParams({ page: String(page) });
    if (debouncedQuery) params.set('q', debouncedQuery);
    setLoading(true);
    setError(null);
    fetchHydroResponse(`/api/admin/vigil/contests?${params}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(await readHydroResponseError(response, '加载比赛列表失败'));
        return await response.json() as AllContestsResponse;
      })
      .then((response) => {
        setData(response);
        setLoading(false);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : '加载比赛列表失败');
        setLoading(false);
      });
    return () => controller.abort();
  }, [page, debouncedQuery, reload]);

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <AdminPage
      title="反作弊总览"
      requiredPriv={PRIV.PRIV_EDIT_SYSTEM}
      description="浏览 OJ 中的全部比赛，进入现有监考详情查看会话与录像。"
      actions={<VigilOverviewTabs value="all" />}
      hideSidebar
    >
      <Panel
        flush
        title={`全部比赛${data ? `（${data.total}）` : ''}`}
        actions={(
          <SearchInput
            size="sm"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
            placeholder="搜索比赛标题"
            className="w-60 sm:w-72"
          />
        )}
      >
        {loading && !data ? (
          <SkeletonTable rows={8} cols={5} />
        ) : error ? (
          <div className="p-4">
            <Alert
              tone="danger"
              title={`比赛列表加载失败：${error}`}
              action={<Button size="sm" variant="secondary" onClick={() => setReload((current) => current + 1)}>重试</Button>}
            />
          </div>
        ) : !data?.items.length ? (
          <EmptyTable message={debouncedQuery ? '没有匹配的比赛。' : '暂无比赛。'} icon={Inbox} />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>比赛</TableHead>
                <TableHead>开始时间</TableHead>
                <TableHead>结束时间</TableHead>
                <TableHead className="w-24">赛制</TableHead>
                <TableHead className="w-24">监考</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.items.map((contest) => (
                <TableRow key={contest.examId} {...examRowProps(contest.examId)}>
                  <TableCell>
                    <p className="truncate font-medium">{contest.title}</p>
                    <p className="truncate font-mono text-2xs text-fg-subtle">{contest.examId}</p>
                  </TableCell>
                  <TableCell className="text-xs text-fg-subtle"><DateTime value={new Date(contest.beginAt)} /></TableCell>
                  <TableCell className="text-xs text-fg-subtle"><DateTime value={new Date(contest.endAt)} /></TableCell>
                  <TableCell><Badge variant="outline" size="sm">{contest.rule || '—'}</Badge></TableCell>
                  <TableCell>
                    <Badge tone={contest.vigilEnabled ? 'success' : 'neutral'} size="sm">
                      {contest.vigilEnabled ? '已启用' : '未启用'}
                    </Badge>
                  </TableCell>
                  <TableCell><ChevronRight className="size-3.5 text-fg-subtle" /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
      {data && data.total > data.pageSize ? (
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button size="sm" variant="secondary" disabled={page <= 1 || loading} onClick={() => setPage((current) => Math.max(1, current - 1))}>
            <ChevronLeft />上一页
          </Button>
          <span className="text-xs text-fg-subtle tabular">第 {page} / {totalPages} 页</span>
          <Button size="sm" variant="secondary" disabled={page >= totalPages || loading} onClick={() => setPage((current) => Math.min(totalPages, current + 1))}>
            下一页<ChevronRight />
          </Button>
        </div>
      ) : null}
    </AdminPage>
  );
}

export function AdminVigilOverviewPage() {
  const bs = useBootstrap();
  const viewer = JSON.stringify([bs.domain?.id, bs.user.id]);
  useLayoutEffect(() => invalidateVigilTokenCache, [viewer]);
  const view = new URL(window.location.href).searchParams.get('view');
  return view === 'all' ? <AllContestsPage key={viewer} /> : <VigilLiveOverviewPage key={viewer} />;
}

function isPendingApprovalStatus(status: string): boolean {
  return status === 'pending' || status === 'approving';
}

function VigilLiveOverviewPage() {
  const bs = useBootstrap();
  const pageData = isRecord(bs.page.data) ? bs.page.data : null;
  const localContests = useMemo(
    () => (Array.isArray(pageData?.activeVigilContests) ? (pageData.activeVigilContests as LocalVigilContest[]) : []),
    [pageData],
  );
  const clientsQ = useVigilData<VigilClient[]>((signal) => fetchClients({ signal }));
  const sessionsQ = useVigilData<VigilExamSession[]>((signal) => fetchExamSessions(undefined, { signal }));
  const approvalsQ = useVigilData<VigilApproval[]>((signal) => fetchApprovals(undefined, true, { signal }));
  const eventsQ = useVigilData<VigilEvent[]>((signal) => fetchEvents({ limit: '200' }, { signal }));

  const offline = clientsQ.offlineErr || sessionsQ.offlineErr || approvalsQ.offlineErr || eventsQ.offlineErr;
  const pendingApprovals = approvalsQ.data?.filter((a) => isPendingApprovalStatus(a.status)) || [];
  const activeSessions = sessionsQ.data?.filter((s) => s.status === 'active') || [];
  const unselectedActiveSessions = useMemo(
    () => (sessionsQ.data || []).filter((s) => s.status === 'active' && isUnselectedShellSession(s)),
    [sessionsQ.data],
  );

  const groups = useMemo(
    () => mergeLocalVigilContests(groupByExam(sessionsQ.data, approvalsQ.data, eventsQ.data), localContests),
    [sessionsQ.data, approvalsQ.data, eventsQ.data, localContests],
  );
  const examIds = useMemo(() => groups.filter((g) => !g.localContest?.title).map((g) => g.examId), [groups]);
  const contestNames = useContestNames(examIds);
  const names = contestNames.names;
  const active = groups.filter((g) => g.isActive);
  const ended = groups.filter((g) => !g.isActive);
  const nameFor = (g: ExamGroup) => g.localContest?.title || displayExam(g.examId, names);

  const retryAll = () => {
    clientsQ.retry();
    sessionsQ.retry();
    approvalsQ.retry();
    eventsQ.retry();
  };
  const vigilListErr = sessionsQ.err || approvalsQ.err || eventsQ.err;
  const vigilListsFailed = vigilQueryMissing(sessionsQ) || vigilQueryMissing(approvalsQ) || vigilQueryMissing(eventsQ);
  const listsSettling = !offline && !vigilListErr && [sessionsQ, approvalsQ, eventsQ].some((query) => query.loading && !query.data);

  return (
    <AdminPage
      title="反作弊总览"
      requiredPriv={PRIV.PRIV_EDIT_SYSTEM}
      description="按考试聚合的会话 / 审批 / 事件。点击具体考试查看详情。"
      actions={<VigilOverviewTabs value="overview" />}
      hideSidebar
    >
      {offline && <OfflineBanner err={offline} onRetry={retryAll} />}
      {vigilListErr ? (
        <Alert
          tone="danger"
          title={`监考数据加载失败：${vigilListErr}`}
          action={<Button size="sm" variant="secondary" onClick={retryAll}>重试</Button>}
        />
      ) : null}
      {clientsQ.err && !offline ? (
        <Alert
          tone="danger"
          title={`在线客户端加载失败：${clientsQ.err}`}
          action={<Button size="sm" variant="secondary" onClick={clientsQ.retry}>重试</Button>}
        />
      ) : null}
      {contestNames.error ? (
        <Alert
          tone="danger"
          title={`比赛标题解析失败：${contestNames.error}`}
          action={<Button size="sm" variant="secondary" onClick={contestNames.retry}>重试</Button>}
        />
      ) : null}

      <Panel>
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-4">
          <Stat label="在线客户端" value={statValue(clientsQ.loading && !clientsQ.data && !offline, clientsQ.data?.length ?? '—')} />
          <Stat
            label="进行中会话"
            value={statValue(sessionsQ.loading && !sessionsQ.data && !offline, sessionsQ.data ? activeSessions.length : '—')}
          />
          <Stat
            label="待审批"
            value={statValue(
              approvalsQ.loading && !approvalsQ.data && !offline,
              approvalsQ.data ? attentionCount(pendingApprovals.length, 'text-warning-fg') : '—',
            )}
          />
          <Stat label="今日事件" value={statValue(eventsQ.loading && !eventsQ.data && !offline, eventsQ.data?.length ?? '—')} />
        </div>
      </Panel>

      {listsSettling ? (
        <div className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold text-fg">进行中</h2>
          <SkeletonTable rows={2} cols={4} />
        </div>
      ) : active.length === 0 && vigilListsFailed ? null : (
        <div className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold text-fg">进行中（{active.length}）</h2>
          {active.length === 0 ? (
            <Panel>
              <EmptyState compact title="没有进行中的考试。" />
            </Panel>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {active.map((g) => (
                <ExamGroupLink key={g.examId} group={g} active name={nameFor(g)} />
              ))}
            </div>
          )}
        </div>
      )}

      {!listsSettling && unselectedActiveSessions.length > 0 ? (
        <Panel
          flush
          title={`待选场会话（${unselectedActiveSessions.length}）`}
          description="以下学生已进入考试客户端，尚未在考试壳内选定具体考试场次。"
        >
          <SessionsTable
            sessions={unselectedActiveSessions}
            proctorOjUserId={bs.user.id}
            onChanged={retryAll}
          />
        </Panel>
      ) : null}

      {listsSettling ? (
        <Panel flush title="已结束">
          <SkeletonTable rows={2} cols={4} />
        </Panel>
      ) : ended.length === 0 && vigilListsFailed ? null : (
      <Panel flush title={`已结束（${ended.length}）`}>
        {ended.length === 0 ? (
          <EmptyState compact title="无历史考试记录。" />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>考试</TableHead>
                <TableHead className="w-24 text-right">会话数</TableHead>
                <TableHead className="w-24 text-right">审批数</TableHead>
                <TableHead className="w-24 text-right">事件数</TableHead>
                <TableHead>开始时间</TableHead>
                <TableHead>结束时间</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {ended.map((g) => {
                const name = nameFor(g);
                const hasName = name !== g.examId;
                return (
                  <TableRow key={g.examId} {...examRowProps(g.examId)}>
                    <TableCell>
                      <p className={cn('truncate text-sm', hasName && 'font-medium')}>{name}</p>
                      {hasName && <p className="truncate font-mono text-2xs text-fg-subtle">{g.examId}</p>}
                    </TableCell>
                    <TableCell className="text-right tabular">{g.sessions.length}</TableCell>
                    <TableCell className="text-right tabular">{g.approvals.length}</TableCell>
                    <TableCell className="text-right tabular">{g.events.length}</TableCell>
                    <TableCell className="text-xs text-fg-subtle">{g.startedAt ? <DateTime value={g.startedAt} /> : '—'}</TableCell>
                    <TableCell className="text-xs text-fg-subtle">{g.endedAt ? <DateTime value={g.endedAt} /> : '—'}</TableCell>
                    <TableCell>
                      <ChevronRight className="size-3.5 text-fg-subtle" />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Panel>
      )}
    </AdminPage>
  );
}

function ExamGroupLink({ group, active, name }: { group: ExamGroup; active?: boolean; name: string }) {
  const pending = group.approvals.filter((a) => isPendingApprovalStatus(a.status)).length;
  const recentEvents = group.events.length;
  const hasName = name !== group.examId;
  const waitingForClient = !!group.localContest && group.sessions.length === 0;
  return (
    <a
      href={`/admin/vigil/exams/${encodeURIComponent(group.examId)}`}
      className="block min-w-0 rounded-lg outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <Panel as="div" className="h-full transition-[box-shadow] duration-(--dur-1) ease-(--ease-out) hover:shadow-sm">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className={cn('truncate text-sm text-fg', hasName && 'font-semibold')}>{name}</p>
            {hasName && <p className="truncate font-mono text-2xs text-fg-subtle">{group.examId}</p>}
          </div>
          {active ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-success-fg">
              <StatusDot tone="success" pulse />
              进行中
            </span>
          ) : null}
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2">
          <Stat label="会话" value={group.sessions.length} />
          <Stat label="待审批" value={attentionCount(pending, 'text-warning-fg')} />
          <Stat label="事件" value={recentEvents} />
        </div>
        {group.startedAt && (
          <p className="mt-3 text-2xs text-fg-subtle">
            开始 <VigilDateTime value={group.startedAt} mode="datetime" />
          </p>
        )}
        {waitingForClient && (
          <p className="mt-2 rounded-md bg-surface-sunken px-2 py-1 text-2xs text-fg-subtle">OJ 已开启 Vigil，等待客户端会话接入</p>
        )}
      </Panel>
    </a>
  );
}

function formatRecordingBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/* ─── Per-exam detail page (Phase 1 monitoring refactor) ──────────────── */

/**
 * AdminVigilExamDetailPage — the live proctoring view.
 *
 * Phase 1 refactor (CLIENT_PROCTOR_MONITORING_DESIGN §8):
 *   1. Top: compressed stat banner (4 counters) + toolbar
 *   2. Middle: 30-card grid (status colour, thumbnail, anomaly badge)
 *   3. Bottom: pagination
 *
 * Real-time updates flow via useVigilSocket (contest subscription) and bump
 * targeted React state — we never re-fetch the whole list on a single delta.
 *
 * Secondary views (会话 / 审批 / 事件 / 录像) are accessed via a "更多视图"
 * dropdown so the card wall stays the primary surface.
 */
type SecondaryView = 'sessions' | 'approvals' | 'events' | 'recordings';

type StatusFilter = '' | VigilStudentStatus;
const ALL_STATUSES: VigilStudentStatus[] = ['online', 'anomaly', 'offline', 'disconnected', 'locked', 'ended'];
const PAGE_SIZE = 30;
const APPROVALS_COALESCE_MS = 1500;
const SWITCH_OUT_DEDUP_MS = 2000;
const CARD_WALL_GRID_CLASS = 'grid w-full min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 3xl:grid-cols-6';

function approvalMessageContestId(msg: VigilEventMessage): string | null {
  if (msg.type === 'approval_request') {
    const candidates: unknown[] = [
      isRecord(msg.approval) ? msg.approval.oj_contest_id : undefined,
      msg.oj_contest_id,
      msg.contestId,
    ];
    let sawEmptyString = false;
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const normalized = candidate.trim();
      if (normalized) return normalized;
      sawEmptyString = true;
    }
    return sawEmptyString ? '' : null;
  }
  if (msg.type === 'approval_resolved') {
    const candidates: unknown[] = [msg.oj_contest_id, msg.contestId];
    let sawEmptyString = false;
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const normalized = candidate.trim();
      if (normalized) return normalized;
      sawEmptyString = true;
    }
    return sawEmptyString ? '' : null;
  }
  return null;
}

export interface ParsedSessionLifecycleEvent {
  type: 'session_opened' | 'session_closed' | 'session_transferred';
  sessionId: string;
  contestId: string;
  previousContestId: string;
  newContestId: string;
  machineId: string;
  ojUserId: number | null;
  reason: string;
}

export function parseSessionLifecycleMessage(msg: VigilEventMessage): ParsedSessionLifecycleEvent | null {
  if (msg.type !== 'session_opened' && msg.type !== 'session_closed' && msg.type !== 'session_transferred') {
    return null;
  }
  const payload = isRecord(msg.payload) ? msg.payload : {};
  const ojUserId =
    typeof payload.oj_user_id === 'number' && Number.isSafeInteger(payload.oj_user_id) && payload.oj_user_id > 0
      ? payload.oj_user_id
      : null;
  const reasonRaw = typeof payload.reason === 'string'
    ? payload.reason
    : (typeof payload.close_reason === 'string' ? payload.close_reason : '');
  return {
    type: msg.type,
    sessionId: typeof msg.sessionId === 'string' ? msg.sessionId.trim() : '',
    contestId: normalizeContestId(payload.oj_contest_id),
    previousContestId: normalizeContestId(payload.previous_contest_id),
    newContestId: normalizeContestId(payload.new_contest_id),
    machineId: typeof payload.machine_id === 'string' ? payload.machine_id.trim() : '',
    ojUserId,
    reason: reasonRaw.trim(),
  };
}

function getSwitchOutTargetContestId(event: ParsedSessionLifecycleEvent, currentExamId: string): string {
  if (event.newContestId && event.newContestId !== currentExamId) {
    return event.newContestId;
  }
  if (event.contestId && event.contestId !== currentExamId) {
    return event.contestId;
  }
  return '';
}

export function isSessionSwitchedOutOfExam(
  event: ParsedSessionLifecycleEvent,
  examId: string,
  displayedStudents: readonly Pick<VigilStudentCardData, 'examSessionId'>[],
): boolean {
  const currentExamId = normalizeContestId(examId);
  if (!currentExamId) return false;
  if (event.newContestId === currentExamId) return false;
  if (event.contestId === currentExamId) {
    if (event.newContestId !== '') {
      return true;
    }
    if (event.reason === 'contest_switched' || event.reason === 'contest_unbound') {
      return true;
    }
    return false;
  }
  if (event.previousContestId === currentExamId) {
    return true;
  }
  if (event.sessionId !== '' && displayedStudents.some((card) => card.examSessionId === event.sessionId)) {
    return true;
  }
  return false;
}

function updateStudentCard(
  current: VigilStudentListResponse | null,
  matches: (card: VigilStudentCardData) => boolean,
  update: (card: VigilStudentCardData) => VigilStudentCardData,
): VigilStudentListResponse | null {
  if (!current) return null;
  const index = current.items.findIndex(matches);
  if (index < 0) return current;
  const items = [...current.items];
  const before = items[index];
  const after = update(before);
  items[index] = after;
  if (before.status === after.status && before.eventCount === after.eventCount) return { ...current, items };

  // Anomalies are independent of online/locked status. Only active sessions can receive a message.
  const counters = { ...current.counters };
  if (before.status !== after.status) {
    counters[before.status]--;
    counters[after.status]++;
  }
  counters.anomaly += Number(after.eventCount > 0) - Number(before.eventCount > 0);
  const audienceCounts = { ...current.audienceCounts };
  audienceCounts.all += Number(after.status !== 'ended') - Number(before.status !== 'ended');
  audienceCounts.online += Number(after.status === 'online') - Number(before.status === 'online');
  audienceCounts.anomaly += Number(after.status !== 'ended' && after.eventCount > 0) - Number(before.status !== 'ended' && before.eventCount > 0);
  return { ...current, items, counters, audienceCounts };
}

type CardEvent = Extract<VigilEventMessage, { type: 'student_status_update' | 'screenshot_added' | 'stream_status_change' }>;

function matchesBinding(card: VigilStudentCardData, event: Pick<CardEvent, 'machineId' | 'examSessionId' | 'bindingEpoch'>) {
  return card.machineId === event.machineId && card.examSessionId === event.examSessionId
    && (card.bindingEpoch == null || card.bindingEpoch === event.bindingEpoch);
}

function applyCardEvent(page: VigilStudentListResponse | null, msg: CardEvent) {
  return updateStudentCard(page, (card) => matchesBinding(card, msg) && card.status !== 'ended', (card) => {
    if (msg.type === 'student_status_update') {
      if (card.lastHeartbeat && msg.lastHeartbeat && card.lastHeartbeat > msg.lastHeartbeat) return card;
      return {
        ...card, status: msg.status, lastHeartbeat: msg.lastHeartbeat ?? card.lastHeartbeat,
        eventCount: msg.eventCount ?? card.eventCount,
        lockedAt: msg.status === 'locked' ? msg.lockedAt ?? card.lockedAt : null,
        lockedBy: msg.status === 'locked' ? msg.lockedBy ?? card.lockedBy : null,
      };
    }
    if (msg.type === 'screenshot_added') {
      if (card.recentScreenshotAt && Date.parse(card.recentScreenshotAt) > Date.parse(msg.ts)) return card;
      return { ...card, recentScreenshotUrl: msg.thumbUrl || card.recentScreenshotUrl, recentScreenshotAt: msg.ts };
    }
    return { ...card, streamState: { ...card.streamState, [msg.streamType]: msg.status } };
  });
}

function recordCardEvent(buffer: Map<string, CardEvent>, event: CardEvent) {
  const key = JSON.stringify([event.machineId, event.type, event.type === 'stream_status_change' ? event.streamType : '']);
  const previous = buffer.get(key);
  const same = previous?.examSessionId === event.examSessionId && previous?.bindingEpoch === event.bindingEpoch;
  if (same && previous?.type === 'screenshot_added' && event.type === 'screenshot_added'
    && Date.parse(previous.ts) > Date.parse(event.ts)) return;
  const merge = same && previous?.type === 'student_status_update' && event.type === 'student_status_update';
  if (merge && previous.lastHeartbeat && event.lastHeartbeat && previous.lastHeartbeat > event.lastHeartbeat) return;
  buffer.set(key, merge ? {
    ...previous, ...event, eventCount: event.eventCount ?? previous.eventCount,
    lastHeartbeat: event.lastHeartbeat ?? previous.lastHeartbeat,
  } : event);
}

function selectedBinding(card: VigilStudentCardData) {
  return JSON.stringify([card.examSessionId, card.machineId, card.bindingEpoch, card.uid]);
}

// A query change still aborts the old effect. Invalidation of the same query
// requests one trailing read without discarding its in-flight snapshot.
function useReadRefresh() {
  const [version, setVersion] = useState(0);
  const active = useRef<{ signal: AbortSignal; dirty: boolean } | null>(null);
  const invalidate = useCallback(() => {
    if (active.current && !active.current.signal.aborted) active.current.dirty = true;
    else setVersion((v) => v + 1);
  }, []);
  const begin = useCallback((signal: AbortSignal) => {
    const read = { signal, dirty: false };
    active.current = read;
    return () => {
      if (active.current !== read) return;
      active.current = null;
      if (!signal.aborted && read.dirty) setVersion((v) => v + 1);
    };
  }, []);
  return { version, begin, invalidate };
}

export function AdminVigilExamDetailPage() {
  const bs = useBootstrap();
  const examId = isRecord(bs.page.data) ? normalizeContestId(bs.page.data.examId) : '';
  return <ContestMonitor key={JSON.stringify([bs.domain?.id, bs.user.id, examId])} />;
}

function ContestMonitor() {
  useLayoutEffect(() => invalidateVigilTokenCache, []);
  const bs = useBootstrap();
  const pageData = isRecord(bs.page.data) ? bs.page.data : null;
  const examId = normalizeContestId(pageData?.examId);
  const examTitle = typeof pageData?.examTitle === 'string' ? pageData.examTitle : null;
  // Contest config — needed for live-player URL + record-enabled UI gates.
  // Hydro injects this via page.data; the student list carries the same field
  // as a fallback for older OJ pages that did not expose it yet.
  const pageRecordEnabled: unknown = pageData?.recordEnabled;

  // ─── Toolbar state (URL-aware so refresh keeps the user's filter) ───
  const initialUrl = useMemo(() => new URL(window.location.href), []);
  const [page, setPage] = useState(() => Math.max(1, Number(initialUrl.searchParams.get('page')) || 1));
  const [pageInput, setPageInput] = useState(String(page));
  const pageRef = useRef(page);
  const showStudentPage = (next: number) => {
    const clamped = Math.max(1, next);
    pageRef.current = clamped;
    setPage(clamped);
    setPageInput(String(clamped));
  };
  const resetStudentPage = () => showStudentPage(1);
  const [query, setQuery] = useState(initialUrl.searchParams.get('q') || '');
  const [queryDebounced, setQueryDebounced] = useState(query);
  const [statusFilter, setStatusFilter] = useState<Set<StatusFilter>>(() => {
    const raw = initialUrl.searchParams.get('status') || '';
    return new Set(raw.split(',').filter(Boolean) as VigilStudentStatus[]);
  });
  const [sortKey, setSortKey] = useState<SortKey>(() => parseVigilSortKey(initialUrl.searchParams.get('sort')));
  const [secondary, setSecondary] = useState<SecondaryView | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [wallOpen, setWallOpen] = useState(false);
  const [groupMessageOpen, setGroupMessageOpen] = useState(false);
  const { sendCommand } = useProctorCommands({ contestId: examId });
  const [recordingDeleteScope, setRecordingDeleteScope] = useState<RecordingDeleteScope | null>(null);

  // Debounce search input — typing 张三 shouldn't fire 2 requests.
  useEffect(() => {
    const t = setTimeout(() => setQueryDebounced(query), 250);
    return () => clearTimeout(t);
  }, [query]);

  // Push state to the URL so 刷新 / 分享链接 都保持过滤条件.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (page > 1) url.searchParams.set('page', String(page));
    else url.searchParams.delete('page');
    if (queryDebounced) url.searchParams.set('q', queryDebounced);
    else url.searchParams.delete('q');
    if (statusFilter.size) url.searchParams.set('status', Array.from(statusFilter).join(','));
    else url.searchParams.delete('status');
    if (sortKey !== 'student_id') url.searchParams.set('sort', sortKey);
    else url.searchParams.delete('sort');
    window.history.replaceState(null, '', url.toString());
  }, [page, queryDebounced, statusFilter, sortKey]);

  // ─── Student list (server-side paged) ───
  const [studentRespEntry, setStudentRespEntry] = useState<{ examId: string; resp: VigilStudentListResponse } | null>(null);
  const studentResp = studentRespEntry?.examId === examId ? studentRespEntry.resp : null;
  const setStudentResp = useCallback((
    updater: VigilStudentListResponse | null | ((prev: VigilStudentListResponse | null) => VigilStudentListResponse | null),
  ) => {
    setStudentRespEntry((entry) => {
      const prev = entry?.examId === examId ? entry.resp : null;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      return next ? { examId, resp: next } : null;
    });
  }, [examId]);
  const [selection, setSelection] = useState<{ sessionId: string; binding: string; view: 'detail' | 'live' } | null>(null);
  const [studentsLoading, setStudentsLoading] = useState(true);
  const [studentErr, setStudentErr] = useState<string | null>(null);
  const [offlineErr, setOfflineErr] = useState<VigilOfflineError | null>(null);
  const { version: listVersion, begin: beginList, invalidate: invalidateList } = useReadRefresh();
  const { version: controlVersion, begin: beginControls, invalidate: invalidateControls } = useReadRefresh();
  const refreshStudents = useCallback(() => {
    invalidateList();
    invalidateControls();
  }, [invalidateList, invalidateControls]);
  const [controlMeta, setControlMeta] = useState<Pick<
    VigilExamStudentControlsResponse,
    'contestDomainId' | 'contestType' | 'canManageExamAnswers' | 'examControlSupported' | 'canApproveOpenException' | 'canAdjustClientPerformance'
  > | null>(null);
  const [controlMetaError, setControlMetaError] = useState<string | null>(null);
  const cachedProjectionsRef = useRef<Record<string, StudentControlProjectionPatch>>({});
  const liveDuringRead = useRef<Map<string, CardEvent> | null>(null);
  const recentSwitchOutRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    cachedProjectionsRef.current = {};
    recentSwitchOutRef.current.clear();
    setControlMeta(null);
    setControlMetaError(null);
    setSelection(null);
  }, [examId]);

  useEffect(() => {
    if (!examId) {
      setStudentResp(null);
      setStudentsLoading(false);
      setOfflineErr(null);
      setStudentErr(null);
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const finish = beginList(signal);
    const events = new Map<string, CardEvent>();
    liveDuringRead.current = events;
    setStudentsLoading(true);
    setOfflineErr(null);
    setStudentErr(null);
    listContestStudents(
      examId,
      {
        page,
        pageSize: PAGE_SIZE,
        q: queryDebounced || undefined,
        status: statusFilter.size ? Array.from(statusFilter).join(',') : undefined,
        sort: sortKey,
      },
      { signal },
    )
      .then((resp) => {
        if (signal.aborted) return;
        liveDuringRead.current = null;
        const received = [...events.values()];
        setStudentResp((prev) => {
          let next = mergeMonotonicStudentListResponse(resp, prev, cachedProjectionsRef.current);
          for (const event of received) next = applyCardEvent(next, event) ?? next;
          return next;
        });
        setSelection((current) => current && resp.items.some((s) => selectedBinding(s) === current.binding) ? current : null);
        setStudentsLoading(false);
      })
      .catch((e: unknown) => {
        if (signal.aborted || isAbortError(e)) return;
        liveDuringRead.current = null;
        if (e instanceof VigilOfflineError) setOfflineErr(e);
        else setStudentErr(e instanceof Error && e.message ? e.message : '加载学生列表失败');
        setStudentsLoading(false);
      }).finally(finish);
    return () => {
      controller.abort();
    };
  }, [examId, page, queryDebounced, statusFilter, sortKey, listVersion, beginList, setStudentResp]);

  // Refresh the rolling anomaly window even when no new events arrive.
  useEffect(() => {
    if (!examId) return undefined;
    const id = setInterval(refreshStudents, 30000);
    return () => clearInterval(id);
  }, [examId, refreshStudents]);

  const counters = studentResp?.counters;
  const totalPages = studentResp ? Math.max(1, Math.ceil(studentResp.total / PAGE_SIZE)) : 1;
  const students = studentResp?.items || [];
  const recordEnabled = typeof pageRecordEnabled === 'boolean' ? pageRecordEnabled : students.some((s) => s.recordEnabled === true);

  // ─── Selected student (drawer / quick live-player from double-click) ──
  const selectedStudent = selection && students.find((s) => selectedBinding(s) === selection.binding);
  // newEventVersion bumps every time a WS event_added matches the open drawer
  // — the drawer keys its event-list reload off this.
  const [newEventVersion, setNewEventVersion] = useState(0);
  const [overload, setOverload] = useState<{
    examId: string;
    machines: { machineId: string; examSessionId: string; bindingEpoch: number }[];
  } | null>(null);

  const refreshChangedStudent = useCallback(() => {
    setSelection(null);
    toast.error('考生绑定已变更，请在更新后的名单中重新选择。');
    refreshStudents();
  }, [refreshStudents]);

  const closeStudent = useCallback((open: boolean) => {
    if (!open) setSelection(null);
  }, []);

  // ─── WS subscription: stream status / screenshot / event / command_result ──
  const showApprovals = secondary === 'approvals';
  const approvalsQ = useVigilData(
    (signal) => fetchApprovals(examId, showApprovals, { signal }),
    [examId, showApprovals],
    Boolean(examId),
  );
  // Build the current subscription target list — what's on screen *now*.
  // Memo'd on the *joined* string so per-message WS deltas that rewrite
  // studentResp.items in-place don't thrash the subscription effect.
  const machineIdsKey = students.map((s) => s.machineId).join(',');
  const machineIdsOnPage = useMemo(() => (machineIdsKey ? machineIdsKey.split(',') : []), [machineIdsKey]);
  const studentUidsKey = useMemo(() => {
    const uids = new Set<number>();
    for (const item of students) {
      if (typeof item.uid === 'number' && Number.isSafeInteger(item.uid) && item.uid > 0) {
        uids.add(item.uid);
      }
    }
    return Array.from(uids).sort((a, b) => a - b).join(',');
  }, [students]);

  const needMetaForSessions = !studentUidsKey && secondary === 'sessions' && controlMeta === null;

  // Fetch OJ-authoritative student control projections for visible UIDs and merge monotonically.
  useEffect(() => {
    if (!examId || (!studentUidsKey && !needMetaForSessions)) return undefined;
    const uids = studentUidsKey
      ? studentUidsKey.split(',').map((raw) => Number(raw)).filter((n) => Number.isSafeInteger(n) && n > 0)
      : [];
    if (uids.length === 0 && !needMetaForSessions) return undefined;
    const controller = new AbortController();
    const finish = beginControls(controller.signal);
    void Promise.resolve(fetchVigilExamStudentControls(examId, uids, { signal: controller.signal }))
      .then((resp) => {
        if (controller.signal.aborted || !resp) return;
        setControlMeta({
          contestDomainId: resp.contestDomainId,
          contestType: resp.contestType,
          canManageExamAnswers: resp.canManageExamAnswers,
          examControlSupported: resp.examControlSupported,
          canApproveOpenException: resp.canApproveOpenException,
          canAdjustClientPerformance: resp.canAdjustClientPerformance,
        });
        setControlMetaError(null);
        for (const uidKey of Object.keys(resp.byUid)) {
          const proj = resp.byUid[uidKey];
          if (!proj) continue;
          const prevProj = cachedProjectionsRef.current[uidKey];
          if (!prevProj || proj.controlVersion >= prevProj.controlVersion) {
            cachedProjectionsRef.current[uidKey] = proj;
          }
        }
        setStudentResp((prev) => {
          if (!prev) return prev;
          let changed = false;
          const items = prev.items.map((card) => {
            if (card.uid == null) return card;
            const proj = resp.byUid[String(card.uid)];
            if (!proj) return card;
            const next = applyStudentControlProjectionToCard(card, proj);
            if (next !== card) changed = true;
            return next;
          });
          return changed ? { ...prev, items } : prev;
        });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || isAbortError(cause)) return;
        setControlMeta(null);
        setControlMetaError(cause instanceof Error && cause.message ? cause.message : '无法加载 OJ 作答控制信息，请刷新后重试。');
      }).finally(finish);
    return () => {
      controller.abort();
    };
  }, [examId, controlVersion, beginControls, setStudentResp, studentUidsKey, needMetaForSessions]);

  const [liveDialogSubstate, setLiveDialogSubstate] = useState<{ binding: string; lockOpen: boolean; messageOpen: boolean } | null>(null);
  const liveBinding = selection?.view === 'live' && selectedStudent && selectedStudent.status !== 'ended'
    ? selection.binding
    : null;
  const liveLockOpen = Boolean(liveBinding && liveDialogSubstate?.binding === liveBinding && liveDialogSubstate.lockOpen);
  const liveMessageOpen = Boolean(liveBinding && liveDialogSubstate?.binding === liveBinding && liveDialogSubstate.messageOpen);
  const setLiveLockOpen = useCallback((open: boolean) => {
    setLiveDialogSubstate((prev) => {
      if (!liveBinding) return null;
      return {
        binding: liveBinding,
        lockOpen: open,
        messageOpen: prev?.binding === liveBinding ? prev.messageOpen : false,
      };
    });
  }, [liveBinding]);
  const setLiveMessageOpen = useCallback((open: boolean) => {
    setLiveDialogSubstate((prev) => {
      if (!liveBinding) return null;
      return {
        binding: liveBinding,
        lockOpen: prev?.binding === liveBinding ? prev.lockOpen : false,
        messageOpen: open,
      };
    });
  }, [liveBinding]);

  const handleLiveImmediate = useCallback((command: 'capture_screenshot' | 'unlock_screen') => {
    if (!selectedStudent || selectedStudent.status === 'ended') return;
    void sendCommand({
      ...proctorTarget(selectedStudent),
      command,
      payload: command === 'capture_screenshot' ? { reason_tag: 'command' } : undefined,
    }).catch((error: unknown) => {
      console.error('[vigil] 学生端命令发送失败', {
        contestId: examId,
        command,
        sessionId: selectedStudent.examSessionId,
        reason: error instanceof Error ? error.name : 'unknown',
      });
    });
  }, [examId, selectedStudent, sendCommand]);

  const handleLiveLock = useCallback(async (reason: string) => {
    if (!selectedStudent || selectedStudent.status === 'ended') return;
    await sendCommand({
      ...proctorTarget(selectedStudent),
      command: 'lock_screen',
      payload: { message: '请等待监考老师指示' },
      reason: reason || undefined,
    });
  }, [selectedStudent, sendCommand]);

  const handleControlStateSynced = useCallback((snapshot: StudentControlSnapshot) => {
    const key = String(snapshot.uid);
    const prevCached = cachedProjectionsRef.current[key];
    const patch: StudentControlProjectionPatch = {
      uid: snapshot.uid,
      effectiveDeadlineAt: snapshot.timeSnapshot.effectiveDeadline,
      baseDeadlineAt: snapshot.timeSnapshot.baseDeadline,
      paused: snapshot.paused,
      controlVersion: snapshot.controlVersion,
      roundNo: snapshot.roundNo,
      closeReason: snapshot.closeReason,
      seatLabel: prevCached?.seatLabel ?? null,
      classroomName: prevCached?.classroomName ?? null,
      vigilSync: snapshot.vigilSync,
    };
    if (!prevCached || patch.controlVersion >= prevCached.controlVersion) {
      cachedProjectionsRef.current[key] = patch;
    }
    setStudentResp((prev) => {
      if (!prev) return prev;
      let changed = false;
      const items = prev.items.map((card) => {
        if (card.uid !== snapshot.uid) return card;
        const next = applyStudentControlProjectionToCard(card, patch);
        if (next !== card) changed = true;
        return next;
      });
      return changed ? { ...prev, items } : prev;
    });
  }, [setStudentResp]);

  // Coalesce a burst into one trailing refresh so its last event is included.
  const lastReloadAtRef = useRef(0);
  const reloadTimer = useRef<number | null>(null);
  const lastApprovalsReloadAtRef = useRef(-APPROVALS_COALESCE_MS);
  const approvalsReloadTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current);
    if (approvalsReloadTimer.current !== null) window.clearTimeout(approvalsReloadTimer.current);
  }, []);
  function queueStudentsReload() {
    if (reloadTimer.current !== null) return;
    const wait = Math.max(0, 1500 - (Date.now() - lastReloadAtRef.current));
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = null;
      lastReloadAtRef.current = Date.now();
      refreshStudents();
    }, wait);
  }
  function queueApprovalsReload() {
    const elapsed = Date.now() - lastApprovalsReloadAtRef.current;
    if (elapsed >= APPROVALS_COALESCE_MS) {
      if (approvalsReloadTimer.current !== null) {
        window.clearTimeout(approvalsReloadTimer.current);
        approvalsReloadTimer.current = null;
      }
      lastApprovalsReloadAtRef.current = Date.now();
      approvalsQ.retry();
      return;
    }
    if (approvalsReloadTimer.current !== null) return;
    const wait = APPROVALS_COALESCE_MS - elapsed;
    approvalsReloadTimer.current = window.setTimeout(() => {
      approvalsReloadTimer.current = null;
      lastApprovalsReloadAtRef.current = Date.now();
      approvalsQ.retry();
    }, wait);
  }

  function handleWsMessage(msg: VigilEventMessage) {
    if (!examId) return;
    const networkUpdate = parseVigilNetworkWindowUpdate(msg);
    if (networkUpdate) {
      if (networkUpdate.contestId !== examId) return;
      setStudentResp((prev) => {
        if (!prev) return prev;
        let changed = false;
        const items = prev.items.map((card) => {
          const next = applyNetworkWindowUpdateToCard(card, networkUpdate);
          if (next !== card) changed = true;
          return next;
        });
        return changed ? { ...prev, items } : prev;
      });
      if (networkUpdate.isAlert) {
        const machineShort = networkUpdate.endpointId.slice(0, 8);
        if (networkUpdate.executionStatus === 'capability_not_supported') {
          toast.error(`终端 ${machineShort} 客户端版本不支持单机网络锁调整，请及时核查。`);
        } else if (networkUpdate.executionStatus === 'awaiting_release') {
          toast.info(`旧终端 ${machineShort} 当前离线，已标记为等待解除。`);
        } else {
          toast.error(`终端 ${machineShort} 单机网络锁执行未确认，系统将自动重试。`);
        }
      }
      return;
    }
    const controlUpdate = parseVigilStudentControlUpdate(msg);
    if (controlUpdate) {
      if (controlUpdate.contestId !== examId) return;
      const uidKey = String(controlUpdate.uid);
      const prevCached = cachedProjectionsRef.current[uidKey];
      if (!prevCached || controlUpdate.controlVersion >= prevCached.controlVersion) {
        const sameVersion = prevCached !== undefined && controlUpdate.controlVersion === prevCached.controlVersion;
        const syncStatus = controlUpdate.deadlineSyncStatus
          ?? (sameVersion ? prevCached.vigilSync?.syncStatus ?? null : null);
        const nextVigilSync = syncStatus
          ? {
            ...(sameVersion && prevCached.vigilSync ? prevCached.vigilSync : {}),
            syncStatus,
            expectedControlVersion: controlUpdate.expectedControlVersion ?? controlUpdate.controlVersion,
            sessionId: controlUpdate.examSessionId ?? (sameVersion ? prevCached.vigilSync?.sessionId ?? null : null),
            machineId: controlUpdate.machineId ?? (sameVersion ? prevCached.vigilSync?.machineId ?? null : null),
            clientConfirmed: controlUpdate.clientConfirmed === true || (sameVersion && prevCached.vigilSync?.clientConfirmed === true),
            errorReason: controlUpdate.deadlineSyncError,
          }
          : (sameVersion ? prevCached.vigilSync ?? null : null);
        cachedProjectionsRef.current[uidKey] = {
          uid: controlUpdate.uid,
          effectiveDeadlineAt: controlUpdate.personalEndAt,
          baseDeadlineAt: controlUpdate.baseEndAt ?? prevCached?.baseDeadlineAt ?? null,
          paused: controlUpdate.answerPaused,
          controlVersion: controlUpdate.controlVersion,
          roundNo: controlUpdate.roundNo !== null ? controlUpdate.roundNo : (prevCached?.roundNo ?? null),
          closeReason: controlUpdate.roundCloseReason,
          seatLabel: controlUpdate.seatLabel ?? prevCached?.seatLabel ?? null,
          classroomName: prevCached?.classroomName ?? null,
          vigilSync: nextVigilSync,
        };
      }
      setStudentResp((prev) => {
        if (!prev) return prev;
        let changed = false;
        const items = prev.items.map((card) => {
          const next = applyStudentControlUpdateToCard(card, controlUpdate);
          if (next !== card) changed = true;
          return next;
        });
        return changed ? { ...prev, items } : prev;
      });
      return;
    }
    if (msg.type === 'command_result') {
      if (msg.contestId === examId) notifyCommandResult(msg);
      return;
    }
    if (msg.type === 'approval_request' || msg.type === 'approval_resolved') {
      const msgContestId = approvalMessageContestId(msg);
      if (msgContestId !== examId) return;
      queueApprovalsReload();
      if (msg.type === 'approval_resolved') queueStudentsReload();
      return;
    }
    const sessionEvent = parseSessionLifecycleMessage(msg);
    if (sessionEvent) {
      const matchesCurrentExam = sessionEvent.contestId === examId;
      const switchedOutOfCurrentExam = isSessionSwitchedOutOfExam(sessionEvent, examId, students);
      if (!matchesCurrentExam && !switchedOutOfCurrentExam) return;

      if (switchedOutOfCurrentExam) {
        const targetContestId = getSwitchOutTargetContestId(sessionEvent, examId);
        const dedupActor = sessionEvent.sessionId || sessionEvent.machineId;
        if (dedupActor) {
          const now = Date.now();
          for (const [key, seenAt] of recentSwitchOutRef.current) {
            if (now - seenAt >= SWITCH_OUT_DEDUP_MS) recentSwitchOutRef.current.delete(key);
          }
          const dedupKey = `${examId}\0${dedupActor}\0${targetContestId}`;
          const prevSeenAt = recentSwitchOutRef.current.get(dedupKey);
          if (prevSeenAt !== undefined && now - prevSeenAt < SWITCH_OUT_DEDUP_MS) {
            return;
          }
          recentSwitchOutRef.current.set(dedupKey, now);
        }
        if (selection && sessionEvent.sessionId && selection.sessionId === sessionEvent.sessionId) {
          setSelection(null);
          toast.info(
            targetContestId
              ? '该考生已切换至其他考试场次，已关闭当前详情。'
              : '该考生已离开当前考试场次，已关闭当前详情。',
          );
        } else if (
          selection
          && sessionEvent.machineId
          && selectedStudent?.machineId === sessionEvent.machineId
        ) {
          setSelection(null);
          toast.error('目标机位会话已变更，已关闭原考生详情，请重新核对目标考生与机位。');
        }
        queueStudentsReload();
        return;
      }

      if (sessionEvent.type === 'session_opened') {
        const reentryActors = new Set<string>();
        if (sessionEvent.sessionId) reentryActors.add(sessionEvent.sessionId);
        if (sessionEvent.machineId) reentryActors.add(sessionEvent.machineId);
        if (reentryActors.size > 0) {
          for (const key of recentSwitchOutRef.current.keys()) {
            const parts = key.split('\0');
            if (parts[0] === examId && parts[1] && reentryActors.has(parts[1])) {
              recentSwitchOutRef.current.delete(key);
            }
          }
        }
      }

      const sameMachine = Boolean(
        sessionEvent.machineId && selectedStudent?.machineId === sessionEvent.machineId,
      );
      const sessionChanged = Boolean(
        sessionEvent.sessionId && selection?.sessionId !== sessionEvent.sessionId,
      );
      const studentChanged = Boolean(
        selectedStudent?.uid != null
        && sessionEvent.ojUserId !== null
        && selectedStudent.uid !== sessionEvent.ojUserId,
      );
      if (
        (sessionEvent.type === 'session_opened' || sessionEvent.type === 'session_transferred')
        && sameMachine
        && (sessionChanged || studentChanged)
      ) {
        setSelection(null);
        toast.error('目标机位会话已变更，已关闭原考生详情，请重新核对目标考生与机位。');
      }
      queueStudentsReload();
      return;
    }
    if (!('contestId' in msg) || normalizeContestId(msg.contestId) !== examId) return;

    if (msg.type === 'student_status_update' || msg.type === 'screenshot_added' || msg.type === 'stream_status_change') {
      const card = students.find((item) => item.machineId === msg.machineId);
      if (!card || !msg.examSessionId || (card.bindingEpoch != null && msg.bindingEpoch == null)) {
        queueStudentsReload();
        return;
      }
      if (!matchesBinding(card, msg)) {
        if (card.status === 'ended' || (card.examSessionId === msg.examSessionId
          && (msg.bindingEpoch ?? 0) > (card.bindingEpoch ?? 0))) queueStudentsReload();
        return;
      }
      if (liveDuringRead.current) recordCardEvent(liveDuringRead.current, msg);
      if (msg.type === 'student_status_update' && (statusFilter.size || sortKey === 'status_priority')) queueStudentsReload();
      setStudentResp((prev) => applyCardEvent(prev, msg));
    } else if (msg.type === 'event_added') {
      if (msg.eventType === 'performance.overloaded' && msg.examSessionId && msg.bindingEpoch) {
        const card = students.find((item) => item.machineId === msg.machineId);
        if (!card || (card.status !== 'ended' && matchesBinding(card, msg))) {
          const target = { machineId: msg.machineId, examSessionId: msg.examSessionId, bindingEpoch: msg.bindingEpoch };
          setOverload((previous) => ({
            examId,
            machines: [target, ...(previous?.examId === examId
              ? previous.machines.filter((item) => item.machineId !== msg.machineId).slice(0, 4) : [])],
          }));
        }
      }
      if (selectedStudent?.machineId === msg.machineId) setNewEventVersion((v) => v + 1);
      if (isVigilAnomalySeverity(msg.severity)) queueStudentsReload();
    }
  }

  const { subscribeContest } = useVigilSocket({
    enabled: Boolean(examId),
    contestId: examId,
    onMessage: handleWsMessage,
    onResync: () => {
      queueStudentsReload();
      queueApprovalsReload();
    },
    onReconnect: () => {
      if (!examId) return;
      refreshStudents();
      approvalsQ.retry();
    },
  });

  // The currently rendered cards can still belong to the previous page during a fetch.
  const displayedPage = studentResp?.page ?? page;
  useEffect(() => {
    if (!examId) {
      subscribeContest(null);
      return;
    }
    subscribeContest({ contestId: examId, page: displayedPage, pageSize: PAGE_SIZE, machineIds: machineIdsOnPage });
  }, [examId, displayedPage, machineIdsOnPage, subscribeContest]);

  const offline = offlineErr;

  const examApprovals = useMemo(
    () => (examId ? (approvalsQ.data || []).filter((a) => normalizeContestId(a.oj_contest_id) === examId) : []),
    [approvalsQ.data, examId],
  );
  const pendingCount = examApprovals.filter((a) => isPendingApprovalStatus(a.status)).length;
  const sessionsQ = useVigilData(
    (signal) => fetchExamSessions(examId, { signal }),
    [examId],
    Boolean(examId) && secondary === 'sessions',
  );
  const recordingsQ = useVigilData(
    (signal) => listContestRecordings(examId, { signal }),
    [examId],
    Boolean(examId) && secondary === 'recordings',
  );
  const onSessionChanged = () => {
    sessionsQ.retry();
    approvalsQ.retry();
    refreshStudents();
  };
  const retryStudents = () => refreshStudents();
  const loadAlerts = overload?.examId === examId ? overload.machines.filter((target) => {
    const card = students.find((item) => item.machineId === target.machineId);
    return !card || (card.status !== 'ended' && matchesBinding(card, target));
  }) : [];

  return (
    <AdminPage
      title={`反作弊 · ${examTitle || examId || '未指定考试'}`}
      requiredPriv={PRIV.PRIV_EDIT_SYSTEM}
      hideSidebar
      description={examTitle ? <span className="font-mono text-2xs text-fg-subtle">{examId}</span> : undefined}
      actions={
        <div className="flex items-center gap-2">
          <MediaNodeBadge />
          <Button variant="ghost" asChild>
            <a href="/admin/vigil">返回总览</a>
          </Button>
        </div>
      }
    >
      {offline && <OfflineBanner err={offline} onRetry={retryStudents} />}
      {loadAlerts.length > 0 && (
        <Alert
          tone="warning"
          title="设备负载提醒"
          onDismiss={() => setOverload(null)}
          action={controlMeta?.canAdjustClientPerformance && controlMeta.contestDomainId
            ? loadAlerts.map(({ machineId, examSessionId, bindingEpoch }) => (
              <TeacherDevices
                key={JSON.stringify([examId, machineId, examSessionId, bindingEpoch])}
                actionLabel={`查看 ${machineId} 并预览降档`}
                domainId={controlMeta.contestDomainId ?? undefined}
                tid={examId}
                machineId={machineId}
                expectedSessionId={examSessionId}
                bindingEpoch={bindingEpoch} />
            )) : null}>
          {loadAlerts.map((item) => item.machineId).join('、')} 开启自动保护后仍持续过载。请核对该机的实效，按需选择低配机档位并确认调整。
        </Alert>
      )}

      <Panel>
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="已连接" value={studentResp ? (counters?.online ?? 0) + (counters?.locked ?? 0) : '—'} />
          <Stat label="异常" value={studentResp ? attentionCount(counters?.anomaly ?? 0, 'text-warning-fg') : '—'} />
          <Stat label="离线" value={studentResp ? attentionCount(counters?.offline ?? 0, 'text-danger-fg') : '—'} />
          <Stat label="已结束" value={studentResp ? (counters?.ended ?? 0) : '—'} />
          <Stat label="待审批" value={approvalsQ.data ? attentionCount(pendingCount, 'text-warning-fg') : '—'} />
          <Stat label="总人数" value={studentResp ? (counters?.total ?? 0) : '—'} />
        </div>
      </Panel>

      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-fg-subtle">状态</span>
          {ALL_STATUSES.map((st) => (
            <label
              key={st}
              className={cn(
                'flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs transition-colors duration-(--dur-1) ease-(--ease-out)',
                statusFilter.has(st) ? 'border-brand bg-brand-soft text-brand-fg' : 'border-line-strong text-fg-subtle hover:bg-surface-hover',
              )}
            >
              <Checkbox
                size="sm"
                checked={statusFilter.has(st)}
                onCheckedChange={(c) => {
                  setStatusFilter((prev) => {
                    const next = new Set(prev);
                    if (c) next.add(st);
                    else next.delete(st);
                    return next;
                  });
                  resetStudentPage();
                }}
              />
              {statusBadgeLabel(st)}
            </label>
          ))}
        </div>

        <div className="w-full min-w-0 sm:w-72">
          <SearchInput
            size="sm"
            placeholder="搜索学号 / 姓名"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              resetStudentPage();
            }}
          />
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs text-fg-subtle">排序</span>
          <SimpleSelect
            size="sm"
            className="w-40"
            value={sortKey}
            onValueChange={(v) => {
              setSortKey(v as SortKey);
              resetStudentPage();
            }}
            options={[
              { value: 'status_priority', label: '状态优先' },
              { value: 'student_id', label: '学号' },
              { value: 'name', label: '姓名' },
              { value: 'exam_time', label: '已考时长' },
              { value: 'event_count', label: '异常数' },
            ]}
          />
        </div>

        <SimpleSelect
          key={secondary ?? 'none'}
          size="sm"
          className="w-32"
          value={secondary ?? undefined}
          onValueChange={(v) => {
            setSecondary(v ? (v as SecondaryView) : null);
          }}
          placeholder="更多视图"
          ariaLabel="更多视图"
          options={[
            ...(secondary ? [{ value: '', label: '关闭辅助视图' }] : []),
            { value: 'sessions', label: '会话表' },
            { value: 'approvals', label: '审批表' },
            { value: 'events', label: '事件表' },
            { value: 'recordings', label: '录像' },
          ]}
        />

        {pageData?.liveEnabled === true && (
          <Button size="sm" variant="secondary" onClick={() => setWallOpen(true)}>视频墙</Button>
        )}
        <Button size="sm" variant="secondary" className="ml-auto" onClick={() => setHistoryOpen(true)}>通知回执</Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!studentResp?.audienceCounts || Boolean(offline || studentErr)}
          onClick={() => setGroupMessageOpen(true)}
        >
          <Megaphone />
          全员消息
        </Button>
      </div>

      {studentErr ? (
        <Alert
          tone="danger"
          title={`学生列表加载失败：${studentErr}`}
          action={<Button size="sm" variant="secondary" onClick={retryStudents}>重试</Button>}
        />
      ) : null}
      {secondary !== 'approvals' && approvalsQ.offlineErr ? <OfflineBanner err={approvalsQ.offlineErr} onRetry={approvalsQ.retry} /> : null}
      {secondary !== 'approvals' && approvalsQ.err ? (
        <Alert
          tone="danger"
          title={`审批列表加载失败：${approvalsQ.err}`}
          action={<Button size="sm" variant="secondary" onClick={approvalsQ.retry}>重试</Button>}
        />
      ) : null}
      {!examId ? (
        <Panel>
          <EmptyState
            icon={<Users />}
            title="未指定有效的考试场次，请返回总览重新选择。"
          />
        </Panel>
      ) : studentsLoading && !studentResp ? (
        <CardWallSkeleton />
      ) : (offline || studentErr) && !studentResp ? null : !students.length ? (
        <Panel>
          <EmptyState
            icon={<Users />}
            title={queryDebounced || statusFilter.size ? '没有匹配当前筛选条件的学生。' : '此比赛暂无学生客户端会话接入。'}
          />
        </Panel>
      ) : (
        <div className={CARD_WALL_GRID_CLASS}>
          {students.map((s) => (
            <div key={s.machineId} className="w-full min-w-0 [&>button]:w-full [&>button]:min-w-0">
              <StudentCard
                student={s}
                onClick={() => setSelection({ sessionId: s.examSessionId, binding: selectedBinding(s), view: 'detail' })}
                onDoubleClick={() => {
                  if (s.status !== 'ended') setSelection({ sessionId: s.examSessionId, binding: selectedBinding(s), view: 'live' });
                }}
              />
            </div>
          ))}
        </div>
      )}

      {studentResp && totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={page <= 1}
            onClick={() => showStudentPage(pageRef.current - 1)}
          >
            <ChevronLeft />
            上一页
          </Button>
          <span className="text-xs text-fg-subtle">
            第
            <Input
              type="number"
              size="sm"
              min={1}
              max={totalPages}
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={() => {
                showStudentPage(Math.min(totalPages, Number(pageInput) || 1));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.currentTarget.blur();
                }
              }}
              className="mx-1.5 inline-block w-20 text-center"
            />
            / {totalPages}
            <span className="ml-2 text-fg-subtle tabular">（{studentResp.total} 学生）</span>
          </span>
          <Button
            size="sm"
            variant="secondary"
            disabled={page >= totalPages}
            onClick={() => showStudentPage(Math.min(totalPages, pageRef.current + 1))}
          >
            下一页
            <ChevronRight />
          </Button>
        </div>
      )}

      {secondary && (
        <Panel
          flush
          title={
            secondary === 'sessions' ? '会话表'
              : secondary === 'approvals' ? '审批表'
                : secondary === 'events' ? '事件表'
                  : '录像'
          }
          actions={(
            <>
              {secondary === 'recordings' ? (
                <Button size="sm" variant="danger-soft" onClick={() => setRecordingDeleteScope({ cid: examId })}>
                  <Trash2 />删除整场录像
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={() => setSecondary(null)}>
                <XCircle /> 关闭
              </Button>
            </>
          )}
        >
          {secondary === 'sessions' && (
            <VigilQueryBody
              query={sessionsQ}
              failureTitle="会话加载失败"
              skeletonRows={5}
              skeletonCols={6}
              isEmpty={!sessionsQ.data?.length}
              emptyMessage="此考试暂无会话。"
              emptyIcon={Layers}
            >
              <SessionsTable
                sessions={sessionsQ.data ?? []}
                proctorOjUserId={bs.user.id}
                examControlSupported={controlMeta?.examControlSupported}
                onChanged={onSessionChanged}
              />
            </VigilQueryBody>
          )}
          {secondary === 'approvals' && (
            <VigilQueryBody
              query={approvalsQ}
              failureTitle="审批列表加载失败"
              skeletonRows={4}
              skeletonCols={6}
              isEmpty={examApprovals.length === 0}
              emptyMessage="此考试暂无审批请求。"
              emptyIcon={Inbox}
            >
              <ApprovalsTable approvals={examApprovals} onChanged={approvalsQ.retry} />
            </VigilQueryBody>
          )}
          {secondary === 'events' && <ContestEvents key={examId} examId={examId} />}
          {secondary === 'recordings' && (
            <VigilQueryBody
              query={recordingsQ}
              failureTitle="录像加载失败"
              skeletonRows={5}
              skeletonCols={5}
              isEmpty={!recordingsQ.data?.length}
              emptyMessage="此比赛暂无录像。"
              emptyIcon={Film}
            >
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>机器</TableHead>
                    <TableHead>类型</TableHead>
                    <TableHead>开始时间</TableHead>
                    <TableHead className="text-right">大小</TableHead>
                    <TableHead className="w-48" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {recordingsQ.data?.map((recording) => (
                    <TableRow key={recording.recordingId}>
                      <TableCell className="font-mono text-xs">{recording.machineId}</TableCell>
                      <TableCell><Badge variant="outline" size="sm">{recording.streamType === 'screen' ? '屏幕' : '摄像头'}</Badge></TableCell>
                      <TableCell className="text-xs text-fg-subtle">{hasRecordingTiming(recording) ? <VigilDateTime value={recording.startTs} mode="datetime" /> : '时间元数据缺失'}</TableCell>
                      <TableCell className="text-right text-xs tabular">{formatRecordingBytes(recording.size)}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap justify-end gap-2">
                          <Button asChild size="sm" variant="secondary">
                            <a href={recordingPlaybackUrl(recording)} target="_blank" rel="noreferrer">播放</a>
                          </Button>
                          {(recording.uid || recording.examSessionId) ? (
                            <Button
                              size="sm"
                              variant="danger-soft"
                              onClick={() => setRecordingDeleteScope({
                                cid: examId,
                                ...(recording.uid ? { ojUserId: recording.uid } : { examSessionId: recording.examSessionId! }),
                              })}
                            >删该生</Button>
                          ) : null}
                          <Button size="sm" variant="danger-soft" onClick={() => setRecordingDeleteScope({ cid: examId, recordingId: recording.recordingId })}>
                            删本段
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </VigilQueryBody>
          )}
        </Panel>
      )}

      {/* Right-side detail sheet */}
      {selectedStudent && selection?.view === 'detail' ? (
        <StudentDetailSheet
          key={selectedBinding(selectedStudent)}
          open
          onOpenChange={closeStudent}
          onTargetChanged={refreshChangedStudent}
          contestId={examId}
          student={selectedStudent}
          recordEnabled={selectedStudent.recordEnabled ?? recordEnabled}
          newEventVersion={newEventVersion}
          examControlContext={controlMeta || controlMetaError ? {
            contestType: controlMeta?.contestType ?? null,
            contestDomainId: controlMeta?.contestDomainId ?? null,
            contestTitle: examTitle ?? null,
            canManageExamAnswers: controlMeta?.canManageExamAnswers ?? false,
            examControlSupported: controlMeta?.examControlSupported,
            canAdjustClientPerformance: controlMeta?.canAdjustClientPerformance,
            canApproveOpenException: controlMeta?.canApproveOpenException,
            loadError: controlMeta ? null : controlMetaError,
          } : null}
          onControlStateSynced={handleControlStateSynced}
        />
      ) : null}

      {/* Double-click direct live view (no drawer) */}
      {selectedStudent && selectedStudent.status !== 'ended' && selection?.view === 'live' ? (
        <Suspense fallback={null}>
          <LivePlayerDialog
            open
            onOpenChange={closeStudent}
            contestId={examId}
            student={selectedStudent}
            recordEnabled={selectedStudent.recordEnabled ?? recordEnabled}
            onCaptureScreenshot={() => handleLiveImmediate('capture_screenshot')}
            onLockScreen={() => setLiveLockOpen(true)}
            onUnlockScreen={() => handleLiveImmediate('unlock_screen')}
            onSendMessage={() => setLiveMessageOpen(true)}
          />
          <ConfirmActionDialog
            open={liveLockOpen}
            onOpenChange={setLiveLockOpen}
            title="锁定学生屏幕"
            description={
              <>
                确定要锁定 <strong>{selectedStudent.name}</strong>
                {selectedStudent.studentId && <span className="ml-1 font-mono text-xs">{selectedStudent.studentId}</span>}{' '}
                的屏幕吗？学生将看到全屏遮罩，无法答题，直到解锁。
              </>
            }
            confirmLabel="确认锁屏"
            confirmVariant="destructive"
            onConfirm={handleLiveLock}
          />
          <SendMessageDialog
            contestId={examId}
            open={liveMessageOpen}
            onOpenChange={setLiveMessageOpen}
            student={selectedStudent}
            sendCommand={sendCommand}
          />
        </Suspense>
      ) : null}

      {recordingDeleteScope ? (
        <RecordingDeleteDialog
          open
          onOpenChange={(next) => {
            if (!next) setRecordingDeleteScope(null);
          }}
          scope={recordingDeleteScope}
          onDeleted={() => recordingsQ.retry()}
        />
      ) : null}

      {wallOpen && pageData?.liveEnabled === true && (
        <Suspense fallback={<p role="status">正在打开视频墙…</p>}>
          <VideoWall open contestId={examId} cameraEnabled={pageData.cameraEnabled !== false} onOpenChange={setWallOpen} />
        </Suspense>
      )}
      {historyOpen && <NoticeHistory contestId={examId} onClose={() => setHistoryOpen(false)} />}

      {/* Top-bar group message */}
      <SendMessageDialog
        contestId={examId}
        open={groupMessageOpen}
        onOpenChange={setGroupMessageOpen}
        sendCommand={sendCommand}
        audienceCounts={offline || studentErr ? undefined : studentResp?.audienceCounts}
      />
    </AdminPage>
  );
}

/* ─── Small UI helpers used only by the new detail page ────────────────── */

function CardWallSkeleton() {
  return (
    <div className={CARD_WALL_GRID_CLASS}>
      {Array.from({ length: 12 }).map((_, i) => (
        <div key={i} className="w-full min-w-0 overflow-hidden rounded-lg border border-line bg-surface">
          <Skeleton className="aspect-video w-full rounded-none" />
          <div className="flex flex-col gap-2 px-3 py-2.5">
            <Skeleton className="h-3 w-2/3" />
            <Skeleton className="h-2 w-1/2" />
            <Skeleton className="h-2 w-3/4" />
          </div>
        </div>
      ))}
    </div>
  );
}

function statusBadgeLabel(s: VigilStudentStatus): string {
  switch (s) {
    case 'online':
      return '在线';
    case 'anomaly':
      return '异常';
    case 'offline':
      return '离线';
    case 'disconnected':
      return '未连接';
    case 'locked':
      return '锁定';
    case 'ended':
      return '已结束';
  }
}

/* ─── Shared tables ─────────────────────────────────────────────────── */

function isFinishPending(session: VigilExamSession) {
  return session.status === 'active' && session.close_reason === 'student_finish_pending';
}

function SessionsTable({
  sessions,
  proctorOjUserId,
  examControlSupported,
  onChanged,
}: {
  sessions: VigilExamSession[];
  proctorOjUserId?: number;
  examControlSupported?: boolean;
  onChanged: () => void;
}) {
  const [invalidateTarget, setInvalidateTarget] = useState<VigilExamSession | null>(null);
  const [resetTarget, setResetTarget] = useState<VigilExamSession | null>(null);
  const [reason, setReason] = useState('监考老师作废本次客户端会话');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  const submitInvalidate = async () => {
    if (!invalidateTarget) return;
    setBusy(true);
    try {
      await invalidateExamSession(invalidateTarget.id, reason, proctorOjUserId);
      setInvalidateTarget(null);
      onChanged();
    } catch (e) {
      if (e instanceof VigilHttpError && e.status === 409) {
        setInvalidateTarget(null);
        setActionError(e.detail);
        onChanged();
      } else {
        setActionError(e instanceof Error && e.message ? e.message : '作废会话失败');
      }
    } finally {
      setBusy(false);
    }
  };
  const submitResetFinish = async () => {
    if (!resetTarget) return;
    setBusy(true);
    try {
      await resetStudentFinishSession(resetTarget.id, proctorOjUserId);
      setResetTarget(null);
      onChanged();
    } catch (e) {
      if (e instanceof VigilHttpError && e.status === 409) {
        setResetTarget(null);
        setActionError(e.detail);
        onChanged();
      } else {
        setActionError(e instanceof Error && e.message ? e.message : '重置主动结束状态失败');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>会话 ID</TableHead>
            <TableHead>机器</TableHead>
            <TableHead>OJ 用户</TableHead>
            <TableHead>状态</TableHead>
            <TableHead>开始</TableHead>
            <TableHead>结束</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sessions.map((s) => (
            <TableRow key={s.id}>
              <TableCell className="font-mono text-xs">{s.id.slice(0, 16)}…</TableCell>
              <TableCell className="font-mono text-xs">{s.machine_id.slice(0, 12)}…</TableCell>
              <TableCell>
                UID {s.oj_user_id}
                {s.is_temporary_user && (
                  <Badge variant="outline" size="sm" className="ml-1.5">
                    临时
                  </Badge>
                )}
              </TableCell>
              <TableCell>
                {isFinishPending(s) && <Badge size="sm">等待主动结束确认</Badge>}
                {s.status === 'active' && !isFinishPending(s) && <Badge tone="success" size="sm">进行中</Badge>}
                {s.status === 'closed' && <Badge size="sm">已结束</Badge>}
                {s.status === 'transferred' && <Badge variant="outline" size="sm">已转移</Badge>}
                {s.status === 'force_closed' && <Badge tone="danger" size="sm">强制关闭</Badge>}
                {s.status === 'invalidated' && <Badge size="sm">已作废</Badge>}
                {s.status === 'student_finished' && <Badge size="sm">主动结束</Badge>}
              </TableCell>
              <TableCell className="text-xs text-fg-subtle">
                <VigilDateTime value={s.began_at} />
              </TableCell>
              <TableCell className="text-xs text-fg-subtle">{s.closed_at ? <VigilDateTime value={s.closed_at} /> : '—'}</TableCell>
              <TableCell className="text-right">
                {isFinishPending(s) && <span className="text-xs text-fg-subtle">若未收到确认，请让学生在客户端重试</span>}
                {s.status === 'active' && !isFinishPending(s) && (
                  <Button
                    size="sm"
                    variant="danger-soft"
                    onClick={() => {
                      setReason('监考老师作废本次客户端会话');
                      setInvalidateTarget(s);
                    }}
                  >
                    <XCircle />
                    作废会话
                  </Button>
                )}
                {s.status === 'student_finished' && (
                  examControlSupported === true ? (
                    <span className="text-xs text-fg-subtle">前往考生详情「作答控制」撤回交卷</span>
                  ) : (
                    <Button size="sm" variant="secondary" onClick={() => setResetTarget(s)} disabled={busy}>
                      <RefreshCw />
                      允许重进
                    </Button>
                  )
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <Dialog
        open={!!invalidateTarget}
        onOpenChange={(open) => {
          if (!open && !busy) setInvalidateTarget(null);
        }}
      >
        <DialogContent size="md" onClose={() => !busy && setInvalidateTarget(null)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <XCircle className="size-4 text-danger-fg" />
              {invalidateTarget ? `作废 UID ${invalidateTarget.oj_user_id} 的会话？` : '作废会话？'}
            </DialogTitle>
          </DialogHeader>
          {invalidateTarget && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitInvalidate();
              }}
            >
              <DialogBody className="flex flex-col gap-4">
              <div className="rounded-md border border-line bg-surface-sunken p-3 text-xs text-fg-subtle">
                <div>
                  会话：<code className="font-mono">{invalidateTarget.id}</code>
                </div>
                <div>
                  机器：<code className="font-mono">{invalidateTarget.machine_id}</code>
                </div>
                <div>OJ 用户：UID {invalidateTarget.oj_user_id}</div>
              </div>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">作废原因</span>
                <Textarea
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
              <p className="text-xs text-fg-subtle">作废只关闭本次客户端会话并使启动链接失效，不会替学生提交答卷。</p>
              </DialogBody>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setInvalidateTarget(null)} disabled={busy}>
                  取消
                </Button>
                <Button type="submit" variant="danger" disabled={busy}>
                  作废
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!resetTarget && examControlSupported !== true}
        onOpenChange={(open) => {
          if (!open && !busy) setResetTarget(null);
        }}
      >
        <DialogContent size="md" onClose={() => !busy && setResetTarget(null)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RefreshCw className="size-4 text-brand-fg" />
              {resetTarget ? `允许 UID ${resetTarget.oj_user_id} 重新进入？` : '允许重新进入？'}
            </DialogTitle>
          </DialogHeader>
          {resetTarget && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitResetFinish();
              }}
            >
              <DialogBody className="flex flex-col gap-4">
              <div className="rounded-md border border-line bg-surface-sunken p-3 text-xs text-fg-subtle">
                <div>
                  会话：<code className="font-mono">{resetTarget.id}</code>
                </div>
                <div>
                  机器：<code className="font-mono">{resetTarget.machine_id}</code>
                </div>
                <div>OJ 用户：UID {resetTarget.oj_user_id}</div>
              </div>
              <p className="text-sm text-fg-muted">重置后该考生可以重新通过客户端申请进入本场比赛/考试；不会恢复旧客户端会话。</p>
              </DialogBody>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setResetTarget(null)} disabled={busy}>
                  取消
                </Button>
                <Button type="submit" variant="primary" disabled={busy}>
                  允许重进
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!actionError}
        onOpenChange={(open) => {
          if (!open) setActionError('');
        }}
      >
        <DialogContent size="sm" onClose={() => setActionError('')}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertCircle className="size-4 text-danger-fg" />
              操作失败
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 text-sm text-danger-fg">{actionError || '操作失败'}</p>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="primary" onClick={() => setActionError('')}>
              知道了
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function isTransferApproval(approval: VigilApproval): boolean {
  return Boolean(approval.is_machine_transfer || approval.takeover_session_id);
}

function ApprovalsTable({ approvals, onChanged }: { approvals: VigilApproval[]; onChanged: () => void }) {
  const reviewer = useBootstrap().user.id;
  const [approveTarget, setApproveTarget] = useState<VigilApproval | null>(null);
  const [rejectTarget, setRejectTarget] = useState<VigilApproval | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectReasonError, setRejectReasonError] = useState('');
  const [actionError, setActionError] = useState('');
  const [pendingNotice, setPendingNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const approve = async (a: VigilApproval) => {
    setBusy(true);
    try {
      const result = await approveRequest(a.id, a.is_unknown, reviewer);
      if (isRecord(result) && result.status === 'pending_switch') {
        const message = typeof result.message === 'string' && result.message.trim()
          ? result.message
          : '正在等待客户端确认考试策略，请稍候。';
        setPendingNotice(message);
        toast.info(message);
      } else {
        setPendingNotice('');
      }
      setApproveTarget(null);
      onChanged();
    } catch (e) {
      setActionError(translateApprovalActionError(e));
    } finally {
      setBusy(false);
    }
  };

  const onApprove = async (a: VigilApproval) => {
    if (a.is_unknown || isTransferApproval(a)) {
      setApproveTarget(a);
      return;
    }
    await approve(a);
  };
  const onReject = async (a: VigilApproval) => {
    setRejectTarget(a);
    setRejectReason('');
    setRejectReasonError('');
  };

  const submitReject = async () => {
    const reason = rejectReason.trim();
    if (!reason) {
      setRejectReasonError('请填写拒绝理由');
      return;
    }
    if (!rejectTarget) return;
    setBusy(true);
    try {
      await rejectRequest(rejectTarget.id, reason, reviewer);
      setRejectTarget(null);
      onChanged();
    } catch (e) {
      setActionError(translateApprovalActionError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {pendingNotice ? (
        <div className="p-4 pb-0">
          <Alert tone="info" onDismiss={() => setPendingNotice('')}>
            {pendingNotice}
          </Alert>
        </div>
      ) : null}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-5">学号</TableHead>
            <TableHead>姓名</TableHead>
            <TableHead>机器</TableHead>
            <TableHead>状态</TableHead>
            <TableHead>提交时间</TableHead>
            <TableHead className="pr-5 text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {approvals.map((a) => {
            const isTransfer = isTransferApproval(a);
            return (
              <TableRow key={a.id} className={a.is_unknown || isTransfer ? 'bg-warning-soft' : undefined}>
                <TableCell className="font-mono text-sm">{a.student_id_input}</TableCell>
                <TableCell>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="min-w-0 truncate">{a.real_name_input}</span>
                    {a.is_unknown && (
                      <Badge tone="danger" size="sm" className="shrink-0">
                        未知考生
                      </Badge>
                    )}
                    {isTransfer && (
                      <Badge tone="warning" size="sm" className="shrink-0">
                        换机申请
                      </Badge>
                    )}
                    {isTransfer && a.previous_machine_online === true && (
                      <Badge tone="danger" size="sm" className="shrink-0">
                        原机在线
                      </Badge>
                    )}
                    {isTransfer && a.previous_machine_online === false && (
                      <Badge tone="neutral" size="sm" className="shrink-0">
                        原机离线
                      </Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell className="font-mono text-xs">
                  <div>{a.machine_id.slice(0, 12)}…</div>
                  {a.previous_machine_id ? (
                    <div className="text-fg-subtle">原机 {a.previous_machine_id.slice(0, 12)}…</div>
                  ) : null}
                </TableCell>
                <TableCell>
                  {(a.status as string) === 'approving' ? (
                    <Badge tone="info" variant="soft" size="sm">确认中</Badge>
                  ) : (
                    <Badge tone={a.status === 'pending' ? 'brand' : 'neutral'} variant={a.status === 'pending' ? 'soft' : 'outline'} size="sm">{a.status}</Badge>
                  )}
                </TableCell>
                <TableCell className="text-xs text-fg-subtle">
                  <VigilDateTime value={a.created_at} mode="both" />
                </TableCell>
                <TableCell className="text-right">
                  {a.status === 'pending' && (
                    <div className="inline-flex flex-wrap justify-end gap-2">
                      <Button size="sm" variant="secondary" onClick={() => onApprove(a)} disabled={busy}>
                        <CheckCircle />
                        批准
                      </Button>
                      <Button size="sm" variant="danger-soft" onClick={() => onReject(a)} disabled={busy}>
                        <XCircle />
                        拒绝
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      <Dialog
        open={!!approveTarget}
        onOpenChange={(open) => {
          if (!open && !busy) setApproveTarget(null);
        }}
      >
        <DialogContent size="md" onClose={() => !busy && setApproveTarget(null)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="size-4 text-warning-fg" />
              {approveTarget?.is_unknown ? '未知考生审批' : '换机登录审批'}
            </DialogTitle>
          </DialogHeader>
          {approveTarget ? (
            approveTarget.is_unknown ? (
              <DialogBody className="flex flex-col gap-4">
                <div className="rounded-md border border-warning-line bg-warning-soft p-3">
                  <p className="text-sm font-medium text-fg">未在学号库中匹配到该考生</p>
                  <div className="mt-2 grid gap-1 text-xs text-fg-subtle">
                    <span>
                      学号：<code className="font-mono">{approveTarget.student_id_input}</code>
                    </span>
                    <span>姓名：{approveTarget.real_name_input || '—'}</span>
                    <span>
                      机器：<code className="font-mono">{approveTarget.machine_id}</code>
                    </span>
                  </div>
                </div>
                <p className="text-sm text-fg-muted">请核对考生身份。批准后将创建临时账号，用于本场考试。</p>
              </DialogBody>
            ) : (
              <DialogBody className="flex flex-col gap-4">
                {approveTarget.previous_machine_online === true ? (
                  <Alert tone="danger">
                    原机位当前仍在线，请当面核实确为本人换机，防止替考或他人误顶号。
                  </Alert>
                ) : null}
                <div className="rounded-md border border-warning-line bg-warning-soft p-3">
                  <p className="text-sm font-medium text-fg">该账号已在另一台设备参与本场考试</p>
                  <div className="mt-2 grid gap-1 text-xs text-fg-subtle">
                    <span>
                      学号：<code className="font-mono">{approveTarget.student_id_input}</code>
                    </span>
                    <span>姓名：{approveTarget.real_name_input || '—'}</span>
                    <span>
                      原机位：<code className="font-mono">{approveTarget.previous_machine_id || '—'}</code>
                      {approveTarget.previous_machine_online === true
                        ? '（当前在线）'
                        : approveTarget.previous_machine_online === false
                          ? '（已离线）'
                          : ''}
                    </span>
                    {approveTarget.previous_machine_last_seen_at ? (
                      <span>
                        原机最后活动：<VigilDateTime value={approveTarget.previous_machine_last_seen_at} mode="both" />
                      </span>
                    ) : null}
                    <span>
                      新机位：<code className="font-mono">{approveTarget.machine_id}</code>
                    </span>
                  </div>
                </div>
                <p className="text-sm text-fg-muted">批准后将立即关闭原机位的考试界面并失效其 OJ 会话，同时放行新机位进入考试。</p>
              </DialogBody>
            )
          ) : null}
          {approveTarget ? (
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={() => setApproveTarget(null)} disabled={busy}>
                  取消
                </Button>
                <Button type="button" variant="primary" onClick={() => approve(approveTarget)} disabled={busy}>
                  {approveTarget.is_unknown ? '创建临时账号并批准' : '批准换机并踢下旧机'}
                </Button>
              </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!rejectTarget}
        onOpenChange={(open) => {
          if (!open && !busy) setRejectTarget(null);
        }}
      >
        <DialogContent size="md" onClose={() => !busy && setRejectTarget(null)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <XCircle className="size-4 text-danger-fg" />
              {rejectTarget
                ? `拒绝「${rejectTarget.real_name_input.trim() || rejectTarget.student_id_input.trim() || '该考生'}」的登录请求？`
                : '拒绝该登录请求？'}
            </DialogTitle>
          </DialogHeader>
          {rejectTarget && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitReject();
              }}
            >
              <DialogBody className="flex flex-col gap-4">
              <div className="grid gap-1 text-xs text-fg-subtle">
                <span>
                  学号：<code className="font-mono">{rejectTarget.student_id_input}</code>
                </span>
                <span>姓名：{rejectTarget.real_name_input || '—'}</span>
                <span>
                  机器：<code className="font-mono">{rejectTarget.machine_id}</code>
                </span>
              </div>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">拒绝理由</span>
                <Textarea
                  value={rejectReason}
                  invalid={rejectReasonError.length > 0}
                  onChange={(event) => {
                    setRejectReason(event.target.value);
                    if (rejectReasonError) setRejectReasonError('');
                  }}
                  placeholder="例如：身份信息不匹配、未在考试名单中、请联系监考老师确认。"
                  autoFocus
                />
              </label>
              {rejectReasonError && (
                <p className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 text-xs text-danger-fg">{rejectReasonError}</p>
              )}
              </DialogBody>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setRejectTarget(null)} disabled={busy}>
                  取消
                </Button>
                <Button type="submit" variant="danger" disabled={busy}>
                  拒绝
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!actionError}
        onOpenChange={(open) => {
          if (!open) setActionError('');
        }}
      >
        <DialogContent size="sm" onClose={() => setActionError('')}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertCircle className="size-4 text-danger-fg" />
              操作失败
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 text-sm text-danger-fg">{actionError || '操作失败'}</p>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="primary" onClick={() => setActionError('')}>
              知道了
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ContestEvents({ examId }: { examId: string }) {
  const [cursors, setCursors] = useState<VigilEventCursor[]>([]);
  const before = cursors.at(-1);
  const query = useVigilData(
    async (signal) => ({ before, ...await listContestEvents(examId, before, { signal }) }),
    [examId, before],
    Boolean(examId),
  );
  const data = query.data?.before === before ? query.data : null;
  const next = data?.next;
  return (
    <>
      <VigilQueryBody
        query={{ ...query, data }}
        failureTitle="事件加载失败"
        skeletonRows={6}
        skeletonCols={6}
        isEmpty={!data?.items.length}
        emptyMessage="此考试暂无风险事件。"
        emptyIcon={Activity}
      >
        <EventTable events={data?.items ?? []} />
      </VigilQueryBody>
      {before || next ? (
        <div className="flex items-center justify-end gap-2 p-3">
          <Button
            size="sm"
            variant="secondary"
            aria-label="上一页事件"
            disabled={!before || query.loading}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            <ChevronLeft />上一页
          </Button>
          <span className="text-xs text-fg-muted tabular">第 {cursors.length + 1} 页</span>
          <Button
            size="sm"
            variant="secondary"
            aria-label="下一页事件"
            disabled={!next || query.loading}
            onClick={() => next && setCursors([...cursors, next])}
          >
            下一页<ChevronRight />
          </Button>
        </div>
      ) : null}
    </>
  );
}

function EventTable({ events }: { events: VigilEvent[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="pl-5">时间</TableHead>
          <TableHead>机器</TableHead>
          <TableHead>分类</TableHead>
          <TableHead>严重程度</TableHead>
          <TableHead>消息</TableHead>
          <TableHead className="w-16 pr-5">次数</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {events.map((e) => (
          <TableRow key={e.event_id}>
            <TableCell className="pl-5 text-xs">
              <VigilDateTime value={e.last_seen_at} mode="both" />
            </TableCell>
            <TableCell className="font-mono text-xs">{e.client_id.slice(0, 12)}…</TableCell>
            <TableCell>
              <Badge variant="outline" size="sm">
                {e.category}
              </Badge>
            </TableCell>
            <TableCell>
              <SeverityBadge level={e.severity} />
            </TableCell>
            <TableCell className="max-w-sm min-w-0 truncate">{e.message}</TableCell>
            <TableCell className="tabular">{e.occurrence_count}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
