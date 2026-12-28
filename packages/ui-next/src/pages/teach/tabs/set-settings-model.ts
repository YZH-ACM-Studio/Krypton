import {
  currentDeadlineTerms,
  DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES,
  DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES,
  examPaperQuotasEqual,
  parseSetSettings,
  planPostEndAccessPatch,
  resolvePostEndAccess,
  resolvePostEndPracticeKind,
  SET_PURPOSES,
  type PostEndAccessMode,
  type PostEndCapabilityInput,
  type SetDeadlineTerms,
  type SetPurpose,
  type SetSettings,
} from '@hydrooj/common';
import { parseGroupRefOptions, type GroupRefOption } from '@/components/teach/group-ref-picker';
import { getJson } from '../api';
import { parseTeachWorkbenchPayload, type TeachWorkbenchPayload } from '../model';

function hasOwn(target: object, key: string): boolean {
  return Object.hasOwn(target, key);
}

export const CONTEST_DEFAULTS = {
  allowVirtual: true,
  allowPostContestView: true,
  allowPostContestPractice: true,
  allowPostContestSubmit: true,
  allowViewCode: false,
  allowPrint: false,
};
export type ContestOptions = typeof CONTEST_DEFAULTS;
export const CONTEST_LABELS: Record<keyof ContestOptions, string> = {
  allowVirtual: '允许虚拟参赛',
  allowPostContestView: '结束后允许查看题目',
  allowPostContestPractice: '结束后允许补题',
  allowPostContestSubmit: '结束后允许提交',
  allowViewCode: '允许查看其他参与者代码',
  allowPrint: '允许虚拟打印',
};
export const CONTEST_KEYS = Object.keys(CONTEST_DEFAULTS) as Array<keyof ContestOptions>;
export const INDEPENDENT_CONTEST_OPTION_KEYS = ['allowVirtual', 'allowViewCode', 'allowPrint'] as const;
export type PostEndSettingsContext = PostEndCapabilityInput;

export interface SetBasicInfo {
  title: string;
  content: string;
  beginAt: string | null;
  endAt: string | null;
  maintainer: number[];
  hidden: boolean;
}

export interface SettingsSchoolOption {
  id: string;
  name: string;
  attachable: boolean;
}

export interface SetAudienceState {
  participantScopeMode: 'none' | 'groups' | 'schools';
  participantGroupIds: string[];
  participantSchoolIds: string[];
  _code: string;
  participationMode: 'individual' | 'team';
  participationRevision: number;
  activeTeamCount: number;
  teamModeClearConfirmation: string;
}

export interface SettingsResponse {
  basic?: SetBasicInfo;
  settings: SetSettings;
  revision: number;
  purpose?: SetPurpose;
  rule?: string;
  entryMode: 'open' | 'client_required';
  postExamBufferMinutes: number;
  clientLoginBlockAfterMinutes: number;
  lockAt: string | null;
  contestOptions: ContestOptions;
  langs: string[];
  languageOptions: { value: string; label: string }[];
  groups: GroupRefOption[];
  schools: SettingsSchoolOption[];
  audience?: SetAudienceState;
  legacyAssign: string[];
}

export interface SavedSettings extends SettingsResponse {
  expectedRevision: number;
}

export function parseSavedSettings(raw: unknown, expectedRevision: number): SavedSettings {
  const result = parseResponse(raw);
  if (result.revision !== expectedRevision + 1) throw new Error('服务器返回的设置版本与本次保存不符，请重新读取设置。');
  return { ...result, expectedRevision };
}

export function matchesWorkbenchSettings({ container, paper }: TeachWorkbenchPayload, { revision, settings }: SettingsResponse) {
  if (container.setCodePolicy !== settings.codePolicy) return false;
  if (settings.codePolicy !== 'acm') return paper.revision === revision;
  // ACM has no points revision. Exams and homework carry the settings revision for hint edits.
  return (paper.hintRevision === undefined || paper.hintRevision === revision)
    && examPaperQuotasEqual(paper.examPaperQuotas, settings.draw.quotas);
}

