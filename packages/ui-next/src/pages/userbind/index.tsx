/**
 * krypton-userbind admin and student pages.
 *
 * Admin pages share the module workspace; student pages render free-standing.
 *
 * Pages register with the PAGE_MAP at module load (see import in resolver.tsx).
 */
import {
  AlertCircle,
  Building2,
  ChevronRight,
  Copy,
  GraduationCap,
  KeyRound,
  LinkIcon,
  ListChecks,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Unlink,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ModuleWorkspace, type ModuleWorkspaceNavItem } from '@/components/management/module-workspace';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { DateTime } from '@/components/ui/datetime';
import { alertDialog, promptDialog, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Stat } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField, FormRow, FormSection } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Page, PageHeader } from '@/components/ui/page';
import { Pagination } from '@/components/ui/pagination';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TableAction, TableActions } from '@/components/ui/table-actions';
import { Textarea } from '@/components/ui/textarea';
import { type ImportResult, ImportResultPanel, RosterImporter } from '@/components/userbind/roster-importer';
import { currentUserbindReturnTo, RenameEntityDialog, StudentRosterActions } from '@/components/userbind/roster-admin-actions';
import { useBootstrap } from '@/lib/bootstrap';
import { copyTextToClipboard } from '@/lib/clipboard';
import { domainPath } from '@/lib/domain-path';
import { PRIV } from '@/lib/perms';

function BindingRequestsNavLabel() {
  const pending = Number((useBootstrap().page.data as { pendingBindingRequests?: unknown }).pendingBindingRequests || 0);
  return (
    <span className="inline-flex items-center gap-1.5">
      绑定申请
      {pending > 0 ? (
        <Badge tone="warning" variant="solid" size="sm" className="min-w-5 justify-center">
          {pending}
        </Badge>
      ) : null}
    </span>
  );
}

const USERBIND_WORKSPACE_NAV = [
  {
    key: 'schools',
    label: '学校',
    href: '/admin/userbind/schools',
    templateNames: ['admin_userbind_schools.html', 'admin_userbind_school_detail.html'],
  },
  {
    key: 'groups',
    label: '班级与队伍',
    href: '/admin/userbind/groups',
    templateNames: ['admin_userbind_groups.html', 'admin_userbind_group_detail.html'],
  },
  {
    key: 'students',
    label: '学生',
    href: '/admin/userbind/students',
    templateNames: ['admin_userbind_students.html'],
  },
  {
    key: 'import',
    label: '批量导入',
    href: '/admin/userbind/students/import',
    templateNames: ['admin_userbind_students_import.html'],
  },
  {
    key: 'tokens',
    label: '邀请令牌',
    href: '/admin/userbind/tokens',
    templateNames: ['admin_userbind_tokens.html'],
  },
  {
    key: 'requests',
    label: <BindingRequestsNavLabel />,
    href: '/admin/userbind/requests',
    templateNames: ['admin_userbind_requests.html'],
  },
  {
    key: 'classsignin',
    label: '签到同步',
    href: '/admin/userbind/classsignin',
    templateNames: ['admin_userbind_classsignin.html'],
  },
] satisfies readonly ModuleWorkspaceNavItem[];

export const USERBIND_WORKSPACE_PROPS = {
  moduleTitle: '用户绑定',
  navItems: USERBIND_WORKSPACE_NAV,
  requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
} as const;

/** Falls back to legacy copy on http://oj; a failed copy still tells the user to copy manually. */
async function copyInviteLink(url: string): Promise<void> {
  const ok = await copyTextToClipboard(url);
  if (!ok) {
    await alertDialog('当前页面不能写入剪贴板，请选中链接手动复制。');
  }
}

type StudentLevel = 'all' | 'undergraduate' | 'postgraduate';
type StudentBindingStatus = 'all' | 'bound' | 'unbound';
type StudentTimeField = 'boundAt' | 'createdAt';

interface StudentFilterValues {
  q: string;
  studentLevel: StudentLevel;
  enrollmentYear: string;
  bindingStatus: StudentBindingStatus;
  timeField: StudentTimeField;
  from: string;
  to: string;
}

interface StudentFilterBootstrapValues {
  studentLevel?: StudentLevel;
  enrollmentYear?: string | number | null;
  bindingStatus?: StudentBindingStatus | null;
  timeField?: StudentTimeField | null;
  from?: string | null;
  to?: string | null;
}

function normalizeStudentFilterValues(q: string | null | undefined, filters: StudentFilterBootstrapValues | null | undefined): StudentFilterValues {
  return {
    q: String(q || ''),
    studentLevel: filters?.studentLevel ?? 'all',
    enrollmentYear: filters?.enrollmentYear == null ? '' : String(filters.enrollmentYear),
    bindingStatus: filters?.bindingStatus === 'bound' || filters?.bindingStatus === 'unbound' ? filters.bindingStatus : 'all',
    timeField: filters?.timeField === 'createdAt' ? 'createdAt' : 'boundAt',
    from: String(filters?.from || ''),
    to: String(filters?.to || ''),
  };
}

function buildStudentFilterParams(values: StudentFilterValues, scope: { tab?: string; schoolId?: string | null; groupId?: string | null } = {}) {
  const params = new URLSearchParams();
  if (scope.tab) params.set('tab', scope.tab);
  if (scope.schoolId) params.set('schoolId', scope.schoolId);
  if (scope.groupId) params.set('groupId', scope.groupId);
  params.set('q', values.q);
  if (values.studentLevel !== 'all') params.set('studentLevel', values.studentLevel);
  params.set('enrollmentYear', values.enrollmentYear);
  params.set('bindingStatus', values.bindingStatus);
  params.set('timeField', values.timeField);
  params.set('from', values.from);
  params.set('to', values.to);
  return params;
}

