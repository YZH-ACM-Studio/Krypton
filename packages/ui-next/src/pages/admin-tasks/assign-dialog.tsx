/**
 * Multi-source task participant assignment workspace (TASK.1 / Q38 / A74 / A76 / X07).
 *
 * Combines student search + batch checkboxes, multi-group selection, multi-school
 * selection, and manual single/batch UID entry, runs a server-side read-only
 * deduplication & capacity preview (`POST /admin/tasks/:tid/assign-preview`),
 * and commits atomically with `previewFingerprint` conflict verification.
 *
 * Keeps a clean `renderConfirmAddon` slot inside the confirmation section so
 * TASK.2 can attach the optional "同时创建用户组" controls without duplicating
 * target selection, deduplication, or capacity verification logic.
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Lock, Plus, RefreshCw, Search, UserCheck, Users, X } from 'lucide-react';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Stat } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField, FormRow } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

export type TaskAssignMode = 'self_or_admin' | 'admin_only';
export type AssignAdmissionMode = 'auto' | 'quota';
export type AssignStatus = 'pending' | 'qualified' | 'admitted' | 'completed' | 'cancelled';

export interface AssignTaskSummary {
  _id: string;
  title: string;
  isActive: boolean;
  assignMode?: TaskAssignMode;
  admissionMode: AssignAdmissionMode;
  quota: number | null;
  maxAssignments: number | null;
  currentAssignments: number;
}

export interface AssignSchoolRef {
  _id: string;
  name: string;
}

export interface AssignGroupRef {
  _id: string;
  schoolId: string;
  name: string;
  archivedAt?: string;
}

export interface TaskAssignSelectionInput {
  uids: Array<number | string>;
  groupIds: string[];
  schoolIds: string[];
}

export type TaskAssignParticipantAction = 'new' | 'upgrade_self_claim' | 'already_admin';

export type TaskAssignSkipReasonCode =
  | 'invalid_uid'
  | 'user_not_found'
  | 'user_inactive'
  | 'user_not_in_domain'
  | 'out_of_scope'
  | 'unbound_student';

export interface TaskAssignStudentSearchItem {
  uid: number;
  uname: string;
  studentId: string;
  realName: string;
  schoolId: string | null;
  schoolName: string | null;
  bound: boolean;
  existingStatus: AssignStatus | null;
  existingCanCancel: boolean | null;
}

export interface TaskAssignPreviewParticipant {
  uid: number;
  uname: string;
  studentId: string;
  realName: string;
  schoolId: string | null;
  schoolName: string | null;
  bound: boolean;
  action: TaskAssignParticipantAction;
  currentStatus: AssignStatus | null;
  sourceCount: number;
}

export interface TaskAssignSkippedSummary {
  code: TaskAssignSkipReasonCode;
  label: string;
  count: number;
}

export interface TaskAssignSkippedItem {
  code: TaskAssignSkipReasonCode;
  label: string;
  uid?: number;
  displayLabel: string;
}

export interface TaskAssignGroupEligibility {
  canCreateGroupPrivilege: boolean;
  allBound: boolean;
  unboundCount: number;
  singleSchool: boolean;
  schoolId: string | null;
  schoolName: string | null;
  schoolCount: number;
  eligible: boolean;
}

export interface TaskAssignPreviewResult {
  taskId: string;
  taskTitle: string;
  taskIsActive: boolean;
  assignMode: TaskAssignMode;
  admissionMode: AssignAdmissionMode;
  admissionQuota: number | null;
  selectedUids: number[];
  selectedCount: number;
  duplicateInputCount: number;
  alreadyAdminCount: number;
  upgradeFromSelfClaimCount: number;
  alreadyParticipatingCount: number;
  newClaimCount: number;
  completedInSelectionCount: number;
  currentAssignments: number;
  maxAssignments: number | null;
  remainingCapacity: number | null;
  projectedAssignments: number;
  remainingAfterAssign: number | null;
  exceedsMaxAssignments: boolean;
  overCapacityBy: number;
  participants: TaskAssignPreviewParticipant[];
  participantsTruncated: boolean;
  skippedTotal: number;
  skippedSummary: TaskAssignSkippedSummary[];
  skippedItems: TaskAssignSkippedItem[];
  skippedItemsTruncated: boolean;
  canCommit: boolean;
  blockingReasons: string[];
  previewFingerprint: string;
  expectedCurrentAssignments: number;
  expectedMaxAssignments: number | null;
  groupEligibility: TaskAssignGroupEligibility;
}

export interface TaskAssignCommitResult {
  success: true;
  taskId: string;
  selectedUids: number[];
  total: number;
  created: number;
  upgraded: number;
  unchanged: number;
  currentAssignments: number;
  maxAssignments: number | null;
  remainingCapacity: number | null;
}

export interface TaskAssignConflictPayload {
  code: 'task_inactive' | 'capacity_exceeded' | 'preview_stale';
  message: string;
  reasons: string[];
}

interface StudentSearchResponse {
  results: TaskAssignStudentSearchItem[];
  scopeRestricted: boolean;
  noSchoolScope: boolean;
}

interface CommitConflictResponse {
  success: false;
  conflict: TaskAssignConflictPayload;
  preview: TaskAssignPreviewResult;
}

const ACTION_BADGE: Record<TaskAssignParticipantAction, { tone: BadgeTone; label: string }> = {
  new: { tone: 'info', label: '新增认领' },
  upgrade_self_claim: { tone: 'warning', label: '自领转分配' },
  already_admin: { tone: 'neutral', label: '已是管理员分配' },
};

const STATUS_BADGE: Record<AssignStatus, { tone: BadgeTone; label: string }> = {
  completed: { tone: 'success', label: '已完成' },
  admitted: { tone: 'violet', label: '已录取' },
  qualified: { tone: 'warning', label: '候选' },
  pending: { tone: 'info', label: '进行中' },
  cancelled: { tone: 'neutral', label: '已取消' },
};

function parseManualUidTokens(raw: string): Array<number | string> {
  const parts = raw
    .split(/[\s,，;；]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.map((token) => {
    if (/^[1-9]\d*$/.test(token)) {
      const parsed = Number(token);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
    return token;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPreviewResult(value: unknown): value is TaskAssignPreviewResult {
  return (
    isRecord(value) &&
    typeof value.previewFingerprint === 'string' &&
    Array.isArray(value.selectedUids) &&
    typeof value.selectedCount === 'number' &&
    typeof value.newClaimCount === 'number'
  );
}

function isCommitConflictResponse(value: unknown): value is CommitConflictResponse {
  return (
    isRecord(value) &&
    value.success === false &&
    isRecord(value.conflict) &&
    typeof value.conflict.message === 'string' &&
    isPreviewResult(value.preview)
  );
}

function isCommitSuccessResponse(value: unknown): value is TaskAssignCommitResult {
  return (
    isRecord(value) &&
    value.success === true &&
    Array.isArray(value.selectedUids) &&
    typeof value.total === 'number' &&
    typeof value.created === 'number'
  );
}

export interface AdminTaskAssignWorkspaceProps {
  task: AssignTaskSummary;
  schools: AssignSchoolRef[];
  userGroups: AssignGroupRef[];
  assignableGroupIds?: string[];
  assignableSchoolIds?: string[];
  canAssignAnyUser?: boolean;
  onCommitted?: (result: TaskAssignCommitResult) => void;
  /** Extension slot inside the confirmation section reserved for TASK.2 ("同时创建用户组"). */
  renderConfirmAddon?: (context: { preview: TaskAssignPreviewResult; selectedUids: number[] }) => ReactNode;
}

