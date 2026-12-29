import { isRecord } from '@hydrooj/common';
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArchiveRestore,
  Ban,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileUp,
  KeyRound,
  Link2Off,
  LogOut,
  Pencil,
  Plus,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCog,
  Users,
  X,
} from 'lucide-react';
import { AdminPage } from '@/components/admin/admin-page';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DataTable, type Column } from '@/components/ui/data-table';
import { confirmDialog, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/display';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField, FormRow, FormSection } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { PageTabs } from '@/components/ui/page-tabs';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  ADMIN_ACCOUNTS_ENDPOINT,
  adminAccountAuditImpactLabel,
  adminAccountSemanticValueLabel,
  buildAdminAccountDetailHref,
  buildAdminAccountDetailStateHref,
  buildAdminAccountFiltersClearHref,
  buildAdminAccountListHref,
  isAdminAccountPermissionsView,
  isAdminAccountDateField,
} from '@/lib/admin-account-ui';
import { useBootstrap } from '@/lib/bootstrap';
import { copyTextToClipboard } from '@/lib/clipboard';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { formatDateTime, makeInitials, replaceRouteTokens } from '@/lib/format';
import { hasPriv, PRIV } from '@/lib/perms';

const ENDPOINT = ADMIN_ACCOUNTS_ENDPOINT;
const VIRTUAL_ACCOUNTS_ENDPOINT = '/admin/accounts/virtual';
const VIRTUAL_UNAME_MAX_LENGTH = 60;
const VIRTUAL_BIO_MAX_LENGTH = 2000;

interface VirtualAccountView {
  uid: number;
  uname: string;
  bio: string;
  active: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}

interface AccountRow {
  uid: number;
  username: string;
  email: string;
  displayName: string;
  status: 'enabled' | 'disabled';
  school: string;
  studentId: string;
  priv: number;
  registeredAt: string | null;
  lastLoginAt: string | null;
  avatarUrl: string;
  isAdmin: boolean;
  isVirtual?: boolean;
  virtualDisabledAt?: string | null;
  virtualRevision?: number;
  bio?: string;
  hasTfa: boolean;
  hasWebAuthn: boolean;
  oauthProviders: string[];
  binding: null | { studentId: string; realName: string; enrollmentYear?: number | null };
  protected: boolean;
}

interface AccountDetail {
  account: AccountRow & {
    profileVersion: string;
    avatar: string;
    qq: string;
    gender: number;
    bio: string;
    registrationIps: string[];
    lastLoginIp: string;
    disabled: null | { at: string | null; by: number | null; previousPriv: number };
    banReason: string;
  };
  security: {
    hasTfa: boolean;
    authenticators: Array<{
      name: string;
      registeredAt: string | null;
      credentialType: string;
      deviceType: string;
      attachment: string;
    }>;
    oauth: Array<{ platform: string }>;
    sessions: Array<{
      createdAt: string | null;
      updatedAt: string | null;
      createdIp: string;
      updatedIp: string;
      userAgent: string;
    }>;
    apiTokens: Array<{
      id: string;
      display: string;
      label: string;
      channels: string[];
      createdAt: string | null;
      lastUsedAt: string | null;
      expiresAt: string | null;
      revoked: boolean;
    }>;
  };
  memberships: Array<{ domainId: string; domainName: string; role: string }>;
  groups: Array<{ domainId: string; name: string }>;
  binding: { available: boolean; student: Record<string, unknown> | null };
  related: {
    submissionCount: number;
    acceptedCount: number;
    ownedProblems: number;
    links: { submissions: string; ownedProblems: string };
  };
  activity: Array<{ time?: string; operateIp?: string; ua?: string }>;
  audit: Array<{
    _id?: string;
    type?: string;
    time?: string;
    operator?: number;
    operateIp?: string;
    result?: string;
    before?: unknown;
    after?: unknown;
    impact?: string;
    error?: { message?: string };
    progress?: unknown;
    detail?: unknown;
    targetUid?: number;
    targetUids?: number[];
  }>;
}

interface AccountFilters {
  q: string;
  status: string;
  accountType?: string;
  admin: string;
  security: string;
  binding: string;
  groupDomain: string;
  group: string;
  roleDomain: string;
  role: string;
  registeredFrom: string;
  registeredTo: string;
  loginFrom: string;
  loginTo: string;
  sort: string;
  order: string;
}

interface AccountMetadata {
  domains: Array<{ id: string; name: string }>;
  groups: Array<{ name: string; count: number }>;
  roles: string[];
  groupDomain: string;
  roleDomain: string;
  privileges: Array<{ key: string; value: number }>;
  defaultPriv: number;
  bulkLimit: number;
  superadminUid: number;
  timeZone: string;
}

