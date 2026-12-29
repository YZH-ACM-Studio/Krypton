import {
  detectTeachCollaboratorPreset,
  isRecord,
  isTeachCollaboratorCapability,
  isTeachCollaboratorPreset,
  TEACH_COLLABORATOR_CAPABILITIES,
  TEACH_COLLABORATOR_PRESETS,
  type TeachCollaboratorCapability,
  type TeachCollaboratorPreset,
  type TeachType,
} from '@hydrooj/common';
import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  UnifiedCollabPanel,
  type CollabCapabilityOption,
  type CollabMemberBadge,
  type CollabMemberRow,
  type CollabPresetOption,
  type UnifiedCollabGrantPayload,
} from '@/components/collab/unified-collab-panel';
import { loadDomainUsers, type DomainUserOption } from '@/components/domain-user-search';
import { Checkbox } from '@/components/ui/checkbox';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import { getJson, postJson, teachApi } from './api';

export const TEACH_COLLAB_PRESET_LABELS: Readonly<Record<TeachCollaboratorPreset, string>> = {
  viewer: '只读查看',
  verifier: '验题人',
  ta: '助教',
  manager: '管理者',
  custom: '自定义',
};

export const TEACH_COLLAB_CAPABILITY_LABELS: Readonly<Record<TeachCollaboratorCapability, string>> = {
  view_set: '查看工作台与题面',
  view_grades: '查看榜单与成绩',
  view_roster: '查看花名册与速通',
  view_code: '查看与导出代码',
  export_answers: '导出带答案试卷',
  export_student_papers: '导出学生答卷',
  verify_set: '题目集内验题试跑',
  grade_manual: '主观题批改',
  rejudge_records: '本场重测与取消成绩',
  operate_runtime: '赛中运营与管理',
  manage_exam_answers: '管理考生作答',
  adjust_client_performance: '调整本场客户端性能',
  approve_open_exception: '批准例外开卷',
  edit_content: '编辑题集与题单',
  manage_collaborators: '管理协作者',
};

const TEACH_CAPABILITY_DESCRIPTIONS: Readonly<Record<TeachCollaboratorCapability, string>> = {
  view_set: '基础能力：进入工作台查看概况、题单和隐藏题面只读预览。',
  view_grades: '查看榜单、隐藏榜、成绩汇总与导出。',
  view_roster: '查看本场学生实名花名册与速通分析（无需全站权限）。',
  view_code: '查看本场学生提交代码与 ZIP 导出（仅限本场）。',
  export_answers: '导出含标准答案的 Word 或打印试卷。',
  export_student_papers: '导出学生的 Word 答卷，还需同时具备查看成绩、花名册和学生代码的权限。',
  verify_set: '在工作台内进行客观题判分与代码验题试跑。',
  grade_manual: '批改本场主观题并人工打分。',
  rejudge_records: '对本场正式提交记录执行单条重测、取消或恢复成绩。',
  operate_runtime: '管理本场公告、答疑、选手、打星、气球、打印、附件与队伍。',
  manage_exam_answers: '在本场查看考生名单与作答状态，执行单人暂停、恢复、调时及撤销主动交卷（不包含编辑题集、看成绩、看代码、速通分析或 Vigil 监考台访问权限）。',
  adjust_client_performance: '在管理员允许的范围内调整本场的截图、补传和视频参数。',
  approve_open_exception: '审核指定考生和设备未通过的检查项，批准本次开卷或恢复原卷。',
  edit_content: '修改题目集设置、时间、用户组、题单、分值与发布状态。',
  manage_collaborators: '添加、调整和移除权限范围内的其他协作者。',
};

const PRESET_DESCRIPTIONS: Readonly<Record<Exclude<TeachCollaboratorPreset, 'custom'>, string>> = {
  viewer: '可看工作台、隐藏题面、成绩与实名花名册；不可修改、看代码或导答案。',
  verifier: '可看工作台与题单并进行验题试跑，可按需同步授予赛内题目验题权。',
  ta: '面向助教：可看成绩、花名册、代码，批改主观题与赛中运营，不能改题集设置。',
  manager: '可编辑内容、验题、批改、重测与赛中运营（默认不含协作者管理、删题集与学校共享）。',
};

