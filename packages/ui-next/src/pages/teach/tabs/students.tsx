import {
  contestSupportsExamAnswerControl,
  deadlineMode,
  SET_CONFIG_TEXT,
  SET_EXPERIENCE_DEFAULTS,
  SET_SCOREBOARDS,
  type SetAuthorization,
  type SetSettings,
  type TeachTab,
  type TeachType,
} from '@hydrooj/common';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Eye, ShieldCheck, Trophy, Users } from 'lucide-react';
import { useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { AudienceField, audienceErrors, type AudienceValue } from '@/components/teach/audience-field';
import { groupRefDisplayTitle } from '@/components/teach/group-ref-picker';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { StudentAnswerControlPanel } from '@/components/exam/student-answer-control-panel';
import { domainPath } from '@/lib/domain-path';
import { getJson, postJson } from '../api';
import {
  contestFormBody,
  homeworkFormBody,
  practiceFormBody,
  type ContestFormState,
  type HomeworkFormState,
  type PracticeFormState,
} from '../legacy-forms';
import { effectiveTeachCapabilities, usesAcmScoring, type TeachWorkbenchPayload } from '../model';
import {
  SaveBar,
  SwitchRow,
  useLegacySnapshot,
  useWorkbenchDirty,
  type AnyLegacySnapshot,
} from '../settings-kit';
import { SetGroupPermissions } from './set-group-permissions';
import {
  localDate, matchesWorkbenchSettings, parseResponse, parseSavedSettings, readCurrentWorkbench,
  type SavedSettings, type SetAudienceState, type SettingsResponse,
} from './set-settings-model';
import {
  StudentsRosterView,
  type RosterProblemFilter,
  type TeachExamRosterItem,
} from './students-roster';

const PRACTICE_AUDIENCE = '看到并能开始这个练习的人。';
const HIDDEN_DESCRIPTION = '学生在列表和首页看不到；拿到链接、或通过课程结业入口仍然能进。';
const INVITE_DESCRIPTION = '报名时要输入邀请码。';
const TEAM_DESCRIPTION = '1–3 人一队，按队伍计分。队伍名单和赛前组队批次在「高级」里管理。';
const TEAM_ON_MESSAGE = '组队参赛必须开启机房监考，并且只能通过客户端进入；保存后这两项会自动打开，并且不计入 Rating。';
const INVITE_REQUIRED = '请填写邀请码';
const SAVE_FAILED = '保存失败。';
const LOAD_FAILED = '题目集设置没有加载出来。';
const SAVING_LOCK = '正在保存。';
const CLEAR_ASSIGN_FAILED = '清空历史旧分配失败。';

const BOARD_LABELS: Record<SetSettings['scoreboard'], string> = {
  off: '关闭',
  live: '实时',
  during_only: '仅进行中',
  after_end: '结束后',
};

type StudentsSection = 'roster' | 'config';

interface TeachTabProps {
  payload: TeachWorkbenchPayload;
  onNavigateTab: (tab: TeachTab) => void;
  onSettingsSaved?: (result: SavedSettings) => void;
  onLegacyAssignCleared?: () => void;
  onRefresh?: (payload: TeachWorkbenchPayload) => void;
  initialSection?: StudentsSection;
  onManageStudent?: (student: TeachExamRosterItem) => void;
  selectedUid?: number | null;
  rosterRefreshSignal?: number;
  problemFilter?: RosterProblemFilter | null;
  onClearProblemFilter?: () => void;
  onReturnToOverview?: () => void;
  initialGroupId?: string;
  onGroupIdChange?: (groupId: string) => void;
  actorUid?: number | null;
}

interface StudentsDraft {
  audience: AudienceValue;
  hidden: boolean;
  inviteOn: boolean;
  code: string;
  participationMode: 'individual' | 'team';
  teamModeClearConfirmation: string;
}

interface ConfiguredStudentsDraft {
  audience: AudienceValue;
  inviteOn: boolean;
  code: string;
  participationMode: 'individual' | 'team';
  teamModeClearConfirmation: string;
  authorization?: SetAuthorization;
  scoreboard: SetSettings['scoreboard'];
  lockTime: string;
  showDisplayName: boolean;
  showDifficulty: boolean;
  hideTestCases: boolean;
  hideTotalScore: boolean;
}

function isContestFamily(type: TeachType): boolean {
  return type === 'exam' || type === 'acm' || type === 'oi';
}

function copyIds(ids: readonly string[]): string[] {
  return [...ids];
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function sameAudience(left: AudienceValue, right: AudienceValue): boolean {
  return left.mode === right.mode && sameIds(left.groupIds, right.groupIds) && sameIds(left.schoolIds, right.schoolIds);
}

function audienceFromContest(state: ContestFormState): AudienceValue {
  const groupIds = copyIds(state.participantGroupIds);
  const schoolIds = copyIds(state.participantSchoolIds);
  if (state.participantScopeMode === 'groups') return { mode: 'groups', groupIds, schoolIds };
  if (state.participantScopeMode === 'schools') return { mode: 'schools', groupIds, schoolIds };
  return { mode: 'all', groupIds, schoolIds };
}

function audienceFromHomework(state: HomeworkFormState): AudienceValue {
  const groupIds = copyIds(state.participantGroupIds);
  return { mode: 'groups', groupIds, schoolIds: [] };
}

function audienceFromPractice(state: PracticeFormState): AudienceValue {
  const groupIds = copyIds(state.audienceGroupIds);
  if (state.audiencePublic) return { mode: 'all', groupIds, schoolIds: [] };
  if (groupIds.length === 0) return { mode: 'redeem_only', groupIds: [], schoolIds: [] };
  return { mode: 'groups', groupIds, schoolIds: [] };
}

function audienceFromConfigured(type: TeachType, state: SetAudienceState | undefined): AudienceValue {
  const groupIds = copyIds(state?.participantGroupIds ?? []);
  const schoolIds = copyIds(state?.participantSchoolIds ?? []);
  if (type === 'homework') return { mode: 'groups', groupIds, schoolIds: [] };
  if (state?.participantScopeMode === 'groups') return { mode: 'groups', groupIds, schoolIds };
  if (state?.participantScopeMode === 'schools') return { mode: 'schools', groupIds, schoolIds };
  return { mode: 'all', groupIds, schoolIds };
}

function draftFrom(snapshot: AnyLegacySnapshot): StudentsDraft {
  if (snapshot.kind === 'homework') {
    return {
      audience: audienceFromHomework(snapshot.value.state),
      hidden: false,
      inviteOn: false,
      code: '',
      participationMode: 'individual',
      teamModeClearConfirmation: '',
    };
  }
  if (snapshot.kind === 'practice') {
    return {
      audience: audienceFromPractice(snapshot.value.state),
      hidden: false,
      inviteOn: false,
      code: '',
      participationMode: 'individual',
      teamModeClearConfirmation: '',
    };
  }
  const state = snapshot.value.state;
  const code = state.code;
  return {
    audience: audienceFromContest(state),
    hidden: state.hidden,
    inviteOn: code.trim() !== '',
    code,
    participationMode: state.participationMode,
    teamModeClearConfirmation: '',
  };
}

function configuredDraftFrom(type: TeachType, response: SettingsResponse): ConfiguredStudentsDraft {
  const code = response.audience?._code ?? '';
  const exp = response.settings.experience ?? SET_EXPERIENCE_DEFAULTS;
  return {
    audience: audienceFromConfigured(type, response.audience),
    inviteOn: code.trim() !== '',
    code,
    participationMode: response.audience?.participationMode ?? 'individual',
    teamModeClearConfirmation: '',
    authorization: response.settings.authorization,
    scoreboard: response.settings.scoreboard,
    lockTime: response.lockAt === null ? '' : localDate(new Date(response.lockAt)),
    showDisplayName: exp.showDisplayName,
    showDifficulty: exp.showDifficulty,
    hideTestCases: exp.hideTestCases,
    hideTotalScore: exp.hideTotalScore,
  };
}

function postedCode(draft: { inviteOn: boolean; code: string }): string {
  return draft.inviteOn ? draft.code : '';
}

function countDirty(snapshot: AnyLegacySnapshot, draft: StudentsDraft): number {
  const base = draftFrom(snapshot);
  let count = sameAudience(base.audience, draft.audience) ? 0 : 1;
  if (snapshot.kind === 'homework' && snapshot.value.state.participantScopeMode !== 'groups' && draft.audience.groupIds.length > 0) {
    count = Math.max(count, 1);
  }
  if (snapshot.kind !== 'contest') return count;
  if (base.hidden !== draft.hidden) count += 1;
  if (base.inviteOn !== draft.inviteOn || (draft.inviteOn && draft.code !== base.code)) count += 1;
  if (base.participationMode !== draft.participationMode) count += 1;
  return count;
}

function countConfiguredDirty(type: TeachType, response: SettingsResponse, draft: ConfiguredStudentsDraft): number {
  const base = configuredDraftFrom(type, response);
  let count = sameAudience(base.audience, draft.audience) ? 0 : 1;
  if (type === 'homework' && response.audience?.participantScopeMode !== 'groups' && draft.audience.groupIds.length > 0) {
    count = Math.max(count, 1);
  }
  if (JSON.stringify(base.authorization) !== JSON.stringify(draft.authorization)) count += 1;
  if (base.scoreboard !== draft.scoreboard || base.lockTime !== draft.lockTime || base.showDisplayName !== draft.showDisplayName) {
    count += 1;
  }
  if (base.showDifficulty !== draft.showDifficulty || base.hideTestCases !== draft.hideTestCases || base.hideTotalScore !== draft.hideTotalScore) {
    count += 1;
  }
  if (!isContestFamily(type)) return count;
  if (base.inviteOn !== draft.inviteOn || (draft.inviteOn && draft.code !== base.code)) count += 1;
  if (base.participationMode !== draft.participationMode) count += 1;
  return count;
}

function allDescription(type: TeachType): string {
  return type === 'practice' ? '登录即可看到和做题' : '登录即可报名参加';
}

function homeworkAudience(value: AudienceValue): Pick<HomeworkFormState, 'participantScopeMode' | 'participantGroupIds'> {
  if (value.mode === 'groups') return { participantScopeMode: 'groups', participantGroupIds: value.groupIds };
  throw new TypeError(`audience_mode_invalid:${String(value.mode)}`);
}

function practiceAudience(value: AudienceValue): Pick<PracticeFormState, 'audiencePublic' | 'audienceGroupIds'> {
  if (value.mode === 'all') return { audiencePublic: true, audienceGroupIds: [] };
  if (value.mode === 'redeem_only') return { audiencePublic: false, audienceGroupIds: [] };
  if (value.mode === 'groups') return { audiencePublic: false, audienceGroupIds: value.groupIds };
  throw new TypeError(`audience_mode_invalid:${String(value.mode)}`);
}

function contestAudience(
  value: AudienceValue,
): Pick<ContestFormState, 'participantScopeMode' | 'participantGroupIds' | 'participantSchoolIds'> {
  if (value.mode === 'groups') {
    return {
      participantScopeMode: 'groups',
      participantGroupIds: value.groupIds,
      participantSchoolIds: [],
    };
  }
  if (value.mode === 'schools') {
    return {
      participantScopeMode: 'schools',
      participantGroupIds: [],
      participantSchoolIds: value.schoolIds,
    };
  }
  if (value.mode === 'all') {
    return {
      participantScopeMode: 'none',
      participantGroupIds: [],
      participantSchoolIds: [],
    };
  }
  throw new TypeError(`audience_mode_invalid:${String(value.mode)}`);
}

function buildBody(type: TeachType, latest: AnyLegacySnapshot, draft: StudentsDraft, basedOn: AnyLegacySnapshot): URLSearchParams {
  if (type === 'homework') {
    if (latest.kind !== 'homework') throw new TypeError('teach_snapshot_kind_invalid');
    return homeworkFormBody({ ...latest.value.state, ...homeworkAudience(draft.audience) });
  }
  if (type === 'practice') {
    if (latest.kind !== 'practice') throw new TypeError('teach_snapshot_kind_invalid');
    const body = practiceFormBody({ ...latest.value.state, ...practiceAudience(draft.audience) });
    if (draft.audience.mode === 'all' || draft.audience.mode === 'redeem_only') body.delete('audienceGroupIds');
    return body;
  }
  if (latest.kind !== 'contest' || basedOn.kind !== 'contest') throw new TypeError('teach_snapshot_kind_invalid');
  const state = latest.value.state;
  const original = basedOn.value.state;
  return contestFormBody({
    ...state,
    ...contestAudience(draft.audience),
    hidden: state.setCodePolicy === undefined ? draft.hidden : state.hidden,
    code: postedCode(draft),
    ...(draft.participationMode === original.participationMode ? {} : {
      participationMode: draft.participationMode,
      participationRevision: original.participationRevision,
      teamModeClearConfirmation: draft.teamModeClearConfirmation,
    }),
  }, state.setCodePolicy !== undefined);
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') {
    return SET_CONFIG_TEXT[error.message]?.zh ?? error.message;
  }
  return fallback;
}

function LegacyAssignWarning({
  type,
  id,
  legacyAssign,
  onCleared,
}: {
  type: TeachType;
  id: string;
  legacyAssign: readonly string[];
  onCleared: () => void;
}) {
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  if (type === 'practice' || legacyAssign.length === 0) return null;

  async function onClear() {
    if (clearing) return;
    const confirmed = await confirmDialog(
      `将清空旧分配组（${legacyAssign.join('、')}）并记录操作日志。清空后请使用下方用户组设置参与范围。`,
      {
        title: '清空历史旧分配？',
        confirmLabel: '确认清空',
        destructive: true,
      },
    );
    if (!confirmed) return;
    setClearing(true);
    setClearError(null);
    try {
      const result = await postJson(`/teach/${type}/${id}/clear-legacy-assign`, {}, CLEAR_ASSIGN_FAILED);
      if (!Array.isArray(result.legacyAssign) || result.legacyAssign.length !== 0) {
        throw new Error('服务器未确认清空旧分配，请重新读取后核对。');
      }
      toast.success('已清空历史旧分配');
      onCleared();
    } catch (caught) {
      console.error('clear legacy assign failed', { type, id, error: caught });
      setClearError(messageOf(caught, CLEAR_ASSIGN_FAILED));
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Alert
        tone="warning"
        action={(
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={clearing}
            disabled={clearing}
            onClick={() => { void onClear(); }}
          >
            一键清空旧分配
          </Button>
        )}
      >
        <span className="block font-medium">检测到历史旧分配（assign）：{legacyAssign.join('、')}</span>
        <span className="mt-1 block text-xs">旧分配字段已退场，可能与下方用户组叠加限制学生访问，建议一键清空。</span>
      </Alert>
      {clearError ? <Alert tone="danger">{clearError}</Alert> : null}
    </div>
  );
}

function VisibilityTile({
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (next: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-3 rounded-md border border-line-subtle bg-surface-sunken/30 p-3.5">
      <span className="min-w-0">
        <span className="block text-sm font-medium text-fg">{label}</span>
        <span className="mt-1 block text-xs text-fg-muted">{description}</span>
      </span>
      <Switch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        className="mt-0.5"
      />
    </label>
  );
}

function ConfiguredStudentsTab({ payload, onSettingsSaved, onLegacyAssignCleared, onRefresh }: TeachTabProps) {
  const type = payload.container.type;
  const id = payload.container.id;
  const contest = isContestFamily(type);
  const { setTabDirty } = useWorkbenchDirty();
  const inviteId = useId();
  const teamId = useId();
  const codeId = useId();
  const scoreboardId = useId();
  const lockTimeId = useId();
  const [loaded, setLoaded] = useState<SettingsResponse | null>(null);
  const [draft, setDraft] = useState<ConfiguredStudentsDraft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [permissionsExpanded, setPermissionsExpanded] = useState(true);
  const [audienceError, setAudienceError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [lockTimeError, setLockTimeError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const teamConfirmRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    getJson(`/teach/${type}/${id}/set-settings`, LOAD_FAILED)
      .then(async (raw) => {
        const parsed = parseResponse(raw);
        if (cancelled) return;
        if (onRefresh && !matchesWorkbenchSettings(payload, parsed)) {
          const current = await readCurrentWorkbench(type, id, parsed);
          if (cancelled) return;
          onRefresh(current);
        }
        setLoaded(parsed);
        setDraft(configuredDraftFrom(type, parsed));
        setAudienceError(null);
        setCodeError(null);
        setLockTimeError(null);
        setSaveError(null);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setLoadError(messageOf(caught, LOAD_FAILED));
      });
    return () => {
      cancelled = true;
    };
  }, [type, id, loadAttempt]);

  const dirtyCount = loaded && draft ? countConfiguredDirty(type, loaded, draft) : 0;
  const { guardDialog } = useUnsavedChangesGuard(dirtyCount > 0);
  useEffect(() => {
    setTabDirty('students', dirtyCount > 0);
  }, [dirtyCount, setTabDirty]);
  useEffect(() => () => setTabDirty('students', false), [setTabDirty]);

  const attachedGroupSet = useMemo(
    () => new Set(loaded?.audience?.participantGroupIds ?? []),
    [loaded?.audience?.participantGroupIds],
  );
  const groupNameById = useMemo(
    () => new Map((loaded?.groups ?? []).map((group) => [group.id, groupRefDisplayTitle(group)])),
    [loaded?.groups],
  );
  const strayAuthGroupIds = useMemo(() => {
    if (!draft || draft.audience.mode !== 'groups' || !draft.authorization?.groups.length) return [];
    const allowed = new Set(draft.audience.groupIds);
    return draft.authorization.groups
      .map((entry) => entry.groupId)
      .filter((groupId) => !allowed.has(groupId));
  }, [draft]);

  function patchDraft(patch: Partial<ConfiguredStudentsDraft>) {
    if (savingRef.current) return;
    setDraft((current) => (current ? { ...current, ...patch } : current));
    setSaveError(null);
  }

  async function changeTeam(next: boolean) {
    if (savingRef.current || teamConfirmRef.current || !draft || !loaded) return;
    if (next === (draft.participationMode === 'team')) return;
    if (next && deadlineMode(loaded.settings.late) === 'practice') return;
    const activeTeamCount = loaded.audience?.activeTeamCount ?? 0;
    const clearToken = loaded.audience?.teamModeClearConfirmation ?? '';
    teamConfirmRef.current = true;
    try {
      if (next) {
        const confirmed = await confirmDialog(TEAM_ON_MESSAGE, { title: '改成组队参赛？', confirmLabel: '改成组队参赛' });
        if (!confirmed) {
          setDraft((current) => (current ? { ...current } : current));
          return;
        }
        patchDraft({ participationMode: 'team', teamModeClearConfirmation: '' });
        return;
      }
      if (activeTeamCount > 0) {
        const confirmed = await confirmDialog(
          `这场比赛已经有 ${activeTeamCount} 支队伍，保存后会清空全部队伍。`,
          { title: '改回个人参赛？', confirmLabel: '清空队伍并改回', destructive: true },
        );
        if (!confirmed) {
          setDraft((current) => (current ? { ...current } : current));
          return;
        }
        patchDraft({ participationMode: 'individual', teamModeClearConfirmation: clearToken });
        return;
      }
      patchDraft({ participationMode: 'individual', teamModeClearConfirmation: '' });
    } finally {
      teamConfirmRef.current = false;
    }
  }

  function discard() {
    if (!loaded || savingRef.current) return;
    setDraft(configuredDraftFrom(type, loaded));
    setAudienceError(null);
    setCodeError(null);
    setLockTimeError(null);
    setSaveError(null);
  }

  async function onSave() {
    if (!draft || !loaded || savingRef.current) return;
    const nextAudienceError = audienceErrors(draft.audience, {
      allowAll: type !== 'homework',
      allowSchools: contest,
      allowRedeemOnly: false,
    });
    const nextCodeError = contest && draft.inviteOn && draft.code.trim() === '' ? INVITE_REQUIRED : null;

    const baseLockTime = loaded.lockAt === null ? '' : localDate(new Date(loaded.lockAt));
    let nextLockError: string | null = null;
    let nextLockAt = loaded.lockAt;
    if (draft.lockTime !== baseLockTime) {
      if (draft.lockTime === '') {
        nextLockAt = null;
      } else {
        const lockMs = Date.parse(draft.lockTime);
        const beginAt = loaded.basic?.beginAt ?? payload.container.beginAt;
        const endAt = loaded.basic?.endAt ?? payload.container.endAt;
        if (!Number.isFinite(lockMs)) {
          nextLockError = '封榜时间格式无效。';
        } else if (!beginAt || !endAt) {
          nextLockError = '请先在「设置 → 作答与时间」填写开放和结束时间后再设置封榜。';
        } else if (lockMs < Date.parse(beginAt) || lockMs >= Date.parse(endAt)) {
          nextLockError = '封榜时间必须在开放时间内。';
        } else {
          nextLockAt = new Date(draft.lockTime).toISOString();
        }
      }
    }

    setAudienceError(nextAudienceError);
    setCodeError(nextCodeError);
    setLockTimeError(nextLockError);
    if (nextAudienceError || nextCodeError || nextLockError) return;

    let nextAuthorization = draft.authorization;
    if (strayAuthGroupIds.length > 0 && nextAuthorization) {
      const names = strayAuthGroupIds.map((gid) => groupNameById.get(gid) ?? '已删除的组').join('、');
      const confirmed = await confirmDialog(
        `以下用户组已从参与范围中移除：${names}。保存后将同步清理它们的自定义权限规则。`,
        {
          title: '同步清理分组权限？',
          confirmLabel: '清理并保存',
          destructive: true,
        },
      );
      if (!confirmed) return;
      const allowed = new Set(draft.audience.groupIds);
      nextAuthorization = {
        ...nextAuthorization,
        groups: nextAuthorization.groups.filter((entry) => allowed.has(entry.groupId)),
      };
    }

    const baseParticipation = loaded.audience?.participationMode ?? 'individual';
    const participationChanged = contest && draft.participationMode !== baseParticipation;
    const audiencePayload: Record<string, unknown> = {
      participantScopeMode:
        draft.audience.mode === 'groups'
          ? 'groups'
          : draft.audience.mode === 'schools'
            ? 'schools'
            : 'none',
      participantGroupIds: draft.audience.mode === 'groups' ? draft.audience.groupIds : [],
      participantSchoolIds: draft.audience.mode === 'schools' ? draft.audience.schoolIds : [],
      ...(contest ? { _code: postedCode(draft) } : {}),
      ...(participationChanged
        ? {
            participationMode: draft.participationMode,
            participationRevision: loaded.audience?.participationRevision ?? 0,
            teamModeClearConfirmation: draft.teamModeClearConfirmation,
          }
        : {}),
    };

    const baseExp = loaded.settings.experience ?? SET_EXPERIENCE_DEFAULTS;
    const nextSettings: SetSettings = {
      ...loaded.settings,
      scoreboard: draft.scoreboard,
      experience: {
        ...baseExp,
        showDisplayName: draft.showDisplayName,
        showDifficulty: draft.showDifficulty,
        hideTestCases: draft.hideTestCases,
        hideTotalScore: draft.hideTotalScore,
      },
      ...(nextAuthorization !== undefined ? { authorization: nextAuthorization } : {}),
    };
    if (nextAuthorization === undefined) {
      delete nextSettings.authorization;
    }

    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const response = parseSavedSettings(
        await postJson(
          `/teach/${type}/${id}/set-settings`,
          {
            expectedRevision: loaded.revision,
            settings: nextSettings,
            audience: audiencePayload,
            lockAt: nextLockAt,
          },
          SAVE_FAILED,
        ),
        loaded.revision,
      );
      const merged: SavedSettings = {
        ...response,
        basic: response.basic ?? loaded.basic,
        languageOptions: loaded.languageOptions,
        groups: response.groups.length > 0 ? response.groups : loaded.groups,
        schools: response.schools.length > 0 ? response.schools : loaded.schools,
      };
      setLoaded(merged);
      setDraft(configuredDraftFrom(type, merged));
      onSettingsSaved?.(merged);
      toast.success('已保存');
    } catch (caught) {
      console.error('teach unified students save failed', { type, id, error: caught });
      setSaveError(messageOf(caught, SAVE_FAILED));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (loadError && !loaded) {
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <Alert tone="danger">{loadError}</Alert>
        <div>
          <Button type="button" variant="secondary" onClick={() => setLoadAttempt((count) => count + 1)}>
            重试
          </Button>
        </div>
      </div>
    );
  }

  if (!loaded || !draft) {
    return <p className="text-sm text-fg-subtle">正在加载。</p>;
  }

  const schoolsForPicker = loaded.schools.map((school) => ({ id: school.id, name: school.name }));
  const enabledDisplayCount = Number(draft.showDifficulty) + Number(draft.hideTestCases) + Number(draft.hideTotalScore);

  let scopeBadgeLabel = '未选择';
  let scopeBadgeTone: 'neutral' | 'info' | 'warning' = 'warning';
  if (draft.audience.mode === 'all') {
    scopeBadgeLabel = '所有人';
    scopeBadgeTone = 'neutral';
  } else if (draft.audience.mode === 'schools') {
    scopeBadgeLabel = draft.audience.schoolIds.length > 0 ? `已选 ${draft.audience.schoolIds.length} 所学校` : '尚未选择学校';
    scopeBadgeTone = draft.audience.schoolIds.length > 0 ? 'info' : 'warning';
  } else if (draft.audience.mode === 'groups') {
    scopeBadgeLabel = draft.audience.groupIds.length > 0 ? `已选 ${draft.audience.groupIds.length} 个用户组` : '尚未选择用户组';
    scopeBadgeTone = draft.audience.groupIds.length > 0 ? 'info' : 'warning';
  }

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <LegacyAssignWarning
        type={type}
        id={id}
        legacyAssign={loaded.legacyAssign}
        onCleared={() => {
          setLoaded((current) => current && { ...current, legacyAssign: [] });
          onLegacyAssignCleared?.();
        }}
      />
      <div className="grid min-w-0 gap-5 lg:grid-cols-2 xl:grid-cols-3">
        <Panel
          className="flex h-full flex-col lg:col-span-2 xl:col-span-1 [&>footer]:mt-auto"
          title={(
            <span className="inline-flex items-center gap-2">
              <Users aria-hidden="true" className="size-4 text-fg-muted" />
              给谁做
            </span>
          )}
          description="名单按用户组实时计算，变更立即生效。"
          actions={(
            <Button asChild variant="link" size="sm">
              <a href={domainPath('/user-groups')}>管理用户组</a>
            </Button>
          )}
          footer={<p className="text-xs text-fg-muted">要加人或删人，请直接维护对应的用户组。</p>}
        >
          <AudienceField
            name="students-audience"
            value={draft.audience}
            onChange={(audience) => {
              patchDraft({ audience });
              setAudienceError(null);
            }}
            allowAll={type !== 'homework'}
            allowSchools={contest}
            allowRedeemOnly={false}
            groups={loaded.groups}
            attachedGroupIds={loaded.audience?.participantGroupIds}
            schools={schoolsForPicker}
            allDescription={allDescription(type)}
            error={audienceError}
            lockedReason={saving ? SAVING_LOCK : null}
          />
          <div className="mt-4 flex items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface-sunken/30 px-3 py-2 text-xs text-fg-muted">
            <span>当前参与范围</span>
            <Badge size="sm" variant="outline" tone={scopeBadgeTone}>
              {scopeBadgeLabel}
            </Badge>
          </div>
          {strayAuthGroupIds.length > 0 ? (
            <Alert tone="warning" className="mt-3">
              已从参与范围移除的用户组（{strayAuthGroupIds.map((gid) => groupNameById.get(gid) ?? '已删除的组').join('、')}）仍存在自定义权限规则，保存时将同步清理。
            </Alert>
          ) : null}
          {contest ? (
            <div className="mt-4 border-t border-line-subtle pt-3">
              <div className="divide-y divide-line-subtle">
                <div>
                  <SwitchRow
                    id={inviteId}
                    label="需要邀请码"
                    description={INVITE_DESCRIPTION}
                    checked={draft.inviteOn}
                    disabled={saving}
                    onCheckedChange={(inviteOn) => {
                      if (savingRef.current) return;
                      patchDraft({ inviteOn });
                      setCodeError(null);
                    }}
                  />
                  {draft.inviteOn ? (
                    <div className="pb-3">
                      <FormField label="邀请码" htmlFor={codeId} required error={codeError}>
                        <Input
                          id={codeId}
                          value={draft.code}
                          invalid={codeError !== null}
                          disabled={saving}
                          autoComplete="off"
                          onChange={(event) => {
                            if (savingRef.current) return;
                            patchDraft({ code: event.target.value });
                            setCodeError(null);
                          }}
                        />
                      </FormField>
                    </div>
                  ) : null}
                </div>
                {usesAcmScoring(payload.container) ? (() => {
                  const practiceLateConflict = draft.participationMode !== 'team'
                    && deadlineMode(loaded.settings.late) === 'practice';
                  return (
                    <SwitchRow
                      id={teamId}
                      label="组队参赛"
                      description={
                        practiceLateConflict
                          ? '当前已开启「自由补题」，组队参赛与自由补题互斥；如需开启，请先在「设置 → 作答与时间」关闭自由补题。'
                          : TEAM_DESCRIPTION
                      }
                      checked={draft.participationMode === 'team'}
                      disabled={saving || practiceLateConflict}
                      onCheckedChange={(next) => {
                        void changeTeam(next);
                      }}
                    />
                  );
                })() : null}
              </div>
            </div>
          ) : null}
        </Panel>
        <Panel
          className="flex h-full flex-col [&>footer]:mt-auto"
          title={(
            <span className="inline-flex items-center gap-2">
              <Trophy aria-hidden="true" className="size-4 text-fg-muted" />
              排行榜与封榜
            </span>
          )}
          description="控制榜单开放窗口、封榜时间与姓名展示。"
          actions={(
            <Badge variant="soft" tone={draft.scoreboard === 'off' ? 'neutral' : 'info'}>
              {`排名：${BOARD_LABELS[draft.scoreboard]}`}
            </Badge>
          )}
          footer={<p className="text-xs text-fg-muted">与下方分组「可查看排名」同时开启后生效。</p>}
        >
          <div className="space-y-4">
            <FormField label="排名开放时间" htmlFor={scoreboardId}>
              <SimpleSelect
                id={scoreboardId}
                ariaLabel="排名开放时间"
                value={draft.scoreboard}
                disabled={saving}
                options={SET_SCOREBOARDS.map((choice) => ({ value: choice, label: BOARD_LABELS[choice] }))}
                onValueChange={(next) => {
                  const choice = SET_SCOREBOARDS.find((candidate) => candidate === next);
                  if (choice !== undefined) patchDraft({ scoreboard: choice });
                }}
              />
            </FormField>
            <FormField
              label="封榜开始（留空关闭）"
              htmlFor={lockTimeId}
              error={lockTimeError}
              hint={!lockTimeError && draft.scoreboard === 'off' ? '开启排名开放时间后生效。' : undefined}
            >
              <Input
                id={lockTimeId}
                aria-label="封榜开始"
                type="datetime-local"
                value={draft.lockTime}
                invalid={lockTimeError !== null}
                disabled={saving}
                onChange={(event) => {
                  patchDraft({ lockTime: event.currentTarget.value });
                  setLockTimeError(null);
                }}
              />
            </FormField>
            <VisibilityTile
              label="排名显示学生姓名"
              description="非管理视角在排行榜中展示真实姓名；排名关闭时不展示榜单。"
              checked={draft.showDisplayName}
              disabled={saving}
              onCheckedChange={(showDisplayName) => patchDraft({ showDisplayName })}
            />
          </div>
        </Panel>
        <Panel
          className="flex h-full flex-col [&>footer]:mt-auto"
          title={(
            <span className="inline-flex items-center gap-2">
              <Eye aria-hidden="true" className="size-4 text-fg-muted" />
              题目与结果展示
            </span>
          )}
          description="对所有参与学生生效的全局可见性规则。"
          actions={(
            <Badge variant="outline" tone={enabledDisplayCount > 0 ? 'info' : 'neutral'}>
              {`已开启 ${enabledDisplayCount} / 3`}
            </Badge>
          )}
          footer={<p className="text-xs text-fg-muted">评测反馈时机与内容在「设置 → 成绩与反馈」配置。</p>}
        >
          <div className="space-y-3">
            <VisibilityTile
              label="显示题目难度"
              description="在题面与列表中向学生展示题目难度标签。"
              checked={draft.showDifficulty}
              disabled={saving}
              onCheckedChange={(showDifficulty) => patchDraft({ showDifficulty })}
            />
            <VisibilityTile
              label="隐藏测试点详情"
              description="隐藏单个测试点结果与耗时，仅按反馈规则展示总判定。"
              checked={draft.hideTestCases}
              disabled={saving}
              onCheckedChange={(hideTestCases) => patchDraft({ hideTestCases })}
            />
            <VisibilityTile
              label="隐藏总分"
              description="同时隐藏学生端总分与按总分计算的名次。"
              checked={draft.hideTotalScore}
              disabled={saving}
              onCheckedChange={(hideTotalScore) => patchDraft({ hideTotalScore })}
            />
          </div>
        </Panel>
      </div>
      <Panel
        flush
        title={(
          <span className="inline-flex flex-wrap items-center gap-2">
            <ShieldCheck aria-hidden="true" className="size-4 text-fg-muted" />
            <span>默认与分用户组权限</span>
            <Badge
              size="sm"
              variant="outline"
              tone={loaded.settings.authorization ? 'success' : 'neutral'}
            >
              {loaded.settings.authorization
                ? `已启用 · ${draft.authorization?.groups.length ?? 0} 个分组规则`
                : draft.authorization
                  ? '分组授权待保存'
                  : '沿用默认规则'}
            </Badge>
          </span>
        )}
        description="按参与用户组精细控制题目可见性、提交记录、排行榜与考后查看权限。"
        actions={(
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setPermissionsExpanded((open) => !open)}
          >
            {permissionsExpanded ? (
              <>
                收起权限微调
                <ChevronUp aria-hidden="true" className="size-4" />
              </>
            ) : (
              <>
                展开权限微调
                <ChevronDown aria-hidden="true" className="size-4" />
              </>
            )}
          </Button>
        )}
      >
        {permissionsExpanded ? (
          <SetGroupPermissions
            embedded
            globalScoreboard={draft.scoreboard}
            policy={draft.authorization}
            savedPolicy={Boolean(loaded.settings.authorization)}
            catalog={loaded.groups}
            allowedGroupIds={draft.audience.mode === 'groups' ? draft.audience.groupIds : undefined}
            attachedIds={attachedGroupSet}
            disabled={saving}
            onChange={(authorization) => patchDraft({ authorization })}
          />
        ) : (
          <div className="px-4 py-3 text-xs text-fg-muted">
            {draft.authorization
              ? `已启用分组授权（${draft.authorization.groups.length} 个用户组自定义规则）。`
              : '当前沿用题目集默认规则；如需按用户组细化权限，可展开配置。'}
          </div>
        )}
      </Panel>
      {saveError ? <Alert tone="danger">{saveError}</Alert> : null}
      <SaveBar dirtyCount={dirtyCount} saving={saving} onSave={() => { void onSave(); }} onDiscard={discard} />
      {guardDialog}
    </div>
  );
}

function LegacyStudentsTab({ payload, onNavigateTab }: TeachTabProps) {
  const type = payload.container.type;
  const contest = isContestFamily(type);
  const { status, snapshot, error, reload, save } = useLegacySnapshot();
  const { setTabDirty } = useWorkbenchDirty();
  const hiddenId = useId();
  const inviteId = useId();
  const teamId = useId();
  const codeId = useId();
  const [basedOn, setBasedOn] = useState<AnyLegacySnapshot | null>(null);
  const [draft, setDraft] = useState<StudentsDraft | null>(null);
  const [clearedAssign, setClearedAssign] = useState(false);
  const [audienceError, setAudienceError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const teamConfirmRef = useRef(false);

  if (snapshot && snapshot !== basedOn) {
    setBasedOn(snapshot);
    setDraft(draftFrom(snapshot));
    setAudienceError(null);
    setCodeError(null);
    setSaveError(null);
  }

  const ready = snapshot !== null && draft !== null && basedOn === snapshot;
  const dirtyCount = ready && snapshot && draft ? countDirty(snapshot, draft) : 0;
  const { guardDialog } = useUnsavedChangesGuard(dirtyCount > 0);
  useEffect(() => {
    setTabDirty('students', dirtyCount > 0);
  }, [dirtyCount, setTabDirty]);
  useEffect(() => () => setTabDirty('students', false), [setTabDirty]);

  function patchDraft(patch: Partial<StudentsDraft>) {
    if (savingRef.current) return;
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }

  function changeAudience(next: AudienceValue) {
    if (savingRef.current) return;
    patchDraft({ audience: next });
    setAudienceError(null);
  }

  async function changeTeam(next: boolean) {
    if (savingRef.current || teamConfirmRef.current || !draft || basedOn?.kind !== 'contest') return;
    if (next === (draft.participationMode === 'team')) return;
    const activeTeamCount = basedOn.value.extras.activeTeamCount;
    const clearToken = basedOn.value.extras.teamModeClearToken;
    teamConfirmRef.current = true;
    try {
      if (next) {
        const confirmed = await confirmDialog(TEAM_ON_MESSAGE, { title: '改成组队参赛？', confirmLabel: '改成组队参赛' });
        if (!confirmed) {
          setDraft((current) => (current ? { ...current } : current));
          return;
        }
        patchDraft({ participationMode: 'team', teamModeClearConfirmation: '' });
        return;
      }
      if (activeTeamCount > 0) {
        const confirmed = await confirmDialog(
          `这场比赛已经有 ${activeTeamCount} 支队伍，保存后会清空全部队伍。`,
          { title: '改回个人参赛？', confirmLabel: '清空队伍并改回', destructive: true },
        );
        if (!confirmed) {
          setDraft((current) => (current ? { ...current } : current));
          return;
        }
        patchDraft({ participationMode: 'individual', teamModeClearConfirmation: clearToken });
        return;
      }
      patchDraft({ participationMode: 'individual', teamModeClearConfirmation: '' });
    } finally {
      teamConfirmRef.current = false;
    }
  }

  function discard() {
    if (!basedOn || savingRef.current) return;
    setDraft(draftFrom(basedOn));
    setAudienceError(null);
    setCodeError(null);
    setSaveError(null);
  }

  async function onSave() {
    if (!draft || !basedOn || savingRef.current) return;
    const nextAudienceError = audienceErrors(draft.audience, {
      allowAll: type !== 'homework',
      allowRedeemOnly: type === 'practice',
      allowSchools: contest,
    });
    const nextCodeError = contest && draft.inviteOn && draft.code.trim() === '' ? INVITE_REQUIRED : null;
    setAudienceError(nextAudienceError);
    setCodeError(nextCodeError);
    if (nextAudienceError || nextCodeError) return;
    const savingDraft = draft;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await save((latest) => buildBody(type, latest, savingDraft, basedOn));
      toast.success('已保存');
    } catch (caught) {
      console.error('teach students save failed', { type, id: payload.container.id, error: caught });
      setSaveError(messageOf(caught, SAVE_FAILED));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  if (status === 'error' && !ready) {
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <Alert tone="danger">{error || LOAD_FAILED}</Alert>
        <div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              void reload().catch((caught: unknown) => {
                console.error('teach students reload failed', { type, id: payload.container.id, error: caught });
              });
            }}
          >
            重试
          </Button>
        </div>
      </div>
    );
  }

  if (!ready || !draft || basedOn?.kind === undefined) {
    return <p className="text-sm text-fg-subtle">正在加载。</p>;
  }

  const attachedGroupIds = basedOn.kind === 'practice'
    ? basedOn.value.state.audienceGroupIds
    : basedOn.value.state.participantGroupIds;
  const legacyAssign = clearedAssign
    ? []
    : basedOn.kind === 'practice'
      ? []
      : basedOn.value.state.assign.length > 0
        ? basedOn.value.state.assign
        : (payload.legacyAssign ?? []);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <LegacyAssignWarning
        type={type}
        id={payload.container.id}
        legacyAssign={legacyAssign}
        onCleared={() => {
          setClearedAssign(true);
          void reload().catch(() => undefined);
        }}
      />
      {contest && basedOn.kind === 'contest' ? (
        <div className="grid min-w-0 gap-5 xl:grid-cols-12">
          <Panel
            className="flex h-full flex-col xl:col-span-7 [&>footer]:mt-auto"
            title="给谁做"
            description="按用户组或学校实时计算参与名单。"
            actions={(
              <Button asChild variant="link" size="sm">
                <a href={domainPath('/user-groups')}>打开我的用户组</a>
              </Button>
            )}
            footer={<p className="text-xs text-fg-muted">要加人或删人，去改用户组本身。</p>}
          >
            <AudienceField
              name="students-audience"
              value={draft.audience}
              onChange={changeAudience}
              allowAll
              allowRedeemOnly={false}
              allowSchools
              groups={basedOn.value.catalogs.groups}
              attachedGroupIds={attachedGroupIds}
              schools={basedOn.value.catalogs.schools}
              allDescription={allDescription(type)}
              error={audienceError}
              lockedReason={saving ? SAVING_LOCK : null}
            />
          </Panel>
          <Panel
            className="flex h-full flex-col xl:col-span-5 [&>footer]:mt-auto"
            title="入口"
            description="控制比赛展示、邀请码及参赛方式。"
            footer={<p className="text-xs text-fg-muted">更改入口规则需点下方保存后生效。</p>}
          >
            <div className="divide-y divide-line-subtle">
              {basedOn.value.state.setCodePolicy === undefined ? (
                <SwitchRow
                  id={hiddenId}
                  label="不在比赛列表中显示"
                  description={HIDDEN_DESCRIPTION}
                  checked={draft.hidden}
                  disabled={saving}
                  onCheckedChange={(hidden) => patchDraft({ hidden })}
                />
              ) : null}
              <div>
                <SwitchRow
                  id={inviteId}
                  label="需要邀请码"
                  description={INVITE_DESCRIPTION}
                  checked={draft.inviteOn}
                  disabled={saving}
                  onCheckedChange={(inviteOn) => {
                    if (savingRef.current) return;
                    patchDraft({ inviteOn });
                    setCodeError(null);
                  }}
                />
                {draft.inviteOn ? (
                  <div className="pb-3">
                    <FormField label="邀请码" htmlFor={codeId} required error={codeError}>
                      <Input
                        id={codeId}
                        value={draft.code}
                        invalid={codeError !== null}
                        disabled={saving}
                        autoComplete="off"
                        onChange={(event) => {
                          if (savingRef.current) return;
                          patchDraft({ code: event.target.value });
                          setCodeError(null);
                        }}
                      />
                    </FormField>
                  </div>
                ) : null}
              </div>
              {usesAcmScoring(basedOn.value.state) ? (
                <SwitchRow
                  id={teamId}
                  label="组队参赛"
                  description={TEAM_DESCRIPTION}
                  checked={draft.participationMode === 'team'}
                  disabled={saving}
                  onCheckedChange={(next) => {
                    void changeTeam(next);
                  }}
                />
              ) : null}
            </div>
          </Panel>
        </div>
      ) : (
        <Panel
          title="给谁做"
          description={type === 'practice' ? PRACTICE_AUDIENCE : '按用户组实时计算参与名单。'}
          actions={type === 'practice' ? (
            <Button type="button" variant="link" size="sm" onClick={() => onNavigateTab('advanced')}>
              管理兑换码
            </Button>
          ) : (
            <Button asChild variant="link" size="sm">
              <a href={domainPath('/user-groups')}>打开我的用户组</a>
            </Button>
          )}
          footer={(
            <p className="text-xs text-fg-muted">
              {type === 'practice' ? '名单外的人也可以用兑换码开放。' : '要加人或删人，去改用户组本身。'}
            </p>
          )}
        >
          <AudienceField
            name="students-audience"
            value={draft.audience}
            onChange={changeAudience}
            allowAll={type !== 'homework'}
            allowRedeemOnly={type === 'practice'}
            allowSchools={false}
            groups={basedOn.value.catalogs.groups}
            attachedGroupIds={attachedGroupIds}
            schools={basedOn.value.catalogs.schools}
            allDescription={allDescription(type)}
            error={audienceError}
            lockedReason={saving ? SAVING_LOCK : null}
          />
        </Panel>
      )}
      {saveError ? <Alert tone="danger">{saveError}</Alert> : null}
      <SaveBar dirtyCount={dirtyCount} saving={saving} onSave={() => { void onSave(); }} onDiscard={discard} />
      {guardDialog}
    </div>
  );
}

