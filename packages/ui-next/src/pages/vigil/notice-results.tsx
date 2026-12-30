import type { VigilNotice, VigilNoticeList, VigilNoticeSummary } from '@hydrooj/common';
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { noticeHistory, proctorError, proctorNotice, ProctorRefused } from '@/lib/vigil-proctor-api';
import { VigilDateTime } from './timestamp';

const kinds = { info: '普通提醒', confirm: '点击确认', choice: '单选回复' };
const audiences = { one: '单发', all: '全员', online: '仅在线', abnormal: '仅异常' };
const delivery = {
  sent: '已推送', queued: '等待推送', unknown: '投递待核', offline: '离线', unsupported: '设备未就绪或不支持', failed: '失败',
};
const receipts = {
  ...delivery,
  sent: '未显示', displayed: '已显示', closed: '已关闭', acknowledged: '已确认', answered: '已回复', expired: '已过期',
};
type Row = VigilNoticeSummary['students'][number];

function receipt(student: Row, notice: VigilNotice) {
  if (student.transport === 'sent' && student.state === 'failed') return '客户端执行失败';
  if (student.state === 'answered') return notice.options?.find((opt) => opt.id === student.optionId)?.label;
  if (student.state === 'closed' && notice.kind !== 'info') return notice.kind === 'confirm' ? '已关闭，未确认' : '已关闭，未回复';
  return receipts[student.state];
}