interface AdminAccountsData {
  accounts: AccountRow[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  filters: AccountFilters;
  bindingAvailable: boolean;
  metadata: AccountMetadata;
}

interface AdminAccountDetailData {
  detail: AccountDetail;
  metadata: AccountMetadata;
  returnTo: string;
}

interface PendingAction {
  title: string;
  description: string;
  impact: string;
  before: unknown;
  after: unknown;
  fields: Record<string, string>;
  confirmLabel?: string;
  destructive?: boolean;
  requirePassword?: boolean;
}

interface ImportPreview {
  rows: Array<{
    line: number;
    email: string;
    username: string;
    displayName: string;
    passwordPresent: boolean;
    status: 'ok' | 'invalid' | 'duplicate';
    message: string;
  }>;
  summary: { total: number; ready: number; invalid: number };
}

async function postOperation<T = Record<string, unknown>>(fields: Record<string, string>): Promise<T> {
  const response = await fetchHydroResponse(domainPath(ENDPOINT), {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body: new URLSearchParams(fields),
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, '账号操作失败'));
  const payload: unknown = await response.json().catch((error) => {
    throw new Error(`服务器返回了无法解析的响应：${error instanceof Error ? error.message : String(error)}`);
  });
  return payload as T;
}

function parseVirtualAccountView(raw: unknown): VirtualAccountView | null {
  if (!isRecord(raw)) return null;
  const uid = raw.uid;
  const uname = raw.uname;
  const bio = raw.bio;
  const active = raw.active;
  const revision = raw.revision;
  if (
    typeof uid !== 'number'
    || !Number.isSafeInteger(uid)
    || uid <= 0
    || typeof uname !== 'string'
    || typeof bio !== 'string'
    || typeof active !== 'boolean'
    || typeof revision !== 'number'
    || !Number.isSafeInteger(revision)
    || revision < 1
  ) {
    return null;
  }
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : '';
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : createdAt;
  const disabledAt = typeof raw.disabledAt === 'string' ? raw.disabledAt : null;
  return { uid, uname, bio, active, revision, createdAt, updatedAt, disabledAt };
}

function parseVirtualMutationItem(payload: unknown): VirtualAccountView {
  if (isRecord(payload)) {
    const item = parseVirtualAccountView(payload.item);
    if (item) return item;
  }
  throw new Error('服务器返回的虚拟账号响应格式无效');
}

async function fetchVirtualAccountByUid(uid: number): Promise<VirtualAccountView> {
  const response = await fetchHydroResponse(domainPath(VIRTUAL_ACCOUNTS_ENDPOINT), {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, '读取虚拟账号详情失败'));
  const payload: unknown = await response.json().catch((error) => {
    throw new Error(`服务器返回了无法解析的响应：${error instanceof Error ? error.message : String(error)}`);
  });
  if (!isRecord(payload) || !Array.isArray(payload.items)) {
    throw new Error('虚拟账号目录响应格式无效');
  }
  for (const entry of payload.items) {
    const view = parseVirtualAccountView(entry);
    if (view && view.uid === uid) return view;
  }
  throw new Error(`未找到虚拟账号 UID ${uid}，请刷新后重试`);
}

function virtualViewToAccountRow(view: VirtualAccountView, existing?: AccountRow): AccountRow {
  return {
    uid: view.uid,
    username: view.uname,
    email: existing?.email || `virtual-${view.uid}@virtual.krypton.invalid`,
    displayName: '',
    status: view.active ? 'enabled' : 'disabled',
    school: '',
    studentId: '',
    priv: 0,
    registeredAt: view.createdAt || existing?.registeredAt || null,
    lastLoginAt: null,
    avatarUrl: existing?.avatarUrl || '',
    isAdmin: false,
    isVirtual: true,
    virtualDisabledAt: view.disabledAt,
    virtualRevision: view.revision,
    bio: view.bio,
    hasTfa: false,
    hasWebAuthn: false,
    oauthProviders: [],
    binding: null,
    protected: false,
  };
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const configured = (
    window.__KRYPTON_BOOTSTRAP__?.page?.data as { metadata?: { timeZone?: unknown } } | undefined
  )?.metadata?.timeZone;
  const timeZone = typeof configured === 'string' && configured ? configured : 'Asia/Shanghai';
  return formatDateTime(date, 'zh-CN', timeZone);
}

function accountHref(patch: Record<string, string | number | null | undefined>): string {
  return domainPath(buildAdminAccountListHref(window.location.href, patch));
}

function accountDetailHref(uid: number, accountType?: string): string {
  const current = new URL(window.location.href);
  if (accountType && accountType !== 'all' && !current.searchParams.has('accountType')) {
    current.searchParams.set('accountType', accountType);
  }
  return domainPath(buildAdminAccountDetailHref(current.href, uid));
}

function detailHref(patch: Record<string, string | number | null | undefined>): string {
  return buildAdminAccountDetailStateHref(window.location.href, patch);
}

function exportHref(selected?: number[]): string {
  const url = new URL(window.location.href);
  url.pathname = domainPath(ENDPOINT);
  url.searchParams.delete('page');
  url.searchParams.delete('uid');
  url.searchParams.set('format', 'csv');
  if (selected?.length) url.searchParams.set('selected', selected.join(','));
  else url.searchParams.delete('selected');
  return `${url.pathname}${url.search}`;
}

function virtualAccountProfileHref(userDetailTemplate: string | undefined, uid: number): string {
  return domainPath(replaceRouteTokens(userDetailTemplate || '/user/__UID__', { UID: String(uid) }));
}

function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

function privilegeLabel(key: string): string {
  const labels: Record<string, string> = {
    PRIV_EDIT_SYSTEM: '系统管理',
    PRIV_SET_PERM: '权限配置',
    PRIV_USER_PROFILE: '用户资料管理',
    PRIV_REGISTER_USER: '注册用户',
    PRIV_READ_PROBLEM_DATA: '读取全部题目数据',
    PRIV_READ_PROBLEM_DATA_SELF: '读取自有题目数据',
    PRIV_READ_RECORD_CODE: '读取提交代码',
    PRIV_VIEW_HIDDEN_RECORD: '查看隐藏提交',
    PRIV_JUDGE: '评测管理',
    PRIV_CREATE_DOMAIN: '创建域',
    PRIV_VIEW_ALL_DOMAIN: '查看所有域',
    PRIV_MANAGE_ALL_DOMAIN: '管理所有域',
    PRIV_REJUDGE: '重判',
    PRIV_VIEW_USER_SECRET: '查看用户私密信息',
    PRIV_VIEW_JUDGE_STATISTICS: '查看评测统计',
    PRIV_UNLIMITED_ACCESS: '不限访问频率',
    PRIV_VIEW_SYSTEM_NOTIFICATION: '查看系统通知',
    PRIV_SEND_MESSAGE: '发送消息',
    PRIV_CREATE_FILE: '创建文件',
    PRIV_UNLIMITED_QUOTA: '不限配额',
    PRIV_DELETE_FILE: '删除文件',
    PRIV_MOD_BADGE: '管理徽章',
    PRIV_MANAGE_PUBLIC_MINDMAP: '公共知识导图管理',
  };
  return labels[key] || key.replace(/^PRIV_/, '').toLocaleLowerCase().replaceAll('_', ' ');
}

function privilegeDescription(key: string): string | null {
  const descriptions: Record<string, string> = {
    PRIV_MANAGE_PUBLIC_MINDMAP: '全局公共导图管理权限（可在 /admin/mindmap 管理全部公共知识导图）',
  };
  return descriptions[key] || null;
}

const STRUCTURED_FIELD_LABELS: Record<string, string> = {
  _id: '记录 ID',
  action: '操作',
  active: '是否启用',
  activeUid: '当前账号 UID',
  actorUid: '管理员 UID',
  afterCount: '操作后数量',
  afterMembers: '操作后成员',
  apiTokens: 'API / 工具令牌',
  at: '操作时间',
  banReason: '禁用说明',
  beforeCount: '操作前数量',
  beforeMembers: '操作前成员',
  bindingStatus: '绑定状态',
  bio: '简介',
  businessData: '业务数据',
  by: '操作者 UID',
  channels: '可用频道',
  count: '数量',
  createdAccounts: '已创建账号',
  createdAt: '创建时间',
  displayName: '展示名',
  domainId: '域 ID',
  email: '邮箱',
  enabled: '是否启用',
  enrollmentYear: '入学年',
  error: '错误',
  expiresAt: '过期时间',
  gender: '性别',
  group: '用户组',
  groupIds: '所属用户组',
  isAdmin: '系统管理员',
  label: '名称',
  lastUsedAt: '最近使用',
  linked: '是否关联',
  member: '是否为成员',
  name: '名称',
  operator: '操作者 UID',
  platform: '平台',
  previousPriv: '禁用前权限',
  priv: '权限值',
  processedUids: '已处理账号 UID',
  realName: '姓名',
  revision: '版本号',
  revoked: '是否已撤销',
  role: '域角色',
  school: '学校',
  schoolId: '学校档案 ID',
  sessions: '登录会话',
  stage: '执行阶段',
  status: '状态',
  studentId: '学号',
  targetDomainId: '目标域',
  targetUid: '目标账号 UID',
  targetUids: '目标账号 UID',
  uid: '账号 UID',
  uname: '名称',
  updatedAt: '更新时间',
  username: '用户名',
};

const AUDIT_TYPE_LABELS: Record<string, string> = {
  'admin.account.bulk': '批量账号操作',
  'admin.account.bulk.disable': '批量禁用账号',
  'admin.account.bulk.force_logout': '批量强制退出',
  'admin.account.bulk.group_add': '批量加入用户组',
  'admin.account.bulk.group_remove': '批量移出用户组',
  'admin.account.bulk.restore': '批量恢复账号',
  'admin.account.bulk.set_role': '批量设置域角色',
  'admin.account.create': '创建账号',
  'admin.account.disable': '禁用账号',
  'admin.account.group': '修改用户组',
  'admin.account.group.add': '加入用户组',
  'admin.account.group.remove': '移出用户组',
  'admin.account.import': '批量导入账号',
  'admin.account.impersonate': '切换账号',
  'admin.account.impersonate.return': '返回管理员账号',
  'admin.account.password': '替换密码',
  'admin.account.privilege': '修改全站权限',
  'admin.account.profile': '修改基本资料',
  'admin.account.restore': '恢复账号',
  'admin.account.role': '修改域角色',
  'admin.account.security': '安全恢复',
  'admin.account.security.clear_tfa': '清除 TOTP',
  'admin.account.security.clear_webauthn': '移除全部 Passkey',
  'admin.account.security.revoke_all': '撤销全部访问凭据',
  'admin.account.security.revoke_api_tokens': '撤销 API / 工具令牌',
  'admin.account.security.revoke_sessions': '撤销全部会话',
  'admin.account.security.unlink_oauth': '解除 OAuth 关联',
  'virtual_account.create': '创建虚拟账号',
  'virtual_account.toggle': '启停虚拟账号',
  'virtual_account.update': '更新虚拟账号',
};

function auditResultLabel(result: string | undefined): string {
  if (!result) return '未知结果';
  return adminAccountSemanticValueLabel('result', result) || result;
}

function auditTypeLabel(type: string | undefined): string {
  if (!type) return '账号管理';
  if (AUDIT_TYPE_LABELS[type]) return AUDIT_TYPE_LABELS[type];
  return `账号管理：${structuredFieldLabel(type.replace(/^admin\.account\./, ''))}`;
}

function auditImpactLabel(impact: string): string {
  return adminAccountAuditImpactLabel(impact);
}

function structuredFieldLabel(key: string): string {
  if (STRUCTURED_FIELD_LABELS[key]) return STRUCTURED_FIELD_LABELS[key];
  return key
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .replace(/\b\w/g, (character) => character.toLocaleUpperCase());
}

function parseStructuredString(value: string): unknown {
  const trimmed = value.trim();
  const looksLikeObject = trimmed.startsWith('{') && trimmed.endsWith('}');
  const looksLikeArray = trimmed.startsWith('[') && trimmed.endsWith(']');
  if (!looksLikeObject && !looksLikeArray) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function structuredPrimitiveText(value: string | number | boolean, fieldKey: string | undefined): string {
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return String(value);
  return adminAccountSemanticValueLabel(fieldKey, value) || value || '—';
}

const STRUCTURED_JSON_FIELDS = new Set(['after', 'before', 'detail', 'disabled', 'progress', 'student']);

function StructuredValue({
  value,
  depth = 0,
  fieldKey,
  parseJson = true,
}: {
  value: unknown;
  depth?: number;
  fieldKey?: string;
  parseJson?: boolean;
}) {
  const normalized = typeof value === 'string' && parseJson ? parseStructuredString(value) : value;
  if (normalized == null || normalized === '') return <span className="text-fg-subtle">—</span>;
  if (normalized instanceof Date) return <span>{formatDate(normalized.toISOString())}</span>;
  if (typeof normalized === 'boolean') return <Badge variant="outline">{normalized ? '是' : '否'}</Badge>;
  if (typeof normalized === 'number') return <span className="tabular">{normalized}</span>;
  if (typeof normalized === 'string') {
    if (isAdminAccountDateField(fieldKey) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(normalized)) return <span>{formatDate(normalized)}</span>;
    const translated = adminAccountSemanticValueLabel(fieldKey, normalized);
    if (translated) return <Badge variant="outline">{translated}</Badge>;
    return <span className="break-words">{normalized}</span>;
  }
  if (Array.isArray(normalized)) {
    if (!normalized.length) return <span className="text-fg-subtle">无</span>;
    if (normalized.every((item) => ['string', 'number', 'boolean'].includes(typeof item))) {
      return (
        <div className="flex flex-wrap gap-1.5">
          {normalized.map((item, index) => <Badge key={`${String(item)}-${index}`} tone="neutral">{structuredPrimitiveText(item as string | number | boolean, fieldKey)}</Badge>)}
        </div>
      );
    }
    return (
      <div className="space-y-2">
        {normalized.map((item, index) => (
          <div key={index} className="rounded-md bg-surface-sunken px-3 py-2">
            <p className="mb-1 text-2xs font-medium text-fg-subtle">第 {index + 1} 项</p>
            <StructuredValue value={item} depth={depth + 1} fieldKey={fieldKey} parseJson={parseJson} />
          </div>
        ))}
      </div>
    );
  }
  if (typeof normalized === 'object') {
    const entries = Object.entries(normalized as Record<string, unknown>);
    if (!entries.length) return <span className="text-fg-subtle">无</span>;
    return (
      <dl className={depth ? 'divide-y divide-line-subtle' : 'grid gap-x-5 gap-y-3 sm:grid-cols-2'}>
        {entries.map(([key, entry]) => (
          <div key={key} className={depth ? 'grid gap-1 py-2 first:pt-0 last:pb-0 sm:grid-cols-[8rem_minmax(0,1fr)]' : 'min-w-0'}>
            <dt className="text-2xs font-medium text-fg-subtle">{structuredFieldLabel(key)}</dt>
            <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={entry} depth={depth + 1} fieldKey={key} parseJson={STRUCTURED_JSON_FIELDS.has(key)} /></dd>
          </div>
        ))}
      </dl>
    );
  }
  return <span>{String(normalized)}</span>;
}

function SummaryBox({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-surface-sunken p-3">
      <p className="mb-1 text-2xs font-medium text-fg-subtle">{label}</p>
      <div className="text-xs"><StructuredValue value={value} /></div>
    </div>
  );
}

function SensitiveActionDialog({ action, onClose }: { action: PendingAction | null; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setPassword('');
    setBusy(false);
    setError(null);
  }, [action]);

  const close = () => {
    if (!busy) onClose();
  };
  const submit = async () => {
    if (!action || busy || (action.requirePassword !== false && !password)) return;
    setBusy(true);
    setError(null);
    try {
      const payload = await postOperation({
        ...action.fields,
        ...(action.requirePassword === false ? {} : { password }),
      });
      if (payload?.redirect) window.location.assign(String(payload.redirect));
      else window.location.reload();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : String(submitError));
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!action} onOpenChange={(open) => !open && close()}>
      <DialogContent size="lg" onClose={close}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {action?.destructive ? <ShieldAlert className="size-4 text-danger-fg" /> : <ShieldCheck className="size-4 text-brand-fg" />}
            {action?.title}
          </DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
            <p className="text-sm text-fg-muted">{action?.description}</p>
            <div className={action?.destructive ? 'rounded-lg border border-danger-line bg-danger-soft p-3 text-sm text-fg' : 'rounded-lg border border-line bg-surface-sunken p-3 text-sm text-fg'}>
              <strong>影响：</strong>{action?.impact}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <SummaryBox label="变更前" value={action?.before} />
              <SummaryBox label="变更后" value={action?.after} />
            </div>
            {action?.requirePassword !== false ? (
              <FormField label="当前管理员密码" htmlFor="account-admin-password" required hint="仅用于本次再认证，不会进入审计记录。">
                <Input
                  id="account-admin-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submit();
                  }}
                />
              </FormField>
            ) : null}
            {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter className="border-t">
          <Button type="button" variant="secondary" onClick={close} disabled={busy}>取消</Button>
          <Button
            type="button"
            variant={action?.destructive ? 'danger' : 'primary'}
            disabled={busy || (action?.requirePassword !== false && !password)}
            onClick={() => void submit()}
          >
            {busy ? <Spinner /> : <ShieldCheck />}
            {busy ? '处理中…' : action?.confirmLabel || '确认执行'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CreateAccountDialog({ open, onClose, onCreated }: {
  open: boolean;
  onClose: () => void;
  onCreated: (result: { uid: number; username: string; password: string }) => void;
}) {
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [school, setSchool] = useState('');
  const [studentId, setStudentId] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setUsername('');
    setEmail('');
    setDisplayName('');
    setSchool('');
    setStudentId('');
    setAccountPassword('');
    setAdminPassword('');
    setBusy(false);
    setError(null);
  };
  const close = () => {
    if (busy) return;
    reset();
    onClose();
  };
  const submit = async () => {
    if (!username.trim() || !email.trim() || !accountPassword || !adminPassword || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await postOperation<{ uid: string | number }>({
        operation: 'create',
        username: username.trim(),
        email: email.trim(),
        displayName: displayName.trim(),
        school: school.trim(),
        studentId: studentId.trim(),
        __accountPassword: accountPassword,
        password: adminPassword,
      });
      const created = { uid: Number(result.uid), username: username.trim(), password: accountPassword };
      reset();
      onClose();
      onCreated(created);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : String(submitError));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="lg" onClose={close}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Plus className="size-4" />创建账号</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <div className="space-y-5">
            <FormSection title="登录信息" description="UID 由系统分配；密码只在本次创建流程中显示。">
              <FormRow columns={2}>
                <FormField label="用户名" htmlFor="create-username" required>
                  <Input id="create-username" autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} />
                </FormField>
                <FormField label="邮箱" htmlFor="create-email" required>
                  <Input id="create-email" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} />
                </FormField>
              </FormRow>
              <FormField label="新账号密码" htmlFor="create-account-password" required>
                <div className="flex gap-2">
                  <Input
                    id="create-account-password"
                    type="text"
                    autoComplete="new-password"
                    value={accountPassword}
                    onChange={(event) => setAccountPassword(event.target.value)}
                  />
                  <Button type="button" variant="secondary" className="shrink-0" onClick={() => setAccountPassword(generatePassword())}>生成</Button>
                </div>
              </FormField>
            </FormSection>
            <FormSection title="基础资料">
              <FormRow columns={2}>
                <FormField label="展示名"><Input value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></FormField>
                <FormField label="学校"><Input value={school} onChange={(event) => setSchool(event.target.value)} /></FormField>
              </FormRow>
              <FormField label="学号"><Input value={studentId} onChange={(event) => setStudentId(event.target.value)} /></FormField>
            </FormSection>
            <div className="grid gap-3 sm:grid-cols-2">
              <SummaryBox label="变更前" value={{ account: '不存在' }} />
              <SummaryBox label="变更后" value={{ username: username.trim(), email: email.trim(), displayName: displayName.trim(), school: school.trim(), studentId: studentId.trim() }} />
            </div>
            <FormField label="当前管理员密码" htmlFor="create-admin-password" required hint="确认操作者身份后才会创建。">
              <Input id="create-admin-password" type="password" autoComplete="current-password" value={adminPassword} onChange={(event) => setAdminPassword(event.target.value)} />
            </FormField>
            {error ? <Alert tone="danger">{error}</Alert> : null}
          </div>
        </DialogBody>
        <DialogFooter className="border-t">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>取消</Button>
          <Button type="button" variant="primary" disabled={busy || !username.trim() || !email.trim() || !accountPassword || !adminPassword} onClick={() => void submit()}>
            {busy ? <Spinner /> : <Plus />}{busy ? '创建中…' : '创建账号'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OneTimePasswordDialog({ result, onClose }: {
  result: { uid: number; username: string; password: string } | null;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  useEffect(() => {
    setCopied(false);
    setCopyError(null);
  }, [result]);
  const copy = async () => {
    if (!result) return;
    try {
      const ok = await copyTextToClipboard(result.password);
      if (!ok) throw new Error('浏览器拒绝了复制操作');
      setCopied(true);
      setCopyError(null);
    } catch (error) {
      setCopyError(`复制失败，请手动复制：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return (
    <Dialog open={!!result} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md" onClose={onClose}>
        <DialogHeader><DialogTitle className="flex items-center gap-2"><Check className="size-4 text-success-fg" />账号创建成功</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          <p className="text-sm text-fg-muted">UID {result?.uid} · {result?.username}。关闭后无法再次查看此密码。</p>
          <div className="rounded-lg border border-line bg-surface-sunken p-3">
            <p className="mb-1 text-xs text-fg-subtle">一次性显示的新账号密码</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 select-all break-all font-mono text-sm">{result?.password}</code>
              <Button type="button" size="sm" variant="secondary" className="shrink-0" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? '已复制' : '复制'}</Button>
            </div>
          </div>
          {copyError ? <Alert tone="danger">{copyError}</Alert> : null}
        </DialogBody>
        <DialogFooter className="border-t"><Button type="button" variant="primary" onClick={onClose}>我已保存，关闭</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type ImportPreviewRow = ImportPreview['rows'][number];

const IMPORT_PREVIEW_PAGE_SIZE = 50;

const importPreviewRowKey = (row: ImportPreviewRow): string => String(row.line);

const importPreviewColumns: Column<ImportPreviewRow>[] = [
  {
    key: 'line',
    header: '行',
    width: '4rem',
    cell: (row) => <span className="font-mono text-xs tabular text-fg-subtle">{row.line}</span>,
  },
  {
    key: 'identity',
    header: '用户名 / 邮箱',
    cell: (row) => (
      <div className="min-w-0 font-normal">
        <p className="truncate font-medium">{row.username || '—'}</p>
        <p className="truncate text-xs text-fg-subtle">{row.email || '—'}</p>
      </div>
    ),
  },
  {
    key: 'displayName',
    header: '展示名',
    cell: (row) => <span className="block max-w-64 truncate">{row.displayName || '—'}</span>,
  },
  {
    key: 'status',
    header: '状态',
    cell: (row) => (
      row.status === 'ok'
        ? <Badge tone="success">可创建</Badge>
        : <span className="block max-w-64 whitespace-normal break-words text-danger-fg">{row.message || row.status}</span>
    ),
  },
];

function ImportPreviewTableView({ rows }: { rows: readonly ImportPreviewRow[] }) {
  const [validPage, setValidPage] = useState(1);

  useEffect(() => {
    setValidPage(1);
  }, [rows]);

  const { errorRows, validRows } = useMemo(() => {
    const errors: ImportPreviewRow[] = [];
    const valid: ImportPreviewRow[] = [];
    for (const row of rows) {
      if (row.status === 'ok') valid.push(row);
      else errors.push(row);
    }
    return { errorRows: errors, validRows: valid };
  }, [rows]);

  const validPageCount = Math.max(1, Math.ceil(validRows.length / IMPORT_PREVIEW_PAGE_SIZE));
  const safePage = Math.min(validPage, validPageCount);

  const visibleRows = useMemo(() => {
    const start = (safePage - 1) * IMPORT_PREVIEW_PAGE_SIZE;
    const pagedValid = validRows.slice(start, start + IMPORT_PREVIEW_PAGE_SIZE);
    return errorRows.length > 0 ? [...errorRows, ...pagedValid] : pagedValid;
  }, [errorRows, validRows, safePage]);

  return (
    <div className="space-y-2">
      <ScrollArea
        orientation="both"
        viewportLayout="block"
        className="max-h-80 rounded-lg border border-line [&_[data-slot=data-table]>div]:overflow-visible"
      >
        <DataTable
          mobile="scroll"
          stickyHeader
          columns={importPreviewColumns}
          rows={visibleRows}
          rowKey={importPreviewRowKey}
        />
      </ScrollArea>
      {validPageCount > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-muted">
          <span>
            {errorRows.length > 0
              ? `已展示全部 ${errorRows.length} 条异常行 · 可创建行第 ${safePage} / ${validPageCount} 页（每页 ${IMPORT_PREVIEW_PAGE_SIZE} 行，共 ${validRows.length} 行）`
              : `第 ${safePage} / ${validPageCount} 页 · 当前展示 ${visibleRows.length} / ${rows.length} 行`}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={safePage <= 1}
              onClick={() => setValidPage((page) => Math.max(1, page - 1))}
            >
              上一页
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={safePage >= validPageCount}
              onClick={() => setValidPage((page) => Math.min(validPageCount, page + 1))}
            >
              下一页
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const ImportPreviewTable = memo(ImportPreviewTableView);

function ImportAccountsCommitShell({
  open,
  text,
  preview,
  previewBusy,
  previewError,
  committing,
  onClose,
  onCommittingChange,
  children,
}: {
  open: boolean;
  text: string;
  preview: ImportPreview | null;
  previewBusy: boolean;
  previewError: string | null;
  committing: boolean;
  onClose: () => void;
  onCommittingChange: (committing: boolean) => void;
  children: ReactNode;
}) {
  const [password, setPassword] = useState('');
  const [commitError, setCommitError] = useState<string | null>(null);
  const committingRef = useRef(committing);
  committingRef.current = committing;

  useEffect(() => {
    if (committingRef.current) return;
    setPassword('');
    setCommitError(null);
  }, [preview, open]);

  const canCommit = !!preview && preview.summary.total > 0 && preview.summary.ready === preview.summary.total;
  const busy = previewBusy || committing;
  const displayError = commitError || previewError;

  const commit = async () => {
    if (!canCommit || !password || busy) return;
    committingRef.current = true;
    setCommitError(null);
    onCommittingChange(true);
    try {
      await postOperation({ operation: 'import_commit', __users: text, password });
      window.location.reload();
    } catch (error) {
      committingRef.current = false;
      setCommitError(error instanceof Error ? error.message : String(error));
      onCommittingChange(false);
    }
  };

  return (
    <DialogContent size="xl" onClose={onClose}>
      <DialogHeader><DialogTitle className="flex items-center gap-2"><FileUp className="size-4" />批量导入账号</DialogTitle></DialogHeader>
      <DialogBody className="space-y-4">
        {children}
        {canCommit ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <SummaryBox label="变更前" value={{ accounts: '保持不变' }} />
              <SummaryBox label="变更后" value={{ createdAccounts: preview.summary.ready }} />
            </div>
            <FormField label="当前管理员密码" htmlFor="import-accounts-admin-password" required hint="再次校验数据后才会执行导入。">
              <Input
                id="import-accounts-admin-password"
                type="password"
                autoComplete="current-password"
                disabled={busy}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </FormField>
          </>
        ) : null}
        {displayError ? <Alert tone="danger">{displayError}</Alert> : null}
      </DialogBody>
      <DialogFooter className="border-t">
        <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
        <Button
          type="button"
          variant="primary"
          disabled={busy || !canCommit || !password}
          onClick={() => void commit()}
        >
          {committing ? <Spinner /> : <FileUp />}{committing ? '导入中…' : '确认导入'}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function ImportAccountsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const busy = previewBusy || committing;

  const reset = () => {
    setText('');
    setPreview(null);
    setPreviewBusy(false);
    setPreviewError(null);
    setCommitting(false);
  };
  const close = () => {
    if (busy) return;
    reset();
    onClose();
  };
  const runPreview = async () => {
    if (!text.trim() || busy) return;
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const result = await postOperation<ImportPreview>({ operation: 'import_preview', __users: text });
      setPreview(result);
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : String(error));
    } finally {
      setPreviewBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <ImportAccountsCommitShell
        open={open}
        text={text}
        preview={preview}
        previewBusy={previewBusy}
        previewError={previewError}
        committing={committing}
        onClose={close}
        onCommittingChange={setCommitting}
      >
        <FormField
          label="账号数据"
          required
          hint={'每行：邮箱<TAB>用户名<TAB>密码<TAB>展示名<TAB>{"school":"学校","studentId":"学号","group":"组名"}；也支持逗号分隔。最多 1000 行。'}
        >
          <Textarea
            className="min-h-40 font-mono text-xs"
            disabled={busy}
            value={text}
            onChange={(event) => {
              if (busy) return;
              setText(event.target.value);
              setPreview(null);
            }}
          />
        </FormField>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" disabled={!text.trim() || busy} onClick={() => void runPreview()}>
            {previewBusy ? <Spinner /> : <Search />}预览校验
          </Button>
          {preview ? (
            <span className="text-sm text-fg-muted">共 {preview.summary.total} 行，可创建 {preview.summary.ready} 行，问题 {preview.summary.invalid} 行</span>
          ) : null}
        </div>
        {preview ? <ImportPreviewTable rows={preview.rows} /> : null}
      </ImportAccountsCommitShell>
    </Dialog>
  );
}

function CreateVirtualAccountDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (item: VirtualAccountView) => void;
}) {
  const [uname, setUname] = useState('');
  const [bio, setBio] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setUname('');
    setBio('');
    setBusy(false);
    setError(null);
  };
  const close = () => {
    if (busy) return;
    reset();
    onClose();
  };
  const submit = async () => {
    const trimmedName = uname.trim();
    if (!trimmedName || busy) return;
    setBusy(true);
    setError(null);
    try {
      const payload = await postOperation({
        operation: 'create_virtual',
        uname: trimmedName,
        bio: bio.trim(),
      });
      const item = parseVirtualMutationItem(payload);
      reset();
      onClose();
      onCreated(item);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : String(submitError));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Plus className="size-4" />新建虚拟/课程组账号</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <Alert tone="info">
            虚拟/课程组账号拥有独立正整数 UID 且固定 priv = 0，永不可登录，也不会进入排行榜、花名册或私信系统，仅用于公共知识导图与题目归属展示。
          </Alert>
          <FormField label="虚拟账号名称" htmlFor="create-virtual-uname" required hint={`最多 ${VIRTUAL_UNAME_MAX_LENGTH} 个字符，如「算法课程组」「数据结构教研室」。`}>
            <Input
              id="create-virtual-uname"
              autoComplete="off"
              maxLength={VIRTUAL_UNAME_MAX_LENGTH}
              value={uname}
              disabled={busy}
              onChange={(event) => setUname(event.target.value)}
            />
          </FormField>
          <FormField label="简介" htmlFor="create-virtual-bio" hint={`可选，最多 ${VIRTUAL_BIO_MAX_LENGTH} 个字符，将展示在虚拟账号公开主页。`}>
            <Textarea
              id="create-virtual-bio"
              rows={4}
              maxLength={VIRTUAL_BIO_MAX_LENGTH}
              value={bio}
              disabled={busy}
              onChange={(event) => setBio(event.target.value)}
            />
          </FormField>
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter className="border-t">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>取消</Button>
          <Button type="button" variant="primary" disabled={busy || !uname.trim()} onClick={() => void submit()}>
            {busy ? <Spinner /> : <Plus />}
            {busy ? '创建中…' : '创建虚拟账号'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditVirtualAccountDialog({
  target,
  onClose,
  onUpdated,
}: {
  target: AccountRow | null;
  onClose: () => void;
  onUpdated: (item: VirtualAccountView) => void;
}) {
  const [uname, setUname] = useState('');
  const [bio, setBio] = useState('');
  const [initialUname, setInitialUname] = useState('');
  const [initialBio, setInitialBio] = useState('');
  const [revision, setRevision] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) {
      setUname('');
      setBio('');
      setInitialUname('');
      setInitialBio('');
      setRevision(null);
      setLoading(false);
      setLoadError(null);
      setBusy(false);
      setError(null);
      return;
    }
    setError(null);
    if (target.bio !== undefined && typeof target.virtualRevision === 'number') {
      setUname(target.username);
      setBio(target.bio);
      setInitialUname(target.username);
      setInitialBio(target.bio);
      setRevision(target.virtualRevision);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setRevision(null);
    void fetchVirtualAccountByUid(target.uid)
      .then((view) => {
        if (cancelled) return;
        setUname(view.uname);
        setBio(view.bio);
        setInitialUname(view.uname);
        setInitialBio(view.bio);
        setRevision(view.revision);
        setLoading(false);
      })
      .catch((fetchError) => {
        if (cancelled) return;
        setLoadError(fetchError instanceof Error ? fetchError.message : String(fetchError));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target, reloadNonce]);

  const close = () => {
    if (busy) return;
    onClose();
  };

  const trimmedName = uname.trim();
  const trimmedBio = bio.trim();
  const changed = trimmedName !== initialUname || trimmedBio !== initialBio;
  const canSubmit = !loading && !loadError && revision !== null && !busy && Boolean(trimmedName) && changed;

  const submit = async () => {
    if (!target || !canSubmit || revision === null) return;
    setBusy(true);
    setError(null);
    try {
      const payload = await postOperation({
        operation: 'update_virtual',
        uid: String(target.uid),
        uname: trimmedName,
        bio: trimmedBio,
        expectedRevision: String(revision),
      });
      const item = parseVirtualMutationItem(payload);
      onClose();
      onUpdated(item);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : String(submitError));
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!target} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Pencil className="size-4" />
            编辑虚拟账号{target ? `（UID ${target.uid}）` : ''}
          </DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {loading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-fg-muted">
              <Spinner />
              正在加载虚拟账号最新信息…
            </div>
          ) : loadError ? (
            <div className="space-y-3">
              <Alert tone="danger">{loadError}</Alert>
              <Button type="button" size="sm" variant="secondary" onClick={() => setReloadNonce((n) => n + 1)}>重试加载</Button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs text-fg-subtle">
                <Badge tone="brand" size="sm">虚拟/课程组账号</Badge>
                <Badge variant="outline" size="sm" className="font-mono">v{revision ?? 1}</Badge>
              </div>
              <FormField label="虚拟账号名称" htmlFor="edit-virtual-uname" required hint={`最多 ${VIRTUAL_UNAME_MAX_LENGTH} 个字符。`}>
                <Input
                  id="edit-virtual-uname"
                  autoComplete="off"
                  maxLength={VIRTUAL_UNAME_MAX_LENGTH}
                  value={uname}
                  disabled={busy}
                  onChange={(event) => setUname(event.target.value)}
                />
              </FormField>
              <FormField label="简介" htmlFor="edit-virtual-bio" hint={`最多 ${VIRTUAL_BIO_MAX_LENGTH} 个字符，将展示在虚拟账号公开主页。`}>
                <Textarea
                  id="edit-virtual-bio"
                  rows={4}
                  maxLength={VIRTUAL_BIO_MAX_LENGTH}
                  value={bio}
                  disabled={busy}
                  onChange={(event) => setBio(event.target.value)}
                />
              </FormField>
            </>
          )}
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter className="border-t">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>取消</Button>
          <Button type="button" variant="primary" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? <Spinner /> : <Save />}
            {busy ? '保存中…' : '保存修改'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AccountFiltersPanel({ data }: { data: AdminAccountsData }) {
  const { filters, metadata } = data;
  const domainOptions = metadata.domains.map((item) => ({ value: item.id, label: `${item.name} (${item.id})` }));
  const permissionsView = isAdminAccountPermissionsView(window.location.href);
  return (
    <Panel flush className="min-w-0">
      <details className="group min-w-0" open>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-fg">
            <Search className="size-4 shrink-0 text-fg-subtle" />搜索与筛选
          </span>
          <ChevronDown className="size-4 shrink-0 text-fg-subtle transition-transform group-open:rotate-180" />
        </summary>
        <div className="min-w-0 border-t border-line-subtle p-4">
          <form method="get" action={domainPath(ENDPOINT)} className="min-w-0 space-y-5">
            {permissionsView ? <input type="hidden" name="view" value="permissions" /> : null}
            <div className="grid min-w-0 gap-3 md:grid-cols-2 xl:grid-cols-4">
              <FormField label="关键词" className="min-w-0 xl:col-span-2">
                <Input name="q" defaultValue={filters.q} placeholder="UID、用户名、邮箱、展示名、学号或学校" />
              </FormField>
              <FormField label="账号类型">
                <SimpleSelect
                  name="accountType"
                  defaultValue={filters.accountType || 'all'}
                  options={[
                    { value: 'all', label: '全部账号' },
                    { value: 'regular', label: '常规账号' },
                    { value: 'virtual', label: '虚拟账号' },
                  ]}
                />
              </FormField>
              <FormField label="账号状态"><SimpleSelect name="status" defaultValue={filters.status} options={[{ value: 'all', label: '全部状态' }, { value: 'enabled', label: '正常 / 启用' }, { value: 'disabled', label: '已禁用 / 已停用' }]} /></FormField>
              <FormField label="系统管理员"><SimpleSelect name="admin" defaultValue={filters.admin} options={[{ value: 'all', label: '全部' }, { value: 'yes', label: '仅管理员' }, { value: 'no', label: '非管理员' }]} /></FormField>
              <FormField label="安全能力"><SimpleSelect name="security" defaultValue={filters.security} options={[{ value: 'all', label: '全部' }, { value: 'tfa', label: '已启用 TOTP' }, { value: 'webauthn', label: '有 Passkey' }, { value: 'oauth', label: '有 OAuth 关联' }, { value: 'none', label: '均未配置' }]} /></FormField>
              <FormField label="绑定状态" hint={!data.bindingAvailable ? '用户绑定模块不可用，筛选已禁用。' : undefined}>
                <SimpleSelect name="binding" defaultValue={data.bindingAvailable ? filters.binding : 'all'} disabled={!data.bindingAvailable} options={[{ value: 'all', label: '全部' }, { value: 'bound', label: '已绑定' }, { value: 'unbound', label: '未绑定' }]} />
              </FormField>
              <FormField label="用户组所在域" hint="切换域后先应用筛选，再选择该域用户组。"><SimpleSelect name="groupDomain" defaultValue={filters.groupDomain} options={domainOptions} /></FormField>
              <FormField label="用户组"><SimpleSelect name="group" defaultValue={filters.group} options={[{ value: '', label: '全部用户组' }, ...metadata.groups.map((group) => ({ value: group.name, label: `${group.name} (${group.count})` }))]} /></FormField>
              <FormField label="角色所在域" hint="切换域后先应用筛选，再选择该域角色。"><SimpleSelect name="roleDomain" defaultValue={filters.roleDomain} options={domainOptions} /></FormField>
              <FormField label="域角色"><SimpleSelect name="role" defaultValue={filters.role} options={[{ value: '', label: '全部角色' }, ...metadata.roles.map((role) => ({ value: role, label: role }))]} /></FormField>
              <FormField label="注册日期从"><Input type="date" name="registeredFrom" defaultValue={filters.registeredFrom} /></FormField>
              <FormField label="注册日期至"><Input type="date" name="registeredTo" defaultValue={filters.registeredTo} /></FormField>
              <FormField label="登录日期从"><Input type="date" name="loginFrom" defaultValue={filters.loginFrom} /></FormField>
              <FormField label="登录日期至"><Input type="date" name="loginTo" defaultValue={filters.loginTo} /></FormField>
              <FormField label="排序字段"><SimpleSelect name="sort" defaultValue={filters.sort} options={[{ value: 'uid', label: 'UID' }, { value: 'username', label: '用户名' }, { value: 'registeredAt', label: '注册时间' }, { value: 'lastLoginAt', label: '最近登录' }]} /></FormField>
              <FormField label="排序方向"><SimpleSelect name="order" defaultValue={filters.order} options={[{ value: 'asc', label: '升序' }, { value: 'desc', label: '降序' }]} /></FormField>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button asChild variant="ghost" size="sm"><a href={domainPath(buildAdminAccountFiltersClearHref(window.location.href))}>清空</a></Button>
              <Button type="submit" variant="secondary"><Search />应用筛选</Button>
            </div>
          </form>
        </div>
      </details>
    </Panel>
  );
}

function BulkActionDialog({ open, selected, metadata, onClose }: {
  open: boolean;
  selected: number[];
  metadata: AccountMetadata;
  onClose: () => void;
}) {
  const [action, setAction] = useState('force_logout');
  const [group, setGroup] = useState(metadata.groups[0]?.name || '');
  const [role, setRole] = useState(metadata.roles[0] || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  useEffect(() => {
    if (!open) return;
    setAction('force_logout');
    setGroup(metadata.groups[0]?.name || '');
    setRole(metadata.roles[0] || '');
    setPassword('');
    setBusy(false);
    setError(null);
    submitting.current = false;
  }, [open, metadata]);

  const needsGroup = action === 'group_add' || action === 'group_remove';
  const needsRole = action === 'set_role';
  const domainId = needsRole ? metadata.roleDomain : metadata.groupDomain;
  const valid = !!password && (!needsGroup || !!group) && (!needsRole || !!role);
  const label: Record<string, string> = {
    disable: '批量禁用',
    restore: '批量恢复',
    force_logout: '批量强制退出',
    group_add: '批量加入用户组',
    group_remove: '批量移出用户组',
    set_role: '批量分配域角色',
  };
  const submit = async () => {
    if (!valid || busy || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      if (action === 'disable' && !(await confirmDialog(`确认批量禁用已选择的 ${selected.length} 个账号？可逆禁用并撤销全部访问凭据；题目、提交、消息和其他业务数据不会删除。`, { destructive: true, confirmLabel: '批量禁用' }))) {
        submitting.current = false;
        setBusy(false);
        return;
      }
      if (action === 'force_logout' && !(await confirmDialog(`确认批量强制退出已选择的 ${selected.length} 个账号？目标账号将在所有已登录设备退出。`, { destructive: true, confirmLabel: '批量强制退出' }))) {
        submitting.current = false;
        setBusy(false);
        return;
      }
      await postOperation({
        operation: 'bulk',
        uids: selected.join(','),
        action,
        password,
        ...(needsGroup || needsRole ? { targetDomainId: domainId } : {}),
        ...(needsGroup ? { group } : {}),
        ...(needsRole ? { role } : {}),
      });
      window.location.reload();
    } catch (submitError) {
      submitting.current = false;
      setError(submitError instanceof Error ? submitError.message : String(submitError));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent size="lg" onClose={() => !busy && onClose()}>
        <DialogHeader><DialogTitle className="flex items-center gap-2"><Users className="size-4" />批量操作</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          <div className="rounded-lg border border-line bg-surface-sunken p-3 text-sm">已选择 <strong>{selected.length}</strong> 个账号（单次上限 {metadata.bulkLimit}）。全部目标会先通过服务端预检。</div>
          <FormField label="操作"><SimpleSelect value={action} onValueChange={setAction} options={Object.entries(label).map(([value, text]) => ({ value, label: text }))} /></FormField>
          {needsGroup || needsRole ? (
            <FormField label="目标域">
              <SimpleSelect
                value={domainId}
                options={metadata.domains.map((item) => ({ value: item.id, label: `${item.name} (${item.id})` }))}
                disabled
              />
              <p className="text-xs text-fg-subtle">用户组/角色选项来自当前筛选区选择的域；如需换域，请先在筛选区切换后应用。</p>
            </FormField>
          ) : null}
          {needsGroup ? <FormField label="用户组"><SimpleSelect value={group} onValueChange={setGroup} options={metadata.groups.map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }))} placeholder="该域暂无用户组" /></FormField> : null}
          {needsRole ? <FormField label="域角色"><SimpleSelect value={role} onValueChange={setRole} options={metadata.roles.map((item) => ({ value: item, label: item }))} placeholder="该域暂无角色" /></FormField> : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <SummaryBox label="变更前" value={{ targets: selected, state: '现状' }} />
            <SummaryBox label="变更后" value={{ operation: label[action], domainId: needsGroup || needsRole ? domainId : undefined, group: needsGroup ? group : undefined, role: needsRole ? role : undefined }} />
          </div>
          <FormField label="当前管理员密码" required><Input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></FormField>
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter className="border-t">
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" variant={action === 'disable' || action === 'force_logout' ? 'danger-soft' : 'primary'} disabled={!valid || busy} onClick={() => void submit()}>
            {busy ? <Spinner /> : <ShieldCheck />}{busy ? '处理中…' : label[action]}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const ACCOUNT_TYPE_QUICK_FILTERS = [
  { value: 'all', label: '全部账号' },
  { value: 'regular', label: '常规账号' },
  { value: 'virtual', label: '虚拟账号' },
] as const;

function AccountList({
  data,
  accounts,
  total,
  selected,
  setSelected,
  openBulk,
  canManageVirtual,
  togglingVirtualUid,
  onEditVirtual,
  onToggleVirtual,
}: {
  data: AdminAccountsData;
  accounts: AccountRow[];
  total: number;
  selected: Set<number>;
  setSelected: (next: Set<number>) => void;
  openBulk: () => void;
  canManageVirtual: boolean;
  togglingVirtualUid: number | null;
  onEditVirtual: (account: AccountRow) => void;
  onToggleVirtual: (account: AccountRow) => void;
}) {
  const bs = useBootstrap();
  const currentAccountType = data.filters.accountType || 'all';
  const selectable = accounts.filter((account) => !account.protected && !account.isVirtual);
  const allSelected = selectable.length > 0 && selectable.every((account) => selected.has(account.uid));
  const partlySelected = selectable.some((account) => selected.has(account.uid)) && !allSelected;
  const selectedArray = [...selected].sort((a, b) => a - b);
  const toggleAll = (checked: boolean) => {
    const next = new Set(selected);
    for (const account of selectable) {
      if (checked) next.add(account.uid);
      else next.delete(account.uid);
    }
    setSelected(next);
  };
  const toggleOne = (account: AccountRow, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(account.uid);
    else next.delete(account.uid);
    setSelected(next);
  };
  const columns: Column<AccountRow>[] = [
    {
      key: 'select',
      header: <Checkbox size="sm" checked={allSelected} indeterminate={partlySelected} onCheckedChange={toggleAll} aria-label="选择本页账号" />,
      width: '2.5rem',
      stackRole: 'hidden',
      cell: (account) => (
        <Checkbox
          size="sm"
          checked={selected.has(account.uid)}
          disabled={account.protected || account.isVirtual === true}
          onCheckedChange={(checked) => toggleOne(account, checked)}
          aria-label={`选择 ${account.username}`}
        />
      ),
    },
    {
      key: 'account',
      header: '账号',
      stackRole: 'title',
      cell: (account) => (
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-8 shrink-0">
            {account.avatarUrl ? <AvatarImage src={account.avatarUrl} alt={account.username} /> : null}
            <AvatarFallback className="text-xs">{makeInitials(account.displayName || account.username)}</AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate font-medium">{account.displayName || account.username}</span>
              <span className="shrink-0 font-mono text-2xs text-fg-subtle">UID {account.uid}</span>
            </div>
            <p className="truncate text-xs text-fg-subtle">
              {account.isVirtual ? '不可登录归属账号（虚拟/课程组）' : `${account.username} · ${account.email}`}
            </p>
            {!account.isVirtual ? (
              <div className="mt-1 min-w-0 space-y-0.5 font-normal md:hidden">
                <p className="min-w-0 truncate text-xs text-fg-subtle">学校 / 学号 {account.school || '—'} · {account.studentId || '无学号'}</p>
                <p className="min-w-0 truncate text-xs text-fg-subtle">绑定 {account.binding ? `${account.binding.realName || '已绑定'} · ${account.binding.studentId || '—'}${account.binding.enrollmentYear ? ` · ${account.binding.enrollmentYear}` : ''}` : '未绑定'}</p>
                <div className="flex min-w-0 flex-wrap gap-1">
                  <span className="text-xs text-fg-subtle">安全</span>
                  {account.hasTfa ? <Badge tone="neutral">TOTP</Badge> : null}
                  {account.hasWebAuthn ? <Badge tone="neutral">Passkey</Badge> : null}
                  {account.oauthProviders.map((provider) => <Badge key={provider} variant="outline">{provider}</Badge>)}
                  {!account.hasTfa && !account.hasWebAuthn && !account.oauthProviders.length ? <span className="text-xs text-fg-subtle">—</span> : null}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ),
    },
    {
      key: 'status',
      header: '状态',
      stackRole: 'meta',
      cell: (account) => (
        account.isVirtual ? (
          <div className="flex flex-wrap gap-1">
            <Badge tone="brand">虚拟/课程组账号</Badge>
            <Badge tone={account.status === 'disabled' ? 'danger' : 'success'}>{account.status === 'disabled' ? '已停用' : '启用'}</Badge>
          </div>
        ) : (
          <div className="flex flex-wrap gap-1">
            <Badge tone={account.status === 'disabled' ? 'danger' : 'success'}>{account.status === 'disabled' ? '已禁用' : '正常'}</Badge>
            {account.isAdmin ? <Badge tone="brand">系统管理员</Badge> : null}
            {account.protected ? <Badge tone="neutral">UID 2 保护</Badge> : null}
          </div>
        )
      ),
    },
    {
      key: 'school',
      header: '学校 / 学号',
      stackRole: 'hidden',
      cell: (account) => (account.isVirtual ? <span className="text-fg-subtle">—</span> : (
        <div className="min-w-0">
          <p className="truncate">{account.school || '—'}</p>
          <p className="truncate text-xs text-fg-subtle">{account.studentId || '无学号'}</p>
        </div>
      )),
    },
    {
      key: 'binding',
      header: '绑定',
      stackRole: 'hidden',
      cell: (account) => (account.isVirtual ? <span className="text-fg-subtle">—</span> : account.binding ? (
        <div className="min-w-0">
          <p className="truncate">{account.binding.realName || '已绑定'}</p>
          <p className="truncate text-xs text-fg-subtle">{account.binding.studentId || '—'}{account.binding.enrollmentYear ? ` · ${account.binding.enrollmentYear}` : ''}</p>
        </div>
      ) : <span className="text-fg-subtle">未绑定</span>),
    },
    {
      key: 'security',
      header: '安全',
      stackRole: 'hidden',
      cell: (account) => (account.isVirtual ? <span className="text-fg-subtle">—</span> : (
        <div className="flex flex-wrap gap-1">
          {account.hasTfa ? <Badge tone="neutral">TOTP</Badge> : null}
          {account.hasWebAuthn ? <Badge tone="neutral">Passkey</Badge> : null}
          {account.oauthProviders.map((provider) => <Badge key={provider} variant="outline">{provider}</Badge>)}
          {!account.hasTfa && !account.hasWebAuthn && !account.oauthProviders.length ? <span className="text-fg-subtle">—</span> : null}
        </div>
      )),
    },
    {
      key: 'login',
      header: '最近登录',
      cell: (account) => (
        <span className="whitespace-nowrap text-xs tabular text-fg-subtle">
          {account.isVirtual ? '—' : formatDate(account.lastLoginAt)}
        </span>
      ),
    },
    {
      key: 'actions',
      header: '操作',
      align: 'right',
      cell: (account) => (account.isVirtual ? (
        <div className="inline-flex flex-wrap items-center justify-end gap-1">
          {canManageVirtual ? (
            <>
              <Button type="button" size="sm" variant="ghost" onClick={() => onEditVirtual(account)}>编辑</Button>
              <Button
                type="button"
                size="sm"
                variant={account.status === 'disabled' ? 'secondary' : 'danger-soft'}
                disabled={togglingVirtualUid === account.uid}
                onClick={() => onToggleVirtual(account)}
              >
                {togglingVirtualUid === account.uid ? <Spinner /> : null}
                {account.status === 'disabled' ? '启用' : '停用'}
              </Button>
            </>
          ) : null}
          <Button asChild size="sm" variant="ghost">
            <a href={virtualAccountProfileHref(bs.urls.userDetail, account.uid)}>主页</a>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <a href={accountDetailHref(account.uid, currentAccountType)}>查看档案</a>
          </Button>
        </div>
      ) : (
        <Button asChild size="sm" variant="ghost"><a href={accountDetailHref(account.uid, currentAccountType)}>查看档案</a></Button>
      )),
    },
  ];
  return (
    <Panel
      flush
      title="账号列表"
      description={`共 ${total} 个账号；当前第 ${data.page} / ${data.pageCount} 页`}
      actions={selected.size ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="neutral">已选 {selected.size}</Badge>
          <Button type="button" size="sm" variant="secondary" onClick={openBulk}><UserCog />批量操作</Button>
          <Button asChild size="sm" variant="secondary"><a href={exportHref(selectedArray)}><Download />导出所选</a></Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set())}><X />取消选择</Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按账号类型快速筛选">
          {ACCOUNT_TYPE_QUICK_FILTERS.map((option) => (
            <Button
              key={option.value}
              asChild
              size="sm"
              variant={currentAccountType === option.value ? 'secondary' : 'ghost'}
            >
              <a href={accountHref({ accountType: option.value === 'all' ? null : option.value, page: null })}>
                {option.label}
              </a>
            </Button>
          ))}
        </div>
      )}
      footer={(
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-fg-subtle">每页 {data.pageSize} 个</p>
          <div className="flex items-center gap-2">
            <Button asChild={data.page > 1} type="button" size="sm" variant="secondary" disabled={data.page <= 1}>{data.page > 1 ? <a href={accountHref({ page: data.page - 1, uid: null })}><ChevronLeft />上一页</a> : <><ChevronLeft />上一页</>}</Button>
            <span className="text-xs tabular text-fg-subtle">{data.page} / {data.pageCount}</span>
            <Button asChild={data.page < data.pageCount} type="button" size="sm" variant="secondary" disabled={data.page >= data.pageCount}>{data.page < data.pageCount ? <a href={accountHref({ page: data.page + 1, uid: null })}>下一页<ChevronRight /></a> : <>下一页<ChevronRight /></>}</Button>
          </div>
        </div>
      )}
    >
      <DataTable
        mobile="stack"
        columns={columns}
        rows={accounts}
        rowKey={(account) => String(account.uid)}
        selected={new Set([...selected].map((uid) => String(uid)))}
        empty={<EmptyState compact title="没有符合条件的账号" />}
        rowProps={(account) => ({ 'data-state': selected.has(account.uid) ? 'selected' : 'unselected' })}
      />
    </Panel>
  );
}

type DetailTab = 'profile' | 'security' | 'permissions' | 'related' | 'audit';
type VirtualDetailTab = 'profile' | 'related' | 'audit';

const DETAIL_TABS = new Set<DetailTab>(['profile', 'security', 'permissions', 'related', 'audit']);
const VIRTUAL_DETAIL_TABS = new Set<VirtualDetailTab>(['profile', 'related', 'audit']);

function detailTabFromUrl(): DetailTab {
  const view = new URLSearchParams(window.location.search).get('view') as DetailTab | null;
  return view && DETAIL_TABS.has(view) ? view : 'profile';
}

function virtualDetailTabFromUrl(): VirtualDetailTab {
  const view = new URLSearchParams(window.location.search).get('view') as VirtualDetailTab | null;
  return view && VIRTUAL_DETAIL_TABS.has(view) ? view : 'profile';
}

function VirtualAccountDetailPanel({ detail }: { detail: AccountDetail }) {
  const bs = useBootstrap();
  const account = detail.account;
  const canManageVirtual = hasPriv(bs.user.priv, PRIV.PRIV_EDIT_SYSTEM);
  const [tab, setTab] = useState<VirtualDetailTab>(virtualDetailTabFromUrl);
  const [virtualState, setVirtualState] = useState(() => ({
    uname: account.username,
    bio: account.bio || '',
    active: account.status !== 'disabled',
    revision: typeof account.virtualRevision === 'number' && account.virtualRevision >= 1 ? account.virtualRevision : 1,
    disabledAt: account.virtualDisabledAt || null,
  }));
  const [unameInput, setUnameInput] = useState(account.username);
  const [bioInput, setBioInput] = useState(account.bio || '');
  const [saveBusy, setSaveBusy] = useState(false);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'danger'; message: string } | null>(null);

  useEffect(() => {
    setTab(virtualDetailTabFromUrl());
    const nextActive = account.status !== 'disabled';
    const nextRev = typeof account.virtualRevision === 'number' && account.virtualRevision >= 1 ? account.virtualRevision : 1;
    setVirtualState({
      uname: account.username,
      bio: account.bio || '',
      active: nextActive,
      revision: nextRev,
      disabledAt: account.virtualDisabledAt || null,
    });
    setUnameInput(account.username);
    setBioInput(account.bio || '');
    setSaveBusy(false);
    setToggleBusy(false);
    setFeedback(null);
  }, [account.uid]);

  useEffect(() => {
    const syncTabFromHistory = () => setTab(virtualDetailTabFromUrl());
    window.addEventListener('popstate', syncTabFromHistory);
    return () => window.removeEventListener('popstate', syncTabFromHistory);
  }, []);

  const selectTab = (next: VirtualDetailTab) => {
    setTab(next);
    window.history.pushState({}, '', detailHref({ view: next === 'profile' ? null : next }));
  };

  const trimmedName = unameInput.trim();
  const trimmedBio = bioInput.trim();
  const profileChanged = trimmedName !== virtualState.uname || trimmedBio !== virtualState.bio;

  const saveVirtualProfile = async () => {
    if (!canManageVirtual || !trimmedName || !profileChanged || saveBusy) return;
    setSaveBusy(true);
    setFeedback(null);
    try {
      const payload = await postOperation({
        operation: 'update_virtual',
        uid: String(account.uid),
        uname: trimmedName,
        bio: trimmedBio,
        expectedRevision: String(virtualState.revision),
      });
      const updated = parseVirtualMutationItem(payload);
      setVirtualState({
        uname: updated.uname,
        bio: updated.bio,
        active: updated.active,
        revision: updated.revision,
        disabledAt: updated.disabledAt,
      });
      setUnameInput(updated.uname);
      setBioInput(updated.bio);
      setFeedback({ tone: 'success', message: `虚拟账号已更新（版本号 v${updated.revision}）。` });
    } catch (submitError) {
      setFeedback({ tone: 'danger', message: submitError instanceof Error ? submitError.message : String(submitError) });
    } finally {
      setSaveBusy(false);
    }
  };

  const toggleVirtualActive = async (nextActive: boolean) => {
    if (!canManageVirtual || toggleBusy) return;
    if (
      !nextActive
      && !(await confirmDialog(
        `确认停用虚拟账号「${virtualState.uname}」（UID ${account.uid}）？停用后不可新指定为公共知识导图或题目归属，既有归属与公开主页保留展示。`,
        { destructive: true, confirmLabel: '停用虚拟账号' },
      ))
    ) {
      return;
    }
    setToggleBusy(true);
    setFeedback(null);
    try {
      const payload = await postOperation({
        operation: 'toggle_virtual',
        uid: String(account.uid),
        active: String(nextActive),
        expectedRevision: String(virtualState.revision),
      });
      const updated = parseVirtualMutationItem(payload);
      setVirtualState({
        uname: updated.uname,
        bio: updated.bio,
        active: updated.active,
        revision: updated.revision,
        disabledAt: updated.disabledAt,
      });
      setFeedback({
        tone: 'success',
        message: updated.active ? `已启用虚拟账号「${updated.uname}」。` : `已停用虚拟账号「${updated.uname}」。`,
      });
    } catch (submitError) {
      setFeedback({ tone: 'danger', message: submitError instanceof Error ? submitError.message : String(submitError) });
    } finally {
      setToggleBusy(false);
    }
  };

  const profileHref = virtualAccountProfileHref(bs.urls.userDetail, account.uid);
  const tabs = [
    { value: 'profile' as const, label: '基本资料' },
    { value: 'related' as const, label: '关联数据' },
    { value: 'audit' as const, label: '操作审计' },
  ];

  return (
    <Panel>
      <div className="space-y-4">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-11 shrink-0">
            {account.avatarUrl ? <AvatarImage src={account.avatarUrl} alt={virtualState.uname} /> : null}
            <AvatarFallback>{makeInitials(virtualState.uname)}</AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 truncate text-sm font-semibold text-fg">{virtualState.uname}</span>
              <Badge tone="neutral" className="shrink-0">UID {account.uid}</Badge>
              <Badge tone="brand" className="shrink-0">虚拟/课程组账号</Badge>
              <Badge tone={virtualState.active ? 'success' : 'danger'} className="shrink-0">
                {virtualState.active ? '启用' : '已停用'}
              </Badge>
            </div>
            <p className="truncate text-sm text-fg-muted">不可登录归属主体 · 固定 priv = 0（不参与登录、改密、赋权与代理登录）</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm" variant="secondary">
            <a href={profileHref}><ExternalLink />查看公开主页</a>
          </Button>
          {canManageVirtual ? (
            virtualState.active ? (
              <Button
                type="button"
                size="sm"
                variant="danger-soft"
                disabled={toggleBusy}
                onClick={() => void toggleVirtualActive(false)}
              >
                {toggleBusy ? <Spinner /> : <Ban />}
                停用虚拟账号
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={toggleBusy}
                onClick={() => void toggleVirtualActive(true)}
              >
                {toggleBusy ? <Spinner /> : <ArchiveRestore />}
                启用虚拟账号
              </Button>
            )
          ) : null}
        </div>
        {feedback ? <Alert tone={feedback.tone}>{feedback.message}</Alert> : null}
        <PageTabs value={tab} onValueChange={selectTab} items={tabs} className="max-w-full min-w-0" aria-label="虚拟账号档案分区" />
      </div>

      <div className="mt-5 border-t border-line-subtle pt-5">
        {tab === 'profile' ? (
          <div className="space-y-5">
            <FormSection title="虚拟账号资料" description="仅支持维护名称与简介；不支持密码、全站权限、代理登录或学生绑定。">
              <FormRow columns={2}>
                <FormField label="UID"><Input value={account.uid} disabled /></FormField>
                <FormField label="版本号"><Input value={`v${virtualState.revision}`} disabled /></FormField>
              </FormRow>
              <FormField label="虚拟账号名称" htmlFor="detail-virtual-uname" required>
                <Input
                  id="detail-virtual-uname"
                  maxLength={VIRTUAL_UNAME_MAX_LENGTH}
                  value={unameInput}
                  disabled={!canManageVirtual || saveBusy}
                  onChange={(event) => setUnameInput(event.target.value)}
                />
              </FormField>
              <FormField label="简介" htmlFor="detail-virtual-bio">
                <Textarea
                  id="detail-virtual-bio"
                  rows={4}
                  maxLength={VIRTUAL_BIO_MAX_LENGTH}
                  value={bioInput}
                  disabled={!canManageVirtual || saveBusy}
                  onChange={(event) => setBioInput(event.target.value)}
                />
              </FormField>
              {canManageVirtual ? (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="primary"
                    disabled={saveBusy || !trimmedName || !profileChanged}
                    onClick={() => void saveVirtualProfile()}
                  >
                    {saveBusy ? <Spinner /> : <Save />}
                    {saveBusy ? '保存中…' : '保存虚拟账号资料'}
                  </Button>
                </div>
              ) : null}
            </FormSection>
            <dl className="divide-y divide-line-subtle">
              <div className="py-3">
                <dt className="text-2xs font-medium text-fg-subtle">创建时间</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={formatDate(account.registeredAt)} /></dd>
              </div>
              <div className="py-3">
                <dt className="text-2xs font-medium text-fg-subtle">权限策略</dt>
                <dd className="mt-0.5 min-w-0 text-xs">固定 priv = 0（不可登录，仅作归属主体）</dd>
              </div>
              {virtualState.disabledAt ? (
                <div className="py-3">
                  <dt className="text-2xs font-medium text-fg-subtle">停用时间</dt>
                  <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={formatDate(virtualState.disabledAt)} /></dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}

        {tab === 'related' ? (
          <div className="space-y-5">
            <dl className="grid gap-x-4 sm:grid-cols-2">
              <div className="min-w-0 py-3">
                <dt className="text-2xs font-medium text-fg-subtle">system 域归属题目</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={detail.related.ownedProblems} /></dd>
              </div>
              <div className="min-w-0 py-3">
                <dt className="text-2xs font-medium text-fg-subtle">当前状态</dt>
                <dd className="mt-0.5 min-w-0 text-xs">{virtualState.active ? '启用（可用于新归属）' : '已停用（仅保留历史归属）'}</dd>
              </div>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="secondary" size="sm"><a href={profileHref}><ExternalLink />查看虚拟账号主页</a></Button>
              <Button asChild variant="secondary" size="sm"><a href={domainPath(detail.related.links.ownedProblems)}>查看归属题目</a></Button>
            </div>
          </div>
        ) : null}

        {tab === 'audit' ? (
          <div className="space-y-3">
            <p className="text-sm text-fg-muted">最近 50 条与此账号相关的账号管理审计。秘密字段已在服务端净化。</p>
            {detail.audit.length ? (
              <div className="divide-y divide-line-subtle">
                {detail.audit.map((entry, index) => (
                  <div key={entry._id || `${entry.time}-${index}`} className="py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Badge tone={entry.result === 'success' ? 'success' : entry.result === 'failed' ? 'danger' : 'neutral'}>{auditResultLabel(entry.result)}</Badge>
                        <span className="text-xs font-medium">{auditTypeLabel(entry.type)}</span>
                      </div>
                      <span className="shrink-0 text-xs text-fg-subtle">{formatDate(entry.time)}</span>
                    </div>
                    <p className="mt-2 text-xs text-fg-subtle">操作者 UID {entry.operator ?? '—'} · IP {entry.operateIp || '—'}{entry.impact ? ` · ${auditImpactLabel(entry.impact)}` : ''}{entry.targetUids ? ` · ${entry.targetUids.length} 个目标` : ''}</p>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <div className="min-w-0">
                        <p className="mb-1 text-2xs font-medium text-fg-subtle">变更前</p>
                        <div className="text-xs"><StructuredValue value={entry.before} /></div>
                      </div>
                      <div className="min-w-0">
                        <p className="mb-1 text-2xs font-medium text-fg-subtle">变更后</p>
                        <div className="text-xs"><StructuredValue value={entry.after} /></div>
                      </div>
                      {entry.progress ? (
                        <div className="min-w-0">
                          <p className="mb-1 text-2xs font-medium text-fg-subtle">执行阶段</p>
                          <div className="text-xs"><StructuredValue value={entry.progress} /></div>
                        </div>
                      ) : null}
                      {entry.detail ? (
                        <div className="min-w-0">
                          <p className="mb-1 text-2xs font-medium text-fg-subtle">结果摘要</p>
                          <div className="text-xs"><StructuredValue value={entry.detail} /></div>
                        </div>
                      ) : null}
                    </div>
                    {entry.error?.message ? <p className="mt-2 text-xs text-danger-fg">{entry.error.message}</p> : null}
                  </div>
                ))}
              </div>
            ) : <EmptyState compact title="暂无账号管理审计" />}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

function AccountDetailPanel({ detail, metadata }: { detail: AccountDetail; metadata: AccountMetadata }) {
  const bs = useBootstrap();
  const account = detail.account;
  const [tab, setTab] = useState<DetailTab>(detailTabFromUrl);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [profile, setProfile] = useState(() => ({
    username: account.username,
    email: account.email,
    displayName: account.displayName,
    avatar: account.avatar || '',
    qq: account.qq || '',
    gender: String(account.gender ?? 0),
    bio: account.bio || '',
    school: account.school || '',
    studentId: account.studentId || '',
  }));
  const [nextPassword, setNextPassword] = useState('');
  const [verifyPassword, setVerifyPassword] = useState('');
  const [priv, setPriv] = useState(account.priv);
  const [membershipDomain, setMembershipDomain] = useState(metadata.groupDomain);
  const [membershipGroup, setMembershipGroup] = useState(metadata.groups[0]?.name || '');
  const [roleDomain, setRoleDomain] = useState(metadata.roleDomain);
  const [role, setRole] = useState(metadata.roles[0] || '');

  useEffect(() => {
    setTab(detailTabFromUrl());
    setPending(null);
    setProfile({ username: account.username, email: account.email, displayName: account.displayName, avatar: account.avatar || '', qq: account.qq || '', gender: String(account.gender ?? 0), bio: account.bio || '', school: account.school || '', studentId: account.studentId || '' });
    setNextPassword('');
    setVerifyPassword('');
    setPriv(account.priv);
  }, [account.uid]);

  useEffect(() => {
    const syncTabFromHistory = () => setTab(detailTabFromUrl());
    window.addEventListener('popstate', syncTabFromHistory);
    return () => window.removeEventListener('popstate', syncTabFromHistory);
  }, []);

  const selectTab = (next: DetailTab) => {
    setTab(next);
    window.history.pushState({}, '', detailHref({ view: next === 'profile' ? null : next }));
  };

  const target = `${account.displayName || account.username}（UID ${account.uid}）`;
  const protectedMessage = account.protected ? 'UID 2 是固定超级管理员，此页面只展示其只读档案。' : null;
  const changeProfile = () => {
    const before = { username: account.username, email: account.email, displayName: account.displayName, avatar: account.avatar, qq: account.qq, gender: account.gender, bio: account.bio, school: account.school, studentId: account.studentId };
    const after = { ...profile, gender: Number(profile.gender) };
    const identityChanged = profile.username.trim() !== account.username || profile.email.trim() !== account.email;
    setPending({
      title: `保存 ${target} 的资料`,
      description: '仅更新明确列出的账号资料字段，UID 与系统派生字段不会改变。',
      impact: identityChanged ? '用户名或邮箱将改变登录标识，需要当前管理员密码再认证。' : '更新基础资料；不影响权限和业务数据。',
      before,
      after,
      requirePassword: identityChanged,
      fields: { operation: 'update_profile', uid: String(account.uid), expectedProfileVersion: account.profileVersion, ...profile },
      confirmLabel: '保存资料',
    });
  };
  const changePassword = async () => {
    if (!nextPassword || nextPassword !== verifyPassword) return;
    if (!(await confirmDialog(`替换 ${target} 的密码？`, { confirmLabel: '替换密码', destructive: true }))) return;
    setPending({
      title: `替换 ${target} 的密码`,
      description: '旧密码不可查看。新密码设置后立即生效，不要求用户下次登录再次修改。',
      impact: '替换密码，并撤销该账号全部登录 session、恢复 token 与 API/工具 token。',
      before: { password: '保持加密且不可见', access: '当前可能存在有效凭据' },
      after: { password: '已替换', access: '全部撤销' },
      fields: { operation: 'password', uid: String(account.uid), __newPassword: nextPassword, __verifyPassword: verifyPassword },
      confirmLabel: '替换密码',
      destructive: true,
    });
  };
  const simpleAction = async (operation: string, title: string, impact: string, before: unknown, after: unknown, fields: Record<string, string> = {}, destructive = false) => {
    if (destructive && !(await confirmDialog(`${title}：${target}？`, { destructive: true, confirmLabel: title }))) return;
    setPending({
      title: `${title}：${target}`,
      description: '该操作由服务端再次校验目标与权限，并写入账号管理审计。',
      impact,
      before,
      after,
      fields: { operation, uid: String(account.uid), ...fields },
      confirmLabel: title,
      destructive,
    });
  };
  const changeRole = () => {
    const current = detail.memberships.find((item) => item.domainId === roleDomain);
    simpleAction(
      'role',
      '设置域角色',
      `在 ${roleDomain} 域将角色设置为 ${role}。`,
      current || null,
      { domainId: roleDomain, role },
      { targetDomainId: roleDomain, role, expectedRole: current?.role || '', expectedJoin: String(!!current) },
    );
  };
  const changeGroup = (action: 'add' | 'remove') => {
    const member = detail.groups.some((item) => item.domainId === membershipDomain && item.name === membershipGroup);
    simpleAction(
      'group',
      action === 'add' ? '加入用户组' : '移出用户组',
      `${action === 'add' ? '加入' : '移出'} ${membershipDomain}/${membershipGroup}。`,
      { member },
      { member: action === 'add' },
      { targetDomainId: membershipDomain, group: membershipGroup, action, expectedMember: String(member) },
      action === 'remove',
    );
  };

  useEffect(() => {
    if (
      new URLSearchParams(window.location.search).get('action') !== 'impersonate'
      || account.protected
      || account.isVirtual
      || account.isAdmin
      || account.status === 'disabled'
    ) {
      return;
    }
    setPending({
      title: `切换账号：${target}`,
      description: '该操作由服务端再次校验目标与权限，并写入账号管理审计。',
      impact: '当前会话将以目标账号浏览；顶部持续显示代理身份并可一键返回。',
      before: { actorUid: bs.user.id, targetUid: account.uid },
      after: { activeUid: account.uid },
      fields: { operation: 'impersonate', uid: String(account.uid) },
      confirmLabel: '切换账号',
    });
  }, [account.isAdmin, account.isVirtual, account.protected, account.status, account.uid, bs.user.id, target]);

  if (account.isVirtual) {
    return <VirtualAccountDetailPanel detail={detail} />;
  }

  const tabs = [
    { value: 'profile' as const, label: '基本资料' },
    { value: 'security' as const, label: '账号安全' },
    { value: 'permissions' as const, label: '权限与成员关系' },
    { value: 'related' as const, label: '关联数据' },
    { value: 'audit' as const, label: '操作审计' },
  ];

  return (
    <Panel>
      <div className="space-y-4">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar className="size-11 shrink-0">{account.avatarUrl ? <AvatarImage src={account.avatarUrl} alt={account.username} /> : null}<AvatarFallback>{makeInitials(account.displayName || account.username)}</AvatarFallback></Avatar>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 truncate text-sm font-semibold text-fg">{account.displayName || account.username}</span>
              <Badge tone="neutral" className="shrink-0">UID {account.uid}</Badge>
              {account.isAdmin ? <Badge tone="brand" className="shrink-0">系统管理员</Badge> : null}
              {account.status === 'disabled' ? <Badge tone="danger" className="shrink-0">已禁用</Badge> : null}
            </div>
            <p className="truncate text-sm text-fg-muted">{account.username} · {account.email}</p>
          </div>
        </div>
        {protectedMessage ? <Alert tone="warning">{protectedMessage}</Alert> : (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={account.isAdmin || account.status === 'disabled'}
              title={account.isAdmin ? '不能切换到系统管理员账号' : account.status === 'disabled' ? '不能切换到已禁用账号' : undefined}
              onClick={() => { void simpleAction('impersonate', '切换账号', '当前会话将以目标账号浏览；顶部持续显示代理身份并可一键返回。', { actorUid: bs.user.id, targetUid: account.uid }, { activeUid: account.uid }); }}
            >
              <UserCog />切换账号
            </Button>
            {account.status === 'disabled' ? (
              <Button type="button" size="sm" variant="secondary" onClick={() => { void simpleAction('restore', '恢复账号', '恢复禁用前保存的非系统管理员权限，不恢复系统管理员位。', { status: account.status, priv: account.priv }, { status: 'enabled', priv: account.disabled?.previousPriv || metadata.defaultPriv }, { expectedPriv: String(account.priv) }); }}><ArchiveRestore />恢复</Button>
            ) : (
              <Button type="button" size="sm" variant="danger-soft" disabled={account.isAdmin || account.uid === bs.user.id} onClick={() => { void simpleAction('disable', '禁用账号', '可逆禁用并撤销全部访问凭据；题目、提交、消息和其他业务数据不会删除。', { status: account.status, priv: account.priv }, { status: 'disabled', businessData: '保留' }, { expectedPriv: String(account.priv) }, true); }}><Ban />禁用</Button>
            )}
          </div>
        )}
        <PageTabs value={tab} onValueChange={selectTab} items={tabs} className="max-w-full min-w-0" aria-label="账号档案分区" />
      </div>
      <div className="mt-5 border-t border-line-subtle pt-5">
        {tab === 'profile' ? (
          <div className="space-y-5">
            <FormSection title="可维护资料" description="UID、注册/登录时间与登录历史是只读系统事实。">
              <FormRow columns={2}>
                <FormField label="UID"><Input value={account.uid} disabled /></FormField>
                <FormField label="用户名"><Input value={profile.username} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, username: event.target.value }))} /></FormField>
                <FormField label="邮箱"><Input type="email" value={profile.email} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, email: event.target.value }))} /></FormField>
                <FormField label="system 域展示名"><Input value={profile.displayName} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, displayName: event.target.value }))} /></FormField>
                <FormField label="头像规格"><Input value={profile.avatar} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, avatar: event.target.value }))} placeholder="gravatar:… 或 url:…" /></FormField>
                <FormField label="QQ"><Input value={profile.qq} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, qq: event.target.value }))} /></FormField>
                <FormField label="性别"><SimpleSelect value={profile.gender} disabled={account.protected} onValueChange={(gender) => setProfile((current) => ({ ...current, gender }))} options={[{ value: '0', label: '未设置' }, { value: '1', label: '男' }, { value: '2', label: '女' }]} /></FormField>
                <FormField label="学校"><Input value={profile.school} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, school: event.target.value }))} /></FormField>
                <FormField label="学号"><Input value={profile.studentId} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, studentId: event.target.value }))} /></FormField>
              </FormRow>
              <FormField label="简介"><Textarea value={profile.bio} disabled={account.protected} onChange={(event) => setProfile((current) => ({ ...current, bio: event.target.value }))} /></FormField>
              {!account.protected ? <div className="flex justify-end"><Button type="button" variant="primary" onClick={changeProfile}><Save />保存资料</Button></div> : null}
            </FormSection>
            <dl className="divide-y divide-line-subtle">
              <div className="py-3">
                <dt className="text-2xs font-medium text-fg-subtle">注册时间</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={formatDate(account.registeredAt)} /></dd>
              </div>
              <div className="py-3">
                <dt className="text-2xs font-medium text-fg-subtle">最近登录</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={formatDate(account.lastLoginAt)} /></dd>
              </div>
              <div className="py-3">
                <dt className="text-2xs font-medium text-fg-subtle">注册 IP</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={account.registrationIps} /></dd>
              </div>
              <div className="py-3">
                <dt className="text-2xs font-medium text-fg-subtle">最近登录 IP</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={account.lastLoginIp || '—'} /></dd>
              </div>
              {account.disabled ? (
                <div className="py-3">
                  <dt className="text-2xs font-medium text-fg-subtle">禁用快照（只读）</dt>
                  <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={{ ...account.disabled, banReason: account.banReason || '—' }} /></dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}

        {tab === 'security' ? (
          <div className="space-y-5">
            {!account.protected ? (
              <FormSection title="替换密码" description="不会展示旧密码。成功后会撤销该账号的全部访问凭据。">
                <FormRow columns={2}>
                  <FormField label="新密码"><Input type="password" autoComplete="new-password" value={nextPassword} onChange={(event) => setNextPassword(event.target.value)} /></FormField>
                  <FormField label="再次输入" error={verifyPassword && nextPassword !== verifyPassword ? '两次输入不一致' : undefined}><Input type="password" autoComplete="new-password" value={verifyPassword} onChange={(event) => setVerifyPassword(event.target.value)} /></FormField>
                </FormRow>
                <div className="flex justify-end"><Button type="button" variant="danger-soft" disabled={!nextPassword || nextPassword !== verifyPassword} onClick={changePassword}><KeyRound />替换密码并撤销凭据</Button></div>
              </FormSection>
            ) : null}
            <div className="grid gap-6 lg:grid-cols-2">
              <section className="min-w-0">
                <h3 className="text-sm font-semibold text-fg">二次验证与 OAuth</h3>
                <div className="divide-y divide-line-subtle">
                  <div className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">TOTP</p>
                      <p className="text-xs text-fg-subtle">{detail.security.hasTfa ? '已启用' : '未启用'}</p>
                    </div>
                    {detail.security.hasTfa && !account.protected ? <Button size="sm" variant="danger-soft" className="shrink-0" onClick={() => { void simpleAction('security', '清除 TOTP', '移除目标账号当前的 TOTP 配置。', { enabled: true }, { enabled: false }, { action: 'clear_tfa' }, true); }}><Trash2 />清除</Button> : null}
                  </div>
                  <div className="py-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">WebAuthn / Passkey</p>
                        <p className="text-xs text-fg-subtle">{detail.security.authenticators.length} 个设备</p>
                      </div>
                      {detail.security.authenticators.length && !account.protected ? <Button size="sm" variant="danger-soft" className="shrink-0" onClick={() => { void simpleAction('security', '移除全部 Passkey', '移除目标账号的全部 WebAuthn/passkey，不展示任何 credential。', { count: detail.security.authenticators.length }, { count: 0 }, { action: 'clear_webauthn' }, true); }}><Trash2 />全部移除</Button> : null}
                    </div>
                    {detail.security.authenticators.length ? (
                      <div className="mt-2 divide-y divide-line-subtle">
                        {detail.security.authenticators.map((item, index) => (
                          <div key={`${item.name}-${index}`} className="py-2 text-xs">
                            <p className="font-medium">{item.name || `设备 ${index + 1}`}</p>
                            <p className="text-fg-subtle">{item.deviceType || item.credentialType || '未知类型'} · {formatDate(item.registeredAt)}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="py-3">
                    <p className="text-sm font-medium">OAuth 关联</p>
                    {detail.security.oauth.length ? (
                      <div className="mt-2 divide-y divide-line-subtle">
                        {detail.security.oauth.map((item) => (
                          <div key={item.platform} className="flex items-center justify-between gap-2 py-2">
                            <span className="min-w-0 truncate text-sm">{item.platform}</span>
                            {!account.protected ? <Button size="sm" variant="danger-soft" className="shrink-0" onClick={() => { void simpleAction('security', `解除 ${item.platform}`, '解除指定 OAuth 平台关联，不返回平台 secret。', { platform: item.platform, linked: true }, { platform: item.platform, linked: false }, { action: 'unlink_oauth', platform: item.platform }, true); }}><Link2Off />解除</Button> : null}
                          </div>
                        ))}
                      </div>
                    ) : <p className="mt-2 text-xs text-fg-subtle">无 OAuth 关联</p>}
                  </div>
                </div>
              </section>
              <section className="min-w-0">
                <h3 className="text-sm font-semibold text-fg">访问凭据</h3>
                {!account.protected ? (
                  <div className="flex flex-wrap gap-2 py-3">
                    <Button size="sm" variant="danger-soft" onClick={() => void simpleAction('security', '撤销全部 session', '目标账号将在所有已登录设备退出。', { sessions: detail.security.sessions.length }, { sessions: 0 }, { action: 'revoke_sessions' }, true)}><LogOut />撤销 session</Button>
                    <Button size="sm" variant="danger-soft" onClick={() => void simpleAction('security', '撤销 API/工具 token', '撤销与目标账号绑定的 API/工具访问凭据。', { apiTokens: detail.security.apiTokens.filter((item) => !item.revoked).length }, { apiTokens: 0 }, { action: 'revoke_api_tokens' }, true)}><KeyRound />撤销 API token</Button>
                    <Button size="sm" variant="danger-soft" onClick={() => void simpleAction('security', '撤销全部访问凭据', '同时撤销 session、恢复 token 与 API/工具 token。', { sessions: detail.security.sessions.length, apiTokens: detail.security.apiTokens.filter((item) => !item.revoked).length }, { sessions: 0, apiTokens: 0 }, { action: 'revoke_all' }, true)}><ShieldAlert />全部撤销</Button>
                  </div>
                ) : null}
                <div className="divide-y divide-line-subtle">
                  <div className="py-3">
                    <p className="mb-2 text-sm font-medium">登录 session（仅元数据）</p>
                    {detail.security.sessions.length ? (
                      <div className="divide-y divide-line-subtle">
                        {detail.security.sessions.map((session, index) => (
                          <div key={`${session.createdAt}-${index}`} className="py-2 text-xs">
                            <p>{formatDate(session.updatedAt || session.createdAt)} · {session.updatedIp || session.createdIp || '未知 IP'}</p>
                            <p className="truncate text-fg-subtle">{session.userAgent || '未知设备'}</p>
                          </div>
                        ))}
                      </div>
                    ) : <p className="text-xs text-fg-subtle">无有效 session</p>}
                  </div>
                  <div className="py-3">
                    <p className="mb-2 text-sm font-medium">API/工具 token（仅元数据）</p>
                    {detail.security.apiTokens.length ? (
                      <div className="divide-y divide-line-subtle">
                        {detail.security.apiTokens.map((item) => (
                          <div key={item.id} className="py-2 text-xs">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <p className="min-w-0 truncate font-medium">{item.label || item.display || '未命名'}</p>
                              {item.revoked ? <Badge tone="neutral" className="shrink-0">已撤销</Badge> : <Badge tone="success" className="shrink-0">有效</Badge>}
                            </div>
                            <p className="mt-1 text-fg-subtle">最近使用 {formatDate(item.lastUsedAt)}</p>
                            <div className="mt-1.5 flex flex-wrap gap-1">{item.channels.length ? item.channels.map((channel) => <Badge key={channel} variant="outline">{channel}</Badge>) : <span className="text-fg-subtle">无频道</span>}</div>
                          </div>
                        ))}
                      </div>
                    ) : <p className="text-xs text-fg-subtle">无账号绑定 token</p>}
                  </div>
                </div>
              </section>
            </div>
          </div>
        ) : null}

        {tab === 'permissions' ? (
          <div className="space-y-5">
            <FormSection title="全站 privilege" description="普通管理员不能写 PRIV_ALL/-1。提升或降级系统管理员会撤销目标访问凭据。">
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {metadata.privileges.map((entry) => {
                  const description = privilegeDescription(entry.key);
                  return (
                    <label key={entry.key} className="flex items-start gap-2 py-3">
                      <Checkbox checked={(priv & entry.value) === entry.value} disabled={account.protected || account.status === 'disabled'} onCheckedChange={(checked) => setPriv((current) => checked ? current | entry.value : current & ~entry.value)} />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{privilegeLabel(entry.key)}</span>
                        <span className="block font-mono text-2xs text-fg-subtle">{entry.key} · {entry.value}</span>
                        {description ? <span className="mt-0.5 block text-2xs text-fg-subtle">{description}</span> : null}
                      </span>
                    </label>
                  );
                })}
              </div>
              {!account.protected ? <div className="flex justify-end"><Button type="button" variant={account.isAdmin && (priv & PRIV.PRIV_EDIT_SYSTEM) === 0 ? 'danger-soft' : 'primary'} disabled={account.status === 'disabled' || priv === account.priv} onClick={() => setPending({ title: `修改 ${target} 的全站权限`, description: '系统将再次校验 UID 2、操作者自降和最后管理员保护。', impact: '全站 privilege 位将立即改变；管理员位变化时撤销目标访问凭据。', before: { priv: account.priv, isAdmin: account.isAdmin }, after: { priv, isAdmin: (priv & PRIV.PRIV_EDIT_SYSTEM) === PRIV.PRIV_EDIT_SYSTEM }, fields: { operation: 'privilege', uid: String(account.uid), priv: String(priv), expectedPriv: String(account.priv) }, confirmLabel: '保存权限', destructive: account.isAdmin && (priv & PRIV.PRIV_EDIT_SYSTEM) === 0 })}><ShieldCheck />保存权限</Button></div> : null}
            </FormSection>
            <div className="grid gap-6 lg:grid-cols-2">
              <section className="min-w-0">
                <h3 className="text-sm font-semibold text-fg">域成员与角色</h3>
                {detail.memberships.length ? (
                  <div className="divide-y divide-line-subtle">
                    {detail.memberships.map((item) => (
                      <div key={item.domainId} className="flex items-center justify-between gap-3 py-3">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium">{item.domainName}</p>
                          <p className="truncate text-xs text-fg-subtle">{item.domainId}</p>
                        </div>
                        <Badge variant="outline" className="shrink-0">{item.role}</Badge>
                      </div>
                    ))}
                  </div>
                ) : <p className="py-3 text-sm text-fg-muted">无域成员关系</p>}
                {!account.protected ? (
                  <div className="space-y-3 border-t border-line-subtle py-3">
                    <FormField label="目标域">
                      <SimpleSelect value={roleDomain} onValueChange={setRoleDomain} disabled options={metadata.domains.map((item) => ({ value: item.id, label: `${item.name} (${item.id})` }))} />
                      <p className="text-xs text-fg-subtle">角色选项来自筛选区当前角色域。</p>
                    </FormField>
                    <FormField label="角色"><SimpleSelect value={role} onValueChange={setRole} options={metadata.roles.map((item) => ({ value: item, label: item }))} placeholder="该域暂无角色" /></FormField>
                    <Button type="button" size="sm" variant="secondary" disabled={!role} onClick={changeRole}><UserCog />设置角色</Button>
                  </div>
                ) : null}
              </section>
              <section className="min-w-0">
                <h3 className="text-sm font-semibold text-fg">用户组</h3>
                {detail.groups.length ? <div className="flex flex-wrap gap-2 py-3">{detail.groups.map((item) => <Badge key={`${item.domainId}/${item.name}`} tone="neutral">{item.domainId} / {item.name}</Badge>)}</div> : <p className="py-3 text-sm text-fg-muted">未加入用户组</p>}
                {!account.protected ? (
                  <div className="space-y-3 border-t border-line-subtle py-3">
                    <FormField label="目标域">
                      <SimpleSelect value={membershipDomain} onValueChange={setMembershipDomain} disabled options={metadata.domains.map((item) => ({ value: item.id, label: `${item.name} (${item.id})` }))} />
                      <p className="text-xs text-fg-subtle">用户组选项来自筛选区当前用户组域。</p>
                    </FormField>
                    <FormField label="用户组"><SimpleSelect value={membershipGroup} onValueChange={setMembershipGroup} options={metadata.groups.map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }))} placeholder="该域暂无用户组" /></FormField>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" size="sm" variant="secondary" disabled={!membershipGroup} onClick={() => { void changeGroup('add'); }}><Plus />加入</Button>
                      <Button type="button" size="sm" variant="danger-soft" disabled={!membershipGroup} onClick={() => { void changeGroup('remove'); }}><Trash2 />移出</Button>
                    </div>
                  </div>
                ) : null}
              </section>
            </div>
          </div>
        ) : null}

        {tab === 'related' ? (
          <div className="space-y-5">
            <dl className="grid gap-x-4 sm:grid-cols-3">
              <div className="min-w-0 py-3">
                <dt className="text-2xs font-medium text-fg-subtle">system 域练习提交</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={detail.related.submissionCount} /></dd>
              </div>
              <div className="min-w-0 py-3">
                <dt className="text-2xs font-medium text-fg-subtle">system 域通过提交</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={detail.related.acceptedCount} /></dd>
              </div>
              <div className="min-w-0 py-3">
                <dt className="text-2xs font-medium text-fg-subtle">system 域拥有题目</dt>
                <dd className="mt-0.5 min-w-0 text-xs"><StructuredValue value={detail.related.ownedProblems} /></dd>
              </div>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="secondary" size="sm"><a href={domainPath(detail.related.links.submissions)}>查看练习提交</a></Button>
              <Button asChild variant="secondary" size="sm"><a href={domainPath(detail.related.links.ownedProblems)}>查看拥有题目</a></Button>
              {detail.binding.available ? <Button asChild variant="secondary" size="sm"><a href={domainPath(`/admin/userbind/students?q=${encodeURIComponent(account.studentId || account.username)}`)}>打开绑定管理</a></Button> : null}
            </div>
            <div className="py-3 text-sm">
              <h3 className="mb-3 text-sm font-semibold text-fg">绑定档案（只读）</h3>
              {detail.binding.available ? detail.binding.student ? <StructuredValue value={detail.binding.student} /> : <p className="text-fg-muted">当前账号未绑定学生档案</p> : <Alert tone="danger">用户绑定模块不可用；未将其伪装为空数据。</Alert>}
            </div>
            <div>
              <h3 className="text-sm font-semibold text-fg">最近登录活动（只读）</h3>
              {detail.activity.length ? (
                <div className="divide-y divide-line-subtle">
                  {detail.activity.map((item, index) => (
                    <div key={`${item.time}-${index}`} className="py-3 text-xs">
                      <p>{formatDate(item.time)} · {item.operateIp || '未知 IP'}</p>
                      <p className="truncate text-fg-subtle">{item.ua || '未知设备'}</p>
                    </div>
                  ))}
                </div>
              ) : <p className="py-3 text-sm text-fg-muted">暂无登录活动记录</p>}
            </div>
          </div>
        ) : null}

        {tab === 'audit' ? (
          <div className="space-y-3">
            <p className="text-sm text-fg-muted">最近 50 条与此账号相关的账号管理审计。秘密字段已在服务端净化。</p>
            {detail.audit.length ? (
              <div className="divide-y divide-line-subtle">
                {detail.audit.map((entry, index) => (
                  <div key={entry._id || `${entry.time}-${index}`} className="py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Badge tone={entry.result === 'success' ? 'success' : entry.result === 'failed' ? 'danger' : 'neutral'}>{auditResultLabel(entry.result)}</Badge>
                        <span className="text-xs font-medium">{auditTypeLabel(entry.type)}</span>
                      </div>
                      <span className="shrink-0 text-xs text-fg-subtle">{formatDate(entry.time)}</span>
                    </div>
                    <p className="mt-2 text-xs text-fg-subtle">操作者 UID {entry.operator ?? '—'} · IP {entry.operateIp || '—'}{entry.impact ? ` · ${auditImpactLabel(entry.impact)}` : ''}{entry.targetUids ? ` · ${entry.targetUids.length} 个目标` : ''}</p>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <div className="min-w-0">
                        <p className="mb-1 text-2xs font-medium text-fg-subtle">变更前</p>
                        <div className="text-xs"><StructuredValue value={entry.before} /></div>
                      </div>
                      <div className="min-w-0">
                        <p className="mb-1 text-2xs font-medium text-fg-subtle">变更后</p>
                        <div className="text-xs"><StructuredValue value={entry.after} /></div>
                      </div>
                      {entry.progress ? (
                        <div className="min-w-0">
                          <p className="mb-1 text-2xs font-medium text-fg-subtle">执行阶段</p>
                          <div className="text-xs"><StructuredValue value={entry.progress} /></div>
                        </div>
                      ) : null}
                      {entry.detail ? (
                        <div className="min-w-0">
                          <p className="mb-1 text-2xs font-medium text-fg-subtle">结果摘要</p>
                          <div className="text-xs"><StructuredValue value={entry.detail} /></div>
                        </div>
                      ) : null}
                    </div>
                    {entry.error?.message ? <p className="mt-2 text-xs text-danger-fg">{entry.error.message}</p> : null}
                  </div>
                ))}
              </div>
            ) : <EmptyState compact title="暂无账号管理审计" />}
          </div>
        ) : null}
      </div>
      <SensitiveActionDialog
        action={pending}
        onClose={() => {
          setPending(null);
          if (new URLSearchParams(window.location.search).has('action')) {
            window.history.replaceState({}, '', detailHref({ action: null }));
          }
        }}
      />
    </Panel>
  );
}

export function AdminAccountsPage() {
  const bs = useBootstrap();
  const data = bs.page.data as AdminAccountsData;
  const canManageVirtual = hasPriv(bs.user.priv, PRIV.PRIV_EDIT_SYSTEM);
  const [accounts, setAccounts] = useState<AccountRow[]>(data.accounts);
  const [total, setTotal] = useState<number>(data.total);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [createVirtualOpen, setCreateVirtualOpen] = useState(false);
  const [editingVirtual, setEditingVirtual] = useState<AccountRow | null>(null);
  const [togglingVirtualUid, setTogglingVirtualUid] = useState<number | null>(null);
  const [virtualFeedback, setVirtualFeedback] = useState<{ tone: 'success' | 'danger'; message: string } | null>(null);
  const [importOpen, setImportOpen] = useState(() => new URLSearchParams(window.location.search).get('view') === 'import');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [created, setCreated] = useState<{ uid: number; username: string; password: string } | null>(null);
  const selectedArray = useMemo(() => [...selected].sort((a, b) => a - b), [selected]);

  useEffect(() => {
    setAccounts(data.accounts);
    setTotal(data.total);
  }, [data.accounts, data.total]);

  useEffect(() => {
    const syncImportFromHistory = () => setImportOpen(new URLSearchParams(window.location.search).get('view') === 'import');
    window.addEventListener('popstate', syncImportFromHistory);
    return () => window.removeEventListener('popstate', syncImportFromHistory);
  }, []);

  const openImport = () => {
    window.history.pushState({}, '', accountHref({ view: 'import' }));
    setImportOpen(true);
  };
  const closeImport = () => {
    if (new URLSearchParams(window.location.search).get('view') === 'import') {
      window.history.replaceState({}, '', accountHref({ view: null }));
    }
    setImportOpen(false);
  };

  const handleVirtualCreated = (item: VirtualAccountView) => {
    const accountTypeFilter = data.filters.accountType || 'all';
    const statusFilter = data.filters.status || 'all';
    const row = virtualViewToAccountRow(item);
    if ((accountTypeFilter === 'all' || accountTypeFilter === 'virtual') && (statusFilter === 'all' || statusFilter === 'enabled')) {
      setAccounts((current) => [row, ...current.filter((entry) => entry.uid !== row.uid)]);
      setTotal((current) => current + 1);
    }
    setVirtualFeedback({ tone: 'success', message: `已创建虚拟/课程组账号「${item.uname}」（UID ${item.uid}）。` });
  };

  const handleVirtualUpdated = (item: VirtualAccountView) => {
    setAccounts((current) => current.map((entry) => (entry.uid === item.uid ? virtualViewToAccountRow(item, entry) : entry)));
    setVirtualFeedback({ tone: 'success', message: `已更新虚拟账号「${item.uname}」（版本号 v${item.revision}）。` });
  };

  const handleVirtualToggle = async (account: AccountRow) => {
    if (!canManageVirtual || togglingVirtualUid !== null) return;
    const nextActive = account.status === 'disabled';
    if (
      !nextActive
      && !(await confirmDialog(
        `确认停用虚拟账号「${account.username}」（UID ${account.uid}）？停用后不可新指定为公共知识导图或题目归属，既有归属与公开主页保留展示。`,
        { destructive: true, confirmLabel: '停用虚拟账号' },
      ))
    ) {
      return;
    }
    setTogglingVirtualUid(account.uid);
    setVirtualFeedback(null);
    try {
      const payload = await postOperation({
        operation: 'toggle_virtual',
        uid: String(account.uid),
        active: String(nextActive),
        expectedRevision: String(typeof account.virtualRevision === 'number' && account.virtualRevision >= 1 ? account.virtualRevision : 1),
      });
      const item = parseVirtualMutationItem(payload);
      setAccounts((current) => current.map((entry) => (entry.uid === item.uid ? virtualViewToAccountRow(item, entry) : entry)));
      setVirtualFeedback({
        tone: 'success',
        message: item.active ? `已启用虚拟账号「${item.uname}」。` : `已停用虚拟账号「${item.uname}」。`,
      });
    } catch (toggleError) {
      setVirtualFeedback({ tone: 'danger', message: toggleError instanceof Error ? toggleError.message : String(toggleError) });
    } finally {
      setTogglingVirtualUid(null);
    }
  };

  return (
    <AdminPage
      title="全站账号管理"
      description={`管理常规账号与不可登录虚拟/课程组账号。UID ${data.metadata.superadminUid} 为只读超级管理员；不提供永久删除或任意字段编辑。`}
      requiredPriv={PRIV.PRIV_EDIT_SYSTEM}
      hideSidebar
      contentClassName="min-w-0 pb-6"
      actions={(
        <>
          {canManageVirtual ? (
            <Button type="button" variant="secondary" onClick={() => setCreateVirtualOpen(true)}><Plus />新建虚拟账号</Button>
          ) : null}
          <Button type="button" variant="secondary" onClick={openImport}><FileUp />批量导入</Button>
          <Button asChild variant="secondary"><a href={exportHref()}><Download />导出 CSV</a></Button>
          <Button type="button" variant="primary" onClick={() => setCreateOpen(true)}><Plus />创建账号</Button>
        </>
      )}
    >
      <AccountFiltersPanel data={data} />
      {virtualFeedback ? <Alert tone={virtualFeedback.tone}>{virtualFeedback.message}</Alert> : null}
      {new URLSearchParams(window.location.search).get('view') === 'permissions' ? (
        <Alert tone="info">
          旧权限管理入口已合并到账号档案。请选择一个账号，页面会直接打开“权限与成员关系”。
        </Alert>
      ) : null}
      <AccountList
        data={data}
        accounts={accounts}
        total={total}
        selected={selected}
        setSelected={setSelected}
        openBulk={() => setBulkOpen(true)}
        canManageVirtual={canManageVirtual}
        togglingVirtualUid={togglingVirtualUid}
        onEditVirtual={setEditingVirtual}
        onToggleVirtual={(account) => { void handleVirtualToggle(account); }}
      />
      <CreateAccountDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreated={setCreated} />
      {canManageVirtual ? (
        <>
          <CreateVirtualAccountDialog
            open={createVirtualOpen}
            onClose={() => setCreateVirtualOpen(false)}
            onCreated={handleVirtualCreated}
          />
          <EditVirtualAccountDialog
            target={editingVirtual}
            onClose={() => setEditingVirtual(null)}
            onUpdated={handleVirtualUpdated}
          />
        </>
      ) : null}
      <OneTimePasswordDialog result={created} onClose={() => { setCreated(null); window.location.reload(); }} />
      <ImportAccountsDialog open={importOpen} onClose={closeImport} />
      <BulkActionDialog open={bulkOpen} selected={selectedArray} metadata={data.metadata} onClose={() => setBulkOpen(false)} />
    </AdminPage>
  );
}

export function AdminAccountDetailPage() {
  const bs = useBootstrap();
  const data = bs.page.data as AdminAccountDetailData;
  const account = data.detail.account;

  return (
    <AdminPage
      title="账号档案"
      description={
        account.isVirtual
          ? `${account.username}（UID ${account.uid}）的虚拟/课程组账号资料、归属与操作审计。`
          : `${account.displayName || account.username}（UID ${account.uid}）的资料、安全、权限、关联数据与操作审计。`
      }
      requiredPriv={PRIV.PRIV_EDIT_SYSTEM}
      hideSidebar
      contentClassName="min-w-0 pb-6"
      actions={(
        <Button asChild variant="secondary">
          <a href={domainPath(data.returnTo || ENDPOINT)}><ChevronLeft />返回账号列表</a>
        </Button>
      )}
    >
      <AccountDetailPanel detail={data.detail} metadata={data.metadata} />
    </AdminPage>
  );
}