export function StudentsTab(props: TeachTabProps) {
  const {
    payload,
    initialSection,
    onManageStudent,
    selectedUid,
    rosterRefreshSignal,
    problemFilter,
    onClearProblemFilter,
    onReturnToOverview,
    initialGroupId,
    onGroupIdChange,
    actorUid = null,
  } = props;
  const caps = effectiveTeachCapabilities(payload.capabilities);
  const { dirtyTabs } = useWorkbenchDirty();
  const isPractice = payload.container.type === 'practice';
  const canEdit = caps.canEditContent;
  const [section, setSection] = useState<StudentsSection>(() => {
    if (!canEdit) return 'roster';
    if (initialSection === 'roster' || problemFilter != null) return 'roster';
    return 'config';
  });
  const [activeControlStudent, setActiveControlStudent] = useState<TeachExamRosterItem | null>(null);
  const [internalRefreshSignal, setInternalRefreshSignal] = useState(0);

  useEffect(() => {
    setActiveControlStudent(null);
  }, [payload.container.id, payload.container.type]);

  useEffect(() => {
    if (!canEdit) {
      setSection('roster');
      return;
    }
    if (initialSection === 'roster' || problemFilter != null) {
      setSection('roster');
    } else if (initialSection === 'config') {
      setSection('config');
    }
  }, [canEdit, initialSection, problemFilter]);

  const supportsExamAnswerControl = contestSupportsExamAnswerControl({
    type: payload.container.type,
    rule: payload.container.rule,
    participationMode: payload.container.participationMode,
    endAt: payload.container.endAt,
    setPublication: payload.container.setPublication ?? null,
  });
  const handleManageStudent = onManageStudent
    ?? (caps.canManageExamAnswers && supportsExamAnswerControl
      ? (student: TeachExamRosterItem) => { setActiveControlStudent(student); }
      : undefined);
  const effectiveSelectedUid = selectedUid !== undefined ? selectedUid : (activeControlStudent?.uid ?? null);
  const effectiveRefreshSignal = (rosterRefreshSignal ?? 0) + internalRefreshSignal;

  const controlSheet = !onManageStudent && activeControlStudent ? (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) setActiveControlStudent(null);
      }}
    >
      <SheetContent side="right" className="md:max-w-lg">
        <SheetHeader>
          <SheetTitle>考生作答控制</SheetTitle>
          <p className="text-xs text-fg-subtle">
            {`${activeControlStudent.realName || activeControlStudent.uname}${activeControlStudent.studentId ? ` · ${activeControlStudent.studentId}` : ''}`}
          </p>
        </SheetHeader>
        <SheetBody viewportLayout="block">
          <div className="px-5 py-4">
            <StudentAnswerControlPanel
              surface="workbench"
              contestId={payload.container.id}
              contestType={payload.container.type}
              contestRule={payload.container.rule}
              contestTitle={payload.container.title}
              contestEndAt={payload.container.endAt}
              participationMode={payload.container.participationMode}
              setPublication={payload.container.setPublication ?? null}
              actorUid={actorUid}
              student={{
                uid: activeControlStudent.uid,
                name: activeControlStudent.realName || activeControlStudent.uname,
                studentId: activeControlStudent.studentId,
                uname: activeControlStudent.uname,
                seatLabel: activeControlStudent.seat?.seatLabel ?? null,
                classroomName: activeControlStudent.seat?.classroomName ?? null,
              }}
              canManageExamAnswers={caps.canManageExamAnswers}
              onRequestClose={() => setActiveControlStudent(null)}
              onStateSynced={() => {
                setInternalRefreshSignal((count) => count + 1);
              }}
            />
          </div>
        </SheetBody>
      </SheetContent>
    </Sheet>
  ) : null;

  if (isPractice) {
    return <LegacyStudentsTab {...props} />;
  }

  if (!canEdit) {
    return (
      <>
        <StudentsRosterView
          payload={payload}
          onManageStudent={handleManageStudent}
          selectedUid={effectiveSelectedUid}
          refreshSignal={effectiveRefreshSignal}
          problemFilter={problemFilter}
          onClearProblemFilter={onClearProblemFilter}
          onReturnToOverview={onReturnToOverview}
          initialGroupId={initialGroupId}
          onGroupIdChange={onGroupIdChange}
        />
        {controlSheet}
      </>
    );
  }

  const switchSection = async (next: StudentsSection) => {
    if (next === section) return;
    if (section === 'config' && dirtyTabs.has('students')) {
      const discard = await confirmDialog('切换分区会丢掉还没保存的参与范围修改。', {
        title: '放弃未保存的修改？',
        confirmLabel: '放弃修改',
        destructive: true,
      });
      if (!discard) return;
    }
    setSection(next);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <MiniTabs<StudentsSection>
          aria-label="学生与权限分区"
          size="md"
          value={section}
          onValueChange={(next) => {
            void switchSection(next);
          }}
          items={[
            { value: 'roster', label: '考生名单' },
            { value: 'config', label: '参与范围和权限' },
          ]}
        />
      </div>
      {section === 'roster' ? (
        <StudentsRosterView
          payload={payload}
          onManageStudent={handleManageStudent}
          selectedUid={effectiveSelectedUid}
          refreshSignal={effectiveRefreshSignal}
          problemFilter={problemFilter}
          onClearProblemFilter={onClearProblemFilter}
          onReturnToOverview={onReturnToOverview}
          initialGroupId={initialGroupId}
          onGroupIdChange={onGroupIdChange}
        />
      ) : payload.container.setPublication != null ? (
        <ConfiguredStudentsTab {...props} />
      ) : (
        <LegacyStudentsTab {...props} />
      )}
      {controlSheet}
    </div>
  );
}
