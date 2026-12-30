import { useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES,
  DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES,
  disabledDraw,
  isRecord,
  isTeachType,
  planPostEndAccessPatch,
  readDeadlineTerms,
  resolvePostEndAccess,
  resolvePostEndPracticeKind,
  supportsVirtualContestOption,
  type PostEndAccessMode,
  type PostEndCapabilityInput,
  type PostEndPracticeKind,
  type SetDeadlineTerms,
  SET_CODE_POLICIES,
  SET_FEEDBACK_WHENS,
  SET_ROUND_PICKS,
  SET_OBJECTIVE_REVEALS,
  SET_CODE_REVEALS,
  SET_AFTER_DEADLINE,
  SET_PROGRAM_FILL_CHANNELS,
  SET_CONFIG_TEXT,
  SET_EXPERIENCE_DEFAULTS,
  type SetSettings,
  type SetExperience,
  type TeachTab,
} from '@hydrooj/common';
import { getJson, postJson } from '@/pages/teach/api';
import { confirmDialog } from '@/components/ui/dialog';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Switch } from '@/components/ui/switch';
import { SimpleSelect } from '@/components/ui/select';
import { MultiSelect } from '@/components/ui/multi-select';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { MarkdownEditor } from '@/components/markdown-renderer';
import { useBootstrap } from '@/lib/bootstrap';
import { DangerPanel, SharePanel, useWorkbenchDirty } from '../settings-kit';
import { TeachCollaboratorsPanel } from '../teach-collab-panel';
import type { TeachWorkbenchPayload } from '../model';
import { WorkbenchSaveContext } from '../workbench-save';
import {
  CONTEST_KEYS,
  deadlineWithTiers,
  tiersOf,
  type LateTier,
  draftOf,
  localDate,
  matchesWorkbenchSettings,
  parseResponse,
  parseSavedSettings,
  readCurrentWorkbench,
  settingsRequest,
  type SavedSettings,
  type SettingsDraft,
  type SettingsResponse,
} from './set-settings-model';

const WHEN_LABELS = { immediate: '保存或评测后立即', after_round: '本轮结束后', after_deadline: '统一截止后', after_release: '老师发布后' };
const CODE_LABELS = { highest: '最高分', last: '最后一次', subtask_best: '子任务最高', retry_decay: '重试衰减', acm: 'ACM' };
const CATEGORIES = [
  { value: 'basic', label: '基本信息' },
  { value: 'answer', label: '作答与时间' },
  { value: 'feedback', label: '成绩与反馈' },
  { value: 'advanced', label: '高级规则' },
  { value: 'manage', label: '协作与管理' },
] as const;
type Category = (typeof CATEGORIES)[number]['value'];
const GRID = 'grid min-w-0 gap-5 md:grid-cols-2 xl:grid-cols-3';

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return '保存失败。';
  return SET_CONFIG_TEXT[error.message]?.zh ?? error.message;
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-2 text-sm font-medium text-fg">
      {label}
      {children}
    </label>
  );
}
function Check({
  label,
  note,
  value,
  disabled = false,
  onChange,
}: {
  label: string;
  note?: string;
  value: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex min-w-0 items-start gap-3 text-sm text-fg">
      <Switch className="mt-0.5" aria-label={label} checked={value} disabled={disabled} onCheckedChange={onChange} />
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        {note ? <span className="mt-1 block text-xs font-normal text-fg-muted">{note}</span> : null}
      </span>
    </label>
  );
}
function Choice<T extends string>({
  label,
  value,
  values,
  labels,
  disabledValue,
  onChange,
}: {
  label: string;
  value: T;
  values: readonly T[];
  labels: Record<T, string>;
  disabledValue?: T;
  onChange: (value: T) => void;
}) {
  return (
    <Field label={label}>
      <SimpleSelect
        ariaLabel={label}
        value={value}
        options={values.map((choice) => ({ value: choice, label: labels[choice], disabled: choice === disabledValue }))}
        onValueChange={(next) => {
          const choice = values.find((candidate) => candidate === next);
          if (choice === undefined) throw new TypeError('未知设置选项。');
          onChange(choice);
        }}
      />
    </Field>
  );
}
function hasOwn(target: object, key: string): boolean {
  return Object.hasOwn(target, key);
}

function isNonNegativeSafeInt(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

function capabilityOf(
  type: string,
  response: SettingsResponse,
  workbench?: TeachWorkbenchPayload,
): PostEndCapabilityInput {
  const purpose = response.purpose
    ?? (type === 'homework' ? 'homework' : type === 'exam' ? 'exam' : type === 'acm' || type === 'oi' ? 'contest' : null);
  const rule = response.rule
    ?? workbench?.container.rule
    ?? (type === 'acm' || type === 'oi' || type === 'homework' || type === 'exam' ? type : null);
  const participationMode = response.audience?.participationMode ?? workbench?.container.participationMode ?? 'individual';
  return { purpose, rule, participationMode };
}

function PostEndAccessField({
  value,
  practiceKind,
  practiceDisabled = false,
  practiceDisabledNote,
  onChange,
}: {
  value: PostEndAccessMode;
  practiceKind: PostEndPracticeKind;
  practiceDisabled?: boolean;
  practiceDisabledNote?: string;
  onChange: (value: PostEndAccessMode) => void;
}) {
  const groupName = useId();
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium text-fg">结束后题目访问</span>
      <RadioGroup orientation="horizontal" aria-label="结束后题目访问">
        <RadioGroupItem
          name={groupName}
          label="禁止查看"
          checked={value === 'hidden'}
          onChange={() => onChange('hidden')}
        />
        <RadioGroupItem
          name={groupName}
          label="仅查看"
          checked={value === 'view_only'}
          onChange={() => onChange('view_only')}
        />
        {practiceKind !== 'none' ? (
          <RadioGroupItem
            name={groupName}
            label="允许自由补题（不计入正式成绩）"
            checked={value === 'practice'}
            disabled={practiceDisabled}
            onChange={() => onChange('practice')}
          />
        ) : null}
      </RadioGroup>
      {practiceKind === 'none' ? (
        <p className="text-xs text-fg-muted">当前题目集类型不支持自由补题，仅可控制结束后是否允许查看题目。</p>
      ) : practiceDisabled && practiceDisabledNote ? (
        <p className="text-xs text-fg-muted">{practiceDisabledNote}</p>
      ) : (
        <p className="text-xs text-fg-muted">自由补题在结束后允许继续提交练习，不计入正式成绩或榜单。</p>
      )}
    </div>
  );
}

function validateDeadlineCutoff(
  late: SetDeadlineTerms,
  beginAt?: string | null,
  endAt?: string | null,
): string | null {
  if (!late.enabled) return null;
  const onTime = late.onTimeAt.getTime();
  if (!Number.isFinite(onTime)) return '请填写有效的按时提交截止时间。';
  if (beginAt && Number.isFinite(Date.parse(beginAt)) && onTime <= Date.parse(beginAt)) {
    return '按时提交截止须晚于开放时间。';
  }
  if (endAt && Number.isFinite(Date.parse(endAt)) && onTime >= Date.parse(endAt)) {
    return '按时提交截止须早于统一结束时间。';
  }
  return null;
}