export async function readCurrentWorkbench(type: string, id: string, settings?: SettingsResponse) {
  const raw = await getJson(`/teach/${type}/${id}`, '无法读取最新题单。');
  let latest: TeachWorkbenchPayload;
  try {
    latest = parseTeachWorkbenchPayload(raw);
  } catch (cause) {
    console.error('Invalid teach workbench response', { type, id, cause });
    throw new Error('最新题单数据无效，请重新读取。', { cause });
  }
  if (latest.container.type !== type || latest.container.id !== id) throw new Error('题目集已变化，请重新打开工作台。');
  if (settings && !matchesWorkbenchSettings(latest, settings)) {
    throw new Error('读取期间题单再次变化，请重新读取设置。');
  }
  return latest;
}

export interface LateTier {
  hours: string;
  coefficient: string;
}

export function parseResponse(raw: unknown): SettingsResponse {
  if (typeof raw !== 'object' || raw === null || !('settings' in raw) || !('revision' in raw)) {
    throw new Error('设置响应缺少内容或版本。');
  }
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) {
    throw new Error('设置版本无效。');
  }
  if (!('lockAt' in raw) || (raw.lockAt !== null && (typeof raw.lockAt !== 'string' || !Number.isFinite(Date.parse(raw.lockAt))))) {
    throw new Error('封榜时间无效。');
  }
  const contestOptions = { ...CONTEST_DEFAULTS };
  for (const key of CONTEST_KEYS) {
    if (!(key in raw)) continue;
    const value: unknown = Reflect.get(raw, key);
    if (typeof value !== 'boolean') throw new Error(`${CONTEST_LABELS[key]}的设置无效。`);
    contestOptions[key] = value;
  }
  let purpose: SetPurpose | undefined;
  if (hasOwn(raw, 'purpose') && Reflect.get(raw, 'purpose') !== undefined) {
    const candidate: unknown = Reflect.get(raw, 'purpose');
    if (typeof candidate !== 'string' || !(SET_PURPOSES as readonly string[]).includes(candidate)) {
      throw new Error('题目集类型无效。');
    }
    purpose = candidate as SetPurpose;
  }
  let rule: string | undefined;
  if (hasOwn(raw, 'rule') && Reflect.get(raw, 'rule') !== undefined) {
    const candidate: unknown = Reflect.get(raw, 'rule');
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      throw new Error('题目集赛制无效。');
    }
    rule = candidate;
  }
  let entryMode: 'open' | 'client_required' = 'open';
  if (hasOwn(raw, 'entryMode') && Reflect.get(raw, 'entryMode') !== undefined) {
    const candidate: unknown = Reflect.get(raw, 'entryMode');
    if (candidate !== 'open' && candidate !== 'client_required') {
      throw new Error('进入模式无效。');
    }
    entryMode = candidate;
  }
  let postExamBufferMinutes = DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES;
  if (hasOwn(raw, 'postExamBufferMinutes') && Reflect.get(raw, 'postExamBufferMinutes') !== undefined) {
    const candidate: unknown = Reflect.get(raw, 'postExamBufferMinutes');
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0) {
      throw new Error('考后缓冲时长必须是非负整数分钟。');
    }
    postExamBufferMinutes = candidate;
  }
  let clientLoginBlockAfterMinutes = DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES;
  if (hasOwn(raw, 'clientLoginBlockAfterMinutes') && Reflect.get(raw, 'clientLoginBlockAfterMinutes') !== undefined) {
    const candidate: unknown = Reflect.get(raw, 'clientLoginBlockAfterMinutes');
    if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0) {
      throw new Error('考后封锁与缓冲时长必须是非负整数分钟。');
    }
    clientLoginBlockAfterMinutes = candidate;
  }
  return {
    langs: parseStringList(Reflect.get(raw, 'langs') ?? []),
    languageOptions: parseLanguages(Reflect.get(raw, 'languageOptions') ?? []),
    groups: parseGroups(Reflect.get(raw, 'groups') ?? []),
    schools: parseSchools(Reflect.get(raw, 'schools') ?? []),
    ...(hasOwn(raw, 'audience') && Reflect.get(raw, 'audience') !== undefined
      ? { audience: parseAudience(Reflect.get(raw, 'audience')) }
      : {}),
    legacyAssign: parseStringList(Reflect.get(raw, 'legacyAssign') ?? []),
    ...(hasOwn(raw, 'basic') ? { basic: parseBasicInfo(Reflect.get(raw, 'basic')) } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    ...(rule !== undefined ? { rule } : {}),
    entryMode,
    postExamBufferMinutes,
    clientLoginBlockAfterMinutes,
    settings: parseSetSettings(raw.settings),
    revision: raw.revision,
    lockAt: raw.lockAt,
    contestOptions,
  };
}

