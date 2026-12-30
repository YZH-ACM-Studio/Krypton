import { isRecord } from '@hydrooj/common';
import {
  Component,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { AlertTriangle, CheckCircle2, ClipboardCheck, RefreshCw, WifiOff } from 'lucide-react';
import { useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { SimpleSelect } from '@/components/ui/select';
import { MultiSelect } from '@/components/ui/multi-select';
import { TEAM_DIALOG_BUTTON_CLASS, TeamDialogBody, TeamDialogContent, TeamDialogFooter } from '@/components/team-dialog';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse } from '@/lib/error-presenter';
import { COMMON_LANG_OPTIONS, resolveLangs, type LangOption } from '@/lib/multi-select-presets';
import { isSystemAdmin } from '@/lib/perms';
import { postForm } from '../api';
import {
  contestFormBody,
  legacyEditPath,
  type ContestFormState,
  type ContestSnapshot,
  type ContestVigilFields,
} from '../legacy-forms';
import { usesAcmScoring, type TeachWorkbenchPayload } from '../model';
import { TeachCollaboratorsPanel } from '../teach-collab-panel';
import { WorkbenchSaveContext } from '../workbench-save';
import {
  countChangedKeys,
  useLegacySnapshot,
  useWorkbenchDirty,
  type AnyLegacySnapshot,
} from '../settings-kit';

const SECTION_SAVE_FAILED = '保存失败';

const VIGIL_FIELDS = [
  'vigilEnabled',
  'entryMode',
  'approvalMode',
  'lockdownMode',
  'networkLockdownMode',
  'networkLockdownFailurePolicy',
  'networkWhitelistHosts',
  'networkWhitelistIps',
  'networkWhitelistPorts',
  'pauseOnDisconnect',
  'screenshotIntervalMs',
  'clientLoginBlockBeforeMinutes',
  'clientLoginBlockAfterMinutes',
  'liveEnabled',
  'recordEnabled',
  'cameraEnabled',
  'screenshotJitterMs',
  'vigilProcessWhitelist',
  'reviewProcessStarts',
] as const;

const TEAM_BATCH_FIELDS = ['plannedTeamBatchId'] as const;

const OTHER_FIELDS = ['rated', 'autoHide', 'langs'] as const;

const VIGIL_FLAGS = [
  'vigilEnabled',
  'lockdownMode',
  'networkLockdownMode',
  'reviewProcessStarts',
  'liveEnabled',
  'recordEnabled',
  'cameraEnabled',
] as const satisfies readonly (typeof VIGIL_FIELDS)[number][];

const ENTRY_MODES = ['open', 'client_required'] as const;
const APPROVAL_MODES = ['strict', 'auto'] as const;
const FAILURE_POLICIES = ['strict', 'report_only', 'off'] as const;
const RATING_RULES = new Set(['acm', 'oi', 'ioi', 'strictioi', 'ledo']);
const SET_CONFIG_RATED_NOTE = '新版题目集暂不支持开启 Rated 计分。';

type VigilFlag = (typeof VIGIL_FLAGS)[number];
type ReadinessLevel = 'pass' | 'warning' | 'block';

interface ReadinessItem {
  level: ReadinessLevel;
  code: string;
  title: string;
  message: string;
}

interface ReadinessReport {
  result: ReadinessLevel;
  teamCount: number;
  memberCount: number;
  snapshotHash: string | null;
  canFinalize: boolean;
  canStart: boolean;
  items: ReadinessItem[];
}

interface SectionSave {
  saving: boolean;
  error: string | null;
  dirtyCount: number;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  clearError: () => void;
}

const VIGIL_WHEN_DISABLED: ContestVigilFields = {
  vigilEnabled: false,
  entryMode: 'open',
  approvalMode: 'strict',
  lockdownMode: false,
  networkLockdownMode: false,
  networkLockdownFailurePolicy: 'off',
  networkWhitelistHosts: '',
  networkWhitelistIps: '',
  networkWhitelistPorts: '',
  pauseOnDisconnect: false,
  screenshotIntervalMs: 60000,
  clientLoginBlockBeforeMinutes: 60,
  clientLoginBlockAfterMinutes: 30,
  liveEnabled: false,
  recordEnabled: false,
  cameraEnabled: false,
  screenshotJitterMs: 30000,
  vigilProcessWhitelist: '',
  reviewProcessStarts: false,
};

const sectionDirtyCounts = new Map<string, number>();
const dirtyListeners = new Set<() => void>();
const guardMounted: string[] = [];
let guardHostId: string | null = null;
const guardHostListeners = new Set<() => void>();

function emitDirty() {
  for (const listener of dirtyListeners) listener();
}

function dirtyTotal(): number {
  let total = 0;
  for (const count of sectionDirtyCounts.values()) total += count;
  return total;
}

function subscribeDirty(listener: () => void): () => void {
  dirtyListeners.add(listener);
  return () => {
    dirtyListeners.delete(listener);
  };
}

function emitGuardHost() {
  for (const listener of guardHostListeners) listener();
}

function subscribeGuardHost(listener: () => void): () => void {
  guardHostListeners.add(listener);
  return () => {
    guardHostListeners.delete(listener);
  };
}

function readGuardHost(): string | null {
  return guardHostId;
}

function useReportSectionDirty(id: string, count: number) {
  useEffect(() => {
    sectionDirtyCounts.set(id, count);
    emitDirty();
    return () => {
      sectionDirtyCounts.delete(id);
      emitDirty();
    };
  }, [id, count]);
}

function useIsGuardHost(id: string): boolean {
  const host = useSyncExternalStore(subscribeGuardHost, readGuardHost, readGuardHost);
  useEffect(() => {
    guardMounted.push(id);
    if (guardHostId === null) {
      guardHostId = id;
      emitGuardHost();
    }
    return () => {
      const index = guardMounted.indexOf(id);
      if (index >= 0) guardMounted.splice(index, 1);
      if (guardHostId === id) {
        guardHostId = guardMounted[0] ?? null;
        emitGuardHost();
      }
    };
  }, [id]);
  return host === id;
}

function AdvancedTabDirty({ dirty }: { dirty: boolean }) {
  const { setTabDirty } = useWorkbenchDirty();
  useEffect(() => {
    setTabDirty('advanced', dirty);
    return () => setTabDirty('advanced', false);
  }, [dirty, setTabDirty]);
  return null;
}

function AdvancedDirtyHost() {
  const dirty = useSyncExternalStore(subscribeDirty, dirtyTotal, dirtyTotal);
  const guard = useUnsavedChangesGuard(dirty > 0, {
    description: '高级设置还有没保存的修改。离开后会丢掉。',
  });
  return (
    <>
      <AdvancedTabDirty dirty={dirty > 0} />
      {guard.guardDialog}
    </>
  );
}

class MissingWorkbenchDirtyBoundary extends Component<{ children: ReactNode }, { missing: boolean }> {
  state = { missing: false };

  static getDerivedStateFromError(error: unknown): { missing: boolean } | null {
    if (error instanceof Error && error.message === 'useWorkbenchDirty must be used inside WorkbenchDirtyProvider') {
      return { missing: true };
    }
    return null;
  }

  render(): ReactNode {
    if (this.state.missing) return null;
    return this.props.children;
  }
}

function AdvancedDirtySlot({ dirtyCount }: { dirtyCount: number }) {
  const id = useId();
  useReportSectionDirty(id, dirtyCount);
  const isHost = useIsGuardHost(id);
  if (!isHost) return null;
  return (
    <MissingWorkbenchDirtyBoundary>
      <AdvancedDirtyHost />
    </MissingWorkbenchDirtyBoundary>
  );
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

function isOneOf<T extends string>(value: string, allowed: readonly T[]): value is T {
  return allowed.includes(value as T);
}

function contestOrNull(snapshot: AnyLegacySnapshot | null): ContestSnapshot | null {
  if (!snapshot || snapshot.kind !== 'contest') return null;
  return snapshot.value;
}

function sameContest(snapshot: ContestSnapshot, payload: TeachWorkbenchPayload): boolean {
  return snapshot.tid !== null && snapshot.tid === payload.container.id;
}

function SectionPending() {
  return <p className="text-sm text-fg-muted">正在加载…</p>;
}

function SectionRejected({ message }: { message: string }) {
  return <Alert tone="danger">{message}</Alert>;
}

function useSectionSave(
  payload: TeachWorkbenchPayload,
  dirtyCount: number,
  build: (form: FormData, latest: ContestSnapshot) => URLSearchParams,
  options?: { beforeSave?: () => void; onSaved?: () => void },
): SectionSave {
  const { save } = useLegacySnapshot();
  const workbenchSave = useContext(WorkbenchSaveContext);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const beforeSave = options?.beforeSave;
  const onSaved = options?.onSaved;

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingRef.current || workbenchSave?.paused) return;
    savingRef.current = true;
    const form = new FormData(event.currentTarget);
    const finishSave = workbenchSave?.begin();
    setSaving(true);
    setError(null);
    void Promise.resolve().then(() => {
 beforeSave?.(); return save((latest) => {
      const contest = contestOrNull(latest);
      if (!contest || !sameContest(contest, payload)) throw new Error('这份设置已经不是当前比赛，没有保存。');
      return build(form, contest);
    });
}).then((result) => {
      if (result.refreshError) throw new Error(result.refreshError);
      onSaved?.();
    }).catch((caught: unknown) => {
      console.error('teach contest section save failed', { id: payload.container.id, error: caught });
      setError(messageOf(caught, SECTION_SAVE_FAILED));
    }).finally(() => {
      finishSave?.();
      savingRef.current = false;
      setSaving(false);
    });
  };

  return { saving, error, dirtyCount, onSubmit, clearError: () => setError(null) };
}

