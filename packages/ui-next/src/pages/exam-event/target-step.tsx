import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { Check, Users } from 'lucide-react';
import { ActionBar, type ActionBarTone } from '@/components/admin/action-bar';
import { RevisionHistory, type RevisionHistoryRow } from '@/components/admin/revision-history';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form';
import { MiniTabs, type MiniTabItem } from '@/components/ui/mini-tabs';
import { MultiSelect } from '@/components/ui/multi-select';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import {
  asNumber,
  endpointLocation,
  endpointLocations,
  formatDate,
  latestTargetRevision,
  parseAssignment,
  parseTargetPreview,
  postJson,
  publishedSeatAssignmentOptions,
  sameSources,
  sameTargetSnapshot,
  selectedTargetRevision,
  sourcesAreRequestedSeat,
  SOURCE_LABELS,
  sourceSummary,
  type BoundEndpointOption,
  type ClassroomSummary,
  type ConfirmPlan,
  type EndpointLocations,
  type ExamPreparationSummary,
  type NetworkConfig,
  type SourceGroup,
  type TargetAssignment,
  type TargetPreview,
  type TargetRevision,
} from './model';
import { MutationNotice } from './shared';

const PREVIEW_COLUMN_LIMIT = 20;

function failureMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

function dropExamSeatAssignmentQuery(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('examSeatAssignmentId')) return;
  url.searchParams.delete('examSeatAssignmentId');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

function EndpointIdentity({ endpointId, locations }: { endpointId: string; locations: EndpointLocations }): JSX.Element {
  return (
    <>
      {endpointLocation(endpointId, locations)}
      <br />
      <span className="font-mono text-2xs text-fg-subtle">{endpointId}</span>
    </>
  );
}

function previewColumn(ids: readonly string[], locations: EndpointLocations, toneClass: string): JSX.Element {
  if (ids.length === 0) return <p>无</p>;
  const visible = ids.slice(0, PREVIEW_COLUMN_LIMIT);
  const hidden = ids.length - visible.length;
  return (
    <ul>
      {visible.map((endpointId, index) => (
        <li key={`${endpointId}:${index}`} className={toneClass}>
          <EndpointIdentity endpointId={endpointId} locations={locations} />
        </li>
      ))}
      {hidden > 0 ? <li>等 {hidden} 台</li> : null}
    </ul>
  );
}

