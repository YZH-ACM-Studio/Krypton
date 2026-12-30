import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { domainPath } from '@/lib/domain-path';
import { visibleTarget } from '@/lib/vigil-page';
import { sectionHref, type SetWorkspace } from './model';
import { RecoverySync, type RecoveryReview, type RecoveryStatus, type RecoveryValue } from './recovery-drafts';

export function useWorkspaceRecovery(
  page: unknown, domainId: string, uid: number, tid: string,
  round: { id: string; mode: 'regular' | 'supplement' } | null, writable: boolean, version: number | undefined, paperKey: string,
) {
  const path = window.location.pathname;
  const verified = visibleTarget(page, domainId, uid, tid, path) ? page : null;
  const tag = verified?.sessionTag;
  const bindingEpoch = verified?.bindingEpoch;
  const roundId = round?.id;
  const mode = round?.mode;
  const sync = useMemo(() => {
    if (!tag || !bindingEpoch || !roundId || !mode) return null;
    return new RecoverySync({ tag, bindingEpoch, roundId, mode, url: `${path.replace(/\/$/, '')}/round/recovery-drafts` });
  }, [tag, bindingEpoch, roundId, mode, path, uid, domainId]);

  useLayoutEffect(() => {
    if (!sync) return undefined;
    const offline = () => sync.setOnline(false);
    const online = () => sync.setOnline(true);
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    window.addEventListener('pagehide', sync.flush);
    return () => {
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      window.removeEventListener('pagehide', sync.flush);
      sync.dispose();
    };
  }, [sync]);
  useLayoutEffect(() => {
    sync?.configure(writable, version, paperKey);
  }, [sync, writable, version, paperKey]);
  return sync;
}

const statusText: Record<RecoveryStatus['phase'], string> = {
  ready: '联网暂存已开启',
  checking: '正在核对暂存版本',
  pending: '等待暂存',
  sending: '正在暂存',
  synced: '暂存已同步',
  paused: '暂存已暂停',
  offline: '网络离线，暂存待恢复',
  failed: '暂存失败，可继续手动保存',
};

function show(value: RecoveryValue) {
  if (value.kind === 'program') return `${value.language}\n${value.body}`;
  return Object.entries(value.body).map(([key, part]) => `${key}  ${typeof part === 'string' ? part : part.join('、')}`).join('\n') || '（空白）';
}

function answerVersion(value?: string) {
  if (!value || value === 'none') return '未保存';
  if (value.startsWith('answer.')) return `第 ${value.slice(7)} 版`;
  return `记录 …${value.slice(-8)}`;
}

