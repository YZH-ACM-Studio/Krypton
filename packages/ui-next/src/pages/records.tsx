import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { STATUS, STATUS_CODES } from '@hydrooj/common';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleX,
  ClipboardCopy,
  Code2,
  Download,
  Filter,
  LayoutDashboard,
  ListChecks,
  RotateCcw,
} from 'lucide-react';
import { useRecordSocket } from '@/hooks/use-record-socket';
import { readRecordTestHints, TestPointHints, type RecordTestHints } from '@/components/record-test-hints';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Page, PageHeader, Toolbar } from '@/components/ui/page';
import { DescriptionList, Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { scoreTone, STATUS_DISPLAY, statusDisplay, Verdict } from '@/components/ui/verdict';
import { readTeamExamModeContext } from '@/components/team-exam-mode';
import { useBootstrap, type GenericUserDoc } from '@/lib/bootstrap';
import { copyTextToClipboard } from '@/lib/clipboard';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { formatDateTime, replaceRouteTokens, toDate } from '@/lib/format';
import {
  defaultRecordDetailTab,
  paginateRecordCases,
  recordCodeDownloadAvailable,
  recordCodeView,
  recordDetailMode,
  recordDetailTabs,
  resolveRecordIdentity,
  summarizeRecordCases,
  type RecordDetailTab,
} from '@/lib/record-detail-workspace';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { isTerminalJudgeStatus } from '@/lib/pretest-results';
import { ObjectiveRecordResult, isObjectiveRecordProblem } from '@/pages/record-objective';

const KryptonIDE = lazy(() => import('@/components/krypton-ide').then((mod) => ({ default: mod.KryptonIDE })));

type RecordScoreAction =
  | { kind: 'cancel'; expectedStatus: number; expectedJudgeAt: string; contestId?: string; contestTeamId?: string }
  | { kind: 'rejudge'; expectedCancellationAt: string; contestId?: string; contestTeamId?: string };

type JsonRecord = Record<string, unknown>;

interface RecordLanguage {
  display?: string;
  name?: string;
}

type RecordLanguages = Record<string, RecordLanguage>;
type RecordStatusTexts = Record<string, unknown>;

interface RecordCase {
  id?: string | number;
  memory?: number;
  message?: unknown;
  score?: string | number;
  status?: number;
  subtask?: string | number;
  subtaskId?: string | number;
  time?: number;
}

interface SubtaskView extends JsonRecord {
  id: string;
  maxScore?: number;
  score?: string | number;
  status?: number;
  type?: string | number;
}

interface RecordDocument {
  _id?: unknown;
  domainId?: string;
  cases?: RecordCase[];
  code?: unknown;
  compilerTexts?: unknown;
  files?: {
    code?: unknown;
    hack?: unknown;
  };
  judgeAt?: unknown;
  judgeMaxScore?: number;
  judging?: boolean;
  judgeTexts?: unknown;
  lang?: string;
  memory?: number;
  pid?: string | number;
  progress?: string | number;
  score?: number;
  sourceContestId?: unknown;
  status?: number;
  subtasks?: unknown;
  testCases?: RecordCase[];
  time?: number;
  uid?: string | number;
  virtualAttemptId?: unknown;
}

interface RecordProblemSummary {
  title?: string;
  content?: unknown;
  problemKind?: unknown;
  config?: unknown;
}

interface RecordLanguageContext {
  langs?: RecordLanguages;
}

interface RecordStatistics extends Record<string, number> {
  accepted: number;
  participants: number;
  total: number;
}

interface RecordsPageData extends RecordLanguageContext {
  all?: unknown;
  allDomain?: unknown;
  filterLang?: string;
  filterPid?: string;
  filterStatus?: unknown;
  filterTid?: string;
  filterUidOrName?: string;
  filterFrom?: string;
  filterTo?: string;
  canSearchStudents?: boolean;
  virtual?: boolean;
  virtualAttemptOpen?: boolean;
  page: number;
  pageSize: number;
  pdict?: Record<string, RecordProblemSummary>;
  pdictByDomain?: Record<string, Record<string, RecordProblemSummary>>;
  previewMode?: boolean;
  postContestPracticeActive?: boolean;
  rdocs?: RecordDocument[];
  recordDetailTid?: unknown;
  recordScoreActions?: Record<string, RecordScoreAction>;
  canRejudgeVirtual?: boolean;
  statistics?: RecordStatistics | null;
  statisticsScope?: string;
  statusTexts?: RecordStatusTexts;
  studentDict?: Record<string, { studentId: string; realName: string }>;
  tdoc?: { docId?: unknown };
  udict?: Record<string, GenericUserDoc>;
  notification?: Array<{ name?: string }>;
  examMode?: {
    enabled?: boolean;
    previewMode?: boolean;
    teamContext?: { teamRole?: string } | null;
    urls?: {
      records?: string;
      record?: string;
      problem?: string;
    };
  };
}

function domainRecordRoute(template: string, rowDomainId: string | undefined, currentDomainId: string, allDomain: boolean): string {
  if (!allDomain || !rowDomainId || rowDomainId === currentDomainId) return template;
  const stripped = template.replace(/^\/d\/[^/]+(?=\/)/, '');
  if (!stripped.startsWith('/')) return template;
  return `/d/${encodeURIComponent(rowDomainId)}${stripped}`;
}

interface RecordExamModeData {
  urls?: {
    problem?: string;
    problems?: string;
    record?: string;
    records?: string;
    workspaceProblem?: string;
    workspaceRecords?: string;
  };
  [key: string]: unknown;
}

interface RecordDetailPageData extends RecordLanguageContext {
  setPracticeUrls?: { problem: string; records: string };
  allRevs?: Record<string, string>;
  code?: unknown;
  examMode?: RecordExamModeData;
  examRecordCodeOnly?: boolean;
  examRecordDownloadAvailable?: unknown;
  examRecordStatusVisible?: boolean;
  pdoc?: RecordProblemSummary;
  postContestPracticeRecordAccess?: boolean;
  practiceTid?: unknown;
  rdoc?: RecordDocument;
  recordScoreAction?: RecordScoreAction | null;
  canRejudgeVirtual?: boolean;
  recordStudent?: { studentId?: unknown; realName?: unknown } | null;
  rev?: string;
  tdoc?: { docId?: unknown };
  statusTexts?: RecordStatusTexts;
  testHints?: unknown;
  udoc?: GenericUserDoc;
  virtual?: boolean;
  virtualAttemptOpen?: boolean;
  virtualContestActive?: boolean;
}

interface RecordScoreResponse {
  rdoc?: RecordDocument;
  recordScoreAction?: RecordScoreAction | null;
}

function getUser(udict: Record<string, GenericUserDoc>, uid: string | number | undefined) {
  return uid != null ? (udict[String(uid)] ?? null) : null;
}

const RECORD_NATIVE_TABLE_CLASS =
  'krypton-table w-full caption-bottom text-sm [&_tr>*:first-child]:pl-5 [&_tr>*:last-child]:pr-5';

const SCORE_TONE_CLASS = {
  danger: 'text-danger-fg',
  warning: 'text-warning-fg',
  success: 'text-success-fg',
} as const;

function verdictTexts(statusTexts: RecordStatusTexts): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const [key, value] of Object.entries(statusTexts)) {
    if (typeof value === 'string') texts[key] = value;
  }
  return texts;
}

function statusLabel(status: number | string, statusTexts: RecordStatusTexts) {
  return statusDisplay(Number(status), verdictTexts(statusTexts)).label;
}

function verdictStatus(status: number | undefined): number {
  return typeof status === 'number' ? status : 0;
}

function problemFullScore(config: unknown): number {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return 100;
  const parsed = config as { maxScore?: unknown; questions?: unknown };
  if (typeof parsed.maxScore === 'number' && Number.isFinite(parsed.maxScore) && parsed.maxScore > 0) return parsed.maxScore;
  if (!Array.isArray(parsed.questions)) return 100;
  let sum = 0;
  for (const question of parsed.questions) {
    if (!question || typeof question !== 'object' || Array.isArray(question)) continue;
    const score = (question as { score?: unknown }).score;
    if (typeof score === 'number' && Number.isFinite(score) && score > 0) sum += score;
  }
  return sum > 0 ? sum : 100;
}

function recordFullScore(rdoc: Pick<RecordDocument, 'judgeMaxScore'> | null | undefined, config: unknown): number {
  if (typeof rdoc?.judgeMaxScore === 'number' && Number.isFinite(rdoc.judgeMaxScore) && rdoc.judgeMaxScore > 0) {
    return rdoc.judgeMaxScore;
  }
  return problemFullScore(config);
}

function finiteScore(value: unknown): number | undefined {
  const score = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(score) ? score : undefined;
}

function scoreToneClass(value: unknown, full: number): string | undefined {
  const score = finiteScore(value);
  if (score == null) return undefined;
  return SCORE_TONE_CLASS[scoreTone(score, full)];
}

