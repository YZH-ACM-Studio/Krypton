import {
  parseVigilCandidates, parseVigilReadinessDetail, VIGIL_CHECK_LABEL, VIGIL_CHECKS, type TeachType,
  type VigilCandidate, type VigilCheck, type VigilReadinessDetail,
} from '@hydrooj/common';
import { useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { examDomainPath } from '@/lib/domain-path';
import { createExamControlOperationId } from '@/lib/exam-control-api';
import { apiObject } from '@/lib/exam-infra-api';
import { checkResultLabel } from './vigil-settings';

interface Scope {
  type: TeachType;
  tid: string;
  domainId?: string;
}

const actions = { start: '开新卷', switch: '换机恢复', reboot: '重启恢复', restartGui: '重开客户端', reconnect: '原机重连' };
const moved = '检查结果或机位已变化，请刷新名单并重新选择考生。';
const explain = (error: unknown) => error instanceof Error ? error.message : '检查状态读取失败，请刷新。';

function basePath({ type, tid, domainId }: Scope) {
  return examDomainPath(`/teach/${type}/${encodeURIComponent(tid)}/readiness`, domainId);
}

function Checks({ detail, selected, toggle, disabled }: {
  detail: VigilReadinessDetail;
  selected: VigilCheck[];
  toggle: (key: VigilCheck, on: boolean) => void;
  disabled: boolean;
}) {
  const { items, required, blocking, warnings, excepted } = detail;
  return (
    <div className="divide-y divide-line-subtle">
      {VIGIL_CHECKS.map((key) => {
        const pending = blocking.includes(key);
        const item = items.find((f) => f.item === key);
        const outcome = excepted.includes(key) ? '已批准例外' : pending ? '未通过，需处理'
          : warnings.includes(key) ? '提醒' : '';
        const expired = item && Date.parse(item.validUntil) <= Date.now();
        return (
          <div key={key} className="space-y-1 py-2 text-xs">
            <div className="flex flex-wrap justify-between gap-1">
              <span className="font-medium">{VIGIL_CHECK_LABEL[key]}{required.includes(key) && ' · 必过'}</span>
              <span className={pending ? 'text-danger-fg' : 'text-fg-muted'}>{outcome}</span>
            </div>
            <p className="text-fg-muted">
              {item ? checkResultLabel(expired ? 'expired' : item.state) : '尚无有效检查结果'}
              {item?.reason && ` · ${checkResultLabel(item.reason)}`}
              {item && ` · ${new Date(item.measuredAt).toLocaleString()}`}
            </p>
            {pending && (
              <Checkbox
                label={`允许${VIGIL_CHECK_LABEL[key]}例外`}
                checked={selected.includes(key)}
                disabled={disabled}
                onCheckedChange={(checked) => toggle(key, checked)} />
            )}
          </div>
        );
      })}
    </div>
  );
}

interface ReviewProps extends Scope { candidate: VigilCandidate }

export function ReadinessPanel(props: ReviewProps) {
  const key = JSON.stringify([basePath(props), props.candidate]);
  return <Review key={key} {...props} />;
}

function Review(props: ReviewProps) {
  const { candidate, tid, domainId } = props;
  const { uid, sessionId, machineId, bindingEpoch } = candidate;
  const path = basePath(props);
  const [reload, setReload] = useState(0);
  const [detail, setDetail] = useState<VigilReadinessDetail>();
  const [selected, setSelected] = useState<VigilCheck[]>([]);
  const [reason, setReason] = useState('');
  const [operation, setOperation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const active = useRef<AbortController | null>(null);

  function refresh() {
    setSelected([]);
    setReason('');
    setOperation('');
    setDetail(undefined);
    setError('');
    setReload((value) => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const url = `${path}/${uid}?sessionId=${encodeURIComponent(sessionId)}`;
    void apiObject(url, { signal, cache: 'no-store' }, '无法读取开卷检查结果').then((data) => {
      if (signal.aborted) return;
      try {
        setDetail(parseVigilReadinessDetail(data, { uid, sessionId, machineId, bindingEpoch }, tid, domainId));
      } catch (err) {
        console.error('[vigil] 无效的开卷检查响应', { tid, uid, cause: err instanceof Error ? err.name : 'unknown' });
        setError(moved);
      }
    }).catch((err: unknown) => {
      if (!signal.aborted) setError(explain(err));
    });
    return () => {
      controller.abort();
      active.current?.abort();
    };
  }, [path, uid, sessionId, machineId, bindingEpoch, tid, domainId, reload]);

  function review() {
    setError('');
    setSaved('');
    try {
      setOperation(createExamControlOperationId());
    } catch (err) {
      setError(explain(err));
    }
  }

  async function confirm() {
    if (active.current || !detail || !operation || !reason.trim() || !selected.length) return;
    const { target, intent, policyRev, controlVersion } = detail;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    const deadline = window.setTimeout(() => controller.abort('timeout'), 18000);
    try {
      const result = await apiObject(path, {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target, intent, policyRev, controlVersion, operationId: operation, items: selected, reason: reason.trim(), confirmed: true,
        }),
      }, '批准请求未确认，请核对当前状态');
      if (controller.signal.aborted) return;
      const requested = new Set<unknown>(selected);
      if (result.operationId !== operation || !Array.isArray(result.items)
        || result.items.length !== selected.length || new Set(result.items).size !== selected.length
        || !result.items.every((key: unknown) => requested.has(key))
        || typeof result.approvedAt !== 'string' || !Number.isFinite(Date.parse(result.approvedAt))) {
        throw new Error('未收到对应审批的有效回执，请刷新后核对。');
      }
      setSaved(`已批准 ${selected.map((key) => VIGIL_CHECK_LABEL[key]).join('、')}，其余检查仍按本场要求执行。`);
      refresh();
    } catch (err) {
      if (controller.signal.reason === 'timeout') setError('审批结果待核，请刷新或重试原请求。');
      else if (!controller.signal.aborted) setError(explain(err));
    } finally {
      window.clearTimeout(deadline);
      active.current = null;
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="break-all text-sm">UID {uid} · {machineId}</strong>
        <Button size="sm" variant="secondary" type="button" disabled={busy} onClick={refresh}>刷新检查</Button>
      </div>
      {saved && <Alert tone="info">{saved}</Alert>}
      {error && <Alert tone="danger">{error}</Alert>}
      {detail ? (
        <>
          <p className="text-xs">第 {detail.intent.roundNo} 轮 · {actions[detail.action]} · 策略版本 {detail.policyRev}</p>
          <Checks
            detail={detail}
            disabled={!!operation}
            selected={selected}
            toggle={(key, checked) => setSelected((prev) => checked ? [...prev, key] : prev.filter((k) => k !== key))} />
          {detail.blocking.length ? (
            <>
              <Input
                aria-label="批准原因"
                placeholder="填写批准原因，最多 256 字"
                disabled={!!operation}
                maxLength={256}
                value={reason}
                onChange={(event) => setReason(event.target.value)} />
              {operation ? (
                <>
                  <Alert tone="warning">
                    仅允许 UID {uid} 在 {machineId} 第 {detail.intent.roundNo} 轮跳过
                    「{selected.map((key) => VIGIL_CHECK_LABEL[key]).join('、')}」的阻塞。换机或开启新轮次需重新核验。暂停、网络锁与截止时间保持生效。
                  </Alert>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="secondary" disabled={busy} onClick={() => setOperation('')}>返回修改</Button>
                    <Button type="button" disabled={busy} onClick={() => void confirm()}>确认批准所选项</Button>
                  </div>
                </>
              ) : (
                <Button type="button" disabled={!reason.trim() || !selected.length} onClick={review}>核对例外开卷</Button>
              )}
            </>
          ) : <p className="text-sm">当前没有需要批准的阻塞项。</p>}
        </>
      ) : !error && <p role="status">正在读取检查结果…</p>}
    </div>
  );
}

export function TeacherReadiness(props: Scope) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-3">
      <Button type="button" size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
        批准例外开卷
      </Button>
      {open && <Panel title="本场开卷检查"><Candidates key={basePath(props)} {...props} /></Panel>}
    </div>
  );
}

