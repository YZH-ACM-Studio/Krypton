import { domainPath } from '@/lib/domain-path';
import { parseTeachTab, setDrawRounds, teachPath, teachTabsFor, summarizeSetSettings, teachStatusOf } from '@hydrooj/common';
import type { TeachStatus, TeachTab, TeachType } from '@hydrooj/common';
import { Eye, MoreHorizontal } from 'lucide-react';
import { useRef, useState } from 'react';
import { TeacherReadiness } from '@/components/exam/vigil-readiness';
import { TeacherDevices } from '@/components/exam/vigil-teacher-devices';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { confirmDialog } from '@/components/ui/dialog';
import { StatusDot } from '@/components/ui/display';
import { Menu } from '@/components/ui/menu';
import type { MenuItem } from '@/components/ui/menu';
import { Page, PageHeader } from '@/components/ui/page';
import { PageTabs } from '@/components/ui/page-tabs';
import { toast } from '@/components/ui/toast';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { useBootstrap } from '@/lib/bootstrap';
import { useClockNow, useExamClock, type ExamServerClock } from '@/lib/exam-server-clock';
import { AdvancedTab } from './tabs/advanced';
import { hasManagementTools, ManagementTab } from './tabs/management';
import { GradesTab } from './tabs/grades';
import { OverviewTab } from './tabs/overview';
import type { PassRateProblemSelection, PassRateViewState } from './tabs/overview-pass-rates';
import { ProblemsTab } from './tabs/problems';
import { RecordsTab } from './tabs/records';
import { SettingsContestTab } from './tabs/settings-contest';
import { SettingsHomeworkTab } from './tabs/settings-homework';
import { SettingsPracticeTab } from './tabs/settings-practice';
import { SetSettingsTab } from './tabs/set-advanced-settings';
import { readCurrentWorkbench, type SavedSettings } from './tabs/set-settings-model';
import { StudentsTab } from './tabs/students';
import type { RosterProblemFilter } from './tabs/students-roster';
import { postJson } from './api';
import { teachSetTypeLabel } from './shared-preview-dialog';
import { LegacySnapshotProvider, SharePanel, WorkbenchDirtyProvider, useWorkbenchDirty, useLegacySnapshot } from './settings-kit';
import {
  effectiveTeachCapabilities,
  formatTeachWindow,
  parseTeachWorkbenchPayload,
  TEACH_ROLE_LABEL,
  TEACH_STATUS_LABEL,
  usesAcmScoring,
} from './model';
import type { EffectiveTeachCapabilities, TeachAudienceSummary, TeachWorkbenchPayload } from './model';
import { TeachCollaboratorsPanel } from './teach-collab-panel';
import { TeachExportButton } from './export-center';
import type { GradeFilter } from './export-center-model';
import { WorkbenchSaveContext } from './workbench-save';

const TAB_LABEL: Record<TeachTab, string> = {
  overview: '概况',
  problems: '题目',
  students: '学生与权限',
  settings: '设置',
  grades: '成绩',
  records: '提交',
  management: '管理',
  advanced: '高级',
};

const DISCARD_MESSAGE = '切换页签会丢掉还没保存的修改。';
const DISCARD_TITLE = '放弃未保存的修改？';
const HOUR_MS = 60 * 60 * 1000;

function draftNotice(beginAt: string | null, now: number): string {
  if (!beginAt) return '已保存为草稿，尚未发布。学生还不能进入。';
  const begin = Date.parse(beginAt);
  if (!Number.isFinite(begin)) return '已保存为草稿，尚未发布。学生还不能进入。';
  if (begin <= now) return '已到开始时间，尚未发布，学生无法进入。';
  if (begin - now <= 24 * HOUR_MS) return '开始时间在 24 小时内，这份题目集尚未发布。';
  return '已保存为草稿，尚未发布。学生还不能进入。';
}

function homeworkMissingGroups(container: TeachWorkbenchPayload['container']): boolean {
  return container.type === 'homework'
    && (container.audience.mode !== 'groups' || container.audience.groupNames.length === 0);
}