function caseScoreToneClass(testCase: RecordCase): string | undefined {
  const score = finiteScore(testCase.score);
  if (score == null) return undefined;
  if (testCase.status === STATUS.STATUS_ACCEPTED) return SCORE_TONE_CLASS.success;
  const status = testCase.status;
  if (typeof status === 'number') {
    const code = Object.hasOwn(STATUS_CODES, status) ? STATUS_CODES[status as STATUS] : undefined;
    if (
      code === 'pending'
      || code === 'progress'
      || (code === 'ignored' && status !== STATUS.STATUS_FORMAT_ERROR)
    ) {
      return undefined;
    }
  }
  if (score <= 0) return SCORE_TONE_CLASS.danger;
  return SCORE_TONE_CLASS.warning;
}

/**
 * Merge a score-action HTTP response (`cancel` / `rejudge`) into existing state.
 * The backend unsets `judgeMaxScore` and `progress` via MongoDB `$unset`, so omitted
 * keys must be cleared rather than retained from the previous terminal snapshot.
 */
function mergeScoreActionRecord(current: RecordDocument, incoming: RecordDocument): RecordDocument {
  const merged: RecordDocument = { ...current, ...incoming };
  if (!Object.hasOwn(incoming, 'judgeMaxScore')) {
    delete merged.judgeMaxScore;
  }
  if (!Object.hasOwn(incoming, 'progress')) {
    delete merged.progress;
  }
  return merged;
}

/**
 * Prefer judge-persisted `subtask.maxScore`, then configured subtask full score.
 * A finished Accepted subtask stores that full score in its own score field.
 */
function subtaskOwnFullScore(subtask: SubtaskView, configuredFull: number | undefined, problemFull: number): number {
  if (typeof subtask.maxScore === 'number' && Number.isFinite(subtask.maxScore) && subtask.maxScore > 0) {
    return subtask.maxScore;
  }
  if (configuredFull != null) return configuredFull;
  if (subtask.status === 1) {
    const earned = finiteScore(subtask.score);
    if (earned != null && earned > 0) return earned;
  }
  return problemFull;
}

function configuredSubtaskFullScores(config: unknown): ReadonlyMap<string, number> {
  const scores = new Map<string, number>();
  if (!config || typeof config !== 'object' || Array.isArray(config)) return scores;
  const subtasks = (config as { subtasks?: unknown }).subtasks;
  if (!Array.isArray(subtasks)) return scores;
  subtasks.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const parsed = item as { id?: unknown; score?: unknown };
    const rawId = parsed.id;
    const id = rawId == null || rawId === '' ? String(index + 1) : String(rawId);
    if (typeof parsed.score === 'number' && Number.isFinite(parsed.score) && parsed.score > 0) scores.set(id, parsed.score);
  });
  return scores;
}

function formatMemory(value: unknown) {
  if (typeof value !== 'number' || Number.isNaN(value)) return '—';
  const kib = value;
  if (kib < 1024) return `${Math.round(kib * 10) / 10} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${Math.round(mib * 10) / 10} MiB`;
  return `${Math.round((mib / 1024) * 10) / 10} GiB`;
}

function formatTime(value: unknown, status?: number) {
  if (typeof value !== 'number' || Number.isNaN(value)) return '—';
  const limited = status === 3 || status === 4 || status === 5;
  return `${limited ? '≥ ' : ''}${Math.round(value)}ms`;
}

function toRecordDate(value: unknown) {
  const date = toDate(value);
  if (date) return date;
  if (typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value)) {
    return new Date(Number.parseInt(value.slice(0, 8), 16) * 1000);
  }
  return null;
}

function formatRecordTime(value: unknown, locale: string) {
  const date = toRecordDate(value);
  return date ? formatDateTime(date, locale) : '—';
}

