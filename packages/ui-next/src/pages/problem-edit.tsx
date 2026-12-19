/**
 * Problem edit page — form for editing problem title, content, tags,
 * difficulty, visibility, PID, with sidebar navigation and delete.
 */

import { AlertCircle, Archive, ArrowRight, CheckCircle2, Download, Eye, EyeOff, Loader2, Lock, Save, Tag, Trash2 } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { type ContentValue, MarkdownEditor, type MarkdownEditorProps, MarkdownView } from '@/components/markdown-renderer';
import { DomainUserSearchOption, type DomainUserOption, domainUserSearchLabel, loadDomainUsers } from '@/components/domain-user-search';
import { ManagedProgrammingAuthorControl, ManagedProgrammingTrainingControl, ManagedReviewPanel } from '@/components/managed-programming-authority';
import type { ManagedReviewPreview } from '@/components/managed-programming-authority';
import {
  ManagedProblemTrainingStatus,
  type ManagedTrainingOptionView,
  type ManagedTrainingPlacementView,
} from '@/components/problem-authoring-state';
import { ProblemEditorWorkspace } from '@/components/problem-editor-workspace';
import { emptyProgrammingStatement, ProgrammingStatementEditor, type ProgrammingStatementCanonical } from '@/components/programming-statement';
import {
  prepareProblemDataWrite,
  type ProblemDataWriteGuardState,
  type ProblemDataWriteOperation,
  problemSaveError,
  useProblemDataWriteGuard,
  useProblemStatementGuard,
} from '@/components/problem-data-write-guard';
import { useFormDirtyState, useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel } from '@/components/ui/panel';
import { Badge } from '@/components/ui/badge';
import { Page, PageHeader } from '@/components/ui/page';
import { DIFFICULTY_LEVELS } from '@/components/ui/verdict';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { confirmDialog, confirmFormSubmit, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { MultiSelect } from '@/components/ui/multi-select';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useContributionBatch } from '@/hooks/use-contribution-batch';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { readAntiAiMarkerDrafts, serializeAntiAiMarkerInput, type AntiAiMarkerDraft } from '@/lib/anti-ai-marker';
import { replaceRouteTokens } from '@/lib/format';
import { downloadProblemPackage } from '@/lib/problem-package';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { managedSourceFieldViews, managedSourceTagPreview } from '@/lib/managed-problem-source';
import type { ManagedSourceMetaView, ManagedSourceTemplateOption, ManagedSourceTemplateConfig } from '@/lib/managed-problem-source';
import { ProblemEditConflict, problemUploadRevision, readStatementImageUpload, saveProblemForm } from '@/lib/problem-save-response';
import { parseSelfCheckSummary } from '@/lib/problem-self-check';
import { requiresLegacyProgrammingTagNormalization, type ProgrammingTagState } from '@/lib/programming-tag-state';
import { createRequestId } from '@/lib/request-id';

interface ManagedMindmapOption {
  id: string;
  mapId: string;
  mapTitle: string;
  label: string;
  tags: string[];
}

interface KnowledgeMapOption {
  id: string;
  title: string;
  visibility: 'hidden' | 'public';
}

interface ProblemEditFile {
  name?: string;
}

interface ProblemEditDocument {
  antiAiMarkers?: unknown;
  archivedAt?: unknown;
  authoringMode?: string;
  content?: ContentValue;
  data?: ProblemEditFile[];
  difficulty?: string | number;
  docId?: number;
  hidden?: boolean;
  knowledgeMapId?: string | number;
  lockHidden?: boolean;
  managedAuthoring?: {
    metadataStatus?: string;
    pendingTrainingPlacement?: {
      trainingId?: string | number;
      chapterId?: string | number;
    };
    selectedMindmapNodeIds?: Array<string | number>;
    workingTitle?: string;
  };
  pid?: string | number;
  pidNamespaceId?: string;
  pidNamespaceReview?: { note?: string };
  problemKind?: unknown;
  programmingStatement?: ProgrammingStatementCanonical;
  sourceMeta?: ManagedSourceMetaView;
  statementFormat?: string;
  structureRevision?: number;
  tag?: string[];
  title?: string;
}

interface ProblemAuthoringCapabilities {
  canArchive?: boolean;
  canDelete?: boolean;
  canEditContent?: boolean;
  canEditData?: boolean;
  canEditDraftMetadata?: boolean;
  canEditFormalTitle?: boolean;
  canEditTags?: boolean;
  canSubmitProblem?: boolean;
  canManageCollaborators?: boolean;
  canManageContributions?: boolean;
  canPublish?: boolean;
  canViewSelfCheck?: boolean;
  canEditReferenceSolution?: boolean;
  canRunSelfCheck?: boolean;
  managed?: boolean;
}

interface LegacyStatementPreview {
  fingerprint?: string;
  statement?: ProgrammingStatementCanonical;
  unclassified?: string;
}

interface PidNamespaceOption {
  namespaceId: string;
  name: string;
  kind: 'builtin' | 'custom';
  pidPattern: string;
  sourceTemplates: string[];
}

interface ManagedContributionSummary {
  uid: number;
  scope: 'data' | 'tag';
}

interface ProblemEditPageData {
  pdoc?: ProblemEditDocument;
  problemAuthoringCapabilities?: ProblemAuthoringCapabilities;
  canAssignManagedAuthor?: boolean;
  canAssignManagedTraining?: boolean;
  canCorrectManagedPidNamespace?: boolean;
  programmingTagState?: ProgrammingTagState;
  additional_file?: ProblemEditFile[];
  testdata?: ProblemEditFile[];
  programmingStatementLimits?: {
    complete?: boolean;
    time?: unknown;
    memory?: unknown;
  };
  legacyStatementPreview?: LegacyStatementPreview | null;
  legacyStatementConversionRequired?: boolean;
  statementWriteGuard?: ProblemDataWriteGuardState;
  managedSourceTemplates?: ManagedSourceTemplateConfig[];
  sourceTemplateUrl?: string;
  pidNamespaces?: PidNamespaceOption[];
  knowledgeMaps?: KnowledgeMapOption[];
  programmingMindmapOptions?: ManagedMindmapOption[];
  managedMindmapOptions?: ManagedMindmapOption[];
  managedTrainingOptions?: ManagedTrainingOptionView[];
  managedTrainingPlacements?: ManagedTrainingPlacementView[];
  defaultPidNamespaceId?: string | number;
  managedReviewPreview?: ManagedReviewPreview;
  managedPendingContributions?: ManagedContributionSummary[];
  managedPendingContributionFingerprint?: string;
  managedContributionUdict?: Record<string, { _id: number; uname: string }>;
  selfCheckEnabled?: boolean;
  selfCheckSummary?: unknown;
}

interface ProgrammingTagPreview {
  knowledgeMapId: string;
  knowledgeMapTitle: string;
  sourceTags: string[];
  selectedNodeIds: string[];
  nextTags: string[];
  retainedTags: string[];
  addedTags: string[];
  removedTags: string[];
  fingerprint: string;
}

const difficultyOptions = DIFFICULTY_LEVELS.map((level) => ({ value: level.value === 0 ? '' : level.value, label: level.label }));

const EMPTY_FILES: ProblemEditFile[] = [];
const EMPTY_TAGS: string[] = [];
const EMPTY_SOURCE_TEMPLATES: ManagedSourceTemplateConfig[] = [];
const EMPTY_PID_NAMESPACES: PidNamespaceOption[] = [];
const EMPTY_KNOWLEDGE_MAPS: KnowledgeMapOption[] = [];
const EMPTY_MINDMAP_OPTIONS: ManagedMindmapOption[] = [];
const EMPTY_TRAINING_OPTIONS: ManagedTrainingOptionView[] = [];
const EMPTY_TRAINING_PLACEMENTS: ManagedTrainingPlacementView[] = [];

const mindmapNodeKey = (node: ManagedMindmapOption) => node.id;
const mindmapNodeLabel = (node: ManagedMindmapOption) => node.label;
const mindmapNodeDescription = (node: ManagedMindmapOption) => node.tags.join(' / ');
const domainUserKey = (user: DomainUserOption) => String(user._id);
const renderDomainUserChip = (user: DomainUserOption) => (
  <span className="inline-flex items-center gap-1">
    <span className="font-medium">{user.uname || `uid:${user._id}`}</span>
    <span className="font-mono text-2xs text-fg-subtle">#{user._id}</span>
  </span>
);
const renderDomainUserOption = (user: DomainUserOption) => <DomainUserSearchOption user={user} />;

interface ControlledEditorSnapshot {
  draftContent: ContentValue;
  programmingStatement: ProgrammingStatementCanonical;
  antiAiMarkers: AntiAiMarkerDraft[];
  convertingLegacy: boolean;
  conversionUnclassified: string;
  hiddenValue: boolean;
  lockHiddenValue: boolean;
  selectedPidNamespaceId: string;
  sourceTemplate: string;
  sourceYear: string;
  sourceSeason: string;
  sourceLevel: string;
  sourceRound: string;
  managedAuthorIds: number[];
  knowledgeMapId: string | undefined;
  mindmapNodeIds: string[] | undefined;
  selectedTrainingId: string;
  selectedChapterId: string;
}

function sameContentValue(left: ContentValue, right: ContentValue): boolean {
  if (left === right) return true;
  if (typeof left === 'string' && typeof right === 'string') return left === right;
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    const rightKeySet = new Set(rightKeys);
    return leftKeys.every((key) => rightKeySet.has(key) && left[key] === right[key]);
  }
  return false;
}

function sameProgrammingStatement(left: ProgrammingStatementCanonical, right: ProgrammingStatementCanonical): boolean {
  if (left === right) return true;
  if (
    left.schemaVersion !== right.schemaVersion ||
    left.locale !== right.locale ||
    left.background.state !== right.background.state ||
    left.background.content !== right.background.content ||
    left.description.state !== right.description.state ||
    left.description.content !== right.description.content ||
    left.input.state !== right.input.state ||
    left.input.content !== right.input.content ||
    left.output.state !== right.output.state ||
    left.output.content !== right.output.content ||
    left.hints.state !== right.hints.state ||
    left.hints.content !== right.hints.content ||
    left.examples.state !== right.examples.state ||
    left.examples.items.length !== right.examples.items.length
  ) {
    return false;
  }
  for (let i = 0; i < left.examples.items.length; i += 1) {
    const a = left.examples.items[i];
    const b = right.examples.items[i];
    if (
      a.input !== b.input ||
      a.inputEmpty !== b.inputEmpty ||
      a.output !== b.output ||
      a.outputEmpty !== b.outputEmpty ||
      a.note !== b.note
    ) {
      return false;
    }
  }
  return true;
}

function sameAntiAiMarkers(left: readonly AntiAiMarkerDraft[], right: readonly AntiAiMarkerDraft[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      a.id !== b.id ||
      a.injectionText !== b.injectionText ||
      a.revision !== b.revision ||
      a.conflict !== b.conflict ||
      a.anchor.path !== b.anchor.path ||
      a.anchor.offset !== b.anchor.offset ||
      a.anchor.affinity !== b.anchor.affinity
    ) {
      return false;
    }
  }
  return true;
}

