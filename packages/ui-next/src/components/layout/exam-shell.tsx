/**
 * ExamShell — standalone SPA chrome used by all /exam-mode/* pages.
 *
 * Distinct from the OJ AppShell: there is no main-site sidebar, no breadcrumb
 * to /problems / /contests, and no domain selector. Students log in from the
 * Qt client and are dropped straight into this shell.
 *
 * Two layouts:
 *  - Home: top bar only + content (used by ExamModeHomePage).
 *  - Exam detail: top bar + section nav (概览/题目/公告/排名).
 *    md+: thin square icon rail. <md: bottom horizontally scrollable tabs.
 *    The items deep-link via hash (#overview / #problems / ...).
 */
import { isRecord } from '@hydrooj/common';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Bell, ClipboardList, Code2, ListOrdered, MessageSquare, Monitor, Moon, Printer, Sun, Swords, Trophy, type LucideIcon } from 'lucide-react';
import { VigilFinishDialog } from '@/components/layout/vigil-finish';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, formatHydroErrorResponse } from '@/lib/error-presenter';
import { useExamControlContext, type StudentExamControlStatus } from '@/lib/exam-control-poller';
import { examModeTidFromPath } from '@/lib/exam-mode-path';
import { examServerClock } from '@/lib/exam-server-clock';
import { type ClientRound } from '@/lib/vigil-finish';
import { cn } from '@/lib/cn';
import { useThemePreference, type ThemePreference } from '@/lib/theme';
import { TeamCodeSnapshotDrawer } from '@/components/team-code-snapshots';
import { Button } from '@/components/ui/button';
import { alertDialog } from '@/components/ui/dialog';
import { Menu, type MenuItem } from '@/components/ui/menu';
import { MiniTabs, type MiniTabItem } from '@/components/ui/mini-tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import { toast, ToastProvider } from '@/components/ui/toast';
import { readTeamExamModeContext, TeamExamModeSummary } from '@/components/team-exam-mode';
import { useRecordSocket } from '@/hooks/use-record-socket';

export const EXAM_SELECT_FALLBACK_ERROR = '进入考试失败，请稍后重试或联系监考教师。';
const CJK_RE = /[\u4E00-\u9FFF]/;

const EXAM_SELECT_REASON_MESSAGES: Record<string, string> = {
  client_session_required: '请通过监考客户端登录后再选择考试。',
  invalid_contest_id: '考试编号无效。',
  invalid_request_id: '缺少审批请求编号。',
  invalid_takeover_session_id: '接管会话编号无效。',
  invalid_selection_request: '选场请求参数无效，请刷新页面后重试。',
  request_id_required: '缺少审批请求编号。',
  contest_not_found: '未找到该考试或考试尚未开放。',
  contest_not_published: '未找到该考试或考试尚未开放。',
  contest_hidden: '未找到该考试或考试尚未开放。',
  contest_unknown: '目标考试未同步到监考服务，请联系考务人员。',
  contest_domain_mismatch: '目标考试不属于当前域。',
  collaborator_cannot_attend: '你是本场考试的协作者，不能以正式学生身份参加。',
  not_assigned: '你不在本场考试允许的参赛范围内。',
  scope_miss: '你不在本场考试允许的参赛范围内。',
  invitation_required: '本场考试需要邀请码，请先完成报名。',
  course_exam_gate_blocked: '尚未满足本场考试的前置学习要求。',
  student_finished: '你已完成本场考试交卷，无法再次进入。如需重进请联系监考老师重置。',
  student_finish_pending: '你正在主动结束当前考试，请等待确认完成后再操作。',
  contest_ended: '本场考试已结束，无法进入。',
  not_in_window: '当前尚未到本场考试的入场时间，请稍候。',
  outside_selector_horizon: '当前尚未到本场考试的入场时间，请稍候。',
  contest_not_in_client_login_window: '尚未进入本场考试的客户端登录时间窗。',
  active_team_required: '你尚未加入本场团队赛的有效队伍。',
  team_batch_not_finalized: '本场团队赛分队尚未定版，请联系考务。',
  team_role_mismatch: '队伍角色状态已变化，请刷新后重试。',
  team_session_active_on_another_machine: '检测到你在另一台机器存在本场团队赛的活跃会话，请确认是否接管。',
  temporary_user_contest_locked: '临时账号仅限参加获批的单场考试，不能切换到其他考试。',
  client_protocol_too_old: '当前监考客户端版本过低，请更新后再进入本场团队赛。',
  session_not_found: '客户端考试会话已失效，请重新登录监考客户端。',
  session_not_active: '客户端考试会话已失效，请重新登录监考客户端。',
  session_id_required: '客户端考试会话已失效，请重新登录监考客户端。',
  session_rebind_failed: '客户端考试会话绑定失败，请重新登录监考客户端。',
  session_owner_mismatch: '当前会话与登录账号不一致，请重新登录监考客户端。',
  machine_mismatch: '当前会话与终端设备不一致，请重新登录监考客户端。',
  session_domain_mismatch: '当前会话所属域与目标考试不一致。',
  session_contest_mismatch: '当前会话已切换到其他考试场次，请刷新后重试。',
  takeover_target_changed: '原机器会话状态已变化，请重新尝试进入考试。',
  active_session_conflict: '检测到并发会话冲突，请稍后重试。',
  request_not_found: '未找到对应的入场审批记录，请重新发起申请。',
  request_session_mismatch: '审批记录与当前客户端会话不匹配，请重新发起申请。',
  rejected_by_proctor: '监考教师已驳回你的入场申请，如有疑问请联系现场监考教师。',
  rejected: '监考教师已驳回你的入场申请，如有疑问请联系现场监考教师。',
  timed_out: '入场审批请求已超时，请重新点击进入考试。',
  switch_endpoint_ineligible: '当前终端不符合本场考试准入或换机条件，请联系监考教师。',
  switch_push_failed: '未能将场次切换同步到考试客户端，请检查客户端连接后重试。',
  endpoint_school_mismatch: '当前终端所属学校与本场考试不匹配，请联系监考教师。',
  endpoint_not_registered: '当前终端未在监考系统登记，请联系监考教师。',
  endpoint_seat_binding_required: '当前终端未完成机位绑定，无法进入本场考试。',
  endpoint_ineligible: '当前终端不符合本场考试准入条件，请联系监考教师。',
  exam_network_execution_ambiguous: '当前考场网络锁活动存在冲突，请联系监考教师处理。',
  endpoint_eligibility_unavailable: '暂时无法核验终端准入资格，请稍后重试。',
  endpoint_seat_binding_unavailable: '暂时无法核验终端机位绑定状态，请稍后重试。',
  exam_network_lock_unavailable: '考场网络锁服务暂时不可用，请稍后重试或联系监考教师。',
  exam_network_lock_reconcile_failed: '单机网络锁同步失败，已阻断入场，请联系监考教师。',
  contest_attend_failed: '自动报名本场考试失败，请联系考务。',
  vigil_unavailable: '监考服务暂时不可用，请稍后重试或联系监考教师。',
};