function buildUrlWithQuery(baseUrl: string, params: Record<string, unknown>) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value == null || value === '' || value === false) return;
    search.set(key, String(value));
  });
  const query = search.toString();
  return query ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${query}` : baseUrl;
}

function normalizeId(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'object' && value && '$oid' in value) {
    return String((value as { $oid?: unknown }).$oid || '');
  }
  return String(value);
}

function virtualRejudgeHref(record: Pick<RecordDocument, 'virtualAttemptId' | 'sourceContestId'> | null | undefined): string {
  if (!record) return '';
  const attemptId = normalizeId(record.virtualAttemptId);
  const tid = normalizeId(record.sourceContestId);
  if (!attemptId || !tid) return '';
  return domainPath(`/contest/${encodeURIComponent(tid)}/virtual/rejudge?attemptId=${encodeURIComponent(attemptId)}`);
}

function formatJudgeText(text: unknown): string {
  if (text == null || text === '') return '';
  if (typeof text === 'string') return text;
  if (typeof text === 'number' || typeof text === 'boolean') return String(text);
  throw new TypeError('Record judge messages must be formatted by the server');
}

function collectTexts(value: unknown): string[] {
  const source = Array.isArray(value) ? value : value ? [value] : [];
  return source.map(formatJudgeText).filter(Boolean);
}

function normalizeSubtasks(value: unknown): SubtaskView[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map(
      (item, index) =>
        ({
          ...(typeof item === 'object' && item ? (item as JsonRecord) : {}),
          id: String((typeof item === 'object' && item ? (item as JsonRecord).id : undefined) ?? index + 1),
        }) as SubtaskView,
    );
  }
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, JsonRecord | null | undefined>).map(([id, item]) => ({ ...(item || {}), id }) as SubtaskView);
  }
  return [];
}

/**
 * Resolve a Hydro language id (e.g. "cc.cc17") to its human-readable
 * display name from `data.langs` (e.g. "C++ 17"). Falls back to the
 * raw id if the lookup table or entry is missing.
 */
function langDisplay(langs: RecordLanguages | undefined, id: string | undefined): string {
  if (!id) return '—';
  if (id === '_') return '文本比对';
  const entry = (langs || {})[id];
  return entry?.display || entry?.name || id;
}

function DiagnosticPanel({ title, texts }: { title: string; texts: string[] }) {
  if (!texts.length) return null;

  return (
    <Panel title={title} flush>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed text-fg">
        {texts.join('\n')}
      </pre>
    </Panel>
  );
}

async function copyRecordCode(text: string) {
  if (!text) throw new Error('没有可复制的代码');
  const copied = await copyTextToClipboard(text);
  if (!copied) throw new Error('浏览器拒绝了复制操作');
}

function RecordIdentity({
  problemUrl,
  problemTitle,
  username,
  student,
}: {
  problemUrl: string;
  problemTitle: string;
  username: string;
  student: { studentId: string; realName: string } | null;
}) {
  const items = [
    {
      term: '题目',
      detail: (
        <a href={problemUrl} title={problemTitle} className="break-words font-medium text-fg hover:text-brand-fg">
          {problemTitle}
        </a>
      ),
    },
    { term: '用户', detail: username },
  ];
  if (student?.studentId) items.push({ term: '学号', detail: <span className="font-mono">{student.studentId}</span> });
  if (student?.realName) items.push({ term: '姓名', detail: student.realName });
  return (
    <Panel title="题目 / 用户">
      <DescriptionList items={items} />
    </Panel>
  );
}

function RecordCodeContent({
  data,
  rdoc,
  code,
  hasCode,
  error,
  copyState,
  onCopy,
  examCodeOnly = false,
}: {
  data: RecordLanguageContext;
  rdoc: RecordDocument;
  code: string;
  hasCode: boolean;
  error?: string;
  copyState: 'idle' | 'copied' | 'failed';
  onCopy: () => void;
  examCodeOnly?: boolean;
}) {
  return (
    <>
      <div className="flex flex-col gap-3 border-b border-line px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          {examCodeOnly ? <p className="text-sm font-semibold text-fg">提交代码</p> : null}
          {examCodeOnly ? (
            <p className="mt-0.5 text-xs text-fg-muted">本页展示本次提交源码，成绩按题目集的反馈设置显示。</p>
          ) : null}
          {!examCodeOnly ? <Badge variant="outline" size="sm">{langDisplay(data.langs, rdoc.lang)}</Badge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {examCodeOnly ? <Badge variant="outline" size="sm">{langDisplay(data.langs, rdoc.lang)}</Badge> : null}
          {copyState === 'failed' ? (
            <span role="alert" className="text-xs text-danger-fg">
              复制失败，请检查浏览器权限
            </span>
          ) : null}
          {code ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={copyState === 'copied' ? '提交代码已复制' : copyState === 'failed' ? '重新复制提交代码' : '复制提交代码'}
              onClick={onCopy}
            >
              {copyState === 'copied' ? <Check /> : copyState === 'failed' ? <CircleX /> : <ClipboardCopy />}
              {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '重试复制' : '复制代码'}
            </Button>
          ) : null}
          <span className="sr-only" role="status" aria-live="polite">
            {copyState === 'copied' ? '提交代码已复制' : ''}
          </span>
        </div>
      </div>
      {error ? <Alert tone="danger" className="m-3">{error}</Alert> : null}
      {hasCode ? (
        <div className="h-[min(68vh,720px)] min-h-0 overflow-hidden">
          <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-fg-muted">正在加载代码视图…</div>}>
            <KryptonIDE
              mode="readonly"
              langs={[]}
              defaultLang={rdoc.lang || 'cc.cc17'}
              value={code}
              onValueChange={() => {
                /* read-only */
              }}
              minHeight={0}
              className="h-full min-h-0 rounded-none border-0"
            />
          </Suspense>
        </div>
      ) : (
        <EmptyState compact title="该提交没有可直接预览的文本源码；若为文件提交，请使用页面上方的下载入口。" />
      )}
    </>
  );
}

function RecordScoreActionDialog({
  open,
  record: rdoc,
  action,
  endpoint,
  problemTitle,
  username,
  onOpenChange,
  onSuccess,
}: {
  open: boolean;
  record: RecordDocument | null;
  action: RecordScoreAction | null;
  endpoint: string;
  problemTitle: string;
  username: string;
  onOpenChange: (open: boolean) => void;
  onSuccess: (payload: RecordScoreResponse) => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cancel = action?.kind === 'cancel';

  async function submit() {
    if (!rdoc || !action) return;
    setBusy(true);
    setError('');
    try {
      const body = new URLSearchParams({ operation: cancel ? 'cancel' : 'rejudge' });
      if (cancel) {
        body.set('expectedStatus', String(action.expectedStatus));
        body.set('expectedJudgeAt', action.expectedJudgeAt);
        if (reason.trim()) body.set('reason', reason.trim());
      } else {
        body.set('expectedCancellationAt', action.expectedCancellationAt);
      }
      const response = await fetchHydroResponse(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body,
      });
      if (!response.ok) throw new Error(await readHydroResponseError(response, cancel ? '取消成绩失败' : '重新评测失败'));
      const payload: RecordScoreResponse = await response.json();
      onSuccess(payload);
      setReason('');
      onOpenChange(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (!next) {
          setError('');
          setReason('');
        }
        onOpenChange(next);
      }}
    >
      <DialogContent size="lg" onClose={() => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>{cancel ? '确认取消单条记录成绩' : '重新评测并恢复成绩'}</DialogTitle>
          <p className="mt-1 text-sm text-fg-muted">
            记录 #{String(rdoc?._id || '').slice(-8)} · {problemTitle} · {username}
          </p>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <Alert tone="warning" title={cancel ? '这会立即把该记录计分归零' : '这会使用当前题目配置和测试数据重新评测'}>
            {cancel
              ? '系统将同步重算该用户的题目状态及关联比赛成绩。历史提交统计、气球、讨论和旧计数不会被改写。'
              : '恢复结果以本次重新评测为准，不会把取消前的旧快照直接写回。'}
          </Alert>
          {action?.contestId ? (
            <div className="rounded-lg border border-line bg-surface-sunken px-4 py-3 text-sm">
              <p className="font-medium text-fg">比赛影响</p>
              <p className="mt-1 break-all text-fg-muted">
                比赛 {action.contestId}
                {action.contestTeamId ? ` · 队伍 ${action.contestTeamId}` : ''}；若比赛仍在进行，榜单会立即按新投影更新。
              </p>
            </div>
          ) : null}
          {cancel ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-fg">备注（可选）</span>
              <Textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={240} placeholder="简要记录取消原因" />
              <span className="block text-right text-xs tabular text-fg-subtle">{reason.length}/240</span>
            </label>
          ) : null}
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" variant={cancel ? 'danger' : 'primary'} disabled={busy} onClick={() => void submit()}>
            {busy ? '处理中…' : cancel ? '确认取消成绩' : '重新评测'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function VirtualRejudgeCard({ record }: { record: RecordDocument }) {
  const vpHref = virtualRejudgeHref(record);
  if (!vpHref) return null;
  return (
    <Panel title="虚拟参赛重测">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-fg-muted">虚拟参赛记录不能从本页直接重测，请到确认页核对 Record ID 后再提交。</p>
        <Button asChild variant="primary" className="shrink-0">
          <a href={vpHref}>前往确认重测</a>
        </Button>
      </div>
    </Panel>
  );
}

function RecordScoreManageCard({
  action,
  record,
  onOpen,
}: {
  action: RecordScoreAction;
  record: RecordDocument;
  onOpen: () => void;
}) {
  const vpHref = virtualRejudgeHref(record);
  const useVirtualRejudge = action.kind === 'rejudge' && !!vpHref;
  return (
    <Panel title={action.kind === 'cancel' ? '成绩管理' : useVirtualRejudge ? '虚拟参赛重测' : '恢复已取消记录'}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-fg-muted">
          {action.kind === 'cancel'
            ? '仅取消这一条记录的计分，并同步重算它影响到的题目状态与比赛榜单。'
            : useVirtualRejudge
              ? '虚拟参赛记录不能从本页直接重测，请到确认页核对 Record ID 后再提交。'
              : '使用当前题目配置和测试数据重新评测；结果通过正常评测链重新进入计分。'}
        </p>
        <div className="flex shrink-0 flex-wrap gap-2">
          {useVirtualRejudge ? (
            <Button asChild variant="primary" className="shrink-0">
              <a href={vpHref}>前往确认重测</a>
            </Button>
          ) : (
            <Button
              type="button"
              variant={action.kind === 'cancel' ? 'danger' : 'primary'}
              className="shrink-0"
              onClick={onOpen}
            >
              {action.kind === 'cancel' ? '取消本条成绩' : '重新评测并恢复'}
            </Button>
          )}
          {action.kind === 'cancel' && vpHref ? (
            <Button asChild variant="secondary" className="shrink-0">
              <a href={vpHref}>确认虚拟重测</a>
            </Button>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}

export function RecordsPage() {
  const bs = useBootstrap();
  const data = bs.page.data as RecordsPageData;
  const { page, pageSize } = data;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new RangeError('提交记录分页参数无效');
  }
  const [{ rdocs, recordScoreActions }, setRecords] = useState({
    rdocs: data.rdocs || [],
    recordScoreActions: data.recordScoreActions || {},
  });
  const canRejudgeVirtual = data.canRejudgeVirtual === true;
  const showRecordManage = Object.keys(recordScoreActions).length > 0 || canRejudgeVirtual;
  const [scoreActionRid, setScoreActionRid] = useState('');
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const locale = bs.locale;
  const pdict = data.pdict || {};
  const udict: Record<string, GenericUserDoc> = { ...bs.udict, ...(data.udict || {}) };
  // Admin-only studentId/realName column data. Empty for non-admin viewers;
  // we render the column conditionally on `hasStudentColumn`.
  const studentDict: Record<string, { studentId: string; realName: string }> = data.studentDict || {};
  const hasStudentColumn = Object.keys(studentDict).length > 0;
  const langs = data.langs || {};
  const statusTexts = data.statusTexts || {};
  const filterStatus = typeof data.filterStatus === 'number' ? String(data.filterStatus) : '';
  const postContestPracticeActive = data.postContestPracticeActive === true;
  const virtualRecords = data.virtual === true;
  const virtualAttemptOpen = data.virtualAttemptOpen === true;
  const practiceTid = postContestPracticeActive || virtualRecords ? normalizeId(data.recordDetailTid || data.filterTid || data.tdoc?.docId) : '';
  const examUrls = data.examMode?.enabled ? data.examMode.urls || {} : {};
  const examRecordsUrl = examUrls.records || '';
  const inExam = Boolean(examRecordsUrl);
  const isExamAdmin = Boolean(
    data.examMode?.previewMode
    || data.previewMode
    || data.canSearchStudents
    || data.examMode?.teamContext?.teamRole === 'admin_preview',
  );
  const hideAllScopeCheckboxes = postContestPracticeActive || virtualRecords || Boolean(data.filterTid);
  const isAllDomainList = Boolean(data.allDomain);
  const lookupRecordProblem = (row: RecordDocument | null | undefined): RecordProblemSummary => {
    if (!row) return {};
    const pidKey = String(row.pid);
    const rowDomain = typeof row.domainId === 'string' && row.domainId ? row.domainId : undefined;
    if (rowDomain && data.pdictByDomain?.[rowDomain]?.[pidKey]) {
      return data.pdictByDomain[rowDomain][pidKey];
    }
    if (!isAllDomainList || !rowDomain || rowDomain === bs.domain.id) {
      return pdict[pidKey] || {};
    }
    return {};
  };
  const listUrl = examRecordsUrl || bs.urls.records;
  const filterParams = {
    uidOrName: data.filterUidOrName || '',
    pid: data.filterPid || '',
    tid: inExam ? '' : data.filterTid || '',
    practice: inExam || !postContestPracticeActive ? '' : '1',
    virtual: inExam || !virtualRecords ? '' : '1',
    lang: data.filterLang || '',
    status: filterStatus,
    from: data.filterFrom || '',
    to: data.filterTo || '',
    all: inExam || !data.all ? '' : '1',
    allDomain: inExam || !data.allDomain ? '' : '1',
    stat: inExam || !data.statistics ? '' : '1',
  };
  const nextUrl = buildUrlWithQuery(listUrl, { ...filterParams, page: page + 1 });
  const prevUrl = buildUrlWithQuery(listUrl, { ...filterParams, page: page - 1 });
  const statistics = data.statistics || null;
  const languageOptions = Object.entries(langs);
  const listVerdictTexts = verdictTexts(statusTexts);
  const statusOptions: Array<[string, string]> = Object.keys(statusTexts).length
    ? Object.keys(statusTexts).map((key) => [key, statusLabel(key, statusTexts)])
    : Object.entries(STATUS_DISPLAY).map(([key, value]) => [key, value.label]);
  const selectedScoreRecord = rdocs.find((rdoc) => String(rdoc._id) === scoreActionRid) || null;
  const selectedScoreAction = scoreActionRid ? recordScoreActions[scoreActionRid] || null : null;
  const filtersActive = Boolean(
    filterParams.uidOrName ||
      filterParams.pid ||
      filterParams.tid ||
      filterParams.lang ||
      filterParams.status ||
      filterParams.from ||
      filterParams.to ||
      filterParams.all ||
      filterParams.allDomain ||
      filterParams.stat,
  );

  function updateScoreAction(rid: string, payload: RecordScoreResponse) {
    setRecords((current) => {
      if (!payload.rdoc && !payload.recordScoreAction && !current.recordScoreActions[rid]) return current;
      const index = current.rdocs.findIndex((row) => normalizeId(row._id) === rid);
      if (index < 0) return current;
      const updated = { ...current.recordScoreActions };
      if (payload.recordScoreAction) updated[rid] = payload.recordScoreAction;
      else delete updated[rid];
      const rows = current.rdocs.slice();
      if (payload.rdoc) rows[index] = mergeScoreActionRecord(rows[index], payload.rdoc);
      return { rdocs: rows, recordScoreActions: updated };
    });
  }

  useRecordSocket({
    filters: {
      tid: filterParams.tid || undefined,
      practice: postContestPracticeActive || undefined,
      virtual: virtualRecords || undefined,
      pid: filterParams.pid || undefined,
      uidOrName: filterParams.uidOrName || undefined,
      lang: filterParams.lang || undefined,
      status: filterStatus || undefined,
      from: filterParams.from || undefined,
      to: filterParams.to || undefined,
      all: filterParams.all === '1' || undefined,
      allDomain: filterParams.allDomain === '1' || undefined,
    },
    visibleRecordIds: () => rdocs.map((row) => normalizeId(row._id)),
    onRdoc: (rdoc) => {
      const id = normalizeId(rdoc._id);
      if (!id) throw new TypeError('提交记录推送缺少记录 ID');
      setRecords((current) => {
        // The server orders by descending ObjectId. Only the first page admits new rows.
        const index = current.rdocs.findIndex((row) => normalizeId(row._id) <= id);
        const position = index < 0 ? current.rdocs.length : index;
        const existing = index >= 0 && normalizeId(current.rdocs[index]._id) === id;
        if (!existing && (page !== 1 || position >= pageSize)) return current;
        const rows = current.rdocs.slice();
        if (existing) rows[position] = rdoc;
        else rows.splice(position, 0, rdoc);
        if (rows.length > pageSize) {
          const actions = { ...current.recordScoreActions };
          delete actions[normalizeId(rows.pop()?._id)];
          return { rdocs: rows, recordScoreActions: actions };
        }
        return { ...current, rdocs: rows };
      });
    },
    onRecordScoreAction: (action, rid) => {
      updateScoreAction(rid, { recordScoreAction: action as RecordScoreAction | null });
    },
    // /record-conn is outside the Vigil client allowlist and would be sent back
    // to the exam home. The list itself is already inside the shell.
    disabled: inExam || (!bs.user.signedIn && !filterParams.tid),
  });

  return (
    <Page width="wide">
      {(data.notification || []).map((item, index) =>
        item?.name ? (
          <Alert key={`${item.name}-${index}`} tone="warning">
            {item.name}
          </Alert>
        ) : null,
      )}
      {postContestPracticeActive ? (
        <Alert tone="info">
          这里只显示你在该题上的普通个人提交，不计入原比赛成绩、罚时或排行榜。
        </Alert>
      ) : null}
      <PageHeader title={inExam ? '提交记录' : '评测记录'} description={inExam ? '这场考试中你的提交' : '所有提交记录'} />

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between lg:hidden">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-expanded={filtersExpanded}
            aria-controls="record-list-filters"
            onClick={() => setFiltersExpanded((open) => !open)}
          >
            <Filter />
            {filtersExpanded ? '收起筛选' : `筛选${filtersActive ? ' · 已启用' : ''}`}
          </Button>
        </div>
        <form
          id="record-list-filters"
          method="get"
          action={listUrl}
          className={cn('flex flex-col gap-3', filtersExpanded ? 'flex' : 'hidden lg:flex')}
        >
          {postContestPracticeActive ? <input type="hidden" name="practice" value="1" /> : null}
          {virtualRecords ? <input type="hidden" name="virtual" value="1" /> : null}
          <Toolbar className="items-end">
            {inExam && !isExamAdmin ? null : (
              <FormField label="用户" className="w-full sm:w-56">
                <Input name="uidOrName" size="sm" defaultValue={data.filterUidOrName || ''} placeholder={data.canSearchStudents ? '学号、姓名、用户名或 UID' : '用户名或 UID'} />
              </FormField>
            )}
            <FormField label="题目" className="w-full sm:w-32">
              <Input name="pid" size="sm" defaultValue={data.filterPid || ''} placeholder="题号" />
            </FormField>
            {inExam ? null : (
              <FormField label="比赛" className="w-full sm:w-32">
                <Input name="tid" size="sm" defaultValue={data.filterTid || ''} placeholder="比赛 ID" />
              </FormField>
            )}
            <FormField label="语言" className="w-full sm:w-32">
              <SimpleSelect
                name="lang"
                size="sm"
                defaultValue={data.filterLang || ''}
                options={[
                  { value: '', label: '全部语言' },
                  ...languageOptions.map(([key, value]) => ({
                    value: key,
                    label: String(value?.display || value?.name || key),
                  })),
                ]}
              />
            </FormField>
            <FormField label="状态" className="w-full sm:w-32">
              <SimpleSelect
                name="status"
                size="sm"
                defaultValue={filterStatus}
                options={[
                  { value: '', label: '全部提交' },
                  ...statusOptions.map(([key, label]) => ({
                    value: key,
                    label,
                  })),
                ]}
              />
            </FormField>
            {inExam ? null : (
              <>
                <FormField label="开始日期（北京时间）" htmlFor="record-from" className="w-full sm:w-48">
                  <Input id="record-from" name="from" type="date" size="sm" defaultValue={data.filterFrom || ''} />
                </FormField>
                <FormField label="结束日期（含当天）" htmlFor="record-to" className="w-full sm:w-48">
                  <Input id="record-to" name="to" type="date" size="sm" defaultValue={data.filterTo || ''} />
                </FormField>
              </>
            )}
            <Button type="submit" variant="primary" size="sm">
              <Filter />
              筛选
            </Button>
            <Button asChild variant="secondary" size="sm">
              <a
                href={buildUrlWithQuery(listUrl, {
                  tid: filterParams.tid,
                  practice: filterParams.practice,
                  virtual: filterParams.virtual,
                  pid: postContestPracticeActive ? filterParams.pid : undefined,
                })}
              >
                <RotateCcw />
                重置
              </a>
            </Button>
          </Toolbar>
          {inExam ? null : (
            <div className="flex flex-wrap gap-4 text-xs text-fg-subtle">
              {hideAllScopeCheckboxes ? null : (
                <>
                  <label className="inline-flex items-center gap-2">
                    <Checkbox size="sm" name="all" value="1" defaultChecked={!!data.all} />
                    包含比赛记录
                  </label>
                  <label className="inline-flex items-center gap-2">
                    <Checkbox size="sm" name="allDomain" value="1" defaultChecked={!!data.allDomain} />
                    全站域记录
                  </label>
                </>
              )}
              <label className="inline-flex items-center gap-2">
                <Checkbox size="sm" name="stat" value="1" defaultChecked={!!statistics} />
                显示统计
              </label>
            </div>
          )}
        </form>
      </div>

      <Panel flush className="min-w-0">
          <ScrollArea className="max-h-[min(65vh,680px)] w-full" orientation="both">
            {/* ds-allow DS005: 记录宽表必须保留原生 table，才能放进这条双向滚动的 ScrollArea */}
            <table className={cn(RECORD_NATIVE_TABLE_CLASS, 'min-w-[56rem]')}>{/* ds-allow DS004: 记录表至少 56rem，避免列被压扁，间距档没有这个宽度 */}
              <TableHeader>
                <TableRow>
                  <TableHead className="w-28">状态</TableHead>
                  <TableHead className="min-w-0">题目</TableHead>
                  <TableHead className="w-28">用户</TableHead>
                  {hasStudentColumn ? <TableHead className="w-32">学号 / 姓名</TableHead> : null}
                  <TableHead className="w-20 text-center">语言</TableHead>
                  <TableHead className="w-24 text-right">得分</TableHead>
                  <TableHead className="w-24 text-right">时间</TableHead>
                  <TableHead className="w-24 text-right">内存</TableHead>
                  <TableHead className="w-28 text-right">提交时间</TableHead>
                  {showRecordManage ? <TableHead className="text-right">管理</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
              {rdocs.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8 + (hasStudentColumn ? 1 : 0) + (showRecordManage ? 1 : 0)}>
                    <EmptyState compact title="暂无提交记录" />
                  </TableCell>
                </TableRow>
              ) : (
                rdocs.map((r) => {
                  const user = getUser(udict, r.uid);
                  const pdoc = lookupRecordProblem(r);
                  const recordUrl = inExam && examUrls.record
                    ? replaceRouteTokens(examUrls.record, { RID: String(r._id) })
                    : buildUrlWithQuery(
                        replaceRouteTokens(
                          domainRecordRoute(bs.urls.recordDetail, r.domainId, bs.domain.id, isAllDomainList),
                          { RID: String(r._id) },
                        ),
                        {
                          tid: practiceTid,
                          practice: postContestPracticeActive,
                          virtual: virtualRecords,
                        },
                      );
                  const problemUrl = inExam && examUrls.problem
                    ? replaceRouteTokens(examUrls.problem, { PID: String(r.pid) })
                    : buildUrlWithQuery(
                        replaceRouteTokens(
                          domainRecordRoute(bs.urls.problemDetail, r.domainId, bs.domain.id, isAllDomainList),
                          { PID: String(r.pid) },
                        ),
                        {
                          tid: practiceTid,
                          virtual: virtualAttemptOpen,
                        },
                      );
                  const scoreAction = recordScoreActions[String(r._id)];
                  const vpHref = virtualRejudgeHref(r);
                  const problemLabel = pdoc.title ? `${r.pid}. ${pdoc.title}` : String(r.pid ?? '');
                  return (
                    <TableRow key={String(r._id)}>
                      <TableCell>
                        <a href={recordUrl} className="hover:underline" title={typeof r.status === 'number' ? statusDisplay(r.status, listVerdictTexts).label : '查看提交记录'}>
                          {typeof r.status === 'number' ? <Verdict status={r.status} texts={listVerdictTexts} compact /> : '未公开'}
                        </a>
                      </TableCell>
                      <TableCell className="min-w-0 max-w-72">
                        <a
                          href={problemUrl}
                          title={problemLabel}
                          className="block min-w-0 truncate font-medium text-fg hover:text-brand-fg hover:underline"
                        >
                          {problemLabel}
                        </a>
                      </TableCell>
                      <TableCell className="text-sm text-fg">{user?.uname || `#${r.uid}`}</TableCell>
                      {hasStudentColumn ? (
                        <TableCell className="text-xs">
                          {studentDict[String(r.uid)] ? (
                            <>
                              <div className="font-mono tabular">{studentDict[String(r.uid)].studentId}</div>
                              <div className="text-fg-subtle">{studentDict[String(r.uid)].realName}</div>
                            </>
                          ) : (
                            <span className="text-fg-disabled">—</span>
                          )}
                        </TableCell>
                      ) : null}
                      <TableCell className="text-center">
                        <Badge variant="outline" size="sm">
                          {langDisplay(langs, r.lang)}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular">
                        {r.score != null ? (
                          <span className="inline-flex items-baseline justify-end gap-0.5">
                            <span className={cn('font-semibold', scoreToneClass(r.score, recordFullScore(r, pdoc.config)))}>{r.score}</span>
                            {typeof r.judgeMaxScore === 'number' && Number.isFinite(r.judgeMaxScore) && r.judgeMaxScore > 0 ? (
                              <span className="text-xs text-fg-subtle">/{r.judgeMaxScore}</span>
                            ) : null}
                          </span>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell align="right" className="text-right tabular text-xs text-fg-subtle">{formatTime(r.time, r.status)}</TableCell>
                      <TableCell align="right" className="text-right tabular text-xs text-fg-subtle">{formatMemory(r.memory)}</TableCell>
                      <TableCell className="text-right text-xs tabular text-fg-subtle">{formatRecordTime(r._id || r.judgeAt, locale)}</TableCell>
                      {showRecordManage ? (
                        <TableCell className="whitespace-nowrap text-right">
                          {scoreAction ? (
                            <div className="inline-flex justify-end gap-1">
                              {scoreAction.kind === 'rejudge' && vpHref ? (
                                <Button asChild size="sm" variant="ghost">
                                  <a href={vpHref}>确认重测</a>
                                </Button>
                              ) : (
                                <Button type="button" size="sm" variant="ghost" onClick={() => setScoreActionRid(String(r._id))}>
                                  {scoreAction.kind === 'cancel' ? '取消成绩' : '重新评测'}
                                </Button>
                              )}
                              {scoreAction.kind === 'cancel' && vpHref ? (
                                <Button asChild size="sm" variant="ghost">
                                  <a href={vpHref}>确认重测</a>
                                </Button>
                              ) : null}
                            </div>
                          ) : canRejudgeVirtual && vpHref ? (
                            <Button asChild size="sm" variant="ghost">
                              <a href={vpHref}>确认重测</a>
                            </Button>
                          ) : null}
                        </TableCell>
                      ) : null}
                    </TableRow>
                  );
                })
              )}
              </TableBody>
            </table>
          </ScrollArea>
      </Panel>

      <RecordScoreActionDialog
        open={!!selectedScoreRecord && !!selectedScoreAction}
        record={selectedScoreRecord}
        action={selectedScoreAction}
        endpoint={
          selectedScoreRecord
            ? replaceRouteTokens(
                domainRecordRoute(bs.urls.recordDetail, selectedScoreRecord.domainId, bs.domain.id, isAllDomainList),
                { RID: String(selectedScoreRecord._id) },
              )
            : ''
        }
        problemTitle={selectedScoreRecord ? String(lookupRecordProblem(selectedScoreRecord)?.title || selectedScoreRecord.pid) : ''}
        username={selectedScoreRecord ? String(getUser(udict, selectedScoreRecord.uid)?.uname || `#${selectedScoreRecord.uid}`) : ''}
        onOpenChange={(open) => {
          if (!open) setScoreActionRid('');
        }}
        onSuccess={(payload) => {
          if (payload.rdoc?._id) updateScoreAction(normalizeId(payload.rdoc._id), payload);
        }}
      />

      <div className="flex items-center justify-center gap-2">
        {page > 1 ? (
          <Button asChild variant="secondary" size="sm">
            <a href={prevUrl}>上一页</a>
          </Button>
        ) : (
          <Button variant="secondary" size="sm" disabled>
            上一页
          </Button>
        )}
        <span className="text-xs tabular text-fg-subtle">第 {page} 页</span>
        {rdocs.length ? (
          <Button asChild variant="secondary" size="sm">
            <a href={nextUrl}>下一页</a>
          </Button>
        ) : (
          <Button variant="secondary" size="sm" disabled>
            下一页
          </Button>
        )}
      </div>

      {statistics ? (
        <Panel
          title="评测统计"
          actions={
            data.statisticsScope === 'contest' ? (
              <Badge variant="outline" size="sm">本场比赛</Badge>
            ) : data.statisticsScope === 'all' ? (
              <Badge variant="outline" size="sm">全站</Badge>
            ) : null
          }
        >
          <div className="grid gap-2 sm:grid-cols-4 lg:grid-cols-7">
            {[
              ['5 分钟', 'd5min'],
              ['1 小时', 'd1h'],
              ['今日', 'day'],
              ['本周', 'week'],
              ['本月', 'month'],
              ['今年', 'year'],
              ['总计', 'total'],
            ].map(([label, key]) => (
              <div key={key} className="rounded-md border border-line bg-surface-sunken px-3 py-2">
                <div className="text-2xs text-fg-subtle">{label}</div>
                <div className="font-mono text-sm font-medium tabular">{statistics[key] ?? 0}</div>
              </div>
            ))}
          </div>
          {data.statisticsScope === 'contest' ? (
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              <div className="rounded-md border border-line bg-surface-sunken px-3 py-2">
                <div className="text-2xs text-fg-subtle">本场 AC</div>
                <div className="font-mono text-sm font-medium tabular">{statistics.accepted ?? 0}</div>
              </div>
              <div className="rounded-md border border-line bg-surface-sunken px-3 py-2">
                <div className="text-2xs text-fg-subtle">提交人数</div>
                <div className="font-mono text-sm font-medium tabular">{statistics.participants ?? 0}</div>
              </div>
              <div className="rounded-md border border-line bg-surface-sunken px-3 py-2">
                <div className="text-2xs text-fg-subtle">人均提交</div>
                <div className="font-mono text-sm font-medium tabular">
                  {statistics.participants ? (statistics.total / statistics.participants).toFixed(1) : '—'}
                </div>
              </div>
            </div>
          ) : null}
        </Panel>
      ) : null}
    </Page>
  );
}