interface TeachCollaboratorRow {
  uid: number;
  name: string;
  preset: TeachCollaboratorPreset;
  capabilities: TeachCollaboratorCapability[];
  syncProblemVerify: boolean;
  source: string;
  note: string;
  revision: number;
  grantedBy: number;
  grantedByName: string;
  grantedAt: string;
  canEdit: boolean;
  canRevoke: boolean;
  canSelfRevoke: boolean;
}

interface TeachCollaboratorsResponse {
  owner: { uid: number; name: string };
  canManage: boolean;
  grantableCapabilities: TeachCollaboratorCapability[];
  canGrantSyncProblemVerify: boolean;
  collaborators: TeachCollaboratorRow[];
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') throw new TypeError(`teach_collab_invalid:${key}`);
  return value;
}

function readNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError(`teach_collab_invalid:${key}`);
  return value;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') throw new TypeError(`teach_collab_invalid:${key}`);
  return value;
}

function readCapabilities(raw: unknown, key: string): TeachCollaboratorCapability[] {
  if (!Array.isArray(raw)) throw new TypeError(`teach_collab_invalid:${key}`);
  const result: TeachCollaboratorCapability[] = [];
  for (const item of raw) {
    if (!isTeachCollaboratorCapability(item)) throw new TypeError(`teach_collab_invalid:${key}`);
    result.push(item);
  }
  return result;
}

function parseCollaboratorsResponse(raw: unknown): TeachCollaboratorsResponse {
  if (!isRecord(raw) || !isRecord(raw.owner) || !Array.isArray(raw.collaborators)) {
    throw new TypeError('teach_collab_invalid');
  }
  const owner = {
    uid: readNumber(raw.owner, 'uid'),
    name: readString(raw.owner, 'name'),
  };
  const collaborators: TeachCollaboratorRow[] = raw.collaborators.map((entry) => {
    if (!isRecord(entry)) throw new TypeError('teach_collab_invalid:row');
    const presetRaw = entry.preset;
    if (!isTeachCollaboratorPreset(presetRaw)) throw new TypeError('teach_collab_invalid:preset');
    return {
      uid: readNumber(entry, 'uid'),
      name: readString(entry, 'name'),
      preset: presetRaw,
      capabilities: readCapabilities(entry.capabilities, 'capabilities'),
      syncProblemVerify: readBoolean(entry, 'syncProblemVerify'),
      source: readString(entry, 'source'),
      note: typeof entry.note === 'string' ? entry.note : '',
      revision: readNumber(entry, 'revision'),
      grantedBy: readNumber(entry, 'grantedBy'),
      grantedByName: readString(entry, 'grantedByName'),
      grantedAt: readString(entry, 'grantedAt'),
      canEdit: readBoolean(entry, 'canEdit'),
      canRevoke: readBoolean(entry, 'canRevoke'),
      canSelfRevoke: readBoolean(entry, 'canSelfRevoke'),
    };
  });
  return {
    owner,
    canManage: readBoolean(raw, 'canManage'),
    grantableCapabilities: readCapabilities(raw.grantableCapabilities, 'grantableCapabilities'),
    canGrantSyncProblemVerify: readBoolean(raw, 'canGrantSyncProblemVerify'),
    collaborators,
  };
}

function formatGrantDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export interface TeachCollaboratorsPanelProps {
  type: TeachType;
  id: string;
  noun?: string;
  defaultPreset?: Exclude<TeachCollaboratorPreset, 'custom'>;
  title?: string;
  description?: string;
}