function readExamSelectString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveSafeExamRedirect(raw: unknown, fallbackPath: string): string {
  const candidate = readExamSelectString(raw);
  if (candidate && candidate.startsWith('/') && !candidate.startsWith('//')) {
    return domainPath(candidate);
  }
  return domainPath(fallbackPath);
}

function formatWaitUntilHint(waitUntil: unknown): string {
  const iso = readExamSelectString(waitUntil);
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  try {
    const formatted = new Date(parsed).toLocaleTimeString('zh-CN', { hour12: false });
    return `（请于 ${formatted} 后重试）`;
  } catch {
    return '';
  }
}

export function formatExamSelectErrorMessage(reason: unknown, message: unknown, waitUntil?: unknown): string {
  const rawMessage = readExamSelectString(message);
  const rawReason = readExamSelectString(reason);
  const waitHint = formatWaitUntilHint(waitUntil);
  if (rawMessage && CJK_RE.test(rawMessage)) {
    return waitHint && !rawMessage.includes('重试') ? `${rawMessage}${waitHint}` : rawMessage;
  }
  if (rawReason) {
    const mapped = EXAM_SELECT_REASON_MESSAGES[rawReason];
    if (mapped) return `${mapped}${waitHint}`;
  }
  return `${EXAM_SELECT_FALLBACK_ERROR}${waitHint}`;
}

const THEME_TABS: MiniTabItem<ThemePreference>[] = [
  { value: 'light', label: null, ariaLabel: '亮色', icon: Sun },
  { value: 'dark', label: null, ariaLabel: '暗色', icon: Moon },
  { value: 'system', label: null, ariaLabel: '跟随系统', icon: Monitor },
];

export type ExamSection = 'overview' | 'problems' | 'announcements' | 'discussion' | 'ranking' | 'print';

interface ExamSidebarItem {
  key: ExamSection;
  label: string;
  icon: LucideIcon;
}

interface ExamShellModeData {
  allowPrint?: boolean;
  beginAt?: string;
  clientRound?: unknown;
  endAt?: string;
  previewMode?: boolean;
  section?: ExamSection;
  student?: {
    studentId?: string;
    realName?: string;
  };
  switchContests?: unknown;
  tid?: unknown;
  title?: string;
  urls?: Record<string, string | undefined>;
  [key: string]: unknown;
}

function parseClientRound(raw: unknown): ClientRound | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null;
  if (raw.mode !== 'regular' && raw.mode !== 'supplement') return null;
  return { id: raw.id, mode: raw.mode };
}

