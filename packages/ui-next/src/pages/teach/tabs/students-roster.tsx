import { contestSupportsExamAnswerControl } from '@hydrooj/common';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, RefreshCw, Search, Users, X } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable, type Column } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { cn } from '@/lib/cn';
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
  supplementCount?: number;
  problemOutcome?: 'accepted' | 'attempted';
}

export interface TeachExamRosterTeamMember {
  uid: number;
  uname: string;
  studentId: string;
  realName: string;
  isCaptain: boolean;
}

export interface TeachExamRosterTeamItem {
  teamId: string;
  name: string;
  active: boolean;
  inExpectedRoster: boolean;
  memberCount: number;
  members: TeachExamRosterTeamMember[];
  groupIds: string[];
  problemOutcome: 'accepted' | 'attempted';
}

export interface TeachExamRosterDetailUnavailable {
  code: string;
  message: string;
}

export interface TeachExamRosterProblemSummary {
  pid: number;
  outcome: 'accepted' | 'attempted';
  acceptedCount: number;
  attemptedCount: number;
  totalAcceptedCount: number;
  totalAttemptedCount: number;
  matchedCount: number;
  detailUnavailable: TeachExamRosterDetailUnavailable | null;
}

export interface TeachExamRosterPayload {
  participationMode: 'individual' | 'team';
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
  problemSummary: TeachExamRosterProblemSummary | null;
  items: TeachExamRosterItem[];
  teamItems: TeachExamRosterTeamItem[];
}

export interface RosterProblemFilter {
  pid: number;
  problemCode?: string;
  problemLabel?: string;
  outcome?: 'attempted' | 'accepted';
  fromOverview?: boolean;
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
  /** RATE.2 hook: returns to overview while keeping section & page state intact. */
  onReturnToOverview?: () => void;
  /** Optional initial group filter (e.g. carried from overview drill-down). */
  initialGroupId?: string;
  /** RATE.2 hook: syncs selected groupId with parent workbench without saving it as audience scope. */
  onGroupIdChange?: (groupId: string) => void;
}

const LOAD_FAILED = '本场考生名单加载失败，请稍后重试。';
const INVALID_RESPONSE = '服务器返回的考生名单数据格式无效，请刷新页面后重试。';
const DEFAULT_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 250;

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

function parseProblemOutcome(value: unknown, path: string): 'accepted' | 'attempted' {
  if (value === 'accepted' || value === 'attempted') return value;
  throw new TypeError(`exam_roster_invalid:${path}`);
}

function parseTeamItem(value: unknown, index: number): TeachExamRosterTeamItem {
  if (!isPlainRecord(value)) throw new TypeError(`exam_roster_invalid:teamItems[${index}]`);
  if (!Array.isArray(value.groupIds) || !value.groupIds.every((id): id is string => typeof id === 'string')) {
    throw new TypeError(`exam_roster_invalid:teamItems[${index}].groupIds`);
  }
  if (!Array.isArray(value.members)) throw new TypeError(`exam_roster_invalid:teamItems[${index}].members`);
  const members: TeachExamRosterTeamMember[] = value.members.map((member, memberIndex) => {
    if (!isPlainRecord(member)) throw new TypeError(`exam_roster_invalid:teamItems[${index}].members[${memberIndex}]`);
    return {
      uid: readNonNegativeInt(member.uid, `teamItems[${index}].members[${memberIndex}].uid`),
      uname: readString(member.uname, `teamItems[${index}].members[${memberIndex}].uname`),
      studentId: readString(member.studentId, `teamItems[${index}].members[${memberIndex}].studentId`),
      realName: readString(member.realName, `teamItems[${index}].members[${memberIndex}].realName`),
      isCaptain: readBool(member.isCaptain, `teamItems[${index}].members[${memberIndex}].isCaptain`),
    };
  });
  return {
    teamId: readString(value.teamId, `teamItems[${index}].teamId`),
    name: readString(value.name, `teamItems[${index}].name`),
    active: readBool(value.active, `teamItems[${index}].active`),
    inExpectedRoster: readBool(value.inExpectedRoster, `teamItems[${index}].inExpectedRoster`),
    memberCount: readNonNegativeInt(value.memberCount, `teamItems[${index}].memberCount`),
    members,
    groupIds: value.groupIds,
    problemOutcome: parseProblemOutcome(value.problemOutcome, `teamItems[${index}].problemOutcome`),
  };
}

