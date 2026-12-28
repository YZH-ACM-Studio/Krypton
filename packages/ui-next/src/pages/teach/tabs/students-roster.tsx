import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, Search, Users, X } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable, type Column } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { getJson } from '../api';
import { effectiveTeachCapabilities, type TeachWorkbenchPayload } from '../model';

export type TeachExamRosterSource = 'seat_plan' | 'groups' | 'entered_only' | 'ambiguous_seat_plan';

export type TeachExamRosterStage =
  | 'not_entered'
  | 'entered_not_started'
  | 'answering'
  | 'supplement_answering'
  | 'handed_in'
  | 'timed_out'
  | 'force_handed_in'
  | 'finished';

export interface TeachExamRosterSeat {
  classroomId: string;
  classroomName: string;
  sourceSeatId: string;
  seatLabel: string;
}

export interface TeachExamRosterItem {
  uid: number;
  uname: string;
  studentId: string;
  realName: string;
  groupIds: string[];
  inExpectedRoster: boolean;
  seat: TeachExamRosterSeat | null;
  entered: boolean;
  firstEnteredAt: string | null;
  entryStage: 'not_entered' | 'entered_not_started' | 'answering' | 'supplement_answering' | 'finished';
  stage: TeachExamRosterStage;
  paused: boolean;
  pausedAt: string | null;
  controlVersion: number;
  networkWait: {
    waiting: boolean;
    reason: string;
    obscurePaper: boolean;
    oldEndpointReleasePending: boolean;
  };
  roundNo: number | null;
  roundState: 'open' | 'closed' | null;
  closeReason: string | null;
  startedAt: string | null;
  baseDeadlineAt: string | null;
  effectiveDeadlineAt: string | null;
}

export interface TeachExamRosterPayload {
  rosterSource: TeachExamRosterSource;
  seatPlanMeta: {
    eventId: string;
    eventTitle: string;
    assignmentRevision: number;
    publicationRevision: number;
  } | null;
  warning: string | null;
  warningMessage: string | null;
  serverNow: string;
  contestEndAt: string | null;
  totalCount: number;
  enteredCount: number;
  pausedCount: number;
  filteredCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  groups: Array<{ id: string; name: string }>;
  canManageExamAnswers: boolean;
  canEditContent: boolean;
  items: TeachExamRosterItem[];
}

export interface RosterProblemFilter {
  pid: number;
  problemLabel?: string;
  outcome?: 'attempted' | 'accepted';
}

export interface StudentsRosterViewProps {
  payload: TeachWorkbenchPayload;
  /** ROOM.3 hook: opens the per-student exam control action panel. */
  onManageStudent?: (student: TeachExamRosterItem) => void;
  /** ROOM.3 hook: highlights the currently selected student uid. */
  selectedUid?: number | null;
  /** ROOM.3 hook: increments after a control write so the roster reloads fresh server state. */
  refreshSignal?: number;
  /** RATE.2 hook: optional problem filter carried from overview pass-rate drill-down. */
  problemFilter?: RosterProblemFilter | null;
  /** RATE.2 hook: clears the problem filter. */
  onClearProblemFilter?: () => void;
  /** Optional initial group filter (e.g. carried from overview drill-down). */
  initialGroupId?: string;
}

const LOAD_FAILED = '本场考生名单加载失败，请稍后重试。';
const INVALID_RESPONSE = '服务器返回的考生名单数据格式无效，请刷新页面后重试。';
const DEFAULT_PAGE_SIZE = 50;

const STAGE_LABEL: Record<TeachExamRosterStage, string> = {
  not_entered: '未入场',
  entered_not_started: '已入场未开卷',
  answering: '作答中',
  supplement_answering: '补答中',
  handed_in: '主动交卷',
  timed_out: '自然超时',
  force_handed_in: '强制交卷',
  finished: '已结束',
};

const STAGE_TONE: Record<TeachExamRosterStage, 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  not_entered: 'neutral',
  entered_not_started: 'info',
  answering: 'success',
  supplement_answering: 'info',
  handed_in: 'neutral',
  timed_out: 'warning',
  force_handed_in: 'danger',
  finished: 'neutral',
};