function StudentFilterBar({
  action,
  values,
  clearHref,
  schools,
  schoolId,
  groupId,
  preserveStudentsTab = false,
}: {
  action: string;
  values: StudentFilterValues;
  clearHref: string;
  schools?: Array<{ _id: string; name: string }>;
  schoolId?: string | null;
  groupId?: string | null;
  preserveStudentsTab?: boolean;
}) {
  const boundAtWithoutBoundRecords = values.bindingStatus === 'unbound' && values.timeField === 'boundAt';
  const resolvedAction = domainPath(action);
  const resolvedClearHref = domainPath(clearHref);
  return (
    <Card>
      <CardContent className="space-y-3 p-5">
        <form method="get" action={resolvedAction} className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {preserveStudentsTab && <input type="hidden" name="tab" value="students" />}
          {groupId && <input type="hidden" name="groupId" value={groupId} />}
          {schools && (
            <label className="space-y-1 text-xs font-medium text-fg-subtle">
              学校
              <SimpleSelect
                name="schoolId"
                defaultValue={schoolId || ''}
                options={[{ value: '', label: '所有学校' }, ...schools.map((school) => ({ value: school._id, label: school.name }))]}
              />
            </label>
          )}
          <label className="space-y-1 text-xs font-medium text-fg-subtle">
            学号或姓名
            <Input name="q" defaultValue={values.q} placeholder="输入关键词" />
          </label>
          <label className="space-y-1 text-xs font-medium text-fg-subtle">
            培养层次
            <SimpleSelect
              name="studentLevel"
              defaultValue={values.studentLevel}
              options={[{ value: 'all', label: '全部' }, { value: 'undergraduate', label: '本科生' }, { value: 'postgraduate', label: '研究生' }]}
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-fg-subtle">
            入学年
            <Input name="enrollmentYear" defaultValue={values.enrollmentYear} inputMode="numeric" pattern="(?:19|20)\d{2}" placeholder="如 2024" />
          </label>
          <label className="space-y-1 text-xs font-medium text-fg-subtle">
            绑定状态
            <SimpleSelect
              name="bindingStatus"
              defaultValue={values.bindingStatus}
              options={[
                { value: 'all', label: '全部' },
                { value: 'bound', label: '已绑定' },
                { value: 'unbound', label: '未绑定' },
              ]}
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-fg-subtle">
            时间字段
            <SimpleSelect
              name="timeField"
              defaultValue={values.timeField}
              options={[
                { value: 'boundAt', label: '绑定时间' },
                { value: 'createdAt', label: '建档时间' },
              ]}
            />
          </label>
          <label className="space-y-1 text-xs font-medium text-fg-subtle">
            开始日期
            <Input name="from" type="date" defaultValue={values.from} />
          </label>
          <label className="space-y-1 text-xs font-medium text-fg-subtle">
            结束日期
            <Input name="to" type="date" defaultValue={values.to} />
          </label>
          <div className="flex flex-wrap items-end gap-2">
            <Button type="submit" variant="secondary">
              <Search className="size-3.5" />
              筛选
            </Button>
            <Button asChild type="button" variant="secondary">
              <a href={resolvedClearHref}>清空</a>
            </Button>
          </div>
        </form>
        {boundAtWithoutBoundRecords && (
          <p className="flex items-center gap-1.5 text-xs text-warning-fg">
            <AlertCircle className="size-3.5 shrink-0" />
            未绑定记录没有绑定时间；设置日期范围后结果会为空，可改用建档时间筛选。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Admin: Overview ──────────────────────────────────────────────────────

export function AdminUserbindOverviewPage() {
  const data = useBootstrap().page.data as {
    schoolCount: number;
    groupCount: number;
    studentCount: number;
    pendingRequests: number;
  };
  const stats = [
    { label: '学校', value: data.schoolCount, href: domainPath('/admin/userbind/schools') },
    { label: '用户组', value: data.groupCount, href: domainPath('/admin/userbind/groups') },
    { label: '学生', value: data.studentCount, href: domainPath('/admin/userbind/students') },
    { label: '待审申请', value: data.pendingRequests, href: domainPath('/admin/userbind/requests') },
  ];
  return (
    <ModuleWorkspace {...USERBIND_WORKSPACE_PROPS} title="管理总览" description="学校、用户组、学生记录和绑定流程的管理面板。" activeKey="schools">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {stats.map((s) => (
          <a
            key={s.label}
            href={s.href}
            className="rounded-lg border border-line bg-surface p-4 shadow-xs outline-none transition-[border-color,box-shadow] duration-(--dur-1) ease-(--ease-standard) hover:border-line-strong hover:shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Stat label={s.label} value={s.value} />
          </a>
        ))}
      </div>
    </ModuleWorkspace>
  );
}

// ─── Admin: Schools list ──────────────────────────────────────────────────

export function AdminUserbindSchoolsPage() {
  const bs = useBootstrap();
  const schools = ((bs.page.data as { schools?: Array<{ _id: string; name: string; createdAt: string }> }).schools || []) as Array<{
    _id: string;
    name: string;
    createdAt: string;
  }>;
  const [createOpen, setCreateOpen] = useState(false);
  const [renameSchool, setRenameSchool] = useState<{ _id: string; name: string } | null>(null);

  return (
    <ModuleWorkspace
      {...USERBIND_WORKSPACE_PROPS}
      title="学校"
      actions={
        <Button variant="primary" onClick={() => setCreateOpen(true)}>
          <Plus className="size-3.5" />
          新建学校
        </Button>
      }
    >
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5">名称</TableHead>
                <TableHead className="w-48">创建时间</TableHead>
                <TableHead className="w-48">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {schools.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={3} className="py-8 text-center text-sm text-fg-muted">
                    暂无学校，点击右上角「新建学校」开始创建。
                  </TableCell>
                </TableRow>
              ) : (
                schools.map((s) => (
                  <TableRow key={s._id}>
                    <TableCell className="pl-5 font-medium">
                      <a href={domainPath(`/admin/userbind/schools/${s._id}`)} className="text-brand-fg hover:underline">
                        {s.name}
                      </a>
                    </TableCell>
                    <TableCell className="text-xs text-fg-subtle">
                      <DateTime value={s.createdAt} />
                    </TableCell>
                    <TableCell>
                      <TableActions>
                        <TableAction href={domainPath(`/admin/userbind/schools/${s._id}`)}>查看</TableAction>
                        <TableAction onClick={() => setRenameSchool(s)} icon={Pencil}>
                          重命名
                        </TableAction>
                      </TableActions>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <CreateSchoolDialog open={createOpen} onClose={() => setCreateOpen(false)} />
      {renameSchool ? (
        <RenameEntityDialog
          key={renameSchool._id}
          open
          onClose={() => setRenameSchool(null)}
          title="重命名学校"
          action={domainPath('/admin/userbind/schools')}
          hidden={{ schoolId: renameSchool._id }}
          currentName={renameSchool.name}
          fieldLabel="学校名称"
        />
      ) : null}
    </ModuleWorkspace>
  );
}

function CreateSchoolDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [newName, setNewName] = useState('');
  const [withRoster, setWithRoster] = useState(false);
  const [roster, setRoster] = useState('');
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent size="lg" onClose={onClose}>
        <DialogHeader>
          <DialogTitle>新建学校</DialogTitle>
        </DialogHeader>
        <form method="post" className="flex flex-col">
          <DialogBody className="space-y-4">
            <input type="hidden" name="operation" value="create" />
            <FormField label="学校名称" required htmlFor="school-name">
              <Input
                id="school-name"
                name="name"
                placeholder="如 中国民航大学"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                required
                autoFocus
              />
            </FormField>
            <FormField label="同时导入学生名单（可选）">
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={withRoster} onChange={(e) => setWithRoster(e.target.checked)} />
                  创建后立即导入一份学生名单
                </label>
                {withRoster && (
                  <Textarea
                    name="initialRoster"
                    rows={6}
                    spellCheck={false}
                    value={roster}
                    onChange={(e) => setRoster(e.target.value)}
                    className="font-mono"
                    placeholder={'每行 学号 姓名，如：\n202301001 张三\n202301002 李四'}
                  />
                )}
              </div>
            </FormField>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={!newName.trim()}>
              创建学校
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Scrollable, searchable list of a school's user groups. Replaces the old
 * flex-wrap of badges so a school with 50+ groups doesn't overflow the page.
 */
function SchoolGroupsList({
  schoolId,
  groups,
  groupMetaById,
  total,
  page,
  pageSize,
  query,
}: {
  schoolId: string;
  groups: Array<{ _id: string; name: string; memberCount: number }>;
  groupMetaById?: Record<string, { origin: 'local' | 'classsignin'; courseName: string | null; semester: string | null }>;
  total: number;
  page: number;
  pageSize: number;
  query: string;
}) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const schoolPath = domainPath(`/admin/userbind/schools/${schoolId}`);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center justify-between gap-3 text-md">
          <span>用户组 ({total})</span>
          <Button asChild size="sm" variant="secondary">
            <a href={domainPath(`/admin/userbind/groups?schoolId=${schoolId}`)}>
              <Users className="size-3.5" />
              在用户组页新建
            </a>
          </Button>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <form method="get" action={schoolPath} className="flex flex-wrap gap-2">
          <input type="hidden" name="tab" value="groups" />
          <Input name="groupQ" placeholder="搜索用户组名称" defaultValue={query} className="max-w-sm" />
          <Button type="submit" variant="secondary">
            <Search className="size-3.5" />
            搜索
          </Button>
        </form>
        {groups.length === 0 && !query ? (
          <div className="rounded-md border border-line border-dashed bg-surface-sunken p-6 text-center text-sm text-fg-muted">
            该学校暂无用户组。前往「用户组」页面创建一个。
          </div>
        ) : (
          <>
            <ScrollArea viewportLayout="block" className="max-h-80 rounded-md border border-line bg-surface-sunken">
              {groups.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-fg-muted">没有匹配「{query}」的用户组</p>
              ) : (
                <ul className="divide-y divide-line-subtle">
                  {groups.map((g) => {
                    const meta = groupMetaById?.[g._id];
                    const isReadonly = meta?.origin === 'classsignin';
                    const sourceMeta = [meta?.courseName, meta?.semester].filter(Boolean).join(' · ');
                    return (
                      <li key={g._id} className="min-w-0">
                        <a
                          href={domainPath(`/admin/userbind/groups/${g._id}`)}
                          className="flex min-w-0 items-center gap-3 px-4 py-2.5 transition-colors hover:bg-surface-hover"
                        >
                          <Users className="size-4 shrink-0 text-fg-subtle" />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium">{g.name}</span>
                          {isReadonly ? (
                            <Badge tone="info" size="sm" className="shrink-0">
                              来自签到 · 只读
                            </Badge>
                          ) : null}
                          {sourceMeta ? (
                            <span className="hidden shrink-0 text-xs text-fg-subtle sm:inline">{sourceMeta}</span>
                          ) : null}
                          <Badge variant="outline" className="shrink-0 text-2xs font-mono">
                            {g.memberCount} 人
                          </Badge>
                          <ChevronRight className="size-4 shrink-0 text-fg-subtle" />
                        </a>
                      </li>
                    );
                  })}
                </ul>
              )}
            </ScrollArea>
            {pageCount > 1 && (
              <div className="overflow-x-auto">
                <Pagination
                  current={page}
                  total={pageCount}
                  baseUrl={`${schoolPath}?tab=groups&groupQ=${encodeURIComponent(query)}`}
                  pageParam="groupPage"
                />
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

interface UserGroupAdminOwnership {
  ownerUid: number | null;
  ownerName: string | null;
  teacherAttachable: boolean;
}

type UserGroupPushSyncStatus = 'idle' | 'pending' | 'synced' | 'failed';

interface UserGroupSourceBindingView {
  sourceKind?: 'group' | 'cohort';
  courseName?: string;
  semester?: string;
}

interface UserGroupClassSigninFields {
  origin?: 'local' | 'classsignin';
  readonly?: boolean;
  syncToClassSignin?: boolean;
  sourceBinding?: UserGroupSourceBindingView;
  lastSyncStatus?: UserGroupPushSyncStatus | null;
  lastSyncedAt?: string | null;
  lastSyncError?: string | null;
  lastSyncSkippedLocalCount?: number | null;
}

interface StudentSourceBindingView {
  sourceSystem?: string;
  sourceDisabled?: boolean;
  sourceArchived?: boolean;
}

function isReadonlyClassSigninGroup(group: Pick<UserGroupClassSigninFields, 'origin' | 'readonly'>): boolean {
  return group.origin === 'classsignin' || group.readonly === true;
}

function formatClassSigninSourceMeta(sourceBinding: UserGroupSourceBindingView | undefined): string {
  return [sourceBinding?.courseName, sourceBinding?.semester].filter(Boolean).join(' · ');
}

function GroupPushStatusBadges({
  group,
  schoolSynced,
  pushEnabled,
}: {
  group: UserGroupClassSigninFields & { ownerUid: number | null };
  schoolSynced: boolean;
  pushEnabled: boolean;
}) {
  if (isReadonlyClassSigninGroup(group)) return null;
  const eligible = schoolSynced && pushEnabled && (!isTeacherOwnedGroup(group.ownerUid) || group.syncToClassSignin === true);
  if (!eligible && group.lastSyncStatus == null) return null;

  let statusBadge: ReactNode;
  if (group.lastSyncStatus === 'synced') {
    statusBadge = <Badge tone="success" size="sm">已同步</Badge>;
  } else if (group.lastSyncStatus === 'failed') {
    statusBadge = (
      <Badge tone="danger" size="sm" title={group.lastSyncError || undefined}>
        失败
      </Badge>
    );
  } else {
    statusBadge = <Badge tone="warning" size="sm">待同步</Badge>;
  }

  const skippedCount = group.lastSyncSkippedLocalCount;
  const showSkipped = typeof skippedCount === 'number' && (skippedCount > 0 || group.lastSyncStatus === 'synced');
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {statusBadge}
      {showSkipped ? <span className="text-xs text-fg-subtle">跳过本地 {skippedCount} 人</span> : null}
    </span>
  );
}

function SyncedStudentRosterActions({
  student,
  returnTo,
  showInviteToken = true,
}: {
  student: { _id: string; studentId: string; realName: string; boundUserId?: number | null };
  returnTo: string;
  showInviteToken?: boolean;
}) {
  const bound = !!(student.boundUserId && student.boundUserId > 0);
  const studentsAction = domainPath('/admin/userbind/students');
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant="outline" size="sm">
        签到同步 · 只读
      </Badge>
      {bound ? (
        <TableActions className="flex-wrap">
          <TableAction
            formAction={studentsAction}
            variant="destructive"
            icon={Unlink}
            confirm={`确认解绑学号「${student.studentId}」当前绑定的账号 UID ${student.boundUserId}？解绑后该账号将不再关联此学生记录。`}
            hidden={{
              operation: 'unbind',
              studentRecordId: student._id,
              expectedBoundUserId: student.boundUserId!,
              returnTo,
            }}
          >
            解绑
          </TableAction>
        </TableActions>
      ) : showInviteToken ? (
        <TableActions className="flex-wrap">
          <TableAction
            formAction={studentsAction}
            icon={KeyRound}
            hidden={{ operation: 'generateStudentToken', studentRecordId: student._id }}
          >
            单人令牌
          </TableAction>
        </TableActions>
      ) : null}
    </div>
  );
}

interface SchoolStaffMember {
  uid: number;
  uname: string;
}

function isTeacherOwnedGroup(ownerUid: number | null): ownerUid is number {
  return typeof ownerUid === 'number';
}

function teacherGroupTypeLabel(ownerName: string | null): string {
  if (ownerName) return `老师组 · ${ownerName}`;
  return '老师组';
}

function teacherOwnerText(ownerUid: number, ownerName: string | null): string {
  if (ownerName) return `${ownerName}（UID ${ownerUid}）`;
  return `UID ${ownerUid}`;
}

function TeacherAttachableForm({ enabled, submitVariant = 'primary' }: { enabled: boolean; submitVariant?: 'primary' | 'secondary' }) {
  const [openToTeachers, setOpenToTeachers] = useState(enabled);
  return (
    <Card>
      <CardHeader className="px-5 pb-3 pt-5">
        <CardTitle className="text-md">开放给老师</CardTitle>
      </CardHeader>
      <CardContent className="px-5 pb-5">
        <form method="post" className="flex flex-wrap items-center gap-3">
          <input type="hidden" name="operation" value="setTeacherAttachable" />
          {/* 未勾选的 checkbox 不会进 POST；这里始终提交 true 或 false。 */}
          <input type="hidden" name="value" value={openToTeachers ? 'true' : 'false'} />
          <div className="flex items-center gap-2 text-sm">
            <Switch id="teacher-attachable" checked={openToTeachers} onCheckedChange={setOpenToTeachers} aria-label="开放给老师" />
            <label htmlFor="teacher-attachable">开放给老师</label>
          </div>
          <Button type="submit" variant={submitVariant} size="sm">
            保存
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function GroupOwnershipPanel({
  group,
  submitVariant = 'primary',
}: {
  group: { _id: string; name: string } & UserGroupAdminOwnership;
  submitVariant?: 'primary' | 'secondary';
}) {
  if (isTeacherOwnedGroup(group.ownerUid)) {
    return (
      <section aria-label="用户组归属">
        <Card>
          <CardHeader className="px-5 pb-3 pt-5">
            <CardTitle className="text-md">所有者</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 px-5 pb-5">
            <p className="text-sm">所有者：{teacherOwnerText(group.ownerUid, group.ownerName)}</p>
            <form method="post" className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="operation" value="transferOwner" />
              <label className="space-y-1 text-xs font-medium text-fg-subtle">
                新所有者 UID
                <Input name="ownerUid" type="number" required inputMode="numeric" />
              </label>
              <Button type="submit" variant={submitVariant} size="sm">
                转移所有者
              </Button>
            </form>
            <TableActions>
              <TableAction
                formAction=""
                variant="destructive"
                confirm={`确认把用户组「${group.name}」改为学校组？改完后不再属于原来的老师，并且默认不开放给老师。`}
                hidden={{ operation: 'clearOwner' }}
              >
                改为学校组
              </TableAction>
            </TableActions>
          </CardContent>
        </Card>
      </section>
    );
  }
  return (
    <section aria-label="用户组归属">
      <TeacherAttachableForm
        key={`${group._id}:${group.teacherAttachable === true ? '1' : '0'}`}
        enabled={group.teacherAttachable === true}
        submitVariant={submitVariant}
      />
    </section>
  );
}

function SchoolStaffSection({ staff }: { staff: SchoolStaffMember[] }) {
  return (
    <section aria-label="本校教师">
      <Card>
        <CardHeader className="px-5 pb-3 pt-5">
          <CardTitle className="text-md">本校教师</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 px-5 pb-5">
          {staff.length === 0 ? (
            <p className="text-sm text-fg-muted">还没有本校教师。</p>
          ) : (
            <ul className="divide-y divide-line-subtle rounded-md border border-line">
              {staff.map((member) => {
                const who = member.uname ? `「${member.uname}」（UID ${member.uid}）` : ` UID ${member.uid} `;
                return (
                  <li key={member.uid} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
                    <span className="min-w-0 text-sm">
                      {member.uname ? <span className="font-medium">{member.uname}</span> : null}
                      <span className={member.uname ? 'ml-2 font-mono text-xs text-fg-subtle' : 'font-mono text-xs text-fg-subtle'}>
                        UID {member.uid}
                      </span>
                    </span>
                    <TableActions>
                      <TableAction
                        formAction=""
                        variant="destructive"
                        confirm={`确认将${who}从本校教师名单中移除？`}
                        hidden={{ operation: 'removeStaff', uid: member.uid }}
                      >
                        移除
                      </TableAction>
                    </TableActions>
                  </li>
                );
              })}
            </ul>
          )}
          <form method="post" className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="operation" value="addStaff" />
            <label className="space-y-1 text-xs font-medium text-fg-subtle">
              用户 UID
              <Input name="uid" type="number" required inputMode="numeric" />
            </label>
            <Button type="submit" variant="secondary" size="sm">
              添加教师
            </Button>
          </form>
        </CardContent>
      </Card>
    </section>
  );
}

export function AdminUserbindSchoolDetailPage() {
  const bs = useBootstrap();
  const data = bs.page.data as {
    school: { _id: string; name: string };
    staff: SchoolStaffMember[];
    groups: Array<{ _id: string; name: string; memberCount: number }>;
    groupMetaById?: Record<string, { origin: 'local' | 'classsignin'; courseName: string | null; semester: string | null }>;
    classsigninSynced?: boolean;
    groupTotal: number;
    groupPage: number;
    groupLimit: number;
    groupQuery: string;
    students: Array<{
      _id: string;
      studentId: string;
      realName: string;
      boundUserId?: number | null;
      enrollmentYear?: number | null;
      createdAt?: string | null;
      boundAt?: string | null;
      sourceBinding?: StudentSourceBindingView;
    }>;
    studentTotal: number;
    studentPage: number;
    studentLimit: number;
    studentQuery: string;
    studentFilters?: StudentFilterBootstrapValues;
    schoolTokens: Array<{ _id: string; createdAt: string; expiresAt: string | null }>;
    importSearchResults: Array<{ _id: string; studentId: string; realName: string; boundUserId: number | null }>;
    importQ: string;
    tab: 'students' | 'import' | 'groups' | 'links';
    importReport: ImportResult | null;
  };
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const activeTab = data.tab || 'students';
  const studentPage = data.studentPage || 1;
  const studentLimit = data.studentLimit || 50;
  const studentPageCount = Math.max(1, Math.ceil((data.studentTotal || 0) / studentLimit));
  const studentFilterValues = normalizeStudentFilterValues(data.studentQuery, data.studentFilters);
  const schoolStudentsHref = domainPath(`/admin/userbind/schools/${data.school._id}`);
  const schoolStudentsClearHref = `${schoolStudentsHref}?tab=students`;
  const studentPaginationParams = buildStudentFilterParams(studentFilterValues, { tab: 'students' });
  const studentPaginationBaseUrl = `${schoolStudentsHref}?${studentPaginationParams.toString()}`;
  const [renameSchoolOpen, setRenameSchoolOpen] = useState(false);
  return (
    <ModuleWorkspace
      {...USERBIND_WORKSPACE_PROPS}
      title={`学校 - ${data.school.name}`}
      actions={
        <Button type="button" variant="secondary" size="sm" onClick={() => setRenameSchoolOpen(true)}>
          <Pencil className="size-3.5" />
          重命名
        </Button>
      }
    >
      <div className="min-w-0 max-w-full overflow-x-auto">
        <MiniTabs
          items={[
            {
              value: 'students',
              label: '学生',
              count: data.studentTotal || 0,
              icon: GraduationCap,
              href: schoolStudentsClearHref,
            },
            ...(data.classsigninSynced === true
              ? []
              : [{ value: 'import', label: '导入', icon: UserPlus, href: `${schoolStudentsHref}?tab=import` }]),
            {
              value: 'groups',
              label: '用户组',
              count: data.groupTotal || 0,
              icon: Users,
              href: `${schoolStudentsHref}?tab=groups`,
            },
            {
              value: 'links',
              label: '邀请链接',
              count: (data.schoolTokens || []).length,
              icon: LinkIcon,
              href: `${schoolStudentsHref}?tab=links`,
            },
          ]}
          value={activeTab}
        />
      </div>

      <SchoolStaffSection staff={data.staff} />

      {activeTab === 'students' && (
        <div className="space-y-4">
          {data.classsigninSynced === true ? (
            <Alert tone="info" title="名册由签到系统同步维护">
              该学校已开启签到系统同步，请在签到系统中维护学生名册；OJ 端已关闭手工新增、批量导入以及修改同步学生的学号/姓名和删除入口。
            </Alert>
          ) : null}
          <StudentFilterBar
            action={schoolStudentsHref}
            values={studentFilterValues}
            clearHref={`/admin/userbind/schools/${data.school._id}?tab=students`}
            preserveStudentsTab
          />
          <Card>
            <CardHeader className="px-5 pb-3 pt-5">
              <CardTitle className="text-md">学生 ({data.studentTotal})</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">学号</TableHead>
                    <TableHead>姓名</TableHead>
                    <TableHead className="w-24">入学年</TableHead>
                    <TableHead className="w-40">绑定状态</TableHead>
                    <TableHead className="w-40">建档时间</TableHead>
                    <TableHead className="w-40">绑定时间</TableHead>
                    <TableHead className="w-56">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.students.map((s) => (
                    <TableRow key={s._id}>
                      <TableCell className="pl-5 font-mono text-sm">{s.studentId}</TableCell>
                      <TableCell>{s.realName}</TableCell>
                      <TableCell>{s.enrollmentYear || <span className="text-fg-muted">—</span>}</TableCell>
                      <TableCell>
                        {s.boundUserId && s.boundUserId > 0 ? (
                          <Badge tone="success">已绑定 UID {s.boundUserId}</Badge>
                        ) : (
                          <Badge variant="outline">未绑定</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-fg-subtle">
                        <DateTime value={s.createdAt} />
                      </TableCell>
                      <TableCell className="text-xs text-fg-subtle">
                        <DateTime value={s.boundAt} />
                      </TableCell>
                      <TableCell>
                        {data.classsigninSynced === true && s.sourceBinding?.sourceSystem === 'classsignin' ? (
                          <SyncedStudentRosterActions
                            student={s}
                            returnTo={currentUserbindReturnTo(`/admin/userbind/schools/${data.school._id}?tab=students`)}
                            showInviteToken={false}
                          />
                        ) : (
                          <StudentRosterActions
                            student={s}
                            returnTo={currentUserbindReturnTo(`/admin/userbind/schools/${data.school._id}?tab=students`)}
                            showInviteToken={false}
                          />
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                  {data.students.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={7} className="p-0">
                        <EmptyState
                          compact
                          title="没有符合当前条件的学生，请调整或清空筛选。"
                          action={(
                            <Button asChild variant="secondary" size="sm">
                              <a href={schoolStudentsClearHref}>清空筛选</a>
                            </Button>
                          )}
                        />
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
            {studentPageCount > 1 && (
              <div className="overflow-x-auto border-t border-line-subtle px-5 py-3">
                <Pagination current={studentPage} total={studentPageCount} baseUrl={studentPaginationBaseUrl} />
              </div>
            )}
          </Card>
        </div>
      )}

      {activeTab === 'import' && (
        data.classsigninSynced === true ? (
          <Alert tone="warning" title="名册由签到系统同步维护">
            该学校已开启签到系统同步，请在签到系统中维护学生名册，OJ 端已关闭手工新增与批量导入。
          </Alert>
        ) : (
          <>
            <RosterImporter
              title="导入学生到本校"
              description="批量导入会先建档；搜索导入会从已有 OJ 用户中选择，并在学号姓名精确匹配后直接绑定。"
              action={schoolStudentsHref}
              hiddenFields={{ operation: 'importText' }}
              enableSearch
              searchUrl={schoolStudentsHref}
              searchHiddenFields={{ tab: 'import' }}
              searchParamName="importQ"
              searchResults={data.importSearchResults || []}
              searchQuery={data.importQ || ''}
              searchSelectFieldName="userIds"
              searchResultHint="搜索已有 OJ 用户，选择后会导入并自动绑定"
              submitLabel="导入到学校"
            />
            {data.importReport && <ImportResultPanel report={data.importReport} />}
          </>
        )
      )}

      {activeTab === 'groups' && (
        <SchoolGroupsList
          schoolId={data.school._id}
          groups={data.groups}
          groupMetaById={data.groupMetaById}
          total={data.groupTotal || 0}
          page={data.groupPage || 1}
          pageSize={data.groupLimit || 20}
          query={data.groupQuery || ''}
        />
      )}

      {activeTab === 'links' && (
        <Card>
          <CardHeader className="px-5 pb-3 pt-5">
            <CardTitle className="flex flex-wrap items-center justify-between gap-3 text-md">
              <span className="flex items-center gap-2">
                <LinkIcon className="size-4" />
                学校邀请链接
              </span>
              <form method="post" className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="operation" value="generateLink" />
                <Input name="ttlDays" type="number" placeholder="有效天数（留空=永久）" className="max-w-40" />
                <Button type="submit" variant="secondary" size="sm">
                  生成新链接
                </Button>
              </form>
            </CardTitle>
          </CardHeader>
          <CardContent className="px-5 pb-5">
            {(data.schoolTokens || []).length === 0 ? (
              <p className="text-sm text-fg-muted">还没有该学校的邀请链接。生成一个，群发给学生；他们填学号姓名后会自动匹配并绑定。</p>
            ) : (
              <div className="space-y-2">
                {data.schoolTokens.map((t) => {
                  const url = `${origin}${domainPath(`/bind/${t._id}`)}`;
                  return (
                    <div key={t._id} className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-sunken p-3 text-xs">
                      <code className="min-w-0 flex-1 break-all font-mono">{url}</code>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          void copyInviteLink(url);
                        }}
                      >
                        <Copy className="size-3" />
                        复制
                      </Button>
                      <span className="text-fg-subtle">
                        {t.expiresAt ? (
                          <>
                            过期 <DateTime value={t.expiresAt} mode="date" />
                          </>
                        ) : (
                          '永久'
                        )}
                      </span>
                      <form method="post" action={domainPath('/admin/userbind/tokens')} className="inline-block">
                        <input type="hidden" name="operation" value="revoke" />
                        <input type="hidden" name="tokenId" value={t._id} />
                        <Button type="submit" variant="danger-soft" size="sm">
                          撤销
                        </Button>
                      </form>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}
      {renameSchoolOpen ? (
        <RenameEntityDialog
          key={data.school._id}
          open
          onClose={() => setRenameSchoolOpen(false)}
          title="重命名学校"
          action={domainPath('/admin/userbind/schools')}
          hidden={{ schoolId: data.school._id }}
          currentName={data.school.name}
          fieldLabel="学校名称"
        />
      ) : null}
    </ModuleWorkspace>
  );
}

// ─── Admin: Groups ────────────────────────────────────────────────────────

export function AdminUserbindGroupsPage() {
  const data = useBootstrap().page.data as {
    groups: Array<{ _id: string; name: string; schoolId: string; archivedAt?: string } & UserGroupAdminOwnership & UserGroupClassSigninFields>;
    schools: Array<{ _id: string; name: string }>;
    syncedSchoolIds?: string[];
    classsigninPushEnabled?: boolean;
  };
  const schoolNameById = new Map(data.schools.map((s) => [s._id, s.name]));
  const syncedSchoolSet = new Set(data.syncedSchoolIds || []);
  const pushEnabled = data.classsigninPushEnabled === true;
  const [createOpen, setCreateOpen] = useState(false);
  const [renameGroup, setRenameGroup] = useState<{ _id: string; name: string } | null>(null);
  // 归档（软删除）：默认隐藏已归档组；只有已归档的组才能永久删除（PLAN §9）。
  const [showArchived, setShowArchived] = useState(false);
  const archivedCount = data.groups.filter((g) => g.archivedAt).length;
  const visibleGroups = showArchived ? data.groups : data.groups.filter((g) => !g.archivedAt);
  return (
    <ModuleWorkspace
      {...USERBIND_WORKSPACE_PROPS}
      title="班级 / 队伍（用户组）"
      description="学校下的学生分组 — 课程班级 / 校队 / 训练队等。"
      actions={
        <div className="flex flex-wrap items-center gap-3">
          {archivedCount > 0 ? (
            <label className="flex items-center gap-1.5 text-xs text-fg-subtle">
              <Checkbox checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              显示已归档 ({archivedCount})
            </label>
          ) : null}
          <Button
            variant="primary"
            onClick={() => setCreateOpen(true)}
            disabled={data.schools.length === 0}
            title={data.schools.length === 0 ? '请先创建学校' : undefined}
          >
            <Plus className="size-3.5" />
            新建用户组
          </Button>
        </div>
      }
    >
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5">名称</TableHead>
                <TableHead>所属学校</TableHead>
                <TableHead>类型</TableHead>
                <TableHead className="w-72">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleGroups.map((g) => {
                const isReadonly = isReadonlyClassSigninGroup(g);
                const sourceMeta = formatClassSigninSourceMeta(g.sourceBinding);
                const schoolSynced = syncedSchoolSet.has(g.schoolId);
                return (
                  <TableRow key={g._id} className={g.archivedAt ? 'text-fg-muted' : undefined}>
                    <TableCell className="pl-5 font-medium">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span>{g.name}</span>
                          {g.archivedAt ? (
                            <Badge variant="outline" className="text-2xs text-fg-subtle">
                              已归档
                            </Badge>
                          ) : null}
                        </div>
                        {isReadonly && sourceMeta ? (
                          <div className="text-xs font-normal text-fg-subtle">{sourceMeta}</div>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-sm text-fg-muted">{schoolNameById.get(g.schoolId) || g.schoolId}</TableCell>
                    <TableCell>
                      {isReadonly ? (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <Badge tone="info" size="sm">
                            来自签到 · 只读
                          </Badge>
                          {g.sourceBinding?.sourceKind === 'cohort' ? (
                            <span className="text-xs text-fg-subtle">课程班</span>
                          ) : null}
                        </span>
                      ) : isTeacherOwnedGroup(g.ownerUid) ? (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <span>{teacherGroupTypeLabel(g.ownerName)}</span>
                          <GroupPushStatusBadges group={g} schoolSynced={schoolSynced} pushEnabled={pushEnabled} />
                        </span>
                      ) : (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <span>学校组</span>
                          {g.teacherAttachable === true ? (
                            <Badge tone="info" size="sm">
                              开放给老师
                            </Badge>
                          ) : null}
                          <GroupPushStatusBadges group={g} schoolSynced={schoolSynced} pushEnabled={pushEnabled} />
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      {isReadonly ? (
                        <TableActions>
                          <TableAction href={domainPath(`/admin/userbind/groups/${g._id}`)}>查看</TableAction>
                          <TableAction formAction={domainPath('/admin/userbind/groups')} icon={Copy} hidden={{ operation: 'copyToLocal', groupId: g._id }}>
                            复制为本地组
                          </TableAction>
                        </TableActions>
                      ) : (
                        <TableActions>
                          <TableAction href={domainPath(`/admin/userbind/groups/${g._id}`)}>查看</TableAction>
                          <TableAction onClick={() => setRenameGroup(g)} icon={Pencil}>
                            重命名
                          </TableAction>
                          {g.archivedAt ? (
                            <>
                              <TableAction formAction={domainPath('/admin/userbind/groups')} hidden={{ operation: 'unarchive', groupId: g._id }}>
                                恢复
                              </TableAction>
                              <TableAction
                                variant="destructive"
                                formAction={domainPath('/admin/userbind/groups')}
                                hidden={{ operation: 'delete', groupId: g._id }}
                                confirm={`确认永久删除用户组「${g.name}」？该操作无法恢复。要求：组内无成员且未被任务/课程引用。`}
                              >
                                永久删除
                              </TableAction>
                            </>
                          ) : (
                            <TableAction
                              formAction={domainPath('/admin/userbind/groups')}
                              hidden={{ operation: 'archive', groupId: g._id }}
                              confirm={`归档用户组「${g.name}」？成员关系保留，可随时恢复；归档后不再出现在选择器中。`}
                            >
                              归档
                            </TableAction>
                          )}
                        </TableActions>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
              {visibleGroups.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="py-8 text-center text-sm text-fg-muted">
                    {data.schools.length === 0
                      ? '请先在「学校」页创建一个学校，再回来创建用户组。'
                      : data.groups.length > 0
                        ? '全部用户组均已归档，勾选右上角「显示已归档」查看。'
                        : '暂无用户组，点击右上角「新建用户组」开始创建。'}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <CreateGroupDialog open={createOpen} onClose={() => setCreateOpen(false)} schools={data.schools} />
      {renameGroup ? (
        <RenameEntityDialog
          key={renameGroup._id}
          open
          onClose={() => setRenameGroup(null)}
          title="重命名用户组"
          action={domainPath('/admin/userbind/groups')}
          hidden={{ groupId: renameGroup._id }}
          currentName={renameGroup.name}
          fieldLabel="用户组名称"
        />
      ) : null}
    </ModuleWorkspace>
  );
}

function CreateGroupDialog({ open, onClose, schools }: { open: boolean; onClose: () => void; schools: Array<{ _id: string; name: string }> }) {
  const [withRoster, setWithRoster] = useState(false);
  const [roster, setRoster] = useState('');
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent size="lg" onClose={onClose}>
        <DialogHeader>
          <DialogTitle>新建用户组</DialogTitle>
        </DialogHeader>
        <form method="post" className="flex flex-col">
          <DialogBody className="space-y-4">
            <input type="hidden" name="operation" value="create" />
            <FormRow columns={2}>
              <FormField label="所属学校" required htmlFor="group-school">
                <SimpleSelect
                  id="group-school"
                  name="schoolId"
                  required
                  defaultValue=""
                  placeholder="选择学校"
                  options={[{ value: '', label: '选择学校' }, ...schools.map((s) => ({ value: s._id, label: s.name }))]}
                />
              </FormField>
              <FormField label="用户组名称" required htmlFor="group-name">
                <Input id="group-name" name="name" placeholder="如 计网2025春-1班" required autoFocus />
              </FormField>
            </FormRow>
            <FormField label="同时导入成员名单（可选）">
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={withRoster} onChange={(e) => setWithRoster(e.target.checked)} />
                  创建后立即导入一份成员名单
                </label>
                {withRoster && (
                  <Textarea
                    name="initialRoster"
                    rows={6}
                    spellCheck={false}
                    value={roster}
                    onChange={(e) => setRoster(e.target.value)}
                    className="font-mono"
                    placeholder="每行 学号 姓名，已存在的学生会被加入此组；不存在的会先在所属学校建档。"
                  />
                )}
              </div>
            </FormField>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary">创建用户组</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AdminUserbindGroupDetailPage() {
  const data = useBootstrap().page.data as {
    group: { _id: string; name: string; archivedAt?: string } & UserGroupAdminOwnership & UserGroupClassSigninFields;
    school: { _id: string; name: string } | null;
    members: Array<{
      _id: string;
      studentId: string;
      realName: string;
      boundUserId: number | null;
      boundUser?: { _id: number; uname?: string; studentId?: string; realName?: string } | null;
      sourceBinding?: StudentSourceBindingView;
    }>;
    memberTotal?: number;
    page?: number;
    membersLimit?: number;
    unboundMemberCount?: number;
    groupTokens: Array<{ _id: string; createdAt: string; expiresAt: string | null }>;
    searchResults: Array<{ _id: string; studentId: string; realName: string; boundUserId: number | null }>;
    q: string;
    importReport: ImportResult | null;
    tab?: 'overview' | 'members' | 'add';
    classsigninSynced?: boolean;
    classsigninPushEnabled?: boolean;
  };
  const memberTotal = data.memberTotal ?? data.members.length;
  const memberPage = data.page || 1;
  const memberLimit = data.membersLimit || 50;
  const memberPageCount = Math.max(1, Math.ceil(memberTotal / memberLimit));
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const activeTab = data.tab || 'overview';
  const groupHref = domainPath(`/admin/userbind/groups/${data.group._id}`);
  const isArchived = !!data.group.archivedAt;
  const isReadonly = isReadonlyClassSigninGroup(data.group);
  const sourceMeta = formatClassSigninSourceMeta(data.group.sourceBinding);
  const schoolSynced = data.classsigninSynced === true;
  const pushEnabled = data.classsigninPushEnabled === true;
  const showLocalPushStatus =
    !isReadonly && ((schoolSynced && pushEnabled && (!isTeacherOwnedGroup(data.group.ownerUid) || data.group.syncToClassSignin === true)) || data.group.lastSyncStatus != null);
  const [renameGroupOpen, setRenameGroupOpen] = useState(false);
  return (
    <ModuleWorkspace
      {...USERBIND_WORKSPACE_PROPS}
      title={
        <span className="flex flex-wrap items-center gap-2">
          {`用户组 - ${data.group.name}`}
          {isReadonly ? (
            <Badge tone="info" size="sm">
              来自签到 · 只读
            </Badge>
          ) : null}
          {isArchived ? (
            <Badge variant="outline" className="text-2xs text-fg-subtle">
              已归档
            </Badge>
          ) : null}
        </span>
      }
      description={
        isReadonly
          ? [data.school?.name, sourceMeta, isArchived ? '已归档（由签到系统同步维护）' : ''].filter(Boolean).join(' · ')
          : isArchived
            ? `${data.school?.name || ''}（已归档：不可添加成员/生成邀请，可移除成员；清空后可在列表页永久删除）`
            : data.school?.name
      }
      actions={
        isReadonly ? (
          <form method="post">
            <input type="hidden" name="operation" value="copyToLocal" />
            <input type="hidden" name="groupId" value={data.group._id} />
            <Button type="submit" variant="secondary" size="sm">
              <Copy className="size-3.5" />
              复制为本地组
            </Button>
          </form>
        ) : (
          <Button type="button" variant="secondary" size="sm" onClick={() => setRenameGroupOpen(true)}>
            <Pencil className="size-3.5" />
            重命名
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {isReadonly ? (
          <Alert tone="info" title="来自签到 · 只读用户组">
            该用户组由签到系统同步生成（只读），名称、归属、成员与邀请链接不可直接修改。如需自定义副本，请点击右上角「复制为本地组」。
          </Alert>
        ) : (
          <GroupOwnershipPanel group={data.group} submitVariant={activeTab === 'add' ? 'secondary' : 'primary'} />
        )}
        {showLocalPushStatus ? (
          <Card>
            <CardContent className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium text-fg">签到系统推送状态</span>
                <GroupPushStatusBadges group={data.group} schoolSynced={schoolSynced} pushEnabled={pushEnabled} />
                {data.group.lastSyncError ? (
                  <span className="text-xs text-danger-fg">{data.group.lastSyncError}</span>
                ) : null}
              </div>
              {data.group.lastSyncedAt ? (
                <span className="text-xs text-fg-subtle">
                  最近同步：<DateTime value={data.group.lastSyncedAt} />
                </span>
              ) : null}
            </CardContent>
          </Card>
        ) : null}
        <div className="min-w-0 max-w-full overflow-x-auto">
          <MiniTabs
            value={activeTab}
            size="md"
            aria-label="用户组详情分页"
            items={[
              { value: 'overview', label: '总览', icon: LinkIcon, href: `${groupHref}?tab=overview` },
              { value: 'members', label: '人员', count: memberTotal, icon: Users, href: `${groupHref}?tab=members` },
              // 归档组与来自签到的只读组均不可扩员
              ...(isArchived || isReadonly ? [] : [{ value: 'add', label: '添加人员', icon: UserPlus, href: `${groupHref}?tab=add` }]),
            ]}
          />
        </div>

        {activeTab === 'overview' && (
          <>
            <Panel>
              <div className="grid gap-4 sm:grid-cols-3">
                <Stat label="成员" value={memberTotal} />
                <Stat label="未绑定" value={data.unboundMemberCount || 0} />
                <Stat label="邀请链接" value={(data.groupTokens || []).length} />
              </div>
            </Panel>

            <Card>
              <CardHeader className="px-5 pb-3 pt-5">
                <CardTitle className="flex flex-wrap items-center justify-between gap-3 text-md">
                  <span className="flex items-center gap-2">
                    <LinkIcon className="size-4" />
                    用户组邀请链接
                  </span>
                  {isReadonly ? (
                    <span className="text-xs font-normal text-fg-subtle">来自签到系统的只读用户组不可生成自加入邀请链接</span>
                  ) : isArchived ? (
                    <span className="text-xs font-normal text-fg-subtle">已归档：不可生成新邀请，既有链接已失效</span>
                  ) : (
                    <form method="post" className="flex flex-wrap items-end gap-2">
                      <input type="hidden" name="operation" value="generateLink" />
                      <Input name="ttlDays" type="number" placeholder="有效天数（留空=永久）" className="w-44" />
                      <Button type="submit" variant="secondary" size="sm">
                        生成新链接
                      </Button>
                    </form>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="px-5 pb-5">
                {(data.groupTokens || []).length === 0 ? (
                  <p className="text-sm text-fg-muted">还没有该用户组的邀请链接。生成后可以发给学生自行加入并绑定。</p>
                ) : (
                  <div className="space-y-2">
                    {data.groupTokens.map((t) => {
                      const url = `${origin}${domainPath(`/bind/${t._id}`)}`;
                      return (
                        <div key={t._id} className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-sunken p-3 text-xs">
                          <code className="min-w-0 flex-1 break-all font-mono">{url}</code>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              void copyInviteLink(url);
                            }}
                          >
                            <Copy className="size-3" />
                            复制
                          </Button>
                          <span className="text-fg-subtle">
                            {t.expiresAt ? (
                              <>
                                过期 <DateTime value={t.expiresAt} mode="date" />
                              </>
                            ) : (
                              '永久'
                            )}
                          </span>
                          <form method="post" action={domainPath('/admin/userbind/tokens')} className="inline-block">
                            <input type="hidden" name="operation" value="revoke" />
                            <input type="hidden" name="tokenId" value={t._id} />
                            <Button type="submit" variant="danger-soft" size="sm">
                              撤销
                            </Button>
                          </form>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </Card>
          </>
        )}

        {activeTab === 'members' && (
          <>
            {data.importReport && <ImportResultPanel report={data.importReport} />}
            <Card>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center justify-between gap-3 text-md">
                  <span>成员 ({memberTotal})</span>
                  <form method="post">
                    <input type="hidden" name="operation" value="retryBind" />
                    <Button type="submit" variant="secondary" size="sm" disabled={(data.unboundMemberCount || 0) === 0}>
                      <RefreshCw className="size-3.5" />
                      重新尝试绑定未绑定成员
                    </Button>
                  </form>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-5">学号</TableHead>
                      <TableHead>姓名</TableHead>
                      <TableHead>绑定用户</TableHead>
                      <TableHead className="w-72">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.members.map((m) => {
                      const boundUser = m.boundUser;
                      const userMatches = boundUser
                        ? String(boundUser.studentId || '') === m.studentId && String(boundUser.realName || '') === m.realName
                        : false;
                      return (
                        <TableRow key={m._id}>
                          <TableCell className="pl-5 font-mono text-sm">{m.studentId}</TableCell>
                          <TableCell>{m.realName}</TableCell>
                          <TableCell>
                            {m.boundUserId ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge tone="success" size="sm">
                                  <UserCheck className="size-3" />
                                  已绑定
                                </Badge>
                                <a href={domainPath(`/user/${m.boundUserId}`)} className="font-mono text-xs text-brand-fg hover:underline">
                                  UID {m.boundUserId}
                                </a>
                                {boundUser?.uname && <span className="text-xs text-fg-subtle">{boundUser.uname}</span>}
                                {boundUser && !userMatches && (
                                  <Badge tone="warning" size="sm">
                                    用户资料不一致
                                  </Badge>
                                )}
                              </div>
                            ) : (
                              <Badge variant="outline" className="text-fg-muted">
                                未绑定
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1">
                              {schoolSynced && m.sourceBinding?.sourceSystem === 'classsignin' ? (
                                <SyncedStudentRosterActions
                                  student={m}
                                  returnTo={currentUserbindReturnTo(`${groupHref}?tab=members`)}
                                  showInviteToken={false}
                                />
                              ) : (
                                <StudentRosterActions
                                  student={m}
                                  returnTo={currentUserbindReturnTo(`${groupHref}?tab=members`)}
                                  showInviteToken={false}
                                />
                              )}
                              {!isReadonly ? (
                                <TableActions className="flex-wrap">
                                  <TableAction
                                    formAction=""
                                    variant="destructive"
                                    icon={UserMinus}
                                    confirm={`确认将「${m.studentId} ${m.realName}」移出用户组「${data.group.name}」？${isArchived ? '已归档用户组仍可移除成员。' : ''}`}
                                    hidden={{ operation: 'remove', studentIds: m._id }}
                                  >
                                    移出
                                  </TableAction>
                                </TableActions>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                    {data.members.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={4} className="py-6 text-center text-sm text-fg-muted">
                          {isArchived ? '该组暂无成员。已归档用户组不能再添加人员。' : '该组暂无成员。使用「添加人员」分页批量加入。'}
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
              {memberPageCount > 1 && (
                <div className="overflow-x-auto border-t border-line-subtle px-5 py-3">
                  <Pagination current={memberPage} total={memberPageCount} baseUrl={`${groupHref}?tab=members`} />
                </div>
              )}
            </Card>
          </>
        )}

        {activeTab === 'add' && (
          isReadonly ? (
            <Alert tone="warning" title="只读用户组不可添加成员">
              该用户组来自签到系统（只读），无法手工添加或批量导入成员。
            </Alert>
          ) : (
            <>
              {schoolSynced ? (
                <Alert tone="info" title="学校名册由签到系统同步维护">
                  该校已开启签到系统同步，文本导入仅支持关联花名册中已存在的学生，不会新建学生记录。
                </Alert>
              ) : null}
              <RosterImporter
                title="添加成员"
                description="名单导入会先在所属学校建档，再加入此组；搜索导入会从该学校已有学生中勾选。"
                action={groupHref}
                hiddenFields={{ operation: 'importText' }}
                enableSearch
                searchScope="school_roster"
                searchUrl={groupHref}
                searchHiddenFields={{ tab: 'add' }}
                searchResults={data.searchResults || []}
                searchQuery={data.q || ''}
                searchSelectFieldName="studentIds"
                submitLabel="加入用户组"
              />
              {data.importReport && <ImportResultPanel report={data.importReport} />}
            </>
          )
        )}
      </div>
      {renameGroupOpen ? (
        <RenameEntityDialog
          key={data.group._id}
          open
          onClose={() => setRenameGroupOpen(false)}
          title="重命名用户组"
          action={domainPath('/admin/userbind/groups')}
          hidden={{ groupId: data.group._id }}
          currentName={data.group.name}
          fieldLabel="用户组名称"
        />
      ) : null}
    </ModuleWorkspace>
  );
}

// ─── Admin: Students ──────────────────────────────────────────────────────

export function AdminUserbindStudentsPage() {
  const data = useBootstrap().page.data as {
    students: Array<{
      _id: string;
      studentId: string;
      realName: string;
      boundUserId?: number | null;
      schoolId: string;
      enrollmentYear?: number | null;
      createdAt?: string | null;
      boundAt?: string | null;
      sourceBinding?: StudentSourceBindingView;
    }>;
    total: number;
    page: number;
    pageSize: number;
    schools: Array<{ _id: string; name: string }>;
    filterSchoolId: string | null;
    filterGroupId: string | null;
    q: string | null;
    studentFilters?: StudentFilterBootstrapValues;
    syncedSchoolIds?: string[];
  };
  const page = data.page || 1;
  const pageSize = data.pageSize || 50;
  const pageCount = Math.max(1, Math.ceil((data.total || 0) / pageSize));
  const filterValues = normalizeStudentFilterValues(data.q, data.studentFilters);
  const baseParams = buildStudentFilterParams(filterValues, {
    schoolId: data.filterSchoolId,
    groupId: data.filterGroupId,
  });
  const studentsPath = domainPath('/admin/userbind/students');
  const paginationBaseUrl = `${studentsPath}?${baseParams.toString()}`;
  const clearHref = studentsPath;
  const syncedSchoolSet = new Set(data.syncedSchoolIds || []);
  const syncedSchoolNames = data.schools.filter((s) => syncedSchoolSet.has(s._id)).map((s) => s.name);
  const filterSchoolSynced = Boolean(data.filterSchoolId && syncedSchoolSet.has(data.filterSchoolId));
  return (
    <ModuleWorkspace {...USERBIND_WORKSPACE_PROPS} title="学生记录" description={`共 ${data.total} 条`}>
      {syncedSchoolSet.size > 0 ? (
        <Alert tone="info" title="名册由签到系统同步维护">
          {filterSchoolSynced
            ? '当前学校已开启签到系统同步，已同步学生的学号、姓名与删除操作在 OJ 端为只读，请在签到系统中维护。'
            : `已开启签到系统同步的学校（${syncedSchoolNames.join('、') || `${syncedSchoolSet.size} 所`}）其学生名册由签到系统同步维护，已同步学生禁止在 OJ 修改学号/姓名或删除。`}
        </Alert>
      ) : null}
      <StudentFilterBar
        action={studentsPath}
        values={filterValues}
        clearHref={clearHref}
        schools={data.schools}
        schoolId={data.filterSchoolId}
        groupId={data.filterGroupId}
      />
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5 w-40">学号</TableHead>
                <TableHead>姓名</TableHead>
                <TableHead className="w-32">入学年</TableHead>
                <TableHead className="w-40">绑定状态</TableHead>
                <TableHead className="w-40">建档时间</TableHead>
                <TableHead className="w-40">绑定时间</TableHead>
                <TableHead className="w-56">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.students.map((s) => {
                const isSyncedStudent = syncedSchoolSet.has(s.schoolId) && s.sourceBinding?.sourceSystem === 'classsignin';
                return (
                  <TableRow key={s._id}>
                    <TableCell className="pl-5 font-mono text-sm">{s.studentId}</TableCell>
                    <TableCell>{s.realName}</TableCell>
                    <TableCell>
                      {s.enrollmentYear ? (
                        <Badge variant="outline" className="font-mono text-2xs">
                          {s.enrollmentYear}
                        </Badge>
                      ) : (
                        <span className="text-sm text-fg-muted">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {s.boundUserId && s.boundUserId > 0 ? (
                        <Badge tone="success">已绑定 UID {s.boundUserId}</Badge>
                      ) : (
                        <Badge variant="outline">未绑定</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-fg-subtle">
                      <DateTime value={s.createdAt} />
                    </TableCell>
                    <TableCell className="text-xs text-fg-subtle">
                      <DateTime value={s.boundAt} />
                    </TableCell>
                    <TableCell>
                      {isSyncedStudent ? (
                        <SyncedStudentRosterActions student={s} returnTo={currentUserbindReturnTo('/admin/userbind/students')} />
                      ) : (
                        <StudentRosterActions student={s} returnTo={currentUserbindReturnTo('/admin/userbind/students')} />
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
              {data.students.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="p-0">
                    <EmptyState
                      compact
                      title="没有符合当前条件的学生，请调整或清空筛选。"
                      action={(
                        <Button asChild variant="secondary" size="sm">
                          <a href={clearHref}>清空筛选</a>
                        </Button>
                      )}
                    />
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
        {pageCount > 1 && (
          <div className="overflow-x-auto border-t border-line-subtle px-5 py-3">
            <Pagination current={page} total={pageCount} baseUrl={paginationBaseUrl} />
          </div>
        )}
      </Card>
    </ModuleWorkspace>
  );
}

export function AdminUserbindStudentsImportPage() {
  const data = useBootstrap().page.data as {
    schools: Array<{ _id: string; name: string }>;
    groups: Array<{ _id: string; name: string; schoolId: string; archivedAt?: string; origin?: 'local' | 'classsignin' }>;
    report: ImportResult | null;
    preflightInvalid: Array<{ line: number; studentId: string; reason: string }> | null;
    targetKind: 'school' | 'user_group';
    syncedSchoolIds?: string[];
  };
  const [target, setTarget] = useState<'school' | 'user_group'>(data.targetKind || 'school');
  const [schoolId, setSchoolId] = useState('');
  const [groupId, setGroupId] = useState('');
  const syncedSchoolSet = new Set(data.syncedSchoolIds || []);
  const selectedSchoolSynced = target === 'school' && schoolId !== '' && syncedSchoolSet.has(schoolId);

  return (
    <ModuleWorkspace {...USERBIND_WORKSPACE_PROPS} title="批量导入学生">
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">导入格式与校验规则</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm text-fg-muted">
          <ul className="list-disc space-y-1 pl-5">
            <li>
              每行一个学生，格式：<code className="rounded-sm bg-surface-active px-1.5 py-0.5">学号 姓名</code>（空格 / 逗号 / 分号 / Tab 任意分隔）
            </li>
            <li>
              学号：1–64 位字母/数字/<code className="rounded-sm bg-surface-active px-1.5 py-0.5">._-</code>，<strong>同一学校内不可重复</strong>
            </li>
            <li>姓名：最多 32 字符，不可为空</li>
            <li>
              以 <code className="rounded-sm bg-surface-active px-1.5 py-0.5">#</code> 开头的行会被忽略
            </li>
            <li>所有不合法行在提交前会高亮显示，不会被静默吞掉</li>
          </ul>
          <pre className="rounded-md border border-line bg-surface-sunken p-3 font-mono text-xs">
            {`202301001 张三
202301002 李四
202301003 王五明
# 注释行会被忽略`}
          </pre>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-md">选择导入目标</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              aria-pressed={target === 'school'}
              onClick={() => setTarget('school')}
              size="sm"
              className={target === 'school' ? 'border-brand bg-brand-soft text-brand-fg hover:border-brand hover:bg-brand-soft hover:text-brand-fg' : undefined}
            >
              <Building2 className="size-4" />
              导入到学校
            </Button>
            <Button
              type="button"
              variant="secondary"
              aria-pressed={target === 'user_group'}
              onClick={() => setTarget('user_group')}
              size="sm"
              className={target === 'user_group' ? 'border-brand bg-brand-soft text-brand-fg hover:border-brand hover:bg-brand-soft hover:text-brand-fg' : undefined}
            >
              <Users className="size-4" />
              导入到用户组
            </Button>
          </div>
          {target === 'school' && (
            <FormField label="目标学校" required htmlFor="imp-school">
              <SimpleSelect
                id="imp-school"
                value={schoolId}
                onValueChange={setSchoolId}
                className="max-w-md"
                placeholder="选择学校"
                options={[
                  { value: '', label: '选择学校' },
                  ...data.schools.map((s) => ({
                    value: s._id,
                    label: syncedSchoolSet.has(s._id) ? `${s.name}（签到同步）` : s.name,
                  })),
                ]}
              />
            </FormField>
          )}
          {target === 'user_group' && (
            <FormField label="目标用户组" required htmlFor="imp-group" hint="不存在的学生会先在该组所属学校建档，再加入此组">
              <SimpleSelect
                id="imp-group"
                value={groupId}
                onValueChange={setGroupId}
                className="max-w-md"
                placeholder="选择用户组"
                options={[
                  { value: '', label: '选择用户组' },
                  // 已归档组及来自签到的只读组不可作为导入目标
                  ...data.groups
                    .filter((g) => !g.archivedAt && g.origin !== 'classsignin')
                    .map((g) => ({ value: g._id, label: g.name })),
                ]}
              />
            </FormField>
          )}
        </CardContent>
      </Card>

      {selectedSchoolSynced ? (
        <Alert tone="warning" title="名册由签到系统同步维护">
          该学校已开启签到系统同步，请在签到系统中维护学生名册，OJ 端已关闭向该学校手工新增与批量导入学生。
        </Alert>
      ) : (
        <RosterImporter
          title="名单导入"
          description="提交前可在下方预览每一行的校验状态。"
          action={domainPath('/admin/userbind/students/import')}
          hiddenFields={target === 'school' ? { targetKind: 'school', schoolId } : { targetKind: 'user_group', groupId }}
          submitLabel="开始导入"
        />
      )}

      {data.report && <ImportResultPanel report={{ ...data.report, preflightInvalid: data.preflightInvalid || [] }} />}
    </ModuleWorkspace>
  );
}

// ─── Admin: Tokens ────────────────────────────────────────────────────────

const KIND_LABELS: Record<string, { label: string; tone: 'info' | 'success' | 'violet' }> = {
  student: { label: '单人', tone: 'info' },
  school: { label: '学校共享', tone: 'success' },
  user_group: { label: '用户组共享', tone: 'violet' },
};

export function AdminUserbindTokensPage() {
  const data = useBootstrap().page.data as {
    tokens: Array<{
      _id: string;
      kind: string;
      createdAt: string;
      expiresAt: string | null;
      used: boolean;
      usedBy: number | null;
      targetLabel: string;
    }>;
    kind?: string;
    unusedOnly: boolean;
    page?: number;
    pageCount?: number;
    total?: number;
  };
  const page = typeof data.page === 'number' && Number.isInteger(data.page) && data.page >= 1 ? data.page : 1;
  const pageCount = typeof data.pageCount === 'number' && Number.isInteger(data.pageCount) && data.pageCount >= 1 ? data.pageCount : 1;
  const total = typeof data.total === 'number' && Number.isInteger(data.total) && data.total >= 0 ? data.total : data.tokens.length;
  const buildTokensHref = (nextKind?: string, nextUnusedOnly?: boolean) => {
    const params = new URLSearchParams();
    if (nextKind) params.set('kind', nextKind);
    if (nextUnusedOnly) params.set('unusedOnly', '1');
    const query = params.toString();
    return domainPath(query ? `/admin/userbind/tokens?${query}` : '/admin/userbind/tokens');
  };
  const tokensBaseUrl = buildTokensHref(data.kind, data.unusedOnly);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return (
    <ModuleWorkspace {...USERBIND_WORKSPACE_PROPS} title="邀请令牌" description={`共 ${total} 条`}>
      <Card>
        <CardContent className="p-5">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <span className="shrink-0 text-sm text-fg-muted">类型:</span>
            <div className="min-w-0 max-w-full overflow-x-auto">
              <MiniTabs
                value={data.kind || 'all'}
                items={[
                  { value: 'all', label: '全部', href: buildTokensHref(undefined, data.unusedOnly) },
                  { value: 'school', label: '学校共享', href: buildTokensHref('school', data.unusedOnly) },
                  { value: 'user_group', label: '用户组共享', href: buildTokensHref('user_group', data.unusedOnly) },
                  { value: 'student', label: '单人', href: buildTokensHref('student', data.unusedOnly) },
                ]}
              />
            </div>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5">类型</TableHead>
                <TableHead>目标</TableHead>
                <TableHead>链接</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>创建时间</TableHead>
                <TableHead>过期时间</TableHead>
                <TableHead className="w-24">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.tokens.map((t) => {
                const url = `${origin}${domainPath(`/bind/${t._id}`)}`;
                const kindInfo = KIND_LABELS[t.kind] || { label: t.kind, tone: 'neutral' as const };
                return (
                  <TableRow key={t._id}>
                    <TableCell className="pl-5">
                      <Badge tone={kindInfo.tone} size="sm">{kindInfo.label}</Badge>
                    </TableCell>
                    <TableCell className="text-sm">{t.targetLabel}</TableCell>
                    <TableCell className="font-mono text-2xs">
                      <div className="flex min-w-0 flex-col items-start gap-1">
                        <a href={url} className="max-w-full min-w-0 break-all text-brand-fg hover:underline">{url}</a>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            void copyInviteLink(url);
                          }}
                        >
                          <Copy className="size-3" /> 复制
                        </Button>
                      </div>
                    </TableCell>
                    <TableCell>
                      {t.kind === 'student' ? (
                        t.used ? (
                          <Badge variant="secondary">已使用 (UID {t.usedBy})</Badge>
                        ) : (
                          <Badge variant="outline">未使用</Badge>
                        )
                      ) : (
                        <Badge variant="outline">共享中</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-fg-subtle">
                      <DateTime value={t.createdAt} />
                    </TableCell>
                    <TableCell className="text-xs text-fg-subtle">{t.expiresAt ? <DateTime value={t.expiresAt} /> : '永久'}</TableCell>
                    <TableCell>
                      <TableActions>
                        <TableAction formAction="" hidden={{ operation: 'revoke', tokenId: t._id }} variant="destructive">
                          撤销
                        </TableAction>
                      </TableActions>
                    </TableCell>
                  </TableRow>
                );
              })}
              {data.tokens.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-fg-muted">
                    暂无邀请令牌。前往学校 / 用户组详情页生成共享链接，或在学生列表为单个学生发一次性令牌。
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
        {pageCount > 1 ? (
          <div className="overflow-x-auto border-t border-line-subtle px-5 py-3">
            <Pagination current={page} total={pageCount} baseUrl={tokensBaseUrl} />
          </div>
        ) : null}
      </Card>
    </ModuleWorkspace>
  );
}

// ─── Admin: Binding requests ──────────────────────────────────────────────

export function AdminUserbindRequestsPage() {
  const data = useBootstrap().page.data as {
    requests: Array<{
      _id: string;
      userId: number;
      studentIdInput: string;
      realNameInput: string;
      schoolId: string;
      status: 'pending' | 'approved' | 'rejected';
      createdAt: string;
      claimTempUserId: number | null;
      rejectReason: string | null;
      sourceTokenId: string | null;
      targetUserGroupId: string | null;
      approvalIssue?: {
        kind: 'name_mismatch' | 'occupied';
        studentRecordId: string;
        rosterRealName: string;
        boundUserId: number | null;
      } | null;
    }>;
    total: number;
    page: number;
    pageSize: number;
    status?: string;
    schoolMap: Record<string, string>;
  };
  const pageSize = data.pageSize;
  const page = data.page;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`绑定申请的 pageSize 无效: ${String(pageSize)}`);
  }
  if (!Number.isInteger(page) || page < 1) {
    throw new RangeError(`绑定申请的 page 无效: ${String(page)}`);
  }
  if (!Number.isInteger(data.total) || data.total < 0) {
    throw new RangeError(`绑定申请的 total 无效: ${String(data.total)}`);
  }
  const pageCount = Math.max(1, Math.ceil(data.total / pageSize));
  const requestsPath = domainPath('/admin/userbind/requests');
  const requestsBaseUrl = data.status
    ? `${requestsPath}?status=${encodeURIComponent(data.status)}`
    : requestsPath;
  return (
    <ModuleWorkspace {...USERBIND_WORKSPACE_PROPS} title="绑定申请" description={`共 ${data.total} 条`}>
      <Card>
        <CardContent className="p-5">
          <div className="min-w-0 max-w-full overflow-x-auto">
            <MiniTabs
              size="md"
              value={data.status || 'all'}
              items={[
                { value: 'all', label: '全部', href: requestsPath },
                { value: 'pending', label: '待审核', href: `${requestsPath}?status=pending` },
                { value: 'approved', label: '已通过', href: `${requestsPath}?status=approved` },
                { value: 'rejected', label: '已拒绝', href: `${requestsPath}?status=rejected` },
              ]}
            />
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5">申请人</TableHead>
                <TableHead>学校</TableHead>
                <TableHead>学号</TableHead>
                <TableHead>姓名</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>提交时间</TableHead>
                <TableHead className="w-44">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.requests.map((r) => (
                <TableRow key={r._id}>
                  <TableCell className="pl-5 font-mono text-xs">UID {r.userId}</TableCell>
                  <TableCell className="text-sm">{data.schoolMap[r.schoolId] || r.schoolId.slice(0, 8)}</TableCell>
                  <TableCell className="font-mono text-sm">{r.studentIdInput}</TableCell>
                  <TableCell>
                    <div className="space-y-1">
                      <div>{r.realNameInput}</div>
                      {r.status === 'pending' && r.approvalIssue?.kind === 'name_mismatch' ? (
                        <p className="max-w-xs text-xs text-warning-fg">
                          花名册中该学号的姓名是「{r.approvalIssue.rosterRealName}」，与申请姓名不一致。请先
                          <a
                            href={domainPath(`/admin/userbind/students?q=${encodeURIComponent(r.studentIdInput)}&schoolId=${r.schoolId}`)}
                            className="underline"
                          >
                            编辑学生记录
                          </a>
                          的姓名，或驳回申请。不要直接改写申请内容。
                        </p>
                      ) : null}
                      {r.status === 'pending' && r.approvalIssue?.kind === 'occupied' ? (
                        <p className="max-w-xs text-xs text-warning-fg">
                          该学号已绑定账号 UID {r.approvalIssue.boundUserId}。请先到
                          <a
                            href={domainPath(`/admin/userbind/students?q=${encodeURIComponent(r.studentIdInput)}&schoolId=${r.schoolId}`)}
                            className="underline"
                          >
                            学生记录
                          </a>
                          解绑，或驳回申请。不要直接改写申请内容。
                        </p>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell>
                    {r.claimTempUserId ? (
                      <Badge variant="outline" className="text-2xs">
                        认领临时账号 UID {r.claimTempUserId}
                      </Badge>
                    ) : r.sourceTokenId ? (
                      <Badge variant="outline" className="text-2xs">
                        {r.targetUserGroupId ? '用户组链接' : '学校链接'}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-2xs">
                        手动申请
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {r.status === 'pending' && <Badge tone="warning">待审核</Badge>}
                    {r.status === 'approved' && <Badge tone="success">通过</Badge>}
                    {r.status === 'rejected' && (
                      <Badge tone="danger" title={r.rejectReason || ''}>
                        拒绝
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-fg-subtle">
                    <DateTime value={r.createdAt} />
                  </TableCell>
                  <TableCell>
                    {r.status === 'pending' && (
                      <TableActions>
                        <TableAction formAction="" hidden={{ operation: 'approve', requestId: r._id }} variant="primary">
                          通过
                        </TableAction>
                        <form
                          method="post"
                          className="inline-block"
                          onSubmit={async (e) => {
                            e.preventDefault();
                            const form = e.currentTarget;
                            const reason = await promptDialog('驳回理由（必填）：');
                            if (reason === null) return;
                            if (!reason.trim()) {
                              await alertDialog('请填写驳回理由');
                              return;
                            }
                            const reasonInput = form.querySelector('input[name=reason]');
                            if (!(reasonInput instanceof HTMLInputElement)) return;
                            reasonInput.value = reason;
                            form.submit();
                          }}
                        >
                          <input type="hidden" name="operation" value="reject" />
                          <input type="hidden" name="requestId" value={r._id} />
                          <input type="hidden" name="reason" value="" />
                          <Button type="submit" variant="danger-soft" size="sm">
                            驳回
                          </Button>
                        </form>
                      </TableActions>
                    )}
                    {r.status === 'rejected' && r.rejectReason && (
                      <span className="text-xs text-fg-subtle" title={r.rejectReason}>
                        理由: {r.rejectReason.length > 20 ? `${r.rejectReason.slice(0, 20)}…` : r.rejectReason}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {data.requests.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-sm text-fg-muted">
                    暂无绑定申请。
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
        {pageCount > 1 ? (
          <div className="overflow-x-auto border-t border-line-subtle px-5 py-3">
            <Pagination current={page} total={pageCount} baseUrl={requestsBaseUrl} />
          </div>
        ) : null}
      </Card>
    </ModuleWorkspace>
  );
}

// ─── Student-facing pages ─────────────────────────────────────────────────

export function UserBindPage() {
  const data = useBootstrap().page.data as {
    schools: Array<{ _id: string; name: string }>;
    alreadyBound: boolean;
    currentStudentId: string | null;
    currentRealName: string | null;
    hasPending: boolean;
    signing?: { title: string; schoolId: string; returnTo: string };
    classsigninSync?: {
      mode?: 'disabled' | 'shadow' | 'enabled';
      enabled?: boolean;
      syncedSchoolIds?: string[];
      schoolSynced?: boolean;
      healthy?: boolean;
      lastFullyAppliedAt?: string | null;
    };
  };
  const [selectedSchoolId, setSelectedSchoolId] = useState(data.signing?.schoolId || '');

  if (data.alreadyBound) {
    return (
      <Page width="form">
        <PageHeader title="绑定学生身份" />
        <Panel title="身份已绑定">
          <div className="flex flex-col gap-2 text-sm">
            <p>
              你的账号已经绑定到学号 <span className="font-mono font-semibold">{data.currentStudentId}</span>
            </p>
            <p>
              姓名：<span className="font-semibold">{data.currentRealName}</span>
            </p>
            <p className="text-fg-muted">绑定后无法修改。如需变更，请联系管理员。</p>
          </div>
        </Panel>
      </Page>
    );
  }

  const syncInfo = data.classsigninSync;
  const syncEnabled = syncInfo?.enabled === true;
  const syncedSchoolSet = new Set(syncInfo?.syncedSchoolIds || []);
  const showSyncNotice =
    syncEnabled
    && (data.signing
      ? syncInfo.schoolSynced === true || syncedSchoolSet.has(data.signing.schoolId)
      : selectedSchoolId !== ''
        ? syncedSchoolSet.has(selectedSchoolId)
        : syncInfo.schoolSynced === true || syncedSchoolSet.size > 0);

  return (
    <Page width="form">
      <PageHeader
        title="绑定学生身份"
        description={data.signing ? '登录已完成。核对学生身份后，会自动返回知情书签署。' : '填写学校、学号和姓名。与花名册一致则立即绑定；对不上再提交管理员审核。'}
      />
      {data.signing ? <Alert tone="info" title={data.signing.title}>请填写花名册中的学号和姓名。匹配失败请联系管理员补录或更正。</Alert> : null}
      {showSyncNotice ? (
        <Alert tone={syncInfo?.healthy === false ? 'warning' : 'info'} title="名册由签到系统同步维护">
          <div className="space-y-1">
            <p>
              名册最近同步时间：
              {syncInfo?.lastFullyAppliedAt ? <DateTime value={syncInfo.lastFullyAppliedAt} /> : '尚未完成首次同步'}
              {syncInfo?.healthy === false ? '（最近一次同步异常，如刚录入名单请稍后再试）' : ''}
            </p>
            <p>若未命中名册，请先核对学号和姓名是否与签到系统完全一致，或联系老师在签到系统中录入/更新后再试。</p>
          </div>
        </Alert>
      ) : null}
      {data.hasPending ? (
        <Alert tone="warning" title="你已有待审核的申请">
          {data.signing ? '已有申请不代表已绑定，仍需按本次花名册核对身份。' : <>请耐心等待管理员审核。你可以前往「
          <a href={domainPath('/userbind/applications')} className="text-fg underline">
            我的申请
          </a>
          」查看进度。若学号姓名已在花名册中，提交仍会立即绑定。</>}
        </Alert>
      ) : null}
      <Panel>
        <form method="post" className="flex flex-col gap-5">
          {data.signing ? <input type="hidden" name="collectSign" value={data.signing.returnTo} /> : null}
          <FormField label="学校" required htmlFor="bind-school">
            <SimpleSelect
              id="bind-school"
              name="schoolId"
              required
              value={selectedSchoolId}
              onValueChange={setSelectedSchoolId}
              disabled={!!data.signing}
              placeholder="选择学校"
              options={[{ value: '', label: '选择学校' }, ...data.schools.map((s) => ({ value: s._id, label: s.name }))]}
            />
          </FormField>
          <FormRow columns={2}>
            <FormField label="学号" required htmlFor="bind-studentId">
              <Input id="bind-studentId" name="studentId" required className={data.signing ? 'text-lg md:text-sm' : undefined} />
            </FormField>
            <FormField label="姓名" required htmlFor="bind-realName">
              <Input id="bind-realName" name="realName" required className={data.signing ? 'text-lg md:text-sm' : undefined} />
            </FormField>
          </FormRow>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {!data.signing ? <a href={domainPath('/userbind/applications')} className="text-xs text-fg-subtle hover:underline">
              查看我的申请记录 →
            </a> : null}
            <Button type="submit" variant="primary">{data.signing ? '绑定并继续签署' : '绑定'}</Button>
          </div>
        </form>
      </Panel>
    </Page>
  );
}

/**
 * /userbind/applications — student's full application history.
 */
export function UserBindApplicationsPage() {
  const data = useBootstrap().page.data as {
    requests: Array<{
      _id: string;
      studentIdInput: string;
      realNameInput: string;
      schoolId: string;
      status: 'pending' | 'approved' | 'rejected';
      createdAt: string;
      reviewedAt: string | null;
      rejectReason: string | null;
      sourceTokenId: string | null;
      targetUserGroupId: string | null;
      claimTempUserId: number | null;
    }>;
    schoolMap: Record<string, string>;
    groupMap: Record<string, string>;
    alreadyBound: boolean;
    currentStudentId: string | null;
    currentRealName: string | null;
  };
  return (
    <Page width="wide">
      <PageHeader
        title="我的申请"
        description="所有绑定申请的状态、审核结果和驳回理由都在这里。"
        actions={data.alreadyBound ? undefined : (
          <Button asChild variant="primary" size="sm">
            <a href={domainPath('/userbind')}>提交新申请</a>
          </Button>
        )}
      />

      {data.alreadyBound ? (
        <Alert tone="success" title="当前已绑定">
          学号 <span className="font-mono text-fg">{data.currentStudentId}</span> · {data.currentRealName}
        </Alert>
      ) : null}

      {data.requests.length === 0 ? (
        <EmptyState
          icon={<ListChecks />}
          title="你还没有提交过任何绑定申请。"
          action={data.alreadyBound ? undefined : (
            <Button asChild variant="secondary">
              <a href={domainPath('/userbind')}>现在去申请</a>
            </Button>
          )}
        />
      ) : (
        <div className="flex flex-col gap-3">
          {data.requests.map((r) => {
            const schoolName = data.schoolMap[r.schoolId] || `学校 ID ${r.schoolId.slice(0, 8)}`;
            const groupName = r.targetUserGroupId ? data.groupMap[r.targetUserGroupId] || '' : '';
            return (
              <Panel key={r._id} className={r.status === 'rejected' ? 'border-danger-line' : undefined}>
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="min-w-0 break-all font-mono text-sm">{r.studentIdInput}</span>
                        <span className="min-w-0 break-all text-sm">{r.realNameInput}</span>
                      </div>
                      <p className="text-xs text-fg-subtle">
                        {schoolName}
                        {groupName && ` · 加入用户组「${groupName}」`}
                        {r.claimTempUserId && ` · 认领临时账号 UID ${r.claimTempUserId}`}
                      </p>
                    </div>
                    <div className="shrink-0">
                      {r.status === 'pending' ? <Badge tone="warning">待审核</Badge> : null}
                      {r.status === 'approved' ? <Badge tone="success">已通过</Badge> : null}
                      {r.status === 'rejected' ? <Badge tone="danger">已驳回</Badge> : null}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-fg-subtle">
                    <span>
                      提交：
                      <DateTime value={r.createdAt} />
                    </span>
                    {r.reviewedAt ? (
                      <span>
                        审核：
                        <DateTime value={r.reviewedAt} />
                      </span>
                    ) : null}
                  </div>
                  {r.status === 'rejected' && r.rejectReason ? (
                    <div className="rounded-md border border-danger-line bg-danger-soft p-3">
                      <p className="text-xs font-medium text-danger-fg">驳回理由</p>
                      <p className="mt-0.5 text-sm text-fg">{r.rejectReason}</p>
                    </div>
                  ) : null}
                </div>
              </Panel>
            );
          })}
        </div>
      )}
    </Page>
  );
}

/**
 * /bind/:token — 3-kind landing page.
 */
export function UserBindLandingPage() {
  const bs = useBootstrap();
  const data = bs.page.data as {
    token: string;
    signedIn: boolean;
    kind: 'student' | 'school' | 'user_group' | null;
    error?: string;
    errorMessage?: string;
    student?: { _id: string; studentId: string; realName: string; boundUserId: number | null } | null;
    school?: { _id: string; name: string } | null;
    group?: { _id: string; name: string } | null;
    groups?: Array<{ _id: string; name: string }>;
    inviter?: { uid: number; uname: string } | null;
    tokenInfo?: { createdAt: string; expiresAt: string | null; used?: boolean };
  };
  const loginBase = domainPath(bs.urls?.login || '/login');
  const loginRedirectHref = `${loginBase}${loginBase.includes('?') ? '&' : '?'}redirect=${encodeURIComponent(domainPath(`/bind/${data.token}`))}`;

  if (data.error) {
    return (
      <Page width="form">
        <PageHeader title="邀请链接不可用" />
        <Alert tone="danger" title={data.errorMessage || '邀请链接不可用'}>
          如有疑问请联系管理员重新发放邀请。
        </Alert>
      </Page>
    );
  }

  const expiresLabel: ReactNode = data.tokenInfo?.expiresAt ? <DateTime value={data.tokenInfo.expiresAt} /> : '永久';
  const createdLabel: ReactNode = data.tokenInfo?.createdAt ? <DateTime value={data.tokenInfo.createdAt} /> : '';

  if (data.kind === 'student' && !data.student) {
    return (
      <Page width="form">
        <PageHeader title="邀请链接不可用" />
        <Alert tone="danger" title="这份单人邀请对应的学生记录已经不存在。">
          如有疑问请联系管理员重新发放邀请。
        </Alert>
      </Page>
    );
  }

  if (data.kind === 'student' && data.student) {
    return (
      <Page width="form">
        <PageHeader title="学生身份绑定" />
        <Panel>
          <div className="flex flex-col gap-5">
            <FormSection title="学生信息">
              <div className="flex flex-col gap-1.5 rounded-md border border-line bg-surface-sunken p-4 text-sm">
                <KeyValueRow k="学号" v={data.student.studentId} mono />
                <KeyValueRow k="姓名" v={data.student.realName} />
                <KeyValueRow k="学校" v={data.school?.name || '—'} />
                {data.groups && data.groups.length > 0 ? (
                  <div className="flex items-start gap-2 pt-1">
                    <span className="w-16 shrink-0 text-xs text-fg-subtle">用户组</span>
                    <div className="flex min-w-0 flex-wrap gap-1">
                      {data.groups.map((g) => (
                        <Badge key={g._id} variant="outline" size="sm">
                          {g.name}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            </FormSection>
            <FormSection title="邀请来源">
              <div className="flex flex-col gap-1.5 rounded-md border border-line bg-surface-sunken p-4 text-sm">
                <KeyValueRow k="邀请人" v={data.inviter ? `${data.inviter.uname} (UID ${data.inviter.uid})` : '系统'} />
                <KeyValueRow k="创建时间" v={createdLabel} />
                <KeyValueRow k="过期时间" v={expiresLabel} />
              </div>
            </FormSection>
            <Alert tone="warning">
              确认绑定后，你的账号将设置上述学号、姓名、学校和用户组。<strong>绑定后不可修改</strong>。如信息不符请联系管理员。
            </Alert>
            {data.signedIn ? (
              <form method="post">
                <Button type="submit" variant="primary" className="w-full">
                  确认绑定
                </Button>
              </form>
            ) : (
              <Button asChild variant="primary" className="w-full">
                <a href={loginRedirectHref}>登录后绑定</a>
              </Button>
            )}
          </div>
        </Panel>
      </Page>
    );
  }

  const kindLabel = data.kind === 'school' ? '加入学校' : '加入用户组';
  const targetName = data.kind === 'school' ? data.school?.name : data.group?.name;
  return (
    <Page width="form">
      <PageHeader title={kindLabel} />
      <Panel>
        <div className="flex flex-col gap-5">
          <FormSection title="邀请详情">
            <div className="flex flex-col gap-1.5 rounded-md border border-line bg-surface-sunken p-4 text-sm">
              <KeyValueRow k={data.kind === 'school' ? '学校' : '用户组'} v={targetName || '—'} />
              {data.kind === 'user_group' ? <KeyValueRow k="所属学校" v={data.school?.name || '—'} /> : null}
              <KeyValueRow k="邀请人" v={data.inviter ? `${data.inviter.uname} (UID ${data.inviter.uid})` : '系统'} />
              <KeyValueRow k="创建时间" v={createdLabel} />
              <KeyValueRow k="过期时间" v={expiresLabel} />
            </div>
          </FormSection>
          <FormSection title="验证你的身份" description="填写你的学号和姓名，系统会自动在该学校的学生名单中查找匹配。">
            {data.signedIn ? (
              <form method="post" className="flex flex-col gap-3">
                <FormRow columns={2}>
                  <FormField label="学号" required htmlFor="land-sid">
                    <Input id="land-sid" name="studentId" required />
                  </FormField>
                  <FormField label="姓名" required htmlFor="land-name">
                    <Input id="land-name" name="realName" required />
                  </FormField>
                </FormRow>
                <Button type="submit" variant="primary" className="w-full">
                  {data.kind === 'school' ? '验证并加入学校' : '验证并加入用户组'}
                </Button>
              </form>
            ) : (
              <Button asChild variant="primary" className="w-full">
                <a href={loginRedirectHref}>登录后继续</a>
              </Button>
            )}
          </FormSection>
          <Alert tone="warning">
            {data.kind === 'school'
              ? '若名单中找不到匹配学生，将自动转入"申请学生身份"流程，由管理员审核。'
              : '若名单中找不到匹配学生，将自动转入申请流程，审核通过后会一并加入此用户组。'}
          </Alert>
        </div>
      </Panel>
    </Page>
  );
}

function KeyValueRow({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <span className="w-16 shrink-0 text-xs text-fg-subtle">{k}</span>
      <span className={mono ? 'min-w-0 break-all font-mono text-sm' : 'min-w-0 break-all text-sm'}>{v}</span>
    </div>
  );
}

export function UserBindSuccessPage() {
  const data = useBootstrap().page.data as {
    studentRecord: { studentId: string; realName: string };
    school: { name: string };
    joinedGroupId?: string | null;
    wasAlreadyBound?: boolean;
  };
  return (
    <Page width="form">
      <PageHeader title={data.wasAlreadyBound ? '已加入' : '绑定成功'} />
      <Alert tone="success" title={data.wasAlreadyBound ? '已加入' : '绑定成功'}>
        <div className="flex flex-col gap-2 text-sm text-fg">
          <p>
            学校：<span className="font-semibold">{data.school?.name}</span>
          </p>
          <p>
            学号：<span className="font-mono">{data.studentRecord.studentId}</span>
          </p>
          <p>
            姓名：<span className="font-semibold">{data.studentRecord.realName}</span>
          </p>
          {data.joinedGroupId ? <p className="text-xs text-fg-subtle">已加入用户组。</p> : null}
        </div>
      </Alert>
      <Button asChild variant="primary" className="w-full">
        <a href={domainPath('/')}>前往首页</a>
      </Button>
    </Page>
  );
}

/**
 * /userbind/claim — 2-step temp account claim.
 */
export function UserBindClaimPage() {
  const data = useBootstrap().page.data as {
    step: 1 | 2;
    schools: Array<{ _id: string; name: string }>;
    schoolLocked: boolean;
    candidates: Array<{ uid: number; uname: string; createdAt: string; schoolId: string | null }> | null;
    studentIdInput?: string;
    realNameInput?: string;
    currentStudentId: string | null;
    currentRealName: string | null;
  };
  const claimUrl = domainPath('/userbind/claim');

  return (
    <Page width="form">
      <PageHeader
        title="认领临时账号"
        description="如果你之前用临时账号参加过考试，可以在这里把那些考试记录归到你当前账号下。两步完成 — 不需要手动记 UID。"
      />

      {data.step === 1 ? (
        <Panel title="第 1 步：填写学号 + 姓名">
          <form method="post" className="flex flex-col gap-5">
            <input type="hidden" name="action" value="lookup" />
            <FormRow columns={2}>
              <FormField label="学号" required htmlFor="claim-sid">
                <Input id="claim-sid" name="studentId" defaultValue={data.currentStudentId || ''} required />
              </FormField>
              <FormField label="姓名" required htmlFor="claim-name">
                <Input id="claim-name" name="realName" defaultValue={data.currentRealName || ''} required />
              </FormField>
            </FormRow>
            <Button type="submit" variant="primary">查找匹配的临时账号</Button>
          </form>
        </Panel>
      ) : null}

      {data.step === 2 ? (
        <Panel title="第 2 步：选择要认领的临时账号">
          {(data.candidates || []).length === 0 ? (
            <div className="flex flex-col gap-3">
              <Alert tone="warning">
                没有找到与「{data.studentIdInput} {data.realNameInput}」匹配的临时账号。请联系管理员协助。
              </Alert>
              <div>
                <Button asChild variant="secondary" size="sm">
                  <a href={claimUrl}>重新搜索</a>
                </Button>
              </div>
            </div>
          ) : (
            <form method="post" className="flex flex-col gap-5">
              <input type="hidden" name="action" value="submit" />
              <input type="hidden" name="studentId" value={data.studentIdInput || ''} />
              <input type="hidden" name="realName" value={data.realNameInput || ''} />
              <FormField label="选择临时账号" required htmlFor="claim-temp-select" hint={`找到 ${data.candidates!.length} 个匹配账号`}>
                <SimpleSelect
                  id="claim-temp-select"
                  name="tempUserId"
                  required
                  defaultValue=""
                  placeholder="请选择…"
                  options={[
                    { value: '', label: '请选择…' },
                    ...data.candidates!.map((c) => ({
                      value: String(c.uid),
                      label: `UID ${c.uid} · ${c.uname}`,
                    })),
                  ]}
                />
              </FormField>
              <FormField label="学校" required htmlFor="claim-school-select" hint={data.schoolLocked ? '已根据你当前的学校锁定' : undefined}>
                <SimpleSelect
                  id="claim-school-select"
                  name="schoolId"
                  required
                  disabled={data.schoolLocked}
                  defaultValue={data.schoolLocked ? data.schools[0]?._id || '' : ''}
                  placeholder="请选择…"
                  options={[
                    ...(!data.schoolLocked ? [{ value: '', label: '请选择…' }] : []),
                    ...data.schools.map((s) => ({ value: s._id, label: s.name })),
                  ]}
                />
              </FormField>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="primary">提交认领申请</Button>
                <Button asChild variant="secondary">
                  <a href={claimUrl}>重新搜索</a>
                </Button>
              </div>
            </form>
          )}
        </Panel>
      ) : null}
    </Page>
  );
}