function SectionForm({ save, autosaveDeferred, children }: { save: SectionSave; autosaveDeferred?: string | null; children: ReactNode }) {
  const formRef = useRef<HTMLFormElement>(null);
  const previousValues = useRef('');
  const autosavePaused = useContext(WorkbenchSaveContext)?.paused;
  useEffect(() => {
    const form = formRef.current;
    if (!form || save.saving || autosavePaused) return;
    const values = JSON.stringify([...new FormData(form)]);
    if (values !== previousValues.current) {
      previousValues.current = values;
      if (save.error) {
        save.clearError();
        return;
      }
    }
    if (!save.dirtyCount || save.error || autosaveDeferred) return;
    const timer = window.setTimeout(() => form.requestSubmit(), 800);
    return () => window.clearTimeout(timer);
  });
  return <form ref={formRef} noValidate className="flex min-w-0 flex-col gap-4" onSubmit={save.onSubmit}>
    {save.error ? <Alert tone="danger" action={<Button type="submit" variant="secondary" size="sm">重试保存</Button>}>{save.error}</Alert> : null}
    <fieldset disabled={save.saving} className="flex min-w-0 flex-col gap-4 border-0 p-0">{children}</fieldset>
    <p role="status" className="text-xs text-fg-muted">
      {save.saving ? '正在保存…' : save.error ? '保存未完成' : save.dirtyCount > 0 ? (autosaveDeferred ? '待补全后自动保存' : '等待自动保存…') : '所有更改已保存'}
    </p>
    <AdvancedDirtySlot dirtyCount={save.dirtyCount} />
  </form>;
}

