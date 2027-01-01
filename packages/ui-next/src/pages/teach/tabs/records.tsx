import type { TeachTab } from '@hydrooj/common';
import { RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DataTable, type Column } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, SearchInput } from '@/components/ui/input';
import { FormField } from '@/components/ui/form';
import { Toolbar } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect, type SimpleSelectOption } from '@/components/ui/select';
import { STATUS_DISPLAY, Verdict } from '@/components/ui/verdict';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { scheduleClockTarget, useClockDayNow, useExamClock, type ExamServerClock } from '@/lib/exam-server-clock';
import { getJson, teachApi } from '../api';
import { effectiveTeachCapabilities, parseTeachParticipants } from '../model';
import type { TeachParticipant, TeachWorkbenchPayload } from '../model';
import { paperFromPayload, paperNumbering, type PaperState } from '../paper';

const RECORD_LOAD_FAILED = '读取提交记录失败';
const PARTICIPANT_LOAD_FAILED = '读取学生名单失败';
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const SHANGHAI_TZ_OFFSET_MINUTES = -480;

/** Chinese names for the common Hydro statuses. Codes stay the STATUS_DISPLAY keys. */
const RESULT_FILTERS = [
  { status: 1, label: '通过' },
  { status: 2, label: '答案错误' },
  { status: 3, label: '时间超限' },
  { status: 4, label: '内存超限' },
  { status: 6, label: '运行时错误' },
  { status: 7, label: '编译错误' },
  { status: 20, label: '评测中' },
] as const;

interface Submission {
  id: string;
  at: number;
  uid: number;
  pid: number;
  /** Null when contest projection removed the field. Not the same as status 0. */
  status: number | null;
  score: number | null;
  judgeMaxScore: number | null;
  language: string;
  time: number | null;
  uname: string;
  problemPid: string;
  problemTitle: string;
}

type RecordState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; raw: unknown };

type ParticipantsState =
  | { status: 'loading' }
  | { status: 'ready'; participants: TeachParticipant[] }
  | { status: 'error'; message: string };

function invalid(path: string): never {
  throw new TypeError(`record_list_invalid:${path}`);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(path);
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key];
  if (typeof value !== 'string') invalid(`${path}.${key}`);
  return value;
}

function readInteger(record: Record<string, unknown>, key: string, path: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${path}.${key}`);
  return value;
}

function readFinite(record: Record<string, unknown>, key: string, path: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${path}.${key}`);
  return value;
}

/** Absent, null, or undefined is projection hiding the field. Any other shape still throws. */
function readOptionalInteger(record: Record<string, unknown>, key: string, path: string): number | null {
  if (!Object.hasOwn(record, key)) return null;
  const value = record[key];
  if (value === undefined || value === null) return null;
  return readInteger(record, key, path);
}

function readOptionalFinite(record: Record<string, unknown>, key: string, path: string): number | null {
  if (!Object.hasOwn(record, key)) return null;
  const value = record[key];
  if (value === undefined || value === null) return null;
  return readFinite(record, key, path);
}

function readRecordId(value: unknown, path: string): string {
  if (typeof value === 'string' && OBJECT_ID.test(value)) return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = asRecord(value, path);
    const oid = record.$oid;
    if (Object.keys(record).length === 1 && typeof oid === 'string' && OBJECT_ID.test(oid)) return oid;
  }
  invalid(path);
}

function objectIdTime(id: string): number {
  return Number.parseInt(id.slice(0, 8), 16) * 1000;
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

function readLangTable(body: Record<string, unknown>): Record<string, unknown> | null {
  if (!Object.hasOwn(body, 'langs')) return null;
  const value = body.langs;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid('record.langs');
  return value as Record<string, unknown>;
}

function textField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== 'string' || value === '') return null;
  return value;
}

/** Missing `langs` keeps the raw code. `_` with no entry is the subjective placeholder. */
function languageLabel(langs: Record<string, unknown> | null, lang: string): string {
  if (langs === null || !Object.hasOwn(langs, lang)) return lang === '_' && langs !== null ? '—' : lang;
  const entry = langs[lang];
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return lang;
  const record = asRecord(entry, `record.langs.${lang}`);
  return textField(record, 'display') ?? textField(record, 'name') ?? lang;
}