function Responses({ view }: { view: VigilNoticeSummary }) {
  const { notice, students, counts, options } = view;
  const [page, setPage] = useState(0);
  const [pending, setPending] = useState(false);
  const rows = pending ? students.filter((student) => notice.kind === 'info' ? !student.displayed
    : !['answered', 'acknowledged'].includes(student.state)) : students;
  const pages = Math.max(1, Math.ceil(rows.length / 30));
  const current = Math.min(page, pages - 1);
  return (
    <div className="space-y-3">
      <div className="text-xs text-fg-muted">
        {kinds[notice.kind]} · {audiences[notice.audience]} · {notice.expiresAt
          ? <>有效至 <VigilDateTime value={notice.expiresAt} />{notice.includeLater ? ' · 包含后续入场学生' : ''}</> : '即时通知'}
      </div>
      <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words text-sm font-medium">{notice.message}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg bg-surface-sunken p-3 text-sm tabular">
        <span>{`目标 ${counts.targets} 人`}</span>
        <span>{`已推送 ${counts.sent} 人`}</span>
        <span>{`已显示 ${counts.displayed} 人`}</span>
        <span>{`待核 ${counts.unknown} 人`}</span>
        {notice.kind === 'confirm' && <span>{`已确认 ${counts.acknowledged} 人`}</span>}
        {notice.kind === 'choice' && <span>{`已回复 ${counts.answered} 人`}</span>}
      </div>
      {notice.options && (
        <ul className="space-y-1 text-sm">
          {notice.options.map(({ id, label }) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-x-2">
              <span className="min-w-0 flex-1 break-words">{`${label} · ${options[id]} 票`}</span>
              <progress className="max-w-36 accent-brand" aria-label={label} value={options[id]} max={Math.max(1, counts.answered)} />
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-fg-muted">
        {`未显示 ${counts.unread} · 待推送 ${counts.queued} · 离线 ${counts.offline} · 不支持 ${counts.unsupported} · 失败 ${counts.failed} · 已过期 ${counts.expired}`}
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={pending} onChange={(e) => { setPage(0); setPending(e.target.checked); }} />
        {notice.kind === 'info' ? '仅看未显示' : notice.kind === 'confirm' ? '仅看未确认' : '仅看未回复'}
      </label>
      <div className="max-h-64 overflow-auto rounded-lg border border-line">
        <table className="w-full table-fixed text-left text-xs">
          <thead className="sticky top-0 bg-surface-sunken">
            <tr>{['学生', '机位', '投递', '显示与回复'].map((name) => <th key={name} className="p-2 font-medium">{name}</th>)}</tr>
          </thead>
          <tbody>
            {rows.slice(30 * current, 30 * (current + 1)).map((student) => (
              <tr key={student.uid} className="break-words border-t border-line">
                <td className="p-2">
                  <span>{student.name || `UID ${student.uid}`}</span>
                  {student.name && <span className="block text-fg-muted">{student.studentId || `UID ${student.uid}`}</span>}
                </td>
                <td className="p-2">{student.machineId ?? '待核'}</td>
                <td className="p-2">{delivery[student.transport]}</td>
                <td className="p-2">{receipt(student, notice)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p className="p-3 text-xs text-fg-muted">暂无符合条件的回执</p>}
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-3">
          <Button variant="secondary" size="sm" disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</Button>
          <span>{current + 1} / {pages}</span>
          <Button variant="secondary" size="sm" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>下一页</Button>
        </div>
      )}
    </div>
  );
}

export function NoticeResults({ contestId, noticeId, initial, onClose, onBack }: {
  contestId: string;
  noticeId: string;
  initial?: VigilNoticeSummary;
  onClose: () => void;
  onBack?: () => void;
}) {
  const [view, setView] = useState(initial);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [refresh, setRefresh] = useState({ retry: false, wait: !!initial });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const update = async (retry = false) => {
      if (signal.aborted) return;
      const schedule = () => {
        timer = window.setTimeout(() => void update(), 4000);
      };
      if (!retry && document.hidden) {
        schedule();
        return;
      }
      try {
        const next = await proctorNotice(contestId, { action: retry ? 'retry' : 'summary', noticeId }, signal);
        if (signal.aborted) return;
        setView(next);
        setError('');
        const { expiresAt } = next.notice;
        if (!expiresAt || Date.parse(expiresAt) > Date.now()) schedule();
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ProctorRefused && [401, 403].includes(cause.status)) setView(undefined);
        setError(proctorError(cause));
      } finally {
        if (!signal.aborted) setRetrying(false);
      }
    };
    if (refresh.wait) timer = window.setTimeout(() => { void update(); }, 4000);
    else void update(refresh.retry);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [contestId, noticeId, refresh]);

  const canRetry = !!view && (!view.notice.expiresAt || Date.parse(view.notice.expiresAt) > Date.now())
    && view.students.some((student) => student.retryable);
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent size="lg">
        <DialogHeader><DialogTitle>通知回执</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          {error && <Alert tone="danger">{error}</Alert>}
          {view ? <Responses view={view} /> : !error && <p role="status">正在获取回执…</p>}
        </DialogBody>
        <DialogFooter>
          {onBack && <Button variant="secondary" onClick={onBack}>返回通知列表</Button>}
          {canRetry && (
            <Button
              type="button"
              variant="secondary"
              loading={retrying}
              disabled={!!error || retrying}
              onClick={() => { setRetrying(true); setRefresh({ retry: true, wait: false }); }}
            >仅重试未送达</Button>
          )}
          <Button variant="secondary" disabled={retrying} onClick={() => setRefresh({ retry: false, wait: false })}>刷新回执</Button>
          <Button variant="primary" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NoticeHistory({ contestId, onClose }: { contestId: string; onClose: () => void }) {
  const [selected, setSelected] = useState('');
  const [list, setList] = useState<VigilNoticeList>();
  const [error, setError] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  useEffect(() => {
    if (selected) return undefined;
    const controller = new AbortController();
    setError('');
    setList(undefined);
    void noticeHistory(contestId, pages.at(-1), controller.signal).then((next) => {
      if (!controller.signal.aborted) setList(next);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(proctorError(cause));
    });
    return () => controller.abort();
  }, [pages, selected, contestId]);

  if (selected) return <NoticeResults key={selected} contestId={contestId} noticeId={selected} onClose={onClose} onBack={() => setSelected('')} />;
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent size="lg">
        <DialogHeader><DialogTitle>本场通知</DialogTitle></DialogHeader>
        <DialogBody>
          {error && <Alert tone="danger">{error}</Alert>}
          {!list && !error ? <p role="status">正在读取通知…</p> : null}
          {list?.items.length === 0 ? <p>本场还没有发送通知。</p> : null}
          {list?.items.map(({ notice, createdAt }) => (
            <button
              key={notice.noticeId}
              type="button"
              onClick={() => setSelected(notice.noticeId)}
              className="block w-full space-y-1 border-b border-line px-2 py-3 text-left text-sm hover:bg-surface-sunken"
            >
              <span className="block truncate">{notice.message}</span>
              <span className="text-xs text-fg-muted">
                {kinds[notice.kind]} · {audiences[notice.audience]} · <VigilDateTime value={createdAt} />
              </span>
            </button>
          ))}
        </DialogBody>
        <DialogFooter>
          {!!pages.length && <Button variant="secondary" onClick={() => setPages((previous) => previous.slice(0, -1))}>上一页</Button>}
          {list?.nextBefore && <Button variant="secondary" onClick={() => { if (list.nextBefore) setPages([...pages, list.nextBefore]); }}>下一页</Button>}
          <Button variant="secondary" onClick={() => setPages([...pages])}>刷新</Button>
          <Button variant="primary" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
