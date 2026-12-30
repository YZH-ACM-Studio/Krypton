import type { VigilDiagnosticView } from '@hydrooj/common';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { VigilEvidenceStatus, VigilStudentCard } from '@/lib/vigil-api';
import { proctorError, readDiagnostic } from '@/lib/vigil-proctor-api';
import { VigilDateTime } from './timestamp';

export function EvidenceSummary({ evidence }: { evidence?: VigilEvidenceStatus | null }) {
  if (!evidence) return <p className="text-xs text-fg-muted">本机尚未上报证据上传状态</p>;
  const { reportedAt, pending, oldestAt, lowSpace, gapCount, reviewSince, reviewUntil } = evidence;
  return (
    <div className="space-y-1 border-t border-line-subtle pt-2 text-xs tabular">
      <p className="text-fg-muted">上次上报 <VigilDateTime value={reportedAt} mode="datetime" /></p>
      <p>本机待传 {pending} 条 · 已知缺口 {gapCount} 条</p>
      {oldestAt && <p>最早待传 <VigilDateTime value={oldestAt} mode="datetime" /></p>}
      {pending > 0 && <p className="text-warning-fg">请暂缓重启或还原本机，保持联网以便补传。</p>}
      {lowSpace && <p className="text-warning-fg">本机存储空间不足，请联系机房管理员。</p>}
      {reviewSince && reviewUntil && (
        <p className="text-warning-fg">
          待核时段 <VigilDateTime value={reviewSince} mode="datetime" /> 至 <VigilDateTime value={reviewUntil} mode="datetime" />
        </p>
      )}
    </div>
  );
}

const states = {
  idle: '尚未手动采集', queued: '等待推送', accepted: '客户端已受理，等待报告', unknown: '投递结果待核',
  sent: '已推送，等待客户端受理', offline: '机器离线，请重连后采集', failed: '采集失败，请检查本机连接',
  no_data: '未采集到数据，请检查本机运行状态', received: '已收到诊断报告',
};
const stages = {
  boot: '启动', entry: '入场', workspace: '作答页', screen: '录屏', camera: '摄像头', upload: '补传', runtime: '运行中',
};
const issues = {
  ok: '未报告异常', first_paint_timeout: '首屏加载超时', encoder_failed: '编码失败', publish_failed: '推流失败',
  unexpected_exit: '异常退出', oom: '内存不足', watchdog: '运行超时', renderer_crash: '页面进程退出', transfer_stalled: '上传停滞',
};

function Report({ data }: { data: VigilDiagnosticView['faults'][number] }) {
  return (
    <div className="space-y-1 rounded-md bg-surface-muted p-3 text-xs tabular">
      <p className="font-medium">{stages[data.stage]} · {issues[data.errorCode]} · {data.occurrences} 次</p>
      <p>最近一次 <VigilDateTime value={data.lastAt} mode="datetime" /> · 耗时 {data.durationMs} ms</p>
      <p>内存 {data.memoryMiB} MiB</p>
      {data.queuedAt
        ? <p>待传 {data.queued} 条 · 上报于 <VigilDateTime value={data.queuedAt} mode="datetime" /></p>
        : <p>待传数量未知</p>}
      <p className="break-all text-fg-muted">客户端 {data.buildId} · 策略版本 {data.policyRev}</p>
    </div>
  );
}

interface Props {
  contestId: string;
  student: VigilStudentCard;
  onClose: () => void;
}

export function DiagnosticDialog({ contestId, student, onClose }: Props) {
  const [view, setView] = useState<VigilDiagnosticView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const { machineId, examSessionId, bindingEpoch, status } = student;
  const load = useCallback(async function query(collect: boolean, remaining = 12) {
    if (active.current) return;
    window.clearTimeout(timer.current);
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    if (collect) setView(undefined);
    try {
      const result = await readDiagnostic(contestId, { machineId, examSessionId, bindingEpoch, status }, collect, controller.signal);
      if (controller.signal.aborted) return;
      setView(result);
      if (remaining && ['queued', 'sent', 'accepted', 'unknown'].includes(result.state)) {
        timer.current = window.setTimeout(() => void query(false, remaining - 1), 3000);
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      setView(undefined);
      setError(proctorError(e));
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [contestId, machineId, examSessionId, bindingEpoch, status]);

  useEffect(() => {
    setView(undefined);
    void load(false);
    return () => {
      active.current?.abort();
      active.current = null;
      window.clearTimeout(timer.current);
    };
  }, [load]);

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent size="md">
        <DialogHeader><DialogTitle>{student.name} 的设备诊断</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          {error && <Alert tone="danger">{error}</Alert>}
          <p role="status">{view ? states[view.state] : busy && '正在查询诊断状态…'}</p>
          {view?.summary && <Report data={view.summary} />}
          <h4 className="text-sm font-medium">自动上报的故障</h4>
          {view && !view.faults.length && <p className="text-xs text-fg-muted">本次入场暂无故障记录</p>}
          {view?.faults.map((row, index) => <Report key={`${row.firstAt}-${index}`} data={row} />)}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={() => void load(false)}>刷新状态</Button>
          <Button disabled={busy || !view || ['queued', 'sent', 'accepted'].includes(view.state)} onClick={() => void load(true)}>
            采集新报告
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
