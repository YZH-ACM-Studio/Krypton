import {
  inferProblemCollabPreset,
  isProblemCapability,
  isProblemCollabPreset,
  isRecord,
  normalizeProblemCapabilities,
  PROBLEM_CAPABILITIES,
  PROBLEM_COLLAB_PRESET_CAPABILITIES,
  type ProblemCapability,
  type ProblemCollabPreset,
} from '@hydrooj/common';
import { ChevronDown, ChevronRight, Loader2, ShieldCheck, UserPlus } from 'lucide-react';
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { DomainUserSearchOption, domainUserSearchLabel, loadDomainUsers, type DomainUserOption } from '@/components/domain-user-search';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { MultiSelect } from '@/components/ui/multi-select';
import { Panel } from '@/components/ui/panel';
import { useContributionBatch } from '@/hooks/use-contribution-batch';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { domainPath } from '@/lib/domain-path';
import { createRequestId } from '@/lib/request-id';

/* ────────────────────────────────────────────────────────────────── */
/*  Generic reusable collaboration panel (Problems + Problem Sets)    */
/* ────────────────────────────────────────────────────────────────── */

export interface CollabPresetOption<TCapability extends string, TPreset extends string> {
  value: TPreset;
  label: string;
  description: string;
  capabilities: readonly TCapability[];
  disabled?: boolean;
  disabledReason?: string;
}

export interface CollabCapabilityOption<TCapability extends string> {
  value: TCapability;
  label: string;
  description: string;
  locked?: boolean;
}

export interface CollabMemberBadge {
  label: string;
  variant?: 'secondary' | 'outline' | 'soft';
  tone?: 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';
}

export interface CollabMemberRow {
  key: string;
  uid: number;
  name: string;
  presetLabel: string;
  capabilityLabels: string[];
  badges?: CollabMemberBadge[];
  metaText?: string;
  note?: string;
  extraLines?: string[];
  canRevoke?: boolean;
  canSelfRevoke?: boolean;
  revokeLabel?: string;
  revokeConfirmText?: string;
  extraActions?: ReactNode;
}

export interface UnifiedCollabGrantPayload<TCapability extends string, TPreset extends string> {
  users: DomainUserOption[];
  preset: TPreset;
  capabilities: TCapability[];
  note: string;
}

export interface UnifiedCollabPanelProps<TCapability extends string, TPreset extends string> {
  title: ReactNode;
  description?: string;
  headingId?: string;
  headerActions?: ReactNode;
  presets: readonly CollabPresetOption<TCapability, TPreset>[];
  capabilities: readonly CollabCapabilityOption<TCapability>[];
  defaultPreset: TPreset;
  customPresetValue: TPreset;
  resolvePresetFromCapabilities: (capabilities: readonly TCapability[], selectedPreset: TPreset) => TPreset;
  members: readonly CollabMemberRow[];
  loaded: boolean;
  loadError?: string;
  emptyText?: string;
  canGrant: boolean;
  grantButtonLabel?: string;
  dialogTitle?: string;
  singleUserOnly?: boolean;
  searchUsers: (query: string) => Promise<DomainUserOption[]>;
  onGrant: (payload: UnifiedCollabGrantPayload<TCapability, TPreset>) => Promise<void>;
  onRevoke: (member: CollabMemberRow) => Promise<void>;
  renderExtraFormFields?: (context: {
    preset: TPreset;
    capabilities: readonly TCapability[];
    busy: boolean;
  }) => ReactNode;
  onDialogOpenChange?: (open: boolean) => void;
}

