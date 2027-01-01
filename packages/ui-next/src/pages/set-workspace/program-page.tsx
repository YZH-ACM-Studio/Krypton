import { isRecord, paperAwardForAttempt, STATUS } from '@hydrooj/common';
import {
  acknowledgeCodeSubmission,
  codeDraftScope,
  flushEndCodeDrafts,
  nextCodeSubmissionSequence,
  onEndCodeSubmitted,
  rememberCodeSubmission,
  rememberEndCode,
  scheduleRememberEndCode,
} from './end-save';
import { Difficulty, Verdict } from '@/components/ui/verdict';
import {
  isAcmWorkspace,
  isContestPostPractice,
  isPidLockedInSupplement,
  isSupplementMode,
} from '@/pages/set-workspace/model';
import { parseDraftList, saveRejection, saveRejectionControlCode, validateSaveItems } from './answers';
import type { DraftMap, WsDraft } from './model';
import { edited, useRecovery, type RecoveryValue } from './recovery-drafts';
import type { ObjectiveAnswerActions } from './objective-page';
import { homeworkKindRevealsVerdict, type ClientStructuredCodeSegment, type ProblemKind } from '@hydrooj/common';
import { History, Send, X } from 'lucide-react';
import { memo, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { KryptonIDE, getLangEntry } from '@/components/krypton-ide';
import { readRecordTestHints, TestPointHints, type RecordTestHints } from '@/components/record-test-hints';
import { isPendingJudgeStatus } from '@/lib/pretest-results';
import type { IdePretestHandle } from '@/components/ide-pretest-panel';
import {
  structuredStatementSamples,
  type ProgrammingStatementExample,
  type ProgrammingStatementViewData,
  type StatementState,
} from '@/components/programming-statement';
import { WorkspaceStructuredBench } from './structured-workbench';
import { useProgramFeedback } from './program-feedback';
import type { ExamServerClock } from '@/lib/exam-server-clock';
import { resolvedLimits, WorkspaceAttachments, WorkspaceProblemLayout, WorkspaceStatement } from './problem-layout';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/display';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { createRequestId } from '@/lib/request-id';
import { extractSamples, type SampleCase } from '@/lib/samples';
import { createEmptyStructuredRegionDraft, parseStructuredRegionDraft } from '@/lib/structured-region-draft';
import { formatMoment } from '@/pages/problem-sets/model';
import { getJson, postForm, postJson } from '@/pages/teach/api';
import {
  postDeadlinePracticeHref,
  sectionHref,
  type CellState,
  type SetWorkspace,
  type WorkspaceProblem,
  type WsFlavor,
  type WsGroup,
  type WsItem,
} from '@/pages/set-workspace/model';

const LOAD_FAILURE = '题面加载失败，请刷新页面。';
const DRAFT_FAILURE = '保存草稿失败。';
const SUBMIT_FAILURE = '提交失败。';
const RECORD_FAILURE = '加载评测结果失败。';
const RECORD_LIST_FAILURE = '加载提交记录失败。';
const DEFERRED_RESULT = '已提交，结束后公布成绩';
const PRACTICE_NOTE = '比赛已结束：这里是赛后补题，提交不计入比赛成绩。';
const READONLY_PRACTICE_NOTE = '当前为正式答卷只读视图，本题集已开放自由补题（不计入正式成绩）。';
const PAPER_NOTE = '这道题随整卷评测，交卷后才显示对错。';
const POLL_MS = 2000;
const POLL_LIMIT_MS = 60_000;
const VERIFY_POLL_LIMIT_MS = 120_000;
const VERIFY_SUBMIT_FAILURE = '提交验题失败。';
const GRADE_FALLBACK = '判分失败。';
const GRADE_SHAPE = '判分返回的数据格式不对。';
const VERIFY_STILL_JUDGING = '还在评测，稍后在详情里查看。';
const VERIFY_ROW_LIMIT = 5;
const COLUMN_COLLAPSED = '1';
const LOCAL_CODE_SAVE_DEBOUNCE_MS = 300;
const EMPTY_STRUCTURED_CONFIG: Record<string, unknown> = Object.freeze({});
const EMPTY_REGION_IDS: string[] = [];

interface LangOption {
  value: string;
  label: string;
}

interface ProblemFace {
  content: string;
  config: Record<string, unknown>;
  statement: ProgrammingStatementViewData | null;
}

interface WorkspaceCaseResult {
  id: number | null;
  subtaskId: number | null;
  status: number;
  score: number | null;
}

interface JudgeResult {
  status: number;
  score: number | null;
  judgeMaxScore: number | null;
  time: number | null;
  cases: WorkspaceCaseResult[];
}

interface WorkspaceJudgeResult {
  status: number | null;
  score: number | null;
  judgeMaxScore: number | null;
  time: number | null;
  judging: boolean;
  cases: WorkspaceCaseResult[];
  testHints?: RecordTestHints;
}

function failureText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function columnStorageKey(tid: string): string {
  return `ws-col:${tid}`;
}

function writeStorage(key: string, value: string | null): void {
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
  window.dispatchEvent(new CustomEvent('ws-storage', { detail: { key, value } }));
}

function readConfig(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return EMPTY_STRUCTURED_CONFIG;
  return value;
}

function readState(value: unknown, allowed: readonly StatementState[]): StatementState | null {
  if (typeof value !== 'string') return null;
  for (const state of allowed) {
    if (value === state) return state;
  }
  return null;
}

function readStateBlock(
  value: unknown,
  allowed: readonly StatementState[],
): { state: StatementState; content: string } | null {
  if (!isRecord(value) || typeof value.content !== 'string') return null;
  const state = readState(value.state, allowed);
  if (!state) return null;
  return { state, content: value.content };
}

/** Client views send `{ content }` for background and hints, with no `state`. */
function readContentBlock(value: unknown): { content: string } | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.content !== 'string') return undefined;
  return { content: value.content };
}

function readExamples(value: unknown): { items: ProgrammingStatementExample[] } | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !Array.isArray(value.items)) return undefined;
  const items: ProgrammingStatementExample[] = [];
  for (const item of value.items) {
    if (!isRecord(item) || typeof item.input !== 'string' || typeof item.output !== 'string') return undefined;
    items.push({
      input: item.input,
      output: item.output,
      inputEmpty: item.inputEmpty === true,
      outputEmpty: item.outputEmpty === true,
      note: typeof item.note === 'string' ? item.note : '',
    });
  }
  return { items };
}

function readStatement(value: unknown): ProgrammingStatementViewData | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || value.schemaVersion !== 1 || value.locale !== 'zh-CN') return null;
  const description = readStateBlock(value.description, ['undecided', 'present']);
  const input = readStateBlock(value.input, ['undecided', 'present', 'absent']);
  const output = readStateBlock(value.output, ['undecided', 'present', 'absent']);
  if (!description || !input || !output) return null;
  if (description.state !== 'undecided' && description.state !== 'present') return null;
  const limits = isRecord(value.limits) && typeof value.limits.complete === 'boolean'
    ? { complete: value.limits.complete, time: value.limits.time, memory: value.limits.memory }
    : { complete: false, time: undefined, memory: undefined };
  const examples = readExamples(value.examples);
  const background = readContentBlock(value.background);
  const hints = readContentBlock(value.hints);
  return {
    schemaVersion: 1,
    locale: 'zh-CN',
    ...(background ? { background } : {}),
    description: { state: description.state, content: description.content },
    input,
    output,
    ...(examples ? { examples } : {}),
    ...(hints ? { hints } : {}),
    limits,
  };
}

function parseSegment(value: unknown, index: number): ClientStructuredCodeSegment {
  if (!isRecord(value)) throw new TypeError(`作答区第 ${index + 1} 段不是对象`);
  if (value.type === 'code') {
    if (typeof value.code !== 'string') throw new TypeError(`作答区第 ${index + 1} 段缺少代码`);
    return { type: 'code', code: value.code };
  }
  if (value.type === 'region') {
    if (typeof value.id !== 'string' || !value.id) throw new TypeError(`作答区第 ${index + 1} 段缺少编号`);
    return {
      type: 'region',
      id: value.id,
      ...(typeof value.title === 'string' ? { title: value.title } : {}),
      ...(typeof value.description === 'string' ? { description: value.description } : {}),
      ...(typeof value.prompt === 'string' ? { prompt: value.prompt } : {}),
    };
  }
  throw new TypeError(`作答区第 ${index + 1} 段类型无效`);
}

function readSurface(config: Record<string, unknown>): ClientStructuredCodeSegment[] | null {
  if (!isRecord(config.template) || !Array.isArray(config.template.surface)) return null;
  return config.template.surface.map((segment, index) => parseSegment(segment, index));
}

function faceFromProblem(problem: WorkspaceProblem): ProblemFace {
  return {
    content: problem.content,
    config: readConfig(problem.raw.config),
    statement: readStatement(problem.raw.programmingStatementView),
  };
}

function parseCases(raw: unknown): WorkspaceCaseResult[] {
  if (!Array.isArray(raw)) return [];
  const rows: WorkspaceCaseResult[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.status !== 'number' || !Number.isInteger(item.status)) continue;
    rows.push({
      id: typeof item.id === 'number' && Number.isSafeInteger(item.id) ? item.id : null,
      subtaskId: typeof item.subtaskId === 'number' && Number.isSafeInteger(item.subtaskId) ? item.subtaskId : null,
      status: item.status,
      score: typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : null,
    });
  }
  return rows;
}

function parseRecord(body: unknown): JudgeResult {
  if (!isRecord(body)) throw new TypeError('评测结果不是对象');
  const source = isRecord(body.rdoc) ? body.rdoc : body;
  if (typeof source.status !== 'number' || !Number.isInteger(source.status)) throw new TypeError('评测结果缺少状态');
  const rawCases = isRecord(body.result) && Array.isArray(body.result.cases)
    ? body.result.cases
    : Array.isArray(source.testCases)
      ? source.testCases
      : Array.isArray(source.cases)
        ? source.cases
        : undefined;
  return {
    status: source.status,
    score: typeof source.score === 'number' && Number.isFinite(source.score) ? source.score : null,
    judgeMaxScore: typeof source.judgeMaxScore === 'number' && Number.isFinite(source.judgeMaxScore) && source.judgeMaxScore >= 0
      ? source.judgeMaxScore
      : null,
    time: typeof source.time === 'number' && Number.isFinite(source.time) ? source.time : null,
    cases: parseCases(rawCases),
  };
}