function readFlag(form: FormData, name: VigilFlag): boolean {
  if (!VIGIL_FLAGS.includes(name)) throw new TypeError(`teach_form_invalid:${name}`);
  const value = form.get(name);
  if (value == null) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} 的值无效。`);
}

function readText(form: FormData, name: (typeof VIGIL_FIELDS)[number], label: string): string {
  const value = form.get(name);
  if (typeof value !== 'string') throw new Error(`请填写${label}。`);
  return value;
}

function readCount(
  form: FormData,
  name: (typeof VIGIL_FIELDS)[number],
  min: number,
  label: string,
  max?: number,
  step?: number,
): number {
  const value = form.get(name);
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error(`${label}必须是整数。`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(min > 0 ? `${label}不能小于 ${min}。` : `${label}不能是负数。`);
  }
  if (max !== undefined && parsed > max) {
    throw new Error(`${label}不能大于 ${max}。`);
  }
  if (step !== undefined && parsed % step !== 0) {
    throw new Error(`${label}必须是 ${step} 的整数倍。`);
  }
  return parsed;
}

function readVigilChoice<T extends string>(
  form: FormData,
  name: (typeof VIGIL_FIELDS)[number],
  allowed: readonly T[],
  label: string,
): T {
  const value = form.get(name);
  if (typeof value !== 'string' || !isOneOf(value, allowed)) throw new Error(`请选择${label}。`);
  return value;
}

/** Visible links only. Turning Vigil off must not wipe the draft; the save patch does that. */
function linkShown(draft: ContestVigilFields, participationMode: ContestFormState['participationMode']): ContestVigilFields {
  const next: ContestVigilFields = { ...draft };
  if (participationMode === 'team') {
    next.vigilEnabled = true;
    next.entryMode = 'client_required';
  } else if (next.entryMode === 'client_required') {
    if (!next.vigilEnabled) next.entryMode = 'open';
    next.vigilEnabled = true;
  } else if (!next.vigilEnabled) {
    next.entryMode = 'open';
  }
  if (!next.networkLockdownMode) next.networkLockdownFailurePolicy = 'off';
  else if (next.networkLockdownFailurePolicy === 'off') next.networkLockdownFailurePolicy = 'strict';
  if (next.recordEnabled && !next.liveEnabled) next.liveEnabled = true;
  return next;
}

function splitWhitelistEntries(raw: string): string[] {
  return raw.split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean);
}

function vigilFromForm(
  form: FormData,
  participationMode: ContestFormState['participationMode'],
  globalProcessWhitelist: readonly string[] = [],
): ContestVigilFields {
  const vigilEnabled = participationMode === 'team' ? true : readFlag(form, 'vigilEnabled');
  if (!vigilEnabled) return { ...VIGIL_WHEN_DISABLED };
  const vigilProcessWhitelist = readText(form, 'vigilProcessWhitelist', '进程白名单');
  const reviewProcessStarts = readFlag(form, 'reviewProcessStarts');
  if (reviewProcessStarts) {
    const effective = new Set([...globalProcessWhitelist, ...splitWhitelistEntries(vigilProcessWhitelist)]);
    if (effective.size === 0) {
      throw new Error('请至少填写一个允许的进程名（或先配置服务器全局默认白名单），再保存「名单外启动待核」。');
    }
  }
  return linkShown({
    vigilEnabled: true,
    entryMode: readVigilChoice(form, 'entryMode', ENTRY_MODES, '进入模式'),
    approvalMode: readVigilChoice(form, 'approvalMode', APPROVAL_MODES, '审批模式'),
    lockdownMode: readFlag(form, 'lockdownMode'),
    networkLockdownMode: readFlag(form, 'networkLockdownMode'),
    networkLockdownFailurePolicy: readVigilChoice(form, 'networkLockdownFailurePolicy', FAILURE_POLICIES, '失败策略'),
    networkWhitelistHosts: readText(form, 'networkWhitelistHosts', '附加域名'),
    networkWhitelistIps: readText(form, 'networkWhitelistIps', '附加 IP'),
    networkWhitelistPorts: readText(form, 'networkWhitelistPorts', '附加端口'),
    pauseOnDisconnect: false,
    screenshotIntervalMs: readCount(form, 'screenshotIntervalMs', 5000, '截图间隔', 600000, 1000),
    clientLoginBlockBeforeMinutes: readCount(form, 'clientLoginBlockBeforeMinutes', 0, '封锁开始', 525600),
    clientLoginBlockAfterMinutes: readCount(form, 'clientLoginBlockAfterMinutes', 0, '考后封锁与缓冲', 525600),
    liveEnabled: readFlag(form, 'liveEnabled'),
    recordEnabled: readFlag(form, 'recordEnabled'),
    cameraEnabled: readFlag(form, 'cameraEnabled'),
    screenshotJitterMs: readCount(form, 'screenshotJitterMs', 0, '截图抖动'),
    vigilProcessWhitelist,
    reviewProcessStarts,
  }, participationMode);
}

function FlagSwitch({
  name,
  checked,
  disabled,
  onCheckedChange,
  children,
}: {
  name: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      {disabled ? <input type="hidden" name={name} value={checked ? 'true' : 'false'} /> : null}
      <Switch
        name={disabled ? undefined : name}
        value="true"
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
      {children}
    </label>
  );
}

function VigilResyncControl({ tid, domainId }: { tid: string; domainId: string }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const run = () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const fallback = '请求失败';
    void (async () => {
      try {
        const response = await fetchHydroResponse(
          `/d/${encodeURIComponent(domainId)}/api/admin/vigilguard/resync/${encodeURIComponent(tid)}`,
          {
            method: 'POST',
            credentials: 'include',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            },
            body: new URLSearchParams(),
          },
          fallback,
        );
        let payload: unknown;
        try {
          payload = await response.json();
        } catch (cause) {
          throw new Error(`${fallback}：响应不是有效 JSON`, { cause });
        }
        const record = isRecord(payload) ? payload : null;
        if (response.ok && record?.ok === true) {
          setMessage({
            tone: 'ok',
            text: record.vigilEnabled === true
              ? '已将当前已保存的比赛配置重新推送到 Vigil。'
              : '已请求 Vigil 删除本场比赛配置。',
          });
          return;
        }
        const errorText = typeof record?.error === 'string' && record.error.trim() ? record.error : fallback;
        throw new Error(errorText);
      } catch (error) {
        console.error('teach vigil resync failed', { tid, error });
        setMessage({
          tone: 'err',
          text: messageOf(error, fallback),
        });
      } finally {
        setBusy(false);
      }
    })();
  };

  return (
    <div className="space-y-2 rounded-md bg-surface-sunken p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-medium">重新同步到 Vigil</h3>
          <p className="text-xs text-fg-subtle">
            将已保存的比赛配置重新推送到 Vigil。未保存的修改不会包含在内。自动推送失败时，可以在不重新编辑比赛的情况下重试。
          </p>
        </div>
        <Button type="button" size="sm" variant="secondary" className="shrink-0" disabled={busy} onClick={run}>
          <RefreshCw />
          {busy ? '正在同步…' : '重新同步到 Vigil'}
        </Button>
      </div>
      {message?.tone === 'err' ? <Alert tone="danger">{message.text}</Alert> : null}
      {message?.tone === 'ok' ? <p className="text-xs text-success-fg">{message.text}</p> : null}
    </div>
  );
}

function VigilEntryForm({
  payload,
  snapshot,
}: {
  payload: TeachWorkbenchPayload;
  snapshot: ContestSnapshot;
}) {
  const bootstrap = useBootstrap();
  const participationMode = snapshot.state.participationMode;
  const team = participationMode === 'team';
  const [baseline, setBaseline] = useState(() => linkShown(snapshot.state.vigil, participationMode));
  const [vigil, setVigil] = useState(baseline);
  const [counts, setCounts] = useState(() => ({
    screenshotIntervalMs: String(baseline.screenshotIntervalMs),
    screenshotJitterMs: String(baseline.screenshotJitterMs),
    clientLoginBlockBeforeMinutes: String(baseline.clientLoginBlockBeforeMinutes),
    clientLoginBlockAfterMinutes: String(baseline.clientLoginBlockAfterMinutes),
  }));
  const [lists, setLists] = useState(() => ({
    networkWhitelistHosts: baseline.networkWhitelistHosts,
    networkWhitelistIps: baseline.networkWhitelistIps,
    networkWhitelistPorts: baseline.networkWhitelistPorts,
    vigilProcessWhitelist: baseline.vigilProcessWhitelist,
  }));
  const update = (patch: Partial<ContestVigilFields>) => {
    setVigil((current) => linkShown({ ...current, ...patch }, participationMode));
  };
  const draft: ContestVigilFields = {
    ...vigil,
    screenshotIntervalMs: Number(counts.screenshotIntervalMs),
    screenshotJitterMs: Number(counts.screenshotJitterMs),
    clientLoginBlockBeforeMinutes: Number(counts.clientLoginBlockBeforeMinutes),
    clientLoginBlockAfterMinutes: Number(counts.clientLoginBlockAfterMinutes),
    ...lists,
  };
  const dirtyCount = countChangedKeys(baseline, {
    ...draft,
    screenshotIntervalMs: counts.screenshotIntervalMs === String(baseline.screenshotIntervalMs) ? baseline.screenshotIntervalMs : Number.NaN,
    screenshotJitterMs: counts.screenshotJitterMs === String(baseline.screenshotJitterMs) ? baseline.screenshotJitterMs : Number.NaN,
    clientLoginBlockBeforeMinutes: counts.clientLoginBlockBeforeMinutes === String(baseline.clientLoginBlockBeforeMinutes)
      ? baseline.clientLoginBlockBeforeMinutes
      : Number.NaN,
    clientLoginBlockAfterMinutes: counts.clientLoginBlockAfterMinutes === String(baseline.clientLoginBlockAfterMinutes)
      ? baseline.clientLoginBlockAfterMinutes
      : Number.NaN,
  }, VIGIL_FIELDS);
  const lastSeenSnapshot = useRef(snapshot);
  const snapshotVersion = useRef(0);
  if (lastSeenSnapshot.current !== snapshot) {
    lastSeenSnapshot.current = snapshot;
    snapshotVersion.current += 1;
  }
  const versionAtSaveStart = useRef(0);
  const adoptedVersion = useRef(0);
  const awaitingOwnSave = useRef(false);
  const [adoptNonce, setAdoptNonce] = useState(0);
  const globalWhitelist = snapshot.extras.globalProcessWhitelist;
  const effectiveWhitelist = new Set([...globalWhitelist, ...splitWhitelistEntries(lists.vigilProcessWhitelist)]);
  const whitelistDeferred = vigil.vigilEnabled && vigil.reviewProcessStarts === true && effectiveWhitelist.size === 0
    ? '请至少填写一个允许的进程名（或先由管理员配置服务器全局默认白名单），再保存「名单外启动待核」。'
    : null;
  const save = useSectionSave(payload, dirtyCount, (form, latest) => contestFormBody({
    ...latest.state,
    vigil: vigilFromForm(form, latest.state.participationMode, latest.extras.globalProcessWhitelist),
  }), {
    beforeSave: () => {
      versionAtSaveStart.current = snapshotVersion.current;
    },
    onSaved: () => {
      awaitingOwnSave.current = true;
      setAdoptNonce((nonce) => nonce + 1);
    },
  });
  useEffect(() => {
    const ownSaveArrived = awaitingOwnSave.current && snapshotVersion.current > versionAtSaveStart.current;
    const externalRefresh = !awaitingOwnSave.current
      && snapshotVersion.current > adoptedVersion.current
      && dirtyCount === 0
      && !save.saving;
    if (!ownSaveArrived && !externalRefresh) return;
    if (ownSaveArrived) awaitingOwnSave.current = false;
    adoptedVersion.current = snapshotVersion.current;
    const next = linkShown(snapshot.state.vigil, snapshot.state.participationMode);
    setBaseline(next);
    setVigil(next);
    setCounts({
      screenshotIntervalMs: String(next.screenshotIntervalMs),
      screenshotJitterMs: String(next.screenshotJitterMs),
      clientLoginBlockBeforeMinutes: String(next.clientLoginBlockBeforeMinutes),
      clientLoginBlockAfterMinutes: String(next.clientLoginBlockAfterMinutes),
    });
    setLists({
      networkWhitelistHosts: next.networkWhitelistHosts,
      networkWhitelistIps: next.networkWhitelistIps,
      networkWhitelistPorts: next.networkWhitelistPorts,
      vigilProcessWhitelist: next.vigilProcessWhitelist,
    });
  }, [adoptNonce, snapshot, dirtyCount, save.saving]);
  const showAdminResync = snapshot.tid !== null && isSystemAdmin(bootstrap.user.priv);

  return (
    <SectionForm save={save} autosaveDeferred={whitelistDeferred}>
      <label className="flex cursor-pointer items-start justify-between gap-4 rounded-lg border border-line p-4">
        <span className="min-w-0 space-y-1">
          <span className="block text-sm font-medium leading-none">启用 Vigil 反作弊</span>
          <span className="block text-xs text-fg-subtle">开启后比赛的会话会被推送到 Vigil Server</span>
        </span>
        {team ? <input type="hidden" name="vigilEnabled" value="true" /> : null}
        <Switch
          name={team ? undefined : 'vigilEnabled'}
          value="true"
          checked={vigil.vigilEnabled}
          disabled={team}
          onCheckedChange={(checked) => update({ vigilEnabled: checked })}
        />
      </label>
      {showAdminResync && snapshot.tid ? <VigilResyncControl tid={snapshot.tid} domainId={bootstrap.domain.id} /> : null}
      {vigil.vigilEnabled ? (
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <label className="text-sm font-medium">进入模式</label>
            <SimpleSelect
              name="entryMode"
              value={vigil.entryMode}
              disabled={team}
              onValueChange={(value) => {
                if (isOneOf(value, ENTRY_MODES)) update({ entryMode: value });
              }}
              options={[
                { value: 'open', label: '普通网页可进入（Vigil 可选）' },
                { value: 'client_required', label: '必须通过 Qt Client 进入' },
              ]}
            />
          </div>
          <div className="min-w-0 space-y-1.5">
            <label className="text-sm font-medium">审批模式</label>
            <SimpleSelect
              name="approvalMode"
              value={vigil.approvalMode}
              onValueChange={(value) => {
                if (isOneOf(value, APPROVAL_MODES)) update({ approvalMode: value });
              }}
              options={[
                { value: 'auto', label: 'auto（已绑定且命中范围的学生自动通过）' },
                { value: 'strict', label: 'strict（全部进入老师审批）' },
              ]}
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-4">
          <FlagSwitch
            name="lockdownMode"
            checked={vigil.lockdownMode}
            onCheckedChange={(checked) => update({ lockdownMode: checked })}
          >
            启用客户端锁屏 / 热键拦截
          </FlagSwitch>
          <p className="text-xs text-fg-subtle">连续 15 秒无法向 OJ 确认作答状态时进入只读，保留本地编辑并继续计时。重连后按最新状态恢复。仅视频中断不影响作答。</p>
        </div>
        <div className="space-y-3 rounded-md bg-surface-sunken p-4">
          <h3 className="text-sm font-medium">实时媒体</h3>
          <p className="text-xs text-fg-subtle">
            在监考台查看实时画面。若将录像就绪设为必过，学生须等候考录像正常写入后才能开卷。
          </p>
          <div className="flex flex-wrap gap-4">
            <FlagSwitch
              name="liveEnabled"
              checked={vigil.liveEnabled}
              disabled={vigil.recordEnabled}
              onCheckedChange={(checked) => update({ liveEnabled: checked })}
            >
              实时屏幕直播
            </FlagSwitch>
            <FlagSwitch name="cameraEnabled" checked={vigil.cameraEnabled} onCheckedChange={(checked) => update({ cameraEnabled: checked })}>
              摄像头直播（防替考）
            </FlagSwitch>
            <FlagSwitch name="recordEnabled" checked={vigil.recordEnabled} onCheckedChange={(checked) => update({ recordEnabled: checked })}>
              服务器录屏 mp4（存储压力大，默认关闭）
            </FlagSwitch>
          </div>
          {vigil.recordEnabled ? (
            <p className="text-xs text-fg-subtle">开启服务器录屏时必须保持实时屏幕直播；如需关闭直播，请先关闭服务器录屏。</p>
          ) : null}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <label className="text-sm font-medium" htmlFor="screenshotIntervalMs">截图间隔 (ms)</label>
            <Input
              id="screenshotIntervalMs"
              type="number"
              name="screenshotIntervalMs"
              min={5000}
              max={600000}
              step={1000}
              value={counts.screenshotIntervalMs}
              onChange={(event) => setCounts((current) => ({ ...current, screenshotIntervalMs: event.target.value }))}
            />
            {Number(counts.screenshotIntervalMs) < 5000 || Number(counts.screenshotIntervalMs) > 600000
              || Number(counts.screenshotIntervalMs) % 1000 ? (
                <p className="text-xs text-fg-subtle">当前间隔为 {counts.screenshotIntervalMs} 毫秒。请改为 5000 至 600000 毫秒之间的整秒值。</p>
              ) : null}
          </div>
          <div className="min-w-0 space-y-1.5">
            <label className="text-sm font-medium" htmlFor="screenshotJitterMs">截图抖动 (ms)</label>
            <Input
              id="screenshotJitterMs"
              type="number"
              name="screenshotJitterMs"
              min={0}
              step={1000}
              value={counts.screenshotJitterMs}
              onChange={(event) => setCounts((current) => ({ ...current, screenshotJitterMs: event.target.value }))}
            />
            <p className="text-2xs text-fg-subtle">实际 = 间隔 ± rand(0, 抖动)，防学生预判</p>
          </div>
          <div className="min-w-0 space-y-1.5">
            <label className="text-sm font-medium" htmlFor="clientLoginBlockBeforeMinutes">封锁开始（分钟）</label>
            <Input
              id="clientLoginBlockBeforeMinutes"
              type="number"
              name="clientLoginBlockBeforeMinutes"
              min={0}
              max={525600}
              value={counts.clientLoginBlockBeforeMinutes}
              onChange={(event) => setCounts((current) => ({ ...current, clientLoginBlockBeforeMinutes: event.target.value }))}
            />
            <p className="text-2xs text-fg-subtle">比赛开始前 N 分钟开始拒绝普通网页登录</p>
          </div>
          {vigil.entryMode === 'client_required' ? (
            <div className="min-w-0 space-y-1.5">
              <label className="text-sm font-medium" htmlFor="clientLoginBlockAfterMinutes">考后封锁与缓冲（分钟）</label>
              <Input
                id="clientLoginBlockAfterMinutes"
                type="number"
                name="clientLoginBlockAfterMinutes"
                min={0}
                max={525600}
                value={counts.clientLoginBlockAfterMinutes}
                onChange={(event) => setCounts((current) => ({ ...current, clientLoginBlockAfterMinutes: event.target.value }))}
              />
              <p className="text-2xs text-fg-subtle">
                比赛结束后 N 分钟解除普通浏览器封锁，并同步作为考后缓冲时长（填 0 表示不延迟；与「设置 → 截止与赛后」共用同一数值）
              </p>
            </div>
          ) : (
            <div className="min-w-0 space-y-1.5">
              <input type="hidden" name="clientLoginBlockAfterMinutes" value={counts.clientLoginBlockAfterMinutes} />
              <p className="text-sm font-medium">考后缓冲</p>
              <p className="text-2xs text-fg-subtle">
                普通网页场次不封锁网页登录，考后缓冲时长请在「设置 → 截止与赛后」中统一配置。
              </p>
            </div>
          )}
        </div>
        <div className="space-y-1.5">
          <FlagSwitch
            name="reviewProcessStarts"
            checked={vigil.reviewProcessStarts === true}
            onCheckedChange={(checked) => update({ reviewProcessStarts: checked })}
          >
            名单外启动待核
          </FlagSwitch>
          <label className="text-sm font-medium" htmlFor="vigilProcessWhitelist">进程白名单（每行一个，加在服务器全局默认之上）</label>
          <Textarea
            id="vigilProcessWhitelist"
            name="vigilProcessWhitelist"
            value={lists.vigilProcessWhitelist}
            onChange={(event) => setLists((current) => ({ ...current, vigilProcessWhitelist: event.target.value }))}
            rows={5}
            className="font-mono"
            placeholder={'Code.exe\npython.exe\nmsedge.exe'}
          />
          <p className="text-2xs text-fg-subtle">
            服务器全局默认白名单：
            {globalWhitelist.length ? globalWhitelist.join('、') : '未配置（仅使用下方比赛白名单）'}
          </p>
          {whitelistDeferred ? <p className="text-xs text-warning-fg">{whitelistDeferred}</p> : null}
          <p className="text-2xs text-fg-subtle">
            开启后，名单外启动的程序按首次、末次和次数合并记录为待核，默认不截图。命中禁用规则时单独告警并首次截图。
          </p>
        </div>
        <div className="space-y-4 rounded-md bg-surface-sunken p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <h3 className="flex items-center gap-2 text-sm font-medium">
                <WifiOff className="size-4 shrink-0" />
                考试网络锁
              </h3>
              <p className="text-xs text-fg-subtle">
                进入考试 WebView 后，只允许访问默认白名单和下方附加白名单；系统层由客户端服务执行，WebView 内也会拦截非白名单 URL。
              </p>
            </div>
            <FlagSwitch
              name="networkLockdownMode"
              checked={vigil.networkLockdownMode}
              onCheckedChange={(checked) => update({ networkLockdownMode: checked })}
            >
              启用网络锁
            </FlagSwitch>
          </div>
          {vigil.networkLockdownMode ? (
            <div className="flex items-start gap-2 rounded-md border border-warning-line bg-warning-soft px-3 py-2 text-xs text-warning-fg">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>
                {snapshot.extras.linkedExamEvents.length
                  ? `已关联考务活动（${snapshot.extras.linkedExamEvents.map((event) => event.title).join('、')}）：此处的「考试网络锁」与考务活动的持久网络策略冲突；启动考务网络策略或一键预登录前必须关闭此开关。`
                  : '注意：此处的「考试网络锁」与考务活动的持久网络策略冲突；若本场比赛关联考务活动并启用考务网络策略，请勿同时开启此项。'}
              </span>
            </div>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0 space-y-1.5">
              <label className="text-sm font-medium">失败策略</label>
              <SimpleSelect
                name="networkLockdownFailurePolicy"
                ariaLabel="失败策略"
                disabled={!vigil.networkLockdownMode}
                value={vigil.networkLockdownFailurePolicy}
                onValueChange={(value) => {
                  if (isOneOf(value, FAILURE_POLICIES)) update({ networkLockdownFailurePolicy: value });
                }}
                options={[
                  { value: 'strict', label: 'strict：失败则不进入考试' },
                  { value: 'report_only', label: 'report_only：失败上报后放行' },
                  ...(vigil.networkLockdownMode ? [] : [{ value: 'off', label: 'off：不启用系统网络锁' }]),
                ]}
              />
            </div>
            <div className="min-w-0 rounded-md border border-line bg-surface p-3 text-xs text-fg-subtle">
              默认白名单会自动包含 OJ、Vigil Server、回环、DNS/DHCP 基础连接。下方只填写这场比赛额外允许的地址。
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0 space-y-1.5">
              <label className="text-sm font-medium" htmlFor="networkWhitelistHosts">附加域名 / Host</label>
              <Textarea
                id="networkWhitelistHosts"
                name="networkWhitelistHosts"
                value={lists.networkWhitelistHosts}
                onChange={(event) => setLists((current) => ({ ...current, networkWhitelistHosts: event.target.value }))}
                rows={4}
                className="font-mono"
                placeholder={'docs.school.edu.cn\n*.school.edu.cn'}
              />
            </div>
            <div className="min-w-0 space-y-1.5">
              <label className="text-sm font-medium" htmlFor="networkWhitelistIps">附加 IP / CIDR</label>
              <Textarea
                id="networkWhitelistIps"
                name="networkWhitelistIps"
                value={lists.networkWhitelistIps}
                onChange={(event) => setLists((current) => ({ ...current, networkWhitelistIps: event.target.value }))}
                rows={4}
                className="font-mono"
                placeholder={'10.1.234.2\n10.1.0.0/16'}
              />
            </div>
            <div className="min-w-0 space-y-1.5">
              <label className="text-sm font-medium" htmlFor="networkWhitelistPorts">附加端口</label>
              <Textarea
                id="networkWhitelistPorts"
                name="networkWhitelistPorts"
                value={lists.networkWhitelistPorts}
                onChange={(event) => setLists((current) => ({ ...current, networkWhitelistPorts: event.target.value }))}
                rows={4}
                className="font-mono"
                placeholder={'80\n443\n8765'}
              />
            </div>
          </div>
        </div>
      </div>
      ) : null}
    </SectionForm>
  );
}

export function VigilEntrySection({ payload }: { payload: TeachWorkbenchPayload }): ReactElement {
  const legacy = useLegacySnapshot();
  const snapshot = legacy.status === 'ready' ? contestOrNull(legacy.snapshot) : null;
  const editable = snapshot !== null && sameContest(snapshot, payload);

  if (legacy.status === 'loading') return <SectionPending />;
  if (legacy.status === 'error' || !legacy.snapshot) {
    return <SectionRejected message={legacy.error ?? '题目集设置没有加载出来。'} />;
  }
  if (!snapshot || !editable) return <SectionRejected message="这里只能编辑当前这场比赛。" />;
  return (
    <VigilEntryForm
      key={snapshot.tid ?? payload.container.id}
      payload={payload}
      snapshot={snapshot}
    />
  );
}

function batchLabel(batch: ContestSnapshot['extras']['teamBatches'][number]): string {
  const state = batch.status === 'open' ? '开放' : '已关闭';
  return `${state} · ${batch.name} · ${batch.teamCount} 队 / ${batch.memberCount} 人`;
}

function readReadinessLevel(value: unknown, label: string): ReadinessLevel {
  if (value === 'pass' || value === 'warning' || value === 'block') return value;
  throw new TypeError(label);
}

function readReadiness(value: unknown): ReadinessReport {
  if (!isRecord(value)) throw new Error('赛前检查响应缺少报告。');
  const result = readReadinessLevel(value.result, '赛前检查响应的结果无效。');
  if (typeof value.teamCount !== 'number' || !Number.isSafeInteger(value.teamCount) || value.teamCount < 0) {
    throw new Error('赛前检查响应的队伍数无效。');
  }
  if (typeof value.memberCount !== 'number' || !Number.isSafeInteger(value.memberCount) || value.memberCount < 0) {
    throw new Error('赛前检查响应的人数无效。');
  }
  if (typeof value.canFinalize !== 'boolean' || typeof value.canStart !== 'boolean') {
    throw new TypeError('赛前检查响应的结论无效。');
  }
  if (value.snapshotHash != null && typeof value.snapshotHash !== 'string') throw new Error('赛前检查响应的快照摘要无效。');
  if (!Array.isArray(value.items)) throw new Error('赛前检查响应缺少明细。');
  const items = value.items.map((item, index) => {
    if (!isRecord(item)) throw new Error(`赛前检查第 ${index + 1} 条明细无效。`);
    const level = readReadinessLevel(item.level, `赛前检查第 ${index + 1} 条级别无效。`);
    if (typeof item.code !== 'string' || typeof item.title !== 'string' || typeof item.message !== 'string') {
      throw new TypeError(`赛前检查第 ${index + 1} 条内容无效。`);
    }
    return { level, code: item.code, title: item.title, message: item.message };
  });
  return {
    result,
    teamCount: value.teamCount,
    memberCount: value.memberCount,
    snapshotHash: typeof value.snapshotHash === 'string' ? value.snapshotHash : null,
    canFinalize: value.canFinalize,
    canStart: value.canStart,
    items,
  };
}

function readinessHeadline(report: ReadinessReport): string {
  if (report.result === 'block') return '存在阻断';
  if (report.canFinalize) return '可定版，尚不可开赛';
  if (report.canStart) return report.result === 'warning' ? '可以开赛，有提醒' : '可以开赛';
  return '尚不可开赛';
}

function PlannedTeamBatchForm({ payload, snapshot }: { payload: TeachWorkbenchPayload; snapshot: ContestSnapshot }) {
  const persisted = snapshot.state.plannedTeamBatchId ?? '';
  const finalized = snapshot.extras.teamBatchId ?? '';
  const canUpdatePlannedTeamBatch = snapshot.extras.canUpdatePlannedTeamBatch && finalized === '';
  const [selectedId, setSelectedId] = useState(persisted || finalized);
  const [finalizeOpen, setFinalizeOpen] = useState(false);
  const [teamReadiness, setTeamReadiness] = useState<ReadinessReport | null>(null);
  const [teamReadinessLoading, setTeamReadinessLoading] = useState(false);
  const [teamReadinessError, setTeamReadinessError] = useState('');
  const batches = snapshot.extras.teamBatches;
  const selected = batches.find((batch) => batch.batchId === selectedId) ?? null;
  const savedSelection = persisted || finalized;
  const dirtyCount = canUpdatePlannedTeamBatch && selectedId !== persisted ? 1 : 0;
  const canFinalizePlannedTeamBatch = snapshot.tid !== null
    && canUpdatePlannedTeamBatch
    && persisted !== ''
    && selectedId === persisted
    && selected?.status === 'closed';
  const save = useSectionSave(payload, dirtyCount, (form, latest) => {
    let plannedTeamBatchId = latest.state.plannedTeamBatchId;
    if (canUpdatePlannedTeamBatch) {
      const raw = form.get(TEAM_BATCH_FIELDS[0]);
      if (typeof raw !== 'string') throw new Error('赛前批次没有提交。');
      if (raw !== '' && !batches.some((batch) => batch.batchId === raw)) throw new Error('赛前批次不在可选列表里。');
      plannedTeamBatchId = raw;
    }
    return contestFormBody({ ...latest.state, plannedTeamBatchId });
  });

  const runTeamReadinessCheck = () => {
    if (teamReadinessLoading || snapshot.tid === null) return;
    setTeamReadinessLoading(true);
    setTeamReadinessError('');
    const path = legacyEditPath(payload.container.type, snapshot.tid);
    void postForm(path, new URLSearchParams({ operation: 'check_team_readiness' }), '赛前检查失败').then((payloadBody) => {
      if (payloadBody.ok !== true) {
        const message = typeof payloadBody.message === 'string' && payloadBody.message.trim()
          ? payloadBody.message
          : typeof payloadBody.error === 'string' && payloadBody.error.trim()
            ? payloadBody.error
            : '赛前检查响应缺少明确的成功标记';
        throw new Error(message);
      }
      setTeamReadiness(readReadiness(payloadBody.readiness));
    }).catch((error: unknown) => {
      console.error('teach team readiness check failed', { id: snapshot.tid, error });
      setTeamReadiness(null);
      setTeamReadinessError(messageOf(error, '赛前检查失败'));
    }).finally(() => {
      setTeamReadinessLoading(false);
    });
  };

  return (
    <>
      <SectionForm save={save}>
        <div className="space-y-2 rounded-lg bg-surface-sunken p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <label className="text-sm font-medium">赛前组队批次</label>
              <p className="mt-1 text-xs leading-5 text-fg-subtle">
                可选。开放批次只建立管理关联，组队仍可继续；关闭后再由管理员显式锁定阵容并生成本场独立快照。
              </p>
            </div>
            {finalized ? (
              <Badge variant="outline">已定版 · 不自动同步</Badge>
            ) : persisted ? (
              <Badge variant="outline" tone={selected?.status === 'closed' ? 'warning' : 'info'}>
                {selected?.status === 'closed' ? '已预绑定 · 待定版' : '已预绑定 · 开放组队中'}
              </Badge>
            ) : null}
          </div>
          <SimpleSelect
            name={canUpdatePlannedTeamBatch ? 'plannedTeamBatchId' : undefined}
            value={selectedId}
            onValueChange={setSelectedId}
            disabled={!canUpdatePlannedTeamBatch}
            options={[
              { value: '', label: '不预绑定批次（保持现有比赛内组队方式）' },
              ...batches.map((batch) => ({ value: batch.batchId, label: batchLabel(batch) })),
            ]}
          />
          {!canUpdatePlannedTeamBatch && persisted ? <input type="hidden" name="plannedTeamBatchId" value={persisted} /> : null}
          {selected ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3 py-2.5 text-xs">
              <span className="text-fg-muted">
                当前批次：{selected.teamCount} 支队伍 · {selected.memberCount} 名成员 ·
                {selected.status === 'open' ? ' 仍可继续组队' : ' 阵容已冻结'}
              </span>
              {canFinalizePlannedTeamBatch ? (
                <Button type="button" variant="secondary" size="sm" onClick={() => setFinalizeOpen(true)}>
                  <ClipboardCheck /> 锁定阵容并生成快照
                </Button>
              ) : null}
            </div>
          ) : null}
          {finalized ? (
            <p className="text-xs text-fg-subtle">本场运行时只读取已定版的 ContestTeam；后续批次变化不会同步到比赛。</p>
          ) : snapshot.extras.activeTeamCount > 0 ? (
            <p className="text-xs text-warning-fg">本场已经存在比赛内队伍，不能再更换或绑定赛前批次。</p>
          ) : selectedId ? (
            <p className="text-xs text-fg-subtle">预绑定不会创建临时队伍；定版时任一成员资格失败都会整批拒绝。</p>
          ) : (
            <p className="text-xs text-fg-subtle">也可以不使用批次，继续沿用比赛内直接组队。</p>
          )}
          <div className="mt-4 space-y-3 border-t border-line-subtle pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">赛前就绪检查</p>
                <p className="mt-1 text-xs leading-5 text-fg-subtle">
                  只读检查已保存配置；不会自动关批、定版或探测客户端安装。
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={teamReadinessLoading || selectedId !== savedSelection}
                onClick={runTeamReadinessCheck}
              >
                <RefreshCw />
                {teamReadiness ? '重新检查' : '运行检查'}
              </Button>
            </div>
            {selectedId !== savedSelection ? <p className="text-xs text-warning-fg">请先保存批次选择，再运行赛前检查。</p> : null}
            {teamReadinessError ? <Alert tone="danger">{teamReadinessError}</Alert> : null}
            {teamReadiness ? (
              <div className="space-y-3 rounded-lg border border-line bg-surface p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge
                      variant="outline"
                      tone={teamReadiness.result === 'pass' ? 'success' : teamReadiness.result === 'warning' ? 'warning' : 'danger'}
                    >
                      {readinessHeadline(teamReadiness)}
                    </Badge>
                    <span className="text-xs tabular text-fg-subtle">
                      {teamReadiness.teamCount} 队 · {teamReadiness.memberCount} 人
                    </span>
                  </div>
                  {teamReadiness.canFinalize ? (
                    <Button type="button" variant="secondary" size="sm" onClick={() => setFinalizeOpen(true)}>
                      <ClipboardCheck /> 锁定阵容并生成快照
                    </Button>
                  ) : null}
                </div>
                {teamReadiness.snapshotHash ? (
                  <p className="break-all font-mono text-2xs text-fg-subtle">snapshot {teamReadiness.snapshotHash}</p>
                ) : null}
                {(['block', 'warning', 'pass'] as const).map((level) => {
                  const levelItems = teamReadiness.items.filter((item) => item.level === level);
                  if (levelItems.length === 0) return null;
                  const LevelIcon = level === 'pass' ? CheckCircle2 : AlertTriangle;
                  const iconClass = level === 'pass' ? 'text-success-fg' : level === 'warning' ? 'text-warning-fg' : 'text-danger-fg';
                  return (
                    <div key={level} className="space-y-1.5">
                      {levelItems.map((item, index) => (
                        <div key={`${item.code}:${index}`} className="flex items-start gap-2 rounded-lg bg-surface-sunken px-3 py-2">
                          <LevelIcon className={`mt-0.5 size-4 shrink-0 ${iconClass}`} />
                          <div className="min-w-0">
                            <p className="text-xs font-medium">{item.title}</p>
                            <p className="mt-0.5 text-xs leading-5 text-fg-subtle">{item.message}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
      </SectionForm>
      <Dialog open={finalizeOpen} onOpenChange={setFinalizeOpen}>
        <TeamDialogContent
          titleId="finalize-team-batch-dialog-title"
          descriptionId="finalize-team-batch-dialog-description"
          title="锁定阵容并生成快照？"
          description="系统会重新校验整批成员，并为本场比赛生成一份不可自动同步的独立队伍快照。"
          icon={<ClipboardCheck />}
          onClose={() => setFinalizeOpen(false)}
          className="sm:max-w-lg"
        >
          <form method="post" action={domainPath(legacyEditPath(payload.container.type, snapshot.tid))} className="flex min-h-0 flex-1 flex-col">
            <input type="hidden" name="operation" value="finalize_team_batch" />
            <input type="hidden" name="plannedTeamBatchId" value={persisted} />
            <TeamDialogBody>
              <div className="rounded-lg bg-surface-sunken p-4 ring-1 ring-line">
                <p className="text-sm font-semibold">{selected?.name || '当前预绑定批次'}</p>
                <p className="mt-1.5 text-sm leading-6 text-fg-muted">
                  {selected?.teamCount ?? 0} 支队伍 · {selected?.memberCount ?? 0} 名成员。定版成功后，批次仍可供其他比赛独立使用。
                </p>
              </div>
              <p className="text-sm leading-6 text-fg-muted">
                比赛开始、已有提交、已有比赛队伍或成员资格变化时，服务端会拒绝且不会留下半批队伍。
              </p>
            </TeamDialogBody>
            <TeamDialogFooter>
              <Button type="button" variant="secondary" onClick={() => setFinalizeOpen(false)} className={TEAM_DIALOG_BUTTON_CLASS}>
                取消
              </Button>
              <Button type="submit" variant="primary" className={TEAM_DIALOG_BUTTON_CLASS}>
                确认定版
              </Button>
            </TeamDialogFooter>
          </form>
        </TeamDialogContent>
      </Dialog>
    </>
  );
}

export function PlannedTeamBatchSection({ payload }: { payload: TeachWorkbenchPayload }): ReactElement | null {
  const legacy = useLegacySnapshot();
  if (legacy.status === 'loading') return <SectionPending />;
  if (legacy.status === 'error' || !legacy.snapshot) {
    return <SectionRejected message={legacy.error ?? '题目集设置没有加载出来。'} />;
  }
  const snapshot = contestOrNull(legacy.snapshot);
  if (!snapshot || !sameContest(snapshot, payload)) return <SectionRejected message="这里只能编辑当前这场比赛。" />;
  const allowed = usesAcmScoring(snapshot.state) && payload.capabilities.canManageTeamBatches
    && snapshot.extras.canManageTeamBatches && snapshot.state.participationMode === 'team';
  if (!allowed) return null;
  return <PlannedTeamBatchForm key={`${snapshot.state.plannedTeamBatchId ?? ''}:${snapshot.extras.teamBatchId ?? ''}`} payload={payload} snapshot={snapshot} />;
}

export function VerifierSection({ payload }: { payload: TeachWorkbenchPayload }): ReactElement {
  return (
    <TeachCollaboratorsPanel
      type={payload.container.type}
      id={payload.container.id}
      noun="比赛"
      defaultPreset="verifier"
      title="协作者与验题人"
      description="统一管理此题目集的验题人与协作者。勾选「同步授予赛内题目验题权」后，将自动对赛内所有题目（含后续新增题）派生单题验题权，移除或删题集时自动清理。"
    />
  );
}

function showsRating(rule: string): boolean {
  return RATING_RULES.has(rule);
}

function readLangs(form: FormData): string[] {
  const value = form.get('langs');
  if (typeof value !== 'string') throw new Error('允许语言没有提交。');
  return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}

function readOwnedFlag(form: FormData, name: (typeof OTHER_FIELDS)[number], label: string): boolean {
  const value = form.get(name);
  if (value == null) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${label}的值无效。`);
}