function resolveContestShellRound(
  rawClientRound: unknown,
  control: StudentExamControlStatus | null,
): ClientRound | null {
  const fallback = parseClientRound(rawClientRound);
  if (!control) return fallback;
  if (control.entryStage === 'supplement_answering') {
    const id = control.roundId ?? fallback?.id;
    return id ? { id, mode: 'supplement' } : null;
  }
  if (control.roundState === 'open') {
    const id = control.roundId ?? fallback?.id;
    return id ? { id, mode: 'regular' } : null;
  }
  return null;
}

interface ExamSwitchContest {
  id: string;
  title: string;
}

interface ExamShellPageData {
  examMode?: ExamShellModeData;
  tdoc?: { title?: string; beginAt?: string | Date; endAt?: string | Date };
  paperStarted?: boolean;
  contestBeginAt?: string | Date;
  contestEndAt?: string | Date;
}

function examShellClockIso(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return undefined;
}

function readSwitchContests(value: unknown): ExamSwitchContest[] {
  if (!Array.isArray(value)) return [];
  const rows: ExamSwitchContest[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { id?: unknown; title?: unknown };
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    if (!id || !title) continue;
    rows.push({ id, title });
  }
  return rows;
}

const EXAM_SIDEBAR: ExamSidebarItem[] = [
  { key: 'overview', label: '概览', icon: ClipboardList },
  { key: 'problems', label: '题目', icon: ListOrdered },
  { key: 'announcements', label: '公告', icon: Bell },
  { key: 'ranking', label: '排名', icon: Trophy },
];

const CLIENT_WORKSPACE_SIDEBAR: ExamSidebarItem[] = [
  { key: 'overview', label: '概览', icon: ClipboardList },
  { key: 'problems', label: '题目', icon: ListOrdered },
  { key: 'announcements', label: '公告', icon: Bell },
  { key: 'discussion', label: '讨论', icon: MessageSquare },
  { key: 'ranking', label: '排名', icon: Trophy },
  { key: 'print', label: '打印', icon: Printer },
];

/**
 * Formats a ms duration into `HH:MM:SS`.
 * Negative durations clamp to `00:00:00`.
 */
const COUNTDOWN_WARN_PREFIX = 'krypton.exam-countdown-warn:';

type CountdownWarnSlot = 'five' | 'one';

function countdownWarnStorageKey(contestKey: string, slot: CountdownWarnSlot): string {
  return `${COUNTDOWN_WARN_PREFIX}${contestKey}:${slot}`;
}

function countdownWarnWasShown(contestKey: string, slot: CountdownWarnSlot): boolean {
  try {
    return sessionStorage.getItem(countdownWarnStorageKey(contestKey, slot)) === '1';
  } catch {
    return false;
  }
}

function rememberCountdownWarn(contestKey: string, slot: CountdownWarnSlot): void {
  try {
    sessionStorage.setItem(countdownWarnStorageKey(contestKey, slot), '1');
    if (slot === 'one') sessionStorage.setItem(countdownWarnStorageKey(contestKey, 'five'), '1');
  } catch {
    // Private mode still has the in-memory ref for this mount.
  }
}

function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00:00';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Live-updating "剩余时间" for the exam top bar.
 * The zero point is the server `generatedAt` from this page load. Ticks add
 * local elapsed time and do not request the server again.
 * Exam paper bootstrap projects the personal stop onto `tdoc.endAt`;
 * programming workspace keeps the shared contest `tdoc.endAt`.
 * `examMode` is only a fallback for pages that do not ship `tdoc`.
 * Color follows remaining time: text-fg, then warning at 5 minutes, danger at 1 minute.
 */
