import { useState, type ReactElement } from 'react';
import {
  VIGIL_FIELDS, VIGIL_LIMITS, VIGIL_PRESETS, VIGIL_SCOPES, vigilDimension, type VigilBounds, type VigilField,
  type VigilLayer, type VigilMachineResult, type VigilOperation, type VigilProtection, type VigilRuntimeView, type VigilScope,
} from '@hydrooj/common';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { SimpleSelect } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

const sources: Record<VigilScope | 'package' | 'legacyEvent', string> = {
  platform: '平台默认', room: '机房长期', machine: '单机长期', event: '本场全部机器', eventRoom: '本场机房', eventMachine: '本场单机',
  package: '客户端默认', legacyEvent: '题集原设置',
};
const states: Record<string, string> = {
  preview: '待确认', pending: '等待下发', saved: '已保存', deferred: '下次入场应用', cancelled: '已取消', confirmed: '已确认',
  staged: '等待首次开播', promoting: '正在保存已核实的配置', profile_not_saved: '本批参数未保存为默认配置',
  pilot: '小批试用', running: '分批下发', paused: '已暂停', failed: '失败', complete: '已处理', recovering: '正在恢复',
  recovered: '已恢复原参数', verifying: '正在核实', verified: '已核实', unknown: '待核', unavailable: '需人工处理', applied: '已应用',
  queued: '已排队', sent: '已发送', delivered: '已送达', screen: '屏幕', camera: '摄像头', capture: '截图', transfer: '补传',
  authorization_changed: '授权或会话已变化', verification_timeout: '核实超时', operator: '教师操作', version_changed: '参数版本已变化',
  target_changed: '座位或会话变化', recording_stalled: '录像停滞', dvr_stalled: '录像写入停滞',
  capture_rejected: '截图被设备拒绝', transfer_rejected: '补传被设备拒绝', rejected: '已拒绝', expired: '已过期',
  machine_update_in_progress: '机器配置正在更新', configuration_rejected: '设备拒绝了这组参数',
  unsupported_capability: '客户端未报告所需能力', disabled: '未启用', empty_range: '没有可用范围', stream: '视频',
  invalid_size: '宽和高至少指定一项', protection_out_of_range: '自动保护后的参数超出限制', boot_mismatch: '启动代次不一致',
};

function label(key: string): string {
  if (Object.hasOwn(states, key)) return states[key];
  if (Object.hasOwn(sources, key)) return sources[key as keyof typeof sources];
  const field = VIGIL_FIELDS.find((k) => k === key);
  if (field) return VIGIL_LIMITS[field][2];
  if (key.startsWith('media_failed:')) {
    const parts = key.slice('media_failed:'.length).split(',').map((part) => part.trim()).filter(Boolean);
    return parts.length ? `${parts.map((part) => label(part)).join('、')}推流或采样失败` : '媒体推流或采样失败';
  }
  if (/^[a-z0-9_.,:-]+$/i.test(key)) return '状态异常';
  return key;
}

function rejection(detail: string) {
  const [key, reason, min, max] = detail.split(':');
  const field = VIGIL_FIELDS.find((k) => k === key);
  const title = field ? VIGIL_LIMITS[field][2] : label(key);
  if (reason === 'out_of_range') return `${title}的可用范围为 ${min} 至 ${max}`;
  if (reason === 'legacy_milliseconds') return `原截图间隔 ${min} 毫秒需要改成整秒`;
  return `${title} · ${label(reason || detail)}`;
}

export interface RuntimeControls {
  view: VigilRuntimeView;
  busy: boolean;
  send: (command: Record<string, unknown>) => void;
}

function RangeEditor({ bounds, change }: { bounds: VigilBounds; change: (b: VigilBounds) => void }) {
  const setLimit = (key: VigilField, part: 'min' | 'max', raw: string) => {
    const [lo, hi] = VIGIL_LIMITS[key];
    const range = bounds[key] ?? { min: vigilDimension(key) ? 0 : lo, max: hi };
    const next = { ...bounds };
    if (raw === '') delete next[key];
    else next[key] = { ...range, [part]: Number(raw) };
    change(next);
  };
  return (
    <details className="space-y-3">
      <summary className="cursor-pointer text-sm font-medium">管理教师可调范围</summary>
      <p className="text-xs text-fg-subtle">清空任一端可移除该项限制。实机能力和本场录像要求仍然生效。</p>
      {VIGIL_FIELDS.map((field) => (
        <div key={field} className="grid grid-cols-3 items-center gap-2 text-xs">
          <span>{VIGIL_LIMITS[field][2]}</span>
          {(['min', 'max'] as const).map((part) => (
            <Input
              key={part}
              type="number"
              aria-label={`${VIGIL_LIMITS[field][2]}${part === 'min' ? '下限' : '上限'}`}
              placeholder={part === 'min' ? '下限' : '上限'}
              value={bounds[field]?.[part] ?? ''}
              onChange={(e) => setLimit(field, part, e.target.value)} />
          ))}
        </div>
      ))}
    </details>
  );
}