function readRecordStatusPayload(value: unknown): {
  rdoc: Pick<RecordDocument, 'status' | 'score' | 'judgeMaxScore' | 'time' | 'memory' | 'judging'>;
  statusVisible: boolean | undefined;
  testHints: RecordTestHints;
} | null {
  if (!value || typeof value !== 'object') return null;
  interface StatusPayload { rdoc?: unknown; examRecordStatusVisible?: unknown; testHints?: unknown }
  const body = value as StatusPayload & { page?: { data?: StatusPayload } };
  const payload = body.rdoc ? body : body.page?.data;
  const record = payload?.rdoc;
  if (!record || typeof record !== 'object') return null;
  const source = record as Record<string, unknown>;
  const status = source.status;
  const score = source.score;
  const judgeMaxScore = source.judgeMaxScore;
  const time = source.time;
  const memory = source.memory;
  return {
    // Each response is a complete feedback projection; omitted fields may have
    // become private and must replace the previous visible values.
    rdoc: {
      judging: typeof source.judging === 'boolean' ? source.judging : undefined,
      status: typeof status === 'number' && Number.isFinite(status) ? status : undefined,
      score: typeof score === 'number' && Number.isFinite(score) ? score : undefined,
      judgeMaxScore: typeof judgeMaxScore === 'number' && Number.isFinite(judgeMaxScore) && judgeMaxScore > 0 ? judgeMaxScore : undefined,
      time: typeof time === 'number' && Number.isFinite(time) ? time : undefined,
      memory: typeof memory === 'number' && Number.isFinite(memory) ? memory : undefined,
    },
    statusVisible: typeof payload?.examRecordStatusVisible === 'boolean' ? payload.examRecordStatusVisible : undefined,
    testHints: readRecordTestHints(payload?.testHints),
  };
}

