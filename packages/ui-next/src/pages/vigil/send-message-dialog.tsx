import { type VigilNotice, type VigilNoticeSummary, type VigilProctorRequest } from '@hydrooj/common';
import { useEffect, useRef, useState } from 'react';
import { createRequestId } from '@/lib/request-id';
import { proctorError, proctorNotice, ProctorRefused, selectedSitting } from '@/lib/vigil-proctor-api';
import { NoticeResults } from './notice-results';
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

export function ScreenPromptDialog({ open, onOpenChange, student, audienceCounts, sendCommand }: SendMessageDialogProps) {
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

type NoticeFormProps = SendMessageDialogProps & { contestId: string };
type NewNotice = Extract<VigilProctorRequest, { action: 'send' }>;
const noticeKinds = { info: '普通提醒', confirm: '点击确认', choice: '单选回复' } as const;

export function SendMessageDialog(props: NoticeFormProps) {
  if (!props.open) return null;
  const { contestId, student } = props;
  return <NoticeForm key={JSON.stringify([contestId, student?.machineId, student?.examSessionId, student?.bindingEpoch])} {...props} />;
}

function NoticeForm(props: NoticeFormProps) {
  const { contestId, student, audienceCounts, onOpenChange } = props;
  const [prompt, setPrompt] = useState(false);
  const [kind, setKind] = useState<VigilNotice['kind']>('info');
  const [audience, setAudience] = useState<Audience>('all');
  const [message, setMessage] = useState('');
  const [reason, setReason] = useState('');
  const [persistent, setPersistent] = useState(false);
  const [expiry, setExpiry] = useState('');
  const [later, setLater] = useState(false);
  const [choices, setChoices] = useState(['', '']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [unknown, setUnknown] = useState<NewNotice | null>(null);
  const [unknownExpired, setUnknownExpired] = useState(false);
  const [view, setView] = useState<VigilNoticeSummary>();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const label = (key: Audience) => audienceCounts ? `${AUDIENCES[key]} ${audienceCounts[key]} 人` : AUDIENCES[key];
  const includeLater = !student && persistent && audience === 'all' && later;
  const targetValid = student ? !!student.bindingEpoch && student.status !== 'ended' : audienceCounts && (audienceCounts[audience] > 0 || includeLater);
  const labels = choices.map((entry) => entry.trim());
  const optionsValid = kind !== 'choice' || (labels.every(Boolean) && new Set(labels).size === labels.length);
  const expiryValid = !persistent || Date.parse(expiry) > Date.now();
  const retryExpired = unknownExpired || Boolean(unknown?.notice.expiresAt && !(Date.parse(unknown.notice.expiresAt) > Date.now()));
  const canSend = targetValid && optionsValid && expiryValid && message.trim() && !busy && !unknown;
  const close = () => onOpenChange(false);

  const send = async (request: NewNotice, lookup: boolean) => {
    if (controller.current) return;
    if (!lookup && request.notice.expiresAt && !(Date.parse(request.notice.expiresAt) > Date.now())) {
      setUnknownExpired(true);
      setError('通知已过有效期。');
      return;
    }
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setError('');
    try {
      const result = await proctorNotice(contestId, lookup ? { action: 'summary', noticeId: request.notice.noticeId } : request, abort.signal);
      if (!abort.signal.aborted) setView(result);
    } catch (cause) {
      if (abort.signal.aborted) return;
      if (!lookup && cause instanceof ProctorRefused) {
        setUnknown(null);
        setUnknownExpired(false);
        setError(proctorError(cause));
      } else {
        setUnknown(request);
        setError(cause instanceof ProctorRefused ? cause.message : '发送结果待核，请先核对本条通知。');
      }
    } finally {
      controller.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  };

  const submit = () => {
    if (!canSend) return;
    if (persistent && !(Date.parse(expiry) > Date.now())) {
      setError('请选择将来的时间。');
      return;
    }
    const notice: VigilNotice = {
      noticeId: createRequestId(), tid: contestId, message: message.trim(), kind, includeLater,
      audience: student ? 'one' : audience === 'anomaly' ? 'abnormal' : audience,
      ...(persistent && { expiresAt: new Date(expiry).toISOString() }),
      ...(kind === 'choice' && { options: labels.map((name, index) => ({ id: `option${index + 1}`, label: name })) }),
    };
    void send({
      action: 'send', notice, reason: reason.trim() || '发送本场监考通知', ...(student && selectedSitting(student)),
    }, false);
  };

  if (view) return <NoticeResults contestId={contestId} noticeId={view.notice.noticeId} initial={view} onClose={close} />;
  if (prompt) return <ScreenPromptDialog {...props} />;

  return (
    <Dialog open onOpenChange={(next) => { if (!busy && !next) close(); }}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{student ? `向 ${student.name} 发送消息` : '群发消息'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <fieldset disabled={busy || !!unknown} className="space-y-4">
            {student ? (
              <p className="text-sm text-fg-muted">
                {student.studentId} · {student.machineId}
                {!targetValid && ' · 机位绑定待核，请刷新名单后重新选择'}
              </p>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-fg-muted">群发面向本场未结束的学生，不受列表筛选和分页影响。发送时按最新名单统计。</p>
                <RadioGroup orientation="horizontal">
                  {(['all', 'online', 'anomaly'] as const).map((key) => (
                    <RadioGroupItem
                      key={key}
                      name="notice-audience"
                      value={key}
                      label={label(key)}
                      checked={audience === key}
                      onChange={() => { setAudience(key); setLater(false); }}
                    />
                  ))}
                </RadioGroup>
              </div>
            )}
            <RadioGroup orientation="horizontal">
              {(['info', 'confirm', 'choice'] as const).map((key) => (
                <RadioGroupItem
                  key={key}
                  name="notice-kind"
                  value={key}
                  label={noticeKinds[key]}
                  checked={kind === key}
                  onChange={() => setKind(key)}
                />
              ))}
            </RadioGroup>
            <label className="block space-y-1 text-sm">
              通知内容
              <Textarea
                value={message}
                placeholder="发送给学生的消息内容…"
                rows={3}
                maxLength={2048}
                onChange={(event) => setMessage(event.target.value)}
              />
            </label>
            {kind === 'choice' && (
              <div className="space-y-1.5">
                {choices.map((value, i) => (
                  <div className="flex items-center gap-2" key={i}>
                    <Input
                      value={value}
                      maxLength={128}
                      aria-label={`选项 ${i + 1}`}
                      placeholder={`选项 ${i + 1}`}
                      onChange={(e) => setChoices(choices.map((old, index) => i === index ? e.target.value : old))}
                    />
                    {choices.length > 2 && (
                      <Button type="button" variant="secondary" size="sm" onClick={() => setChoices(choices.filter((_, index) => index !== i))}>移除</Button>
                    )}
                  </div>
                ))}
                <div className="flex items-center gap-2 text-xs text-fg-muted">
                  <Button type="button" variant="secondary" size="sm" disabled={choices.length === 8} onClick={() => setChoices([...choices, ''])}>添加选项</Button>
                  <span>{optionsValid ? '每位学生可选一项' : '请填写 2 至 8 个不同的选项'}</span>
                </div>
              </div>
            )}
            <div className="space-y-2 rounded-lg bg-surface-sunken p-3 text-sm">
              <label className="flex items-center gap-2">
                <Checkbox checked={persistent} onCheckedChange={(value) => { setPersistent(value); setLater(false); }} />
                持续有效
              </label>
              <p className="text-xs text-fg-muted">
                {persistent ? '有效期内，未完成本条通知的学生重连或换机时会补收。' : '立即发送一次，离线学生重连后不补发。'}
              </p>
              {persistent && (
                <>
                  <label className="flex items-center gap-2">
                    <span className="shrink-0">有效至</span>
                    <Input type="datetime-local" value={expiry} onChange={(event) => setExpiry(event.target.value)} />
                  </label>
                  {expiry && !expiryValid && <p className="text-xs text-danger">请选择将来的时间</p>}
                  {!student && audience === 'all' && (
                    <label className="flex items-center gap-2">
                      <Checkbox checked={later} onCheckedChange={setLater} />
                      同时通知后续入场学生
                    </label>
                  )}
                </>
              )}
            </div>
            <Input
              aria-label="通知原因"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={256}
              placeholder="操作原因（可选，写入审计日志）"
            />
          </fieldset>
          {error && <Alert tone="danger">{error}</Alert>}
        </DialogBody>
        <DialogFooter>
          {!message && !unknown && (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => setPrompt(true)}>临时屏幕提示</Button>
          )}
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>取消</Button>
          {unknown ? (
            <>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => send(unknown, true)}>核对发送结果</Button>
              <Button type="button" variant="primary" disabled={busy || retryExpired} onClick={() => send(unknown, false)}>沿用原编号重试</Button>
            </>
          ) : (
            <Button type="button" variant="primary" disabled={!canSend} loading={busy} onClick={submit}>
              {student ? '发送' : `发送给${label(audience).replace('仅', '')}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