function DraftPublishAlert({ payload, clock }: { payload: TeachWorkbenchPayload; clock: ExamServerClock }) {
  const now = useClockNow(clock);
  const container = payload.container;
  const [confirmAudience, setConfirmAudience] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const begun = container.beginAt !== null && Date.parse(container.beginAt) <= now;
  const missingGroups = homeworkMissingGroups(container);
  return (
    <Alert
      tone={begun ? 'danger' : 'warning'}
      action={(
        <Button
          type="button"
          variant="primary"
          size="sm"
          loading={publishing}
          disabled={missingGroups || !confirmAudience || publishing}
          onClick={() => {
            setPublishing(true);
            setPublishError(null);
            void postJson(`/teach/${container.type}/${container.id}/publish`, { confirmAudience: true }, '发布失败，请稍后重试。')
              .then(() => { window.location.reload(); })
              .catch((error: unknown) => {
                setPublishError(error instanceof Error && error.message ? error.message : '发布失败，请稍后重试。');
                setPublishing(false);
              });
          }}
        >
          发布题目集
        </Button>
      )}
    >
      <span className="block">{draftNotice(container.beginAt, now)}</span>
      {container.setSummary ? <span className="mt-1 block">{container.setSummary}</span> : null}
      {missingGroups ? (
        <span className="mt-1 block text-xs">作业尚未指定用户组，请先在「学生与权限」页签选择至少一个用户组后再发布。</span>
      ) : null}
      <label className="mt-2 flex items-center gap-2 text-sm">
        <Checkbox
          checked={confirmAudience}
          disabled={missingGroups}
          onChange={(event) => setConfirmAudience(event.target.checked)}
        />
        我已确认给谁做
      </label>
      {publishError ? <span className="mt-2 block">{publishError}</span> : null}
    </Alert>
  );
}

interface TeachTabProps {
  payload: TeachWorkbenchPayload;
  onNavigateTab: (tab: TeachTab) => void;
  onSettingsSaved?: (result: SavedSettings) => void;
  onLegacyAssignCleared?: () => void;
  onRefresh?: (payload: TeachWorkbenchPayload) => void;
  exportFilter?: { current: GradeFilter | null };
  passRateViewState?: PassRateViewState;
  onPassRateViewStateChange?: (state: PassRateViewState) => void;
  onSelectProblemStat?: (selection: PassRateProblemSelection) => void;
  problemFilter?: RosterProblemFilter | null;
  onClearProblemFilter?: () => void;
  onReturnToOverview?: () => void;
  rosterGroupId?: string;
  onRosterGroupIdChange?: (groupId: string) => void;
  actorUid?: number | null;
}

function namedList(names: readonly string[], empty: string): string {
  if (names.length === 0) return empty;
  return names.join('、');
}

function audienceSummary(audience: TeachAudienceSummary, type: TeachType): string {
  if (type === 'homework' && (audience.mode !== 'groups' || audience.groupNames.length === 0)) {
    return '尚未指定用户组';
  }
  if (audience.mode === 'all') return '所有人';
  if (audience.mode === 'redeem_only') return '仅兑换码';
  if (audience.mode === 'groups') return namedList(audience.groupNames, '未选择用户组');
  if (audience.mode === 'schools') return namedList(audience.schoolNames, '未选择学校');
  const unexpected: never = audience.mode;
  throw new TypeError(`teach_audience_invalid:${String(unexpected)}`);
}

function StatusMark({ status }: { status: TeachStatus }) {
  const label = TEACH_STATUS_LABEL[status];
  if (status === 'open') return <span>{label}</span>;
  let dot: ReactNode;
  if (status === 'running') dot = <StatusDot tone="success" pulse />;
  else if (status === 'upcoming') dot = <StatusDot tone="info" />;
  else if (status === 'ended') dot = <StatusDot />;
  else throw new TypeError(`teach_status_invalid:${String(status)}`);
  return (
    <span className="inline-flex items-center gap-1.5">
      {dot}
      {label}
    </span>
  );
}

