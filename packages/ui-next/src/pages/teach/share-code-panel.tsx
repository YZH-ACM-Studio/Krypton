import {
  detectTeachCollaboratorPreset,
  isRecord,
  isTeachCollaboratorCapability,
  isTeachCollaboratorPreset,
  isTeachShareCodeMode,
  isTeachShareCodeStatus,
  normalizeTeachShareCode,
  TEACH_COLLABORATOR_CAPABILITIES,
  TEACH_COLLABORATOR_PRESETS,
  type TeachCollaboratorCapability,
  type TeachCollaboratorPreset,
  type TeachShareCodeMode,
  type TeachShareCodeStatus,
  type TeachType,
} from '@hydrooj/common';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  Plus,
  Users,
  XCircle,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  confirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { getJson, postJson, teachApi } from './api';
import {
  TEACH_COLLAB_CAPABILITY_LABELS,
  TEACH_COLLAB_PRESET_LABELS,
} from './teach-collab-panel';

type EffectiveStatus = 'active' | 'revoked' | 'expired' | 'exhausted';
type ListFilter = 'all' | 'active' | 'inactive';
type ExpiryPreset = '24h' | '7d' | '30d' | 'never';

interface ShareCodeClaimItem {
  claimedBy: number;
  claimedByName: string;
  claimedAt: string;
  resultDocId?: string;
  grantedPids?: number[];
}

interface ShareCodeCollabConfig {
  preset: TeachCollaboratorPreset;
  capabilities: TeachCollaboratorCapability[];
  syncProblemVerify: boolean;
}

interface ShareCodeItem {
  _id: string;
  mode: TeachShareCodeMode;
  hint: string;
  status: TeachShareCodeStatus;
  effectiveStatus: EffectiveStatus;
  maxUses: number;
  usedCount: number;
  expiresAt: string | null;
  note: string;
  grantOwnHiddenPids: number[];
  collabConfig: ShareCodeCollabConfig | null;
  createdBy: number;
  createdByName: string;
  createdAt: string;
  revokedBy: number | null;
  revokedByName: string | null;
  revokedAt: string | null;
  canRevoke: boolean;
  canReveal: boolean;
  legacyDigestOnly: boolean;
  claims: ShareCodeClaimItem[];
}

interface OwnHiddenProblemItem {
  docId: number;
  pid: string;
  title: string;
}

interface UnshareableHiddenProblemItem {
  docId: number;
  pid: string;
  title: string;
  reason: 'managed' | 'other_owner' | 'archived';
  ownerName: string;
}

interface ShareCodesListData {
  canGenerateCopy: boolean;
  canGenerateCollaborate: boolean;
  grantableCapabilities: TeachCollaboratorCapability[];
  canGrantSyncProblemVerify: boolean;
  ownGrantableHiddenProblems: OwnHiddenProblemItem[];
  unshareableHiddenProblems: UnshareableHiddenProblemItem[];
  codes: ShareCodeItem[];
}

interface ShareCodeReveal {
  id: string;
  code: string;
  url: string;
  manual: boolean;
}

const LOAD_FAILED = '分享码列表加载失败。';
const CREATE_FAILED = '生成分享码失败。';
const REVEAL_FAILED = '无法重新复制分享码，请检查分享码状态和当前权限。';
const REVOKE_FAILED = '撤销分享码失败。';

const EXPIRY_OPTIONS: ReadonlyArray<{ value: ExpiryPreset; label: string }> = [
  { value: '24h', label: '24 小时有效' },
  { value: '7d', label: '7 天有效' },
  { value: '30d', label: '30 天有效' },
  { value: 'never', label: '长期有效（手动撤销）' },
];

const UNSHAREABLE_REASON_LABEL: Readonly<Record<'managed' | 'other_owner' | 'archived', string>> = {
  managed: '托管隐藏题',
  other_owner: '他人隐藏题',
  archived: '已归档',
};

const NAMED_PRESETS = ['viewer', 'verifier', 'ta', 'manager'] as const;

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') throw new TypeError(`share_code_invalid:${key}`);
  return value;
}

function readOptionalStringOrNull(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new TypeError(`share_code_invalid:${key}`);
  return value;
}

function readInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`share_code_invalid:${key}`);
  }
  return value;
}

function readOptionalIntegerOrNull(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`share_code_invalid:${key}`);
  }
  return value;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') throw new TypeError(`share_code_invalid:${key}`);
  return value;
}

function readIntArray(raw: unknown, key: string): number[] {
  if (!Array.isArray(raw)) throw new TypeError(`share_code_invalid:${key}`);
  return raw.map((item) => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item)) {
      throw new TypeError(`share_code_invalid:${key}`);
    }
    return item;
  });
}