function parseBasicInfo(raw: unknown): SetBasicInfo {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('title' in raw) ||
    !('content' in raw) ||
    !('beginAt' in raw) ||
    !('endAt' in raw) ||
    !('maintainer' in raw) ||
    !('hidden' in raw) ||
    typeof raw.title !== 'string' ||
    typeof raw.content !== 'string' ||
    typeof raw.hidden !== 'boolean' ||
    (raw.beginAt !== null && (typeof raw.beginAt !== 'string' || !Number.isFinite(Date.parse(raw.beginAt)))) ||
    (raw.endAt !== null && (typeof raw.endAt !== 'string' || !Number.isFinite(Date.parse(raw.endAt)))) ||
    !Array.isArray(raw.maintainer) ||
    !raw.maintainer.every((uid): uid is number => typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0)
  ) {
    throw new Error('题目集基本信息无效。');
  }
  return {
    title: raw.title,
    content: raw.content,
    hidden: raw.hidden,
    maintainer: raw.maintainer,
    beginAt: raw.beginAt === null ? null : new Date(raw.beginAt).toISOString(),
    endAt: raw.endAt === null ? null : new Date(raw.endAt).toISOString(),
  };
}

function parseAudience(raw: unknown): SetAudienceState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('参与范围数据无效。');
  const row = raw as Record<string, unknown>;
  const mode = row.participantScopeMode;
  if (mode !== 'none' && mode !== 'groups' && mode !== 'schools') throw new Error('参与范围模式无效。');
  const participationMode = row.participationMode === 'team' ? 'team' : row.participationMode === 'individual' || row.participationMode === undefined ? 'individual' : null;
  if (!participationMode) throw new Error('参赛方式无效。');
  const participationRevision = row.participationRevision === undefined ? 0 : row.participationRevision;
  if (typeof participationRevision !== 'number' || !Number.isSafeInteger(participationRevision) || participationRevision < 0) {
    throw new Error('参赛方式版本无效。');
  }
  const activeTeamCount = row.activeTeamCount === undefined ? 0 : row.activeTeamCount;
  if (typeof activeTeamCount !== 'number' || !Number.isSafeInteger(activeTeamCount) || activeTeamCount < 0) {
    throw new Error('队伍数量无效。');
  }
  const clearConfirmation = row.teamModeClearConfirmation === undefined ? '' : row.teamModeClearConfirmation;
  if (typeof clearConfirmation !== 'string') throw new Error('清空队伍确认码无效。');
  const code = row._code === undefined ? '' : row._code;
  if (typeof code !== 'string') throw new Error('邀请码格式无效。');
  return {
    participantScopeMode: mode,
    participantGroupIds: parseStringList(row.participantGroupIds ?? []),
    participantSchoolIds: parseStringList(row.participantSchoolIds ?? []),
    _code: code,
    participationMode,
    participationRevision,
    activeTeamCount,
    teamModeClearConfirmation: clearConfirmation,
  };
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('设置选项格式无效。');
  }
  return value;
}

function parseStringList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error('列表选项无效。');
  return value;
}