function RecoveryDialog({ sync, ws, status, onClose, onNavigate }: {
  sync: RecoverySync;
  ws: SetWorkspace;
  status: RecoveryStatus;
  onClose: () => void;
  onNavigate: (href: string) => void;
}) {
  const [chosen, setChosen] = useState(status.available[0]?.pid);
  const [review, setReview] = useState<RecoveryReview | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const loading = useRef(false);
  const items = useMemo(() => new Map(ws.groups.flatMap((group) => group.items.map((item) => [item.pid, item] as const))), [ws.groups]);
  const pid = status.available.some((row) => row.pid === chosen) ? chosen : status.available[0]?.pid;

  useEffect(() => {
    if (!pid) return undefined;
    let active = true;
    loading.current = true;
    setReview(null);
    setError('');
    void sync.inspect(pid).then((detail) => {
      if (active) setReview(detail);
    }, () => {
      if (active) setError('暂存内容读取失败或版本已变化，请重新核对。');
    }).finally(() => {
      if (active) loading.current = false;
    });
    return () => { active = false; };
  }, [sync, pid, reload]);

  const decide = (action: 'keep' | 'restore') => {
    if (!review || review.row.pid !== pid || loading.current) return;
    try {
      sync.decide(review, action);
      onClose();
    } catch {
      setError('本机编辑、题目或作答状态已变化，请重新核对后再选择。');
    }
  };
  const row = review?.row.pid === pid ? review?.row : null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>核对暂存内容</DialogTitle>
          <DialogDescription>恢复只改变本机编辑内容。请按原规则保存答案或提交代码，暂存本身不计分。</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          <label className="flex min-w-0 items-center gap-2 text-sm">
            题目
            <select
              className="min-w-0 flex-1 truncate rounded-md border border-line bg-surface px-2 py-1.5"
              value={pid}
              onChange={(event) => setChosen(Number(event.target.value))}
            >
              {status.available.map((entry) => {
                const item = items.get(entry.pid);
                return <option key={entry.pid} value={entry.pid}>{item ? `${item.label}  ${item.title}` : `题号 ${entry.pid}`}</option>;
              })}
            </select>
          </label>
          {error ? (
            <div role="alert">
              {error}
              <Button type="button" variant="secondary" size="sm" onClick={() => setReload((value) => value + 1)}>重新核对</Button>
            </div>
          ) : row ? (
            <>
              <p className="text-sm text-fg-muted">
                {`暂存第 ${row.revision} 版 ${row.updatedAt ? new Date(row.updatedAt).toLocaleString() : ''} · 正式答案 ${answerVersion(row.answerRev)}`}
              </p>
              {row.status === 'draft_conflict' ? (
                <p className="text-sm text-warning">
                  {row.value ? `试卷或正式记录有变化，暂存时的正式答案为${answerVersion(row.baseAnswerRev)}。` : '题目已变化，此版本不能恢复。'}
                </p>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                {review?.local ? (
                  <section className="min-w-0 space-y-1">
                    <h3 className="text-sm font-medium">本机当前内容</h3>
                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-muted p-2 text-xs">{show(review.local)}</pre>
                  </section>
                ) : null}
                {row.value ? (
                  <section className="min-w-0 space-y-1">
                    <h3 className="text-sm font-medium">OJ 暂存内容</h3>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-muted p-2 text-xs">{show(row.value)}</pre>
                  </section>
                ) : null}
              </div>
              {review?.local ? <p className="text-xs text-fg-muted">保留本机内容会放弃这份暂存，正式作答记录保持不变。</p> : null}
            </>
          ) : <p role="status">读取中…</p>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>稍后处理</Button>
          {row && !error && (review?.local ? (
            <>
              <Button type="button" variant="secondary" onClick={() => decide('keep')}>保留本机内容</Button>
              {row.value ? <Button type="button" variant="primary" onClick={() => decide('restore')}>恢复到编辑器</Button> : null}
            </>
          ) : (
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                onClose();
                onNavigate(domainPath(sectionHref(ws, 'problems', { q: row.pid })));
              }}
            >前往本题核对</Button>
          ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RecoveryBar({ sync, ws, onNavigate }: { sync: RecoverySync; ws: SetWorkspace; onNavigate: (href: string) => void }) {
  const [, update] = useReducer((seq: number) => seq + 1, 0);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => sync.subscribe(update), [sync]);
  const status = sync.snapshot();
  const { phase, pending, available, syncedAt } = status;
  const canReview = available.length > 0 && phase !== 'paused' && phase !== 'offline' && phase !== 'checking' && phase !== 'failed';
  useEffect(() => {
    if (!canReview) setOpen(false);
  }, [canReview]);

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-surface px-3 py-1 text-xs">
      <span role="status" className={phase === 'failed' ? 'text-danger' : 'text-fg-muted'}>
        {statusText[phase]}
        {pending ? ` · ${pending} 道待同步` : ''}
        {syncedAt ? ` · 最近同步 ${new Date(syncedAt).toLocaleTimeString()}` : ''}
      </span>
      <span className="text-fg-muted">暂存不计分，仍需保存答案或提交代码</span>
      {phase === 'failed' ? <Button type="button" variant="secondary" size="sm" onClick={() => sync.retry()}>重试暂存</Button> : null}
      {canReview ? (
        <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>{`查看暂存（${available.length} 道待核对）`}</Button>
      ) : null}
      {open && canReview ? <RecoveryDialog sync={sync} ws={ws} status={status} onClose={() => setOpen(false)} onNavigate={onNavigate} /> : null}
    </div>
  );
}
