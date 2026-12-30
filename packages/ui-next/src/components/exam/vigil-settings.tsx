import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  VIGIL_CHECK_LABEL, VIGIL_CHECKS, type VigilCheck, type VigilOperation, type VigilRuntimeView, type VigilSeatResult,
} from '@hydrooj/common';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { SimpleSelect } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { MachineDetail, type RuntimeControls, VigilPerformance } from './vigil-performance';
import { runtimeOperation, runtimeView } from './vigil-runtime-api';

const checkLabels: Record<string, string> = {
  queued: '已排队', offline: '离线', running: '检测中', passed: '通过', waiting: '等待检测', sent: '已送达', failed: '失败',
  cancelled: '已取消', cancelling: '正在取消', revoked: '已撤销', superseded: '已被复测替代', unknown: '待核', expired: '结果过期', finished: '检测结束', unavailable: '暂不可用', busy: '设备忙',
  camera_missing: '未检测到摄像头', camera_no_frame: '摄像头未取得有效画面', camera_open_failed: '无法打开摄像头',
  camera_format_unavailable: '摄像头格式不可用', display_unavailable: '无法采集屏幕', no_desktop: '等待进入桌面',
  measurement_expired: '结果已过期', authorization_changed: '权限或座位已变化', build_mismatch: '程序版本不匹配',
  service_unavailable: '常驻服务不可用', unsupported: '设备不支持此项', unsupported_capability: '设备不支持此项',
};
const capabilityLabels: Record<string, string> = {
  'vigil.prepare': '考前设备自检',
};
const pageSize = 12;

export function checkResultLabel(state: string) {
  if (Object.hasOwn(checkLabels, state)) return checkLabels[state];
  if (state.startsWith('unsupported_capability:')) {
    const cap = state.slice('unsupported_capability:'.length);
    const name = Object.hasOwn(capabilityLabels, cap) ? capabilityLabels[cap] : '';
    return name ? `设备不支持所需能力（${name}）` : '设备不支持所需能力';
  }
  if (/^[a-z0-9_.:-]+$/i.test(state)) return '暂不可用';
  return state;
}

function Needs({ view, busy, send }: RuntimeControls) {
  const [required, setRequired] = useState(view.policy.required);
  const canRecord = view.record && view.live;
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium">开卷必过项</h3>
      <p className="text-xs text-fg-subtle">未勾选的项目仅提醒。未通过必过项的学生可以候考，通过复测后可自行开卷。录像就绪在学生入场后核对。</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {VIGIL_CHECKS.map((item) => (
          <Checkbox
            key={item}
            label={VIGIL_CHECK_LABEL[item]}
            checked={required.includes(item)}
            disabled={busy || (item === 'recording' && !canRecord && !required.includes(item))}
            onCheckedChange={(checked) => setRequired((current) => VIGIL_CHECKS.filter((k) => k === item ? checked : current.includes(k)))} />
        ))}
      </div>
      {!canRecord ? <p className="text-xs text-fg-subtle">若要求录像就绪，请先开启实时监看和候考录像。</p> : null}
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={busy || required.join() === view.policy.required.join()}
        onClick={() => send({ action: 'policy', required })}>保存必过项</Button>
    </div>
  );
}

function seatState(result: VigilSeatResult | undefined, required: VigilCheck[]) {
  if (!result) return '未检测';
  if (['cancelled', 'cancelling', 'revoked', 'expired', 'superseded'].includes(result.state)) return checkResultLabel(result.state);
  const values = VIGIL_CHECKS.filter((key) => result.items[key]);
  const issues = values.filter((k) => result.items[k]?.state !== 'passed');
  if (issues.some((k) => required.includes(k))) return '必过项待处理';
  if (issues.some((k) => result.items[k]?.state === 'failed')) return '提醒';
  if (values.length && !issues.length) return '设备检查通过';
  return checkResultLabel(result.state);
}