function ExamCountdown() {
  const bs = useBootstrap();
  const data = (bs.page.data || {}) as ExamShellPageData;
  const examMode = data.examMode || {};
  const wallClock = data.paperStarted === false;
  const beginIso = wallClock
    ? examShellClockIso(data.contestBeginAt) ?? examShellClockIso(data.tdoc?.beginAt) ?? examMode.beginAt
    : examShellClockIso(data.tdoc?.beginAt) ?? examMode.beginAt;
  const endIso = wallClock
    ? examShellClockIso(data.contestEndAt) ?? examShellClockIso(data.tdoc?.endAt) ?? examMode.endAt
    : examShellClockIso(data.tdoc?.endAt) ?? examMode.endAt;
  const clock = useMemo(() => examServerClock(bs.generatedAt), [bs.generatedAt]);
  const contestKey = `${typeof examMode.tid === 'string' && examMode.tid.trim() ? examMode.tid.trim() : 'contest'}:${endIso || ''}`;
  const [now, setNow] = useState(() => clock.now());
  const warnedRef = useRef({ five: false, one: false });
  useEffect(() => {
    warnedRef.current = {
      five: countdownWarnWasShown(contestKey, 'five'),
      one: countdownWarnWasShown(contestKey, 'one'),
    };
  }, [contestKey]);
  useEffect(() => {
    setNow(clock.now());
    if (!endIso) return undefined;
    const t = setInterval(() => setNow(clock.now()), 1000);
    return () => clearInterval(t);
  }, [clock, endIso]);

  const state = useMemo(() => {
    if (!endIso) return null;
    const endAt = Date.parse(endIso);
    const beginAt = beginIso ? Date.parse(beginIso) : 0;
    if (!Number.isFinite(endAt)) return null;
    if (beginAt && now < beginAt) {
      return { kind: 'before' as const, ms: beginAt - now };
    }
    if (now >= endAt) return { kind: 'ended' as const, ms: 0 };
    return { kind: 'during' as const, ms: endAt - now };
  }, [beginIso, endIso, now]);

  useEffect(() => {
    if (!state || state.kind !== 'during') return undefined;
    const warned = warnedRef.current;
    const slot = state.ms <= 60 * 1000 ? 'one' : state.ms <= 5 * 60 * 1000 ? 'five' : '';
    if (!slot || warned[slot]) return undefined;
    const title = slot === 'one' ? '还剩 1 分钟' : '还剩 5 分钟';
    const message = slot === 'one'
      ? '距离比赛结束还剩 1 分钟。请尽快保存并提交。'
      : '距离比赛结束还剩 5 分钟。';
    const timer = window.setTimeout(() => {
      if (warned[slot]) return;
      warned.one = slot === 'one' || warned.one;
      warned.five = true;
      rememberCountdownWarn(contestKey, slot);
      void alertDialog(message, { title, confirmLabel: '知道了' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [contestKey, state]);

  if (!state) return null;
  const lastMinute = state.kind === 'during' && state.ms <= 60 * 1000;
  const tone = state.kind === 'ended' || (state.kind === 'during' && state.ms <= 60 * 1000)
    ? 'text-danger-fg'
    : state.kind === 'during' && state.ms <= 5 * 60 * 1000
      ? 'text-warning-fg'
      : 'text-fg';
  const duringLabel = wallClock ? '整场剩余' : '剩余';
  const duringTitle = wallClock ? '整场剩余' : '剩余时间';
  const duringLabelNode =
    wallClock ? (
      <>
        <span className="sm:hidden">剩余</span>
        <span className="hidden sm:inline">整场剩余</span>
      </>
    ) : (
      duringLabel
    );
  return (
    <div
      className="flex shrink-0 items-center gap-0.5 sm:gap-1"
      title={
        state.kind === 'before'
          ? `比赛开始倒计时 · ${formatRemaining(state.ms)}`
          : state.kind === 'ended'
            ? '比赛已结束'
            : `${duringTitle} · ${formatRemaining(state.ms)}`
      }
    >
      {state.kind === 'ended' ? (
        <span className="whitespace-nowrap text-sm font-semibold text-danger-fg">已结束</span>
      ) : (
        <>
          <span className="whitespace-nowrap text-2xs font-normal text-fg-subtle">
            {state.kind === 'before' ? '开赛倒计时' : duringLabelNode}
          </span>
          <span className={cn('font-mono font-semibold tabular', lastMinute ? 'exam-countdown-blink text-2xl' : 'text-lg', tone)}>
            {formatRemaining(state.ms)}
          </span>
        </>
      )}
    </div>
  );
}

function StudentBadge() {
  const bs = useBootstrap();
  if (!bs.user.signedIn) return null;
  const examMode = ((bs.page.data || {}) as ExamShellPageData).examMode || {};
  const student = examMode.student;
  const realName = student?.realName?.trim();
  const studentId = student?.studentId?.trim();
  const avatarUrl = bs.user.avatarUrl;
  // Fallback initials for users without resolved avatar (very rare on Krypton).
  const initials = (realName || bs.user.name || '?').slice(0, 2).toUpperCase();

  // Display: realName · studentId, fall back to OJ uname.
  const line1 = realName || bs.user.name;
  const line2 = studentId || null;

  return (
    <div className="flex shrink-0 items-center gap-1 rounded-md border border-line bg-surface py-0.5 pl-1 pr-1">
      {/* "考" mark, anchors the badge — visually labels what role this
          chrome belongs to (考生 / 考试模式) regardless of UI scale. */}
      <div className="flex size-6 shrink-0 items-center justify-center rounded-md bg-brand-soft text-xs font-semibold text-brand-fg ring-1 ring-ring">
        考
      </div>
      {avatarUrl ? (
        <img
          src={avatarUrl}
          alt={line1}
          className="hidden size-6 shrink-0 rounded-full object-cover ring-1 ring-line md:block"
          referrerPolicy="no-referrer"
        />
      ) : (
        <div className="hidden size-6 shrink-0 items-center justify-center rounded-full bg-brand-soft font-mono text-2xs font-semibold text-brand-fg md:flex">
          {initials}
        </div>
      )}
      <div className="hidden min-w-0 max-w-16 leading-tight sm:block">
        <p className="min-w-0 truncate text-xs font-medium text-fg">{line1}</p>
        {line2 && <p className="min-w-0 truncate font-mono text-2xs text-fg-subtle">{line2}</p>}
      </div>
    </div>
  );
}

function ExamContestSwitcher({
  contests,
  selectorHref,
  previewMode,
}: {
  contests: ExamSwitchContest[];
  selectorHref: string;
  previewMode: boolean;
}) {
  const [switchingTid, setSwitchingTid] = useState<string | null>(null);
  const switchingRef = useRef(false);

  const handleSwitchContest = useCallback(async (contest: ExamSwitchContest) => {
    if (switchingRef.current) return;
    switchingRef.current = true;
    setSwitchingTid(contest.id);
    const toastId = toast.loading(`正在切换到「${contest.title}」…`);
    let navigating = false;
    try {
      const response = await fetchHydroResponse(
        domainPath('/api/exam-mode/select'),
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ tid: contest.id }),
        },
        EXAM_SELECT_FALLBACK_ERROR,
      );
      const rawText = await response.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        parsed = null;
      }
      const record = isRecord(parsed) ? parsed : null;
      const status = record ? readExamSelectString(record.status) : null;

      if (status === 'bound') {
        navigating = true;
        toast.dismiss(toastId);
        window.location.assign(resolveSafeExamRedirect(record?.redirect, `/exam-mode/${contest.id}`));
        return;
      }

      if (status === 'pending_approval') {
        const requestId = readExamSelectString(record?.requestId);
        navigating = true;
        toast.info('进入该场考试需要监考教师审批，正在前往考试入口…', { id: toastId });
        if (requestId) {
          const sep = selectorHref.includes('?') ? '&' : '?';
          window.location.assign(
            `${selectorHref}${sep}pendingRequestId=${encodeURIComponent(requestId)}&pendingTid=${encodeURIComponent(contest.id)}`,
          );
        } else {
          window.location.assign(selectorHref);
        }
        return;
      }

      if (status === 'takeover_required') {
        navigating = true;
        toast.info('需确认接管其他机器会话，正在前往考试入口…', { id: toastId });
        window.location.assign(selectorHref);
        return;
      }

      if (status === 'rejected') {
        toast.error(formatExamSelectErrorMessage(record?.reason, record?.message, record?.waitUntil), { id: toastId });
        return;
      }

      if (!response.ok) {
        if (record && (record.reason !== undefined || record.message !== undefined)) {
          toast.error(formatExamSelectErrorMessage(record.reason, record.message, record.waitUntil), { id: toastId });
        } else {
          toast.error(formatHydroErrorResponse(rawText, response.status, EXAM_SELECT_FALLBACK_ERROR), { id: toastId });
        }
        return;
      }
      toast.error('切换比赛失败，请前往考试入口重试。', { id: toastId });
    } catch (error) {
      const msg = error instanceof Error && CJK_RE.test(error.message) ? error.message : EXAM_SELECT_FALLBACK_ERROR;
      toast.error(msg, { id: toastId });
    } finally {
      if (!navigating) {
        switchingRef.current = false;
        setSwitchingTid(null);
      }
    }
  }, [selectorHref]);

  const items: (MenuItem | 'separator')[] = [
    ...contests.map((contest): MenuItem => (
      previewMode
        ? { label: contest.title, href: domainPath(`/exam-mode/${contest.id}`) }
        : {
            label: contest.title,
            disabled: switchingTid !== null,
            onSelect: () => { void handleSwitchContest(contest); },
          }
    )),
    ...(contests.length > 0 ? ['separator' as const] : []),
    { label: '考试入口', href: selectorHref },
  ];
  return (
    <Menu
      label="切换比赛"
      items={items}
      trigger={({ ref, onClick, 'aria-expanded': expanded }) => (
        <Button
          ref={ref}
          type="button"
          variant="ghost"
          size="sm"
          className="shrink-0 px-1.5 md:px-2.5"
          aria-label="切换比赛"
          aria-expanded={expanded}
          loading={switchingTid !== null}
          onClick={onClick}
        >
          <Swords />
          <span className="hidden md:inline">切换比赛</span>
        </Button>
      )}
    />
  );
}

function ExamTopBar({
  title,
  subtitle,
  right,
  showSwitcher = true,
}: {
  title?: string;
  subtitle?: ReactNode;
  right?: ReactNode;
  showSwitcher?: boolean;
}) {
  const bs = useBootstrap();
  const pageData = (bs.page.data || {}) as ExamShellPageData & { previewMode?: boolean };
  const examMode = pageData.examMode || {};
  const previewMode = examMode.previewMode === true || pageData.previewMode === true;
  const switchContests = readSwitchContests(examMode.switchContests);
  const selectorHref = domainPath(
    typeof examMode.urls?.selector === 'string' && examMode.urls.selector.trim()
      ? examMode.urls.selector.trim()
      : '/exam-mode',
  );
  const { preference, setPreference } = useThemePreference(bs.theme);
  const brand = (
    <>
      <Swords className="size-5 shrink-0 text-brand-fg" aria-hidden="true" />
      <span className="hidden sm:inline">Krypton 考试</span>
    </>
  );
  return (
    <header className="flex h-12 min-w-0 shrink-0 items-center gap-1 overflow-hidden border-b border-line bg-bg px-1.5 short:h-11 sm:gap-2 sm:px-3">
      <a
        href={selectorHref}
        aria-label="Krypton 考试"
        className={cn(
          'shrink-0 items-center gap-1.5 rounded-md font-semibold text-fg outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
          showSwitcher ? 'hidden sm:flex' : 'flex',
        )}
      >
        {brand}
      </a>
      {showSwitcher ? (
        <ExamContestSwitcher contests={switchContests} selectorHref={selectorHref} previewMode={previewMode} />
      ) : null}
      <div className="mx-2 hidden h-5 w-px shrink-0 bg-line md:block" />
      <div className="min-w-0 flex-1 overflow-hidden">
        {title && <p className="min-w-0 truncate text-sm font-semibold text-fg">{title}</p>}
        {subtitle && <div className="min-w-0 truncate text-xs text-fg-subtle">{subtitle}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
        {right}
        <ExamCountdown />
        <MiniTabs
          size="sm"
          aria-label="主题"
          value={preference}
          onValueChange={setPreference}
          items={THEME_TABS}
          className="shrink-0"
        />
        <StudentBadge />
      </div>
    </header>
  );
}

function examNavItemClass(active: boolean, disabled: boolean, layout: 'rail' | 'bar') {
  return cn(
    'h-auto! flex-col gap-0.5 text-2xs font-medium',
    layout === 'rail' ? 'aspect-square w-full gap-1 px-1 [&_svg]:size-5!' : 'min-h-11 min-w-16 shrink-0 px-2.5 [&_svg]:size-4!',
    disabled
      ? 'cursor-not-allowed text-fg-disabled hover:bg-transparent hover:text-fg-disabled'
      : active
        ? 'bg-surface-active text-fg hover:bg-surface-active hover:text-fg'
        : 'text-fg-subtle hover:bg-surface-hover hover:text-fg',
  );
}

function ExamSectionNav({
  items,
  section,
  layout,
  hrefFor,
  onSelect,
  isDisabled,
}: {
  items: ExamSidebarItem[];
  section: ExamSection;
  layout: 'rail' | 'bar';
  hrefFor?: (key: ExamSection) => string;
  onSelect?: (key: ExamSection) => void;
  isDisabled?: (key: ExamSection) => boolean;
}) {
  const nodes = items.map((item) => {
    const active = section === item.key;
    const disabled = isDisabled?.(item.key) === true;
    const className = examNavItemClass(active, disabled, layout);
    const inner = (
      <>
        <item.icon className={layout === 'bar' ? 'size-4' : 'size-5'} aria-hidden="true" />
        <span>{item.label}</span>
      </>
    );
    if (hrefFor) {
      return (
        <Button key={item.key} asChild variant="ghost" size="sm" className={className}>
          <a
            href={disabled ? '#' : hrefFor(item.key)}
            aria-disabled={disabled}
            title={disabled ? '考试开始后开放' : item.label}
            onClick={disabled ? (event) => event.preventDefault() : undefined}
          >
            {inner}
          </a>
        </Button>
      );
    }
    return (
      <Button key={item.key} type="button" variant="ghost" size="sm" onClick={() => onSelect?.(item.key)} className={className}>
        {inner}
      </Button>
    );
  });

  if (layout === 'rail') {
    return (
      <aside className="hidden min-h-0 w-20 shrink-0 flex-col overflow-y-auto border-r border-line bg-surface md:flex">
        <nav aria-label="考试导航" className="flex flex-col gap-1.5 p-2.5">
          {nodes}
        </nav>
      </aside>
    );
  }

  return (
    <nav
      aria-label="考试导航"
      className="flex shrink-0 overflow-x-auto overflow-y-hidden scrollbar-none border-t border-line bg-surface pb-[max(.75rem,env(safe-area-inset-bottom))] md:hidden"
    >
      <div className="flex min-w-max gap-1 px-2 py-1.5">{nodes}</div>
    </nav>
  );
}

/**
 * Home shell: just a top bar + content area. No sidebar.
 */
export function ExamHomeShell({ children, tid = '' }: { children: ReactNode; tid?: string }) {
  const { page, user, domain } = useBootstrap();
  return (
    <ToastProvider>
      <div className="flex h-dvh min-w-0 flex-col bg-bg text-fg">
        <ExamTopBar showSwitcher={false} />
        <VigilFinishDialog page={isRecord(page.data) ? page.data.vigilPage : null} domainId={domain.id} uid={user.id} tid={tid} />
        <ScrollArea className="min-w-0 flex-1" viewportClassName="p-4 sm:p-6 xl:p-8">
          {children}
        </ScrollArea>
      </div>
    </ToastProvider>
  );
}

/**
 * Detail shell: top bar + section nav (md+ icon rail, <md bottom tabs) + main outlet.
 * The active section is controlled via the URL hash to keep the inner page
 * a plain component without router knowledge.
 */
export function ExamDetailShell({
  title,
  subtitle,
  topBarRight,
  children,
  section,
  onSectionChange,
}: {
  title?: string;
  subtitle?: ReactNode;
  topBarRight?: ReactNode;
  children: ReactNode;
  section: ExamSection;
  onSectionChange: (s: ExamSection) => void;
}) {
  return (
    <ToastProvider>
      <div className="flex h-dvh min-w-0 flex-col bg-bg text-fg">
        <ExamTopBar title={title} subtitle={subtitle} right={topBarRight} />
        <div className="flex min-h-0 flex-1">
          <ExamSectionNav items={EXAM_SIDEBAR} section={section} layout="rail" onSelect={onSectionChange} />
          <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</main>
        </div>
        <ExamSectionNav items={EXAM_SIDEBAR} section={section} layout="bar" onSelect={onSectionChange} />
      </div>
    </ToastProvider>
  );
}

export function ExamContestShell({ children }: { children: ReactNode }) {
  const bs = useBootstrap();
  const data = bs.page.data || {};
  const examMode = (data as ExamShellPageData).examMode || {};
  const tdoc = (data as ExamShellPageData).tdoc || {};
  const pathTid = typeof window === 'undefined' ? null : examModeTidFromPath(window.location.pathname);
  const tid = (typeof examMode.tid === 'string' && examMode.tid) || pathTid || '';
  const canViewDiscussion = bs.user.canViewDiscussion === true;
  const requestedSection = (examMode.section || 'overview') as ExamSection;
  // Discussion without the capability is not a section. The server still sends
  // the discussion document; drop it and open the overview URL so contest_workspace loads.
  const blockDiscussionPartition = requestedSection === 'discussion' && !canViewDiscussion;
  const section: ExamSection = blockDiscussionPartition ? 'overview' : requestedSection;
  const title = examMode.title || tdoc.title || '考试';
  const givenUrls = examMode.urls || {};
  const resolveExamUrl = (value: string | undefined, fallback: string) => {
    const target = value || fallback;
    return target === '#' ? '#' : domainPath(target);
  };
  const urls = {
    overview: resolveExamUrl(givenUrls.overview, tid ? `/exam-mode/${tid}` : '/exam-mode'),
    problems: resolveExamUrl(givenUrls.problems, tid ? `/exam-mode/${tid}/problems` : '#'),
    announcements: resolveExamUrl(givenUrls.announcements, tid ? `/exam-mode/${tid}/announcements` : '#'),
    discussion: resolveExamUrl(givenUrls.discussion, tid ? `/exam-mode/${tid}/discussion` : '#'),
    ranking: resolveExamUrl(givenUrls.ranking, tid ? `/exam-mode/${tid}/ranking` : '#'),
    print: resolveExamUrl(givenUrls.print, tid ? `/exam-mode/${tid}/print` : '#'),
    teamCodeSnapshots: givenUrls.teamCodeSnapshots ? domainPath(givenUrls.teamCodeSnapshots) : undefined,
  };
  useEffect(() => {
    if (!blockDiscussionPartition) return;
    const overview = urls.overview;
    if (!overview || overview === '#') return;
    const target = new URL(overview, window.location.origin);
    if (target.origin !== window.location.origin) return;
    if (
      target.pathname === window.location.pathname
      && target.search === window.location.search
      && target.hash === window.location.hash
    ) return;
    window.location.replace(overview);
  }, [blockDiscussionPartition, urls.overview]);
  const items = CLIENT_WORKSPACE_SIDEBAR.filter((item) => {
    if (item.key === 'discussion') return canViewDiscussion;
    return item.key !== 'print' || examMode.allowPrint;
  });
  const controlCtx = useExamControlContext();
  const finishRound = resolveContestShellRound(examMode.clientRound, controlCtx?.snapshot.status ?? null);
  const finishEdit = controlCtx
    ? `${controlCtx.snapshot.status.controlVersion}:${controlCtx.snapshot.status.roundState ?? ''}:${controlCtx.snapshot.status.entryStage}:${controlCtx.snapshot.status.supplementPids.join(',')}`
    : undefined;
  const finishBlocked = finishRound !== null && (controlCtx?.controlReadOnly ?? false);
  const finishContinueHref = urls.overview !== '#'
    ? urls.overview
    : domainPath(tid ? `/exam-mode/${tid}` : '/exam-mode');
  const teamContext = readTeamExamModeContext(examMode);
  const teamRoleTid = String(examMode.tid || '');
  const teamRoleRevision = teamContext?.teamInfo?.revision;
  const teamCodeEndpoint = String(urls.teamCodeSnapshots || '');
  const [teamCodeDrawerOpen, setTeamCodeDrawerOpen] = useState(false);
  const [preferredTeamCodeSnapshotId, setPreferredTeamCodeSnapshotId] = useState<string | null>(null);
  const openIncomingTeamCode = useCallback((snapshotId: string) => {
    setPreferredTeamCodeSnapshotId(snapshotId);
    setTeamCodeDrawerOpen(true);
  }, []);
  useRecordSocket({
    path: '/exam-mode/team-role-conn',
    filters: {
      tid: teamRoleTid || undefined,
      teamId: teamContext?.teamId || undefined,
      teamRevision: Number.isSafeInteger(teamRoleRevision) ? teamRoleRevision : undefined,
    },
    onRdoc: () => {},
    onTeamRoleChange: teamContext ? () => window.location.reload() : undefined,
    onTeamCodeAvailable: teamContext?.teamRole === 'member' ? openIncomingTeamCode : undefined,
    disabled: !teamContext?.teamId || !teamRoleTid || !Number.isSafeInteger(teamRoleRevision),
  });
  const subtitle = teamContext ? (
    <TeamExamModeSummary context={teamContext} />
  ) : examMode.previewMode ? (
    <span className="text-warning-fg">管理员预览模式</span>
  ) : null;
  const stopUserProfileLinks = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    const url = new URL(anchor.href, window.location.origin);
    if (url.origin === window.location.origin && url.pathname.startsWith('/user/')) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  const hrefFor = (key: ExamSection) => {
    if (key === 'overview') return urls.overview || '#';
    if (key === 'problems') return urls.problems || '#';
    if (key === 'announcements') return urls.announcements || '#';
    if (key === 'discussion') return urls.discussion || '#';
    if (key === 'ranking') return urls.ranking || '#';
    if (key === 'print') return urls.print || '#';
    return '#';
  };

  return (
    <ToastProvider>
      <div className="flex h-dvh min-w-0 flex-col overflow-hidden bg-bg text-fg">
        <VigilFinishDialog
          page={isRecord(data) ? data.vigilPage : null}
          domainId={bs.domain.id}
          uid={bs.user.id}
          tid={tid}
          round={finishRound}
          edit={finishEdit}
          blocked={finishBlocked}
          onContinue={() => window.location.assign(finishContinueHref)}
        />
        <ExamTopBar
          title={title}
          subtitle={subtitle}
          right={
            teamContext?.teamId && teamCodeEndpoint ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="gap-1.5 px-1.5 text-xs sm:px-3"
                aria-label="代码快照"
                onClick={() => {
                  setPreferredTeamCodeSnapshotId(null);
                  setTeamCodeDrawerOpen(true);
                }}
              >
                <Code2 className="size-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">代码快照</span>
              </Button>
            ) : null
          }
        />
        <div className="flex min-h-0 flex-1">
          <ExamSectionNav
            items={items}
            section={section}
            layout="rail"
            hrefFor={hrefFor}
          />
          <main className="min-w-0 flex-1 overflow-hidden" onClickCapture={stopUserProfileLinks}>
            <ScrollArea className="h-full" viewportClassName="p-4 sm:p-6 xl:p-8">
              {blockDiscussionPartition ? null : children}
            </ScrollArea>
          </main>
        </div>
        <ExamSectionNav
          items={items}
          section={section}
          layout="bar"
          hrefFor={hrefFor}
        />
        {teamContext?.teamId && teamCodeEndpoint ? (
          <TeamCodeSnapshotDrawer
            open={teamCodeDrawerOpen}
            onOpenChange={setTeamCodeDrawerOpen}
            endpoint={teamCodeEndpoint}
            locale={bs.locale}
            preferredSnapshotId={preferredTeamCodeSnapshotId}
          />
        ) : null}
      </div>
    </ToastProvider>
  );
}

/** Read the section from the URL hash (`#overview`, etc.). */
export function useExamSection(defaultSection: ExamSection = 'overview'): [ExamSection, (s: ExamSection) => void] {
  const parse = (): ExamSection => {
    const raw = window.location.hash.replace(/^#/, '');
    if (['overview', 'problems', 'announcements', 'discussion', 'ranking', 'print'].includes(raw)) {
      return raw as ExamSection;
    }
    return defaultSection;
  };
  const [section, setSection] = useState<ExamSection>(parse);
  useEffect(() => {
    const handler = () => setSection(parse());
    window.addEventListener('hashchange', handler);
    return () => window.removeEventListener('hashchange', handler);
  }, []);
  const update = (s: ExamSection) => {
    if (window.location.hash !== `#${s}`) {
      window.history.replaceState(null, '', `#${s}`);
    }
    setSection(s);
  };
  return [section, update];
}
