/**
 * Contest management pages — manage, problem list, users, balloon,
 * clarification, print.
 */

import { storedSetConfigOrNull, teachComposePath, teachTypeOfContestRule } from '@hydrooj/common';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  HelpCircle,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Palette,
  Printer,
  RefreshCw,
  Save,
  Send,
  Settings,
  ShieldCheck,
  Trash2,
  Trophy,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import { StatsGroupFilterForm, type StatsGroupChoice } from '@/components/stats-group-filter';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/display';
import { Page, PageHeader } from '@/components/ui/page';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { alertDialog, confirmDialog, confirmFormSubmit } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { ContestCompanionBridge } from '@/components/competitive-companion-bridge';
import { MarkdownEditor, MarkdownView } from '@/components/markdown-renderer';
import { Checkbox } from '@/components/ui/checkbox';
import { MultiSelect } from '@/components/ui/multi-select';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Verdict } from '@/components/ui/verdict';
import { SimpleSelect } from '@/components/ui/select';
import type { GenericUserDoc } from '@/lib/bootstrap';
import { ContestPage, ContestPageHeader, useContestBootstrap as useBootstrap, useContestManagement } from './contest-management-context';
import { cn } from '@/lib/cn';
import { companionContestEligibility, contestProblemLetter } from '@/lib/competitive-companion';
import { getContestProblemStatus, getPersonalPracticeStatus, type PersonalPracticeStatusSnapshot } from '@/lib/contest-exam-display';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, presentHydroResponseError, readHydroResponseError, type PresentedResponseError } from '@/lib/error-presenter';
import { formatDateTime, formatRelativeTime, makeInitials, replaceRouteTokens } from '@/lib/format';
import { isSystemAdmin } from '@/lib/perms';
import { ExamContestManagePage, ExamManagementChrome, isExamRule } from './contest-exam-manage';
import { MissingScoreVersion, readLegacyScoreVersion } from './contest-exam-score-batch';
import { examEventPath } from './exam-event/paths';

/**
 * Loose server-payload record — kept only for payloads whose shape is not
 * modelled precisely (e.g. the exam status journal entries below). Everything
 * else on these pages has a narrow interface.
 */
type R = Record<string, unknown>;

/** Minimal projection of a problem doc as used on these management pages. */
interface ProblemBrief {
  title?: string;
  pid?: string | number;
  problemKind?: unknown;
}

/** Per-problem balloon config stored on the contest doc (legacy value: bare color string). */
interface ContestBalloonConfig {
  color?: string;
  name?: string;
}

/** A contest file entry (`tdoc.files` / `tdoc.privateFiles`), JSON-serialized. */
interface ContestFileInfo {
  _id?: string;
  name: string;
  size?: number;
  etag?: string;
  lastModified?: string;
}

/** JSON-serialized contest document — only the fields these pages read. */
interface ContestDoc {
  _id?: string;
  docId?: string;
  title?: string;
  content?: string;
  rule?: string;
  setConfig?: unknown;
  owner?: number;
  maintainer?: number[];
  pids?: number[];
  beginAt?: string;
  endAt?: string;
  lockAt?: string;
  /** Flexible per-user duration (hours); absent = fixed window. */
  duration?: number;
  examPaperQuotas?: Partial<Record<string, number>>;
  rated?: boolean;
  assign?: string[];
  _code?: string;
  code?: string;
  langs?: string[];
  score?: Record<string, number>;
  balloon?: Record<string, ContestBalloonConfig | string>;
  autoHide?: boolean;
  hidden?: boolean;
  allowViewCode?: boolean;
  allowPrint?: boolean;
  keepScoreboardHidden?: boolean;
  allowVirtual?: boolean;
  allowPostContestPractice?: boolean;
  allowPostContestView?: boolean;
  allowPostContestSubmit?: boolean;
  participationMode?: string;
  teamBatchId?: string;
  plannedTeamBatchId?: string;
  vigilEnabled?: boolean;
  entryMode?: string;
  approvalMode?: string;
  lockdownMode?: boolean;
  networkLockdownMode?: boolean;
  networkLockdownFailurePolicy?: string;
  pauseOnDisconnect?: boolean;
  liveEnabled?: boolean;
  cameraEnabled?: boolean;
  recordEnabled?: boolean;
  screenshotIntervalMs?: number;
  screenshotJitterMs?: number;
  clientLoginBlockBeforeMinutes?: number;
  clientLoginBlockAfterMinutes?: number;
  vigilProcessWhitelist?: string[];
  networkWhitelistHosts?: string[];
  networkWhitelistIps?: string[];
  networkWhitelistPorts?: string[];
  participantScopeMode?: ParticipantScopeMode;
  participantSchoolIds?: string[];
  participantGroupIds?: string[];
}

type ParticipantScopeMode = 'none' | 'schools' | 'groups';

function getUser(udict: Record<string, GenericUserDoc>, uid: string | number | undefined) {
  return uid != null ? (udict[String(uid)] ?? null) : null;
}

function getAlphabeticId(index: number) {
  if (index < 0) return '?';
  return contestProblemLetter(index);
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char] || char,
  );
}

function formatObjectIdTime(id: unknown, locale: string) {
  const value = String(id || '');
  if (!/^[0-9a-f]{24}$/i.test(value)) return '';
  const timestamp = Number.parseInt(value.slice(0, 8), 16) * 1000;
  if (!Number.isFinite(timestamp)) return '';
  return formatDateTime(timestamp, locale);
}

function toDate(value: unknown) {
  if (!value) return null;
  const date = new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date;
}

interface BalloonColorRow {
  pid: string;
  label: string;
  title: string;
  color: string;
  name: string;
}

// ds-allow DS003: 气球颜色是写入比赛配置的数据，不是界面色
const DEFAULT_BALLOON_COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899'];

function clarificationSubjectLabel(tdoc: ContestDoc, pdict: Record<string, ProblemBrief>, subject: unknown) {
  const pids: Array<string | number> = tdoc.pids || [];
  const numeric = Number(subject);
  if (numeric === -1) return '技术问题';
  if (numeric === 0 || subject == null) return '通用';
  const byPidIndex = pids.findIndex((pid) => String(pid) === String(subject));
  const legacyIndex = Number.isInteger(numeric) && numeric >= 0 && numeric < pids.length ? numeric : -1;
  const index = byPidIndex >= 0 ? byPidIndex : legacyIndex;
  if (index >= 0) {
    const pid = pids[index];
    const problem: ProblemBrief = pdict[String(pid)] || {};
    return `${getAlphabeticId(index)} — ${problem.title || `P${pid}`}`;
  }
  return String(subject);
}

function normalizeBalloonRows(tdoc: ContestDoc, pdict: Record<string, ProblemBrief>): BalloonColorRow[] {
  const pids: Array<string | number> = tdoc.pids || [];
  const existing: Record<string, ContestBalloonConfig | string> = tdoc.balloon || {};
  return pids.map((pid, index) => {
    const key = String(pid);
    const config: ContestBalloonConfig | string = existing[key] || existing[Number(pid)] || {};
    const problem: ProblemBrief = pdict[key] || {};
    const isObject = config && typeof config === 'object';
    return {
      pid: key,
      label: getAlphabeticId(index),
      title: problem.title || `P${key}`,
      color: isObject
        ? config.color || DEFAULT_BALLOON_COLORS[index % DEFAULT_BALLOON_COLORS.length]
        : String(config || DEFAULT_BALLOON_COLORS[index % DEFAULT_BALLOON_COLORS.length]),
      name: isObject ? config.name || problem.title || '' : problem.title || '',
    };
  });
}

function serializeBalloonRows(rows: BalloonColorRow[]) {
  return rows
    // ds-allow DS003: 未设颜色时写入白色，这是气球配置数据
    .map((row) => [`${row.pid}:`, `  color: ${JSON.stringify(row.color || '#ffffff')}`, `  name: ${JSON.stringify(row.name || '')}`].join('\n'))
    .join('\n');
}

/** Raw user-group catalog row (`data.scopeGroups`, from krypton-userbind). */
interface ScopeGroupPayload {
  _id: unknown;
  name: string;
  schoolId?: unknown;
  archivedAt?: unknown;
}
interface UserOption {
  _id: number;
  uname?: string;
  mail?: string;
  avatarUrl?: string;
}

type ManagementSection = 'overview' | 'edit' | 'users' | 'clarification' | 'balloon' | 'print';

function contestId(tdoc: ContestDoc) {
  return String(tdoc.docId || tdoc._id || '');
}

function contestDetailUrl(bs: ReturnType<typeof useBootstrap>, tdoc: ContestDoc) {
  return replaceRouteTokens(bs.urls.contestDetail, { TID: contestId(tdoc) });
}

/** Exam-shell URL overrides injected by the exam-mode handler. */
interface ExamModeUrls {
  overview?: string;
  problem?: string;
  record?: string;
}

interface ContestExamModePageData {
  examMode?: {
    enabled?: boolean;
    urls?: ExamModeUrls;
  } | null;
  previewMode?: boolean;
}

interface ContestManagePageData {
  legacyPaperVersion?: unknown;
  files?: ContestFileInfo[];
  pdict?: Record<string, ProblemBrief>;
  privateFiles?: ContestFileInfo[];
  scopeGroups?: ScopeGroupPayload[];
  statsGroups?: unknown;
  statsGroupIds?: unknown;
  statsGroupMemberCount?: number | null;
  submissionStats?: ContestSubmissionStats | null;
  tdoc?: ContestDoc;
}

export function manageTabFromLocation(search: string): 'score' | 'stats' | 'public' | 'private' {
  const tab = new URLSearchParams(search).get('tab');
  if (tab === 'stats' || tab === 'public' || tab === 'private' || tab === 'score') return tab;
  return 'score';
}

function readStatsGroups(value: unknown): StatsGroupChoice[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError('statsGroups must be an array');
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError(`statsGroups[${index}] is invalid`);
    const group = item as { _id?: unknown; name?: unknown; archivedAt?: unknown };
    if (typeof group._id !== 'string' || typeof group.name !== 'string') throw new TypeError(`statsGroups[${index}] is invalid`);
    return {
      _id: group._id,
      name: group.name,
      archivedAt: typeof group.archivedAt === 'string' && group.archivedAt ? group.archivedAt : null,
    };
  });
}

function readStatsGroupIds(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new TypeError('statsGroupIds must be a string array');
  return value;
}

interface ContestExamEventSummary {
  eventId: string;
  schoolId: string;
  title: string;
  type: 'external' | 'krypton';
  contestId: string | null;
  startAt: string;
  endAt: string;
}

interface ContestExamSchoolSummary {
  schoolId: string;
  name: string;
}

function responseRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label}响应格式不正确`);
  return value as Record<string, unknown>;
}

function responseText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) throw new TypeError(`${label}响应格式不正确`);
  return value;
}

function responseObjectId(value: unknown, label: string): string {
  const result = responseText(value, label);
  if (!/^[a-f0-9]{24}$/i.test(result)) throw new TypeError(`${label}响应格式不正确`);
  return result;
}

function parseContestExamEvent(value: unknown): ContestExamEventSummary {
  const event = responseRecord(value, '考试活动');
  const type = responseText(event.type, '考试活动');
  if (type !== 'external' && type !== 'krypton') throw new TypeError('考试活动响应格式不正确');
  const linkedContestId = event.contestId === null ? null : responseObjectId(event.contestId, '考试活动');
  const startAt = responseText(event.startAt, '考试活动');
  const endAt = responseText(event.endAt, '考试活动');
  if (!Number.isFinite(new Date(startAt).getTime()) || !Number.isFinite(new Date(endAt).getTime())) {
    throw new TypeError('考试活动响应格式不正确');
  }
  return {
    eventId: responseObjectId(event.eventId, '考试活动'),
    schoolId: responseObjectId(event.schoolId, '考试活动'),
    title: responseText(event.title, '考试活动'),
    type,
    contestId: linkedContestId,
    startAt,
    endAt,
  };
}

function parseContestExamSchool(value: unknown): ContestExamSchoolSummary {
  const school = responseRecord(value, '学校');
  return { schoolId: responseObjectId(school.schoolId, '学校'), name: responseText(school.name, '学校') };
}

async function readContestExamResponse(response: Response, fallback: string): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error(await readHydroResponseError(response, fallback));
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new Error(`${fallback}：响应不是有效 JSON`, { cause });
  }
  return responseRecord(payload, fallback);
}

function isAbortError(cause: unknown): boolean {
  return Boolean(cause && typeof cause === 'object' && 'name' in cause && cause.name === 'AbortError');
}

function isKnownCreateValidationFailure(response: Response, payload: PresentedResponseError['payload']): boolean {
  return !response.redirected && response.status >= 400 && response.status < 500 && payload !== undefined;
}

function hasFixedAutomaticSeatAudience(tdoc: ContestDoc): boolean {
  const mode = tdoc.participationMode || 'individual';
  if (mode === 'team') {
    const policy = storedSetConfigOrNull(tdoc)?.settings.codePolicy ?? tdoc.rule;
    return policy === 'acm' && (!tdoc.plannedTeamBatchId || Boolean(tdoc.teamBatchId));
  }
  if (mode !== 'individual' || tdoc._code || tdoc.code) return false;
  const scope = tdoc.participantScopeMode || 'none';
  if (scope !== 'none' && scope !== 'schools' && scope !== 'groups') return false;
  if (scope === 'schools') return Array.isArray(tdoc.participantSchoolIds) && tdoc.participantSchoolIds.length === 1;
  if (scope === 'groups') return Array.isArray(tdoc.participantGroupIds) && tdoc.participantGroupIds.length > 0;
  return Boolean(Array.isArray(tdoc.assign) && tdoc.assign.length);
}

interface ContestProblemListPageData extends ContestExamModePageData {
  canSubmitClarification?: boolean;
  canViewContestRecord?: boolean;
  canViewRecord?: boolean;
  liveStats?: Record<string, ContestLiveProblemStat>;
  liveStatsParticipantUnit?: 'team' | 'user';
  pdict?: Record<string, ProblemBrief>;
  personalPracticeStatusByPid?: Record<string, PersonalPracticeStatusSnapshot & { rid?: unknown }>;
  postContestPractice?: {
    eligible?: boolean;
  } | null;
  problemStatusByPid?: Record<string, R>;
  psdict?: Record<string, R>;
  rdocs?: ContestRecordDoc[];
  showScore?: boolean;
  tcdocs?: ClarificationDoc[];
  tdoc?: ContestDoc;
  visiblePids?: number[];
}

interface ContestUserPageData {
  tdoc?: ContestDoc;
  tsdocs?: ContestUserStatusDoc[];
  udict?: Record<string, GenericUserDoc>;
  canStar?: boolean;
  unrankRoster?: {
    applicable?: boolean;
    canStar?: boolean;
    enabled?: boolean;
    saved?: boolean;
    uids?: number[];
    candidates?: Array<{ uid: number; realName: string }>;
  };
}

interface ContestBalloonPageData {
  bdocs?: BalloonDoc[];
  pdict?: Record<string, ProblemBrief>;
  tdoc?: ContestDoc;
  teamDict?: Record<string, ContestTeamBrief>;
  udict?: Record<string, GenericUserDoc>;
}

interface ContestClarificationPageData {
  pdict?: Record<string, ProblemBrief>;
  tcdocs?: ClarificationDoc[];
  tdoc?: ContestDoc;
  udict?: Record<string, GenericUserDoc>;
}

interface ContestPrintPageData {
  canEdit?: boolean;
  canSubmitPrint?: boolean;
  isAdmin?: boolean;
  tdoc?: ContestDoc;
}

function examModeUrls(bs: ReturnType<typeof useBootstrap>): ExamModeUrls | null {
  return (bs.page.data as ContestExamModePageData | null | undefined)?.examMode?.urls || null;
}

function contestProblemUrl(bs: ReturnType<typeof useBootstrap>, tdoc: ContestDoc, pid: string | number) {
  const urls = examModeUrls(bs);
  if (urls?.problem) return String(urls.problem).replace('__PID__', String(pid));
  const problemUrl = replaceRouteTokens(bs.urls.problemDetail, { PID: String(pid) });
  return `${problemUrl}?tid=${encodeURIComponent(contestId(tdoc))}`;
}

interface ManagementItem {
  key: ManagementSection | 'scoreboard' | 'records' | 'code' | 'grading';
  label: string;
  href: string;
  icon: typeof LayoutDashboard;
  show?: boolean;
}

function managementItems(tdoc: ContestDoc, contestUrl: string, canGradeSubjective: boolean): ManagementItem[] {
  const items: ManagementItem[] = [
    { key: 'overview', label: '概览与文件', href: `${contestUrl}/management`, icon: LayoutDashboard },
    { key: 'edit', label: '编辑比赛', href: `${contestUrl}/edit`, icon: Settings },
    { key: 'users', label: '参赛选手', href: `${contestUrl}/user`, icon: Users },
    { key: 'clarification', label: '答疑管理', href: `${contestUrl}/clarification`, icon: MessageSquare },
    {
      key: 'grading',
      label: '主观题阅卷',
      href: domainPath(`/manage/grading/${encodeURIComponent(contestId(tdoc))}`),
      icon: ClipboardCheck,
      show: canGradeSubjective,
    },
    { key: 'balloon', label: '气球分发', href: `${contestUrl}/balloon`, icon: Trophy, show: !isExamRule(tdoc.rule) },
    { key: 'print', label: '打印服务', href: `${contestUrl}/print`, icon: Printer, show: !!tdoc.allowPrint },
    { key: 'scoreboard', label: '排行榜', href: `${contestUrl}/scoreboard`, icon: Trophy },
    { key: 'records', label: '全部提交', href: domainPath(`/record?tid=${encodeURIComponent(contestId(tdoc))}`), icon: Send },
    { key: 'code', label: '导出代码', href: `${contestUrl}/code`, icon: Download },
  ];
  return items.filter((item) => item.show !== false);
}

function ContestManagementChrome({ tdoc, active, children }: { tdoc: ContestDoc; active: ManagementSection; children: React.ReactNode }) {
  const bs = useBootstrap();
  const management = useContestManagement();
  if (management) return <>{children}</>;
  if (isExamRule(tdoc.rule)) {
    return (
      <ExamManagementChrome tdoc={tdoc} active={active}>
        {children}
      </ExamManagementChrome>
    );
  }
  const tid = contestId(tdoc);
  if (!tid) return <>{children}</>;
  const contestUrl = contestDetailUrl(bs, tdoc);
  const canGradeSubjective =
    (tdoc.rule === 'homework' || tdoc.rule === 'oi') &&
    (tdoc.owner === bs.user.id || isSystemAdmin(bs.user.priv));
  const items = managementItems(tdoc, contestUrl, canGradeSubjective);
  return (
    <div className="min-w-0 space-y-5">
      <div className="grid min-w-0 gap-5 md:grid-cols-[220px_minmax(0,1fr)]">
        <aside className="min-w-0 space-y-3">
          <div className="rounded-lg border border-line bg-surface p-3">
            <a href={contestUrl} className="group block rounded-lg px-2 py-2 hover:bg-surface-hover">
              <p className="line-clamp-2 text-sm font-medium group-hover:text-brand-fg">
                {tdoc.title || '比赛'}
              </p>
              <p className="mt-1 text-xs text-fg-subtle">返回比赛详情</p>
            </a>
            <div className="my-2 h-px bg-line" />
            <nav className="space-y-1" aria-label="比赛管理">
              {items.map((item) => {
                const Icon = item.icon;
                const current = item.key === active;
                return (
                  <a
                    key={item.key}
                    href={item.href}
                    aria-current={current ? 'page' : undefined}
                    className={`flex items-center gap-2 rounded-md px-2.5 py-2 text-sm transition-colors ${
                      current ? 'bg-brand-soft text-brand-fg' : 'text-fg-muted hover:bg-surface-hover hover:text-fg'
                    }`}
                  >
                    <Icon className="size-4" />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {!['overview', 'edit', 'users', 'clarification', 'balloon', 'print'].includes(String(item.key)) ? (
                      <ExternalLink className="size-3 text-fg-subtle" />
                    ) : null}
                  </a>
                );
              })}
            </nav>
          </div>
        </aside>
        <main className="min-w-0">{children}</main>
      </div>
    </div>
  );
}

/* ---------- Contest Manage (files) ---------- */

interface SubmissionProblemStat {
  pid: number;
  total: number;
  accepted: number;
}
interface SubmissionHourStat {
  hour: string;
  count: number;
}
/** JSON shape of the management-page submission statistics aggregate. */
interface ContestSubmissionStats {
  total: number;
  accepted: number;
  participants: number;
  participantUnit: 'team' | 'user';
  byProblem: SubmissionProblemStat[];
  byHour: SubmissionHourStat[];
}

export function ContestExamSeatEntry({
  tdoc,
  contestId: linkedContestId,
  scopeGroups = [],
  onNavigate = (url: string) => window.location.assign(url),
  className,
}: {
  tdoc: ContestDoc;
  contestId: string;
  scopeGroups?: ScopeGroupPayload[];
  onNavigate?: (url: string) => void;
  className?: string;
}) {
  const [events, setEvents] = useState<ContestExamEventSummary[]>([]);
  const [schools, setSchools] = useState<ContestExamSchoolSummary[]>([]);
  const [selectedEventId, setSelectedEventId] = useState('');
  const [selectedSchoolId, setSelectedSchoolId] = useState('');
  const [loading, setLoading] = useState(true);
  const [linkedEventsFresh, setLinkedEventsFresh] = useState(false);
  const [ineligibleEventCount, setIneligibleEventCount] = useState(0);
  const [creating, setCreating] = useState(false);
  const [creationOutcomeUnknown, setCreationOutcomeUnknown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const structurallyFixedAudience = hasFixedAutomaticSeatAudience(tdoc);
  const beginAt = toDate(tdoc.beginAt);
  const endAt = toDate(tdoc.endAt);
  const validWindow = Boolean(beginAt && endAt && beginAt < endAt);
  const schoolScopeId =
    tdoc.participationMode !== 'team' && tdoc.participantScopeMode === 'schools' && tdoc.participantSchoolIds?.length === 1
      ? tdoc.participantSchoolIds[0]
      : null;
  const selectedGroupIds =
    tdoc.participationMode !== 'team' && tdoc.participantScopeMode === 'groups' && Array.isArray(tdoc.participantGroupIds)
      ? tdoc.participantGroupIds
      : [];
  const selectedGroupSchoolIds = selectedGroupIds.map((groupId) => {
    const group = scopeGroups.find((candidate) => typeof candidate._id === 'string' && candidate._id === groupId);
    return group && typeof group.schoolId === 'string' && /^[a-f0-9]{24}$/i.test(group.schoolId) ? group.schoolId : null;
  });
  const resolvedGroupSchoolIds = new Set(selectedGroupSchoolIds.filter((schoolId): schoolId is string => schoolId !== null));
  const groupScopeUnsupported = Boolean(selectedGroupIds.length && (selectedGroupSchoolIds.includes(null) || resolvedGroupSchoolIds.size !== 1));
  const groupScopeSchoolId = selectedGroupIds.length && !groupScopeUnsupported ? [...resolvedGroupSchoolIds][0] : null;
  const fixedSchoolId = schoolScopeId || groupScopeSchoolId;
  const fixedAudience = structurallyFixedAudience && !groupScopeUnsupported;
  const schoolNameById = useMemo(() => new Map(schools.map((school) => [school.schoolId, school.name])), [schools]);
  const schoolLabel = (schoolId: string) => schoolNameById.get(schoolId) || '未知学校';
  const eventChoiceLabel = (event: ContestExamEventSummary) =>
    `${event.title} · ${schoolLabel(event.schoolId)} · ${formatDateTime(event.startAt, 'zh-CN')} → ${formatDateTime(event.endAt, 'zh-CN')}`;

  const loadLinkedEvents = useCallback(async (): Promise<ContestExamEventSummary[]> => {
    try {
      const response = await fetchHydroResponse(
        domainPath(`/api/admin/exam-events?contestId=${encodeURIComponent(linkedContestId)}`),
        { credentials: 'include', headers: { Accept: 'application/json' } },
        '加载比赛考试活动失败',
      );
      const payload = await readContestExamResponse(response, '加载比赛考试活动失败');
      if (!Array.isArray(payload.events) || !Array.isArray(payload.schools)) throw new Error('考试活动响应格式不正确');
      const linkedEvents = payload.events.map(parseContestExamEvent).filter((event) => event.type === 'krypton' && event.contestId === linkedContestId);
      const nextEvents = fixedSchoolId ? linkedEvents.filter((event) => event.schoolId === fixedSchoolId) : linkedEvents;
      const nextSchools = payload.schools.map(parseContestExamSchool);
      if (new Set(nextEvents.map((event) => event.eventId)).size !== nextEvents.length) throw new Error('考试活动响应包含重复活动');
      if (new Set(nextSchools.map((school) => school.schoolId)).size !== nextSchools.length) throw new Error('学校响应包含重复学校');
      const eligibleSchools = fixedSchoolId ? nextSchools.filter((school) => school.schoolId === fixedSchoolId) : nextSchools;
      setIneligibleEventCount(linkedEvents.length - nextEvents.length);
      setEvents(nextEvents);
      setSchools(eligibleSchools);
      setSelectedEventId(nextEvents.length === 1 ? nextEvents[0].eventId : '');
      setSelectedSchoolId(
        fixedSchoolId && eligibleSchools.length === 1 ? fixedSchoolId : eligibleSchools.length === 1 ? eligibleSchools[0].schoolId : '',
      );
      setLinkedEventsFresh(true);
      return nextEvents;
    } catch (cause) {
      setLinkedEventsFresh(false);
      throw cause;
    }
  }, [fixedSchoolId, linkedContestId]);

  const refreshLinkedEvents = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const currentEvents = await loadLinkedEvents();
      if (currentEvents.length) setCreationOutcomeUnknown(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载比赛考试活动失败');
    } finally {
      setLoading(false);
    }
  }, [loadLinkedEvents]);

  useEffect(() => {
    setCreationOutcomeUnknown(false);
    void refreshLinkedEvents();
  }, [refreshLinkedEvents]);

  const openEvent = (eventId: string) => {
    if (!/^[a-f0-9]{24}$/i.test(eventId)) throw new Error('考试活动标识无效');
    onNavigate(`${examEventPath(eventId)}/seats`);
  };

  const markCreateOutcomeUnknown = async (operationError: string) => {
    setCreationOutcomeUnknown(true);
    try {
      const currentEvents = await loadLinkedEvents();
      if (currentEvents.length) setCreationOutcomeUnknown(false);
      setError(
        currentEvents.length
          ? `${operationError}；创建结果未知，已重读到 ${currentEvents.length} 个关联活动，请从当前列表继续。`
          : `${operationError}；创建结果仍未知，当前读取尚未看到关联活动。为避免重复创建，请稍后再次重读。`,
      );
    } catch (recoveryCause) {
      const recoveryError = recoveryCause instanceof Error ? recoveryCause.message : '加载比赛考试活动失败';
      setError(`${operationError}；创建结果未知且关联活动重读失败：${recoveryError}`);
    }
  };

  const createEvent = async () => {
    if (!fixedAudience || !linkedEventsFresh || creationOutcomeUnknown || !selectedSchoolId || !beginAt || !endAt || !validWindow) return;
    setCreating(true);
    setError(null);
    try {
      let response: Response;
      try {
        response = await fetchHydroResponse(
          domainPath('/api/admin/exam-events'),
          {
            method: 'POST',
            credentials: 'include',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({
              schoolId: selectedSchoolId,
              title: tdoc.title || '未命名比赛',
              type: 'krypton',
              contestId: linkedContestId,
              startAt: beginAt.toISOString(),
              endAt: endAt.toISOString(),
              collaboratorUids: [],
            }),
          },
          '创建比赛考试活动失败',
        );
      } catch (cause) {
        await markCreateOutcomeUnknown(!isAbortError(cause) && cause instanceof Error ? cause.message : '创建比赛考试活动失败');
        return;
      }
      if (response.redirected) {
        await markCreateOutcomeUnknown('创建比赛考试活动失败：请求被重定向，服务器未确认创建成功');
        return;
      }
      if (!response.ok) {
        const presented = await presentHydroResponseError(response, '创建比赛考试活动失败');
        if (isKnownCreateValidationFailure(response, presented.payload)) {
          setError(presented.message);
          return;
        }
        await markCreateOutcomeUnknown(presented.message);
        return;
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        await markCreateOutcomeUnknown('创建比赛考试活动失败：响应不是有效 JSON');
        return;
      }
      const created = parseContestExamEvent(responseRecord(payload, '创建比赛考试活动失败').event);
      if (created.type !== 'krypton' || created.contestId !== linkedContestId || created.schoolId !== selectedSchoolId) {
        throw new Error('创建结果与当前比赛不一致');
      }
      openEvent(created.eventId);
    } catch (cause) {
      await markCreateOutcomeUnknown(cause instanceof Error ? cause.message : '创建比赛考试活动失败');
    } finally {
      setCreating(false);
    }
  };

  return (
    <Card className={cn('@container min-w-0', className)}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <LayoutDashboard className="size-4" />
          机房座位与赛前预启动
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-fg-muted">
          从这场考试创建或进入机房活动，再按名单、候选教室、自动分配、人工调整、发布、终端预检和显式预启动的顺序完成开考准备。
        </p>
        {groupScopeUnsupported ? (
          <Alert tone="warning">
            当前参赛组无法从组目录唯一归属到同一学校；第一版不创建或进入自动排座活动。请修正为同校组范围，或按学校拆分比赛。
          </Alert>
        ) : !fixedAudience ? (
          <Alert tone="warning">
            完全公开、仅邀请码或尚未定版的团队比赛名单仍会变化，第一版不提供自动排座。请先在比赛设置中固定参赛范围或完成团队定版。
          </Alert>
        ) : null}
        {ineligibleEventCount ? (
          <Alert tone="warning">已忽略 {ineligibleEventCount} 个学校与当前固定参赛范围不一致的历史考试活动。</Alert>
        ) : null}
        {error ? <Alert tone="danger">{error}</Alert> : null}
        {loading && events.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-fg-muted">
            <RefreshCw className="size-4 animate-spin" /> 加载考试活动…
          </p>
        ) : fixedAudience && events.length === 1 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-surface-sunken p-3">
            <div>
              <p className="text-sm font-medium">{events[0].title}</p>
              <p className="text-xs text-fg-subtle">
                {formatDateTime(events[0].startAt, 'zh-CN')} → {formatDateTime(events[0].endAt, 'zh-CN')}
              </p>
              <p className="text-xs text-fg-subtle">{schoolLabel(events[0].schoolId)}</p>
            </div>
            <Button type="button" variant="secondary" onClick={() => openEvent(events[0].eventId)}>
              进入座位工作台
            </Button>
          </div>
        ) : fixedAudience && events.length > 1 ? (
          <div className="flex flex-col gap-2 rounded-md border border-line p-3 sm:flex-row sm:items-end">
            <label className="flex-1 text-sm">
              <span className="mb-1 block font-medium">选择考试活动</span>
              <SimpleSelect
                ariaLabel="选择考试活动"
                value={selectedEventId}
                onValueChange={setSelectedEventId}
                placeholder="请选择"
                options={[
                  { value: '', label: '请选择' },
                  ...events.map((event) => ({
                    value: event.eventId,
                    label: eventChoiceLabel(event),
                  })),
                ]}
              />
            </label>
            <Button type="button" variant="secondary" disabled={!selectedEventId} onClick={() => openEvent(selectedEventId)}>
              进入所选活动
            </Button>
          </div>
        ) : !linkedEventsFresh || creationOutcomeUnknown ? (
          <Button type="button" variant="secondary" onClick={() => void refreshLinkedEvents()}>
            <RefreshCw className="size-4" /> {creationOutcomeUnknown ? '再次重读关联活动' : '重新读取关联活动'}
          </Button>
        ) : fixedAudience ? (
          <div className="space-y-3 rounded-md border border-line p-3">
            <div className="grid gap-2 text-sm @sm:grid-cols-3">
              <div>
                <p className="text-xs text-fg-subtle">活动名称</p>
                <p className="font-medium">{tdoc.title || '未命名考试'}</p>
              </div>
              <div>
                <p className="text-xs text-fg-subtle">开始</p>
                <p>{beginAt ? formatDateTime(beginAt, 'zh-CN') : '时间无效'}</p>
              </div>
              <div>
                <p className="text-xs text-fg-subtle">结束</p>
                <p>{endAt ? formatDateTime(endAt, 'zh-CN') : '时间无效'}</p>
              </div>
            </div>
            <label className="block text-sm">
              <span className="mb-1 block font-medium">学校</span>
              <SimpleSelect
                ariaLabel="考试活动学校"
                value={selectedSchoolId}
                onValueChange={setSelectedSchoolId}
                placeholder="请选择学校"
                options={[
                  { value: '', label: '请选择学校' },
                  ...schools.map((school) => ({
                    value: school.schoolId,
                    label: school.name,
                  })),
                ]}
              />
            </label>
            <Button
              type="button"
              variant="secondary"
              disabled={creating || !linkedEventsFresh || creationOutcomeUnknown || !selectedSchoolId || !validWindow}
              onClick={() => void createEvent()}
            >
              {creating ? <RefreshCw className="size-4 animate-spin" /> : <LayoutDashboard className="size-4" />}
              创建考试活动并安排座位
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function ContestManagePage() {
  const management = useContestManagement();
  const bs = useBootstrap();
  const data = bs.page.data as ContestManagePageData;
  const tdoc: ContestDoc = data.tdoc || {};
  const tid = tdoc.docId || tdoc._id;
  const exam = isExamRule(tdoc.rule);
  const contestUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: String(tid) });
  const body = exam && !management ? (
    <ExamContestManagePage
      seat={!management && typeof tid === 'string' ? <ContestExamSeatEntry tdoc={tdoc} contestId={tid} scopeGroups={data.scopeGroups || []} /> : null}
    />
  ) : (
    <ContestAcmManagePage />
  );
  return (
    <ContestPage width="wide">
      <ContestPageHeader
        title={exam ? (String(tdoc.title || '').trim() || '考试') : '比赛管理'}
        description={exam ? undefined : tdoc.title}
        breadcrumb={
          exam ? undefined : (
            <Button asChild variant="ghost" size="icon">
              <a href={contestUrl} aria-label="返回">
                <ArrowLeft className="size-4" />
              </a>
            </Button>
          )
        }
      />
      {body}
    </ContestPage>
  );
}

function ContestFileSection({
    contestUrl,
    confirmFileDelete,
    title,
    fileList,
    type,
    selected,
    setSelected,
  }: {
    contestUrl: string;
    confirmFileDelete: (event: FormEvent<HTMLFormElement>, message: string) => Promise<void>;
    title: string;
    fileList: ContestFileInfo[];
    type: string;
    selected: Set<string>;
    setSelected: (next: Set<string>) => void;
  }) {
  const toggleContestFile = (name: string) => {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setSelected(next);
  };

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <CardTitle className="flex items-center gap-2 text-sm">
          <FolderOpen className="size-4" />
          {title} ({fileList.length})
        </CardTitle>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <form method="post" encType="multipart/form-data" className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <input type="hidden" name="type" value={type} />
            <input type="file" name="file" className="max-w-full min-w-0 text-xs" />
            <Button type="submit" name="operation" value="upload_file" size="sm" variant="secondary">
              <Upload className="mr-1 size-3" />
              上传
            </Button>
          </form>
          {selected.size > 0 && (
            <form
              method="post"
              onSubmit={(event) => {
                void confirmFileDelete(event, `确认删除选中的 ${selected.size} 个文件吗？`);
              }}
            >
              <input type="hidden" name="operation" value="delete_files" />
              <input type="hidden" name="type" value={type} />
              {Array.from(selected).map((name) => (
                <input key={name} type="hidden" name="files" value={name} />
              ))}
              <Button type="submit" size="sm" variant="danger-soft">
                <Trash2 className="mr-1 size-3" />
                删除 ({selected.size})
              </Button>
            </form>
          )}
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {fileList.length > 0 ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8">
                  <Checkbox
                    checked={selected.size === fileList.length && fileList.length > 0}
                    onChange={() => setSelected(selected.size === fileList.length ? new Set() : new Set(fileList.map((file) => file.name)))}
                  />
                </TableHead>
                <TableHead>文件名</TableHead>
                <TableHead className="w-28 text-right">大小</TableHead>
                <TableHead className="w-28 text-center">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {fileList.map((f) => (
                <TableRow key={f.name}>
                  <TableCell>
                    <Checkbox checked={selected.has(f.name)} onChange={() => toggleContestFile(f.name)} />
                  </TableCell>
                  <TableCell className="font-mono text-sm">{f.name}</TableCell>
                  <TableCell className="text-right text-sm text-fg-muted">{formatSize(f.size || 0)}</TableCell>
                  <TableCell className="text-center">
                    <div className="flex justify-center gap-1">
                      <Button asChild variant="ghost" size="icon">
                        <a href={`${contestUrl}/file/${type}/${encodeURIComponent(f.name)}`} aria-label="下载">
                          <Download className="size-3.5" />
                        </a>
                      </Button>
                      <form
                        method="post"
                        className="inline"
                        onSubmit={(event) => {
                          void confirmFileDelete(event, `确认删除文件「${f.name}」吗？`);
                        }}
                      >
                        <input type="hidden" name="files" value={f.name} />
                        <input type="hidden" name="type" value={type} />
                        <Button type="submit" name="operation" value="delete_files" variant="danger-soft" size="icon" aria-label="删除">
                          <Trash2 />
                        </Button>
                      </form>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="p-4 text-sm text-fg-muted">暂无文件</p>
        )}
      </CardContent>
    </Card>
  );
}

function ContestAcmManagePage() {
  const management = useContestManagement();
  const bs = useBootstrap();
  const data = bs.page.data as ContestManagePageData;
  const legacyPaperVersion = readLegacyScoreVersion(data.legacyPaperVersion);
  const tdoc: ContestDoc = data.tdoc || {};
  const files: ContestFileInfo[] = data.files || [];
  const privateFiles: ContestFileInfo[] = data.privateFiles || [];
  const pdict: Record<string, ProblemBrief> = data.pdict || {};
  // tdoc.pids is the canonical, de-duplicated, ordered list of problem docIds.
  // pdict is keyed by BOTH docId and pid (ProblemModel.getList merges r + l),
  // so iterating Object.entries(pdict) renders problems with a custom pid twice
  // — drive the table off pids instead.
  const pids: number[] = tdoc.pids || [];
  const tid = tdoc.docId || tdoc._id;
  const contestUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: String(tid) });
  const [selectedPublic, setSelectedPublic] = useState<Set<string>>(new Set());
  const [selectedPrivate, setSelectedPrivate] = useState<Set<string>>(new Set());
  const [activeManageTab, setActiveManageTab] = useState<'score' | 'stats' | 'public' | 'private'>(() =>
    management ? 'public' : typeof window === 'undefined' ? 'score' : manageTabFromLocation(window.location.search),
  );
  const submissionStats: ContestSubmissionStats | null = data.submissionStats || null;
  const statsGroups = readStatsGroups(data.statsGroups);
  const statsGroupIds = readStatsGroupIds(data.statsGroupIds);

  const confirmFileDelete = async (event: FormEvent<HTMLFormElement>, message: string) => {
    if (!management) {
      await confirmFormSubmit(event, message, { destructive: true });
      return;
    }
    event.preventDefault();
    const form = event.currentTarget;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (await confirmDialog(message, { destructive: true, confirmLabel: '删除文件' })) await management.submit(form, submitter);
  };

  return (
      <ContestManagementChrome tdoc={tdoc} active="overview">
        <div className="space-y-4">
          {!management && typeof tid === 'string' ? <ContestExamSeatEntry tdoc={tdoc} contestId={tid} scopeGroups={data.scopeGroups || []} /> : null}
          <div className="-mx-1 overflow-x-auto px-1">
            <MiniTabs<'score' | 'stats' | 'public' | 'private'>
              value={activeManageTab}
              onValueChange={setActiveManageTab}
              items={[
                ...(!management ? [{ value: 'score' as const, label: '题目分值', count: pids.length, icon: ListChecks }] : []),
                ...(!management && submissionStats ? [{ value: 'stats' as const, label: '提交统计', count: submissionStats.total || 0, icon: Clock }] : []),
                { value: 'public' as const, label: '公开文件', count: files.length, icon: FolderOpen },
                { value: 'private' as const, label: '私有材料', count: privateFiles.length, icon: ShieldCheck },
              ]}
              size="md"
              aria-label="比赛管理功能"
            />
          </div>

          {activeManageTab === 'score' ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">题目分值</CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                {tdoc.setConfig ? (
                  <Button asChild variant="secondary" className="m-3"><a href={domainPath(teachComposePath(teachTypeOfContestRule(tdoc.rule), String(tid)))}>编辑试卷</a></Button>
                ) : pids.length && !legacyPaperVersion ? <MissingScoreVersion /> : pids.length > 0 ? (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-16 text-center">#</TableHead>
                        <TableHead>题目</TableHead>
                        <TableHead className="w-32 text-right">分值</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pids.map((pid, idx) => {
                        const p: ProblemBrief = pdict[String(pid)] || {};
                        return (
                          <TableRow key={String(pid)}>
                            <TableCell className="text-center font-mono font-semibold">{getAlphabeticId(idx)}</TableCell>
                            <TableCell className="text-sm">{p.title || `P${pid}`}</TableCell>
                            <TableCell className="text-right">
                              <form method="post" className="flex items-center justify-end gap-1">
                                <input type="hidden" name="operation" value="set_score" />
                                <input type="hidden" name="legacyPaperVersion" value={legacyPaperVersion} />
                                <input type="hidden" name="pid" value={pid} />
                                <Input name="score" type="number" min="1" defaultValue={tdoc.score?.[pid] || 100} className="w-20 text-right" />
                                <Button type="submit" size="icon" variant="ghost" aria-label="保存分值">
                                  <Save />
                                </Button>
                              </form>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                ) : (
                  <p className="p-6 text-center text-sm text-fg-muted">该比赛还没有题目</p>
                )}
              </CardContent>
            </Card>
          ) : null}

          {activeManageTab === 'stats' && submissionStats ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">提交统计</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <StatsGroupFilterForm
                  action={`${contestUrl}/management`}
                  hidden={{ tab: 'stats' }}
                  groups={statsGroups}
                  selectedIds={statsGroupIds}
                  hint="不选则统计全部提交。选择后只统计这些用户组里已绑定学生的提交。"
                />
                {typeof data.statsGroupMemberCount === 'number' ? (
                  <p className="text-sm text-fg-muted">已按所选用户组过滤，共 {data.statsGroupMemberCount} 名已绑定学生。</p>
                ) : null}
                <div className="grid gap-2 sm:grid-cols-4">
                  {[
                    ['总提交', submissionStats.total ?? 0],
                    ['AC 数', submissionStats.accepted ?? 0],
                    [submissionStats.participantUnit === 'team' ? '提交队伍' : '提交人数', submissionStats.participants ?? 0],
                    [
                      submissionStats.participantUnit === 'team' ? '队均提交' : '人均提交',
                      submissionStats.participants ? (submissionStats.total / submissionStats.participants).toFixed(1) : '—',
                    ],
                  ].map(([label, value]) => (
                    <div key={String(label)} className="rounded-md bg-surface-sunken px-3 py-2">
                      <div className="text-2xs text-fg-subtle">{label}</div>
                      <div className="font-mono text-sm font-medium">{value}</div>
                    </div>
                  ))}
                </div>

                {(submissionStats.byProblem || []).length > 0 ? (
                  <div>
                    <div className="mb-1.5 text-xs font-medium text-fg-subtle">按题分布</div>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-16 text-center">#</TableHead>
                          <TableHead>题目</TableHead>
                          <TableHead className="w-24 text-right">提交</TableHead>
                          <TableHead className="w-24 text-right">AC</TableHead>
                          <TableHead className="w-40">AC 率</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {submissionStats.byProblem.map((row) => {
                          const idx = pids.indexOf(row.pid);
                          const p: ProblemBrief = pdict[String(row.pid)] || {};
                          const rate = row.total ? row.accepted / row.total : 0;
                          return (
                            <TableRow key={String(row.pid)}>
                              <TableCell className="text-center font-mono font-semibold">{idx >= 0 ? getAlphabeticId(idx) : '—'}</TableCell>
                              <TableCell className="text-sm">{p.title || `P${row.pid}`}</TableCell>
                              <TableCell className="text-right font-mono tabular">{row.total}</TableCell>
                              <TableCell className="text-right font-mono tabular">{row.accepted}</TableCell>
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  <Progress className="min-w-0 flex-1" size="sm" value={Math.round(rate * 100)} />
                                  <span className="w-10 text-right font-mono text-2xs text-fg-subtle">{Math.round(rate * 100)}%</span>
                                </div>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                ) : null}

                {(submissionStats.byHour || []).length > 0 ? (
                  <div>
                    <div className="mb-1.5 text-xs font-medium text-fg-subtle">按小时提交</div>
                    <div className="space-y-1">
                      {(() => {
                        const rows = submissionStats.byHour;
                        const max = Math.max(...rows.map((r) => r.count), 1);
                        return rows.map((r) => (
                          <div key={r.hour} className="flex items-center gap-2">
                            <span className="w-28 shrink-0 font-mono text-2xs text-fg-subtle">{String(r.hour).replace('T', ' ')}:00</span>
                            <Progress className="min-w-0 flex-1" size="sm" value={Math.round((r.count / max) * 100)} />
                            <span className="w-10 shrink-0 text-right font-mono text-2xs">{r.count}</span>
                          </div>
                        ));
                      })()}
                    </div>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          ) : null}

          {activeManageTab === 'public' ? (
            <ContestFileSection contestUrl={contestUrl} confirmFileDelete={confirmFileDelete} title="公开文件" fileList={files} type="public" selected={selectedPublic} setSelected={setSelectedPublic} />
          ) : null}

          {activeManageTab === 'private' ? (
            <ContestFileSection contestUrl={contestUrl} confirmFileDelete={confirmFileDelete} title="私有文件" fileList={privateFiles} type="private" selected={selectedPrivate} setSelected={setSelectedPrivate} />
          ) : null}
        </div>
      </ContestManagementChrome>
  );
}

function contestResultTone(value: ReturnType<typeof getContestProblemStatus>): 'success' | 'danger' | 'info' | 'neutral' {
  if (value?.code === 'pass') return 'success';
  if (value?.code === 'fail') return 'danger';
  if (value?.code === 'progress') return 'info';
  return 'neutral';
}

/* ---------- Contest Problem List ---------- */

/** A jury reply attached to a clarification document. */
interface ClarificationReplyDoc {
  _id?: string;
  content?: string;
}
/** JSON-serialized contest clarification (discussion) document. */
interface ClarificationDoc {
  _id?: string;
  owner?: number;
  subject?: unknown;
  content?: string;
  updateAt?: string;
  reply?: ClarificationReplyDoc[];
}
/** JSON-serialized record row as rendered in the "my submissions" table. */
interface ContestRecordDoc {
  _id?: string;
  pid?: number;
  status?: number;
  lang?: string;
  time?: number;
  memory?: number;
}
/** Per-problem live pass statistics (P1.4, ACM only). */
interface ContestLiveProblemStat {
  acUsers?: number;
  triedUsers?: number;
  acSubmits?: number;
  totalSubmits?: number;
}

export function ContestProblemListPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ContestProblemListPageData;
  const tdoc: ContestDoc = data.tdoc || {};
  const pdict: Record<string, ProblemBrief> = data.pdict || {};
  const problemStatusByPid: Record<string, R> = data.problemStatusByPid || {};
  const personalPracticeStatusByPid: Record<string, PersonalPracticeStatusSnapshot & { rid?: unknown }> = data.personalPracticeStatusByPid || {};
  const tcdocs: ClarificationDoc[] = data.tcdocs || [];
  const rdocs: ContestRecordDoc[] = data.rdocs || [];
  const pids: number[] = data.visiblePids || tdoc.pids || [];
  const tid = tdoc.docId || tdoc._id;
  const urls = examModeUrls(bs);
  const contestUrl = urls?.overview || replaceRouteTokens(bs.urls.contestDetail, { TID: String(tid) });
  const recordDetailUrl = (rid: string) =>
    urls?.record ? String(urls.record).replace('__RID__', rid) : replaceRouteTokens(bs.urls.recordDetail, { RID: rid });
  const practiceRecordDetailUrl = (rid: string) => {
    const base = recordDetailUrl(rid);
    const query = new URLSearchParams({ tid: String(tid), practice: '1' });
    return `${base}${base.includes('?') ? '&' : '?'}${query.toString()}`;
  };
  const showScore = data.showScore;
  const inExamMode = !!data.examMode?.enabled;
  const canViewRecord = !!data.canViewRecord;
  const canViewContestRecord = data.canViewContestRecord ?? canViewRecord;
  const showPostContestPractice = data.postContestPractice?.eligible === true;
  // P1.4：本场每题通过统计（仅 ACM；考试壳 examMode 下后端不下发、前端也不渲染——红线1）。
  const liveStats: Record<string, ContestLiveProblemStat> | null = tdoc.rule === 'acm' && !data.examMode && data.liveStats ? data.liveStats : null;
  const liveStatsUnit = data.liveStatsParticipantUnit === 'team' ? '队' : '人';
  const teamMode = tdoc.participationMode === 'team';
  const [workspaceTab, setWorkspaceTab] = useState<'problems' | 'submissions' | 'clarifications'>('problems');
  const companionEligibility = companionContestEligibility({
    rule: tdoc.rule,
    participationMode: tdoc.participationMode,
    examModeEnabled: inExamMode,
    problemCount: pids.length,
  });
  const companionProblems = pids.map((pid, idx) => ({
    letter: contestProblemLetter(idx),
    title: (pdict[String(pid)] || {}).title || `P${pid}`,
    href: contestProblemUrl(bs, tdoc, pid),
  }));

  return (
    <Page width="wide">
      <PageHeader
        title="比赛题目"
        description={tdoc.title}
        breadcrumb={(
          <Button asChild variant="ghost" size="icon">
            <a href={contestUrl} aria-label="返回">
              <ArrowLeft className="size-4" />
            </a>
          </Button>
        )}
        actions={(
          <ContestCompanionBridge
            eligibility={companionEligibility}
            contestTitle={tdoc.title || '比赛'}
            origin={typeof window === 'undefined' ? 'http://127.0.0.1' : window.location.origin}
            problems={companionProblems}
          />
        )}
      />
      <div className="-mx-1 overflow-x-auto px-1">
        <MiniTabs
          value={workspaceTab}
          onValueChange={setWorkspaceTab}
          items={[
            { value: 'problems', label: '题目', count: pids.length, icon: ListChecks },
            { value: 'submissions', label: teamMode ? '本队提交' : '我的提交', count: rdocs.length, icon: Send },
            { value: 'clarifications', label: '澄清', count: tcdocs.length, icon: MessageSquare },
          ]}
          size="md"
          aria-label="比赛入口"
        />
      </div>

      {workspaceTab === 'problems' ? (
        <div className="space-y-3">
          {showPostContestPractice ? (
            <Alert tone="info">赛后补题按个人记录评测，不会改动原比赛成绩、罚时或排行榜。</Alert>
          ) : null}
          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-16 text-center">#</TableHead>
                    <TableHead>题目</TableHead>
                    {showPostContestPractice ? (
                      <>
                        <TableHead className="w-28 text-center">赛时结果</TableHead>
                        <TableHead className="w-36 text-center">个人补题</TableHead>
                      </>
                    ) : inExamMode ? (
                      <TableHead className="w-28 text-center">我的状态</TableHead>
                    ) : null}
                    {liveStats && <TableHead className="w-32 text-right">本场通过</TableHead>}
                    {showScore && <TableHead className="w-20 text-right">分值</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pids.map((pid, idx) => {
                    const p: ProblemBrief = pdict[String(pid)] || {};
                    const ls = liveStats?.[String(pid)];
                    const statusDoc = showPostContestPractice ? data.psdict?.[String(pid)] || null : problemStatusByPid[String(pid)] || null;
                    const status =
                      statusDoc?.rid && !canViewContestRecord
                        ? ({ label: '已提交', title: '比赛规则暂不公开赛时结果', code: 'pending' } as const)
                        : getContestProblemStatus(statusDoc?.status);
                    const practiceStatusDoc = personalPracticeStatusByPid[String(pid)] || null;
                    const practiceStatus = getPersonalPracticeStatus(practiceStatusDoc);
                    return (
                      <TableRow key={String(pid)}>
                        <TableCell className="text-center font-mono font-semibold">{getAlphabeticId(idx)}</TableCell>
                        <TableCell>
                          <a href={contestProblemUrl(bs, tdoc, pid)} className="text-sm text-brand-fg hover:underline">
                            {p.title || `P${pid}`}
                          </a>
                        </TableCell>
                        {showPostContestPractice || inExamMode ? (
                          <TableCell className="text-center">
                            {status && statusDoc?.rid && canViewContestRecord ? (
                              <a
                                href={recordDetailUrl(String(statusDoc.rid))}
                                className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <Badge variant="outline" tone={contestResultTone(status)} title={status.title}>
                                  {status.label}
                                </Badge>
                              </a>
                            ) : (
                              <Badge variant="outline" tone={contestResultTone(status)} title={status?.title || '尚未提交'}>
                                {status?.label || '未提交'}
                              </Badge>
                            )}
                          </TableCell>
                        ) : null}
                        {showPostContestPractice ? (
                          <TableCell className="text-center">
                            {practiceStatus && practiceStatusDoc?.rid ? (
                              <a
                                href={practiceRecordDetailUrl(String(practiceStatusDoc.rid))}
                                className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <Badge variant="outline" tone={contestResultTone(practiceStatus)} title={practiceStatus.title}>
                                  {practiceStatus.label}
                                </Badge>
                              </a>
                            ) : (
                              <Badge variant="outline" tone={contestResultTone(practiceStatus)} title="尚未补题">
                                未提交
                              </Badge>
                            )}
                          </TableCell>
                        ) : null}
                        {liveStats && (
                          <TableCell
                            className="text-right font-mono text-xs text-fg-subtle"
                            title={`AC 提交 ${ls?.acSubmits ?? 0} / 总提交 ${ls?.totalSubmits ?? 0}`}
                          >
                            <span className={ls?.acUsers ? 'text-success-fg ' : ''}>{ls?.acUsers ?? 0}</span>/{ls?.triedUsers ?? 0}{' '}
                            {liveStatsUnit}
                          </TableCell>
                        )}
                        {showScore && <TableCell className="text-right font-mono text-sm">{tdoc.score?.[pid] || 100}</TableCell>}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      ) : null}

      {workspaceTab === 'submissions' ? (
        <Card>
          <CardContent className="p-0">
            {rdocs.length > 0 ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-28">状态</TableHead>
                    <TableHead>题目</TableHead>
                    <TableHead className="w-24">语言</TableHead>
                    <TableHead className="w-24 text-right">时间</TableHead>
                    <TableHead className="w-24 text-right">内存</TableHead>
                    <TableHead className="w-40 text-right">提交时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rdocs.map((rdoc) => {
                    const problem: ProblemBrief = pdict[String(rdoc.pid)] || {};
                    return (
                      <TableRow key={String(rdoc._id)}>
                        <TableCell>
                          <a href={recordDetailUrl(String(rdoc._id))} className="inline-flex rounded-md hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            {typeof rdoc.status === 'number' ? <Verdict status={rdoc.status} compact /> : '—'}
                          </a>
                        </TableCell>
                        <TableCell className="text-sm">{problem.title || `P${rdoc.pid}`}</TableCell>
                        <TableCell className="font-mono text-xs text-fg-subtle">{rdoc.lang || '—'}</TableCell>
                        <TableCell className="text-right text-sm tabular-nums">{rdoc.time != null ? `${rdoc.time}ms` : '—'}</TableCell>
                        <TableCell className="text-right text-sm tabular-nums">{rdoc.memory != null ? `${rdoc.memory}KB` : '—'}</TableCell>
                        <TableCell className="text-right text-xs text-fg-subtle">{formatObjectIdTime(rdoc._id, bs.locale) || '—'}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            ) : (
              <p className="p-6 text-center text-sm text-fg-muted">暂无提交</p>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* Clarifications */}
      {workspaceTab === 'clarifications' && tcdocs.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <HelpCircle className="size-4" />
              答疑 ({tcdocs.length})
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {tcdocs.map((tc) => (
              <div key={String(tc._id)} className="min-w-0 rounded-md border border-line p-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Badge variant="outline" className="min-w-0 max-w-full shrink overflow-hidden">
                    <span className="min-w-0 truncate">{clarificationSubjectLabel(tdoc, pdict, tc.subject)}</span>
                  </Badge>
                  <span className="shrink-0 text-xs text-fg-subtle">{tc.updateAt ? formatRelativeTime(tc.updateAt, bs.locale) : ''}</span>
                </div>
                <MarkdownView content={tc.content || ''} className="mt-2" preferredLang={bs.locale} />
                {Array.isArray(tc.reply) && tc.reply.length > 0 ? (
                  <div className="mt-3 space-y-2 border-l pl-3">
                    {tc.reply.map((reply) => (
                      <div key={String(reply._id || reply.content)} className="rounded-md bg-surface-sunken p-3">
                        <div className="mb-1 text-xs text-fg-subtle">
                          Jury{reply._id ? ` · ${formatObjectIdTime(reply._id, bs.locale)}` : ''}
                        </div>
                        <MarkdownView content={reply.content || ''} preferredLang={bs.locale} />
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {/* Submit clarification */}
      {workspaceTab === 'clarifications' && data.canSubmitClarification === true && data.previewMode !== true ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">提交答疑</CardTitle>
          </CardHeader>
          <CardContent>
            <form method="post" className="space-y-3">
              <input type="hidden" name="operation" value="clarification" />
              <div className="space-y-1.5">
                <label className="text-sm font-medium">主题</label>
                <SimpleSelect
                  name="subject"
                  defaultValue="0"
                  options={[
                    { value: '0', label: '通用' },
                    { value: '-1', label: '技术问题' },
                    ...pids.map((pid, idx) => {
                      const p: ProblemBrief = pdict[String(pid)] || {};
                      return {
                        value: String(pid),
                        label: `${getAlphabeticId(idx)} — ${p.title || `P${pid}`}`,
                      };
                    }),
                  ]}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">内容 (Markdown)</label>
                <MarkdownEditor name="content" value="" minHeight={180} preferredLang={bs.locale} />
              </div>
              <Button type="submit" variant="primary">发送</Button>
            </form>
          </CardContent>
        </Card>
      ) : null}
    </Page>
  );
}

/* ---------- Contest User ---------- */

/** JSON-serialized contest participation status row (`tsdocs`). */
interface ContestUserStatusDoc {
  uid: number;
  attend?: number;
  unrank?: boolean;
  startAt?: string;
  endAt?: string;
}

export function ContestUserPage() {
  const management = useContestManagement();
  const rosterOnly = management?.tool === 'unrank';
  const bs = useBootstrap();
  const data = bs.page.data as ContestUserPageData;
  const tdoc: ContestDoc = data.tdoc || {};
  const tsdocs: ContestUserStatusDoc[] = data.tsdocs || [];
  const udict: Record<string, GenericUserDoc> = bs.udict || data.udict || {};
  const tid = tdoc.docId || tdoc._id;
  const contestUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: String(tid) });
  const isTeamMode = tdoc.participationMode === 'team' || Boolean(tdoc.teamBatchId);
  const canStar = !isTeamMode && ['acm', 'oi', 'ioi', 'strictioi'].includes(String(tdoc.rule || '').toLowerCase());
  const roster = data.unrankRoster;
  const rosterApplicable = roster?.applicable === true;
  const rosterEnabled = roster?.enabled === true;
  const rosterSaved = roster?.saved === true;
  const rosterUids = new Set(roster?.uids || []);
  const candidateUids = new Set((roster?.candidates || []).map((candidate) => candidate.uid));
  const retainedUids = [...rosterUids].filter((uid) => !candidateUids.has(uid));
  const storedConfig = storedSetConfigOrNull(tdoc);
  const configuredCanStar = !isTeamMode
    && storedConfig?.purpose === 'contest'
    && (storedConfig.settings.codePolicy === 'acm' || storedConfig.settings.codePolicy === 'highest');
  const effectiveCanStar = typeof data.canStar === 'boolean'
    ? data.canStar
    : typeof roster?.canStar === 'boolean'
      ? roster.canStar
      : storedConfig
        ? configuredCanStar
        : canStar;
  const showManualStar = effectiveCanStar && !rosterSaved;
  const [userTab, setUserTab] = useState<'list' | 'add'>('list');
  const [selectedUsers, setSelectedUsers] = useState<UserOption[]>([]);
  const searchUsers = useCallback(
    async (query: string): Promise<UserOption[]> => {
      const q = query.trim();
      if (!q) return [];
      const domainId = encodeURIComponent(bs.domain?.id || 'system');
      const response = await fetchHydroResponse(`/d/${domainId}/api/users`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          args: { search: q, limit: 10, exact: false },
          projection: ['_id', 'uname', 'mail', 'avatarUrl'],
        }),
      });
      if (!response.ok) return [];
      const users = await response.json();
      return Array.isArray(users) ? users : [];
    },
    [bs.domain?.id],
  );

  return (
    <ContestPage width="wide">
      <ContestPageHeader
        title={isExamRule(tdoc.rule) ? '考生名单' : '参赛选手'}
        description={`${tdoc.title} — 共 ${tsdocs.length} 人`}
        breadcrumb={(
          <Button asChild variant="ghost" size="icon">
            <a href={contestUrl} aria-label="返回">
              <ArrowLeft className="size-4" />
            </a>
          </Button>
        )}
      />
      <ContestManagementChrome tdoc={tdoc} active="users">
        <div className="space-y-4">
          {rosterApplicable && (!management || rosterOnly) ? (
            <Card>
              <CardHeader>
                <CardTitle>指定打星名单</CardTitle>
                <CardDescription>
                  {rosterSaved
                    ? '名单已生效，仅名单内的选手打星。'
                    : rosterEnabled
                      ? '选好参赛选手并保存，打星名单即生效。'
                      : '启用后可指定打星选手。'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <form method="post">
                  <input type="hidden" name="operation" value="unrank_roster_switch" />
                  <input type="hidden" name="enabled" value={rosterEnabled ? 'false' : 'true'} />
                  <Button type="submit" variant={rosterEnabled ? 'secondary' : 'primary'}>
                    {rosterEnabled ? '关闭指定打星名单' : '打开指定打星名单'}
                  </Button>
                </form>
                {rosterEnabled ? (
                  <form method="post" className="space-y-3">
                    <input type="hidden" name="operation" value="unrank_roster_save" />
                    <div className="max-h-80 space-y-2 overflow-y-auto rounded-lg border border-line p-3">
                      {(roster?.candidates || []).map((candidate) => (
                        <label key={candidate.uid} className="flex items-center gap-2 text-sm">
                          <Checkbox name="uids" value={String(candidate.uid)} defaultChecked={rosterUids.has(candidate.uid)} />
                          <span className="min-w-0 truncate">{candidate.realName || `UID ${candidate.uid}`}</span>
                          <span className="font-mono text-2xs text-fg-subtle">#{candidate.uid}</span>
                        </label>
                      ))}
                      {retainedUids.map((uid) => (
                        <label key={uid} className="flex items-center gap-2 text-sm">
                          <Checkbox name="uids" value={String(uid)} defaultChecked />
                          <span className="min-w-0 truncate">{getUser(udict, uid)?.uname || `UID ${uid}`}</span>
                          <span className="text-xs text-fg-subtle">已不在当前参赛组</span>
                        </label>
                      ))}
                      {(roster?.candidates || []).length === 0 && retainedUids.length === 0 ? (
                        <p className="text-sm text-fg-muted">当前没有可加入的已绑定学生。仍可保存空名单并锁定。</p>
                      ) : null}
                    </div>
                    <Button type="submit" variant="primary">保存打星名单</Button>
                  </form>
                ) : null}
              </CardContent>
            </Card>
          ) : null}
          {rosterOnly && !rosterApplicable ? <Alert>指定打星名单只适用于个人 ACM / IOI 比赛。</Alert> : null}
          {!rosterOnly ? <>
          {isTeamMode && !isExamRule(tdoc.rule) ? (
            <p className="text-sm text-fg-muted">
              团队赛请到
              <a href={domainPath(`/contest/${tid}/teams`)} className="text-brand-fg underline-offset-4 hover:underline">
                队伍页
              </a>
              设置打星。
            </p>
          ) : null}
          <div className="-mx-1 overflow-x-auto px-1">
            <MiniTabs
              value={userTab}
              onValueChange={setUserTab}
              items={[
                { value: 'list', label: isExamRule(tdoc.rule) ? '考生列表' : '选手列表', count: tsdocs.length, icon: Users },
                { value: 'add', label: isExamRule(tdoc.rule) ? '添加考生' : '添加选手', icon: UserPlus },
              ]}
              size="md"
              aria-label={isExamRule(tdoc.rule) ? '考生管理' : '选手管理'}
            />
          </div>

          {userTab === 'add' ? (
            <Card>
              <CardContent className="p-4">
                <form method="post" className="space-y-4">
                  <input type="hidden" name="operation" value="add_user" />
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium">用户</label>
                    <MultiSelect<UserOption>
                      value={selectedUsers}
                      onChange={setSelectedUsers}
                      loadOptions={searchUsers}
                      getKey={(u) => String(u._id)}
                      getLabel={(u) => `${u.uname || `uid:${u._id}`} ${u._id} ${u.mail || ''}`}
                      renderChip={(u) => (
                        <span className="inline-flex items-center gap-1">
                          <span>{u.uname || `uid:${u._id}`}</span>
                          <span className="font-mono text-2xs text-fg-subtle">#{u._id}</span>
                        </span>
                      )}
                      renderOption={(u) => (
                        <span className="flex min-w-0 flex-col">
                          <span className="min-w-0 truncate text-sm font-medium">
                            {u.uname || `uid:${u._id}`}
                            <span className="ml-2 font-mono text-2xs text-fg-subtle">UID {u._id}</span>
                          </span>
                          {u.mail ? <span className="min-w-0 truncate text-2xs text-fg-subtle">{u.mail}</span> : null}
                        </span>
                      )}
                      name="uids"
                      placeholder="输入 UID / 用户名 / 邮箱搜索"
                      emptyText="没有找到用户"
                      minHeight={44}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    {showManualStar ? (
                      <label className="flex items-center gap-2 text-sm">
                        <Checkbox name="unrank" value="true" />
                        打星参赛（不计正式名次）
                      </label>
                    ) : null}
                    <Button type="submit" variant="primary" disabled={selectedUsers.length === 0}>
                      <UserPlus className="mr-1 size-4" />
                      {isExamRule(tdoc.rule) ? '添加考生' : '添加选手'}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          ) : null}

          {userTab === 'list' ? (
            <Card>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>用户</TableHead>
                      <TableHead className="w-20 text-center">状态</TableHead>
                      <TableHead className="w-36 text-right">开始时间</TableHead>
                      <TableHead className="w-36 text-right">结束时间</TableHead>
                      <TableHead className="w-20 text-center">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tsdocs.map((ts) => {
                      const u = getUser(udict, ts.uid);
                      return (
                        <TableRow key={String(ts.uid)}>
                          <TableCell className="min-w-0">
                            <div className="flex min-w-0 items-center gap-2">
                              <Avatar className="size-6 shrink-0">
                                <AvatarFallback className="text-2xs">{makeInitials(u?.uname || '?')}</AvatarFallback>
                              </Avatar>
                              <span className="min-w-0 truncate text-sm">{u?.uname || `UID ${ts.uid}`}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-center">
                            {ts.attend ? (
                              <Badge variant="outline" tone={ts.unrank ? 'warning' : 'success'}>
                                {ts.unrank ? '打星' : isExamRule(tdoc.rule) ? '已报名' : '参赛中'}
                              </Badge>
                            ) : (
                              <Badge variant="outline" tone="neutral">
                                {isExamRule(tdoc.rule) ? '未报名' : '未参赛'}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-right text-sm text-fg-muted">
                            {ts.startAt ? formatDateTime(ts.startAt, bs.locale) : '-'}
                          </TableCell>
                          <TableCell className="text-right text-sm text-fg-muted">
                            {ts.endAt ? formatDateTime(ts.endAt, bs.locale) : '-'}
                          </TableCell>
                          <TableCell className="text-center">
                            {showManualStar ? (
                              <form method="post" className="inline">
                                <input type="hidden" name="operation" value="rank" />
                                <input type="hidden" name="uid" value={String(ts.uid)} />
                                <Button type="submit" variant="ghost" size="sm">
                                  {ts.unrank ? '恢复正式' : '打星'}
                                </Button>
                              </form>
                            ) : null}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                    {tsdocs.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5} className="py-6 text-center text-sm text-fg-muted">
                          {isExamRule(tdoc.rule) ? '暂无考生' : '暂无选手'}
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : null}
          </> : null}
        </div>
      </ContestManagementChrome>
    </ContestPage>
  );
}

/* ---------- Contest Balloon ---------- */

/** JSON-serialized balloon task document. */
interface BalloonDoc {
  _id?: string;
  uid?: number;
  pid?: number | string;
  first?: boolean;
  /** Uid of the deliverer once the balloon has been sent. */
  sent?: number;
  sentAt?: string;
  contestTeamId?: string;
}
/** Team projection shipped in `data.teamDict` for team-mode balloons. */
interface ContestTeamBrief {
  teamId?: string;
  name?: string;
  captainUid?: number;
  memberUids?: number[];
}

export function ContestBalloonPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ContestBalloonPageData;
  const tdoc: ContestDoc = data.tdoc || {};
  const bdocs: BalloonDoc[] = data.bdocs || [];
  const pdict: Record<string, ProblemBrief> = data.pdict || {};
  const udict: Record<string, GenericUserDoc> = bs.udict || data.udict || {};
  const teamDict: Record<string, ContestTeamBrief> = data.teamDict || {};
  const tid = tdoc.docId || tdoc._id;
  const contestUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: String(tid) });
  const [balloonRows, setBalloonRows] = useState<BalloonColorRow[]>(() => normalizeBalloonRows(tdoc, pdict));
  const [balloonTab, setBalloonTab] = useState<'pending' | 'sent' | 'all'>('pending');
  const pendingBalloons = bdocs.filter((b) => !b.sent);
  const sentBalloons = bdocs.filter((b) => b.sent);
  const visibleBalloons = balloonTab === 'pending' ? pendingBalloons : balloonTab === 'sent' ? sentBalloons : bdocs;

  const updateBalloonRow = (pid: string, patch: Partial<BalloonColorRow>) => {
    setBalloonRows((rows) => rows.map((row) => (row.pid === pid ? { ...row, ...patch } : row)));
  };

  return (
    <ContestPage width="full">
      <ContestPageHeader
        title="气球分发"
        description={tdoc.title}
        breadcrumb={(
          <Button asChild variant="ghost" size="icon">
            <a href={contestUrl} aria-label="返回">
              <ArrowLeft className="size-4" />
            </a>
          </Button>
        )}
      />
      <ContestManagementChrome tdoc={tdoc} active="balloon">
        <div className="space-y-4">
          <div className="-mx-1 overflow-x-auto px-1">
            <MiniTabs
              value={balloonTab}
              onValueChange={setBalloonTab}
              items={[
                { value: 'pending', label: '待处理', count: pendingBalloons.length, icon: Clock },
                { value: 'sent', label: '已送达', count: sentBalloons.length, icon: CheckCircle2 },
                { value: 'all', label: '全部', count: bdocs.length, icon: Trophy },
              ]}
              size="md"
              aria-label="气球任务"
            />
          </div>

          {balloonRows.length > 0 && (
            <div className="rounded-lg border border-line bg-surface p-4">
              <form method="post" className="space-y-3">
                <input type="hidden" name="operation" value="set_color" />
                <input type="hidden" name="color" value={serializeBalloonRows(balloonRows)} readOnly />
                <div className="flex min-w-0 items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-sm font-medium">题目气球配置</h2>
                    <p className="text-xs text-fg-subtle">为每道题设置发放时显示的颜色和气球名称。</p>
                  </div>
                  <Button type="submit" variant="primary" size="sm">
                    <Palette className="size-3.5" />
                    保存颜色
                  </Button>
                </div>
                <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                  {balloonRows.map((row) => (
                    <div key={row.pid} className="grid gap-2 rounded-md bg-surface-sunken p-3">
                      <div className="flex items-center gap-2">
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-line bg-bg text-xs font-semibold">
                          {row.label}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">{row.title}</p>
                          <p className="text-xs text-fg-subtle">P{row.pid}</p>
                        </div>
                      </div>
                      <div className="grid grid-cols-[2.75rem_1fr] gap-2">
                        {/* ds-allow DS005: 没有颜色选择组件，气球颜色必须用原生 color input 写入配置 */}
                        <input
                          type="color"
                          value={row.color}
                          className="h-8 w-10 cursor-pointer rounded-md border border-line bg-surface p-1"
                          onChange={(e) => updateBalloonRow(row.pid, { color: e.target.value })}
                          aria-label={`${row.label} 题气球颜色`}
                        />
                        <Input value={row.name} onChange={(e) => updateBalloonRow(row.pid, { name: e.target.value })} placeholder="气球名称" />
                      </div>
                    </div>
                  ))}
                </div>
              </form>
            </div>
          )}

          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-24">状态</TableHead>
                    <TableHead className="w-28">编号</TableHead>
                    <TableHead>题目</TableHead>
                    <TableHead className="w-44">队伍 / 提交者</TableHead>
                    <TableHead className="w-36">送达者</TableHead>
                    <TableHead className="w-28 text-center">奖励</TableHead>
                    <TableHead className="w-20 text-center">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleBalloons.map((b) => {
                    const u = getUser(udict, b.uid);
                    const team = b.contestTeamId ? teamDict[String(b.contestTeamId)] : null;
                    const sentBy = getUser(udict, b.sent);
                    const p: ProblemBrief = pdict[String(b.pid)] || {};
                    const index = (tdoc.pids || []).map(String).indexOf(String(b.pid));
                    const config: ContestBalloonConfig | string = (tdoc.balloon || {})[String(b.pid)] || {};
                    const sent = Boolean(b.sent);
                    const submitTime = formatObjectIdTime(b._id, bs.locale);
                    return (
                      <TableRow key={String(b._id)}>
                        <TableCell>
                          <Badge variant="outline" tone={sent ? 'success' : 'warning'}>
                            {sent ? '已送达' : '待处理'}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-xs text-fg-subtle">{String(b._id || '').slice(0, 8) || '-'}</TableCell>
                        <TableCell className="min-w-0 text-sm">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="size-3 shrink-0 rounded-full border border-line"
                              style={{ backgroundColor: typeof config === 'object' ? config.color : undefined }}
                            />
                            <span className="shrink-0 font-semibold">{getAlphabeticId(index)}</span>
                            <span className="min-w-0 truncate">
                              {typeof config === 'object' && config.name ? config.name : p.title || `P${b.pid}`}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell className="text-sm">
                          <div>{team?.name || u?.uname || `UID ${b.uid}`}</div>
                          {team ? <div className="text-xs text-fg-subtle">提交者：{u?.uname || `UID ${b.uid}`}</div> : null}
                          {submitTime && <div className="text-xs text-fg-subtle">{submitTime}</div>}
                        </TableCell>
                        <TableCell className="text-sm">
                          {sentBy ? (
                            <>
                              <div>{sentBy.uname || `UID ${b.sent}`}</div>
                              {b.sentAt && <div className="text-xs text-fg-subtle">{formatDateTime(b.sentAt, bs.locale)}</div>}
                            </>
                          ) : (
                            '-'
                          )}
                        </TableCell>
                        <TableCell className="text-center text-xs text-fg-subtle">{b.first ? '首个通过' : '-'}</TableCell>
                        <TableCell className="text-center">
                          {!sent && (
                            <form method="post" className="inline">
                              <input type="hidden" name="operation" value="done" />
                              <input type="hidden" name="balloon" value={String(b._id)} />
                              <Button type="submit" variant="ghost" size="sm">
                                完成
                              </Button>
                            </form>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                  {visibleBalloons.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={7} className="py-6 text-center text-sm text-fg-muted">
                        暂无气球任务
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      </ContestManagementChrome>
    </ContestPage>
  );
}

/* ---------- Contest Clarification ---------- */

export function ContestClarificationPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ContestClarificationPageData;
  const tdoc: ContestDoc = data.tdoc || {};
  const tcdocs: ClarificationDoc[] = data.tcdocs || [];
  const pdict: Record<string, ProblemBrief> = data.pdict || {};
  const udict: Record<string, GenericUserDoc> = bs.udict || data.udict || {};
  const tid = tdoc.docId || tdoc._id;
  const contestUrl = replaceRouteTokens(bs.urls.contestDetail, { TID: String(tid) });
  const pids: number[] = tdoc.pids || [];
  const [clarificationTab, setClarificationTab] = useState<'broadcast' | 'pending' | 'all'>('all');
  const pendingClarifications = tcdocs.filter((tc) => tc.owner && (!Array.isArray(tc.reply) || tc.reply.length === 0));
  const visibleClarifications = clarificationTab === 'pending' ? pendingClarifications : tcdocs;

  return (
    <ContestPage width="wide">
      <ContestPageHeader
        title="答疑管理"
        description={tdoc.title}
        breadcrumb={(
          <Button asChild variant="ghost" size="icon">
            <a href={contestUrl} aria-label="返回">
              <ArrowLeft className="size-4" />
            </a>
          </Button>
        )}
      />
      <ContestManagementChrome tdoc={tdoc} active="clarification">
        <div className="space-y-4">
          <div className="-mx-1 overflow-x-auto px-1">
            <MiniTabs
              value={clarificationTab}
              onValueChange={setClarificationTab}
              items={[
                { value: 'broadcast', label: '广播', icon: MessageSquare },
                { value: 'pending', label: '待回复', count: pendingClarifications.length, icon: HelpCircle },
                { value: 'all', label: '全部答疑', count: tcdocs.length, icon: ListChecks },
              ]}
              size="md"
              aria-label="答疑管理"
            />
          </div>

          {clarificationTab === 'broadcast' ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">发布通知</CardTitle>
              </CardHeader>
              <CardContent>
                <form method="post" className="space-y-3">
                  <input type="hidden" name="operation" value="clarification" />
                  <div className="grid gap-3 sm:grid-cols-3">
                    <SimpleSelect
                      name="subject"
                      defaultValue="0"
                      className="sm:col-span-1"
                      options={[
                        { value: '0', label: '通用通知' },
                        { value: '-1', label: '技术问题' },
                        ...pids.map((pid, idx) => {
                          const p: ProblemBrief = pdict[String(pid)] || {};
                          return {
                            value: String(pid),
                            label: `${getAlphabeticId(idx)} — ${p.title || `P${pid}`}`,
                          };
                        }),
                      ]}
                    />
                    <div className="hidden sm:col-span-2 sm:block" />
                    <div className="sm:col-span-3">
                      <MarkdownEditor name="content" value="" minHeight={180} preferredLang={bs.locale} />
                    </div>
                  </div>
                  <Button type="submit" variant="primary">
                    <MessageSquare className="mr-1 size-4" />
                    发送
                  </Button>
                </form>
              </CardContent>
            </Card>
          ) : null}

          {clarificationTab !== 'broadcast' && visibleClarifications.length > 0 ? (
            <div className="space-y-3">
              {visibleClarifications.map((tc) => {
                const u = getUser(udict, tc.owner);
                return (
                  <Card key={String(tc._id)}>
                    <CardContent className="p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <Avatar className="size-6 shrink-0">
                          <AvatarFallback className="text-2xs">{makeInitials(u?.uname || '?')}</AvatarFallback>
                        </Avatar>
                        <span className="min-w-0 truncate text-sm font-medium">{u?.uname || '管理员'}</span>
                        <Badge variant="outline" className="min-w-0 max-w-full shrink truncate">
                          {clarificationSubjectLabel(tdoc, pdict, tc.subject)}
                        </Badge>
                        <span className="ml-auto truncate text-xs text-fg-subtle">{tc.updateAt ? formatRelativeTime(tc.updateAt, bs.locale) : ''}</span>
                      </div>
                      <MarkdownView content={tc.content || ''} className="mt-3" preferredLang={bs.locale} />
                      {Array.isArray(tc.reply) && tc.reply.length > 0 ? (
                        <div className="mt-3 space-y-2 border-l pl-3">
                          {tc.reply.map((reply) => (
                            <div key={String(reply._id || reply.content)} className="rounded-md bg-surface-sunken p-3">
                              <div className="mb-1 text-xs text-fg-subtle">
                                Jury{reply._id ? ` · ${formatObjectIdTime(reply._id, bs.locale)}` : ''}
                              </div>
                              <MarkdownView content={reply.content || ''} preferredLang={bs.locale} />
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {tc.owner ? (
                        <form method="post" className="mt-4 space-y-2 border-t pt-3">
                          <input type="hidden" name="operation" value="clarification" />
                          <input type="hidden" name="did" value={String(tc._id)} />
                          <MarkdownEditor name="content" value="" minHeight={140} preferredLang={bs.locale} />
                          <Button type="submit" size="sm" variant="secondary">
                            回复
                          </Button>
                        </form>
                      ) : null}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          ) : clarificationTab !== 'broadcast' ? (
            <Card>
              <CardContent className="py-8 text-center text-sm text-fg-muted">暂无答疑</CardContent>
            </Card>
          ) : null}
        </div>
      </ContestManagementChrome>
    </ContestPage>
  );
}

/* ---------- Contest Print ---------- */

/** JSON-serialized print task document. */
interface PrintTaskDoc {
  _id?: string;
  owner?: number;
  title?: string;
  content?: string;
  status?: string;
}
/** Response envelope of the print-page POST operations. */
interface PrintOperationResponse {
  tasks?: PrintTaskDoc[];
  udict?: Record<string, GenericUserDoc>;
  task?: PrintTaskDoc;
  udoc?: GenericUserDoc;
}

function ContestPrintChrome({ examMode, tdoc, children }: { examMode: boolean; tdoc: ContestDoc; children: React.ReactNode }) {
  return examMode ? <>{children}</> : <ContestManagementChrome tdoc={tdoc} active="print">{children}</ContestManagementChrome>;
}

function isPrintAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError';
}

function cancellablePrintSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timerId);
      resolve();
    };
    const timerId = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function ContestPrintPage() {
  const management = useContestManagement();
  const bs = useBootstrap();
  const data = bs.page.data as ContestPrintPageData;
  const tdoc: ContestDoc = data.tdoc || {};
  const tid = tdoc.docId || tdoc._id;
  const urls = examModeUrls(bs);
  const contestUrl = urls?.overview || replaceRouteTokens(bs.urls.contestDetail, { TID: String(tid) });
  const isPrintAdmin = data.isAdmin === true;
  const canSubmitPrint = data.canSubmitPrint === true;
  const [tasks, setTasks] = useState<PrintTaskDoc[]>([]);
  const [udict, setUdict] = useState<Record<string, GenericUserDoc>>({});
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [kioskEnabled, setKioskEnabled] = useState(false);
  const [printTab, setPrintTab] = useState<'submit' | 'queue' | 'kiosk'>('queue');
  const mountedRef = useRef(true);
  const printTimersRef = useRef<Set<number>>(new Set());
  const printWindowsRef = useRef<Map<Window, () => void>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    const timers = printTimersRef.current;
    const windows = printWindowsRef.current;
    return () => {
      mountedRef.current = false;
      for (const timerId of timers) {
        window.clearTimeout(timerId);
      }
      timers.clear();
      for (const [win, cleanup] of windows) {
        cleanup();
        try {
          if (!win.closed) win.close();
        } catch {
          // Ignore popup close failures on unmount.
        }
      }
      windows.clear();
    };
  }, []);

  const postPrintOperation = async (
    payload: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<PrintOperationResponse> => {
    const response = await fetchHydroResponse(management?.endpoint ?? window.location.href, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
      body: new URLSearchParams(payload),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error(await readHydroResponseError(response, '打印操作失败'));
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error('打印操作响应不是有效 JSON');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('打印操作响应不是有效对象');
    return body as PrintOperationResponse;
  };

  const refreshTasks = async (signal?: AbortSignal) => {
    if (!mountedRef.current || signal?.aborted) return;
    setLoadingTasks(true);
    try {
      const result = await postPrintOperation({ operation: 'get_print_task' }, signal);
      if (!mountedRef.current || signal?.aborted) return;
      setTasks(result.tasks || []);
      setUdict(result.udict || {});
    } finally {
      if (mountedRef.current) {
        setLoadingTasks(false);
      }
    }
  };

  const printTask = (task: PrintTaskDoc, owner: Partial<GenericUserDoc>) => {
    if (!mountedRef.current) return;
    const printWindow = window.open('', '_blank', 'width=800,height=600,popup=1');
    if (!printWindow) return;
    const lines = String(task.content || '').split('\n');
    const clipped: string[] = [];
    let visualLines = 0;
    for (const line of lines) {
      visualLines += Math.max(1, Math.ceil(line.length / 100));
      if (visualLines > 300) break;
      clipped.push(line);
    }
    printWindow.document.write(`
      <!doctype html>
      <html>
        <head>
          <title>${escapeHtml(task.title || 'Print')}</title>
          <style>
            body { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; margin: 12px; font-size: 13px; line-height: 1.35; }
            .header { border-bottom: 1px solid gray; margin-bottom: 10px; padding-bottom: 6px; }
            .meta { display: flex; justify-content: space-between; gap: 16px; }
            pre { white-space: pre-wrap; word-break: break-word; margin: 0; }
          </style>
        </head>
        <body>
          <div class="header">
            <div class="meta">
              <span>[${escapeHtml(owner.uname || `UID ${task.owner}`)}] ${escapeHtml(owner.school || '')} ${escapeHtml(owner.displayName || '')}</span>
              <span>${escapeHtml(formatObjectIdTime(task._id, bs.locale))}</span>
            </div>
            <div class="meta">
              <span>Filename: ${escapeHtml(task.title || '')}</span>
              <span>By Hydro</span>
            </div>
          </div>
          <pre>${escapeHtml(clipped.join('\n'))}</pre>
        </body>
      </html>
    `);
    printWindow.document.close();

    let closed = false;
    const detachListener = () => {
      if (typeof printWindow.removeEventListener === 'function') {
        printWindow.removeEventListener('afterprint', closePrintWindow);
      }
    };
    const closePrintWindow = () => {
      if (closed) return;
      closed = true;
      detachListener();
      printWindowsRef.current.delete(printWindow);
      try {
        if (!printWindow.closed) printWindow.close();
      } catch {
        // Ignore popup close failures.
      }
    };
    printWindowsRef.current.set(printWindow, detachListener);
    if (typeof printWindow.addEventListener === 'function') {
      printWindow.addEventListener('afterprint', closePrintWindow, { once: true });
    }
    const timerId = window.setTimeout(() => {
      printTimersRef.current.delete(timerId);
      if (!mountedRef.current) {
        closePrintWindow();
        return;
      }
      try {
        if (!printWindow.closed) printWindow.print();
        else closePrintWindow();
      } catch {
        closePrintWindow();
      }
    }, 300);
    printTimersRef.current.add(timerId);
  };

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    refreshTasks(controller.signal).catch((error: unknown) => {
      if (!active || controller.signal.aborted || isPrintAbortError(error)) return;
      console.error('contest print tasks load failed', { tid, error });
      void alertDialog(error instanceof Error ? error.message : '打印任务没有加载出来。');
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (!kioskEnabled) return undefined;
    const controller = new AbortController();
    let active = true;
    const loop = async () => {
      while (active && !controller.signal.aborted) {
        try {
          const result = await postPrintOperation({ operation: 'allocate_print_task' }, controller.signal);
          if (!active || controller.signal.aborted) break;
          if (result.task) {
            printTask(result.task, result.udoc || {});
            await postPrintOperation(
              { operation: 'update_print_task', taskId: String(result.task._id), status: 'printed' },
              controller.signal,
            );
            if (!active || controller.signal.aborted) break;
            await refreshTasks(controller.signal);
            if (!active || controller.signal.aborted) break;
          } else {
            await cancellablePrintSleep(5000, controller.signal);
          }
        } catch (error: unknown) {
          if (!active || controller.signal.aborted || isPrintAbortError(error)) break;
          await cancellablePrintSleep(5000, controller.signal);
        }
      }
    };
    void loop();
    return () => {
      active = false;
      controller.abort();
    };
  }, [kioskEnabled]);

  return (
    <ContestPage width="wide">
      <ContestPageHeader
        title="打印服务"
        description={tdoc.title}
        breadcrumb={(
          <Button asChild variant="ghost" size="icon">
            <a href={contestUrl} aria-label="返回">
              <ArrowLeft className="size-4" />
            </a>
          </Button>
        )}
      />
      <ContestPrintChrome examMode={Boolean(urls)} tdoc={tdoc}>
        <div className="space-y-4">
          <div className="-mx-1 overflow-x-auto px-1">
            <MiniTabs
              value={printTab === 'submit' && !canSubmitPrint ? 'queue' : printTab}
              onValueChange={setPrintTab}
              items={[
                ...(canSubmitPrint ? [{ value: 'submit' as const, label: '提交打印', icon: Upload }] : []),
                { value: 'queue', label: '打印队列', count: tasks.length, icon: FileText },
                { value: 'kiosk', label: '打印亭', icon: Printer, disabled: !isPrintAdmin },
              ]}
              size="md"
              aria-label="打印服务"
            />
          </div>

          {canSubmitPrint && printTab === 'submit' ? (
            <Card>
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <CardTitle className="flex min-w-0 items-center gap-2 text-sm">
                  <Printer className="size-4 shrink-0" />
                  提交打印
                </CardTitle>
                <form method="post" encType="multipart/form-data" className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                  <input type="hidden" name="operation" value="print" />
                  <input type="file" name="file" className="max-w-full min-w-0 text-xs" />
                  <Button type="submit" size="sm" variant="secondary">
                    <Upload className="mr-1 size-3.5" />
                    上传文件
                  </Button>
                </form>
              </CardHeader>
              <CardContent>
                <form method="post" className="space-y-4">
                  <input type="hidden" name="operation" value="print" />
                  <div className="space-y-1.5">
                    <label htmlFor="title" className="text-sm font-medium">
                      标题
                    </label>
                    <Input id="title" name="title" placeholder="文件标题" required />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium">内容</label>
                    <Textarea
                      name="content"
                      rows={12}
                      className="font-mono"
                      placeholder="粘贴要打印的代码或文本..."
                      required
                    />
                  </div>
                  <Button type="submit" variant="primary">
                    <Printer className="size-4" />
                    提交打印
                  </Button>
                </form>
              </CardContent>
            </Card>
          ) : null}

          {printTab === 'kiosk' && isPrintAdmin ? (
            <Card>
              <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div>
                  <p className="text-sm font-medium">打印亭模式</p>
                  <p className="text-xs text-fg-subtle">开启后自动领取待打印任务、打开系统打印对话并标记为已打印。</p>
                </div>
                <Button type="button" variant={kioskEnabled ? 'soft' : 'secondary'} onClick={() => setKioskEnabled((value) => !value)}>
                  <Printer className="mr-1 size-4" />
                  {kioskEnabled ? '打印亭已开启' : '开启打印亭'}
                </Button>
              </CardContent>
            </Card>
          ) : null}

          {printTab !== 'submit' ? (
            <Card>
              <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <CardTitle className="flex min-w-0 items-center gap-2 text-sm">
                  <FileText className="size-4 shrink-0" />
                  打印队列
                </CardTitle>
                <Button type="button" size="sm" variant="secondary" onClick={() => refreshTasks().catch((error) => void alertDialog(error instanceof Error ? error.message : String(error)))}>
                  <RefreshCw className="mr-1 size-3.5" />
                  {loadingTasks ? '刷新中' : '刷新'}
                </Button>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-5">用户</TableHead>
                      <TableHead>标题</TableHead>
                      <TableHead className="w-40">时间</TableHead>
                      <TableHead className="w-24 text-center">状态</TableHead>
                      {isPrintAdmin && <TableHead className="w-24 pr-5 text-right">操作</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tasks.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={isPrintAdmin ? 5 : 4} className="py-8 text-center text-sm text-fg-muted">
                          暂无打印任务
                        </TableCell>
                      </TableRow>
                    ) : (
                      tasks.map((task) => {
                        const owner: Partial<GenericUserDoc> = udict[String(task.owner)] || {};
                        return (
                          <TableRow key={String(task._id)}>
                            <TableCell className="pl-5 text-sm">{owner.uname || `UID ${task.owner}`}</TableCell>
                            <TableCell className="min-w-0 truncate font-mono text-sm">{task.title || '—'}</TableCell>
                            <TableCell className="text-sm text-fg-muted">{formatObjectIdTime(task._id, bs.locale) || '—'}</TableCell>
                            <TableCell className="text-center">
                              <Badge variant="outline" tone={String(task.status).includes('printed') ? 'success' : 'neutral'}>
                                {String(task.status || 'pending')}
                              </Badge>
                            </TableCell>
                            {isPrintAdmin && (
                              <TableCell className="pr-5 text-right">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"

                                  onClick={() =>
                                    postPrintOperation({ operation: 'update_print_task', taskId: String(task._id), status: 'pending' })
                                      .then(() => refreshTasks())
                                      .catch((error) => void alertDialog(error instanceof Error ? error.message : String(error)))
                                  }
                                >
                                  重新打印
                                </Button>
                              </TableCell>
                            )}
                          </TableRow>
                        );
                      })
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : null}
        </div>
      </ContestPrintChrome>
    </ContestPage>
  );
}
