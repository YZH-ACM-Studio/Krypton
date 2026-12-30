import { fetchHydroResponse } from '@/lib/error-presenter';
import { isRecord } from '@hydrooj/common';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';

type Step = 'checking' | 'ready' | 'pending_approval' | 'pending_switch' | 'takeover_required' | 'opening' | 'retry' | 'expired';
type Action = 'status' | 'confirm' | 'login';
const messages = {
  checking: '正在核对入场状态',
  pending_approval: '正在等待监考教师审批',
  pending_switch: '正在确认这台电脑的考试设置',
  opening: '正在进入考试',
  takeover_required: '你已在另一台电脑登录',
};
const reasons = new Map([
  ['student_finished', '你已结束本场考试。如需恢复作答，请联系监考教师。'],
  ['student_finish_pending', '交卷结果正在确认，请稍后重试。'],
  ['no_eligible_contest', '当前没有可以进入的考试，请核对学号、姓名和考试时间。'],
  ['approval_rejected', '监考教师已驳回申请，请核对身份后重新登录。'],
  ['switch_rejected', '这台电脑未能应用考试设置，请联系监考教师。'],
  ['identity_mismatch', '学号和姓名不匹配，请核对后重试。'],
  ['takeover_rejected', '换机申请未通过，请联系监考教师。'],
]);

function Expired() {
  return <Alert tone="danger">入场连接已失效，请在客户端重新连接。</Alert>;
}

export function EntryForm({ nonce }: { nonce: string }) {
  const [studentId, setStudentId] = useState('');
  const [name, setName] = useState('');
  const [step, setStep] = useState<Step>('checking');
  const [error, setError] = useState('');
  const [upcoming, setUpcoming] = useState<{ title: string; waitUntil: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const poll = useRef<number | undefined>(undefined);
  const send = useCallback(async function request(action: Action, identity?: { studentIdInput: string; realNameInput: string }) {
    if (active.current) return;
    window.clearTimeout(poll.current);
    const controller = new AbortController();
    active.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 25000);
    setBusy(true);
    setError('');
    setUpcoming([]);
    try {
      const response = await fetchHydroResponse(domainPath('/api/vigil-entry/action'), {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ nonce, action, ...identity }), signal: controller.signal,
      }, '暂时无法确认登录结果，请重新查询之前的申请。');
      const data: unknown = await response.json();
      if (active.current !== controller) return;
      if (!isRecord(data)) throw new Error('invalid_entry_response');
      const { status, reason } = data;
      if (response.status === 403 || reason === 'entry_expired' || reason === 'target_changed'
          || reason === 'endpoint_seat_binding_required') {
        setStep('expired');
      } else if (!response.ok) throw new Error('entry_unavailable');
      else if (status === 'ready' || status === 'takeover_required' || status === 'opening'
          || status === 'pending_approval' || status === 'pending_switch') {
        setStep(status);
        if (status === 'pending_approval' || status === 'pending_switch') {
          poll.current = window.setTimeout(() => { void request('status'); }, status === 'pending_switch' ? 1200 : 3000);
        }
      } else if (status === 'too_early' && typeof data.waitUntil === 'string' && Number.isFinite(Date.parse(data.waitUntil))) {
        if (!Array.isArray(data.upcoming) || !data.upcoming.length) throw new Error('missing_timetable');
        setUpcoming(data.upcoming.map((item: unknown) => {
          if (!isRecord(item) || typeof item.title !== 'string' || typeof item.waitUntil !== 'string'
            || !Number.isFinite(Date.parse(item.waitUntil))) throw new Error('invalid_timetable');
          return { title: item.title, waitUntil: item.waitUntil };
        }));
        setStep('ready');
      } else if (status === 'rejected' || status === 'error') {
        setError(reasons.get(String(reason)) ?? '登录未成功，请核对信息后重试。仍无法进入时请联系监考教师。');
        setStep('ready');
      } else throw new Error('invalid_entry_response');
    } catch {
      if (active.current !== controller) return;
      setStep('retry');
      setError('暂时无法确认登录结果，请重新查询之前的申请。');
    } finally {
      window.clearTimeout(timeout);
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }, [nonce]);

  useEffect(() => {
    void send('status');
    return () => {
      window.clearTimeout(poll.current);
      active.current?.abort();
      active.current = null;
    };
  }, [send]);

  if (step === 'expired') return <Expired />;
  if (step === 'retry') {
    return <Alert tone="danger" action={<Button loading={busy} onClick={() => void send('status')}>重新查询</Button>}>{error}</Alert>;
  }
  if (step === 'takeover_required') {
    return (
      <Panel title={messages[step]} description="确认后将申请在本机继续考试，原机将结束作答。">
        <div className="flex justify-end gap-2">
          <Button disabled={busy} onClick={() => setStep('ready')}>返回登录</Button>
          <Button variant="primary" loading={busy} onClick={() => void send('confirm')}>确认换机</Button>
        </div>
      </Panel>
    );
  }
  if (step !== 'ready') return <Alert tone="info" title={messages[step]}>请保持客户端开启。</Alert>;
  return (
    <Panel>
      <form
        className="space-y-4"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void send('login', { studentIdInput: studentId.trim(), realNameInput: name.trim() });
        }}
      >
        <FormField label="学号" htmlFor="student-id">
          <Input id="student-id" value={studentId} required maxLength={128} disabled={busy} onChange={(e) => setStudentId(e.target.value)} />
        </FormField>
        <FormField label="姓名" htmlFor="student-name">
          <Input id="student-name" value={name} required maxLength={128} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </FormField>
        {upcoming.length > 0 && (
          <Alert tone="info" title="请在以下时间后重新登录">
            <ul className="space-y-1">
              {upcoming.map((item, index) => (
                <li key={index} className="flex flex-wrap justify-between gap-2">
                  <span>{item.title}</span>
                  <time dateTime={item.waitUntil}>{new Date(item.waitUntil).toLocaleString('zh-CN')}</time>
                </li>
              ))}
            </ul>
          </Alert>
        )}
        {error && <Alert tone="danger">{error}</Alert>}
        <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!studentId.trim() || !name.trim()}>登录考试</Button>
      </form>
    </Panel>
  );
}

export function VigilEntryPage() {
  const { page } = useBootstrap();
  const nonce = isRecord(page.data) ? page.data.nonce : null;
  const ready = typeof nonce === 'string' && /^[a-f0-9]{32}$/.test(nonce);
  return (
    <main data-vigil-entry-ready={ready} className="grid min-h-dvh place-items-center bg-bg px-4 py-12 text-fg">
      <div className="flex w-full max-w-sm flex-col gap-6">
        <PageHeader title="考试登录" description="请使用本人学号和姓名登录，核对考试场次后再开卷。" />
        {ready ? <EntryForm key={nonce} nonce={nonce} /> : <Expired />}
        <p className="text-center text-xs text-fg-subtle">设备或座位有误时，请联系监考教师。</p>
      </div>
    </main>
  );
}