export function UnifiedCollabPanel<TCapability extends string, TPreset extends string>({
  title,
  description,
  headingId = 'unified-collab-heading',
  headerActions,
  presets,
  capabilities,
  defaultPreset,
  customPresetValue,
  resolvePresetFromCapabilities,
  members,
  loaded,
  loadError = '',
  emptyText = '还没有协作者',
  canGrant,
  grantButtonLabel = '添加协作者',
  dialogTitle = '添加协作者',
  singleUserOnly = false,
  searchUsers,
  onGrant,
  onRevoke,
  renderExtraFormFields,
  onDialogOpenChange,
}: UnifiedCollabPanelProps<TCapability, TPreset>) {
  const [grantOpen, setGrantOpen] = useState(false);
  const [selectedUsers, setSelectedUsers] = useState<DomainUserOption[]>([]);
  const [selectedPreset, setSelectedPreset] = useState<TPreset>(defaultPreset);
  const [selectedCaps, setSelectedCaps] = useState<TCapability[]>(() => {
    const found = presets.find((item) => item.value === defaultPreset && !item.disabled) ?? presets.find((item) => !item.disabled);
    return found ? [...found.capabilities] : [];
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [note, setNote] = useState('');
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState('');
  const [revokeTarget, setRevokeTarget] = useState<CollabMemberRow | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState('');

  const enabledDefaultPreset = useMemo(
    () => presets.find((item) => item.value === defaultPreset && !item.disabled) ?? presets.find((item) => !item.disabled) ?? null,
    [defaultPreset, presets],
  );

  const openGrantDialog = () => {
    const presetItem = enabledDefaultPreset;
    setSelectedUsers([]);
    setSelectedPreset(presetItem ? presetItem.value : defaultPreset);
    setSelectedCaps(presetItem ? [...presetItem.capabilities] : []);
    setAdvancedOpen(false);
    setNote('');
    setGrantError('');
    setGrantOpen(true);
    onDialogOpenChange?.(true);
  };

  const closeGrantDialog = () => {
    if (grantBusy) return;
    setGrantOpen(false);
    setGrantError('');
    onDialogOpenChange?.(false);
  };

  const handleSelectPreset = (option: CollabPresetOption<TCapability, TPreset>) => {
    if (option.disabled || grantBusy) return;
    setSelectedPreset(option.value);
    setSelectedCaps([...option.capabilities]);
    setGrantError('');
  };

  const handleToggleCapability = (cap: CollabCapabilityOption<TCapability>) => {
    if (cap.locked || grantBusy) return;
    setSelectedCaps((current) => {
      const exists = current.includes(cap.value);
      const next = exists ? current.filter((item) => item !== cap.value) : [...current, cap.value];
      const ordered = capabilities.map((item) => item.value).filter((item) => next.includes(item));
      setSelectedPreset(resolvePresetFromCapabilities(ordered, selectedPreset));
      return ordered;
    });
    setGrantError('');
  };

  const handleSubmitGrant = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (grantBusy) return;
    if (!selectedUsers.length) {
      setGrantError('请选择至少一个目标用户');
      return;
    }
    if (!selectedCaps.length) {
      setGrantError('请至少选择一项协作能力');
      return;
    }
    setGrantBusy(true);
    setGrantError('');
    try {
      const resolvedPreset = resolvePresetFromCapabilities(selectedCaps, selectedPreset);
      await onGrant({
        users: selectedUsers,
        preset: resolvedPreset,
        capabilities: selectedCaps,
        note: note.trim(),
      });
      setSelectedUsers([]);
      setNote('');
      setGrantOpen(false);
      onDialogOpenChange?.(false);
    } catch (cause) {
      setGrantError(cause instanceof Error ? cause.message : '保存协作权限失败');
    } finally {
      setGrantBusy(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget || revokeBusy) return;
    setRevokeBusy(true);
    setRevokeError('');
    try {
      await onRevoke(revokeTarget);
      setRevokeTarget(null);
    } catch (cause) {
      setRevokeError(cause instanceof Error ? cause.message : '撤销协作者失败');
    } finally {
      setRevokeBusy(false);
    }
  };

  return (
    <Panel
      title={
        <span id={headingId} className="inline-flex items-center gap-1.5">
          <ShieldCheck className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span>{title}</span>
        </span>
      }
      description={description}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {headerActions}
          {canGrant ? (
            <Button type="button" size="sm" variant="secondary" disabled={!loaded || !enabledDefaultPreset} onClick={openGrantDialog}>
              <UserPlus className="size-3.5" aria-hidden="true" />
              {grantButtonLabel}
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="space-y-3" aria-labelledby={headingId}>
        {loadError ? <Alert tone="danger">{loadError}</Alert> : null}
        {!loaded ? (
          <p className="text-xs text-fg-subtle">加载中…</p>
        ) : members.length > 0 ? (
          <ul className="divide-y divide-line-subtle">
            {members.map((member) => (
              <li key={member.key} className="flex min-w-0 flex-col gap-3 py-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="min-w-0 max-w-full truncate font-medium">{member.name}</span>
                    <Badge variant="secondary" size="sm">
                      {member.presetLabel}
                    </Badge>
                    {member.badges?.map((badge, index) => (
                      <Badge key={`${member.key}-badge-${index}`} variant={badge.variant ?? 'outline'} tone={badge.tone ?? 'neutral'} size="sm">
                        {badge.label}
                      </Badge>
                    ))}
                  </div>
                  {member.capabilityLabels.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {member.capabilityLabels.map((label) => (
                        <span key={label} className="rounded-sm bg-surface-sunken px-2 py-0.5 text-2xs text-fg-muted">
                          {label}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {member.metaText ? <p className="break-words text-xs text-fg-subtle">{member.metaText}</p> : null}
                  {member.note ? <p className="break-words text-xs text-fg-muted">附言：{member.note}</p> : null}
                  {member.extraLines?.map((line, index) => (
                    <p key={`${member.key}-line-${index}`} className="break-words text-xs text-fg-subtle">
                      {line}
                    </p>
                  ))}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {member.extraActions}
                  {member.canRevoke || member.canSelfRevoke ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setRevokeError('');
                        setRevokeTarget(member);
                      }}
                    >
                      {member.revokeLabel ?? (member.canSelfRevoke && !member.canRevoke ? '退出协作' : '撤销')}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : loadError ? null : (
          <EmptyState compact title={emptyText} />
        )}
      </div>

      <Dialog open={grantOpen} onOpenChange={(open) => !open && closeGrantDialog()}>
        <DialogContent size="lg" onClose={closeGrantDialog}>
          <DialogHeader>
            <DialogTitle>{dialogTitle}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmitGrant}>
            <DialogBody className="space-y-4 p-5">
              {grantError ? <Alert tone="danger">{grantError}</Alert> : null}
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-fg-subtle">目标用户</label>
                <MultiSelect<DomainUserOption>
                  value={selectedUsers}
                  disabled={grantBusy}
                  onChange={(next) => setSelectedUsers(singleUserOnly ? (next.length ? [next[next.length - 1]] : []) : next)}
                  loadOptions={searchUsers}
                  getKey={(user) => String(user._id)}
                  getLabel={domainUserSearchLabel}
                  renderChip={(user) => `${user.uname || `uid:${user._id}`} · UID ${user._id}`}
                  renderOption={(user) => <DomainUserSearchOption user={user} />}
                  placeholder="输入 UID / 用户名 / 邮箱搜索"
                  emptyText="没有找到用户"
                />
              </div>

              <fieldset className="space-y-2" disabled={grantBusy}>
                <legend className="text-xs font-medium text-fg-subtle">权限预设档位</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {presets.map((option) => {
                    const active = selectedPreset === option.value;
                    return (
                      <Button
                        key={option.value}
                        type="button"
                        variant="ghost"
                        disabled={option.disabled || grantBusy}
                        aria-pressed={active}
                        onClick={() => handleSelectPreset(option)}
                        className={cn(
                          'h-auto w-full flex-col items-start justify-start gap-1 whitespace-normal rounded-md border px-3 py-2.5 text-left font-normal transition-colors',
                          active ? 'border-brand bg-brand-soft/60 text-fg hover:bg-brand-soft/60' : 'border-line bg-surface text-fg hover:bg-surface-hover',
                          option.disabled && 'cursor-not-allowed opacity-50 hover:bg-surface',
                        )}
                      >
                        <span className="text-sm font-medium">{option.label}</span>
                        <span className="text-xs text-fg-subtle">{option.disabled && option.disabledReason ? option.disabledReason : option.description}</span>
                      </Button>
                    );
                  })}
                </div>
              </fieldset>

              <div className="rounded-md border border-line">
                <Button
                  type="button"
                  variant="ghost"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((value) => !value)}
                  className="h-auto w-full justify-between whitespace-normal px-3 py-2.5 text-left text-xs font-medium text-fg hover:bg-surface-hover"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {advancedOpen ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <ChevronRight className="size-3.5" aria-hidden="true" />}
                    展开细粒度权限（已选 {selectedCaps.length} 项）
                  </span>
                  {selectedPreset === customPresetValue ? (
                    <Badge variant="outline" size="sm">
                      自定义组合
                    </Badge>
                  ) : null}
                </Button>
                {advancedOpen ? (
                  <div className="grid gap-2.5 border-t border-line p-3 sm:grid-cols-2">
                    {capabilities.map((cap) => {
                      const checked = selectedCaps.includes(cap.value);
                      return (
                        <label
                          key={cap.value}
                          className={cn(
                            'flex items-start gap-2.5 rounded-md border border-line-subtle p-2.5 text-xs',
                            cap.locked ? 'cursor-default bg-surface-sunken/70 opacity-80' : 'cursor-pointer hover:bg-surface-hover',
                          )}
                        >
                          <Checkbox
                            checked={checked}
                            disabled={grantBusy || cap.locked}
                            onChange={() => handleToggleCapability(cap)}
                          />
                          <span className="min-w-0 flex-1 space-y-0.5">
                            <span className="block font-medium text-fg">{cap.label}</span>
                            <span className="block text-fg-subtle">{cap.description}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              {renderExtraFormFields ? renderExtraFormFields({ preset: selectedPreset, capabilities: selectedCaps, busy: grantBusy }) : null}

              <div className="space-y-1.5">
                <label htmlFor={`${headingId}-note`} className="text-xs font-medium text-fg-subtle">
                  附言（可选）
                </label>
                <Input
                  id={`${headingId}-note`}
                  value={note}
                  disabled={grantBusy}
                  onChange={(event) => setNote(event.target.value)}
                  placeholder="说明本次协作分工或验题注意事项"
                />
              </div>
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="secondary" disabled={grantBusy} onClick={closeGrantDialog}>
                取消
              </Button>
              <Button type="submit" variant="primary" disabled={grantBusy || !selectedUsers.length || !selectedCaps.length}>
                {grantBusy ? '保存中…' : '保存授权'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!revokeTarget} onOpenChange={(open) => !open && !revokeBusy && setRevokeTarget(null)}>
        <DialogContent size="sm" onClose={() => !revokeBusy && setRevokeTarget(null)}>
          <DialogHeader>
            <DialogTitle>{revokeTarget?.canSelfRevoke && !revokeTarget?.canRevoke ? '确认退出协作' : '确认撤销协作者'}</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3 p-5">
            {revokeError ? <Alert tone="danger">{revokeError}</Alert> : null}
            <p className="text-sm text-fg-muted">
              {revokeTarget?.revokeConfirmText ?? `确认撤销「${revokeTarget?.name ?? ''}」的协作权限？历史首次完成署名仍会保留。`}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" disabled={revokeBusy} onClick={() => setRevokeTarget(null)}>
              取消
            </Button>
            <Button type="button" variant="danger" disabled={revokeBusy} onClick={() => void handleConfirmRevoke()}>
              {revokeBusy ? '处理中…' : '确认'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}

/* ────────────────────────────────────────────────────────────────── */
/*  Per-problem unified collaboration panel                           */
/* ────────────────────────────────────────────────────────────────── */

const PROBLEM_CAPABILITY_META: readonly CollabCapabilityOption<ProblemCapability>[] = [
  { value: 'view_statement', label: '查看题面', description: '可通过直链或收件箱查看隐藏题面', locked: true },
  { value: 'view_data', label: '只读测试数据', description: '只读查看/下载测试数据、评测配置并运行标程自检，不可修改' },
  { value: 'submit_verify', label: '提交验题', description: '无全局提交权限时亦可提交代码验题' },
  { value: 'edit_statement', label: '编辑题面', description: '编辑题面正文、结构化题面/选项/样例、附加文件与防 AI 标记' },
  { value: 'edit_data', label: '编辑测试数据', description: '修改测试数据、评测配置与结构化代码题测试点映射' },
  { value: 'edit_reference', label: '编辑标程', description: '保存与清空标程（从测试数据加载另需只读数据权限）' },
  { value: 'edit_metadata_tags', label: '编辑标签与元数据', description: '编辑知识标签、难度与草稿标题（不可改已审核正式标题）' },
  { value: 'manage_collaborators', label: '管理协作者', description: '授予/撤销协作者及分配/重开待办任务' },
];

const PROBLEM_CAPABILITY_LABEL_MAP: Record<ProblemCapability, string> = {
  view_statement: '查看题面',
  view_data: '只读数据',
  submit_verify: '提交验题',
  edit_statement: '编辑题面',
  edit_data: '编辑数据',
  edit_reference: '编辑标程',
  edit_metadata_tags: '编辑标签/元数据',
  manage_collaborators: '管理协作者',
};

const PROBLEM_PRESET_LABELS: Record<ProblemCollabPreset, string> = {
  viewer: '仅查看题面',
  verifier: '只读验题人',
  statement_editor: '题面编辑',
  data_contributor: '数据与标程协作',
  tag_contributor: '标签与元数据协作',
  author: '主创出题人',
  maintainer: '维护者',
  custom: '自定义权限',
};

interface ProblemContributionSummary {
  _id: string;
  scope: 'data' | 'tag';
  active: boolean;
  status: 'pending' | 'completed';
  note: string;
  assignedBy: number;
  assignedAt: string;
  firstCompletedAt?: string;
}

interface ProblemCollaboratorRecord {
  uid: number;
  permitId: string | null;
  role: 'verifier' | 'author' | 'maintainer' | null;
  preset: ProblemCollabPreset;
  capabilities: ProblemCapability[];
  viaContest: string | null;
  note: string;
  grantedBy: number;
  grantedAt: string;
  canRevoke: boolean;
  canSelfRevoke: boolean;
  contributions: ProblemContributionSummary[];
}

interface ProblemCollaboratorsResponse {
  collaborators: ProblemCollaboratorRecord[];
  udict: Record<string, { _id: number; uname: string }>;
  grantablePresets: ProblemCollabPreset[];
  grantableCapabilities?: ProblemCapability[];
  canManageCollaborators: boolean;
  canManageContributions: boolean;
  canManageMaintainers: boolean;
  managed: boolean;
  hasActiveAuthor: boolean;
}

function parseProblemCollaboratorsResponse(raw: unknown): ProblemCollaboratorsResponse {
  if (!isRecord(raw) || !Array.isArray(raw.collaborators)) {
    throw new Error('协作权限列表响应格式错误');
  }
  const collaborators: ProblemCollaboratorRecord[] = [];
  for (const item of raw.collaborators) {
    if (!isRecord(item) || typeof item.uid !== 'number') continue;
    const rawCaps = Array.isArray(item.capabilities) ? item.capabilities.filter(isProblemCapability) : [];
    const caps = rawCaps.length ? normalizeProblemCapabilities(rawCaps) : (['view_statement'] as ProblemCapability[]);
    const role = item.role === 'verifier' || item.role === 'author' || item.role === 'maintainer' ? item.role : null;
    const preset: ProblemCollabPreset = isProblemCollabPreset(item.preset) ? item.preset : inferProblemCollabPreset(caps, role ?? undefined);
    const contributions: ProblemContributionSummary[] = [];
    if (Array.isArray(item.contributions)) {
      for (const c of item.contributions) {
        if (!isRecord(c) || (c.scope !== 'data' && c.scope !== 'tag')) continue;
        contributions.push({
          _id: String(c._id ?? `${item.uid}:${c.scope}`),
          scope: c.scope,
          active: c.active === true,
          status: c.status === 'completed' ? 'completed' : 'pending',
          note: typeof c.note === 'string' ? c.note : '',
          assignedBy: typeof c.assignedBy === 'number' ? c.assignedBy : 0,
          assignedAt: typeof c.assignedAt === 'string' ? c.assignedAt : '',
          ...(typeof c.firstCompletedAt === 'string' ? { firstCompletedAt: c.firstCompletedAt } : {}),
        });
      }
    }
    collaborators.push({
      uid: item.uid,
      permitId: typeof item.permitId === 'string' ? item.permitId : null,
      role,
      preset,
      capabilities: caps,
      viaContest: typeof item.viaContest === 'string' ? item.viaContest : null,
      note: typeof item.note === 'string' ? item.note : '',
      grantedBy: typeof item.grantedBy === 'number' ? item.grantedBy : 0,
      grantedAt: typeof item.grantedAt === 'string' ? item.grantedAt : '',
      canRevoke: item.canRevoke === true,
      canSelfRevoke: item.canSelfRevoke === true,
      contributions,
    });
  }
  const udict: Record<string, { _id: number; uname: string }> = {};
  if (isRecord(raw.udict)) {
    for (const [key, value] of Object.entries(raw.udict)) {
      if (isRecord(value) && typeof value.uname === 'string') {
        udict[key] = { _id: typeof value._id === 'number' ? value._id : Number(key) || 0, uname: value.uname };
      }
    }
  }
  const grantablePresets = Array.isArray(raw.grantablePresets) ? raw.grantablePresets.filter(isProblemCollabPreset) : [];
  const grantableCapabilities = Array.isArray(raw.grantableCapabilities)
    ? normalizeProblemCapabilities(raw.grantableCapabilities.filter(isProblemCapability))
    : undefined;
  return {
    collaborators,
    udict,
    grantablePresets,
    ...(grantableCapabilities ? { grantableCapabilities } : {}),
    canManageCollaborators: raw.canManageCollaborators === true,
    canManageContributions: raw.canManageContributions === true,
    canManageMaintainers: raw.canManageMaintainers === true,
    managed: raw.managed === true,
    hasActiveAuthor: raw.hasActiveAuthor === true,
  };
}

export function ProblemUnifiedCollabPanel({
  pid,
  pdocId,
  structureRevision,
  canManageCollaborators: initialCanManageCollaborators = false,
  canManageContributions: initialCanManageContributions = false,
}: {
  pid: string;
  pdocId?: number;
  structureRevision?: number;
  canManageCollaborators?: boolean;
  canManageContributions?: boolean;
}) {
  const bs = useBootstrap();
  const apiPid = String(pdocId || pid);
  const contributions = useContributionBatch();
  const [payload, setPayload] = useState<ProblemCollaboratorsResponse | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [taskBusyKey, setTaskBusyKey] = useState('');
  const [taskDataScope, setTaskDataScope] = useState(false);
  const [taskTagScope, setTaskTagScope] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [assignUser, setAssignUser] = useState<DomainUserOption[]>([]);
  const [assignDataScope, setAssignDataScope] = useState(true);
  const [assignTagScope, setAssignTagScope] = useState(false);
  const [assignBusy, setAssignBusy] = useState(false);
  const [assignError, setAssignError] = useState('');

  const refresh = useCallback(async () => {
    setLoadError('');
    setLoaded(false);
    try {
      const response = await fetchHydroResponse(domainPath(`/p/${apiPid}/collaborators`), {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(await readHydroResponseError(response, '协作者列表加载失败'));
      const json: unknown = await response.json();
      setPayload(parseProblemCollaboratorsResponse(json));
    } catch (cause) {
      console.error('Failed to load problem collaborators', cause);
      setLoadError(cause instanceof Error ? cause.message : '协作者列表加载失败');
    } finally {
      setLoaded(true);
    }
  }, [apiPid]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const searchUsers = useCallback(
    async (query: string): Promise<DomainUserOption[]> => loadDomainUsers(bs.domain?.id || 'system', query),
    [bs.domain?.id],
  );

  const managed = payload?.managed === true;
  const hasActiveAuthor = payload?.hasActiveAuthor === true;
  const canManageCollaborators = payload ? payload.canManageCollaborators : initialCanManageCollaborators;
  const canManageContributions = payload ? payload.canManageContributions : initialCanManageContributions;
  const canManageMaintainers = payload?.canManageMaintainers === true;

  const presetOptions = useMemo<CollabPresetOption<ProblemCapability, ProblemCollabPreset>[]>(() => {
    const grantable = new Set<ProblemCollabPreset>(payload?.grantablePresets ?? []);
    const basePresets: CollabPresetOption<ProblemCapability, ProblemCollabPreset>[] = [
      {
        value: 'verifier',
        label: '只读验题人',
        description: '查看题面、只读查看/下载测试数据与评测配置、提交验题并运行自检',
        capabilities: PROBLEM_COLLAB_PRESET_CAPABILITIES.verifier,
      },
      {
        value: 'viewer',
        label: '仅查看题面',
        description: '只能查看隐藏题面，不可查看测试数据或编辑',
        capabilities: PROBLEM_COLLAB_PRESET_CAPABILITIES.viewer,
      },
      {
        value: 'statement_editor',
        label: '题面编辑',
        description: '修改题面、结构化选项/样例与附加文件，不可改测试数据或标签',
        capabilities: PROBLEM_COLLAB_PRESET_CAPABILITIES.statement_editor,
      },
      {
        value: 'data_contributor',
        label: '数据与标程协作',
        description: '编辑测试数据、评测配置与标程，并支持提交验题',
        capabilities: PROBLEM_COLLAB_PRESET_CAPABILITIES.data_contributor,
      },
      {
        value: 'tag_contributor',
        label: '标签与元数据协作',
        description: '维护知识标签、难度与草稿工作标题',
        capabilities: PROBLEM_COLLAB_PRESET_CAPABILITIES.tag_contributor,
      },
    ];
    const options: CollabPresetOption<ProblemCapability, ProblemCollabPreset>[] = basePresets.map((option) => ({
      ...option,
      ...(payload && !grantable.has(option.value)
        ? { disabled: true, disabledReason: '包含您未持有的能力' }
        : {}),
    }));
    if (managed && (grantable.has('author') || hasActiveAuthor)) {
      options.push({
        value: 'author',
        label: '主创出题人',
        description: '托管题唯一主创，拥有全套创作能力',
        capabilities: PROBLEM_COLLAB_PRESET_CAPABILITIES.author,
        disabled: hasActiveAuthor || !grantable.has('author'),
        disabledReason: hasActiveAuthor ? '该托管题已有主创出题人，请改用细粒度编辑权限' : '当前角色无权指定主创出题人',
      });
    }
    if (canManageMaintainers && grantable.has('maintainer')) {
      options.push({
        value: 'maintainer',
        label: '维护者',
        description: '完整维护与协作管理能力',
        capabilities: [...PROBLEM_CAPABILITIES],
      });
    }
    if (payload && !options.some((option) => !option.disabled) && grantable.has('custom')) {
      options.push({
        value: 'custom',
        label: '自定义权限',
        description: '仅可授予您当前持有的能力子集',
        capabilities: payload.grantableCapabilities ?? [],
      });
    }
    return options;
  }, [canManageMaintainers, hasActiveAuthor, managed, payload]);

  const capabilityOptions = useMemo<readonly CollabCapabilityOption<ProblemCapability>[]>(() => {
    const rawCaps = payload?.grantableCapabilities;
    if (!rawCaps) return PROBLEM_CAPABILITY_META;
    const grantableSet = new Set<ProblemCapability>(rawCaps);
    return PROBLEM_CAPABILITY_META.map((cap) => ({
      ...cap,
      locked: cap.locked || !grantableSet.has(cap.value),
    }));
  }, [payload?.grantableCapabilities]);

  const mutateContribution = useCallback(
    async (uid: number, scope: 'data' | 'tag', operation: 'reopen' | 'revoke') => {
      const key = `${uid}:${scope}:${operation}`;
      setTaskBusyKey(key);
      setLoadError('');
      try {
        const form = new FormData();
        form.set('uid', String(uid));
        form.set('scope', scope);
        form.set('requestId', createRequestId());
        if (operation === 'reopen') form.set('status', 'pending');
        const endpoint = operation === 'reopen' ? `/p/${apiPid}/contributions/status` : `/p/${apiPid}/contributions/revoke`;
        const response = await fetchHydroResponse(domainPath(endpoint), {
          method: 'POST',
          body: form,
          credentials: 'include',
          headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
          throw new Error(await readHydroResponseError(response, operation === 'reopen' ? '重开任务失败' : '撤销贡献范围失败'));
        }
        await refresh();
      } catch (cause) {
        setLoadError(cause instanceof Error ? cause.message : operation === 'reopen' ? '重开任务失败' : '撤销贡献范围失败');
      } finally {
        setTaskBusyKey('');
      }
    },
    [apiPid, refresh],
  );

  const memberRows = useMemo<CollabMemberRow[]>(() => {
    if (!payload) return [];
    return payload.collaborators.map((collab) => {
      const name = payload.udict[String(collab.uid)]?.uname || `uid:${collab.uid}`;
      const granterName = collab.grantedBy ? payload.udict[String(collab.grantedBy)]?.uname || `uid:${collab.grantedBy}` : '';
      const badges: CollabMemberBadge[] = [];
      if (collab.viaContest) badges.push({ label: '来自比赛', variant: 'outline' });
      for (const item of collab.contributions) {
        const scopeLabel = item.scope === 'data' ? '数据待办' : '标签待办';
        const statusLabel = !item.active ? '已撤销' : item.status === 'completed' ? '已完成' : '待完成';
        badges.push({
          label: `${scopeLabel} · ${statusLabel}`,
          variant: item.active && item.status === 'pending' ? 'outline' : 'secondary',
          tone: item.active && item.status === 'completed' ? 'success' : 'neutral',
        });
      }
      const extraLines: string[] = [];
      for (const item of collab.contributions) {
        if (item.firstCompletedAt) {
          const scopeLabel = item.scope === 'data' ? '数据贡献' : '标签贡献';
          extraLines.push(`${scopeLabel}署名：首次完成于 ${new Date(item.firstCompletedAt).toLocaleString('zh-CN')}`);
        }
      }
      const reopenButtons = canManageContributions
        ? collab.contributions
            .filter((item) => item.active && item.status === 'completed')
            .map((item) => {
              const busy = taskBusyKey === `${collab.uid}:${item.scope}:reopen`;
              return (
                <Button
                  key={`${collab.uid}-${item.scope}-reopen`}
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={Boolean(taskBusyKey)}
                  onClick={() => void mutateContribution(collab.uid, item.scope, 'reopen')}
                >
                  {busy ? '处理中…' : `重开${item.scope === 'data' ? '数据' : '标签'}待办`}
                </Button>
              );
            })
        : [];
      return {
        key: `${collab.uid}:${collab.permitId ?? 'contrib'}`,
        uid: collab.uid,
        name,
        presetLabel: PROBLEM_PRESET_LABELS[collab.preset] ?? collab.preset,
        capabilityLabels: collab.capabilities.map((cap) => PROBLEM_CAPABILITY_LABEL_MAP[cap]),
        badges,
        metaText:
          granterName && collab.grantedAt
            ? `由 ${granterName} 授予于 ${new Date(collab.grantedAt).toLocaleString('zh-CN')}`
            : undefined,
        note: collab.note || undefined,
        extraLines,
        canRevoke: collab.canRevoke,
        canSelfRevoke: collab.canSelfRevoke,
        extraActions: reopenButtons.length ? <>{reopenButtons}</> : undefined,
      };
    });
  }, [canManageContributions, mutateContribution, payload, taskBusyKey]);

  const handleGrant = useCallback(
    async (grant: UnifiedCollabGrantPayload<ProblemCapability, ProblemCollabPreset>) => {
      const form = new FormData();
      if (grant.users.length === 1) form.set('uid', String(grant.users[0]._id));
      else form.set('uids', grant.users.map((u) => String(u._id)).join(','));
      form.set('preset', grant.preset);
      form.set('capabilities', JSON.stringify(grant.capabilities));
      const scopes: Array<'data' | 'tag'> = [];
      if (canManageContributions && taskDataScope) scopes.push('data');
      if (canManageContributions && taskTagScope) scopes.push('tag');
      if (scopes.length) form.set('contributionScopes', scopes.join(','));
      if (grant.note) form.set('note', grant.note);
      form.set('requestId', createRequestId());
      const response = await fetchHydroResponse(domainPath(`/p/${apiPid}/collaborators`), {
        method: 'POST',
        body: form,
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(await readHydroResponseError(response, '保存协作者失败'));
      }
      setTaskDataScope(false);
      setTaskTagScope(false);
      await refresh();
    },
    [apiPid, canManageContributions, refresh, taskDataScope, taskTagScope],
  );

  const handleRevoke = useCallback(
    async (member: CollabMemberRow) => {
      const target = payload?.collaborators.find((item) => item.uid === member.uid);
      const form = new FormData();
      form.set('uid', String(member.uid));
      if (target?.permitId) form.set('permitId', target.permitId);
      form.set('revokeContributions', 'true');
      form.set('requestId', createRequestId());
      const response = await fetchHydroResponse(domainPath(`/p/${apiPid}/collaborators/revoke`), {
        method: 'POST',
        body: form,
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new Error(await readHydroResponseError(response, '撤销协作者失败'));
      }
      await refresh();
    },
    [apiPid, payload?.collaborators, refresh],
  );

  const closeAssignment = useCallback(() => {
    if (assignBusy) return;
    setAssignOpen(false);
    setAssignError('');
    if (contributions.retry) {
      contributions.clear();
      setAssignUser([]);
      setAssignDataScope(true);
      setAssignTagScope(false);
      void refresh();
    }
  }, [assignBusy, contributions, refresh]);

  const handleAssignContribution = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (assignBusy) return;
      const targetUser = assignUser[0];
      if (typeof pdocId !== 'number' || !targetUser || (!assignDataScope && !assignTagScope)) {
        setAssignError('请选择一个用户和至少一项贡献范围');
        return;
      }
      setAssignBusy(true);
      setAssignError('');
      try {
        const partial = await contributions.assign({
          problems: [{ docId: pdocId, structureRevision }],
          uid: targetUser._id,
          data: assignDataScope,
          tag: assignTagScope,
          note: String(new FormData(event.currentTarget).get('note') || ''),
        });
        if (partial) {
          setAssignDataScope(partial.items[0].scopes.includes('data'));
          setAssignTagScope(partial.items[0].scopes.includes('tag'));
          setAssignError(partial.message);
          return;
        }
        setAssignUser([]);
        setAssignDataScope(true);
        setAssignTagScope(false);
        setAssignOpen(false);
        await refresh();
      } catch (cause) {
        setAssignError(cause instanceof Error ? cause.message : '分配贡献任务失败');
      } finally {
        setAssignBusy(false);
      }
    },
    [assignBusy, assignDataScope, assignTagScope, assignUser, contributions, pdocId, refresh, structureRevision],
  );

  return (
    <>
      <UnifiedCollabPanel<ProblemCapability, ProblemCollabPreset>
        title="题目协作"
        description="统一管理协作者角色、8 项原子能力与数据/标签待办署名；所有变更由服务端能力校验。"
        headingId="problem-collaboration-heading"
        headerActions={(
          <>
            <Button asChild type="button" size="sm" variant="ghost">
              <a href={domainPath('/permits/inbox')}>我的协作</a>
            </Button>
            {canManageContributions && typeof pdocId === 'number' ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!loaded}
                onClick={() => {
                  setAssignError('');
                  setAssignOpen(true);
                }}
              >
                分配贡献任务
              </Button>
            ) : null}
          </>
        )}
        presets={presetOptions}
        capabilities={capabilityOptions}
        defaultPreset="verifier"
        customPresetValue="custom"
        resolvePresetFromCapabilities={(caps, selectedPreset) =>
          inferProblemCollabPreset(
            caps,
            selectedPreset === 'author' ? 'author' : selectedPreset === 'maintainer' ? 'maintainer' : undefined,
          )
        }
        members={memberRows}
        loaded={loaded}
        loadError={loadError}
        emptyText="还没有协作者；可添加验题人、题面/数据/标签协作者。"
        canGrant={canManageCollaborators || canManageContributions}
        grantButtonLabel="添加协作者"
        dialogTitle="添加 / 更新题目协作者"
        singleUserOnly={managed}
        searchUsers={searchUsers}
        onGrant={handleGrant}
        onRevoke={handleRevoke}
        onDialogOpenChange={(open) => {
          if (!open) {
            setTaskDataScope(false);
            setTaskTagScope(false);
          }
        }}
        renderExtraFormFields={
          canManageContributions
            ? ({ busy }) => (
                <fieldset className="space-y-2 rounded-md border border-line-subtle bg-surface-sunken/50 p-3" disabled={busy}>
                  <legend className="text-xs font-medium text-fg-subtle">同时分配为贡献待办并计入署名（可选）</legend>
                  <div className="flex flex-wrap gap-4 text-xs">
                    <label className="flex cursor-pointer items-center gap-2">
                      <Checkbox checked={taskDataScope} onChange={(event) => setTaskDataScope(event.target.checked)} />
                      <span>数据贡献待办（首次完成后保留署名）</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2">
                      <Checkbox checked={taskTagScope} onChange={(event) => setTaskTagScope(event.target.checked)} />
                      <span>标签贡献待办（首次完成后保留署名）</span>
                    </label>
                  </div>
                </fieldset>
              )
            : undefined
        }
      />

      <Dialog open={assignOpen} onOpenChange={(open) => !open && closeAssignment()}>
        <DialogContent size="md" onClose={closeAssignment}>
          <DialogHeader>
            <DialogTitle>分配贡献任务</DialogTitle>
          </DialogHeader>
          <form onSubmit={(event) => { void handleAssignContribution(event); }}>
            <DialogBody className="space-y-4 p-5">
              {assignError ? <Alert tone="danger">{assignError}</Alert> : null}
              <div className="space-y-1.5">
                <label className="text-xs text-fg-subtle">目标用户</label>
                <MultiSelect<DomainUserOption>
                  value={assignUser}
                  disabled={assignBusy || !!contributions.retry}
                  onChange={(users) => setAssignUser(users.slice(-1))}
                  loadOptions={searchUsers}
                  getKey={(user) => String(user._id)}
                  getLabel={domainUserSearchLabel}
                  renderOption={(user) => <DomainUserSearchOption user={user} />}
                  placeholder="输入 UID / 用户名 / 邮箱搜索"
                  emptyText="没有找到用户"
                />
              </div>
              <fieldset className="space-y-2" disabled={assignBusy || !!contributions.retry}>
                <legend className="text-xs text-fg-subtle">贡献范围</legend>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={assignDataScope} onCheckedChange={setAssignDataScope} />
                  数据贡献者
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={assignTagScope} onCheckedChange={setAssignTagScope} />
                  标签贡献者
                </label>
              </fieldset>
              <div className="space-y-1.5">
                <label htmlFor="contribution-note" className="text-xs text-fg-subtle">
                  备注（可选，会进入任务箱和站内信）
                </label>
                <Input
                  id="contribution-note"
                  name="note"
                  readOnly={assignBusy || !!contributions.retry}
                  placeholder="例：补齐边界数据并跑一遍验证程序"
                />
              </div>
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={assignBusy} onClick={closeAssignment}>
                取消
              </Button>
              <Button
                variant="primary"
                type="submit"
                disabled={assignBusy || !assignUser[0] || (!assignDataScope && !assignTagScope)}
              >
                {assignBusy ? <Loader2 className="mr-1 size-4 animate-spin motion-reduce:animate-none" /> : null}
                {contributions.retry ? '重试失败项' : '确认分配'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