function Preparation({ view, busy, send, checks, task, machineId }: RuntimeControls & {
  checks: VigilSeatResult[]; task?: string; machineId?: string;
}) {
  const [room, setRoom] = useState('*');
  const [needle, setNeedle] = useState('');
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [page, setPage] = useState(0);
  const rooms = new Map(view.seats.map((s) => [s.roomId, s.label.split(' · ')[0]]));
  const results = new Map(checks.map((s) => [s.machineId, s]));
  const seats = view.seats.filter((s) => (!machineId || s.machineId === machineId) && (room === '*' || room === s.roomId));
  const rows = seats.map((seat) => {
    const result = results.get(seat.machineId);
    return { ...seat, result, state: seatState(result, view.policy.required) };
  });
  const passing = rows.filter((r) => r.state === '设备检查通过').length;
  const filtered = rows.filter((r) => (!issuesOnly || r.state !== '设备检查通过')
    && `${r.label} ${r.machineId}`.toLowerCase().includes(needle.trim().toLowerCase()));
  const last = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const visible = Math.min(page, last);
  return (
    <section className="space-y-3">
      {!machineId ? <Needs key={view.policy.revision} view={view} send={send} busy={busy} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">设备自检 · {passing}/{rows.length} 台通过</h3>
        {!machineId ? (
          <>
            <SimpleSelect
              ariaLabel="自检机房"
              size="sm"
              value={room}
              disabled={busy}
              onValueChange={(v) => { setRoom(v); setPage(0); }}
              options={[{ value: '*', label: '全部机房' }, ...Array.from(rooms, ([value, name]) => ({ value, label: name }))]} />
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || !seats.length}
              onClick={() => send({ action: 'check', ...(room !== '*' && { roomId: room }) })}>{room === '*' ? '全场自检' : '本机房自检'}</Button>
          </>
        ) : null}
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => send({ action: 'current' })}>刷新自检结果</Button>
        {task && !machineId ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => send({ action: 'cancel', operationId: task })}>取消最近自检</Button>
        ) : null}
      </div>
      {seats.length ? (
        <>
          {rows.length > 1 ? (
            <div className="flex flex-wrap items-center gap-3">
              <Input
                className="max-w-56"
                placeholder="座位或机器编号"
                aria-label="查找自检结果"
                value={needle}
                onChange={(e) => { setNeedle(e.target.value); setPage(0); }} />
              <Checkbox label="只看待处理" checked={issuesOnly} onCheckedChange={(v) => { setIssuesOnly(v); setPage(0); }} />
            </div>
          ) : null}
          <Table>
            <TableHeader><TableRow>{['座位', '设备状态', '检查详情', '操作'].map((v) => <TableHead key={v}>{v}</TableHead>)}</TableRow></TableHeader>
            <TableBody>
              {filtered.slice(visible * pageSize, (visible + 1) * pageSize).map((r) => (
                <TableRow key={r.machineId}>
                  <TableCell><div>{r.label}</div><div className="text-xs text-fg-subtle">{r.machineId}</div></TableCell>
                  <TableCell>{r.state}</TableCell>
                  <TableCell>
                    {r.result ? (
                      <>
                        {r.result.reason ? (
                          <div className="text-xs">{checkResultLabel(r.result.reason)}</div>
                        ) : null}
                        {VIGIL_CHECKS.map((k) => {
                          const fact = r.result?.items[k];
                          if (!fact || fact.state === 'passed') return null;
                          return <div key={k} className="text-xs">{VIGIL_CHECK_LABEL[k]} · {checkResultLabel(fact.reason || fact.state)}</div>;
                        })}
                        {VIGIL_CHECKS.some((k) => r.result?.items[k]) ? (
                          <details>
                            <summary className="cursor-pointer text-xs">各项结果</summary>
                            {VIGIL_CHECKS.map((k) => {
                              const fact = r.result?.items[k];
                              return fact ? <p className="text-xs" key={k}>{VIGIL_CHECK_LABEL[k]} · {checkResultLabel(fact.state)}
                                {fact.validUntil ? ` · 有效至 ${new Date(fact.validUntil).toLocaleTimeString()}` : ''}</p> : null;
                            })}
                          </details>
                        ) : null}
                      </>
                    ) : '—'}
                  </TableCell>
                  <TableCell>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      aria-label={`复测 ${r.label}`}
                      disabled={busy}
                      onClick={() => send({ action: 'check', machineId: r.machineId })}>复测</Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {!filtered.length ? <p className="text-xs text-fg-subtle">没有匹配的座位。</p> : null}
          {last > 0 ? (
            <div className="flex items-center gap-3 text-xs">
              <Button variant="secondary" size="sm" disabled={!visible} type="button" onClick={() => setPage(visible - 1)}>上一页</Button>
              {visible + 1} / {last + 1}
              <Button variant="secondary" size="sm" disabled={visible === last} type="button" onClick={() => setPage(visible + 1)}>下一页</Button>
            </div>
          ) : null}
        </>
      ) : <p className="text-sm text-fg-subtle">请先发布排座名单，或指定有座位绑定的考试终端。</p>}
    </section>
  );
}

interface Props {
  eventId: string;
  machineId?: string;
  expectedSessionId?: string;
  bindingEpoch?: number;
  domainId?: string;
}

export function VigilSettings(props: Props): ReactElement {
  return <Console key={JSON.stringify([props.domainId, props.eventId, props.machineId, props.expectedSessionId, props.bindingEpoch])} {...props} />;
}

function Console({ eventId, machineId, expectedSessionId, bindingEpoch, domainId }: Props) {
  const [effective, setEffective] = useState<VigilOperation['machines'][number]>();
  const [view, setView] = useState<VigilRuntimeView>();
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [checks, setChecks] = useState<VigilSeatResult[]>([]);
  const [task, setTask] = useState<string>();
  const [operation, setOperation] = useState<VigilOperation | null>(null);
  const flight = useRef(false);
  const generation = useRef(0);
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setError('');
      setView(undefined);
      setEffective(undefined);
      const current = await runtimeView(eventId, signal, domainId);
      if (signal.aborted) return;
      if (machineId && !current.seats.some((seat) => seat.machineId === machineId)) {
        throw new Error('所选机位不在此活动中，请核对关联机房或重新选择考生。');
      }
      if (machineId && current.rights.adjust && expectedSessionId && bindingEpoch) {
        const report = await runtimeOperation(eventId, { action: 'effective', machineId, expectedSessionId, bindingEpoch }, domainId);
        if (signal.aborted) return;
        if (report.state !== 'effective' || report.machines.length !== 1 || report.machines[0].machineId !== machineId) {
          throw new Error('无法确认当前机位的配置实效，请刷新后核对。');
        }
        setEffective(report.machines[0]);
      }
      setView(current);
      setTask(current.preflightId);
      setChecks([]);
      setOperation(null);
      if (current.preflightId) {
        const previous = await runtimeOperation(eventId, { action: 'current' }, domainId);
        if (!signal.aborted) setChecks(previous.seats);
      }
      if (current.settingsId && !machineId) {
        const result = await runtimeOperation(eventId, { action: 'status', operationId: current.settingsId }, domainId);
        if (!signal.aborted) setOperation(result);
      }
    }
    generation.current += 1;
    flight.current = true;
    setBusy(true);
    void load().catch((err: unknown) => { if (!signal.aborted) fail(err); }).finally(() => {
      if (!signal.aborted) {
        flight.current = false;
        setBusy(false);
      }
    });
    return () => controller.abort();
  }, [eventId, machineId, expectedSessionId, bindingEpoch, domainId, attempt]);

  const send = (command: Record<string, unknown>) => {
    if (!view || flight.current) return;
    generation.current += 1;
    flight.current = true;
    setBusy(true);
    setNotice('');
    setError('');
    const act = async () => {
      const result = await runtimeOperation(eventId, {
        version: view.version, reason: command.action === 'check' ? '教师发起设备自检' : '教师操作考试设备', ...command,
      }, domainId);
      if (command.action === 'policy') {
        setView(await runtimeView(eventId, undefined, domainId));
        setChecks([]);
        setNotice('必过项已保存，请按新规则执行自检。');
      } else if (command.action === 'current' || command.action === 'check' || (command.operationId === task && task)) {
        if (command.action === 'check') setTask(result.operationId);
        if (command.action === 'cancel') setTask(undefined);
        setChecks((old) => {
          if (command.action === 'current') return result.seats;
          const merged = new Map(old.map((row) => [row.machineId, row]));
          for (const row of result.seats) {
            if (row.state !== 'superseded') merged.set(row.machineId, row);
          }
          return Array.from(merged.values());
        });
        if (command.action === 'check' && !view.policy.revision) setView(await runtimeView(eventId, undefined, domainId));
      } else {
        setOperation(result);
        if (command.action === 'confirm' || result.state === 'saved') {
          setView(await runtimeView(eventId, undefined, domainId));
          setNotice(result.state === 'saved' ? '设置已保存，下次入场时应用。' : '调整已确认，请查看每台机器的实效。');
        }
      }
    };
    void act().catch(fail).finally(() => {
      flight.current = false;
      setBusy(false);
    });
  };

  useEffect(() => {
    if (!view || error || (!task && !operation)) return undefined;
    const active = operation && ['confirmed', 'pilot', 'running', 'verifying', 'paused', 'promoting'].includes(operation.state);
    if (!active && !task) return undefined;
    let current = true;
    let polling = false;
    const timer = window.setInterval(() => {
      if (flight.current || polling) return;
      polling = true;
      const before = generation.current;
      const usable = () => current && before === generation.current;
      const sync = async () => {
        const [status, seats] = await Promise.all([
          active ? runtimeOperation(eventId, { action: 'status', operationId: operation.operationId }, domainId) : null,
          task ? runtimeOperation(eventId, { action: 'current' }, domainId) : null,
        ]);
        if (!usable()) return;
        if (status?.state === 'complete') {
          const latest = await runtimeView(eventId, undefined, domainId);
          if (!usable()) return;
          setView(latest);
        }
        if (status) setOperation(status);
        if (seats) setChecks(seats.seats);
      };
      void sync().catch((err: unknown) => {
        if (usable()) fail(err);
      }).finally(() => { polling = false; });
    }, 5000);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [view, eventId, domainId, operation, task, error]);

  return (
    <section className="space-y-4" aria-label="考试设备">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">考试设备</h2>
        <Button
          variant="secondary"
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => setAttempt((n) => n + 1)}>{error ? '重试' : '刷新设备'}</Button>
      </div>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {notice ? <p role="status" className="text-sm">{notice}</p> : null}
      {busy && !view ? <p className="text-xs text-fg-subtle">正在读取检查规则和设备…</p> : null}
      {effective && !operation && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">本机当前配置</h3>
          <MachineDetail item={effective} />
        </div>
      )}
      {view?.rights.prepare ? <Preparation {...{ view, busy, send, checks, task, machineId }} /> : null}
      {view && (view.rights.adjust || view.rights.system || view.rights.infrastructure)
        ? <VigilPerformance {...{ view, busy, send, machineId, operation }} /> : null}
    </section>
  );
}