interface OtherDraft {
  rated: boolean;
  autoHide: boolean;
  langs: string[];
}

function OtherContestForm({ payload, snapshot }: { payload: TeachWorkbenchPayload; snapshot: ContestSnapshot }) {
  const state = snapshot.state;
  const configured = payload.container.setPublication != null;
  const isSetConfigContest = configured || state.rule === 'contest';
  const team = state.participationMode === 'team';
  const rating = showsRating(state.rule);
  const ratedDisabled = team || isSetConfigContest;
  const showRated = rating || isSetConfigContest;
  const canAutoHide = snapshot.extras.canAutoHideProblems;
  const base: OtherDraft = {
    rated: ratedDisabled ? false : state.rated,
    autoHide: state.autoHide,
    langs: state.langs,
  };
  const [draft, setDraft] = useState<OtherDraft>(base);
  const [langs, setLangs] = useState<LangOption[]>(() => resolveLangs(state.langs));
  const comparable: OtherDraft = { ...draft, langs: langs.map((item) => item.value) };
  const dirtyKeys = OTHER_FIELDS.filter((key) => {
    if (key === 'langs') return !configured;
    if (key === 'rated') return rating && !isSetConfigContest;
    if (key === 'autoHide') return canAutoHide;
    return true;
  });
  const dirtyCount = countChangedKeys(base, comparable, dirtyKeys);
  const save = useSectionSave(payload, dirtyCount, (form, latest) => {
    const patch: Partial<ContestFormState> = configured ? {} : { langs: readLangs(form) };
    const latestSetConfig = configured || latest.state.rule === 'contest';
    if (latestSetConfig) {
      patch.rated = false;
    } else if (showsRating(latest.state.rule)) {
      patch.rated = latest.state.participationMode === 'team' ? false : readOwnedFlag(form, 'rated', '计入 Rating');
    }
    if (latest.extras.canAutoHideProblems) patch.autoHide = readOwnedFlag(form, 'autoHide', '自动隐藏题目');
    return contestFormBody({ ...latest.state, ...patch });
  });

  return (
    <SectionForm save={save}>
      {showRated || canAutoHide ? (
        <div className="flex flex-wrap gap-4">
          {showRated ? (
            <div className="flex flex-col gap-1">
              <FlagSwitch
                name="rated"
                checked={ratedDisabled ? false : draft.rated}
                disabled={ratedDisabled}
                onCheckedChange={(checked) => setDraft((current) => ({ ...current, rated: checked }))}
              >
                计入 Rating
              </FlagSwitch>
              {isSetConfigContest ? <p className="text-xs text-fg-subtle">{SET_CONFIG_RATED_NOTE}</p> : null}
            </div>
          ) : null}
          {canAutoHide ? (
            <FlagSwitch
              name="autoHide"
              checked={draft.autoHide}
              onCheckedChange={(checked) => setDraft((current) => ({ ...current, autoHide: checked }))}
            >
              比赛中自动隐藏题目（赛后自动公开）
            </FlagSwitch>
          ) : null}
        </div>
      ) : null}
      {!configured ? <div className="space-y-1.5">
        <label className="text-sm font-medium">允许语言（留空为全部）</label>
        <MultiSelect<LangOption>
          options={COMMON_LANG_OPTIONS}
          value={langs}
          onChange={setLangs}
          getKey={(option) => option.value}
          getLabel={(option) => `${option.label} (${option.value})`}
          renderChip={(option) => <span className="font-mono">{option.label}</span>}
          renderOption={(option) => (
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-medium">{option.label}</span>
              <span className="shrink-0 font-mono text-2xs text-fg-subtle">{option.value}</span>
            </div>
          )}
          name="langs"
          placeholder="留空 = 全部"
        />
      </div> : null}
    </SectionForm>
  );
}

export function OtherContestSettingsSection({ payload }: { payload: TeachWorkbenchPayload }): ReactElement {
  const legacy = useLegacySnapshot();
  if (legacy.status === 'loading') return <SectionPending />;
  if (legacy.status === 'error' || !legacy.snapshot) {
    return <SectionRejected message={legacy.error ?? '题目集设置没有加载出来。'} />;
  }
  const snapshot = contestOrNull(legacy.snapshot);
  if (!snapshot || !sameContest(snapshot, payload)) return <SectionRejected message="这里只能编辑当前这场比赛。" />;
  const key = JSON.stringify({
    rule: snapshot.state.rule,
    rated: snapshot.state.rated,
    allowVirtual: snapshot.state.allowVirtual,
    allowPrint: snapshot.state.allowPrint,
    autoHide: snapshot.state.autoHide,
    langs: snapshot.state.langs,
    team: snapshot.state.participationMode,
  });
  return <OtherContestForm key={key} payload={payload} snapshot={snapshot} />;
}
