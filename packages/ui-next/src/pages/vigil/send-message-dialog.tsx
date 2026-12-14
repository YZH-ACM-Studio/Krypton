import { useEffect, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { proctorTarget, type VigilStudentCard, type VigilStudentListResponse } from '@/lib/vigil-api';
import type { useProctorCommands as UseProctorCommandsT } from '@/hooks/use-proctor-commands';

type Severity = 'info' | 'warning' | 'critical';
type Audience = keyof VigilStudentListResponse['audienceCounts'];
const AUDIENCES: Record<Audience, string> = { all: '全员', online: '仅在线', anomaly: '仅异常' };

interface SendMessageDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  student?: VigilStudentCard | null;
  audienceCounts?: VigilStudentListResponse['audienceCounts'];
  sendCommand: ReturnType<typeof UseProctorCommandsT>['sendCommand'];
}

export function SendMessageDialog({ open, onOpenChange, student, audienceCounts, sendCommand }: SendMessageDialogProps) {
  const [severity, setSeverity] = useState<Severity>('info');
  const [audience, setAudience] = useState<Audience>('all');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [retryCommandIds, setRetryCommandIds] = useState<string[]>([]);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [pendingAck, setPendingAck] = useState(false);
  const [confirmCritical, setConfirmCritical] = useState(false);

  const isStudentLocked = Boolean(student && (student.status === 'locked' || student.lockedAt));

  useEffect(() => {
    if (!open) return;
    setSeverity('info');
    setAudience('all');
    setTitle('');
    setBody('');
    setReason('');
    setBusy(false);
    setRetryCommandIds([]);
    setUnconfirmed(false);
    setPendingAck(false);
    setConfirmCritical(false);
  }, [open, student?.examSessionId]);

  useEffect(() => {
    if (isStudentLocked && severity === 'critical') {
      setSeverity('warning');
    }
  }, [isStudentLocked, severity]);

  const audienceLabel = (key: Audience) => audienceCounts ? `${AUDIENCES[key]} ${audienceCounts[key]} 人` : AUDIENCES[key];
  const isCriticalGroup = severity === 'critical' && !student;
  const criticalBlocked = isStudentLocked && severity === 'critical';
  const retrying = retryCommandIds.length > 0;
  const hasRecipients = student ? student.status !== 'ended' : retrying || (audienceCounts != null && audienceCounts[audience] > 0);
  const canSend =
    !busy &&
    !pendingAck &&
    !criticalBlocked &&
    (!unconfirmed || retrying) &&
    body.trim().length > 0 &&
    hasRecipients &&
    (!isCriticalGroup || confirmCritical);

  const submit = async () => {
    if (!canSend) return;
    setBusy(true);
    try {
      const target = student ? proctorTarget(student) : retrying ? { retryCommandIds } : { audienceFilter: audience };
      const { pushed, result, retryCommandIds: missed = [], unconfirmed: uncertain, pendingAck: awaitingAck } = await sendCommand({
        ...target,
        command: 'show_message',
        payload: { severity, title: title.trim(), body: body.trim() },
        reason: reason.trim() || undefined,
      });
      setRetryCommandIds(missed);
      if (awaitingAck) setPendingAck(true);
      else if (uncertain || result?.result === 'timeout') setUnconfirmed(true);
      else if (!unconfirmed && !missed.length && pushed && (!result || result.result === 'ok')) onOpenChange(false);
    } catch {
      // useProctorCommands already showed an error toast.
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={busy ? () => {} : onOpenChange}>
      <DialogContent size="lg" onClose={() => !busy && onOpenChange(false)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex min-w-0 items-center gap-2">
              <MessageSquare className="size-4 shrink-0 text-brand-fg" />
              <span className="min-w-0 truncate">{student ? `向 ${student.name} 发送消息` : '群发消息'}</span>
            </DialogTitle>
          </DialogHeader>

          <DialogBody className="space-y-4">
            {pendingAck && <Alert tone="info">已送达终端，等待考生点击确认。请勿重复发送。</Alert>}
            {unconfirmed && <Alert tone="warning">推送结果未知，请先核对监考记录。{retrying ? '仅补发明确未推送的消息。' : '请勿重复发送。'}</Alert>}
            {retrying && <Alert tone="warning">还有 {retryCommandIds.length} 人未推送。重试仅向原会话补发相同内容。</Alert>}
            {isStudentLocked && (
              <Alert tone="warning">
                该生当前已锁屏，为防强制弹窗关闭后意外解除锁屏，已禁用「强制 (全屏)」。请改发「通知 (modal)」或先解锁屏幕。
              </Alert>
            )}
            <fieldset className="min-w-0 space-y-4" disabled={busy || retrying || unconfirmed || pendingAck}>
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-fg-subtle">类型</p>
                <RadioGroup orientation="horizontal">
                  <RadioGroupItem
                    name="severity"
                    value="info"
                    checked={severity === 'info'}
                    onChange={() => setSeverity('info')}
                    label="提醒 (toast)"
                    description="角落滑入，不打断答题"
                  />
                  <RadioGroupItem
                    name="severity"
                    value="warning"
                    checked={severity === 'warning'}
                    onChange={() => setSeverity('warning')}
                    label="通知 (modal)"
                    description="弹窗，必须点确认"
                  />
                  <RadioGroupItem
                    name="severity"
                    value="critical"
                    checked={severity === 'critical'}
                    disabled={isStudentLocked}
                    onChange={() => setSeverity('critical')}
                    label="强制 (全屏)"
                    description={isStudentLocked ? '已锁屏状态不可发送' : '全屏遮挡屏幕'}
                  />
                </RadioGroup>
              </div>

              {/* Audience */}
              {student ? (
                <div className="rounded-lg border border-line bg-surface-sunken p-3 text-sm">
                  <p className="text-2xs text-fg-subtle">收件人</p>
                  <p className="mt-1 min-w-0 break-words text-fg">{student.name} {student.studentId}</p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-fg-subtle">收件人</p>
                  <p className="text-xs text-fg-subtle">群发面向本场未结束的学生，不受列表筛选和分页影响。发送时按最新名单统计。</p>
                  <RadioGroup orientation="horizontal">
                    {(['all', 'online', 'anomaly'] as const).map((key) => (
                      <RadioGroupItem
                        key={key}
                        name="audience"
                        value={key}
                        checked={audience === key}
                        onChange={() => {
                          setAudience(key);
                          setConfirmCritical(false);
                        }}
                        label={audienceLabel(key)}
                      />
                    ))}
                  </RadioGroup>
                </div>
              )}

              <FormField label="标题（可选）">
                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：监考通知" maxLength={80} />
              </FormField>

              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-fg">内容 *</label>
                <Textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="发送给学生的消息内容…" required rows={4} maxLength={500} />
                <p className="text-right text-2xs text-fg-subtle tabular">{body.length}/500</p>
              </div>

              <FormField label="操作原因（可选，写入审计日志）">
                <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例如：例行提醒考试纪律" />
              </FormField>

              {isCriticalGroup && (
                <Alert tone="danger">
                  <label className="flex w-full min-w-0 items-start gap-2.5">
                    <Checkbox checked={confirmCritical} onCheckedChange={setConfirmCritical} />
                    <span className="min-w-0 break-words text-sm text-fg">
                      我已知晓：此操作将向多名学生 <strong>全屏遮挡屏幕</strong>，影响他们的答题（已锁屏学生将被自动跳过）。
                    </span>
                  </label>
                </Alert>
              )}
            </fieldset>
          </DialogBody>

          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
              {pendingAck ? '知道了' : '取消'}
            </Button>
            <Button type="submit" variant="primary" disabled={!canSend}>
              {student ? '发送' : retrying ? `仅重试未推送的 ${retryCommandIds.length} 人` : `发送给${audienceLabel(audience).replace('仅', '')}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