function visibleTabsFor(payload: TeachWorkbenchPayload, caps: EffectiveTeachCapabilities): TeachTab[] {
  const type = payload.container.type;
  return teachTabsFor(type).filter((tab) => {
    if (tab === 'overview' || tab === 'problems') return true;
    if (tab === 'students') {
      return type === 'practice'
        ? caps.canEditContent
        : (caps.canEditContent || caps.canManageExamAnswers || caps.canViewRoster);
    }
    if (tab === 'settings') {
      return caps.canEditContent
        || caps.canManageCollaborators
        || caps.canShare
        || caps.canDelete
        || caps.canGenerateCopyShareCode
        || caps.canGenerateCollabShareCode;
    }
    if (tab === 'grades') return caps.canViewGrades || caps.canGrade || (type === 'practice' && caps.canViewRoster);
    if (tab === 'records') return caps.canViewCode || caps.canGrade || caps.canRejudgeRecords;
    if (tab === 'management') return hasManagementTools(payload);
    if (tab === 'advanced') return caps.canEditContent || (type !== 'practice' && type !== 'homework' && caps.canManageCollaborators);
    return true;
  });
}

function SettingsTab(props: TeachTabProps) {
  const caps = effectiveTeachCapabilities(props.payload.capabilities);
  if (!caps.canEditContent) {
    return (
      <div className="flex max-w-3xl flex-col gap-6">
        <TeachCollaboratorsPanel type={props.payload.container.type} id={props.payload.container.id} />
        <SharePanel
          type={props.payload.container.type}
          id={props.payload.container.id}
          canShare={caps.canShare}
          canGenerateCopyShareCode={caps.canGenerateCopyShareCode}
          canGenerateCollabShareCode={caps.canGenerateCollabShareCode}
        />
      </div>
    );
  }
  if (props.payload.container.setPublication != null) {
    return (
      <SetSettingsTab
        payload={props.payload}
        onSaved={props.onSettingsSaved}
        onRefresh={props.onRefresh}
        onNavigateTab={props.onNavigateTab}
      />
    );
  }
  const type = props.payload.container.type;
  if (type === 'homework') return <SettingsHomeworkTab {...props} />;
  if (type === 'practice') return <SettingsPracticeTab {...props} />;
  if (type === 'exam' || type === 'acm' || type === 'oi') return <SettingsContestTab {...props} />;
  const unexpected: never = type;
  throw new TypeError(`teach_type_invalid:${String(unexpected)}`);
}

function studentsSectionFromLocation(): 'roster' | 'config' | undefined {
  const value = new URLSearchParams(window.location.search).get('section');
  if (value === 'roster' || value === 'config') return value;
  return undefined;
}

function StudentsEntryTab(props: TeachTabProps) {
  const initialSection = props.problemFilter ? 'roster' : studentsSectionFromLocation();
  return (
    <StudentsTab
      {...props}
      initialSection={initialSection}
      initialGroupId={props.rosterGroupId}
      onGroupIdChange={props.onRosterGroupIdChange}
      actorUid={props.actorUid}
    />
  );
}

function WorkbenchTab({ tab, ...props }: TeachTabProps & { tab: TeachTab }) {
  if (tab === 'overview') return <OverviewTab {...props} />;
  if (tab === 'problems') return <ProblemsTab {...props} />;
  if (tab === 'students') return <StudentsEntryTab {...props} />;
  if (tab === 'settings') return <SettingsTab {...props} />;
  if (tab === 'grades') return <GradesTab {...props} />;
  if (tab === 'records') return <RecordsTab {...props} />;
  if (tab === 'management') return <ManagementTab payload={props.payload} />;
  if (tab === 'advanced') return <AdvancedTab {...props} />;
  const unexpected: never = tab;
  throw new TypeError(`teach_tab_invalid:${String(unexpected)}`);
}