const NON_RECOVERABLE_EXAM_POLL_STATUSES = new Set([401, 403, 404]);

function isExamRecordJudging(
  record: Pick<RecordDocument, 'judging' | 'status'>,
  statusVisible: boolean,
): boolean {
  return typeof record.judging === 'boolean'
    ? record.judging
    : statusVisible && !isTerminalJudgeStatus(record.status);
}

function ExamRecordStatus({
  visible,
  rdoc,
  fullScore,
  texts,
}: {
  visible: boolean;
  rdoc: RecordDocument;
  fullScore: number;
  texts: Record<string, string>;
}) {
  const showStatus = visible && typeof rdoc.status === 'number';
  return (
    <>
      {!visible ? <span>这场考试不显示对错</span> : typeof rdoc.status === 'number' ? (
        <Verdict status={rdoc.status} size="lg" texts={texts} />
      ) : <span>等待评测</span>}
      {showStatus || typeof rdoc.score === 'number' ? (
        <span className="inline-flex items-baseline gap-1 tabular">
          {typeof rdoc.score === 'number' ? <span className="text-xs text-fg-subtle">评测分</span> : null}
          <span className={cn('font-semibold', scoreToneClass(rdoc.score, fullScore))}>{rdoc.score ?? '—'}</span>
          {typeof rdoc.score === 'number' && typeof rdoc.judgeMaxScore === 'number' && Number.isFinite(rdoc.judgeMaxScore) && rdoc.judgeMaxScore > 0 ? (
            <span className="text-xs text-fg-subtle">/ {rdoc.judgeMaxScore}</span>
          ) : null}
        </span>
      ) : null}
      {showStatus ? (
        <>
          <span className="tabular">{formatTime(rdoc.time, rdoc.status)}</span>
          <span className="tabular">{formatMemory(rdoc.memory)}</span>
        </>
      ) : null}
    </>
  );
}