/** Parse the record list in render so a bad payload cannot paint a partial row. */
function parseRecordList(raw: unknown): Submission[] {
  const body = asRecord(raw, 'record');
  const langs = readLangTable(body);
  if (!Array.isArray(body.rdocs)) invalid('record.rdocs');
  const udict = asRecord(body.udict, 'record.udict');
  const pdict = asRecord(body.pdict, 'record.pdict');
  return body.rdocs.map((item, index) => {
    const path = `record.rdocs[${index}]`;
    const record = asRecord(item, path);
    const id = readRecordId(record._id, `${path}._id`);
    const uid = readInteger(record, 'uid', path);
    const pid = readInteger(record, 'pid', path);
    const user = asRecord(udict[String(uid)], `${path}.user`);
    const problem = asRecord(pdict[String(pid)], `${path}.problem`);
    return {
      id,
      at: objectIdTime(id),
      uid,
      pid,
      status: readOptionalInteger(record, 'status', path),
      score: readOptionalFinite(record, 'score', path),
      judgeMaxScore: readOptionalFinite(record, 'judgeMaxScore', path),
      language: languageLabel(langs, readString(record, 'lang', path)),
      time: readOptionalFinite(record, 'time', path),
      uname: readString(user, 'uname', `${path}.user`),
      // Public problem IDs are optional; record.pid is the canonical document ID.
      problemPid: Object.hasOwn(problem, 'pid') ? readString(problem, 'pid', `${path}.problem`) : String(pid),
      problemTitle: readString(problem, 'title', `${path}.problem`),
    };
  });
}