const SOURCE_LABEL: Record<TeachExamRosterSource, string> = {
  seat_plan: '已发布排座名单',
  groups: '按指定用户组',
  entered_only: '仅统计已入场考生',
  ambiguous_seat_plan: '排座来源待核对',
};

const STAGE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '全部作答状态' },
  { value: 'not_entered', label: '未入场' },
  { value: 'entered_not_started', label: '已入场未开卷' },
  { value: 'answering', label: '作答中' },
  { value: 'supplement_answering', label: '补答中' },
  { value: 'handed_in', label: '主动交卷' },
  { value: 'timed_out', label: '自然超时' },
  { value: 'force_handed_in', label: '强制交卷' },
  { value: 'finished', label: '全部已结束' },
];

const PAUSED_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '全部暂停状态' },
  { value: 'paused', label: '仅已暂停' },
  { value: 'active', label: '正常未暂停' },
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new TypeError(`exam_roster_invalid:${path}`);
  return value;
}

function readNullableString(value: unknown, path: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new TypeError(`exam_roster_invalid:${path}`);
  return value;
}

function readBool(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`exam_roster_invalid:${path}`);
  return value;
}

function readNonNegativeInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`exam_roster_invalid:${path}`);
  }
  return value;
}

function readRosterSource(value: unknown): TeachExamRosterSource {
  if (value === 'seat_plan' || value === 'groups' || value === 'entered_only' || value === 'ambiguous_seat_plan') {
    return value;
  }
  throw new TypeError('exam_roster_invalid:rosterSource');
}

function readEntryStage(value: unknown): TeachExamRosterItem['entryStage'] {
  if (
    value === 'not_entered'
    || value === 'entered_not_started'
    || value === 'answering'
    || value === 'supplement_answering'
    || value === 'finished'
  ) {
    return value;
  }
  throw new TypeError('exam_roster_invalid:entryStage');
}

function readRosterStage(value: unknown): TeachExamRosterStage {
  if (
    value === 'not_entered'
    || value === 'entered_not_started'
    || value === 'answering'
    || value === 'supplement_answering'
    || value === 'handed_in'
    || value === 'timed_out'
    || value === 'force_handed_in'
    || value === 'finished'
  ) {
    return value;
  }
  throw new TypeError('exam_roster_invalid:stage');
}

function parseSeat(value: unknown): TeachExamRosterSeat | null {
  if (value === null || value === undefined) return null;
  if (!isPlainRecord(value)) throw new TypeError('exam_roster_invalid:seat');
  return {
    classroomId: readString(value.classroomId, 'seat.classroomId'),
    classroomName: readString(value.classroomName, 'seat.classroomName'),
    sourceSeatId: readString(value.sourceSeatId, 'seat.sourceSeatId'),
    seatLabel: readString(value.seatLabel, 'seat.seatLabel'),
  };
}

function parseNetworkWait(value: unknown): TeachExamRosterItem['networkWait'] {
  if (!isPlainRecord(value)) throw new TypeError('exam_roster_invalid:networkWait');
  return {
    waiting: readBool(value.waiting, 'networkWait.waiting'),
    reason: readString(value.reason, 'networkWait.reason'),
    obscurePaper: readBool(value.obscurePaper, 'networkWait.obscurePaper'),
    oldEndpointReleasePending: readBool(value.oldEndpointReleasePending, 'networkWait.oldEndpointReleasePending'),
  };
}