const protectionFields: Record<keyof VigilProtection, string> = {
  enter: '过载阈值（%）', release: '恢复阈值（%）', sampleSec: '采样间隔（秒）', stableSec: '稳定时间（秒）',
};

function Profile({ scope, target, view, send, busy }: RuntimeControls & { scope: VigilScope; target?: string }) {
  const inherited = view.layers.find((l) => l.scope === scope && l.key === target);
  const [values, setValues] = useState<VigilLayer['values']>(inherited?.values ?? {});
  const [bounds, setBounds] = useState<VigilBounds>(inherited?.bounds ?? {});
  const [protection, setProtection] = useState(inherited?.protection);
  const [reason, setReason] = useState('调整考试设备性能');
  const admin = scope === 'platform';
  const policy = view.layers.find((l) => l.scope === 'platform');
  const permanent = admin || scope === 'machine' || scope === 'room';
  const layer: VigilLayer = {
    scope, ...(target && { key: target }), values,
    ...(admin && Object.keys(bounds).length > 0 && { bounds }), ...(admin && protection && { protection }),
  };
  return (
    <div className="space-y-3">
      {permanent ? <Alert tone="warning">长期设置在下次入场时应用。调整正在作答的机器，请选择本场范围。</Alert> : null}
      <div className="flex flex-wrap gap-2">
        {Object.entries(VIGIL_PRESETS).map(([name, preset]) => (
          <Button
            key={name}
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            aria-pressed={VIGIL_FIELDS.every((k) => values[k] === preset[k])}
            onClick={() => setValues({ ...preset })}>{name}</Button>
        ))}
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setValues({})}>清除本层参数</Button>
      </div>
      <details className="space-y-3">
        <summary className="cursor-pointer text-sm font-medium">高级设置 · 已指定 {Object.keys(values).length} 项</summary>
        <p className="text-xs text-fg-subtle">留空继承上级配置。宽度或高度填 0 表示按比例缩放。</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {VIGIL_FIELDS.map((field) => {
            const [min, max, name] = VIGIL_LIMITS[field];
            const range = (admin ? bounds : policy?.bounds)?.[field];
            const lo = range?.min ?? (vigilDimension(field) ? 0 : min);
            const hi = Math.min(range?.max ?? max, (permanent || view.record) && field === 'camera.maxKbps' ? 1000 : max);
            return (
              <label key={field} className="space-y-1 text-xs">
                <span>{name}</span>
                <Input
                  type="number"
                  min={lo}
                  max={hi}
                  step={vigilDimension(field) ? 2 : 1}
                  disabled={busy}
                  aria-label={name}
                  placeholder={`继承 · ${lo}–${hi}`}
                  value={values[field] ?? ''}
                  onChange={(event) => {
                    const next = { ...values };
                    if (!event.target.value) delete next[field];
                    else next[field] = Number(event.target.value);
                    setValues(next);
                  }} />
              </label>
            );
          })}
        </div>
        {admin ? (
          <>
            <RangeEditor bounds={bounds} change={setBounds} />
            <Checkbox
              label="自动保护单机负载"
              checked={!!protection}
              onCheckedChange={(on) => setProtection(on ? { enter: 90, release: 70, sampleSec: 5, stableSec: 30 } : undefined)} />
            {protection ? (
              <div className="grid grid-cols-2 gap-3">
                {(Object.keys(protectionFields) as (keyof VigilProtection)[]).map((key) => (
                  <label key={key} className="text-xs">{protectionFields[key]}<Input
                    type="number"
                    value={protection[key]}
                    onChange={(e) => setProtection({ ...protection, [key]: Number(e.target.value) })} /></label>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </details>
      <div className="flex flex-wrap gap-2">
        <Input
          aria-label="调整原因"
          className="min-w-0 flex-1"
          value={reason}
          maxLength={256}
          onChange={(event) => setReason(event.target.value)} />
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={busy || !reason.trim()}
          onClick={() => send({ action: 'preview', layer, reason: reason.trim() })}>预览调整</Button>
      </div>
    </div>
  );
}

function entries(items?: Record<string, string>) {
  return Object.entries(items ?? {}).map(([k, v]) => `${label(k)} · ${label(v)}`).join('，');
}

export function MachineDetail({ item }: { item: VigilMachineResult }) {
  return (
    <div className="space-y-2">
      {item.denied.length ? <Alert tone="danger">{item.denied.map(rejection).join('，')}</Alert> : null}
      {item.reason ? <p className="text-sm">{label(item.reason)}</p> : null}
      {item.restart.length ? (
        <p className="text-sm">重启 {item.restart.map(label).join('、')}，最近已核实的参数覆盖 {item.lastVerified?.map(label).join('、') || '无'}</p>
      ) : null}
      {item.protected?.length ? <Alert tone="warning">自动保护中 · {item.protected.map(label).join('、')}。如仍过载，可预览低配机档位。</Alert> : null}
      {item.desiredRevision ? <p className="text-xs">目标版本 {item.desiredRevision} · 实际版本 {item.actualRevision ?? '待核'}</p> : null}
      {entries(item.stages) ? <p className="text-xs">{entries(item.stages)}</p> : null}
      {entries(item.recovery) ? <p className="text-xs">恢复进度 · {entries(item.recovery)}</p> : null}
      {Object.entries(item.samples ?? {}).map(([k, sample]) => (
        <p key={k} className="text-xs">{label(k)} · {Math.round(sample.bytes / 1024)} KiB · {sample.elapsedMs} 毫秒 · 负载 {sample.usage}%</p>
      ))}
      <Table>
        <TableHeader><TableRow>{['参数', '来源', '目标', '实效', '可用范围'].map((v) => <TableHead key={v}>{v}</TableHead>)}</TableRow></TableHeader>
        <TableBody>
          {VIGIL_FIELDS.filter((field) => item.requested[field] != null).map((field) => (
            <TableRow key={field}>
              <TableCell>{VIGIL_LIMITS[field][2]}</TableCell><TableCell>{label(item.source[field] ?? '待核')}</TableCell>
              <TableCell>{item.requested[field]}</TableCell><TableCell>{item.actual[field] ?? '待核'}</TableCell>
              <TableCell>{item.bounds?.[field]?.join('–') ?? '待设备确认'}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function Rollout({ action, view, send, busy }: RuntimeControls & { action: VigilOperation }) {
  const [checked, setChecked] = useState(false);
  const [selected, setSelected] = useState('');
  const [filter, setFilter] = useState('');
  const { state, revision, operationId, machines } = action;
  const preview = state === 'preview';
  const paused = state === 'paused';
  const pendingRestarts = (paused ? machines.filter((m) => m.state === 'pending') : machines)
    .reduce((sum, m) => sum + m.restart.length, 0);
  const denied = machines.filter((m) => m.denied.length);
  const failed = machines.filter((m) => m.state === 'failed' || m.state === 'unknown');
  const blockedByState = paused && machines.some((m) => !['verified', 'recovered', 'pending', 'staged'].includes(m.state));
  const noPending = paused && !machines.some((m) => m.state === 'pending');
  const resumeBlocked = blockedByState || noPending;
  const names = new Map(view.seats.map((s) => [s.machineId, s.label]));
  const rows = machines.filter((m) => `${names.get(m.machineId)} ${m.machineId}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const shown = rows.find((r) => r.machineId === selected)
    ?? rows.find((r) => r.denied.length || ['failed', 'unknown'].includes(r.state)) ?? rows[0];
  const control = (kind: string) => send({ action: kind, operationId, revision, confirmRestart: checked, reason: '教师确认设备调整' });
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
        <span>{label(state)} · {machines.length} 台{action.batch ? ` · 第 ${action.batch} 批` : ''}{action.layer ? ` · ${sources[action.layer.scope]}` : ''}</span>
        <Button variant="ghost" type="button" size="sm" disabled={busy} onClick={() => control('status')}>刷新调整状态</Button>
      </div>
      {action.reason ? <p className="text-xs">{label(action.reason)}</p> : null}
      {action.limited && <Alert tone="info">仅应用于本次预览中列出的机器，不改变其他机器和后续入场的配置。</Alert>}
      {action.deferred ? <p className="text-xs">{action.deferred} 台将在配置保存后于下次入场时应用并核对设备能力。</p> : null}
      {preview && action.previewUntil ? <p className="text-xs text-fg-subtle">预览有效至 {new Date(action.previewUntil).toLocaleTimeString()}</p> : null}
      {denied.length || failed.length ? <Alert tone="warning">{denied.length} 台参数被拒，{failed.length} 台执行失败或待核。</Alert> : null}
      {pendingRestarts > 0 && (preview || paused) ? (
        <Alert tone="warning">
          将重启 {pendingRestarts} 路视频。画面可能短暂中断，学生可以继续作答。先小批试用，核实推流和录像后分批继续。失败时仅对该路尝试一次恢复已验证参数。
        </Alert>
      ) : null}
      {machines.length > 1 ? (
        <div className="flex flex-wrap gap-2">
          <Input
            aria-label="查找预览机器"
            value={filter}
            placeholder="座位或机器编号"
            className="max-w-48"
            onChange={(e) => { setFilter(e.target.value); setSelected(''); }} />
          {shown ? <SimpleSelect
            ariaLabel="查看配置实效"
            value={shown.machineId}
            onValueChange={setSelected}
            options={rows.map((m) => ({ value: m.machineId, label: `${names.get(m.machineId) || m.machineId} · ${m.denied.length ? '已拒绝' : label(m.state)}` }))} /> : null}
        </div>
      ) : null}
      {shown ? <MachineDetail item={shown} /> : <p className="text-sm">没有匹配的机器。</p>}
      {pendingRestarts > 0 && (preview || paused) ? (
        <Checkbox label="确认允许重启所列视频流" checked={checked} disabled={busy} onCheckedChange={setChecked} />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {preview && denied.length > 0 && denied.length < machines.length && machines.every((m) => m.state !== 'deferred') ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => send({ action: 'previewEligible', operationId })}>
            仅重新预览可用的 {machines.length - denied.length} 台
          </Button>
        ) : null}
        {preview || paused ? (
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={busy || !!denied.length || (!!pendingRestarts && !checked) || resumeBlocked}
            onClick={() => control(preview ? 'confirm' : 'resume')}>{preview ? '确认应用' : '继续分批'}</Button>
        ) : null}
        {preview || paused ? (
          <Button variant="secondary" type="button" size="sm" disabled={busy} onClick={() => control('cancel')}>
            {preview ? '取消预览' : '结束后续批次'}
          </Button>
        ) : null}
        {['confirmed', 'pilot', 'running', 'verifying'].includes(state) ? (
          <Button variant="secondary" type="button" size="sm" disabled={busy} onClick={() => control('pause')}>暂停后续批次</Button>
        ) : null}
      </div>
      {resumeBlocked ? (
        <p className="text-xs text-fg-subtle">
          {blockedByState
            ? '存在失败、待核或仍在核实中的机器，不可继续分批；请先等待核实完成或结束后续批次。'
            : '没有待下发的后续机器，无需继续分批；可直接结束后续批次。'}
        </p>
      ) : null}
    </div>
  );
}

export function VigilPerformance(props: RuntimeControls & { machineId?: string; operation: VigilOperation | null }): ReactElement {
  const { view, machineId, busy, operation } = props;
  const { adjust, system, infrastructure } = view.rights;
  const options = VIGIL_SCOPES.filter((k) => {
    if (machineId) return k === 'eventMachine' && adjust;
    if (k === 'platform') return system;
    if (k === 'room' || k === 'machine') return infrastructure && view.seats.length > 0;
    return adjust && (k === 'event' || view.seats.length > 0);
  });
  const [scope, setScope] = useState<VigilScope>(machineId ? 'eventMachine' : adjust ? 'event' : options[0]);
  const [where, setWhere] = useState('');
  if (!options.length) return <p className="text-xs">本场还没有可配置的机房。</p>;
  const selected = options.includes(scope) ? scope : options[0];
  const rooms = new Map(view.seats.map((s) => [s.roomId, s.label.split(' · ')[0]]));
  const room = selected === 'room' || selected === 'eventRoom';
  const items = room ? Array.from(rooms, ([value, name]) => ({ value, label: name }))
    : view.seats.map((s) => ({ value: s.machineId, label: s.label }));
  const target = selected === 'platform' || selected === 'event' ? undefined
    : machineId || items.find((o) => o.value === where)?.value || items[0]?.value;
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">客户端性能</h3>
      {view.legacyMs < 5000 || view.legacyMs > 600000 || view.legacyMs % 1000 !== 0 ? (
        <Alert tone="warning">题集原截图间隔为 {view.legacyMs} 毫秒。设备要求 5 至 600 秒，请在本场覆盖或修改题集设置。</Alert>
      ) : null}
      {operation && operation.state !== 'cancelled' && operation.state !== 'saved' ? (
        <Rollout key={operation.operationId} {...props} action={operation} />
      ) : null}
      {operation?.state !== 'preview' ? (
        <>
          {machineId ? <p className="text-sm">本场单机 · {view.seats.find((s) => s.machineId === machineId)?.label}</p> : (
            <div className="flex flex-wrap gap-2">
              <SimpleSelect
                ariaLabel="调整范围"
                value={selected}
                disabled={busy}
                options={options.map((value) => ({ value, label: sources[value] }))}
                onValueChange={(v) => { setScope(options.find((k) => k === v) ?? selected); setWhere(''); }} />
              {target ? <SimpleSelect
                ariaLabel={room ? '选择机房' : '选择机器'}
                value={target}
                disabled={busy}
                options={items}
                onValueChange={setWhere} /> : null}
            </div>
          )}
          <Profile key={`${selected}/${target}/${view.version}`} {...props} scope={selected} target={target} />
        </>
      ) : null}
    </section>
  );
}