function recordListPath(id: string, page: number, problemId: string, status: string, uidOrName: string, lang: string, from: string, to: string): string {
  const params = new URLSearchParams();
  params.set('tid', id);
  params.set('page', String(page));
  if (problemId !== '') params.set('pid', problemId);
  if (status !== '') params.set('status', status);
  if (uidOrName !== '') params.set('uidOrName', uidOrName);
  if (lang) params.set('lang', lang);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  return domainPath(`/record?${params.toString()}`);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function sameLocalDay(left: number, right: number): boolean {
  const a = new Date(left);
  const b = new Date(right);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** `now` is the exam server clock. The digits themselves use the teacher's local calendar. */
function formatSubmissionTime(at: number, now: number): string {
  const date = new Date(at);
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  if (sameLocalDay(at, now)) return `${hours}:${minutes}:${pad2(date.getSeconds())}`;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hours}:${minutes}`;
}

function resultOptions(): SimpleSelectOption[] {
  return [
    { value: '', label: '全部结果' },
    ...RESULT_FILTERS.map((filter) => {
      if (!Object.hasOwn(STATUS_DISPLAY, filter.status)) throw new TypeError(`record_status_unknown:${filter.status}`);
      return { value: String(filter.status), label: filter.label };
    }),
  ];
}

function isResultStatus(value: string): boolean {
  return RESULT_FILTERS.some((filter) => String(filter.status) === value);
}

function localDayStart(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function nextLocalMidnight(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

/**
 * Tracks the start of the teacher's local calendar day on the exam server clock.
 * Delegates to `useClockDayNow` (aligned to Asia/Shanghai midnight) and only arms
 * a local-midnight fallback when the browser timezone differs from UTC+8.
 */
function useLocalDayAnchor(clock: ExamServerClock): number {
  const shanghaiNow = useClockDayNow(clock);
  const [localRoll, setLocalRoll] = useState<{ clock: ExamServerClock; now: number }>(() => ({
    clock,
    now: shanghaiNow,
  }));
  const effectiveNow = localRoll.clock === clock ? Math.max(shanghaiNow, localRoll.now) : shanghaiNow;
  const dayStart = localDayStart(effectiveNow);
  const needsLocalBoundary = new Date(effectiveNow).getTimezoneOffset() !== SHANGHAI_TZ_OFFSET_MINUTES;

  useEffect(() => {
    if (!needsLocalBoundary) return undefined;
    return scheduleClockTarget(clock, nextLocalMidnight(dayStart), () => {
      setLocalRoll({ clock, now: clock.now() });
    });
  }, [clock, dayStart, needsLocalBoundary]);

  return dayStart;
}

function paperProblemLabels(paper: PaperState): Map<number, string> {
  const numbers = paperNumbering(paper);
  const labels = new Map<number, string>();
  for (const item of paper.items) {
    const number = numbers.get(item.docId);
    if (number === undefined) throw new TypeError(`record_problem_number_missing:${item.docId}`);
    labels.set(item.docId, `${number} ${item.title}`);
  }
  return labels;
}

function problemOptions(paper: PaperState, labels: Map<number, string>): SimpleSelectOption[] {
  return [
    { value: '', label: '全部题目' },
    ...paper.items.map((item) => {
      const label = labels.get(item.docId);
      if (label === undefined) throw new TypeError(`record_problem_number_missing:${item.docId}`);
      return { value: String(item.docId), label };
    }),
  ];
}

function submissionRowKey(row: Submission): string {
  return row.id;
}

function submissionRowHref(row: Submission): string {
  return domainPath(`/record/${row.id}`);
}

function submissionProblemLabel(row: Submission, labels: Map<number, string>): string {
  return labels.get(row.pid) ?? `${row.problemPid} ${row.problemTitle}`;
}

function participantIndex(state: ParticipantsState): Map<number, TeachParticipant> | null {
  if (state.status !== 'ready') return null;
  const index = new Map<number, TeachParticipant>();
  for (const person of state.participants) index.set(person.uid, person);
  return index;
}

function StudentName({ person, uname }: { person: TeachParticipant | null; uname: string }) {
  if (person === null || (person.studentId.trim() === '' && person.realName.trim() === '')) return uname;
  return (
    <span className="inline-flex max-w-full min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 font-mono text-xs text-fg-subtle">{person.studentId}</span>
      <span className="min-w-0 truncate">{person.realName}</span>
    </span>
  );
}

function columnsFor(labels: Map<number, string>, identities: Map<number, TeachParticipant> | null, now: number): Column<Submission>[] {
  return [
    {
      key: 'time',
      header: '时间',
      cell: (row) => <span className="tabular text-fg-muted">{formatSubmissionTime(row.at, now)}</span>,
    },
    {
      key: 'student',
      header: '学生',
      cell: (row) => <StudentName person={identities?.get(row.uid) ?? null} uname={row.uname} />,
    },
    {
      key: 'problem',
      header: '题目',
      cell: (row) => <span className="block min-w-0 truncate">{submissionProblemLabel(row, labels)}</span>,
    },
    {
      key: 'verdict',
      header: '结果',
      cell: (row) => (row.status === null ? <span className="text-fg-subtle">{'\u2014'}</span> : <Verdict status={row.status} compact />),
    },
    {
      key: 'score',
      header: '分数',
      align: 'right',
      cell: (row) => {
        if (row.score === null) return <span className="tabular">{'\u2014'}</span>;
        if (row.judgeMaxScore !== null && row.judgeMaxScore > 0) {
          return (
            <span className="tabular" title={`评测原始分 ${row.score}/${row.judgeMaxScore}`}>
              <span>{row.score}</span>
              <span className="text-xs text-fg-subtle">{`/${row.judgeMaxScore}`}</span>
            </span>
          );
        }
        return <span className="tabular">{row.score}</span>;
      },
    },
    {
      key: 'lang',
      header: '语言',
      cell: (row) => row.language,
    },
    {
      key: 'elapsed',
      header: '用时',
      align: 'right',
      cell: (row) => <span className="tabular text-fg-muted">{row.time === null ? '\u2014' : `${row.time} ms`}</span>,
    },
  ];
}

export function RecordsTab(props: {
  payload: TeachWorkbenchPayload;
  onNavigateTab: (tab: TeachTab) => void;
}) {
  const { payload } = props;
  const containerId = payload.container.id;
  const containerType = payload.container.type;
  const clock = useExamClock(useBootstrap().generatedAt);
  const dayNow = useLocalDayAnchor(clock);
  const paper = useMemo(
    () => paperFromPayload(payload.paper, payload.container),
    [payload.paper, payload.container],
  );
  const labels = useMemo(() => paperProblemLabels(paper), [paper]);
  const problemSelectOptions = useMemo(() => problemOptions(paper, labels), [paper, labels]);
  const resultSelectOptions = useMemo(() => resultOptions(), []);
  const initial = useRef(new URLSearchParams(window.location.search)).current;
  const [page, setPage] = useState(() => Math.max(1, Number(initial.get('page')) || 1));
  const [problemId, setProblemId] = useState(initial.get('pid') || '');
  const [status, setStatus] = useState(initial.get('status') || '');
  const [uidDraft, setUidDraft] = useState(initial.get('uidOrName') || '');
  const [uidApplied, setUidApplied] = useState(initial.get('uidOrName') || '');
  const [lang, setLang] = useState(initial.get('lang') || '');
  const [from, setFrom] = useState(initial.get('from') || '');
  const [to, setTo] = useState(initial.get('to') || '');
  const uidInput = useRef<HTMLInputElement>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [recordState, setRecordState] = useState<RecordState>({ phase: 'loading' });
  const [participantsState, setParticipantsState] = useState<ParticipantsState>({ status: 'loading' });
  const [languageOptions, setLanguageOptions] = useState<SimpleSelectOption[]>([]);
  const languageSelectOptions = useMemo<SimpleSelectOption[]>(
    () => [{ value: '', label: '全部语言' }, ...languageOptions],
    [languageOptions],
  );

  useEffect(() => {
    const url = new URL(window.location.href);
    const values = { page: page > 1 ? String(page) : '', pid: problemId, status, uidOrName: uidApplied, lang, from, to };
    for (const [key, value] of Object.entries(values)) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [page, problemId, status, uidApplied, lang, from, to]);

  useEffect(() => {
    const restore = () => {
      const query = new URLSearchParams(window.location.search);
      setPage(Math.max(1, Number(query.get('page')) || 1));
      setProblemId(query.get('pid') || '');
      setStatus(query.get('status') || '');
      setUidDraft(query.get('uidOrName') || '');
      setUidApplied(query.get('uidOrName') || '');
      setLang(query.get('lang') || '');
      setFrom(query.get('from') || '');
      setTo(query.get('to') || '');
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);

  const canViewRoster = effectiveTeachCapabilities(payload.capabilities).canViewRoster;

  useEffect(() => {
    if (!canViewRoster) {
      setParticipantsState({ status: 'ready', participants: [] });
      return undefined;
    }
    let active = true;
    setParticipantsState({ status: 'loading' });
    getJson(teachApi.participants(containerType, containerId, 'identity'), PARTICIPANT_LOAD_FAILED)
      .then((raw) => {
        const parsed = parseTeachParticipants(raw);
        if (!active) return;
        setParticipantsState({ status: 'ready', participants: parsed.participants });
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error('teach records participants failed', { type: containerType, id: containerId, error });
        setParticipantsState({ status: 'error', message: messageOf(error, PARTICIPANT_LOAD_FAILED) });
      });
    return () => {
      active = false;
    };
  }, [canViewRoster, containerId, containerType]);

  useEffect(() => {
    const node = uidInput.current;
    if (node === null) return undefined;
    const onSearch = () => {
      const next = node.value.trim();
      setUidDraft(next);
      setUidApplied(next);
      setPage(1);
    };
    node.addEventListener('search', onSearch);
    return () => node.removeEventListener('search', onSearch);
  }, []);

  useEffect(() => {
    let active = true;
    setRecordState({ phase: 'loading' });
    getJson(recordListPath(containerId, page, problemId, status, uidApplied, lang, from, to), RECORD_LOAD_FAILED)
      .then((raw) => {
        if (!active) return;
        const langs = readLangTable(asRecord(raw, 'record'));
        setLanguageOptions(Object.keys(langs || {}).map((key) => ({ value: key, label: languageLabel(langs, key) })));
        setRecordState({ phase: 'ready', raw });
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error('teach records load failed', { id: containerId, page, error });
        setRecordState({ phase: 'error', message: messageOf(error, RECORD_LOAD_FAILED) });
      });
    return () => {
      active = false;
    };
  }, [containerId, page, problemId, status, uidApplied, lang, from, to, refreshToken]);

  const rows = useMemo(
    () => (recordState.phase === 'ready' ? parseRecordList(recordState.raw) : null),
    [recordState],
  );
  const identities = useMemo(() => participantIndex(participantsState), [participantsState]);
  const columns = useMemo(
    () => columnsFor(labels, identities, dayNow),
    [labels, identities, dayNow],
  );
  const identitiesPending = participantsState.status === 'loading';
  const shown = identitiesPending ? null : rows;
  const participantError = participantsState.status === 'error' ? participantsState.message : null;
  const recordError = recordState.phase === 'error' ? recordState.message : null;
  const pageEmpty = shown === null || shown.length === 0;

  let body: ReactNode;
  if (recordError !== null) body = null;
  else if (shown === null) body = <p className="px-4 py-8 text-center text-sm text-fg-subtle">正在加载…</p>;
  else if (shown.length === 0) body = <EmptyState compact title="还没有提交记录" />;
  else {
    body = (
      <DataTable
        mobile="stack"
        columns={columns}
        rows={shown}
        rowKey={submissionRowKey}
        rowHref={submissionRowHref}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <Toolbar
        end={(
          <Button type="button" variant="ghost" onClick={() => setRefreshToken((current) => current + 1)}>
            <RefreshCw />
            刷新
          </Button>
        )}
      >
        <SimpleSelect
          ariaLabel="题目"
          className="w-64 max-w-full"
          value={problemId}
          options={problemSelectOptions}
          onValueChange={(next) => {
            if (next !== '' && !labels.has(Number(next))) throw new TypeError(`record_problem_filter_invalid:${next}`);
            setProblemId(next);
            setPage(1);
          }}
        />
        <SimpleSelect
          ariaLabel="结果"
          className="w-40 max-w-full"
          value={status}
          options={resultSelectOptions}
          onValueChange={(next) => {
            if (next !== '' && !isResultStatus(next)) throw new TypeError(`record_status_filter_invalid:${next}`);
            setStatus(next);
            setPage(1);
          }}
        />
        <SearchInput
          ref={uidInput}
          className="w-56 max-w-full"
          placeholder="学号、姓名、用户名或 UID"
          aria-label="学号、姓名、用户名或 UID"
          value={uidDraft}
          onChange={(event) => setUidDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            const next = event.currentTarget.value.trim();
            setUidDraft(next);
            setUidApplied(next);
            setPage(1);
          }}
        />
        <Button type="button" variant="secondary" onClick={() => { setUidApplied(uidDraft.trim()); setPage(1); }}>搜索</Button>
        <SimpleSelect
          ariaLabel="语言"
          className="w-40 max-w-full"
          value={lang}
          options={languageSelectOptions}
          onValueChange={(value) => { setLang(value); setPage(1); }}
        />
        <FormField label="开始日期（北京时间）" htmlFor="record-from" className="w-full sm:w-48">
          <Input id="record-from" type="date" value={from} onChange={(event) => { setFrom(event.target.value); setPage(1); }} />
        </FormField>
        <FormField label="结束日期（含当天）" htmlFor="record-to" className="w-full sm:w-48">
          <Input id="record-to" type="date" value={to} onChange={(event) => { setTo(event.target.value); setPage(1); }} />
        </FormField>
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
          setProblemId('');
          setStatus('');
          setUidDraft('');
          setUidApplied('');
          setLang('');
          setFrom('');
          setTo('');
          setPage(1);
        }}>重置</Button>
      </Toolbar>
      {recordError !== null ? <Alert tone="danger">{recordError}</Alert> : null}
      {participantError !== null ? <Alert tone="neutral">{participantError}</Alert> : null}
      <Panel
        flush
        footer={(
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-fg-muted tabular">第 {page} 页</span>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                上一页
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={pageEmpty} onClick={() => setPage(page + 1)}>
                下一页
              </Button>
            </div>
          </div>
        )}
      >
        {body}
      </Panel>
    </div>
  );
}