function Candidates(props: Scope) {
  const path = basePath(props);
  const [candidate, setCandidate] = useState<VigilCandidate>();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<ReturnType<typeof parseVigilCandidates>>();
  const [request, setRequest] = useState({ uid: '', before: '' });
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const search = new URLSearchParams();
    if (request.uid) search.set('uid', request.uid);
    if (request.before) search.set('before', request.before);
    const url = search.toString() ? `${path}?${search}` : path;
    void apiObject(url, { signal: controller.signal, cache: 'no-store' }, '读取在场考生失败').then((data) => {
      if (!controller.signal.aborted) setPage(parseVigilCandidates(data));
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setError(explain(err));
    });
    return () => controller.abort();
  }, [path, request]);

  function load(uid = query.trim(), before = '') {
    setCandidate(undefined);
    setError('');
    setPage(undefined);
    setRequest({ uid, before });
  }
  return (
    <div className="space-y-3">
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); load(); }}>
        <Input
          aria-label="按 UID 查找考生"
          placeholder="搜索考生 UID，留空查看全部"
          inputMode="numeric"
          pattern="[1-9][0-9]*"
          value={query}
          onChange={(event) => setQuery(event.target.value)} />
        <Button type="submit" variant="secondary">查找</Button>
      </form>
      {error && <Alert tone="danger">{error}</Alert>}
      {page ? (
        <>
          {!page.items.length && <p>没有符合条件的在场考生。</p>}
          <div className="flex max-h-48 flex-wrap gap-2 overflow-y-auto">
            {page.items.map((row) => (
              <Button
                key={row.sessionId}
                type="button"
                size="sm"
                variant={row === candidate ? 'primary' : 'secondary'}
                aria-pressed={row === candidate}
                onClick={() => setCandidate(row)}>UID {row.uid} · {row.machineId}</Button>
            ))}
          </div>
          <div className="flex gap-2">
            {request.before && <Button size="sm" type="button" variant="ghost" onClick={() => load(request.uid)}>回到首页</Button>}
            {page.nextBefore && (
              <Button size="sm" type="button" variant="secondary" onClick={() => load(request.uid, page.nextBefore ?? '')}>下一页</Button>
            )}
          </div>
          {candidate && <ReadinessPanel {...props} candidate={candidate} />}
        </>
      ) : !error && <p role="status">正在读取本场已入场学生…</p>}
    </div>
  );
}