function tabFromLocation(type: TeachType): TeachTab {
  return parseTeachTab(new URLSearchParams(window.location.search).get('tab'), type);
}

function WorkbenchWindowLabel({
  type,
  beginAt,
  endAt,
  durationMinutes,
  clock,
}: {
  type: TeachType;
  beginAt: string | null;
  endAt: string | null;
  durationMinutes: number | null;
  clock: ExamServerClock;
}) {
  const now = useClockNow(clock);
  const windowLabel = formatTeachWindow({
    type,
    beginAt,
    endAt,
    durationMinutes,
  }, new Date(now));
  return <span className="tabular">{windowLabel}</span>;
}

function WorkbenchView({
  payload: initialPayload,
  generatedAt,
  actorUid,
}: {
  payload: TeachWorkbenchPayload;
  generatedAt: string;
  actorUid: number;
}) {
  const clock = useExamClock(generatedAt);
  const [saved, setPayload] = useState(initialPayload);
  const legacy = useLegacySnapshot();
  const latest = saved.container.setPurpose ? null : (legacy.snapshot?.kind === 'contest' ? legacy.snapshot.value : null);
  const payload = latest?.tid === saved.container.id && latest.state.participationMode !== saved.container.participationMode
    ? { ...saved, container: {
      ...saved.container,
      participationMode: latest.state.participationMode,
      links: {
        ...saved.container.links,
        teams: latest.state.participationMode === 'team' && usesAcmScoring(latest.state) ? domainPath(`/contest/${latest.tid}/teams`) : null,
      },
    } }
    : saved;
  const legacyStale = useRef(false);
  const paperStale = useRef(false);
  const [navigationError, setNavigationError] = useState('');
  const refreshWorkbench = (refreshed: TeachWorkbenchPayload) => {
    paperStale.current = false;
    setPayload(refreshed);
  };
  const onLegacyAssignCleared = () => {
    legacyStale.current = true;
    setPayload((current) => ({ ...current, legacyAssign: [] }));
  };
  const onSettingsSaved = (result: SavedSettings) => {
    legacyStale.current = true;
    const nowAcm = result.settings.codePolicy === 'acm';
    // A policy switch changes the meaning of each displayed score. Only advance a matching paper in place.
    const needsPaper = nowAcm !== (payload.container.setCodePolicy === 'acm')
      || (nowAcm
        ? payload.paper.hintRevision !== undefined && payload.paper.hintRevision !== result.expectedRevision
        : payload.paper.revision !== result.expectedRevision);
    if (needsPaper) paperStale.current = true;
    const now = clock.now();
    setPayload((current) => {
      const nextCodePolicy = result.settings.codePolicy;
      const paper = { ...current.paper };
      if (!result.settings.draw.enabled) {
        delete paper.drawPools;
        paper.examPaperQuotas = null;
      }
      if (!needsPaper && !nowAcm) {
        paper.revision = result.revision;
        paper.drawRounds = setDrawRounds(result.settings);
      }
      if (!needsPaper && nowAcm && paper.hintRevision !== undefined) paper.hintRevision = result.revision;
      const nextParticipation = result.audience?.participationMode ?? current.container.participationMode;
      const nextAudience = result.audience
        ? result.audience.participantScopeMode === 'groups'
          ? {
              mode: 'groups' as const,
              groupNames: result.audience.participantGroupIds.map((gid) => {
                const found = result.groups.find((group) => group.id === gid);
                return found?.name ?? '已删除的组';
              }),
              schoolNames: [],
              boundStudentCount: current.container.audience.boundStudentCount,
            }
          : result.audience.participantScopeMode === 'schools'
            ? {
                mode: 'schools' as const,
                groupNames: [],
                schoolNames: result.audience.participantSchoolIds.map((sid) => {
                  const found = result.schools.find((school) => school.id === sid);
                  return found?.name ?? sid;
                }),
                boundStudentCount: null,
              }
            : {
                mode: 'all' as const,
                groupNames: [],
                schoolNames: [],
                boundStudentCount: null,
              }
        : current.container.audience;
      return {
        ...current,
        legacyAssign: result.legacyAssign,
        paper,
        container: {
          ...current.container,
          ...(result.basic ? { title: result.basic.title, beginAt: result.basic.beginAt, endAt: result.basic.endAt, status: result.basic.beginAt && result.basic.endAt ? teachStatusOf({ type: current.container.type, beginAt: result.basic.beginAt, endAt: result.basic.endAt }, new Date(now)) : 'upcoming' } : {}),
          durationMinutes: result.settings.personalLimit.hours === null ? null : Math.round(result.settings.personalLimit.hours * 60),
          examAttemptLimit: 1 + result.settings.retake.extra,
          examPassScore: result.settings.retake.passScore,
          setCodePolicy: nextCodePolicy,
          setSummary: summarizeSetSettings(result.settings),
          lockAt: result.lockAt,
          participationMode: nextParticipation,
          audience: nextAudience,
          links: {
            ...current.container.links,
            teams: nextParticipation === 'team' && usesAcmScoring({ setCodePolicy: nextCodePolicy, rule: current.container.rule })
              ? domainPath(`/contest/${current.container.id}/teams`)
              : null,
          },
        },
      };
    });
  };
  const { dirtyTabs } = useWorkbenchDirty();
  const exportFilter = useRef<GradeFilter | null>(null);
  const container = payload.container;
  const caps = effectiveTeachCapabilities(payload.capabilities);
  const allowedTabs = visibleTabsFor(payload, caps);
  const [tab, setTab] = useState<TeachTab>(() => {
    const requested = tabFromLocation(container.type);
    return allowedTabs.includes(requested) ? requested : 'overview';
  });
  const [passRateViewState, setPassRateViewState] = useState<PassRateViewState>({
    sectionId: null,
    summaryPage: 0,
    detailPage: 0,
  });
  const [rosterProblemFilter, setRosterProblemFilter] = useState<RosterProblemFilter | null>(null);
  const [rosterGroupId, setRosterGroupId] = useState('');
  const canDrillProblemRoster = (
    caps.canViewGrades
    && caps.canViewRoster
    && container.type !== 'practice'
    && allowedTabs.includes('students')
  );
  const activeProblemFilter = canDrillProblemRoster ? rosterProblemFilter : null;
  const activeTab: TeachTab = allowedTabs.includes(tab) ? tab : 'overview';
  const tabRef = useRef(activeTab);
  const dirtyRef = useRef(dirtyTabs);
  const switching = useRef(false);
  const savesInFlight = useRef(0);
  const [discardState, setDiscardState] = useState<'confirming' | 'discarded' | null>(null);
  tabRef.current = activeTab;
  dirtyRef.current = dirtyTabs;

  function beginSave() {
    savesInFlight.current += 1;
    return () => { savesInFlight.current -= 1; };
  }

  async function chooseTab(next: TeachTab) {
    if (!allowedTabs.includes(next)) return;
    const current = tabRef.current;
    if (next === current || switching.current) return;
    if (savesInFlight.current) {
      toast.info('设置正在保存，请在保存完成后切换页签。');
      return;
    }
    const editsAtClick = dirtyRef.current;
    const dirty = editsAtClick.has(current);
    const editedDuringRead = () => !dirty && (dirtyRef.current !== editsAtClick || savesInFlight.current > 0);
    switching.current = true;
    try {
      if (dirty) {
        // A timer may already be due when the teacher opens the dialog.
        flushSync(() => setDiscardState('confirming'));
        const discard = await confirmDialog(DISCARD_MESSAGE, {
          title: DISCARD_TITLE,
          confirmLabel: '放弃修改',
          destructive: true,
        });
        if (!discard || tabRef.current !== current) return;
        // Remove the abandoned editor before any read, even if the read fails immediately.
        flushSync(() => setDiscardState('discarded'));
      }
      setNavigationError('');
      if ((next === 'advanced' || (next === 'students' && !container.setPurpose)) && legacyStale.current && caps.canEditContent) {
        try {
          await legacy.reload();
          if (editedDuringRead()) {
            setNavigationError('读取设置期间本页有改动，请核对后再切换页签。');
            return;
          }
          legacyStale.current = false;
        } catch (cause) {
          setNavigationError(cause instanceof Error ? cause.message : '无法读取最新设置。');
          return;
        }
      }
      // The composition page can change any paper in another window.
      if (paperStale.current || next === 'problems') {
        try {
          const refreshed = await readCurrentWorkbench(container.type, container.id);
          if (editedDuringRead()) {
            setNavigationError('读取题单期间本页有改动，请核对后再切换页签。');
            return;
          }
          refreshWorkbench(refreshed);
        } catch (cause) {
          setNavigationError(cause instanceof Error ? cause.message : '无法读取最新题单。');
          return;
        }
      }
      window.history.replaceState(null, '', domainPath(teachPath(container.type, container.id, next)));
      if (next !== 'students') setRosterProblemFilter(null);
      setTab(next);
    } finally {
      switching.current = false;
      if (dirty) setDiscardState(null);
    }
  }

  const handleSelfRevoke = async () => {
    const confirmed = await confirmDialog('退出后将失去该题目集的协作权限，如需恢复须重新被邀请。', {
      title: `退出「${container.title}」的协作？`,
      confirmLabel: '退出协作',
      destructive: true,
    });
    if (!confirmed) return;
    setNavigationError('');
    try {
      await postJson(`/teach/${container.type}/${container.id}/collaborators/revoke`, { selfRevoke: true }, '退出协作失败，请稍后重试。');
      window.location.href = domainPath('/teach');
    } catch (cause) {
      setNavigationError(cause instanceof Error && cause.message ? cause.message : '退出协作失败，请稍后重试。');
    }
  };

  const menuItems: MenuItem[] = [];
  if (caps.canGenerateCopyShareCode) {
    menuItems.push({ label: '复制为新题目集', href: domainPath(`/teach/new?copy=${container.type}:${container.id}`) });
  }
  if (container.links.scoreboard !== null) {
    menuItems.push({ label: '查看排行榜', href: domainPath(container.links.scoreboard) });
  }
  if (caps.canSelfRevoke) {
    menuItems.push({ label: '退出协作', danger: true, onSelect: () => { void handleSelfRevoke(); } });
  }
  const onNavigateTab = (next: TeachTab) => {
    void chooseTab(next);
  };
  const handleSelectProblemStat = (selection: PassRateProblemSelection) => {
    if (!canDrillProblemRoster) return;
    setPassRateViewState(selection.viewState);
    setRosterProblemFilter({
      pid: selection.docId,
      problemCode: selection.pid,
      problemLabel: selection.title,
      outcome: selection.filter,
      fromOverview: true,
    });
    void chooseTab('students');
  };
  const handleReturnToOverview = () => {
    void chooseTab('overview');
  };
  const roleBadgeLabel =
    caps.role === 'collaborator'
      ? (caps.preset ? TEACH_ROLE_LABEL[caps.preset] : '协作者')
      : null;

  return (
    <Page width="wide">
      <PageHeader
        breadcrumb={(
          <Breadcrumb items={[
            { label: '题目集', href: domainPath('/teach') },
            { label: container.title },
          ]}
          />
        )}
        title={container.title}
        meta={(
          <>
            <Badge variant="outline">{teachSetTypeLabel(container.type, container.rule, container.setPurpose)}</Badge>
            {roleBadgeLabel ? <Badge variant="soft" tone="info">{roleBadgeLabel}</Badge> : null}
            <StatusMark status={container.status} />
            <WorkbenchWindowLabel
              type={container.type}
              beginAt={container.beginAt}
              endAt={container.endAt}
              durationMinutes={container.durationMinutes}
              clock={clock}
            />
            <span className="max-w-full min-w-0">{`· ${audienceSummary(container.audience, container.type)}`}</span>
          </>
        )}
        actions={(
          <>
            <TeachExportButton payload={payload} filter={exportFilter} />
            <Button asChild variant="secondary">
              <a href={domainPath(container.links.studentView)} target="_blank" rel="noreferrer">
                <Eye />
                学生视角
              </a>
            </Button>
            {menuItems.length > 0 ? (
              <Menu
                label="更多"
                trigger={(props) => (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    aria-label="更多"
                    type="button"
                    {...props}
                  >
                    <MoreHorizontal />
                  </Button>
                )}
                items={menuItems}
              />
            ) : null}
          </>
        )}
        tabs={(
          <PageTabs
            aria-label="题目集页签"
            value={activeTab}
            onValueChange={onNavigateTab}
            items={allowedTabs.map((value) => ({
              value,
              label: TAB_LABEL[value],
              count: value === 'problems' ? payload.paper.problems.length : undefined,
            }))}
          />
        )}
      />
      {container.type !== 'practice' && container.vigilEnabled && caps.canAdjustClientPerformance ? (
        <TeacherDevices key={container.id} tid={container.id} />
      ) : null}
      {container.type !== 'practice' && container.vigilEnabled && caps.canApproveOpenException ? (
        <TeacherReadiness key={`review-${container.id}`} type={container.type} tid={container.id} />
      ) : null}
      {caps.role === 'collaborator' && !caps.canEditContent && !caps.canAdjustClientPerformance && !caps.canApproveOpenException ? (
        <Alert tone="info">
          {caps.canManageExamAnswers
            ? `当前以「${roleBadgeLabel ?? '协作者'}」身份进入此题目集，可管理本场考生作答，但不可修改设置、参与范围、题单或删除题目集。`
            : `当前以「${roleBadgeLabel ?? '协作者'}」身份查看此题目集（只读模式，不可修改设置、题单或删除题目集）。`}
        </Alert>
      ) : null}
      {container.setPublication === 'draft' ? (
        caps.canEditContent ? (
          <DraftPublishAlert payload={payload} clock={clock} />
        ) : (
          <Alert tone="warning">该题目集当前处于草稿状态，尚未发布。</Alert>
        )
      ) : null}
      {navigationError ? <Alert tone="danger">{navigationError}</Alert> : null}
      {discardState === 'discarded' ? <p role="status">正在读取最新内容…</p> : (
        <WorkbenchSaveContext.Provider value={{ paused: discardState === 'confirming', begin: beginSave }}>
          <WorkbenchTab
            tab={activeTab}
            payload={payload}
            onNavigateTab={onNavigateTab}
            onSettingsSaved={onSettingsSaved}
            onLegacyAssignCleared={onLegacyAssignCleared}
            onRefresh={refreshWorkbench}
            exportFilter={exportFilter}
            passRateViewState={passRateViewState}
            onPassRateViewStateChange={setPassRateViewState}
            onSelectProblemStat={canDrillProblemRoster ? handleSelectProblemStat : undefined}
            problemFilter={activeProblemFilter}
            onClearProblemFilter={() => setRosterProblemFilter(null)}
            onReturnToOverview={handleReturnToOverview}
            rosterGroupId={rosterGroupId}
            onRosterGroupIdChange={setRosterGroupId}
            actorUid={actorUid}
          />
        </WorkbenchSaveContext.Provider>
      )}
    </Page>
  );
}

export function TeachWorkbenchPage() {
  const bootstrap = useBootstrap();
  const payload = parseTeachWorkbenchPayload(bootstrap.page.data);
  const caps = effectiveTeachCapabilities(payload.capabilities);
  return (
    <WorkbenchDirtyProvider>
      <LegacySnapshotProvider type={payload.container.type} id={payload.container.id} enabled={caps.canEditContent}>
        <WorkbenchView payload={payload} generatedAt={bootstrap.generatedAt} actorUid={bootstrap.user.id} />
      </LegacySnapshotProvider>
    </WorkbenchDirtyProvider>
  );
}