function sameArray<T>(left: readonly T[] | undefined, right: readonly T[] | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameControlledSnapshot(left: ControlledEditorSnapshot, right: ControlledEditorSnapshot): boolean {
  if (left === right) return true;
  return (
    left.convertingLegacy === right.convertingLegacy &&
    left.conversionUnclassified === right.conversionUnclassified &&
    left.hiddenValue === right.hiddenValue &&
    left.lockHiddenValue === right.lockHiddenValue &&
    left.selectedPidNamespaceId === right.selectedPidNamespaceId &&
    left.sourceTemplate === right.sourceTemplate &&
    left.sourceYear === right.sourceYear &&
    left.sourceSeason === right.sourceSeason &&
    left.sourceLevel === right.sourceLevel &&
    left.sourceRound === right.sourceRound &&
    left.knowledgeMapId === right.knowledgeMapId &&
    left.selectedTrainingId === right.selectedTrainingId &&
    left.selectedChapterId === right.selectedChapterId &&
    sameArray(left.managedAuthorIds, right.managedAuthorIds) &&
    sameArray(left.mindmapNodeIds, right.mindmapNodeIds) &&
    sameContentValue(left.draftContent, right.draftContent) &&
    sameProgrammingStatement(left.programmingStatement, right.programmingStatement) &&
    sameAntiAiMarkers(left.antiAiMarkers, right.antiAiMarkers)
  );
}

/* ---------- Permits panel ---------- */

interface PermitRow {
  _id: string;
  pid: number;
  uid: number;
  role: 'verifier' | 'author' | 'maintainer';
  grantedBy: number;
  grantedAt: string;
  viaContest: string | null;
  note: string;
}

interface ContributionRow {
  _id: string;
  pid: number;
  uid: number;
  scope: 'data' | 'tag';
  active: boolean;
  status: 'pending' | 'completed';
  note?: string;
  assignedBy: number;
  assignedAt: string;
  updatedBy: number;
  updatedAt: string;
  firstCompletedAt?: string;
}

type PermitRole = PermitRow['role'];

const PERMIT_ROLE_LABELS: Record<PermitRole, string> = {
  verifier: '验题人',
  author: '出题人',
  maintainer: '维护者',
};

function PermitsPanel({ pid, pdocId }: { pid: string; pdocId?: number }) {
  const bs = useBootstrap();
  const [permits, setPermits] = useState<PermitRow[]>([]);
  const [udict, setUdict] = useState<Record<string, { _id: number; uname: string }>>({});
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<PermitRow | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [selectedUsers, setSelectedUsers] = useState<DomainUserOption[]>([]);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [grantableRoles, setGrantableRoles] = useState<PermitRole[]>([]);
  const [canManageMaintainers, setCanManageMaintainers] = useState(false);
  const [selectedRole, setSelectedRole] = useState<PermitRole>('verifier');
  const apiPid = String(pdocId || pid);

  const refresh = useCallback(async () => {
    setLoadError('');
    setLoaded(false);
    try {
      const r = await fetchHydroResponse(domainPath(`/p/${apiPid}/permits`), { credentials: 'include', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error(await readHydroResponseError(r, '权限列表加载失败'));
      const j = await r.json();
      if (!Array.isArray(j?.permits)) throw new Error('权限列表响应格式错误');
      setPermits(j.permits || []);
      setUdict(j.udict || {});
      const roles: PermitRole[] = Array.isArray(j.grantableRoles)
        ? j.grantableRoles.filter((role: unknown): role is PermitRole => typeof role === 'string' && role in PERMIT_ROLE_LABELS)
        : [];
      setGrantableRoles(roles);
      setCanManageMaintainers(j.canManageMaintainers === true);
      setSelectedRole((current) => (roles.includes(current) ? current : roles[0] || 'verifier'));
      setLoaded(true);
    } catch (error) {
      console.error('Failed to load problem permits', error);
      setLoadError(error instanceof Error ? error.message : '权限列表加载失败');
      setLoaded(true);
    }
  }, [apiPid]);
  useEffect(() => {
    refresh();
  }, [refresh]);

  const searchUsers = useCallback(
    async (query: string): Promise<DomainUserOption[]> => {
      setInviteError('');
      try {
        return await loadDomainUsers(bs.domain?.id || 'system', query);
      } catch (error) {
        console.error('Failed to search problem collaborators', error);
        setInviteError(error instanceof Error ? error.message : '用户搜索失败');
        throw error;
      }
    },
    [bs.domain?.id],
  );

  async function revoke() {
    if (!revokeTarget) return;
    setRevokeBusy(true);
    setLoadError('');
    const fd = new FormData();
    fd.set('permitId', revokeTarget._id);
    try {
      const r = await fetchHydroResponse(domainPath(`/p/${apiPid}/permits/revoke`), {
        method: 'POST',
        body: fd,
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!r.ok) {
        setLoadError(await readHydroResponseError(r, '撤销权限失败'));
        return;
      }
      setRevokeTarget(null);
      await refresh();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '撤销权限失败');
    } finally {
      setRevokeBusy(false);
    }
  }

  async function submitInvite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setInviteError('');
    if (!selectedUsers.length) {
      setInviteError('请选择至少一个用户');
      return;
    }
    setInviteBusy(true);
    try {
      const fd = new FormData(e.currentTarget);
      fd.set('uids', selectedUsers.map((u) => String(u._id)).join(','));
      const r = await fetchHydroResponse(domainPath(`/p/${apiPid}/permits`), {
        method: 'POST',
        body: fd,
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!r.ok) {
        setInviteError(await readHydroResponseError(r, '发送邀请失败'));
        return;
      }
      setSelectedUsers([]);
      setOpen(false);
      await refresh();
    } catch (error) {
      setInviteError(error instanceof Error ? error.message : '发送邀请失败');
    } finally {
      setInviteBusy(false);
    }
  }

  return (
    <Panel
      title={<span id="collaboration-heading">出题协作</span>}
      description="管理出题人、验题人与维护者；所有变更仍由服务端能力校验。"
      actions={(
        <>
          <Button asChild type="button" size="sm" variant="ghost">
            <a href={domainPath('/permits/inbox')}>我的验题任务</a>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => setOpen(true)}
            disabled={!loaded || !grantableRoles.length}
          >
            添加协作者
          </Button>
        </>
      )}
    >
      <div className="space-y-2" aria-labelledby="collaboration-heading">
        {loadError ? (
          <Alert tone="danger">{loadError}</Alert>
        ) : !loaded ? (
          <p className="text-xs text-fg-subtle">加载中…</p>
        ) : permits.length === 0 ? (
          <EmptyState compact title="还没有协作者" />
        ) : (
          <ul className="divide-y divide-line-subtle">
            {permits.map((p) => (
              <li key={p._id} className="flex min-w-0 items-center justify-between gap-2 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate font-medium">{udict[p.uid]?.uname || `uid:${p.uid}`}</span>
                    <Badge variant={p.role === 'maintainer' ? 'outline' : 'soft'} tone="neutral" size="sm">
                      {PERMIT_ROLE_LABELS[p.role]}
                    </Badge>
                    {p.viaContest ? (
                      <Badge variant="outline" size="sm">
                        通过比赛邀请
                      </Badge>
                    ) : null}
                  </div>
                  <p className="break-words text-xs text-fg-subtle">
                    由 {udict[p.grantedBy]?.uname || `uid:${p.grantedBy}`} 邀请于 {new Date(p.grantedAt).toLocaleString('zh-CN')}
                    {p.note ? ` · ${p.note}` : ''}
                  </p>
                </div>
                {p.role !== 'maintainer' || canManageMaintainers ? (
                  <Button type="button" size="sm" variant="ghost" onClick={() => setRevokeTarget(p)}>
                    撤销
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog
        open={open}
        onOpenChange={(v) => {
          setOpen(v);
          if (!v) setInviteError('');
        }}
      >
        <DialogContent size="lg" className="overflow-visible" onClose={() => setOpen(false)}>
          <DialogHeader>
            <DialogTitle>添加题目协作者</DialogTitle>
          </DialogHeader>
          <form method="post" action={domainPath(`/p/${apiPid}/permits`)} onSubmit={submitInvite}>
            <DialogBody className="space-y-4 p-5">
            <div className="space-y-1.5">
              <label className="text-xs text-fg-subtle">用户 UID</label>
              <MultiSelect<DomainUserOption>
                value={selectedUsers}
                onChange={(next) => {
                  setSelectedUsers(next);
                  if (next.length) setInviteError('');
                }}
                loadOptions={searchUsers}
                getKey={(u) => String(u._id)}
                getLabel={domainUserSearchLabel}
                renderChip={(u) => (
                  <span className="inline-flex items-center gap-1">
                    <span className="font-medium">{u.uname || `uid:${u._id}`}</span>
                    <span className="font-mono text-2xs text-fg-subtle">#{u._id}</span>
                  </span>
                )}
                renderOption={(u) => <DomainUserSearchOption user={u} />}
                name="uids"
                placeholder="输入 UID / 用户名 / 邮箱搜索"
                emptyText="没有找到用户"
                minHeight={44}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs text-fg-subtle" htmlFor="permit-role">
                角色
              </label>
              <SimpleSelect
                id="permit-role"
                name="role"
                value={selectedRole}
                onValueChange={(value) => setSelectedRole(value as PermitRole)}
                options={grantableRoles.map((role) => ({ value: role, label: PERMIT_ROLE_LABELS[role] }))}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs text-fg-subtle" htmlFor="permit-note">
                附言（可选，会附在通知里）
              </label>
              <Input id="permit-note" name="note" placeholder="例：帮我测一下边界数据" />
            </div>
            {inviteError ? (
              <Alert tone="danger">{inviteError}</Alert>
            ) : null}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={inviteBusy}>
                取消
              </Button>
              <Button variant="primary" type="submit" disabled={inviteBusy || selectedUsers.length === 0}>
                {inviteBusy ? '发送中…' : '发送邀请'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={revokeTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !revokeBusy) setRevokeTarget(null);
        }}
      >
        <DialogContent size="md" onClose={() => !revokeBusy && setRevokeTarget(null)}>
          <DialogHeader>
            <DialogTitle>确认撤销协作权限</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-4 p-5">
            <p className="text-sm leading-6 text-fg-muted">
              确定撤销
              <span className="mx-1 font-medium text-fg">
                {revokeTarget ? udict[revokeTarget.uid]?.uname || `uid:${revokeTarget.uid}` : ''}
              </span>
              的{revokeTarget ? PERMIT_ROLE_LABELS[revokeTarget.role] : '协作'}权限？
            </p>
            {loadError ? (
              <Alert tone="danger">{loadError}</Alert>
            ) : null}
          </DialogBody>
          <DialogFooter>
              <Button type="button" variant="secondary" disabled={revokeBusy} onClick={() => setRevokeTarget(null)}>
                取消
              </Button>
              <Button type="button" variant="danger" disabled={revokeBusy} onClick={revoke}>
                {revokeBusy ? <Loader2 className="mr-1 size-4 animate-spin motion-reduce:animate-none" /> : null}
                确认撤销
              </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}

function ContributionsPanel({ pdocId, structureRevision }: { pdocId: number; structureRevision?: number }) {
  const bs = useBootstrap();
  const contributions = useContributionBatch();
  const [rows, setRows] = useState<ContributionRow[]>([]);
  const [udict, setUdict] = useState<Record<string, { _id: number; uname: string }>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [assignOpen, setAssignOpen] = useState(false);
  const [selectedUser, setSelectedUser] = useState<DomainUserOption[]>([]);
  const [dataScope, setDataScope] = useState(true);
  const [tagScope, setTagScope] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<ContributionRow | null>(null);

  const refresh = useCallback(async () => {
    setLoaded(false);
    setError('');
    try {
      const response = await fetchHydroResponse(domainPath(`/p/${pdocId}/contributions`), { credentials: 'include', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(await readHydroResponseError(response, '贡献分工加载失败'));
      const body = await response.json();
      if (!Array.isArray(body?.contributions)) throw new Error('贡献分工响应格式错误');
      setRows(body.contributions);
      setUdict(body.udict || {});
    } catch (cause) {
      console.error('Failed to load problem contributions', cause);
      setError(cause instanceof Error ? cause.message : '贡献分工加载失败');
    } finally {
      setLoaded(true);
    }
  }, [pdocId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const searchUsers = useCallback(
    async (query: string) => {
      try {
        return await loadDomainUsers(bs.domain?.id || 'system', query);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '用户搜索失败');
        throw cause;
      }
    },
    [bs.domain?.id],
  );

  function closeAssignment() {
    if (busy) return;
    setAssignOpen(false);
    if (contributions.retry) {
      contributions.clear();
      setSelectedUser([]);
      void refresh();
    }
  }

  async function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!selectedUser[0] || (!dataScope && !tagScope)) {
      setError('请选择一个用户和至少一项贡献范围');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const partial = await contributions.assign({
        problems: [{ docId: pdocId, structureRevision }],
        uid: selectedUser[0]._id,
        data: dataScope,
        tag: tagScope,
        note: String(new FormData(event.currentTarget).get('note') || ''),
      });
      if (partial) {
        setDataScope(partial.items[0].scopes.includes('data'));
        setTagScope(partial.items[0].scopes.includes('tag'));
        setError(partial.message);
        return;
      }
      setSelectedUser([]);
      setDataScope(true);
      setTagScope(false);
      setAssignOpen(false);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '分配贡献任务失败');
    } finally {
      setBusy(false);
    }
  }

  async function mutate(row: ContributionRow, operation: 'reopen' | 'revoke') {
    setBusy(true);
    setError('');
    try {
      const form = new FormData();
      form.set('uid', String(row.uid));
      form.set('scope', row.scope);
      form.set('requestId', createRequestId());
      if (operation === 'reopen') form.set('status', 'pending');
      const response = await fetchHydroResponse(domainPath(operation === 'reopen' ? `/p/${pdocId}/contributions/status` : `/p/${pdocId}/contributions/revoke`), {
        method: 'POST',
        body: form,
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(await readHydroResponseError(response, operation === 'reopen' ? '重开任务失败' : '撤销贡献范围失败'));
      setRevokeTarget(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : operation === 'reopen' ? '重开任务失败' : '撤销贡献范围失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title={<span id="contribution-heading">数据与标签协作</span>}
      description="贡献范围彼此独立；完成只记录进度，不会撤销权限或触发发布。"
      actions={(
        <>
          <Button asChild type="button" size="sm" variant="ghost">
            <a href={domainPath('/permits/inbox')}>我的出题协作</a>
          </Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => setAssignOpen(true)} disabled={!loaded}>
            分配贡献任务
          </Button>
        </>
      )}
    >
      <div className="space-y-3" aria-labelledby="contribution-heading">
        {error ? (
          <Alert tone="danger">{error}</Alert>
        ) : null}
        {!loaded ? (
          <p className="text-xs text-fg-subtle">加载中…</p>
        ) : rows.length > 0 ? (
          <ul className="divide-y divide-line-subtle">
            {rows.map((row) => (
              <li key={row._id} className="flex min-w-0 flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="min-w-0 max-w-full truncate font-medium">{udict[row.uid]?.uname || `uid:${row.uid}`}</span>
                    <Badge variant="secondary">{row.scope === 'data' ? '数据贡献者' : '标签贡献者'}</Badge>
                    <Badge variant={row.active && row.status === 'pending' ? 'outline' : 'secondary'}>
                      {!row.active ? '已撤销' : row.status === 'completed' ? '已完成' : '待完成'}
                    </Badge>
                  </div>
                  <p className="mt-1 break-words text-xs text-fg-subtle">
                    由 {udict[row.assignedBy]?.uname || `uid:${row.assignedBy}`} 分配于 {new Date(row.assignedAt).toLocaleString('zh-CN')}
                    {row.note ? ` · ${row.note}` : ''}
                  </p>
                  {row.firstCompletedAt ? (
                    <p className="mt-1 text-xs text-fg-subtle">首次完成于 {new Date(row.firstCompletedAt).toLocaleString('zh-CN')}</p>
                  ) : null}
                </div>
                {row.active ? (
                  <div className="flex shrink-0 gap-2">
                    {row.status === 'completed' ? (
                      <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => mutate(row, 'reopen')}>
                        重开
                      </Button>
                    ) : null}
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setRevokeTarget(row)}>
                      撤销
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : error ? null : (
          <EmptyState compact title="还没有数据或标签贡献分工" />
        )}
      </div>

      <Dialog open={assignOpen} onOpenChange={(open) => !open && closeAssignment()}>
        <DialogContent size="lg" onClose={closeAssignment}>
          <DialogHeader>
            <DialogTitle>分配数据 / 标签贡献任务</DialogTitle>
          </DialogHeader>
          <form onSubmit={assign}>
            <DialogBody className="space-y-4 p-5">
            {error ? (
              // Alert tone="danger" already sets role="alert".
              <Alert tone="danger">{error}</Alert>
            ) : null}
            <div className="space-y-1.5">
              <label className="text-xs text-fg-subtle">目标用户</label>
              <MultiSelect<DomainUserOption>
                value={selectedUser}
                disabled={busy || !!contributions.retry}
                onChange={(next) => setSelectedUser(next.length ? [next[next.length - 1]] : [])}
                loadOptions={searchUsers}
                getKey={(user) => String(user._id)}
                getLabel={domainUserSearchLabel}
                renderChip={(user) => `${user.uname || `uid:${user._id}`} · UID ${user._id}`}
                renderOption={(user) => <DomainUserSearchOption user={user} />}
                placeholder="输入 UID / 用户名 / 邮箱搜索"
                emptyText="没有找到用户"
              />
            </div>
            <fieldset className="space-y-2" disabled={busy || !!contributions.retry}>
              <legend className="text-xs text-fg-subtle">贡献范围</legend>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={dataScope} onCheckedChange={setDataScope} />
                数据贡献者
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={tagScope} onCheckedChange={setTagScope} />
                标签贡献者
              </label>
            </fieldset>
            <div className="space-y-1.5">
              <label htmlFor="contribution-note" className="text-xs text-fg-subtle">
                备注（可选，会进入任务箱和站内信）
              </label>
              <Input id="contribution-note" name="note" readOnly={busy || !!contributions.retry} placeholder="例：补齐边界数据并跑一遍验证程序" />
            </div>
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={closeAssignment}>
                取消
              </Button>
              <Button variant="primary" type="submit" disabled={busy || !selectedUser[0] || (!dataScope && !tagScope)}>
                {busy ? <Loader2 className="mr-1 size-4 animate-spin motion-reduce:animate-none" /> : null}
                {contributions.retry ? '重试失败项' : '确认分配'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={revokeTarget !== null} onOpenChange={(open) => !open && !busy && setRevokeTarget(null)}>
        <DialogContent size="md" onClose={() => !busy && setRevokeTarget(null)}>
          <DialogHeader>
            <DialogTitle>确认撤销贡献范围</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-4 p-5">
            <p className="text-sm leading-6 text-fg-muted">撤销后将立即停止后续写权限；已经记录的首次完成署名仍会保留。</p>
            {error ? (
              // Alert tone="danger" already sets role="alert".
              <Alert tone="danger">{error}</Alert>
            ) : null}
          </DialogBody>
          <DialogFooter>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => setRevokeTarget(null)}>
                取消
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={busy || !revokeTarget}
                onClick={() => revokeTarget && mutate(revokeTarget, 'revoke')}
              >
                {busy ? <Loader2 className="mr-1 size-4 animate-spin motion-reduce:animate-none" /> : null}
                确认撤销
              </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}

function ManagedNamespaceCorrection({
  pdoc,
  action,
  namespaces,
  sourceTemplates,
}: {
  pdoc: ProblemEditDocument;
  action: string;
  namespaces: PidNamespaceOption[];
  sourceTemplates: ManagedSourceTemplateOption[];
}) {
  const candidates = namespaces.filter(
    (namespace) => namespace.namespaceId !== String(pdoc.pidNamespaceId || '') && namespace.sourceTemplates.length,
  );
  const [open, setOpen] = useState(false);
  const [namespaceId, setNamespaceId] = useState(candidates[0]?.namespaceId || '');
  const initialNamespace = candidates.find((namespace) => namespace.namespaceId === namespaceId);
  const [template, setTemplate] = useState(initialNamespace?.sourceTemplates[0] || '');
  const [year, setYear] = useState(String(pdoc.sourceMeta?.year || new Date().getFullYear()));
  const [season, setSeason] = useState(String(pdoc.sourceMeta?.season || 'spring'));
  const [level, setLevel] = useState(String(pdoc.sourceMeta?.level || 'L1'));
  const [round, setRound] = useState(String(pdoc.sourceMeta?.round || 1));
  const selectedNamespace = candidates.find((namespace) => namespace.namespaceId === namespaceId);
  const availableTemplates = sourceTemplates.filter((candidate) => selectedNamespace?.sourceTemplates.includes(candidate.id));
  const templateDefinition = availableTemplates.find((candidate) => candidate.id === template);
  if (!candidates.length || !pdoc.docId || !Number.isSafeInteger(pdoc.structureRevision) || (pdoc.structureRevision || 0) < 1) return null;
  return (
    <>
      <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>
        纠正命名空间
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>纠正题号命名空间</DialogTitle>
          </DialogHeader>
          <form method="post" action={action}>
            <DialogBody className="space-y-4 p-5">
              <input type="hidden" name="operation" value="managedNamespaceCorrect" />
              <input type="hidden" name="pid" value={String(pdoc.docId)} />
              <input type="hidden" name="expectedStructureRevision" value={String(pdoc.structureRevision)} />
              <Alert tone="warning">
                仅首次审核前可执行。系统将消耗目标命名空间的新题号并写入审计；旧题号不会退回编号计数器。
              </Alert>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="space-y-1.5">
                  <span className="text-sm font-medium">目标命名空间</span>
                  <SimpleSelect
                    name="targetPidNamespaceId"
                    value={namespaceId}
                    onValueChange={(value) => {
                      setNamespaceId(value);
                      const next = candidates.find((candidate) => candidate.namespaceId === value);
                      setTemplate(next?.sourceTemplates[0] || '');
                    }}
                    options={candidates.map((namespace) => ({
                      value: namespace.namespaceId,
                      label: `${namespace.name} · ${namespace.pidPattern}`,
                    }))}
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-sm font-medium">来源模板</span>
                  <SimpleSelect
                    name="template"
                    value={template}
                    onValueChange={setTemplate}
                    options={availableTemplates.map((candidate) => ({ value: candidate.id, label: candidate.label }))}
                  />
                </label>
                {templateDefinition?.fields.includes('year') ? (
                  <label className="space-y-1.5">
                    <span className="text-sm font-medium">年份</span>
                    <Input name="year" type="number" min={2000} max={2100} value={year} onChange={(event) => setYear(event.target.value)} required />
                  </label>
                ) : null}
                {templateDefinition?.fields.includes('season') ? (
                  <label className="space-y-1.5">
                    <span className="text-sm font-medium">季度</span>
                    <SimpleSelect
                      name="season"
                      value={season}
                      onValueChange={setSeason}
                      options={[
                        { value: 'spring', label: '春季' },
                        { value: 'summer', label: '夏季' },
                        { value: 'autumn', label: '秋季' },
                        { value: 'winter', label: '冬季' },
                      ]}
                    />
                  </label>
                ) : null}
                {templateDefinition?.fields.includes('level') ? (
                  <label className="space-y-1.5">
                    <span className="text-sm font-medium">题目等级</span>
                    <SimpleSelect
                      name="level"
                      value={level}
                      onValueChange={setLevel}
                      options={['L1', 'L2', 'L3'].map((value) => ({ value, label: value }))}
                    />
                  </label>
                ) : null}
                {templateDefinition?.fields.includes('round') ? (
                  <label className="space-y-1.5">
                    <span className="text-sm font-medium">场次</span>
                    <Input name="round" type="number" min={1} max={99} value={round} onChange={(event) => setRound(event.target.value)} required />
                  </label>
                ) : null}
              </div>
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
                取消
              </Button>
              <Button variant="primary" type="submit" disabled={!namespaceId || !template}>
                分配新题号并纠正
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ---------- Main edit page ---------- */

export function ProblemEditPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ProblemEditPageData;
  const pdoc = data.pdoc || {};
  const capabilities = data.problemAuthoringCapabilities || {};
  const isCreate = !pdoc.docId;
  const managedExisting = pdoc.authoringMode === 'managed' || capabilities.managed === true;
  const managed = managedExisting || isCreate;
  const canAssignManagedAuthor = isCreate && data.canAssignManagedAuthor === true;
  const canAssignManagedTraining = data.canAssignManagedTraining === true && (isCreate || pdoc.managedAuthoring?.metadataStatus === 'draft');
  const canCorrectManagedPidNamespace = !isCreate && data.canCorrectManagedPidNamespace === true && pdoc.managedAuthoring?.metadataStatus === 'draft';
  const initialProgrammingTagState: ProgrammingTagState = data.programmingTagState || {
    mode: 'managed',
    knowledgeMapId: String(pdoc.knowledgeMapId || ''),
    sourceTags: [],
    selectedNodeIds: (pdoc.managedAuthoring?.selectedMindmapNodeIds || []).map(String),
  };
  const [programmingTagState, setProgrammingTagState] = useState<ProgrammingTagState>(initialProgrammingTagState);
  const programmingTagMode = isCreate ? 'managed' : programmingTagState.mode;
  const programmingTagNeedsNormalization = requiresLegacyProgrammingTagNormalization(programmingTagState);
  const pidEditable = !managed && programmingTagMode === 'unconverted';
  const pid = pdoc.pid || pdoc.docId || '';
  const problemUrl = replaceRouteTokens(bs.urls.problemDetail, { PID: String(pid) });
  const additionalFiles = data.additional_file || EMPTY_FILES;
  const testdataFiles = data.testdata || pdoc.data || EMPTY_FILES;
  const canEditContent = isCreate || capabilities.canEditContent === true;
  const canEditData = !isCreate && capabilities.canEditData === true;
  const canEditTags = !isCreate && capabilities.canEditTags === true;
  const canSubmitProblem = !isCreate && capabilities.canSubmitProblem === true;
  const canEditDraftMetadata = isCreate || capabilities.canEditDraftMetadata === true;
  const canPublish = !isCreate && capabilities.canPublish === true;
  const canDelete = !isCreate && capabilities.canDelete === true;
  const canArchive = !isCreate && capabilities.canArchive === true && !pdoc.archivedAt;
  const canManageCollaborators = !isCreate && capabilities.canManageCollaborators === true;
  const canManageContributions = !isCreate && capabilities.canManageContributions === true;
  const canReviewManaged = managed && !isCreate && capabilities.canPublish === true;
  const collaborationEnabled = !isCreate && (canManageCollaborators || canManageContributions || canReviewManaged);
  const selfCheckEnabled =
    !isCreate && data.selfCheckEnabled !== false && (capabilities.canViewSelfCheck === true || data.selfCheckEnabled === true);
  const selfCheckSummary = selfCheckEnabled ? parseSelfCheckSummary(data.selfCheckSummary) : null;
  const requestedSection = typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('section');
  const showCollaboration = requestedSection === 'collaboration' && collaborationEnabled;
  const managedMetadataDraft = pdoc.managedAuthoring?.metadataStatus === 'draft';
  // Kept in this form: programming-editor-workspace.spec.ts pins the negated conjunction.
  // eslint-disable-next-line de-morgan/no-negated-conjunction
  const canToggleVisibility = canPublish && !(managed && managedMetadataDraft);
  const canSubmitManagedWorkingTitle = isCreate || (managedMetadataDraft && canEditDraftMetadata);
  const canSubmitManagedFormalTitle =
    managed && !isCreate && pdoc.managedAuthoring?.metadataStatus === 'confirmed' && capabilities.canEditFormalTitle === true;
  const canSubmitManagedTitle = canSubmitManagedWorkingTitle || canSubmitManagedFormalTitle;
  const filesBase = pdoc.docId ? `${problemUrl}/files` : '';
  const statementLimits = data.programmingStatementLimits;
  const statementLimitsPreview = useMemo(
    () =>
      statementLimits?.complete ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-md bg-surface-sunken px-4 py-3">
            <p className="text-xs text-fg-subtle">时间限制</p>
            <p className="mt-1 font-medium tabular">{String(statementLimits.time)}</p>
          </div>
          <div className="rounded-md bg-surface-sunken px-4 py-3">
            <p className="text-xs text-fg-subtle">内存限制</p>
            <p className="mt-1 font-medium tabular">{String(statementLimits.memory)}</p>
          </div>
        </div>
      ) : undefined,
    [statementLimits?.complete, statementLimits?.memory, statementLimits?.time],
  );

  const rawContent = pdoc.content || '';
  const contentValue =
    typeof rawContent === 'string' || (rawContent && typeof rawContent === 'object' && !Array.isArray(rawContent))
      ? rawContent
      : String(rawContent || '');
  const [draftContent, setDraftContent] = useState<ContentValue>(contentValue);
  const persistedAntiAiMarkers = useMemo(() => readAntiAiMarkerDrafts(pdoc.antiAiMarkers), [pdoc.antiAiMarkers]);
  const [antiAiMarkers, setAntiAiMarkers] = useState<AntiAiMarkerDraft[]>(() => persistedAntiAiMarkers);
  const structuredExisting = !isCreate && pdoc.statementFormat === 'structured-v1';
  const legacyStatementPreview = data.legacyStatementPreview || null;
  const [convertingLegacy, setConvertingLegacy] = useState(data.legacyStatementConversionRequired === true);
  const [conversionUnclassified, setConversionUnclassified] = useState(String(legacyStatementPreview?.unclassified || ''));
  const [programmingStatement, setProgrammingStatement] = useState<ProgrammingStatementCanonical>(() => {
    if (structuredExisting && pdoc.programmingStatement) return pdoc.programmingStatement;
    if (legacyStatementPreview?.statement) return legacyStatementPreview.statement;
    return emptyProgrammingStatement();
  });
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'dirty' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<ReactNode>('');
  const formRef = useRef<HTMLFormElement>(null);
  const editVersion = useRef(0);
  const statementGuard = useProblemStatementGuard(data.statementWriteGuard);
  const prepareStatementAttachmentWrite = useCallback(
    (operation: ProblemDataWriteOperation) => {
      if (!filesBase) throw new Error('题目尚未创建，不能上传题面图片');
      return prepareProblemDataWrite(filesBase, operation);
    },
    [filesBase],
  );
  const statementAttachmentGuard = useProblemDataWriteGuard(undefined, 'attachment', prepareStatementAttachmentWrite);
  const authorizeStatementImageUpload = useCallback(async (): Promise<Record<string, string> | false> => {
    const confirmation = await statementAttachmentGuard.confirm('上传题面图片', 'files-upload');
    if (!confirmation) return false;
    return typeof confirmation === 'string' ? { activeContainerConfirmation: confirmation } : {};
  }, [statementAttachmentGuard.confirm]);

  const [persistedTags, setPersistedTags] = useState<string[]>(pdoc.tag || EMPTY_TAGS);
  const [imageState, setImageState] = useState<{ revision?: number; error?: Error }>({ revision: pdoc.structureRevision });
  const { revision: persistedStructureRevision, error: uploadConflict } = imageState;
  const [pendingImages, setPendingImages] = useState(0);
  const pasteUploadQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const enqueuePasteUpload = useCallback(
    <T,>(task: () => Promise<T>): Promise<T> => {
      const key = filesBase || String(pid || 'create');
      const previous = pasteUploadQueuesRef.current.get(key) ?? Promise.resolve();
      const run = previous.then(task, task);
      const tail = run.then(
        () => undefined,
        () => undefined,
      );
      pasteUploadQueuesRef.current.set(key, tail);
      return run;
    },
    [filesBase, pid],
  );
  useEffect(() => {
    if (uploadConflict) console.error('Statement image upload could not advance the editor revision', { pid, cause: uploadConflict });
  }, [pid, uploadConflict]);
  const pasteUpload = useMemo<MarkdownEditorProps['pasteUpload']>(
    () =>
      filesBase
        ? {
            endpoint: filesBase,
            meta: { type: 'additional_file' },
            makeUrl: (filename) => `file://${filename}`,
            enqueue: enqueuePasteUpload,
            authorize: authorizeStatementImageUpload,
            onUploading: (active) => setPendingImages((count) => count + (active ? 1 : -1)),
            onUploaded: async (response, filename) => {
              if (!pdoc.problemKind) return;
              const revision = await readStatementImageUpload(response, filename);
              setImageState((current) => {
                try {
                  return { revision: problemUploadRevision(current.revision, revision) };
                } catch (cause) {
                  return { ...current, error: cause instanceof Error ? cause : new Error(String(cause)) };
                }
              });
            },
          }
        : undefined,
    [authorizeStatementImageUpload, enqueuePasteUpload, filesBase, pdoc.problemKind],
  );
  const previewFileUrl = useCallback(
    (filename: string, original: string) => {
      const queryIndex = original.indexOf('?');
      const query = queryIndex >= 0 ? original.slice(queryIndex) : '';
      return `${problemUrl}/file/${encodeURIComponent(filename)}${query}`;
    },
    [problemUrl],
  );
  const [hiddenValue, setHiddenValue] = useState(isCreate || !!pdoc.hidden);
  const [lockHiddenValue, setLockHiddenValue] = useState(!!pdoc.lockHidden);
  const sourceTemplates: ManagedSourceTemplateConfig[] = data.managedSourceTemplates || EMPTY_SOURCE_TEMPLATES;
  const pidNamespaces = data.pidNamespaces || EMPTY_PID_NAMESPACES;
  const knowledgeMaps: KnowledgeMapOption[] = data.knowledgeMaps || EMPTY_KNOWLEDGE_MAPS;
  const mindmapOptions: ManagedMindmapOption[] = data.programmingMindmapOptions || data.managedMindmapOptions || EMPTY_MINDMAP_OPTIONS;
  const trainingOptions: ManagedTrainingOptionView[] = data.managedTrainingOptions || EMPTY_TRAINING_OPTIONS;
  const managedTrainingPlacements: ManagedTrainingPlacementView[] = data.managedTrainingPlacements || EMPTY_TRAINING_PLACEMENTS;
  const initialPidNamespaceId = String(pdoc.pidNamespaceId || data.defaultPidNamespaceId || pidNamespaces[0]?.namespaceId || '');
  const [selectedPidNamespaceId, setSelectedPidNamespaceId] = useState(initialPidNamespaceId);
  const selectedPidNamespace = pidNamespaces.find((namespace) => namespace.namespaceId === selectedPidNamespaceId);
  const availableSourceTemplates = isCreate
    ? sourceTemplates.filter((template) => template.enabled && selectedPidNamespace?.sourceTemplates.includes(template.id))
    : sourceTemplates;
  const initialTemplate =
    pdoc.sourceMeta?.template ||
    availableSourceTemplates[0]?.id ||
    (!isCreate ? sourceTemplates.find((template) => template.id === 'self')?.id || sourceTemplates[0]?.id : '') ||
    '';
  const [sourceTemplate, setSourceTemplate] = useState(initialTemplate);
  const [sourceYear, setSourceYear] = useState(String(pdoc.sourceMeta?.year || new Date().getFullYear()));
  const [sourceSeason, setSourceSeason] = useState(String(pdoc.sourceMeta?.season || 'spring'));
  const [sourceLevel, setSourceLevel] = useState(String(pdoc.sourceMeta?.level || 'L1'));
  const [sourceRound, setSourceRound] = useState(String(pdoc.sourceMeta?.round || 1));
  const [selectedManagedAuthors, setSelectedManagedAuthors] = useState<DomainUserOption[]>([]);
  const [managedAuthorSearchError, setManagedAuthorSearchError] = useState('');
  const initialKnowledgeMapId = String(
    pdoc.knowledgeMapId || programmingTagState.knowledgeMapId || (knowledgeMaps.length === 1 ? knowledgeMaps[0].id : ''),
  );
  const [selectedKnowledgeMapId, setSelectedKnowledgeMapId] = useState(initialKnowledgeMapId);
  const [persistedKnowledgeMapId, setPersistedKnowledgeMapId] = useState(initialKnowledgeMapId);
  const initialMindmapIds = useMemo(
    () => (isCreate ? (pdoc.managedAuthoring?.selectedMindmapNodeIds || []).map(String) : programmingTagState.selectedNodeIds || []),
    [isCreate, pdoc.managedAuthoring?.selectedMindmapNodeIds, programmingTagState.selectedNodeIds],
  );
  const mindmapOptionsById = useMemo(() => new Map(mindmapOptions.map((option) => [option.id, option])), [mindmapOptions]);
  const selectedMapMindmapOptions = useMemo(
    () => mindmapOptions.filter((option) => option.mapId === selectedKnowledgeMapId),
    [mindmapOptions, selectedKnowledgeMapId],
  );
  const [selectedMindmapNodes, setSelectedMindmapNodes] = useState<ManagedMindmapOption[]>(() =>
    initialMindmapIds.map((id) => mindmapOptionsById.get(id)).filter((option): option is ManagedMindmapOption => !!option),
  );
  const [persistedMindmapNodeIds, setPersistedMindmapNodeIds] = useState(initialMindmapIds);
  const selectedMindmapNodeIds = useMemo(() => selectedMindmapNodes.map((node) => node.id), [selectedMindmapNodes]);
  const knowledgeMapSelectionChanged = selectedKnowledgeMapId !== persistedKnowledgeMapId;
  const mindmapSelectionChanged =
    selectedMindmapNodeIds.length !== persistedMindmapNodeIds.length ||
    selectedMindmapNodeIds.some((nodeId, index) => nodeId !== persistedMindmapNodeIds[index]);
  const tagSelectionDirty = !isCreate && canEditTags && (knowledgeMapSelectionChanged || mindmapSelectionChanged);
  const [tagPreview, setTagPreview] = useState<(ProgrammingTagPreview & { saveProblem?: () => Promise<void> }) | null>(null);
  const [tagOperationState, setTagOperationState] = useState<'idle' | 'previewing' | 'applying' | 'saved' | 'error'>('idle');
  const [tagOperationError, setTagOperationError] = useState<ReactNode>('');
  const [selectedTrainingId, setSelectedTrainingId] = useState(String(pdoc.managedAuthoring?.pendingTrainingPlacement?.trainingId || ''));
  const [selectedChapterId, setSelectedChapterId] = useState(String(pdoc.managedAuthoring?.pendingTrainingPlacement?.chapterId || ''));
  const selectedTemplateDefinition = sourceTemplates.find((template) => template.id === sourceTemplate);
  const persistedTemplateDefinition = sourceTemplates.find((template) => template.id === pdoc.sourceMeta?.template);
  const persistedSourceFields = useMemo(
    () => managedSourceFieldViews(pdoc.sourceMeta, persistedTemplateDefinition),
    [pdoc.sourceMeta, persistedTemplateDefinition],
  );
  const eligibleTrainings = useMemo(
    () => trainingOptions.filter((training) => training.templates.includes(sourceTemplate)),
    [sourceTemplate, trainingOptions],
  );
  const selectedTraining = eligibleTrainings.find((training) => training.id === selectedTrainingId);
  const sourcePreviewTags = useMemo(
    () => managedSourceTagPreview(selectedTemplateDefinition, sourceYear, sourceSeason, sourceLevel),
    [selectedTemplateDefinition, sourceLevel, sourceSeason, sourceYear],
  );
  const managedAuthorIds = useMemo(() => selectedManagedAuthors.map((author) => author._id), [selectedManagedAuthors]);
  const currentControlledSnapshot: ControlledEditorSnapshot = {
    draftContent,
    programmingStatement,
    antiAiMarkers,
    convertingLegacy,
    conversionUnclassified,
    hiddenValue,
    lockHiddenValue,
    selectedPidNamespaceId,
    sourceTemplate,
    sourceYear,
    sourceSeason,
    sourceLevel,
    sourceRound,
    managedAuthorIds,
    knowledgeMapId: isCreate ? selectedKnowledgeMapId : undefined,
    mindmapNodeIds: isCreate ? selectedMindmapNodeIds : undefined,
    selectedTrainingId,
    selectedChapterId,
  };
  const initialControlledSnapshotRef = useRef<ControlledEditorSnapshot>(currentControlledSnapshot);
  const lastControlledSnapshotRef = useRef<ControlledEditorSnapshot>(currentControlledSnapshot);
  const controlledRevisionRef = useRef(0);
  const controlledChangedFromInitial = !sameControlledSnapshot(currentControlledSnapshot, initialControlledSnapshotRef.current);
  if (!controlledChangedFromInitial) {
    lastControlledSnapshotRef.current = currentControlledSnapshot;
  } else if (!sameControlledSnapshot(currentControlledSnapshot, lastControlledSnapshotRef.current)) {
    lastControlledSnapshotRef.current = currentControlledSnapshot;
    controlledRevisionRef.current += 1;
  }
  const editorRevisionKey = controlledChangedFromInitial ? String(controlledRevisionRef.current) : '0';
  const previousRevisionKey = useRef(editorRevisionKey);
  const [initialEditorKey] = useState(editorRevisionKey);
  const dirtyState = useFormDirtyState(formRef, editorRevisionKey);
  const contentDirty = dirtyState.dirty || editorRevisionKey !== initialEditorKey;
  const navigationGuard = useUnsavedChangesGuard(
    (canEditContent && (contentDirty || saveState === 'saving')) || pendingImages > 0 || tagSelectionDirty || tagOperationState === 'applying',
  );

  const searchManagedAuthors = useCallback(
    async (query: string): Promise<DomainUserOption[]> => {
      setManagedAuthorSearchError('');
      try {
        return await loadDomainUsers(bs.domain?.id || 'system', query);
      } catch (error) {
        console.error('Failed to search managed problem authors', error);
        setManagedAuthorSearchError(error instanceof Error ? error.message : '用户搜索失败');
        throw error;
      }
    },
    [bs.domain?.id],
  );

  useEffect(() => {
    if (!isCreate || !selectedPidNamespace || selectedPidNamespace.sourceTemplates.includes(sourceTemplate)) return;
    const nextTemplate = sourceTemplates.find((template) => selectedPidNamespace.sourceTemplates.includes(template.id));
    setSourceTemplate(nextTemplate?.id || '');
    setSelectedTrainingId('');
    setSelectedChapterId('');
  }, [isCreate, selectedPidNamespace, sourceTemplate, sourceTemplates]);

  useEffect(() => {
    if (!selectedTrainingId || eligibleTrainings.some((training) => training.id === selectedTrainingId)) return;
    setSelectedTrainingId('');
    setSelectedChapterId('');
  }, [eligibleTrainings, selectedTrainingId]);

  useEffect(() => {
    if (previousRevisionKey.current === editorRevisionKey) return;
    previousRevisionKey.current = editorRevisionKey;
    editVersion.current += 1;
  }, [editorRevisionKey]);

  useEffect(() => {
    setSaveState((current) => {
      if (current === 'saving' || current === 'error') return current;
      if (contentDirty || tagSelectionDirty) return 'dirty';
      return current === 'dirty' ? 'idle' : current;
    });
  }, [contentDirty, tagSelectionDirty]);

  const markDirty = useCallback(() => {
    editVersion.current += 1;
    setSaveError('');
    setSaveState((current) => (current === 'saving' ? current : 'dirty'));
    dirtyState.recompute();
  }, [dirtyState.recompute]);

  const handleTagMindmapNodesChange = useCallback((next: ManagedMindmapOption[]) => {
    setSelectedMindmapNodes(next);
    setTagPreview(null);
    setTagOperationError('');
    setTagOperationState('idle');
  }, []);

  const handleManagedAuthorsChange = useCallback(
    (next: DomainUserOption[]) => {
      setSelectedManagedAuthors(next);
      setManagedAuthorSearchError('');
      markDirty();
    },
    [markDirty],
  );

  const handleProgrammingStatementChange = useCallback(
    (next: ProgrammingStatementCanonical) => {
      setProgrammingStatement(next);
      markDirty();
    },
    [markDirty],
  );

  const handleDraftContentChange = useCallback(
    (next: string) => {
      setDraftContent(next);
      markDirty();
    },
    [markDirty],
  );

  const handleAntiAiMarkersChange = useCallback(
    (markers: AntiAiMarkerDraft[]) => {
      setAntiAiMarkers(markers);
      markDirty();
    },
    [markDirty],
  );

  const selectKnowledgeMap = useCallback(
    (mapId: string) => {
      if (mapId === selectedKnowledgeMapId) return;
      setSelectedKnowledgeMapId(mapId);
      setSelectedMindmapNodes([]);
      setTagPreview(null);
      setTagOperationError('');
      setTagOperationState('idle');
      if (isCreate) markDirty();
    },
    [isCreate, markDirty, selectedKnowledgeMapId],
  );

  const handleDownloadPackage = useCallback(async () => {
    if (isCreate || !problemUrl) return;
    setDownloading(true);
    setDownloadError('');
    try {
      const fd = formRef.current ? new FormData(formRef.current) : null;
      const packagePdoc = fd
        ? {
            ...pdoc,
            pid: String(fd.get('pid') || pdoc.pid || ''),
            title: String(fd.get('title') || pdoc.title || ''),
            tag: persistedTags,
            difficulty: Number(fd.get('difficulty') || pdoc.difficulty || 0),
          }
        : pdoc;
      await downloadProblemPackage({
        pdoc: packagePdoc,
        problemUrl,
        testdata: testdataFiles,
        additionalFiles,
        content: draftContent,
      });
    } catch (error) {
      const message = (error as { message?: unknown } | null)?.message;
      setDownloadError(typeof message === 'string' && message ? message : '下载失败');
    } finally {
      setDownloading(false);
    }
  }, [additionalFiles, draftContent, isCreate, pdoc, persistedTags, problemUrl, testdataFiles]);

  const requestTagNormalizationPreview = async (saveProblem?: () => Promise<void>) => {
    setTagOperationError('');
    if (!selectedKnowledgeMapId) {
      setTagOperationError('请先选择所属知识导图。');
      setTagOperationState('error');
      return;
    }
    if (!selectedMindmapNodeIds.length) {
      setTagOperationError('请至少选择一个知识导图节点。');
      setTagOperationState('error');
      return;
    }
    setTagOperationState('previewing');
    try {
      const response = await fetchHydroResponse(`${problemUrl}/tags/preview`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: new URLSearchParams({
          knowledgeMapId: selectedKnowledgeMapId,
          knowledgeNodeIds: selectedMindmapNodeIds.join(','),
        }),
      });
      if (!response.ok) {
        throw new Error(await readHydroResponseError(response, response.status === 409 ? '题目或导图已变化，请刷新后重试' : '标签预览失败'));
      }
      const body = await response.json();
      const preview = body?.preview as ProgrammingTagPreview | undefined;
      if (
        !preview ||
        typeof preview.knowledgeMapId !== 'string' ||
        typeof preview.knowledgeMapTitle !== 'string' ||
        typeof preview.fingerprint !== 'string' ||
        !Array.isArray(preview.selectedNodeIds) ||
        !Array.isArray(preview.nextTags) ||
        !Array.isArray(preview.retainedTags) ||
        !Array.isArray(preview.addedTags) ||
        !Array.isArray(preview.removedTags)
      ) {
        throw new Error('标签预览响应格式错误');
      }
      if (body.structureRevision !== persistedStructureRevision) {
        throw new ProblemEditConflict('题目已更新，当前标签和题面修改仍保留。');
      }
      setTagPreview({ ...preview, saveProblem });
      setTagOperationState('idle');
    } catch (error) {
      console.error('Failed to preview programming tag normalization', error);
      setTagOperationError(problemSaveError(error));
      setTagOperationState('error');
    }
  };

  const confirmTagNormalization = async () => {
    if (!tagPreview) return;
    setTagOperationError('');
    setTagOperationState('applying');
    try {
      const response = await fetchHydroResponse(`${problemUrl}/tags/apply`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: new URLSearchParams({
          knowledgeMapId: tagPreview.knowledgeMapId,
          knowledgeNodeIds: tagPreview.selectedNodeIds.join(','),
          intent: 'normalize',
          confirmed: 'true',
          previewFingerprint: tagPreview.fingerprint,
        }),
      });
      if (!response.ok) {
        throw new Error(await readHydroResponseError(response, response.status === 409 ? '预览已过期，请重新预览标签变化' : '标签规范化失败'));
      }
      const body = await response.json();
      if (
        body?.ok !== true ||
        body?.programmingTagState?.mode !== 'converted' ||
        (pdoc.problemKind && (!Number.isSafeInteger(body?.structureRevision) || body.structureRevision < 1))
      ) {
        throw new Error('标签规范化响应格式错误');
      }
      const normalizedNodeIds = tagPreview.selectedNodeIds.map(String);
      const normalizedNodes = normalizedNodeIds
        .map((nodeId) => mindmapOptionsById.get(nodeId))
        .filter((option): option is ManagedMindmapOption => !!option);
      setPersistedTags([...tagPreview.nextTags]);
      setSelectedKnowledgeMapId(tagPreview.knowledgeMapId);
      setPersistedKnowledgeMapId(tagPreview.knowledgeMapId);
      setSelectedMindmapNodes(normalizedNodes);
      setPersistedMindmapNodeIds(normalizedNodeIds);
      setProgrammingTagState({
        mode: 'converted',
        knowledgeMapId: tagPreview.knowledgeMapId,
        knowledgeMapTitle: tagPreview.knowledgeMapTitle,
        sourceTags: [...tagPreview.sourceTags],
        selectedNodeIds: normalizedNodeIds,
      });
      setTagPreview(null);
      setTagOperationState('saved');
    } catch (error) {
      console.error('Failed to apply programming tag normalization', error);
      setTagPreview(null);
      setTagOperationError(error instanceof Error ? error.message : '保存知识标签失败');
      setTagOperationState('error');
      return;
    }
    if (tagPreview.saveProblem) {
      await tagPreview.saveProblem();
    }
  };

  const saveDisabled = saveState === 'saving' || pendingImages > 0 || Boolean(uploadConflict)
    || tagOperationState === 'previewing' || tagOperationState === 'applying' || (isCreate && !selectedTemplateDefinition);
  const handleSave = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saveDisabled || tagPreview) return;
    if (!canEditContent) {
      setSaveError('当前贡献范围不能修改题面或基础信息。');
      setSaveState('error');
      return;
    }
    setSaveError('');
    if (canAssignManagedTraining && selectedTrainingId && !selectedChapterId) {
      setSaveError('请选择训练章节，或将待挂训练改为「暂不加入训练」。');
      setSaveState('error');
      return;
    }
    if (tagSelectionDirty && editorRevisionKey === initialEditorKey && !dirtyState.hasChanges()) {
      await requestTagNormalizationPreview();
      return;
    }
    const structuredSave = !isCreate && (structuredExisting || convertingLegacy);
    const contentText = typeof draftContent === 'string' ? draftContent : JSON.stringify(draftContent);
    if (!isCreate && !structuredSave && !contentText.trim()) {
      const message = '请填写题面正文。';
      setSaveError(message);
      setSaveState('error');
      return;
    }
    const form = e.currentTarget;
    const fd = new FormData(form);
    if (pidEditable && tagSelectionDirty && fd.get('pid') !== (typeof pid === 'string' ? pid : '')) {
      setSaveError('保存知识点后题号将锁定。请先撤销知识点选择并保存新题号，再添加知识点。');
      setSaveState('error');
      return;
    }
    // Send the formal title only when it was edited, so a stale page never writes back an older title.
    if (canSubmitManagedFormalTitle && String(fd.get('formalTitle') ?? '') === (pdoc.title || '')) fd.delete('formalTitle');
    if (fd.get('hidden') !== null && fd.get('hidden') === String(!!pdoc.hidden)) fd.delete('hidden');
    if (fd.get('lockHidden') !== null && fd.get('lockHidden') === String(!!pdoc.lockHidden)) fd.delete('lockHidden');
    if (fd.get('difficulty') !== null && Number(fd.get('difficulty')) === Number(pdoc.difficulty || 0)) fd.delete('difficulty');
    if (!isCreate && canAssignManagedTraining) {
      const persistedTraining = String(pdoc.managedAuthoring?.pendingTrainingPlacement?.trainingId || '');
      const persistedChapter = String(pdoc.managedAuthoring?.pendingTrainingPlacement?.chapterId || '');
      if (selectedTrainingId === persistedTraining && selectedChapterId === persistedChapter) {
        fd.delete('trainingId');
        fd.delete('chapterId');
      }
    }
    if (structuredSave && antiAiMarkers.some((marker) => !marker.anchor.path.startsWith('programmingStatement.'))) {
      setSaveError('旧题面的防 AI 标记不能猜测迁移到结构化区块；请取消转换，删除这些标记后再转换。');
      setSaveState('error');
      return;
    }
    if (isCreate) {
      fd.delete('content');
    } else if (structuredSave) {
      if (convertingLegacy && conversionUnclassified.trim()) {
        setSaveError('仍有未归类内容；请把它归入明确区块或确认删除后清空。');
        setSaveState('error');
        return;
      }
      fd.delete('content');
      fd.set('programmingStatement', JSON.stringify(programmingStatement));
      if (convertingLegacy) {
        fd.set('conversionFingerprint', String(legacyStatementPreview?.fingerprint || ''));
        fd.set('conversionUnclassified', conversionUnclassified);
      }
    }
    const persistedContentText = typeof contentValue === 'string' ? contentValue : JSON.stringify(contentValue);
    const contentChanged = structuredSave
      ? convertingLegacy || JSON.stringify(programmingStatement) !== JSON.stringify(pdoc.programmingStatement)
      : contentText !== persistedContentText;
    const markerChanged = JSON.stringify(antiAiMarkers) !== JSON.stringify(persistedAntiAiMarkers);
    const statementChanged = markerChanged || contentChanged;
    if (!isCreate && (markerChanged || (contentChanged && persistedAntiAiMarkers.length > 0))) {
      try {
        fd.set('antiAiMarkers', JSON.stringify(serializeAntiAiMarkerInput(antiAiMarkers)));
        if (!pdoc.problemKind) fd.set('expectedStructureRevision', String(persistedStructureRevision ?? 0));
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : '防 AI 标记无法保存');
        setSaveState('error');
        return;
      }
    }
    // Legacy drafts also need the revision when changing their pending training chapter.
    if (!structuredSave && !statementChanged && !fd.has('trainingId')) fd.delete('expectedStructureRevision');
    const savedVersion = editVersion.current;
    if (!isCreate && statementChanged) {
      setSaveState('saving');
      const confirmed = await statementGuard.confirm(fd);
      setSaveState('dirty');
      if (!confirmed) return;
    }
    const submitContent = async () => {
      setSaveState('saving');
      try {
        const saved = await saveProblemForm(form, fd, 'programming');
        if (editVersion.current === savedVersion) {
          dirtyState.markClean();
          navigationGuard.allowNavigation();
          setSaveState('saved');
          window.location.assign(saved.destination);
          return;
        }
        if (isCreate) {
          console.warn('Programming problem created while the form changed', { destination: saved.destination });
          setSaveError(<a href={saved.destination} className="underline">题目已创建，打开题目继续编辑</a>);
        }
        setSaveState('dirty');
        dirtyState.recompute();
      } catch (error) {
        console.error('Failed to save programming problem metadata', error);
        setSaveError(<>{tagSelectionDirty ? '知识标签已保存。' : null}{problemSaveError(error)}</>);
        setSaveState('error');
      }
    };
    if (tagSelectionDirty) {
      await requestTagNormalizationPreview(submitContent);
      return;
    }
    await submitContent();
  };

  const status = (
    <span aria-live="polite" className="inline-flex min-h-(--control-md) items-center gap-1.5 text-xs text-fg-subtle">
      {saveState === 'saving' ? (
        <>
          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
          保存中
        </>
      ) : null}
      {saveState === 'dirty' ? (
        <>
          <span className="size-1.5 rounded-full bg-warning" />
          有未保存修改
        </>
      ) : null}
      {saveState === 'saved' ? (
        <>
          <CheckCircle2 className="size-3.5 text-success-fg" />
          已保存
        </>
      ) : null}
      {saveState === 'error' ? (
        <>
          <AlertCircle className="size-3.5 text-danger-fg" />
          保存失败
        </>
      ) : null}
      {pendingImages > 0 ? '正在上传题面图片…' : null}
    </span>
  );

  const actions = (
    <>
      {!isCreate && canEditData ? (
        <Button type="button" size="sm" variant="secondary" onClick={handleDownloadPackage} disabled={downloading}>
          <Download className="mr-1 size-3.5" />
          {downloading ? '打包中…' : '打包下载'}
        </Button>
      ) : null}
      {canEditContent ? (
        <Button variant="secondary" type="submit" form="programming-problem-form" size="sm" disabled={saveDisabled}>
          {saveState === 'saving' ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : <Save className="size-3.5" />}
          {isCreate ? '创建题目' : '保存修改'}
        </Button>
      ) : null}
    </>
  );

  return (
    <Page width="wide">
      <PageHeader
        title={(managed && managedMetadataDraft && pdoc.managedAuthoring?.workingTitle) || pdoc.title || '新建编程题'}
      />
      <ProblemEditorWorkspace
        page={showCollaboration ? 'collaboration' : 'edit'}
        problemUrl={problemUrl}
        title={(managed && managedMetadataDraft && pdoc.managedAuthoring?.workingTitle) || pdoc.title || '新建编程题'}
        pid={String(pid)}
        isCreate={isCreate}
        editEnabled={isCreate || canEditContent || canEditTags}
        dataEnabled={canEditData}
        selfCheckEnabled={selfCheckEnabled}
        selfCheckSummary={selfCheckSummary}
        collaborationEnabled={collaborationEnabled}
        canSubmit={canSubmitProblem}
        status={showCollaboration || !canEditContent ? undefined : status}
        actions={showCollaboration ? undefined : actions}
      >
      {showCollaboration ? (
        <div className="space-y-6">
          {canManageCollaborators ? <PermitsPanel pid={String(pid)} pdocId={pdoc.docId} /> : null}
          {canManageContributions && pdoc.docId ? <ContributionsPanel pdocId={pdoc.docId} structureRevision={persistedStructureRevision} /> : null}
          {canReviewManaged ? (
            <ManagedReviewPanel
              pdoc={pdoc}
              sourceTemplates={sourceTemplates}
              trainingOptions={trainingOptions}
              problemsUrl={bs.urls.problems}
              difficultyOptions={difficultyOptions}
              reviewPreview={data.managedReviewPreview}
              pendingContributions={data.managedPendingContributions}
              pendingContributionFingerprint={data.managedPendingContributionFingerprint}
              contributionUdict={data.managedContributionUdict}
            />
          ) : null}
        </div>
      ) : (
        <div className="space-y-6">
          {downloadError ? (
            <Alert tone="danger">打包下载失败：{downloadError}</Alert>
          ) : null}
          {uploadConflict ? (
            <Alert tone="danger" onDismiss={() => setImageState((current) => ({ revision: current.revision }))}>
              {problemSaveError(uploadConflict)}
            </Alert>
          ) : null}
          {saveError ? (
            <Alert tone="danger">{saveError}</Alert>
          ) : null}
          {pdoc.pidNamespaceReview?.note ? (
            <Alert tone="warning" title="审核退回说明">
              <span className="whitespace-pre-wrap">{pdoc.pidNamespaceReview.note}</span>
            </Alert>
          ) : null}
          {statementGuard.notice}
          {statementAttachmentGuard.notice}

          <form
            id="programming-problem-form"
            ref={formRef}
            method="post"
            onSubmit={handleSave}
            onChange={canEditContent ? markDirty : undefined}
            inert={saveState === 'saving' || tagOperationState === 'previewing' || tagOperationState === 'applying'}
            aria-busy={saveState === 'saving'}
            className="space-y-6"
          >
            {!isCreate && persistedStructureRevision != null ? (
              <input type="hidden" name="expectedStructureRevision" value={String(persistedStructureRevision)} />
            ) : null}
            {isCreate && managed ? <input type="hidden" name="managed" value="true" /> : null}

            <Panel
              flush
              title={<span id="problem-content-heading">题目内容</span>}
              description="标题、题号、标签、来源、可见性与题面由同一表单一次保存。"
            >
              <div aria-labelledby="problem-content-heading" className="divide-y divide-line-subtle">
              <div className="space-y-5 p-5">
                <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_13rem]">
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium" htmlFor="edit-title">
                      {managed ? (isCreate || managedMetadataDraft ? '工作标题' : '正式标题') : '标题'}
                    </label>
                    <Input
                      id="edit-title"
                      name={canEditContent && (!managed || canSubmitManagedTitle) ? (canSubmitManagedFormalTitle ? 'formalTitle' : 'title') : undefined}
                      defaultValue={managed && !isCreate && managedMetadataDraft ? pdoc.managedAuthoring?.workingTitle || '' : pdoc.title || ''}
                      placeholder={
                        managed ? (canSubmitManagedFormalTitle ? '题目正式标题' : '用于审核协作，不会直接作为正式标题发布') : '题目标题'
                      }
                      readOnly={!canEditContent || (managed ? !canSubmitManagedTitle : !canEditDraftMetadata)}
                      required={canEditContent}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium" htmlFor="edit-pid">
                      题目编号
                    </label>
                    <Input
                      id="edit-pid"
                      name={canEditContent && pidEditable ? 'pid' : undefined}
                      defaultValue={typeof pid === 'string' ? pid : ''}
                      placeholder={managed ? '由服务端分配' : programmingTagMode === 'converted' ? '规范化后锁定' : '如 P1001'}
                      pattern="^(?:[a-z0-9]{1,10}-)?[a-zA-Z][a-zA-Z0-9]*$"
                      readOnly={!canEditContent || !pidEditable}
                    />
                  </div>
                </div>

                <div className="flex justify-end">
                  <div className="w-full space-y-1.5 sm:w-60">
                    <label className="text-sm font-medium" htmlFor="edit-difficulty">
                      难度
                    </label>
                    {!canEditContent || (managed && !isCreate && !canEditDraftMetadata) ? (
                      <Input
                        id="edit-difficulty"
                        value={difficultyOptions.find((option) => Number(option.value) === Number(pdoc.difficulty || 0))?.label || '未评定'}
                        readOnly
                      />
                    ) : (
                      <SimpleSelect
                        id="edit-difficulty"
                        name="difficulty"
                        defaultValue={String(pdoc.difficulty || (managed && isCreate ? 1 : ''))}
                        onValueChange={markDirty}
                        options={difficultyOptions.filter((option) => !managed || option.value !== '').map((option) => ({
                          value: String(option.value),
                          label: option.label,
                        }))}
                      />
                    )}
                  </div>
                </div>
              </div>

              {!isCreate && canEditTags ? (
                <div className="min-w-0">
                  <header className="px-5 py-4">
                    <h3 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
                      <Tag className="size-4 text-fg-subtle" aria-hidden="true" />
                      标签与知识导图
                    </h3>
                    <p className="mt-1 text-sm text-fg-muted">
                      {programmingTagNeedsNormalization
                        ? '旧标签只用于给出选择建议；普通保存不会改动它们，只有查看完整增删预览并确认后才会规范化。'
                        : programmingTagMode === 'unconverted'
                          ? '当前题目没有待迁移的历史知识标签；直接从导图选择并保存即可，来源标签会只读保留。'
                          : '来源标签只读保留；知识标签仅由所选节点及其带标签祖先实时派生。'}
                    </p>
                  </header>
                  <div className="space-y-5 p-5 pt-0">
                    <div className="rounded-lg bg-surface-sunken px-4 py-3">
                      <p className="text-xs font-medium text-fg-subtle">只读来源与赛事标签</p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {programmingTagState.sourceTags.length ? (
                          programmingTagState.sourceTags.map((tag) => (
                            <Badge key={tag} variant="secondary">
                              {tag}
                            </Badge>
                          ))
                        ) : (
                          <span className="text-xs text-fg-subtle">当前没有可识别的来源标签</span>
                        )}
                      </div>
                    </div>

                    {programmingTagNeedsNormalization ? (
                      <div className="grid gap-3 lg:grid-cols-3">
                        <div className="min-w-0 rounded-lg bg-surface-sunken px-4 py-3">
                          <p className="text-xs font-semibold">唯一匹配建议</p>
                          <div className="mt-2 space-y-2">
                            {programmingTagState.suggestions?.length ? (
                              programmingTagState.suggestions.map((suggestion) => (
                                <div key={`${suggestion.tag}:${suggestion.nodeId}`} className="text-xs">
                                  <Badge variant="outline">{suggestion.tag}</Badge>
                                  <p className="mt-1 break-words text-fg-subtle">{suggestion.label}</p>
                                </div>
                              ))
                            ) : (
                              <span className="text-xs text-fg-subtle">没有可唯一反推的旧标签</span>
                            )}
                          </div>
                          <p className="mt-3 text-2xs leading-5 text-fg-subtle">已填入建议，可在保存前调整。</p>
                        </div>
                        <Alert tone="warning" title="映射歧义" className="min-w-0">
                          <div className="space-y-2">
                            {programmingTagState.ambiguousTags?.length ? (
                              programmingTagState.ambiguousTags.map((entry) => (
                                <div key={entry.tag} className="text-xs">
                                  <Badge variant="outline">{entry.tag}</Badge>
                                  <p className="mt-1 break-words text-fg-subtle">{entry.candidates.join('；')}</p>
                                </div>
                              ))
                            ) : (
                              <span className="text-xs text-fg-subtle">没有同名节点歧义</span>
                            )}
                          </div>
                        </Alert>
                        <Alert tone="danger" title="无法识别的历史标签" className="min-w-0">
                          <div className="flex flex-wrap gap-1.5">
                            {programmingTagState.unknownTags?.length ? (
                              programmingTagState.unknownTags.map((tag) => (
                                <Badge key={tag} tone="danger">
                                  {tag}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-xs text-fg-subtle">没有无法识别的标签</span>
                            )}
                          </div>
                          <p className="mt-3 text-2xs leading-5 text-fg-subtle">确认规范化时，这些标签会列入删除项。</p>
                        </Alert>
                      </div>
                    ) : null}

                    <div className="grid gap-4 md:grid-cols-[minmax(12rem,0.45fr)_minmax(0,1fr)]">
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium" htmlFor="programming-knowledge-map">
                          所属知识导图
                        </label>
                        <SimpleSelect
                          id="programming-knowledge-map"
                          value={selectedKnowledgeMapId}
                          onValueChange={selectKnowledgeMap}
                          options={[
                            ...(knowledgeMaps.length > 1 ? [{ value: '', label: '请选择所属导图' }] : []),
                            ...knowledgeMaps.map((map) => ({ value: map.id, label: map.title })),
                          ]}
                          disabled={!canEditTags || tagOperationState === 'previewing' || tagOperationState === 'applying'}
                        />
                        <p className="text-xs text-fg-subtle">切换导图会清空当前节点选择，并在确认前展示完整增删差异。</p>
                      </div>
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium">算法知识点</label>
                        <MultiSelect
                          options={selectedMapMindmapOptions}
                          value={selectedMindmapNodes}
                          onChange={handleTagMindmapNodesChange}
                          getKey={mindmapNodeKey}
                          getLabel={mindmapNodeLabel}
                          getDescription={mindmapNodeDescription}
                          placeholder="按完整导图路径搜索，可多选"
                          emptyText="没有可选的带标签节点"
                          disabled={!selectedKnowledgeMapId || !canEditTags || tagOperationState === 'previewing' || tagOperationState === 'applying'}
                        />
                        <p className="text-xs text-fg-subtle">保存题目时会一起确认知识标签。</p>
                      </div>
                    </div>

                    {tagOperationError ? (
                      <Alert tone="danger">{tagOperationError}</Alert>
                    ) : null}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span aria-live="polite" className="text-xs text-fg-subtle">
                        {tagOperationState === 'saved'
                          ? '知识标签已保存'
                          : tagSelectionDirty
                            ? programmingTagNeedsNormalization
                              ? '节点选择尚未确认'
                              : '节点选择尚未保存'
                            : programmingTagNeedsNormalization
                              ? '建议选择尚未写入'
                              : programmingTagMode === 'unconverted'
                                ? '尚未设置知识标签；请先从上方选择知识点'
                                : '节点选择与服务器一致'}
                      </span>
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => void requestTagNormalizationPreview()}
                        disabled={
                          pendingImages > 0 || Boolean(uploadConflict) ||
                          !selectedMindmapNodes.length ||
                          !selectedKnowledgeMapId ||
                          tagOperationState === 'previewing' ||
                          tagOperationState === 'applying' ||
                          (!programmingTagNeedsNormalization && !tagSelectionDirty)
                        }
                      >
                        {tagOperationState === 'previewing' ? <Loader2 className="mr-1 size-3.5 animate-spin motion-reduce:animate-none" /> : null}
                        {programmingTagNeedsNormalization
                          ? '预览并规范化标签'
                          : programmingTagMode === 'unconverted'
                            ? '保存知识标签'
                            : '预览标签变更'}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}

              {managed ? (
                <div className="min-w-0">
                  <header className="px-5 py-4">
                    <h3 className="text-sm font-semibold tracking-tight">来源与归档</h3>
                    <p className="mt-1 text-sm text-fg-muted">
                      {isCreate
                        ? canAssignManagedTraining
                          ? '先选择获授权的题号命名空间，再填写对应来源和知识导图节点；PID 与系统标签仅由服务端计算。'
                          : '选择可用题号命名空间和知识导图节点；PID、系统标签与隐藏状态均由服务端固定。'
                        : managedMetadataDraft
                          ? canAssignManagedTraining || canCorrectManagedPidNamespace
                            ? '来源与系统标签已锁定；管理员可在此补挂训练或纠正题号命名空间。发布前仍由命名空间负责人或管理员审核。'
                            : '来源、题号命名空间、PID 与系统标签已锁定；发布前由命名空间负责人或管理员审核。'
                          : '来源、PID 与系统标签已锁定；该题已完成审核并发布。'}
                    </p>
                  </header>
                  {isCreate ? (
                    <div className="space-y-5 p-5">
                      {!availableSourceTemplates.length ? (
                        <Alert tone="warning">
                          当前命名空间没有启用的来源模板，请选择其它命名空间或联系管理员。
                          {data.sourceTemplateUrl ? <a href={data.sourceTemplateUrl} className="underline">管理来源模板</a> : null}
                        </Alert>
                      ) : null}
                      <div className="grid gap-4 md:grid-cols-2">
                        <div className="space-y-1.5">
                          <label className="text-sm font-medium" htmlFor="managed-pid-namespace">
                            题号命名空间
                          </label>
                          <SimpleSelect
                            id="managed-pid-namespace"
                            name="pidNamespaceId"
                            value={selectedPidNamespaceId}
                            onValueChange={(value) => {
                              setSelectedPidNamespaceId(value);
                              const nextNamespace = pidNamespaces.find((namespace) => namespace.namespaceId === value);
                              if (nextNamespace && !nextNamespace.sourceTemplates.includes(sourceTemplate)) {
                                setSourceTemplate(nextNamespace.sourceTemplates[0] || '');
                              }
                              setSelectedTrainingId('');
                              setSelectedChapterId('');
                            }}
                            options={pidNamespaces.map((namespace) => ({
                              value: namespace.namespaceId,
                              label: `${namespace.name} · ${namespace.pidPattern}`,
                            }))}
                          />
                          <p className="text-xs text-fg-subtle">自命题 P5 默认可用；其它命名空间需要单独授权，创建后不能自行更换。</p>
                        </div>
                        <div className="space-y-1.5">
                          <label className="text-sm font-medium" htmlFor="managed-template">
                            来源模板
                          </label>
                          <SimpleSelect
                            id="managed-template"
                            name="template"
                            value={sourceTemplate}
                            onValueChange={(value) => {
                              setSourceTemplate(value);
                              setSelectedTrainingId('');
                              setSelectedChapterId('');
                            }}
                            options={availableSourceTemplates.map((template) => ({ value: template.id, label: template.label }))}
                          />
                        </div>
                        {selectedTemplateDefinition?.fields.includes('year') ? (
                          <div className="space-y-1.5">
                            <label className="text-sm font-medium" htmlFor="managed-year">
                              年份
                            </label>
                            <Input
                              id="managed-year"
                              name="year"
                              type="number"
                              min={2000}
                              max={2100}
                              value={sourceYear}
                              onChange={(event) => setSourceYear(event.target.value)}
                              required
                            />
                          </div>
                        ) : null}
                        {selectedTemplateDefinition?.fields.includes('season') ? (
                          <div className="space-y-1.5">
                            <label className="text-sm font-medium" htmlFor="managed-season">
                              季度
                            </label>
                            <SimpleSelect
                              id="managed-season"
                              name="season"
                              value={sourceSeason}
                              onValueChange={setSourceSeason}
                              options={[
                                { value: 'spring', label: '春季' },
                                { value: 'summer', label: '夏季' },
                                { value: 'autumn', label: '秋季' },
                                { value: 'winter', label: '冬季' },
                              ]}
                            />
                          </div>
                        ) : null}
                        {selectedTemplateDefinition?.fields.includes('level') ? (
                          <div className="space-y-1.5">
                            <label className="text-sm font-medium" htmlFor="managed-level">
                              题目等级
                            </label>
                            <SimpleSelect
                              id="managed-level"
                              name="level"
                              value={sourceLevel}
                              onValueChange={setSourceLevel}
                              options={['L1', 'L2', 'L3'].map((value) => ({ value, label: value }))}
                            />
                          </div>
                        ) : null}
                        {selectedTemplateDefinition?.fields.includes('round') ? (
                          <div className="space-y-1.5">
                            <label className="text-sm font-medium" htmlFor="managed-round">
                              场次
                            </label>
                            <Input
                              id="managed-round"
                              name="round"
                              type="number"
                              min={1}
                              max={99}
                              value={sourceRound}
                              onChange={(event) => setSourceRound(event.target.value)}
                              required
                            />
                            <p className="text-xs text-fg-subtle">场次只进入来源元数据和训练章节，不生成标签。</p>
                          </div>
                        ) : null}
                        <ManagedProgrammingAuthorControl allowed={canAssignManagedAuthor}>
                          <div className="space-y-1.5" role="group" aria-labelledby="managed-author-label">
                            <span id="managed-author-label" className="text-sm font-medium">
                              代指定出题人（可选）
                            </span>
                            <MultiSelect<DomainUserOption>
                              value={selectedManagedAuthors}
                              onChange={handleManagedAuthorsChange}
                              loadOptions={searchManagedAuthors}
                              getKey={domainUserKey}
                              getLabel={domainUserSearchLabel}
                              renderChip={renderDomainUserChip}
                              renderOption={renderDomainUserOption}
                              name="authorUid"
                              maxItems={1}
                              placeholder="输入 UID / 用户名 / 邮箱搜索"
                              emptyText="没有找到域内用户"
                              minHeight={44}
                            />
                            <p className="text-xs text-fg-subtle">
                              不选择时默认为当前管理员；代建时只能选择当前域中的一名用户，服务端会再次校验。
                            </p>
                            {managedAuthorSearchError ? (
                              <Alert tone="danger">{managedAuthorSearchError}</Alert>
                            ) : null}
                          </div>
                        </ManagedProgrammingAuthorControl>
                      </div>

                      <div className="grid gap-4 md:grid-cols-[minmax(12rem,0.45fr)_minmax(0,1fr)]">
                        <div className="space-y-1.5">
                          <label className="text-sm font-medium" htmlFor="managed-knowledge-map">
                            所属知识导图
                          </label>
                          <SimpleSelect
                            id="managed-knowledge-map"
                            name="knowledgeMapId"
                            value={selectedKnowledgeMapId}
                            onValueChange={selectKnowledgeMap}
                            options={[
                              ...(knowledgeMaps.length > 1 ? [{ value: '', label: '请选择所属导图' }] : []),
                              ...knowledgeMaps.map((map) => ({ value: map.id, label: map.title })),
                            ]}
                          />
                          <p className="text-xs text-fg-subtle">多张公开导图时必须明确选择；切换会清空已选节点。</p>
                        </div>
                        <div className="space-y-1.5">
                          <label className="text-sm font-medium">算法知识点</label>
                          <MultiSelect
                            options={selectedMapMindmapOptions}
                            value={selectedMindmapNodes}
                            onChange={setSelectedMindmapNodes}
                            getKey={mindmapNodeKey}
                            getLabel={mindmapNodeLabel}
                            getDescription={mindmapNodeDescription}
                            name="mindmapNodeIds"
                            placeholder="从当前导图选择，可多选"
                            emptyText="当前导图没有可选的带标签节点"
                            disabled={!selectedKnowledgeMapId}
                          />
                          <p className="text-xs text-fg-subtle">服务端会同时物化每个节点路径上所有带标签的祖先。</p>
                        </div>
                      </div>

                      <ManagedProgrammingTrainingControl allowed={canAssignManagedTraining}>
                        <div className="grid gap-4 md:grid-cols-2">
                          <div className="space-y-1.5">
                            <label className="text-sm font-medium" htmlFor="managed-training">
                              待挂训练（可选）
                            </label>
                            <SimpleSelect
                              id="managed-training"
                              name="trainingId"
                              value={selectedTrainingId}
                              onValueChange={(value) => {
                                setSelectedTrainingId(value);
                                setSelectedChapterId('');
                              }}
                              options={[
                                { value: '', label: '暂不加入训练' },
                                ...eligibleTrainings.map((training) => ({ value: training.id, label: training.title })),
                              ]}
                            />
                          </div>
                          <div className="space-y-1.5">
                            <label className="text-sm font-medium" htmlFor="managed-chapter">
                              现有章节
                            </label>
                            <SimpleSelect
                              id="managed-chapter"
                              name={selectedTrainingId ? 'chapterId' : undefined}
                              value={selectedChapterId}
                              onValueChange={setSelectedChapterId}
                              disabled={!selectedTraining}
                              options={[
                                { value: '', label: selectedTraining ? '请选择章节' : '先选择训练' },
                                ...(selectedTraining?.chapters || []).map((chapter) => ({ value: String(chapter.id), label: chapter.title })),
                              ]}
                            />
                          </div>
                        </div>
                      </ManagedProgrammingTrainingControl>

                      <div className="rounded-lg bg-surface-sunken px-4 py-3">
                        <p className="text-xs font-medium text-fg-subtle">服务端将生成的来源标签</p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {sourcePreviewTags.map((tag) => (
                            <Badge key={tag} variant="secondary">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="grid gap-4 p-5 md:grid-cols-2">
                      <div className="grid gap-3 rounded-lg bg-surface-sunken px-4 py-3 sm:grid-cols-2">
                        {persistedSourceFields.map((field) => (
                          <div key={field.label}>
                            <p className="text-xs text-fg-subtle">{field.label}</p>
                            <p className="mt-1 text-sm font-medium">{field.value}</p>
                          </div>
                        ))}
                      </div>
                      {canCorrectManagedPidNamespace ? (
                        <div className="flex items-start justify-end">
                          <ManagedNamespaceCorrection
                            pdoc={{ ...pdoc, structureRevision: persistedStructureRevision }}
                            action={String(bs.urls.problems || '/p')}
                            namespaces={pidNamespaces}
                            sourceTemplates={sourceTemplates}
                          />
                        </div>
                      ) : null}
                      {canAssignManagedTraining ? (
                        <div className="md:col-span-2">
                          <ManagedProgrammingTrainingControl allowed={canAssignManagedTraining}>
                            <div className="grid gap-4 md:grid-cols-2">
                              <div className="space-y-1.5">
                                <label className="text-sm font-medium" htmlFor="managed-training-existing">
                                  待挂训练（可选）
                                </label>
                                <SimpleSelect
                                  id="managed-training-existing"
                                  name="trainingId"
                                  value={selectedTrainingId}
                                  onValueChange={(value) => {
                                    setSelectedTrainingId(value);
                                    setSelectedChapterId('');
                                    markDirty();
                                  }}
                                  options={[
                                    { value: '', label: '暂不加入训练' },
                                    ...eligibleTrainings.map((training) => ({ value: training.id, label: training.title })),
                                  ]}
                                />
                              </div>
                              <div className="space-y-1.5">
                                <label className="text-sm font-medium" htmlFor="managed-chapter-existing">
                                  现有章节
                                </label>
                                <SimpleSelect
                                  id="managed-chapter-existing"
                                  name={selectedTrainingId ? 'chapterId' : undefined}
                                  value={selectedChapterId}
                                  onValueChange={(value) => {
                                    setSelectedChapterId(value);
                                    markDirty();
                                  }}
                                  disabled={!selectedTraining}
                                  options={[
                                    { value: '', label: selectedTraining ? '请选择章节' : '先选择训练' },
                                    ...(selectedTraining?.chapters || []).map((chapter) => ({ value: String(chapter.id), label: chapter.title })),
                                  ]}
                                />
                              </div>
                            </div>
                          </ManagedProgrammingTrainingControl>
                        </div>
                      ) : canEditContent || canReviewManaged ? (
                        <ManagedProblemTrainingStatus
                          metadataStatus={pdoc.managedAuthoring?.metadataStatus}
                          pendingPlacement={pdoc.managedAuthoring?.pendingTrainingPlacement}
                          trainingOptions={trainingOptions}
                          placements={managedTrainingPlacements}
                        />
                      ) : null}
                      <div className="space-y-3 rounded-lg bg-surface-sunken px-4 py-3 md:col-span-2">
                        <div>
                          <p className="text-xs text-fg-subtle">只读来源与赛事标签</p>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {programmingTagState.sourceTags.length ? (
                              programmingTagState.sourceTags.map((tag) => (
                                <Badge key={tag} variant="secondary">
                                  {tag}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-xs text-fg-subtle">未识别到来源标签</span>
                            )}
                          </div>
                        </div>
                        <div>
                          <p className="text-xs text-fg-subtle">当前知识导图节点</p>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {selectedMindmapNodes.length ? (
                              selectedMindmapNodes.map((node) => (
                                <Badge key={node.id} variant="outline">
                                  {node.label}
                                </Badge>
                              ))
                            ) : (
                              <span className="text-xs text-fg-subtle">尚未选择知识节点</span>
                            )}
                          </div>
                          {canEditTags ? (
                            <p className="mt-2 text-2xs text-fg-subtle">知识节点请在上方“标签与知识导图”中预览并确认。</p>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              ) : null}

              <div className="min-w-0">
                <header className="px-5 py-4">
                  <h3 className="text-sm font-semibold tracking-tight">{isCreate ? '创建题目' : '题面正文'}</h3>
                  <p className="mt-1 text-sm text-fg-muted">
                    {isCreate
                      ? '创建后即可填写题面并上传数据。'
                      : canEditContent
                        ? '保存修改时会一起保存题面和基本信息。'
                        : '当前权限仅可查看题面。'}
                  </p>
                </header>
                {!isCreate ? (
                  <div className="p-5">
                    {canEditContent && (structuredExisting || convertingLegacy) ? (
                      <div className="space-y-5">
                        {convertingLegacy ? (
                          <Alert tone="warning" title="预览题面分区">
                            <p>
                              原题面保持只读；只有精确标准标题和连续 inputN/outputN 样例会自动归入区块。确认保存后不能切回自由 Markdown。
                            </p>
                            <div className="mt-4 rounded-lg bg-surface p-4">
                              <MarkdownView content={draftContent} className="max-w-prose" />
                            </div>
                            {conversionUnclassified ? (
                              <div className="mt-4 space-y-2">
                                <label className="text-sm font-medium" htmlFor="statement-unclassified">
                                  未归类内容（保存转换前必须清零）
                                </label>
                                <Textarea
                                  id="statement-unclassified"
                                  value={conversionUnclassified}
                                  className="min-h-20 font-mono text-xs"
                                  rows={8}
                                  onChange={(event) => {
                                    setConversionUnclassified(event.target.value);
                                    markDirty();
                                  }}
                                />
                                <p className="text-xs text-fg-subtle">
                                  先把需要保留的文字复制到下方明确区块；仅在确认无需保留时删除这里的内容。
                                </p>
                              </div>
                            ) : (
                              <p className="mt-3 text-sm text-success-fg">没有未归类内容，可以检查分区后确认转换。</p>
                            )}
                            {data.legacyStatementConversionRequired !== true ? (
                              <Button type="button" variant="ghost" className="mt-3" onClick={() => setConvertingLegacy(false)}>
                                取消转换，继续自由 Markdown 勘误
                              </Button>
                            ) : null}
                          </Alert>
                        ) : null}
                        <ProgrammingStatementEditor
                          value={programmingStatement}
                          onChange={handleProgrammingStatementChange}
                          pasteUpload={pasteUpload}
                          problemUrl={problemUrl}
                          limitsPreview={statementLimitsPreview}
                          antiAiMarkers={antiAiMarkers}
                          onAntiAiMarkersChange={handleAntiAiMarkersChange}
                        />
                      </div>
                    ) : canEditContent ? (
                      <div className="space-y-4">
                        {legacyStatementPreview ? (
                          <Alert
                            tone="neutral"
                            title="Markdown 题面"
                            action={(
                              <Button
                                type="button"
                                variant="secondary"
                                onClick={() => {
                                  if (antiAiMarkers.length) {
                                    setSaveError('请先删除旧题面中的防 AI 标记，再转换为结构化题面。');
                                    return;
                                  }
                                  setConvertingLegacy(true);
                                }}
                              >
                                转为结构化题面
                              </Button>
                            )}
                          >
                            可以直接编辑。如需按描述、输入、输出和样例分区，可选择转换。
                          </Alert>
                        ) : null}
                        <MarkdownEditor
                          name="content"
                          value={draftContent}
                          onChange={handleDraftContentChange}
                          minHeight={440}
                          pasteUpload={pasteUpload}
                          previewFileUrl={previewFileUrl}
                          antiAiPath="content"
                          antiAiMarkers={antiAiMarkers}
                          onAntiAiMarkersChange={handleAntiAiMarkersChange}
                        />
                      </div>
                    ) : (
                      <MarkdownView content={draftContent} className="max-w-prose" />
                    )}
                  </div>
                ) : null}
              </div>

              {!isCreate && canEditContent ? (
                <div className="min-w-0">
                  <header className="px-5 py-4">
                    <h3 className="text-sm font-semibold tracking-tight">可见性</h3>
                    <p className="mt-1 text-sm text-fg-muted">
                      {managed
                        ? managedMetadataDraft
                          ? '托管草稿保持隐藏；命名空间负责人或管理员从审核队列确认元数据并发布。'
                          : '该题已完成审核；有发布权限时可以直接调整可见性，不必再走审核队列。'
                        : '发布与维护权限沿用现有模型。'}
                    </p>
                  </header>
                  <div className="grid gap-4 p-5 sm:grid-cols-2">
                    {canToggleVisibility ? <input type="hidden" name="hidden" value={hiddenValue ? 'true' : 'false'} /> : null}
                    {!isCreate && canPublish ? <input type="hidden" name="lockHidden" value={lockHiddenValue ? 'true' : 'false'} /> : null}
                    <label className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg bg-surface-sunken px-3 py-2">
                      <Switch checked={hiddenValue} disabled={!canToggleVisibility} onCheckedChange={setHiddenValue} aria-label="隐藏题目" />
                      <span className="flex min-w-0 items-center gap-1.5 text-sm">
                        {hiddenValue ? <EyeOff className="size-3.5 shrink-0" /> : <Eye className="size-3.5 shrink-0" />}
                        <span className="min-w-0">隐藏题目</span>
                      </span>
                    </label>
                    <label className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg bg-surface-sunken px-3 py-2">
                      <Switch
                        checked={lockHiddenValue}
                        disabled={managed && !canPublish}
                        onCheckedChange={setLockHiddenValue}
                        aria-label="锁定隐藏"
                      />
                      <span className="flex min-w-0 items-center gap-1.5 text-sm">
                        <Lock className="size-3.5 shrink-0" />
                        <span className="min-w-0">锁定隐藏（比赛结束后不自动公开）</span>
                      </span>
                    </label>
                  </div>
                </div>
              ) : null}
              </div>
            </Panel>

            {canEditContent ? (
              <footer className="flex flex-col gap-3 border-t border-line pt-5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">{status}</div>
                <Button variant="primary" type="submit" className="w-full sm:w-auto" disabled={saveDisabled}>
                  {saveState === 'saving' ? (
                    <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
                  ) : isCreate ? (
                    <ArrowRight className="size-4" />
                  ) : (
                    <Save className="size-4" />
                  )}
                  {isCreate ? '创建并进入工作区' : '保存修改'}
                </Button>
              </footer>
            ) : null}
          </form>
            {!isCreate && (canDelete || canArchive) ? (
              <Panel flush title="危险操作">
                <div className="divide-y divide-line-subtle">
                  {canDelete ? (
                    <form
                      method="post"
                      className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const form = event.currentTarget;
                        void (async () => {
                          const confirmed = await confirmDialog('删除将同时移除题目文件、提交记录和讨论。', {
                            title: '确认永久删除？',
                            confirmLabel: '确认删除',
                            destructive: true,
                          });
                          if (!confirmed) return;
                          navigationGuard.allowNavigation();
                          form.submit();
                        })();
                      }}
                    >
                      <input type="hidden" name="operation" value="delete" />
                      <p className="min-w-0 text-sm text-fg-muted">删除将同时移除题目文件、提交记录和讨论。</p>
                      <Button type="submit" variant="danger-soft" size="sm" className="shrink-0">
                        <Trash2 className="mr-1 size-3.5" />
                        删除题目
                      </Button>
                    </form>
                  ) : null}
                  {canArchive ? (
                    <form
                      method="post"
                      action={String(bs.urls.problems || '/p')}
                      className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                      onSubmit={(event) => {
                        void confirmFormSubmit(
                          event,
                          `归档题目「${pdoc.title || pid}」？归档后将强制隐藏。`,
                          { destructive: true },
                        );
                      }}
                    >
                      <input type="hidden" name="operation" value="archive" />
                      <input type="hidden" name="pid" value={String(pdoc.docId)} />
                      <input type="hidden" name="reason" value="Archived from problem editor" />
                      <p className="min-w-0 text-sm text-fg-muted">归档后强制隐藏。可从题库归档列表继续查看。</p>
                      <Button type="submit" variant="secondary" size="sm" className="shrink-0">
                        <Archive className="mr-1 size-3.5" />
                        归档
                      </Button>
                    </form>
                  ) : null}
                </div>
              </Panel>
            ) : null}
        </div>
      )}
      <Dialog
        open={Boolean(tagPreview)}
        onOpenChange={(open) => {
          if (tagOperationState === 'applying') return;
          if (!open) setTagPreview(null);
        }}
      >
        <DialogContent size="xl">
          <DialogHeader>
            <DialogTitle>
              {tagPreview?.saveProblem ? '保存题目和知识标签' : programmingTagNeedsNormalization
                ? '确认历史标签变更'
                : programmingTagMode === 'unconverted'
                  ? '确认保存知识标签'
                  : '确认知识标签变更'}
            </DialogTitle>
          </DialogHeader>
          {tagPreview ? (
            <DialogBody className="space-y-5">
              <p className="text-sm leading-6 text-fg-muted">
                {tagPreview.saveProblem ? '确认后先更新知识标签，再保存本页的题目修改。' : '请核对所选知识点和标签变化。'}
              </p>
              <div className="grid gap-3 rounded-lg border border-line bg-surface-sunken px-4 py-3 text-sm sm:grid-cols-[1fr_auto_1fr] sm:items-center">
                <div>
                  <p className="text-xs text-fg-subtle">当前所属导图</p>
                  <p className="mt-1 font-medium">
                    {knowledgeMaps.find((map) => map.id === persistedKnowledgeMapId)?.title || programmingTagState.knowledgeMapTitle || '未设置'}
                  </p>
                </div>
                <ArrowRight className="size-4 text-fg-subtle" aria-hidden="true" />
                <div>
                  <p className="text-xs text-fg-subtle">确认后所属导图</p>
                  <p className="mt-1 font-medium">{tagPreview.knowledgeMapTitle}</p>
                </div>
              </div>
              <div className="grid gap-3 md:grid-cols-3">
                {[
                  { label: '保留', tags: tagPreview.retainedTags, tone: 'border-line' },
                  { label: '新增', tags: tagPreview.addedTags, tone: 'border-success-line bg-success-soft' },
                  { label: '删除', tags: tagPreview.removedTags, tone: 'border-line' },
                ].map((group) => (
                  <div key={group.label} className={`rounded-lg border px-4 py-3 ${group.tone}`}>
                    <p className="text-xs font-semibold">{group.label}</p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {group.tags.length ? (
                        group.tags.map((tag, index) => (
                          <Badge key={`${group.label}:${tag}:${index}`} tone={group.label === '删除' ? 'danger' : 'neutral'}>
                            {tag}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-xs text-fg-subtle">无</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              {tagPreview.removedTags.length ? (
                <Alert tone="danger">
                  确认后将移除上方列出的标签。
                </Alert>
              ) : null}
            </DialogBody>
          ) : null}
          {tagPreview ? (
            <DialogFooter>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={tagOperationState === 'applying'}
                  onClick={() => {
                    setTagPreview(null);
                  }}
                >
                  取消
                </Button>
                <Button variant="primary" type="button" disabled={tagOperationState === 'applying'} onClick={confirmTagNormalization}>
                  {tagOperationState === 'applying' ? <Loader2 className="mr-1 size-4 animate-spin motion-reduce:animate-none" /> : null}
                  {tagPreview.saveProblem ? '确认并保存全部修改' : '确认并保存标签'}
                </Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>
      {statementGuard.dialog}
      {statementAttachmentGuard.dialog}
      {navigationGuard.guardDialog}
      </ProblemEditorWorkspace>
    </Page>
  );
}