function FormalLateFields({
  late,
  savedLate,
  setLate,
  tiers,
  setTiers,
  disabled = false,
  note,
  footer,
}: {
  late: SetDeadlineTerms;
  savedLate?: SetDeadlineTerms;
  setLate: (value: SetDeadlineTerms) => void;
  tiers: LateTier[];
  setTiers: (value: LateTier[]) => void;
  disabled?: boolean;
  note?: string;
  footer?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 border-t border-line-subtle pt-4">
      <Check
        label="允许正式迟交"
        note={note ?? '在统一结束时间前按扣分规则计入正式成绩，可与个人限时并存。'}
        value={late.enabled}
        disabled={disabled}
        onChange={(on) => {
          if (on) {
            if (savedLate?.enabled) {
              setLate(savedLate);
              setTiers(tiersOf({ late: savedLate }));
            } else {
              setLate({ enabled: true, onTimeAt: new Date(Number.NaN), rules: { 0: 0.8 } });
              if (!tiers.length) setTiers([{ hours: '0', coefficient: '0.8' }]);
            }
          } else {
            const restored: SetDeadlineTerms = savedLate && !savedLate.enabled && savedLate.practice
              ? { enabled: false, practice: true }
              : { enabled: false };
            setLate(restored);
            setTiers(tiersOf({ late: restored }));
          }
        }}
      />
      {late.enabled ? (
        <>
          <Field label="按时提交截止">
            <Input
              aria-label="按时提交截止"
              type="datetime-local"
              value={localDate(late.onTimeAt)}
              onChange={(event) => {
                if (late.enabled) setLate({ ...late, onTimeAt: new Date(event.currentTarget.value) });
              }}
            />
          </Field>
          <p className="text-xs text-fg-muted">统一结束时间仍是最终截止，正式迟交只延续当前轮。</p>
          {tiers.map((tier, index) => (
            <div key={index} className="grid items-end gap-3 sm:grid-cols-3">
              <Field label="超过小时数">
                <Input
                  aria-label={`第 ${index + 1} 档超过小时数`}
                  type="number"
                  min={0}
                  value={tier.hours}
                  onChange={(event) =>
                    setTiers(tiers.map((row, offset) => (offset === index ? { ...row, hours: event.currentTarget.value } : row)))
                  }
                />
              </Field>
              <Field label="得分系数">
                <Input
                  aria-label={`第 ${index + 1} 档得分系数`}
                  type="number"
                  min={0}
                  max={1}
                  step={0.01}
                  value={tier.coefficient}
                  onChange={(event) =>
                    setTiers(tiers.map((row, offset) => (offset === index ? { ...row, coefficient: event.currentTarget.value } : row)))
                  }
                />
              </Field>
              <Button variant="ghost" onClick={() => setTiers(tiers.filter((_, offset) => offset !== index))}>
                删除第 {index + 1} 档
              </Button>
            </div>
          ))}
          <div>
            <Button variant="secondary" onClick={() => setTiers([...tiers, { hours: '', coefficient: '0.5' }])}>
              增加扣分档
            </Button>
          </div>
        </>
      ) : null}
      {footer}
    </div>
  );
}

function readLegacyDeadline(raw: unknown) {
  if (
    !raw
    || typeof raw !== 'object'
    || !('late' in raw)
    || !('revision' in raw)
    || typeof raw.revision !== 'number'
    || !Number.isSafeInteger(raw.revision)
    || raw.revision < 1
    || !('beginAt' in raw)
    || typeof raw.beginAt !== 'string'
    || !Number.isFinite(Date.parse(raw.beginAt))
  ) {
    throw new Error('截止与赛后设置响应无效。');
  }
  const endAt = 'endAt' in raw && typeof raw.endAt === 'string' && Number.isFinite(Date.parse(raw.endAt))
    ? raw.endAt
    : null;
  let entryMode: 'open' | 'client_required' = 'open';
  if (hasOwn(raw, 'entryMode') && Reflect.get(raw, 'entryMode') !== undefined) {
    const mode: unknown = Reflect.get(raw, 'entryMode');
    if (mode !== 'open' && mode !== 'client_required') throw new Error('进入模式无效。');
    entryMode = mode;
  }
  let postExamBufferMinutes = DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES;
  if (hasOwn(raw, 'postExamBufferMinutes') && Reflect.get(raw, 'postExamBufferMinutes') !== undefined) {
    const value: unknown = Reflect.get(raw, 'postExamBufferMinutes');
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('考后缓冲时长必须是非负整数分钟。');
    }
    postExamBufferMinutes = value;
  }
  let clientLoginBlockAfterMinutes = DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES;
  if (hasOwn(raw, 'clientLoginBlockAfterMinutes') && Reflect.get(raw, 'clientLoginBlockAfterMinutes') !== undefined) {
    const value: unknown = Reflect.get(raw, 'clientLoginBlockAfterMinutes');
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('考后封锁与缓冲时长必须是非负整数分钟。');
    }
    clientLoginBlockAfterMinutes = value;
  }
  let allowPostContestView = true;
  if (hasOwn(raw, 'allowPostContestView') && Reflect.get(raw, 'allowPostContestView') !== undefined) {
    const value: unknown = Reflect.get(raw, 'allowPostContestView');
    if (typeof value !== 'boolean') throw new Error('结束后题目访问设置无效。');
    allowPostContestView = value;
  }
  let allowPostContestSubmit = true;
  if (hasOwn(raw, 'allowPostContestSubmit') && Reflect.get(raw, 'allowPostContestSubmit') !== undefined) {
    const value: unknown = Reflect.get(raw, 'allowPostContestSubmit');
    if (typeof value !== 'boolean') throw new Error('结束后提交设置无效。');
    allowPostContestSubmit = value;
  }
  return {
    late: readDeadlineTerms(raw.late),
    revision: raw.revision,
    beginAt: raw.beginAt,
    endAt,
    pending: 'pending' in raw && raw.pending === true,
    entryMode,
    postExamBufferMinutes,
    clientLoginBlockAfterMinutes,
    allowPostContestView,
    allowPostContestSubmit,
  };
}