function parseWorkspaceRecord(body: unknown, verdictVisible: boolean): WorkspaceJudgeResult {
  if (!isRecord(body)) throw new TypeError('评测结果不是对象');
  const data = !isRecord(body.rdoc) && isRecord(body.page) && isRecord(body.page.data) ? body.page.data : body;
  if (verdictVisible) {
    const parsed = parseRecord(data);
    const judging = isPendingJudgeStatus(parsed.status);
    return { ...parsed, judging, ...(!judging && { testHints: readRecordTestHints(data.testHints) }) };
  }
  const source = isRecord(data.rdoc) ? data.rdoc : data;
  if (typeof source.judging !== 'boolean') throw new TypeError('评测结果缺少完成状态');
  if (source.score != null && (typeof source.score !== 'number' || !Number.isFinite(source.score))) throw new TypeError('评测分数无效');
  if (source.judgeMaxScore != null && (typeof source.judgeMaxScore !== 'number' || !Number.isFinite(source.judgeMaxScore) || source.judgeMaxScore < 0)) {
    throw new TypeError('评测满分无效');
  }
  return {
    status: null,
    score: typeof source.score === 'number' ? source.score : null,
    judgeMaxScore: typeof source.judgeMaxScore === 'number' ? source.judgeMaxScore : null,
    time: null,
    judging: source.judging,
    cases: [],
  };
}

interface HistoryRow {
  id: string;
  pid: number;
  formalTid: string | null;
  roundId: string | null;
  acceptedAt: number;
  status: number | null;
  lang: string | null;
  score: number | null;
  judgeMaxScore: number | null;
  time: number | null;
  memory: number | null;
  at: string;
}

function historyId(value: unknown, path: string): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (isRecord(value) && typeof value.$oid === 'string' && value.$oid.length > 0) return value.$oid;
  throw new TypeError(`${path} must be an id`);
}

function historyInstant(id: string): string {
  if (!/^[0-9a-f]{24}$/i.test(id)) throw new TypeError(`record id ${id} is not an object id`);
  const seconds = Number.parseInt(id.slice(0, 8), 16);
  if (!Number.isFinite(seconds)) throw new TypeError(`record id ${id} has no timestamp`);
  return new Date(seconds * 1000).toISOString();
}

function optionalText(value: unknown, path: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new TypeError(`${path} 必须是字符串`);
  return value;
}