export function TargetStep({
  eventId,
  schoolId,
  assignment,
  preparation,
  config,
  classrooms,
  boundEndpoints,
  readOnly,
  displayName,
  reload,
  requestConfirm,
}: {
  eventId: string;
  schoolId: string;
  assignment: TargetAssignment | null;
  preparation: ExamPreparationSummary | null;
  config: NetworkConfig | null;
  classrooms: ClassroomSummary[];
  boundEndpoints: BoundEndpointOption[];
  readOnly: boolean;
  displayName: (uid: number | null | undefined) => string;
  reload: () => Promise<void>;
  requestConfirm: (plan: ConfirmPlan) => void;
}): JSX.Element {
  type EditableSourceKind = 'classroom' | 'endpoint' | 'examSeat';
  type SourceMode = EditableSourceKind | 'existing';
  const requestedAssignmentId = () => new URL(window.location.href).searchParams.get('examSeatAssignmentId')?.trim() || '';
  const seatAssignmentOptions = () => publishedSeatAssignmentOptions(preparation, assignment, requestedAssignmentId());
  // First mount honors the URL seat. After the user edits the source, revision reloads must not force it back.
  const honorUrlSeat = useRef(true);
  const initialSourceKind = (): SourceMode => {
    if (honorUrlSeat.current && requestedAssignmentId()) return 'examSeat';
    const saved = assignment?.draft.sources || [];
    if (!saved.length) return preparation?.assignment ? 'examSeat' : 'endpoint';
    if (saved.length !== 1) return 'existing';
    const [source] = saved;
    if (source.kind === 'endpoint') return 'endpoint';
    if (source.kind === 'classroom' && source.ids.length === 1) return 'classroom';
    if (source.kind === 'examSeat' && source.ids.length === 1) return 'examSeat';
    return 'existing';
  };
  const initialClassroomId = () => assignment?.draft.sources.find((source) => source.kind === 'classroom')?.ids[0] || '';
  const initialAssignmentId = () => {
    const requested = requestedAssignmentId();
    if (honorUrlSeat.current && requested) return requested;
    const fromDraft = assignment?.draft.sources.find((source) => source.kind === 'examSeat')?.ids[0] || '';
    if (fromDraft) return fromDraft;
    const published = seatAssignmentOptions();
    return published.length === 1 ? published[0].id : '';
  };
  const draftEndpointIds = () => assignment?.draft.sources.find((source) => source.kind === 'endpoint')?.ids || [];
  const [sourceKind, setSourceKind] = useState<SourceMode>(initialSourceKind);
  const [selectedEndpointIds, setSelectedEndpointIds] = useState<string[]>(draftEndpointIds);
  const [classroomId, setClassroomId] = useState(initialClassroomId);
  const [examSeatAssignmentId, setExamSeatAssignmentId] = useState(initialAssignmentId);
  const [resolved, setPreview] = useState<(TargetPreview & { revision: number; configRevision: number }) | null>(null);
  const [busyAction, setBusyAction] = useState<'save' | 'preview' | 'use' | null>(null);
  const busy = busyAction !== null;
  const [error, setError] = useState<string | null>(null);
  const previewGeneration = useRef(0);
  const noteSourceEdited = () => {
    honorUrlSeat.current = false;
    setError(null);
    previewGeneration.current += 1;
    setPreview(null);
  };
  useEffect(() => {
    setSourceKind(initialSourceKind());
    setSelectedEndpointIds(draftEndpointIds());
    setClassroomId(initialClassroomId());
    setExamSeatAssignmentId(initialAssignmentId());
  }, [assignment?.revision, preparation?.assignment?.id, preparation?.assignment?.revision]);
  const selectedEndpoints = selectedEndpointIds
    .map((endpointId) => boundEndpoints.find((item) => item.endpointId === endpointId))
    .filter((item): item is BoundEndpointOption => Boolean(item));
  const unresolvedEndpointIds =
    sourceKind === 'endpoint'
      ? selectedEndpointIds.filter((endpointId) => !boundEndpoints.some((item) => item.endpointId === endpointId))
      : [];
  const unresolvedError =
    unresolvedEndpointIds.length
      ? '无法解析指定终端的教室或座位'
      : null;
  const sources = (): SourceGroup[] => {
    if (sourceKind === 'existing') return assignment?.draft.sources.map((source) => ({ kind: source.kind, ids: [...source.ids] })) || [];
    if (sourceKind === 'examSeat') return examSeatAssignmentId ? [{ kind: 'examSeat', ids: [examSeatAssignmentId] }] : [];
    if (sourceKind === 'classroom') return classroomId ? [{ kind: 'classroom', ids: [classroomId] }] : [];
    return selectedEndpointIds.length ? [{ kind: 'endpoint', ids: [...selectedEndpointIds] }] : [];
  };
  const savedSources = assignment?.draft.sources || [];
  const nextSources = sources();
  const targetDirty = !sameSources(nextSources, savedSources);
  const locations = endpointLocations(boundEndpoints);
  const latest = latestTargetRevision(assignment);
  const currentTarget = selectedTargetRevision(assignment, config?.target);
  const configRevision = config?.revision ?? 0;
  const preview = !targetDirty && resolved && resolved.revision === assignment?.revision && resolved.configRevision === configRevision ? resolved : null;
  const before = new Set(currentTarget?.endpointIds);
  const after = new Set(preview?.endpointIds);
  // Published history can be newer than the selection for this exam.
  const added = [...after].filter((id) => !before.has(id));
  const removed = [...before].filter((id) => !after.has(id));
  const targetPath = `/api/admin/exam-events/${eventId}/target-assignment`;
  const previewTargets = async () => {
    const generation = ++previewGeneration.current;
    setBusyAction(targetDirty ? 'save' : 'preview');
    setError(null);
    setPreview(null);
    try {
      let expectedRevision = assignment?.revision || 0;
      if (targetDirty) {
        const result = await postJson(targetPath, {
          eventId, action: 'saveDraft', expectedRevision, sources: nextSources,
        }, '保存目标来源失败');
        const saved = parseAssignment(result.assignment);
        if (!saved) throw new Error('未收到保存后的终端范围，请刷新核对。');
        expectedRevision = saved.revision;
        const requested = requestedAssignmentId();
        if (requested && !sourcesAreRequestedSeat(nextSources, requested)) dropExamSeatAssignmentQuery();
        await reload();
        toast.success('目标来源已保存');
        setBusyAction('preview');
      }
      const payload = await postJson(targetPath, { eventId, action: 'preview', expectedRevision }, '预览终端失败');
      if (generation !== previewGeneration.current) return;
      if (asNumber(payload.configRevision, '网络配置版本') !== configRevision) {
        await reload();
        throw new Error('考试网络配置已变更，已刷新当前选择。请核对后重新预览。');
      }
      setPreview({ ...parseTargetPreview(payload.preview), revision: expectedRevision, configRevision });
    } catch (cause) {
      if (generation === previewGeneration.current) setError(failureMessage(cause, '预览终端失败'));
    } finally {
      setBusyAction(null);
    }
  };
  const useTargets = async (source: TargetAssignment, selection: TargetRevision | TargetPreview) => {
    setBusyAction('use');
    setError(null);
    let progress = '';
    let failure = '';
    try {
      let revision: TargetRevision | null;
      if ('previewFingerprint' in selection) {
        const payload = await postJson(targetPath, {
          eventId, action: 'publish', expectedRevision: source.revision, confirmationFingerprint: selection.previewFingerprint,
        }, '确认终端范围失败');
        const published = parseAssignment(payload.assignment);
        revision = latestTargetRevision(published);
        if (published?.assignmentId !== source.assignmentId || !revision || !sameTargetSnapshot(revision, selection)) {
          throw new Error('返回的终端清单与预览不一致，请重新预览。');
        }
        progress = '终端清单已保存，请核对本次考试的选择。';
      } else {
        revision = selection;
      }
      await postJson(`/api/admin/exam-events/${eventId}/network-config`, {
        eventId, action: 'assignTarget', expectedRevision: configRevision,
        assignmentId: source.assignmentId, revision: revision.revision,
      }, '设置考试终端失败');
      progress = `本次考试已选择 ${revision.targetCount} 台终端`;
    } catch (cause) {
      failure = progress + failureMessage(cause, '设置考试终端失败');
    }
    setPreview(null);
    if (progress) {
      try {
        await reload();
      } catch (cause) {
        failure = `${failure || progress}。刷新失败，请重新加载页面。${String(cause)}`;
      }
    }
    setBusyAction(null);
    if (failure) setError(failure);
    else toast.success(progress);
  };
  const openAssign = (revision: TargetRevision) => {
    if (!assignment) return;
    requestConfirm({
      title: '本次考试使用这些终端？',
      description: '按保存时的清单选择终端。正在运行的终端保持原设置。',
      confirmLabel: '确认使用',
      facts: [
        { label: '来源', value: sourceSummary(revision.sources, classrooms) },
        { label: '终端数量', value: `${revision.targetCount} 台` },
        { label: '保存时间', value: formatDate(revision.publishedAt) },
      ],
      details: [{ label: '终端清单', value: revision.endpointIds.map((id) => endpointLocation(id, locations)).join('、') }],
      run: () => useTargets(assignment, revision),
    });
  };
  const previewButton = (variant: 'primary' | 'secondary') => (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={busy || !nextSources.length || Boolean(unresolvedError)}
      loading={busyAction === 'save' || busyAction === 'preview'}
      onClick={() => void previewTargets()}
    >
      <Users />
      {targetDirty ? '保存并预览' : preview ? '重新预览' : '预览终端'}
    </Button>
  );
  const lockSourceFields = readOnly || busy;
  // Preview stays switchable: a late response is dropped by generation. Other actions lock the tabs.
  const lockSourceTabs = readOnly || (busy && busyAction !== 'preview');
  const sourceItems: MiniTabItem<SourceMode>[] = [
    { value: 'endpoint', label: '指定终端', disabled: lockSourceTabs },
    { value: 'classroom', label: '整间教室', disabled: lockSourceTabs },
    { value: 'examSeat', label: '已发布考试座位分配', disabled: lockSourceTabs },
  ];
  if (initialSourceKind() === 'existing') {
    sourceItems.push({ value: 'existing', label: '保留现有来源（只读）', disabled: lockSourceTabs });
  }
  let status: string | undefined;
  let statusTone: ActionBarTone = 'neutral';
  let end: ReactNode = null;
  if (!readOnly) {
    if (!nextSources.length) {
      status = '请选择终端、教室或考试座位';
    } else if (preview && currentTarget && sameTargetSnapshot(currentTarget, preview)) {
      status = `本次考试已使用这 ${preview.targetCount} 台终端`;
      statusTone = 'success';
      end = previewButton('secondary');
    } else if (preview && assignment) {
      status = '请核对终端范围';
      end = (
        <>
          {previewButton('secondary')}
          <Button type="button" size="sm" variant="primary" disabled={busy} loading={busyAction === 'use'} onClick={() => void useTargets(assignment, preview)}>
            <Check />
            确认使用 {preview.targetCount} 台终端
          </Button>
        </>
      );
    } else if (targetDirty || !latest || !sameSources(savedSources, latest.sources)) {
      status = targetDirty ? '有未保存修改' : '请预览本次考试的终端范围';
      statusTone = 'warning';
      end = previewButton('primary');
    } else if (latest !== currentTarget) {
      status = '已有保存的终端清单';
      end = (
        <>
          {previewButton('secondary')}
          <Button type="button" size="sm" variant="primary" disabled={busy} loading={busyAction === 'use'} onClick={() => openAssign(latest)}>
            使用已保存的 {latest.targetCount} 台终端
          </Button>
        </>
      );
    } else {
      status = `本次考试已选择 ${latest.targetCount} 台终端`;
      statusTone = 'success';
      end = previewButton('secondary');
    }
  }
  const historyRows: RevisionHistoryRow[] = assignment
    ? [...assignment.revisions]
      .sort((left, right) => right.revision - left.revision)
      .map((revision) => {
        const current = revision === currentTarget;
        return {
          key: String(revision.revision),
          title: `v${revision.revision} · ${revision.targetCount} 台`,
          meta: `${formatDate(revision.publishedAt)} 发布 · 来源：${sourceSummary(revision.sources, classrooms)}`,
          current,
          action: current || readOnly ? undefined : (
            <Button type="button" size="sm" variant="secondary" disabled={busy || targetDirty} onClick={() => openAssign(revision)}>
              改用此快照
            </Button>
          ),
          detail: {
            summary: `查看 ${revision.endpointIds.length} 台终端`,
            content: (
              <ul>
                {revision.endpointIds.map((endpointId, index) => (
                  <li key={`${endpointId}:${index}`}>
                    <EndpointIdentity endpointId={endpointId} locations={locations} />
                  </li>
                ))}
              </ul>
            ),
          },
        };
      })
    : [];
  const historySummary = assignment
    ? `${assignment.revisions.length} 个快照${assignment.draft.updatedAt ? ` · 草稿最后由 ${displayName(assignment.draft.updatedBy)} 修改于 ${formatDate(assignment.draft.updatedAt)}` : ''}`
    : undefined;
  const classroomOptions = classrooms
    .filter((classroom) => classroom.schoolId === schoolId)
    .map((classroom) => ({
      value: classroom.classroomId,
      label: `${classroom.name} · ${classroom.seatCount} 座`,
    }));
  return (
    <div id="target-assignment">
      <Panel
        title="目标终端"
        description="选择教室、指定终端或考试座位。确认名单后，只有启动时才会下发网络策略。"
        footer={<ActionBar status={status} statusTone={statusTone} end={end} />}
      >
        <div className="space-y-4">
          <MutationNotice error={error || unresolvedError} />
          {readOnly ? <Alert tone="neutral">活动已归档，目标快照仅供查看。</Alert> : null}
          <FormField label="目标来源" hint="已排座的考试可以直接选择座位分配。">
            <MiniTabs
              aria-label="目标来源"
              value={sourceKind}
              items={sourceItems}
              onValueChange={(next) => {
                noteSourceEdited();
                setSourceKind(next);
                if (next === 'examSeat') {
                  const options = seatAssignmentOptions();
                  if (options.length === 1 && !examSeatAssignmentId) setExamSeatAssignmentId(options[0].id);
                }
              }}
            />
          </FormField>
          {sourceKind === 'endpoint' ? (
            <FormField label="指定终端" hint="只列出当前学校教室里已经绑定的活动终端。">
              <div role="group" aria-label="指定终端" aria-disabled={lockSourceFields || undefined}>
                <MultiSelect<BoundEndpointOption>
                  value={selectedEndpoints}
                  onChange={(next) => {
                    noteSourceEdited();
                    setSelectedEndpointIds(next.map((item) => item.endpointId));
                  }}
                  options={boundEndpoints}
                  getKey={(item) => item.endpointId}
                  getLabel={(item) => item.label}
                  disabled={lockSourceFields}
                  placeholder="搜索已绑定终端"
                  emptyText="没有已绑定的活动终端"
                />
              </div>
            </FormField>
          ) : sourceKind === 'classroom' ? (
            <FormField label="教室" htmlFor="target-classroom" hint="预览时按教室当前的座位绑定列出终端。">
              <SimpleSelect
                id="target-classroom"
                ariaLabel="教室"
                value={classroomId}
                disabled={lockSourceFields}
                onValueChange={(next) => {
                  noteSourceEdited();
                  setClassroomId(next);
                }}
                options={[{ value: '', label: '选择教室' }, ...classroomOptions]}
              />
            </FormField>
          ) : sourceKind === 'examSeat' ? (
            <FormField
              label="已发布分配"
              htmlFor="target-exam-seat-assignment"
              hint="按已发布的座位分配选择终端。"
            >
              <SimpleSelect
                id="target-exam-seat-assignment"
                ariaLabel="已发布分配"
                value={examSeatAssignmentId}
                disabled={lockSourceFields}
                onValueChange={(next) => {
                  noteSourceEdited();
                  setExamSeatAssignmentId(next);
                }}
                placeholder="选择已发布分配"
                options={[
                  { value: '', label: '选择已发布分配' },
                  ...seatAssignmentOptions().map((item) => ({ value: item.id, label: item.label })),
                ]}
              />
            </FormField>
          ) : (
            <div className="rounded-md bg-surface-sunken p-3 text-sm">
              <p className="font-medium text-fg">现有来源保持不变</p>
              <p className="mt-1 text-fg-muted">
                可直接预览现有组合，也可以切换到其他来源重新选择。
              </p>
              <ul className="mt-2 list-inside list-disc font-mono text-xs text-fg-subtle">
                {savedSources.map((source, index) => (
                  <li key={`${source.kind}-${index}`}>
                    {SOURCE_LABELS[source.kind]} · {source.ids.length} 项
                  </li>
                ))}
              </ul>
            </div>
          )}
          {preview ? (
            <div className="rounded-md bg-surface-sunken p-4">
              <p className="font-medium text-fg">预览共 {preview.targetCount} 台终端</p>
              <p className="mt-1 text-xs text-fg-subtle">
                新增 {added.length} · 移除 {removed.length}
              </p>
              <details className="mt-2 text-sm text-fg-muted">
                <summary className="cursor-pointer">查看全部终端</summary>
                <ul className="mt-2 max-h-60 overflow-y-auto">
                  {preview.endpointIds.map((id) => <li key={id}><EndpointIdentity endpointId={id} locations={locations} /></li>)}
                </ul>
              </details>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <div>
                  <p className="text-sm font-medium text-fg">新增</p>
                  {previewColumn(added, locations, 'text-success-fg')}
                </div>
                <div>
                  <p className="text-sm font-medium text-fg">移除</p>
                  {previewColumn(removed, locations, 'text-danger-fg')}
                </div>
              </div>
            </div>
          ) : null}
          <RevisionHistory
            title="快照历史"
            currentLabel="本活动使用中"
            summary={historySummary}
            rows={historyRows}
          />
          {assignment && assignment.revisions.length === 0 && assignment.draft.updatedAt ? (
            <p className="text-xs text-fg-muted">
              草稿最后由 {displayName(assignment.draft.updatedBy)} 修改于 {formatDate(assignment.draft.updatedAt)}
            </p>
          ) : null}
        </div>
      </Panel>
    </div>
  );
}