function parseProblemSummary(value: unknown): TeachExamRosterProblemSummary | null {
  if (value === null || value === undefined) return null;
  if (!isPlainRecord(value)) throw new TypeError('exam_roster_invalid:problemSummary');
  let detailUnavailable: TeachExamRosterDetailUnavailable | null = null;
  if (value.detailUnavailable !== null && value.detailUnavailable !== undefined) {
    if (!isPlainRecord(value.detailUnavailable)) throw new TypeError('exam_roster_invalid:problemSummary.detailUnavailable');
    detailUnavailable = {
      code: readString(value.detailUnavailable.code, 'problemSummary.detailUnavailable.code'),
      message: readString(value.detailUnavailable.message, 'problemSummary.detailUnavailable.message'),
    };
  }
  return {
    pid: readNonNegativeInt(value.pid, 'problemSummary.pid'),
    outcome: parseProblemOutcome(value.outcome, 'problemSummary.outcome'),
    acceptedCount: readNonNegativeInt(value.acceptedCount, 'problemSummary.acceptedCount'),
    attemptedCount: readNonNegativeInt(value.attemptedCount, 'problemSummary.attemptedCount'),
    totalAcceptedCount: readNonNegativeInt(value.totalAcceptedCount, 'problemSummary.totalAcceptedCount'),
    totalAttemptedCount: readNonNegativeInt(value.totalAttemptedCount, 'problemSummary.totalAttemptedCount'),
    matchedCount: readNonNegativeInt(value.matchedCount, 'problemSummary.matchedCount'),
    detailUnavailable,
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
  const outcomeRaw = value.problemOutcome;
  const problemOutcome = outcomeRaw === undefined ? undefined : parseProblemOutcome(outcomeRaw, `items[${index}].problemOutcome`);
  const supplementCountRaw = value.supplementCount;
  const supplementCount = supplementCountRaw === undefined || supplementCountRaw === null
    ? undefined
    : readNonNegativeInt(supplementCountRaw, `items[${index}].supplementCount`);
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
    ...(supplementCount !== undefined && supplementCount > 0 ? { supplementCount } : {}),
    ...(problemOutcome !== undefined ? { problemOutcome } : {}),
  };
}

