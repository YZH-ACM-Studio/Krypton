/**
 * StudentDetailSheet — right-side drawer that opens from a card-wall click.
 *
 * Layout (CLIENT_PROCTOR_MONITORING_DESIGN §8.3):
 *
 *   ┌─────────────────────────────────────┐
 *   │ ✕ 姓名 学号                          │
 *   ├─────────────────────────────────────┤
 *   │ 状态信息卡片                          │
 *   ├─────────────────────────────────────┤
 *   │ [📷 实时截屏]  [📺 查看实时画面]      │
 *   │ [💬 发消息]    [🔒 锁屏]             │
 *   │ [📋 导出日志]  [🎞️ 录屏回放]         │
 *   ├─────────────────────────────────────┤
 *   │ 行为日志（无限滚动）                  │
 *   │  · 11:23  ⚠ ...                     │
 *   │  · 11:18  🟡 ...                    │
 *   └─────────────────────────────────────┘
 */
import type { TeachType } from '@hydrooj/common';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Camera, ChevronRight, Download, FileText, Film, Lock, MessageSquare, Monitor, type LucideIcon } from 'lucide-react';
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { ReadinessPanel } from '@/components/exam/vigil-readiness';
import { TeacherDevices } from '@/components/exam/vigil-teacher-devices';
import { StudentAnswerControlPanel } from '@/components/exam/student-answer-control-panel';
import type { StudentControlSnapshot } from '@/lib/exam-control-api';
// Vigil server returns naive UTC strings (no Z suffix). Use VigilDateTime
// — a thin wrapper that normalises to UTC before handing to <DateTime/> —
// so heartbeat + event log timestamps render in the proctor's local zone.
import { VigilDateTime as DateTime } from '@/pages/vigil/timestamp';
import {
  describeNetworkWindowBadge,
  getVigilSeverityPresentation,
  translateEventType,
} from '@/pages/vigil/i18n';
import {
  listStudentEvents,
  prepareBrowserDownload,
  proctorTarget,
  requestRecordingDownload,
  setManualRecording,
  startBrowserDownload,
  VigilOfflineError,
  VigilSessionChangedError,
  type VigilStudentCard,
  type VigilStudentEvent,
} from '@/lib/vigil-api';
import { useBootstrap } from '@/lib/bootstrap';
import { useProctorCommands } from '@/hooks/use-proctor-commands';
import { StatusPill, statusLabel } from '@/pages/vigil/student-card';
import { ConfirmActionDialog } from '@/pages/vigil/confirm-action-dialog';
import { DiagnosticDialog, EvidenceSummary } from './device-reports';
import { SendMessageDialog } from '@/pages/vigil/send-message-dialog';
import { RecordingPlaybackDialog } from '@/pages/vigil/recording-playback-dialog';
import { EventDetailDialog } from '@/pages/vigil/event-detail-dialog';
import { cn } from '@/lib/cn';

const LivePlayerDialog = lazy(() =>
  import('@/pages/vigil/live-player-dialog').then((m) => ({ default: m.LivePlayerDialog })),
);

export interface VigilStudentDetailControlContext {
  contestType: TeachType | null;
  contestDomainId?: string | null;
  contestTitle?: string | null;
  canManageExamAnswers: boolean;
  examControlSupported?: boolean;
  canAdjustClientPerformance?: boolean;
  canApproveOpenException?: boolean;
  loadError?: string | null;
}

interface StudentDetailSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTargetChanged?: () => void;
  contestId: string;
  student: VigilStudentCard | null;
  /** From AdminVigilExamDetailPage; needed to forward camera/recording UI. */
  recordEnabled: boolean;
  /** Latest delta-applied event added via WS — bumps the events list. */
  newEventVersion?: number;
  /** OJ exam-control context resolved for this contest on the Vigil detail page. */
  examControlContext?: VigilStudentDetailControlContext | null;
  /** Called whenever StudentAnswerControlPanel syncs a newer OJ snapshot. */
  onControlStateSynced?: (snapshot: StudentControlSnapshot) => void;
}