export function LegacyExamDeadline({
  id,
  onDirtyChange,
  onSaved,
}: {
  id: string;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: () => void;
}) {
  const url = `/teach/exam/${id}/set-settings`;
  const [saved, setSaved] = useState<ReturnType<typeof readLegacyDeadline> | null>(null);
  const [late, setLate] = useState<SetDeadlineTerms>({ enabled: false });
  const [tiers, setTiers] = useState<LateTier[]>([]);
  const [bufferMinutes, setBufferMinutes] = useState<number | null>(DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES);
  const [postEndAccessOverride, setPostEndAccessOverride] = useState<PostEndAccessMode | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const workbenchSave = useContext(WorkbenchSaveContext);
  const [version, reload] = useState(0);
  const initialBuffer = saved
    ? saved.entryMode === 'client_required'
      ? saved.clientLoginBlockAfterMinutes
      : saved.postExamBufferMinutes
    : DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES;
  const baseAccess: PostEndAccessMode = saved
    ? resolvePostEndAccess({
        practiceKind: 'set_practice',
        allowPostContestView: saved.allowPostContestView,
        allowPostContestSubmit: saved.allowPostContestSubmit,
        late: saved.late,
      })
    : 'view_only';
  const effectiveAccess = postEndAccessOverride ?? baseAccess;
  const dirty = saved !== null && (
    JSON.stringify([late, tiers]) !== JSON.stringify([saved.late, tiersOf(saved)])
    || postEndAccessOverride !== null
    || bufferMinutes !== initialBuffer
  );
  const { guardDialog } = useUnsavedChangesGuard(dirty || busy);
  useEffect(() => {
    onDirtyChange?.(dirty || busy);
    return () => onDirtyChange?.(false);
  }, [dirty, busy, onDirtyChange]);
  useEffect(() => {
    let active = true;
    setSaved(null);
    getJson(url, '无法读取截止与赛后设置。').then(readLegacyDeadline).then((result) => {
      if (!active) return;
      setSaved(result);
      setLate(result.late);
      setTiers(tiersOf(result));
      setBufferMinutes(result.entryMode === 'client_required' ? result.clientLoginBlockAfterMinutes : result.postExamBufferMinutes);
      setPostEndAccessOverride(null);
      setError('');
    }).catch((cause: unknown) => {
      if (active) setError(errorText(cause));
    });
    return () => {
      active = false;
    };
  }, [url, version]);
  async function save() {
    if (!saved || busy || workbenchSave?.paused) return;
    const cutoffError = validateDeadlineCutoff(late, saved.beginAt, saved.endAt);
    if (cutoffError) {
      setError(cutoffError);
      return;
    }
    const bufferChanged = bufferMinutes !== initialBuffer;
    if (bufferChanged && !isNonNegativeSafeInt(bufferMinutes)) {
      setError(saved.entryMode === 'client_required' ? '考后封锁与缓冲时长必须是非负整数分钟。' : '考后缓冲时长必须是非负整数分钟。');
      return;
    }
    let nextLate: SetDeadlineTerms;
    const extra: Record<string, unknown> = {};
    try {
      nextLate = deadlineWithTiers(late, tiers);
      if (postEndAccessOverride !== null && postEndAccessOverride !== baseAccess) {
        const accessPatch = planPostEndAccessPatch('set_practice', postEndAccessOverride, nextLate);
        extra.allowPostContestView = accessPatch.allowPostContestView;
        if (accessPatch.allowPostContestSubmit !== undefined) {
          extra.allowPostContestSubmit = accessPatch.allowPostContestSubmit;
        }
        if (accessPatch.late !== undefined) {
          nextLate = accessPatch.late;
        }
      }
    } catch (cause: unknown) {
      setError(errorText(cause));
      return;
    }
    if (bufferChanged && bufferMinutes !== null) {
      if (saved.entryMode === 'client_required') extra.clientLoginBlockAfterMinutes = bufferMinutes;
      else extra.postExamBufferMinutes = bufferMinutes;
    }
    setBusy(true);
    const finishSave = workbenchSave?.begin();
    try {
      const result = readLegacyDeadline(
        await postJson(url, { expectedRevision: saved.revision, late: nextLate, ...extra }, '保存失败'),
      );
      setSaved(result);
      setLate(result.late);
      setTiers(tiersOf(result));
      setBufferMinutes(result.entryMode === 'client_required' ? result.clientLoginBlockAfterMinutes : result.postExamBufferMinutes);
      setPostEndAccessOverride(null);
      setError('');
      onSaved?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      finishSave?.();
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col items-start gap-2">
      {error ? (
        <Alert tone="danger" action={<Button onClick={() => reload(version + 1)}>重新读取</Button>}>
          {error}
        </Alert>
      ) : null}
      {saved ? (
        <fieldset className="w-full" disabled={busy}>
          <Panel title="截止与赛后">
            <div className="flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                <NumberField
                  label={saved.entryMode === 'client_required' ? '考后封锁与缓冲（分钟）' : '考后缓冲（分钟）'}
                  value={bufferMinutes}
                  min={0}
                  step={1}
                  onChange={(value) => {
                    setBufferMinutes(value);
                    setError('');
                  }}
                />
                <p className="text-xs text-fg-muted">
                  {saved.entryMode === 'client_required'
                    ? '客户端场次的考后封锁与考后缓冲共用同一时长；填 0 表示到点立即解除，不设额外缓冲。'
                    : '统一截止后延迟开放赛后反馈、自由补题与答案的分钟数（填 0 表示不延迟）；不影响学生访问 OJ 其他页面。'}
                </p>
              </div>
              <PostEndAccessField
                value={effectiveAccess}
                practiceKind="set_practice"
                practiceDisabled={late.enabled}
                practiceDisabledNote="开启正式迟交时不能同时开启自由补题；如需自由补题，请先关闭正式迟交。"
                onChange={(mode) => {
                  setPostEndAccessOverride(mode === baseAccess ? null : mode);
                  setError('');
                }}
              />
              <FormalLateFields
                late={late}
                savedLate={saved.late}
                setLate={(next) => {
                  setLate(next);
                  setError('');
                }}
                tiers={tiers}
                setTiers={(next) => {
                  setTiers(next);
                  setError('');
                }}
                disabled={effectiveAccess === 'practice'}
                note={
                  effectiveAccess === 'practice'
                    ? '已开启自由补题，不能同时开启正式迟交；请先将结束后题目访问切换为「仅查看」或「禁止查看」。'
                    : undefined
                }
                footer={(
                  <div>
                    <Button onClick={() => { void save(); }} disabled={!saved.pending && !dirty}>
                      {saved.pending ? '重试成绩重算' : '保存截止与赛后设置'}
                    </Button>
                  </div>
                )}
              />
            </div>
          </Panel>
        </fieldset>
      ) : null}
      {guardDialog}
    </div>
  );
}

export function personalLimitMinutesOf(hours: number | null): number | null {
  if (hours === null) return null;
  const minutes = hours * 60;
  const nearestInt = Math.round(minutes);
  return Math.abs(minutes - nearestInt) < 1e-6 ? nearestInt : minutes;
}

function isPositiveSafeIntMinutes(minutes: number | null): minutes is number {
  return minutes !== null && Number.isSafeInteger(minutes) && minutes >= 1;
}

function NumberField({
  label,
  value,
  min = 0,
  step,
  onChange,
}: {
  label: string;
  value: number | null;
  min?: number;
  step?: number;
  onChange: (value: number | null) => void;
}) {
  return (
    <Field label={label}>
      <Input
        type="number"
        aria-label={label}
        min={min}
        step={step}
        value={value === null || Number.isNaN(value) ? '' : value}
        onChange={(event) => onChange(event.currentTarget.value === '' ? null : Number(event.currentTarget.value))}
      />
    </Field>
  );
}
interface AutosaveDraftIssue {
  area: 'basic' | 'time' | 'lockAt' | 'retake' | 'buffer' | 'other';
  category: Category | null;
  severity: 'incomplete' | 'invalid';
  message: string;
}

function DraftIssueNotice({ issue, className }: { issue: AutosaveDraftIssue; className?: string }) {
  const toneClass = issue.severity === 'invalid' ? 'text-danger-fg' : 'text-warning-fg';
  return (
    <p
      role={issue.severity === 'invalid' ? 'alert' : undefined}
      className={className ? `${className} text-xs ${toneClass}` : `text-xs ${toneClass}`}
    >
      {issue.message}
    </p>
  );
}

function autosaveDraftIssue(
  draft: SettingsDraft,
  initial: SettingsResponse,
  capability: PostEndCapabilityInput,
): AutosaveDraftIssue | null {
  const basic = draft.basic;
  if (basic) {
    if (!/^.{1,64}$/.test(basic.title.trim())) {
      return {
        area: 'basic',
        category: 'basic',
        severity: 'incomplete',
        message: '请填写 1 到 64 个字符的题目集名称，填写完成后将自动保存。',
      };
    }
    if ((basic.beginAt === null) !== (basic.endAt === null)) {
      return {
        area: 'time',
        category: 'answer',
        severity: 'incomplete',
        message: '请填写完整的开放和结束时间，填写完成后将自动保存。',
      };
    }
    if (
      basic.beginAt !== null &&
      basic.endAt !== null &&
      (!Number.isFinite(Date.parse(basic.beginAt)) ||
        !Number.isFinite(Date.parse(basic.endAt)) ||
        Date.parse(basic.beginAt) >= Date.parse(basic.endAt))
    ) {
      return {
        area: 'time',
        category: 'answer',
        severity: 'invalid',
        message: '结束时间须晚于开放时间，修正后将自动保存。',
      };
    }
    if (draft.lockTime !== '') {
      const initialLockTime = initial.lockAt === null ? '' : localDate(new Date(initial.lockAt));
      const effectiveLockAt = draft.lockTime === initialLockTime && initial.lockAt !== null
        ? initial.lockAt
        : draft.lockTime;
      const lockMs = Date.parse(effectiveLockAt);
      const beginMs = basic.beginAt === null ? null : Date.parse(basic.beginAt);
      const endMs = basic.endAt === null ? null : Date.parse(basic.endAt);
      if (!Number.isFinite(lockMs) || beginMs === null || endMs === null || lockMs < beginMs || lockMs >= endMs) {
        return {
          area: 'lockAt',
          category: 'answer',
          severity: 'invalid',
          message: '已设置的封榜时间不在当前开放时间窗口内，请先清除封榜时间后再保存。',
        };
      }
    }
  }
  const retake = draft.settings.retake;
  if (retake.extra > 0 && retake.onlyAfterFail && retake.passScore === null) {
    return {
      area: 'retake',
      category: 'advanced',
      severity: 'invalid',
      message: '开启「只有不及格才能重做」且允许重做前，请先在「成绩与反馈」设置及格线，或关闭「只有不及格才能重做」。',
    };
  }
  const limitHours = draft.settings.personalLimit.hours;
  if (limitHours !== null && !isPositiveSafeIntMinutes(personalLimitMinutesOf(limitHours))) {
    return {
      area: 'time',
      category: 'answer',
      severity: 'invalid',
      message: '个人限时须为正整数分钟，修正后将自动保存。',
    };
  }
  const effectiveEntryMode = capability.participationMode === 'team' ? 'client_required' : initial.entryMode;
  if (effectiveEntryMode === 'client_required') {
    if (draft.clientLoginBlockAfterMinutes !== initial.clientLoginBlockAfterMinutes
      && !isNonNegativeSafeInt(draft.clientLoginBlockAfterMinutes)) {
      return {
        area: 'buffer',
        category: 'answer',
        severity: 'invalid',
        message: '考后封锁与缓冲时长必须是非负整数分钟，修正后将自动保存。',
      };
    }
  } else if (draft.postExamBufferMinutes !== initial.postExamBufferMinutes
    && !isNonNegativeSafeInt(draft.postExamBufferMinutes)) {
    return {
      area: 'buffer',
      category: 'answer',
      severity: 'invalid',
      message: '考后缓冲时长必须是非负整数分钟，修正后将自动保存。',
    };
  }
  try {
    settingsRequest(
      {
        ...draft,
        settings: { ...draft.settings, late: initial.settings.late },
        tiers: tiersOf(initial.settings),
      },
      initial,
      capability,
    );
  } catch (caught: unknown) {
    return { area: 'other', category: null, severity: 'invalid', message: `${errorText(caught)} 修正后将自动保存。` };
  }
  return null;
}

export function SetSettingsTab({
  payload,
  onSaved,
  onRefresh,
  onNavigateTab,
}: {
  payload: TeachWorkbenchPayload;
  onSaved?: (result: SavedSettings) => void;
  onRefresh?: (payload: TeachWorkbenchPayload) => void;
  onNavigateTab?: (tab: TeachTab) => void;
}) {
  const { setTabDirty } = useWorkbenchDirty();
  const onDirtyChange = useCallback((dirty: boolean) => setTabDirty('settings', dirty), [setTabDirty]);
  return (
    <SetAdvancedSettings
      type={payload.container.type}
      id={payload.container.id}
      workbench={payload}
      onDirtyChange={onDirtyChange}
      onSaved={onSaved}
      onRefresh={onRefresh}
      onNavigateTab={onNavigateTab}
    />
  );
}

export function SetAdvancedSettings({
  type,
  id,
  onDirtyChange,
  workbench,
  onSaved,
  onRefresh,
  onNavigateTab,
}: {
  type: string;
  id: string;
  workbench?: TeachWorkbenchPayload;
  onRefresh?: (payload: TeachWorkbenchPayload) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (result: SavedSettings) => void;
  onNavigateTab?: (tab: TeachTab) => void;
}) {
  const locale = useBootstrap().user.viewLang;
  const [loaded, setLoaded] = useState<SettingsResponse | null>(null);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [deadlineDraft, setDeadlineDraft] = useState<{ late: SetDeadlineTerms; tiers: LateTier[] } | null>(null);
  const [deadlineError, setDeadlineError] = useState<string | null>(null);
  const [category, setCategory] = useState<Category>('basic');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const workbenchSave = useContext(WorkbenchSaveContext);
  const autosavePaused = workbenchSave?.paused;
  const [loadAttempt, setLoadAttempt] = useState(0);
  const activeRequest = useRef(false);
  const clearPointsRevision = useRef<number | null>(null);
  const mounted = useRef(true);
  const loadedRef = useRef(loaded);
  const draftRef = useRef(draft);
  const deadlineRef = useRef(deadlineDraft);
  loadedRef.current = loaded;
  draftRef.current = draft;
  deadlineRef.current = deadlineDraft;
  const fingerprint = JSON.stringify(draft);
  const dirty = loaded !== null && draft !== null && fingerprint !== JSON.stringify(draftOf(loaded));
  const deadlineDirty = loaded !== null
    && deadlineDraft !== null
    && JSON.stringify(deadlineDraft) !== JSON.stringify({ late: loaded.settings.late, tiers: tiersOf(loaded.settings) });
  const { guardDialog } = useUnsavedChangesGuard(dirty || deadlineDirty || saving);
  useEffect(() => {
    onDirtyChange?.(dirty || deadlineDirty || saving);
    return () => onDirtyChange?.(false);
  }, [dirty, deadlineDirty, saving, onDirtyChange]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    setLoaded(null);
    setDraft(null);
    setDeadlineDraft(null);
    setDeadlineError(null);
    setError(null);
    clearPointsRevision.current = null;
    getJson(`/teach/${type}/${id}/set-settings`, '无法读取题目集设置。')
      .then(async (raw) => {
        const result = parseResponse(raw);
        if (cancelled) return;
        if (workbench && !matchesWorkbenchSettings(workbench, result)) {
          const current = await readCurrentWorkbench(type, id, result);
          if (cancelled) return;
          onRefresh?.(current);
        }
        setLoaded(result);
        setDraft(draftOf(result));
        setDeadlineDraft({ late: result.settings.late, tiers: tiersOf(result.settings) });
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(errorText(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [type, id, loadAttempt]);

  async function save(action: 'autosave' | 'releaseGrades' | 'commitDeadline' | 'repairDraw' = 'autosave') {
    const releaseGrades = action === 'releaseGrades';
    const commitDeadline = action === 'commitDeadline';
    const initial = loadedRef.current;
    const snapshot = draftRef.current;
    const deadline = deadlineRef.current;
    if (!initial || !snapshot || activeRequest.current || autosavePaused) return;
    if (
      snapshot.settings.personalLimit.hours !== null &&
      !isPositiveSafeIntMinutes(personalLimitMinutesOf(snapshot.settings.personalLimit.hours))
    ) {
      setError('个人限时须为正整数分钟。');
      return;
    }
    if (commitDeadline && deadline) {
      const cutoffError = validateDeadlineCutoff(
        deadline.late,
        snapshot.basic?.beginAt ?? initial.basic?.beginAt,
        snapshot.basic?.endAt ?? initial.basic?.endAt,
      );
      if (cutoffError) {
        setDeadlineError(cutoffError);
        return;
      }
      try {
        deadlineWithTiers(deadline.late, deadline.tiers);
      } catch (caught: unknown) {
        setDeadlineError(errorText(caught));
        return;
      }
    }
    const sent = JSON.stringify(snapshot);
    const sentDeadline = commitDeadline ? JSON.stringify(deadline) : null;
    const deadlineWasClean = JSON.stringify(deadline) === JSON.stringify({ late: initial.settings.late, tiers: tiersOf(initial.settings) });
    const capability = capabilityOf(type, initial, workbench);
    activeRequest.current = true;
    const finishSave = workbenchSave?.begin();
    setSaving(true);
    setError(null);
    if (commitDeadline) setDeadlineError(null);
    try {
      const candidate: SettingsDraft = {
        ...snapshot,
        settings: {
          ...snapshot.settings,
          ...(commitDeadline && deadline ? { late: deadline.late } : { late: initial.settings.late }),
          ...(releaseGrades ? { feedback: { ...snapshot.settings.feedback, gradesReleased: true } } : {}),
        },
        tiers: commitDeadline && deadline ? deadline.tiers : tiersOf(initial.settings),
      };
      const request = action === 'repairDraw'
        ? { expectedRevision: initial.revision, settings: { ...initial.settings, draw: disabledDraw() } }
        : settingsRequest(candidate, initial, capability);
      const confirmClearPointsRevision = initial.settings.codePolicy !== 'acm' && candidate.settings.codePolicy === 'acm'
        ? clearPointsRevision.current : null;
      const rawResponse = await postJson(`/teach/${type}/${id}/set-settings`, {
        ...request,
        ...(confirmClearPointsRevision !== null ? { confirmClearPointsRevision } : {}),
      }, '保存失败');
      const response = parseSavedSettings(rawResponse, request.expectedRevision);
      if (!mounted.current) return;
      if (action === 'repairDraw' && (response.settings.codePolicy !== 'acm' || response.settings.draw.enabled)) {
        throw new Error('服务器未确认关闭随机抽题，请重新读取设置。');
      }
      const rawRecord = isRecord(rawResponse) ? rawResponse : null;
      const mergedContestOptions = { ...response.contestOptions };
      if (rawRecord) {
        for (const key of CONTEST_KEYS) {
          if (!hasOwn(rawRecord, key)) mergedContestOptions[key] = initial.contestOptions[key];
        }
      }
      const result: SavedSettings = {
        ...response,
        purpose: rawRecord && hasOwn(rawRecord, 'purpose') ? response.purpose : initial.purpose,
        rule: rawRecord && hasOwn(rawRecord, 'rule') ? response.rule : initial.rule,
        entryMode: rawRecord && hasOwn(rawRecord, 'entryMode') ? response.entryMode : initial.entryMode,
        postExamBufferMinutes: rawRecord && hasOwn(rawRecord, 'postExamBufferMinutes')
          ? response.postExamBufferMinutes
          : initial.postExamBufferMinutes,
        clientLoginBlockAfterMinutes: rawRecord && hasOwn(rawRecord, 'clientLoginBlockAfterMinutes')
          ? response.clientLoginBlockAfterMinutes
          : initial.clientLoginBlockAfterMinutes,
        contestOptions: mergedContestOptions,
        languageOptions: initial.languageOptions,
        groups: initial.groups,
        schools: initial.schools,
      };
      loadedRef.current = result;
      setLoaded(result);
      // A response confirms only its own snapshot. Edits made in flight are saved next.
      if (JSON.stringify(draftRef.current) === sent) {
        draftRef.current = draftOf(result);
        setDraft(draftRef.current);
      } else if (draftRef.current) {
        const pending = draftRef.current;
        const committedSettings = commitDeadline
          ? {
              ...pending.settings,
              late: result.settings.late,
              feedback: releaseGrades
                ? { ...pending.settings.feedback, gradesReleased: result.settings.feedback.gradesReleased }
                : pending.settings.feedback,
            }
          : releaseGrades
            ? {
                ...pending.settings,
                feedback: { ...pending.settings.feedback, gradesReleased: result.settings.feedback.gradesReleased },
              }
            : {
                ...pending.settings,
                late: result.settings.late,
              };
        draftRef.current = {
          ...pending,
          settings: committedSettings,
          ...(commitDeadline ? { tiers: tiersOf(result.settings) } : {}),
          postExamBufferMinutes: pending.postExamBufferMinutes === snapshot.postExamBufferMinutes
            ? result.postExamBufferMinutes
            : pending.postExamBufferMinutes,
          clientLoginBlockAfterMinutes: pending.clientLoginBlockAfterMinutes === snapshot.clientLoginBlockAfterMinutes
            ? result.clientLoginBlockAfterMinutes
            : pending.clientLoginBlockAfterMinutes,
          postEndAccessOverride: pending.postEndAccessOverride === snapshot.postEndAccessOverride
            ? null
            : pending.postEndAccessOverride,
        };
        setDraft(draftRef.current);
      }
      if ((commitDeadline && JSON.stringify(deadlineRef.current) === sentDeadline) || (!commitDeadline && deadlineWasClean)) {
        const nextDeadline = { late: result.settings.late, tiers: tiersOf(result.settings) };
        deadlineRef.current = nextDeadline;
        setDeadlineDraft(nextDeadline);
      }
      onSaved?.(result);
    } catch (caught: unknown) {
      console.error('Problem set settings save failed', { type, id, revision: initial.revision, cause: caught });
      if (mounted.current) {
        if (commitDeadline) setDeadlineError(errorText(caught));
        else setError(errorText(caught));
      }
    } finally {
      finishSave?.();
      activeRequest.current = false;
      if (mounted.current) setSaving(false);
    }
  }
  const loadedCapability = loaded ? capabilityOf(type, loaded, workbench) : null;
  const draftIssue = dirty && loaded && draft && loadedCapability ? autosaveDraftIssue(draft, loaded, loadedCapability) : null;
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!dirty || saving || error || draftIssue || autosavePaused) return;
    const timer = window.setTimeout(() => {
      void saveRef.current();
    }, 800);
    return () => window.clearTimeout(timer);
  }, [dirty, fingerprint, saving, error, draftIssue, autosavePaused]);

  if (!loaded || !draft) {
 return (
      <div className="flex flex-col items-start gap-3">
        {error ? (
          <>
            <Alert tone="danger">{error}</Alert>
            <Button variant="secondary" onClick={() => setLoadAttempt((value) => value + 1)}>
              重新读取
            </Button>
          </>
        ) : (
          <p className="text-sm text-fg-muted">正在读取设置…</p>
        )}
      </div>
    );
}
  if (loaded.settings.codePolicy === 'acm' && loaded.settings.draw.enabled) {
    return (
      <div className="grid gap-3">
        <Alert
          tone="warning"
          action={workbench?.container.setPublication === 'published' ? undefined : (
            <Button
              variant="secondary"
              disabled={saving}
              onClick={async () => {
                const confirmed = await confirmDialog('将删除随机池和抽题配额，保留全部题目与 ACM 计分。', {
                  title: '关闭草稿中的随机抽题？', confirmLabel: '关闭随机抽题', destructive: true,
                });
                if (confirmed && mounted.current && loadedRef.current === loaded) await save('repairDraw');
              }}
            >
              关闭随机抽题
            </Button>
          )}
        >
          题目集同时启用了 ACM 计分和随机抽题。请先关闭随机抽题，再调整其他设置。
        </Alert>
        {error ? (
          <Alert tone="danger" action={<Button variant="secondary" onClick={() => setLoadAttempt((value) => value + 1)}>重新读取</Button>}>
            {error}
          </Alert>
        ) : null}
        {guardDialog}
      </div>
    );
  }
  const current = draft.settings;
  const hasWithdrawn = workbench?.paper.problems.some((problem) => problem.excluded);
  const basic = draft.basic;
  const feedback = current.feedback;
  const retake = current.retake;
  const experience = current.experience ?? SET_EXPERIENCE_DEFAULTS;
  const capability = capabilityOf(type, loaded, workbench);
  const practiceKind = resolvePostEndPracticeKind(capability);
  const supportsVirtual = supportsVirtualContestOption(capability);
  const effectiveEntryMode = capability.participationMode === 'team' ? 'client_required' : loaded.entryMode;
  const basePostEndAccess = resolvePostEndAccess({
    practiceKind,
    allowPostContestView: loaded.contestOptions.allowPostContestView,
    allowPostContestPractice: loaded.contestOptions.allowPostContestPractice,
    allowPostContestSubmit: loaded.contestOptions.allowPostContestSubmit,
    late: loaded.settings.late,
  });
  const effectivePostEndAccess = draft.postEndAccessOverride ?? basePostEndAccess;
  const activeDeadline = deadlineDraft ?? { late: current.late, tiers: draft.tiers };
  const practiceDisabled = practiceKind === 'set_practice' && (activeDeadline.late.enabled || loaded.settings.late.enabled);
  const formalLateDisabled = practiceKind === 'set_practice' && effectivePostEndAccess === 'practice';
  function update(next: SettingsDraft) {
    setDraft(next);
    setError(null);
  }
  function selectPostEndAccess(mode: PostEndAccessMode) {
    update({ ...draft!, postEndAccessOverride: mode === basePostEndAccess ? null : mode });
  }
  function patch(next: SetSettings) {
    update({ ...draft!, settings: next });
  }
  async function changeCodePolicy(codePolicy: SetSettings['codePolicy']) {
    const initial = loadedRef.current;
    if (!initial) return;
    clearPointsRevision.current = null;
    if (codePolicy === 'acm' && initial.settings.codePolicy !== 'acm') {
      try {
        const source = workbench && matchesWorkbenchSettings(workbench, initial) ? workbench : await readCurrentWorkbench(type, id, initial);
        if (!mounted.current || loadedRef.current !== initial) return;
        if (source !== workbench) onRefresh?.(source);
        const { problems, target } = source.paper;
        if (problems.some((problem) => problem.excluded)) throw new Error('请先在组卷页恢复已剔除的题目，或将其移出题单。');
        if (problems.length || target != null) {
          const targetText = target != null ? `和目标总分 ${target} 分` : '';
          const confirmed = await confirmDialog(`切换后会清除当前 ${problems.length} 道题的卷面配分${targetText}。切回按分数计分时需要重新配分。`, {
            title: '切换到 ACM 计分？', confirmLabel: '切换到 ACM', destructive: true,
          });
          if (!confirmed || !mounted.current || loadedRef.current !== initial) return;
          clearPointsRevision.current = initial.revision;
        }
      } catch (caught) {
        if (mounted.current) setError(errorText(caught));
        return;
      }
    }
    const latest = draftRef.current;
    if (latest) update({ ...latest, settings: { ...latest.settings, codePolicy } });
  }
  function patchExperience(next: Partial<SetExperience>) {
    patch({ ...current, experience: { ...experience, ...next } });
  }
  function patchRetake(next: Partial<SetSettings['retake']>) {
    patch({ ...current, retake: { ...retake, ...next } });
  }
  function patchFeedback(next: Partial<SetSettings['feedback']>) {
    patch({ ...current, feedback: { ...feedback, ...next } });
  }
  const needsRelease = !feedback.gradesReleased && (feedback.objective.when === 'after_release' || feedback.code.when === 'after_release');

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <MiniTabs<Category>
          aria-label="设置分类"
          size="md"
          value={category}
          onValueChange={setCategory}
          items={CATEGORIES.map((item) => ({ ...item }))}
        />
        <p role="status" className="text-xs text-fg-muted">
          {saving
            ? '正在保存…'
            : error
              ? '保存未完成'
              : draftIssue
                ? draftIssue.severity === 'invalid'
                  ? '请修正后自动保存'
                  : '待补全后自动保存'
                : dirty
                  ? '等待自动保存…'
                  : '所有更改已保存'}
        </p>
      </div>
      {draftIssue && draftIssue.category !== category ? <DraftIssueNotice issue={draftIssue} /> : null}
      {error ? (
        <Alert
          tone="danger"
          action={
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() => {
                  void save();
                }}
              >
                重试保存
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={async () => {
                  if (
                    await confirmDialog('重新读取会放弃当前未保存的修改。', { title: '读取最新设置？', confirmLabel: '重新读取', destructive: true })
                  ) { setLoadAttempt((value) => value + 1); }
                }}
              >
                重新读取
              </Button>
            </div>
          }
        >
          {error} 修改仍保留在当前页面。
        </Alert>
      ) : null}
      {needsRelease && category !== 'feedback' ? <p className="text-sm text-warning-fg">成绩尚未发布，可在「成绩与反馈」中发布。</p> : null}
      {category === 'basic' ? (
        <>
          {basic ? (
            <Panel title="基本信息">
              <div className="grid min-w-0 gap-5 md:grid-cols-2">
                <Field label="题目集名称">
                  <Input
                    aria-label="题目集名称"
                    value={basic.title}
                    maxLength={64}
                    onChange={(event) => update({ ...draft, basic: { ...basic, title: event.currentTarget.value } })}
                  />
                </Field>
                <Check
                  label="不在学生列表中显示"
                  note="直接打开链接仍可进入。"
                  value={basic.hidden}
                  onChange={(hidden) => update({ ...draft, basic: { ...basic, hidden } })}
                />
              </div>
              {draftIssue?.area === 'basic' ? <DraftIssueNotice issue={draftIssue} className="mt-3" /> : null}
            </Panel>
          ) : null}
          {basic ? (
            <Panel title="考前说明" description="学生开始作答前可见，支持 Markdown。">
              <MarkdownEditor
                value={basic.content}
                preferredLang={locale}
                minHeight={220}
                onChange={(content) => update({ ...draft, basic: { ...basic, content } })}
              />
            </Panel>
          ) : null}
          <Panel title="作答公告" description="学生开始作答后可见。">
            <MarkdownEditor
              value={experience.announcement}
              preferredLang={locale}
              minHeight={180}
              onChange={(announcement) => patchExperience({ announcement })}
            />
          </Panel>
          <Panel title="交流">
            <Check
              label="开放讨论区"
              note="关闭后学生不能查看或发表本题目集的讨论。"
              value={experience.discussion}
              onChange={(discussion) => patchExperience({ discussion })}
            />
          </Panel>
        </>
      ) : null}
      {category === 'answer' ? (
        <>
          <Panel title="时间窗口">
            <div className={GRID}>
              {basic ? (
                <>
                  <Field label="开放时间">
                    <Input
                      aria-label="开放时间"
                      type="datetime-local"
                      value={basic.beginAt === null ? '' : localDate(new Date(basic.beginAt))}
                      onChange={(event) => update({ ...draft, basic: { ...basic, beginAt: event.currentTarget.value || null } })}
                    />
                  </Field>
                  <Field label="结束时间">
                    <Input
                      aria-label="结束时间"
                      type="datetime-local"
                      value={basic.endAt === null ? '' : localDate(new Date(basic.endAt))}
                      onChange={(event) => update({ ...draft, basic: { ...basic, endAt: event.currentTarget.value || null } })}
                    />
                  </Field>
                </>
              ) : null}
              <NumberField
                label="个人限时（分钟，留空不限时）"
                value={personalLimitMinutesOf(current.personalLimit.hours)}
                min={1}
                step={1}
                onChange={(minutes) =>
                  patch({
                    ...current,
                    personalLimit: {
                      hours: minutes === null ? null : minutes / 60,
                      requireFullWindow: minutes === null ? false : current.personalLimit.requireFullWindow,
                    },
                  })
                }
              />
              <Check
                label="开始时须有完整个人限时"
                value={current.personalLimit.requireFullWindow}
                disabled={current.personalLimit.hours === null}
                onChange={(requireFullWindow) => patch({ ...current, personalLimit: { ...current.personalLimit, requireFullWindow } })}
              />
            </div>
            {draftIssue?.area === 'time' ? <DraftIssueNotice issue={draftIssue} className="mt-3" /> : null}
            {draftIssue?.area === 'lockAt' ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <DraftIssueNotice issue={draftIssue} />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => update({ ...draft, lockTime: '' })}
                >
                  清除封榜时间并保存
                </Button>
              </div>
            ) : null}
          </Panel>
          <Panel title="作答方式">
            <div className={GRID}>
              <Check label="允许提前交卷" value={current.earlyHandIn} onChange={(earlyHandIn) => patch({ ...current, earlyHandIn })} />
              <Check label="允许使用自测" value={experience.allowSelfTest} onChange={(allowSelfTest) => patchExperience({ allowSelfTest })} />
              <Check
                label="限制代码粘贴"
                note="编辑器拦截粘贴、拖入和文件导入。"
                value={experience.prohibitCodePaste}
                onChange={(prohibitCodePaste) => patchExperience({ prohibitCodePaste })}
              />
            </div>
            <div className="mt-5">
              <Field label="允许使用的编译器">
                <MultiSelect<string>
                  placeholder="不限制编译器"
                  options={loaded.languageOptions.map((item) => item.value)}
                  value={draft.langs}
                  getKey={(value) => value}
                  getLabel={(value) => loaded.languageOptions.find((item) => item.value === value)?.label ?? value}
                  onChange={(langs) => update({ ...draft, langs })}
                />
              </Field>
              <p className="mt-2 text-xs text-fg-muted">留空表示不限制；具体题目仍使用自身支持的编译器。</p>
            </div>
          </Panel>
          <Panel title="截止与赛后">
            <div className="flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                {effectiveEntryMode === 'client_required' ? (
                  <NumberField
                    label="考后封锁与缓冲（分钟）"
                    value={draft.clientLoginBlockAfterMinutes}
                    min={0}
                    step={1}
                    onChange={(clientLoginBlockAfterMinutes) => update({ ...draft, clientLoginBlockAfterMinutes })}
                  />
                ) : (
                  <NumberField
                    label="考后缓冲（分钟）"
                    value={draft.postExamBufferMinutes}
                    min={0}
                    step={1}
                    onChange={(postExamBufferMinutes) => update({ ...draft, postExamBufferMinutes })}
                  />
                )}
                <p className="text-xs text-fg-muted">
                  {effectiveEntryMode === 'client_required'
                    ? '客户端场次的考后封锁与考后缓冲共用同一时长；填 0 表示到点立即解除，不设额外缓冲。'
                    : '统一截止后延迟开放赛后反馈、自由补题与答案的分钟数（填 0 表示不延迟）；不影响学生访问 OJ 其他页面。'}
                </p>
                {draftIssue?.area === 'buffer' ? <DraftIssueNotice issue={draftIssue} /> : null}
              </div>
              <PostEndAccessField
                value={effectivePostEndAccess}
                practiceKind={practiceKind}
                practiceDisabled={practiceDisabled}
                practiceDisabledNote={
                  activeDeadline.late.enabled
                    ? '开启正式迟交时不能同时开启自由补题；如需自由补题，请先关闭正式迟交。'
                    : '请先保存关闭正式迟交，再开启自由补题。'
                }
                onChange={selectPostEndAccess}
              />
              <FormalLateFields
                late={activeDeadline.late}
                savedLate={loaded.settings.late}
                setLate={(late) => {
                  setDeadlineError(null);
                  setDeadlineDraft((existing) => ({
                    late,
                    tiers: existing?.tiers ?? draft.tiers,
                  }));
                }}
                tiers={activeDeadline.tiers}
                setTiers={(tiers) => {
                  setDeadlineError(null);
                  setDeadlineDraft((existing) => ({
                    late: existing?.late ?? current.late,
                    tiers,
                  }));
                }}
                disabled={formalLateDisabled}
                note={
                  formalLateDisabled
                    ? '已开启自由补题，不能同时开启正式迟交；请先将结束后题目访问切换为「仅查看」或「禁止查看」。'
                    : undefined
                }
                footer={(
                  <div className="flex flex-col gap-3">
                    {deadlineError ? <Alert tone="danger">{deadlineError}</Alert> : null}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        disabled={!deadlineDirty || saving}
                        onClick={() => { void save('commitDeadline'); }}
                      >
                        保存正式迟交设置
                      </Button>
                      {deadlineDirty ? (
                        <Button
                          variant="ghost"
                          disabled={saving}
                          onClick={() => {
                            setDeadlineError(null);
                            setDeadlineDraft({ late: loaded.settings.late, tiers: tiersOf(loaded.settings) });
                          }}
                        >
                          放弃未保存更改
                        </Button>
                      ) : null}
                    </div>
                  </div>
                )}
              />
              <div className="border-t border-line-subtle pt-4">
                <div className={GRID}>
                  {supportsVirtual ? (
                    <Check
                      label="允许虚拟参赛"
                      value={draft.contestOptions.allowVirtual}
                      onChange={(allowVirtual) => update({ ...draft, contestOptions: { ...draft.contestOptions, allowVirtual } })}
                    />
                  ) : null}
                  <Check
                    label="允许查看其他参与者代码"
                    value={draft.contestOptions.allowViewCode}
                    onChange={(allowViewCode) => update({ ...draft, contestOptions: { ...draft.contestOptions, allowViewCode } })}
                  />
                  <Check
                    label="允许虚拟打印"
                    value={draft.contestOptions.allowPrint}
                    onChange={(allowPrint) => update({ ...draft, contestOptions: { ...draft.contestOptions, allowPrint } })}
                  />
                </div>
              </div>
            </div>
          </Panel>
        </>
      ) : null}
      {category === 'feedback' ? (
        <>
          {needsRelease ? (
            <Alert
              tone="warning"
              action={
                <Button
                  variant="secondary"
                  disabled={dirty || saving}
                  onClick={() => {
                    void save('releaseGrades');
                  }}
                >
                  发布成绩
                </Button>
              }
            >
              成绩尚未发布。发布后学生按下面的反馈规则查看。
            </Alert>
          ) : null}
          <Panel title="成绩计算">
            <div className={GRID}>
              <Choice
                label="代码题计分"
                value={current.codePolicy}
                values={SET_CODE_POLICIES}
                labels={CODE_LABELS}
                disabledValue={current.draw.enabled || hasWithdrawn || saving ? 'acm' : undefined}
                onChange={(codePolicy) => { void changeCodePolicy(codePolicy); }}
              />
              <Choice
                label="跨轮取分"
                value={retake.pick}
                values={SET_ROUND_PICKS}
                labels={{ highest_total: '取总分最高的一轮', last_round: '取最后一轮' }}
                onChange={(pick) => patchRetake({ pick })}
              />
              <NumberField label="及格线（分，留空不设）" value={retake.passScore} min={1} onChange={(passScore) => patchRetake({ passScore })} />
            </div>
            {draftIssue?.area === 'retake' ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <DraftIssueNotice issue={draftIssue} />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => patchRetake({ onlyAfterFail: false })}
                >
                  关闭「只有不及格才能重做」并保存
                </Button>
              </div>
            ) : null}
            {current.draw.enabled || hasWithdrawn ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-fg-muted">
                {current.draw.enabled
                  ? '切换到 ACM 计分前，请在「编辑题目」中关闭随机抽题并保存。'
                  : '切换到 ACM 计分前，请在「编辑题目」中恢复已剔除的题目，或将其移出题单。'}
                {onNavigateTab ? (
                  <Button type="button" variant="secondary" size="sm" onClick={() => onNavigateTab('problems')}>
                    前往题目
                  </Button>
                ) : null}
              </div>
            ) : null}
          </Panel>
          <Panel title="反馈时机与内容">
            <div className="grid min-w-0 gap-5 md:grid-cols-2">
              <Choice
                label="客观题反馈时间"
                value={feedback.objective.when}
                values={SET_FEEDBACK_WHENS}
                labels={WHEN_LABELS}
                onChange={(when) => patchFeedback({ objective: { ...feedback.objective, when } })}
              />
              <Choice
                label="客观题反馈内容"
                value={feedback.objective.reveal}
                values={SET_OBJECTIVE_REVEALS}
                labels={{ full: '分数与对错', score: '仅分数', none: '不显示' }}
                onChange={(reveal) => patchFeedback({ objective: { ...feedback.objective, reveal } })}
              />
              <Choice
                label="代码题反馈时间"
                value={feedback.code.when}
                values={SET_FEEDBACK_WHENS}
                labels={WHEN_LABELS}
                onChange={(when) => patchFeedback({ code: { ...feedback.code, when } })}
              />
              <Choice
                label="代码题反馈内容"
                value={feedback.code.reveal}
                values={SET_CODE_REVEALS}
                labels={{ full: '完整结果', verdict: '仅评测状态', none: '不显示' }}
                onChange={(reveal) => patchFeedback({ code: { ...feedback.code, reveal } })}
              />
              <Choice
                label="截止后代码反馈"
                value={feedback.code.afterDeadline}
                values={SET_AFTER_DEADLINE}
                labels={{ same: '沿用上面的设置', full: '显示完整结果' }}
                onChange={(afterDeadline) => patchFeedback({ code: { ...feedback.code, afterDeadline } })}
              />
              <Choice
                label="编译型程序填空反馈"
                value={feedback.programFillChannel}
                values={SET_PROGRAM_FILL_CHANNELS}
                labels={{ objective: '按客观题设置', code: '按代码题设置' }}
                onChange={(programFillChannel) => patchFeedback({ programFillChannel })}
              />
            </div>
          </Panel>
          <Alert
            tone="neutral"
            action={onNavigateTab ? (
              <Button type="button" variant="secondary" size="sm" onClick={() => onNavigateTab('students')}>
                前往学生与权限
              </Button>
            ) : undefined}
          >
            学生可见内容（排名开放时间、封榜、姓名、难度、测试点详情、总分）已与分组权限合并，统一在「学生与权限」页签中管理。
          </Alert>
        </>
      ) : null}
      {category === 'advanced' ? (
        <>
          <Panel title="结束前保存">
            <Check
              label="结束前自动保存答案"
              note="默认关闭。开启后，页面保持打开时会在截止前 30 秒保存未提交的答案；保存失败会明确提示。"
              value={experience.autoSaveBeforeEnd}
              onChange={(autoSaveBeforeEnd) => patchExperience({ autoSaveBeforeEnd })}
            />
          </Panel>
          <Panel title="重新作答">
            <div className={GRID}>
              <NumberField label="允许重新作答次数" value={retake.extra} onChange={(extra) => patchRetake({ extra: extra ?? 0 })} />
              <Check
                label="只有不及格才能重做"
                value={retake.onlyAfterFail}
                disabled={retake.passScore === null && !retake.onlyAfterFail}
                note={retake.passScore === null ? '需先在「成绩与反馈」设置及格线。' : undefined}
                onChange={(onlyAfterFail) => patchRetake({ onlyAfterFail })}
              />
              <Check
                label="重做时须有完整个人限时"
                value={retake.requireFullWindow}
                onChange={(requireFullWindow) => patchRetake({ requireFullWindow })}
              />
            </div>
            {draftIssue?.area === 'retake' ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <DraftIssueNotice issue={draftIssue} />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => patchRetake({ onlyAfterFail: false })}
                >
                  关闭「只有不及格才能重做」并保存
                </Button>
              </div>
            ) : null}
          </Panel>
          {current.codePolicy !== 'acm' ? (
            <Panel title="随机抽题">
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm text-fg-muted">
                    {current.draw.pools ? `已设置 ${current.draw.pools.length} 个随机池。` : current.draw.enabled ? '当前按题型抽题。' : '当前使用固定题。'}
                    请在「编辑题目」中设置随机池和抽题数量。
                  </p>
                  {onNavigateTab ? (
                    <Button type="button" variant="secondary" size="sm" onClick={() => onNavigateTab('problems')}>
                      前往题目
                    </Button>
                  ) : null}
                </div>
                {current.draw.enabled ? (
                  <div className={GRID}>
                    <Check
                      label="每轮重新抽题"
                      value={current.draw.redrawEachRound}
                      onChange={(redrawEachRound) => patch({ ...current, draw: { ...current.draw, redrawEachRound } })}
                    />
                    {current.draw.redrawEachRound ? (
                      <Check
                        label="不同轮次允许重复题目"
                        value={current.draw.allowRepeatAcrossRounds}
                        onChange={(allowRepeatAcrossRounds) => patch({ ...current, draw: { ...current.draw, allowRepeatAcrossRounds } })}
                      />
                    ) : null}
                  </div>
                ) : null}
                {current.draw.enabled && current.draw.redrawEachRound && !current.draw.allowRepeatAcrossRounds ? (
                  <p className="text-sm text-fg-muted">每个随机池至少需准备 {retake.extra + 1} 轮的题量。固定题每轮保留。</p>
                ) : null}
              </div>
            </Panel>
          ) : null}
        </>
      ) : null}
      {category === 'manage' ? (
        <>
          {workbench ? (
            <>
              <TeachCollaboratorsPanel type={workbench.container.type} id={id} noun="题目集" />
              <SharePanel
                type={workbench.container.type}
                id={id}
                canShare={workbench.capabilities.canShare}
                canGenerateCopyShareCode={workbench.capabilities.canGenerateCopyShareCode}
                canGenerateCollabShareCode={workbench.capabilities.canGenerateCollabShareCode}
              />
              <DangerPanel
                type={workbench.container.type}
                id={id}
                title={basic?.title ?? workbench.container.title}
                noun="题目集"
                canDelete={workbench.capabilities.canDelete}
              />
            </>
          ) : isTeachType(type) ? (
            <TeachCollaboratorsPanel type={type} id={id} noun="题目集" />
          ) : null}
        </>
      ) : null}
      {guardDialog}
    </div>
  );
}