function parseRosterItem(value: unknown, index: number): TeachExamRosterItem {
  if (!isPlainRecord(value)) throw new TypeError(`exam_roster_invalid:items[${index}]`);
  if (!Array.isArray(value.groupIds) || !value.groupIds.every((id): id is string => typeof id === 'string')) {
    throw new TypeError(`exam_roster_invalid:items[${index}].groupIds`);
  }
  const roundNoRaw = value.roundNo;
  let roundNo: number | null = null;
  if (roundNoRaw !== null && roundNoRaw !== undefined) {
    roundNo = readNonNegativeInt(roundNoRaw, `items[${index}].roundNo`);
  }
  const roundStateRaw = value.roundState;
  let roundState: 'open' | 'closed' | null = null;
  if (roundStateRaw === 'open' || roundStateRaw === 'closed') {
    roundState = roundStateRaw;
  } else if (roundStateRaw !== null && roundStateRaw !== undefined) {
    throw new TypeError(`exam_roster_invalid:items[${index}].roundState`);
  }
  return {
    uid: readNonNegativeInt(value.uid, `items[${index}].uid`),
    uname: readString(value.uname, `items[${index}].uname`),
    studentId: readString(value.studentId, `items[${index}].studentId`),
    realName: readString(value.realName, `items[${index}].realName`),
    groupIds: value.groupIds,
    inExpectedRoster: readBool(value.inExpectedRoster, `items[${index}].inExpectedRoster`),
    seat: parseSeat(value.seat),
    entered: readBool(value.entered, `items[${index}].entered`),
    firstEnteredAt: readNullableString(value.firstEnteredAt, `items[${index}].firstEnteredAt`),
    entryStage: readEntryStage(value.entryStage),
    stage: readRosterStage(value.stage),
    paused: readBool(value.paused, `items[${index}].paused`),
    pausedAt: readNullableString(value.pausedAt, `items[${index}].pausedAt`),
    controlVersion: readNonNegativeInt(value.controlVersion, `items[${index}].controlVersion`),
    networkWait: parseNetworkWait(value.networkWait),
    roundNo,
    roundState,
    closeReason: readNullableString(value.closeReason, `items[${index}].closeReason`),
    startedAt: readNullableString(value.startedAt, `items[${index}].startedAt`),
    baseDeadlineAt: readNullableString(value.baseDeadlineAt, `items[${index}].baseDeadlineAt`),
    effectiveDeadlineAt: readNullableString(value.effectiveDeadlineAt, `items[${index}].effectiveDeadlineAt`),
  };
}