export function StudentDetailSheet({
  open,
  onOpenChange,
  onTargetChanged,
  contestId,
  student,
  recordEnabled,
  newEventVersion,
  examControlContext = null,
  onControlStateSynced,
}: StudentDetailSheetProps) {
  const bs = useBootstrap();
  const { sendCommand } = useProctorCommands({ contestId });
  const [events, setEvents] = useState<VigilStudentEvent[]>([]);
  const [eventsErr, setEventsErr] = useState<string | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);

  // Lock expectedSessionId & uid per opened machine so a same-machine session/student swap
  // immediately blocks exam control actions (A41), while allowing the drawer to navigate
  // cleanly across different machines.
  const lockedTargetRef = useRef<{ machineId: string; examSessionId: string; bindingEpoch?: number; uid: number | null } | null>(null);
  if (!open || !student) {
    lockedTargetRef.current = null;
  } else if (lockedTargetRef.current === null || lockedTargetRef.current.machineId !== student.machineId) {
    lockedTargetRef.current = {
      machineId: student.machineId,
      examSessionId: student.examSessionId,
      bindingEpoch: student.bindingEpoch,
      uid: student.uid ?? null,
    };
  }
  const lockedTarget = lockedTargetRef.current;
  const sameMachineSessionChanged = Boolean(
    student
    && lockedTarget
    && lockedTarget.machineId === student.machineId
    && (
      student.examSessionId !== lockedTarget.examSessionId
      || student.bindingEpoch !== lockedTarget.bindingEpoch
      || (student.uid ?? null) !== lockedTarget.uid
    ),
  );

  const [confirmLock, setConfirmLock] = useState(false);
  const [readinessOpen, setReadinessOpen] = useState(false);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  const [messageOpen, setMessageOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [recordingOpen, setRecordingOpen] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState<VigilStudentEvent | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  // A late stop request belongs to the original exam session, even on a shared machine.
  const stopAttemptRef = useRef<Record<string, number>>({});
  const [stopInflight, setStopInflight] = useState<Readonly<Record<string, number>>>({});
  const [stopRecordingErrors, setStopRecordingErrors] = useState<Readonly<Record<string, string>>>({});
  const stopKey = JSON.stringify([student?.examSessionId, student?.bindingEpoch]);
  const stopRecordingBusy = student != null && (stopInflight[stopKey] ?? 0) > 0;
  const stopRecordingError = student == null ? null : stopRecordingErrors[stopKey] ?? null;

  // Reload events whenever the sheet opens for a new student or when a WS
  // `event_added` matching this machineId arrives (newEventVersion bump).
  const eventMachineId = student?.machineId;
  useEffect(() => {
    if (!open || !eventMachineId) return undefined;
    const controller = new AbortController();
    if (!student?.examSessionId || !student.bindingEpoch || sameMachineSessionChanged) {
      setEvents([]);
      setEventsErr('考生绑定已变更，请刷新名单');
      setEventsLoading(false);
      return undefined;
    }
    setEventsLoading(true);
    setEventsErr(null);
    setDownloadError(null);
    listStudentEvents(contestId, eventMachineId, {
      limit: 100, expectedSessionId: student.examSessionId, bindingEpoch: student.bindingEpoch, signal: controller.signal,
    })
      .then((rows) => {
        if (controller.signal.aborted) return;
        setEvents(rows);
        setEventsLoading(false);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setEvents([]);
        if (e instanceof VigilSessionChangedError) {
          setSelectedEvent(null);
          onTargetChanged?.();
          setEventsErr(e.message);
        } else if (e instanceof VigilOfflineError) {
          setEventsErr('反作弊服务不可用');
        } else {
          setEventsErr(e?.message || '加载失败');
        }
        setEventsLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [open, eventMachineId, student?.examSessionId, student?.bindingEpoch, contestId, newEventVersion, onTargetChanged, sameMachineSessionChanged]);

  // Local handlers; all UI confirmations wrap sendCommand.
  const handleImmediate = useCallback((command: 'capture_screenshot' | 'unlock_screen') => {
    if (!student || student.status === 'ended') return;
    void sendCommand({
      ...proctorTarget(student),
      command,
      payload: command === 'capture_screenshot' ? { reason_tag: 'command' } : undefined,
    }).catch((error: unknown) => {
      console.error('[vigil] 学生端命令发送失败', {
        contestId, command, sessionId: student.examSessionId, reason: error instanceof Error ? error.name : 'unknown',
      });
    });
  }, [contestId, sendCommand, student]);

  const handleLock = useCallback(
    async (reason: string) => {
      if (!student || student.status === 'ended') return;
      await sendCommand({
        ...proctorTarget(student),
        command: 'lock_screen',
        payload: { message: '请等待监考老师指示' },
        reason: reason || undefined,
      });
    },
    [sendCommand, student],
  );

  const handleStopRecording = useCallback(async () => {
    if (!student?.bindingEpoch) return;
    const attempt = (stopAttemptRef.current[stopKey] ?? 0) + 1;
    stopAttemptRef.current[stopKey] = attempt;
    setStopInflight((current) => ({
      ...current,
      [stopKey]: (current[stopKey] ?? 0) + 1,
    }));
    setStopRecordingErrors((current) => omitStopError(current, stopKey));
    const latest = () => stopAttemptRef.current[stopKey] === attempt;
    try {
      await setManualRecording(contestId, student.machineId, student.examSessionId, student.bindingEpoch, false, {
        uid: bs.user.id,
        displayName: bs.user.name,
      });
      if (!latest()) return;
      setStopRecordingErrors((current) => omitStopError(current, stopKey));
    } catch (reason) {
      if (!latest()) return;
      const message = reason instanceof Error ? reason.message : '未知错误';
      setStopRecordingErrors((current) => ({ ...current, [stopKey]: `停止录制失败：${message}` }));
    } finally {
      setStopInflight((current) => {
        const left = (current[stopKey] ?? 1) - 1;
        if (left <= 0) {
          const next = { ...current };
          delete next[stopKey];
          return next;
        }
        return { ...current, [stopKey]: left };
      });
    }
  }, [bs.user.id, bs.user.name, contestId, student, stopKey]);

  const handleDownloadAll = useCallback(async () => {
    if (!student) return;
    let downloadTarget: Window;
    try {
      downloadTarget = prepareBrowserDownload();
    } catch (reason) {
      setDownloadError(reason instanceof Error ? reason.message : '无法打开下载窗口');
      return;
    }
    setDownloadBusy(true);
    setDownloadError(null);
    try {
      const scope = student.uid != null
        ? { ojUserId: student.uid }
        : { examSessionId: student.examSessionId };
      const url = await requestRecordingDownload(
        contestId,
        scope,
        { uid: bs.user.id, displayName: bs.user.name },
      );
      startBrowserDownload(url, downloadTarget);
    } catch (reason) {
      downloadTarget.close();
      setDownloadError(reason instanceof Error ? reason.message : '申请录像打包下载失败');
    } finally {
      setDownloadBusy(false);
    }
  }, [bs.user.id, bs.user.name, contestId, student]);

  if (!student) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" />
      </Sheet>
    );
  }

  const ended = student.status === 'ended';
  const networkBadge = describeNetworkWindowBadge({
    status: student.networkWindowStatus,
    clientConfirmed: student.networkClientConfirmed,
    confirmedLockUntil: student.networkConfirmedLockUntil,
    failureReason: student.networkFailureReason,
  });
  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right">
          <SheetHeader>
            <div className="flex min-w-0 items-baseline gap-2">
              <SheetTitle className="min-w-0 truncate">{student.name}</SheetTitle>
              {student.studentId && <span className="shrink-0 font-mono text-sm text-fg-subtle">{student.studentId}</span>}
            </div>
            <p className="min-w-0 truncate font-mono text-2xs text-fg-subtle">{student.machineId}</p>
          </SheetHeader>

          <SheetBody viewportLayout="block">
            <div className="space-y-4 px-5 py-4">
              <div className="space-y-2 rounded-lg border border-line bg-surface-sunken p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <StatusPill status={student.status} />
                    {student.status === 'ended' && student.endedReason && (
                      <span className="min-w-0 truncate text-xs font-medium text-fg-subtle">{student.endedReason}</span>
                    )}
                  </div>
                  {student.examSeconds != null && <span className="shrink-0 text-xs text-fg-subtle tabular">已考 {formatExamTime(student.examSeconds)}</span>}
                </div>
                <div className="grid grid-cols-3 gap-2 text-2xs">
                  <StreamLabel name="屏幕" status={student.streamState?.screen} />
                  <StreamLabel name="摄像头" status={student.streamState?.camera} />
                  <StreamLabel name="录屏开关" status={recordEnabled || student.manualRecording ? 'started' : 'stopped'} />
                </div>
                {!ended && !recordEnabled && student.manualRecording === true ? (
                  <Button type="button" variant="secondary" size="sm" disabled={stopRecordingBusy} onClick={() => void handleStopRecording()}>
                    停止录制
                  </Button>
                ) : null}
                {student.lastHeartbeat && (
                  <p className="text-2xs text-fg-subtle">
                    最近心跳 <DateTime value={student.lastHeartbeat} mode="datetime" />
                  </p>
                )}
                <EvidenceSummary evidence={student.evidence} />
                {networkBadge || student.oldEndpointReleasePending ? (
                  <div className="space-y-1 border-t border-line-subtle pt-2 text-2xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {networkBadge ? (
                        <Badge variant="soft" tone={networkBadge.tone} size="sm">{networkBadge.label}</Badge>
                      ) : null}
                      {student.oldEndpointReleasePending ? (
                        <Badge variant="outline" tone="warning" size="sm">旧机等待解除</Badge>
                      ) : null}
                    </div>
                    {networkBadge?.detail ? (
                      <p className="text-fg-subtle">{networkBadge.detail}</p>
                    ) : null}
                    {student.networkConfirmedLockUntil ? (
                      <p className="font-mono text-fg-subtle tabular">
                        本机已确认锁止至 <DateTime value={student.networkConfirmedLockUntil} mode="datetime" />
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Quick actions grid */}
              <div className="grid grid-cols-2 gap-2">
                <ActionButton icon={Camera} label="实时截屏" disabled={ended} onClick={() => handleImmediate('capture_screenshot')} />
                {/* Opening this dialog is what asks the client to publish. Do not
                    wait for streamState.screen === 'started' or the button never unlocks. */}
                <ActionButton
                  icon={Monitor}
                  label="查看实时画面"
                  disabled={ended}
                  onClick={() => setLiveOpen(true)}
                />
                <ActionButton icon={MessageSquare} label="发消息" disabled={ended} onClick={() => setMessageOpen(true)} />
                <ActionButton
                  icon={Lock}
                  disabled={ended}
                  label={student.status === 'locked' ? '解锁屏幕' : '锁屏'}
                  variant={student.status === 'locked' ? 'primary' : 'danger-soft'}
                  onClick={() => {
                    if (student.status === 'locked') {
                      handleImmediate('unlock_screen');
                    } else {
                      setConfirmLock(true);
                    }
                  }}
                />
                <ActionButton
                  icon={FileText}
                  label="获取诊断报告"
                  disabled={ended || !student.bindingEpoch || sameMachineSessionChanged}
                  onClick={() => setDiagnosticOpen(true)}
                />
                <ActionButton icon={Film} label="录屏回放" onClick={() => setRecordingOpen(true)} />
                <ActionButton
                  icon={Download}
                  label={downloadBusy ? '正在申请下载…' : '打包下载录像'}
                  onClick={() => void handleDownloadAll()}
                  disabled={downloadBusy}
                />
              </div>

              {downloadError || stopRecordingError ? (
                <Alert tone="danger">
                  {downloadError}
                  {downloadError && stopRecordingError ? ' ' : null}
                  {stopRecordingError}
                </Alert>
              ) : null}

              {open && !ended && !sameMachineSessionChanged && examControlContext?.contestDomainId && student.bindingEpoch ? (
                <div className="space-y-3">
                  {examControlContext.canAdjustClientPerformance && (
                    <TeacherDevices
                      domainId={examControlContext.contestDomainId}
                      tid={contestId}
                      machineId={student.machineId}
                      expectedSessionId={student.examSessionId}
                      bindingEpoch={student.bindingEpoch} />
                  )}
                  {examControlContext.canApproveOpenException && examControlContext.contestType && student.uid ? (
                    <>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        aria-expanded={readinessOpen}
                        onClick={() => setReadinessOpen(!readinessOpen)}>开卷检查与例外审批</Button>
                      {readinessOpen && (
                        <ReadinessPanel
                          type={examControlContext.contestType}
                          tid={contestId}
                          domainId={examControlContext.contestDomainId}
                          candidate={{
                            uid: student.uid, machineId: student.machineId, sessionId: student.examSessionId, bindingEpoch: student.bindingEpoch,
                          }} />
                      )}
                    </>
                  ) : null}
                </div>
              ) : null}

              {/* Shared OJ Exam Answer Control Panel (ROOM.3) */}
              {examControlContext ? (
                <div className="space-y-2 border-t border-line-subtle pt-4">
                  <p className="text-xs font-medium text-fg-subtle">作答控制（OJ 与监考共用）</p>
                  {examControlContext.loadError ? (
                    <Alert tone="warning">{examControlContext.loadError}</Alert>
                  ) : student.uid != null && student.uid > 0 ? (
                    <StudentAnswerControlPanel
                      surface="vigil"
                      contestId={contestId}
                      contestType={examControlContext.contestType}
                      contestTitle={examControlContext.contestTitle}
                      contestDomainId={examControlContext.contestDomainId}
                      actorUid={bs.user.id}
                      student={{
                        uid: student.uid,
                        name: student.name,
                        studentId: student.studentId,
                        seatLabel: student.seatLabel,
                        classroomName: student.classroomName,
                        machineId: student.machineId,
                      }}
                      canManageExamAnswers={examControlContext.canManageExamAnswers}
                      examControlSupported={examControlContext.examControlSupported}
                      expectedSessionId={lockedTarget?.examSessionId ?? student.examSessionId}
                      sessionChanged={sameMachineSessionChanged}
                      externalControlVersion={student.controlVersion ?? null}
                      readonlyHint={{
                        paused: student.answerPaused,
                        personalEndAt: student.personalEndAt,
                        baseEndAt: student.baseEndAt,
                        controlVersion: student.controlVersion,
                        roundNo: student.roundNo,
                        roundCloseReason: student.roundCloseReason,
                        deadlineSyncStatus: student.deadlineSyncStatus,
                        deadlineSyncError: student.deadlineSyncError,
                        clientConfirmed: student.clientConfirmed,
                        networkWindowStatus: student.networkWindowStatus,
                        networkDesiredLockUntil: student.networkDesiredLockUntil,
                        networkConfirmedLockUntil: student.networkConfirmedLockUntil,
                        networkClientConfirmed: student.networkClientConfirmed,
                        networkFailureReason: student.networkFailureReason,
                        oldEndpointReleasePending: student.oldEndpointReleasePending,
                      }}
                      onRequestClose={() => onOpenChange(false)}
                      onStateSynced={onControlStateSynced}
                    />
                  ) : (
                    <Alert tone="info">当前机位会话未绑定 OJ 账号，暂不可执行单人作答控制。</Alert>
                  )}
                </div>
              ) : null}

              <div>
                <p className="mb-2 text-xs font-medium text-fg-subtle">行为日志</p>
                {eventsLoading && !events.length ? (
                  <div className="space-y-1">
                    {Array.from({ length: 4 }).map((_, i) => (
                      <Skeleton key={i} className="h-10 w-full" />
                    ))}
                  </div>
                ) : eventsErr ? (
                  <Alert tone="warning">{eventsErr}</Alert>
                ) : !events.length ? (
                  <EmptyState compact title="暂无行为日志" />
                ) : (
                  <ul className="space-y-1.5">
                    {events.map((e) => (
                      <li key={e.eventId}>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => setSelectedEvent(e)}
                          className="h-auto! w-full items-start justify-start gap-3 whitespace-normal! px-3 py-2.5 text-left font-normal"
                        >
                          <SeverityDot severity={e.severity} />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="min-w-0 truncate text-sm font-medium text-fg">{translateEventType(e.type)}</span>
                              {e.count > 1 && (
                                <Badge variant="solid" size="sm" className="shrink-0">
                                  ×{e.count}
                                </Badge>
                              )}
                            </div>
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-2xs text-fg-subtle">
                              <span className="shrink-0 font-mono tabular">
                                <DateTime value={e.ts} mode="datetime" />
                              </span>
                              {e.summary && <span className="min-w-0 break-all">· {e.summary}</span>}
                            </div>
                          </div>
                          <ChevronRight className="mt-1 size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </SheetBody>
        </SheetContent>
      </Sheet>

      <ConfirmActionDialog
        open={!ended && confirmLock}
        onOpenChange={setConfirmLock}
        title="锁定学生屏幕"
        description={
          <>
            确定要锁定 <strong>{student.name}</strong>
            {student.studentId && <span className="ml-1 font-mono text-xs">{student.studentId}</span>}{' '}
            的屏幕吗？学生将看到全屏遮罩，无法答题，直到解锁。
          </>
        }
        confirmLabel="确认锁屏"
        confirmVariant="destructive"
        onConfirm={handleLock}
      />

      {open && !ended && !sameMachineSessionChanged && diagnosticOpen && (
        <DiagnosticDialog contestId={contestId} student={student} onClose={() => setDiagnosticOpen(false)} />
      )}

      <SendMessageDialog contestId={contestId} open={!ended && messageOpen} onOpenChange={setMessageOpen} student={student} sendCommand={sendCommand} />

      {!ended && liveOpen ? (
        <Suspense fallback={null}>
          <LivePlayerDialog
            open={liveOpen}
            onOpenChange={setLiveOpen}
            contestId={contestId}
            student={student}
            recordEnabled={recordEnabled}
            onCaptureScreenshot={() => handleImmediate('capture_screenshot')}
            onLockScreen={() => setConfirmLock(true)}
            onUnlockScreen={() => handleImmediate('unlock_screen')}
            onSendMessage={() => setMessageOpen(true)}
          />
        </Suspense>
      ) : null}

      <RecordingPlaybackDialog open={recordingOpen} onOpenChange={setRecordingOpen} contestId={contestId} student={student} />

      <EventDetailDialog
        open={!!selectedEvent}
        onOpenChange={(o) => {
          if (!o) setSelectedEvent(null);
        }}
        event={selectedEvent}
      />
    </>
  );
}

/* ─── Subcomponents ────────────────────────────────────────────────────── */

function ActionButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  variant = 'secondary',
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  variant?: 'primary' | 'secondary' | 'danger-soft';
}) {
  return (
    <Button
      type="button"
      variant={variant}
      size="sm"
      onClick={onClick}
      disabled={disabled}
      className="h-auto! w-full justify-start gap-2 whitespace-normal! px-3 py-2.5"
    >
      <Icon aria-hidden="true" />
      {label}
    </Button>
  );
}

function StreamLabel({ name, status }: { name: string; status?: 'started' | 'stopped' | 'failed' | undefined }) {
  const colors: Record<string, string> = {
    started: 'text-success-fg',
    stopped: 'text-fg-subtle',
    failed: 'text-danger-fg',
  };
  const text = status ? (status === 'started' ? 'ON' : status === 'failed' ? 'FAIL' : 'OFF') : 'OFF';
  return (
    <div className="flex min-w-0 items-center justify-between gap-1 rounded-md border border-line bg-bg px-2 py-1">
      <span className="min-w-0 truncate text-fg-subtle">{name}</span>
      <span className={cn('shrink-0 font-mono text-2xs font-semibold tabular', colors[status || 'stopped'])}>{text}</span>
    </div>
  );
}

function SeverityDot({ severity }: { severity: string }) {
  const { dotClass } = getVigilSeverityPresentation(severity);
  return <span className={cn('mt-1.5 size-2 shrink-0 rounded-full', dotClass)} />;
}

function omitStopError(current: Readonly<Record<string, string>>, sessionId: string): Readonly<Record<string, string>> {
  if (!Object.hasOwn(current, sessionId)) return current;
  const next = { ...current };
  delete next[sessionId];
  return next;
}

function formatExamTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}min`;
}

// Re-export for the parent page (so we don't redefine it).
export { statusLabel };