function parseLanguages(value: unknown): SettingsResponse['languageOptions'] {
  return records(value).map((row) => {
    if (typeof row.value !== 'string' || typeof row.label !== 'string') throw new Error('编译器选项无效。');
    return { value: row.value, label: row.label };
  });
}

function parseSchools(value: unknown): SettingsSchoolOption[] {
  return records(value).map((row) => {
    const id = hasOwn(row, '_id') ? row._id : row.id;
    if (typeof id !== 'string' || !id || typeof row.name !== 'string') throw new Error('学校选项无效。');
    const attachable = hasOwn(row, 'attachable') && row.attachable !== undefined ? row.attachable : true;
    if (typeof attachable !== 'boolean') throw new Error('学校选项无效。');
    return { id, name: row.name, attachable };
  });
}

function parseGroups(value: unknown): GroupRefOption[] {
  try {
    return parseGroupRefOptions(value, 'groups');
  } catch {
    throw new Error('用户组选项无效。');
  }
}

export function localDate(date: Date): string {
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function tiersOf(settings: Pick<SetSettings, 'late'>): LateTier[] {
  return settings.late.enabled
    ? Object.entries(settings.late.rules).map(([hours, coefficient]) => ({ hours, coefficient: String(coefficient) }))
    : [{ hours: '0', coefficient: '0.8' }];
}

export interface SettingsDraft {
  basic?: SetBasicInfo;
  settings: SetSettings;
  tiers: LateTier[];
  lockTime: string;
  contestOptions: ContestOptions;
  langs: string[];
  postExamBufferMinutes: number | null;
  clientLoginBlockAfterMinutes: number | null;
  postEndAccessOverride: PostEndAccessMode | null;
}

export function draftOf(response: SettingsResponse): SettingsDraft {
  return {
    basic: response.basic,
    settings: response.settings,
    tiers: tiersOf(response.settings),
    lockTime: response.lockAt === null ? '' : localDate(new Date(response.lockAt)),
    contestOptions: response.contestOptions,
    langs: response.langs,
    postExamBufferMinutes: response.postExamBufferMinutes,
    clientLoginBlockAfterMinutes: response.clientLoginBlockAfterMinutes,
    postEndAccessOverride: null,
  };
}

export function deadlineWithTiers(late: SetDeadlineTerms, tiers: LateTier[]): SetDeadlineTerms {
  if (late.enabled) {
    const rules: Record<string, number> = {};
    if (!tiers.length) throw new Error('请至少填写一档迟交扣分。');
    for (const tier of tiers) {
      const hours = Number(tier.hours);
      const coefficient = Number(tier.coefficient);
      if (
        !tier.hours.trim() ||
        !Number.isFinite(hours) ||
        hours < 0 ||
        !tier.coefficient.trim() ||
        !Number.isFinite(coefficient) ||
        coefficient <= 0 ||
        coefficient > 1
      ) {
        throw new Error('迟交小时须不小于 0，得分系数须大于 0 且不超过 1。');
      }
      if (hasOwn(rules, String(hours))) throw new Error('迟交小时数不能重复。');
      rules[String(hours)] = coefficient;
    }
    return { enabled: true, onTimeAt: late.onTimeAt, rules };
  }
  return currentDeadlineTerms(late);
}

export function settingsRequest(draft: SettingsDraft, initial: SettingsResponse, context?: PostEndSettingsContext) {
  let late = deadlineWithTiers(draft.settings.late, draft.tiers);
  const contestOptionPatch: Partial<ContestOptions> = {};
  for (const key of INDEPENDENT_CONTEST_OPTION_KEYS) {
    if (draft.contestOptions[key] !== initial.contestOptions[key]) {
      contestOptionPatch[key] = draft.contestOptions[key];
    }
  }
  const capability: PostEndCapabilityInput = {
    purpose: context?.purpose ?? initial.purpose ?? null,
    rule: context?.rule ?? initial.rule ?? null,
    participationMode: context?.participationMode ?? initial.audience?.participationMode ?? 'individual',
  };
  if (draft.postEndAccessOverride !== null) {
    const practiceKind = resolvePostEndPracticeKind(capability);
    const baseAccess = resolvePostEndAccess({
      practiceKind,
      allowPostContestView: initial.contestOptions.allowPostContestView,
      allowPostContestPractice: initial.contestOptions.allowPostContestPractice,
      allowPostContestSubmit: initial.contestOptions.allowPostContestSubmit,
      late: initial.settings.late,
    });
    if (draft.postEndAccessOverride !== baseAccess) {
      const accessPatch = planPostEndAccessPatch(practiceKind, draft.postEndAccessOverride, late);
      contestOptionPatch.allowPostContestView = accessPatch.allowPostContestView;
      if (accessPatch.allowPostContestPractice !== undefined) {
        contestOptionPatch.allowPostContestPractice = accessPatch.allowPostContestPractice;
      }
      if (accessPatch.allowPostContestSubmit !== undefined) {
        contestOptionPatch.allowPostContestSubmit = accessPatch.allowPostContestSubmit;
      }
      if (accessPatch.late !== undefined) {
        late = accessPatch.late;
      }
    }
  }
  const effectiveEntryMode = capability.participationMode === 'team' ? 'client_required' : initial.entryMode;
  const bufferPatch: { postExamBufferMinutes?: number; clientLoginBlockAfterMinutes?: number } = {};
  if (effectiveEntryMode === 'client_required') {
    if (draft.clientLoginBlockAfterMinutes !== initial.clientLoginBlockAfterMinutes) {
      if (
        draft.clientLoginBlockAfterMinutes === null
        || !Number.isSafeInteger(draft.clientLoginBlockAfterMinutes)
        || draft.clientLoginBlockAfterMinutes < 0
      ) {
        throw new Error('考后封锁与缓冲时长必须是非负整数分钟。');
      }
      bufferPatch.clientLoginBlockAfterMinutes = draft.clientLoginBlockAfterMinutes;
    }
  } else if (draft.postExamBufferMinutes !== initial.postExamBufferMinutes) {
    if (
      draft.postExamBufferMinutes === null
      || !Number.isSafeInteger(draft.postExamBufferMinutes)
      || draft.postExamBufferMinutes < 0
    ) {
      throw new Error('考后缓冲时长必须是非负整数分钟。');
    }
    bufferPatch.postExamBufferMinutes = draft.postExamBufferMinutes;
  }
  const settings = { ...draft.settings, late };
  let basic = draft.basic;
  if (basic) {
    if (!/^.{1,64}$/.test(basic.title.trim())) throw new Error('标题须为 1 到 64 个字符。');
    if ((basic.beginAt === null) !== (basic.endAt === null)) throw new Error('请填写完整的开放和结束时间。');
    if (
      basic.beginAt !== null &&
      basic.endAt !== null &&
      (!Number.isFinite(Date.parse(basic.beginAt)) ||
        !Number.isFinite(Date.parse(basic.endAt)) ||
        Date.parse(basic.beginAt) >= Date.parse(basic.endAt))
    ) {
      throw new Error('结束时间须晚于开放时间。');
    }
    basic = {
      ...basic,
      title: basic.title.trim(),
      beginAt: basic.beginAt === null ? null : new Date(basic.beginAt).toISOString(),
      endAt: basic.endAt === null ? null : new Date(basic.endAt).toISOString(),
    };
  }
  const lockAt =
    draft.lockTime === (initial.lockAt === null ? '' : localDate(new Date(initial.lockAt)))
      ? initial.lockAt
      : draft.lockTime === ''
        ? null
        : new Date(draft.lockTime).toISOString();
  return {
    ...(basic ? { basic } : {}),
    settings: parseSetSettings(settings),
    expectedRevision: initial.revision,
    lockAt,
    langs: draft.langs,
    ...contestOptionPatch,
    ...bufferPatch,
  };
}