export function parseExamRosterPayload(raw: unknown): TeachExamRosterPayload {
  if (!isPlainRecord(raw)) throw new TypeError('exam_roster_invalid:root');
  if (!Array.isArray(raw.items)) throw new TypeError('exam_roster_invalid:items');
  if (!Array.isArray(raw.groups)) throw new TypeError('exam_roster_invalid:groups');
  const groups = raw.groups.map((item, idx) => {
    if (!isPlainRecord(item)) throw new TypeError(`exam_roster_invalid:groups[${idx}]`);
    return {
      id: readString(item.id, `groups[${idx}].id`),
      name: readString(item.name, `groups[${idx}].name`),
    };
  });
  let seatPlanMeta: TeachExamRosterPayload['seatPlanMeta'] = null;
  if (raw.seatPlanMeta !== null && raw.seatPlanMeta !== undefined) {
    if (!isPlainRecord(raw.seatPlanMeta)) throw new TypeError('exam_roster_invalid:seatPlanMeta');
    seatPlanMeta = {
      eventId: readString(raw.seatPlanMeta.eventId, 'seatPlanMeta.eventId'),
      eventTitle: readString(raw.seatPlanMeta.eventTitle, 'seatPlanMeta.eventTitle'),
      assignmentRevision: readNonNegativeInt(raw.seatPlanMeta.assignmentRevision, 'seatPlanMeta.assignmentRevision'),
      publicationRevision: readNonNegativeInt(raw.seatPlanMeta.publicationRevision, 'seatPlanMeta.publicationRevision'),
    };
  }
  return {
    rosterSource: readRosterSource(raw.rosterSource),
    seatPlanMeta,
    warning: readNullableString(raw.warning, 'warning'),
    warningMessage: readNullableString(raw.warningMessage, 'warningMessage'),
    serverNow: readString(raw.serverNow, 'serverNow'),
    contestEndAt: readNullableString(raw.contestEndAt, 'contestEndAt'),
    totalCount: readNonNegativeInt(raw.totalCount, 'totalCount'),
    enteredCount: readNonNegativeInt(raw.enteredCount, 'enteredCount'),
    pausedCount: readNonNegativeInt(raw.pausedCount, 'pausedCount'),
    filteredCount: readNonNegativeInt(raw.filteredCount, 'filteredCount'),
    page: readNonNegativeInt(raw.page, 'page'),
    pageSize: readNonNegativeInt(raw.pageSize, 'pageSize'),
    totalPages: readNonNegativeInt(raw.totalPages, 'totalPages'),
    groups,
    canManageExamAnswers: readBool(raw.canManageExamAnswers, 'canManageExamAnswers'),
    canEditContent: readBool(raw.canEditContent, 'canEditContent'),
    items: raw.items.map((item, idx) => parseRosterItem(item, idx)),
  };
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const date = new Date(ts);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

function formatSeat(seat: TeachExamRosterSeat | null): string {
  if (!seat) return '—';
  const seatText = seat.seatLabel || seat.sourceSeatId;
  return seat.classroomName ? `${seat.classroomName} · ${seatText}` : seatText;
}

function isExtendedDeadline(baseIso: string | null, effectiveIso: string | null): boolean {
  if (!baseIso || !effectiveIso) return false;
  const baseTs = Date.parse(baseIso);
  const effTs = Date.parse(effectiveIso);
  return Number.isFinite(baseTs) && Number.isFinite(effTs) && effTs > baseTs;
}

export function StudentsRosterView({
  payload,
  onManageStudent,
  selectedUid = null,
  refreshSignal = 0,
  problemFilter = null,
  onClearProblemFilter,
  initialGroupId = '',
}: StudentsRosterViewProps) {
  const container = payload.container;
  const caps = effectiveTeachCapabilities(payload.capabilities);
  const [queryText, setQueryText] = useState('');
  const [groupId, setGroupId] = useState(initialGroupId);
  const [stage, setStage] = useState('all');
  const [pausedFilter, setPausedFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<TeachExamRosterPayload | null>(null);

  useEffect(() => {
    setGroupId(initialGroupId);
    setPage(1);
  }, [initialGroupId]);

  const requestPath = useMemo(() => {
    const params = new URLSearchParams();
    if (queryText.trim()) params.set('q', queryText.trim());
    if (groupId) params.set('groupId', groupId);
    if (stage !== 'all') params.set('stage', stage);
    if (pausedFilter !== 'all') params.set('paused', pausedFilter);
    params.set('page', String(page));
    params.set('pageSize', String(DEFAULT_PAGE_SIZE));
    return `/teach/${container.type}/${encodeURIComponent(container.id)}/exam-roster?${params.toString()}`;
  }, [container.id, container.type, groupId, page, pausedFilter, queryText, stage]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void getJson<unknown>(requestPath, LOAD_FAILED, { signal: controller.signal })
      .then((raw) => {
        if (controller.signal.aborted) return;
        try {
          setData(parseExamRosterPayload(raw));
        } catch {
          setError(INVALID_RESPONSE);
        }
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error && cause.message ? cause.message : LOAD_FAILED);
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [refreshSignal, reloadNonce, requestPath]);

  const hasActiveFilters = queryText.trim() !== '' || groupId !== '' || stage !== 'all' || pausedFilter !== 'all';

  const resetFilters = useCallback(() => {
    setQueryText('');
    setGroupId('');
    setStage('all');
    setPausedFilter('all');
    setPage(1);
  }, []);

  const groupOptions = useMemo(() => {
    const base: Array<{ value: string; label: string }> = [{ value: '', label: '全部用户组' }];
    if (!data) return base;
    for (const group of data.groups) {
      base.push({ value: group.id, label: group.name });
    }
    return base;
  }, [data]);

  const showManageAction = Boolean(onManageStudent && (data ? data.canManageExamAnswers : caps.canManageExamAnswers));

  const columns = useMemo<Column<TeachExamRosterItem>[]>(() => {
    const cols: Column<TeachExamRosterItem>[] = [
      {
        key: 'student',
        header: '考生',
        stackRole: 'title',
        cell: (row) => (
          <div className="flex flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-fg">{row.realName || row.uname}</span>
              {!row.inExpectedRoster ? (
                <Badge variant="soft" tone="info">名单外入场</Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-fg-subtle tabular">
              {row.studentId ? <span>{row.studentId}</span> : null}
              <span>{row.uname}</span>
              <span>{`UID ${row.uid}`}</span>
            </div>
          </div>
        ),
      },
      {
        key: 'seat',
        header: '座位',
        cell: (row) => <span className="tabular text-fg-muted">{formatSeat(row.seat)}</span>,
      },
      {
        key: 'stage',
        header: '入场与作答状态',
        stackRole: 'meta',
        cell: (row) => (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="soft" tone={STAGE_TONE[row.stage]}>{STAGE_LABEL[row.stage]}</Badge>
            {row.roundNo !== null ? (
              <span className="text-xs text-fg-subtle tabular">{`第 ${row.roundNo} 轮`}</span>
            ) : null}
            {row.paused ? <Badge variant="soft" tone="danger">已暂停</Badge> : null}
            {row.networkWait.waiting ? <Badge variant="soft" tone="warning">等待网络锁</Badge> : null}
            {row.networkWait.oldEndpointReleasePending ? <Badge variant="outline">旧机待解除</Badge> : null}
          </div>
        ),
      },
      {
        key: 'enteredAt',
        header: '首次入场',
        hideBelow: 'md',
        cell: (row) => (
          <span className="tabular text-fg-muted">
            {row.firstEnteredAt ? formatDateTime(row.firstEnteredAt) : row.entered ? '已开卷（无入场时间）' : '未入场'}
          </span>
        ),
      },
      {
        key: 'deadline',
        header: '有效截止',
        hideBelow: 'sm',
        cell: (row) => (
          <div className="flex flex-wrap items-center gap-1.5 tabular text-fg-muted">
            <span>{formatDateTime(row.effectiveDeadlineAt)}</span>
            {isExtendedDeadline(row.baseDeadlineAt, row.effectiveDeadlineAt) ? (
              <Badge variant="soft" tone="info">已延时</Badge>
            ) : null}
          </div>
        ),
      },
    ];
    if (showManageAction) {
      cols.push({
        key: 'actions',
        header: '操作',
        align: 'right',
        cell: (row) => (
          <Button
            type="button"
            size="sm"
            variant={selectedUid === row.uid ? 'primary' : 'secondary'}
            onClick={() => {
              onManageStudent?.(row);
            }}
          >
            管理作答
          </Button>
        ),
      });
    }
    return cols;
  }, [onManageStudent, selectedUid, showManageAction]);

  return (
    <div className="flex flex-col gap-4" data-slot="teach-exam-roster-view">
      {!caps.canEditContent ? (
        <Alert tone="info">
          {caps.canManageExamAnswers
            ? '当前仅具备本场「管理考生作答」权限，可在此查看并管理考生作答状态；参与范围、邀请码、榜单与分组权限配置需要题目集编辑权限。'
            : '当前仅具备本场名单查看权限；参与范围、分组权限配置及考生作答操作需要相应授权。'}
        </Alert>
      ) : null}
      {data?.warningMessage ? <Alert tone="warning">{data.warningMessage}</Alert> : null}
      {problemFilter ? (
        <Alert
          tone="info"
          action={onClearProblemFilter ? (
            <Button type="button" variant="ghost" size="sm" onClick={onClearProblemFilter}>
              <X className="size-3.5" aria-hidden="true" />
              清除题目筛选
            </Button>
          ) : undefined}
        >
          {`当前按题目筛选：${problemFilter.problemLabel ?? `题目 #${problemFilter.pid}`}`}
        </Alert>
      ) : null}
      <Panel
        title="考生名单"
        description={data ? `${SOURCE_LABEL[data.rosterSource]} · 名单仅用于考务展示，不扩大考生入场与作答资格。` : '按本场排座、指定用户组与实际入场事实去重展示。'}
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              <>
                <Badge variant="outline">{`名单 ${data.totalCount} 人`}</Badge>
                <Badge variant="soft" tone="info">{`已入场 ${data.enteredCount} 人`}</Badge>
                {data.pausedCount > 0 ? (
                  <Badge variant="soft" tone="danger">{`已暂停 ${data.pausedCount} 人`}</Badge>
                ) : null}
              </>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={loading}
              onClick={() => {
                setReloadNonce((count) => count + 1);
              }}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新名单
            </Button>
          </div>
        )}
      >
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="relative min-w-0 flex-1 sm:min-w-56">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
            <Input
              value={queryText}
              aria-label="搜索考生"
              placeholder="搜索姓名、学号、用户名、UID 或座位"
              className="pl-8"
              onChange={(event) => {
                setQueryText(event.target.value);
                setPage(1);
              }}
            />
          </div>
          {data && data.groups.length > 0 ? (
            <div className="w-full sm:w-44">
              <SimpleSelect
                ariaLabel="按用户组筛选"
                value={groupId}
                options={groupOptions}
                onValueChange={(next) => {
                  setGroupId(next);
                  setPage(1);
                }}
              />
            </div>
          ) : null}
          <div className="w-full sm:w-40">
            <SimpleSelect
              ariaLabel="按作答状态筛选"
              value={stage}
              options={STAGE_OPTIONS}
              onValueChange={(next) => {
                setStage(next);
                setPage(1);
              }}
            />
          </div>
          <div className="w-full sm:w-36">
            <SimpleSelect
              ariaLabel="按暂停状态筛选"
              value={pausedFilter}
              options={PAUSED_OPTIONS}
              onValueChange={(next) => {
                setPausedFilter(next);
                setPage(1);
              }}
            />
          </div>
          {hasActiveFilters ? (
            <Button type="button" size="sm" variant="ghost" onClick={resetFilters}>
              清空筛选
            </Button>
          ) : null}
        </div>

        {error ? (
          <Alert
            tone="danger"
            action={(
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  setReloadNonce((count) => count + 1);
                }}
              >
                重试
              </Button>
            )}
          >
            {error}
          </Alert>
        ) : (
          <>
            <DataTable
              columns={columns}
              rows={data?.items ?? []}
              rowKey={(row) => String(row.uid)}
              loading={loading}
              rowProps={(row) => ({
                'data-uid': String(row.uid),
                ...(selectedUid === row.uid ? { 'data-selected': 'true' } : {}),
              })}
              empty={(
                <EmptyState
                  compact
                  icon={<Users />}
                  title={hasActiveFilters ? '没有符合筛选条件的考生' : '本场暂无考生记录'}
                  description={hasActiveFilters
                    ? '调整搜索词或状态筛选条件后再试。'
                    : data?.rosterSource === 'entered_only'
                      ? '本场未发布排座也未限定用户组，考生进入候考或作答准备页后将自动出现在此名单中。'
                      : '当前名单为空，待考生入场或发布排座后将在此显示。'}
                  action={hasActiveFilters ? (
                    <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                      清空筛选
                    </Button>
                  ) : undefined}
                />
              )}
            />
            {data && data.totalPages > 1 ? (
              <div className="mt-4 flex items-center justify-between gap-3 border-t border-line-subtle pt-3 text-sm text-fg-subtle">
                <span className="tabular">{`共 ${data.filteredCount} 人 · 第 ${data.page} / ${data.totalPages} 页`}</span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={loading || data.page <= 1}
                    onClick={() => {
                      setPage((current) => Math.max(1, current - 1));
                    }}
                  >
                    <ChevronLeft className="size-4" aria-hidden="true" />
                    上一页
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={loading || data.page >= data.totalPages}
                    onClick={() => {
                      setPage((current) => Math.min(data.totalPages, current + 1));
                    }}
                  >
                    下一页
                    <ChevronRight className="size-4" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </Panel>
    </div>
  );
}