function readCapabilities(raw: unknown, key: string): TeachCollaboratorCapability[] {
  if (!Array.isArray(raw)) throw new TypeError(`share_code_invalid:${key}`);
  return raw.map((item) => {
    if (!isTeachCollaboratorCapability(item)) throw new TypeError(`share_code_invalid:${key}`);
    return item;
  });
}

function parseEffectiveStatus(raw: unknown): EffectiveStatus {
  if (raw === 'active' || raw === 'revoked' || raw === 'expired' || raw === 'exhausted') return raw;
  throw new TypeError('share_code_invalid:effectiveStatus');
}

function parseCollabConfig(raw: unknown): ShareCodeCollabConfig | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) throw new TypeError('share_code_invalid:collabConfig');
  if (!isTeachCollaboratorPreset(raw.preset)) throw new TypeError('share_code_invalid:collabConfig.preset');
  return {
    preset: raw.preset,
    capabilities: readCapabilities(raw.capabilities, 'collabConfig.capabilities'),
    syncProblemVerify: readBoolean(raw, 'syncProblemVerify'),
  };
}

function parseCodeItem(raw: unknown): ShareCodeItem {
  if (!isRecord(raw)) throw new TypeError('share_code_invalid:item');
  if (!isTeachShareCodeMode(raw.mode)) throw new TypeError('share_code_invalid:mode');
  if (!isTeachShareCodeStatus(raw.status)) throw new TypeError('share_code_invalid:status');
  const rawClaims = Array.isArray(raw.claims) ? raw.claims : [];
  const claims: ShareCodeClaimItem[] = rawClaims.map((entry) => {
    if (!isRecord(entry)) throw new TypeError('share_code_invalid:claim');
    const resultDocId = typeof entry.resultDocId === 'string' ? entry.resultDocId : undefined;
    const grantedPids = Array.isArray(entry.grantedPids) ? readIntArray(entry.grantedPids, 'claim.grantedPids') : undefined;
    return {
      claimedBy: readInteger(entry, 'claimedBy'),
      claimedByName: readString(entry, 'claimedByName'),
      claimedAt: readString(entry, 'claimedAt'),
      ...(resultDocId ? { resultDocId } : {}),
      ...(grantedPids ? { grantedPids } : {}),
    };
  });

  return {
    _id: readString(raw, '_id'),
    mode: raw.mode,
    hint: readString(raw, 'hint'),
    status: raw.status,
    effectiveStatus: parseEffectiveStatus(raw.effectiveStatus),
    maxUses: readInteger(raw, 'maxUses'),
    usedCount: readInteger(raw, 'usedCount'),
    expiresAt: readOptionalStringOrNull(raw, 'expiresAt'),
    note: typeof raw.note === 'string' ? raw.note : '',
    grantOwnHiddenPids: Array.isArray(raw.grantOwnHiddenPids) ? readIntArray(raw.grantOwnHiddenPids, 'grantOwnHiddenPids') : [],
    collabConfig: parseCollabConfig(raw.collabConfig),
    createdBy: readInteger(raw, 'createdBy'),
    createdByName: readString(raw, 'createdByName'),
    createdAt: readString(raw, 'createdAt'),
    revokedBy: readOptionalIntegerOrNull(raw, 'revokedBy'),
    revokedByName: readOptionalStringOrNull(raw, 'revokedByName'),
    revokedAt: readOptionalStringOrNull(raw, 'revokedAt'),
    canRevoke: readBoolean(raw, 'canRevoke'),
    canReveal: readBoolean(raw, 'canReveal'),
    legacyDigestOnly: readBoolean(raw, 'legacyDigestOnly'),
    claims,
  };
}

function parseShareCodesList(raw: unknown): ShareCodesListData {
  if (!isRecord(raw) || !Array.isArray(raw.codes)) throw new TypeError('share_code_list_invalid');
  const ownRaw = Array.isArray(raw.ownGrantableHiddenProblems) ? raw.ownGrantableHiddenProblems : [];
  const unshareableRaw = Array.isArray(raw.unshareableHiddenProblems) ? raw.unshareableHiddenProblems : [];

  return {
    canGenerateCopy: readBoolean(raw, 'canGenerateCopy'),
    canGenerateCollaborate: readBoolean(raw, 'canGenerateCollaborate'),
    grantableCapabilities: readCapabilities(raw.grantableCapabilities ?? [], 'grantableCapabilities'),
    canGrantSyncProblemVerify: readBoolean(raw, 'canGrantSyncProblemVerify'),
    ownGrantableHiddenProblems: ownRaw.map((entry) => {
      if (!isRecord(entry)) throw new TypeError('share_code_list_invalid:own');
      return {
        docId: readInteger(entry, 'docId'),
        pid: readString(entry, 'pid'),
        title: readString(entry, 'title'),
      };
    }),
    unshareableHiddenProblems: unshareableRaw.map((entry) => {
      if (!isRecord(entry)) throw new TypeError('share_code_list_invalid:unshareable');
      const reason = entry.reason;
      if (reason !== 'managed' && reason !== 'other_owner' && reason !== 'archived') {
        throw new TypeError('share_code_list_invalid:reason');
      }
      return {
        docId: readInteger(entry, 'docId'),
        pid: readString(entry, 'pid'),
        title: readString(entry, 'title'),
        reason,
        ownerName: readString(entry, 'ownerName'),
      };
    }),
    codes: raw.codes.map((item) => parseCodeItem(item)),
  };
}