export function RecordDetailPage() {
  const bs = useBootstrap();
  const data = bs.page.data as RecordDetailPageData;
  const initialRdoc = data.rdoc || {};
  const [rdoc, setRdoc] = useState<RecordDocument>(initialRdoc);
  const [examRecordStatusVisible, setExamRecordStatusVisible] = useState(data.examRecordStatusVisible !== false);
  const [recordScoreAction, setRecordScoreAction] = useState<RecordScoreAction | null>(data.recordScoreAction || null);
  const canRejudgeVirtual = data.canRejudgeVirtual === true;
  const [scoreActionOpen, setScoreActionOpen] = useState(false);
  const pdoc = data.pdoc || {};
  const detailVerdictTexts = verdictTexts(data.statusTexts || {});
  const detailFullScore = recordFullScore(rdoc, pdoc.config);
  const subtaskFullScores = configuredSubtaskFullScores(pdoc.config);
  const code = data.code || rdoc.code || '';
  const codeView = recordCodeView(code, pdoc);
  const locale = bs.locale;
  const user = data.udoc || getUser(bs.udict, rdoc.uid);
  const recordIdentity = resolveRecordIdentity({
    user,
    uid: rdoc.uid,
    student: data.recordStudent,
  });
  const cases = rdoc.testCases || rdoc.cases || [];
  // PTA-style per-test-point hints, already visibility-filtered server-side
  // (RecordDetailHandler). Keyed by case identity `${subtaskId}-${caseId}` (the
  // same numbering the judge assigns), looked up per row below.
  const [testHints, setTestHints] = useState(() => readRecordTestHints(data.testHints));
  const compilerTexts = collectTexts(rdoc.compilerTexts);
  const judgeTexts = collectTexts(rdoc.judgeTexts);
  const subtasks = normalizeSubtasks(rdoc.subtasks);
  const tabs = recordDetailTabs({ hasCode: !!code, caseCount: cases.length });
  const [activeTab, setActiveTab] = useState<RecordDetailTab>(() => defaultRecordDetailTab({ hasCode: !!code, caseCount: cases.length }));
  const [casePage, setCasePage] = useState(1);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const currentTab = tabs.includes(activeTab) ? activeTab : defaultRecordDetailTab({ hasCode: !!code, caseCount: cases.length });
  const caseSummary = summarizeRecordCases(cases);
  const casePageData = paginateRecordCases(cases, casePage);
  const canSplitWorkspace = tabs.includes('code') && tabs.includes('cases');
  const showCasesPanel = currentTab === 'cases' || (canSplitWorkspace && currentTab === 'code');
  const showCodePanel = currentTab === 'code' || (canSplitWorkspace && currentTab === 'cases');
  const allRevs = Object.entries(data.allRevs || {});
  const examUrls = data.examMode?.urls || {};
  const teamExamMode = readTeamExamModeContext(data.examMode);
  const postContestPracticeRecordAccess = data.postContestPracticeRecordAccess === true;
  const virtualRecords = data.virtual === true;
  const virtualAttemptOpen = data.virtualAttemptOpen === true;
  const detailMode = recordDetailMode({
    hasExamMode: !!data.examMode || data.examRecordCodeOnly === true,
    hasContestContext: !!data.tdoc,
    postContestPractice: postContestPracticeRecordAccess,
  });
  const showCaseHints = !data.tdoc || postContestPracticeRecordAccess || virtualRecords || isTerminalJudgeStatus(rdoc.status);
  const practiceTid = postContestPracticeRecordAccess || virtualRecords ? normalizeId(data.practiceTid || data.tdoc?.docId) : '';
  const recordUrlBase = examUrls.record
    ? String(examUrls.record).replace('__RID__', String(rdoc._id))
    : replaceRouteTokens(bs.urls.recordDetail, { RID: String(rdoc._id) });
  const recordUrl = buildUrlWithQuery(recordUrlBase, {
    tid: practiceTid,
    practice: postContestPracticeRecordAccess,
    virtual: virtualRecords,
  });
  const downloadUrl = buildUrlWithQuery(recordUrl, { download: true });
  const codeDownloadAvailable = recordCodeDownloadAvailable({
    mode: detailMode,
    serverAvailable: data.examRecordDownloadAvailable,
    hasInlineCode: !!code,
    hasCodeFile: !!rdoc.files?.code,
    hasHackFile: !!rdoc.files?.hack,
  });
  const problemUrlBase = examUrls.workspaceProblem
    ? String(examUrls.workspaceProblem).replace('__PID__', String(rdoc.pid))
    : examUrls.problem
      ? String(examUrls.problem).replace('__PID__', String(rdoc.pid))
      : replaceRouteTokens(bs.urls.problemDetail, { PID: String(rdoc.pid) });
  const problemUrl = data.setPracticeUrls?.problem ?? buildUrlWithQuery(problemUrlBase, { tid: practiceTid, virtual: virtualAttemptOpen || undefined });
  const recordListUrl = data.setPracticeUrls?.records ?? (virtualRecords
    ? buildUrlWithQuery(bs.urls.records, {
        tid: practiceTid,
        virtual: true,
        pid: rdoc.pid,
      })
    : postContestPracticeRecordAccess
      ? buildUrlWithQuery(bs.urls.records, {
          tid: practiceTid,
          practice: true,
          pid: rdoc.pid,
          uidOrName: bs.user?.id,
        })
      : examUrls.workspaceRecords || examUrls.records || examUrls.problems || bs.urls.records);

  useRecordSocket({
    path: '/record-detail-conn',
    filters: {
      rid: String(rdoc._id || ''),
      tid: practiceTid || undefined,
      practice: postContestPracticeRecordAccess || undefined,
      virtual: virtualRecords || undefined,
    },
    onRdoc: (next) => {
      if (!next || !next._id) return;
      // A live snapshot replaces all feedback. Only the submitted source can be omitted for bandwidth.
      setRdoc((current) => ({ code: current.code, files: current.files, ...next }));
    },
    onRecordScoreAction: (action) => setRecordScoreAction((action as RecordScoreAction | null) || null),
    onTestHints: (hints) => setTestHints(readRecordTestHints(hints)),
    disabled: !rdoc._id || detailMode === 'exam-code' || Boolean(data.rev),
  });

  const examPollSeqRef = useRef(0);
  const examStatusVisibleRef = useRef(examRecordStatusVisible);
  examStatusVisibleRef.current = examRecordStatusVisible;
  const isExamJudging = detailMode === 'exam-code' && isExamRecordJudging(rdoc, examRecordStatusVisible);

  useEffect(() => {
    if (!isExamJudging) return undefined;
    let stopped = false;
    let inFlight = false;
    let timer: number | undefined;
    let activeController: AbortController | null = null;

    const scheduleNext = () => {
      if (stopped || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 2000);
    };

    const refresh = async () => {
      if (stopped || inFlight) return;
      inFlight = true;
      const seq = ++examPollSeqRef.current;
      const controller = new AbortController();
      activeController = controller;
      try {
        const response = await fetchHydroResponse(recordUrl, {
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (stopped || controller.signal.aborted || seq !== examPollSeqRef.current) return;
        if (NON_RECOVERABLE_EXAM_POLL_STATUSES.has(response.status)) {
          stopped = true;
          console.warn('[RecordDetailPage] Exam record polling stopped on non-recoverable status', {
            recordUrl,
            status: response.status,
          });
          return;
        }
        if (!response.ok) return;
        const next = readRecordStatusPayload(await response.json());
        if (!next || stopped || controller.signal.aborted || seq !== examPollSeqRef.current) return;
        const nextStatusVisible = next.statusVisible ?? examStatusVisibleRef.current;
        setRdoc((current) => ({ ...current, ...next.rdoc }));
        setTestHints(next.testHints);
        if (next.statusVisible !== undefined) setExamRecordStatusVisible(next.statusVisible);
        if (!isExamRecordJudging(next.rdoc, nextStatusVisible)) {
          stopped = true;
        }
      } catch (error) {
        if (stopped || controller.signal.aborted || seq !== examPollSeqRef.current) return;
        if (error instanceof Error && error.name === 'AbortError') return;
        console.warn('[RecordDetailPage] Exam record refresh failed', { rid: rdoc._id, reason: error instanceof Error ? error.name : typeof error });
        // The next tick retries. A failed refresh must not wipe the status already shown.
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = false;
        if (!stopped) scheduleNext();
      }
    };

    scheduleNext();
    return () => {
      stopped = true;
      examPollSeqRef.current += 1;
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      activeController?.abort();
      activeController = null;
    };
  }, [isExamJudging, recordUrl, rdoc._id]);

  const handleCopyCode = async () => {
    try {
      await copyRecordCode(codeView.text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  if (isObjectiveRecordProblem(pdoc)) {
    return (
      <Page width="wide">
        <PageHeader
          breadcrumb={<Breadcrumb items={[{ label: '记录', href: recordListUrl }, { label: '客观题' }]} />}
          title={`提交记录 #${String(rdoc._id).slice(-8)}`}
          meta={<span className="tabular">{formatRecordTime(rdoc._id, locale)}</span>}
        />
        <ObjectiveRecordResult
          pdoc={pdoc}
          rdoc={rdoc}
          code={code}
          problemUrl={problemUrl}
          username={recordIdentity.username}
          student={detailMode === 'exam-code' ? null : recordIdentity.student}
          submittedAt={formatRecordTime(rdoc._id, locale)}
        />
        {recordScoreAction ? (
          <RecordScoreManageCard action={recordScoreAction} record={rdoc} onOpen={() => setScoreActionOpen(true)} />
        ) : canRejudgeVirtual ? (
          <VirtualRejudgeCard record={rdoc} />
        ) : null}
        <RecordScoreActionDialog
          open={scoreActionOpen && !!recordScoreAction}
          record={rdoc}
          action={recordScoreAction}
          endpoint={recordUrl}
          problemTitle={String(pdoc.title || rdoc.pid || '')}
          username={recordIdentity.username}
          onOpenChange={setScoreActionOpen}
          onSuccess={(payload) => {
            if (payload.rdoc) setRdoc((current) => mergeScoreActionRecord(current, payload.rdoc!));
            setRecordScoreAction(payload.recordScoreAction || null);
          }}
        />
      </Page>
    );
  }

  const detailTitle = `${detailMode === 'exam-code' ? '提交代码' : '提交记录'} #${String(rdoc._id).slice(-8)}`;
  const inSetContext = Boolean(data.setPracticeUrls || data.tdoc || postContestPracticeRecordAccess || virtualRecords);
  return (
    <Page width="wide">
      {postContestPracticeRecordAccess ? (
        <Alert tone="info">
          这是个人赛后补题记录，不计入原比赛成绩、罚时或排行榜。
        </Alert>
      ) : null}
      <PageHeader
        breadcrumb={<Breadcrumb items={[{ label: '记录', href: recordListUrl }, { label: detailMode === 'exam-code' ? '提交代码' : '提交记录' }]} />}
        title={detailTitle}
        meta={detailMode === 'exam-code' ? (
          <ExamRecordStatus visible={examRecordStatusVisible} rdoc={rdoc} fullScore={detailFullScore} texts={detailVerdictTexts} />
        ) : (
          <>
            {typeof rdoc.status === 'number' ? <Verdict status={rdoc.status} texts={detailVerdictTexts} size="lg" /> : '判定未公开'}
            <span className="inline-flex items-baseline gap-1 tabular">
              {inSetContext && rdoc.score != null ? <span className="text-xs text-fg-subtle">评测原始分</span> : null}
              <span className={cn('font-semibold', scoreToneClass(rdoc.score, detailFullScore))}>{rdoc.score ?? '—'}</span>
              {rdoc.score != null && typeof rdoc.judgeMaxScore === 'number' && Number.isFinite(rdoc.judgeMaxScore) && rdoc.judgeMaxScore > 0 ? (
                <span className="text-xs text-fg-subtle">/ {rdoc.judgeMaxScore}</span>
              ) : null}
            </span>
            <span>{langDisplay(data.langs, rdoc.lang)}</span>
            <span>{formatRecordTime(rdoc._id, locale)}</span>
            <span className="tabular">{formatTime(rdoc.time, rdoc.status)}</span>
            <span className="tabular">{formatMemory(rdoc.memory)}</span>
          </>
        )}
        actions={codeDownloadAvailable && (!teamExamMode || teamExamMode.canEditCode) ? (
          <Button asChild variant="secondary" size="sm">
            <a href={downloadUrl}>
              <Download />
              {rdoc.files?.hack ? '下载 Hack 输入' : '下载代码'}
            </a>
          </Button>
        ) : null}
      />

      {detailMode === 'exam-code' ? (
        <div className="flex flex-col gap-6">
          <RecordIdentity problemUrl={problemUrl} problemTitle={pdoc.title || String(rdoc.pid)} username={recordIdentity.username} student={null} />
          {examRecordStatusVisible && !isExamJudging ? <TestPointHints hints={testHints} /> : null}
          <Panel flush>
            <RecordCodeContent data={data} rdoc={rdoc} code={codeView.text} hasCode={!!code} error={codeView.error} copyState={copyState} onCopy={() => void handleCopyCode()} examCodeOnly />
          </Panel>
        </div>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="flex min-w-0 flex-col gap-6">
        <div className="flex min-w-0 flex-col gap-4">
            <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-fg">评测详情</p>
                <p className="mt-0.5 text-xs text-fg-subtle">在摘要、测试点和源码之间直接切换</p>
              </div>
              <div className="min-w-0 overflow-x-auto scrollbar-none">
                <MiniTabs
                  value={currentTab}
                  onValueChange={setActiveTab}
                  size="md"
                  className="max-w-full"
                  aria-label="提交详情视图"
                  items={tabs.map((tab) => ({
                    value: tab,
                    label: tab === 'overview' ? '概览' : tab === 'cases' ? '测试点' : '代码',
                    count: tab === 'cases' ? cases.length : undefined,
                    icon: tab === 'overview' ? LayoutDashboard : tab === 'cases' ? ListChecks : Code2,
                  }))}
                />
              </div>
            </div>

            {currentTab === 'overview' ? (
              <div role="tabpanel" className="flex flex-col gap-4">
                <div className="grid gap-3 rounded-lg border border-line bg-surface-sunken p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <p className="text-xs text-fg-subtle">语言</p>
                    <p className="mt-1 font-medium text-fg">{langDisplay(data.langs, rdoc.lang)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-fg-subtle">提交时间</p>
                    <p className="mt-1 font-medium text-fg">{formatRecordTime(rdoc._id, locale)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-fg-subtle">评测时间</p>
                    <p className="mt-1 font-medium text-fg">{rdoc.judgeAt ? formatRecordTime(rdoc.judgeAt, locale) : '—'}</p>
                  </div>
                  <div>
                    <p className="text-xs text-fg-subtle">进度</p>
                    <p className="mt-1 font-medium tabular text-fg">{rdoc.progress != null ? `${Math.trunc(Number(rdoc.progress))}%` : '—'}</p>
                  </div>
                </div>

                <DiagnosticPanel title="编译输出" texts={compilerTexts} />
                <DiagnosticPanel title="评测输出" texts={judgeTexts} />

                {subtasks.length > 0 ? (
                  <Panel title="子任务">
                    <div className="grid w-full min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                      {subtasks.map((subtask) => (
                        <div key={subtask.id} className="w-full min-w-0 rounded-md border border-line bg-surface-sunken p-3">
                          <div className="flex items-center justify-between gap-3">
                            <span className="text-sm font-medium text-fg">#{subtask.id}</span>
                            <Verdict status={verdictStatus(subtask.status)} texts={detailVerdictTexts} compact />
                          </div>
                          <div className="mt-2 flex items-center gap-2 text-xs text-fg-subtle">
                            <span className="tabular">
                              得分{' '}
                              <span className={cn('font-semibold', scoreToneClass(subtask.score, subtaskOwnFullScore(subtask, subtaskFullScores.get(subtask.id), detailFullScore)))}>{subtask.score ?? '—'}</span>
                              {typeof subtask.maxScore === 'number' && Number.isFinite(subtask.maxScore) && subtask.maxScore > 0 ? (
                                <span className="text-fg-subtle">{` / ${subtask.maxScore}`}</span>
                              ) : null}
                            </span>
                            {subtask.type ? (
                              <Badge variant="outline" size="sm">
                                {subtask.type}
                              </Badge>
                            ) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  </Panel>
                ) : null}

                {!compilerTexts.length && !judgeTexts.length && !subtasks.length ? (
                  <EmptyState compact title="当前记录没有额外评测摘要。" />
                ) : null}
              </div>
            ) : null}

            {currentTab !== 'overview' ? (
              <Panel flush>
              <div className={cn(canSplitWorkspace && 'xl:grid xl:grid-cols-2 xl:items-stretch')}>
                {showCasesPanel ? (
                  <div role="tabpanel" className={cn('min-w-0', currentTab !== 'cases' && 'hidden xl:block')}>
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-line px-4 py-3 text-xs text-fg-subtle">
                      <span>
                        共 <strong className="font-semibold tabular text-fg">{caseSummary.total}</strong> 个
                      </span>
                      <span>
                        通过 <strong className="font-semibold tabular text-success-fg">{caseSummary.accepted}</strong>
                      </span>
                      <span>
                        未通过 <strong className="font-semibold tabular text-danger-fg">{caseSummary.failed}</strong>
                      </span>
                      <span>
                        评测中 <strong className="font-semibold tabular text-info-fg">{caseSummary.active}</strong>
                      </span>
                      <span>
                        其他 <strong className="font-semibold tabular text-fg-subtle">{caseSummary.other}</strong>
                      </span>
                    </div>
                    <ScrollArea className="max-h-[min(65vh,680px)] w-full" orientation="both">
                      {/* ds-allow DS005: 测试点行内嵌输出详情，DataTable 不能表达这张原生表 */}
                      <table className={RECORD_NATIVE_TABLE_CLASS}>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-16">#</TableHead>
                            <TableHead>状态</TableHead>
                            <TableHead className="w-20 text-right">得分</TableHead>
                            <TableHead className="w-24 text-right">时间</TableHead>
                            <TableHead className="w-24 text-right">内存</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {casePageData.items.map((c, pageIndex) => {
                            const absoluteIndex = (casePageData.page - 1) * casePageData.pageSize + pageIndex;
                            const message = formatJudgeText(c.message);
                            const subtaskId = c.subtaskId ?? c.subtask;
                            const caseId = c.id ?? absoluteIndex + 1;
                            // Key by the case identity emitted by the judge. Flat
                            // problems are judged as subtask 1.
                            const hint = showCaseHints ? testHints[subtaskId != null ? `${subtaskId}-${caseId}` : `1-${caseId}`] : undefined;
                            const hasOutput = !!(message || hint?.videoUrl);
                            return (
                              <TableRow key={`${subtaskId ?? 'case'}-${caseId}-${absoluteIndex}`}>
                                <TableCell className="font-mono text-xs tabular text-fg-subtle">
                                  {(pdoc.problemKind === 'program_fill'
                                    && typeof pdoc.config === 'object'
                                    && pdoc.config !== null
                                    && !Array.isArray(pdoc.config)
                                    && (pdoc.config as { mode?: unknown }).mode === 'text')
                                    || rdoc.lang === '_'
                                    ? `第 ${subtaskId ?? caseId} 空`
                                    : subtaskId != null ? `${subtaskId}-${caseId}` : caseId}
                                </TableCell>
                                <TableCell>
                                  <Verdict status={verdictStatus(c.status)} texts={detailVerdictTexts} compact />
                                  {hint?.hint ? (
                                    <p className="mt-1 whitespace-pre-wrap break-words text-xs text-warning-fg">提示：{hint.hint}</p>
                                  ) : null}
                                  {hasOutput ? (
                                    <details className="group mt-1">
                                      <summary className="flex min-h-10 cursor-pointer list-none items-center text-xs font-medium text-brand-fg hover:underline">
                                        查看输出
                                      </summary>
                                      <div className="mb-2 flex flex-col gap-2 rounded-lg border border-line bg-surface-sunken p-3">
                                        {message ? (
                                          <pre className="whitespace-pre-wrap break-words font-mono text-xs text-fg-muted">{message}</pre>
                                        ) : null}
                                        {hint?.videoUrl && /^https?:\/\//i.test(hint.videoUrl) ? (
                                          <a
                                            href={hint.videoUrl}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="inline-flex min-h-10 items-center text-xs text-brand-fg hover:underline"
                                          >
                                            ▶ 讲解视频
                                          </a>
                                        ) : null}
                                      </div>
                                    </details>
                                  ) : null}
                                </TableCell>
                                <TableCell className="text-right tabular">
                                  <span className={cn('font-semibold', caseScoreToneClass(c))}>{c.score ?? '—'}</span>
                                </TableCell>
                                <TableCell className="text-right tabular text-sm text-fg-subtle">{formatTime(c.time, c.status)}</TableCell>
                                <TableCell className="text-right tabular text-sm text-fg-subtle">{formatMemory(c.memory)}</TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </table>
                    </ScrollArea>
                    <div className="flex flex-col gap-2 border-t border-line bg-surface-sunken px-4 py-3 text-xs text-fg-subtle sm:flex-row sm:items-center sm:justify-between">
                      <span className="tabular">
                        显示 {casePageData.start}–{casePageData.end} / {casePageData.total}
                      </span>
                      {casePageData.totalPages > 1 ? (
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={casePageData.page === 1}
                            onClick={() => setCasePage(casePageData.page - 1)}
                          >
                            <ChevronLeft />
                            上一页
                          </Button>
                          <span className="min-w-16 text-center tabular">
                            {casePageData.page} / {casePageData.totalPages}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={casePageData.page === casePageData.totalPages}
                            onClick={() => setCasePage(casePageData.page + 1)}
                          >
                            下一页
                            <ChevronRight />
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {showCodePanel && code ? (
                  <div
                    role="tabpanel"
                    className={cn('min-w-0', currentTab !== 'code' && 'hidden xl:block', canSplitWorkspace && 'xl:border-l xl:border-line')}
                  >
                    <RecordCodeContent data={data} rdoc={rdoc} code={codeView.text} hasCode={!!code} error={codeView.error} copyState={copyState} onCopy={() => void handleCopyCode()} />
                  </div>
                ) : null}
              </div>
              </Panel>
            ) : null}
        </div>
          </div>
          <aside className="flex flex-col gap-4">
            <RecordIdentity
              problemUrl={problemUrl}
              problemTitle={pdoc.title || String(rdoc.pid)}
              username={recordIdentity.username}
              student={recordIdentity.student}
            />
          </aside>
        </div>
      )}

      {detailMode !== 'exam-code' && recordScoreAction ? (
        <RecordScoreManageCard action={recordScoreAction} record={rdoc} onOpen={() => setScoreActionOpen(true)} />
      ) : detailMode !== 'exam-code' && canRejudgeVirtual ? (
        <VirtualRejudgeCard record={rdoc} />
      ) : null}

      <RecordScoreActionDialog
        open={scoreActionOpen && !!recordScoreAction}
        record={rdoc}
        action={recordScoreAction}
        endpoint={recordUrl}
        problemTitle={String(pdoc.title || rdoc.pid || '')}
        username={recordIdentity.username}
        onOpenChange={setScoreActionOpen}
        onSuccess={(payload) => {
          if (payload.rdoc) setRdoc((current) => mergeScoreActionRecord(current, payload.rdoc!));
          setRecordScoreAction(payload.recordScoreAction || null);
        }}
      />

      {detailMode !== 'exam-code' && allRevs.length > 0 ? (
        <Panel title="历史版本" flush>
          <div className="divide-y divide-line-subtle">
            <a href={recordUrl} className="flex items-center justify-between px-4 py-3 text-sm text-fg hover:bg-surface-hover">
              <span>最新版本</span>
              {!data.rev ? <Badge variant="outline" size="sm">当前</Badge> : null}
            </a>
            {allRevs.map(([rev, time]) => (
              <a
                key={rev}
                href={buildUrlWithQuery(recordUrl, { rev })}
                className="flex items-center justify-between px-4 py-3 text-sm text-fg hover:bg-surface-hover"
              >
                <span>{formatRecordTime(time, locale)}</span>
                {String(data.rev || '') === rev ? <Badge variant="outline" size="sm">当前</Badge> : null}
              </a>
            ))}
          </div>
        </Panel>
      ) : null}
    </Page>
  );
}