export function TeachCollaboratorsPanel({
  type,
  id,
  noun = '题目集',
  defaultPreset = 'ta',
  title = '协作者与权限',
  description,
}: TeachCollaboratorsPanelProps): ReactElement {
  const bootstrap = useBootstrap();
  const [data, setData] = useState<TeachCollaboratorsResponse | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [syncProblemVerify, setSyncProblemVerify] = useState(defaultPreset === 'verifier');

  const endpoint = useMemo(() => teachApi.collaborators(type, id), [type, id]);
  const revokeEndpoint = useMemo(() => teachApi.collaboratorsRevoke(type, id), [type, id]);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const raw = await getJson(endpoint, '无法加载协作者列表。');
      setData(parseCollaboratorsResponse(raw));
      setLoaded(true);
    } catch (error) {
      setLoadError(error instanceof Error && error.message ? error.message : '无法加载协作者列表。');
      setLoaded(true);
    }
  }, [endpoint]);

  useEffect(() => {
    void load();
  }, [load]);

  const grantableSet = useMemo(
    () => new Set<TeachCollaboratorCapability>(data?.grantableCapabilities ?? []),
    [data],
  );

  const presets = useMemo<readonly CollabPresetOption<TeachCollaboratorCapability, TeachCollaboratorPreset>[]>(() => {
    const names = ['viewer', 'verifier', 'ta', 'manager'] as const;
    const options: CollabPresetOption<TeachCollaboratorCapability, TeachCollaboratorPreset>[] = names.map((presetName) => {
      const caps = TEACH_COLLABORATOR_PRESETS[presetName];
      const allowed = caps.every((cap) => grantableSet.has(cap));
      return {
        value: presetName,
        label: TEACH_COLLAB_PRESET_LABELS[presetName],
        description: PRESET_DESCRIPTIONS[presetName],
        capabilities: caps,
        disabled: !allowed,
        disabledReason: allowed ? undefined : '包含您未持有的能力',
      };
    });
    if (grantableSet.has('view_set') && options.every((option) => option.disabled)) {
      options.push({
        value: 'custom',
        label: TEACH_COLLAB_PRESET_LABELS.custom,
        description: '从查看工作台与题面开始，展开细粒度权限选择其他授权。',
        capabilities: ['view_set'],
      });
    }
    return options;
  }, [grantableSet]);

  const capabilityOptions = useMemo<readonly CollabCapabilityOption<TeachCollaboratorCapability>[]>(() => {
    return TEACH_COLLABORATOR_CAPABILITIES.map((cap) => ({
      value: cap,
      label: TEACH_COLLAB_CAPABILITY_LABELS[cap],
      description: TEACH_CAPABILITY_DESCRIPTIONS[cap],
      locked: cap === 'view_set' || !grantableSet.has(cap),
    }));
  }, [grantableSet]);

  const members = useMemo<readonly CollabMemberRow[]>(() => {
    if (!data) return [];
    return data.collaborators.map((row) => {
      const badges: CollabMemberBadge[] = [];
      if (row.syncProblemVerify) {
        badges.push({ label: '同步赛内验题', variant: 'soft', tone: 'info' });
      }
      if (row.source === 'share_code') {
        badges.push({ label: '分享码加入', variant: 'outline' });
      }
      const dateText = formatGrantDate(row.grantedAt);
      const metaParts = [
        `由 ${row.grantedByName} 添加`,
        ...(dateText ? [dateText] : []),
      ];
      return {
        key: `${row.uid}:${row.revision}`,
        uid: row.uid,
        name: row.name,
        presetLabel: TEACH_COLLAB_PRESET_LABELS[row.preset],
        capabilityLabels: row.capabilities.map((cap) => TEACH_COLLAB_CAPABILITY_LABELS[cap]),
        badges,
        metaText: metaParts.join(' · '),
        note: row.note,
        canRevoke: row.canRevoke,
        canSelfRevoke: row.canSelfRevoke,
        revokeLabel: row.canSelfRevoke ? '退出协作' : '移除',
        revokeConfirmText: row.canSelfRevoke
          ? `退出后将失去对这个${noun}的协作权限${row.syncProblemVerify ? '，通过本场同步获得的单题验题权也将撤销' : ''}。`
          : `确定移除 ${row.name}？其对这个${noun}的协作权限${row.syncProblemVerify ? '及同步获得的赛内题目验题权' : ''}将被立即撤销。`,
      };
    });
  }, [data, noun]);

  const searchUsers = useCallback(async (query: string): Promise<DomainUserOption[]> => {
    const found = await loadDomainUsers(bootstrap.domain.id, query);
    if (!data) return found;
    return found.filter((item) => item._id !== data.owner.uid);
  }, [bootstrap.domain.id, data]);

  const handleGrant = useCallback(
    async (payload: UnifiedCollabGrantPayload<TeachCollaboratorCapability, TeachCollaboratorPreset>) => {
      const canSync = payload.capabilities.includes('verify_set') && (data?.canGrantSyncProblemVerify ?? false);
      await postJson(
        endpoint,
        {
          uids: payload.users.map((item) => item._id),
          preset: payload.preset,
          capabilities: payload.capabilities,
          syncProblemVerify: canSync && syncProblemVerify,
          note: payload.note,
        },
        '添加协作者失败，请稍后重试。',
      );
      toast.success(`已更新 ${payload.users.length} 位协作者权限`);
      await load();
    },
    [data?.canGrantSyncProblemVerify, endpoint, load, syncProblemVerify],
  );

  const handleRevoke = useCallback(
    async (member: CollabMemberRow) => {
      const row = data?.collaborators.find((item) => item.uid === member.uid);
      await postJson(
        revokeEndpoint,
        {
          uid: member.uid,
          selfRevoke: member.canSelfRevoke === true,
          ...(row ? { expectedRevision: row.revision } : {}),
        },
        member.canSelfRevoke ? '退出协作失败，请稍后重试。' : '移除协作者失败，请稍后重试。',
      );
      toast.success(member.canSelfRevoke ? '已退出协作' : `已移除 ${member.name}`);
      if (member.canSelfRevoke) {
        window.location.reload();
        return;
      }
      await load();
    },
    [data?.collaborators, load, revokeEndpoint],
  );

  const resolvePreset = useCallback(
    (caps: readonly TeachCollaboratorCapability[], _selected: TeachCollaboratorPreset): TeachCollaboratorPreset => {
      try {
        return detectTeachCollaboratorPreset(caps);
      } catch {
        return 'custom';
      }
    },
    [],
  );

  const effectiveDescription =
    description ??
    `邀请老师、助教或验题人共同协作此${noun}。支持预设档位与逐项微调；删除${noun}、学校共享与移交所有者仅所有者与管理员可用。`;

  return (
    <UnifiedCollabPanel<TeachCollaboratorCapability, TeachCollaboratorPreset>
      title={title}
      description={effectiveDescription}
      headingId={`teach-collab-heading-${id}`}
      presets={presets}
      capabilities={capabilityOptions}
      defaultPreset={defaultPreset}
      customPresetValue="custom"
      resolvePresetFromCapabilities={resolvePreset}
      members={members}
      loaded={loaded}
      loadError={loadError}
      emptyText={`还没有${noun}协作者`}
      canGrant={data?.canManage ?? false}
      grantButtonLabel="添加协作者"
      dialogTitle={`添加${noun}协作者`}
      searchUsers={searchUsers}
      onGrant={handleGrant}
      onRevoke={handleRevoke}
      onDialogOpenChange={(open) => {
        if (open) setSyncProblemVerify(defaultPreset === 'verifier');
      }}
      renderExtraFormFields={({ capabilities, busy }) => {
        const hasVerify = capabilities.includes('verify_set');
        const allowSync = hasVerify && (data?.canGrantSyncProblemVerify ?? false);
        return (
          <label className="flex items-start gap-2.5 rounded-md border border-line-subtle bg-surface-sunken/50 px-3 py-2.5 text-xs">
            <Checkbox
              checked={allowSync && syncProblemVerify}
              disabled={busy || !allowSync}
              onChange={(event) => setSyncProblemVerify(event.target.checked)}
            />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-fg">同步授予赛内题目验题权</span>
              <span className="mt-0.5 block text-fg-subtle">
                {allowSync
                  ? '自动为此题目集内所有题目（含后续新增题）派生单题验题权，移除协作者或删除题目集时自动清理。'
                  : '需勾选「题目集内验题试跑」且本人具备验题能力后可开启。'}
              </span>
            </span>
          </label>
        );
      }}
    />
  );
}
