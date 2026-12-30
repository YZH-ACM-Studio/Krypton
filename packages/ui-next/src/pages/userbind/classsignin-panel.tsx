import { AlertCircle, CheckCircle2, RefreshCw, Send, Trash2 } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { ModuleWorkspace } from '@/components/management/module-workspace';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DateTime } from '@/components/ui/datetime';
import { Stat } from '@/components/ui/display';
import { FormField, FormRow, FormSection } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Pagination } from '@/components/ui/pagination';
import { DescriptionList, Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TableAction, TableActions } from '@/components/ui/table-actions';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { USERBIND_WORKSPACE_PROPS } from './index';

type ClassSigninMode = 'disabled' | 'shadow' | 'enabled';
type ConflictStatus = 'open' | 'resolved' | 'dismissed';
type ConflictFilterStatus = ConflictStatus | 'all';
type ConflictKind =
  | 'ambiguous_oj_users'
  | 'oj_user_already_bound'
  | 'name_mismatch_bound'
  | 'student_id_collision'
  | 'invalid_student_fields';

interface ClassSigninPublicConfigView {
  mode: ClassSigninMode;
  pushEnabled: boolean;
  baseUrl: string;
  hasPullToken: boolean;
  hasPushToken: boolean;
  sourceInstanceId: string;
  epoch: string;
  tlsSpkiSha256: string;
  pollIntervalSeconds: number;
}

interface SyncErrorInfoView {
  code: string;
  message: string;
  stage: string;
  at: string | null;
  retryable: boolean;
}

interface ShadowReportCountsView {
  willCreateStudents?: number;
  willAutoBind?: number;
  willUpdateProfiles?: number;
  conflicts?: number;
  willUpsertGroups?: number;
  willArchiveGroups?: number;
}

interface ShadowReportView {
  generatedAt: string | null;
  sourceInstanceId: string;
  epoch: string;
  schoolCount: number;
  willCreateStudents: Array<{
    schoolId: string;
    sourceSchoolId: string;
    sourceStudentId: string;
    studentId: string;
    realName: string;
  }>;
  willAutoBind: Array<{
    schoolId: string;
    sourceStudentId: string;
    studentId: string;
    realName: string;
    uid: number;
  }>;
  willUpdateProfiles: Array<{
    schoolId: string;
    studentRecordId: string;
    sourceStudentId: string;
    fromStudentId: string;
    toStudentId: string;
    fromRealName: string;
    toRealName: string;
    boundUserId: number | null;
  }>;
  conflicts: Array<{
    kind: ConflictKind;
    schoolId: string;
    sourceSchoolId: string;
    sourceStudentId: string;
    studentId: string;
    realName: string;
    reason: string;
    candidateUids: number[];
  }>;
  unmatchedLegacyCount: number;
  willUpsertGroups: Array<{
    schoolId: string;
    sourceKind: 'group' | 'cohort';
    sourceId: string;
    name: string;
    action: 'create' | 'update';
    memberCount: number;
    courseName?: string;
    semester?: string;
  }>;
  willArchiveGroups: Array<{
    schoolId: string;
    groupId: string;
    sourceKind: 'group' | 'cohort';
    sourceId: string;
    name: string;
  }>;
  counts?: ShadowReportCountsView;
  truncated: boolean;
  sampleLimit: number | null;
}

interface SyncSummaryView {
  mode: ClassSigninMode;
  pushEnabled: boolean;
  configured: boolean;
  sourceInstanceId: string | null;
  epoch: string | null;
  lastPulledAt: string | null;
  lastFullyAppliedAt: string | null;
  lastPushedAt: string | null;
  consecutiveFailures: number;
  healthy: boolean;
  lastError: SyncErrorInfoView | null;
  mappedSchoolCount: number;
  enabledSchoolCount: number;
  openConflictCount: number;
  syncedStudentCount: number;
  syncedGroupCount: number;
  pendingPushGroupCount: number;
  failedPushGroupCount: number;
  shadowReport: ShadowReportView | null;
}

interface SchoolOptionView {
  _id: string;
  name: string;
}

interface SchoolMappingView {
  _id: string;
  sourceInstanceId: string;
  sourceSchoolId: string;
  sourceSchoolName: string;
  localSchoolId: string;
  localSchoolName: string | null;
  enabled: boolean;
}

interface ConflictView {
  _id: string;
  sourceInstanceId: string;
  sourceSchoolId: string;
  localSchoolId: string;
  localSchoolName: string | null;
  sourceStudentId: string;
  sourceStudentNumber: string;
  sourceRealName: string;
  kind: ConflictKind;
  reason: string;
  status: ConflictStatus;
  existingStudentRecordId: string | null;
  existingStudentId: string | null;
  existingRealName: string | null;
  existingBoundUserId: number | null;
  candidateUserIds: number[];
  resolvedAction: string | null;
  resolvedBy: number | null;
  resolvedAt: string | null;
  createdAt: string | null;
}

interface CandidateUserView {
  _id: number;
  uname?: string;
  studentId?: string;
  realName?: string;
}

interface SyncStateView {
  cursor: string | null;
  highWatermark: string | null;
  lastPulledAt: string | null;
  lastFullyAppliedAt: string | null;
  lastPushedAt: string | null;
  consecutiveFailures: number;
  lastError: SyncErrorInfoView | null;
  shadowReport: ShadowReportView | null;
}

interface PushTombstoneView {
  _id: string;
  schoolId: string;
  externalGroupId: string;
  name: string;
  revision: number;
  lastSyncedRevision: number;
  status: 'pending' | 'synced' | 'failed';
  lastError: string | null;
}