function parseReveal(raw: Record<string, unknown>, codeId: string, manual: boolean): ShareCodeReveal {
  const code = readString(raw, 'code');
  const path = readString(raw, 'sharePath');
  if (normalizeTeachShareCode(code) !== code || path !== `/teach/share/${code}`) {
    throw new TypeError('share_code_reveal_invalid');
  }
  return { id: codeId, code, url: `${window.location.origin}${domainPath(path)}`, manual };
}

function formatDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function computeExpiresAtIso(preset: ExpiryPreset): string | null {
  if (preset === 'never') return null;
  const hours = preset === '24h' ? 24 : preset === '7d' ? 24 * 7 : 24 * 30;
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function statusBadgeMeta(status: EffectiveStatus): { label: string; tone: 'success' | 'neutral' | 'warning' } {
  if (status === 'active') return { label: '有效', tone: 'success' };
  if (status === 'revoked') return { label: '已撤销', tone: 'neutral' };
  if (status === 'expired') return { label: '已过期', tone: 'warning' };
  return { label: '已用尽', tone: 'neutral' };
}

function isExpiryPreset(value: string): value is ExpiryPreset {
  return value === '24h' || value === '7d' || value === '30d' || value === 'never';
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof TypeError) return fallback;
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

export interface ShareCodePanelProps {
  type: TeachType;
  id: string;
  canGenerateCopy: boolean;
  canGenerateCollaborate: boolean;
}

export function ShareCodePanel({
  type,
  id,
  canGenerateCopy,
  canGenerateCollaborate,
}: ShareCodePanelProps): ReactElement {
  const canAccessPanel = canGenerateCopy || canGenerateCollaborate;
  const [data, setData] = useState<ShareCodesListData | null>(null);
  const [loading, setLoading] = useState(canAccessPanel);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ListFilter>('all');
  const [expandedClaims, setExpandedClaims] = useState<ReadonlySet<string>>(() => new Set());
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // Create dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [mode, setMode] = useState<TeachShareCodeMode>(canGenerateCopy ? 'copy' : 'collaborate');
  const [limitKind, setLimitKind] = useState<'single' | 'limited'>('single');
  const [maxUsesText, setMaxUsesText] = useState('5');
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('7d');
  const [note, setNote] = useState('');
  const [grantOwnHidden, setGrantOwnHidden] = useState(false);
  const [collabPreset, setCollabPreset] = useState<TeachCollaboratorPreset>('viewer');
  const [collabCaps, setCollabCaps] = useState<TeachCollaboratorCapability[]>([...TEACH_COLLABORATOR_PRESETS.viewer]);
  const [collabSyncVerify, setCollabSyncVerify] = useState(false);
  const [advancedCapsOpen, setAdvancedCapsOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [reveal, setReveal] = useState<ShareCodeReveal | null>(null);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'code' | 'link' | null>(null);

  const load = useCallback(async () => {
    if (!canAccessPanel || !id) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const raw = await getJson(teachApi.shareCodes(type, id), LOAD_FAILED);
      setData(parseShareCodesList(raw));
    } catch (error) {
      setData(null);
      setLoadError(errorMessage(error, LOAD_FAILED));
    } finally {
      setLoading(false);
    }
  }, [canAccessPanel, id, type]);

  useEffect(() => {
    void load();
  }, [load]);

  const grantableSet = useMemo(
    () => new Set<TeachCollaboratorCapability>(data?.grantableCapabilities ?? []),
    [data],
  );

  const allowCopy = data ? data.canGenerateCopy : canGenerateCopy;
  const allowCollab = data ? data.canGenerateCollaborate : canGenerateCollaborate;

  const firstAllowedPreset = useMemo(() => {
    for (const presetName of NAMED_PRESETS) {
      const caps = TEACH_COLLABORATOR_PRESETS[presetName];
      if (caps.every((cap) => grantableSet.has(cap))) return presetName;
    }
    return null;
  }, [grantableSet]);

  const openCreateDialog = () => {
    const initialMode: TeachShareCodeMode = allowCopy ? 'copy' : 'collaborate';
    setMode(initialMode);
    setLimitKind('single');
    setMaxUsesText('5');
    setExpiryPreset('7d');
    setNote('');
    setGrantOwnHidden(false);
    if (firstAllowedPreset) {
      setCollabPreset(firstAllowedPreset);
      setCollabCaps([...TEACH_COLLABORATOR_PRESETS[firstAllowedPreset]]);
    } else {
      const fallbackCaps = TEACH_COLLABORATOR_CAPABILITIES.filter((cap) => cap === 'view_set' || (cap !== 'export_student_papers' && grantableSet.has(cap)));
      setCollabPreset(fallbackCaps.includes('view_set') ? detectTeachCollaboratorPreset(fallbackCaps) : 'custom');
      setCollabCaps(fallbackCaps.includes('view_set') ? fallbackCaps : ['view_set']);
    }
    setCollabSyncVerify(false);
    setAdvancedCapsOpen(false);
    setCreateError(null);
    setCreateOpen(true);
  };

  const handleSelectPreset = (presetName: (typeof NAMED_PRESETS)[number]) => {
    const caps = TEACH_COLLABORATOR_PRESETS[presetName];
    if (!caps.every((cap) => grantableSet.has(cap)) || createBusy) return;
    setCollabPreset(presetName);
    setCollabCaps([...caps]);
    if (!caps.includes('verify_set')) setCollabSyncVerify(false);
    setCreateError(null);
  };

  const handleToggleCap = (cap: TeachCollaboratorCapability) => {
    if (cap === 'view_set' || !grantableSet.has(cap) || createBusy) return;
    setCollabCaps((current) => {
      const exists = current.includes(cap);
      const next = exists ? current.filter((item) => item !== cap) : [...current, cap];
      const ordered = TEACH_COLLABORATOR_CAPABILITIES.filter((item) => next.includes(item));
      setCollabPreset(detectTeachCollaboratorPreset(ordered));
      if (!ordered.includes('verify_set')) setCollabSyncVerify(false);
      return ordered;
    });
    setCreateError(null);
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createBusy) return;
    const maxUses = limitKind === 'single' ? 1 : Number(maxUsesText.trim());
    if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
      setCreateError('可使用次数须为 1 到 1000 的整数。');
      return;
    }
    const payload: Record<string, unknown> = {
      mode,
      maxUses,
      expiresAt: computeExpiresAtIso(expiryPreset),
      note: note.trim(),
    };
    if (mode === 'copy') {
      const ownIds = (data?.ownGrantableHiddenProblems ?? []).map((item) => item.docId);
      if (grantOwnHidden && ownIds.length > 0) {
        payload.grantOwnHidden = true;
        payload.expectedOwnDocIds = ownIds;
      } else {
        payload.grantOwnHidden = false;
      }
    } else {
      const canSync = collabCaps.includes('verify_set') && (data?.canGrantSyncProblemVerify ?? false);
      payload.collabConfig = {
        preset: collabPreset,
        capabilities: collabCaps,
        syncProblemVerify: canSync && collabSyncVerify,
      };
    }

    setCreateBusy(true);
    setCreateError(null);
    try {
      const raw = await postJson(teachApi.shareCodes(type, id), payload, CREATE_FAILED);
      const created = parseReveal(raw, parseCodeItem(raw.item)._id, false);
      setCreateOpen(false);
      setCopiedField(null);
      setReveal(created);
      await load();
    } catch (error) {
      setCreateError(errorMessage(error, CREATE_FAILED));
    } finally {
      setCreateBusy(false);
    }
  };

  const handleRevoke = async (item: ShareCodeItem) => {
    if (revokingId !== null) return;
    const confirmed = await confirmDialog(
      '撤销后该分享码将立即失效，不可再领取。已复制的独立草稿、已定向授权的隐藏题和已加入的协作者不受影响。',
      {
        title: `撤销分享码（···${item.hint}）？`,
        confirmLabel: '确认撤销',
        destructive: true,
      },
    );
    if (!confirmed) return;
    setRevokingId(item._id);
    try {
      await postJson(teachApi.shareCodeRevoke(type, id, item._id), {}, REVOKE_FAILED);
      toast.success('已撤销分享码');
      await load();
    } catch (error) {
      toast.error(errorMessage(error, REVOKE_FAILED));
    } finally {
      setRevokingId(null);
    }
  };

  const toggleClaims = (codeId: string) => {
    setExpandedClaims((current) => {
      const next = new Set(current);
      if (next.has(codeId)) next.delete(codeId);
      else next.add(codeId);
      return next;
    });
  };

  const copyShareCode = async (codeId: string, field: 'code' | 'link') => {
    if (copyingId !== null || revokingId === codeId) return;
    setCopyingId(codeId);
    setCopiedField(null);
    try {
      const raw = await postJson(teachApi.shareCodeReveal(type, id, codeId), {}, REVEAL_FAILED);
      const current = parseReveal(raw, codeId, true);
      try {
        await navigator.clipboard.writeText(field === 'code' ? current.code : current.url);
      } catch {
        setReveal(current);
        return;
      }
      setCopiedField(field);
      toast.success(field === 'code' ? '已复制分享码' : '已复制分享链接');
    } catch (error) {
      setReveal(null);
      toast.error(errorMessage(error, REVEAL_FAILED));
      await load();
    } finally {
      setCopyingId(null);
    }
  };

  const visibleCodes = useMemo(() => {
    const all = data?.codes ?? [];
    if (filter === 'active') return all.filter((item) => item.effectiveStatus === 'active');
    if (filter === 'inactive') return all.filter((item) => item.effectiveStatus !== 'active');
    return all;
  }, [data, filter]);

  return (
    <Panel
      title={(
        <span className="inline-flex items-center gap-1.5">
          <KeyRound className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span>手动分享码（推荐）</span>
        </span>
      )}
      description="可邀请老师或助教加入协作，也可让对方复制一份独立草稿。创建者可在有效期内重新复制分享码和链接。"
      actions={canAccessPanel && (allowCopy || allowCollab) ? (
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={loading}
          onClick={openCreateDialog}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          生成分享码
        </Button>
      ) : null}
    >
      {!canAccessPanel ? (
        <p className="text-xs text-fg-subtle">只有题目集所有者或具备相应管理权限的协作者可生成和管理分享码。</p>
      ) : loading && data === null ? (
        <Skeleton className="h-16 w-full" />
      ) : loadError !== null && data === null ? (
        <div className="flex flex-col items-start gap-3">
          <Alert tone="danger">{loadError}</Alert>
          <Button type="button" size="sm" variant="secondary" onClick={() => { void load(); }}>重试</Button>
        </div>
      ) : data !== null ? (
        <div className="flex flex-col gap-3">
          {loadError ? <Alert tone="danger">{loadError}</Alert> : null}
          {data.codes.length > 0 ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <MiniTabs
                  aria-label="分享码状态筛选"
                  size="sm"
                  value={filter}
                  onValueChange={(next) => setFilter(next)}
                  items={[
                    { value: 'all', label: `全部 (${data.codes.length})` },
                    {
                      value: 'active',
                      label: `有效 (${data.codes.filter((item) => item.effectiveStatus === 'active').length})`,
                    },
                    {
                      value: 'inactive',
                      label: `已失效 (${data.codes.filter((item) => item.effectiveStatus !== 'active').length})`,
                    },
                  ]}
                />
              </div>
              {visibleCodes.length === 0 ? (
                <p className="py-3 text-xs text-fg-subtle">当前筛选下没有分享码。</p>
              ) : (
                <ul className="divide-y divide-line-subtle rounded-md border border-line-subtle">
                  {visibleCodes.map((item) => {
                    const statusBadge = statusBadgeMeta(item.effectiveStatus);
                    const claimsOpen = expandedClaims.has(item._id);
                    return (
                      <li key={item._id} className="flex flex-col gap-2 px-3.5 py-3">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="soft" tone={item.mode === 'copy' ? 'info' : 'brand'} size="sm">
                                {item.mode === 'copy' ? '复制草稿' : '邀请协作'}
                              </Badge>
                              <code className="rounded-sm bg-surface-sunken px-1.5 py-0.5 font-mono text-xs text-fg">
                                {`···${item.hint}`}
                              </code>
                              <Badge variant="soft" tone={statusBadge.tone} size="sm">
                                {statusBadge.label}
                              </Badge>
                              <span className="text-xs tabular text-fg-muted">
                                {`已用 ${item.usedCount} / ${item.maxUses}`}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
                              <span>{`创建者：${item.createdByName} · ${formatDateTime(item.createdAt)}`}</span>
                              <span>{item.expiresAt ? `有效期至 ${formatDateTime(item.expiresAt)}` : '长期有效'}</span>
                              {item.revokedAt ? (
                                <span>{`由 ${item.revokedByName ?? '管理员'} 撤销于 ${formatDateTime(item.revokedAt)}`}</span>
                              ) : null}
                            </div>
                            {item.note ? <p className="text-xs text-fg-muted">{`备注：${item.note}`}</p> : null}
                            {item.legacyDigestOnly && item.effectiveStatus === 'active' ? (
                              <p className="text-xs text-fg-subtle">旧分享码仅保存了摘要，无法重新复制。已保存的原码仍可领取。</p>
                            ) : null}
                            {item.mode === 'copy' && item.grantOwnHiddenPids.length > 0 ? (
                              <p className="text-xs text-fg-muted">
                                {`随码定向授权 ${item.grantOwnHiddenPids.length} 道本人隐藏题（不入学校题库、禁止二次分享）`}
                              </p>
                            ) : null}
                            {item.mode === 'collaborate' && item.collabConfig ? (
                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                <Badge variant="outline" size="sm">
                                  {TEACH_COLLAB_PRESET_LABELS[item.collabConfig.preset]}
                                </Badge>
                                {item.collabConfig.syncProblemVerify ? (
                                  <Badge variant="soft" tone="info" size="sm">同步赛内验题</Badge>
                                ) : null}
                                <span className="text-xs text-fg-subtle">
                                  {item.collabConfig.capabilities
                                    .map((cap) => TEACH_COLLAB_CAPABILITY_LABELS[cap])
                                    .join('、')}
                                </span>
                              </div>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {item.canReveal && !item.legacyDigestOnly && item.effectiveStatus === 'active' ? (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  disabled={copyingId !== null || revokingId === item._id}
                                  onClick={() => { void copyShareCode(item._id, 'code'); }}
                                >
                                  <Copy className="size-3.5" aria-hidden="true" />
                                  复制分享码
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  disabled={copyingId !== null || revokingId === item._id}
                                  onClick={() => { void copyShareCode(item._id, 'link'); }}
                                >
                                  <Link2 className="size-3.5" aria-hidden="true" />
                                  复制链接
                                </Button>
                              </>
                            ) : null}
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => toggleClaims(item._id)}
                            >
                              {claimsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                              {`领取记录 (${item.claims.length})`}
                            </Button>
                            {item.canRevoke ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="danger-soft"
                                disabled={revokingId === item._id || copyingId === item._id}
                                onClick={() => { void handleRevoke(item); }}
                              >
                                <XCircle className="size-3.5" aria-hidden="true" />
                                撤销
                              </Button>
                            ) : null}
                          </div>
                        </div>
                        {claimsOpen ? (
                          <div className="rounded-md bg-surface-sunken/60 px-3 py-2 text-xs">
                            {item.claims.length === 0 ? (
                              <p className="text-fg-subtle">暂无领取记录。</p>
                            ) : (
                              <ul className="divide-y divide-line-subtle">
                                {item.claims.map((claim, index) => (
                                  <li key={`${claim.claimedBy}:${claim.claimedAt}:${index}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                                    <span className="font-medium text-fg">{claim.claimedByName}</span>
                                    <span className="text-fg-subtle">
                                      {formatDateTime(claim.claimedAt)}
                                      {claim.grantedPids && claim.grantedPids.length > 0
                                        ? ` · 定向授权 ${claim.grantedPids.length} 道隐藏题`
                                        : ''}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          ) : (
            <EmptyState
              compact
              icon={<KeyRound />}
              title="还没有生成分享码"
              description="生成分享码后，对方可先只读预览再确认复制草稿或加入协作。"
            />
          )}
        </div>
      ) : null}

      <Dialog open={createOpen} onOpenChange={(open) => { if (!createBusy) setCreateOpen(open); }}>
        <DialogContent size="md">
          <form onSubmit={(event) => { void handleCreateSubmit(event); }}>
            <DialogHeader>
              <DialogTitle>生成题目集分享码</DialogTitle>
              <DialogDescription>
                创建者保有相应权限时，可在有效期内重新复制分享码和链接。撤销后不影响已领取的结果。
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              {createError ? <Alert tone="danger">{createError}</Alert> : null}

              <div className="space-y-2">
                <p className="text-xs font-medium text-fg">分享模式</p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={!allowCopy || createBusy}
                    onClick={() => setMode('copy')}
                    className={cn(
                      'h-auto w-full flex-col items-start justify-start gap-1 whitespace-normal rounded-md border px-3 py-2.5 text-left font-normal transition-colors',
                      mode === 'copy'
                        ? 'border-brand bg-brand-soft/40 text-fg hover:bg-brand-soft/40'
                        : 'border-line-subtle bg-surface text-fg-muted hover:bg-surface-hover',
                      (!allowCopy || createBusy) && 'cursor-not-allowed opacity-50',
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium text-fg">
                      <Copy className="size-3.5" aria-hidden="true" />
                      复制为独立草稿
                    </span>
                    <span className="text-xs text-fg-subtle">
                      接收老师复制一份独立草稿，时间、受众与权限全部清空。
                    </span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={!allowCollab || createBusy}
                    onClick={() => setMode('collaborate')}
                    className={cn(
                      'h-auto w-full flex-col items-start justify-start gap-1 whitespace-normal rounded-md border px-3 py-2.5 text-left font-normal transition-colors',
                      mode === 'collaborate'
                        ? 'border-brand bg-brand-soft/40 text-fg hover:bg-brand-soft/40'
                        : 'border-line-subtle bg-surface text-fg-muted hover:bg-surface-hover',
                      (!allowCollab || createBusy) && 'cursor-not-allowed opacity-50',
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium text-fg">
                      <Users className="size-3.5" aria-hidden="true" />
                      邀请加入协作者
                    </span>
                    <span className="text-xs text-fg-subtle">
                      接收人预览预设与权限后确认加入本题集协作（可含助教/验题人）。
                    </span>
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-fg">可使用次数</p>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={limitKind === 'single' ? 'primary' : 'secondary'}
                      disabled={createBusy}
                      onClick={() => setLimitKind('single')}
                    >
                      单次（1 人）
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={limitKind === 'limited' ? 'primary' : 'secondary'}
                      disabled={createBusy}
                      onClick={() => setLimitKind('limited')}
                    >
                      限量多次
                    </Button>
                  </div>
                  {limitKind === 'limited' ? (
                    <Input
                      type="number"
                      min={2}
                      max={1000}
                      aria-label="最大使用次数"
                      value={maxUsesText}
                      disabled={createBusy}
                      onChange={(event) => setMaxUsesText(event.target.value)}
                    />
                  ) : null}
                </div>
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-fg">有效期</p>
                  <SimpleSelect
                    ariaLabel="有效期"
                    value={expiryPreset}
                    disabled={createBusy}
                    options={EXPIRY_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
                    onValueChange={(next) => {
                      if (isExpiryPreset(next)) setExpiryPreset(next);
                    }}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor={`share-code-note-${id}`} className="text-xs font-medium text-fg">
                  备注（可选）
                </label>
                <Input
                  id={`share-code-note-${id}`}
                  maxLength={200}
                  placeholder="例如：发给软件学院张老师复用的期中卷"
                  value={note}
                  disabled={createBusy}
                  onChange={(event) => setNote(event.target.value)}
                />
              </div>

              {mode === 'copy' ? (
                <div className="space-y-3">
                  {(data?.ownGrantableHiddenProblems.length ?? 0) > 0 ? (
                    <div className="rounded-md border border-line-subtle bg-surface-sunken/40 p-3 space-y-2">
                      <label className="flex items-start gap-2.5 text-sm">
                        <Checkbox
                          checked={grantOwnHidden}
                          disabled={createBusy}
                          onChange={(event) => setGrantOwnHidden(event.target.checked)}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium text-fg">
                            {`向领取者定向授权我的 ${data?.ownGrantableHiddenProblems.length ?? 0} 道隐藏题`}
                          </span>
                          <span className="mt-0.5 block text-xs text-fg-subtle">
                            不写入全校题库，仅授予领取者查看题面与在本题集选用，禁止编辑、查看测试数据/标程或二次分享。
                          </span>
                        </span>
                      </label>
                      <ul className="divide-y divide-line-subtle border-t border-line-subtle pt-1 text-xs">
                        {(data?.ownGrantableHiddenProblems ?? []).map((problem) => (
                          <li key={problem.docId} className="flex items-center gap-2 py-1">
                            <span className="font-mono text-fg-subtle">{problem.pid}</span>
                            <span className="min-w-0 flex-1 truncate text-fg">{problem.title}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {(data?.unshareableHiddenProblems.length ?? 0) > 0 ? (
                    <div className="rounded-md border border-warning-line bg-warning-soft/40 p-3 space-y-1.5 text-xs">
                      <p className="font-medium text-fg">
                        {`以下 ${data?.unshareableHiddenProblems.length ?? 0} 道隐藏题无法随码授权（托管题或他人题目）`}
                      </p>
                      <p className="text-fg-muted">
                        这些题目不会写入定向授权；接收者如原本无权使用，将在预览标出并在复制时自动跳过。
                      </p>
                      <ul className="divide-y divide-line-subtle pt-1">
                        {(data?.unshareableHiddenProblems ?? []).map((problem) => (
                          <li key={problem.docId} className="flex items-center justify-between gap-2 py-1">
                            <span className="min-w-0 truncate">
                              <span className="mr-1.5 font-mono text-fg-subtle">{problem.pid}</span>
                              <span className="text-fg">{problem.title}</span>
                            </span>
                            <Badge variant="outline" size="sm">
                              {UNSHAREABLE_REASON_LABEL[problem.reason]}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-fg">协作预设档位</p>
                    <div className="grid grid-cols-2 gap-2">
                      {NAMED_PRESETS.map((presetName) => {
                        const caps = TEACH_COLLABORATOR_PRESETS[presetName];
                        const allowed = caps.every((cap) => grantableSet.has(cap));
                        return (
                          <Button
                            key={presetName}
                            type="button"
                            variant="ghost"
                            disabled={!allowed || createBusy}
                            onClick={() => handleSelectPreset(presetName)}
                            className={cn(
                              'h-auto w-full flex-col items-start justify-start whitespace-normal rounded-md border px-3 py-2 text-left text-xs font-normal transition-colors',
                              collabPreset === presetName
                                ? 'border-brand bg-brand-soft/40 text-fg hover:bg-brand-soft/40'
                                : 'border-line-subtle bg-surface text-fg-muted hover:bg-surface-hover',
                              (!allowed || createBusy) && 'cursor-not-allowed opacity-50',
                            )}
                          >
                            <span className="block font-medium text-fg">
                              {TEACH_COLLAB_PRESET_LABELS[presetName]}
                            </span>
                            <span className="mt-0.5 block text-fg-subtle">
                              {allowed ? `${caps.length} 项权限` : '包含您未持有的能力'}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setAdvancedCapsOpen((current) => !current)}
                    >
                      {advancedCapsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      展开细粒度权限微调
                    </Button>
                    {advancedCapsOpen ? (
                      <div className="mt-2 grid grid-cols-1 gap-1.5 rounded-md border border-line-subtle p-3 sm:grid-cols-2">
                        {TEACH_COLLABORATOR_CAPABILITIES.map((cap) => {
                          const locked = cap === 'view_set' || !grantableSet.has(cap);
                          const checked = collabCaps.includes(cap);
                          return (
                            <label
                              key={cap}
                              className={cn(
                                'flex items-center gap-2 text-xs',
                                locked ? 'text-fg-subtle opacity-70' : 'text-fg',
                              )}
                            >
                              <Checkbox
                                checked={checked}
                                disabled={locked || createBusy}
                                onChange={() => handleToggleCap(cap)}
                              />
                              <span>{TEACH_COLLAB_CAPABILITY_LABELS[cap]}</span>
                            </label>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>

                  {collabCaps.includes('export_student_papers') ? (
                    <p className="text-xs text-fg-muted">
                      导出学生答卷还需要查看成绩、花名册和学生代码的权限。可在上方一并勾选。
                    </p>
                  ) : null}
                  <label className="flex items-start gap-2.5 rounded-md border border-line-subtle bg-surface-sunken/50 px-3 py-2.5 text-xs">
                    <Checkbox
                      checked={collabCaps.includes('verify_set') && (data?.canGrantSyncProblemVerify ?? false) && collabSyncVerify}
                      disabled={createBusy || !collabCaps.includes('verify_set') || !(data?.canGrantSyncProblemVerify ?? false)}
                      onChange={(event) => setCollabSyncVerify(event.target.checked)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-fg">同步授予赛内题目验题权</span>
                      <span className="mt-0.5 block text-fg-subtle">
                        领取加入后自动为此题目集内题目派生单题验题权（需同时勾选「题目集内验题试跑」）。
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="secondary" disabled={createBusy} onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="primary" loading={createBusy}>
                生成分享码
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={reveal !== null} onOpenChange={(open) => { if (!open && copyingId === null) setReveal(null); }}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{reveal?.manual ? '手动复制分享码' : '分享码已生成'}</DialogTitle>
            <DialogDescription>
              {reveal?.manual
                ? '浏览器无法写入剪贴板，请手动选中下方的分享码或链接复制。'
                : '关闭后，可在「手动分享码」列表中重新复制有效的分享码和链接。'}
            </DialogDescription>
          </DialogHeader>
          {reveal ? (
            <DialogBody className="flex flex-col gap-3">
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-fg-muted">分享码</p>
                <div className="flex items-center gap-2 rounded-md border border-line bg-surface-sunken px-3 py-2">
                  <code className="min-w-0 flex-1 break-all font-mono text-sm font-semibold text-fg">
                    {reveal.code}
                  </code>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={copyingId !== null}
                    onClick={() => { void copyShareCode(reveal.id, 'code'); }}
                  >
                    {copiedField === 'code' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    复制码
                  </Button>
                </div>
              </div>
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-fg-muted">直达分享链接</p>
                <div className="flex items-center gap-2 rounded-md border border-line bg-surface-sunken px-3 py-2">
                  <span className="min-w-0 flex-1 break-all font-mono text-xs text-fg-muted">
                    {reveal.url}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={copyingId !== null}
                    onClick={() => { void copyShareCode(reveal.id, 'link'); }}
                  >
                    {copiedField === 'link' ? <Check className="size-3.5" /> : <Link2 className="size-3.5" />}
                    复制链接
                  </Button>
                </div>
              </div>
            </DialogBody>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="primary" disabled={copyingId !== null} onClick={() => setReveal(null)}>
              完成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