function optionalNumber(value: unknown, path: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${path} 必须是数字`);
  return value;
}

function optionalNonNegativeNumber(value: unknown, path: string): number | null {
  const num = optionalNumber(value, path);
  if (num !== null && num < 0) throw new TypeError(`${path} 必须是非负数`);
  return num;
}

function formatMemory(kb: number | null): string {
  if (kb === null || kb <= 0) return '—';
  if (kb >= 1024) return `${(kb / 1024).toFixed(0)} MB`;
  return `${kb} KB`;
}

function parseHistory(body: unknown, page: number) {
  if (!isRecord(body)) throw new TypeError('提交记录不是对象');
  const data = !body.rdocs && isRecord(body.page) && isRecord(body.page.data) ? body.page.data : body;
  if (!Array.isArray(data.rdocs)) throw new TypeError('提交记录缺少 rdocs');
  if (data.page !== undefined && data.page !== page) throw new TypeError('提交记录页码不匹配');
  const { pageSize } = data;
  if (pageSize !== undefined && (typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize < 1)) {
    throw new TypeError('提交记录分页大小无效');
  }
  const rows: HistoryRow[] = data.rdocs.map((item, index) => {
    if (!isRecord(item)) throw new TypeError(`提交记录 ${index} 不是对象`);
    const id = historyId(item._id, `rdocs[${index}]._id`);
    if (typeof item.pid !== 'number' || !Number.isSafeInteger(item.pid)) throw new TypeError(`rdocs[${index}].pid 必须是整数`);
    let status: number | null = null;
    if (item.status !== undefined && item.status !== null) {
      if (typeof item.status !== 'number' || !Number.isInteger(item.status)) throw new TypeError(`rdocs[${index}].status 必须是整数`);
      status = item.status;
    }
    const idTime = historyInstant(id);
    const at = optionalText(item.setAcceptedAt, `rdocs[${index}].setAcceptedAt`) ?? idTime;
    const acceptedAt = Date.parse(at);
    if (!Number.isFinite(acceptedAt)) throw new TypeError(`rdocs[${index}].setAcceptedAt 必须是时间`);
    if (item.workspaceExcluded !== undefined && typeof item.workspaceExcluded !== 'boolean') {
      throw new TypeError(`rdocs[${index}].workspaceExcluded 必须是布尔值`);
    }
    // When only scores are open the server returns judging instead of the verdict.
    const eligible = !item.workspaceExcluded && (status !== null || typeof item.judging === 'boolean');
    const formal = item.contest != null && eligible && !item.virtualAttemptId && !item.hackTarget
      && !item.setPractice && !item.setPracticePretest && status !== STATUS.STATUS_CANCELED && status !== STATUS.STATUS_IGNORED;
    return {
      id,
      pid: item.pid,
      formalTid: formal ? historyId(item.contest, `rdocs[${index}].contest`) : null,
      roundId: item.setRoundId == null ? null : historyId(item.setRoundId, `rdocs[${index}].setRoundId`),
      acceptedAt,
      status,
      lang: optionalText(item.lang, `rdocs[${index}].lang`),
      score: optionalNumber(item.score, `rdocs[${index}].score`),
      judgeMaxScore: optionalNonNegativeNumber(item.judgeMaxScore, `rdocs[${index}].judgeMaxScore`),
      time: optionalNumber(item.time, `rdocs[${index}].time`),
      memory: optionalNumber(item.memory, `rdocs[${index}].memory`),
      at,
    };
  });
  return { rows, full: rows.length === pageSize };
}

function historyUrl(template: string, pid: number, page: number, restore: boolean): string {
  const url = new URL(template, window.location.origin);
  if (restore) url.searchParams.set('workspaceHistory', '1');
  url.searchParams.set('pid', String(pid));
  if (page > 1) url.searchParams.set('page', String(page));
  return `${url.pathname}${url.search}`;
}

function StatementHistorySplit({ statement, history }: { statement: ReactNode; history: ReactNode | null }) {
  const [statementPct, setStatementPct] = useState(70);
  const dragging = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (!dragging.current || !panelRef.current) return;
      event.preventDefault();
      const rect = panelRef.current.getBoundingClientRect();
      const pct = ((event.clientY - rect.top) / rect.height) * 100;
      setStatementPct(Math.max(20, Math.min(85, pct)));
    };
    const onUp = () => {
      if (!dragging.current) return;
      dragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);
  if (!history) return <div className="flex h-full min-h-0 flex-col">{statement}</div>;
  return (
    <div ref={panelRef} className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 shrink-0 overflow-hidden" style={{ height: `${statementPct}%` }}>{statement}</div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整题面和提交记录的高度"
        className="h-1.5 shrink-0 cursor-row-resize bg-line transition-colors hover:bg-line-strong"
        onMouseDown={() => {
          dragging.current = true;
          document.body.style.cursor = 'row-resize';
          document.body.style.userSelect = 'none';
        }}
      />
      <div className="min-h-0 overflow-hidden" style={{ height: `${100 - statementPct}%` }}>{history}</div>
    </div>
  );
}

function compareSubmissions(a: HistoryRow, b: HistoryRow, order: ReadonlyMap<string, number>) {
  return a.acceptedAt - b.acceptedAt || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0) || a.id.localeCompare(b.id);
}

interface HistoryRequest {
  url: string | null;
  pid: number;
  submittedRid: string | null;
  refreshKey: string | null;
  visibility: string;
  restore: SetWorkspace | null;
  requestOrder: RefObject<ReadonlyMap<string, number>>;
}

function useSubmissionHistory({ url, pid, submittedRid, refreshKey, visibility, restore, requestOrder }: HistoryRequest) {
  const [history, setHistory] = useState<{
    rows: HistoryRow[]; comparedRid: string | null; latestRid: string | null; visibility: string;
  } | null>(null);
  const [error, setError] = useState('');
  const tid = restore?.tid;
  const roundId = restore?.officialRound?.id ?? null;
  const floor = restore?.examJournalAfter;
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    async function load(template: string) {
      const found = new Map<string, HistoryRow>();
      const boundaries = new Set<string>();
      let latest: HistoryRow | undefined;
      let reachedOlder = false;
      for (let page = 1; ; page++) {
        const body = await getJson(historyUrl(template, pid, page, !!tid), RECORD_LIST_FAILURE, { signal });
        if (signal.aborted) return;
        const batch = parseHistory(body, page);
        const last = batch.rows.at(-1);
        if (last && boundaries.has(last.id)) throw new Error('提交记录已变化，请刷新重试。');
        for (const row of batch.rows) {
          if (row.pid !== pid) continue;
          found.set(row.id, row);
          if (!tid || row.formalTid !== tid || row.roundId !== roundId || (floor && row.id <= floor)) continue;
          if (!latest || compareSubmissions(row, latest, requestOrder.current) > 0) latest = row;
        }
        if (!tid || !batch.full || !last) break;
        // Pages are ordered by acceptance. Only a tied local request can still
        // outrank a result at the page boundary.
        reachedOlder = !!latest && last.acceptedAt < latest.acceptedAt;
        if (latest && (reachedOlder || !submittedRid || latest.id === submittedRid)) break;
        boundaries.add(last.id);
      }
      const comparedRid = submittedRid && (found.has(submittedRid) || reachedOlder) ? submittedRid : null;
      const rows = [...found.values()];
      if (tid && requestOrder.current.size) rows.sort((a, b) => compareSubmissions(b, a, requestOrder.current));
      setHistory({ rows, comparedRid, latestRid: latest?.id ?? null, visibility });
    }
    load(url).catch((cause: unknown) => {
      if (signal.aborted) return;
      setError(failureText(cause, RECORD_LIST_FAILURE));
    });
    return () => controller.abort();
  }, [url, pid, submittedRid, refreshKey, visibility, tid, roundId, floor, requestOrder]);
  const rid = restore && history && (!submittedRid || history.comparedRid === submittedRid) ? history.latestRid : submittedRid;
  return { rows: history?.visibility === visibility ? history.rows : null, rid, error };
}

function SubmissionHistoryImpl({
  rows,
  error,
  detailTemplate,
  linkDetails,
  allHref,
  onClose,
  paperScore,
  rawMax,
  preScaled = false,
}: {
  rows: HistoryRow[] | null;
  error: string;
  detailTemplate: string;
  linkDetails: boolean;
  allHref: string;
  onClose: () => void;
  paperScore: number | null;
  rawMax?: number;
  preScaled?: boolean;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex shrink-0 items-center gap-2 border-b border-line bg-surface-sunken px-3 py-1.5">
        <History className="size-3.5 text-fg-subtle" />
        <span className="text-xs font-medium text-fg">提交记录</span>
        {rows ? <span className="text-2xs text-fg-subtle tabular">({rows.length})</span> : null}
        <div className="flex-1" />
        <a className="text-xs text-brand-fg hover:underline" href={allHref}>全部</a>
        <Button variant="ghost" size="sm" iconOnly aria-label="收起提交记录" onClick={onClose}><X /></Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {error ? <p className="px-3 py-2 text-xs text-danger-fg">{error}</p> : null}
        {!error && rows && rows.length === 0 ? <p className="px-3 py-6 text-center text-xs text-fg-subtle">还没有提交</p> : null}
        {rows && rows.length > 0 ? (
          // ds-allow DS005: IDE 底部面板里的紧凑提交表，DataTable 的行高和手机卡片模式放不进这个面板
          <table className="w-full min-w-144 text-xs">
            <thead>
              <tr className="border-b border-line-subtle bg-surface-sunken text-fg-subtle">
                <th className="px-3 py-1.5 text-left font-medium">状态</th>
                <th className="px-3 py-1.5 text-left font-medium">语言</th>
                <th className="px-3 py-1.5 text-right font-medium">分数</th>
                <th className="px-3 py-1.5 text-right font-medium">时间</th>
                <th className="px-3 py-1.5 text-right font-medium">内存</th>
                <th className="px-3 py-1.5 text-left font-medium">提交时间</th>
                <th className="px-3 py-1.5 text-left font-medium" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const resolved = row.score !== null && !preScaled && paperScore !== null
                  ? resolveDisplayScore({ score: paperScore, rawMax }, row.score, row.judgeMaxScore)
                  : null;
                const scoreTitle = row.score !== null && !preScaled && resolved?.scaled && resolved.denom !== null
                  ? `评测原始分 ${row.score}/${resolved.denom}`
                  : row.score !== null && !preScaled && row.judgeMaxScore !== null && row.judgeMaxScore > 0
                    ? `评测原始分 ${row.score}/${row.judgeMaxScore}`
                    : undefined;
                const scoreCell = row.score === null
                  ? '—'
                  : paperScore !== null && preScaled
                    ? `${row.score} / ${paperScore}`
                    : resolved?.scaled && paperScore !== null
                      ? `${resolved.text} / ${paperScore}`
                      : row.score;
                return (
                <tr key={row.id} className="border-b border-line-subtle last:border-0 hover:bg-surface-hover">
                  <td className="whitespace-nowrap px-3 py-1.5">{row.status === null ? '—' : <Verdict status={row.status} compact />}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-fg">
                    {row.lang === '_' ? '文本比对' : row.lang ? getLangEntry(row.lang).label : '—'}
                  </td>
                  <td
                    className="px-3 py-1.5 text-right font-mono tabular"
                    title={scoreTitle}
                  >
                    {scoreCell}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular">{row.time === null ? '—' : `${Math.round(row.time)} ms`}</td>
                  <td className="px-3 py-1.5 text-right font-mono tabular">{formatMemory(row.memory)}</td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-fg-subtle">{formatMoment(row.at, Date.now())}</td>
                  <td className="px-3 py-1.5">
                    {linkDetails ? (
                      <a className="text-brand-fg hover:underline" href={fillToken(detailTemplate, '__RID__', row.id)}>详情</a>
                    ) : null}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </div>
    </div>
  );
}

const SubmissionHistory = memo(SubmissionHistoryImpl);

function fillToken(template: string, token: string, value: string): string {
  if (!template.includes(token)) throw new TypeError(`地址缺少 ${token}`);
  return template.replace(token, value);
}

function withPracticeQuery(template: string): string {
  const url = new URL(template, 'http://localhost');
  url.searchParams.set('practice', '1');
  return `${url.pathname}${url.search}${url.hash}`;
}

function withControlVersionQuery(template: string, expectedControlVersion?: number): string {
  const resolved = domainPath(template);
  if (expectedControlVersion === undefined) return resolved;
  const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  const url = new URL(resolved, origin);
  url.searchParams.set('expectedControlVersion', String(expectedControlVersion));
  return `${url.pathname}${url.search}${url.hash}`;
}

function locateItem(ws: SetWorkspace, pid: number): { group: WsGroup; index: number } {
  for (const group of ws.groups) {
    const index = group.items.findIndex((entry) => entry.pid === pid);
    if (index >= 0) return { group, index };
  }
  throw new TypeError(`题目 ${pid} 不在工作台题目列表里`);
}

function configuredLangs(config: Record<string, unknown>, preserveEmpty = false): string[] | null {
  if (!Array.isArray(config.langs)) return null;
  if (config.langs.length === 0) return preserveEmpty ? [] : null;
  const ids: string[] = [];
  for (const entry of config.langs) {
    if (typeof entry !== 'string' || !entry) return null;
    ids.push(entry);
  }
  return ids;
}

function languageOptions(
  config: Record<string, unknown>,
  langRange: Record<string, string>,
  preserveEmpty = false,
): LangOption[] {
  const ids = configuredLangs(config, preserveEmpty) ?? Object.keys(langRange);
  return ids.map((id) => ({ value: id, label: langRange[id] ?? id }));
}

function pickLang(draftKey: string, options: readonly LangOption[]): string {
  if (options.length === 0) return '';
  const saved = localStorage.getItem(`ws-lang:${draftKey}`);
  if (saved && options.some((option) => option.value === saved)) return saved;
  return options[0]!.value;
}

function defaultPracticeLang(options: readonly LangOption[]): string {
  if (options.length === 0) return '';
  return options.some((option) => option.value === 'cc') ? 'cc' : options[0]!.value;
}

function recoveryValue(source: string, language: string, textFill: boolean, ids: string[]): RecoveryValue {
  if (!textFill) return { kind: 'program', body: source, language };
  const body = parseStructuredRegionDraft(source, ids, true);
  if (!body) throw new Error('程序填空的作答区与试卷不一致。');
  return { kind: 'answer', body };
}

function structuredLanguage(kind: ProblemKind, config: Record<string, unknown>, options: readonly LangOption[]): string {
  if (kind === 'program_fill' && config.mode === 'text') return '_';
  const template = config.template;
  if (isRecord(template) && typeof template.lang === 'string' && template.lang) return template.lang;
  return options[0]?.value ?? '';
}

function isStructuredKind(kind: ProblemKind): boolean {
  return kind === 'program_fill' || kind === 'function';
}

function allowsPretest(config: Record<string, unknown>): boolean {
  const type = config.type;
  return type == null || type === 'default' || type === 'programming' || type === 'remote_judge'
    || type === 'function' || (type === 'program_fill' && config.mode !== 'text');
}

function problemSamples(face: ProblemFace | null): SampleCase[] {
  if (!face) return [];
  const fromStatement = structuredStatementSamples(face.statement);
  if (fromStatement.length > 0) return fromStatement;
  return extractSamples(face.content);
}

function verifySubmitUrl(ws: SetWorkspace): string | null {
  if (ws.mode !== 'preview') return null;
  const url = ws.urls.verifySubmit;
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function verifyObjectiveUrl(ws: SetWorkspace): string | null {
  if (ws.mode !== 'preview') return null;
  const url = ws.urls.verifyObjective;
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function textAnswerCode(ids: readonly string[], answers: Readonly<Record<string, string | string[]>> | null | undefined): string {
  return JSON.stringify(Object.fromEntries(ids.map((id) => [id, answers?.[id] ?? ''])));
}

function isTextProgramFill(kind: ProblemKind, config: Record<string, unknown>): boolean {
  return kind === 'program_fill' && config.mode === 'text';
}

interface RegionGrade {
  outcome: 'correct' | 'partial' | 'wrong';
  score: number;
}

function regionOutcomeBadge(outcome: RegionGrade['outcome']): ReactNode {
  if (outcome === 'correct') return <Badge tone="success" variant="soft" size="sm">正确</Badge>;
  if (outcome === 'wrong') return <Badge tone="danger" variant="soft" size="sm">错误</Badge>;
  return <Badge tone="info" variant="soft" size="sm">部分正确</Badge>;
}

function RegionGradeList({
  surface,
  grades,
}: {
  surface: ClientStructuredCodeSegment[];
  grades: Record<string, RegionGrade>;
}) {
  const rows = surface.flatMap((segment) => {
    if (segment.type !== 'region') return [];
    const grade = grades[segment.id];
    if (!grade) return [];
    return [{ id: segment.id, grade }];
  });
  if (rows.length === 0) return null;
  return (
    <div className="mt-3 flex flex-col gap-2">
      {rows.map((row) => (
        <div key={row.id} className="flex flex-wrap items-center gap-2">
          {regionOutcomeBadge(row.grade.outcome)}
          <Badge variant="outline" size="sm">
            <span className="tabular">{`得分 ${row.grade.score}`}</span>
          </Badge>
        </div>
      ))}
    </div>
  );
}

function isVerifyOutcome(value: unknown): value is RegionGrade['outcome'] {
  return value === 'correct' || value === 'partial' || value === 'wrong';
}

function parseRegionGrades(body: Record<string, unknown>): ReadonlyMap<string, RegionGrade> {
  if (!isRecord(body.results)) throw new TypeError(GRADE_SHAPE);
  if (!Array.isArray(body.skipped) || body.skipped.some((item) => typeof item !== 'string')) {
    throw new TypeError(GRADE_SHAPE);
  }
  const results = new Map<string, RegionGrade>();
  for (const [key, value] of Object.entries(body.results)) {
    if (!isRecord(value)) throw new TypeError(GRADE_SHAPE);
    const { outcome, score } = value;
    if (!isVerifyOutcome(outcome) || typeof score !== 'number' || !Number.isFinite(score)) {
      throw new TypeError(GRADE_SHAPE);
    }
    results.set(key, { outcome, score });
  }
  return results;
}

interface VerifyAttempt {
  rid: string;
  status: number;
  score: number | null;
  timedOut: boolean;
  stopped: boolean;
  error: string;
}

interface VerifyPollPatch {
  status: number;
  score: number | null;
  timedOut: boolean;
  stopped: boolean;
  error: string;
}

function VerifyAttemptPoll({
  rid,
  stopped,
  onResult,
}: {
  rid: string;
  stopped: boolean;
  onResult: (rid: string, patch: VerifyPollPatch) => void;
}) {
  useEffect(() => {
    if (stopped) return undefined;
    let cancelled = false;
    const pending: { timer: number | null } = { timer: null };
    const started = Date.now();
    const waitPoll = () => new Promise<void>((resolve) => {
      pending.timer = window.setTimeout(resolve, POLL_MS);
    });
    const run = async () => {
      while (!cancelled) {
        let parsed: JudgeResult;
        try {
          parsed = parseRecord(await getJson(`/record/${rid}`, RECORD_FAILURE));
        } catch (cause) {
          if (cancelled) return;
          console.error('Verify record poll failed', { rid, cause });
          onResult(rid, {
            status: 0,
            score: null,
            timedOut: false,
            stopped: true,
            error: failureText(cause, RECORD_FAILURE),
          });
          return;
        }
        if (cancelled) return;
        const finished = !isPendingJudgeStatus(parsed.status);
        const timedOut = !finished && Date.now() - started >= VERIFY_POLL_LIMIT_MS;
        onResult(rid, {
          status: parsed.status,
          score: parsed.score,
          timedOut,
          stopped: finished || timedOut,
          error: '',
        });
        if (finished || timedOut) return;
        await waitPoll();
      }
    };
    void run();
    return () => {
      cancelled = true;
      if (pending.timer !== null) window.clearTimeout(pending.timer);
    };
  }, [onResult, rid, stopped]);
  return null;
}

function VerifyAttemptList({ rows }: { rows: readonly VerifyAttempt[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="shrink-0 border-b border-line bg-surface">
      {rows.map((row) => (
        <div key={row.rid} className="flex min-w-0 items-center gap-2 border-b border-line-subtle px-3 py-1.5 text-xs last:border-0">
          <span className="shrink-0 font-medium text-fg">验题</span>
          <span className="shrink-0"><Verdict status={row.status} compact /></span>
          <span className="shrink-0 font-mono tabular text-fg">{row.score === null ? '—' : String(row.score)}</span>
          {row.timedOut ? <span className="min-w-0 text-fg-muted">{VERIFY_STILL_JUDGING}</span> : null}
          {row.error ? <span className="min-w-0 text-danger-fg">{row.error}</span> : null}
          <a className="ml-auto shrink-0 text-brand-fg hover:underline" href={domainPath(`/record/${row.rid}`)}>查看详情</a>
        </div>
      ))}
    </div>
  );
}

function contestRule(flavor: WsFlavor): string {
  if (flavor === 'acm') return 'ACM 赛制：通过才得分，每次错误提交罚时 20 分钟';
  if (flavor === 'ioi') return 'IOI 赛制：按测试点给分，取最高一次';
  if (flavor === 'oi') return 'OI 赛制：结束后公布成绩';
  throw new TypeError(`unknown contest flavor ${flavor}`);
}

function footerCopy(ws: SetWorkspace, group: WsGroup): { left: string; right: string } {
  if (ws.practice) return { left: '补题取本题最高分', right: '不计入正式成绩' };
  if (ws.codePolicy !== undefined) {
    const policies = {
      highest: '编程题取本轮最高分', last: '编程题取本轮最后一次提交',
      subtask_best: '编程题按子任务最高分计分', retry_decay: '编程题按重试衰减计分',
      acm: '按通过题数和罚时排名',
    };
    const answered = group.items.filter((entry) => entry.state !== 'empty').length;
    return { left: policies[ws.codePolicy], right: `已作答 ${answered} / ${group.items.length}` };
  }
  if (ws.kind === 'contest') {
    if (isAcmWorkspace(ws)) {
      const accepted = group.items.filter((entry) => entry.state === 'correct').length;
      return { left: contestRule(ws.flavor), right: `已通过 ${accepted} / ${group.items.length}` };
    }
    const score = ws.totals.score === null ? '—' : String(ws.totals.score);
    const max = ws.totals.maxScore === null ? '—' : String(ws.totals.maxScore);
    return { left: contestRule(ws.flavor), right: `当前 ${score} / ${max}` };
  }
  const answered = group.items.filter((entry) => entry.state !== 'empty').length;
  return {
    left: `${group.name}每题单独提交，提交后马上评测`,
    right: `已作答 ${answered} / ${group.items.length}`,
  };
}

function resultWord(state: CellState): string {
  if (state === 'empty') return '—';
  if (state === 'draft') return '未提交';
  if (state === 'submitted') return '已提交';
  if (state === 'correct') return '已通过';
  if (state === 'wrong') return '未通过';
  return '部分正确';
}

function showVerdict(ws: SetWorkspace, item: WsItem): boolean {
  if (ws.practice || isContestPostPractice(ws)) return true;
  if (item.feedback) return item.feedback.verdict;
  const kind = item.kind;
  if ((ws.kind === 'homework' || ws.kind === 'paper') && homeworkKindRevealsVerdict(kind)) return true;
  if (ws.kind === 'homework' && !ws.objectiveVerdictVisible) return false;
  if (ws.kind === 'homework' || isAcmWorkspace(ws) || ws.flavor === 'ioi') return true;
  return ws.verdictVisible;
}

function formatScoreNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/**
 * Resolve paper-scaled score for a code attempt.
 * - Returns `null` when the problem is excluded or has no positive paper maximum.
 * - Uses `judgeMaxScore` when valid (> 0), else `item.rawMax` when valid (> 0).
 * - Never invents `rawMax = 100` when both `item.rawMax` and `judgeMaxScore` are absent
 *   (legacy non-configured sets with pre-snapshot records) and never divides by `rawMax <= 0`.
 */
function resolveDisplayScore(
  item: Pick<WsItem, 'score' | 'rawMax' | 'excluded'>,
  recordScore: number,
  judgeMaxScore?: number | null,
): { text: string; scaled: boolean; denom: number | null } | null {
  if (item.excluded || !Number.isFinite(item.score) || item.score <= 0) return null;
  const validJudgeMax = typeof judgeMaxScore === 'number' && Number.isFinite(judgeMaxScore) && judgeMaxScore > 0
    ? judgeMaxScore
    : null;
  const validRawMax = typeof item.rawMax === 'number' && Number.isFinite(item.rawMax) && item.rawMax > 0
    ? item.rawMax
    : null;
  const denom = validJudgeMax ?? validRawMax;
  if (denom === null) {
    return { text: formatScoreNumber(recordScore), scaled: false, denom: null };
  }
  const value = paperAwardForAttempt({ points: item.score, rawMax: denom }, recordScore, validJudgeMax);
  if (!Number.isFinite(value)) throw new TypeError('得分无法换算');
  return { text: formatScoreNumber(value), scaled: true, denom };
}

function classifySubmit(body: Record<string, unknown>): { kind: 'rid'; rid: string } | { kind: 'deferred' } {
  if (typeof body.rid === 'string' && body.rid.trim()) return { kind: 'rid', rid: body.rid };
  if (typeof body.url === 'string' || typeof body.tid === 'string') return { kind: 'deferred' };
  throw new TypeError('提交响应缺少记录编号');
}

interface TextSave {
  operationId: string;
  roundId: string;
  kind: 'program_fill';
  items: Array<{ pid: number; body: Record<string, string>; baseVersion: number }>;
}

// Kept by the paper only while this round is open. Obscuring must unmount the editor.
export interface TextFillMemory {
  key: string;
  code: string | null;
  request: TextSave | null;
  saving?: Promise<boolean>;
  settled?: (code: string | null) => void;
}

interface ProgramProblemPageProps {
  preservedTextRef?: RefObject<TextFillMemory | null>;
  ws: SetWorkspace;
  clock?: ExamServerClock;
  item: WsItem;
  problems: Map<number, WorkspaceProblem>;
  langRange: Record<string, string>;
  drafts?: DraftMap;
  onDraftsChange?: (drafts: DraftMap) => void;
  registerObjectiveAnswers?: (actions: ObjectiveAnswerActions) => () => void;
  expectedControlVersion?: number;
  controlReadOnly?: boolean;
  onControlRejected?: () => void;
}

function ProgramProblemPageImpl({
  ws,
  clock,
  item: initialItem,
  preservedTextRef,
  problems,
  langRange,
  draftKey,
  drafts,
  onDraftsChange,
  registerObjectiveAnswers,
  expectedControlVersion,
  controlReadOnly = false,
  onControlRejected,
}: ProgramProblemPageProps & { draftKey: string }) {
  const bs = useBootstrap();
  const feedback = useProgramFeedback(ws, initialItem, clock);
  const { item } = feedback;
  const preferredMarkdown = bs.locale.startsWith('zh') ? 'zh' : 'en';
  const problem = problems.get(item.pid) ?? null;
  const face = useMemo(() => (problem ? faceFromProblem(problem) : null), [problem]);
  const config = face?.config ?? EMPTY_STRUCTURED_CONFIG;
  const options = useMemo(() => {
    const available = languageOptions(config, langRange, Boolean(ws.practice));
    if (!ws.practice) return available;
    const allowed = new Set(Object.keys(langRange));
    return available.filter(({ value }) => allowed.has(value));
  }, [config, langRange, ws.practice]);
  const langIds = useMemo(() => options.map((option) => option.value), [options]);
  const optionKey = useMemo(() => langIds.join('\0'), [langIds]);
  const located = locateItem(ws, item.pid);
  const structured = isStructuredKind(item.kind);
  const practiceKey = ws.practice && ws.urls.submit
    ? `set-practice:${JSON.stringify([bs.domain.id, bs.user.id, fillToken(ws.urls.submit, '__PID__', String(item.pid)), ws.practice.paperKey])}` : null;
  const surface = useMemo(() => (structured ? readSurface(config) : null), [structured, config]);
  const regionIds = useMemo(
    () => surface?.flatMap((segment) => (segment.type === 'region' ? [segment.id] : [])) ?? EMPTY_REGION_IDS,
    [surface],
  );
  function readCode() {
    if (practiceKey) return structured ? JSON.stringify(Object.fromEntries(regionIds.map((id) => [id, sessionStorage.getItem(`${practiceKey}/${id}`) ?? '']))) : '';
    return formalText ? textMemory.code ?? JSON.stringify(drafts?.get(item.pid)?.answers ?? {}) : memoryGrade ? '' : (localStorage.getItem(`ws-code:${draftKey}`) ?? '');
  }
  const contestPostPractice = isContestPostPractice(ws);
  const recordDetailTemplate = contestPostPractice ? withPracticeQuery(ws.urls.recordDetail) : ws.urls.recordDetail;
  const historyRecordsUrl = contestPostPractice ? withPracticeQuery(ws.urls.records) : ws.urls.records;
  const kindLocked = ws.paper?.lockedKinds.includes(item.kind) ?? false;
  const textFill = isTextProgramFill(item.kind, config);
  const memoryGrade = textFill && ws.mode === 'preview';
  const formalText = textFill && ws.officialRound !== undefined && ws.mode !== 'preview' && !contestPostPractice;
  const objectiveUrl = memoryGrade ? verifyObjectiveUrl(ws) : null;
  const verifyUrl = memoryGrade ? null : verifySubmitUrl(ws);
  const practiceLanguageAvailable = textFill || (structured
    ? options.some(({ value }) => value === structuredLanguage(item.kind, config, options))
    : options.length > 0);
  const supplementMode = isSupplementMode(ws);
  const lockedBySupplement = isPidLockedInSupplement(ws, item.pid);
  const isSupplementItem = supplementMode && !lockedBySupplement;
  const canEdit = !item.excluded && !lockedBySupplement && !controlReadOnly && (!ws.practice || (ws.practice.submitPids.includes(item.pid) && practiceLanguageAvailable)) &&
    (memoryGrade || verifyUrl !== null || (ws.action.canSubmit && ws.locked === null && !kindLocked && ws.mode !== 'preview'));
  const limits = useMemo(() => resolvedLimits(config, problem?.raw.programmingStatementView), [config, problem?.raw.programmingStatementView]);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const requestOrder = useRef(new Map<string, number>());
  const latestRequest = useRef(0);
  const settledRid = useRef<string | null>(null);
  const practiceOperation = useRef<{ payload: string; id: string } | null>(null);
  const textKey = JSON.stringify([draftKey, supplementMode, regionIds]);
  const textMemory = useMemo<TextFillMemory>(() => {
    if (formalText && preservedTextRef?.current?.key === textKey) return preservedTextRef.current;
    return { key: textKey, code: null, request: null };
  }, [formalText, preservedTextRef, textKey]);
  const ephemeralCode = formalText || memoryGrade || verifyUrl !== null;
  const [columnCollapsed, setColumnCollapsed] = useState(() => localStorage.getItem(columnStorageKey(ws.tid)) === COLUMN_COLLAPSED);
  const [code, setCode] = useState(readCode);
  const codeRef = useRef(code);
  codeRef.current = code;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const savedTextRef = useRef<WsDraft | null>(null);
  const [lang, setLang] = useState(() => (ws.practice ? defaultPracticeLang(options) : pickLang(draftKey, options)));
  const [seenSubmits, setSeenSubmits] = useState(item.submits);
  const [submittedRid, setRid] = useState<string | null>(null);
  const [recordsVisible, setRecordsVisible] = useState(true);
  const pretestApiRef = useRef<IdePretestHandle | null>(null);
  const [received, setResult] = useState<(WorkspaceJudgeResult & { rid: string }) | null>(null);
  const [deferred, setDeferred] = useState(false);
  const [error, setError] = useState('');
  const [cacheWarning, setCacheWarning] = useState('');
  const [submitting, setSubmitting] = useState(!!textMemory.saving);
  const reveal = showVerdict(ws, item);
  const hasHistory = (!textFill || !!ws.practice) && reveal && face !== null;
  const canRestore = !textFill && face !== null && (reveal || item.feedback?.score === true)
    && !ws.practice && !contestPostPractice && ws.mode !== 'preview'
    && ws.locked === null && ws.officialRound !== null;
  const submittedDone = received?.rid === submittedRid && !received.judging;
  const history = useSubmissionHistory({
    url: hasHistory || canRestore ? historyRecordsUrl : null,
    pid: item.pid,
    submittedRid,
    refreshKey: submittedRid ? `${seenSubmits}:${submittedDone}` : null,
    visibility: [reveal, item.feedback?.score, item.feedback?.details].join(':'),
    restore: canRestore ? ws : null,
    requestOrder,
  });
  const recordsCount = history.rows?.length ?? item.submits;
  const rid = deferred && !submittedRid ? null : history.rid;
  const result = received?.rid === rid ? received : null;
  const [verifyAttempts, setVerifyAttempts] = useState<VerifyAttempt[]>([]);
  const [regionGrades, setRegionGrades] = useState<Record<string, RegionGrade>>({});
  const regionStamp = useRef<Record<string, number>>({});
  const pidRef = useRef(item.pid);
  pidRef.current = item.pid;
  const mounted = useRef(true);
  const submittingRef = useRef(!!textMemory.saving);

  const showSubmission = useCallback((nextRid: string, immediate: JudgeResult | null, sequence: number) => {
    if (requestOrder.current.has(nextRid)) return;
    requestOrder.current.set(nextRid, sequence);
    // Every distinct receipt refreshes history. Only a newer request can change the
    // selection before the server's acceptance times have been compared.
    setSeenSubmits((count) => count + 1);
    if (sequence < latestRequest.current) return;
    latestRequest.current = sequence;
    setError('');
    settledRid.current = immediate ? nextRid : null;
    setRid(nextRid);
    setRecordsVisible(true);
    const hidden = !reveal && item.feedback?.score !== true;
    setDeferred(hidden);
    if (immediate && !hidden) setResult({ ...immediate, rid: nextRid, judging: false });
  }, [reveal, item.feedback?.score]);

  useEffect(() => {
    if (!ws.rules?.autoSaveBeforeEnd || !ws.officialRound || !canEdit || textFill || ws.practice || contestPostPractice) return;
    return onEndCodeSubmitted((scope, pid, nextRid, sequence) => {
      if (`${scope}:${pid}` !== draftKey) return;
      showSubmission(nextRid, null, sequence);
    });
  }, [ws.rules?.autoSaveBeforeEnd, ws.officialRound, canEdit, textFill, ws.practice, contestPostPractice, draftKey, showSubmission]);

  const regionValues = structured && regionIds.length > 0
    ? (parseStructuredRegionDraft(code, regionIds, item.kind === 'program_fill') ?? createEmptyStructuredRegionDraft(regionIds))
    : {};
  const answerCode = structured
    ? JSON.stringify(Object.fromEntries(regionIds.map((id) => [id, regionValues[id] || ''])))
    : code;
  const submitLang = structured ? structuredLanguage(item.kind, config, options) : lang;
  const recovery = useRecovery();
  const applyingCopy = useRef(false);
  const interaction = {
    canEdit,
    textFill,
    regionIds,
    formalText,
    contestPostPractice,
    practiceKey,
    ephemeralCode,
    ws,
    pid: item.pid,
    submitLang,
    options,
    answerCode,
    draftKey,
    owner: bs,
  };
  const interactionRef = useRef(interaction);
  interactionRef.current = interaction;

  useEffect(() => {
    if (practiceKey || item.kind !== 'programming' || !lang) return;
    try {
      if (localStorage.getItem('krypton:ide-lang') !== lang) localStorage.setItem('krypton:ide-lang', lang);
    } catch (cause) {
      console.error('Failed to store editor language', cause);
    }
  }, [practiceKey, item.kind, lang]);

  const localSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localSaveCooldownRef = useRef(false);
  const pendingLocalSaveRef = useRef<{ key: string; value: string; tid: string; pid: number } | null>(null);

  const writeLocalCodeDraft = useCallback((entry: { key: string; value: string; tid: string; pid: number }) => {
    try {
      localStorage.setItem(entry.key, entry.value);
    } catch (cause) {
      console.error('Failed to store code draft', { tid: entry.tid, pid: entry.pid, cause });
      if (mounted.current) setError('代码草稿无法保存在本机。');
    }
  }, []);

  const flushLocalCodeDraft = useCallback(() => {
    if (localSaveTimerRef.current !== null) {
      clearTimeout(localSaveTimerRef.current);
      localSaveTimerRef.current = null;
    }
    localSaveCooldownRef.current = false;
    const pending = pendingLocalSaveRef.current;
    if (!pending) return;
    pendingLocalSaveRef.current = null;
    writeLocalCodeDraft(pending);
  }, [writeLocalCodeDraft]);

  const scheduleLocalCodeDraft = useCallback((entry: { key: string; value: string; tid: string; pid: number }) => {
    const onTimer = () => {
      localSaveTimerRef.current = null;
      localSaveCooldownRef.current = false;
      const pending = pendingLocalSaveRef.current;
      if (!pending) return;
      pendingLocalSaveRef.current = null;
      writeLocalCodeDraft(pending);
    };
    if (!localSaveCooldownRef.current) {
      localSaveCooldownRef.current = true;
      writeLocalCodeDraft(entry);
      localSaveTimerRef.current = setTimeout(onTimer, LOCAL_CODE_SAVE_DEBOUNCE_MS);
      return;
    }
    pendingLocalSaveRef.current = entry;
    if (localSaveTimerRef.current !== null) clearTimeout(localSaveTimerRef.current);
    localSaveTimerRef.current = setTimeout(onTimer, LOCAL_CODE_SAVE_DEBOUNCE_MS);
  }, [writeLocalCodeDraft]);

  useLayoutEffect(() => {
    flushLocalCodeDraft();
    requestOrder.current.clear();
    latestRequest.current = 0;
    settledRid.current = null;
    savedTextRef.current = null;
    setLang(ws.practice ? defaultPracticeLang(optionsRef.current) : pickLang(draftKey, optionsRef.current));
    const nextCode = readCode();
    codeRef.current = nextCode;
    setCode(nextCode);
    setSeenSubmits(item.submits);
    setRecordsVisible(true);
    setRid(null);
    setResult(null);
    setDeferred(false);
    setError('');
    setCacheWarning('');
    setVerifyAttempts((current) => (current.length === 0 ? current : []));
    setRegionGrades((current) => (Object.keys(current).length === 0 ? current : {}));
    regionStamp.current = {};
  }, [draftKey, item.submits, optionKey, memoryGrade, practiceKey, textMemory, flushLocalCodeDraft]);

  useLayoutEffect(() => {
    mounted.current = true;
    const onUnload = () => {
      flushLocalCodeDraft();
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      mounted.current = false;
      flushLocalCodeDraft();
      const current = interactionRef.current;
      if (current.ws.officialRound) flushEndCodeDrafts(codeDraftScope(current.ws, current.owner));
    };
  }, [draftKey, flushLocalCodeDraft]);

  useEffect(() => {
    if (!controlReadOnly) return;
    flushLocalCodeDraft();
    const current = interactionRef.current;
    if (current.ws.officialRound) flushEndCodeDrafts(codeDraftScope(current.ws, current.owner));
  }, [controlReadOnly, flushLocalCodeDraft]);

  useEffect(() => {
    if (!rid || settledRid.current === rid || (!showVerdict(ws, item) && item.feedback?.score !== true)) return undefined;
    const recordUrl = fillToken(recordDetailTemplate, '__RID__', rid);
    const controller = new AbortController();
    const { signal } = controller;
    const started = Date.now();
    const run = async () => {
      while (!signal.aborted) {
        try {
          const parsed = parseWorkspaceRecord(await getJson(recordUrl, RECORD_FAILURE, { signal }), showVerdict(ws, item));
          if (signal.aborted) return;
          setDeferred(false);
          setResult({ ...parsed, rid });
          if (!parsed.judging) return;
        } catch (cause) {
          if (signal.aborted) return;
          console.error('Record poll failed', { tid: ws.tid, pid: item.pid, rid, cause });
          setError(failureText(cause, RECORD_FAILURE));
          return;
        }
        if (Date.now() - started >= POLL_LIMIT_MS) {
          if (!signal.aborted) setError('评测结果等待超时。');
          return;
        }
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, POLL_MS);
        });
      }
    };
    void run();
    return () => controller.abort();
  }, [rid, feedback.recordCheckAt, item.kind, item.pid, item.feedback?.verdict, item.feedback?.score, item.feedback?.details, ws.kind, ws.flavor, ws.phase, ws.urls.practice, ws.verdictVisible, ws.objectiveVerdictVisible, recordDetailTemplate, ws.tid]);

  const updateCode = useCallback((next: string) => {
    const current = interactionRef.current;
    if (!current.canEdit || (!current.formalText && submittingRef.current) || next === codeRef.current) return;
    codeRef.current = next;
    if (current.formalText) textMemory.code = next;
    setCode(next);
    if (!applyingCopy.current && !current.practiceKey && !current.contestPostPractice && (!current.ephemeralCode || current.formalText)) {
      edited(recovery, current.pid, recoveryValue(next, current.submitLang, current.textFill, current.regionIds));
    }
    if (current.practiceKey || current.ephemeralCode) return;
    scheduleLocalCodeDraft({ key: `ws-code:${current.draftKey}`, value: next, tid: current.ws.tid, pid: current.pid });
    if (!current.contestPostPractice) {
      const tid = current.ws.tid;
      const pid = current.pid;
      scheduleRememberEndCode(current.ws, current.owner, pid, next, current.submitLang, (cause) => {
        console.error('End save draft failed', { tid, pid, cause });
        if (mounted.current) setError('结束前代码草稿未保存到本机，请手动提交。');
      });
    }
  }, [scheduleLocalCodeDraft, recovery, textMemory]);

  function updateRegion(id: string, value: string) {
    if (!regionIds.includes(id)) throw new Error(`structured region ${id} is not part of the current problem`);
    const currentValues = parseStructuredRegionDraft(codeRef.current, regionIds, item.kind === 'program_fill') ?? createEmptyStructuredRegionDraft(regionIds);
    if ((currentValues[id] || '') === value) return;
    if (memoryGrade) {
      regionStamp.current[id] = (regionStamp.current[id] ?? 0) + 1;
      setRegionGrades((current) => {
        if (!Object.hasOwn(current, id)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
    const next = JSON.stringify(Object.fromEntries(regionIds.map((current) => [current, current === id ? value : currentValues[current] || ''])));
    updateCode(next);
    if (practiceKey && canEdit && !submittingRef.current) {
      try {
        sessionStorage.setItem(`${practiceKey}/${id}`, value);
      } catch (cause) {
        setError(`无法在当前标签页保留草稿：${failureText(cause, DRAFT_FAILURE)}`);
      }
    }
  }

  const chooseLang = useCallback((next: string) => {
    const current = interactionRef.current;
    if (!current.canEdit || submittingRef.current || !current.options.some((option) => option.value === next)) return;
    if (next !== current.submitLang && !applyingCopy.current && !current.practiceKey && !current.contestPostPractice && !current.ephemeralCode) {
      edited(recovery, current.pid, { kind: 'program', language: next, body: codeRef.current });
    }
    current.submitLang = next;
    setLang(next);
    try {
      localStorage.setItem(`ws-lang:${current.draftKey}`, next);
      if (!current.ephemeralCode && !current.contestPostPractice) rememberEndCode(current.ws, current.owner, current.pid, current.answerCode, next);
    } catch (cause) {
      console.error('Failed to store language', { tid: current.ws.tid, pid: current.pid, cause });
      setError('语言选择无法保存在本机。');
    }
  }, [recovery]);

  const toggleColumn = useCallback(() => {
    const key = columnStorageKey(interactionRef.current.ws.tid);
    const nextCollapsed = localStorage.getItem(key) !== COLUMN_COLLAPSED;
    writeStorage(key, nextCollapsed ? COLUMN_COLLAPSED : null);
    setColumnCollapsed(nextCollapsed);
  }, []);

  useEffect(() => {
    if (!recovery || verifyUrl || memoryGrade || practiceKey || contestPostPractice || lockedBySupplement || item.excluded) return undefined;
    return recovery.register(item.pid, {
      current: () => {
        const current = interactionRef.current;
        return recoveryValue(current.answerCode, current.submitLang, current.textFill, current.regionIds);
      },
      restore: (draft) => {
        const current = interactionRef.current;
        if (!current.canEdit || submittingRef.current || textMemory.request || current.pid !== item.pid
          || (draft.kind === 'answer') !== current.textFill) throw new Error('当前无法恢复作答。');
        const next = draft.kind === 'answer' ? JSON.stringify(draft.body) : draft.body;
        if (structured && (!parseStructuredRegionDraft(next, current.regionIds, item.kind === 'program_fill')
          || (draft.kind === 'program' && draft.language !== current.submitLang))) throw new Error('作答区或语言已经变化。');
        applyingCopy.current = true;
        try {
          if (!structured && draft.kind === 'program' && draft.language !== current.submitLang) {
            if (!current.options.some((option) => option.value === draft.language)) throw new Error('无法恢复该语言。');
            chooseLang(draft.language);
          }
          updateCode(next);
        } finally {
          applyingCopy.current = false;
        }
      },
    });
  }, [recovery, item.pid, item.kind, item.excluded, lockedBySupplement, verifyUrl, memoryGrade, practiceKey,
    contestPostPractice, structured, updateCode, chooseLang]);

  const acceptedText = savedTextRef.current ?? drafts?.get(item.pid);
  const savedTextCode = JSON.stringify(Object.fromEntries(regionIds.map((id) => [id, acceptedText?.answers?.[id] ?? ''])));
  const textUnsaved = formalText && (textMemory.request !== null || answerCode !== savedTextCode);
  const textUnsavedRef = useRef(textUnsaved);
  textUnsavedRef.current = textUnsaved;

  useLayoutEffect(() => {
    if (!formalText) return undefined;
    if (preservedTextRef) preservedTextRef.current = textMemory;
    textMemory.settled = (value) => {
      submittingRef.current = false;
      setSubmitting(false);
      if (value !== null) {
        codeRef.current = value;
        setCode(value);
      }
    };
    return () => { delete textMemory.settled; };
  }, [textMemory, formalText, preservedTextRef]);

  function saveTextAnswers(): Promise<boolean> {
    if (textMemory.saving) return textMemory.saving;
    textMemory.saving = commitTextAnswers().finally(() => {
      delete textMemory.saving;
      textMemory.settled?.(textMemory.code);
    });
    return textMemory.saving;
  }

  async function commitTextAnswers(): Promise<boolean> {
    if (!formalText || !canEdit || !ws.officialRound || !ws.urls.saveAnswers || !onDraftsChange) throw new Error('当前不能保存答案。');
    if (submittingRef.current) throw new Error('正在保存答案，请稍后再操作。');
    submittingRef.current = true;
    setSubmitting(true);
    setError('');
    try {
      if (!textMemory.request) {
        const current = parseStructuredRegionDraft(codeRef.current, regionIds, true) ?? createEmptyStructuredRegionDraft(regionIds);
        const body = Object.fromEntries(regionIds.map((id) => [id, current[id] || '']));
        const official = savedTextRef.current ?? draftsRef.current?.get(item.pid);
        if (JSON.stringify(body) === textAnswerCode(regionIds, official?.answers)) return true;
        validateSaveItems([{ body }]);
        textMemory.request = { operationId: createRequestId(), roundId: ws.officialRound.id, kind: 'program_fill', items: [{ pid: item.pid, body, baseVersion: official?.version ?? 0 }] };
      }
      const request = textMemory.request;
      const savePayload: Record<string, unknown> = expectedControlVersion === undefined
        ? { ...request }
        : { ...request, expectedControlVersion };
      const response = await postJson(ws.urls.saveAnswers, savePayload, '保存答案失败。');
      const rejected = saveRejection(response);
      if (rejected !== null) {
        if (saveRejectionControlCode(response) !== null) onControlRejected?.();
        textMemory.request = null;
        throw new Error(rejected);
      }
      if (!isRecord(response.versions)) throw new Error('保存响应缺少答案版本。');
      const version = response.versions[String(item.pid)];
      if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) throw new Error('保存响应的答案版本无效。');
      const saved = Object.hasOwn(response, 'drafts') ? parseDraftList(response).get(item.pid) : undefined;
      if (Object.hasOwn(response, 'drafts') && (!saved || saved.version !== version || !saved.answers)) throw new Error('保存响应缺少当前题目的正式答案。');
      const body = request.items[0]?.body;
      if (!body) throw new Error('保存请求缺少答案。');
      const official = saved ?? { answers: body, submittedAnswers: body, version };
      savedTextRef.current = official;
      recovery?.official(item.pid, { kind: 'answer', body }, `answer.${version}`);
      textMemory.request = null;
      const next = new Map(draftsRef.current);
      next.set(item.pid, official);
      draftsRef.current = next;
      onDraftsChange(next);
      const savedCode = textAnswerCode(regionIds, official.answers);
      const currentCode = textAnswerCode(regionIds, parseStructuredRegionDraft(textMemory.code ?? codeRef.current, regionIds, true));
      if (currentCode === JSON.stringify(body)) {
        textMemory.code = null;
        if (mounted.current) {
          codeRef.current = savedCode;
          setCode(savedCode);
        }
      }
      textUnsavedRef.current = textMemory.code !== null && currentCode !== savedCode;
      return !textUnsavedRef.current;
    } catch (cause) {
      onControlRejected?.();
      setError(failureText(cause, '保存答案失败。'));
      throw cause;
    }
  }

  const textActionsRef = useRef({
    hasUnsaved: () => submittingRef.current || textUnsavedRef.current,
    save: saveTextAnswers,
    discard: () => {
      if (submittingRef.current || textMemory.request) throw new Error('请先确认上次保存结果。');
      recovery?.discard([item.pid]);
      textUnsavedRef.current = false;
      textMemory.code = null;
      codeRef.current = savedTextCode;
      setCode(savedTextCode);
    },
  });
  textActionsRef.current = {
    hasUnsaved: () => submittingRef.current || textUnsavedRef.current,
    save: saveTextAnswers,
    discard: () => {
      if (submittingRef.current || textMemory.request) throw new Error('请先确认上次保存结果。');
      recovery?.discard([item.pid]);
      textUnsavedRef.current = false;
      textMemory.code = null;
      codeRef.current = savedTextCode;
      setCode(savedTextCode);
    },
  };

  useEffect(() => {
    if (!formalText || lockedBySupplement) return undefined;
    return registerObjectiveAnswers?.({
      hasUnsaved: () => textActionsRef.current.hasUnsaved(),
      save: () => textActionsRef.current.save(),
      discard: () => textActionsRef.current.discard(),
    });
  }, [formalText, lockedBySupplement, registerObjectiveAnswers]);

  async function handleSubmit(source = answerCode, nextLang = submitLang) {
    if (!canEdit || submittingRef.current) return;
    flushLocalCodeDraft();
    submittingRef.current = true;
    setSubmitting(true);
    setError('');
    setCacheWarning('');
    try {
      const filled = structured
        ? Object.values(regionValues).some((value) => value.trim().length > 0)
        : source.trim().length > 0;
      if (!filled) {
        setError('作答内容不能为空。');
        return;
      }
      if (memoryGrade) {
        if (!objectiveUrl) throw new TypeError('判分地址缺失。');
        const answers = Object.fromEntries(regionIds.map((id) => [id, regionValues[id] || '']));
        const stamps = { ...regionStamp.current };
        const requestPid = item.pid;
        const posted = await postForm(
          objectiveUrl,
          new URLSearchParams({ pid: String(item.pid), answers: JSON.stringify(answers) }),
          GRADE_FALLBACK,
        );
        if (!mounted.current || pidRef.current !== requestPid) return;
        const parsed = parseRegionGrades(posted);
        if (!mounted.current || pidRef.current !== requestPid) return;
        setRegionGrades((current) => {
          const next = { ...current };
          for (const id of regionIds) {
            if ((regionStamp.current[id] ?? 0) !== (stamps[id] ?? 0)) continue;
            const grade = parsed.get(id);
            if (grade) next[id] = grade;
            else delete next[id];
          }
          return next;
        });
        return;
      }
      if (verifyUrl) {
        const posted = await postForm(
          verifyUrl,
          new URLSearchParams({ pid: String(item.pid), lang: nextLang, code: source }),
          VERIFY_SUBMIT_FAILURE,
        );
        if (!mounted.current) return;
        const nextRid = posted.rid;
        if (typeof nextRid !== 'string' || nextRid.trim() === '') throw new TypeError('验题响应缺少记录编号');
        setVerifyAttempts((current) => [
          { rid: nextRid, status: 0, score: null, timedOut: false, stopped: false, error: '' },
          ...current.filter((row) => row.rid !== nextRid),
        ].slice(0, VERIFY_ROW_LIMIT));
        return;
      }
      let posted: Record<string, unknown>;
      const sequence = nextCodeSubmissionSequence();
      if (ws.practice) {
        if (!ws.urls.submit) throw new TypeError('补题提交地址缺失。');
        const payload = JSON.stringify([ws.practice.paperKey, item.pid, nextLang, source]);
        if (practiceOperation.current?.payload !== payload) practiceOperation.current = { payload, id: createRequestId() };
        posted = await postJson(fillToken(ws.urls.submit, '__PID__', String(item.pid)), {
          code: source, lang: nextLang, operationId: practiceOperation.current.id, paperKey: ws.practice.paperKey,
        }, SUBMIT_FAILURE);
        if (typeof posted.rid !== 'string' || !posted.rid) throw new TypeError('补题回执缺少记录编号。');
        practiceOperation.current = null;
      } else if (contestPostPractice) {
        posted = await submitProgram(source, nextLang);
      } else if (ws.officialRound !== undefined) {
        if (!ws.officialRound || !ws.urls.submitCode) throw new Error('当前没有可提交的作答轮次，请刷新页面。');
        const operationId = rememberCodeSubmission(ws, bs, item.pid, source, nextLang, (cause) => {
          console.error('Failed to cache code submission', { tid: ws.tid, pid: item.pid, cause });
          setCacheWarning('本机无法保存提交编号，如需重试请保持当前页面打开。');
        });
        posted = await postJson(fillToken(ws.urls.submitCode, '__PID__', String(item.pid)), {
          code: source,
          lang: nextLang,
          roundId: ws.officialRound.id,
          operationId,
          ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
        }, SUBMIT_FAILURE);
        if (typeof posted.rid !== 'string' || !posted.rid.trim()) throw new TypeError('提交响应缺少记录编号');
        acknowledgeCodeSubmission(ws, bs, item.pid, operationId, (cause) => {
          console.error('Failed to clear code submission cache', { tid: ws.tid, pid: item.pid, rid: posted.rid, cause });
          setCacheWarning('代码已提交，本机未能清除提交缓存。');
        });
      } else if (ws.kind === 'paper') {
        if (!ws.urls.draftUpsert || !ws.urls.submitCode) throw new TypeError('试卷提交地址缺失。');
        const draftBody = new URLSearchParams({ code: source, lang: nextLang });
        if (expectedControlVersion !== undefined) draftBody.set('expectedControlVersion', String(expectedControlVersion));
        await postForm(
          fillToken(ws.urls.draftUpsert, '__PID__', String(item.pid)),
          draftBody,
          DRAFT_FAILURE,
        );
        if (!mounted.current) return;
        const submitBody = new URLSearchParams();
        if (expectedControlVersion !== undefined) submitBody.set('expectedControlVersion', String(expectedControlVersion));
        posted = await postForm(
          fillToken(ws.urls.submitCode, '__PID__', String(item.pid)),
          submitBody,
          SUBMIT_FAILURE,
        );
      } else {
        posted = await submitProgram(source, nextLang);
      }
      const outcome = classifySubmit(posted);
      if (!ws.practice && !contestPostPractice && !verifyUrl && !memoryGrade) {
        const rev = ws.officialRound && outcome.kind === 'rid' ? `code.${outcome.rid}` : undefined;
        recovery?.official(item.pid, recoveryValue(source, nextLang, textFill, regionIds), rev);
      }
      if (!mounted.current) return;
      const immediateResult = ws.practice && isRecord(posted.result) && posted.result.done === true && typeof posted.result.status === 'number'
        ? parseRecord(posted.result)
        : null;
      if (outcome.kind === 'deferred') {
        setRid(null);
        setDeferred(true);
        return;
      }
      showSubmission(outcome.rid, immediateResult, sequence);
    } catch (cause) {
      onControlRejected?.();
      console.error('Program problem submit failed', { tid: ws.tid, pid: item.pid, cause });
      if (mounted.current) {
        const fallback = memoryGrade ? GRADE_FALLBACK : verifyUrl ? VERIFY_SUBMIT_FAILURE : SUBMIT_FAILURE;
        setError(failureText(cause, fallback));
      }
    } finally {
      submittingRef.current = false;
      if (mounted.current) setSubmitting(false);
    }
  }

  function submitProgram(source: string, nextLang: string): Promise<Record<string, unknown>> {
    if (!ws.urls.submit) throw new TypeError('提交地址缺失。');
    return postJson(
      fillToken(ws.urls.submit, '__PID__', String(item.pid)),
      {
        lang: nextLang,
        code: source,
        tid: ws.tid,
        examShell: ws.mode === 'client',
        ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
      },
      SUBMIT_FAILURE,
    );
  }

  const previous = located.index > 0 ? sectionHref(ws, 'problems', { q: located.group.items[located.index - 1]!.pid }) : null;
  const next = located.index < located.group.items.length - 1
    ? sectionHref(ws, 'problems', { q: located.group.items[located.index + 1]!.pid })
    : null;
  const footer = footerCopy(ws, located.group);
  const judging = result?.judging ?? false;
  const useFullIde = !structured;
  const samples = useMemo(() => problemSamples(face), [face]);
  const rawPretestUrl = ws.urls.pretest ? fillToken(ws.urls.pretest, '__PID__', String(item.pid)) : null;
  const pretestUrl = rawPretestUrl ? withControlVersionQuery(rawPretestUrl, expectedControlVersion) : null;
  const canPretest = canEdit && verifyUrl === null && pretestUrl !== null && allowsPretest(config);
  const showStructuredPretest = !lockedBySupplement && (canEdit || controlReadOnly) && verifyUrl === null && pretestUrl !== null && allowsPretest(config);
  const structuredPretest = useMemo(
    () => (showStructuredPretest && pretestUrl
      ? { url: pretestUrl, resolveRecordUrl: (recordId: string) => fillToken(recordDetailTemplate, '__RID__', recordId), samples }
      : undefined),
    [showStructuredPretest, pretestUrl, recordDetailTemplate, samples],
  );
  const acm = !ws.practice && isAcmWorkspace(ws);
  const resolvedResultScore = result && !deferred && !judging && result.score !== null && (!acm || !reveal) && (ws.practice || contestPostPractice || (item.feedback ? item.feedback.score : reveal))
    ? resolveDisplayScore(item, result.score, result.judgeMaxScore)
    : null;
  const scoreText = resolvedResultScore
    ? `${ws.practice || contestPostPractice ? '补题得分' : '得分'} ${resolvedResultScore.text}${resolvedResultScore.scaled ? ` / ${item.score}` : ''}`
    : null;
  const passed = result?.status === 1;
  const attemptText = result && !deferred && !judging && reveal && result.status !== null && acm && seenSubmits > 0
    ? (passed ? `第 ${seenSubmits} 次通过` : `错误 ${seenSubmits} 次`)
    : null;
  const timeText = result && !deferred && !judging && result.time !== null && item.feedback?.details !== false
    ? `${Math.round(result.time)}ms`
    : null;
  const practice = contestPostPractice ? PRACTICE_NOTE : null;
  const practiceHref = !canEdit && !item.excluded ? postDeadlinePracticeHref(ws, item.pid) : null;
  const paperHint = ws.kind === 'paper' && !reveal && !item.feedback?.score ? PAPER_NOTE : null;
  const applyVerifyResult = useCallback((target: string, patch: VerifyPollPatch) => {
    if (!mounted.current) return;
    setVerifyAttempts((current) => current.map((row) => (row.rid === target ? { ...row, ...patch } : row)));
  }, []);
  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;
  const handleIdeSubmit = useCallback(
    (nextLang: string, source: string) => handleSubmitRef.current(source, nextLang),
    [],
  );
  const handleToggleRecords = useCallback(() => setRecordsVisible((visible) => !visible), []);
  const handleCloseRecords = useCallback(() => setRecordsVisible(false), []);
  const handleOpenSample = useMemo(
    () => (canPretest
      ? (sampleId: number) => {
          if (!pretestApiRef.current) throw new Error('自测面板尚未就绪');
          pretestApiRef.current.openSampleTab(sampleId);
        }
      : undefined),
    [canPretest],
  );
  const historyPaperScore = !acm && !item.excluded && Number.isFinite(item.score) && item.score > 0 ? item.score : null;
  const historyPanel = hasHistory && recordsVisible ? (
    <SubmissionHistory
      rows={history.rows}
      error={history.error}
      detailTemplate={recordDetailTemplate}
      linkDetails
      allHref={sectionHref(ws, 'records')}
      onClose={handleCloseRecords}
      paperScore={historyPaperScore}
      rawMax={item.rawMax}
      preScaled={Boolean(ws.practice)}
    />
  ) : null;
  const statusSummary = <>
    {feedback.refresh ? <Button variant="ghost" size="sm" loading={feedback.checking} onClick={feedback.refresh}>刷新反馈</Button> : null}
    {formalText ? <span>{textUnsaved ? '还有 1 道题的修改未保存' : '本题答案已保存'}</span> : null}
    {deferred ? <span>{DEFERRED_RESULT}</span> : null}
    {!reveal && !deferred && !scoreText && item.state !== 'empty' ? <span>待评测</span> : null}
    {scoreText ? <span className="tabular">{scoreText}</span> : null}
    {attemptText ? <span>{attemptText}</span> : null}
    {timeText ? <span className="font-mono tabular">{timeText}</span> : null}
    {!formalText && !rid && !deferred && item.state === 'empty' ? <span>还没提交</span> : null}
    <span className="tabular">{footer.right}</span>
  </>;
  const primaryAction = formalText ? (
    <Button
      variant="primary"
      size="sm"
      disabled={!canEdit || !textUnsaved || submitting}
      loading={submitting}
      onClick={() => { void saveTextAnswers().catch((cause: unknown) => console.error('Program fill answer save failed', { tid: ws.tid, pid: item.pid, cause })); }}
    >
      保存本题型答案
    </Button>
  ) : canEdit ? (
    <Button variant="primary" size="sm" onClick={() => { void handleSubmit(); }} disabled={submitting} loading={submitting}>
      <Send />{memoryGrade ? '判分' : verifyUrl ? '提交验题' : ws.practice ? '提交补题' : '提交'}<Kbd>F10</Kbd>
    </Button>
  ) : <span className="text-xs text-fg-subtle">只读</span>;

  return (
    <>
      {verifyAttempts.map((row) => (
        <VerifyAttemptPoll key={row.rid} rid={row.rid} stopped={row.stopped} onResult={applyVerifyResult} />
      ))}
      <WorkspaceProblemLayout
        label={item.label}
        title={item.title}
        previous={previous}
        next={next}
        columnCollapsed={columnCollapsed}
        toggleColumn={toggleColumn}
        meta={(
          <>
            {lockedBySupplement ? <Badge variant="soft" tone="neutral" size="sm">原题已锁定</Badge> : null}
            {isSupplementItem ? <Badge variant="soft" tone="info" size="sm">新增补答题</Badge> : null}
            {ws.rules?.showDifficulty && typeof problem?.raw.difficulty === 'number' ? <Difficulty level={problem.raw.difficulty} /> : null}
            {acm ? (
              <span className="text-sm text-fg-muted">我的结果 {resultWord(item.state)}</span>
            ) : (
              <Badge variant="outline" size="sm">{item.excluded ? '已剔除' : `分数 ${item.score}`}</Badge>
            )}
            {limits.time ? <Badge variant="outline" size="sm">{limits.time}</Badge> : null}
            {limits.memory ? <Badge variant="outline" size="sm">{limits.memory}</Badge> : null}
          </>
        )}
        statement={(
          <StatementHistorySplit
            statement={(
              <div className="h-full min-h-0 overflow-y-auto p-4">
                {problem ? null : <Alert tone="danger">{LOAD_FAILURE}</Alert>}
                {ws.practice?.submitPids.includes(item.pid) && !practiceLanguageAvailable ? <Alert tone="danger">本题没有可用的评测语言。</Alert> : null}
                {face ? <WorkspaceStatement
                  content={face.content}
                  statement={face.statement}
                  preferred={preferredMarkdown}
                  limits={limits}
                  onOpenSample={handleOpenSample} /> : null}
                <WorkspaceAttachments files={problem?.attachments} />
              </div>
            )}
            history={verifyAttempts.length > 0 ? (
              <div className="flex h-full min-h-0 flex-col">
                <VerifyAttemptList rows={verifyAttempts} />
                {historyPanel ? <div className="min-h-0 flex-1">{historyPanel}</div> : null}
              </div>
            ) : historyPanel}
          />
        )}
        editor={(
          <section className="flex h-full min-h-0 min-w-0 flex-col bg-surface">
            {lockedBySupplement ? (
              <div
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-sunken px-3 py-2 text-xs text-fg-muted"
              >
                <span className="min-w-0">原题已锁定：本场补答期间不能修改、自测或重新提交原题代码。</span>
              </div>
            ) : null}
            {practiceHref ? (
              <div
                role="status"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-info-line bg-info-soft px-3 py-2 text-xs text-fg"
              >
                <span className="min-w-0">{READONLY_PRACTICE_NOTE}</span>
                <Button variant="primary" size="sm" asChild className="shrink-0">
                  <a href={practiceHref}>去补题</a>
                </Button>
              </div>
            ) : null}
            {structured && surface ? (
              <WorkspaceStructuredBench
                key={`${ws.tid}:${item.pid}`}
                surface={surface}
                prohibitExternalCodeInjection={!ws.practice && !contestPostPractice && ws.rules?.prohibitCodePaste === true}
                values={regionValues}
                onChange={updateRegion}
                kind={item.kind === 'program_fill' ? 'program_fill' : 'function'}
                lang={submitLang}
                readOnly={!canEdit || (!formalText && submitting)}
                primaryAction={primaryAction}
                onSubmit={formalText ? undefined : () => { void handleSubmit(); }}
                statusExtra={statusSummary}
                result={result?.status != null && !deferred && reveal ? { status: result.status } : undefined}
                recordsVisible={recordsVisible}
                recordsCount={recordsCount}
                onToggleRecords={hasHistory ? handleToggleRecords : undefined}
                pretest={structuredPretest}
                pretestApiRef={pretestApiRef}
              />
            ) : null}
            {structured && face && !surface ? <div className="p-4"><Alert tone="danger">这道题没有作答区。</Alert></div> : null}
            {useFullIde ? (
              <KryptonIDE
                key={item.pid}
                prohibitExternalCodeInjection={!ws.practice && !contestPostPractice && ws.rules?.prohibitCodePaste === true}
                mode={canEdit ? 'full' : 'readonly'}
                className="h-full min-h-0 flex-1 rounded-none border-x-0 border-t-0"
                langs={langIds}
                lang={practiceKey ? undefined : lang}
                defaultLang={practiceKey ? defaultPracticeLang(options) : lang}
                value={practiceKey ? undefined : code}
                cacheKey={practiceKey ?? undefined}
                draftStorage={practiceKey ? sessionStorage : undefined}
                isolateDraftByLanguage={!!practiceKey}
                onValueChange={canEdit && !practiceKey ? updateCode : undefined}
                onLanguageChange={canEdit && !practiceKey ? chooseLang : undefined}
                samples={samples}
                canPretest={canPretest}
                pretestUrl={pretestUrl ?? undefined}
                pretestRecordUrlTemplate={recordDetailTemplate}
                pretestApiRef={pretestApiRef}
                onSubmit={canEdit ? handleIdeSubmit : undefined}
                submitLabel={verifyUrl ? '提交验题' : (ws.practice || contestPostPractice) ? '提交补题' : '提交'}
                showRecordsButton={hasHistory}
                recordsVisible={recordsVisible}
                recordsCount={recordsCount}
                onToggleRecords={handleToggleRecords}
                statusExtra={<>{result?.status != null && !deferred && reveal ? <Verdict status={result.status} /> : null}{statusSummary}</>}
                minHeight={0}
              />
            ) : null}
            {memoryGrade && surface ? <div className="max-h-40 shrink-0 overflow-auto"><RegionGradeList surface={surface} grades={regionGrades} /></div> : null}
            {reveal && !deferred && !judging && item.feedback?.details !== false && !verifyUrl && !textFill && !ws.practice && !contestPostPractice
              ? <TestPointHints hints={result?.testHints} />
              : null}
            {ws.practice && textFill && result && !deferred && !judging && result.cases.length > 0 ? (
              <div className="max-h-40 shrink-0 overflow-auto border-t border-line px-3 py-2 text-xs text-fg-muted">
                <div className="mb-1.5 font-medium text-fg">逐空对错</div>
                <div className="flex flex-wrap gap-2">
                  {result.cases.map((entry, index) => (
                    <div
                      key={`${entry.subtaskId ?? index}-${entry.id ?? index}`}
                      className="flex items-center gap-1.5 rounded-md border border-line bg-surface-sunken px-2 py-1"
                    >
                      <span className="text-fg">{`第 ${entry.subtaskId ?? index + 1} 空`}</span>
                      <Verdict status={entry.status} compact />
                      {entry.score != null ? <span className="font-mono tabular text-fg-subtle">{entry.score} 分</span> : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            {ws.practice && !textFill && result && !deferred && !judging && result.cases.length > 0 ? (
              <details className="max-h-40 shrink-0 overflow-auto border-t border-line px-3 py-2 text-xs text-fg-muted">
                <summary className="cursor-pointer font-medium text-fg">评测明细（{result.cases.length}）</summary>
                <ul className="mt-2 divide-y divide-line-subtle">
                  {result.cases.map((entry, index) => (
                    <li key={`${entry.subtaskId ?? index}-${entry.id ?? index}`} className="flex items-center gap-3 py-1.5">
                      <span>{`测试点 ${entry.subtaskId == null ? '' : `${entry.subtaskId}.`}${entry.id ?? index + 1}`}</span>
                      <Verdict status={entry.status} compact />
                      {entry.score != null ? <span className="ml-auto tabular">{entry.score} 分</span> : null}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {formalText && !textUnsaved && (acceptedText?.score != null || Object.keys(acceptedText?.judgeResult ?? {}).length > 0) ? (
              <div className="flex shrink-0 flex-wrap gap-2 border-t border-line px-3 py-1.5">
                {Object.entries(acceptedText?.judgeResult ?? {}).map(([id, outcome]) => <span key={id} className="flex items-center gap-1 text-sm">作答区{regionOutcomeBadge(outcome)}</span>)}
                {acceptedText?.score != null ? <Badge variant="outline">得分 {acceptedText.score}</Badge> : null}
              </div>
            ) : null}
            {cacheWarning ? <div className="shrink-0 px-3 py-2"><Alert tone="warning">{cacheWarning}</Alert></div> : null}
            {feedback.error ? <div className="shrink-0 px-3 py-2"><Alert tone="danger">{feedback.error}</Alert></div> : null}
            {canRestore && !hasHistory && history.error ? <div className="shrink-0 px-3 py-2"><Alert tone="danger">{history.error}</Alert></div> : null}
            {error ? <div className="shrink-0 px-3 py-2"><Alert tone="danger">{error}</Alert></div> : null}
            {practice ? <p className="shrink-0 px-3 py-2 text-sm text-fg-muted">{practice}</p> : null}
            {paperHint ? <p className="shrink-0 px-3 py-2 text-sm text-fg-muted">{paperHint}</p> : null}
          </section>
        )}
      />
    </>
  );
}

const ProgramProblemPageMemo = memo(ProgramProblemPageImpl);

export function ProgramProblemPage(props: ProgramProblemPageProps): ReactNode {
  const bs = useBootstrap();
  const draftKey = `${codeDraftScope(props.ws, bs)}:${props.item.pid}`;
  return <ProgramProblemPageMemo key={draftKey} draftKey={draftKey} {...props} />;
}