export function AdminTaskAssignWorkspace({
  task,
  schools,
  userGroups,
  assignableGroupIds,
  assignableSchoolIds,
  canAssignAnyUser = true,
  onCommitted,
  renderConfirmAddon,
}: AdminTaskAssignWorkspaceProps) {
  const [liveCurrentAssignments, setLiveCurrentAssignments] = useState(task.currentAssignments);
  const [liveMaxAssignments, setLiveMaxAssignments] = useState<number | null>(task.maxAssignments);
  const [liveTaskIsActive, setLiveTaskIsActive] = useState(task.isActive);

  // Student search & checkbox state
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<TaskAssignStudentSearchItem[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [noSchoolScope, setNoSchoolScope] = useState(false);
  const [checkedStudents, setCheckedStudents] = useState<Record<number, TaskAssignStudentSearchItem>>({});
  const searchAbortRef = useRef<AbortController | null>(null);

  // Group, school, manual UID, and note state
  const [groupPickerValue, setGroupPickerValue] = useState('');
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [schoolPickerValue, setSchoolPickerValue] = useState('');
  const [selectedSchoolIds, setSelectedSchoolIds] = useState<string[]>([]);
  const [manualUidsText, setManualUidsText] = useState('');
  const [note, setNote] = useState('');

  // Preview & commit state
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<TaskAssignPreviewResult | null>(null);
  const [previewDirty, setPreviewDirty] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [conflict, setConflict] = useState<TaskAssignConflictPayload | null>(null);
  const [commitSuccess, setCommitSuccess] = useState<TaskAssignCommitResult | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      if (searchAbortRef.current) searchAbortRef.current.abort();
      if (previewAbortRef.current) previewAbortRef.current.abort();
    };
  }, []);

  const schoolNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of schools) map.set(s._id, s.name);
    return map;
  }, [schools]);

  const assignableGroupSet = useMemo(() => (assignableGroupIds ? new Set(assignableGroupIds) : null), [assignableGroupIds]);
  const assignableSchoolSet = useMemo(() => (assignableSchoolIds ? new Set(assignableSchoolIds) : null), [assignableSchoolIds]);

  const selectableGroups = useMemo(() => {
    return userGroups.filter((group) => {
      if (group.archivedAt) return false;
      if (assignableGroupSet && !assignableGroupSet.has(group._id)) return false;
      return true;
    });
  }, [userGroups, assignableGroupSet]);

  const selectableSchools = useMemo(() => {
    return schools.filter((school) => !assignableSchoolSet || assignableSchoolSet.has(school._id));
  }, [schools, assignableSchoolSet]);

  const groupLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of userGroups) {
      const schoolName = schoolNameById.get(group.schoolId);
      const base = schoolName ? `${schoolName} / ${group.name}` : group.name;
      map.set(group._id, group.archivedAt ? `${base}（已归档）` : base);
    }
    return map;
  }, [userGroups, schoolNameById]);

  const checkedStudentList = useMemo(
    () => Object.values(checkedStudents).sort((a, b) => a.uid - b.uid),
    [checkedStudents],
  );
  const manualTokens = useMemo(() => parseManualUidTokens(manualUidsText), [manualUidsText]);

  const currentSelection = useMemo<TaskAssignSelectionInput>(() => {
    const uids: Array<number | string> = [
      ...checkedStudentList.map((student) => student.uid),
      ...manualTokens,
    ];
    return {
      uids,
      groupIds: selectedGroupIds,
      schoolIds: selectedSchoolIds,
    };
  }, [checkedStudentList, manualTokens, selectedGroupIds, selectedSchoolIds]);

  const hasAnySelection =
    checkedStudentList.length > 0 ||
    selectedGroupIds.length > 0 ||
    selectedSchoolIds.length > 0 ||
    manualTokens.length > 0;

  function cancelPendingPreview() {
    previewSeqRef.current += 1;
    if (previewAbortRef.current) {
      previewAbortRef.current.abort();
      previewAbortRef.current = null;
    }
    setPreviewing(false);
  }

  function markSelectionDirty() {
    cancelPendingPreview();
    if (preview) setPreviewDirty(true);
    setConflict(null);
    setCommitSuccess(null);
  }

  async function runStudentSearch() {
    if (searchAbortRef.current) searchAbortRef.current.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setSearching(true);
    setSearchError(null);
    try {
      const qs = new URLSearchParams();
      if (searchQuery.trim()) qs.set('q', searchQuery.trim());
      qs.set('limit', '30');
      const resp = await fetchHydroResponse(
        domainPath(`/admin/tasks/${task._id}/assign/students?${qs.toString()}`),
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        },
        '搜索学生失败，请稍后重试。',
      );
      if (!resp.ok) {
        throw new Error(await readHydroResponseError(resp, '搜索学生失败，请稍后重试。'));
      }
      const data = (await resp.json()) as StudentSearchResponse;
      if (!isRecord(data) || !Array.isArray(data.results)) {
        throw new Error('搜索学生响应格式异常，请稍后重试。');
      }
      setSearchResults(data.results);
      setNoSchoolScope(Boolean(data.noSchoolScope));
      setHasSearched(true);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      setSearchError(error instanceof Error ? error.message : '搜索学生失败，请稍后重试。');
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
        setSearching(false);
      }
    }
  }

  function toggleStudent(item: TaskAssignStudentSearchItem) {
    setCheckedStudents((prev) => {
      const next = { ...prev };
      if (next[item.uid]) delete next[item.uid];
      else next[item.uid] = item;
      return next;
    });
    markSelectionDirty();
  }

  function removeCheckedStudent(uid: number) {
    setCheckedStudents((prev) => {
      const next = { ...prev };
      delete next[uid];
      return next;
    });
    markSelectionDirty();
  }

  const allSearchResultsChecked =
    searchResults.length > 0 && searchResults.every((item) => Boolean(checkedStudents[item.uid]));

  function toggleAllSearchResults() {
    setCheckedStudents((prev) => {
      const next = { ...prev };
      if (allSearchResultsChecked) {
        for (const item of searchResults) delete next[item.uid];
      } else {
        for (const item of searchResults) next[item.uid] = item;
      }
      return next;
    });
    markSelectionDirty();
  }

  function addSelectedGroup() {
    if (!groupPickerValue) return;
    if (!selectedGroupIds.includes(groupPickerValue)) {
      setSelectedGroupIds((prev) => [...prev, groupPickerValue]);
      markSelectionDirty();
    }
    setGroupPickerValue('');
  }

  function removeSelectedGroup(groupId: string) {
    setSelectedGroupIds((prev) => prev.filter((id) => id !== groupId));
    markSelectionDirty();
  }

  function addSelectedSchool() {
    if (!schoolPickerValue) return;
    if (!selectedSchoolIds.includes(schoolPickerValue)) {
      setSelectedSchoolIds((prev) => [...prev, schoolPickerValue]);
      markSelectionDirty();
    }
    setSchoolPickerValue('');
  }

  function removeSelectedSchool(schoolId: string) {
    setSelectedSchoolIds((prev) => prev.filter((id) => id !== schoolId));
    markSelectionDirty();
  }

  function clearAllSelections() {
    cancelPendingPreview();
    setCheckedStudents({});
    setSelectedGroupIds([]);
    setSelectedSchoolIds([]);
    setManualUidsText('');
    setPreview(null);
    setPreviewDirty(false);
    setPreviewError(null);
    setConflict(null);
    setCommitSuccess(null);
  }

  async function runPreview() {
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    if (previewAbortRef.current) previewAbortRef.current.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewing(true);
    setPreviewError(null);
    setConflict(null);
    setCommitSuccess(null);
    try {
      const resp = await fetchHydroResponse(
        domainPath(`/admin/tasks/${task._id}/assign-preview`),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Accept: 'application/json',
          },
          body: new URLSearchParams({
            selection: JSON.stringify(currentSelection),
          }),
          signal: controller.signal,
        },
        '预检参与人名单失败，请稍后重试。',
      );
      if (previewSeqRef.current !== seq) return;
      if (!resp.ok) {
        throw new Error(await readHydroResponseError(resp, '预检参与人名单失败，请稍后重试。'));
      }
      const data: unknown = await resp.json();
      if (previewSeqRef.current !== seq) return;
      if (!isPreviewResult(data)) {
        throw new Error('预检接口返回格式异常，请刷新页面后重试。');
      }
      setPreview(data);
      setPreviewDirty(false);
      setLiveCurrentAssignments(data.currentAssignments);
      setLiveMaxAssignments(data.maxAssignments);
      setLiveTaskIsActive(data.taskIsActive);
    } catch (error) {
      if (previewSeqRef.current !== seq) return;
      if (error instanceof Error && error.name === 'AbortError') return;
      setPreviewError(error instanceof Error ? error.message : '预检参与人名单失败，请稍后重试。');
    } finally {
      if (previewSeqRef.current === seq) {
        previewAbortRef.current = null;
        setPreviewing(false);
      }
    }
  }

  async function runCommit() {
    if (!preview || !preview.canCommit || previewDirty) return;
    setCommitting(true);
    setPreviewError(null);
    setConflict(null);
    setCommitSuccess(null);
    try {
      const body = new URLSearchParams({
        operation: 'batch',
        scope: 'selection',
        note,
        selection: JSON.stringify(currentSelection),
        previewFingerprint: preview.previewFingerprint,
        expectedCurrentAssignments: String(preview.expectedCurrentAssignments),
        expectedMaxAssignments: preview.expectedMaxAssignments === null ? 'null' : String(preview.expectedMaxAssignments),
        expectedSelectedCount: String(preview.selectedCount),
        expectedNewClaimCount: String(preview.newClaimCount),
        expectedUpgradeCount: String(preview.upgradeFromSelfClaimCount),
        expectedAlreadyAdminCount: String(preview.alreadyAdminCount),
      });
      const resp = await fetchHydroResponse(
        domainPath(`/admin/tasks/${task._id}/assign`),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Accept: 'application/json',
          },
          body,
        },
        '确认分配任务失败，请稍后重试。',
      );
      if (resp.status === 409) {
        const conflictJson: unknown = await resp.json().catch(() => null);
        if (isCommitConflictResponse(conflictJson)) {
          setConflict(conflictJson.conflict);
          setPreview(conflictJson.preview);
          setPreviewDirty(false);
          setLiveCurrentAssignments(conflictJson.preview.currentAssignments);
          setLiveMaxAssignments(conflictJson.preview.maxAssignments);
          setLiveTaskIsActive(conflictJson.preview.taskIsActive);
          return;
        }
        throw new Error('确认前任务状态或名额已发生变化，请重新预检并核对名单。');
      }
      if (!resp.ok) {
        throw new Error(await readHydroResponseError(resp, '确认分配任务失败，请稍后重试。'));
      }
      const data: unknown = await resp.json();
      if (!isCommitSuccessResponse(data)) {
        throw new Error('分配结果响应格式异常，请刷新页面核对分配状态。');
      }
      setCommitSuccess(data);
      setLiveCurrentAssignments(data.currentAssignments);
      setLiveMaxAssignments(data.maxAssignments);
      setPreview(null);
      setPreviewDirty(false);
      onCommitted?.(data);
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : '确认分配任务失败，请稍后重试。');
    } finally {
      setCommitting(false);
    }
  }

  const remainingCapacity =
    liveMaxAssignments !== null ? Math.max(0, liveMaxAssignments - liveCurrentAssignments) : null;
  const assignMode: TaskAssignMode = task.assignMode === 'admin_only' ? 'admin_only' : 'self_or_admin';

  return (
    <div className="space-y-4">
      <Panel
        title="任务状态与名额概况"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            {liveTaskIsActive ? <Badge tone="success">启用</Badge> : <Badge tone="warning">停用</Badge>}
            <Badge variant="outline" tone={assignMode === 'admin_only' ? 'info' : 'neutral'}>
              {assignMode === 'admin_only' ? (
                <>
                  <Lock className="size-3" />
                  仅管理员指定
                </>
              ) : (
                <>
                  <UserCheck className="size-3" />
                  允许自行认领 / 管理员分配
                </>
              )}
            </Badge>
          </div>
        }
      >
        <div className="space-y-3">
          <div className={task.admissionMode === 'quota' ? 'grid grid-cols-1 gap-4 sm:grid-cols-3' : 'grid grid-cols-1 gap-4 sm:grid-cols-2'}>
            <Stat
              label="当前有效认领"
              value={`${liveCurrentAssignments} 人`}
              hint={remainingCapacity !== null ? `当前剩余名额 ${remainingCapacity} 人` : '未设置认领人数上限'}
            />
            <Stat
              label="认领人数上限"
              value={liveMaxAssignments !== null ? `${liveMaxAssignments} 人` : '不限'}
              hint="硬性上限：超出将拒绝分配，绝不自动截断"
            />
            {task.admissionMode === 'quota' && (
              <Stat
                label="录取软配额"
                value={task.quota !== null ? `${task.quota} 人` : '不限'}
                hint="仅用于候选池录取提醒，不限制任务认领分配"
              />
            )}
          </div>
          {!liveTaskIsActive && (
            <Alert tone="warning" title="当前任务已停用">
              停用状态的任务不能分配新参与人，请先前往编辑页启用任务后再执行分配。
            </Alert>
          )}
        </div>
      </Panel>

      <Panel title="选择参与人">
        <div className="space-y-5">
          {/* 1. Student search & batch checkbox */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-fg">搜索并勾选学生</h3>
              {!canAssignAnyUser && (
                <span className="text-xs text-fg-subtle">仅展示你当前有权限管理学校范围内的已绑定学生</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void runStudentSearch();
                  }
                }}
                placeholder="按用户名 / UID / 学号 / 姓名搜索当前域学生…"
                className="min-w-0 flex-1 sm:max-w-md"
              />
              <Button type="button" variant="secondary" onClick={() => void runStudentSearch()} disabled={searching}>
                <Search />
                {searching ? '搜索中…' : '搜索学生'}
              </Button>
              {searchResults.length > 0 && (
                <Button type="button" variant="ghost" size="sm" onClick={toggleAllSearchResults}>
                  {allSearchResultsChecked ? '取消勾选当前结果' : '勾选当前结果全部'}
                </Button>
              )}
            </div>
            {searchError && <Alert tone="danger">{searchError}</Alert>}
            {noSchoolScope && (
              <Alert tone="warning">
                你当前尚未加入任何学校的教师管理范围，无法按学校检索学生。请联系管理员配置学校范围。
              </Alert>
            )}
            {hasSearched && !noSchoolScope && (
              searchResults.length === 0 ? (
                <EmptyState compact title="没有找到匹配的学生" />
              ) : (
                <div className="max-h-72 overflow-auto rounded-md border border-line">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-10">
                          <Checkbox
                            aria-label="全选当前搜索结果"
                            checked={allSearchResultsChecked}
                            onChange={toggleAllSearchResults}
                          />
                        </TableHead>
                        <TableHead>用户 / UID</TableHead>
                        <TableHead>学号 / 姓名</TableHead>
                        <TableHead>学校</TableHead>
                        <TableHead>当前任务状态</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {searchResults.map((item) => {
                        const checked = Boolean(checkedStudents[item.uid]);
                        return (
                          <TableRow key={item.uid}>
                            <TableCell>
                              <Checkbox
                                aria-label={`选择 ${item.uname}`}
                                checked={checked}
                                onChange={() => toggleStudent(item)}
                              />
                            </TableCell>
                            <TableCell>
                              <div className="font-medium text-fg">{item.uname}</div>
                              <div className="text-xs text-fg-subtle">UID {item.uid}</div>
                            </TableCell>
                            <TableCell className="text-xs">
                              {item.bound ? (
                                <span>
                                  {item.studentId} · {item.realName}
                                </span>
                              ) : (
                                <span className="text-fg-subtle">未绑定学生档案</span>
                              )}
                            </TableCell>
                            <TableCell className="text-xs text-fg-subtle">{item.schoolName || '—'}</TableCell>
                            <TableCell>
                              {item.existingStatus ? (
                                <div className="flex flex-wrap items-center gap-1">
                                  <Badge tone={STATUS_BADGE[item.existingStatus].tone} size="sm">
                                    {STATUS_BADGE[item.existingStatus].label}
                                  </Badge>
                                  <Badge variant="outline" tone="neutral" size="sm">
                                    {item.existingCanCancel ? '已自主认领' : '已管理员分配'}
                                  </Badge>
                                </div>
                              ) : (
                                <span className="text-xs text-fg-subtle">未参与</span>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )
            )}
            {checkedStudentList.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-line bg-surface-sunken px-3 py-2 text-xs">
                <span className="font-medium text-fg-subtle">已勾选学生（{checkedStudentList.length}）：</span>
                {checkedStudentList.map((student) => (
                  <Button
                    key={student.uid}
                    type="button"
                    variant="soft"
                    size="sm"
                    aria-label={`移除 ${student.uname}`}
                    onClick={() => removeCheckedStudent(student.uid)}
                  >
                    <span>
                      {student.realName ? `${student.realName} (${student.uname})` : student.uname} · UID {student.uid}
                    </span>
                    <X />
                  </Button>
                ))}
              </div>
            )}
          </div>

          {/* 2 & 3. User groups & schools (multi-select) */}
          <FormRow columns={2}>
            <div className="space-y-2">
              <FormField label="按用户组添加" hint="可添加多个用户组，重叠成员将自动按 UID 去重">
                <div className="flex gap-2">
                  <div className="min-w-0 flex-1">
                    <SimpleSelect
                      value={groupPickerValue}
                      onValueChange={setGroupPickerValue}
                      placeholder="— 选择用户组 —"
                      options={[
                        { value: '', label: '— 选择用户组 —' },
                        ...selectableGroups.map((group) => ({
                          value: group._id,
                          label: groupLabelById.get(group._id) || group.name,
                        })),
                      ]}
                    />
                  </div>
                  <Button type="button" variant="secondary" onClick={addSelectedGroup} disabled={!groupPickerValue}>
                    <Plus />
                    添加组
                  </Button>
                </div>
              </FormField>
              {selectedGroupIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {selectedGroupIds.map((groupId) => (
                    <Button
                      key={groupId}
                      type="button"
                      variant="secondary"
                      size="sm"
                      aria-label={`移除用户组 ${groupLabelById.get(groupId) || groupId}`}
                      onClick={() => removeSelectedGroup(groupId)}
                    >
                      <span>{groupLabelById.get(groupId) || groupId}</span>
                      <X />
                    </Button>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <FormField label="按学校添加" hint="按所属权限展开学校内的已绑定学生并自动去重">
                <div className="flex gap-2">
                  <div className="min-w-0 flex-1">
                    <SimpleSelect
                      value={schoolPickerValue}
                      onValueChange={setSchoolPickerValue}
                      placeholder="— 选择学校 —"
                      options={[
                        { value: '', label: '— 选择学校 —' },
                        ...selectableSchools.map((school) => ({ value: school._id, label: school.name })),
                      ]}
                    />
                  </div>
                  <Button type="button" variant="secondary" onClick={addSelectedSchool} disabled={!schoolPickerValue}>
                    <Plus />
                    添加学校
                  </Button>
                </div>
              </FormField>
              {selectedSchoolIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {selectedSchoolIds.map((schoolId) => (
                    <Button
                      key={schoolId}
                      type="button"
                      variant="secondary"
                      size="sm"
                      aria-label={`移除学校 ${schoolNameById.get(schoolId) || schoolId}`}
                      onClick={() => removeSelectedSchool(schoolId)}
                    >
                      <span>{schoolNameById.get(schoolId) || schoolId}</span>
                      <X />
                    </Button>
                  ))}
                </div>
              )}
            </div>
          </FormRow>

          {/* 4. Manual UID + Note */}
          <FormRow columns={2}>
            <FormField
              label="手动输入 UID"
              htmlFor="task-assign-manual-uids"
              hint="支持单个 UID，或使用逗号、空格分隔多个 UID"
            >
              <Input
                id="task-assign-manual-uids"
                value={manualUidsText}
                onChange={(e) => {
                  setManualUidsText(e.target.value);
                  markSelectionDirty();
                }}
                placeholder="例如：1001 或 1001, 1002"
              />
            </FormField>
            <FormField label="分配备注" htmlFor="task-assign-note" optional>
              <Input
                id="task-assign-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="例如：你们班今年的必做任务"
              />
            </FormField>
          </FormRow>

          {/* Selection summary & preview trigger */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <div className="text-xs text-fg-subtle">
              已选来源：勾选学生 <span className="font-semibold text-fg">{checkedStudentList.length}</span> 人 · 用户组{' '}
              <span className="font-semibold text-fg">{selectedGroupIds.length}</span> 个 · 学校{' '}
              <span className="font-semibold text-fg">{selectedSchoolIds.length}</span> 所 · 手动 UID{' '}
              <span className="font-semibold text-fg">{manualTokens.length}</span> 项
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {hasAnySelection && (
                <Button type="button" variant="ghost" size="sm" onClick={clearAllSelections}>
                  清空选择
                </Button>
              )}
              <Button type="button" variant="primary" onClick={() => void runPreview()} disabled={!hasAnySelection || previewing}>
                <Users />
                {previewing ? '正在预检…' : '预检名单并确认'}
              </Button>
            </div>
          </div>

          {previewError && <Alert tone="danger">{previewError}</Alert>}
          {commitSuccess && (
            <Alert
              tone="success"
              title="分配完成"
              action={
                <Button type="button" variant="secondary" size="sm" onClick={() => window.location.reload()}>
                  <RefreshCw />
                  刷新已分配列表
                </Button>
              }
            >
              本次共处理去重参与人 {commitSuccess.total} 人：新增认领 {commitSuccess.created} 人，自领转管理员分配{' '}
              {commitSuccess.upgraded} 人，已是管理员分配跳过 {commitSuccess.unchanged} 人。当前有效认领{' '}
              {commitSuccess.currentAssignments} 人
              {commitSuccess.maxAssignments !== null ? ` / ${commitSuccess.maxAssignments} 人` : ''}。
            </Alert>
          )}
        </div>
      </Panel>

      {/* Preview & Confirmation Panel */}
      {preview && (
        <Panel
          title="分配预检与确认"
          actions={
            <Button type="button" variant="secondary" size="sm" onClick={() => void runPreview()} disabled={previewing || committing}>
              <RefreshCw />
              重新预检
            </Button>
          }
        >
          <div className="space-y-4">
            {conflict && (
              <Alert tone="danger" title="确认前任务状态或名单已变化">
                <p>{conflict.message}</p>
                {conflict.reasons.length > 0 && (
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
                    {conflict.reasons.map((reason, index) => (
                      <li key={`${conflict.code}-${index}`}>{reason}</li>
                    ))}
                  </ul>
                )}
              </Alert>
            )}

            {previewDirty && (
              <Alert tone="warning">
                参与人选择范围已修改，当前预检结果已过期，请点击「重新预检」后再确认分配。
              </Alert>
            )}

            <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
              <Stat
                label="本次去重总人数"
                value={`${preview.selectedCount} 人`}
                hint={preview.duplicateInputCount > 0 ? `已合并重复项 ${preview.duplicateInputCount} 条` : '无重复项'}
              />
              <Stat
                label="实际新增认领"
                value={`${preview.newClaimCount} 人`}
                hint={
                  preview.maxAssignments !== null
                    ? `分配后 ${preview.projectedAssignments} / ${preview.maxAssignments} 人`
                    : `分配后共 ${preview.projectedAssignments} 人`
                }
              />
              <Stat
                label="自领转管理员分配"
                value={`${preview.upgradeFromSelfClaimCount} 人`}
                hint="保留原进度、完成时间与奖励，不重复占名额"
              />
              <Stat
                label="已是管理员分配"
                value={`${preview.alreadyAdminCount} 人`}
                hint="幂等跳过，不重复写入"
              />
            </div>

            <div className="rounded-md border border-line bg-surface-sunken px-3.5 py-2.5 text-xs text-fg-muted">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span>
                  认领人数上限：
                  <strong className="ml-1 text-fg">
                    {preview.maxAssignments !== null ? `${preview.currentAssignments} / ${preview.maxAssignments}` : `${preview.currentAssignments} / 不限`}
                  </strong>
                </span>
                <span>
                  分配前剩余名额：
                  <strong className="ml-1 text-fg">
                    {preview.remainingCapacity !== null ? `${preview.remainingCapacity} 人` : '不限'}
                  </strong>
                </span>
                {preview.remainingAfterAssign !== null && (
                  <span>
                    本次分配后剩余：
                    <strong className={preview.exceedsMaxAssignments ? 'ml-1 text-danger-fg' : 'ml-1 text-fg'}>
                      {preview.exceedsMaxAssignments ? `超出 ${preview.overCapacityBy} 人` : `${preview.remainingAfterAssign} 人`}
                    </strong>
                  </span>
                )}
                {preview.admissionMode === 'quota' && (
                  <span>
                    录取软配额（候选池）：
                    <strong className="ml-1 text-fg">
                      {preview.admissionQuota !== null ? `${preview.admissionQuota} 人` : '不限'}
                    </strong>
                  </span>
                )}
              </div>
            </div>

            {preview.completedInSelectionCount > 0 && (
              <Alert tone="info">
                本次选中名单中有 {preview.completedInSelectionCount} 名学生已完成该任务，确认分配后将完整保留其完成状态、完成时间与留校奖励。
              </Alert>
            )}

            {preview.skippedTotal > 0 && (
              <Alert tone="warning" title={`共跳过 ${preview.skippedTotal} 项不可用或超出权限范围的条目`}>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {preview.skippedSummary.map((item) => (
                    <Badge key={item.code} variant="outline" tone="warning" size="sm">
                      {item.label}：{item.count}
                    </Badge>
                  ))}
                </div>
                {preview.skippedItems.length > 0 && (
                  <p className="mt-1.5 text-xs text-fg-subtle">
                    明细：{preview.skippedItems.map((item) => `${item.displayLabel}（${item.label}）`).join('、')}
                    {preview.skippedItemsTruncated ? ' 等…' : ''}
                  </p>
                )}
              </Alert>
            )}

            {preview.blockingReasons.length > 0 && (
              <Alert tone="danger" title="当前无法确认分配">
                <ul className="list-disc space-y-1 pl-4">
                  {preview.blockingReasons.map((reason, index) => (
                    <li key={index}>{reason}</li>
                  ))}
                </ul>
              </Alert>
            )}

            {preview.participants.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-fg-subtle">
                  <span>本次去重参与人预览（按 UID 排序，不包含历史未选中的任务成员）</span>
                  {preview.participantsTruncated && (
                    <span>仅展示前 {preview.participants.length} 人，共 {preview.selectedCount} 人</span>
                  )}
                </div>
                <div className="max-h-72 overflow-auto rounded-md border border-line">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>用户 / UID</TableHead>
                        <TableHead>学号 / 姓名</TableHead>
                        <TableHead>学校</TableHead>
                        <TableHead>本次操作</TableHead>
                        <TableHead>原任务状态</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {preview.participants.map((participant) => {
                        const actionBadge = ACTION_BADGE[participant.action];
                        return (
                          <TableRow key={participant.uid}>
                            <TableCell>
                              <div className="font-medium text-fg">{participant.uname}</div>
                              <div className="text-xs text-fg-subtle">
                                UID {participant.uid}
                                {participant.sourceCount > 1 ? ` · 合并 ${participant.sourceCount} 处来源` : ''}
                              </div>
                            </TableCell>
                            <TableCell className="text-xs">
                              {participant.bound ? (
                                <span>
                                  {participant.studentId} · {participant.realName}
                                </span>
                              ) : (
                                <span className="text-fg-subtle">未绑定学生档案</span>
                              )}
                            </TableCell>
                            <TableCell className="text-xs text-fg-subtle">{participant.schoolName || '—'}</TableCell>
                            <TableCell>
                              <Badge tone={actionBadge.tone} size="sm">
                                {actionBadge.label}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              {participant.currentStatus ? (
                                <Badge tone={STATUS_BADGE[participant.currentStatus].tone} size="sm">
                                  {STATUS_BADGE[participant.currentStatus].label}
                                </Badge>
                              ) : (
                                <span className="text-xs text-fg-subtle">未参与</span>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </div>
            )}

            {renderConfirmAddon ? renderConfirmAddon({ preview, selectedUids: preview.selectedUids }) : null}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
              <Button type="button" variant="secondary" onClick={() => void runPreview()} disabled={previewing || committing}>
                <RefreshCw />
                重新预检
              </Button>
              <Button
                type="button"
                variant="primary"
                onClick={() => void runCommit()}
                disabled={!preview.canCommit || previewDirty || committing || previewing}
              >
                <CheckCircle2 />
                {committing ? '正在分配…' : `确认分配（${preview.selectedCount} 人）`}
              </Button>
            </div>
          </div>
        </Panel>
      )}
    </div>
  );
}