export function parseExamRosterPayload(raw: unknown): TeachExamRosterPayload {
  if (!isPlainRecord(raw)) throw new TypeError('exam_roster_invalid:root');
  if (!Array.isArray(raw.items)) throw new TypeError('exam_roster_invalid:items');
  if (!Array.isArray(raw.groups)) throw new TypeError('exam_roster_invalid:groups');
  const participationModeRaw = raw.participationMode;
  let participationMode: 'individual' | 'team' = 'individual';
  if (participationModeRaw === 'individual' || participationModeRaw === 'team') {
    participationMode = participationModeRaw;
  } else if (participationModeRaw !== undefined) {
    throw new TypeError('exam_roster_invalid:participationMode');
  }
  const teamItemsRaw = raw.teamItems;
  if (teamItemsRaw !== undefined && !Array.isArray(teamItemsRaw)) {
    throw new TypeError('exam_roster_invalid:teamItems');
  }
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
    participationMode,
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
    problemSummary: parseProblemSummary(raw.problemSummary),
    items: raw.items.map((item, idx) => parseRosterItem(item, idx)),
    teamItems: Array.isArray(teamItemsRaw) ? teamItemsRaw.map((item, idx) => parseTeamItem(item, idx)) : [],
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
  onReturnToOverview,
  initialGroupId = '',
  onGroupIdChange,
}: StudentsRosterViewProps) {
  const container = payload.container;
  const containerKey = `${container.type}:${container.id}`;
  const caps = effectiveTeachCapabilities(payload.capabilities);
  const canReadRoster = caps.canViewRoster || caps.canManageExamAnswers;
  const canUseProblemFilter = caps.canViewGrades && caps.canViewRoster;
  const effectiveProblemFilter = canUseProblemFilter ? problemFilter : null;
  const activePid = effectiveProblemFilter?.pid ?? null;
  const activeOutcome: 'accepted' | 'attempted' = effectiveProblemFilter?.outcome === 'accepted' ? 'accepted' : 'attempted';

  const [queryText, setQueryText] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [groupId, setGroupId] = useState(initialGroupId);
  const [stage, setStage] = useState('all');
  const [pausedFilter, setPausedFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dataState, setDataState] = useState<{ containerKey: string; payload: TeachExamRosterPayload } | null>(null);
  const requestSeqRef = useRef(0);

  const data = dataState?.containerKey === containerKey ? dataState.payload : null;

  useEffect(() => {
    const trimmed = queryText.trim();
    if (trimmed === debouncedQuery) return undefined;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [debouncedQuery, queryText]);

  useEffect(() => {
    setGroupId(initialGroupId);
    setPage(1);
  }, [initialGroupId]);

  useEffect(() => {
    setPage(1);
  }, [activePid, activeOutcome]);

  const requestPath = useMemo(() => {
    const params = new URLSearchParams();
    if (debouncedQuery) params.set('q', debouncedQuery);
    if (groupId) params.set('groupId', groupId);
    if (stage !== 'all') params.set('stage', stage);
    if (pausedFilter !== 'all') params.set('paused', pausedFilter);
    if (activePid !== null) {
      params.set('pid', String(activePid));
      params.set('problemStatus', activeOutcome);
    }
    params.set('page', String(page));
    params.set('pageSize', String(DEFAULT_PAGE_SIZE));
    return `/teach/${container.type}/${encodeURIComponent(container.id)}/exam-roster?${params.toString()}`;
  }, [activeOutcome, activePid, container.id, container.type, debouncedQuery, groupId, page, pausedFilter, stage]);

  useEffect(() => {
    const controller = new AbortController();
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    if (!canReadRoster) {
      setDataState(null);
      setError('当前账号没有查看考生名单的权限。');
      setLoading(false);
      return () => {
        controller.abort();
      };
    }
    setLoading(true);
    setError(null);
    setDataState((prev) => (prev && prev.containerKey === containerKey ? prev : null));
    void getJson<unknown>(requestPath, LOAD_FAILED, { signal: controller.signal })
      .then((raw) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        try {
          setDataState({ containerKey, payload: parseExamRosterPayload(raw) });
        } catch {
          setDataState(null);
          setError(INVALID_RESPONSE);
        }
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setDataState(null);
        setError(cause instanceof Error && cause.message ? cause.message : LOAD_FAILED);
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [canReadRoster, containerKey, refreshSignal, reloadNonce, requestPath]);

  const hasActiveFilters = queryText.trim() !== '' || groupId !== '' || stage !== 'all' || pausedFilter !== 'all';

  const resetFilters = useCallback(() => {
    setQueryText('');
    setDebouncedQuery('');
    setGroupId('');
    onGroupIdChange?.('');
    setStage('all');
    setPausedFilter('all');
    setPage(1);
  }, [onGroupIdChange]);

  const groupOptions = useMemo(() => {
    const base: Array<{ value: string; label: string }> = [{ value: '', label: '全部用户组' }];
    if (!data) return base;
    for (const group of data.groups) {
      base.push({ value: group.id, label: group.name });
    }
    return base;
  }, [data]);

  const isTeamMode = (data?.participationMode ?? container.participationMode) === 'team' && effectiveProblemFilter !== null;
  const initialLoading = loading && (data === null || (isTeamMode && data.problemSummary === null));
  const refreshing = loading && !initialLoading;
  const unitNoun = isTeamMode ? '队' : '人';
  const supportsExamAnswerControl = contestSupportsExamAnswerControl({
    type: container.type,
    rule: container.rule,
    participationMode: data?.participationMode ?? container.participationMode,
    endAt: data?.contestEndAt ?? container.endAt,
    setPublication: container.setPublication ?? null,
  });
  const showManageAction = Boolean(
    supportsExamAnswerControl
    && onManageStudent
    && (data ? data.canManageExamAnswers : caps.canManageExamAnswers),
  );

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
                effectiveProblemFilter !== null
                  ? <Badge variant="soft" tone="warning">已作答记录</Badge>
                  : <Badge variant="soft" tone="info">名单外入场</Badge>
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
            {row.stage === 'supplement_answering' && row.supplementCount && row.supplementCount > 0 ? (
              <Badge variant="outline" size="sm">{`待补答 ${row.supplementCount} 题`}</Badge>
            ) : null}
            {row.problemOutcome ? (
              <Badge variant="soft" tone={row.problemOutcome === 'accepted' ? 'success' : 'neutral'}>
                {row.problemOutcome === 'accepted' ? '本题已通过' : '本题已尝试'}
              </Badge>
            ) : null}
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
  }, [effectiveProblemFilter, onManageStudent, selectedUid, showManageAction]);

  const teamColumns = useMemo<Column<TeachExamRosterTeamItem>[]>(() => [
    {
      key: 'team',
      header: '队伍',
      stackRole: 'title',
      cell: (row) => (
        <div className="flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-fg">{row.name}</span>
            {!row.inExpectedRoster ? (
              <Badge variant="soft" tone="warning">历史作答队伍</Badge>
            ) : null}
          </div>
          <span className="font-mono text-xs text-fg-subtle tabular">{`队伍 #${row.teamId.slice(-6)}`}</span>
        </div>
      ),
    },
    {
      key: 'members',
      header: '队员',
      stackRole: 'meta',
      cell: (row) => (
        <div className="flex flex-col gap-0.5">
          <span className="text-xs font-medium text-fg tabular">{`${row.memberCount} 名队员`}</span>
          {row.members.length > 0 ? (
            <span className="text-xs text-fg-subtle">
              {row.members.map((member) => `${member.realName || member.uname}${member.isCaptain ? '（队长）' : ''}`).join('、')}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'outcome',
      header: '本题状态',
      align: 'right',
      cell: (row) => (
        <Badge variant="soft" tone={row.problemOutcome === 'accepted' ? 'success' : 'neutral'}>
          {row.problemOutcome === 'accepted' ? '本题已通过' : '本题已尝试'}
        </Badge>
      ),
    },
  ], []);

  const problemDisplay = effectiveProblemFilter
    ? `${effectiveProblemFilter.problemCode ? `${effectiveProblemFilter.problemCode} ` : ''}${effectiveProblemFilter.problemLabel ?? `题目 #${effectiveProblemFilter.pid}`}`
    : '';
  const outcomeLabel = activeOutcome === 'accepted' ? '已通过' : '已尝试';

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
      {effectiveProblemFilter ? (
        <Alert
          tone="info"
          action={(onReturnToOverview || onClearProblemFilter) ? (
            <>
              {onReturnToOverview ? (
                <Button type="button" variant="secondary" size="sm" onClick={onReturnToOverview}>
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  返回概况页
                </Button>
              ) : null}
              {onClearProblemFilter ? (
                <Button type="button" variant="ghost" size="sm" onClick={onClearProblemFilter}>
                  <X className="size-3.5" aria-hidden="true" />
                  清除题目筛选
                </Button>
              ) : null}
            </>
          ) : undefined}
        >
          {data?.problemSummary
            ? `当前按题目筛选：${problemDisplay} · ${outcomeLabel}（当前范围通过 ${data.problemSummary.acceptedCount} / 尝试 ${data.problemSummary.attemptedCount} ${unitNoun}）`
            : `当前按题目筛选：${problemDisplay} · ${outcomeLabel}`}
        </Alert>
      ) : null}
      {effectiveProblemFilter && data?.problemSummary?.detailUnavailable ? (
        <Alert tone="warning">{data.problemSummary.detailUnavailable.message}</Alert>
      ) : null}
      <Panel
        title={isTeamMode ? '队伍名单' : '考生名单'}
        description={data
          ? (isTeamMode
            ? '按本场团队提交记录统计队伍名单，每支队伍仅计一次。'
            : `${SOURCE_LABEL[data.rosterSource]} · 名单仅用于考务展示，不扩大考生入场与作答资格。`)
          : '按本场排座、指定用户组与实际入场事实去重展示。'}
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              isTeamMode ? (
                <Badge variant="outline">{`共 ${data.filteredCount} 队`}</Badge>
              ) : (
                <>
                  <Badge variant="outline">{`名单 ${data.totalCount} 人`}</Badge>
                  <Badge variant="soft" tone="info">{`已入场 ${data.enteredCount} 人`}</Badge>
                  {data.pausedCount > 0 ? (
                    <Badge variant="soft" tone="danger">{`已暂停 ${data.pausedCount} 人`}</Badge>
                  ) : null}
                </>
              )
            ) : null}
            {refreshing ? (
              <span role="status" aria-live="polite" className="text-xs text-fg-muted">
                更新中…
              </span>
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
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden="true" />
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
              aria-label={isTeamMode ? '搜索队伍或队员' : '搜索考生'}
              placeholder={isTeamMode ? '搜索队名、队号或队员姓名学号' : '搜索姓名、学号、用户名、UID 或座位'}
              className="pl-8"
              onChange={(event) => {
                setQueryText(event.target.value);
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
                  onGroupIdChange?.(next);
                  setPage(1);
                }}
              />
            </div>
          ) : null}
          {!isTeamMode ? (
            <>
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
            </>
          ) : null}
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
          <div
            aria-busy={loading || undefined}
            data-refreshing={refreshing ? 'true' : undefined}
            className={cn(refreshing && 'opacity-70 transition-opacity duration-(--dur-1) ease-(--ease-standard)')}
          >
            {isTeamMode ? (
              <DataTable
                columns={teamColumns}
                rows={data?.teamItems ?? []}
                rowKey={(row) => row.teamId}
                loading={initialLoading}
                rowProps={(row) => ({ 'data-team-id': row.teamId })}
                empty={(
                  <EmptyState
                    compact
                    icon={<Users />}
                    title={hasActiveFilters ? '没有符合筛选条件的队伍' : '暂无匹配的队伍记录'}
                    description={hasActiveFilters ? '调整搜索词或用户组筛选条件后再试。' : '当前范围内没有满足该题条件的队伍。'}
                    action={hasActiveFilters ? (
                      <Button type="button" size="sm" variant="secondary" onClick={resetFilters}>
                        清空筛选
                      </Button>
                    ) : undefined}
                  />
                )}
              />
            ) : (
              <DataTable
                columns={columns}
                rows={data?.items ?? []}
                rowKey={(row) => String(row.uid)}
                loading={initialLoading}
                rowProps={(row) => ({
                  'data-uid': String(row.uid),
                  ...(selectedUid === row.uid ? { 'data-selected': 'true' } : {}),
                })}
                empty={(
                  <EmptyState
                    compact
                    icon={<Users />}
                    title={hasActiveFilters || effectiveProblemFilter ? '没有符合筛选条件的考生' : '本场暂无考生记录'}
                    description={hasActiveFilters || effectiveProblemFilter
                      ? '调整搜索词、用户组或题目筛选条件后再试。'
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
            )}
            {data && data.totalPages > 1 ? (
              <div className="mt-4 flex items-center justify-between gap-3 border-t border-line-subtle pt-3 text-sm text-fg-subtle">
                <span className="tabular">{`共 ${data.filteredCount} ${unitNoun} · 第 ${data.page} / ${data.totalPages} 页`}</span>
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
          </div>
        )}
      </Panel>
    </div>
  );
}