interface AdminClassSigninPayload {
  config: ClassSigninPublicConfigView;
  summary: SyncSummaryView;
  syncRunning: boolean;
  schools: SchoolOptionView[];
  mappings: SchoolMappingView[];
  conflicts: ConflictView[];
  conflictTotal: number;
  conflictPage: number;
  conflictPageSize: number;
  conflictStatus: ConflictFilterStatus;
  conflictSchoolId: string | null;
  candidateUserMap: Record<string, CandidateUserView>;
  syncState: SyncStateView | null;
  shadowReport: ShadowReportView | null;
  tombstones: PushTombstoneView[];
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} 格式无效`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function strOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strOrNull(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  return null;
}

function numOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function boolOrFalse(value: unknown): boolean {
  return value === true;
}

function parseMode(value: unknown): ClassSigninMode {
  if (value === 'shadow' || value === 'enabled' || value === 'disabled') return value;
  return 'disabled';
}

function parseConflictKind(value: unknown): ConflictKind {
  if (
    value === 'ambiguous_oj_users'
    || value === 'oj_user_already_bound'
    || value === 'name_mismatch_bound'
    || value === 'student_id_collision'
    || value === 'invalid_student_fields'
  ) {
    return value;
  }
  return 'invalid_student_fields';
}

function parseConflictStatus(value: unknown): ConflictStatus {
  if (value === 'resolved' || value === 'dismissed' || value === 'open') return value;
  return 'open';
}

function parseConflictFilterStatus(value: unknown): ConflictFilterStatus {
  if (value === 'open' || value === 'resolved' || value === 'dismissed' || value === 'all') return value;
  return 'all';
}

function parseSyncError(value: unknown): SyncErrorInfoView | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  return {
    code: strOrEmpty(r.code),
    message: strOrEmpty(r.message),
    stage: strOrEmpty(r.stage),
    at: strOrNull(r.at),
    retryable: r.retryable === true,
  };
}

function nonNegNumOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseShadowReportCounts(value: unknown): ShadowReportCountsView | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const c = value as Record<string, unknown>;
  const counts: ShadowReportCountsView = {};
  const willCreateStudents = nonNegNumOrUndefined(c.willCreateStudents);
  if (willCreateStudents !== undefined) counts.willCreateStudents = willCreateStudents;
  const willAutoBind = nonNegNumOrUndefined(c.willAutoBind);
  if (willAutoBind !== undefined) counts.willAutoBind = willAutoBind;
  const willUpdateProfiles = nonNegNumOrUndefined(c.willUpdateProfiles);
  if (willUpdateProfiles !== undefined) counts.willUpdateProfiles = willUpdateProfiles;
  const conflicts = nonNegNumOrUndefined(c.conflicts);
  if (conflicts !== undefined) counts.conflicts = conflicts;
  const willUpsertGroups = nonNegNumOrUndefined(c.willUpsertGroups);
  if (willUpsertGroups !== undefined) counts.willUpsertGroups = willUpsertGroups;
  const willArchiveGroups = nonNegNumOrUndefined(c.willArchiveGroups);
  if (willArchiveGroups !== undefined) counts.willArchiveGroups = willArchiveGroups;
  return Object.keys(counts).length > 0 ? counts : undefined;
}

function parseShadowReport(value: unknown): ShadowReportView | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const counts = parseShadowReportCounts(r.counts);
  const sampleLimit = typeof r.sampleLimit === 'number' && Number.isFinite(r.sampleLimit) && r.sampleLimit > 0
    ? r.sampleLimit
    : null;
  return {
    generatedAt: strOrNull(r.generatedAt),
    sourceInstanceId: strOrEmpty(r.sourceInstanceId),
    epoch: strOrEmpty(r.epoch),
    schoolCount: numOrZero(r.schoolCount),
    willCreateStudents: asArray(r.willCreateStudents).map((item) => {
      const row = asRecord(item, 'shadowReport.willCreateStudents');
      return {
        schoolId: strOrEmpty(row.schoolId),
        sourceSchoolId: strOrEmpty(row.sourceSchoolId),
        sourceStudentId: strOrEmpty(row.sourceStudentId),
        studentId: strOrEmpty(row.studentId),
        realName: strOrEmpty(row.realName),
      };
    }),
    willAutoBind: asArray(r.willAutoBind).map((item) => {
      const row = asRecord(item, 'shadowReport.willAutoBind');
      return {
        schoolId: strOrEmpty(row.schoolId),
        sourceStudentId: strOrEmpty(row.sourceStudentId),
        studentId: strOrEmpty(row.studentId),
        realName: strOrEmpty(row.realName),
        uid: numOrZero(row.uid),
      };
    }),
    willUpdateProfiles: asArray(r.willUpdateProfiles).map((item) => {
      const row = asRecord(item, 'shadowReport.willUpdateProfiles');
      return {
        schoolId: strOrEmpty(row.schoolId),
        studentRecordId: strOrEmpty(row.studentRecordId),
        sourceStudentId: strOrEmpty(row.sourceStudentId),
        fromStudentId: strOrEmpty(row.fromStudentId),
        toStudentId: strOrEmpty(row.toStudentId),
        fromRealName: strOrEmpty(row.fromRealName),
        toRealName: strOrEmpty(row.toRealName),
        boundUserId: numOrNull(row.boundUserId),
      };
    }),
    conflicts: asArray(r.conflicts).map((item) => {
      const row = asRecord(item, 'shadowReport.conflicts');
      return {
        kind: parseConflictKind(row.kind),
        schoolId: strOrEmpty(row.schoolId),
        sourceSchoolId: strOrEmpty(row.sourceSchoolId),
        sourceStudentId: strOrEmpty(row.sourceStudentId),
        studentId: strOrEmpty(row.studentId),
        realName: strOrEmpty(row.realName),
        reason: strOrEmpty(row.reason),
        candidateUids: asArray(row.candidateUids).filter((uid): uid is number => typeof uid === 'number'),
      };
    }),
    unmatchedLegacyCount: numOrZero(r.unmatchedLegacyCount),
    willUpsertGroups: asArray(r.willUpsertGroups).map((item) => {
      const row = asRecord(item, 'shadowReport.willUpsertGroups');
      return {
        schoolId: strOrEmpty(row.schoolId),
        sourceKind: row.sourceKind === 'cohort' ? 'cohort' : 'group',
        sourceId: strOrEmpty(row.sourceId),
        name: strOrEmpty(row.name),
        action: row.action === 'update' ? 'update' : 'create',
        memberCount: numOrZero(row.memberCount),
        courseName: typeof row.courseName === 'string' ? row.courseName : undefined,
        semester: typeof row.semester === 'string' ? row.semester : undefined,
      };
    }),
    willArchiveGroups: asArray(r.willArchiveGroups).map((item) => {
      const row = asRecord(item, 'shadowReport.willArchiveGroups');
      return {
        schoolId: strOrEmpty(row.schoolId),
        groupId: strOrEmpty(row.groupId),
        sourceKind: row.sourceKind === 'cohort' ? 'cohort' : 'group',
        sourceId: strOrEmpty(row.sourceId),
        name: strOrEmpty(row.name),
      };
    }),
    ...(counts ? { counts } : {}),
    truncated: r.truncated === true,
    sampleLimit,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAdminClassSigninPayload(raw: unknown): AdminClassSigninPayload {
  const root = asRecord(raw, 'classsignin');
  const rawConfig = asRecord(root.config ?? {}, 'config');
  const rawSummary = asRecord(root.summary ?? {}, 'summary');
  const rawSyncState = typeof root.syncState === 'object' && root.syncState !== null && !Array.isArray(root.syncState)
    ? (root.syncState as Record<string, unknown>)
    : null;

  const candidateUserMap: Record<string, CandidateUserView> = {};
  if (typeof root.candidateUserMap === 'object' && root.candidateUserMap !== null && !Array.isArray(root.candidateUserMap)) {
    for (const [key, val] of Object.entries(root.candidateUserMap)) {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) continue;
      const u = val as Record<string, unknown>;
      candidateUserMap[key] = {
        _id: numOrZero(u._id),
        uname: typeof u.uname === 'string' ? u.uname : undefined,
        studentId: typeof u.studentId === 'string' ? u.studentId : undefined,
        realName: typeof u.realName === 'string' ? u.realName : undefined,
      };
    }
  }

  const primaryShadowSource = isPlainObject(root.shadowReport)
    ? root.shadowReport
    : isPlainObject(rawSummary.shadowReport)
      ? rawSummary.shadowReport
      : rawSyncState && isPlainObject(rawSyncState.shadowReport)
        ? rawSyncState.shadowReport
        : null;
  const parsedShadow = primaryShadowSource ? parseShadowReport(primaryShadowSource) : null;

  return {
    config: {
      mode: parseMode(rawConfig.mode),
      pushEnabled: boolOrFalse(rawConfig.pushEnabled),
      baseUrl: strOrEmpty(rawConfig.baseUrl),
      hasPullToken: boolOrFalse(rawConfig.hasPullToken),
      hasPushToken: boolOrFalse(rawConfig.hasPushToken),
      sourceInstanceId: strOrEmpty(rawConfig.sourceInstanceId),
      epoch: strOrEmpty(rawConfig.epoch),
      tlsSpkiSha256: strOrEmpty(rawConfig.tlsSpkiSha256),
      pollIntervalSeconds: numOrZero(rawConfig.pollIntervalSeconds) || 60,
    },
    summary: {
      mode: parseMode(rawSummary.mode ?? rawConfig.mode),
      pushEnabled: boolOrFalse(rawSummary.pushEnabled ?? rawConfig.pushEnabled),
      configured: boolOrFalse(rawSummary.configured),
      sourceInstanceId: strOrNull(rawSummary.sourceInstanceId),
      epoch: strOrNull(rawSummary.epoch),
      lastPulledAt: strOrNull(rawSummary.lastPulledAt),
      lastFullyAppliedAt: strOrNull(rawSummary.lastFullyAppliedAt),
      lastPushedAt: strOrNull(rawSummary.lastPushedAt),
      consecutiveFailures: numOrZero(rawSummary.consecutiveFailures),
      healthy: rawSummary.healthy !== false,
      lastError: parseSyncError(rawSummary.lastError),
      mappedSchoolCount: numOrZero(rawSummary.mappedSchoolCount),
      enabledSchoolCount: numOrZero(rawSummary.enabledSchoolCount),
      openConflictCount: numOrZero(rawSummary.openConflictCount),
      syncedStudentCount: numOrZero(rawSummary.syncedStudentCount),
      syncedGroupCount: numOrZero(rawSummary.syncedGroupCount),
      pendingPushGroupCount: numOrZero(rawSummary.pendingPushGroupCount),
      failedPushGroupCount: numOrZero(rawSummary.failedPushGroupCount),
      shadowReport: isPlainObject(rawSummary.shadowReport) ? parsedShadow : null,
    },
    syncRunning: boolOrFalse(root.syncRunning),
    schools: asArray(root.schools).map((item) => {
      const row = asRecord(item, 'schools');
      return { _id: strOrEmpty(row._id), name: strOrEmpty(row.name) };
    }),
    mappings: asArray(root.mappings).map((item) => {
      const row = asRecord(item, 'mappings');
      return {
        _id: strOrEmpty(row._id),
        sourceInstanceId: strOrEmpty(row.sourceInstanceId),
        sourceSchoolId: strOrEmpty(row.sourceSchoolId),
        sourceSchoolName: strOrEmpty(row.sourceSchoolName),
        localSchoolId: strOrEmpty(row.localSchoolId),
        localSchoolName: strOrNull(row.localSchoolName),
        enabled: boolOrFalse(row.enabled),
      };
    }),
    conflicts: asArray(root.conflicts).map((item) => {
      const row = asRecord(item, 'conflicts');
      return {
        _id: strOrEmpty(row._id),
        sourceInstanceId: strOrEmpty(row.sourceInstanceId),
        sourceSchoolId: strOrEmpty(row.sourceSchoolId),
        localSchoolId: strOrEmpty(row.localSchoolId),
        localSchoolName: strOrNull(row.localSchoolName),
        sourceStudentId: strOrEmpty(row.sourceStudentId),
        sourceStudentNumber: strOrEmpty(row.sourceStudentNumber),
        sourceRealName: strOrEmpty(row.sourceRealName),
        kind: parseConflictKind(row.kind),
        reason: strOrEmpty(row.reason),
        status: parseConflictStatus(row.status),
        existingStudentRecordId: strOrNull(row.existingStudentRecordId),
        existingStudentId: strOrNull(row.existingStudentId),
        existingRealName: strOrNull(row.existingRealName),
        existingBoundUserId: numOrNull(row.existingBoundUserId),
        candidateUserIds: asArray(row.candidateUserIds).filter((uid): uid is number => typeof uid === 'number'),
        resolvedAction: strOrNull(row.resolvedAction),
        resolvedBy: numOrNull(row.resolvedBy),
        resolvedAt: strOrNull(row.resolvedAt),
        createdAt: strOrNull(row.createdAt),
      };
    }),
    conflictTotal: numOrZero(root.conflictTotal),
    conflictPage: Math.max(1, numOrZero(root.conflictPage) || 1),
    conflictPageSize: Math.max(1, numOrZero(root.conflictPageSize) || 30),
    conflictStatus: parseConflictFilterStatus(root.conflictStatus),
    conflictSchoolId: strOrNull(root.conflictSchoolId),
    candidateUserMap,
    syncState: rawSyncState
      ? {
          cursor: strOrNull(rawSyncState.cursor),
          highWatermark: strOrNull(rawSyncState.highWatermark),
          lastPulledAt: strOrNull(rawSyncState.lastPulledAt),
          lastFullyAppliedAt: strOrNull(rawSyncState.lastFullyAppliedAt),
          lastPushedAt: strOrNull(rawSyncState.lastPushedAt),
          consecutiveFailures: numOrZero(rawSyncState.consecutiveFailures),
          lastError: parseSyncError(rawSyncState.lastError),
          shadowReport: isPlainObject(rawSyncState.shadowReport) ? parsedShadow : null,
        }
      : null,
    shadowReport: parsedShadow,
    tombstones: asArray(root.tombstones).map((item) => {
      const row = asRecord(item, 'tombstones');
      const status = row.status === 'synced' || row.status === 'failed' ? row.status : 'pending';
      return {
        _id: strOrEmpty(row._id),
        schoolId: strOrEmpty(row.schoolId),
        externalGroupId: strOrEmpty(row.externalGroupId),
        name: strOrEmpty(row.name),
        revision: numOrZero(row.revision),
        lastSyncedRevision: numOrZero(row.lastSyncedRevision),
        status,
        lastError: strOrNull(row.lastError),
      };
    }),
  };
}

const MODE_LABELS: Record<ClassSigninMode, { label: string; tone: 'neutral' | 'warning' | 'success' }> = {
  disabled: { label: '已停用 (disabled)', tone: 'neutral' },
  shadow: { label: 'Shadow 演练', tone: 'warning' },
  enabled: { label: '已启用 (enabled)', tone: 'success' },
};

const CONFLICT_KIND_LABELS: Record<ConflictKind, string> = {
  ambiguous_oj_users: '多个同名同号 OJ 账号',
  oj_user_already_bound: 'OJ 账号已绑定他人',
  name_mismatch_bound: '已绑定姓名不一致',
  student_id_collision: '学号冲突',
  invalid_student_fields: '字段校验失败',
};

const ACTION_PATH = '/admin/userbind/classsignin';

function actionPath(): string {
  return domainPath(ACTION_PATH);
}

function conflictFilterUrl(status: ConflictFilterStatus, schoolId: string | null): string {
  const params = new URLSearchParams();
  if (status !== 'all') params.set('status', status);
  if (schoolId) params.set('schoolId', schoolId);
  const query = params.toString();
  return domainPath(query ? `${ACTION_PATH}?${query}` : ACTION_PATH);
}

function ConflictStatusBadge({ status }: { status: ConflictStatus }) {
  if (status === 'open') return <Badge tone="warning" size="sm">待处理</Badge>;
  if (status === 'resolved') return <Badge tone="success" size="sm">已解决</Badge>;
  return <Badge variant="outline" size="sm">已忽略</Badge>;
}

function ShadowReportCardView({ report }: { report: ShadowReportView }) {
  const createStudentCount = report.counts?.willCreateStudents ?? report.willCreateStudents.length;
  const autoBindCount = report.counts?.willAutoBind ?? report.willAutoBind.length;
  const updateProfileCount = report.counts?.willUpdateProfiles ?? report.willUpdateProfiles.length;
  const upsertGroupCount = report.counts?.willUpsertGroups ?? report.willUpsertGroups.length;
  const archiveGroupCount = report.counts?.willArchiveGroups ?? report.willArchiveGroups.length;
  const conflictCount = report.counts?.conflicts ?? report.conflicts.length;

  return (
    <Panel
      title="Shadow 预览对账报告"
      description={(
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>生成时间：<DateTime value={report.generatedAt} /></span>
          <span>学校数：{report.schoolCount}</span>
          <span>未匹配存量学生：{report.unmatchedLegacyCount}</span>
        </span>
      )}
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="将新建学生" value={createStudentCount} />
          <Stat label="将自动绑定" value={autoBindCount} />
          <Stat label="将更新档案" value={updateProfileCount} />
          <Stat label="将同步只读组" value={upsertGroupCount} />
          <Stat label="将归档只读组" value={archiveGroupCount} />
          <Stat label="潜在冲突" value={conflictCount} />
        </div>

        {report.truncated ? (
          <Alert tone="warning" title="样本明细已截断">
            {report.sampleLimit
              ? `上方汇总指标为全量计数；下方各类明细仅展示前 ${report.sampleLimit} 条样本。`
              : '上方汇总指标为全量计数；下方各类明细仅展示部分样本。'}
          </Alert>
        ) : null}

        {report.conflicts.length > 0 ? (
          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-danger-fg">
              {conflictCount > report.conflicts.length
                ? `预览冲突明细 (仅展示前 ${report.conflicts.length} / 共 ${conflictCount} 条)`
                : `预览冲突明细 (${conflictCount})`}
            </h4>
            <ScrollArea viewportLayout="block" className="max-h-60 rounded-md border border-line">
              <Table aria-label="Shadow 预览冲突">
                <TableHeader>
                  <TableRow>
                    <TableHead>类型</TableHead>
                    <TableHead>学号</TableHead>
                    <TableHead>姓名</TableHead>
                    <TableHead>说明</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.conflicts.map((item, idx) => (
                    <TableRow key={`${item.sourceStudentId}:${idx}`}>
                      <TableCell>
                        <Badge tone="warning" size="sm">{CONFLICT_KIND_LABELS[item.kind]}</Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{item.studentId}</TableCell>
                      <TableCell>{item.realName}</TableCell>
                      <TableCell className="text-xs text-fg-muted">{item.reason}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollArea>
          </div>
        ) : null}

        {report.willUpdateProfiles.length > 0 ? (
          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-fg">
              {updateProfileCount > report.willUpdateProfiles.length
                ? `档案变更预览 (仅展示前 ${report.willUpdateProfiles.length} / 共 ${updateProfileCount} 条)`
                : `档案变更预览 (${updateProfileCount})`}
            </h4>
            <ScrollArea viewportLayout="block" className="max-h-56 rounded-md border border-line">
              <Table aria-label="Shadow 档案变更预览">
                <TableHeader>
                  <TableRow>
                    <TableHead>原学号 / 姓名</TableHead>
                    <TableHead>新学号 / 姓名</TableHead>
                    <TableHead>绑定 UID</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.willUpdateProfiles.map((item) => (
                    <TableRow key={item.studentRecordId}>
                      <TableCell className="text-xs">{item.fromStudentId} · {item.fromRealName}</TableCell>
                      <TableCell className="text-xs font-medium">{item.toStudentId} · {item.toRealName}</TableCell>
                      <TableCell className="font-mono text-xs">{item.boundUserId ?? '未绑定'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollArea>
          </div>
        ) : null}

        {report.willUpsertGroups.length > 0 ? (
          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-fg">
              {upsertGroupCount > report.willUpsertGroups.length
                ? `只读用户组同步预览 (仅展示前 ${report.willUpsertGroups.length} / 共 ${upsertGroupCount} 条)`
                : `只读用户组同步预览 (${upsertGroupCount})`}
            </h4>
            <ScrollArea viewportLayout="block" className="max-h-56 rounded-md border border-line">
              <Table aria-label="Shadow 只读组预览">
                <TableHeader>
                  <TableRow>
                    <TableHead>动作</TableHead>
                    <TableHead>组名</TableHead>
                    <TableHead>课程 / 学期</TableHead>
                    <TableHead>人数</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.willUpsertGroups.map((g) => (
                    <TableRow key={`${g.sourceKind}:${g.sourceId}`}>
                      <TableCell>
                        <Badge tone={g.action === 'create' ? 'info' : 'neutral'} size="sm">
                          {g.action === 'create' ? '新建' : '更新'}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-medium">{g.name}</TableCell>
                      <TableCell className="text-xs text-fg-subtle">
                        {[g.courseName, g.semester].filter(Boolean).join(' · ') || '普通班级/组'}
                      </TableCell>
                      <TableCell className="tabular">{g.memberCount}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollArea>
          </div>
        ) : null}

        {report.willCreateStudents.length > 0 || report.willAutoBind.length > 0 || report.willArchiveGroups.length > 0 ? (
          <div className="flex flex-wrap gap-4 text-xs text-fg-muted">
            {report.willCreateStudents.length > 0 ? (
              <span>新增学生示例：{report.willCreateStudents.slice(0, 5).map((s) => `${s.studentId} ${s.realName}`).join('、')}{createStudentCount > 5 ? '…' : ''}</span>
            ) : null}
            {report.willAutoBind.length > 0 ? (
              <span>自动绑定示例：{report.willAutoBind.slice(0, 5).map((s) => `${s.studentId}→UID ${s.uid}`).join('、')}{autoBindCount > 5 ? '…' : ''}</span>
            ) : null}
            {report.willArchiveGroups.length > 0 ? (
              <span>将归档组：{report.willArchiveGroups.map((g) => g.name).join('、')}{archiveGroupCount > report.willArchiveGroups.length ? '…' : ''}</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

const ShadowReportCard = memo(ShadowReportCardView);

export function AdminUserbindClasssigninPage() {
  const raw: unknown = useBootstrap().page.data;
  const data = useMemo(() => readAdminClassSigninPayload(raw), [raw]);
  const { config, summary, syncState, shadowReport } = data;
  const [mode, setMode] = useState<ClassSigninMode>(config.mode);
  const [pushEnabled, setPushEnabled] = useState<boolean>(config.pushEnabled);
  const [mappingLocalSchoolId, setMappingLocalSchoolId] = useState<string>(data.schools[0]?._id ?? '');
  const [mappingEnabled, setMappingEnabled] = useState<boolean>(true);
  const modeInfo = MODE_LABELS[summary.mode];
  const lastError = summary.lastError ?? syncState?.lastError ?? null;
  const conflictPageCount = Math.max(1, Math.ceil(data.conflictTotal / data.conflictPageSize));
  const conflictBaseUrl = conflictFilterUrl(data.conflictStatus, data.conflictSchoolId);

  return (
    <ModuleWorkspace
      {...USERBIND_WORKSPACE_PROPS}
      title={(
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>签到同步</span>
          <Badge tone={modeInfo.tone} size="sm">{modeInfo.label}</Badge>
          {data.syncRunning ? <Badge tone="info" dot size="sm">同步运行中</Badge> : null}
        </span>
      )}
      description="配置 ClassSignin 与 OJ 的双向同步、学校 1 对 1 映射、Shadow 预览对账及冲突人工裁决。"
      actions={(
        <div className="flex flex-wrap items-center gap-2">
          <form method="post" action={actionPath()}>
            <input type="hidden" name="operation" value="syncNow" />
            <input type="hidden" name="forceFullSnapshot" value="false" />
            <Button type="submit" variant="secondary" disabled={config.mode === 'disabled' || data.syncRunning}>
              <RefreshCw className="size-3.5" />
              立即同步
            </Button>
          </form>
          <form method="post" action={actionPath()}>
            <input type="hidden" name="operation" value="syncNow" />
            <input type="hidden" name="forceFullSnapshot" value="true" />
            <Button type="submit" variant="ghost" size="sm" disabled={config.mode === 'disabled' || data.syncRunning}>
              全量重建拉取
            </Button>
          </form>
          <form method="post" action={actionPath()}>
            <input type="hidden" name="operation" value="pushNow" />
            <Button type="submit" variant="secondary" disabled={config.mode !== 'enabled' || !config.pushEnabled}>
              <Send className="size-3.5" />
              立即推送本地组
            </Button>
          </form>
        </div>
      )}
    >
      {lastError ? (
        <Alert
          tone="danger"
          title={`最近同步异常（${lastError.stage || 'sync'} · ${lastError.code || 'unknown'}）`}
        >
          <p>{lastError.message}</p>
          <p className="mt-1 text-xs">
            发生时间：<DateTime value={lastError.at} /> · 连续失败 {summary.consecutiveFailures} 次
            {lastError.retryable ? ' · 可重试' : ''}
          </p>
        </Alert>
      ) : null}

      <Panel
        title="同步健康状态"
        actions={summary.healthy ? (
          <Badge tone="success" size="sm">
            <CheckCircle2 className="size-3" />
            健康
          </Badge>
        ) : (
          <Badge tone="danger" size="sm">
            <AlertCircle className="size-3" />
            需要关注
          </Badge>
        )}
      >
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <Stat label="已启用学校映射" value={`${summary.enabledSchoolCount} / ${summary.mappedSchoolCount}`} />
            <Stat label="已同步学生" value={summary.syncedStudentCount} />
            <Stat label="来自签到只读组" value={summary.syncedGroupCount} />
            <Stat label="待处理冲突" value={summary.openConflictCount} />
            <Stat label="待推 / 失败本地组" value={`${summary.pendingPushGroupCount} / ${summary.failedPushGroupCount}`} />
          </div>
          <DescriptionList
            columns={2}
            items={[
              { term: '配置完整性', detail: summary.configured ? '已配置地址与 Pull 凭据' : '未完成基础地址或 Pull 凭据配置' },
              { term: '最近拉取时间', detail: <DateTime value={summary.lastPulledAt} /> },
              { term: '最近成功落地', detail: <DateTime value={summary.lastFullyAppliedAt} /> },
              { term: '最近推送时间', detail: <DateTime value={summary.lastPushedAt} /> },
              { term: '连续失败次数', detail: summary.consecutiveFailures },
              { term: '增量游标', detail: syncState?.cursor || '—' },
            ]}
          />
          {data.tombstones.length > 0 ? (
            <div className="space-y-2 border-t border-line-subtle pt-3">
              <p className="text-xs font-medium text-fg-subtle">待归档推送墓碑 ({data.tombstones.length})</p>
              <Table aria-label="推送墓碑">
                <TableHeader>
                  <TableRow>
                    <TableHead>组名</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>版本</TableHead>
                    <TableHead>说明</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.tombstones.map((t) => (
                    <TableRow key={t._id}>
                      <TableCell>{t.name}</TableCell>
                      <TableCell>
                        <Badge tone={t.status === 'failed' ? 'danger' : 'warning'} size="sm">
                          {t.status === 'failed' ? '失败' : '待同步'}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{t.revision}</TableCell>
                      <TableCell className="text-xs text-fg-muted">{t.lastError || '等待推送删组归档'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}
        </div>
      </Panel>

      <Panel title="连接与同步设置" description="默认停用（disabled）。建议先使用 shadow 演练模式核对对账报告后再切换到 enabled。">
        <form method="post" action={actionPath()} className="space-y-5">
          <input type="hidden" name="operation" value="saveConfig" />
          <input type="hidden" name="pushEnabled" value={pushEnabled ? 'true' : 'false'} />
          <FormSection>
            <FormRow columns={2}>
              <FormField label="同步模式" htmlFor="classsignin-mode">
                <SimpleSelect
                  id="classsignin-mode"
                  name="mode"
                  value={mode}
                  onValueChange={(val) => setMode(parseMode(val))}
                  options={[
                    { value: 'disabled', label: 'disabled · 停用（不联网、不改既有流程）' },
                    { value: 'shadow', label: 'shadow · 影子演练（仅拉取生成预览对账）' },
                    { value: 'enabled', label: 'enabled · 正式启用（同步名册与只读组）' },
                  ]}
                />
              </FormField>
              <FormField label="本地组双向推送" htmlFor="classsignin-push-enabled" hint="开启后可将学校组与勾选同步的老师组推送到签到系统">
                <div className="flex h-9 items-center gap-2.5">
                  <Switch
                    id="classsignin-push-enabled"
                    checked={pushEnabled}
                    onCheckedChange={setPushEnabled}
                    aria-label="开启本地组推送到签到系统"
                  />
                  <span className="text-sm text-fg">{pushEnabled ? '已开启推送' : '未开启推送'}</span>
                </div>
              </FormField>
            </FormRow>
            <FormRow columns={2}>
              <FormField label="签到系统基础地址 (baseUrl)" htmlFor="classsignin-base-url">
                <Input
                  id="classsignin-base-url"
                  name="baseUrl"
                  defaultValue={config.baseUrl}
                  placeholder="https://signin.example.edu.cn"
                />
              </FormField>
              <FormField label="后台轮询间隔（秒）" htmlFor="classsignin-poll" hint="范围 10–3600 秒">
                <Input
                  id="classsignin-poll"
                  name="pollIntervalSeconds"
                  type="number"
                  min={10}
                  max={3600}
                  defaultValue={String(config.pollIntervalSeconds)}
                />
              </FormField>
            </FormRow>
            <FormRow columns={2}>
              <FormField label="签到实例 UUID (sourceInstanceId)" htmlFor="classsignin-instance-id" optional>
                <Input
                  id="classsignin-instance-id"
                  name="sourceInstanceId"
                  defaultValue={config.sourceInstanceId}
                  placeholder="UUID，如 11111111-1111-4111-8111-111111111111"
                  className="font-mono"
                />
              </FormField>
              <FormField label="签到纪元 UUID (epoch)" htmlFor="classsignin-epoch" optional>
                <Input
                  id="classsignin-epoch"
                  name="epoch"
                  defaultValue={config.epoch}
                  placeholder="UUID（可选校验）"
                  className="font-mono"
                />
              </FormField>
            </FormRow>
            <FormField label="TLS SPKI SHA-256 指纹" htmlFor="classsignin-spki" optional hint="内网 HTTPS 证书公钥固定校验（可留空）">
              <Input
                id="classsignin-spki"
                name="tlsSpkiSha256"
                defaultValue={config.tlsSpkiSha256}
                placeholder="Base64 或 SHA-256 指纹"
                className="font-mono"
              />
            </FormField>
            <FormRow columns={2}>
              <FormField
                label={(
                  <span className="inline-flex items-center gap-2">
                    <span>Pull Bearer Token</span>
                    <Badge tone={config.hasPullToken ? 'success' : 'neutral'} variant={config.hasPullToken ? 'soft' : 'outline'} size="sm">
                      {config.hasPullToken ? '已配置' : '未配置'}
                    </Badge>
                  </span>
                )}
                htmlFor="classsignin-pull-token"
              >
                <div className="space-y-2">
                  <Input
                    id="classsignin-pull-token"
                    name="pullToken"
                    type="password"
                    autoComplete="new-password"
                    placeholder={config.hasPullToken ? '已保存，留空则保持不变' : '输入拉取 Bearer Token'}
                  />
                  {config.hasPullToken ? (
                    <Checkbox name="clearPullToken" value="true" label="清除已存 Pull Token" />
                  ) : null}
                </div>
              </FormField>
              <FormField
                label={(
                  <span className="inline-flex items-center gap-2">
                    <span>Push Bearer Token</span>
                    <Badge tone={config.hasPushToken ? 'success' : 'neutral'} variant={config.hasPushToken ? 'soft' : 'outline'} size="sm">
                      {config.hasPushToken ? '已配置' : '未配置'}
                    </Badge>
                  </span>
                )}
                htmlFor="classsignin-push-token"
              >
                <div className="space-y-2">
                  <Input
                    id="classsignin-push-token"
                    name="pushToken"
                    type="password"
                    autoComplete="new-password"
                    placeholder={config.hasPushToken ? '已保存，留空则保持不变' : '输入推送 Bearer Token'}
                  />
                  {config.hasPushToken ? (
                    <Checkbox name="clearPushToken" value="true" label="清除已存 Push Token" />
                  ) : null}
                </div>
              </FormField>
            </FormRow>
          </FormSection>
          <div className="flex justify-end">
            <Button type="submit" variant="primary">保存同步配置</Button>
          </div>
        </form>
      </Panel>

      <Panel title="学校 1 对 1 映射" description="只有启用映射且处于 enabled 模式的学校才会锁定手工名册并执行双向同步。">
        <div className="space-y-5">
          <form method="post" action={actionPath()} className="space-y-4 rounded-md border border-line bg-surface-sunken p-4">
            <input type="hidden" name="operation" value="upsertMapping" />
            <input type="hidden" name="enabled" value={mappingEnabled ? 'true' : 'false'} />
            <FormRow columns={2}>
              <FormField label="OJ 学校" required htmlFor="mapping-local-school">
                <SimpleSelect
                  id="mapping-local-school"
                  name="localSchoolId"
                  required
                  value={mappingLocalSchoolId}
                  onValueChange={setMappingLocalSchoolId}
                  placeholder="选择 OJ 学校"
                  options={[{ value: '', label: '选择 OJ 学校' }, ...data.schools.map((s) => ({ value: s._id, label: s.name }))]}
                />
              </FormField>
              <FormField label="签到学校 UUID (sourceSchoolId)" required htmlFor="mapping-source-school-id">
                <Input
                  id="mapping-source-school-id"
                  name="sourceSchoolId"
                  required
                  placeholder="签到系统中的学校 UUID"
                  className="font-mono"
                />
              </FormField>
            </FormRow>
            <FormRow columns={2}>
              <FormField label="签到学校名称" optional htmlFor="mapping-source-school-name">
                <Input id="mapping-source-school-name" name="sourceSchoolName" placeholder="便于核对的学校名称" />
              </FormField>
              <FormField label="签到实例 UUID" optional htmlFor="mapping-source-instance-id" hint="留空则使用全局 sourceInstanceId">
                <Input
                  id="mapping-source-instance-id"
                  name="sourceInstanceId"
                  defaultValue={config.sourceInstanceId}
                  placeholder="UUID（可选）"
                  className="font-mono"
                />
              </FormField>
            </FormRow>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm">
                <Switch
                  id="mapping-enabled-switch"
                  checked={mappingEnabled}
                  onCheckedChange={setMappingEnabled}
                  aria-label="映射启用状态"
                />
                <label htmlFor="mapping-enabled-switch">立即启用该映射</label>
              </div>
              <Button type="submit" variant="secondary" disabled={!mappingLocalSchoolId}>
                添加 / 更新学校映射
              </Button>
            </div>
          </form>

          <Table aria-label="学校映射列表">
            <TableHeader>
              <TableRow>
                <TableHead>OJ 学校</TableHead>
                <TableHead>签到学校</TableHead>
                <TableHead>实例 UUID</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="w-44">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.mappings.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-6 text-center text-sm text-fg-muted">
                    还没有配置学校映射。
                  </TableCell>
                </TableRow>
              ) : (
                data.mappings.map((m) => (
                  <TableRow key={m._id}>
                    <TableCell className="font-medium">{m.localSchoolName || m.localSchoolId}</TableCell>
                    <TableCell>
                      <div className="space-y-0.5">
                        {m.sourceSchoolName ? <div className="text-sm">{m.sourceSchoolName}</div> : null}
                        <div className="font-mono text-xs text-fg-subtle">{m.sourceSchoolId}</div>
                      </div>
                    </TableCell>
                    <TableCell className="font-mono text-xs text-fg-subtle">{m.sourceInstanceId}</TableCell>
                    <TableCell>
                      {m.enabled ? <Badge tone="success" size="sm">已启用</Badge> : <Badge variant="outline" size="sm">已停用</Badge>}
                    </TableCell>
                    <TableCell>
                      <TableActions>
                        <TableAction
                          formAction={actionPath()}
                          hidden={{ operation: 'toggleMapping', mappingId: m._id, enabled: m.enabled ? 'false' : 'true' }}
                        >
                          {m.enabled ? '停用' : '启用'}
                        </TableAction>
                        <TableAction
                          formAction={actionPath()}
                          variant="destructive"
                          icon={Trash2}
                          confirm={`确认删除学校映射「${m.localSchoolName || m.localSchoolId}」？`}
                          hidden={{ operation: 'deleteMapping', mappingId: m._id }}
                        >
                          删除
                        </TableAction>
                      </TableActions>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </Panel>

      {shadowReport ? <ShadowReportCard report={shadowReport} /> : null}

      <Panel
        title={`学生冲突处理队列 (${data.conflictTotal})`}
        description="当同一学号/姓名匹配到多个账号、姓名与已绑定记录不一致或出现学号冲突时，需人工裁决后才会完成绑定。"
      >
        <div className="space-y-4">
          <div className="min-w-0 max-w-full overflow-x-auto">
            <MiniTabs
              value={data.conflictStatus}
              items={[
                { value: 'all', label: '全部', href: conflictFilterUrl('all', data.conflictSchoolId) },
                { value: 'open', label: '待处理', href: conflictFilterUrl('open', data.conflictSchoolId) },
                { value: 'resolved', label: '已解决', href: conflictFilterUrl('resolved', data.conflictSchoolId) },
                { value: 'dismissed', label: '已忽略', href: conflictFilterUrl('dismissed', data.conflictSchoolId) },
              ]}
            />
          </div>

          {data.conflicts.length === 0 ? (
            <p className="py-6 text-center text-sm text-fg-muted">当前筛选下没有学生同步冲突。</p>
          ) : (
            <div className="space-y-3">
              {data.conflicts.map((c) => (
                <div key={c._id} className="space-y-3 rounded-md border border-line bg-surface-sunken p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone="warning" size="sm">{CONFLICT_KIND_LABELS[c.kind]}</Badge>
                        <ConflictStatusBadge status={c.status} />
                        <span className="font-mono text-sm font-semibold">{c.sourceStudentNumber}</span>
                        <span className="text-sm font-medium">{c.sourceRealName}</span>
                        <span className="text-xs text-fg-subtle">{c.localSchoolName || c.localSchoolId}</span>
                      </div>
                      <p className="text-sm text-fg-muted">{c.reason}</p>
                      {(c.existingStudentId || c.existingRealName || c.existingBoundUserId) ? (
                        <p className="text-xs text-fg-subtle">
                          OJ 现有记录：{c.existingStudentId || '—'} · {c.existingRealName || '—'}
                          {c.existingBoundUserId ? ` · 已绑定 UID ${c.existingBoundUserId}` : ' · 未绑定'}
                        </p>
                      ) : null}
                    </div>
                    <span className="text-xs text-fg-subtle">
                      <DateTime value={c.createdAt} />
                    </span>
                  </div>

                  {c.status === 'open' ? (() => {
                    const canBindUid =
                      c.existingBoundUserId == null &&
                      c.kind !== 'name_mismatch_bound' &&
                      c.kind !== 'invalid_student_fields' &&
                      c.kind !== 'student_id_collision';
                    const canAcceptClasssignin =
                      c.kind !== 'invalid_student_fields' &&
                      Boolean(c.existingStudentRecordId || c.kind === 'name_mismatch_bound' || c.kind === 'student_id_collision');
                    const canKeepUnbound =
                      c.existingBoundUserId == null &&
                      c.kind !== 'name_mismatch_bound' &&
                      c.kind !== 'invalid_student_fields' &&
                      c.kind !== 'student_id_collision';
                    return (
                    <div className="space-y-2 border-t border-line-subtle pt-3">
                      {canBindUid && c.candidateUserIds.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-fg-subtle">候选账号：</span>
                          {c.candidateUserIds.map((uid) => {
                            const userInfo = data.candidateUserMap[String(uid)];
                            const detail = userInfo?.uname ? `${userInfo.uname} (UID ${uid})` : `UID ${uid}`;
                            return (
                              <form key={uid} method="post" action={actionPath()} className="inline-block">
                                <input type="hidden" name="operation" value="resolveConflict" />
                                <input type="hidden" name="conflictId" value={c._id} />
                                <input type="hidden" name="action" value="bind_uid" />
                                <input type="hidden" name="targetUid" value={String(uid)} />
                                <Button type="submit" variant="primary" size="sm">
                                  绑定到 {detail}
                                </Button>
                              </form>
                            );
                          })}
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-2">
                        {canBindUid ? (
                          <form method="post" action={actionPath()} className="flex flex-wrap items-center gap-2">
                            <input type="hidden" name="operation" value="resolveConflict" />
                            <input type="hidden" name="conflictId" value={c._id} />
                            <input type="hidden" name="action" value="bind_uid" />
                            <Input
                              name="targetUid"
                              type="number"
                              min={2}
                              required
                              placeholder="指定 OJ UID"
                              aria-label={`为 ${c.sourceStudentNumber} 指定 UID`}
                              className="w-36"
                            />
                            <Button type="submit" variant="secondary" size="sm">
                              指定 UID 绑定
                            </Button>
                          </form>
                        ) : null}

                        {canAcceptClasssignin ? (
                          <form method="post" action={actionPath()} className="inline-block">
                            <input type="hidden" name="operation" value="resolveConflict" />
                            <input type="hidden" name="conflictId" value={c._id} />
                            <input type="hidden" name="action" value="accept_classsignin" />
                            <Button type="submit" variant="secondary" size="sm">
                              采用签到资料
                            </Button>
                          </form>
                        ) : null}

                        {canKeepUnbound ? (
                          <form method="post" action={actionPath()} className="inline-block">
                            <input type="hidden" name="operation" value="resolveConflict" />
                            <input type="hidden" name="conflictId" value={c._id} />
                            <input type="hidden" name="action" value="keep_unbound" />
                            <Button type="submit" variant="secondary" size="sm">
                              暂保持未绑定
                            </Button>
                          </form>
                        ) : null}

                        <form method="post" action={actionPath()} className="inline-block">
                          <input type="hidden" name="operation" value="resolveConflict" />
                          <input type="hidden" name="conflictId" value={c._id} />
                          <input type="hidden" name="action" value="keep_local" />
                          <Button type="submit" variant="ghost" size="sm">
                            保留本地记录
                          </Button>
                        </form>

                        <form method="post" action={actionPath()} className="inline-block">
                          <input type="hidden" name="operation" value="resolveConflict" />
                          <input type="hidden" name="conflictId" value={c._id} />
                          <input type="hidden" name="action" value="dismiss" />
                          <Button type="submit" variant="danger-soft" size="sm">
                            忽略
                          </Button>
                        </form>
                      </div>
                    </div>
                    );
                  })() : (
                    <div className="flex flex-wrap items-center gap-3 border-t border-line-subtle pt-2 text-xs text-fg-subtle">
                      <span>处理结果：{c.resolvedAction || '—'}</span>
                      {c.resolvedBy ? <span>处理人 UID {c.resolvedBy}</span> : null}
                      {c.resolvedAt ? <span>处理时间：<DateTime value={c.resolvedAt} /></span> : null}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {conflictPageCount > 1 ? (
            <div className="overflow-x-auto pt-2">
              <Pagination current={data.conflictPage} total={conflictPageCount} baseUrl={conflictBaseUrl} />
            </div>
          ) : null}
        </div>
      </Panel>
    </ModuleWorkspace>
  );
}
